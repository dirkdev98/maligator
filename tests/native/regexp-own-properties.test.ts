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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/regexp-own-properties.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-regexp-own-properties-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;

beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "regexp-own-properties",
		mainFile: HOST_MAIN,
		nativeStackRoots: "precise",
		outDir,
		evalEnabled: false,
		realmsEnabled: false,
		intlEnabled: false,
		temporalEnabled: false,
	});
});

it.each(["compiled", "interpreted"] as const)(
	"treats a pattern as an ordinary object with %s execution",
	(backend) => {
		for (const env of [{}, STRESS_ENV])
			expect(runToStdout(pair[backend], { env, timeoutMs: 60_000 })).toBe(expected);
	},
);
