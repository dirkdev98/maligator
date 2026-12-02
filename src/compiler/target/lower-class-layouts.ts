import { coreClassLayoutKeyId, coreClassLayouts } from "../core/core-class-layouts.ts";
import type { CoreClassLayout } from "../core/core-class-layouts.ts";
import type { CoreCompilation } from "../core/core-compilation.ts";
import {
	coreGuardedReadAccessorSummary,
	guardedReadChain,
} from "../core/core-guarded-read-accessors.ts";
import type {
	GuardedReadAccessorSummary,
	GuardedReadValue,
} from "../core/core-guarded-read-accessors.ts";
import {
	CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE,
	CORE_NORMAL_RESULT_HEAP_BRAND_ATTRIBUTE,
} from "../core/core-internal-attributes.ts";
import { buildCoreControlFlow } from "../core/core-ir-control-flow.ts";
import { analyzeCoreValueClasses } from "../core/core-ir-value-classes.ts";
import type { CoreValueClassAnalysis } from "../core/core-ir-value-classes.ts";
import { coreInstructionId } from "../core/core-ir.ts";
import type { CoreFunctionId, CoreInstructionId, CoreValueId } from "../core/core-ir.ts";
import { coreModulePrivateNames } from "../core/core-private-names.ts";
import { coreReadAccessorSummary } from "../core/core-read-accessors.ts";
import {
	coreSpecializationRecipeAnchorsAt,
	coreSpecializationRecipeFunctionAt,
	coreSpecializationRecipeKindAt,
	coreSpecializationRecipePayloadAt,
	coreSpecializationRecipeRepresentationAt,
	coreSpecializationRecipeTargetFunctionsAt,
} from "../core/core-specialization-recipes.ts";
import type { CoreFunctionStore, CoreProgram } from "../core/core-store.ts";
import {
	classAccessorSiteRows,
	COMPILER_CLASS_ACCESSOR_COMPARISONS,
} from "../shared/compiler-instruction.ts";
import type {
	CompilerClassAccessor,
	CompilerClassAccessorComparison,
	CompilerClassAccessorStep,
	CompilerClassAccessorValue,
	CompilerClassLayoutSite,
} from "../shared/compiler-instruction.ts";
import type { CoreTargetClassLayout, CoreTargetFunctionMap } from "./core-target-ir.ts";

const UNDER_CONSTRUCTION: ReadonlySet<string> = new Set([
	"createBaseConstructReceiver",
	"constructSuper",
	"constructSuperForward",
	"constructSuperSpread",
	"constructSuperExplicit",
	"createObject",
	"createObjectShaped",
	"instantiateLiteralTemplate",
]);

/** A guard chain longer than this costs more on a miss than the inline cache it precedes. */
const CLASS_LAYOUT_SITE_CANDIDATES = 4;

/**
 * Accessor arms one call site tries. Each arm puts a guard and a call before the miss,
 * and a name more classes define is rarely monomorphic enough to pay for them.
 */
const CLASS_ACCESSOR_SITE_ARMS = 2;

/**
 * Operations whose result the value-class analysis can brand. Parameters, joins and
 * results with a recorded normal-result brand can carry one too; any other receiver
 * skips the analysis.
 */
const HEAP_BRAND_PRODUCERS: ReadonlySet<string> = new Set([
	"createArray",
	"construct",
	"call",
	"callKnown",
	"loadPrivate",
	"loadGlobal",
]);

export interface CoreClassLayoutPlan {
	readonly layouts: ReadonlyArray<CoreTargetClassLayout>;
	/** Script method to guard when the realm's intrinsic call forwards its receiver. */
	readonly prototypeCallTargets: ReadonlyMap<
		CoreFunctionId,
		ReadonlyMap<CoreInstructionId, CoreFunctionId>
	>;
	/** Allocation capacity for each class and its statically known parents. */
	readonly receiverReserves: ReadonlyMap<CoreFunctionId, number>;
	readonly sites: ReadonlyMap<
		CoreFunctionId,
		ReadonlyMap<CoreInstructionId, CompilerClassLayoutSite>
	>;
	/**
	 * Calls of a method a class-layout site loaded on the call's own receiver, with the
	 * execution indices of the methods its candidates resolve to. A cell admits a
	 * layout only when each of its methods is the function with the recorded index, so
	 * a hit gives the callee exactly and a guard on the callee's index can call it
	 * directly; a miss loads some other value and keeps the generic call.
	 */
	readonly methodCalls: ReadonlyMap<
		CoreFunctionId,
		ReadonlyMap<CoreInstructionId, ReadonlyArray<number>>
	>;
}

interface PlannedLayout {
	readonly ordinal: number;
	readonly slots: ReadonlyMap<string, number>;
	readonly methods: ReadonlyMap<number, number>;
	/** The accessors of this layout's methods, by method ordinal. */
	readonly accessors: ReadonlyMap<number, CompilerClassAccessor>;
}

function rootValue(fn: CoreFunctionStore, value: CoreValueId): CoreValueId {
	for (let depth = 0; depth < 16; depth++) {
		if (fn.kernel.valueDefinitionKind(value) !== 1) return value;
		const instruction = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
		if (fn.instructionOpcodeName(instruction) !== "move") return value;
		value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
	}
	return value;
}

function rootDefinition(
	fn: CoreFunctionStore,
	value: CoreValueId,
): CoreInstructionId | undefined {
	const root = rootValue(fn, value);
	return fn.kernel.valueDefinitionKind(root) === 1
		? coreInstructionId(fn.kernel.valueDefinitionOwner(root))
		: undefined;
}

function mayHaveHeapBrand(fn: CoreFunctionStore, value: CoreValueId): boolean {
	const definition = rootDefinition(fn, value);
	return (
		definition === undefined ||
		HEAP_BRAND_PRODUCERS.has(fn.instructionOpcodeName(definition)) ||
		fn.instructionAttributes(definition)[CORE_NORMAL_RESULT_HEAP_BRAND_ATTRIBUTE] !==
			undefined
	);
}

function calledOnReceiver(fn: CoreFunctionStore, load: CoreInstructionId): boolean {
	if (fn.kernel.instructionResultCount(load) !== 1) return false;
	const receiver = rootValue(
		fn,
		fn.kernel.operandAt(fn.kernel.instructionOperandStart(load)),
	);
	const method = fn.kernel.resultAt(fn.kernel.instructionResultStart(load));
	let calls = 0;
	for (
		let use = fn.kernel.valueFirstUse(method);
		use >= 0;
		use = fn.kernel.useNext(use)
	) {
		if (fn.kernel.useLive(use) === 0) continue;
		const user = fn.kernel.useInstruction(use);
		if (fn.instructionKind(user) !== "operation") return false;
		// Dispatch guards only compare the callee's identity.
		if (fn.instructionOpcodeName(user) === "guardFunctionIndex") continue;
		const transfer = fn.registry.byId(fn.instructionOpcode(user)).callTransfer;
		const start = fn.kernel.instructionOperandStart(user);
		if (
			transfer?.invocation !== "call" ||
			transfer.receiverOperand === undefined ||
			fn.kernel.operandAt(start + transfer.calleeOperand) !== method ||
			rootValue(fn, fn.kernel.operandAt(start + transfer.receiverOperand)) !== receiver
		)
			return false;
		calls++;
	}
	return calls > 0;
}

/** Each call site's single target that Core proved exact, by caller and call. */
function exactCallTargets(
	compilation: CoreCompilation,
): ReadonlyMap<CoreFunctionId, ReadonlyMap<CoreInstructionId, CoreFunctionId>> {
	const targets = new Map<CoreFunctionId, Map<CoreInstructionId, CoreFunctionId>>();
	const recipes = compilation.plan.recipes;
	for (let row = 0; row < recipes.count; row++) {
		if (
			coreSpecializationRecipeKindAt(recipes, row) !== "guarded-direct-call" ||
			coreSpecializationRecipeRepresentationAt(recipes, row) !== "exact-function"
		)
			continue;
		const functions = coreSpecializationRecipeTargetFunctionsAt(recipes, row);
		const call = coreSpecializationRecipeAnchorsAt(recipes, row)[0];
		if (functions.length !== 1 || call === undefined) continue;
		const caller = coreSpecializationRecipeFunctionAt(recipes, row);
		let calls = targets.get(caller);
		if (calls === undefined)
			targets.set(caller, (calls = new Map<CoreInstructionId, CoreFunctionId>()));
		calls.set(call, functions[0]!);
	}
	return targets;
}

/**
 * Summarizes methods and the exact helpers they call. A helper is summarized once,
 * and a cycle of helpers leaves its calls unsummarized.
 */
class MethodSummaries {
	readonly #program: CoreProgram;
	readonly #targets: ReadonlyMap<
		CoreFunctionId,
		ReadonlyMap<CoreInstructionId, CoreFunctionId>
	>;
	readonly #summaries = new Map<string, GuardedReadAccessorSummary | undefined>();
	readonly #active = new Set<CoreFunctionId>();

	constructor(compilation: CoreCompilation) {
		this.#program = compilation.program;
		this.#targets = exactCallTargets(compilation);
	}

	summary(
		target: CoreFunctionId,
		helper = false,
	): GuardedReadAccessorSummary | undefined {
		const key = `${target}:${helper}`;
		if (this.#summaries.has(key)) return this.#summaries.get(key);
		if (this.#active.has(target)) return undefined;
		this.#active.add(target);
		const summary = this.#summarize(target, helper);
		this.#active.delete(target);
		this.#summaries.set(key, summary);
		return summary;
	}

	#summarize(target: CoreFunctionId, helper: boolean) {
		const fn = this.#program.function(target);
		// Most methods fail the summaries' block budget; skip building their control flow.
		if (fn.blockCapacity > 64) return undefined;
		const cfg = buildCoreControlFlow(this.#program, target);
		const pure = coreReadAccessorSummary(fn, cfg);
		if (pure !== undefined) return guardedReadChain(pure);
		const calls = this.#targets.get(target);
		return coreGuardedReadAccessorSummary(
			fn,
			cfg,
			calls === undefined
				? undefined
				: (call) => {
						const callee = calls.get(call);
						return callee === undefined ? undefined : this.summary(callee, true);
					},
			helper,
		);
	}
}

function accessorValue(value: GuardedReadValue): CompilerClassAccessorValue | undefined {
	if (value.kind !== "number") return value;
	return Number.isInteger(value.value) &&
		value.value >= -0x80000000 &&
		value.value <= 0x7fffffff &&
		!Object.is(value.value, -0)
		? { kind: "int32", value: value.value }
		: undefined;
}

function isComparison(operator: string): operator is CompilerClassAccessorComparison {
	return (COMPILER_CLASS_ACCESSOR_COMPARISONS as ReadonlyArray<string>).includes(
		operator,
	);
}

/**
 * Lowers a method's guarded read summary onto one layout. Private reads must be the
 * receiver's own layout slots, which the cell's shape guard licenses; a private read on
 * any other object needs a brand check, so the method keeps its call.
 */
function layoutAccessor(
	summary: GuardedReadAccessorSummary,
	slot: (privateName: number) => number | undefined,
): CompilerClassAccessor | undefined {
	const steps: Array<CompilerClassAccessorStep> = [];
	const nil = (value: CompilerClassAccessorValue) =>
		value.kind === "undefined" || value.kind === "null";
	for (const step of summary.steps) {
		let lowered: CompilerClassAccessorStep | undefined;
		switch (step.kind) {
			case "private": {
				const index = step.object.kind === "receiver" ? slot(step.slot) : undefined;
				if (index !== undefined) lowered = { kind: "slot", slot: index };
				break;
			}
			case "named": {
				const object = accessorValue(step.object);
				if (object !== undefined)
					lowered = { kind: "named", object, stringIndex: step.stringIndex };
				break;
			}
			case "indexed": {
				const object = accessorValue(step.object),
					key = accessorValue(step.key);
				if (object !== undefined && key !== undefined)
					lowered = { kind: "element", object, key };
				break;
			}
			case "binary": {
				const left = accessorValue(step.left),
					right = accessorValue(step.right);
				const relational = step.operator.startsWith("<") || step.operator.startsWith(">");
				if (
					left === undefined ||
					right === undefined ||
					!isComparison(step.operator) ||
					left.kind === "string" ||
					right.kind === "string" ||
					(relational && (nil(left) || nil(right)))
				)
					break;
				lowered = { kind: "compare", operator: step.operator, left, right };
				break;
			}
			case "require": {
				const condition = accessorValue(step.condition);
				if (condition !== undefined)
					lowered = { kind: "require", condition, truthy: step.truthy };
				break;
			}
			case "select": {
				const condition = accessorValue(step.condition),
					consequent = accessorValue(step.consequent),
					alternate = accessorValue(step.alternate);
				if (
					condition !== undefined &&
					consequent !== undefined &&
					alternate !== undefined
				)
					lowered = { kind: "select", condition, consequent, alternate };
				break;
			}
		}
		if (lowered === undefined) return undefined;
		steps.push(lowered);
	}
	const result = accessorValue(summary.result);
	return result === undefined ? undefined : { steps, result };
}

function methodCalls(
	fn: CoreFunctionStore,
	load: CoreInstructionId,
): ReadonlyArray<CoreInstructionId> {
	if (fn.kernel.instructionResultCount(load) !== 1) return [];
	const receiver = rootValue(
		fn,
		fn.kernel.operandAt(fn.kernel.instructionOperandStart(load)),
	);
	const method = fn.kernel.resultAt(fn.kernel.instructionResultStart(load));
	const calls: Array<CoreInstructionId> = [];
	for (
		let use = fn.kernel.valueFirstUse(method);
		use >= 0;
		use = fn.kernel.useNext(use)
	) {
		if (fn.kernel.useLive(use) === 0) continue;
		const user = fn.kernel.useInstruction(use);
		// A guarded inline dispatch's fallback runs only for callees it did not match,
		// which are never the methods its accessors would admit.
		if (
			fn.instructionKind(user) !== "operation" ||
			fn.instructionOpcodeName(user) !== "call" ||
			fn.instructionAttributes(user)[CORE_GUARDED_INLINE_FALLBACK_ATTRIBUTE] === true
		)
			continue;
		const transfer = fn.registry.byId(fn.instructionOpcode(user)).callTransfer;
		const start = fn.kernel.instructionOperandStart(user);
		if (
			transfer?.invocation === "call" &&
			transfer.receiverOperand !== undefined &&
			fn.kernel.operandAt(start + transfer.calleeOperand) === method &&
			rootValue(fn, fn.kernel.operandAt(start + transfer.receiverOperand)) === receiver
		)
			calls.push(user);
	}
	return calls;
}

/**
 * Assigns each live class a layout ordinal and each class-member access the
 * layouts it can guard on: the method's own class family for `this`, otherwise
 * every class that installs the key or resolves the method name.
 *
 * With `excludeAccessorSites`, every call to a read accessor stays an ordinary
 * call. Accessor sites are a class read-accessor fast path, so the control build
 * of the `class-read-accessors` benchmark ablation must not plan them.
 */
export function planCoreClassLayouts(
	compilation: CoreCompilation,
	functionMap: CoreTargetFunctionMap,
	excludeAccessorSites = false,
): CoreClassLayoutPlan {
	const program = compilation.program;
	const index = coreClassLayouts(program);
	const privateNames = coreModulePrivateNames(program, compilation.context);
	const live = (id: CoreFunctionId) => (functionMap.coreToExecution[id] ?? -1) >= 0;
	const layouts: Array<CoreTargetClassLayout> = [];
	const planned = new Map<CoreFunctionId, PlannedLayout>();
	const summaries = excludeAccessorSites ? undefined : new MethodSummaries(compilation);
	const plan = (layout: CoreClassLayout): void => {
		if (!live(layout.constructor)) return;
		const keys: Array<number> = [];
		const slots = new Map<string, number>();
		for (const key of layout.keys) {
			// A private name the program can rebind would let a stale shape pass the guard.
			if (key.private && !privateNames.validSlot(key.index)) break;
			slots.set(coreClassLayoutKeyId(key), keys.length);
			keys.push(key.private ? ~key.index : key.index);
		}
		const methods: Array<number> = [];
		const methodOrdinals = new Map<number, number>();
		const accessors = new Map<number, CompilerClassAccessor>();
		const slot = (privateName: number) =>
			slots.get(coreClassLayoutKeyId({ private: true, index: privateName }));
		for (const method of layout.methods) {
			if (!live(method.target)) continue;
			const summary = summaries?.summary(method.target);
			const accessor = summary === undefined ? undefined : layoutAccessor(summary, slot);
			if (accessor !== undefined) accessors.set(methods.length / 2, accessor);
			methodOrdinals.set(method.stringIndex, methods.length / 2);
			methods.push(method.stringIndex, functionMap.coreToExecution[method.target]!);
		}
		if (keys.length === 0 && methods.length === 0) return;
		planned.set(layout.constructor, {
			ordinal: layouts.length,
			slots,
			methods: methodOrdinals,
			accessors,
		});
		layouts.push({
			constructor: functionMap.coreToExecution[layout.constructor]!,
			keys,
			methods,
			...(accessors.size === 0
				? {}
				: {
						accessors: Array.from(
							{ length: methods.length / 2 },
							(_, ordinal) => accessors.get(ordinal) ?? null,
						),
					}),
		});
	};
	const accessorLayouts = new Map<number, PlannedLayout>();
	for (const layout of index.layouts.values()) plan(layout);
	for (const layout of planned.values())
		if (layout.accessors.size > 0) accessorLayouts.set(layout.ordinal, layout);
	const receiverReserves = new Map<CoreFunctionId, number>();
	for (const layout of index.layouts.values())
		receiverReserves.set(layout.constructor, layout.slotReserve);
	const sites = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, CompilerClassLayoutSite>
	>();
	const methodCallTargets = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, ReadonlyArray<number>>
	>();
	const prototypeCallTargets = new Map<
		CoreFunctionId,
		Map<CoreInstructionId, CoreFunctionId>
	>();
	const planResult = {
		layouts,
		sites,
		receiverReserves,
		methodCalls: methodCallTargets,
		prototypeCallTargets,
	};
	if (layouts.length === 0) return planResult;
	const recipes = compilation.plan.recipes;
	for (let row = 0; row < recipes.count; row++) {
		if (coreSpecializationRecipeKindAt(recipes, row) !== "function-call-chain") continue;
		const chain = coreSpecializationRecipePayloadAt(
			recipes,
			row,
			"function-call-chain",
			"functionCall",
		);
		if (chain.targetFunction !== undefined) continue;
		const caller = coreSpecializationRecipeFunctionAt(recipes, row);
		const fn = program.function(caller);
		const target = fn.kernel.operandAt(fn.kernel.instructionOperandStart(chain.call) + 1);
		const method = rootDefinition(fn, target);
		if (method === undefined || fn.instructionOpcodeName(method) !== "loadPropertyStatic")
			continue;
		const receiver = rootDefinition(
			fn,
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(method)),
		);
		if (receiver === undefined) continue;
		const name = fn.instructionAttributes(method).stringIndex;
		const prediction = index
			.prototypeLayout(fn, receiver)
			?.methods.find((method) => method.stringIndex === name);
		if (prediction === undefined || !live(prediction.target)) continue;
		let calls = prototypeCallTargets.get(caller);
		if (calls === undefined) {
			calls = new Map<CoreInstructionId, CoreFunctionId>();
			prototypeCallTargets.set(caller, calls);
		}
		calls.set(chain.call, prediction.target);
	}
	const site = (
		classes: ReadonlyArray<CoreFunctionId> | undefined,
		select: (layout: PlannedLayout) => number | undefined,
	): CompilerClassLayoutSite["candidates"] | undefined => {
		const candidates: Array<{ layout: number; index: number }> = [];
		for (const constructor of classes ?? []) {
			const layout = planned.get(constructor);
			const selected = layout === undefined ? undefined : select(layout);
			if (selected === undefined) continue;
			if (candidates.length === CLASS_LAYOUT_SITE_CANDIDATES) return undefined;
			candidates.push({ layout: layout!.ordinal, index: selected });
		}
		return candidates.length === 0 ? undefined : candidates;
	};
	for (const core of functionMap.executionToCore) {
		const fn = program.function(core);
		const owner = fn.metadata.lexicalThis ? undefined : index.methodClass.get(core);
		const family = owner === undefined ? undefined : index.family.get(owner);
		let functionSites: Map<CoreInstructionId, CompilerClassLayoutSite> | undefined;
		let classes: CoreValueClassAnalysis | undefined;
		let accessorRows = 0;
		for (const instruction of fn.instructionIds()) {
			if (fn.instructionKind(instruction) !== "operation") continue;
			const opcode = fn.instructionOpcodeName(instruction);
			const start = fn.kernel.instructionOperandStart(instruction);
			let keyId: string | undefined;
			let name: number | undefined;
			if (opcode === "loadPropertyStatic" || opcode === "storePropertyStatic") {
				const stringIndex = fn.instructionAttributes(instruction).stringIndex;
				if (typeof stringIndex !== "number") continue;
				name = stringIndex;
				keyId = coreClassLayoutKeyId({ private: false, index: stringIndex });
			} else if (opcode === "loadPrivate" || opcode === "storePrivate") {
				const slot = privateNames.keySlot(fn, fn.kernel.operandAt(start + 1));
				if (slot === undefined) continue;
				keyId = coreClassLayoutKeyId({ private: true, index: slot });
			} else continue;
			const receiver = rootDefinition(fn, fn.kernel.operandAt(start));
			const receiverOpcode =
				receiver === undefined ? undefined : fn.instructionOpcodeName(receiver);
			// An object under construction has not reached any layout's shape yet.
			if (
				(receiverOpcode === "loadThis" && fn.metadata.isClassConstructor) ||
				(receiverOpcode !== undefined && UNDER_CONSTRUCTION.has(receiverOpcode))
			)
				continue;
			// Instance-layout guards normally miss on the class prototype itself.
			if (
				receiver !== undefined &&
				receiverOpcode === "loadPropertyStatic" &&
				index.prototypeLayout(fn, receiver) !== undefined
			)
				continue;
			const own =
				family !== undefined &&
				receiver !== undefined &&
				fn.instructionOpcodeName(receiver) === "loadThis";
			// Objects that own the name as data never match a class layout, so a guess by
			// name would only add a guard to their reads; a method call keeps the guess.
			const guessesData = !own && name !== undefined && index.ordinaryKeys.has(name);
			const methodCall =
				guessesData &&
				opcode === "loadPropertyStatic" &&
				calledOnReceiver(fn, instruction);
			if (guessesData && !methodCall) continue;
			let result: CompilerClassLayoutSite | undefined;
			if (opcode === "loadPropertyStatic") {
				const methods = site(own ? family : index.byMethodName.get(name!), (layout) =>
					layout.methods.get(name!),
				);
				if (methods !== undefined) result = { kind: "method", candidates: methods };
			}
			if (result === undefined && !methodCall) {
				const slots = site(own ? family : index.byKey.get(keyId), (layout) =>
					layout.slots.get(keyId),
				);
				if (slots !== undefined) result = { kind: "slot", candidates: slots };
			}
			if (result === undefined) continue;
			// Cells admit only ordinary objects. A site guessed by name also sees the
			// program's Arrays, Maps and Sets that share the name, where the guard can
			// only miss before the inline cache.
			if (!own && mayHaveHeapBrand(fn, fn.kernel.operandAt(start))) {
				classes ??= analyzeCoreValueClasses(program, core, compilation.context);
				if (classes.exactHeapBrand(fn.kernel.operandAt(start), instruction) !== undefined)
					continue;
			}
			functionSites ??= new Map();
			functionSites.set(instruction, result);
			if (result.kind !== "method") continue;
			const arms = result.candidates
				.filter(({ layout, index }) => accessorLayouts.get(layout)?.accessors.has(index))
				.slice(0, CLASS_ACCESSOR_SITE_ARMS);
			if (arms.length === 0) {
				const targets = [
					...new Set(
						result.candidates.map(
							({ layout, index }) => layouts[layout]!.methods[index * 2 + 1]!,
						),
					),
				].sort((left, right) => left - right);
				for (const call of methodCalls(fn, instruction)) {
					let calls = methodCallTargets.get(core);
					if (calls === undefined)
						methodCallTargets.set(
							core,
							(calls = new Map<CoreInstructionId, ReadonlyArray<number>>()),
						);
					calls.set(call, targets);
				}
				continue;
			}
			const accessors = arms.map(({ layout, index }) =>
				accessorLayouts.get(layout)!.accessors.get(index)!,
			);
			for (const call of methodCalls(fn, instruction)) {
				const site: CompilerClassLayoutSite = {
					kind: "accessor",
					candidates: arms,
					accessors,
				};
				const named = classAccessorSiteRows(site);
				functionSites.set(call, named === 0 ? site : { ...site, row: accessorRows });
				accessorRows += named;
			}
		}
		if (functionSites !== undefined) sites.set(core, functionSites);
	}
	return planResult;
}
