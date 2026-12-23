import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/iterator-next-direct-calls.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-iterator-next-direct-calls-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["conservative", "precise"] as const)("%s roots", (nativeStackRoots) => {
	it("keeps the record's next for sloppy, replaced, throwing and alternating next methods", () => {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			outDir,
			name: `iterator-next-${nativeStackRoots}`,
			nativeStackRoots,
		});
		const expected = nodeReferenceOutput([fixture]);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	}, 600_000);
});

it("runs a foreign-realm next in its own realm and returns to the loop's realm", () => {
	const realmFixture = "tests/local/iterator-next-realms.js";
	const expected = nodeReferenceOutput([
		"--expose-gc",
		"-e",
		`globalThis.$262={createRealm(){return {global:require("node:vm").runInNewContext("globalThis")};}};require(${JSON.stringify(join(process.cwd(), realmFixture))});`,
	]);
	for (const compiled of [true, false]) {
		const binary = buildNativeBinary({
			fixture: realmFixture,
			name: `iterator-next-realms-${compiled}`,
			compiled,
			mainFile: "runtime/test262_main.c",
			outDir,
			config: resolveBuildConfig({
				engine: { primordials: "mutable", realms: true, eval: true },
			}),
		});
		expect(
			runToStdout(binary, {
				env: { MAL_TEST262: "1", MAL_HOST_GC: "1", ...STRESS_ENV },
				timeoutMs: 60_000,
			}),
		).toBe(expected);
	}
}, 600_000);
