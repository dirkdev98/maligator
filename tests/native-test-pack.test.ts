import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fixturePackCache } from "../scripts/ci-fixture-pack-cache.ts";
import { nativeTestPackVariants } from "../scripts/native-test-pack-selection.ts";
import {
	nativeTestPackEnvironment,
	planNativeTestPackVariants,
	plannedNativeTestWorkload,
} from "../scripts/native-test-pack.ts";
import { artifactIdentity } from "../src/artifact-store.ts";
import { PACK_MANIFEST_SCHEMA } from "../src/driver/pack.ts";

const command = "scripts/native-test-pack.ts";
const fixedArrays = "tests/native/fixed-typed-array-region.test.ts";
const stringSpans = "tests/native/string-span-region.test.ts";

const environment = {
	...process.env,
	MALIGATOR_RUNTIME_PACK: undefined,
	MALIGATOR_DRIVER_PACK: undefined,
	MAL_NATIVE_PREWARM: undefined,
};

describe("native test pack cache input", () => {
	it("treats a pack cache from an older manifest generation as a build miss", async ({
		onTestFinished,
	}) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-fixture-cache-"));
		onTestFinished(() => {
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		});
		vi.stubEnv("RUNNER_TEMP", directory);
		vi.stubEnv("ImageOS", "fixture-os");
		vi.stubEnv("MALIGATOR_CACHE_DIR", path.join(directory, "cache"));
		const target = "x86_64-unknown-linux-gnu";
		const legacyKey = `maligator-fixture-pack-v1-fixture-os-${target}-none-${artifactIdentity("locked/0/0/0/0")}-${"a".repeat(64)}`;
		const service = {
			restoreCache(
				[archive]: Array<string>,
				key: string,
				restoreKeys: Array<string> = [],
			) {
				if (
					legacyKey !== key &&
					!restoreKeys.some((prefix) => legacyKey.startsWith(prefix))
				)
					return Promise.resolve(undefined);
				const pack = path.join(archive!, "pack");
				mkdirSync(pack, { recursive: true });
				writeFileSync(
					path.join(pack, "pack.json"),
					JSON.stringify({ schema: PACK_MANIFEST_SCHEMA - 1 }),
				);
				return Promise.resolve(legacyKey);
			},
			saveCache() {
				return Promise.reject(new Error("a lookup alone must not publish a cache entry"));
			},
		};
		await expect(
			fixturePackCache(target, "none", service).restore({ primordials: "locked" }),
		).resolves.toBeUndefined();
	});

	it("lists the same variants for either order of the selected files", async () => {
		const listed = await nativeTestPackVariants([fixedArrays, stringSpans]);
		expect(listed).toEqual(await nativeTestPackVariants([stringSpans, fixedArrays]));
		expect(listed).toEqual([
			{ primordials: "locked" },
			{ primordials: "mutable" },
			{ primordials: "mutable", realmsEnabled: true },
		]);
	});

	it("lists the profiling variant selected by a fixture's case table", () => {
		const listed = execFileSync(
			process.execPath,
			[
				command,
				"--lane",
				"native",
				"--list",
				"--",
				"tests/native/closure-state-sharing.test.ts",
			],
			{ encoding: "utf8", env: environment },
		);
		expect(JSON.parse(listed)).toContainEqual({
			primordials: "locked",
			profileEnabled: true,
			perfStats: true,
		});
	});

	it("prints the selected sanitizer shard with its eval counters", () => {
		const result = spawnSync(
			process.execPath,
			[
				command,
				"--lane",
				"sanitizer",
				"--list",
				"--pack-set",
				"variants",
				"--shard",
				"1/2",
				"--",
				"tests/native/arguments-forwarding.test.ts",
			],
			{ encoding: "utf8", env: environment },
		);
		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toEqual([
			{
				primordials: "locked",
				realmsEnabled: true,
				runtimeCompiler: true,
				perfStats: true,
			},
			{ primordials: "mutable" },
		]);
	});

	it("resolves fixture pack options across the native and sanitizer corpus", async () => {
		await expect(nativeTestPackVariants([])).resolves.toContainEqual({
			primordials: "mutable",
			profileEnabled: true,
			perfStats: true,
		});
	});

	it("selects both runtime compiler packs prepared directly by the eval hooks", async () => {
		const variants = await nativeTestPackVariants(["tests/native/runtime-eval.test.ts"]);
		expect(variants.filter((variant) => variant.runtimeCompiler)).toEqual([
			{ primordials: "locked", realmsEnabled: true, runtimeCompiler: true },
			{ primordials: "mutable", realmsEnabled: true, runtimeCompiler: true },
		]);
	});

	it("assigns each fixture variant to exactly one preparation shard", async () => {
		const files = ["run", stringSpans];
		const shards = [
			await planNativeTestPackVariants(files, undefined, "base", "sanitizer"),
			await planNativeTestPackVariants(
				files,
				{ index: 1, count: 2 },
				"variants",
				"sanitizer",
			),
			await planNativeTestPackVariants(
				files,
				{ index: 2, count: 2 },
				"variants",
				"sanitizer",
			),
		];
		expect(shards.every((shard) => shard.length > 0)).toBe(true);
		expect(
			shards
				.flat()
				.map((variant) => JSON.stringify(variant))
				.sort(),
		).toEqual(
			(await nativeTestPackVariants(files))
				.map((variant) => JSON.stringify(variant))
				.sort(),
		);
	});

	it("passes a supplied fixture inventory to the test process without preparing packs", async ({
		onTestFinished,
	}) => {
		vi.doMock("../src/runtime-pack/prepare.ts", () => {
			throw new Error("a shard must use the supplied packs");
		});
		onTestFinished(() => {
			vi.doUnmock("../src/runtime-pack/prepare.ts");
		});
		const base = "/fictional/locked/pack.json";
		const inventory = JSON.stringify([base, "/fictional/mutable/pack.json"]);
		const supplied = {
			MALIGATOR_RUNTIME_PACK: base,
			MALIGATOR_NATIVE_FIXTURE_PACKS: inventory,
		};
		const prepared = await nativeTestPackEnvironment(supplied, ["run", stringSpans]);
		expect(prepared).toEqual(supplied);
	});

	it("allocates sanitizer workers as prepared when CI supplies an inventory without a cache restore", () => {
		const base = "/fictional/locked/pack.json";
		const environment = {
			GITHUB_ACTIONS: "true",
			MAL_ASAN: "1",
			MALIGATOR_RUNTIME_PACK: base,
			MALIGATOR_NATIVE_FIXTURE_PACKS: JSON.stringify([base]),
		};
		expect(plannedNativeTestWorkload(environment, "linux")).toBe("prepared-native");
	});

	it("lists the counter-enabled eval variants requested through fixture config", async () => {
		const listed = await planNativeTestPackVariants(
			["tests/native/arguments-forwarding.test.ts"],
			undefined,
			"all",
			"sanitizer",
		);
		expect(listed).toEqual([
			{ primordials: "locked" },
			{
				primordials: "locked",
				realmsEnabled: true,
				runtimeCompiler: true,
				perfStats: true,
			},
			{ primordials: "mutable" },
			{
				primordials: "mutable",
				realmsEnabled: true,
				runtimeCompiler: true,
				perfStats: true,
			},
		]);
	});

	it("lists counters carried through shared fixture options and property reads", async () => {
		const listed = await planNativeTestPackVariants(
			["tests/native/promise-all-dense.test.ts"],
			undefined,
			"all",
			"sanitizer",
		);
		expect(listed).toEqual(
			expect.arrayContaining([
				{ primordials: "locked", perfStats: true },
				{ primordials: "mutable", perfStats: true },
				{ primordials: "locked", realmsEnabled: true, perfStats: true },
			]),
		);
	});

	it("writes a single JSON document giving each prepared manifest and its source", () => {
		const prepare = `
			export function preparePack({ primordials, realmsEnabled }) {
				const variant = primordials + (realmsEnabled ? "-realms" : "");
				return { packJson: "/fictional/" + variant + "/pack.json", hit: !realmsEnabled };
			}
			export const prepareLinuxPack = preparePack;`;
		const hook = `
			import { registerHooks } from "node:module";
			registerHooks({
				resolve(specifier, context, nextResolve) {
					if (specifier !== "../src/runtime-pack/prepare.ts" ||
						!context.parentURL?.endsWith("/scripts/native-test-pack.ts")) {
						return nextResolve(specifier, context);
					}
					return {
						url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(prepare)}`)},
						shortCircuit: true,
					};
				},
			});`;
		const run = spawnSync(
			process.execPath,
			[
				"--import",
				`data:text/javascript,${encodeURIComponent(hook)}`,
				command,
				"--lane",
				"sanitizer",
				"--",
				stringSpans,
			],
			{ encoding: "utf8", env: environment },
		);
		expect(run.status, run.stderr).toBe(0);
		expect(JSON.parse(run.stdout)).toEqual({
			packJson: "/fictional/locked/pack.json",
			packs: [
				"/fictional/locked/pack.json",
				"/fictional/mutable/pack.json",
				"/fictional/mutable-realms/pack.json",
			],
			prepared: [
				{ pack: "/fictional/locked/pack.json", source: "cache" },
				{ pack: "/fictional/mutable/pack.json", source: "cache" },
				{ pack: "/fictional/mutable-realms/pack.json", source: "built" },
			],
		});
	});
});
