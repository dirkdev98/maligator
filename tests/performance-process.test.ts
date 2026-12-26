import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
	groupFootprintBytes,
	PerformanceProcessMemoryError,
	runBoundedProcess,
} from "../scripts/performance-process.ts";

// A killed orphan stays a zombie until its new parent reaps it, which a loaded runner
// can delay past the polling window, so a zombie counts as stopped.
function isStopped(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
	const status = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], {
		encoding: "utf8",
	});
	return status.status !== 0 || status.stdout.trim().startsWith("Z");
}

async function eventuallyStopped(pid: number): Promise<boolean> {
	for (let attempt = 0; attempt < 80; attempt++) {
		if (isStopped(pid)) return true;
		await new Promise((resolve) => {
			setTimeout(resolve, 25);
		});
	}
	return false;
}

async function eventuallyExists(file: string): Promise<boolean> {
	for (let attempt = 0; attempt < 40; attempt++) {
		if (existsSync(file)) return true;
		await new Promise((resolve) => {
			setTimeout(resolve, 25);
		});
	}
	return false;
}

function failingMemorySampler(directory: string, script: string): void {
	const command = process.platform === "darwin" ? "pgrep" : "ps";
	writeFileSync(path.join(directory, command), `#!/bin/sh\n${script}\nexit 2\n`, {
		mode: 0o755,
	});
	vi.stubEnv("PATH", `${directory}${path.delimiter}${process.env.PATH ?? ""}`);
}

describe("bounded performance processes", () => {
	it.skipIf(process.platform === "win32")(
		"uses the surviving Darwin footprint readings when a listed child exits",
		async () => {
			const directory = mkdtempSync(path.join(os.tmpdir(), "mal-footprint-race-"));
			try {
				writeFileSync(
					path.join(directory, "pgrep"),
					'#!/bin/sh\necho 101\nif [ ! -f "$FOOTPRINT_RACE" ]; then echo 202; fi\n',
					{ mode: 0o755 },
				);
				writeFileSync(
					path.join(directory, "footprint"),
					'#!/bin/sh\n: > "$FOOTPRINT_RACE"\necho "survivor [101]: Physical Footprint: 78 B"\nexit 1\n',
					{ mode: 0o755 },
				);
				vi.stubEnv("PATH", directory);
				vi.stubEnv("FOOTPRINT_RACE", path.join(directory, "started"));
				await expect(groupFootprintBytes(100)).resolves.toBe(78);
			} finally {
				vi.unstubAllEnvs();
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32")(
		"rejects a partial Darwin footprint result that omits a live process",
		async () => {
			const directory = mkdtempSync(path.join(os.tmpdir(), "mal-footprint-partial-"));
			try {
				writeFileSync(
					path.join(directory, "pgrep"),
					"#!/bin/sh\nprintf '101\\n202\\n'\n",
					{
						mode: 0o755,
					},
				);
				writeFileSync(
					path.join(directory, "footprint"),
					'#!/bin/sh\necho "survivor [101]: Physical Footprint: 78 B"\n',
					{ mode: 0o755 },
				);
				vi.stubEnv("PATH", directory);
				await expect(groupFootprintBytes(100)).rejects.toThrow(
					/footprint omitted process 202/,
				);
			} finally {
				vi.unstubAllEnvs();
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);

	it("stops a group whose descendant outgrows the memory limit", async () => {
		const grow =
			"globalThis.held = Buffer.alloc(400 * 1024 ** 2, 1); setInterval(() => {}, 1000)";
		await expect(
			runBoundedProcess("/bin/sh", ["-c", `"$0" -e "$1"; true`, process.execPath, grow], {
				environment: process.env,
				timeoutMs: 30_000,
				memoryLimitBytes: 300 * 1024 ** 2,
			}),
		).rejects.toBeInstanceOf(PerformanceProcessMemoryError);
	});

	it.skipIf(process.platform === "win32")(
		"stops a capped process and its descendant when the memory sampler fails",
		async () => {
			const directory = mkdtempSync(path.join(os.tmpdir(), "mal-perf-sampler-"));
			const pidFile = path.join(directory, "child.pid");
			const environment = { ...process.env, CHILD_PID_FILE: pidFile };
			failingMemorySampler(
				directory,
				'for i in 1 2 3 4 5 6 7 8 9 10; do [ -s "$CHILD_PID_FILE" ] && break; /bin/sleep 0.1; done\necho "sampler failed" >&2',
			);
			vi.stubEnv("CHILD_PID_FILE", pidFile);
			try {
				await expect(
					runBoundedProcess(
						"/bin/sh",
						["-c", '/bin/sleep 30 & echo "$!" > "$CHILD_PID_FILE"; wait'],
						{ environment, timeoutMs: 2_500, memoryLimitBytes: 1024 ** 3 },
					),
				).rejects.toThrow(/could not measure memory.*sampler failed/s);
				const descendant = Number(readFileSync(pidFile, "utf8"));
				vi.unstubAllEnvs();
				expect(await eventuallyStopped(descendant)).toBe(true);
			} finally {
				vi.unstubAllEnvs();
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);

	it.skipIf(process.platform === "win32").each([false, true])(
		"cancels a stuck memory sampler when the workload exits early: %s",
		async (exitsEarly) => {
			const directory = mkdtempSync(path.join(os.tmpdir(), "mal-perf-sampler-blocked-"));
			const pidFile = path.join(directory, "sampler.pid");
			const ready = path.join(directory, "sampling");
			failingMemorySampler(
				directory,
				'echo "$$" > "$SAMPLER_PID"; : > "$SAMPLER_READY"; exec /bin/sleep 30',
			);
			vi.stubEnv("SAMPLER_PID", pidFile);
			vi.stubEnv("SAMPLER_READY", ready);
			const workload = exitsEarly
				? 'while [ ! -f "$SAMPLER_READY" ]; do /bin/sleep 0.02; done; echo completed'
				: "exec /bin/sleep 30";
			try {
				const result = runBoundedProcess("/bin/sh", ["-c", workload], {
					environment: process.env,
					timeoutMs: 4_000,
					memoryLimitBytes: 1024 ** 3,
				});
				if (exitsEarly)
					await expect(result).resolves.toMatchObject({
						stdout: "completed\n",
						exitCode: 0,
					});
				else
					await expect(result).rejects.toThrow(
						/could not measure memory.*sampling timed out/,
					);
				const pid = Number(readFileSync(pidFile, "utf8"));
				vi.unstubAllEnvs();
				expect(await eventuallyStopped(pid)).toBe(true);
			} finally {
				vi.unstubAllEnvs();
				if (existsSync(pidFile)) {
					const pid = Number(readFileSync(pidFile, "utf8"));
					if (!isStopped(pid)) process.kill(pid, "SIGKILL");
				}
				rmSync(directory, { recursive: true, force: true });
			}
		},
	);

	it("streams child progress while retaining the complete result", async () => {
		const streamed = { stdout: "", stderr: "" };
		const result = await runBoundedProcess(
			process.execPath,
			["-e", "console.log('phase started'); console.error('diagnostic')"],
			{
				environment: process.env,
				timeoutMs: 5_000,
				onStdout: (chunk) => (streamed.stdout += chunk),
				onStderr: (chunk) => (streamed.stderr += chunk),
			},
		);
		expect(result).toMatchObject({
			exitCode: 0,
			stdout: streamed.stdout,
			stderr: streamed.stderr,
		});
		expect(streamed).toEqual({ stdout: "phase started\n", stderr: "diagnostic\n" });
	});

	it("kills descendants when a worker exceeds its deadline", async () => {
		if (process.platform === "win32") return;
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-perf-process-"));
		const script = path.join(directory, "hang.mjs");
		const pidFile = path.join(directory, "child.pid");
		writeFileSync(
			script,
			`import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`,
		);
		try {
			await expect(
				runBoundedProcess(process.execPath, [script], {
					environment: process.env,
					timeoutMs: 2_000,
				}),
			).rejects.toThrow(/timed out/);
			expect(existsSync(pidFile)).toBe(true);
			expect(await eventuallyStopped(Number(readFileSync(pidFile, "utf8")))).toBe(true);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("forwards supervisor termination and does not orphan its process group", async () => {
		if (process.platform === "win32") return;
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-perf-interrupt-"));
		const worker = path.join(directory, "worker.mjs");
		const supervisor = path.join(directory, "supervisor.mjs");
		const pidFile = path.join(directory, "descendant.pid");
		writeFileSync(
			worker,
			`import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
`,
		);
		writeFileSync(
			supervisor,
			`import { runBoundedProcess } from ${JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../scripts/performance-process.ts")).href)};
await runBoundedProcess(process.execPath, [${JSON.stringify(worker)}], { environment: process.env, timeoutMs: 30000 }).catch(() => { process.exitCode = 143; });
`,
		);
		const processUnderTest = spawn(process.execPath, [supervisor], { stdio: "ignore" });
		try {
			expect(await eventuallyExists(pidFile)).toBe(true);
			const descendant = Number(readFileSync(pidFile, "utf8"));
			processUnderTest.kill("SIGTERM");
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(
					() => reject(new Error("supervisor did not exit")),
					5_000,
				);
				processUnderTest.once("close", () => {
					clearTimeout(timer);
					resolve();
				});
			});
			expect(await eventuallyStopped(descendant)).toBe(true);
		} finally {
			if (processUnderTest.exitCode === null) processUnderTest.kill("SIGKILL");
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
