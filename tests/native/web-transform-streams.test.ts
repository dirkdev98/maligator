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

const fixture = "tests/local/web-transform-streams.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-web-transform-streams-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("WHATWG TransformStream, text and compression streams", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `web-transform-streams-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])("matches Node when %s", (variant) => {
		expect(runToStdout(binaries[variant]!)).toBe(expected);
	});

	it("keeps stream state reachable under GC stress", () => {
		expect(runToStdout(binaries.compiled!, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
			expected,
		);
	});
});
