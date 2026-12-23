import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, HOST_MAIN } from "../../src/test-harness.ts";
import { matchingNativeSymbols } from "../helpers/native-symbols.ts";

const root = mkdtempSync(path.join(os.tmpdir(), "mal-platform-execution-"));
const config = resolveBuildConfig({ engine: { primordials: "mutable", regexp: false } });
let deadBinary: string;

beforeAll(() => {
	const fixture = path.join(root, "dead.mjs");
	writeFileSync(
		fixture,
		'import { execution } from "maligator:process"; if (!execution.compiled) throw new Error("wrong backend"); console.log("DEAD_IMPORT_OK");',
	);
	deadBinary = buildNativeBinary({
		fixture,
		name: "execution-unused",
		compiled: true,
		config,
		mainFile: HOST_MAIN,
		outDir: root,
	});
}, 300_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("prepared platform execution data", () => {
	it("excludes the native installer when its export is eliminated", async () => {
		const result = spawnSync(deadBinary, [], { encoding: "utf8", timeout: 30_000 });
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toContain("DEAD_IMPORT_OK");
		const defined = await matchingNativeSymbols(
			deadBinary,
			(symbol, type) =>
				type !== "U" &&
				(symbol === "main" || symbol === "mal_host_install_maligator_process"),
		);
		expect(defined).toEqual(["main"]);
	});

	it("is one deeply frozen value for static, namespace and dynamic imports", () => {
		const binary = buildNativeBinary({
			fixture: "tests/local/platform-execution.mjs",
			name: "execution-snapshot",
			compiled: true,
			config,
			mainFile: HOST_MAIN,
			outDir: root,
		});
		const result = spawnSync(binary, [], { encoding: "utf8", timeout: 30_000 });
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(JSON.parse(result.stdout.replace("SNAPSHOT ", ""))).toMatchObject({
			command: "test",
			compiled: true,
			config: { engine: { primordials: "mutable", regexp: false } },
		});
	}, 300_000);
});
