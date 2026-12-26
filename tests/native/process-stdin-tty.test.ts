import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

const fixture = "tests/local/process-stdin-tty.mjs";
const yamlCli = "node_modules/yaml/bin.mjs";
const ptySession = "tests/helpers/pty-session.py";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-process-stdin-tty-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const ptyAvailable = spawnSync("python3", [ptySession, "--probe"]).status === 0;

/** What the pty harness types, waits for or signals, in order. */
type Step =
	| { readonly expect: string }
	| { readonly send: string }
	| { readonly sleep: number }
	| { readonly signal: "SIGINT" | "SIGTERM" };

interface Session {
	readonly output: string;
	readonly status: number | null;
	readonly signal: string | null;
	readonly timedOut: boolean;
	readonly modeRestored: boolean;
}

interface Scenario {
	readonly args: ReadonlyArray<string>;
	readonly steps?: ReadonlyArray<Step>;
	/** An uncaught exception prints a stack trace that differs between engines. */
	readonly ignoreOutput?: boolean;
}

const ESC = "\u001b";
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";

async function runOnTerminal(
	command: ReadonlyArray<string>,
	steps: ReadonlyArray<Step> = [],
): Promise<Session> {
	const session = { command, steps, timeoutMs: scaledNativeRunTimeoutMs(6000) };
	const { stdout } = await promisify(execFile)("python3", [
		ptySession,
		JSON.stringify(session),
	]);
	const result = JSON.parse(stdout) as Session;
	return {
		output: result.output,
		status: result.status,
		signal: result.signal,
		timedOut: result.timedOut,
		modeRestored: result.modeRestored,
	};
}

function comparable(session: Session, scenario: Scenario): Partial<Session> {
	if (!scenario.ignoreOutput) return session;
	const { output: _output, ...rest } = session;
	return rest;
}

const fixtureCases: ReadonlyArray<readonly [string, Scenario]> = [
	["is a raw-capable tty.ReadStream", { args: ["shape"] }],
	["exits after setEncoding without reading", { args: ["set-encoding-only"] }],
	[
		"delivers typed lines and ends on Ctrl-D",
		{
			args: ["lines"],
			steps: [
				{ expect: "ready" },
				{ send: "one\n" },
				{ expect: 'data "one' },
				{ send: "café two\n" },
				{ expect: 'data "caf' },
				{ send: CTRL_D },
			],
		},
	],
	[
		"feeds readline until Ctrl-D ends a partial line",
		{
			args: ["readline-lines"],
			steps: [
				{ expect: "ready" },
				{ send: "one\n" },
				{ expect: 'line "one' },
				{ send: "two" },
				{ sleep: 50 },
				{ send: CTRL_D },
				{ sleep: 50 },
				{ send: CTRL_D },
			],
		},
	],
	[
		"exits once paused from a data listener",
		{ args: ["pause-exits"], steps: [{ expect: "ready" }, { send: "one\n" }] },
	],
	["exits while unreferenced", { args: ["unref-exits"] }],
	[
		"delivers Ctrl-C as a keypress in raw mode",
		{
			args: ["raw-keys"],
			steps: [
				{ expect: "ready" },
				{ send: "x" },
				{ expect: "keypress" },
				{ send: `${ESC}[A` },
				{ expect: "up" },
				{ send: CTRL_C },
			],
		},
	],
	[
		"times out a lone Escape and exits once the shortcuts close",
		{
			args: ["shortcuts"],
			steps: [
				{ expect: "ready" },
				{ send: ESC },
				{ expect: "escape" },
				{ send: `${ESC}[1;5C` },
				{ expect: "right" },
				{ send: "Qé" },
				{ expect: "é" },
				{ send: "q" },
			],
		},
	],
	[
		"restores the terminal mode when SIGINT ends a raw-mode program",
		{ args: ["raw-until-signal"], steps: [{ expect: "ready" }, { signal: "SIGINT" }] },
	],
	[
		"restores the terminal mode when SIGTERM ends a raw-mode program",
		{ args: ["raw-until-signal"], steps: [{ expect: "ready" }, { signal: "SIGTERM" }] },
	],
	[
		"restores the terminal mode after an uncaught exception in raw mode",
		{ args: ["raw-then-throw"], ignoreOutput: true },
	],
];

const nodeSessions = new Map<Scenario, Session>();

async function nodeSession(scenario: Scenario): Promise<Session> {
	const cached = nodeSessions.get(scenario);
	if (cached !== undefined) return cached;
	const session = await runOnTerminal(
		[process.execPath, fixture, ...scenario.args],
		scenario.steps,
	);
	expect(session.timedOut, session.output).toBe(false);
	nodeSessions.set(scenario, session);
	return session;
}

describe.skipIf(!ptyAvailable).each(["compiled", "interpreted"])(
	"process.stdin on a terminal when %s",
	(variant) => {
		let command: ReadonlyArray<string>;

		beforeAll(() => {
			const binary = buildNativeBinary({
				fixture,
				name: `process-stdin-tty-${variant}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled: variant === "compiled",
			});
			const { executable, args } = resolveHarnessExecutionInvocation(binary);
			command = [executable, ...args];
		}, 600_000);

		it.each(fixtureCases)("%s like Node", async (_name, scenario) => {
			const expected = await nodeSession(scenario);
			const actual = await runOnTerminal([...command, ...scenario.args], scenario.steps);
			expect(comparable(actual, scenario)).toEqual(comparable(expected, scenario));
		});
	},
);

const yamlCases: ReadonlyArray<readonly [string, Scenario]> = [
	["prints its help", { args: ["--help"] }],
	[
		"converts a typed document to JSON",
		{
			args: ["--json"],
			steps: [
				{ sleep: 300 },
				{ send: "a: 1\n" },
				{ send: 'b: [x, "y"]\n' },
				{ sleep: 100 },
				{ send: CTRL_D },
			],
		},
	],
];

describe.skipIf(!ptyAvailable)("the yaml CLI on a terminal", () => {
	let command: ReadonlyArray<string>;

	beforeAll(() => {
		const binary = buildNativeBinary({
			fixture: yamlCli,
			name: "yaml-cli-tty",
			mainFile: HOST_MAIN,
			outDir,
		});
		const { executable, args } = resolveHarnessExecutionInvocation(binary);
		command = [executable, ...args];
	}, 600_000);

	it.each(yamlCases)("%s like Node", async (_name, scenario) => {
		const expected = await runOnTerminal(
			[process.execPath, yamlCli, ...scenario.args],
			scenario.steps,
		);
		expect(await runOnTerminal([...command, ...scenario.args], scenario.steps)).toEqual(
			expected,
		);
	});
});
