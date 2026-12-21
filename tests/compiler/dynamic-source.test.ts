import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { compileDynamicSource } from "../../src/compiler/dynamic-source.ts";
import type { DynamicSourcePolicy } from "../../src/compiler/dynamic-source.ts";
import type { EvalScopeLayout } from "../../src/compiler/eval-scope.ts";
import { localInputs } from "../../src/compiler/facts.ts";
import { Op, runtime } from "../../src/compiler/ir.ts";
import { emitPortableFamily, portableImageHeader } from "../../src/compiler/portable.ts";
import { analyzeModule } from "../../src/compiler/source.ts";

const digestText = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

const lockedPolicy: DynamicSourcePolicy = {
	mutablePrimordials: false,
	realms: true,
	preciseRoots: false,
};

function compile(text: string, policy = lockedPolicy) {
	return compileDynamicSource({
		text,
		goal: "script",
		context: "indirect-eval",
		origin: "eval",
		policy,
	});
}

test("eval code compiles to an image of the requesting VM's policy that leaves every global to execution", () => {
	const policy = { mutablePrimordials: true, realms: true, preciseRoots: true };
	const result = compile(
		"var total = later + 1; function f() { return total } f()",
		policy,
	);
	if (result.kind !== "image") throw new Error(JSON.stringify(result.diagnostics));
	expect(portableImageHeader(result.image)).toMatchObject({
		mutablePrimordials: true,
		realms: true,
		installers: [],
	});
	expect(result.globals).toEqual(["f", "later", "total"]);
	const locked = compile("var total = later + 1; function f() { return total } f()");
	if (locked.kind !== "image") throw new Error(JSON.stringify(locked.diagnostics));
	expect(portableImageHeader(locked.image).mutablePrimordials).toBe(false);
});

test.each([
	["TypeScript syntax", "let n: number = 1", 1, 6],
	["a static import", "import x from 'y'", 1, 8],
	["a token after a BMP character", "'é'; @", 1, 6],
	["a token after a surrogate pair", "'😀'; @", 1, 7],
	["a token on a later line", "'é';\n 'ü'; @", 2, 7],
])(
	"rejects %s as an early SyntaxError at its UTF-16 position",
	(_, text, line, column) => {
		const result = compile(text);
		expect(result.kind).toBe("rejected");
		if (result.kind !== "rejected") return;
		expect(result.diagnostics).toEqual([
			expect.objectContaining({
				file: "eval",
				line,
				column,
				earlyError: { phase: "parse", name: "SyntaxError" },
			}),
		]);
	},
);

test("refuses valid import() with an unsupported-feature diagnostic", () => {
	const result = compile("import('y')");
	expect(result.kind).toBe("rejected");
	if (result.kind !== "rejected") return;
	expect(result.diagnostics.length).toBeGreaterThan(0);
	expect(result.diagnostics.every(({ earlyError }) => earlyError === undefined)).toBe(
		true,
	);
});

test("strict eval's vars and functions introduce no global binding requirements", () => {
	const result = compile("'use strict'; f(); var q; function f() { return q + later }");
	if (result.kind !== "image") throw new Error(JSON.stringify(result.diagnostics));
	expect(result.globals).toEqual(["later"]);
});

test("direct eval resolves captured names before recording global dependencies", () => {
	const result = compileDynamicSource({
		text: "() => ++value + globalValue",
		goal: "script",
		context: "direct-eval",
		layout: {
			strict: true,
			context: "function",
			environments: [
				{
					bindings: [
						{
							name: "value",
							kind: "mutable",
							location: { kind: "cell", index: 0, slot: 1 },
						},
					],
				},
			],
		},
		origin: "eval",
		policy: lockedPolicy,
	});
	if (result.kind !== "image") throw new Error(JSON.stringify(result.diagnostics));
	expect(result.globals).toEqual(["globalValue"]);
});

test("only potential direct eval sites emit layouts in their owning family's record", () => {
	const module = analyzeModule(
		"entry.js",
		"entry",
		`
function choose(value) {
	{ let sibling = 0; sibling++; }
	const fixed = 1;
	function invoke() { return ((eval))("value + fixed"); }
	return invoke();
}
function comment(value) { /* eval("value") */ return value }
function nearMiss(obj, value) { return obj.eval("value") }
function indirect(value) { return (0, eval)("value") }
`,
		{ digest: digestText, evalPolicy: true },
	);
	const { outline } = module;
	const owners: Array<string> = [];
	for (const family of outline.families) {
		const ir = module.family(family.name);
		for (const [i, op] of ir.op.entries()) {
			if (op !== Op.Runtime || ir.a[i] !== runtime("directEval")) continue;
			owners.push(ir.functionName);
			const layoutOperand = ir.operands[ir.b[i]! + 2]!;
			expect(ir.op[layoutOperand]).toBe(Op.String);
			const text = ir.names[ir.a[layoutOperand]!]!;
			const layout = JSON.parse(text) as EvalScopeLayout;
			const environments = layout.environments
				.map(({ bindings }) =>
					bindings.filter(
						({ name }) => name === "value" || name === "fixed" || name === "sibling",
					),
				)
				.filter((environment) => environment.length > 0);
			expect(layout).toMatchObject({ strict: true, context: "function" });
			expect(environments).toMatchObject([
				[{ name: "fixed", kind: "immutable", location: { kind: "cell" } }],
				[{ name: "value", kind: "mutable", location: { kind: "cell" } }],
			]);
			const record = emitPortableFamily(
				module,
				family.name,
				localInputs(outline, family),
			).record;
			expect(Buffer.from(record).includes(Buffer.from(text))).toBe(true);
		}
	}
	expect(owners).toEqual(["invoke"]);
});

test("a statically ordinary local eval callee does not emit a scope layout", () => {
	const module = analyzeModule(
		"entry.js",
		"entry",
		`
function ordinary(value) {
	const eval = s => "ordinary-" + s;
	return eval(value);
}
console.log(ordinary("text"));
`,
		{ digest: digestText, evalPolicy: true, script: "sloppy" },
	);
	const ir = module.family("ordinary");
	expect(
		ir.op.some((op, i) => op === Op.Runtime && ir.a[i] === runtime("directEval")),
	).toBe(false);
});

test("a strict class eval site does not extend the enclosing sloppy function's variables", () => {
	const module = analyzeModule(
		"entry.js",
		"entry",
		`
function inspect() {
	class Item { [eval("1")]() {} }
	return external;
}
`,
		{ digest: digestText, evalPolicy: true, script: "sloppy" },
	);
	const ir = module.family("inspect");
	const operations = [...ir.op.entries()].flatMap(([index, op]) =>
		op === Op.Runtime ? [ir.a[index]] : [],
	);
	expect(operations).toContain(runtime("directEval"));
	expect(operations).not.toContain(runtime("hasProperty"));
});
