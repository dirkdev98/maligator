import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/transition-store-paths.cjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-transition-store-paths-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("stores that add a property through a warmed site", () => {
	let expected: string;
	let binaries: { compiled: string; interpreted: string };

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "transition-store-paths",
			outDir,
		});
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"matches Node for fresh, growing, closed, prototype, watched and old receivers (%s)",
		(backend) => {
			expect(runToStdout(binaries[backend])).toBe(expected);
			expect(runToStdout(binaries[backend], { env: STRESS_ENV })).toBe(expected);
		},
	);
});
