import * as path from "node:path";
import type { PinnedDownload } from "./toolchain-fetch.ts";

/** The LLVM source that the linker and the macOS compiler builtins are built from. */
export const LLVM_SOURCE = {
	version: "23.1.1",
	url: "https://github.com/llvm/llvm-project/releases/download/llvmorg-23.1.1/llvm-project-23.1.1.src.tar.xz",
	sha256: "ebe9be46fe8756d58c5b198ffad0fa2a766257add81a4dc52179bfacc7888ee6",
};

/** Counts our builds of that source: a changed build recipe gets a new release. */
const BUILD = 1;
export const LINKER_RELEASE = `linker-llvm-${LLVM_SOURCE.version}-${BUILD}`;

/** The digests of each host's archive and the linker in it, which `scripts/linker.ts` prints. */
export const LINKER_DIGESTS = {
	"aarch64-apple-darwin": {
		archive: "e13789238f1c2c710b450a0cea95a2d8f82fcc46d678a742d38cd8eec834b203",
		executable: "e83d7de37b1cbe378a66f8affd798776c80b037c6e4f29b638e6a9b7a744aa62",
	},
	"aarch64-unknown-linux-gnu": {
		archive: "0f6911468c98a8734d6c6c8eac26f6c3a13e88cb70f4338226d9bbbb4aabc0b0",
		executable: "aabf69327df2d2579dc131b9a46fc851c17b2c4b3bef34502bc88d40b4316c56",
	},
	"x86_64-unknown-linux-gnu": {
		archive: "3feea3e2bbb99b0adbf4eb6a6b15636117bc83b3b1114a3c0bc1326628cabbae",
		executable: "e729bd56f725cfbe8c6afe9ad99be1eacaa88216279b3bf098bb0fd62aeabbd7",
	},
};
export type LinkerHost = keyof typeof LINKER_DIGESTS;

/** This machine, by the triple its linker is published under. */
export function linkerHost(): LinkerHost {
	const { platform, arch } = process;
	if (platform === "darwin" && arch === "arm64") return "aarch64-apple-darwin";
	if (platform === "linux" && arch === "arm64") return "aarch64-unknown-linux-gnu";
	if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-gnu";
	throw new Error(`Maligator has no linker for ${platform} ${arch}`);
}

/**
 * The linker's file name in an archive and in an installation. It has both of LLD's
 * drivers, so every host links for every target, and `-flavor` selects one.
 */
export const LINKER_EXECUTABLE = "maligator-ld";
/** Compiler support routines that macOS programs link, next to that host's linker. */
export const MACOS_BUILTINS = "libclang_rt.osx.a";

export function linkerArchive(host: LinkerHost): string {
	return `${LINKER_RELEASE}-${host}`;
}

/** The published linker for `host`, unpacked in a directory of its own under `parent`. */
export function linkerDownload(host: LinkerHost, parent: string): PinnedDownload {
	const name = linkerArchive(host);
	const directory = path.join(parent, name);
	return {
		name: `the linker ${LINKER_RELEASE}`,
		url: `https://github.com/dirkdev98/maligator/releases/download/${LINKER_RELEASE}/${name}.tar.gz`,
		sha256: LINKER_DIGESTS[host].archive,
		directory,
		executable: path.join(directory, LINKER_EXECUTABLE),
	};
}
