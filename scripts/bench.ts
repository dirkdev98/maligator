import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveBuildConfig } from "../src/build-config.ts";
import type { ResolvedBuildConfig } from "../src/build-config.ts";
import { CommandProgress } from "../src/command-progress.ts";
import { CompilerUnavailableError } from "../src/compiler-unavailable.ts";
import type {
	NativeBuildCommandResourceEvent,
	NativeBuildPhaseEvent,
} from "../src/native-build-context.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
} from "../src/test-harness.ts";
import { persistBenchmarkBaseline, readBenchmarkBaseline } from "./bench-baseline.ts";
import {
	runBenchmarkComparison,
	selectChangedBenchmarkLanes,
	selfCompileStages,
	performanceSourceIdentity,
} from "./bench-compare.ts";
import { waitForHttpPort } from "./bench-http-ordinary.ts";
import {
	formatOhaDuration,
	parseOhaOutput,
	planExpressHttpWorkload,
} from "./bench-http.ts";
import type { ExpressHttpWorkload, OhaMetrics } from "./bench-http.ts";

const BASELINE_FILE = "bench/baseline.json";
const JAVASCRIPT_WORKLOADS = {
	javascript: { fixture: "bench/javascript.mjs", id: "javascript-v1" },
	"javascript-v2": { fixture: "bench/javascript-v2.mjs", id: "javascript-v2" },
} as const;
type JavascriptLane = keyof typeof JAVASCRIPT_WORKLOADS;
const BENCHMARK_SCHEMA = 3;
const JAVASCRIPT_MODES = [
	"closed-compiled",
	"open-compiled",
	"closed-interpreted",
	"open-interpreted",
] as const;
type JavascriptMode = (typeof JAVASCRIPT_MODES)[number];
type JavascriptWorld = "closed" | "open";
type JavascriptBackend = "compiled" | "interpreted";

const CLOSED_CONFIG = resolveBuildConfig({});
const OPEN_CONFIG = resolveBuildConfig({
	engine: { primordials: "mutable", eval: true, realms: true },
});
const CLOSED_HTTP_CONFIG = resolveBuildConfig({});
const CLOSED_EXPRESS_CONFIG = resolveBuildConfig({});

interface PhaseOutput {
	checksum: number;
	elapsedMs: number;
}

interface JavascriptOutput {
	workload: string;
	phases: Record<string, PhaseOutput>;
}

interface JavascriptSample {
	wallMs: number;
	phases: Record<string, number>;
	checksums: Record<string, number>;
}

interface JavascriptReferenceMetrics {
	wallMs: number;
	phaseMs: Record<string, number>;
}

interface JavascriptModeMetrics extends JavascriptReferenceMetrics {
	world: JavascriptWorld;
	backend: JavascriptBackend;
	config: {
		primordials: "locked" | "mutable";
		eval: boolean;
		realms: boolean;
	};
	ratio: number;
	balancedRatio?: number;
	binaryBytes: number;
	nativeBuild: NativeOutputBuildMetrics;
	collections: number;
	allocatedMb: number;
	peakLiveKb: number;
	maxPauseMs: number;
	rssMb?: number;
}

interface JavascriptMetrics {
	workload: string;
	runs: number;
	samples: Record<string, ReadonlyArray<JavascriptSample>>;
	nativeBuild: {
		mode: "production";
		optimizationFlags: ReadonlyArray<string>;
		lto: boolean;
		strip: boolean;
		compiler: string;
		compilerVersion: string;
		target: string;
	};
	phaseChecksums: Record<string, number>;
	node: JavascriptReferenceMetrics;
	modes: Partial<Record<JavascriptMode, JavascriptModeMetrics>>;
}

interface HttpComparisonMetrics {
	malRps: number;
	nodeRps: number;
	ratio: number;
	malP99Ms: number;
	nodeP99Ms: number;
}

interface HttpMetrics {
	world: "closed";
	runs: number;
	bare: HttpComparisonMetrics & {
		binaryBytes: number;
		nativeBuild: NativeOutputBuildMetrics;
		runtime: NativeRuntimeMetrics;
	};
	express: {
		binaryBytes: number;
		nativeBuild: NativeOutputBuildMetrics;
		runtime: NativeRuntimeMetrics;
		workloads: Record<string, HttpComparisonMetrics>;
	};
}

interface NativeOutputBuildMetrics {
	readonly phasesMs: Readonly<Record<string, number>>;
	readonly totalMs: number;
	readonly translationUnits: number;
	readonly generatedCBytes: number;
	readonly objectBytes: number;
	readonly cCompilationMs: number;
	readonly linkMs: number;
	readonly stripMs: number;
	readonly peakRssBytes?: number;
}

interface NativeRuntimeMetrics {
	readonly collections: number;
	readonly allocatedBytes: number;
	readonly peakLiveBytes: number;
	readonly maxPauseMs: number;
	readonly rssBytes: number;
}

interface BenchmarkSnapshot {
	schema: 3;
	source?: {
		readonly commit: string;
		readonly dirty: boolean;
		readonly digest: string;
		readonly benchmarkDigest: string;
		readonly configurationDigest: string;
		/** Set on GitHub runners, whose results the website keeps out of the workstation series. */
		readonly recorder?: "github-actions";
	};
	javascript?: JavascriptMetrics;
	javascriptV2?: JavascriptMetrics;
	http?: HttpMetrics;
}

function median(values: ReadonlyArray<number>): number {
	if (values.length === 0) throw new Error("median requires at least one value");
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? (sorted[middle - 1]! + sorted[middle]!) / 2
		: sorted[middle]!;
}

function hashBytes(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

function benchmarkSource(): NonNullable<BenchmarkSnapshot["source"]> {
	const archivedCommit = process.env.MAL_INTERNAL_BENCH_SOURCE_COMMIT;
	const archivedDigest = process.env.MAL_INTERNAL_BENCH_SOURCE_DIGEST;
	const archivedDirty = process.env.MAL_INTERNAL_BENCH_SOURCE_DIRTY;
	if (archivedCommit !== undefined && !/^[0-9a-f]{40}$/.test(archivedCommit)) {
		throw new Error("invalid archived benchmark source commit");
	}
	if (
		archivedDigest !== undefined &&
		(!/^[0-9a-f]{64}$/.test(archivedDigest) || archivedCommit === undefined)
	) {
		throw new Error("invalid archived benchmark source digest");
	}
	if (
		archivedDirty !== undefined &&
		(!["true", "false"].includes(archivedDirty) || archivedDigest === undefined)
	) {
		throw new Error("invalid archived benchmark source dirty flag");
	}
	if (
		archivedCommit !== undefined &&
		(archivedDigest === undefined || archivedDirty === undefined)
	) {
		throw new Error(
			"archived benchmark source requires commit, digest and dirty identity",
		);
	}
	const identity =
		archivedCommit === undefined ? performanceSourceIdentity(process.cwd()) : undefined;
	const commit = archivedCommit ?? identity!.commit;
	const benchmarkFiles = [
		"bench/javascript.mjs",
		"bench/javascript-v2.mjs",
		"bench/http/express-server.cjs",
		"bench/http/server_mal.js",
		"bench/http/server_node.js",
		"scripts/bench.ts",
		"package-lock.json",
	];
	const benchmarkDigest = createHash("sha256");
	for (const file of benchmarkFiles) {
		benchmarkDigest.update(file);
		benchmarkDigest.update(readFileSync(file));
	}
	return Object.freeze({
		commit,
		dirty: archivedDirty === undefined ? identity!.dirty : archivedDirty === "true",
		digest: archivedDigest ?? identity!.digest,
		benchmarkDigest: benchmarkDigest.digest("hex"),
		configurationDigest: hashBytes(
			JSON.stringify({
				closed: CLOSED_CONFIG,
				open: OPEN_CONFIG,
				http: CLOSED_HTTP_CONFIG,
				express: CLOSED_EXPRESS_CONFIG,
			}),
		),
		...(process.env.GITHUB_ACTIONS === "true"
			? { recorder: "github-actions" as const }
			: {}),
	});
}

function medianRecord(
	records: ReadonlyArray<Record<string, number>>,
): Record<string, number> {
	const names = Object.keys(records[0] ?? {});
	if (names.length === 0) throw new Error("phase report is empty");
	for (const record of records) {
		if (JSON.stringify(Object.keys(record)) !== JSON.stringify(names)) {
			throw new Error("phase names changed between benchmark samples");
		}
	}
	return Object.fromEntries(
		names.map((name) => [name, median(records.map((record) => record[name]!))]),
	);
}

function geometricMean(values: ReadonlyArray<number>): number {
	if (values.length === 0 || values.some((value) => value <= 0)) {
		throw new Error("balanced ratio requires positive phase timings");
	}
	return Math.exp(
		values.reduce((total, value) => total + Math.log(value), 0) / values.length,
	);
}

function fileBytes(file: string): number {
	return statSync(file).size;
}

function nativeBuildRecorder(): {
	readonly observe: (event: NativeBuildPhaseEvent) => void;
	readonly observeResource: (
		event: NativeBuildCommandResourceEvent & { readonly subject: string },
	) => void;
	readonly metrics: (subject: string) => NativeOutputBuildMetrics;
} {
	const bySubject = new Map<string, Array<NativeBuildPhaseEvent>>();
	const peakRssBySubject = new Map<string, number>();
	return {
		observe(event) {
			if (event.subject === undefined) return;
			const events = bySubject.get(event.subject) ?? [];
			events.push(event);
			bySubject.set(event.subject, events);
		},
		observeResource(event) {
			if (event.peakRssBytes === undefined) return;
			peakRssBySubject.set(
				event.subject,
				Math.max(peakRssBySubject.get(event.subject) ?? 0, event.peakRssBytes),
			);
		},
		metrics(subject) {
			const events = bySubject.get(subject) ?? [];
			const phase = (name: NativeBuildPhaseEvent["phase"]): number =>
				events
					.filter((event) => event.phase === name)
					.reduce((total, event) => total + event.durationMs, 0);
			const generated = events.find((event) => event.phase === "write generated C");
			const objects = events.find((event) => event.phase === "generated C objects");
			const peakRssBytes = peakRssBySubject.get(subject);
			return Object.freeze({
				phasesMs: Object.freeze(
					Object.fromEntries(events.map((event) => [event.phase, phase(event.phase)])),
				),
				totalMs: events.reduce((total, event) => total + event.durationMs, 0),
				translationUnits: generated?.units ?? 0,
				generatedCBytes: generated?.bytes ?? 0,
				objectBytes: objects?.bytes ?? 0,
				cCompilationMs: phase("generated C objects") + phase("generated C projection"),
				linkMs: phase("link"),
				stripMs: phase("strip"),
				...(peakRssBytes === undefined ? {} : { peakRssBytes }),
			});
		},
	};
}

function parseGcStat(stderr: string, field: string): number {
	const line = stderr.split("\n").find((value) => value.includes("[gc-stats]"));
	const match = line?.match(new RegExp(`${field}=([0-9.]+)`));
	if (match === undefined || match === null)
		throw new Error(`GC report omitted ${field}`);
	return Number(match[1]);
}

function parsePeakRssBytes(stderr: string): number | undefined {
	const mac = stderr.match(/([0-9]+)\s+maximum resident set size/);
	if (mac !== null) return Number(mac[1]);
	const linux = stderr.match(/Maximum resident set size \(kbytes\):\s*([0-9]+)/);
	return linux === null ? undefined : Number(linux[1]) * 1024;
}

function parseJavascriptOutput(
	stdout: string,
	label: string,
	workload: string,
): JavascriptOutput {
	const line = stdout.trim().split("\n").filter(Boolean).at(-1);
	if (line === undefined) throw new Error(`${label} produced no workload report`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		throw new Error(`${label} produced invalid JSON: ${line}`);
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		(parsed as { workload?: unknown }).workload !== workload ||
		typeof (parsed as { phases?: unknown }).phases !== "object" ||
		(parsed as { phases?: unknown }).phases === null
	) {
		throw new Error(`${label} produced an invalid JavaScript workload report`);
	}
	const result = parsed as JavascriptOutput;
	for (const [name, phase] of Object.entries(result.phases)) {
		if (
			typeof phase.checksum !== "number" ||
			!Number.isFinite(phase.checksum) ||
			typeof phase.elapsedMs !== "number" ||
			!Number.isFinite(phase.elapsedMs) ||
			phase.elapsedMs <= 0
		) {
			throw new Error(`${label} produced invalid phase ${name}`);
		}
	}
	return result;
}

function runJavascriptSample(
	command: string,
	args: ReadonlyArray<string>,
	label: string,
	workload: string,
): JavascriptSample {
	const startedAt = process.hrtime.bigint();
	const invocation = resolveHarnessExecutionInvocation(command);
	const result = spawnSync(invocation.executable, [...invocation.args, ...args], {
		encoding: "utf8",
		maxBuffer: 4 * 1024 * 1024,
	});
	const wallMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0) {
		throw new Error(
			`${label} failed (${result.status}):\n${result.stdout}\n${result.stderr}`,
		);
	}
	const output = parseJavascriptOutput(result.stdout, label, workload);
	return {
		wallMs,
		phases: Object.fromEntries(
			Object.entries(output.phases).map(([name, phase]) => [name, phase.elapsedMs]),
		),
		checksums: Object.fromEntries(
			Object.entries(output.phases).map(([name, phase]) => [name, phase.checksum]),
		),
	};
}

function assertSameChecksums(
	reference: Record<string, number>,
	actual: Record<string, number>,
	label: string,
): void {
	if (JSON.stringify(actual) !== JSON.stringify(reference)) {
		throw new Error(
			`${label} checksum mismatch: ${JSON.stringify(actual)} != ${JSON.stringify(reference)}`,
		);
	}
}

function worldConfig(config: ResolvedBuildConfig): JavascriptModeMetrics["config"] {
	return {
		primordials: config.engine.primordials,
		eval: config.engine.eval === true,
		realms: config.engine.realms,
	};
}

function modeParts(mode: JavascriptMode): {
	world: JavascriptWorld;
	backend: JavascriptBackend;
} {
	const [world, backend] = mode.split("-") as [JavascriptWorld, JavascriptBackend];
	return { world, backend };
}

function javascriptGcMetrics(
	binary: string,
	label: string,
	workload: string,
): Pick<
	JavascriptModeMetrics,
	"collections" | "allocatedMb" | "peakLiveKb" | "maxPauseMs"
> {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, invocation.args, {
		env: { ...process.env, MAL_GC_STATS: "1" },
		encoding: "utf8",
		maxBuffer: 4 * 1024 * 1024,
	});
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0) {
		throw new Error(`${label} GC probe failed (${result.status}):\n${result.stderr}`);
	}
	parseJavascriptOutput(result.stdout, `${label} GC probe`, workload);
	return {
		collections: parseGcStat(result.stderr, "collections"),
		allocatedMb: parseGcStat(result.stderr, "allocated_bytes") / (1024 * 1024),
		peakLiveKb: parseGcStat(result.stderr, "peak_live_bytes") / 1024,
		maxPauseMs: parseGcStat(result.stderr, "max_pause_ms"),
	};
}

function javascriptRssMb(binary: string): number | undefined {
	if (process.platform !== "darwin") return undefined;
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(
		"/usr/bin/time",
		["-l", invocation.executable, ...invocation.args],
		{
			encoding: "utf8",
			stdio: ["ignore", "ignore", "pipe"],
		},
	);
	if (result.status !== 0)
		throw new Error(`RSS probe failed for ${binary}: ${result.stderr}`);
	const bytes = parsePeakRssBytes(result.stderr);
	return bytes === undefined ? undefined : bytes / (1024 * 1024);
}

function benchJavascript(
	lane: JavascriptLane,
	runs: number,
	selectedModes: ReadonlyArray<JavascriptMode>,
	nativeCacheDirectory?: string,
): JavascriptMetrics {
	const workload = JAVASCRIPT_WORKLOADS[lane];
	const subjectName = lane === "javascript" ? "bench-javascript" : "bench-javascript-v2";
	const nativeBuild = nativeBuildRecorder();
	const binaries: Partial<Record<JavascriptMode, string>> = {};
	let nativeBuildContext:
		| ReturnType<typeof buildBackendPairFromOneProgramImage>["context"]
		| undefined;
	if (selectedModes.some((mode) => mode.startsWith("closed-"))) {
		const closed = buildBackendPairFromOneProgramImage({
			fixture: workload.fixture,
			name: `${subjectName}-closed`,
			config: CLOSED_CONFIG,
			production: true,
			cacheDirectory: nativeCacheDirectory,
			onNativeBuildPhase: nativeBuild.observe,
			measureNativeBuildResources: true,
			onNativeCommandResource: nativeBuild.observeResource,
		});
		binaries["closed-compiled"] = closed.compiled;
		binaries["closed-interpreted"] = closed.interpreted;
		nativeBuildContext = closed.context;
	}
	if (selectedModes.some((mode) => mode.startsWith("open-"))) {
		const open = buildBackendPairFromOneProgramImage({
			fixture: workload.fixture,
			name: `${subjectName}-open`,
			config: OPEN_CONFIG,
			production: true,
			cacheDirectory: nativeCacheDirectory,
			onNativeBuildPhase: nativeBuild.observe,
			measureNativeBuildResources: true,
			onNativeCommandResource: nativeBuild.observeResource,
		});
		binaries["open-compiled"] = open.compiled;
		binaries["open-interpreted"] = open.interpreted;
		nativeBuildContext ??= open.context;
	}
	if (nativeBuildContext === undefined) {
		throw new Error("JavaScript benchmark selected no native backend");
	}
	if (nativeBuildContext.plan.mode !== "production") {
		throw new Error("JavaScript benchmark requires a production native build");
	}
	const binaryFor = (mode: JavascriptMode): string => {
		const binary = binaries[mode];
		if (binary === undefined) throw new Error(`JavaScript mode ${mode} was not built`);
		return binary;
	};
	const subjects = [
		{ label: "node", command: process.execPath, args: [workload.fixture] },
		...selectedModes.map((mode) => ({ label: mode, command: binaryFor(mode), args: [] })),
	];
	const samples = new Map<string, Array<JavascriptSample>>(
		subjects.map(({ label }) => [label, []]),
	);

	progress.detail("javascript warmup");
	const warmReference = runJavascriptSample(
		process.execPath,
		[workload.fixture],
		"node warmup",
		workload.id,
	);
	for (const mode of selectedModes) {
		const warm = runJavascriptSample(binaryFor(mode), [], `${mode} warmup`, workload.id);
		assertSameChecksums(warmReference.checksums, warm.checksums, `${mode} warmup`);
	}

	for (let sample = 0; sample < runs; sample++) {
		const offset = sample % subjects.length;
		const order = [...subjects.slice(offset), ...subjects.slice(0, offset)];
		for (const subject of order) {
			progress.detail(`javascript sample ${sample + 1}/${runs}: ${subject.label}`);
			const result = runJavascriptSample(
				subject.command,
				subject.args,
				subject.label,
				workload.id,
			);
			assertSameChecksums(warmReference.checksums, result.checksums, subject.label);
			samples.get(subject.label)!.push(result);
		}
	}

	const summarize = (label: string): JavascriptReferenceMetrics => {
		const subjectSamples = samples.get(label)!;
		return {
			wallMs: median(subjectSamples.map(({ wallMs }) => wallMs)),
			phaseMs: medianRecord(subjectSamples.map(({ phases }) => phases)),
		};
	};
	const node = summarize("node");
	const modes: Partial<Record<JavascriptMode, JavascriptModeMetrics>> = {};
	for (const mode of selectedModes) {
		const summary = summarize(mode);
		const { world, backend } = modeParts(mode);
		const config = world === "closed" ? CLOSED_CONFIG : OPEN_CONFIG;
		const phaseNames = Object.keys(node.phaseMs);
		const binary = binaryFor(mode);
		const executable = resolveHarnessExecutionInvocation(binary).executable;
		const rssMb = javascriptRssMb(binary);
		modes[mode] = {
			...summary,
			world,
			backend,
			config: worldConfig(config),
			ratio: summary.wallMs / node.wallMs,
			...(lane === "javascript"
				? {
						balancedRatio: geometricMean(
							phaseNames.map((name) => summary.phaseMs[name]! / node.phaseMs[name]!),
						),
					}
				: {}),
			binaryBytes: fileBytes(executable),
			nativeBuild: nativeBuild.metrics(`${subjectName}-${world}-${backend}`),
			...javascriptGcMetrics(binary, mode, workload.id),
			...(rssMb === undefined ? {} : { rssMb }),
		};
	}
	return {
		workload: workload.id,
		runs,
		samples: Object.fromEntries(samples),
		nativeBuild: {
			mode: "production",
			optimizationFlags: ["-O2", "-g0", ...nativeBuildContext.plan.ltoFlags],
			lto: nativeBuildContext.plan.lto,
			strip: nativeBuildContext.plan.strip,
			compiler: nativeBuildContext.toolchain.tools.cc.path,
			compilerVersion: nativeBuildContext.toolchain.tools.cc.version,
			target: nativeBuildContext.toolchain.rustTarget,
		},
		phaseChecksums: warmReference.checksums,
		node,
		modes,
	};
}

function nativeRuntimeMetrics(stderr: string, rssBytes: number): NativeRuntimeMetrics {
	return {
		collections: parseGcStat(stderr, "collections"),
		allocatedBytes: parseGcStat(stderr, "allocated_bytes"),
		peakLiveBytes: parseGcStat(stderr, "peak_live_bytes"),
		maxPauseMs: parseGcStat(stderr, "max_pause_ms"),
		rssBytes,
	};
}

function ohaAvailable(): boolean {
	return spawnSync("oha", ["--version"], { stdio: "ignore" }).status === 0;
}

function waitReachable(url: string): void {
	for (let index = 0; index < 100; index++) {
		if (spawnSync("curl", ["-s", "-o", "/dev/null", url]).status === 0) return;
		execFileSync("sleep", ["0.05"]);
	}
	throw new Error(`server never came up: ${url}`);
}

function ohaRun(
	target: string,
	duration: string,
	concurrency: number,
	extraArgs: Array<string> = [],
): OhaMetrics {
	return parseOhaOutput(
		execFileSync(
			"oha",
			[
				"-z",
				duration,
				"-c",
				String(concurrency),
				"--no-tui",
				"--output-format",
				"json",
				"--redirect",
				"0",
				...extraArgs,
				target,
			],
			{ encoding: "utf8", env: { ...process.env, NO_COLOR: "false" } },
		),
	);
}

function compareHttpSamples(
	malTarget: string,
	nodeTarget: string,
	duration: string,
	concurrency: number,
	runs: number,
	extraArgs: Array<string> = [],
): HttpComparisonMetrics {
	const malSamples: Array<OhaMetrics> = [];
	const nodeSamples: Array<OhaMetrics> = [];
	for (let index = 0; index < runs; index++) {
		progress.detail(`HTTP paired sample ${index + 1}/${runs}`);
		if (index % 2 === 0) {
			malSamples.push(ohaRun(malTarget, duration, concurrency, extraArgs));
			nodeSamples.push(ohaRun(nodeTarget, duration, concurrency, extraArgs));
		} else {
			nodeSamples.push(ohaRun(nodeTarget, duration, concurrency, extraArgs));
			malSamples.push(ohaRun(malTarget, duration, concurrency, extraArgs));
		}
	}
	const malRps = median(malSamples.map(({ rps }) => rps));
	const nodeRps = median(nodeSamples.map(({ rps }) => rps));
	return {
		malRps,
		nodeRps,
		ratio: malRps / nodeRps,
		malP99Ms: median(malSamples.map(({ p99Ms }) => p99Ms)),
		nodeP99Ms: median(nodeSamples.map(({ p99Ms }) => p99Ms)),
	};
}

function workloadArgs(
	workload: Pick<ExpressHttpWorkload, "method" | "headers" | "body">,
): Array<string> {
	const args: Array<string> = [];
	if (workload.method !== undefined) args.push("--method", workload.method);
	for (const header of workload.headers ?? []) args.push("-H", header);
	if (workload.body !== undefined) args.push("-d", workload.body);
	return args;
}

interface MeasuredRuntimeProcess {
	readonly process: ReturnType<typeof spawn>;
	readonly stderr: Array<Buffer>;
}

function startMeasuredRuntimeProcess(
	command: string,
	args: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv,
): MeasuredRuntimeProcess {
	const child = spawn(command, [...args], {
		env: {
			...environment,
			MAL_BENCH_CONTROL: "1",
			MAL_GC_CONTROL: "1",
			MAL_GC_STATS: "1",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	const stderr: Array<Buffer> = [];
	child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
	return { process: child, stderr };
}

function processRssBytes(child: ReturnType<typeof spawn>): number {
	if (child.pid === undefined) throw new Error("runtime process has no pid");
	const value = execFileSync("ps", ["-o", "rss=", "-p", String(child.pid)], {
		encoding: "utf8",
	}).trim();
	const kilobytes = Number(value);
	if (!Number.isSafeInteger(kilobytes) || kilobytes <= 0) {
		throw new Error(`runtime process ${child.pid} omitted RSS`);
	}
	return kilobytes * 1024;
}

async function terminateProcess(child: ReturnType<typeof spawn>): Promise<void> {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
		return;
	child.kill("SIGTERM");
	await once(child, "exit");
}

async function stopMeasuredRuntimeProcess(
	measured: MeasuredRuntimeProcess,
	wakeUrl: string,
): Promise<NativeRuntimeMetrics> {
	const rssBytes = processRssBytes(measured.process);
	measured.process.kill("SIGUSR1");
	execFileSync("curl", ["-s", "-o", "/dev/null", wakeUrl]);
	await terminateProcess(measured.process);
	return nativeRuntimeMetrics(Buffer.concat(measured.stderr).toString(), rssBytes);
}

async function benchHttp(
	runs: number,
	durationSeconds: number,
	concurrency: number,
	nativeCacheDirectory?: string,
): Promise<HttpMetrics> {
	if (!ohaAvailable()) throw new Error("HTTP benchmark requires `oha`");
	const nativeBuild = nativeBuildRecorder();
	const bareBinary = buildNativeBinary({
		fixture: "bench/http/server_mal.js",
		name: "bench-http-bare-closed",
		mainFile: HOST_MAIN,
		config: CLOSED_HTTP_CONFIG,
		cacheDirectory: nativeCacheDirectory,
		onNativeBuildPhase: nativeBuild.observe,
		measureNativeBuildResources: true,
		onNativeCommandResource: nativeBuild.observeResource,
	});
	const expressBinary = buildNativeBinary({
		fixture: "bench/http/express-server.cjs",
		name: "bench-http-express-closed",
		mainFile: HOST_MAIN,
		config: CLOSED_EXPRESS_CONFIG,
		cacheDirectory: nativeCacheDirectory,
		onNativeBuildPhase: nativeBuild.observe,
		measureNativeBuildResources: true,
		onNativeCommandResource: nativeBuild.observeResource,
	});
	const bareMal = startMeasuredRuntimeProcess(bareBinary, [], process.env);
	const bareNode = spawn(process.execPath, ["bench/http/server_node.js"], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	let bare: HttpComparisonMetrics;
	let bareRuntime: NativeRuntimeMetrics;
	try {
		const startupDeadline = performance.now() + 10000;
		const [malPort, nodePort] = await Promise.all([
			waitForHttpPort(bareMal.process, startupDeadline, () =>
				Buffer.concat(bareMal.stderr).toString(),
			),
			waitForHttpPort(bareNode, startupDeadline),
		]);
		const malUrl = `http://127.0.0.1:${malPort}/`;
		const nodeUrl = `http://127.0.0.1:${nodePort}/`;
		waitReachable(malUrl);
		waitReachable(nodeUrl);
		ohaRun(malUrl, "2s", concurrency);
		ohaRun(nodeUrl, "2s", concurrency);
		bare = compareHttpSamples(
			malUrl,
			nodeUrl,
			formatOhaDuration(durationSeconds),
			concurrency,
			runs,
		);
		bareRuntime = await stopMeasuredRuntimeProcess(bareMal, malUrl);
	} finally {
		await Promise.all([terminateProcess(bareMal.process), terminateProcess(bareNode)]);
	}

	const temporary = mkdtempSync(path.join(os.tmpdir(), "mal-bench-http-"));
	const expressMal = startMeasuredRuntimeProcess(expressBinary, [], {
		...process.env,
		PORT: "0",
	});
	const expressNode = spawn(process.execPath, ["bench/http/express-server.cjs"], {
		env: { ...process.env, PORT: "0" },
		stdio: ["ignore", "pipe", "inherit"],
	});
	let workloads: Record<string, HttpComparisonMetrics>;
	let expressRuntime: NativeRuntimeMetrics;
	try {
		const startupDeadline = performance.now() + 10000;
		const [malPort, nodePort] = await Promise.all([
			waitForHttpPort(expressMal.process, startupDeadline, () =>
				Buffer.concat(expressMal.stderr).toString(),
			),
			waitForHttpPort(expressNode, startupDeadline),
		]);
		const malOrigin = `http://127.0.0.1:${malPort}`;
		const nodeOrigin = `http://127.0.0.1:${nodePort}`;
		const malUrl = `${malOrigin}/middleware`;
		const nodeUrl = `${nodeOrigin}/middleware`;
		waitReachable(malUrl);
		waitReachable(nodeUrl);
		ohaRun(malUrl, "2s", concurrency);
		ohaRun(nodeUrl, "2s", concurrency);
		workloads = {};
		for (const workload of planExpressHttpWorkload(durationSeconds)) {
			const malUrls = path.join(temporary, `${workload.name}-mal.txt`);
			const nodeUrls = path.join(temporary, `${workload.name}-node.txt`);
			writeFileSync(
				malUrls,
				`${workload.paths.map((value) => `${malOrigin}${value}`).join("\n")}\n`,
			);
			writeFileSync(
				nodeUrls,
				`${workload.paths.map((value) => `${nodeOrigin}${value}`).join("\n")}\n`,
			);
			workloads[workload.name] = compareHttpSamples(
				malUrls,
				nodeUrls,
				formatOhaDuration(workload.durationSeconds),
				concurrency,
				runs,
				["--urls-from-file", ...workloadArgs(workload)],
			);
		}
		expressRuntime = await stopMeasuredRuntimeProcess(expressMal, malUrl);
	} finally {
		try {
			await Promise.all([
				terminateProcess(expressMal.process),
				terminateProcess(expressNode),
			]);
		} finally {
			rmSync(temporary, { recursive: true, force: true });
		}
	}
	return {
		world: "closed",
		runs,
		bare: {
			...bare,
			binaryBytes: fileBytes(bareBinary),
			nativeBuild: nativeBuild.metrics("bench-http-bare-closed"),
			runtime: bareRuntime,
		},
		express: {
			binaryBytes: fileBytes(expressBinary),
			nativeBuild: nativeBuild.metrics("bench-http-express-closed"),
			runtime: expressRuntime,
			workloads,
		},
	};
}

function delta(current: number, previous: number | undefined): string {
	if (previous === undefined || previous === 0) return "";
	const percent = ((current - previous) / Math.abs(previous)) * 100;
	const arrow = percent < 0 ? "↓" : percent === 0 ? "=" : "↑";
	return ` (${percent >= 0 ? "+" : ""}${percent.toFixed(1)}% ${arrow})`;
}

function humanBytes(bytes: number): string {
	return bytes >= 1024 * 1024
		? `${(bytes / (1024 * 1024)).toFixed(1)}MB`
		: `${(bytes / 1024).toFixed(1)}KB`;
}

function reportJavascript(
	current: JavascriptMetrics,
	previous: JavascriptMetrics | undefined,
): void {
	console.log(`${current.workload} (core-language matrix):`);
	console.log(`  node               ${current.node.wallMs.toFixed(1)}ms`);
	for (const mode of JAVASCRIPT_MODES) {
		const value = current.modes[mode];
		if (value === undefined) continue;
		const prior = previous?.modes[mode];
		console.log(
			`  ${mode.padEnd(19)} ${value.wallMs.toFixed(1)}ms${delta(value.wallMs, prior?.wallMs)}  ${value.ratio.toFixed(2)}x Node${value.balancedRatio === undefined ? "" : `  balanced ${value.balancedRatio.toFixed(2)}x`}`,
		);
		console.log(
			`    ${value.collections} collections, ${value.allocatedMb.toFixed(1)}MB allocated, ${value.peakLiveKb.toFixed(1)}KB peak live, ${value.maxPauseMs.toFixed(3)}ms max pause, ${humanBytes(value.binaryBytes)} binary${value.rssMb === undefined ? "" : `, ${value.rssMb.toFixed(1)}MB RSS`}`,
		);
		console.log(
			`    ${Object.entries(value.phaseMs)
				.map(([name, elapsed]) => `${name} ${elapsed.toFixed(1)}ms`)
				.join(", ")}`,
		);
	}
}

function reportHttp(current: HttpMetrics, previous: HttpMetrics | undefined): void {
	console.log("http (fully closed compiled):");
	console.log(
		`  bare       ${current.bare.malRps.toFixed(0)} req/s${delta(current.bare.malRps, previous?.bare.malRps)} vs Node ${current.bare.nodeRps.toFixed(0)}, p99 ${current.bare.malP99Ms.toFixed(2)}ms, ${humanBytes(current.bare.binaryBytes)}`,
	);
	for (const [name, value] of Object.entries(current.express.workloads)) {
		const prior = previous?.express.workloads[name];
		console.log(
			`  express/${name.padEnd(6)} ${value.malRps.toFixed(0)} req/s${delta(value.malRps, prior?.malRps)} vs Node ${value.nodeRps.toFixed(0)}, p99 ${value.malP99Ms.toFixed(2)}ms`,
		);
	}
	console.log(`  Express binary ${humanBytes(current.express.binaryBytes)}`);
}

function report(
	current: BenchmarkSnapshot,
	previous: BenchmarkSnapshot | undefined,
): void {
	console.log("\n=== benchmark run ===");
	if (current.javascript !== undefined) {
		reportJavascript(current.javascript, previous?.javascript);
	}
	if (current.javascriptV2 !== undefined) {
		reportJavascript(current.javascriptV2, previous?.javascriptV2);
	}
	if (current.http !== undefined) reportHttp(current.http, previous?.http);
}

const HELP = `Usage: node scripts/bench.ts [javascript|javascript-v2|http|self-compile] [options]

Benchmark families:
  javascript    One balanced ES-module workload under the production native plan
                across closed/open x compiled/interpreted, plus a Node reference.
  javascript-v2 Broader twelve-phase ES-module workload under the same four modes.
  http          Fully closed compiled bare HTTP and Express versus Node.
  self-compile  Fully closed compiled Maligator compiler versus its Node host.

Default: javascript and http. --full adds javascript-v2 and self-compile.

Options:
  --full              Run all three benchmark families
  --mode MODE         Limit javascript to closed-compiled, closed-interpreted,
                      open-compiled, or open-interpreted
  --runs N            Paired/rotated sample count (default: 5)
  --http-seconds N    Total duration per HTTP scenario and subject (default: 5)
  --changed           Select families affected by files changed from a Git ref
  --compare REF       Run paired base/head comparisons against REF; HTTP adds a separate GC routes diagnostic
  --max-pairs N       Cap adaptive paired comparison samples
  --budget-seconds N  Stop a comparison at its wall-clock budget; exit 2 if incomplete
  --resume DIR        Resume a retained comparison with the same source/options
  --plan=json         Print selected work, including warmup and diagnostic stages, then exit
  --json-out PATH     Write the measured snapshot as JSON
  --native-cache-dir PATH
                      Isolate native artifacts for build-cost measurements
  --checkpoint PATH   Run one resumable self-compile stage and save its state
  --update            Update selected sections in bench/baseline.json
  -h, --help          Show this help and exit
`;

interface Options {
	update: boolean;
	changed: boolean;
	full: boolean;
	runs: number;
	httpSeconds: number;
	compareRef?: string;
	maxPairs?: number;
	budgetSeconds?: number;
	resumeDirectory?: string;
	plan?: boolean;
	jsonOut?: string;
	nativeCacheDirectory?: string;
	checkpointPath?: string;
	mode?: JavascriptMode;
	lanes: Array<string>;
}

function requiredValue(args: Array<string>, index: number, option: string): string {
	const value = args[index + 1];
	if (value === undefined || value.startsWith("-")) {
		throw new Error(`${option} requires a value`);
	}
	return value;
}

function parsePositiveNumber(value: string, option: string): number {
	const parsed = Number(value);
	if (!Number.isFinite(parsed) || parsed <= 0) {
		throw new Error(`${option} requires a positive number`);
	}
	return parsed;
}

function parseOptions(args: Array<string>): Options | undefined {
	if (args.includes("--help") || args.includes("-h")) {
		console.log(HELP);
		return undefined;
	}
	const options: Options = {
		update: false,
		changed: false,
		full: false,
		runs: 5,
		httpSeconds: 5,
		compareRef: undefined,
		maxPairs: undefined,
		budgetSeconds: undefined,
		resumeDirectory: undefined,
		plan: undefined,
		jsonOut: undefined,
		nativeCacheDirectory: undefined,
		checkpointPath: undefined,
		mode: undefined,
		lanes: [],
	};
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--update") options.update = true;
		else if (arg === "--changed") options.changed = true;
		else if (arg === "--full") options.full = true;
		else if (arg === "--plan=json") options.plan = true;
		else if (arg === "--runs") {
			options.runs = parsePositiveNumber(requiredValue(args, index, arg), arg);
			index++;
		} else if (arg === "--http-seconds") {
			options.httpSeconds = parsePositiveNumber(requiredValue(args, index, arg), arg);
			index++;
		} else if (arg === "--compare") {
			options.compareRef = requiredValue(args, index, arg);
			index++;
		} else if (arg === "--max-pairs") {
			options.maxPairs = parsePositiveNumber(requiredValue(args, index, arg), arg);
			index++;
		} else if (arg === "--budget-seconds") {
			options.budgetSeconds = parsePositiveNumber(requiredValue(args, index, arg), arg);
			index++;
		} else if (arg === "--resume") {
			options.resumeDirectory = path.resolve(requiredValue(args, index, arg));
			index++;
		} else if (arg === "--json-out") {
			options.jsonOut = requiredValue(args, index, arg);
			index++;
		} else if (arg === "--native-cache-dir") {
			options.nativeCacheDirectory = path.resolve(requiredValue(args, index, arg));
			index++;
		} else if (arg === "--checkpoint") {
			options.checkpointPath = path.resolve(requiredValue(args, index, arg));
			index++;
		} else if (arg === "--mode") {
			const mode = requiredValue(args, index, arg);
			if (!JAVASCRIPT_MODES.includes(mode as JavascriptMode)) {
				throw new Error(`unknown JavaScript mode: ${mode}`);
			}
			options.mode = mode as JavascriptMode;
			index++;
		} else if (arg.startsWith("-")) throw new Error(`unknown option: ${arg}`);
		else options.lanes.push(arg);
	}
	if (!Number.isInteger(options.runs)) throw new Error("--runs must be an integer");
	if (options.maxPairs !== undefined && !Number.isInteger(options.maxPairs)) {
		throw new Error("--max-pairs must be an integer");
	}
	if (options.maxPairs !== undefined && options.maxPairs < options.runs) {
		throw new Error("--max-pairs must be at least --runs");
	}
	if (
		(options.budgetSeconds !== undefined ||
			options.resumeDirectory !== undefined ||
			options.maxPairs !== undefined) &&
		options.compareRef === undefined
	) {
		throw new Error("--budget-seconds, --max-pairs and --resume require --compare");
	}
	if (options.update && options.compareRef !== undefined) {
		throw new Error("--compare cannot update the committed benchmark baseline");
	}
	if (options.update && options.mode !== undefined) {
		throw new Error("a single --mode cannot replace the complete JavaScript baseline");
	}
	return options;
}

const options = parseOptions(process.argv.slice(2));
if (options === undefined) process.exit(0);

const allLanes = ["javascript", "javascript-v2", "http", "self-compile"];
const changedSelection = options.changed
	? selectChangedBenchmarkLanes(options.compareRef ?? "HEAD", allLanes)
	: undefined;
const requestedLanes =
	options.lanes.length > 0
		? options.lanes
		: changedSelection !== undefined
			? changedSelection.lanes
			: options.full
				? allLanes
				: ["javascript", "http"];
const unknown = requestedLanes.filter((lane) => !allLanes.includes(lane));
if (unknown.length > 0)
	throw new Error(`unknown benchmark family: ${unknown.join(", ")}`);
if (
	options.mode !== undefined &&
	!requestedLanes.some((lane) => lane === "javascript" || lane === "javascript-v2")
) {
	throw new Error("--mode requires a javascript benchmark family");
}
if (
	options.checkpointPath !== undefined &&
	(requestedLanes.length !== 1 || requestedLanes[0] !== "self-compile")
) {
	throw new Error("--checkpoint requires only the self-compile benchmark family");
}
if (options.checkpointPath !== undefined && options.jsonOut === undefined) {
	throw new Error("--checkpoint requires --json-out for the completed snapshot");
}
if (options.checkpointPath !== undefined && options.compareRef !== undefined) {
	throw new Error("--checkpoint cannot be combined with --compare");
}
if (options.plan) {
	const comparison = options.compareRef !== undefined;
	const snapshotRuns = comparison ? 1 : options.runs;
	console.log(
		JSON.stringify(
			{
				schema: 1,
				lanes: requestedLanes,
				comparison: comparison
					? {
							baseRef: options.compareRef,
							warmupSnapshots: 2,
							minimumMeasuredSnapshots: options.runs * 2,
							maximumMeasuredSnapshots:
								(options.maxPairs ?? Math.max(options.runs, 15)) * 2,
							budgetSeconds: options.budgetSeconds ?? null,
							resumeDirectory: options.resumeDirectory ?? null,
							capturedSource: true,
							copiesInstalledDependencies: true,
							httpGcDiagnostic: requestedLanes.includes("http")
								? { workload: "routes", freshPairs: 1, afterOrdinaryPairs: true }
								: null,
							incompleteExitCode: 2,
						}
					: null,
				perSnapshot: {
					runs: snapshotRuns,
					javascript: requestedLanes
						.filter((lane): lane is JavascriptLane => lane in JAVASCRIPT_WORKLOADS)
						.map((lane) => ({
							...JAVASCRIPT_WORKLOADS[lane],
							modes: options.mode === undefined ? JAVASCRIPT_MODES : [options.mode],
							warmupRounds: 1,
							measuredRounds: snapshotRuns,
						})),
					selfCompileStages: requestedLanes.includes("self-compile")
						? selfCompileStages(snapshotRuns)
						: [],
					selfCompileCheckpointed:
						comparison &&
						requestedLanes.length === 1 &&
						requestedLanes[0] === "self-compile",
				},
				updatesBaseline: options.update,
			},
			null,
			2,
		),
	);
	process.exit(0);
}
if (changedSelection !== undefined) {
	console.log(
		`changed benchmark selection: ${changedSelection.files.length} files -> ${requestedLanes.length === 0 ? "no families" : requestedLanes.join(", ")}`,
	);
}

if (options.compareRef !== undefined) {
	if (requestedLanes.length === 0) {
		console.log("No benchmark families correspond to the changed files.");
		process.exit(0);
	}
	const comparison = await runBenchmarkComparison({
		baseRef: options.compareRef,
		lanes: requestedLanes,
		pairs: options.runs,
		maxPairs: options.maxPairs,
		budgetSeconds: options.budgetSeconds,
		resumeDirectory: options.resumeDirectory,
		httpGcDiagnostics: requestedLanes.includes("http"),
		extraArgs: [
			"--http-seconds",
			String(options.httpSeconds),
			...(options.nativeCacheDirectory === undefined
				? []
				: ["--native-cache-dir", options.nativeCacheDirectory]),
			...(options.mode === undefined ? [] : ["--mode", options.mode]),
		],
	});
	process.exit(comparison.exitCode);
}

if (requestedLanes.length === 0) {
	console.log("No benchmark families selected.");
	process.exit(0);
}

const savedBaseline = readBenchmarkBaseline<
	{ schema?: unknown } & Record<string, unknown>
>(BASELINE_FILE);
if (savedBaseline !== undefined && savedBaseline.schema !== BENCHMARK_SCHEMA) {
	throw new Error(
		`benchmark baseline schema ${String(savedBaseline.schema)} is not ${BENCHMARK_SCHEMA}`,
	);
}
const baseline = savedBaseline as BenchmarkSnapshot | undefined;
const progress = new CommandProgress("bench");

const source = benchmarkSource();
let javascript: JavascriptMetrics | undefined;
let javascriptV2: JavascriptMetrics | undefined;
let http: HttpMetrics | undefined;
const implementations: Record<string, () => void | Promise<void>> = {
	javascript: () => {
		javascript = benchJavascript(
			"javascript",
			options.runs,
			options.mode === undefined ? JAVASCRIPT_MODES : [options.mode],
			options.nativeCacheDirectory,
		);
	},
	"javascript-v2": () => {
		javascriptV2 = benchJavascript(
			"javascript-v2",
			options.runs,
			options.mode === undefined ? JAVASCRIPT_MODES : [options.mode],
			options.nativeCacheDirectory,
		);
	},
	http: async () => {
		http = await benchHttp(
			options.runs,
			options.httpSeconds,
			50,
			options.nativeCacheDirectory,
		);
	},
	// The lane measures the compiler compiling itself, so it needs the compiler too.
	"self-compile": () => {
		throw new CompilerUnavailableError("the self-compile benchmark");
	},
};

progress.start(`${requestedLanes.length} families · ${options.runs} samples`);
for (const [index, lane] of requestedLanes.entries()) {
	progress.stage(index + 1, requestedLanes.length, lane);
	try {
		await implementations[lane]!();
		progress.stagePassed(index + 1, requestedLanes.length, lane);
	} catch (error) {
		progress.stageFailed(index + 1, requestedLanes.length, lane);
		progress.failed();
		throw error;
	}
}

// Only the selected sections are present, so `--update` keeps the others' baselines.
const entry: BenchmarkSnapshot = {
	schema: BENCHMARK_SCHEMA,
	source,
	...(javascript === undefined ? {} : { javascript }),
	...(javascriptV2 === undefined ? {} : { javascriptV2 }),
	...(http === undefined ? {} : { http }),
};
if (options.jsonOut !== undefined) {
	mkdirSync(path.dirname(options.jsonOut), { recursive: true });
	writeFileSync(options.jsonOut, `${JSON.stringify(entry)}\n`);
	console.log(`Benchmark snapshot written to ${options.jsonOut}.`);
}
report(entry, baseline);
persistBenchmarkBaseline(BASELINE_FILE, baseline, entry, options.update);
if (options.update) console.log(`\nUpdated selected sections in ${BASELINE_FILE}.`);
else console.log("\n(run with --update to replace the selected baseline sections)");
progress.complete();
