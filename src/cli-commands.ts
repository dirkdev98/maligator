import { spawn } from "node:child_process";
import * as os from "node:os";
import * as path from "node:path";
import { ApplicationBuildError, buildApplication } from "./application-build.ts";
import type {
	ApplicationBuildContext,
	ApplicationBuildRequest,
	RuntimePackLocator,
} from "./application-build.ts";
import { CommandProducers } from "./asset-producers.ts";
import { BuildConfigError, loadBuildConfig } from "./build-config.ts";
import type { DefinitionHost, LoadedBuildConfig } from "./build-config.ts";
import {
	cacheBudget,
	clearAllMaligatorCaches,
	createCacheLease,
	DEFAULT_CACHE_MIN_AGE_MS,
	formatCacheBytes,
	inspectMaligatorCache,
	maintainMaligatorCache,
	pruneMaligatorCache,
	readCacheUsage,
	volumeFreeBytes,
} from "./cache-management.ts";
import { MaligatorCacheRootError } from "./cache-root.ts";
import { ensurePinnedClangProfiles } from "./clang-profile-pins.ts";
import { BUILD_CONFIG_NAME, initProject } from "./cli-init.ts";
import { CliUsageError, MALIGATOR_VERSION, formatCliHelp, parseCliArgs } from "./cli.ts";
import type {
	BuildCommand,
	CacheCommand,
	FfiCommand,
	RunCommand,
	TestCommand,
} from "./cli.ts";
import { CommandProgress, formatCommandDuration } from "./command-progress.ts";
import { CompilerUnavailableError } from "./compiler-unavailable.ts";
import { checkLibraries, formatFfiCheck } from "./ffi/check.ts";
import type { FfiCheckReport } from "./ffi/check.ts";
import { generateDeclarations } from "./ffi/declarations.ts";
import { FfiError } from "./ffi/ffi-error.ts";
import { formatInspection, inspectBindings } from "./ffi/inspect.ts";
import { ffiJsonChunks } from "./ffi/json.ts";
import { prepareLibrary } from "./ffi/library.ts";
import { writeSourceChunks } from "./generated-source.ts";
import { nativeToolchainOptions } from "./native-build-context.ts";
import { hostExecutionTarget } from "./platform/execution.ts";
import { formatToolchainReport, inspectToolchain } from "./toolchain.ts";
import { log } from "./utils.ts";

export interface CommandContext {
	installation: CliInstallation;
}

/**
 * Where the running CLI finds the files it ships beside its own code, bound per host
 * through the package's `#cli/installation` import.
 */
export interface CliInstallation {
	/**
	 * Absolute runtime source tree, which `doctor` and `ffi` build against. An
	 * installed CLI ships a runtime pack instead.
	 */
	runtimeDirectory?: string;
	/** The source checkout this CLI runs from, which pins Maligator's clang profiles. */
	repositoryRoot?: string;
	/** The license and notice files that go with every executable this CLI builds. */
	licensePaths: (environment: NodeJS.ProcessEnv) => Array<string>;
	/**
	 * The runtime pack `build` and `run` link against, unless `MALIGATOR_RUNTIME_PACK`
	 * names one. The installation decides, because a checkout prepares packs from its
	 * runtime sources while an installed CLI ships them beside its own code.
	 */
	runtimePack: RuntimePackLocator;
}

function runtimeSources(installation: CliInstallation, request: string): string {
	if (installation.runtimeDirectory === undefined)
		throw new CompilerUnavailableError(
			`${request} in an installed CLI`,
			"it ships a runtime pack, not the runtime sources this needs",
		);
	return installation.runtimeDirectory;
}

class CommandError extends Error {
	exitCode: number;

	constructor(message: string, exitCode = 1) {
		super(message);
		Object.defineProperty(this, "name", {
			value: "CommandError",
			configurable: true,
		});
		this.exitCode = exitCode;
	}
}

function commandError(message: string, exitCode = 1): never {
	throw new CommandError(message, exitCode);
}

function writeStderr(message: string): void {
	process.stderr.write(`${message}\n`);
}

/** Runs the project's build config and library contracts that compute their value. */
function definitionHost(context: CommandContext): DefinitionHost {
	return {
		projectRoot: process.cwd(),
		runtimePack: context.installation.runtimePack,
		environment: process.env,
		report: writeStderr,
	};
}

/** Loads the build config of the project in the working directory, once per command. */
function loadProjectConfig(
	configPath: string | undefined,
	context: CommandContext,
): Promise<LoadedBuildConfig> {
	return loadBuildConfig(configPath, definitionHost(context));
}

export async function runCli(
	args: Array<string>,
	context: CommandContext,
): Promise<void> {
	let verbose = false;
	let cacheLease: ReturnType<typeof createCacheLease> | undefined;
	let exitCode: number | undefined;
	let exitSignal: NodeJS.Signals | undefined;
	try {
		const command = parseCliArgs(args);
		if (
			command.kind === "doctor" ||
			command.kind === "ffi" ||
			command.kind === "build" ||
			command.kind === "run" ||
			command.kind === "dev" ||
			command.kind === "test"
		) {
			cacheLease = createCacheLease(command.kind);
		}
		verbose =
			(command.kind === "doctor" && command.verbose) ||
			(command.kind === "build" && command.verbose) ||
			((command.kind === "run" || command.kind === "dev" || command.kind === "test") &&
				command.verbose === true);
		if (command.kind === "help") {
			log.info(formatCliHelp(command.command));
			return;
		}
		if (command.kind === "version") {
			log.info(MALIGATOR_VERSION);
			return;
		}
		if (command.kind === "init") {
			const { entry, messages } = initProject();
			for (const message of messages) log.info(message);
			log.info(
				`\nNext steps\n  maligator run ${entry}\n  maligator dev\n  maligator test`,
			);
			return;
		}
		if (command.kind === "doctor") {
			await loadProjectConfig(undefined, context);
			const report = inspectToolchain(
				nativeToolchainOptions(
					runtimeSources(context.installation, "maligator doctor"),
					{ target: command.target },
					"report",
				),
			);
			log.info(
				formatToolchainReport(
					report,
					report.platform ?? process.platform,
					command.verbose,
				),
			);
			if (context.installation.repositoryRoot !== undefined)
				for (const line of ensurePinnedClangProfiles(context.installation.repositoryRoot))
					log.info(line);
			if (report.toolchain === undefined) exitCode = 1;
			return;
		}
		if (command.kind === "cache") {
			runCacheCommand(command);
			return;
		}
		if (command.kind === "build") {
			log.info(await buildCommand(command, context));
			return;
		}
		if (command.kind === "run") {
			const producers = new CommandProducers("run", writeStderr);
			try {
				const executable = await buildCommand(command, context, producers);
				// The application may run for as long as it likes; the build was the only
				// part that used the cache.
				cacheLease?.release();
				const outcome = await runExecutable(executable, command.programArgs);
				if (outcome.signal !== null) {
					writeStderr(`Exited with signal ${outcome.signal}`);
					exitSignal = outcome.signal;
					exitCode = 128 + os.constants.signals[outcome.signal];
				} else if (outcome.status !== 0) {
					writeStderr(`Exited with code ${outcome.status}`);
					exitCode = outcome.status ?? 1;
				}
			} finally {
				await producers.close();
			}
			return;
		}
		if (command.kind === "dev") {
			const { superviseDevelopment } = await import("./application-development.ts");
			try {
				await superviseDevelopment(
					applicationBuildRequest(
						command,
						context,
						await loadProjectConfig(command.configPath, context),
					),
				);
			} catch (error) {
				if (error instanceof BuildConfigError) commandError(`error: ${error.message}`);
				throw error;
			}
			return;
		}
		if (command.kind === "test") {
			const { runApplicationTests } = await import("./application-test.ts");
			try {
				const status = await runApplicationTests(
					applicationBuildRequest(
						command,
						context,
						await loadProjectConfig(command.configPath, context),
					),
				);
				if (status !== 0) exitCode = status;
			} catch (error) {
				if (error instanceof BuildConfigError) commandError(`error: ${error.message}`);
				throw error;
			}
			return;
		}
		await runFfiCommand(command, context);
	} catch (error) {
		if (error instanceof CliUsageError) {
			writeStderr(`error: ${error.message}`);
			writeStderr(
				"Run 'maligator <command> --help' for command usage or 'maligator --help' to list commands.",
			);
			exitCode = 2;
		} else if (error instanceof CommandError) {
			writeStderr(error.message);
			exitCode = error.exitCode;
		} else if (error instanceof ApplicationBuildError) {
			if (error.diagnostics.length > 0)
				for (const diagnostic of error.diagnostics) writeStderr(diagnostic);
			else writeStderr(`error: ${error.message}`);
			exitCode = 1;
		} else if (
			error instanceof MaligatorCacheRootError ||
			error instanceof CompilerUnavailableError
		) {
			writeStderr(`error: ${error.message}`);
			exitCode = 1;
		} else {
			if (verbose && error instanceof Error && error.stack !== undefined) {
				writeStderr(error.stack);
			} else {
				writeStderr(`error: ${error instanceof Error ? error.message : String(error)}`);
				writeStderr("Run again with '--verbose' for diagnostic details.");
			}
			exitCode = 1;
		}
	} finally {
		cacheLease?.release();
		// The application's terminating signal ends the CLI too; the code is the shell's
		// convention for it, in case the signal is ignored.
		if (exitSignal !== undefined) process.kill(process.pid, exitSignal);
		if (exitCode !== undefined) process.exit(exitCode);
	}
}

/** Forward termination to the program so its CLI can close detached asset watchers. */
async function runExecutable(file: string, args: ReadonlyArray<string>) {
	const child = spawn(file, args, { stdio: "inherit" });
	const interrupt = () => child.kill("SIGINT");
	const terminate = () => child.kill("SIGTERM");
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", terminate);
	try {
		return await new Promise<{ status: number | null; signal: NodeJS.Signals | null }>(
			(resolve, reject) => {
				child.once("error", reject);
				child.once("exit", (status, signal) => resolve({ status, signal }));
			},
		);
	} finally {
		process.off("SIGINT", interrupt);
		process.off("SIGTERM", terminate);
	}
}

function applicationBuildRequest<
	Command extends ApplicationBuildRequest["command"] | TestCommand,
>(
	command: Command,
	context: CommandContext,
	{ config, files }: LoadedBuildConfig,
	assetProducers?: CommandProducers,
): ApplicationBuildContext & { command: Command } {
	return {
		command,
		...(assetProducers === undefined ? {} : { assetProducers }),
		config,
		configFiles: files,
		projectRoot: process.cwd(),
		runtimePack: context.installation.runtimePack,
		licensePaths: context.installation.licensePaths,
		runtimeDirectory: context.installation.runtimeDirectory,
		environment: process.env,
		report: writeStderr,
	};
}

async function buildCommand(
	command: BuildCommand | RunCommand,
	context: CommandContext,
	assetProducers?: CommandProducers,
) {
	try {
		const loaded = await loadProjectConfig(command.configPath, context);
		return await buildApplication(
			applicationBuildRequest(command, context, loaded, assetProducers),
		);
	} catch (error) {
		if (error instanceof BuildConfigError) commandError(`error: ${error.message}`);
		throw error;
	}
}

/** Where `ffi types` writes declarations unless `--out` names another file. */
const FFI_DECLARATIONS_NAME = "maligator-ffi.d.ts";

async function runFfiCommand(
	command: FfiCommand,
	context: CommandContext,
): Promise<void> {
	const projectRoot = process.cwd();
	const runtimeDirectory = runtimeSources(
		context.installation,
		`maligator ffi ${command.action}`,
	);
	try {
		const loaded = await loadProjectConfig(command.configPath, context);
		const { config } = loaded;
		const report = inspectToolchain({
			rustDir: path.join(runtimeDirectory, "rust"),
			target: command.target,
			needsCxx: false,
		});
		const compiler = report.tools.cc;
		if (compiler === undefined) {
			commandError(formatToolchainReport(report, report.platform ?? process.platform));
		}
		const preparation = {
			projectRoot,
			definitions: definitionHost(context),
			compiler,
			environment: {
				...process.env,
				...report.toolchain?.environmentOverrides,
			},
			platform: report.platform ?? process.platform,
			cross: report.cross === true,
		};
		if (command.action === "check") {
			const names =
				command.library === undefined
					? Object.keys(config.ffi).sort()
					: [command.library];
			if (names.length === 0)
				commandError("error: maligator.build.ts declares no ffi libraries");
			const { probe: probed } = command;
			// The probed tests may import any configured library.
			const libraries = [];
			for (const name of probed === undefined ? names : Object.keys(config.ffi).sort())
				libraries.push(await prepareLibrary(config, name, preparation));
			const selected = libraries.filter(({ contract }) => names.includes(contract.name));
			const lockfile = path.resolve(
				projectRoot,
				command.outPath ?? "maligator-ffi.lock.json",
			);
			const check = (update: boolean) =>
				checkLibraries(selected, {
					file: lockfile,
					target:
						command.target ?? hostExecutionTarget(process.platform, process.arch).triple,
					update,
					all: command.library === undefined,
				});
			let checked: FfiCheckReport = check(probed === undefined && command.update);
			if (probed !== undefined) {
				const [{ runFfiProbe }, { runApplicationTests }] = await Promise.all([
					import("./ffi/probe.ts"),
					import("./application-test.ts"),
				]);
				const file = path.resolve(projectRoot, probed.path);
				const tests: TestCommand = {
					kind: "test",
					paths: [file],
					...(command.configPath === undefined ? {} : { configPath: command.configPath }),
					repeat: 1,
					bail: false,
					timeoutMs: probed.timeoutMs,
					compileConcurrency: 1,
					profile: false,
				};
				const probe = await runFfiProbe(
					{
						path: file,
						projectRoot,
						configFile: path.resolve(
							projectRoot,
							command.configPath ?? BUILD_CONFIG_NAME,
						),
						lockfile,
						timeoutMs: probed.timeoutMs,
						environment: preparation.environment,
						libraries,
					},
					(environment, observer) =>
						runApplicationTests({
							...applicationBuildRequest(tests, context, loaded),
							environment,
							probe: observer,
						}),
				);
				if (probe.ok && command.update) checked = check(true);
				checked = { ...checked, ok: checked.ok && probe.ok, probe };
			}
			if (command.json) {
				writeSourceChunks(1, ffiJsonChunks(checked, "\t"));
				process.stdout.write("\n");
			} else log.info(formatFfiCheck(checked));
			if (!checked.ok)
				commandError(
					checked.probe?.ok === false
						? "error: the FFI probe failed; the snapshot was not accepted"
						: "error: C declarations or facts need review",
				);
			return;
		}
		if (command.action === "types") {
			const names = Object.keys(config.ffi).sort();
			if (names.length === 0) {
				commandError("error: maligator.build.ts declares no ffi libraries");
			}
			const outPath = path.resolve(projectRoot, command.outPath ?? FFI_DECLARATIONS_NAME);
			const libraries = [];
			for (const name of names)
				libraries.push({
					name,
					plan: (await prepareLibrary(config, name, preparation)).plan,
				});
			writeSourceChunks(outPath, generateDeclarations(libraries));
			log.info(`Wrote ${path.relative(projectRoot, outPath)} for ${names.join(", ")}`);
			return;
		}
		const prepared = await prepareLibrary(config, command.library, preparation);
		const inspection = inspectBindings(
			prepared.contract,
			projectRoot,
			prepared.library,
			compiler,
			prepared.model,
			prepared.plan,
		);
		if (command.json) {
			writeSourceChunks(1, ffiJsonChunks(inspection, "\t"));
			process.stdout.write("\n");
		} else log.info(formatInspection(inspection));
	} catch (error) {
		if (error instanceof BuildConfigError || error instanceof FfiError) {
			commandError(`error: ${error.message}`);
		}
		throw error;
	}
}

function cacheSummaryLines(): Array<string> {
	const status = inspectMaligatorCache();
	const families = new Map<string, number>();
	for (const entry of status.entries) {
		families.set(entry.family, (families.get(entry.family) ?? 0) + entry.bytes);
	}
	const now = Date.now();
	const freeBytes = volumeFreeBytes(status.root);
	const budget = cacheBudget(freeBytes + status.totalBytes);
	const usage = readCacheUsage(status.root);
	return [
		`Root: ${status.root}`,
		`Total: ${formatCacheBytes(status.totalBytes)} (${formatCacheBytes(status.managedBytes)} managed)`,
		`Budget: prunes at ${formatCacheBytes(budget.maxBytes)} back to ${formatCacheBytes(budget.targetBytes)} (${formatCacheBytes(freeBytes)} free on its volume)`,
		usage === undefined
			? "Maintenance: not yet run"
			: `Maintenance: ${formatCommandDuration(now - usage.measuredAt)} ago, measured ${formatCacheBytes(usage.bytes)}, removed ${formatCacheBytes(usage.removedBytes)}`,
		...[...families.entries()]
			.sort((left, right) => right[1] - left[1])
			.map(([family, bytes]) => `  ${family}: ${formatCacheBytes(bytes)}`),
		`Active commands: ${status.activeLeases}`,
		...status.activeCommands.map(
			(command) =>
				`  pid ${command.pid}: ${command.command} (${formatCommandDuration(now - command.startedAt)})`,
		),
	];
}

function runCacheCommand(command: CacheCommand): void {
	if (command.action === "maintain") {
		// Started detached after other commands; nobody reads its output.
		try {
			os.setPriority(os.constants.priority.PRIORITY_LOW);
		} catch {
			// Hosts without process priorities run it at normal priority.
		}
		maintainMaligatorCache();
		return;
	}
	const progress = new CommandProgress("cache", { cacheLease: false });
	if (command.action === "status") {
		progress.start("inspect Maligator-owned cache");
		progress.stage(1, 1, "scan cache");
		for (const line of cacheSummaryLines()) log.info(line);
		progress.stagePassed(1, 1, "scan cache");
		progress.complete();
		return;
	}
	if (command.action === "clear") {
		progress.start("clear Maligator-owned rebuildable cache");
		progress.stage(1, 1, "remove rebuildable entries");
		const result = clearAllMaligatorCaches();
		progress.stagePassed(
			1,
			1,
			"remove rebuildable entries",
			`${result.removed.length} entries · ${formatCacheBytes(result.removedBytes)}`,
		);
		progress.complete();
		return;
	}

	const minAgeMs = command.minAgeMs ?? DEFAULT_CACHE_MIN_AGE_MS;
	progress.start(`${command.dryRun ? "preview" : "prune"} stale rebuildable entries`);
	const maintenanceLabel = command.dryRun
		? "scan eligible entries"
		: "remove stale entries";
	progress.stage(1, 2, maintenanceLabel);
	const result = pruneMaligatorCache({
		maxBytes: command.maxBytes,
		minAgeMs,
		dryRun: command.dryRun,
	});
	progress.stagePassed(
		1,
		2,
		maintenanceLabel,
		`${result.removed.length} entries · ${formatCacheBytes(result.removedBytes)}`,
	);
	progress.stage(2, 2, command.dryRun ? "report preview" : "report result");
	const byFamily = new Map<string, { count: number; bytes: number }>();
	for (const entry of result.removed) {
		const summary = byFamily.get(entry.family) ?? { count: 0, bytes: 0 };
		summary.count++;
		summary.bytes += entry.bytes;
		byFamily.set(entry.family, summary);
		if (command.verbose) {
			log.info(
				`${command.dryRun ? "Would remove" : "Removed"} ${entry.path} (${formatCacheBytes(entry.bytes)})`,
			);
		}
	}
	for (const [family, summary] of [...byFamily].sort(
		(left, right) => right[1].bytes - left[1].bytes,
	)) {
		log.info(
			`${command.dryRun ? "Would remove" : "Removed"} ${summary.count} from ${family} (${formatCacheBytes(summary.bytes)})`,
		);
	}
	progress.stagePassed(
		2,
		2,
		command.dryRun ? "report preview" : "report result",
		`${formatCacheBytes(result.totalBytes)} remain · target ${formatCacheBytes(result.targetBytes)}`,
	);
	progress.complete();
}
