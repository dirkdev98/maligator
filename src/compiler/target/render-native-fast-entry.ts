import { coreOptimizationPolicy } from "../core/core-optimization-policy.ts";
import { GUARDED_SEMANTIC_EPOCH_MASKS } from "../shared/compiler-instruction.ts";
import type { CompilerClassLayoutSite } from "../shared/compiler-instruction.ts";
import {
	compilerValueKindTruthiness,
	COMPILER_VALUE_KIND_NUMBER,
	COMPILER_VALUE_KIND_OBJECT,
	COMPILER_VALUE_KIND_UNDEFINED,
	COMPILER_VALUE_KIND_NULL,
	COMPILER_VALUE_KIND_BOOLEAN,
	COMPILER_VALUE_KIND_BIGINT,
	COMPILER_VALUE_KIND_STRING,
	COMPILER_VALUE_KIND_TOP,
	COMPILER_VALUE_KIND_NULLISH,
	COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
	compilerValueKindMaskIsSubset,
	compilerValueKindsHaveEmptyPrimitiveWrappers,
} from "../shared/compiler-value-kinds.ts";
import {
	instructionInputIsInt32,
	instructionResultIntegerRange,
	instructionInputIntegerRange,
	instructionInputKind,
} from "../shared/instruction-facts.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";
import {
	compilerIntegerRangeComparison,
	compilerIntegerRangeIsInt32,
	compilerIntegerRangeTruthiness,
	COMPILER_INT32_RANGE,
} from "../shared/integer-range.ts";
import { emitIntrinsic } from "./emit-program-image.ts";
import type { NativeControlFlowPlan } from "./native-control-flow.ts";
import {
	nativeBinaryNumberInputs,
	nativePrimitiveNumberExpression,
	nativeUnsignedRemainderExpression,
	nativeInt32ArithmeticExpression,
	nativeInt32UnaryExpression,
	nativeReflexiveEqualityExpression,
	nativeEqualityExpression,
	nativeTypeofComparisonExpression,
	nativeMathNumberArity,
	nativeGuardedMathArity,
	nativeNumericBuiltinExpr,
	NUMBER_PREDICATES,
	nativeNumberPredicateInputExpression,
	nativeObjectBrandPredicateExpression,
	OBJECT_BRAND_PREDICATES,
} from "./native-scalar-operators.ts";
import {
	nativeInstructionSourceRanges,
	shiftNativeSourceRanges,
} from "./native-source-map.ts";
import type { NativeSourceRange } from "./native-source-map.ts";
import { nativeStringComparisonExpression } from "./native-string-comparisons.ts";
import type { NativeStringComparisonPlan } from "./native-string-comparisons.ts";
import type {
	NativeDirectEntryPlan,
	NativeFunctionPlan,
	VmRegisterRepresentation,
} from "./program-image.ts";
import {
	decodeVmValueOperand,
	vmInstructionReadRegisters,
	vmInstructionWriteRegisters,
} from "./runtime-image.ts";
import type { BytecodeFunction, BytecodeInstruction } from "./runtime-image.ts";

const FAST_ENTRY_SCAN_INSTRUCTION_LIMIT = 1_024;
const FAST_ENTRY_GRAPH_INSTRUCTION_LIMIT = 256;

export type NativeFastTryParameters = ReadonlyArray<"i32" | "boxed" | "unused">;

export type NativeFastTryResult =
	| { readonly kind: "boxed" }
	| { readonly kind: "undefined" }
	| { readonly kind: "parameter"; readonly index: number };

const BOXED_FAST_RESULT = { kind: "boxed" } as const;
const UNDEFINED_FAST_RESULT = { kind: "undefined" } as const;

export interface NativeFastTryAbi {
	readonly parameters?: NativeFastTryParameters;
	readonly result: NativeFastTryResult;
	readonly omitReceiver?: true;
	readonly omitEnvironment?: true;
}

export function nativeFastTryAbiKey(abi: NativeFastTryAbi | undefined): string {
	if (abi === undefined) return "0";
	const result =
		abi.result.kind === "parameter" ? `parameter:${abi.result.index}` : abi.result.kind;
	return `[${abi.parameters?.join(",") ?? "vector"}:${result}:${abi.omitReceiver ? 1 : 0}${abi.omitEnvironment ? 1 : 0}]`;
}

export function nativeFastTryParameterList(abi: NativeFastTryAbi): string {
	return [
		"MalVm *vm",
		...(abi.omitReceiver ? [] : ["MalValue this_value"]),
		...(abi.parameters === undefined
			? ["const MalValue *args", "i32 arg_count"]
			: abi.parameters.flatMap((kind, index) =>
					kind === "unused"
						? []
						: [`${kind === "i32" ? "i32" : "MalValue"} __fast_p${index}`],
				)),
		...(abi.omitEnvironment ? [] : ["MalEnv *env"]),
		...(abi.result.kind === "boxed" ? ["MalValue *out"] : []),
	].join(", ");
}

/** How a fast loop's C names what the fast entry owns. */
export interface NativeFastLoopNames {
	readonly register: (register: number) => string;
	/** The label of an instruction; restarting in the full entry is `__full`. */
	readonly label: (ip: number) => string;
	readonly propertyCache: () => string;
	/** The fast form of a load the region performs at entry. */
	readonly entryLoad: (ip: number) => string;
}

/**
 * A loop the fast entry runs as one step. Its region claims the loop and writes only
 * registers, so a declined admission or an exit that leaves the region unfinished,
 * such as a poll or an element of another type, restarts the call in the full entry.
 */
export interface NativeFastLoop {
	/** The instruction whose code the region replaces. */
	readonly entryIp: number;
	/** Instructions only the region runs; reaching one any other way restarts. */
	readonly claimedIps: ReadonlyArray<number>;
	/** Where the region continues once the loop has finished. */
	readonly exitTargets: ReadonlyArray<number>;
	/** Claimed loads the region performs once at entry, as the fast entry lowers them. */
	readonly entryLoads: ReadonlyArray<number>;
	readonly reads: ReadonlyArray<number>;
	readonly writes: ReadonlyArray<number>;
	/** State the region keeps, declared ahead of the fast body. */
	readonly declarations: ReadonlyArray<string>;
	/** The fast form of instructions outside the region that set up its state. */
	readonly setup: ReadonlyMap<
		number,
		(names: Pick<NativeFastLoopNames, "register">) => string
	>;
	readonly render: (names: NativeFastLoopNames) => ReadonlyArray<string>;
}

export interface NativeFastEntryInput {
	readonly onSourceMap?: (ranges: ReadonlyArray<NativeSourceRange>) => void;
	readonly loops?: ReadonlyArray<NativeFastLoop>;
	readonly onTryAbi?: (abi: NativeFastTryAbi) => void;
	readonly onProbeReachability?: (reachable: Pick<ReadonlySet<number>, "has">) => void;
	readonly fn: BytecodeFunction;
	readonly facts: NativeFunctionPlan["facts"];
	readonly instructions: NativeFunctionPlan["instructions"];
	readonly classLayouts: boolean;
	readonly directEntry: NativeDirectEntryPlan | undefined;
	readonly controlFlow: NativeControlFlowPlan | undefined;
	readonly elidedPureIps: ReadonlyArray<number>;
	readonly stringComparisons: ReadonlyArray<NativeStringComparisonPlan>;
	/** The full entry already answers this body without a frame or with a better dispatch. */
	readonly specialized: boolean;
	/** The original entry signature, ending in `{`. */
	readonly signature: string;
	/** The canonical entry also exports its fast body as `trySymbol` for other fast bodies. */
	readonly trySymbol: string | undefined;
	/** Statements that open the canonical entry, ahead of its fast body. */
	readonly dispatch?: ReadonlyArray<string>;
	readonly fullSymbol: string;
	readonly fullArguments: ReadonlyArray<string>;
	readonly prologue: ReadonlyArray<string>;
	/** C expression for this function's property-cache row. */
	readonly functionIndex: string;
	/** The VM or closure already initialized this function's cache rows. */
	readonly cachesReady?: boolean;
	readonly functionTargetIndex: (index: number) => string;
	readonly globalIndex: (index: number) => string;
	readonly stringIndex: (index: number) => string;
	readonly stringValue: (index: number) => string;
	readonly lengthProperty: (stringIndex: number) => boolean;
	/** Non-allocating statements that bind the scopes `capturedLoad` and call environments read. */
	readonly capturePrologue: ReadonlyArray<string>;
	readonly capturedStoreOwner?: (owner: number, slot: number) => string | undefined;
	readonly capturedLoad: (ownerFunctionIndex: number, index: number) => string;
	/** The fast body a CALL's proven exact target exports, if any, and its environment argument. */
	readonly calleeTry: (
		ip: number,
		callee: string,
	) =>
		| {
				readonly symbol: string;
				readonly environment: string;
				readonly guard?: string;
				readonly abi: NativeFastTryAbi;
				/** The call reads the callee value, not only the target it is proven to be. */
				readonly readsCallee: boolean;
				/** `environment` reads a scope `capturePrologue` binds. */
				readonly readsCaptures: boolean;
		  }
		| undefined;
	readonly f64Literal: (value: number) => string;
}

function fastClassSite(
	input: NativeFastEntryInput,
	ip: number,
): CompilerClassLayoutSite | undefined {
	const plan = input.instructions[ip];
	return input.classLayouts &&
		plan?.kind === "class-layout" &&
		plan.site.candidates.length > 0
		? plan.site
		: undefined;
}

function fastClassRead(
	site: CompilerClassLayoutSite,
	ip: number,
	receiver: number,
	destination: number,
): string {
	const object = `__fast_object_${ip}`;
	const guard = site.kind === "method" ? "MAL_CLASS_METHOD" : "MAL_CLASS_SLOT";
	return `{ MalObject *const ${object} = mal_class_receiver(__fast_r${receiver}); ${site.candidates.map(({ layout, index }, position) => `${position === 0 ? "if" : "else if"} (${guard}(${object}, ${layout})) __fast_r${destination} = ${site.kind === "method" ? `vm->class_cells[${layout}].methods[${index}]` : `mal_object_leaf_field_load_shaped(${object}, ${index})`};`).join(" ")} else goto __full; }`;
}

interface HostCaptureStore {
	readonly owner: string;
	readonly slot: number;
	readonly ip: number;
}

function hostCallbackPlan(input: NativeFastEntryInput) {
	const code = input.fn.instructions;
	if (
		input.directEntry !== undefined ||
		code.length > FAST_ENTRY_GRAPH_INSTRUCTION_LIMIT ||
		(input.dispatch?.length ?? 0) > 0 ||
		!input.fn.strict ||
		input.fn.mappedArguments
	)
		return undefined;
	const stores = new Map<number, HostCaptureStore>();
	const cells = new Map<string, HostCaptureStore>();
	if (input.fn.handlers.length !== 0) return undefined;
	const writes = code.some((op) => op.opcode === "STORE_CAPTURED");
	if (!writes && !code.some((op) => op.opcode === "CALL")) return undefined;
	// Keep the ordinary entry for functions with a return before their first staged write.
	if (writes) {
		for (const [ip, op] of code.entries()) {
			if (op.opcode === "STORE_CAPTURED") break;
			if (
				op.opcode === "RETURN" ||
				op.opcode === "JUMP_IF" ||
				(op.opcode === "JUMP" && op.targetIp !== ip + 1)
			)
				return undefined;
		}
	}
	const calls: Array<number> = [];
	for (const [ip, op] of code.entries()) {
		switch (op.opcode) {
			case "STORE_CAPTURED": {
				const owner = input.capturedStoreOwner?.(op.ownerFunctionIndex, op.index);
				if (owner === undefined) return undefined;
				const key = `${owner}:${op.index}`;
				if (cells.has(key)) return undefined;
				const store = { owner, slot: op.index, ip };
				stores.set(ip, store);
				cells.set(key, store);
				break;
			}
			case "CALL":
				if (op.callee < 0 || calls.length === 3) return undefined;
				calls.push(ip);
				break;
			case "JUMP":
			case "JUMP_IF":
			case "LOAD_THIS":
			case "LOAD_CAPTURED":
			case "LOAD_GLOBAL":
			case "LOAD_GLOBAL_PROPERTY":
			case "MOVE":
			case "LOAD_ARGUMENT":
			case "THROW_IF_TDZ":
			case "BINARY":
			case "UNARY":
			case "CREATE_UNDEFINED":
			case "CREATE_NULL":
			case "CREATE_NUMBER":
			case "CREATE_F64":
			case "LOAD_PROPERTY_STATIC":
			case "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT":
			case "RETURN":
				break;
			default:
				return undefined;
		}
	}
	const tail = calls.at(-1);
	if (tail === undefined) return writes ? { stores, cells, calls } : undefined;
	const call = code[tail]!;
	if (call.opcode !== "CALL") return undefined;
	const next = code[tail + 1];
	const returnIp = next?.opcode === "CREATE_UNDEFINED" ? tail + 2 : tail + 1;
	const returned = code[returnIp];
	if (
		returned?.opcode !== "RETURN" ||
		(next?.opcode === "CREATE_UNDEFINED" && next.dst !== returned.value)
	)
		return undefined;

	// Only the terminating call may observe this parameter. Every successful return
	// must follow it, so a host can substitute its own completion token.
	const terminal =
		call.callee < input.fn.parameterCount &&
		call.thisValue !== call.callee &&
		!call.arguments.slice(0, call.argumentCount).includes(call.callee) &&
		code.every((op, ip) => {
			if (ip === tail) return true;
			if (op.opcode === "RETURN" && ip !== returnIp) return false;
			if (
				(op.opcode === "JUMP" || op.opcode === "JUMP_IF") &&
				op.targetIp > tail &&
				op.targetIp <= returnIp
			)
				return false;
			return (
				!vmInstructionReadRegisters(op).includes(call.callee) &&
				!vmInstructionWriteRegisters(op).includes(call.callee) &&
				!(op.opcode === "LOAD_ARGUMENT" && op.index === call.callee)
			);
		});
	// A generic host completion must leave ordinary result forwarding and known callees available.
	if (
		!writes &&
		(!terminal ||
			returned.value === call.dst ||
			input.instructions[tail]?.kind === "call")
	)
		return undefined;
	const preceding = calls.at(-2);
	const mapping = calls.at(-3);
	if (preceding !== undefined) {
		const first = code[preceding]!;
		if (!terminal || first.opcode !== "CALL" || call.thisValue !== -1) return undefined;
		if (
			call.argumentCount > 0 &&
			(tail !== preceding + 1 ||
				!call.arguments.slice(0, call.argumentCount).includes(first.dst))
		)
			return undefined;

		const internalResults = new Set([first.dst]);
		if (mapping !== undefined) {
			const map = code[mapping]!;
			if (
				map.opcode !== "CALL" ||
				call.argumentCount !== 0 ||
				first.argumentCount !== 1 ||
				first.arguments[0] !== map.dst ||
				first.callee === map.dst ||
				first.thisValue === map.dst
			)
				return undefined;
			internalResults.add(map.dst);
			// Guarded loads can resolve the method before the map commits. A getter
			// or an operand depending on the mapped value requires the ordinary entry.
			const preserved = new Set([...vmInstructionReadRegisters(map), map.dst]);
			for (const op of code.slice(mapping + 1, preceding)) {
				if (
					(op.opcode !== "LOAD_THIS" &&
						op.opcode !== "LOAD_PROPERTY_STATIC" &&
						op.opcode !== "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT" &&
						op.opcode !== "MOVE") ||
					vmInstructionReadRegisters(op).includes(map.dst) ||
					vmInstructionWriteRegisters(op).some((register) => preserved.has(register))
				)
					return undefined;
			}
		}
		// The host commits the sequence at once and returns only its final result.
		// An intermediate register is available to later code after its next definition.
		for (let ip = preceding + 1; ip <= returnIp; ip++) {
			const op = code[ip]!;
			if (ip < tail && op.opcode !== "CREATE_UNDEFINED") return undefined;
			if (
				ip !== tail &&
				vmInstructionReadRegisters(op).some((register) => internalResults.has(register))
			)
				return undefined;
			for (const register of vmInstructionWriteRegisters(op))
				internalResults.delete(register);
		}
		if (
			code.some(
				(op) =>
					(op.opcode === "JUMP" || op.opcode === "JUMP_IF") &&
					op.targetIp > (mapping ?? preceding) &&
					op.targetIp <= returnIp,
			)
		)
			return undefined;
	}
	return {
		stores,
		cells,
		calls,
		tail,
		preceding,
		mapping,
		terminalArgument: terminal ? call.callee : undefined,
	};
}

/** A fast path may restart only before JavaScript effects or allocation, using the original arguments. */
export function renderNativeFastEntry(
	input: NativeFastEntryInput,
): ReadonlyArray<string> | undefined {
	const { fn, directEntry } = input;
	const loops = new Map(input.loops?.map((loop) => [loop.entryIp, loop]));
	const loopSetups = new Map(input.loops?.flatMap((loop) => [...loop.setup]));
	const claimed = new Set(
		input.loops?.flatMap((loop) => loop.claimedIps.filter((ip) => ip !== loop.entryIp)),
	);
	const unreachable = new Set(input.controlFlow?.unreachableIps);
	const elided = new Set(input.elidedPureIps);
	const branches = new Map(
		input.controlFlow?.branches.map(({ instructionIp, targetIp }) => [
			instructionIp,
			targetIp,
		]),
	);
	const host = hostCallbackPlan(input);
	const exported = input.trySymbol !== undefined && host === undefined;
	const reachableInstructions = fn.instructions.length - unreachable.size;
	const scanFeatures = {
		instructions: fn.instructions.length,
		reachableInstructions,
		exported,
		hasDirectEntry: directEntry !== undefined,
	};
	if (
		input.specialized ||
		fn.isGenerator ||
		fn.isAsync ||
		fn.isClassConstructor ||
		fn.isDerivedConstructor ||
		fn.capturedCount !== 0 ||
		fn.mappedArguments ||
		reachableInstructions > FAST_ENTRY_SCAN_INSTRUCTION_LIMIT ||
		coreOptimizationPolicy.fastEntryScan(scanFeatures) !== true
	)
		return undefined;
	const fieldLoads = new Map(
		directEntry?.fieldParameters?.loads.map((load) => [load.instructionIp, load.field]),
	);
	const stringComparisons = new Map(
		input.stringComparisons.map((plan) => [plan.instructionIp, plan]),
	);
	const rejected = new Set<number>();
	const candidateConstants = numberConstantRegisters(
		fn.instructions,
		new Set(fn.instructions.flatMap(vmInstructionWriteRegisters)),
	);
	for (const [ip, op] of fn.instructions.entries()) {
		if (
			unreachable.has(ip) ||
			elided.has(ip) ||
			loops.has(ip) ||
			loopSetups.has(ip) ||
			host?.stores.has(ip) ||
			host?.calls.includes(ip)
		)
			continue;
		// Only the region runs its loop, so reaching it any other way restarts.
		if (claimed.has(ip)) {
			rejected.add(ip);
			continue;
		}
		const target = branches.get(ip);
		if (
			fastInstruction(
				target === undefined ? op : { opcode: "JUMP", targetIp: target },
				ip,
				input,
				fieldLoads,
				new Set(),
				exported,
				candidateConstants,
				stringComparisons.get(ip),
				new Set(),
				new Set(),
				undefined,
			) === undefined
		)
			rejected.add(ip);
	}
	// A loop restarts where the fast entry cannot load a binding its region reads.
	for (const loop of loops.values())
		if (
			loop.entryLoads.some(
				(ip) =>
					fastInstruction(
						fn.instructions[ip]!,
						ip,
						input,
						fieldLoads,
						new Set(),
						exported,
						candidateConstants,
						stringComparisons.get(ip),
						new Set(),
						new Set(),
						undefined,
					) === undefined,
			)
		)
			rejected.add(loop.entryIp);
	let graph = fastEntryGraph(fn.instructions, branches, unreachable, rejected, loops);
	input.onProbeReachability?.(graph);
	const cyclicHeaders = cyclicFastEntryHeaders(graph);
	for (const header of cyclicHeaders) rejected.add(header);
	if (cyclicHeaders.size > 0)
		graph = fastEntryGraph(fn.instructions, branches, unreachable, rejected, loops);
	const returning = returningFastEntryInstructions(fn.instructions, graph, rejected);
	if (fn.instructions.length !== 0 && !returning.has(0)) return undefined;
	for (const ip of graph.keys()) if (!returning.has(ip)) rejected.add(ip);
	graph = fastEntryGraph(fn.instructions, branches, unreachable, rejected, loops);
	if (
		graph.size > FAST_ENTRY_GRAPH_INSTRUCTION_LIMIT ||
		coreOptimizationPolicy.fastEntry({
			...scanFeatures,
			graphInstructions: graph.size,
			rejectedInstructions: rejected.size,
			hasCycles: cyclicHeaders.size > 0,
		}) !== true
	)
		return undefined;
	// Every staged write and its terminal host call must survive the same control-flow analysis.
	if (
		host !== undefined &&
		[...host.stores.keys(), ...host.calls].some(
			(ip) => !graph.has(ip) || rejected.has(ip) || elided.has(ip),
		)
	)
		return undefined;
	const fallsThrough =
		fn.instructions.length === 0 ||
		[...graph.values()].some((next) => next.includes(fn.instructions.length));
	if (host !== undefined && fallsThrough) return undefined;
	if (
		!fallsThrough &&
		![...graph.keys()].some(
			(ip) => !rejected.has(ip) && fn.instructions[ip]!.opcode === "RETURN",
		)
	)
		return undefined;
	const accesses = new Map(
		[...graph.keys()].map((ip) => [
			ip,
			loops.get(ip) ?? {
				reads:
					branches.has(ip) || elided.has(ip) || rejected.has(ip)
						? []
						: vmInstructionReadRegisters(fn.instructions[ip]!),
				writes:
					elided.has(ip) || rejected.has(ip)
						? []
						: vmInstructionWriteRegisters(fn.instructions[ip]!),
			},
		]),
	);
	const registers = new Set<number>();
	for (const { reads, writes } of accesses.values())
		for (const register of [...reads, ...writes]) registers.add(register);
	// A host inspects the actual callee even when the ordinary call has a proven target.
	const calleeLoads =
		host === undefined
			? calleeOnlyCaptureLoads(input, graph, accesses, rejected)
			: undefined;
	const result = exported ? undefined : directEntry;
	const targets = new Set<number>();
	const body: Array<readonly [number, string]> = [];
	// Restarts count logical snapshots in the full entry, but speculative stores still cost writes.
	const snapshotCompletion =
		fn.argumentSnapshotCount === 0
			? ""
			: `MAL_PERF_ADD(argument_snapshot_logical_values, ${fn.argumentSnapshotCount}); `;
	// Commit numeric bindings only after every guard succeeds. Replaying a failed guard in
	// the full entry must see the original bindings, including when a getter observes them.
	const commitStores = [...(host?.stores.values() ?? [])].map(
		({ ip, owner, slot }) => `mal_env_slot_store(${owner}, ${slot}, __pending_${ip});`,
	);
	const hostCompletion =
		host === undefined
			? ""
			: [
					...(host.terminalArgument === undefined ? commitStores : []),
					...(host.tail === undefined ? ["__host->numeric_leaf = true;"] : []),
					"__host->handled = true; ",
				].join(" ");
	let loadsProperties = false;
	let loadsCaptures = false;
	// A loop stands for the loads its region performs at entry.
	const instructions = [...graph.keys()]
		.filter((ip) => !elided.has(ip) && !rejected.has(ip))
		.flatMap((ip) => loops.get(ip)?.entryLoads ?? [ip])
		.map((ip) => fn.instructions[ip]!);
	const constants = numberConstantRegisters(instructions, registers);
	const integers = int32ResultRegisters(instructions, fn.parameterCount, registers);
	const cachedNumbers = cachedNumberResultRegisters(
		instructions,
		fn.parameterCount,
		registers,
	);
	const initialized = initializedFastRegisters(graph, accesses, registers);
	const bitwiseParameters = new Set<number>();
	const tryParameters =
		exported &&
		!instructions.some(
			(op) =>
				op.opcode === "LOAD_ARGUMENT_COUNT" ||
				op.opcode === "LOAD_DYNAMIC_ARGUMENT" ||
				op.opcode === "LOAD_ARGUMENT",
		)
			? scalarTryParameters(
					fn,
					graph,
					accesses,
					rejected,
					input.prologue.length === 0 ? registers : undefined,
					bitwiseParameters,
				)
			: undefined;
	const returnedParameter = instructions.find((op) => op.opcode === "RETURN")?.value;
	const returnsParameter =
		exported &&
		!fallsThrough &&
		returnedParameter !== undefined &&
		returnedParameter >= 0 &&
		returnedParameter < fn.parameterCount &&
		instructions.every(
			(op) => op.opcode !== "RETURN" || op.value === returnedParameter,
		) &&
		![...accesses.values()].some((access) => access.writes.includes(returnedParameter));
	const tryAbi: NativeFastTryAbi = {
		parameters: tryParameters,
		omitReceiver:
			exported &&
			input.prologue.length === 0 &&
			!instructions.some((op) => op.opcode === "LOAD_THIS")
				? true
				: undefined,
		omitEnvironment:
			exported &&
			input.prologue.length === 0 &&
			!instructions.some((op) => op.opcode === "LOAD_CAPTURED" || op.opcode === "CALL")
				? true
				: undefined,
		result:
			exported &&
			fn.instructions.every(
				(op, ip) => op.opcode !== "RETURN" || unreachable.has(ip) || graph.has(ip),
			) &&
			[...graph.keys()].every((ip) => {
				const op = fn.instructions[ip]!;
				return (
					rejected.has(ip) ||
					elided.has(ip) ||
					op.opcode !== "RETURN" ||
					instructionInputKind(input.facts?.[ip], op.value) ===
						COMPILER_VALUE_KIND_UNDEFINED
				);
			})
				? UNDEFINED_FAST_RESULT
				: returnsParameter
					? { kind: "parameter", index: returnedParameter }
					: BOXED_FAST_RESULT,
	};
	for (const register of constants.keys())
		if (!initialized.has(register)) constants.delete(register);
	for (const register of integers)
		if (!initialized.has(register)) integers.delete(register);
	for (const register of cachedNumbers)
		if (!initialized.has(register)) cachedNumbers.delete(register);
	// A region writes only the boxed register, which may hold any Number.
	for (const ip of graph.keys())
		for (const register of loops.get(ip)?.writes ?? []) {
			constants.delete(register);
			integers.delete(register);
			cachedNumbers.delete(register);
		}
	// Direct entries receive these Numbers in native registers. Keep that value available
	// while the parameter remains unchanged.
	const scalarParameters =
		result?.argumentRepresentations ?? result?.parameterRepresentations;
	for (const [register, representation] of scalarParameters?.entries() ?? []) {
		if (
			(representation === "number" || representation === "int32") &&
			register < fn.parameterCount &&
			registers.has(register) &&
			![...accesses.values()].some((access) => access.writes.includes(register))
		)
			cachedNumbers.add(register);
	}
	for (const parameter of bitwiseParameters) integers.add(parameter);
	const loopNames: Omit<NativeFastLoopNames, "entryLoad"> = {
		register: (register) => `__fast_r${register}`,
		label: (ip) => {
			if (!graph.has(ip) || rejected.has(ip)) return "__full";
			targets.add(ip);
			return `F${ip}`;
		},
		propertyCache: () => {
			loadsProperties = true;
			return "__fast_ic";
		},
	};
	for (const [ip, op] of fn.instructions.entries()) {
		if (!graph.has(ip)) continue;
		if (rejected.has(ip)) {
			body.push([ip, "goto __full;"]);
			continue;
		}
		if (elided.has(ip) || calleeLoads?.has(ip)) {
			body.push([ip, ""]);
			continue;
		}
		const loop = loops.get(ip);
		if (loop !== undefined) {
			const loads = new Map<number, string>();
			for (const load of loop.entryLoads) {
				const line = fastInstruction(
					fn.instructions[load]!,
					load,
					input,
					fieldLoads,
					targets,
					exported,
					constants,
					stringComparisons.get(load),
					integers,
					cachedNumbers,
					tryParameters,
					tryAbi.result,
				);
				if (line === undefined) return undefined;
				if (fn.instructions[load]!.opcode === "LOAD_CAPTURED") loadsCaptures = true;
				loads.set(load, line);
			}
			const names: NativeFastLoopNames = {
				...loopNames,
				entryLoad: (load) => {
					const line = loads.get(load);
					if (line === undefined) throw new Error("Undeclared fast loop entry load");
					return line;
				},
			};
			body.push([ip, [...loop.render(names), "goto __full;"].join("\n    ")]);
			continue;
		}
		const setup = loopSetups.get(ip);
		if (setup !== undefined) {
			body.push([ip, setup(loopNames)]);
			continue;
		}
		if (host !== undefined) {
			if (op.opcode === "STORE_CAPTURED") {
				const guard =
					constants.has(op.src) || integers.has(op.src) || cachedNumbers.has(op.src)
						? ""
						: `if (!mal_ops_is_number(__fast_r${op.src})) goto __full; `;
				body.push([ip, `${guard}__pending_${ip} = __fast_r${op.src};`]);
				loadsCaptures = true;
				continue;
			}
			if (op.opcode === "LOAD_CAPTURED") {
				const owner = input.capturedStoreOwner?.(op.ownerFunctionIndex, op.index);
				const store = host.cells.get(`${owner}:${op.index}`);
				if (store !== undefined) {
					body.push([ip, `__fast_r${op.dst} = __pending_${store.ip};`]);
					loadsCaptures = true;
					continue;
				}
			}
			if (op.opcode === "CALL" && host.mapping === ip) {
				body.push([ip, ""]);
				continue;
			}
			if (op.opcode === "CALL" && host.preceding !== undefined && host.tail === ip) {
				body.push([ip, `__fast_r${op.dst} = __host_result;`]);
				continue;
			}
			if (op.opcode === "CALL" && (host.tail === ip || host.preceding === ip)) {
				const mapped =
					host.mapping === undefined ? undefined : fn.instructions[host.mapping];
				const called = mapped?.opcode === "CALL" ? mapped : op;
				const args = called.arguments
					.slice(0, called.argumentCount)
					.map((arg) => fastBoxedOperand(input, arg));
				const receiver = fastBoxedOperand(input, called.thisValue);
				const vector = args.length === 0 ? "nullptr" : `(MalValue[]){${args.join(", ")}}`;
				const following = host.preceding === ip ? fn.instructions[host.tail] : undefined;
				const doneArgs =
					following?.opcode === "CALL"
						? following.arguments
								.slice(0, following.argumentCount)
								.map((arg) =>
									arg === op.dst ? "MAL_VALUE_EMPTY" : fastBoxedOperand(input, arg),
								)
						: [];
				const doneVector =
					doneArgs.length === 0 ? "nullptr" : `(MalValue[]){${doneArgs.join(", ")}}`;
				const operands = `__host, vm, __fast_r${called.callee}, ${receiver}, ${vector}, ${args.length}`;
				let invoke = `__host->try_call(${operands})`;
				if (mapped !== undefined) {
					invoke = `__host->sequence->map_then_call_then_done(${operands}, __fast_r${op.callee}, ${fastBoxedOperand(input, op.thisValue)}, __fast_r${host.terminalArgument})`;
				} else if (host.preceding === ip) {
					invoke = `__host->sequence->call_then_done(${operands}, __fast_r${host.terminalArgument}, ${doneVector}, ${doneArgs.length})`;
				}
				// A nested callback can read or update the same captures. Publish
				// the writes before calling it and undo them if the chain declines.
				const published = host.terminalArgument === undefined ? [] : commitStores;
				const undo =
					published.length === 0
						? []
						: [...host.stores.values()].map(
								({ ip, owner, slot }) =>
									`mal_env_slot_store(${owner}, ${slot}, __original_${ip});`,
							);
				const result = host.preceding === ip ? "__host_result" : `__fast_r${op.dst}`;
				body.push([
					ip,
					[
						...published,
						`${result} = ${invoke};`,
						`if (mal_value_is_empty(${result})) { ${[...undo, "goto __full;"].join(" ")} }`,
					].join(" "),
				]);
				continue;
			}
		}
		const target = branches.get(ip);
		const line =
			target === ip + 1
				? ""
				: fastInstruction(
						target === undefined ? op : { opcode: "JUMP", targetIp: target },
						ip,
						input,
						fieldLoads,
						targets,
						exported,
						constants,
						stringComparisons.get(ip),
						integers,
						cachedNumbers,
						tryParameters,
						tryAbi.result,
						host !== undefined,
					);
		if (line === undefined) return undefined;
		if (
			op.opcode === "LOAD_PROPERTY_STATIC" &&
			!fieldLoads.has(ip) &&
			input.instructions[ip]?.kind !== "known-own-data" &&
			fastClassSite(input, ip) === undefined &&
			!(
				input.lengthProperty(op.stringIndex) &&
				instructionInputKind(input.facts?.[ip], op.object) === COMPILER_VALUE_KIND_STRING
			)
		)
			loadsProperties = true;
		if (
			op.opcode === "LOAD_CAPTURED" ||
			(op.opcode === "CALL" && input.calleeTry(ip, `__fast_r${op.callee}`)?.readsCaptures)
		)
			loadsCaptures = true;
		const snapshotWrite =
			ip < fn.argumentSnapshotCount && line.length > 0
				? "MAL_PERF_COUNT(argument_snapshot_destination_writes); "
				: "";
		body.push([
			ip,
			`${op.opcode === "RETURN" ? hostCompletion : ""}${op.opcode === "RETURN" ? snapshotCompletion : ""}${snapshotWrite}${line}`,
		]);
	}
	const lines: Array<string> = [];
	const starts: Array<number> = [];
	const ips: Array<number> = [];
	for (const [ip, line] of body) {
		if (targets.has(ip)) lines.push(`F${ip}:;`);
		starts.push(lines.length);
		ips.push(ip);
		if (line.length > 0) lines.push(`    ${line}`);
	}
	const mappedLineCount = lines.length;
	if (targets.has(fn.instructions.length)) lines.push(`F${fn.instructions.length}:;`);
	lines.push(
		`    ${snapshotCompletion}${fastReturn("MAL_VALUE_UNDEFINED", result, exported, tryAbi.result)}`,
	);

	// Register identifiers share C's namespace with runtime typedefs such as f32 and f64.
	const locals = [...registers].sort((left, right) => left - right);
	const fast = [
		...(host === undefined
			? []
			: [
					"    MalHostCallback *const __host = entry_state;",
					...(host.preceding === undefined ? [] : ["    MalValue __host_result;"]),
					...(host.terminalArgument === undefined
						? []
						: [
								`    if (__host != nullptr) __host->terminal_argument = ${host.terminalArgument + 1};`,
							]),

					host.tail === undefined
						? "    if (__host == nullptr) goto __full;"
						: `    if (__host == nullptr || __host->${host.preceding !== undefined ? "sequence" : "try_call"} == nullptr) goto __full;`,
				]),
		...input.prologue,
		...(locals.length === 0
			? []
			: [`    MalValue ${locals.map((r) => `__fast_r${r}`).join(", ")};`]),
		...(cachedNumbers.size === 0
			? []
			: [
					`    f64 ${[...cachedNumbers]
						.sort((left, right) => left - right)
						.map((r) => `__fast_n${r}`)
						.join(", ")};`,
				]),
		"    if (!mal_vm_leaf_unobserved(vm) || !mal_vm_leaf_stack_available(vm)) goto __full;",
		...(loadsProperties
			? [
					`    MalInlineCache *const __fast_ic = vm->property_cache[${input.functionIndex}].sites;`,
					...(input.cachesReady === true
						? []
						: ["    if (__fast_ic == nullptr) goto __full;"]),
				]
			: []),
		...(loadsCaptures ? input.capturePrologue.map((line) => `    ${line}`) : []),
		...(host === undefined
			? []
			: [...host.stores.values()].flatMap((store) => [
					`    MalValue __pending_${store.ip} = mal_env_slot_load(${store.owner}, ${store.slot});`,
					`    if (!mal_ops_is_number(__pending_${store.ip})) goto __full;`,
					...(host.terminalArgument === undefined
						? []
						: [`    const MalValue __original_${store.ip} = __pending_${store.ip};`]),
				])),
		...(input.loops ?? []).flatMap((loop) =>
			graph.has(loop.entryIp) || [...loop.setup.keys()].some((ip) => graph.has(ip))
				? loop.declarations.map((line) => `    ${line}`)
				: [],
		),
		...locals.flatMap((register) =>
			register < fn.parameterCount
				? [
						`    __fast_r${register} = ${fastParameter(register, directEntry, tryParameters)};`,
						...(cachedNumbers.has(register)
							? [`    __fast_n${register} = p${register};`]
							: []),
					]
				: initialized.has(register)
					? []
					: [`    __fast_r${register} = MAL_VALUE_UNDEFINED;`],
		),
		...[...bitwiseParameters].map(
			(r) => `    if (!mal_leaf_project_i32(&__fast_r${r})) goto __full;`,
		),
		...lines,
	];
	const full = `    return ${input.fullSymbol}(${input.fullArguments.join(", ")});`;
	// C admits the pragma only before the body's first statement.
	const pragma = "#pragma STDC FP_CONTRACT OFF";
	const emit = (output: ReadonlyArray<string>): ReadonlyArray<string> => {
		if (exported) input.onTryAbi?.(tryAbi);
		// The fast body follows its prologue; suffix text is deliberately unmapped.
		const fastStart = exported ? 2 : 2 + (input.dispatch?.length ?? 0);
		const prefix = output.slice(0, fastStart).join("\n");
		const prologue = fast.slice(0, fast.length - lines.length).join("\n");
		const offset =
			(fastStart === 0 ? 0 : prefix.length + 1) +
			(prologue.length === 0 ? 0 : prologue.length + 1);
		input.onSourceMap?.(
			shiftNativeSourceRanges(
				nativeInstructionSourceRanges(
					{
						...fn,
						positions: fn.positions.map((position, ip) =>
							graph.has(ip) ? position : -1,
						),
					},
					lines.slice(0, mappedLineCount),
					starts,
					ips,
				),
				offset,
			),
		);
		return output;
	};
	if (!exported)
		return emit([
			input.signature,
			pragma,
			...(input.dispatch ?? []),
			...fast,
			"__full:",
			...(host !== undefined
				? ["    if (__host != nullptr && __host->probe_only) return MAL_VALUE_EMPTY;"]
				: []),
			full,
			"}",
		]);
	const linkage = input.signature.startsWith("static ") ? "static " : "";
	// Int32 tags exclude negative zero, fractional keys and values needing coercion.
	const entryGuards =
		tryParameters?.flatMap((kind, index) =>
			kind === "i32"
				? [`arg_count > ${index}`, `mal_value_is_int32(args[${index}])`]
				: [],
		) ?? [];
	const arguments_ =
		tryParameters === undefined
			? ["args", "arg_count"]
			: tryParameters.flatMap((kind, index) =>
					kind === "unused"
						? []
						: [
								kind === "i32"
									? `mal_value_to_i32(args[${index}])`
									: `(arg_count > ${index} ? args[${index}] : MAL_VALUE_UNDEFINED)`,
							],
				);
	const call = `${input.trySymbol}(${[
		"vm",
		...(tryAbi.omitReceiver ? [] : ["this_value"]),
		...arguments_,
		...(tryAbi.omitEnvironment ? [] : ["env"]),
		...(tryAbi.result.kind === "boxed" ? ["&__fast_result"] : []),
	].join(", ")})`;
	const resultValue =
		tryAbi.result.kind === "boxed"
			? "__fast_result"
			: tryAbi.result.kind === "undefined"
				? "MAL_VALUE_UNDEFINED"
				: `(arg_count > ${tryAbi.result.index} ? args[${tryAbi.result.index}] : MAL_VALUE_UNDEFINED)`;
	return emit([
		`${linkage}__attribute__((no_stack_protector)) __attribute__((aligned(64))) bool ${input.trySymbol}(${nativeFastTryParameterList(tryAbi)}) {`,
		pragma,
		...fast,
		"__full:",
		"    return false;",
		"}",
		input.signature,
		...(input.dispatch ?? []),
		...(tryAbi.result.kind === "boxed" ? ["    MalValue __fast_result;"] : []),
		`    if (${entryGuards.length === 0 ? "" : `${entryGuards.join(" && ")} && `}${call}) return ${resultValue};`,
		full,
		"}",
	]);
}

/**
 * Capture loads whose value only names the proven target of calls. The fast entry hands
 * such a call its target's scope instead of the callee, so these loads need no code.
 */
function calleeOnlyCaptureLoads(
	input: NativeFastEntryInput,
	graph: ReadonlyMap<number, ReadonlyArray<number>>,
	accesses: ReadonlyMap<number, { readonly reads: ReadonlyArray<number> }>,
	rejected: ReadonlySet<number>,
): ReadonlySet<number> {
	const { fn } = input;
	const readers = new Map<number, Array<number>>();
	for (const [ip, { reads }] of accesses)
		for (const register of reads) {
			const ips = readers.get(register);
			if (ips === undefined) readers.set(register, [ip]);
			else ips.push(ip);
		}
	const namesTarget = (ip: number, register: number): boolean => {
		const op = fn.instructions[ip]!;
		const plan = input.instructions[ip];
		return (
			op.opcode === "CALL" &&
			op.callee === register &&
			op.thisValue !== register &&
			!op.arguments.slice(0, op.argumentCount).includes(register) &&
			plan?.kind === "call" &&
			plan.guardedBuiltinCall === undefined &&
			input.calleeTry(ip, `__fast_r${register}`)?.readsCallee === false
		);
	};
	const loads = new Set<number>();
	for (const ip of graph.keys()) {
		const op = fn.instructions[ip]!;
		if (op.opcode !== "LOAD_CAPTURED" || rejected.has(ip)) continue;
		const ips = readers.get(op.dst);
		if (ips !== undefined && ips.every((reader) => namesTarget(reader, op.dst)))
			loads.add(ip);
	}
	return loads;
}

function fastEntryGraph(
	instructions: ReadonlyArray<BytecodeInstruction>,
	branches: ReadonlyMap<number, number>,
	unreachable: ReadonlySet<number>,
	rejected: ReadonlySet<number>,
	loops: ReadonlyMap<number, NativeFastLoop>,
): ReadonlyMap<number, ReadonlyArray<number>> {
	const graph = new Map<number, ReadonlyArray<number>>();
	const pending = [0];
	while (pending.length > 0) {
		const ip = pending.pop()!;
		const op = instructions[ip];
		if (op === undefined || unreachable.has(ip) || graph.has(ip)) continue;
		const target = branches.get(ip);
		const loop = loops.get(ip);
		const next = rejected.has(ip)
			? []
			: loop !== undefined
				? loop.exitTargets
				: target !== undefined
					? [target]
					: op.opcode === "RETURN"
						? []
						: op.opcode === "JUMP"
							? [op.targetIp]
							: op.opcode === "JUMP_IF"
								? [op.targetIp, ip + 1]
								: [ip + 1];
		graph.set(ip, next);
		pending.push(...next);
	}
	return graph;
}

// Other loops need a poll and frame; a pure prefix may return before one or restart there.
function cyclicFastEntryHeaders(
	graph: ReadonlyMap<number, ReadonlyArray<number>>,
): ReadonlySet<number> {
	const state = new Map<number, number>();
	const headers = new Set<number>();
	const visit = (ip: number): void => {
		const next = graph.get(ip);
		if (next === undefined || state.get(ip) === 2) return;
		if (state.get(ip) === 1) {
			headers.add(ip);
			return;
		}
		state.set(ip, 1);
		for (const target of next) visit(target);
		state.set(ip, 2);
	};
	visit(0);
	return headers;
}

// A path that can only restart belongs to the full entry, not the generated prefix.
function returningFastEntryInstructions(
	instructions: ReadonlyArray<BytecodeInstruction>,
	graph: ReadonlyMap<number, ReadonlyArray<number>>,
	rejected: ReadonlySet<number>,
): ReadonlySet<number> {
	const predecessors = new Map<number, Array<number>>();
	const pending: Array<number> = [];
	for (const [ip, next] of graph) {
		if (
			!rejected.has(ip) &&
			(instructions[ip]?.opcode === "RETURN" || next.includes(instructions.length))
		)
			pending.push(ip);
		for (const target of next) {
			const incoming = predecessors.get(target) ?? [];
			incoming.push(ip);
			predecessors.set(target, incoming);
		}
	}
	const returning = new Set<number>();
	while (pending.length > 0) {
		const ip = pending.pop()!;
		if (returning.has(ip)) continue;
		returning.add(ip);
		pending.push(...(predecessors.get(ip) ?? []));
	}
	return returning;
}

function initializedFastRegisters(
	graph: ReadonlyMap<number, ReadonlyArray<number>>,
	accesses: ReadonlyMap<
		number,
		{
			readonly reads: ReadonlyArray<number>;
			readonly writes: ReadonlyArray<number>;
		}
	>,
	registers: ReadonlySet<number>,
): ReadonlySet<number> {
	const initialized = new Set<number>();
	for (const register of registers) {
		const pending = [0];
		const visited = new Set<number>();
		let safe = true;
		while (pending.length > 0) {
			const ip = pending.pop()!;
			if (visited.has(ip) || !graph.has(ip)) continue;
			visited.add(ip);
			const access = accesses.get(ip)!;
			if (access.reads.includes(register)) {
				safe = false;
				break;
			}
			if (!access.writes.includes(register)) pending.push(...graph.get(ip)!);
		}
		if (safe) initialized.add(register);
	}
	return initialized;
}

function scalarTryParameters(
	fn: BytecodeFunction,
	graph: ReadonlyMap<number, ReadonlyArray<number>>,
	accesses: ReadonlyMap<
		number,
		{ readonly reads: ReadonlyArray<number>; readonly writes: ReadonlyArray<number> }
	>,
	rejected: ReadonlySet<number>,
	registers: ReadonlySet<number> | undefined,
	bitwiseParameters: Set<number>,
): NativeFastTryParameters | undefined {
	if (fn.parameterCount > 4) return undefined;
	const parameters = Array.from(
		{ length: fn.parameterCount },
		(): NativeFastTryParameters[number] => "boxed",
	);
	for (let parameter = 0; parameter < parameters.length; parameter++) {
		if (registers !== undefined && !registers.has(parameter)) {
			parameters[parameter] = "unused";
			continue;
		}
		if ([...accesses.values()].some((access) => access.writes.includes(parameter)))
			continue;
		// A bitwise-only parameter can keep its ToInt32 projection. A primitive
		// projection or a stricter index ABI must be needed on every successful path.
		const uses = [...accesses].filter(([, access]) => access.reads.includes(parameter));
		const bitwise =
			uses.length > 1 &&
			uses.every(([ip]) => {
				const op = fn.instructions[ip]!;
				return (
					producesBitwiseInt32(op) || (op.opcode === "BINARY" && op.operator === ">>>")
				);
			});
		const pending = [0],
			visited = new Set<number>();
		let used = false,
			required = true;
		while (pending.length > 0) {
			const ip = pending.pop()!;
			if (visited.has(ip) || rejected.has(ip)) continue;
			visited.add(ip);
			const op = fn.instructions[ip];
			if (op === undefined || op.opcode === "RETURN") {
				required = false;
				break;
			}
			if (!graph.has(ip)) continue;
			if (
				(bitwise || (op.opcode === "LOAD_PROPERTY" && op.key === parameter)) &&
				accesses.get(ip)?.reads.includes(parameter)
			) {
				used = true;
				continue;
			}
			pending.push(...graph.get(ip)!);
		}
		if (required && used) {
			if (bitwise) bitwiseParameters.add(parameter);
			else parameters[parameter] = "i32";
		}
	}
	return parameters.includes("i32") || parameters.length <= 2 ? parameters : undefined;
}

function boxed(representation: VmRegisterRepresentation, value: string): string {
	switch (representation) {
		case "number":
			return `mal_ops_number_value(${value})`;
		case "int32":
			return `mal_value_from_i32(${value})`;
		case "boolean":
			return `mal_value_new_boolean(${value})`;
		case "boxed":
		case "string":
			return value;
	}
}

function fastParameter(
	index: number,
	directEntry: NativeDirectEntryPlan | undefined,
	tryParameters?: NativeFastTryParameters,
): string {
	if (tryParameters !== undefined) {
		if (tryParameters[index] === "unused")
			throw new Error("Unused fast argument was initialized");
		return tryParameters[index] === "i32"
			? `mal_value_from_i32(__fast_p${index})`
			: `__fast_p${index}`;
	}
	if (directEntry === undefined)
		return `arg_count > ${index} ? args[${index}] : MAL_VALUE_UNDEFINED`;
	const representations =
		directEntry.argumentRepresentations ?? directEntry.parameterRepresentations;
	const representation = representations[index];
	return representation === undefined
		? "MAL_VALUE_UNDEFINED"
		: boxed(representation, `p${index}`);
}

// A result outside the entry's representation restarts so the full entry reports it.
function fastReturn(
	value: string,
	directEntry: NativeDirectEntryPlan | undefined,
	exported: boolean,
	tryResult: NativeFastTryResult = BOXED_FAST_RESULT,
): string {
	if (exported)
		return tryResult.kind === "boxed"
			? `{ *out = ${value}; return true; }`
			: "return true;";
	switch (directEntry?.resultRepresentation) {
		case undefined:
		case "boxed":
			return `return ${value};`;
		case "string":
			return `{ MalValue __r = ${value}; if (!mal_value_is_string(__r)) goto __full; return __r; }`;
		case "boolean":
			return `{ MalValue __r = ${value}; if (!mal_value_is_boolean(__r)) goto __full; return mal_value_to_boolean(__r); }`;
		case "number":
			return `{ MalValue __r = ${value}; if (!mal_ops_is_number(__r)) goto __full; return mal_ops_number_as_f64(__r); }`;
		case "int32":
			return `{ MalValue __r = ${value}; if (!mal_ops_is_number(__r)) goto __full; f64 __d = mal_ops_number_as_f64(__r); if (!(__d >= INT32_MIN && __d <= INT32_MAX) || (f64) (i32) __d != __d) goto __full; return (i32) __d; }`;
	}
}

/** Registers whose every definition stores the same Number, so uses can read the literal. */
function numberConstantRegisters(
	instructions: ReadonlyArray<BytecodeInstruction>,
	registers: ReadonlySet<number>,
): Map<number, number> {
	const constants = new Map<number, number>();
	const varying = new Set<number>();
	for (const op of instructions) {
		if (!("dst" in op) || !registers.has(op.dst)) continue;
		if (
			(op.opcode === "CREATE_NUMBER" || op.opcode === "CREATE_F64") &&
			!varying.has(op.dst) &&
			(!constants.has(op.dst) || Object.is(constants.get(op.dst), op.value))
		) {
			constants.set(op.dst, op.value);
			continue;
		}
		constants.delete(op.dst);
		varying.add(op.dst);
	}
	return constants;
}

function producesBitwiseInt32(op: BytecodeInstruction): boolean {
	return (
		(op.opcode === "BINARY" &&
			(INT32_OPERATORS.has(op.operator) ||
				op.operator === "<<" ||
				op.operator === ">>")) ||
		(op.opcode === "UNARY" && op.operator === "~")
	);
}

/** Registers only int32 operators define, so a branch can test the integer itself. */
function int32ResultRegisters(
	instructions: ReadonlyArray<BytecodeInstruction>,
	parameterCount: number,
	registers: ReadonlySet<number>,
): Set<number> {
	const integers = new Set<number>();
	const varying = new Set<number>();
	for (const op of instructions) {
		if (!("dst" in op) || !registers.has(op.dst)) continue;
		if (producesBitwiseInt32(op) && op.dst >= parameterCount && !varying.has(op.dst)) {
			integers.add(op.dst);
			continue;
		}
		integers.delete(op.dst);
		varying.add(op.dst);
	}
	return integers;
}

/**
 * Successful fast execution establishes these Number facts. Every admitted writer
 * updates the double cache alongside the boxed value.
 */
function cachedNumberResultRegisters(
	instructions: ReadonlyArray<BytecodeInstruction>,
	parameterCount: number,
	registers: ReadonlySet<number>,
): Set<number> {
	const numeric = new Set<number>();
	const varying = new Set<number>();
	for (const op of instructions) {
		if (!("dst" in op) || !registers.has(op.dst)) continue;
		const number =
			op.opcode === "CREATE_NUMBER" ||
			op.opcode === "CREATE_F64" ||
			op.opcode === "LOAD_ARGUMENT_COUNT" ||
			op.opcode === "MATH_UNARY_NUMBER" ||
			op.opcode === "MATH_BINARY_NUMBER" ||
			(op.opcode === "BINARY" &&
				(NUMBER_OPERATORS.has(op.operator) ||
					op.operator === ">>>" ||
					op.operator === "%" ||
					op.operator === "**")) ||
			(op.opcode === "UNARY" &&
				(op.operator === "-" ||
					op.operator === "increment" ||
					op.operator === "decrement"));
		if (number && op.dst >= parameterCount && !varying.has(op.dst)) {
			numeric.add(op.dst);
			continue;
		}
		numeric.delete(op.dst);
		varying.add(op.dst);
	}
	return numeric;
}

interface FastNumbers {
	readonly parameters: NativeFastTryParameters | undefined;
	readonly taggedIntegers: ReadonlySet<number>;
	readonly cachedNumbers: ReadonlySet<number>;
	readonly kind: (register: number) => number;
	readonly isInt32: (register: number) => boolean;
	readonly resultIsInt32: (register: number) => boolean;
	readonly range: (register: number) => CompilerIntegerRange | undefined;
	readonly constants: ReadonlyMap<number, number>;
	readonly literal: (value: number) => string;
	readonly stringComparison: NativeStringComparisonPlan | undefined;
}

function numbers(values: FastNumbers, ...registers: ReadonlyArray<number>): string {
	if (
		registers.some(
			(register) => (values.kind(register) & COMPILER_VALUE_KIND_NUMBER) === 0,
		)
	)
		return "true";
	const checks = registers
		.filter(
			(register) =>
				!values.constants.has(register) &&
				values.kind(register) !== COMPILER_VALUE_KIND_NUMBER,
		)
		.map((register) => `!mal_ops_is_number(__fast_r${register})`);
	return checks.length === 0 ? "false" : checks.join(" || ");
}

function number(values: FastNumbers, register: number): string {
	if (values.taggedIntegers.has(register))
		return `((f64) mal_value_to_i32(__fast_r${register}))`;
	if (values.parameters?.[register] === "i32") return `((f64) __fast_p${register})`;
	const constant = values.constants.get(register);
	return constant === undefined
		? values.cachedNumbers.has(register)
			? `__fast_n${register}`
			: `mal_ops_number_as_f64(__fast_r${register})`
		: values.literal(constant);
}

function equalityScalar(
	values: FastNumbers,
	operand: number,
	boxed: string,
): string | undefined {
	switch (values.kind(operand)) {
		case COMPILER_VALUE_KIND_NUMBER: {
			if (operand >= 0) return number(values, operand);
			const decoded = decodeVmValueOperand(operand);
			return decoded.kind === "number" ? values.literal(decoded.value) : undefined;
		}
		case COMPILER_VALUE_KIND_BOOLEAN:
			return `mal_value_to_boolean(${boxed})`;
		case COMPILER_VALUE_KIND_STRING:
			return `mal_value_to_string(${boxed})`;
		default:
			return undefined;
	}
}

function int32(values: FastNumbers, register: number): string {
	if (values.taggedIntegers.has(register)) return `mal_value_to_i32(__fast_r${register})`;
	if (values.parameters?.[register] === "i32") return `__fast_p${register}`;
	const constant = values.constants.get(register);
	return constant === undefined
		? values.isInt32(register)
			? `((i32) ${number(values, register)})`
			: values.cachedNumbers.has(register)
				? `mal_ops_number_to_i32(${number(values, register)})`
				: `mal_ops_number_value_to_i32(__fast_r${register})`
		: `((i32) ${constant | 0})`;
}

function exactInteger(values: FastNumbers, register: number): string | undefined {
	const constant = values.constants.get(register);
	return values.isInt32(register) ||
		(constant !== undefined &&
			Number.isInteger(constant) &&
			!Object.is(constant, -0) &&
			constant >= -0x8000_0000 &&
			constant <= 0x7fff_ffff)
		? int32(values, register)
		: undefined;
}

function storeNumber(values: FastNumbers, dst: number, expression: string): string {
	const integer = values.resultIsInt32(dst);
	const computed = integer ? `((i32) (${expression}))` : expression;
	const stored = values.cachedNumbers.has(dst)
		? `(__fast_n${dst} = ${computed})`
		: computed;
	return `__fast_r${dst} = ${integer ? `mal_value_from_i32((i32) ${stored})` : `mal_ops_number_value(${stored})`};`;
}

const NUMBER_COMPARISONS: ReadonlySet<string> = new Set(["<", "<=", ">", ">="]);

/**
 * A comparison of a boxed Number whose representation is unknown with an int32 operand.
 * Most such Numbers are int32, so testing that tag first compares integers and leaves
 * the conversion through double to the other branch.
 */
function int32FirstOperand(
	values: FastNumbers,
	left: number,
	right: number,
): { readonly boxed: number; readonly integer: string } | undefined {
	for (const [boxed, other] of [
		[left, right],
		[right, left],
	] as const) {
		if (
			boxed < 0 ||
			values.constants.has(boxed) ||
			values.cachedNumbers.has(boxed) ||
			values.isInt32(boxed) ||
			(values.kind(boxed) & COMPILER_VALUE_KIND_NUMBER) === 0
		)
			continue;
		if (other >= 0) {
			const integer = exactInteger(values, other);
			if (integer !== undefined) return { boxed, integer };
			continue;
		}
		const decoded = decodeVmValueOperand(other);
		if (
			decoded.kind === "number" &&
			Number.isInteger(decoded.value) &&
			!Object.is(decoded.value, -0) &&
			decoded.value >= -0x8000_0000 &&
			decoded.value <= 0x7fff_ffff
		)
			return { boxed, integer: `((i32) ${decoded.value})` };
	}
	return undefined;
}

function int32FirstComparison(
	values: FastNumbers,
	operator: string,
	left: number,
	right: number,
	otherwise: string,
): string {
	const operand = int32FirstOperand(values, left, right);
	if (operand === undefined) return otherwise;
	const integer = `mal_value_to_i32(__fast_r${operand.boxed})`;
	const [a, b] =
		operand.boxed === left ? [integer, operand.integer] : [operand.integer, integer];
	return `(mal_value_is_int32(__fast_r${operand.boxed}) ? (${a} ${operator} ${b}) : (${otherwise}))`;
}

/**
 * The relational comparison of two Strings, which compares code units. It reads both
 * strings without collecting or running JavaScript, so a fast body can finish it.
 */
function lexicalComparison(
	values: FastNumbers,
	operator: string,
	dst: number,
	left: number,
	right: number,
): { readonly strings: string; readonly statement: string } | undefined {
	if (
		!NUMBER_COMPARISONS.has(operator) ||
		values.constants.has(left) ||
		values.constants.has(right) ||
		(values.kind(left) & values.kind(right) & COMPILER_VALUE_KIND_STRING) === 0
	)
		return undefined;
	return {
		strings: `mal_value_is_string(__fast_r${left}) && mal_value_is_string(__fast_r${right})`,
		statement: `__fast_r${dst} = mal_value_new_boolean(mal_string_compare(mal_value_to_string(__fast_r${left}), mal_value_to_string(__fast_r${right})) ${operator} 0);`,
	};
}
const INT32_OPERATORS: ReadonlySet<string> = new Set(["&", "|", "^"]);
const NUMBER_OPERATORS: ReadonlySet<string> = new Set(["+", "-", "*", "/"]);

function fastBinary(
	op: Extract<BytecodeInstruction, { opcode: "BINARY" }>,
	values: FastNumbers,
): string | undefined {
	const { dst, left, right, operator } = op;
	const compared = compilerIntegerRangeComparison(
		operator,
		values.range(left),
		values.range(right),
	);
	if (compared !== undefined)
		return `__fast_r${dst} = ${compared ? "MAL_VALUE_TRUE" : "MAL_VALUE_FALSE"};`;
	if (left === right) {
		const expression = nativeReflexiveEqualityExpression(
			operator,
			`__fast_r${left}`,
			values.kind(left) === COMPILER_VALUE_KIND_NUMBER ? number(values, left) : undefined,
			values.kind(left),
			values.isInt32(left) || values.range(left) !== undefined,
		);
		if (expression !== undefined)
			return `__fast_r${dst} = mal_value_new_boolean(${expression});`;
	}
	if (operator === "===" || operator === "!==") {
		const strings = nativeStringComparisonExpression(
			values.stringComparison,
			left,
			`__fast_r${left}`,
			`__fast_r${right}`,
		);
		const equal =
			strings ??
			int32FirstComparison(
				values,
				"==",
				left,
				right,
				nativeEqualityExpression(
					"strict",
					`__fast_r${left}`,
					`__fast_r${right}`,
					values.kind(left),
					values.kind(right),
					equalityScalar(values, left, `__fast_r${left}`),
					equalityScalar(values, right, `__fast_r${right}`),
					values.isInt32(left) && values.isInt32(right),
					values.range(left),
					values.range(right),
				),
			);
		return `__fast_r${dst} = mal_value_new_boolean(${operator === "!==" ? `!(${equal})` : equal});`;
	}
	if (operator === "==" || operator === "!=") {
		const numberFailure = numbers(values, left, right);
		const not = operator === "!=" ? "!" : "";
		const numeric = `__fast_r${dst} = mal_value_new_boolean(${not}(${number(values, left)} == ${number(values, right)}));`;
		if (numberFailure === "false") return numeric;
		const nullish =
			(values.kind(left) | values.kind(right)) & COMPILER_VALUE_KIND_NULLISH;
		if (numberFailure === "true" && nullish === 0) return undefined;
		const fallback =
			nullish === 0
				? "goto __full;"
				: `if (mal_value_is_nil(__fast_r${left}) || mal_value_is_nil(__fast_r${right})) __fast_r${dst} = mal_value_new_boolean(${not}(mal_value_is_nil(__fast_r${left}) && mal_value_is_nil(__fast_r${right}))); else goto __full;`;
		return numberFailure === "true"
			? fallback
			: `if (!(${numberFailure})) ${numeric} else ${fallback}`;
	}
	const inputs = nativeBinaryNumberInputs(
		operator,
		values.constants.has(left) ? COMPILER_VALUE_KIND_NUMBER : values.kind(left),
		values.constants.has(right) ? COMPILER_VALUE_KIND_NUMBER : values.kind(right),
		`__fast_r${left}`,
		`__fast_r${right}`,
	);
	const lexical = lexicalComparison(values, operator, dst, left, right);
	if (inputs === undefined)
		return lexical === undefined
			? undefined
			: `if (!(${lexical.strings})) goto __full; ${lexical.statement}`;
	const mask = (register: number) => inputs.masks[register === left ? 0 : 1];
	const guard = inputs.guard === "" ? "" : `if (!(${inputs.guard})) goto __full;`;
	const numeric = (register: number) =>
		mask(register) === COMPILER_VALUE_KIND_NUMBER
			? number(values, register)
			: nativePrimitiveNumberExpression(`__fast_r${register}`, mask(register));
	const integer = (register: number) =>
		mask(register) === COMPILER_VALUE_KIND_NUMBER
			? int32(values, register)
			: `mal_ops_number_to_i32(${numeric(register)})`;
	if (values.resultIsInt32(dst)) {
		const expression =
			nativeInt32ArithmeticExpression(
				operator,
				exactInteger(values, left),
				exactInteger(values, right),
			) ??
			(operator === "%"
				? nativeUnsignedRemainderExpression(
						numeric(left),
						numeric(right),
						values.range(left),
						values.range(right),
						numeric(left),
						numeric(right),
						"int32",
					)
				: undefined);
		if (expression !== undefined)
			return `${guard} ${storeNumber(values, dst, expression)}`;
	}
	if (NUMBER_COMPARISONS.has(operator)) {
		const compared = `${guard} __fast_r${dst} = mal_value_new_boolean(${int32FirstComparison(values, operator, left, right, `${numeric(left)} ${operator} ${numeric(right)}`)});`;
		return lexical === undefined
			? compared
			: `if (${lexical.strings}) { ${lexical.statement} } else { ${compared} }`;
	}
	if (INT32_OPERATORS.has(operator))
		return `${guard} __fast_r${dst} = mal_value_from_i32(${integer(left)} ${operator} ${integer(right)});`;
	if (operator === "<<")
		return `${guard} __fast_r${dst} = mal_value_from_i32((i32) ((u32) ${integer(left)} << ((u32) ${integer(right)} & 31u)));`;
	if (operator === ">>")
		return `${guard} __fast_r${dst} = mal_value_from_i32(${integer(left)} >> ((u32) ${integer(right)} & 31u));`;
	if (operator === ">>>")
		return `${guard} ${storeNumber(values, dst, `(f64) ((u32) ${integer(left)} >> ((u32) ${integer(right)} & 31u))`)}`;
	if (
		operator === "+" &&
		inputs.masks.every((kind) => kind === COMPILER_VALUE_KIND_NUMBER)
	) {
		const boxed = (register: number) =>
			register >= 0 &&
			!values.constants.has(register) &&
			!values.cachedNumbers.has(register) &&
			!values.isInt32(register);
		if (boxed(left) && boxed(right)) {
			const cache = values.cachedNumbers.has(dst)
				? ` __fast_n${dst} = mal_ops_number_as_f64(__fast_r${dst});`
				: "";
			return `${guard} __fast_r${dst} = mal_ops_add_numbers(__fast_r${left}, __fast_r${right});${cache}`;
		}
	}
	if (NUMBER_OPERATORS.has(operator))
		return `${guard} ${storeNumber(values, dst, `${numeric(left)} ${operator} ${numeric(right)}`)}`;
	if (operator === "%") {
		const expression =
			nativeUnsignedRemainderExpression(
				numeric(left),
				numeric(right),
				values.range(left),
				values.range(right),
			) ?? `mal_number_remainder(${numeric(left)}, ${numeric(right)})`;
		return `${guard} ${storeNumber(values, dst, expression)}`;
	}
	if (operator === "**")
		return `${guard} ${storeNumber(values, dst, `mal_number_exponentiate(${numeric(left)}, ${numeric(right)})`)}`;
	return undefined;
}

/**
 * ToBoolean of a register without a call, so the entry stays a leaf. Only a BigInt
 * declines; a kind without one needs no guard.
 */
function fastTruthiness(
	values: FastNumbers,
	register: number,
	ip: number,
): { readonly guard: string; readonly truthy: string } {
	const kind = values.kind(register);
	const boxed = `__fast_r${register}`;
	if (compilerValueKindMaskIsSubset(kind, COMPILER_VALUE_KIND_BOOLEAN))
		return { guard: "", truthy: `${boxed} == MAL_VALUE_TRUE` };
	if (
		compilerValueKindMaskIsSubset(
			kind,
			COMPILER_VALUE_KIND_BOOLEAN |
				COMPILER_VALUE_KIND_NULLISH |
				COMPILER_VALUE_KIND_OBJECT,
		)
	)
		return {
			guard: "",
			truthy: `(${boxed} == MAL_VALUE_TRUE || mal_value_is_object(${boxed}))`,
		};
	if ((kind & COMPILER_VALUE_KIND_BIGINT) === 0)
		return { guard: "", truthy: `mal_value_leaf_truthiness(${boxed}) > 0` };
	const truth = `__truth_${ip}`;
	return {
		guard: `const i32 ${truth} = mal_value_leaf_truthiness(${boxed}); if (${truth} < 0) goto __full;`,
		truthy: `${truth} > 0`,
	};
}

function fastUnary(
	op: Extract<BytecodeInstruction, { opcode: "UNARY" }>,
	values: FastNumbers,
	ip: number,
	stagedCaptures: boolean,
): string | undefined {
	const { dst, src, operator } = op;
	const primitive = compilerValueKindMaskIsSubset(
		values.kind(src),
		COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE,
	);
	const numberFailure = primitive ? "false" : numbers(values, src);
	if (operator !== "!" && numberFailure === "true") return undefined;
	const guard = numberFailure === "false" ? "" : `if (${numberFailure}) goto __full;`;
	const converts = primitive && values.kind(src) !== COMPILER_VALUE_KIND_NUMBER;
	const numeric = converts
		? nativePrimitiveNumberExpression(`__fast_r${src}`, values.kind(src))
		: number(values, src);
	if (values.resultIsInt32(dst)) {
		const expression = nativeInt32UnaryExpression(operator, exactInteger(values, src));
		if (expression !== undefined)
			return `${guard} ${storeNumber(values, dst, expression)}`;
	}
	switch (operator) {
		case "!": {
			const constant =
				compilerIntegerRangeTruthiness(values.range(src)) ??
				compilerValueKindTruthiness(values.kind(src));
			if (constant !== undefined)
				return `__fast_r${dst} = ${constant ? "MAL_VALUE_FALSE" : "MAL_VALUE_TRUE"};`;
			if (values.kind(src) === COMPILER_VALUE_KIND_NUMBER)
				return `__fast_r${dst} = mal_value_new_boolean(!mal_number_is_truthy(${number(values, src)}));`;
			const { guard: truthGuard, truthy } = fastTruthiness(values, src, ip);
			return `${truthGuard}${truthGuard === "" ? "" : " "}__fast_r${dst} = (${truthy}) ? MAL_VALUE_FALSE : MAL_VALUE_TRUE;`;
		}
		case "-":
			return `${guard} ${storeNumber(values, dst, `-${numeric}`)}`;
		case "+":
		case "tonumeric":
			return converts
				? `__fast_r${dst} = mal_ops_number_value(${numeric});`
				: `${guard} __fast_r${dst} = __fast_r${src};`;
		case "~":
			return `${guard} __fast_r${dst} = mal_value_from_i32(~${converts ? `mal_ops_number_to_i32(${numeric})` : int32(values, src)});`;
		case "increment":
		case "decrement": {
			if (
				stagedCaptures &&
				!converts &&
				!values.cachedNumbers.has(src) &&
				exactInteger(values, src) === undefined
			) {
				const cache = values.cachedNumbers.has(dst)
					? ` __fast_n${dst} = mal_ops_number_as_f64(__fast_r${dst});`
					: "";
				return `${guard} __fast_r${dst} = mal_ops_add_numbers(__fast_r${src}, mal_value_from_i32(${operator === "increment" ? 1 : -1}));${cache}`;
			}
			return `${guard} ${storeNumber(values, dst, `${numeric} ${operator === "increment" ? "+" : "-"} 1.0`)}`;
		}
		default:
			return undefined;
	}
}

function fastBoxedOperand(input: NativeFastEntryInput, operand: number): string {
	if (operand >= 0) return `__fast_r${operand}`;
	const decoded = decodeVmValueOperand(operand);
	switch (decoded.kind) {
		case "undefined":
			return "MAL_VALUE_UNDEFINED";
		case "null":
			return "MAL_VALUE_NULL";
		case "boolean":
			return decoded.value ? "MAL_VALUE_TRUE" : "MAL_VALUE_FALSE";
		case "number":
			return `mal_ops_number_value(${input.f64Literal(decoded.value)})`;
		case "string":
			return input.stringValue(decoded.index);
		case "register":
			return `__fast_r${decoded.register}`;
	}
}

function fastInstruction(
	op: BytecodeInstruction,
	ip: number,
	input: NativeFastEntryInput,
	fieldLoads: ReadonlyMap<number, number>,
	targets: Set<number>,
	exported: boolean,
	constants: ReadonlyMap<number, number>,
	stringComparison: NativeStringComparisonPlan | undefined,
	integers: ReadonlySet<number>,
	cachedNumbers: ReadonlySet<number>,
	tryParameters: NativeFastTryParameters | undefined,
	tryResult: NativeFastTryResult = BOXED_FAST_RESULT,
	stagedCaptures = false,
): string | undefined {
	const masks = input.facts?.[ip]?.inputKindMasks;
	const values: FastNumbers = {
		parameters: tryParameters,
		taggedIntegers: integers,
		cachedNumbers,
		resultIsInt32: (register) =>
			compilerIntegerRangeIsInt32(
				instructionResultIntegerRange(input.facts?.[ip], register),
			),
		range: (register) =>
			tryParameters?.[register] === "i32" ||
			(register < input.fn.parameterCount && integers.has(register))
				? COMPILER_INT32_RANGE
				: instructionInputIntegerRange(input.facts?.[ip], register),
		isInt32: (register) =>
			integers.has(register) ||
			tryParameters?.[register] === "i32" ||
			instructionInputIsInt32(input.facts?.[ip], register),
		kind(register) {
			if (tryParameters?.[register] === "i32") return COMPILER_VALUE_KIND_NUMBER;
			if (
				constants.has(register) ||
				cachedNumbers.has(register) ||
				integers.has(register)
			)
				return COMPILER_VALUE_KIND_NUMBER;
			if (register < 0) {
				const decoded = decodeVmValueOperand(register);
				switch (decoded.kind) {
					case "undefined":
						return COMPILER_VALUE_KIND_UNDEFINED;
					case "null":
						return COMPILER_VALUE_KIND_NULL;
					case "boolean":
						return COMPILER_VALUE_KIND_BOOLEAN;
					case "number":
						return COMPILER_VALUE_KIND_NUMBER;
					case "string":
						return COMPILER_VALUE_KIND_STRING;
				}
			}
			const kind = instructionInputKind(input.facts?.[ip], register);
			if (kind !== undefined) return kind;
			if (masks !== undefined) {
				if (op.opcode === "UNARY" && op.src === register) return masks[0]!;
				if (op.opcode === "BINARY") {
					if (op.left === register) return masks[0]!;
					if (op.right === register) return masks[1]!;
				}
			}
			return COMPILER_VALUE_KIND_TOP;
		},
		constants,
		literal: input.f64Literal,
		stringComparison,
	};
	const value = (operand: number) => fastBoxedOperand(input, operand);
	const jump = (target: number): string | undefined => {
		if (target < 0 || target > input.fn.instructions.length) return undefined;
		targets.add(target);
		return `goto F${target};`;
	};

	switch (op.opcode) {
		case "MOVE":
			return `__fast_r${op.dst} = __fast_r${op.src};`;
		case "CREATE_NUMBER":
		case "CREATE_F64":
			return storeNumber(values, op.dst, input.f64Literal(op.value));
		case "CREATE_BOOLEAN":
			return `__fast_r${op.dst} = ${op.value ? "MAL_VALUE_TRUE" : "MAL_VALUE_FALSE"};`;
		case "CREATE_STRING":
			return `__fast_r${op.dst} = ${input.stringValue(op.stringIndex)};`;
		case "CREATE_UNDEFINED":
			return `__fast_r${op.dst} = MAL_VALUE_UNDEFINED;`;
		case "CREATE_NULL":
			return `__fast_r${op.dst} = MAL_VALUE_NULL;`;
		case "LOAD_GLOBAL":
			return `__fast_r${op.dst} = vm->globals[${input.globalIndex(op.index)}];`;
		case "LOAD_GLOBAL_PROPERTY":
			return `if (!mal_vm_global_data_property_cached(vm, ${input.stringIndex(op.nameStringIndex)}, &__fast_r${op.dst})) goto __full;`;
		case "LOAD_INTRINSIC":
			return `__fast_r${op.dst} = vm->intrinsics[${emitIntrinsic(op.intrinsic)}];`;
		case "LOAD_CAPTURED":
			// A direct closure's owner stores the empty marker; the first escaping read
			// allocates the function object, which only the full body may do.
			if (input.instructions[ip]?.kind === "closure-materialization") return undefined;
			return `__fast_r${op.dst} = ${input.capturedLoad(op.ownerFunctionIndex, op.index)};`;
		case "LOAD_ARGUMENT":
			return input.directEntry === undefined
				? `__fast_r${op.dst} = arg_count > ${op.index} ? args[${op.index}] : MAL_VALUE_UNDEFINED;`
				: undefined;
		case "LOAD_ARGUMENT_COUNT":
			return input.directEntry === undefined
				? storeNumber(values, op.dst, "arg_count")
				: undefined;
		case "LOAD_DYNAMIC_ARGUMENT": {
			if (input.directEntry !== undefined) return undefined;
			const key =
				op.key < 0
					? decodeVmValueOperand(op.key)
					: { kind: "number", value: constants.get(op.key) };
			if (
				key.kind !== "number" ||
				key.value === undefined ||
				!Number.isInteger(key.value) ||
				key.value < 0 ||
				key.value >= 16
			)
				return undefined;
			return `__fast_r${op.dst} = arg_count > ${key.value} ? args[${key.value}] : MAL_VALUE_UNDEFINED;`;
		}
		case "THROW_IF_TDZ":
			return `if (mal_value_is_empty(__fast_r${op.src})) goto __full;`;
		case "DELETE_PROPERTY": {
			if (!compilerValueKindsHaveEmptyPrimitiveWrappers(values.kind(op.object)))
				return undefined;
			const key = values.kind(op.key);
			if (key === COMPILER_VALUE_KIND_OBJECT) return undefined;
			const boxedKey = value(op.key);
			if ((key & COMPILER_VALUE_KIND_OBJECT) !== 0 && boxedKey === undefined)
				return undefined;
			const guard =
				(key & COMPILER_VALUE_KIND_OBJECT) === 0
					? ""
					: `if (mal_value_is_object(${boxedKey})) goto __full; `;
			return `${guard}__fast_r${op.dst} = MAL_VALUE_TRUE;`;
		}
		case "REQUIRE_COERCIBLE": {
			const kind = values.kind(op.src);
			if ((kind & COMPILER_VALUE_KIND_NULLISH) === 0) return "";
			return compilerValueKindMaskIsSubset(kind, COMPILER_VALUE_KIND_NULLISH)
				? undefined
				: `if (mal_value_is_nil(__fast_r${op.src})) goto __full;`;
		}
		case "LOAD_THIS":
			// A sloppy callee's receiver needs OrdinaryCallBindThis, which can allocate.
			return input.fn.strict ? `__fast_r${op.dst} = this_value;` : undefined;
		case "GUARD_FUNCTION_INDEX":
			return `__fast_r${op.dst} = mal_value_new_boolean(mal_vm_callee_has_index(vm, __fast_r${op.callee}, ${input.functionTargetIndex(op.functionIndex)}));`;
		case "GUARD_BOUND_FUNCTION":
			return `__fast_r${op.dst} = mal_value_new_boolean(mal_vm_guard_bound_function(__fast_r${op.callee}, ${op.boundArgumentCount}));`;
		case "GUARD_SEMANTIC_EPOCH":
			return `__fast_r${op.dst} = mal_value_new_boolean(mal_vm_guard_semantic_epoch(vm, ${GUARDED_SEMANTIC_EPOCH_MASKS[op.family]}));`;
		case "LOAD_BOUND_FUNCTION_SLOT":
			return `__fast_r${op.dst} = mal_vm_load_bound_function_slot(__fast_r${op.callee}, ${op.slot});`;
		case "HAS_PRIVATE":
			return `if (!mal_vm_try_has_private(__fast_r${op.object}, __fast_r${op.key}, false, &__fast_r${op.dst})) goto __full;`;
		case "LOAD_PRIVATE": {
			const site = fastClassSite(input, ip);
			if (site?.kind !== "slot") return undefined;
			const probe = fastClassRead(site, ip, op.object, op.dst);
			return op.cached === undefined
				? probe
				: `if (!mal_value_is_empty(__fast_r${op.cached})) __fast_r${op.dst} = __fast_r${op.cached}; else { ${probe} }`;
		}
		case "LOAD_PROPERTY_STATIC":
		case "LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT": {
			const field = fieldLoads.get(ip);
			if (field !== undefined) {
				const representation =
					input.directEntry!.fieldParameters!.representations[field]!;
				return `__fast_r${op.dst} = ${boxed(representation, `fp${field}`)};`;
			}
			if (input.instructions[ip]?.kind === "known-own-data")
				return `__fast_r${op.dst} = mal_vm_load_known_own_data(__fast_r${op.object}, mal_value_from_string(vm->string_constant_atoms[${input.stringIndex(op.stringIndex)}]), nullptr);`;
			const classSite = fastClassSite(input, ip);
			if (classSite !== undefined) return fastClassRead(classSite, ip, op.object, op.dst);
			if (op.opcode !== "LOAD_PROPERTY_STATIC") return undefined;
			if (
				input.lengthProperty(op.stringIndex) &&
				values.kind(op.object) === COMPILER_VALUE_KIND_STRING
			)
				return `__fast_r${op.dst} = mal_value_from_i32((i32) mal_string_length(mal_value_to_string(__fast_r${op.object})));`;
			if (stagedCaptures && input.lengthProperty(op.stringIndex)) {
				const ic = `__fast_ic[${op.icIndex}]`;
				const params = `vm, __fast_r${op.object}, &${ic}, &__fast_r${op.dst}`;
				return `if (!(${ic}.mode == MAL_IC_MODE_TYPED_ARRAY_LENGTH ? mal_vm_typed_array_length_try_load(${params}, false) : mal_vm_property_leaf_try_load_static(${params}))) goto __full;`;
			}
			const probe = input.lengthProperty(op.stringIndex)
				? "mal_vm_property_try_load_length_static"
				: "mal_vm_property_leaf_try_load_static";
			return `if (!${probe}(vm, __fast_r${op.object}, &__fast_ic[${op.icIndex}], &__fast_r${op.dst})) goto __full;`;
		}
		case "LOAD_PROPERTY": {
			const receiver = values.kind(op.object);
			const objects = (receiver & COMPILER_VALUE_KIND_OBJECT) !== 0;
			const strings = (receiver & COMPILER_VALUE_KIND_STRING) !== 0;
			if (!objects && !strings) return undefined;
			const failure = numbers(values, op.key);
			if (failure === "true") return undefined;
			const guard = failure === "false" ? "" : `${failure} || `;
			// An index past the end reads String.prototype, so only an own code unit answers.
			const character = `${guard}!mal_vm_string_try_get_index(vm, mal_value_to_string(__fast_r${op.object}), ${number(values, op.key)}, &__fast_r${op.dst})`;
			if (!objects)
				return compilerValueKindMaskIsSubset(receiver, COMPILER_VALUE_KIND_STRING)
					? `if (${character}) goto __full;`
					: `if (!mal_value_is_string(__fast_r${op.object}) || ${character}) goto __full;`;
			return fastArrayElement(
				op,
				values,
				guard,
				integers,
				strings
					? `if (!mal_value_is_string(__fast_r${op.object}) || ${character}) goto __full;`
					: "goto __full;",
			);
		}
		case "BINARY": {
			if (op.operator !== "instanceof" && op.operator !== "in")
				return fastBinary(op, values);
			const left = value(op.left);
			const right = value(op.right);
			// A primitive right operand always throws its TypeError.
			if (
				left === undefined ||
				right === undefined ||
				(values.kind(op.right) & COMPILER_VALUE_KIND_OBJECT) === 0
			)
				return undefined;
			return `if (!${op.operator === "in" ? "mal_leaf_in" : "mal_vm_try_default_instanceof"}(vm, ${left}, ${right}, &__fast_r${op.dst})) goto __full;`;
		}
		case "UNARY":
			return fastUnary(op, values, ip, stagedCaptures);
		case "MATH_UNARY_NUMBER":
			return fastMath(op.operation, [op.src], op.dst, values, value);
		case "MATH_BINARY_NUMBER":
			return fastMath(op.operation, [op.left, op.right], op.dst, values, value);
		case "TYPEOF_COMPARE": {
			const expression = nativeTypeofComparisonExpression(
				`__fast_r${op.src}`,
				values.kind(op.src),
				op.expected,
			);
			if (expression === "true" || expression === "false")
				return `__fast_r${op.dst} = ${(expression === "true") !== op.negated ? "MAL_VALUE_TRUE" : "MAL_VALUE_FALSE"};`;
			return `__fast_r${op.dst} = mal_value_new_boolean(${op.negated ? `!(${expression})` : expression});`;
		}
		case "JUMP":
			return op.targetIp === ip + 1 ? "" : jump(op.targetIp);
		case "JUMP_IF": {
			const target = jump(op.targetIp);
			if (target === undefined) return undefined;
			const constant =
				compilerIntegerRangeTruthiness(values.range(op.cond)) ??
				compilerValueKindTruthiness(values.kind(op.cond));
			if (constant !== undefined) return constant ? target : "";
			if (integers.has(op.cond))
				return `if (mal_ops_number_value_to_i32(__fast_r${op.cond}) != 0) ${target}`;
			if (values.kind(op.cond) === COMPILER_VALUE_KIND_NUMBER)
				return `if (mal_number_is_truthy(${number(values, op.cond)})) ${target}`;
			const { guard, truthy } = fastTruthiness(values, op.cond, ip);
			return `${guard}${guard === "" ? "" : " "}if (${truthy}) ${target}`;
		}
		case "RETURN": {
			const returned = value(op.value);
			return returned === undefined
				? undefined
				: fastReturn(
						returned,
						exported ? undefined : input.directEntry,
						exported,
						tryResult,
					);
		}
		case "CALL": {
			const plan = input.instructions[ip];
			const operation =
				plan?.kind === "call" ? plan.guardedBuiltinCall?.operation : undefined;
			const predicate = NUMBER_PREDICATES.get(operation ?? "");
			if (operation !== undefined && predicate !== undefined) {
				const callee = value(op.callee);
				const expression = fastNumberPredicate(
					operation,
					op.arguments.slice(0, op.argumentCount),
					op.dst,
					values,
					value,
				);
				return callee === undefined || expression === undefined
					? undefined
					: `if (!mal_builtin_number_predicate_callee_matches(${predicate}, ${callee})) goto __full; ${expression}`;
			}
			const arity =
				operation === undefined
					? undefined
					: nativeGuardedMathArity(operation, op.argumentCount);
			if (operation !== undefined && arity !== undefined) {
				const callee = value(op.callee);
				const expression = fastMath(
					operation,
					op.arguments.slice(0, op.argumentCount),
					op.dst,
					values,
					value,
				);
				const kind = arity === 1 ? "unary" : "binary";
				return callee === undefined || expression === undefined
					? undefined
					: `if (!mal_builtin_math_${kind}_callee_matches(MAL_MATH_${kind.toUpperCase()}_${operation.slice("Math.".length).toUpperCase()}, ${callee})) goto __full; ${expression}`;
			}
			if (
				plan?.kind === "call" &&
				plan.guardedBuiltinCall?.operation === "String.prototype.charCodeAt"
			) {
				const callee = value(op.callee);
				const receiver = value(op.thisValue);
				const position =
					op.argumentCount === 0 ? "MAL_VALUE_UNDEFINED" : value(op.arguments[0]!);
				return callee === undefined || receiver === undefined || position === undefined
					? undefined
					: `if (!mal_leaf_string_char_code_at(${callee}, ${receiver}, ${position}, &__fast_r${op.dst})) goto __full;`;
			}
			if (plan?.kind === "call" && plan.guardedBuiltinCall?.operation === "Object.is") {
				const callee = value(op.callee);
				const expression = fastSameValue(
					op.arguments.slice(0, op.argumentCount),
					values,
					value,
				);
				return callee === undefined || expression === undefined
					? undefined
					: `if (!mal_builtin_object_is_callee_matches(${callee})) goto __full; __fast_r${op.dst} = mal_value_new_boolean(${expression});`;
			}
			const callee =
				op.callee < 0 ? undefined : input.calleeTry(ip, `__fast_r${op.callee}`);
			const receiver = value(op.thisValue);
			const args = op.arguments.slice(0, op.argumentCount).map(value);
			if (
				callee === undefined ||
				op.callee < 0 ||
				receiver === undefined ||
				args.some((arg) => arg === undefined)
			)
				return undefined;
			const list =
				args.length === 0 ? "nullptr" : `(const MalValue[]){ ${args.join(", ")} }`;
			const guards = callee.guard === undefined ? [] : [`!(${callee.guard})`];
			const arguments_ =
				callee.abi.parameters === undefined
					? [list, String(args.length)]
					: callee.abi.parameters.flatMap((kind, index) => {
							if (kind === "unused") return [];
							const boxed = args[index] ?? "MAL_VALUE_UNDEFINED";
							if (kind === "boxed") return [boxed];
							const register = op.arguments[index];
							const scalar =
								register === undefined || index >= op.argumentCount
									? undefined
									: exactInteger(values, register);
							if (scalar !== undefined) return [scalar];
							guards.push(`!mal_value_is_int32(${boxed})`);
							return [`mal_value_to_i32(${boxed})`];
						});
			const next = input.fn.instructions[ip + 1];
			const forwardsResult =
				exported &&
				tryResult.kind !== "parameter" &&
				tryResult.kind === callee.abi.result.kind &&
				next?.opcode === "RETURN" &&
				next.value === op.dst;
			const call = `${callee.symbol}(${[
				"vm",
				...(callee.abi.omitReceiver ? [] : [receiver]),
				...arguments_,
				...(callee.abi.omitEnvironment ? [] : [callee.environment]),
				...(callee.abi.result.kind === "boxed"
					? [forwardsResult ? "out" : `&__fast_r${op.dst}`]
					: []),
			].join(", ")})`;
			if (forwardsResult) {
				const completion =
					input.fn.argumentSnapshotCount === 0
						? `return ${call};`
						: `if (!${call}) goto __full; MAL_PERF_ADD(argument_snapshot_logical_values, ${input.fn.argumentSnapshotCount}); return true;`;
				return `${guards.length === 0 ? "" : `if (${guards.join(" || ")}) goto __full; `}${completion}`;
			}
			const resultValue =
				callee.abi.result.kind === "undefined"
					? "MAL_VALUE_UNDEFINED"
					: callee.abi.result.kind === "parameter"
						? (args[callee.abi.result.index] ?? "MAL_VALUE_UNDEFINED")
						: undefined;
			return `if (${guards.length === 0 ? "" : `${guards.join(" || ")} || `}!${call}) goto __full;${resultValue === undefined ? "" : ` __fast_r${op.dst} = ${resultValue};`}`;
		}
		case "CALL_KNOWN": {
			if (
				op.construct ||
				op.argumentMode !== undefined ||
				(op.specialized !== undefined && op.specialized !== op.operation)
			)
				return undefined;
			if (OBJECT_BRAND_PREDICATES.has(op.operation)) {
				const argument = op.arguments[0];
				const boxed = argument === undefined ? "MAL_VALUE_UNDEFINED" : value(argument);
				const predicate =
					boxed === undefined
						? undefined
						: nativeObjectBrandPredicateExpression(op.operation, boxed);
				return predicate === undefined
					? undefined
					: `__fast_r${op.dst} = mal_value_new_boolean(${predicate});`;
			}
			if (NUMBER_PREDICATES.has(op.operation))
				return fastNumberPredicate(
					op.operation,
					op.arguments.slice(0, op.argumentCount),
					op.dst,
					values,
					value,
				);
			if (NUMBER_COERCIONS.has(op.operation))
				return fastNumberCoercion(
					op.operation,
					op.arguments.slice(0, op.argumentCount),
					op.dst,
					ip,
					values,
					value,
				);
			if (op.operation !== "Object.is")
				return fastMath(
					op.operation,
					op.arguments.slice(0, op.argumentCount),
					op.dst,
					values,
					value,
				);
			const expression = fastSameValue(op.arguments, values, value);
			return expression === undefined
				? undefined
				: `__fast_r${op.dst} = mal_value_new_boolean(${expression});`;
		}
		default:
			return undefined;
	}
}

function fastNumberPredicate(
	operation: string,
	args: ReadonlyArray<number>,
	dst: number,
	values: FastNumbers,
	value: (operand: number) => string | undefined,
): string | undefined {
	const input = args[0];
	const boxed = input === undefined ? undefined : value(input);
	if (input !== undefined && boxed === undefined) return undefined;
	const kind = input === undefined ? COMPILER_VALUE_KIND_UNDEFINED : values.kind(input);
	const expression = nativeNumberPredicateInputExpression(
		operation,
		boxed,
		kind,
		input !== undefined && kind === COMPILER_VALUE_KIND_NUMBER
			? equalityScalar(values, input, boxed!)
			: undefined,
		input === undefined ? undefined : values.range(input),
	);
	return `__fast_r${dst} = mal_value_new_boolean(${expression});`;
}

/** An Array element read; `otherwise` answers every receiver that is not an Array. */
function fastArrayElement(
	op: Extract<BytecodeInstruction, { opcode: "LOAD_PROPERTY" }>,
	values: FastNumbers,
	guard: string,
	integers: ReadonlySet<number>,
	otherwise: string,
): string {
	const integral = values.isInt32(op.key) || integers.has(op.key);
	const array = `MalArrayObject *const __array = mal_vm_as_array(__fast_r${op.object});`;
	const element = (failure: string): string =>
		otherwise === "goto __full;"
			? `{ ${array} if (__array == nullptr || ${failure}) goto __full; }`
			: `{ ${array} if (__array == nullptr) { ${otherwise} } else if (${failure}) goto __full; }`;
	// A boxed key of unknown representation tests the int32 tag before any double.
	if (
		!integral &&
		op.key >= 0 &&
		!values.constants.has(op.key) &&
		!values.cachedNumbers.has(op.key)
	)
		return element(
			`!mal_vm_array_leaf_get_value_index(__array, __fast_r${op.key}, &__fast_r${op.dst})`,
		);
	const index = integral ? int32(values, op.key) : number(values, op.key);
	const bound =
		integral && (values.range(op.key)?.minimum ?? -1) < 0 ? `${index} < 0 || ` : "";
	const probe = integral
		? `mal_vm_array_leaf_get_proven_index(__array, (u32) ${index}, &__fast_r${op.dst})`
		: `mal_vm_array_leaf_get_index(__array, ${index}, &__fast_r${op.dst})`;
	return element(`${guard}${bound}!${probe}`);
}

const NUMBER_COERCIONS: ReadonlySet<string> = new Set(["isNaN", "isFinite", "Number"]);

/**
 * The global Number tests and `Number(value)` on a value ToNumber converts without
 * calling user code or throwing; any other input restarts.
 */
function fastNumberCoercion(
	operation: string,
	args: ReadonlyArray<number>,
	dst: number,
	ip: number,
	values: FastNumbers,
	value: (operand: number) => string | undefined,
): string | undefined {
	const input = args[0];
	let guard = "";
	let numeric: string;
	if (input === undefined) numeric = operation === "Number" ? "0.0" : '__builtin_nan("")';
	else {
		const boxed = value(input);
		const kind = values.kind(input);
		if (boxed === undefined || (kind & COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE) === 0)
			return undefined;
		if (compilerValueKindMaskIsSubset(kind, COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE))
			numeric =
				kind === COMPILER_VALUE_KIND_NUMBER && input >= 0
					? number(values, input)
					: nativePrimitiveNumberExpression(boxed, kind);
		else {
			numeric = `__number_${ip}`;
			guard = `f64 ${numeric}; if (!mal_leaf_to_number(${boxed}, &${numeric})) goto __full; `;
		}
	}
	switch (operation) {
		case "isNaN":
			return `${guard}__fast_r${dst} = mal_value_new_boolean(isnan(${numeric}));`;
		case "isFinite":
			return `${guard}__fast_r${dst} = mal_value_new_boolean(isfinite(${numeric}));`;
		default:
			return `${guard}${storeNumber(values, dst, numeric)}`;
	}
}

function fastMath(
	operation: string,
	args: ReadonlyArray<number>,
	dst: number,
	values: FastNumbers,
	value: (operand: number) => string | undefined,
): string | undefined {
	const arity = nativeMathNumberArity(operation, args.length);
	if (arity === undefined) return undefined;
	const numbers: Array<string> = [],
		guards: Array<string> = [],
		ranges: Array<CompilerIntegerRange | undefined> = [];
	for (let index = 0; index < arity; index++) {
		const argument = args[index];
		if (argument === undefined) {
			numbers.push("NAN");
			ranges.push(undefined);
			continue;
		}
		const boxed = value(argument);
		if (boxed === undefined) return undefined;
		const kind = values.kind(argument);
		let numeric: string;
		if (compilerValueKindMaskIsSubset(kind, COMPILER_VALUE_KIND_TO_NUMBER_PRIMITIVE))
			numeric =
				kind === COMPILER_VALUE_KIND_NUMBER && argument >= 0
					? number(values, argument)
					: nativePrimitiveNumberExpression(boxed, kind);
		else {
			if ((kind & COMPILER_VALUE_KIND_NUMBER) === 0) return undefined;
			guards.push(`!mal_ops_is_number(${boxed})`);
			numeric = `mal_ops_number_as_f64(${boxed})`;
		}
		numbers.push(numeric);
		ranges.push(values.range(argument));
	}
	const expression = nativeNumericBuiltinExpr(operation, numbers, ranges);
	if (expression === null) return undefined;
	return `${guards.length === 0 ? "" : `if (${guards.join(" || ")}) goto __full; `}${storeNumber(values, dst, expression)}`;
}

function fastSameValue(
	args: ReadonlyArray<number>,
	values: FastNumbers,
	value: (operand: number) => string | undefined,
): string | undefined {
	const [left, right] = args;
	const a = left === undefined ? "MAL_VALUE_UNDEFINED" : value(left);
	const b = right === undefined ? "MAL_VALUE_UNDEFINED" : value(right);
	if (a === undefined || b === undefined) return undefined;
	const constant = nativeStringComparisonExpression(values.stringComparison, left!, a, b);
	if (constant !== undefined) return constant;
	return nativeEqualityExpression(
		"same-value",
		a,
		b,
		left === undefined ? COMPILER_VALUE_KIND_UNDEFINED : values.kind(left),
		right === undefined ? COMPILER_VALUE_KIND_UNDEFINED : values.kind(right),
		left === undefined ? undefined : equalityScalar(values, left, a),
		right === undefined ? undefined : equalityScalar(values, right, b),
		left !== undefined &&
			right !== undefined &&
			values.isInt32(left) &&
			values.isInt32(right),
		left === undefined ? undefined : values.range(left),
		right === undefined ? undefined : values.range(right),
	);
}
