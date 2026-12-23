import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	buildNativeBinary,
	HOST_MAIN,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
const fixture = "tests/local/number-record-layouts.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-number-layouts-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("numeric records across alternate shapes", () => {
	it.each(["mutable", "locked"] as const)(
		"preserves slot identity through alternate shapes, generalization and fallback with %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `number-layouts-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { primordials, eval: false, realms: false },
				}),
			});
			for (const mode of [
				"update",
				"grown",
				"readonly",
				"callable",
				"inherited",
				"fallback",
			]) {
				const env = {
					NUMBER_LAYOUT_MODE: mode,
					MAL_PRIMORDIALS: primordials,
					MAL_HOST_GC: "1",
				};
				const expected = nodeReferenceOutput(["--expose-gc", fixture], {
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

it("reads a shared prototype's number after the receiver grows", () => {
	const entry = "tests/local/number-record-read-cache.mjs";
	const env = {
		...process.env,
		NUMBER_LAYOUT_TAIL: "11",
	};
	const expected = nodeReferenceOutput([entry], { env });
	const binary = buildNativeBinary({
		fixture: entry,
		name: "number-record-read-cache",
		outDir,
		mainFile: HOST_MAIN,
		production: true,
		config: resolveBuildConfig({
			engine: { primordials: "locked", eval: false, realms: false },
		}),
	});
	const invocation = resolveHarnessExecutionInvocation(binary);
	const result = spawnSync(invocation.executable, invocation.args, {
		encoding: "utf8",
		env,
	});
	expect(result.status, result.stderr).toBe(0);
	expect(result.stdout).toBe(expected);
});
