/**
 * Compact SSA for one function family. The supported subset has no control flow,
 * so a family is a single block: every operation defines the value with its own
 * index and reads only earlier values. Operands live in packed numeric columns;
 * only callee references and constants use side tables.
 */

export const Op = {
	/** a: parameter index. Missing arguments read as undefined. */
	Param: 1,
	/** a: index into `constants`. */
	Number: 2,
	Undefined: 3,
	/** a, b: operand values. JS `+`. */
	Add: 4,
	/** a, b: operand values. JS `*`. */
	Mul: 5,
	/** a: operand value. ToNumber. */
	ToNumber: 6,
	/** a: process.argv index. */
	ProcessArgv: 7,
	/** a: callee index, b: first entry in `operands`, c: argument count. */
	Call: 8,
	/** b: first entry in `operands`, c: argument count. */
	ConsoleLog: 9,
	/** a: returned value. Terminates the family. */
	Return: 10,
} as const;

export type OpCode = (typeof Op)[keyof typeof Op];

/** A direct call target: an import binding resolved through facts, or a family of the same module. */
export type CalleeRef =
	| { readonly kind: "import"; readonly specifier: string; readonly imported: string }
	| { readonly kind: "local"; readonly family: string };

export interface FamilyIr {
	readonly name: string;
	readonly params: number;
	readonly length: number;
	readonly op: Uint8Array;
	readonly a: Int32Array;
	readonly b: Int32Array;
	readonly c: Int32Array;
	/** Source offset of each operation, for diagnostics raised after lowering. */
	readonly position: Int32Array;
	readonly operands: Int32Array;
	readonly constants: Float64Array;
	readonly callees: ReadonlyArray<CalleeRef>;
}

export class IrBuilder {
	readonly #name: string;
	readonly #params: number;
	#op: Array<number> = [];
	#a: Array<number> = [];
	#b: Array<number> = [];
	#c: Array<number> = [];
	#position: Array<number> = [];
	#operands: Array<number> = [];
	#constants: Array<number> = [];
	#callees: Array<CalleeRef> = [];
	#calleeKeys = new Map<string, number>();
	#terminated = false;

	constructor(name: string, params: number) {
		this.#name = name;
		this.#params = params;
	}

	get terminated(): boolean {
		return this.#terminated;
	}

	emit(op: OpCode, position: number, a = 0, b = 0, c = 0): number {
		if (this.#terminated) throw new Error(`operation after return in ${this.#name}`);
		if (op === Op.Return) this.#terminated = true;
		this.#op.push(op);
		this.#a.push(a);
		this.#b.push(b);
		this.#c.push(c);
		this.#position.push(position);
		return this.#op.length - 1;
	}

	number(value: number, position: number): number {
		const index = this.#constants.length;
		this.#constants.push(value);
		return this.emit(Op.Number, position, index);
	}

	operandList(values: ReadonlyArray<number>): number {
		const start = this.#operands.length;
		this.#operands.push(...values);
		return start;
	}

	callee(ref: CalleeRef): number {
		const key =
			ref.kind === "import" ? `i\0${ref.specifier}\0${ref.imported}` : `l\0${ref.family}`;
		let index = this.#calleeKeys.get(key);
		if (index === undefined) {
			index = this.#callees.length;
			this.#callees.push(ref);
			this.#calleeKeys.set(key, index);
		}
		return index;
	}

	seal(): FamilyIr {
		if (!this.#terminated) throw new Error(`family ${this.#name} has no return`);
		return {
			name: this.#name,
			params: this.#params,
			length: this.#op.length,
			op: Uint8Array.from(this.#op),
			a: Int32Array.from(this.#a),
			b: Int32Array.from(this.#b),
			c: Int32Array.from(this.#c),
			position: Int32Array.from(this.#position),
			operands: Int32Array.from(this.#operands),
			constants: Float64Array.from(this.#constants),
			callees: this.#callees,
		};
	}
}
