import { grown } from "./columns.ts";
import type { BodyWriter } from "./writer.ts";

/** What the binder answers for a name without a slot, or without one yet. */
export const UNRESOLVED = -1;
/** What it answers for a `var` whose name a lexical declaration around it has. */
export const CONFLICT = -2;

/** The columns of a declaration. */
const Row = {
	name: 0,
	slot: 1,
	/** The scope it is in, by how many are around that one. */
	scope: 2,
	/** The declaration that the name had before. */
	shadowed: 3,
	/** The declaration before it in its scope. */
	previous: 4,
	/** Where a `var` or parameter was declared last. `LEXICAL` for any other. */
	variableAt: 5,
} as const;
const ROW_LENGTH = 6;
/** Row 0 stands for no declaration, in no scope. */
const FIRST_ROW = ROW_LENGTH;
const NO_SCOPE = -1;
const LEXICAL = -1;

/** The columns of an open scope. */
const Scope = {
	start: 0,
	/** Its last declaration. */
	last: 1,
	/** Where the rows ended before it. */
	rows: 2,
} as const;
const SCOPE_LENGTH = 3;
/** The scope with the parameters and `var`s of a function. Around it is only the program. */
const FUNCTION_SCOPE = 1;

/** The columns of a name. */
const Name = {
	/** Its innermost declaration. */
	row: 0,
	/** One more than the index of the last operation that waits for its slot, or 0. */
	use: 1,
} as const;
const NAME_LENGTH = 2;

/**
 * The use that waits before `use`. One that isn't earlier is of an operation that was taken back
 * without `withdraw`, and would make the walk along them endless.
 */
function earlier(use: number, before: number): number {
	if (before >= use) throw new Error(`use ${use} of a name waits for ${before}`);
	return before;
}

/**
 * Resolves names while the parser reads them. Each name knows its innermost declaration, which
 * knows the one it shadows. Opening or closing a scope then costs what it declares and nothing
 * for what it doesn't.
 *
 * Only a use directly in the scope that declares its name resolves at once: anywhere deeper, or
 * earlier, a declaration further on in the source can still come between the two. Such a use
 * waits for the scopes around it to close. Its operand has the waiting use of the same name
 * before it, so a scope finds the uses of what it declares and never sees any other.
 *
 * Positions are offsets in the source.
 */
export class Binder {
	#names = new Int32Array(512);
	#rows = new Int32Array(128);
	#rowsEnd = FIRST_ROW;
	#scopes = new Int32Array(24);
	/** The innermost scope. */
	#scope = NO_SCOPE;
	/** The names that uses wait for, and some that they no longer do. */
	readonly #waiting: Array<number> = [];

	constructor() {
		this.#rows[Row.scope] = NO_SCOPE;
		this.#rows[Row.variableAt] = LEXICAL;
	}

	openScope(start: number): void {
		const at = ++this.#scope * SCOPE_LENGTH;
		if (at === this.#scopes.length) this.#scopes = grown(this.#scopes, at + 1);
		this.#scopes[at + Scope.start] = start;
		this.#scopes[at + Scope.last] = 0;
		this.#scopes[at + Scope.rows] = this.#rowsEnd;
	}

	/** Gives the uses in the scope that wait for what it declares their slot in `writer`. */
	closeScope(writer: BodyWriter): void {
		const rows = this.#rows;
		const names = this.#names;
		const scope = this.#scope-- * SCOPE_LENGTH;
		const start = this.#scopes[scope + Scope.start]!;
		for (let row = this.#scopes[scope + Scope.last]!; row !== 0;) {
			const name = rows[row + Row.name]! * NAME_LENGTH;
			let use = names[name + Name.use]!;
			while (use !== 0 && writer.position(use - 1) >= start)
				use = earlier(use, writer.settle(use - 1, rows[row + Row.slot]!));
			names[name + Name.use] = use;
			names[name + Name.row] = rows[row + Row.shadowed]!;
			row = rows[row + Row.previous]!;
		}
	}

	/**
	 * Closes the scope of a function. Each name that it uses and doesn't declare gets one slot
	 * outside it, whatever is around the function. Returns where `implicit`, which every
	 * function has without a declaration, is used first if it is such a name.
	 */
	closeFunction(writer: BodyWriter, implicit: number): number | undefined {
		// Not when a block closes: a `var` in it has its row among those of the block.
		this.#rowsEnd = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.rows]!;
		this.closeScope(writer);
		let first: number | undefined;
		// An iterator would be two objects for every function, most of which use only their own names.
		for (let index = 0; index < this.#waiting.length; index++) {
			const name = this.#waiting[index]!;
			const at = name * NAME_LENGTH + Name.use;
			let use = this.#names[at]!;
			// A scope declared the name, or it was a label.
			if (use === 0) continue;
			this.#names[at] = 0;
			const operand = writer.outer(name, writer.position(use - 1));
			do {
				const position = writer.position(use - 1);
				if (name === implicit && (first === undefined || position < first))
					first = position;
				use = earlier(use, writer.settle(use - 1, operand));
			} while (use !== 0);
		}
		this.#waiting.length = 0;
		return first;
	}

	/**
	 * Declares `name` in the innermost scope, as `slot` of what the scope belongs to: a
	 * parameter at `variableAt`, or something lexical. The last declaration of a name holds.
	 * Returns whether the scope has another one, or a `var` of that name inside it, which is
	 * up to the parser to allow.
	 */
	declare(name: number, slot: number, variableAt = LEXICAL): boolean {
		const row = this.#rowOf(name);
		const start = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.start]!;
		const isTaken =
			this.#rows[row + Row.scope] === this.#scope ||
			this.#rows[row + Row.variableAt]! >= start;
		this.#declareIn(this.#scope, name, slot, variableAt);
		return isTaken;
	}

	/**
	 * The slot that the function already has for a `var` of `name` at `position`. Without one,
	 * `declareVariable` has to follow, unless the answer is a `CONFLICT`.
	 */
	variable(name: number, position: number): number {
		const row = this.#rowOf(name);
		if (this.#rows[row + Row.scope]! < FUNCTION_SCOPE) return UNRESOLVED;
		if (this.#rows[row + Row.variableAt] === LEXICAL) return CONFLICT;
		this.#rows[row + Row.variableAt] = position;
		return this.#rows[row + Row.slot]!;
	}

	/** Declares `name` in the scope of the function, from any scope in it. */
	declareVariable(name: number, slot: number, position: number): void {
		this.#declareIn(FUNCTION_SCOPE, name, slot, position);
	}

	/** The slot of `name` if it is certain, for a use in the innermost scope. */
	resolve(name: number): number {
		const row = this.#rowOf(name);
		return this.#rows[row + Row.scope] === this.#scope
			? this.#rows[row + Row.slot]!
			: UNRESOLVED;
	}

	/** Makes the operation at index `use` wait for the slot of `name`. Returns its operand. */
	wait(name: number, use: number): number {
		const at = name * NAME_LENGTH + Name.use;
		if (at >= this.#names.length) this.#names = grown(this.#names, at + 1);
		const before = this.#names[at]!;
		if (before === 0) this.#waiting.push(name);
		this.#names[at] = use + 1;
		return before;
	}

	/** Forgets the last use of `name`, at index `use` with `operand`, if that waits. */
	withdraw(name: number, use: number, operand: number): void {
		const at = name * NAME_LENGTH + Name.use;
		if (this.#names[at] === use + 1) this.#names[at] = operand;
	}

	#rowOf(name: number): number {
		return this.#names[name * NAME_LENGTH + Name.row] ?? 0;
	}

	#declareIn(scope: number, name: number, slot: number, variableAt: number): void {
		const at = name * NAME_LENGTH + Name.row;
		if (at >= this.#names.length) this.#names = grown(this.#names, at + 1);
		const row = this.#rowsEnd;
		this.#rowsEnd += ROW_LENGTH;
		if (this.#rowsEnd > this.#rows.length) this.#rows = grown(this.#rows, this.#rowsEnd);
		const rows = this.#rows;
		const last = scope * SCOPE_LENGTH + Scope.last;
		rows[row + Row.name] = name;
		rows[row + Row.slot] = slot;
		rows[row + Row.scope] = scope;
		rows[row + Row.shadowed] = this.#names[at]!;
		rows[row + Row.previous] = this.#scopes[last]!;
		rows[row + Row.variableAt] = variableAt;
		this.#scopes[last] = row;
		this.#names[at] = row;
	}
}
