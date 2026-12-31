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

const target = "x86_64-unknown-linux-gnu";

function manifestIn(
	projectRoot: string,
	name: string,
	options: Record<string, unknown> = {},
) {
	const manifest = path.join(projectRoot, `${name}.json`);
	writeFileSync(
		manifest,
		JSON.stringify({
			schema: PACK_MANIFEST_SCHEMA,
			abiVersion: PACK_ABI_VERSION,
			hostImportSlots: PACK_HOST_IMPORT_SLOTS,
			target,
			identity: name,
			...linuxPackBaseline(target),
			installers: [],
			intlData: { path: "intl/index.json", size: 0, sha256: "0".repeat(64) },
			linkInputs: [],
			linkArgs: [],
			files: [],
			...options,
		}),
	);
	return manifest;
}

it("rejects a plain pack override for a sanitized application build", async () => {
	const projectRoot = mkdtempSync(path.join(tmpdir(), "mal-pack-override-"));
	try {
		const manifest = manifestIn(projectRoot, "plain");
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

describe("fixture pack resolution", () => {
	let projectRoot: string;
	let plain: string;
	let alternate: string;
	beforeEach(() => {
		projectRoot = mkdtempSync(path.join(tmpdir(), "mal-fixture-packs-"));
		plain = manifestIn(projectRoot, "plain");
		alternate = manifestIn(projectRoot, "alternate", {
			primordials: "mutable",
			realmsEnabled: true,
			perfStats: true,
		});
	});
	afterEach(() => rmSync(projectRoot, { recursive: true, force: true }));

	async function fixturePack(
		prepare: () => Promise<string>,
		preparedFixturePacks?: Array<string>,
		fixturePacksMayMiss = false,
	) {
		return locatePack(
			{
				environment: { MALIGATOR_RUNTIME_PACK: plain, MAL_PERF_STATS: "1" },
				projectRoot,
				runtimePack: prepare,
				report() {},
			},
			target,
			{ primordials: "mutable", realms: true },
			{ prepareFixtureVariant: true, preparedFixturePacks, fixturePacksMayMiss },
		);
	}

	it("uses the matching planned variant", async () => {
		const prepare = vi.fn(() => Promise.resolve(alternate));
		await expect(fixturePack(prepare, [plain, alternate])).resolves.toBe(alternate);
		expect(prepare).not.toHaveBeenCalled();
	});

	it("prepares a variant that the plan doesn't cover when it may miss", async () => {
		const prepare = vi.fn(() => Promise.resolve(alternate));
		await expect(fixturePack(prepare, [plain], true)).resolves.toBe(alternate);
		expect(prepare).toHaveBeenCalledOnce();
	});

	it("identifies a missing planned variant before it starts a build", async () => {
		const prepare = vi.fn(() => Promise.resolve(alternate));
		await expect(fixturePack(prepare, [plain])).rejects.toThrow(
			/primordials=mutable, realms=true.*counters=true\. The native test pack selection must include this variant\./,
		);
		expect(prepare).not.toHaveBeenCalled();
	});

	it("prepares the requested variant on demand in a plain fixture run", async () => {
		const prepare = vi.fn(() => Promise.resolve(alternate));
		await expect(fixturePack(prepare)).resolves.toBe(alternate);
		expect(prepare).toHaveBeenCalledOnce();
	});
});
