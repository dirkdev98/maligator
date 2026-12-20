import { existsSync } from "node:fs";
import * as path from "node:path";
import type { CommandProducers } from "./asset-producers.ts";
import { assertSafeOutputName, resolveOutputName } from "./build-config.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { perfStatsEnabled, sanitizerMode } from "./build-flags.ts";
import { compilerStoreDirectory, maligatorBuildDirectory } from "./cache-root.ts";
import type { BuildCommand, RunCommand } from "./cli.ts";
import { CompilerUnavailableError } from "./compiler-unavailable.ts";
import type { BuildConfigTypeStripper } from "./definition-module.ts";
import type { PackSanitizer, PackTarget, PrimordialPolicy } from "./driver/pack.ts";
import { FfiError } from "./ffi/ffi-error.ts";
import { executionTarget, resolveExecution } from "./platform/execution.ts";
import { nativeRustTarget } from "./toolchain.ts";

/** A prepared runtime pack manifest that replaces the one the installation provides. */
export const RUNTIME_PACK_OVERRIDE = "MALIGATOR_RUNTIME_PACK";

/**
 * Locates the runtime pack the driver links `target`'s executables against and returns
 * its manifest, preparing it first when the installation builds packs from source.
 * `onPrepare` runs once when preparation starts compiling.
 */
export type RuntimePackLocator = (
	target: PackTarget,
	onPrepare: () => void,
	sanitizer: PackSanitizer,
	environment: NodeJS.ProcessEnv,
	primordials: PrimordialPolicy,
	realmsEnabled: boolean,
) => Promise<string>;

/** A request the driver cannot satisfy: compiler diagnostics, or one explanation. */
export class ApplicationBuildError extends Error {
	/** Formatted `file:line:column: message` lines, reported instead of the message. */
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

export interface ApplicationBuildRequest {
	readonly command: BuildCommand | RunCommand;
	readonly assetProducers?: CommandProducers;
	readonly config: ResolvedBuildConfig;
	/** The directory entries, the package name and `.cache/mal-build` resolve from. */
	readonly projectRoot: string;
	readonly runtimePack: RuntimePackLocator;
	readonly runtimeDirectory: string;
	readonly stripTypes: BuildConfigTypeStripper;
	readonly environment: NodeJS.ProcessEnv;
	/** Receives progress and the build summary requested by `--verbose` on stderr. */
	readonly report: (line: string) => void;
}

/**
 * Builds the application's native executable with the driver and returns its path.
 * Options the driver cannot honor are rejected before anything reads the program or
 * touches the output, and the driver's modules load only after that, so a rejected
 * request never loads the compiler.
 */
export async function buildApplication(
	request: ApplicationBuildRequest,
): Promise<string> {
	const { command, config, projectRoot, report } = request;
	rejectUnsupportedOptions(command);
	rejectUnsupportedConfiguration(config);
	const entry = resolveEntry(command, config, projectRoot);
	const { PACK_TARGETS } = await import("./driver/pack.ts");
	const supported = (triple: string | undefined): triple is PackTarget =>
		PACK_TARGETS.some((target) => target === triple);
	const host = nativeRustTarget(process.platform, process.arch);
	const requested = command.kind === "build" ? command.target : undefined;
	if (requested !== undefined && !supported(requested))
		throw new CompilerUnavailableError(
			`build --target ${requested}`,
			`it builds for ${PACK_TARGETS.join(", ")}`,
		);
	const target = requested ?? host;
	if (!supported(target))
		throw new CompilerUnavailableError(
			`maligator ${command.kind} on ${process.platform} ${process.arch}`,
			command.kind === "build"
				? `pass --target with one of ${PACK_TARGETS.join(", ")}`
				: `it runs executables on ${PACK_TARGETS.join(", ")}`,
		);
	const name =
		command.kind === "build" && command.internal.name !== undefined
			? assertSafeOutputName(command.internal.name, "build --name")
			: resolveOutputName(config, projectRoot);
	// Every build links with production placement, byte-identical to a clean build, so
	// `build` and `run` of one project share an executable.
	const output = path.join(
		maligatorBuildDirectory(projectRoot),
		"production",
		...(target === host ? [] : [target]),
		name,
	);
	const pack = await locatePack(request, target, config.engine);

	const [
		{ build },
		{ automaticPolicy },
		{ formatDiagnostic, isCompileError },
		{ LinkerUnavailable, Superseded },
		{ StoreFullError },
	] = await Promise.all([
		import("./driver/build.ts"),
		import("./driver/pool.ts"),
		import("./compiler/diagnostics.ts"),
		import("./driver/link.ts"),
		import("./store/store.ts"),
	]);
	const startedMs = performance.now();
	const participants =
		(command.kind === "build" ? command.compileConcurrency : undefined) ?? 1;
	const schedule = command.compileAuto
		? automaticPolicy()
		: { helpers: participants - 1, coordinatorCompiles: true, spawn: "eager" as const };
	try {
		const ffi =
			Object.keys(config.ffi).length === 0
				? undefined
				: await (
						await import("./ffi/native.ts")
					).prepareNativeFfi(
						config,
						projectRoot,
						request.runtimeDirectory,
						pack,
						request.stripTypes,
						request.environment,
					);
		const outcome = await build({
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
			conditions: config.modules.conditions,
			primordials: config.engine.primordials,
			realms: config.engine.realms,
			engine: config.engine,
			output,
			pack,
			target,
			store: compilerStoreDirectory(),
			schedule,
			persistence: command.persist ? "full" : "off",
		});
		const verbose = command.kind === "build" ? command.internal.verbose : command.verbose;
		if (verbose)
			report(
				`${outcome.mode}: ${outcome.product.path} in ${Math.round(performance.now() - startedMs)} ms ` +
					`(${outcome.trace.workers.length} compiler helpers, ${command.compileAuto ? "automatic" : "fixed"} scheduling)`,
			);
		return outcome.product.path;
	} catch (error) {
		if (isCompileError(error))
			throw new ApplicationBuildError(
				error.message,
				error.diagnostics.map(formatDiagnostic),
			);
		// Outcomes the user acts on, reported in one line like the driver's own CLI does.
		if (
			error instanceof FfiError ||
			error instanceof LinkerUnavailable ||
			error instanceof Superseded ||
			error instanceof StoreFullError
		)
			throw new ApplicationBuildError(error.message);
		throw error;
	}
}

/** Command-line options whose output the driver has no equivalent for yet. */
function rejectUnsupportedOptions(command: BuildCommand | RunCommand): void {
	const rejected = (option: string) =>
		new CompilerUnavailableError(`${command.kind} ${option}`);
	if (command.profile)
		throw rejected(command.profileCompiler === true ? "--profile=compiler" : "--profile");
	if (command.kind === "run") return;
	const { internal } = command;
	if (command.artifactDirectory !== undefined) throw rejected("--artifact");
	if (command.pgo !== undefined)
		throw rejected(command.pgo.kind === "generate" ? "--pgo-generate" : "--pgo");
	if (internal.serializePath !== undefined) throw rejected("--serialize");
	if (internal.emitC) throw rejected("--render-native-c");
	if (!internal.compiled) throw rejected("--no-compiled");
	if (internal.dumpCore) throw rejected("--dump-core");
	if (internal.coreReport !== undefined) throw rejected("--core-report");
}

export function rejectUnsupportedConfiguration(config: ResolvedBuildConfig): void {
	const rejected = (setting: string) =>
		new CompilerUnavailableError(`${setting} in the build configuration`);
	const { modules, engine } = config;
	if (Object.keys(modules.aliases).length > 0) throw rejected("modules.aliases");
	if (engine.eval !== false)
		throw rejected(`engine.eval: ${JSON.stringify(engine.eval)}`);
}

function resolveEntry(
	command: BuildCommand | RunCommand,
	config: ResolvedBuildConfig,
	projectRoot: string,
): string {
	const entry = command.entry ?? config.entry;
	if (entry === undefined)
		throw new ApplicationBuildError(
			"no entrypoint was provided and the build config has no 'entry'; pass an entry or run 'maligator init'",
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
	}: Partial<Pick<ResolvedBuildConfig["engine"], "primordials" | "realms">> = {},
	prepareFixtureVariant = false,
): Promise<string> {
	const { readPackManifest, supportsPackSanitizer } = await import("./driver/pack.ts");
	const sanitizer = sanitizerMode(environment);
	if (!supportsPackSanitizer(target, sanitizer))
		throw new CompilerUnavailableError(`${target} runtime pack with ${sanitizer}`);
	const perfStats = perfStatsEnabled(environment);
	const variantMismatch = (manifest: string): string | undefined => {
		const pack = readPackManifest(manifest);
		if (pack.target !== target)
			return `${manifest} is a runtime pack for ${pack.target}, not ${target}`;
		const packPrimordials = pack.primordials ?? "locked";
		if (packPrimordials !== primordials)
			return `${manifest} is a runtime pack with ${packPrimordials} primordials, expected ${primordials}`;
		if ((pack.realmsEnabled === true) !== realms)
			return `${manifest} is a runtime pack with realms=${pack.realmsEnabled === true}, expected realms=${realms}`;
		const packSanitizer = pack.sanitizer ?? "none";
		if (packSanitizer !== sanitizer)
			return `${manifest} is a runtime pack with sanitizer ${packSanitizer}, not ${sanitizer}`;
		const counters = (enabled: boolean) => (enabled ? "enabled" : "disabled");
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
	let manifest: string;
	try {
		manifest = await runtimePack(
			target,
			() =>
				report(
					`Preparing the ${target} runtime pack; the first build after a runtime change compiles it`,
				),
			sanitizer,
			environment,
			primordials,
			realms,
		);
	} catch (error) {
		throw new ApplicationBuildError(
			`cannot prepare the ${target} runtime pack: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const rejected = variantMismatch(manifest);
	if (rejected !== undefined) throw new ApplicationBuildError(rejected);
	return manifest;
}
