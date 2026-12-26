import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const FIXTURE = "tests/local/node-crypto-bulk.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-crypto-bulk-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-crypto-bulk",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const nodeOutput = nodeReferenceOutput([FIXTURE]);
const linesStartingWith = (output: string, prefix: string) =>
	output.split("\n").filter((line) => line.startsWith(prefix));

describe.each(["compiled", "interpreted"] as const)(
	"node:crypto over multi-kilobyte input in %s code",
	(backend) => {
		let output: string;
		beforeAll(() => {
			output = runToStdout(binaries[backend], { env: STRESS_ENV });
		});

		it("hashes, copies and MACs uneven updates as Node does", () => {
			const expected = linesStartingWith(nodeOutput, "digest ");
			expect(expected.length).toBeGreaterThan(0);
			expect(linesStartingWith(output, "digest ")).toEqual(expected);
		});

		it("encrypts and decrypts uneven updates as Node does", () => {
			const expected = linesStartingWith(nodeOutput, "cipher ");
			expect(expected.length).toBeGreaterThan(0);
			expect(linesStartingWith(output, "cipher ")).toEqual(expected);
		});

		it("carries the AES-CTR counter past 2^128 as Node does", () => {
			const expected = linesStartingWith(nodeOutput, "ctr wrap ");
			expect(expected.length).toBeGreaterThan(0);
			expect(linesStartingWith(output, "ctr wrap ")).toEqual(expected);
		});
	},
);
