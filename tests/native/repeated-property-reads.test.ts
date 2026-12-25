import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/repeated-property-reads.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-repeated-property-reads-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("repeated reads of one name", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			name: "repeated-property-reads",
			compiled: true,
			outDir,
			environment: { ...process.env, MAL_PERF_STATS: "1" },
		});
	}, 600_000);

	it.each([
		["getters", "of an inherited getter that another site read first"],
		["missing", "that the chains of primitives and arrays lack"],
	])("%s: look up the chain once, %s", (loop) => {
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, [...invocation.args, loop], {
			env: { ...process.env, MAL_PERF_STATS: "1" },
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(120_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe(nodeReferenceOutput([fixture, loop]));
		const rounds = Number(result.stdout.split(" ")[1]);
		const lookups = Number(/\bload_fallbacks=(\d+)/.exec(result.stderr)?.[1]);
		expect(lookups).toBeLessThan(rounds / 10);
	});
});
