import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("matches Node for callbacks that capture variables", () => {
	const fixture = "tests/local/captured-callback-inlining.js";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-callback-inlining-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-callback-inlining",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it.each(["mjs", "cjs"])(
	"matches Node for Array callbacks passed by their declaration's binding in .%s",
	(extension) => {
		const fixture = `tests/local/declared-array-callbacks.${extension}`;
		const expected = nodeReferenceOutput([fixture]);
		const outDir = mkdtempSync(join(tmpdir(), "mal-declared-array-callbacks-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `declared-array-callbacks-${extension}`,
				config: resolveBuildConfig({
					engine: { primordials: "locked", eval: false, realms: false },
				}),
				outDir,
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(
					expected,
				);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	600_000,
);

it("preserves activation-sensitive CommonJS helpers across strict callers", () => {
	const fixture = "tests/local/captured-callback-inlining.cjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-cjs-callback-inlining-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "cjs-callback-inlining",
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
});

it("follows a replaceable callback binding to whichever closure it holds", () => {
	const fixture = "tests/local/guarded-closure-callbacks.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-guarded-closure-callbacks-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "guarded-closure-callbacks",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("calls whichever closure an array element holds", () => {
	const fixture = "tests/local/guarded-closure-element-calls.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-guarded-closure-element-calls-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "guarded-closure-element-calls",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("publishes captured loop writes to observers, handlers and suspended closures", () => {
	const fixture = "tests/local/captured-loop-promotion.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-loop-promotion-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-loop-promotion",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("returns the captured entry value from a loop without iterations", () => {
	const fixture = "tests/local/captured-loop-zero-trip.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-loop-zero-trip-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-loop-zero-trip",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("keeps captured writes of every iteration when a loop exits early", () => {
	const fixture = "tests/local/captured-loop-side-exits.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-loop-side-exits-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-loop-side-exits",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		expect(runToStdout(pair.compiled)).toBe(expected);
		expect(runToStdout(pair.interpreted)).toBe(expected);
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("keeps captured writes in loops that update many variables", () => {
	const fixture = "tests/local/captured-loop-many-cells.mjs";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-captured-loop-many-cells-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "captured-loop-many-cells",
			config: resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			}),
			outDir,
		});
		expect(runToStdout(pair.compiled)).toBe(expected);
		expect(runToStdout(pair.interpreted)).toBe(expected);
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);
