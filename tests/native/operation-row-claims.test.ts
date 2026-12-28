import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	buildBackendPairFromOneProgramImage,
	buildsEvalFixtures,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const FIXTURE = "tests/local/operation-row-claims.cjs";
const directory = mkdtempSync(join(tmpdir(), "mal-operation-row-claims-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// A sanitizer build also holds each operation to the effects of its row: it collects, throws
// and enters program code only where the row says it can. What a row says of an operand is
// held by the unit tests of the rows.
describe.skipIf(!buildsEvalFixtures())("program code that an operation enters", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture: FIXTURE,
			name: "operation-row-claims",
			outDir: directory,
			mainFile: HOST_MAIN,
			evalEnabled: true,
			realmsEnabled: true,
		});
	});

	describe.each(["compiled", "interpreted"] as const)("with the %s engine", (backend) => {
		test.each([
			["definedThroughTrap", "a trap gets the function of a class field"],
			["classDefinedThroughTrap", "a trap gets the class of a class field"],
			[
				"functionConvertedByField",
				"a typed array converts the function of a class field",
			],
			["elementConvertedByField", "a typed array converts the value of a class field"],
			[
				"computedElementConvertedByField",
				"a typed array converts the value of a class field with a computed key",
			],
			["keyReturnedBySuper", "a getter found through `super` returns its own key"],
			["lengthConvertedByWith", "an array in `with` converts its new length"],
			[
				"environmentConvertedByWith",
				"the environment in `with` converts the value of a variable",
			],
			["declaredThroughSetter", "a sandbox setter gets a function that eval declares"],
			["declaredThroughTrap", "a sandbox trap gets a function that eval declares"],
			[
				"scriptDeclaredThroughSetter",
				"a sandbox setter gets a function that a script declares",
			],
		])("%s: %s", (name) => {
			const env = { ...process.env, MAL_OPERATION_ROW_CASE: name };
			expect(runToStdout(pair[backend], { env })).toBe(
				nodeReferenceOutput([FIXTURE], { env }),
			);
		});
	});
});
