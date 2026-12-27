import { VerificationError } from "../verify-ssa.ts";
import {
	BodyFlag,
	BodyReader,
	Header,
	HEADER_LENGTH,
	HirOp,
	Local,
	OperandKind,
	OPERATIONS,
} from "./hir.ts";
import type { SealedBody } from "./hir.ts";
import type { NameTable } from "./names.ts";

/**
 * Checks what the lowerer takes for granted of a sealed body: its tables fill it exactly, all
 * positions lie in the function, every operand names something that exists, every local is a
 * parameter, and each operation finds the values it takes, with none left over at the end of a
 * statement. A violation is a compiler defect or a damaged record, never an error in the
 * source. `names` has to be the table of the body, which the reader insists on.
 */
export function verifyHir(body: SealedBody, names: NameTable): void {
	const reader = new BodyReader(body, names);
	const field = (index: number) => reader.header(index);
	const isName = (index: number) =>
		inRange(index, field(Header.names)) && inRange(reader.tableName(index), names.size);
	const fail = (rule: string): never => {
		const name = field(Header.name);
		const subject = isName(name) ? reader.name(name) : "a nameless function";
		throw new VerificationError(`the HIR of ${subject}`, rule);
	};
	if (body.length < HEADER_LENGTH) fail("the header is cut off");
	for (let index = 0; index < HEADER_LENGTH; index++)
		if (field(index) < 0) fail(`header field ${index} is negative`);
	if (body.length !== reader.length) fail("the tables don't fill the body");
	const length = field(Header.length);
	const locals = field(Header.locals);
	const nameCount = field(Header.names);
	for (let index = 0; index < nameCount; index++)
		if (!isName(index)) fail(`name ${index} isn't in the table`);
	if (field(Header.flags) & ~BodyFlag.strict) fail("unknown flags");
	if (!isName(field(Header.name))) fail("the function has no name");
	if (field(Header.parameters) !== locals) fail("a local that nothing initializes");
	if (field(Header.entry) >= length) fail("the entry lies outside the function");
	for (let slot = 0; slot < locals; slot++) {
		if (!isName(reader.local(slot, Local.name))) fail(`local ${slot} has no name`);
		if (!inRange(reader.local(slot, Local.position), length))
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
		if (height < operation.pops) fail(`@${pc}: ${name} finds ${height} values`);
		height += operation.pushes - operation.pops;
		highest = Math.max(highest, height);
		if (op === HirOp.Return && height !== 0)
			fail(`@${pc}: ${name} leaves ${height} values`);
	}
	if (height !== 0) fail(`the end leaves ${height} values`);
	if (highest !== field(Header.stack)) fail(`the stack holds ${highest} values`);
}

function inRange(value: number, size: number): boolean {
	return value >= 0 && value < size;
}
