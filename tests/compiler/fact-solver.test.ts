import { describe, expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/analyzed-module.ts";
import type { ModuleOutline } from "../../src/compiler/analyzed-module.ts";
import { bindingKey } from "../../src/compiler/exports.ts";
import {
	refreshConstants,
	refreshFacts,
	resolveCalls,
	solveFacts,
	solveProgram,
} from "../../src/compiler/facts.ts";
import type {
	ConstantFact,
	FactGraph,
	FactSolution,
	ProgramFacts,
	SolvedConstant,
} from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { Type } from "../../src/compiler/value-types.ts";
import { sha256 } from "./program.ts";

/**
 * Every state of a three-node reachability problem: six possible edges and a seed
 * per node, so 512 states and every old/new pair between them. A node holds when
 * it reaches a seeded node, which makes cycles justify each other and exposes a
 * solver that keeps a cycle's old answer.
 */
const NODES = ["a", "b", "c"] as const;
const ORDERS = [
	["a", "b", "c"],
	["a", "c", "b"],
	["b", "a", "c"],
	["b", "c", "a"],
	["c", "a", "b"],
	["c", "b", "a"],
] as const;

interface ReachState {
	readonly graph: FactGraph<boolean>;
	readonly edges: ReadonlyMap<string, ReadonlyArray<string>>;
	readonly seeds: ReadonlySet<string>;
	readonly truth: ReadonlyMap<string, boolean>;
}

function reachState(index: number): ReachState {
	const seeds = new Set<string>(NODES.filter((_, bit) => (index & (1 << bit)) !== 0));
	const edges = new Map<string, Array<string>>();
	let bit = 3;
	for (const from of NODES) {
		edges.set(from, []);
		for (const to of NODES) {
			if (from === to) continue;
			if ((index & (1 << bit)) !== 0) edges.get(from)!.push(to);
			bit++;
		}
	}
	const reaches = (from: string): boolean => {
		const seen = new Set([from]);
		const work = [from];
		while (work.length > 0) {
			const node = work.pop()!;
			if (seeds.has(node)) return true;
			for (const next of edges.get(node)!) {
				if (seen.has(next)) continue;
				seen.add(next);
				work.push(next);
			}
		}
		return false;
	};
	return {
		edges,
		seeds,
		truth: new Map(NODES.map((node) => [node, reaches(node)])),
		graph: {
			nodes: NODES,
			dependencies: (node) => edges.get(node)!,
			transfer: (node, value) => seeds.has(node) || edges.get(node)!.some(value),
			bottom: false,
			join: (left, right) => left || right,
			equal: (left, right) => left === right,
		},
	};
}

const STATES = Array.from({ length: 512 }, (_, index) => reachState(index));
const SOLVED = STATES.map((state) => solveFacts(state.graph));

/** The nodes whose seed or outgoing edges differ between two states. */
function changedNodes(before: ReachState, after: ReachState): Set<string> {
	return new Set(
		NODES.filter(
			(node) =>
				before.seeds.has(node) !== after.seeds.has(node) ||
				before.edges.get(node)!.join() !== after.edges.get(node)!.join(),
		),
	);
}

function matchesTruth(solution: FactSolution<boolean>, state: ReachState): boolean {
	return NODES.every((node) => solution.values.get(node) === state.truth.get(node));
}

/** Refreshes every old/new pair and counts results that differ from the new state's truth. */
function wrongRefreshes(orders: ReadonlyArray<ReadonlyArray<string>>): number {
	let wrong = 0;
	for (const [from, before] of STATES.entries()) {
		for (const after of STATES) {
			const dirty = changedNodes(before, after);
			for (const order of orders) {
				const refreshed = refreshFacts(after.graph, SOLVED[from], dirty, {
					reset: true,
					order,
				});
				if (!matchesTruth(refreshed, after)) wrong++;
			}
		}
	}
	return wrong;
}

describe("fact solver", () => {
	test("a fresh solve finds every node that reaches a seed", () => {
		expect(STATES.filter((state, index) => !matchesTruth(SOLVED[index]!, state))).toEqual(
			[],
		);
	});

	test("refreshing any old solution after any change agrees with the truth in every visit order", () => {
		expect(wrongRefreshes(ORDERS)).toBe(0);
	});

	test("a refresh that starts cycles from their old values keeps answers no seed justifies", () => {
		const graph = (seeded: boolean): FactGraph<boolean> => ({
			nodes: ["a", "b"],
			dependencies: (node) => [node === "a" ? "b" : "a"],
			transfer: (node, value) =>
				(node === "a" && seeded) || value(node === "a" ? "b" : "a"),
			bottom: false,
			join: (left, right) => left || right,
			equal: (left, right) => left === right,
		});
		const before = solveFacts(graph(true));
		const after = graph(false);
		const changed = new Set(["a"]);
		expect(refreshFacts(after, before, changed, { reset: false }).values.get("b")).toBe(
			true,
		);
		expect(refreshFacts(after, before, changed, { reset: true }).values.get("b")).toBe(
			false,
		);
	});
});

/** `read` converts what `pass` returns, and `pass` and `token` pass on each other's results. */
function recursion(own: string): ReadonlyMap<string, ModuleOutline> {
	const sources = {
		"read.js": `import { pass } from "./pass.js"
export function read(s) { return pass(s) + 1 }
`,
		"pass.js": `import { token } from "./token.js"
function mark() {}
export function pass(s) { mark(); return s > 5 ? 0 : token(s + 1) }
`,
		"token.js": `import { pass } from "./pass.js"
function mark() {}
export function token(s) { mark(); ${own}; return pass(s + 1) }
`,
	};
	return new Map(
		Object.entries(sources).map(([id, source]) => [
			id,
			analyzeModule(id, "dependency", source, { digest: sha256 }).outline,
		]),
	);
}

/** The kinds of result the compiler gives `read` for its call. */
function resolvedKinds(outlines: ReadonlyMap<string, ModuleOutline>): number | undefined {
	const reader = outlines.get("read.js")!;
	const scope = {
		exportsOf: (id: string) => outlines.get(id)?.exports,
		resolve: resolveSpecifier,
		outlineOf: (id: string) => outlines.get(id),
	};
	const { calls } = reader.families.find(({ name }) => name === "read")!;
	return resolveCalls(scope, reader, calls)[0]?.targets[0]?.result?.kinds;
}

/** The same question about `pass` and `token` as a graph of what each returns of its own. */
function resultKinds(outlines: ReadonlyMap<string, ModuleOutline>): FactGraph<number> {
	const own = (name: string) =>
		outlines.get(`${name}.js`)!.families.find((family) => family.name === name)!.calls!
			.result!.kinds;
	const passesOn: Readonly<Record<string, string>> = { pass: "token", token: "pass" };
	return {
		nodes: ["pass", "token"],
		dependencies: (name) => [passesOn[name]!],
		transfer: (name, value) => own(name) | value(passesOn[name]!),
		bottom: 0,
		join: (left, right) => left | right,
		equal: (left, right) => left === right,
	};
}

test("an answer that a removed return left in a call cycle differs from what the compiler resolves", () => {
	const before = recursion("if (s < 0) return `${s}`");
	const after = recursion("");
	const old = solveFacts(resultKinds(before));
	expect(old.values.get("pass")).toBe(Type.number | Type.string);

	const refresh = (reset: boolean) =>
		refreshFacts(resultKinds(after), old, new Set(["token"]), { reset }).values.get(
			"pass",
		);
	expect(resolvedKinds(after)).toBe(Type.number);
	expect(refresh(true)).toBe(resolvedKinds(after));
	expect(refresh(false)).toBe(old.values.get("pass"));
});

/**
 * Every program of three modules that import each other, where each defines one constant:
 * a literal, or a read of the others that always or only sometimes happens. The import
 * cycle makes some of those reads come before the constant they name is initialized.
 */
const RING = { a: ["B", "C"], b: ["C", "A"], c: ["A", "B"] } as const;
const MODULES = ["a", "b", "c"] as const;

function ringPrograms(): Array<ProgramFacts> {
	const analyzed = (id: string, role: "entry" | "dependency", source: string) =>
		analyzeModule(id, role, source, { digest: sha256 }).outline;
	const entry = analyzed(
		"main.js",
		"entry",
		MODULES.map((id) => `import "./${id}.js"\n`).join(""),
	);
	const variants = MODULES.map((id) => {
		const [next, last] = RING[id];
		return ["1", next, last, `${next} + ${last}`, `${next} > 1 ? ${last} : 2`].map(
			(initializer) =>
				analyzed(
					`${id}.js`,
					"dependency",
					`import { ${next} } from "./${next.toLowerCase()}.js"
import { ${last} } from "./${last.toLowerCase()}.js"
export const ${id.toUpperCase()} = ${initializer}
`,
				),
		);
	});
	const [as, bs, cs] = variants as [
		Array<ModuleOutline>,
		Array<ModuleOutline>,
		Array<ModuleOutline>,
	];
	return as.flatMap((a) =>
		bs.flatMap((b) =>
			cs.map((c) =>
				solveProgram(
					"main.js",
					new Map([a, b, c, entry].map((outline) => [outline.id, outline])),
					resolveSpecifier,
				),
			),
		),
	);
}

function solvedConstants(program: ProgramFacts): Map<string, SolvedConstant> {
	return new Map(
		[...program.constants.values].map(([binding, fact]) => [
			binding,
			{
				fact: fact as ConstantFact,
				dependencies: program.dependencies.get(binding)!,
			},
		]),
	);
}

/** Edits `before` into `after`, two programs with the same modules, imports and exports. */
function refreshedConstants(before: ProgramFacts, after: ProgramFacts) {
	const edited = [...after.outlines.values()].filter(
		(outline) => before.outlines.get(outline.id) !== outline,
	);
	const table = solvedConstants(before);
	const readers = [...before.dependencies];
	refreshConstants(
		{
			evaluation: after.evaluation,
			exportsOf: (id) => after.outlines.get(id)?.exports,
			resolve: after.resolve,
			solved: (binding) => table.get(binding),
			record: (binding, solved) => table.set(binding, solved),
			readersOf: (binding) =>
				readers.filter(([, reads]) => reads.includes(binding)).map(([reader]) => reader),
			outlineOf: (id) => after.outlines.get(id),
		},
		edited,
		edited.flatMap(({ id, constants }) =>
			constants.map(({ name }) => bindingKey(id, name)),
		),
	);
	return table;
}

test.each([8, 32, 128])(
	"a chain of %i constants visits each edge and records each answer once",
	(length) => {
		const id = (index: number) => `constant${index}.js`;
		const first = (value: number) =>
			analyzeModule(id(0), "dependency", `export const value = ${value}`, {
				digest: sha256,
			}).outline;
		const chain = [
			first(1),
			...Array.from(
				{ length: length - 1 },
				(_, index) =>
					analyzeModule(
						id(index + 1),
						index === length - 2 ? "entry" : "dependency",
						`import { value as earlier } from "./${id(index)}"; export const value = earlier + 1`,
						{ digest: sha256 },
					).outline,
			),
		];
		const outlines = new Map(chain.map((outline) => [outline.id, outline]));
		const initial = solveProgram(id(length - 1), outlines, resolveSpecifier);
		const edited = first(2);
		outlines.set(edited.id, edited);
		const table = solvedConstants(initial);
		const writes: Array<string> = [];
		const traversed: Array<readonly [string, string]> = [];
		const bindings = chain.map((outline) => bindingKey(outline.id, "value"));
		const readers = new Map(
			bindings.slice(0, -1).map((binding, at) => [binding, bindings[at + 1]!]),
		);
		const result = refreshConstants(
			{
				evaluation: initial.evaluation,
				exportsOf: (module) => outlines.get(module)?.exports,
				resolve: resolveSpecifier,
				solved: (binding) => table.get(binding),
				record: (binding, answer) => {
					writes.push(binding);
					table.set(binding, answer);
				},
				*readersOf(binding) {
					const reader = readers.get(binding);
					if (reader !== undefined) {
						traversed.push([binding, reader]);
						yield reader;
					}
				},
				outlineOf: (module) => outlines.get(module),
			},
			[edited],
			[bindings[0]!],
		);
		expect(result).toMatchObject({ indexed: length, visits: length, diagnostics: [] });
		expect(traversed.toSorted()).toEqual([...readers].toSorted());
		expect(writes.toSorted()).toEqual(bindings.toSorted());
		expect(table).toEqual(
			solvedConstants(solveProgram(id(length - 1), outlines, resolveSpecifier)),
		);
	},
);

function refreshFan(count: number) {
	const id = "fan.js";
	const names = Array.from({ length: count }, (_, index) => `reader${index}`);
	const first = analyzeModule(id, "entry", "const value = 1; const reader = value", {
		digest: sha256,
	}).outline;
	const [seed, reader] = first.constants;
	const initial: ModuleOutline = {
		...first,
		constants: [
			seed!,
			...names.map((name, index) => ({ ...reader!, name, ordinal: index + 1 })),
		],
	};
	const outlines = new Map([[id, initial]]);
	const before = solveProgram(id, outlines, resolveSpecifier);
	const table = solvedConstants(before);
	const edited: ModuleOutline = {
		...initial,
		constants: [
			{
				...seed!,
				expression: { kind: "literal", value: { kind: "number", value: "2" } },
			},
			...initial.constants.slice(1),
		],
	};
	const root = bindingKey(id, "value");
	const readers = names.map((name) => bindingKey(id, name));
	const writes: Array<string> = [];
	outlines.set(id, edited);
	// Moving the waiting tail on each dequeue makes a single wake-up cost quadratic.
	const shift = Array.prototype.shift as (this: Array<unknown>) => unknown;
	let elementsMoved = 0;
	let result: ReturnType<typeof refreshConstants>;
	// oxlint-disable-next-line eslint/no-extend-native, maligator/no-primordial-mutation -- This synchronous Node probe counts the queue tail moved by the native call.
	Array.prototype.shift = function (this: Array<unknown>) {
		elementsMoved += Math.max(0, this.length - 1);
		return shift.call(this);
	};
	try {
		result = refreshConstants(
			{
				evaluation: before.evaluation,
				exportsOf: (module) => outlines.get(module)?.exports,
				resolve: resolveSpecifier,
				solved: (binding) => table.get(binding),
				record: (binding, answer) => {
					writes.push(binding);
					table.set(binding, answer);
				},
				readersOf: (binding) => (binding === root ? readers : []),
				outlineOf: (module) => outlines.get(module),
			},
			[edited],
			[readers.at(-1)!, root, ...readers.slice(0, 100).reverse()],
		);
	} finally {
		// oxlint-disable-next-line eslint/no-extend-native, maligator/no-primordial-mutation -- The probe is scoped to one refresh.
		Array.prototype.shift = shift;
	}

	expect(result).toMatchObject({
		indexed: count + 1,
		visits: count + 1,
		diagnostics: [],
	});
	expect(writes).toEqual([root, ...readers]);
	expect(table).toEqual(solvedConstants(solveProgram(id, outlines, resolveSpecifier)));
	return result!.visits + elementsMoved;
}

test("refreshing a wide fan keeps initialization order and work grows with the readers", () => {
	const small = refreshFan(20_000);
	const large = refreshFan(40_000);
	expect(large).toBeLessThanOrEqual(small * 2.5);
});

test("refreshing unpublished modules keeps the order of tied constants without repeats", () => {
	const outlines = ["first.js", "second.js"].map(
		(id) =>
			analyzeModule(id, "dependency", "const value = 1", { digest: sha256 }).outline,
	);
	const [first, second] = outlines.map(({ id }) => bindingKey(id, "value"));
	const writes: Array<string> = [];
	refreshConstants(
		{
			evaluation: new Map(),
			exportsOf: () => undefined,
			resolve: resolveSpecifier,
			solved: () => undefined,
			record: (binding) => writes.push(binding),
			readersOf: () => [],
			outlineOf: (id) => outlines.find((outline) => outline.id === id),
		},
		outlines,
		[first!, second!, first!],
	);
	expect(writes).toEqual([first, second]);
});

test("refreshing the constants of any edit in an import cycle agrees with solving the program", () => {
	const programs = ringPrograms();
	const facts = programs.flatMap(({ constants }) => [...constants.values.values()]);
	expect(new Set(facts.map(({ kind }) => kind))).toEqual(new Set(["value", "error"]));
	const text = (table: ReadonlyMap<string, SolvedConstant>) =>
		JSON.stringify(
			MODULES.map((id) => table.get(bindingKey(`${id}.js`, id.toUpperCase()))),
		);
	const truth = programs.map((program) => text(solvedConstants(program)));
	const wrong = programs.flatMap((before) =>
		programs.filter(
			(after, index) => text(refreshedConstants(before, after)) !== truth[index],
		),
	);
	expect(wrong).toHaveLength(0);
});
