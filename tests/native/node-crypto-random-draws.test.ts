import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

const FIXTURE = "tests/local/node-crypto-random-draws.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-crypto-random-draws-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-crypto-random-draws",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const nodeOutput = execFileSync(process.execPath, [FIXTURE], { encoding: "utf8" });
const linesStartingWith = (output: string, prefix: string) =>
	output.split("\n").filter((line) => line.startsWith(prefix));

describe.each(["compiled", "interpreted"] as const)(
	"node:crypto large random draws in %s code",
	(backend) => {
		let output: string;
		beforeAll(() => {
			output = runToStdout(binaries[backend], { timeoutMs: 60000 });
		});

		it("fills megabyte draws uniformly without repeating a block across draws", () => {
			expect(linesStartingWith(output, "randomFillSync uniform")).toEqual(
				linesStartingWith(nodeOutput, "randomFillSync uniform"),
			);
			expect(linesStartingWith(output, "randomFillSync distinct")).toEqual(
				linesStartingWith(nodeOutput, "randomFillSync distinct"),
			);
			expect(linesStartingWith(output, "randomBytes sync")).toEqual(
				linesStartingWith(nodeOutput, "randomBytes sync"),
			);
		});

		it("writes exactly the requested window, short tails included", () => {
			expect(linesStartingWith(output, "randomFillSync window")).toEqual(
				linesStartingWith(nodeOutput, "randomFillSync window"),
			);
		});

		it("fills 64 KiB getRandomValues views through every crypto object", () => {
			expect(linesStartingWith(output, "getRandomValues")).toEqual(
				linesStartingWith(nodeOutput, "getRandomValues"),
			);
		});

		it("gives concurrent pool jobs distinct streams", () => {
			expect(linesStartingWith(output, "randomFill jobs")).toEqual(
				linesStartingWith(nodeOutput, "randomFill jobs"),
			);
			expect(linesStartingWith(output, "randomBytes jobs")).toEqual(
				linesStartingWith(nodeOutput, "randomBytes jobs"),
			);
		});
	},
);
