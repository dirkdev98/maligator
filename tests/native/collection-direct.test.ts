import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertPassLine,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/collection-direct.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-collection-direct-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function expectRetainedAfterCollection(binary: string): void {
	const stdout = runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } });
	assertPassLine(stdout, "collection-direct");
	expect(stdout.split("\n")).toContain("retained Map and Set entries after collection");
}

describe("Map and Set method calls", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "collection-direct",
			outDir,
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserve collection semantics as methods are replaced", () => {
		assertPassLine(runToStdout(compiled), "collection-direct");
	});

	it("keep stored keys and values live under GC stress", () => {
		expectRetainedAfterCollection(compiled);
	});

	it("preserve collection semantics in the portable interpreter", () => {
		assertPassLine(runToStdout(interpreted), "collection-direct");
		expectRetainedAfterCollection(interpreted);
	});

	it("keep small Map sets exact for canonical, identity and mixed keys", () => {
		const smallFixture = "tests/local/map-small-set.js";
		const pair = buildBackendPairFromOneProgramImage({
			fixture: smallFixture,
			name: "map-small-set",
			outDir,
		});
		const expected = nodeReferenceOutput([smallFixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	}, 600_000);
});

it("dispatches the intrinsic returned by a collection method getter", () => {
	const fixture = "tests/local/collection-method-getter.js";
	const args = ["31"];
	const binary = buildNativeBinary({
		fixture,
		name: "collection-method-getter",
		outDir,
		mainFile: HOST_MAIN,
		production: true,
		config: resolveBuildConfig({}),
	});
	const expected = nodeReferenceOutput([fixture, ...args]);
	const result = spawnSync(binary, args, { encoding: "utf8" });
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe(expected);
}, 600_000);

/** Every kind of receiver, where no program can replace the methods of a built-in prototype. */
describe("methods with the name of a collection's and locked built-ins", () => {
	const fixture = "tests/local/collection-call-receivers.mjs";
	const run = (binary: string, args: Array<string>, env: NodeJS.ProcessEnv) => {
		const result = spawnSync(binary, args, {
			encoding: "utf8",
			env: { ...process.env, ...env },
			timeout: 60_000,
		});
		expect(result.status, result.stderr).toBe(0);
		return result.stdout;
	};

	it("are the receiver's own", () => {
		const binary = buildNativeBinary({
			fixture,
			name: "collection-call-receivers",
			outDir,
			mainFile: HOST_MAIN,
			production: true,
			nativeStackRoots: "precise",
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		expect(run(binary, [], {})).toBe(nodeReferenceOutput([fixture]));
		const shallow = nodeReferenceOutput([fixture, "shallow"]);
		expect(run(binary, ["shallow"], STRESS_ENV)).toBe(shallow);
	}, 600_000);

	it("are those of the realm that the receiver is from", () => {
		const binary = buildNativeBinary({
			fixture,
			name: "collection-call-receivers-realms",
			outDir,
			mainFile: "runtime/test262_main.c",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: true },
			}),
		});
		expect(run(binary, [], { MAL_TEST262: "1" })).toBe(nodeReferenceOutput([fixture]));
	}, 600_000);
});
