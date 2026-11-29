import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STRESS_ENV } from "../../src/test-harness.ts";

const fixture = resolve("tests/local/inlined-control-flow.js");
const cliEntry = resolve("src/index.ts");
// Collecting at every safepoint is too slow under the sanitizers; verifying each
// collection still catches a missed root.
const gcEnvironment =
	process.env.MAL_ASAN === "1" || process.env.MAL_UBSAN === "1"
		? { MAL_GC_VERIFY: "1" }
		: STRESS_ENV;

// Loops are copied only into calls a recording saw run, so the fixture is built from one.
describe("callees copied into their callers with their loops", () => {
	const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	let directory: string;
	const binaries = new Map<"compiled" | "interpreted", string>();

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
		directory = mkdtempSync(join(tmpdir(), "mal-inlined-control-flow-"));
		writeFileSync(join(directory, "package.json"), '{ "private": true }\n');
		copyFileSync(fixture, join(directory, "main.js"));
		cli(["run", "main.js", "--feedback", "app.feedback.json"]);
		for (const backend of ["compiled", "interpreted"] as const) {
			const artifact = join(directory, backend);
			cli([
				"build",
				"main.js",
				"--production",
				"--feedback",
				"app.feedback.json",
				...(backend === "interpreted" ? ["--no-compiled"] : []),
				"--artifact",
				artifact,
			]);
			binaries.set(
				backend,
				join(artifact, "bin", readdirSync(join(artifact, "bin"))[0]!),
			);
		}
	}, 900_000);

	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	it.each(["compiled", "interpreted"] as const)(
		"keeps loop results, exceptions leaving a copy, stacks and arguments %s, also under GC stress",
		(backend) => {
			for (const env of [{}, gcEnvironment]) {
				const result = spawnSync(binaries.get(backend)!, [], {
					encoding: "utf8",
					env: { ...process.env, ...env },
					timeout: 120_000,
				});
				expect(result.status, result.stderr).toBe(0);
				expect(result.stdout).toBe(expected);
			}
		},
	);
});
