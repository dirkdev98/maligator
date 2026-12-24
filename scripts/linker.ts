import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import * as path from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { artifactFileDigest } from "../src/artifact-store.ts";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import {
	LINKER_DIGESTS,
	LINKER_EXECUTABLE,
	linkerArchive,
	linkerHost,
	LLVM_SOURCE,
	MACOS_BUILTINS,
} from "../src/linker-release.ts";
import { RELEASE_MACOS_VERSION, runtimeTarget } from "../src/runtime-target.ts";
import {
	downloadHttpsFile,
	installPinnedDownload,
	pinnedZigDownload,
} from "../src/toolchain-fetch.ts";
import { deterministicTar } from "./release-archive.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({
	options: { output: { type: "string" }, work: { type: "string" } },
});
const output = path.resolve(values.output ?? path.join(repositoryRoot, "dist/linker"));
const work = path.resolve(
	values.work ?? path.join(repositoryRoot, ".cache/linker-build", LLVM_SOURCE.version),
);
const jobs = process.env.MAL_BUILD_JOBS ?? String(availableParallelism());

function run(command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) {
	execFileSync(command, args, {
		cwd: work,
		stdio: "inherit",
		env: { ...process.env, ...env },
	});
}

/** Unpacks the parts of the pinned LLVM source that the linker and builtins compile. */
function llvmSource(): string {
	const name = path.basename(LLVM_SOURCE.url, ".tar.xz");
	const source = path.join(work, name);
	if (existsSync(source)) return source;
	const archive = path.join(work, `${name}.tar.xz`);
	if (!existsSync(archive) || artifactFileDigest(archive) !== LLVM_SOURCE.sha256) {
		downloadHttpsFile(LLVM_SOURCE.url, archive);
		if (artifactFileDigest(archive) !== LLVM_SOURCE.sha256)
			throw new Error(`${LLVM_SOURCE.url} does not have its pinned digest`);
	}
	const unpacked = path.join(work, "unpacked");
	rmSync(unpacked, { recursive: true, force: true });
	mkdirSync(unpacked);
	run("tar", [
		"-xJf",
		archive,
		"-C",
		unpacked,
		...[
			"cmake",
			"compiler-rt",
			"libc",
			"libunwind",
			"lld",
			"llvm",
			"third-party",
			"LICENSE.TXT",
		].map((entry) => `${name}/${entry}`),
	]);
	renameSync(path.join(unpacked, name), source);
	return source;
}

function build(
	source: string,
	directory: string,
	target: string,
	options: Readonly<Record<string, string>>,
	env?: NodeJS.ProcessEnv,
): void {
	run(
		"cmake",
		[
			"-S",
			source,
			"-B",
			directory,
			"-DCMAKE_BUILD_TYPE=Release",
			...Object.entries(options).map(([name, value]) => `-D${name}=${value}`),
		],
		env,
	);
	run("cmake", ["--build", directory, "--target", target, "--parallel", jobs]);
}

/** Linux linkers run where the programs they link do, so Zig compiles them for that glibc. */
function linuxCompilers(target: Exclude<typeof host, "aarch64-apple-darwin">) {
	const cache = maligatorCacheDirectory();
	const download = pinnedZigDownload(process.platform, process.arch, cache)!;
	installPinnedDownload(download, cache);
	const { zigTarget, zigCpu } = runtimeTarget(target);
	const compiler = (driver: string) =>
		`${download.executable} ${driver} -target ${zigTarget} ${zigCpu}`;
	return { ASM: compiler("cc"), CC: compiler("cc"), CXX: compiler("c++") };
}

const host = linkerHost();
mkdirSync(work, { recursive: true });
const source = llvmSource();
const name = linkerArchive(host);
const staging = path.join(work, name);
rmSync(staging, { recursive: true, force: true });
mkdirSync(staging);

const linkerBuild = path.join(work, `build-${host}`);
build(
	path.join(source, "llvm"),
	linkerBuild,
	LINKER_EXECUTABLE,
	{
		LLVM_EXTERNAL_PROJECTS: LINKER_EXECUTABLE,
		LLVM_EXTERNAL_MALIGATOR_LD_SOURCE_DIR: path.join(repositoryRoot, "linker"),
		LLVM_TARGETS_TO_BUILD: "",
		// Linked programs carry the linker's version, which would name this commit.
		LLVM_APPEND_VC_REV: "OFF",
		LLVM_ENABLE_LIBEDIT: "OFF",
		LLVM_ENABLE_LIBXML2: "OFF",
		LLVM_ENABLE_PLUGINS: "OFF",
		LLVM_ENABLE_ZLIB: "OFF",
		LLVM_ENABLE_ZSTD: "OFF",
		LLVM_INCLUDE_BENCHMARKS: "OFF",
		LLVM_INCLUDE_DOCS: "OFF",
		LLVM_INCLUDE_EXAMPLES: "OFF",
		LLVM_INCLUDE_TESTS: "OFF",
		// Messages and assertions name source files.
		LLVM_USE_RELATIVE_PATHS_IN_FILES: "ON",
		CMAKE_OSX_DEPLOYMENT_TARGET: RELEASE_MACOS_VERSION,
	},
	host === "aarch64-apple-darwin" ? undefined : linuxCompilers(host),
);
const linker = path.join(staging, LINKER_EXECUTABLE);
copyFileSync(path.join(linkerBuild, "bin", LINKER_EXECUTABLE), linker);
run("strip", [linker]);
copyFileSync(path.join(source, "LICENSE.TXT"), path.join(staging, "LICENSE.TXT"));

if (host === "aarch64-apple-darwin") {
	const builtinsBuild = path.join(work, "build-builtins");
	build(path.join(source, "compiler-rt/lib/builtins"), builtinsBuild, "clang_rt.osx", {
		DARWIN_osx_BUILTIN_ARCHS: "arm64",
		COMPILER_RT_ENABLE_IOS: "OFF",
		COMPILER_RT_ENABLE_TVOS: "OFF",
		COMPILER_RT_ENABLE_WATCHOS: "OFF",
		COMPILER_RT_ENABLE_XROS: "OFF",
		// Linked programs carry the file names in its messages. compiler-rt clears the flags
		// that apply to every build type.
		CMAKE_C_FLAGS_RELEASE: `-O3 -DNDEBUG -ffile-prefix-map=${source}/=`,
		CMAKE_OSX_DEPLOYMENT_TARGET: RELEASE_MACOS_VERSION,
	});
	// compiler-rt wraps even one architecture in a universal archive.
	run("lipo", [
		...["-thin", "arm64", path.join(builtinsBuild, "lib/darwin", MACOS_BUILTINS)],
		...["-output", path.join(staging, MACOS_BUILTINS)],
	]);
}

run(linker, ["-flavor", "gnu", "--version"]);
mkdirSync(output, { recursive: true });
const archive = path.join(output, `${name}.tar.gz`);
// `tar` would record who built it.
const contents = readdirSync(staging).map((file) => ({
	name: `${name}/${file}`,
	mode: file === LINKER_EXECUTABLE ? 0o755 : 0o644,
	bytes: readFileSync(path.join(staging, file)),
}));
writeFileSync(archive, gzipSync(deterministicTar(contents), { level: 9 }));
const digests = {
	archive: artifactFileDigest(archive),
	executable: artifactFileDigest(linker),
};
process.stdout.write(
	`${archive}\n${host}: ${JSON.stringify(digests)}${isDeepStrictEqual(digests, LINKER_DIGESTS[host]) ? "" : " (not the pinned digests)"}\n`,
);
