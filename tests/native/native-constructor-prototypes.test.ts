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

const expected = ["native-constructor-prototypes PASS"];
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-constructor-prototypes-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("native constructor prototype reuse", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/native-constructor-prototypes.js",
			name: "native-constructor-prototypes",
			outDir,
		}));
	}, 600_000);

	it("gives each instance the prototype its constructor has at the call", () => {
		assertExactLines(runToStdout(compiled), expected);
	});

	it("rereads a prototype across sweeps and writable prototypes under collection stress", () => {
		assertExactLines(runToStdout(compiled, { env: STRESS_ENV }), expected);
	});

	it("matches the interpreted semantics", () => {
		assertExactLines(runToStdout(interpreted), expected);
		assertExactLines(runToStdout(interpreted, { env: STRESS_ENV }), expected);
	});
});
