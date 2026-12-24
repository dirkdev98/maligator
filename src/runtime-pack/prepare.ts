import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { pinnedLinker } from "#driver/linker";
import { SOURCE_NODE_MODULES } from "../../contracts/runtime/host-modules.ts";
import { macosSdk } from "../apple-sdk.ts";
import {
	artifactFileDigest,
	artifactIdentity,
	copyPrivately,
} from "../artifact-store.ts";
import { ccExtraFlags, perfStatsEnabled, sanitizerMode } from "../build-flags.ts";
import type { SanitizerMode } from "../build-flags.ts";
import { touchCacheEntry } from "../cache-management.ts";
import { maligatorCacheDirectory } from "../cache-root.ts";
import { PACK_ABI_VERSION } from "../compiler/abi.ts";
import {
	HOST_IMPORTS,
	hostImportSlot,
	NODE_HOST_MODULES,
	PLATFORM_HOST_MODULES,
	PROCESS_HOST_MODULE,
	WORKERS_HOST_MODULE,
	NODE_HOST_NAMESPACE,
	sourceBuiltinNames,
} from "../compiler/node-host.ts";
import { portableImageHeader } from "../compiler/portable.ts";
import { compilerIdentity } from "../driver/identity.ts";
import { INSTALLERS } from "../driver/image/installers.ts";
import {
	isLinuxPackTarget,
	linuxPackBaseline,
	PACK_MANIFEST_SCHEMA,
	PACK_TARGETS,
	packFile,
	readPack,
	readPackManifest,
	resolvePack,
	supportsPackSanitizer,
} from "../driver/pack.ts";
import type {
	DarwinPackManifest,
	LinuxPackManifest,
	LinuxPackTarget,
	PrimordialPolicy,
	ResolvedPack,
	RuntimeCompilerComponent,
} from "../driver/pack.ts";
import { MACOS_BUILTINS } from "../linker-release.ts";
import { resolveNativeBuildContext } from "../native-build-context.ts";
import type {
	NativeBuildContext,
	NativeBuildContextOptions,
} from "../native-build-context.ts";
import { runNativeCommand, runNativeCommands } from "../native-command.ts";
import {
	PREBUILT_RUNTIME_CC_FLAGS,
	prebuiltRuntimeTarget,
	RELEASE_MACOS_VERSION,
} from "../prebuilt-runtime.ts";
import { ensureNativeArtifacts, runtimeHeaderHash } from "../runtime-build.ts";
import type { NativeArtifacts } from "../runtime-build.ts";
import { PINNED_ZIG_VERSION, pinnedZigDownload } from "../toolchain-fetch.ts";
import { requireToolchain, toolArguments } from "../toolchain.ts";
import type { Toolchain } from "../toolchain.ts";
import { archiveMembers } from "./archive.ts";
import { compilerAbiAssertions } from "./compiler-abi.ts";
import {
	copyWithoutEmbeddedBitcode,
	verifyElfObjects,
	verifyElfSharedLibrary,
} from "./elf-objects.ts";
import { glibcLink } from "./glibc-link.ts";
import {
	archiveMemberSegments,
	verifyMachObjects,
	withoutEmbeddedBitcode,
} from "./mach-objects.ts";
import { operationsHeader } from "./runner.ts";
import { systemStubs } from "./system-stubs.ts";

interface PreparedPackMetadata {
	readonly objectCount: number;
	/** The SHA-256 of each runtime input the identity covers, before the pack copied it. */
	readonly inputDigests: Readonly<Record<string, string>>;
}

interface PreparedDarwinManifest extends DarwinPackManifest, PreparedPackMetadata {}

export const LINUX_PACK_TARGET = "x86_64-unknown-linux-gnu";

/**
 * The runtime archives carry DWARF that would make up most of an ELF executable's
 * bytes. A Mach-O link leaves DWARF in the objects, but records a debug map naming
 * every function of an object that has it, which the Rust members `copyStripped`
 * cannot strip would grow; `-S` leaves that map out. `-Z` keeps the linker from
 * searching the machine for system libraries, whose stubs are in the pack.
 */
const LINUX_PACK_LINK_FLAGS = ["--strip-debug"];
const DARWIN_PACK_LINK_FLAGS = ["-S", "-fixup_chains", "-Z"];

interface PreparedLinuxManifest extends LinuxPackManifest, PreparedPackMetadata {}

export type RuntimePack = ResolvedPack<PreparedDarwinManifest>;
export type LinuxRuntimePack = ResolvedPack<PreparedLinuxManifest>;

export interface PreparePackOptions {
	/** Directory holding one subdirectory per pack identity. */
	readonly store?: string;
	readonly sanitizer?: SanitizerMode;
	readonly profileEnabled?: boolean;
	readonly primordials?: PrimordialPolicy;
	readonly realmsEnabled?: boolean;
	/**
	 * Adds the runtime compiler component that eval-enabled links carry. It runs in a
	 * private realm, so it needs `realmsEnabled`, and it embeds the frontend of the
	 * checkout, so every compiler change prepares the pack again.
	 */
	readonly runtimeCompiler?: boolean;
	/** Test262 needs mutable primordials and a shell completion record. */
	readonly test262?: boolean;
	readonly environment?: NodeJS.ProcessEnv;
	readonly onBuildPhase?: NativeBuildContextOptions["onBuildPhase"];
}

interface PreparedPackOf<Pack> {
	readonly packJson: string;
	readonly pack: Pack;
	readonly hit: boolean;
	/** The pack's copy of `mal_poc.h`, for C test applications. */
	readonly includeDirectory: string;
	readonly phasesMs: Readonly<Record<string, number>>;
}

export type PreparedLinuxPack = PreparedPackOf<LinuxRuntimePack>;

export interface PreparedPack extends PreparedPackOf<RuntimePack> {
	/**
	 * Flags that compiled the pack's own objects. A C fixture that reaches runtime
	 * internals compiles with them so its structure layouts match the archives.
	 */
	readonly fixtureCompileArguments: ReadonlyArray<string>;
}

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const PACK_SCHEMA = `maligator-runtime-pack-${PACK_ABI_VERSION}-machine-objects-${PACK_MANIFEST_SCHEMA}`;
const runtimeDirectory = path.join(repositoryRoot, "runtime");
const sourceDirectory = path.join(runtimeDirectory, "pack");

function sha256(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

function run(tool: string, args: ReadonlyArray<string>, environment: NodeJS.ProcessEnv) {
	return execFileSync(tool, args, {
		cwd: repositoryRoot,
		env: environment,
		encoding: "utf8",
		maxBuffer: 256 * 1024 ** 2,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

/** Artifact-store blobs carry their SHA-256 in their path; anything else is hashed. */
function inputDigest(file: string): string {
	const match = /[/\\]sha256[/\\]([0-9a-f]{2})[/\\]([0-9a-f]{62})$/.exec(file);
	return match === null ? artifactFileDigest(file) : `${match[1]}${match[2]}`;
}

interface PackInput {
	readonly name: string;
	readonly source: string;
	readonly digest: string;
}

/**
 * Splits the runtime's final-link order, written for the C driver, into files the
 * pack copies and flags for `ld`. An unknown driver flag stops preparation: guessing
 * its `ld` meaning could link a subtly different runtime.
 */
function runtimeLinkPlan(artifacts: NativeArtifacts): {
	inputs: Array<PackInput>;
	flags: Array<string>;
} {
	const names = new Map<string, string>([
		[artifacts.c.runtime, "libmal_runtime.a"],
		[artifacts.c.host, "libmal_host.a"],
		[artifacts.c.engine, "libmal_engine.a"],
	]);
	if (artifacts.rust.library !== undefined)
		names.set(artifacts.rust.library, "libmal_rust.a");
	for (const component of artifacts.rust.nativeComponents ?? [])
		names.set(component.library, component.name);
	const inputs: Array<PackInput> = [];
	const flags: Array<string> = [];
	for (const argument of artifacts.linkArgs) {
		if (path.isAbsolute(argument)) {
			const name = names.get(argument) ?? `input-${inputs.length}.a`;
			inputs.push({ name, source: argument, digest: inputDigest(argument) });
		} else if (argument.startsWith("-Wl,")) {
			flags.push(...argument.slice("-Wl,".length).split(","));
		} else if (argument === "-lc++") {
			// The pack's own stubs name what the runtime takes from the system's libraries.
			continue;
		} else {
			throw new Error(`runtime link argument has no ld equivalent: ${argument}`);
		}
	}
	return { inputs, flags };
}

const MACOS_PLATFORM = "1";

/**
 * Rejects an input whose arm64 objects declare a macOS release newer than `target`.
 * The pack builds its runtime for `target`, but a bundled native dependency may pick
 * its own default, and an executable that loads it would then fail on the oldest
 * supported release instead of at preparation.
 */
function checkDeploymentTarget(
	files: ReadonlyArray<string>,
	target: string,
	environment: NodeJS.ProcessEnv,
): void {
	const limit = target.split(".").map(Number);
	const newer = (version: string) => {
		const parts = version.split(".").map(Number);
		for (let index = 0; index < Math.max(parts.length, limit.length); index++) {
			const difference = (parts[index] ?? 0) - (limit[index] ?? 0);
			if (difference !== 0) return difference > 0;
		}
		return false;
	};
	for (const file of files) {
		const loadCommands = run("otool", ["-arch", "arm64", "-l", file], environment);
		const versions = [
			...[
				...loadCommands.matchAll(
					/cmd LC_BUILD_VERSION\s+cmdsize \d+\s+platform (\d+)\s+minos ([\d.]+)/g,
				),
			]
				.filter((match) => match[1] === MACOS_PLATFORM)
				.map((match) => match[2]!),
			...[
				...loadCommands.matchAll(
					/cmd LC_VERSION_MIN_MACOSX\s+cmdsize \d+\s+version ([\d.]+)/g,
				),
			].map((match) => match[1]!),
		];
		const version = versions.find(newer);
		if (version !== undefined)
			throw new Error(
				`${file} declares macOS ${version}, newer than the pack's target ${target}`,
			);
	}
}

function packPrimordials(options: PreparePackOptions): PrimordialPolicy {
	return options.test262 ? "mutable" : (options.primordials ?? "locked");
}

function packVariant(options: PreparePackOptions, environment: NodeJS.ProcessEnv) {
	return {
		sanitizer: options.sanitizer ?? "none",
		perfStats: perfStatsEnabled(environment),
		...(options.profileEnabled ? { profileEnabled: true } : {}),
		primordials: packPrimordials(options),
		realmsEnabled: options.realmsEnabled === true,
	};
}

function linuxSanitizerArchive(
	sanitizer: "asan" | "tsan",
	environment: NodeJS.ProcessEnv,
): PackInput {
	for (const name of [
		`libclang_rt.${sanitizer}-x86_64.a`,
		`libclang_rt.${sanitizer}.a`,
	]) {
		const directory = environment.MALIGATOR_LINUX_SANITIZER_RUNTIME_DIR;
		const source =
			directory === undefined
				? run(
						environment.CC ?? "clang",
						["--target=x86_64-unknown-linux-gnu", `-print-file-name=${name}`],
						environment,
					)
				: path.resolve(directory, name);
		if (path.isAbsolute(source) && existsSync(source))
			return { name, source, digest: artifactFileDigest(source) };
	}
	throw new Error(
		`Linux ${sanitizer} needs Clang's x86-64 compiler-rt archive; install it or set MALIGATOR_LINUX_SANITIZER_RUNTIME_DIR`,
	);
}

function packEnvironment(
	options: PreparePackOptions,
	target: RuntimePack["target"] | LinuxRuntimePack["target"],
): NodeJS.ProcessEnv {
	const environment = { ...(options.environment ?? process.env) };
	const sanitizer = options.sanitizer ?? "none";
	environment.MAL_UBSAN = sanitizer === "ubsan" ? "1" : "0";
	environment.MAL_ASAN = sanitizer === "asan" ? "1" : "0";
	environment.MAL_TSAN = sanitizer === "tsan" ? "1" : "0";
	// R06 targets the oldest supported release, not the host's. Clang, rustc and the
	// `cc` crate all read this, and it is part of the runtime artifacts' identity.
	if (target === "aarch64-apple-darwin")
		environment.MACOSX_DEPLOYMENT_TARGET = RELEASE_MACOS_VERSION;
	// Full LTO generates the whole Rust archive in one codegen unit on one core, the
	// longest step of a cold pack. Thin LTO spreads it over the build jobs. Cargo reads
	// these release-profile overrides, and they key the archive like any
	// CARGO_PROFILE_ variable; the shipped release runtime keeps the manifest's full LTO.
	environment.CARGO_PROFILE_RELEASE_LTO ??= "thin";
	environment.CARGO_PROFILE_RELEASE_CODEGEN_UNITS ??= "8";
	return environment;
}

/**
 * Copies a static archive with debug info and embedded bitcode stripped from the
 * members that carry them: Rust's native compiler-builtins objects come with a
 * redundant bitcode section, and LTO moves the standard library's line tables into
 * the crate's own objects. Preparation removes the bitcode itself, since only some
 * versions of `strip -S` drop it. `strip` relinks every object it rewrites, so the
 * members go through it in parallel batches and the others keep their bytes. Returns
 * the archive's object count.
 *
 * That relink drops the `.llvm.<hash>` suffix ThinLTO gives a promoted local, in its
 * definition and in every reference to it, while the archive's symbol table names
 * the definition with its suffix. A member that defines or references such a symbol
 * therefore keeps its debug information: stripping only one side of a reference
 * leaves it unresolved, and stripping every side merges distinct promoted copies
 * into duplicate definitions.
 */
function copyStripped(
	context: NativeBuildContext,
	source: string,
	destination: string,
	scratch: string,
): number {
	const { ar, strip } = context.toolchain.tools;
	if (strip === undefined) throw new Error("preparing a runtime pack requires strip");
	const members = archiveMemberSegments(source);
	// `ar` extracts and replaces members by name.
	if (new Set(members.map(({ name }) => name)).size !== members.length)
		throw new Error(`${source}: archive member names are not unique`);
	const promoted = new Set(
		(archiveMembers(readFileSync(source), source) ?? [])
			.filter(({ bytes }) => /\.llvm\.\d+\0/.test(bytes.toString("latin1")))
			.map(({ name }) => name),
	);
	const stripped = members
		.filter(({ name, segments }) => segments.has("__DWARF") && !promoted.has(name))
		.map(({ name }) => name);
	const bitcode = members
		.filter(({ segments }) => segments.has("__LLVM"))
		.map(({ name }) => name);
	const rewritten = [...new Set([...stripped, ...bitcode])];
	copyPrivately(source, destination, statSync(source).size);
	if (rewritten.length === 0) return members.length;
	mkdirSync(scratch);
	try {
		// Without member dates, the archive's bytes depend only on its contents.
		const options = {
			cwd: scratch,
			env: { ...context.environment, ZERO_AR_DATE: "1" },
			verbose: false,
		};
		runNativeCommand(
			context,
			ar.path,
			toolArguments(ar, ["x", source, ...rewritten]),
			options,
		);
		for (const name of bitcode) {
			const member = path.join(scratch, name);
			const object = withoutEmbeddedBitcode(readFileSync(member), `${source}(${name})`);
			if (object !== undefined) writeFileSync(member, object);
		}
		const batch = 16;
		runNativeCommands(
			context,
			Array.from({ length: Math.ceil(stripped.length / batch) }, (_, index) => ({
				tool: strip.path,
				args: toolArguments(strip, [
					"-S",
					...stripped.slice(index * batch, (index + 1) * batch),
				]),
			})),
			options,
		);
		runNativeCommand(
			context,
			ar.path,
			toolArguments(ar, ["rs", destination, ...rewritten]),
			options,
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	return members.length;
}

/**
 * The prepared pack in `packJson`'s directory, after checking that its manifest is
 * the one this preparation would write and every file still holds its recorded
 * bytes; undefined when there is none. A directory that fails either check is
 * removed, so that preparation publishes a sound pack in its place.
 */
function readHit<Pack extends RuntimePack | LinuxRuntimePack>(
	packJson: string,
	identity: string,
	target: Pack["target"],
): Pack | undefined {
	const directory = path.dirname(packJson);
	if (!existsSync(directory)) return undefined;
	try {
		const pack = readPack(packJson) as Pack;
		if (
			pack.target !== target ||
			pack.identity !== identity ||
			!Number.isSafeInteger(pack.objectCount)
		)
			throw new Error(`${packJson}: not a manifest this preparation writes`);
		touchCacheEntry(directory);
		return pack;
	} catch (error) {
		process.stderr.write(
			`replacing the prepared pack: ${error instanceof Error ? error.message : String(error)}\n`,
		);
		// A concurrent reader of a damaged pack fails either way; the rename keeps
		// publication from meeting a half-removed directory.
		const discarded = `${directory}.discarded-${process.pid}`;
		renameSync(directory, discarded);
		rmSync(discarded, { recursive: true, force: true });
		return undefined;
	}
}

const nativeModuleInstallers = new Map(
	[...NODE_HOST_MODULES, ...PLATFORM_HOST_MODULES].map((module) => [
		module.installer,
		module,
	]),
);
const installerSources = [
	...INSTALLERS.map(({ name }) => ({
		name,
		source: nativeModuleInstallers.has(name)
			? "installers/node_module.c"
			: name === "intl" || name.startsWith("intl_")
				? "installers/intl.c"
				: `installers/${name}.c`,
	})),
	{ name: undefined, source: "installers/host.c" },
];

function installerDefines(name: string | undefined): Array<string> {
	if (name === undefined) return [];
	const defines = [`-DMAL_POC_INSTALLER=${name}`];
	const module =
		name === "workers"
			? WORKERS_HOST_MODULE
			: name === "process"
				? PROCESS_HOST_MODULE
				: nativeModuleInstallers.get(name);
	if (module === undefined) return defines;

	const platform = name !== "workers" && module.specifier.startsWith("maligator:");
	const names = (platform ? [...module.named] : ["default", ...module.named]).sort();
	const bindings = names.map(
		(imported) =>
			`{${JSON.stringify(imported)},${hostImportSlot(module.specifier, imported)}}`,
	);
	return [
		...defines,
		...(platform ? ["-DMAL_POC_PLATFORM_MODULE"] : []),
		`-DMAL_POC_NODE_INSTALL=mal_host_install_${name}`,
		`-DMAL_POC_NODE_BINDINGS={${bindings.join(",")}}`,
		`-DMAL_POC_NODE_NAMESPACE=${hostImportSlot(module.specifier, NODE_HOST_NAMESPACE)}`,
		...("needsHost" in module && module.needsHost ? ["-DMAL_POC_NODE_NEEDS_HOST"] : []),
		...("webFetch" in module && module.webFetch ? ["-DMAL_POC_NODE_WEB_FETCH"] : []),
		...("webStreams" in module && module.webStreams
			? ["-DMAL_POC_NODE_WEB_STREAMS"]
			: []),
		...("webURL" in module && module.webURL ? ["-DMAL_POC_NODE_WEB_URL"] : []),
	];
}
const packSources = [
	"mal_poc.h",
	"pack_installers.h",
	"pack_main.c",
	"pack_state.h",
	"portable_executor.h",
	"pack_dynamic.c",
	"pack_image.c",
	"pack_default_installers.c",
	...new Set(installerSources.map(({ source }) => source)),
];
const packIncludeArguments = ["src", "src/host", "src/runtime", "rust/include"].flatMap(
	(directory) => ["-I", path.join(runtimeDirectory, directory)],
);

function packSourceDigests(): Array<[string, string]> {
	return packSources.map((name) => [
		name,
		sha256(readFileSync(path.join(sourceDirectory, name))),
	]);
}

/*
 * The modules that decide what preparation makes of equal inputs: how members are
 * stripped and archived, which objects and installers a pack carries, and how
 * pack.json records them. A pack is reused only when the recipe that made it is the
 * current one, so a change to any of them prepares packs again instead of reusing
 * one built the old way under the same identity. A new local module this file
 * imports belongs here.
 */
const recipeModules = [
	import.meta.filename,
	...[
		"archive.ts",
		"compiler-abi.ts",
		"elf-objects.ts",
		"glibc-link.ts",
		"mach-objects.ts",
		"runner.ts",
		"system-stubs.ts",
	].map((name) => path.join(import.meta.dirname, name)),
	path.join(repositoryRoot, "src", "apple-stubs.ts"),
	path.join(repositoryRoot, "src", "driver", "pack.ts"),
	path.join(repositoryRoot, "src", "driver", "image", "installers.ts"),
	path.join(repositoryRoot, "src", "driver", "image", "optional-globals.generated.ts"),
	path.join(repositoryRoot, "src", "compiler", "graph.ts"),
	path.join(repositoryRoot, "src", "compiler", "member-installers.ts"),
	path.join(repositoryRoot, "src", "compiler", "node-host.ts"),
	path.join(repositoryRoot, "contracts", "runtime", "host-modules.ts"),
	path.join(repositoryRoot, "contracts", "runtime", "intl-services.ts"),
];

/** What `pack_main.c` includes to hold the pack to the tables of this checkout's compiler. */
function compilerAbiHeader(): string {
	return compilerAbiAssertions(
		readFileSync(path.join(sourceDirectory, "mal_poc.h"), "utf8"),
	);
}

function recipeDigests(): Array<[string, string]> {
	return recipeModules.map((file) => [
		path.relative(repositoryRoot, file),
		sha256(readFileSync(file)),
	]);
}

/** Starts a pack directory with the header C applications compile against. */
function stagePack(store: string, identity: string): string {
	mkdirSync(store, { recursive: true });
	const staging = mkdtempSync(path.join(store, `.staging-${identity.slice(0, 12)}-`));
	for (const subdirectory of ["include", "lib", "objects"])
		mkdirSync(path.join(staging, subdirectory));
	writeFileSync(
		path.join(staging, "include", "mal_poc.h"),
		readFileSync(path.join(sourceDirectory, "mal_poc.h")),
	);
	writeFileSync(
		path.join(staging, "include", "portable_executor.h"),
		readFileSync(path.join(sourceDirectory, "portable_executor.h")),
	);
	writeFileSync(
		path.join(staging, "include", "gc_root_frame.h"),
		readFileSync(path.join(runtimeDirectory, "src/gc_root_frame.h")),
	);
	return staging;
}

/**
 * Compiles the pack's own C into two archives of the staged pack, whose members a link
 * loads only for the symbols it still needs. `libmal_poc_image.a` holds the default
 * image and the default installer table, which an application that defines its own
 * image or table never loads. `libmal_poc_installers.a` holds one member per installer
 * row, so a table pulls in exactly the rows it names and the runtime code they reach.
 *
 * Apple's ar records a member's date, user and group unless `ZERO_AR_DATE` is set,
 * and its mode always, so both are fixed: equal sources give equal pack bytes.
 */
function compileShim(
	context: NativeBuildContext,
	compile: (source: string, object: string, defines?: ReadonlyArray<string>) => void,
	staging: string,
	environment: NodeJS.ProcessEnv,
	compilerAbi: string,
): void {
	const { ar } = context.toolchain.tools;
	const builtinNamespaces = HOST_IMPORTS.flatMap(({ specifier, imported }, slot) =>
		imported === NODE_HOST_NAMESPACE && specifier.startsWith("node:")
			? sourceBuiltinNames(specifier).map((name) => `{${JSON.stringify(name)},${slot}}`)
			: [],
	);
	const generated = path.join(staging, ".compiler-abi");
	mkdirSync(generated);
	writeFileSync(path.join(generated, "compiler_abi.h"), compilerAbi);
	compile("pack_main.c", path.join(staging, "objects", "pack_main.o"), [
		"-I",
		generated,
		`-DMAL_POC_TOTAL_HOST_SLOTS=${HOST_IMPORTS.length}`,
		`-DMAL_POC_BUILTIN_NAMESPACES={${builtinNamespaces.join(",")}}`,
	]);
	rmSync(generated, { recursive: true });
	const archive = (
		name: string,
		members: ReadonlyArray<[string, string, Array<string>?]>,
	) => {
		const scratch = path.join(staging, `.${name}`);
		mkdirSync(scratch);
		const objects = members.map(([source, member, defines]) => {
			const object = path.join(scratch, member);
			compile(source, object, defines);
			chmodSync(object, 0o644);
			return object;
		});
		run(
			ar.path,
			toolArguments(ar, ["rcs", path.join(staging, "lib", name), ...objects]),
			{
				...environment,
				ZERO_AR_DATE: "1",
			},
		);
		rmSync(scratch, { recursive: true });
	};
	archive("libmal_poc_image.a", [
		["pack_image.c", "pack_image.o"],
		["pack_dynamic.c", "pack_dynamic.o"],
		["pack_default_installers.c", "pack_default_installers.o"],
	]);
	archive(
		"libmal_poc_installers.a",
		installerSources.map(({ name, source }) => [
			source,
			`installer_${name ?? "host"}.o`,
			installerDefines(name),
		]),
	);
}

const runtimeCompilerSources = [
	"portable_executor.c",
	"prepared_builtins.c",
	"runtime_compiler.c",
	"runtime_plan_cache.c",
];
const runtimeCompilerHeaders = ["runtime_plan_cache.h"];
const runtimeCompilerEntry = path.join(
	repositoryRoot,
	"src",
	"compiler",
	"runtime-compiler.ts",
);

/**
 * The source built-ins the component prepares, each a single module whose imports are
 * all native built-ins, so its own source and the compiler decide its image.
 */
const preparedBuiltins = [...SOURCE_NODE_MODULES].map(([id, source]) => ({
	id,
	file: path.join(repositoryRoot, "src", source),
}));

/**
 * What the component is made of besides the recipe: its C, the source built-ins it
 * prepares, and the compiler whose frontend it embeds and which compiles both, which
 * also decides the operation tables the executor shares.
 */
function runtimeCompilerDigests() {
	return {
		compiler: compilerIdentity(),
		sources: [...runtimeCompilerSources, ...runtimeCompilerHeaders].map((name) => [
			name,
			sha256(readFileSync(path.join(sourceDirectory, name))),
		]),
		sourceBuiltins: preparedBuiltins.map(({ id, file }) => [
			id,
			sha256(readFileSync(file)),
		]),
	};
}

/**
 * Builds the runtime compiler component into `lib/libmal_runtime_compiler.a`: the
 * frontend as a portable image, which the Node-hosted driver compiles from the same
 * sources every build uses, embedded beside the executor that runs it and the code
 * it emits, and the source built-ins as portable images that code may import. The
 * images are policy-specific, like the pack: their primordials policy and realms
 * flag must equal the VM's, and precise root maps let any program's VM register them.
 */
function prepareRuntimeCompiler(
	context: NativeBuildContext,
	compile: (source: string, object: string, defines?: ReadonlyArray<string>) => void,
	staging: string,
	environment: NodeJS.ProcessEnv,
	options: PreparePackOptions,
): RuntimeCompilerComponent {
	const mutablePrimordials = packPrimordials(options) === "mutable";
	const scratch = path.join(staging, ".runtime-compiler");
	mkdirSync(scratch);
	const buildImage = (entry: string, image: string) => {
		execFileSync(
			process.execPath,
			[
				path.join(repositoryRoot, "src", "driver", "cli.ts"),
				"build",
				entry,
				"-o",
				image,
				"--product",
				"portable",
				"--realms",
				"--precise-roots",
				...(mutablePrimordials ? ["--primordials", "mutable"] : []),
				"--workers",
				"0",
			],
			{ cwd: repositoryRoot, env: environment, stdio: ["ignore", "pipe", "pipe"] },
		);
		return portableImageHeader(readFileSync(image)).installers;
	};
	const image = path.join(scratch, "runtime-compiler.image");
	const installers = buildImage(runtimeCompilerEntry, image);
	const builtinImages = preparedBuiltins.map((_, index) =>
		path.join(scratch, `builtin-${index}.image`),
	);
	const sourceBuiltins = preparedBuiltins.map(({ id, file }, index) => ({
		id,
		sha256: sha256(readFileSync(file)),
		installers: [...buildImage(file, builtinImages[index]!)],
	}));
	const names = (id: string) =>
		[...sourceBuiltinNames(id).map((name) => JSON.stringify(name)), "nullptr"].join(", ");
	writeFileSync(
		path.join(scratch, "prepared_builtins.h"),
		[
			...preparedBuiltins.flatMap(({ id }, index) => [
				`static const char *const builtin_${index}_names[] = {${names(id)}};`,
				`static const uint8_t builtin_${index}_image[] = {`,
				`#embed ${JSON.stringify(builtinImages[index])}`,
				"};",
			]),
			"static const PreparedBuiltin prepared_builtins[] = {",
			...preparedBuiltins.map(
				(_, index) =>
					`\t{builtin_${index}_names, builtin_${index}_image, sizeof builtin_${index}_image},`,
			),
			"};",
			"",
		].join("\n"),
	);
	writeFileSync(
		path.join(scratch, "portable_ops.h"),
		operationsHeader(
			INSTALLERS.map(({ name }) => name),
			new Set(),
			{ mutablePrimordials, realms: true },
		),
	);
	const objects = runtimeCompilerSources.map((source) => {
		const object = path.join(scratch, source.replace(/\.c$/, ".o"));
		compile(source, object, ["-I", scratch, `-DMAL_RUNTIME_COMPILER_IMAGE="${image}"`]);
		chmodSync(object, 0o644);
		return object;
	});
	const archive = path.join("lib", "libmal_runtime_compiler.a");
	const { ar } = context.toolchain.tools;
	run(ar.path, toolArguments(ar, ["rcs", path.join(staging, archive), ...objects]), {
		...environment,
		ZERO_AR_DATE: "1",
	});
	rmSync(scratch, { recursive: true });
	return {
		archive,
		compiler: compilerIdentity(),
		installers: [...installers],
		sourceBuiltins,
	};
}

const shimFiles = [
	path.join("objects", "pack_main.o"),
	path.join("lib", "libmal_poc_image.a"),
	path.join("lib", "libmal_poc_installers.a"),
];

/** Publishes a staged pack under its identity, unless a concurrent preparation did. */
function publishPack(
	staging: string,
	directory: string,
	pack: PreparedDarwinManifest | PreparedLinuxManifest,
): void {
	writeFileSync(path.join(staging, "pack.json"), `${JSON.stringify(pack, null, "\t")}\n`);
	try {
		renameSync(staging, directory);
	} catch (error) {
		if (
			readHit(path.join(directory, "pack.json"), pack.identity, pack.target) === undefined
		)
			throw error;
	}
}

/**
 * Prepares the runtime pack for the current checkout and toolchain, or reuses the
 * one whose identity matches. Preparation may compile the runtime archives; an
 * application build that consumes the pack never compiles anything.
 */
export function preparePack(options: PreparePackOptions = {}): PreparedPack {
	if (process.platform !== "darwin" || process.arch !== "arm64") {
		throw new Error("this runtime pack targets Darwin arm64 only");
	}
	const phasesMs: Record<string, number> = {};
	let lap = performance.now();
	const phase = (name: string) => {
		const now = performance.now();
		phasesMs[name] = now - lap;
		lap = now;
	};
	const environment = packEnvironment(options, "aarch64-apple-darwin");
	const sanitizer = sanitizerMode(environment);
	if (!supportsPackSanitizer("aarch64-apple-darwin", sanitizer))
		throw new Error(`the Darwin pack has no ${sanitizer} variant`);
	if (options.runtimeCompiler && options.realmsEnabled !== true)
		throw new Error(
			"the runtime compiler component runs in a private realm; prepare a realms-enabled pack",
		);
	const context = resolveNativeBuildContext({
		runtimeDirectory,
		environment,
		features: {
			evalEnabled: false,
			profileEnabled: options.profileEnabled,
			realmsEnabled: options.realmsEnabled === true,
			primordialsLocked: packPrimordials(options) === "locked",
		},
		onBuildPhase: options.onBuildPhase,
	});
	const artifacts = ensureNativeArtifacts(context);
	phase("runtimeArtifacts");

	const { path: sdkPath, version: sdkVersion } = macosSdk(environment);
	const sdk = { version: sdkVersion };
	const cc = context.toolchain.tools.cc;
	const clangLibraries = path.join(
		run(cc.path, toolArguments(cc, ["-print-resource-dir"]), environment),
		"lib",
		"darwin",
	);
	phase("toolchainQueries");

	const runtime = runtimeLinkPlan(artifacts);
	// The C driver always appends compiler-rt's builtins, which provide helpers such
	// as the availability checks, so a direct link has to list them itself.
	const toolchainInputs: Array<PackInput> = [
		path.join(path.dirname(pinnedLinker().path), MACOS_BUILTINS),
		...(sanitizer === "none"
			? []
			: [path.join(clangLibraries, `libclang_rt.${sanitizer}_osx_dynamic.dylib`)]),
	].map((source) => ({
		name: path.basename(source),
		source,
		digest: artifactFileDigest(source),
	}));
	const inputs = [...runtime.inputs, ...toolchainInputs];
	const compileArgumentsFor = (minimumOs: string) => [
		"-std=c2x",
		...ccExtraFlags(context.plan, environment, "darwin"),
		...context.features.cDefines,
		...(options.test262 ? ["-DMAL_POC_TEST262=1"] : []),
		`-mmacosx-version-min=${minimumOs}`,
		`-ffile-prefix-map=${repositoryRoot}=.`,
		...packIncludeArguments,
	];
	const compilerAbi = compilerAbiHeader();
	const identity = sha256(
		JSON.stringify({
			schema: PACK_SCHEMA,
			realmsEnabled: context.features.realmsEnabled,
			target: "aarch64-apple-darwin",
			sources: packSourceDigests(),
			recipe: recipeDigests(),
			compilerAbi: sha256(compilerAbi),
			runtimeHeaders: runtimeHeaderHash(runtimeDirectory, context.cacheDirectory),
			inputs: inputs.map(({ name, digest }) => [name, digest]),
			compiler: context.toolchain.ccFingerprint,
			compileArguments: compileArgumentsFor(RELEASE_MACOS_VERSION).map((argument) =>
				argument.replaceAll(repositoryRoot, "<repo>"),
			),
			runtimeFlags: runtime.flags,
			packFlags: DARWIN_PACK_LINK_FLAGS,
			sanitizer,
			sdk,
			...(options.runtimeCompiler ? { runtimeCompiler: runtimeCompilerDigests() } : {}),
		}),
	);
	phase("identity");

	const store = path.resolve(
		options.store ??
			path.join(maligatorCacheDirectory(undefined, environment), "runtime-packs"),
	);
	const directory = path.join(store, identity);
	const packJson = path.join(directory, "pack.json");
	const includeDirectory = path.join(directory, "include");
	const hit = readHit<RuntimePack>(packJson, identity, "aarch64-apple-darwin");
	if (hit !== undefined) {
		phase("verifyHit");
		return {
			packJson,
			pack: hit,
			hit: true,
			includeDirectory,
			fixtureCompileArguments: [
				...compileArgumentsFor(hit.minimumOs),
				"-I",
				includeDirectory,
			],
			phasesMs,
		};
	}

	const minimumOs = RELEASE_MACOS_VERSION;
	checkDeploymentTarget(
		inputs.filter(({ name }) => name.endsWith(".a")).map(({ source }) => source),
		minimumOs,
		environment,
	);
	const compileArguments = compileArgumentsFor(minimumOs);
	phase("deploymentTarget");

	const staging = stagePack(store, identity);
	try {
		const compile = (
			source: string,
			object: string,
			defines: ReadonlyArray<string> = [],
		) =>
			run(
				cc.path,
				toolArguments(cc, [
					...compileArguments,
					...defines,
					"-c",
					path.join(sourceDirectory, source),
					"-o",
					object,
				]),
				environment,
			);
		compileShim(context, compile, staging, environment, compilerAbi);
		phase("compileShim");
		const runtimeCompiler = options.runtimeCompiler
			? prepareRuntimeCompiler(context, compile, staging, environment, options)
			: undefined;
		if (runtimeCompiler) phase("runtimeCompiler");

		let objectCount = [
			...shimFiles,
			...(runtimeCompiler ? [runtimeCompiler.archive] : []),
		].reduce((count, file) => count + verifyMachObjects(path.join(staging, file)), 0);
		for (const input of inputs) {
			const file = path.join(staging, "lib", input.name);
			let originalObjectCount: number | undefined;
			if (input.name === "libmal_rust.a") {
				originalObjectCount = copyStripped(
					context,
					input.source,
					file,
					path.join(staging, "strip"),
				);
			} else {
				copyPrivately(input.source, file, statSync(input.source).size);
			}
			if (input.name.endsWith(".a")) {
				const count = verifyMachObjects(file);
				if (originalObjectCount !== undefined && count !== originalObjectCount)
					throw new Error(`${input.name}: stripping changed the archive's object count`);
				objectCount += count;
			}
		}
		phase("copyInputs");

		const objects = [...shimFiles, ...inputs.map(({ name }) => path.join("lib", name))];
		const compiledObjects = [
			...objects.filter((file) => !file.endsWith(".dylib")),
			...(runtimeCompiler ? [runtimeCompiler.archive] : []),
		];
		const stubs = systemStubs(
			compiledObjects.map((file) => path.join(staging, file)),
			sdkPath,
			new Set(
				toolchainInputs
					.filter(({ name }) => name.endsWith(".dylib"))
					.flatMap(({ source }) =>
						run("/usr/bin/nm", ["-arch", "arm64", "-gUj", source], environment).split(
							"\n",
						),
					),
			),
		);
		for (const { name, text } of stubs)
			writeFileSync(path.join(staging, "lib", name), text);
		phase("systemStubs");

		const linkInputs = [...objects, ...stubs.map(({ name }) => path.join("lib", name))];
		const pack: PreparedDarwinManifest = {
			schema: PACK_MANIFEST_SCHEMA,
			abiVersion: PACK_ABI_VERSION,
			target: "aarch64-apple-darwin",
			identity,
			...packVariant(options, environment),
			linkInputs,
			linkArgs: [
				"-arch",
				"arm64",
				"-platform_version",
				"macos",
				minimumOs,
				sdk.version,
				...runtime.flags,
				...DARWIN_PACK_LINK_FLAGS,
				...(sanitizer === "none" ? [] : ["-rpath", { directory: "lib" }]),
			],
			minimumOs,
			sdk,
			installers: INSTALLERS.map(({ name }) => name),
			...(runtimeCompiler ? { runtimeCompiler } : {}),
			objectCount,
			files: [...linkInputs, ...(runtimeCompiler ? [runtimeCompiler.archive] : [])].map(
				(file) => packFile(staging, file),
			),
			inputDigests: Object.fromEntries(inputs.map(({ name, digest }) => [name, digest])),
		};
		publishPack(staging, directory, pack);
		phase("publish");
		return {
			packJson,
			pack: resolvePack(packJson, pack),
			hit: false,
			includeDirectory,
			fixtureCompileArguments: [...compileArguments, "-I", includeDirectory],
			phasesMs,
		};
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/**
 * The runtime's link flags that remain once its `-l` libraries become pack files.
 * ld.lld resolves an archive member wherever its archive appears, so the group the
 * C driver needs for GNU ld adds nothing once inputs and flags are listed apart. A
 * flag without a known meaning here stops preparation, since a positional one would
 * lose the inputs it applies to.
 */
function linuxRuntimeFlags(
	target: LinuxPackTarget,
	flags: ReadonlyArray<string>,
): Array<string> {
	const kept = flags.filter(
		(flag) =>
			!flag.startsWith("-l") && flag !== "--start-group" && flag !== "--end-group",
	);
	const unknown = kept.find((flag) => flag !== "--gc-sections");
	if (unknown !== undefined)
		throw new Error(`runtime link flag ${unknown} has no ${target} pack equivalent`);
	return kept;
}

/**
 * The cross toolchain of the release runtime archives for `target`: Zig's versioned
 * glibc target and baseline CPU, and Zig's Clang for the already preprocessed units,
 * since Clang rejects Zig's target syntax.
 */
function linuxToolchain(
	target: LinuxPackTarget,
	environment: NodeJS.ProcessEnv,
	preparedRuntime = false,
): {
	toolchain: Toolchain;
	runtimeObjectCompiler: Toolchain["tools"]["cc"];
	linkCompiler: Toolchain["tools"]["cc"];
} {
	// A Zig on PATH may be another release than the one the runtime archives pin.
	const pinnedZig = pinnedZigDownload(
		process.platform,
		process.arch,
		maligatorCacheDirectory(undefined, environment),
	)?.executable;
	if (!environment.ZIG && pinnedZig !== undefined && existsSync(pinnedZig))
		environment.ZIG = pinnedZig;
	const release = prebuiltRuntimeTarget(target);
	const base = requireToolchain({
		target,
		env: environment,
		rustDir: path.join(runtimeDirectory, "rust"),
		cacheDirectory: maligatorCacheDirectory(undefined, environment),
		prebuiltRustTarget: preparedRuntime ? target : undefined,
	});
	if (base.tools.zig?.version !== PINNED_ZIG_VERSION)
		throw new Error(
			`the ${target} pack requires Zig ${PINNED_ZIG_VERSION}; set ZIG to its executable`,
		);
	const { cc: baseCc, cxx: baseCxx } = base.tools;
	if (baseCxx === undefined) throw new Error("Zig provides no C++ compiler");
	const cc = [
		"cc",
		"-target",
		release.zigTarget,
		release.zigCpu,
		...PREBUILT_RUNTIME_CC_FLAGS,
	];
	const cxx = ["c++", ...cc.slice(1)];
	// Zig's cc driver handles UBSan but drops the address sanitizer from
	// -fsanitize=address,undefined. Forward ASan directly to Clang's frontend,
	// including for preprocessing so __has_feature(address_sanitizer) agrees.
	const instrumentedCc =
		sanitizerMode(environment) === "asan"
			? [
					...cc,
					"-Xclang",
					"-fsanitize=address",
					"-Xclang",
					"-fsanitize-address-use-after-return=never",
				]
			: cc;
	const object = [
		"clang",
		"-target",
		release.clangTarget,
		release.clangCpu,
		...PREBUILT_RUNTIME_CC_FLAGS,
	];
	return {
		toolchain: {
			...base,
			zigTarget: release.zigTarget,
			tools: {
				...base.tools,
				cc: { ...baseCc, args: instrumentedCc },
				cxx: { ...baseCxx, args: cxx },
			},
			fingerprint: artifactIdentity({
				base: base.fingerprint,
				cc: instrumentedCc,
				cxx,
				object,
			}),
			ccFingerprint: artifactIdentity({
				base: base.ccFingerprint,
				cc: instrumentedCc,
				object,
			}),
		},
		runtimeObjectCompiler: { ...baseCc, args: object },
		linkCompiler: { ...baseCc, args: cc },
	};
}

/**
 * Prepares the Linux pack from the current checkout, or reuses the one whose
 * identity matches. Every object compiles like the release runtime archives, for the
 * release's glibc and baseline CPU, on any host the pinned Zig runs on. The startup
 * object, C++ runtime, compiler-rt and glibc stubs are the ones Zig's driver links,
 * copied into the pack, so linking needs only `ld.lld`.
 */
export function prepareLinuxPack(
	options: PreparePackOptions & { readonly target?: LinuxPackTarget } = {},
): PreparedLinuxPack {
	const { target = LINUX_PACK_TARGET } = options;
	const sanitizer = options.sanitizer ?? "none";
	if (!supportsPackSanitizer(target, sanitizer))
		throw new Error(`the ${target} pack has no ${sanitizer} variant`);
	if (options.runtimeCompiler && options.realmsEnabled !== true)
		throw new Error(
			"the runtime compiler component runs in a private realm; prepare a realms-enabled pack",
		);
	const phasesMs: Record<string, number> = {};
	let lap = performance.now();
	const phase = (name: string) => {
		const now = performance.now();
		phasesMs[name] = now - lap;
		lap = now;
	};
	const environment = packEnvironment(options, target);

	const { toolchain, runtimeObjectCompiler, linkCompiler } = linuxToolchain(
		target,
		environment,
	);
	const sanitizerRuntime =
		sanitizer === "asan" || sanitizer === "tsan"
			? linuxSanitizerArchive(sanitizer, environment)
			: undefined;
	const packFlags = sanitizerRuntime === undefined ? LINUX_PACK_LINK_FLAGS : [];
	const context = resolveNativeBuildContext({
		runtimeDirectory,
		environment,
		toolchain,
		runtimeObjectCompiler,
		features: {
			evalEnabled: false,
			profileEnabled: options.profileEnabled,
			realmsEnabled: options.realmsEnabled === true,
			primordialsLocked: packPrimordials(options) === "locked",
		},
		onBuildPhase: options.onBuildPhase,
	});
	const artifacts = ensureNativeArtifacts(context);
	phase("runtimeArtifacts");

	const { glibc, cpu } = linuxPackBaseline(target);
	const runtime = runtimeLinkPlan(artifacts);
	const runtimeFlags = linuxRuntimeFlags(target, runtime.flags);
	const compileArguments = [
		"-std=c2x",
		...ccExtraFlags(context.plan, environment, "linux"),
		...context.features.cDefines,
		...(options.test262 ? ["-DMAL_POC_TEST262=1"] : []),
		`-ffile-prefix-map=${repositoryRoot}=.`,
		...packIncludeArguments,
	];
	const compilerAbi = compilerAbiHeader();
	// Zig's driver chooses the glibc link from its version and the runtime's `-l`
	// flags, both keyed here, so preparation asks it only on a miss.
	const identity = sha256(
		JSON.stringify({
			schema: PACK_SCHEMA,
			realmsEnabled: context.features.realmsEnabled,
			target,
			glibc,
			cpu,
			sources: packSourceDigests(),
			recipe: recipeDigests(),
			compilerAbi: sha256(compilerAbi),
			runtimeHeaders: runtimeHeaderHash(runtimeDirectory, context.cacheDirectory),
			inputs: runtime.inputs.map(({ name, digest }) => [name, digest]),
			compiler: toolchain.ccFingerprint,
			compileArguments: compileArguments.map((argument) =>
				argument.replaceAll(repositoryRoot, "<repo>"),
			),
			runtimeFlags: runtime.flags,
			packFlags,
			sanitizerRuntime: sanitizerRuntime?.digest,
			...(options.runtimeCompiler ? { runtimeCompiler: runtimeCompilerDigests() } : {}),
		}),
	);
	phase("identity");

	const store = path.resolve(
		options.store ??
			path.join(maligatorCacheDirectory(undefined, environment), "runtime-packs"),
	);
	const directory = path.join(store, identity);
	const packJson = path.join(directory, "pack.json");
	const includeDirectory = path.join(directory, "include");
	const hit = readHit<LinuxRuntimePack>(packJson, identity, target);
	if (hit !== undefined) {
		phase("verifyHit");
		return { packJson, pack: hit, hit: true, includeDirectory, phasesMs };
	}

	const staging = stagePack(store, identity);
	try {
		const { cc } = context.toolchain.tools;
		const compile = (
			source: string,
			object: string,
			defines: ReadonlyArray<string> = [],
		) =>
			run(
				cc.path,
				toolArguments(cc, [
					...compileArguments,
					...defines,
					"-c",
					path.join(sourceDirectory, source),
					"-o",
					object,
				]),
				context.environment,
			);
		compileShim(context, compile, staging, context.environment, compilerAbi);
		phase("compileShim");
		const runtimeCompiler = options.runtimeCompiler
			? prepareRuntimeCompiler(context, compile, staging, context.environment, options)
			: undefined;
		if (runtimeCompiler) phase("runtimeCompiler");

		const probe = path.join(staging, "probe");
		mkdirSync(probe);
		const libraries = runtime.flags.filter((flag) => flag.startsWith("-l"));
		const system = glibcLink(linkCompiler, libraries, context.environment, probe);
		phase("probeLink");

		const copy = (source: string, folder: string, name = path.basename(source)) => ({
			source,
			relative: path.join(folder, name),
		});
		const copies = [
			...system.startup.map((source) => copy(source, "objects")),
			...runtime.inputs.map(({ name, source }) => copy(source, "lib", name)),
			...system.libraries.map(({ file }) => copy(file, "lib")),
		];
		const relatives = copies.map(({ relative }) => relative);
		if (new Set(relatives).size !== relatives.length)
			throw new Error(`pack inputs share a file name: ${relatives.join(", ")}`);
		const componentFiles = runtimeCompiler ? [runtimeCompiler.archive] : [];
		let objectCount = [...shimFiles, ...componentFiles].reduce(
			(count, file) => count + verifyElfObjects(path.join(staging, file), target),
			0,
		);
		for (const { source, relative } of copies) {
			const file = path.join(staging, relative);
			if (relative === path.join("lib", "libmal_rust.a"))
				copyWithoutEmbeddedBitcode(source, file, target);
			else copyPrivately(source, file, statSync(source).size);
			if (system.libraries.some((library) => library.shared && library.file === source))
				verifyElfSharedLibrary(file, target);
			else objectCount += verifyElfObjects(file, target);
		}
		rmSync(probe, { recursive: true });
		phase("copyInputs");

		const inPack = (sources: ReadonlyArray<string>) =>
			sources.map((source) => copies.find((copy) => copy.source === source)!.relative);
		const linkInputs = [
			...inPack(system.startup),
			...shimFiles,
			...inPack(runtime.inputs.map(({ source }) => source)),
		];
		const libraryFiles = inPack(system.libraries.map(({ file }) => file));
		const sanitizerInputs =
			sanitizerRuntime === undefined ? [] : [path.join("lib", sanitizerRuntime.name)];
		if (sanitizerRuntime !== undefined) {
			const file = path.join(staging, sanitizerInputs[0]!);
			copyPrivately(
				sanitizerRuntime.source,
				file,
				statSync(sanitizerRuntime.source).size,
			);
			objectCount += verifyElfObjects(file, target);
		}
		const pack: PreparedLinuxManifest = {
			schema: PACK_MANIFEST_SCHEMA,
			abiVersion: PACK_ABI_VERSION,
			target,
			identity,
			...packVariant(options, environment),
			linkInputs,
			linkArgs: [
				...packFlags,
				...system.flags,
				...runtimeFlags.filter((flag) => !system.flags.includes(flag)),
				// Keep the sanitizer's interceptors and init sections even if the program
				// itself has no instrumented instructions. Its archive also carries UBSan.
				...(sanitizerRuntime === undefined
					? []
					: [
							"--export-dynamic",
							"--whole-archive",
							{ file: sanitizerInputs[0]! },
							"--no-whole-archive",
						]),
				"--as-needed",
				...libraryFiles.map((file) => ({ file })),
			],
			glibc,
			cpu,
			installers: INSTALLERS.map(({ name }) => name),
			...(runtimeCompiler ? { runtimeCompiler } : {}),
			objectCount,
			files: [...linkInputs, ...sanitizerInputs, ...libraryFiles, ...componentFiles].map(
				(file) => packFile(staging, file),
			),
			inputDigests: Object.fromEntries(
				runtime.inputs.map(({ name, digest }) => [name, digest]),
			),
		};
		publishPack(staging, directory, pack);
		phase("publish");
		return {
			packJson,
			pack: resolvePack(packJson, pack),
			hit: false,
			includeDirectory,
			phasesMs,
		};
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

/** Use the pack's Linux CPU and libc baseline for user C translation units. */
export function linuxPackCompiler(
	target: LinuxPackTarget,
	environment: NodeJS.ProcessEnv,
) {
	return linuxToolchain(target, environment, true).toolchain;
}

/** Compiles a fixture main against the same target and C feature defines as its pack. */
export function compilePackEntry(
	manifest: string,
	source: string,
	output: string,
	extraArguments: ReadonlyArray<string> = [],
): void {
	const pack = readPackManifest(manifest);
	const environment = packEnvironment(
		{
			sanitizer: pack.sanitizer,
			environment: { ...process.env, MAL_PERF_STATS: pack.perfStats ? "1" : "0" },
		},
		pack.target,
	);
	const context = resolveNativeBuildContext({
		runtimeDirectory,
		environment,
		features: {
			evalEnabled: false,
			profileEnabled: pack.profileEnabled,
			realmsEnabled: pack.realmsEnabled === true,
			primordialsLocked: pack.primordials !== "mutable",
		},
		toolchain: isLinuxPackTarget(pack.target)
			? linuxToolchain(pack.target, environment, true).toolchain
			: requireToolchain({
					env: environment,
					cacheDirectory: maligatorCacheDirectory(undefined, environment),
					prebuiltRustTarget: pack.target,
				}),
	});
	const { cc } = context.toolchain.tools;
	run(
		cc.path,
		toolArguments(cc, [
			"-std=c2x",
			...ccExtraFlags(
				context.plan,
				context.environment,
				context.toolchain.platform ?? process.platform,
			),
			...context.features.cDefines,
			...packIncludeArguments,
			"-I",
			path.join(path.dirname(manifest), "include"),
			"-I",
			path.join(runtimeDirectory, "vendor/llhttp/include"),
			...extraArguments,
			"-c",
			source,
			"-o",
			output,
		]),
		context.environment,
	);
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			store: { type: "string" },
			sanitizer: { type: "string", default: "none" },
			primordials: { type: "string", default: "locked" },
			realms: { type: "boolean", default: false },
			"runtime-compiler": { type: "boolean", default: false },
			target: { type: "string", default: "aarch64-apple-darwin" },
			report: { type: "boolean", default: false },
		},
	});
	if (
		values.sanitizer !== "none" &&
		values.sanitizer !== "ubsan" &&
		values.sanitizer !== "asan" &&
		values.sanitizer !== "tsan"
	) {
		throw new Error(`unsupported sanitizer: ${values.sanitizer}`);
	}
	if (values.primordials !== "locked" && values.primordials !== "mutable")
		throw new Error(`unsupported primordials policy: ${values.primordials}`);
	const options: PreparePackOptions = {
		...(values.store === undefined ? {} : { store: values.store }),
		sanitizer: values.sanitizer,
		primordials: values.primordials,
		realmsEnabled: values.realms,
		runtimeCompiler: values["runtime-compiler"],
	};
	const target = values.target;
	if (target !== "aarch64-apple-darwin" && !isLinuxPackTarget(target))
		throw new Error(
			`unsupported target: ${target}; packs target ${PACK_TARGETS.join(" or ")}`,
		);
	const prepared =
		target === "aarch64-apple-darwin"
			? preparePack(options)
			: prepareLinuxPack({ ...options, target });
	if (values.report) {
		process.stderr.write(
			`${JSON.stringify({ hit: prepared.hit, phasesMs: prepared.phasesMs })}\n`,
		);
	}
	process.stdout.write(`${prepared.packJson}\n`);
}
