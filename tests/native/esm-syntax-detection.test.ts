import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/esm-syntax-detection/entry.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-esm-syntax-detection-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture], { stdio: ["ignore", "pipe", "ignore"] });
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "esm-syntax-detection",
		mainFile: HOST_MAIN,
		outDir,
	});
});
it.each(["compiled", "interpreted"] as const)(
	"runs module syntax in an untyped package as ES modules and keeps CommonJS in %s execution",
	(backend) => {
		expect(runToStdout(pair[backend])).toBe(expected);
	},
);
