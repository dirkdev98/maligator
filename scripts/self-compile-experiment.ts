import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	readdirSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createCacheLease } from "../src/cache-management.ts";
import { CORE_OPTIMIZATION_BENCHMARK_ABLATIONS } from "../src/compiler/core/core-optimization-families.ts";
import type { CoreOptimizationBenchmarkAblation } from "../src/compiler/core/core-optimization-families.ts";
import type * as LoadedModule3 from "../src/compiler/frontend/compact-type-strip.ts";
import type * as LoadedModule2 from "../src/compiler/pipeline/compile-program.ts";
import type { ProgramClosureCertificate } from "../src/compiler/shared/compiler-facts.ts";
import type * as LoadedModule1 from "../src/test-harness.ts";
import {
	digestSelfCompileOutput,
	prepareSelfCompileSource,
	SELF_COMPILE_CONFIG,
	selfCompileProfile,
} from "./self-compile-workload.ts";

const HELP = `Usage: npm run bench:self-compile-experiment -- <command> [options]

  capture DIRECTORY                 preserve the current native compiler and stripped Node source
  compare BASE CANDIDATE --output DIRECTORY
                                    run both captures on the same frozen BASE input

Options:
  --source-only                     capture Node source without building a native compiler
  --program CAPTURE                 compile an existing capture's frozen source (capture only)
  --ablate-core-family FAMILY       omit selected plans when building a compiler (capture only)
  --host native|node                compiler host (default: native)
  --workload parser|shape|full       frozen input cone (default: parser)
  --pairs N                         alternating measured pairs (default: 5)
  --cold                            Node fresh-process pairs without extra oracle or warmups
  --shared-oracle                   require both revisions to match the baseline Node output
  --bun EXECUTABLE                   check and time Bun on the same frozen input
  --gc-memory                       trace synchronized GC ownership samples (native diagnostics)
  --gc-memory-interval N             sample every N pauses and each pause ending a major cycle (default: 1)
  --candidate-nursery-max-bytes N    cap only the candidate nursery increment, at least 4194304
  --budget-seconds N                total command budget (default: 600)
  --plan=json                       show work without building or writing

Source-only captures contain no native executable or native closure certificate.
Native capture uses a fresh module frontend and development O2/no-LTO closed native code
without instrumentation, keeping portable GC-root trust independent of cache hits.
Compare runs a Node output oracle and one warmup per compiler revision before timing.
With --cold, the first measured baseline is the oracle; filesystem caches are not cleared.
Emitted C and stripped runtime-wire bytes must both match the selected oracle exactly.
Use --program with the same capture
before and after a code-generation change to measure its effect on one program.
This measures JS-to-C execution, not C builds.
Directories must be new. All logs, outputs, identities, and partial pairs are kept.
Exit 2 means failed or incomplete. Completion alone is not a performance verdict.
`;

const TARGETS = {
	parser: "src/compiler/frontend/parser.ts",
	shape: "src/compiler/core/core-ir-shape-provenance.ts",
	full: "bench/self-compile.mts",
} as const;

interface Options {
	command: "capture" | "compare";
	output: string;
	base?: string;
	candidate?: string;
	program?: string;
	host: "native" | "node";
	workload: keyof typeof TARGETS;
	pairs: number;
	cold: boolean;
	perRevisionOracle: boolean;
	budgetSeconds: number;
	plan: boolean;
	sourceOnly: boolean;
	gcMemory: boolean;
	gcMemoryInterval: number;
	bun?: string;
	candidateNurseryMaxBytes?: number;
	coreOptimizationAblation?: CoreOptimizationBenchmarkAblation["family"];
}

interface Capture {
	schema: 5;
	kind: "native" | "node";
	status: "complete";
	capturedAt: string;
	source: { commit: string; digest: string };
	coreOptimizationAblation?: CoreOptimizationBenchmarkAblation["family"];
	programSource?: { capturePath: string; captureManifestSha256: string };
	closure?: ProgramClosureCertificate;
	files: Record<string, string>;
	preparation: string;
	lockfile: string;
	host: { platform: string; arch: string; node: string; cpu: string };
	build?: { plan: unknown; toolchain: string; milliseconds: number };
}

interface Sample {
	label: string;
	wallMs: number;
	digest: string;
	wireDigest: string;
	wireBytes: number;
	units: number;
	codeUnits: number;
	phases: Record<string, number>;
	peakRssBytes?: number;
	/** User plus system CPU of the compiler process, GC worker threads included. */
	cpuMs?: number;
	/** Darwin's peak physical footprint, which excludes pages the GC has released. */
	peakFootprintBytes?: number;
	gcMemory?: {
		samples: number;
		peakManaged: Record<string, string | number>;
		peakProcess: Record<string, string | number>;
	};
}

function writeJson(file: string, value: unknown): void {
	const temporary = `${file}.tmp`;
	writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
	renameSync(temporary, file);
}

function sha256(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function git(args: Array<string>): string {
	const result = spawnSync("git", args, {
		encoding: "utf8",
		timeout: 30_000,
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout;
}

function sourceIdentity(): { commit: string; digest: string } {
	const commit = git(["rev-parse", "HEAD"]).trim();
	const hash = createHash("sha256").update(commit);
	hash.update(git(["diff", "--binary", "HEAD"]));
	for (const file of git(["ls-files", "--others", "--exclude-standard", "-z"])
		.split("\0")
		.filter(Boolean)
		.sort()) {
		const contents = lstatSync(file).isSymbolicLink()
			? Buffer.from(readlinkSync(file))
			: readFileSync(file);
		hash.update(`${file}\0${contents.length}\0`).update(contents);
	}
	return { commit, digest: hash.digest("hex") };
}

function captureFiles(directory: string): Record<string, string> {
	const files: Record<string, string> = {};
	const visit = (relative: string) => {
		const absolute = path.join(directory, relative);
		if (lstatSync(absolute).isDirectory()) {
			for (const name of readdirSync(absolute).sort()) {
				if (relative === "source" && name === "node_modules") continue;
				visit(path.join(relative, name));
			}
		} else {
			files[relative] = sha256(readFileSync(absolute));
		}
	};
	visit("source");
	if (existsSync(path.join(directory, "compiler"))) visit("compiler");
	return files;
}

function currentHost(): Capture["host"] {
	return {
		platform: process.platform,
		arch: process.arch,
		node: process.version,
		cpu: os.cpus()[0]?.model ?? "unknown",
	};
}

function cleanEnvironment(): NodeJS.ProcessEnv {
	const environment = { ...process.env };
	for (const key of Object.keys(environment)) {
		if (key.startsWith("MAL_") || key.startsWith("NODE_") || key.startsWith("BUN_"))
			delete environment[key];
	}
	environment.MAL_CORE_INSTRUMENTATION = "off";
	return environment;
}

async function captureCompiler(options: Options): Promise<void> {
	const directory = options.output;
	const program =
		options.program === undefined ? undefined : readCapture(options.program);
	const programSource =
		options.program === undefined
			? undefined
			: {
					capturePath: options.program,
					captureManifestSha256: sha256(
						readFileSync(path.join(options.program, "capture.json")),
					),
				};
	const source = sourceIdentity();
	writeFileSync(path.join(directory, "source.patch"), git(["diff", "--binary", "HEAD"]));
	console.log("prepare stripped compiler source");
	if (options.program === undefined)
		prepareSelfCompileSource(path.join(directory, "source"));
	else
		cpSync(path.join(options.program, "source"), path.join(directory, "source"), {
			recursive: true,
			verbatimSymlinks: true,
		});
	let native: Pick<Capture, "closure" | "build"> = {};
	if (!options.sourceOnly) {
		const load = (file: string) => import(pathToFileURL(path.resolve(file)).href);
		const { buildNativeProgramImageResult } = (await load(
			"src/test-harness.ts",
		)) as typeof LoadedModule1;
		const { compileEntrypoint } = (await load(
			"src/compiler/pipeline/compile-program.ts",
		)) as typeof LoadedModule2;
		const { stripCompactTypes } = (await load(
			"src/compiler/frontend/compact-type-strip.ts",
		)) as typeof LoadedModule3;
		const events: Array<unknown> = [];
		const started = performance.now();
		console.log("build closed native compiler");
		let closure: ProgramClosureCertificate | undefined;
		const image = compileEntrypoint(
			path.resolve(
				options.program === undefined
					? "bench/self-compile.mts"
					: path.join(options.program, "source/bench/self-compile.mts"),
			),
			{
				buildConfig: SELF_COMPILE_CONFIG,
				stripTypes: stripCompactTypes,
				entryGoal: "module",
				coreInstrumentation: "off",
				coreOptimizationBenchmarkAblation:
					options.coreOptimizationAblation === undefined
						? undefined
						: { family: options.coreOptimizationAblation },
				onProgramFacts(facts) {
					closure = facts.closure;
				},
			},
		);
		if (
			closure?.scope.kind !== "whole-program" ||
			closure.sourceClosure.kind !== "known"
		) {
			throw new Error("native compiler source closure was not certified");
		}
		const built = buildNativeProgramImageResult(image, {
			name: "self-compile-experiment",
			config: SELF_COMPILE_CONFIG,
			production: true,
			programProfile: selfCompileProfile(),
			compiled: true,
			translationUnits: true,
			environment: cleanEnvironment(),
			onNativeBuildPhase: (event) => {
				const progress = { ...event, elapsedMs: performance.now() - started };
				events.push(progress);
				writeJson(path.join(directory, "build-events.json"), events);
				console.log(JSON.stringify(progress));
			},
		});
		const milliseconds = performance.now() - started;
		copyFileSync(built.binaryPath, path.join(directory, "compiler"));
		writeJson(path.join(directory, "build-events.json"), events);
		native = {
			closure,
			build: {
				plan: built.context.plan,
				toolchain: built.context.toolchain.fingerprint,
				milliseconds,
			},
		};
	}
	if (!isDeepStrictEqual(source, sourceIdentity())) {
		throw new Error("source changed during capture; discard this capture and retry");
	}
	if (
		programSource !== undefined &&
		(!isDeepStrictEqual(program, readCapture(programSource.capturePath)) ||
			programSource.captureManifestSha256 !==
				sha256(readFileSync(path.join(programSource.capturePath, "capture.json"))))
	) {
		throw new Error("program capture changed during build");
	}
	const capture: Capture = {
		schema: 5,
		kind: options.sourceOnly ? "node" : "native",
		status: "complete",
		capturedAt: new Date().toISOString(),
		source,
		...(options.coreOptimizationAblation === undefined
			? {}
			: { coreOptimizationAblation: options.coreOptimizationAblation }),
		programSource,
		...native,
		files: captureFiles(directory),
		preparation:
			program?.preparation ??
			sha256(
				readFileSync(path.join(import.meta.dirname, "self-compile-workload.ts"), "utf8") +
					readFileSync(
						path.join(
							import.meta.dirname,
							"../src/compiler/frontend/compact-type-strip.ts",
						),
						"utf8",
					),
			),
		lockfile: sha256(readFileSync("package-lock.json")),
		host: currentHost(),
	};
	writeJson(path.join(directory, "capture.json"), capture);
}

function readCapture(directory: string): Capture {
	const capture = JSON.parse(
		readFileSync(path.join(directory, "capture.json"), "utf8"),
	) as Capture;
	if (
		capture.schema !== 5 ||
		capture.status !== "complete" ||
		(capture.kind !== "native" && capture.kind !== "node")
	) {
		throw new Error(`incomplete or unsupported capture: ${directory}`);
	}
	if (
		capture.kind === "native" &&
		(capture.closure?.scope.kind !== "whole-program" ||
			capture.closure.sourceClosure.kind !== "known" ||
			capture.build === undefined ||
			!existsSync(path.join(directory, "compiler")))
	) {
		throw new Error(`capture lacks certified source closure: ${directory}`);
	}
	if (!isDeepStrictEqual(capture.files, captureFiles(directory))) {
		throw new Error(`capture contents changed: ${directory}`);
	}
	if (!isDeepStrictEqual(capture.host, currentHost())) {
		throw new Error(`capture host or Node version changed: ${directory}`);
	}
	if (capture.lockfile !== sha256(readFileSync("package-lock.json"))) {
		throw new Error(`capture dependencies changed: ${directory}`);
	}
	return capture;
}

function summarizeCompilerPairs(pairs: ReadonlyArray<readonly [Sample, Sample]>) {
	if (pairs.length === 0) return undefined;
	const mean = (values: ReadonlyArray<number>) =>
		values.reduce((sum, value) => sum + value, 0) / values.length;
	const changes = pairs.map(
		([base, candidate]) => 100 * (1 - candidate.wallMs / base.wallMs),
	);
	const meanReductionPercent = mean(changes);
	return {
		pairs: pairs.length,
		baseMeanMs: mean(pairs.map(([base]) => base.wallMs)),
		candidateMeanMs: mean(pairs.map(([, candidate]) => candidate.wallMs)),
		meanReductionPercent,
		standardDeviationPercentagePoints:
			pairs.length < 2
				? null
				: Math.sqrt(
						changes.reduce(
							(sum, change) => sum + (change - meanReductionPercent) ** 2,
							0,
						) /
							(pairs.length - 1),
					),
		pairReductionsPercent: changes,
	};
}

function compareCapturedCompilers(options: Options): void {
	const baseDirectory = options.base!;
	const candidateDirectory = options.candidate!;
	const base = readCapture(baseDirectory);
	const candidate = readCapture(candidateDirectory);
	if (
		base.preparation !== candidate.preparation ||
		(options.host === "native" &&
			(!isDeepStrictEqual(base.build?.plan, candidate.build?.plan) ||
				base.build?.toolchain !== candidate.build?.toolchain))
	) {
		throw new Error("capture preparation or native toolchain/build plans differ");
	}
	if (
		options.host === "native" &&
		(base.kind !== "native" || candidate.kind !== "native")
	)
		throw new Error("native comparison requires two native compiler captures");
	const reportPath = path.join(options.output, "report.json");
	const target = path.join(baseDirectory, "source", TARGETS[options.workload]);
	const pairs: Array<readonly [Sample, Sample]> = [];
	const samples: Array<Sample> = [];
	const references: Array<Sample> = [];
	let bun: { executable: string; sha256: string; version: string } | undefined;
	if (options.bun !== undefined) {
		const version = spawnSync(options.bun, ["--version"], {
			encoding: "utf8",
			env: cleanEnvironment(),
			timeout: 20_000,
		});
		if (version.status !== 0) throw new Error(`Bun version probe failed: ${options.bun}`);
		bun = {
			executable: options.bun,
			sha256: sha256(readFileSync(options.bun)),
			version: version.stdout.trim(),
		};
	}
	const report = {
		schema: 1,
		status: "running",
		complete: false,
		options,
		captures: { base, candidate },
		target,
		samples,
		pairs,
		references,
		...(bun === undefined ? {} : { bun }),
	};
	const save = () =>
		writeJson(reportPath, { ...report, summary: summarizeCompilerPairs(pairs) });
	save();
	const run = (
		label: string,
		capture: string,
		host: "native" | "node" | "bun",
	): Sample => {
		const directory = path.join(options.output, label);
		mkdirSync(directory);
		const output = path.join(directory, "output");
		const executable =
			host === "native"
				? path.join(capture, "compiler")
				: host === "bun"
					? options.bun!
					: process.execPath;
		const args = [target, output];
		if (host !== "native")
			args.unshift(path.join(capture, "source/bench/self-compile.mts"));
		console.log(`${label}: ${executable}`);
		const stdoutPath = path.join(directory, "stdout.json");
		const stderrPath = path.join(directory, "stderr.log");
		const stdout = openSync(stdoutPath, "w");
		const stderr = openSync(stderrPath, "w");
		const timed = process.platform === "darwin" || process.platform === "linux";
		const started = performance.now();
		let result: ReturnType<typeof spawnSync>;
		const environment = cleanEnvironment();
		if (host === "native") {
			if (options.gcMemory) {
				environment.MAL_GC_STATS = "1";
				environment.MAL_GC_MEMORY_TRACE = String(options.gcMemoryInterval);
			}
			if (label.endsWith("-candidate") && options.candidateNurseryMaxBytes !== undefined)
				environment.MAL_GC_NURSERY_MAX_BYTES = String(options.candidateNurseryMaxBytes);
		}
		try {
			result = spawnSync(
				timed ? "/usr/bin/time" : executable,
				timed
					? [process.platform === "darwin" ? "-lp" : "-v", executable, ...args]
					: args,
				{
					env: environment,
					stdio: ["ignore", stdout, stderr],
				},
			);
		} finally {
			closeSync(stdout);
			closeSync(stderr);
		}
		const wallMs = performance.now() - started;
		if (result.error !== undefined) throw result.error;
		if (result.status !== 0)
			throw new Error(`${label} exited ${result.status}; see ${directory}`);
		const summary = JSON.parse(readFileSync(stdoutPath, "utf8")) as Omit<
			Sample,
			"label" | "wallMs" | "digest" | "wireDigest"
		>;
		if (
			!Number.isSafeInteger(summary.units) ||
			summary.units <= 0 ||
			!Number.isSafeInteger(summary.codeUnits) ||
			summary.codeUnits <= 0 ||
			!Number.isSafeInteger(summary.wireBytes) ||
			summary.wireBytes <= 0
		)
			throw new Error(`${label} emitted an invalid workload summary`);
		const wire = readFileSync(path.join(output, "self-compile.malw"));
		if (wire.length !== summary.wireBytes)
			throw new Error(`${label} runtime image byte count differs from its summary`);
		const resourceLog = readFileSync(stderrPath, "utf8");
		const rss =
			process.platform === "darwin"
				? resourceLog.match(/^\s*(\d+)\s+maximum resident set size\s*$/m)?.[1]
				: resourceLog.match(/Maximum resident set size \(kbytes\):\s*(\d+)/)?.[1];
		if (timed && rss === undefined)
			throw new Error(`${label} resource probe omitted peak RSS`);
		const seconds = (pattern: RegExp): number | undefined => {
			const match = pattern.exec(resourceLog)?.[1];
			return match === undefined ? undefined : Number(match);
		};
		const user = seconds(
			process.platform === "darwin"
				? /^user\s+([\d.]+)$/m
				: /User time \(seconds\):\s*([\d.]+)/,
		);
		const system = seconds(
			process.platform === "darwin"
				? /^sys\s+([\d.]+)$/m
				: /System time \(seconds\):\s*([\d.]+)/,
		);
		const footprint = resourceLog.match(/^\s*(\d+)\s+peak memory footprint\s*$/m)?.[1];
		let gcMemory: Sample["gcMemory"];
		if (options.gcMemory && host === "native") {
			const snapshots = resourceLog
				.split("\n")
				.filter((line) => line.startsWith("[gc-memory] "))
				.map((line) =>
					Object.fromEntries(
						[...line.matchAll(/([a-z_]+)=([^ ]+)/g)].map(
							(match) =>
								[
									match[1]!,
									/^\d+$/.test(match[2]!) ? Number(match[2]) : match[2]!,
								] as const,
						),
					),
				);
			if (
				snapshots.length === 0 ||
				snapshots.some(
					(row) =>
						row.schema !== 1 ||
						typeof row.managed_owned_bytes !== "number" ||
						typeof row.process_reserved_bytes !== "number",
				)
			)
				throw new Error(`${label} omitted valid GC memory snapshots`);
			gcMemory = {
				samples: snapshots.length,
				peakManaged: snapshots.reduce((peak, row) =>
					Number(row.managed_owned_bytes) > Number(peak.managed_owned_bytes) ? row : peak,
				),
				peakProcess: snapshots.reduce((peak, row) =>
					Number(row.process_reserved_bytes) > Number(peak.process_reserved_bytes)
						? row
						: peak,
				),
			};
		}
		return {
			...summary,
			label,
			...(gcMemory === undefined ? {} : { gcMemory }),
			wallMs,
			digest: digestSelfCompileOutput(output),
			wireDigest: sha256(wire),
			...(rss === undefined
				? {}
				: { peakRssBytes: Number(rss) * (process.platform === "linux" ? 1024 : 1) }),
			...(user === undefined || system === undefined
				? {}
				: { cpuMs: Math.round((user + system) * 1000) }),
			...(footprint === undefined ? {} : { peakFootprintBytes: Number(footprint) }),
		};
	};
	const verify = (sample: Sample, expected: Sample | undefined): void => {
		if (expected === undefined) throw new Error("Missing compiler revision oracle");
		if (
			sample.digest !== expected.digest ||
			sample.units !== expected.units ||
			sample.codeUnits !== expected.codeUnits
		)
			throw new Error(
				`${sample.label} output differs from the frozen Node oracle; see ${options.output}`,
			);
		if (
			sample.wireDigest !== expected.wireDigest ||
			sample.wireBytes !== expected.wireBytes
		)
			throw new Error(
				`${sample.label} runtime image differs from the frozen Node oracle; see ${options.output}`,
			);
	};
	let reference: Sample | undefined;
	let candidateReference: Sample | undefined;
	if (!options.cold) {
		reference = run("node-reference", baseDirectory, "node");
		references.push(reference);
		writeJson(path.join(options.output, "oracle.json"), reference);
		if (options.perRevisionOracle) {
			candidateReference = run("node-reference-candidate", candidateDirectory, "node");
			references.push(candidateReference);
			writeJson(path.join(options.output, "oracle-candidate.json"), candidateReference);
		}
		if (options.bun !== undefined) {
			const baseline = run("bun-reference", baseDirectory, "bun");
			references.push(baseline);
			writeJson(path.join(options.output, "bun-reference.json"), baseline);
			save();
			verify(baseline, reference);
			if (options.perRevisionOracle) {
				const head = run("bun-reference-candidate", candidateDirectory, "bun");
				references.push(head);
				writeJson(path.join(options.output, "bun-reference-candidate.json"), head);
				save();
				verify(head, candidateReference);
			}
		}
		save();
	}
	const checked = (label: string, directory: string): Sample => {
		const sample = run(label, directory, options.host);
		samples.push(sample);
		save();
		if (reference === undefined) {
			reference = sample;
			writeJson(path.join(options.output, "oracle.json"), reference);
		}
		const expected =
			directory === candidateDirectory && options.perRevisionOracle
				? candidateReference
				: reference;
		verify(sample, expected);
		return sample;
	};
	if (!options.cold) {
		checked("warm-base", baseDirectory);
		checked("warm-candidate", candidateDirectory);
	}
	for (let pair = 0; pair < options.pairs; pair++) {
		let baseline: Sample;
		let head: Sample;
		if (pair % 2 === 0) {
			baseline = checked(`pair-${pair}-base`, baseDirectory);
			head = checked(`pair-${pair}-candidate`, candidateDirectory);
		} else {
			head = checked(`pair-${pair}-candidate`, candidateDirectory);
			baseline = checked(`pair-${pair}-base`, baseDirectory);
		}
		pairs.push([baseline, head]);
		save();
	}
	readCapture(baseDirectory);
	readCapture(candidateDirectory);
	report.status = "complete";
	report.complete = true;
	save();
}

function parseOptions(args: Array<string>): Options | undefined {
	if (args.includes("--help") || args.includes("-h")) {
		console.log(HELP);
		return undefined;
	}
	const command = args.shift();
	if (command !== "capture" && command !== "compare") throw new Error(HELP);
	const take = (): string => {
		const value = args.shift();
		if (value === undefined || value.startsWith("--")) throw new Error(HELP);
		return value;
	};
	const first = path.resolve(take());
	const options: Options = {
		command,
		output: command === "capture" ? first : "",
		...(command === "compare" ? { base: first, candidate: path.resolve(take()) } : {}),
		host: "native",
		workload: "parser",
		pairs: 5,
		cold: false,
		perRevisionOracle: true,
		budgetSeconds: 600,
		plan: false,
		sourceOnly: false,
		gcMemory: false,
		gcMemoryInterval: 1,
	};
	while (args.length > 0) {
		const option = args.shift();
		if (option === "--plan=json") options.plan = true;
		else if (option === "--shared-oracle" && command === "compare")
			options.perRevisionOracle = false;
		else if (option === "--gc-memory" && command === "compare") options.gcMemory = true;
		else if (option === "--gc-memory-interval" && command === "compare") {
			const interval = Number(take());
			if (!Number.isSafeInteger(interval) || interval < 1)
				throw new Error("--gc-memory-interval requires a positive integer");
			options.gcMemoryInterval = interval;
		} else if (option === "--bun" && command === "compare")
			options.bun = path.resolve(take());
		else if (option === "--candidate-nursery-max-bytes" && command === "compare") {
			const bytes = Number(take());
			if (!Number.isSafeInteger(bytes) || bytes < 4194304)
				throw new Error(
					"--candidate-nursery-max-bytes requires an integer of at least 4194304",
				);
			options.candidateNurseryMaxBytes = bytes;
		} else if (option === "--cold" && command === "compare") options.cold = true;
		else if (option === "--source-only" && command === "capture")
			options.sourceOnly = true;
		else if (option === "--program" && command === "capture")
			options.program = path.resolve(take());
		else if (option === "--ablate-core-family" && command === "capture") {
			const family = take();
			if (
				!CORE_OPTIMIZATION_BENCHMARK_ABLATIONS.includes(
					family as CoreOptimizationBenchmarkAblation["family"],
				)
			)
				throw new Error(`unknown Core optimization ablation: ${family}`);
			options.coreOptimizationAblation =
				family as CoreOptimizationBenchmarkAblation["family"];
		} else if (option === "--output" && command === "compare")
			options.output = path.resolve(take());
		else if (option === "--host" && command === "compare") {
			const host = take();
			if (host !== "native" && host !== "node")
				throw new Error("--host requires native or node");
			options.host = host;
		} else if (option === "--workload" && command === "compare") {
			const workload = take();
			if (workload !== "parser" && workload !== "shape" && workload !== "full") {
				throw new Error("--workload requires parser, shape, or full");
			}
			options.workload = workload;
		} else if (
			option === "--budget-seconds" ||
			(option === "--pairs" && command === "compare")
		) {
			const number = Number(take());
			if (!Number.isSafeInteger(number) || number < 1)
				throw new Error(`${option} requires a positive integer`);
			if (option === "--budget-seconds" && number > 2_147_483)
				throw new Error("--budget-seconds exceeds the supported timer range");
			if (option === "--pairs") options.pairs = number;
			else options.budgetSeconds = number;
		} else throw new Error(`unknown option: ${option}`);
	}
	if (!options.output) throw new Error("compare requires --output DIRECTORY");
	if (
		(options.gcMemory || options.candidateNurseryMaxBytes !== undefined) &&
		options.host !== "native"
	)
		throw new Error("GC memory options require --host native");
	if (options.cold && options.host !== "node")
		throw new Error("--cold requires --host node");
	if (options.gcMemoryInterval !== 1 && !options.gcMemory)
		throw new Error("--gc-memory-interval requires --gc-memory");
	if (options.cold && options.bun !== undefined)
		throw new Error("Bun references require a comparison without --cold");
	if (options.cold) options.perRevisionOracle = false;
	return options;
}

async function runBoundedWorker(options: Options): Promise<void> {
	if (existsSync(options.output))
		throw new Error(`output already exists: ${options.output}`);
	mkdirSync(path.dirname(options.output), { recursive: true });
	mkdirSync(options.output);
	const reportPath = path.join(
		options.output,
		options.command === "capture" ? "capture.json" : "report.json",
	);
	writeJson(reportPath, { schema: 1, status: "running", complete: false, options });
	const log = path.join(options.output, "run.log");
	console.log(`${options.command}: ${options.output}\nlog: ${log}`);
	const descriptor = openSync(log, "w");
	let lease: ReturnType<typeof createCacheLease> | undefined;
	try {
		lease = createCacheLease("self-compile-experiment");
		await new Promise<void>((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[import.meta.filename, "--worker", JSON.stringify(options)],
				{
					env: cleanEnvironment(),
					stdio: ["ignore", descriptor, descriptor],
					detached: process.platform !== "win32",
				},
			);
			let interrupted = false;
			const kill = () => {
				if (child.pid === undefined) return;
				if (process.platform === "win32") {
					spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
						timeout: 5000,
					});
				} else {
					try {
						process.kill(-child.pid, "SIGKILL");
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
					}
				}
			};
			const stop = () => {
				if (interrupted) return;
				interrupted = true;
				kill();
			};
			process.once("SIGINT", stop);
			process.once("SIGTERM", stop);
			const timer = setTimeout(stop, options.budgetSeconds * 1000);
			const cleanup = () => {
				clearTimeout(timer);
				process.removeListener("SIGINT", stop);
				process.removeListener("SIGTERM", stop);
			};
			child.once("error", (error) => {
				cleanup();
				reject(error);
			});
			child.once("close", (code) => {
				cleanup();
				if (interrupted || code !== 0) {
					const error = interrupted
						? "time budget exhausted or interrupted"
						: `worker exited ${code}; see ${log}`;
					const report = JSON.parse(readFileSync(reportPath, "utf8")) as Record<
						string,
						unknown
					>;
					writeJson(reportPath, {
						...report,
						status: interrupted ? "incomplete" : "failed",
						complete: false,
						error,
					});
					reject(new Error(error));
				} else resolve();
			});
		});
	} catch (error) {
		const report = JSON.parse(readFileSync(reportPath, "utf8")) as Record<
			string,
			unknown
		>;
		if (report.status === "running") {
			writeJson(reportPath, {
				...report,
				status: "failed",
				complete: false,
				error: String(error),
			});
		}
		throw error;
	} finally {
		closeSync(descriptor);
		lease?.release();
	}
	console.log(`complete: ${reportPath}`);
}

if (import.meta.main) {
	try {
		if (process.argv[2] === "--worker") {
			const options = JSON.parse(process.argv[3]!) as Options;
			if (options.command === "capture") await captureCompiler(options);
			else compareCapturedCompilers(options);
		} else {
			const options = parseOptions(process.argv.slice(2));
			if (options?.plan) {
				console.log(
					JSON.stringify(
						{
							...options,
							work:
								options.command === "capture"
									? [
											options.program === undefined
												? "prepare stripped Node source"
												: "verify and reuse frozen program capture",
											...(options.sourceOnly
												? []
												: ["build and preserve native compiler"]),
											"verify source identity",
										]
									: [
											"verify capture integrity and compatibility",
											...(options.cold
												? ["first measured baseline is the Node oracle", "zero warmups"]
												: [
														options.perRevisionOracle
															? "two Node oracles"
															: "one Node oracle",
														"two warmups",
													]),
											...(options.bun === undefined
												? []
												: [
														options.perRevisionOracle
															? "two Bun references"
															: "one Bun reference",
													]),
											`${2 * options.pairs} measured compiler runs`,
											...(options.gcMemory
												? ["GC ownership tracing; diagnostic timings"]
												: []),
											...(options.candidateNurseryMaxBytes === undefined
												? []
												: [
														`candidate nursery increment capped at ${options.candidateNurseryMaxBytes} bytes`,
													]),
											"verify emitted C and stripped runtime-wire byte parity",
											"verify capture integrity",
										],
							failureExitCode: 2,
						},
						null,
						2,
					),
				);
			} else if (options !== undefined) await runBoundedWorker(options);
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 2;
	}
}
