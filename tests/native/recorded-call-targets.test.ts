import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STRESS_ENV } from "../../src/test-harness.ts";

const fixture = resolve("tests/local/recorded-call-targets.js");
const cliEntry = resolve("src/index.ts");
// Collecting at every safepoint is too slow under the sanitizers; verifying each
// collection still catches a missed root.
const gcEnvironment =
	process.env.MAL_ASAN === "1" || process.env.MAL_UBSAN === "1"
		? { MAL_GC_VERIFY: "1" }
		: STRESS_ENV;

describe("recorded call targets", () => {
	let directory: string;
	let binary: string;
	let recording: string;

	function cli(args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) {
		const result = spawnSync(process.execPath, [cliEntry, ...args], {
			cwd: directory,
			env: { ...process.env, ...env },
			encoding: "utf8",
			timeout: 600_000,
		});
		expect(result.error, result.stderr).toBeUndefined();
		expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
		return result.stdout;
	}

	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "mal-recorded-targets-"));
		writeFileSync(join(directory, "package.json"), '{ "private": true }\n');
		copyFileSync(fixture, join(directory, "main.js"));
		recording = cli(["run", "main.js", "--feedback", "app.feedback.json"], gcEnvironment);
		const artifact = join(directory, "recorded");
		cli([
			"build",
			"main.js",
			"--production",
			"--feedback",
			"app.feedback.json",
			"--artifact",
			artifact,
		]);
		binary = join(artifact, "bin", readdirSync(join(artifact, "bin"))[0]!);
	}, 900_000);

	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	it("records the call targets while running as Node does under GC stress", () => {
		expect(recording).toBe(
			execFileSync(process.execPath, [fixture], { encoding: "utf8" }),
		);
	});

	it("calls recorded, reassigned and unseen callees as Node does under GC stress", () => {
		const expected = execFileSync(process.execPath, [fixture, "check"], {
			encoding: "utf8",
		});
		for (const env of [{}, gcEnvironment]) {
			const result = spawnSync(binary, ["check"], {
				encoding: "utf8",
				env: { ...process.env, MAL_HOST_GC: "1", ...env },
				timeout: 120_000,
			});
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toBe(expected);
		}
	});
});
