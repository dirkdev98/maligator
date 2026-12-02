import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";

it.each([
	["exposes the HTTPS client certificate verdict and issuer chain", "node-https-mutual"],
	[
		"upgrades both ends of a connected stream after a plaintext exchange",
		"node-tls-upgrade",
	],
	[
		"rejects malformed or mismatched TLS client credentials with Node's error code",
		"node-tls-credential-errors",
	],
])("%s", (_behavior, name) => {
	const fixture = `tests/local/${name}.mjs`;
	const outDir = mkdtempSync(join(tmpdir(), "mal-https-mutual-"));
	try {
		const expected = execFileSync(process.execPath, [fixture], {
			encoding: "utf8",
			timeout: 20000,
		});
		const binary = buildNativeBinary({
			fixture,
			outDir,
			mainFile: HOST_MAIN,
			name,
		});
		expect(runToStdout(binary)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});
