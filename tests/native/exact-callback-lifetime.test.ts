import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/exact-callback-lifetime.js";
const outDir = mkdtempSync(join(tmpdir(), "mal-exact-callback-lifetime-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("exact callback contexts across runtime compilation", () => {
	const kinds = ["boxed", "reduce", "sort"] as const;
	const references = new Map<(typeof kinds)[number], string>();
	let combined: string;
	beforeAll(() => {
		for (const kind of kinds)
			references.set(
				kind,
				nodeReferenceOutput([fixture], {
					env: { ...process.env, EXACT_CALLBACK_KIND: kind, MAL_HOST_GC: "1" },
				}),
			);
		combined = nodeReferenceOutput([fixture]);
	});

	it.each(["mutable", "locked"] as const)(
		"resolves relocated function metadata under %s primordials",
		(primordials) => {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `exact-callback-lifetime-${primordials}`,
				outDir,
				mainFile: HOST_MAIN,
				config: resolveBuildConfig({
					engine: { eval: true, realms: true, primordials },
				}),
			});
			for (const kind of kinds) {
				const env = { EXACT_CALLBACK_KIND: kind, MAL_HOST_GC: "1" };
				const expected = references.get(kind);
				for (const binary of [pair.compiled, pair.interpreted])
					expect(runToStdout(binary, { env, timeoutMs: 60_000 })).toBe(expected);
			}
			for (const binary of [pair.compiled, pair.interpreted])
				expect(
					runToStdout(binary, {
						env: { MAL_HOST_GC: "1", MAL_GC_STRESS: "1000", MAL_GC_VERIFY: "1" },
						timeoutMs: 60_000,
					}),
				).toBe(combined);
		},
	);
});
