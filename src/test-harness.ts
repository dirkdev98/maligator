import { execFileSync, spawn } from "node:child_process";
/** Builds native fixtures with shared compilation caches and caller-owned scratch. */
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import * as path from "node:path";
import { collectEmbeddedAssets, embedDeclarationsOf } from "./assets.ts";
import { buildDerivationFromConfig, resolveBuildConfig } from "./build-config.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { normalizeNativeFeatures } from "./build-flags.ts";
import type { NativeHostFeatures } from "./build-flags.ts";
import { compileBuildFrontend } from "./build-frontend-cache.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import { ensureCompilerWire } from "./compiler-bake.ts";
import type { CompilerBakeInput } from "./compiler-bake.ts";
import type { CoreOptimizationBenchmarkAblation } from "./compiler/core/core-optimization-families.ts";
import {
	stripCompactTypes,
	TYPE_STRIPPER_IDENTITY,
} from "./compiler/frontend/compact-type-strip.ts";
import {
	imageNeedsHostEventLoop,
	imageUsesHost,
	linkTransfersStreams,
} from "./compiler/frontend/host-modules.ts";
import { buildModuleGraph } from "./compiler/frontend/module-graph.ts";
import type { ModuleGoal } from "./compiler/frontend/module-graph.ts";
import { loadEntrypointAndRunSemanticAnalysis } from "./compiler/frontend/semantic-program.ts";
import { compileSemanticProgramToProgramImage } from "./compiler/pipeline/compile-core.ts";
import {
	compileEntrypointForNativeOverlay,
	compileEntrypointToBuffer,
} from "./compiler/pipeline/compile-program.ts";
import { compileWorkerImages } from "./compiler/pipeline/compile-worker-images.ts";
import type { CompiledWorkerImage } from "./compiler/pipeline/compile-worker-images.ts";
import { embeddedCompilerOptions } from "./compiler/pipeline/embedded-compiler-options.ts";
import { compilerProgramFactsFromConfig } from "./compiler/shared/compiler-facts.ts";
import {
	emitProgramImage,
	emitProgramTranslationUnits,
} from "./compiler/target/emit-program-image.ts";
import type { TranslationUnitPolicy } from "./compiler/target/emit-program-image.ts";
import { emitWorkerImageTranslationUnits } from "./compiler/target/emit-worker-images.ts";
import { lowerNativeStorage } from "./compiler/target/lower-native-storage.ts";
import type { NativeStackRoots } from "./compiler/target/lower-native-storage.ts";
import { serializeRuntimeImage } from "./compiler/target/program-image-codec.ts";
import type { ProgramImage } from "./compiler/target/program-image.ts";
import type { NativeSplitPolicy } from "./compiler/target/split-native-function.ts";
import { cacheFrontendWire } from "./frontend-cache.ts";
import { buildDevelopmentRunner, buildLocalBinary } from "./local-build.ts";
import type { GeneratedObjectMeasurement, LocalBuildResult } from "./local-build.ts";
import { resolveNativeBuildContext } from "./native-build-context.ts";
import type {
	BuildCacheEvent,
	NativeBuildContext,
	NativeBuildCommandResourceEvent,
	NativeBuildPhaseEvent,
} from "./native-build-context.ts";
import { resolveNativeHostFeatures } from "./native-host-components.ts";
import type { ProgramProfileRequest } from "./native-profile.ts";
import { removeAtProcessEnd } from "./process-scratch.ts";
import type { MaligatorIntlFeature } from "./public-api.d.ts";
import { recordTestTelemetry } from "./test-telemetry.ts";
import {
	cacheDevelopmentWorkerManifest,
	workerManifestArguments,
} from "./worker-image-cache.ts";

/** Entry-point C drivers linked with the emitted runtime image. */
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

const compilerSourceDirectory = path.resolve("src");
const compilerEntrypoint = path.resolve("src/compiler/pipeline/eval-compiler-entry.mts");
let harnessArtifactDirectory: string | undefined;

/** The `<pid>-` name lets cache maintenance remove the directory of a killed process. */
function defaultHarnessArtifactDirectory(): string {
	if (harnessArtifactDirectory !== undefined) return harnessArtifactDirectory;
	const ownedDirectory = process.env.MAL_TEST_ARTIFACT_DIRECTORY;
	const parent =
		ownedDirectory ?? path.join(maligatorCacheDirectory(), "work", "test-harness");
	mkdirSync(parent, { recursive: true });
	harnessArtifactDirectory = mkdtempSync(path.join(parent, `${String(process.pid)}-`));
	if (ownedDirectory === undefined) removeAtProcessEnd(harnessArtifactDirectory);
	return harnessArtifactDirectory;
}

function defaultCompilerBake(): CompilerBakeInput {
	return {
		kind: "source",
		sourceDirectory: compilerSourceDirectory,
		entrypoint: compilerEntrypoint,
		bake: () =>
			compileEntrypointToBuffer(compilerEntrypoint, {
				...embeddedCompilerOptions(compilerSourceDirectory),
				stripTypes: stripCompactTypes,
			}),
		bakeProgram: () =>
			compileEntrypointForNativeOverlay(compilerEntrypoint, {
				...embeddedCompilerOptions(compilerSourceDirectory),
				stripTypes: stripCompactTypes,
			}),
	};
}

/** Reuse the canonical compiler wire without compiling its optional native companion. */
export function prebuiltCompilerBake(): CompilerBakeInput {
	return { kind: "prebuilt", path: ensureCompilerWire(defaultCompilerBake()) };
}

/**
 * Collect at every safepoint + poison freed cells: GCs land while callbacks,
 * suspended fibers, and in-flight promise reactions are live, so a missed root
 * corrupts loudly. The near-universal second run for every native test.
 *
 * Runtime compilation (eval, Function, ShadowRealm) runs the embedded compiler,
 * where verifying the whole heap at each of its safepoints costs minutes per eval;
 * it collects every 1000 safepoints instead, as in the Test262 GC dimension. The
 * dedicated compiler root-safety test owns that boundary.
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

export interface BuildOptions {
	/** Path to the JS/TS entry fixture. */
	fixture: string;
	/** Base name for the emitted `.c` and linked binary. */
	name: string;
	/** Native codegen (default) vs the bytecode interpreter (Tier B root walk). */
	compiled?: boolean;
	/** Explicit entry parse goal for fixtures whose semantics are script-specific. */
	entryGoal?: ModuleGoal;
	/** Initial script strictness; explicit source directives still take effect. */
	entryStrict?: boolean;
	/** C driver override. Images that need the event loop upgrade the standard Test262 driver. */
	mainFile?: string;
	/** Artifact directory; defaults to process-scoped shared-cache work space. */
	outDir?: string;
	/**
	 * Include runtime eval / new Function (embed the baked compiler). Defaults to
	 * true — internal tooling opts in. Set false to build the runtime-disabled
	 * `engine.eval: false` / `"compile-check"` archive (no compiler embed;
	 * eval/Function throw EvalError at runtime).
	 */
	evalEnabled?: boolean;
	/**
	 * Include the Realm surface. Defaults to true — internal tooling opts in. Set
	 * false to build the `engine.realms: false` archive (`-DMAL_REALMS=0`).
	 */
	realmsEnabled?: boolean;
	/**
	 * Include the Intl (ICU4X) surface. Defaults to true. Set false to build the
	 * `engine.intl: false` archive (no ICU crates / baked CLDR data, no Intl global).
	 */
	intlEnabled?: boolean;
	/**
	 * Selected Intl services (engine.intl.features service names); omitted/[] = all.
	 * A subset drops the rest's icu sub-crate + baked data. Ignored if intlEnabled is
	 * false.
	 */
	intlFeatures?: Array<MaligatorIntlFeature>;
	/**
	 * Include the RegExp engine (regress). Defaults to true. Set false to build the
	 * `engine.regexp: false` archive (no regress; RegExp uninstalled, String regex
	 * methods throw).
	 */
	regexpEnabled?: boolean;
	/** Include Temporal and its calendar/time-zone data. Defaults to true internally. */
	temporalEnabled?: boolean;
	/** Compile the production profile recorder into this native fixture. */
	profileEnabled?: boolean;
	/** Use the probed production native plan (LTO and stripping where supported). */
	production?: boolean;
	/** Compile a production build with the program's own clang profile. */
	programProfile?: ProgramProfileRequest;
	/** Include the compiler bridge exposed to the internal test drivers. */
	toolchainBridge?: boolean;
	/**
	 * Native root mode. Fixtures that check shadow-frame publication build with the
	 * precise roots that Wasm emission keeps, and opt out of stack scanning.
	 */
	nativeStackRoots?: NativeStackRoots;
	/**
	 * Emit bounded, independently cached translation units. Defaults to true so
	 * internal fixtures exercise the same object-cache path as product builds.
	 */
	translationUnits?: boolean;
	/** Override deterministic generated-unit sizing for measurement experiments. */
	translationUnitPolicy?: TranslationUnitPolicy;
	/** Override when oversized native functions are outlined into parts. */
	nativeFunctionSplit?: NativeSplitPolicy;
	/**
	 * A fully-resolved build config to build under. When provided it wins over the
	 * flat `evalEnabled` / `intlEnabled` / `intlFeatures`
	 * fields (used by the size bench to build a matrix of real config profiles);
	 * otherwise a config is reconstructed from those flags.
	 */
	config?: ResolvedBuildConfig;
	/** Override the eval compiler source, primarily for explicit prebuilt-wire checks. */
	compilerBake?: CompilerBakeInput;
	/** Override native build environment, primarily for compile-time instrument tests. */
	environment?: NodeJS.ProcessEnv;
	/** Observe persistent frontend-cache reuse in focused harness tests. */
	onFrontendCacheEvent?: (event: { cache: "hit" | "miss"; entrypoint: string }) => void;
	/** Benchmark-only omission of one optimizer family; never exposed by the product CLI. */
	coreOptimizationBenchmarkAblation?: CoreOptimizationBenchmarkAblation;
	/** Override the native artifact root for isolated build-cost measurements. */
	cacheDirectory?: string;
	/** Isolate generated-object samples without rebuilding runtime archives. */
	nativeObjectCacheVariant?: string;
	/** Isolate final-link samples while retaining generated-object reuse. */
	nativeLinkCacheVariant?: string;
	/** Observe native artifact reuse without suppressing harness telemetry. */
	onNativeCacheEvent?: (event: BuildCacheEvent) => void;
	/** Observe generated C object measurement and reuse. */
	onGeneratedObject?: (event: GeneratedObjectMeasurement) => void;
	/** Observe native build phase time, unit, and byte attribution. */
	onNativeBuildPhase?: (event: NativeBuildPhaseEvent) => void;
	/** Measure non-generated native tools too; generated object compiles are always measured. */
	measureNativeBuildResources?: boolean;
	/** Observe measured native command time, CPU, and peak RSS attributed to the subject. */
	onNativeCommandResource?: (
		event: NativeBuildCommandResourceEvent & { readonly subject: string },
	) => void;
}

export interface BuildNativeBinaryResult extends LocalBuildResult {
	/** Exact optimized image linked into this binary. Diagnostic/profile callers
	 * can bind metadata to the executable without recompiling the frontend. */
	readonly programImage: ProgramImage;
}

/**
 * Compile a fixture through the full pipeline (semantic → ir → opt → regalloc →
 * lower → emit) and link it into a runnable binary. Returns the binary path.
 */
export function buildNativeBinary(options: BuildOptions): string {
	return buildNativeBinaryResult(options).binaryPath;
}

/** Compile and link a fixture, retaining the exact context and linked artifacts. */
export function buildNativeBinaryResult(options: BuildOptions): BuildNativeBinaryResult {
	const config = resolveHarnessBuildConfig(options);
	const compiled = compileFixtureProgramImage(options, config);
	const workerImages = compiled.workerImages;
	const programImage =
		options.nativeStackRoots === "precise"
			? lowerNativeStorage(compiled.programImage, "precise")
			: compiled.programImage;
	const linked = linkProgramImage(
		options,
		config,
		programImage,
		options.compiled ?? true,
		options.name,
		workerImages,
	);
	return { ...linked, programImage };
}

/**
 * Link an already-lowered program image through the ordinary native harness.
 * Backend boundary tests use this to share one handcrafted image without
 * introducing a source-only compiler hook for advisory target metadata.
 */
export function buildNativeProgramImage(
	image: ProgramImage,
	options: Omit<BuildOptions, "fixture">,
): string {
	return buildNativeProgramImageResult(image, options).binaryPath;
}

export function buildNativeProgramImageResult(
	image: ProgramImage,
	options: Omit<BuildOptions, "fixture">,
): BuildNativeBinaryResult {
	const harnessOptions: BuildOptions = {
		...options,
		fixture: image.runtime.entrypointPath,
	};
	const config = resolveHarnessBuildConfig(harnessOptions);
	const linked = linkProgramImage(
		harnessOptions,
		config,
		image,
		options.compiled ?? true,
		options.name,
	);
	return { ...linked, programImage: image };
}

function resolveHarnessBuildConfig(options: BuildOptions): ResolvedBuildConfig {
	// Reuse the real build-config resolution so semantic capabilities and
	// output suffix, Cargo features, and C defines match the CLI exactly.
	return (
		options.config ??
		resolveBuildConfig({
			engine: {
				primordials: "mutable",
				eval: options.evalEnabled ?? true,
				realms: options.realmsEnabled ?? true,
				regexp: options.regexpEnabled ?? true,
				temporal: options.temporalEnabled ?? true,
				intl: {
					enabled: options.intlEnabled ?? true,
					features: options.intlFeatures ?? [],
				},
			},
		})
	);
}

function compileFixtureProgramImage(
	options: BuildOptions,
	config: ResolvedBuildConfig,
): { programImage: ProgramImage; workerImages: ReadonlyArray<CompiledWorkerImage> } {
	const entrypoint = path.resolve(options.fixture);
	const startedAtMs = Date.now();
	const startedAt = performance.now();
	let cache: "hit" | "miss" = "miss";
	try {
		const canReuseFrontend =
			options.entryGoal === undefined &&
			options.entryStrict === undefined &&
			options.profileEnabled !== true &&
			options.coreOptimizationBenchmarkAblation === undefined;
		if (canReuseFrontend) {
			const frontend = compileBuildFrontend({
				entrypoint,
				config,
				stripTypes: stripCompactTypes,
				stripperIdentity: TYPE_STRIPPER_IDENTITY,
				enforcePolicies: false,
			});
			cache = frontend.cache;
			options.onFrontendCacheEvent?.({ cache: frontend.cache, entrypoint });
			return { programImage: frontend.programImage, workerImages: frontend.workerImages };
		}
		const semanticProgram = loadEntrypointAndRunSemanticAnalysis(entrypoint, {
			buildConfig: config,
			stripTypes: stripCompactTypes,
			entryGoal: options.entryGoal,
			entryStrict: options.entryStrict,
		});
		// Tests intentionally bypass build policy so disabled-feature fixtures can
		// compile and assert the runtime behavior of the reduced engine.
		const programImage = compileSemanticProgramToProgramImage(semanticProgram, {
			facts: compilerProgramFactsFromConfig(config),
			profile: options.profileEnabled,
			coreOptimizationBenchmarkAblation: options.coreOptimizationBenchmarkAblation,
		});
		const workerOptions = {
			buildConfig: config,
			stripTypes: stripCompactTypes,
			enforcePolicies: false,
			coreOptimizationBenchmarkAblation: options.coreOptimizationBenchmarkAblation,
		};
		const graph = buildModuleGraph(entrypoint, {
			...workerOptions,
			entryGoal: options.entryGoal,
			entryStrict: options.entryStrict,
		});
		return { programImage, workerImages: compileWorkerImages(graph, workerOptions) };
	} finally {
		recordTestTelemetry({
			phase: "frontend",
			label: entrypoint,
			startedAtMs,
			durationMs: performance.now() - startedAt,
			cache,
			config: buildDerivationFromConfig(config).cacheSuffix || "default",
		});
	}
}

function linkProgramImage(
	options: BuildOptions,
	config: ResolvedBuildConfig,
	image: ProgramImage,
	compiled: boolean,
	name: string,
	workerImages: ReadonlyArray<CompiledWorkerImage> = [],
): LocalBuildResult {
	const fixtureDirectory = path.dirname(path.resolve(options.fixture));
	// A custom C driver can use host components that the JavaScript image never names.
	const customDriver =
		options.mainFile !== undefined &&
		path.resolve(options.mainFile) !== path.resolve(HOST_MAIN);
	const hostInstalls = [image, ...workerImages.map((worker) => worker.image)].map(
		({ runtime }) => runtime.hostInstalls,
	);
	const emitOptions = {
		// Fixtures usually live in fresh temporary directories; naming files from there
		// keeps the source-file table, and so its object, identical between runs.
		sourcePath: (file: string) =>
			path.isAbsolute(file) ? path.relative(fixtureDirectory, file) : file,
		partitionRoot: fixtureDirectory,
		compiled,
		fullBuiltinMembers: customDriver,
		receivesStreams: linkTransfersStreams(hostInstalls),
		// Internal fixtures exercise the production asset path, compressed copies included.
		assets: collectEmbeddedAssets(
			embedDeclarationsOf([
				image.runtime,
				...workerImages.map((worker) => worker.image.runtime),
			]),
			undefined,
			true,
		),
		toolchainBridge: options.toolchainBridge ?? true,
		nativeFunctionSplit: options.nativeFunctionSplit,
		onRendererBailout: ({
			file,
			name,
		}: {
			readonly file: string;
			readonly name: string;
		}) => {
			throw new Error(
				`native code generation declined ${file}: ${name || "<anonymous>"}`,
			);
		},
	};
	const mainSource =
		options.translationUnits === false
			? emitProgramImage(image, emitOptions)
			: emitProgramTranslationUnits(image, emitOptions, options.translationUnitPolicy);
	const workerUnits = emitWorkerImageTranslationUnits(workerImages, emitOptions);
	const cSource = [
		...(typeof mainSource === "string" ? [mainSource] : mainSource),
		...workerUnits,
	];
	const usesHost = hostInstalls.some(imageUsesHost);
	let mainFile = options.mainFile;
	if (
		(mainFile === undefined ||
			path.resolve(mainFile) === path.resolve("runtime/test262_main.c")) &&
		(usesHost ||
			imageNeedsHostEventLoop(image.runtime.hostInstalls) ||
			workerImages.length > 0)
	) {
		mainFile = HOST_MAIN;
	}
	const { context, cacheSuffix } = resolveHarnessNativeContext(
		options,
		config,
		name,
		resolveNativeHostFeatures(hostInstalls, customDriver),
	);
	return buildLocalBinary({
		context,
		name,
		cSource,
		verbose: false,
		mainFile,
		outDir: options.outDir ?? defaultHarnessArtifactDirectory(),
		cacheSuffix,
		objectCacheVariant: options.nativeObjectCacheVariant,
		linkCacheVariant: options.nativeLinkCacheVariant,
		onGeneratedObject: (event) => {
			const largestDefinition = [...(event.definitions ?? [])].sort(
				(left, right) => right.sourceCodeUnits - left.sourceCodeUnits,
			)[0];
			recordTestTelemetry({
				phase: "generated object cache",
				label: options.fixture,
				startedAtMs: Date.now() - (event.compileDurationMs ?? 0),
				durationMs: event.compileDurationMs ?? 0,
				cache: event.cache,
				config: cacheSuffix || "default",
				unit: event.unit,
				role: event.role,
				generatedKind: event.generatedKind,
				sourceBytes: event.sourceBytes,
				objectBytes: event.objectBytes,
				userCpuMs: event.userCpuMs ?? undefined,
				systemCpuMs: event.systemCpuMs ?? undefined,
				peakRssBytes: event.peakRssBytes,
				scheduledCompileDurationMs: event.scheduledCompileDurationMs,
				largestDefinition: largestDefinition?.symbol,
				largestDefinitionCodeUnits: largestDefinition?.sourceCodeUnits,
			});
			options.onGeneratedObject?.(event);
		},
	});
}

function resolveHarnessNativeContext(
	options: BuildOptions,
	config: ResolvedBuildConfig,
	subject: string,
	hostFeatures: NativeHostFeatures = {},
): { context: NativeBuildContext; cacheSuffix: string } {
	const baseDerivation = buildDerivationFromConfig(config, hostFeatures);
	const derivation = options.profileEnabled
		? {
				features: normalizeNativeFeatures({
					...baseDerivation.features,
					profileEnabled: options.profileEnabled === true,
				}),
				cacheSuffix:
					baseDerivation.cacheSuffix === ""
						? "profile"
						: `${baseDerivation.cacheSuffix}-profile`,
			}
		: baseDerivation;
	return {
		context: resolveNativeBuildContext({
			cacheDirectory: options.cacheDirectory,
			features: derivation.features,
			environment: options.environment,
			compilerBake: options.compilerBake ?? defaultCompilerBake(),
			production: options.production,
			programProfile: options.programProfile,
			measureCommandResources: options.measureNativeBuildResources,
			onCacheEvent: (event) => {
				recordTestTelemetry({
					phase: `${event.artifact} cache`,
					label: options.fixture,
					startedAtMs: Date.now(),
					durationMs: 0,
					cache: event.hit ? "hit" : "miss",
					config: derivation.cacheSuffix || "default",
				});
				options.onNativeCacheEvent?.(event);
			},
			onBuildPhase: (event) => {
				recordTestTelemetry({
					phase: event.phase,
					label: options.fixture,
					startedAtMs: Date.now() - event.durationMs,
					durationMs: event.durationMs,
					cache: event.cache,
					units: event.units,
					config: derivation.cacheSuffix || "default",
				});
				options.onNativeBuildPhase?.({ ...event, subject });
			},
			onCommandResource: (event) =>
				options.onNativeCommandResource?.({ ...event, subject }),
		}),
		cacheSuffix: derivation.cacheSuffix,
	};
}

export interface HarnessExecutionInvocation {
	executable: string;
	args: ReadonlyArray<string>;
}

const registeredWireExecutions = new Map<string, HarnessExecutionInvocation>();

function registerInterpretedExecution(
	options: BuildOptions,
	config: ResolvedBuildConfig,
	image: ProgramImage,
	name: string,
	workerImages: ReadonlyArray<CompiledWorkerImage> = [],
): { target: string; context: NativeBuildContext } {
	if (
		options.mainFile !== undefined &&
		path.resolve(options.mainFile) !== path.resolve(HOST_MAIN)
	) {
		const linked = linkProgramImage(options, config, image, false, name, workerImages);
		return { target: linked.binaryPath, context: linked.context };
	}
	const { context, cacheSuffix } = resolveHarnessNativeContext(options, config, name);
	const runner = buildDevelopmentRunner(context, false, cacheSuffix);
	const wirePath = cacheFrontendWire(serializeRuntimeImage(image.runtime));
	const target = `maligator-wire:${name}:${registeredWireExecutions.size}`;
	registeredWireExecutions.set(target, {
		executable: runner.binaryPath,
		args: [
			...workerManifestArguments(cacheDevelopmentWorkerManifest(workerImages)),
			wirePath,
		],
	});
	return { target, context: runner.context };
}

/** Resolve either an ordinary binary or a registered reusable MALW target. */
export function resolveHarnessExecutionInvocation(
	target: string,
): HarnessExecutionInvocation {
	return registeredWireExecutions.get(target) ?? { executable: target, args: [] };
}

export interface BackendPairResult {
	compiled: string;
	interpreted: string;
	programImage: ProgramImage;
	/** Exact native build context shared by native emission and the MALW runner. */
	context: NativeBuildContext;
}

/**
 * Compile one optimized program image, link the native backend, and execute the
 * interpreted backend through the reusable MALW development runner. Custom main
 * files require a separate interpreted link to preserve their host initialization.
 * Both backends share the frontend/optimizer boundary.
 */
export function buildBackendPairFromOneProgramImage(
	options: Omit<BuildOptions, "compiled">,
): BackendPairResult {
	const config = resolveHarnessBuildConfig(options);
	const fixture = compileFixtureProgramImage(options, config);
	const workerImages = fixture.workerImages;
	const image =
		options.nativeStackRoots === "precise"
			? lowerNativeStorage(fixture.programImage, "precise")
			: fixture.programImage;
	const compiled = linkProgramImage(
		options,
		config,
		image,
		true,
		`${options.name}-compiled`,
		workerImages,
	);
	const interpreted = registerInterpretedExecution(
		options,
		config,
		image,
		`${options.name}-interpreted`,
		workerImages,
	);
	if (
		compiled.context.plan.mode !== interpreted.context.plan.mode ||
		compiled.context.toolchain.fingerprint !== interpreted.context.toolchain.fingerprint
	) {
		throw new Error("backend pair resolved different native build contexts");
	}
	return {
		compiled: compiled.binaryPath,
		interpreted: interpreted.target,
		programImage: image,
		context: compiled.context,
	};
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
export class RunError extends Error {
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
export function waitForPort(child: ChildProcess, timeoutMs = 15000): Promise<number> {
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
	const child = spawn(invocation.executable, invocation.args, {
		stdio: ["ignore", "pipe", "pipe"],
		env: { ...process.env, ...env },
	});
	let stderr = "";
	child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
	try {
		const port = await waitForPort(child);
		return await body(`http://127.0.0.1:${port}`);
	} catch (error) {
		throw new RunError(`server test failed: ${(error as Error).message}`, "", stderr);
	} finally {
		child.kill("SIGKILL");
	}
}
