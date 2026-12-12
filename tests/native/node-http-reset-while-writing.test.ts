import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";

// The order in which a reset reaches a socket's read and queued write is the platform's:
// epoll reports both in one event, which Node reads first, and the write callbacks
// fixture pins what that reports.
describe.runIf(process.platform === "darwin")(
	"a peer reset while writes are queued",
	() => {
		const fixture = "tests/local/node-http-reset-while-writing.mjs";
		const outDir = mkdtempSync(join(tmpdir(), "mal-node-http-reset-while-writing-"));
		afterAll(() => rmSync(outDir, { recursive: true, force: true }));
		let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
		let expected: string;
		beforeAll(() => {
			expected = execFileSync(process.execPath, [fixture], {
				encoding: "utf8",
				timeout: 30000,
			});
			pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "node-http-reset-while-writing",
				mainFile: HOST_MAIN,
				outDir,
			});
		});
		it.each(["compiled", "interpreted"] as const)(
			"fails the queued write from the write as Node does with %s execution",
			(backend) => {
				expect(runToStdout(pair[backend], { timeoutMs: 30000 })).toBe(expected);
			},
		);
	},
);
