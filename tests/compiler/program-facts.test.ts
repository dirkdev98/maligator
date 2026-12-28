import { globSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type { ModuleOutline } from "../../src/compiler/analyzed-module.ts";
import { bindingKey, constantKey } from "../../src/compiler/exports.ts";
import type { ProgramFacts } from "../../src/compiler/facts.ts";
import {
	encodeConstant,
	familyInputs,
	programScope,
	solveProgram,
} from "../../src/compiler/facts.ts";
import { MODULE_BODY, resolveSpecifier } from "../../src/compiler/graph.ts";
import { changedAnswers } from "../../src/compiler/program-index.ts";
import { analyzeProgram, repositoryRoot, sha256 } from "./program.ts";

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
	const summary = outline.families.find((entry) => entry.name === family)!;
	return familyInputs(outline, summary, false, programScope(program))!.inputs;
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
			globSync(["src/compiler/**/*.ts", "contracts/**/*.ts"], {
				cwd: repositoryRoot,
			}).map((id) => [id, readFileSync(path.join(repositoryRoot, id), "utf8")]),
		);
		const modules = analyzeProgram(files, entry);
		const program = solveProgram(
			entry,
			new Map([...modules].map(([id, { outline }]) => [id, outline])),
			resolveSpecifier,
		);
		expect(modules.size).toBeGreaterThan(1);
		expect(program.diagnostics).toEqual([]);

		const scope = programScope(program);
		let localFamilies = 0;
		let familiesNeedingFacts = 0;
		for (const outline of program.outlines.values()) {
			for (const family of outline.families) {
				const alone = familyInputs(outline, family, false);
				if (alone === undefined) {
					familiesNeedingFacts++;
					continue;
				}
				localFamilies++;
				expect(alone, `${outline.id}#${family.name}`).toEqual(
					familyInputs(outline, family, false, scope),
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
		const step = (program: ProgramFacts) =>
			inputsOf(program, "main.js", MODULE_BODY).constants.find(
				({ specifier, name }) => specifier === "./base.js" && name === "STEP",
			);
		expect(step(direct)).toMatchObject({
			value: encodeConstant(4),
			origin: "base.js#STEP",
		});
		expect(step(redirected)).toMatchObject({
			value: encodeConstant(4),
			origin: "base.js#FOUR",
		});
	});

	test("an edit that changes what an import gives a reader changes an answer the reader asked for", () => {
		const programs = [
			"export const value = 4",
			"export const value = 5",
			"const four = 4\nexport { four as value }",
			"export let value = 4\nexport function set() { value = 5 }",
			"let other = 4\nexport { other as value }\nexport function set() { other = 5 }",
			"export function value() {}",
			"export { value } from './base.js'",
			"export * from './base.js'",
		].map((text) => {
			const program = solve({
				"main.js": `import { value } from "./lib.js"\nexport function read(x) { return x * value }\n`,
				"lib.js": `${text}\n`,
				"base.js": "export const value = 6\n",
			});
			expect(program.diagnostics).toEqual([]);
			const outline = program.outlines.get("main.js")!;
			const read = outline.families.find(({ name }) => name === "read")!;
			const { inputs, reads } = familyInputs(
				outline,
				read,
				false,
				programScope(program),
			)!;
			const facts = (binding: string) => program.constants.values.get(binding);
			return { text, program, facts, inputs: JSON.stringify(inputs), reads };
		});
		const missed: Array<string> = [];
		for (const before of programs)
			for (const after of programs) {
				if (before.inputs === after.inputs) continue;
				const lib = ({ program }: typeof before) => program.outlines.get("lib.js")!;
				const asked = before.reads.get("lib.js")!;
				const { changed } = changedAnswers(
					lib(before),
					lib(after),
					new Map([...asked].map((key) => [key, true])),
				);
				const isNoticed =
					changed.length > 0 ||
					[...before.reads].some(([module, keys]) =>
						[...keys].some(
							(key) =>
								key.startsWith(constantKey("")) &&
								JSON.stringify(before.facts(bindingKey(module, key.slice(1)))) !==
									JSON.stringify(after.facts(bindingKey(module, key.slice(1)))),
						),
					);
				if (!isNoticed) missed.push(`${before.text} -> ${after.text}`);
			}
		expect(missed).toEqual([]);
		expect(new Set(programs.map(({ inputs }) => inputs)).size).toBeGreaterThan(5);
	});

	test("an edit of a callee changes the inputs of a caller whose declaration is reused", () => {
		const analyze = (result: string, previous?: ModuleOutline) =>
			analyzeModule(
				"main.js",
				"entry",
				`function mark() {}\nfunction give(x) { mark(); return ${result} }\nexport function use(x) { return give(x) - 1 }\n`,
				{ digest: sha256, previous: previous?.families },
			).outline;
		const inputs = (outline: ModuleOutline) =>
			familyInputs(
				outline,
				outline.families.find(({ name }) => name === "use")!,
				false,
			)!.inputs;
		const before = analyze("x * 2");
		const first = inputs(before);
		const edited = inputs(analyze("`${x}`", before));
		expect(edited).toEqual(inputs(analyze("`${x}`")));
		expect(edited).not.toEqual(first);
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

test("each member of the literal that a CommonJS module exports waits under its own name", () => {
	const text = "module.exports = { list: [], root: globalThis, same: globalThis };";
	const { outline } = analyzeModule("library.cjs", "dependency", text, {
		digest: sha256,
		commonJS: [],
	});
	const waiting = outline.families.flatMap(({ flow }) => flow?.global ?? []);
	expect(waiting.map((use) => typeof use !== "number" && use[1])).toEqual([
		expect.stringMatching(/\.root$/),
		expect.stringMatching(/\.same$/),
	]);
});
