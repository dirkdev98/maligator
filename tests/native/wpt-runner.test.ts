import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { COMPILER_UNAVAILABLE } from "../../src/compiler-unavailable.ts";
import { buildWptTest, runWptTest } from "../wpt/execute.ts";
import { parseWptMetadata } from "../wpt/harness.ts";
import type { WptExecutionKey, WptManifestEntry, WptPinnedTest } from "../wpt/harness.ts";

const directories: Array<string> = [];

afterEach(() => {
	for (const directory of directories.splice(0))
		rmSync(directory, { recursive: true, force: true });
});

function runWptSource(
	source: string,
	options: {
		backend?: "compiled" | "interpreted";
		server?: true;
		subtestTimeoutMs?: number;
		processTimeoutMs?: number;
	} = {},
) {
	const metadata = parseWptMetadata(source);
	const entry: WptManifestEntry = {
		path: "runner/example.any.js",
		sha256: "",
		target: "server-main",
		modes: ["normal"],
		metadata: metadata.declarations,
		includes: [],
		...(options.server && { server: true }),
	};
	const pinned: WptPinnedTest = { source, metadata, includes: [] };
	const execution: WptExecutionKey = {
		path: entry.path,
		variant: "",
		backend: options.backend ?? "interpreted",
		mode: "normal",
	};
	const directory = mkdtempSync(path.join(tmpdir(), "mal-wpt-runner-"));
	directories.push(directory);
	const binary = buildWptTest(entry, pinned, {
		variant: "",
		backend: execution.backend,
		directory,
		subtestTimeoutMs: options.subtestTimeoutMs,
	});
	return runWptTest(binary, entry, pinned, execution, {
		environment: process.env,
		expectations: [],
		processTimeoutMs: options.processTimeoutMs,
	});
}

describe("WPT runner", () => {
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

	it("rejects the wire backend, which has no product", () => {
		const { status, stderr } = spawnSync(
			process.execPath,
			["scripts/wpt.ts", "--test", "url/url-tojson.any.js", "--backend", "wire"],
			{ encoding: "utf8" },
		);

		expect(status).not.toBe(0);
		expect(stderr).toContain(COMPILER_UNAVAILABLE);
	});
});
