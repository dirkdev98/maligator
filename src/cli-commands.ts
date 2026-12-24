import * as os from "node:os";
import * as path from "node:path";
import {
	ApplicationBuildError,
	applicationTarget,
	buildApplication,
	RUNTIME_PACK_OVERRIDE,
} from "./application-build.ts";
import type { ApplicationBuildContext, RuntimePackLocator } from "./application-build.ts";
import { ObservedConfig } from "./application-config.ts";
import { BUILD_CONFIG_NAME, BuildConfigError, loadBuildConfig } from "./build-config.ts";
import {
	cacheBudget,
	clearAllMaligatorCaches,
	createCacheLease,
	releaseZigLocalCaches,
	DEFAULT_CACHE_MIN_AGE_MS,
	formatCacheBytes,
	inspectMaligatorCache,
	maintainMaligatorCache,
	pruneMaligatorCache,
	readCacheUsage,
	volumeFreeBytes,
} from "./cache-management.ts";
import { maligatorCacheDirectory, MaligatorCacheRootError } from "./cache-root.ts";
import { initProject } from "./cli-init.ts";
import { CliUsageError, MALIGATOR_VERSION, formatCliHelp, parseCliArgs } from "./cli.ts";
import type { CacheCommand, CompileOptions, FfiCommand, TestCommand } from "./cli.ts";
import { CommandProgress, formatCommandDuration } from "./command-progress.ts";
import { DiskFullError, diskFullOr } from "./disk-full.ts";
import { PACK_TARGETS } from "./driver/pack.ts";
import type { PackTarget } from "./driver/pack.ts";
import { checkLibraries, formatFfiCheck } from "./ffi/check.ts";
import type { FfiCheckReport } from "./ffi/check.ts";
import { bindingCompiler } from "./ffi/compiler.ts";
import { generateDeclarations } from "./ffi/declarations.ts";
import { FfiError } from "./ffi/ffi-error.ts";
import { formatInspection, inspectBindings } from "./ffi/inspect.ts";
import { ffiJsonChunks } from "./ffi/json.ts";
import { prepareLibrary } from "./ffi/library.ts";
import { writeSourceChunks } from "./generated-source.ts";
import { hostExecutionTarget } from "./platform/execution.ts";
import { RuntimeInstallError } from "./runtime-install.ts";
import { DamagedPackError } from "./runtime-package.ts";
import {
	installPinnedDownload,
	PINNED_ZIG_VERSION,
	pinnedZigDownload,
} from "./toolchain-fetch.ts";
import { log } from "./utils.ts";

interface CommandContext {
	installation: CliInstallation;
}

/**
 * Where the running CLI finds the files it ships beside its own code, bound per host
 * through the package's `#cli/installation` import.
 */
export interface CliInstallation {
	/** The source checkout this CLI runs from and prepares runtime packs from, if any. */
	repositoryRoot?: string;
	/** The license and notice files that go with every executable this CLI builds. */
	licensePaths: (environment: NodeJS.ProcessEnv) => Array<string>;
	/**
	 * Makes sure that programs for `target` can be built, by adding its runtime package to
	 * the project when that is missing. A checkout has none of these packages.
	 */
	provideRuntime?: (
		target: PackTarget,
		project: Pick<ApplicationBuildContext, "projectRoot" | "environment" | "report">,
		profileEnabled: boolean,
	) => void;
	/**
	 * The runtime pack that builds link against, unless `MALIGATOR_RUNTIME_PACK` names
	 * one. The installation decides, because a checkout prepares packs from its runtime
	 * sources while an installed CLI finds them in packages.
	 */
	runtimePack: RuntimePackLocator;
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

/** The project in the working directory, for a command and the definitions it runs. */
function projectContext(
	{ installation }: CommandContext,
	{ jobs, noCache }: CompileOptions = {},
): Omit<ApplicationBuildContext, "config"> {
	return {
		projectRoot: process.cwd(),
		runtimePack: installation.runtimePack,
		licensePaths: installation.licensePaths,
		environment: process.env,
		report: writeStderr,
		compile: { jobs, noCache },
	};
}

/**
 * What a command that compiles the application works from. It runs the config once, and a
 * build publishes nothing when the config changed after that.
 */
async function applicationRequest<
	Command extends CompileOptions & { readonly configPath?: string },
>(
	command: Command,
	context: CommandContext,
): Promise<ApplicationBuildContext & { command: Command }> {
	const project = projectContext(context, command);
	const settings = new ObservedConfig((observed) =>
		loadBuildConfig(command.configPath, { ...project, ...observed }),
	);
	return {
		...project,
		command,
		config: await settings.current(),
		changedSettings: () => settings.changedInputs()[0],
	};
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
				`\nNext steps\n  maligator run${entry === undefined ? "" : ` ${entry}`}\n  maligator dev\n  maligator test`,
			);
			return;
		}
		if (command.kind === "doctor") {
			const { formatDoctorReport, inspectInstallation } = await import("./doctor.ts");
			const report = await inspectInstallation(
				command,
				context.installation,
				projectContext(context),
			);
			log.info(formatDoctorReport(report));
			if (!report.ready) exitCode = 1;
			return;
		}
		if (command.kind === "cache") {
			runCacheCommand(command);
			return;
		}
		if (command.kind === "build") {
			// Before the config runs, which may take effect outside the build.
			const { target } = await applicationTarget(command);
			if (!process.env[RUNTIME_PACK_OVERRIDE])
				context.installation.provideRuntime?.(
					target,
					projectContext(context),
					command.profile,
				);
			log.info(await buildApplication(await applicationRequest(command, context)));
			return;
		}
		if (command.kind === "run") {
			const { runApplication } = await import("./application-run.ts");
			const outcome = await runApplication(
				await applicationRequest(command, context),
				() => {
					cacheLease?.release();
					releaseZigLocalCaches();
				},
			);
			if (outcome.signal !== null) {
				exitSignal = outcome.signal;
				exitCode = 128 + os.constants.signals[outcome.signal];
			} else exitCode = outcome.status ?? 1;
			return;
		}
		if (command.kind === "dev") {
			const { superviseDevelopment } = await import("./application-development.ts");
			const project = projectContext(context, command);
			await superviseDevelopment({
				...project,
				command,
				loadConfig: (watched) =>
					loadBuildConfig(command.configPath, { ...project, ...watched }),
			});
			return;
		}
		if (command.kind === "test") {
			const { runApplicationTests } = await import("./application-test.ts");
			const status = await runApplicationTests(
				await applicationRequest(command, context),
			);
			if (status !== 0) exitCode = status;
			return;
		}
		await runFfiCommand(command, context);
	} catch (thrown) {
		const error = diskFullOr(thrown);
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
			error instanceof BuildConfigError ||
			error instanceof MaligatorCacheRootError ||
			error instanceof DamagedPackError ||
			error instanceof RuntimeInstallError ||
			error instanceof DiskFullError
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

/** Where `ffi types` writes declarations unless `--out` names another file. */
const FFI_DECLARATIONS_NAME = "maligator-ffi.d.ts";

async function runFfiCommand(
	command: FfiCommand,
	context: CommandContext,
): Promise<void> {
	if (command.action === "setup") {
		await setUpFfi();
		return;
	}
	if (
		command.action === "check" &&
		command.probe !== undefined &&
		context.installation.repositoryRoot === undefined
	)
		commandError(
			"error: 'ffi check --probe' builds a runtime with sanitizers, so run it with the CLI of a Maligator source checkout",
		);
	const projectRoot = process.cwd();
	const requested =
		command.target ?? hostExecutionTarget(process.platform, process.arch).triple;
	const target = PACK_TARGETS.find((candidate) => candidate === requested);
	if (target === undefined)
		commandError(
			`error: no programs are built for ${requested}; pass --target with one of ${PACK_TARGETS.join(", ")}`,
		);
	try {
		const project = projectContext(context);
		const config = await loadBuildConfig(command.configPath, project);
		const { tool: compiler, ...compilation } = bindingCompiler(target, process.env);
		const preparation = {
			projectRoot,
			definitions: project,
			compiler,
			environment: compilation.environment,
			platform: compilation.platform,
			cross: compilation.cross,
			system: compilation.system,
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
					target,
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
							...project,
							command: tests,
							config,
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

/** Fetches the C compiler of Linux programs, after showing what it fetches. */
async function setUpFfi(): Promise<void> {
	const cache = maligatorCacheDirectory();
	const download = pinnedZigDownload(process.platform, process.arch, cache);
	if (download === undefined)
		commandError(
			`error: there is no Zig ${PINNED_ZIG_VERSION} to download for ${process.platform} ${process.arch}; set up C libraries on macOS or Linux, on arm64 or x64`,
		);
	const announcement = [
		`${download.name}, which compiles C libraries for Linux programs`,
		`Source: ${download.url}`,
		`Size: ${formatCacheBytes(download.size!)}`,
		`SHA-256: ${download.sha256}`,
	];
	// The download blocks this thread, so its description has to be written out first.
	await new Promise<void>((resolve) => {
		process.stdout.write(`${announcement.join("\n")}\n`, () => resolve());
	});
	installPinnedDownload(download, cache);
	log.info(`Installed: ${download.directory}`);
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
