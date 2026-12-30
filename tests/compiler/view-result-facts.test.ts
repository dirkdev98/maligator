import { expect, test } from "vitest";
import { TypedArrayKind } from "../../src/compiler/abi.ts";
import { Question } from "../../src/compiler/exports.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { changedAnswers } from "../../src/compiler/program-index.ts";
import { analyzeProgram } from "./program.ts";

function viewsOf(other: string) {
	const entry = "main.js";
	const modules = analyzeProgram(
		new Map([
			[
				entry,
				`import { make } from "./factory.js"
				export function element(flag, index) { return make(flag)[index] }
				export function forward(flag) { return make(flag) }`,
			],
			["factory.js", `export { make } from "./inner.js"`],
			[
				"inner.js",
				`export function make(flag) {
					if (flag) return new Uint32Array(2)
					return new ${other}(4)
				}`,
			],
		]),
		entry,
	);
	const outlines = new Map([...modules].map(([id, { outline }]) => [id, outline]));
	const program = solveProgram(entry, outlines, resolveSpecifier);
	const outline = outlines.get(entry)!;
	const scope = programScope(program);
	const answer = (name: string) =>
		familyInputs(
			outline,
			outline.families.find((row) => row.name === name)!,
			false,
			scope,
		)!;
	return {
		element: answer("element"),
		forward: answer("forward"),
		maker: outlines.get("inner.js")!,
	};
}

test("an indexed reader asks for a factory's view kind through a reexport", () => {
	const { element, forward } = viewsOf("Uint32Array");
	expect(element.inputs.targets?.[0]?.targets[0]?.result?.view).toBe(
		TypedArrayKind.uint32,
	);
	expect(element.reads.get("inner.js")).toContain(`${Question.view}make`);
	expect(forward.reads.get("inner.js")?.has(`${Question.view}make`)).not.toBe(true);
});

test("a conflicting return invalidates the reader's view kind", () => {
	const before = viewsOf("Uint32Array");
	const after = viewsOf("Uint16Array");
	const asked = new Map(
		[...(before.element.reads.get("inner.js") ?? [])].map((key) => [key, true]),
	);
	expect(changedAnswers(before.maker, after.maker, asked).changed).toContain(
		`${Question.view}make`,
	);
	expect(after.element.inputs.targets?.[0]?.targets[0]?.result?.view).toBeUndefined();
});
