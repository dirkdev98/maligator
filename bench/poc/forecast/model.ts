import type { LegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import type { GraphSample } from "./sample.ts";

/**
 * The projection model. Costs are fitted per job on the 1% and 10% builds, against
 * features the frozen graph records for every module, and then applied to the full
 * graph's own modules. Elapsed time comes from replaying the driver's schedule over
 * those predicted jobs, not from scaling a sample's elapsed time, because the full
 * graph's largest module and longest discovery chain do not exist in a small sample.
 *
 * Job structure follows the PoC driver: one compile job per module (parse, lower,
 * optimize and emit every family that calls no other module), started when the first
 * importer's compile job finishes; one emit job per module for the families that call
 * other modules, pinned to the module's owner and started once every imported module's
 * compile job finished. Unowned jobs are taken largest estimate first.
 */

/** Per-module or per-job features, all known for the full graph without compiling it. */
export interface Features {
	readonly instructions: number;
	readonly blocks: number;
	readonly functions: number;
	readonly capturing: number;
	readonly callSites: number;
}

/**
 * Analysis cost per compile job is fitted on legacy instructions alone, emission cost
 * per job on instructions and functions emitted (each family writes its own object).
 * Wider feature sets fit the samples as well but extrapolate worse: blocks, call sites
 * and capture counts are collinear with instructions at these sample sizes.
 */
export const ANALYZE_FEATURES = ["intercept", "instructions"] as const;
export const EMIT_FEATURES = ["intercept", "instructions", "functions"] as const;

function analyzeRow(features: Features): Array<number> {
	return [1, features.instructions];
}

function emitRow(features: Features): Array<number> {
	return [1, features.instructions, features.functions];
}

export interface ModuleJobs {
	readonly module: number;
	/** Every sampled function of the module: the compile job analyzes all of them. */
	readonly analyze: Features;
	/** Functions whose families call no other module: emitted inside the compile job. */
	readonly eager: Features;
	/** Functions with a cross-module call: emitted by a later job on the owner. */
	readonly deferred: Features;
	/** Modules this one imports, through calls or the driver spanning tree. */
	readonly imports: ReadonlyArray<number>;
}

const empty: Features = {
	instructions: 0,
	blocks: 0,
	functions: 0,
	capturing: 0,
	callSites: 0,
};

function add(into: Features, graph: LegacyGraph, index: number, sites: number): Features {
	return {
		instructions: into.instructions + graph.functions.instructions[index]!,
		blocks: into.blocks + graph.functions.blocks[index]!,
		functions: into.functions + 1,
		capturing: into.capturing + (graph.functions.captures[index]! > 0 ? 1 : 0),
		callSites: into.callSites + sites,
	};
}

/** The jobs a cold build of `sample`'s synthesized program runs, one entry per module. */
export function moduleJobs(graph: LegacyGraph, sample: GraphSample): Array<ModuleJobs> {
	const { functions } = graph;
	const sites = new Map<number, number>();
	const crossModule = new Set<number>();
	const imports = new Map<number, Set<number>>();
	for (let edge = 0; edge < sample.edges.from.length; edge++) {
		const caller = sample.edges.from[edge]!;
		const callee = sample.edges.to[edge]!;
		sites.set(caller, (sites.get(caller) ?? 0) + sample.edges.sites[edge]!);
		const from = functions.module[caller]!;
		const to = functions.module[callee]!;
		if (from === to) continue;
		crossModule.add(caller);
		const set = imports.get(from) ?? new Set();
		set.add(to);
		imports.set(from, set);
	}
	const jobs = new Map<
		number,
		{ analyze: Features; eager: Features; deferred: Features }
	>(
		sample.modules.map((module) => [
			module,
			{ analyze: empty, eager: empty, deferred: empty },
		]),
	);
	for (const index of sample.functions) {
		const job = jobs.get(functions.module[index]!)!;
		const count = sites.get(index) ?? 0;
		job.analyze = add(job.analyze, graph, index, count);
		if (crossModule.has(index)) job.deferred = add(job.deferred, graph, index, count);
		else job.eager = add(job.eager, graph, index, count);
	}
	return sample.modules.map((module) => ({
		module,
		...jobs.get(module)!,
		imports: [...(imports.get(module) ?? [])].sort((left, right) => left - right),
	}));
}

/** Least squares by normal equations with a small ridge, so collinear features stay finite. */
export function fitLinear(
	rows: ReadonlyArray<ReadonlyArray<number>>,
	targets: ReadonlyArray<number>,
): Array<number> {
	const width = rows[0]?.length ?? 0;
	const scale = Array.from({ length: width }, (_, column) =>
		Math.max(1e-9, ...rows.map((values) => Math.abs(values[column]!))),
	);
	const normal = Array.from({ length: width }, () =>
		new Array<number>(width + 1).fill(0),
	);
	rows.forEach((values, index) => {
		const scaled = values.map((value, column) => value / scale[column]!);
		for (let i = 0; i < width; i++) {
			for (let j = 0; j < width; j++) normal[i]![j]! += scaled[i]! * scaled[j]!;
			normal[i]![width]! += scaled[i]! * targets[index]!;
		}
	});
	for (let i = 0; i < width; i++) normal[i]![i]! += 1e-6 * rows.length;
	for (let pivot = 0; pivot < width; pivot++) {
		let best = pivot;
		for (let candidate = pivot + 1; candidate < width; candidate++)
			if (Math.abs(normal[candidate]![pivot]!) > Math.abs(normal[best]![pivot]!))
				best = candidate;
		[normal[pivot], normal[best]] = [normal[best]!, normal[pivot]!];
		for (let other = 0; other < width; other++) {
			if (other === pivot) continue;
			const factor = normal[other]![pivot]! / normal[pivot]![pivot]!;
			for (let column = pivot; column <= width; column++)
				normal[other]![column]! -= factor * normal[pivot]![column]!;
		}
	}
	return Array.from(
		{ length: width },
		(_, column) => normal[column]![width]! / normal[column]![column]! / scale[column]!,
	);
}

export interface JobCostModel {
	/** Milliseconds of analysis per compile job. */
	readonly analyze: ReadonlyArray<number>;
	/** Milliseconds of emission per job, over the functions it emits. */
	readonly emit: ReadonlyArray<number>;
}

export interface ObservedJob {
	readonly features: Features;
	readonly analyzeMs: number;
	readonly emitMs: number;
	readonly kind: "compile" | "emit";
	readonly emitted: Features;
}

export function fitJobCosts(jobs: ReadonlyArray<ObservedJob>): JobCostModel {
	const compile = jobs.filter((job) => job.kind === "compile");
	const emitting = jobs.filter((job) => job.emitted.functions > 0);
	return {
		analyze: fitLinear(
			compile.map((job) => analyzeRow(job.features)),
			compile.map((job) => job.analyzeMs),
		),
		emit: fitLinear(
			emitting.map((job) => emitRow(job.emitted)),
			emitting.map((job) => job.emitMs),
		),
	};
}

function apply(
	coefficients: ReadonlyArray<number>,
	values: ReadonlyArray<number>,
	features: Features,
): number {
	if (features.functions === 0) return 0;
	return Math.max(
		0,
		values.reduce((sum, value, index) => sum + value * coefficients[index]!, 0),
	);
}

export function predictAnalyze(model: JobCostModel, features: Features): number {
	return apply(model.analyze, analyzeRow(features), features);
}

export function predictEmit(model: JobCostModel, features: Features): number {
	return apply(model.emit, emitRow(features), features);
}

/** Predicted job milliseconds of one module: its compile job and its emit job. */
export function predictModule(model: JobCostModel, module: ModuleJobs): number {
	return (
		predictAnalyze(model, module.analyze) +
		predictEmit(model, module.eager) +
		predictEmit(model, module.deferred)
	);
}

export interface Schedule {
	readonly makespanMs: number;
	readonly busyMs: number;
	/** Longest chain of dependent job costs, the floor no slot count can beat. */
	readonly criticalPathMs: number;
	readonly criticalPathJobs: number;
	readonly largestJobMs: number;
	readonly jobs: number;
}

/**
 * Replays the driver's cold schedule over predicted job costs on `slots` participants,
 * the coordinator counted as one that also compiles. The entry module is discovered
 * first; a module becomes ready when the first of its importers finishes compiling.
 */
export function simulate(
	modules: ReadonlyArray<ModuleJobs>,
	entryRoots: ReadonlyArray<number>,
	model: JobCostModel,
	slots: number,
	inflation = 1,
	entryCostMs = 0,
): Schedule {
	const byModule = new Map(modules.map((module) => [module.module, module]));
	const compileCost = (module: ModuleJobs) =>
		(predictAnalyze(model, module.analyze) + predictEmit(model, module.eager)) *
		inflation;
	const emitCost = (module: ModuleJobs) =>
		predictEmit(model, module.deferred) * inflation;
	const free = new Array<number>(slots).fill(0);
	const owner = new Map<number, number>();
	const compiled = new Map<number, number>();
	const chain = new Map<number, { ms: number; jobs: number }>();
	const discovered = new Set<number>();
	const ready: Array<{
		module: number;
		at: number;
		parentChain: { ms: number; jobs: number };
	}> = [];
	let busy = entryCostMs;
	let largest = entryCostMs;
	let jobs = 1;
	for (const root of entryRoots) {
		discovered.add(root);
		ready.push({
			module: root,
			at: entryCostMs,
			parentChain: { ms: entryCostMs, jobs: 1 },
		});
	}
	free[0] = entryCostMs;
	// Event loop over compile jobs; emit jobs are placed once their inputs are known.
	const emits: Array<{
		module: number;
		at: number;
		slot: number;
		parentChain: { ms: number; jobs: number };
	}> = [];
	while (ready.length > 0) {
		const slot = free.indexOf(Math.min(...free));
		const now = free[slot]!;
		const available = ready.filter((job) => job.at <= now);
		const pool =
			available.length > 0 ? available : [ready.reduce((a, b) => (a.at <= b.at ? a : b))];
		const job = pool.reduce((best, candidate) =>
			byModule.get(candidate.module)!.analyze.instructions >
			byModule.get(best.module)!.analyze.instructions
				? candidate
				: best,
		);
		ready.splice(ready.indexOf(job), 1);
		const module = byModule.get(job.module)!;
		const start = Math.max(now, job.at);
		const cost = compileCost(module);
		const finish = start + cost;
		free[slot] = finish;
		busy += cost;
		largest = Math.max(largest, cost);
		jobs++;
		owner.set(job.module, slot);
		compiled.set(job.module, finish);
		const own = { ms: job.parentChain.ms + cost, jobs: job.parentChain.jobs + 1 };
		chain.set(job.module, own);
		for (const imported of module.imports) {
			if (discovered.has(imported) || !byModule.has(imported)) continue;
			discovered.add(imported);
			ready.push({ module: imported, at: finish, parentChain: own });
		}
	}
	for (const module of modules) {
		if (module.deferred.functions === 0) continue;
		const inputs = [module.module, ...module.imports].filter((id) => compiled.has(id));
		const at = Math.max(...inputs.map((id) => compiled.get(id)!));
		const parent = inputs.reduce((best, id) =>
			chain.get(id)!.ms > chain.get(best)!.ms ? id : best,
		);
		emits.push({
			module: module.module,
			at,
			slot: owner.get(module.module)!,
			parentChain: chain.get(parent)!,
		});
	}
	let criticalPath = { ms: 0, jobs: 0 };
	for (const value of chain.values())
		if (value.ms > criticalPath.ms) criticalPath = value;
	emits.sort((left, right) => left.at - right.at);
	let makespan = Math.max(...free);
	for (const emit of emits) {
		const cost = emitCost(byModule.get(emit.module)!);
		const start = Math.max(free[emit.slot]!, emit.at);
		free[emit.slot] = start + cost;
		busy += cost;
		largest = Math.max(largest, cost);
		jobs++;
		makespan = Math.max(makespan, start + cost);
		const value = { ms: emit.parentChain.ms + cost, jobs: emit.parentChain.jobs + 1 };
		if (value.ms > criticalPath.ms) criticalPath = value;
	}
	return {
		makespanMs: makespan,
		busyMs: busy,
		criticalPathMs: criticalPath.ms,
		criticalPathJobs: criticalPath.jobs,
		largestJobMs: largest,
		jobs,
	};
}

/** A two-point line through (x, y) pairs: intercept and slope; one point gives a ratio. */
export function line(points: ReadonlyArray<readonly [number, number]>) {
	if (points.length === 1) return { intercept: 0, slope: points[0]![1] / points[0]![0] };
	const n = points.length;
	const meanX = points.reduce((sum, [x]) => sum + x, 0) / n;
	const meanY = points.reduce((sum, [, y]) => sum + y, 0) / n;
	const sxx = points.reduce((sum, [x]) => sum + (x - meanX) ** 2, 0);
	const sxy = points.reduce((sum, [x, y]) => sum + (x - meanX) * (y - meanY), 0);
	const slope = sxx === 0 ? 0 : sxy / sxx;
	return { intercept: meanY - slope * meanX, slope };
}

export function atLine(fit: { intercept: number; slope: number }, x: number): number {
	return fit.intercept + fit.slope * x;
}
export function resolvedCompileSlots(schedule: unknown): number {
	if (
		typeof schedule !== "object" ||
		schedule === null ||
		!("helpers" in schedule) ||
		typeof schedule.helpers !== "number" ||
		!Number.isSafeInteger(schedule.helpers) ||
		schedule.helpers < 0 ||
		!("coordinatorCompiles" in schedule) ||
		typeof schedule.coordinatorCompiles !== "boolean"
	) {
		throw new Error("forecast trace is missing the resolved compilation schedule");
	}
	const slots = schedule.helpers + Number(schedule.coordinatorCompiles);
	if (slots === 0) throw new Error("forecast trace has no compilation participants");
	return slots;
}
