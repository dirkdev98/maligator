import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/string-char-code-at-direct.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-string-char-code-at-direct-"));

describe("String.prototype.charCodeAt", () => {
	let compiled: string;
	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture,
			name: "string-char-code-at-direct",
			compiled: true,
			outDir,
		});
	}, 600_000);

	it("preserves positions, coercion, receiver overrides, and prototype mutation", () => {
		assertExactLines(runToStdout(compiled), ["string-char-code-at-direct PASS"]);
	});

	it("remains correct under GC stress", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), [
			"string-char-code-at-direct PASS",
		]);
	});
});
