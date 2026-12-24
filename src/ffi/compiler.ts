import { existsSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { APPLE_TOOLS_MISSING, appleDeveloperDirectory, macosSdk } from "../apple-sdk.ts";
import { sanitizerMode } from "../build-flags.ts";
import { reserveZigLocalCache } from "../cache-management.ts";
import { maligatorCacheDirectory } from "../cache-root.ts";
import type { PackTarget } from "../driver/pack.ts";
import { linuxCompilerArguments, RELEASE_MACOS_VERSION } from "../runtime-target.ts";
import { PINNED_ZIG_VERSION, pinnedZigDownload } from "../toolchain-fetch.ts";
import {
	APPLE_TOOL_SELECTION,
	clangMajorVersion,
	inspectExecutable,
	nativeRustTarget,
	rememberInspection,
	resolvePathExecutable,
} from "../toolchain.ts";
import type { ToolExecutable } from "../toolchain.ts";
import { FfiError } from "./ffi-error.ts";

/** What compiles C for one target: the header extraction, the bindings and C sources. */
export interface BindingCompiler {
	/** Its arguments select the target. */
	readonly tool: ToolExecutable;
	readonly environment: NodeJS.ProcessEnv;
	readonly platform: "darwin" | "linux";
	/** Whether the target is another machine, whose libraries pkg-config doesn't know. */
	readonly cross: boolean;
	/** The macOS SDK, whose libraries a link takes. */
	readonly sdk?: string;
	/** Where a Linux machine keeps the C libraries it installed. */
	readonly system?: SystemDirectories;
}

/**
 * The directories that a Linux distribution's own compiler and linker search, in their
 * order. pkg-config leaves them out of its answers, and Zig searches none of them.
 */
export interface SystemDirectories {
	readonly include: ReadonlyArray<string>;
	readonly library: ReadonlyArray<string>;
}

function systemDirectories(target: PackTarget): SystemDirectories {
	const triplet = `${target.split("-")[0]}-linux-gnu`;
	return {
		include: [`/usr/include/${triplet}`, "/usr/include"],
		library: [
			`/usr/lib/${triplet}`,
			`/lib/${triplet}`,
			"/usr/lib64",
			"/lib64",
			"/usr/lib",
			"/lib",
		],
	};
}

/**
 * The compiler for C libraries in programs for `target`: a Mac's own Clang and SDK for
 * macOS, and the pinned Zig for Linux, whose glibc baseline is the runtime's.
 * Once it was found, no process starts to find it again until its files change.
 */
export function bindingCompiler(
	target: PackTarget,
	environment: NodeJS.ProcessEnv,
): BindingCompiler {
	const cross = target !== nativeRustTarget(process.platform, process.arch);
	return target === "aarch64-apple-darwin"
		? { ...appleCompiler(environment), cross }
		: { ...zigCompiler(target, environment), cross, system: systemDirectories(target) };
}

function appleCompiler(environment: NodeJS.ProcessEnv): Omit<BindingCompiler, "cross"> {
	if (process.platform !== "darwin")
		throw new FfiError(
			"C libraries in a macOS program compile with Apple's SDK; build this target on a Mac",
		);
	const requested = environment.CC?.trim();
	const candidates = requested ? [requested] : ["cc", "clang"];
	const searchPath = environment.PATH ?? "";
	const files = candidates.flatMap((name) =>
		name.includes(path.sep)
			? [path.resolve(name)]
			: searchPath
					.split(path.delimiter)
					.map((directory) => path.resolve(directory || ".", name)),
	);
	const { value } = rememberInspection(
		maligatorCacheDirectory(undefined, environment),
		[
			"apple-binding-compiler",
			files,
			...["DEVELOPER_DIR", "SDKROOT", "TOOLCHAINS"].map(
				(name) => environment[name] ?? null,
			),
		],
		() => {
			const developer = appleDeveloperDirectory(environment);
			if (developer === undefined) throw new FfiError(APPLE_TOOLS_MISSING);
			for (const file of files) {
				const tool = inspectExecutable(file, "", process.cwd(), environment);
				if (tool === undefined || clangMajorVersion(tool.version) === undefined) continue;
				const sdk = macosSdk(environment).path;
				return {
					value: { tool, sdk },
					inputs: [
						...files,
						tool.path,
						compilerProgram(tool),
						APPLE_TOOL_SELECTION,
						// What `xcode-select` picks by itself, without a selection.
						"/Applications/Xcode.app/Contents/Developer",
						"/Library/Developer/CommandLineTools",
						developer,
						sdk,
						path.join(sdk, "SDKSettings.json"),
					],
				};
			}
			throw new FfiError(
				requested
					? `C libraries compile with Clang, and CC names ${requested}; set CC to a Clang compiler`
					: "C libraries compile with Clang, and PATH has none; add /usr/bin to PATH or set CC to a Clang compiler",
			);
		},
	);
	return {
		tool: {
			...value.tool,
			args: [
				"-arch",
				"arm64",
				"-isysroot",
				value.sdk,
				`-mmacosx-version-min=${RELEASE_MACOS_VERSION}`,
			],
		},
		environment,
		platform: "darwin",
		sdk: value.sdk,
	};
}

function zigCompiler(
	target: PackTarget,
	environment: NodeJS.ProcessEnv,
): Omit<BindingCompiler, "cross"> {
	const cache = maligatorCacheDirectory(undefined, environment);
	const zig = pinnedZig(target, environment, cache);
	const local = environment.ZIG_LOCAL_CACHE_DIR ?? path.join(cache, "zig", "local");
	reserveZigLocalCache(cache, local);
	return {
		tool: {
			path: zig,
			version: `zig cc ${PINNED_ZIG_VERSION}`,
			args: linuxCompilerArguments(target, sanitizerMode(environment)),
		},
		environment: {
			...environment,
			ZIG_GLOBAL_CACHE_DIR:
				environment.ZIG_GLOBAL_CACHE_DIR ?? path.join(cache, "zig", "global"),
			ZIG_LOCAL_CACHE_DIR: local,
		},
		platform: "linux",
	};
}

function pinnedZig(
	target: PackTarget,
	environment: NodeJS.ProcessEnv,
	cache: string,
): string {
	const requested = environment.ZIG?.trim();
	if (!requested) {
		// Its directory only ever holds the release whose digest was checked.
		const zig = pinnedZigDownload(process.platform, process.arch, cache)?.executable;
		if (zig !== undefined && existsSync(zig)) return zig;
		throw new FfiError(
			`C libraries in a program for ${target} compile with Zig ${PINNED_ZIG_VERSION}; run 'maligator ffi setup' to download it`,
		);
	}
	const file = requested.includes(path.sep)
		? path.resolve(requested)
		: resolvePathExecutable(requested, environment.PATH);
	const { value: version } = rememberInspection(
		cache,
		["zig-binding-compiler", file],
		() => ({
			value: inspectExecutable(file, "", process.cwd(), environment, ["version"])
				?.version,
			inputs: [file, ...(existsSync(file) ? [realpathSync(file)] : [])],
		}),
	);
	if (version !== PINNED_ZIG_VERSION)
		throw new FfiError(
			`C libraries in a program for ${target} compile with Zig ${PINNED_ZIG_VERSION}, and ZIG names ${version === undefined ? "no working Zig" : `version ${version}`}; unset ZIG and run 'maligator ffi setup'`,
		);
	return file;
}

/** The program that compiles, which a shim such as `/usr/bin/cc` stands in front of. */
function compilerProgram(tool: ToolExecutable): string {
	const installed =
		tool.installedDir === undefined ? undefined : path.join(tool.installedDir, "clang");
	return installed !== undefined && existsSync(installed) ? installed : tool.path;
}

/** Tells a compiler from every other one, for what it made in an earlier process. */
export function compilerKey(tool: ToolExecutable) {
	const { size, mtimeMs } = statSync(compilerProgram(tool));
	const { path: file, version, args = [] } = tool;
	return { path: file, version, args, size, mtimeMs };
}
