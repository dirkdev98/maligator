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

const expected = ["native-inherited-setters PASS"];
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-inherited-setters-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("native inherited setter stores", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/native-inherited-setters.js",
			name: "native-inherited-setters",
			outDir,
		}));
	}, 600_000);

	it("calls an inherited setter from a repeated store site", () => {
		assertExactLines(runToStdout(compiled), expected);
	});

	it("drops the cached setter when the chain or receiver changes under collection stress", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
	});

	it("matches the interpreted semantics", () => {
		assertExactLines(runToStdout(interpreted), expected);
	});
});
