import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test, vi } from "vitest";
import type { BuildRequest } from "../bench/poc/scaling/harness.ts";

const controls = vi.hoisted(() => ({ product: "" }));
vi.mock("../bench/poc/scaling/harness.ts", async (importOriginal) => {
	const harness =
		await importOriginal<typeof import("../bench/poc/scaling/harness.ts")>();
	return {
		...harness,
		cliBuild({ output }: BuildRequest) {
			if (controls.product !== "") {
				mkdirSync(path.dirname(output), { recursive: true });
				writeFileSync(output, controls.product, { mode: 0o755 });
			}
			return {
				status: controls.product === "" ? 1 : 0,
				trace: {
					ok: controls.product !== "",
					diagnostics: [{ message: "controlled failure" }],
					families: [],
					details: {},
					counters: {},
				},
			};
		},
	};
});

test("matching failures of valid graphs cannot pass the determinism check", async () => {
	vi.resetModules();
	const { checkDeterminism } = await import("../bench/poc/scaling/determinism.ts");
	const scratch = mkdtempSync(path.join(tmpdir(), "mal-determinism-test-"));
	try {
		const result = checkDeterminism({
			scratch,
			pack: "unused",
			modules: 6,
			terms: 4,
			graphs: [{ variant: "wide", leaves: 24 }],
			seeds: [1],
			workers: [0],
		});
		expect(result.pass).toBe(false);
		expect(result.graphs[0]).toMatchObject({ status: 1, identical: false });
		expect(result.graphs[1]).toMatchObject({ status: 1, identical: true });
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("restart evidence rejects a product that prints the correct output but exits unsuccessfully", async () => {
	vi.resetModules();
	const { buildVersions } = await import("../bench/poc/restart/semantic.ts");
	const scratch = mkdtempSync(path.join(tmpdir(), "mal-restart-test-"));
	controls.product = "#!/bin/sh\necho expected\nexit 9\n";
	try {
		const versions = [new Map([["main.js", 'console.log("expected");']])];
		expect(() => buildVersions(versions, "unused", scratch)).toThrow(/Command failed/);
	} finally {
		controls.product = "";
		rmSync(scratch, { recursive: true, force: true });
	}
});

test("an aborted Node oracle does not count as a language rejection", async () => {
	const { nodeOracleOutcome } = await import("../bench/poc/edit-fuzz/lane.ts");
	const syntaxError = spawnSync(process.execPath, ["-e", "let = ;"]);
	const aborted = spawnSync(process.execPath, [
		"-e",
		"process.kill(process.pid, 'SIGTERM')",
	]);
	expect(nodeOracleOutcome([syntaxError])).toBe("rejected");
	expect(nodeOracleOutcome([aborted])).toBe("unavailable");
});
