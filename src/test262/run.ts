import { spawn } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { constants } from "node:os";
import * as path from "node:path";
import { Worker } from "node:worker_threads";
import { isCompileError } from "../compiler/diagnostics.ts";
import { SCRIPT_MODULE_PREFIX } from "../compiler/graph.ts";
import { portableImageCode } from "../compiler/portable.ts";
import { VerificationError } from "../compiler/verify-ssa.ts";
import { build } from "../driver/build.ts";
import type { BuildSession } from "../driver/build.ts";
import type { EngineSelection } from "../driver/image/installers.ts";
import { LinkerUnavailable } from "../driver/linker.ts";
import type { ProductKind } from "../driver/protocol.ts";
import { Trace } from "../driver/trace.ts";
import { runnerForImage } from "../runtime-pack/runner.ts";
import type { PreparedRunner } from "../runtime-pack/runner.ts";
import { test262LoadInputs } from "./cache.ts";
import type { Test262Measurements } from "./inventory.ts";
import { test262MainAgentCanBlock, test262ScriptStrictness } from "./policy.ts";
import type { Test262Variant } from "./policy.ts";
import type { Test262CaseOutcome, Test262Participant } from "./queue.ts";
import { planTest262SharedHelpers } from "./shared-helper-plan.ts";
import type { Test262Input } from "./types.ts";
import {
	test262BuildFailureObservation,
	test262BuiltObservation,
	test262ExecutionObservation,
} from "./verdict.ts";
import type { Test262BuildFailure, Test262Execution } from "./verdict.ts";

/**
 * One invocation's layout under `scratch`: the harness copies in `harness/`, a
 * directory per case in `cases/`, the compiler store in `store/`, and the shared
 * `package.json` and `start.mjs` every case entry imports.
 */
export interface Test262RunOptions {
	corpus: string;
	scratch: string;
	pack: string;
	runner?: PreparedRunner;
	product: ProductKind;
	timeoutMs: number;
	/** Wrap each execution in `/usr/bin/time -l` to record its peak RSS (Darwin). */
	measure: boolean;
}

/** `directory` is unique per key, so no case shares an entry, output or product key. */
export interface Test262Work {
	file: Test262Input;
	variant: Test262Variant;
	directory: string;
}

/** What a case worker posts: once when the build finishes, then the outcome. */
export type Test262WorkerMessage =
	| { compiled: true }
	| { outcome: Test262CaseOutcome<Test262Measurements> };

/** The full language surface, as the conformance pack installs it, with runtime eval. */
const RUNTIME_EVAL_ENGINE: EngineSelection = {
	eval: true,
	regexp: true,
	temporal: true,
	intl: { enabled: true, features: [], languages: "all" },
};

const OUTPUT_LIMIT_BYTES = 1024 * 1024;
const STDERR_RETAINED_BYTES = 4096;

/** Writes the invocation's shared inputs before any worker starts. */
export function prepareTest262Scratch(corpus: string, scratch: string): void {
	mkdirSync(path.join(scratch, "cases"), { recursive: true });
	// Includes name paths below harness/, such as sm/assertThrowsValue.js.
	cpSync(path.join(corpus, "harness"), path.join(scratch, "harness"), {
		recursive: true,
		filter: (source) => source.endsWith(".js") || statSync(source).isDirectory(),
	});
	writeFileSync(path.join(scratch, "package.json"), '{"type":"module"}');
	writeFileSync(path.join(scratch, "start.mjs"), "__maligatorTest262Start();");
}

function stageTest(
	options: Test262RunOptions,
	{ file, variant, directory }: Test262Work,
) {
	const test = path.join(options.corpus, file.path);
	const [input] = test262LoadInputs(options.corpus, [file]);
	const scriptGoals: Record<string, "sloppy" | "strict"> = {};
	if (!file.frontmatter.flags?.includes("module"))
		scriptGoals[test] = test262ScriptStrictness(file, variant) ? "strict" : "sloppy";
	const negative = file.frontmatter.negative;
	// Early errors belong to the test's own parse or module graph. Building harness
	// scripts here would let an independent harness diagnostic change the verdict.
	if (negative && negative.phase !== "runtime")
		return {
			entry: test,
			test: file.path,
			scriptGoals,
			staged: new Set<string>(),
			harness: new Set<string>(),
		};
	const plan = planTest262SharedHelpers(input!, (name) =>
		readFileSync(path.join(options.scratch, "harness", name), "utf8"),
	);
	const harness = new Set<string>();
	const imports = plan.helpers.map(({ id }) => {
		const helper = path.join(options.scratch, "harness", id);
		harness.add(fileId(options, helper));
		scriptGoals[helper] = "sloppy";
		return `import ${JSON.stringify(path.relative(directory, helper))};`;
	});
	// Test262 may compute its fixture specifiers. An untaken import registers
	// each sibling fixture in the image without evaluating it as a harness file.
	const fixtures = file.frontmatter.features?.includes("dynamic-import")
		? readdirSync(path.dirname(test))
				.filter((name) => name.endsWith("_FIXTURE.js"))
				.sort()
				.map((name) => {
					const relative = path.relative(directory, path.join(path.dirname(test), name));
					return `if (false) import(${JSON.stringify(relative)});`;
				})
		: [];
	const entry = path.join(directory, "entry.mjs");
	const start = path.join(options.scratch, "start.mjs");
	writeFileSync(
		entry,
		[
			...imports,
			`import ${JSON.stringify(path.relative(directory, start))};`,
			`import ${JSON.stringify(path.relative(directory, test))};`,
			...fixtures,
		].join("\n"),
	);
	return {
		entry,
		test: fileId(options, test),
		scriptGoals,
		staged: new Set([fileId(options, entry), fileId(options, start)]),
		harness,
	};
}

/**
 * The name a build's diagnostics and families give `file`: its path from the build's
 * package root, which for a staged entry is the scratch directory and its
 * `package.json`.
 */
function fileId(options: Test262RunOptions, file: string): string {
	return path.relative(options.scratch, file).split(path.sep).join("/");
}

const signalNames = new Map(
	Object.entries(constants.signals).map(([name, number]) => [number, name]),
);

/** Splits `/usr/bin/time -l` output from the program's stderr. */
function timeReport(stderr: string, exitCode: number | null) {
	const lines = stderr.split("\n");
	const start = lines.findLastIndex((line) => /^\s+[\d.]+ real\s/.test(line));
	if (start === -1) return { stderr, exitCode };
	const abnormal = lines[start - 1] === "time: command terminated abnormally";
	const rss = lines
		.slice(start)
		.map((line) => /^\s*(\d+)\s+maximum resident set size$/.exec(line)?.[1])
		.find((value) => value !== undefined);
	const signal =
		abnormal && exitCode !== null && exitCode > 128
			? signalNames.get(exitCode - 128)
			: undefined;
	return {
		stderr: lines.slice(0, abnormal ? start - 1 : start).join("\n"),
		exitCode: signal === undefined ? exitCode : null,
		...(signal === undefined ? {} : { signal }),
		...(rss === undefined ? {} : { peakRssBytes: Number(rss) }),
	};
}

type Spawned =
	| { kind: "ran"; execution: Test262Execution; runMs: number; peakRssBytes?: number }
	| { kind: "infrastructure"; cause: "spawn-error" | "external-kill"; detail: string }
	| { kind: "unavailable"; detail: string };

/**
 * Runs one case in its own process group, so a deadline kill reaches everything the
 * case started. A SIGKILL the runner did not send is reported as an infrastructure
 * fault, never as the case's crash.
 */
function execute(
	command: string,
	args: ReadonlyArray<string>,
	env: NodeJS.ProcessEnv,
	timeoutMs: number,
	measure: boolean,
): Promise<Spawned> {
	const started = performance.now();
	return new Promise((resolve) => {
		const child = spawn(
			measure ? "/usr/bin/time" : command,
			measure ? ["-l", command, ...args] : args,
			{ env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
		);
		let killed: "deadline" | "output" | undefined;
		const stdout: Array<Buffer> = [];
		const stderr: Array<Buffer> = [];
		let bytes = 0;
		const kill = (reason: "deadline" | "output") => {
			if (killed !== undefined) return;
			killed = reason;
			try {
				process.kill(-child.pid!, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		};
		const timer = setTimeout(() => kill("deadline"), timeoutMs);
		const collect = (chunks: Array<Buffer>) => (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > OUTPUT_LIMIT_BYTES) kill("output");
			else chunks.push(chunk);
		};
		child.stdout.on("data", collect(stdout));
		child.stderr.on("data", collect(stderr));
		child.on("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(timer);
			resolve(
				error.code === "EAGAIN" || error.code === "ENOMEM"
					? { kind: "infrastructure", cause: "spawn-error", detail: error.message }
					: { kind: "unavailable", detail: error.message },
			);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			const runMs = performance.now() - started;
			if (signal === "SIGKILL" && killed === undefined) {
				resolve({
					kind: "infrastructure",
					cause: "external-kill",
					detail: "SIGKILL the runner did not send",
				});
				return;
			}
			const measured = measure
				? timeReport(Buffer.concat(stderr).toString("utf8"), code)
				: { stderr: Buffer.concat(stderr).toString("utf8"), exitCode: code };
			const caught = "signal" in measured ? measured.signal : (signal ?? undefined);
			resolve({
				kind: "ran",
				runMs,
				...("peakRssBytes" in measured && measured.peakRssBytes !== undefined
					? { peakRssBytes: measured.peakRssBytes }
					: {}),
				execution: {
					stdout: Buffer.concat(stdout).toString("utf8"),
					stderr: measured.stderr,
					exitCode: measured.exitCode,
					...(killed === "deadline" ? { timedOut: true } : {}),
					...(killed === "output" ? { outputLimitExceeded: true } : {}),
					...(killed === undefined && caught !== undefined ? { signal: caught } : {}),
				},
			});
		});
	});
}

/**
 * Splits the listed families into the test's own and those of its harness includes.
 * Only a build that lists its families has any, so unmeasured runs report none.
 */
function familyMeasurements(trace: Trace, harness: ReadonlySet<string>) {
	if (trace.families.length === 0) return {};
	let emitted = 0;
	let helper = 0;
	let helperEmitted = 0;
	let objectBytes = 0;
	let helperObjectBytes = 0;
	for (const family of trace.families) {
		const fromHelper = harness.has(family.id.slice(0, family.id.lastIndexOf("#")));
		objectBytes += family.objectSize;
		if (family.action === "emitted") emitted++;
		if (fromHelper) {
			helper++;
			helperObjectBytes += family.objectSize;
			if (family.action === "emitted") helperEmitted++;
		}
	}
	return {
		families: { total: trace.families.length, emitted, helper, helperEmitted },
		objectBytes,
		helperObjectBytes,
	};
}

function retainedStderr(stderr: string): { stderr?: string } {
	const trimmed = stderr.trim();
	return trimmed === "" ? {} : { stderr: trimmed.slice(0, STDERR_RETAINED_BYTES) };
}

/** Stages, builds, runs and classifies one case variant inside a worker's session. */
export async function observeTest262Case(
	options: Test262RunOptions,
	work: Test262Work,
	session: BuildSession,
	compiled: () => void,
): Promise<Test262CaseOutcome<Test262Measurements>> {
	const { file } = work;
	const started = performance.now();
	mkdirSync(work.directory, { recursive: true });
	let staged: ReturnType<typeof stageTest>;
	try {
		staged = stageTest(options, work);
	} catch (error) {
		compiled();
		return {
			kind: "observed",
			observation: {
				verdict: "HARNESS_ERROR",
				layer: "harness",
				reason: `staging failed: ${error instanceof Error ? error.message : String(error)}`,
			},
		};
	}
	const stageMs = performance.now() - started;
	const output = path.join(work.directory, "program");
	const trace = new Trace();
	let failure: Test262BuildFailure | undefined;
	const compileStarted = performance.now();
	try {
		await build(
			{
				entry: staged.entry,
				scriptGoals: staged.scriptGoals,
				output,
				product: options.product,
				primordials: "mutable",
				realms: true,
				engine: RUNTIME_EVAL_ENGINE,
				pack: options.pack,
				// Native code totals count listed families; portable images carry their own.
				...(options.product === "native" || options.measure
					? { listFamilies: true }
					: {}),
				store: path.join(options.scratch, "store"),
				persistence: "full",
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
			},
			trace,
			session,
		);
	} catch (error) {
		const message =
			error instanceof Error ? (error.stack ?? error.message) : String(error);
		failure =
			error instanceof VerificationError
				? { kind: "verifier", message: error.message }
				: isCompileError(error)
					? {
							kind: "diagnostics",
							diagnostics: error.diagnostics,
							message: error.message,
						}
					: error instanceof LinkerUnavailable
						? { kind: "linker-unavailable", message: error.message }
						: { kind: "exception", message, ...stageOf(trace) };
	}
	compiled();
	const compileMs = performance.now() - compileStarted;
	// Harness includes are Script-goal files, so their module ids carry the script prefix.
	const families = familyMeasurements(
		trace,
		new Set([...staged.harness].map((helper) => `${SCRIPT_MODULE_PREFIX}${helper}`)),
	);
	if (failure !== undefined) {
		const observation = test262BuildFailureObservation(
			file,
			failure,
			staged.staged,
			staged.test,
		);
		const inHarness =
			failure.kind === "diagnostics" &&
			failure.diagnostics.some(({ file: diagnosed }) => staged.harness.has(diagnosed));
		return {
			kind: "observed",
			observation:
				inHarness && observation.verdict !== "HARNESS_ERROR"
					? { ...observation, layer: "harness" }
					: observation,
			measurements: { stageMs, compileMs, ...families },
			// A compiler exception may leave the build session inconsistent.
			...(failure.kind === "exception" ? { recycle: true } : {}),
		};
	}
	const image = options.product === "portable" ? readFileSync(output) : undefined;
	const imageBytes = image?.byteLength ?? statSync(output).size;
	const measurements = {
		stageMs,
		compileMs,
		imageBytes,
		...families,
		code:
			image !== undefined
				? portableImageCode(image)
				: { functionCount: trace.families.length, instructionCount: 0 },
	};
	const built = test262BuiltObservation(file);
	if (built !== undefined) return { kind: "observed", observation: built, measurements };

	let executable = output;
	if (options.runner && image) {
		try {
			executable = runnerForImage(options.runner, image);
		} catch (error) {
			return {
				kind: "observed",
				observation: {
					verdict: "HARNESS_ERROR",
					layer: "link",
					reason: `runner selection failed: ${error instanceof Error ? error.message : String(error)}`,
				},
				measurements,
			};
		}
	}
	const env: NodeJS.ProcessEnv = { ...process.env };
	if (test262MainAgentCanBlock(file)) delete env.MAL_TEST262_CANNOT_BLOCK;
	else env.MAL_TEST262_CANNOT_BLOCK = "1";
	const spawned = await execute(
		executable,
		image === undefined ? [] : [output],
		env,
		options.timeoutMs,
		options.measure,
	);
	if (spawned.kind === "infrastructure") return spawned;
	if (spawned.kind === "unavailable")
		return {
			kind: "observed",
			observation: {
				verdict: "HARNESS_ERROR",
				layer: "harness",
				reason: `could not start the case: ${spawned.detail}`,
			},
			measurements,
		};
	const observation = test262ExecutionObservation(file, spawned.execution);
	return {
		kind: "observed",
		observation:
			observation.verdict === "PASSED"
				? observation
				: {
						...observation,
						...retainedStderr(spawned.execution.stderr),
						...(spawned.execution.exitCode === null
							? {}
							: { exitCode: spawned.execution.exitCode }),
					},
		measurements: {
			...measurements,
			runMs: spawned.runMs,
			...(spawned.peakRssBytes === undefined
				? {}
				: { peakRssBytes: spawned.peakRssBytes }),
		},
	};
}

/** The innermost driver stage the exception left, when it left one. */
function stageOf(trace: Trace): { stage?: string } {
	const stage = trace.stages.at(-1)?.name;
	return stage === undefined ? {} : { stage };
}

/**
 * Starts a case worker thread with its own build session. A thread that dies resolves
 * its pending case as a lost worker, so the queue decides whether to rerun it.
 */
export function startTest262Worker(
	options: Test262RunOptions,
): Test262Participant<Test262Work, Test262Measurements> {
	const worker = new Worker(new URL("./worker.ts", import.meta.url), {
		workerData: options,
	});
	let pending:
		| {
				resolve: (outcome: Test262CaseOutcome<Test262Measurements>) => void;
				compiled: () => void;
		  }
		| undefined;
	let lostDetail: string | undefined;
	const lose = (detail: string) => {
		lostDetail ??= detail;
		const waiting = pending;
		pending = undefined;
		waiting?.resolve({
			kind: "infrastructure",
			cause: "worker-lost",
			detail: lostDetail,
		});
	};
	worker.on("message", (message: Test262WorkerMessage) => {
		if ("compiled" in message) pending?.compiled();
		else {
			const waiting = pending;
			pending = undefined;
			waiting?.resolve(message.outcome);
		}
	});
	worker.on("error", (error: Error) => lose(error.stack ?? error.message));
	worker.on("exit", (code) => lose(`worker exited with status ${code}`));
	return {
		run(item, compiled) {
			if (lostDetail !== undefined)
				return Promise.resolve({
					kind: "infrastructure",
					cause: "worker-lost",
					detail: lostDetail,
				});
			return new Promise((resolve) => {
				pending = { resolve, compiled };
				worker.postMessage(item);
			});
		},
		async terminate() {
			lostDetail ??= "terminated by the runner";
			await worker.terminate();
		},
	};
}
