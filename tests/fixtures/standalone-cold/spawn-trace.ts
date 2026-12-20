/**
 * Test-only preload, loaded with `NODE_OPTIONS=--import=<this file>`: appends one JSON
 * line to `$MAL_TEST_SPAWN_LOG` for every process the importing thread starts, and one
 * `loaded` line per thread. Node runs `--import` modules again in every worker thread,
 * each with its own `child_process` instance, so the `loaded` lines show which threads
 * the log covers.
 *
 * Every asynchronous launcher (`spawn`, `exec`, `execFile`, `fork`) starts its child
 * through `ChildProcess.prototype.spawn`. The synchronous ones reach the native binding
 * through module-private functions, so each exported one is wrapped instead;
 * `syncBuiltinESMExports` makes named ESM imports see the wrappers.
 */
import type * as ChildProcessModule from "node:child_process";
import { appendFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { threadId } from "node:worker_threads";

export const SPAWN_LOG = "MAL_TEST_SPAWN_LOG";

export type SpawnLogEntry =
	| { readonly event: "loaded"; readonly pid: number; readonly threadId: number }
	| {
			readonly event: "start";
			readonly pid: number;
			readonly threadId: number;
			readonly api: string;
			/** The program started: the command as given, or the shell that runs it. */
			readonly file: string;
			readonly argv: ReadonlyArray<string>;
	  };

const log = process.env[SPAWN_LOG];

function append(entry: SpawnLogEntry): void {
	appendFileSync(log!, `${JSON.stringify(entry)}\n`);
}

function recordStart(api: string, file: string, argv: ReadonlyArray<string>): void {
	append({ event: "start", pid: process.pid, threadId, api, file, argv: [...argv] });
}

interface ChildSpawn {
	spawn: (
		this: unknown,
		options: { readonly file: string; readonly args: ReadonlyArray<string> },
	) => unknown;
}

type SyncLauncher = (command: string, ...rest: Array<unknown>) => unknown;

if (log !== undefined) {
	const childProcess = createRequire(import.meta.url)(
		"node:child_process",
	) as typeof ChildProcessModule;

	const prototype = childProcess.ChildProcess.prototype as unknown as ChildSpawn;
	const spawn = prototype.spawn;
	prototype.spawn = function (options) {
		recordStart("spawn", options.file, options.args);
		return spawn.call(this, options);
	};

	const launchers = childProcess as unknown as Record<string, SyncLauncher>;
	for (const api of ["spawnSync", "execFileSync", "execSync"]) {
		const original = launchers[api]!;
		launchers[api] = function (this: unknown, command, ...rest) {
			const listed = Array.isArray(rest[0]);
			const args = listed ? (rest[0] as ReadonlyArray<string>) : [];
			const options = (listed ? rest[1] : rest[0]) as { shell?: unknown } | undefined;
			const shell = api === "execSync" ? true : options?.shell;
			if (shell === undefined || shell === false)
				recordStart(api, command, [command, ...args]);
			else {
				const program = typeof shell === "string" ? shell : "/bin/sh";
				recordStart(api, program, [program, "-c", [command, ...args].join(" ")]);
			}
			return original.call(this, command, ...rest);
		};
	}
	syncBuiltinESMExports();

	append({ event: "loaded", pid: process.pid, threadId });
}
