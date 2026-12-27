import { grown } from "./columns.ts";

/** What `resolve` answers for a name that the innermost scope doesn't declare. */
export const UNRESOLVED = -1;

/** The columns of a declaration. */
const Row = { name: 0, slot: 1, shadowed: 2 } as const;
const ROW_LENGTH = 3;
/** Row 0 stands for no declaration. */
const FIRST_ROW = ROW_LENGTH;

/**
 * Resolves names while the parser reads them. The declarations of all open scopes are rows of
 * one stack, and each name knows its innermost one, which knows the one it shadows. Opening or
 * closing a scope then costs what it declares and nothing for what it doesn't.
 *
 * Only a use directly in the scope that declares its name resolves at once: anywhere deeper,
 * a declaration further on in the source can still come between the two.
 */
export class Binder {
	/** By name: the row of its innermost declaration, or 0. */
	#innermost = new Int32Array(256);
	#rows = new Int32Array(64);
	#end = FIRST_ROW;
	/** Per open scope: the first row that is its own. */
	readonly #scopes: Array<number> = [];

	openScope(): void {
		this.#scopes.push(this.#end);
	}

	closeScope(): void {
		const first = this.#scopes.pop()!;
		const rows = this.#rows;
		while (this.#end > first) {
			this.#end -= ROW_LENGTH;
			this.#innermost[rows[this.#end + Row.name]!] = rows[this.#end + Row.shadowed]!;
		}
	}

	/**
	 * Declares `name` in the innermost scope, as `slot` of what the scope belongs to. The last
	 * declaration of a name holds. Returns whether the scope had one already, which is up to
	 * the parser to allow.
	 */
	declare(name: number, slot: number): boolean {
		if (name >= this.#innermost.length)
			this.#innermost = grown(this.#innermost, name + 1);
		const at = this.#end;
		this.#end += ROW_LENGTH;
		if (this.#end > this.#rows.length) this.#rows = grown(this.#rows, this.#end);
		const shadowed = this.#innermost[name]!;
		this.#rows[at + Row.name] = name;
		this.#rows[at + Row.slot] = slot;
		this.#rows[at + Row.shadowed] = shadowed;
		this.#innermost[name] = at;
		return shadowed >= this.#scopes.at(-1)!;
	}

	resolve(name: number): number {
		const row = this.#innermost[name] ?? 0;
		return row >= this.#scopes.at(-1)! ? this.#rows[row + Row.slot]! : UNRESOLVED;
	}
}
