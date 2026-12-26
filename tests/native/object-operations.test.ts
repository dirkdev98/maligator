import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache<ReturnType<typeof cases>>();

const FIXTURES = {
	"proxies, prototypes, receivers and classes": "tests/local/object-operations.js",
	"private brands": "tests/local/private-brands.js",
	"private methods": "tests/local/private-methods.js",
	"spread arguments": "tests/local/spread-arguments.js",
	"construction with spread arguments and default constructors":
		"tests/local/spread-construction.js",
	"private methods in eval": "tests/local/private-methods-eval.js",
	"bound constructors and species across realms": "tests/local/realm-construction.mjs",
} as const;

const outDir = mkdtempSync(join(tmpdir(), "mal-object-operations-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const cases = (output: string) =>
	output
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as unknown);

describe.each(["locked", "mutable"] as const)("%s primordials", (primordials) => {
	describe.each(Object.entries(FIXTURES))("%s", (_subject, fixture) => {
		let pair: BackendPairResult;
		beforeAll(() => {
			const evaluates = /realm-construction|-eval\./.test(fixture);
			pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `object-operations-${primordials}`,
				outDir: mkdtempSync(join(outDir, primordials)),
				config: resolveBuildConfig({
					engine: { primordials, eval: evaluates, realms: evaluates },
				}),
			});
		});

		it.each(["compiled", "interpreted"] as const)("match Node when %s", (backend) => {
			expect(cases(runToStdout(pair[backend]))).toEqual(
				nodeReference(fixture, () => cases(nodeReferenceOutput([fixture]))),
			);
		});
	});
});
