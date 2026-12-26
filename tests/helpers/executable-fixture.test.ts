import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	closeSync,
	constants,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	readSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, test } from "vitest";
import { writeExecutableFixture } from "./executable-fixture.ts";

async function expectWriterOutsideWorker(fifo: string): Promise<void> {
	execFileSync("mkfifo", [fifo]);
	const input = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
	const helper = new URL("./executable-fixture.ts", import.meta.url).href;
	// The payload exceeds the pipe capacity. After the first byte the writer stays
	// blocked with its descriptor open until the test drains the pipe.
	const worker = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`import { writeExecutableFixture } from ${JSON.stringify(helper)};
			writeExecutableFixture(process.argv[1], Buffer.alloc(2 * 1024 * 1024, 65));`,
			fifo,
		],
		{ stdio: "ignore" },
	);
	const exited = once(worker, "exit");
	try {
		const deadline = AbortSignal.timeout(3_000);
		const byte = Buffer.alloc(1);
		for (;;) {
			deadline.throwIfAborted();
			if (worker.exitCode !== null || worker.signalCode !== null)
				throw new Error("fixture writer exited before reaching the pipe");
			try {
				if (readSync(input, byte) === 1) break;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
			}
			await sleep(5);
		}

		const processPath = `/proc/${worker.pid!}`;
		const pipe = realpathSync(fifo);
		const writableDescriptors = readdirSync(`${processPath}/fd`).filter((fd) => {
			try {
				if (readlinkSync(`${processPath}/fd/${fd}`) !== pipe) return false;
				const info = readFileSync(`${processPath}/fdinfo/${fd}`, "utf8");
				const flags = Number.parseInt(/^flags:\s+([0-7]+)/m.exec(info)![1]!, 8);
				return (flags & (constants.O_RDWR | constants.O_WRONLY)) !== 0;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
				throw error;
			}
		});
		expect(writableDescriptors).toEqual([]);

		const drain = spawn("cat", [fifo], { stdio: "ignore" });
		await Promise.all([exited, once(drain, "exit")]);
		expect(worker.exitCode).toBe(0);
		expect(drain.exitCode).toBe(0);
	} finally {
		closeSync(input);
		if (worker.exitCode === null && worker.signalCode === null) worker.kill();
		await exited;
	}
}

test("writes a runnable fixture without opening a writable descriptor in the worker", async () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-executable-fixture-"));
	try {
		if (process.platform === "linux")
			await expectWriterOutsideWorker(path.join(directory, "pipe"));
		const fixture = path.join(directory, "fixture");
		writeExecutableFixture(fixture, "#!/bin/sh\nprintf 'fixture ran\\n'\n");
		expect(execFileSync(fixture, { encoding: "utf8" })).toBe("fixture ran\n");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
