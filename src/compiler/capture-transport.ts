import { NO_SOURCE, Op } from "./ir.ts";
import type { CapturedLiteral, SsaBuilder } from "./ssa.ts";
import { VerificationError } from "./verify-ssa.ts";

/**
 * A value or a context of a family that the closures in it can hold. It only names the binding, so
 * a function can be lowered with it once the family that has it is gone.
 */
export interface CapturedBinding {
	/** The family that has it. */
	readonly owner: string;
	/** Unique among the bindings of that family. */
	readonly key: string;
}

/** Such a binding in the family that has it, while that is lowered. */
export interface OwnBinding {
	readonly reference: CapturedBinding;
	/** The variable with its value, or `directSource` of the only value that it ever has. */
	source: number | undefined;
	/** The vectors that get it once it has its value, while closures are made ahead of that. */
	awaited: Array<{ readonly key: string; readonly vector: number }> | undefined;
	/** Whether a closure has a copy, which a later write wouldn't change. */
	taken: boolean;
}

/** What a source is for a value that dominates everything that reads it. Variables aren't negative. */
export function directSource(value: number): number {
	return ~value;
}

/** What the vector of a closure that `enclosing` makes calls a binding. */
function captureName(
	{ owner, key }: CapturedBinding,
	enclosing: string | undefined,
): string {
	return owner === enclosing ? key : `\0${owner}\0${key}`;
}

/**
 * The bindings that one family hands to the closures in it, and those that it got itself. What a
 * closure holds is known before anything lowers it, so its vector is complete when it is made.
 */
export class CaptureTransport {
	readonly #family: string;
	readonly #builder: SsaBuilder;
	/** The family that makes this one. */
	readonly #enclosing: string | undefined;
	readonly #captures: ReadonlyArray<CapturedBinding>;
	/** The names in the vector that this one is made with, once it reads one. */
	#held: ReadonlySet<string> | undefined;
	#own: Map<string, OwnBinding> | undefined;

	constructor(
		builder: SsaBuilder,
		family: string,
		enclosing: string | undefined,
		captures: ReadonlyArray<CapturedBinding>,
	) {
		this.#builder = builder;
		this.#family = family;
		this.#enclosing = enclosing;
		this.#captures = captures;
	}

	/** Adds a binding of this family, which can get its `source` later on. */
	declare(key: string, source?: number): OwnBinding {
		const bindings = (this.#own ??= new Map<string, OwnBinding>());
		if (bindings.has(key)) this.#fail(`${key} is declared twice`);
		const own: OwnBinding = {
			reference: { owner: this.#family, key },
			source,
			awaited: undefined,
			taken: false,
		};
		bindings.set(key, own);
		return own;
	}

	/** Reads a binding of this family or one that it got. */
	read(binding: CapturedBinding, position: number): number {
		if (binding.owner === this.#family)
			return this.#valueOf(this.#ownBinding(binding.key), position);
		const name = captureName(binding, this.#enclosing);
		this.#held ??= new Set(
			this.#captures.map((each) => captureName(each, this.#enclosing)),
		);
		if (!this.#held.has(name))
			this.#fail(`it reads ${binding.key} of ${binding.owner}, which it isn't made with`);
		return this.#builder.emit(Op.CaptureRead, position, this.#builder.binding(name));
	}

	/** What `own` is now if that is a literal, which a function repeats instead of holding it. */
	literalOf(own: OwnBinding, position: number): CapturedLiteral | undefined {
		if (own.awaited !== undefined) return undefined;
		return this.#builder.literalOf(this.#valueOf(own, position));
	}

	/** Makes the closure of `family` at `position`, which holds `captures`. */
	close(
		family: string,
		captures: ReadonlyArray<CapturedBinding>,
		position: number,
	): number {
		const builder = this.#builder;
		const names = captures.map((binding) => captureName(binding, this.#family));
		const vector = builder.emit(Op.Captures, position, builder.vector(names));
		for (const [index, binding] of captures.entries()) {
			const key = names[index]!;
			const own =
				binding.owner === this.#family ? this.#ownBinding(binding.key) : undefined;
			if (own?.awaited !== undefined) {
				own.awaited.push({ key, vector });
				continue;
			}
			const value =
				own === undefined ? this.read(binding, position) : this.#valueOf(own, position);
			if (own !== undefined) own.taken = true;
			this.#store(key, value, vector, position);
		}
		return builder.emit(Op.Closure, position, builder.closure(family), vector);
	}

	/** Lets closures hold `own` ahead of its value, as none of them runs before it has that. */
	tie(own: OwnBinding): void {
		own.awaited = [];
	}

	/** Gives a tied binding to the closures that wait for it. */
	settle(own: OwnBinding): void {
		const { awaited } = own;
		own.awaited = undefined;
		if (awaited === undefined || awaited.length === 0) return;
		const value = this.#valueOf(own, NO_SOURCE);
		own.taken = true;
		for (const { key, vector } of awaited) this.#store(key, value, vector, NO_SOURCE);
	}

	#valueOf({ source, reference }: OwnBinding, position: number): number {
		if (source === undefined)
			return this.#fail(`${reference.key} is read before it has a value`);
		return source < 0
			? this.#builder.resolve(~source)
			: this.#builder.read(source, position);
	}

	#ownBinding(key: string): OwnBinding {
		return this.#own?.get(key) ?? this.#fail(`it has no binding ${key}`);
	}

	#store(key: string, value: number, vector: number, position: number): void {
		const builder = this.#builder;
		builder.emit(Op.CaptureStore, position, builder.binding(key), value, vector);
	}

	#fail(rule: string): never {
		throw new VerificationError(`the captures of ${this.#family}`, rule);
	}
}
