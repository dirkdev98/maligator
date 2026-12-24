import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { emitFamily } from "../../../src/compiler/compile.ts";
import { familyInputs } from "../../../src/compiler/facts.ts";
import type { StageProfile } from "../../../src/compiler/profile.ts";
import { analyzeModule } from "../../../src/compiler/source.ts";
import { readLegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import { captureRunManifest, repositoryRoot, writeResult } from "../manifest.ts";

/**
 * Measures every compile stage of one function, per function size: parse, SSA
 * construction, optimization, verification and summary in analysis, then
 * optimization with inputs, verification, encoding and object writing in emission.
 *
 * Sizes follow the frozen legacy CLI graph: functions are drawn from its
 * optimized-instruction column with a fixed seed, and each is replaced by a
 * generated function whose optimized SSA has about as many operations. Legacy
 * instructions and these operations are different units, so the sizes match in
 * scale, not exactly. The projection multiplies the sample's mean cost by the
 * graph's function count.
 */

const { values: options } = parseArgs({
	options: {
		sample: { type: "string", default: "400" },
		repeats: { type: "string", default: "5" },
		seed: { type: "string", default: "1" },
		instructions: { type: "boolean", default: false },
		"operations-per-statement": { type: "string" },
		"dry-run": { type: "boolean", default: false },
	},
});
const SAMPLE = Number(options.sample);
const REPEATS = Number(options.repeats);
const TARGET = { arch: "arm64", minimumOs: "15.0", sdk: "15.0" } as const;

const graph = readLegacyGraph(
	path.join(repositoryRoot, "bench/poc/fixtures/legacy-graph/graph.json"),
);
const sizes = graph.functions.optimizedInstructions;

function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** A seeded generator, so a run's sample is reproducible from its manifest. */
function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = state;
		value = Math.imul(value ^ (value >>> 15), value | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
	};
}

/**
 * A function of `statements` statements that rotate through arithmetic, a branch
 * and a counted loop, all on the parameter, so optimization cannot fold them away.
 */
function generated(statements: number): string {
	const body: Array<string> = ["  let t = n"];
	for (let index = 0; index < statements; index++) {
		switch (index % 3) {
			case 0:
				body.push(`  t = t * ${(index % 7) + 2} + n - ${index}`);
				break;
			case 1:
				body.push(`  if (t % ${(index % 5) + 3} === 1) { t = t - n } else { t = -t }`);
				break;
			case 2:
				body.push(`  for (let j = 0; j < n; j = j + 1) { t = t + j }`);
				break;
		}
	}
	return `export function f(n) {\n${body.join("\n")}\n  return t\n}\n`;
}

function operationsOf(text: string): number {
	return analyzeModule("probe.js", "dependency", text, { digest }).outline.families[0]!
		.operations;
}

function readInstructions(): () => number {
	if (process.platform !== "darwin" || process.arch !== "arm64")
		throw new Error("--instructions requires an arm64 macOS host");

	const cache = path.join(repositoryRoot, ".cache");
	mkdirSync(cache, { recursive: true });
	const scratch = mkdtempSync(path.join(cache, "compiler-stage-counter-"));
	try {
		const addon = path.join(scratch, "instructions.node");
		const headers = path.resolve(process.execPath, "../../include/node");
		execFileSync(
			"cc",
			[
				"-O2",
				"-bundle",
				"-undefined",
				"dynamic_lookup",
				"-I",
				headers,
				path.join(import.meta.dirname, "instructions.c"),
				"-o",
				addon,
			],
			{ stdio: "inherit", env: { ...process.env, TMPDIR: scratch } },
		);
		const read = createRequire(import.meta.url)(addon) as () => number;
		read();
		return read;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

class Stages implements StageProfile {
	readonly totals = new Map<string, number>();
	readonly #prefix: string;
	constructor(prefix: string, totals?: Map<string, number>) {
		this.#prefix = prefix;
		if (totals) this.totals = totals;
	}
	now(): number {
		return readCounter();
	}
	add(stage: string, delta: number): void {
		const key = `${this.#prefix}.${stage}`;
		this.totals.set(key, (this.totals.get(key) ?? 0) + delta);
	}
}

/** Median stage costs of compiling one generated function `REPEATS` times. */
function measure(text: string): { stages: Record<string, number>; operations: number } {
	const runs: Array<Map<string, number>> = [];
	let operations = 0;
	for (let repeat = 0; repeat < REPEATS; repeat++) {
		const totals = new Map<string, number>();
		const module = analyzeModule("f.js", "dependency", text, {
			digest,
			profile: new Stages("analyze", totals),
		});
		const summary = module.outline.families[0]!;
		operations = summary.operations;
		emitFamily(
			module,
			summary.name,
			familyInputs(module.outline, summary, false)!.inputs,
			TARGET,
			new Stages("emit", totals),
		);
		runs.push(totals);
	}
	const stages: Record<string, number> = {};
	for (const stage of runs[0]!.keys()) {
		const values = runs.map((run) => run.get(stage) ?? 0).sort((a, b) => a - b);
		stages[stage] = values[Math.floor(values.length / 2)]!;
	}
	return { stages, operations };
}

// Operations per statement, so a legacy size maps to a statement count.
const perStatement =
	options["operations-per-statement"] === undefined
		? operationsOf(generated(300)) / 300
		: Number(options["operations-per-statement"]);
if (!Number.isFinite(perStatement) || perStatement <= 0)
	throw new Error("--operations-per-statement must be a positive finite number");
const statementsFor = (size: number) => Math.max(1, Math.round(size / perStatement));

const next = random(Number(options.seed));
const sample = Array.from(
	{ length: SAMPLE },
	() => sizes[Math.floor(next() * sizes.length)]!,
);
const sorted = [...sizes].sort((a, b) => a - b);
const percentile = (p: number) =>
	sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
const marks = {
	p10: percentile(0.1),
	p50: percentile(0.5),
	p90: percentile(0.9),
	p99: percentile(0.99),
	max: sorted.at(-1)!,
};

if (options["dry-run"]) {
	console.log(JSON.stringify({ perStatement, marks, sample: sample.slice(0, 20) }));
	process.exit(0);
}

const readCounter = options.instructions ? readInstructions() : () => performance.now();
const metric = options.instructions ? "instructions" : "milliseconds";

// One untimed pass compiles every code path the measured passes take.
for (const size of [...new Set(sample)].slice(0, 50))
	measure(generated(statementsFor(size)));

const manifest = captureRunManifest("compiler-stages", {
	sample: SAMPLE,
	repeats: REPEATS,
	seed: Number(options.seed),
	operationsPerStatement: perStatement,
	metric,
});

const rows: Array<{
	legacyOperations: number;
	operations: number;
	stages: Record<string, number>;
}> = [];
for (const size of sample) {
	const { stages, operations } = measure(generated(statementsFor(size)));
	rows.push({ legacyOperations: size, operations, stages });
}
const marked = Object.fromEntries(
	Object.entries(marks).map(([name, size]) => {
		const { stages, operations } = measure(generated(statementsFor(size)));
		return [name, { legacyOperations: size, operations, stages }];
	}),
);

const stageNames = [...new Set(rows.flatMap((row) => Object.keys(row.stages)))];
const totalOf = (stages: Record<string, number>) =>
	Object.values(stages).reduce((sum, value) => sum + value, 0);
const mean = Object.fromEntries(
	stageNames.map((stage) => [
		stage,
		rows.reduce((sum, row) => sum + (row.stages[stage] ?? 0), 0) / rows.length,
	]),
);
const meanTotal = totalOf(mean);
const projected = (scale: number) =>
	Object.fromEntries(
		stageNames.map((stage) => [stage, (mean[stage]! * sizes.length) / scale]),
	);
const projection = options.instructions
	? {
			functions: sizes.length,
			serialInstructions: meanTotal * sizes.length,
			byStageInstructions: projected(1),
		}
	: {
			functions: sizes.length,
			serialSeconds: (meanTotal * sizes.length) / 1000,
			byStageSeconds: projected(1000),
		};

writeResult(manifest, {
	marks: marked,
	...(options.instructions ? { meanInstructions: mean } : { meanMs: mean }),
	projection,
	rows,
});

const format = (value: number) =>
	options.instructions
		? value.toFixed(0).padStart(13)
		: (value * 1000).toFixed(1).padStart(13);
console.log(
	`stage (${options.instructions ? "instructions" : "us"})`.padEnd(22) +
		Object.keys(marked)
			.map((name) => name.padStart(13))
			.join(""),
);
for (const stage of stageNames) {
	console.log(
		`${stage.padEnd(22)}${Object.values(marked)
			.map((row) => format(row.stages[stage] ?? 0))
			.join("")}`,
	);
}
console.log(
	`${"total".padEnd(22)}${Object.values(marked)
		.map((row) => format(totalOf(row.stages)))
		.join("")}`,
);
console.log(
	`${"operations".padEnd(22)}${Object.values(marked)
		.map((row) => String(row.operations).padStart(13))
		.join("")}`,
);
console.log(
	options.instructions
		? `sample mean ${meanTotal.toFixed(0)} instructions per function; ${sizes.length} functions -> ${(meanTotal * sizes.length).toFixed(0)} instructions serial`
		: `sample mean ${(meanTotal * 1000).toFixed(1)} us per function; ${sizes.length} functions -> ${((meanTotal * sizes.length) / 1000).toFixed(2)} s serial`,
);
