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

const fixture = "tests/local/node-stream-construct-options.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-stream-construct-options-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("node:stream construction", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = execFileSync(process.execPath, [fixture], { encoding: "utf8" });
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `node-stream-construct-options-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
				realmsEnabled: false,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])(
		"matches Node's fields and hooks when %s",
		(variant) => {
			expect(runToStdout(binaries[variant]!)).toBe(expected);
			expect(runToStdout(binaries[variant]!, { env: STRESS_ENV })).toBe(expected);
		},
	);
});
