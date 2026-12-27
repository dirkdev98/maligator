import { VerificationError } from "../verify-ssa.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HirOp,
	LocalKind,
	OperandKind,
	OPERATIONS,
	popsOf,
	verifyLayout,
} from "./hir.ts";
import type { Operation, SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";

interface Region {
	/** The operation that starts it. */
	readonly start: HirOp;
	readonly end: number;
	/** The fewest values on the stack in it, so far. */
	lowest: number;
	readonly isLoop: boolean | undefined;
}

/** A value on the stack that only some operations can take. */
interface Reserved {
	/** How many values are below it. */
	readonly height: number;
	readonly operation: Operation;
	readonly operand: number;
}

/**
 * Checks what the lowerer takes for granted of a sealed body: its tables fill it exactly, all
 * positions lie in the function, every operand names something that exists, every name that
 * isn't the value of a string is well-formed text, every lexical local has one declaration,
 * each operation finds the values it takes, with none left over at the end of a statement, what
 * isn't always a value goes to what can take that, and the regions nest, end where their start
 * says and leave the same values whether their code runs or not. A violation is a compiler defect
 * or a damaged record, never an error in the source. `names` has to be the table of the body, or
 * it throws a `NameTableError`.
 *
 * A body that passes needn't be one that the parser makes. The early errors are the parser's
 * alone, and so is spelling a function in only one way: nothing here notices a parameter that
 * is no identifier or repeats, or names and constants in another order.
 */
export function verifyHir(body: SealedBody, names: NameTable): void {
	verifyLayout(body);
	const reader = new BodyReader(body, names);
	const field = (index: number) => reader.header(index);
	const isName = (index: number) =>
		inRange(index, field(Header.names)) &&
		inRange(reader.tableName(index), names.size) &&
		reader.name(index).isWellFormed();
	const fail = (rule: string): never => {
		const name = field(Header.name);
		const subject = isName(name) ? reader.name(name) : "a nameless function";
		throw new VerificationError(`the HIR of ${subject}`, rule);
	};
	const length = field(Header.length);
	const locals = field(Header.locals);
	const outers = field(Header.outers);
	const nameCount = field(Header.names);
	for (let index = 0; index < nameCount; index++)
		if (!inRange(reader.tableName(index), names.size))
			fail(`name ${index} isn't in the table`);
	if (field(Header.flags) & ~BodyFlag.strict) fail("unknown flags");
	if (!isName(field(Header.name))) fail("the function has no name");
	if (field(Header.parameters) > locals) fail("more parameters than locals");
	if (field(Header.entry) >= length) fail("the entry lies outside the function");
	/** The lexical locals whose declaration is still to come. */
	const undeclared = new Set<number>();
	for (let slot = 0; slot < locals; slot++) {
		const kind = reader.localKind(slot);
		if (!isName(reader.localName(slot))) fail(`local ${slot} has no name`);
		if (kind > LocalKind.const) fail(`local ${slot} has no kind`);
		if (kind !== LocalKind.variable) {
			if (slot < field(Header.parameters)) fail(`parameter ${slot} is lexical`);
			undeclared.add(slot);
		}
		if (!inRange(reader.localPosition(slot), length))
			fail(`local ${slot} lies outside the function`);
	}

	for (let slot = 0; slot < outers; slot++)
		if (!isName(reader.outerName(slot))) fail(`outer slot ${slot} has no name`);

	/** Per kind of operand: how many there are. */
	const sizes = {
		[OperandKind.none]: 1,
		[OperandKind.local]: locals,
		[OperandKind.binding]: locals,
		[OperandKind.integer]: Infinity,
		[OperandKind.constant]: field(Header.constants),
		[OperandKind.name]: nameCount,
		[OperandKind.boolean]: 2,
		[OperandKind.arguments]: Infinity,
		[OperandKind.depth]: Infinity,
		[OperandKind.span]: field(Header.operations),
	};
	/** The open regions, innermost last. */
	const regions: Array<Region> = [];
	/** Those that a jump can leave. */
	const targets: Array<Region> = [];
	/** Those on the stack, highest last. */
	const reserved: Array<Reserved> = [];
	let height = 0;
	let highest = 0;
	while (reader.next()) {
		const { op, operand, pc } = reader;
		const operation = OPERATIONS[op];
		if (operation === undefined) return fail(`@${pc}: no operation ${op}`);
		const { name } = operation;
		const size =
			operation.operand === OperandKind.target
				? targets.length
				: sizes[operation.operand];
		const isOuter = operation.operand === OperandKind.binding && operand < 0;
		if (isOuter ? !inRange(~operand, outers) : !inRange(operand, size))
			fail(`@${pc}: ${name} ${operand}`);
		if (!inRange(reader.position, length)) fail(`@${pc}: outside the function`);
		const pops = popsOf(operation, operand);
		if (height < pops) fail(`@${pc}: ${name} finds ${height} values`);
		if (operation.operand === OperandKind.depth && height <= operand)
			fail(`@${pc}: ${name} looks below ${height} values`);
		if (operation.operand === OperandKind.name && op !== HirOp.String && !isName(operand))
			fail(`@${pc}: ${name} of text with half a character`);
		// Text that isn't a number would first fail when the program runs.
		if (op === HirOp.BigInt && !/^\d+$/.test(reader.name(operand)))
			fail(`@${pc}: ${name} of ${JSON.stringify(reader.name(operand))}`);
		if (
			op === HirOp.InitializeBinding &&
			reader.localKind(operand) !== LocalKind.variable &&
			!undeclared.delete(operand)
		)
			fail(`@${pc}: local ${operand} is declared twice`);
		if (op === HirOp.Continue && !targets.at(-1 - operand)!.isLoop)
			fail(`@${pc}: ${name} to what is no loop`);
		/** What the operation has for its first operand, if that is reserved. */
		let first: Reserved | undefined;
		while (reserved.length > 0 && reserved.at(-1)!.height >= height - pops) {
			first = reserved.pop()!;
			if (
				first.height !== height - pops ||
				!first.operation.takenBy!.includes(op as HirOp)
			)
				fail(`@${pc}: ${name} takes a ${first.operation.name}`);
		}
		const isOfTarget = op === HirOp.SetBinding || op === HirOp.DeleteBinding;
		if (isOfTarget && first?.operand !== operand)
			fail(`@${pc}: ${name} without its target`);
		if (operation.takenBy) reserved.push({ height, operation, operand });
		if (operation.within !== undefined && regions.at(-1)?.start !== operation.within)
			fail(`@${pc}: ${name} in no region of its own`);
		const around = regions.at(-1);
		if (around) around.lowest = Math.min(around.lowest, height - pops);
		height += operation.pushes - pops;
		highest = Math.max(highest, height);
		if (operation.pushes === 0 && height !== 0)
			fail(`@${pc}: ${name} leaves ${height} values`);
		if (operation.ends) {
			const region = regions.pop();
			if (region === undefined || !operation.ends.includes(region.start))
				return fail(`@${pc}: ${name} ends no region of its own`);
			if (region.end !== pc) fail(`@${pc}: ${name} ends a region to @${region.end}`);
			if (region.isLoop !== undefined) targets.pop();
			// Without the code of the region only its last value would be another one.
			if (region.lowest < height - 1) fail(`@${pc}: ${name} misses values from before`);
			const outer = regions.at(-1);
			if (outer) outer.lowest = Math.min(outer.lowest, region.lowest);
		}
		if (operation.operand === OperandKind.span) {
			const { isLoop } = operation;
			const region = { start: op as HirOp, end: pc + operand, lowest: height, isLoop };
			regions.push(region);
			if (isLoop !== undefined) targets.push(region);
		}
	}
	if (regions.length > 0) fail(`the region to @${regions.at(-1)!.end} has no end`);
	if (height !== 0) fail(`the end leaves ${height} values`);
	if (undeclared.size > 0) fail(`local ${[...undeclared][0]} is never declared`);
	if (highest !== field(Header.stack)) fail(`the stack holds ${highest} values`);
}

function inRange(value: number, size: number): boolean {
	return value >= 0 && value < size;
}
