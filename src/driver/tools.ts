import { spawn, spawnSync } from "node:child_process";
import * as path from "node:path";
import { LINKER_EXECUTABLE } from "../linker-release.ts";
import { atProcessEnd } from "../process-scratch.ts";
import type { Trace } from "./trace.ts";

/**
 * Every external process an application build starts goes through `launch`, which
 * records its argv. The build then proves from that log that it compiled no C and
 * started no compiler driver, assembler or runtime build.
 */

const FORBIDDEN_TOOLS = new Set([
	"cc",
	"c++",
	"clang",
	"clang++",
	"gcc",
	"g++",
	"as",
	"llvm-mc",
	"cargo",
	"rustc",
	"zig",
	"make",
	"cmake",
	"ninja",
]);

export interface LaunchResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

export function launch(
	trace: Trace,
	purpose: string,
	tool: string,
	args: ReadonlyArray<string>,
): LaunchResult {
	refuseCompilers(tool);
	const startMs = trace.now();
	const result = spawnSync(tool, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	logLaunch(trace, purpose, [tool, ...args], startMs, result.status);
	if (result.error) throw result.error;
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** `launch` for a tool the build overlaps with its own work, such as the linker. */
export function launchAsync(
	trace: Trace,
	purpose: string,
	tool: string,
	args: ReadonlyArray<string>,
): Promise<LaunchResult> {
	refuseCompilers(tool);
	const startMs = trace.now();
	return new Promise((resolve, reject) => {
		const child = spawn(tool, args, { stdio: ["ignore", "pipe", "pipe"] });
		const ended = atProcessEnd(() => child.kill());
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
		child.on("error", (error) => {
			ended();
			reject(error);
		});
		child.on("close", (status) => {
			ended();
			logLaunch(trace, purpose, [tool, ...args], startMs, status);
			resolve({ status, stdout, stderr });
		});
	});
}

function refuseCompilers(tool: string): void {
	const name = path.basename(tool);
	if (FORBIDDEN_TOOLS.has(name) || /^(clang|gcc)-\d+$/.test(name)) {
		throw new Error(
			`refusing to launch ${name}: application builds never compile or assemble`,
		);
	}
}

function logLaunch(
	trace: Trace,
	purpose: string,
	argv: Array<string>,
	startMs: number,
	status: number | null,
): void {
	trace.launches.push({
		purpose,
		argv,
		startMs,
		durationMs: trace.now() - startMs,
		status,
	});
	trace.count("toolLaunches");
}

/** True when the launch log holds only the tools an application build may use. */
export function launchLogIsToolFree(
	launches: ReadonlyArray<{ argv: ReadonlyArray<string> }>,
): {
	readonly ok: boolean;
	readonly tools: ReadonlyArray<string>;
} {
	const tools = launches.map((entry) => path.basename(entry.argv[0] ?? ""));
	return {
		ok: tools.every((tool) => tool === LINKER_EXECUTABLE),
		tools,
	};
}
