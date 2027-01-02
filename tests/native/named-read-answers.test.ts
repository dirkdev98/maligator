import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/named-read-answers.mjs";
const expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
const outDir = mkdtempSync(join(tmpdir(), "mal-named-read-answers-"));
const outputs: Array<{ name: string; results: Record<string, unknown> }> = [];

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

beforeAll(() => {
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "named-read-answers",
		config: resolveBuildConfig({ engine: { eval: true } }),
		outDir,
	});
	for (const backend of ["compiled", "interpreted"] as const) {
		for (const [mode, env] of [
			["normal", {}],
			["GC stress", STRESS_ENV],
		] as const) {
			outputs.push({
				name: `${backend}, ${mode}`,
				results: JSON.parse(runToStdout(pair[backend], { env })) as Record<
					string,
					unknown
				>,
			});
		}
	}
});

it.each(Object.entries(expected))("%s", (behavior, result) => {
	for (const { name, results } of outputs)
		expect(results[behavior], name).toEqual(result);
});

it("validates inherited reads across prototype mutations and realms", () => {
	const fixture = "tests/local/inherited-data-receivers.mjs";
	const binary = buildNativeBinary({
		fixture,
		name: "inherited-data-receivers",
		outDir,
		nativeStackRoots: "precise",
		config: resolveBuildConfig({
			engine: { primordials: "locked", realms: true, eval: true },
		}),
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(nodeReferenceOutput([fixture]));
});

it("uses the current collection method after a receiver guess", () => {
	const fixture = "tests/local/receiver-method-calls.mjs";
	const binary = buildNativeBinary({
		fixture,
		name: "receiver-method-calls",
		outDir,
		nativeStackRoots: "precise",
		config: resolveBuildConfig({ engine: { primordials: "locked" } }),
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(nodeReferenceOutput([fixture]));
});
