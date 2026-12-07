import { unconfinedDynamicCode } from "../shared/compiler-facts.ts";
import { promoteCapturedLoop } from "./core-captured-loop.ts";
import { forwardCapturedMembers } from "./core-captured-members.ts";
import { coreInitializedCapturedReadMembership } from "./core-compilation.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import { CoreEditor } from "./core-editor.ts";
import {
	removeInstructionAndOwnedProof,
	removeUnsharedProof,
} from "./core-effect-proof-edits.ts";
import { removeCoreInstructions } from "./core-instruction-removal.ts";
import { buildCoreControlFlow } from "./core-ir-control-flow.ts";
import { coreFunctionId, coreInstructionId, coreOpcodeId } from "./core-ir.ts";
import type {
	CoreBlockId,
	CoreFunctionId,
	CoreInstructionAttributes,
	CoreInstructionId,
	CoreOpcodeId,
	CoreRepresentation,
	CoreValueId,
} from "./core-ir.ts";
import { virtualizeIterationEnvironment } from "./core-iteration-environment.ts";
import { literalDefinition } from "./core-literal-graph.ts";
import { analyzeCoreMethodReachability } from "./core-method-reachability.ts";
import type { CoreMethodReachability } from "./core-method-reachability.ts";
import {
	coreEvaluatorGlobalWrites,
	coreEvaluatorPrivateSlotMap,
	coreUnreadModuleBindingSlots,
	coreUnreadModuleBindingStores,
	coreReferencedGlobalSlots,
} from "./core-module-globals.ts";
import * as Op from "./core-opcode-ids.ts";
import type { CoreProgramFlowState } from "./core-program-flow-analysis.ts";
import type { CoreChangeSet, CoreFunctionStore } from "./core-store.ts";
import type { CoreProgram } from "./core-store.ts";

const key = (owner: unknown, index: unknown) => `${String(owner)}:${String(index)}`;

interface CaptureLivenessSites {
	readonly creations: Array<CoreInstructionId>;
	hasIterationCopy: boolean;
	readonly captures: Array<CoreInstructionId>;
	readonly globalStores: Array<CoreInstructionId>;
	readonly globalReaders: Array<{
		instruction: CoreInstructionId;
		opcode: CoreOpcodeId;
		slots: ReadonlyArray<number>;
	}>;
}

function collectCaptureLivenessSites(
	program: CoreProgram,
	functions: ReadonlyArray<CoreFunctionId>,
	includePruningSites: boolean,
): ReadonlyMap<CoreFunctionId, CaptureLivenessSites> {
	const creations = includePruningSites
		? program.registry.get("createFunction")?.id
		: undefined;
	const globalStore = includePruningSites
		? program.registry.get("storeGlobal")?.id
		: undefined;
	const captures = new Set<CoreOpcodeId>();
	const globalReads = new Set<CoreOpcodeId>();
	for (const { id, opcode } of program.registry.entries()) {
		if (
			opcode === "loadCaptured" ||
			opcode === "storeCaptured" ||
			opcode === "createPrivateNames" ||
			opcode.startsWith("with")
		)
			captures.add(id);
		if (
			includePruningSites &&
			(opcode === "loadGlobal" ||
				opcode === "loadGlobalIndex" ||
				opcode === "createModuleNamespace")
		)
			globalReads.add(id);
	}
	const result = new Map<CoreFunctionId, CaptureLivenessSites>();
	for (const functionId of functions) {
		const fn = program.function(functionId);
		const sites: CaptureLivenessSites = {
			creations: [],
			hasIterationCopy: false,
			captures: [],
			globalStores: [],
			globalReaders: [],
		};
		for (const instruction of fn.instructionIds()) {
			const code = fn.kernel.instructionOpcode(instruction);
			if (code < 0) continue;
			const opcode = coreOpcodeId(code);
			if (opcode === creations) sites.creations.push(instruction);
			else if (captures.has(opcode)) sites.captures.push(instruction);
			if (!includePruningSites) continue;
			if (opcode === Op.envCopy) sites.hasIterationCopy = true;
			if (opcode === globalStore) {
				sites.globalStores.push(instruction);
				continue;
			}
			const attributes = fn.kernel.instructionAttributes(instruction);
			if (
				globalReads.has(opcode) ||
				typeof attributes.cacheSlot === "number" ||
				typeof attributes.foreignSlot === "number"
			) {
				const slots = coreReferencedGlobalSlots(
					fn.instructionOpcodeName(instruction),
					attributes,
				);
				if (slots.length > 0) sites.globalReaders.push({ instruction, opcode, slots });
			}
		}
		if (
			sites.hasIterationCopy ||
			sites.creations.length !== 0 ||
			sites.captures.length !== 0 ||
			sites.globalStores.length !== 0 ||
			sites.globalReaders.length !== 0
		)
			result.set(functionId, sites);
	}
	return result;
}

type SlotValue =
	| { readonly kind: "value"; readonly value: CoreValueId }
	| { readonly kind: "phi"; readonly block: CoreBlockId }
	| { readonly kind: "unknown" };

const UNKNOWN_SLOT: SlotValue = { kind: "unknown" };
const SLOT_FLOW_ROUNDS = 32;
const SCALAR_JOIN_REPRESENTATIONS: ReadonlySet<CoreRepresentation> = new Set([
	"boxed",
	"f64",
	"i32",
	"boolean",
	"string",
]);

// Earlier joins in this edit may already have appended arguments to the edge.
function liveEdgeArguments(
	fn: CoreFunctionStore,
	from: CoreBlockId,
	to: CoreBlockId,
): ReadonlyArray<CoreValueId> {
	const terminator = fn.blockTerminator(from);
	const start = fn.kernel.terminatorEdgeStart(terminator);
	for (
		let edge = start;
		edge < start + fn.kernel.terminatorEdgeCount(terminator);
		edge++
	) {
		if (fn.kernel.terminatorEdgeBlock(edge) !== to) continue;
		const first = fn.kernel.terminatorEdgeArgumentStart(edge);
		return Array.from(
			{ length: fn.kernel.terminatorEdgeArgumentCount(edge) },
			(_, index) => fn.kernel.operandAt(first + index),
		);
	}
	throw new Error(`Core block ${from} has no edge to ${to}`);
}

function sameSlotValue(left: SlotValue, right: SlotValue): boolean {
	switch (left.kind) {
		case "value":
			return right.kind === "value" && left.value === right.value;
		case "phi":
			return right.kind === "phi" && left.block === right.block;
		case "unknown":
			return right.kind === "unknown";
	}
}

/**
 * Read an owner's own captured slots as SSA values. Only code nested in the owner
 * names its slots, so once no other function, arguments object or private-name
 * creation writes a slot, each load sees the value the owner's own stores leave on
 * every path to it, joined by block parameters where paths disagree. The function
 * entry and exception handlers keep reading the environment.
 */
function forwardOwnCapturedLoads(
	program: CoreProgram,
	fn: CoreFunctionStore,
	foreignWrites: ReadonlySet<string>,
	sites: ReadonlyArray<CoreInstructionId>,
	edit: () => CoreEditor,
): void {
	const slots = new Map<number, CellAccesses>();
	for (const instruction of sites) {
		if (!fn.isInstructionLive(instruction)) continue;
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (opcode !== Op.loadCaptured && opcode !== Op.storeCaptured) continue;
		const { functionIndex, index } = fn.instructionAttributes(instruction);
		if (
			functionIndex !== fn.id ||
			typeof index !== "number" ||
			foreignWrites.has(key(fn.id, index))
		)
			continue;
		let slot = slots.get(index);
		if (slot === undefined) {
			slot = { loads: [], stores: [] };
			slots.set(index, slot);
		}
		(opcode === Op.loadCaptured ? slot.loads : slot.stores).push(instruction);
	}
	forwardCellLoads(program, fn, slots.values(), edit);
}

/**
 * Read an outer cell once per activation when only its owner's own body writes it.
 * While a closure runs, that owner's activation is either finished or suspended
 * beneath it, so no store can land between the closure's reads. Neither side may
 * be a generator or async function: resuming the owner from inside the closure, or
 * the closure from the owner, would interleave the two. One entry read leaves a
 * loop over the cell a loop-invariant receiver.
 */
function hoistOuterCapturedLoads(
	program: CoreProgram,
	fn: CoreFunctionStore,
	foreignWrites: ReadonlySet<string>,
	sites: ReadonlyArray<CoreInstructionId>,
	edit: () => CoreEditor,
): void {
	const cells = new Map<string, Array<CoreInstructionId>>();
	for (const instruction of sites) {
		if (
			!fn.isInstructionLive(instruction) ||
			fn.instructionCode(instruction) !== Op.loadCaptured
		)
			continue;
		const { functionIndex: owner, index } = fn.instructionAttributes(instruction);
		if (
			typeof owner !== "number" ||
			typeof index !== "number" ||
			owner < 0 ||
			owner === fn.id ||
			foreignWrites.has(key(owner, index)) ||
			!program.hasFunction(coreFunctionId(owner))
		)
			continue;
		const ownerFunction = program.function(coreFunctionId(owner));
		if (ownerFunction.isAsync || ownerFunction.isGenerator) continue;
		const address = key(owner, index);
		const loads = cells.get(address);
		if (loads === undefined) cells.set(address, [instruction]);
		else loads.push(instruction);
	}
	for (const loads of cells.values()) {
		if (loads.length < 2) continue;
		const { functionIndex, index } = fn.instructionAttributes(loads[0]!);
		const editor = edit();
		const first = fn.blockFirstInstruction(fn.entry);
		const {
			outputs: [value],
		} = editor.insertInstruction(
			fn.entry,
			first < 0 ? undefined : coreInstructionId(first),
			"loadCaptured",
			[],
			{
				attributes: { functionIndex, index },
				sourcePosition: fn.instructionSourcePosition(loads[0]!),
			},
		);
		for (const load of loads) {
			editor.replaceValueUses(
				fn.kernel.resultAt(fn.kernel.instructionResultStart(load)),
				value!,
			);
			removeInstructionAndOwnedProof(editor, fn, load);
		}
	}
}

/**
 * Read a module evaluator's private lexical cells as SSA values. Only the evaluator
 * assigns them, and instantiation's dead-zone resets finish before it starts, so a
 * call cannot change them between the evaluator's own stores and loads.
 */
function forwardEvaluatorGlobalLoads(
	program: CoreProgram,
	context: CoreCompilationContext,
	fn: CoreFunctionStore,
	privateSlots: ReadonlyMap<CoreFunctionId, ReadonlySet<number>>,
	edit: () => CoreEditor,
): void {
	if (!privateSlots.has(fn.id)) return;
	const cells = coreEvaluatorGlobalWrites(program, context, fn, privateSlots);
	if (cells.size === 0) return;
	const accesses = new Map<number, CellAccesses>();
	for (const instruction of fn.instructionIds()) {
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) continue;
		if (opcode !== Op.loadGlobal && opcode !== Op.storeGlobal) continue;
		const { index } = fn.instructionAttributes(instruction);
		if (typeof index !== "number" || !cells.has(index)) continue;
		let cell = accesses.get(index);
		if (cell === undefined) {
			cell = { loads: [], stores: [] };
			accesses.set(index, cell);
		}
		(opcode === Op.loadGlobal ? cell.loads : cell.stores).push(instruction);
	}
	forwardCellLoads(program, fn, accesses.values(), edit);
}

interface CellAccesses {
	readonly loads: Array<CoreInstructionId>;
	readonly stores: Array<CoreInstructionId>;
}

/** Replace loads of cells only `fn` writes with the values its own stores leave. */
function forwardCellLoads(
	program: CoreProgram,
	fn: CoreFunctionStore,
	accesses: Iterable<CellAccesses>,
	edit: () => CoreEditor,
): void {
	const storesByInstruction = new Map<
		CoreInstructionId,
		Map<CoreBlockId, CoreInstructionId>
	>();
	const loadsByInstruction = new Map<
		CoreInstructionId,
		Map<CoreBlockId, CoreInstructionId>
	>();
	const cells = [];
	for (const { loads, stores } of accesses) {
		if (loads.length === 0 || stores.length === 0) continue;
		const lastStores = new Map<CoreBlockId, CoreInstructionId>();
		cells.push({ loads, lastStores });
		for (const store of stores) storesByInstruction.set(store, lastStores);
		for (const load of loads) loadsByInstruction.set(load, lastStores);
	}
	if (cells.length === 0) return;
	const control = buildCoreControlFlow(program, fn.id);
	const kernel = fn.kernel;
	// Earlier cells can rewrite the operands of later stores, so index instruction IDs.
	const storesBeforeLoad = new Map<CoreInstructionId, CoreInstructionId>();
	for (const block of control.reversePostorder) {
		for (
			let row = fn.blockFirstInstruction(block);
			row >= 0;
			row = kernel.instructionNext(row as CoreInstructionId)
		) {
			const instruction = row as CoreInstructionId;
			const stores = storesByInstruction.get(instruction);
			if (stores !== undefined) stores.set(block, instruction);
			else {
				const preceding = loadsByInstruction.get(instruction)?.get(block);
				if (preceding !== undefined) storesBeforeLoad.set(instruction, preceding);
			}
		}
	}
	// Only ordinary edges carry a block parameter; handlers and the entry keep the slot.
	const joinable = new Set(
		control.reversePostorder.filter(
			(block) =>
				block !== fn.entry &&
				(control.predecessors[block] ?? []).every(
					(edge, position, edges) =>
						control.edges.kind(edge) === "ordinary" &&
						edges.findIndex(
							(other) => control.edges.from(other) === control.edges.from(edge),
						) === position,
				),
		),
	);
	const definition = (value: CoreValueId): string | undefined =>
		fn.kernel.valueDefinitionKind(value) === 1
			? fn.instructionOpcodeName(coreInstructionId(fn.kernel.valueDefinitionOwner(value)))
			: undefined;
	const stored = (store: CoreInstructionId): CoreValueId =>
		kernel.operandAt(kernel.instructionOperandStart(store));
	for (const { loads, lastStores } of cells) {
		const lastStore = new Map<CoreBlockId, CoreValueId>();
		for (const [block, store] of lastStores) lastStore.set(block, stored(store));
		const entry = new Map<CoreBlockId, SlotValue>();
		const exit = (block: CoreBlockId): SlotValue | undefined => {
			const value = lastStore.get(block);
			return value === undefined ? entry.get(block) : { kind: "value", value };
		};
		let rounds = 0;
		for (let changed = true; changed; rounds++) {
			changed = false;
			for (const block of control.reversePostorder) {
				let value: SlotValue | undefined;
				if (!joinable.has(block)) value = UNKNOWN_SLOT;
				else
					for (const edge of control.predecessors[block] ?? []) {
						const incoming = exit(control.edges.from(edge));
						if (incoming === undefined) continue;
						value =
							value === undefined || sameSlotValue(value, incoming)
								? incoming
								: { kind: "phi", block };
					}
				if (value === undefined) continue;
				const previous = entry.get(block);
				if (previous === undefined || !sameSlotValue(previous, value)) {
					entry.set(block, value);
					changed = true;
				}
			}
		}
		if (rounds > SLOT_FLOW_ROUNDS) continue;
		// A join may not carry the TDZ sentinel or a closure that is created lazily.
		const joins = new Map<CoreBlockId, boolean>();
		for (const [block, value] of entry)
			if (value.kind === "phi" && value.block === block) joins.set(block, true);
		for (let changed = true; changed;) {
			changed = false;
			for (const block of joins.keys()) {
				if (!joins.get(block)) continue;
				const valid = (control.predecessors[block] ?? []).every((edge) => {
					const incoming = exit(control.edges.from(edge));
					if (incoming === undefined || incoming.kind === "unknown") return false;
					if (incoming.kind === "phi") return joins.get(incoming.block) === true;
					const opcode = definition(incoming.value);
					return opcode !== "createEmpty" && opcode !== "createFunction";
				});
				if (!valid) {
					joins.set(block, false);
					changed = true;
				}
			}
		}
		const representations = new Map<CoreBlockId, CoreRepresentation>();
		for (let changed = true; changed;) {
			changed = false;
			for (const [block, valid] of joins) {
				if (!valid) continue;
				let representation: CoreRepresentation | undefined;
				for (const edge of control.predecessors[block] ?? []) {
					const incoming = exit(control.edges.from(edge));
					const next =
						incoming?.kind === "value"
							? fn.valueRepresentation(incoming.value)
							: incoming?.kind === "phi"
								? representations.get(incoming.block)
								: undefined;
					if (next === undefined) continue;
					representation =
						(representation === undefined || representation === next) &&
						SCALAR_JOIN_REPRESENTATIONS.has(next)
							? next
							: "boxed";
				}
				if (
					representation !== undefined &&
					representations.get(block) !== representation
				) {
					representations.set(block, representation);
					changed = true;
				}
			}
		}
		const parameters = new Map<CoreBlockId, CoreValueId>();
		const materialize = (block: CoreBlockId): CoreValueId => {
			const existing = parameters.get(block);
			if (existing !== undefined) return existing;
			const editor = edit();
			const representation = representations.get(block) ?? "boxed";
			const parameter = editor.appendBlockParameter(block, { representation });
			parameters.set(block, parameter);
			for (const edge of control.predecessors[block] ?? []) {
				const incoming = exit(control.edges.from(edge));
				if (incoming === undefined || incoming.kind === "unknown")
					throw new Error("Validated captured-slot join lost an incoming value");
				let value =
					incoming.kind === "value" ? incoming.value : materialize(incoming.block);
				if (fn.valueRepresentation(value) !== representation)
					value = editor.insertInstruction(
						control.edges.from(edge),
						fn.blockTerminator(control.edges.from(edge)),
						"move",
						[value],
						{ outputRepresentations: [representation] },
					).outputs[0]!;
				editor.redirectEdge(control.edges.from(edge), block, {
					block,
					arguments: [...liveEdgeArguments(fn, control.edges.from(edge), block), value],
				});
			}
			return parameter;
		};
		for (const load of loads) {
			const block = fn.instructionBlock(load);
			if (!control.reachable.has(block)) continue;
			const preceding = storesBeforeLoad.get(load);
			const reaching: SlotValue | undefined =
				preceding === undefined
					? entry.get(block)
					: { kind: "value", value: stored(preceding) };
			let value: CoreValueId | undefined;
			const result = fn.kernel.resultAt(fn.kernel.instructionResultStart(load));
			if (reaching?.kind === "value") {
				const opcode = definition(reaching.value);
				// A nested function's object is created lazily at the binding reads where it
				// escapes, so only calls bypass them.
				if (
					opcode === "createEmpty" ||
					(opcode === "createFunction" && !onlyCalled(fn, result))
				)
					continue;
				value = reaching.value;
			} else if (reaching?.kind === "phi" && joins.get(reaching.block) === true)
				value = materialize(reaching.block);
			if (value === undefined) continue;
			const editor = edit();
			if (fn.valueRepresentation(result) === fn.valueRepresentation(value)) {
				editor.replaceValueUses(result, value);
				removeInstructionAndOwnedProof(editor, fn, load);
			} else {
				const proof = fn.instructionEffectRefinement(load)?.proof;
				editor.replaceInstruction(load, "move", [value], {
					sourcePosition: fn.instructionSourcePosition(load),
				});
				removeUnsharedProof(editor, fn, proof);
			}
		}
	}
}

function onlyCalled(fn: CoreFunctionStore, value: CoreValueId): boolean {
	if (fn.kernel.valueHandlerUseCount(value) !== 0) return false;
	for (let use = fn.kernel.valueFirstUse(value); use >= 0; use = fn.kernel.useNext(use)) {
		const instruction = coreInstructionId(fn.kernel.useInstruction(use));
		const opcode = fn.instructionCode(instruction) | 0;
		if (opcode < 0) return false;
		if (opcode === Op.throwIfTdz) continue;
		if (opcode !== Op.call) return false;
		const start = fn.kernel.instructionOperandStart(instruction);
		for (let index = 1; index < fn.kernel.instructionOperandCount(instruction); index++)
			if (fn.kernel.operandAt(start + index) === value) return false;
	}
	return true;
}

function emptyBody(editor: CoreEditor, fn: CoreFunctionStore): boolean {
	const body = fn.bodyEntry ?? fn.entry;
	if (body !== fn.entry && fn.kernel.blockParameterCount(body) !== 0) return false;
	const blocks = [...fn.blockIds()];
	const instructions = blocks.flatMap((block) => [
		...fn.bodyInstructionIds(block),
		...(block === fn.entry || block === body ? [] : [fn.blockTerminator(block)]),
	]);
	const {
		outputs: [value],
	} = editor.appendInstruction(body, "createUndefined", []);
	if (body !== fn.entry)
		editor.replaceTerminator(fn.entry, {
			kind: "jump",
			edge: { block: body, arguments: [] },
		});
	editor.replaceTerminator(body, { kind: "return", value: value! });
	for (const block of blocks) editor.clearHandler(block);
	removeCoreInstructions(editor, instructions);
	for (const block of blocks) {
		if (block !== fn.entry && block !== body) editor.removeBlock(block);
	}
	return true;
}

interface CapturedSlotUses {
	// Slots that another function, a mapped arguments object or private-name creation writes.
	readonly foreignWrites: ReadonlySet<string>;
	readonly implicitReads: ReadonlySet<string>;
}

// Undefined when dynamic scope can read or write any slot.
function scanCapturedSlots(
	program: CoreProgram,
	functions: ReadonlyArray<CoreFunctionId>,
	sites: ReadonlyMap<CoreFunctionId, CaptureLivenessSites>,
): CapturedSlotUses | undefined {
	const foreignWrites = new Set<string>();
	const implicitReads = new Set<string>();
	for (const id of functions) {
		const fn = program.function(id);
		for (const index of fn.metadata.mappedArgumentSlots) {
			foreignWrites.add(key(id, index));
			if (index >= 0) implicitReads.add(key(id, index));
		}
		for (const instruction of sites.get(id)?.captures ?? []) {
			if (!fn.isInstructionLive(instruction)) continue;
			const header = fn.instructionHeader(instruction);
			if (typeof header === "string") continue;
			const opcode = header.opcode;
			if (opcode.startsWith("with")) return undefined;
			const attributes = fn.instructionAttributes(instruction);
			if (opcode === "storeCaptured") {
				if (attributes.functionIndex !== id)
					foreignWrites.add(key(attributes.functionIndex, attributes.index));
			} else if (
				opcode === "createPrivateNames" &&
				Array.isArray(attributes.capturedIndices)
			) {
				for (const index of attributes.capturedIndices) {
					foreignWrites.add(key(attributes.functionIndex, index));
					implicitReads.add(key(attributes.functionIndex, index));
				}
			}
		}
	}
	return { foreignWrites, implicitReads };
}

function forwardAllOwnCapturedLoads(
	program: CoreProgram,
	context: CoreCompilationContext,
	functions: ReadonlyArray<CoreFunctionId>,
	sites: ReadonlyMap<CoreFunctionId, CaptureLivenessSites>,
	foreignWrites: ReadonlySet<string>,
	privateSlots: ReadonlyMap<CoreFunctionId, ReadonlySet<number>>,
	edit: (id: CoreFunctionId) => CoreEditor,
): void {
	for (const id of functions) {
		const fn = program.function(id);
		if (fn.isAsync || fn.isGenerator) continue;
		forwardOwnCapturedLoads(
			program,
			fn,
			foreignWrites,
			sites.get(id)?.captures ?? [],
			() => edit(id),
		);
		forwardEvaluatorGlobalLoads(program, context, fn, privateSlots, () => edit(id));
	}
}

const CAPTURE_LITERAL_OPCODES: ReadonlySet<number> = new Set([
	Op.createUndefined,
	Op.createNull,
	Op.createBoolean,
	Op.createNumber,
	Op.createF64,
	Op.createString,
	Op.createBigint,
]);

/**
 * A closure created after a lexical initializer can read the stored literal
 * directly when every activation stores that same value.
 */
function forwardInitializedCaptureLiterals(
	program: CoreProgram,
	context: CoreCompilationContext,
	sites: ReadonlyMap<CoreFunctionId, CaptureLivenessSites>,
	foreignWrites: ReadonlySet<string>,
	edit: (id: CoreFunctionId) => CoreEditor,
): void {
	if (unconfinedDynamicCode(context.facts)) return;
	const initialized = coreInitializedCapturedReadMembership(context);
	if (initialized.size === 0) return;
	const literals = new Map<
		string,
		{ opcode: string; attributes: CoreInstructionAttributes } | null
	>();
	for (const [id, { captures }] of sites) {
		const fn = program.function(id);
		for (const store of captures) {
			if (fn.instructionCode(store) !== Op.storeCaptured) continue;
			const { functionIndex, index } = fn.instructionAttributes(store);
			const address = key(functionIndex, index);
			if (
				functionIndex !== id ||
				foreignWrites.has(address) ||
				literals.get(address) === null
			)
				continue;
			const value = fn.kernel.operandAt(fn.kernel.instructionOperandStart(store));
			const definition = literalDefinition(fn, value);
			if (definition !== undefined && fn.instructionCode(definition) === Op.createEmpty)
				continue;
			if (
				definition !== undefined &&
				!literals.has(address) &&
				CAPTURE_LITERAL_OPCODES.has(fn.instructionCode(definition))
			) {
				literals.set(address, {
					opcode: fn.instructionOpcodeName(definition),
					attributes: fn.instructionAttributes(definition),
				});
			} else {
				literals.set(address, null);
			}
		}
	}
	for (const [id, { captures }] of sites) {
		const fn = program.function(id);
		for (const load of captures) {
			if (fn.instructionCode(load) !== Op.loadCaptured) continue;
			const { functionIndex, index } = fn.instructionAttributes(load);
			const address = key(functionIndex, index);
			const literal = literals.get(address);
			if (!literal || !initialized.has(`${id}:${address}`)) continue;
			const editor = edit(id);
			const proof = fn.instructionEffectRefinement(load)?.proof;
			editor.replaceInstruction(load, literal.opcode, [], {
				attributes: literal.attributes,
				sourcePosition: fn.instructionSourcePosition(load),
			});
			removeUnsharedProof(editor, fn, proof);
		}
	}
}

/**
 * Forward owners' reaching stores and initialized outer literals before inlining
 * moves captured reads into other functions.
 */
export function forwardCoreCapturedLoads(
	program: CoreProgram,
	context: CoreCompilationContext,
): number {
	if (context.facts.closure.sourceClosure.kind !== "known") return 0;
	const functions = [...program.functionIds()];
	const sites = collectCaptureLivenessSites(program, functions, false);
	const uses = scanCapturedSlots(program, functions, sites);
	if (uses === undefined) return 0;
	const editors = new Map<CoreFunctionId, CoreEditor>();
	const privateSlots = coreEvaluatorPrivateSlotMap(program, context);
	const edit = (id: CoreFunctionId) => {
		let editor = editors.get(id);
		if (editor === undefined) {
			editor = CoreEditor.open(program, id);
			editors.set(id, editor);
		}
		return editor;
	};
	forwardCapturedMembers(program, context, sites, uses.foreignWrites, edit);
	forwardInitializedCaptureLiterals(program, context, sites, uses.foreignWrites, edit);
	forwardAllOwnCapturedLoads(
		program,
		context,
		functions,
		sites,
		uses.foreignWrites,
		privateSlots,
		edit,
	);
	// Pruning rounds index reads by their original sites, so only this pass adds one.
	for (const id of functions) {
		const fn = program.function(id);
		if (fn.isAsync || fn.isGenerator) continue;
		hoistOuterCapturedLoads(
			program,
			fn,
			uses.foreignWrites,
			sites.get(id)?.captures ?? [],
			() => edit(id),
		);
	}
	for (const editor of editors.values()) editor.commit();
	return editors.size;
}

/**
 * Source-frame retention does not make an uninstantiated function body executable,
 * nor does class evaluation make a method body executable whose key no running code
 * reads. Captured slots and module bindings that no remaining code reads need no
 * stores. Dropping a store can leave its closure unused, which in turn uninstantiates
 * that closure's body.
 */
export function pruneCoreCaptureLiveness(
	program: CoreProgram,
	context: CoreCompilationContext,
	flow: CoreProgramFlowState,
): ReadonlyArray<CoreChangeSet> {
	if (
		context.facts.closure.sourceClosure.kind !== "known" ||
		!flow.reachability.sourceClosed
	)
		return [];
	// Guards and inline source frames reference code without instantiating its identity.
	const roots = new Set(
		[
			...context.data.cjsModuleFunctionIndices,
			...(context.data.sourceBuiltinProviders ?? []).map(
				(provider) => provider.functionIndex,
			),
		].map(coreFunctionId),
	);
	const functions = [...program.functionIds()];
	// These rounds only remove indexed sites or replace a load by a move.
	const sites = collectCaptureLivenessSites(program, functions, true);
	// Decided before any editor opens; rounds only drop stores, which adds no writer.
	const privateSlots = coreEvaluatorPrivateSlotMap(program, context);
	const entry = functions[0];
	if (entry !== undefined) roots.add(entry);
	const dynamicScope = runtimeKeyReaders(context);
	for (const installer of context.data.hostInstallCandidates) {
		for (const { slot } of installer.exports) {
			for (const target of flow.targets.globalStoreTargets(slot).functions)
				roots.add(target);
		}
	}
	const editors = new Map<CoreFunctionId, CoreEditor>();
	const edit = (id: CoreFunctionId): CoreEditor => {
		let editor = editors.get(id);
		if (editor === undefined) {
			editor = CoreEditor.open(program, id);
			editors.set(id, editor);
		}
		return editor;
	};
	const emptied = new Set<CoreFunctionId>();
	for (let round = 0; round < 8; round++) {
		const identities = scanIdentities(program, sites);
		for (const id of functions) {
			const fn = program.function(id);
			if (
				emptied.has(id) ||
				roots.has(id) ||
				identities.has(id) ||
				fn.isAsync ||
				fn.isGenerator ||
				fn.metadata.isClassConstructor ||
				[...fn.factIds()].length !== 0
			)
				continue;
			if (emptyBody(edit(id), fn)) emptied.add(id);
		}
		const { runnable } = analyzeCoreMethodReachability(program, roots, {
			dynamicScope,
			creations: (fn) => sites.get(fn.id)?.creations ?? [],
		});
		const live = functions.filter((id) => runnable.has(id));
		const uses = scanCapturedSlots(program, live, sites);
		if (uses === undefined) break;
		forwardAllOwnCapturedLoads(
			program,
			context,
			live,
			sites,
			uses.foreignWrites,
			privateSlots,
			edit,
		);
		const readers = new Set(uses.implicitReads);
		for (const id of live) {
			const fn = program.function(id);
			for (const instruction of sites.get(id)?.captures ?? []) {
				if (!fn.isInstructionLive(instruction)) continue;
				if (fn.instructionCode(instruction) === Op.loadCaptured) {
					const { functionIndex, index } = fn.instructionAttributes(instruction);
					readers.add(key(functionIndex, index));
				}
			}
		}
		const unreadBindings = coreUnreadModuleBindingSlots(
			program,
			context,
			live,
			function* (fn) {
				for (const { instruction, opcode, slots } of sites.get(fn.id)?.globalReaders ??
					[]) {
					if (fn.kernel.instructionOpcode(instruction) === opcode) yield* slots;
				}
			},
		);
		let released = false;
		for (const id of functions) {
			const fn = program.function(id);
			const list = sites.get(id);
			if (list === undefined) continue;
			for (const store of coreUnreadModuleBindingStores(
				fn,
				unreadBindings,
				list.globalStores,
			))
				edit(id).removeInstruction(store);
			for (const instruction of list.captures) {
				if (
					!fn.isInstructionLive(instruction) ||
					fn.instructionOpcode(instruction) !== Op.storeCaptured
				)
					continue;
				const { functionIndex, index } = fn.instructionAttributes(instruction);
				if (
					typeof functionIndex !== "number" ||
					functionIndex < 0 ||
					readers.has(key(functionIndex, index))
				)
					continue;
				edit(id).removeInstruction(instruction);
			}
			for (const closure of list.creations) {
				if (!fn.isInstructionLive(closure)) continue;
				const value = fn.kernel.resultAt(fn.kernel.instructionResultStart(closure));
				if (fn.valueUseCount(value) + fn.kernel.valueHandlerUseCount(value) !== 0)
					continue;
				edit(id).removeInstruction(closure);
				released = true;
			}
		}
		if (!released) break;
	}
	// The pruning rounds index original reads. Introduce the speculative reads only
	// after that index has served its last consumer and closure inlining has finished.
	if (context.facts.compilationMode === "full" && !unconfinedDynamicCode(context.facts)) {
		for (const [id, sitesInFunction] of sites) {
			const fn = program.function(id);
			if (fn.isAsync || fn.isGenerator || fn.instructionCapacity > 2048) continue;
			const read = new Set<string>();
			const stored = new Map<CoreInstructionId, string>();
			for (const site of sitesInFunction.captures) {
				if (!fn.isInstructionLive(site)) continue;
				const op = fn.instructionCode(site);
				if (op !== Op.loadCaptured && op !== Op.storeCaptured) continue;
				const { functionIndex, index } = fn.instructionAttributes(site);
				if (typeof functionIndex !== "number" || functionIndex < 0) continue;
				const cell = key(functionIndex, index);
				if (op === Op.loadCaptured) read.add(cell);
				else stored.set(site, cell);
			}
			// Inlining can remove the last observer of an iteration binding. An escaping
			// reader still needs the values from the iteration that created it.
			if (sitesInFunction.hasIterationCopy) {
				virtualizeIterationEnvironment(program, id, () => edit(id), "creation");
			}
			const stores = new Set(
				[...stored]
					.filter(([, cell]) => read.has(cell))
					.map(([site]) => fn.instructionBlock(site)),
			);
			if (stores.size === 0) continue;
			const cfg = buildCoreControlFlow(program, id, { exceptions: false });
			for (const loop of cfg.loops) {
				if (
					[...stores].some((block) => loop.blocks.has(block)) &&
					promoteCapturedLoop(fn, loop, cfg, () => edit(id))
				)
					break;
			}
		}
	}
	return [...editors.values()].map((editor) => editor.commit());
}

/**
 * Functions a closed program can run: the entry, CommonJS module wrappers and every
 * function their code can create, except class methods whose keys no running code
 * can read. Calling a function needs its identity, so a body nothing creates never
 * runs, even while it stays an inlining or guard source.
 */
export function coreFunctionRunnability(
	program: CoreProgram,
	context: CoreCompilationContext,
	plannedCalls: ReadonlyMap<CoreFunctionId, ReadonlySet<CoreFunctionId>>,
): CoreMethodReachability | undefined {
	if (context.facts.closure.sourceClosure.kind !== "known") return undefined;
	const roots = new Set(
		[
			...context.data.cjsModuleFunctionIndices,
			...(context.data.sourceBuiltinProviders ?? []).map(
				(provider) => provider.functionIndex,
			),
		].map(coreFunctionId),
	);
	for (const entry of program.functionIds()) {
		roots.add(entry);
		break;
	}
	return analyzeCoreMethodReachability(program, roots, {
		dynamicScope: runtimeKeyReaders(context),
		plannedCalls,
	});
}

// Run-time code and later linked images read keys this program never names.
function runtimeKeyReaders(context: CoreCompilationContext): boolean {
	return context.facts.world.eval === "runtime" || context.data.moduleLinks !== undefined;
}

function scanIdentities(
	program: CoreProgram,
	sites: ReadonlyMap<CoreFunctionId, CaptureLivenessSites>,
): ReadonlySet<CoreFunctionId> {
	const identities = new Set<CoreFunctionId>();
	for (const [id, { creations }] of sites) {
		const fn = program.function(id);
		for (const instruction of creations) {
			if (!fn.isInstructionLive(instruction)) continue;
			const target = fn.instructionAttributes(instruction).functionIndex;
			if (typeof target === "number") identities.add(coreFunctionId(target));
		}
	}
	return identities;
}
