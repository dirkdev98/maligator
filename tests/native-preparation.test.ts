import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { locatePack } from "../src/application-build.ts";
import { PACK_ABI_VERSION } from "../src/compiler/abi.ts";
import {
	linuxPackBaseline,
	PACK_HOST_IMPORT_SLOTS,
	PACK_MANIFEST_SCHEMA,
} from "../src/driver/pack.ts";
import { nativeRustTarget } from "../src/toolchain.ts";
import { setup } from "./native/setup.ts";

vi.mock(import("../src/toolchain.ts"), async (importOriginal) => ({
	...(await importOriginal()),
	nativeRustTarget: vi.fn(),
}));
vi.mock("../src/runtime-pack/prepare.ts", () => ({
	preparePack: ({ sanitizer }: { sanitizer: string }) => ({
		packJson: `/prepared/darwin-${sanitizer}/pack.json`,
	}),
	prepareLinuxPack: ({ sanitizer }: { sanitizer: string }) => ({
		packJson: `/prepared/linux-${sanitizer}/pack.json`,
	}),
}));

describe("native runtime pack preparation", () => {
	beforeEach(() => {
		vi.stubEnv("MAL_NATIVE_PREWARM", undefined);
		vi.stubEnv("MALIGATOR_RUNTIME_PACK", undefined);
		vi.stubEnv("MALIGATOR_DRIVER_PACK", undefined);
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
		vi.stubEnv("MALIGATOR_DRIVER_PACK", "/ci/pack.json");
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
		vi.stubEnv("MALIGATOR_DRIVER_PACK", "/ci/ordinary/pack.json");
		setup();
		expect(process.env.MALIGATOR_RUNTIME_PACK).toBe("/prepared/darwin-ubsan/pack.json");
	});

	it("uses the instrumented Linux pack for ASan even when an ordinary CI pack is available", () => {
		vi.mocked(nativeRustTarget).mockReturnValue("x86_64-unknown-linux-gnu");
		vi.stubEnv("MAL_ASAN", "1");
		vi.stubEnv("MALIGATOR_DRIVER_PACK", "/ci/ordinary/pack.json");
		setup();
		expect(process.env.MALIGATOR_RUNTIME_PACK).toBe("/prepared/linux-asan/pack.json");
	});

	it("leaves a sanitizer the target has no pack for to the fixture build", () => {
		vi.stubEnv("MAL_ASAN", "1");
		setup();
		expect(process.env.MALIGATOR_RUNTIME_PACK).toBeUndefined();
	});
});

it("rejects a plain pack override for a sanitized application build", async () => {
	const target = "x86_64-unknown-linux-gnu";
	const projectRoot = mkdtempSync(path.join(tmpdir(), "mal-pack-override-"));
	try {
		const manifest = path.join(projectRoot, "pack.json");
		writeFileSync(
			manifest,
			JSON.stringify({
				schema: PACK_MANIFEST_SCHEMA,
				abiVersion: PACK_ABI_VERSION,
				hostImportSlots: PACK_HOST_IMPORT_SLOTS,
				target,
				identity: "plain",
				...linuxPackBaseline(target),
				installers: [],
				intlData: { path: "intl/index.json", size: 0, sha256: "0".repeat(64) },
				linkInputs: [],
				linkArgs: [],
				files: [],
			}),
		);
		await expect(
			locatePack(
				{
					environment: { MAL_ASAN: "1", MALIGATOR_RUNTIME_PACK: manifest },
					projectRoot,
					runtimePack: () => Promise.resolve(manifest),
					report() {},
				},
				target,
			),
		).rejects.toThrow("runtime pack with sanitizer none, not asan");
	} finally {
		rmSync(projectRoot, { recursive: true, force: true });
	}
});
