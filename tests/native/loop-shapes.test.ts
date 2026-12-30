import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/loop-shapes.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-loop-shapes-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["conservative", "precise"] as const)(
	"a loop over objects of several shapes, with %s roots,",
	(nativeStackRoots) => {
		let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
		beforeAll(() => {
			pair = buildBackendPairFromOneProgramImage({
				fixture,
				outDir,
				name: `loop-shapes-${nativeStackRoots}`,
				nativeStackRoots,
				config: resolveBuildConfig({}),
			});
		}, 120_000);

		test.each([
			["two", "finds the same names in another order"],
			["sharedPrefix", "finds names in the same place of another shape"],
			["four", "finds as many shapes as a site keeps"],
			["moreThanASiteKeeps", "reads what no site remembers"],
			["grown", "reads fields that have left the object"],
			["exotic", "reads the fields of arrays, functions and other built-in objects"],
			["getter", "calls a getter and a setter among fields"],
			["inherits", "reads a name that some objects inherit"],
			["prototypes", "stores to an object that others inherit from"],
			["frozen", "refuses to store to a frozen object"],
			["frozenAlike", "refuses it where the others have the name in the same place"],
			["lacks", "finds nothing in an object without the name"],
			["table", "reads an object with too many names for a shape"],
			["null", "throws for null"],
			["number", "reads nothing from a number"],
		] as const)("%s: %s", (layout, _) => {
			const env = { LOOP_SHAPES: layout };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary, { env })).toBe(expected);
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
			}
		});
	},
);
