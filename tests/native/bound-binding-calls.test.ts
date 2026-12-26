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
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-bound-binding-calls-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

function runNode(fixture: string, script: boolean): string {
	return script
		? nodeReferenceOutput([
				"--input-type=commonjs",
				"-e",
				'require("node:vm").runInThisContext(require("node:fs").readFileSync(process.argv[1], "utf8"))',
				fixture,
			])
		: nodeReferenceOutput([fixture]);
}

const references = new Map<string, string>();

/** Builds a fixture for both backends and checks each against Node, also under GC stress. */
function describeBoundBindings(
	fixture: string,
	primordials: "locked" | "mutable",
	title: string,
	options: { readonly script?: true } = {},
): void {
	describe(`${title} under ${primordials} primordials`, () => {
		let compiled: string;
		let interpreted: string;
		let expected: string;
		beforeAll(() => {
			({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `${path.basename(fixture).replace(/\.m?js$/, "")}-${primordials}`,
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
				...(options.script ? { entryGoal: "script" as const, entryStrict: false } : {}),
			}));
			const referenceKey = JSON.stringify([fixture, options.script === true]);
			expected =
				references.get(referenceKey) ?? runNode(fixture, options.script === true);
			references.set(referenceKey, expected);
		}, 600_000);

		for (const mode of ["compiled", "interpreted"] as const) {
			it(`matches Node in ${mode} mode`, () => {
				const binary = mode === "compiled" ? compiled : interpreted;
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
			});
		}
	});
}

for (const primordials of ["locked", "mutable"] as const) {
	describeBoundBindings(
		"tests/local/bound-binding-calls.mjs",
		primordials,
		"calls of module and captured bindings holding bound functions",
	);
	describeBoundBindings(
		"tests/local/bound-binding-loop-regions.mjs",
		primordials,
		"numeric loops calling bindings that hold bound functions",
	);
}

describeBoundBindings(
	"tests/local/bound-binding-sloppy.js",
	"locked",
	"bound sloppy targets held in captured bindings",
	{ script: true },
);

describeBoundBindings(
	"tests/local/mutable-bound-binding.mjs",
	"mutable",
	"bound function bindings while Function.prototype.bind is replaced",
);
