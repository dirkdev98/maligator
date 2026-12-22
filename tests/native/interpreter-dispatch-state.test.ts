import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	buildNativeBinary,
	runToStdout,
	scaledNativeRunTimeoutMs,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/interpreter-dispatch-state.js";
const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-interpreter-dispatch-state-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const hostGcEnv = { MAL_HOST_GC: "1" };

describe("localized interpreter dispatch state", () => {
	let expected: string;
	let binaries: Array<string>;

	beforeAll(() => {
		expected = nodeReferenceOutput([fixture]);
		binaries = [true, false].map((compiled) =>
			buildNativeBinary({
				fixture,
				name: `interpreter-dispatch-state-${compiled ? "compiled" : "interpreted"}`,
				compiled,
				outDir,
				evalEnabled: true,
			}),
		);
	}, 600_000);

	it("preserves leaf semantics, control flow, exceptions, reentry, and suspension", () => {
		for (const binary of binaries) {
			expect(runToStdout(binary, { env: hostGcEnv, timeoutMs: 60_000 })).toBe(expected);
		}
	});

	it.each(["compiled", "interpreted"] as const)(
		"keeps state canonical at GC-stress boundaries in %s mode",
		(mode) => {
			expect(
				runToStdout(binaries[mode === "compiled" ? 0 : 1]!, {
					env: { ...hostGcEnv, ...STRESS_ENV },
					timeoutMs: 60_000,
				}),
			).toBe(expected);
		},
		scaledNativeRunTimeoutMs(60_000, { ...process.env, ...STRESS_ENV }) + 1000,
	);
});
