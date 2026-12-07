import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compilerProgramFactsFromConfig } from "../src/compiler/shared/compiler-facts.ts";
import { scanLiteralTemplateSegment } from "../src/compiler/shared/literal-template-data.ts";
import { mergeProgramImages } from "../src/test262/program-image-merge.ts";

function compile(body: string, locked = true) {
	return compileSemanticProgramToProgramImage(
		analyzeSourceAndRunSemanticAnalysis(
			`function test(x, from) { ${body} } globalThis.test = test;`,
			"literal-constant.js",
		),
		{
			facts: compilerProgramFactsFromConfig(
				resolveBuildConfig({ engine: { primordials: locked ? "locked" : "mutable" } }),
			),
		},
	);
}
function constants(image: ReturnType<typeof compile>) {
	return image.runtime.functions.flatMap((fn) =>
		fn.instructions.filter(
			(i) => i.opcode === "INSTANTIATE_LITERAL_TEMPLATE" && i.cacheSlot !== undefined,
		),
	);
}

describe("Core literal constants", () => {
	it.each([
		"return [1,2,3].slice(x);",
		'return [{a: [1, {b: "two"}]}, [3, 4]].includes(x);',
	])("pools recursively static nonescaping search receivers: %s", (body) => {
		const image = compile(body);
		expect(constants(image)).toHaveLength(1);
		expect(
			image.runtime.functions
				.flatMap((fn) => fn.instructions)
				.some((i) => i.opcode === "CALL_KNOWN"),
		).toBe(true);
	});
	it.each([
		'return ["foo", "bar"].includes(x, from);',
		"return ({a: [1, {b: false}]}).hasOwnProperty(x);",
		`return [${Array.from({ length: 200 }, (_, i) => i).join(",")}].includes(x);`,
	])("queries immutable data before choosing heap storage: %s", (body) => {
		const image = compile(body);
		expect(constants(image)).toHaveLength(0);
		expect(
			image.runtime.functions
				.flatMap((fn) => fn.instructions)
				.filter((instruction) => instruction.opcode === "QUERY_STATIC_DATA"),
		).toHaveLength(1);
	});
	it.each([
		"return [null, false, true, -0, 2.5, 5n].includes(x);",
		'return [, "bar"].includes(x);',
	])("consumes bounded primitive search data without materialization: %s", (body) => {
		const image = compile(body);
		expect(constants(image)).toHaveLength(0);
		expect(
			image.runtime.functions
				.flatMap((fn) => fn.instructions)
				.some((instruction) => instruction.opcode === "CALL_KNOWN"),
		).toBe(false);
	});

	it.each([
		'const a = ["foo", "bar"]; globalThis.a = a; return a.includes(x);',
		'const a = ["foo", "bar"]; a[0] = x; return a.includes(x);',
		'const a = ["foo", "bar"]; a.includes(x); return a;',
		'const a = ["foo", "bar"]; a.includes = x; return a.includes(x);',
		'return [x, "bar"].includes(x);',
		'return [/foo/, "bar"].includes(x);',
		"const child = {}; const a = [child]; a.includes(x); return child;",
	])("retains fresh allocation when mutation or identity can be observed: %s", (body) => {
		expect(constants(compile(body))).toHaveLength(0);
	});
	it.each([
		'return "hello".slice(x);',
		"return (42).toString(x);",
		"return [1,2].map(x);",
		"return [1,2][Symbol.iterator]();",
	])("resolves canonical prototype methods: %s", (body) => {
		const image = compile(body);
		expect(
			image.runtime.functions
				.flatMap((fn) => fn.instructions)
				.some((i) => i.opcode === "CALL_KNOWN"),
		).toBe(true);
	});
	it.each([
		"return ({hasOwnProperty: 1, nested: {x: [1,2]}}).hasOwnProperty(x);",
		'return ({toString: "no"}).toString();',
		"return ({__proto__: null, a: [1]}).toString();",
	])("preserves literal own properties shadowing methods: %s", (body) => {
		const image = compile(body);
		expect(
			image.runtime.functions
				.flatMap((fn) => fn.instructions)
				.some((i) => i.opcode === "CALL_KNOWN"),
		).toBe(false);
	});
	it.each([
		'return [1,2]["@@iterator"]();',
		'return "abc"["@@iterator"]();',
		'const key = "@@iterator"; return [1,2][key]();',
	])("keeps string property names distinct from well-known symbols: %s", (body) => {
		expect(
			compile(body)
				.runtime.functions.flatMap((fn) => fn.instructions)
				.some((i) => i.opcode === "CALL_KNOWN"),
		).toBe(false);
	});
	it("retains ordinary dispatch when Array.prototype can be replaced", () => {
		expect(constants(compile('return ["foo", "bar"].includes(x);', false))).toHaveLength(
			0,
		);
	});
});

describe("static data templates", () => {
	it("builds an object keyed by array indices from one template", () => {
		const image = compile(
			'return { "200": "OK", "404": "Not Found", name: "codes", "500": "Server Error", rows: { "1": [1], "2": [2] } };',
		);
		const opcodes = image.runtime.functions.flatMap((fn) =>
			fn.instructions.map((instruction) => instruction.opcode),
		);
		expect(opcodes).toContain("INSTANTIATE_LITERAL_TEMPLATE");
		expect(opcodes).not.toContain("DEFINE_PROPERTY");
	});

	it("leaves a record of named primitive fields to scalar replacement", () => {
		const image = compile(
			"const totals = { number: 0, string: 0, boolean: 0, undefined: 0, object: 0, function: 0, bigint: 0, symbol: 0 }; totals.number += x; totals.string += from; return totals.number + totals.string;",
		);
		const opcodes = image.runtime.functions.flatMap((fn) =>
			fn.instructions.map((instruction) => instruction.opcode),
		);
		expect(opcodes).not.toContain("INSTANTIATE_LITERAL_TEMPLATE");
		expect(opcodes).not.toContain("CREATE_OBJECT_SHAPED");
	});

	it("rebases index-keyed templates when Test262 batches programs into one image", () => {
		const image = compile(
			'return { "200": "OK", "404": "Not Found", name: "codes", "500": "Server Error", rows: { "1": [1], "2": [2] } };',
		);
		const { image: merged } = mergeProgramImages([image, image]);
		const roots: Array<Array<string>> = [];
		for (let offset = 0; offset < merged.runtime.literalTemplateData.length;) {
			const segment = scanLiteralTemplateSegment(
				merged.runtime.literalTemplateData,
				offset,
				"merged template",
			);
			roots.push(
				segment.stringReferences.map((reference) =>
					String.fromCharCode(...merged.runtime.stringConstants[reference.index]!),
				),
			);
			offset = segment.endOffset;
		}
		expect(roots).toHaveLength(2);
		expect(roots[1]).toEqual(roots[0]);
		expect(roots[0]!.toSorted()).toEqual([
			"Not Found",
			"OK",
			"Server Error",
			"codes",
			"name",
			"rows",
		]);
	});
});
