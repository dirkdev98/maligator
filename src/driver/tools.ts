import { spawnSync } from "node:child_process";
import * as path from "node:path";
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
	const name = path.basename(tool);
	if (FORBIDDEN_TOOLS.has(name) || /^(clang|gcc)-\d+$/.test(name)) {
		throw new Error(
			`refusing to launch ${name}: application builds never compile or assemble`,
		);
	}
	const startMs = trace.now();
	const result = spawnSync(tool, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	trace.launches.push({
		purpose,
		argv: [tool, ...args],
		startMs,
		durationMs: trace.now() - startMs,
		status: result.status,
	});
	trace.count("toolLaunches");
	if (result.error) throw result.error;
	return { status: result.status, stdout: result.stdout, stderr: result.stderr };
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
		ok: tools.every((tool) => tool === "ld" || tool === "xcrun"),
		tools,
	};
}
