import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { STRESS_ENV } from "../../src/test-harness.ts";

const fixture = resolve("tests/local/inlined-scope-exits.js");
const cliEntry = resolve("src/index.ts");
// Collecting at every safepoint is too slow under the sanitizers; verifying each
// collection still catches a missed root.
const gcEnvironment =
	process.env.MAL_ASAN === "1" || process.env.MAL_UBSAN === "1"
		? { MAL_GC_VERIFY: "1" }
		: STRESS_ENV;
const builds = [
	"plain compiled",
	"plain interpreted",
	"recorded compiled",
	"recorded interpreted",
] as const;

// Recorded builds also copy loops into the calls the recording saw run.
describe("callees inlined with the scopes their loops push", () => {
	const expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
	let directory: string;
	const binaries = new Map<(typeof builds)[number], string>();

	function cli(args: ReadonlyArray<string>) {
		const result = spawnSync(process.execPath, [cliEntry, ...args], {
			cwd: directory,
			encoding: "utf8",
			timeout: 600_000,
		});
		expect(result.error, result.stderr).toBeUndefined();
		expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
	}

	beforeAll(() => {
		directory = mkdtempSync(join(tmpdir(), "mal-inlined-scope-exits-"));
		writeFileSync(join(directory, "package.json"), '{ "private": true }\n');
		copyFileSync(fixture, join(directory, "main.js"));
		cli(["run", "main.js", "--feedback", "app.feedback.json"]);
		for (const build of builds) {
			const artifact = join(directory, build.replace(" ", "-"));
			cli([
				"build",
				"main.js",
				"--production",
				...(build.startsWith("recorded") ? ["--feedback", "app.feedback.json"] : []),
				...(build.endsWith("interpreted") ? ["--no-compiled"] : []),
				"--artifact",
				artifact,
			]);
			binaries.set(build, join(artifact, "bin", readdirSync(join(artifact, "bin"))[0]!));
		}
	}, 1_200_000);

	afterAll(() => rmSync(directory, { recursive: true, force: true }));

	it.each(builds)(
		"keeps each caller's loop scopes after returns and caught throws, %s, also under GC stress",
		(build) => {
			for (const env of [{}, gcEnvironment]) {
				const result = spawnSync(binaries.get(build)!, [], {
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
