import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-worker-pool-exit-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture: "tests/local/workers-runtime/pool-exit-cleanup.mjs",
		name: "worker-pool-exit-cleanup",
		outDir,
		compiled: false,
	});
});

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function entriesOwnedBy(root: string, pid: string): Array<string> {
	return readdirSync(root, { recursive: true, encoding: "utf8" }).filter((entry) =>
		path.basename(entry).startsWith(`${pid}-`),
	);
}

it("leaves no cache pin or scratch of a closed pool's workers after the program ends", () => {
	const root = mkdtempSync(path.join(outDir, "cache-"));
	const artifact = path.join(root, "programs", "fixture", "program");
	mkdirSync(path.dirname(artifact), { recursive: true });
	writeFileSync(artifact, "fixture program");
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, [...invocation.args, root, artifact], {
		encoding: "utf8",
		env: { ...process.env, MALIGATOR_CACHE_MAINTENANCE: "off" },
		timeout: scaledNativeRunTimeoutMs(20_000, process.env),
	});
	if (result.error) throw result.error;
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toMatch(/^\d+\n$/);
	expect(entriesOwnedBy(root, result.stdout.trim())).toEqual([]);
});
