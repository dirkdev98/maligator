import { execFile, spawn, spawnSync } from "node:child_process";
import type { ChildProcess, SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	appendFileSync,
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import * as path from "node:path";
import type { ApplicationResources } from "../src/application-images.ts";
import { buildDerivationFromConfig, loadBuildConfig } from "../src/build-config.ts";
import type { MaligatorBuildConfig } from "../src/build-config.ts";
import { sanitizerTestEnvironment } from "../src/build-flags.ts";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import { CommandProgress } from "../src/command-progress.ts";
import type { FfiCheckReport } from "../src/ffi/check.ts";
import {
	nativeToolchainOptions,
	resolveNativeBuildContext,
} from "../src/native-build-context.ts";
import { prepareProductCliBuild } from "../src/product-builder.ts";
import { ensureNativeArtifacts } from "../src/runtime-build.ts";
import { requireToolchain, resolvePathExecutable } from "../src/toolchain.ts";
import { runtimeCompilerSymbols } from "../tests/helpers/native-symbols.ts";
import { requireHeapLimit } from "./heap-limit.ts";
import { isolatedToolsDirectory } from "./isolated-tools.ts";
import { checkLargeInputs } from "./selfhost-large-inputs.ts";

requireHeapLimit(8192);
const repositoryRoot = path.resolve(import.meta.dirname, "..");
const arguments_ = process.argv.slice(2);
let providedCli: string | undefined;
let supervisorOnly = false;
let ffiWatchOnly = false;
let ffiLargeOnly = false;
let largeInputsOnly = false;
for (let index = 0; index < arguments_.length; index++) {
	const argument = arguments_[index];
	if (argument === "--cli" && providedCli === undefined) {
		const value = arguments_[++index];
		if (value === undefined || value.startsWith("--"))
			throw new Error("--cli requires a path");
		providedCli = path.resolve(value);
	} else if (argument === "--supervisor-only" && !supervisorOnly) supervisorOnly = true;
	else if (argument === "--ffi-watch-only" && !ffiWatchOnly) ffiWatchOnly = true;
	else if (argument === "--ffi-large-only" && !ffiLargeOnly) ffiLargeOnly = true;
	else if (argument === "--large-inputs-only" && !largeInputsOnly) largeInputsOnly = true;
	else
		throw new Error(
			"usage: node scripts/selfhost-cli-check.ts [--cli PATH] [--supervisor-only | --ffi-watch-only | --ffi-large-only | --large-inputs-only]",
		);
}
if (supervisorOnly && providedCli === undefined)
	throw new Error("--supervisor-only requires --cli");
if (ffiWatchOnly && (providedCli === undefined || supervisorOnly))
	throw new Error(
		"--ffi-watch-only requires --cli and cannot combine with --supervisor-only",
	);
if (ffiLargeOnly && (providedCli === undefined || supervisorOnly || ffiWatchOnly))
	throw new Error(
		"--ffi-large-only requires --cli and cannot combine with another selection",
	);
if (
	largeInputsOnly &&
	(providedCli === undefined || supervisorOnly || ffiWatchOnly || ffiLargeOnly)
)
	throw new Error(
		"--large-inputs-only requires --cli and cannot combine with another selection",
	);
const root = path.join(
	maligatorCacheDirectory(),
	"work",
	"selfhost-cli",
	String(process.pid),
);
const project = path.join(root, "isolated-project");
const distribution = path.join(root, "distribution");
const noTools = path.join(root, "no-tools");
const reports = path.join(repositoryRoot, ".cache", "selfhost-cli", String(process.pid));
const projectNodeModules = path.join(project, "node_modules");
const configPath = path.join(project, "maligator.build.ts");
const developmentConfigPath = path.join(project, "maligator.development.build.ts");
const expressFixturePath = "tests/fixtures/express-5";
const expressConfigPath = `${expressFixturePath}/assets-app.build.mts`;
const expressTestPath = `${expressFixturePath}/assets-app.test.mjs`;
const fixture = "entry.mts";
const originalPath = process.env.PATH ?? "";
const progress = new CommandProgress("selfhost-cli");
progress.start(
	providedCli === undefined
		? "build and exercise the isolated product CLI"
		: "exercise the supplied isolated product CLI",
);

if (spawnSync(process.execPath, ["--version"]).status !== 0) {
	throw new Error("the Node-hosted bootstrap is unavailable");
}
rmSync(root, { recursive: true, force: true });
mkdirSync(project, { recursive: true });
mkdirSync(distribution, { recursive: true });
mkdirSync(noTools, { recursive: true });
mkdirSync(reports, { recursive: true });
console.log(`step acceptance reports ${reports}`);
cpSync(
	path.join(repositoryRoot, expressFixturePath),
	path.join(project, expressFixturePath),
	{ recursive: true },
);
symlinkSync(
	path.join(repositoryRoot, "node_modules"),
	projectNodeModules,
	process.platform === "win32" ? "junction" : "dir",
);

const toolLinks: Array<[string, string]> = [];
const selected = requireToolchain({ rootDir: repositoryRoot }).tools;
const requestedTools: Array<[string, string, boolean]> = [
	["cc", selected.cc.path, true],
	["c++", selected.cxx!.path, true],
	["ar", selected.ar.path, true],
	["ld", "ld", true],
	["rustup", selected.rustup.path, true],
	["cargo", selected.cargo.path, true],
	["rustc", selected.rustc.path, true],
	["strip", "strip", false],
	["make", "make", false],
	["ninja", "ninja", false],
	["ranlib", "ranlib", false],
];
for (const [name, executable, required] of requestedTools) {
	try {
		toolLinks.push([
			name,
			executable.includes(path.sep)
				? executable
				: resolvePathExecutable(executable, originalPath),
		]);
	} catch (error) {
		if (required) throw error;
	}
}
const tools = isolatedToolsDirectory(toolLinks);

const isolatedEnv = {
	...process.env,
	PATH: tools,
	CC: path.join(tools, "cc"),
	CXX: path.join(tools, "c++"),
};
const toolchainFreeEnv = {
	PATH: noTools,
	CC: path.join(noTools, "unavailable-cc"),
	CXX: path.join(noTools, "unavailable-cxx"),
};
const missingNode = spawnSync("node", ["--version"], { env: isolatedEnv });
if (
	missingNode.error === undefined ||
	(missingNode.error as NodeJS.ErrnoException).code !== "ENOENT"
) {
	throw new Error(`node unexpectedly resolves on isolated PATH: ${tools}`);
}
console.log(`ok   node does not resolve on isolated PATH (${tools})`);

const cli =
	providedCli ??
	prepareProductCliBuild(repositoryRoot).build({
		outDir: root,
		onProgress: (message) => console.log(`step ${message}`),
	});
console.log(
	`step selected CLI ${cli} (sha256 ${createHash("sha256").update(readFileSync(cli)).digest("hex")})`,
);
const distributedCli = path.join(distribution, "maligator");
copyFileSync(cli, distributedCli);
chmodSync(distributedCli, 0o755);
console.log(`ok   copied selected product CLI (${distributedCli})`);
// The CLI compiles applications ahead of time and never evaluates source at run time,
// so its own link must not carry the runtime compiler that eval-enabled programs do.
const cliRuntimeCompiler = await runtimeCompilerSymbols(distributedCli);
if (cliRuntimeCompiler.length > 0)
	throw new Error(
		`the product CLI links the runtime compiler component (${cliRuntimeCompiler.join(", ")})`,
	);
console.log("ok   product CLI links no runtime compiler component");
writeFileSync(
	path.join(reports, "identity.json"),
	`${JSON.stringify({ sourceCli: cli, bytes: statSync(distributedCli).size, sha256: createHash("sha256").update(readFileSync(distributedCli)).digest("hex"), providedCli: providedCli ?? null, supervisorOnly, platform: process.platform, arch: process.arch, node: process.version }, null, 2)}\n`,
);

let invocation = 0;
const PREPARATION_TAIL_CHARS = 16_384;
type CommandResult = Pick<
	SpawnSyncReturns<string>,
	"stdout" | "stderr" | "status" | "signal" | "error"
> & { pid?: number };

function saveInvocation(
	args: Array<string>,
	timeoutMs: number,
	startedAt: number,
	result: CommandResult,
): void {
	writeFileSync(
		path.join(reports, `command-${++invocation}.json`),
		`${JSON.stringify({ args, cli, pid: result.pid, durationMs: performance.now() - startedAt, timeoutMs, status: result.status, signal: result.signal, error: result.error?.message, stdout: result.stdout, stderr: result.stderr }, null, 2)}\n`,
	);
}

function invokeCaptured(
	args: Array<string>,
	envOverrides: NodeJS.ProcessEnv = {},
	timeoutMs = supervisorOnly ? 30_000 : 180_000,
) {
	const startedAt = performance.now();
	const result = spawnSync(distributedCli, args, {
		cwd: project,
		env: { ...isolatedEnv, ...envOverrides },
		encoding: "utf-8",
		timeout: timeoutMs,
		killSignal: "SIGKILL",
		stdio: ["ignore", "pipe", "pipe"],
	});
	saveInvocation(args, timeoutMs, startedAt, result);
	if (result.error)
		throw new Error(
			`maligator ${args.join(" ")} failed: ${result.error.message}\n${result.stdout}\n${result.stderr}`,
			{ cause: result.error },
		);
	return result;
}

/**
 * Runs a command for native state that later bounded commands reuse, streaming its
 * output into the log. Like the product CLI build, only the job timeout bounds it: a
 * cold native build has no fixed duration.
 */
async function prepareWithCli(description: string, args: Array<string>): Promise<void> {
	console.log(`step preparing ${description}`);
	const startedAt = performance.now();
	const child = spawn(distributedCli, args, {
		cwd: project,
		env: isolatedEnv,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let tail = "";
	const forward = (target: NodeJS.WriteStream) => (chunk: Buffer) => {
		target.write(chunk);
		tail = (tail + chunk.toString("utf-8")).slice(-PREPARATION_TAIL_CHARS);
	};
	child.stdout.on("data", forward(process.stdout));
	child.stderr.on("data", forward(process.stderr));
	const [status, signal] = (await once(child, "close")) as [
		number | null,
		NodeJS.Signals | null,
	];
	const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
	if (status !== 0)
		throw new Error(
			`preparing ${description} failed after ${seconds}s with ${signal === null ? `exit status ${status}` : `signal ${signal}`}; last output:\n${tail}`,
		);
	console.log(`step ${description} ready in ${seconds}s`);
}

function invokeConcurrent(
	args: Array<string>,
	envOverrides: NodeJS.ProcessEnv,
	timeoutMs: number,
): Promise<CommandResult> {
	const startedAt = performance.now();
	return new Promise((resolve, reject) => {
		const child = execFile(
			distributedCli,
			args,
			{
				cwd: project,
				env: { ...isolatedEnv, ...envOverrides },
				timeout: timeoutMs,
				killSignal: "SIGKILL",
			},
			(error, stdout, stderr) => {
				const result: CommandResult = {
					stdout,
					stderr,
					status: child.exitCode,
					signal: child.signalCode,
					pid: child.pid,
					error: error ?? undefined,
				};
				try {
					saveInvocation(args, timeoutMs, startedAt, result);
					resolve(result);
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)));
				}
			},
		);
		child.stdin?.end();
	});
}

function invoke(args: Array<string>, envOverrides: Record<string, string> = {}): string {
	const result = invokeCaptured(args, envOverrides);
	if (result.signal !== null || result.status !== 0) {
		throw new Error(
			`maligator ${args.join(" ")} ${
				result.signal ? `received ${result.signal}` : `exited with ${result.status}`
			}:\n${result.stdout}\n${result.stderr}`,
		);
	}
	return result.stdout;
}

function invokeFailure(
	args: Array<string>,
	envOverrides: Record<string, string> = {},
): string {
	const result = invokeCaptured(args, envOverrides);
	if (result.signal !== null) {
		throw new Error(
			`failing command received ${result.signal}: maligator ${args.join(" ")}\n${result.stdout}\n${result.stderr}`,
		);
	}
	if (result.status === 0) {
		throw new Error(`command unexpectedly succeeded: maligator ${args.join(" ")}`);
	}
	return `${result.stdout}\n${result.stderr}`;
}

function checkApplicationPids(
	output: string,
	supervisorPid: number | undefined,
	sameProcess: boolean,
	marker: string,
): void {
	const pids = output
		.split("\n")
		.filter((line) => line.startsWith(`${marker} `))
		.map((line) => Number(line.slice(marker.length + 1)));
	if (
		supervisorPid === undefined ||
		pids.length === 0 ||
		pids.some(
			(pid) =>
				!Number.isSafeInteger(pid) || pid <= 0 || (pid === supervisorPid) !== sameProcess,
		)
	)
		throw new Error(
			`application did not use the expected ${sameProcess ? "supervisor" : "separate"} process: supervisor=${supervisorPid}, application=${JSON.stringify(pids)}\n${output}`,
		);
}

function checkApplicationExecutablePaths(output: string): void {
	const marker = "APPLICATION_EXEC_PATH ";
	const executablePaths = output
		.split("\n")
		.filter((line) => line.startsWith(marker))
		.map((line) => line.slice(marker.length));
	const expected = realpathSync(distributedCli);
	if (
		executablePaths.length === 0 ||
		executablePaths.some((file) => realpathSync(file) !== expected)
	)
		throw new Error(`application did not use the packaged executable:\n${output}`);
}

/** What `ffi check --probe --json` adds to the check report for the probed tests. */
interface ProbedFfiCheckReport extends FfiCheckReport {
	readonly probe?: {
		readonly ok: boolean;
		readonly report: string;
		readonly summary?: { readonly passed?: number };
		readonly stdout: string;
		readonly stderr: string;
		readonly execution?: { readonly signal?: string; readonly timedOut?: true };
	};
}

/** The completion record a profiled command publishes next to its capture. */
interface ProfileManifestJson {
	readonly command: string;
	readonly status: string;
	readonly workloadSucceeded: boolean;
	readonly payloadDigest: string;
}

function checkProfile(directory: string, command: "run" | "test"): void {
	const manifest = JSON.parse(
		readFileSync(path.join(directory, "manifest.json"), "utf-8"),
	) as ProfileManifestJson;
	const payload = readFileSync(path.join(directory, "capture.bin"));
	if (
		manifest.command !== command ||
		manifest.status !== "complete" ||
		!manifest.workloadSucceeded ||
		manifest.payloadDigest !== createHash("sha256").update(payload).digest("hex")
	)
		throw new Error(`profile ${command} did not publish a valid completed capture`);
}

function checkProfileCommands({ engine }: Pick<MaligatorBuildConfig, "engine">): void {
	const profileConfig = "profile.build.mts";
	writeFileSync(
		path.join(project, profileConfig),
		`export default ${JSON.stringify({ entry: "profile-entry.mts", engine })};\n`,
	);
	writeFileSync(
		path.join(project, "profile-entry.mts"),
		`if (typeof globalThis.RegExp !== "undefined" || typeof globalThis.Intl !== "undefined") throw new Error("profile engine feature mismatch");
console.log("selfhost-profile RegExp=undefined Intl=undefined " + process.argv.slice(2).join("|"));
console.log("PROFILE_APPLICATION_PID " + process.pid);
`,
	);
	const runProfileDirectory = path.join(reports, "profile-run");
	const profiledRun = invokeCaptured(
		["run", "--profile", "--config", profileConfig, "--", "two words"],
		{ MALIGATOR_PROFILE_DIRECTORY: runProfileDirectory },
		300_000,
	);
	if (
		profiledRun.status !== 0 ||
		profiledRun.signal !== null ||
		!profiledRun.stdout.includes(
			"selfhost-profile RegExp=undefined Intl=undefined two words",
		)
	)
		throw new Error(`profiled run failed:\n${profiledRun.stdout}\n${profiledRun.stderr}`);
	checkApplicationPids(
		profiledRun.stdout,
		profiledRun.pid,
		false,
		"PROFILE_APPLICATION_PID",
	);
	checkProfile(runProfileDirectory, "run");
	writeFileSync(
		path.join(project, "profile.test.mts"),
		`import { expect, test } from "maligator:test";
test("profile preserves disabled engine features", () => {
	expect(typeof globalThis.RegExp).toBe("undefined");
	expect(typeof globalThis.Intl).toBe("undefined");
	console.log("PROFILE_TEST_PID " + process.pid);
});
`,
	);
	const testProfileDirectory = path.join(reports, "profile-test");
	const profiledTest = invokeCaptured(
		["test", "--profile", "--verbose", "--config", profileConfig, "profile.test.mts"],
		{ MALIGATOR_PROFILE_DIRECTORY: testProfileDirectory },
	);
	if (
		profiledTest.status !== 0 ||
		profiledTest.signal !== null ||
		!profiledTest.stdout.includes("1 passed, 0 failed")
	)
		throw new Error(
			`profiled tests failed:\n${profiledTest.stdout}\n${profiledTest.stderr}`,
		);
	checkApplicationPids(profiledTest.stdout, profiledTest.pid, false, "PROFILE_TEST_PID");
	for (const phase of [
		"Compile modules",
		"Build native binary",
		"Prepare profile metadata",
		"Start profile capture",
		"Finalize profile capture",
	]) {
		if (
			!profiledTest.stderr.includes(`${phase} started`) ||
			!profiledTest.stderr.includes(`${phase} completed`)
		)
			throw new Error(`profiled tests did not report ${phase}`);
	}
	checkProfile(testProfileDirectory, "test");
	console.log(
		"ok   run and test profiles used separate AOT processes, disabled features, and valid captures",
	);
}

async function waitForOutput(
	read: () => string,
	expected: string,
	timeoutMs = 10_000,
): Promise<void> {
	const startedAt = Date.now();
	while (!read().includes(expected)) {
		if (Date.now() - startedAt > timeoutMs) {
			throw new Error(`timed out waiting for ${JSON.stringify(expected)}:\n${read()}`);
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 25);
		});
	}
}

async function waitForWatchRevision(read: () => string, revision: number): Promise<void> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < 30_000) {
		const port = [...read().matchAll(/WATCH_HTTP_PORT (\d+)/g)].at(-1)?.[1];
		if (port !== undefined) {
			try {
				const response = await fetch(`http://127.0.0.1:${port}`, {
					signal: AbortSignal.timeout(250),
				});
				if (response.ok && (await response.text()) === String(revision)) return;
			} catch {
				await new Promise((resolve) => {
					setTimeout(resolve, 25);
				});
				continue;
			}
		}
		await new Promise((resolve) => {
			setTimeout(resolve, 25);
		});
	}
	throw new Error(`watcher did not serve revision ${revision}:\n${read()}`);
}

function stopDevelopmentChild(
	child: ChildProcess,
	read: () => string,
): Promise<number | null> {
	return new Promise((resolve, reject) => {
		if (child.exitCode !== null || child.signalCode !== null) {
			resolve(child.exitCode);
			return;
		}
		const kill = (signal: NodeJS.Signals) => {
			if (process.platform !== "win32" && child.pid !== undefined) {
				try {
					process.kill(-child.pid, signal);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH")
						reject(error instanceof Error ? error : new Error(String(error)));
				}
			} else child.kill(signal);
		};
		const force = setTimeout(() => {
			kill("SIGKILL");
		}, 1500);
		const timeout = setTimeout(() => {
			reject(new Error(`development child did not stop after SIGKILL:\n${read()}`));
		}, 5000);
		child.once("exit", (code) => {
			clearTimeout(force);
			clearTimeout(timeout);
			resolve(code);
		});
		kill("SIGTERM");
	});
}

async function checkPersistentTestWatch(
	failedOnly = false,
	isolated = false,
	cancelInFlight = false,
): Promise<void> {
	const watchTestDirectory = path.join(
		project,
		cancelInFlight ? "watch-tests-cancel" : "watch-tests",
	);
	const marker = path.join(project, "watch-failure-seen");
	rmSync(marker, { force: true });
	const waiting: Array<{ end(body: string): void }> = [];
	const barrier = isolated
		? createServer((_request, response) => {
				waiting.push(response);
				if (waiting.length === 2) {
					for (const current of waiting.splice(0)) current.end("paired");
				}
			})
		: undefined;
	if (barrier !== undefined)
		await new Promise<void>((resolve) => {
			barrier.listen(0, "127.0.0.1", resolve);
		});
	const address = barrier?.address();
	const barrierOrigin =
		address !== null && typeof address === "object"
			? `http://127.0.0.1:${address?.port}`
			: undefined;
	mkdirSync(watchTestDirectory, { recursive: true });
	const watchTestLeaf = path.join(watchTestDirectory, "revision.mts");
	const watchTestState = path.join(watchTestDirectory, "state.mts");
	const watchTestFirst = path.join(watchTestDirectory, "first.test.mts");
	const watchTestSecond = path.join(watchTestDirectory, "second.test.mts");
	writeFileSync(watchTestLeaf, "export const revision = 0;\n");
	writeFileSync(watchTestState, "export const loaded = [];\n");
	if (cancelInFlight)
		writeFileSync(
			path.join(watchTestDirectory, "bulk.mts"),
			`export const bulk = [${Array.from({ length: 2000 }, (_, index) => `() => ${index}`).join(",")}];\n`,
		);
	for (const [file, label] of [
		[watchTestFirst, "first"],
		[watchTestSecond, "second"],
	]) {
		writeFileSync(
			file!,
			`import { expect, test } from "maligator:test";
import { execution } from "maligator:process";
${failedOnly ? 'import { existsSync, writeFileSync } from "node:fs";' : ""}
import { loaded } from "./state.mts";
import { revision } from "./revision.mts";
${cancelInFlight ? 'import { bulk } from "./bulk.mts";' : ""}
loaded.push("${label}");
let calls = 0;
test("watch ${label}", async () => {
	calls++;
	expect(calls <= 2).toBe(true);
	${cancelInFlight ? "expect(bulk[0]()).toBe(0);" : ""}
	expect(loaded.slice().sort().join("|")).toBe(${JSON.stringify(isolated ? label : "first|second")});
	expect(execution.options.repeat).toBe(2);
	expect(execution.options.shuffleSeed).toBe(1337);
	expect(execution.options.timeoutMs).toBe(1234);
	expect(execution.options.nameFilter).toBe("watch");
	expect(execution.options.bail).toBe(false);
	${isolated ? `expect(await (await fetch(${JSON.stringify(barrierOrigin)})).text()).toBe("paired");` : ""}
	console.log("WATCH_TEST_REVISION " + revision + " CALL " + calls + " FILE ${label}");
	${failedOnly && label === "second" ? `const seen = existsSync(${JSON.stringify(marker)}); writeFileSync(${JSON.stringify(marker)}, "seen"); expect(seen).toBe(true);` : ""}
});
`,
		);
	}
	const testWatcher = spawn(
		distributedCli,
		[
			"test",
			watchTestFirst,
			watchTestSecond,
			"--watch",
			"--status",
			"--run",
			"watch",
			...(failedOnly ? ["--watch-failed"] : []),
			...(isolated
				? ["--isolate", "--concurrency", "2", "--compile-concurrency", "2"]
				: []),
			"--shuffle",
			"1337",
			"--repeat",
			"2",
			"--timeout",
			"1234",
			"--config",
			developmentConfigPath,
		],
		{
			cwd: project,
			env: { ...isolatedEnv, ...toolchainFreeEnv },
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let testWatchOutput = "";
	let testWatchStatusOutput = "";
	let phaseLines = "";
	let phaseObservationError: Error | undefined;
	let phaseCancellationSent = false;
	const firstAcceptedGeneration = cancelInFlight ? 2 : 1;
	testWatcher.stdout.setEncoding("utf-8");
	testWatcher.stderr.setEncoding("utf-8");
	testWatcher.stdout.on("data", (chunk: string) => {
		testWatchOutput += chunk;
	});
	testWatcher.stderr.on("data", (chunk: string) => {
		testWatchOutput += chunk;
		testWatchStatusOutput += chunk;
		if (cancelInFlight && !phaseCancellationSent) {
			phaseLines += chunk;
			const lines = phaseLines.split("\n");
			phaseLines = lines.pop()!;
			for (const line of lines) {
				if (!line.startsWith("Test session ")) continue;
				let snapshot: {
					runningGeneration?: number;
					events: Array<{ compilation?: { label: string; state: string } }>;
				};
				try {
					snapshot = JSON.parse(line.slice("Test session ".length)) as typeof snapshot;
				} catch (error) {
					phaseObservationError =
						error instanceof Error ? error : new Error(String(error));
					testWatcher.kill("SIGTERM");
					break;
				}
				const phase = snapshot.events.at(-1)?.compilation;
				if (
					snapshot.runningGeneration === 1 &&
					phase?.label === "Prepare test application" &&
					phase.state === "started"
				) {
					phaseCancellationSent = true;
					testWatcher.kill("SIGHUP");
					break;
				}
			}
		}
	});
	let testWatchExit: number | null = null;
	try {
		await waitForOutput(
			() => {
				if (phaseObservationError !== undefined) throw phaseObservationError;
				return testWatchOutput;
			},
			`Test watch generation ${firstAcceptedGeneration}: ${failedOnly ? 1 : 0} failed; seed 1337`,
			30_000,
		);
		if (
			cancelInFlight &&
			(!phaseCancellationSent ||
				!testWatchOutput.includes("Test watch generation 1: superseded") ||
				testWatchOutput.includes("Test watch generation 1: 0 failed;"))
		)
			throw new Error(
				`in-flight compilation cancellation published a stale generation:\n${testWatchOutput}`,
			);
		const firstResources = latestTestWatchResources(testWatchStatusOutput);
		if (
			firstResources.loadedImages !== (isolated ? 2 : 1) ||
			firstResources.runningApplications !== 0
		)
			throw new Error(
				`completed watch retained unexpected resources: ${JSON.stringify(firstResources)}`,
			);
		const firstRunEnd = testWatchOutput.length;
		testWatcher.kill("SIGHUP");
		await waitForOutput(
			() => testWatchOutput.slice(firstRunEnd),
			`Test watch generation ${firstAcceptedGeneration + 1}: 0 failed; seed 1337`,
			30_000,
		);
		if (!testWatchOutput.slice(firstRunEnd).includes("WATCH_TEST_REVISION 0 CALL 1")) {
			throw new Error(
				`unchanged test watch rerun did not start fresh module state:\n${testWatchOutput}`,
			);
		}
		const rerunOutput = testWatchOutput.slice(firstRunEnd);
		if (
			failedOnly &&
			(rerunOutput.includes("FILE first") || !rerunOutput.includes("FILE second"))
		)
			throw new Error(
				`failed-only rerun did not select only the failed file:\n${rerunOutput}`,
			);
		if (
			isolated &&
			!rerunOutput.includes(
				"Scheduling: 2 compiler jobs, 2 application isolates; file isolation",
			)
		)
			throw new Error(
				`isolated watch did not retain its configured scheduling limits:\n${rerunOutput}`,
			);
		const secondResources = latestTestWatchResources(testWatchStatusOutput);
		if (JSON.stringify(firstResources) !== JSON.stringify(secondResources))
			throw new Error(
				`unchanged watch rerun grew retained resources: ${JSON.stringify({ firstResources, secondResources })}`,
			);
		const secondRunEnd = testWatchOutput.length;
		writeFileSync(watchTestLeaf, "export const revision = 1;\n");
		await waitForOutput(
			() => testWatchOutput.slice(secondRunEnd),
			"WATCH_TEST_REVISION 1 CALL 1",
			30_000,
		);
		await waitForOutput(
			() => testWatchOutput.slice(secondRunEnd),
			"0 failed; seed 1337",
			30_000,
		);
	} finally {
		try {
			testWatchExit = await stopDevelopmentChild(testWatcher, () => testWatchOutput);
		} finally {
			writeFileSync(
				path.join(
					reports,
					`test-watch-${cancelInFlight ? "cancellation" : isolated ? "file-isolated" : failedOnly ? "failed-only" : "shared"}.log`,
				),
				testWatchOutput,
			);
			rmSync(watchTestDirectory, { recursive: true, force: true });
			rmSync(marker, { force: true });
			if (barrier !== undefined) {
				barrier.closeAllConnections();
				await new Promise<void>((resolve, reject) => {
					barrier.close((error) => {
						if (error) reject(error);
						else resolve();
					});
				});
			}
		}
	}
	if (testWatchExit !== 0)
		throw new Error(`test watch exited with ${testWatchExit}:\n${testWatchOutput}`);
	const stoppedResources = latestTestWatchResources(testWatchStatusOutput);
	if (stoppedResources.loadedImages !== 0 || stoppedResources.runningApplications !== 0)
		throw new Error(
			`stopped watch retained application resources: ${JSON.stringify(stoppedResources)}`,
		);
	console.log(
		`ok   ${cancelInFlight ? "phase-canceled" : isolated ? "file-isolated" : failedOnly ? "failed-file" : "shared-suite"} test watch reused immutable images, joined fresh applications, preserved static options, served the changed test revision, and released application resources`,
	);
}

function latestTestWatchResources(output: string) {
	const line = output
		.split("\n")
		.filter((current) => current.startsWith("Test session "))
		.at(-1);
	if (line === undefined)
		throw new Error(`test watch did not expose a resource snapshot:\n${output}`);
	const snapshot = JSON.parse(line.slice("Test session ".length)) as {
		resources?: ApplicationResources;
	};
	if (snapshot.resources === undefined)
		throw new Error("native application resource inspection is unavailable");
	return snapshot.resources;
}

async function checkFfiTestWatch(): Promise<void> {
	const directory = path.join(project, "ffi-watch");
	cpSync(path.join(repositoryRoot, "tests/fixtures/ffi-test-watch"), directory, {
		recursive: true,
	});
	const watcher = spawn(distributedCli, ["test", "--watch", "--status", "tests"], {
		cwd: directory,
		detached: process.platform !== "win32",
		env: { ...isolatedEnv, MAL_GC_VERIFY: "1", MAL_GC_AT_EXIT: "1" },
		stdio: ["ignore", "pipe", "pipe"],
	});
	let output = "";
	const log = path.join(reports, "ffi-test-watch.log");
	writeFileSync(log, "");
	watcher.stdout.on("data", (chunk: Buffer) => {
		output += chunk.toString();
		appendFileSync(log, chunk);
	});
	watcher.stderr.on("data", (chunk: Buffer) => {
		output += chunk.toString();
		appendFileSync(log, chunk);
	});
	const passed = () =>
		[...output.matchAll(/Test watch generation \d+: passed\n/g)].length;
	const wait = async (count: number) => {
		const deadline = Date.now() + 120_000;
		while (passed() < count) {
			if (
				Date.now() > deadline ||
				watcher.exitCode !== null ||
				watcher.signalCode !== null
			)
				throw new Error(
					`packaged FFI watch did not reach generation ${count}:\n${output}`,
				);
			await new Promise((resolve) => {
				setTimeout(resolve, 50);
			});
		}
	};
	let exit: number | null;
	try {
		await wait(1);
		const test = path.join(directory, "tests/native.test.ts");
		const initial = readFileSync(test, "utf8");
		writeFileSync(
			test,
			initial.replace("expect(watch_next()).toBe(1)", "expect(watch_next()).toBe(2)"),
		);
		await wait(2);
		if (output.includes("ffi watch host retired"))
			throw new Error(`JavaScript edit replaced the native FFI host:\n${output}`);
		const source = path.join(directory, "native/watch.c");
		writeFileSync(
			source,
			readFileSync(source, "utf8").replace(
				"return WATCH_VALUE;",
				"return WATCH_VALUE + 10;",
			),
		);
		writeFileSync(
			test,
			initial.replace("expect(watch_value()).toBe(1)", "expect(watch_value()).toBe(11)"),
		);
		await wait(3);
		if (!output.includes("ffi watch host retired"))
			throw new Error(`native edit did not retire its linked FFI host:\n${output}`);
	} finally {
		exit = await stopDevelopmentChild(watcher, () => output);
		writeFileSync(path.join(reports, "ffi-test-watch.log"), output);
	}
	if (exit !== 0) throw new Error(`packaged FFI watch exited with ${exit}:\n${output}`);
	const resources = latestTestWatchResources(output);
	if (resources.loadedImages !== 0 || resources.runningApplications !== 0)
		throw new Error(
			`packaged FFI watch retained applications: ${JSON.stringify(resources)}`,
		);
	console.log(
		"ok   packaged FFI watch reused native state for JavaScript edits and joined replaced native hosts",
	);
}

function checkFfiLargeHeaders(): void {
	const directory = path.join(project, "ffi-large");
	const include = path.join(directory, "include");
	mkdirSync(include, { recursive: true });
	const doc = 'The caller owns this fictional resource. Grüße🙂 "quoted" \\ text. '
		.padEnd(1024, ".")
		.repeat(17_000);
	const header = path.join(include, "large.h");
	const unusedMacro = `#define UNUSED_TEXT(value) "${"x".repeat(9 * 1024 * 1024)}"`;
	const writeHeader = (text: string): void =>
		writeFileSync(
			header,
			`${unusedMacro}\n/* ${text} */\n#define LARGE_CODE 7\nint large_read(int value);\n`,
		);
	writeHeader(doc);
	writeFileSync(path.join(directory, "large.c"), "");
	writeFileSync(
		path.join(directory, "large.ffi.ts"),
		'export default {headers:["large.h"],find:[{includeDirs:["include"],sources:["large.c"]}],functions:{large_read:{evidence:[{kind:"macro",name:"LARGE_CODE"}]}}};\n',
	);
	writeFileSync(
		path.join(directory, "maligator.build.ts"),
		'export default {ffi:{large:{contract:"large.ffi.ts"}}};\n',
	);
	const compilerLog = path.join(directory, "compiler.log");
	const compiler = path.join(directory, "cc");
	const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;
	writeFileSync(
		compiler,
		`#!/bin/sh\nprintf '%s\\n' "$*" >> ${quote(compilerLog)}\nexec ${quote(path.join(tools, "cc"))} "$@"\n`,
	);
	chmodSync(compiler, 0o755);
	const records: Array<unknown> = [];
	const run = (host: "node" | "native", args: Array<string>, status = 0): Buffer => {
		const start = performance.now();
		const result = spawnSync(
			host === "node" ? process.execPath : distributedCli,
			host === "node" ? [path.join(repositoryRoot, "src/index.ts"), ...args] : args,
			{
				cwd: directory,
				env: {
					...isolatedEnv,
					CC: compiler,
					MALIGATOR_CACHE_DIR: path.join(directory, `${host}-cache`),
				},
				timeout: 180_000,
				maxBuffer: 256 * 1024 * 1024,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		records.push({
			host,
			args,
			status: result.status,
			signal: result.signal,
			error: result.error?.message,
			milliseconds: performance.now() - start,
			bytes: result.stdout?.length,
			sha256:
				result.stdout === null
					? null
					: createHash("sha256").update(result.stdout).digest("hex"),
			stderr: result.stderr?.toString().slice(0, 8192),
		});
		writeFileSync(
			path.join(reports, "ffi-large.json"),
			JSON.stringify(
				{
					documentationLength: doc.length,
					documentationSha256: createHash("sha256").update(doc).digest("hex"),
					commands: records,
				},
				null,
				2,
			),
		);
		if (result.error !== undefined || result.status !== status || result.signal !== null)
			throw new Error(
				`large FFI ${host} command ${args.join(" ")} failed: ${result.error?.message ?? result.stderr?.toString().slice(0, 8192)}`,
			);
		return result.stdout;
	};
	const astDumps = (): number =>
		readFileSync(compilerLog, "utf8")
			.split("\n")
			.filter((line) => line.includes("-ast-dump")).length;
	const source = run("node", ["ffi", "inspect", "large", "--json"]);
	const native = run("native", ["ffi", "inspect", "large", "--json"]);
	if (!native.equals(source))
		throw new Error("large FFI inspection differs between Node and the packaged CLI");
	const extracted = astDumps();
	if (
		!run("native", ["ffi", "inspect", "large", "--json"]).equals(source) ||
		astDumps() !== extracted
	)
		throw new Error("large FFI cached inspection changed or repeated AST extraction");
	run("node", ["ffi", "types", "--out", "node.d.ts"]);
	run("native", ["ffi", "types", "--out", "native.d.ts"]);
	if (
		!readFileSync(path.join(directory, "node.d.ts")).equals(
			readFileSync(path.join(directory, "native.d.ts")),
		)
	)
		throw new Error("large FFI declarations differ between Node and the packaged CLI");
	run("native", ["ffi", "check", "--update", "--json"]);
	const lock = path.join(directory, "maligator-ffi.lock.json");
	const accepted = readFileSync(lock);
	const acceptedStat = statSync(lock, { bigint: true });
	const unchanged = run("native", ["ffi", "check", "--json"]);
	if (!unchanged.equals(run("node", ["ffi", "check", "--json"])))
		throw new Error(
			"unchanged large FFI report differs between Node and the packaged CLI",
		);
	const checkedStat = statSync(lock, { bigint: true });
	if (
		acceptedStat.ino !== checkedStat.ino ||
		acceptedStat.mtimeNs !== checkedStat.mtimeNs ||
		!accepted.equals(readFileSync(lock))
	)
		throw new Error("checking unchanged large FFI declarations rewrote the snapshot");
	writeHeader(`Changed ${doc}`);
	const changed = run("native", ["ffi", "check", "--json"], 1);
	if (!changed.equals(run("node", ["ffi", "check", "--json"], 1)))
		throw new Error("large FFI drift differs between Node and the packaged CLI");
	const report = JSON.parse(changed.toString("utf8")) as FfiCheckReport;
	if (
		!report.development?.some(
			(entry) => entry.kind === "linked" && entry.reason.includes("large_read"),
		)
	) {
		throw new Error("large FFI report omitted the unresolved C function");
	}
	if (
		!report.libraries.some((library) =>
			library.changes.some(
				(change) =>
					change.path === "evidence.macro LARGE_CODE.doc" &&
					change.before === doc &&
					change.after === `Changed ${doc}`,
			),
		)
	)
		throw new Error("large FFI documentation drift was not reported");
	const text = run("native", ["ffi", "check"], 1).toString("utf8");
	if (
		text.length > 8192 ||
		!text.includes("evidence.macro LARGE_CODE.doc") ||
		!text.includes("--json")
	)
		throw new Error("large FFI text diagnostics did not bound their values");
	run("native", ["ffi", "check", "--update", "--json"]);
	run("native", ["ffi", "check", "--json"]);
	console.log(
		"ok   packaged FFI preserves oversized documentation through inspection, cache hits, declarations, and lockfile drift",
	);
}

function checkFfiValueShapes(): void {
	const directory = path.join(root, "ffi-value-shapes");
	cpSync(path.join(repositoryRoot, "tests/fixtures/ffi-union-values/tagged"), directory, {
		recursive: true,
	});
	const commands: Array<unknown> = [];
	const run = (host: "node" | "native", args: Array<string>): string => {
		const result = spawnSync(
			host === "node" ? process.execPath : distributedCli,
			host === "node" ? [path.join(repositoryRoot, "src/index.ts"), ...args] : args,
			{
				cwd: directory,
				env: isolatedEnv,
				encoding: "utf8",
				timeout: 180_000,
				killSignal: "SIGKILL",
			},
		);
		commands.push({
			host,
			args,
			status: result.status,
			signal: result.signal,
			error: result.error?.message,
			stdout: result.stdout,
			stderr: result.stderr,
		});
		writeFileSync(
			path.join(reports, "ffi-value-shapes.json"),
			`${JSON.stringify({ commands }, null, 2)}\n`,
		);
		if (result.error !== undefined || result.status !== 0 || result.signal !== null)
			throw new Error(
				`tagged FFI ${host} command failed: ${result.error?.message ?? result.stderr}`,
			);
		return result.stdout;
	};
	const inspected = run("native", ["ffi", "inspect", "tagged", "--json"]);
	if (inspected !== run("node", ["ffi", "inspect", "tagged", "--json"]))
		throw new Error("tagged FFI inspection differs between Node and the packaged CLI");
	run("native", ["ffi", "types", "--out", "native.d.ts"]);
	run("node", ["ffi", "types", "--out", "node.d.ts"]);
	if (
		!readFileSync(path.join(directory, "native.d.ts")).equals(
			readFileSync(path.join(directory, "node.d.ts")),
		)
	)
		throw new Error("tagged FFI declarations differ between Node and the packaged CLI");
	const binary = run("native", ["build", "--production"]).trim().split("\n").at(-1)!;
	const executed = spawnSync(binary, [], {
		cwd: directory,
		env: { ...isolatedEnv, MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" },
		encoding: "utf8",
		timeout: 30_000,
		killSignal: "SIGKILL",
	});
	writeFileSync(
		path.join(reports, "ffi-value-shapes-run.json"),
		`${JSON.stringify({ status: executed.status, signal: executed.signal, error: executed.error?.message, stdout: executed.stdout, stderr: executed.stderr }, null, 2)}\n`,
	);
	if (
		executed.error !== undefined ||
		executed.status !== 0 ||
		executed.signal !== null ||
		executed.stdout.trim() !== "tagged union values passed"
	)
		throw new Error(
			`packaged CLI tagged FFI application failed: ${executed.error?.message ?? executed.stderr}`,
		);
	console.log(
		"ok   packaged FFI preserves tagged shapes, declarations, and native callback loans without Node",
	);
}

if (ffiWatchOnly || ffiLargeOnly) {
	let failure: unknown;
	try {
		if (ffiWatchOnly) await checkFfiTestWatch();
		else checkFfiLargeHeaders();
		progress.complete();
	} catch (error) {
		failure = error;
	} finally {
		try {
			rmSync(root, { recursive: true, force: true });
		} catch (error) {
			failure =
				failure === undefined
					? error
					: new AggregateError([failure, error], "acceptance and cleanup failed");
		}
	}
	if (failure !== undefined)
		throw failure instanceof Error
			? failure
			: new Error("FFI acceptance failed", { cause: failure });
	process.exit(0);
}

if (largeInputsOnly) {
	try {
		await checkLargeInputs({
			cli: distributedCli,
			project,
			reports,
			environment: isolatedEnv,
			toolchainFreeEnvironment: { ...isolatedEnv, ...toolchainFreeEnv },
			invoke: invokeCaptured,
			invokeConcurrent,
			checkProfile,
			checkProfileCommands,
			waitForOutput,
		});
		progress.complete();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
	process.exit(0);
}

if (existsSync(configPath)) {
	throw new Error(`integration refuses to overwrite existing ${configPath}`);
}
let createdConfig = false;
try {
	const initOutput = invoke(["init"]);
	createdConfig = true;
	if (
		!initOutput.includes(`Created ${path.relative(project, configPath)}`) ||
		!initOutput.includes("maligator run src/index.ts")
	) {
		throw new Error(`init output was not actionable:\n${initOutput}`);
	}
	console.log("ok   init created maligator.build.ts");

	writeFileSync(
		configPath,
		`import { defineBuild } from "@maligator/cli";\nexport default defineBuild({\n\tentry: ${JSON.stringify(fixture)},\n\toutputName: "selfhost-cli-app",\n\tengine: { eval: true, intl: { enabled: false } },\n});\n`,
	);
	writeFileSync(
		path.join(project, "payload.bin"),
		new Uint8Array([0, 0xff, 0xc3, 0x28, 65]),
	);
	writeFileSync(
		path.join(project, "helper.mts"),
		`export interface HelperValue { readonly label: string }\nconst helperDefault: HelperValue = { label: "compact" };\nexport default helperDefault;\nexport const ok = <const ValueType>(value: ValueType) => ({ value });\n`,
	);
	writeFileSync(
		path.join(project, fixture),
		`import { embedFile } from "maligator:assets";\nimport helperDefault, { ok, type HelperValue } from "./helper.mts";\n\nconst expected = [0, 255, 195, 40, 65];\nconst payload = embedFile("./payload.bin").bytes();\nif (payload.length !== expected.length || payload.some((value, index) => value !== expected[index])) process.exit(18);\nif (eval("20 + 22") !== 42) process.exit(19);\nconst genericResult: { value: HelperValue } = ok(helperDefault);\nif (genericResult.value.label !== "compact") process.exit(20);\nconst actual = process.argv.slice(2);\nconsole.log(\`selfhost-cli \${actual.join("|")}\`);\n`,
	);
	writeFileSync(
		developmentConfigPath,
		`export default {
	entry: "development.mts",

};
`,
	);
	const mutableDevelopmentConfigPath = path.join(
		project,
		"mutable.development.build.mts",
	);
	writeFileSync(
		mutableDevelopmentConfigPath,
		`export default {
	entry: "development.mts",
	engine: { primordials: "mutable" },

};
`,
	);
	writeFileSync(
		path.join(project, "development.mts"),
		`import { basename } from "node:path";
const expected = process.argv.slice(2).join("|");
setTimeout(() => {
	console.log(\`toolchain-free \${basename("/one/two.ts")} \${new URL("https://example.test/path").hostname} \${expected}\`);
	console.log("APPLICATION_PID " + process.pid);
	console.log("APPLICATION_EXEC_PATH " + process.execPath);
}, 0);
`,
	);
	const developmentRun = invokeCaptured(
		["run", "--config", developmentConfigPath, "--", "alpha", "two words"],
		toolchainFreeEnv,
	);
	if (
		developmentRun.status !== 0 ||
		developmentRun.signal !== null ||
		!developmentRun.stdout.includes("toolchain-free two.ts example.test alpha|two words")
	) {
		throw new Error(
			`toolchain-free development run failed:\n${developmentRun.stdout}\n${developmentRun.stderr}`,
		);
	}
	checkApplicationPids(
		developmentRun.stdout,
		developmentRun.pid,
		true,
		"APPLICATION_PID",
	);
	checkApplicationExecutablePaths(developmentRun.stdout);
	console.log("ok   packaged CLI ran Node and Web development code without a toolchain");
	// No prebuilt runner has mutable primordials, so `run` builds that runner flavour
	// with the local toolchain. After a runtime header change the restored cache holds
	// little of it, and that cold build has no place inside the bounded run below.
	await prepareWithCli("the mutable development runner", [
		"run",
		"--verbose",
		"--config",
		mutableDevelopmentConfigPath,
		"--",
		"alpha",
		"two words",
	]);
	const mutableRun = invokeCaptured(
		["run", "--config", mutableDevelopmentConfigPath, "--", "alpha", "two words"],
		{},
		180_000,
	);
	if (
		mutableRun.status !== 0 ||
		mutableRun.signal !== null ||
		!mutableRun.stdout.includes("toolchain-free two.ts example.test alpha|two words")
	)
		throw new Error(
			`mutable process fallback failed:\n${mutableRun.stdout}\n${mutableRun.stderr}`,
		);
	checkApplicationPids(mutableRun.stdout, mutableRun.pid, false, "APPLICATION_PID");
	console.log("ok   mutable primordial run used its locally built process runner");

	const workerConfig = "workers.build.mts";
	const workerEntry = path.join(project, "workers.mts");
	const workerJobs = path.join(project, "worker-jobs.mts");
	writeFileSync(
		path.join(project, workerConfig),
		`export default {
	entry: "workers.mts",
	outputName: "selfhost-workers",
	engine: { eval: false, regexp: false, intl: { enabled: false } },

};
`,
	);
	writeFileSync(
		workerJobs,
		`import { transfer, type TaskContext } from "maligator:workers";
export function change(context: TaskContext, buffer: ArrayBuffer, shared: SharedArrayBuffer) {
	context.throwIfCancelled();
	new Uint8Array(buffer)[0] = 42;
	Atomics.add(new Int32Array(shared), 0, 1);
	return transfer(buffer, [buffer]);
}
`,
	);
	writeFileSync(
		workerEntry,
		`import { createWorkerUrl, createPool } from "maligator:workers";
const pool = createPool<typeof import("./worker-jobs.mts")>(createWorkerUrl("./worker-jobs.mts", import.meta.url), { size: 2 });
try {
	await pool.ready;
	const buffer = new ArrayBuffer(8);
	const shared = new SharedArrayBuffer(4);
	const pending = pool.run("change", [buffer, shared], { transfer: [buffer] });
	if (buffer.byteLength !== 0) throw new Error("worker transfer did not detach");
	const result = await pending;
	if (new Uint8Array(result)[0] !== 42 || Atomics.load(new Int32Array(shared), 0) !== 1) throw new Error("worker result mismatch");
	console.log("selfhost-workers PASS");
} finally {
	await pool.close();
}
`,
	);
	const workerDevelopment = invoke(["run", "--config", workerConfig], toolchainFreeEnv);
	if (workerDevelopment !== "selfhost-workers PASS\n") {
		throw new Error(`packaged worker development failed:\n${workerDevelopment}`);
	}
	if (!supervisorOnly) {
		const workerBuild = invoke(["build", "--config", workerConfig]);
		const workerBinary = path.resolve(project, workerBuild.trim());
		const workerHidden = `${workerEntry}.source-hidden`;
		const jobsHidden = `${workerJobs}.source-hidden`;
		renameSync(workerEntry, workerHidden);
		try {
			renameSync(workerJobs, jobsHidden);
			try {
				const workerRun = spawnSync(workerBinary, [], {
					cwd: project,
					env: toolchainFreeEnv,
					encoding: "utf8",
					timeout: 30_000,
					killSignal: "SIGKILL",
				});
				if (workerRun.error !== undefined) throw workerRun.error;
				if (
					workerRun.status !== 0 ||
					workerRun.stderr !== "" ||
					workerRun.stdout !== "selfhost-workers PASS\n"
				) {
					throw new Error(
						`packaged worker build failed:\n${workerRun.stdout}\n${workerRun.stderr}`,
					);
				}
			} finally {
				renameSync(jobsHidden, workerJobs);
			}
		} finally {
			renameSync(workerHidden, workerEntry);
		}
		console.log(
			"ok   packaged CLI ran worker pools without a toolchain and embedded worker sources",
		);

		const rootsConfig = "production-roots.build.mts";
		// Spelled out as C integer literals, these bytes would exceed the engine's string
		// limit, so the product CLI must never preprocess an embedded asset into text.
		const largeAsset = path.join(project, "production-large-asset.bin");
		writeFileSync(largeAsset, "x".repeat(4 * 1024 * 1024));
		writeFileSync(
			path.join(project, rootsConfig),
			'export default {entry:"production-roots.mts",outputName:"selfhost-production-roots",engine:{eval:false,regexp:false,intl:{enabled:false}}};\n',
		);
		for (const [name, increment] of [
			["first", 38],
			["second", 39],
		] as const)
			writeFileSync(
				path.join(project, `production-root-${name}.mts`),
				`import type {TaskContext} from "maligator:workers";
export function calculate(context: TaskContext, value: number) { context.throwIfCancelled(); return value + ${increment}; }
${
	name === "first"
		? `import {embedFile} from "maligator:assets";
const asset = embedFile("./production-large-asset.bin");
export function assetByte() {
	if (asset.size !== 4 * 1024 * 1024) throw new Error("large asset");
	return asset.bytes()[0];
}
`
		: ""
}`,
			);
		writeFileSync(
			path.join(project, "production-roots.mts"),
			`import {createPool,createWorkerUrl} from "maligator:workers";
const first = createPool<typeof import("./production-root-first.mts")>(createWorkerUrl("./production-root-first.mts",import.meta.url),{size:1});
const second = createPool<typeof import("./production-root-second.mts")>(createWorkerUrl("./production-root-second.mts",import.meta.url),{size:1});
try {
	await first.ready;
	await second.ready;
	console.log(JSON.stringify([await first.run("calculate",[2]),await second.run("calculate",[3]),await first.run("assetByte",[])]));
} finally {
	await first.close();
	await second.close();
}
`,
		);
		const rootBuilds = [];
		// Both transports must compile even when the previous build filled the cache.
		for (const concurrency of [1, 3]) {
			const build = invokeCaptured(
				[
					"build",
					"--production",
					"--config",
					rootsConfig,
					"--compile-concurrency",
					String(concurrency),
					"--core-report",
					"phases",
				],
				{ MALIGATOR_WORKERS: "3" },
			);
			if (build.status !== 0 || build.signal !== null)
				throw new Error(
					`production roots build failed:\n${build.stdout}\n${build.stderr}`,
				);
			if (!build.stderr.includes("frontend cache miss"))
				throw new Error(`production roots did not compile fresh:\n${build.stderr}`);
			if (
				concurrency === 3 &&
				(!/Compile concurrency: [23] total jobs maximum \(parallel roots/.test(
					build.stderr,
				) ||
					!build.stderr.includes("Owner module parses:"))
			)
				throw new Error(`production roots transport was not selected:\n${build.stderr}`);
			const binary = path.resolve(project, build.stdout.trim());
			const name = path.basename(binary);
			const units = readdirSync(path.dirname(binary))
				.filter(
					(file) =>
						file === `${name}.c` || (file.startsWith(`${name}.`) && file.endsWith(".c")),
				)
				.sort()
				.map((file) => ({
					name: file.slice(name.length),
					sha256: createHash("sha256")
						.update(readFileSync(path.join(path.dirname(binary), file)))
						.digest("hex"),
				}));
			const emittedCount = /Translation units: (\d+)/.exec(build.stderr)?.[1];
			if (emittedCount === undefined || units.length !== Number(emittedCount))
				throw new Error(
					"production roots C capture did not match emitted translation units",
				);
			const execution = spawnSync(binary, [], {
				cwd: project,
				encoding: "utf8",
				timeout: 30_000,
				killSignal: "SIGKILL",
			});
			if (execution.error !== undefined) throw execution.error;
			if (
				execution.status !== 0 ||
				execution.signal !== null ||
				execution.stderr !== "" ||
				execution.stdout !== "[40,42,120]\n"
			)
				throw new Error(
					`production root execution failed:\n${execution.stdout}\n${execution.stderr}`,
				);
			rootBuilds.push({
				concurrency,
				binary,
				units,
				commandPid: build.pid,
				status: execution.status,
				stdout: execution.stdout,
				stderr: build.stderr,
			});
		}
		if (JSON.stringify(rootBuilds[0]!.units) !== JSON.stringify(rootBuilds[1]!.units))
			throw new Error("serial and parallel production roots emitted different C");
		const buildOrdinaryRoots = () =>
			invokeCaptured(
				["build", "--production", "--config", rootsConfig, "--compile-concurrency", "3"],
				{ MALIGATOR_WORKERS: "3" },
			);
		const rootWarm = buildOrdinaryRoots();
		const rootCached = buildOrdinaryRoots();
		for (const build of [rootWarm, rootCached]) {
			if (
				build.status !== 0 ||
				build.signal !== null ||
				!build.stderr.includes("frontend cache hit")
			)
				throw new Error(
					`unchanged production roots did not reuse the frontend:
${build.stdout}
${build.stderr}`,
				);
		}
		if (
			!rootCached.stderr.includes("source cache hit") ||
			!rootCached.stderr.includes("binary cache hit")
		)
			throw new Error(`unchanged build did not reuse generated sources and binary:
${rootCached.stderr}`);
		writeFileSync(largeAsset, "y".repeat(4 * 1024 * 1024));
		const updated = buildOrdinaryRoots();
		if (updated.status !== 0 || !updated.stderr.includes("frontend cache hit"))
			throw new Error(`asset-only edit did not build with the cached frontend:
${updated.stdout}
${updated.stderr}`);
		const execution = spawnSync(path.resolve(project, updated.stdout.trim()), [], {
			cwd: project,
			encoding: "utf8",
			timeout: 30_000,
			killSignal: "SIGKILL",
		});
		if (execution.error !== undefined) throw execution.error;
		if (execution.status !== 0 || execution.stdout !== "[40,42,121]\n")
			throw new Error(`rebuilding after an asset edit retained stale content:
${execution.stdout}
${execution.stderr}`);
		writeFileSync(
			path.join(reports, "production-roots.json"),
			`${JSON.stringify({ cacheCondition: "live serial and parallel Core reports, ordinary rebuilds, asset-only edit", builds: rootBuilds, warm: rootWarm, cached: rootCached, updated, parity: "generated C and executable output" }, null, 2)}\n`,
		);
		console.log(
			"ok   production roots matched C and native output, reused cached sources, and rebuilt after a 4 MiB asset edit",
		);
	}

	const watchEntry = path.join(project, "watch.mts");
	const watchSource = (revision: number) =>
		`import { createServer } from "node:http";
import { ready } from "maligator:application";
const server = createServer((_request, response) => { response.end("${revision}"); });
server.listen(0, "127.0.0.1", () => {
	console.log("WATCH_APPLICATION_PID " + process.pid);
	console.log("APPLICATION_EXEC_PATH " + process.execPath);
	console.log("WATCH_HTTP_PORT " + server.address().port);
	ready();
});
`;
	for (const mode of [
		{
			sameProcess: true,
			configPath: developmentConfigPath,
			logName: "development-watch",
		},
		{
			sameProcess: false,
			configPath: mutableDevelopmentConfigPath,
			logName: "development-watch-process-fallback",
		},
	]) {
		writeFileSync(watchEntry, watchSource(0));
		const watcher = spawn(
			distributedCli,
			["dev", watchEntry, "--status", "--config", mode.configPath],
			{
				cwd: project,
				detached: process.platform !== "win32",
				env: mode.sameProcess ? { ...isolatedEnv, ...toolchainFreeEnv } : isolatedEnv,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let watchOutput = "";
		watcher.stdout.setEncoding("utf-8");
		watcher.stderr.setEncoding("utf-8");
		watcher.stdout.on("data", (chunk: string) => {
			watchOutput += chunk;
		});
		watcher.stderr.on("data", (chunk: string) => {
			watchOutput += chunk;
		});
		let watchExit: number | null = null;
		try {
			await waitForWatchRevision(() => watchOutput, 0);
			if (mode.sameProcess) await waitForOutput(() => watchOutput, '"state":"ready"');
			checkApplicationPids(
				watchOutput,
				watcher.pid,
				mode.sameProcess,
				"WATCH_APPLICATION_PID",
			);
			writeFileSync(watchEntry, "export const =;\n");
			await waitForOutput(() => watchOutput, "watch.mts:1:14: Unexpected token");
			await waitForOutput(() => watchOutput, "Rebuild failed.");
			await waitForWatchRevision(() => watchOutput, 0);
			writeFileSync(watchEntry, watchSource(1));
			await waitForWatchRevision(() => watchOutput, 1);
			checkApplicationPids(
				watchOutput,
				watcher.pid,
				mode.sameProcess,
				"WATCH_APPLICATION_PID",
			);
			if (mode.sameProcess) checkApplicationExecutablePaths(watchOutput);
		} finally {
			watchExit = await stopDevelopmentChild(watcher, () => watchOutput);
			writeFileSync(path.join(reports, `${mode.logName}.log`), watchOutput);
			writeFileSync(
				path.join(reports, `${mode.logName}-identity.json`),
				`${JSON.stringify({ pid: watcher.pid, configPath: mode.configPath, expectedBackend: mode.sameProcess ? "thread" : "process", status: watchExit }, null, 2)}\n`,
			);
		}
		if (watchExit !== 0) {
			throw new Error(`watcher exited with ${watchExit}:\n${watchOutput}`);
		}
		const developmentStatus = watchOutput
			.split("\n")
			.filter((line) => line.startsWith("Session "))
			.at(-1);
		if (developmentStatus === undefined)
			throw new Error(`dev did not publish its stopped status:\n${watchOutput}`);
		const developmentSnapshot = JSON.parse(
			developmentStatus.slice("Session ".length),
		) as {
			resources?: ApplicationResources;
			application?: { backend: string };
		};
		const developmentResources = developmentSnapshot.resources;
		if (
			developmentResources === undefined ||
			developmentResources.loadedImages !== 0 ||
			developmentResources.runningApplications !== 0 ||
			developmentSnapshot.application?.backend !==
				(mode.sameProcess ? "thread" : "process")
		)
			throw new Error(
				`dev retained application resources after stop: ${JSON.stringify(developmentResources)}`,
			);
		console.log(
			`ok   ${mode.sameProcess ? "toolchain-free thread" : "locally built process"} development watcher served both revisions`,
		);
	}

	if (!supervisorOnly) {
		await checkFfiTestWatch();
		checkFfiLargeHeaders();
		checkFfiValueShapes();
		const doctorOutput = invoke(["doctor", "--verbose"]);
		if (!doctorOutput.includes("Toolchain is ready.")) {
			throw new Error(`doctor did not accept the isolated toolchain:\n${doctorOutput}`);
		}
		console.log("ok   doctor found the isolated native toolchain");

		const ffiDirectory = path.join(project, "ffi-probe");
		mkdirSync(ffiDirectory, { recursive: true });
		writeFileSync(
			path.join(ffiDirectory, "probe.h"),
			`typedef struct ProbeState { int value; void *reserved; } ProbeState;
int probe_state_value(ProbeState *state);
void probe_state_set(ProbeState *state, int value);
ProbeState *probe_state_same(ProbeState *state);
int probe_add(int a, int b);
const char *probe_text(const char *text, unsigned int length);
#define PROBE_CALLBACK_BASE ((void (*)(void))0)
#define PROBE_CALLBACK PROBE_CALLBACK_BASE
int probe_callback(void (*callback)(void));
int probe_overflow(int value);
int probe_pause(void);
`,
		);
		writeFileSync(
			path.join(ffiDirectory, "probe.c"),
			`#include "probe.h"
#include <stdio.h>
#include <time.h>
int probe_state_value(ProbeState *state) { return state->value; }
void probe_state_set(ProbeState *state, int value) { state->value = value; }
ProbeState *probe_state_same(ProbeState *state) { return state; }
int probe_add(int a, int b) { return a + b; }
const char *probe_text(const char *text, unsigned int length) { (void)length; return text; }
int probe_callback(void (*callback)(void)) { return callback == NULL; }
int probe_overflow(int value) { return value + 1; }
int probe_pause(void) {
  fputs("native wait entered\\n", stderr);
  fflush(stderr);
  struct timespec delay = { 10, 0 };
  nanosleep(&delay, 0);
  return 0;
}
`,
		);
		writeFileSync(
			path.join(ffiDirectory, "probe.ffi.mts"),
			`export default {
 headers: ["probe.h"], find: [{ includeDirs: ["."], sources: ["probe.c"] }],
 types: { ProbeState: { handle: { storage: "caller" } } },
 functions: {
  probe_state_same: { returns: { borrowed: true } },
  probe_text: { params: { text: { string: { length: "length" } } }, returns: { string: { length: "length" } } },
  probe_callback: { params: { callback: { constant: "PROBE_CALLBACK" } } },
 },
};
`,
		);
		writeFileSync(
			path.join(project, "ffi.build.mts"),
			'export default { engine: { eval: false, realms: false }, ffi: { probe: { contract: "ffi-probe/probe.ffi.mts" } } };\n',
		);
		writeFileSync(
			path.join(ffiDirectory, "pass.test.mts"),
			`import { test, expect } from "maligator:test";
import { ProbeState, probe_state_value, probe_state_set, probe_state_same, probe_add, probe_text, probe_callback } from "maligator:ffi/probe";
test("calls the library", () => {
 using state = ProbeState();
 expect(probe_state_value(state)).toBe(0);
 probe_state_set(state, 7);
 expect(probe_state_same(state)).toBe(state);
 expect(probe_state_value(state)).toBe(7);
 console.log("native probe note");
 expect(probe_add(2, 3)).toBe(5);
});
test("preserves counted UTF-8 through the native CLI", () => {
 expect(probe_text("Grüße\\0🙂")).toBe("Grüße\\0🙂");
});
test("passes a pointer-valued constant through a macro alias", () => {
 expect(probe_callback()).toBe(1);
});
`,
		);
		writeFileSync(
			path.join(ffiDirectory, "overflow.test.mts"),
			'import { test } from "maligator:test";\nimport { probe_overflow } from "maligator:ffi/probe";\ntest("overflows in C", () => { probe_overflow(2147483647); });\n',
		);
		writeFileSync(
			path.join(ffiDirectory, "wait.test.mts"),
			'import { test } from "maligator:test";\nimport { probe_pause } from "maligator:ffi/probe";\ntest("waits in C", () => { probe_pause(); });\n',
		);
		if (providedCli === undefined) {
			// The probe's bounded CLI invocation should exercise the tests and
			// lockfile, even when CI starts with no sanitized runtime archives.
			console.log("step preparing native archives for the FFI probe");
			const environment = sanitizerTestEnvironment(process.platform, isolatedEnv);
			const runtimeDirectory = path.join(repositoryRoot, "runtime");
			const config = loadBuildConfig("ffi.build.mts", project);
			const startedAt = performance.now();
			ensureNativeArtifacts(
				resolveNativeBuildContext({
					runtimeDirectory,
					environment,
					toolchain: requireToolchain(
						nativeToolchainOptions(runtimeDirectory, { env: environment }),
					),
					features: buildDerivationFromConfig(config).features,
					onCacheEvent: ({ artifact, hit }) =>
						console.log(`step FFI probe ${artifact} cache ${hit ? "hit" : "miss"}`),
				}),
			);
			console.log(
				`step FFI probe archives ready in ${Math.round(performance.now() - startedAt)}ms`,
			);
		}
		const ffiArguments = [
			"ffi",
			"check",
			"--config",
			"ffi.build.mts",
			"--out",
			"ffi-probe/probe.lock.json",
			"--update",
			"--json",
		];
		const acceptedProbe = JSON.parse(
			invoke([...ffiArguments, "--probe", "ffi-probe/pass.test.mts"]),
		) as ProbedFfiCheckReport;
		if (
			!acceptedProbe.ok ||
			acceptedProbe.probe?.ok !== true ||
			(acceptedProbe.probe.summary?.passed ?? 0) === 0 ||
			!acceptedProbe.probe.stdout.includes("native probe note")
		)
			throw new Error(
				`native FFI probe did not accept its passing tests: ${JSON.stringify(acceptedProbe)}`,
			);
		copyFileSync(acceptedProbe.probe.report, path.join(reports, "ffi-probe-pass.json"));
		const ffiLock = path.join(ffiDirectory, "probe.lock.json");
		const acceptedLock = readFileSync(ffiLock, "utf8");
		const probeHeaderPath = path.join(ffiDirectory, "probe.h");
		const acceptedHeader = readFileSync(probeHeaderPath, "utf8");
		try {
			writeFileSync(
				probeHeaderPath,
				acceptedHeader.replace("((void (*)(void))0)", "((void (*)(void))1)"),
			);
			const drift = invokeCaptured([
				"ffi",
				"check",
				"--config",
				"ffi.build.mts",
				"--out",
				"ffi-probe/probe.lock.json",
				"--json",
			]);
			const checked = JSON.parse(drift.stdout) as FfiCheckReport;
			if (
				drift.status !== 1 ||
				!checked.libraries.some((library) =>
					library.changes.some(
						(change) => change.path === "declarations.macro PROBE_CALLBACK_BASE.body",
					),
				) ||
				readFileSync(ffiLock, "utf8") !== acceptedLock
			)
				throw new Error(
					`native FFI check missed a fixed pointer macro change: ${drift.stdout}`,
				);
		} finally {
			writeFileSync(probeHeaderPath, acceptedHeader);
		}
		for (const [file, timeout] of [
			["overflow", undefined],
			["wait", "2000"],
		] as const) {
			const outcome = invokeCaptured([
				...ffiArguments,
				"--probe",
				`ffi-probe/${file}.test.mts`,
				...(timeout === undefined ? [] : ["--probe-timeout", timeout]),
			]);
			const checked = JSON.parse(outcome.stdout) as ProbedFfiCheckReport;
			if (
				outcome.status !== 1 ||
				checked.probe?.ok !== false ||
				readFileSync(ffiLock, "utf8") !== acceptedLock
			)
				throw new Error(
					`native FFI ${file} probe did not preserve its accepted snapshot: ${JSON.stringify(checked)}`,
				);
			if (
				file === "overflow"
					? !/runtime error.*signed integer overflow/.test(checked.probe.stderr)
					: checked.probe.execution?.timedOut !== true ||
						checked.probe.execution.signal !== "SIGKILL" ||
						!checked.probe.stderr.includes("native wait entered")
			)
				throw new Error(
					`native FFI ${file} probe did not exercise its instrument: ${JSON.stringify(checked)}`,
				);
			copyFileSync(checked.probe.report, path.join(reports, `ffi-probe-${file}.json`));
		}
		console.log(
			"ok   native FFI probes checked sanitizer failures and blocking C deadlines without accepting failed snapshots",
		);

		const buildOutput = invoke(["build", "--verbose"]);
		if (!buildOutput.includes("selfhost-cli-app") || buildOutput.trim().includes("\n")) {
			throw new Error(`build did not report its output:\n${buildOutput}`);
		}
		console.log("ok   distributed compiler built the configured application");
		const cachedBuild = spawnSync(distributedCli, ["build", "--verbose"], {
			cwd: project,
			env: isolatedEnv,
			encoding: "utf-8",
			timeout: 180_000,
			killSignal: "SIGKILL",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (
			cachedBuild.status !== 0 ||
			cachedBuild.stdout !== buildOutput ||
			!cachedBuild.stderr.includes("Binary cache: hit")
		) {
			throw new Error(
				`cached build did not restore the linked binary:\n${cachedBuild.stdout}\n${cachedBuild.stderr}`,
			);
		}
		console.log("ok   distributed compiler restored the cached linked binary");

		await checkLargeInputs({
			cli: distributedCli,
			project,
			reports,
			environment: isolatedEnv,
			toolchainFreeEnvironment: { ...isolatedEnv, ...toolchainFreeEnv },
			invoke: invokeCaptured,
			invokeConcurrent,
			checkProfile,
			checkProfileCommands,
			waitForOutput,
		});

		const productionConfig = "production.build.mts";
		writeFileSync(
			path.join(project, productionConfig),
			`export default {
	entry: "production-entry.mts",
	outputName: "selfhost-cli-production",
	engine: { eval: true, regexp: true, intl: { enabled: false } },

};
`,
		);
		writeFileSync(
			path.join(project, "production-entry.mts"),
			`if (typeof globalThis.RegExp !== "function" || typeof globalThis.Intl !== "undefined") throw new Error("production engine feature mismatch");
console.log("selfhost-production RegExp=function Intl=undefined");
${readFileSync(path.join(project, fixture), "utf-8")}`,
		);
		const productionOutput = invoke([
			"build",
			"--production",
			"--config",
			productionConfig,
		]);
		const productionBinary = path.resolve(project, productionOutput.trim());
		if (!existsSync(productionBinary))
			throw new Error(`production build did not produce ${productionBinary}`);
		const productionRun = spawnSync(
			productionBinary,
			["production", "two words", "--flag"],
			{
				cwd: project,
				env: { ...isolatedEnv, ...toolchainFreeEnv },
				encoding: "utf-8",
				timeout: 30_000,
				killSignal: "SIGKILL",
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		writeFileSync(
			path.join(reports, "production-run.json"),
			`${JSON.stringify({ binary: productionBinary, sha256: createHash("sha256").update(readFileSync(productionBinary)).digest("hex"), pid: productionRun.pid, status: productionRun.status, signal: productionRun.signal, error: productionRun.error?.message, stdout: productionRun.stdout, stderr: productionRun.stderr }, null, 2)}\n`,
		);
		if (
			productionRun.error !== undefined ||
			productionRun.status !== 0 ||
			productionRun.signal !== null ||
			productionRun.stdout !==
				"selfhost-production RegExp=function Intl=undefined\nselfhost-cli production|two words|--flag\n"
		)
			throw new Error(
				`production application failed:\n${productionRun.stdout}\n${productionRun.stderr}`,
				{ cause: productionRun.error },
			);
		console.log(
			"ok   production build executed assets, eval, and forwarded arguments without a toolchain",
		);

		const runOutput = invoke(["run", "--", "alpha", "two words", "--flag"]);
		if (!runOutput.includes("selfhost-cli alpha|two words|--flag")) {
			throw new Error(`run did not forward arguments:\n${runOutput}`);
		}
		console.log(
			"ok   target materialized binary assets, executed eval, and forwarded arguments",
		);

		const expressRunOutput = invoke(["run", "--config", expressConfigPath]);
		if (!expressRunOutput.includes("EXPRESS_ASSETS_SMOKE static payload")) {
			throw new Error(
				`Express asset run did not complete its HTTP checks:\n${expressRunOutput}`,
			);
		}
		console.log(
			"ok   run served Express routes from an embedded directory read in place",
		);

		const expressWatcher = spawn(
			distributedCli,
			["dev", "--config", expressConfigPath, "--", "--serve"],
			{
				cwd: project,
				detached: process.platform !== "win32",
				env: isolatedEnv,
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let expressWatchOutput = "";
		expressWatcher.stdout.setEncoding("utf-8");
		expressWatcher.stderr.setEncoding("utf-8");
		expressWatcher.stdout.on("data", (chunk: string) => {
			expressWatchOutput += chunk;
		});
		expressWatcher.stderr.on("data", (chunk: string) => {
			expressWatchOutput += chunk;
		});
		const isolatedPublicAsset = path.join(
			project,
			expressFixturePath,
			"public/hello.txt",
		);
		let expressWatchExit: number | null | undefined;
		const expressOrigins = () =>
			[
				...expressWatchOutput.matchAll(
					/EXPRESS_ASSETS_READY (http:\/\/127\.0\.0\.1:\d+)/g,
				),
			].map((match) => match[1]!);
		const expectAsset = async (expected: string) => {
			const origins = expressOrigins();
			const origin = origins.at(-1);
			if (origin === undefined)
				throw new Error(`Express dev server did not publish an origin`);
			const response = await fetch(`${origin}/assets/hello.txt`, {
				signal: AbortSignal.timeout(5000),
			});
			if (response.status !== 200 || (await response.text()) !== expected) {
				throw new Error(`Express dev server did not serve ${JSON.stringify(expected)}`);
			}
		};
		try {
			await waitForOutput(() => expressWatchOutput, "EXPRESS_ASSETS_READY", 60_000);
			await expectAsset("static payload\n");
			writeFileSync(isolatedPublicAsset, "static payload updated\n");
			// Outside a build the application reads embedded files in place, so the edit
			// reaches the running server without a restart.
			await expectAsset("static payload updated\n");
			if (expressOrigins().length !== 1)
				throw new Error(`Express dev server restarted for an asset edit`);
		} finally {
			expressWatchExit = await stopDevelopmentChild(
				expressWatcher,
				() => expressWatchOutput,
			);
			copyFileSync(
				path.join(repositoryRoot, expressFixturePath, "public/hello.txt"),
				isolatedPublicAsset,
			);
		}
		if (expressWatchExit !== 0) {
			throw new Error(
				`Express watcher exited with ${expressWatchExit}:\n${expressWatchOutput}`,
			);
		}
		console.log("ok   dev served an edited asset without restarting Express");

		const expressBuildOutput = invoke(["build", "--config", expressConfigPath]);
		const expressBinary = path.resolve(project, expressBuildOutput.trim());
		if (!existsSync(expressBinary)) {
			throw new Error(`Express asset build did not produce ${expressBinary}`);
		}
		const isolatedPublicDirectory = path.dirname(isolatedPublicAsset);
		const hiddenPublicDirectory = `${isolatedPublicDirectory}.source-hidden`;
		const buildAssetTmp = path.join(project, "build-asset-tmp");
		mkdirSync(buildAssetTmp, { recursive: true });
		const expressBuiltRun = (() => {
			renameSync(isolatedPublicDirectory, hiddenPublicDirectory);
			try {
				return spawnSync(expressBinary, [], {
					cwd: project,
					env: { ...isolatedEnv, TMPDIR: buildAssetTmp },
					encoding: "utf-8",
					timeout: 30_000,
					killSignal: "SIGKILL",
				});
			} finally {
				renameSync(hiddenPublicDirectory, isolatedPublicDirectory);
			}
		})();
		if (
			expressBuiltRun.status !== 0 ||
			!expressBuiltRun.stdout.includes("EXPRESS_ASSETS_SMOKE static payload")
		) {
			throw new Error(
				`built Express asset application failed without its source assets:\n${expressBuiltRun.stdout}\n${expressBuiltRun.stderr}`,
			);
		}
		console.log(
			"ok   build embedded the Express public tree in a standalone application",
		);

		const expressTestOutput = invoke([
			"test",
			expressTestPath,
			"--config",
			expressConfigPath,
		]);
		if (
			!expressTestOutput.includes("assets-app.test.mjs") ||
			!expressTestOutput.includes("2 passed, 0 failed")
		) {
			throw new Error(
				`Express asset tests did not run inside the product test command:\n${expressTestOutput}`,
			);
		}
		console.log("ok   test exercised Express HTTP behavior with embedded assets");
	}

	unlinkSync(projectNodeModules);

	writeFileSync(
		path.join(project, "minimal-runner.test.mts"),
		`import { expect, test } from "maligator:test";

test("runs one assertion", () => {
	expect(1 + 1).toBe(2);
});
`,
	);
	const minimalTest = invokeCaptured(
		["test", "minimal-runner.test.mts"],
		toolchainFreeEnv,
	);
	if (
		minimalTest.signal !== null ||
		minimalTest.status !== 0 ||
		!minimalTest.stdout.includes("minimal-runner.test.mts") ||
		!minimalTest.stdout.includes("1 passed, 0 failed")
	) {
		throw new Error(
			`minimal explicit test did not complete normally: status=${minimalTest.status} signal=${minimalTest.signal}\n${minimalTest.stdout}\n${minimalTest.stderr}`,
		);
	}
	console.log("ok   test runner executes and reports a minimal explicit test");

	await checkPersistentTestWatch();
	await checkPersistentTestWatch(true);
	await checkPersistentTestWatch(false, true);
	await checkPersistentTestWatch(false, false, true);

	writeFileSync(path.join(project, "package.json"), `{"type":"module"}\n`);
	renameSync(
		path.join(project, "minimal-runner.test.mts"),
		path.join(project, "minimal-runner.test.ts"),
	);
	const esmTest = invokeCaptured(["test", "minimal-runner.test.ts"], toolchainFreeEnv);
	if (
		esmTest.signal !== null ||
		esmTest.status !== 0 ||
		!esmTest.stdout.includes("minimal-runner.test.ts") ||
		!esmTest.stdout.includes("1 passed, 0 failed")
	) {
		throw new Error(
			`standalone ESM test did not complete normally: status=${esmTest.status} signal=${esmTest.signal}\n${esmTest.stdout}\n${esmTest.stderr}`,
		);
	}
	console.log("ok   test runner executes a minimal test in a standalone ESM package");

	writeFileSync(
		path.join(project, "example.test.ts"),
		`import { beforeEach, expect, test } from "maligator:test";
import { basename, join } from "node:path";
import { createServer } from "node:http";

let value: string;
beforeEach(() => {
\tvalue = join("one", "two", "answer.ts");
});
test("interprets async tests with host dependencies", async () => {
\tawait expect(Promise.resolve(basename(value))).resolves.toBe("answer.ts");
\texpect(typeof Headers).toBe("function");
\texpect(new Headers({ "x-test": "yes" }).get("x-test")).toBe("yes");
\tconst server = createServer((_request, response) => {
\t\tresponse.setHeader("content-type", "application/json");
\t\tresponse.end(JSON.stringify({ answer: 42 }));
\t});
\tawait new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
\tconst address = server.address();
\tconst response = await fetch("http://127.0.0.1:" + address.port + "/answer");
\texpect(response.status).toBe(200);
\texpect(response.headers.get("content-type")).toBe("application/json");
\tawait expect(response.json()).resolves.toMatchObject({ answer: 42 });
\tawait new Promise((resolve) => server.close(resolve));
});
`,
	);
	const repeatedTestArgs = [
		"test",
		"example.test.ts",
		"--run",
		"interprets async",
		"--shuffle",
		"18492",
		"--repeat",
		"2",
	];
	const coldTestOutput = invoke(repeatedTestArgs, toolchainFreeEnv);
	if (
		!coldTestOutput.includes("Shuffle seed: 18492") ||
		!coldTestOutput.includes("2 passed, 0 failed") ||
		!coldTestOutput.includes("cache miss")
	) {
		throw new Error(`cold interpreted test run was not successful:\n${coldTestOutput}`);
	}
	const warmTestOutput = invoke(repeatedTestArgs, toolchainFreeEnv);
	if (
		!warmTestOutput.includes("Shuffle seed: 18492") ||
		!warmTestOutput.includes("2 passed, 0 failed") ||
		!warmTestOutput.includes("cache hit")
	) {
		throw new Error(`warm interpreted test run did not reuse wire:\n${warmTestOutput}`);
	}
	console.log(
		"ok   test interpreted TypeScript and node:path without an available native compiler",
	);

	const callableCommonjs = path.join(project, "node_modules", "callable-commonjs");
	mkdirSync(callableCommonjs, { recursive: true });
	writeFileSync(path.join(callableCommonjs, "package.json"), `{"main":"index.cjs"}\n`);
	writeFileSync(
		path.join(callableCommonjs, "index.cjs"),
		`module.exports = function callableCommonjs() { return 42; };\n`,
	);
	writeFileSync(
		path.join(project, "commonjs-default.test.ts"),
		`import callableCommonjs from "callable-commonjs";
import { expect, test } from "maligator:test";

test("CommonJS default exports remain callable", () => {
	expect(typeof callableCommonjs).toBe("function");
	expect(callableCommonjs()).toBe(42);
});
`,
	);
	const commonjsDefaultOutput = invoke(
		["test", "commonjs-default.test.ts"],
		toolchainFreeEnv,
	);
	if (!commonjsDefaultOutput.includes("1 passed, 0 failed")) {
		throw new Error(`CommonJS default import test failed:\n${commonjsDefaultOutput}`);
	}
	console.log("ok   test preserved callable CommonJS default exports");

	writeFileSync(
		path.join(project, "namespace.test.ts"),
		`import { expect, test } from "maligator:test";
import * as path from "node:path";
test("preserves namespace import semantics through fallback", () => {
\texpect(path.basename("/one/two.ts")).toBe("two.ts");
});
`,
	);
	const namespaceOutput = invoke(["test", "namespace.test.ts"], toolchainFreeEnv);
	if (!namespaceOutput.includes("1 passed, 0 failed")) {
		throw new Error(`namespace-import whole-image fallback failed:\n${namespaceOutput}`);
	}

	writeFileSync(
		path.join(project, "syntax.test.ts"),
		`import { test } from "maligator:test";\ntest("broken", () => {\n`,
	);
	const syntaxOutput = invokeFailure(["test", "syntax.test.ts"], toolchainFreeEnv);
	if (!syntaxOutput.includes("SyntaxError")) {
		throw new Error(`syntax failures were not categorized:\n${syntaxOutput}`);
	}

	writeFileSync(
		path.join(project, "module-load.test.ts"),
		`import { test } from "maligator:test";
throw new Error("module load sentinel");
test("unreachable", () => {});
`,
	);
	const moduleLoadOutput = invokeFailure(
		["test", "module-load.test.ts"],
		toolchainFreeEnv,
	);
	if (
		!moduleLoadOutput.includes("ModuleLoadError") ||
		!moduleLoadOutput.includes("module load sentinel")
	) {
		throw new Error(`module-load failures were not categorized:\n${moduleLoadOutput}`);
	}
	const containedModuleLoadOutput = invokeFailure(
		["test", "example.test.ts", "module-load.test.ts"],
		toolchainFreeEnv,
	);
	if (
		!containedModuleLoadOutput.includes("1 passed, 1 failed") ||
		!containedModuleLoadOutput.includes("example.test.ts")
	) {
		throw new Error(
			`an image module-load failure did not preserve healthy entries:\n${containedModuleLoadOutput}`,
		);
	}

	for (const [file, value] of [
		["hook-a.test.ts", "a"],
		["hook-b.test.ts", "b"],
	] as const) {
		writeFileSync(
			path.join(project, file),
			`import { beforeEach, expect, test } from "maligator:test";
beforeEach(() => {
\tglobalThis.__testImageHookOwner = ${JSON.stringify(value)};
});
test("keeps root hooks inside the file", () => {
\texpect(globalThis.__testImageHookOwner).toBe(${JSON.stringify(value)});
});
`,
		);
	}
	const hookBoundaryOutput = invoke(
		["test", "hook-a.test.ts", "hook-b.test.ts"],
		toolchainFreeEnv,
	);
	if (!hookBoundaryOutput.includes("2 passed, 0 failed")) {
		throw new Error(`test-image hooks crossed file boundaries:\n${hookBoundaryOutput}`);
	}

	writeFileSync(
		path.join(project, "assertion.test.ts"),
		`import { expect, test } from "maligator:test";
test("reports source positions", () => {
\tconst received = { status: 200 };
\texpect(received).toEqual({ status: 400 });
});
`,
	);
	const assertionOutput = invokeFailure(["test", "assertion.test.ts"], toolchainFreeEnv);
	if (
		!assertionOutput.includes("AssertionError") ||
		!assertionOutput.includes("assertion.test.ts:4")
	) {
		throw new Error(`assertion failures lost source diagnostics:\n${assertionOutput}`);
	}
	console.log(
		"ok   test isolated file hooks and categorized contained module/assertion failures",
	);
} finally {
	if (createdConfig) rmSync(configPath, { force: true });
}
progress.complete();
if (providedCli !== undefined) rmSync(root, { recursive: true, force: true });
