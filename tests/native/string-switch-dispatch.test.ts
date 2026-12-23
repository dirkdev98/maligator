import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

describe("literal string switch dispatch", () => {
	it("preserves UTF-16 strict selection, fallthrough and loop edges under GC stress", () => {
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/string-switch-dispatch.js",
			name: "string-switch-dispatch",
			outDir: mkdtempSync(join(tmpdir(), "mal-string-switch-")),
			evalEnabled: true,
		});
		for (const binary of [compiled, interpreted])
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(
				"string-switch-dispatch PASS\n",
			);
	}, 600_000);

	it("dispatches a typeof selector with operand type tests and evaluates it once", () => {
		const fixture = "tests/local/typeof-switch.js";
		const outDir = mkdtempSync(join(tmpdir(), "mal-typeof-switch-"));
		try {
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: "typeof-switch",
				outDir,
				evalEnabled: false,
				production: true,
			});
			const expected = nodeReferenceOutput([fixture]);
			for (const binary of [compiled, interpreted])
				expect(runToStdout(binary)).toBe(expected);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	});
});
