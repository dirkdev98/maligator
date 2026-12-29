import { spawn } from "node:child_process";
import { hash, randomInt } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import {
	ApplicationBuildError,
	applicationTarget,
	locatePack,
	printApplicationBuildSummary,
	reportWatchedFailure,
	residentStore,
	WatchedFfi,
	withApplicationBuildErrors,
} from "./application-build.ts";
import type { ApplicationBuildContext } from "./application-build.ts";
import { CommandProducers } from "./asset-producers.ts";
import { projectAliases } from "./build-config-values.ts";
import {
	createCacheArtifactScope,
	discardPrograms,
	releaseCacheArtifactScope,
	withCacheArtifactScope,
} from "./cache-management.ts";
import type { CacheArtifactScope } from "./cache-management.ts";
import { maligatorBuildDirectory, maligatorCacheDirectory } from "./cache-root.ts";
import type { TestCommand } from "./cli.ts";
import type { BuildOptions, BuildSession } from "./driver/build.ts";
import { executionTarget, resolveExecution } from "./platform/execution.ts";
import {
	atProcessEnd,
	removeAtProcessEnd,
	removeBeforeProcessEnd,
} from "./process-scratch.ts";
import { discoverTestFiles } from "./testing/discovery.ts";
import type { TestFailure, TestRunResult } from "./testing/protocol.ts";
import { scheduleTestJobs } from "./testing/scheduler.ts";

interface TestRequest extends ApplicationBuildContext {
	readonly command: TestCommand;
	readonly probe?: TestProbe;
}

export interface TestSummary {
	readonly passed: number;
	readonly failed: number;
	readonly skipped: number;
	readonly todo: number;
	readonly failedFiles: ReadonlySet<string>;
}

/**
 * Observes one run whose test executable gets a deadline of its own, since a blocking C
 * call never returns to the test runner's timers, and whose output the caller keeps.
 */
export interface TestProbe {
	readonly timeoutMs: number;
	readonly stdout: (text: string) => void;
	readonly stderr: (text: string) => void;
	/** The executable, and every file its build read or looked for. */
	readonly onBuilt: (
		executable: string,
		sources: Iterable<{ readonly path: string; readonly digest: string | null }>,
	) => void;
	readonly onExit: (outcome: {
		readonly status?: number;
		readonly signal?: NodeJS.Signals;
		readonly timedOut?: true;
		readonly durationMs: number;
	}) => void;
	readonly onSummary: (summary: TestSummary) => void;
}

interface TestProduct {
	readonly options: Omit<BuildOptions, "schedule">;
	readonly resultFile: string;
	/** The test files it runs, relative to the project. */
	readonly files: ReadonlyArray<string>;
}

interface TestProgram extends Pick<TestProduct, "resultFile" | "files"> {
	readonly executable: string;
}

function sourceForTests(
	directory: string,
	root: string,
	files: ReadonlyArray<string>,
): string {
	// Dynamic imports keep registrations inside each file's implicit suite.
	const imports = files.map((file) => {
		const relative = path.relative(directory, file);
		const specifier = `./${relative.split(path.sep).map(encodeURIComponent).join("/")}`;
		return `if (!bail || failures.length === 0) {
			const file = ${JSON.stringify(path.relative(root, file))};
			loading = file;
			__beginFile(file);
			try {
				await import(${JSON.stringify(specifier)});
			} catch (error) {
				failures.push({ file, message: error?.stack ?? String(error) });
			} finally {
				__endFile();
				loading = undefined;
			}
		}`;
	});
	return `import { __beginFile, __endFile, __run } from "maligator:test";
import { execution } from "maligator:process";
import { writeFileSync } from "node:fs";
import process from "node:process";
const resultFile = process.env.MALIGATOR_TEST_RESULT;
const { bail, nameFilter, repeat, shuffleSeed, timeoutMs } = execution.options;
const failures = [];
const events = [];
let loading;
let reported = false;
process.on("exit", (code) => {
	if (reported) return;
	const count = (type) => events.filter((event) => event.type === type).length;
	const last = events.findLast((event) => event.file !== undefined);
	const name = last?.type === "test-start" ? last.name : undefined;
	failures.push({
		file: loading ?? last?.file ?? ${JSON.stringify(path.relative(root, files[0]!))},
		message: \`the test program ended with exit code \${code} \${name === undefined ? "before its tests were done" : \`during "\${name}"\`}; the tests after it did not run\`,
	});
	writeFileSync(resultFile, JSON.stringify({
		result: {
			events, files: [], passed: count("test-pass"), failed: count("test-fail"),
			skipped: count("test-skip"), todo: count("test-todo"),
		},
		failures,
	}));
});
${imports.join("\n")}
const result = bail && failures.length > 0
	? { events: [], files: [], passed: 0, failed: 0, skipped: 0, todo: 0 }
	: await __run({ bail, repeat, timeoutMs, nameFilter: nameFilter ?? undefined, shuffleSeed: shuffleSeed ?? undefined, onEvent: (event) => events.push(event) });
reported = true;
writeFileSync(resultFile, JSON.stringify({ result, failures }));
if (result.passed + result.failed + result.skipped + result.todo + failures.length > 0)
	process.exit(result.failed + failures.length > 0 ? 1 : process.exitCode ?? 0);
`;
}

interface TestReport {
	readonly result: TestRunResult;
	readonly failures: ReadonlyArray<{ file: string; message: string }>;
}

async function executeTests(
	{ executable, resultFile, files }: TestProgram,
	request: TestRequest,
	abort: AbortSignal,
): Promise<TestReport> {
	const { probe } = request;
	rmSync(resultFile, { force: true });
	const startedAt = performance.now();
	const child = spawn(executable, {
		detached: true,
		cwd: request.projectRoot,
		env: { ...request.environment, MALIGATOR_TEST_RESULT: resultFile },
		stdio: probe === undefined ? "inherit" : ["ignore", "pipe", "pipe"],
	});
	const stop = () => {
		if (child.pid === undefined) return;
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	};
	const ended = atProcessEnd(stop);
	abort.addEventListener("abort", stop, { once: true });
	if (abort.aborted) stop();
	let timedOut = false;
	const deadline =
		probe &&
		setTimeout(() => {
			timedOut = true;
			stop();
		}, probe.timeoutMs);
	if (probe !== undefined) {
		child.stdout!.setEncoding("utf8").on("data", probe.stdout);
		child.stderr!.setEncoding("utf8").on("data", probe.stderr);
	}
	try {
		const status = await new Promise<number | NodeJS.Signals>((resolve, reject) => {
			child.once("error", reject);
			// A probe's output is complete only once its pipes close.
			child.once(probe === undefined ? "exit" : "close", (code, signal) => {
				probe?.onExit({
					...(code === null ? {} : { status: code }),
					...(signal === null ? {} : { signal }),
					...(timedOut ? { timedOut } : {}),
					durationMs: performance.now() - startedAt,
				});
				if (timedOut)
					reject(
						new ApplicationBuildError(
							`test executable did not end within ${probe!.timeoutMs} ms`,
						),
					);
				else resolve(code ?? signal!);
			});
		});
		if (!existsSync(resultFile)) {
			const message = `test executable exited with ${typeof status === "string" ? "signal" : "code"} ${status} before reporting results`;
			if (probe !== undefined || abort.aborted) throw new ApplicationBuildError(message);
			return unreportedResults(files, message);
		}
		const report = JSON.parse(readFileSync(resultFile, "utf8")) as TestReport;
		if (status !== 0 && report.result.failed + report.failures.length === 0) {
			throw new ApplicationBuildError(`test executable exited with code ${status}`);
		}
		return report;
	} finally {
		clearTimeout(deadline);
		abort.removeEventListener("abort", stop);
		ended();
		stop();
	}
}

/** A program that was killed says nothing itself, so its files stand for the test it ran. */
function unreportedResults(files: ReadonlyArray<string>, message: string): TestReport {
	return {
		result: {
			events: [],
			files: [],
			passed: 0,
			failed: 0,
			skipped: 0,
			todo: 0,
			durationMs: 0,
			focused: false,
		},
		failures: [
			{
				file: files.join(", "),
				message:
					files.length === 1
						? message
						: `${message}; run with --isolate to find the file`,
			},
		],
	};
}

function writeOutput(line: string): Promise<void> {
	return new Promise((resolve, reject) => {
		process.stdout.write(`${line}\n`, (error) => (error ? reject(error) : resolve()));
	});
}

async function printTestReports(
	reports: Iterable<TestReport>,
	elapsed: number,
	writeLine: (line: string) => void | Promise<void>,
): Promise<TestSummary> {
	let passed = 0;
	let failed = 0;
	let skipped = 0;
	let todo = 0;
	const failedFiles = new Set<string>();
	for (const { result, failures } of reports) {
		passed += result.passed;
		failed += result.failed + failures.length;
		skipped += result.skipped;
		todo += result.todo;
		for (const { file, message } of failures) {
			failedFiles.add(file);
			await writeLine(`✗ ${file}\n  ${message}`);
		}
		for (const entry of result.files) if (entry.failed > 0) failedFiles.add(entry.file);
		for (const event of result.events) {
			if (
				(event.type === "test-fail" || event.type === "hook-fail") &&
				event.file !== undefined
			)
				failedFiles.add(event.file);
			if (event.type === "test-pass") await writeLine(`✓ ${event.name}`);
			else if (event.type === "test-skip" || event.type === "test-todo")
				await writeLine(
					`- ${event.name} (${event.type === "test-skip" ? "skipped" : "todo"})`,
				);
			else if (event.type === "test-fail")
				await writeLine(
					`✗ ${event.name}\n${event.failures.map(describeFailure).join("\n")}`,
				);
			else if (
				event.type === "hook-fail" &&
				(event.hook === "beforeAll" || event.hook === "afterAll")
			)
				await writeLine(
					`✗ ${event.name} (${event.hook})\n${describeFailure(event.failure)}`,
				);
			else if (event.type === "diagnostic") await writeLine(event.message);
		}
	}
	const counts = [`${passed} passed`, `${failed} failed`];
	if (skipped > 0) counts.push(`${skipped} skipped`);
	if (todo > 0) counts.push(`${todo} todo`);
	await writeLine(`${counts.join(", ")} in ${Math.round(elapsed)}ms`);
	return { passed, failed, skipped, todo, failedFiles };
}

/** What went wrong and where: the runner's own frames are already out of the stack. */
function describeFailure({ name = "Error", message, stack }: TestFailure): string {
	const heading = `${name}: ${message}`;
	const frames = stack?.startsWith(heading) ? stack.slice(heading.length) : "";
	return `  ${heading.replaceAll("\n", "\n  ")}${frames}`;
}

export async function runApplicationTests(request: TestRequest): Promise<number> {
	const { command, config, probe, projectRoot, report } = request;
	const selections = () => {
		const files = discoverTestFiles(command.paths, projectRoot);
		if (files.length === 0) throw new ApplicationBuildError("no test files found");
		return files;
	};
	// Watch mode waits for a first test file, but not for a path that was mistyped.
	const initialFiles = command.watch
		? discoverTestFiles(command.paths, projectRoot)
		: selections();
	const { target } = await applicationTarget(command);
	const [{ build, BuildSession: Session }, { automaticPolicy, sharedPolicy }] =
		await Promise.all([import("./driver/build.ts"), import("./driver/pool.ts")]);
	const pack = await locatePack(request, target, config.engine);
	const shuffleSeed =
		command.shuffle === true ? randomInt(2 ** 32) : (command.shuffle ?? null);
	const execution = resolveExecution(
		command,
		config,
		{
			compiled: true,
			optimization: "development",
			target: executionTarget(target),
		},
		shuffleSeed,
	);
	if (shuffleSeed !== null) await writeOutput(`Shuffle seed: ${shuffleSeed}`);
	const producers = new CommandProducers("test", report);
	const cache = maligatorCacheDirectory();
	const options: Omit<BuildOptions, "entry" | "schedule"> = {
		output: { cache, program: "tests" },
		pack,
		projectRoot,
		target,
		execution,
		conditions: config.modules.conditions,
		aliases: projectAliases(config, projectRoot),
		primordials: config.engine.primordials,
		realms: config.engine.realms,
		engine: config.engine,
		store: residentStore(command),
		persistence: "full",
		assetProducers: producers,
	};
	const directory = path.join(maligatorBuildDirectory(projectRoot), "test");
	mkdirSync(directory, { recursive: true });
	const scratch = mkdtempSync(path.join(directory, "session-"));
	removeAtProcessEnd(scratch);
	const controller = new AbortController();
	const stop = () => {
		controller.abort();
		for (const session of sessions.values()) session.cancel();
	};

	const prepare = (
		files: ReadonlyArray<string>,
		ffi: BuildOptions["ffi"],
	): TestProduct => {
		const source = sourceForTests(directory, projectRoot, files);
		const id = hash("sha256", source, "hex");
		const entry = path.join(directory, `${id}.mjs`);
		if (!existsSync(entry)) {
			const temporary = path.join(scratch, `${id}.mjs`);
			writeFileSync(temporary, source);
			renameSync(temporary, entry);
		}
		return {
			options: {
				...options,
				entry,
				...(ffi === undefined ? (command.noCache ? {} : { placement: "auto" }) : { ffi }),
			},
			resultFile: path.join(scratch, `${id}.json`),
			files: files.map((file) => path.relative(projectRoot, file)),
		};
	};
	const sessions = new Map<string, BuildSession>();
	const closeSessionsExcept = async (kept: ReadonlySet<string>) => {
		for (const [entry, session] of sessions) {
			if (kept.has(entry)) continue;
			await session.close();
			sessions.delete(entry);
		}
	};
	const printed = new Set<string>();
	const compile = async (
		product: TestProduct,
		schedule: BuildOptions["schedule"],
		scope: CacheArtifactScope,
	): Promise<TestProgram> => {
		let session = sessions.get(product.options.entry);
		if (session === undefined && (command.watch || probe !== undefined)) {
			session = new Session();
			sessions.set(product.options.entry, session);
		}
		const outcome = await withApplicationBuildErrors(() =>
			withCacheArtifactScope(scope, () =>
				build({ ...product.options, schedule }, undefined, session),
			),
		);
		printApplicationBuildSummary(command, outcome, report, printed);
		probe?.onBuilt(outcome.product.path, session?.stored?.head.observations ?? []);
		return {
			executable: outcome.product.path,
			resultFile: product.resultFile,
			files: product.files,
		};
	};

	try {
		const libraries = new WatchedFfi(request, pack);
		let failedFiles: ReadonlySet<string> = new Set();
		let nothingSelected = false;
		/** Keeps the programs of one run until it ends. */
		const inScope = async (work: (scope: CacheArtifactScope) => Promise<number>) => {
			const scope = createCacheArtifactScope(cache);
			try {
				return await work(scope);
			} finally {
				releaseCacheArtifactScope(scope);
			}
		};
		let replaced: ReadonlyArray<string> = [];
		const run = async (
			files: ReadonlyArray<string>,
			explicit: boolean,
			scope: CacheArtifactScope,
		) => {
			const start = performance.now();
			const ffi = await libraries.current();
			const groups = command.isolation === "file" ? files.map((file) => [file]) : [files];
			const products = groups.map((group) => prepare(group, ffi));
			// The first program alone may use every core, and leaves the modules that all of
			// them share in the store. Only then are the others worth building side by side.
			const [first, ...others] = products;
			const { concurrent, schedule } = sharedPolicy(others.length, command.jobs);
			const programs = [
				await compile(first!, automaticPolicy(command.jobs), scope),
				...(
					await scheduleTestJobs(
						others,
						concurrent,
						(product) => compile(product, schedule, scope),
						() => !controller.signal.aborted,
					)
				).values(),
			];
			if (command.watch) {
				const built = new Set(programs.map(({ executable }) => executable));
				discardPrograms(
					cache,
					replaced.filter((program) => !built.has(program)),
				);
				replaced = [...built];
			}
			if (!explicit && command.watch)
				await closeSessionsExcept(
					new Set(products.map((product) => product.options.entry)),
				);
			let bailed = false;
			const results = await scheduleTestJobs(
				programs,
				command.executionConcurrency ?? 1,
				async (program) => {
					const result = await executeTests(program, request, controller.signal);
					bailed ||= command.bail && result.result.failed + result.failures.length > 0;
					return result;
				},
				() => !bailed && !controller.signal.aborted,
			);
			const summary = await printTestReports(
				results.values(),
				performance.now() - start,
				probe === undefined ? writeOutput : (line) => probe.stdout(`${line}\n`),
			);
			probe?.onSummary(summary);
			failedFiles = summary.failedFiles;
			const { passed, failed, skipped, todo } = summary;
			if (passed + failed + skipped + todo === 0 && probe === undefined) {
				report(
					command.nameFilter === undefined
						? "error: the test files hold no tests of maligator:test; files that use node:test run with maligator run"
						: `error: no test matches --run ${JSON.stringify(command.nameFilter)}`,
				);
				return 1;
			}
			return failed === 0 ? 0 : 1;
		};
		// A signal ends this process, and `atProcessEnd` what it started.
		if (!command.watch) return await inScope((scope) => run(initialFiles, false, scope));
		// Once, so that a second Ctrl-C ends a shutdown that takes too long.
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		const { watchBuilds } = await import("./driver/watch.ts");
		const watch = watchBuilds(
			{
				options: {
					store: options.store,
					entry: path.join(projectRoot, "package.json"),
					output: options.output,
				},
				additionalSessions: () => sessions.values(),
				watchRoot: projectRoot,
				// More than one watcher can report the removal that left no test file.
				acceptEvent: (file) =>
					!path.relative(projectRoot, file).split(path.sep).includes(".cache") &&
					(!nothingSelected || existsSync(file)),
				extraChangedInputs: () => libraries.changedInputs(),
				async rebuild(trigger, generation) {
					try {
						nothingSelected = true;
						const selected = selections();
						nothingSelected = false;
						const rerun =
							trigger.reason === "command" &&
							trigger.events.length === 0 &&
							command.watchFailed
								? selected.filter((file) =>
										failedFiles.has(path.relative(projectRoot, file)),
									)
								: [];
						const files = rerun.length > 0 ? rerun : selected;
						const status = await inScope((scope) =>
							run(files, trigger.reason === "command", scope),
						);
						if (command.status)
							report(
								`Test watch generation ${generation}: ${status === 0 ? "passed" : "failed"}`,
							);
						return true;
					} catch (error) {
						if (controller.signal.aborted) return false;
						// A session still holds what it ran, so a file that comes back unchanged
						// would count as an edit it has seen.
						if (nothingSelected) await closeSessionsExcept(new Set());
						const failed = await reportWatchedFailure(error, projectRoot, report);
						if (command.status && failed)
							report(`Test watch generation ${generation}: failed`);
						return false;
					}
				},
			},
			controller.signal,
		);
		report(`Watching tests (PID ${process.pid})`);
		process.on("SIGHUP", watch.rebuild);
		try {
			await watch.done;
		} finally {
			process.off("SIGHUP", watch.rebuild);
		}
		return 0;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		try {
			await Promise.all([
				producers.close(),
				...[...sessions.values()].map((session) => session.close()),
			]);
		} finally {
			removeBeforeProcessEnd(scratch);
		}
	}
}
