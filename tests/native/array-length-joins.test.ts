import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildNativeBinary, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = resolve("tests/local/array-length-joins.mjs");
let expected: string;
beforeAll(() => {
	expected = nodeReferenceOutput([fixture]);
});
it.each([true, false])(
	"reads the own length of an array chosen by a condition with compiled=%s",
	(compiled) => {
		const directory = mkdtempSync(join(tmpdir(), "mal-array-length-joins-"));
		try {
			// Exact primordial resolution runs only in a locked single-realm world.
			const config = resolveBuildConfig({
				engine: { primordials: "locked", eval: false, realms: false },
			});
			const binary = buildNativeBinary({
				fixture,
				name: "array-length-joins",
				outDir: directory,
				config,
				compiled,
				mainFile: HOST_MAIN,
			});
			expect(runToStdout(binary)).toBe(expected);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
	300_000,
);
