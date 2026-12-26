import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	constants,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_GRAPH, writeGraph } from "../bench/poc/scaling/graph.ts";
import { interval } from "../bench/poc/selfhost/matrix.ts";
import { artifactFileDigest } from "../src/artifact-store.ts";
import { writeFileAtomically } from "../src/atomic-file.ts";
import { CommandProgress } from "../src/command-progress.ts";
import { performanceSourceIdentity } from "./bench-compare.ts";
import { waitForHttpPort } from "./bench-http-ordinary.ts";
import {
	formatOhaDuration,
	parseCheckedOhaOutput,
	planExpressHttpWorkload,
} from "./bench-http.ts";
import type { ExpressHttpWorkload } from "./bench-http.ts";
import { isMainModule } from "./main-module.ts";
import {
	PerformanceProcessMemoryError,
	runBoundedProcess,
} from "./performance-process.ts";
import {
	buildWithPreviousRelease,
	PREVIOUS_RELEASE_MEMORY_BYTES,
	previousReleaseCache,
	previousReleaseEnvironment,
} from "./previous-release.ts";
import { parseGcStats } from "./runtime-gap.ts";
import { cleanTestEnvironment } from "./test-environment.ts";
import { parseExternalPeakRss, summarizeV8GcTrace } from "./v8-gc-trace.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const cacheRoot = path.join(repositoryRoot, ".cache/bench-applications");
const workloadIds = [
	"javascript",
	"javascript-v2",
	"express-in-process",
	"compile-express",
	"compile-modules",
	"compile-cli",
	"hello-startup",
	"express-startup",
	"express-http",
] as const;
type WorkloadId = (typeof workloadIds)[number];
type CompileId = Extract<WorkloadId, `compile-${string}`>;
const isCompile = (id: WorkloadId): id is CompileId => id.startsWith("compile-");
type Host = "node" | "bun" | "maligator" | "previous";
type NativeHost = Extract<Host, "maligator" | "previous">;

const LAUNCHES = 20;
const HTTP_CONCURRENCY = 50;
/** Many small modules, so a build spends its time on the module graph too. */
const COMPILE_GRAPH = { ...DEFAULT_GRAPH, leaves: 4096, modules: 2048 };
const RUN_TIMEOUT_MS = 300_000;
const BUILD_TIMEOUT_MS = 30 * 60_000;

const HELP = `Usage: npm run bench:applications -- [options]

Runs the same programs on Node.js, Bun, this revision and the previous release, checks
that every host gives Node's output, and rotates the host order between samples.

  --cli CLI              Installed native CLI of this revision. Builds the programs and
                         joins the compile workloads (default: the checkout on Node.js)
  --previous CLI         CLI of the previous release
  --bun PATH             Bun executable
  --workload ID          ${workloadIds.join(", ")}; repeatable
  --samples N            Samples per host (default 5)
  --http-seconds N       Load per host and sample, split over the routes (default 5)
  --requests N           Requests per in-process Express sample (default 20000)
  --compile-input DIR    Frozen CLI checkout that compile-cli builds (default: this
                         checkout). The previous release only builds the other compile
                         workloads, and is stopped at ${PREVIOUS_RELEASE_MEMORY_BYTES / 1024 ** 3} GiB
  --output PATH          JSON report (default .cache/bench-applications/<time>.json)
  --plan=json            Print the selection and exit
`;

interface Options {
	cli: string | undefined;
	previous: string | undefined;
	bun: string | undefined;
	workloads: ReadonlyArray<WorkloadId>;
	samples: number;
	httpSeconds: number;
	requests: number;
	compileInput: string;
	output: string;
	plan: boolean;
}

function parseOptions(args: ReadonlyArray<string>): Options {
	const options: Options = {
		cli: undefined,
		previous: undefined,
		bun: undefined,
		workloads: [],
		samples: 5,
		httpSeconds: 5,
		requests: 20_000,
		compileInput: repositoryRoot,
		output: path.join(
			cacheRoot,
			`${new Date().toISOString().replaceAll(":", "-").slice(0, 19)}.json`,
		),
		plan: false,
	};
	const selected = new Set<WorkloadId>();
	for (let index = 0; index < args.length; index++) {
		const option = args[index]!;
		if (option === "--plan=json") {
			options.plan = true;
			continue;
		}
		const value = args[++index];
		if (value === undefined) throw new Error(`${option} requires a value\n${HELP}`);
		const count = () => {
			const number = Number(value);
			if (!Number.isSafeInteger(number) || number < 1)
				throw new Error(`${option} requires a positive integer`);
			return number;
		};
		switch (option) {
			case "--cli":
				options.cli = path.resolve(value);
				break;
			case "--previous":
				options.previous = path.resolve(value);
				break;
			case "--bun":
				options.bun = path.resolve(value);
				break;
			case "--workload": {
				const id = workloadIds.find((item) => item === value);
				if (id === undefined)
					throw new Error(`--workload requires ${workloadIds.join(", ")}`);
				selected.add(id);
				break;
			}
			case "--samples":
				options.samples = count();
				break;
			case "--http-seconds":
				options.httpSeconds = count();
				break;
			case "--requests":
				options.requests = count();
				break;
			case "--compile-input":
				options.compileInput = path.resolve(value);
				break;
			case "--output":
				options.output = path.resolve(value);
				break;
			default:
				throw new Error(`unknown option ${option}\n${HELP}`);
		}
	}
	options.workloads = workloadIds.filter((id) => selected.size === 0 || selected.has(id));
	return options;
}

interface Resources {
	readonly wallMs: number;
	/** User and system time of the process and the children it waited for. */
	readonly cpuMs: number;
	/** The largest single process, not a sum over the process tree. */
	readonly peakRssBytes?: number;
	readonly instructions?: number;
}

type Sample = Partial<Resources> & {
	/** What the workload itself reports, by metric. */
	readonly values: Readonly<Record<string, number>>;
};

interface GcSample {
	readonly collections: number;
	readonly totalMs: number;
	readonly maxPauseMs: number;
	readonly allocatedBytes?: number;
	readonly peakLiveBytes?: number;
}

interface HostResult {
	readonly samples: Array<Sample>;
	/** Why the host has no more samples. */
	stopped?: string;
	gc?: GcSample;
	executableBytes?: number;
}

type WorkloadResult = Partial<Record<Host, HostResult>>;

interface RunOptions {
	readonly cwd?: string;
	readonly timeoutMs?: number;
	readonly memoryLimitBytes?: number;
}

async function run(
	command: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv,
	options: RunOptions = {},
) {
	const result = await runBoundedProcess(command[0]!, command.slice(1), {
		cwd: options.cwd ?? repositoryRoot,
		environment,
		timeoutMs: options.timeoutMs ?? RUN_TIMEOUT_MS,
		memoryLimitBytes: options.memoryLimitBytes,
	});
	if (result.exitCode !== 0)
		throw new Error(
			`${command.join(" ")} exited ${result.exitCode}:\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-4000)}`,
		);
	return result;
}

async function runWithResources(
	command: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv,
	options: RunOptions = {},
) {
	const flag = process.platform === "darwin" ? "-l" : "-v";
	const started = performance.now();
	const result = await run(["/usr/bin/time", flag, ...command], environment, options);
	const wallMs = performance.now() - started;
	const { stdout, stderr } = result;
	const mac = /([\d.]+) user\s+([\d.]+) sys/.exec(stderr);
	const user = mac?.[1] ?? /User time \(seconds\): ([\d.]+)/.exec(stderr)?.[1];
	const system = mac?.[2] ?? /System time \(seconds\): ([\d.]+)/.exec(stderr)?.[1];
	if (user === undefined || system === undefined)
		throw new Error(`/usr/bin/time reported no CPU time:\n${stderr.slice(-2000)}`);
	const instructions = /(\d+)\s+instructions retired/.exec(stderr)?.[1];
	const resources: Resources = {
		wallMs,
		cpuMs: (Number(user) + Number(system)) * 1000,
		peakRssBytes: parseExternalPeakRss(stderr, process.platform),
		...(instructions === undefined ? {} : { instructions: Number(instructions) }),
	};
	return { stdout, stderr, resources };
}

/** A program that runs once per sample and prints its result. */
interface ProgramWorkload {
	readonly entry: string;
	readonly environment?: NodeJS.ProcessEnv;
	/** Bare launches per sample; the reported wall time is their median. */
	readonly launches?: number;
	/** The part of the output that has to be the same on every host, and its metrics. */
	readonly read: (stdout: string) => { oracle: unknown; values: Record<string, number> };
}

const lastJson = (stdout: string): unknown =>
	JSON.parse(
		stdout
			.trim()
			.split("\n")
			.findLast((line) => line.startsWith("{")) ?? "null",
	);

function readPhases(stdout: string) {
	const { workload, phases } = lastJson(stdout) as {
		workload: string;
		phases: Record<string, { checksum: number; elapsedMs: number }>;
	};
	const entries = Object.entries(phases);
	return {
		oracle: [workload, entries.map(([name, { checksum }]) => [name, checksum])],
		values: {
			phasesMs: entries.reduce((sum, [, { elapsedMs }]) => sum + elapsedMs, 0),
			...Object.fromEntries(
				entries.map(([name, { elapsedMs }]) => [`phase:${name}`, elapsedMs]),
			),
		},
	};
}

function programs(options: Options): Partial<Record<WorkloadId, ProgramWorkload>> {
	return {
		javascript: { entry: "bench/javascript.mjs", read: readPhases },
		"javascript-v2": { entry: "bench/javascript-v2.mjs", read: readPhases },
		"express-in-process": {
			entry: "bench/http/express-in-process.cjs",
			environment: { EXPRESS_REQUESTS: String(options.requests) },
			read: (stdout) => {
				const { completed, checksum, oracles, requestsPerSecond } = lastJson(stdout) as {
					completed: number;
					checksum: number;
					oracles: unknown;
					requestsPerSecond: number;
				};
				return { oracle: [completed, checksum, oracles], values: { requestsPerSecond } };
			},
		},
		"hello-startup": {
			entry: "bench/size/hello.mjs",
			launches: LAUNCHES,
			read: (stdout) => ({ oracle: stdout, values: {} }),
		},
	};
}

const median = (values: ReadonlyArray<number>) => {
	const sorted = values.toSorted((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? (sorted[middle - 1]! + sorted[middle]!) / 2
		: sorted[middle]!;
};

function assertSame(workload: string, host: Host, expected: unknown, actual: unknown) {
	if (JSON.stringify(expected) !== JSON.stringify(actual))
		throw new Error(
			`${workload} on ${host} differs from Node: ${JSON.stringify(actual)?.slice(0, 1000)} != ${JSON.stringify(expected)?.slice(0, 1000)}`,
		);
}

const rotated = <T>(items: ReadonlyArray<T>, by: number) => [
	...items.slice(by % items.length),
	...items.slice(0, by % items.length),
];

class Comparison {
	readonly options: Options;
	readonly scratch: string;
	readonly hosts: ReadonlyArray<Host>;
	readonly progress: CommandProgress;
	readonly results: Partial<Record<WorkloadId, WorkloadResult>> = {};
	readonly notes: Array<string> = [];
	readonly #binaries = new Map<string, string>();

	constructor(options: Options, scratch: string, progress: CommandProgress) {
		this.options = options;
		this.scratch = scratch;
		this.progress = progress;
		this.hosts = [
			"node",
			...(options.bun === undefined ? [] : (["bun"] as const)),
			"maligator",
			...(options.previous === undefined ? [] : (["previous"] as const)),
		];
	}

	async #build(host: NativeHost, entry: string): Promise<string> {
		const key = `${host}\0${entry}`;
		const known = this.#binaries.get(key);
		if (known !== undefined) return known;
		this.progress.detail(`${entry} · build with ${host}`);
		const cwd = path.join(this.scratch, "programs", host);
		const binary =
			host === "previous"
				? await buildWithPreviousRelease(
						this.options.previous!,
						path.join(repositoryRoot, entry),
						{},
						cwd,
						BUILD_TIMEOUT_MS,
					)
				: await this.#buildHere(entry, cwd);
		this.#binaries.set(key, binary);
		return binary;
	}

	async #buildHere(entry: string, cwd: string): Promise<string> {
		mkdirSync(cwd, { recursive: true });
		const config = path.join(cwd, "defaults.mjs");
		writeFileSync(config, "export default {};\n");
		const { stdout } = await run(
			[
				...(this.options.cli === undefined
					? [process.execPath, path.join(repositoryRoot, "src/index.ts")]
					: [this.options.cli]),
				"build",
				path.join(repositoryRoot, entry),
				"--production",
				"--name",
				path.basename(entry).replace(/\W/g, "-"),
				"--config",
				config,
			],
			cleanTestEnvironment(),
			{ cwd, timeoutMs: BUILD_TIMEOUT_MS },
		);
		return stdout.trim().split("\n").at(-1)!;
	}

	async #command(host: Host, entry: string): Promise<ReadonlyArray<string>> {
		if (host === "node") return [process.execPath, path.join(repositoryRoot, entry)];
		if (host === "bun") return [this.options.bun!, path.join(repositoryRoot, entry)];
		return [await this.#build(host, entry)];
	}

	async #prepare(id: WorkloadId, entry: string) {
		const commands = new Map<Host, ReadonlyArray<string>>();
		const result: Partial<Record<Host, HostResult>> = {};
		for (const host of this.hosts) {
			const command = await this.#command(host, entry);
			commands.set(host, command);
			result[host] = {
				samples: [],
				...(host === "maligator" || host === "previous"
					? { executableBytes: statSync(command[0]!).size }
					: {}),
			};
		}
		this.results[id] = result;
		return { commands, result: result as Record<Host, HostResult> };
	}

	async program(id: WorkloadId, workload: ProgramWorkload) {
		const { commands, result } = await this.#prepare(id, workload.entry);
		const environment = cleanTestEnvironment(workload.environment);
		let oracle: unknown;
		const once = async (host: Host) => {
			const { stdout, resources } = await runWithResources(
				commands.get(host)!,
				environment,
			);
			const { oracle: actual, values } = workload.read(stdout);
			oracle ??= actual;
			assertSame(id, host, oracle, actual);
			return { ...resources, values };
		};
		for (const host of this.hosts) {
			this.progress.detail(`${id} · check ${host}`);
			await once(host);
		}
		for (let sample = 0; sample < this.options.samples; sample++) {
			for (const host of rotated(this.hosts, sample)) {
				this.progress.detail(`${id} · ${sample + 1}/${this.options.samples} · ${host}`);
				const measured = await once(host);
				const walls: Array<number> = [];
				for (let launch = 0; launch < (workload.launches ?? 0); launch++) {
					const started = performance.now();
					await run(commands.get(host)!, environment);
					walls.push(performance.now() - started);
				}
				result[host].samples.push(
					walls.length === 0 ? measured : { ...measured, wallMs: median(walls) },
				);
			}
		}
		for (const host of this.hosts) {
			this.progress.detail(`${id} · garbage collection · ${host}`);
			result[host].gc = await this.#gc(host, commands.get(host)!, environment);
		}
	}

	/** A run of its own, since reporting collections costs time. Bun reports none. */
	async #gc(
		host: Host,
		command: ReadonlyArray<string>,
		environment: NodeJS.ProcessEnv,
	): Promise<GcSample | undefined> {
		if (host === "bun") return undefined;
		if (host === "node") {
			const { stdout } = await run(
				[command[0]!, "--trace-gc-nvp", ...command.slice(1)],
				environment,
			);
			const trace = summarizeV8GcTrace(stdout, 0, Infinity);
			return {
				collections: trace.events,
				totalMs: trace.wallMs,
				maxPauseMs: trace.maximumPauseMs,
			};
		}
		const { stderr } = await run(command, { ...environment, MAL_GC_STATS: "1" });
		const stats = parseGcStats(stderr);
		if (stats === undefined) throw new Error(`${host} printed no collector statistics`);
		return {
			collections: stats.collections!,
			totalMs: stats.total_ms!,
			maxPauseMs: stats.max_pause_ms!,
			allocatedBytes: stats.allocated_bytes,
			peakLiveBytes: stats.peak_live_bytes,
		};
	}

	/** What a program built by the compile workloads has to print, as Node prints it. */
	#compileInput(id: CompileId): {
		entry: string;
		behaviour: (program: ReadonlyArray<string>) => Promise<unknown>;
	} {
		const environment = cleanTestEnvironment({ EXPRESS_REQUESTS: "100" });
		const output = async (command: ReadonlyArray<string>) =>
			(await run(command, environment)).stdout;
		if (id === "compile-express") {
			const { entry, read } = programs(this.options)["express-in-process"]!;
			return {
				entry: path.join(repositoryRoot, entry),
				behaviour: async (program) => read(await output(program)).oracle,
			};
		}
		if (id === "compile-modules")
			return {
				entry: writeGraph(path.join(this.scratch, "modules"), COMPILE_GRAPH).entry,
				behaviour: (program) => output([...program, "7"]),
			};
		return {
			entry: path.join(this.options.compileInput, "src/index.ts"),
			behaviour: async (program) => [
				await output([...program, "--version"]),
				await output([...program, "build", "--help"]),
			],
		};
	}

	/**
	 * Builds one program with each compiler from an empty application cache. Executables of
	 * the same compiler have to be equal; those of different compilers only have to behave
	 * the same.
	 */
	async compile(id: CompileId) {
		const { entry, behaviour } = this.#compileInput(id);
		const source = path.join(repositoryRoot, "src/index.ts");
		const hosts = this.hosts.filter(
			(host) =>
				(host !== "maligator" || this.options.cli !== undefined) &&
				(host !== "previous" || id !== "compile-cli"),
		);
		if (this.options.cli === undefined)
			this.notes.push(`${id} has no maligator row: it needs --cli`);
		const result = Object.fromEntries(
			hosts.map((host) => [host, { samples: [] }]),
		) as unknown as Record<Host, HostResult>;
		this.results[id] = result;
		const command: Record<Host, ReadonlyArray<string>> = {
			node: [process.execPath, source],
			bun: [this.options.bun!, source],
			maligator: [this.options.cli!],
			previous: [this.options.previous!],
		};
		const expected = await behaviour([process.execPath, entry]);
		const digests = new Map<Host, string>();
		if (hosts.includes("previous"))
			// Puts the release's runtime archives in its cache, which every host then has.
			await this.#build("previous", "bench/size/hello.mjs");
		for (let sample = 0; sample < this.options.samples; sample++) {
			for (const host of rotated(hosts, sample)) {
				if (result[host].stopped !== undefined) continue;
				this.progress.detail(`${id} · ${sample + 1}/${this.options.samples} · ${host}`);
				const cwd = path.join(this.scratch, "compile", host);
				mkdirSync(cwd, { recursive: true });
				let environment = cleanTestEnvironment();
				if (host === "previous") {
					const cache = path.join(cwd, "cache");
					cpSync(previousReleaseCache, cache, {
						recursive: true,
						mode: constants.COPYFILE_FICLONE,
						verbatimSymlinks: true,
					});
					environment = previousReleaseEnvironment(cache);
				}
				try {
					const { stdout, resources } = await runWithResources(
						[
							...command[host],
							"build",
							entry,
							"--production",
							"--name",
							"program",
							...(host === "previous" ? [] : ["--no-cache"]),
						],
						environment,
						{
							cwd,
							timeoutMs: BUILD_TIMEOUT_MS,
							memoryLimitBytes:
								host === "previous" ? PREVIOUS_RELEASE_MEMORY_BYTES : undefined,
						},
					);
					const binary = stdout.trim().split("\n").at(-1)!;
					const digest = artifactFileDigest(binary);
					if (digests.has(host)) assertSame(id, host, digests.get(host), digest);
					else {
						digests.set(host, digest);
						assertSame(id, host, expected, await behaviour([binary]));
						result[host].executableBytes = statSync(binary).size;
					}
					result[host].samples.push({ ...resources, values: {} });
				} catch (error) {
					if (!(error instanceof PerformanceProcessMemoryError)) throw error;
					result[host].stopped = error.message;
					this.notes.push(`${id} on ${host} is over the limit: ${error.message}`);
				} finally {
					rmSync(cwd, { recursive: true, force: true });
				}
			}
		}
		if (digests.has("bun"))
			assertSame(id, "bun", digests.get("node"), digests.get("bun"));
		if (digests.has("maligator") && digests.get("maligator") !== digests.get("node"))
			this.notes.push(
				`${id}: the installed CLI and the checkout wrote different executables, so they differ in revision or runtime pack`,
			);
	}

	async #server(command: ReadonlyArray<string>) {
		let stderr = "";
		const started = performance.now();
		const child = spawn(command[0]!, command.slice(1), {
			env: cleanTestEnvironment({ PORT: "0" }),
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString()).slice(-8192);
		});
		try {
			const port = await waitForHttpPort(child, started + 10_000, () => stderr);
			return {
				child,
				origin: `http://127.0.0.1:${port}`,
				started,
				listeningMs: performance.now() - started,
			};
		} catch (error) {
			child.kill("SIGKILL");
			throw error;
		}
	}

	async #stop(child: ChildProcess) {
		if (child.exitCode !== null || child.signalCode !== null) return;
		const exited = once(child, "exit");
		child.kill("SIGTERM");
		await exited;
	}

	async expressStartup() {
		const id = "express-startup";
		const { commands, result } = await this.#prepare(id, "bench/http/express-server.cjs");
		let oracle: unknown;
		for (let sample = -1; sample < this.options.samples; sample++) {
			for (const host of rotated(this.hosts, sample + 1)) {
				this.progress.detail(
					sample < 0
						? `${id} · check ${host}`
						: `${id} · ${sample + 1}/${this.options.samples} · ${host}`,
				);
				const listening: Array<number> = [];
				const responded: Array<number> = [];
				let usage = { cpuMs: 0, rssBytes: 0 };
				for (let launch = 0; launch < (sample < 0 ? 1 : LAUNCHES); launch++) {
					const server = await this.#server(commands.get(host)!);
					try {
						const response = await fetch(`${server.origin}/middleware`);
						const actual = [response.status, await response.text()];
						responded.push(performance.now() - server.started);
						listening.push(server.listeningMs);
						oracle ??= actual;
						assertSame(id, host, oracle, actual);
						usage = processUsage(server.child);
					} finally {
						await this.#stop(server.child);
					}
				}
				if (sample >= 0)
					result[host].samples.push({
						wallMs: median(responded),
						cpuMs: usage.cpuMs,
						values: {
							listeningMs: median(listening),
							rssAfterFirstResponseBytes: usage.rssBytes,
						},
					});
			}
		}
	}

	async expressHttp() {
		const id = "express-http";
		const { commands, result } = await this.#prepare(id, "bench/http/express-server.cjs");
		const plan = planExpressHttpWorkload(this.options.httpSeconds);
		const statuses: Record<ExpressHttpWorkload["name"], ReadonlyArray<number>> = {
			routes: [200, 302, 404, 500],
			json: [201],
			form: [200],
		};
		let oracle: unknown;
		for (let sample = 0; sample < this.options.samples; sample++) {
			for (const host of rotated(this.hosts, sample)) {
				this.progress.detail(`${id} · ${sample + 1}/${this.options.samples} · ${host}`);
				const server = await this.#server(commands.get(host)!);
				try {
					const actual = await responses(server.origin, plan);
					oracle ??= actual;
					assertSame(id, host, oracle, actual);
					// One second of the same mix brings the JITs and the caches to their plateau.
					for (const workload of planExpressHttpWorkload(1))
						this.#load(server.origin, workload, statuses[workload.name]);
					const values: Record<string, number> = {};
					const before = processUsage(server.child);
					let requests = 0;
					for (const workload of plan) {
						const metrics = this.#load(server.origin, workload, statuses[workload.name]);
						values[`${workload.name}:requestsPerSecond`] = metrics.completedRps;
						values[`${workload.name}:p99Ms`] = metrics.p99Ms;
						requests += metrics.completedRequests;
					}
					const after = processUsage(server.child);
					values.cpuUsPerRequest = ((after.cpuMs - before.cpuMs) * 1000) / requests;
					values.rssAfterLoadBytes = after.rssBytes;
					result[host].samples.push({ values });
				} finally {
					await this.#stop(server.child);
				}
			}
		}
	}

	#load(origin: string, workload: ExpressHttpWorkload, statuses: ReadonlyArray<number>) {
		const urls = path.join(this.scratch, "urls.txt");
		writeFileSync(urls, `${workload.paths.map((item) => origin + item).join("\n")}\n`);
		const output = execFileSync(
			"oha",
			[
				...["-z", formatOhaDuration(workload.durationSeconds)],
				...["-c", String(HTTP_CONCURRENCY)],
				...["--no-tui", "--output-format", "json", "--redirect", "0"],
				...(workload.method === undefined ? [] : ["--method", workload.method]),
				...(workload.headers ?? []).flatMap((header) => ["-H", header]),
				...(workload.body === undefined ? [] : ["-d", workload.body]),
				"--urls-from-file",
				urls,
			],
			{ encoding: "utf8", env: cleanTestEnvironment({ NO_COLOR: "false" }) },
		);
		return parseCheckedOhaOutput(output, statuses);
	}
}

async function responses(origin: string, plan: ReadonlyArray<ExpressHttpWorkload>) {
	const observed = [];
	for (const { paths, method, headers, body } of plan) {
		for (const item of paths) {
			const response = await fetch(origin + item, {
				method,
				body,
				redirect: "manual",
				headers: (headers ?? []).map((header) => header.split(": ") as [string, string]),
			});
			observed.push([item, response.status, await response.text()]);
		}
	}
	return observed;
}

/** CPU time so far and the present resident size of one process, without its children. */
function processUsage(child: ChildProcess) {
	const output = execFileSync("ps", ["-o", "time=,rss=", "-p", String(child.pid)], {
		encoding: "utf8",
	});
	const match = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):([\d.]+)\s+(\d+)\s*$/.exec(output);
	if (match === null) throw new Error(`ps gave no usage for ${child.pid}: ${output}`);
	const [days, hours, minutes, seconds, kilobytes] = match
		.slice(1)
		.map((part) => Number(part ?? 0)) as [number, number, number, number, number];
	return {
		cpuMs: (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000,
		rssBytes: kilobytes * 1024,
	};
}

/** Medians per host, and this revision over each other host per rotation round. */
function summarize(result: WorkloadResult) {
	const flat = ({ values, ...resources }: Sample) =>
		({ ...resources, ...values }) as Record<string, number | undefined>;
	const rows = Object.entries(result) as Array<[Host, HostResult]>;
	const own = result.maligator?.samples.map(flat) ?? [];
	return Object.fromEntries(
		rows.map(([host, { samples, gc, executableBytes, stopped }]) => {
			const measured = samples.map(flat);
			const metrics = Object.keys(measured[0] ?? {}).filter((metric) =>
				measured.every((sample) => Number.isFinite(sample[metric])),
			);
			return [
				host,
				{
					medians: Object.fromEntries(
						metrics.map((metric) => [
							metric,
							median(measured.map((sample) => sample[metric]!)),
						]),
					),
					...(host === "maligator" || own.length === 0
						? {}
						: {
								maligatorRatio: Object.fromEntries(
									metrics.map((metric) => [
										metric,
										interval(
											measured.flatMap((sample, index) => {
												const mine = own[index]?.[metric];
												return mine === undefined ? [] : [mine / sample[metric]!];
											}),
										),
									]),
								),
							}),
					gc,
					executableBytes,
					stopped,
				},
			];
		}),
	);
}

function printSummary(id: string, summary: ReturnType<typeof summarize>) {
	console.log(`\n${id}`);
	const metrics = [
		...new Set(Object.values(summary).flatMap(({ medians }) => Object.keys(medians))),
	].filter((metric) => !metric.startsWith("phase:"));
	const hosts = Object.keys(summary);
	console.log(`| Metric | ${hosts.join(" | ")} |`);
	console.log(`| --- | ${hosts.map(() => "---:").join(" | ")} |`);
	const show = (metric: string, value: number | undefined) =>
		value === undefined
			? "-"
			: metric.endsWith("Bytes")
				? `${(value / 1024 ** 2).toFixed(1)} MiB`
				: metric === "instructions"
					? `${(value / 1e9).toFixed(2)} G`
					: value.toFixed(2);
	for (const metric of metrics)
		console.log(
			`| ${metric} | ${hosts.map((host) => show(metric, summary[host]!.medians[metric])).join(" | ")} |`,
		);
	for (const [name, pick] of [
		["gc.maxPauseMs", (host: string) => summary[host]!.gc?.maxPauseMs],
		["gc.allocatedBytes", (host: string) => summary[host]!.gc?.allocatedBytes],
		["executableBytes", (host: string) => summary[host]!.executableBytes],
	] as const)
		if (hosts.some((host) => pick(host) !== undefined))
			console.log(
				`| ${name} | ${hosts.map((host) => show(name, pick(host))).join(" | ")} |`,
			);
}

const toolIdentity = (file: string | undefined) =>
	file === undefined
		? null
		: {
				path: file,
				sha256: artifactFileDigest(file),
				version: execFileSync(file, ["--version"], {
					encoding: "utf8",
					env: cleanTestEnvironment(),
				}).trim(),
			};

export async function runApplications(args: ReadonlyArray<string>) {
	if (args.includes("--help") || args.includes("-h")) {
		console.log(HELP);
		return;
	}
	const options = parseOptions(args);
	if (!existsSync(path.join(options.compileInput, "src/index.ts")))
		throw new Error(`--compile-input has no src/index.ts: ${options.compileInput}`);
	mkdirSync(cacheRoot, { recursive: true });
	const progress = new CommandProgress("bench-applications");
	const scratch = mkdtempSync(path.join(os.tmpdir(), "mal-applications-"));
	try {
		const comparison = new Comparison(options, scratch, progress);
		if (options.plan) {
			console.log(JSON.stringify({ hosts: comparison.hosts, ...options }, null, 2));
			return;
		}
		const report = {
			schema: 1,
			complete: false,
			failure: undefined as string | undefined,
			source: performanceSourceIdentity(repositoryRoot),
			host: {
				platform: process.platform,
				arch: process.arch,
				cpu: os.cpus()[0]?.model,
				loadBefore: os.loadavg()[0],
				loadAfter: undefined as number | undefined,
			},
			tools: {
				node: { path: process.execPath, version: process.version },
				bun: toolIdentity(options.bun),
				cli: toolIdentity(options.cli),
				previous: toolIdentity(options.previous),
				runtimePack: process.env.MALIGATOR_RUNTIME_PACK ?? null,
			},
			options,
			notes: comparison.notes,
			summary: {} as Partial<Record<WorkloadId, ReturnType<typeof summarize>>>,
			results: comparison.results,
		};
		const persist = () => {
			report.host.loadAfter = os.loadavg()[0];
			writeFileAtomically(options.output, `${JSON.stringify(report, null, "\t")}\n`);
		};
		progress.start(
			`${options.workloads.length} workloads · ${comparison.hosts.join(", ")}`,
		);
		const programWorkloads = programs(options);
		for (const id of options.workloads) {
			try {
				const program = programWorkloads[id];
				if (program !== undefined) await comparison.program(id, program);
				else if (isCompile(id)) await comparison.compile(id);
				else if (id === "express-startup") await comparison.expressStartup();
				else await comparison.expressHttp();
				report.summary[id] = summarize(comparison.results[id]!);
				printSummary(id, report.summary[id]);
			} catch (error) {
				report.failure = error instanceof Error ? error.message : String(error);
				progress.failed();
				try {
					persist();
				} catch (publicationError) {
					throw new AggregateError(
						[error, publicationError],
						"benchmark failed and its report could not be written",
					);
				}
				throw error;
			}
			persist();
		}
		report.complete = true;
		persist();
		progress.complete();
		for (const note of comparison.notes) console.log(`note: ${note}`);
		console.log(`\nreport: ${options.output}`);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

if (isMainModule(import.meta.url)) await runApplications(process.argv.slice(2));
