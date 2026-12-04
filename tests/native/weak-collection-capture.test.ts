import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const fixture = "tests/local/weak-collection-capture.js";
const PATCH: NodeJS.ProcessEnv = { WEAK_CAPTURE_PATCH: "1" };

function nodeOutput(env: NodeJS.ProcessEnv = {}): string {
	return execFileSync(process.execPath, ["--expose-gc", fixture], {
		encoding: "utf8",
		env: { ...process.env, ...env },
	});
}

describe("weak collection calls at sites of unproven receivers", () => {
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-weak-collection-capture-"));
	let mutable: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let locked: ReturnType<typeof buildBackendPairFromOneProgramImage>;

	beforeAll(() => {
		mutable = buildBackendPairFromOneProgramImage({
			fixture,
			name: "weak-collection-capture-mutable",
			outDir,
		});
		locked = buildBackendPairFromOneProgramImage({
			fixture,
			name: "weak-collection-capture-locked",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "locked" } }),
		});
	}, 600_000);
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it("matches Node across receivers, keys and replaced or deleted methods", () => {
		const expected = nodeOutput(PATCH);
		for (const binary of [mutable.compiled, mutable.interpreted])
			expect(runToStdout(binary, { env: PATCH })).toBe(expected);
	});

	it("matches Node with locked primordials", () => {
		const expected = nodeOutput();
		for (const binary of [locked.compiled, locked.interpreted])
			expect(runToStdout(binary)).toBe(expected);
	});

	it("matches Node while keys die in their tables under GC stress and forced collections", () => {
		const expected = nodeOutput(PATCH);
		const environments = [
			{ ...PATCH, ...STRESS_ENV },
			{ ...PATCH, MAL_HOST_GC: "1" },
		];
		for (const env of environments)
			for (const binary of [mutable.compiled, mutable.interpreted])
				expect(runToStdout(binary, { env })).toBe(expected);
	});
});
