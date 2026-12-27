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
import type { SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";

/**
 * Checks what the lowerer takes for granted of a sealed body: its tables fill it exactly, all
 * positions lie in the function, every operand names something that exists, every name that
 * isn't the value of a string is well-formed text, every lexical local has one declaration, and
 * each operation finds the values it takes, with none left over at the end of a statement. A
 * violation is a compiler defect or a damaged record, never an error in the source. `names` has
 * to be the table of the body, or it throws a `NameTableError`.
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

	/** Per kind of operand: how many there are. */
	const sizes = {
		[OperandKind.none]: 1,
		[OperandKind.local]: locals,
		[OperandKind.integer]: Infinity,
		[OperandKind.constant]: field(Header.constants),
		[OperandKind.name]: nameCount,
		[OperandKind.boolean]: 2,
		[OperandKind.arguments]: Infinity,
		[OperandKind.depth]: Infinity,
	};
	let height = 0;
	let highest = 0;
	while (reader.next()) {
		const { op, operand, pc } = reader;
		const operation = OPERATIONS[op];
		if (operation === undefined) return fail(`@${pc}: no operation ${op}`);
		const { name } = operation;
		if (!inRange(operand, sizes[operation.operand])) fail(`@${pc}: ${name} ${operand}`);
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
		height += operation.pushes - pops;
		highest = Math.max(highest, height);
		if (operation.pushes === 0 && height !== 0)
			fail(`@${pc}: ${name} leaves ${height} values`);
	}
	if (height !== 0) fail(`the end leaves ${height} values`);
	if (undeclared.size > 0) fail(`local ${[...undeclared][0]} is never declared`);
	if (highest !== field(Header.stack)) fail(`the stack holds ${highest} values`);
}

function inRange(value: number, size: number): boolean {
	return value >= 0 && value < size;
}
