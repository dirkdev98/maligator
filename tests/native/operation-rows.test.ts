import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const directory = mkdtempSync(join(tmpdir(), "mal-operation-rows-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/operation-rows.js",
		name: "operation-rows",
		outDir: directory,
		mainFile: HOST_MAIN,
	});
});

describe.each(["compiled", "interpreted"] as const)(
	"operation scopes with the %s engine",
	(backend) => {
		test.each([
			["getter", "collects inside a getter before returning a number", "17 true live\n"],
			[
				"setter",
				"hands the stored value to a setter on the prototype",
				"true updated false\n",
			],
			["conversion", "enters valueOf before implementing a numeric update", "11 4 1\n"],
			[
				"proxy",
				"runs a proxy's traps when copying its properties",
				"7 false keys,descriptor,get\n",
			],
			[
				"throwingSpread",
				"leaves a fresh spread's throwing getter observable",
				"true broken getter\n",
			],
			[
				"throwingAssignment",
				"keeps the assignment error pending until its handler",
				"true 5\n",
			],
			[
				"suspension",
				"reenters through a thenable and resumes from an awaited value",
				"then\nsuspended\n9\n",
			],
			["revocation", "reports a revoked proxy during the array test", "true\n"],
			[
				"retention",
				"allows collection of a proxy after Array.isArray reads it",
				"true true\n",
			],
		])("%s %s", (fixture, _, expected) => {
			expect(
				runToStdout(pair[backend], {
					env: {
						MAL_OPERATION_ROW_CASE: fixture,
						MAL_HOST_GC: "1",
						MAL_GC_VERIFY: "1",
						MAL_GC_STRESS: "64",
					},
					timeoutMs: 30_000,
				}),
			).toBe(expected);
		});
	},
);
