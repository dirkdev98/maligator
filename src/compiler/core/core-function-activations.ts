import { controlFlowCycles } from "../shared/control-flow-cycles.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import type { CoreIndexedCallSite } from "./core-ir-call-targets.ts";
import { buildCoreControlFlow } from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import type { CoreProgramSummaries } from "./core-ir-summaries.ts";
import { coreFunctionId, coreInstructionId } from "./core-ir.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	CoreOpcodeId,
	CoreValueId,
} from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

function onceEntryFunctions(
	program: CoreProgram,
	context: CoreCompilationContext,
): Set<CoreFunctionId> {
	const once = new Set<CoreFunctionId>();
	if (context.facts.closure.sourceClosure.kind !== "known") return once;
	const [entry] = program.functionIds();
	if (entry !== undefined) once.add(entry);
	for (const index of context.data.cjsModuleFunctionIndices)
		once.add(coreFunctionId(index));
	return once;
}

export function coreInitializationFunctions(
	program: CoreProgram,
	context: CoreCompilationContext | undefined,
	summaries: CoreProgramSummaries,
	liveFunctions: ReadonlyArray<CoreFunctionId>,
): ReadonlyMap<CoreFunctionId, "once" | "commonjs"> {
	const initializers = new Map<CoreFunctionId, "once" | "commonjs">();
	if (context === undefined) return initializers;
	// The module loader owns evaluation bodies even when eval can add callers
	// elsewhere. Only propagation to ordinary functions needs closed call targets.
	for (const index of context.data.esmEvaluationFunctionIndices ?? [])
		initializers.set(coreFunctionId(index), "once");
	if (!summaries.targets.sourceClosed) return initializers;
	for (const root of onceEntryFunctions(program, context)) initializers.set(root, "once");
	// A failed CommonJS evaluation clears the loaded flag and can run again.
	for (const index of context.data.cjsModuleFunctionIndices)
		initializers.set(coreFunctionId(index), "commonjs");
	const sites = new Map<CoreFunctionId, CoreIndexedCallSite | null>();
	for (const caller of liveFunctions) {
		for (const invocation of summaries.targets.builtinInvocationTargets(caller)) {
			if (invocation.anyScript) return initializers;
			for (const target of invocation.functions) sites.set(target, null);
		}
		for (const site of summaries.targets.outgoing(caller)) {
			for (const target of site.targets.functions) {
				sites.set(
					target,
					!sites.has(target) &&
						!site.open &&
						site.targets.functions.length === 1 &&
						site.transfer.invocation === "call"
						? site
						: null,
				);
			}
		}
	}
	for (const [caller, kind] of initializers) {
		const fn = program.function(caller);
		let cycles: ReturnType<typeof controlFlowCycles> | undefined;
		for (const site of summaries.targets.outgoing(caller)) {
			const [target] = site.targets.functions;
			if (
				target === undefined ||
				initializers.has(target) ||
				sites.get(target) !== site ||
				summaries.summary(target)?.externallyReachable !== false
			)
				continue;
			if (cycles === undefined) {
				const cfg = buildCoreControlFlow(program, caller, { exceptions: true });
				cycles = controlFlowCycles(
					cfg.successors.map((edges) => edges.map((edge) => cfg.edges.to(edge))),
					fn.entry,
				);
			}
			const block = fn.instructionBlock(site.instruction);
			if (cycles.reachable[block] === 1 && cycles.repeating[block] === 0)
				initializers.set(target, kind);
		}
	}
	return initializers;
}

/**
 * Functions whose body runs at most once per program run. Every closure that
 * captures such a function's scope sees its one activation, so two functions that
 * both capture it share that environment.
 */
export function coreSingleActivationFunctions(
	program: CoreProgram,
	context: CoreCompilationContext,
): ReadonlySet<CoreFunctionId> {
	const once = onceEntryFunctions(program, context);
	if (once.size === 0) return once;
	const creations = new Map<
		CoreFunctionId,
		Array<{ readonly creator: CoreFunctionId; readonly instruction: CoreInstructionId }>
	>();
	for (const id of program.functionIds()) {
		const fn = program.function(id);
		for (const instruction of fn
			.opcodeSites()
			.instructions([Op.createFunction as CoreOpcodeId])) {
			const target = fn.instructionAttributes(instruction).functionIndex;
			if (typeof target !== "number" || !program.hasFunction(target as CoreFunctionId))
				continue;
			const sites = creations.get(target as CoreFunctionId) ?? [];
			sites.push({ creator: id, instruction });
			creations.set(target as CoreFunctionId, sites);
		}
	}
	const flows = new Map<CoreFunctionId, CoreControlFlow>();
	const repeats = (fn: CoreFunctionStore, block: CoreBlockId): boolean => {
		let flow = flows.get(fn.id);
		if (flow === undefined) {
			flow = buildCoreControlFlow(program, fn.id, { exceptions: true });
			flows.set(fn.id, flow);
		}
		return (
			flow.loops.some((loop) => loop.blocks.has(block)) ||
			flow.irreducibleCycles.some((cycle) => cycle.blocks.has(block))
		);
	};
	// A closure created once and invoked once, as an immediately invoked wrapper is.
	const invokedOnce = (target: CoreFunctionId): boolean => {
		const sites = creations.get(target);
		if (sites?.length !== 1 || !once.has(sites[0]!.creator)) return false;
		const { creator, instruction } = sites[0]!;
		const fn = program.function(creator);
		const created = program.function(target);
		if (
			created.isGenerator ||
			created.isAsync ||
			[...created.instructionIds()].some(
				(id) => created.instructionCode(id) === Op.loadCallee,
			) ||
			fn.kernel.valueHandlerUseCount(
				fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction)),
			) !== 0 ||
			repeats(fn, fn.instructionBlock(instruction))
		)
			return false;
		const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(instruction));
		let call: CoreInstructionId | undefined;
		for (
			let use = fn.kernel.valueFirstUse(value);
			use >= 0;
			use = fn.kernel.useNext(use)
		) {
			if (fn.kernel.useLive(use) === 0) continue;
			const user = coreInstructionId(fn.kernel.useInstruction(use));
			if (
				call !== undefined ||
				fn.kernel.useOperand(use) !== 0 ||
				fn.instructionCode(user) !== Op.call
			)
				return false;
			call = user;
		}
		return call !== undefined && !repeats(fn, fn.instructionBlock(call));
	};
	for (let changed = true; changed;) {
		changed = false;
		for (const target of creations.keys()) {
			if (once.has(target) || !invokedOnce(target)) continue;
			once.add(target);
			changed = true;
		}
	}
	return once;
}

interface CoreCaptureScan {
	readonly bodyVersion: number;
	readonly owners: ReadonlySet<number>;
	readonly createsFunctions: boolean;
}

// Inline candidates ask about the same callers and targets once per call site.
const captureScans = new WeakMap<CoreFunctionStore, CoreCaptureScan>();

function coreCaptureScan(fn: CoreFunctionStore): CoreCaptureScan {
	// An open editor's edits move no version until it commits.
	const bodyVersion = fn.hasActiveEditor ? undefined : fn.version("body");
	const cached = captureScans.get(fn);
	if (bodyVersion !== undefined && cached?.bodyVersion === bodyVersion) return cached;
	const owners = new Set<number>();
	let createsFunctions = false;
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (opcode === Op.createFunction) createsFunctions = true;
		if (opcode !== Op.loadCaptured && opcode !== Op.storeCaptured) continue;
		const owner = fn.instructionAttributes(instruction).functionIndex;
		if (typeof owner === "number") owners.add(owner);
	}
	const scan = { bodyVersion: bodyVersion ?? -1, owners, createsFunctions };
	if (bodyVersion !== undefined) captureScans.set(fn, scan);
	return scan;
}

/**
 * The scopes whose environments a body reads or writes through captured slots,
 * by owner index; negative owners are scopes no Core function owns.
 */
export function coreCaptureOwners(fn: CoreFunctionStore): ReadonlySet<number> {
	return coreCaptureScan(fn).owners;
}

export function coreCreatesFunctions(fn: CoreFunctionStore): boolean {
	return coreCaptureScan(fn).createsFunctions;
}

/**
 * How closure creation classifies a value stored into a captured slot: the sentinel
 * of a binding in its dead zone, a value it may copy into a read-only leaf closure,
 * or a value it does not classify and so never copies.
 */
export function coreCapturedStoreValueKind(
	fn: CoreFunctionStore,
	value: CoreValueId,
): "empty" | "value" | "unknown" {
	if (fn.kernel.valueDefinitionKind(value) === 0) {
		for (let index = 0; index < fn.parameterCount; index++)
			if (fn.kernel.functionParameter(index) === value) return "value";
		return "unknown";
	}
	const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
	const opcode = fn.instructionOpcodeName(definition);
	if (opcode === "move")
		return coreCapturedStoreValueKind(
			fn,
			fn.kernel.operandAt(fn.kernel.instructionOperandStart(definition)),
		);
	if (opcode === "createEmpty") return "empty";
	return opcode.startsWith("create") || opcode === "binary" || opcode === "unary"
		? "value"
		: "unknown";
}
