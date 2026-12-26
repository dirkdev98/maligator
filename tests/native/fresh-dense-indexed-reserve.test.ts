import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { assertPassLine, buildNativeBinary, STRESS_ENV } from "../../src/test-harness.ts";

const fixture = "tests/local/fresh-dense-indexed-reserve.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-fresh-dense-indexed-reserve-"));

function run(binary: string, env: NodeJS.ProcessEnv = {}): string {
	const result = spawnSync(binary, [], {
		env: { ...process.env, ...env },
		encoding: "utf-8",
		timeout: 60_000,
	});
	if (result.error !== undefined) throw result.error;
	expect(result.status, result.stderr || result.stdout).toBe(0);
	assertPassLine(result.stdout, "fresh-dense-indexed-reserve");
	return result.stdout;
}

describe("fresh Arrays filled by index", () => {
	let compiled: string;
	let interpreted: string;

	beforeAll(() => {
		compiled = buildNativeBinary({
			fixture,
			name: "fresh-dense-indexed-reserve",
			compiled: true,
			outDir,
		});
		interpreted = buildNativeBinary({
			fixture,
			name: "fresh-dense-indexed-reserve-ni",
			compiled: false,
			outDir,
		});
	}, 600_000);

	it("preserves identity, values, and inherited indexed setters", () => {
		run(compiled);
		run(interpreted);
	});

	it("keeps filled elements reachable under GC stress", () => {
		const stdout = run(compiled, {
			...STRESS_ENV,
			MAL_HOST_GC: "1",
			CHECK_DENSE_GC: "1",
		});
		expect(stdout.split("\n")).toContain("dense object array retained after collection");
	});
});
