import { describe, expect, test } from "vitest";
import { traceInEngine, traceOfRecords } from "../../scripts/fuzz/running.ts";
import { reduceProgram, statementSpans } from "../../scripts/fuzz/syntax-mutation.ts";
import { RUNNING_GOALS, writeRunning } from "../../scripts/fuzz/syntax-running.ts";
import { Choices } from "../../scripts/fuzz/syntax.ts";

const PROGRAMS = 150;

describe("the records of a program do what V8 does", () => {
	test.each(RUNNING_GOALS)("with random programs: %s", (goal) => {
		const different = [];
		for (let seed = 1; seed <= PROGRAMS; seed++) {
			const source = writeRunning(new Choices(seed), 6, goal);
			const engine = traceInEngine(goal, source);
			const records = traceOfRecords(goal, source);
			if (engine.join() !== records.join())
				different.push({ seed, source, engine, records });
		}
		expect(different).toStrictEqual([]);
	});

	test.each([
		["module", "t(this); t(typeof exports)", ["undefined", '"undefined"']],
		["commonjs", "t(this === exports); t(__filename)", ["true", '"written.js"']],
		["script", "var a; t(this.a === a); let b; t('b' in this)", ["true", "false"]],
	] as const)("in the scope of its file: %s", (goal, source, values) => {
		const trace = [...values, "undefined"];
		expect(traceOfRecords(goal, source)).toStrictEqual(trace);
		expect(traceInEngine(goal, source)).toStrictEqual(trace);
	});

	test.each([
		[
			"a function declaration that reads it",
			"let a = 1; function f() { return a; } t(f());",
		],
		["a method that assigns it", "let a; class C { m() { a = 1; } } new C().m(); t(a);"],
	])("where a variable of an `eval` is shared with %s", (_, source) => {
		const trace = ["1", "undefined"];
		expect(traceOfRecords("eval", source)).toStrictEqual(trace);
		expect(traceInEngine("eval", source)).toStrictEqual(trace);
	});

	test.each([
		"{ (() => a); var b = a; const a = a }",
		"{ (() => a); var [b = a] = []; let a = b }",
	])("where captured bindings start from each other: %s", (source) => {
		const trace = traceOfRecords("module", source);
		expect(trace).toStrictEqual(["throws ReferenceError"]);
		expect(traceInEngine("module", source)).toStrictEqual(trace);
	});
});

test("the reducer removes an unrelated nested statement from a failing function", () => {
	const source = "function f(t, c, k) { if (true) { t(4); } return 9; }";
	const reduced = reduceProgram(
		source,
		(text) => statementSpans("function", text),
		(text) => {
			try {
				const trace = traceInEngine("function", text);
				return trace.at(-1) === "9";
			} catch {
				return false;
			}
		},
	);
	expect(traceInEngine("function", reduced)).toEqual(["9"]);
	expect(reduced.length).toBeLessThan(source.length);
});
