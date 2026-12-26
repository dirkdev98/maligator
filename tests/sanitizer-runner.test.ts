import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	cleanTestEnvironment,
	isCanonicalTestEnvironmentChild,
} from "../scripts/test-environment.ts";
import { sanitizerEnvironment } from "../scripts/test-sanitize.ts";
import { sanitizerTestEnvironment } from "../src/build-flags.ts";
import { scaledNativeRunTimeoutMs } from "../src/test-harness.ts";
import { TEST_TELEMETRY_ENV } from "../src/test-telemetry.ts";

describe("sanitizer runner", () => {
	it("replaces competing instruments while preserving unrelated injected libraries", () => {
		const environment = sanitizerTestEnvironment("darwin", {
			MAL_ASAN: "1",
			MAL_TSAN: "1",
			DYLD_INSERT_LIBRARIES: "/usr/lib/libgmalloc.dylib:/fictional/helper.dylib",
		});
		expect(environment).toMatchObject({
			MAL_ASAN: "0",
			MAL_UBSAN: "1",
			MAL_TSAN: "0",
			DYLD_INSERT_LIBRARIES: "/fictional/helper.dylib",
		});
	});
	it("scales native child deadlines independently for sanitizers and maximal GC stress", () => {
		expect(scaledNativeRunTimeoutMs(undefined, {})).toBe(20000);
		expect(scaledNativeRunTimeoutMs(undefined, { MAL_UBSAN: "1" })).toBe(60000);
		expect(scaledNativeRunTimeoutMs(20000, {})).toBe(20000);
		expect(scaledNativeRunTimeoutMs(20000, { MAL_UBSAN: "1" })).toBe(60000);
		expect(scaledNativeRunTimeoutMs(20000, { MAL_ASAN: "1" })).toBe(60000);
		expect(scaledNativeRunTimeoutMs(20000, { MAL_GC_STRESS: "1" })).toBe(60000);
		expect(
			scaledNativeRunTimeoutMs(undefined, { MAL_ASAN: "1", MAL_GC_STRESS: "1" }),
		).toBe(180000);
		expect(scaledNativeRunTimeoutMs(20000, { MAL_UBSAN: "1", MAL_GC_STRESS: "1" })).toBe(
			180000,
		);
		expect(
			scaledNativeRunTimeoutMs(20000, {
				MAL_ASAN: "1",
				MAL_UBSAN: "1",
				MAL_GC_STRESS: "1",
			}),
		).toBe(180000);
		expect(
			scaledNativeRunTimeoutMs(20000, { MAL_ASAN: "1", MAL_GC_STRESS: "1000" }),
		).toBe(60000);
	});

	it("uses UBSan on Darwin where ASan deadlocks during loader initialization", () => {
		expect(sanitizerEnvironment("darwin", { MAL_NATIVE_PREWARM: "0" }, 8)).toMatchObject({
			MALIGATOR_WORKERS: "4",
			CARGO_BUILD_JOBS: "4",
			MAL_BUILD_JOBS: "4",
			MAL_SANITIZER_WORKERS: "2",
			MAL_TEST_WORKERS: "2",
			MAL_PREPARATION_BUILD_JOBS: "4",
			MAL_UBSAN: "1",
			MAL_GC_AT_EXIT: "1",
			UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1",
		});
	});

	it("uses the combined ASan and UBSan compiler mode elsewhere", () => {
		expect(sanitizerEnvironment("linux", { MAL_NATIVE_PREWARM: "0" }, 8)).toMatchObject({
			MALIGATOR_WORKERS: "4",
			CARGO_BUILD_JOBS: "4",
			MAL_ASAN: "1",
			MAL_GC_AT_EXIT: "1",
			MAL_BUILD_JOBS: "4",
			MAL_SANITIZER_WORKERS: "2",
			MAL_TEST_WORKERS: "2",
			MAL_PREPARATION_BUILD_JOBS: "4",
			ASAN_OPTIONS: "abort_on_error=1:detect_leaks=1:halt_on_error=1",
			UBSAN_OPTIONS: "halt_on_error=1:print_stacktrace=1",
		});
	});

	it("keeps explicit sanitizer and nested build worker bounds", () => {
		expect(
			sanitizerEnvironment(
				"darwin",
				{ MAL_BUILD_JOBS: "3", MAL_SANITIZER_WORKERS: "4" },
				8,
			),
		).toMatchObject({ MAL_BUILD_JOBS: "3", MAL_SANITIZER_WORKERS: "4" });
	});

	it("plans sanitizer workers after automatic pack preparation", () => {
		const files = [
			"tests/native/example.test.ts",
			"tests/native/other-example.test.ts",
			"tests/native/third-example.test.ts",
		];
		const plan = JSON.parse(
			execFileSync(
				process.execPath,
				["scripts/test-sanitize.ts", "--plan=json", ...files],
				{
					encoding: "utf8",
					env: {
						...process.env,
						GITHUB_ACTIONS: undefined,
						MALIGATOR_RUNTIME_PACK: undefined,
						MALIGATOR_NATIVE_CACHE_RESTORED: undefined,
						MALIGATOR_NATIVE_SHARED_RESTORED: undefined,
						MAL_NATIVE_PREWARM: undefined,
						MALIGATOR_WORKERS: "4",
						MAL_SANITIZER_WORKERS: undefined,
					},
				},
			),
		) as { environment: NodeJS.ProcessEnv };
		const budget = Number(plan.environment.MALIGATOR_WORKERS);
		const canPrepare =
			(process.platform === "linux" && ["x64", "arm64"].includes(process.arch)) ||
			(process.platform === "darwin" && process.arch === "arm64");
		const workers = String(
			Math.min(files.length, canPrepare ? budget : Math.ceil(budget / 2)),
		);
		expect(plan.environment).toMatchObject({
			MAL_TEST_WORKERS: workers,
			MAL_SANITIZER_WORKERS: workers,
		});
	});

	it("caps sanitizer pools at the queue budget even with larger ambient counts", () => {
		expect(
			sanitizerEnvironment(
				"linux",
				{ MALIGATOR_WORKERS: "1", MAL_BUILD_JOBS: "4", MAL_SANITIZER_WORKERS: "4" },
				8,
			),
		).toMatchObject({
			MALIGATOR_WORKERS: "1",
			MAL_BUILD_JOBS: "1",
			CARGO_BUILD_JOBS: "1",
			MAL_SANITIZER_WORKERS: "1",
		});
	});

	it("passes an explicitly requested gate telemetry directory to Vitest", () => {
		expect(
			sanitizerEnvironment("darwin", { [TEST_TELEMETRY_ENV]: "/tmp/telemetry" }),
		).toMatchObject({ [TEST_TELEMETRY_ENV]: "/tmp/telemetry" });
	});

	it("scrubs ambient runtime dimensions but preserves explicit throughput controls", () => {
		expect(
			cleanTestEnvironment(
				{ MAL_GC_VERIFY: "1" },
				{
					ASAN_OPTIONS: "ambient",
					DYLD_LIBRARY_PATH: "/ambient",
					LD_AUDIT: "ambient.so",
					MALLOC_PERTURB_: "1",
					MallocCheckHeapStart: "1",
					MAL_GC_STRESS: "1",
					NODE_OPTIONS: "--inspect",
					PATH: "/bin",
					T262_COMPILE_WORKERS: "4",
					T262_OBJCACHE: "1",
					T262_VARIANT: "strict",
					WPT_ROOT: "/ambient/wpt",
				},
			),
		).toEqual({
			MAL_GC_VERIFY: "1",
			PATH: "/bin",
			T262_COMPILE_WORKERS: "4",
		});
	});

	it("does not trust a spoofed canonical-child marker with ambient dimensions", () => {
		const marker = "TEST_CANONICAL_CHILD";
		expect(
			isCanonicalTestEnvironmentChild(
				marker,
				{ MAL_GC_STRESS: "1" },
				{
					[marker]: "1",
					MAL_GC_STRESS: "1",
					PATH: "/bin",
				},
			),
		).toBe(true);
		expect(
			isCanonicalTestEnvironmentChild(
				marker,
				{},
				{
					[marker]: "1",
					MAL_GC_STRESS: "1",
					PATH: "/bin",
				},
			),
		).toBe(false);
	});

	it("reports the same sandbox contract without executing the sanitizer", () => {
		const plan = JSON.parse(
			execFileSync(process.execPath, ["scripts/test-sanitize.ts", "--plan=json"], {
				encoding: "utf8",
			}),
		) as {
			requirements: { capabilities: Record<string, boolean> };
			coordination: { performanceLock: boolean };
		};
		expect(plan.requirements.capabilities.loopbackListen).toBe(true);
		expect(plan.requirements.capabilities.cargoCacheWrite).toBe(true);
		expect(plan.coordination.performanceLock).toBe(false);
	});
});
