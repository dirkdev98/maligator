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

const outDir = mkdtempSync(join(tmpdir(), "mal-http-hostname-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/node-http-hostname.cjs",
		name: "http-hostname",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const cases = [
	["system", "serves requests after system DNS resolution in the listen context"],
	["systemError", "reports a system DNS failure asynchronously"],
	["lookup", "binds the first non-link-local address returned by the current dns.lookup"],
	["alreadyListening", "rejects a second listen once the handle is open"],
	["supersede", "uses the latest resolver when a second listen supersedes a lookup"],
	["invalidPort", "invalidates a pending lookup when another listen rejects its port"],
	["cancel", "discards a resolver error after close"],
	["error", "emits the original error during the resolver callback"],
	["thrownError", "propagates an exception thrown by the resolver"],
];

for (const backend of ["compiled", "interpreted"] as const) {
	it.each(cases)(`%s: %s in ${backend} code`, (selection) => {
		for (const stress of [{}, STRESS_ENV]) {
			expect(
				runToStdout(binaries[backend], {
					env: { ...stress, MAL_HTTP_HOSTNAME_CASE: selection },
				}),
			).toContain("HTTP HOSTNAME PASS");
		}
	});
}
