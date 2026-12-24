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
import { CompilerUnavailableError } from "./compiler-unavailable.ts";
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
			__beginFile(file);
			try {
				await import(${JSON.stringify(specifier)});
			} catch (error) {
				failures.push({ file, message: error?.stack ?? String(error) });
			} finally {
				__endFile();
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
${imports.join("\n")}
const result = bail && failures.length > 0
	? { events: [], files: [], passed: 0, failed: 0, skipped: 0, todo: 0 }
	: await __run({ bail, repeat, timeoutMs, nameFilter: nameFilter ?? undefined, shuffleSeed: shuffleSeed ?? undefined });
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
	executable: string,
	resultFile: string,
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
		const status = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			// A probe's output is complete only once its pipes close.
			child.once(probe === undefined ? "exit" : "close", (code, signal) => {
				probe?.onExit({
					...(code === null ? {} : { status: code }),
					...(signal === null ? {} : { signal }),
					...(timedOut ? { timedOut } : {}),
					durationMs: performance.now() - startedAt,
				});
				if (signal === null) resolve(code);
				else
					reject(
						new ApplicationBuildError(
							timedOut
								? `test executable did not end within ${probe!.timeoutMs} ms`
								: `test executable exited with signal ${signal}`,
						),
					);
			});
		});
		if (!existsSync(resultFile))
			throw new ApplicationBuildError(
				`test executable exited with code ${status} before reporting results`,
			);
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
	const selections = () => discoverTestFiles(command.paths, projectRoot);
	const initialFiles = selections();
	if (initialFiles.length === 0 && !command.watch)
		throw new ApplicationBuildError("no test files found");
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
				...(ffi === undefined ? {} : { ffi }),
			},
			resultFile: path.join(scratch, `${id}.json`),
		};
	};
	const sessions = new Map<string, BuildSession>();
	const compile = async (
		product: TestProduct,
		schedule: BuildOptions["schedule"],
		scope: CacheArtifactScope,
	) => {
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
		if (command.verbose) report(`${outcome.mode}: ${outcome.product.path}`);
		probe?.onBuilt(outcome.product.path, session?.stored?.head.observations ?? []);
		return { executable: outcome.product.path, resultFile: product.resultFile };
	};

	try {
		const libraries = new WatchedFfi(request, pack);
		let failedFiles: ReadonlySet<string> = new Set();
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
			if (!explicit && command.watch) {
				const active = new Set(products.map((product) => product.options.entry));
				for (const [entry, session] of sessions) {
					if (active.has(entry)) continue;
					await session.close();
					sessions.delete(entry);
				}
			}
			let bailed = false;
			const results = await scheduleTestJobs(
				programs,
				command.executionConcurrency ?? 1,
				async ({ executable, resultFile }) => {
					const result = await executeTests(
						executable,
						resultFile,
						request,
						controller.signal,
					);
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
			return summary.failed === 0 ? 0 : 1;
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
				acceptEvent: (file) =>
					!path.relative(projectRoot, file).split(path.sep).includes(".cache"),
				extraChangedInputs: () => libraries.changedInputs(),
				async rebuild(trigger, generation) {
					try {
						let files = selections();
						if (
							trigger.reason === "command" &&
							trigger.events.length === 0 &&
							command.watchFailed &&
							failedFiles.size > 0
						)
							files = files.filter((file) =>
								failedFiles.has(path.relative(projectRoot, file)),
							);
						const status =
							files.length === 0
								? 0
								: await inScope((scope) =>
										run(files, trigger.reason === "command", scope),
									);
						if (command.status)
							report(
								`Test watch generation ${generation}: ${status === 0 ? "passed" : "failed"}`,
							);
						return true;
					} catch (error) {
						if (controller.signal.aborted) return false;
						// No edit makes the request supported, so waiting for one is pointless.
						if (error instanceof CompilerUnavailableError) throw error;
						if (error instanceof ApplicationBuildError && error.diagnostics.length > 0)
							for (const diagnostic of error.diagnostics) report(diagnostic);
						else
							report(`error: ${error instanceof Error ? error.message : String(error)}`);
						if (command.status) report(`Test watch generation ${generation}: failed`);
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
