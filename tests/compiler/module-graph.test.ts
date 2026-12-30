import { describe, expect, test } from "vitest";
import type { ImportRecord } from "../../src/compiler/analyzed-module.ts";
import {
	ExportMemo,
	exportedNames,
	Question,
	resolveExport,
} from "../../src/compiler/exports.ts";
import type { ExportScope } from "../../src/compiler/exports.ts";
import { moduleLinkDiagnostics, solveProgram } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import type { ImportResolver } from "../../src/compiler/graph.ts";
import { sealGraph } from "../../src/compiler/module-graph.ts";
import type { ModuleLinks, ModuleReach } from "../../src/compiler/module-graph.ts";
import { analyzeProgram } from "./program.ts";

type Request = Partial<ImportRecord> & Pick<ImportRecord, "specifier">;
type Exports = ModuleLinks["exports"];

const local = (name: string): Exports[number] => ({ name, interface: { kind: "local" } });
const passOn = (specifier: string, name: string, as = name): Exports[number] => ({
	name: as,
	interface: { kind: "reexport", specifier, name },
});
const star = (specifier: string): Exports[number] => ({
	name: "*",
	interface: { kind: "star", specifier },
});

function linksOf(
	requests: ReadonlyArray<string | Request>,
	{ exports = [], ...rest }: Partial<ModuleLinks> = {},
): ModuleLinks {
	return {
		role: "dependency",
		imports: requests.map((request) => ({
			line: 1,
			column: 1,
			names: [],
			...(typeof request === "string" ? { specifier: request } : request),
		})),
		exports,
		...rest,
	};
}

/** Seals a graph that starts at its first module. */
function seal(
	modules: Record<string, ModuleLinks>,
	options?: Parameters<typeof sealGraph>[3],
	resolve: ImportResolver = (_, specifier) =>
		Object.hasOwn(modules, specifier) ? specifier : undefined,
) {
	const [entry] = Object.keys(modules);
	return sealGraph(entry!, new Map(Object.entries(modules)), resolve, options);
}

/** A module whose units are its exported declarations, by what each of them mentions. */
function declaring(
	units: Record<string, Omit<ModuleReach["units"][number], "name">>,
	root: ModuleReach["root"] = {},
	requests: ReadonlyArray<string | Request> = [],
	rest: Partial<ModuleLinks> = {},
): ModuleLinks {
	const names = Object.keys(units);
	return linksOf(requests, {
		exports: names.map(local),
		reach: {
			root,
			units: names.map((name) => ({ name, ...units[name] })),
			exports: names.map((name, unit) => [name, unit]),
		},
		...rest,
	});
}

describe("the modules reached early", () => {
	test("are the members of a cycle", () => {
		const graph = seal({
			main: linksOf(["left"]),
			left: linksOf(["right"]),
			right: linksOf(["left"]),
		});
		expect(graph.reachedEarly).toEqual(new Set(["left", "right"]));
		expect(graph.cyclic).toBe(true);
	});

	test("are none without a cycle", () => {
		const graph = seal({
			main: linksOf(["left", "right"]),
			left: linksOf(["right"]),
			right: linksOf([]),
		});
		expect(graph.reachedEarly).toEqual(new Set());
		expect(graph.cyclic).toBe(false);
	});

	test("include a module that imports itself", () => {
		const graph = seal({ main: linksOf(["alone"]), alone: linksOf(["alone"]) });
		expect(graph.reachedEarly).toEqual(new Set(["alone"]));
	});

	const besideCycle = (first: ReadonlyArray<string | Request>) => ({
		main: linksOf([...first, "left"]),
		left: linksOf(["right", "leaf"]),
		right: linksOf(["left"]),
		leaf: linksOf([]),
	});

	test("include what a cycle imports after its first module started", () => {
		expect(seal(besideCycle([])).reachedEarly).toContain("leaf");
	});

	test("leave out what a cycle imports that evaluates before it", () => {
		const { evaluation, reachedEarly } = seal(besideCycle(["leaf"]));
		expect(evaluation.get("leaf")).toBeLessThan(evaluation.get("right")!);
		expect(reachedEarly).toEqual(new Set(["left", "right"]));
	});

	test("include all that a cycle imports once the program has a dynamic import", () => {
		const graph = seal({
			...besideCycle(["leaf", { specifier: "page", dynamic: true, dynamicOnly: true }]),
			page: linksOf([]),
		});
		expect(graph.dynamic).toBe(true);
		expect(graph.reachedEarly).toEqual(new Set(["left", "right", "leaf"]));
	});

	test("include all that a cycle imports once a thread starts a module", () => {
		const graph = seal({
			...besideCycle(["leaf"]),
			helper: linksOf([], { role: "worker" }),
		});
		expect(graph.reachedEarly).toContain("leaf");
	});
});

test("top-level await in any module sets its bit", () => {
	const waiting = { main: linksOf(["slow"]), slow: linksOf([], { topLevelAwait: true }) };
	expect(seal(waiting).topLevelAwait).toBe(true);
	expect(seal({ ...waiting, slow: linksOf([]) }).topLevelAwait).toBe(false);
});

test("each request is resolved once", () => {
	const asked: Array<string> = [];
	const modules = {
		main: linksOf([{ specifier: "shelf", names: ["book"] }]),
		shelf: linksOf(["main", "store"], { exports: [passOn("store", "book")] }),
		store: declaring({ book: {} }),
	};
	const graph = seal(modules, {}, (importer, specifier) => {
		asked.push(`${importer} ${specifier}`);
		return specifier;
	});
	graph.resolveExport("shelf", "book");
	graph.facts("store");
	const requests = Object.entries(modules).flatMap(([importer, { imports }]) =>
		imports.map(({ specifier }) => `${importer} ${specifier}`),
	);
	expect(asked.sort()).toEqual(requests.sort());
});

describe("an export of the sealed graph resolves", () => {
	test("through a re-export to the name its owner exports it as", () => {
		const graph = seal({
			main: linksOf([], { exports: [passOn("store", "book", "novel")] }),
			store: linksOf([], { exports: [local("book")] }),
		});
		expect(graph.resolveExport("main", "novel")).toEqual({
			module: "store",
			exported: "book",
			interface: { kind: "local" },
		});
	});

	test("through a star, which passes on no default", () => {
		const graph = seal({
			main: linksOf([], { exports: [star("store")] }),
			store: linksOf([], { exports: [local("book"), local("default")] }),
		});
		expect(graph.resolveExport("main", "book")).toMatchObject({ module: "store" });
		expect(graph.resolveExport("main", "default")).toBeUndefined();
	});

	test("to nothing definite when two stars give different bindings", () => {
		const graph = seal({
			main: linksOf([], { exports: [star("store"), star("attic")] }),
			store: linksOf([], { exports: [local("book")] }),
			attic: linksOf([], { exports: [local("book")] }),
		});
		expect(graph.resolveExport("main", "book")).toBe("ambiguous");
	});

	test("to one binding when two stars lead to the same one", () => {
		const graph = seal({
			main: linksOf([], { exports: [star("left"), star("right")] }),
			left: linksOf([], { exports: [passOn("store", "book")] }),
			right: linksOf([], { exports: [passOn("store", "book")] }),
			store: linksOf([], { exports: [local("book")] }),
		});
		expect(graph.resolveExport("main", "book")).toMatchObject({ module: "store" });
	});
});

describe("scopes that share a memo", () => {
	const files = {
		"main.js": 'import { book } from "./shelf.js"; console.log(book)',
		"shelf.js": 'export * from "./attic.js"; export * from "./store.js"',
		"attic.js": "export const lamp = 1",
		"store.js": "export const book = 2",
	};
	const outlines = new Map(
		[...analyzeProgram(new Map(Object.entries(files)), "main.js")].map(
			([id, { outline }]) => [id, outline] as const,
		),
	);

	function scopeWith(memo: ExportMemo) {
		const looked: Array<string> = [];
		const heard = new Set<string>();
		const scope: ExportScope = {
			exportsOf(id) {
				looked.push(id);
				return outlines.get(id)?.exports;
			},
			resolve: resolveSpecifier,
			read: (id, key) => heard.add(`${id}:${key}`),
			memo,
		};
		return { scope, looked, heard };
	}

	const questionsAbout = (name: string) =>
		new Set(
			["shelf.js", "attic.js", "store.js"].map((id) => `${id}:${Question.export}${name}`),
		);

	test("look an export up once, while each hears every question it rests on", () => {
		const memo = new ExportMemo();
		const first = scopeWith(memo);
		const expected = resolveExport(first.scope, "shelf.js", "book");
		expect(expected).toMatchObject({ module: "store.js", name: "book" });
		expect(first.heard).toEqual(questionsAbout("book"));
		const second = scopeWith(memo);
		expect(resolveExport(second.scope, "shelf.js", "book")).toEqual(expected);
		expect(second.heard).toEqual(questionsAbout("book"));
		expect(second.looked).toEqual([]);
	});

	test("remember that an export is missing, and who has to hear when it appears", () => {
		const memo = new ExportMemo();
		const first = scopeWith(memo);
		expect(resolveExport(first.scope, "shelf.js", "chair")).toBeUndefined();
		expect(first.heard).toEqual(questionsAbout("chair"));
		const second = scopeWith(memo);
		expect(resolveExport(second.scope, "shelf.js", "chair")).toBeUndefined();
		expect(second.heard).toEqual(questionsAbout("chair"));
		expect(second.looked).toEqual([]);
	});

	test("collect the names of a namespace once", () => {
		const memo = new ExportMemo();
		expect(exportedNames(scopeWith(memo).scope, "shelf.js")).toEqual(["book", "lamp"]);
		const second = scopeWith(memo);
		expect(exportedNames(second.scope, "shelf.js")).toEqual(["book", "lamp"]);
		expect(second.looked).toEqual([]);
	});

	test("check the links of a module without looking up what one already found", () => {
		const memo = new ExportMemo();
		resolveExport(scopeWith(memo).scope, "shelf.js", "book");
		const { scope, looked } = scopeWith(memo);
		expect(moduleLinkDiagnostics(scope, outlines.get("main.js")!)).toEqual([]);
		expect(looked).toEqual([]);
	});
});

test("solving with the sealed graph of a program gives the facts of solving without", () => {
	const cyclic = new Map(
		[
			...analyzeProgram(
				new Map([
					["main.js", 'import { size, gone } from "./left.js"; console.log(size, gone)'],
					[
						"left.js",
						'import { half } from "./right.js"; export const size = 4; export function twice() { return half() }',
					],
					[
						"right.js",
						'import { size } from "./left.js"; export const area = size * 2; export function half() { return size / 2 }',
					],
				]),
				"main.js",
			),
		].map(([id, { outline }]) => [id, outline] as const),
	);
	const graph = sealGraph("main.js", cyclic, resolveSpecifier);
	const plain = solveProgram("main.js", cyclic, resolveSpecifier);
	const sealed = solveProgram(
		"main.js",
		cyclic,
		resolveSpecifier,
		undefined,
		undefined,
		graph,
	);
	expect(plain.reachedEarly).toEqual(new Set(["left.js", "right.js"]));
	expect(plain.dependencies.size).toBeGreaterThan(0);
	expect(plain.diagnostics).toHaveLength(1);
	const { index: _sealedIndex, ...sealedFacts } = sealed;
	const { index: _plainIndex, ...plainFacts } = plain;
	expect(sealedFacts).toEqual(plainFacts);
});

describe("the units that nothing reaches", () => {
	/** The names of the units of a module that the graph leaves out. */
	function unreached(
		modules: Record<string, ModuleLinks>,
		id: string,
		options?: Parameters<typeof sealGraph>[3],
	) {
		return seal(modules, options)
			.facts(id)
			.unreached?.map((unit) => modules[id]!.reach!.units[unit]!.name);
	}

	const reading = (specifier: string, name: string) =>
		declaring({}, { imports: [[0, name]] }, [{ specifier, names: [name] }]);

	test("are those no code mentions", () => {
		const modules = {
			main: reading("store", "book"),
			store: declaring({ lamp: {}, book: {}, chair: {} }),
		};
		expect(unreached(modules, "store")).toEqual(["lamp", "chair"]);
	});

	test("include one that only an unreached unit mentions", () => {
		const modules = { main: declaring({ lamp: { units: [1] }, bulb: {} }) };
		expect(unreached(modules, "main")).toEqual(["lamp", "bulb"]);
	});

	test("leave out what a reached unit mentions, also in another module", () => {
		const modules = {
			main: declaring(
				{ lamp: { units: [1] }, bulb: { imports: [[0, "wire"]] } },
				{ units: [0] },
				["store"],
			),
			store: declaring({ wire: {}, book: {} }),
		};
		expect(unreached(modules, "main")).toBeUndefined();
		expect(unreached(modules, "store")).toEqual(["book"]);
	});

	test("leave out what a use finds through a re-export and a star", () => {
		const modules = {
			main: reading("shelf", "novel"),
			shelf: linksOf(["attic"], {
				exports: [star("attic")],
				reach: { root: {}, units: [], exports: [] },
			}),
			attic: linksOf(["store"], {
				exports: [passOn("store", "book", "novel")],
				reach: { root: {}, units: [], exports: [] },
			}),
			store: declaring({ book: {}, lamp: {} }),
		};
		expect(unreached(modules, "store")).toEqual(["lamp"]);
	});

	test("count the names that a module without reach imports as mentioned", () => {
		const modules = {
			main: linksOf([{ specifier: "store", names: ["book"] }]),
			store: declaring({ book: {}, lamp: {} }),
		};
		expect(unreached(modules, "store")).toEqual(["lamp"]);
		expect(unreached(modules, "main")).toBeUndefined();
	});

	const sourceReach = (read: string, label = "return 1") => {
		const files = new Map([
			["main.js", 'import { read } from "./use.js"; console.log(read())'],
			[
				"use.js",
				`import * as stock from "./stock.js";
export function read() {
	const readLabel = () => ${read};
	return readLabel();
}
export function discarded() { return stock.count }`,
			],
			["stock.js", `export function label() { ${label} } export function count() {}`],
		]);
		const modules = Object.fromEntries(
			[...analyzeProgram(files, "main.js")].map(([id, { outline }]) => [id, outline]),
		);
		const graph = seal(modules, undefined, resolveSpecifier);
		const { reach } = modules["stock.js"]!;
		return graph.facts("stock.js").unreached?.map((unit) => reach!.units[unit]!.name);
	};

	test("a static namespace read reaches only the selected declaration", () => {
		expect(sourceReach('stock["label"]')).toEqual(["count"]);
	});

	test("a namespace call can skip the receiver when the method never reads it", () => {
		expect(sourceReach("stock.label()")).toEqual(["count"]);
	});

	test("a namespace method can return a closure that observes the whole receiver", () => {
		expect(sourceReach('stock["label"]()', "return () => this")).toBeUndefined();
	});

	const wholeRequests: ReadonlyArray<readonly [string, Partial<ImportRecord>]> = [
		["a namespace import", { namespace: true }],
		["a dynamic import", { dynamic: true, dynamicOnly: true }],
		["a require", { require: "store" }],
		["a deferred import", { phase: "defer" }],
	];

	test.each(wholeRequests)("are none in a module that %s requests", (_, request) => {
		const modules = {
			main: declaring({}, {}, [{ specifier: "store", ...request }]),
			store: declaring({ book: { imports: [[0, "wire"]] } }, {}, ["attic"]),
			attic: declaring({ wire: {}, dust: {} }),
		};
		expect(unreached(modules, "store")).toBeUndefined();
		expect(unreached(modules, "attic")).toEqual(["dust"]);
	});

	test("leave out what a dynamically imported module passes on", () => {
		const modules = {
			main: declaring({}, {}, [{ specifier: "page", dynamic: true, dynamicOnly: true }]),
			page: declaring({}, {}, ["store", "attic"], {
				exports: [passOn("store", "book"), star("attic")],
			}),
			store: declaring({ book: {}, lamp: {} }),
			attic: declaring({ wire: {} }),
		};
		expect(unreached(modules, "store")).toEqual(["lamp"]);
		expect(unreached(modules, "attic")).toBeUndefined();
	});

	test("are none in a module whose namespace another one exports", () => {
		const modules = {
			main: declaring({}, {}, ["store"], {
				exports: [
					{ name: "goods", interface: { kind: "namespace", specifier: "store" } },
				],
			}),
			store: declaring({ book: {} }),
		};
		expect(unreached(modules, "store")).toBeUndefined();
	});

	test.each<readonly [string, Partial<ModuleLinks>]>([
		["a thread starts", { role: "worker" }],
		["the program finds as a built-in", { sourceBuiltin: "node:example" }],
		["doesn't tell its role", { role: undefined }],
	])("are none in a module that %s", (_, rest) => {
		const modules = { main: linksOf([]), store: declaring({ book: {} }, {}, [], rest) };
		expect(unreached(modules, "store")).toBeUndefined();
	});

	const unused = { main: linksOf(["store"]), store: declaring({ book: {} }) };

	test("are none when the caller keeps everything", () => {
		expect(unreached(unused, "store")).toEqual(["book"]);
		expect(unreached(unused, "store", { keepAll: true })).toBeUndefined();
	});

	test.each(["computedImports", "computedDefer"] as const)(
		"are none when a module has %s",
		(trait) => {
			const modules = { ...unused, main: linksOf(["store"], { [trait]: true }) };
			expect(unreached(modules, "store")).toBeUndefined();
		},
	);
});
