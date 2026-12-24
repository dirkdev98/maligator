import { mkdtempSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	BuildConfigError,
	buildConfigCacheSuffix,
	buildDerivationFromConfig,
	intlCargoFeatures,
	loadBuildConfig,
	resolveBuildConfig,
	resolveOutputName,
} from "../src/build-config.ts";
import type { MaligatorBuildConfig } from "../src/build-config.ts";
import { normalizeNativeFeatures } from "../src/build-flags.ts";
import { literalDefinitionHost } from "./helpers/definition-host.ts";

function tmpdir(): string {
	return mkdtempSync(path.join(os.tmpdir(), "mal-cfg-"));
}

function load(dir: string, configPath?: string) {
	return loadBuildConfig(configPath, literalDefinitionHost(dir));
}

function writeConfig(dir: string, contents: string): void {
	writeFileSync(
		path.join(dir, "maligator.build.ts"),
		`import { defineBuild } from "@maligator/cli";\nexport default defineBuild(${contents});\n`,
	);
}

describe("resolveBuildConfig defaults", () => {
	it("defaults eval OFF and resolves packages with the server conditions", () => {
		const config = resolveBuildConfig({});
		expect(config.engine.primordials).toBe("locked");
		expect(config.engine.eval).toBe(false);
		expect(config.engine.intl.enabled).toBe(false);
		expect(config.modules.aliases).toEqual({});
		expect(config.modules.conditions).toEqual(["maligator", "node"]);
	});

	it("defaults RegExp ON (core language policy)", () => {
		expect(resolveBuildConfig({}).engine.regexp).toBe(true);
		expect(resolveBuildConfig({ engine: { regexp: false } }).engine.regexp).toBe(false);
	});

	it("requires RegExp for the embedded eval compiler", () => {
		expect(() => resolveBuildConfig({ engine: { eval: true, regexp: false } })).toThrow(
			/embedded compiler .* needs the RegExp engine.*`engine\.regexp: false`/,
		);
	});

	it("defaults Temporal OFF and honors an explicit opt-in", () => {
		expect(resolveBuildConfig({}).engine.temporal).toBe(false);
		expect(resolveBuildConfig({ engine: { temporal: true } }).engine.temporal).toBe(true);
	});

	it("honors explicit values", () => {
		const config = resolveBuildConfig({ engine: { eval: true } });
		expect(config.engine.eval).toBe(true);
		expect(resolveBuildConfig({ engine: { eval: "compile-check" } }).engine.eval).toBe(
			"compile-check",
		);
	});

	it("allows conformance builds to opt into mutable primordials", () => {
		const config = resolveBuildConfig({ engine: { primordials: "mutable" } });
		expect(config.engine.primordials).toBe("mutable");
		expect(buildDerivationFromConfig(config).features.primordialsLocked).toBe(false);
		expect(buildDerivationFromConfig(config).features.cDefines).toContain(
			"-DMAL_PRIMORDIALS_LOCKED=0",
		);
	});
});

describe("loadBuildConfig", () => {
	it("returns defaults (eval OFF) when no config file is present", async () => {
		expect((await load(tmpdir())).engine.eval).toBe(false);
	});

	it("reads a literal config wrapped in the helper without compiling it", async () => {
		const dir = tmpdir();
		const file = path.join(dir, "maligator.build.ts");
		writeFileSync(
			file,
			`import { defineBuild } from "@maligator/cli";
import type { MaligatorBuildConfig } from "@maligator/cli";
export default defineBuild({ entry: "src/main.ts", engine: { regexp: false } } satisfies MaligatorBuildConfig);
`,
		);
		const read: Array<string> = [];
		const config = await loadBuildConfig(undefined, {
			...literalDefinitionHost(dir),
			observe: (files) => read.push(...files.map((observed) => observed.path)),
		});
		expect(config).toMatchObject({ entry: "src/main.ts", engine: { regexp: false } });
		expect(read).toEqual([file]);
	});

	it("reads maligator.build.ts from cwd", async () => {
		const dir = tmpdir();
		writeConfig(dir, JSON.stringify({ engine: { eval: true } }));
		expect((await load(dir)).engine.eval).toBe(true);
	});

	it("accepts exact module aliases", async () => {
		const dir = tmpdir();
		writeConfig(
			dir,
			JSON.stringify({ modules: { aliases: { "package-entry": "./src/pure.ts" } } }),
		);
		expect((await load(dir)).modules.aliases).toEqual({
			"package-entry": "./src/pure.ts",
		});
	});

	it("accepts module export conditions", async () => {
		const dir = tmpdir();
		writeConfig(
			dir,
			JSON.stringify({ modules: { conditions: ["maligator", "worker"] } }),
		);
		expect((await load(dir)).modules.conditions).toEqual(["maligator", "worker"]);
	});

	it.each(["import", "require", "default", ""])(
		"rejects the module export condition %j",
		async (condition) => {
			const dir = tmpdir();
			writeConfig(dir, JSON.stringify({ modules: { conditions: [condition] } }));
			await expect(load(dir)).rejects.toThrow(/modules\.conditions/);
		},
	);

	it("rejects malformed module aliases", async () => {
		const dir = tmpdir();
		writeConfig(dir, JSON.stringify({ modules: { aliases: { package: "" } } }));
		await expect(load(dir)).rejects.toThrow(
			/modules\.aliases.*record of non-empty string replacements/,
		);
	});

	it("accepts C libraries with discovery overrides", async () => {
		const dir = tmpdir();
		const ffi = {
			raylib: {
				contract: "native/raylib.ffi.ts",
				find: { pkgConfig: "raylib", frameworks: ["Cocoa"] },
				link: "shared",
			},
		};
		writeConfig(dir, JSON.stringify({ ffi }));
		expect((await load(dir)).ffi).toEqual(ffi);
	});

	it("rejects C library names, discovery, and link modes it cannot use", async () => {
		const dir = tmpdir();
		const rejects = async (ffi: unknown, message: RegExp) => {
			writeConfig(dir, JSON.stringify({ ffi }));
			await expect(load(dir)).rejects.toThrow(message);
		};
		await rejects(
			{ "ray-lib": { contract: "a.ts" } },
			/'ffi\.ray-lib' must be named by lowercase/,
		);
		await rejects(
			{ raylib: { contract: "a.ts", find: {} } },
			/'ffi\.raylib\.find' must name pkgConfig/,
		);
		await rejects(
			{ raylib: { contract: "a.ts", find: { pkgConfig: "raylib", static: true } } },
			/unknown key 'ffi\.raylib\.find\.static'/,
		);
		await rejects(
			{ raylib: { contract: "a.ts", link: "dynamic" } },
			/'ffi\.raylib\.link' must be "static" or "shared"/,
		);
	});

	it("throws when an explicit --config path is missing", async () => {
		await expect(load(tmpdir(), "nope.json")).rejects.toThrow(BuildConfigError);
	});

	it("hard-errors on an unknown key", async () => {
		const dir = tmpdir();
		writeConfig(dir, JSON.stringify({ engine: { evel: true } }));
		await expect(load(dir)).rejects.toThrow(/unknown key 'engine\.evel'/);
	});

	it("hard-errors on a wrong value type", async () => {
		const dir = tmpdir();
		writeConfig(dir, JSON.stringify({ engine: { eval: "yes" } }));
		await expect(load(dir)).rejects.toThrow(
			/'engine\.eval' must be a boolean or "compile-check"/,
		);
	});

	it("rejects an unknown primordial policy", async () => {
		const dir = tmpdir();
		writeConfig(dir, JSON.stringify({ engine: { primordials: "frozen" } }));
		await expect(load(dir)).rejects.toThrow(
			/'engine\.primordials' must be "locked" or "mutable"/,
		);
	});

	it("hard-errors on locale subsetting (not yet supported)", async () => {
		const dir = tmpdir();
		writeConfig(
			dir,
			JSON.stringify({ engine: { intl: { enabled: true, languages: ["en"] } } }),
		);
		await expect(load(dir)).rejects.toThrow(/locale subsetting.*not yet supported/);
	});

	it("allows languages when Intl is disabled (irrelevant, no error)", async () => {
		const dir = tmpdir();
		writeConfig(
			dir,
			JSON.stringify({ engine: { intl: { enabled: false, languages: ["en"] } } }),
		);
		expect((await load(dir)).engine.intl.enabled).toBe(false);
	});

	it("hard-errors on an unknown intl.features service name", async () => {
		const dir = tmpdir();
		writeConfig(
			dir,
			JSON.stringify({
				engine: { intl: { enabled: true, features: ["collator", "bogus"] } },
			}),
		);
		await expect(load(dir)).rejects.toThrow(/unknown service 'bogus'/);
	});

	it("accepts a valid intl.features subset", async () => {
		const dir = tmpdir();
		writeConfig(
			dir,
			JSON.stringify({
				engine: { intl: { enabled: true, features: ["number-format"] } },
			}),
		);
		expect((await load(dir)).engine.intl.features).toEqual(["number-format"]);
	});
});

describe("resolveOutputName", () => {
	it("prefers outputName over package.json and the directory", () => {
		const dir = tmpdir();
		writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ name: "package-name" }),
		);
		expect(resolveOutputName(resolveBuildConfig({ outputName: "configured" }), dir)).toBe(
			"configured",
		);
	});

	it("uses the unscoped portion of package.json#name", () => {
		const dir = tmpdir();
		writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ name: "@scope/tool" }),
		);
		expect(resolveOutputName(resolveBuildConfig({}), dir)).toBe("tool");
	});

	it("falls back to the working-directory basename", () => {
		const dir = tmpdir();
		expect(resolveOutputName(resolveBuildConfig({}), dir)).toBe(path.basename(dir));
	});

	it.each(["", ".", "..", "nested/name", "nested\\name"])(
		"rejects unsafe configured output name %j",
		(outputName) => {
			expect(() =>
				resolveOutputName(resolveBuildConfig({ outputName }), tmpdir()),
			).toThrow(/non-empty binary name/);
		},
	);
});

describe("intl feature → cargo features", () => {
	const config = (intl: object) => resolveBuildConfig({ engine: { intl } });

	it("Intl off → no cargo features", () => {
		expect(intlCargoFeatures(config({ enabled: false }))).toEqual([]);
	});

	it("all services (empty features) → default intl-full", () => {
		expect(intlCargoFeatures(config({ enabled: true }))).toEqual([]); // empty → cargo default (intl-full)
	});

	it("subset → per-service cargo features", () => {
		const subset = config({ enabled: true, features: ["number-format", "collator"] });
		expect(intlCargoFeatures(subset).sort()).toEqual([
			"intl-collator",
			"intl-number-format",
		]);
	});

	it("compiles the same C runtime for every Intl and Temporal policy", () => {
		const engines: Array<NonNullable<MaligatorBuildConfig["engine"]>> = [
			{},
			{ temporal: true },
			{ intl: { enabled: true } },
			{ intl: { enabled: true, features: ["segmenter"] } },
		];
		const defines = engines.map(
			(engine) =>
				buildDerivationFromConfig(resolveBuildConfig({ engine })).features.cDefines,
		);
		expect(new Set(defines.map((entry) => JSON.stringify(entry))).size).toBe(1);
	});

	it("distinct feature sets get distinct output suffixes; all-services is canonical", () => {
		const all = resolveBuildConfig({
			engine: { eval: true, realms: true, temporal: true, intl: { enabled: true } },
		});
		const subset = resolveBuildConfig({
			engine: { eval: true, intl: { enabled: true, features: ["number-format"] } },
		});
		expect(buildConfigCacheSuffix(all)).toBe(""); // canonical
		expect(buildConfigCacheSuffix(subset)).toMatch(/^[0-9a-f]{8}$/);
		expect(buildConfigCacheSuffix(subset)).not.toBe(buildConfigCacheSuffix(all));
	});
});

describe("buildConfigCacheSuffix", () => {
	it("is a stable non-empty hash for eval-off", () => {
		const off = resolveBuildConfig({ engine: { eval: false } });
		const suffix = buildConfigCacheSuffix(off);
		expect(suffix).toMatch(/^[0-9a-f]{8}$/);
		expect(buildConfigCacheSuffix(off)).toBe(suffix);
	});

	it("separates mutable and locked primordial artifacts", () => {
		const locked = resolveBuildConfig({
			engine: { eval: true, realms: true, temporal: true, intl: { enabled: true } },
		});
		const mutable = resolveBuildConfig({
			engine: {
				primordials: "mutable",
				eval: true,
				realms: true,
				temporal: true,
				intl: { enabled: true },
			},
		});
		expect(buildConfigCacheSuffix(locked)).toBe("");
		expect(buildConfigCacheSuffix(mutable)).toMatch(/^[0-9a-f]{8}$/);
		expect(normalizeNativeFeatures({ primordialsLocked: false }).cDefines).toContain(
			"-DMAL_PRIMORDIALS_LOCKED=0",
		);
	});

	it("compile-check shares eval-off runtime features and cache identity", () => {
		const off = resolveBuildConfig({ engine: { eval: false } });
		const checked = resolveBuildConfig({ engine: { eval: "compile-check" } });
		expect(buildDerivationFromConfig(checked).features.evalEnabled).toBe(false);
		expect(buildDerivationFromConfig(checked).features).toEqual(
			buildDerivationFromConfig(off).features,
		);
		expect(buildConfigCacheSuffix(checked)).toBe(buildConfigCacheSuffix(off));
	});

	it("regexp-off gets a distinct non-empty output suffix", () => {
		const canonical = resolveBuildConfig({});
		const noRegexp = resolveBuildConfig({ engine: { regexp: false } });
		expect(buildConfigCacheSuffix(noRegexp)).toMatch(/^[0-9a-f]{8}$/);
		expect(buildConfigCacheSuffix(noRegexp)).not.toBe(buildConfigCacheSuffix(canonical));
	});

	it("Temporal-off gets a distinct non-empty output suffix", () => {
		const canonical = resolveBuildConfig({
			engine: { eval: true, realms: true, temporal: true, intl: { enabled: true } },
		});
		const noTemporal = resolveBuildConfig({
			engine: { eval: true, realms: true, temporal: false, intl: { enabled: true } },
		});
		expect(buildDerivationFromConfig(noTemporal).features.temporalEnabled).toBe(false);
		expect(buildDerivationFromConfig(canonical).features.temporalEnabled).toBe(true);
		expect(buildConfigCacheSuffix(noTemporal)).not.toBe(
			buildConfigCacheSuffix(canonical),
		);
	});
});

describe("host component derivation", () => {
	it("links the web and Node components only for a program that uses the host", () => {
		const config = resolveBuildConfig({});
		const host = buildDerivationFromConfig(config).features.cargoFeatures;
		expect(host).toEqual(expect.arrayContaining(["node-crypto", "tls", "url", "zlib"]));
		const lean = buildDerivationFromConfig(config, { usesHost: false }).features
			.cargoFeatures;
		expect(
			lean.filter((feature) => host.includes(feature) && feature !== "regexp"),
		).toEqual([]);
	});
});

describe("engine.realms build plumbing", () => {
	const canonical = resolveBuildConfig({
		engine: { eval: true, realms: true, temporal: true, intl: { enabled: true } },
	});
	const realmsOff = resolveBuildConfig({
		engine: { eval: true, realms: false, intl: { enabled: true } },
	});

	it("defaults realms OFF (product default), honors explicit true", () => {
		expect(resolveBuildConfig({}).engine.realms).toBe(false);
		expect(resolveBuildConfig({ engine: { realms: true } }).engine.realms).toBe(true);
	});

	it("threads engine.realms into the build derivation", () => {
		expect(buildDerivationFromConfig(canonical).features.realmsEnabled).toBe(true);
		expect(buildDerivationFromConfig(realmsOff).features.realmsEnabled).toBe(false);
	});

	it("emits -DMAL_REALMS=0 only when realms is disabled", () => {
		expect(normalizeNativeFeatures({ realmsEnabled: false }).cDefines).toContain(
			"-DMAL_REALMS=0",
		);
		expect(normalizeNativeFeatures({ realmsEnabled: true }).cDefines).not.toContain(
			"-DMAL_REALMS=0",
		);
		expect(normalizeNativeFeatures({}).cDefines).not.toContain("-DMAL_REALMS=0");
	});

	it("realms-on is canonical (C suffix ''); realms-off gets a distinct C hash", () => {
		expect(buildConfigCacheSuffix(canonical)).toBe("");
		expect(buildConfigCacheSuffix(realmsOff)).toMatch(/^[0-9a-f]{8}$/);
		expect(buildConfigCacheSuffix(realmsOff)).not.toBe(buildConfigCacheSuffix(canonical));
	});
});
