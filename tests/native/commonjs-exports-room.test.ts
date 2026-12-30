import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";

const fixture = "tests/local/commonjs-exports-room/main.cjs";

/** What the program prints for one of its modules, and how many objects outgrew their cell. */
function run(executable: string, args: ReadonlyArray<string>, module: "few" | "many") {
	const { status, stdout, stderr } = spawnSync(executable, args, {
		env: {
			...process.env,
			EXPORTS_CASE: module,
			MAL_GC_STATS: "1",
			MAL_GC_AT_EXIT: "1",
		},
		encoding: "utf8",
		timeout: 60_000,
	});
	expect(status, stderr).toBe(0);
	return { stdout, growth: /object_slot_grow_migrations=(\d+)/.exec(stderr)?.[1] };
}

it("the exports of a CommonJS module stay in their cell however many names it gives them", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-commonjs-exports-room-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "commonjs-exports-room",
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			const { executable, args } = resolveHarnessExecutionInvocation(binary);
			const [few, many] = (["few", "many"] as const).map((module) => {
				const found = run(executable, args, module);
				expect(found.stdout).toBe(run(process.execPath, [fixture], module).stdout);
				return found;
			});
			expect(few!.growth).toBeDefined();
			expect(many!.growth).toBe(few!.growth);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);
