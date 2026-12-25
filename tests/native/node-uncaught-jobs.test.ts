import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-uncaught-jobs.cjs";
const outDir = mkdtempSync(path.join(tmpdir(), "mal-node-uncaught-jobs-"));
let binaries: { compiled: string; interpreted: string };

beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		name: "node-uncaught-jobs",
		outDir,
		evalEnabled: false,
		realmsEnabled: false,
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each(["compiled", "interpreted"] as const)("%s queued callbacks", (backend) => {
	describe.each([
		{ name: "normal", env: {} },
		{ name: "GC stress", env: STRESS_ENV },
	])("$name", ({ env }) => {
		function run(mode: string) {
			const { executable, args } = resolveHarnessExecutionInvocation(binaries[backend]);
			const result = spawnSync(executable, [...args, mode], {
				encoding: "utf8",
				env: { ...process.env, ...env },
				timeout: 30_000,
			});
			if (result.error) throw result.error;
			return result;
		}

		it("exits with the throwing listener's stack before later jobs run", () => {
			const result = run("fatal");
			expect(result.status, result.stderr).toBe(1);
			expect(result.stdout).toBe("data first\n");
			expect(result.stderr).toMatch(
				/Uncaught Error: listener failure sentinel\n\s+at onData\b/,
			);
			expect(result.stderr).not.toContain("pending rejection");
		});

		it("delivers the remaining buffered data after the exception is handled", () => {
			const result = run("stream");
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout.trimEnd().split("\n")).toEqual([
				"data first",
				"uncaughtException listener failure sentinel",
				"data second",
				"end",
				"close",
			]);
			expect(result.stderr).toBe("");
		});

		it.each([
			"nextTick",
			"microtask",
			"abort",
			"listener",
			"listener object",
			"async listener",
			"onabort",
		])("continues after a handled %s callback throw", (mode) => {
			const result = run(mode);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe(`uncaughtException ${mode}\ncontinued\n`);
			expect(result.stderr).toBe("");
		});

		it("calls the other listeners before a listener's throw ends the program", () => {
			const result = run("listener-fatal");
			expect(result.status, result.stderr).toBe(1);
			expect(result.stdout).toBe("next listener\ndispatched true\n");
			expect(result.stderr).toContain("Uncaught Error: listener-fatal");
		});

		it("reports a fatal script throw before running its queued callback", () => {
			const result = run("top-level");
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain("Uncaught Error: script failure");
			expect(result.stderr).not.toContain("Uncaught Error: top-level");
		});
	});
});
