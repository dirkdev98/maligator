import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";

const fixture = "tests/local/node-promise-rejections.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-rejection-"));
let binaries: { compiled: string; interpreted: string };

beforeAll(() => {
	binaries = buildBackendPairFromOneProgramImage({
		fixture,
		outDir,
		mainFile: HOST_MAIN,
		name: "rejections",
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each(["late", "listener", "warning", "uncaught", "error", "primitive"])(
	"matches Node's rejection notifications and exit in %s mode",
	(mode) => {
		const options = {
			encoding: "utf8",
			env: { ...process.env, NODE_NO_WARNINGS: "1" },
			timeout: 15_000,
		} as const;
		const node = spawnSync(process.execPath, [fixture, mode], options);
		expect(node.status).toBe(mode === "error" || mode === "primitive" ? 1 : 0);
		for (const binary of [binaries.compiled, binaries.interpreted]) {
			const launch = resolveHarnessExecutionInvocation(binary);
			const actual = spawnSync(launch.executable, [...launch.args, mode], options);
			expect(actual.status).toBe(node.status);
			expect(actual.stdout).toBe(node.stdout);
			if (node.status === 0) expect(actual.stderr).toBe(node.stderr);
			else {
				const diagnostic =
					mode === "primitive"
						? 'The promise rejected with the reason "fatal reason"'
						: "Error: fatal reason";
				expect(node.stderr).toContain(diagnostic);
				expect(actual.stderr).toContain(diagnostic);
			}
		}
	},
);
