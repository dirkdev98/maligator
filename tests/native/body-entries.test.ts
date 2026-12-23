import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/body-entries.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-body-entries-"));

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("calls and constructions of known targets", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			nativeStackRoots: "precise",
			fixture,
			name: "body-entries",
			config: resolveBuildConfig({}),
			outDir,
			mainFile: HOST_MAIN,
		}));
	}, 600_000);

	it("match Node, also under GC stress", () => {
		for (const binary of [compiled, interpreted]) {
			expect(runToStdout(binary, { env: { MAL_HOST_GC: "1" } })).toBe(expected);
			expect(
				runToStdout(binary, {
					env: { MAL_HOST_GC: "1", ...STRESS_ENV },
					timeoutMs: 60_000,
				}),
			).toBe(expected);
		}
	});
});
