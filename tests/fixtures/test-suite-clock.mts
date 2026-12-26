import childProcess from "node:child_process";
import { writeFileSync, writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { mock } from "node:test";

const encodedStages = process.env.MAL_TEST_SUITE_FAKE_STAGES;
if (encodedStages === undefined) throw new Error("missing test-suite stage scenario");
const stages = JSON.parse(encodedStages) as Array<{
	durationMs: number;
	status: number;
	output?: string;
}>;
let now = Date.now();
let index = 0;
const execFileSync = childProcess.execFileSync;
mock.method(
	childProcess,
	"execFileSync",
	(
		command: string,
		args: Array<string>,
		options: childProcess.ExecFileSyncOptionsWithStringEncoding,
	) => {
		if ((command === "cc" || command === "rustc") && args[0] === "--version")
			return `${command} fixture version\n`;
		return execFileSync(command, args, options);
	},
);
mock.method(Date, "now", () => now);
mock.method(
	childProcess,
	"spawnSync",
	(
		_command: string,
		_args: ReadonlyArray<string>,
		options: childProcess.SpawnSyncOptions,
	) => {
		const stage = stages[index++];
		if (stage === undefined) throw new Error("unexpected test-suite stage");
		if (stage.output !== undefined) {
			const stderr = Array.isArray(options.stdio) ? options.stdio[2] : options.stdio;
			if (typeof stderr === "number") writeSync(stderr, stage.output);
			else process.stderr.write(stage.output);
		}
		now += stage.durationMs;
		if (index === 1 && process.env.MAL_TEST_SUITE_SOURCE_CHANGE === "1") {
			writeFileSync(path.join(process.cwd(), "input.ts"), "export const value = 2;\n");
		}
		return {
			pid: process.pid,
			output: [],
			stdout: Buffer.alloc(0),
			stderr: Buffer.alloc(0),
			status: stage.status,
			signal: null,
		};
	},
);
syncBuiltinESMExports();
