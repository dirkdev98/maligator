import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { analyzeLoweredModule } from "../../src/compiler/analyzed-module.ts";
import { analyzeModule, openModule } from "../../src/compiler/analyzed-module.ts";
import type { FamilySummary, ModuleOutline } from "../../src/compiler/analyzed-module.ts";
import { Binder } from "../../src/compiler/frontend/binder.ts";
import { FamilyStore } from "../../src/compiler/frontend/family-store.ts";
import {
	BodyReader,
	Header,
	HEADER_LENGTH,
	HirOp,
} from "../../src/compiler/frontend/hir.ts";
import { DEFAULT_LOCAL } from "../../src/compiler/frontend/module-syntax.ts";
import { lowerModule } from "../../src/compiler/frontend/module.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedProgram, ParseOptions } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import { residentBytes, ResidentBodies } from "../../src/compiler/frontend/resident.ts";
import type { ResidentModule } from "../../src/compiler/frontend/resident.ts";
import { TypeEdits } from "../../src/compiler/frontend/type-syntax-edits.ts";
import * as verification from "../../src/compiler/frontend/verify-hir.ts";
import {
	COMMONJS_WRAPPER,
	ENTRY_LAUNCHER,
	MODULE_BODY,
} from "../../src/compiler/graph.ts";
import { cellSlot, Op } from "../../src/compiler/ir.ts";
import { hostImportKey } from "../../src/compiler/node-host.ts";
import type { RequestAliases } from "../../src/compiler/request-names.ts";
import { JobHandler } from "../../src/driver/job.ts";
import type {
	CompileRequest,
	OutputFault,
	ResidentRequest,
	SavedVersion,
} from "../../src/driver/protocol.ts";
import {
	DamagedResident,
	decodeResident,
	encodeResident,
} from "../../src/driver/resident-record.ts";
import { ResidentSources } from "../../src/driver/resident-sources.ts";
import { sha256, Store } from "../../src/store/store.ts";

test("reuses a lifted default export when an edit changes only the preceding statement", () => {
	const declaration = "export default (value) => value;";
	const before = lowerModule(
		"parcel.mjs",
		"dependency",
		`notify("old");\n${declaration}`,
		{ digest: sha256 },
	);
	expect(before.declarations.some(({ name }) => name === DEFAULT_LOCAL)).toBe(true);
	const { outline } = analyzeLoweredModule(before);
	const after = lowerModule(
		"parcel.mjs",
		"dependency",
		`notify("different");\n${declaration}`,
		{ digest: sha256, previous: outline.families },
	);
	expect(after.declarations.some(({ name }) => name === DEFAULT_LOCAL)).toBe(false);
	const rebuilt = analyzeLoweredModule(after);
	expect(rebuilt.family(DEFAULT_LOCAL).functionName).toBe("default");
});

function reachArrive(source: string) {
	const placement = { reachedEarly: false };
	const open = (previous?: ReadonlyArray<FamilySummary>) =>
		openModule("parcel.mjs", "dependency", source, { digest: sha256, previous });
	const module = open();
	const arrive = module.links.reach!.units.findIndex(({ name }) => name === "arrive");
	expect(arrive).toBeGreaterThanOrEqual(0);
	const before = module.place({ ...placement, unreached: [arrive] });
	const after = open(before.outline.families).place(placement);
	const clean = open().place(placement);
	expect(after.outline).toEqual(clean.outline);
	return { before, after, clean };
}

test("lowers only the newly reached declaration when it changes no bindings", () => {
	const { after, clean } = reachArrive(`
		export function arrive() { return 1; }
		export function report() { return 2; }
	`);
	expect(after.work.declarations).toBe(1);
	expect(after.family("arrive")).toEqual(clean.family("arrive"));
	expect(after.family("report")).toEqual(clean.family("report"));
});

test("lowers a reader whose private cell moves when a newly reached function needs a cell", () => {
	const { before, after, clean } = reachArrive(`
		let tide = 1;
		export function arrive() { tide++; }
		let code = 2;
		code++;
		export function report() { return code; }
		export function keep() { return 3; }
	`);
	const placed = after.work.declarations;
	expect(after.family("report")).toEqual(clean.family("report"));
	// Opening a function that kept its summary would lower it now.
	expect(after.work.declarations).toBe(placed);
	expect(after.family("report")).not.toEqual(before.family("report"));
});

test("keeps an initializer when a newly reached function reads its cell", () => {
	const summary = ({ outline }: ReturnType<typeof reachArrive>["before"]) =>
		outline.families.find(({ name }) => name === MODULE_BODY);
	const { before, after } = reachArrive(`
		import { size } from "./rack.mjs";
		export const total = size;
		export function arrive() { return total; }
	`);
	expect(summary(before)?.optionalInitializer).toBe(true);
	expect(summary(after)?.optionalInitializer).toBeUndefined();
});

function residentEdit(before: string, after: string, reachedEarly = false) {
	const placement = { reachedEarly };
	const settings = { digest: sha256 };
	const retained = { ...accepted(before), families: new FamilyStore() };
	const id = "parcel.mjs";
	const old = openModule(id, "entry", before, settings, undefined, {
		familyStore: retained.families,
	}).place(placement);
	const edited = openModule(
		id,
		"entry",
		after,
		{ ...settings, previous: old.outline.families },
		undefined,
		{ before: retained, familyStore: new FamilyStore() },
	).place(placement);
	const clean = openModule(id, "entry", after, settings).place(placement);
	expect(edited.outline).toEqual(clean.outline);
	return { old, edited, clean };
}

test.each([
	["an unrelated import", 'import "./ledger.mjs";'],
	["an unrelated module cell", "let tide = 1; take(() => tide++);"],
	[
		"an unrelated late table",
		'var Shade = (x => { x[x.Dark = 0] = "Dark"; return x; })(Shade || {});',
	],
	["an unrelated host initializer", 'import "node:path";'],
])("opens a retained optimized function after adding %s", (_, inserted) => {
	const reader = "export function report() { return 7; }";
	const after = `${reader}\n${inserted}`;
	const { edited, clean } = residentEdit(reader, after, true);
	expect(edited.family("report")).toEqual(clean.family("report"));
	const changed = residentEdit(reader.replace("7", "8"), after, true);
	expect(edited.work.declarations).toBe(changed.edited.work.declarations - 1);
});

test("lowers a function again when its imported name comes from a different module", () => {
	const reader = "export function report() { return total; }";
	const { edited, clean } = residentEdit(
		`${reader}\nimport { total } from "./north.mjs";`,
		`${reader}\nimport { total } from "./south.mjs";`,
	);
	expect(edited.outline.families.find(({ name }) => name === "report")?.reads).toEqual([
		{ name: "total", specifier: "./south.mjs" },
	]);
	expect(edited.family("report")).toEqual(clean.family("report"));
});

test("records member reads when the table the reader uses becomes late", () => {
	const reader = "export function report() { return Shade.Dark; }";
	const { edited, clean } = residentEdit(
		`${reader}\nexport var Shade = receive();`,
		`${reader}\nexport var Shade = (x => { x[x.Dark = 0] = "Dark"; return x; })(Shade || {});`,
		true,
	);
	expect(edited.outline.families.find(({ name }) => name === "report")?.members).toEqual([
		{ name: "Shade", specifier: null, fields: ["Dark"] },
	]);
	expect(edited.family("report")).toEqual(clean.family("report"));
});

test("marks the launcher when a new static request needs initialization", () => {
	const before = "export function report() { return 7; }";
	const { edited } = residentEdit(before, `${before}\nimport "./ledger.mjs";`);
	expect(
		edited.outline.families.find(({ name }) => name === ENTRY_LAUNCHER)
			?.initializesImports,
	).toBe(true);
});

test("records a host initializer when the module starts importing it", () => {
	const before = "export function report() { return 7; }";
	const { edited } = residentEdit(before, `${before}\nimport "node:path";`);
	expect(
		edited.outline.families.find(({ name }) => name === MODULE_BODY)?.globals,
	).toContainEqual({ name: hostImportKey("node:path", "default"), optional: false });
});

test("records the required host module again when a CommonJS alias changes", () => {
	const open = (request: string, previous?: ReadonlyArray<FamilySummary>) =>
		openModule("parcel.cjs", "entry", 'module.exports = require("#ledger");', {
			digest: sha256,
			commonJS: [],
			aliases: { "#ledger": { require: request } },
			previous,
		}).place({ reachedEarly: false });
	const old = open("node:path");
	const edited = open("node:process", old.outline.families);
	const clean = open("node:process");
	expect(edited.outline).toEqual(clean.outline);
	expect(
		edited.outline.families.find(({ name }) => name === COMMONJS_WRAPPER)?.globals,
	).toEqual([{ name: hostImportKey("node:process", "default"), optional: false }]);
	expect(edited.family(COMMONJS_WRAPPER)).toEqual(clean.family(COMMONJS_WRAPPER));
});

function exportedSlot(outline: ModuleOutline, name: string): number {
	const entry = outline.exports.find((item) => item.name === name)?.interface;
	if (entry?.kind !== "state") throw new Error(`Missing state export ${name}`);
	return cellSlot(entry.slot);
}

const exportedTide = `let tide = 1;
tide++;
export { tide as current };
export function report() { return tide; }`;

test("keeps an aliased export's slot and its reader when a private cell is inserted above it", () => {
	const after = `let marker = 2; take(() => marker++);\n${exportedTide}`;
	const { old, edited, clean } = residentEdit(exportedTide, after);
	expect(edited.outline.moduleCells).toBe((old.outline.moduleCells ?? 0) + 1);
	expect(exportedSlot(edited.outline, "current")).toBe(
		exportedSlot(old.outline, "current"),
	);
	expect(edited.family("report")).toEqual(clean.family("report"));
	const changed = residentEdit(
		exportedTide.replace("return tide", "return -tide"),
		after,
	);
	expect(edited.work.declarations).toBe(changed.edited.work.declarations - 1);
});

test("lowers a reader whose exported cell moves after inserting an earlier export", () => {
	const { old, edited, clean } = residentEdit(
		exportedTide,
		`export let marker = 2; marker++;\n${exportedTide}`,
	);
	expect(exportedSlot(edited.outline, "current")).toBe(
		exportedSlot(old.outline, "current") + 1,
	);
	const slot = (module: typeof edited) => {
		const { op, c } = module.family("report");
		return cellSlot(c[op.indexOf(Op.ModuleRead)]!);
	};
	expect(slot(edited)).toBe(exportedSlot(edited.outline, "current"));
	expect(edited.family("report")).toEqual(clean.family("report"));
});

test("numbers exported function cells and exported lexical cells in declaration order", () => {
	const { outline } = analyzeModule(
		"parcel.mjs",
		"dependency",
		`
		export function arrive() {}
		arrive = replace;
		export let tide = 1;
		tide++;
	`,
		{ digest: sha256 },
	);
	expect(exportedSlot(outline, "arrive")).toBeLessThan(exportedSlot(outline, "tide"));
});

// The files of a worker share their modules, so one before this can have loaded what is mocked.
vi.hoisted(() => vi.resetModules());
// Only so that a test can take the check away.
vi.mock("../../src/compiler/frontend/verify-hir.ts", { spy: true });
const { verifyFunction } = verification;

/** Puts back every check that a test took away. */
function restoreChecks(): void {
	vi.resetAllMocks();
	vi.restoreAllMocks();
}

/** An accepted version of a module with `text`. */
function accepted(text: string, options: Partial<ParseOptions> = {}): ResidentModule {
	const names = options.names ?? new NameTable(0);
	const grammar: ParseOptions = { goal: "module", ...options, names };
	const parsed = parseProgram(text, grammar);
	if (parsed instanceof Rejection) throw new Error(parsed.message);
	return { text, options: grammar, parsed };
}

const HARBOUR = `import { tide } from "./tide.js";
export const berths = 3;
/** Söme ünits 🚢 */
function moor(ship, at = berths) {
	const lines = [1.5, "bow", \`\${ship} aft\`];
	return () => lines.map((line) => line + at + tide(ship));
}
export function sail(ship) {
	for (let knot = 0; knot < 3; knot++) moor(ship)(knot);
	return import("./chart.js");
}
sail("Meeuw");
`;

describe("the record of a version", () => {
	test("gives the same version back", () => {
		const before = accepted(HARBOUR);
		const bytes = encodeResident(before);
		const after = decodeResident(bytes, new NameTable(1));
		expect(after.text).toBe(HARBOUR);
		expect(encodeResident(after)).toEqual(bytes);
	});

	test("has bodies that pass the checks of new ones, in the table of their reader", () => {
		const names = new NameTable(1);
		const { parsed } = decodeResident(encodeResident(accepted(HARBOUR)), names);
		expect(parsed.functions.map(({ body }) => body[Header.table])).toEqual(
			accepted(HARBOUR).parsed.functions.map(() => names.id),
		);
		for (const written of parsed.functions)
			expect(() => verifyFunction(written, names)).not.toThrow();
	});

	test("doesn't tell which worker made it", () => {
		const first = encodeResident(accepted(HARBOUR, { names: new NameTable(1) }));
		const second = encodeResident(accepted(HARBOUR, { names: new NameTable(7) }));
		expect(second).toEqual(first);
	});

	test.each([
		["is cut off", (bytes: Uint8Array) => bytes.subarray(0, 7)],
		["lost its end", (bytes: Uint8Array) => bytes.subarray(0, -3)],
		[
			"has a header that promises more",
			(bytes: Uint8Array) => {
				const words = new Int32Array(bytes.buffer, 0, 3 + HEADER_LENGTH);
				words[3 + Header.operations]! += 1;
				return bytes;
			},
		],
	])("is refused when it %s", (_, damage) => {
		const damaged = damage(encodeResident(accepted(HARBOUR)));
		expect(() => decodeResident(damaged, new NameTable(0))).toThrow();
	});

	describe("of a version that says something else than its text", () => {
		const TYPED =
			"function moor(ship: string) {\n\treturn tag`${ship}`;\n}\nmoor`aft`;\n";
		const read = (change: (parsed: ParsedProgram) => ParsedProgram) => {
			const module = accepted(TYPED, { dialect: "typescript" });
			const bytes = encodeResident({ ...module, parsed: change(module.parsed) });
			return decodeResident(bytes, new NameTable(0));
		};
		const ranged = (start: number, end: number) => {
			const typeEdits = new TypeEdits();
			typeEdits.add(start, end);
			return typeEdits;
		};

		test.each<[string, (parsed: ParsedProgram) => ParsedProgram]>([
			[
				"a function goes on after its end",
				(parsed) => {
					const [moor] = parsed.functions;
					const body = moor!.body.slice();
					body[Header.length]! += 4;
					return { ...parsed, functions: [{ ...moor!, body }] };
				},
			],
			[
				"a function ends after the text",
				(parsed) => {
					const [moor] = parsed.functions;
					const start = TYPED.length - 4;
					const end = start + moor!.body[Header.length]!;
					return { ...parsed, functions: [{ ...moor!, start, end }] };
				},
			],
			[
				"it lost a line",
				(parsed) => ({
					...parsed,
					program: { ...parsed.program, lineStarts: parsed.program.lineStarts.slice(1) },
				}),
			],
			[
				"a type ends after the text",
				(parsed) => ({ ...parsed, typeEdits: ranged(0, TYPED.length + 1) }),
			],
			[
				"a type ends before it starts",
				(parsed) => ({ ...parsed, typeEdits: ranged(9, 8) }),
			],
			[
				"a template is somewhere else",
				(parsed) => ({
					...parsed,
					templateSites: parsed.templateSites!.map((site) => ({
						...site,
						quasi: site.quasi + 1,
					})),
				}),
			],
			[
				"an import is somewhere else",
				(parsed) => ({
					...parsed,
					program: {
						...parsed.program,
						dynamicImports: [{ start: 3, sourceStart: 5, options: false }],
					},
				}),
			],
		])("is refused when %s", (_, change) => {
			expect(() => read(change)).toThrow(DamagedResident);
		});

		test("is read when nothing is changed", () => {
			expect(read((parsed) => parsed).text).toBe(TYPED);
		});

		test("is refused when it has words that belong to nothing", () => {
			const bytes = encodeResident(accepted(HARBOUR));
			const [words] = new Int32Array(bytes.buffer, 0, 1);
			const longer = new Uint8Array(bytes.length + 4);
			longer.set(bytes.subarray(0, 12 + words!));
			longer.set(bytes.subarray(12 + words!), 16 + words!);
			new Int32Array(longer.buffer, 0, 1)[0] = words! + 4;
			expect(() => decodeResident(longer, new NameTable(0))).toThrow(DamagedResident);
		});
	});

	test("is refused when a function lost those in it", () => {
		const { text, options, parsed } = accepted(HARBOUR);
		const [moor, sail] = parsed.functions;
		const functions = [{ ...moor!, functions: [] }, sail!];
		const bytes = encodeResident({ text, options, parsed: { ...parsed, functions } });
		expect(() => decodeResident(bytes, new NameTable(0))).toThrow(DamagedResident);
	});
});

describe("the versions that a participant keeps", () => {
	const version = (...source: Parameters<typeof accepted>) => ({
		module: accepted(...source),
		isRestored: false,
	});
	const size = residentBytes(accepted(HARBOUR));
	const KEEP = { keep: true };
	/** A new version each time, with names that no other has. */
	const renamed = (edit: number) => `${HARBOUR}var ship${edit};`;

	/** What a participant with room for `limit` has after it parsed three modules. */
	function keptOfThree(limit: number): ResidentSources {
		const sources = new ResidentSources(limit);
		for (const id of ["north.js", "east.js", "south.js"])
			sources.keep(id, version(HARBOUR), KEEP);
		return sources;
	}

	test("are the last ones used that fit its budget", () => {
		const sources = keptOfThree(2.5 * size);
		expect(sources.get("north.js")).toBeUndefined();
		expect(sources.get("east.js")).toBeDefined();
		expect(sources.get("south.js")).toBeDefined();
		expect(sources.bytes).toBeLessThanOrEqual(2.5 * size);
	});

	test("take more than that without a budget", () => {
		expect(keptOfThree(Number.POSITIVE_INFINITY).bytes).toBeGreaterThan(2.5 * size);
	});

	test("don't include one that is larger than the budget", () => {
		const sources = new ResidentSources(size / 2);
		sources.keep("north.js", version(HARBOUR), KEEP);
		expect(sources.get("north.js")).toBeUndefined();
		expect(sources.bytes).toBe(0);
	});

	test("take as much memory after an edit is undone as before it", () => {
		const sources = new ResidentSources();
		const names = new NameTable(0);
		sources.keep("north.js", version(HARBOUR, { names }), KEEP);
		sources.keep("north.js", version(`${HARBOUR}sail(moor);`, { names }), KEEP);
		const held = sources.bytes;
		sources.keep("north.js", version(HARBOUR, { names }), KEEP);
		sources.keep("north.js", version(`${HARBOUR}sail(moor);`, { names }), KEEP);
		expect(sources.bytes).toBe(held);
	});

	test("count all of the bytes that one restored function holds on to", () => {
		const { parsed } = decodeResident(
			encodeResident(accepted(HARBOUR)),
			new NameTable(1),
		);
		const { text, options, parsed: empty } = accepted("");
		const [moor] = parsed.functions;
		const left = { text, options, parsed: { ...empty, functions: [moor!] } };
		expect(residentBytes(left)).toBeGreaterThan(moor!.body.buffer.byteLength);
		expect(moor!.body.buffer.byteLength).toBeGreaterThan(moor!.body.byteLength);
	});

	test("count the texts that their names may hold on to", () => {
		const sources = new ResidentSources();
		const names = new NameTable(0);
		sources.keep("north.js", version(renamed(0), { names }), KEEP);
		const first = sources.bytes;
		sources.keep("north.js", version(renamed(1), { names }), KEEP);
		expect(sources.bytes).toBeGreaterThanOrEqual(first + 2 * HARBOUR.length);
	});

	test("have the names of a rejected one taken into account when the next edit comes", () => {
		const names = new NameTable(0);
		const sources = new ResidentSources();
		sources.keep("north.js", version(HARBOUR, { names }), KEEP);
		const before = sources.bytes;
		parseProgram(`const name = "${"n".repeat(1000)}"; const`, { goal: "module", names });
		const { module } = sources.get("north.js")!;
		expect(sources.bytes).toBeGreaterThanOrEqual(before + 2000);
		expect(sources.bytes).toBeGreaterThanOrEqual(residentBytes(module));
	});

	test.each([
		[
			"accepted",
			(sources: ResidentSources, names: NameTable, edit: number) =>
				sources.keep("north.js", version(renamed(edit), { names }), KEEP),
		],
		[
			"rejected",
			(_: ResidentSources, names: NameTable, edit: number) =>
				void parseProgram(`${renamed(edit)} var`, { goal: "module", names }),
		],
	])("start over with their names after many %s edits", (_, parse) => {
		const sources = new ResidentSources();
		const names = new NameTable(0);
		sources.keep("north.js", version(HARBOUR, { names }), KEEP);
		let edits = 0;
		while (sources.get("north.js") !== undefined && edits < 100)
			parse(sources, names, edits++);
		expect(edits).toBeGreaterThan(1);
		expect(edits).toBeLessThan(50);
		expect(sources.bytes).toBe(0);
	});
});

describe("a table of names that a rejected version added to", () => {
	/** Enough of them for the table to grow, which gives each one another place. */
	const names = Array.from({ length: 2000 }, (_, index) => `berth${index}`);

	test("has the same numbers for the others once it forgets those", () => {
		const table = new NameTable(0);
		const numbers = names.slice(0, 700).map((name) => table.intern(name));
		const { size, bytes } = table;
		for (const name of names) table.intern(name);
		table.truncate(size);
		expect(table.size).toBe(size);
		expect(names.slice(0, 700).map((name) => table.intern(name))).toEqual(numbers);
		expect(table.size).toBe(size);
		// Its places for names stay, which are all that it has more of.
		expect(table.bytes - bytes).toBeLessThan(names.length * 32);
	});

	test("gives a name that it forgot a number like a new one", () => {
		const table = new NameTable(0);
		const { size } = table;
		for (const name of names) table.intern(name);
		table.truncate(size);
		expect(table.intern("berth1999")).toBe(size);
		expect(table.text(size)).toBe("berth1999");
	});
});

/** What a compile job made of a module, how much it read of it and what it lowered. */
interface Compiled {
	readonly outline: NonNullable<
		Extract<ReturnType<JobHandler["handle"]>, { ok: true }>["outline"]
	>;
	/** The key of its version in the store. */
	readonly key: string;
	/** How often it parsed the module: once more if it had to give up on the earlier version. */
	readonly parses: number;
	readonly rebound: number;
	readonly work: {
		readonly parsed: number;
		readonly reused: number;
		readonly restored: number;
		readonly lowered: number;
	};
}

describe("a job for a module that was compiled before", () => {
	let root = "";
	let jobs = 0;
	beforeAll(() => {
		root = mkdtempSync(path.join(tmpdir(), "mal-locality-"));
		new Store(root);
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));
	afterEach(restoreChecks);

	/** A worker with nothing in its memory. */
	const participant = (fault?: OutputFault, limit?: number) =>
		new JobHandler(root, 0, fault, undefined, new ResidentSources(limit));

	/** Has `worker` store everything that its jobs left for that. */
	function save(worker: JobHandler): ReadonlyArray<SavedVersion> {
		const saved: Array<SavedVersion> = [];
		for (let next = worker.saveNext(); next; next = worker.saveNext()) saved.push(next);
		return saved;
	}

	/** Compiles `text`, and with `store` has its version stored as if the build had ended. */
	function compile(
		worker: JobHandler,
		text: string,
		{
			store,
			aliases,
			...resident
		}: Omit<ResidentRequest, "store"> & {
			store?: boolean;
			aliases?: RequestAliases;
		} = {},
		before?: Compiled,
	): Compiled {
		const compiled = reply(
			worker,
			text,
			{ ...resident, ...(store ? { store: keyOf(text) } : {}) },
			before,
			undefined,
			aliases,
		);
		if (store) save(worker);
		return compiled;
	}

	/** Any name will do that another text doesn't have. */
	const keyOf = (text: string) => sha256(`version of ${text}`);
	const isStored = (text: string) =>
		new Store(root).getRecord("bodies", keyOf(text)) !== undefined;

	const storedOf = ({ key }: Compiled) =>
		new Store(root).getByteRecord<object>("bodies", key)!;
	const storeAs = ({ key }: Compiled, module: ResidentModule) =>
		new Store(root).putByteRecord("bodies", key, {
			value: {},
			bytes: encodeResident(module),
		});

	/** Compiles `text`, and leaves what is to be stored. */
	function reply(
		worker: JobHandler,
		text: string,
		resident: ResidentRequest,
		before?: Compiled,
		moduleId = text.includes("interface ") ? "harbour.ts" : "harbour.js",
		aliases?: RequestAliases,
	): Compiled {
		const source = new TextEncoder().encode(text);
		const request: CompileRequest = {
			type: "compile",
			job: ++jobs,
			moduleId,
			role: "dependency",
			goal: /^export /m.test(text) ? "module" : "commonjs",
			digest: sha256(source),
			source,
			frontendSource: "harbour.js",
			aliases,
			previous: before?.outline.families ?? [],
			want: [],
			facts: {},
			output: { kind: "portable" },
			resident,
			graphFacts: { reachedEarly: false },
		};
		const parsing = worker.handle(request);
		if (!parsing.ok) throw new Error(JSON.stringify(parsing.diagnostics ?? parsing));
		// A build looks up what the module re-exports, and then has the same worker go on.
		const discovered = parsing.commonJSDiscovery;
		const lowered =
			discovered === undefined
				? parsing
				: worker.handle({
						...request,
						job: ++jobs,
						resumes: request.job,
						commonJS: discovered.exports,
					});
		if (!lowered.ok) throw new Error(JSON.stringify(lowered));
		const bodies = parsing.frontend!.bodies!;
		return {
			outline: lowered.outline!,
			key: keyOf(text),
			parses: parsing.frontend!.grammar.length,
			rebound: bodies.reboundBodies,
			work: {
				parsed: bodies.parsedBodies,
				reused: bodies.reusedBodies,
				restored: bodies.restoredBodies,
				lowered: lowered.stats.bodyLoads,
			},
		};
	}

	const clean = (text: string) => compile(participant(), text).outline;

	/** Compiles `after` where `before` was, with that from memory or, on a new worker, the store. */
	function edited(
		from: "memory" | "the store",
		before: string,
		after: string,
		fault?: OutputFault,
	): Compiled {
		const first = participant(fault);
		const old = compile(first, before, { keep: true, store: true });
		const second = from === "memory" ? first : participant(fault);
		return compile(second, after, { stored: old.key, keep: true }, old);
	}

	test.each(["memory", "the store"] as const)(
		"lowers only the reader whose module binding changed using bodies from %s",
		(from) => {
			const readers = Array.from({ length: 16 }, (_, index) => {
				const reads = Array(8).fill(`typeof missing${index}`).join(" + ");
				return `export function read${index}() { return ${reads}; }`;
			}).join("\n");
			const updated = `${readers}\nconst missing7 = 1;`;
			for (const [before, after] of [
				[readers, updated],
				[updated, readers],
			] as const) {
				const { outline, rebound, work } = edited(from, before, after);
				expect(outline).toEqual(clean(after));
				expect(work).toMatchObject({ parsed: 0, reused: 16 });
				expect(rebound).toBe(1);
			}
		},
	);

	const LEAVES = `let total = 0;
function port(x) {
	return x.valueOf() + 1;
}
function starboard(x) {
	return x.valueOf() + 2;
}
export function count(x) {
	total += port(x) + starboard(x);
	return total;
}
`;

	describe.each(["memory", "the store"] as const)("with that version in %s", (from) => {
		test("parses and lowers only the function that was edited", () => {
			const { work } = edited(from, LEAVES, LEAVES.replace("+ 2", "+ 20"));
			expect(work).toEqual({
				parsed: 1,
				reused: 2,
				restored: from === "memory" ? 0 : 3,
				lowered: 1,
			});
		});

		test("parses and lowers only the function that was inserted", () => {
			const inserted = `function bow(x) {\n\treturn x;\n}\n${LEAVES}`;
			const { work } = edited(from, LEAVES, inserted);
			expect(work).toMatchObject({ parsed: 1, reused: 3, lowered: 1 });
		});

		test("lowers a function that wasn't edited if a name in it stands for something else", () => {
			const { work } = edited(from, LEAVES, LEAVES.replace("let total", "const total"));
			expect(work).toMatchObject({ parsed: 0, reused: 3 });
			expect(work.lowered).toBeGreaterThan(0);
		});
	});

	describe.each(["memory", "the store"] as const)(
		"with 130 functions that have a name in them, from %s",
		(from) => {
			const others = Array.from(
				{ length: 128 },
				(_, index) => `function read${index}(o) {\n\treturn o.status + ${index};\n}\n`,
			).join("");
			const own = "function own(status) {\n\treturn status;\n}\n";
			const asks = "function asks() {\n\treturn typeof status;\n}\n";
			const text = `${others}${own}${asks}export { read0, own, asks };\n`;

			test.each([
				["a constant", "const status = 1;\n"],
				["a variable", "let status = 1;\n"],
				["a function", "function status() {}\n"],
				["an import", 'import { status } from "./dock.js";\n'],
			])("lowers only what uses %s that is added with it", (_, added) => {
				for (const [before, after] of [
					[text, text + added],
					[text + added, text],
				] as const) {
					const { outline, rebound, work } = edited(from, before, after);
					expect(outline).toEqual(clean(after));
					expect(rebound).toBe(1);
					expect(work).toMatchObject({ parsed: Number(after.includes("status() {}")) });
				}
			});

			test.each([
				["a name of a function", "status"],
				["a constant that nothing uses", "tide"],
			])("lowers none for a write to a local variable with %s", (_, name) => {
				const before = `${text}export function set() { let ${name}; ${name} = 1; }\n`;
				const after = before.replace("= 1", "= 2");
				const { outline, rebound, work } = edited(from, before, after);
				expect(outline).toEqual(clean(after));
				expect(rebound).toBe(0);
				expect(work).toMatchObject({ parsed: 1, lowered: 1 });
			});
		},
	);

	describe.each(["memory", "the store"] as const)(
		"parses no function again for text that only looks like code, from %s",
		(from) => {
			const others = Array.from(
				{ length: 128 },
				(_, index) => `function read${index}(o) {\n\treturn o.x + ${index};\n}\n`,
			).join("");
			const text = `${others}export { read0 };\n`;

			test.each([
				"// var ||",
				"// if Map =",
				"// eval(",
				'// (function (x) { x[x["A"] = 0] = "A" })(x || (x = {}))',
				"// Object.defineProperty(Math, 'x')",
				"// \\u0061 \\x61",
				"// this arguments new.target",
				"'var ||';",
				"/* import.meta require module.createRequire */",
				"// <T>(x: T) => enum namespace",
			])("%s", (added) => {
				const after = `${text}${added}\n`;
				const { outline, rebound, work } = edited(from, text, after);
				expect(outline).toEqual(clean(after));
				expect(work).toMatchObject({ parsed: 0, reused: 128 });
				expect(rebound).toBe(0);
			});

			test("nor for code that has any of it", () => {
				const after = `${text}var kind = o || {};\nif (kind) Map = kind;\n`;
				const { outline, work } = edited(from, text, after);
				expect(outline).toEqual(clean(after));
				expect(outline.lockedWrites).toHaveLength(1);
				expect(work).toMatchObject({ parsed: 0, reused: 128 });
			});
		},
	);

	// The check that sees to each edit, taken away.
	const ignoreText = () =>
		void vi.spyOn(ResidentBodies.prototype, "isSame").mockReturnValue(true);
	const ignoreSites = () =>
		void vi.spyOn(ResidentBodies.prototype, "sites").mockReturnValue(undefined);
	const ignorePrivateNames = () =>
		void vi.spyOn(ResidentBodies.prototype, "usePrivateNames").mockReturnValue(undefined);
	const ignoreOuterNames = () =>
		void vi.spyOn(Binder.prototype, "recall").mockReturnValue(undefined);
	const ignoreTokens = () =>
		void vi
			.spyOn(ResidentBodies.prototype, "settle")
			.mockImplementation(({ written }) => written);

	describe.each([
		{
			edit: "of a function, with as much text",
			before: LEAVES,
			after: LEAVES.replace("+ 2", "+ 9"),
			suppress: ignoreText,
		},
		{
			edit: "of a string in a method",
			before: 'export const flags = { hoist() { return "red"; } };\n',
			after: 'export const flags = { hoist() { return "tan"; } };\n',
			suppress: ignoreText,
		},
		{
			edit: "that swaps two functions which nothing tells apart",
			before:
				"export const both = [function () { return 1; }, function () { return 2; }];\n",
			after:
				"export const both = [function () { return 2; }, function () { return 1; }];\n",
			suppress: ignoreText,
		},
		{
			edit: "in front of a function that loads a module",
			before:
				'let pace = 1;\nfunction chart() {\n\treturn import("./chart.js");\n}\nexport const open = chart(pace++);\n',
			after:
				'let pace = 100;\nfunction chart() {\n\treturn import("./chart.js");\n}\nexport const open = chart(pace++);\n',
			suppress: ignoreSites,
		},
		{
			edit: "that inserts a function which takes a global's name",
			before: "export function next(x) {\n\treturn Number(x) + 1;\n}\n",
			after:
				"function Number() {\n\treturn 41;\n}\nexport function next(x) {\n\treturn Number(x) + 1;\n}\n",
			fault: "ignore-bindings" as const,
		},
		{
			edit: "that has a constant change",
			before: "let berths = 2;\nexport function read() {\n\treturn berths;\n}\n",
			after:
				"let berths = 2;\nexport function read() {\n\treturn berths;\n}\nexport const fill = () => berths++;\n",
			fault: "ignore-bindings" as const,
		},
		{
			edit: "that has a captured name change around a function that stays",
			before:
				"export function dock(n) {\n\tfunction read() {\n\t\treturn n;\n\t}\n\treturn read;\n}\n",
			after:
				"export function dock(m) {\n\tfunction read() {\n\t\treturn n;\n\t}\n\treturn read;\n}\n",
			suppress: ignoreOuterNames,
		},
		{
			edit: "that writes to a captured name behind the function that stays",
			before:
				"export function dock(n) {\n\treturn () => {\n\t\tfunction read() {\n\t\t\treturn n;\n\t\t}\n\t\treturn read;\n\t};\n}\n",
			after:
				"export function dock(n) {\n\treturn () => {\n\t\tfunction read() {\n\t\t\treturn n;\n\t\t}\n\t\tn = 4;\n\t\treturn read;\n\t};\n}\n",
			suppress: ignoreOuterNames,
		},
		{
			edit: "of what follows an arrow function without braces",
			before: "let sum = 1;\nexport const read = () => sum\n;+1;\n",
			after: "let sum = 1;\nexport const read = () => sum\n+1;\n",
			suppress: ignoreTokens,
		},
	])(
		"gives what a clean job gives after an edit $edit",
		({ before, after, suppress, fault }) => {
			test.each(["memory", "the store"] as const)("from %s", (from) => {
				const { outline, parses } = edited(from, before, after);
				expect({ outline, parses }).toEqual({ outline: clean(after), parses: 1 });
			});

			test("which it doesn't without its check", () => {
				suppress?.();
				const { outline, parses } = edited("memory", before, after, fault);
				restoreChecks();
				expect({ outline, parses }).not.toEqual({ outline: clean(after), parses: 1 });
			});
		},
	);

	const sign = "export function sign(tag) {\n\treturn tag`north`;\n}\n";
	const lamp = "export function lamp(tag) {\n\treturn tag`south`;\n}\n";
	const loads = (request: string) => `import { createRequire } from "node:module";
const other = (x) => x;
let get;
get = other;
export function load() {
	return get("${request}");
}
`;
	const chart = 'export function chart() {\n\treturn import("#chart");\n}\n';
	const loop = `interface Ship {}
type Hull = Ship;
type spin = Ship;
export const turn = function spin(ship: Ship, times: number) {
	const hull: Hull = ship;
	if (times === 0) return hull;
	return \\u0073pin(ship, times - 1);
};
`;

	const beacon = "export const beacon = 1;\n";
	const pier = `export function pier(ship) {
	return { __proto__: ship, moor() { return super.moor(); } };
}
`;
	const crane = `function crane(hoist) {
	function hoist() {}
	return () => hoist--;
}
export { crane };
`;

	// The text of the function that is named stays, and so does all that its names stand for.
	describe.each<{
		edit: string;
		stays: string;
		before: string;
		after: string;
		aliases?: readonly [RequestAliases, RequestAliases];
	}>([
		{
			edit: "that has two tagged templates trade places",
			stays: "sign",
			before: `${sign}${lamp}`,
			after: `${lamp.replace("south", "seven")}${sign}`,
		},
		{
			edit: "that makes what a call uses a loader",
			stays: "load",
			before: loads("/charts/north.js"),
			after: loads("/charts/north.js").replace("= other", "= createRequire"),
		},
		{
			edit: "that has the request of a call go through an alias",
			stays: "load",
			before: loads("chart"),
			after: loads("chart").replace("= other", '= createRequire("/charts/north.js")'),
			aliases: [{ chart: "node:path" }, { chart: "node:path" }],
		},
		{
			edit: "that comes with another alias",
			stays: "chart",
			before: chart,
			after: `${chart}// Drawn again.\n`,
			aliases: [{ "#chart": "node:fs" }, { "#chart": "node:path" }],
		},
		{
			edit: "of a type that is called like a function",
			stays: "turn",
			before: loop,
			after: loop.replace("hull: Hull", "hull: spin"),
		},
		{
			edit: "above an object whose methods use `super`",
			stays: "pier",
			before: pier,
			after: `${beacon}${pier}`,
		},
		{
			edit: "above the first function, which has a function in place of a parameter",
			stays: "crane",
			before: crane,
			after: `${beacon}${crane}`,
		},
	])(
		"gives what a clean job gives after an edit $edit",
		({ stays, before, after, aliases: [first, second] = [{}, {}] }) => {
			const cleanly = (text: string, aliases: RequestAliases) =>
				compile(participant(), text, { aliases }).outline;

			test.each(["memory", "the store"] as const)("from %s", (from) => {
				const worker = participant();
				const old = compile(worker, before, { keep: true, store: true, aliases: first });
				const next = from === "memory" ? worker : participant();
				const edit = compile(
					next,
					after,
					{ stored: old.key, keep: true, aliases: second },
					old,
				);
				expect(edit.outline).toEqual(cleanly(after, second));
				expect(edit.outline.families.map(({ name }) => name)).toContain(stays);
			});

			test("with the summaries of the version before only", () => {
				const file = after.includes("interface ") ? "harbour.ts" : "harbour.js";
				const analyze = (
					text: string,
					aliases: RequestAliases,
					previous?: Compiled["outline"]["families"],
				) =>
					analyzeModule(file, "dependency", text, { digest: sha256, aliases, previous });
				const old = analyze(before, first);
				const edit = analyze(after, second, old.outline.families);
				expect(edit.outline).toEqual(analyze(after, second).outline);
				// It throws if the record of the function isn't what the text gives now.
				expect(() => edit.family(stays)).not.toThrow();
			});
		},
	);

	// The request keeps its text, as `get` can be any function to who reads only the call.
	test.each(["memory", "the store"] as const)(
		"installs the built-in of another alias that a loader by another name asks for, from %s",
		(from) => {
			const text = 'const get = require;\nmodule.exports = get("chart");\n';
			const worker = participant();
			const old = compile(worker, text, {
				keep: true,
				store: true,
				aliases: { chart: "node:fs" },
			});
			const aliases = { chart: "node:path" };
			const { outline } = compile(
				from === "memory" ? worker : participant(),
				text,
				{ stored: old.key, keep: true, aliases },
				old,
			);
			expect(outline).toEqual(compile(participant(), text, { aliases }).outline);
			expect(
				outline.families.flatMap(({ globals }) => globals.map(({ name }) => name)),
			).toContain("node:path#default");
		},
	);

	const reads = "export function read() {return 1}";
	// What is left of each type is longer than what was written there.
	describe.each([
		["a string that an assertion keeps from being a directive", '"harbour" as const;\n'],
		[
			"powers of values with an assertion",
			"const a=-2 as number ** 2;\nconst b=-3 as number ** 2;\n",
		],
		[
			"arrow functions with a return type of no ASCII on their line",
			"type 文 = number;\nconst a = ():\n文 => 1;\nconst b = ():\n文 => 2;\n",
		],
	])("gives what a clean job gives after an edit of a function behind %s", (_, above) => {
		const before = `interface Ship {}\n${above}${reads}`;
		const after = before.replace("return 1", "return 7");

		test.each(["memory", "the store"] as const)("from %s", (from) => {
			const { outline, work } = edited(from, before, after);
			expect(outline).toEqual(clean(after));
			expect(work.lowered).toBe(1);
		});

		test("with the summaries of the version before only", () => {
			const analyze = (text: string, previous?: Compiled["outline"]["families"]) =>
				analyzeLoweredModule(
					lowerModule("harbour.ts", "dependency", text, {
						digest: sha256,
						previous,
					}),
				);
			const old = analyze(before);
			const edit = analyze(after, old.outline.families);
			expect(edit.outline).toEqual(analyze(after).outline);
			// It throws if the record of the function isn't what the text gives now.
			expect(() => edit.family("read")).not.toThrow();
		});
	});

	test("keeps what an arrow function that stays uses of the one around it", () => {
		const before = `export function ship(length) {
	const read = () => {
		return [this, arguments, new.target];
	};
	return [length, read];
}
`;
		const after = before.replace("[length,", "[length + 1,");
		const { outline, work } = edited("memory", before, after);
		expect(outline).toEqual(clean(after));
		expect(work.reused).toBe(1);
	});

	describe("fails in a function that wasn't edited", () => {
		const octal = "function mode() {\n\treturn 0644;\n}\nexports.mode = mode;\n";
		const strict = `"use strict";\n${octal}`;
		const lit =
			"export class Buoy {\n\t#light = 1;\n\tread() {\n\t\treturn this.#light;\n\t}\n}\n";
		const unlit = lit.replace("#light = 1", "light = 1");
		const errorOf = (run: () => unknown) => {
			try {
				run();
				return undefined;
			} catch (error) {
				return (error as Error).message;
			}
		};

		test.each([
			["a number that strict code can't have", "memory", octal, strict],
			["a number that strict code can't have", "the store", octal, strict],
			["a private name that is gone", "memory", lit, unlit],
			["a private name that is gone", "the store", lit, unlit],
		] as const)("as a clean job does for %s, from %s", (_, from, before, after) => {
			const expected = errorOf(() => clean(after));
			expect(expected).toBeDefined();
			expect(errorOf(() => edited(from, before, after))).toBe(expected);
		});

		// Only a method can have these types, and its body doesn't say that it had them.
		describe.each([
			["a result type", "(ship: Ship): void {}"],
			["an optional parameter", "(ship?: Ship) {}"],
			["a type for `this`", "(this: Ship, ship: Ship) {}"],
		])("as a clean job does for a method with %s that becomes a setter", (_, method) => {
			test.each([
				["a class, from memory", "memory", "export class Pier {", "}"],
				["a class, from the store", "the store", "export class Pier {", "}"],
				["an object, from memory", "memory", "export const pier = {", "};"],
			] as const)("of %s", (_, from, open, close) => {
				const before = `interface Ship {}\n${open} moor${method} ${close}\n`;
				const after = before.replace("moor", "set moor");
				const expected = errorOf(() => clean(after));
				expect(expected).toBeDefined();
				expect(errorOf(() => edited(from, before, after))).toBe(expected);
			});
		});

		test("which it doesn't for the number without a look at what is around it", () => {
			ignoreText();
			expect(errorOf(() => edited("memory", octal, strict))).toBeUndefined();
		});

		// The job has another way to find out: nothing lowers a private name without its class.
		test("which the parser doesn't for the private name without asking for it again", () => {
			const parse = () => {
				const before = accepted(lit);
				const resident = new ResidentBodies(before, unlit, before.options);
				return parseProgram(unlit, { ...before.options, resident });
			};
			expect(parse()).toBeInstanceOf(Rejection);
			ignorePrivateNames();
			expect(parse()).not.toBeInstanceOf(Rejection);
		});
	});

	test.each([
		["", "memory"],
		["", "the store"],
		[" that re-exports another", "memory"],
		[" that re-exports another", "the store"],
	] as const)(
		"parses only the function that was edited in a CommonJS module%s, from %s",
		(reexports, from) => {
			const before = `function port(x) {
	return x.valueOf() + 1;
}
exports.count = function (x) {
	return port(x);
};
${reexports === "" ? "" : 'module.exports = require("./other.js");\n'}`;
			const after = before.replace("+ 1", "+ 9");
			const { outline, work } = edited(from, before, after);
			expect(outline).toEqual(clean(after));
			expect(work).toMatchObject({ parsed: 1, reused: 1 });
		},
	);

	describe.each(["memory", "the store"] as const)(
		"in a TypeScript module with that version in %s",
		(from) => {
			const typed = `interface Ship {
	length: number;
}
function fits<T extends Ship>(ship: T, berth: number = 9): boolean {
	return (ship as Ship).length < berth;
}
type Flag = "red" | "tan";
function hoist(flag: Flag, times?: number): Flag {
	return times! > 1 ? "tan" : (flag satisfies Flag);
}
function free(berth: number): number {
	return berth.valueOf() + 1;
}
export function moor(ship: Ship): boolean | Flag {
	return fits<Ship>(ship) || free(2) > 2 || hoist("red");
}
`;

			test("parses and lowers only the function that was edited", () => {
				const after = typed.replace("+ 1", "+ 9");
				const { outline, work } = edited(from, typed, after);
				expect(outline).toEqual(clean(after));
				expect(work).toMatchObject({ parsed: 1, reused: 3, lowered: 1 });
			});

			test("goes on to do so in the functions that it took over", () => {
				const first = typed.replace("+ 1", "+ 9");
				const second = first.replace(": number = 9", ": number = 90");
				const worker = participant();
				const old = compile(worker, typed, { keep: true, store: true });
				const next = from === "memory" ? worker : participant();
				const edit = compile(next, first, { stored: old.key, keep: true }, old);
				const { outline, work } = compile(next, second, { keep: true }, edit);
				expect(outline).toEqual(clean(second));
				expect(work).toMatchObject({ parsed: 1, reused: 3, lowered: 1 });
			});

			test.each([
				["a member of an interface", "length: number", "length: number | bigint", 0],
				["a type alias", '"red" | "tan"', '"red" | "tan" | "blue"', 0],
				["the annotation of a parameter", "times?: number", "times?: bigint", 1],
				["the constraint of a type parameter", "T extends Ship", "T extends Flag", 1],
			])("changes no record for an edit of %s", (_, type, other, parsed) => {
				const after = typed.replace(type, other);
				const { outline, work } = edited(from, typed, after);
				expect(outline).toEqual(clean(typed));
				expect(work).toMatchObject({ parsed, reused: 4 - parsed, lowered: 0 });
			});
		},
	);

	describe("in a module with an enum and writes to built-ins", () => {
		const tides = `var Tide;
(function (Tide) {
	Tide[Tide["Low"] = 0] = "Low";
	Tide[Tide["High"] = 1] = "High";
})(Tide || (Tide = {}));
function seal(list) {
	if (typeof Array.prototype.map === "function") return list;
	Array.prototype.map = seal;
	return list;
}
function open(list) {
	Array.prototype.filter = seal;
	return list;
}
function count(x) {
	return x.valueOf() + Tide.High;
}
export { Tide, seal, open, count };
`;
		const after = tides.replace("+ Tide.High", "- Tide.High");

		test.each(["memory", "the store"] as const)(
			"parses only the function that was edited, with that version in %s",
			(from) => {
				const { outline, work } = edited(from, tides, after);
				expect(outline).toEqual(clean(after));
				expect(outline.objects).toHaveLength(1);
				expect(outline.lockedWrites).toHaveLength(1);
				expect(work).toMatchObject({ parsed: 1, reused: 3, lowered: 1 });
			},
		);
	});

	test("reads no operation of the functions that stay", () => {
		/** How many operations it reads for an edit beside `count` other functions. */
		const readBeside = (count: number) => {
			const others = Array.from(
				{ length: count },
				(_, index) =>
					`function berth${index}(x) {\n\treturn x.valueOf() + ${index};\n}\n`,
			);
			const text = `${others.join("")}export function port(x) {\n\treturn x.valueOf();\n}\n`;
			const worker = participant();
			const old = compile(worker, text, { keep: true });
			const next = vi.spyOn(BodyReader.prototype, "next");
			const after = text.replace("return x.valueOf();", "return x.valueOf() * 2;");
			compile(worker, after, { keep: true }, old);
			const { length } = next.mock.calls;
			next.mockRestore();
			return length;
		};
		expect(readBeside(128)).toBe(readBeside(8));
	});

	describe("after an edit that is no program", () => {
		const long = "n".repeat(1000);
		const broken = `${LEAVES}const name = "${long}";\nconst`;
		const namesOf = (sources: ResidentSources) => {
			const { names } = sources.get("harbour.js")!.module.parsed;
			return Array.from({ length: names.size }, (_, name) => names.text(name));
		};

		test("has nothing of it in the version that it goes on from", () => {
			const sources = new ResidentSources();
			const worker = new JobHandler(root, 0, undefined, undefined, sources);
			compile(worker, LEAVES, { keep: true });
			const names = namesOf(sources);
			const { bytes } = sources;
			expect(() => compile(worker, broken, { keep: true })).toThrow();
			expect(namesOf(sources)).toEqual(names);
			expect(sources.bytes).toBe(bytes);
		});

		test("stores nothing of it with the next version", () => {
			const worker = participant();
			compile(worker, LEAVES, { keep: true });
			expect(() => compile(worker, broken, { keep: true })).toThrow();
			const after = compile(worker, LEAVES.replace("+ 2", "+ 21"), {
				keep: true,
				store: true,
			});
			const { bytes } = storedOf(after);
			expect(new TextDecoder().decode(bytes)).not.toContain(long);
		});
	});

	test("starts over with its names after many restarts", () => {
		let old: Compiled | undefined;
		let restarts = 0;
		for (let isWhole = false; !isWhole && restarts < 100; restarts++) {
			const text = `${LEAVES}const ship${restarts} = "${restarts}";\n`;
			const next = compile(participant(), text, { stored: old?.key, store: true }, old);
			isWhole = old !== undefined && next.work.reused === 0;
			old = next;
		}
		expect(restarts).toBeGreaterThan(3);
		expect(restarts).toBeLessThan(50);
	});

	test("goes on from the last version that it accepted", () => {
		const worker = participant();
		const first = compile(worker, LEAVES, { keep: true });
		expect(() => compile(worker, `${LEAVES}var`, { keep: true })).toThrow("Unexpected");
		const { work } = compile(worker, `${LEAVES}total;`, { keep: true }, first);
		expect(work).toMatchObject({ parsed: 0, reused: 3 });
	});

	test("takes the stored version if there is no room for one in memory", () => {
		compile(participant(), LEAVES, { store: true });
		const worker = participant(undefined, 0);
		const old = compile(worker, LEAVES, { keep: true });
		const after = LEAVES.replace("+ 2", "+ 9");
		const { outline, work } = compile(worker, after, { stored: old.key }, old);
		expect(outline).toEqual(clean(after));
		expect(work).toEqual({ parsed: 1, reused: 2, restored: 3, lowered: 1 });
	});

	describe("leaves its version for the store", () => {
		const after = LEAVES.replace("+ 2", "+ 9");
		const store = (text: string) => ({ store: keyOf(text) });

		test("and stores nothing before it is asked to", () => {
			const source = `${LEAVES}total++;`;
			const worker = participant();
			reply(worker, source, store(source));
			expect(isStored(source)).toBe(false);
			const saved = save(worker);
			expect(saved).toEqual([{ bytes: expect.any(Number) as number }]);
			expect(isStored(source)).toBe(true);
		});

		test("and goes on from it before it is there", () => {
			const worker = participant();
			const old = reply(worker, LEAVES, store(LEAVES));
			const { outline, work } = compile(worker, after, { stored: old.key }, old);
			expect(outline).toEqual(clean(after));
			expect(work).toMatchObject({ parsed: 1, reused: 2, restored: 0 });
		});

		test("and forgets it once it is there, if no later build of the session needs it", () => {
			const sources = new ResidentSources();
			const worker = new JobHandler(root, 0, undefined, undefined, sources);
			reply(worker, LEAVES, store(LEAVES));
			expect(sources.bytes).toBeGreaterThan(0);
			save(worker);
			expect(sources.bytes).toBe(0);
		});

		test("and doesn't store the same revision twice", () => {
			compile(participant(), LEAVES, { store: true });
			const worker = participant();
			reply(worker, LEAVES, { stored: keyOf(LEAVES), ...store(LEAVES) });
			expect(save(worker)).toEqual([]);
		});

		test("and runs a job that comes meanwhile first", async () => {
			const sources = ["one", "two", "three"].map((name) => `${LEAVES}var ${name};`);
			const worker = participant();
			// The next version of a module replaces the one before it, so each is of another one.
			for (const [index, source] of sources.entries())
				reply(worker, source, store(source), undefined, `berth${index}.js`);
			const { promise, resolve } = Promise.withResolvers<void>();
			let savedBefore = 0;
			worker.startSaving(() => {
				savedBefore++;
				// As a message would, before the turn in which the next one is stored.
				queueMicrotask(() => {
					reply(worker, after, {});
					resolve();
				});
			});
			await promise;
			// Any of these turns could store another one.
			for (const _ of sources) await nextTurn();
			expect(savedBefore).toBe(1);
			expect(sources.map(isStored)).toEqual([true, false, false]);
			expect(save(worker)).toHaveLength(2);
			expect(sources.map(isStored)).toEqual([true, true, true]);
		});

		test("and fails nothing if it can't be written", () => {
			const worker = participant();
			const source = `${LEAVES}total--;`;
			const old = reply(worker, source, store(source));
			vi.spyOn(Store.prototype, "putByteRecord").mockImplementation(() => {
				throw new Error("no space left");
			});
			expect(save(worker)).toEqual([{ bytes: undefined }]);
			restoreChecks();
			const next = source.replace("+ 2", "+ 9");
			const { outline, work } = compile(participant(), next, { stored: old.key }, old);
			expect(outline).toEqual(clean(next));
			expect(work).toMatchObject({ parsed: 3, reused: 0, restored: 0, lowered: 1 });
		});
	});

	describe("without the bytes that it wants from the store", () => {
		const after = LEAVES.replace("+ 1", "+ 9");
		/** An edit of `port` on a new worker, once something happened to what is stored. */
		function afterwards(happens: (file: string) => void): Compiled {
			const old = compile(participant(), LEAVES, { store: true });
			const file = path.join(root, "records", "bodies", `${old.key}.json`);
			happens(file);
			const edit = compile(participant(), after, { stored: old.key }, old);
			rmSync(file, { force: true, recursive: true });
			return edit;
		}
		/** Where the bytes of a record start, after its digest and its envelope. */
		const startOfBytes = (file: Buffer) => file.indexOf("\n", file.indexOf("\n") + 1) + 1;
		/** Has the stored body of `starboard` add 3 instead of 2, in one word. */
		function change(file: string): void {
			const words = (text: string) => {
				const bytes = encodeResident(accepted(text));
				return new Int32Array(
					bytes.buffer,
					0,
					3 + new Int32Array(bytes.buffer, 0, 1)[0]! / 4,
				);
			};
			const other = words(LEAVES.replace("+ 2", "+ 3"));
			const at = words(LEAVES).findIndex((word, index) => word !== other[index]);
			const bytes = readFileSync(file);
			const start = startOfBytes(bytes);
			bytes.writeInt32LE(other[at]!, start + at * Int32Array.BYTES_PER_ELEMENT);
			chmodSync(file, 0o644);
			writeFileSync(file, bytes);
		}

		test.each([
			["were evicted", (file: string) => rmSync(file)],
			["changed", change],
			[
				"can't be read",
				(file: string) => {
					rmSync(file);
					mkdirSync(file);
				},
			],
		])("parses all of the module if they %s", (_, happens) => {
			const { outline, work } = afterwards(happens);
			expect(outline).toEqual(clean(after));
			expect(work).toMatchObject({ parsed: 3, reused: 0, restored: 0, lowered: 1 });
		});

		test("parses all of the module if nothing says which they are", () => {
			const old = compile(participant(), LEAVES, { store: true });
			new Store(root).putRecord("bodies", old.key, {});
			const { outline, work } = compile(participant(), after, { stored: old.key }, old);
			expect(outline).toEqual(clean(after));
			expect(work).toMatchObject({ parsed: 3, reused: 0, restored: 0, lowered: 1 });
		});

		test("takes them as they are if it doesn't check them", () => {
			vi.spyOn(Store.prototype, "getByteRecord").mockImplementation(function (
				this: Store,
				kind,
				key,
			) {
				const file = readFileSync(path.join(this.root, "records", kind, `${key}.json`));
				return { value: { texts: 0 }, bytes: file.subarray(startOfBytes(file)) };
			});
			const { work } = afterwards(change);
			restoreChecks();
			expect(work).toMatchObject({ parsed: 1, reused: 2 });
		});
	});

	test("keeps the statement after a function whose stored version ends too late", () => {
		const call = "sound(2);\n";
		const before = `export function sound(x) {\n\treturn x;\n}\n${call}export function depth(x) {\n\treturn x.valueOf();\n}\n`;
		const after = before.replace("x.valueOf()", "x.valueOf() + 1");
		const old = compile(participant(), before, { store: true });
		const module = decodeResident(storedOf(old).bytes, new NameTable(0));
		const [sound, depth] = module.parsed.functions;
		const body = sound!.body.slice();
		body[Header.length]! += call.length;
		const functions = [{ ...sound!, body }, depth!];
		storeAs(old, { ...module, parsed: { ...module.parsed, functions } });
		const { outline } = compile(participant(), after, { stored: old.key }, old);
		expect(outline).toEqual(clean(after));
	});

	describe("with a stored body that no parser makes", () => {
		const before = `let depth = 1;
export function sound(x) {
	let y = x;
	if (y > 2) y = depth;
	return y;
}
`;
		// The name stands for a variable now, and not for a constant.
		const after = `${before}depth++;\n`;
		/** An edit that lowers the stored `sound` again, with another operand in its first `op`. */
		function sounded(op: number, operand: (before: number) => number): Compiled {
			const old = compile(participant(), before, { store: true });
			const module = decodeResident(storedOf(old).bytes, new NameTable(0));
			const [sound] = module.parsed.functions;
			const body = sound!.body.slice();
			const at = body.findIndex(
				(word, at) => at >= HEADER_LENGTH && (word & 0xff) === op,
			);
			body[at] = (operand(body[at]! >> 8) << 8) | op;
			const functions = [{ ...sound!, body }];
			storeAs(old, { ...module, parsed: { ...module.parsed, functions } });
			return compile(participant(), after, { stored: old.key }, old);
		}

		describe.each([
			["a region that ends elsewhere", HirOp.If, (distance: number) => distance - 1],
			["a slot that it doesn't have", HirOp.ReadBinding, () => 7],
			["an outer name that it doesn't have", HirOp.ReadBinding, () => -7],
		])("such as %s", (_, op, operand) => {
			test("parses the module whole", () => {
				const { outline, parses } = sounded(op, operand);
				expect({ outline, parses }).toEqual({ outline: clean(after), parses: 2 });
			});
		});

		test("doesn't notice a region that ends elsewhere without a check of it", () => {
			vi.mocked(verification.verifyFunction).mockReturnValue(undefined);
			const { parses } = sounded(HirOp.If, (distance) => distance - 1);
			restoreChecks();
			expect(parses).toBe(1);
		});
	});
});
