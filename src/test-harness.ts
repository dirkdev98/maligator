import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { assertSafeOutputName, resolveBuildConfig } from "./build-config.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { sanitizerMode } from "./build-flags.ts";
import { supportsRuntimeCompiler } from "./driver/pack.ts";
import { FIXTURE_PRIMORDIALS } from "./test-harness-defaults.ts";
import type {
	FixtureBuildMeasurement,
	FixtureBuildResponse,
} from "./test-harness-measurement.ts";
import { recordTestTelemetry } from "./test-telemetry.ts";
import { nativeRustTarget } from "./toolchain.ts";

/** Entry-point C drivers linked with a fixture's program; the default is the pack's own. */
export const HOST_MAIN = "runtime/host_main.c";
export const FIBER_MAIN = "runtime/fiber_test_main.c";
export const REACTOR_MAIN = "runtime/reactor_test_main.c";
export const NET_MAIN = "runtime/net_test_main.c";
export const HTTP_MAIN = "runtime/http_test_main.c";
export const HTTP2_MAIN = "runtime/http2_test_main.c";
export const SERVER_MAIN = "runtime/server_test_main.c";
export const ARGON2_MAIN = "runtime/argon2_test_main.c";
export const ENTROPY_MAIN = "runtime/entropy_test_main.c";
export const SECRET_BUFFER_MAIN = "runtime/secret_buffer_test_main.c";
/** Host entry with a one-worker, one-slot, deliberately-slow Argon2 pool. */
export const CRYPTO_START_FAILURE_MAIN = "runtime/crypto_start_failure_test_main.c";

/**
 * Collect at every safepoint + poison freed cells: GCs land while callbacks,
 * suspended fibers, and in-flight promise reactions are live, so a missed root
 * corrupts loudly. The near-universal second run for every native test.
 *
 * Compiled code can take a small cell without a safepoint. After some collections it does,
 * so that a field it leaves unwritten holds poison, and after others it collects there too.
 *
 * Runtime compilation (eval, Function, ShadowRealm) runs the embedded compiler,
 * where verifying the whole heap at each of its safepoints costs minutes per eval;
 * it collects every 1000 safepoints instead, as in the Test262 GC dimension.
 *
 * One GC helper still marks beside the collecting thread and the mutator, while the
 * binary leaves the rest of a shared runner to the tests beside it. Races among several
 * helpers stay with unstressed runs, including the GC suite's helper fixtures, which
 * Extended CI also runs under ThreadSanitizer.
 */
export const STRESS_ENV: NodeJS.ProcessEnv = {
	MAL_GC_STRESS: "1",
	MAL_GC_VERIFY: "1",
	MAL_GC_HELPERS: "1",
	MAL_EVAL_GC_STRESS_INTERVAL: "1000",
};

/**
 * Whether this host builds fixtures with `evalEnabled`: their pack carries the
 * runtime compiler, which the fixture build prepares under this same condition.
 */
export function buildsEvalFixtures(): boolean {
	return supportsRuntimeCompiler(
		nativeRustTarget(process.platform, process.arch),
		sanitizerMode(process.env),
	);
}

/** A fixture build request for the product runtime pack and compiler. */
export interface BuildOptions {
	/** Path to the JS/TS entry fixture. */
	fixture: string;
	/** Base name for the linked binary. */
	name: string;
	/** Native code (default) or the portable image run by the runtime's interpreter. */
	compiled?: boolean;
	/** Explicit entry parse goal for fixtures whose semantics are script-specific. */
	entryGoal?: "script" | "module";
	/** Initial Script goal strictness, strict by default; source directives still apply. */
	entryStrict?: boolean;
	/** C driver override. Programs that need the event loop use the host driver. */
	mainFile?: string;
	/** Artifact directory; defaults to process-scoped shared-cache work space. */
	outDir?: string;
	/** Include runtime eval / new Function. Defaults to the product pack setting. */
	evalEnabled?: boolean;
	/** Include the Realm surface. Defaults to the product pack setting. */
	realmsEnabled?: boolean;
	/** Include the Intl (ICU4X) surface. Defaults to true. */
	intlEnabled?: boolean;
	/** Languages besides English (engine.intl.languages). Defaults to "all". */
	intlLanguages?: "all" | Array<string>;
	/** Include the RegExp engine. Defaults to true. */
	regexpEnabled?: boolean;
	/** Include Temporal and its calendar/time-zone data. Defaults to the product pack setting. */
	temporalEnabled?: boolean;
	/** Compile the production profile recorder into this native fixture. */
	profileEnabled?: boolean;
	/** Optimize the whole program, as `maligator build` does. */
	production?: boolean;
	/** Where the link of a native fixture writes its map, on macOS only. */
	linkMap?: string;
	/** Leaves out the symbol table, as `maligator build` does. */
	stripped?: boolean;
	/** Select the collector's root policy for the fixture. */
	nativeStackRoots?: "precise" | "conservative";
	/**
	 * A fully resolved build config to build under. It wins over the flat engine
	 * fields, which otherwise describe the config.
	 */
	config?: ResolvedBuildConfig;
	/** Override the native build environment. */
	environment?: NodeJS.ProcessEnv;
}

export interface BuildNativeBinaryResult {
	readonly binaryPath: string;
	/** The runtime pack manifest selected for this fixture. */
	readonly pack: string;
}

/** The runner and image behind each portable launcher the harness returned. */
const portableRunners = new Map<string, { runner: string; image: string }>();

function shellQuoted(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * A portable image needs its runner, but tests spawn build outputs directly as
 * well as through `resolveHarnessExecutionInvocation`. An executable launcher
 * beside the image lets both work; `exec` keeps the runner's pid, signals, stdio
 * and exit status.
 */
function portableLauncher(image: string, runner: string): string {
	const launcher = `${image.slice(0, -".image".length)}.portable`;
	writeFileSync(
		launcher,
		`#!/bin/sh\nexec ${shellQuoted(runner)} ${shellQuoted(image)} "$@"\n`,
		{
			mode: 0o755,
		},
	);
	portableRunners.set(launcher, { runner, image });
	return launcher;
}

function fixtureBuildRequest(
	options: BuildOptions,
	product: "native" | "portable",
	measure = false,
) {
	if (options.entryGoal !== "script" && options.entryStrict !== undefined)
		throw new Error(`${options.fixture}: entryStrict applies only to the Script goal`);
	const scriptGoal =
		options.entryGoal === "script"
			? options.entryStrict === false
				? "sloppy"
				: "strict"
			: undefined;

	const config =
		options.config ??
		resolveBuildConfig({
			engine: {
				primordials: FIXTURE_PRIMORDIALS,
				eval: options.evalEnabled,
				realms: options.realmsEnabled,
				regexp: options.regexpEnabled,
				temporal: options.temporalEnabled,
				intl: {
					enabled: options.intlEnabled ?? true,
					languages: options.intlLanguages ?? "all",
				},
			},
		});
	// The host main adds nothing to the pack's own without realms.
	const hostMain =
		options.mainFile === undefined ||
		path.resolve(options.mainFile) === path.resolve(HOST_MAIN);
	const mainFile = !hostMain
		? options.mainFile
		: config.engine.realms === true
			? HOST_MAIN
			: undefined;
	const base = process.env.MAL_TEST_ARTIFACT_DIRECTORY ?? tmpdir();
	const outDir = options.outDir ?? mkdtempSync(path.join(base, "mal-native-fixture-"));
	mkdirSync(outDir, { recursive: true });
	const output = path.resolve(
		outDir,
		assertSafeOutputName(options.name, "native fixture name") +
			(product === "portable" ? ".image" : ""),
	);
	return {
		fixture: options.fixture,
		config,
		product,
		output,
		mainFile,
		scriptGoal,
		preciseRoots: options.nativeStackRoots === "precise",
		profileEnabled: options.profileEnabled,
		production: options.production,
		linkMap: options.linkMap,
		stripped: options.stripped,
		measure,
	};
}

type FixtureBuildRequest = ReturnType<typeof fixtureBuildRequest>;

function runFixtureCompiler(
	request: FixtureBuildRequest | Array<FixtureBuildRequest>,
	environment?: NodeJS.ProcessEnv,
) {
	const started = performance.now();
	const result = spawnSync(
		process.execPath,
		[path.join(import.meta.dirname, "test-harness-build.ts")],
		{
			env: { ...process.env, ...environment },
			input: JSON.stringify(request),
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
			timeout: 240_000,
		},
	);
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0) {
		const label = Array.isArray(request) ? "fixture build batch" : request.fixture;
		throw new Error(
			`${label}: ${result.stderr.trim() || result.signal || result.status}`,
		);
	}
	return { stdout: result.stdout, wallMs: performance.now() - started };
}

function fixtureBinary(
	{ fixture, output, product }: FixtureBuildRequest,
	{ runner }: FixtureBuildResponse,
): string {
	if (product === "portable" && runner === undefined)
		throw new Error(`${fixture}: portable build omitted its runner`);
	return runner === undefined ? output : portableLauncher(output, runner);
}

function fixtureBuild(
	options: BuildOptions,
	product: "native" | "portable",
	measure = false,
): { binaryPath: string; pack: string; build?: FixtureBuildMeasurement } {
	const request = fixtureBuildRequest(options, product, measure);
	const { stdout, wallMs } = runFixtureCompiler(request, options.environment);
	const response = JSON.parse(stdout) as FixtureBuildResponse;
	const { pack, measurement } = response;
	return {
		binaryPath: fixtureBinary(request, response),
		pack,
		...(measurement === undefined ? {} : { build: { ...measurement, wallMs } }),
	};
}

/** Compile and link a fixture into a runnable binary. Returns the target path. */
export function buildNativeBinary(options: BuildOptions): string {
	return fixtureBuild(options, options.compiled === false ? "portable" : "native")
		.binaryPath;
}

/** Build a fixture and return the compiler subprocess's trace and resource usage. */
export function buildMeasuredFixture(options: BuildOptions): {
	binaryPath: string;
	build: FixtureBuildMeasurement;
} {
	const { binaryPath, build } = fixtureBuild(
		options,
		options.compiled === false ? "portable" : "native",
		true,
	);
	if (build === undefined) throw new Error("fixture build omitted its measurements");
	return { binaryPath, build };
}

/** Compile a fixture and return the runtime pack selected for it. */
export function buildNativeBinaryResult(options: BuildOptions): BuildNativeBinaryResult {
	return fixtureBuild(options, options.compiled === false ? "portable" : "native");
}

export interface BackendPairResult {
	compiled: string;
	interpreted: string;
}

/** Builds a native executable and a portable image in separate fixture compilations. */
export function buildBackendPairFromOneProgramImage(
	options: Omit<BuildOptions, "compiled">,
): BackendPairResult {
	return {
		compiled: fixtureBuild(options, "native").binaryPath,
		interpreted: fixtureBuild(options, "portable").binaryPath,
	};
}

/** Shares compiler startup while building separate native and portable products for each fixture. */
export function buildBackendPairs(
	fixtures: ReadonlyArray<Pick<BuildOptions, "fixture" | "name">>,
	options: Omit<BuildOptions, "compiled" | "fixture" | "name">,
): Array<BackendPairResult> {
	const pairs = fixtures.map((fixture) => {
		const settings = { ...options, ...fixture };
		return [
			fixtureBuildRequest(settings, "native"),
			fixtureBuildRequest(settings, "portable"),
		] as const;
	});
	const requests = pairs.flat();
	const { stdout } = runFixtureCompiler(requests, options.environment);
	const responses = JSON.parse(stdout) as Array<FixtureBuildResponse>;
	if (responses.length !== requests.length)
		throw new Error("fixture build batch returned the wrong number of products");
	return pairs.map(([native, portable], index) => ({
		compiled: fixtureBinary(native, responses[index * 2]!),
		interpreted: fixtureBinary(portable, responses[index * 2 + 1]!),
	}));
}

interface HarnessExecutionInvocation {
	executable: string;
	args: ReadonlyArray<string>;
}

/**
 * The process that runs a target the harness returned. A portable target resolves
 * to its runner and image, skipping the launcher's shell.
 */
export function resolveHarnessExecutionInvocation(
	target: string,
): HarnessExecutionInvocation {
	const portable = portableRunners.get(target);
	return portable === undefined
		? { executable: target, args: [] }
		: { executable: portable.runner, args: [portable.image] };
}

export interface RunOptions {
	env?: NodeJS.ProcessEnv;
	timeoutMs?: number;
	cwd?: string;
}

export function scaledNativeRunTimeoutMs(
	timeoutMs = 20000,
	env: NodeJS.ProcessEnv = process.env,
): number {
	const sanitizerMultiplier =
		env.MAL_ASAN === "1" || env.MAL_UBSAN === "1" || env.MAL_TSAN === "1" ? 3 : 1;
	const gcStressMultiplier = env.MAL_GC_STRESS === "1" ? 3 : 1;
	return timeoutMs * sanitizerMultiplier * gcStressMultiplier;
}

/** An error carrying the child's captured streams, so a failing test shows them. */
class RunError extends Error {
	stdout: string;
	stderr: string;

	constructor(message: string, stdout: string, stderr: string) {
		super(
			stderr.trim()
				? `${message}\n${stdout.trim()}\n${stderr.trim()}`
				: `${message}\n${stdout.trim()}`,
		);
		Object.defineProperty(this, "name", { value: "RunError", configurable: true });
		this.stdout = stdout;
		this.stderr = stderr;
	}
}

/**
 * Run a built binary to completion and return its stdout. Throws {@link RunError}
 * (with both streams) on a non-zero exit, timeout, or spawn failure.
 */
export function runToStdout(binary: string, options: RunOptions = {}): string {
	const env = { ...process.env, ...options.env };
	const invocation = resolveHarnessExecutionInvocation(binary);
	const timeout = scaledNativeRunTimeoutMs(options.timeoutMs, env);
	const startedAtMs = Date.now();
	const startedAt = performance.now();
	try {
		return execFileSync(invocation.executable, invocation.args, {
			env,
			cwd: options.cwd,
			encoding: "utf-8",
			timeout,
		});
	} catch (error) {
		const e = error as NodeJS.ErrnoException & {
			stdout?: string;
			stderr?: string;
			status?: number | null;
			signal?: NodeJS.Signals | null;
		};
		const reason =
			e.code === "ETIMEDOUT"
				? `timed out after ${timeout}ms`
				: e.signal
					? `terminated by ${e.signal}`
					: e.status !== undefined && e.status !== null
						? `exited with status ${e.status}`
						: `could not start (${e.code ?? "unknown error"})`;
		const message = `native binary ${reason}: ${binary}`;
		// A job deadline can stop Vitest before its final failure summary is printed.
		process.stderr.write(`[native] ${message}\n`);
		throw new RunError(message, e.stdout ?? "", e.stderr ?? "");
	} finally {
		recordTestTelemetry({
			phase: "execute",
			label: binary,
			startedAtMs,
			durationMs: performance.now() - startedAt,
		});
	}
}

/** Non-empty, trimmed lines of `stdout`. */
function nonEmptyLines(stdout: string): Array<string> {
	return stdout
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
}

/**
 * Assert a `<tag> PASS N/N` line with N === N (the fiber/reactor/net/http/gc
 * driver protocol). Returns the count for logging. Throws on mismatch.
 */
export function assertPassLine(stdout: string, tag: string): number {
	const match = stdout.match(new RegExp(`${tag} PASS (\\d+)/(\\d+)`));
	if (!match || match[1] !== match[2] || Number(match[2]) === 0) {
		throw new Error(`${tag}: expected a full "PASS N/N" line, got:\n${stdout.trim()}`);
	}
	return Number(match[2]);
}

/**
 * Assert the fixture's own `RESULT N/N` reports a full pass with no `FAIL:` lines
 * (the web-globals / URL fixture protocol). Throws with the failures on mismatch.
 */
export function assertResultPass(stdout: string): string {
	const lines = nonEmptyLines(stdout);
	const failures = lines.filter((l) => l.startsWith("FAIL:"));
	const result = lines.find((l) => l.startsWith("RESULT "));
	const m = result?.match(/RESULT (\d+)\/(\d+)/) ?? null;
	const ok = failures.length === 0 && m !== null && m[1] === m[2] && Number(m[2]) > 0;
	if (!ok) {
		const detail = [...failures, `result line: ${result ?? "(none)"}`].join("\n  ");
		throw new Error(`expected a clean RESULT line, got:\n  ${detail}`);
	}
	return result!;
}

/** Assert stdout's non-empty lines match `expected` exactly, in order. */
export function assertExactLines(stdout: string, expected: Array<string>): void {
	const lines = nonEmptyLines(stdout);
	const ok = lines.length === expected.length && lines.every((l, i) => l === expected[i]);
	if (!ok) {
		throw new Error(
			`stdout line mismatch:\n  got: ${JSON.stringify(lines)}\n  exp: ${JSON.stringify(expected)}`,
		);
	}
}

/**
 * Spawn a server binary and resolve its ephemeral port from the first `PORT <n>`
 * line it prints. Rejects on early exit or timeout. The caller drives it with
 * `fetch` and must `child.kill()` when done (use {@link withServer}).
 */
export function waitForPort(
	child: ChildProcess,
	timeoutMs = scaledNativeRunTimeoutMs(),
): Promise<number> {
	return new Promise((resolve, reject) => {
		let buf = "";
		const timer = setTimeout(
			() => reject(new Error("timeout waiting for PORT")),
			timeoutMs,
		);
		child.stdout?.on("data", (d: Buffer) => {
			buf += d.toString();
			const m = buf.match(/PORT (\d+)/);
			if (m) {
				clearTimeout(timer);
				resolve(Number(m[1]));
			}
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			reject(new Error(`server exited early (code ${code})`));
		});
	});
}

/** Capture exit immediately so a later bounded wait cannot miss a fast child. */
export function captureChildExit(child: ChildProcess): Promise<number | null> {
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", resolve);
	});
}

/** Start the timeout only when the caller expects the captured child to exit. */
export async function waitForChildExit(
	exit: Promise<number | null>,
	timeoutMs = 15000,
): Promise<number | null> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			exit,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error("server did not exit")), timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/**
 * Spawn a server binary, wait for its port, run `body(baseUrl)`, and always kill
 * the child. Captures stderr and attaches it to a failure from `body`.
 */
export async function withServer<T>(
	binary: string,
	env: NodeJS.ProcessEnv,
	body: (baseUrl: string) => Promise<T>,
): Promise<T> {
	const invocation = resolveHarnessExecutionInvocation(binary);
	const childEnv = { ...process.env, ...env };
	const child = spawn(invocation.executable, invocation.args, {
		stdio: ["ignore", "pipe", "pipe"],
		env: childEnv,
	});
	let stderr = "";
	child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
	try {
		const port = await waitForPort(child, scaledNativeRunTimeoutMs(undefined, childEnv));
		return await body(`http://127.0.0.1:${port}`);
	} catch (error) {
		throw new RunError(`server test failed: ${(error as Error).message}`, "", stderr);
	} finally {
		child.kill("SIGKILL");
	}
}
