import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { coreFunctionId } from "../src/compiler/core/core-ir.ts";
import type { CoreProgram } from "../src/compiler/core/core-store.ts";
import { runSemanticAnalysisForGraph } from "../src/compiler/frontend/analyze-module-graph.ts";
import { certifyProgramClosure } from "../src/compiler/frontend/certify-closure.ts";
import { buildModuleGraph } from "../src/compiler/frontend/module-graph.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import {
	compilerProgramFactsFromConfig,
	withProgramClosure,
} from "../src/compiler/shared/compiler-facts.ts";
import {
	coreFunctionNamed,
	coreFunctions,
	coreOperations,
} from "./helpers/core-inspection.ts";
import { inspectStaticValueFunctions } from "./helpers/static-values.ts";

function inspectOptimized<T>(
	files: Readonly<Record<string, string>>,
	inspect: (program: CoreProgram) => T,
	primordials: "locked" | "mutable" = "mutable",
	sourceClosure: "open" | "closed" = "open",
): T {
	const root = mkdtempSync(join(tmpdir(), "mal-module-initialization-"));
	try {
		for (const [name, source] of Object.entries(files))
			writeFileSync(join(root, name), source);
		let inspected: { value: T } | undefined;
		const config = resolveBuildConfig({ engine: { primordials } });
		const graph = buildModuleGraph(join(root, "entry.mjs"));
		const facts = compilerProgramFactsFromConfig(config);
		compileSemanticProgramToProgramImage(runSemanticAnalysisForGraph(graph), {
			facts:
				sourceClosure === "open"
					? facts
					: withProgramClosure(
							facts,
							certifyProgramClosure(graph, config, {
								relocatableArtifact: false,
								hostWireSplicing: false,
							}),
						),
			afterCoreOptimization(program) {
				inspected = { value: inspect(program) };
			},
		});
		if (inspected === undefined) throw new Error("Core optimization did not finish");
		return inspected.value;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function readerOpcodes(
	files: Readonly<Record<string, string>>,
	primordials: "locked" | "mutable" = "mutable",
	sourceClosure: "open" | "closed" = "open",
): ReadonlyArray<string> {
	return inspectOptimized(
		files,
		(program) => {
			const reader = coreFunctionNamed(program, "reader");
			if (reader === undefined) throw new Error("Missing Core function reader");
			return coreOperations(reader).map((operation) => operation.opcode);
		},
		primordials,
		sourceClosure,
	);
}

const entry = `import { reader } from "./limits.mjs"; globalThis.result = reader(3);`;

describe("module bindings initialized before user code", () => {
	it("reads a constant initialized before the module can call out without a TDZ check", () => {
		const opcodes = readerOpcodes({
			"entry.mjs": entry,
			"limits.mjs": `
				const LIMIT = 1_000_000_007;
				const table = { scale: 3, names: ["a", "b"] };
				export function reader(value) { return (value * table.scale) % LIMIT; }
			`,
		});
		expect(opcodes).not.toContain("throwIfTdz");
	});

	it.each([
		["locked", false],
		["mutable", true],
	] as const)(
		"treats intrinsic collections and freezing as initialization with %s primordials",
		(primordials, checked) => {
			const opcodes = readerOpcodes(
				{
					"entry.mjs": entry,
					"limits.mjs": `
						const readers = [reader];
						const NAMES = new Set(["a", "b"]);
						const PAIRS = new Map([["a", 1]]);
						const TABLE = Object.freeze({ scale: 3 });
						const LIMIT = 7;
						export function reader(value) {
							return NAMES.has(value) ? PAIRS.get(value) : (value * TABLE.scale) % LIMIT;
						}
					`,
				},
				primordials,
			);
			expect(opcodes.includes("throwIfTdz")).toBe(checked);
		},
	);

	it("keeps the check when the module can run user code before initializing", () => {
		const opcodes = readerOpcodes({
			"entry.mjs": entry,
			"limits.mjs": `
				export function reader(value) { return value % LIMIT; }
				globalThis.early = (() => { try { return reader(1); } catch { return "tdz"; } })();
				const LIMIT = 7;
			`,
		});
		expect(opcodes).toContain("throwIfTdz");
	});

	it("assigns a binding initialized before the module can call out without a TDZ check", () => {
		const opcodes = readerOpcodes({
			"entry.mjs": entry,
			"limits.mjs": `
				let latest = 0;
				export function reader(value) { latest = value; return value + latest; }
			`,
		});
		expect(opcodes).not.toContain("throwIfTdz");
	});

	it("keeps the write check when the module can call the writer before initializing", () => {
		const opcodes = readerOpcodes({
			"entry.mjs": entry,
			"limits.mjs": `
				export function reader(value) { latest = value; return value + latest; }
				globalThis.early = (() => { try { return reader(1); } catch { return "tdz"; } })();
				let latest = 0;
			`,
		});
		expect(opcodes).toContain("throwIfTdz");
	});

	it("drops the check in an importer although the owner calls out before initializing", () => {
		const opcodes = readerOpcodes({
			"entry.mjs": entry,
			"limits.mjs": `
				import { LIMIT } from "./bound.mjs";
				export function reader(value) { return value % LIMIT; }
			`,
			"bound.mjs": `
				globalThis.early = (() => globalThis.early ?? 1)();
				export const LIMIT = 7;
			`,
		});
		expect(opcodes).not.toContain("throwIfTdz");
	});

	it("reads static namespace members from the exporters' initialized bindings", () => {
		const opcodes = readerOpcodes({
			"entry.mjs": entry,
			"limits.mjs": `
				import * as bound from "./bound.mjs";
				export function reader(value) { return bound.scale(value) % bound.LIMIT; }
			`,
			"bound.mjs": `export const LIMIT = 7; export function scale(value) { return value * 3; }`,
		});
		expect(opcodes.filter((opcode) => opcode.startsWith("loadProperty"))).toEqual([]);
		expect(opcodes).not.toContain("throwIfTdz");
	});

	it.each([
		["import", false],
		["import defer", true],
	] as const)(
		"uses the entry's %s evaluation order for a cyclic export",
		(kind, checked) => {
			const opcodes = readerOpcodes(
				{
					"entry.mjs": `${kind} * as state from "./state.mjs"; function reader() { return state.value; } globalThis.reader = reader;`,
					"state.mjs": `import "./peer.mjs"; export let value = globalThis.initial;`,
					"peer.mjs": `import { value } from "./state.mjs"; try { globalThis.early = value; } catch (e) { globalThis.early = e.name; }`,
				},
				"locked",
				"closed",
			);
			if (checked) expect(opcodes).toContain("loadPropertyStatic");
			else {
				expect(opcodes).toContain("loadGlobal");
				expect(opcodes).not.toContain("throwIfTdz");
			}
		},
	);

	it("keeps the check in an importer that shares an import cycle with the owner", () => {
		const opcodes = readerOpcodes({
			"entry.mjs": entry,
			"limits.mjs": `
				import { LIMIT } from "./bound.mjs";
				export function reader(value) { return value % LIMIT; }
			`,
			"bound.mjs": `
				import { reader } from "./limits.mjs";
				globalThis.early = (() => { try { return reader(1); } catch { return "tdz"; } })();
				export const LIMIT = 7;
			`,
		});
		expect(opcodes).toContain("throwIfTdz");
	});

	it.each([
		["after", false],
		["before", true],
	] as const)(
		"treats a module closure created %s the declaration accordingly",
		(placement, checked) => {
			const reader = "export const reader = (value) => value % LIMIT;";
			const opcodes = readerOpcodes({
				"entry.mjs": entry,
				"limits.mjs": `
					${placement === "before" ? reader : ""}
					globalThis.early = (() => globalThis.early ?? 1)();
					const LIMIT = 7;
					${placement === "after" ? reader : ""}
				`,
			});
			expect(opcodes.includes("throwIfTdz")).toBe(checked);
		},
	);

	it.each([
		["only after the declaration", false, "", "globalThis.result = reader;"],
		["before the declaration", true, "globalThis.early = reader;", ""],
		[
			"through another hoisted function before the declaration",
			true,
			"globalThis.early = relay;",
			"",
		],
	] as const)(
		"treats a hoisted function referenced %s accordingly after a call-out",
		(_placement, checked, before, after) => {
			const opcodes = readerOpcodes({
				"entry.mjs": entry,
				"limits.mjs": `
					globalThis.seed = Number(globalThis.seed ?? "1");
					${before}
					const LIMIT = 7;
					export function reader(value) { return value % LIMIT; }
					function relay(value) { return reader(value); }
					${after}
				`,
			});
			expect(opcodes.includes("throwIfTdz")).toBe(checked);
		},
	);

	it("keeps the check for a module in an import cycle", () => {
		const opcodes = readerOpcodes({
			"entry.mjs": entry,
			"limits.mjs": `
				import "./entry.mjs";
				const LIMIT = 7;
				export function reader(value) { return value % LIMIT; }
			`,
		});
		expect(opcodes).toContain("throwIfTdz");
	});

	it("calls a function declaration of a module in an import cycle directly", () => {
		const opcodes = readerOpcodes(
			{
				"entry.mjs": entry,
				"limits.mjs": `
				import { scale } from "./scale.mjs";
				export function reader(value) { return scale(value) % 7; }
			`,
				"scale.mjs": `
				import { reader } from "./limits.mjs";
				globalThis.early = reader;
				export function scale(value) { return value * 3; }
			`,
			},
			"mutable",
			"closed",
		);
		expect(opcodes).not.toContain("call");
		expect(opcodes).not.toContain("guardFunctionIndex");
	});
});

describe("exported records read by importers", () => {
	function propertyReads(
		record: string,
		read: string,
		primordials: "locked" | "mutable" = "locked",
	): ReadonlyArray<string> {
		return readerOpcodes(
			{
				"entry.mjs": `import { reader } from "./limits.mjs"; globalThis.reader = reader;`,
				"limits.mjs": `import { record } from "./state.mjs"; export function reader(key) { return ${read}; }`,
				"state.mjs": `export const record = ${record};`,
			},
			primordials,
			"closed",
		).filter((opcode) => opcode.startsWith("loadProperty"));
	}

	it("folds a fixed field read beside a computed lookup", () => {
		expect(propertyReads("{ a: 2, b: 3 }", "record.a * 4 + record[key]")).toEqual([
			"loadProperty",
		]);
	});

	it.each([
		["mutable primordials", "{ a: 2, b: 3 }", "mutable"],
		["an own getter", "{ a: 2, get b() { return 3; } }", "locked"],
	] as const)(
		"keeps a fixed field read where a computed lookup can reach %s",
		(_name, record, primordials) => {
			expect(propertyReads(record, "record.a * 4 + record[key]", primordials)).toContain(
				"loadPropertyStatic",
			);
		},
	);

	it("folds a constant field beside an object field", () => {
		expect(propertyReads("{ n: 5, cache: {} }", "[record.n + 1, record.cache]")).toEqual([
			"loadPropertyStatic",
		]);
	});

	it("keeps a field read where a sibling getter can write it", () => {
		expect(
			propertyReads(
				"{ n: 5, get bump() { this.n = 6; return 0; } }",
				"record.bump + record.n",
			),
		).toEqual(["loadPropertyStatic", "loadPropertyStatic"]);
	});
});

function createdFunctionNames(program: CoreProgram): ReadonlyArray<string> {
	const names = new Map(
		coreFunctions(program).map((fn) => [
			fn.id,
			String.fromCodePoint(
				...(program.stringConstants[fn.metadata.nameStringIndex] ?? []),
			),
		]),
	);
	return coreFunctions(program).flatMap((fn) =>
		coreOperations(fn).flatMap(({ opcode, attributes }) =>
			opcode === "createFunction" && typeof attributes.functionIndex === "number"
				? [names.get(coreFunctionId(attributes.functionIndex)) ?? ""]
				: [],
		),
	);
}

describe("module functions called once by their module body", () => {
	it.each([
		["moves a function that updates a module cell into the body", "", false],
		["keeps a function another read can still call", "globalThis.tally = tally;", true],
	] as const)("%s", (_name, exposure, called) => {
		const calls = inspectOptimized(
			{
				"entry.mjs": `
					const stats = { hits: 0, misses: 0 };
					function tally(n) {
						for (let index = 0; index < n; index++)
							if (index % 3 === 0) stats.misses++;
							else stats.hits++;
					}
					${exposure}
					tally(Number(globalThis.count ?? 30));
					globalThis.result = stats.hits - stats.misses;
				`,
			},
			(program) => createdFunctionNames(program).includes("tally"),
			"locked",
			"closed",
		);
		expect(calls).toBe(called);
	});
});

describe("unread module bindings", () => {
	it.each([
		["closed", false],
		["open", true],
	] as const)(
		"drops what only unread exports hold only in a %s program",
		(sourceClosure, kept) => {
			const unread = inspectOptimized(
				{
					"entry.mjs": `import { used } from "./lib.mjs"; globalThis.result = used(3);`,
					"lib.mjs": `
						export function used(value) { return value + 1; }
						export const CONFIG = { retries: 3 };
						export function unused() { return CONFIG.retries; }
					`,
				},
				(program) => ({
					unused: createdFunctionNames(program).includes("unused"),
					config: coreFunctions(program).some((fn) =>
						coreOperations(fn).some(({ opcode }) =>
							[
								"createObject",
								"createObjectShaped",
								"instantiateLiteralTemplate",
							].includes(opcode),
						),
					),
				}),
				"mutable",
				sourceClosure,
			);
			expect(unread).toEqual({ unused: kept, config: kept });
		},
	);

	function namespaceRetention(entry: string, barrel: string) {
		return inspectOptimized(
			{
				"entry.mjs": `import * as ns from "./barrel.mjs"; ${entry}`,
				"barrel.mjs": barrel,
				"state.mjs": `export const x = 5, unused = 9;`,
			},
			(program) => {
				const operations = coreFunctions(program).flatMap((fn) => coreOperations(fn));
				const exportNames = (exports: unknown) =>
					(exports as ReadonlyArray<{ readonly nameStringIndex: number }>)
						.map(({ nameStringIndex }) =>
							String.fromCharCode(...(program.stringConstants[nameStringIndex] ?? [])),
						)
						.join(",");
				return {
					namespaces: [
						...new Set(
							operations.flatMap(({ opcode, attributes }) =>
								opcode === "createModuleNamespace"
									? [exportNames(attributes.exports)]
									: [],
							),
						),
					].sort(),
					unusedExport: operations.some(
						({ opcode, attributes }) =>
							opcode === "createNumber" && attributes.value === 9,
					),
				};
			},
			"locked",
			"closed",
		);
	}

	it.each([
		[
			"drops a namespace whose members all resolve statically",
			"globalThis.result = ns.x;",
			[],
		],
		["keeps a namespace the program observes", "globalThis.ns = ns;", ["unused,x"]],
	] as const)("%s", (_name, entry, namespaces) => {
		expect(namespaceRetention(entry, `export * from "./state.mjs";`)).toEqual({
			namespaces,
			unusedExport: namespaces.length > 0,
		});
	});

	it("keeps a namespace that a dynamic import resolves to", () => {
		expect(
			namespaceRetention(
				`globalThis.loaded = import("./state.mjs");`,
				`export * from "./state.mjs";`,
			),
		).toMatchObject({ namespaces: ["unused,x"], unusedExport: true });
	});

	it("keeps a namespace that an observed namespace exports", () => {
		expect(
			namespaceRetention("globalThis.ns = ns;", `export * as inner from "./state.mjs";`),
		).toEqual({ namespaces: ["inner", "unused,x"], unusedExport: true });
	});
});

function capturedReaders(source: string, names: ReadonlyArray<string>) {
	const inspected = inspectStaticValueFunctions(source, names);
	return Object.fromEntries(
		names.map((name) => [
			name,
			inspected.get(name)!.core.some((operation) => operation.opcode === "throwIfTdz"),
		]),
	);
}

describe("captured bindings initialized before their closures exist", () => {
	it("drops the check for closures created after the declaration", () => {
		expect(
			capturedReaders(
				`function outer(items) {
					const scale = items.length;
					const scaled = (item) => item * scale;
					const fns = [];
					for (let index = 0; index < items.length; index++) {
						const offset = index * 2;
						fns.push(function shifted() { return offset + index + scale; });
					}
					return [items.map(scaled), fns];
				}
				globalThis.outer = outer;`,
				["scaled", "shifted"],
			),
		).toEqual({ scaled: false, shifted: false });
	});

	it("keeps the check where a closure can run before the declaration", () => {
		expect(
			capturedReaders(
				`function outer(kind) {
					function hoisted() { return limit; }
					const before = () => limit;
					const early = [hoisted, before];
					const limit = early.length;
					switch (kind) {
						case 0:
							let late = limit;
							return early;
						default:
							return function skipped() { return late; };
					}
				}
				globalThis.outer = outer;`,
				["hoisted", "before", "skipped"],
			),
		).toEqual({ hoisted: true, before: true, skipped: true });
	});

	it("drops the check for hoisted functions that nothing reaches before the declaration", () => {
		expect(
			capturedReaders(
				`function outer(items) {
					const total = items.reduce((sum, item) => sum + item, 0);
					const scale = total + 1;
					function late() { return scale; }
					function early() { return limit; }
					function relayed() { return limit + 1; }
					function relay() { return relayed(); }
					const keep = [early, relay];
					const limit = keep.length;
					return [late, keep];
				}
				globalThis.outer = outer;`,
				["late", "early", "relayed"],
			),
		).toEqual({ late: false, early: true, relayed: true });
	});

	it("drops the owner's check after a dominating initialization only", () => {
		expect(
			capturedReaders(
				`function after(items) {
					const scale = items.length;
					const scaled = (item) => item * scale;
					return [items.map(scaled), scale];
				}
				function before(flag) {
					const early = flag ? late : 0;
					const late = 1;
					return [early, () => late];
				}
				globalThis.read = [after, before];`,
				["after", "before"],
			),
		).toEqual({ after: false, before: true });
	});

	it("drops the checks on a loop scope's own reads after its initialization", () => {
		expect(
			capturedReaders(
				`function loopAfter(items) {
					const out = [];
					for (const item of items) {
						out.push(() => item);
						out.push(item * 2);
					}
					return out;
				}
				function loopBefore(items) {
					const out = [];
					for (const item of items) {
						out.push(typeof late === "number" ? item : 0);
						let late = item;
						out.push(() => late);
					}
					return out;
				}
				globalThis.read = [loopAfter, loopBefore];`,
				["loopAfter", "loopBefore"],
			),
		).toEqual({ loopAfter: false, loopBefore: true });
	});
});
