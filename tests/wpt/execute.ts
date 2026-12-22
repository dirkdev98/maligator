import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { CompilerUnavailableError } from "../../src/compiler-unavailable.ts";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";
import {
	classifyWptResults,
	createWptExecutionEnvironment,
	createWptProgram,
	parseWptOutput,
} from "./harness.ts";
import type {
	WptBackend,
	WptClassification,
	WptExecutionKey,
	WptExpectation,
	WptHarnessResult,
	WptManifestEntry,
	WptPinnedTest,
	WptSubtestResult,
} from "./harness.ts";
import { withWptServer } from "./server.ts";

const PROCESS_TIMEOUT_MS = 120_000;
const OUTPUT_LIMIT_BYTES = 16 * 1024 * 1024;

export interface WptProcessResult {
	exitStatus: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	error: string | null;
	stdout: string;
	stderr: string;
}

export interface WptExecutionReport extends WptExecutionKey {
	target: "server-main";
	harness: WptHarnessResult;
	process: WptProcessResult;
	terminalStatus?: "TIMEOUT" | "CRASH";
	results: Array<WptSubtestResult>;
	verdicts: Array<WptClassification>;
	missingExpectations: Array<WptExpectation>;
}

/** Rejects a backend this compiler has no product for, before a run starts. */
export function assertWptBackendAvailable(backend: WptBackend): void {
	if (backend === "wire")
		throw new CompilerUnavailableError(
			"the WPT wire backend",
			"use --backend interpreted for the portable image",
		);
}

/** Builds one variant with the application compiler and returns its executable. */
export function buildWptTest(
	entry: WptManifestEntry,
	pinned: WptPinnedTest,
	options: {
		variant: string;
		backend: WptBackend;
		directory: string;
		subtestTimeoutMs?: number;
	},
): string {
	assertWptBackendAvailable(options.backend);
	mkdirSync(options.directory, { recursive: true });
	const fixture = path.join(options.directory, "test.js");
	writeFileSync(
		fixture,
		createWptProgram(entry, pinned, options.variant, options.subtestTimeoutMs),
	);
	return buildNativeBinary({
		fixture,
		name: `wpt-${options.backend}`,
		mainFile: HOST_MAIN,
		outDir: options.directory,
		compiled: options.backend === "compiled",
	});
}

function executeBinary(
	binary: string,
	env: NodeJS.ProcessEnv,
	timeout: number,
): Promise<WptProcessResult> {
	const { executable, args } = resolveHarnessExecutionInvocation(binary);
	return new Promise((resolve) => {
		execFile(
			executable,
			args,
			{ env, encoding: "utf8", timeout, maxBuffer: OUTPUT_LIMIT_BYTES },
			(error, stdout, stderr) => {
				resolve({
					exitStatus:
						error === null ? 0 : typeof error.code === "number" ? error.code : null,
					signal: error?.signal ?? null,
					timedOut: error?.killed === true && error.code === null,
					error: typeof error?.code === "string" ? error.message : null,
					stdout,
					stderr,
				});
			},
		);
	});
}

function harnessError(path: string, message: string): WptHarnessResult {
	return { path, status: "ERROR", total: 0, message };
}

/** The report of an execution whose program could not be built. */
export function failedWptBuild(
	execution: WptExecutionKey,
	error: unknown,
	expectations: Array<WptExpectation>,
): WptExecutionReport {
	const message = error instanceof Error ? error.message : String(error);
	return {
		...execution,
		target: "server-main",
		harness: harnessError(execution.path, `build failed: ${message}`),
		process: {
			exitStatus: null,
			signal: null,
			timedOut: false,
			error: message,
			stdout: "",
			stderr: "",
		},
		results: [],
		verdicts: [],
		missingExpectations: expectations,
	};
}

/** Runs a built variant in one mode and judges its subtests. */
export async function runWptTest(
	binary: string,
	entry: WptManifestEntry,
	pinned: WptPinnedTest,
	execution: WptExecutionKey,
	options: {
		environment: NodeJS.ProcessEnv;
		expectations: Array<WptExpectation>;
		processTimeoutMs?: number;
	},
): Promise<WptExecutionReport> {
	const env = createWptExecutionEnvironment(options.environment, execution.mode);
	const timeout = options.processTimeoutMs ?? PROCESS_TIMEOUT_MS;
	const { result: child, missingHandlers } = entry.server
		? await withWptServer(entry, pinned, (origin) =>
				executeBinary(binary, { ...env, MAL_WPT_ORIGIN: origin }, timeout),
			)
		: { result: await executeBinary(binary, env, timeout), missingHandlers: [] };
	const terminalStatus = child.timedOut
		? "TIMEOUT"
		: child.exitStatus === 0
			? undefined
			: "CRASH";
	let parsed: ReturnType<typeof parseWptOutput>;
	try {
		parsed = parseWptOutput(child.stdout, execution, terminalStatus);
	} catch (error) {
		parsed = {
			subtests: [],
			harness: harnessError(
				entry.path,
				`malformed harness transport: ${error instanceof Error ? error.message : String(error)}`,
			),
		};
	}
	if (missingHandlers.length > 0) {
		parsed.harness.status = "ERROR";
		parsed.harness.message = `unimplemented WPT fixture handlers: ${missingHandlers.join(", ")}`;
	}
	const classified = classifyWptResults(parsed.subtests, options.expectations);
	return {
		...execution,
		target: "server-main",
		harness: parsed.harness,
		process: child,
		...(terminalStatus === undefined ? {} : { terminalStatus }),
		results: parsed.subtests,
		verdicts: classified.results,
		missingExpectations: classified.missing,
	};
}
