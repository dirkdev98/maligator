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

const fixture = "tests/local/typed-array-length-bound.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-typed-length-bound-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("TypedArray loops bounded by their length", () => {
	it.each(["mutable", "locked"] as const)(
		"match Node, also after the length getter is replaced, under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `typed-length-bound-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			const node = nodeReference(fixture, () => nodeReferenceOutput([fixture]));
			// Locked primordials reject redefining the intrinsic getter.
			const expected =
				primordials === "locked"
					? node.replace('["replaced",1]', '["replaced","TypeError"]')
					: node;
			expect(runToStdout(pair.compiled, { timeoutMs: 60000 })).toBe(expected);
			for (const binary of [pair.compiled, pair.interpreted])
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
		},
		600000,
	);
});
