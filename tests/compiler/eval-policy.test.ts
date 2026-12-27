import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import { sha256 } from "../../src/store/store.ts";

function check(source: string, script?: "sloppy") {
	const options = { digest: sha256, evalPolicy: "compile-check" as const, script };
	return analyzeModule("application.js", "entry", source, options);
}

test.each([
	['if (false) eval("2 + 3");', "eval"],
	['function unused() { return new Function("return 5"); }', "Function"],
	[String.raw`(\u0065val)("2 + 3");`, "eval"],
])("reports a dynamic compilation site in %s", (source, name) => {
	expect(() => check(source)).toThrow(`engine.eval is "compile-check": ${name}`);
});

test("accepts a binding named eval that shadows the intrinsic in a sloppy script", () => {
	expect(() =>
		check("function ordinary(eval) { return eval(1); } ordinary(x => x);", "sloppy"),
	).not.toThrow();
});

test("reports a global eval call in a superseded Script declaration", () => {
	expect(() =>
		check('function f() { return eval("2"); } function f() { return 1; }', "sloppy"),
	).toThrow('engine.eval is "compile-check": eval');
});

test("resolves parameters inside the superseded Script declaration", () => {
	expect(() =>
		check('function f(eval) { return eval("2"); } function f() { return 1; }', "sloppy"),
	).not.toThrow();
});
