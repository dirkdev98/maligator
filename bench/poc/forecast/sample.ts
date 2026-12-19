import { distribution, stronglyConnected } from "../fixtures/legacy-graph/graph.ts";
import type { LegacyGraph } from "../fixtures/legacy-graph/graph.ts";

/**
 * Deterministic samples of the frozen legacy graph for the section 6 forecast.
 *
 * Sampling is two-level and stratified, at rate `q = sqrt(fraction)` per level:
 *
 * 1. Modules, ordered by function count, are drawn systematically: every `1/q`-th
 *    module from a seeded start. Ordering by size makes this a stratified draw, so the
 *    sampled modules span the size distribution instead of clustering in the small
 *    majority.
 * 2. Inside each sampled module, functions ordered by instruction count are drawn the
 *    same way at rate `q`, keeping at least one, so a module's size distribution and
 *    its share of the large functions survive.
 *
 * The product is `fraction` of the functions in expectation, in `q` of the modules,
 * each `q` of its original size. Sampling whole modules would leave a 1% sample with
 * four or five modules; sampling functions alone would scatter them over almost as
 * many modules as functions. Two levels keep the module-size shape at every scale,
 * scaled by `q`, which is what the driver schedules: one compile job per module.
 *
 * Edges between two sampled functions are kept. Every other out-edge of a sampled
 * function is rewired to a sampled proxy, so each function keeps its fan-out and site
 * counts and the call graph keeps its shape:
 *
 * - An edge inside a cyclic component goes to another sampled member of the same
 *   component, first closing a ring through the members so the cycle survives at a
 *   smaller size. With a single sampled member it is flattened into an ordinary edge.
 * - Any other edge goes to a sampled function whose component precedes the caller's
 *   in callee-first order, so rewiring never creates a cycle. Candidates in the
 *   original callee's module win, then those preserving the edge's intra- or
 *   cross-module class; among them the one furthest below its original fan-in wins,
 *   so fan-in follows the full graph's distribution instead of collapsing by `q`.
 *
 * At fraction 1 every module, function and edge is selected and nothing is rewired.
 */

export interface GraphSample {
	readonly fraction: number;
	readonly seed: number;
	readonly rate: number;
	/** Original function indices, ascending. */
	readonly functions: ReadonlyArray<number>;
	/** Original module indices, ascending; every one holds at least one sampled function. */
	readonly modules: ReadonlyArray<number>;
	/** Call edges between sampled functions, in original function indices. */
	readonly edges: {
		readonly from: ReadonlyArray<number>;
		readonly to: ReadonlyArray<number>;
		readonly sites: ReadonlyArray<number>;
	};
	readonly rewiring: {
		readonly kept: number;
		readonly rewired: number;
		/** Rewired edges that land in the original callee's module. */
		readonly sameModulePair: number;
		readonly ringEdges: number;
		/** Cycle edges of a component with one sampled member, rewired as ordinary edges. */
		readonly flattenedCycleEdges: number;
		/** Edges with no eligible proxy; counted, never silently lost. */
		readonly dropped: number;
		readonly droppedSites: number;
		/** Cyclic components whose sampled members (two or more) did not stay strongly connected. */
		readonly splitComponents: number;
	};
}

/** A seeded generator, so a sample is reproducible from its fraction and seed. */
export function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
	};
}

/** Positions a systematic draw takes from `count` ordered items at `rate`, at least `minimum`. */
function systematic(
	count: number,
	rate: number,
	random: () => number,
	minimum: number,
): Array<number> {
	if (rate >= 1) return Array.from({ length: count }, (_, index) => index);
	const take = Math.min(count, Math.max(minimum, Math.floor(count * rate + random())));
	if (take === 0) return [];
	const interval = count / take;
	const start = random() * interval;
	return Array.from({ length: take }, (_, index) => Math.floor(start + index * interval));
}

export function drawSample(
	graph: LegacyGraph,
	fraction: number,
	seed: number,
): GraphSample {
	if (!(fraction > 0 && fraction <= 1))
		throw new Error(`fraction ${fraction} is not in (0, 1]`);
	const { functions, edges } = graph;
	const count = functions.name.length;
	const rate = Math.sqrt(fraction);
	const random = seededRandom(seed);

	const byModule: Array<Array<number>> = graph.modules.map(() => []);
	for (let index = 0; index < count; index++)
		byModule[functions.module[index]!]!.push(index);
	// Ties break by a seeded key, so equal-sized modules are not always taken in file order.
	const tieKey = graph.modules.map(() => random());
	const moduleOrder = graph.modules
		.map((_, module) => module)
		.filter((module) => byModule[module]!.length > 0)
		.sort(
			(left, right) =>
				byModule[right]!.length - byModule[left]!.length ||
				tieKey[left]! - tieKey[right]!,
		);
	const chosenModules = systematic(moduleOrder.length, rate, random, 1).map(
		(position) => moduleOrder[position]!,
	);

	const chosen: Array<number> = [];
	for (const module of chosenModules) {
		const members = [...byModule[module]!].sort(
			(left, right) =>
				functions.instructions[right]! - functions.instructions[left]! ||
				functions.blocks[right]! - functions.blocks[left]! ||
				left - right,
		);
		for (const position of systematic(members.length, rate, random, 1))
			chosen.push(members[position]!);
	}
	chosen.sort((left, right) => left - right);
	const modules = [...new Set(chosen.map((index) => functions.module[index]!))].sort(
		(left, right) => left - right,
	);
	return { fraction, seed, rate, functions: chosen, modules, ...rewire(graph, chosen) };
}

function rewire(graph: LegacyGraph, chosen: ReadonlyArray<number>) {
	const { functions, edges } = graph;
	const count = functions.name.length;
	const sampled = new Uint8Array(count);
	for (const index of chosen) sampled[index] = 1;
	const { component } = stronglyConnected(count, edges.from, edges.to);
	const fanIn = new Int32Array(count);
	for (let edge = 0; edge < edges.to.length; edge++) fanIn[edges.to[edge]!]!++;

	const componentSize = new Map<number, number>();
	for (let index = 0; index < count; index++)
		componentSize.set(component[index]!, (componentSize.get(component[index]!) ?? 0) + 1);
	const cyclicMembers = new Map<number, Array<number>>();
	for (const index of chosen) {
		const id = component[index]!;
		if (componentSize.get(id)! < 2) continue;
		const members = cyclicMembers.get(id) ?? [];
		members.push(index);
		cyclicMembers.set(id, members);
	}
	const ringNext = new Map<number, number>();
	for (const members of cyclicMembers.values()) {
		if (members.length < 2) continue;
		members.forEach((member, position) =>
			ringNext.set(member, members[(position + 1) % members.length]!),
		);
	}

	const demand = new Int32Array(count);
	for (const index of chosen) demand[index] = fanIn[index]!;
	const targets = new Map<number, Set<number>>(chosen.map((index) => [index, new Set()]));
	const from: Array<number> = [];
	const to: Array<number> = [];
	const sites: Array<number> = [];
	const add = (caller: number, callee: number, siteCount: number) => {
		from.push(caller);
		to.push(callee);
		sites.push(siteCount);
		targets.get(caller)!.add(callee);
		demand[callee]!--;
	};

	const pending: Array<number> = [];
	for (let edge = 0; edge < edges.from.length; edge++) {
		const caller = edges.from[edge]!;
		if (sampled[caller] !== 1) continue;
		if (sampled[edges.to[edge]!] === 1) add(caller, edges.to[edge]!, edges.sites[edge]!);
		else pending.push(edge);
	}
	const kept = from.length;

	const sampledByModule = new Map<number, Array<number>>();
	for (const index of chosen) {
		const list = sampledByModule.get(functions.module[index]!) ?? [];
		list.push(index);
		sampledByModule.set(functions.module[index]!, list);
	}
	const best = (
		pool: ReadonlyArray<number>,
		eligible: (candidate: number) => boolean,
		near: number,
	): number | undefined => {
		let found: number | undefined;
		for (const candidate of pool) {
			if (!eligible(candidate)) continue;
			if (
				found === undefined ||
				demand[candidate]! > demand[found]! ||
				(demand[candidate] === demand[found] &&
					Math.abs(component[candidate]! - near) < Math.abs(component[found]! - near))
			)
				found = candidate;
		}
		return found;
	};

	let rewired = 0;
	let sameModulePair = 0;
	let ringEdges = 0;
	let flattenedCycleEdges = 0;
	let dropped = 0;
	let droppedSites = 0;
	for (const edge of pending) {
		const caller = edges.from[edge]!;
		const callee = edges.to[edge]!;
		const siteCount = edges.sites[edge]!;
		const own = targets.get(caller)!;
		const fresh = (candidate: number) => candidate !== caller && !own.has(candidate);
		if (component[caller] === component[callee]) {
			const next = ringNext.get(caller);
			if (next !== undefined && fresh(next)) {
				add(caller, next, siteCount);
				ringEdges++;
				rewired++;
				continue;
			}
			const members = cyclicMembers.get(component[caller]!) ?? [];
			const proxy = best(members, fresh, component[callee]!);
			if (proxy !== undefined) {
				add(caller, proxy, siteCount);
				rewired++;
				continue;
			}
			flattenedCycleEdges++;
		}
		const below = (candidate: number) =>
			fresh(candidate) && component[candidate]! < component[caller]!;
		const callerModule = functions.module[caller]!;
		const calleeModule = functions.module[callee]!;
		const intra = callerModule === calleeModule;
		const proxy =
			best(sampledByModule.get(calleeModule) ?? [], below, component[callee]!) ??
			best(
				chosen,
				(candidate) =>
					below(candidate) && (functions.module[candidate] === callerModule) === intra,
				component[callee]!,
			) ??
			best(chosen, below, component[callee]!);
		if (proxy === undefined) {
			dropped++;
			droppedSites += siteCount;
			continue;
		}
		if (functions.module[proxy] === calleeModule) sameModulePair++;
		add(caller, proxy, siteCount);
		rewired++;
	}

	// Rewiring only closes rings; kept edges alone may leave members of a component apart.
	const position = new Map(chosen.map((index, at) => [index, at]));
	const local = stronglyConnected(
		chosen.length,
		from.map((index) => position.get(index)!),
		to.map((index) => position.get(index)!),
	);
	let splitComponents = 0;
	for (const members of cyclicMembers.values()) {
		if (members.length < 2) continue;
		const ids = new Set(members.map((index) => local.component[position.get(index)!]));
		if (ids.size > 1) splitComponents++;
	}
	return {
		edges: { from, to, sites },
		rewiring: {
			kept,
			rewired,
			sameModulePair,
			ringEdges,
			flattenedCycleEdges,
			dropped,
			droppedSites,
			splitComponents,
		},
	};
}

/** The sample as a graph of its own, reindexed densely, so graph statistics apply unchanged. */
export function sampleGraph(graph: LegacyGraph, sample: GraphSample): LegacyGraph {
	const position = new Map(sample.functions.map((index, at) => [index, at]));
	const modulePosition = new Map(sample.modules.map((module, at) => [module, at]));
	const pick = <T>(column: ReadonlyArray<T>): Array<T> =>
		sample.functions.map((index) => column[index]!);
	const { name, module, ...numeric } = graph.functions;
	const columns = Object.fromEntries(
		Object.entries(numeric).map(([key, column]) => [key, pick(column)]),
	) as Record<keyof typeof numeric, Array<number>>;
	return {
		...graph,
		modules: sample.modules.map((index) => graph.modules[index]!),
		functions: {
			...columns,
			name: pick(name),
			module: sample.functions.map((index) => modulePosition.get(module[index]!)!),
		},
		edges: {
			from: sample.edges.from.map((index) => position.get(index)!),
			to: sample.edges.to.map((index) => position.get(index)!),
			sites: [...sample.edges.sites],
		},
	};
}

/** Largest gap between two empirical distribution functions: 0 is identical, 1 disjoint. */
function ksDistance(left: ReadonlyArray<number>, right: ReadonlyArray<number>): number {
	const a = [...left].sort((x, y) => x - y);
	const b = [...right].sort((x, y) => x - y);
	let i = 0;
	let j = 0;
	let gap = 0;
	while (i < a.length && j < b.length) {
		const value = Math.min(a[i]!, b[j]!);
		while (i < a.length && a[i]! <= value) i++;
		while (j < b.length && b[j]! <= value) j++;
		gap = Math.max(gap, Math.abs(i / a.length - j / b.length));
	}
	return gap;
}

/** Per-function and per-module quantities whose distributions a sample must keep. */
export function graphMeasures(graph: LegacyGraph) {
	const { functions, edges } = graph;
	const count = functions.name.length;
	const fanOut = new Array<number>(count).fill(0);
	const fanIn = new Array<number>(count).fill(0);
	const sitesOut = new Array<number>(count).fill(0);
	let crossEdges = 0;
	let selfEdges = 0;
	for (let edge = 0; edge < edges.from.length; edge++) {
		const caller = edges.from[edge]!;
		const callee = edges.to[edge]!;
		fanOut[caller]!++;
		fanIn[callee]!++;
		sitesOut[caller]! += edges.sites[edge]!;
		if (functions.module[caller] !== functions.module[callee]) crossEdges++;
		if (caller === callee) selfEdges++;
	}
	const perModule = new Array<number>(graph.modules.length).fill(0);
	for (const module of functions.module) perModule[module]!++;
	const { component, count: components } = stronglyConnected(count, edges.from, edges.to);
	const sizes = new Array<number>(components).fill(0);
	for (let index = 0; index < count; index++) sizes[component[index]!]!++;
	const cyclicSizes = sizes.filter((size) => size > 1);
	const moduleEdges = new Set<string>();
	for (let edge = 0; edge < edges.from.length; edge++) {
		const caller = functions.module[edges.from[edge]!]!;
		const callee = functions.module[edges.to[edge]!]!;
		if (caller !== callee) moduleEdges.add(`${caller} ${callee}`);
	}
	const moduleFrom: Array<number> = [];
	const moduleTo: Array<number> = [];
	for (const key of moduleEdges) {
		const [caller, callee] = key.split(" ").map(Number) as [number, number];
		moduleFrom.push(caller);
		moduleTo.push(callee);
	}
	const moduleComponents = stronglyConnected(graph.modules.length, moduleFrom, moduleTo);
	const moduleSizes = new Array<number>(moduleComponents.count).fill(0);
	for (const id of moduleComponents.component) moduleSizes[id]!++;
	return {
		values: {
			instructions: [...functions.instructions],
			blocks: [...functions.blocks],
			captures: [...functions.captures],
			fanOut,
			fanIn,
			callSitesOut: sitesOut,
			functionsPerModule: perModule,
			cyclicComponentSizes: cyclicSizes,
		},
		scalars: {
			functions: count,
			modules: graph.modules.length,
			edges: edges.from.length,
			edgesPerFunction: edges.from.length / count,
			crossModuleEdgeShare: crossEdges / Math.max(1, edges.from.length),
			selfRecursiveShare: selfEdges / count,
			functionsInCyclesShare: cyclicSizes.reduce((sum, size) => sum + size, 0) / count,
			cyclicComponents: cyclicSizes.length,
			largestCyclicComponent: Math.max(0, ...cyclicSizes),
			functionsWithCapturesShare:
				functions.captures.filter((value) => value > 0).length / count,
			asyncOrGeneratorShare:
				functions.flags.filter((flag) => (flag & (16 | 32)) !== 0).length / count,
			moduleImportEdges: moduleEdges.size,
			moduleCycles: moduleSizes.filter((size) => size > 1).sort((a, b) => b - a),
			meanInstructions:
				functions.instructions.reduce((sum, value) => sum + value, 0) / count,
		},
	};
}

/**
 * How close a sample's distributions are to the full graph's: nearest-rank quantiles
 * of both, the Kolmogorov-Smirnov distance, and scalar shares side by side. Functions
 * per module and cyclic component sizes are expected to shrink by the sampling rate,
 * so they are also compared after dividing the sample's values by it.
 */
export function sampleFidelity(full: LegacyGraph, sample: GraphSample) {
	const reference = graphMeasures(full);
	const drawn = graphMeasures(sampleGraph(full, sample));
	const scaled = new Set(["functionsPerModule", "cyclicComponentSizes"]);
	const brief = (values: ReadonlyArray<number>) => {
		const { known, mean, p10, p50, p90, p99, max } = distribution(values);
		return { count: known, mean, p10, p50, p90, p99, max };
	};
	const distributions = Object.fromEntries(
		Object.entries(reference.values).map(([name, values]) => {
			const sampleValues = drawn.values[name as keyof typeof drawn.values];
			const entry: Record<string, unknown> = {
				full: brief(values),
				sample: brief(sampleValues),
				ks: sampleValues.length === 0 ? 1 : ksDistance(values, sampleValues),
			};
			if (scaled.has(name) && sample.rate < 1) {
				const rescaled = sampleValues.map((value) => value / sample.rate);
				entry.sampleDividedByRate = brief(rescaled);
				entry.ksDividedByRate = rescaled.length === 0 ? 1 : ksDistance(values, rescaled);
			}
			return [name, entry];
		}),
	);
	return {
		distributions,
		scalars: { full: reference.scalars, sample: drawn.scalars },
		rewiring: sample.rewiring,
	};
}
