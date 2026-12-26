import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import type { BackendPairResult } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/callee-receivers.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-callee-receivers-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: BackendPairResult;
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "callee-receivers",
		outDir,
	});
});

it.each(["compiled", "interpreted"] as const)(
	"gives optional calls and template tags the receiver Node does when %s",
	(backend) => {
		expect(runToStdout(pair[backend])).toBe(expected);
	},
);
