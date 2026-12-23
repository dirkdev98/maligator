import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/exact-collection-capture.js";
const pass = "exact-collection-capture PASS";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-exact-collection-capture-"));

// Only the mutable build can replace the prototype methods afterwards.
describe("collection method loads on exact receivers", () => {
	const binaries: Array<string> = [];

	beforeAll(() => {
		const mutable = buildBackendPairFromOneProgramImage({
			fixture,
			name: "exact-collection-capture-mutable",
			outDir,
		});
		const lockedPair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "exact-collection-capture-locked",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		binaries.push(
			mutable.compiled,
			mutable.interpreted,
			lockedPair.compiled,
			lockedPair.interpreted,
		);
	}, 600_000);

	it("honours own shadows, reparenting and prototype method replacement", () => {
		for (const binary of binaries) assertExactLines(runToStdout(binary), [pass]);
	});

	it("keeps receivers live under GC stress", () => {
		for (const binary of binaries)
			assertExactLines(runToStdout(binary, { env: STRESS_ENV }), [pass]);
	});
});
