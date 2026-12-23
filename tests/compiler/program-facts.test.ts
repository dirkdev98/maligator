import { globSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import {
	familyInputs,
	localInputs,
	needsProgramFacts,
	solveProgram,
} from "../../src/compiler/compile.ts";
import type { ProgramFacts } from "../../src/compiler/compile.ts";
import { encodeConstant } from "../../src/compiler/facts.ts";
import { MODULE_BODY, resolveSpecifier } from "../../src/compiler/graph.ts";
import { analyzeProgram, repositoryRoot } from "./program.ts";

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

const LOOP_MAIN = `import { STEP } from "./base.js"
let k = 10
while (k > 0) { k = k - STEP }
console.log(k)
`;

describe("program facts", () => {
	test("family inputs computed by the worker agree with the solved program", () => {
		const entry = "src/compiler/optimize.ts";
		const files = new Map(
			globSync("src/compiler/**/*.ts", { cwd: repositoryRoot }).map((id) => [
				id,
				readFileSync(path.join(repositoryRoot, id), "utf8"),
			]),
		);
		const modules = analyzeProgram(files, entry);
		const program = solveProgram(
			entry,
			new Map([...modules].map(([id, { outline }]) => [id, outline])),
			resolveSpecifier,
		);
		expect(modules.size).toBeGreaterThan(1);
		expect(program.diagnostics).toEqual([]);

		let localFamilies = 0;
		let familiesNeedingFacts = 0;
		for (const outline of program.outlines.values()) {
			for (const family of outline.families) {
				if (needsProgramFacts(outline, family)) {
					familiesNeedingFacts++;
					continue;
				}
				localFamilies++;
				expect(localInputs(outline, family), `${outline.id}#${family.name}`).toEqual(
					familyInputs(program, outline, family),
				);
			}
		}
		expect(localFamilies).toBeGreaterThan(0);
		expect(familiesNeedingFacts).toBeGreaterThan(0);
	});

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
});
