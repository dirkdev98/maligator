import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sanitizerMode } from "../../src/build-flags.ts";
import { runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
import {
	evalProgram,
	evaluatesSource,
	prepareHostPack,
	removeProjects,
} from "../poc/support.ts";

const fixture = "tests/local/eval-ordered-records.cjs";
const expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
// Use ECMA-262 14.3.2.1 reference ordering independently of the reference engine.
expected.capturedInitializerReference = [5, null];
// HasBinding and GetBindingValue each probe HasProperty, including the second visible Proxy trap.
expected.proxyLookup = [
	2,
	[
		["has", "eval"],
		["has", "value"],
		["get", "Symbol(Symbol.unscopables)"],
		["has", "value"],
		["get", "value"],
	],
];

describe.skipIf(!evaluatesSource).each(["conservative", "precise"] as const)(
	"ordered eval records with %s roots",
	(nativeStackRoots) => {
		const outputs: Array<Record<string, unknown>> = [];
		afterAll(removeProjects);
		beforeAll(() => {
			const sanitizer = sanitizerMode();
			const pack = prepareHostPack({
				sanitizer,
				primordials: "mutable",
				realmsEnabled: true,
				runtimeCompiler: true,
			}).packJson;
			const target = evalProgram(
				pack,
				"mutable",
				readFileSync(fixture, "utf8"),
				nativeStackRoots === "precise",
				"main.cjs",
			);
			for (const env of sanitizer === "none" ? [{}, STRESS_ENV] : [{}])
				outputs.push(
					JSON.parse(runToStdout(target.output, { env })) as Record<string, unknown>,
				);
		}, 30 * 60_000);
		it.each(Object.keys(expected))("preserves %s through ordered eval records", (key) => {
			for (const output of outputs) expect(output[key]).toEqual(expected[key]);
		});
	},
);
