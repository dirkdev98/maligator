import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe.each([
	["constructions whose class, prototype or result changes", "constructed-instances"],
	["stores in the bindings of a module", "module-counters"],
	["calls of values with every kind of callee", "dispatched-calls"],
	["calls of built-in functions with every kind of argument", "dispatched-builtins"],
])("%s", (_, name) => {
	const fixture = `tests/local/${name}.mjs`;
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput(["--expose-gc", fixture]);
	});
	it.each(["conservative", "precise"] as const)(
		"do what they do in Node with %s stack roots",
		(nativeStackRoots) => {
			const outDir = mkdtempSync(join(tmpdir(), `mal-${name}-`));
			try {
				const pair = buildBackendPairFromOneProgramImage({
					fixture,
					name: `${name}-${nativeStackRoots}`,
					mainFile: HOST_MAIN,
					nativeStackRoots,
					outDir,
				});
				for (const backend of ["compiled", "interpreted"] as const)
					for (const stress of [{}, STRESS_ENV])
						expect(
							runToStdout(pair[backend], { env: { MAL_HOST_GC: "1", ...stress } }),
							`${backend} ${JSON.stringify(stress)}`,
						).toBe(expected);
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
	);
});
