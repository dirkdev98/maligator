import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { RUNTIME_PACK_OVERRIDE } from "../src/application-build.ts";
import { performanceSourceIdentity } from "./bench-compare.ts";
import { materializePortfolioBaseline } from "./performance-portfolio.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const WORKLOADS = ["compiler-app", "app-batch"] as const;
type Workload = (typeof WORKLOADS)[number];
const SIDES = ["baseline", "candidate"] as const;
type Side = (typeof SIDES)[number];
type Pair = Readonly<Record<Side, { readonly wallMs: number }>>;

const HELP = `Usage: npm run bench:quick -- [options]

Screens this checkout against a baseline in about a minute, or longer when either
runtime still has to compile.

  compiler-app  The compiler on Node.js builds an Express application from nothing.
  app-batch     A production executable parses, groups and serializes a fixed dataset.

Options:
  --baseline REF|CHECKOUT  What to compare with (default: HEAD)
  --workload NAME          Select a workload; repeatable (default: both)
  --pairs N                Alternating pairs after one warmup per side (default: 3)
  --budget-seconds N       Stop after this long and exit 2 (default: 300)
  --output DIRECTORY       Where each workload's report goes (default: .cache/bench-quick/<run>)
  -h, --help               Show this help and exit
`;

const { values } = parseArgs({
	options: {
		baseline: { type: "string", default: "HEAD" },
		workload: { type: "string", multiple: true, default: [...WORKLOADS] },
		pairs: { type: "string", default: "3" },
		"budget-seconds": { type: "string", default: "300" },
		output: {
			type: "string",
			default: path.join(repositoryRoot, ".cache/bench-quick", String(Date.now())),
		},
		help: { type: "boolean", short: "h", default: false },
	},
});
if (values.help) {
	console.log(HELP);
	process.exit(0);
}

function positiveInteger(value: string, option: string): number {
	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 1)
		throw new Error(`${option} requires a positive integer`);
	return parsed;
}

const pairs = positiveInteger(values.pairs, "--pairs");
const budgetSeconds = positiveInteger(values["budget-seconds"], "--budget-seconds");
const workloads = values.workload.map((name): Workload => {
	const workload = WORKLOADS.find((known) => known === name);
	if (workload === undefined) throw new Error(`unknown workload: ${name}`);
	return workload;
});
const output = path.resolve(values.output);
const deadline = performance.now() + budgetSeconds * 1000;

class BudgetExhausted extends Error {}

// Each side links the pack of its own runtime.
const { [RUNTIME_PACK_OVERRIDE]: _pack, ...environment } = process.env;

function run(command: string, args: ReadonlyArray<string>, cwd: string) {
	const remaining = Math.floor(deadline - performance.now());
	if (remaining < 1) throw new BudgetExhausted(`${budgetSeconds} seconds have passed`);
	const startedAt = performance.now();
	const result = spawnSync(command, args, {
		cwd,
		encoding: "utf8",
		env: environment,
		timeout: remaining,
	});
	const wallMs = performance.now() - startedAt;
	if (result.error !== undefined) {
		if ("code" in result.error && result.error.code === "ETIMEDOUT")
			throw new BudgetExhausted(`${budgetSeconds} seconds have passed`);
		throw result.error;
	}
	if (result.status !== 0)
		throw new Error(
			`${path.basename(command)} ${args.join(" ")} failed (${result.signal ?? result.status}):\n${result.stderr}`,
		);
	return { stdout: result.stdout, wallMs };
}

const scratch = mkdtempSync(path.join(os.tmpdir(), "mal-bench-quick-"));

/** Builds `entry` of this checkout with the compiler of `side`, keeping nothing for later. */
function build(sources: Readonly<Record<Side, string>>, side: Side, entry: string) {
	const cwd = path.join(scratch, `${side}-project`);
	mkdirSync(cwd, { recursive: true });
	writeFileSync(path.join(cwd, "package.json"), "{}\n");
	const { stdout, wallMs } = run(
		process.execPath,
		[
			path.join(sources[side], "src/index.ts"),
			"build",
			path.join(repositoryRoot, entry),
			"--production",
			"--no-cache",
			"--name",
			path.parse(entry).name,
		],
		cwd,
	);
	return { executable: stdout.trim(), wallMs };
}

/** Prepares a workload and warms it up, and returns what takes one sample of a side. */
const prepare: Readonly<
	Record<Workload, (sources: Readonly<Record<Side, string>>) => (side: Side) => number>
> = {
	"compiler-app"(sources) {
		const compile = (side: Side) => {
			const { executable, wallMs } = build(
				sources,
				side,
				"bench/http/express-in-process.cjs",
			);
			const digest = createHash("sha256").update(readFileSync(executable)).digest("hex");
			return { digest, wallMs };
		};
		const expected = {
			baseline: compile("baseline").digest,
			candidate: compile("candidate").digest,
		};
		return (side) => {
			const { digest, wallMs } = compile(side);
			if (digest !== expected[side])
				throw new Error(`two ${side} builds of the same sources differ`);
			return wallMs;
		};
	},
	"app-batch"(sources) {
		const entry = "bench/quick/app-batch.mts";
		const input = path.join(scratch, "orders.json");
		writeFileSync(
			input,
			JSON.stringify(
				Array.from({ length: 2560 }, (_, id) => ({
					id,
					region: `region-${id % 7}`,
					category: `category-${(id * 13) % 11}`,
					quantity: (id % 9) + 1,
					price: ((id * 97) % 2000) + 1,
					cancelled: id % 17 === 0,
				})),
			),
		);
		const args = [input, "1000"];
		const reference = run(
			process.execPath,
			[path.join(repositoryRoot, entry), ...args],
			scratch,
		).stdout;
		const executables = {
			baseline: build(sources, "baseline", entry).executable,
			candidate: build(sources, "candidate", entry).executable,
		};
		const sample = (side: Side) => {
			const { stdout, wallMs } = run(executables[side], args, scratch);
			if (stdout !== reference)
				throw new Error(`the ${side} executable printed something else than Node.js`);
			return wallMs;
		};
		for (const side of SIDES) sample(side);
		return sample;
	},
};

function median(numbers: ReadonlyArray<number>): number {
	const sorted = [...numbers].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? (sorted[middle - 1]! + sorted[middle]!) / 2
		: sorted[middle]!;
}

/** Measures one workload and writes its report, also when it ends early. */
function measure(
	workload: Workload,
	sources: Readonly<Record<Side, string>>,
	identity: Readonly<Record<Side, unknown>>,
): boolean {
	const measured: Array<Pair> = [];
	const file = path.join(output, `${workload}.json`);
	const save = (status: string, error?: string) =>
		writeFileSync(
			file,
			`${JSON.stringify({ schema: 1, workload, status, complete: status === "complete", error, ...identity, pairs: measured }, null, "\t")}\n`,
		);
	try {
		const sample = prepare[workload](sources);
		for (let pair = 0; pair < pairs; pair++) {
			const wallMs = { baseline: 0, candidate: 0 };
			for (const side of pair % 2 === 0 ? SIDES : SIDES.toReversed())
				wallMs[side] = sample(side);
			measured.push({
				baseline: { wallMs: wallMs.baseline },
				candidate: { wallMs: wallMs.candidate },
			});
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		save(error instanceof BudgetExhausted ? "incomplete" : "failed", message);
		console.error(`${workload}: ${message}\n  ${file}`);
		return false;
	}
	save("complete");
	const wall = (side: Side) => median(measured.map((pair) => pair[side].wallMs));
	const ratio = median(
		measured.map(({ baseline, candidate }) => candidate.wallMs / baseline.wallMs),
	);
	console.log(
		`${workload}: baseline ${wall("baseline").toFixed(0)} ms, candidate ${wall("candidate").toFixed(0)} ms, ${ratio.toFixed(3)}x (median of ${pairs}, indicative)\n  ${file}`,
	);
	return true;
}

try {
	mkdirSync(output, { recursive: true });
	const sources = {
		baseline: existsSync(values.baseline)
			? path.resolve(values.baseline)
			: materializePortfolioBaseline(values.baseline, scratch),
		candidate: repositoryRoot,
	};
	const identity = {
		baseline: performanceSourceIdentity(sources.baseline),
		candidate: performanceSourceIdentity(sources.candidate),
	};
	const complete = workloads.map((workload) => measure(workload, sources, identity));
	if (complete.includes(false)) process.exitCode = 2;
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
