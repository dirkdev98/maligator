import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
const fixture = "tests/local/own-slot-collections.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-own-slot-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("named own fields on builtin receivers", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves builtin named fields, internal properties and collecting fallbacks with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `own-slot-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of [
				"array",
				"typed",
				"map",
				"set",
				"date",
				"regexp",
				"promise",
				"buffer",
				"view",
				"mixed",
				"dictionary",
				"fallback",
				"detached-view",
			]) {
				const env = {
					OWN_SLOT_MODE: mode,
					MAL_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				// Detached metadata follows ECMA-262; the Node oracle still throws.
				const expected =
					mode === "detached-view"
						? '["detached view metadata"]\n'
						: nodeReferenceOutput(["--expose-gc", fixture], {
								env: { ...process.env, ...env },
								timeout: 15000,
							});
				for (const [backend, target] of [
					["compiled", pair.compiled],
					["interpreted", pair.interpreted],
				] as const) {
					const invocation = resolveHarnessExecutionInvocation(target);
					const result = spawnSync(invocation.executable, invocation.args, {
						encoding: "utf8",
						timeout: 60000,
						env: { ...process.env, ...env, ...STRESS_ENV },
					});
					const context = `${primordials} ${backend} ${mode}`;
					expect(result.status, `${context}: ${result.stderr}`).toBe(0);
					expect(result.stdout, context).toBe(expected);
				}
			}
		},
		600000,
	);
});
