import type { SanitizerMode } from "./build-flags.ts";
import { resolveZigCrossTarget } from "./toolchain.ts";

/** The oldest macOS that programs, their runtime and the linker run on. */
export const RELEASE_MACOS_VERSION = "15.0";

/** What every C compile through Zig takes besides its target. */
export const ZIG_CC_FLAGS = ["-fPIC", "-fno-sanitize=undefined"];

/**
 * For C that only ever goes into an executable. Position-independent code that could end up
 * in a library calls `__tls_get_addr` for its thread-locals. The linker takes that call out
 * of an executable, but not the registers that the function saved around it. Zig's driver
 * doesn't take `-fPIE`, which would imply this.
 */
export const EXECUTABLE_CC_FLAGS = ["-ftls-model=local-exec"];

/** The ABI and baseline CPU of `triple`, in the spelling of each compiler. */
export function runtimeTarget(triple: string) {
	const target = resolveZigCrossTarget(triple);
	const version = target.platform === "darwin" ? RELEASE_MACOS_VERSION : "2.31";
	const abi = `${target.platform === "darwin" ? "macos" : "glibc"}.${version}`;
	const architecture = target.arch === "arm64" ? "aarch64" : "x86_64";
	return {
		...target,
		abi,
		zigTarget: `${target.zigTarget}.${version}`,
		// Apple Silicon has AES instructions from the first M1. ring's Darwin
		// assembly omits an explicit crypto architecture directive.
		zigCpu:
			target.arch === "arm64"
				? target.platform === "darwin"
					? "-mcpu=apple_m1"
					: "-mcpu=generic"
				: "-march=x86_64",
		clangTarget:
			target.platform === "darwin" ? `${architecture}-apple-macos${version}` : triple,
		clangCpu:
			target.arch === "arm64"
				? target.platform === "darwin"
					? "-mcpu=apple-m1"
					: "-mcpu=generic"
				: "-march=x86-64",
	};
}

/** Arguments that make Zig's C driver compile for the release's glibc and baseline CPU. */
export function linuxCompilerArguments(
	target: string,
	sanitizer: SanitizerMode,
): Array<string> {
	const { zigTarget, zigCpu } = runtimeTarget(target);
	return [
		"cc",
		"-target",
		zigTarget,
		zigCpu,
		...ZIG_CC_FLAGS,
		// Zig's cc driver handles UBSan but drops the address sanitizer from
		// -fsanitize=address,undefined. Forward ASan directly to Clang's frontend,
		// including for preprocessing so __has_feature(address_sanitizer) agrees.
		...(sanitizer === "asan"
			? [
					"-Xclang",
					"-fsanitize=address",
					"-Xclang",
					"-fsanitize-address-use-after-return=never",
				]
			: []),
	];
}
