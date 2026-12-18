import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { fileIdentity, publishCacheManifest } from "./artifact-store.ts";
import { writeFileAtomically } from "./atomic-file.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import type {
	BuildModuleGraphOptions,
	ExternalModuleInterface,
	ModuleGoal,
	ModuleGraph,
	ModuleResolutionInput,
} from "./compiler/frontend/module-graph.ts";
import {
	buildModuleGraph,
	moduleResolutionInputUnchanged,
} from "./compiler/frontend/module-graph.ts";
import type { CompileCorePhase } from "./compiler/pipeline/compile-core.ts";
import { compilerProgramFactsFromConfig } from "./compiler/shared/compiler-facts.ts";
import type { CompilerProgramFacts } from "./compiler/shared/compiler-facts.ts";
import {
	chunkMatchesPlan,
	earlierChunkInterfaces,
	implicitSourceBuiltinProviders,
	planDependencyChunks,
	restoreDependencyChunkPlan,
	storeDependencyChunkPlan,
} from "./dependency-chunks.ts";
import type { DependencyChunkPlan } from "./dependency-chunks.ts";
import {
	DEPENDENCY_LOCKFILES,
	frontendDigest,
	FrontendCompilationSession,
} from "./frontend-cache.ts";
import {
	compiledByWorker,
	compileLinkedImage,
	findLinkedImage,
	linkedImageEnvironment,
	linkedImageRootImport,
	linkedImageIdentity,
	linkedSourceDigest,
	packageRootModule,
	packageRootSource,
	restoreLinkedImage,
	UnsupportedLinkedImagesError,
} from "./linked-images.ts";
import type {
	LinkedImageArtifact,
	LinkedImageEnvironment,
	LinkedImageReference,
	LinkedImageTarget,
} from "./linked-images.ts";
import { nativeBuildJobs, runIndependentCommands } from "./native-command.ts";
import { executionIdentity } from "./platform/execution.ts";
import type { Execution } from "./platform/execution.ts";
import { removeAtProcessEnd, removeBeforeProcessEnd } from "./process-scratch.ts";

const DEPENDENCY_FRAGMENT_FAMILY = "dependency-fragments";
const ISLAND_KIND = "dependency-island";
const CHUNK_KIND = "dependency-chunk";
const PACKAGE_ROOT_KIND = "package-root";
const CHUNK_PLAN_SCHEMA = 2;
const REQUEST_SUFFIX = ".json";
/** Present once a worker failed, so the others claim no further requests. */
const STOPPED_FILE = "stopped";

export interface DependencyFragmentPhases {
	graphMs: number;
	semanticMs: number;
	compileMs: number;
	serializeMs: number;
	workerMs: number;
}

export interface DependencyFragmentWorker {
	tool: string;
	args: Array<string>;
}

export interface DependencyFragmentArtifact extends LinkedImageArtifact {
	/** The island targets this image publishes; none for a package root. */
	readonly targets: ReadonlyArray<string>;
}

export interface CompileDependencyFragmentsOptions {
	target: LinkedImageTarget;
	graph: ModuleGraph;
	externalSourceBuiltinProviders?: ReadonlySet<string>;
	/** Dependency modules imported from outside `node_modules`. */
	targets: ReadonlyArray<string>;
	/** CommonJS targets whose wrappers run on demand through the registry. */
	requiredRoots?: ReadonlySet<string>;
	config: ResolvedBuildConfig;
	execution?: Execution;
	platformSourceRoot?: string;
	facts: CompilerProgramFacts;
	stripTypes: BuildModuleGraphOptions["stripTypes"];
	stripperIdentity: string;
	cacheDirectory?: string;
	session: FrontendCompilationSession;
	phases: DependencyFragmentPhases;
	onCompilePhase?: (phase: CompileCorePhase, durationMs: number) => void;
	worker?: DependencyFragmentWorker;
	/** Reuse the resolved set of images on a subsequent application build. */
	reuseOnRebuild?: boolean;
	/** Hidden CLI tasks for other missing images, run beside the islands' workers. */
	parallelTasks?: ReadonlyArray<ReadonlyArray<string>>;
}

interface DependencyFragmentRequest {
	schema: 7;
	target: LinkedImageTarget;
	targets: Array<string>;
	requiredRoots: Array<string>;
	entrySource: string;
	externalSourceBuiltinProviders?: Array<string>;
	config: ResolvedBuildConfig;
	execution?: Execution;
	platformSourceRoot?: string;
	stripperIdentity: string;
	cacheDirectory?: string;
	/** Present when the request compiles one chunk of the island of `targets`. */
	chunk?: SerializedChunk;
}

interface SerializedChunk {
	/** The island's package root, which a chunk's own modules may not determine. */
	packageRoot: string | null;
	members: Array<string>;
	entrySource: string;
	requiredRoots: Array<string>;
	external: Array<[string, ExternalModuleInterface]>;
}

/** One image to compile: a whole island, or one chunk of a split island. */
interface DependencyUnit {
	kind: typeof ISLAND_KIND | typeof CHUNK_KIND;
	graph: ModuleGraph;
	exports: "all" | ReadonlySet<string>;
	packageRoot: string | undefined;
	/** The island targets the unit's image publishes. */
	targets: Array<string>;
	islandTargets: Array<string>;
	islandEntrySource: string;
	chunk?: SerializedChunk;
	plan?: DependencyChunkPlan;
}

interface DependencyImageSet {
	readonly sources: ReadonlyArray<
		readonly [file: string, goal: ModuleGoal, digest: string]
	>;
	readonly resolutionInputs: ReadonlyArray<ModuleResolutionInput>;
	readonly images: ReadonlyArray<
		LinkedImageReference & { targets: ReadonlyArray<string> }
	>;
}

export function isExternalModule(file: string): boolean {
	return file.split(path.sep).includes("node_modules");
}

function islandEnvironment(
	options: Pick<
		CompileDependencyFragmentsOptions,
		| "target"
		| "config"
		| "facts"
		| "stripperIdentity"
		| "cacheDirectory"
		| "phases"
		| "onCompilePhase"
	>,
): LinkedImageEnvironment {
	return linkedImageEnvironment({
		producer: "dependency-fragment",
		family: DEPENDENCY_FRAGMENT_FAMILY,
		target: options.target,
		config: options.config,
		facts: options.facts,
		stripperIdentity: options.stripperIdentity,
		cacheDirectory: options.cacheDirectory,
		phases: options.phases,
		onCompilePhase: options.onCompilePhase,
	});
}

function dependencyLockfileIdentities(
	entry: string,
): Array<readonly [file: string, identity: string | null]> {
	const directories = new Set<string>();
	for (const start of [path.dirname(entry), process.cwd()]) {
		let directory = start;
		while (!directories.has(directory)) {
			directories.add(directory);
			const parent = path.dirname(directory);
			if (parent === directory) break;
			directory = parent;
		}
	}
	return [...directories].sort().flatMap((directory) =>
		DEPENDENCY_LOCKFILES.map((name) => {
			const file = path.join(directory, name);
			const stats = statSync(file, { throwIfNoEntry: false });
			return [file, stats === undefined ? null : fileIdentity(stats)] as const;
		}),
	);
}

function dependencyImageSetPath(
	environment: LinkedImageEnvironment,
	options: CompileDependencyFragmentsOptions,
	chunking: boolean,
): string | undefined {
	try {
		const identity = frontendDigest(
			JSON.stringify({
				environment: environment.identity,
				targets: options.targets,
				requiredRoots: options.targets.filter((target) =>
					options.requiredRoots?.has(target),
				),
				externalSourceBuiltinProviders: [
					...(options.externalSourceBuiltinProviders ?? []),
				].sort(),
				chunking,
				config: options.config,
				execution: executionIdentity(options.execution),
				locks: dependencyLockfileIdentities(options.graph.entry),
			}),
		);
		return path.join(environment.referenceRoot, "image-sets", `${identity}.json`);
	} catch {
		return undefined;
	}
}

function readDependencyImageSet(
	file: string,
	environment: LinkedImageEnvironment,
	graph: ModuleGraph,
): Array<DependencyFragmentArtifact> | undefined {
	try {
		const stored = JSON.parse(readFileSync(file, "utf-8")) as DependencyImageSet;
		const observed = new Map(graph.resolutionInputs);
		for (const input of stored.resolutionInputs) {
			const current = observed.get(input[0]);
			// Synthetic island entries make some resolver observations of their own.
			if (
				current === undefined
					? !moduleResolutionInputUnchanged(input)
					: current !== input[1]
			)
				return undefined;
		}
		for (const [file, goal, digest] of stored.sources) {
			const record = graph.modules.get(file);
			if (record?.goal !== goal || linkedSourceDigest(record) !== digest)
				return undefined;
		}
		const images: Array<DependencyFragmentArtifact> = [];
		for (const reference of stored.images) {
			const image = restoreLinkedImage(environment, reference);
			if (image === undefined || !Array.isArray(reference.targets)) return undefined;
			images.push(Object.assign(image, { targets: reference.targets }));
		}
		return images.length === 0 ? undefined : images;
	} catch {
		return undefined;
	}
}

function publishDependencyImageSet(
	environment: LinkedImageEnvironment,
	file: string,
	graph: ModuleGraph,
	dependencyGraphs: ReadonlySet<ModuleGraph>,
	artifacts: ReadonlyArray<DependencyFragmentArtifact>,
): boolean {
	const sources = new Map<string, readonly [string, ModuleGoal, string]>();
	const resolutionInputs = new Map<string, string>();
	for (const dependencyGraph of dependencyGraphs) {
		for (const [key, observation] of dependencyGraph.resolutionInputs) {
			const previous = resolutionInputs.get(key);
			if (previous !== undefined && previous !== observation) return false;
			resolutionInputs.set(key, observation);
		}
		for (const record of dependencyGraph.modules.values()) {
			if (
				record.path === dependencyGraph.entry ||
				record.host !== undefined ||
				record.external !== undefined
			)
				continue;
			const original = graph.modules.get(record.path);
			// The next application graph has to supply the source for every dependency.
			if (original?.goal !== record.goal || original.source !== record.source)
				return false;
			sources.set(record.path, [record.path, record.goal, linkedSourceDigest(record)]);
		}
	}
	const stored: DependencyImageSet = {
		sources: [...sources.values()],
		resolutionInputs: [...resolutionInputs],
		images: artifacts.map((artifact) => ({
			runtimeArtifact: artifact.runtimeArtifact,
			...(artifact.native === undefined
				? {}
				: { compilerArtifact: artifact.native.compilerArtifact }),
			diagnostics: artifact.diagnostics,
			interfaces: artifact.interfaces,
			stats: artifact.stats,
			targets: artifact.targets,
		})),
	};
	publishCacheManifest(
		path.dirname(environment.artifactRoot),
		file,
		stored.images.flatMap(({ runtimeArtifact, compilerArtifact }) =>
			compilerArtifact === undefined
				? [runtimeArtifact.path]
				: [runtimeArtifact.path, compilerArtifact.path],
		),
		`${JSON.stringify(stored)}\n`,
	);
	return true;
}

function reachableExternalModules(graph: ModuleGraph, target: string): Set<string> {
	const reachable = new Set<string>();
	const pending = [target];
	while (pending.length > 0) {
		const current = pending.pop()!;
		if (reachable.has(current) || !isExternalModule(current)) continue;
		reachable.add(current);
		const record = graph.modules.get(current);
		if (record === undefined) continue;
		for (const dependency of record.dependencies) {
			if (dependency.resolvedPath !== null && isExternalModule(dependency.resolvedPath)) {
				pending.push(dependency.resolvedPath);
			}
		}
	}
	return reachable;
}

interface DependencyIsland {
	targets: Array<string>;
	modules: Set<string>;
}

function intersects(left: Set<string>, right: Set<string>): boolean {
	for (const value of left) if (right.has(value)) return true;
	return false;
}

/**
 * Group roots by overlapping transitive closures. Disjoint roots may safely run
 * as separate VM images; overlapping roots must remain together so every module
 * is instantiated exactly once. Package cycles naturally stay in one closure.
 */
function dependencyIslands(
	graph: ModuleGraph,
	targets: ReadonlyArray<string>,
): Array<DependencyIsland> {
	const islands: Array<DependencyIsland> = [];
	for (const target of [...targets].sort()) {
		const modules = reachableExternalModules(graph, target);
		const overlapping = islands.filter((island) => intersects(island.modules, modules));
		if (overlapping.length === 0) {
			islands.push({ targets: [target], modules });
			continue;
		}
		const merged = overlapping[0]!;
		merged.targets.push(target);
		for (const module of modules) merged.modules.add(module);
		for (const other of overlapping.slice(1)) {
			merged.targets.push(...other.targets);
			for (const module of other.modules) merged.modules.add(module);
			islands.splice(islands.indexOf(other), 1);
		}
	}
	for (const island of islands) island.targets.sort();
	return islands.sort((left, right) =>
		left.targets[0]! < right.targets[0]!
			? -1
			: left.targets[0]! > right.targets[0]!
				? 1
				: 0,
	);
}

/**
 * An island publishes all its roots, including CommonJS wrappers that evaluate
 * on demand. The roots are relative to its entry to keep the image relocatable.
 */
function islandGraph(
	targets: ReadonlyArray<string>,
	requiredRoots: ReadonlyArray<string>,
	entrySource: string,
	options: Pick<
		CompileDependencyFragmentsOptions,
		| "config"
		| "execution"
		| "platformSourceRoot"
		| "stripTypes"
		| "session"
		| "externalSourceBuiltinProviders"
	>,
): ModuleGraph {
	const directory = path.dirname(targets[0]!);
	const entry = path.join(
		directory,
		dependencyEntryName("island", directory, entrySource, requiredRoots),
	);
	return buildModuleGraph(entry, {
		entryGoal: "module",
		entrySource,
		requiredRoots,
		externalSourceBuiltinProviders: options.externalSourceBuiltinProviders,
		stripTypes: options.stripTypes,
		buildConfig: options.config,
		execution: options.execution,
		platformSourceRoot: options.platformSourceRoot,
		parseCache: options.session.moduleParses,
	});
}

function relativeDependencySpecifier(directory: string, file: string): string {
	const specifier = path.relative(directory, file).split(path.sep).join("/");
	return specifier.startsWith("../") ? specifier : `./${specifier}`;
}

function dependencyEntryName(
	kind: string,
	directory: string,
	entrySource: string,
	requiredRoots: ReadonlyArray<string>,
): string {
	const key = frontendDigest(
		JSON.stringify([
			entrySource,
			requiredRoots.map((file) => relativeDependencySpecifier(directory, file)),
		]),
	);
	return `.maligator-dependency-${kind}-${key.slice(0, 24)}.mts`;
}

function dependencyRootImports(
	graph: ModuleGraph,
	directory: string,
	modules: ReadonlyArray<string>,
): string {
	return modules
		.map((module) =>
			linkedImageRootImport(graph, module, (file) =>
				relativeDependencySpecifier(directory, file),
			),
		)
		.join("");
}

/**
 * The `node_modules` directory holding every module of an interpreted island. The
 * island then compiles against that root, so the same packages installed at another
 * location reuse its image.
 */
function islandPackageRoot(
	target: LinkedImageTarget,
	graph: ModuleGraph,
): string | undefined {
	if (target !== "runtime") return undefined;
	const sourceBuiltins = new Set(graph.sourceBuiltinProviders);
	let root: string | undefined;
	for (const record of graph.modules.values()) {
		// Source built-ins have toolchain identities across package installations.
		if (
			record.host !== undefined ||
			(record.virtual === true && sourceBuiltins.has(record.path))
		) {
			continue;
		}
		const segments = record.path.split(path.sep);
		const index = segments.indexOf("node_modules");
		if (index < 0) return undefined;
		const directory = segments.slice(0, index + 1).join(path.sep);
		if (root !== undefined && root !== directory) return undefined;
		root = directory;
	}
	return root;
}

function packageRootGraph(
	directory: string,
	options: Pick<
		CompileDependencyFragmentsOptions,
		"config" | "execution" | "platformSourceRoot" | "stripTypes" | "session"
	>,
): ModuleGraph {
	return buildModuleGraph(packageRootModule(directory), {
		entryGoal: "module",
		entrySource: packageRootSource(directory),
		stripTypes: options.stripTypes,
		buildConfig: options.config,
		execution: options.execution,
		platformSourceRoot: options.platformSourceRoot,
		parseCache: options.session.moduleParses,
	});
}

/**
 * A chunk's graph: its entry imports the members it evaluates, its other CommonJS
 * members join as required roots, and earlier chunks' members are external.
 */
function chunkGraph(
	chunk: Pick<SerializedChunk, "members" | "entrySource" | "requiredRoots">,
	external: ReadonlyMap<string, ExternalModuleInterface>,
	options: Pick<
		CompileDependencyFragmentsOptions,
		| "config"
		| "execution"
		| "platformSourceRoot"
		| "stripTypes"
		| "session"
		| "externalSourceBuiltinProviders"
	>,
): ModuleGraph {
	const members = chunk.members;
	const directory = path.dirname(members[0]!);
	const entry = path.join(
		directory,
		dependencyEntryName("chunk", directory, chunk.entrySource, chunk.requiredRoots),
	);
	const graph = buildModuleGraph(entry, {
		entryGoal: "module",
		entrySource: chunk.entrySource,
		requiredRoots: chunk.requiredRoots,
		externalModules: external,
		externalSourceBuiltinProviders: options.externalSourceBuiltinProviders,
		stripTypes: options.stripTypes,
		buildConfig: options.config,
		execution: options.execution,
		platformSourceRoot: options.platformSourceRoot,
		parseCache: options.session.moduleParses,
	});
	const memberSet = new Set(members);
	// Each image can retain a lazy provider. Wire loading shares its state by builtin ID.
	const implicitProviders = implicitSourceBuiltinProviders(graph);
	const own = [...graph.modules.values()].filter(
		(record) =>
			record.path !== entry &&
			record.host === undefined &&
			record.external === undefined &&
			!implicitProviders.has(record.path),
	);
	if (
		own.length !== memberSet.size ||
		!own.every((record) => memberSet.has(record.path))
	) {
		throw new UnsupportedLinkedImagesError(
			"a dependency chunk reached modules outside its plan",
		);
	}
	return graph;
}

interface Island {
	targets: Array<string>;
	graph: ModuleGraph;
	entrySource: string;
	packageRoot: string | undefined;
}

function chunkPlanFile(environment: LinkedImageEnvironment, island: Island): string {
	return path.join(
		environment.root,
		"chunk-plans",
		`${linkedImageIdentity(environment, ISLAND_KIND, island.graph, new Set(island.targets), island.packageRoot)}.json`,
	);
}

/** Record the island's plan; none keeps it whole until its identity changes. */
function storeChunkPlan(
	environment: LinkedImageEnvironment,
	island: Island,
	plan: DependencyChunkPlan | undefined,
): void {
	writeFileAtomically(
		chunkPlanFile(environment, island),
		`${JSON.stringify({
			schema: CHUNK_PLAN_SCHEMA,
			plan:
				plan === undefined ? null : storeDependencyChunkPlan(plan, island.packageRoot),
		})}\n`,
	);
}

/** The island's chunk plan, derived once per island identity. */
function islandChunkPlan(
	environment: LinkedImageEnvironment,
	island: Island,
	phases: DependencyFragmentPhases,
): DependencyChunkPlan | undefined {
	try {
		const stored = JSON.parse(
			readFileSync(chunkPlanFile(environment, island), "utf-8"),
		) as {
			schema?: number;
			plan?: Parameters<typeof restoreDependencyChunkPlan>[0] | null;
		};
		if (stored.schema === CHUNK_PLAN_SCHEMA && stored.plan !== undefined) {
			return stored.plan === null
				? undefined
				: restoreDependencyChunkPlan(stored.plan, island.packageRoot);
		}
	} catch {
		// A missing or damaged plan is derived again.
	}
	const startedAt = Date.now();
	const plan = planDependencyChunks(island.graph, new Set(island.targets));
	phases.semanticMs += Date.now() - startedAt;
	storeChunkPlan(environment, island, plan);
	return plan;
}

/**
 * Compile the requests on one worker process per lane. A worker serves requests until
 * none are left: each CLI start evaluates the compiler before its first request, and
 * later requests reuse the warm process and its session. Workers claim requests in
 * the directory's order, which keeps the largest-first schedule and balances lanes.
 */
function compileWithWorkers(
	root: string,
	requests: Array<DependencyFragmentRequest>,
	worker: DependencyFragmentWorker,
	tasks: ReadonlyArray<ReadonlyArray<string>>,
	jobs: number,
): number {
	const startedAt = Date.now();
	const requestRoot = path.join(root, "requests");
	mkdirSync(requestRoot, { recursive: true });
	const batch = mkdtempSync(path.join(requestRoot, "batch-"));
	removeAtProcessEnd(batch);
	try {
		const width = String(requests.length).length;
		requests.forEach((request, index) => {
			writeFileSync(
				path.join(batch, `${String(index).padStart(width, "0")}${REQUEST_SUFFIX}`),
				`${JSON.stringify(request)}\n`,
			);
		});
		const workers = Array.from({ length: Math.min(jobs, requests.length) }, () => ({
			tool: worker.tool,
			args: [...worker.args, "--maligator-internal-dependency-fragments", batch],
		}));
		runIndependentCommands(
			[
				...workers,
				...tasks.map((task) => ({ tool: worker.tool, args: [...worker.args, ...task] })),
			],
			{ cwd: process.cwd(), env: process.env, verbose: false, jobs },
		);
	} finally {
		removeBeforeProcessEnd(batch);
	}
	return Date.now() - startedAt;
}

/**
 * Internal worker entry used by the self-hosted CLI's synchronous coordinator. A
 * worker claims each request by creating its claim file exclusively. A failing
 * request marks the batch stopped before it fails the process, so the other workers
 * claim nothing more and the coordinator reports this worker's status and stderr.
 */
export function compileDependencyFragmentRequests(
	directory: string,
	stripTypes: BuildModuleGraphOptions["stripTypes"],
): void {
	const batch = path.resolve(directory);
	const stopped = path.join(batch, STOPPED_FILE);
	const names = readdirSync(batch)
		.filter((name) => name.endsWith(REQUEST_SUFFIX))
		.sort();
	// The requests share the coordinator's sources and cache directory, so their
	// compiles share one session: its manifests load once and parses carry over.
	const session = new FrontendCompilationSession();
	for (const name of names) {
		if (existsSync(stopped)) break;
		try {
			closeSync(
				openSync(
					path.join(batch, `${name.slice(0, -REQUEST_SUFFIX.length)}.claim`),
					"wx",
				),
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		try {
			compileDependencyFragmentRequest(path.join(batch, name), stripTypes, session);
		} catch (error) {
			writeFileSync(stopped, "");
			throw error;
		}
	}
	session.flush();
}

function compileDependencyFragmentRequest(
	file: string,
	stripTypes: BuildModuleGraphOptions["stripTypes"],
	session: FrontendCompilationSession,
): void {
	const request = JSON.parse(readFileSync(file, "utf-8")) as
		| DependencyFragmentRequest
		| undefined;
	if (
		request?.schema !== 7 ||
		!Array.isArray(request.targets) ||
		request.targets.length === 0 ||
		typeof request.entrySource !== "string" ||
		!Array.isArray(request.requiredRoots)
	) {
		throw new Error("invalid dependency fragment worker request");
	}
	session.useCacheDirectory(request.cacheDirectory);
	const environment = islandEnvironment({
		target: request.target,
		config: request.config,
		facts: compilerProgramFactsFromConfig(request.config),
		stripperIdentity: request.stripperIdentity,
		cacheDirectory: request.cacheDirectory,
		phases: { graphMs: 0, semanticMs: 0, compileMs: 0, serializeMs: 0, workerMs: 0 },
	});
	const graphOptions = {
		config: request.config,
		execution: request.execution,
		platformSourceRoot: request.platformSourceRoot,
		externalSourceBuiltinProviders: new Set(request.externalSourceBuiltinProviders),
		stripTypes,
		session,
	};
	if (request.chunk === undefined) {
		const graph = islandGraph(
			request.targets,
			request.requiredRoots,
			request.entrySource,
			graphOptions,
		);
		compileLinkedImage(
			environment,
			ISLAND_KIND,
			graph,
			new Set(request.targets),
			islandPackageRoot(request.target, graph),
		);
	} else {
		const graph = chunkGraph(
			request.chunk,
			new Map(request.chunk.external),
			graphOptions,
		);
		compileLinkedImage(
			environment,
			CHUNK_KIND,
			graph,
			new Set(request.chunk.members),
			request.chunk.packageRoot ?? undefined,
		);
	}
}

/** Compile independently reusable, module-singleton-safe dependency images. */
export function compileDependencyFragments(
	options: CompileDependencyFragmentsOptions,
): Array<DependencyFragmentArtifact> {
	const environment = islandEnvironment(options);
	const graphStartedAt = Date.now();
	const tasks = options.parallelTasks ?? [];
	const jobs = options.worker === undefined ? 1 : nativeBuildJobs(process.env);
	// The additional chunk graphs only pay off when they can compile side by side.
	const chunking = options.target === "runtime" && jobs > 1;
	const setPath =
		options.reuseOnRebuild && tasks.length === 0
			? dependencyImageSetPath(environment, options, chunking)
			: undefined;
	if (setPath !== undefined && !options.session.dependencyInputsInvalidated) {
		const images = readDependencyImageSet(setPath, environment, options.graph);
		if (images !== undefined) {
			options.phases.graphMs += Date.now() - graphStartedAt;
			return images;
		}
	}
	const islands = dependencyIslands(options.graph, options.targets).map(
		({ targets }): Island => {
			const requiredRoots = targets.filter((target) =>
				options.requiredRoots?.has(target),
			);
			const entrySource = dependencyRootImports(
				options.graph,
				path.dirname(targets[0]!),
				targets.filter((target) => !options.requiredRoots?.has(target)),
			);
			const graph = islandGraph(targets, requiredRoots, entrySource, options);
			return {
				targets,
				graph,
				entrySource,
				packageRoot: islandPackageRoot(options.target, graph),
			};
		},
	);
	const islandUnit = (island: Island): DependencyUnit => ({
		kind: ISLAND_KIND,
		graph: island.graph,
		exports: new Set(island.targets),
		packageRoot: island.packageRoot,
		targets: island.targets,
		islandTargets: island.targets,
		islandEntrySource: island.entrySource,
	});
	const islandUnits = islands.map((island): Array<DependencyUnit> => {
		const plan = chunking
			? islandChunkPlan(environment, island, options.phases)
			: undefined;
		if (plan === undefined) return [islandUnit(island)];
		try {
			return plan.chunks.map((chunk, index) => {
				const external = earlierChunkInterfaces(plan, index);
				const members = new Set(chunk.members);
				const request = {
					packageRoot: island.packageRoot ?? null,
					members: [...chunk.members],
					entrySource: dependencyRootImports(
						island.graph,
						path.dirname(chunk.members[0]!),
						chunk.imports,
					),
					requiredRoots: [...chunk.requiredRoots],
					external: [...external],
				};
				return {
					kind: CHUNK_KIND,
					graph: chunkGraph(request, external, options),
					exports: members,
					packageRoot: island.packageRoot,
					targets: island.targets.filter((target) => members.has(target)),
					islandTargets: island.targets,
					islandEntrySource: island.entrySource,
					chunk: request,
					plan,
				};
			});
		} catch (error) {
			if (!(error instanceof UnsupportedLinkedImagesError)) throw error;
			storeChunkPlan(environment, island, undefined);
			return [islandUnit(island)];
		}
	});
	options.phases.graphMs += Date.now() - graphStartedAt;
	const units = islandUnits.flat();
	const cached = new Map<DependencyUnit, LinkedImageArtifact>();
	const missing =
		options.worker === undefined
			? []
			: units.filter((unit) => {
					const image = findLinkedImage(
						environment,
						unit.kind,
						unit.graph,
						unit.exports,
						unit.packageRoot,
					);
					if (image === undefined) return true;
					cached.set(unit, image);
					return false;
				});
	const worker = missing.length + tasks.length > 1 ? options.worker : undefined;
	if (worker !== undefined) {
		// Workers still parse their own ASTs, but can reuse the coordinator's
		// dependency extraction and resolution after checking their inputs.
		options.session.publishModuleParses();
		const sourceBytes = (unit: DependencyUnit) =>
			[...unit.graph.modules.values()].reduce(
				(sum, record) =>
					record.external === undefined && record.host === undefined
						? sum + record.source.length
						: sum,
				0,
			);
		// Largest first, so a large image does not start after the pool has drained.
		const queued = missing
			.map((unit) => ({ unit, bytes: sourceBytes(unit) }))
			.sort((left, right) => right.bytes - left.bytes)
			.map(({ unit }) => unit);
		options.phases.workerMs += compileWithWorkers(
			environment.root,
			queued.map((unit) => ({
				schema: 7,
				target: options.target,
				targets: unit.islandTargets,
				entrySource: unit.islandEntrySource,
				requiredRoots: unit.islandTargets.filter((target) =>
					options.requiredRoots?.has(target),
				),
				externalSourceBuiltinProviders:
					options.externalSourceBuiltinProviders === undefined
						? undefined
						: [...options.externalSourceBuiltinProviders],
				config: options.config,
				execution: options.execution,
				platformSourceRoot: options.platformSourceRoot,
				stripperIdentity: options.stripperIdentity,
				...(options.cacheDirectory === undefined
					? {}
					: { cacheDirectory: options.cacheDirectory }),
				...(unit.chunk === undefined ? {} : { chunk: unit.chunk }),
			})),
			worker,
			tasks,
			jobs,
		);
	}
	const compiledByWorkers = new Set(worker === undefined ? [] : missing);
	const compile = (unit: DependencyUnit): DependencyFragmentArtifact => {
		// Workers can run long enough for a previously available artifact to be evicted.
		const artifact =
			(worker === undefined ? cached.get(unit) : undefined) ??
			compileLinkedImage(
				environment,
				unit.kind,
				unit.graph,
				unit.exports,
				unit.packageRoot,
			);
		return Object.assign(
			compiledByWorkers.has(unit) ? compiledByWorker(artifact) : artifact,
			{ targets: unit.targets },
		);
	};
	const packageRoots = [
		...new Set(islands.flatMap(({ packageRoot }) => packageRoot ?? [])),
	].sort();
	const artifacts = [
		...packageRoots.map((directory) => {
			const graphStartedAt = Date.now();
			const graph = packageRootGraph(directory, options);
			options.phases.graphMs += Date.now() - graphStartedAt;
			return Object.assign(
				compileLinkedImage(environment, PACKAGE_ROOT_KIND, graph, "all"),
				{ targets: [] },
			);
		}),
		...islandUnits.flatMap((unitsOfIsland, index) => {
			const artifacts = unitsOfIsland.map(compile);
			// Later chunks compiled against the plan, so a chunk publishing anything else
			// cannot link to them; the island is then compiled whole.
			const planned = unitsOfIsland.every(
				(unit, unitIndex) =>
					unit.plan === undefined ||
					chunkMatchesPlan(unit.plan, artifacts[unitIndex]!.interfaces),
			);
			if (planned) return artifacts;
			storeChunkPlan(environment, islands[index]!, undefined);
			return [compile(islandUnit(islands[index]!))];
		}),
	];
	if (setPath !== undefined) {
		const graphs = new Set([
			...islands.map(({ graph }) => graph),
			...units.map(({ graph }) => graph),
		]);
		if (publishDependencyImageSet(environment, setPath, options.graph, graphs, artifacts))
			options.session.refreshDependencyInputs();
	}
	return artifacts;
}
