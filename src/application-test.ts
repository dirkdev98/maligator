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
	prepareApplicationFfi,
	rejectUnsupportedConfiguration,
	withApplicationBuildErrors,
} from "./application-build.ts";
import type { ApplicationBuildContext } from "./application-build.ts";
import { CommandProducers } from "./asset-producers.ts";
import { compilerStoreDirectory, maligatorBuildDirectory } from "./cache-root.ts";
import type { TestCommand } from "./cli.ts";
import { CompilerUnavailableError } from "./compiler-unavailable.ts";
import type { BuildOptions, BuildSession } from "./driver/build.ts";
import { FfiInputs } from "./ffi/inputs.ts";
import { executionTarget, resolveExecution } from "./platform/execution.ts";
import { discoverTestFiles } from "./testing/discovery.ts";
import type { TestRunResult } from "./testing/protocol.ts";
import { scheduleTestJobs } from "./testing/scheduler.ts";

interface TestRequest extends ApplicationBuildContext {
	readonly command: TestCommand;
}

interface TestProduct {
	readonly options: BuildOptions;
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
	rmSync(resultFile, { force: true });
	const child = spawn(executable, {
		detached: true,
		cwd: request.projectRoot,
		env: { ...request.environment, MALIGATOR_TEST_RESULT: resultFile },
		stdio: "inherit",
	});
	const stop = () => {
		if (child.pid === undefined) return;
		try {
			process.kill(-child.pid, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	};
	abort.addEventListener("abort", stop, { once: true });
	if (abort.aborted) stop();
	try {
		const status = await new Promise<number | null>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (code, signal) => {
				if (signal === null) resolve(code);
				else
					reject(
						new ApplicationBuildError(`test executable exited with signal ${signal}`),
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
		abort.removeEventListener("abort", stop);
		stop();
	}
}

function writeOutput(line: string): Promise<void> {
	return new Promise((resolve, reject) => {
		process.stdout.write(`${line}\n`, (error) => (error ? reject(error) : resolve()));
	});
}

async function printTestReports(reports: Iterable<TestReport>, elapsed: number) {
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
			await writeOutput(`✗ ${file}\n  ${message}`);
		}
		for (const entry of result.files) if (entry.failed > 0) failedFiles.add(entry.file);
		for (const event of result.events) {
			if (event.type === "test-pass") await writeOutput(`✓ ${event.name}`);
			else if (event.type === "test-skip" || event.type === "test-todo")
				await writeOutput(
					`- ${event.name} (${event.type === "test-skip" ? "skipped" : "todo"})`,
				);
			else if (event.type === "test-fail")
				await writeOutput(
					`✗ ${event.name}\n${event.failures.map((failure) => `  ${failure.message}`).join("\n")}`,
				);
			else if (
				event.type === "hook-fail" &&
				(event.hook === "beforeAll" || event.hook === "afterAll")
			)
				await writeOutput(`✗ ${event.name} (${event.hook})\n  ${event.failure.message}`);
			else if (event.type === "diagnostic") await writeOutput(event.message);
		}
	}
	const counts = [`${passed} passed`, `${failed} failed`];
	if (skipped > 0) counts.push(`${skipped} skipped`);
	if (todo > 0) counts.push(`${todo} todo`);
	await writeOutput(`${counts.join(", ")} in ${Math.round(elapsed)}ms`);
	return { failed, failedFiles };
}

export async function runApplicationTests(request: TestRequest): Promise<number> {
	const { command, config, projectRoot, report } = request;
	rejectUnsupportedConfiguration(config);
	const selections = () => discoverTestFiles(command.paths, projectRoot);
	const initialFiles = selections();
	if (initialFiles.length === 0 && !command.watch)
		throw new ApplicationBuildError("no test files found");
	const { target } = await applicationTarget(command);
	const { build, BuildSession: Session } = await import("./driver/build.ts");
	const pack = await locatePack(request, target, config.engine);
	const shuffleSeed =
		command.shuffle === true ? randomInt(2 ** 32) : (command.shuffle ?? null);
	const execution = resolveExecution(
		command,
		config,
		{
			compiled: true,
			optimization: command.profile ? "full" : "development",
			target: executionTarget(target),
		},
		shuffleSeed,
	);
	if (shuffleSeed !== null) await writeOutput(`Shuffle seed: ${shuffleSeed}`);
	const producers = new CommandProducers("test", report);
	if (command.profile)
		report(
			"Running the native test executable with profiling instrumentation unavailable",
		);
	const options: Omit<BuildOptions, "entry" | "output"> = {
		pack,
		projectRoot,
		target,
		execution,
		conditions: config.modules.conditions,
		primordials: config.engine.primordials,
		realms: config.engine.realms,
		engine: config.engine,
		store: compilerStoreDirectory(),
		persistence: "full",
		schedule: {
			helpers: command.isolation ? 0 : command.compileConcurrency - 1,
			coordinatorCompiles: true,
			spawn: "eager",
		},
		assetProducers: producers,
	};
	const directory = path.join(maligatorBuildDirectory(projectRoot), "test");
	mkdirSync(directory, { recursive: true });
	const scratch = mkdtempSync(path.join(directory, "session-"));
	const controller = new AbortController();
	const stop = () => controller.abort();
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);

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
				output: path.join(scratch, id),
				...(ffi === undefined ? {} : { ffi }),
			},
			resultFile: path.join(scratch, `${id}.json`),
		};
	};
	const sessions = new Map<string, BuildSession>();
	const compile = async (product: TestProduct) => {
		let session = sessions.get(product.options.entry);
		if (session === undefined && command.watch) {
			session = new Session();
			sessions.set(product.options.entry, session);
		}
		const outcome = await withApplicationBuildErrors(() =>
			build(product.options, undefined, session),
		);
		if (command.verbose) report(`${outcome.mode}: ${outcome.product.path}`);
		return { executable: outcome.product.path, resultFile: product.resultFile };
	};

	try {
		let ffi: BuildOptions["ffi"];
		let ffiInputs: FfiInputs | undefined;
		const prepareFfi = async () => {
			if (ffi !== undefined && ffi.changedInput() === undefined) return;
			// A failed preparation has to leave no libraries behind, so that every run
			// tries again, and its own inputs, so that the session waits for one to change.
			ffi = undefined;
			const inputs = (ffiInputs = new FfiInputs());
			ffi = await withApplicationBuildErrors(() =>
				prepareApplicationFfi(request, pack, inputs),
			);
		};
		let failedFiles = new Set<string>();
		const run = async (files: ReadonlyArray<string>, explicit = false) => {
			const start = performance.now();
			await prepareFfi();
			const groups = command.isolation === "file" ? files.map((file) => [file]) : [files];
			const products = groups.map((group) => prepare(group, ffi));
			const built = await scheduleTestJobs(
				products,
				command.isolation === "file" ? command.compileConcurrency : 1,
				compile,
				() => !controller.signal.aborted,
			);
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
				[...built.values()],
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
			const summary = await printTestReports(results.values(), performance.now() - start);
			failedFiles = summary.failedFiles;
			return summary.failed === 0 ? 0 : 1;
		};
		if (!command.watch) return await run(initialFiles);
		const { watchBuilds } = await import("./driver/watch.ts");
		const watch = watchBuilds(
			{
				options: {
					store: options.store,
					entry: path.join(projectRoot, "package.json"),
					output: path.join(scratch, "watch"),
				},
				additionalSessions: () => sessions.values(),
				watchRoot: projectRoot,
				acceptEvent: (file) =>
					!path.relative(projectRoot, file).split(path.sep).includes(".cache"),
				extraChangedInputs: () => {
					const changed = ffiInputs?.changed();
					return changed === undefined ? [] : [changed];
				},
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
							files.length > 0 ? await run(files, trigger.reason === "command") : 0;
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
			rmSync(scratch, { recursive: true, force: true });
		}
	}
}
