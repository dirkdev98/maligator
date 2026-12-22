import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { RUNTIME_PACK_OVERRIDE } from "../../src/application-build.ts";
import { withServer } from "../../src/test-harness.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const buildTimeoutMs = 1_200_000;

describe("Express and Valibot product build", () => {
	it(
		"builds an eval-enabled executable that serves the dependency graph",
		async () => {
			const result = spawnSync(
				process.execPath,
				[
					path.join(repositoryRoot, "src/index.ts"),
					"build",
					"--config",
					"tests/fixtures/express-5/valibot-build.build.mts",
				],
				{
					cwd: repositoryRoot,
					// The pack the suite names has no runtime compiler.
					env: { ...process.env, [RUNTIME_PACK_OVERRIDE]: undefined },
					encoding: "utf-8",
					maxBuffer: 64 * 1024 * 1024,
					timeout: buildTimeoutMs,
				},
			);

			expect(result.error, result.stderr || result.stdout).toBeUndefined();
			expect(result.status, result.stderr || result.stdout).toBe(0);
			const executable = result.stdout.trim();
			expect(path.basename(executable)).toBe("express-valibot-issue-4");
			await withServer(executable, {}, async (baseUrl) => {
				expect(await (await fetch(`${baseUrl}/ping`)).json()).toEqual({ status: "ok" });
			});
		},
		buildTimeoutMs + 5000,
	);
});
