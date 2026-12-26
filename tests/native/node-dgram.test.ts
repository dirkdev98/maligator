import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-dgram-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const fixture = "tests/local/node-dgram.mjs";

it.runIf(process.platform === "linux")(
	"uses a multibyte IPv6 multicast interface name with an underscore",
	() => {
		const binary = buildNativeBinary({
			fixture: "tests/local/node-dgram-interface-name.mjs",
			mainFile: "tests/native/fixtures/dgram-interface-name.c",
			name: "node-dgram-interface-name",
			outDir,
		});
		expect(runToStdout(binary, { timeoutMs: 5000 })).toBe(
			"IPv6 membership interface PASS\n",
		);
	},
);

it("joins a multicast group while the first send is binding the socket", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/node-dgram-pending-membership.mjs",
		name: "node-dgram-pending-membership",
		outDir,
	});
	expect(runToStdout(binary, { timeoutMs: 5000 })).toBe("Pending bind membership PASS\n");
});

describe("node:dgram sockets", () => {
	let expected: string;
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		expected = nodeReferenceOutput(["--no-deprecation", fixture]);
		compiled = buildNativeBinary({
			fixture,
			name: "node-dgram-compiled",
			mainFile: HOST_MAIN,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "node-dgram-interpreted",
			mainFile: HOST_MAIN,
			outDir,
			compiled: false,
		});
	});

	it("matches Node compiled", () => {
		expect(runToStdout(compiled, { timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node interpreted", () => {
		expect(runToStdout(interpreted, { timeoutMs: 30000 })).toBe(expected);
	});

	it("matches Node under MAL_GC_STRESS + MAL_GC_VERIFY", () => {
		expect(runToStdout(compiled, { env: STRESS_ENV, timeoutMs: 60000 })).toBe(expected);
	});
});
