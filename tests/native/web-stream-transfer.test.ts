import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const FIXTURE = "tests/local/web-stream-transfer";
const PASS = "web-stream-transfer PASS\n";

function runUnderNode(outDir: string) {
	const source = readFileSync(`${FIXTURE}/main.mjs`, "utf8");
	writeFileSync(
		path.join(outDir, "main.mjs"),
		source.replace('from "maligator:workers"', 'from "node:worker_threads"'),
	);
	for (const file of ["consumer.mjs", "producer.mjs"])
		copyFileSync(`${FIXTURE}/${file}`, path.join(outDir, file));
	return spawnSync(process.execPath, [path.join(outDir, "main.mjs")], {
		encoding: "utf8",
		timeout: 20_000,
	});
}

it("transfers web streams between workers with Node's errors, cancellation and backpressure", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-web-stream-transfer-"));
	try {
		const node = runUnderNode(outDir);
		if (node.error) throw node.error;
		expect(node.status, node.stderr || node.stdout).toBe(0);
		expect(node.stdout).toBe(PASS);
		const pair = buildBackendPairFromOneProgramImage({
			fixture: `${FIXTURE}/main.mjs`,
			name: "web-stream-transfer",
			outDir,
		});
		for (const target of [pair.compiled, pair.interpreted]) {
			const invocation = resolveHarnessExecutionInvocation(target);
			for (const env of [{}, STRESS_ENV]) {
				const result = spawnSync(invocation.executable, invocation.args, {
					encoding: "utf8",
					env: { ...process.env, ...env },
					timeout: scaledNativeRunTimeoutMs(30_000, { ...process.env, ...env }),
				});
				if (result.error) throw result.error;
				expect(result.status, result.stderr || result.stdout).toBe(0);
				expect(result.stderr).toBe("");
				expect(result.stdout).toBe(PASS);
			}
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);
