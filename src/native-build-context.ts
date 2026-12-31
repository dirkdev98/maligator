import { hash } from "node:crypto";
import * as path from "node:path";
import { normalizeNativeFeatures } from "./build-flags.ts";
import type { NativeFeatureInput, NativeFeatureSpec } from "./build-flags.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import type { ClangProfileRequest } from "./native-profile.ts";
import { requireToolchain } from "./toolchain.ts";
import type { Toolchain, ToolExecutable } from "./toolchain.ts";

interface NativeBuildPhaseEvent {
	phase:
		| "runtime"
		| "runtime local build"
		| "runtime C projection"
		| "runtime C object reuse"
		| "runtime C object compile"
		| "runtime C · engine"
		| "runtime C · engine bitcode"
		| "runtime C · host"
		| "runtime C · runtime"
		| "rust"
		| "rust local build";
	durationMs: number;
	subject?: string;
	units?: number;
	bytes?: number;
	cache?: "hit" | "miss";
	path?: string;
}

interface NativeBuildCommandEvent {
	tool: string;
	args: ReadonlyArray<string>;
	cwd?: string;
}

/** Every resolved input shared by the C archives, the Rust archive and their link arguments. */
export interface NativeBuildContext {
	readonly runtimeDirectory: string;
	readonly cacheDirectory: string;
	readonly features: Readonly<NativeFeatureSpec>;
	readonly toolchain: Toolchain;
	readonly runtimeObjectCompiler?: ToolExecutable;
	readonly clangProfile: ClangProfileRequest;
	readonly environment: Readonly<NodeJS.ProcessEnv>;
	readonly environmentFingerprint: string;
	readonly onBuildPhase?: (event: NativeBuildPhaseEvent) => void;
	readonly onCommand?: (event: NativeBuildCommandEvent) => void;
}

export interface NativeBuildContextOptions {
	runtimeDirectory?: string;
	/** Root for all reusable native artifacts. Defaults to the shared user cache. */
	cacheDirectory?: string;
	features?: NativeFeatureInput;
	toolchain?: Toolchain;
	/** The release producer uses Zig's Clang driver for already-preprocessed C. */
	runtimeObjectCompiler?: ToolExecutable;
	/** Rust target triple. Explicit targets are cross-built through Zig. */
	target?: string;
	/** The Clang profile of the runtime's C. Defaults to none. */
	clangProfile?: ClangProfileRequest;
	/** Environment snapshot used for discovery and all native subprocesses. */
	environment?: NodeJS.ProcessEnv;
	onBuildPhase?: (event: NativeBuildPhaseEvent) => void;
	onCommand?: (event: NativeBuildCommandEvent) => void;
}

const BUILD_ENVIRONMENT_NAMES = new Set([
	"AR",
	"ARCHS",
	"CC",
	"CC_KNOWN_WRAPPER_CUSTOM",
	"CFLAGS",
	"CPPFLAGS",
	"CPATH",
	"CRATE_CC_NO_DEFAULTS",
	"CXX",
	"CXXFLAGS",
	"C_INCLUDE_PATH",
	"CPLUS_INCLUDE_PATH",
	"DEVELOPER_DIR",
	"IPHONEOS_DEPLOYMENT_TARGET",
	"LDFLAGS",
	"LD",
	"LIBRARY_PATH",
	"MACOSX_DEPLOYMENT_TARGET",
	"NM",
	"OBJC",
	"PATH",
	"PKG_CONFIG_PATH",
	"RANLIB",
	"RUSTC",
	"RUSTC_WORKSPACE_WRAPPER",
	"RUSTC_WRAPPER",
	"RUSTDOCFLAGS",
	"RUSTFLAGS",
	"RUSTUP_HOME",
	"RUSTUP_TOOLCHAIN",
	"SDKROOT",
	"STRIP",
	"SYSROOT",
	"ZIG",
]);

function isCargoBuildVariable(name: string): boolean {
	return (
		name === "CARGO_BUILD_TARGET" ||
		name === "CARGO_ENCODED_RUSTFLAGS" ||
		name === "CARGO_INCREMENTAL" ||
		name.startsWith("CARGO_PROFILE_") ||
		(name.startsWith("CARGO_TARGET_") && name !== "CARGO_TARGET_DIR")
	);
}

/**
 * npm and npx prepend package-binary directories (every ancestor `node_modules/.bin`
 * and npm's `node-gyp-bin`). They hold JavaScript package shims, never native build
 * tools, so a build launched through npm and one launched by `node` share artifacts.
 */
function nativeSearchPath(value: string): string {
	const npmGypBin = path.join("@npmcli", "run-script", "lib", "node-gyp-bin");
	return [
		...new Set(
			value
				.split(path.delimiter)
				.filter(
					(entry) =>
						!(
							path.basename(entry) === ".bin" &&
							path.basename(path.dirname(entry)) === "node_modules"
						) && !entry.endsWith(npmGypBin),
				),
		),
	].join(path.delimiter);
}

/** Stable projection of build-affecting native variables without unrelated secrets. */
export function nativeBuildEnvironmentFingerprint(env: NodeJS.ProcessEnv): string {
	const filtered = Object.entries(env)
		.filter(
			([name, value]) =>
				value !== undefined &&
				(BUILD_ENVIRONMENT_NAMES.has(name) || isCargoBuildVariable(name)),
		)
		.map(
			([name, value]) =>
				[
					name,
					name === "PATH" && value !== undefined ? nativeSearchPath(value) : value,
				] as const,
		)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return hash("sha256", JSON.stringify(filtered), "hex");
}

function withMacosDeploymentTarget(
	toolchain: Toolchain,
	environment: NodeJS.ProcessEnv,
): Toolchain {
	const version = environment.MACOSX_DEPLOYMENT_TARGET;
	if (
		toolchain.cross !== true ||
		toolchain.platform !== "darwin" ||
		toolchain.zigTarget?.includes(".") ||
		!version
	)
		return toolchain;

	// Zig forwards preprocessed C to Clang, which needs the deployment flag for
	// its unversioned Darwin target to support thread-local storage.
	const flag = `-mmacosx-version-min=${version}`;
	const withFlag = (tool: ToolExecutable): ToolExecutable => ({
		...tool,
		args: [...(tool.args ?? []), flag],
	});
	const fingerprint = (base: string): string =>
		hash("sha256", JSON.stringify([base, flag]), "hex");
	return {
		...toolchain,
		tools: {
			...toolchain.tools,
			cc: withFlag(toolchain.tools.cc),
			cxx: toolchain.tools.cxx === undefined ? undefined : withFlag(toolchain.tools.cxx),
		},
		fingerprint: fingerprint(toolchain.fingerprint),
		ccFingerprint: fingerprint(toolchain.ccFingerprint),
	};
}

/** Resolve native defaults once and freeze the values every build stage consumes. */
export function resolveNativeBuildContext(
	options: NativeBuildContextOptions = {},
): NativeBuildContext {
	const runtimeDirectory = path.resolve(options.runtimeDirectory ?? "runtime");
	const baseEnvironment = options.environment ?? process.env;
	const cacheDirectory = maligatorCacheDirectory(options.cacheDirectory, baseEnvironment);
	const toolchain = withMacosDeploymentTarget(
		options.toolchain ??
			requireToolchain({
				cacheDirectory,
				env: baseEnvironment,
				rustDir: path.join(runtimeDirectory, "rust"),
				target: options.target,
			}),
		baseEnvironment,
	);
	const environment = Object.freeze({
		...baseEnvironment,
		...toolchain.environmentOverrides,
	});
	return Object.freeze({
		runtimeDirectory,
		cacheDirectory,
		features: normalizeNativeFeatures(options.features),
		toolchain,
		runtimeObjectCompiler: options.runtimeObjectCompiler,
		clangProfile: Object.freeze({ ...(options.clangProfile ?? { kind: "none" }) }),
		environment,
		environmentFingerprint: nativeBuildEnvironmentFingerprint(environment),
		onBuildPhase: options.onBuildPhase,
		onCommand: options.onCommand,
	});
}
