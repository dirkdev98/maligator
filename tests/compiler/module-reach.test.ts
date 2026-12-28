import { expect, test } from "vitest";
import { analyzeModule, openModule } from "../../src/compiler/analyzed-module.ts";
import type {
	AnalyzeOptions,
	AnalyzedModule,
	OpenedModule,
} from "../../src/compiler/analyzed-module.ts";
import { MODULE_INSTANTIATE } from "../../src/compiler/graph.ts";
import { sealGraph } from "../../src/compiler/module-graph.ts";
import { sha256 } from "./program.ts";

const ENTRY = "./ledger.mjs";
const BOX = "./box.mjs";
const BELL = "./bell.mjs";
const options: AnalyzeOptions = { digest: sha256 };
const checked: AnalyzeOptions = { ...options, evalPolicy: "compile-check" };
const dormant = 'export function ring() { return Function("return 3")(); }';
const rejection =
	'dynamic code is rejected by your build config (engine.eval is "compile-check": Function)';

function open(id: string, source: string, settings = options) {
	return openModule(id, id === ENTRY ? "entry" : "dependency", source, settings);
}

function seal(modules: Record<string, OpenedModule>) {
	return sealGraph(
		ENTRY,
		new Map(Object.entries(modules).map(([id, module]) => [id, module.links])),
		(_, specifier) => (Object.hasOwn(modules, specifier) ? specifier : undefined),
	);
}

function familyNames({ outline }: AnalyzedModule) {
	return outline.families.map(({ name }) => name);
}

test("skips a function with a build diagnostic when nothing reaches it", () => {
	const entry = open(ENTRY, 'import "./bell.mjs";');
	const bell = open(BELL, dormant, checked);
	const graph = seal({ [ENTRY]: entry, [BELL]: bell });
	expect(familyNames(bell.place(graph.facts(BELL)))).not.toContain("ring");
});

test.each([
	["a named import", 'import { ring as sound } from "./bell.mjs"; sound();', ""],
	["the module body", 'import "./bell.mjs";', "ring();"],
	[
		"another function",
		'import { pull } from "./bell.mjs"; pull();',
		"export function pull() { ring(); }",
	],
])("reports the diagnostic when reached through %s", (_, source, addition) => {
	const entry = open(ENTRY, source);
	const bell = open(BELL, `${dormant}\n${addition}`, checked);
	const graph = seal({ [ENTRY]: entry, [BELL]: bell });
	expect(() => bell.place(graph.facts(BELL))).toThrow(rejection);
});

test("omits a function only a discarded function imports", () => {
	const ledger = open(ENTRY, 'import "./box.mjs";');
	const box = open(
		BOX,
		'import { ring as chime } from "./bell.mjs"; export function open() { chime(); }',
	);
	const bell = open(BELL, dormant, checked);
	const graph = seal({ [ENTRY]: ledger, [BOX]: box, [BELL]: bell });
	expect(familyNames(bell.place(graph.facts(BELL)))).not.toContain("ring");
});

test("keeps a default export reached by a closure nested in a function", () => {
	const ledger = open(ENTRY, 'import { open } from "./box.mjs"; open()();');
	const box = open(
		BOX,
		'import ring from "./bell.mjs"; export function open() { return () => ring(); }',
	);
	const bell = open(BELL, "export default function ring() {}");
	const graph = seal({ [ENTRY]: ledger, [BOX]: box, [BELL]: bell });
	expect(familyNames(bell.place(graph.facts(BELL)))).toContain("ring");
});

test("reports the diagnostic of a default function without a name that a module imports", () => {
	const entry = open(ENTRY, 'import ring from "./bell.mjs"; ring();');
	const bell = open(
		BELL,
		'export default function () { return Function("return 3")(); }',
		checked,
	);
	const graph = seal({ [ENTRY]: entry, [BELL]: bell });
	expect(() => bell.place(graph.facts(BELL))).toThrow(rejection);
});

test("keeps a named export read by a module-level class method", () => {
	const ledger = open(ENTRY, 'import "./box.mjs";');
	const box = open(
		BOX,
		'import { chime } from "./bell.mjs"; export class Box { open() { chime(); } }',
	);
	const bell = open(BELL, "function ring() {} export { ring as chime };");
	const graph = seal({ [ENTRY]: ledger, [BOX]: box, [BELL]: bell });
	expect(familyNames(bell.place(graph.facts(BELL)))).toContain("ring");
});

test("follows a local export of an imported binding when it is used", () => {
	const ledger = open(ENTRY, 'import { chime } from "./box.mjs"; chime();');
	const box = open(BOX, 'import { ring as chime } from "./bell.mjs"; export { chime };');
	const bell = open(BELL, "export function ring() {}");
	const graph = seal({ [ENTRY]: ledger, [BOX]: box, [BELL]: bell });
	expect(familyNames(bell.place(graph.facts(BELL)))).toContain("ring");
});

test.each([
	["a namespace import", 'import * as bell from "./bell.mjs";'],
	["a dynamic import", 'import("./bell.mjs");'],
	["a namespace re-export", 'export * as bell from "./bell.mjs";'],
])("%s keeps all the module's functions", (_, source) => {
	const ledger = open(ENTRY, source);
	const bell = open(BELL, "export function ring() {} function tune() {}");
	const graph = seal({ [ENTRY]: ledger, [BELL]: bell });
	expect(new Set(familyNames(bell.place(graph.facts(BELL))))).toEqual(
		new Set(["ring", "tune"]),
	);
});

test("reports a parser early error in a function nobody can reach", () => {
	expect(() => open(BELL, "function ring() { let tone; let tone; }")).toThrow(
		"Identifier 'tone' has already been declared",
	);
});

test.each<readonly [string, string, AnalyzeOptions]>([
	[
		"a module with direct eval",
		"function ring() { return () => eval('ring()'); }",
		{ evalPolicy: true },
	],
	["a CommonJS module", "function ring() {} exports.ring = ring;", { commonJS: [] }],
	["a script", "function ring() {}", { script: "sloppy" }],
	["a module read at runtime", "export function ring() {}", { loaded: true }],
	[
		"a source built-in",
		"export default function ring() {}",
		{ sourceBuiltin: "node:bell" },
	],
	["an FFI module", "export function ring() {}", { ffiModule: true }],
])("%s leaves reachability unpublished", (_, source, settings) => {
	expect(open(BELL, source, settings).links.reach).toBeUndefined();
});

test("omits unreached functions from a module evaluated in a cycle", () => {
	const ledger = open(ENTRY, 'import "./box.mjs";');
	const box = open(BOX, 'import "./bell.mjs";');
	const bell = open(BELL, `import "./box.mjs";\n${dormant}`, checked);
	const graph = seal({ [ENTRY]: ledger, [BOX]: box, [BELL]: bell });
	expect(graph.facts(BELL).reachedEarly).toBe(true);
	expect(familyNames(bell.place(graph.facts(BELL)))).not.toContain("ring");
});

test("preserves the import that a const closure can read in a module evaluated in a cycle", () => {
	const ledger = open(ENTRY, 'import "./box.mjs";');
	const box = open(
		BOX,
		'import { ring } from "./bell.mjs"; export const open = () => ring();',
	);
	const bell = open(BELL, 'import "./box.mjs"; export function ring() {}');
	const graph = seal({ [ENTRY]: ledger, [BOX]: box, [BELL]: bell });
	expect(graph.facts(BOX).reachedEarly).toBe(true);
	expect(familyNames(bell.place(graph.facts(BELL)))).toContain("ring");
});

test("keeps references of a function initialized in a cell", () => {
	const ledger = open(ENTRY, 'import "./box.mjs";');
	const box = open(
		BOX,
		'import { ring } from "./bell.mjs"; function open() { ring(); } open = () => {};',
	);
	const bell = open(BELL, "export function ring() {}");
	const graph = seal({ [ENTRY]: ledger, [BOX]: box, [BELL]: bell });
	const placed = box.place(graph.facts(BOX));
	expect(familyNames(placed)).toContain(MODULE_INSTANTIATE);
	expect(familyNames(bell.place(graph.facts(BELL)))).toContain("ring");
});

test("keeps reachability in the placed outline for the next graph", () => {
	const ledger = open(ENTRY, 'import "./box.mjs";');
	const box = open(
		BOX,
		'import { ring } from "./bell.mjs"; export function open() { ring(); }',
	);
	const bellSource = "export function ring() {}";
	const bell = open(BELL, bellSource);
	const first = seal({ [ENTRY]: ledger, [BOX]: box, [BELL]: bell });
	const { outline } = box.place(first.facts(BOX));
	const snapshot = structuredClone(outline);
	const reseal = (entry: OpenedModule) =>
		sealGraph(
			ENTRY,
			new Map([
				[ENTRY, entry.links],
				[BOX, snapshot],
				[BELL, bell.links],
			]),
			(_, specifier) => specifier,
		);
	expect(
		familyNames(open(BELL, bellSource).place(reseal(ledger).facts(BELL))),
	).not.toContain("ring");
	const calling = open(ENTRY, 'import { open } from "./box.mjs"; open();');
	expect(familyNames(bell.place(reseal(calling).facts(BELL)))).toContain("ring");
});

test("replaces the family set when a later placement changes which unit is reached", () => {
	const source = "export function pack() {} export function unpack() {}";
	const firstLedger = open(ENTRY, 'import { pack } from "./box.mjs"; pack();');
	const firstBox = open(BOX, source);
	const first = seal({ [ENTRY]: firstLedger, [BOX]: firstBox });
	const { outline: previous } = firstBox.place(first.facts(BOX));
	const secondLedger = open(ENTRY, 'import { unpack } from "./box.mjs"; unpack();');
	const secondBox = open(BOX, source, { ...options, previous: previous.families });
	const second = seal({ [ENTRY]: secondLedger, [BOX]: secondBox });
	expect(familyNames(secondBox.place(second.facts(BOX)))).toEqual(["unpack"]);
});

test("never lowers a discarded declaration or its nested families", () => {
	const source = "export function pack() {} function unpack() { return () => 1; }";
	const ledger = open(ENTRY, 'import { pack } from "./box.mjs"; pack();');
	const box = open(BOX, source);
	const graph = seal({ [ENTRY]: ledger, [BOX]: box });
	expect(box.place(graph.facts(BOX)).work).toEqual(
		analyzeModule(BOX, "dependency", "export function pack() {}", options).work,
	);
});

test("an empty unreached set produces the same outline and IR as no graph facts", () => {
	const source = "export function pack(size) { return () => size; }";
	const without = analyzeModule(BOX, "dependency", source, options);
	const empty = open(BOX, source).place({ reachedEarly: false, unreached: [] });
	expect(empty.outline).toEqual(without.outline);
	expect(empty.family("pack")).toEqual(without.family("pack"));
});
