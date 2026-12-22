import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { withServer } from "../../src/test-harness.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

describe("combined Express, Valibot, and Drizzle product build", () => {
	it("builds one executable that serves the combined dependency graph", async () => {
		const result = spawnSync(
			process.execPath,
			[
				path.join(repositoryRoot, "src/index.ts"),
				"build",
				"--verbose",
				"--config",
				"tests/fixtures/express-5/combined-dependency-build.build.mts",
			],
			{
				cwd: repositoryRoot,
				env: process.env,
				encoding: "utf-8",
				timeout: 300_000,
			},
		);

		expect(result.status, result.stderr || result.stdout).toBe(0);
		// Diagnostics go to stderr, so a script can read the path from stdout.
		const executable = result.stdout.trim();
		expect(executable.split("\n")).toHaveLength(1);
		expect(path.basename(executable)).toBe("express-valibot-drizzle-issue-12");
		await withServer(executable, {}, async (baseUrl) => {
			expect(await (await fetch(baseUrl)).json()).toEqual({ status: "ok" });
		});
	}, 300_000);
});
