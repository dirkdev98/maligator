/**
 * C flags per build variant, and the environment that runs a program under a memory
 * instrument.
 *
 * AddressSanitizer runs on Linux only: Apple's runtime deadlocks in `AsanInitInternal`,
 * whose shadow-memory setup re-enters the malloc wrapper. On macOS these take its place:
 *
 *  - UBSan (`MAL_UBSAN=1`), which needs no shadow memory.
 *  - Guard Malloc, for use after free, double free and overflow of libc memory such as
 *    overflow tables, `slots` buffers and Rust handles. It needs no special build: start
 *    a program with `DYLD_INSERT_LIBRARIES=/usr/lib/libgmalloc.dylib`. It can't see the
 *    GC's own cells, which live in mapped chunks, so pair it with `MAL_GC_VERIFY`, which
 *    poisons freed cells, and `MAL_GC_STRESS`, which forces collections.
 *  - `leaks`, the macOS tool, for what a program still holds at exit.
 */

export type SanitizerMode = "none" | "asan" | "ubsan" | "tsan";

export interface NativeFeatureInput {
	/** `-DMAL_PRIMORDIALS_LOCKED=0` for compatibility/conformance builds. */
	primordialsLocked?: boolean;
	realmsEnabled?: boolean;
	/** `-DMAL_PROFILE=1` for the production-faithful profiling runtime. */
	profileEnabled?: boolean;
}

/** The runtime variants C compiles separately, with their exact, sorted C arguments. */
export interface NativeFeatureSpec {
	readonly realmsEnabled: boolean;
	readonly cDefines: ReadonlyArray<string>;
}

export function normalizeNativeFeatures(
	input: NativeFeatureInput = {},
): NativeFeatureSpec {
	const {
		primordialsLocked = true,
		realmsEnabled = true,
		profileEnabled = false,
	} = input;
	return {
		realmsEnabled,
		cDefines: [
			...(primordialsLocked ? [] : ["-DMAL_PRIMORDIALS_LOCKED=0"]),
			...(realmsEnabled ? [] : ["-DMAL_REALMS=0"]),
			...(profileEnabled ? ["-DMAL_PROFILE=1"] : []),
		],
	};
}

/** True when `name` is set to a non-empty, non-"0" value. */
function envOn(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env[name];
	return value !== undefined && value !== "" && value !== "0";
}

/**
 * The compile-time sanitizer mode. `MAL_ASAN` takes precedence over `MAL_UBSAN`
 * (ASAN already implies UBSan in our flag set). Off by default so normal builds
 * stay at -O2 with no overhead or extra build directory.
 */
export function sanitizerMode(env: NodeJS.ProcessEnv = process.env): SanitizerMode {
	if (envOn("MAL_TSAN", env)) {
		if (envOn("MAL_ASAN", env) || envOn("MAL_UBSAN", env)) {
			throw new Error("ThreadSanitizer cannot be combined with ASan or UBSan");
		}
		return "tsan";
	}
	if (envOn("MAL_ASAN", env)) {
		return "asan";
	}
	if (envOn("MAL_UBSAN", env)) {
		return "ubsan";
	}
	return "none";
}

/**
 * Sanitizer flags per mode; appear on BOTH compile and link (the link pulls in
 * the sanitizer runtimes). Reports are fatal so a diagnostic cannot leave the
 * sanitizer gate green. `-fno-omit-frame-pointer` keeps reports readable.
 *
 * UBSan's `function` check reads a type signature from the 8 bytes before every
 * indirect callee. The runtime calls generated machine code, which has none,
 * through C function pointers, and the bytes before an entry that starts its
 * segment need not be mapped, so the check faults on a correct call.
 */
const SANITIZER_FLAGS: Record<SanitizerMode, Array<string>> = {
	none: [],
	asan: [
		"-fsanitize=address,undefined",
		"-fno-sanitize=function",
		"-fno-sanitize-recover=all",
		"-fno-omit-frame-pointer",
		// Fake stack frames would hide locals from conservative roots and frame records.
		"-fsanitize-address-use-after-return=never",
	],
	ubsan: [
		"-fsanitize=undefined",
		"-fno-sanitize=function",
		"-fno-sanitize-recover=all",
		"-fno-omit-frame-pointer",
	],
	tsan: ["-fsanitize=thread", "-fno-sanitize-recover=all", "-fno-omit-frame-pointer"],
};

function rejectObsoleteGcModes(env: NodeJS.ProcessEnv = process.env): void {
	for (const name of [
		"MAL_GC_GENERATIONAL",
		"MAL_GC_CONCURRENT",
		"MAL_GC_MODE",
		"MAL_GC_OFF",
	]) {
		if (env[name] !== undefined) {
			throw new Error(`${name} was removed; Maligator builds one generational collector`);
		}
	}
}

/**
 * Whether to compile the opt-in property/key performance counters. The counter
 * sites are compiled out of normal binaries because even predictable branches
 * materially distort the hot paths they measure. An instrumented binary still
 * checks `MAL_PERF_STATS` at runtime before accumulating or printing counters.
 */
export function perfStatsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return envOn("MAL_PERF_STATS", env);
}

/** Preprocessor gate for the zero-cost-when-unbuilt performance counters. */
function perfStatsDefines(env: NodeJS.ProcessEnv = process.env): Array<string> {
	return perfStatsEnabled(env) ? ["-DMAL_PERF_STATS=1"] : [];
}

/**
 * Optimisation/debug flags for the current mode. Normal: -O2 -g0. The explicit
 * debug disable keeps cross builds from inheriting Zig's DWARF default. Under a sanitizer: -O1 -gline-tables-only (the sanitizer is
 * slow; a non-zero -O with line tables keeps frames and file:line symbolization,
 * while full DWARF would only slow every instrumented compile).
 */
function optFlags(env: NodeJS.ProcessEnv): Array<string> {
	return sanitizerMode(env) === "none" ? ["-O2", "-g0"] : ["-O1", "-gline-tables-only"];
}

/**
 * Runtime objects compile once per toolchain and flag set and are reused by every
 * program, so they take -O3 where C library bindings keep -O2 for build time.
 */
export function runtimeOptimizationFlags(
	env: NodeJS.ProcessEnv = process.env,
): Array<string> {
	return sanitizerMode(env) === "none" ? ["-O3"] : [];
}

/**
 * Every program links the same runtime archives and keeps what it reaches, so runtime
 * objects give each function and datum its own section wherever the final link
 * removes unused sections. Without them an ELF link keeps a whole object, such as
 * every Intl service, for one reachable function. Mach-O links already divide
 * sections at each symbol.
 */
export function runtimeSectionFlags(
	platform: NodeJS.Platform,
	sectionGcLinkArgs: ReadonlyArray<string>,
): Array<string> {
	return platform !== "darwin" && sectionGcLinkArgs.length > 0
		? ["-ffunction-sections", "-fdata-sections"]
		: [];
}

/**
 * Apple's clang gives functions with buffers a stack canary unless it is told not to, and Zig,
 * which compiles the Linux runtime, gives them none. The runtime does without on both. C that a
 * program brings along keeps the default of its compiler.
 */
export function runtimeStackFlags(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): Array<string> {
	return platform === "darwin" && sanitizerMode(env) === "none"
		? ["-fno-stack-protector"]
		: [];
}

export function unwindTableCcFlags(
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
): Array<string> {
	return platform === "linux" && sanitizerMode(env) === "none"
		? ["-fno-asynchronous-unwind-tables", "-fno-unwind-tables"]
		: [];
}

/** Shared compiler flags; callers append the normalized feature defines. */
export function ccExtraFlags(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Array<string> {
	rejectObsoleteGcModes(env);
	const sanitizer = sanitizerMode(env);
	return [
		...platformCcFlags(platform),
		...optFlags(env),
		// Stack-trace capture walks frame-pointer chains through runtime and generated frames.
		"-fno-omit-frame-pointer",
		...unwindTableCcFlags(platform, env),
		// ICF must preserve addresses stored in callback and installer records.
		...(platform === "darwin" && sanitizer === "none" ? ["-faddrsig"] : []),
		...SANITIZER_FLAGS[sanitizer],
		...perfStatsDefines(env),
	];
}

/**
 * Use the same platform flags for runtime C, fixture C, and C library bindings so
 * they see the same declarations. On Linux, `_GNU_SOURCE` exposes POSIX and GNU
 * declarations in glibc headers, and `-pthread` enables threading support.
 */
export function platformCcFlags(
	platform: NodeJS.Platform = process.platform,
): Array<string> {
	return platform === "linux" ? ["-D_GNU_SOURCE", "-pthread"] : [];
}

/**
 * System libraries appended at the very end of every final link. macOS folds libm
 * (and pthread/dl) into libSystem, so nothing is needed there; glibc keeps libm
 * separate, so the runtime's <math.h> users (builtin_math.c et al.) need an
 * explicit `-lm`. A Zig-linked Linux Rust staticlib also needs Zig's `libunwind`
 * made explicit; native cc drivers normally add their platform unwind runtime
 * themselves. These must trail the runtime archives so the linker resolves the
 * archives' references left-to-right.
 */
export function platformLinkArgs(
	platform: NodeJS.Platform = process.platform,
	zigCross = false,
): Array<string> {
	return platform === "linux" ? ["-lm", ...(zigCross ? ["-lunwind"] : [])] : [];
}

const GMALLOC_PATH = "/usr/lib/libgmalloc.dylib";

/** Select the native test instruments without inheriting another malloc instrument. */
export function sanitizerTestEnvironment(
	platform: NodeJS.Platform,
	base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const inserted = base.DYLD_INSERT_LIBRARIES?.split(":")
		.filter((file) => file !== GMALLOC_PATH)
		.join(":");
	return {
		...base,
		MAL_ASAN: platform === "darwin" ? "0" : "1",
		MAL_UBSAN: platform === "darwin" ? "1" : "0",
		MAL_TSAN: "0",
		MAL_GC_AT_EXIT: "1",
		DYLD_INSERT_LIBRARIES: inserted || undefined,
		ASAN_OPTIONS: "abort_on_error=1:detect_leaks=1:halt_on_error=1",
		UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1",
	};
}
