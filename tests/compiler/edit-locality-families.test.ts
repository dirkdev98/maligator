import { expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type {
	AnalyzedModule,
	AnalyzeOptions,
} from "../../src/compiler/analyzed-module.ts";
import { FamilyStore } from "../../src/compiler/frontend/family-store.ts";
import { newReuseWork } from "../../src/compiler/frontend/family-work.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { ResidentBodies } from "../../src/compiler/frontend/resident.ts";
import type { ResidentModule } from "../../src/compiler/frontend/resident.ts";
import { decodeResident, encodeResident } from "../../src/driver/resident-record.ts";
import { ResidentSources } from "../../src/driver/resident-sources.ts";
import { sha256 } from "../../src/store/store.ts";

const ID = "quay.mjs";

function revision(
	text: string,
	before?: ResidentModule,
	options: AnalyzeOptions = {},
	id = ID,
) {
	const commonJS = options.commonJS !== undefined;
	const grammar = {
		goal: commonJS ? ("script" as const) : ("module" as const),
		commonJS,
		names: before?.parsed.names ?? new NameTable(0),
		directEval: options.evalPolicy === true,
	};
	const resident = before && new ResidentBodies(before, text, grammar);
	const parsed = parseProgram(text, { ...grammar, resident });
	if (parsed instanceof Rejection) throw parsed;
	const families = new FamilyStore();
	const work = newReuseWork();
	const module = analyzeModule(
		id,
		"dependency",
		text,
		{ digest: sha256, ...options },
		undefined,
		{
			parsed,
			before,
			familyStore: families,
			familyWork: () => work,
		},
	);
	return { module, version: { text, parsed, families, options: grammar }, work };
}

function compare(module: AnalyzedModule, clean: AnalyzedModule): void {
	expect(JSON.stringify(module.outline)).toBe(JSON.stringify(clean.outline));
	for (const { name } of clean.outline.families) {
		expect(module.family(name)).toEqual(clean.family(name));
		expect(module.positions(name)).toEqual(clean.positions(name));
		expect(module.callSites(name)).toEqual(clean.callSites(name));
		expect(module.revisits(name)).toBe(clean.revisits(name));
		expect(module.growth(name)).toEqual(clean.growth(name));
	}
}

function edit(
	before: ReturnType<typeof revision>,
	text: string,
	options?: AnalyzeOptions,
) {
	const edited = revision(text, before.version, options);
	const clean = revision(text, undefined, options);
	compare(edited.module, clean.module);
	for (const [declaration, { families }] of edited.version.families.declarations) {
		const expected = clean.version.families.declarations.get(declaration)!.families;
		for (const [
			name,
			{
				product: { work: _observed, ...product },
				optimized,
			},
		] of families) {
			const {
				product: { work: _fresh, ...fresh },
				optimized: cleanOptimized,
			} = expected.get(name)!;
			expect(product).toEqual(fresh);
			expect(optimized).toEqual(cleanOptimized);
		}
	}
	return edited;
}

function kept(before: AnalyzedModule, after: AnalyzedModule, name: string): void {
	expect(after.family(name).op).toBe(before.family(name).op);
}

function rebuilt(before: AnalyzedModule, after: AnalyzedModule, name: string): void {
	expect(after.family(name).op).not.toBe(before.family(name).op);
}

test("reuses class methods across a diagnostic edit and rebases methods that move", () => {
	const source = `export class Quay {
		fail() { throw new TypeError("bow"); }
		wait(ship) { ship.moor(); }
		leave(ship) { return ship.leave(); }
	}`;
	const old = revision(source);
	const capitalized = edit(old, source.replace('"bow"', '"Bow"'));
	const wait = capitalized.module.outline.families.find(({ name }) =>
		name.endsWith("wait>"),
	)!.name;
	const leave = capitalized.module.outline.families.find(({ name }) =>
		name.endsWith("leave>"),
	)!.name;
	const fail = capitalized.module.outline.families.find(({ name }) =>
		name.endsWith("fail>"),
	)!.name;
	kept(old.module, capitalized.module, wait);
	kept(old.module, capitalized.module, leave);
	rebuilt(old.module, capitalized.module, fail);
	const moved = edit(
		capitalized,
		capitalized.version.text.replace('"Bow"', '"Bow is occupied"'),
	);
	kept(capitalized.module, moved.module, wait);
	kept(capitalized.module, moved.module, leave);
	rebuilt(capitalized.module, moved.module, fail);
	expect(moved.work.positionRebases).toBeGreaterThanOrEqual(2);
	expect(moved.module.positions(wait).names).toEqual(
		capitalized.module.positions(wait).names,
	);

	const line = edit(moved, moved.version.text.replace("ship.moor()", "\n\tship.moor()"));
	kept(moved.module, line.module, wait);
	expect(line.module.positions(wait).rows).not.toEqual(moved.module.positions(wait).rows);
	const differentCall = edit(
		line,
		line.version.text.replace("ship.moor()", "ship.cast()"),
	);
	rebuilt(line.module, differentCall.module, wait);
});

test("reuses ancestors and siblings when an independent nested closure changes", () => {
	const source = `export function quay() {
		return [function north() { return () => 1; }, function south() { return () => 2; }];
	}`;
	const old = revision(source);
	const changed = edit(old, source.replace("() => 1", "() => 10"));
	const nested = (side: string) =>
		old.module.outline.families.find(({ owner }) => owner === `quay/${side}`)!.name;
	kept(old.module, changed.module, "quay/north");
	kept(old.module, changed.module, nested("south"));
	rebuilt(old.module, changed.module, nested("north"));
	const moved = edit(changed, `console.log(0);\n${changed.version.text}`);
	kept(changed.module, moved.module, nested("north"));
	expect(moved.module.family(nested("north")).entry).toBeGreaterThan(
		changed.module.family(nested("north")).entry,
	);
});

test("refreshes the dependency when an equal copied literal starts coming from a shadow", () => {
	const make = (outer: number, inner?: number) => `export function quay() {
		const berth = ${outer};
		{ ${inner === undefined ? "" : `const berth = ${inner};`} return function find() { return berth; }; }
	}`;
	const old = revision(make(4));
	const name = "quay/find";
	const shadow = edit(old, make(4, 4));
	rebuilt(old.module, shadow.module, name);
	expect(shadow.work.misses.dependencies).toBeGreaterThan(0);
	const olderBinding = edit(shadow, make(12, 4));
	kept(shadow.module, olderBinding.module, name);
	const newerBinding = edit(olderBinding, make(12, 8));
	rebuilt(olderBinding.module, newerBinding.module, name);
	expect(newerBinding.work.misses.dependencies).toBeGreaterThan(0);
	const unshadowed = edit(newerBinding, make(12));
	rebuilt(newerBinding.module, unshadowed.module, name);
});

test("checks sibling capture slots after a capture goes away and returns", () => {
	const source = `export function quay(first, second) {
		return [function north() { return first; }, function south() { return second; }];
	}`;
	const old = revision(source);
	const noCapture = edit(old, source.replace("return first", "return 1"));
	rebuilt(old.module, noCapture.module, "quay/north");
	kept(old.module, noCapture.module, "quay/south");
	const restored = edit(noCapture, source);
	rebuilt(noCapture.module, restored.module, "quay/north");
	kept(noCapture.module, restored.module, "quay/south");
});

test("considers a binding anew when eval or a sibling can write it", () => {
	const make = (expression: string) => `export function quay() {
		let berth = 4;
		return [function find() { return berth; }, function alter() { ${expression}; }];
	}`;
	const options = { evalPolicy: true } as const;
	const old = revision(make("0"), undefined, options);
	const captured = edit(old, make("berth = 7"), options);
	rebuilt(old.module, captured.module, "quay/find");
	const exposed = edit(captured, make('eval("berth = 7")'), options);
	const simple = edit(exposed, make('"berth = 7"'), options);
	rebuilt(exposed.module, simple.module, "quay/find");
	kept(old.module, edit(old, make("1"), options).module, "quay/find");
});

test("maps the parameters of a function anew when an arrow function in it reads `arguments` otherwise", () => {
	const make = (read: string, array = "") => `exports.quay = function quay(berth) {
		berth = 2;
		const find = () => { ${array} return ${read}; };
		return find();
	};`;
	const options = { commonJS: ["quay"] };
	const old = revision(make("arguments.length"), undefined, options);
	const element = edit(old, make("arguments[0] + 0"), options);
	const length = edit(element, make("arguments.length"), options);
	const sliced = edit(length, make("Array.prototype.slice.call(arguments)"), options);
	edit(
		sliced,
		make("Array.prototype.slice.call(arguments)", "const Array = berth;"),
		options,
	);
});

test("reopens an isolated leaf with copy and cell facts across a warm build or restart", () => {
	const source = `export function quay(ship) {
		const depth = ship | 0;
		let berth = 2;
		return [function north() { berth = "outer"; }, function south() { return [depth, berth]; }];
	}`;
	const { module, version } = revision(source);
	const name = "quay/south";
	const original = module.family(name);
	expect(original.contextKinds?.size).toBe(1);
	for (const cold of [false, true]) {
		const before = cold
			? decodeResident(encodeResident(version), new NameTable(0))
			: version;
		const reopened = revision(source, before, { previous: module.outline.families });
		expect(reopened.work.ssaBuilds).toBe(0);
		expect(reopened.module.family(name)).toEqual(original);
		expect(reopened.module.positions(name)).toEqual(module.positions(name));
		expect(reopened.work.reconstructed).toBe(cold ? 1 : 0);
		expect(reopened.work.ssaBuilds).toBe(cold ? 2 : 0);
	}
});

test("reconstructs a captured callback and its caller after restoring parse records", () => {
	const source = `export function quay(water) {
		return [function north(ships) { return ships.map((ship) => ship + water); },
			function south(ship) { return ship.moor(); }];
	}`;
	const { module, version } = revision(source);
	const before = decodeResident(encodeResident(version), new NameTable(0));
	const restored = revision(source, before, { previous: module.outline.families });
	const name = "quay/north";
	expect(restored.module.family(name)).toEqual(module.family(name));
	expect(restored.module.positions(name)).toEqual(module.positions(name));
	expect(restored.module.callSites(name)).toEqual(module.callSites(name));
	expect(restored.module.growth(name)).toEqual(module.growth(name));
	expect(restored.work.reconstructed).toBe(1);
	expect(restored.work.ssaBuilds).toBeLessThan(module.outline.families.length);
});

test("rebinds an unchanged tagged template when an earlier site takes its cell", () => {
	const source =
		"export function quay(tag) { return function north() { return tag`water`; }; }";
	const old = revision(source);
	const updated = edit(old, `((text) => text)\`sand\`; ${source}`);
	rebuilt(old.module, updated.module, "quay/north");
	expect(updated.work.misses.dependencies).toBeGreaterThan(0);
});

test("keeps the JSON text from a generated family that was moved", () => {
	const id = "maligator:data:chart";
	const input = `export function quay() {
		return [function north() { return 1; }, function chart() { return __maligator_json('{"depth":4}'); }];
	}`;
	const old = revision(input, undefined, {}, id);
	const moved = input.replace("return 1", "return 100");
	const updated = revision(moved, old.version, {}, id);
	const clean = revision(moved, undefined, {}, id);
	compare(updated.module, clean.module);
	kept(old.module, updated.module, "quay/chart");
	const chart = updated.version.families.declarations
		.get("quay")!
		.families.get("quay/chart")!;
	expect(chart.product.jsonTexts).toEqual(['{"depth":4}']);
});

test("excludes SSA from an unaccepted generation", () => {
	const { version, work } = revision(
		"export function quay(ship) { return () => ship.moor(); }",
	);
	const sources = new ResidentSources();
	sources.keep(
		ID,
		{ module: version, isRestored: false },
		{ keep: true, traceGeneration: 2 },
		work,
	);
	expect(work.retainedBytes).toBeGreaterThan(0);
	expect(sources.get(ID, [[1, 1]])?.module.families).toBeUndefined();
	expect(sources.get(ID, [[1, 2]])?.module.families).toBe(version.families);
});

test("evicts SSA when the resident budget can hold only the parse", () => {
	const { version, work } = revision(
		"export function quay(ship) { return () => ship.moor(); }",
	);
	const { families: _families, ...parsed } = version;
	const hirOnly = new ResidentSources();
	hirOnly.keep(ID, { module: parsed, isRestored: false }, { keep: true });
	const limited = new ResidentSources(hirOnly.bytes);
	limited.keep(ID, { module: version, isRestored: false }, { keep: true }, work);
	expect(limited.bytes).toBe(hirOnly.bytes);
	expect(work.evictions).toBeGreaterThan(0);
});
