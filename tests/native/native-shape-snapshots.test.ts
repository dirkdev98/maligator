import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const expected = ["native-shape-snapshots PASS"];
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-shape-snapshots-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("record fields in loops", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/native-shape-snapshots.js",
			name: "native-shape-snapshots",
			outDir,
		}));
	}, 600_000);

	it("reads and writes record fields in loops over changing shapes", () => {
		assertExactLines(runToStdout(compiled), expected);
	});

	it("observes shape changes made inside a loop under collection stress", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
	});

	it("matches the interpreted semantics", () => {
		assertExactLines(runToStdout(interpreted), expected);
	});
});
