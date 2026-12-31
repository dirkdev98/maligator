import { execFileSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import {
	artifactActionKey,
	artifactDigest,
	artifactOutput,
	artifactProducer,
	publishArtifactAction,
	readArtifactAction,
	readArtifactActionMetadata,
	withArtifactActionLock,
} from "./artifact-store.ts";
import {
	ccExtraFlags,
	runtimeOptimizationFlags,
	runtimeSectionFlags,
	runtimeStackFlags,
	sanitizerMode,
} from "./build-flags.ts";
import { hashDirectoryTrees, hashDirectoryTreesCached } from "./file-tree.ts";
import type { NativeBuildContext } from "./native-build-context.ts";
import { normalizeRuntimeBuildArgument } from "./native-cache-identity.ts";
import {
	nativeBuildJobs,
	runNativeCommand,
	runNativeCommands,
} from "./native-command.ts";
import {
	INSTRUMENTATION_ARGUMENTS,
	instrumentedFunctions,
	profileCompileArguments,
	resolveNativeProfile,
} from "./native-profile.ts";
import type { NativeProfile, ProfiledFunction } from "./native-profile.ts";
import {
	cargoBuildJobs,
	ensureRustArtifacts,
	readRustArtifactMetadata,
	startRustArtifacts,
} from "./rust-build.ts";
import type { RustArtifacts } from "./rust-build.ts";
import { clangMajorVersion, toolArguments } from "./toolchain.ts";

const RUNTIME_OBJECT_PRODUCER = artifactProducer("runtime-object", 4, "cc");
const RUNTIME_ARCHIVE_PRODUCER = artifactProducer("runtime-archive", 9, "ar");
const RUNTIME_ARCHIVES = {
	runtime: "libMalRuntime.a",
	host: "libMalHost.a",
	engine: "libLibMaligator.a",
} as const;
const ENGINE_BITCODE = "libLibMaligator.bc";

function runtimeSourceSnapshot(
	runtimeDirectory: string,
	cacheDirectory: string,
): { digest: string; version: string } {
	const root = path.resolve(runtimeDirectory);
	const llhttp = path.join(root, "vendor/llhttp");
	const sqlite = path.join(root, "vendor/sqlite");
	const manifestPath = path.join(
		cacheDirectory,
		"source-digests",
		`runtime-${artifactDigest(root).slice(0, 16)}.json`,
	);
	const { digest } = hashDirectoryTreesCached(
		{
			root,
			directories: [
				path.join(root, "src"),
				path.join(root, "rust/include"),
				...(existsSync(llhttp)
					? [path.join(llhttp, "include"), path.join(llhttp, "src")]
					: []),
				...(existsSync(sqlite) ? [sqlite] : []),
			],
			include: (entry) => /\.(?:c|h|inc)$/.test(entry.name),
		},
		manifestPath,
		"runtime-source-v2",
	);
	// File identities detect edits restored to their old text while projection was running.
	return { digest, version: artifactDigest(readFileSync(manifestPath)) };
}

/** Digest the runtime headers included in a pack's build identity. */
export function runtimeHeaderHash(
	runtimeDirectory: string,
	cacheDirectory?: string,
): string {
	const root = path.resolve(runtimeDirectory);
	const llhttp = path.join(root, "vendor/llhttp/include");
	const sqlite = path.join(root, "vendor/sqlite");
	const options = {
		root,
		directories: [
			path.join(root, "src"),
			path.join(root, "rust/include"),
			...(existsSync(llhttp) ? [llhttp] : []),
			...(existsSync(sqlite) ? [sqlite] : []),
		],
		include: (entry: { name: string }) => /\.(?:h|inc)$/.test(entry.name),
	};
	if (cacheDirectory === undefined) return hashDirectoryTrees(options);
	return hashDirectoryTreesCached(
		options,
		path.join(
			cacheDirectory,
			"source-digests",
			`runtime-headers-${artifactDigest(root).slice(0, 16)}.json`,
		),
		"runtime-headers-v2",
	).digest;
}

export function runtimeArtifactKey(inputs: {
	compileArguments: Array<string>;
	environmentFingerprint: string;
	sourceHash: string;
	toolchainFingerprint: string;
	target: string;
}): string {
	return artifactActionKey(RUNTIME_ARCHIVE_PRODUCER, {
		compileArguments: inputs.compileArguments,
		environmentFingerprint: inputs.environmentFingerprint,
		sourceHash: inputs.sourceHash,
		toolchainFingerprint: inputs.toolchainFingerprint,
		target: inputs.target,
	});
}

interface RuntimeArchives {
	runtime: string;
	host: string;
	engine: string;
	/**
	 * The engine as one LLVM module, which a pack compiles together with its entry
	 * points so that calls between them can be inlined. The engine archive then holds
	 * only the units that register themselves. Absent where the engine isn't merged.
	 */
	engineBitcode?: string;
	/** Static archive link order: runtime, host, engine. */
	linkArgs: Array<string>;
}

export interface NativeArtifacts {
	c: RuntimeArchives;
	rust: RustArtifacts;
	/** Complete final-link order, including Rust and its platform libraries. */
	linkArgs: Array<string>;
}

interface RuntimeLayout {
	flags: Array<string>;
	profile: NativeProfile;
	includeArguments: Array<string>;
	sqliteSourceArguments: Array<string>;
	cacheKey: string;
	sourceVersion: string;
	mergesEngine: boolean;
}

interface RuntimeSource {
	name: string;
	path: string;
	layer: "engine" | "host" | "runtime";
	layerDirectory: string;
	logicalPath: string;
	includeArguments?: Array<string>;
}

function runtimeLayout(context: NativeBuildContext): RuntimeLayout {
	const platform = context.toolchain.platform ?? process.platform;
	const flags = [
		...ccExtraFlags(context.environment, platform),
		...runtimeSectionFlags(platform, context.toolchain.probes.sectionGcLinkArgs),
		...runtimeStackFlags(platform, context.environment),
		...context.features.cDefines,
		`-ffile-prefix-map=${context.runtimeDirectory}=<runtime>`,
	];
	const sourceRoot = path.join(context.runtimeDirectory, "src");
	const llhttpRoot = path.join(context.runtimeDirectory, "vendor/llhttp");
	const sqliteRoot = path.join(context.runtimeDirectory, "vendor/sqlite");
	const sqliteIncludeArguments = existsSync(sqliteRoot) ? ["-I", sqliteRoot] : [];
	// The amalgamation reads its options from a runtime header rather than -D flags,
	// so the runtime units that include sqlite3.h see the same declarations.
	const sqliteSourceArguments = existsSync(sqliteRoot)
		? [
				...sqliteIncludeArguments,
				"-include",
				path.join(sourceRoot, "host", "sqlite_options.h"),
			]
		: [];
	const includeArguments = [
		"-I",
		sourceRoot,
		"-I",
		path.join(sourceRoot, "host"),
		"-I",
		path.join(sourceRoot, "runtime"),
		"-I",
		path.join(context.runtimeDirectory, "rust/include"),
		...(existsSync(llhttpRoot) ? ["-I", path.join(llhttpRoot, "include")] : []),
		...sqliteIncludeArguments,
	];
	const identityFlags = flags.map((flag) =>
		normalizeRuntimeBuildArgument(context.runtimeDirectory, flag),
	);
	const source = runtimeSourceSnapshot(context.runtimeDirectory, context.cacheDirectory);
	const profile = resolveNativeProfile(context);
	const compileArguments = [
		"-std=c2x",
		...identityFlags,
		...runtimeOptimizationFlags(context.environment),
		...profileCompileArguments(profile, true),
		...[...includeArguments, ...sqliteSourceArguments].map((argument) =>
			normalizeRuntimeBuildArgument(context.runtimeDirectory, argument),
		),
		"-c",
		"<source>",
		"-o",
		"<object>",
	];
	const cacheKey = runtimeArtifactKey({
		compileArguments,
		environmentFingerprint: context.environmentFingerprint,
		sourceHash: source.digest,
		toolchainFingerprint: context.toolchain.fingerprint,
		target: context.toolchain.target,
	});
	const compilesWithClang =
		context.runtimeObjectCompiler !== undefined ||
		clangMajorVersion(context.toolchain.tools.cc.version) !== undefined;
	return {
		flags,
		profile,
		includeArguments,
		sqliteSourceArguments,
		cacheKey,
		sourceVersion: source.version,
		// A sanitizer build or a training run gains nothing from it and builds slower.
		mergesEngine:
			compilesWithClang &&
			sanitizerMode(context.environment) === "none" &&
			profile.kind !== "generate",
	};
}

/** Debug line tables encode source positions that a `-P` expansion no longer carries. */
function compileArgumentsEmitDebugInfo(argumentsList: ReadonlyArray<string>): boolean {
	return argumentsList.some((argument) => /^-g/.test(argument) && argument !== "-g0");
}

function runtimeSources(
	context: NativeBuildContext,
	layout: RuntimeLayout,
): Array<RuntimeSource> {
	const sourceRoot = path.join(context.runtimeDirectory, "src");
	const sources: Array<RuntimeSource> = [];
	for (const layer of ["engine", "host", "runtime"] as const) {
		const layerDirectory = layer === "engine" ? sourceRoot : path.join(sourceRoot, layer);
		for (const name of readdirSync(layerDirectory)
			.filter((entry) => entry.endsWith(".c"))
			.sort()) {
			sources.push({
				name,
				path: path.join(layerDirectory, name),
				layer,
				layerDirectory,
				logicalPath: path.posix.join(
					"<runtime>",
					"src",
					layer === "engine" ? "" : layer,
					name,
				),
			});
		}
	}
	const llhttpSource = path.join(context.runtimeDirectory, "vendor/llhttp/src");
	if (existsSync(llhttpSource)) {
		for (const name of readdirSync(llhttpSource)
			.filter((entry) => entry.endsWith(".c"))
			.sort()) {
			sources.push({
				name: `llhttp-${name}`,
				path: path.join(llhttpSource, name),
				layer: "host",
				layerDirectory: path.join(sourceRoot, "host"),
				logicalPath: path.posix.join("<runtime>", "vendor", "llhttp", "src", name),
			});
		}
	}
	const sqliteSource = path.join(context.runtimeDirectory, "vendor/sqlite/sqlite3.c");
	if (existsSync(sqliteSource)) {
		sources.push({
			name: "sqlite3.c",
			path: sqliteSource,
			layer: "host",
			layerDirectory: path.join(sourceRoot, "host"),
			includeArguments: layout.sqliteSourceArguments,
			logicalPath: path.posix.join("<runtime>", "vendor", "sqlite", "sqlite3.c"),
		});
	}
	return sources;
}

function objectActionKey(
	context: NativeBuildContext,
	layout: RuntimeLayout,
	{ source, digest, bitcode }: ProjectedRuntimeSource,
): string {
	return artifactActionKey(RUNTIME_OBJECT_PRODUCER, {
		source: source.logicalPath,
		preprocessedDigest: digest,
		bitcode,
		arguments: runtimeObjectCodegenArguments(context, layout),
		environment: context.environmentFingerprint,
		cc: context.toolchain.ccFingerprint,
		target: context.toolchain.target,
	});
}

interface RuntimeObject {
	source: RuntimeSource;
	path: string;
	bitcode: boolean;
	action: string;
}

interface ProjectedRuntimeSource {
	source: RuntimeSource;
	digest: string;
	path: string;
	/** Compiles to a part of the merged engine instead of to an archive member. */
	bitcode: boolean;
}

/**
 * A unit with a constructor registers a component when a program links it, and a
 * program links it for the symbols it uses. In the merged engine, which every program
 * links, it would register always and keep everything it refers to.
 */
function registersItself(projected: string): boolean {
	return projected.includes("__attribute__((constructor))");
}

function sourceIncludeArguments(
	layout: RuntimeLayout,
	source: RuntimeSource,
): Array<string> {
	return (
		source.includeArguments ?? [...layout.includeArguments, "-I", source.layerDirectory]
	);
}

function runtimeCompileFlags(
	context: NativeBuildContext,
	layout: RuntimeLayout,
): Array<string> {
	return [...layout.flags, ...runtimeOptimizationFlags(context.environment)];
}

function runtimeObjectCodegenArguments(
	context: NativeBuildContext,
	layout: RuntimeLayout,
): Array<string> {
	return [
		"-std=c2x",
		...runtimeCompileFlags(context, layout)
			// Feature and GC macros and header search paths have already been projected
			// into the preprocessed source digest. Keep every code-generation-affecting
			// flag so optimization, sanitizer, target, and debug variants can never
			// share incompatible objects.
			.filter((argument) => !argument.startsWith("-DMAL_"))
			.map((argument) =>
				normalizeRuntimeBuildArgument(context.runtimeDirectory, argument),
			),
		...profileCompileArguments(layout.profile, true),
	];
}

function projectRuntimeSources(
	context: NativeBuildContext,
	layout: RuntimeLayout,
	sources: Array<RuntimeSource>,
	directory: string,
	jobs: number | undefined,
): Array<ProjectedRuntimeSource> {
	const startedAt = performance.now();
	const preprocessedDirectory = path.join(directory, "preprocessed");
	mkdirSync(preprocessedDirectory, { recursive: true });
	// Clang names a static function's profile record after the file it compiles, so the
	// projection is named after the logical path every installation shares.
	const outputs = sources.map((source) => ({
		source,
		path: path.join(
			preprocessedDirectory,
			`${artifactDigest(source.logicalPath).slice(0, 12)}.i`,
		),
	}));
	runNativeCommands(
		context,
		outputs.map(({ source, path: output }) => ({
			tool: context.toolchain.tools.cc.path,
			args: toolArguments(context.toolchain.tools.cc, [
				"-std=c2x",
				...runtimeCompileFlags(context, layout),
				...sourceIncludeArguments(layout, source),
				"-E",
				...(compileArgumentsEmitDebugInfo(layout.flags) ? [] : ["-P"]),
				source.path,
				"-o",
				output,
			]),
		})),
		{ jobs },
	);
	const projected = outputs.map(({ source, path: output }) => {
		const contents = readFileSync(output);
		return {
			source,
			path: output,
			digest: artifactDigest(new Uint8Array(contents)),
			bitcode:
				layout.mergesEngine &&
				source.layer === "engine" &&
				!registersItself(contents.toString("latin1")),
		};
	});
	context.onBuildPhase?.({
		phase: "runtime C projection",
		durationMs: performance.now() - startedAt,
		units: sources.length,
	});
	return projected;
}

function ensureRuntimeObjects(
	context: NativeBuildContext,
	layout: RuntimeLayout,
	sources: Array<RuntimeSource>,
	directory: string,
	jobs?: number,
): Array<RuntimeObject> {
	mkdirSync(directory, { recursive: true });
	const compiler = context.runtimeObjectCompiler ?? context.toolchain.tools.cc;
	const clangVersion = clangMajorVersion(compiler.version);
	const projected = projectRuntimeSources(context, layout, sources, directory, jobs);
	if (
		runtimeSourceSnapshot(context.runtimeDirectory, context.cacheDirectory).version !==
		layout.sourceVersion
	)
		throw new Error(
			"Runtime sources changed during preprocessing; no objects were published",
		);
	const results = new Map<string, RuntimeObject>();
	const pending = projected.flatMap((unit) => {
		const { source, bitcode, path: projectedPath } = unit;
		const action = objectActionKey(context, layout, unit);
		const cached = readArtifactAction(
			context.cacheDirectory,
			"runtime-object",
			RUNTIME_OBJECT_PRODUCER,
			action,
		);
		if (cached !== undefined) {
			const output = artifactOutput(cached, "object.o");
			results.set(source.path, { source, path: output.path, bitcode, action });
			return [];
		}
		const output = path.join(directory, `${artifactDigest(source.path).slice(0, 12)}.o`);
		return [{ source, bitcode, action, output, projectedPath }];
	});
	const hits = sources.length - pending.length;
	if (hits > 0) {
		context.onBuildPhase?.({
			phase: "runtime C object reuse",
			durationMs: 0,
			units: hits,
		});
	}
	const compileStartedAt = performance.now();
	runNativeCommands(
		context,
		[...pending]
			.sort(
				(left, right) =>
					statSync(right.source.path).size - statSync(left.source.path).size,
			)
			.map(({ bitcode, output, projectedPath }) => ({
				tool: compiler.path,
				args: toolArguments(compiler, [
					"-std=c2x",
					...runtimeCompileFlags(context, layout),
					...profileCompileArguments(layout.profile),
					// Expansion loses macro provenance, so Clang warns on intentional macro parentheses.
					...(clangVersion === undefined ? [] : ["-Wno-parentheses-equality"]),
					...(bitcode ? ["-flto=full"] : []),
					"-c",
					// The .i suffix selects preprocessed C across drivers; compile the keyed snapshot.
					bitcode ? path.basename(projectedPath) : projectedPath,
					"-o",
					output,
				]),
				// Bitcode records the path it was compiled from, which would put the name of
				// this build's temporary directory into the pack's identity.
				...(bitcode ? { cwd: path.dirname(projectedPath) } : {}),
			})),
		{ jobs },
	);
	if (pending.length > 0) {
		context.onBuildPhase?.({
			phase: "runtime C object compile",
			durationMs: performance.now() - compileStartedAt,
			units: pending.length,
		});
	}
	for (const { source, bitcode, action, output } of pending) {
		const published = publishArtifactAction(
			context.cacheDirectory,
			"runtime-object",
			RUNTIME_OBJECT_PRODUCER,
			action,
			[{ name: "object.o", file: output }],
		);
		const artifact = artifactOutput(published, "object.o");
		results.set(source.path, {
			source,
			path: artifact.path,
			bitcode,
			action,
		});
	}
	return sources.map((source) => results.get(source.path)!);
}

/**
 * The functions of every runtime C unit as this context compiles them, whether a
 * program links them or not, with the identities Clang's profiles give them.
 */
export function runtimeProfiledFunctions(
	context: NativeBuildContext,
): Array<ProfiledFunction> {
	const layout = runtimeLayout(context);
	const compiler = context.runtimeObjectCompiler ?? context.toolchain.tools.cc;
	const workRoot = path.join(context.cacheDirectory, "work", "runtime");
	mkdirSync(workRoot, { recursive: true });
	const directory = mkdtempSync(path.join(workRoot, "functions-"));
	try {
		const units = projectRuntimeSources(
			context,
			layout,
			runtimeSources(context, layout),
			directory,
			undefined,
		).map(({ path: projected }) => ({ projected, output: `${projected}.ll` }));
		runNativeCommands(
			context,
			units.map(({ projected, output }) => ({
				tool: compiler.path,
				args: toolArguments(compiler, [
					"-std=c2x",
					...runtimeCompileFlags(context, layout),
					...INSTRUMENTATION_ARGUMENTS,
					"-w",
					projected,
					"-o",
					output,
				]),
			})),
		);
		return units.flatMap(({ output }) =>
			instrumentedFunctions(readFileSync(output, "utf8")),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function archivesFromAction(
	action: NonNullable<ReturnType<typeof readArtifactAction>>,
): RuntimeArchives {
	const runtime = artifactOutput(action, RUNTIME_ARCHIVES.runtime).path;
	const host = artifactOutput(action, RUNTIME_ARCHIVES.host).path;
	const engine = artifactOutput(action, RUNTIME_ARCHIVES.engine).path;
	const engineBitcode = action.outputs.find(({ name }) => name === ENGINE_BITCODE)?.path;
	return { runtime, host, engine, engineBitcode, linkArgs: [runtime, host, engine] };
}

/** Links bitcode units into one module without optimizing them, which its user does. */
function mergeBitcode(
	context: NativeBuildContext,
	units: ReadonlyArray<string>,
	output: string,
): void {
	const compiler = context.runtimeObjectCompiler ?? context.toolchain.tools.cc;
	const [first, ...others] = units;
	runNativeCommand(
		context,
		compiler.path,
		toolArguments(compiler, [
			"-Wno-override-module",
			"-emit-llvm",
			"-Xclang",
			"-disable-llvm-passes",
			"-c",
			"-x",
			"ir",
			first!,
			...others.flatMap((unit) => ["-Xclang", "-mlink-bitcode-file", "-Xclang", unit]),
			"-o",
			output,
		]),
	);
}

function buildRuntimeArchives(
	context: NativeBuildContext,
	layout: RuntimeLayout,
	jobs: number | undefined,
): RuntimeArchives {
	const workRoot = path.join(context.cacheDirectory, "work", "runtime");
	mkdirSync(workRoot, { recursive: true });
	const temporaryDirectory = mkdtempSync(path.join(workRoot, "build-"));
	try {
		const objects = ensureRuntimeObjects(
			context,
			layout,
			runtimeSources(context, layout),
			path.join(temporaryDirectory, "compiled"),
			jobs,
		);
		const publications: Array<{ name: string; file: string }> = [];
		for (const layer of ["engine", "host", "runtime"] as const) {
			const layerStartedAt = performance.now();
			const layerObjects = objects.filter(
				(object) => object.source.layer === layer && !object.bitcode,
			);
			const objectDirectory = path.join(temporaryDirectory, "objects", layer);
			mkdirSync(objectDirectory, { recursive: true });
			const materialized = layerObjects.map((object, index) => {
				const destination = path.join(
					objectDirectory,
					`${String(index).padStart(4, "0")}-${object.source.name.slice(0, -2)}.o`,
				);
				copyFileSync(object.path, destination);
				// Member headers record the file mode, which the artifact store does not fix.
				chmodSync(destination, 0o644);
				return destination;
			});
			const archiveName = RUNTIME_ARCHIVES[layer];
			const archive = path.join(temporaryDirectory, archiveName);
			// Apple's ar otherwise records each member's date, user and group, so every
			// cold build would publish different archive bytes and a different pack identity.
			// LLVM's ar writes zeros by default.
			runNativeCommand(
				context,
				context.toolchain.tools.ar.path,
				toolArguments(context.toolchain.tools.ar, ["rcs", archive, ...materialized]),
				{ env: { ...context.environment, ZERO_AR_DATE: "1" } },
			);
			publications.push({ name: archiveName, file: archive });
			context.onBuildPhase?.({
				phase: `runtime C · ${layer}`,
				durationMs: performance.now() - layerStartedAt,
				units: layerObjects.length,
				path: archive,
			});
		}
		const bitcode = objects.filter((object) => object.bitcode);
		if (bitcode.length > 0) {
			const mergeStartedAt = performance.now();
			const file = path.join(temporaryDirectory, ENGINE_BITCODE);
			mergeBitcode(
				context,
				bitcode.map((object) => object.path),
				file,
			);
			publications.push({ name: ENGINE_BITCODE, file });
			context.onBuildPhase?.({
				phase: "runtime C · engine bitcode",
				durationMs: performance.now() - mergeStartedAt,
				units: bitcode.length,
				path: file,
			});
		}
		const published = publishArtifactAction(
			context.cacheDirectory,
			"runtime-archive",
			RUNTIME_ARCHIVE_PRODUCER,
			layout.cacheKey,
			publications,
			objects.map((object) => object.action),
		);
		return archivesFromAction(published);
	} finally {
		rmSync(temporaryDirectory, { recursive: true, force: true });
	}
}

interface OverlappedBuild {
	/** Cargo's jobs while the C compile runs, its own process included. */
	readonly rust: number;
	readonly c: number;
	/** Entries that make Cargo, and the rustc and build scripts it starts, draw jobs from the budget. */
	readonly cargoEnvironment: Readonly<Record<string, string>>;
	/** Hands the C compile's jobs to Cargo once the compile has ended. */
	finishC(): void;
	close(): void;
}

/**
 * A jobserver: the pipe of job tokens Make, Cargo, rustc and the `cc` crate share.
 * Each client process holds one job without a token and takes a token from the pipe
 * for every further job it runs. A named pipe is the form a process can create
 * without inheriting descriptors, and Cargo reads it from `CARGO_MAKEFLAGS`.
 */
function startJobServer(tokens: number): {
	readonly environment: Record<string, string>;
	readonly add: (tokens: number) => void;
	readonly close: () => void;
} {
	const directory = mkdtempSync(path.join(os.tmpdir(), "maligator-jobs-"));
	let descriptor: number | undefined;
	const close = () => {
		if (descriptor !== undefined) closeSync(descriptor);
		descriptor = undefined;
		rmSync(directory, { recursive: true, force: true });
	};
	try {
		const fifo = path.join(directory, "jobs");
		execFileSync("mkfifo", ["-m", "600", fifo]);
		// Opening both ends keeps the queued tokens while no client has the pipe open.
		descriptor = openSync(fifo, "r+");
		const add = (count: number) => {
			if (count > 0 && descriptor !== undefined)
				writeSync(descriptor, Buffer.alloc(count, "+"));
		};
		add(tokens);
		return {
			environment: { CARGO_MAKEFLAGS: `-j${tokens + 1} --jobserver-auth=fifo:${fifo}` },
			add,
			close,
		};
	} catch (error) {
		close();
		throw error;
	}
}

/**
 * The build jobs of a Cargo build and of the runtime C compile running beside it,
 * which together stay within `MAL_BUILD_JOBS`.
 * A cold Cargo build is the longer of the two, and its final crate's code generation
 * can use every job once the C compile, bounded by its largest unit, has ended.
 * Cargo's job count is fixed when it starts and it ignores `CARGO_BUILD_JOBS` once it
 * has a jobserver, so the pipe holds Cargo's jobs beyond its own process, and the C
 * compile's share joins it when the compile ends. The C batch's lanes are fixed too,
 * so a Cargo build that ends first leaves its jobs idle.
 */
function overlappedBuild(environment: NodeJS.ProcessEnv): OverlappedBuild | undefined {
	const jobs = nativeBuildJobs(environment);
	if (jobs < 2) return undefined;
	const cargoJobs = Math.min(jobs, cargoBuildJobs(environment));
	// Cargo's dependency chain is the critical path. At eight jobs, three of them
	// still end the C compile about ten seconds before Cargo, while two would make
	// it the longer branch.
	const c = Math.max(1, Math.floor((jobs * 3) / 8));
	const rust = Math.min(cargoJobs, jobs - c);
	const server = startJobServer(rust - 1);
	let returned = false;
	return {
		rust,
		c,
		cargoEnvironment: server.environment,
		finishC() {
			if (!returned) server.add(cargoJobs - rust);
			returned = true;
		},
		close: server.close,
	};
}

/** Builds the runtime archives once; a concurrent build of the same key reuses them. */
function publishRuntimeArchives(
	context: NativeBuildContext,
	layout: RuntimeLayout,
	jobs: number | undefined,
): RuntimeArchives {
	return withArtifactActionLock(
		context.cacheDirectory,
		"runtime-archive",
		RUNTIME_ARCHIVE_PRODUCER,
		layout.cacheKey,
		() => {
			const raced = readArtifactAction(
				context.cacheDirectory,
				"runtime-archive",
				RUNTIME_ARCHIVE_PRODUCER,
				layout.cacheKey,
			);
			if (raced !== undefined) return archivesFromAction(raced);
			const buildStartedAt = performance.now();
			const built = buildRuntimeArchives(context, layout, jobs);
			context.onBuildPhase?.({
				phase: "runtime local build",
				durationMs: performance.now() - buildStartedAt,
				cache: "miss",
				path: built.runtime,
			});
			return built;
		},
	);
}

/** Looks up the expected archive digests for a pack without opening the archives. */
export function readNativeArtifactMetadata(
	context: NativeBuildContext,
): NativeArtifacts | undefined {
	const layout = runtimeLayout(context);
	const action = readArtifactActionMetadata(
		context.cacheDirectory,
		"runtime-archive",
		RUNTIME_ARCHIVE_PRODUCER,
		layout.cacheKey,
	);
	if (action === undefined) return undefined;
	const c = archivesFromAction(action);
	const rust = readRustArtifactMetadata(context);
	return rust === undefined
		? undefined
		: { c, rust, linkArgs: [...c.linkArgs, ...rust.linkArgs] };
}

/**
 * Ensure the C and Rust runtime artifacts selected by one resolved context. A cold
 * runtime starts Cargo in the background first, so that it runs beside the runtime
 * C compile within one job budget.
 */
export function ensureNativeArtifacts(context: NativeBuildContext): NativeArtifacts {
	const startedAt = performance.now();
	const layout = runtimeLayout(context);
	const cached = readArtifactAction(
		context.cacheDirectory,
		"runtime-archive",
		RUNTIME_ARCHIVE_PRODUCER,
		layout.cacheKey,
	);
	const cacheHit = cached !== undefined;
	const split = cacheHit ? undefined : overlappedBuild(context.environment);
	try {
		const rustBuild =
			split === undefined
				? undefined
				: startRustArtifacts(
						{
							...context,
							environment: { ...context.environment, ...split.cargoEnvironment },
						},
						split.rust,
					);
		let c: RuntimeArchives;
		try {
			try {
				c =
					cached === undefined
						? publishRuntimeArchives(
								context,
								layout,
								rustBuild?.running() === true ? split?.c : undefined,
							)
						: archivesFromAction(cached);
			} finally {
				split?.finishC();
			}
			context.onBuildPhase?.({
				phase: "runtime",
				durationMs: performance.now() - startedAt,
				cache: cacheHit ? "hit" : "miss",
				path: c.runtime,
			});
		} catch (error) {
			try {
				rustBuild?.finish();
			} catch {
				// Cargo holds the Rust locks until it ends, so the failed build waits for it.
				// A Cargo failure repeats on the next build; this error stopped this one.
			}
			throw error;
		}
		const rust = rustBuild?.finish() ?? ensureRustArtifacts(context);
		return {
			c,
			rust,
			linkArgs: [...c.linkArgs, ...rust.linkArgs],
		};
	} finally {
		split?.close();
	}
}
