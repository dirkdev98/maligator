import { spawnSync } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test, vi } from "vitest";
import type { NativeBuildContext } from "../src/native-build-context.ts";
import {
	deliverSignalsWhileWaiting,
	runIndependentCommands,
	runNativeCommand,
	runNativeCommands,
	startNativeCommand,
} from "../src/native-command.ts";

function shell(script: string) {
	return { tool: "/bin/sh", args: ["-c", script] };
}

/** What isolated native build checks leave on PATH for the scheduler itself. */
const emptyPath = { PATH: "" };

/** Whether `pid` is gone within `ms`; a killed orphan stays a zombie until reaped. */
function exitsWithin(pid: number, ms: number): boolean {
	const deadline = performance.now() + ms;
	const pause = new Int32Array(new SharedArrayBuffer(4));
	for (;;) {
		try {
			process.kill(pid, 0);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
			throw error;
		}
		if (performance.now() > deadline) return false;
		Atomics.wait(pause, 0, 0, 20);
	}
}

/** How the caller waits for its children: the CLI delivers signals while it waits. */
const waits = ["blocking", "signal-delivering"] as const;

function waitingAs(wait: (typeof waits)[number], run: () => void): void {
	deliverSignalsWhileWaiting(wait === "blocking" ? undefined : () => {});
	try {
		run();
	} finally {
		deliverSignalsWhileWaiting(undefined);
	}
}

function inDirectory(run: (directory: string) => void): void {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-native-command-"));
	try {
		run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test("large parallel command batches are not passed through one argv entry", () => {
	const argument = "x".repeat(1024);
	const commands = Array.from({ length: 2048 }, () => ({
		tool: ":",
		args: [argument],
	}));

	expect(() =>
		runIndependentCommands(commands, { jobs: 8, verbose: false }),
	).not.toThrow();
});

test("starts a queued command in whichever slot frees first", () => {
	inDirectory((directory) => {
		// The first command holds its slot until the third one runs, so the third
		// has to start in the slot the second one frees.
		const commands = [
			shell(
				`i=0; while [ ! -e marker ]; do i=$((i + 1)); [ "$i" -gt 1000 ] && exit 1; /bin/sleep 0.01; done`,
			),
			shell(":"),
			shell(": > marker"),
		];

		expect(() =>
			runIndependentCommands(commands, {
				cwd: directory,
				env: emptyPath,
				jobs: 2,
				verbose: false,
			}),
		).not.toThrow();
	});
});

test("a signal delivered during a batch stops its commands and ends the process by it", () => {
	inDirectory((directory) => {
		// Node delivers signals only between event-loop turns, so the checkpoint
		// emits SIGTERM itself, as the native CLI's checkpoint delivers a pending one,
		// once both running commands have recorded their process IDs.
		const script = `
			import { existsSync } from "node:fs";
			import { deliverSignalsWhileWaiting, runIndependentCommands } from ${JSON.stringify(path.resolve("src/native-command.ts"))};
			let delivered = false;
			deliverSignalsWhileWaiting(() => {
				if (delivered || !existsSync("first.pid") || !existsSync("second.pid")) return;
				delivered = true;
				process.emit("SIGTERM", "SIGTERM");
			});
			const sleeper = (name) => ({ tool: "/bin/sh", args: ["-c", \`echo $$ > \${name}.pid; exec /bin/sleep 30\`] });
			runIndependentCommands(
				[sleeper("first"), sleeper("second"), { tool: "/bin/sh", args: ["-c", ": > third.ran"] }],
				{ cwd: process.cwd(), jobs: 2, verbose: false },
			);
		`;
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
			cwd: directory,
			encoding: "utf8",
			timeout: 20_000,
			killSignal: "SIGKILL",
		});

		expect(result.signal, result.stderr).toBe("SIGTERM");
		for (const name of ["first", "second"]) {
			const pid = Number(readFileSync(path.join(directory, `${name}.pid`), "utf8"));
			expect(exitsWithin(pid, 2_000)).toBe(true);
		}
		expect(existsSync(path.join(directory, "third.ran"))).toBe(false);
	});
});

test.each([1, 2])(
	"runs each native command in its own directory with %i jobs",
	(jobs) => {
		inDirectory((first) => {
			inDirectory((second) => {
				const context = {
					cacheDirectory: first,
					environment: emptyPath,
					measureCommandResources: false,
				} as unknown as NativeBuildContext;
				runNativeCommands(
					context,
					[
						{ ...shell("printf first > result"), cwd: first },
						{ ...shell("printf second > result"), cwd: second },
					],
					{ jobs, measureResources: true, verbose: false },
				);
				expect(readFileSync(path.join(first, "result"), "utf8")).toBe("first");
				expect(readFileSync(path.join(second, "result"), "utf8")).toBe("second");
			});
		});
	},
);

test.each(
	[
		[1, 1],
		[1, 2],
		[2, 1],
		[2, 2],
	].flatMap(([fd, jobs]) => waits.map((wait) => [fd!, jobs!, wait] as const)),
)(
	"large output on descriptor %i does not interrupt queued commands with %i jobs, %s",
	(fd, jobs, wait) => {
		inDirectory((directory) => {
			waitingAs(wait, () =>
				runIndependentCommands(
					[
						{
							tool: process.execPath,
							args: [
								"-e",
								`require("node:fs").writeSync(${fd}, Buffer.alloc(2 * 1024 * 1024, "x"))`,
							],
						},
						shell(":"),
						shell("printf complete > completed"),
					],
					{ cwd: directory, env: emptyPath, jobs, verbose: false },
				),
			);

			expect(readFileSync(path.join(directory, "completed"), "utf8")).toBe("complete");
		});
	},
);

test.each([1, 2].flatMap((jobs) => waits.map((wait) => [jobs, wait] as const)))(
	"large failure diagnostics preserve status with %i jobs, %s",
	(jobs, wait) => {
		const diagnostic = "diagnostic\n".repeat(128 * 1024);
		let failure: unknown;
		try {
			waitingAs(wait, () =>
				runIndependentCommands(
					[
						{
							tool: process.execPath,
							args: [
								"-e",
								'require("node:fs").writeSync(2, "diagnostic\\n".repeat(128 * 1024)); process.exit(7)',
							],
						},
						shell(":"),
					],
					{ env: emptyPath, jobs, verbose: false },
				),
			);
		} catch (error) {
			failure = error;
		}
		expect(failure).toMatchObject({ status: 7 });
		const stderr = (failure as { stderr: Buffer }).stderr;
		expect(Buffer.isBuffer(stderr)).toBe(true);
		expect(stderr.equals(Buffer.from(diagnostic))).toBe(true);
	},
);

test.each([
	[1, false],
	[1, true],
	[2, false],
	[2, true],
] as const)(
	"verbose native batches with %i jobs preserve large stdout with resource measurement %s",
	(jobs, measureCommandResources) => {
		inDirectory((directory) => {
			const context = {
				cacheDirectory: directory,
				environment: { ...emptyPath, MAL_BUILD_JOBS: String(jobs) },
				measureCommandResources,
			} as unknown as NativeBuildContext;
			const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
			try {
				const measurements = runNativeCommands(
					context,
					[
						{
							tool: process.execPath,
							args: [
								"-e",
								'require("node:fs").writeSync(1, Buffer.alloc(2 * 1024 * 1024, "x"))',
							],
						},
						shell(":"),
					],
					{ verbose: true },
				);
				expect(stderr).toHaveBeenCalledWith(Buffer.alloc(2 * 1024 * 1024, "x"));
				for (const measurement of measurements) {
					if (measureCommandResources)
						expect(measurement?.durationMs).toBeGreaterThanOrEqual(0);
					else expect(measurement).toBeUndefined();
				}
			} finally {
				stderr.mockRestore();
			}
		});
	},
);

test.each([1, 2])("one native command captures large output on descriptor %i", (fd) => {
	const context = { environment: emptyPath } as unknown as NativeBuildContext;
	expect(
		runNativeCommand(
			context,
			process.execPath,
			["-e", `require("node:fs").writeSync(${fd}, Buffer.alloc(2 * 1024 * 1024, "x"))`],
			{ verbose: false },
		),
	).toBeUndefined();
});

test("one native command retains large failure diagnostics and status", () => {
	const diagnostic = "diagnostic\n".repeat(128 * 1024);
	const context = { environment: emptyPath } as unknown as NativeBuildContext;
	let failure: unknown;
	try {
		runNativeCommand(
			context,
			process.execPath,
			[
				"-e",
				'require("node:fs").writeSync(2, "diagnostic\\n".repeat(128 * 1024)); process.exit(7)',
			],
			{ verbose: false },
		);
	} catch (error) {
		failure = error;
	}
	expect((failure as { status: number }).status).toBe(7);
	const stderr = (failure as { stderr: Buffer }).stderr;
	expect(Buffer.isBuffer(stderr)).toBe(true);
	expect(stderr.equals(Buffer.from(diagnostic))).toBe(true);
});

test("runs every command once with nothing but the commands on PATH", () => {
	inDirectory((directory) => {
		const commands = Array.from({ length: 12 }, (_, index) =>
			shell(`set -C; : > ran-${index}`),
		);

		runIndependentCommands(commands, {
			cwd: directory,
			env: emptyPath,
			jobs: 4,
			verbose: false,
		});

		expect(readdirSync(directory).sort()).toEqual(
			Array.from({ length: 12 }, (_, index) => `ran-${index}`).sort(),
		);
	});
});

/**
 * The first command waits briefly for the second to have run, so it records whether
 * the batch ran them side by side.
 */
function overlapProbe(): Array<{ tool: string; args: Array<string> }> {
	return [
		shell(
			`i=0; while [ ! -e marker ]; do i=$((i + 1)); [ "$i" -gt 200 ] && { : > serial; exit 0; }; /bin/sleep 0.01; done; : > overlapped`,
		),
		shell(": > marker"),
	];
}

function sharedSlotContext(directory: string, slots: string): NativeBuildContext {
	return {
		cacheDirectory: directory,
		environment: {
			...emptyPath,
			MAL_BUILD_JOBS: "1",
			MAL_SHARED_BUILD_JOBS: "1",
			MAL_SHARED_BUILD_SLOTS: slots,
		},
	} as unknown as NativeBuildContext;
}

test("a batch adds a job for each shared slot that is free and returns it", () => {
	inDirectory((directory) => {
		const slots = mkdtempSync(path.join(directory, "slots-"));
		for (const run of ["first", "second"]) {
			const work = mkdtempSync(path.join(directory, `${run}-`));
			runNativeCommands(sharedSlotContext(directory, slots), overlapProbe(), {
				cwd: work,
				verbose: false,
			});
			expect(readdirSync(work)).toContain("overlapped");
		}
	});
});

test("a batch runs on its own jobs while another process holds the shared slots", () => {
	inDirectory((directory) => {
		const slots = mkdtempSync(path.join(directory, "slots-"));
		const held = path.join(slots, "slot-0");
		closeSync(openSync(held, "wx"));
		const work = mkdtempSync(path.join(directory, "work-"));

		runNativeCommands(sharedSlotContext(directory, slots), overlapProbe(), {
			cwd: work,
			verbose: false,
		});

		expect(readdirSync(work)).toContain("serial");
		expect(readdirSync(slots)).toEqual(["slot-0"]);
	});
});

test("a background command runs while its caller works and reports when it ends", () => {
	inDirectory((directory) => {
		const context = { environment: emptyPath } as unknown as NativeBuildContext;
		// The command finishes only once the caller has written the marker.
		const command = startNativeCommand(
			context,
			"/bin/sh",
			[
				"-c",
				`i=0; while [ ! -e marker ]; do i=$((i + 1)); [ "$i" -gt 1000 ] && exit 1; /bin/sleep 0.01; done; : > done`,
			],
			{ cwd: directory, verbose: false },
		);
		closeSync(openSync(path.join(directory, "marker"), "w"));

		command.wait();

		expect(readdirSync(directory)).toContain("done");
	});
});

test("a failing background command reports its status and diagnostics", () => {
	const context = { environment: emptyPath } as unknown as NativeBuildContext;
	const command = startNativeCommand(
		context,
		"/bin/sh",
		["-c", "printf 'broken input' >&2; exit 5"],
		{ verbose: false },
	);

	expect(() => command.wait()).toThrow(/failed \(5\)[\s\S]*broken input/);
});

test("a failed command's message starts with its errors, not with the warnings before them", () => {
	const context = { environment: emptyPath } as unknown as NativeBuildContext;
	expect(() =>
		runNativeCommand(
			context,
			process.execPath,
			[
				"-e",
				'console.error("a.c:1:2: warning: first\\n" + "b.c:3:4: fatal error: second"); process.exit(1)',
			],
			{ verbose: false },
		),
	).toThrow(/^Command failed: .*\nb\.c:3:4: fatal error: second\n/);
});
