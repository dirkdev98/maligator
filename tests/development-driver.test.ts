import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { startDevelopmentDriver } from "../scripts/development-driver.ts";
import { runBoundedProcess } from "../scripts/performance-process.ts";

const fixture = path.join(import.meta.dirname, "fixtures/development-driver/driver.mjs");

function harness(mode: string) {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-development-driver-"));
	const revision = path.join(directory, "local.mts");
	writeFileSync(revision, "export const localRevision = 0;\n");
	const driver = startDevelopmentDriver(process.execPath, [fixture, mode], {
		cwd: directory,
		readinessTimeoutMs: 2500,
		requestTimeoutMs: mode === "slow-first" ? 3000 : undefined,
		// A loaded runner can take hundreds of milliseconds to close a cooperative child's stdio.
		shutdownGraceMs: 1000,
		shutdownTimeoutMs: 4000,
	});
	return {
		driver,
		edit() {
			// A request that is still being answered would read the file empty halfway a write.
			const edited = `${revision}.edited`;
			writeFileSync(edited, "export const localRevision = 1;\n");
			renameSync(edited, revision);
		},
		async close() {
			try {
				await driver.stop();
			} finally {
				rmSync(directory, { recursive: true, force: true });
			}
		},
	};
}

describe("development process verification", () => {
	it("accepts the served revision after an edit and captures final output through stdio close", async () => {
		const current = harness("live");
		try {
			await current.driver.waitForRevision(0);
			current.edit();
			await current.driver.waitForRevision(1);
			const closing = current.driver.stop();
			const outcome = await closing;
			expect(outcome).toMatchObject({ code: 0, signal: null, forced: false });
			expect(outcome.stdout).toContain("FINAL_STDOUT");
			expect(outcome.stderr).toContain("FINAL_STDERR");
		} finally {
			await current.close();
		}
	});

	it("rejects stale served output even when the child reports a successful restart", async () => {
		const current = harness("stale");
		try {
			await current.driver.waitForRevision(0);
			current.edit();
			await expect(current.driver.waitForRevision(1)).rejects.toThrow(
				/(?=.*\b(?:timed out|timeout)\b)(?=.*\brevision\s+1\b)/i,
			);
			expect(current.driver.stderr).toContain("Compiled in 0ms · restarted");
			expect(await current.driver.stop()).toMatchObject({ code: 0, forced: false });
		} finally {
			await current.close();
		}
	});

	it("rejects a child exit immediately instead of waiting for readiness timeout", async () => {
		const current = harness("exit");
		try {
			await expect(current.driver.waitForRevision(0)).rejects.toThrow(
				/\bchild\b.*\bexit(?:ed)?\b/i,
			);
			const outcome = await current.driver.stop();
			expect(outcome.stderr).toContain("EARLY_EXIT_SENTINEL");
			expect(outcome).toMatchObject({ code: 7, signal: null, forced: false });
		} finally {
			await current.close();
		}
	});

	it("continues probing while an earlier response is unfinished", async () => {
		const current = harness("slow-first");
		try {
			await current.driver.waitForRevision(0);
		} finally {
			await current.close();
		}
	});

	it("bounds response-body readiness when a child never finishes its HTTP response", async () => {
		const current = harness("body-hang");
		try {
			await expect(current.driver.waitForRevision(0)).rejects.toThrow(
				/\b(?:timed out|timeout)\b/i,
			);
			expect(await current.driver.stop()).toMatchObject({ code: 0, forced: false });
		} finally {
			await current.close();
		}
	});

	it.skipIf(process.platform === "win32")(
		"forces and joins a real child that ignores SIGTERM",
		async () => {
			const current = harness("ignore-term");
			try {
				await current.driver.waitForRevision(0);
				const outcome = await current.driver.stop();
				expect(outcome).toMatchObject({ code: null, signal: "SIGKILL", forced: true });
				expect(outcome.stderr).toContain("IGNORED_SIGTERM");
				expect(() => process.kill(current.driver.pid!, 0)).toThrow();
			} finally {
				await current.close();
			}
		},
	);
});

it("fails the benchmark when an edited run prints the previous revision", async () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-dx-stale-revision-"));
	try {
		const source = path.join(directory, "src");
		const cli = path.join(source, "index.ts");
		const output = path.join(directory, "report.json");
		mkdirSync(source);
		writeFileSync(
			cli,
			`import { readFileSync } from "node:fs";
const revision = Number(readFileSync("feature.mts", "utf8").match(/feature revision (\\d+)/)?.[1]);
console.log("function ok 0 feature revision", Math.max(0, revision - 1), "30 module 29 revision 0");
`,
		);
		const result = await runBoundedProcess(
			process.execPath,
			[
				path.join(import.meta.dirname, "../scripts/dx-performance.ts"),
				`--source=${directory}`,
				"--only",
				"run",
				"--pairs",
				"1",
				"--json-out",
				output,
			],
			{
				environment: { ...process.env, MALIGATOR_RUNTIME_PACK: cli },
				timeoutMs: 55_000,
			},
		);
		expect(result.exitCode).toBe(1);
		expect(JSON.parse(readFileSync(output, "utf8"))).toMatchObject({
			complete: false,
			samples: [
				{ row: "run cold", status: "ok" },
				{ row: "run unchanged", status: "ok" },
				{ row: "run one module edited", status: "invalid" },
			],
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
