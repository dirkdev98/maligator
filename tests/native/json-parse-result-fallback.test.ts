import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const directory = mkdtempSync(join(tmpdir(), "mal-json-result-fallback-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture: "tests/local/json-parse-result-fallback.js",
		name: "json-parse-result-fallback",
		outDir: directory,
		mainFile: HOST_MAIN,
		config: resolveBuildConfig({
			engine: { eval: false, realms: false, regexp: false, intl: { enabled: false } },
		}),
	});
});

it.each(["compiled", "interpreted"] as const)(
	"reads fresh fields at the same site after a fractional value in %s mode",
	(backend) => {
		const invocation = resolveHarnessExecutionInvocation(pair[backend]);
		const run = (input: "hit" | "miss", total: number) => {
			const result = spawnSync(invocation.executable, [...invocation.args, input], {
				encoding: "utf8",
				timeout: 30_000,
				env: { ...process.env, ...STRESS_ENV },
			});
			expect(result.status, result.stderr).toBe(0);
			expect(Number(result.stdout)).toBe(total);
			return Number(
				result.stderr.match(/(?:^|\s)parse_shape_memo_hits=([0-9]+)/)?.[1] ?? 0,
			);
		};
		run("hit", 120);
		run("miss", 120.5);
	},
);
