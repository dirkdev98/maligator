import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("preserves scalar Math coercion, errors and signed zeros through number guards", () => {
	const fixture = "tests/local/guarded-math-number.mjs";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-guarded-math-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "guarded-math-number",
			outDir,
			config: resolveBuildConfig({}),
		});
		expect(runToStdout(interpreted)).toBe(expected);
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);

it("runs patched and unpatched mutable Math callees through the callee guard", () => {
	const fixture = "tests/local/open-math-guard.mjs";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-open-math-guard-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "open-math-guard",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		});
		expect(runToStdout(interpreted)).toBe(expected);
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);

it("keeps a mutable Math result feeding one operator exact", () => {
	const fixture = "tests/local/fused-math-result.mjs";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-fused-math-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "fused-math-result",
			outDir,
			config: resolveBuildConfig({ engine: { primordials: "mutable" } }),
		});
		expect(runToStdout(interpreted)).toBe(expected);
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);

it.each(["locked", "mutable"] as const)(
	"keeps console dispatch mutable without a Math guess with %s primordials",
	(primordials) => {
		const fixture = "tests/local/console-callee-collision.mjs";
		const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-console-callee-"));
		try {
			const expected = nodeReferenceOutput(["--expose-gc", fixture]);
			const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `console-callee-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
			for (const binary of [compiled, interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	300_000,
);

it("preserves generic observations through integer fusion fallbacks", () => {
	const fixture = "tests/local/truncating-integer-fallback.mjs";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-integer-fallback-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "integer-fallback",
			outDir,
		});
		expect(runToStdout(interpreted)).toBe(expected);
		expect(runToStdout(compiled)).toBe(expected);
		expect(runToStdout(compiled, { env: STRESS_ENV })).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);

it("gives exp and log2 the results of Node where a precise math library has no choice", () => {
	const fixture = "tests/local/exact-math-library.mjs";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-exact-math-"));
	try {
		const expected = nodeReferenceOutput([fixture]);
		const { compiled, interpreted } = buildBackendPairFromOneProgramImage({
			fixture,
			name: "exact-math-library",
			outDir,
			config: resolveBuildConfig({}),
		});
		expect(runToStdout(interpreted)).toBe(expected);
		expect(runToStdout(compiled)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 300_000);
