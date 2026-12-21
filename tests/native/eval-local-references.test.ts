import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
import {
	evalProgram,
	hostTarget,
	prepareHostPack,
	removeProjects,
} from "../poc/support.ts";

const fixture = "tests/local/eval-local-references.cjs";
const expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;

describe.skipIf(hostTarget !== "aarch64-apple-darwin")(
	"locally selected eval references",
	() => {
		const outputs: Array<Record<string, unknown>> = [];
		afterAll(removeProjects);
		beforeAll(() => {
			const sanitizer = process.env.MAL_UBSAN === "1" ? "ubsan" : "none";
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
				false,
				"main.cjs",
			);
			for (const env of sanitizer === "none" ? [{}, STRESS_ENV] : [{}])
				outputs.push(
					JSON.parse(runToStdout(target.output, { env })) as Record<string, unknown>,
				);
		}, 30 * 60_000);
		it.each(Object.keys(expected))("preserves %s", (key) => {
			for (const output of outputs) expect(output[key]).toEqual(expected[key]);
		});
	},
);
