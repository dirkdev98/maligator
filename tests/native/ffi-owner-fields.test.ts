import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { hostPack } from "../poc/support.ts";
const repository = path.resolve(import.meta.dirname, "../..");
it("preserves compound resource owners", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-ffi-owner-fields-"));
	try {
		cpSync(path.join(repository, "tests/fixtures/ffi-owner-fields"), directory, {
			recursive: true,
		});
		const built = spawnSync(
			process.execPath,
			[path.join(repository, "src/index.ts"), "build", "--production"],
			{
				cwd: directory,
				env: {
					...process.env,
					MALIGATOR_RUNTIME_PACK: hostPack({
						primordials: "mutable",
						realmsEnabled: true,
					}),
				},
				encoding: "utf8",
				timeout: 240_000,
			},
		);
		expect(built.status, built.stderr || built.stdout).toBe(0);
		const executed = spawnSync(built.stdout.trim().split("\n").at(-1)!, [], {
			cwd: directory,
			encoding: "utf8",
			timeout: 30_000,
			env: {
				...process.env,
				MAL_GC_STRESS: "1",
				MAL_GC_VERIFY: "1",
				MAL_GC_AT_EXIT: "1",
				MAL_HOST_GC: "1",
				MAL_ALLOC_FAIL_TEST: "1",
			},
		});
		expect(executed.status, executed.stderr || executed.stdout).toBe(0);
		expect(executed.stdout.trim()).toBe("owner fields passed");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 300_000);
