import { FamilyAnalysis } from "../analysis.ts";
import { graphRegion, isInitializerBirth } from "../closed-commonjs-graph.ts";
import type { PreparedGraph } from "../closed-commonjs-graph.ts";
import { dominates } from "../dominators.ts";
import { GraphWriter } from "../graph-writer.ts";
import { CommonJSParameter } from "../graph.ts";
import { FamilyFlag, hasFamilyFlag, isConstant, Op, toGraph } from "../ir.ts";
import type { FamilyIr } from "../ir.ts";
import { moduleDataRegions } from "../module-data.ts";
import { runtime } from "../runtime-operations.ts";

const MATERIALIZE = runtime("materializeModuleData");
const TRY_INSTALL = runtime("tryInstallModuleData");
const MAX_OPERATIONS = 512;
const MAX_EXPORT_OPERATIONS = 4_096;
const DEFINE_PROPERTY = runtime("definePropertyFields");
const MAX_REGIONS = 12;

/** Replaces an unescaped allocation interval at its original site. */
export function preparePartialModule(
	ir: FamilyIr,
	symbol: string,
	closureSymbol: (closure: string) => string,
): { readonly ir: FamilyIr; readonly image: PreparedGraph } | undefined {
	if (ir.length > MAX_EXPORT_OPERATIONS || !hasFamilyFlag(ir, FamilyFlag.closures))
		return undefined;
	const analysis = FamilyAnalysis.begin(ir, "optimize");
	const { uses, repeats } = analysis;
	if (ir.fixedBuiltins) {
		const exports = prepareExportRegions(ir, symbol, closureSymbol, analysis);
		if (exports !== undefined) return exports;
	}
	if (ir.length > MAX_OPERATIONS) {
		analysis.handOver();
		return undefined;
	}
	let attempts = MAX_REGIONS;
	for (let block = 0; block < ir.blocks && attempts > 0; block++) {
		const start = ir.blockStart[block]!;
		const end = ir.blockStart[block + 1]!;
		if (repeats[block] !== 0 || ir.op[end - 1] === Op.Check) continue;
		for (let first = start; first < end && attempts > 0; first++) {
			if (!isInitializerBirth(ir, first)) continue;
			attempts--;
			const region = graphRegion(ir, first, end - 1, uses, closureSymbol);
			if (region === undefined) continue;
			const { root } = region;
			const writer = new GraphWriter(toGraph(ir));
			const graph = writer.graph;
			const source = writer.operation(
				Op.FunctionValue,
				ir.position[root]!,
				graph.callees.push({ kind: "symbol", symbol }) - 1,
			);
			graph.op[root] = Op.Runtime;
			graph.a[root] = MATERIALIZE;
			graph.b[root] =
				graph.operands.push(source, ...region.inputs) - 1 - region.inputs.length;
			graph.c[root] = 1 + region.inputs.length;
			graph.blocks[block] = graph.blocks[block]!.flatMap((at) => {
				if (at === root) return [source, root];
				const op = ir.op[at]!;
				return at >= region.from && at < region.end && op !== Op.String && !isConstant(op)
					? []
					: [at];
			});
			const prepared = analysis.layOut(graph, undefined, [root]);
			analysis.replace(prepared).handOver();
			return { ir: prepared, image: region };
		}
	}
	analysis.handOver();
	return undefined;
}

function prepareExportRegions(
	ir: FamilyIr,
	symbol: string,
	closureSymbol: (closure: string) => string,
	analysis: FamilyAnalysis,
): { readonly ir: FamilyIr; readonly image: PreparedGraph } | undefined {
	const exports = ir.op
		.subarray(0, ir.blockStart[1])
		.findIndex(
			(op, index) => op === Op.Param && ir.a[index] === CommonJSParameter.exports,
		);
	if (exports < 0) return undefined;
	const definesExport = (index: number) =>
		ir.op[index] === Op.Runtime &&
		ir.a[index] === DEFINE_PROPERTY &&
		ir.operands[ir.b[index]!] === exports;
	if (!ir.op.subarray(0, ir.length).some((_, index) => definesExport(index)))
		return undefined;
	const existingKeys = new Set<string>();
	const captureOwners = new Map<number, Array<{ block: number; index: number }>>();
	const regions: Array<{
		block: number;
		value: NonNullable<ReturnType<typeof graphRegion>>;
	}> = [];
	let attempts = MAX_REGIONS;
	for (let block = 0; block < ir.blocks && attempts > 0; block++) {
		const end = ir.blockStart[block + 1]!;
		if (ir.op[end - 1] === Op.Check) continue;
		let next = ir.blockStart[block]!;
		for (let from = next; from < end - 1 && attempts > 0; from++) {
			const op = ir.op[from];
			if ((op === Op.SetNamed || op === Op.SetNamedSloppy) && ir.a[from] === exports)
				existingKeys.add(ir.names[ir.b[from]!]!);
			if (op !== Op.Captures && op !== Op.Closure && !definesExport(from)) continue;
			if (next < from) next = from;
			while (next < end - 1 && next - from <= 8 && !definesExport(next)) next++;
			if (
				next < end - 1 &&
				next - from <= 8 &&
				from + 6 < end &&
				analysis.repeats[block] === 0
			) {
				attempts--;
				const value = graphRegion(ir, from, end - 1, analysis.uses, closureSymbol, {
					root: exports,
					existingKeys,
					captureOwner: (vector) =>
						captureOwners
							.get(vector)
							?.findLast(
								(owner) =>
									owner.block === block ||
									dominates(analysis.dominators, owner.block, block),
							)?.index,
				});
				if (value !== undefined) {
					regions.push({ block, value });
					from = value.end - 1;
					continue;
				}
			}
			if (op === Op.Closure) {
				const vector = ir.b[from]!;
				const owners = captureOwners.get(vector);
				if (owners === undefined) captureOwners.set(vector, [{ block, index: from }]);
				else if (owners.at(-1)?.block !== block) owners.push({ block, index: from });
			}
		}
	}
	return regions.length === 0
		? undefined
		: applyGuardedRegions(ir, symbol, analysis, regions);
}

/**
 * Publishes each region behind a guard, with its operations as they were on the other path. No
 * region is in a block that ends in a `Check`, whose handler that path would miss.
 */
export function applyGuardedRegions(
	ir: FamilyIr,
	symbol: string,
	analysis: FamilyAnalysis,
	regions: ReadonlyArray<{
		block: number;
		value: NonNullable<ReturnType<typeof graphRegion>>;
	}>,
): { readonly ir: FamilyIr; readonly image: PreparedGraph } {
	const writer = new GraphWriter(toGraph(ir));
	const graph = writer.graph;
	const outgoing = graph.edges.flatMap((edges) =>
		edges.map((edge, index) => ({ edges, index, edge })),
	);
	const joins = new Map<number, number>();
	const deferred = new Set(regions.flatMap(({ value }) => value.deferred ?? []));
	const callee = graph.callees.push({ kind: "symbol", symbol }) - 1;
	const products: Array<number> = [];
	let ordinal = 0;
	while (ordinal < regions.length) {
		const original = regions[ordinal]!.block;
		const instructions = graph.blocks[original]!;
		const start = ir.blockStart[original]!;
		const source = writer.operation(
			Op.FunctionValue,
			ir.position[regions[ordinal]!.value.from]!,
			callee,
		);
		graph.blocks[original] = [];
		let block = original;
		let before = 0;
		while (ordinal < regions.length && regions[ordinal]!.block === original) {
			const region = regions[ordinal]!.value;
			const miss = writer.newBlock();
			const join = writer.newBlock();
			const position = ir.position[region.from]!;
			const constant = (at: number) => ir.op[at] === Op.String || isConstant(ir.op[at]!);
			const selected = writer.operation(
				Op.Number,
				position,
				graph.constants.push(ordinal) - 1,
			);
			const operands = graph.operands.length;
			graph.operands.push(source, region.root, selected, ...region.inputs);
			const accepted = writer.operation(
				Op.Runtime,
				position,
				TRY_INSTALL,
				operands,
				3 + region.inputs.length,
			);
			const body = graph.blocks[block]!;
			for (let at = before; at < region.from - start; at++)
				if (!deferred.has(instructions[at]!)) body.push(instructions[at]!);
			if (block === original) body.push(source);
			// A constant is available to both continuations from the guard block.
			const removed = instructions.slice(region.from - start, region.end - start);
			body.push(
				...removed.filter(constant),
				selected,
				accepted,
				writer.operation(Op.Branch, position, accepted, join, miss),
			);
			graph.blocks[miss]!.push(
				...(region.deferred ?? []),
				...removed.filter((at) => !constant(at)),
				writer.jump(join, position, []),
			);
			graph.edges[miss]!.push({ from: block, slot: 1 });
			graph.edges[join]!.push({ from: block, slot: 0 }, { from: miss, slot: 0 });
			products.push(accepted);
			block = join;
			before = region.end - start;
			ordinal++;
		}
		for (let at = before; at < instructions.length; at++)
			if (!deferred.has(instructions[at]!)) graph.blocks[block]!.push(instructions[at]!);
		joins.set(original, block);
	}
	for (const { edges, index, edge } of outgoing) {
		const from = joins.get(edge.from);
		if (from !== undefined) edges[index] = { from, slot: edge.slot };
	}
	const prepared = analysis.layOut(graph, undefined, products);
	analysis.replace(prepared).handOver();
	const images = regions.map(({ value }) => value);
	const image: PreparedGraph = {
		kind: "exportRegions",
		data: moduleDataRegions(images),
		references: images.flatMap(({ references }) => references),
	};
	return { ir: prepared, image };
}
