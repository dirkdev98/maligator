import type { CoreAnalysisManager } from "./core-analysis-manager.ts";
import { coreCalleeTargetsAreOpen } from "./core-callee-targets.ts";
import { coreInstanceMethodTargets } from "./core-instance-method-hints.ts";
import type { CoreInstanceMethodHints } from "./core-instance-method-hints.ts";
import { CORE_CONTROL_FLOW_BUNDLE_ANALYSIS } from "./core-ir-control-flow.ts";
import type { CoreControlFlow } from "./core-ir-control-flow.ts";
import type { CoreFunctionId, CoreInstructionId, CoreOpcodeId } from "./core-ir.ts";
import * as Op from "./core-opcode-ids.ts";
import { coreOptimizationPolicy } from "./core-optimization-policy.ts";
import type { CoreProgramFlowState } from "./core-program-flow-analysis.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

/** Values beyond this carry no ranking information and must stay finite. */
const MAXIMUM_FREQUENCY = 2 ** 64;

// Members of a recursive cycle pass their frequency on to each other this many
// times; more rounds compound loop weights around the cycle without bound.
const RECURSION_ROUNDS = 2;

/**
 * Static executions of each block per entry of `fn`, indexed by block id and 0
 * for unreachable blocks. Every ordinary successor of a branch is equally likely,
 * except that a successor from which every path throws is cold. A loop header runs
 * its policy multiplier times per entry of the loop, and the loop's exits together
 * pass on exactly what entered it.
 */
export function coreBlockFrequencies(
	fn: CoreFunctionStore,
	cfg: CoreControlFlow,
): Float64Array {
	// Blocks are numbered by reverse postorder from here on, so an edge to a lower
	// number retreats: a back edge or an edge into an irreducible cycle, neither of
	// which adds flow. A retreating edge out of a loop still takes its share of the
	// loop's exits.
	const blocks = cfg.reversePostorder;
	const count = blocks.length;
	const numberOf = new Int32Array(fn.blockCapacity).fill(-1);
	for (const [index, block] of blocks.entries()) numberOf[block] = index;
	const sources: Array<number> = [];
	const targets: Array<number> = [];
	const outgoingStarts = new Int32Array(count + 1);
	for (const [index, block] of blocks.entries()) {
		outgoingStarts[index] = sources.length;
		for (const edge of cfg.successors[block] ?? []) {
			const target = numberOf[cfg.edges.to(edge)]!;
			if (target === -1) continue;
			sources.push(index);
			targets.push(target);
		}
	}
	outgoingStarts[count] = sources.length;
	// A block from which every path throws is an error path; successors come later in
	// reverse postorder unless they retreat, which leaves the block a loop member.
	const throwing = new Uint8Array(count);
	for (let block = count - 1; block >= 0; block--) {
		const first = outgoingStarts[block]!;
		const end = outgoingStarts[block + 1]!;
		let throws =
			fn.instructionKind(fn.blockTerminator(blocks[block]!)) === "throw" || end > first;
		for (let edge = first; throws && edge < end; edge++) {
			const target = targets[edge]!;
			throws = target > block && throwing[target] === 1;
		}
		throwing[block] = throws ? 1 : 0;
	}
	const throwWeight = coreOptimizationPolicy.callFrequencyThrowWeight();
	const probabilities = new Float64Array(sources.length);
	const incomingCounts = new Int32Array(count + 1);
	for (let block = 0; block < count; block++) {
		const first = outgoingStarts[block]!;
		const end = outgoingStarts[block + 1]!;
		let total = 0;
		for (let edge = first; edge < end; edge++)
			total += throwing[targets[edge]!] === 1 ? throwWeight : 1;
		for (let edge = first; edge < end; edge++) {
			const target = targets[edge]!;
			const weight = throwing[target] === 1 ? throwWeight : 1;
			probabilities[edge] = weight / total;
			if (target > block) incomingCounts[target + 1] = incomingCounts[target + 1]! + 1;
		}
	}
	for (let index = 0; index < count; index++)
		incomingCounts[index + 1] = incomingCounts[index + 1]! + incomingCounts[index]!;
	// Only forward edges carry flow into a block.
	const incoming = new Int32Array(incomingCounts[count]!);
	const filled = incomingCounts.slice(0, count);
	for (const [edge, target] of targets.entries()) {
		if (target > sources[edge]!) {
			incoming[filled[target]!] = edge;
			filled[target] = filled[target]! + 1;
		}
	}

	// Innermost loops first, so each loop sees its inner loops already normalized.
	const loops = [...cfg.loops].sort((left, right) => right.depth - left.depth);
	const multipliers = loops.map((loop) =>
		Math.max(
			1,
			coreOptimizationPolicy.callFrequencyLoopMultiplier({ depth: loop.depth }),
		),
	);
	const headerLoop = new Int32Array(count).fill(-1);
	const containing = new Array<Array<number> | undefined>(count);
	for (const [index, loop] of loops.entries()) {
		headerLoop[numberOf[loop.header]!] = index;
		for (const block of loop.blocks) {
			const number = numberOf[block]!;
			if (number === -1) continue;
			(containing[number] ??= []).push(index);
		}
	}
	const exitScales = new Float64Array(loops.length).fill(1);
	// Leaving the loops around `source` that don't contain `target`, up to `outer`,
	// whose own exits its caller normalizes.
	const leave = (source: number, target: number, outer: number) => {
		let scale = 1;
		for (const index of containing[source] ?? []) {
			if (index === outer || loops[index]!.blocks.has(blocks[target]!)) break;
			scale *= exitScales[index]!;
		}
		return scale;
	};
	const frequencies = new Float64Array(count);
	const current = new Int32Array(count).fill(-1);
	const inflow = (block: number, outer: number) => {
		let total = 0;
		for (let at = incomingCounts[block]!; at < incomingCounts[block + 1]!; at++) {
			const edge = incoming[at]!;
			const source = sources[edge]!;
			if (current[source] !== outer) continue;
			total += frequencies[source]! * probabilities[edge]! * leave(source, block, outer);
		}
		const inner = headerLoop[block]!;
		return inner === -1 || inner === outer ? total : total * multipliers[inner]!;
	};
	for (const [index, loop] of loops.entries()) {
		const members = [...loop.blocks]
			.map((block) => numberOf[block]!)
			.filter((block) => block !== -1)
			.sort((left, right) => left - right);
		const header = numberOf[loop.header]!;
		for (const block of members) {
			frequencies[block] = block === header ? 1 : inflow(block, index);
			current[block] = index;
		}
		let exits = 0;
		for (const source of members) {
			for (
				let edge = outgoingStarts[source]!;
				edge < outgoingStarts[source + 1]!;
				edge++
			) {
				const target = targets[edge]!;
				if (!loop.blocks.has(blocks[target]!))
					exits +=
						frequencies[source]! * probabilities[edge]! * leave(source, target, index);
			}
		}
		exitScales[index] = 1 / (multipliers[index]! * (exits > 0 ? exits : 1));
	}
	const result = new Float64Array(fn.blockCapacity);
	for (let block = 0; block < count; block++) {
		frequencies[block] =
			block === 0
				? headerLoop[0] === -1
					? 1
					: multipliers[headerLoop[0]!]!
				: inflow(block, -1);
		current[block] = -1;
		result[blocks[block]!] = frequencies[block]!;
	}
	return result;
}

interface CoreCallFrequencyEdge {
	readonly caller: CoreFunctionId;
	readonly callee: CoreFunctionId;
	/** Calls of `callee` per entry of `caller`. */
	readonly frequency: number;
}

interface CoreCallFrequencyGraph {
	readonly functions: ReadonlyArray<CoreFunctionId>;
	/** Functions the runtime enters once per run: the program entry and module bodies. */
	readonly entries: ReadonlyArray<CoreFunctionId>;
	readonly edges: ReadonlyArray<CoreCallFrequencyEdge>;
}

/**
 * The live call graph weighted by each site's block frequency. A site whose
 * targets the call-target analysis leaves open takes its instance method hint,
 * so class methods called through `this` or a typed receiver still have callers.
 * A site with several possible targets reaches one of them per execution.
 */
function coreCallFrequencyGraph(
	program: CoreProgram,
	flow: CoreProgramFlowState,
	hints: CoreInstanceMethodHints,
	blockFrequencies: (functionId: CoreFunctionId) => Float64Array,
): CoreCallFrequencyGraph {
	const functions = flow.reachability.liveFunctions;
	const live = new Set(functions);
	const edges: Array<CoreCallFrequencyEdge> = [];
	const entries: Array<CoreFunctionId> = [];
	for (const [functionId, reasons] of flow.reachability.roots) {
		if (live.has(functionId) && !reasons.has("open-world")) entries.push(functionId);
	}
	entries.sort((left, right) => left - right);
	// An iteration step calls its iterator's `next`, which no call-target fact names.
	const iteratorNexts = functions.filter((functionId) => {
		const name = program.function(functionId).metadata.nameStringIndex;
		return (
			program.stringConstants[name] !== undefined &&
			program.stringConstantText(name) === "next"
		);
	});
	for (const caller of functions) {
		const fn = program.function(caller);
		let blocks: Float64Array | undefined;
		const reach = (
			instruction: CoreInstructionId,
			callees: ReadonlyArray<CoreFunctionId>,
		) => {
			blocks ??= blockFrequencies(caller);
			const frequency = blocks[fn.instructionBlock(instruction)] ?? 0;
			for (const callee of callees) {
				if (frequency > 0 && live.has(callee))
					edges.push({ caller, callee, frequency: frequency / callees.length });
			}
		};
		for (const site of flow.targets.outgoing(caller)) {
			if (!fn.isInstructionLive(site.instruction)) continue;
			const open = coreCalleeTargetsAreOpen(site.targets);
			const known = site.targets.functions;
			const reached =
				known.length === 0 && open
					? (coreInstanceMethodTargets(fn, site.callee, site.receiver, hints, true) ?? [])
					: known;
			reach(site.instruction, reached);
			// A callee may call the functions it is handed, often per element, and a callee
			// the graph doesn't see into, such as a builtin, has no site of its own for them:
			// array callbacks, comparators, and the receiver of `fn.call(...)`.
			if (open && reached.length === 0 && site.receiver !== undefined)
				reach(site.instruction, flow.targets.targets(caller, site.receiver).functions);
			for (const argument of site.arguments ?? [])
				reach(site.instruction, flow.targets.targets(caller, argument).functions);
		}
		if (iteratorNexts.length === 0) continue;
		for (const instruction of fn
			.opcodeSites()
			.instructions([Op.iteratorStep as CoreOpcodeId]))
			reach(instruction, iteratorNexts);
	}
	return { functions, entries, edges };
}

/**
 * Tarjan's strongly connected components of `successors` over `0..count-1`,
 * callers before callees, without recursion.
 */
function componentsInCallOrder(
	count: number,
	successors: (node: number) => ReadonlyArray<number>,
): Array<Array<number>> {
	const indexOf = new Int32Array(count).fill(-1);
	const lowLink = new Int32Array(count);
	const onStack = new Uint8Array(count);
	const stack: Array<number> = [];
	const components: Array<Array<number>> = [];
	let next = 0;
	for (let root = 0; root < count; root++) {
		if (indexOf[root] !== -1) continue;
		const work: Array<{ readonly node: number; edge: number }> = [
			{ node: root, edge: 0 },
		];
		indexOf[root] = lowLink[root] = next++;
		stack.push(root);
		onStack[root] = 1;
		while (work.length > 0) {
			const frame = work.at(-1)!;
			const edges = successors(frame.node);
			if (frame.edge < edges.length) {
				const target = edges[frame.edge++]!;
				if (indexOf[target] === -1) {
					indexOf[target] = lowLink[target] = next++;
					stack.push(target);
					onStack[target] = 1;
					work.push({ node: target, edge: 0 });
				} else if (onStack[target] === 1)
					lowLink[frame.node] = Math.min(lowLink[frame.node]!, indexOf[target]!);
				continue;
			}
			work.pop();
			const parent = work.at(-1);
			if (parent !== undefined)
				lowLink[parent.node] = Math.min(lowLink[parent.node]!, lowLink[frame.node]!);
			if (lowLink[frame.node] !== indexOf[frame.node]) continue;
			const component: Array<number> = [];
			let member: number;
			do {
				member = stack.pop()!;
				onStack[member] = 0;
				component.push(member);
			} while (member !== frame.node);
			components.push(component);
		}
	}
	return components.reverse();
}

/**
 * Estimated entries of each function per run of the program, relative to one
 * entry of the program and its module bodies, and of each call site from them.
 * Every live function counts at least one entry, since callers the graph can't
 * see, such as getters, may still call it.
 */
export class CoreCallFrequencies {
	readonly #program: CoreProgram;
	readonly #analyses: CoreAnalysisManager;
	readonly #functions = new Map<CoreFunctionId, number>();
	readonly #blocks = new Map<
		CoreFunctionId,
		{ readonly cfgVersion: number; readonly frequencies: Float64Array }
	>();

	constructor(
		program: CoreProgram,
		analyses: CoreAnalysisManager,
		flow: CoreProgramFlowState,
		hints: CoreInstanceMethodHints,
	) {
		this.#program = program;
		this.#analyses = analyses;
		const graph = coreCallFrequencyGraph(program, flow, hints, (functionId) =>
			this.#blockFrequencies(functionId),
		);
		const count = graph.functions.length;
		const indexOf = new Map(
			graph.functions.map((functionId, index) => [functionId, index]),
		);
		const outgoing = Array.from({ length: count }, () => new Array<number>());
		const incoming = Array.from(
			{ length: count },
			() => new Array<{ readonly from: number; readonly frequency: number }>(),
		);
		for (const edge of graph.edges) {
			const from = indexOf.get(edge.caller)!;
			const to = indexOf.get(edge.callee)!;
			outgoing[from]!.push(to);
			incoming[to]!.push({ from, frequency: edge.frequency });
		}
		const entries = new Uint8Array(count);
		for (const entry of graph.entries) entries[indexOf.get(entry)!] = 1;
		const frequencies = new Float64Array(count);
		const component = new Int32Array(count).fill(-1);
		const position = new Int32Array(count);
		for (const [id, members] of componentsInCallOrder(
			count,
			(node) => outgoing[node]!,
		).entries()) {
			for (const [index, member] of members.entries()) {
				component[member] = id;
				position[member] = index;
			}
			const external = members.map((member) => {
				let total = entries[member]!;
				for (const edge of incoming[member]!) {
					if (component[edge.from] !== id)
						total += frequencies[edge.from]! * edge.frequency;
				}
				return Math.max(1, total);
			});
			let current = external;
			const recursive =
				members.length > 1 ||
				incoming[members[0]!]!.some((edge) => edge.from === members[0]);
			for (let round = 0; recursive && round < RECURSION_ROUNDS; round++) {
				const previous = current;
				current = members.map((member, index) => {
					let total = external[index]!;
					for (const edge of incoming[member]!) {
						if (component[edge.from] !== id || edge.from === member) continue;
						total += previous[position[edge.from]!]! * edge.frequency;
					}
					return total;
				});
			}
			for (const [index, member] of members.entries())
				frequencies[member] = Math.min(MAXIMUM_FREQUENCY, current[index]!);
		}
		for (const [index, functionId] of graph.functions.entries())
			this.#functions.set(functionId, frequencies[index]!);
	}

	#blockFrequencies(functionId: CoreFunctionId): Float64Array {
		const fn = this.#program.function(functionId);
		const cfgVersion = fn.version("cfg");
		const known = this.#blocks.get(functionId);
		if (known?.cfgVersion === cfgVersion) return known.frequencies;
		const frequencies = coreBlockFrequencies(
			fn,
			this.#analyses
				.get(CORE_CONTROL_FLOW_BUNDLE_ANALYSIS, {
					scope: "function",
					function: functionId,
				})
				.ordinary(),
		);
		this.#blocks.set(functionId, { cfgVersion, frequencies });
		return frequencies;
	}

	/** At least 1; a function created after the estimate counts one entry. */
	function(functionId: CoreFunctionId): number {
		return this.#functions.get(functionId) ?? 1;
	}

	/** Estimated executions of `site` in `caller` per run, from its current control flow. */
	site(caller: CoreFunctionId, site: CoreInstructionId): number {
		const block = this.#program.function(caller).instructionBlock(site);
		return this.function(caller) * (this.#blockFrequencies(caller)[block] ?? 0);
	}
}
