// Compares the runtime job policies on cold seed-pack preparations: identical cold
// inputs, isolated empty caches at one physical path, alternating pairs (E2).
// usage: nice -n 15 node bench/poc/bootstrap/compare.ts [--pairs 5] [--max-pairs 15]
//   [--noise 2] [--jobs <MAL_BUILD_JOBS>] [--candidate-jobs <MAL_BUILD_JOBS>]
//   [--overlay <path>]... [--patch <file>]... [--trace <directory>]
// --candidate-jobs gives the shared policy its own limit, so it can run as many jobs
// as the oversubscribed control actually does.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import {
	extractTree,
	linkDependencies,
	provision,
	requireSuccess,
	sandboxProfile,
	timed,
} from "../../../scripts/bootstrap-check.ts";
import type { PackReport } from "../../../scripts/bootstrap-check.ts";
import type { RuntimeJobPolicy } from "../../../src/runtime-build.ts";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	writeResult,
} from "../manifest.ts";

const BASELINE: RuntimeJobPolicy = "oversubscribed";
const CANDIDATE: RuntimeJobPolicy = "shared";

const { values } = parseArgs({
	options: {
		pairs: { type: "string", default: "5" },
		"max-pairs": { type: "string", default: "15" },
		noise: { type: "string", default: "2" },
		jobs: { type: "string" },
		"candidate-jobs": { type: "string" },
		overlay: { type: "string", multiple: true, default: [] },
		patch: { type: "string", multiple: true, default: [] },
		trace: { type: "string" },
	},
});
const minPairs = Number(values.pairs);
const maxPairs = Math.max(minPairs, Number(values["max-pairs"]));
const noisePairs = Number(values.noise);

interface Sample {
	readonly policy: RuntimeJobPolicy;
	readonly startedAt: string;
	/** `os.loadavg()` right before the run: 1, 5 and 15 minutes. */
	readonly load: ReadonlyArray<number>;
	readonly wallMs: number;
	readonly cpuMs: number;
	/** The largest single process of the preparation, as `getrusage` reports it. */
	readonly peakRssBytes: number;
	readonly runtimeArtifactsMs: number;
	/** When the C branch published its archives, from the start of preparation. */
	readonly cEndMs: number;
	/** When Cargo's library was published. */
	readonly rustEndMs: number;
	readonly cCompileMs: number;
	readonly identity: string;
	/** SHA-256 of each runtime input the identity covers, as the pack records them. */
	readonly inputs: Readonly<Record<string, string>>;
	/** SHA-256 of each pack file. */
	readonly files: Readonly<Record<string, string>>;
	/** The sum of the preparation's process RSS, sampled; traced runs only. */
	readonly aggregatePeakRssBytes?: number;
}

const sha256 = (file: string) =>
	createHash("sha256").update(readFileSync(file)).digest("hex");

const root = mkdtempSync(
	path.join(realpathSync(os.tmpdir()), "maligator-bootstrap-compare-"),
);
const tree = path.join(root, "tree");
const scratch = path.join(root, "run");
const node = path.join(scratch, "tools", "node");

function prepareTree(): Record<string, string> {
	const revision = execFileSync("/usr/bin/git", ["rev-parse", "HEAD^{tree}"], {
		cwd: repositoryRoot,
		encoding: "utf8",
	}).trim();
	extractTree(revision, tree, path.join(root, "source.tar"));
	const overlays: Record<string, string> = {};
	for (const file of values.overlay) {
		copyFileSync(path.join(repositoryRoot, file), path.join(tree, file));
		overlays[file] = sha256(path.join(tree, file));
	}
	for (const patch of values.patch) {
		execFileSync("/usr/bin/git", ["apply", path.resolve(patch)], { cwd: tree });
		overlays[`patch:${patch}`] = sha256(path.resolve(patch));
	}
	linkDependencies(tree);
	return overlays;
}

function phaseEnd(report: PackReport, phase: string): number {
	const event = report.buildPhases.findLast((entry) => entry.phase === phase);
	if (event === undefined) throw new Error(`the preparation reported no ${phase} phase`);
	return event.endMs;
}

/** Sums the RSS of `ancestor`'s descendants, except `exclude`, from `ps` snapshots. */
function aggregatePeakRss(log: string, ancestor: number, exclude: number): number {
	let peak = 0;
	for (const snapshot of log.split("--\n")) {
		const parents = new Map<number, number>();
		const rss = new Map<number, number>();
		for (const line of snapshot.trim().split("\n")) {
			const [pid, ppid, kib] = line.trim().split(/\s+/).map(Number);
			if (pid === undefined || ppid === undefined || kib === undefined) continue;
			parents.set(pid, ppid);
			rss.set(pid, kib * 1024);
		}
		let total = 0;
		for (const [pid, bytes] of rss) {
			let at: number | undefined = pid;
			let inside = false;
			while (at !== undefined && at > 1) {
				if (at === exclude) break;
				if (at === ancestor && pid !== ancestor) inside = true;
				at = parents.get(at);
			}
			if (inside) total += bytes;
		}
		peak = Math.max(peak, total);
	}
	return peak;
}

function sample(policy: RuntimeJobPolicy, traceDirectory?: string): Sample {
	rmSync(scratch, { recursive: true, force: true });
	mkdirSync(scratch);
	const env = provision(tree, scratch);
	const jobs = (policy === CANDIDATE && values["candidate-jobs"]) || values.jobs;
	if (jobs !== undefined) env.MAL_BUILD_JOBS = jobs;
	if (traceDirectory !== undefined) {
		// Cargo's unstable build analysis logs every unit's start and end to its home.
		Object.assign(env, {
			__CARGO_TEST_CHANNEL_OVERRIDE_DO_NOT_USE_THIS: "nightly",
			CARGO_UNSTABLE_BUILD_ANALYSIS: "true",
			CARGO_BUILD_ANALYSIS_ENABLED: "true",
		});
	}
	const store = path.join(scratch, "packs");
	const load = os.loadavg().map((value) => Math.round(value * 100) / 100);
	const startedAt = new Date().toISOString();
	// The timed run blocks this process, so the sampler writes to a file, not a pipe.
	const samples = path.join(root, "rss-samples.txt");
	const samplerOutput = traceDirectory === undefined ? undefined : openSync(samples, "w");
	const sampler =
		samplerOutput === undefined
			? undefined
			: spawn(
					"/bin/sh",
					["-c", "while :; do /bin/ps -A -o pid=,ppid=,rss=; echo --; sleep 0.2; done"],
					{ stdio: ["ignore", samplerOutput, "ignore"] },
				);
	const result = timed(tree, env, sandboxProfile(scratch), node, [
		"scripts/bootstrap-check.ts",
		"--prepare-pack",
		store,
		policy,
	]);
	sampler?.kill();
	if (samplerOutput !== undefined) closeSync(samplerOutput);
	requireSuccess(result, `${policy} preparation`);
	const report = JSON.parse(result.stdout) as PackReport;
	const { pack, packJson } = report.prepared;
	const directory = path.dirname(packJson);
	if (traceDirectory !== undefined) {
		mkdirSync(traceDirectory, { recursive: true });
		const logs = path.join(scratch, "cargo", "log");
		for (const entry of existsSync(logs) ? readdirSync(logs) : [])
			copyFileSync(
				path.join(logs, entry),
				path.join(traceDirectory, `${policy}-${entry}`),
			);
		cpSync(
			path.join(directory, "pack.json"),
			path.join(traceDirectory, `${policy}-pack.json`),
		);
	}
	return {
		policy,
		startedAt,
		load,
		wallMs: Math.round(result.wallMs),
		cpuMs: Math.round(result.userCpuMs + result.systemCpuMs),
		peakRssBytes: result.peakRssBytes,
		runtimeArtifactsMs: Math.round(report.prepared.phasesMs.runtimeArtifacts ?? 0),
		cEndMs: phaseEnd(report, "runtime local build"),
		rustEndMs: phaseEnd(report, "rust"),
		cCompileMs: Math.round(report.cCompile.wallMs),
		identity: pack.identity,
		inputs: pack.inputDigests,
		files: Object.fromEntries(pack.files.map((file) => [file.path, file.sha256])),
		...(sampler === undefined
			? {}
			: {
					aggregatePeakRssBytes: aggregatePeakRss(
						readFileSync(samples, "utf8"),
						process.pid,
						sampler.pid ?? -1,
					),
				}),
	};
}

const METRICS = [
	"wallMs",
	"cpuMs",
	"peakRssBytes",
	"runtimeArtifactsMs",
	"cEndMs",
	"rustEndMs",
] as const;

function median(values: ReadonlyArray<number>): number {
	const sorted = [...values].sort((left, right) => left - right);
	const middle = sorted.length >> 1;
	return sorted.length % 2 === 1
		? sorted[middle]!
		: (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function compare(baseline: ReadonlyArray<Sample>, candidate: ReadonlyArray<Sample>) {
	return Object.fromEntries(
		METRICS.map((metric) => {
			const left = baseline.map((entry) => entry[metric]);
			const right = candidate.map((entry) => entry[metric]);
			const summary = pairedSummary(left, right);
			const base = median(left);
			const percent = (value: number) => Math.round((value / base) * 10_000) / 100;
			return [
				metric,
				{
					baselineMedian: base,
					candidateMedian: median(right),
					...summary,
					deltaPercent: percent(summary.medianDelta),
					lowPercent: percent(summary.low),
					highPercent: percent(summary.high),
				},
			];
		}),
	);
}

function describe(entry: Sample): string {
	const seconds = (ms: number) => (ms / 1000).toFixed(1);
	return `${entry.policy.padEnd(14)} wall ${seconds(entry.wallMs)} s cpu ${seconds(entry.cpuMs)} s rss ${Math.round(entry.peakRssBytes / 2 ** 20)} MiB c ${seconds(entry.cEndMs)} s rust ${seconds(entry.rustEndMs)} s load ${entry.load.join(" ")}${entry.aggregatePeakRssBytes === undefined ? "" : ` sum-rss ${Math.round(entry.aggregatePeakRssBytes / 2 ** 20)} MiB`} ${entry.identity.slice(0, 12)}`;
}

const conclusive = (summary: { low: number; high: number }) =>
	summary.low > 0 || summary.high < 0;

try {
	const overlays = prepareTree();
	const manifest = captureRunManifest("bootstrap", {
		baseline: BASELINE,
		candidate: CANDIDATE,
		buildJobs: values.jobs ?? "default",
		candidateBuildJobs: values["candidate-jobs"] ?? values.jobs ?? "default",
		overlays,
		root,
	});
	const log = (line: string) =>
		process.stdout.write(`${new Date().toISOString()} ${line}\n`);
	if (values.trace !== undefined) {
		const traceDirectory = path.resolve(values.trace);
		const traced: Array<Sample> = [];
		for (const policy of [BASELINE, CANDIDATE]) {
			traced.push(sample(policy, traceDirectory));
			log(`trace ${describe(traced.at(-1)!)}`);
		}
		writeResult(manifest, { mode: "trace", samples: traced });
	} else {
		const noise: Array<[Sample, Sample]> = [];
		for (let pair = 0; pair < noisePairs; pair++) {
			const first = sample(BASELINE);
			log(`noise ${pair + 1}a ${describe(first)}`);
			const second = sample(BASELINE);
			log(`noise ${pair + 1}b ${describe(second)}`);
			noise.push([first, second]);
		}
		const baseline: Array<Sample> = [];
		const candidate: Array<Sample> = [];
		for (let pair = 0; pair < maxPairs; pair++) {
			// Alternating the order keeps a drift in load from favouring one policy.
			const order = pair % 2 === 0 ? [BASELINE, CANDIDATE] : [CANDIDATE, BASELINE];
			for (const policy of order) {
				const entry = sample(policy);
				(policy === BASELINE ? baseline : candidate).push(entry);
				log(`pair ${pair + 1} ${describe(entry)}`);
			}
			if (baseline.length < minPairs) continue;
			const wall = pairedSummary(
				baseline.map((entry) => entry.wallMs),
				candidate.map((entry) => entry.wallMs),
			);
			log(
				`after ${baseline.length} pairs: wall delta ${Math.round(wall.medianDelta)} ms [${Math.round(wall.low)}, ${Math.round(wall.high)}]`,
			);
			if (conclusive(wall)) break;
		}
		writeResult(manifest, {
			mode: "pairs",
			noise: {
				samples: noise,
				...(noise.length === 0
					? {}
					: {
							summary: compare(
								noise.map(([first]) => first),
								noise.map(([, second]) => second),
							),
						}),
			},
			baseline,
			candidate,
			summary: compare(baseline, candidate),
			identities: [
				...new Set(
					[...noise.flat(), ...baseline, ...candidate].map((entry) => entry.identity),
				),
			],
		});
	}
} finally {
	rmSync(root, { recursive: true, force: true });
}
