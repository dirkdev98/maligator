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

/** The columns of a name. */
const Name = {
	/** Its innermost declaration. */
	row: 0,
	/** One more than the index of the last operation that waits for its slot, or 0. */
	use: 1,
	/** The function that this operation is in, by its number: one more than are around it. */
	function: 2,
} as const;
const NAME_LENGTH = 3;
const NO_FUNCTION = 0;

/** What `#waiting` has for a name: that, and its use and function from before this one. */
const WAITING_LENGTH = 3;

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
 * Each function has such uses of its own. What still waits when it closes gets a slot outside
 * it, and that counts as one use by the function around it.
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
	/** The innermost function, by its number. */
	#level = NO_FUNCTION;
	/** By function: the scope with its parameters and `var`s, and what waited before it. */
	readonly #functionScopes = [NO_SCOPE];
	readonly #waitingBefore = [0];
	/** The names that uses wait for, and some that they no longer do; see `WAITING_LENGTH`. */
	readonly #waiting: Array<number> = [];
	/** By outer slot of the function that closed last: its name and its first position. */
	readonly #outers: Array<number> = [];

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

	/** Opens the scope with the parameters and `var`s of a function, which starts at `start`. */
	openFunction(start: number): void {
		this.openScope(start);
		this.#level++;
		this.#functionScopes[this.#level] = this.#scope;
		this.#waitingBefore[this.#level] = this.#waiting.length;
	}

	/** Where the innermost scope starts. */
	get scopeStart(): number {
		return this.#scopes[this.#scope * SCOPE_LENGTH + Scope.start]!;
	}

	/** Whether the innermost scope isn't that of a function. */
	get isInBlock(): boolean {
		return this.#scope !== this.#functionScopes[this.#level];
	}

	/** Gives the uses in the scope that wait for what it declares their slot in `writer`. */
	closeScope(writer: BodyWriter): void {
		const rows = this.#rows;
		const names = this.#names;
		const scope = this.#scope-- * SCOPE_LENGTH;
		const start = this.#scopes[scope + Scope.start]!;
		for (let row = this.#scopes[scope + Scope.last]!; row !== 0;) {
			const name = rows[row + Row.name]! * NAME_LENGTH;
			if (names[name + Name.function] === this.#level) {
				let use = names[name + Name.use]!;
				while (use !== 0 && writer.position(use - 1) >= start)
					use = earlier(use, writer.settle(use - 1, rows[row + Row.slot]!));
				names[name + Name.use] = use;
			}
			names[name + Name.row] = rows[row + Row.shadowed]!;
			row = rows[row + Row.previous]!;
		}
	}

	/**
	 * Closes the scope of a function. Each name that it uses and doesn't declare gets one slot
	 * outside it, whatever is around the function. But for `self`, which a function expression
	 * calls itself: that has the local at `selfSlot`.
	 */
	closeFunction(writer: BodyWriter, self: number, selfSlot: number): void {
		// Not when a block closes: a `var` in it has its row among those of the block.
		this.#rowsEnd = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.rows]!;
		this.closeScope(writer);
		const names = this.#names;
		const waiting = this.#waiting;
		const before = this.#waitingBefore[this.#level--]!;
		this.#outers.length = 0;
		for (let index = before; index < waiting.length; index += WAITING_LENGTH) {
			const name = waiting[index]!;
			const at = name * NAME_LENGTH;
			let use = names[at + Name.use]!;
			names[at + Name.use] = waiting[index + 1]!;
			names[at + Name.function] = waiting[index + 2]!;
			// A scope declared the name, or it was a label.
			if (use === 0) continue;
			let first = writer.position(use - 1);
			const operand = name === self ? selfSlot : writer.outer(name, first);
			do {
				first = Math.min(first, writer.position(use - 1));
				use = earlier(use, writer.settle(use - 1, operand));
			} while (use !== 0);
			if (operand < 0) this.#outers.push(name, first);
		}
		waiting.length = before;
	}

	/** How many outer slots the function has that closed last. */
	get outers(): number {
		return this.#outers.length / 2;
	}

	/** The name of an outer slot of that function. */
	outerName(slot: number): number {
		return this.#outers[2 * slot]!;
	}

	/** Where it uses that name first. */
	outerPosition(slot: number): number {
		return this.#outers[2 * slot + 1]!;
	}

	/**
	 * Declares `name` in the innermost scope, as `slot` of what the scope belongs to: a
	 * parameter at `variableAt`, or something lexical. The last declaration of a name holds.
	 * Returns whether the scope has another one, or a `var` of that name inside it, which is
	 * up to the parser to allow.
	 */
	declare(name: number, slot: number, variableAt = LEXICAL): boolean {
		const row = this.#rowOf(name);
		const scope = this.#rows[row + Row.scope]!;
		const start = this.#scopes[this.#scope * SCOPE_LENGTH + Scope.start]!;
		// The name of a function is from the scope around it, though further on than its start.
		const isTaken =
			scope === this.#scope ||
			(scope >= this.#functionScopes[this.#level]! &&
				this.#rows[row + Row.variableAt]! >= start);
		this.#declareIn(this.#scope, name, slot, variableAt);
		return isTaken;
	}

	/**
	 * The slot that the function already has for a `var` of `name` at `position`. Without one,
	 * `declareVariable` has to follow, unless the answer is a `CONFLICT`.
	 */
	variable(name: number, position: number): number {
		const row = this.#rowOf(name);
		if (this.#rows[row + Row.scope]! < this.#functionScopes[this.#level]!)
			return UNRESOLVED;
		if (this.#rows[row + Row.variableAt] === LEXICAL) return CONFLICT;
		this.#rows[row + Row.variableAt] = position;
		return this.#rows[row + Row.slot]!;
	}

	/** Declares `name` in the scope of the function, from any scope in it. */
	declareVariable(name: number, slot: number, position: number): void {
		this.#declareIn(this.#functionScopes[this.#level]!, name, slot, position);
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
		const at = name * NAME_LENGTH;
		if (at + NAME_LENGTH > this.#names.length)
			this.#names = grown(this.#names, at + NAME_LENGTH);
		const names = this.#names;
		const isFirst = names[at + Name.function] !== this.#level;
		const before = isFirst ? 0 : names[at + Name.use]!;
		if (isFirst) {
			this.#waiting.push(name, names[at + Name.use]!, names[at + Name.function]!);
			names[at + Name.function] = this.#level;
		}
		names[at + Name.use] = use + 1;
		return before;
	}

	/** Forgets the last use of `name`, at index `use` with `operand`, if that waits. */
	withdraw(name: number, use: number, operand: number): void {
		const at = name * NAME_LENGTH;
		const isWaiting =
			this.#names[at + Name.function] === this.#level &&
			this.#names[at + Name.use] === use + 1;
		if (isWaiting) this.#names[at + Name.use] = operand;
	}

	#rowOf(name: number): number {
		return this.#names[name * NAME_LENGTH + Name.row] ?? 0;
	}

	#declareIn(scope: number, name: number, slot: number, variableAt: number): void {
		const at = name * NAME_LENGTH + Name.row;
		if (at >= this.#names.length) this.#names = grown(this.#names, at + NAME_LENGTH);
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
