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

const fixture = "tests/local/web-byte-stream-edges.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-web-byte-stream-edges-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("byte stream BYOB requests across release, close and cancel", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `web-byte-stream-edges-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])("match Node when %s", (variant) => {
		expect(runToStdout(binaries[variant]!)).toBe(expected);
	});

	it("match Node under collection stress", () => {
		expect(runToStdout(binaries.compiled!, { env: STRESS_ENV })).toBe(expected);
	});
});
