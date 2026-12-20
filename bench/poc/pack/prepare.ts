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
import {
	artifactFileDigest,
	artifactIdentity,
	copyPrivately,
} from "../../../src/artifact-store.ts";
import { ccExtraFlags, sanitizerMode } from "../../../src/build-flags.ts";
import { maligatorCacheDirectory } from "../../../src/cache-root.ts";
import { PACK_ABI_VERSION } from "../../../src/compiler/abi.ts";
import { INSTALLERS } from "../../../src/driver/image/installers.ts";
import { packFile, verifyPackFiles } from "../../../src/driver/pack.ts";
import type { PackFile } from "../../../src/driver/pack.ts";
import { resolveNativeBuildContext } from "../../../src/native-build-context.ts";
import type {
	NativeBuildContext,
	NativeBuildContextOptions,
} from "../../../src/native-build-context.ts";
import { runNativeCommand, runNativeCommands } from "../../../src/native-command.ts";
import {
	PREBUILT_RUNTIME_CC_FLAGS,
	prebuiltRuntimeTarget,
	RELEASE_MACOS_VERSION,
} from "../../../src/prebuilt-runtime.ts";
import { ensureNativeArtifacts, runtimeHeaderHash } from "../../../src/runtime-build.ts";
import type { NativeArtifacts, RuntimeJobPolicy } from "../../../src/runtime-build.ts";
import { PINNED_ZIG_VERSION, pinnedZigDownload } from "../../../src/toolchain-fetch.ts";
import { requireToolchain, toolArguments } from "../../../src/toolchain.ts";
import type { Toolchain } from "../../../src/toolchain.ts";
import { repositoryRoot } from "../manifest.ts";
import { archiveMembers } from "./archive.ts";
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

/**
 * A Darwin arm64 pack: everything an application link needs from it.
 * An application links with Apple `ld` as `ld -o <out> <objects> <linkInputs>
 * <linkArgs>`. Inputs are absolute paths inside the content-addressed pack directory;
 * the default image is an archive member, so `-all_load` must not be added.
 */
export interface RuntimePack {
	readonly abiVersion: typeof PACK_ABI_VERSION;
	readonly target: "aarch64-apple-darwin";
	readonly identity: string;
	readonly linkInputs: ReadonlyArray<string>;
	readonly linkArgs: ReadonlyArray<string>;
	readonly minimumOs: string;
	readonly sdk: { readonly version: string; readonly path: string };
	/** Every installer `libmal_poc_installers.a` carries a row for, by name. */
	readonly installers: ReadonlyArray<string>;
	readonly objectCount: number;
	readonly files: ReadonlyArray<PackFile>;
	/** The SHA-256 of each runtime input the identity covers, before the pack copied it. */
	readonly inputDigests: Readonly<Record<string, string>>;
}

export const LINUX_PACK_TARGET = "x86_64-unknown-linux-gnu";

/**
 * Link flags of the pack itself. The runtime archives carry DWARF that would make
 * up most of an ELF executable's bytes. Apple's ld leaves DWARF in the objects, but
 * records a debug map naming every function of an object that has it, which the Rust
 * members `copyStripped` cannot strip would grow; `-S` leaves that map out.
 */
const LINUX_PACK_LINK_FLAGS = ["--strip-debug"];
const DARWIN_PACK_LINK_FLAGS = ["-S"];

/**
 * An x86-64 Linux pack, linked with `ld.lld` as `ld.lld -o <out> <objects>
 * <linkInputs> <linkArgs>`. The link arguments select the loader and end with
 * glibc's link stubs, which follow `--as-needed` so that only the libraries a
 * definition comes from become dependencies; they are files in the pack too.
 */
export interface LinuxRuntimePack {
	readonly abiVersion: typeof PACK_ABI_VERSION;
	readonly target: typeof LINUX_PACK_TARGET;
	readonly identity: string;
	readonly linkInputs: ReadonlyArray<string>;
	readonly linkArgs: ReadonlyArray<string>;
	/** The oldest glibc the executable loads on, the release whose stubs it links. */
	readonly glibc: string;
	/** The `-march` CPU baseline of every object in the pack. */
	readonly cpu: string;
	/** Every installer `libmal_poc_installers.a` carries a row for, by name. */
	readonly installers: ReadonlyArray<string>;
	readonly objectCount: number;
	readonly files: ReadonlyArray<PackFile>;
	/** The SHA-256 of each runtime input the identity covers, before the pack copied it. */
	readonly inputDigests: Readonly<Record<string, string>>;
}

export type PackSanitizer = "none" | "ubsan";

export interface PreparePackOptions {
	/** Directory holding one subdirectory per pack identity. */
	readonly store?: string;
	readonly sanitizer?: PackSanitizer;
	readonly environment?: NodeJS.ProcessEnv;
	readonly onBuildPhase?: NativeBuildContextOptions["onBuildPhase"];
	readonly onCommand?: NativeBuildContextOptions["onCommand"];
	readonly onCommandResource?: NativeBuildContextOptions["onCommandResource"];
	/** How a cold runtime build divides its jobs; only the job-policy comparison sets it. */
	readonly jobPolicy?: RuntimeJobPolicy;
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

const PACK_SCHEMA = `maligator-poc-runtime-pack-${PACK_ABI_VERSION}-machine-objects`;
const sourceDirectory = path.join(import.meta.dirname, "src");
const runtimeDirectory = path.join(repositoryRoot, "runtime");
// The pack's runtime matches the PoC target: no eval, no realms, locked primordials.
const packFeatures = {
	evalEnabled: false,
	realmsEnabled: false,
	primordialsLocked: true,
};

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
		} else if (argument.startsWith("-l")) {
			flags.push(argument);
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

function packEnvironment(
	options: PreparePackOptions,
	target: RuntimePack["target"] | LinuxRuntimePack["target"],
): NodeJS.ProcessEnv {
	const environment = { ...(options.environment ?? process.env) };
	const sanitizer = options.sanitizer ?? "none";
	environment.MAL_UBSAN = sanitizer === "ubsan" ? "1" : "0";
	environment.MAL_ASAN = "0";
	environment.MAL_TSAN = "0";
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
		const pack = JSON.parse(readFileSync(packJson, "utf8")) as Pack;
		if (
			pack.abiVersion !== PACK_ABI_VERSION ||
			pack.target !== target ||
			pack.identity !== identity ||
			!Number.isSafeInteger(pack.objectCount) ||
			!Array.isArray(pack.files)
		)
			throw new Error(`${packJson}: not a manifest this preparation writes`);
		verifyPackFiles(packJson, pack);
		const owned = `${directory}${path.sep}`;
		const listed = new Set(pack.files.map((file) => file.path));
		const unlisted = pack.linkArgs.find(
			(argument) =>
				argument.startsWith(owned) &&
				!listed.has(argument) &&
				statSync(argument, { throwIfNoEntry: false })?.isFile() === true,
		);
		if (unlisted !== undefined)
			throw new Error(`${packJson}: link argument ${unlisted} has no recorded digest`);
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

const installerSources = [
	...INSTALLERS.map(({ name }) => ({ name, source: `installers/${name}.c` })),
	{ name: undefined, source: "installers/host.c" },
];
const packSources = [
	"mal_poc.h",
	"pack_installers.h",
	"pack_main.c",
	"pack_image.c",
	"pack_default_installers.c",
	...installerSources.map(({ source }) => source),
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
	...["archive.ts", "elf-objects.ts", "glibc-link.ts", "mach-objects.ts"].map((name) =>
		path.join(import.meta.dirname, name),
	),
	path.join(repositoryRoot, "src", "driver", "pack.ts"),
	path.join(repositoryRoot, "src", "driver", "image", "installers.ts"),
];

function recipeDigests(): Array<[string, string]> {
	return recipeModules.map((file) => [
		path.relative(repositoryRoot, file),
		sha256(readFileSync(file)),
	]);
}

/** Records `files`, paths in the published `directory`, from their staged copies. */
function stagedFiles(
	staging: string,
	directory: string,
	files: ReadonlyArray<string>,
): Array<PackFile> {
	return files.map((file) =>
		packFile(file, path.join(staging, path.relative(directory, file))),
	);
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
): void {
	const { ar } = context.toolchain.tools;
	compile("pack_main.c", path.join(staging, "objects", "pack_main.o"));
	const archive = (name: string, members: ReadonlyArray<[string, string, string[]?]>) => {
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
		["pack_default_installers.c", "pack_default_installers.o"],
	]);
	archive(
		"libmal_poc_installers.a",
		installerSources.map(({ name, source }) => [
			source,
			`installer_${path.basename(source, ".c")}.o`,
			name === undefined ? [] : [`-DMAL_POC_INSTALLER=${name}`],
		]),
	);
}

const shimFiles = [
	path.join("objects", "pack_main.o"),
	path.join("lib", "libmal_poc_image.a"),
	path.join("lib", "libmal_poc_installers.a"),
];

/** Publishes a staged pack under its identity, unless a concurrent preparation did. */
function publishPack<Pack extends RuntimePack | LinuxRuntimePack>(
	staging: string,
	directory: string,
	pack: Pack,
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
		throw new Error("the PoC runtime pack targets Darwin arm64 only");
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
	const context = resolveNativeBuildContext({
		runtimeDirectory,
		environment,
		features: packFeatures,
		onBuildPhase: options.onBuildPhase,
		onCommand: options.onCommand,
		measureCommandResources: options.onCommandResource !== undefined,
		onCommandResource: options.onCommandResource,
	});
	const artifacts = ensureNativeArtifacts(context, false, options.jobPolicy);
	phase("runtimeArtifacts");

	const sdk = {
		version: run(
			"/usr/bin/xcrun",
			["--sdk", "macosx", "--show-sdk-version"],
			environment,
		),
		path: run("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-path"], environment),
	};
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
		"libclang_rt.osx.a",
		...(sanitizer === "ubsan" ? ["libclang_rt.ubsan_osx_dynamic.dylib"] : []),
	].map((name) => {
		const source = path.join(clangLibraries, name);
		return { name, source, digest: artifactFileDigest(source) };
	});
	const inputs = [...runtime.inputs, ...toolchainInputs];
	const compileArgumentsFor = (minimumOs: string) => [
		"-std=c2x",
		...ccExtraFlags(context.plan, environment, "darwin"),
		...context.features.cDefines,
		`-mmacosx-version-min=${minimumOs}`,
		`-ffile-prefix-map=${repositoryRoot}=.`,
		...packIncludeArguments,
	];
	const identity = sha256(
		JSON.stringify({
			schema: PACK_SCHEMA,
			target: "aarch64-apple-darwin",
			sources: packSourceDigests(),
			recipe: recipeDigests(),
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
		}),
	);
	phase("identity");

	const store = path.resolve(
		options.store ??
			path.join(maligatorCacheDirectory(undefined, environment), "poc-runtime-packs"),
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
		compileShim(context, compile, staging, environment);
		phase("compileShim");

		let objectCount = shimFiles.reduce(
			(count, file) => count + verifyMachObjects(path.join(staging, file)),
			0,
		);
		for (const input of inputs) {
			const file = path.join(staging, "lib", input.name);
			let originalObjectCount: number | undefined;
			if (
				input.name === "libclang_rt.osx.a" &&
				run("/usr/bin/lipo", ["-archs", input.source], environment) !== "arm64"
			) {
				// Xcode ships a universal archive, while the pack exposes a single target ABI.
				run(
					"/usr/bin/lipo",
					["-thin", "arm64", input.source, "-output", file],
					environment,
				);
			} else if (input.name === "libmal_rust.a") {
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

		const libraries = path.join(directory, "lib");
		const linkInputs = [
			...shimFiles.map((file) => path.join(directory, file)),
			...inputs.map(({ name }) => path.join(libraries, name)),
		];
		const pack: RuntimePack = {
			abiVersion: PACK_ABI_VERSION,
			target: "aarch64-apple-darwin",
			identity,
			linkInputs,
			linkArgs: [
				"-arch",
				"arm64",
				"-platform_version",
				"macos",
				minimumOs,
				sdk.version,
				"-syslibroot",
				sdk.path,
				...runtime.flags,
				...DARWIN_PACK_LINK_FLAGS,
				...(sanitizer === "ubsan" ? ["-rpath", libraries] : []),
				"-lSystem",
			],
			minimumOs,
			sdk,
			installers: INSTALLERS.map(({ name }) => name),
			objectCount,
			files: stagedFiles(staging, directory, linkInputs),
			inputDigests: Object.fromEntries(inputs.map(({ name, digest }) => [name, digest])),
		};
		publishPack(staging, directory, pack);
		phase("publish");
		return {
			packJson,
			pack,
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
function linuxRuntimeFlags(flags: ReadonlyArray<string>): Array<string> {
	const kept = flags.filter(
		(flag) =>
			!flag.startsWith("-l") && flag !== "--start-group" && flag !== "--end-group",
	);
	const unknown = kept.find((flag) => flag !== "--gc-sections");
	if (unknown !== undefined)
		throw new Error(
			`runtime link flag ${unknown} has no ${LINUX_PACK_TARGET} pack equivalent`,
		);
	return kept;
}

/**
 * The cross toolchain of the release runtime archives for `target`: Zig's versioned
 * glibc target and baseline CPU, and Zig's Clang for the already preprocessed units,
 * since Clang rejects Zig's target syntax.
 */
function linuxToolchain(environment: NodeJS.ProcessEnv): {
	toolchain: Toolchain;
	runtimeObjectCompiler: Toolchain["tools"]["cc"];
} {
	const release = prebuiltRuntimeTarget(LINUX_PACK_TARGET);
	const base = requireToolchain({
		target: LINUX_PACK_TARGET,
		env: environment,
		rustDir: path.join(runtimeDirectory, "rust"),
		cacheDirectory: maligatorCacheDirectory(undefined, environment),
	});
	if (base.tools.zig?.version !== PINNED_ZIG_VERSION)
		throw new Error(
			`the ${LINUX_PACK_TARGET} pack requires Zig ${PINNED_ZIG_VERSION}; set ZIG to its executable`,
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
				cc: { ...baseCc, args: cc },
				cxx: { ...baseCxx, args: cxx },
			},
			fingerprint: artifactIdentity({ base: base.fingerprint, cc, cxx, object }),
			ccFingerprint: artifactIdentity({ base: base.ccFingerprint, cc, object }),
		},
		runtimeObjectCompiler: { ...baseCc, args: object },
	};
}

/**
 * Prepares the x86-64 Linux pack from the current checkout, or reuses the one whose
 * identity matches. Every object compiles like the release runtime archives, for the
 * release's glibc and baseline CPU, on any host the pinned Zig runs on. The startup
 * object, C++ runtime, compiler-rt and glibc stubs are the ones Zig's driver links,
 * copied into the pack, so linking needs only `ld.lld`.
 */
export function prepareLinuxPack(options: PreparePackOptions = {}): PreparedLinuxPack {
	if ((options.sanitizer ?? "none") !== "none")
		throw new Error(`the ${LINUX_PACK_TARGET} pack has no sanitizer variant`);
	const phasesMs: Record<string, number> = {};
	let lap = performance.now();
	const phase = (name: string) => {
		const now = performance.now();
		phasesMs[name] = now - lap;
		lap = now;
	};
	const environment = packEnvironment(options, LINUX_PACK_TARGET);
	// A Zig on PATH may be another release than the one the runtime archives pin.
	const pinnedZig = pinnedZigDownload(
		process.platform,
		process.arch,
		maligatorCacheDirectory(undefined, environment),
	)?.executable;
	if (!environment.ZIG && pinnedZig !== undefined && existsSync(pinnedZig))
		environment.ZIG = pinnedZig;
	const { toolchain, runtimeObjectCompiler } = linuxToolchain(environment);
	const context = resolveNativeBuildContext({
		runtimeDirectory,
		environment,
		toolchain,
		runtimeObjectCompiler,
		features: packFeatures,
		onBuildPhase: options.onBuildPhase,
		onCommand: options.onCommand,
		measureCommandResources: options.onCommandResource !== undefined,
		onCommandResource: options.onCommandResource,
	});
	const artifacts = ensureNativeArtifacts(context, false, options.jobPolicy);
	phase("runtimeArtifacts");

	const release = prebuiltRuntimeTarget(LINUX_PACK_TARGET);
	const glibc = release.abi.replace(/^glibc\./, "");
	const cpu = release.clangCpu.replace(/^-march=/, "");
	const runtime = runtimeLinkPlan(artifacts);
	const runtimeFlags = linuxRuntimeFlags(runtime.flags);
	const compileArguments = [
		"-std=c2x",
		...ccExtraFlags(context.plan, environment, "linux"),
		...context.features.cDefines,
		`-ffile-prefix-map=${repositoryRoot}=.`,
		...packIncludeArguments,
	];
	// Zig's driver chooses the glibc link from its version and the runtime's `-l`
	// flags, both keyed here, so preparation asks it only on a miss.
	const identity = sha256(
		JSON.stringify({
			schema: PACK_SCHEMA,
			target: LINUX_PACK_TARGET,
			glibc,
			cpu,
			sources: packSourceDigests(),
			recipe: recipeDigests(),
			runtimeHeaders: runtimeHeaderHash(runtimeDirectory, context.cacheDirectory),
			inputs: runtime.inputs.map(({ name, digest }) => [name, digest]),
			compiler: toolchain.ccFingerprint,
			compileArguments: compileArguments.map((argument) =>
				argument.replaceAll(repositoryRoot, "<repo>"),
			),
			runtimeFlags: runtime.flags,
			packFlags: LINUX_PACK_LINK_FLAGS,
		}),
	);
	phase("identity");

	const store = path.resolve(
		options.store ??
			path.join(maligatorCacheDirectory(undefined, environment), "poc-runtime-packs"),
	);
	const directory = path.join(store, identity);
	const packJson = path.join(directory, "pack.json");
	const includeDirectory = path.join(directory, "include");
	const hit = readHit<LinuxRuntimePack>(packJson, identity, LINUX_PACK_TARGET);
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
		compileShim(context, compile, staging, context.environment);
		phase("compileShim");

		const probe = path.join(staging, "probe");
		mkdirSync(probe);
		const libraries = runtime.flags.filter((flag) => flag.startsWith("-l"));
		const system = glibcLink(cc, libraries, context.environment, probe);
		phase("probeLink");

		const copy = (source: string, folder: string, name = path.basename(source)) => ({
			source,
			relative: path.join(folder, name),
		});
		const copies = [
			...system.startup.map((source) => copy(source, "objects")),
			...runtime.inputs.map(({ name, source }) => copy(source, "lib", name)),
			...system.archives.map((source) => copy(source, "lib")),
			...system.sharedLibraries.map((source) => copy(source, "lib")),
		];
		const relatives = copies.map(({ relative }) => relative);
		if (new Set(relatives).size !== relatives.length)
			throw new Error(`pack inputs share a file name: ${relatives.join(", ")}`);
		let objectCount = shimFiles.reduce(
			(count, file) => count + verifyElfObjects(path.join(staging, file)),
			0,
		);
		for (const { source, relative } of copies) {
			const file = path.join(staging, relative);
			if (relative === path.join("lib", "libmal_rust.a"))
				copyWithoutEmbeddedBitcode(source, file);
			else copyPrivately(source, file, statSync(source).size);
			if (system.sharedLibraries.includes(source)) verifyElfSharedLibrary(file);
			else objectCount += verifyElfObjects(file);
		}
		rmSync(probe, { recursive: true });
		phase("copyInputs");

		const inPack = (sources: ReadonlyArray<string>) =>
			sources.map((source) => copies.find((copy) => copy.source === source)!.relative);
		const linkInputs = [
			...inPack(system.startup).map((file) => path.join(directory, file)),
			...shimFiles.map((file) => path.join(directory, file)),
			...inPack(runtime.inputs.map(({ source }) => source)).map((file) =>
				path.join(directory, file),
			),
			...inPack(system.archives).map((file) => path.join(directory, file)),
		];
		const stubs = inPack(system.sharedLibraries).map((file) =>
			path.join(directory, file),
		);
		const pack: LinuxRuntimePack = {
			abiVersion: PACK_ABI_VERSION,
			target: LINUX_PACK_TARGET,
			identity,
			linkInputs,
			linkArgs: [
				...LINUX_PACK_LINK_FLAGS,
				...system.flags,
				...runtimeFlags.filter((flag) => !system.flags.includes(flag)),
				"--as-needed",
				...stubs,
			],
			glibc,
			cpu,
			installers: INSTALLERS.map(({ name }) => name),
			objectCount,
			files: stagedFiles(staging, directory, [...linkInputs, ...stubs]),
			inputDigests: Object.fromEntries(
				runtime.inputs.map(({ name, digest }) => [name, digest]),
			),
		};
		publishPack(staging, directory, pack);
		phase("publish");
		return { packJson, pack, hit: false, includeDirectory, phasesMs };
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			store: { type: "string" },
			sanitizer: { type: "string", default: "none" },
			target: { type: "string", default: "aarch64-apple-darwin" },
			report: { type: "boolean", default: false },
		},
	});
	if (values.sanitizer !== "none" && values.sanitizer !== "ubsan") {
		throw new Error(`unsupported sanitizer: ${values.sanitizer}`);
	}
	const options: PreparePackOptions = {
		...(values.store === undefined ? {} : { store: values.store }),
		sanitizer: values.sanitizer,
	};
	if (values.target !== "aarch64-apple-darwin" && values.target !== LINUX_PACK_TARGET)
		throw new Error(
			`unsupported target: ${values.target}; packs target aarch64-apple-darwin or ${LINUX_PACK_TARGET}`,
		);
	const prepared =
		values.target === LINUX_PACK_TARGET
			? prepareLinuxPack(options)
			: preparePack(options);
	if (values.report) {
		process.stderr.write(
			`${JSON.stringify({ hit: prepared.hit, phasesMs: prepared.phasesMs })}\n`,
		);
	}
	process.stdout.write(`${prepared.packJson}\n`);
}
