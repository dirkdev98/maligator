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

const fixture = "tests/local/native-callback-transport.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-native-callback-transport-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("builtin callbacks", () => {
	let compiled: string;
	let interpreted: string;
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "native-callback-transport",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
			mainFile: HOST_MAIN,
		});
		({ compiled, interpreted } = pair);
	}, 600_000);

	it("preserves coercion, captures, snapshots, nesting, and throws", () => {
		for (const binary of [compiled, interpreted]) {
			for (const stress of [{}, STRESS_ENV]) {
				expect(
					runToStdout(binary, {
						env: { MAL_HOST_GC: "1", ...stress },
						timeoutMs: 60_000,
					}),
				).toBe(expected);
			}
		}
	});
});
