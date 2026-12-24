import { execFile, spawn } from "node:child_process";
import {
	accessSync,
	constants,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import type { TraceDocument } from "../bench/poc/scaling/harness.ts";
import { writeFileAtomically } from "../src/atomic-file.ts";
import { CommandProgress } from "../src/command-progress.ts";
import { startDevelopmentDriver } from "./development-driver.ts";
import {
	PerformanceProcessInterruptedError,
	runBoundedProcess,
} from "./performance-process.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const lanes = [
	"run",
	"config",
	"test",
	"dev",
	"hello",
	"launcher",
	"availability",
] as const;
const onlyLanes = [...lanes, "sequence"] as const;
type Lane = (typeof onlyLanes)[number];
const sequenceRows = [
	"sequence cold",
	"sequence private edit",
	"sequence declaration insertion",
	"sequence capture removal",
	"sequence inlined edit",
	"sequence capture restoration",
	"sequence total",
] as const;
const rows = [
	"run cold",
	"run unchanged",
	"run unchanged with imported config",
	"run one module edited",
	"test app.test.mts unchanged",
	"dev cold to first response",
	"dev edits median (50)",
	"dev edits p95 (50)",
	"init to hello world",
	"npm launcher overhead",
	...sequenceRows,
] as const;
type Row = (typeof rows)[number];

const VERSION = /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/;
const COMMAND_TIMEOUT_MS = 120_000;
const PACK_TIMEOUT_MS = 30 * 60_000;
const DEV_EDITS = 50;
const usage = `Usage: npm run bench:dx -- <native-cli|--source[=checkout]|node_modules/.bin/maligator> [second-cli]
  --pairs <n>          Samples per side (default 5), with alternating pair order
  --only <lane>        ${onlyLanes.join(", ")}
  --a-args <json>      Extra run, test, or dev arguments as a JSON string array
  --b-args <json>      Extra arguments for the second CLI
  --json-out <file>    Report path (default .cache/bench-dx/<run>.json)
  --keep               Keep the temporary fixture projects and caches`;

function parseOptions(args: Array<string>) {
	const inputs: Array<string> = [];
	const extras: [Array<string>, Array<string>] = [[], []];
	let pairs = 5;
	let only: Lane | undefined;
	let output: string | undefined;
	let keep = false;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		const [flag, inline] = arg.split(/=(.*)/s, 2);
		const value = () => {
			const next = inline ?? args[++i];
			if (next === undefined || next === "") throw new Error(`${flag} requires a value`);
			return next;
		};
		switch (flag) {
			case "--source":
				inputs.push(arg);
				break;
			case "--keep":
				keep = true;
				break;
			case "--pairs":
				pairs = Number(value());
				if (!Number.isSafeInteger(pairs) || pairs < 1)
					throw new Error("--pairs requires a positive integer");
				break;
			case "--only": {
				const requested = value();
				only = onlyLanes.find((lane) => lane === requested);
				if (only === undefined)
					throw new Error(`--only requires ${onlyLanes.join(", ")}`);
				break;
			}
			case "--json-out":
				output = path.resolve(value());
				break;
			case "--a-args":
			case "--b-args": {
				const parsed: unknown = JSON.parse(value());
				if (!Array.isArray(parsed))
					throw new Error(`${flag} requires a JSON array of strings`);
				const items: Array<unknown> = parsed;
				const strings = items.filter((item) => typeof item === "string");
				if (strings.length !== items.length)
					throw new Error(`${flag} requires a JSON array of strings`);
				extras[flag === "--a-args" ? 0 : 1] = strings;
				break;
			}
			default:
				if (arg.startsWith("-")) throw new Error(`unknown option ${arg}\n${usage}`);
				inputs.push(arg);
		}
	}
	if (inputs.length < 1 || inputs.length > 2) throw new Error(usage);
	if (inputs.length === 1 && extras[1].length > 0)
		throw new Error("--b-args requires a second CLI");
	return { inputs, extras, pairs, only, output, keep };
}

interface Cli {
	side: "A" | "B";
	input: string;
	executable: string;
	prefix: Array<string>;
	extra: Array<string>;
	launcher?: string;
	checkout?: string;
	pack?: string;
	packError?: string;
}

function resolveCli(
	input: string,
	index: number,
	extra: Array<string>,
	sequence: boolean,
): Cli {
	const side = index === 0 ? "A" : "B";
	if (input === "--source" || input.startsWith("--source=")) {
		const checkout =
			input === "--source"
				? repositoryRoot
				: path.resolve(input.slice("--source=".length));
		const entry = path.join(checkout, sequence ? "src/driver/cli.ts" : "src/index.ts");
		accessSync(entry, constants.R_OK);
		return {
			side,
			input,
			checkout,
			executable: process.execPath,
			prefix: [entry],
			extra,
		};
	}
	const file = path.resolve(input);
	accessSync(file, constants.X_OK);
	if (
		path.basename(path.dirname(file)) === ".bin" &&
		path.basename(file) === "maligator"
	) {
		const resolve = createRequire(realpathSync(file)).resolve;
		const executable = resolve(
			`@maligator/cli-${process.platform}-${process.arch}/bin/maligator`,
		);
		return { side, input: file, executable, prefix: [], extra, launcher: file };
	}
	return { side, input: file, executable: file, prefix: [], extra };
}

const driverPackArgument = (cli: Cli) =>
	cli.extra.some((arg) => arg === "--pack" || arg.startsWith("--pack="));

const cleanEnvironment = Object.fromEntries(
	Object.entries(process.env).filter(
		([name]) =>
			!/^(?:MALIGATOR_|MAL_)/.test(name) &&
			name !== "NODE_PATH" &&
			name !== "NODE_OPTIONS",
	),
);

async function prepareSourcePack(cli: Cli, sequence: boolean): Promise<void> {
	if (cli.checkout === undefined || (sequence && driverPackArgument(cli))) return;
	try {
		const override =
			(sequence ? process.env.MALIGATOR_DRIVER_PACK : undefined) ??
			process.env.MALIGATOR_RUNTIME_PACK;
		if (override !== undefined) {
			cli.pack = realpathSync(override);
			return;
		}
		const target =
			process.platform === "darwin" && process.arch === "arm64"
				? "aarch64-apple-darwin"
				: process.platform === "linux" && process.arch === "arm64"
					? "aarch64-unknown-linux-gnu"
					: process.platform === "linux" && process.arch === "x64"
						? "x86_64-unknown-linux-gnu"
						: undefined;
		if (target === undefined)
			throw new Error(`no source runtime pack for ${process.platform}-${process.arch}`);
		const result = await runBoundedProcess(
			process.execPath,
			["src/runtime-pack/prepare.ts", "--target", target],
			{
				cwd: cli.checkout,
				environment: {
					...cleanEnvironment,
					MALIGATOR_CACHE_DIR: process.env.MALIGATOR_CACHE_DIR,
				},
				timeoutMs: PACK_TIMEOUT_MS,
			},
		);
		if (result.exitCode !== 0)
			throw new Error(result.stderr.trim() || result.stdout.trim());
		cli.pack = realpathSync(result.stdout.trim());
	} catch (error) {
		if (error instanceof PerformanceProcessInterruptedError) throw error;
		cli.packError = `Preparing the source runtime pack failed: ${errorMessage(error)}`;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function writeProjectFile(project: string, relative: string, value: string): void {
	const file = path.join(project, relative);
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, value);
}

function copyDependencies(project: string): void {
	const sourceModules = path.join(repositoryRoot, "node_modules");
	const copied = new Set<string>();
	const copyPackage = (name: string, importer: string, optional = false) => {
		const search =
			createRequire(path.join(importer, "package.json")).resolve.paths(name) ?? [];
		const source = search
			.filter(
				(directory) =>
					directory === sourceModules ||
					directory.startsWith(`${sourceModules}${path.sep}`),
			)
			.map((directory) => path.join(directory, name))
			.filter((directory) => directory.startsWith(`${sourceModules}${path.sep}`))
			.find((directory) => existsSync(path.join(directory, "package.json")));
		if (source === undefined) {
			if (optional) return;
			throw new Error(`Missing fixture package ${name} (from ${importer})`);
		}
		if (copied.has(source)) return;
		copied.add(source);
		const from = realpathSync(source);
		const destination = path.join(project, path.relative(repositoryRoot, source));
		cpSync(from, destination, {
			recursive: true,
			dereference: true,
			filter: (file) => file !== path.join(from, "node_modules"),
		});
		const manifest = JSON.parse(
			readFileSync(path.join(source, "package.json"), "utf8"),
		) as {
			dependencies?: Record<string, string>;
			optionalDependencies?: Record<string, string>;
			peerDependencies?: Record<string, string>;
			peerDependenciesMeta?: Record<string, { optional?: boolean }>;
		};
		for (const dependency of Object.keys(manifest.dependencies ?? {})) {
			if (manifest.optionalDependencies?.[dependency] === undefined)
				copyPackage(dependency, source);
		}
		for (const dependency of Object.keys(manifest.optionalDependencies ?? {}))
			copyPackage(dependency, source, true);
		for (const dependency of Object.keys(manifest.peerDependencies ?? {})) {
			if (!manifest.peerDependenciesMeta?.[dependency]?.optional)
				copyPackage(dependency, source);
		}
	};
	for (const name of ["drizzle-orm", "express", "valibot"])
		copyPackage(name, repositoryRoot);
}

const LIBRARY_MODULES = 30;

/** A leaf only the application imports; an edit keeps its exported names. */
function featureModule(revision: number): string {
	return `export const feature = "feature revision ${revision}";\n`;
}

/** A chain of application modules, so each test reaches a different slice of it. */
function libraryModule(index: number, revision: number): string {
	const previous =
		index === 0 ? "" : `import { value${index - 1} } from "./module-${index - 1}.mts";\n`;
	const base = index === 0 ? "1" : `value${index - 1}() + 1`;
	return `${previous}export function value${index}(): number {
	return ${base};
}
export const label${index} = "module ${index} revision ${revision}";
`;
}

function createFixture(project: string): void {
	mkdirSync(project);
	const write = (file: string, value: string) => writeProjectFile(project, file, value);
	write("package.json", `${JSON.stringify({ type: "module", private: true })}\n`);
	write("local.mts", "export const localRevision = 0;\n");
	write("feature.mts", featureModule(0));
	write(
		"app.mts",
		`import { DatabaseSync } from "node:sqlite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-sqlite";
import express from "express";
import { literal, object, parse } from "valibot";
import { feature } from "./feature.mts";
import { label${LIBRARY_MODULES - 1}, value${LIBRARY_MODULES - 1} } from "./lib/module-${LIBRARY_MODULES - 1}.mts";
import { localRevision } from "./local.mts";

const client = new DatabaseSync(":memory:");
const database = drizzle({ client });
database.run(sql\`create table message (value text not null)\`);
const response = parse(object({ status: literal("ok") }), { status: "ok" });
console.log(typeof express(), response.status, localRevision, feature, value${LIBRARY_MODULES - 1}(), label${LIBRARY_MODULES - 1});
`,
	);
	write("maligator.build.ts", `export default { entry: "app.mts" };\n`);
	write(
		"dev-app.mts",
		`import "./app.mts";
import { createServer } from "node:http";
import { ready } from "maligator:application";
import { localRevision } from "./local.mts";
const server = createServer((_request, response) => { response.end(String(localRevision)); });
server.listen(0, "127.0.0.1", () => {
	console.log("DX_HTTP_PORT " + server.address().port);
	ready();
});
`,
	);
	write(
		"app.test.mts",
		`import { expect, test } from "maligator:test";
import { literal, object, parse } from "valibot";
import { localRevision } from "./local.mts";
test("representative graph " + process.env.DX_TEST_PASS, () => {
	expect(parse(object({ status: literal("ok") }), { status: "ok" })).toEqual({ status: "ok" });
	expect(localRevision).toBe(0);
});\n`,
	);
	for (let index = 0; index < LIBRARY_MODULES; index++) {
		write(`lib/module-${index}.mts`, libraryModule(index, 0));
	}
}

interface Resources {
	cpuMs?: number;
	peakTreeRssBytes?: number;
}

interface Invocation extends Resources {
	durationMs: number;
	launcher: boolean;
	args: Array<string>;
	exitCode: number;
	stdout: string;
	stderr: string;
}

interface Edit {
	revision: number;
	durationMs: number;
}

interface Sample extends Resources {
	side: Cli["side"];
	pair: number;
	row: Row;
	status: "ok" | "unmeasured" | "invalid";
	durationMs?: number;
	message?: string;
	invocations?: Array<Invocation>;
	edits?: Array<Edit>;
	stdout?: string;
	stderr?: string;
}

type SampleResult = Omit<Sample, "side" | "pair" | "row">;
type RecordSample = (row: Row, result: SampleResult) => void;

const traceCounters = [
	"sourceChecks",
	"sourceBytesRead",
	"recordBytesRead",
	"bytesHashed",
	"workerLaunches",
	"linkJobs",
] as const;
interface TraceSample {
	side: Cli["side"];
	row: Row;
	compileMs?: number;
	counters: Partial<Record<(typeof traceCounters)[number], number>>;
}

function readTrace(cli: Cli, row: Row, file: string): TraceSample {
	const trace = JSON.parse(readFileSync(file, "utf8")) as Pick<
		TraceDocument,
		"timings" | "counters"
	>;
	return {
		side: cli.side,
		row,
		compileMs: trace.timings.buildThroughRecordsMs,
		counters: Object.fromEntries(
			traceCounters.flatMap((name) =>
				typeof trace.counters[name] === "number" ? [[name, trace.counters[name]]] : [],
			),
		),
	};
}

function startRssSampler(pid: number | undefined, wrapped = false) {
	let peak: number | undefined;
	let pending = false;
	let generation = 0;
	const sample = () => {
		if (pid === undefined || pending) return;
		pending = true;
		const window = generation;
		execFile("ps", ["-A", "-o", "pid=,ppid=,rss="], (error, stdout) => {
			pending = false;
			if (error !== null || window !== generation) return;
			const children = new Map<number, Array<{ id: number; rss: number }>>();
			let rootRss: number | undefined;
			for (const match of stdout.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)[ \t]*$/gm)) {
				const id = Number(match[1]);
				const parent = Number(match[2]);
				const rss = Number(match[3]) * 1024;
				if (id === pid) rootRss = wrapped ? 0 : rss;
				const siblings = children.get(parent) ?? [];
				siblings.push({ id, rss });
				children.set(parent, siblings);
			}
			if (rootRss === undefined) return;
			let total = rootRss;
			const descendants = [...(children.get(pid) ?? [])];
			while (descendants.length > 0) {
				const child = descendants.pop()!;
				total += child.rss;
				descendants.push(...(children.get(child.id) ?? []));
			}
			if (total > 0) peak = Math.max(peak ?? 0, total);
		});
	};
	sample();
	const timer = setInterval(sample, 100);
	return {
		window() {
			const measured = peak;
			peak = undefined;
			generation++;
			return measured;
		},
		stop() {
			clearInterval(timer);
			generation++;
		},
	};
}

const systemTime = "/usr/bin/time";
const hasTime =
	(process.platform === "darwin" || process.platform === "linux") &&
	existsSync(systemTime);

async function invoke(
	cli: Cli,
	args: Array<string>,
	cwd: string,
	env: NodeJS.ProcessEnv,
	launcher = false,
): Promise<Invocation> {
	const executable = launcher ? cli.launcher! : cli.executable;
	const commandArgs = [...(launcher ? [] : cli.prefix), ...args];
	const timeArgs = process.platform === "darwin" ? ["-lp"] : ["-f", "\nDX_TIME %U %S %M"];
	const started = performance.now();
	const child = spawn(
		hasTime ? systemTime : executable,
		hasTime ? [...timeArgs, executable, ...commandArgs] : commandArgs,
		{ cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
	);
	const sampler = startRssSampler(child.pid, hasTime);
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
		stderr += chunk;
	});
	const kill = () => {
		if (child.pid === undefined) return;
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ESRCH" && !(code === "EPERM" && process.platform === "darwin"))
				throw error;
		}
	};
	let interrupted = false;
	const interrupt = () => {
		interrupted = true;
		kill();
	};
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		kill();
	}, COMMAND_TIMEOUT_MS);
	let sampledPeak: number | undefined;
	const exitCode = await new Promise<number>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", (code) => resolve(code ?? 1));
	}).finally(() => {
		clearTimeout(timeout);
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", interrupt);
		sampledPeak = sampler.window();
		sampler.stop();
	});
	const durationMs = performance.now() - started;
	if (interrupted) throw new Error("DX benchmark interrupted");
	if (timedOut) stderr += `\nTimed out after ${COMMAND_TIMEOUT_MS} ms`;
	const timing = stderr.match(
		process.platform === "darwin"
			? /(?:^|\n)real [\d.]+\nuser ([\d.]+)\nsys ([\d.]+)(?:\n\s*(\d+)\s+maximum resident set size)?[\s\S]*$/
			: /(?:^|\n)DX_TIME ([\d.]+) ([\d.]+) (\d+)\s*$/,
	);
	const cpuMs =
		timing === null ? undefined : (Number(timing[1]) + Number(timing[2])) * 1000;
	const singlePeak =
		timing?.[3] === undefined
			? undefined
			: Number(timing[3]) * (process.platform === "darwin" ? 1 : 1024);
	// wait(2) reports the largest process, which fills gaps when ps misses short commands.
	const peakTreeRssBytes = Math.max(sampledPeak ?? 0, singlePeak ?? 0) || undefined;
	if (timing?.index !== undefined) stderr = stderr.slice(0, timing.index);
	return {
		args,
		launcher,
		exitCode,
		stdout,
		stderr,
		durationMs,
		cpuMs,
		peakTreeRssBytes,
	};
}

function diagnostic(invocation: Invocation): string {
	const output = [invocation.stderr.trim(), invocation.stdout.trim()]
		.filter(Boolean)
		.join("\n");
	return `${invocation.args.join(" ")} exited ${invocation.exitCode}${output ? `: ${output.slice(-8000)}` : ""}`;
}

function recordInvocation(
	record: RecordSample,
	row: Row,
	invocations: Array<Invocation>,
	expected: string | RegExp,
	overhead = false,
): boolean {
	const failed = invocations.find((invocation) => invocation.exitCode !== 0);
	if (failed !== undefined) {
		const message = diagnostic(failed);
		if (
			row === "test app.test.mts unchanged" &&
			/✗ .*representative graph/.test(failed.stdout + failed.stderr)
		) {
			record(row, { status: "invalid", message, invocations });
			throw new Error(message);
		}
		record(row, { status: "unmeasured", message, invocations });
		return false;
	}
	const last = overhead
		? invocations.find((item) => item.launcher)!
		: invocations.at(-1)!;
	const direct = overhead ? invocations.find((item) => !item.launcher)! : undefined;
	if (
		(typeof expected === "string"
			? last.stdout.trim() !== expected
			: !expected.test(last.stdout.trim()) && !expected.test(last.stderr.trim())) ||
		(overhead &&
			(!VERSION.test(last.stdout.trim()) || direct!.stdout.trim() !== last.stdout.trim()))
	) {
		const message = `${row} returned unexpected output: ${last.stdout.trim()}\n${last.stderr.trim()}`;
		record(row, { status: "invalid", message, invocations });
		throw new Error(message);
	}
	const wallMs = invocations.reduce((sum, invocation) => sum + invocation.durationMs, 0);
	const cpuMs = invocations.every((invocation) => invocation.cpuMs !== undefined)
		? invocations.reduce((sum, invocation) => sum + invocation.cpuMs!, 0)
		: undefined;
	const peakTreeRssBytes =
		Math.max(...invocations.map((invocation) => invocation.peakTreeRssBytes ?? 0)) ||
		undefined;
	record(row, {
		status: "ok",
		durationMs: direct === undefined ? wallMs : last.durationMs - direct.durationMs,
		cpuMs:
			direct === undefined || cpuMs === undefined ? cpuMs : last.cpuMs! - direct.cpuMs!,
		peakTreeRssBytes,
		invocations,
	});
	return true;
}

function percentile(values: ReadonlyArray<number>, fraction: number): number {
	const sorted = values.toSorted((a, b) => a - b);
	if (fraction !== 0.5) return sorted[Math.ceil(sorted.length * fraction) - 1]!;
	return (
		(sorted[Math.floor((sorted.length - 1) / 2)]! +
			sorted[Math.floor(sorted.length / 2)]!) /
		2
	);
}

async function measureDev(
	cli: Cli,
	project: string,
	env: NodeJS.ProcessEnv,
	record: RecordSample,
) {
	const started = performance.now();
	const driver = startDevelopmentDriver(
		cli.executable,
		[...cli.prefix, "dev", "dev-app.mts", ...cli.extra],
		{ cwd: project, env },
	);
	const sampler = startRssSampler(driver.pid);
	let interrupted = false;
	const interrupt = () => {
		interrupted = true;
		void driver.stop().catch(() => {});
	};
	process.once("SIGINT", interrupt);
	process.once("SIGTERM", interrupt);
	const edits: Array<Edit> = [];
	let revision = 0;
	try {
		const durationMs = await driver.waitForRevision(0, started);
		record("dev cold to first response", {
			status: "ok",
			durationMs,
			peakTreeRssBytes: sampler.window(),
			stdout: driver.stdout,
			stderr: driver.stderr,
		});
		for (revision = 1; revision <= DEV_EDITS; revision++) {
			const writtenAt = performance.now();
			writeProjectFile(
				project,
				"local.mts",
				`export const localRevision = ${revision};\n`,
			);
			const durationMs = await driver.waitForRevision(revision, writtenAt);
			edits.push({ revision, durationMs });
		}
		const timings = edits.map((edit) => edit.durationMs);
		const peakTreeRssBytes = sampler.window();
		const result = {
			status: "ok",
			edits,
			peakTreeRssBytes,
			stdout: driver.stdout,
			stderr: driver.stderr,
		} as const;
		record("dev edits median (50)", { ...result, durationMs: percentile(timings, 0.5) });
		record("dev edits p95 (50)", { ...result, durationMs: percentile(timings, 0.95) });
	} catch (error) {
		if (interrupted) throw new Error("DX benchmark interrupted", { cause: error });
		const message = errorMessage(error);
		if (revision > 0 || /DX_HTTP_PORT \d+/.test(driver.stdout)) {
			record(revision === 0 ? "dev cold to first response" : "dev edits median (50)", {
				status: "invalid",
				message,
				edits,
				stdout: driver.stdout,
				stderr: driver.stderr,
			});
			throw error;
		}
		for (const row of [
			"dev cold to first response",
			"dev edits median (50)",
			"dev edits p95 (50)",
		] as const)
			record(row, {
				status: "unmeasured",
				message,
				stdout: driver.stdout,
				stderr: driver.stderr,
			});
	} finally {
		sampler.stop();
		await driver.stop().finally(() => {
			process.off("SIGINT", interrupt);
			process.off("SIGTERM", interrupt);
		});
	}
}

const laneRows: Record<Lane, ReadonlyArray<Row>> = {
	run: ["run cold", "run unchanged", "run one module edited"],
	config: ["run unchanged with imported config"],
	test: ["test app.test.mts unchanged"],
	dev: ["dev cold to first response", "dev edits median (50)", "dev edits p95 (50)"],
	hello: ["init to hello world"],
	launcher: ["npm launcher overhead"],
	availability: [],
	sequence: sequenceRows,
};

const appOutput = (revision: number) =>
	`function ok 0 feature revision ${revision} 30 module 29 revision 0`;
const testOutput = (pass: "prime" | "measure") =>
	new RegExp(`✓ .*representative graph ${pass}\\s+[\\s\\S]*\\b1 passed, 0 failed\\b`);

async function measureLane(
	lane: Exclude<Lane, "availability" | "sequence">,
	cli: Cli,
	directory: string,
	fixture: string,
	pair: number,
	record: RecordSample,
) {
	if (cli.packError !== undefined && lane !== "launcher") {
		for (const row of laneRows[lane])
			record(row, { status: "unmeasured", message: cli.packError });
		return;
	}
	const project = path.join(directory, "project");
	if (lane === "hello" || lane === "launcher") mkdirSync(project, { recursive: true });
	else cpSync(fixture, project, { recursive: true });
	const env = {
		...cleanEnvironment,
		MALIGATOR_CACHE_DIR: path.join(directory, "cache"),
		...(cli.pack === undefined ? {} : { MALIGATOR_RUNTIME_PACK: cli.pack }),
		DX_CONFIG_ENTRY: "config-app.mts",
	};
	const command = (args: Array<string>) => invoke(cli, args, project, env);
	const run = () => command(["run", ...cli.extra]);

	switch (lane) {
		case "run": {
			const cold = await run();
			if (!recordInvocation(record, "run cold", [cold], appOutput(0))) {
				for (const row of ["run unchanged", "run one module edited"] as const)
					record(row, {
						status: "unmeasured",
						message: `Cold run failed: ${diagnostic(cold)}`,
					});
				break;
			}
			recordInvocation(record, "run unchanged", [await run()], appOutput(0));
			writeProjectFile(project, "feature.mts", featureModule(1));
			recordInvocation(record, "run one module edited", [await run()], appOutput(1));
			break;
		}
		case "config":
		case "test": {
			const config = lane === "config";
			if (config) {
				writeProjectFile(
					project,
					"config-entry.mts",
					'export const entryVariable = "DX_CONFIG_ENTRY";\n',
				);
				writeProjectFile(
					project,
					"config-app.mts",
					'import "./app.mts";\nconsole.log("DX_CONFIG_OUTPUT");\n',
				);
				writeProjectFile(
					project,
					"maligator.build.ts",
					`import { entryVariable } from "./config-entry.mts";
export default { entry: process.env[entryVariable] ?? "missing.mts" };
`,
				);
			}
			const probe = (pass: "prime" | "measure") =>
				config
					? run()
					: invoke(cli, ["test", "app.test.mts", ...cli.extra], project, {
							...env,
							DX_TEST_PASS: pass,
						});
			const row = config
				? "run unchanged with imported config"
				: "test app.test.mts unchanged";
			const expected = (pass: "prime" | "measure") =>
				config ? `${appOutput(0)}\nDX_CONFIG_OUTPUT` : testOutput(pass);
			// A verified run primes the cache. Only the unchanged invocation contributes to the row.
			const warmed = await probe("prime");
			if (
				recordInvocation(
					(name, sample) => {
						if (sample.status !== "ok") record(name, sample);
					},
					row,
					[warmed],
					expected("prime"),
				)
			) {
				recordInvocation(record, row, [await probe("measure")], expected("measure"));
			}
			break;
		}
		case "dev":
			await measureDev(cli, project, env, record);
			break;
		case "hello": {
			const initialized = await command(["init"]);
			const invocations =
				initialized.exitCode === 0 ? [initialized, await run()] : [initialized];
			recordInvocation(record, "init to hello world", invocations, "Hello, Maligator");
			break;
		}
		case "launcher": {
			if (cli.launcher === undefined) {
				record("npm launcher overhead", {
					status: "unmeasured",
					message:
						"Pass an installed node_modules/.bin/maligator to measure its launcher.",
				});
				break;
			}
			const invocations: Array<Invocation> = [];
			const callOrder = pair % 2 === 0 ? [true, false] : [false, true];
			for (const launcher of callOrder) {
				const invocation = await invoke(cli, ["--version"], project, env, launcher);
				invocations.push(invocation);
				if (invocation.exitCode !== 0) break;
			}
			recordInvocation(record, "npm launcher overhead", invocations, VERSION, true);
			break;
		}
	}
}

async function measureSequence(
	clis: Array<Cli>,
	pairs: number,
	root: string,
	progress: CommandProgress,
	record: (cli: Cli, pair: number, row: Row, sample: SampleResult) => void,
	traces: Array<TraceSample>,
) {
	const { fixture, growthExpression, captureSource, checkProduct } =
		await import("../bench/poc/large-edits/fixture.ts");
	const { matchesOracle } = await import("../bench/poc/scaling/harness.ts");
	for (let pair = 1; pair <= pairs + 1; pair++) {
		const replay = pair > pairs;
		progress.detail(
			replay
				? "six-build sequence · trace replay"
				: `six-build sequence · pair ${pair}/${pairs}`,
		);
		const directory = path.join(root, "sequence", replay ? "trace" : String(pair));
		const program = fixture(directory);
		const edit = growthExpression(5);
		const versions = [
			[program.moduleSource(), captureSource()],
			[program.moduleSource(edit), captureSource()],
			[program.moduleSource(edit, true), captureSource()],
			[program.moduleSource(edit, true), captureSource(true)],
			[program.moduleSource(edit, true, 4), captureSource(true)],
			[program.moduleSource(edit, true, 4), captureSource()],
		] as const;
		const order = pair % 2 === 0 ? clis.toReversed() : clis;
		const failures = new Map<Cli["side"], string>();
		const builds = new Map(clis.map(({ side }) => [side, [] as Array<Invocation>]));
		for (const [index, [module, capture]] of versions.entries()) {
			const row = sequenceRows[index]!;
			if (module !== versions[index - 1]?.[0]) writeFileSync(program.module, module);
			if (capture !== versions[index - 1]?.[1]) writeFileSync(program.pair, capture);
			let expected: ReturnType<typeof checkProduct>["expected"] | undefined;
			for (const cli of order) {
				const failure = cli.packError ?? failures.get(cli.side);
				if (failure !== undefined) {
					if (!replay) record(cli, pair, row, { status: "unmeasured", message: failure });
					continue;
				}
				const side = path.join(directory, cli.side);
				mkdirSync(side, { recursive: true });
				const output = path.join(side, "app");
				const traceFile = path.join(side, `trace-${index}.json`);
				const pack = driverPackArgument(cli)
					? undefined
					: (cli.pack ??
						process.env.MALIGATOR_DRIVER_PACK ??
						process.env.MALIGATOR_RUNTIME_PACK);
				const invocation = await invoke(
					cli,
					[
						"build",
						program.entry,
						"-o",
						output,
						"--store",
						path.join(side, "store"),
						...(pack === undefined ? [] : ["--pack", path.resolve(pack)]),
						...cli.extra,
						...(replay ? ["--trace", traceFile, "--trace-brief"] : []),
					],
					path.dirname(program.entry),
					{
						...cleanEnvironment,
						MALIGATOR_CACHE_DIR: path.join(side, "cache"),
					},
				);
				if (invocation.exitCode !== 0) {
					const message = diagnostic(invocation);
					failures.set(cli.side, message);
					if (replay) console.log(`\n${cli.side} · ${row} trace: ${message}`);
					else
						record(cli, pair, row, {
							status: "unmeasured",
							message,
							invocations: [invocation],
						});
					continue;
				}
				let parity: ReturnType<typeof matchesOracle>;
				if (expected === undefined) {
					const checked = checkProduct(program.entry, output, replay);
					expected = checked.expected;
					parity = checked;
				} else {
					parity = matchesOracle(output, expected);
				}
				if (!parity.ok) {
					const message = `${row} disagreed with the Node oracle: ${JSON.stringify(parity.mismatches)}`;
					if (!replay)
						record(cli, pair, row, {
							status: "invalid",
							message,
							invocations: [invocation],
						});
					throw new Error(message);
				}
				if (replay) {
					traces.push(readTrace(cli, row, traceFile));
				} else {
					builds.get(cli.side)!.push(invocation);
					record(cli, pair, row, {
						status: "ok",
						invocations: [invocation],
						durationMs: invocation.durationMs,
						cpuMs: invocation.cpuMs,
						peakTreeRssBytes: invocation.peakTreeRssBytes,
					});
				}
			}
		}
		if (replay) break;
		for (const cli of clis) {
			const failure = cli.packError ?? failures.get(cli.side);
			if (failure !== undefined) {
				record(cli, pair, "sequence total", { status: "unmeasured", message: failure });
			} else {
				const invocations = builds.get(cli.side)!;
				record(cli, pair, "sequence total", {
					status: "ok",
					durationMs: invocations.reduce((sum, item) => sum + item.durationMs, 0),
					cpuMs: invocations.every((item) => item.cpuMs !== undefined)
						? invocations.reduce((sum, item) => sum + item.cpuMs!, 0)
						: undefined,
					peakTreeRssBytes:
						Math.max(...invocations.map((item) => item.peakTreeRssBytes ?? 0)) ||
						undefined,
				});
			}
		}
	}
}

function reportTraces(clis: Array<Cli>, traces: Array<TraceSample>) {
	if (traces.length === 0) return;
	console.log(
		"\n| Trace replay | Side | Compile ms | Files checked | Source bytes read | Record bytes read | Bytes hashed | Worker starts | Links |",
	);
	console.log("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
	for (const { side, row, compileMs, counters } of traces)
		console.log(
			`| ${row} | ${side} | ${display(compileMs)} | ${traceCounters.map((counter) => display(counters[counter], 0)).join(" | ")} |`,
		);
	if (clis.length !== 2 || Boolean(clis[0]?.checkout) !== Boolean(clis[1]?.checkout))
		return;
	for (const a of traces.filter((trace) => trace.side === "A")) {
		const b = traces.find((trace) => trace.side === "B" && trace.row === a.row);
		if (a.compileMs !== undefined && a.compileMs > 0 && b?.compileMs !== undefined) {
			const loss = (b.compileMs / a.compileMs - 1) * 100;
			if (loss > 5)
				console.log(
					`\n${a.row}: B compile time rose ${loss.toFixed(1)}% in the trace replay.`,
				);
		}
	}
}

async function measureAvailability(cli: Cli, cwd: string) {
	const pending: Array<Array<string>> = [[]];
	const invocations: Array<Invocation> = [];
	let helpMarkers = 0;
	const seen = new Set<string>();
	const env = {
		...cleanEnvironment,
		MALIGATOR_CACHE_DIR: path.join(cwd, "help-cache", cli.side),
	};
	for (const command of pending) {
		const invocation = await invoke(cli, [...command, "--help"], cwd, env);
		invocations.push(invocation);
		if (invocation.exitCode !== 0)
			return { message: diagnostic(invocation), invocations };
		const text = `${invocation.stdout}\n${invocation.stderr}`;
		if (!/^Usage: /m.test(text))
			return {
				message: `Expected CLI help for ${command.join(" ") || "maligator"}`,
				invocations,
			};
		if (seen.has(text)) continue;
		seen.add(text);
		helpMarkers += [...text.matchAll(/not available/gi)].length;
		const section = text
			.split(/\r?\n\r?\n/)
			.find((block) => /^Commands:\r?\n/.test(block));
		const prefix = command.length === 0 ? "" : `${command.join(" ")} `;
		for (const match of section?.matchAll(/^ {2}([a-z][^\r\n]*)/gm) ?? []) {
			const usage = match[1]!;
			const name = (usage.startsWith(prefix) ? usage.slice(prefix.length) : usage).match(
				/^[a-z][a-z-]*\b/,
			)?.[0];
			if (name !== undefined) pending.push([...command, name]);
		}
	}
	return { helpMarkers, invocations };
}

function countUnavailableConstructors(): number {
	return ["src", "scripts"].reduce((count, directory) => {
		const root = path.join(repositoryRoot, directory);
		for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
			if (!entry.isFile() || !/\.[cm]?[jt]s$/.test(entry.name)) continue;
			const source = readFileSync(path.join(entry.parentPath, entry.name), "utf8");
			count += [...source.matchAll(/\bnew\s+CompilerUnavailableError\b/g)].length;
		}
		return count;
	}, 0);
}

const display = (value: number | undefined, digits = 1) =>
	value === undefined ? "—" : value.toFixed(digits);

type Availability = Partial<
	Record<Cli["side"], Awaited<ReturnType<typeof measureAvailability>>>
>;

function reportRows(
	clis: Array<Cli>,
	samples: Array<Sample>,
	pairs: number,
	availability: Availability,
	unavailableConstructors: number | undefined,
) {
	const columns = clis.map(({ side }) => `${side} wall ms / CPU ms / peak RSS MiB`);
	console.log(
		`\n| Score | ${columns.join(" | ")} |${clis.length === 2 ? " B/A paired median [min, max] |" : ""}`,
	);
	console.log(
		`| --- | ${columns.map(() => "---:").join(" | ")} |${clis.length === 2 ? " ---: |" : ""}`,
	);
	for (const row of rows) {
		const selected = samples.filter((sample) => sample.row === row);
		if (selected.length === 0) continue;
		const buckets = clis.map(({ side }) =>
			selected.filter((sample) => sample.side === side && sample.status === "ok"),
		);
		const cells = buckets.map((bucket) => {
			if (bucket.length === 0) return "—";
			const metric = (key: "durationMs" | "cpuMs" | "peakTreeRssBytes", scale = 1) => {
				const values = bucket.flatMap((sample) =>
					sample[key] === undefined ? [] : [sample[key] / scale],
				);
				return values.length > 0 ? display(percentile(values, 0.5)) : "—";
			};
			const coverage = bucket.length === pairs ? "" : ` (${bucket.length}/${pairs})`;
			return `${metric("durationMs")} / ${metric("cpuMs")} / ${metric("peakTreeRssBytes", 1024 ** 2)}${coverage}`;
		});
		if (clis.length === 2) {
			const ratios = buckets[0]!.flatMap(({ pair, durationMs: a }) => {
				const b = buckets[1]!.find((sample) => sample.pair === pair)?.durationMs;
				return a !== undefined && a > 0 && b !== undefined && b > 0 ? [b / a] : [];
			});
			cells.push(
				ratios.length === 0
					? "—"
					: `${display(percentile(ratios, 0.5), 2)}x [${display(Math.min(...ratios), 2)}, ${display(Math.max(...ratios), 2)}], n=${ratios.length}`,
			);
		}
		console.log(`| ${row} | ${cells.join(" | ")} |`);
	}
	if (unavailableConstructors !== undefined) {
		const markers = clis.map(({ side }) => availability[side]?.helpMarkers ?? "—");
		const ratioColumn = clis.length === 2 ? " — |" : "";
		const constructors =
			clis.length === 2 ? `${unavailableConstructors} | —` : unavailableConstructors;
		console.log(
			`| CompilerUnavailableError constructor sites (checkout) | ${constructors} |${ratioColumn}`,
		);
		console.log(
			`| Unavailability markers in CLI help | ${markers.join(" | ")} |${ratioColumn}`,
		);
	}
	for (const cli of clis) {
		const help = availability[cli.side];
		if (help?.message !== undefined) console.log(`\n${cli.side} · help: ${help.message}`);
		const messages = new Map<Row, Set<string>>();
		for (const sample of samples) {
			if (sample.side !== cli.side || sample.message === undefined) continue;
			const diagnostics = messages.get(sample.row) ?? new Set<string>();
			diagnostics.add(sample.message);
			messages.set(sample.row, diagnostics);
		}
		for (const [row, diagnostics] of messages)
			console.log(
				`\n${cli.side} · ${row}: ${[...diagnostics][0]}${diagnostics.size > 1 ? ` (${diagnostics.size} distinct messages in JSON)` : ""}`,
			);
	}
}

async function main(args: Array<string>): Promise<void> {
	if (args.length === 1 && args[0] === "--help") {
		console.log(usage);
		return;
	}
	const options = parseOptions(args);
	const clis = options.inputs.map((input, index) =>
		resolveCli(input, index, options.extras[index]!, options.only === "sequence"),
	);
	const temp = realpathSync(os.tmpdir());
	const root = mkdtempSync(
		path.join(
			temp === repositoryRoot || temp.startsWith(`${repositoryRoot}${path.sep}`)
				? "/tmp"
				: temp,
			"maligator-dx-",
		),
	);
	const output =
		options.output ??
		path.join(repositoryRoot, ".cache", "bench-dx", `${path.basename(root)}.json`);
	const samples: Array<Sample> = [];
	const availability: Availability = {};
	const traces: Array<TraceSample> = [];
	let unavailableConstructors: number | undefined;
	let complete = false;
	let failure: string | undefined;
	const progress = new CommandProgress("bench-dx");
	const selected = options.only === undefined ? lanes : [options.only];
	const fixture = path.join(root, "fixture");
	const persist = () => {
		writeFileAtomically(
			output,
			`${JSON.stringify(
				{
					schemaVersion: 3,
					complete,
					failure,
					host: {
						platform: process.platform,
						arch: process.arch,
						node: process.version,
						cpu: os.cpus()[0]?.model,
					},
					clis,
					pairs: options.pairs,
					selected,
					unavailableConstructors,
					availability,
					samples,
					traces,
				},
				null,
				2,
			)}\n`,
		);
	};

	try {
		const unit = clis.length === 2 ? "pair" : "sample";
		progress.start(
			`measure ${options.pairs} ${unit}${options.pairs === 1 ? "" : "s"} per workflow`,
		);
		for (const { side, input } of clis) console.log(`${side} · ${input}`);
		if (selected.includes("availability")) {
			unavailableConstructors = countUnavailableConstructors();
			for (const cli of clis)
				availability[cli.side] = await measureAvailability(cli, root);
		}
		const measured = selected.filter((lane) => lane !== "availability");
		if (measured.some((lane) => lane !== "launcher")) {
			for (const cli of clis) {
				if (cli.checkout !== undefined)
					progress.detail("prepare source runtime pack outside timed samples");
				await prepareSourcePack(cli, options.only === "sequence");
			}
		}
		if (
			measured.some(
				(lane) => lane !== "hello" && lane !== "launcher" && lane !== "sequence",
			)
		) {
			createFixture(fixture);
			for (const { side } of clis) copyDependencies(path.join(root, side));
		}

		for (const lane of measured) {
			if (lane === "sequence") {
				await measureSequence(
					clis,
					options.pairs,
					root,
					progress,
					(cli, pair, row, sample) => {
						samples.push({ side: cli.side, pair, row, ...sample });
						persist();
					},
					traces,
				);
				continue;
			}
			for (let pair = 1; pair <= options.pairs; pair++) {
				const order = pair % 2 === 0 ? clis.toReversed() : clis;
				for (const cli of order) {
					progress.detail(`${lane} · pair ${pair}/${options.pairs} · ${cli.side}`);
					const sideRoot =
						lane === "hello" || lane === "launcher"
							? path.join(root, "standalone", cli.side)
							: path.join(root, cli.side);
					const directory = path.join(sideRoot, lane, String(pair));
					mkdirSync(directory, { recursive: true });
					await measureLane(lane, cli, directory, fixture, pair, (row, result) => {
						samples.push({ side: cli.side, pair, row, ...result });
						persist();
					});
					if (!options.keep) rmSync(directory, { recursive: true });
				}
			}
		}
		complete = true;
		reportRows(clis, samples, options.pairs, availability, unavailableConstructors);
		reportTraces(clis, traces);
		progress.complete();
	} catch (error) {
		failure = errorMessage(error);
		throw error;
	} finally {
		try {
			persist();
			console.log(`\nDX report: ${output}`);
		} finally {
			if (options.keep) console.log(`Fixture retained at ${root}`);
			else rmSync(root, { recursive: true, force: true });
		}
	}
}

await main(process.argv.slice(2));
