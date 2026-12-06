import { createNativeRootProfitabilityContext } from "./lower-native-root-profitability.ts";
import type { NativeRootProfitabilityContext } from "./lower-native-root-profitability.ts";
import { nativeControlFlowEntries } from "./native-control-flow.ts";
import type {
	NativeControlFlowEntryOptions,
	NativeControlFlowPlan,
} from "./native-control-flow.ts";
import type { NativeFunctionPlan } from "./program-image.ts";
import {
	vmExceptionHandlerTargets,
	vmInstructionReadRegisters,
	vmInstructionWriteRegisters,
} from "./runtime-image.ts";
import type { BytecodeFunction, BytecodeInstruction } from "./runtime-image.ts";

export interface NativeBodyFacts {
	readonly projection?: NativeBodyProjection;
	readonly rootProfitability: NativeRootProfitabilityContext;
	readonly reads: ReadonlyArray<ReadonlyArray<number>>;
	readonly writes: ReadonlyArray<ReadonlyArray<number>>;
	readonly membershipIps: ReadonlyArray<number>;
	readonly staticPropertyLoadIps: ReadonlyArray<number>;
	// Candidate sites refer to the original body, even when reachability is projected.
	readonly callIps: ReadonlyArray<number>;
	readonly arrayAllocationIps: ReadonlyArray<number>;
	readonly propertyDefinitionIps: ReadonlyArray<number>;
	readonly hasStringLiteral: boolean;
	readonly branchSources: ReadonlyMap<number, ReadonlyArray<number>>;
	readonly handlerEntries: ReadonlySet<number>;
	readonly externalEntries: ReadonlySet<number>;
	readonly jumpTargets: ReadonlySet<number>;
	readonly handlerTargets: ReturnType<typeof vmExceptionHandlerTargets>;
}

export interface NativeBodyProjection {
	readonly branches: ReadonlyMap<number, number>;
	readonly unreachable: ReadonlySet<number>;
	readonly entries: ReadonlySet<number>;
}

export function projectNativeBodyFacts(
	native: NativeFunctionPlan,
	body: NativeBodyFacts,
	controlFlow: NativeControlFlowPlan | undefined,
	options: NativeControlFlowEntryOptions,
): NativeBodyFacts {
	if (controlFlow === undefined) return body;
	const count = native.body.instructions.length;
	const unreachable = new Set(controlFlow.unreachableIps);
	const branches = new Map(
		controlFlow.branches.map(({ instructionIp, targetIp }) => [instructionIp, targetIp]),
	);
	const entries = new Set(
		[...nativeControlFlowEntries(native, body, options).roots].filter(
			(ip) => ip >= 0 && ip < count && !unreachable.has(ip),
		),
	);
	const external = new Set([...entries].filter((ip) => ip !== 0));
	const jumpTargets = new Set(external);
	const branchSources = new Map<number, Array<number>>();
	for (const [ip, op] of native.body.instructions.entries()) {
		if (unreachable.has(ip)) continue;
		const fixed = branches.get(ip);
		const target =
			fixed === ip + 1
				? undefined
				: (fixed ??
					(op.opcode === "JUMP" || op.opcode === "JUMP_IF" ? op.targetIp : undefined));
		if (target === undefined) continue;
		jumpTargets.add(target);
		const sources = branchSources.get(target) ?? [];
		sources.push(ip);
		branchSources.set(target, sources);
	}
	return {
		...body,
		projection: { branches, unreachable, entries },
		reads: body.reads.map((reads, ip) =>
			unreachable.has(ip) || branches.has(ip) ? [] : reads,
		),
		writes: body.writes.map((writes, ip) => (unreachable.has(ip) ? [] : writes)),
		staticPropertyLoadIps: body.staticPropertyLoadIps.filter(
			(ip) => !unreachable.has(ip),
		),
		externalEntries: external,
		jumpTargets,
		branchSources,
	};
}

// Helper and handler labels can supply independent state despite a single ordinary predecessor.
export function nativeBodyLinearFlow(fn: BytecodeFunction, body: NativeBodyFacts) {
	const count = fn.instructions.length;
	const successors = new Int32Array(count).fill(-1);
	const predecessors = new Int32Array(count).fill(-1);
	const unreachable = body.projection?.unreachable;
	const add = (from: number, to: number) => {
		if (to < 0 || to >= count || unreachable?.has(to)) return;
		const prior = successors[from]!;
		successors[from] = prior === -1 || prior === to ? to : -2;
		const incoming = predecessors[to]!;
		predecessors[to] = incoming === -1 || incoming === from ? from : -2;
	};
	for (const [ip, op] of fn.instructions.entries()) {
		if (unreachable?.has(ip)) continue;
		const fixed = body.projection?.branches.get(ip);
		if (fixed !== undefined) add(ip, fixed);
		else {
			if (op.opcode === "JUMP" || op.opcode === "JUMP_IF") add(ip, op.targetIp);
			if (
				![
					"JUMP",
					"RETURN",
					"THROW",
					"LOAD_UNDECLARED",
					"YIELD",
					"AWAIT",
					"TERMINAL_YIELD",
				].includes(op.opcode)
			)
				add(ip, ip + 1);
		}
	}
	return {
		next(ip: number): number | undefined {
			const target = successors[ip]!;
			return target >= 0 &&
				!body.externalEntries.has(target) &&
				predecessors[target] === ip
				? target
				: undefined;
		},
		previous(ip: number): number | undefined {
			const source = predecessors[ip]!;
			return source >= 0 && !body.externalEntries.has(ip) && successors[source] === ip
				? source
				: undefined;
		},
	};
}

// One immutable body analysis is shared within a planning or validation invocation.
export function analyzeNativeBodyFacts(fn: BytecodeFunction): NativeBodyFacts {
	const reads = fn.instructions.map(vmInstructionReadRegisters);
	const writes = fn.instructions.map(vmInstructionWriteRegisters);
	const handlerEntries = new Set(fn.handlers.map((handler) => handler.handlerIp));
	const externalEntries = new Set(handlerEntries);
	const jumpTargets = new Set(handlerEntries);
	const branchSources = new Map<number, Array<number>>();
	const membershipIps: Array<number> = [];
	const staticPropertyLoadIps: Array<number> = [];
	const callIps: Array<number> = [];
	const arrayAllocationIps: Array<number> = [];
	const propertyDefinitionIps: Array<number> = [];
	let hasStringLiteral = false;
	for (const [ip, op] of fn.instructions.entries()) {
		switch (op.opcode) {
			case "BINARY":
				if (op.operator === "in") membershipIps.push(ip);
				break;
			case "LOAD_PROPERTY_STATIC":
				staticPropertyLoadIps.push(ip);
				break;
			case "CALL":
			case "CALL_KNOWN":
				callIps.push(ip);
				break;
			case "CREATE_ARRAY":
				arrayAllocationIps.push(ip);
				break;
			case "DEFINE_PROPERTY":
				propertyDefinitionIps.push(ip);
				break;
			case "CREATE_STRING":
				hasStringLiteral = true;
				break;
		}
		if (op.opcode === "JUMP" || op.opcode === "JUMP_IF") {
			jumpTargets.add(op.targetIp);
			const sources = branchSources.get(op.targetIp) ?? [];
			sources.push(ip);
			branchSources.set(op.targetIp, sources);
		}
		if (["GENERATOR_START", "YIELD", "AWAIT"].includes(op.opcode)) {
			jumpTargets.add(ip + 1);
			externalEntries.add(ip + 1);
		}
	}
	return {
		rootProfitability: createNativeRootProfitabilityContext(fn),
		reads,
		writes,
		membershipIps,
		staticPropertyLoadIps,
		callIps,
		arrayAllocationIps,
		propertyDefinitionIps,
		hasStringLiteral,
		branchSources,
		handlerEntries,
		externalEntries,
		jumpTargets,
		handlerTargets:
			fn.handlers.length === 0
				? []
				: vmExceptionHandlerTargets(fn.instructions.length, fn.handlers),
	};
}

export function bytecodePredecessors(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	ip: number,
): Array<number> {
	const previous = fn.instructions[ip - 1];
	return [
		...(body.branchSources.get(ip) ?? []),
		...(previous !== undefined &&
		previous.opcode !== "JUMP" &&
		previous.opcode !== "RETURN" &&
		previous.opcode !== "THROW"
			? [ip - 1]
			: []),
	];
}

/**
 * Whether every path from an entry to `target` runs `dominator` first. Handler targets
 * count as entries, since their throwing edges are not branch sources.
 */
export function bytecodeDominates(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	dominator: number,
	target: number,
): boolean {
	const visited = new Set<number>([dominator]);
	const pending = [target];
	while (pending.length > 0) {
		const ip = pending.pop()!;
		if (visited.has(ip)) continue;
		visited.add(ip);
		if (ip === 0 || body.externalEntries.has(ip) || body.handlerTargets[ip] !== undefined)
			return false;
		pending.push(...bytecodePredecessors(fn, body, ip));
	}
	return true;
}

const singleWriterCache = new WeakMap<NativeBodyFacts, ReadonlyMap<number, number>>();

/** Each register written by exactly one instruction, with that instruction. */
export function singleWriters(body: NativeBodyFacts): ReadonlyMap<number, number> {
	const cached = singleWriterCache.get(body);
	if (cached !== undefined) return cached;
	const writers = new Map<number, number>();
	const repeated = new Set<number>();
	for (const [ip, written] of body.writes.entries())
		for (const register of written) {
			if (writers.has(register)) repeated.add(register);
			writers.set(register, ip);
		}
	for (const register of repeated) writers.delete(register);
	singleWriterCache.set(body, writers);
	return writers;
}

const entryChainCache = new WeakMap<NativeBodyFacts, ReadonlySet<number>>();

/**
 * The instructions every execution runs first, in order: from the only entry, each has
 * a single predecessor, no handler, and no branch until the chain ends.
 */
export function functionEntryChain(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
): ReadonlySet<number> {
	const cached = entryChainCache.get(body);
	if (cached !== undefined) return cached;
	const chain = new Set<number>();
	// A handler can only run after a protected instruction. Other external entries
	// may supply independent state, including projected helper continuations.
	if (
		[...body.externalEntries].every(
			(ip) => ip === 0 || (body.projection === undefined && body.handlerEntries.has(ip)),
		)
	)
		for (let ip = 0; ip < fn.instructions.length && !chain.has(ip);) {
			if (
				body.handlerTargets[ip] !== undefined ||
				body.handlerEntries.has(ip) ||
				bytecodePredecessors(fn, body, ip).length !== (ip === 0 ? 0 : 1)
			)
				break;
			chain.add(ip);
			const op = fn.instructions[ip]!;
			if (op.opcode === "JUMP") ip = op.targetIp;
			else if (op.opcode === "JUMP_IF" || op.opcode === "RETURN" || op.opcode === "THROW")
				break;
			else ip++;
		}
	entryChainCache.set(body, chain);
	return chain;
}

// Handler state copies open each protected block, so treating them as throwing would
// keep the state of every enclosing handler live across a loop region's exits.
const NON_THROWING_OPCODES: ReadonlySet<BytecodeInstruction["opcode"]> = new Set([
	"MOVE",
	"CREATE_NUMBER",
	"CREATE_F64",
	"CREATE_BOOLEAN",
]);

/** The reverse of the edges `registerLiveAt` follows, with each register's readers. */
interface RegisterFlow {
	readonly readers: ReadonlyMap<number, ReadonlyArray<number>>;
	/** Jump and fallthrough predecessors, whose edge a write of the register cuts. */
	readonly flowStart: Int32Array;
	readonly flow: Int32Array;
	/** Throwing instructions a handler protects, whose edge a write does not cut. */
	readonly throwStart: Int32Array;
	readonly throws: Int32Array;
	/** Per-search visit stamps, so a search costs what it visits rather than the body size. */
	readonly forwardSeen: Int32Array;
	readonly backwardSeen: Int32Array;
	stamp: number;
}

const registerFlowCache = new WeakMap<
	NativeBodyFacts,
	WeakMap<ReadonlyArray<BytecodeInstruction>, RegisterFlow>
>();

function registerFlow(fn: BytecodeFunction, body: NativeBodyFacts): RegisterFlow {
	let byInstructions = registerFlowCache.get(body);
	if (byInstructions === undefined) {
		byInstructions = new WeakMap();
		registerFlowCache.set(body, byInstructions);
	}
	const cached = byInstructions.get(fn.instructions);
	if (cached !== undefined) return cached;
	const count = fn.instructions.length;
	const readers = new Map<number, Array<number>>();
	for (let ip = 0; ip < count; ip++)
		for (const register of body.reads[ip]!) {
			const list = readers.get(register);
			if (list === undefined) readers.set(register, [ip]);
			else if (list.at(-1) !== ip) list.push(ip);
		}
	const flowEdges: Array<number> = [];
	const throwEdges: Array<number> = [];
	for (let ip = 0; ip < count; ip++) {
		const instruction = fn.instructions[ip]!;
		const handler = body.handlerTargets[ip];
		if (handler !== undefined && !NON_THROWING_OPCODES.has(instruction.opcode))
			throwEdges.push(ip, handler);
		if (instruction.opcode === "JUMP" || instruction.opcode === "JUMP_IF")
			flowEdges.push(ip, instruction.targetIp);
		if (
			instruction.opcode !== "JUMP" &&
			instruction.opcode !== "RETURN" &&
			instruction.opcode !== "THROW"
		)
			flowEdges.push(ip, ip + 1);
	}
	const reverse = (edges: ReadonlyArray<number>) => {
		const start = new Int32Array(count + 1);
		const inside = (edge: number) => edges[edge + 1]! >= 0 && edges[edge + 1]! < count;
		for (let edge = 0; edge < edges.length; edge += 2)
			if (inside(edge)) start[edges[edge + 1]! + 1]!++;
		for (let ip = 0; ip < count; ip++) start[ip + 1]! += start[ip]!;
		const sources = new Int32Array(start[count]!);
		const fill = start.slice(0, count);
		for (let edge = 0; edge < edges.length; edge += 2)
			if (inside(edge)) sources[fill[edges[edge + 1]!]!++] = edges[edge]!;
		return { start, sources };
	};
	const flow = reverse(flowEdges);
	const throws = reverse(throwEdges);
	const result: RegisterFlow = {
		readers,
		flowStart: flow.start,
		flow: flow.sources,
		throwStart: throws.start,
		throws: throws.sources,
		forwardSeen: new Int32Array(count),
		backwardSeen: new Int32Array(count),
		stamp: 0,
	};
	byInstructions.set(fn.instructions, result);
	return result;
}

/**
 * Whether some path from `entryIp` reads `register` before writing it. The search runs
 * forward from the entry and backward from the register's readers in alternation and
 * stops when either side settles the answer: a forward search is quick to find a read,
 * while a value read only right after its writes, as most temporaries are, leaves the
 * backward search almost nothing to visit.
 */
export function registerLiveAt(
	fn: BytecodeFunction,
	body: NativeBodyFacts,
	entryIp: number,
	register: number,
): boolean {
	const count = fn.instructions.length;
	if (entryIp >= count) return false;
	const flow = registerFlow(fn, body);
	const readers = flow.readers.get(register);
	if (readers === undefined) return false;
	if (flow.stamp === 0x7fffffff) {
		flow.forwardSeen.fill(0);
		flow.backwardSeen.fill(0);
		flow.stamp = 0;
	}
	const stamp = ++flow.stamp;
	const { forwardSeen, backwardSeen } = flow;
	const forward = [entryIp];
	const backward = [...readers];
	for (;;) {
		const ip = forward.pop();
		if (ip === undefined) return false;
		if (ip < count && forwardSeen[ip] !== stamp) {
			forwardSeen[ip] = stamp;
			if (body.reads[ip]!.includes(register)) return true;
			// A throwing instruction may not have written its outputs before the handler runs.
			const instruction = fn.instructions[ip]!;
			const handler = body.handlerTargets[ip];
			if (handler !== undefined && !NON_THROWING_OPCODES.has(instruction.opcode))
				forward.push(handler);
			if (!body.writes[ip]!.includes(register)) {
				if (instruction.opcode === "JUMP") forward.push(instruction.targetIp);
				else {
					if (instruction.opcode === "JUMP_IF") forward.push(instruction.targetIp);
					if (instruction.opcode !== "RETURN" && instruction.opcode !== "THROW")
						forward.push(ip + 1);
				}
			}
		}
		const reader = backward.pop();
		if (reader === undefined) return false;
		if (backwardSeen[reader] !== stamp) {
			backwardSeen[reader] = stamp;
			if (reader === entryIp) return true;
			for (
				let edge = flow.flowStart[reader]!;
				edge < flow.flowStart[reader + 1]!;
				edge++
			) {
				const source = flow.flow[edge]!;
				if (!body.writes[source]!.includes(register)) backward.push(source);
			}
			for (
				let edge = flow.throwStart[reader]!;
				edge < flow.throwStart[reader + 1]!;
				edge++
			)
				backward.push(flow.throws[edge]!);
		}
	}
}
