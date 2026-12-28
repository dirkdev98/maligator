import { describe, expect, test } from "vitest";
import { newWork } from "../../src/compiler/frontend/family-work.ts";
import { familyInput } from "../../src/compiler/frontend/family.ts";
import type {
	FamilyInput,
	FamilyProduct,
	ModuleContext,
} from "../../src/compiler/frontend/family.ts";
import { outerNames } from "../../src/compiler/frontend/hir.ts";
import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import {
	declaredFamily,
	joinFamilies,
	lowerFamily,
	lowerFunction,
	moduleContext,
} from "../../src/compiler/frontend/lower.ts";
import type { Placement } from "../../src/compiler/frontend/lower.ts";
import type { ModulePlacement } from "../../src/compiler/frontend/module-emission.ts";
import type { NameTable } from "../../src/compiler/frontend/names.ts";
import { GLOBAL_MODULE_TARGET } from "../../src/compiler/module-names.ts";
import { evaluated, loweredFunctions, MODULE, parsed } from "./lowering-testing.ts";

/** A function with each way for one to get something from the code around it. */
const SHELF = `function f(crate, note) {
	let count = 0;
	const size = 4;
	class Box extends crate {
		#lid = () => [this, size];
		static made = () => Box;
		open() { return [this.#lid, super.open, () => Box]; }
	}
	const add = () => { count += late; return () => [count, crate, note]; };
	function read() { return [late, count, () => new.target, () => this]; }
	return [Box, add, read, (part) => note(part), (part) => note(add, part)];
}`;

interface Declared {
	readonly written: FunctionHir;
	readonly names: NameTable;
	readonly placement: Placement;
	/** The uses that the module has no lowering for, in the order in which it heard of them. */
	readonly rejected: ReadonlyArray<string>;
}

/** The last function that `source` declares. Its `late` is a constant that has no value yet. */
function declared(source: string, options = MODULE): Declared {
	const { functions, names } = parsed(source, options);
	const written = functions.at(-1)!;
	const rejected: Array<string> = [];
	const placement: Placement = {
		family: "f",
		origin: written.start,
		exported: false,
		fixedBuiltins: true,
		script: false,
		createdRequires: new Map(),
		answers: outerNames(written.body, names).map((name) =>
			name === "late" ? { kind: "constant", early: false } : GLOBAL_MODULE_TARGET,
		),
		reject: (offset, message) => rejected.push(`${message} @${offset}`),
	};
	return { written, names, placement, rejected };
}

type Choice = (ready: Array<FamilyInput>) => FamilyInput;
const takeLast: Choice = (ready) => ready.pop()!;
const takeFirst: Choice = (ready) => ready.shift()!;

/** Lowers a declaration one family at a time. `pick` takes the next one of those that can be. */
function loweredBy({ written, names, placement }: Declared, pick = takeLast) {
	const context = moduleContext(placement);
	const inputs = new Map<string, FamilyInput>();
	const products = new Map<string, FamilyProduct>();
	const ready = [declaredFamily(written, names, placement)];
	while (ready.length > 0) {
		const input = pick(ready);
		const { family } = input.interface;
		const product = lowerFamily(input, context, names);
		inputs.set(family, input);
		products.set(family, product);
		for (const made of product.made) ready.push(familyInput(input, made, names));
	}
	return { context, inputs, products };
}

/** What the function called `label` in the one of `source` is lowered from. */
function innerInput(source: string, label: string): FamilyInput {
	return loweredBy(declared(source)).inputs.get(`f/${label}`)!;
}

test("a declaration is the same, whichever of the families that can be lowered goes first", () => {
	const [last, first] = [takeLast, takeFirst].map((pick) => {
		const shelf = declared(SHELF);
		const { products } = loweredBy(shelf, pick);
		const { families } = joinFamilies(products, shelf.placement);
		return { families: [...families], rejected: shelf.rejected };
	});
	expect(last!.rejected).toHaveLength(2);
	expect(first).toStrictEqual(last);
});

test.each<[string, (input: FamilyInput) => FamilyInput]>([
	["its input", (input) => input],
	["a copy of its input", (input) => structuredClone(input)],
])("a family lowered again from %s is the same", (_, inputFrom) => {
	const shelf = declared(SHELF);
	const { context, inputs, products } = loweredBy(shelf);
	for (const [family, input] of inputs)
		expect(lowerFamily(inputFrom(input), context, shelf.names)).toStrictEqual(
			products.get(family),
		);
});

test("a family is the same with a copy of all that there can be of the module", () => {
	const source =
		'function f(text, tag) { return [import.meta, eval(text), tag`lid`, text("./crate.js"), __maligator_json("[1]")]; }';
	const cell = { kind: "state", slot: 0, hoisted: true, mutable: true } as const;
	const module: Required<ModulePlacement> = {
		source: "shelf.js",
		entry: true,
		runtimeImports: false,
		templates: new Map([[source.indexOf("`"), { ...cell, slot: 1 }]]),
		meta: cell,
		generated: { kind: "data" },
		requestLiterals: new Map([[source.indexOf('"./crate.js"'), "./lid.js"]]),
		embeds: new Map([[0, { end: 1, name: "size", target: GLOBAL_MODULE_TARGET, at: 0 }]]),
	};
	const context: Required<ModuleContext> = {
		module,
		evalModuleScope: new Map([["count", { ...cell, slot: 2 }]]),
		fixedBuiltins: true,
		script: false,
		callerLayout: {
			strict: true,
			context: "function",
			receiver: { index: 0 },
			environments: [
				{
					bindings: [
						{ name: "size", kind: "immutable", location: { kind: "value", index: 1 } },
					],
				},
			],
		},
		isEval: true,
		createdRequires: new Map([[source.indexOf('text("'), "/shelf/lid.js"]]),
	};
	const { written, names, placement } = declared(source, { ...MODULE, directEval: true });
	const input = declaredFamily(written, names, placement);
	expect(lowerFamily(input, structuredClone(context), names)).toStrictEqual(
		lowerFamily(input, context, names),
	);
});

describe("what a function gets from the code around it", () => {
	test.each([
		[
			"has another literal",
			"const size = 4; return () => size;",
			"const size = 5; return () => size;",
		],
		[
			"has a declaration that shadows one with an equal value",
			"const size = Number(4); { return () => size; }",
			"const size = Number(4); { const size = 4; return () => size; }",
		],
	])("changes when that %s, though its own HIR doesn't", (_, before, after) => {
		const [old, edited] = [before, after].map((body) =>
			innerInput(`function f() { ${body} }`, "<arrow 1>"),
		);
		expect(edited!.written).toEqual(old!.written);
		expect(edited!.interface).not.toEqual(old!.interface);
	});

	test("stays the same when an edit ahead of that moves all of it", () => {
		const [old, moved] = ["", "const other = 1;\n"].map(
			(ahead) => loweredBy(declared(ahead + SHELF)).inputs,
		);
		expect(moved!.get("f")!.origin).not.toBe(old!.get("f")!.origin);
		const interfacesIn = (inputs: ReadonlyMap<string, FamilyInput>) =>
			Array.from(inputs.values(), (input) => input.interface);
		expect(interfacesIn(moved!)).toStrictEqual(interfacesIn(old!));
	});
});

test.each<[string, string, ReadonlyArray<string>]>([
	["uses nothing", "() => 1", []],
	["has a function that uses its own", "() => function () { return this; }", []],
	[
		"has a class that uses its own",
		"() => class { lid = this; open() { return this; } static made = this; }",
		[],
	],
	["uses `new.target`", "() => new.target", ["<new.target>"]],
	["uses `this`", "() => this", ["this"]],
	["has an arrow function that uses `this`", "() => () => this", ["this"]],
	["has `this` in the key of a class", "() => class { [this.size] = 1; }", ["this"]],
])("an arrow function that %s has only that of the call around it", (_, arrow, keys) => {
	const { captures } = innerInput(
		`function f() { return ${arrow}; }`,
		"<arrow 1>",
	).interface;
	expect(captures.map(({ key }) => key)).toEqual(keys);
});

test("a constant function that only ends with calls of itself holds no copy of itself", () => {
	const source =
		"function f() { const sum = (n, total) => n === 0 ? total : sum(n - 1, total + n); return sum; }";
	expect(innerInput(source, "sum").interface.captures).toEqual([]);
	const sum = evaluated(loweredFunctions(source)[0]!, []) as (
		n: number,
		total: number,
	) => number;
	expect(sum(3, 0)).toBe(6);
});

describe("the work on a family", () => {
	test.each([
		[
			"a constant and a parameter that nothing assigns are read directly",
			"function f(crate) { const size = crate(); return size + size; }",
			{ directReads: 3, builderReads: 0 },
		],
		[
			"a variable that a branch assigns is looked up",
			"function f(isFull) { let size = 0; if (isFull) size = 1; return size; }",
			{ directReads: 1, builderReads: 1 },
		],
		[
			"a function without a `var` or function has none to look for",
			"function f(crate) { let size = 0; return () => [crate, size]; }",
			{ hoistSearches: 0, skippedHoistSearches: 1 },
		],
		[
			"a function with a `var` looks for those",
			"function f() { var size = 0; return size; }",
			{ hoistSearches: 1, skippedHoistSearches: 0 },
		],
	])("says that %s", (_, source, work) => {
		const { products } = loweredBy(declared(source));
		expect(products.get("f")!.work).toMatchObject(work);
	});

	test("counts for the declaration as a whole", () => {
		const { written, names, placement } = declared(SHELF);
		const work = newWork();
		const { families } = lowerFunction(written, names, { ...placement, work });
		expect(work.families).toBe(families.size);
	});
});
