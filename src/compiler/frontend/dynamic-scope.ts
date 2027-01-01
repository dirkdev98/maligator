import type { CapturedBinding } from "../capture-transport.ts";
import { mapPrivateFunctions } from "../class-emission.ts";
import {
	emitEvalLayout,
	emitEvalModuleEnvironment,
	inheritEvalScope,
} from "../eval-call-emission.ts";
import type {
	EvalScopeBinding,
	EvalScopeEnvironment,
	EvalScopeLayout,
} from "../eval-scope.ts";
import { Op } from "../ir.ts";
import type { ModuleBinding } from "../module-names.ts";
import { VerificationError } from "../verify-ssa.ts";
import { readHidden } from "./classes-hidden.ts";
import type { PrivateNamesOf } from "./classes-hidden.ts";
import type { Invocation } from "./classes-invocation.ts";
import { VisibleKind } from "./closure-plan.ts";
import type { VisibleScope } from "./closure-plan.ts";
import type { ActiveNameRecord } from "./dynamic-scope-names.ts";
import type { CallerEnvironment, NameUser } from "./eval-context.ts";
import type {
	CapturedCell,
	EvalEnvironment,
	EvalFrame,
	HiddenBinding,
	PrivateNames,
} from "./family.ts";
import { LocalKind } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import type { Locals } from "./locals.ts";

/** The code that an `EvalFrame` is of. */
interface FrameCode {
	readonly reader: BodyReader;
	readonly scopes: ReadonlyArray<VisibleScope>;
	readonly records: ReadonlyArray<ActiveNameRecord> | undefined;
	readonly locals: Locals;
	readonly projected: Pick<ReadonlyMap<number, unknown>, "has"> | undefined;
	readonly separateParameterVariables: boolean;
	/** The classes around the code, from the outside in. */
	readonly classes: ReadonlyArray<PrivateNamesOf>;
}

type LayoutPrivateName = NonNullable<EvalScopeLayout["privateNames"]>[number];

interface LiveScope {
	readonly start: number;
	readonly scope?: VisibleScope;
	readonly object?: CapturedBinding;
	variables?: CapturedBinding;
	privates?: PrivateNamesOf["privates"];
}

interface EvalInvocation {
	readonly invocation: Invocation;
	/** Whether the code runs for a class: as the value of a field or as a static element. */
	readonly isInitializer: boolean;
	/** Makes the function that does what comes after the arguments of a `super()`. */
	readonly superInvoker: () => number;
}

/**
 * What a direct `eval` at the operation `at` can name of `code`. A child sees the scopes at its
 * declaration even when the closure is made early. The code is the one with the `eval` if it
 * `isCurrent`.
 */
export function evalFrame(
	{
		reader,
		scopes,
		records,
		locals,
		projected,
		separateParameterVariables,
		classes,
	}: FrameCode,
	at: number,
	isCurrent: boolean,
): EvalFrame {
	const open: Array<LiveScope> = [];
	for (const scope of scopes)
		if (scope.from <= at && at < scope.to) open.push({ start: scope.start, scope });
	let hasWith = false;
	let ownRecord: CapturedBinding | undefined;
	for (const { start, record } of records ?? []) {
		if (record.isObject) {
			hasWith = true;
			open.push({ start, object: record.at });
		} else {
			const at = open.findIndex(
				({ scope }) => scope?.kind === VisibleKind.variables && scope.start === start,
			);
			if (at < 0) open.push({ start, variables: record.at });
			else if (start === 0 && separateParameterVariables)
				// Parameter bindings are lexical to their initializers' eval vars.
				open.splice(at + 1, 0, { start, variables: record.at });
			else open[at]!.variables = record.at;
			ownRecord = record.at;
		}
	}
	for (const { start, hasName, privates } of classes) {
		if (privates.size === 0) continue;
		// Of what starts at the same place, the class is the innermost.
		const named = hasName ? open.find(({ scope }) => scope?.start === start) : undefined;
		if (named === undefined) open.unshift({ start, privates });
		else named.privates = privates;
	}
	// A `with` that the scope around it starts with is inside of that.
	const depth = ({ object }: LiveScope) => Number(object !== undefined);
	open.sort((left, right) => right.start - left.start || depth(right) - depth(left));
	const environments: Array<EvalEnvironment> = [];
	for (const { scope, object, variables, privates } of open) {
		const bindings: Array<EvalEnvironment["bindings"][number]> = [];
		for (const slot of scope?.slots ?? []) {
			const name = reader.bindingName(slot);
			if (name.startsWith("<") || name.startsWith("\0") || name === "this") continue;
			if (projected?.has(slot)) continue;
			const cell = locals.cell(slot);
			if (cell === undefined)
				throw new VerificationError("the eval layout", `${name} has no live cell`);
			const kind = reader.localKind(slot);
			bindings.push({
				name,
				kind:
					kind === LocalKind.self
						? "function-name"
						: kind === LocalKind.const
							? "immutable"
							: "mutable",
				cell,
			});
		}
		environments.push({
			bindings,
			...(object === undefined ? {} : { object }),
			...(variables === undefined ? {} : { variables }),
			...(scope?.kind === VisibleKind.catchName ? { simpleCatch: true } : {}),
			...(privates === undefined ? {} : { privates: [...privates] }),
			...(isCurrent && variables !== undefined && variables === ownRecord
				? { isOwn: true }
				: {}),
		});
	}
	return { hasWith, environments };
}

/** Gives a direct eval a way to reach each live location, even one shared by several names. */
export class EvalLayout {
	readonly environments: Array<EvalScopeEnvironment> = [];
	readonly values: Array<number> = [];
	readonly privateNames = new Map<string, LayoutPrivateName>();
	variableEnvironment: number | undefined;
	hasWith = false;
	/** By the family of a binding and its key there: where its value is. */
	readonly #indices = new Map<string, number>();
	readonly #user: NameUser;
	readonly #position: number;

	constructor(user: NameUser, position: number) {
		this.#user = user;
		this.#position = position;
	}

	add(value: number): number {
		return this.values.push(value) - 1;
	}

	capture(binding: CapturedBinding): number {
		const name = `${binding.owner}\0${binding.key}`;
		let index = this.#indices.get(name);
		if (index === undefined) {
			index = this.add(this.#user.captures.read(binding, this.#position));
			this.#indices.set(name, index);
		}
		return index;
	}

	cell({ context, place }: CapturedCell): {
		readonly index: number;
		readonly slot: number;
	} {
		return { index: this.capture(context), slot: place };
	}

	/** Adds the scopes of a function around the ones before it. */
	frame({ hasWith, environments }: EvalFrame): void {
		if (hasWith) this.hasWith = true;
		for (const environment of environments) {
			const { bindings, object, variables, simpleCatch, privates, isOwn } = environment;
			// An empty variable scope has an index even if it supplies no environment.
			if (isOwn) this.variableEnvironment = this.environments.length;
			if (bindings.length > 0 || object !== undefined || variables !== undefined)
				this.environments.push({
					bindings: bindings.map(({ name, kind, cell }): EvalScopeBinding => ({
						name,
						kind,
						location: { kind: "cell", ...this.cell(cell) },
					})),
					...(object === undefined ? {} : { object: this.capture(object) }),
					...(variables === undefined ? {} : { variables: this.capture(variables) }),
					...(simpleCatch ? { simpleCatch: true } : {}),
				});
			if (privates !== undefined) this.#addPrivate(privates);
		}
	}

	/** Adds the private names that no class further in has as well. */
	#addPrivate(privates: PrivateNames): void {
		const { builder, captures } = this.#user;
		for (const [spelling, { key, functions }] of privates) {
			const name = spelling.slice(1);
			if (this.privateNames.has(name)) continue;
			this.privateNames.set(name, {
				name,
				index: this.add(readHidden(builder, captures, key, this.#position)),
				...(functions === undefined
					? {}
					: {
							methods: mapPrivateFunctions(functions, (hidden) => this.#hidden(hidden)),
						}),
			});
		}
	}

	/** Where a private function is, which a class with a direct `eval` in it has in a cell. */
	#hidden({ name, binding, place }: HiddenBinding): {
		readonly index: number;
		readonly slot: number;
	} {
		if (place === undefined || binding === undefined)
			throw new Error(`${name} has no cell`);
		return this.cell({ context: binding, place });
	}

	/** Invocation indices follow the environments so inherited locations can be shared. */
	finish(
		context: EvalScopeLayout["context"],
		moduleScope: ReadonlyMap<string, ModuleBinding> | undefined,
		caller: CallerEnvironment | undefined,
		isProgram: boolean,
		{ invocation, isInitializer, superInvoker }: EvalInvocation,
	): readonly [number, number] {
		const { builder, strict } = this.#user;
		const { isOwned: hasOwn, receiverCell } = invocation;
		const position = this.#position;
		if (moduleScope !== undefined) {
			const environment = emitEvalModuleEnvironment(
				builder,
				moduleScope,
				position,
				(value) => this.add(value),
			);
			if (environment !== undefined) this.environments.push(environment);
		}
		const inherited = caller?.layout;
		if (isProgram && inherited?.variableEnvironment !== undefined)
			this.variableEnvironment = this.environments.length + inherited.variableEnvironment;
		const inherit = inheritEvalScope(
			inherited,
			this.environments,
			this.privateNames,
			(index) => this.add(caller!.at(this.#user, index, position)),
		);
		const receiver =
			!hasOwn && inherited?.receiver !== undefined
				? { ...inherited.receiver, index: inherit(inherited.receiver.index) }
				: receiverCell !== undefined
					? this.cell(receiverCell)
					: { index: this.add(invocation.receiver(position)) };
		const classInitializer =
			isInitializer || (!hasOwn && inherited?.classInitializer === true);
		const newTarget = isInitializer
			? this.add(builder.emit(Op.Undefined, position))
			: hasOwn
				? this.add(invocation.newTarget(position))
				: inherited?.newTarget === undefined
					? undefined
					: inherit(inherited.newTarget);
		const superHome = invocation.hasSuperHome
			? this.add(invocation.superHome(position))
			: hasOwn || inherited?.superHome === undefined
				? undefined
				: inherit(inherited.superHome);
		const inheritedSuper =
			!hasOwn && !classInitializer ? inherited?.superCall : undefined;
		const superCall =
			receiverCell !== undefined && !classInitializer
				? {
						constructor: this.add(invocation.callee(position)),
						invoke: this.add(superInvoker()),
					}
				: inheritedSuper && {
						constructor: inherit(inheritedSuper.constructor),
						invoke: inherit(inheritedSuper.invoke),
					};
		const descriptor: EvalScopeLayout = {
			strict,
			context,
			environments: this.environments,
			receiver,
			newTarget,
			classInitializer,
			variableEnvironment: this.variableEnvironment,
			superHome,
			superCall,
			...(this.privateNames.size > 0
				? { privateNames: [...this.privateNames.values()] }
				: {}),
		};
		return emitEvalLayout(builder, descriptor, this.values, position);
	}
}
