import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	assertPassLine,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-entry-pair-parameters-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("for-of pair destructuring over parameter iterables", () => {
	let compiled: string;
	let interpreted: string;
	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/entry-pair-parameters.js",
			name: "entry-pair-parameters",
			outDir,
		}));
	}, 600_000);

	it("preserves compiled semantics", () => {
		assertPassLine(
			runToStdout(compiled, { env: { MAL_HOST_GC: "1" } }),
			"entry-pair-parameters",
		);
	});

	it("preserves semantics under compiled GC stress", () => {
		assertPassLine(runToStdout(compiled, { env: STRESS_ENV }), "entry-pair-parameters");
	});

	it("preserves interpreted semantics", () => {
		assertPassLine(runToStdout(interpreted), "entry-pair-parameters");
		assertPassLine(
			runToStdout(interpreted, { env: STRESS_ENV }),
			"entry-pair-parameters",
		);
	});
});
