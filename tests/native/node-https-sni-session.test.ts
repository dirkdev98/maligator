import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

it("resumes a new HTTPS connection when SNICallback selects the same secure context", () => {
	const directory = mkdtempSync(join(tmpdir(), "mal-https-sni-session-"));
	try {
		const binary = buildNativeBinary({
			fixture: "tests/local/node-https-sni-session.cjs",
			name: "https-sni-session",
			outDir: directory,
			mainFile: HOST_MAIN,
		});
		expect(runToStdout(binary, { timeoutMs: 10000 }).trim()).toBe("PASS");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
