import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-http-client-exchange-order.cjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-client-exchange-order-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it("reports a client exchange's events in Node's order, with the messages linked", () => {
	const expected = nodeReferenceOutput([fixture]);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-client-exchange-order",
		mainFile: HOST_MAIN,
		outDir,
	});
	expect(runToStdout(pair.compiled)).toBe(expected);
	expect(runToStdout(pair.interpreted)).toBe(expected);
});
