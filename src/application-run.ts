import { spawn } from "node:child_process";
import { flushCompileCache } from "node:module";
import * as tty from "node:tty";
import { buildApplication } from "./application-build.ts";
import type { ApplicationBuildContext } from "./application-build.ts";
import { CommandProducers } from "./asset-producers.ts";
import type { RunCommand } from "./cli.ts";
import { atProcessEnd, pendingSignalsHandled } from "./process-scratch.ts";

/** How a program that ran as a child ended. */
export interface ProgramExit {
	readonly status: number | null;
	readonly signal: NodeJS.Signals | null;
}

/**
 * Compiles the application and becomes it, so the caller's process is the application:
 * its id, signals, terminal and exit status need nobody in between. The process id also
 * keeps the program in the cache until it exits. `release` gives up what the command
 * holds, which no exit listener would do afterwards.
 *
 * Returns only when this process has to stay, because a watch producer runs beside the
 * application.
 */
export async function runApplication(
	request: ApplicationBuildContext & { readonly command: RunCommand },
	release: () => void,
): Promise<ProgramExit> {
	const producers = new CommandProducers("run", request.report);
	try {
		const program = await buildApplication({ ...request, assetProducers: producers });
		await pendingSignalsHandled();
		release();
		const { programArgs } = request.command;
		if (!producers.watching) {
			await new Promise<void>((resolve) => {
				process.stderr.write("", () => resolve());
			});
			// Node writes it as a process exits, which this one never does.
			flushCompileCache();
			return process.execve!(program, [program, ...programArgs]);
		}
		return await runChild(program, programArgs);
	} finally {
		await producers.close();
	}
}

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

async function runChild(
	program: string,
	args: ReadonlyArray<string>,
): Promise<ProgramExit> {
	const child = spawn(program, args, { stdio: "inherit" });
	const ended = atProcessEnd(() => child.kill());
	const forward = (signal: NodeJS.Signals) => {
		// The terminal sends Ctrl-C to the program too, which must not get it twice.
		if (signal !== "SIGINT" || !tty.isatty(0)) child.kill(signal);
	};
	for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);
	try {
		return await new Promise<ProgramExit>((resolve, reject) => {
			child.once("error", reject);
			child.once("exit", (status, signal) => resolve({ status, signal }));
		});
	} finally {
		ended();
		for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
	}
}
