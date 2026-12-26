import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	buildNativeBinary,
	resolveHarnessExecutionInvocation,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const cancellationFixture = "tests/local/node-dns-cancel.mjs";
// The four held UDP requests occupy the pool until cancellation frees a worker.
const cancellationEnvironment = { UV_THREADPOOL_SIZE: "4" };

function expectOutput(
	binary: string,
	stdout: string,
	environment: NodeJS.ProcessEnv = {},
): void {
	const invocation = resolveHarnessExecutionInvocation(binary);
	for (const env of [{}, STRESS_ENV]) {
		const result = spawnSync(invocation.executable, invocation.args, {
			encoding: "utf8",
			env: { ...process.env, ...environment, ...env },
			timeout: scaledNativeRunTimeoutMs(60_000),
		});
		if (result.error !== undefined) throw result.error;
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toBe(stdout);
	}
}

for (const compiled of [true, false]) {
	describe(`node:dns record queries (compiled=${compiled})`, () => {
		let outDir: string | undefined;
		let binary: string;
		beforeAll(() => {
			outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-dns-records-"));
			binary = buildNativeBinary({
				fixture: "tests/local/node-dns-records.mjs",
				name: `node-dns-records-${compiled ? "compiled" : "interpreted"}`,
				outDir,
				compiled,
			});
		});
		afterAll(() => {
			if (outDir !== undefined) rmSync(outDir, { recursive: true, force: true });
		});
		test(`parses record answers and errors from a loopback DNS server (compiled=${compiled})`, () => {
			expectOutput(binary, "node-dns-records PASS\n");
		}, 300_000);
		test("cancels only the outstanding queries owned by the cancelled resolvers", () => {
			// Node can answer loopback PTRs from hosts before cancel() runs.
			const expected = nodeReferenceOutput(
				[cancellationFixture, "--record-cancellation-only"],
				{ env: { ...process.env, ...cancellationEnvironment } },
			);
			const cancellationBinary = buildNativeBinary({
				fixture: cancellationFixture,
				mainFile:
					process.platform === "linux"
						? "tests/native/fixtures/dns-tcp-cancel.c"
						: undefined,
				name: `node-dns-cancel-${compiled ? "compiled" : "interpreted"}`,
				outDir,
				compiled,
			});
			expectOutput(cancellationBinary, expected, cancellationEnvironment);
		}, 300_000);
	});
}

test.runIf(process.platform === "linux")(
	"finds reverse names from the default hosts file",
	() => {
		const binary = buildNativeBinary({
			fixture: "tests/local/node-dns-reverse-hosts.mjs",
			mainFile: "tests/native/fixtures/dns-reverse-hosts.c",
			name: "node-dns-reverse-hosts",
		});
		expectOutput(binary, "Reverse hosts PASS\n");
	},
	300_000,
);

test("reuses a saturated executor queue after cancellation while a different resolver still holds the worker", () => {
	const binary = buildNativeBinary({
		fixture: "tests/local/node-dns-queue.mjs",
		name: "node-dns-queue",
	});
	expectOutput(binary, "Resolver queue reuse PASS\n", { UV_THREADPOOL_SIZE: "1" });
}, 300_000);

describe.runIf(process.platform === "linux")("DNS host failures", () => {
	let outDir: string;
	let binary: string;
	beforeAll(() => {
		outDir = mkdtempSync(path.join(os.tmpdir(), "mal-dns-host-error-"));
		binary = buildNativeBinary({
			fixture: "tests/local/node-dns-poll-error.mjs",
			mainFile: "tests/local/node-dns-poll-error.c",
			name: "node-dns-host-error",
			outDir,
		});
	}, 300_000);
	afterAll(() => {
		if (outDir !== undefined) rmSync(outDir, { recursive: true, force: true });
	});

	test("reports poll errors without retrying", () => {
		expect(runToStdout(binary, { timeoutMs: 5000 })).toBe(
			"callback EIO -5\npromise EIO -5\n",
		);
	});

	test("rejects promise queries when opening the cancellation pipe fails", () => {
		expect(
			runToStdout(binary, {
				timeoutMs: 5000,
				env: { DNS_TEST_PIPE_FAILURE: "1" },
			}),
		).toBe("pipe EMFILE\n");
	});

	test("rejects promise queries when copying the server list fails", () => {
		expect(
			runToStdout(binary, {
				timeoutMs: 5000,
				env: { DNS_TEST_SNAPSHOT_FAILURE: "1" },
			}),
		).toBe("snapshot Out of memory Out of memory\n");
	});
});
