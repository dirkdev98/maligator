import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { appleDeveloperDirectory } from "./apple-sdk.ts";
import {
	artifactActionKey,
	artifactOutput,
	artifactProducer,
	publishArtifactAction,
	readArtifactAction,
	readArtifactActionMetadata,
	tryArtifactActionLock,
	withArtifactActionLock,
} from "./artifact-store.ts";
import { platformLinkArgs, unwindTableCcFlags } from "./build-flags.ts";
import { cargoCacheDirectory } from "./cache-root.ts";
import { hashDirectoryTreesCached } from "./file-tree.ts";
import type { NativeBuildContext } from "./native-build-context.ts";
import { runNativeCommand, startNativeCommand } from "./native-command.ts";
import { formatToolCommand, toolArguments, zigLibraryDirectory } from "./toolchain.ts";
import type { ToolExecutable } from "./toolchain.ts";
import { buildWorkerCount } from "./worker-budget.ts";

/** Digest every Rust source and Cargo input, and the vendored C++ its build scripts compile. */
function rustSourceDigest(rustDirectory: string, cacheDirectory: string): string {
	const rustRoot = path.resolve(rustDirectory);
	const simdutf = path.resolve(rustRoot, "../vendor/simdutf");
	const rootKey = hash("sha256", rustRoot, "hex").slice(0, 16);
	return hashDirectoryTreesCached(
		{
			root: rustRoot,
			directories: existsSync(simdutf) ? [rustRoot, simdutf] : [rustRoot],
			include: (entry) => /\.(?:rs|toml|lock|cpp|h)$/.test(entry.name),
			descend: (entry) =>
				entry.relativeSegments.length !== 1 ||
				(entry.dirent.name !== ".cache" && entry.dirent.name !== "target"),
		},
		path.join(cacheDirectory, "source-digests", `rust-${rootKey}.json`),
		"rust-source-v1",
	).digest;
}

interface RustArtifactKeyInputs {
	cargoArguments: Array<string>;
	environmentFingerprint: string;
	nativeToolEnvironment: Array<[string, string]>;
	sourceDigest: string;
	toolchainFingerprint: string;
	rustTarget: string;
}

function rustArtifactKey(inputs: RustArtifactKeyInputs): string {
	return artifactActionKey(RUST_PRODUCER, inputs);
}

const RUST_PRODUCER = artifactProducer("rust-library", 8, "cargo-build");
const RUST_TARGET_PRODUCER = artifactProducer("rust-target", 1, "cargo-build");

const RUST_LIBRARY_OUTPUT = "libmal_rust.a";
const NATIVE_OUTPUT_PREFIX = "native.";
const ADA_NO_EXCEPTIONS_OUTPUT = `${NATIVE_OUTPUT_PREFIX}ada-url.libcxx-noexceptions.a`;

/**
 * Packages whose build-script libraries leave the Rust archive and link beside it.
 * Bundled, a reference from unused Rust code still loads an archive member, and
 * section GC cannot shed these members afterwards: a C++ static initializer keeps what
 * it runs alive, and ring's assembly objects have no subsections.
 */
const SEPARATE_NATIVE_PACKAGES: ReadonlySet<string> = new Set(["ada-url", "ring"]);

function adaNoExceptionsArchive(
	context: NativeBuildContext,
	directory: string,
	env: NodeJS.ProcessEnv,
): string | undefined {
	const {
		tools: { zig, cxx, ar },
		cross,
		platform,
	} = context.toolchain;
	const unwind = unwindTableCcFlags(platform ?? process.platform, env);
	if (!cross || zig === undefined || cxx === undefined || unwind.length === 0)
		return undefined;
	mkdirSync(directory, { recursive: true });
	const lib = zigLibraryDirectory(zig, env, directory);
	// Match Ada's exception mode in the library code reached through extern
	// templates, replaceable allocation operators and thread-safe statics.
	const sources = [
		"libcxx/src/string.cpp",
		"libcxx/src/new_helpers.cpp",
		"libcxxabi/src/abort_message.cpp",
		"libcxxabi/src/cxa_default_handlers.cpp",
		"libcxxabi/src/cxa_guard.cpp",
		"libcxxabi/src/cxa_handlers.cpp",
		"libcxxabi/src/cxa_virtual.cpp",
		"libcxxabi/src/private_typeinfo.cpp",
		"libcxxabi/src/stdlib_exception.cpp",
		"libcxxabi/src/stdlib_typeinfo.cpp",
	].map((file) => path.join(lib, file));
	if (sources.some((file) => !existsSync(file))) return undefined;
	sources.push(path.join(context.runtimeDirectory, "rust/cxx/ada_allocation.cpp"));
	const objects = sources.map((file) => {
		const object = path.join(directory, `${path.basename(file, ".cpp")}.o`);
		runNativeCommand(
			context,
			cxx.path,
			toolArguments(cxx, [
				"-std=c++20",
				"-O3",
				"-g0",
				"-DNDEBUG",
				"-ffunction-sections",
				"-fdata-sections",
				"-fno-exceptions",
				"-fno-sanitize=undefined",
				...unwind,
				"-D_LIBCPP_BUILDING_LIBRARY",
				"-D_LIBCXXABI_BUILDING_LIBRARY",
				"-D_LIBCXXABI_NO_EXCEPTIONS",
				"-I",
				path.join(lib, "libcxxabi/include"),
				"-I",
				path.join(lib, "libcxx/src"),
				"-c",
				file,
				"-o",
				object,
			]),
			{ cwd: directory, env },
		);
		return object;
	});
	const archive = path.join(directory, "libcxx-noexceptions.a");
	runNativeCommand(context, ar.path, toolArguments(ar, ["rcs", archive, ...objects]), {
		cwd: directory,
		env,
	});
	return archive;
}

/** The Cargo inputs of the Rust archive and the content-addressed paths of its build. */
interface RustBuildPlan {
	cacheKey: string;
	targetKey: string;
	targetDirectory: string;
	library: string;
	cargoArguments: Array<string>;
	nativeToolEnvironment: Readonly<Record<string, string>>;
}

/** A build-script static library published beside the Rust archive. */
interface RustNativeComponent {
	name: string;
	packageName: string;
	library: string;
}

export interface RustArtifacts extends Partial<RustBuildPlan> {
	cacheKey: string;
	library: string;
	nativeComponents: ReadonlyArray<RustNativeComponent>;
	/** The Rust archive, its native components and their link flags. */
	linkArgs: Array<string>;
}

type RustLibraryAction = ReturnType<typeof publishArtifactAction>;

/**
 * The directories whose absolute paths would otherwise reach the archive: rustc
 * writes panic locations and debug info against them, and the build scripts' C
 * objects record `__FILE__` strings and their compilation directory. Mapping them
 * keeps the archive bytes, and the runtime pack identity built from them,
 * independent of the checkout, the Cargo home and the toolchain install.
 */
function sourcePathMaps(context: NativeBuildContext): Array<readonly [string, string]> {
	const maps: Array<readonly [string, string]> = [
		[context.runtimeDirectory, "<runtime>"],
		[cargoCacheDirectory(context.environment), "<cargo>"],
	];
	const { cc, rustc } = context.toolchain.tools;
	// Zig compiles with the C and C++ headers that lie beside it, Apple's compiler with those
	// of its SDK, and the debug info that some crates ask for names both.
	if (context.toolchain.cross === true)
		maps.push([path.dirname(realpathSync(cc.path)), "<zig>"]);
	else if ((context.toolchain.platform ?? process.platform) === "darwin") {
		const developer = appleDeveloperDirectory(context.environment);
		if (developer !== undefined) maps.push([developer, "<apple>"]);
	}
	// With rust-src installed, rustc reports std's sources under the sysroot instead
	// of the remapped paths std was compiled with.
	if (rustc !== undefined)
		maps.push([path.dirname(path.dirname(realpathSync(rustc.path))), "<rust>"]);
	return maps;
}

function cargoNativeToolEnvironment(
	context: NativeBuildContext,
	unwindFlags: ReadonlyArray<string>,
	pathMaps: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
	const environment: Record<string, string> = {
		CC: formatToolCommand(context.toolchain.tools.cc),
		AR: context.toolchain.tools.ar.path,
	};
	// cc-rs misparses "zig ar" once Zig is registered as the compiler wrapper below.
	const arArguments = context.toolchain.tools.ar.args ?? [];
	if (arArguments.length > 0) {
		environment.ARFLAGS = [...arArguments, context.environment.ARFLAGS]
			.filter((value) => value !== undefined && value !== "")
			.join(" ");
	}
	if (context.toolchain.tools.cxx !== undefined) {
		environment.CXX = formatToolCommand(context.toolchain.tools.cxx);
	}
	const cross = context.toolchain.cross === true;
	if (cross) {
		// The Zig command supplies its target in Zig syntax. Disabling cc-rs's
		// defaults avoids a second target flag, but also removes its release flags.
		environment.CC_KNOWN_WRAPPER_CUSTOM = path.basename(context.toolchain.tools.cc.path);
		environment.CRATE_CC_NO_DEFAULTS = "1";
	}
	const releaseFlags = cross
		? [
				`-O${context.environment.CARGO_PROFILE_RELEASE_OPT_LEVEL ?? "3"}`,
				"-DNDEBUG",
				"-ffunction-sections",
				"-fdata-sections",
			]
		: [];
	// cc-rs splits these variables on whitespace, so a directory containing a space
	// stays unmapped rather than breaking every C compile.
	const prefixMaps = pathMaps
		.filter(([from]) => !/\s/.test(from))
		.map(([from, to]) => `-ffile-prefix-map=${from}=${to}`);
	const flags = [...prefixMaps, ...releaseFlags, ...unwindFlags];
	// Zig otherwise emits calls into UBSan from ordinary C and C++ builds.
	const zigFlags = cross ? ["-fno-sanitize=undefined"] : [];
	environment.CFLAGS = [...flags, context.environment.CFLAGS, ...zigFlags]
		.filter((value) => value !== undefined && value !== "")
		.join(" ");
	// The bundled Ada parser reports errors through its C API. The URLPattern
	// provider uses the same exception-free ECMAScript engine as RegExp.
	environment.CXXFLAGS = [
		...flags,
		"-fno-exceptions",
		context.environment.CXXFLAGS,
		...zigFlags,
	]
		.filter((value) => value !== undefined && value !== "")
		.join(" ");
	return environment;
}

/** Resolve the Cargo build of the Rust archive, which carries every feature. */
export function resolveRustArtifacts(context: NativeBuildContext): RustBuildPlan {
	const rustDirectory = path.join(context.runtimeDirectory, "rust");
	const cargoArguments = ["build", "--release", "--all-features"];
	if (context.toolchain.cross === true) {
		cargoArguments.push("--target", context.toolchain.rustTarget);
	}
	const unwindFlags = unwindTableCcFlags(
		context.toolchain.platform ?? process.platform,
		context.environment,
	);
	const pathMaps = sourcePathMaps(context);
	const nativeToolEnvironment = cargoNativeToolEnvironment(
		context,
		unwindFlags,
		pathMaps,
	);
	const rustFlags = [
		...(unwindFlags.length > 0 ? ["-Cforce-unwind-tables=no"] : []),
		...pathMaps.map(([from, to]) => `--remap-path-prefix=${from}=${to}`),
	];
	const { CARGO_ENCODED_RUSTFLAGS, RUSTFLAGS } = context.environment;
	const configured = CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? RUSTFLAGS?.split(/\s+/);
	if (configured !== undefined) {
		// Cargo splits RUSTFLAGS on whitespace, which would break a mapped directory
		// containing a space. The encoded form takes precedence over it.
		nativeToolEnvironment.CARGO_ENCODED_RUSTFLAGS = [
			...configured.filter((flag) => flag !== ""),
			...rustFlags,
		].join("\x1f");
	} else {
		cargoArguments.push(
			"--config",
			`target.${context.toolchain.rustTarget}.rustflags=${JSON.stringify(rustFlags)}`,
		);
	}
	// The maps take the mapped directories out of the archive bytes, so the key leaves
	// them out too, and checkouts with the same sources keep sharing one build.
	const withoutMappedDirectories = (value: string) =>
		pathMaps.reduce((text, [from, to]) => text.replaceAll(`${from}=${to}`, to), value);
	const inputs: RustArtifactKeyInputs = {
		cargoArguments: cargoArguments.map(withoutMappedDirectories),
		environmentFingerprint: context.environmentFingerprint,
		nativeToolEnvironment: Object.entries(nativeToolEnvironment)
			.map(([name, value]): [string, string] => [name, withoutMappedDirectories(value)])
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		sourceDigest: rustSourceDigest(rustDirectory, context.cacheDirectory),
		toolchainFingerprint: context.toolchain.fingerprint,
		rustTarget: context.toolchain.rustTarget,
	};
	const targetKey = artifactActionKey(RUST_TARGET_PRODUCER, inputs);
	const targetDirectory = path.join(
		context.cacheDirectory,
		"work",
		"rust",
		targetKey,
		"target",
	);
	return {
		cacheKey: rustArtifactKey(inputs),
		targetKey,
		targetDirectory,
		library: path.join(
			targetDirectory,
			...(context.toolchain.cross === true ? [context.toolchain.rustTarget] : []),
			"release",
			RUST_LIBRARY_OUTPUT,
		),
		cargoArguments,
		nativeToolEnvironment,
	};
}

function resolvedRustArtifacts(
	context: NativeBuildContext,
	action: RustLibraryAction,
	plan: RustBuildPlan,
): RustArtifacts {
	const library = artifactOutput(action, RUST_LIBRARY_OUTPUT).path;
	const nativeComponents = action.outputs.flatMap((output) =>
		output.name.startsWith(NATIVE_OUTPUT_PREFIX)
			? [
					{
						name: output.name,
						packageName: output.name.slice(NATIVE_OUTPUT_PREFIX.length).split(".")[0]!,
						library: output.path,
					},
				]
			: [],
	);
	const { sectionGcLinkArgs, cxxLinkArgs } = context.toolchain.probes;
	const platform = context.toolchain.platform ?? process.platform;
	const isAdaNoExceptions = ({ name }: RustNativeComponent) =>
		name === ADA_NO_EXCEPTIONS_OUTPUT;
	const adaNoExceptions = nativeComponents.filter(isAdaNoExceptions);
	const componentLibraries = nativeComponents.filter((item) => !isAdaNoExceptions(item));
	// URLPattern in Ada calls back into the Rust RegExp provider, so ELF archive
	// resolution must revisit Rust after extracting the native component. ld64
	// searches archives repeatedly.
	const groupComponents = platform === "linux";
	return {
		...plan,
		cacheKey: action.action,
		library,
		nativeComponents,
		linkArgs: [
			...(groupComponents ? ["-Wl,--start-group"] : []),
			library,
			...(unwindTableCcFlags(platform, context.environment).length > 0
				? adaNoExceptions.map((item) => item.library)
				: []),
			...componentLibraries.map((item) => item.library),
			...(groupComponents ? ["-Wl,--end-group"] : []),
			...cxxLinkArgs,
			...sectionGcLinkArgs,
			...platformLinkArgs(platform, context.toolchain.cross === true),
		],
	};
}

/** Names the runtime library and its components for a pack identity check. */
export function readRustArtifactMetadata(
	context: NativeBuildContext,
): RustArtifacts | undefined {
	const plan = resolveRustArtifacts(context);
	const action = readArtifactActionMetadata(
		context.cacheDirectory,
		"rust-library",
		RUST_PRODUCER,
		plan.cacheKey,
	);
	return action === undefined ? undefined : resolvedRustArtifacts(context, action, plan);
}

function cachedRustArtifacts(
	context: NativeBuildContext,
	action: RustLibraryAction,
	startedAt: number,
	plan: RustBuildPlan,
): RustArtifacts {
	const artifacts = resolvedRustArtifacts(context, action, plan);
	context.onBuildPhase?.({
		phase: "rust",
		durationMs: performance.now() - startedAt,
		cache: "hit",
		path: artifacts.library,
	});
	return artifacts;
}

interface NativeComponentLibrary {
	packageName: string;
	archive: string;
}

/** The package name in either Cargo package-id format ("name 1.0 (source)" or "source#name@1.0"). */
function cargoPackageName(packageId: string): string | undefined {
	return (
		/#([^@#]+)@/.exec(packageId)?.[1] ??
		/^path\+file:.*\/([^/#]+)#\d/.exec(packageId)?.[1] ??
		/^(\S+) \S+ \(/.exec(packageId)?.[1]
	);
}

/**
 * Locate the static libraries that the listed packages' build scripts link.
 * Cargo replays the results of fresh build scripts, so this query runs after the
 * build and costs no compilation.
 */
function nativeComponentLibraries(
	plan: RustBuildPlan,
	cargo: { path: string; args: ReadonlyArray<string> },
	cwd: string,
	env: NodeJS.ProcessEnv,
): Array<NativeComponentLibrary> {
	const stdout = execFileSync(
		cargo.path,
		[...cargo.args, ...plan.cargoArguments, "--message-format=json"],
		{
			cwd,
			env,
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
			stdio: ["ignore", "pipe", "ignore"],
		},
	);
	const libraries: Array<NativeComponentLibrary> = [];
	for (const line of stdout.split("\n")) {
		if (!line.startsWith("{")) continue;
		const message = JSON.parse(line) as {
			reason?: string;
			package_id?: string;
			linked_libs?: Array<string>;
			linked_paths?: Array<string>;
		};
		if (message.reason !== "build-script-executed") continue;
		const packageName = cargoPackageName(message.package_id ?? "");
		if (packageName === undefined || !SEPARATE_NATIVE_PACKAGES.has(packageName)) continue;
		const directories = (message.linked_paths ?? []).map((entry) =>
			entry.replace(/^(?:native|dependency|crate|framework|all)=/, ""),
		);
		for (const entry of message.linked_libs ?? []) {
			const name = /^static(?::[^=]*)?=(.+)$/.exec(entry)?.[1];
			if (name === undefined) continue;
			const archive = directories
				.map((directory) => path.join(directory, `lib${name}.a`))
				.find((candidate) => existsSync(candidate));
			if (archive === undefined) {
				throw new Error(`cargo reported ${entry} for ${packageName} without an archive`);
			}
			libraries.push({ packageName, archive });
		}
	}
	return libraries;
}

/**
 * Copy the Rust archive without the members rustc bundled from `libraries`.
 * Bundling keeps each member's bytes; the name stays or gains a hash prefix. So
 * every library member must match exactly one bundled member byte for byte.
 */
function separateNativeComponents(
	context: NativeBuildContext,
	plan: RustBuildPlan,
	libraries: ReadonlyArray<NativeComponentLibrary>,
): string {
	const directory = path.join(plan.targetDirectory, "maligator-native-components");
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(directory, { recursive: true });
	const trimmed = path.join(directory, RUST_LIBRARY_OUTPUT);
	copyFileSync(plan.library, trimmed);
	if (libraries.length === 0) return trimmed;
	const ar = context.toolchain.tools.ar;
	// Apple's ar otherwise dates the symbol table it rewrites and records the user and
	// group, so every cold build would publish different archive bytes.
	const runAr = (args: Array<string>): Buffer =>
		execFileSync(ar.path, toolArguments(ar, args), {
			env: { ...context.environment, ZERO_AR_DATE: "1" },
			maxBuffer: 256 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
	const members = (archive: string) =>
		runAr(["t", archive])
			.toString("utf8")
			.split("\n")
			.filter((name) => name !== "" && !name.startsWith("__.SYMDEF") && name !== "/");
	const bundled = members(trimmed);
	const removed: Array<string> = [];
	for (const { packageName, archive } of libraries) {
		for (const member of members(archive)) {
			const content = runAr(["p", archive, member]);
			const matches = bundled.filter(
				(name) =>
					(name === member || /^[0-9a-f]+-/.test(name.slice(0, -member.length))) &&
					name.endsWith(member) &&
					runAr(["p", trimmed, name]).equals(content),
			);
			if (matches.length !== 1) {
				throw new Error(
					`expected one bundled copy of ${packageName}'s ${member} in ${plan.library}, found ${matches.length}`,
				);
			}
			removed.push(matches[0]!);
		}
	}
	runAr(["ds", trimmed, ...removed]);
	return trimmed;
}

/** Cargo's own build jobs. */
export function cargoBuildJobs(environment: NodeJS.ProcessEnv): number {
	return buildWorkerCount(environment, "CARGO_BUILD_JOBS", 8);
}

/** A Rust library build that may still run beside its caller's other work. */
interface RustArtifactsBuild {
	/** Whether Cargo is building in the background, holding its build jobs. */
	running(): boolean;
	finish(): RustArtifacts;
}

interface RustLibraryBuild {
	context: NativeBuildContext;
	plan: RustBuildPlan;
	cargo: ToolExecutable;
	rustc: ToolExecutable;
	startedAt: number;
}

/** The cached Rust artifacts, or the Cargo build that produces them. */
function resolveRustLibraryBuild(
	context: NativeBuildContext,
): RustArtifacts | RustLibraryBuild {
	const startedAt = performance.now();
	const plan = resolveRustArtifacts(context);
	const cached = readArtifactAction(
		context.cacheDirectory,
		"rust-library",
		RUST_PRODUCER,
		plan.cacheKey,
	);
	if (cached !== undefined) return cachedRustArtifacts(context, cached, startedAt, plan);
	const { cargo, rustc, cxx } = context.toolchain.tools;
	if (cargo === undefined || rustc === undefined || cxx === undefined)
		throw new Error(
			"building the Rust runtime requires Cargo, rustc, and a C++ compiler (run 'maligator doctor')",
		);
	return { context, plan, cargo, rustc, startedAt };
}

function cargoInvocation(build: RustLibraryBuild, jobs: number) {
	const { context, plan, cargo, rustc } = build;
	const currentPath = context.environment.PATH ?? "";
	return {
		args: toolArguments(cargo, plan.cargoArguments),
		cwd: path.join(context.runtimeDirectory, "rust"),
		env: {
			...context.environment,
			...plan.nativeToolEnvironment,
			PATH: `${path.dirname(cargo.path)}${path.delimiter}${currentPath}`,
			CARGO_HOME: cargoCacheDirectory(context.environment),
			CARGO_TARGET_DIR: plan.targetDirectory,
			CARGO_BUILD_JOBS: String(jobs),
			RUSTC: rustc.path,
		},
	};
}

/** Publishes the library Cargo built, with the native components linked beside it. */
function publishRustLibrary(
	build: RustLibraryBuild,
	invocation: ReturnType<typeof cargoInvocation>,
	buildStartedAt: number,
): RustLibraryAction {
	const { context, plan, cargo } = build;
	const { cwd, env } = invocation;
	let librarySize = 0;
	try {
		const stats = statSync(plan.library);
		if (stats.isFile()) librarySize = stats.size;
	} catch {
		// Report the common failure below.
	}
	if (librarySize === 0) {
		throw new Error(`cargo completed without producing ${plan.library}`);
	}
	const libraries = nativeComponentLibraries(
		plan,
		{ path: cargo.path, args: cargo.args ?? [] },
		cwd,
		env,
	);
	const adaNoExceptions = libraries.some(({ packageName }) => packageName === "ada-url")
		? adaNoExceptionsArchive(
				context,
				path.join(plan.targetDirectory, "libcxx-noexceptions"),
				env,
			)
		: undefined;
	const built = publishArtifactAction(
		context.cacheDirectory,
		"rust-library",
		RUST_PRODUCER,
		plan.cacheKey,
		[
			{
				name: RUST_LIBRARY_OUTPUT,
				file: separateNativeComponents(context, plan, libraries),
			},
			...libraries.map(({ packageName, archive }) => ({
				name: `${NATIVE_OUTPUT_PREFIX}${packageName}.${path.basename(archive)}`,
				file: archive,
			})),
			...(adaNoExceptions === undefined
				? []
				: [{ name: ADA_NO_EXCEPTIONS_OUTPUT, file: adaNoExceptions }]),
		],
	);
	context.onBuildPhase?.({
		phase: "rust local build",
		durationMs: performance.now() - buildStartedAt,
		cache: "miss",
	});
	return built;
}

function builtRustArtifacts(
	build: RustLibraryBuild,
	published: RustLibraryAction,
): RustArtifacts {
	const artifacts = resolvedRustArtifacts(build.context, published, build.plan);
	build.context.onBuildPhase?.({
		phase: "rust",
		durationMs: performance.now() - build.startedAt,
		cache: "miss",
		path: artifacts.library,
	});
	return artifacts;
}

/** Builds in the foreground, waiting for a concurrent build of the same library. */
function buildRustLibrary(build: RustLibraryBuild): RustArtifacts {
	const { context, plan } = build;
	const published = withArtifactActionLock(
		context.cacheDirectory,
		"rust-library",
		RUST_PRODUCER,
		plan.cacheKey,
		() => {
			const raced = readArtifactAction(
				context.cacheDirectory,
				"rust-library",
				RUST_PRODUCER,
				plan.cacheKey,
			);
			if (raced !== undefined) return raced;
			return withArtifactActionLock(
				context.cacheDirectory,
				"rust-target",
				RUST_TARGET_PRODUCER,
				plan.targetKey,
				() => {
					const invocation = cargoInvocation(build, cargoBuildJobs(context.environment));
					const buildStartedAt = performance.now();
					runNativeCommand(context, build.cargo.path, invocation.args, {
						cwd: invocation.cwd,
						env: invocation.env,
					});
					return publishRustLibrary(build, invocation, buildStartedAt);
				},
			);
		},
	);
	return builtRustArtifacts(build, published);
}

/** Build the Rust FFI static library with reusable, serialized Cargo work products. */
export function ensureRustArtifacts(context: NativeBuildContext): RustArtifacts {
	const build = resolveRustLibraryBuild(context);
	return "context" in build ? buildRustLibrary(build) : build;
}

/**
 * Starts the Rust library build so that Cargo runs with `jobs` build jobs beside the
 * caller's other work, holding the library and target-directory locks until
 * `finish`. While another process holds either lock, nothing starts and `finish`
 * builds as `ensureRustArtifacts` does, after that process.
 */
export function startRustArtifacts(
	context: NativeBuildContext,
	jobs: number,
): RustArtifactsBuild {
	const build = resolveRustLibraryBuild(context);
	if (!("context" in build)) return { running: () => false, finish: () => build };
	const { plan } = build;
	const deferred = {
		running: () => false,
		finish: () => buildRustLibrary(build),
	};
	const releaseLibrary = tryArtifactActionLock(
		context.cacheDirectory,
		"rust-library",
		RUST_PRODUCER,
		plan.cacheKey,
	);
	if (releaseLibrary === undefined) return deferred;
	let releaseTarget: (() => void) | undefined;
	try {
		const raced = readArtifactAction(
			context.cacheDirectory,
			"rust-library",
			RUST_PRODUCER,
			plan.cacheKey,
		);
		if (raced !== undefined) {
			releaseLibrary();
			const artifacts = builtRustArtifacts(build, raced);
			return { running: () => false, finish: () => artifacts };
		}
		releaseTarget = tryArtifactActionLock(
			context.cacheDirectory,
			"rust-target",
			RUST_TARGET_PRODUCER,
			plan.targetKey,
		);
		if (releaseTarget === undefined) {
			releaseLibrary();
			return deferred;
		}
		const releaseTargetLock = releaseTarget;
		const invocation = cargoInvocation(build, jobs);
		const buildStartedAt = performance.now();
		const cargo = startNativeCommand(context, build.cargo.path, invocation.args, {
			cwd: invocation.cwd,
			env: invocation.env,
		});
		return {
			running: () => !cargo.exited(),
			finish: () => {
				try {
					cargo.wait();
					return builtRustArtifacts(
						build,
						publishRustLibrary(build, invocation, buildStartedAt),
					);
				} finally {
					releaseTargetLock();
					releaseLibrary();
				}
			},
		};
	} catch (error) {
		releaseTarget?.();
		releaseLibrary();
		throw error;
	}
}
