import { readFileSync } from "node:fs";

/**
 * The frozen legacy CLI source graph: one row per compiled function, stored as columns
 * so the whole graph stays compact and samples can be drawn by index. Edges are static
 * call sites aggregated per caller and callee pair.
 *
 * A column value of -1 means the legacy compiler produced no such fact for that function,
 * for example native bytes for a function it kept as bytecode. Consumers must not read
 * -1 as zero cost.
 */
export interface LegacyGraph {
	readonly format: "maligator-legacy-graph/1";
	readonly source: Readonly<Record<string, unknown>>;
	/** Column meanings, units and the legacy stage each was read from. */
	readonly columns: Readonly<Record<string, string>>;
	readonly modules: ReadonlyArray<string>;
	readonly functions: {
		readonly name: ReadonlyArray<string>;
		readonly module: ReadonlyArray<number>;
		readonly sourceBytes: ReadonlyArray<number>;
		readonly instructions: ReadonlyArray<number>;
		readonly blocks: ReadonlyArray<number>;
		readonly recordBytes: ReadonlyArray<number>;
		readonly optimizedInstructions: ReadonlyArray<number>;
		readonly imageInstructions: ReadonlyArray<number>;
		readonly captures: ReadonlyArray<number>;
		readonly environmentSlots: ReadonlyArray<number>;
		readonly openCallSites: ReadonlyArray<number>;
		readonly emittedCBytes: ReadonlyArray<number>;
		readonly linkTableCBytes: ReadonlyArray<number>;
		readonly nativeBytes: ReadonlyArray<number>;
		/** Free-form small integer flags; see `columns.flags`. */
		readonly flags: ReadonlyArray<number>;
	};
	readonly edges: {
		readonly from: ReadonlyArray<number>;
		readonly to: ReadonlyArray<number>;
		readonly sites: ReadonlyArray<number>;
	};
}

export function readLegacyGraph(file: string): LegacyGraph {
	const graph = JSON.parse(readFileSync(file, "utf8")) as LegacyGraph;
	if (graph.format !== "maligator-legacy-graph/1")
		throw new Error(`${file}: unknown graph format`);
	return graph;
}

/** Strongly connected components by iterative Tarjan; returns a component id per node. */
export function stronglyConnected(
	nodeCount: number,
	from: ReadonlyArray<number>,
	to: ReadonlyArray<number>,
) {
	const successors: Array<Array<number>> = Array.from({ length: nodeCount }, () => []);
	for (let edge = 0; edge < from.length; edge++) successors[from[edge]!]!.push(to[edge]!);
	const index = new Int32Array(nodeCount).fill(-1);
	const low = new Int32Array(nodeCount);
	const onStack = new Uint8Array(nodeCount);
	const component = new Int32Array(nodeCount).fill(-1);
	const stack: Array<number> = [];
	let counter = 0;
	let components = 0;
	for (let root = 0; root < nodeCount; root++) {
		if (index[root] !== -1) continue;
		// Each frame is a node and the position of its next unvisited successor.
		const frames: Array<[number, number]> = [[root, 0]];
		index[root] = low[root] = counter++;
		stack.push(root);
		onStack[root] = 1;
		while (frames.length > 0) {
			const frame = frames[frames.length - 1]!;
			const [node, next] = frame;
			const list = successors[node]!;
			if (next < list.length) {
				frame[1] = next + 1;
				const successor = list[next]!;
				if (index[successor] === -1) {
					index[successor] = low[successor] = counter++;
					stack.push(successor);
					onStack[successor] = 1;
					frames.push([successor, 0]);
				} else if (onStack[successor] === 1) {
					low[node] = Math.min(low[node]!, index[successor]!);
				}
				continue;
			}
			frames.pop();
			const parent = frames[frames.length - 1];
			if (parent !== undefined) low[parent[0]] = Math.min(low[parent[0]]!, low[node]!);
			if (low[node] === index[node]) {
				let member: number;
				do {
					member = stack.pop()!;
					onStack[member] = 0;
					component[member] = components;
				} while (member !== node);
				components++;
			}
		}
	}
	return { component, count: components };
}

/**
 * The longest dependency chain through the component DAG: callers wait on callees, so a
 * chain is a path of components, and work inside one component counts once.
 */
export function longestChain(
	component: Int32Array,
	componentCount: number,
	from: ReadonlyArray<number>,
	to: ReadonlyArray<number>,
	weight: ReadonlyArray<number>,
) {
	const componentWeight = new Float64Array(componentCount);
	const componentSize = new Int32Array(componentCount);
	for (let node = 0; node < component.length; node++) {
		componentWeight[component[node]!]! += Math.max(0, weight[node]!);
		componentSize[component[node]!]!++;
	}
	const successors: Array<Set<number>> = Array.from(
		{ length: componentCount },
		() => new Set(),
	);
	for (let edge = 0; edge < from.length; edge++) {
		const source = component[from[edge]!]!;
		const target = component[to[edge]!]!;
		if (source !== target) successors[source]!.add(target);
	}
	// Tarjan numbers a component after all components it reaches, so ascending ids are callee-first.
	const bestWeight = new Float64Array(componentCount);
	const bestLength = new Int32Array(componentCount);
	const nextOnPath = new Int32Array(componentCount).fill(-1);
	for (let id = 0; id < componentCount; id++) {
		let weightTail = 0;
		let lengthTail = 0;
		for (const successor of successors[id]!) {
			if (bestWeight[successor]! > weightTail) {
				weightTail = bestWeight[successor]!;
				nextOnPath[id] = successor;
			}
			lengthTail = Math.max(lengthTail, bestLength[successor]!);
		}
		bestWeight[id] = componentWeight[id]! + weightTail;
		bestLength[id] = componentSize[id]! + lengthTail;
	}
	let heaviest = 0;
	let longest = 0;
	for (let id = 0; id < componentCount; id++) {
		if (bestWeight[id]! > bestWeight[heaviest]!) heaviest = id;
		if (bestLength[id]! > bestLength[longest]!) longest = id;
	}
	const path: Array<number> = [];
	for (let id = heaviest; id !== -1; id = nextOnPath[id]!) path.push(id);
	return {
		longestByFunctions: componentCount === 0 ? 0 : bestLength[longest]!,
		heaviestWeight: componentCount === 0 ? 0 : bestWeight[heaviest]!,
		heaviestComponents: path.length,
		heaviestFunctions: path.reduce((sum, id) => sum + componentSize[id]!, 0),
		heaviestPath: path,
	};
}

/** Count, total and nearest-rank percentiles of the known (non-negative) values. */
export function distribution(values: ReadonlyArray<number>) {
	const known = values.filter((value) => value >= 0).sort((left, right) => left - right);
	const rank = (fraction: number) =>
		known.length === 0
			? 0
			: known[Math.min(known.length - 1, Math.ceil(fraction * known.length) - 1)]!;
	const total = known.reduce((sum, value) => sum + value, 0);
	return {
		known: known.length,
		unknown: values.length - known.length,
		total,
		mean: known.length === 0 ? 0 : total / known.length,
		min: known[0] ?? 0,
		p10: rank(0.1),
		p25: rank(0.25),
		p50: rank(0.5),
		p75: rank(0.75),
		p90: rank(0.9),
		p99: rank(0.99),
		max: known.at(-1) ?? 0,
	};
}

/** Summary statistics that a 1%, 10% or full-size sample should preserve. */
export function summarize(graph: LegacyGraph) {
	const { functions, edges } = graph;
	const count = functions.name.length;
	const fanOut = new Array<number>(count).fill(0);
	const fanIn = new Array<number>(count).fill(0);
	const siteOut = new Array<number>(count).fill(0);
	let selfEdges = 0;
	for (let edge = 0; edge < edges.from.length; edge++) {
		fanOut[edges.from[edge]!]!++;
		fanIn[edges.to[edge]!]!++;
		siteOut[edges.from[edge]!]! += edges.sites[edge]!;
		if (edges.from[edge] === edges.to[edge]) selfEdges++;
	}
	const { component, count: components } = stronglyConnected(count, edges.from, edges.to);
	const componentSizes = new Array<number>(components).fill(0);
	for (let node = 0; node < count; node++) componentSizes[component[node]!]!++;
	const cyclic = componentSizes.filter((size) => size > 1);
	const weight = functions.instructions.some((value) => value >= 0)
		? functions.instructions
		: functions.sourceBytes;
	const chain = longestChain(component, components, edges.from, edges.to, weight);
	const perModule = new Array<number>(graph.modules.length).fill(0);
	for (const module of functions.module) perModule[module]!++;
	return {
		functions: count,
		modules: graph.modules.length,
		edges: edges.from.length,
		callSites: edges.sites.reduce((sum, value) => sum + value, 0),
		selfRecursiveFunctions: selfEdges,
		sourceBytes: distribution(functions.sourceBytes),
		instructions: distribution(functions.instructions),
		blocks: distribution(functions.blocks),
		recordBytes: distribution(functions.recordBytes),
		optimizedInstructions: distribution(functions.optimizedInstructions),
		imageInstructions: distribution(functions.imageInstructions),
		emittedCBytes: distribution(functions.emittedCBytes),
		nativeBytes: distribution(functions.nativeBytes),
		captures: distribution(functions.captures),
		environmentSlots: distribution(functions.environmentSlots),
		openCallSites: distribution(functions.openCallSites),
		functionsWithCaptures: functions.captures.filter((value) => value > 0).length,
		fanOut: distribution(fanOut),
		fanIn: distribution(fanIn),
		callSitesOut: distribution(siteOut),
		functionsPerModule: distribution(perModule),
		components: {
			total: components,
			cyclic: cyclic.length,
			functionsInCycles: cyclic.reduce((sum, size) => sum + size, 0),
			largest: Math.max(0, ...componentSizes),
			cyclicSizes: distribution(cyclic),
		},
		longestChain: {
			weight: weight === functions.instructions ? "instructions" : "sourceBytes",
			byFunctions: chain.longestByFunctions,
			heaviestWeight: chain.heaviestWeight,
			heaviestComponents: chain.heaviestComponents,
			heaviestFunctions: chain.heaviestFunctions,
		},
	};
}
