import { buildCoreControlFlow } from "../core/core-ir-control-flow.ts";
import type { CoreControlFlow } from "../core/core-ir-control-flow.ts";
import { coreInstructionId } from "../core/core-ir.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionId,
	CoreValueId,
} from "../core/core-ir.ts";
import type { CoreFunctionStore } from "../core/core-store.ts";
import type { ExecutionProgram } from "./execution-ir.ts";
import type { ProgramImage } from "./program-image.ts";
import type { ClosureCaptureValue } from "./runtime-image.ts";
import { withClosureCaptureOwners, withClosureCaptureValues } from "./runtime-image.ts";

interface Capture {
	readonly owner: number;
	readonly index: number;
}

interface Site {
	readonly caller: CoreFunctionId;
	readonly instruction: CoreInstructionId;
}

function captureKey(slot: Capture): string {
	return `${slot.owner}:${slot.index}`;
}

function capture(fn: CoreFunctionStore, instruction: CoreInstructionId): Capture {
	const attributes = fn.instructionAttributes(instruction);
	return { owner: attributes.functionIndex as number, index: attributes.index as number };
}

function firstInput(fn: CoreFunctionStore, instruction: CoreInstructionId): CoreValueId {
	return fn.kernel.operandAt(fn.kernel.instructionOperandStart(instruction));
}

/**
 * Read-only leaf closures proven on sealed Core, by execution function index.
 * `applyClosureCaptureValues` completes each proof against the bytecode, so
 * image lowering runs after the Core program is gone.
 */
export interface ClosureCaptureValuePlan {
	readonly leaves: ReadonlyMap<number, ClosureCaptureLeaf>;
}

interface ClosureCaptureLeaf {
	readonly ownerFunctionIndex: number;
	readonly capturedIndices: ReadonlySet<number>;
	/** Some slot is not source-immutable, so the proof needs every writer visible. */
	readonly needsCompleteWriters: boolean;
}

/**
 * Prove immutable snapshots on sealed Core, before physical capture-slot removal.
 * A source const fact alone is insufficient: initialization must precede every
 * creation of this particular closure, and no later execution can reset its cell.
 * The bytecode retains its original loads and owner layout as the generic fallback.
 */
export function planClosureCaptureValues(
	program: Pick<ExecutionProgram, "core" | "context" | "functionMap">,
): ClosureCaptureValuePlan {
	const { core, context, functionMap } = program;
	const leaves = new Map<number, ClosureCaptureLeaf>();
	const sourceClosed = context.facts.closure.sourceClosure.kind === "known";
	const immutable = new Set(context.data.sourceImmutableCapturedSlots.map(captureKey));
	if (!sourceClosed && immutable.size === 0) return { leaves };
	const live = functionMap.executionToCore;
	const creations = new Map<number, Array<Site>>();
	const stores = new Map<string, Array<Site>>();
	const aliases = new Set<string>();
	const dynamic = new Set<CoreFunctionId>();
	for (const functionId of live) {
		const fn = core.function(functionId);
		for (const index of fn.metadata.mappedArgumentSlots)
			if (index >= 0) aliases.add(captureKey({ owner: functionId, index }));
		for (const instruction of fn.instructionIds()) {
			if (fn.instructionKind(instruction) !== "operation") continue;
			const opcode = fn.instructionOpcodeName(instruction);
			if (opcode.startsWith("with")) dynamic.add(functionId);
			const attributes = fn.instructionAttributes(instruction);
			if (opcode === "createFunction") {
				const target = attributes.functionIndex as number;
				const sites = creations.get(target) ?? [];
				sites.push({ caller: functionId, instruction });
				creations.set(target, sites);
			} else if (opcode === "storeCaptured") {
				const key = captureKey(capture(fn, instruction));
				const sites = stores.get(key) ?? [];
				sites.push({ caller: functionId, instruction });
				stores.set(key, sites);
			} else if (opcode === "createPrivateNames") {
				for (const index of attributes.capturedIndices as ReadonlyArray<number>)
					aliases.add(captureKey({ owner: attributes.functionIndex as number, index }));
			}
		}
	}
	// Dynamic scope can hide writes from the ordinary store scan. Source const and
	// self bindings remain immutable even when unrelated runtime code is unknown.
	// Dynamic bytecode the Core scan cannot see is rejected when the plan applies.
	const completeWriters = sourceClosed && dynamic.size === 0;
	const flows = new Map<CoreFunctionId, CoreControlFlow>();
	const flow = (functionId: CoreFunctionId) => {
		let cfg = flows.get(functionId);
		if (cfg === undefined) {
			cfg = buildCoreControlFlow(core, functionId);
			flows.set(functionId, cfg);
		}
		return cfg;
	};
	const positions = new Map<CoreFunctionId, Int32Array>();
	const repeatable = new Map<CoreFunctionId, ReadonlySet<CoreBlockId>>();
	const mayRepeat = (functionId: CoreFunctionId, block: CoreBlockId): boolean => {
		let remaining = repeatable.get(functionId);
		if (remaining === undefined) {
			const cfg = flow(functionId);
			const alive = new Set(cfg.reachable);
			const incoming = new Int32Array(cfg.successors.length);
			const outgoing = new Int32Array(cfg.successors.length);
			for (const from of alive)
				for (const edge of cfg.successors[from] ?? []) {
					if (!alive.has(cfg.edges.to(edge))) continue;
					outgoing[from] = outgoing[from]! + 1;
					incoming[cfg.edges.to(edge)] = incoming[cfg.edges.to(edge)]! + 1;
				}
			const pending = [...alive].filter((id) => incoming[id] === 0 || outgoing[id] === 0);
			for (let cursor = 0; cursor < pending.length; cursor++) {
				const id = pending[cursor]!;
				if (!alive.delete(id)) continue;
				for (const edge of cfg.successors[id] ?? [])
					if (alive.has(cfg.edges.to(edge)) && --incoming[cfg.edges.to(edge)]! === 0)
						pending.push(cfg.edges.to(edge));
				for (const edge of cfg.predecessors[id] ?? [])
					if (alive.has(cfg.edges.from(edge)) && --outgoing[cfg.edges.from(edge)]! === 0)
						pending.push(cfg.edges.from(edge));
			}
			// Every cycle survives source/sink pruning, including exceptional
			// edges omitted from ordinary loop analysis. Paths between cycles may
			// also survive; rejecting those is conservative and keeps work linear.
			remaining = alive;
			repeatable.set(functionId, remaining);
		}
		return remaining.has(block);
	};
	const dominates = (
		fn: CoreFunctionStore,
		before: CoreInstructionId,
		after: CoreInstructionId,
	): boolean => {
		const from = fn.instructionBlock(before);
		const to = fn.instructionBlock(after);
		if (from !== to) return flow(fn.id).instructionDominatesBlock(from, to);
		let order = positions.get(fn.id);
		if (order === undefined) {
			order = new Int32Array(fn.instructionCapacity);
			for (const block of fn.blockIds()) {
				let index = 0;
				for (const instruction of fn.instructionIds(block)) order[instruction] = index++;
			}
			positions.set(fn.id, order);
		}
		return order[before]! < order[after]!;
	};
	const valueKinds = new Map<
		CoreFunctionId,
		Map<CoreValueId, "empty" | "value" | "unknown">
	>();
	const valueKind = (
		fn: CoreFunctionStore,
		value: CoreValueId,
	): "empty" | "value" | "unknown" => {
		const memo =
			valueKinds.get(fn.id) ?? new Map<CoreValueId, "empty" | "value" | "unknown">();
		valueKinds.set(fn.id, memo);
		const known = memo.get(value);
		if (known !== undefined) return known;
		memo.set(value, "unknown");
		let result: "empty" | "value" | "unknown" = "unknown";
		if (fn.kernel.valueDefinitionKind(value) === 0) {
			for (let index = 0; index < fn.parameterCount; index++)
				if (fn.kernel.functionParameter(index) === value) result = "value";
		} else {
			const definition = coreInstructionId(fn.kernel.valueDefinitionOwner(value));
			const opcode = fn.instructionOpcodeName(definition);
			if (opcode === "move") result = valueKind(fn, firstInput(fn, definition));
			else if (opcode === "createEmpty") result = "empty";
			else if (opcode.startsWith("create") || opcode === "binary" || opcode === "unary")
				result = "value";
		}
		memo.set(value, result);
		return result;
	};
	const initializers = new Map<string, CoreInstructionId | null>();
	const initializer = (slot: Capture): CoreInstructionId | undefined => {
		const key = captureKey(slot);
		const known = initializers.get(key);
		if (known !== undefined) return known ?? undefined;
		initializers.set(key, null);
		if (
			aliases.has(key) ||
			dynamic.has(slot.owner as CoreFunctionId) ||
			(!completeWriters && !immutable.has(key))
		)
			return undefined;
		const owner = core.function(slot.owner as CoreFunctionId);
		if (owner.isAsync || owner.isGenerator) return undefined;
		let initialized: CoreInstructionId | undefined;
		const sentinels: Array<CoreInstructionId> = [];
		for (const site of stores.get(key) ?? []) {
			if (site.caller !== slot.owner) return undefined;
			const kind = valueKind(owner, firstInput(owner, site.instruction));
			if (kind === "unknown") return undefined;
			if (kind === "empty") sentinels.push(site.instruction);
			else if (initialized === undefined) initialized = site.instruction;
			else return undefined;
		}
		if (initialized === undefined) return undefined;
		const cfg = flow(owner.id);
		const block = owner.instructionBlock(initialized);
		if (
			!cfg.reachable.has(block) ||
			mayRepeat(owner.id, block) ||
			sentinels.some(
				(store) =>
					owner.instructionBlock(store) !== owner.entry ||
					!dominates(owner, store, initialized),
			) ||
			(sentinels.length > 0 && (cfg.predecessors[owner.entry]?.length ?? 0) > 0)
		)
			return undefined;
		initializers.set(key, initialized);
		return initialized;
	};
	const leafOf = (id: CoreFunctionId): ClosureCaptureLeaf | undefined => {
		const fn = core.function(id);
		const sites = creations.get(id);
		if (
			sites === undefined ||
			dynamic.has(id) ||
			fn.isAsync ||
			fn.isGenerator ||
			fn.metadata.isClassConstructor ||
			fn.metadata.isDerivedConstructor ||
			fn.metadata.capturedCount !== 0 ||
			fn.metadata.mappedArgumentSlots.length > 0
		)
			return undefined;
		const captured = new Map<string, Capture>();
		for (const instruction of fn.instructionIds()) {
			if (fn.instructionKind(instruction) !== "operation") continue;
			const opcode = fn.instructionOpcodeName(instruction);
			if (
				opcode === "storeCaptured" ||
				opcode === "createFunction" ||
				opcode === "createPrivateNames" ||
				opcode.startsWith("env") ||
				opcode.startsWith("with")
			)
				return undefined;
			if (opcode === "loadCaptured") {
				const slot = capture(fn, instruction);
				captured.set(captureKey(slot), slot);
			}
		}
		if (captured.size === 0 || captured.size > 16) return undefined;
		const ownerId = captured.values().next().value!.owner;
		if (
			ownerId < 0 ||
			ownerId === id ||
			[...captured.values()].some((slot) => slot.owner !== ownerId) ||
			sites.some((site) => site.caller !== ownerId)
		)
			return undefined;
		const owner = core.function(ownerId as CoreFunctionId);
		if (
			[...captured.values()].some((slot) => {
				const store = initializer(slot);
				return (
					store === undefined ||
					sites.some((site) => !dominates(owner, store, site.instruction))
				);
			})
		)
			return undefined;
		const ownerFunctionIndex = functionMap.coreToExecution[ownerId];
		if (ownerFunctionIndex === undefined || ownerFunctionIndex < 0) return undefined;
		return {
			ownerFunctionIndex,
			capturedIndices: new Set([...captured.values()].map((slot) => slot.index)),
			needsCompleteWriters: [...captured.keys()].some((key) => !immutable.has(key)),
		};
	};
	for (const [executionIndex, id] of functionMap.executionToCore.entries()) {
		const leaf = leafOf(id);
		if (leaf !== undefined) leaves.set(executionIndex, leaf);
	}
	return { leaves };
}

/**
 * Attach planned capture values to leaves whose bytecode still meets the plan.
 * Bytecode with dynamic scope invalidates the same proofs it would have refuted
 * on Core: its own function, the slot owner, and proofs relying on every writer.
 */
export function applyClosureCaptureValues(
	image: ProgramImage,
	plan: ClosureCaptureValuePlan,
): ProgramImage {
	if (plan.leaves.size === 0) return image;
	const dynamic = new Set<number>();
	for (const [index, fn] of image.runtime.functions.entries())
		if (fn.instructions.some((instruction) => instruction.opcode.startsWith("WITH_")))
			dynamic.add(index);
	let changed = false;
	const functions = image.runtime.functions.map((runtime, executionIndex) => {
		const leaf = plan.leaves.get(executionIndex);
		if (
			leaf === undefined ||
			dynamic.has(executionIndex) ||
			dynamic.has(leaf.ownerFunctionIndex) ||
			(leaf.needsCompleteWriters && dynamic.size > 0)
		)
			return runtime;
		const { ownerFunctionIndex, capturedIndices } = leaf;
		// Lowering must preserve the complete read-only leaf contract. Keep only
		// slots actually read by emitted instructions after unreachable blocks vanish.
		const values = new Map<number, ClosureCaptureValue>();
		for (const instruction of runtime.instructions) {
			if (
				instruction.opcode === "STORE_CAPTURED" ||
				instruction.opcode === "CREATE_FUNCTION" ||
				instruction.opcode === "CREATE_PRIVATE_NAMES" ||
				instruction.opcode.startsWith("ENV_") ||
				instruction.opcode.startsWith("WITH_")
			)
				return runtime;
			if (instruction.opcode !== "LOAD_CAPTURED") continue;
			if (
				instruction.ownerFunctionIndex !== ownerFunctionIndex ||
				!capturedIndices.has(instruction.index)
			)
				return runtime;
			values.set(instruction.index, {
				ownerFunctionIndex,
				capturedIndex: instruction.index,
			});
		}
		if (
			values.size === 0 ||
			runtime.capturedCount !== 0 ||
			runtime.isAsync ||
			runtime.isGenerator ||
			runtime.isClassConstructor ||
			runtime.isDerivedConstructor ||
			runtime.mappedArgumentSlots.length > 0
		)
			return runtime;
		changed = true;
		return withClosureCaptureValues(
			withClosureCaptureOwners(runtime, [ownerFunctionIndex]),
			[...values.values()].sort(
				(left, right) => left.capturedIndex - right.capturedIndex,
			),
		);
	});
	return changed
		? {
				...image,
				runtime: { ...image.runtime, functions },
				native: {
					...image.native,
					functions: image.native.functions.map((fn, index) => ({
						...fn,
						body:
							functions[index]!.closureCaptureValues === undefined
								? fn.body
								: withClosureCaptureValues(
										withClosureCaptureOwners(
											fn.body,
											functions[index]!.closureCaptureOwners,
										),
										functions[index]!.closureCaptureValues,
									),
					})),
				},
			}
		: image;
}
