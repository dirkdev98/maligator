import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
	assertExactLines,
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

// Node leaves out the names that a proxy on the chain inherits, so it can't be the reference.
const expected = [
	"inherited: a,b | keys,prototype,own a,own b",
	"shadowed: x,a,b | keys,prototype,own b",
	"behind hidden names: a,deep | keys,prototype,own a,own hidden,own deep,prototype",
	"array: 0,1,n | keys,prototype,own n",
	"proxy of a proxy: a,q | keys,prototype,keys,prototype,own a,own q,prototype,own q",
	"deleted: a,c | no trap",
	"deleted in a receiver: a,c | no trap",
	"revoked: TypeError | no trap",
	"ownKeys: EvalError | no trap",
	"getPrototypeOf: EvalError | no trap",
	"getOwnPropertyDescriptor: EvalError | no trap",
	"cycle: RangeError | no trap",
];

describe("for-in over a prototype chain with proxies", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-for-in-proxies-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));
	let binaries: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		binaries = buildBackendPairFromOneProgramImage({
			fixture: "tests/local/for-in-proxy-chains.js",
			name: "for-in-proxy-chains",
			outDir,
		});
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"collects names first and asks for each when its turn comes, %s",
		(backend) => {
			assertExactLines(runToStdout(binaries[backend]), expected);
			assertExactLines(runToStdout(binaries[backend], { env: STRESS_ENV }), expected);
		},
	);
});
