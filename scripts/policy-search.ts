import { randomUUID } from "node:crypto";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { hostname, release } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { nativeBuildEnvironmentFingerprint } from "../src/native-build-context.ts";
import { exportSource } from "./bench-quick.ts";
import { command, OutputMismatchError } from "./policy-search-process.ts";
import {
	digest,
	measureWorkloads,
	prepareWorkloads,
	workloads,
	buildWebsiteAssets,
	websiteAssetsDigest,
} from "./policy-search-workloads.ts";
import type {
	CompileSample,
	WorkloadContext,
	WorkloadSamples,
	WorkloadSet,
} from "./policy-search-workloads.ts";
import { cleanTestEnvironment } from "./test-environment.ts";

const root = path.resolve(import.meta.dirname, "..");
const archive = path.join(root, ".cache/policy-search");
const store = path.join(archive, ".store");
const reportSchema = 2;
const help = `npm run bench:policy -- evaluate [--overlay src/path.ts=FILE]... --set training|holdout --output .cache/policy-search/ID
npm run bench:policy -- front
npm run bench:policy -- judge --member ID [--member ID]... [--output .cache/policy-search/ID]

An empty overlay measures the base. The base builds three times per workload.
Each side records the first launch and measures --samples N repeat launches
(default 3) of one binary. All commands accept --base REF (default HEAD) and
--plan=json. Only training reports enter the Pareto archive.`;

interface Overlay {
	target: string;
	digest: string;
}

interface Context {
	base: string;
	env: NodeJS.ProcessEnv;
	identity: string;
	host: {
		machine: string;
		platform: string;
		kernel: string;
		node: string;
		nativeEnvironment: string;
		tools: Record<string, string>;
	};
	runtimeSamples: number;
	set: WorkloadSet;
	websiteAssets?: WebsiteAssets;
}

interface WebsiteAssets {
	directory: string;
	digest: string;
	revision: string;
}

type Metric = keyof Metrics;
interface Metrics extends CompileSample {
	runtimeInstructions: number;
	peakMemoryBytes: number;
	runtimeWallMs: number;
}

interface Spread {
	min: number;
	median: number;
	max: number;
	spread: number;
	spreadPercent: number;
}

interface WorkloadReport extends WorkloadSamples {
	metrics: Metrics;
	noise?: Record<Metric, Spread>;
	outputMatchesOracle: boolean;
	generatedCMatchesHead?: boolean;
	deltaPercent: Metrics;
}

interface Evaluation {
	schema: typeof reportSchema;
	id: string;
	set: WorkloadSet;
	base: string;
	identity: string;
	host: Context["host"];
	runtimeSamples: number;
	overlays: Array<Overlay>;
	status: "valid" | "invalid" | "failed";
	workloads: Array<WorkloadReport>;
	baseline: string;
	assetDigest?: string;
	assetRevision?: string;
	wallMs: number;
	measuredInstructions: number;
	error?: string;
}

const objectives = [
	"runtimeInstructions",
	"compileInstructions",
	"textBytes",
	"peakMemoryBytes",
] as const;
type Objectives = Record<(typeof objectives)[number], number>;

function median(values: Array<number>): number {
	const sorted = [...values].sort((a, b) => a - b);
	return (
		(sorted[Math.floor((sorted.length - 1) / 2)]! +
			sorted[Math.floor(sorted.length / 2)]!) /
		2
	);
}

function spread(values: Array<number>): Spread {
	const min = Math.min(...values);
	const max = Math.max(...values);
	const middle = median(values);
	return {
		min,
		median: middle,
		max,
		spread: max - min,
		spreadPercent: ((max - min) / middle) * 100,
	};
}

function summarize(samples: WorkloadSamples, baseline?: WorkloadReport): WorkloadReport {
	const { id, compile, firstLaunch, runtime } = samples;
	const launches = [firstLaunch, ...runtime];
	const metricSamples = {
		nodeInstructions: compile.map((sample) => sample.nodeInstructions),
		clangInstructions: compile.map((sample) => sample.clangInstructions),
		linkInstructions: compile.map((sample) => sample.linkInstructions),
		compileInstructions: compile.map((sample) => sample.compileInstructions),
		generatedCBytes: compile.map((sample) => sample.generatedCBytes),
		textBytes: compile.map((sample) => sample.textBytes),
		wallMs: compile.map((sample) => sample.wallMs),
		runtimeInstructions: runtime.map((sample) => sample.instructions),
		peakMemoryBytes: runtime.map((sample) => sample.peakMemoryBytes),
		runtimeWallMs: runtime.map((sample) => sample.wallMs),
	} satisfies Record<Metric, Array<number>>;
	const series = Object.entries(metricSamples) as Array<[Metric, Array<number>]>;
	const metrics = Object.fromEntries(
		series.map(([key, values]) => [key, median(values)]),
	) as unknown as Metrics;
	const oracleDigest =
		samples.oracleDigest ?? baseline?.oracleDigest ?? firstLaunch.outputDigest;
	return {
		...samples,
		oracleDigest,
		metrics,
		outputMatchesOracle: launches.every((sample) => sample.outputDigest === oracleDigest),
		...(id === "self-compile" && baseline !== undefined
			? {
					generatedCMatchesHead: launches.every(
						(sample) => sample.generatedCDigest === baseline.firstLaunch.generatedCDigest,
					),
				}
			: {}),
		...(baseline === undefined
			? {
					noise: Object.fromEntries(
						series.map(([key, values]) => [key, spread(values)]),
					) as Record<Metric, Spread>,
				}
			: {}),
		deltaPercent: Object.fromEntries(
			series.map(([key]) => [
				key,
				baseline === undefined ? 0 : (metrics[key] / baseline.metrics[key] - 1) * 100,
			]),
		) as unknown as Metrics,
	};
}

function score(report: Evaluation): Objectives {
	return Object.fromEntries(
		objectives.map((metric) => [
			metric,
			Math.expm1(
				report.workloads.reduce(
					(total, workload) => total + Math.log1p(workload.deltaPercent[metric] / 100),
					0,
				) / report.workloads.length,
			) * 100,
		]),
	) as Objectives;
}

function saveReport(file: string, report: unknown, exclusive = false): boolean {
	mkdirSync(path.dirname(file), { recursive: true });
	const temporary = path.join(path.dirname(file), `.report-${randomUUID()}.tmp`);
	try {
		writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
		if (exclusive) {
			try {
				linkSync(temporary, file);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
				return false;
			}
		} else renameSync(temporary, file);
		return true;
	} finally {
		rmSync(temporary, { force: true });
	}
}

function readReport(file: string): Evaluation {
	const report = JSON.parse(readFileSync(file, "utf8")) as Evaluation;
	if (report.schema !== reportSchema)
		throw new Error(
			`Unsupported policy report schema in ${file}. Use a new --output directory.`,
		);
	return report;
}

function resultFile(context: Context, id: string): string {
	return path.join(store, context.set, context.identity, id, "report.json");
}

function idFor(overlays: Array<Overlay>): string {
	return overlays.length === 0 ? "base" : digest(JSON.stringify(overlays));
}

function createContext(set: WorkloadSet, runtimeSamples: number, base: string): Context {
	if (process.platform !== "darwin")
		throw new Error("Policy counters require macOS /usr/bin/time -l");
	const allEnv = cleanTestEnvironment();
	const env: NodeJS.ProcessEnv = {
		...allEnv,
		LC_ALL: "C",
		MALIGATOR_SITE_CONTAINER: "0",
		MALIGATOR_CACHE_MAINTENANCE: "off",
		MAL_BUILD_JOBS: "4",
		POLICY_CLANG: command("/usr/bin/xcrun", ["--find", "clang"]),
		POLICY_CLANGXX: command("/usr/bin/xcrun", ["--find", "clang++"]),
		POLICY_LD: command("/usr/bin/xcrun", ["--find", "ld"]),
		SDKROOT: command("/usr/bin/xcrun", ["--show-sdk-path"]),
	};
	const rustToolchainFile = command(
		"git",
		["show", `${base}:runtime/rust/rust-toolchain.toml`],
		root,
	);
	const rustChannel =
		env.RUSTUP_TOOLCHAIN ?? /^channel\s*=\s*"([^"]+)"/m.exec(rustToolchainFile)?.[1];
	if (rustChannel === undefined)
		throw new Error("The base did not specify a Rust toolchain");
	const rustTool = (tool: string) =>
		command("rustup", ["which", "--toolchain", rustChannel, tool]);
	const tools: Record<string, string> = {
		clang: command(env.POLICY_CLANG!, ["--version"]),
		clangxx: command(env.POLICY_CLANGXX!, ["--version"]),
		ld: command(env.POLICY_LD!, ["-version_details"]),
		rustc: command(rustTool("rustc"), ["--version", "--verbose"]),
		cargo: command(rustTool("cargo"), ["--version"]),
		sdk: command("/usr/bin/xcrun", ["--show-sdk-build-version"]),
	};
	const host = {
		machine: hostname(),
		platform: `${process.platform}-${process.arch}`,
		kernel: release(),
		node: process.version,
		nativeEnvironment: nativeBuildEnvironmentFingerprint(env),
		tools,
	};
	const runner = [
		"scripts/bench-quick.ts",
		"scripts/policy-search.ts",
		"scripts/policy-search-process.ts",
		"scripts/policy-search-workloads.ts",
		"bench/policy-search/website.ts",
		"bench/policy-search/native-tool.sh",
	].map((file) => digest(readFileSync(path.join(root, file))));
	const identity = digest(JSON.stringify({ base, host, runner, runtimeSamples, set }));
	return { base, env, identity, host, runtimeSamples, set };
}

async function prepareHoldoutContext(
	context: Context,
	output: string,
	abort: AbortSignal,
): Promise<void> {
	const assetRoot = path.join(archive, "website-assets");
	const index = path.join(assetRoot, "current.json");
	mkdirSync(assetRoot, { recursive: true });
	if (!existsSync(index)) {
		const wasi = context.env.WASI_SDK_PATH;
		if (wasi === undefined || wasi === "")
			throw new Error("Preparing the website assets needs WASI_SDK_PATH");
		const scratch = mkdtempSync(path.join(archive, ".website-"));
		const logs = path.join(output, "website-assets-logs", String(process.pid));
		mkdirSync(logs, { recursive: true });
		try {
			const revision = command("git", ["rev-parse", "HEAD"], root);
			const source = exportSource(revision, path.join(scratch, "source"));
			const prepared = path.join(scratch, "assets");
			await buildWebsiteAssets(
				root,
				source,
				revision,
				prepared,
				logs,
				{
					...context.env,
					WASI_SDK_PATH: path.resolve(wasi),
					MALIGATOR_CACHE_DIR: path.join(scratch, "cache"),
				},
				abort,
			);
			const contentDigest = websiteAssetsDigest(prepared);
			try {
				renameSync(prepared, path.join(assetRoot, contentDigest));
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
			}
			saveReport(index, { digest: contentDigest, revision }, true);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	}
	const { digest: contentDigest, revision } = JSON.parse(
		readFileSync(index, "utf8"),
	) as Omit<WebsiteAssets, "directory">;
	if (!/^[a-f0-9]{64}$/.test(contentDigest) || !/^[a-f0-9]{40}$/.test(revision))
		throw new Error(`Invalid frozen site asset index: ${index}`);
	const directory = path.join(assetRoot, contentDigest);
	if (websiteAssetsDigest(directory) !== contentDigest)
		throw new Error("Frozen website assets changed");
	context.websiteAssets = { directory, digest: contentDigest, revision };
	context.identity = digest(JSON.stringify([context.identity, contentDigest]));
}

function overlayPath(contentDigest: string): string {
	return path.join(store, "overlays", contentDigest);
}

function readOverlays(specifications: Array<string>): Array<Overlay> {
	const targets = new Set<string>();
	const overlays = specifications.map((specification) => {
		const separator = specification.indexOf("=");
		const target = specification.slice(0, separator);
		// Frozen inputs must come from HEAD even if the caller overlays its compiler.
		if (
			separator < 0 ||
			!/^src\/[\w./-]+\.[cm]?ts$/.test(target) ||
			target.split("/").some((part) => part === "" || part === "." || part === "..") ||
			targets.has(target)
		)
			throw new Error(`Expected a unique compiler source overlay, got ${specification}`);
		targets.add(target);
		const bytes = readFileSync(specification.slice(separator + 1));
		const contentDigest = digest(bytes);
		const file = overlayPath(contentDigest);
		mkdirSync(path.dirname(file), { recursive: true });
		const temporary = `${file}-${randomUUID()}.tmp`;
		try {
			writeFileSync(temporary, bytes, { flag: "wx" });
			try {
				linkSync(temporary, file);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		} finally {
			rmSync(temporary, { force: true });
		}
		return { target, digest: contentDigest };
	});
	return overlays.sort((left, right) => left.target.localeCompare(right.target));
}

function materialize(overlays: Array<Overlay>, revision: string): void {
	for (const overlay of overlays) {
		const target = path.join(revision, overlay.target);
		const bytes = readFileSync(overlayPath(overlay.digest));
		if (digest(bytes) !== overlay.digest)
			throw new Error(`Invalid stored overlay: ${overlay.digest}`);
		if (!existsSync(target) || !lstatSync(target).isFile())
			throw new Error(`Overlay must replace a tracked file: ${overlay.target}`);
		writeFileSync(target, bytes);
	}
}

async function evaluate(
	context: Context,
	overlays: Array<Overlay>,
	output: string,
	abort: AbortSignal,
): Promise<Evaluation> {
	const start = performance.now();
	const id = idFor(overlays);
	const cached = resultFile(context, id);
	const baseline = resultFile(context, "base");
	if (existsSync(cached)) return readReport(cached);
	const report: Evaluation = {
		schema: reportSchema,
		id,
		set: context.set,
		base: context.base,
		identity: context.identity,
		host: context.host,
		runtimeSamples: context.runtimeSamples,
		overlays,
		status: "failed",
		workloads: [],
		baseline,
		wallMs: 0,
		measuredInstructions: 0,
		assetDigest: context.websiteAssets?.digest,
		assetRevision: context.websiteAssets?.revision,
		error: undefined,
	};
	const logs = path.join(output, "logs", String(process.pid));
	mkdirSync(logs, { recursive: true });
	const scratch = mkdtempSync(path.join(archive, ".work-"));
	try {
		let control =
			id !== "base" && existsSync(baseline) ? readReport(baseline) : undefined;
		const revision = exportSource(
			context.base,
			path.join(scratch, id === "base" ? "revision" : "overlaid"),
		);
		materialize(overlays, revision);
		const revisions =
			id === "base"
				? { base: revision }
				: {
						candidate: revision,
						...(control === undefined
							? { base: exportSource(context.base, path.join(scratch, "revision")) }
							: {}),
					};
		const frozen =
			context.set === "holdout"
				? exportSource(context.base, path.join(scratch, "frozen"))
				: revision;
		const workloadContext: WorkloadContext = {
			...context,
			root,
			frozen,
			scratch,
			logs,
			abort,
		};
		const prepared = await prepareWorkloads(workloadContext);
		const measured = await measureWorkloads(
			workloadContext,
			revisions,
			prepared,
			context.runtimeSamples,
		);
		if (id !== "base" && control === undefined) {
			control = {
				...report,
				id: "base",
				overlays: [],
				workloads: measured.base.map((samples) => summarize(samples)),
			};
			finishReport(control, start);
			if (control.status !== "valid") {
				saveReport(path.join(output, "base-report.json"), control);
				throw new Error(
					`Base output failed repeatability checks; see ${output}/base-report.json`,
				);
			}
			if (!saveReport(baseline, control, true)) {
				// A concurrent evaluation can publish the shared base while these launches are paired.
				report.baseline = path.join(path.dirname(cached), `base-${randomUUID()}.json`);
				control.baseline = report.baseline;
				saveReport(report.baseline, control, true);
			}
		}
		report.workloads = measured[id === "base" ? "base" : "candidate"].map((samples) =>
			summarize(
				samples,
				control?.workloads.find((workload) => workload.id === samples.id),
			),
		);
		finishReport(report, start);
		if (id !== "base" || report.status === "valid") {
			saveReport(cached, report, true);
			return readReport(cached);
		}
	} catch (error) {
		report.error = error instanceof Error ? error.message : String(error);
		report.wallMs = performance.now() - start;
		if (error instanceof OutputMismatchError) {
			report.status = "invalid";
			if (id !== "base" && existsSync(baseline)) saveReport(cached, report, true);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	return report;
}

function finishReport(report: Evaluation, start: number): void {
	report.status = report.workloads.every((result) => result.outputMatchesOracle)
		? "valid"
		: "invalid";
	report.wallMs = performance.now() - start;
	report.measuredInstructions = report.workloads.reduce(
		(total, result) =>
			total +
			result.compile.reduce((sum, sample) => sum + sample.compileInstructions, 0) +
			result.firstLaunch.instructions +
			result.runtime.reduce((sum, sample) => sum + sample.instructions, 0),
		0,
	);
}

function members(context: Context): Array<Evaluation> {
	const directory = path.join(store, "training", context.identity);
	if (!existsSync(directory)) return [];
	return readdirSync(directory)
		.sort()
		.flatMap((id) => {
			const report = path.join(directory, id, "report.json");
			return existsSync(report) ? [readReport(report)] : [];
		})
		.filter((report) => report.status === "valid");
}

function frontier(reports: Array<Evaluation>) {
	const scores = reports.map((report) => ({
		id: report.id,
		deltaPercent: score(report),
	}));
	return scores.filter(
		(candidate) =>
			!scores.some(
				(other) =>
					objectives.every(
						(key) => other.deltaPercent[key] <= candidate.deltaPercent[key],
					) &&
					objectives.some((key) => other.deltaPercent[key] < candidate.deltaPercent[key]),
			),
	);
}

function outputDirectory(value: string | undefined): string {
	const directory = path.resolve(
		value ?? path.join(archive, `judge-${Date.now()}-${process.pid}`),
	);
	if (
		path.dirname(directory) !== archive ||
		!/^[\w-][\w.-]*$/.test(path.basename(directory))
	)
		throw new Error(
			"--output must be an evaluation directory under .cache/policy-search",
		);
	if (existsSync(directory) && !lstatSync(directory).isDirectory())
		throw new Error(`Invalid report directory: ${directory}`);
	return directory;
}

function assertReportSlot(file: string, context: Context, id: string): void {
	if (!existsSync(file)) return;
	const previous = readReport(file);
	if (previous.identity !== context.identity || previous.id !== id)
		throw new Error(`Report directory already belongs to another evaluation: ${file}`);
}

function publishEvaluation(file: string, context: Context, report: Evaluation): void {
	const exists = existsSync(file);
	if (exists) assertReportSlot(file, context, report.id);
	saveReport(file, report, !exists);
	assertReportSlot(file, context, report.id);
}

async function main(): Promise<void> {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			overlay: { type: "string", multiple: true, default: [] },
			set: { type: "string" },
			base: { type: "string", default: "HEAD" },
			output: { type: "string" },
			samples: { type: "string", default: "3" },
			member: { type: "string", multiple: true, default: [] },
			help: { type: "boolean", short: "h" },
			plan: { type: "string" },
		},
	});
	if (values.help || positionals.length === 0) {
		console.log(help);
		return;
	}
	const [mode, ...extra] = positionals;
	const samples = Number(values.samples);
	const set = values.set;
	if (!Number.isInteger(samples) || samples < 1 || samples > 15)
		throw new Error("--samples must be 1..15");
	if (
		extra.length > 0 ||
		(values.plan !== undefined && values.plan !== "json") ||
		(mode === "evaluate" &&
			((set !== "training" && set !== "holdout") ||
				values.output === undefined ||
				values.member.length !== 0)) ||
		(mode === "front" &&
			(set !== undefined ||
				values.overlay.length > 0 ||
				values.output !== undefined ||
				values.member.length !== 0)) ||
		(mode === "judge" &&
			(set !== undefined || values.overlay.length > 0 || values.member.length === 0)) ||
		(mode !== "evaluate" && mode !== "front" && mode !== "judge")
	)
		throw new Error(help);
	const base = command(
		"git",
		["rev-parse", "--verify", "--end-of-options", `${values.base}^{commit}`],
		root,
	);
	if (values.plan === "json") {
		console.log(
			JSON.stringify(
				{
					mode,
					base,
					samples,
					workloads:
						mode === "evaluate"
							? workloads[set as WorkloadSet]
							: mode === "judge"
								? workloads.holdout
								: [],
					baseColdBuildsPerWorkload: mode === "front" ? 0 : 3,
					candidateColdBuildsPerWorkload:
						mode === "front" || (mode === "evaluate" && values.overlay.length === 0)
							? 0
							: 1,
					runtime:
						mode === "front"
							? undefined
							: { binariesPerSide: 1, firstLaunches: 1, repeatLaunches: samples },
					archive: "training only",
				},
				null,
				2,
			),
		);
		return;
	}
	const controller = new AbortController();
	const stop = () => controller.abort(new Error("Policy evaluation interrupted"));
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	try {
		if (mode === "evaluate") {
			const context = createContext(set as WorkloadSet, samples, base);
			const output = outputDirectory(values.output);
			if (context.set === "holdout")
				await prepareHoldoutContext(context, output, controller.signal);
			const overlays = readOverlays(values.overlay);
			const file = path.join(output, "report.json");
			assertReportSlot(file, context, idFor(overlays));
			const report = await evaluate(context, overlays, output, controller.signal);
			publishEvaluation(file, context, report);
			console.log(file);
			if (report.status !== "valid") {
				if (report.error !== undefined) console.error(report.error);
				process.exitCode = 2;
			}
		} else {
			const training = createContext("training", samples, base);
			const reports = members(training);
			if (mode === "front") {
				console.log(
					JSON.stringify(
						{
							base: training.base,
							identity: training.identity,
							members: frontier(reports),
						},
						null,
						2,
					),
				);
				return;
			}
			const selected = [...new Set(values.member)].map((id) => {
				const report = reports.find((candidate) => candidate.id === id);
				if (report === undefined)
					throw new Error(
						`No valid training member ${id} for ${base} and this measurement configuration`,
					);
				return report;
			});
			const holdout = createContext("holdout", samples, selected[0]!.base);
			const output = outputDirectory(values.output);
			const summary = path.join(output, "report.json");
			if (existsSync(summary) && readReport(summary).id !== undefined)
				throw new Error(`Report directory already belongs to an evaluation: ${summary}`);
			await prepareHoldoutContext(holdout, output, controller.signal);
			const results: Array<Evaluation> = [];
			for (const member of selected) {
				const directory = path.join(output, member.id);
				const file = path.join(directory, "report.json");
				assertReportSlot(file, holdout, member.id);
				const report = await evaluate(
					holdout,
					member.overlays,
					directory,
					controller.signal,
				);
				publishEvaluation(file, holdout, report);
				results.push(report);
			}
			saveReport(summary, {
				schema: reportSchema,
				base: holdout.base,
				baseline: resultFile(holdout, "base"),
				members: results.map((report) => ({
					id: report.id,
					status: report.status,
					error: report.error,
					report: path.join(output, report.id, "report.json"),
					baseline: report.baseline,
					workloads: report.workloads.map((workload) => ({
						id: workload.id,
						deltaPercent: workload.deltaPercent,
					})),
				})),
			});
			console.log(summary);
			if (results.some((report) => report.status !== "valid")) process.exitCode = 2;
		}
	} finally {
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stop);
	}
}

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 2;
}
