import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/commonjs-mapped-arguments.cjs";
const cases = [
	"replaceNamedArguments",
	"calleeAcrossModes",
	"frozenSlots",
	"entries",
	"parameterWrite",
	"argumentWrite",
	"changedLength",
	"siblingArrows",
	"writeFromArrow",
	"readFromDefaultArrow",
	"deleteUnmaps",
	"shortened",
	"extended",
	"borrowedMethods",
	"defaults",
	"rest",
	"destructuring",
	"strict",
	"passed",
	"nonSimpleReads",
];
const expected = nodeReferenceOutput([fixture]).trimEnd().split("\n");

describe.each(["mutable", "locked"] as const)(
	"CommonJS mapped arguments with %s primordials",
	(primordials) => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-commonjs-mapped-arguments-"));
		const outputs = new Map<string, { normal: Array<string>; stress: Array<string> }>();
		beforeAll(() => {
			const reportedCases = expected.map((line) => line.slice(0, line.indexOf(":")));
			expect(reportedCases.sort()).toEqual([...cases].sort());
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `commonjs-mapped-arguments-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials, eval: false } }),
			});
			for (const backend of ["compiled", "interpreted"] as const) {
				outputs.set(backend, {
					normal: runToStdout(pair[backend]).trimEnd().split("\n"),
					stress: runToStdout(pair[backend], { env: STRESS_ENV }).trimEnd().split("\n"),
				});
			}
		});
		afterAll(() => rmSync(outDir, { recursive: true, force: true }));

		describe.each(["compiled", "interpreted"] as const)("%s backend", (backend) => {
			it.each(cases)("matches Node for %s with and without GC stress", (name) => {
				const lines = expected.filter((line) => line.startsWith(`${name}:`));
				expect(lines).toHaveLength(1);
				const [line] = lines;
				expect(outputs.get(backend)?.normal).toContain(line);
				expect(outputs.get(backend)?.stress).toContain(line);
			});
		});
	},
);
