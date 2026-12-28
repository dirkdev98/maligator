import { expect, test } from "vitest";
import {
	familyDiagnostics,
	familyInputs,
	programScope,
	solveProgram,
} from "../../src/compiler/facts.ts";
import type { ProgramFacts } from "../../src/compiler/facts.ts";
import { reachObjects } from "../../src/compiler/global-reach.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { ProgramWork } from "../../src/compiler/program-work.ts";
import { analyzeProgram } from "./program.ts";

const LIBRARY = "export function twice(x) { mark(); return x * 2 }\n";

/** The function uses the Number that `twice` gives, so it asks what kinds the result can have. */
const caller = (name: string) =>
	`export function ${name}(x) { mark(); return twice(x) - 1 }\n`;

function solve(files: Record<string, string>): ProgramFacts {
	const modules = analyzeProgram(new Map(Object.entries(files)), "main.js");
	const program = solveProgram(
		"main.js",
		new Map([...modules].map(([id, { outline }]) => [id, outline])),
		resolveSpecifier,
	);
	expect(program.diagnostics).toEqual([]);
	return program;
}

/** Counts what it takes to get the inputs of families, given as `module#family`. */
function countInputs(
	program: ProgramFacts,
	families: ReadonlyArray<string>,
	work = new ProgramWork(),
): ProgramWork {
	const scope = programScope(program, work);
	for (const family of families) {
		const [id, name] = family.split("#") as [string, string];
		const outline = program.outlines.get(id)!;
		const summary = outline.families.find((entry) => entry.name === name)!;
		expect(familyInputs(outline, summary, false, scope)).toBeDefined();
	}
	return work;
}

const TWO_CALLERS = {
	"main.js":
		'import { one } from "./one.js"\nimport { two } from "./two.js"\none(1)\ntwo(2)\n',
	"one.js": `import { twice } from "./lib.js"\n${caller("one")}`,
	"two.js": `import { twice } from "./lib.js"\n${caller("two")}`,
	"lib.js": LIBRARY,
};

test("two families that ask for the same result of a callee count two calls and one distinct pair", () => {
	const { counts } = countInputs(solve(TWO_CALLERS), ["one.js#one", "two.js#two"]);
	expect(counts).toMatchObject({ resultFacts: 2, distinctResultFacts: 1 });
});

test("an export that two modules ask for counts as one distinct export", () => {
	const program = solve(TWO_CALLERS);
	const one = countInputs(program, ["one.js#one"]).counts;
	const both = countInputs(program, ["one.js#one", "two.js#two"]).counts;
	expect(both.exportQuestions).toBeGreaterThan(one.exportQuestions);
	expect(both.distinctExports).toBe(one.distinctExports);
});

test("the solve and the inputs after it walk each export once, however many modules import it", () => {
	const work = new ProgramWork();
	const program = solveProgram(
		"main.js",
		solve(TWO_CALLERS).outlines,
		resolveSpecifier,
		undefined,
		undefined,
		undefined,
		undefined,
		work,
	);
	const { counts } = countInputs(program, ["one.js#one", "two.js#two"], work);
	expect(counts.exportQuestions).toBeGreaterThan(counts.exportWalks);
	expect(counts.exportWalks).toBe(counts.distinctExports);
});

test("each outline that the inputs of families rest on is indexed once", () => {
	// The analysis has indexed its own outlines. Those of another thread come as copies.
	const outlines = structuredClone(solve(TWO_CALLERS).outlines);
	const program = solveProgram("main.js", outlines, resolveSpecifier);
	const { counts } = countInputs(program, ["one.js#one", "two.js#two"]);
	const read = ["one.js", "two.js", "lib.js"].map((id) => outlines.get(id)!.families);
	expect(counts).toMatchObject({
		outlineIndexes: read.length,
		indexedFamilies: read.flat().length,
	});
	expect(countInputs(program, ["one.js#one"]).counts.outlineIndexes).toBe(0);
});

/** The counts of a search that reads just the entry, and the families of that. */
function searchEntry(text: string) {
	const { outlines, resolve } = solve({ "main.js": text });
	const work = new ProgramWork();
	reachObjects(["main.js"], false, {
		exportsOf: (id) => outlines.get(id)?.exports,
		resolve,
		outlineOf: (id) => outlines.get(id),
		importersOf: () => [],
		work,
	});
	return { counts: work.counts, families: outlines.get("main.js")!.families };
}

test("a search for the global object tells families with a flow from those without", () => {
	const { counts, families } = searchEntry(
		"export const unit = 1\nexport function scale(x) { return x * unit }\n",
	);
	const flows = families.filter(({ flow }) => flow !== undefined);
	expect(flows.length).toBeGreaterThan(0);
	expect(flows.length).toBeLessThan(families.length);
	expect(counts).toMatchObject({
		reachFamilies: families.length,
		reachFlows: flows.length,
	});
});

test("a search for the global object reads the flow of a function with a private entry once", () => {
	const text = "function add(a, b) { return a + b }\n";
	const without = searchEntry(`${text}console.log(add)\n`);
	const { counts, families } = searchEntry(`${text}console.log(add(1, 2))\n`);
	expect(families.length).toBeGreaterThan(without.families.length);
	expect(counts.reachFlows).toBe(without.counts.reachFlows);
});

test("only a read of a constant of the same module counts as one that can come too early", () => {
	const countReads = (files: Record<string, string>) => {
		const program = solve(files);
		const outline = program.outlines.get("main.js")!;
		const family = outline.families.find(({ name }) => name === "read")!;
		const work = new ProgramWork();
		familyDiagnostics(programScope(program, work), outline, family);
		return work.counts;
	};
	const read = "export function read(x) { return x * unit }\n";
	expect(countReads({ "main.js": `export const unit = 2\n${read}` })).toMatchObject({
		checkedReads: 1,
		checkedOwnReads: 1,
	});
	expect(
		countReads({
			"main.js": `import { unit } from "./lib.js"\n${read}`,
			"lib.js": "export const unit = 2\n",
		}),
	).toMatchObject({ checkedReads: 1, checkedOwnReads: 0 });
});
