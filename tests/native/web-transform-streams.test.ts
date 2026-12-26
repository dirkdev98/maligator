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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/web-transform-streams.mjs";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-web-transform-streams-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("WHATWG TransformStream, text and compression streams", () => {
	let expected: string;
	const binaries: Record<string, string> = {};

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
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

	it("inflates a compressed chunk only as fast as it is read", () => {
		const binary = buildNativeBinary({
			fixture: "tests/local/decompression-stream-bomb.mjs",
			name: "decompression-stream-bomb",
			mainFile: HOST_MAIN,
			outDir,
			compiled: true,
		});
		// Inflating the 128 MiB of zeros in one step grows by all of it before the read.
		const output = runToStdout(binary);
		const measurement = /^RSS delta MiB (-?\d+)\n$/.exec(output);
		if (measurement === null) throw new Error(`Missing RSS measurement in ${output}`);
		expect(Number(measurement[1])).toBeLessThan(16);
	}, 600_000);
});
