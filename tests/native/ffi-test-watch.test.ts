import { spawn } from "node:child_process";
import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const repository = path.resolve(import.meta.dirname, "../..");
const fixture = path.join(repository, "tests/fixtures/ffi-test-watch");

function watch(
	project: string,
	environment: NodeJS.ProcessEnv = {},
	options: Array<string> = [],
) {
	return supervise(
		project,
		["test", "--watch", "--status", ...options, "tests"],
		environment,
	);
}

/** Runs a command that stays until it is stopped, in a process group of its own. */
function supervise(
	project: string,
	command: Array<string>,
	environment: NodeJS.ProcessEnv = {},
) {
	const child = spawn(
		process.execPath,
		[path.join(repository, "src/index.ts"), ...command],
		{
			cwd: project,
			detached: process.platform !== "win32",
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, ...environment, MAL_GC_VERIFY: "1", MAL_GC_AT_EXIT: "1" },
		},
	);
	const streams = { stdout: "", stderr: "" };
	const output = () => `stdout:\n${streams.stdout}\nstderr:\n${streams.stderr}`;
	const listeners = new Set<() => void>();
	const append = (stream: keyof typeof streams, chunk: string) => {
		streams[stream] += chunk;
		for (const listener of listeners) listener();
	};
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => append("stdout", chunk));
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => append("stderr", chunk));
	let stopped = false;
	const closed = new Promise<number | null>((resolve) => {
		child.once("close", (code) => {
			stopped = true;
			for (const listener of listeners) listener();
			resolve(code);
		});
	});
	return {
		get stdout() {
			return streams.stdout;
		},
		get stderr() {
			return streams.stderr;
		},
		get output() {
			return output();
		},
		async until(
			predicate: (output: Readonly<typeof streams>) => boolean,
			timeout = 120_000,
		): Promise<void> {
			if (predicate(streams)) return;
			await new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					listeners.delete(check);
					reject(
						new Error(
							`maligator ${command[0]} did not reach its next state:\n${output()}`,
						),
					);
				}, timeout);
				const check = () => {
					const reached = predicate(streams);
					if (!reached && !stopped) return;
					clearTimeout(timer);
					listeners.delete(check);
					if (reached) resolve();
					else reject(new Error(`maligator ${command[0]} exited early:\n${output()}`));
				};
				listeners.add(check);
				check();
			});
		},
		async stop(signal: NodeJS.Signals = "SIGTERM") {
			if (!stopped) {
				if (process.platform !== "win32" && child.pid !== undefined)
					process.kill(-child.pid, signal);
				else child.kill(signal);
			}
			const deadline = setTimeout(() => child.kill("SIGKILL"), 40_000);
			try {
				return await closed;
			} finally {
				clearTimeout(deadline);
			}
		},
	};
}

function passes(output: string): number {
	return [...output.matchAll(/Test watch generation \d+: passed\n/g)].length;
}

/** The process of each test executable that called `watch_report`. */
function processes(output: string): Array<number> {
	return [...output.matchAll(/ffi watch pid (\d+)\n/g)].map((match) => Number(match[1]));
}

describe("C libraries in test watch", () => {
	it("delivers a large diagnostic and recovers on the next edit", async () => {
		const project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-large-diagnostic-"));
		cpSync(fixture, project, { recursive: true });
		const testFile = path.join(project, "tests/native.test.ts");
		const messageLength = 17 * 1024 * 1024;
		writeFileSync(
			testFile,
			`import { watch_value } from "maligator:ffi/watch";
import { expect, test } from "maligator:test";
test("large diagnostic", () => {
	expect(watch_value()).toBe(1);
	throw new Error("DIAGNOSTIC_BEGIN" + "x".repeat(${messageLength}) + "DIAGNOSTIC_END");
});\n`,
		);
		const session = watch(project);
		try {
			await session.until(({ stdout }) => stdout.includes("DIAGNOSTIC_END"));
			const begin = session.stdout.indexOf("DIAGNOSTIC_BEGIN");
			expect(begin).toBeGreaterThanOrEqual(0);
			const start = begin + "DIAGNOSTIC_BEGIN".length;
			expect(session.stdout.indexOf("DIAGNOSTIC_END", start) - start).toBe(messageLength);
			writeFileSync(
				testFile,
				`import { watch_value } from "maligator:ffi/watch";
import { expect, test } from "maligator:test";
test("recovered diagnostic", () => expect(watch_value()).toBe(1));\n`,
			);
			await session.until(({ stderr }) => passes(stderr) >= 1);
			expect(await session.stop(), "stopped cleanly").toBe(0);
		} finally {
			await session.stop();
			rmSync(project, { recursive: true, force: true });
		}
	}, 300_000);
	it("gives each isolated test file its own C state", async () => {
		const project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-test-watch-isolates-"));
		cpSync(fixture, project, { recursive: true });
		const tests = path.join(project, "tests");
		cpSync(path.join(tests, "native.test.ts"), path.join(tests, "other.test.ts"));
		const session = watch(project, {}, ["--isolate", "--concurrency", "2"]);
		try {
			await session.until(({ stderr }) => passes(stderr) >= 1);
			expect(new Set(processes(session.stderr)).size).toBe(2);
			expect(await session.stop(), session.output).toBe(0);
		} finally {
			await session.stop();
			rmSync(project, { recursive: true, force: true });
		}
	}, 300_000);
	it("rebuilds after an implementation-only header changes", async () => {
		const project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-test-watch-private-"));
		cpSync(fixture, project, { recursive: true });
		const source = path.join(project, "native/watch.c");
		writeFileSync(
			source,
			`#include "private.h"\n${readFileSync(source, "utf8").replace("return WATCH_VALUE;", "return WATCH_PRIVATE_VALUE;")}`,
		);
		const header = path.join(project, "native/private.h");
		writeFileSync(header, "#define WATCH_PRIVATE_VALUE 1\n");
		const session = watch(project);
		try {
			await session.until(({ stderr }) => passes(stderr) >= 1);
			writeFileSync(header, "#define WATCH_PRIVATE_VALUE 2\n");
			await session.until(({ stderr }) => stderr.includes("ffi watch value 2\n"));
			const testFile = path.join(project, "tests/native.test.ts");
			writeFileSync(
				testFile,
				readFileSync(testFile, "utf8").replace(
					"expect(watch_value()).toBe(1)",
					"expect(watch_value()).toBe(2)",
				),
			);
			await session.until(({ stderr }) => passes(stderr) >= 2);
			expect(await session.stop(), session.output).toBe(0);
		} finally {
			await session.stop();
			rmSync(project, { recursive: true, force: true });
		}
	}, 300_000);
	it("observes a new nested header in a pkg-config include path", async () => {
		const project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-test-watch-search-"));
		const external = mkdtempSync(
			path.join(os.tmpdir(), "mal-ffi-test-watch-search-library-"),
		);
		cpSync(fixture, project, { recursive: true });
		const early = path.join(external, "early");
		const late = path.join(external, "late");
		for (const directory of [early, late])
			mkdirSync(path.join(directory, "pkg"), { recursive: true });
		writeFileSync(path.join(late, "pkg/value.h"), "#define WATCH_VALUE 1\n");
		const header = path.join(project, "native/watch.h");
		writeFileSync(
			header,
			readFileSync(header, "utf8").replace(
				"#define WATCH_VALUE 1",
				"#include <pkg/value.h>",
			),
		);
		writeFileSync(
			path.join(project, "watch.ffi.ts"),
			`export default ${JSON.stringify({ headers: ["watch.h"], find: [{ pkgConfig: "watch-fixture", includeDirs: ["native"], sources: ["native/watch.c"] }] })};\n`,
		);
		writeFileSync(
			path.join(project, "maligator.build.ts"),
			`export default ${JSON.stringify({ ffi: { watch: { contract: "watch.ffi.ts", link: "static" } } })};\n`,
		);
		const pkgConfig = path.join(external, "pkg-config");
		writeFileSync(
			pkgConfig,
			`#!/bin/sh\ncase "$1" in\n--modversion) printf '%s\\n' '1.0';;\n--cflags) printf '%s\\n' '-I${early} -I${late}';;\n*) printf '\\n';;\nesac\n`,
		);
		chmodSync(pkgConfig, 0o755);
		const session = watch(project, { PKG_CONFIG: pkgConfig });
		try {
			await session.until(({ stderr }) => passes(stderr) >= 1);
			writeFileSync(path.join(early, "pkg/value.h"), "#define WATCH_VALUE 2\n");
			await session.until(({ stderr }) => stderr.includes("ffi watch value 2\n"));
			const testFile = path.join(project, "tests/native.test.ts");
			writeFileSync(
				testFile,
				readFileSync(testFile, "utf8").replace(
					"expect(watch_value()).toBe(1)",
					"expect(watch_value()).toBe(2)",
				),
			);
			await session.until(({ stderr }) => passes(stderr) >= 2);
			expect(await session.stop(), session.output).toBe(0);
		} finally {
			await session.stop();
			rmSync(project, { recursive: true, force: true });
			rmSync(external, { recursive: true, force: true });
		}
	}, 300_000);
	it("starts C state over on every rerun and rebuilds after C source edits", async () => {
		const project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-test-watch-"));
		cpSync(fixture, project, { recursive: true });
		const session = watch(project);
		try {
			await session.until(({ stderr }) => passes(stderr) >= 1);
			const testFile = path.join(project, "tests/native.test.ts");
			const initial = readFileSync(testFile, "utf8");
			writeFileSync(testFile, `${initial}\nvoid 1;\n`);
			await session.until(({ stderr }) => passes(stderr) >= 2);
			const source = path.join(project, "native/watch.c");
			writeFileSync(
				source,
				readFileSync(source, "utf8").replace(
					"return WATCH_VALUE;",
					"return WATCH_VALUE + 10;",
				),
			);
			writeFileSync(
				testFile,
				initial.replace(
					"expect(watch_value()).toBe(1)",
					"expect(watch_value()).toBe(11)",
				),
			);
			await session.until(({ stderr }) => passes(stderr) >= 3);
			expect(await session.stop("SIGINT"), session.output).toBe(0);
		} finally {
			await session.stop();
			rmSync(project, { recursive: true, force: true });
		}
	}, 300_000);
	it("reports a crash in C and recovers on the next edit", async () => {
		const project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-test-watch-crash-"));
		cpSync(fixture, project, { recursive: true });
		const source = path.join(project, "native/watch.c");
		const valid = readFileSync(source, "utf8");
		writeFileSync(
			source,
			`#include <signal.h>\n${valid.replace("return ++counter;", "raise(SIGKILL); return 0;")}`,
		);
		const session = watch(project);
		try {
			// The report goes to stdout and the status to stderr, so either can arrive first.
			await session.until(
				({ stdout, stderr }) =>
					stdout.includes("test executable exited with signal SIGKILL") &&
					stderr.includes("Test watch generation 1: failed\n"),
			);
			writeFileSync(source, valid);
			await session.until(({ stderr }) => passes(stderr) >= 1);
			expect(await session.stop(), session.output).toBe(0);
		} finally {
			await session.stop();
			rmSync(project, { recursive: true, force: true });
		}
	}, 300_000);
	it("leaves no test process behind when stopped during a C call", async () => {
		const project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-test-watch-stop-"));
		cpSync(fixture, project, { recursive: true });
		const source = path.join(project, "native/watch.c");
		writeFileSync(
			source,
			readFileSync(source, "utf8").replace("return ++counter;", "for (;;) pause();"),
		);
		const session = watch(project);
		try {
			await session.until(({ stderr }) => stderr.includes("ffi watch value 1\n"));
			const [pid] = processes(session.stderr);
			expect(() => process.kill(pid!, 0)).not.toThrow();
			expect(await session.stop(), session.output).toBe(0);
			expect(() => process.kill(pid!, 0)).toThrow("ESRCH");
		} finally {
			await session.stop();
			rmSync(project, { recursive: true, force: true });
		}
	}, 300_000);
	it("recovers after an external header fails to compile", async () => {
		const project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-test-watch-external-"));
		const external = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-test-watch-library-"));
		cpSync(fixture, project, { recursive: true });
		cpSync(path.join(fixture, "native"), external, { recursive: true });
		const header = path.join(external, "watch.h");
		const valid = readFileSync(header, "utf8");
		writeFileSync(header, `${valid}\nthis is invalid C;\n`);
		writeFileSync(
			path.join(project, "maligator.build.ts"),
			`export default ${JSON.stringify({ ffi: { watch: { contract: "watch.ffi.ts", find: { includeDirs: [external], sources: [path.join(external, "watch.c")] } } } })};\n`,
		);
		const session = watch(project);
		try {
			await session.until(({ stderr }) =>
				stderr.includes("library headers do not compile"),
			);
			writeFileSync(header, valid);
			await session.until(({ stderr }) => passes(stderr) >= 1);
			expect(await session.stop(), session.output).toBe(0);
		} finally {
			await session.stop();
			rmSync(project, { recursive: true, force: true });
			rmSync(external, { recursive: true, force: true });
		}
	}, 300_000);
});

it("rebuilds and restarts a development program when its C library changes", async () => {
	const project = mkdtempSync(path.join(os.tmpdir(), "mal-ffi-dev-"));
	cpSync(fixture, project, { recursive: true });
	const source = path.join(project, "native/watch.c");
	const header = path.join(project, "native/watch.h");
	const replace = (file: string, from: string, to: string) =>
		writeFileSync(file, readFileSync(file, "utf8").replace(from, to));
	writeFileSync(
		path.join(project, "main.mjs"),
		`import { watch_value } from "maligator:ffi/watch";
console.log("value", watch_value());
setInterval(() => {}, 60_000);\n`,
	);
	const session = supervise(project, ["dev", "main.mjs", "--status"]);
	try {
		await session.until(({ stdout }) => stdout.includes("value 1\n"));
		replace(source, "return WATCH_VALUE;", "return WATCH_VALUE + 10;");
		await session.until(({ stdout }) => stdout.includes("value 11\n"));
		replace(header, "int watch_value(void);", "int watch_value(void;");
		await session.until(({ stderr }) => stderr.includes("build failed"));
		replace(header, "int watch_value(void;", "int watch_value(void);");
		replace(header, "WATCH_VALUE 1", "WATCH_VALUE 2");
		await session.until(({ stdout }) => stdout.includes("value 12\n"));
		expect(await session.stop(), "stopped cleanly").toBe(0);
	} finally {
		await session.stop();
		rmSync(project, { recursive: true, force: true });
	}
});
