import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

it("retains selected closure storage and active lexical roots through collection", () => {
	const outDir = mkdtempSync(join(tmpdir(), "mal-closure-capture-retention-"));
	try {
		const binary = buildNativeBinary({
			fixture: "tests/local/fibertest_stub.js",
			name: "closure-capture-retention",
			mainFile: "tests/fixtures/closure-capture-retention/main.c",
			config: resolveBuildConfig({ engine: { eval: false, realms: false } }),
			outDir,
		});
		expect(
			runToStdout(binary, {
				env: { MAL_GC_STRESS: "0", MAL_GC_VERIFY: "1", MAL_GC_MAJOR_EVERY: "8" },
				timeoutMs: 60_000,
			}),
		).toBe("closure-capture-retention PASS\n");
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("preserves closure cells and lexical identities across native and generic calls", () => {
	const fixture = "tests/local/closure-state-sharing.js";
	const expected = nodeReferenceOutput([fixture]);
	const outDir = mkdtempSync(join(tmpdir(), "mal-closure-state-sharing-"));
	try {
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "closure-state-sharing",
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

it.each([
	{ primordials: "locked", profile: false },
	{ primordials: "mutable", profile: false },
	{ primordials: "locked", profile: true },
] as const)(
	"preserves capture stores across collection and reentry with $primordials primordials and profiling $profile",
	({ primordials, profile }) => {
		const fixture = "tests/local/closure-capture-stores.js";
		const expected = nodeReferenceOutput(["--expose-gc", fixture]);
		const outDir = mkdtempSync(join(tmpdir(), "mal-closure-capture-stores-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "closure-capture-stores",
				mainFile: HOST_MAIN,
				nativeStackRoots: "precise",
				profileEnabled: profile,
				environment: profile ? { ...process.env, MAL_PERF_STATS: "1" } : process.env,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
				outDir,
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary, { env: { MAL_HOST_GC: "1" } })).toBe(expected);
				expect(
					runToStdout(binary, {
						env: { ...STRESS_ENV, MAL_HOST_GC: "1" },
						timeoutMs: 60_000,
					}),
				).toBe(expected);
				// A collection of the young objects sees an old owner only through its card.
				expect(
					runToStdout(binary, {
						env: {
							MAL_HOST_GC: "1",
							MAL_GC_THRESHOLD: "262144",
							MAL_GC_MAJOR_EVERY: "1000",
							MAL_GC_VERIFY: "1",
						},
					}),
				).toBe(expected);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
	600_000,
);

it("preserves observable closures across the private bridge under collection", () => {
	const fixture = "tests/local/closure-private-bridge.js";
	const expected = nodeReferenceOutput([fixture]);
	const config = resolveBuildConfig({
		engine: { primordials: "locked", eval: false, realms: false },
	});
	const outDir = mkdtempSync(join(tmpdir(), "mal-closure-private-bridge-"));
	try {
		for (const compiled of [true, false]) {
			const binary = buildNativeBinary({
				fixture: resolve(fixture),
				name: `closure-private-bridge-${compiled ? "native" : "interpreted"}`,
				config,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("preserves connected scalar calls and generic bridges across collection", () => {
	const fixture = "tests/local/connected-native-calls.js";
	const expected = nodeReferenceOutput([fixture]);
	const config = resolveBuildConfig({
		engine: { primordials: "locked", eval: false, realms: false },
	});
	const outDir = mkdtempSync(join(tmpdir(), "mal-connected-native-calls-"));
	try {
		for (const compiled of [true, false]) {
			const binary = buildNativeBinary({
				fixture: resolve(fixture),
				name: `connected-native-calls-${compiled ? "native" : "interpreted"}`,
				config,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);

it("preserves immutable capture values and cell fallbacks across collection", () => {
	const fixture = "tests/local/immutable-closure-values.js";
	const expected = nodeReferenceOutput([fixture]);
	const config = resolveBuildConfig({
		engine: { primordials: "locked", eval: false, realms: false },
	});
	const outDir = mkdtempSync(join(tmpdir(), "mal-immutable-closure-values-"));
	try {
		for (const compiled of [true, false]) {
			const binary = buildNativeBinary({
				fixture: resolve(fixture),
				name: `immutable-closure-values-${compiled ? "native" : "interpreted"}`,
				config,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 60_000 })).toBe(expected);
		}
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}, 600_000);
