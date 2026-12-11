import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/web-writable-stream-erroring.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-web-writable-stream-erroring-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("WHATWG WritableStream erroring state", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `web-writable-stream-erroring-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])("matches Node when %s", (variant) => {
		expect(runToStdout(binaries[variant]!)).toBe(expected);
	});

	it("keeps pending abort requests reachable under GC stress", () => {
		expect(runToStdout(binaries.compiled!, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
			expected,
		);
	});
});
