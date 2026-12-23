import { describe, expect, test } from "vitest";
import { analyzeModule } from "../../src/compiler/compile.ts";
import type { ModuleOutline } from "../../src/compiler/compile.ts";
import { refreshFacts, resolveCalls, solveFacts } from "../../src/compiler/facts.ts";
import type { FactGraph, FactSolution } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { Type } from "../../src/compiler/types.ts";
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
function wrongRefreshes(
	reset: boolean,
	orders: ReadonlyArray<ReadonlyArray<string>>,
): number {
	let wrong = 0;
	for (const [from, before] of STATES.entries()) {
		for (const after of STATES) {
			const dirty = changedNodes(before, after);
			for (const order of orders) {
				const refreshed = refreshFacts(after.graph, SOLVED[from], dirty, {
					reset,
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
		expect(wrongRefreshes(true, ORDERS)).toBe(0);
	});

	test("a refresh that starts cycles from their old values keeps answers no seed justifies", () => {
		// The count matches the reference model of the faulty solver over the same pairs.
		expect(wrongRefreshes(false, [NODES])).toBe(22_320);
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
	return resolveCalls(scope, reader, calls)[0]?.result?.kinds;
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
