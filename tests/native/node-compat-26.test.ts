import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/node-compat-26.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-compat-26-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("Node 26 compatibility APIs", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		for (const compiled of [true, false]) {
			binaries[compiled ? "compiled" : "interpreted"] = buildNativeBinary({
				fixture,
				name: `node-compat-26-${compiled ? "compiled" : "interpreted"}`,
				mainFile: HOST_MAIN,
				outDir,
				compiled,
			});
		}
	}, 600_000);

	it.each(["compiled", "interpreted"])("matches Node when %s", (variant) => {
		expect(runToStdout(binaries[variant]!)).toBe(expected);
	});

	it.runIf(process.platform === "linux")(
		"reports the constrained memory of a process with a finite data limit",
		() => {
			const withLimit = (...command: Array<string>) =>
				execFileSync(
					"sh",
					["-c", 'ulimit -d 2097152 && exec "$@"', "memory-limit", ...command],
					{
						encoding: "utf8",
						timeout: 60_000,
					},
				).match(/^memory \["number",(\d+)\]$/m)?.[1];
			const reference = withLimit(process.execPath, fixture);
			const bytes = Number(reference);
			expect(bytes).toBeGreaterThan(0);
			expect(bytes).toBeLessThanOrEqual(2 ** 31);
			for (const binary of Object.values(binaries))
				expect(withLimit(binary)).toBe(reference);
		},
	);
});
