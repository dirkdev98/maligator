import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const expected = ["record-result-entries PASS"];

describe("record result entries", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-record-results-"));
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/record-result-entries.mjs",
			name: "record-result-entries",
			mainFile: HOST_MAIN,
			// With realms, a record takes its prototype from the callee's realm.
			config: resolveBuildConfig({ engine: { realms: true } }),
			outDir,
		}));
	});

	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	for (const [backend, binary] of [
		["compiled", () => compiled],
		["interpreted", () => interpreted],
	] as const)
		it(`${backend} keeps record identity, exceptions and heap fields under GC stress`, () => {
			assertExactLines(
				runToStdout(binary(), { env: { MAL_HOST_GC: "1", ...STRESS_ENV } }),
				expected,
			);
		});
});
