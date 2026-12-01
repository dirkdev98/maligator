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

const directory = mkdtempSync(join(tmpdir(), "mal-family-"));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/node-net-family-selection.mjs",
		name: "node-net-family-selection",
		mainFile: HOST_MAIN,
		outDir: directory,
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it.each([
	["connects to the other family after the preferred address refuses", "fallback"],
	["preserves each attempt error in interleaved address order", "aggregate"],
	[
		"applies the configured attempt deadline before dispatching a late completion",
		"deadline",
	],
	["overrides the default deadline for an individual socket", "override"],
	["uses one address when automatic family selection is disabled", "single"],
	["stops attempting addresses when a failure listener destroys the socket", "cancel"],
	["reaches an IPv4-only HTTP server through a dual-family hostname", "http-success"],
	[
		"keeps the original TLS hostname when HTTPS connects to the second family",
		"https-success",
	],
	[
		"bounds the first HTTP connection attempt with the request deadline option",
		"http-deadline",
	],
	["delivers the attempted endpoint errors to the HTTP request", "http-error"],
	["delivers the attempted endpoint errors to the HTTPS request", "https-error"],
	["applies the disabled family-selection default to HTTP connections", "http-single"],
	["applies the disabled family-selection default to fetch connections", "fetch-single"],
	["fetches a response from the second address family", "fetch-success"],
	["reports the attempted endpoint errors in the fetch rejection cause", "fetch-error"],
])("%s", (_description, mode) => {
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(
			runToStdout(binary, {
				env: { ...STRESS_ENV, MAL_FAMILY_CASE: mode },
				timeoutMs: 15000,
			}),
		).toBe("family selection passed\n");
	}
});
