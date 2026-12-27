import type { CaptureBinding } from "../capture-transport.ts";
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
import type { Invocation } from "./classes-invocation.ts";
import { VisibleKind } from "./closure-plan.ts";
import type { VisibleScope } from "./closure-plan.ts";
import type { ActiveNameRecord } from "./dynamic-scope-names.ts";
import type { CallerEnvironment, NameUser } from "./entries-eval.ts";
import { LocalKind } from "./hir.ts";
import type { BodyReader } from "./hir.ts";
import type { Locals } from "./locals.ts";

/** A cell in the live environment of the activation that owns it. */
export interface EvalCell {
	readonly context: CaptureBinding;
	readonly slot: number;
}

interface EvalFrame {
	readonly reader: BodyReader;
	readonly scopes: ReadonlyArray<VisibleScope>;
	readonly records: ReadonlyArray<ActiveNameRecord> | undefined;
	readonly locals: Locals;
	readonly projected: Pick<ReadonlyMap<number, unknown>, "has"> | undefined;
	readonly separateParameterVariables: boolean;
}

type PrivateName = NonNullable<EvalScopeLayout["privateNames"]>[number];

interface LiveScope {
	readonly start: number;
	readonly scope?: VisibleScope;
	readonly object?: CaptureBinding;
	variables?: CaptureBinding;
}

interface EvalInvocation {
	readonly invocation: Invocation;
	readonly hasOwn: boolean;
	readonly isInitializer: boolean;
	readonly hasSuperHome: boolean;
	readonly receiverCell: EvalCell | undefined;
}

/** Gives a direct eval a way to reach each live location, even one shared by several names. */
export class EvalLayout {
	readonly environments: Array<EvalScopeEnvironment> = [];
	readonly values: Array<number> = [];
	readonly privateNames = new Map<string, PrivateName>();
	variableEnvironment: number | undefined;
	hasWith = false;
	readonly #contexts = new Map<CaptureBinding, number>();
	readonly #user: NameUser;
	readonly #position: number;

	constructor(user: NameUser, position: number) {
		this.#user = user;
		this.#position = position;
	}

	add(value: number): number {
		return this.values.push(value) - 1;
	}

	capture(binding: CaptureBinding): number {
		let index = this.#contexts.get(binding);
		if (index === undefined) {
			index = this.add(this.#user.locals.take(binding, this.#position));
			this.#contexts.set(binding, index);
		}
		return index;
	}

	cell({ context, slot }: EvalCell): { readonly index: number; readonly slot: number } {
		return { index: this.capture(context), slot };
	}

	/** A child sees the scopes at its declaration even when the closure is made early. */
	frame(
		{ reader, scopes, records, locals, projected, separateParameterVariables }: EvalFrame,
		at: number,
		isCurrent: boolean,
	): void {
		const open: Array<LiveScope> = [];
		for (const scope of scopes)
			if (scope.from <= at && at < scope.to) open.push({ start: scope.start, scope });
		let ownRecord: CaptureBinding | undefined;
		for (const { start, record } of records ?? []) {
			if (record.isObject) {
				this.hasWith = true;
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
		open.sort((left, right) => right.start - left.start);
		for (const { scope, object, variables } of open) {
			const bindings: Array<EvalScopeBinding> = [];
			for (const slot of scope?.slots ?? []) {
				const name = reader.bindingName(slot);
				if (name.startsWith("<") || name.startsWith("\0") || name === "this") continue;
				if (projected?.has(slot)) continue;
				const addressed = locals.cell(slot);
				if (addressed === undefined)
					throw new VerificationError(
						`eval layout of ${this.#user.builder.name}`,
						`${name} has no live cell`,
					);
				const kind = reader.localKind(slot);
				bindings.push({
					name,
					kind:
						kind === LocalKind.self
							? "function-name"
							: kind === LocalKind.const
								? "immutable"
								: "mutable",
					location: { kind: "cell", ...this.cell(addressed) },
				});
			}
			this.append(
				bindings,
				object,
				variables,
				scope?.kind === VisibleKind.catchName,
				isCurrent && variables !== undefined && variables === ownRecord,
			);
		}
	}

	/** Includes an empty variable scope's index even if it supplies no environment. */
	append(
		bindings: ReadonlyArray<EvalScopeBinding>,
		object: CaptureBinding | undefined,
		variables: CaptureBinding | undefined,
		simpleCatch: boolean,
		currentVariables: boolean,
	): void {
		if (currentVariables) this.variableEnvironment = this.environments.length;
		if (bindings.length === 0 && object === undefined && variables === undefined) return;
		this.environments.push({
			bindings,
			...(object === undefined ? {} : { object: this.capture(object) }),
			...(variables === undefined ? {} : { variables: this.capture(variables) }),
			...(simpleCatch ? { simpleCatch: true } : {}),
		});
	}

	/** Invocation indices follow the environments so inherited locations can be shared. */
	finish(
		context: EvalScopeLayout["context"],
		moduleScope: ReadonlyMap<string, ModuleBinding> | undefined,
		caller: CallerEnvironment | undefined,
		isProgram: boolean,
		{ invocation, hasOwn, isInitializer, hasSuperHome, receiverCell }: EvalInvocation,
	): readonly [number, number] {
		const { builder, strict } = this.#user;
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
		const superHome = hasSuperHome
			? this.add(invocation.superHome(position))
			: hasOwn || inherited?.superHome === undefined
				? undefined
				: inherit(inherited.superHome);
		const inheritedSuper =
			!hasOwn && !classInitializer ? inherited?.superCall : undefined;
		const descriptor: EvalScopeLayout = {
			strict,
			context,
			environments: this.environments,
			receiver,
			newTarget,
			classInitializer,
			variableEnvironment: this.variableEnvironment,
			superHome,
			superCall: inheritedSuper && {
				constructor: inherit(inheritedSuper.constructor),
				invoke: inherit(inheritedSuper.invoke),
			},
			...(this.privateNames.size > 0
				? { privateNames: [...this.privateNames.values()] }
				: {}),
		};
		return emitEvalLayout(builder, descriptor, this.values, position);
	}
}
