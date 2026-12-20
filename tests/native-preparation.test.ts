import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeRustTarget } from "../src/toolchain.ts";
import { setup } from "./native/setup.ts";

vi.mock(import("../src/toolchain.ts"), async (importOriginal) => ({
	...(await importOriginal()),
	nativeRustTarget: vi.fn(),
}));
vi.mock("../bench/poc/pack/prepare.ts", () => ({
	preparePack: ({ sanitizer }: { sanitizer: string }) => ({
		packJson: `/prepared/darwin-${sanitizer}/pack.json`,
	}),
	prepareLinuxPack: () => ({ packJson: "/prepared/linux/pack.json" }),
}));

describe("native runtime pack preparation", () => {
	beforeEach(() => {
		vi.stubEnv("MAL_NATIVE_PREWARM", undefined);
		vi.stubEnv("MALIGATOR_RUNTIME_PACK", undefined);
		vi.stubEnv("MALIGATOR_POC_PACK", undefined);
		vi.stubEnv("MAL_ASAN", undefined);
		vi.stubEnv("MAL_UBSAN", undefined);
		vi.stubEnv("MAL_TSAN", undefined);
		vi.mocked(nativeRustTarget).mockReturnValue("aarch64-apple-darwin");
	});

	afterEach(() => vi.unstubAllEnvs());

	it("publishes the pack manifest used by fixture builds", () => {
		setup();
		expect(process.env.MALIGATOR_RUNTIME_PACK).toBe("/prepared/darwin-none/pack.json");
	});

	it("forwards the CI-prepared manifest to the product CLI", () => {
		vi.stubEnv("MALIGATOR_POC_PACK", "/ci/pack.json");
		setup();
		expect(process.env.MALIGATOR_RUNTIME_PACK).toBe("/ci/pack.json");
	});

	it("keeps an explicit pack override", () => {
		vi.stubEnv("MALIGATOR_RUNTIME_PACK", "/custom/pack.json");
		setup();
		expect(process.env.MALIGATOR_RUNTIME_PACK).toBe("/custom/pack.json");
	});

	it("honors disabled prewarming", () => {
		vi.stubEnv("MAL_NATIVE_PREWARM", "0");
		setup();
		expect(process.env.MALIGATOR_RUNTIME_PACK).toBeUndefined();
	});

	it("selects an instrumented pack when a Darwin fixture requests UBSan", () => {
		vi.stubEnv("MAL_UBSAN", "1");
		vi.stubEnv("MALIGATOR_POC_PACK", "/ci/ordinary/pack.json");
		setup();
		expect(process.env.MALIGATOR_RUNTIME_PACK).toBe("/prepared/darwin-ubsan/pack.json");
	});

	it("leaves an unsupported sanitizer to the fixture build", () => {
		vi.mocked(nativeRustTarget).mockReturnValue("x86_64-unknown-linux-gnu");
		vi.stubEnv("MAL_ASAN", "1");
		vi.stubEnv("MALIGATOR_POC_PACK", "/ci/ordinary/pack.json");
		setup();
		expect(process.env.MALIGATOR_RUNTIME_PACK).toBeUndefined();
	});
});
