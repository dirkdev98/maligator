import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const directory = mkdtempSync(path.join(os.tmpdir(), "mal-socket-resolver-"));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/node-socket-resolver.mjs",
		name: "socket-resolver",
		mainFile: HOST_MAIN,
		outDir: directory,
	});
});
afterAll(() => rmSync(directory, { recursive: true, force: true }));

it.each([
	[
		"connects through the current DNS export with the requested address selection",
		"client",
	],
	["reports a custom TCP lookup error to lookup and error listeners", "client-error"],
	["binds only the latest pending TCP listen result", "listen"],
	["uses the UDP socket resolver for implicit bind, send and connect", "udp"],
	["routes UDP lookup failures to the callback or error listener", "udp-error"],
	["reports a synchronous UDP bind lookup failure before bind returns", "bind-error"],
	["routes ambiguous IPv4 names to DNS and preserves IPv6 literal zones", "numeric-host"],
	["discards queued UDP sends when binding fails", "bind-retry"],
	["rejects invalid resolver options with Node type errors", "validation"],
])("%s", (_description, mode) => {
	for (const binary of [pair.compiled, pair.interpreted]) {
		expect(
			runToStdout(binary, {
				env: { ...STRESS_ENV, MAL_RESOLVER_CASE: mode },
				timeoutMs: 15_000,
			}),
		).toBe("socket resolver PASS\n");
	}
});
