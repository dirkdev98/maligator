import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	exportSnapshot,
	importSnapshot,
	snapshotContents,
} from "../scripts/ci-native-cache.ts";
import { artifactFileDigest } from "../src/artifact-store.ts";
import { normalizeNativeFeatures, selectNativeBuildPlan } from "../src/build-flags.ts";
import type { NativeFeatureInput } from "../src/build-flags.ts";
import { cargoCacheDirectory, maligatorCacheDirectory } from "../src/cache-root.ts";
import { ensureCompilerWire } from "../src/compiler-bake.ts";
import {
	buildDevelopmentRunner,
	buildLocalBinary,
	buildSharedDevelopmentRunner,
	prepareGeneratedSources,
} from "../src/local-build.ts";
import type { GeneratedObjectMeasurement } from "../src/local-build.ts";
import {
	nativeBuildEnvironmentFingerprint,
	nativeToolchainOptions,
	resolveNativeBuildContext,
} from "../src/native-build-context.ts";
import type { NativeBuildContext } from "../src/native-build-context.ts";
import { nativeBuildJobs, runNativeCommands } from "../src/native-command.ts";
import { RUNTIME_PROFILE_FILE } from "../src/native-profile.ts";
import type { ProgramProfileRequest } from "../src/native-profile.ts";
import {
	compilerNativeOverlayEnabled,
	ensureNativeArtifacts,
	generatedHeaderDependencyHash,
	runtimeArtifactKey,
	runtimeHeaderHash,
} from "../src/runtime-build.ts";
import {
	ensureRustArtifacts,
	resolveRustArtifacts,
	rustSourceDigest,
} from "../src/rust-build.ts";
import { runToStdout } from "../src/test-harness.ts";
import { pinnedZigDownload, PINNED_ZIG_VERSION } from "../src/toolchain-fetch.ts";
import {
	clangMajorVersion,
	formatToolchainReport,
	inspectToolchain,
	requireToolchain,
	requireWasmToolchain,
} from "../src/toolchain.ts";
import type { Toolchain, ToolchainReport } from "../src/toolchain.ts";

interface FakeToolchain {
	root: string;
	bin: string;
	rustDir: string;
	logPath: string;
	env: NodeJS.ProcessEnv;
}

describe("native compiler overlay policy", () => {
	it("keeps sanitizer and profiling builds on the compiler wire", () => {
		expect(compilerNativeOverlayEnabled(false, {})).toBe(true);
		expect(compilerNativeOverlayEnabled(true, {})).toBe(false);
		expect(compilerNativeOverlayEnabled(false, { MAL_UBSAN: "1" })).toBe(false);
		expect(compilerNativeOverlayEnabled(false, { MAL_ASAN: "1" })).toBe(false);
	});
});

function executable(filePath: string, body: string): void {
	writeFileSync(filePath, `#!/bin/sh\n${body}`);
	chmodSync(filePath, 0o755);
}

it("reports native process failures immediately with the termination reason", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "mal-native-failure-"));
	const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
	try {
		const binary = path.join(root, "child");
		executable(binary, "exit 7\n");
		expect(() => runToStdout(binary)).toThrow("exited with status 7");
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("exited with status 7"));
		executable(binary, "exec /bin/sleep 1\n");
		expect(() =>
			runToStdout(binary, {
				timeoutMs: 50,
				env: { MAL_ASAN: "0", MAL_UBSAN: "0", MAL_GC_STRESS: "0" },
			}),
		).toThrow("timed out after 50ms");
		expect(stderr).toHaveBeenCalledWith(expect.stringContaining("timed out after 50ms"));
	} finally {
		stderr.mockRestore();
		rmSync(root, { recursive: true, force: true });
	}
});

it("rejects Wasm compilers without the LLVM reachability fix", () => {
	const root = mkdtempSync(path.join(os.tmpdir(), "mal-wasm-toolchain-"));
	try {
		const bin = path.join(root, "bin");
		mkdirSync(bin);
		executable(path.join(bin, "clang"), "echo 'clang version 22.1.0-wasi-sdk'\n");
		executable(path.join(bin, "llvm-ar"), "echo 'LLVM version 22.1.0'\n");
		expect(() => requireWasmToolchain(root, { WASI_SDK_PATH: root, PATH: "" })).toThrow(
			"require LLVM 23 or newer",
		);
		expect(() => requireWasmToolchain(root, { PATH: bin })).toThrow("set WASI_SDK_PATH");
		executable(path.join(bin, "clang"), "echo 'clang version 24.1.0-wasi-sdk'\n");
		writeFileSync(path.join(root, "VERSION"), "35.0\n");
		expect(() => requireWasmToolchain(root, { WASI_SDK_PATH: root, PATH: "" })).toThrow(
			"pinned WASI SDK 34.0",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

function compilerScript(
	version: string,
	logPath: string,
	lto = true,
	thinLto = true,
	readinessFile?: string,
	lldThinLtoCache = true,
): string {
	// Parallel compile lanes share the log; echo appends each long line in one write,
	// where printf can split it and let another lane's line land inside.
	return `
/bin/echo "$*" >> '${logPath}'
printf 'cc-env %s\n' "$MAL_TEST_BUILD_ENV" >> '${logPath}'
if [ "$1" = "--version" ]; then printf '%s\n' '${version}'; exit 0; fi
if [ "$1" = "-dumpmachine" ]; then printf '%s\n' 'fake-target'; exit 0; fi
${readinessFile === undefined ? "" : `[ -f '${readinessFile}' ] || exit 1`}
${lldThinLtoCache ? "" : 'case " $* " in *"--thinlto-cache-dir="*) exit 1;; esac'}
${thinLto ? "" : 'case " $* " in *" -flto=thin "*) exit 1;; esac'}
${lto ? "" : 'case " $* " in *" -flto"*) exit 1;; esac'}
invocation="$*"
out=''
preprocess=''
source=''
while [ "$#" -gt 0 ]; do
	if [ "$1" = "-E" ]; then preprocess=1; fi
	case "$1" in *.c|*.i) source="$1";; esac
	if [ "$1" = "-o" ]; then shift; out="$1"; fi
	shift
done
if [ -n "$out" ]; then
	if [ -n "$preprocess" ] && [ -n "$source" ]; then /bin/cat "$source" > "$out"
	elif [ "$MAL_TEST_CAPTURE_COMPILE_SOURCE" = "1" ] && [ -n "$source" ]; then /bin/cat "$source" > "$out"
	else printf '%s' "$invocation" > "$out"; /bin/chmod +x "$out"
	fi
fi
exit 0
`;
}

function createFakeToolchain(
	options: {
		lto?: boolean;
		thinLto?: boolean;
		strip?: boolean;
		lldThinLtoCache?: boolean;
		zigClangVersion?: string;
	} = {},
): FakeToolchain {
	const root = mkdtempSync(path.join(os.tmpdir(), "mal-toolchain-"));
	const bin = path.join(root, "bin");
	const rustDir = path.join(root, "runtime/rust");
	const rustTargetLib = path.join(root, "rust-targets/x86_64-unknown-linux-gnu/lib");
	const logPath = path.join(root, "cc.log");
	mkdirSync(bin);
	mkdirSync(rustDir, { recursive: true });
	mkdirSync(rustTargetLib, { recursive: true });
	writeFileSync(logPath, "");

	executable(
		path.join(bin, "fake-cc"),
		compilerScript(
			"fake cc 1",
			logPath,
			options.lto ?? true,
			options.thinLto ?? true,
			undefined,
			options.lldThinLtoCache ?? true,
		),
	);
	executable(path.join(bin, "fake-cxx"), compilerScript("fake cxx 1", logPath));
	executable(
		path.join(bin, "ar"),
		`if [ "$1" = "--version" ]; then printf '%s\\n' "fake ar 1"; exit 0; fi
printf 'ar %s\\n' "$*" >> '${logPath}'
printf 'ar-env %s\\n' "$MAL_TEST_BUILD_ENV" >> '${logPath}'
printf '!<arch>\\n' > "$2"
`,
	);
	executable(
		path.join(bin, "zig"),
		`printf 'zig %s\\n' "$*" >> '${logPath}'
if [ "$1" = "version" ]; then printf '%s\\n' "0.15.2"; exit 0; fi
subcommand="$1"
shift
if [ "$subcommand" = "cc" ] || [ "$subcommand" = "c++" ]; then
	if [ "$1" = "-target" ]; then zig_target="$2"; shift 2; fi
${options.zigClangVersion === undefined ? "" : `	if [ "$1" = "--version" ]; then printf '%s\\n' 'clang version ${options.zigClangVersion}'; exit 0; fi\n`}	if [ "$1" = "-dumpmachine" ]; then printf '%s\\n' "$zig_target"; exit 0; fi
	out=''
	preprocess=''
	source=''
	while [ "$#" -gt 0 ]; do
		if [ "$1" = "-x" ] && [ "$2" = "cpp-output" ]; then
			printf '%s\\n' 'error: language not recognized: cpp-output' >&2; exit 1
		fi
		if [ "$1" = "-E" ]; then preprocess=1; fi
		case "$1" in *.c|*.i) source="$1";; esac
		if [ "$1" = "-o" ]; then shift; out="$1"; fi
		shift
	done
	if [ -n "$out" ]; then
		if [ -n "$source" ] && { [ -n "$preprocess" ] || [ "$MAL_TEST_CAPTURE_COMPILE_SOURCE" = "1" ]; }; then
			/bin/cat "$source" > "$out"
		else printf 'x' > "$out"; /bin/chmod +x "$out"
		fi
	fi
	exit 0
fi
if [ "$subcommand" = "ar" ]; then
	printf '!<arch>\\n' > "$2"
	exit 0
fi
if [ "$subcommand" = "objcopy" ]; then /bin/cp "$2" "$3"; exit 0; fi
exit 1
`,
	);
	executable(
		path.join(bin, "cargo"),
		`if [ "$1" = "--version" ]; then printf '%s\\n' "cargo 1.96.0"; exit 0; fi
printf 'cargo %s\\n' "$*" >> '${logPath}'
printf 'cargo-home %s\\n' "$CARGO_HOME" >> '${logPath}'
printf 'cargo-env %s\\n' "$MAL_TEST_BUILD_ENV" >> '${logPath}'
printf 'cargo-cc %s\\n' "$CC" >> '${logPath}'
printf 'cargo-cxx %s\\n' "$CXX" >> '${logPath}'
printf 'cargo-ar %s\\n' "$AR" >> '${logPath}'
printf 'cargo-arflags %s\\n' "$ARFLAGS" >> '${logPath}'
cargo_output="$CARGO_TARGET_DIR/release"
while [ "$#" -gt 0 ]; do
	if [ "$1" = "--target" ]; then shift; cargo_output="$CARGO_TARGET_DIR/$1/release"; fi
	shift
done
/bin/mkdir -p "$cargo_output"
printf '!<arch>\\n' > "$cargo_output/libmal_rust.a"
`,
	);
	executable(
		path.join(bin, "rustc"),
		`if [ "$1" = "--version" ]; then printf '%s\\n' "rustc 1.96.0"
elif [ "$1" = "-vV" ]; then printf '%s\\n' "rustc 1.96.0" "host: fake-rust-target"
elif [ "$1" = "--print" ] && [ "$2" = "target-libdir" ] && [ "$4" = "x86_64-unknown-linux-gnu" ]; then printf '%s\\n' '${rustTargetLib}'
else exit 1
fi
`,
	);
	executable(
		path.join(bin, "rustup"),
		`if [ "$1" = "--version" ]; then printf '%s\\n' "rustup 1.28"; elif [ "$1" = "which" ]; then printf '%s\\n' '${bin}/'$2; fi\n`,
	);
	executable(
		path.join(bin, "strip"),
		`if [ "$1" = "--version" ]; then printf '%s\\n' "fake strip 1"; exit 0; fi
printf 'strip %s\\n' "$*" >> '${logPath}'
${options.strip === false ? "exit 1" : "exit 0"}
`,
	);
	return {
		root,
		bin,
		rustDir,
		logPath,
		env: { PATH: bin, CC: "fake-cc", CXX: "fake-cxx" },
	};
}

function createMinimalRuntime(fake: FakeToolchain): string {
	const runtimeDirectory = path.join(fake.root, "runtime");
	for (const directory of [
		path.join(runtimeDirectory, "src/host"),
		path.join(runtimeDirectory, "src/runtime"),
		path.join(runtimeDirectory, "rust/include"),
		path.join(runtimeDirectory, "rust/src"),
	]) {
		mkdirSync(directory, { recursive: true });
	}
	writeFileSync(path.join(runtimeDirectory, "src/engine.c"), "int engine_value = 1;\n");
	writeFileSync(path.join(runtimeDirectory, "src/host/host.c"), "int host_value = 1;\n");
	writeFileSync(
		path.join(runtimeDirectory, "src/runtime/runtime.c"),
		"int runtime_value = 1;\n",
	);
	writeFileSync(
		path.join(runtimeDirectory, "test262_main.c"),
		"int main(void) { return 0; }\n",
	);
	writeFileSync(path.join(runtimeDirectory, "rust/include/mal.h"), "#pragma once\n");
	writeFileSync(
		path.join(runtimeDirectory, "rust/Cargo.toml"),
		'[package]\nname = "mal_rust"\nversion = "0.0.0"\n',
	);
	writeFileSync(
		path.join(runtimeDirectory, "rust/src/lib.rs"),
		"pub fn value() -> i32 { 1 }\n",
	);
	return runtimeDirectory;
}

function compileInvocationCount(logPath: string): number {
	return readFileSync(logPath, "utf-8")
		.split("\n")
		.filter((line) => line.includes(" -c ")).length;
}

it("restores an unchanged shared development runner without invoking native tools", () => {
	const fake = createFakeToolchain();
	try {
		const runtimeDirectory = createMinimalRuntime(fake);
		writeFileSync(
			path.join(runtimeDirectory, "dev_main.c"),
			"int main(void) { return 0; }\n",
		);
		mkdirSync(path.join(runtimeDirectory, "src/ffi"));
		writeFileSync(
			path.join(runtimeDirectory, "src/ffi/mal_ffi_shim_loader.c"),
			"int load_shims(void) { return 0; }\n",
		);
		const toolchain = requireToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			platform: "linux",
		});
		const onCommand = vi.fn();
		const context = resolveNativeBuildContext({
			runtimeDirectory,
			cacheDirectory: path.join(fake.root, "cache"),
			environment: fake.env,
			features: { evalEnabled: false },
			toolchain,
			onCommand,
		});
		const runner = buildSharedDevelopmentRunner(context, false);
		expect(existsSync(runner)).toBe(true);

		onCommand.mockClear();
		rmSync(runner);
		expect(buildSharedDevelopmentRunner(context, false)).toBe(runner);
		expect(existsSync(runner)).toBe(true);
		expect(onCommand).not.toHaveBeenCalled();
	} finally {
		rmSync(fake.root, { recursive: true, force: true });
	}
});

it("reuses program links within a batch and development runners across batches", () => {
	const fake = createFakeToolchain();
	try {
		const runtimeDirectory = createMinimalRuntime(fake);
		writeFileSync(
			path.join(runtimeDirectory, "dev_main.c"),
			"int main(void) { return 0; }\n",
		);
		const scratch = path.join(fake.root, "batch");
		const context = resolveNativeBuildContext({
			runtimeDirectory,
			cacheDirectory: path.join(fake.root, "cache"),
			environment: { ...fake.env, MALIGATOR_LINK_SCRATCH_DIR: scratch },
			features: { evalEnabled: false },
			toolchain: requireToolchain({
				rootDir: fake.root,
				rustDir: fake.rustDir,
				env: fake.env,
				platform: "linux",
			}),
		});
		const link = () =>
			buildLocalBinary({
				context,
				outDir: scratch,
				name: "program",
				cSource: "int value;",
				verbose: false,
			});
		expect(link().measurements.linkCache).toBe("miss");
		expect(link().measurements.linkCache).toBe("hit");
		const firstRunner = buildDevelopmentRunner(context, false);
		expect(existsSync(firstRunner.binaryPath)).toBe(true);

		rmSync(scratch, { recursive: true });
		expect(existsSync(firstRunner.binaryPath)).toBe(false);
		const next = link();
		expect(next.measurements.linkCache).toBe("miss");
		expect(new Set(next.measurements.objects.map((object) => object.cache))).toEqual(
			new Set(["hit"]),
		);
		const nextRunner = buildDevelopmentRunner(context, false);
		expect(nextRunner.measurements.linkCache).toBe("hit");
		expect(existsSync(nextRunner.binaryPath)).toBe(true);
	} finally {
		rmSync(fake.root, { recursive: true, force: true });
	}
});

function productionOptions(fake: FakeToolchain) {
	return {
		rootDir: fake.root,
		cacheDirectory: path.join(fake.root, "production-cache"),
		rustDir: fake.rustDir,
		env: { PATH: fake.bin },
		platform: "linux" as const,
		arch: "x64",
	};
}

function createZigDownload(fake: FakeToolchain, directory: string) {
	const archive = path.join(fake.root, "zig.tar.xz");
	const folder = path.basename(directory);
	const staged = path.join(fake.root, folder);
	mkdirSync(staged);
	const original = path.join(fake.bin, "zig");
	writeFileSync(
		path.join(staged, "zig"),
		readFileSync(original, "utf8").replace("0.15.2", PINNED_ZIG_VERSION),
		{ mode: 0o755 },
	);
	rmSync(original);
	execFileSync("/usr/bin/tar", ["-cJf", archive, "-C", fake.root, folder]);
	return archive;
}

describe("pinned Zig and production toolchain selection", () => {
	it("builds with a fetched Zig when no C compiler is available", () => {
		const fake = createFakeToolchain();
		try {
			const runtimeDirectory = createMinimalRuntime(fake);
			const options = productionOptions(fake);
			const pinned = pinnedZigDownload(
				options.platform,
				options.arch,
				options.cacheDirectory,
			)!;
			const archive = createZigDownload(fake, pinned.directory);
			const download = { ...pinned, sha256: artifactFileDigest(archive) };
			const fetch = vi.fn((_: string, destination: string) =>
				copyFileSync(archive, destination),
			);
			const toolchain = requireToolchain({
				...options,
				zigFallback: { mode: "install", download, fetch },
			});
			const result = buildLocalBinary({
				context: resolveNativeBuildContext({
					toolchain,
					runtimeDirectory,
					cacheDirectory: options.cacheDirectory,
					environment: options.env,
					features: { evalEnabled: false, usesHost: false },
					production: true,
				}),
				name: "pinned-zig-output",
				cSource: "int value;",
				verbose: false,
				outDir: path.join(fake.root, "output"),
			});
			expect(readFileSync(result.binaryPath, "utf8")).toBe("x");
			expect(readFileSync(fake.logPath, "utf8")).toContain(
				"zig cc -target x86_64-linux-gnu",
			);
			expect(fetch).toHaveBeenCalledOnce();
		} finally {
			rmSync(fake.root, { recursive: true, force: true });
		}
	});

	it("rejects an unexpected download before publishing Zig", () => {
		const fake = createFakeToolchain();
		try {
			const options = productionOptions(fake);
			const download = pinnedZigDownload(
				options.platform,
				options.arch,
				options.cacheDirectory,
			)!;
			rmSync(path.join(fake.bin, "zig"));
			const fetch = (_: string, destination: string) =>
				writeFileSync(destination, "bad archive");
			expect(() =>
				requireToolchain({
					...options,
					zigFallback: { mode: "install", download, fetch },
				}),
			).toThrow("SHA-256 checksum mismatch");
			expect(existsSync(download.executable)).toBe(false);
		} finally {
			rmSync(fake.root, { recursive: true, force: true });
		}
	});

	it("prefers an available system cc and skips Rust tools for a compatible archive", () => {
		const fake = createFakeToolchain();
		try {
			const options = productionOptions(fake);
			const cc = path.join(fake.bin, "cc");
			writeFileSync(
				cc,
				readFileSync(path.join(fake.bin, "fake-cc"), "utf8").replace(
					"fake-target",
					"x86_64-linux-gnu",
				),
				{ mode: 0o755 },
			);
			for (const tool of ["rustup", "cargo", "rustc", "fake-cxx"])
				rmSync(path.join(fake.bin, tool));
			const fetch = vi.fn(() => {
				throw new Error("unexpected toolchain download");
			});
			const toolchain = requireToolchain({
				...options,
				prebuiltRustTarget: "x86_64-unknown-linux-gnu",
				zigFallback: { mode: "install", fetch },
			});
			expect(toolchain.tools.cc.path).toBe(realpathSync(cc));
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			rmSync(fake.root, { recursive: true, force: true });
		}
	});

	it("selects the cached pinned Zig for a development build for an explicit target", () => {
		const fake = createFakeToolchain();
		try {
			const runtimeDirectory = createMinimalRuntime(fake);
			const options = productionOptions(fake);
			const pinned = pinnedZigDownload(
				options.platform,
				options.arch,
				options.cacheDirectory,
			)!;
			mkdirSync(path.dirname(pinned.executable), { recursive: true });
			const zig = path.join(fake.bin, "zig");
			executable(
				pinned.executable,
				readFileSync(zig, "utf8").replace("0.15.2", PINNED_ZIG_VERSION),
			);
			rmSync(zig);

			const toolchain = requireToolchain(
				nativeToolchainOptions(runtimeDirectory, {
					...options,
					target: "x86_64-unknown-linux-gnu",
				}),
			);

			expect(toolchain.tools.cc.path).toBe(realpathSync(pinned.executable));
		} finally {
			rmSync(fake.root, { recursive: true, force: true });
		}
	});

	it("reports a pending Zig download without fetching it", () => {
		const fake = createFakeToolchain();
		try {
			const options = productionOptions(fake);
			rmSync(path.join(fake.bin, "zig"));
			const fetch = vi.fn(() => {
				throw new Error("unexpected toolchain download");
			});
			const report = inspectToolchain({
				...options,
				zigFallback: { mode: "report", fetch },
			});
			expect(formatToolchainReport(report, "linux")).toContain(
				`Production builds will download Zig ${PINNED_ZIG_VERSION}`,
			);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			rmSync(fake.root, { recursive: true, force: true });
		}
	});
});

/**
 * A clang-reporting fake with an `llvm-profdata` of the given release and a committed
 * text profile in a minimal runtime. `buildBinary` compiles two generated units.
 */
function createProfilingToolchain(
	options: {
		compilerReadsProfile?: boolean;
		profdataVersion?: string;
		target?: string;
	} = {},
) {
	const fake = createFakeToolchain({ zigClangVersion: "23.0.0" });
	executable(
		path.join(fake.bin, "fake-cc"),
		`${options.compilerReadsProfile === false ? 'case " $* " in *" -fprofile-instr-use="*) exit 1;; esac\n' : ""}${compilerScript("clang version 23.0.0", fake.logPath)}`,
	);
	executable(
		path.join(fake.bin, "llvm-profdata"),
		`if [ "$1" = "--version" ]; then printf '%s\\n' 'LLVM (http://llvm.org/):' '  LLVM version ${options.profdataVersion ?? "23.1.0"}'; exit 0; fi
out=''
while [ "$#" -gt 0 ]; do if [ "$1" = "-o" ]; then shift; out="$1"; fi; shift; done
printf 'indexed' > "$out"
`,
	);
	const runtimeDirectory = createMinimalRuntime(fake);
	mkdirSync(path.join(runtimeDirectory, "profile"));
	writeFileSync(path.join(runtimeDirectory, RUNTIME_PROFILE_FILE), "trained\n");
	const toolchain = inspectToolchain({
		rootDir: fake.root,
		rustDir: path.join(runtimeDirectory, "rust"),
		env: fake.env,
		needsCxx: false,
		platform: "linux",
		target: options.target,
	}).toolchain!;
	return {
		build: (environment: NodeJS.ProcessEnv = {}, production = true) =>
			ensureNativeArtifacts(
				resolveNativeBuildContext({
					toolchain,
					runtimeDirectory,
					cacheDirectory: path.join(fake.root, "cache"),
					environment: { ...fake.env, ...environment },
					features: { evalEnabled: false, usesHost: false },
					production,
				}),
			),
		buildBinary: (name: string, programProfile?: ProgramProfileRequest) => {
			const generatedObjects: Array<string> = [];
			const { artifacts } = buildLocalBinary({
				context: resolveNativeBuildContext({
					toolchain,
					runtimeDirectory,
					cacheDirectory: path.join(fake.root, "cache"),
					environment: fake.env,
					features: { evalEnabled: false, usesHost: false },
					production: true,
					programProfile,
				}),
				name,
				cSource: [
					"int app_value(void) { return 1; }",
					"int app_other(void) { return 2; }",
				],
				verbose: false,
				outDir: path.join(fake.root, "output"),
				onGeneratedObject: (object) => {
					if (object.role === "generated") generatedObjects.push(object.path);
				},
			});
			// The fake compiler writes its invocation into the object it produces.
			const generatedUnitCompiles = generatedObjects.map((object) =>
				readFileSync(object, "utf8"),
			);
			return { artifacts, generatedUnitCompiles };
		},
		runtimeObjectCompiles: () =>
			readFileSync(fake.logPath, "utf8")
				.split("\n")
				.filter((line) => / -c \S+\.i -o /.test(line)),
		writeFile: (name: string, contents: string) => {
			const file = path.join(fake.root, name);
			writeFileSync(file, contents);
			return file;
		},
		dispose: () => rmSync(fake.root, { recursive: true, force: true }),
	};
}

function compiledSourceName(line: string): string {
	return path.basename(/ -c (\S+\.c) -o /.exec(line)![1]!);
}

function profileUsedBy(line: string): string | undefined {
	const file = / -fprofile-instr-use=(\S+)/.exec(line)?.[1];
	return file === undefined ? undefined : readFileSync(file, "utf8");
}

describe("clang profiles", () => {
	it("compiles production runtime objects with the converted profile", () => {
		const profiling = createProfilingToolchain();
		try {
			profiling.build();
			const compiles = profiling.runtimeObjectCompiles();
			expect(compiles.length).toBeGreaterThan(0);
			for (const line of compiles) expect(profileUsedBy(line)).toBe("indexed");
		} finally {
			profiling.dispose();
		}
	});

	it("leaves generated units without the runtime's own profile", () => {
		const profiling = createProfilingToolchain();
		try {
			const compiles = profiling.buildBinary("app").generatedUnitCompiles;
			expect(compiles.length).toBe(2);
			expect(compiles.join("\n")).not.toContain("-fprofile-instr");
		} finally {
			profiling.dispose();
		}
	});

	it("compiles the runtime and generated units with an application's profile", () => {
		const profiling = createProfilingToolchain();
		try {
			const profile = profiling.writeFile("app.profraw", "raw counts\n");
			const { generatedUnitCompiles } = profiling.buildBinary("app", {
				kind: "use",
				path: profile,
			});
			expect(generatedUnitCompiles.length).toBe(2);
			for (const line of [...profiling.runtimeObjectCompiles(), ...generatedUnitCompiles])
				expect(profileUsedBy(line)).toBe("indexed");
		} finally {
			profiling.dispose();
		}
	});

	it("instruments the runtime, generated units and the link of a training build", () => {
		const profiling = createProfilingToolchain();
		try {
			const { artifacts, generatedUnitCompiles } = profiling.buildBinary("app", {
				kind: "generate",
			});
			expect(generatedUnitCompiles.length).toBe(2);
			for (const line of [...profiling.runtimeObjectCompiles(), ...generatedUnitCompiles])
				expect(line).toContain(" -fprofile-instr-generate ");
			expect(artifacts.linkArgs).toContain("-fprofile-instr-generate");
		} finally {
			profiling.dispose();
		}
	});

	it("names generated units alike in training and profiled builds of different executables", () => {
		const profiling = createProfilingToolchain();
		try {
			const trained = profiling
				.buildBinary("app-training", { kind: "generate" })
				.generatedUnitCompiles.map(compiledSourceName)
				.sort();
			const profile = profiling.writeFile("app.profraw", "raw counts\n");
			const profiled = profiling
				.buildBinary("app", { kind: "use", path: profile })
				.generatedUnitCompiles.map(compiledSourceName)
				.sort();
			expect(trained.length).toBe(2);
			expect(profiled).toEqual(trained);
		} finally {
			profiling.dispose();
		}
	});

	it("fails a build whose application profile the compiler cannot read", () => {
		const profiling = createProfilingToolchain({ compilerReadsProfile: false });
		try {
			const profile = profiling.writeFile("app.profraw", "raw counts\n");
			expect(() => profiling.buildBinary("app", { kind: "use", path: profile })).toThrow(
				"the compiler cannot use the profile",
			);
		} finally {
			profiling.dispose();
		}
	});

	it("leaves development builds without the profile", () => {
		const profiling = createProfilingToolchain();
		try {
			profiling.build({}, false);
			const compiles = profiling.runtimeObjectCompiles();
			expect(compiles.length).toBeGreaterThan(0);
			expect(compiles.join("\n")).not.toContain("-fprofile-instr");
		} finally {
			profiling.dispose();
		}
	});

	it("compiles without the profile under MAL_RUNTIME_PROFILE=off", () => {
		const profiling = createProfilingToolchain();
		try {
			profiling.build({ MAL_RUNTIME_PROFILE: "off" });
			const compiles = profiling.runtimeObjectCompiles();
			expect(compiles.length).toBeGreaterThan(0);
			expect(compiles.join("\n")).not.toContain("-fprofile-instr");
		} finally {
			profiling.dispose();
		}
	});

	it("compiles without the profile when the compiler cannot read it", () => {
		const profiling = createProfilingToolchain({ compilerReadsProfile: false });
		try {
			profiling.build();
			const compiles = profiling.runtimeObjectCompiles();
			expect(compiles.length).toBeGreaterThan(0);
			expect(compiles.join("\n")).not.toContain("-fprofile-instr");
		} finally {
			profiling.dispose();
		}
	});

	it("compiles Zig cross builds with the llvm-profdata of Zig's LLVM release", () => {
		const profiling = createProfilingToolchain({ target: "x86_64-unknown-linux-gnu" });
		try {
			profiling.build();
			const compiles = profiling.runtimeObjectCompiles();
			expect(compiles.length).toBeGreaterThan(0);
			for (const line of compiles) {
				expect(line).toContain("zig cc -target x86_64-linux-gnu");
				expect(profileUsedBy(line)).toBe("indexed");
			}
		} finally {
			profiling.dispose();
		}
	});

	it("ignores an llvm-profdata from another LLVM release", () => {
		const profiling = createProfilingToolchain({ profdataVersion: "22.1.0" });
		try {
			profiling.build();
			const compiles = profiling.runtimeObjectCompiles();
			expect(compiles.length).toBeGreaterThan(0);
			expect(compiles.join("\n")).not.toContain("-fprofile-instr");
		} finally {
			profiling.dispose();
		}
	});

	it("instruments the runtime and its link under MAL_RUNTIME_PROFILE=generate", () => {
		const profiling = createProfilingToolchain();
		try {
			const artifacts = profiling.build({ MAL_RUNTIME_PROFILE: "generate" });
			const compiles = profiling.runtimeObjectCompiles();
			expect(compiles.length).toBeGreaterThan(0);
			for (const line of compiles) expect(line).toContain(" -fprofile-instr-generate ");
			expect(artifacts.linkArgs).toContain("-fprofile-instr-generate");
		} finally {
			profiling.dispose();
		}
	});
});

describe("native toolchain discovery", () => {
	it("runs independent native commands with bounded concurrency", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "mal-native-command-pool-"));
		const quotedRoot = path.join(root, "quoted'path");
		mkdirSync(quotedRoot);
		const runner = path.join(quotedRoot, "barrier");
		const checker = path.join(quotedRoot, "checker");
		const first = path.join(quotedRoot, "first");
		const second = path.join(quotedRoot, "second");
		const firstDone = path.join(quotedRoot, "first-done");
		const secondDone = path.join(quotedRoot, "second-done");
		const third = path.join(quotedRoot, "third");
		const fourth = path.join(quotedRoot, "fourth");
		executable(
			runner,
			`/usr/bin/touch "$1"
i=0
while [ "$i" -lt 100 ]; do
	if [ -f "$2" ]; then /usr/bin/touch "$3"; exit 0; fi
	i=$((i + 1))
	/bin/sleep 0.01
done
exit 7
`,
		);
		// A third command may start only once one of the two slots is free again.
		executable(
			checker,
			`[ -f "$1" ] || [ -f "$2" ] || exit 8
/usr/bin/touch "$3"
`,
		);
		const commands: Array<string> = [];
		const environment = {
			...process.env,
			MALIGATOR_WORKERS: "2",
			MAL_BUILD_JOBS: "2",
		};
		const context = {
			environment,
			onCommand: (command: { tool: string }) => {
				commands.push(command.tool);
			},
		} as unknown as NativeBuildContext;
		runNativeCommands(
			context,
			[
				{ tool: runner, args: [first, second, firstDone] },
				{ tool: runner, args: [second, first, secondDone] },
				{ tool: checker, args: [firstDone, secondDone, third] },
				{ tool: checker, args: [firstDone, secondDone, fourth] },
			],
			{ verbose: false, env: environment },
		);
		expect(existsSync(first)).toBe(true);
		expect(existsSync(second)).toBe(true);
		expect(existsSync(third)).toBe(true);
		expect(existsSync(fourth)).toBe(true);
		expect(commands).toEqual([runner, runner, checker, checker]);
		expect(nativeBuildJobs(environment)).toBe(2);
		expect(() => nativeBuildJobs({ MAL_BUILD_JOBS: "0" })).toThrow(
			"MAL_BUILD_JOBS must be a positive integer",
		);
	});

	it("honors CC/CXX and resolves the rustup-selected pinned tools", () => {
		const fake = createFakeToolchain();
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			platform: "linux",
			arch: "x64",
		});

		expect(report.toolchain).toBeDefined();
		expect(report.tools.cc?.path).toBe(realpathSync(path.join(fake.bin, "fake-cc")));
		expect(report.tools.cxx?.path).toBe(realpathSync(path.join(fake.bin, "fake-cxx")));
		expect(report.tools.cargo?.path).toBe(realpathSync(path.join(fake.bin, "cargo")));
		expect(report.tools.rustc?.path).toBe(realpathSync(path.join(fake.bin, "rustc")));
		expect(report.target).toBe("fake-target");
		expect(report.rustTarget).toBe("fake-rust-target");
		expect(report.probes).toMatchObject({
			c2x: true,
			lto: true,
			ltoFlags: ["-flto=thin"],
			thinLtoCache: "lld",
			strip: true,
			cxxLink: true,
		});
		const summary = formatToolchainReport(report, "linux");
		expect(summary).toContain("[ok] C compiler");
		expect(summary).toContain("[ok] Rust compiler");
		expect(formatToolchainReport(report, "linux", true)).toContain("fake cc 1");
	});

	it("cross-builds C, C++, archives, Rust, and the final link through Zig", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const rustTarget = "x86_64-unknown-linux-gnu";
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: { ...fake.env, CC: "missing-native-cc", CXX: "missing-native-cxx" },
			needsCxx: true,
			platform: "darwin",
			arch: "arm64",
			target: rustTarget,
		});

		expect(report.toolchain).toBeDefined();
		expect(report).toMatchObject({
			cross: true,
			platform: "linux",
			rustTarget,
			zigTarget: "x86_64-linux-gnu",
		});
		const toolchain = report.toolchain!;
		expect(toolchain.tools.cc.args).toEqual(["cc", "-target", "x86_64-linux-gnu"]);
		expect(toolchain.tools.ar.args).toEqual(["ar"]);
		expect(toolchain.tools.cxx?.args).toEqual(["c++", "-target", "x86_64-linux-gnu"]);
		expect(toolchain.tools.strip?.args).toEqual(["objcopy"]);
		expect(toolchain.probes.stripArgs).toEqual(["-s"]);
		expect(formatToolchainReport(report, "linux", true)).toContain(
			"build mode: Zig cross-build",
		);

		writeFileSync(fake.logPath, "");
		const context = resolveNativeBuildContext({
			toolchain,
			runtimeDirectory,
			cacheDirectory: path.join(fake.root, "cross-cache"),
			features: { evalEnabled: false, usesHost: false },
			production: true,
		});
		expect(context.plan).toMatchObject({ mode: "production", lto: true, strip: true });
		expect(context.environment.ZIG_GLOBAL_CACHE_DIR).toContain(
			path.join(fake.root, ".cache/maligator-test/zig"),
		);
		const artifacts = resolveRustArtifacts(context);
		expect(artifacts.cargoArguments).toContain(rustTarget);
		expect(artifacts.cargoArguments).toContain(
			`target.${rustTarget}.rustflags=["-Cforce-unwind-tables=no"]`,
		);
		expect(artifacts.library).toContain(
			`${path.sep}${rustTarget}${path.sep}release${path.sep}`,
		);
		expect(artifacts.nativeToolEnvironment).toMatchObject({
			AR: realpathSync(path.join(fake.bin, "zig")),
			ARFLAGS: "ar",
			CC_KNOWN_WRAPPER_CUSTOM: "zig",
			CRATE_CC_NO_DEFAULTS: "1",
			CFLAGS:
				"-O3 -DNDEBUG -ffunction-sections -fdata-sections -fno-asynchronous-unwind-tables -fno-unwind-tables -fno-sanitize=undefined",
			CXXFLAGS:
				"-O3 -DNDEBUG -ffunction-sections -fdata-sections -fno-asynchronous-unwind-tables -fno-unwind-tables -fno-exceptions -fno-sanitize=undefined",
		});
		const sanitized = resolveRustArtifacts({
			...context,
			environment: { ...context.environment, MAL_ASAN: "1" },
		});
		expect(sanitized.cargoArguments).toEqual([
			"build",
			"--release",
			"--all-features",
			"--target",
			rustTarget,
		]);
		expect(sanitized.nativeToolEnvironment.CFLAGS).not.toContain("-fno-unwind-tables");
		expect(sanitized.nativeToolEnvironment.CXXFLAGS).not.toContain("-fno-unwind-tables");
		const result = buildLocalBinary({
			context,
			name: "cross-output",
			cSource: "int value;",
			verbose: false,
			outDir: path.join(fake.root, "output"),
		});
		expect(result.binaryPath).toBe(path.join(fake.root, "output", "cross-output"));

		const invocations = readFileSync(fake.logPath, "utf-8");
		expect(invocations).toContain("zig cc -target x86_64-linux-gnu");
		expect(invocations).toContain(
			"-fno-omit-frame-pointer -fno-asynchronous-unwind-tables -fno-unwind-tables",
		);
		expect(invocations).toContain("zig ar rcs");
		expect(invocations).toContain(
			`cargo build --release --all-features --target ${rustTarget}`,
		);
		expect(invocations).toContain(
			`cargo-cc ${realpathSync(path.join(fake.bin, "zig"))} cc -target x86_64-linux-gnu`,
		);
		expect(invocations).toContain(`cargo-ar ${realpathSync(path.join(fake.bin, "zig"))}`);
		expect(invocations).toContain("cargo-arflags ar");
		expect(invocations).toContain(
			`cargo-cxx ${realpathSync(path.join(fake.bin, "zig"))} c++ -target x86_64-linux-gnu`,
		);
		expect(invocations).toContain(" -Wl,--gc-sections -lm -lunwind");
		expect(invocations).toContain(" -s -o ");
		expect(invocations).not.toContain("zig objcopy");
	});

	it("rejects unsupported Zig cross targets before probing tools", () => {
		const fake = createFakeToolchain();
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			target: "x86_64-pc-windows-msvc",
		});
		expect(report.toolchain).toBeUndefined();
		expect(report.issues).toContainEqual(
			expect.objectContaining({
				tool: "target",
				required: true,
			}),
		);
		expect(report.issues.find((issue) => issue.tool === "target")?.message).toContain(
			"unsupported cross-build target",
		);
	});

	it("reports a supported but uninstalled Rust cross target", () => {
		const fake = createFakeToolchain();
		const rustTarget = "aarch64-unknown-linux-gnu";
		const pinnedRust = "1.88.4";
		writeFileSync(
			path.join(fake.rustDir, "rust-toolchain.toml"),
			`[toolchain]\nchannel = "${pinnedRust}"\nprofile = "minimal"\n`,
		);
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			target: rustTarget,
		});
		expect(report.toolchain).toBeUndefined();
		expect(report.issues).toContainEqual(
			expect.objectContaining({ tool: "rust-target", required: true }),
		);
		const formatted = formatToolchainReport(report, "linux", true);
		expect(formatted).toContain(`[missing] rust-target`);
		expect(formatted).toContain(
			`rustup toolchain install ${pinnedRust} --profile minimal --target ${rustTarget}`,
		);
	});

	it("caches probes and invalidates when an executable identity/version changes", () => {
		const fake = createFakeToolchain();
		const options = {
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			platform: "linux" as const,
			arch: "x64",
		};
		const first = inspectToolchain(options);
		const afterFirst = compileInvocationCount(fake.logPath);
		const second = inspectToolchain(options);
		expect(first.cacheHit).toBe(false);
		expect(second.cacheHit).toBe(true);
		expect(compileInvocationCount(fake.logPath)).toBe(afterFirst);

		executable(path.join(fake.bin, "fake-cc"), compilerScript("fake cc 2", fake.logPath));
		const invalidated = inspectToolchain(options);
		expect(invalidated.cacheHit).toBe(false);
		expect(invalidated.fingerprint).not.toBe(first.fingerprint);
		expect(compileInvocationCount(fake.logPath)).toBeGreaterThan(afterFirst);
	});

	it("reuses a required toolchain until a selected executable changes", () => {
		const fake = createFakeToolchain();
		const options = {
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			platform: "linux" as const,
			arch: "x64",
		};
		const versionQueries = () =>
			readFileSync(fake.logPath, "utf-8")
				.split("\n")
				.filter((line) => line === "--version").length;
		const first = requireToolchain(options);
		const queried = versionQueries();
		requireToolchain(options);
		expect(versionQueries()).toBe(queried);

		executable(path.join(fake.bin, "fake-cc"), compilerScript("fake cc 2", fake.logPath));
		const replaced = requireToolchain(options);
		expect(replaced.tools.cc.version).toBe("fake cc 2");
		expect(replaced.fingerprint).not.toBe(first.fingerprint);
	});

	it("selects a compiler newly installed earlier on the same PATH", () => {
		const fake = createFakeToolchain();
		const shadow = path.join(fake.root, "shadow-bin");
		mkdirSync(shadow);
		const options = {
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: { ...fake.env, PATH: `${shadow}${path.delimiter}${fake.bin}` },
			platform: "linux" as const,
			arch: "x64",
		};
		expect(requireToolchain(options).tools.cc.version).toBe("fake cc 1");

		executable(path.join(shadow, "fake-cc"), compilerScript("shadow cc", fake.logPath));
		const shadowed = requireToolchain(options);
		expect(shadowed.tools.cc.path).toBe(realpathSync(path.join(shadow, "fake-cc")));
		expect(shadowed.tools.cc.version).toBe("shadow cc");
	});

	it("keeps the fingerprint and probes when identical tools are reinstalled", () => {
		const fake = createFakeToolchain();
		const options = {
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			platform: "linux" as const,
			arch: "x64",
		};
		const first = inspectToolchain(options);
		const afterFirst = compileInvocationCount(fake.logPath);
		for (const name of readdirSync(fake.bin)) {
			const installed = path.join(fake.bin, name);
			const reinstalled = `${installed}.reinstalled`;
			copyFileSync(installed, reinstalled);
			utimesSync(reinstalled, new Date(2001, 0, 1), new Date(2001, 0, 1));
			renameSync(reinstalled, installed);
		}
		const reinstalled = inspectToolchain(options);
		expect(reinstalled.fingerprint).toBe(first.fingerprint);
		expect(reinstalled.cacheHit).toBe(true);
		expect(compileInvocationCount(fake.logPath)).toBe(afterFirst);
	});

	it("selects the matching LLVM archiver for Clang on Linux", () => {
		const fake = createFakeToolchain();
		executable(
			path.join(fake.bin, "fake-cc"),
			compilerScript("Ubuntu clang version 19.1.1", fake.logPath),
		);
		executable(
			path.join(fake.bin, "llvm-ar-19"),
			`if [ "$1" = "--version" ]; then printf '%s\\n' "LLVM version 19.1.1"; exit 0; fi
printf 'llvm-ar-19 %s\\n' "$*" >> '${fake.logPath}'
printf '!<arch>\\n' > "$2"
`,
		);
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			platform: "linux",
		});
		expect(report.toolchain?.tools.ar.path).toBe(
			realpathSync(path.join(fake.bin, "llvm-ar-19")),
		);
		expect(readFileSync(fake.logPath, "utf8")).toContain("llvm-ar-19 rcs");
	});

	it("retries required probes after an ambient linker becomes available", () => {
		const fake = createFakeToolchain();
		const readinessFile = path.join(fake.root, "linker-ready");
		executable(
			path.join(fake.bin, "fake-cc"),
			compilerScript("fake cc 1", fake.logPath, true, true, readinessFile),
		);
		executable(
			path.join(fake.bin, "fake-cxx"),
			compilerScript("fake cxx 1", fake.logPath, true, true, readinessFile),
		);
		const options = {
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			platform: "linux" as const,
			arch: "x64",
			needsCxx: true,
		};
		const unavailable = inspectToolchain(options);
		expect(unavailable.toolchain).toBeUndefined();
		expect(unavailable.cacheHit).toBe(false);

		writeFileSync(readinessFile, "");
		const available = inspectToolchain(options);
		expect(available.toolchain).toBeDefined();
		expect(available.cacheHit).toBe(false);
	});

	it("reports a missing CXX as required only for builds that link the URL runtime", () => {
		const fake = createFakeToolchain();
		const env = { ...fake.env, CXX: "missing-cxx" };
		const withoutWeb = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env,
			needsCxx: false,
			platform: "linux",
		});
		const withWeb = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env,
			needsCxx: true,
			platform: "linux",
		});

		expect(withoutWeb.toolchain).toBeDefined();
		expect(withoutWeb.issues).toContainEqual(
			expect.objectContaining({ tool: "cxx", required: false }),
		);
		expect(withWeb.toolchain).toBeUndefined();
		expect(withWeb.issues).toContainEqual(
			expect.objectContaining({ tool: "cxx", required: true }),
		);
	});

	it("passes the selected compiler to runtime compilation and the final native link", () => {
		const fake = createFakeToolchain();
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		});
		expect(report.toolchain).toBeDefined();
		const toolchain = report.toolchain!;
		const phases: Array<{
			phase: string;
			durationMs: number;
			units?: number;
			bytes?: number;
			cache?: "hit" | "miss";
		}> = [];
		const commands: Array<{ tool: string; args: ReadonlyArray<string> }> = [];
		const commandResources: Array<{
			tool: string;
			durationMs: number;
			userCpuMs: number;
			systemCpuMs: number;
			peakRssBytes?: number;
		}> = [];
		const binaryEvents: Array<{ hit: boolean; path: string }> = [];
		const context = resolveNativeBuildContext({
			toolchain,
			cacheDirectory: path.join(fake.root, "cache"),
			features: {
				evalEnabled: false,
				usesHost: false,
			},
			onBuildPhase: (event) => phases.push(event),
			onCommand: (event) => commands.push(event),
			measureCommandResources: true,
			onCommandResource: (event) => commandResources.push(event),
			onCacheEvent: (event) => {
				if (event.artifact === "binary") binaryEvents.push(event);
			},
		});
		const result = buildLocalBinary({
			context,
			name: "fake-output",
			cSource: ["int value;", "int other_value;"],
			verbose: false,
			outDir: fake.root,
		});
		const { binaryPath: binary, artifacts } = result;

		const invocations = readFileSync(fake.logPath, "utf-8");
		expect(result.context).toBe(context);
		expect(artifacts.linkArgs).toEqual([
			...artifacts.c.linkArgs,
			...artifacts.rust.linkArgs,
		]);
		expect(invocations).toContain("runtime/src/vm.c");
		expect(invocations).toContain("ar rcs");
		expect(invocations).toContain(`${binary}.c`);
		expect(invocations).toMatch(
			new RegExp(
				`${binary.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.source-[a-f0-9]+\\.c`,
			),
		);
		expect(invocations).toContain(`-o ${binary}`);
		expect(existsSync(`${binary}.c`)).toBe(true);
		expect(phases.findIndex((phase) => phase.phase === "write generated C")).toBeLessThan(
			phases.findIndex((phase) => phase.phase === "runtime"),
		);
		expect(phases.every((phase) => phase.durationMs >= 0)).toBe(true);
		expect(phases.find((phase) => phase.phase === "write generated C")).toMatchObject({
			units: 2,
			bytes: Buffer.byteLength("int value;") + Buffer.byteLength("int other_value;"),
		});
		expect(
			phases.find((phase) => phase.phase === "generated C projection"),
		).toMatchObject({
			units: 3,
		});
		expect(
			phases.find((phase) => phase.phase === "generated C objects")?.bytes,
		).toBeGreaterThan(0);
		expect(commands.some((command) => command.tool === toolchain.tools.cargo?.path)).toBe(
			true,
		);
		expect(
			commands.some(
				(command) =>
					command.tool === toolchain.tools.cc.path && command.args.includes("-c"),
			),
		).toBe(true);
		expect(commandResources.length).toBeGreaterThan(0);
		expect(commandResources.every((event) => event.durationMs >= 0)).toBe(true);
		expect(commandResources.every((event) => (event.peakRssBytes ?? 0) > 0)).toBe(true);
		expect(result.measurements.objects).toHaveLength(3);
		expect(result.measurements.objects.map((event) => event.role)).toEqual([
			"generated",
			"generated",
			"driver",
		]);
		expect(result.measurements.cToObjectDurationMs).toBeGreaterThanOrEqual(0);
		expect(result.measurements.linkDurationMs).toBeGreaterThanOrEqual(0);
		expect(result.measurements.linkCache).toBe("miss");
		expect(binaryEvents.map((event) => event.hit)).toEqual([false]);

		phases.length = 0;
		commands.length = 0;
		binaryEvents.length = 0;
		writeFileSync(binary, "corrupt");
		writeFileSync(fake.logPath, "");
		buildLocalBinary({
			context,
			name: "fake-output",
			cSource: ["int value;", "int other_value;"],
			verbose: false,
			outDir: fake.root,
		});
		expect(binaryEvents.map((event) => event.hit)).toEqual([true]);
		expect(phases.find((phase) => phase.phase === "link")?.cache).toBe("hit");
		expect(commands).toEqual([]);
		expect(readFileSync(binary, "utf-8")).not.toBe("corrupt");

		writeFileSync(binaryEvents[0]!.path, "corrupt");
		commands.length = 0;
		binaryEvents.length = 0;
		buildLocalBinary({
			context,
			name: "fake-output",
			cSource: ["int value;", "int other_value;"],
			verbose: false,
			outDir: fake.root,
		});
		expect(binaryEvents.map((event) => event.hit)).toEqual([false]);
		expect(commands.some((command) => command.args.includes("-o"))).toBe(true);

		commands.length = 0;
		binaryEvents.length = 0;
		buildLocalBinary({
			context,
			name: "same-content-different-output",
			cSource: ["int value;", "int other_value;"],
			verbose: false,
			outDir: fake.root,
		});
		expect(binaryEvents.map((event) => event.hit)).toEqual([true]);
		expect(
			commands.some(
				(command) => command.args.includes("-o") && !command.args.includes("-c"),
			),
		).toBe(false);
	});

	it("reuses content-addressed generated C objects independently", () => {
		const fake = createFakeToolchain();
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		});
		const context = resolveNativeBuildContext({
			toolchain: report.toolchain!,
			cacheDirectory: path.join(fake.root, "cache"),
			features: { evalEnabled: false, usesHost: false },
		});
		const events: Array<GeneratedObjectMeasurement> = [];
		const build = (secondSource: string) =>
			buildLocalBinary({
				context,
				name: "generated-cache",
				cSource: ["int first_value;", secondSource],
				verbose: false,
				outDir: fake.root,
				onGeneratedObject: (event) => events.push(event),
			});

		build("int second_value;");
		expect(events.map((event) => event.cache)).toEqual(["miss", "miss", "miss"]);
		expect(events.map((event) => event.unit)).toEqual([
			expect.stringMatching(/^source-[a-f0-9]{16}$/),
			expect.stringMatching(/^source-[a-f0-9]{16}$/),
			"<runtime>/test262_main.c",
		]);
		expect(events.every((event) => event.sourceBytes > 0 && event.objectBytes > 0)).toBe(
			true,
		);
		expect(
			events.every(
				(event) =>
					event.compileDurationMs !== null &&
					event.userCpuMs !== null &&
					event.systemCpuMs !== null &&
					(event.peakRssBytes ?? 0) > 0,
			),
		).toBe(true);
		const firstCompileLog = readFileSync(fake.logPath, "utf-8");
		expect(firstCompileLog).toContain("=<generated>/");
		expect(firstCompileLog).toContain("=<runtime>/test262_main.c");

		events.length = 0;
		writeFileSync(fake.logPath, "");
		build("int second_value;");
		expect(events.map((event) => event.cache)).toEqual(["hit", "hit", "hit"]);
		expect(events.every((event) => event.compileDurationMs === null)).toBe(true);
		expect(readFileSync(fake.logPath, "utf-8")).not.toContain(" -c ");

		writeFileSync(events[0]!.path, "corrupt");
		events.length = 0;
		build("int second_value;");
		expect(events.map((event) => event.cache)).toEqual(["miss", "hit", "hit"]);

		events.length = 0;
		build("int changed_value;");
		expect(events.map((event) => event.cache)).toEqual(["hit", "miss", "hit"]);
	});

	it("keys generated objects by stable unit identities and their expanded input", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		writeFileSync(
			path.join(runtimeDirectory, "src/code-only.h"),
			"#define CODE_ONLY_ABI 1\n",
		);
		const toolchain = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		}).toolchain!;
		const context = resolveNativeBuildContext({
			toolchain,
			runtimeDirectory,
			cacheDirectory: path.join(fake.root, "stable-unit-cache"),
			features: { evalEnabled: false, usesHost: false },
		});
		const events: Array<GeneratedObjectMeasurement> = [];
		const build = (codeSource: string) =>
			buildLocalBinary({
				context,
				name: "stable-units",
				cSource: [
					{
						id: "data-010",
						kind: "data",
						sourceChunks: ["int data_value;"],
						sourceCodeUnits: "int data_value;".length,
						headerFiles: ["vm.h"],
						definitions: [
							{ kind: "data array", symbol: "data_value", sourceCodeUnits: 15 },
						],
					},
					{
						id: "code-101",
						kind: "code",
						sourceChunks: [codeSource],
						sourceCodeUnits: codeSource.length,
						headerFiles: ["vm.h", "code-only.h"],
						definitions: [
							{ kind: "compiled function", symbol: "code_value", sourceCodeUnits: 15 },
						],
					},
				],
				verbose: false,
				outDir: fake.root,
				onGeneratedObject: (event) => events.push(event),
			});

		build("int code_value;");
		expect(events.map((event) => event.cache)).toEqual(["miss", "miss", "miss"]);
		events.length = 0;
		build("int changed_code_value;");
		expect(events.map((event) => [event.unit, event.cache])).toEqual([
			["data-010", "hit"],
			["code-101", "miss"],
			["<runtime>/test262_main.c", "hit"],
		]);
		expect(events[1]!.scheduledCompileDurationMs).toBeGreaterThanOrEqual(0);

		events.length = 0;
		writeFileSync(
			path.join(runtimeDirectory, "src/code-only.h"),
			"#define CODE_ONLY_ABI 2\n",
		);
		build("int changed_code_value;");
		// This fake compiler's -E copies the unit, so the header edit leaves both expanded inputs unchanged.
		expect(
			events
				.filter((event) => event.role === "generated")
				.map((event) => [event.unit, event.cache]),
		).toEqual([
			["data-010", "hit"],
			["code-101", "hit"],
		]);
	});

	it("uses one production plan for archive/final LTO and post-link stripping", () => {
		const fake = createFakeToolchain();
		try {
			const runtimeDirectory = createMinimalRuntime(fake);
			const report = inspectToolchain({
				rootDir: fake.root,
				rustDir: fake.rustDir,
				env: fake.env,
				needsCxx: false,
				platform: "linux",
			});
			expect(report.toolchain).toBeDefined();
			const toolchain = report.toolchain!;
			const production = selectNativeBuildPlan(toolchain, "production");
			const ccInvocations: Array<ReadonlyArray<string>> = [];
			const context = resolveNativeBuildContext({
				toolchain,
				runtimeDirectory,
				plan: production,
				cacheDirectory: path.join(fake.root, "cache"),
				features: {
					evalEnabled: false,
					usesHost: false,
					intlFeatures: ["intl-segmenter"],
				},
				onCommand: ({ tool, args }) => {
					if (tool === toolchain.tools.cc.path) ccInvocations.push(args);
				},
			});
			writeFileSync(fake.logPath, "");
			const { binaryPath: binary } = buildLocalBinary({
				context,
				name: "production-output",
				cSource: "int value;",
				verbose: false,
				outDir: fake.root,
			});

			const preprocessing = ccInvocations.filter((args) => args.includes("-E"));
			expect(preprocessing).toContainEqual(
				expect.arrayContaining([path.join(runtimeDirectory, "src/engine.c")]),
			);
			for (const args of preprocessing) {
				expect(args).toEqual(expect.arrayContaining(context.features.cDefines));
			}

			const productionFlags = ["-O2", "-g0", "-flto=thin"];
			const compilations = ccInvocations.filter((args) => args.includes("-c"));
			expect(compilations).not.toHaveLength(0);
			for (const args of compilations) {
				expect(args).toEqual(expect.arrayContaining(productionFlags));
			}
			const link = ccInvocations.find((args) => args.at(-1) === binary);
			expect(link).toEqual(
				expect.arrayContaining([
					...productionFlags,
					expect.stringMatching(/^-Wl,--thinlto-cache-dir=/),
				]),
			);
			expect(readFileSync(fake.logPath, "utf-8")).toContain(
				`strip --strip-all ${binary}`,
			);

			writeFileSync(fake.logPath, "");
			buildLocalBinary({
				context,
				name: "production-output",
				cSource: "int value;",
				verbose: false,
				outDir: fake.root,
			});
			expect(readFileSync(fake.logPath, "utf-8")).toBe("");
		} finally {
			rmSync(fake.root, { recursive: true, force: true });
		}
	});

	it("optimizes profile builds like production but keeps their symbols", () => {
		const fake = createFakeToolchain();
		try {
			const runtimeDirectory = createMinimalRuntime(fake);
			const { toolchain } = inspectToolchain({
				rootDir: fake.root,
				rustDir: fake.rustDir,
				env: fake.env,
				needsCxx: false,
				platform: "linux",
			});
			expect(toolchain?.probes.strip).toBe(true);
			const ccInvocations: Array<ReadonlyArray<string>> = [];
			const context = resolveNativeBuildContext({
				toolchain: toolchain!,
				runtimeDirectory,
				plan: selectNativeBuildPlan(toolchain!, "profile"),
				cacheDirectory: path.join(fake.root, "cache"),
				features: { evalEnabled: false, usesHost: false },
				onCommand: ({ tool, args }) => {
					if (tool === toolchain!.tools.cc.path) ccInvocations.push(args);
				},
			});
			writeFileSync(fake.logPath, "");
			const { binaryPath: binary } = buildLocalBinary({
				context,
				name: "profile-output",
				cSource: "int value;",
				verbose: false,
				outDir: fake.root,
			});

			const link = ccInvocations.find((args) => args.at(-1) === binary);
			expect(link).toEqual(expect.arrayContaining(["-O2", "-g0", "-flto=thin"]));
			expect(readFileSync(fake.logPath, "utf-8")).not.toContain(
				`strip --strip-all ${binary}`,
			);
		} finally {
			rmSync(fake.root, { recursive: true, force: true });
		}
	});

	it("keeps the binary but never caches a failed post-link strip", () => {
		const fake = createFakeToolchain();
		const { toolchain } = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		});
		expect(toolchain).toBeDefined();
		expect(toolchain!.probes.strip).toBe(true);
		executable(toolchain!.tools.strip!.path, "exit 1\n");
		const binaryHits: Array<boolean> = [];
		const warnings: Array<string> = [];
		const context = resolveNativeBuildContext({
			toolchain: toolchain!,
			production: true,
			cacheDirectory: path.join(fake.root, "cache"),
			features: { evalEnabled: false, usesHost: false },
			onCacheEvent: (event) => {
				if (event.artifact === "binary") binaryHits.push(event.hit);
			},
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			const { binaryPath } = buildLocalBinary({
				context,
				name: "strip-failure",
				cSource: "int value;",
				verbose: false,
				outDir: fake.root,
				onWarning: (warning) => warnings.push(warning),
			});
			expect(existsSync(binaryPath)).toBe(true);
		}
		expect(binaryHits).toEqual([false, false]);
		expect(warnings).toHaveLength(2);
		for (const warning of warnings) {
			expect(warning).toContain("symbol stripping failed after a successful probe");
		}
	});

	it("keeps development at O2 unstripped and falls back when production options fail probes", () => {
		const fake = createFakeToolchain({ lto: false, strip: false });
		const runtimeDirectory = createMinimalRuntime(fake);
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		});
		expect(report.toolchain).toBeDefined();
		const toolchain = report.toolchain!;
		const development = selectNativeBuildPlan(toolchain, "development");
		const production = selectNativeBuildPlan(toolchain, "production");
		expect(development).toMatchObject({ lto: false, strip: false, warnings: [] });
		expect(production).toMatchObject({ lto: false, strip: false });
		expect(production.warnings.join("\n")).toMatch(/LTO.*unsupported/);
		expect(production.warnings.join("\n")).toMatch(/stripping.*unsupported/);

		writeFileSync(fake.logPath, "");
		const developmentContext = resolveNativeBuildContext({
			toolchain,
			runtimeDirectory,
			plan: development,
			cacheDirectory: path.join(fake.root, "development-cache"),
			features: { evalEnabled: false, usesHost: false },
		});
		buildLocalBinary({
			context: developmentContext,
			name: "development-output",
			cSource: "int value;",
			verbose: false,
			outDir: fake.root,
		});
		const developmentInvocation = readFileSync(fake.logPath, "utf-8");
		expect(developmentInvocation).toContain("-O2 -g0");
		expect(developmentInvocation).not.toContain("-flto");
		expect(developmentInvocation).not.toContain("strip ");

		writeFileSync(fake.logPath, "");
		const productionContext = resolveNativeBuildContext({
			toolchain,
			runtimeDirectory,
			plan: production,
			cacheDirectory: path.join(fake.root, "production-cache"),
			features: { evalEnabled: false, usesHost: false },
		});
		buildLocalBinary({
			context: productionContext,
			name: "fallback-output",
			cSource: "int value;",
			verbose: false,
			outDir: fake.root,
		});
		const invocation = readFileSync(fake.logPath, "utf-8");
		expect(invocation).toContain("-O2 -g0");
		expect(invocation).not.toContain("-flto");
		expect(invocation).not.toContain("strip ");
	});

	it("caches ThinLTO through the linker plugin when the linker is not lld", () => {
		const fake = createFakeToolchain({ lldThinLtoCache: false });
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		});
		expect(report.probes).toMatchObject({
			ltoFlags: ["-flto=thin"],
			thinLtoCache: "plugin",
		});
		const context = resolveNativeBuildContext({
			toolchain: report.toolchain!,
			plan: selectNativeBuildPlan(report.toolchain!, "production"),
			cacheDirectory: path.join(fake.root, "cache"),
			features: { evalEnabled: false, usesHost: false },
		});
		writeFileSync(fake.logPath, "");

		buildLocalBinary({
			context,
			name: "plugin-cache",
			cSource: "int value;",
			verbose: false,
			outDir: fake.root,
		});

		const links = readFileSync(fake.logPath, "utf-8")
			.split("\n")
			.filter((line) => line.includes("-o") && !line.includes(" -c "));
		expect(links.some((line) => line.includes("-Wl,-plugin-opt,cache-dir="))).toBe(true);
		expect(links.some((line) => line.includes("--thinlto-cache-dir="))).toBe(false);
	});

	it.each(["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"])(
		"omits inactive ThinLTO cache flags from production %s links",
		(sanitizer) => {
			const fake = createFakeToolchain({ lldThinLtoCache: false });
			try {
				const report = inspectToolchain({
					rootDir: fake.root,
					rustDir: fake.rustDir,
					env: fake.env,
					needsCxx: false,
					platform: "linux",
				});
				const context = resolveNativeBuildContext({
					toolchain: report.toolchain!,
					production: true,
					cacheDirectory: path.join(fake.root, "cache"),
					features: { evalEnabled: false, usesHost: false },
					environment: { ...fake.env, [sanitizer]: "1" },
				});
				writeFileSync(fake.logPath, "");
				buildLocalBinary({
					context,
					name: "sanitizer-output",
					cSource: "int value;",
					verbose: false,
					outDir: fake.root,
				});
				const links = readFileSync(fake.logPath, "utf-8")
					.split("\n")
					.filter((line) => line.includes("-o") && !line.includes(" -c "));
				expect(links.some((line) => line.includes("-fsanitize="))).toBe(true);
				for (const link of links) {
					expect(link).not.toContain("-flto");
					expect(link).not.toContain("-Wl,-plugin-opt,cache-dir=");
					expect(link).not.toContain("--thinlto-cache-dir=");
				}
			} finally {
				rmSync(fake.root, { recursive: true, force: true });
			}
		},
	);

	it("falls back to full LTO when ThinLTO is unavailable", () => {
		const fake = createFakeToolchain({ thinLto: false });
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: fake.rustDir,
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		});
		expect(report.probes).toMatchObject({ lto: true, ltoFlags: ["-flto"] });
		expect(selectNativeBuildPlan(report.toolchain!, "production")).toMatchObject({
			lto: true,
			ltoFlags: ["-flto"],
		});
	});

	it("separates runtime cache keys by source, config, toolchain, and environment", () => {
		const base = {
			compileArguments: ["-std=c2x", "-O2", "-c", "<source>"],
			environmentFingerprint: "environment-a",
			sourceHash: "source-a",
			toolchainFingerprint: "toolchain-a",
			target: "target-a",
		};
		const key = runtimeArtifactKey(base);
		expect(runtimeArtifactKey({ ...base, sourceHash: "source-b" })).not.toBe(key);
		expect(
			runtimeArtifactKey({
				...base,
				compileArguments: [...base.compileArguments, "-DOTHER"],
			}),
		).not.toBe(key);
		expect(runtimeArtifactKey({ ...base, toolchainFingerprint: "toolchain-b" })).not.toBe(
			key,
		);
		expect(
			runtimeArtifactKey({ ...base, environmentFingerprint: "environment-b" }),
		).not.toBe(key);
		const development = { ...base, mode: "development" };
		const production = { ...base, mode: "production" };
		expect(runtimeArtifactKey(development)).toBe(runtimeArtifactKey(production));
	});

	it("keys generated objects by runtime headers rather than implementations", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const initial = runtimeHeaderHash(runtimeDirectory);

		writeFileSync(path.join(runtimeDirectory, "src/engine.c"), "int engine_value = 2;\n");
		expect(runtimeHeaderHash(runtimeDirectory)).toBe(initial);

		writeFileSync(
			path.join(runtimeDirectory, "rust/include/mal.h"),
			"#define MAL_ABI 2\n",
		);
		expect(runtimeHeaderHash(runtimeDirectory)).not.toBe(initial);
		const afterHeader = runtimeHeaderHash(runtimeDirectory);
		const include = path.join(runtimeDirectory, "src/generated/entries.inc");
		mkdirSync(path.dirname(include), { recursive: true });
		writeFileSync(include, "ENTRY(first)\n");
		const afterInclude = runtimeHeaderHash(runtimeDirectory);
		expect(afterInclude).not.toBe(afterHeader);
		writeFileSync(include, "ENTRY(other)\n");
		expect(runtimeHeaderHash(runtimeDirectory)).not.toBe(afterInclude);
	});

	it("uses the same native source identities across host collations", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const rustDirectory = path.join(runtimeDirectory, "rust");
		for (const name of ["part", "part_child"]) {
			writeFileSync(path.join(runtimeDirectory, "src", `${name}.h`), name);
			writeFileSync(path.join(rustDirectory, "src", `${name}.rs`), name);
		}
		const identities = () => [
			runtimeHeaderHash(runtimeDirectory),
			rustSourceDigest(rustDirectory),
		];
		const expected = identities();
		const collator = vi
			.spyOn(String.prototype, "localeCompare")
			.mockImplementation(function (this: string, other: string) {
				return this === other ? 0 : this < other ? 1 : -1;
			});
		try {
			expect(identities()).toEqual(expected);
		} finally {
			collator.mockRestore();
		}
	});

	it("narrows generated header identity to each transitive include closure", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		writeFileSync(path.join(runtimeDirectory, "src/vm.h"), '#include "value.h"\n');
		writeFileSync(path.join(runtimeDirectory, "src/value.h"), "#define VALUE_ABI 1\n");
		writeFileSync(path.join(runtimeDirectory, "src/code-only.h"), "#define CODE_ABI 1\n");

		const initial = generatedHeaderDependencyHash(runtimeDirectory, ["vm.h"]);
		writeFileSync(path.join(runtimeDirectory, "src/code-only.h"), "#define CODE_ABI 2\n");
		expect(generatedHeaderDependencyHash(runtimeDirectory, ["vm.h"])).toBe(initial);
		writeFileSync(path.join(runtimeDirectory, "src/value.h"), "#define VALUE_ABI 2\n");
		expect(generatedHeaderDependencyHash(runtimeDirectory, ["vm.h"])).not.toBe(initial);
	});

	it("compiles SQLite into every runtime archive with isolated vendor includes", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const sqliteDirectory = path.join(runtimeDirectory, "vendor/sqlite");
		const sqliteAdapter = path.join(runtimeDirectory, "src/host/sqlite.c");
		mkdirSync(sqliteDirectory, { recursive: true });
		writeFileSync(path.join(sqliteDirectory, "sqlite3.c"), "int sqlite_value = 1;\n");
		writeFileSync(path.join(sqliteDirectory, "sqlite3.h"), "#pragma once\n");
		writeFileSync(sqliteAdapter, '#include "sqlite3.h"\nint sqlite_adapter;\n');
		const toolchain = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		}).toolchain!;
		ensureNativeArtifacts(
			resolveNativeBuildContext({
				toolchain,
				runtimeDirectory,
				cacheDirectory: path.join(fake.root, "sqlite-cache"),
				features: { evalEnabled: false, usesHost: false },
			}),
		);
		const invocations = readFileSync(fake.logPath, "utf-8").split("\n");
		const sqliteInvocation = invocations.find((line) =>
			line.includes("vendor/sqlite/sqlite3.c"),
		);
		const adapterInvocation = invocations.find((line) => line.includes(sqliteAdapter));
		expect(sqliteInvocation).toContain(`-I ${sqliteDirectory}`);
		expect(sqliteInvocation).not.toContain(`-I ${path.join(runtimeDirectory, "src")}`);
		expect(adapterInvocation).toContain(`-I ${sqliteDirectory}`);
	});

	it.each([
		["linux", true],
		["darwin", false],
	] as const)(
		"gives %s runtime objects per-function sections only where ELF needs them",
		(platform, sectioned) => {
			const fake = createFakeToolchain();
			try {
				const runtimeDirectory = createMinimalRuntime(fake);
				const toolchain = inspectToolchain({
					rootDir: fake.root,
					rustDir: path.join(runtimeDirectory, "rust"),
					env: fake.env,
					needsCxx: false,
					platform,
				}).toolchain!;
				expect(toolchain.probes.sectionGcLinkArgs).not.toEqual([]);
				ensureNativeArtifacts(
					resolveNativeBuildContext({
						toolchain,
						runtimeDirectory,
						cacheDirectory: path.join(fake.root, "sections-cache"),
						features: { evalEnabled: false, usesHost: false },
					}),
				);
				const engineCompile = readFileSync(fake.logPath, "utf-8")
					.split("\n")
					.find((line) => line.includes(" -c ") && line.includes(".i "));
				expect(engineCompile).toBeDefined();
				expect(engineCompile!.includes("-ffunction-sections -fdata-sections")).toBe(
					sectioned,
				);
			} finally {
				rmSync(fake.root, { recursive: true, force: true });
			}
		},
	);

	it("fingerprints only build environment and snapshots it for native subprocesses", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const toolchain = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		}).toolchain!;
		const baseFingerprint = nativeBuildEnvironmentFingerprint({
			...fake.env,
			CFLAGS: "-DVALUE=1",
			CARGO_REGISTRIES_PRIVATE_TOKEN: "first-token",
			UNRELATED_SECRET: "first",
		});
		expect(
			nativeBuildEnvironmentFingerprint({
				...fake.env,
				CFLAGS: "-DVALUE=1",
				CARGO_REGISTRIES_PRIVATE_TOKEN: "second-token",
				UNRELATED_SECRET: "second",
			}),
		).toBe(baseFingerprint);
		expect(
			nativeBuildEnvironmentFingerprint({
				...fake.env,
				CFLAGS: "-DVALUE=1",
				MAL_GC_STRESS: "1",
				MAL_GC_VERIFY: "1",
				MAL_GC_THRESHOLD: "64",
			}),
		).toBe(baseFingerprint);
		expect(
			nativeBuildEnvironmentFingerprint({ ...fake.env, CFLAGS: "-DVALUE=2" }),
		).not.toBe(baseFingerprint);

		const environment = { ...fake.env, MAL_TEST_BUILD_ENV: "snapshot" };
		const context = resolveNativeBuildContext({
			toolchain,
			runtimeDirectory,
			cacheDirectory: path.join(fake.root, "snapshot-cache"),
			environment,
			features: { evalEnabled: false, usesHost: false },
		});
		environment.MAL_TEST_BUILD_ENV = "mutated";
		ensureNativeArtifacts(context);
		const invocations = readFileSync(fake.logPath, "utf-8");
		expect(invocations).toContain("cc-env snapshot");
		expect(invocations).toContain("ar-env snapshot");
		expect(invocations).toContain("cargo-env snapshot");
	});

	it("invalidates C and Rust keys for relevant environment changes", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const toolchain = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		}).toolchain!;
		const context = (rustflags: string) =>
			resolveNativeBuildContext({
				toolchain,
				runtimeDirectory,
				cacheDirectory: path.join(fake.root, "environment-cache"),
				environment: { ...fake.env, RUSTFLAGS: rustflags },
				features: { evalEnabled: false, usesHost: false },
			});
		const first = context("-Copt-level=1");
		const second = context("-Copt-level=2");
		expect(first.environmentFingerprint).not.toBe(second.environmentFingerprint);
		expect(resolveRustArtifacts(first).library).not.toBe(
			resolveRustArtifacts(second).library,
		);
	});

	it("shares one Rust archive across native build configurations", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const toolchain = (needsCxx: boolean) =>
			inspectToolchain({
				rootDir: fake.root,
				rustDir: path.join(runtimeDirectory, "rust"),
				env: fake.env,
				needsCxx,
				platform: "linux",
			}).toolchain!;
		const cacheDirectory = path.join(fake.root, "native-cache");
		const build = (selected: Toolchain, features: NativeFeatureInput) =>
			ensureRustArtifacts(
				resolveNativeBuildContext({
					runtimeDirectory,
					cacheDirectory,
					toolchain: selected,
					plan: selectNativeBuildPlan(selected, "development"),
					features,
				}),
			);
		const cargoCompileCount = () =>
			readFileSync(fake.logPath, "utf-8")
				.split("\n")
				.filter(
					(line) => line.startsWith("cargo build ") && !line.includes("--message-format"),
				).length;
		writeFileSync(fake.logPath, "");

		const lean = build(toolchain(false), {
			intlFeatures: ["intl-collator"],
			usesHost: false,
			regexpEnabled: false,
		});
		const hosted = build(toolchain(true), {
			usesHost: true,
		});

		expect(hosted.cacheKey).toBe(lean.cacheKey);
		expect(hosted.library).toBe(lean.library);
		expect(cargoCompileCount()).toBe(1);

		writeFileSync(
			path.join(runtimeDirectory, "rust/src/lib.rs"),
			"pub fn value() -> i32 { 2 }\n",
		);
		const changedSource = build(toolchain(false), { usesHost: false });
		expect(changedSource.cacheKey).not.toBe(lean.cacheKey);
		expect(changedSource.targetDirectory).not.toBe(lean.targetDirectory);
		expect(cargoCompileCount()).toBe(2);
	});

	it("derives coherent C defines and Cargo features from one feature spec", () => {
		const features = normalizeNativeFeatures({
			intlFeatures: ["intl-segmenter"],
			usesHost: false,
			regexpEnabled: false,
		});
		expect(features.cargoFeatures).toEqual(["intl-segmenter", "temporal"]);
	});

	it("compiles the same C runtime for with or without host installers, RegExp, and eval", () => {
		const defines = [
			{ usesHost: false },
			{ usesHost: true },
			{ regexpEnabled: false },
			{ evalEnabled: false },
		].map((features) => normalizeNativeFeatures(features).cDefines);
		expect(new Set(defines.map((entry) => JSON.stringify(entry))).size).toBe(1);
	});

	it("re-derives backend arrays supplied on a native feature spec", () => {
		const fake = createFakeToolchain();
		try {
			const toolchain = inspectToolchain({
				rootDir: fake.root,
				rustDir: fake.rustDir,
				env: fake.env,
				needsCxx: false,
				platform: "linux",
			}).toolchain!;
			const expected = normalizeNativeFeatures({
				evalEnabled: false,
				realmsEnabled: false,
				intlEnabled: false,
				usesHost: true,
				regexpEnabled: false,
				temporalEnabled: false,

				intlFeatures: [],
			});
			const context = resolveNativeBuildContext({
				toolchain,
				features: {
					...expected,
					cDefines: ["-DMAL_EVAL=1"],
					cargoFeatures: ["stale"],
				},
			});
			expect(context.features.cDefines).toEqual(expected.cDefines);
			expect(context.features.cargoFeatures).toEqual(expected.cargoFeatures);
		} finally {
			rmSync(fake.root, { recursive: true, force: true });
		}
	});

	it("materializes each generated unit before preparing the next root", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		try {
			const toolchain = inspectToolchain({
				rootDir: fake.root,
				rustDir: path.join(runtimeDirectory, "rust"),
				env: fake.env,
				needsCxx: false,
				platform: "linux",
			}).toolchain!;
			const context = resolveNativeBuildContext({
				toolchain,
				runtimeDirectory,
				cacheDirectory: path.join(fake.root, "cache"),
				features: { evalEnabled: false, usesHost: false },
			});
			const options = { context, name: "streamed", outDir: fake.root };
			const first = "int first;\n";
			const second = "int second;\n";
			function* sources() {
				yield first;
				expect(readFileSync(path.join(fake.root, "streamed.c"), "utf8")).toBe(first);
				yield second;
			}
			const prepared = prepareGeneratedSources(options, sources());
			const result = buildLocalBinary({ ...options, cSource: prepared, verbose: false });
			expect(existsSync(result.binaryPath)).toBe(true);
			for (const [index, source] of [first, second].entries()) {
				const unit = prepared.units[index]!;
				expect(readFileSync(unit.sourcePath, "utf8")).toBe(source);
				expect(
					result.measurements.objects.find((object) => object.unit === unit.unitId),
				).toMatchObject({
					sourceBytes: Buffer.byteLength(source),
				});
			}
		} finally {
			rmSync(fake.root, { recursive: true, force: true });
		}
	});

	it("recompiles only the edited runtime source after restoring an archive-hit job's cache", () => {
		const fake = createFakeToolchain();
		vi.stubEnv("GITHUB_OUTPUT", "");
		vi.stubEnv("GITHUB_ENV", "");
		try {
			const runtimeDirectory = createMinimalRuntime(fake);
			mkdirSync(path.join(runtimeDirectory, "src/eval"));
			writeFileSync(
				path.join(runtimeDirectory, "src/eval/eval_component.c"),
				"int compiler;\n",
			);
			const toolchain = inspectToolchain({
				rootDir: fake.root,
				rustDir: path.join(runtimeDirectory, "rust"),
				env: fake.env,
				needsCxx: false,
				platform: "linux",
			}).toolchain!;
			const build = (cacheDirectory: string) =>
				ensureNativeArtifacts(
					resolveNativeBuildContext({
						toolchain,
						runtimeDirectory,
						cacheDirectory,
						environment: fake.env,
						features: { evalEnabled: true, usesHost: false },
						compilerBake: { kind: "bytes", bytes: new Uint8Array([1]) },
					}),
				);
			const root = path.join(fake.root, "cache");
			build(root);
			const importedAt = Date.now() - 10_000;
			const previousRun = new Date(importedAt - 10_000);
			for (const file of snapshotContents(root)) {
				utimesSync(path.join(root, file), previousRun, previousRun);
			}
			build(root);
			const snapshot = path.join(fake.root, "snapshot");
			exportSnapshot(snapshot, root, { usedSinceMs: importedAt });
			const restored = path.join(fake.root, "restored");
			importSnapshot(snapshot, restored);

			writeFileSync(
				path.join(runtimeDirectory, "src/engine.c"),
				"int engine_value = 2;\n",
			);
			const before = compileInvocationCount(fake.logPath);
			build(restored);
			expect(compileInvocationCount(fake.logPath) - before).toBe(1);
		} finally {
			vi.unstubAllEnvs();
			rmSync(fake.root, { recursive: true, force: true });
		}
	});

	it("invalidates changed and incomplete runtime artifacts", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const environment = {
			...fake.env,
			CARGO_HOME: path.join(fake.root, "cargo-home"),
		};
		const toolchain = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: environment,
			needsCxx: false,
			platform: "linux",
		}).toolchain!;
		const events: Array<boolean> = [];
		const cacheDirectory = path.join(fake.root, "native-cache");
		const context = resolveNativeBuildContext({
			toolchain,
			runtimeDirectory,
			cacheDirectory,
			environment,
			features: {
				evalEnabled: false,
				usesHost: false,
			},
			compilerBake: {
				kind: "source",
				sourceDirectory: path.resolve("src"),
				entrypoint: path.resolve("src/compiler/pipeline/eval-compiler-entry.mts"),
				bake: () => {
					throw new Error("eval-off build baked the compiler wire");
				},
			},
			onCacheEvent: (event: {
				artifact: "runtime" | "rust" | "binary";
				hit: boolean;
			}) => {
				if (event.artifact === "runtime") events.push(event.hit);
			},
		});
		const first = ensureNativeArtifacts(context);
		expect(first.c.runtime).toContain(cacheDirectory);
		expect(readFileSync(fake.logPath, "utf-8")).toContain(
			`cargo-home ${cargoCacheDirectory(environment)}`,
		);
		const afterFirst = compileInvocationCount(fake.logPath);
		expect(ensureNativeArtifacts(context).c.runtime).toBe(first.c.runtime);
		expect(compileInvocationCount(fake.logPath)).toBe(afterFirst);
		writeFileSync(first.c.runtime, "corrupt\n");
		const repaired = ensureNativeArtifacts(context);
		expect(readFileSync(repaired.c.runtime, "utf-8")).toBe("!<arch>\n");
		expect(compileInvocationCount(fake.logPath)).toBe(afterFirst);

		writeFileSync(path.join(runtimeDirectory, "src/engine.c"), "int engine_value = 2;\n");
		ensureNativeArtifacts(context);
		expect(compileInvocationCount(fake.logPath)).toBe(afterFirst + 1);
		expect(events).toEqual([false, true, false, false]);

		const include = path.join(runtimeDirectory, "src/generated/entries.inc");
		mkdirSync(path.dirname(include), { recursive: true });
		writeFileSync(include, "ENTRY(first)\n");
		ensureNativeArtifacts(context);
		ensureNativeArtifacts(context);
		writeFileSync(include, "ENTRY(other)\n");
		ensureNativeArtifacts(context);
		expect(events.slice(-3)).toEqual([false, true, false]);
	});

	it.for([17, 19, 20])(
		"builds Clang %i captured embed bytes while rejecting unrelated conversion errors",
		(major, { skip }) => {
			const actualCompiler = requireToolchain({ needsCxx: false }).tools.cc;
			if (clangMajorVersion(actualCompiler.version) === undefined)
				skip("Clang conversion diagnostics require a Clang host compiler");
			const fake = createFakeToolchain();
			try {
				const runtimeDirectory = createMinimalRuntime(fake);
				const highBytes = major < 20 ? "4294967168, 4294967295" : "128, 255";
				mkdirSync(path.join(runtimeDirectory, "src/eval"));
				writeFileSync(
					path.join(runtimeDirectory, "src/eval/eval_component.c"),
					`const unsigned char bytes[] = {0, 127, ${highBytes}};\n`,
				);
				executable(
					path.join(fake.bin, "fake-cc"),
					// Reproduce the older preprocessor's captured literals, then let the
					// real C compiler enforce conversion diagnostics on every object.
					`for argument in "$@"; do
	case "$argument" in *.i) exec '${actualCompiler.path.replaceAll("'", "'\\''")}' -Werror=constant-conversion "$@";; esac
done
${compilerScript(`clang version ${major}.0.0`, fake.logPath)}`,
				);
				const toolchain = inspectToolchain({
					rootDir: fake.root,
					rustDir: path.join(runtimeDirectory, "rust"),
					env: fake.env,
					needsCxx: false,
					platform: "linux",
				}).toolchain!;
				const context = resolveNativeBuildContext({
					toolchain,
					runtimeDirectory,
					cacheDirectory: path.join(fake.root, "native-cache"),
					environment: fake.env,
					features: { evalEnabled: true, usesHost: false },
					compilerBake: {
						kind: "bytes",
						bytes: new Uint8Array([0, 127, 128, 255]),
						cacheRoot: path.join(fake.root, "compiler-wire"),
					},
				});
				expect(existsSync(ensureNativeArtifacts(context).eval!)).toBe(true);
				writeFileSync(
					path.join(runtimeDirectory, "src/engine.c"),
					"const unsigned char truncated = 4294967295;\n",
				);
				expect(() => ensureNativeArtifacts(context)).toThrow(/constant-conversion/);
			} finally {
				rmSync(fake.root, { recursive: true, force: true });
			}
		},
	);

	it.each(["native", "zig"])(
		"compiles captured runtime input through %s after source edits",
		(driver) => {
			const fake = createFakeToolchain();
			const runtimeDirectory = createMinimalRuntime(fake);
			try {
				const environment = { ...fake.env, MAL_TEST_CAPTURE_COMPILE_SOURCE: "1" };
				const toolchain = inspectToolchain({
					rootDir: fake.root,
					rustDir: path.join(runtimeDirectory, "rust"),
					env: environment,
					needsCxx: false,
					platform: "linux",
					target: driver === "zig" ? "x86_64-unknown-linux-gnu" : undefined,
				}).toolchain!;
				const source = path.join(runtimeDirectory, "src/engine.c");
				const captured = readFileSync(source, "utf8");
				const compiled: Array<string> = [];
				const context = resolveNativeBuildContext({
					toolchain,
					runtimeDirectory,
					cacheDirectory: path.join(fake.root, "snapshot-cache"),
					environment,
					features: { evalEnabled: false, usesHost: false },
					onCommand: ({ args }) => {
						if (args.includes("-c")) {
							compiled.push(args[args.indexOf("-o") + 1]!);
							writeFileSync(source, "int engine_value = 2;\n");
						}
					},
					onBuildPhase: ({ phase }) => {
						if (phase === "runtime C object compile")
							expect(compiled.map((file) => readFileSync(file, "utf8"))).toContain(
								captured,
							);
					},
				});
				ensureNativeArtifacts(context);
				expect(compiled.length).toBeGreaterThan(0);
			} finally {
				rmSync(fake.root, { recursive: true, force: true });
			}
		},
	);

	it.each(["changed", "restored"] as const)(
		"rejects %s runtime sources after preprocessing",
		(mode) => {
			const fake = createFakeToolchain();
			const runtimeDirectory = createMinimalRuntime(fake);
			try {
				const toolchain = inspectToolchain({
					rootDir: fake.root,
					rustDir: path.join(runtimeDirectory, "rust"),
					env: fake.env,
					needsCxx: false,
					platform: "linux",
				}).toolchain!;
				const context = resolveNativeBuildContext({
					toolchain,
					runtimeDirectory,
					cacheDirectory: path.join(fake.root, "changing-runtime-cache"),
					features: { evalEnabled: false, usesHost: false },
					onBuildPhase: ({ phase }) => {
						if (phase === "runtime C projection") {
							writeFileSync(
								path.join(runtimeDirectory, "src/engine.c"),
								"int engine_value = 2;\n",
							);
							if (mode === "restored")
								writeFileSync(
									path.join(runtimeDirectory, "src/engine.c"),
									"int engine_value = 1;\n",
								);
						}
					},
				});
				const compiledBefore = compileInvocationCount(fake.logPath);
				expect(() => ensureNativeArtifacts(context)).toThrow(
					"Runtime sources changed during preprocessing; no objects were published",
				);
				expect(compileInvocationCount(fake.logPath)).toBe(compiledBefore);
			} finally {
				rmSync(fake.root, { recursive: true, force: true });
			}
		},
	);

	it("reuses runtime objects whose preprocessed inputs survive a feature flip", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const toolchain = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		}).toolchain!;
		const cacheDirectory = path.join(fake.root, "projected-runtime-cache");
		const phases: Array<{ phase: string; durationMs: number; units?: number }> = [];
		const build = (realmsEnabled: boolean) =>
			ensureNativeArtifacts(
				resolveNativeBuildContext({
					toolchain,
					runtimeDirectory,
					cacheDirectory,
					features: {
						evalEnabled: false,
						realmsEnabled,
						usesHost: false,
					},
					onBuildPhase: (event) => phases.push(event),
				}),
			);

		build(true);
		phases.length = 0;
		writeFileSync(fake.logPath, "");
		build(false);

		const projection = phases.find(({ phase }) => phase === "runtime C projection");
		expect(projection).toMatchObject({ units: 3 });
		expect(projection!.durationMs).toBeGreaterThanOrEqual(0);
		expect(phases).toContainEqual({
			phase: "runtime C object reuse",
			units: 3,
			durationMs: 0,
		});
		expect(phases.some(({ phase }) => phase === "runtime C object compile")).toBe(false);
		expect(compileInvocationCount(fake.logPath)).toBe(0);
	});

	it("reuses runtime objects across toolchains that differ only in C++ support", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const cacheDirectory = path.join(fake.root, "shared-object-cache");
		const toolchain = (needsCxx: boolean) =>
			inspectToolchain({
				rootDir: fake.root,
				rustDir: path.join(runtimeDirectory, "rust"),
				env: fake.env,
				needsCxx,
				platform: "linux",
			}).toolchain!;
		const build = (selected: Toolchain) =>
			ensureNativeArtifacts(
				resolveNativeBuildContext({
					toolchain: selected,
					runtimeDirectory,
					cacheDirectory,
					features: {
						evalEnabled: false,
						realmsEnabled: false,
						usesHost: false,
					},
				}),
			);
		const cOnly = toolchain(false);
		const withCxx = toolchain(true);

		build(cOnly);
		writeFileSync(fake.logPath, "");
		build(withCxx);

		expect(compileInvocationCount(fake.logPath)).toBe(0);
	});

	it("recompiles runtime objects when the C compiler changes", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const cacheDirectory = path.join(fake.root, "compiler-change-cache");
		const toolchain = () =>
			inspectToolchain({
				rootDir: fake.root,
				rustDir: path.join(runtimeDirectory, "rust"),
				env: fake.env,
				needsCxx: false,
				platform: "linux",
			}).toolchain!;
		const build = (selected: Toolchain) =>
			ensureNativeArtifacts(
				resolveNativeBuildContext({
					toolchain: selected,
					runtimeDirectory,
					cacheDirectory,
					features: {
						evalEnabled: false,
						realmsEnabled: false,
						usesHost: false,
					},
				}),
			);

		build(toolchain());
		executable(path.join(fake.bin, "fake-cc"), compilerScript("fake cc 2", fake.logPath));
		const replaced = toolchain();
		writeFileSync(fake.logPath, "");
		build(replaced);

		expect(compileInvocationCount(fake.logPath)).toBeGreaterThan(0);
	});

	it("runs Cargo when the cached Rust library is missing or corrupt", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const toolchain = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		}).toolchain!;
		const context = resolveNativeBuildContext({
			toolchain,
			runtimeDirectory,
			cacheDirectory: path.join(fake.root, "rust-manifest-cache"),
			environment: fake.env,
			features: { evalEnabled: false, usesHost: false },
		});
		const cargoBuildCount = (): number =>
			readFileSync(fake.logPath, "utf-8")
				.split("\n")
				.filter(
					(line) => line.startsWith("cargo build ") && !line.includes("--message-format"),
				).length;
		const first = ensureRustArtifacts(context);
		expect(cargoBuildCount()).toBe(1);
		rmSync(first.library);
		const repaired = ensureRustArtifacts(context);
		expect(cargoBuildCount()).toBe(2);
		writeFileSync(repaired.library, "{}");
		const rebuilt = ensureRustArtifacts(context);
		expect(cargoBuildCount()).toBe(3);
		expect(readFileSync(rebuilt.library, "utf-8")).toBe("!<arch>\n");
	});

	it("runs Cargo beside a cold runtime compile on half of the build jobs", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const toolchain = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		}).toolchain!;
		// Cargo and the first object compile each wait for the other to have started,
		// so either one fails unless both run at the same time.
		const rendezvous = (started: string, other: string) =>
			`: > '${path.join(fake.root, started)}'
i=0
while [ ! -e '${path.join(fake.root, other)}' ]; do
	i=$((i + 1)); [ "$i" -gt 1000 ] && exit 1; /bin/sleep 0.01
done
`;
		for (const [tool, pattern, started, other] of [
			["cargo", '"build "*', "cargo", "compile"],
			["fake-cc", '*" -c "*', "compile", "cargo"],
		] as const) {
			const real = path.join(fake.bin, `${tool}-real`);
			renameSync(path.join(fake.bin, tool), real);
			executable(
				path.join(fake.bin, tool),
				`case "$* " in *--message-format*) ;; ${pattern})
printf '%s-jobs %s\\n' '${tool}' "$CARGO_BUILD_JOBS" >> '${fake.logPath}'
${rendezvous(started, other)};;
esac
exec '${real}' "$@"
`,
			);
		}
		const context = resolveNativeBuildContext({
			toolchain,
			runtimeDirectory,
			cacheDirectory: path.join(fake.root, "overlap-cache"),
			environment: { ...fake.env, MAL_BUILD_JOBS: "4" },
			features: { evalEnabled: false, usesHost: false },
		});

		const artifacts = ensureNativeArtifacts(context);

		expect(existsSync(artifacts.rust.library)).toBe(true);
		expect(readFileSync(fake.logPath, "utf-8")).toContain("cargo-jobs 2\n");
	});

	it("publishes concurrent runtime builds as one complete cache entry", async () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const toolchain = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		}).toolchain!;
		const code = `
			import { resolveNativeBuildContext } from "./src/native-build-context.ts";
			import { ensureNativeArtifacts } from "./src/runtime-build.ts";
			const context = resolveNativeBuildContext({
				toolchain: JSON.parse(process.env.MAL_TEST_TOOLCHAIN),
				runtimeDirectory: process.env.MAL_TEST_RUNTIME,
				cacheDirectory: process.env.MAL_TEST_CACHE,
				features: {
					evalEnabled: false,
					usesHost: false,
				},
			});
			ensureNativeArtifacts(context);
		`;
		const cacheDirectory = path.join(fake.root, "concurrent-cache");
		const run = (): Promise<void> =>
			new Promise((resolve, reject) => {
				const child = spawn(process.execPath, ["--input-type=module", "--eval", code], {
					cwd: path.resolve("."),
					env: {
						...process.env,
						MAL_TEST_TOOLCHAIN: JSON.stringify(toolchain),
						MAL_TEST_RUNTIME: runtimeDirectory,
						MAL_TEST_CACHE: cacheDirectory,
					},
					stdio: ["ignore", "ignore", "pipe"],
				});
				let stderr = "";
				child.stderr.setEncoding("utf-8");
				child.stderr.on("data", (chunk: string) => (stderr += chunk));
				child.on("error", reject);
				child.on("exit", (status) => {
					if (status === 0) resolve();
					else reject(new Error(`concurrent build exited ${status}: ${stderr}`));
				});
			});
		await Promise.all([run(), run()]);

		const runtimeEvents: Array<boolean> = [];
		const artifacts = ensureNativeArtifacts(
			resolveNativeBuildContext({
				toolchain,
				runtimeDirectory,
				cacheDirectory,
				features: {
					evalEnabled: false,
					usesHost: false,
				},
				onCacheEvent: (event) => {
					if (event.artifact === "runtime") runtimeEvents.push(event.hit);
				},
			}),
		);
		expect(runtimeEvents).toEqual([true]);
		expect(artifacts.c.linkArgs).toEqual([
			artifacts.c.runtime,
			artifacts.c.host,
			artifacts.c.engine,
		]);
		expect(artifacts.rust.linkArgs[0]).toBe(artifacts.rust.library);
		expect(artifacts.linkArgs).toEqual([
			...artifacts.c.linkArgs,
			...artifacts.rust.linkArgs,
		]);
		expect(
			artifacts.linkArgs
				.filter((artifact) => !artifact.startsWith("-"))
				.every((artifact) => existsSync(artifact)),
		).toBe(true);
	});

	it("reports reusable runtime cache misses and hits", () => {
		const fake = createFakeToolchain();
		const runtimeDirectory = createMinimalRuntime(fake);
		const report = inspectToolchain({
			rootDir: fake.root,
			rustDir: path.join(runtimeDirectory, "rust"),
			env: fake.env,
			needsCxx: false,
			platform: "linux",
		});
		const toolchain = report.toolchain!;
		const runtimeEvents: Array<boolean> = [];
		const context = resolveNativeBuildContext({
			toolchain,
			runtimeDirectory,
			cacheDirectory: path.join(fake.root, "event-cache"),
			features: {
				evalEnabled: false,
				usesHost: false,
			},
			onCacheEvent: (event: {
				artifact: "runtime" | "rust" | "binary";
				hit: boolean;
			}) => {
				if (event.artifact === "runtime") runtimeEvents.push(event.hit);
			},
		});
		ensureNativeArtifacts(context);
		ensureNativeArtifacts(context);
		expect(runtimeEvents).toEqual([false, true]);
	});

	it("stores compiler wires under the reusable cache", () => {
		const bytes = new Uint8Array([0x4d, 0x41, 0x4c]);
		const wirePath = ensureCompilerWire({ kind: "bytes", bytes });
		expect(wirePath).toContain(path.join(maligatorCacheDirectory(), "compiler-wire"));
		expect(readFileSync(wirePath)).toEqual(Buffer.from(bytes));
	});

	it("reports all missing tools with platform-specific installation suggestions", () => {
		const root = mkdtempSync(path.join(os.tmpdir(), "mal-toolchain-missing-"));
		const rustDir = path.join(root, "runtime/rust");
		mkdirSync(rustDir, { recursive: true });
		const report = inspectToolchain({
			rootDir: root,
			rustDir,
			env: { PATH: "" },
			platform: "linux",
		});

		expect(report.toolchain).toBeUndefined();
		expect(
			report.issues.filter((issue) => issue.required).map((issue) => issue.tool),
		).toEqual(expect.arrayContaining(["cc", "cxx", "ar", "rustup"]));
		expect(formatToolchainReport(report, "linux")).toContain(
			"sudo apt install build-essential",
		);
		expect(formatToolchainReport(report, "darwin")).toContain("xcode-select --install");
	});

	it("uses the exact same suggestions and readiness tail in both report modes", () => {
		const report: ToolchainReport = {
			tools: {},
			cacheHit: false,
			issues: [{ tool: "cc", message: "not found", required: true }],
		};
		const tail = [
			"",
			"Suggested fixes:",
			"  Install Apple build tools: xcode-select --install",
			"",
			"Toolchain is not ready.",
		].join("\n");

		expect(formatToolchainReport(report, "darwin")).toBe(
			`Maligator native toolchain:\n[missing] cc: not found\n${tail}`,
		);
		expect(formatToolchainReport(report, "darwin", true)).toBe(
			`Maligator native toolchain:\n[missing] cc: not found\n${tail}`,
		);
	});
});
