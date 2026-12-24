import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { appleDeveloperDirectory } from "./apple-sdk.ts";
import { reserveZigLocalCache } from "./cache-management.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import { pinnedZigDownload } from "./toolchain-fetch.ts";

const TOOLCHAIN_IDENTITY_SCHEMA = 2;
const PROBE_CACHE_SCHEMA = 4;
const INSPECTION_SCHEMA = 8;
/** The environment that selects tools or changes what they report. */
const INSPECTION_ENVIRONMENT = [
	"PATH",
	"CC",
	"CXX",
	"ZIG",
	"ZIG_GLOBAL_CACHE_DIR",
	"ZIG_LOCAL_CACHE_DIR",
	"HOME",
	"RUSTUP_HOME",
	"RUSTUP_TOOLCHAIN",
	"CARGO_HOME",
	"DEVELOPER_DIR",
	"SDKROOT",
];
const C2X_FLAGS = ["-std=c2x", "-Werror=implicit-function-declaration"];
const CXX_LINK_CANDIDATES = [["-lc++"], ["-lstdc++"]];

function sectionGcLinkFlags(platform: NodeJS.Platform): Array<string> {
	return platform === "darwin" ? ["-Wl,-dead_strip"] : ["-Wl,--gc-sections"];
}

export interface ToolExecutable {
	path: string;
	version: string;
	/** Arguments selecting a subcommand/target before invocation-specific arguments. */
	args?: Array<string>;
	/** Where a clang driver reports its installation, which a shim like /usr/bin/cc hides. */
	installedDir?: string;
}

interface ToolchainTools {
	cc: ToolExecutable;
	cxx?: ToolExecutable;
	ar: ToolExecutable;
	rustup?: ToolExecutable;
	cargo?: ToolExecutable;
	rustc?: ToolExecutable;
	strip?: ToolExecutable;
	zig?: ToolExecutable;
	/** Converts the runtime's text profile into the indexed format `cc` reads. */
	profdata?: ToolExecutable;
}

interface ToolchainProbes {
	c2x: boolean;
	cxxLink: boolean;
	cxxLinkArgs: Array<string>;
	/**
	 * Linker flags that drop unreferenced sections. The Rust archive carries every
	 * feature, so each link relies on them to keep only what C code reaches.
	 */
	sectionGcLinkArgs: Array<string>;
}

interface ToolchainIssue {
	tool: string;
	message: string;
	required: boolean;
}

export interface Toolchain {
	tools: ToolchainTools;
	target: string;
	rustTarget: string;
	/** Target operating system; defaults to the host. */
	platform?: NodeJS.Platform;
	/** Whether the C/C++ stages are driven by Zig for an explicit target. */
	cross?: boolean;
	zigTarget?: string;
	/** Build-process environment required by the selected driver. */
	environmentOverrides?: Readonly<NodeJS.ProcessEnv>;
	probes: ToolchainProbes;
	/** Identity of every selected tool, for probes, links and other whole-toolchain products. */
	fingerprint: string;
	/**
	 * Identity of the C compiler for `target`. C objects key on it instead of
	 * `fingerprint`, so toolchains that differ only in their C++, archive, Rust or
	 * link tools share compiled objects.
	 */
	ccFingerprint: string;
	cacheHit: boolean;
}

type ToolchainWithRust = Toolchain & {
	tools: Required<Pick<ToolchainTools, "rustup" | "cargo" | "rustc">>;
};

export interface ToolchainReport {
	tools: Partial<ToolchainTools>;
	target?: string;
	rustTarget?: string;
	platform?: NodeJS.Platform;
	cross?: boolean;
	zigTarget?: string;
	probes?: ToolchainProbes;
	fingerprint?: string;
	cacheHit: boolean;
	issues: Array<ToolchainIssue>;
	toolchain?: Toolchain;
	/** The Rust release `rust-toolchain.toml` pins for the runtime's Rust sources. */
	rustToolchain?: string;
}

interface InspectToolchainOptions {
	rootDir?: string;
	cacheDirectory?: string;
	rustDir?: string;
	env?: NodeJS.ProcessEnv;
	platform?: NodeJS.Platform;
	arch?: string;
	/** Whether the toolchain builds the runtime, which takes C++ and Rust. Defaults to true. */
	buildsRuntime?: boolean;
	/** Rust target triple. Explicit targets are cross-built through Zig. */
	target?: string;
}

interface ZigCrossTarget {
	rustTarget: string;
	zigTarget: string;
	platform: "darwin" | "linux";
	arch: "arm64" | "x64";
}

const ZIG_CROSS_TARGETS: Record<string, Omit<ZigCrossTarget, "rustTarget">> = {
	"aarch64-apple-darwin": {
		zigTarget: "aarch64-macos",
		platform: "darwin",
		arch: "arm64",
	},
	"aarch64-unknown-linux-gnu": {
		zigTarget: "aarch64-linux-gnu",
		platform: "linux",
		arch: "arm64",
	},
	"x86_64-unknown-linux-gnu": {
		zigTarget: "x86_64-linux-gnu",
		platform: "linux",
		arch: "x64",
	},
};

const SUPPORTED_ZIG_CROSS_TARGETS = Object.freeze(Object.keys(ZIG_CROSS_TARGETS).sort());

export function nativeRustTarget(
	platform: NodeJS.Platform,
	arch: string,
): string | undefined {
	return SUPPORTED_ZIG_CROSS_TARGETS.find((triple) => {
		const target = ZIG_CROSS_TARGETS[triple]!;
		return target.platform === platform && target.arch === arch;
	});
}

export function resolveZigCrossTarget(rustTarget: string): ZigCrossTarget {
	const target = ZIG_CROSS_TARGETS[rustTarget];
	if (target === undefined) {
		throw new Error(
			`unsupported cross-build target '${rustTarget}'; supported targets: ${SUPPORTED_ZIG_CROSS_TARGETS.join(", ")}`,
		);
	}
	return { rustTarget, ...target };
}

/** Prefix a tool's fixed subcommand/target arguments. */
export function toolArguments(tool: ToolExecutable, args: Array<string>): Array<string> {
	return [...(tool.args ?? []), ...args];
}

/** Resolve the sources and headers distributed with the selected Zig toolchain. */
export function zigLibraryDirectory(
	zig: ToolExecutable,
	environment: NodeJS.ProcessEnv,
	cwd: string,
): string {
	const output = execFileSync(zig.path, toolArguments(zig, ["env"]), {
		cwd,
		env: environment,
		encoding: "utf8",
	});
	const directory = /^\s*\.lib_dir = ("(?:[^"\\]|\\.)*"),$/m.exec(output)?.[1];
	if (directory === undefined)
		throw new Error("Zig did not report its library directory");
	return path.resolve(cwd, JSON.parse(directory) as string);
}

/** Human-readable executable plus its fixed subcommand/target arguments. */
export function formatToolCommand(tool: ToolExecutable): string {
	return [tool.path, ...(tool.args ?? [])].join(" ");
}

export interface WasmToolchain {
	target: "wasm32-wasip1";
	sdkVersion: "34.0";
	platform: "wasi";
	arch: "wasm32";
	tools: {
		cc: ToolExecutable;
		ar: ToolExecutable;
		cargo: ToolExecutable;
		rustc: ToolExecutable;
	};
	fingerprint: string;
}

/** Reactor builds have no native-host, executable, or C++ capability probes. */
export function requireWasmToolchain(rootDir: string, env = process.env): WasmToolchain {
	const rustDir = path.join(rootDir, "runtime/rust");
	const searchPath = env.PATH ?? "";
	const sdk = env.WASI_SDK_PATH?.trim();
	if (!sdk)
		throw new Error(
			"Wasm builds require WASI SDK 34.0; set WASI_SDK_PATH to its directory",
		);
	const sdkRoot = path.resolve(rootDir, sdk);
	const cc = inspectExecutable(path.join(sdkRoot, "bin/clang"), searchPath, rootDir, env);
	const ar = inspectExecutable(
		path.join(sdkRoot, "bin/llvm-ar"),
		searchPath,
		rootDir,
		env,
	);
	if (cc === undefined || ar === undefined)
		throw new Error("WASI_SDK_PATH must contain bin/clang and bin/llvm-ar");
	// LLVM 23 fixes quadratic reachability storage in the Wasm irreducible-control-flow pass.
	if (Number(/clang version (\d+)/.exec(cc.version)?.[1] ?? 0) < 23)
		throw new Error("Wasm builds require LLVM 23 or newer from WASI SDK 34.0");
	const sdkMetadata = readFileSync(path.join(sdkRoot, "VERSION"), "utf8");
	// The shipped Explorer notices cover the runtime libraries in this SDK release.
	if (firstLine(sdkMetadata) !== "34.0")
		throw new Error("Wasm builds require the pinned WASI SDK 34.0 release");
	cc.args = [
		"--target=wasm32-wasip1",
		`--sysroot=${path.join(sdkRoot, "share/wasi-sysroot")}`,
	];
	const rustup = inspectExecutable("rustup", searchPath, rustDir, env);
	if (rustup === undefined) throw new Error("Wasm builds require rustup on PATH");
	const cargo = selectedRustTool(rustup, "cargo", rustDir, env);
	const rustc = selectedRustTool(rustup, "rustc", rustDir, env);
	if (cargo === undefined || rustc === undefined)
		throw new Error("Install the toolchain selected by runtime/rust/rust-toolchain.toml");
	if (!rustTargetInstalled(rustc, "wasm32-wasip1", rustDir, env)) {
		throw new Error(
			"Missing Rust Wasm target. Run: (cd runtime/rust && rustup target add wasm32-wasip1)",
		);
	}
	const tools = { cc, ar, cargo, rustc };
	return {
		target: "wasm32-wasip1",
		sdkVersion: "34.0",
		platform: "wasi",
		arch: "wasm32",
		tools,
		fingerprint: hash(
			"sha256",
			JSON.stringify({
				schema: 2,
				target: "wasm32-wasip1",
				sdkMetadata,
				tools: Object.values(tools).map((tool) =>
					executableIdentity(tool, maligatorCacheDirectory()),
				),
			}),
			"hex",
		),
	};
}

interface CachedProbes {
	schema: number;
	fingerprint: string;
	probes: ToolchainProbes;
}

interface CommandResult {
	ok: boolean;
	stdout: string;
	stderr: string;
}

function isCachedProbes(value: unknown, fingerprint: string): value is CachedProbes {
	if (typeof value !== "object" || value === null) return false;
	const cached = value as Partial<CachedProbes>;
	const probes = cached.probes as Partial<ToolchainProbes> | undefined;
	return (
		cached.schema === PROBE_CACHE_SCHEMA &&
		cached.fingerprint === fingerprint &&
		probes !== undefined &&
		typeof probes.c2x === "boolean" &&
		typeof probes.cxxLink === "boolean" &&
		Array.isArray(probes.cxxLinkArgs) &&
		probes.cxxLinkArgs.every((item) => typeof item === "string") &&
		Array.isArray(probes.sectionGcLinkArgs) &&
		probes.sectionGcLinkArgs.every((item) => typeof item === "string")
	);
}

function requiredProbesPass(probes: ToolchainProbes, buildsRuntime: boolean): boolean {
	return probes.c2x && (!buildsRuntime || probes.cxxLink);
}

class ToolchainError extends Error {
	report: ToolchainReport;

	constructor(report: ToolchainReport, platform: NodeJS.Platform = process.platform) {
		super(formatToolchainReport(report, platform));
		Object.defineProperty(this, "name", { value: "ToolchainError", configurable: true });
		this.report = report;
	}
}

function run(
	executable: string,
	args: Array<string>,
	options: { cwd?: string; env: NodeJS.ProcessEnv },
): CommandResult {
	try {
		const stdout = execFileSync(executable, args, {
			cwd: options.cwd,
			env: options.env,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, stdout, stderr: "" };
	} catch (error) {
		const result = error as { message?: string; stderr?: string; stdout?: string };
		return {
			ok: false,
			stdout: result.stdout ?? "",
			stderr: result.stderr ?? result.message ?? "",
		};
	}
}

function resolveExecutable(
	name: string,
	searchPath: string,
	cwd: string,
): string | undefined {
	const candidates = name.includes(path.sep)
		? [path.resolve(cwd, name)]
		: searchPath
				.split(path.delimiter)
				.map((directory) => path.join(directory || ".", name));
	for (const candidate of candidates) {
		try {
			const stats = statSync(candidate);
			if (stats.isFile() && (stats.mode & 0o111) !== 0) return realpathSync(candidate);
		} catch {
			// Continue through PATH.
		}
	}
	return undefined;
}

/** Major version from a clang `--version` banner; other compilers return undefined. */
export function clangMajorVersion(banner: string): string | undefined {
	return /\bclang version (\d+)/.exec(banner)?.[1];
}

/** Resolve an executable from exactly the supplied PATH. */
export function resolvePathExecutable(
	name: string,
	searchPath = process.env.PATH ?? "",
): string {
	for (const directory of searchPath.split(path.delimiter)) {
		const candidate = path.join(directory || ".", name);
		try {
			const stats = statSync(candidate);
			if (stats.isFile() && (stats.mode & 0o111) !== 0) return candidate;
		} catch {
			// Continue through PATH.
		}
	}
	throw new Error(`required executable '${name}' was not found on PATH`);
}

function firstLine(value: string): string {
	return value.trim().split(/\r?\n/, 1)[0] ?? "unknown version";
}

export function inspectExecutable(
	name: string,
	searchPath: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	versionArgs = ["--version"],
	allowUnknownVersion = false,
): ToolExecutable | undefined {
	const executable = resolveExecutable(name, searchPath, cwd);
	if (executable === undefined) return undefined;
	const result = run(executable, versionArgs, { cwd, env });
	if (!result.ok && !allowUnknownVersion) return undefined;
	const installedDir = result.ok
		? /^InstalledDir: (.+)$/m.exec(result.stdout || result.stderr)?.[1]?.trim()
		: undefined;
	return {
		path: executable,
		version: result.ok
			? firstLine(result.stdout || result.stderr)
			: "version unavailable",
		...(installedDir === undefined ? {} : { installedDir }),
	};
}

function selectedRustTool(
	rustup: ToolExecutable,
	name: "cargo" | "rustc",
	rustDir: string,
	env: NodeJS.ProcessEnv,
): ToolExecutable | undefined {
	const selected = run(rustup.path, toolArguments(rustup, ["which", name]), {
		cwd: rustDir,
		env,
	});
	if (!selected.ok) return undefined;
	const selectedPath = selected.stdout.trim();
	if (!selectedPath) return undefined;
	return inspectExecutable(selectedPath, env.PATH ?? "", rustDir, env);
}

// Hosted CI installs toolchains per job, so inode and mtime cannot identify a tool
// across runs; its content can, and the stat tuple only memoizes that digest.
function executableIdentity(tool: ToolExecutable, cacheDirectory: string): object {
	const resolved = realpathSync(tool.path);
	return {
		path: resolved,
		version: tool.version,
		args: tool.args ?? [],
		digest: executableDigest(resolved, cacheDirectory),
	};
}

function executableDigest(file: string, cacheDirectory: string): string {
	const stats = statSync(file);
	const directory = path.join(cacheDirectory, "toolchains", "executables");
	const memo = path.join(
		directory,
		hash(
			"sha256",
			JSON.stringify([file, stats.dev, stats.ino, stats.size, stats.mtimeMs]),
			"hex",
		),
	);
	try {
		const cached = readFileSync(memo, "utf8");
		if (/^[0-9a-f]{64}$/.test(cached)) return cached;
	} catch {
		// A missing or damaged memo only costs rehashing the executable.
	}
	const digest = hash("sha256", readFileSync(file), "hex");
	try {
		mkdirSync(directory, { recursive: true });
		const temporary = `${memo}.${String(process.pid)}.tmp`;
		writeFileSync(temporary, digest);
		renameSync(temporary, memo);
	} catch {
		// An unwritable cache keeps the identity exact; later resolutions rehash.
	}
	return digest;
}

function fingerprintFor(
	tools: ToolchainTools,
	target: string,
	rustTarget: string,
	platform: NodeJS.Platform,
	arch: string,
	cacheDirectory: string,
): string {
	const testedFlags = {
		c2x: C2X_FLAGS,
		cxxLink: tools.cxx === undefined ? [] : CXX_LINK_CANDIDATES,
		sectionGc: sectionGcLinkFlags(platform),
	};
	const identities = Object.fromEntries(
		Object.entries(tools)
			.filter((entry): entry is [string, ToolExecutable] => entry[1] !== undefined)
			.map(([name, tool]) => [name, executableIdentity(tool, cacheDirectory)]),
	);
	return hash(
		"sha256",
		JSON.stringify({
			schema: TOOLCHAIN_IDENTITY_SCHEMA,
			platform,
			arch,
			target,
			rustTarget,
			testedFlags,
			identities,
		}),
		"hex",
	);
}

function ccFingerprintFor(
	cc: ToolExecutable,
	target: string,
	platform: NodeJS.Platform,
	arch: string,
	cacheDirectory: string,
): string {
	return hash(
		"sha256",
		JSON.stringify({
			schema: TOOLCHAIN_IDENTITY_SCHEMA,
			platform,
			arch,
			target,
			cc: executableIdentity(cc, cacheDirectory),
		}),
		"hex",
	);
}

function compile(
	cc: ToolExecutable,
	args: Array<string>,
	cwd: string,
	env: NodeJS.ProcessEnv,
): boolean {
	return run(cc.path, toolArguments(cc, args), { cwd, env }).ok;
}

/**
 * The `llvm-profdata` of the selected clang's LLVM release, which for Zig is the release
 * Zig bundles. A compiler rejects indexed profiles in a newer format than its own, so
 * a tool from another release is skipped.
 */
function inspectProfdata(
	cc: ToolExecutable,
	clangMajor: string,
	searchPath: string,
	rootDir: string,
	env: NodeJS.ProcessEnv,
): ToolExecutable | undefined {
	const driverPath = [cc.installedDir, path.dirname(cc.path), searchPath]
		.filter((directory) => directory !== undefined)
		.join(path.delimiter);
	for (const name of [`llvm-profdata-${clangMajor}`, "llvm-profdata"]) {
		const executable = resolveExecutable(name, driverPath, rootDir);
		if (executable === undefined) continue;
		const result = run(executable, ["--version"], { cwd: rootDir, env });
		const version = /\bLLVM version (\d+)[\w.-]*/.exec(result.stdout);
		if (result.ok && version?.[1] === clangMajor)
			return { path: executable, version: version[0] };
	}
	return undefined;
}

function selectProfdata(
	cc: ToolExecutable,
	clangMajor: string,
	searchPath: string,
	rootDir: string,
	env: NodeJS.ProcessEnv,
	tools: Partial<ToolchainTools>,
	issues: Array<ToolchainIssue>,
): void {
	const profdata = inspectProfdata(cc, clangMajor, searchPath, rootDir, env);
	if (profdata === undefined)
		addMissingIssue(
			issues,
			"profdata",
			`llvm-profdata ${clangMajor} was not found; runtime packs compile without their trained profile`,
			false,
		);
	else tools.profdata = profdata;
}

function probeCapabilities(
	tools: ToolchainTools,
	probeDir: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): ToolchainProbes {
	// The runtime relies on real C23, not just the __STDC_VERSION__ stamp: the
	// bool/true/false keywords with no <stdbool.h> (defaults.h), nullptr, and
	// #embed (the eval component inlines the baked compiler). GCC 12 accepts
	// -std=c2x and sets __STDC_VERSION__ to 202000L but supports none of these, so
	// probe the features themselves or the macro would green-light a compiler the
	// build then fails on deep inside the runtime archive.
	writeFileSync(path.join(probeDir, "c2x-embed.bin"), "mal");
	writeFileSync(
		path.join(probeDir, "main.c"),
		[
			"#if !defined(__STDC_VERSION__) || __STDC_VERSION__ < 202000L",
			"#error C2x required",
			"#endif",
			"static const unsigned char mal_probe_embed[] = {",
			'#embed "c2x-embed.bin"',
			"};",
			"int main(void) {",
			"  bool ok = true;",
			"  ok = false;",
			"  void *p = nullptr;",
			"  __builtin_assume(p == nullptr);",
			"  return (ok && p == nullptr && sizeof(mal_probe_embed) == 3) ? 0 : 1;",
			"}",
			"",
		].join("\n"),
	);
	const link = (args: Array<string>) => compile(tools.cc, args, probeDir, env);
	const c2x = link([...C2X_FLAGS, "main.c", "-o", "c2x-probe"]);

	let cxxLink = false;
	let cxxLinkArgs: Array<string> = [];
	if (tools.cxx !== undefined) {
		writeFileSync(
			path.join(probeDir, "cxx.cc"),
			'#include <string>\nextern "C" int mal_cxx_probe(void) { return std::string("maligator").size(); }\n',
		);
		writeFileSync(
			path.join(probeDir, "cxx-main.c"),
			"int mal_cxx_probe(void); int main(void) { return mal_cxx_probe(); }\n",
		);
		const cxxObject = compile(tools.cxx, ["-c", "cxx.cc", "-o", "cxx.o"], probeDir, env);
		for (const args of CXX_LINK_CANDIDATES) {
			if (
				cxxObject &&
				link([...C2X_FLAGS, "cxx-main.c", "cxx.o", ...args, "-o", "cxx-probe"])
			) {
				cxxLink = true;
				cxxLinkArgs = args;
				break;
			}
		}
	}

	const sectionGcLinkArgs = sectionGcLinkFlags(platform);
	const sectionGc =
		c2x && link([...C2X_FLAGS, "main.c", ...sectionGcLinkArgs, "-o", "section-gc-probe"]);

	return {
		c2x,
		cxxLink,
		cxxLinkArgs,
		sectionGcLinkArgs: sectionGc ? sectionGcLinkArgs : [],
	};
}

function rustHostTarget(
	rustc: ToolExecutable,
	rustDir: string,
	env: NodeJS.ProcessEnv,
): string | undefined {
	const result = run(rustc.path, toolArguments(rustc, ["-vV"]), { cwd: rustDir, env });
	if (!result.ok) return undefined;
	return /^host:\s*(.+)$/m.exec(result.stdout)?.[1];
}

function rustTargetInstalled(
	rustc: ToolExecutable,
	rustTarget: string,
	rustDir: string,
	env: NodeJS.ProcessEnv,
): boolean {
	const result = run(
		rustc.path,
		toolArguments(rustc, ["--print", "target-libdir", "--target", rustTarget]),
		{ cwd: rustDir, env },
	);
	if (!result.ok) return false;
	const targetLibDir = result.stdout.trim();
	if (!targetLibDir) return false;
	try {
		return statSync(targetLibDir).isDirectory();
	} catch {
		return false;
	}
}

function addMissingIssue(
	issues: Array<ToolchainIssue>,
	tool: string,
	detail: string,
	required = true,
): void {
	issues.push({ tool, message: detail, required });
}

function pinnedRustToolchain(rustDir: string): string | undefined {
	try {
		const pin = readFileSync(path.join(rustDir, "rust-toolchain.toml"), "utf8");
		return /^channel = "([^"]+)"$/m.exec(pin)?.[1];
	} catch {
		return undefined;
	}
}

function inspectRustTools(
	tools: Partial<ToolchainTools>,
	issues: Array<ToolchainIssue>,
	searchPath: string,
	rustDir: string,
	env: NodeJS.ProcessEnv,
): void {
	const rustup = inspectExecutable("rustup", searchPath, rustDir, env);
	if (rustup === undefined) {
		addMissingIssue(issues, "rustup", "rustup was not found on PATH");
	} else {
		tools.rustup = rustup;
		const cargo = selectedRustTool(rustup, "cargo", rustDir, env);
		const rustc = selectedRustTool(rustup, "rustc", rustDir, env);
		if (cargo === undefined) {
			addMissingIssue(
				issues,
				"cargo",
				"rustup could not select cargo for runtime/rust/rust-toolchain.toml",
			);
		} else tools.cargo = cargo;
		if (rustc === undefined) {
			addMissingIssue(
				issues,
				"rustc",
				"rustup could not select rustc for runtime/rust/rust-toolchain.toml",
			);
		} else tools.rustc = rustc;
	}
}

function toolchainCacheDirectory(
	options: InspectToolchainOptions,
	rootDir: string,
): string {
	return options.cacheDirectory === undefined && options.rootDir !== undefined
		? path.join(rootDir, ".cache", "maligator-test")
		: maligatorCacheDirectory(options.cacheDirectory, options.env);
}

export function inspectToolchain(options: InspectToolchainOptions = {}): ToolchainReport {
	const rootDir = path.resolve(options.rootDir ?? process.cwd());
	const cacheDirectory = toolchainCacheDirectory(options, rootDir);
	const rustDir = path.resolve(options.rustDir ?? path.join(rootDir, "runtime/rust"));
	let env = options.env ?? process.env;
	const searchPath = env.PATH ?? "";
	const hostPlatform = options.platform ?? process.platform;
	const hostArch = options.arch ?? process.arch;
	const buildsRuntime = options.buildsRuntime ?? true;
	const issues: Array<ToolchainIssue> = [];
	const tools: Partial<ToolchainTools> = {
		cc: undefined,
		cxx: undefined,
		ar: undefined,
		rustup: undefined,
		cargo: undefined,
		rustc: undefined,
		strip: undefined,
		zig: undefined,
		profdata: undefined,
	};
	let crossTarget: ZigCrossTarget | undefined;
	if (options.target !== undefined) {
		try {
			crossTarget = resolveZigCrossTarget(options.target);
		} catch (error) {
			addMissingIssue(
				issues,
				"target",
				error instanceof Error ? error.message : String(error),
			);
			return { tools, cacheHit: false, issues, cross: true };
		}
	}
	const platform = crossTarget?.platform ?? hostPlatform;
	const arch = crossTarget?.arch ?? hostArch;
	const zigCacheRoot = path.join(cacheDirectory, "zig");
	const environmentOverrides: NodeJS.ProcessEnv =
		crossTarget === undefined
			? {}
			: {
					ZIG_GLOBAL_CACHE_DIR:
						env.ZIG_GLOBAL_CACHE_DIR ?? path.join(zigCacheRoot, "global"),
					ZIG_LOCAL_CACHE_DIR:
						env.ZIG_LOCAL_CACHE_DIR ?? path.join(zigCacheRoot, "local"),
				};
	if (crossTarget !== undefined) env = { ...env, ...environmentOverrides };

	// Pack preparation accepts only the pinned release, which PATH may shadow.
	const pinnedZig = pinnedZigDownload(hostPlatform, hostArch, cacheDirectory)?.executable;
	const zig = inspectExecutable(
		env.ZIG?.trim() ||
			(pinnedZig !== undefined && existsSync(pinnedZig) ? pinnedZig : "zig"),
		searchPath,
		rootDir,
		env,
		["version"],
	);
	if (zig !== undefined) tools.zig = zig;

	if (crossTarget !== undefined) {
		if (zig === undefined) {
			addMissingIssue(
				issues,
				"zig",
				env.ZIG
					? `ZIG points to an unavailable executable: ${env.ZIG}`
					: "Zig was not found on PATH (required for cross-builds)",
			);
		} else {
			reserveZigLocalCache(cacheDirectory, environmentOverrides.ZIG_LOCAL_CACHE_DIR);
			tools.cc = {
				path: zig.path,
				version: `zig cc ${zig.version}`,
				args: ["cc", "-target", crossTarget.zigTarget],
			};
			tools.cxx = {
				path: zig.path,
				version: `zig c++ ${zig.version}`,
				args: ["c++", "-target", crossTarget.zigTarget],
			};
			tools.ar = { path: zig.path, version: `zig ar ${zig.version}`, args: ["ar"] };
			// Ask the selected cross compiler: Zig 0.17.1's `zig cc --version` without a
			// target also writes an empty a.o into its working directory, the project.
			const zigClang = run(tools.cc.path, toolArguments(tools.cc, ["--version"]), {
				cwd: rootDir,
				env,
			});
			const clangMajor = zigClang.ok ? clangMajorVersion(zigClang.stdout) : undefined;
			if (clangMajor !== undefined)
				selectProfdata(tools.cc, clangMajor, searchPath, rootDir, env, tools, issues);
		}
	} else {
		let appleDeveloperTools: boolean | undefined;
		const inspectNativeTool = (name: string, allowUnknownVersion = false) => {
			const file = resolveExecutable(name, searchPath, rootDir);
			if (file === undefined) return undefined;
			if (hostPlatform === "darwin" && path.dirname(file) === "/usr/bin") {
				// Apple tool shims can open the Command Line Tools install dialog.
				appleDeveloperTools ??= appleDeveloperDirectory(env) !== undefined;
				if (!appleDeveloperTools) return undefined;
			}
			return inspectExecutable(
				file,
				searchPath,
				rootDir,
				env,
				["--version"],
				allowUnknownVersion,
			);
		};
		const ccName = env.CC?.trim() || "cc";
		const cc = inspectNativeTool(ccName);
		if (cc === undefined) {
			addMissingIssue(
				issues,
				"cc",
				env.CC
					? `CC points to an unavailable compiler: ${env.CC}`
					: "a C compiler was not found on PATH",
			);
		} else tools.cc = cc;

		const cxxName = env.CXX?.trim() || "c++";
		tools.cxx = inspectNativeTool(cxxName);

		const clangMajor = clangMajorVersion(cc?.version ?? "");
		const llvmAr =
			platform === "linux" && clangMajor !== undefined
				? inspectNativeTool(`llvm-ar-${clangMajor}`)
				: undefined;
		const ar = llvmAr ?? inspectNativeTool("ar", true);
		if (ar === undefined)
			addMissingIssue(issues, "ar", "a static archive tool was not found on PATH");
		else tools.ar = ar;

		const strip = inspectNativeTool("strip", true);
		if (strip === undefined)
			addMissingIssue(
				issues,
				"strip",
				"strip, which prepares the runtime's archives, was not found on PATH",
				buildsRuntime,
			);
		else tools.strip = strip;

		if (cc !== undefined && clangMajor !== undefined)
			selectProfdata(cc, clangMajor, searchPath, rootDir, env, tools, issues);
	}

	const cc = tools.cc;
	const ccTargetResult =
		cc === undefined
			? undefined
			: run(cc.path, toolArguments(cc, ["-dumpmachine"]), { cwd: rootDir, env });
	const target =
		ccTargetResult?.ok && ccTargetResult.stdout.trim()
			? ccTargetResult.stdout.trim()
			: (crossTarget?.zigTarget ?? `${arch}-${platform}`);
	if (tools.cxx === undefined && crossTarget === undefined && buildsRuntime)
		addMissingIssue(
			issues,
			"cxx",
			env.CXX
				? `CXX points to an unavailable compiler: ${env.CXX}`
				: "a C++ compiler was not found on PATH (required by the URL runtime)",
		);

	if (buildsRuntime) inspectRustTools(tools, issues, searchPath, rustDir, env);
	const rustTarget =
		crossTarget?.rustTarget ??
		(tools.rustc === undefined
			? nativeRustTarget(platform, arch)
			: rustHostTarget(tools.rustc, rustDir, env)) ??
		"unknown";

	const report: ToolchainReport = {
		tools,
		cacheHit: false,
		issues,
		platform,
		target,
		rustTarget,
		rustToolchain: pinnedRustToolchain(rustDir),
		cross: crossTarget !== undefined,
		...(crossTarget === undefined ? {} : { zigTarget: crossTarget.zigTarget }),
	};
	if (
		crossTarget !== undefined &&
		tools.rustc !== undefined &&
		!rustTargetInstalled(tools.rustc, crossTarget.rustTarget, rustDir, env)
	) {
		addMissingIssue(
			issues,
			"rust-target",
			`Rust standard library target '${crossTarget.rustTarget}' is not installed`,
		);
	}
	if (cc === undefined || tools.ar === undefined) return report;

	const completeTools: ToolchainTools = { ...tools, cc, ar: tools.ar };

	const fingerprint = fingerprintFor(
		completeTools,
		target,
		rustTarget,
		platform,
		arch,
		cacheDirectory,
	);
	report.fingerprint = fingerprint;
	const cacheDir = path.join(cacheDirectory, "toolchains");
	// Older Maligator versions can probe the same tools without replacing this result.
	const cachePath = path.join(cacheDir, `${fingerprint}-v${PROBE_CACHE_SCHEMA}.json`);
	let probes: ToolchainProbes | undefined;
	try {
		const cached: unknown = JSON.parse(readFileSync(cachePath, "utf-8"));
		if (
			isCachedProbes(cached, fingerprint) &&
			requiredProbesPass(cached.probes, buildsRuntime)
		) {
			probes = cached.probes;
			report.cacheHit = true;
		}
	} catch {
		// A miss or malformed cache entry is replaced after probing.
	}
	if (probes === undefined) {
		mkdirSync(cacheDir, { recursive: true });
		const probeDir = mkdtempSync(path.join(cacheDir, "probe-"));
		try {
			probes = probeCapabilities(completeTools, probeDir, env, platform);
			if (requiredProbesPass(probes, buildsRuntime)) {
				writeFileSync(
					cachePath,
					`${JSON.stringify({ schema: PROBE_CACHE_SCHEMA, fingerprint, probes } satisfies CachedProbes, null, 2)}\n`,
				);
			}
		} finally {
			rmSync(probeDir, { recursive: true, force: true });
		}
	}
	report.probes = probes;
	if (!probes.c2x)
		addMissingIssue(issues, "cc", "the selected C compiler cannot compile and link C2x");
	if (buildsRuntime && !probes.cxxLink) {
		addMissingIssue(
			issues,
			"cxx",
			"the selected C/C++ toolchain cannot link the required C++ runtime",
		);
	}
	if (issues.some((issue) => issue.required)) return report;

	const toolchain: Toolchain = {
		tools: completeTools,
		target,
		rustTarget,
		platform,
		cross: crossTarget !== undefined,
		...(crossTarget === undefined ? {} : { zigTarget: crossTarget.zigTarget }),
		...(crossTarget === undefined ? {} : { environmentOverrides }),
		probes,
		fingerprint,
		ccFingerprint: ccFingerprintFor(
			completeTools.cc,
			target,
			platform,
			arch,
			cacheDirectory,
		),
		cacheHit: report.cacheHit,
	};
	report.toolchain = toolchain;
	return report;
}

interface InspectionMemo<Value> {
	readonly key: string;
	readonly inputs: ReadonlyArray<readonly [file: string, identity: string | null]>;
	readonly value: Value;
}

function fileIdentity(file: string): string | null {
	try {
		const stats = lstatSync(file);
		return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
	} catch {
		return null;
	}
}

/**
 * Reuses what `inspect` found in an earlier process while each of its `inputs`, which
 * may name files that weren't there, keeps its identity. A result without inputs is
 * found again every time.
 */
export function rememberInspection<Value>(
	cacheDirectory: string,
	request: ReadonlyArray<unknown>,
	inspect: () => { value: Value; inputs?: ReadonlyArray<string> },
): { value: Value; hit: boolean } {
	const key = hash("sha256", JSON.stringify([INSPECTION_SCHEMA, request]), "hex");
	const memoPath = path.join(cacheDirectory, "toolchains", "inspections", `${key}.json`);
	try {
		const memo = JSON.parse(readFileSync(memoPath, "utf-8")) as InspectionMemo<Value>;
		if (
			memo.key === key &&
			memo.inputs.every(([file, identity]) => fileIdentity(file) === identity)
		)
			return { value: memo.value, hit: true };
	} catch {
		// A missing or damaged memo only costs a fresh inspection.
	}
	const { value, inputs } = inspect();
	if (inputs === undefined) return { value, hit: false };
	try {
		mkdirSync(path.dirname(memoPath), { recursive: true });
		const temporary = `${memoPath}.${String(process.pid)}.tmp`;
		const memo: InspectionMemo<Value> = {
			key,
			inputs: inputs.map((file) => [file, fileIdentity(file)]),
			value,
		};
		writeFileSync(temporary, `${JSON.stringify(memo)}\n`);
		renameSync(temporary, memoPath);
	} catch {
		// An unwritable cache keeps resolution exact; the next command inspects again.
	}
	return { value, hit: false };
}

/** Which of its installations Apple's compiler shims and `xcrun` dispatch to. */
export const APPLE_TOOL_SELECTION = "/var/db/xcode_select_link";

/**
 * The files whose identities decide what an inspection reports: the selected
 * executables, the PATH directories that could shadow them, what rustup selects
 * by, and the developer directory Apple's compiler shims dispatch through.
 */
function inspectionInputs(
	toolchain: Toolchain,
	rustDir: string,
	env: NodeJS.ProcessEnv,
	pinnedZig: string | undefined,
): Array<string> {
	const tools = Object.values(toolchain.tools).filter(
		(tool): tool is ToolExecutable => tool !== undefined,
	);
	const rustupHome = env.RUSTUP_HOME ?? path.join(env.HOME ?? homedir(), ".rustup");
	const toolchainFiles: Array<string> = [];
	for (let directory = rustDir; ; directory = path.dirname(directory)) {
		toolchainFiles.push(
			path.join(directory, "rust-toolchain.toml"),
			path.join(directory, "rust-toolchain"),
		);
		if (path.dirname(directory) === directory) break;
	}
	return [
		...new Set([
			...tools.map((tool) => tool.path),
			...tools.flatMap((tool) =>
				tool.installedDir === undefined ? [] : [path.join(tool.installedDir, "clang")],
			),
			...(env.PATH ?? "")
				.split(path.delimiter)
				.map((directory) => path.resolve(directory)),
			...toolchainFiles,
			path.join(rustupHome, "settings.toml"),
			path.join(rustupHome, "toolchains"),
			APPLE_TOOL_SELECTION,
			...(pinnedZig === undefined ? [] : [pinnedZig]),
		]),
	];
}

/**
 * Inspection spawns about a dozen version queries, which costs a build command
 * hundreds of milliseconds, so a toolchain is reused while every input that
 * selected it keeps its identity.
 */
export function requireToolchain(
	options?: InspectToolchainOptions & { buildsRuntime?: true },
): ToolchainWithRust;
export function requireToolchain(options: InspectToolchainOptions): Toolchain;
export function requireToolchain(options: InspectToolchainOptions = {}): Toolchain {
	const rootDir = path.resolve(options.rootDir ?? process.cwd());
	const rustDir = path.resolve(options.rustDir ?? path.join(rootDir, "runtime/rust"));
	const env = options.env ?? process.env;
	const cacheDirectory = toolchainCacheDirectory(options, rootDir);
	const { value: toolchain, hit } = rememberInspection(
		cacheDirectory,
		[
			rootDir,
			rustDir,
			options.platform ?? process.platform,
			options.arch ?? process.arch,
			options.buildsRuntime ?? true,
			options.target ?? null,
			INSPECTION_ENVIRONMENT.map((name) => env[name] ?? null),
		],
		() => {
			const report = inspectToolchain(options);
			if (report.toolchain === undefined)
				throw new ToolchainError(
					report,
					report.platform ?? options.platform ?? process.platform,
				);
			return {
				value: report.toolchain,
				inputs: inspectionInputs(
					report.toolchain,
					rustDir,
					env,
					pinnedZigDownload(
						options.platform ?? process.platform,
						options.arch ?? process.arch,
						cacheDirectory,
					)?.executable,
				),
			};
		},
	);
	if (!hit) return toolchain;
	reserveZigLocalCache(
		cacheDirectory,
		toolchain.environmentOverrides?.ZIG_LOCAL_CACHE_DIR,
	);
	return { ...toolchain, cacheHit: true };
}

function installationSuggestions(
	report: ToolchainReport,
	platform: NodeJS.Platform,
): Array<string> {
	const required = report.issues.filter((issue) => issue.required);
	const missing = new Set(required.map((issue) => issue.tool));
	const suggestions: Array<string> = [];
	// A present-but-too-old compiler fails the C2x capability probe rather than
	// being absent; build-essential/xcode won't help it, so only offer them when a
	// tool is genuinely missing from PATH.
	const absent = (tool: keyof ToolchainTools): boolean =>
		missing.has(tool) && report.tools[tool] === undefined;
	if (absent("cc") || absent("cxx") || absent("ar")) {
		if (platform === "darwin")
			suggestions.push("Install Apple build tools: xcode-select --install");
		else if (platform === "linux") {
			suggestions.push("Debian/Ubuntu: sudo apt install build-essential");
			suggestions.push("Fedora/RHEL: sudo dnf install gcc gcc-c++ binutils");
		}
	}
	if (required.some((issue) => issue.tool === "cc" && issue.message.includes("C2x"))) {
		suggestions.push(
			"The runtime needs a compiler with C23 keywords, #embed and __builtin_assume.",
		);
		if (report.cross === true)
			suggestions.push("Update Zig and rerun the target-specific doctor check.");
		else if (platform === "linux")
			suggestions.push(
				"Install clang >= 19 and select it: sudo apt install clang-19 && export CC=clang-19 CXX=clang++-19",
			);
		else if (platform === "darwin")
			suggestions.push("Update the Apple command-line tools: xcode-select --install");
	}
	// Name the pinned release and target directly: an installed CLI keeps the
	// runtime's Rust sources in its cache, not in the project being built.
	const installPinnedRust = (target?: string) =>
		`rustup toolchain install ${report.rustToolchain} --profile minimal${target === undefined ? "" : ` --target ${target}`}`;
	if (["rustup", "cargo", "rustc"].some((tool) => missing.has(tool))) {
		suggestions.push(
			"Install Rustup: curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh",
		);
		if (report.rustToolchain !== undefined)
			suggestions.push(
				`Then install the pinned toolchain: ${installPinnedRust(report.cross === true ? report.rustTarget : undefined)}`,
			);
	}
	if (missing.has("zig")) {
		suggestions.push("Download the pinned Zig: maligator ffi setup");
	}
	if (missing.has("rust-target") && report.rustTarget !== undefined) {
		suggestions.push(
			`Install the Rust target: ${
				report.rustToolchain === undefined
					? `rustup target add ${report.rustTarget}`
					: installPinnedRust(report.rustTarget)
			}`,
		);
	}
	return suggestions;
}

function appendToolchainReportTail(
	lines: Array<string>,
	report: ToolchainReport,
	platform: NodeJS.Platform,
): void {
	const suggestions = installationSuggestions(report, platform);
	if (suggestions.length > 0)
		lines.push("", "Suggested fixes:", ...suggestions.map((item) => `  ${item}`));
	lines.push(
		"",
		report.toolchain === undefined ? "Toolchain is not ready." : "Toolchain is ready.",
	);
}

export function formatToolchainReport(
	report: ToolchainReport,
	platform: NodeJS.Platform = process.platform,
	verbose = false,
): string {
	const lines = ["Maligator native toolchain:"];
	if (report.tools.cc !== undefined && report.cross === true)
		lines.push(
			`C compiler for ${report.rustTarget}: ${formatToolCommand(report.tools.cc)}`,
		);
	if (!verbose) {
		const nativeReady =
			report.tools.cc !== undefined &&
			report.tools.cxx !== undefined &&
			report.tools.ar !== undefined &&
			report.probes?.c2x === true &&
			report.probes.cxxLink;
		const rustReady =
			report.tools.rustup !== undefined &&
			report.tools.cargo !== undefined &&
			report.tools.rustc !== undefined;
		if (nativeReady) lines.push("[ok] C compiler");
		if (rustReady) lines.push("[ok] Rust compiler");
		for (const issue of report.issues) {
			lines.push(
				`[${issue.required ? "missing" : "optional"}] ${issue.tool}: ${issue.message}`,
			);
		}
		appendToolchainReportTail(lines, report, platform);
		return lines.join("\n");
	}
	for (const name of [
		"zig",
		"cc",
		"cxx",
		"ar",
		"rustup",
		"cargo",
		"rustc",
		"strip",
		"profdata",
	] as const) {
		const tool = report.tools[name];
		if (tool !== undefined)
			lines.push(`[ok] ${name}: ${formatToolCommand(tool)} (${tool.version})`);
		else {
			const issue = report.issues.find((candidate) => candidate.tool === name);
			if (issue !== undefined)
				lines.push(
					`[${issue.required ? "missing" : "optional"}] ${name}: ${issue.message}`,
				);
		}
	}
	if (report.cross === true) lines.push("[ok] build mode: Zig cross-build");
	if (report.zigTarget !== undefined) lines.push(`[ok] Zig target: ${report.zigTarget}`);
	if (report.target !== undefined) lines.push(`[ok] C target: ${report.target}`);
	if (report.rustTarget !== undefined)
		lines.push(`[ok] Rust target: ${report.rustTarget}`);
	if (report.probes !== undefined) {
		lines.push(`[${report.probes.c2x ? "ok" : "required"}] C2x compile/link`);
		lines.push(`[${report.probes.cxxLink ? "ok" : "required"}] C++ runtime link`);
		lines.push(
			`[${report.probes.sectionGcLinkArgs.length > 0 ? "ok" : "optional"}] unused section removal`,
		);
		lines.push(
			`Probe cache: ${report.cacheHit ? "hit" : "miss"} (${report.fingerprint})`,
		);
	}
	for (const issue of report.issues) {
		if (issue.tool === "profdata") continue;
		const representedByTool = [
			"zig",
			"cc",
			"cxx",
			"ar",
			"rustup",
			"cargo",
			"rustc",
			"strip",
		].includes(issue.tool);
		if (!representedByTool) {
			lines.push(
				`[${issue.required ? "missing" : "optional"}] ${issue.tool}: ${issue.message}`,
			);
		} else if (!issue.required) lines.push(`warning: ${issue.message}`);
	}
	appendToolchainReportTail(lines, report, platform);
	return lines.join("\n");
}
