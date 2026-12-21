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

const fixture = "tests/local/eval-persistent-records.cjs";

describe.skipIf(hostTarget !== "aarch64-apple-darwin")(
	"persistent direct eval records",
	() => {
		let expected: Record<string, unknown>;
		const outputs: Array<Record<string, unknown>> = [];
		afterAll(removeProjects);
		beforeAll(() => {
			expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
			const sanitizer = process.env.MAL_UBSAN === "1" ? "ubsan" : "none";
			const pack = prepareHostPack({
				sanitizer,
				primordials: "locked",
				realmsEnabled: true,
				runtimeCompiler: true,
			}).packJson;
			const target = evalProgram(
				pack,
				"locked",
				readFileSync(fixture, "utf8"),
				false,
				"main.cjs",
			);
			for (const env of sanitizer === "none" ? [{}, STRESS_ENV] : [{}])
				outputs.push(
					JSON.parse(runToStdout(target.output, { env })) as Record<string, unknown>,
				);
		}, 30 * 60_000);
		const cases = {
			nestedDeletion: "observes a nested eval deleting the original variable",
			redeclaration:
				"recreates a deleted variable during nested declaration instantiation",
			escapedBindings:
				"keeps escaped reads and writes attached to the live variable record",
			nestedAbrupt:
				"retains nested writes and thrown identity before deleting the variable",
			ordinaryFunction: "gives an eval-created ordinary function its own variable record",
			arrowFunction: "gives an eval-created arrow its own variable record",
			parameterVariables:
				"keeps parameter eval variables separate from body-only declarations",
		};
		for (const [key, name] of Object.entries(cases))
			it(name, () => {
				for (const output of outputs) expect(output[key]).toEqual(expected[key]);
			});
	},
);
