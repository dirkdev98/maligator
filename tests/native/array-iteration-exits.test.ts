import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-array-iteration-exits-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/** Builds a fixture and checks both backends against Node. */
function describeExits(
	fixture: string,
	title: string,
	primordials: "locked" | "mutable",
): void {
	describe(title, () => {
		let compiled: string;
		let interpreted: string;
		let expected: string;
		beforeAll(() => {
			({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: path.basename(fixture).replace(/\.[cm]?js$/, ""),
				outDir,
				config: resolveBuildConfig(
					primordials === "mutable" ? { engine: { primordials: "mutable" } } : {},
				),
			}));
			expected = nodeReferenceOutput([fixture]);
		}, 600_000);

		it("matches Node when compiled", () => {
			expect(runToStdout(compiled, { timeoutMs: 60_000 })).toBe(expected);
		});

		it("matches Node under compiled GC stress", () => {
			expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(
				expected,
			);
		});

		it("matches Node when interpreted", () => {
			expect(runToStdout(interpreted, { timeoutMs: 60_000 })).toBe(expected);
		});

		it("matches Node under interpreted GC stress", () => {
			expect(runToStdout(interpreted, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(
				expected,
			);
		});
	});
}

describeExits(
	"tests/local/array-iteration-exits.cjs",
	"for-of exits over Arrays",
	"locked",
);
// Locked primordials reject replacing the iterator's `return`.
describeExits(
	"tests/local/array-iteration-exits-protocol.mjs",
	"for-of exits while the Array iterator's return changes",
	"mutable",
);
