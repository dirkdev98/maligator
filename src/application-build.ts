import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { CommandProducers } from "./asset-producers.ts";
import { assertArtifactDestination, createBuildArtifact } from "./build-artifact.ts";
import { projectAliases } from "./build-config-values.ts";
import {
	assertSafeOutputName,
	BUILD_CONFIG_NAME,
	resolveOutputName,
} from "./build-config.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { perfStatsEnabled, sanitizerMode } from "./build-flags.ts";
import type { SanitizerMode } from "./build-flags.ts";
import {
	compilerStoreDirectory,
	maligatorBuildDirectory,
	maligatorCacheDirectory,
} from "./cache-root.ts";
import type {
	BuildCommand,
	CompileOptions,
	DevCommand,
	RunCommand,
	TestCommand,
} from "./cli.ts";
import { DiskFullError, diskFullOr } from "./disk-full.ts";
import type { BuildOptions, BuildOutcome, LockedWriteAt } from "./driver/build.ts";
import type { PackTarget, PrimordialPolicy } from "./driver/pack.ts";
import { FfiError } from "./ffi/ffi-error.ts";
import { FfiInputs } from "./ffi/inputs.ts";
import { executionTarget, resolveExecution } from "./platform/execution.ts";
import { removeAtProcessEnd } from "./process-scratch.ts";
import { DamagedPackError } from "./runtime-package.ts";
import { nativeRustTarget } from "./toolchain.ts";
import { MALIGATOR_VERSION } from "./version.ts";

/** A prepared runtime pack manifest that replaces the one the installation provides. */
export const RUNTIME_PACK_OVERRIDE = "MALIGATOR_RUNTIME_PACK";

/**
 * The directory that a program takes for the root of its sources. A release sets it, so
 * that the CLI holds no path of the machine that built it.
 */
export const SOURCE_ROOT_OVERRIDE = "MALIGATOR_SOURCE_ROOT";

export const EXPLAIN_LINKING = "MALIGATOR_EXPLAIN_LINKING";
export const EXPLAIN_LINKING_PREFIX = "Linking: ";

const PATCH_PREFETCH_LIMIT = 16 * 1024 * 1024;

/** The one runtime pack that a build links, by everything that tells packs apart. */
interface RuntimePackRequest {
	readonly target: PackTarget;
	/** Where the packages of the project are found. */
	readonly projectRoot: string;
	readonly environment: NodeJS.ProcessEnv;
	readonly sanitizer: SanitizerMode;
	readonly profileEnabled: boolean;
	readonly primordials: PrimordialPolicy;
	readonly realms: boolean;
	/** Whether the pack carries the compiler of an eval-enabled program. */
	readonly runtimeCompiler: boolean;
	/** Runs once, when preparing the pack starts compiling. */
	readonly onPrepare: () => void;
}

/**
 * Locates the manifest of a runtime pack, preparing it first when the installation
 * builds packs from source.
 */
export type RuntimePackLocator = (
	request: RuntimePackRequest,
) => Promise<string> | string;

/** A request the driver cannot satisfy: compiler diagnostics, or one explanation. */
export class ApplicationBuildError extends Error {
	/** Formatted `file:line:column: message` entries, reported instead of the message. */
	readonly diagnostics: ReadonlyArray<string>;

	constructor(message: string, diagnostics: ReadonlyArray<string> = []) {
		super(message);
		Object.defineProperty(this, "name", {
			value: "ApplicationBuildError",
			configurable: true,
		});
		this.diagnostics = diagnostics;
	}
}

export interface ApplicationBuildContext {
	readonly assetProducers?: CommandProducers;
	readonly config: ResolvedBuildConfig;
	/** The first file that `config` was computed from and that changed since. */
	readonly changedSettings?: () => string | undefined;
	/** The directory entries, the package name and `.cache/mal-build` resolve from. */
	readonly projectRoot: string;
	readonly runtimePack: RuntimePackLocator;
	readonly licensePaths: (environment: NodeJS.ProcessEnv) => Array<string>;
	readonly environment: NodeJS.ProcessEnv;
	/** Receives progress and the build summary requested by `--verbose` on stderr. */
	readonly report: (line: string) => void;
	/** The command's own options, for the programs its definitions run. */
	readonly compile: CompileOptions;
}

interface ApplicationBuildRequest extends ApplicationBuildContext {
	readonly command: BuildCommand | RunCommand | DevCommand;
}

/**
 * The compiler store of a command that builds more than once: the user's or, with
 * `--no-cache`, one of its own, so that a later build still finds what an earlier one did.
 */
export function residentStore({ noCache }: CompileOptions): string {
	if (!noCache) return compilerStoreDirectory();
	const store = mkdtempSync(path.join(tmpdir(), "mal-store-"));
	removeAtProcessEnd(store);
	return store;
}

/** Prepares the options shared by one-shot builds and a resident development session. */
export async function prepareApplicationBuild(
	request: ApplicationBuildRequest,
): Promise<BuildOptions & { readonly target: PackTarget }> {
	const { command, config, environment, projectRoot } = request;
	const artifactDirectory =
		command.kind === "build" ? command.artifactDirectory : undefined;
	// Refused before compiling, and checked again once the artifact is written.
	if (artifactDirectory !== undefined)
		withArtifactErrors(() => assertArtifactDestination(artifactDirectory));
	const entry = resolveEntry(command, config, projectRoot);
	const { host, target } = await applicationTarget(command);
	const name =
		command.kind === "build" && command.name !== undefined
			? assertSafeOutputName(command.name, "build --name")
			: resolveOutputName(config, projectRoot);
	// Only `build` names a file for the user to keep. The others run what they built. A
	// program can tell a production build from another, so one never replaces the other.
	const output =
		command.kind === "build"
			? path.join(
					maligatorBuildDirectory(projectRoot),
					command.production ? "production" : "development",
					...(target === host ? [] : [target]),
					name,
				)
			: { cache: maligatorCacheDirectory(), program: name };
	const pack = await locatePack(request, target, config.engine, {
		profileEnabled: command.kind === "build" && command.profile,
	});

	const { automaticPolicy } = await import("./driver/pool.ts");
	return await withApplicationBuildErrors(async () => {
		// A development session prepares the libraries itself, for every generation.
		const ffi =
			command.kind === "dev" ? undefined : await prepareApplicationFfi(request, pack);
		const keepsRecords = command.kind === "dev" || !command.noCache;
		return {
			entry,
			...(request.assetProducers === undefined
				? {}
				: { assetProducers: request.assetProducers }),
			execution: resolveExecution(command, config, {
				compiled: true,
				optimization:
					command.kind === "build" && command.production ? "full" : "development",
				target: executionTarget(target),
			}),
			...(ffi === undefined ? {} : { ffi }),
			...(request.changedSettings === undefined
				? {}
				: { changedSettings: request.changedSettings }),
			conditions: config.modules.conditions,
			aliases: projectAliases(config, projectRoot),
			primordials: config.engine.primordials,
			realms: config.engine.realms,
			engine: config.engine,
			output,
			...(environment[SOURCE_ROOT_OVERRIDE]
				? { sourceRoot: path.resolve(environment[SOURCE_ROOT_OVERRIDE]) }
				: {}),
			pack,
			target,
			store: command.kind === "dev" ? residentStore(command) : compilerStoreDirectory(),
			schedule: automaticPolicy(command.jobs),
			stripped: true,
			processEnds: command.kind === "build",
			explainLinking: environment[EXPLAIN_LINKING] === "1",
			persistence: keepsRecords ? "full" : "off",
			// Patching reuses records and requires an image without linked C libraries.
			...(command.kind !== "build" && keepsRecords && Object.keys(config.ffi).length === 0
				? { placement: "auto" }
				: {}),
		};
	});
}

export async function applicationTarget(
	command: ApplicationBuildRequest["command"] | TestCommand,
) {
	const { PACK_TARGETS } = await import("./driver/pack.ts");
	const supported = (triple: string | undefined): triple is PackTarget =>
		PACK_TARGETS.some((target) => target === triple);
	const host = nativeRustTarget(process.platform, process.arch);
	const requested = command.kind === "build" ? command.target : undefined;
	if (requested !== undefined && !supported(requested))
		throw new ApplicationBuildError(
			`unknown build target '${requested}'; pass --target with one of ${PACK_TARGETS.join(", ")}`,
		);
	const target = requested ?? host;
	if (!supported(target))
		throw new ApplicationBuildError(
			`Maligator has no runtime for ${process.platform} ${process.arch}; ${
				command.kind === "build"
					? "pass --target with"
					: `run 'maligator ${command.kind}' on`
			} one of ${PACK_TARGETS.join(", ")}`,
		);
	return { host, target };
}

async function prepareApplicationFfi(
	request: ApplicationBuildContext,
	pack: string,
	inputs?: FfiInputs,
) {
	const { config } = request;
	if (Object.keys(config.ffi).length === 0) return undefined;
	const { prepareNativeFfi } = await import("./ffi/native.ts");
	return await prepareNativeFfi(config, request, pack, inputs);
}

/** The C libraries of a watch session, prepared again once one of their inputs changes. */
export class WatchedFfi {
	readonly #request: ApplicationBuildContext;
	readonly #pack: string;
	#ffi: BuildOptions["ffi"];
	#inputs: FfiInputs | undefined;

	constructor(request: ApplicationBuildContext, pack: string) {
		this.#request = request;
		this.#pack = pack;
	}

	async current(): Promise<BuildOptions["ffi"]> {
		if (this.#ffi !== undefined && this.#ffi.changedInput() === undefined)
			return this.#ffi;
		// A failed preparation has to leave no libraries behind, so that every generation
		// tries again, and its own inputs, so that the session waits for one to change.
		this.#ffi = undefined;
		const inputs = (this.#inputs = new FfiInputs());
		this.#ffi = await withApplicationBuildErrors(() =>
			prepareApplicationFfi(this.#request, this.#pack, inputs),
		);
		return this.#ffi;
	}

	changedInputs(): Array<string> {
		const changed = this.#inputs?.changed();
		return changed === undefined ? [] : [changed];
	}
}

/**
 * Prints what the build found out about the program. A command that builds more than once
 * keeps `printed` for as long as it runs, so that it says each thing once.
 */
export function printApplicationBuildSummary(
	command: { readonly verbose?: boolean },
	outcome: BuildOutcome,
	report: ApplicationBuildRequest["report"],
	printed = new Set<string>(),
): void {
	const print = (line: string) => {
		if (!printed.has(line)) report(line);
		printed.add(line);
	};
	const unlinked = outcome.trace.details.unlinkedLocales as
		| ReadonlyArray<string>
		| undefined;
	if (unlinked !== undefined)
		print(
			`note: the program has no locale data for ${unlinked.map((tag) => `'${tag}'`).join(", ")}, which it names; ` +
				`list the languages in engine.intl.languages to add them`,
		);
	const writes = outcome.trace.details.lockedWrites as
		| ReadonlyArray<LockedWriteAt>
		| undefined;
	for (const { file, line, column, target } of writes ?? [])
		print(
			`warning: ${file}:${line}:${column}: changing ${target} throws a TypeError, since built-ins are locked; ` +
				`set engine.primordials to "mutable" to allow it`,
		);
	if (command.verbose) {
		const { counters, marks, workers } = outcome.trace;
		const elapsed = Math.round(marks.published! - marks.buildStart!);
		report(
			`${outcome.mode}: ${outcome.product.path} in ${elapsed} ms (` +
				`${counters.sourceBytesRead} source bytes read, ` +
				`${workers.length} compiler helpers, ${counters.linkJobs} links)`,
		);
	}
}

/** Loads the compiler only after the request passes the product's option checks. */
export async function buildApplication(
	request: ApplicationBuildRequest,
): Promise<string> {
	const options = await prepareApplicationBuild(request);
	const { build } = await import("./driver/build.ts");
	const outcome = await withApplicationBuildErrors(() => build(options));
	const { patchJobs, linkJobs } = outcome.trace.counters;
	if (
		request.command.kind === "run" &&
		patchJobs > 0 &&
		linkJobs === 0 &&
		outcome.product.size <= PATCH_PREFETCH_LIMIT
	) {
		// None of a cloned file is in the page cache. Reading it at once is faster than
		// having the program fault its pages in one by one as it starts.
		try {
			readFileSync(outcome.product.path);
		} catch {
			// A prefetch failure leaves execution to report any problem with the file.
		}
	}

	printApplicationBuildSummary(request.command, outcome, request.report);
	const { fullInstallerUses } = outcome.trace.details;
	if (Array.isArray(fullInstallerUses)) {
		for (const use of fullInstallerUses) {
			if (typeof use === "string") request.report(`${EXPLAIN_LINKING_PREFIX}${use}`);
		}
	}
	const { command, environment, licensePaths } = request;
	if (command.kind !== "build" || command.artifactDirectory === undefined)
		return outcome.product.path;
	const { artifactDirectory, production } = command;
	return withArtifactErrors(
		() =>
			createBuildArtifact({
				binaryPath: outcome.product.path,
				binaryIdentity: outcome.product.identity,
				directory: artifactDirectory,
				licensePaths: licensePaths(environment),
				version: MALIGATOR_VERSION,
				target: options.target,
				production,
			}).directory,
	);
}

function withArtifactErrors<T>(operation: () => T): T {
	try {
		return operation();
	} catch (thrown) {
		const error = diskFullOr(thrown);
		if (error instanceof DiskFullError) throw error;
		throw new ApplicationBuildError(
			`could not create artifact: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

/** Generated modules have no file, and an edit may remove one before it is reported. */
function sourceLine(file: string, line: number): string | undefined {
	try {
		return readFileSync(file, "utf8").split(/\r?\n/)[line - 1];
	} catch {
		return undefined;
	}
}

export async function withApplicationBuildErrors<T>(
	operation: () => Promise<T>,
): Promise<T> {
	try {
		return await operation();
	} catch (thrown) {
		const error = diskFullOr(thrown);
		const [
			{ formatDiagnostic, formatDiagnosticFrame, isCompileError },
			{ LinkerUnavailable },
			{ DestinationError, Superseded },
		] = await Promise.all([
			import("./compiler/diagnostics.ts"),
			import("./driver/linker.ts"),
			import("./driver/destination.ts"),
		]);
		if (isCompileError(error)) {
			const { diagnostics, root } = error;
			throw new ApplicationBuildError(
				error.message,
				diagnostics.map((diagnostic) => {
					const line =
						root && sourceLine(path.resolve(root, diagnostic.file), diagnostic.line);
					return line
						? formatDiagnosticFrame(diagnostic, line)
						: formatDiagnostic(diagnostic);
				}),
			);
		}
		// Outcomes the user acts on, reported in one line like the driver's own CLI does.
		if (
			error instanceof DiskFullError ||
			error instanceof FfiError ||
			error instanceof DamagedPackError ||
			error instanceof LinkerUnavailable ||
			error instanceof DestinationError ||
			error instanceof Superseded
		)
			throw new ApplicationBuildError(error.message);
		throw error;
	}
}

/**
 * Reports why a build in a watch session gave no program. Returns whether it failed: an
 * input that changed during it only makes the session build again.
 */
export async function reportWatchedFailure(
	error: unknown,
	projectRoot: string,
	report: (line: string) => void,
): Promise<boolean> {
	const { StaleInput } = await import("./driver/destination.ts");
	if (error instanceof StaleInput) {
		const input = path.relative(projectRoot, error.input);
		report(`${input} changed during the build; building again`);
		return false;
	}
	if (error instanceof ApplicationBuildError && error.diagnostics.length > 0)
		for (const diagnostic of error.diagnostics) report(diagnostic);
	else report(`error: ${error instanceof Error ? error.message : String(error)}`);
	return true;
}

function resolveEntry(
	command: ApplicationBuildRequest["command"],
	config: ResolvedBuildConfig,
	projectRoot: string,
): string {
	const entry = command.entry ?? config.entry;
	if (entry === undefined)
		throw new ApplicationBuildError(
			existsSync(path.resolve(projectRoot, command.configPath ?? BUILD_CONFIG_NAME))
				? "no entrypoint was provided and the build config has no 'entry'; pass one or add it there"
				: "no entrypoint was provided; pass one or run 'maligator init'",
		);
	const resolved = path.resolve(projectRoot, entry);
	if (!existsSync(resolved))
		throw new ApplicationBuildError(`entrypoint does not exist: ${resolved}`);
	return resolved;
}

export async function locatePack(
	{
		environment,
		projectRoot,
		runtimePack,
		report,
	}: Pick<
		ApplicationBuildRequest,
		"environment" | "projectRoot" | "runtimePack" | "report"
	>,
	target: PackTarget,
	{
		primordials = "locked",
		realms = false,
		eval: evalPolicy = false,
	}: Partial<Pick<ResolvedBuildConfig["engine"], "primordials" | "realms" | "eval">> = {},
	{
		prepareFixtureVariant = false,
		profileEnabled = false,
		preparedFixturePacks,
		fixturePacksMayMiss = false,
	}: {
		prepareFixtureVariant?: boolean;
		profileEnabled?: boolean;
		preparedFixturePacks?: ReadonlyArray<string>;
		/** For a build that the runner's selection of packs doesn't cover. */
		fixturePacksMayMiss?: boolean;
	} = {},
): Promise<string> {
	const { readPackManifest, supportsPackSanitizer } = await import("./driver/pack.ts");
	const sanitizer = sanitizerMode(environment);
	if (!supportsPackSanitizer(target, sanitizer))
		throw new ApplicationBuildError(
			`no ${target} runtime is built with ${sanitizer}; unset MAL_${sanitizer.toUpperCase()}`,
		);
	const runtimeCompiler = evalPolicy === true;
	// The runtime compiler runs in a private realm, so an eval-enabled program needs a
	// realms pack even when its own policy leaves ShadowRealm out.
	const packRealms = realms || runtimeCompiler;
	const perfStats = perfStatsEnabled(environment);
	const variantMismatch = (manifest: string): string | undefined => {
		const pack = readPackManifest(manifest);
		if (pack.target !== target)
			return `${manifest} is a runtime pack for ${pack.target}, not ${target}`;
		if ((pack.runtimeCompiler !== undefined) !== runtimeCompiler)
			return runtimeCompiler
				? `${manifest} is a runtime pack without the runtime compiler component, which engine.eval: true needs`
				: `${manifest} is a runtime pack with the runtime compiler component, which only engine.eval: true links`;
		const packPrimordials = pack.primordials ?? "locked";
		if (packPrimordials !== primordials)
			return `${manifest} is a runtime pack with ${packPrimordials} primordials, expected ${primordials}`;
		if ((pack.realmsEnabled === true) !== packRealms)
			return `${manifest} is a runtime pack with realms=${pack.realmsEnabled === true}, expected realms=${packRealms}`;
		const packSanitizer = pack.sanitizer ?? "none";
		if (packSanitizer !== sanitizer)
			return `${manifest} is a runtime pack with sanitizer ${packSanitizer}, not ${sanitizer}`;
		const counters = (enabled: boolean) => (enabled ? "enabled" : "disabled");
		const packProfile = pack.profileEnabled ?? false;
		if (packProfile !== profileEnabled)
			return `${manifest} is a runtime pack with profiling ${counters(packProfile)}, expected ${counters(profileEnabled)}`;
		const packPerfStats = pack.perfStats ?? false;
		if (packPerfStats !== perfStats)
			return `${manifest} is a runtime pack with performance counters ${counters(packPerfStats)}, not ${counters(perfStats)}`;
		return undefined;
	};
	const override = environment[RUNTIME_PACK_OVERRIDE];
	if (override) {
		const manifest = path.resolve(projectRoot, override);
		if (!existsSync(manifest))
			throw new ApplicationBuildError(
				`no runtime pack at ${manifest}, which ${RUNTIME_PACK_OVERRIDE} names`,
			);
		const rejected = variantMismatch(manifest);
		if (rejected === undefined) return manifest;
		// Native setup prewarms one variant for the project. Individual fixtures
		// can opt into a different compile-time configuration.
		if (!prepareFixtureVariant) throw new ApplicationBuildError(rejected);
	}
	if (preparedFixturePacks !== undefined) {
		const match = preparedFixturePacks.find(
			(manifest) => variantMismatch(manifest) === undefined,
		);
		if (match !== undefined) return match;
		if (!fixturePacksMayMiss)
			throw new ApplicationBuildError(
				`No prepared fixture pack for ${target} with sanitizer=${sanitizer}, primordials=${primordials}, realms=${packRealms}, runtime compiler=${runtimeCompiler}, profiling=${profileEnabled}, counters=${perfStats}. The native test pack selection must include this variant.`,
			);
	}
	let manifest: string;
	try {
		manifest = await runtimePack({
			target,
			projectRoot,
			environment,
			sanitizer,
			profileEnabled,
			primordials,
			realms: packRealms,
			runtimeCompiler,
			onPrepare: () =>
				report(
					`Preparing the ${target} runtime pack; the first build after a runtime change compiles it`,
				),
		});
	} catch (error) {
		if (error instanceof ApplicationBuildError) throw error;
		if (error instanceof DamagedPackError) throw new ApplicationBuildError(error.message);
		throw new ApplicationBuildError(
			`cannot prepare the ${target} runtime pack: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const rejected = variantMismatch(manifest);
	if (rejected !== undefined)
		throw new ApplicationBuildError(
			`${rejected}; build with the CLI of a Maligator source checkout, which prepares it, or set ${RUNTIME_PACK_OVERRIDE} to a pack that fits`,
		);
	return manifest;
}
