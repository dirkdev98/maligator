import type { CaptureBinding } from "../capture-transport.ts";
import { mapPrivateFunctions } from "../class-emission.ts";
import type { EvalScopeBinding, EvalScopeLayout } from "../eval-scope.ts";
import { readReceiverContext, requireReceiver } from "../invocation-emission.ts";
import { NO_SOURCE, Op } from "../ir.ts";
import type { ModuleTarget } from "../module-names.ts";
import { emitRuntime } from "../ssa.ts";
import type { SsaBuilder } from "../ssa.ts";
import { emitString } from "../string-emission.ts";
import type { PrivateName } from "./classes-hidden.ts";
import type { Locals, OuterLocal } from "./locals.ts";

/** A name that the code of a direct `eval` finds with the code that calls it. */
export interface CallerName {
	readonly kind: "caller";
	readonly binding: EvalScopeBinding;
}

/**
 * An object that has a name or not while the program runs: that of a `with`, or the variables
 * that sloppy `eval` has added to a function.
 */
export interface NameRecord {
	/** In the function that has it, or where the caller of `eval` keeps it. */
	readonly at: CaptureBinding | number;
	/** Whether it is of a `with`, whose methods are called on it. */
	readonly isObject: boolean;
}

/** A name that has to be looked for in `records`, the innermost first, at each use. */
export interface DynamicName {
	readonly kind: "dynamic";
	readonly records: ReadonlyArray<NameRecord>;
	/** What it stands for if none has it. Without this it is a local of the function itself. */
	readonly target: ModuleTarget | OuterLocal | CallerName | undefined;
}

/** What `name` stands for in the code of an `eval` with `layout`, if the caller has a say in it. */
export function callerAnswer(
	{ environments }: EvalScopeLayout,
	name: string,
	target: ModuleTarget,
): ModuleTarget | CallerName | DynamicName {
	const records: Array<NameRecord> = [];
	let found: ModuleTarget | CallerName = target;
	for (const { bindings, object, variables } of environments) {
		const binding = bindings.find((each) => each.name === name);
		if (binding !== undefined) {
			found = { kind: "caller", binding };
			break;
		}
		if (object !== undefined) records.push({ at: object, isObject: true });
		if (variables !== undefined) records.push({ at: variables, isObject: false });
	}
	return records.length === 0 ? found : { kind: "dynamic", records, target: found };
}

/** The names that a `var` of the code of `eval` can't have, as something lexical around it does. */
export function lexicalConflicts({
	environments,
	variableEnvironment,
}: EvalScopeLayout): ReadonlySet<string> {
	const conflicts = new Set<string>();
	for (const [index, { bindings, simpleCatch }] of environments.entries()) {
		if (index === variableEnvironment) break;
		if (!simpleCatch) for (const { name } of bindings) conflicts.add(name);
	}
	return conflicts;
}

/** The function that uses a name. */
export interface NameUser {
	readonly builder: SsaBuilder;
	readonly locals: Locals;
	readonly strict: boolean;
	readonly reject: (position: number, message: string) => void;
}

/** What the code of a direct `eval` gets from the code that calls it, by its place in there. */
export class CallerEnvironment {
	readonly layout: EvalScopeLayout;
	readonly #environment: CaptureBinding;

	/** Takes it out of the only argument of the program that `builder` is of. */
	constructor(builder: SsaBuilder, layout: EvalScopeLayout) {
		this.layout = layout;
		const variable = builder.newVariable();
		builder.write(variable, builder.emit(Op.Param, NO_SOURCE, 0));
		this.#environment = { owner: builder, variable, key: "<eval environment>" };
	}

	at(
		{ builder, locals }: Pick<NameUser, "builder" | "locals">,
		index: number,
		position: number,
	): number {
		return emitRuntime(builder, "rawContext", position, [
			locals.take(this.#environment, position),
			builder.number(index, position),
		]);
	}

	/** The `this` around the code, if the caller has one. */
	receiver(user: NameUser, position: number): number | undefined {
		const { receiver } = this.layout;
		if (receiver === undefined) return undefined;
		const value = this.at(user, receiver.index, position);
		if (receiver.slot === undefined) return value;
		const { builder } = user;
		return requireReceiver(
			builder,
			readReceiverContext(builder, value, receiver.slot, position),
			position,
		);
	}

	newTarget(user: NameUser, position: number): number {
		const { newTarget } = this.layout;
		return newTarget === undefined
			? user.builder.emit(Op.Undefined, position)
			: this.at(user, newTarget, position);
	}

	/** What `name`, with its `#`, stands for in the classes around the caller. */
	privateName(name: string): PrivateName | undefined {
		const found = this.layout.privateNames?.find((each) => `#${each.name}` === name);
		if (found === undefined) return undefined;
		const { index, methods } = found;
		return {
			key: {
				read: (builder, locals, position) =>
					this.at({ builder, locals }, index, position),
			},
			...(methods && {
				functions: mapPrivateFunctions(methods, (cell) => ({
					read: (builder, locals, position) =>
						emitRuntime(builder, "readContext", position, [
							this.at({ builder, locals }, cell.index, position),
							builder.number(cell.slot, position),
							emitString(builder, name, position),
						]),
				})),
			}),
		};
	}

	read(user: NameUser, { name, location }: EvalScopeBinding, position: number): number {
		const { builder } = user;
		if (location.kind === "unsupported") {
			user.reject(position, `unsupported direct eval binding \`${name}\``);
			return builder.emit(Op.Undefined, position);
		}
		const value = this.at(user, location.index, position);
		if (location.kind === "value") return value;
		if (location.kind === "import")
			return builder.emit(Op.CallValue, position, value, builder.operandList([]), 0);
		return emitRuntime(
			builder,
			location.kind === "cell" ? "readContext" : "evalModuleRead",
			position,
			[
				value,
				builder.number(location.slot, position),
				emitString(builder, name, position),
			],
		);
	}

	/** Assigns `value` at `position` to a name that is at `nameAt`. */
	write(
		user: NameUser,
		binding: EvalScopeBinding,
		value: number,
		nameAt: number,
		position: number,
	): void {
		const { name, kind, location } = binding;
		const { builder } = user;
		if (location.kind === "unsupported") {
			user.reject(nameAt, `unsupported direct eval binding \`${name}\``);
			return;
		}
		if (kind !== "mutable") {
			// One that has no value yet is the error that comes first. An import always has one.
			if (location.kind !== "import") this.read(user, binding, nameAt);
			if (kind !== "function-name" || user.strict)
				emitRuntime(builder, "assignConstant", position, []);
			return;
		}
		if (location.kind === "value" || location.kind === "import")
			throw new Error("a mutable eval binding must have a cell");
		const context = this.at(user, location.index, position);
		const slot = builder.number(location.slot, position);
		const text = emitString(builder, name, nameAt);
		if (location.kind === "cell")
			emitRuntime(builder, "assignContext", position, [context, slot, value, text]);
		else emitRuntime(builder, "evalModuleAssign", position, [context, slot, text, value]);
	}
}
