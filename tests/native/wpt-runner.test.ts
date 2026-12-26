import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWptTest, runWptSelection, runWptTest } from "../wpt/execute.ts";
import type { WptProgram } from "../wpt/execute.ts";
import { parseWptMetadata } from "../wpt/harness.ts";
import type { WptExecutionKey, WptManifestEntry, WptPinnedTest } from "../wpt/harness.ts";

const directories: Array<string> = [];

afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function buildDirectory(): string {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-wpt-runner-"));
	directories.push(directory);
	return directory;
}

function wptProgram(
	name: string,
	source: string,
	options: {
		backend?: "compiled" | "interpreted";
		server?: true;
	} = {},
): WptProgram {
	const metadata = parseWptMetadata(source);
	const entry: WptManifestEntry = {
		path: `runner/${name}.any.js`,
		sha256: "",
		target: "server-main",
		modes: ["normal"],
		metadata: metadata.declarations,
		includes: [],
		...(options.server && { server: true }),
	};
	const pinned: WptPinnedTest = { source, metadata, includes: [] };
	return {
		entry,
		pinned,
		variant: "",
		backend: options.backend ?? "interpreted",
		modes: ["normal"],
	};
}

async function runWptSource(
	source: string,
	options: {
		backend?: "compiled" | "interpreted";
		server?: true;
		subtestTimeoutMs?: number;
		processTimeoutMs?: number;
	} = {},
) {
	const { entry, pinned, variant, backend } = wptProgram("example", source, options);
	const execution: WptExecutionKey = {
		path: entry.path,
		variant,
		backend,
		mode: "normal",
	};
	const binary = await buildWptTest(entry, pinned, {
		variant,
		backend,
		directory: buildDirectory(),
		subtestTimeoutMs: options.subtestTimeoutMs,
	});
	return runWptTest(binary, entry, pinned, execution, {
		environment: process.env,
		expectations: [],
		processTimeoutMs: options.processTimeoutMs,
	});
}

describe("WPT runner", () => {
	it("reports programs in manifest order when the later program finishes first", async () => {
		const first = wptProgram("first", `test(() => {}, "passes");`);
		const second = { ...wptProgram("second", ""), variant: "?undeclared" };
		const completed: Array<string> = [];
		const report = await runWptSelection([first, second], {
			workers: 2,
			policy: "complete",
			buildRoot: buildDirectory(),
			environment: process.env,
			expectationsFor: () => [],
			onExecution: ({ path }) => completed.push(path),
		});

		expect(completed).toEqual([second.entry.path, first.entry.path]);
		expect(report.executions.map(({ path }) => path)).toEqual([
			first.entry.path,
			second.entry.path,
		]);
	});

	it("stops starting programs on bail and returns the serial report prefix", async () => {
		const first = { ...wptProgram("first", ""), variant: "?undeclared" };
		const active = wptProgram("active", `test(() => {}, "passes");`);
		const queued = wptProgram("queued", `test(() => {}, "passes");`);
		const started: Array<string> = [];
		const report = await runWptSelection([first, active, queued], {
			workers: 2,
			policy: "bail",
			buildRoot: buildDirectory(),
			environment: process.env,
			expectationsFor: () => [],
			onBuild: ({ entry }) => started.push(entry.path),
		});

		expect(started).toEqual([first.entry.path, active.entry.path]);
		expect(report.aborted).toBe(true);
		expect(report.executions.map(({ path }) => path)).toEqual([first.entry.path]);
	});

	it("reports a failed build in every requested mode under complete policy", async () => {
		const program = wptProgram("invalid", "const = ;");
		program.modes.push("gc-stress");
		const report = await runWptSelection([program], {
			workers: 1,
			policy: "complete",
			buildRoot: buildDirectory(),
			environment: process.env,
			expectationsFor: () => [],
		});

		expect(report.executions.map(({ mode, harness }) => ({ mode, harness }))).toEqual(
			program.modes.map((mode) => ({
				mode,
				harness: {
					path: program.entry.path,
					status: "ERROR",
					total: 0,
					message: expect.stringContaining("build failed:") as string,
				},
			})),
		);
	});

	it.each(["compiled", "interpreted"] as const)(
		"reports passing, failing and hanging subtests from the %s product",
		async (backend) => {
			const report = await runWptSource(
				`test(() => assert_equals(new URL("/b", "https://a.test/").href, "https://a.test/b"), "passes");
				test(() => assert_equals(1, 2), "fails");
				async_test(() => {}, "hangs");`,
				{ backend, subtestTimeoutMs: 50 },
			);

			expect(report).toMatchObject({
				backend,
				harness: { status: "OK" },
				verdicts: [
					{ subtest: "passes", status: "PASS", verdict: "EXPECTED" },
					{ subtest: "fails", status: "FAIL", verdict: "UNEXPECTED" },
					{ subtest: "hangs", status: "TIMEOUT", verdict: "UNEXPECTED" },
				],
			});
		},
	);

	it("kills a program that blocks and blames the running subtest", async () => {
		const report = await runWptSource(`test(() => { for (;;); }, "blocks");`, {
			processTimeoutMs: 1000,
		});

		expect(report).toMatchObject({
			terminalStatus: "TIMEOUT",
			harness: { status: "ERROR" },
			verdicts: [{ subtest: "blocks", status: "TIMEOUT", verdict: "UNEXPECTED" }],
		});
	});

	it("reports a program that exits during a subtest as a crash", async () => {
		const report = await runWptSource(`test(() => process.exit(3), "exits");`);

		expect(report).toMatchObject({
			terminalStatus: "CRASH",
			process: { exitStatus: 3 },
			harness: { status: "ERROR" },
			verdicts: [{ subtest: "exits", status: "CRASH", verdict: "UNEXPECTED" }],
		});
	});

	it("fails a passing test that asks for a server fixture nobody serves", async () => {
		const report = await runWptSource(
			`promise_test(async () => { await fetch("/fetch/api/resources/unknown.py"); }, "fetches");`,
			{ server: true },
		);

		expect(report.harness).toMatchObject({
			status: "ERROR",
			message: expect.stringContaining("/fetch/api/resources/unknown.py") as string,
		});
	});
});
