import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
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
import { artifactFileDigest, copyPrivately } from "../../../src/artifact-store.ts";
import { ccExtraFlags, sanitizerMode } from "../../../src/build-flags.ts";
import { maligatorCacheDirectory } from "../../../src/cache-root.ts";
import { PACK_ABI_VERSION } from "../../../src/compiler/abi.ts";
import { resolveNativeBuildContext } from "../../../src/native-build-context.ts";
import type {
	NativeBuildContext,
	NativeBuildContextOptions,
} from "../../../src/native-build-context.ts";
import { runNativeCommand, runNativeCommands } from "../../../src/native-command.ts";
import { RELEASE_MACOS_VERSION } from "../../../src/prebuilt-runtime.ts";
import { ensureNativeArtifacts, runtimeHeaderHash } from "../../../src/runtime-build.ts";
import type { NativeArtifacts } from "../../../src/runtime-build.ts";
import { toolArguments } from "../../../src/toolchain.ts";
import { repositoryRoot } from "../manifest.ts";
import { archiveMemberSegments, verifyMachObjects } from "./mach-objects.ts";

/**
 * Everything an application link needs from a prepared runtime pack.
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
	readonly objectCount: number;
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
}

export interface PreparedPack {
	readonly packJson: string;
	readonly pack: RuntimePack;
	readonly hit: boolean;
	/** The pack's copy of `mal_poc.h`, for C test applications. */
	readonly includeDirectory: string;
	/**
	 * Flags that compiled the pack's own objects. A C fixture that reaches runtime
	 * internals compiles with them so its structure layouts match the archives.
	 */
	readonly fixtureCompileArguments: ReadonlyArray<string>;
	readonly phasesMs: Readonly<Record<string, number>>;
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

function packEnvironment(options: PreparePackOptions): NodeJS.ProcessEnv {
	const environment = { ...(options.environment ?? process.env) };
	const sanitizer = options.sanitizer ?? "none";
	environment.MAL_UBSAN = sanitizer === "ubsan" ? "1" : "0";
	environment.MAL_ASAN = "0";
	environment.MAL_TSAN = "0";
	// R06 targets the oldest supported release, not the host's. Clang, rustc and the
	// `cc` crate all read this, and it is part of the runtime artifacts' identity.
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
 * the crate's own objects. `strip` relinks every object it rewrites, so the members
 * go through it in parallel batches and the others keep their bytes. Returns the
 * archive's object count.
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
	const stripped = members
		.filter(({ segments }) => segments.has("__LLVM") || segments.has("__DWARF"))
		.map(({ name }) => name);
	copyPrivately(source, destination, statSync(source).size);
	if (stripped.length === 0) return members.length;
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
			toolArguments(ar, ["x", source, ...stripped]),
			options,
		);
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
			toolArguments(ar, ["rs", destination, ...stripped]),
			options,
		);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	return members.length;
}

function readHit(packJson: string, identity: string): RuntimePack | undefined {
	if (!existsSync(packJson)) return undefined;
	const pack = JSON.parse(readFileSync(packJson, "utf8")) as RuntimePack;
	if (
		pack.abiVersion !== PACK_ABI_VERSION ||
		pack.target !== "aarch64-apple-darwin" ||
		pack.identity !== identity ||
		!Number.isSafeInteger(pack.objectCount)
	)
		return undefined;
	return pack.linkInputs.every((input) => existsSync(input)) ? pack : undefined;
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
	const environment = packEnvironment(options);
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
	const artifacts = ensureNativeArtifacts(context);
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
		...["src", "src/host", "src/runtime", "rust/include"].flatMap((directory) => [
			"-I",
			path.join(runtimeDirectory, directory),
		]),
	];
	const sources = ["mal_poc.h", "pack_main.c", "pack_image.c"];
	const identity = sha256(
		JSON.stringify({
			schema: PACK_SCHEMA,
			target: "aarch64-apple-darwin",
			sources: sources.map((name) => [
				name,
				sha256(readFileSync(path.join(sourceDirectory, name))),
			]),
			runtimeHeaders: runtimeHeaderHash(runtimeDirectory, context.cacheDirectory),
			inputs: inputs.map(({ name, digest }) => [name, digest]),
			compiler: context.toolchain.ccFingerprint,
			compileArguments: compileArgumentsFor(RELEASE_MACOS_VERSION).map((argument) =>
				argument.replaceAll(repositoryRoot, "<repo>"),
			),
			runtimeFlags: runtime.flags,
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
	const hit = readHit(packJson, identity);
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

	mkdirSync(store, { recursive: true });
	const staging = mkdtempSync(path.join(store, `.staging-${identity.slice(0, 12)}-`));
	try {
		for (const subdirectory of ["include", "lib", "objects"])
			mkdirSync(path.join(staging, subdirectory));
		writeFileSync(
			path.join(staging, "include", "mal_poc.h"),
			readFileSync(path.join(sourceDirectory, "mal_poc.h")),
		);
		const compile = (source: string, object: string) =>
			run(
				cc.path,
				toolArguments(cc, [
					...compileArguments,
					"-c",
					path.join(sourceDirectory, source),
					"-o",
					object,
				]),
				environment,
			);
		compile("pack_main.c", path.join(staging, "objects", "pack_main.o"));
		// An application that defines its own `mal_runtime_image` never loads this member.
		const imageObject = path.join(staging, "pack_image.o");
		compile("pack_image.c", imageObject);
		const ar = context.toolchain.tools.ar;
		run(
			ar.path,
			toolArguments(ar, [
				"rcs",
				path.join(staging, "lib", "libmal_poc_image.a"),
				imageObject,
			]),
			environment,
		);
		rmSync(imageObject);
		phase("compileShim");

		let objectCount =
			verifyMachObjects(path.join(staging, "objects", "pack_main.o")) +
			verifyMachObjects(path.join(staging, "lib", "libmal_poc_image.a"));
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
		const pack: RuntimePack = {
			abiVersion: PACK_ABI_VERSION,
			target: "aarch64-apple-darwin",
			identity,
			linkInputs: [
				path.join(directory, "objects", "pack_main.o"),
				path.join(libraries, "libmal_poc_image.a"),
				...inputs.map(({ name }) => path.join(libraries, name)),
			],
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
				...(sanitizer === "ubsan" ? ["-rpath", libraries] : []),
				"-lSystem",
			],
			minimumOs,
			sdk,
			objectCount,
		};
		writeFileSync(
			path.join(staging, "pack.json"),
			`${JSON.stringify(pack, null, "\t")}\n`,
		);
		try {
			renameSync(staging, directory);
		} catch (error) {
			// A concurrent preparation of the same identity published first.
			if (readHit(packJson, identity) === undefined) throw error;
		}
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

if (import.meta.main) {
	const { values } = parseArgs({
		options: {
			store: { type: "string" },
			sanitizer: { type: "string", default: "none" },
			report: { type: "boolean", default: false },
		},
	});
	if (values.sanitizer !== "none" && values.sanitizer !== "ubsan") {
		throw new Error(`unsupported sanitizer: ${values.sanitizer}`);
	}
	const prepared = preparePack({
		...(values.store === undefined ? {} : { store: values.store }),
		sanitizer: values.sanitizer,
	});
	if (values.report) {
		process.stderr.write(
			`${JSON.stringify({ hit: prepared.hit, phasesMs: prepared.phasesMs })}\n`,
		);
	}
	process.stdout.write(`${prepared.packJson}\n`);
}
