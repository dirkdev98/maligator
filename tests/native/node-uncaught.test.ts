import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";
import { NODE_REFERENCE_TIMEOUT_MS } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-uncaught.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-uncaught-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("process uncaught exception and unhandled rejection handling", () => {
	let expected: string;
	let binaries: { compiled: string; interpreted: string };

	beforeAll(() => {
		const reference = spawnSync(process.execPath, [fixture], {
			encoding: "utf8",
			timeout: NODE_REFERENCE_TIMEOUT_MS,
		});
		if (reference.error) throw reference.error;
		expect(reference.status, reference.stderr).toBe(1);
		expect(reference.stderr).toMatch(/^Error: fatal$/m);
		expected = reference.stdout;
		binaries = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-uncaught",
			mainFile: HOST_MAIN,
			outDir,
		});
	}, 600_000);

	it.each(["compiled", "interpreted"] as const)(
		"matches Node and exits 1 when %s",
		(variant) => {
			const invocation = resolveHarnessExecutionInvocation(binaries[variant]);
			const result = spawnSync(invocation.executable, invocation.args, {
				encoding: "utf8",
				timeout: 30_000,
			});
			expect(result.stdout).toBe(expected);
			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(/^Uncaught Error: fatal$/m);
		},
	);
});
