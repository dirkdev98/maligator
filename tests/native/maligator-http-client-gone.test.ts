import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/maligator-http-client-gone.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-maligator-http-client-gone-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "maligator-http-client-gone",
		mainFile: HOST_MAIN,
		outDir,
	});
});

// maligator:http has no Node counterpart; Bun and Deno abort `request.signal` when
// the client closes or ends its side, and Node's server aborts such a request too.
const expected = [
	"signal held while the client closes: AbortError clone=true",
	"signal first read after the client closed: aborted=true AbortError",
	"signal after the response went out: aborted=false",
	"signal during an unfinished upload: AbortError body failed TypeError",
	"refused upload: HTTP/1.1 403 Forbidden",
	"/text upload: HTTP/1.1 100 Continue | HTTP/1.1 200 OK echoed=true",
	"/echo upload: HTTP/1.1 100 Continue | HTTP/1.1 200 OK echoed=true",
	"",
].join("\n");

it.each(["compiled", "interpreted"] as const)(
	"aborts request.signal when the client goes away and invites a body on its first read with %s execution",
	(backend) => {
		expect(runToStdout(pair[backend], { timeoutMs: 30000 })).toBe(expected);
	},
);
