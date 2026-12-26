import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { describePrimitiveOperations } from "../helpers/primitive-operation-cases.ts";

// The runtime string length limit, `MAL_STRING_MAX_CODE_UNITS` in runtime/src/heap_string.h.
const MAX_STRING_CODE_UNITS = 2 ** 31 - 1;

describe("primitive operation differential", () => {
	describePrimitiveOperations("locked");

	it("preserves caught over-limit String concatenation even for discarded results", () => {
		const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-string-concat-errors-"));
		try {
			const fixture = path.join(outDir, "concat-errors.mjs");
			writeFileSync(
				fixture,
				`
function used(a,b) { const left=String(a),right=String(b); try { return (left+right).length; } catch(error) { return error.name; } }
function discarded(a,b) { const left=String(a),right=String(b); try { left+right; return 'miss'; } catch(error) { return error.name; } }
globalThis.used=used; globalThis.discarded=discarded;
const short='x'.repeat(1024), long='x'.repeat(${Math.floor(MAX_STRING_CODE_UNITS / 2) + 1});
console.log(used(short,short),discarded(short,short));
console.log(used(long,long),discarded(long,long));
`,
			);
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "string-concat-errors",
				config: resolveBuildConfig({ engine: { primordials: "locked" } }),
				outDir,
			});
			for (const binary of [pair.compiled, pair.interpreted])
				for (const env of [{}, STRESS_ENV])
					expect(runToStdout(binary, { env, timeoutMs: 60_000 })).toBe(
						"2048 miss\nRangeError RangeError\n",
					);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	}, 600_000);
	it.each(["locked", "mutable"] as const)(
		"releases discarded Boolean inputs across suspension with %s primordials",
		(primordials) => {
			const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-boolean-wrapper-lifetime-"));
			try {
				const pair = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/boolean-wrapper-lifetime.mjs",
					name: "boolean-wrapper-lifetime",
					config: resolveBuildConfig({
						engine: { primordials, eval: false, realms: false },
					}),
					mainFile: HOST_MAIN,
					outDir,
				});
				for (const binary of [pair.compiled, pair.interpreted])
					for (const env of [{}, STRESS_ENV])
						expect(runToStdout(binary, { env: { ...env, MAL_HOST_GC: "1" } })).toBe(
							"boolean wrapper lifetime PASS\n",
						);
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
		600_000,
	);
	it("keeps the embedded compiler independent of replaced user globals", () => {
		const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-eval-replaced-globals-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture: "tests/local/eval-replaced-globals.mjs",
				name: "eval-globals",
				// The default mutable/eval profile shares the prewarmed compiler runtime.
				outDir,
				evalEnabled: true,
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe("eval replaced globals passed\n");
				// The embedded compiler reaches many safepoints per source expression.
				expect(
					runToStdout(binary, {
						env: { MAL_GC_STRESS: "1000", MAL_GC_VERIFY: "1" },
						timeoutMs: 60_000,
					}),
				).toBe("eval replaced globals passed\n");
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	}, 600_000);
	it("preserves locked global writes under GC stress without optional features", () => {
		const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-locked-global-bindings-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture: "tests/local/locked-global-bindings.mjs",
				name: "bindings",
				config: resolveBuildConfig({
					engine: { primordials: "locked", eval: false, realms: false },
				}),
				outDir,
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe("locked global bindings passed\n");
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(
					"locked global bindings passed\n",
				);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	}, 600_000);
	it.each([false, true])(
		"preserves guarded Boolean calls and callee mutations with realms=%s",
		(realms) => {
			const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-boolean-guards-"));
			try {
				const pair = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/guarded-boolean-calls.mjs",
					name: "guards",
					config: resolveBuildConfig({
						engine: { primordials: "mutable", realms },
					}),
					outDir,
				});
				for (const binary of [pair.compiled, pair.interpreted]) {
					expect(runToStdout(binary)).toBe("boolean guards passed\n");
					expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
						"boolean guards passed\n",
					);
				}
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
		600_000,
	);
	it.each([false, true])(
		"preserves SameValue guards, argument effects and fallback roots with realms=%s",
		(realms) => {
			const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-same-value-guards-"));
			try {
				const pair = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/guarded-same-value.mjs",
					name: "guards",
					config: resolveBuildConfig({ engine: { primordials: "mutable", realms } }),
					outDir,
					nativeStackRoots: "precise",
				});
				for (const binary of [pair.compiled, pair.interpreted])
					for (const env of [{}, { ...STRESS_ENV, MAL_HOST_GC: "1" }])
						expect(runToStdout(binary, { env })).toBe("same value guards passed\n");
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
		600_000,
	);
	it.each([false, true])(
		"preserves guarded Number predicates and noncoercing arguments with realms=%s",
		(realms) => {
			const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-predicate-guards-"));
			try {
				const pair = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/guarded-number-predicates.mjs",
					name: "guards",
					config: resolveBuildConfig({ engine: { primordials: "mutable", realms } }),
					outDir,
				});
				for (const binary of [pair.compiled, pair.interpreted]) {
					expect(runToStdout(binary)).toBe("number predicate guards passed\n");
					expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
						"number predicate guards passed\n",
					);
				}
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
		600_000,
	);
	it.each([false, true])(
		"preserves guarded number formatting and callee mutations with realms=%s",
		(realms) => {
			const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-number-guards-"));
			try {
				const pair = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/guarded-number-format.mjs",
					name: "guards",
					config: resolveBuildConfig({ engine: { primordials: "mutable", realms } }),
					outDir,
				});
				for (const binary of [pair.compiled, pair.interpreted]) {
					expect(runToStdout(binary)).toBe("number formatting guards passed\n");
					expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
						"number formatting guards passed\n",
					);
				}
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
		600_000,
	);
	it.each([false, true])(
		"preserves locale case effects and prepared parameters with Intl=%s",
		(enabled) => {
			const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-static-locale-"));
			try {
				const pair = buildBackendPairFromOneProgramImage({
					fixture: "tests/local/static-string-locale.mjs",
					name: "locale",
					config: resolveBuildConfig({
						engine: { primordials: "locked", intl: { enabled } },
					}),
					outDir,
				});
				for (const binary of [pair.compiled, pair.interpreted])
					expect(runToStdout(binary, { env: { ...STRESS_ENV, MAL_HOST_GC: "1" } })).toBe(
						"locale cases passed\n",
					);
			} finally {
				rmSync(outDir, { recursive: true, force: true });
			}
		},
		600_000,
	);

	it("matches constant radix spellings to the target formatter across all bases and binary64 extremes", () => {
		const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-static-radix-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture: "tests/local/static-number-radix.mjs",
				name: "radix",
				config: resolveBuildConfig({ engine: { primordials: "locked" } }),
				outDir,
			});
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe("target radix cases passed\n");
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(
					"target radix cases passed\n",
				);
			}
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	}, 600_000);
});
