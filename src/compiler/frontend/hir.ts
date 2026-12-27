import type { Op } from "../ir.ts";
import type { NameTable } from "./names.ts";

/**
 * The high-level IR of one function, between the parser and SSA.
 *
 * Operations are in postfix order: operands come before their operator, so one walk with an
 * operand stack evaluates a body in source order. An operation is a word, with its opcode in
 * the low 8 bits and a signed 24-bit operand above them, and a UTF-16 offset from the start of
 * the function. The sign is for slots that the function doesn't own. There is no wide form: a
 * body that needs a larger operand is rejected as too large.
 *
 * Only this module and `BodyWriter` know how a body is laid out.
 *
 * The numbers are part of sealed bytes and mean nothing outside HIR. Zero is no operation, so
 * that a cleared word never passes for one.
 */
export const HirOp = {
	// The position of an operator is that of its token, as V8 reports it.
	Add: 1,
	Sub: 2,
	Mul: 3,
	Div: 4,
	Mod: 5,
	Pow: 6,
	BitAnd: 7,
	BitOr: 8,
	BitXor: 9,
	ShiftLeft: 10,
	ShiftRight: 11,
	ShiftRightUnsigned: 12,
	Lt: 13,
	Le: 14,
	Gt: 15,
	Ge: 16,
	Eq: 17,
	Ne: 18,
	StrictEq: 19,
	StrictNe: 20,
	Neg: 21,
	Not: 22,
	ToNumber: 23,
	BitNot: 24,
	TypeOf: 25,
	/** `key in object`. */
	HasProperty: 26,
	InstanceOf: 27,

	ReadBinding: 28,
	/** `delete` of a binding, which `ReadBinding` turns into. */
	DeleteBinding: 29,
	/** An integer that fits the operand. */
	SmallInt: 30,
	/** Any other number. */
	Number: 31,
	String: 32,
	/** Its name is the decimal digits. */
	BigInt: 33,
	Boolean: 34,
	Null: 35,
	Undefined: 36,

	/** The end of an expression whose value nothing uses. */
	Drop: 37,
	Return: 38,
} as const;

export type HirOp = (typeof HirOp)[keyof typeof HirOp];

/** What the operand of an operation is. */
export const OperandKind = {
	/** Always zero. */
	none: 0,
	/** The slot of a local. */
	local: 1,
	/** The number itself. */
	integer: 2,
	/** An index into the constants of the body. */
	constant: 3,
	/** An index into the names of the body. */
	name: 4,
	/** 0 or 1. */
	boolean: 5,
} as const;

export interface Operation {
	readonly name: string;
	readonly pops: number;
	readonly pushes: number;
	readonly operand: (typeof OperandKind)[keyof typeof OperandKind];
	/**
	 * What an operator is in SSA, on the one or two values it takes. The lowerer has a case of
	 * its own for each operation without it.
	 */
	readonly ssa?: keyof typeof Op;
}

type Effect = Omit<Operation, "name">;

const value = (operand: Operation["operand"]): Effect => ({
	pops: 0,
	pushes: 1,
	operand,
});
const unary = (ssa: Operation["ssa"]): Effect => ({
	pops: 1,
	pushes: 1,
	operand: OperandKind.none,
	ssa,
});
const binary = (ssa?: Operation["ssa"]): Effect => ({
	pops: 2,
	pushes: 1,
	operand: OperandKind.none,
	ssa,
});
const consumer: Effect = { pops: 1, pushes: 0, operand: OperandKind.none };

const effects: Readonly<Record<keyof typeof HirOp, Effect>> = {
	Add: binary("Add"),
	Sub: binary("Sub"),
	Mul: binary("Mul"),
	Div: binary("Div"),
	Mod: binary("Mod"),
	Pow: binary("Pow"),
	BitAnd: binary("BitAnd"),
	BitOr: binary("BitOr"),
	BitXor: binary("BitXor"),
	ShiftLeft: binary("ShiftLeft"),
	ShiftRight: binary("ShiftRight"),
	ShiftRightUnsigned: binary("ShiftRightUnsigned"),
	Lt: binary("Lt"),
	Le: binary("Le"),
	Gt: binary("Gt"),
	Ge: binary("Ge"),
	Eq: binary("Eq"),
	Ne: binary("Ne"),
	StrictEq: binary("StrictEq"),
	StrictNe: binary("StrictNe"),
	Neg: unary("Neg"),
	Not: unary("Not"),
	ToNumber: unary("ToNumber"),
	BitNot: unary("BitNot"),
	TypeOf: unary("TypeOf"),
	HasProperty: binary(),
	InstanceOf: binary(),
	ReadBinding: value(OperandKind.local),
	DeleteBinding: value(OperandKind.local),
	SmallInt: value(OperandKind.integer),
	Number: value(OperandKind.constant),
	String: value(OperandKind.name),
	BigInt: value(OperandKind.name),
	Boolean: value(OperandKind.boolean),
	Null: value(OperandKind.none),
	Undefined: value(OperandKind.none),
	Drop: consumer,
	Return: consumer,
};

/**
 * Per opcode: its name, what it takes off the operand stack and puts on it, its operand and
 * what it lowers to. The writer sizes the stack with it, and the validator, the disassembler
 * and the lowerer decode with it.
 */
export const OPERATIONS: ReadonlyArray<Operation | undefined> = (() => {
	const table = new Array<Operation | undefined>(256).fill(undefined);
	for (const [name, code] of Object.entries(HirOp)) {
		if (code < 1 || code >= table.length || table[code] !== undefined)
			throw new Error(`HIR operation ${name} can't have the code ${code}`);
		table[code] = { name, ...effects[name as keyof typeof HirOp] };
	}
	return table;
})();

export const MAX_OPERAND = 2 ** 23 - 1;

export function encode(op: HirOp, operand: number): number {
	const shifted = operand << 8;
	if (shifted >> 8 !== operand) throw new RangeError(`no operand can be ${operand}`);
	return op | shifted;
}

/** The fixed fields a sealed body starts with. */
export const Header = {
	/** The `id` of the name table that the names of the body are in. */
	table: 0,
	/** `BodyFlag` bits. */
	flags: 1,
	/** The function's own name, by its index in the names of the body. */
	name: 2,
	/** How many parameters it has. The first locals are the parameters, by index. */
	parameters: 3,
	/** Where a stack overflow at the entry of the function is reported. */
	entry: 4,
	/** How many UTF-16 units of source the function spans. */
	length: 5,
	/** The most values on the operand stack at once. */
	stack: 6,
	operations: 7,
	locals: 8,
	names: 9,
	constants: 10,
} as const;

export const HEADER_LENGTH = 11;

export const BodyFlag = { strict: 1 } as const;

/** The fields of a local, whose name is an index into the names of the body. */
export const Local = { name: 0, position: 1 } as const;

export const LOCAL_LENGTH = 2;

/**
 * The finished HIR of one function: header, words, positions, locals, names and constants in
 * one exact range. Positions count from the start of the function and names from the first one
 * it uses, so the same text gives the same body wherever it is in a module. Only the names
 * themselves are numbers of a table that others share, which `detach` replaces by their text.
 */
export type SealedBody = ArrayLike<number>;

const double = new Float64Array(1);
const halves = new Int32Array(double.buffer);

export function writeConstant(to: Int32Array, at: number, constant: number): void {
	double[0] = constant;
	to[at] = halves[0]!;
	to[at + 1] = halves[1]!;
}

/** Decodes a sealed body, one operation at a time. */
export class BodyReader {
	readonly #body: SealedBody;
	readonly #table: NameTable;
	/** Where each part of the body starts. */
	readonly operations = HEADER_LENGTH;
	readonly positions: number;
	readonly locals: number;
	readonly names: number;
	readonly constants: number;
	/** How long the body is, going by its header. */
	readonly length: number;
	#at = HEADER_LENGTH - 1;

	constructor(body: SealedBody, table: NameTable) {
		if (body[Header.table] !== table.id)
			throw new Error(
				`a body of name table ${body[Header.table]} can't be read with table ${table.id}`,
			);
		this.#body = body;
		this.#table = table;
		this.positions = this.operations + body[Header.operations]!;
		this.locals = this.positions + body[Header.operations]!;
		this.names = this.locals + LOCAL_LENGTH * body[Header.locals]!;
		this.constants = this.names + body[Header.names]!;
		this.length = this.constants + 2 * body[Header.constants]!;
	}

	/** Goes on to the next operation, if there is one. */
	next(): boolean {
		return ++this.#at < this.positions;
	}

	/** The index of the current operation. */
	get pc(): number {
		return this.#at - this.operations;
	}

	get op(): number {
		return this.#body[this.#at]! & 0xff;
	}

	get operand(): number {
		return this.#body[this.#at]! >> 8;
	}

	get position(): number {
		return this.#body[this.positions + this.pc]!;
	}

	header(field: number): number {
		return this.#body[field]!;
	}

	local(slot: number, field: number): number {
		return this.#body[this.locals + LOCAL_LENGTH * slot + field]!;
	}

	/** The number that the table of the body has for one of its names. */
	tableName(index: number): number {
		return this.#body[this.names + index]!;
	}

	name(index: number): string {
		return this.#table.text(this.tableName(index));
	}

	constant(index: number): number {
		const at = this.constants + 2 * index;
		halves[0] = this.#body[at]!;
		halves[1] = this.#body[at + 1]!;
		return double[0]!;
	}
}

/** A body that belongs to no table, for another worker or for storage. */
export interface DetachedBody {
	/** The same for the same function text, whichever table it came from. */
	readonly body: SealedBody;
	/** The names of the body, which has none itself, by their index. */
	readonly names: ReadonlyArray<string>;
}

const NO_TABLE = 0;

export function detach(body: SealedBody, table: NameTable): DetachedBody {
	const reader = new BodyReader(body, table);
	const names = Array.from({ length: reader.header(Header.names) }, (_, index) =>
		reader.name(index),
	);
	const detached = Int32Array.from(body);
	detached[Header.table] = NO_TABLE;
	detached.fill(0, reader.names, reader.constants);
	return { body: detached, names };
}

export function attach({ body, names }: DetachedBody, table: NameTable): SealedBody {
	if (names.length !== body[Header.names])
		throw new Error(`${names.length} texts for ${body[Header.names]} names of a body`);
	const attached = Int32Array.from(body);
	attached[Header.table] = table.id;
	attached.set(
		names.map((text) => table.intern(text)),
		new BodyReader(attached, table).names,
	);
	return attached;
}
