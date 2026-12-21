import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-kernel-semantics-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("reads inherited and accessor array elements and observes method replacement with shadowed loop names", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/kernel-loop-bindings.mjs",
		name: "kernel-loop-bindings",
		outDir,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(
		"36\n10,0,11,1,12,2\n19\n10,-9,20\n",
	);
});

it("preserves rest values, arguments isolation, and the same rest receiver on an inherited getter", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/kernel-rest-reads.mjs",
		name: "kernel-rest-reads",
		outDir,
	});
	expect(runToStdout(binary, { env: STRESS_ENV })).toBe(
		"undefined,undefined,undefined,undefined\nhead,undefined,middle,last\nhead,1,2,3\noriginal:changed\n1,2,3,4\nleft:right\nget:updated last:own 1 true updated\n",
	);
});
