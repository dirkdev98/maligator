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

// A sanitizer build checks each exercised row at the runtime boundaries that can
// see conversions, calls and results. Node parity also checks what escaped to the program.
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
			["getterConvertsRestSource", "a getter converts the object being copied into rest"],
			[
				"elementResumedBySpread",
				"a spread resumes a generator whose function is an element of the same array",
			],
			[
				"elementCalledBySpread",
				"a spread calls an iterator method that is an element of the same array",
			],
			[
				"elementConvertedByHelper",
				"an iterator helper that a spread steps converts an element of the same array",
			],
			[
				"receiverConvertedByParent",
				"a builtin parent converts the instance that a second `super` call passes",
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
