import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	scaledNativeRunTimeoutMs,
} from "../../src/test-harness.ts";

const fixture = "tests/local/process-stdin.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-process-stdin-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

/**
 * What the program's stdin carries: chunks, with a number as a pause in milliseconds
 * between writes. A pipe ends after the last chunk, an open pipe stays open until the
 * program exits, and a file holds the chunks.
 */
interface Input {
	readonly stdin: "pipe" | "open-pipe" | "file";
	readonly chunks: ReadonlyArray<string | Uint8Array | number>;
}

interface Outcome {
	readonly stdout: string;
	readonly status: number | null;
}

const text = "café 😀\nline two\r\nlast line without newline";
const pipe = (...chunks: Input["chunks"]): Input => ({ stdin: "pipe", chunks });
const openPipe = (...chunks: Input["chunks"]): Input => ({ stdin: "open-pipe", chunks });

let inputFiles = 0;
function inputFile(chunks: Input["chunks"]): string {
	const file = path.join(outDir, `stdin-${inputFiles++}.txt`);
	writeFileSync(
		file,
		Buffer.concat(
			chunks.flatMap((chunk) => (typeof chunk === "number" ? [] : [Buffer.from(chunk)])),
		),
	);
	return file;
}

async function runWithStdin(
	command: string,
	args: ReadonlyArray<string>,
	input: Input,
): Promise<Outcome> {
	const fd = input.stdin === "file" ? openSync(inputFile(input.chunks), "r") : undefined;
	const child = spawn(command, args, { stdio: [fd ?? "pipe", "pipe", "inherit"] });
	if (fd !== undefined) closeSync(fd);
	// A program may stop reading before the last chunk arrives.
	child.stdin?.on("error", () => {});
	let stdout = "";
	child.stdout!.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
	const closed = once(child, "close") as Promise<[number | null]>;
	const deadline = setTimeout(
		() => child.kill("SIGKILL"),
		scaledNativeRunTimeoutMs(10_000),
	);
	try {
		if (child.stdin !== null) {
			for (const chunk of input.chunks) {
				if (typeof chunk === "number") await sleep(chunk);
				else child.stdin.write(chunk);
			}
			if (input.stdin === "pipe") child.stdin.end();
		}
		const [status] = await closed;
		return { stdout, status };
	} finally {
		clearTimeout(deadline);
		child.stdin?.destroy();
	}
}

const cases: ReadonlyArray<readonly [string, string, Input]> = [
	[
		"decodes multi-byte characters split across chunks",
		"data-utf8",
		pipe(
			Buffer.from("caf\xc3", "latin1"),
			50,
			Buffer.from("\xa9 \xf0\x9f", "latin1"),
			50,
			Buffer.from("\x98\x80!\n", "latin1"),
		),
	],
	["ends once without data on an empty pipe", "data-utf8", pipe()],
	[
		"reads a regular file and ends without closing it",
		"data-utf8",
		{ stdin: "file", chunks: [text] },
	],
	["resumes reading after an idle pause", "pause-resume", pipe("one\n", 100, "two\n")],
	["reads on readable", "readable", pipe("one\n", 30, "two\n")],
	["pipes into a Writable", "pipe", pipe(text)],
	["iterates chunks with for await", "async-iterator", pipe("one\n", 30, "two\n")],
	["feeds readline line and close events", "readline-events", pipe(text)],
	[
		"feeds readline async iteration",
		"readline-iterator",
		pipe("one\n", 30, "two\r\nthree"),
	],
	[
		"exits with stdin open when the program never reads it",
		"touch-only",
		openPipe("first\n"),
	],
	["exits once paused while stdin stays open", "pause-exits", openPipe("first\n")],
	["exits once destroyed while stdin stays open", "destroy-exits", openPipe("first\n")],
];

describe.each(["compiled", "interpreted"])("process.stdin when %s", (variant) => {
	let executable: string;
	let leadingArgs: ReadonlyArray<string>;

	beforeAll(() => {
		const binary = buildNativeBinary({
			fixture,
			name: `process-stdin-${variant}`,
			mainFile: HOST_MAIN,
			outDir,
			compiled: variant === "compiled",
		});
		({ executable, args: leadingArgs } = resolveHarnessExecutionInvocation(binary));
	}, 600_000);

	it.each(cases)("%s like Node", async (_name, scenario, input) => {
		const expected = await runWithStdin(process.execPath, [fixture, scenario], input);
		expect(await runWithStdin(executable, [...leadingArgs, scenario], input)).toEqual(
			expected,
		);
	});
});
