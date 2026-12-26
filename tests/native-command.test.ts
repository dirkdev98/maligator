import { spawnSync } from "node:child_process";
import {
	closeSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import type { NativeBuildContext } from "../src/native-build-context.ts";
import {
	runNativeCommand,
	runNativeCommands,
	startNativeCommand,
} from "../src/native-command.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";
import { onSmallStack } from "./helpers/small-stack.ts";

function shell(script: string) {
	return { tool: "/bin/sh", args: ["-c", script] };
}

/** What isolated native build checks leave on PATH for the scheduler itself. */
const emptyPath = { PATH: "" };

/** A build context in which nothing but the commands' own paths finds a program. */
function context(environment: NodeJS.ProcessEnv = {}): NativeBuildContext {
	return {
		environment: { ...emptyPath, ...environment },
	} as unknown as NativeBuildContext;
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

	expect(() => runNativeCommands(context(), commands, { jobs: 8 })).not.toThrow();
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
			runNativeCommands(context(), commands, { cwd: directory, jobs: 2 }),
		).not.toThrow();
	});
});

test.each([1, 2])(
	"runs each native command in its own directory with %i jobs",
	(jobs) => {
		inDirectory((first) => {
			inDirectory((second) => {
				runNativeCommands(
					context(),
					[
						{ ...shell("printf first > result"), cwd: first },
						{ ...shell("printf second > result"), cwd: second },
					],
					{ jobs },
				);
				expect(readFileSync(path.join(first, "result"), "utf8")).toBe("first");
				expect(readFileSync(path.join(second, "result"), "utf8")).toBe("second");
			});
		});
	},
);

test.each([
	[1, 1],
	[1, 2],
	[2, 1],
	[2, 2],
] as const)(
	"large output on descriptor %i does not interrupt queued commands with %i jobs",
	(fd, jobs) => {
		inDirectory((directory) => {
			runNativeCommands(
				context(),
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
				{ cwd: directory, jobs },
			);

			expect(readFileSync(path.join(directory, "completed"), "utf8")).toBe("complete");
		});
	},
);

test.each([1, 2])("large failure diagnostics preserve status with %i jobs", (jobs) => {
	const diagnostic = "diagnostic\n".repeat(128 * 1024);
	let failure: unknown;
	try {
		runNativeCommands(
			context(),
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
			{ jobs },
		);
	} catch (error) {
		failure = error;
	}
	expect(failure).toMatchObject({ status: 7 });
	const stderr = (failure as { stderr: Buffer }).stderr;
	expect(Buffer.isBuffer(stderr)).toBe(true);
	expect(stderr.equals(Buffer.from(diagnostic))).toBe(true);
});

test("runs every command once with nothing but the commands on PATH", () => {
	inDirectory((directory) => {
		const commands = Array.from({ length: 12 }, (_, index) =>
			shell(`set -C; : > ran-${index}`),
		);

		runNativeCommands(context(), commands, { cwd: directory, jobs: 4 });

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

function sharedSlotContext(slots: string): NativeBuildContext {
	return context({
		MAL_BUILD_JOBS: "1",
		MAL_SHARED_BUILD_JOBS: "1",
		MAL_SHARED_BUILD_SLOTS: slots,
	});
}

test("a batch adds a job for each shared slot that is free and returns it", () => {
	inDirectory((directory) => {
		const slots = mkdtempSync(path.join(directory, "slots-"));
		for (const run of ["first", "second"]) {
			const work = mkdtempSync(path.join(directory, `${run}-`));
			runNativeCommands(sharedSlotContext(slots), overlapProbe(), {
				cwd: work,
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

		runNativeCommands(sharedSlotContext(slots), overlapProbe(), {
			cwd: work,
		});

		expect(readdirSync(work)).toContain("serial");
		expect(readdirSync(slots)).toEqual(["slot-0"]);
	});
});

test("a background command runs while its caller works and reports when it ends", () => {
	inDirectory((directory) => {
		// The command finishes only once the caller has written the marker.
		const command = startNativeCommand(
			context(),
			"/bin/sh",
			[
				"-c",
				`i=0; while [ ! -e marker ]; do i=$((i + 1)); [ "$i" -gt 1000 ] && exit 1; /bin/sleep 0.01; done; : > done`,
			],
			{ cwd: directory },
		);
		closeSync(openSync(path.join(directory, "marker"), "w"));

		command.wait();

		expect(readdirSync(directory)).toContain("done");
	});
});

test("a failing background command reports its status and diagnostics", () => {
	const command = startNativeCommand(context(), "/bin/sh", [
		"-c",
		"printf 'broken input' >&2; exit 5",
	]);

	expect(() => command.wait()).toThrow(/failed \(5\)[\s\S]*broken input/);
});

test("a background command completes with an error when its wrapper cannot deliver an exit status", () => {
	inDirectory((directory) => {
		const source = `
import { startNativeCommand } from ${JSON.stringify(new URL("../src/native-command.ts", import.meta.url).href)};
const command = startNativeCommand(${JSON.stringify(context())}, process.execPath, [
	"-e", 'process.kill(process.ppid, "SIGKILL"); setTimeout(() => console.error("tool finished"), 50)'
]);
command.wait();
`;
		const result = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
			encoding: "utf8",
			env: { ...process.env, TMPDIR: directory },
			timeout: 3_000,
			killSignal: "SIGKILL",
		});
		expect(result.status, result.error?.message).toBe(1);
		expect(result.stderr).toMatch(/missing exit status[\s\S]*tool finished/);
	});
});

test("does not execute a small-stack fixture when the stack limit cannot be set", ({
	skip,
}) => {
	const probe = spawnSync(
		"/bin/sh",
		["-c", "ulimit -s 960 || exit 77; (ulimit -s 1024) && exit 77; exit 0"],
		{ encoding: "utf8" },
	);
	if (probe.status === 77)
		skip("the host cannot impose a hard stack limit below 1024 KiB");
	expect(probe.status, probe.error?.message).toBe(0);

	inDirectory((directory) => {
		const binary = path.join(directory, "fixture");
		writeExecutableFixture(binary, "#!/bin/sh\necho 'fixture started'\n");
		const result = spawnSync(
			"/bin/sh",
			["-c", 'ulimit -s 960 || exit 77; exec "$1"', "sh", onSmallStack(binary)],
			{
				encoding: "utf8",
			},
		);
		expect(result.error).toBeUndefined();
		expect(result.status).not.toBeNull();
		expect(result.status).toBeGreaterThan(0);
		expect(result.status).not.toBe(77);
		expect(result.status).toBeLessThan(126);
		expect(result.stdout).not.toContain("fixture started");
	});
});

test("a failed command's message starts with its errors, not with the warnings before them", () => {
	let message: string | undefined;
	try {
		runNativeCommand(context(), process.execPath, [
			"-e",
			'console.error("a.c:1:2: warning: first\\n" + "b.c:3:4: fatal error: second"); process.exit(1)',
		]);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		message = error.message;
	}
	const diagnostics = message
		?.split(/\r?\n/)
		.filter((line) => /\b[ab]\.c:\d+:\d+:/.test(line));
	expect(diagnostics?.[0]).toMatch(/\bb\.c:3:4:\s*fatal error: second/);
});
