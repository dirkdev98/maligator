import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-console.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-console-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("node:console Console class", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `node-console-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])("matches Node when %s", (variant) => {
		expect(runToStdout(binaries[variant]!)).toBe(expected);
	});
});

it("formats multiple console arguments with Node's JSON substitution", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/node-console-json.mjs",
		name: "node-console-json",
		outDir,
		config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
		production: true,
	});
	expect(runToStdout(binary, { env: { MAL_TEST_CONSOLE_VALUE: "ok" } })).toBe(
		'value: {"value":"ok"}\n',
	);
}, 120_000);

/**
 * Runs a command with a nonblocking pipe as standard output (1) or error (2) and starts
 * reading only once that pipe is full. A shell can't make its pipes nonblocking, and
 * `spawn()` of Node clears the flag in the child.
 */
const LATE_READER = `
	use Fcntl; use POSIX ();
	my $descriptor = shift;
	pipe(my $read, my $write);
	fcntl($write, F_SETFL, fcntl($write, F_GETFL, 0) | O_NONBLOCK);
	my $child = fork();
	if (!$child) {
		open(my $null, ">", "/dev/null");
		POSIX::dup2(fileno($null), 3 - $descriptor);
		POSIX::dup2(fileno($write), $descriptor);
		exec @ARGV;
	}
	close $write;
	select(undef, undef, undef, 0.3);
	print while <$read>;
	waitpid($child, 0);
	exit($? >> 8);
`;

function outputOfLateReader(descriptor: 1 | 2, command: Array<string>): string {
	const { status, stdout, stderr } = spawnSync(
		"perl",
		["-e", LATE_READER, String(descriptor), ...command],
		{ encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000 },
	);
	expect(status, stderr).toBe(0);
	return stdout;
}

it.each([
	["a program with node:process", "node-output-nonblocking"],
	["a program with console alone", "node-output-nonblocking-plain"],
])("writes all output of %s to a full nonblocking pipe", (_title, name) => {
	const source = `tests/local/${name}.mjs`;
	const { executable, args } = resolveHarnessExecutionInvocation(
		buildNativeBinary({ fixture: source, name, outDir }),
	);
	for (const descriptor of [1, 2] as const) {
		const expected = outputOfLateReader(descriptor, [process.execPath, source]);
		expect(expected).toContain("end of ");
		// Compared as a condition: a difference would print half a megabyte.
		expect(outputOfLateReader(descriptor, [executable, ...args]) === expected).toBe(true);
	}
});
