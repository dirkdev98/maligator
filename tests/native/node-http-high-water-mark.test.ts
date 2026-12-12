import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-http-high-water-mark.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-high-water-mark-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let transfer: ReturnType<typeof buildBackendPairFromOneProgramImage>;
let expected: string;
beforeAll(() => {
	expected = execFileSync(process.execPath, [fixture], {
		encoding: "utf8",
		timeout: 30000,
	});
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-http-high-water-mark",
		mainFile: HOST_MAIN,
		outDir,
	});
	transfer = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/node-http-pending-write-transfer.mjs",
		name: "node-http-pending-write-transfer",
		mainFile: HOST_MAIN,
		outDir,
	});
});
it.each(["compiled", "interpreted"] as const)(
	"applies the highWaterMark option to server and client messages as Node does with %s execution",
	(backend) => {
		expect(runToStdout(pair[backend], { timeoutMs: 30000 })).toBe(expected);
	},
);

it.each(["compiled", "interpreted"] as const)(
	"delivers the complete pending write after its backing store is transferred with %s execution",
	(backend) => {
		expect(runToStdout(transfer[backend], { timeoutMs: 30000 })).toBe(
			[
				"large response accepted false needs drain true",
				"large response pending true false",
				"transferred pending backing 0",
				"large response matched true drain, prefix callback, body callback, end callback",
				"",
			].join("\n"),
		);
	},
);
