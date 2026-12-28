import {
	emitSuperGet,
	emitSuperSet,
	mapPrivateFunctions,
	prepareSuperProperty,
	readPrivateMember,
	writePrivateMember,
} from "../class-emission.ts";
import type { PrivateReference, SuperReference } from "../class-emission.ts";
import { Op } from "../ir.ts";
import type { SsaBuilder } from "../ssa.ts";
import type { HiddenBinding, PrivateName } from "./classes-hidden.ts";
import type { Locals } from "./locals.ts";

/** What the stack has for the first held key, and one less for each after that. */
const FIRST = -16;

interface HeldPrivate extends PrivateReference {
	/** Where the name is. */
	readonly position: number;
}

/**
 * The keys of accesses to private members and to those of `super`. They are no values of the
 * program, so the stack has a negative number for each, which every access looks up.
 */
export class HeldKeys {
	readonly #builder: SsaBuilder;
	readonly #locals: Locals;
	/** Hears of the private name in an access at a position. */
	readonly #remember: (position: number, name: string) => void;
	readonly #keys: Array<HeldPrivate | SuperReference> = [];

	constructor(
		builder: SsaBuilder,
		locals: Locals,
		remember: (position: number, name: string) => void,
	) {
		this.#builder = builder;
		this.#locals = locals;
		this.#remember = remember;
	}

	static isHeld(key: number): boolean {
		return key <= FIRST;
	}

	/** `brand` is the one that `object` is known to have, if any. */
	holdPrivate(
		object: number,
		name: string,
		{ key, functions }: PrivateName,
		brand: HiddenBinding | undefined,
		position: number,
	): number {
		const builder = this.#builder;
		const locals = this.#locals;
		const value = key.read(builder, locals, position);
		// Most private names are those of fields, and code has an access to one nearly everywhere.
		if (functions === undefined)
			return this.#hold({ kind: "private", object, key: value, name, position });
		return this.#hold({
			kind: "private",
			object,
			key: value,
			name,
			position,
			methods: mapPrivateFunctions(
				functions,
				(hidden) => () => hidden.read(builder, locals, position),
			),
			branded: brand === key,
		});
	}

	holdSuper(receiver: number, key: number, home: number, position: number): number {
		return this.#hold(prepareSuperProperty(this.#builder, receiver, key, home, position));
	}

	#hold(key: HeldPrivate | SuperReference): number {
		return FIRST + 1 - this.#keys.push(key);
	}

	/** The private name that the right operand of an `in` can have. */
	test(key: number): { readonly key: number; readonly position: number } {
		const held = this.#keys[FIRST - key]!;
		if (held.kind !== "private") throw new Error("Only a private name can be looked for");
		this.#remember(held.position, held.name);
		return held;
	}

	/** The same for a read and a write, which convert a key of any type once. */
	convert(key: number, position: number): number {
		const held = this.#keys[FIRST - key]!;
		const builder = this.#builder;
		if (held.kind === "private" || builder.operation(held.key) === Op.Number) return key;
		const converted = builder.emit(Op.PropertyKey, position, held.object, held.key);
		return this.#hold({ ...held, key: converted });
	}

	read(key: number, position: number): number {
		const held = this.#keys[FIRST - key]!;
		return held.kind === "private"
			? readPrivateMember(this.#builder, held, position, this.#remember)
			: emitSuperGet(this.#builder, held, position);
	}

	write(key: number, value: number, strict: boolean, position: number): void {
		const held = this.#keys[FIRST - key]!;
		if (held.kind === "private")
			writePrivateMember(this.#builder, held, value, position, this.#remember);
		else emitSuperSet(this.#builder, held, value, strict, position);
	}
}
