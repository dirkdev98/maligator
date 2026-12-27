import { expect, test } from "vitest";
import { lowerCandidateModule } from "../../src/compiler/frontend/module.ts";
import { Op } from "../../src/compiler/ir.ts";
import type { FamilyIr } from "../../src/compiler/ir.ts";
import type { LoweredDeclaration } from "../../src/compiler/lowered-declaration.ts";
import { lowerModuleDeclarations } from "../../src/compiler/source.ts";
import {
	argumentsRecordComparison,
	staticBlockCellComparison,
} from "./frontend-evidence-cells.ts";
import {
	analyzeOptions,
	classBindingOrderComparison,
	diagnosticExclusion,
	firstDifference,
	observe,
} from "./frontend-evidence.ts";
import type { SourceInput } from "./frontend-evidence.ts";

const pattern =
	"function open() { const [a = class Tin { read() { return Tin; } }] = [class Tin { read() { return Tin; } }]; return a; }";
const field =
	"function open(Crate, note) { return class extends Crate { lid = class Tin { read() { return Tin; } }; constructor() { super(); { const Tin = 1; note(() => Tin); } super(); } }; }";
const staticCell =
	"function open(note) { class Shelf { static { function fill() {} const read = () => fill; note(read()); { var fill = 4; } note(read()); } } }";
const caughtVar = "function open(a) { try {} catch (a) { var a = arguments; } }";
const literalSlice =
	"function open() { let Array = 1; return function copy(a) { [].slice.call(arguments); return a; }; }";
const label = "function open(a) { arguments: { break arguments; } return a; }";
const mappingAlias = "function open(a) { { let a = arguments; a[0] = 42; } return a; }";
const deferredRead =
	"function change() { this[0] = 4; } function open(a) { class Shelf { static size = a; [change.call(arguments)]() {} } return Shelf.size; }";
const destructuringDefault =
	"function change() { this[0] = 4; return [] } function open(a) { let [x = a] = change.call(arguments); return x } open(1)";

function compared(input: SourceInput) {
	return [lowerCandidateModule, lowerModuleDeclarations].map((lower) =>
		lower(input.file, "dependency", input.text, {
			...analyzeOptions(input.goal),
			evalPolicy: true,
		}),
	);
}

function declarations(text: string) {
	const input = { file: "shelf.js", goal: "sloppy", text } as const;
	const [candidate, control] = compared(input);
	return {
		input,
		candidate: candidate!.declarations.at(-1)!,
		control: control!.declarations.at(-1)!,
	};
}

function patchIr(
	declaration: LoweredDeclaration,
	name: string,
	patch: (ir: FamilyIr) => FamilyIr,
) {
	const families = new Map(declaration.families);
	const family = families.get(name)!;
	families.set(name, { ...family, ir: patch(family.ir) });
	return { ...declaration, families };
}

test.each([
	[
		"class bindings in a pattern",
		pattern,
		classBindingOrderComparison,
		"class-pattern-binding-order",
	],
	[
		"class bindings in an object pattern",
		"function open() { const { a = class Tin { read() { return Tin; } } } = { a: class Tin { read() { return Tin; } } }; return a; }",
		classBindingOrderComparison,
		"class-pattern-binding-order",
	],
	[
		"class bindings in a field",
		field,
		classBindingOrderComparison,
		"derived-constructor-field-binding-order",
	],
	[
		"a static block cell",
		staticCell,
		staticBlockCellComparison,
		"static-block-function-var-cell",
	],
	["a caught var", caughtVar, argumentsRecordComparison, "caught-var-maps-arguments"],
	[
		"a literal slice",
		literalSlice,
		argumentsRecordComparison,
		"literal-array-slice-with-shadowed-array",
	],
	["an arguments label", label, argumentsRecordComparison, "arguments-label-in-control"],
	[
		"a strict arguments label",
		"function open(a) { 'use strict'; arguments: { break arguments; } return a; }",
		argumentsRecordComparison,
		"arguments-label-in-control",
	],
	[
		"an arguments label with a parameter default",
		"function open(a = 1) { arguments: { break arguments; } return a; }",
		argumentsRecordComparison,
		"arguments-label-in-control",
	],
	[
		"an escaped arguments label",
		String.raw`function open(a) { argum\u0065nts: { break argum\u0065nts; } return a; }`,
		argumentsRecordComparison,
		"arguments-label-in-control",
	],
	[
		"a literal slice with an enclosing block's Array binding",
		"function open() { { const Array = 1; return function copy(a) { [].slice.call(arguments); return a; }; } }",
		argumentsRecordComparison,
		"literal-array-slice-with-shadowed-array",
	],
	[
		"a parameter-named alias",
		mappingAlias,
		argumentsRecordComparison,
		"mapped-arguments-parameter-name-alias",
	],
	[
		"a source-order read deferred past a call",
		deferredRead,
		argumentsRecordComparison,
		"mapped-arguments-deferred-read",
	],
	[
		"a mapped parameter read in a destructuring default",
		destructuringDefault,
		argumentsRecordComparison,
		"mapped-arguments-destructuring-default",
	],
])("projects only the original records for %s", (_, source, project, name) => {
	const { input, candidate, control } = declarations(source);
	expect(firstDifference(candidate, control)).toBeDefined();
	const projected = project(input, candidate, control);
	expect(projected?.exclusions).toEqual(new Set([name]));
	expect(firstDifference(candidate, projected?.control)).toBeUndefined();
});

test.each([
	"function open(x) { const [a = class Tin {}] = [class Tin {}]; { let Tin = x; return () => Tin; } }",
	"function open(Shelf, x) { class Crate extends Shelf { field = class Tin {}; constructor() { super(); let Tin = 0; } } let Tin = x; return () => Tin; }",
])(
	"a class named like an unrelated capture does not exempt that capture in %s",
	(source) => {
		const { input, candidate, control } = declarations(source);
		const families = new Map(candidate.families);
		for (const [family, original] of families) {
			const rename = (key: string) =>
				key === "Tin" || key.startsWith("Tin#") ? "Tin#99" : key;
			families.set(family, {
				...original,
				ir: {
					...original.ir,
					bindings: original.ir.bindings.map(rename),
					vectors: original.ir.vectors.map((vector) => vector.map(rename)),
				},
			});
		}
		const changed = { ...candidate, families };
		expect(firstDifference(changed, control)).toBeDefined();
		expect(classBindingOrderComparison(input, changed, control)).toBeUndefined();
	},
);

test("a lost static block initializer does not qualify as a cell difference", () => {
	const { input, candidate, control } = declarations(staticCell);
	const changed = patchIr(candidate, "open", (ir) => ({
		...ir,
		constants: Float64Array.from(ir.constants, (value) => (value === 4 ? 1 : value)),
	}));
	expect(staticBlockCellComparison(input, changed, control)).toBeUndefined();
});

test("a changed label jump does not qualify as an unused arguments object", () => {
	const source =
		"function open(a) { let n = 0; arguments: { if (a) break arguments; n = 1; } return n; }";
	const { input, candidate, control } = declarations(source);
	expect(argumentsRecordComparison(input, candidate, control)?.exclusions).toEqual(
		new Set(["arguments-label-in-control"]),
	);
	const changed = patchIr(candidate, "open", (ir) => {
		const branch = ir.op.indexOf(Op.Branch);
		const b = ir.b.slice();
		const c = ir.c.slice();
		b[branch] = ir.c[branch]!;
		c[branch] = ir.b[branch]!;
		return { ...ir, b, c };
	});
	expect(argumentsRecordComparison(input, changed, control)).toBeUndefined();
});

test("a catch var with parameter expressions does not qualify as a mapped arguments difference", () => {
	const source =
		"function open(a, read = () => a) { try { throw 0; } catch (a) { var a = arguments; } a = 2; return read(); }";
	const { input, candidate, control } = declarations(source);
	const changed = patchIr(candidate, "open", (ir) => ({
		...ir,
		constants: ir.constants.map((value) => value + 1),
	}));
	expect(argumentsRecordComparison(input, changed, control)).toBeUndefined();
});

test("a global Array declaration does not qualify as a local slice shadow", () => {
	const source =
		"var Array = 7; function open(a) { [].slice.call(arguments); return a + 1; }";
	const { input, candidate, control } = declarations(source);
	const changed = patchIr(candidate, "open", (ir) => ({
		...ir,
		constants: ir.constants.map((value) => value + 1),
	}));
	expect(firstDifference(changed, control)).toBeDefined();
	expect(argumentsRecordComparison(input, changed, control)).toBeUndefined();
});

test("an Array declaration in another block does not qualify as a slice shadow", () => {
	const source =
		"function open(a) { { let Array = 1; } [].slice.call(arguments); return a; }";
	const { input, candidate, control } = declarations(source);
	const { candidate: unshadowed } = declarations(source.replace("Array", "Arrax"));
	const changed = { ...candidate, families: unshadowed.families };
	expect(firstDifference(changed, control)).toBeDefined();
	expect(argumentsRecordComparison(input, changed, control)).toBeUndefined();
});

test("an arguments alias exclusion preserves the element assignment", () => {
	const { input, candidate, control } = declarations(mappingAlias);
	const changed = patchIr(candidate, "open", (ir) => ({
		...ir,
		constants: ir.constants.map((value) => (value === 42 ? 41 : value)),
	}));
	expect(argumentsRecordComparison(input, changed, control)).toBeUndefined();
});

test("a deferred parameter read exclusion preserves the field being defined", () => {
	const { input, candidate, control } = declarations(deferredRead);
	const changed = patchIr(candidate, "open", (ir) => ({
		...ir,
		names: ir.names.map((name) => (name === "size" ? "other" : name)),
	}));
	expect(argumentsRecordComparison(input, changed, control)).toBeUndefined();
});

test("the mapped destructuring default exclusion preserves the returned value", () => {
	const { input, candidate, control } = declarations(destructuringDefault);
	const changed = patchIr(candidate, "open", (ir) => {
		const a = ir.a.slice();
		a[ir.op.indexOf(Op.Return)] = ir.op.indexOf(Op.Param);
		return { ...ir, a };
	});
	expect(argumentsRecordComparison(input, changed, control)).toBeUndefined();
});

function diagnosticPair(input: SourceInput) {
	const [candidate, control] = [lowerCandidateModule, lowerModuleDeclarations].map(
		(lower) =>
			observe(input, () =>
				lower(input.file, "dependency", input.text, analyzeOptions(input.goal)),
			),
	);
	if (candidate?.status !== "rejected" || control?.status !== "rejected")
		throw new Error("Expected two source diagnostics");
	return { candidate, control };
}

test.each([
	["duplicate export", "module", "const a = 1; export { a, a }", { column: 1 }],
	[
		"end of input",
		"sloppy",
		"let x = ; 1 +",
		{ column: 14, message: "Unexpected end of input" },
	],
	[
		"identifier prefix",
		"sloppy",
		"class Shelf { accessor size; }",
		{ message: "Unexpected token 's'" },
	],
	["strict with", "module", "export {}\nwith ({}) {}", { column: 2 }],
	[
		"duplicate prototype key",
		"module",
		"[{ __proto__: 1, __proto__: 2 }.value] = rows",
		{ column: 4 },
	],
	["contextual new.target", "sloppy", "new.target", { column: 2 }],
	["escaped keyword", "sloppy", "n\\u0065w: {}", { column: 10 }],
])("rejects a diagnostic perturbation for %s", (_, goal, text, patch) => {
	const input = { file: "shelf.js", goal, text } as SourceInput;
	const { candidate, control } = diagnosticPair(input);
	const changed = {
		...candidate,
		diagnostics: [{ ...candidate.diagnostics[0]!, ...patch }],
	};
	expect(diagnosticExclusion(input, changed, control)).toBeUndefined();
});

test("a feature name in the path does not qualify an unrelated TypeScript diagnostic", () => {
	const input = {
		file: "decorator.ts",
		goal: "module",
		text: "@tag class Shelf {}",
	} as const;
	const { candidate, control } = diagnosticPair(input);
	expect(diagnosticExclusion(input, candidate, control)).toBe(
		"diagnostic-erasable-types-feature-wording",
	);
	const changed = {
		...control,
		diagnostics: [
			{
				...control.diagnostics[0]!,
				message:
					"syntax error: invalid TypeScript, expected identifier in decorator.ts at offset 0",
			},
		],
	};
	expect(diagnosticExclusion(input, candidate, changed)).toBeUndefined();
});
