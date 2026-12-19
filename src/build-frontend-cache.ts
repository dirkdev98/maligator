import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import {
	ArtifactReadError,
	publishCacheManifest,
	readVerifiedArtifact,
	verifyArtifactFile,
} from "./artifact-store.ts";
import { embedDeclarationsOf, embedDeclarationsOfWires } from "./assets.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { assertEvalPolicy, assertRegexpPolicy } from "./build-config.ts";
import { compileBuildFragments } from "./build-fragment-cache.ts";
import type { CompiledBuildFragments } from "./build-fragment-cache.ts";
import { BUILD_FRONTEND_DIRECTORY } from "./cache-management.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import {
	compilerConfigurationIdentity,
	compilerProducerIdentity,
} from "./compiler-cache-identity.ts";
import type { CoreCompilationContext } from "./compiler/core/core-compilation.ts";
import type { CoreOptimizationPlan } from "./compiler/core/core-ir-regions.ts";
import type { CoreVerificationProfile } from "./compiler/core/core-ir-verifier.ts";
import type { SealedCoreProgram } from "./compiler/core/core-ir.ts";
import { formatCoreOptimizationReport } from "./compiler/core/core-optimization-report.ts";
import type { CoreOptimizationReport } from "./compiler/core/core-optimization-report.ts";
import type { CoreInstrumentationMode } from "./compiler/core/core-optimization-report.ts";
import { runSemanticAnalysisForGraph } from "./compiler/frontend/analyze-module-graph.ts";
import { certifyProgramClosure } from "./compiler/frontend/certify-closure.ts";
import { stripCompactTypes } from "./compiler/frontend/compact-type-strip.ts";
import type { EmbedDeclaration } from "./compiler/frontend/embed-declarations.ts";
import { SOURCE_HOST_MODULES } from "./compiler/frontend/host-modules.ts";
import type {
	AbsentProbes,
	BuildModuleGraphOptions,
	ModuleGraph,
	ModuleResolutionInput,
} from "./compiler/frontend/module-graph.ts";
import {
	absentProbesUnchanged,
	buildModuleGraph,
	groupAbsentProbes,
	moduleResolutionInputUnchanged,
	resolutionInputsBeyondFiles,
} from "./compiler/frontend/module-graph.ts";
import { collectPrimordialMutationDiagnostics } from "./compiler/frontend/primordial-diagnostics.ts";
import {
	collectDisallowedEvalUsage,
	collectDisallowedRegexpUsage,
} from "./compiler/frontend/semantic-analysis.ts";
import type { SemanticProgram } from "./compiler/frontend/semantic-analysis.ts";
import { constructSemanticProgramCore } from "./compiler/pipeline/compile-core-common.ts";
import { compileConstructedCoreToProgramImage } from "./compiler/pipeline/compile-core.ts";
import type {
	CompileCoreOptions,
	CompileCorePhase,
} from "./compiler/pipeline/compile-core.ts";
import type { CompileEntrypointOptions } from "./compiler/pipeline/compile-program-common.ts";
import { compileWorkerImages } from "./compiler/pipeline/compile-worker-images.ts";
import type { CompiledWorkerImage } from "./compiler/pipeline/compile-worker-images.ts";
import {
	RootInputChangedError,
	validateRootInputs,
	validateRootResolutionInputs,
} from "./compiler/root-compilation.ts";
import type { StartRootCompilation } from "./compiler/root-compilation.ts";
import type { CompilerDiagnostic } from "./compiler/shared/compiler-diagnostics.ts";
import {
	compilerProgramFactsFromConfig,
	programClosureCertificate,
	withProgramClosure,
} from "./compiler/shared/compiler-facts.ts";
import type {
	CompilerProgramFacts,
	ProgramClosureCertificate,
} from "./compiler/shared/compiler-facts.ts";
import { EMBED_INSTALLER } from "./compiler/shared/embedded-asset.ts";
import {
	deserializeCompilerArtifact,
	serializeProgramImageArtifacts,
	COMPILER_ARTIFACT_VERSION,
} from "./compiler/target/compiler-artifact-codec.ts";
import { serializeRuntimeImage } from "./compiler/target/program-image-codec.ts";
import type { ProgramImage } from "./compiler/target/program-image.ts";
import { programImageStats } from "./compiler/target/program-image.ts";
import type { ProgramImageStats } from "./compiler/target/program-image.ts";
import type { RuntimeImage } from "./compiler/target/runtime-image.ts";
import type { DependencyFragmentWorker } from "./dependency-fragment-cache.ts";
import {
	frontendArtifactCacheRoot,
	frontendArtifactIdentities,
	frontendCompilerArtifactIdentity,
	frontendCompilerArtifactPath,
	frontendDigest as digest,
	FrontendCompilationSession,
	frontendWirePath,
	publishFrontendCompilerArtifact,
	publishFrontendWire,
} from "./frontend-cache.ts";
import type { FrontendDependencyIdentity } from "./frontend-cache.ts";
import {
	graphReadsExecution,
	UnsupportedLinkedImagesError,
	watchProxyCommand,
} from "./linked-images.ts";
import {
	nativeRenderKeyRequest,
	nativeRenderStoreRequested,
	rememberNativeRenderKeys,
} from "./native-render-cache.ts";
import { PLATFORM_MODULES } from "./platform/catalog.ts";
import { executionIdentity } from "./platform/execution.ts";
import type { Execution } from "./platform/execution.ts";
import {
	cacheWorkerImages,
	restoreWorkerImages,
	workerImageArtifactsUnchanged,
} from "./worker-image-cache.ts";
import type { WorkerImageArtifact } from "./worker-image-cache.ts";

const BUILD_FRONTEND_CACHE_SCHEMA = 18;
const BUILD_FRONTEND_PIPELINE_VERSION = 9;
const BUILD_FRONTEND_CACHE_DIRECTORY = path.join(
	maligatorCacheDirectory(),
	BUILD_FRONTEND_DIRECTORY,
);
const platformSourceModules = new Map(SOURCE_HOST_MODULES);
for (const platformModule of PLATFORM_MODULES)
	if (platformModule.kind === "source" && platformModule.id !== "maligator:test")
		platformSourceModules.set(platformModule.id, platformModule.sourceFile);

export type BuildDependencyIdentity = FrontendDependencyIdentity;

interface BuildFrontendManifest {
	schema: typeof BUILD_FRONTEND_CACHE_SCHEMA;
	closure: Pick<ProgramClosureCertificate, "scope" | "roots" | "openings">;
	/** The full execution snapshot when a module reads it as a value. */
	execution: string | null;
	watchProxyCommand?: Execution["command"] | null;
	/** Resolver observations that checking `dependencies` does not already prove. */
	resolutionInputs: Array<ModuleResolutionInput>;
	absentProbes: Array<AbsentProbes>;
	workerArtifacts: Array<WorkerImageArtifact>;
	embedDeclarations: Array<EmbedDeclaration>;
	optimizationDetails?: CompiledBuildFrontend["optimizationDetails"];
	nativeHostInstalls?: CompiledBuildFrontend["nativeHostInstalls"];
	identity: string;
	contentKey: string;
	runtimeArtifacts: Array<BuildFrontendArtifactIdentity>;
	/** Each fragment's compiler artifact, parallel to `runtimeArtifacts`. */
	fragmentCompilerArtifacts?: Array<BuildFrontendArtifactIdentity>;
	/** Absent when interpreted fragments skipped native planning. */
	compilerArtifact?: BuildFrontendArtifactIdentity;
	imageStats: ProgramImageStats;
	entrypoint: string;
	dependencies: Array<BuildDependencyIdentity>;
	diagnostics: Array<CompilerDiagnostic>;
}

interface BuildFrontendArtifactIdentity {
	digest: string;
	size: number;
	mtimeMs: number;
	ctimeMs: number;
	ino: number;
	dev: number;
}

export interface BuildFrontendArtifact {
	digest: string;
	path: string;
	size: number;
}

export interface BuildFrontendPhases {
	validationMs: number;
	graphMs: number;
	semanticMs: number;
	compileMs: number;
	serializeMs: number;
	workerMs: number;
	workerOverlap?: boolean;
}

export interface CompiledBuildFrontend {
	workerImages: ReadonlyArray<CompiledWorkerImage>;
	embedDeclarations: Array<EmbedDeclaration>;
	programImage: ProgramImage;
	/** Installers for whole native images in entrypoint, then worker order. */
	nativeHostInstalls?: ReadonlyArray<RuntimeImage["hostInstalls"]>;
	nativeImageIdentity?: string;
	wire: Uint8Array;
	cache: "hit" | "miss";
	frontendMs: number;
	phases: BuildFrontendPhases;
	dependencies: Array<string>;
	moduleParses: { hits: number; misses: number };
	fileDigests: { hits: number; misses: number };
	/**
	 * Runtime-only MALW images in splice order. A restored entry hashes every file on
	 * first access, so a separate process can read the paths.
	 */
	runtimeArtifacts: Array<BuildFrontendArtifact>;
	/**
	 * `runtimeArtifacts` with their recorded digests and without reading the files, for a
	 * consumer that checks each digest against the bytes it reads.
	 */
	unverifiedRuntimeArtifacts: Array<BuildFrontendArtifact>;
	/** Compiler artifacts of the relocatable fragments, parallel to `runtimeArtifacts`. */
	fragmentCompilerArtifacts?: Array<BuildFrontendArtifact>;
	imageStats: ProgramImageStats;
	diagnostics: Array<CompilerDiagnostic>;
	optimizationReport?: CoreOptimizationReport;
	optimizationDetails?: ReturnType<typeof formatCoreOptimizationReport>;
	/** Profiled builds only, since the plan's certificate retains the Core program. */
	optimizationPlan?: CoreOptimizationPlan;
	/** Graph closure evidence, retained with the validated frontend inputs. */
	closure: ProgramClosureCertificate;
	wires?: Array<Uint8Array>;
	fragmentArtifacts?: { hits: number; misses: number };
	fragmentFallback?: string;
}

export interface CompileBuildFrontendOptions {
	platformSourceRoot?: string;
	entrypoint: string;
	config: ResolvedBuildConfig;
	execution?: Execution;
	stripTypes: BuildModuleGraphOptions["stripTypes"];
	stripperIdentity: string;
	optimization?: "development" | "full";
	/**
	 * Core verification depth. Not part of cache identity: verification observes
	 * the compilation without changing the artifact it produces.
	 */
	coreVerification?: CoreVerificationProfile;
	coreInstrumentation?: CoreInstrumentationMode;
	/** Include source-site identities and compiler remarks in the live program image. */
	profile?: boolean;
	cacheDirectory?: string;
	session?: FrontendCompilationSession;
	/** Apply build-time eval/RegExp policy checks. Defaults to true. */
	enforcePolicies?: boolean;
	/**
	 * Recompile even if the content-addressed artifact is valid. Used by
	 * compiler diagnostics that need the live semantic/IR objects.
	 */
	forceCompile?: boolean;
	/** Split stable package dependencies into a separately cached development image. */
	relocatable?: boolean;
	/** The relocatable images are only interpreted, so they skip native planning. */
	interpreted?: boolean;
	afterCoreOptimization?: (
		program: SealedCoreProgram,
		context: CoreCompilationContext,
		report: CoreOptimizationReport,
		plan: CoreOptimizationPlan,
	) => void;
	onCompilePhase?: (phase: CompileCorePhase, durationMs: number) => void;
	/** Optional self-hosted worker command for independent dependency islands. */
	dependencyWorker?: DependencyFragmentWorker;
}

/**
 * Coherent filesystem snapshot retained by future build/watch coordinators.
 *
 * A watcher invalidates the changed path; unchanged dependency digests are then
 * reused without coupling filesystem observation to compilation scheduling.
 */
export class BuildCompilationSession extends FrontendCompilationSession {}

function cacheRoot(override: string | undefined): string {
	return override === undefined
		? BUILD_FRONTEND_CACHE_DIRECTORY
		: path.join(maligatorCacheDirectory(override), BUILD_FRONTEND_DIRECTORY);
}

function cacheIdentity(
	options: CompileBuildFrontendOptions,
	platformSourceRoot: string,
): string {
	return digest(
		JSON.stringify({
			schema: BUILD_FRONTEND_CACHE_SCHEMA,
			producer: compilerProducerIdentity(
				"build-frontend",
				BUILD_FRONTEND_PIPELINE_VERSION,
			),
			compilerArtifactVersion: COMPILER_ARTIFACT_VERSION,
			stripper: options.stripperIdentity,
			platformSourceRoot,
			optimization: options.optimization ?? "full",
			// Profiled images keep per-instruction sites and select different native plans.
			profile: options.profile === true,
			relocatable: options.relocatable === true,
			interpreted: options.interpreted === true,
			enforcePolicies: options.enforcePolicies !== false,
			configuration: compilerConfigurationIdentity(options.config),
		}),
	);
}

function manifestPath(root: string, entrypoint: string, identity: string): string {
	return path.join(root, "entries", digest(entrypoint), `${identity}.json`);
}

function readManifest(file: string): BuildFrontendManifest | undefined {
	try {
		return JSON.parse(readFileSync(file, "utf-8")) as BuildFrontendManifest;
	} catch {
		return undefined;
	}
}

function dependenciesUnchanged(
	dependencies: Array<BuildDependencyIdentity>,
	session: FrontendCompilationSession,
): boolean {
	return dependencies.every((dependency) => {
		try {
			return session.unchanged(dependency);
		} catch {
			return false;
		}
	});
}

function runtimeArtifactsUnchanged(
	artifacts: Array<BuildFrontendArtifactIdentity>,
	artifactRoot: string,
): boolean {
	const current = frontendArtifactIdentities(
		artifacts.map((artifact) => artifact.digest),
		artifactRoot,
	);
	return artifacts.every((artifact, index) =>
		artifactUnchanged(artifact, current[index]),
	);
}

function artifactUnchanged(
	artifact: BuildFrontendArtifactIdentity,
	current: BuildFrontendArtifactIdentity | undefined,
): boolean {
	return (
		current !== undefined &&
		current.size === artifact.size &&
		current.mtimeMs === artifact.mtimeMs &&
		current.ctimeMs === artifact.ctimeMs &&
		current.ino === artifact.ino &&
		current.dev === artifact.dev
	);
}

function validArtifactIdentity(value: unknown): value is BuildFrontendArtifactIdentity {
	if (typeof value !== "object" || value === null) return false;
	const artifact = value as Partial<BuildFrontendArtifactIdentity>;
	return (
		typeof artifact.digest === "string" &&
		/^[0-9a-f]{64}$/.test(artifact.digest) &&
		[artifact.size, artifact.mtimeMs, artifact.ctimeMs, artifact.ino, artifact.dev].every(
			(field) => typeof field === "number" && Number.isFinite(field),
		)
	);
}

function validImageStats(value: unknown): value is ProgramImageStats {
	if (typeof value !== "object" || value === null) return false;
	const stats = value as Partial<ProgramImageStats>;
	return (
		Number.isSafeInteger(stats.functionCount) &&
		stats.functionCount! >= 0 &&
		Number.isSafeInteger(stats.instructionCount) &&
		stats.instructionCount! >= 0
	);
}

function artifactFiles(
	artifacts: Array<BuildFrontendArtifactIdentity>,
	pathOf: (digest: string, root: string) => string,
	root: string,
): Array<BuildFrontendArtifact> {
	return artifacts.map(({ digest, size }) => ({
		digest,
		size,
		path: pathOf(digest, root),
	}));
}

function nativeImageIdentity(
	main: BuildFrontendArtifactIdentity | undefined,
	workers: ReadonlyArray<WorkerImageArtifact>,
): string | undefined {
	if (main === undefined) return undefined;
	return digest(
		JSON.stringify([
			main.digest,
			workers.map(({ id, entry, compiler }) => [
				id,
				entry.href,
				entry.workerSource !== undefined,
				compiler.digest,
			]),
		]),
	);
}

function interpretedFrontendError(): Error {
	return new Error("an interpreted development frontend has no native program image");
}

function validNativeHostInstalls(
	installs: CompiledBuildFrontend["nativeHostInstalls"],
	count: number,
): boolean {
	return (
		Array.isArray(installs) &&
		installs.length === count &&
		installs.every(
			(image: RuntimeImage["hostInstalls"]) =>
				Array.isArray(image) &&
				image.every(
					(install: RuntimeImage["hostInstalls"][number]) =>
						typeof install?.installer === "string" &&
						Array.isArray(install.exports) &&
						install.exports.every(
							(entry: { name: string }) => typeof entry?.name === "string",
						),
				),
		)
	);
}

function loadCached(
	manifest: BuildFrontendManifest | undefined,
	artifactRoot: string,
	entrypoint: string,
	identity: string,
	execution: string,
	command: Execution["command"] | null,
	session: FrontendCompilationSession,
	relocatable: boolean,
): BuildFrontendManifest | undefined {
	if (
		manifest?.schema !== BUILD_FRONTEND_CACHE_SCHEMA ||
		manifest.closure?.scope === undefined ||
		!Array.isArray(manifest.closure.roots) ||
		!Array.isArray(manifest.closure.openings) ||
		manifest.entrypoint !== entrypoint ||
		manifest.identity !== identity ||
		(manifest.execution !== null && manifest.execution !== execution) ||
		(manifest.watchProxyCommand !== undefined &&
			manifest.watchProxyCommand !== command) ||
		!Array.isArray(manifest.runtimeArtifacts) ||
		manifest.runtimeArtifacts.length === 0 ||
		!manifest.runtimeArtifacts.every(validArtifactIdentity) ||
		(manifest.compilerArtifact !== undefined &&
			(!validArtifactIdentity(manifest.compilerArtifact) ||
				!artifactUnchanged(
					manifest.compilerArtifact,
					frontendCompilerArtifactIdentity(
						manifest.compilerArtifact.digest,
						artifactRoot,
					),
				))) ||
		!workerImageArtifactsUnchanged(manifest.workerArtifacts, artifactRoot) ||
		!Array.isArray(manifest.embedDeclarations) ||
		!manifest.embedDeclarations.every(
			(declaration) =>
				(declaration?.kind === "file" || declaration?.kind === "directory") &&
				typeof declaration.name === "string" &&
				typeof declaration.path === "string" &&
				path.isAbsolute(declaration.path),
		) ||
		(relocatable
			? manifest.nativeHostInstalls !== undefined
			: manifest.compilerArtifact === undefined ||
				!validNativeHostInstalls(
					manifest.nativeHostInstalls,
					manifest.workerArtifacts.length + 1,
				)) ||
		!validImageStats(manifest.imageStats) ||
		!Array.isArray(manifest.diagnostics) ||
		(manifest.optimizationDetails !== undefined &&
			(!Array.isArray(manifest.optimizationDetails) ||
				!manifest.optimizationDetails.every(
					(entry: unknown) =>
						typeof entry === "object" &&
						entry !== null &&
						"label" in entry &&
						typeof entry.label === "string" &&
						"value" in entry &&
						typeof entry.value === "string",
				))) ||
		!Array.isArray(manifest.dependencies) ||
		!Array.isArray(manifest.resolutionInputs) ||
		// An edit most often changes a dependency, so they go first and a miss pins
		// no artifact.
		!dependenciesUnchanged(manifest.dependencies, session) ||
		!manifest.resolutionInputs.every(moduleResolutionInputUnchanged) ||
		!Array.isArray(manifest.absentProbes) ||
		!manifest.absentProbes.every(absentProbesUnchanged) ||
		!runtimeArtifactsUnchanged(manifest.runtimeArtifacts, artifactRoot) ||
		(manifest.fragmentCompilerArtifacts !== undefined &&
			(!Array.isArray(manifest.fragmentCompilerArtifacts) ||
				manifest.fragmentCompilerArtifacts.length !== manifest.runtimeArtifacts.length ||
				!manifest.fragmentCompilerArtifacts.every(
					(artifact) =>
						validArtifactIdentity(artifact) &&
						artifactUnchanged(
							artifact,
							frontendCompilerArtifactIdentity(artifact.digest, artifactRoot),
						),
				)))
	) {
		return undefined;
	}
	return manifest;
}

function restoreFrontend(
	manifest: BuildFrontendManifest,
	artifactRoot: string,
	timing: Pick<CompiledBuildFrontend, "frontendMs" | "phases" | "fileDigests">,
	recompile: () => CompiledBuildFrontend,
): CompiledBuildFrontend {
	let fresh: CompiledBuildFrontend | undefined;
	const consume = <T>(
		read: () => T,
		fromFresh: (result: CompiledBuildFrontend) => T,
	): T => {
		if (fresh !== undefined) return fromFresh(fresh);
		try {
			return read();
		} catch (error) {
			if (!(error instanceof ArtifactReadError)) throw error;
			fresh = recompile();
			return fromFresh(fresh);
		}
	};

	const runtime = artifactFiles(
		manifest.runtimeArtifacts,
		frontendWirePath,
		artifactRoot,
	);
	const fragments =
		manifest.fragmentCompilerArtifacts === undefined
			? undefined
			: artifactFiles(
					manifest.fragmentCompilerArtifacts,
					frontendCompilerArtifactPath,
					artifactRoot,
				);
	const workers = restoreWorkerImages(manifest.workerArtifacts, artifactRoot);
	const workerImages = workers.map((worker, index): CompiledWorkerImage => ({
		id: worker.id,
		entry: worker.entry,
		get wire() {
			return consume(
				() => worker.wire,
				(result) => result.workerImages[index]!.wire,
			);
		},
		get image() {
			return consume(
				() => worker.image,
				(result) => result.workerImages[index]!.image,
			);
		},
	}));
	let wires: Array<Uint8Array> | undefined;
	let programImage: ProgramImage | undefined;
	const runtimeWires = () =>
		(wires ??= runtime.map(({ path, digest }) => readVerifiedArtifact(path, digest)));
	const compiler = manifest.compilerArtifact;
	const nativeIdentity = nativeImageIdentity(compiler, manifest.workerArtifacts);

	// Paths are read by external consumers, including the native runner and Clang.
	// Verify them before returning the descriptor, even when nobody asks for a Buffer.
	const verifiedFiles = new Set<Array<BuildFrontendArtifact>>();
	const verifyPaths = (
		files: Array<BuildFrontendArtifact>,
	): Array<BuildFrontendArtifact> => {
		if (!verifiedFiles.has(files)) {
			for (const { path, digest } of files) verifyArtifactFile(path, digest);
			verifiedFiles.add(files);
		}
		return files;
	};
	return {
		get workerImages() {
			return fresh?.workerImages ?? workerImages;
		},
		embedDeclarations: manifest.embedDeclarations,
		nativeHostInstalls: manifest.nativeHostInstalls,
		get nativeImageIdentity() {
			return fresh?.nativeImageIdentity ?? nativeIdentity;
		},
		get programImage() {
			if (compiler === undefined) throw interpretedFrontendError();
			return consume(
				() =>
					(programImage ??= deserializeCompilerArtifact(
						readVerifiedArtifact(
							frontendCompilerArtifactPath(compiler.digest, artifactRoot),
							compiler.digest,
						),
						{ trustedProducer: true },
					)),
				(result) => result.programImage,
			);
		},
		get wire() {
			return consume(
				() => runtimeWires().at(-1)!,
				(result) => result.wire,
			);
		},
		get wires() {
			return consume(
				() => (runtime.length > 1 ? runtimeWires() : undefined),
				(result) => result.wires,
			);
		},
		get cache() {
			return fresh?.cache ?? "hit";
		},
		get frontendMs() {
			return timing.frontendMs + (fresh?.frontendMs ?? 0);
		},
		get phases() {
			return fresh?.phases ?? timing.phases;
		},
		dependencies: manifest.dependencies.map((dependency) => dependency.path),
		get moduleParses() {
			return fresh?.moduleParses ?? { hits: 0, misses: 0 };
		},
		get fileDigests() {
			return fresh?.fileDigests ?? timing.fileDigests;
		},
		get runtimeArtifacts() {
			return consume(
				() => (wires === undefined ? verifyPaths(runtime) : runtime),
				(result) => result.runtimeArtifacts,
			);
		},
		get unverifiedRuntimeArtifacts() {
			return fresh?.runtimeArtifacts ?? runtime;
		},
		get fragmentCompilerArtifacts() {
			return consume(
				() => (fragments === undefined ? undefined : verifyPaths(fragments)),
				(result) => result.fragmentCompilerArtifacts,
			);
		},
		imageStats: manifest.imageStats,
		diagnostics: manifest.diagnostics,
		optimizationDetails: manifest.optimizationDetails,
		closure: programClosureCertificate(
			manifest.closure.scope,
			manifest.closure.roots,
			manifest.closure.openings,
		),
	};
}

function verifyReusedFragments(fragments: CompiledBuildFragments): void {
	if (fragments.artifactHits === 0) return;
	const files = [...fragments.runtimeArtifacts];
	if (fragments.native !== undefined)
		files.push(
			fragments.native.compilerArtifact,
			...fragments.native.fragmentCompilerArtifacts,
		);
	const verified = new Set<string>();
	let failure: ArtifactReadError | undefined;
	for (const { path, digest } of files) {
		if (verified.has(path)) continue;
		verified.add(path);
		try {
			verifyArtifactFile(path, digest);
		} catch (error) {
			if (!(error instanceof ArtifactReadError)) throw error;
			failure ??= error;
		}
	}
	// A single rebuild can replace every rejected fragment in this result.
	if (failure !== undefined) throw failure;
}

interface GraphDependencyInputs {
	readonly sources: ReadonlyArray<{ readonly path: string; readonly source?: string }>;
	readonly directories: ReadonlyArray<string>;
}

function graphDependencyInputs(
	graph: ModuleGraph,
	platformSourceRoot: string,
): GraphDependencyInputs {
	const sources: Array<{ path: string; source?: string }> = [];
	const directories: Array<string> = [];
	for (const record of graph.modules.values()) {
		if (record.host) continue;
		let file = record.sourcePath;
		if (file === undefined) {
			// A deferred load error can leave a catalog module recorded by specifier alone.
			const platformSource = platformSourceModules.get(record.path);
			if (platformSource !== undefined)
				file = path.resolve(platformSourceRoot, platformSource);
			else if (record.virtual) continue;
			else file = record.path;
		}
		// A data module's source is generated from its file, so the file is digested as is.
		sources.push(
			record.importType === undefined
				? { path: file, source: record.source }
				: { path: file },
		);
		directories.push(path.dirname(file));
	}
	return { sources, directories };
}

function packageResolutionInputs(directories: ReadonlyArray<string>): Array<string> {
	const inputs = new Set<string>();
	const visited = new Set<string>();
	for (let directory of directories) {
		while (!visited.has(directory)) {
			visited.add(directory);
			const packagePath = path.join(directory, "package.json");
			if (existsSync(packagePath)) inputs.add(packagePath);
			const parent = path.dirname(directory);
			if (parent === directory) break;
			directory = parent;
		}
	}
	return [...inputs];
}

function snapshotDependencies(
	inputs: GraphDependencyInputs,
	session: FrontendCompilationSession,
): Array<BuildDependencyIdentity> {
	const dependencies = new Map<string, BuildDependencyIdentity>();
	for (const input of inputs.sources) {
		const snapshot = session.snapshot(input.path, input.source);
		dependencies.set(snapshot.path, snapshot);
	}
	for (const packagePath of packageResolutionInputs(inputs.directories)) {
		const snapshot = session.snapshot(packagePath);
		dependencies.set(snapshot.path, snapshot);
	}
	return [...dependencies.values()].sort((left, right) =>
		left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
	);
}

function contentKey(
	identity: string,
	entrypoint: string,
	dependencies: Array<BuildDependencyIdentity>,
): string {
	return digest(
		JSON.stringify({
			identity,
			entrypoint,
			dependencies: dependencies.map(({ path: file, digest: contentDigest }) => ({
				path: file,
				digest: contentDigest,
			})),
		}),
	);
}

export interface BuildRootCompiler {
	start: StartRootCompilation;
	validateInputs: typeof validateRootInputs;
}

type PreparedBuildFrontend =
	| { kind: "cached"; value: CompiledBuildFrontend }
	| {
			kind: "compile";
			graph: ModuleGraph;
			workerOptions: CompileEntrypointOptions;
			prepareMain(): void;
			captureInputs(): Array<BuildDependencyIdentity>;
			compileMain(): void;
			compileWorkers(): ReadonlyArray<CompiledWorkerImage>;
			recordWorkerMs(durationMs: number): void;
			publish(
				workers: ReadonlyArray<CompiledWorkerImage>,
				diagnostics?: ReadonlyArray<CompilerDiagnostic>,
				dependencies?: ReadonlyArray<BuildDependencyIdentity>,
				resolutionInputs?: ReadonlyArray<ModuleResolutionInput>,
			): CompiledBuildFrontend;
	  };

interface BuildFrontendControls {
	signal?: AbortSignal;
	beforePublication?: () => void;
}

function finishSerialFrontend(
	prepared: PreparedBuildFrontend,
	beforePublication?: () => void,
): CompiledBuildFrontend {
	if (prepared.kind === "cached") return prepared.value;
	prepared.compileMain();
	const workers = prepared.compileWorkers();
	beforePublication?.();
	return prepared.publish(workers);
}

/** Cache misses synchronously compile the owner and each worker root in declaration order. */
export function compileBuildFrontend(
	options: CompileBuildFrontendOptions,
): CompiledBuildFrontend {
	return finishSerialFrontend(prepareBuildFrontend(options));
}

export async function compileBuildFrontendAsync(
	options: CompileBuildFrontendOptions,
	compiler: BuildRootCompiler,
	controls: BuildFrontendControls & { concurrency: number },
): Promise<CompiledBuildFrontend> {
	controls.signal?.throwIfAborted();
	const prepared = prepareBuildFrontend(options, controls);
	if (
		controls.concurrency <= 1 ||
		options.stripTypes !== stripCompactTypes ||
		options.optimization !== "full"
	)
		return finishSerialFrontend(prepared);
	if (prepared.kind === "cached") return prepared.value;
	prepared.prepareMain();
	if ((prepared.graph.workerEntries?.length ?? 0) === 0) {
		prepared.compileMain();
		controls.beforePublication?.();
		return prepared.publish(prepared.compileWorkers());
	}
	controls.signal?.throwIfAborted();
	const inputs = prepared.captureInputs();
	const workerStartedAt = Date.now();
	const compilation = compiler.start(prepared.graph, prepared.workerOptions, inputs, {
		signal: controls.signal,
		concurrency: controls.concurrency - 1,
	});
	let mainFailed = false;
	let mainError: unknown;
	try {
		prepared.compileMain();
	} catch (error) {
		mainFailed = true;
		mainError = error;
		try {
			compilation.cancel(error);
		} catch {
			/* Main failure still owns the result while close drains admitted jobs. */
		}
	}
	let result: Awaited<typeof compilation.result> | undefined;
	let workerFailed = false;
	let workerError: unknown;
	try {
		result = await compilation.result;
	} catch (error) {
		workerFailed = true;
		workerError = error;
	} finally {
		try {
			await compilation.close();
		} catch (error) {
			if (!workerFailed) {
				workerFailed = true;
				workerError = error;
			}
		}
	}
	prepared.recordWorkerMs(Date.now() - workerStartedAt);
	if (mainFailed) throw mainError;
	if (workerFailed) throw workerError;
	compiler.validateInputs([...inputs, ...result!.dependencies]);
	controls.signal?.throwIfAborted();
	controls.beforePublication?.();
	return prepared.publish(
		result!.workers,
		result!.diagnostics,
		result!.dependencies,
		result!.resolutionInputs,
	);
}

function prepareBuildFrontend(
	options: CompileBuildFrontendOptions,
	controls?: BuildFrontendControls,
	skipLookup = false,
): PreparedBuildFrontend {
	const startedAt = Date.now();
	const phases: BuildFrontendPhases = {
		validationMs: 0,
		graphMs: 0,
		semanticMs: 0,
		compileMs: 0,
		serializeMs: 0,
		workerMs: 0,
		workerOverlap: false,
	};
	const entrypoint = path.resolve(options.entrypoint);
	const root = cacheRoot(options.cacheDirectory);
	const artifactRoot = frontendArtifactCacheRoot(options.cacheDirectory);
	const platformSourceRoot = path.resolve(
		options.platformSourceRoot ?? import.meta.dirname,
	);
	const identity = cacheIdentity(options, platformSourceRoot);
	// Compiler artifacts omit the source identities and remarks needed by a profile.
	const liveProfile = options.profile === true;
	const forceCompile = options.forceCompile === true || liveProfile;
	const session = options.session ?? new BuildCompilationSession();
	session.useCacheDirectory(options.cacheDirectory);
	const digestStatsBefore = session.digestStatistics();
	const fileDigestStats = () => {
		const current = session.digestStatistics();
		return {
			hits: current.hits - digestStatsBefore.hits,
			misses: current.misses - digestStatsBefore.misses,
		};
	};

	// Republication after an edit carries over the absent-probe groups of the manifest
	// it replaces, so it doesn't walk and stat every probe again.
	let previousAbsentProbes: ReadonlyArray<unknown> | undefined;
	if (!forceCompile && !skipLookup) {
		const validationStartedAt = Date.now();
		const manifest = readManifest(manifestPath(root, entrypoint, identity));
		if (
			manifest?.schema === BUILD_FRONTEND_CACHE_SCHEMA &&
			Array.isArray(manifest.absentProbes)
		)
			previousAbsentProbes = manifest.absentProbes;
		const cached = loadCached(
			manifest,
			artifactRoot,
			entrypoint,
			identity,
			executionIdentity(options.execution),
			options.execution?.command ?? null,
			session,
			options.relocatable === true,
		);
		phases.validationMs = Date.now() - validationStartedAt;
		if (cached !== undefined) {
			const validateGeneration = () => {
				controls?.signal?.throwIfAborted();
				validateRootInputs(cached.dependencies);
				validateRootResolutionInputs(cached.resolutionInputs);
				for (const probes of cached.absentProbes)
					if (!absentProbesUnchanged(probes)) throw new RootInputChangedError(probes[0]);
			};
			let value: CompiledBuildFrontend | undefined;
			const timing = { frontendMs: 0, phases, fileDigests: fileDigestStats() };
			try {
				value = restoreFrontend(cached, artifactRoot, timing, () => {
					// Consumers include synchronous getters, so recovery compiles on
					// the owner and keeps the inputs whose metadata it already returned.
					validateGeneration();
					return finishSerialFrontend(
						prepareBuildFrontend({ ...options, session }, controls, true),
						() => {
							validateGeneration();
							controls?.beforePublication?.();
						},
					);
				});
			} catch {
				// A parseable manifest can still contain an invalid closure certificate.
			}
			if (value !== undefined) {
				session.flush();
				timing.frontendMs = Date.now() - startedAt;
				return { kind: "cached", value };
			}
		}
	}

	const parseCache = session.moduleParses;
	const parseStatsBefore = parseCache.statistics();
	const moduleParseStats = () => {
		const current = parseCache.statistics();
		return {
			hits: current.hits - parseStatsBefore.hits,
			misses: current.misses - parseStatsBefore.misses,
		};
	};
	const fragmentsApply =
		options.relocatable === true &&
		options.optimization === "development" &&
		options.enforcePolicies !== false;
	const graphStartedAt = Date.now();
	const builtGraph = buildModuleGraph(entrypoint, {
		buildConfig: options.config,
		execution: options.execution,
		stripTypes: options.stripTypes,
		parseCache,
		platformSourceRoot,
	});
	phases.graphMs = Date.now() - graphStartedAt;
	const ownerResolutionInputs = builtGraph.resolutionInputs;
	// Worker roots compile from their own graphs, so assume they read the snapshot.
	const readsExecution =
		graphReadsExecution(builtGraph) || (builtGraph.workerEntries?.length ?? 0) > 0;
	const proxyCommand = watchProxyCommand(builtGraph, options.execution);
	// A worker root can install assets which its owner's graph never traverses.
	const mayEmbedAssets =
		(builtGraph.workerEntries?.length ?? 0) > 0 ||
		[...builtGraph.modules.values()].some(
			({ host }) => host?.installer === EMBED_INSTALLER,
		);
	const workerRoots = {
		entry: builtGraph.entry,
		workerEntries: builtGraph.workerEntries,
		dynamicImportCandidates: builtGraph.dynamicImportCandidates,
	};
	const dependencyInputs = graphDependencyInputs(builtGraph, platformSourceRoot);
	// Semantic analysis is the graph's last reader; its ASTs must not share the optimizer's peak.
	let graph: ModuleGraph | undefined = builtGraph;
	const currentGraph = (): ModuleGraph => {
		if (graph === undefined)
			throw new Error("build frontend already released its module graph");
		return graph;
	};
	const facts = withProgramClosure(
		compilerProgramFactsFromConfig(options.config),
		// A relocatable request selects the packaged development runner, which both
		// splices fragment islands and exposes `mal._runWire` to the program. It is
		// the request, not the fragment outcome, that decides: a fragment fallback
		// still compiles a whole image that the same runner can extend.
		certifyProgramClosure(builtGraph, options.config, {
			relocatableArtifact: options.relocatable === true,
			hostWireSplicing: options.relocatable === true,
		}),
	);

	let sharedSemantic: ReturnType<typeof runSemanticAnalysisForGraph> | undefined;
	const semanticForGraph = () => {
		if (sharedSemantic !== undefined) return sharedSemantic;
		const semanticStartedAt = Date.now();
		sharedSemantic = runSemanticAnalysisForGraph(currentGraph());
		phases.semanticMs += Date.now() - semanticStartedAt;
		return sharedSemantic;
	};
	// The main compile is the last consumer; ASTs and scopes must not share the optimizer's peak.
	const takeSemantic = () => {
		const semantic = semanticForGraph();
		sharedSemantic = undefined;
		graph = undefined;
		if (options.session === undefined) parseCache.invalidate();
		return semantic;
	};
	const world = facts.world;
	const diagnosticsForSemantic = (
		semantic: ReturnType<typeof runSemanticAnalysisForGraph>,
	): Array<CompilerDiagnostic> =>
		world.primordialPolicy === "locked"
			? collectPrimordialMutationDiagnostics(semantic, world)
			: [];
	let diagnostics: Array<CompilerDiagnostic> = [];
	let loadProgramImage: (() => ProgramImage) | undefined;
	let imageStats: ProgramImageStats;
	let wires: Array<Uint8Array> | undefined;
	let compilerWire: Uint8Array | undefined;
	let runtimeArtifactIdentities: Array<BuildFrontendArtifactIdentity> | undefined;
	let compilerArtifactIdentity: BuildFrontendArtifactIdentity | undefined;
	let fragmentCompilerArtifactIdentities:
		| Array<BuildFrontendArtifactIdentity>
		| undefined;
	let loadFragmentWires: (() => Array<Uint8Array>) | undefined;
	let fragmentArtifacts: { hits: number; misses: number } | undefined;
	let fragmentFallback: string | undefined;
	let optimizationReport: CoreOptimizationReport | undefined;
	let optimizationPlan: CoreOptimizationPlan | undefined;
	let policiesPrepared = false;
	const prepareMain = () => {
		if (policiesPrepared) return;
		const semantic = semanticForGraph();
		if (options.enforcePolicies !== false) {
			assertEvalPolicy(options.config, collectDisallowedEvalUsage(semantic));
			assertRegexpPolicy(options.config, collectDisallowedRegexpUsage(semantic));
		}
		diagnostics = diagnosticsForSemantic(semantic);
		policiesPrepared = true;
	};
	const compileMain = () => {
		const hasWorkers = (workerRoots.workerEntries?.length ?? 0) !== 0;
		if (hasWorkers && options.relocatable)
			fragmentFallback = "worker roots use independent whole-program images";
		if (!hasWorkers && fragmentsApply && !forceCompile) {
			try {
				const compileFragments = () => {
					const fragments = compileBuildFragments({
						target: options.interpreted === true ? "runtime" : "native",
						graph: currentGraph(),
						config: options.config,
						execution: options.execution,
						platformSourceRoot,
						facts,
						stripTypes: options.stripTypes,
						stripperIdentity: options.stripperIdentity,
						cacheDirectory: options.cacheDirectory,
						session,
						phases,
						onCompilePhase: options.onCompilePhase,
						dependencyWorker: options.dependencyWorker,
					});
					verifyReusedFragments(fragments);
					return fragments;
				};
				let fragments: CompiledBuildFragments;
				try {
					fragments = compileFragments();
				} catch (error) {
					if (!(error instanceof ArtifactReadError)) throw error;
					controls?.signal?.throwIfAborted();
					fragments = compileFragments();
				}
				const native = fragments.native;
				if (native !== undefined) loadProgramImage = () => native.programImage;
				imageStats = fragments.imageStats;
				diagnostics = fragments.diagnostics;
				runtimeArtifactIdentities = fragments.runtimeArtifacts.map(
					({ digest: artifactDigest, size, mtimeMs, ctimeMs, ino, dev }) => ({
						digest: artifactDigest,
						size,
						mtimeMs,
						ctimeMs,
						ino,
						dev,
					}),
				);
				if (native !== undefined) {
					const {
						digest: compilerDigest,
						size,
						mtimeMs,
						ctimeMs,
						ino,
						dev,
					} = native.compilerArtifact;
					compilerArtifactIdentity = {
						digest: compilerDigest,
						size,
						mtimeMs,
						ctimeMs,
						ino,
						dev,
					};
					fragmentCompilerArtifactIdentities = native.fragmentCompilerArtifacts.map(
						({ digest: artifactDigest, size, mtimeMs, ctimeMs, ino, dev }) => ({
							digest: artifactDigest,
							size,
							mtimeMs,
							ctimeMs,
							ino,
							dev,
						}),
					);
				}
				loadFragmentWires = () => fragments.wires;
				fragmentArtifacts = {
					hits: fragments.artifactHits,
					misses: fragments.artifactMisses,
				};
			} catch (error) {
				if (!(error instanceof UnsupportedLinkedImagesError)) throw error;
				fragmentFallback = error.message;
				compileWholeImage();
			}
		} else {
			compileWholeImage();
		}
	};
	const compileWholeImage = () => {
		prepareMain();
		const programImage = compileProgramImage(
			takeSemantic,
			facts,
			options,
			phases,
			(report, plan) => {
				optimizationReport = report;
				// The plan's certificate keeps the whole Core program alive through
				// emission and the native build; only compiler profiles read it.
				if (options.profile === true) optimizationPlan = plan;
			},
		);
		loadProgramImage = () => programImage;
		imageStats = programImageStats(programImage);
		const serializeStartedAt = Date.now();
		if (liveProfile) {
			wires = [serializeRuntimeImage(programImage.runtime)];
		} else {
			const artifacts = serializeProgramImageArtifacts(programImage);
			compilerWire = artifacts.compilerWire;
			wires = [artifacts.runtimeWire];
		}
		phases.serializeMs += Date.now() - serializeStartedAt;
	};
	const workerOptions: CompileEntrypointOptions = {
		enforcePolicies: options.enforcePolicies,
		buildConfig: options.config,
		execution: options.execution,
		stripTypes: options.stripTypes,
		parseCache,
		platformSourceRoot,
		optimization: options.optimization,
		coreVerification: options.coreVerification,
		coreInstrumentation: options.coreInstrumentation,
		onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
	};
	const serialWorkerResolutionInputs: Array<ModuleResolutionInput> = [];
	const compileWorkers = () => {
		const workerStartedAt = Date.now();
		const result = compileWorkerImages(workerRoots, {
			...workerOptions,
			runPhase(phase, run) {
				const result = run();
				if (phase === "graph")
					serialWorkerResolutionInputs.push(...(result as ModuleGraph).resolutionInputs);
				return result;
			},
		});
		phases.workerMs += Date.now() - workerStartedAt;
		return result;
	};
	const publishFrontend = (
		workerImages: ReadonlyArray<CompiledWorkerImage>,
		workerDiagnostics: ReadonlyArray<CompilerDiagnostic> = [],
		workerDependencies: ReadonlyArray<BuildDependencyIdentity> = [],
		workerResolutionInputs: ReadonlyArray<ModuleResolutionInput> = serialWorkerResolutionInputs,
	): CompiledBuildFrontend => {
		const resolutionByKey = new Map(ownerResolutionInputs);
		for (const [key, observation] of workerResolutionInputs) {
			const previous = resolutionByKey.get(key);
			if (previous !== undefined && previous !== observation)
				throw new Error(`root resolution input generations differ: ${key.slice(5)}`);
			resolutionByKey.set(key, observation);
		}
		const resolutionInputs = [...resolutionByKey].sort(([left], [right]) =>
			left < right ? -1 : left > right ? 1 : 0,
		);
		validateRootResolutionInputs(resolutionInputs);
		diagnostics.push(...workerDiagnostics);
		const workerArtifacts = cacheWorkerImages(workerImages, artifactRoot);
		const nativeProgramImage = loadProgramImage;
		const nativeHostInstalls =
			options.relocatable || nativeProgramImage === undefined
				? undefined
				: [
						nativeProgramImage().runtime.hostInstalls,
						...workerImages.map(({ image }) => image.runtime.hostInstalls),
					];
		const dependenciesByPath = new Map(
			snapshotDependencies(dependencyInputs, session).map((input) => [input.path, input]),
		);
		for (const input of workerDependencies) dependenciesByPath.set(input.path, input);
		const dependencies = [...dependenciesByPath.values()].sort((left, right) =>
			left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
		);
		session.flush();
		const key = contentKey(identity, entrypoint, dependencies);
		const runtimeArtifacts =
			runtimeArtifactIdentities ??
			wires!.map((runtimeWire) => {
				const {
					digest: wireDigest,
					size,
					mtimeMs,
					ctimeMs,
					ino,
					dev,
				} = publishFrontendWire(runtimeWire, artifactRoot);
				return { digest: wireDigest, size, mtimeMs, ctimeMs, ino, dev };
			});
		const compilerArtifact =
			compilerArtifactIdentity ??
			(compilerWire === undefined
				? undefined
				: (() => {
						const {
							digest: artifactDigest,
							size,
							mtimeMs,
							ctimeMs,
							ino,
							dev,
						} = publishFrontendCompilerArtifact(compilerWire, artifactRoot);
						return { digest: artifactDigest, size, mtimeMs, ctimeMs, ino, dev };
					})());
		const optimizationDetails =
			optimizationReport === undefined
				? undefined
				: formatCoreOptimizationReport(optimizationReport);
		// A whole-program fallback compiles one image, which its compiler artifact describes.
		const fragmentCompilerArtifacts =
			fragmentCompilerArtifactIdentities ??
			(runtimeArtifacts.length === 1 && compilerArtifact !== undefined
				? [compilerArtifact]
				: undefined);
		const runtimeArtifactFiles = runtimeArtifacts.map((artifact) => ({
			digest: artifact.digest,
			path: frontendWirePath(artifact.digest, artifactRoot),
			size: artifact.size,
		}));
		const materializeWires = () => (wires ??= loadFragmentWires!());
		const embedDeclarations =
			nativeHostInstalls !== undefined
				? embedDeclarationsOf(
						nativeHostInstalls.map((hostInstalls) => ({ hostInstalls })),
					)
				: mayEmbedAssets
					? embedDeclarationsOfWires([
							...materializeWires(),
							...workerImages.map((worker) => worker.wire),
						])
					: [];
		// A forced compile builds one image where fragments apply; publishing it would
		// hand later unforced builds a different program shape under the same identity.
		if (!liveProfile && (!forceCompile || !fragmentsApply)) {
			const cachedResolution = groupAbsentProbes(
				resolutionInputsBeyondFiles(
					resolutionInputs,
					dependencies.map((dependency) => dependency.path),
				),
				startedAt,
				previousAbsentProbes,
			);
			publishCacheManifest(
				path.dirname(artifactRoot),
				manifestPath(root, entrypoint, identity),
				[
					...runtimeArtifacts.map(({ digest }) => frontendWirePath(digest, artifactRoot)),
					...(fragmentCompilerArtifacts ?? []).map(({ digest }) =>
						frontendCompilerArtifactPath(digest, artifactRoot),
					),
					...(compilerArtifact === undefined
						? []
						: [frontendCompilerArtifactPath(compilerArtifact.digest, artifactRoot)]),
					...workerArtifacts.flatMap(({ runtime, compiler }) => [
						runtime.path,
						compiler.path,
					]),
				],
				`${JSON.stringify({
					schema: BUILD_FRONTEND_CACHE_SCHEMA,
					closure: {
						scope: facts.closure.scope,
						roots: facts.closure.roots,
						openings: facts.closure.openings,
					},
					execution: readsExecution ? executionIdentity(options.execution) : null,
					watchProxyCommand: proxyCommand,
					identity,
					contentKey: key,
					runtimeArtifacts,
					...(fragmentCompilerArtifacts === undefined
						? {}
						: { fragmentCompilerArtifacts }),
					workerArtifacts,
					embedDeclarations,
					nativeHostInstalls,
					...(compilerArtifact === undefined ? {} : { compilerArtifact }),
					imageStats,
					entrypoint,
					resolutionInputs: cachedResolution.inputs,
					absentProbes: cachedResolution.absent,
					dependencies,
					diagnostics,
					optimizationDetails,
				} satisfies BuildFrontendManifest)}\n`,
			);
		}

		return {
			workerImages,
			embedDeclarations,
			nativeHostInstalls,
			nativeImageIdentity: nativeImageIdentity(compilerArtifact, workerArtifacts),
			get programImage() {
				if (nativeProgramImage === undefined) throw interpretedFrontendError();
				return nativeProgramImage();
			},
			get wire() {
				return materializeWires().at(-1)!;
			},
			get wires() {
				return runtimeArtifacts.length > 1 ? materializeWires() : undefined;
			},
			cache: "miss",
			closure: facts.closure,
			frontendMs: Date.now() - startedAt,
			phases,
			dependencies: dependencies.map((dependency) => dependency.path),
			moduleParses: moduleParseStats(),
			fileDigests: fileDigestStats(),
			runtimeArtifacts: runtimeArtifactFiles,
			unverifiedRuntimeArtifacts: runtimeArtifactFiles,
			...(fragmentCompilerArtifacts === undefined
				? {}
				: {
						fragmentCompilerArtifacts: fragmentCompilerArtifacts.map((artifact) => ({
							digest: artifact.digest,
							path: frontendCompilerArtifactPath(artifact.digest, artifactRoot),
							size: artifact.size,
						})),
					}),
			imageStats,
			diagnostics,
			...(optimizationReport === undefined ? {} : { optimizationReport }),
			optimizationDetails,
			...(optimizationPlan === undefined ? {} : { optimizationPlan }),
			fragmentArtifacts,
			fragmentFallback,
		};
	};
	return {
		kind: "compile",
		get graph() {
			return currentGraph();
		},
		workerOptions,
		prepareMain,
		captureInputs: () => snapshotDependencies(dependencyInputs, session),
		recordWorkerMs: (durationMs) => {
			phases.workerMs += durationMs;
			phases.workerOverlap = true;
		},
		compileMain,
		compileWorkers,
		publish: publishFrontend,
	};
}

function compileProgramImage(
	takeSemantic: () => SemanticProgram,
	facts: CompilerProgramFacts,
	options: CompileBuildFrontendOptions,
	phases: BuildFrontendPhases,
	onOptimization: (report: CoreOptimizationReport, plan: CoreOptimizationPlan) => void,
): ProgramImage {
	// Experiment: keys for the native render store, which emission in this process reads.
	const keys = nativeRenderStoreRequested() ? nativeRenderKeyRequest() : undefined;
	const coreOptions: CompileCoreOptions = {
		facts,
		...(keys === undefined ? {} : { nativeFunctionKeys: keys.request }),
		optimization: options.optimization,
		coreVerification: options.coreVerification,
		coreInstrumentation: options.coreInstrumentation ?? "off",
		profile: options.profile,
		afterCoreOptimization(program, context, report, plan) {
			options.afterCoreOptimization?.(program, context, report, plan);
			onOptimization(report, plan);
		},
		runPhase(phase, run) {
			const phaseStartedAt = Date.now();
			try {
				return run();
			} finally {
				const durationMs = Date.now() - phaseStartedAt;
				phases.compileMs += durationMs;
				options.onCompilePhase?.(phase, durationMs);
			}
		},
	};
	const runPhase = coreOptions.runPhase!;
	const image = compileConstructedCoreToProgramImage(
		() => constructSemanticProgramCore(takeSemantic(), coreOptions, runPhase),
		coreOptions,
		runPhase,
	);
	const received = keys?.result();
	if (received !== undefined) rememberNativeRenderKeys(image, received);
	return image;
}
