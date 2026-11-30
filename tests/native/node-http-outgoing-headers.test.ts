import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-http-outgoing-headers-"));
const fixture = "tests/local/node-http-outgoing-headers.cjs";
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "http-outgoing-headers",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("matches Node's response header getters, validation, and wire bytes", () => {
	const node = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		timeout: 15_000,
	});
	for (const backend of ["compiled", "interpreted"] as const) {
		expect(runToStdout(binaries[backend]), backend).toBe(node);
	}
});

it.each(["compiled", "interpreted"] as const)(
	"retains outgoing header values and guards reentrant serialization under GC stress in %s code",
	(backend) => {
		expect(runToStdout(binaries[backend], { env: STRESS_ENV })).toContain(
			"OUTGOING HEADERS PASS",
		);
	},
);
