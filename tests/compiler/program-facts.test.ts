import { describe, expect, test } from "vitest";
import { familyInputs, solveProgram } from "../../src/compiler/compile.ts";
import type { ProgramFacts } from "../../src/compiler/compile.ts";
import { encodeConstant } from "../../src/compiler/facts.ts";
import { MODULE_BODY, resolveSpecifier } from "../../src/compiler/graph.ts";
import { analyzeProgram } from "./program.ts";

function solve(files: Record<string, string>, previous?: ProgramFacts): ProgramFacts {
	const modules = analyzeProgram(new Map(Object.entries(files)), "main.js");
	return solveProgram(
		"main.js",
		new Map([...modules].map(([id, module]) => [id, module.outline])),
		resolveSpecifier,
		previous,
	);
}

function inputsOf(program: ProgramFacts, moduleId: string, family: string) {
	const outline = program.outlines.get(moduleId)!;
	return familyInputs(
		program,
		outline,
		outline.families.find((entry) => entry.name === family)!,
	);
}

function messages(files: Record<string, string>): Array<string> {
	return solve(files).diagnostics.map(
		(diagnostic) => `${diagnostic.file}:${diagnostic.line}: ${diagnostic.message}`,
	);
}

const LOOP_MAIN = `import { STEP } from "./base.js"
let k = 10
while (k > 0) { k = k - STEP }
console.log(k)
`;

describe("program facts", () => {
	test("a constant reaches its reader as a value folded across modules, with the binding it came from", () => {
		const program = solve({
			"main.js": `import { scale } from "./mid.js"\nconsole.log(scale)\n`,
			"mid.js": `import { BASE } from "./base.js"\nexport const scale = BASE * 2 - 1\n`,
			"base.js": "export const BASE = 3\n",
		});
		expect(program.diagnostics).toEqual([]);
		expect(inputsOf(program, "main.js", MODULE_BODY).constants).toEqual([
			{
				specifier: "./mid.js",
				name: "scale",
				value: encodeConstant(5),
				origin: "mid.js#scale",
			},
		]);
	});

	test("redirecting a read to an equal-valued binding changes the reader's inputs", () => {
		const direct = solve({ "main.js": LOOP_MAIN, "base.js": "export const STEP = 4\n" });
		const redirected = solve({
			"main.js": LOOP_MAIN,
			"base.js": "export const FOUR = 4\nexport const STEP = FOUR\n",
		});
		const before = inputsOf(direct, "main.js", MODULE_BODY);
		const after = inputsOf(redirected, "main.js", MODULE_BODY);
		expect(after.constants.map((constant) => constant.value)).toEqual(
			before.constants.map((constant) => constant.value),
		);
		expect(after).not.toEqual(before);
	});

	test("refreshing the previous program after an edit agrees with a fresh solve", () => {
		const files = {
			"main.js": `import { scale } from "./mid.js"\nconsole.log(scale)\n`,
			"mid.js": `import { BASE } from "./base.js"\nconst unused = 1\nexport const scale = BASE * 2 - unused\n`,
			"base.js": "export const BASE = 3\n",
		};
		const edited = { ...files, "base.js": "export const BASE = 8\n" };
		const refreshed = solve(edited, solve(files));
		expect(refreshed.constants.values).toEqual(solve(edited).constants.values);
		expect(inputsOf(refreshed, "main.js", MODULE_BODY).constants[0]!.value).toEqual(
			encodeConstant(15),
		);
	});

	test("a constant that reads a later one in its module is rejected at the read", () => {
		expect(() =>
			solve({ "main.js": "const A = B + 1\nconst B = 2\nconsole.log(A)\n" }),
		).toThrow("main.js:1:11: unsupported read of `B` before its declaration");
	});

	test("a constant cycle across modules is reported at the read that evaluates first", () => {
		expect(
			messages({
				"main.js": `import { A } from "./a.js"\nconsole.log(A)\n`,
				"a.js": `import { B } from "./b.js"\nexport const A = B + 1\n`,
				"b.js": `import { A } from "./a.js"\nexport const B = A + 1\n`,
			}),
		).toEqual(['b.js:2: `B` reads `A` from "./a.js" before it is initialized']);
	});

	test("a function that reads a constant the entry body initializes after its first effect is rejected", () => {
		expect(() =>
			solve({ "main.js": "function f() { return K }\nconsole.log(f())\nconst K = 1\n" }),
		).toThrow(
			"main.js:1:23: unsupported read of `K` in a function: the module body may call it before `K` is initialized",
		);
	});

	test("an imported function used as a constant value is rejected at the constant", () => {
		expect(
			messages({
				"main.js": `import { f } from "./lib.js"\nconst g = f\nconsole.log(g)\n`,
				"lib.js": "export function f() { return 1 }\n",
			}),
		).toContain(
			'main.js:2: unsupported read of function `f` from "./lib.js" as a constant',
		);
	});
});
