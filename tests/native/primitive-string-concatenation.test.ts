import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

describe("String concatenation with proven primitive operands", () => {
	const fixture = "tests/local/primitive-string-concatenation.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-primitive-string-concat-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each(["mutable", "locked"] as const)(
		"converts primitive operands with %s primordials across suspension and collection",
		(primordials) => {
			const expected = nodeReference(fixture, () => nodeReferenceOutput([fixture]));
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `primitive-string-concat-${primordials}`,
				config: resolveBuildConfig({ engine: { primordials } }),
				mainFile: HOST_MAIN,
				outDir,
				nativeStackRoots: "precise",
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const env of [{}, STRESS_ENV])
					expect(runToStdout(binary, { env })).toBe(expected);
		},
	);
});
