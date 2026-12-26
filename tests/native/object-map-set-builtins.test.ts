import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	assertResultPass,
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/object-map-set-builtins.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-object-map-set-builtins-"));

function commonCursors(output: string): string {
	const row = output.split("\n").find((line) => line.startsWith("CURSORS "));
	if (row === undefined) throw new Error("Missing common cursor results");
	return row;
}

describe("Object Map and Set builtins", () => {
	let expected: string;
	let lockedCompiled: string;
	let lockedInterpreted: string;
	let mutableCompiled: string;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture], { timeout: 10_000 });
		const locked = buildBackendPairFromOneProgramImage({
			fixture,
			name: "object-map-set-builtins-locked",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
		lockedCompiled = locked.compiled;
		lockedInterpreted = locked.interpreted;
		mutableCompiled = buildNativeBinary({
			fixture,
			name: "object-map-set-builtins-mutable",
			outDir,
			compiled: true,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		});
	}, 600_000);

	it("preserves locked compiled and interpreted semantics", () => {
		for (const binary of [lockedCompiled, lockedInterpreted]) {
			const output = runToStdout(binary, { env: { MAL_HOST_GC: "1" } });
			assertResultPass(output);
			expect(output).toContain("MODE locked");
			expect(commonCursors(output)).toBe(commonCursors(expected));
		}
	});

	it("matches Node with mutable primordials under GC stress", () => {
		const output = runToStdout(mutableCompiled, {
			env: { ...STRESS_ENV, MAL_HOST_GC: "1" },
			timeoutMs: 60_000,
		});
		assertResultPass(output);
		expect(output).toBe(expected);
	});

	it("keeps reflection grouping and collection values live under GC stress", () => {
		for (const binary of [lockedCompiled, lockedInterpreted]) {
			const output = runToStdout(binary, {
				env: { ...STRESS_ENV, MAL_HOST_GC: "1" },
				timeoutMs: 60_000,
			});
			assertResultPass(output);
			expect(commonCursors(output)).toBe(commonCursors(expected));
		}
	});
});
