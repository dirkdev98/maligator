import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

test("posts to the original name when serialization closes the sender", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-broadcast-dispatch-"));
	try {
		const binary = buildNativeBinary({
			fixture: "tests/local/node-broadcast-dispatch/main.mjs",
			name: "node-broadcast-dispatch",
			outDir,
			compiled: true,
		});
		const invocation = resolveHarnessExecutionInvocation(binary);
		const result = spawnSync(invocation.executable, invocation.args, {
			encoding: "utf8",
			timeout: scaledNativeRunTimeoutMs(60_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toBe("posted during close\n");
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);
