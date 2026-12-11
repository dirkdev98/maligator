import { execFileSync } from "node:child_process";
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
const FIXTURE = "tests/local/node-crypto-streams.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-node-crypto-streams-"));
let binaries: { compiled: string; interpreted: string };
beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "node-crypto-streams",
		mainFile: HOST_MAIN,
		outDir,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const run = (backend: "compiled" | "interpreted", scenario: string) =>
	runToStdout(binaries[backend], {
		env: { NODE_CRYPTO_STREAMS_CASE: scenario, ...STRESS_ENV },
	});
const nodeOutput = (scenario: string) =>
	execFileSync(process.execPath, [FIXTURE], {
		encoding: "utf8",
		env: { ...process.env, NODE_CRYPTO_STREAMS_CASE: scenario },
	});

describe.each(["compiled", "interpreted"] as const)(
	"node:crypto streams in %s code",
	(backend) => {
		it.each([
			["files", "encrypts, decrypts and hashes files through pipe and pipeline"],
			["manual", "takes write, end, read, data events and encodings"],
			["sign", "signs and verifies piped input"],
			["lazy", "builds the stream state on first property access"],
			["writable", "answers instanceof Writable and refuses pipe from a Writable"],
		])("%s: %s like Node", (scenario) => {
			expect(run(backend, scenario)).toBe(nodeOutput(scenario));
		});
	},
);
