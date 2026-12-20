import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-numeric-branch-ranges-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("numeric branch range semantics", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/numeric-branch-ranges.js",
			name: "numeric-branch-ranges",
			outDir,
			config: resolveBuildConfig({
				engine: { eval: false, primordials: "mutable", realms: true },
			}),
		}));
	}, 600_000);

	it("preserves edge polarity and conservative numeric cases in both backends", () => {
		for (const binary of [compiled, interpreted]) {
			assertExactLines(runToStdout(binary), ["numeric-branch-ranges PASS"]);
		}
	});
});
