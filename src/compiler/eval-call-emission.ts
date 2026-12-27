import { mapPrivateFunctions } from "./class-emission.ts";
import type {
	EvalScopeBinding,
	EvalScopeEnvironment,
	EvalScopeLayout,
} from "./eval-scope.ts";
import { MODULE_BODY } from "./graph.ts";
import { Op } from "./ir.ts";
import type { ModuleBinding } from "./module-names.ts";
import { emitRuntime } from "./ssa.ts";
import type { SsaBuilder } from "./ssa.ts";

type EvalArguments =
	| { readonly spread: false; readonly values: ReadonlyArray<number> }
	| { readonly spread: true; readonly packed: number; readonly calleeText: () => number };

/** Save the intrinsic test with the callee reference, before any argument effects. */
export function testEvalIntrinsic(
	builder: SsaBuilder,
	callee: number,
	position: number,
): number {
	return emitRuntime(builder, "isEvalIntrinsic", position, [callee]);
}

/** Build only the taken call at runtime. The live layout belongs to the intrinsic arm. */
export function emitDirectEvalCall(
	builder: SsaBuilder,
	callee: number,
	receiver: number | undefined,
	direct: number,
	args: EvalArguments,
	position: number,
	layoutOf: () => readonly [number, number],
	invoke: (values: ReadonlyArray<number>) => number,
): number {
	const evalBlock = builder.newBlock();
	const ordinary = builder.newBlock();
	const join = builder.newBlock();
	const result = builder.newVariable();
	builder.branch(direct, evalBlock, ordinary, position);
	builder.seal(evalBlock);
	builder.switchTo(evalBlock);
	const first = args.spread
		? args.packed
		: (args.values[0] ?? builder.emit(Op.Undefined, position));
	const [layout, environment] = layoutOf();
	builder.write(
		result,
		emitRuntime(builder, "directEval", position, [
			first,
			builder.emit(Op.Boolean, position, Number(args.spread)),
			layout,
			environment,
		]),
	);
	builder.jump(join, position);
	builder.seal(ordinary);
	builder.switchTo(ordinary);
	builder.write(
		result,
		args.spread
			? emitRuntime(builder, "callSpread", position, [
					callee,
					receiver ?? builder.emit(Op.Undefined, position),
					args.packed,
					args.calleeText(),
				])
			: invoke(args.values),
	);
	builder.jump(join, position);
	builder.seal(join);
	builder.switchTo(join);
	return builder.read(result, position);
}

/** The family that reads an import live whenever eval uses its local name. */
export function evalImportReader(name: string): string {
	return `<eval import ${name}>`;
}

/** Append the non-Script module scope after the caller's lexical scopes. */
export function emitEvalModuleEnvironment(
	builder: SsaBuilder,
	scope: Iterable<readonly [string, ModuleBinding]>,
	position: number,
	add: (value: number) => number,
): EvalScopeEnvironment | undefined {
	const bindings: Array<EvalScopeBinding> = [];
	let module: number | undefined;
	const family = (name: string) =>
		builder.emit(
			Op.FunctionValue,
			position,
			builder.callee({ kind: "local", family: name }),
		);
	for (const [name, binding] of scope) {
		if (name.startsWith("<") || name.startsWith("\0")) continue;
		let location: EvalScopeBinding["location"] = { kind: "unsupported" };
		if (binding.kind === "state") {
			module ??= add(family(MODULE_BODY));
			location = {
				kind: "module",
				index: module,
				slot: binding.hoisted ? ~binding.slot : binding.slot,
			};
		} else if (binding.kind === "import" || binding.kind === "namespace") {
			location = { kind: "import", index: add(family(evalImportReader(name))) };
		} else if (
			binding.kind === "host" ||
			((binding.kind === "constant" || binding.kind === "function") && binding.early)
		) {
			const value =
				binding.kind === "host"
					? emitRuntime(builder, "hostRead", position, [
							builder.number(binding.slot, position),
						])
					: binding.kind === "constant"
						? builder.emit(
								Op.ConstantRead,
								position,
								builder.constantRef({ specifier: null, name }),
							)
						: family(binding.family);
			location = { kind: "value", index: add(value) };
		}
		bindings.push({
			name,
			kind: binding.kind === "state" && binding.mutable ? "mutable" : "immutable",
			location,
		});
	}
	return bindings.length > 0 ? { bindings } : undefined;
}

/** The layout addresses the caller's value vector by index and by JSON field spelling. */
export function emitEvalLayout(
	builder: SsaBuilder,
	layout: EvalScopeLayout,
	values: ReadonlyArray<number>,
	position: number,
): [number, number] {
	const text = builder.emit(
		Op.String,
		position,
		builder.propertyName(JSON.stringify(layout)),
	);
	const live = emitRuntime(builder, "newContext", position, [
		builder.number(Math.max(1, values.length), position),
	]);
	for (const [slot, value] of values.entries())
		emitRuntime(builder, "initializeContext", position, [
			live,
			builder.number(slot, position),
			value,
		]);
	return [text, live];
}

type PrivateName = NonNullable<EvalScopeLayout["privateNames"]>[number];

/** Append inherited locations once, sharing their new indices with the invocation fields. */
export function inheritEvalScope(
	inherited: EvalScopeLayout | undefined,
	environments: Array<EvalScopeEnvironment>,
	privateNames: Map<string, PrivateName>,
	append: (oldIndex: number) => number,
): (oldIndex: number) => number {
	const indices = new Map<number, number>();
	const inherit = (index: number) => {
		let slot = indices.get(index);
		if (slot === undefined) {
			slot = append(index);
			indices.set(index, slot);
		}
		return slot;
	};
	if (inherited) {
		for (const entry of inherited.privateNames ?? [])
			if (!privateNames.has(entry.name))
				privateNames.set(entry.name, {
					...entry,
					index: inherit(entry.index),
					...(entry.methods
						? {
								methods: mapPrivateFunctions(entry.methods, ({ index, slot }) => ({
									index: inherit(index),
									slot,
								})),
							}
						: {}),
				});
		for (const { bindings, object, variables, simpleCatch } of inherited.environments)
			environments.push({
				bindings: bindings.map(({ name, kind, location }) => ({
					name,
					kind,
					location:
						location.kind === "unsupported"
							? location
							: { ...location, index: inherit(location.index) },
				})),
				...(object === undefined ? {} : { object: inherit(object) }),
				...(variables === undefined ? {} : { variables: inherit(variables) }),
				...(simpleCatch ? { simpleCatch } : {}),
			});
	}
	return inherit;
}
