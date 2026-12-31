import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostPack } from "../poc/support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const cliEntry = path.join(repositoryRoot, "src/index.ts");
describe("worker-thread C resource destruction", () => {
	let project: string;
	const binaries = new Map<string, string>();
	beforeAll(() => {
		project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-worker-destroy-"));
		cpSync(path.join(repositoryRoot, "tests/fixtures/ffi-worker-destroy"), project, {
			recursive: true,
		});
	});
	afterAll(() => {
		rmSync(project, { recursive: true, force: true });
	});
	function binary(entry: string): string {
		const cached = binaries.get(entry);
		if (cached !== undefined) return cached;
		const built = spawnSync(
			process.execPath,
			[cliEntry, "build", entry, "--production"],
			{
				cwd: project,
				env: {
					...process.env,
					MALIGATOR_RUNTIME_PACK: hostPack({ realmsEnabled: true }),
				},
				encoding: "utf8",
				timeout: 240_000,
			},
		);
		expect(built.status, built.stderr || built.stdout).toBe(0);
		const result = path.join(project, `${entry}.out`);
		cpSync(built.stdout.trim().split("\n").at(-1)!, result);
		binaries.set(entry, result);
		return result;
	}
	it("preserves successful and failed destructor lifetimes", () => {
		const executed = spawnSync(binary("main.ts"), [], {
			cwd: project,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				MAL_GC_STRESS: "1",
				MAL_GC_VERIFY: "1",
				MAL_GC_AT_EXIT: "1",
				MAL_HOST_GC: "1",
			},
		});
		expect(executed.status, executed.stderr || executed.stdout).toBe(0);
		expect(executed.stdout.trim()).toBe("worker destruction passed");
	}, 300_000);
	it("guards only unsettled resource families", () => {
		const executed = spawnSync(binary("results.ts"), [], {
			cwd: project,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				MAL_GC_STRESS: "1",
				MAL_GC_VERIFY: "1",
				MAL_GC_AT_EXIT: "1",
			},
		});
		expect(executed.status, executed.stderr || executed.stdout).toBe(0);
		expect(executed.stdout.trim()).toBe("worker result guards passed");
	}, 300_000);
	it.each(["running", "completed", "queued", "mandatory"])(
		"reconciles discarded %s destructors during shutdown",
		(mode) => {
			const executed = spawnSync(binary("shutdown.ts"), [mode], {
				cwd: project,
				encoding: "utf8",
				timeout: 30_000,
				env: {
					...process.env,
					MAL_GC_STRESS: "1",
					MAL_GC_VERIFY: "1",
					MAL_GC_AT_EXIT: "1",
				},
			});
			expect(executed.signal, executed.stderr).toBeNull();
			expect(executed.status, executed.stderr).toBe(1);
			expect(executed.stderr).toContain("worker shutdown requested");
			expect(executed.stderr).toContain("worker cleanup complete");
		},
		300_000,
	);
});
