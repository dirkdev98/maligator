import { expect, test } from "vitest";
import {
	callSiteEffects,
	observeContractSolves,
	solveContracts,
} from "../../src/compiler/contract-facts.ts";
import type {
	ContractGraph,
	ContractSolveWork,
} from "../../src/compiler/contract-facts.ts";
import type { ContractCallee, FamilyContract } from "../../src/compiler/contracts.ts";
import {
	ANY_OPERAND,
	Effect,
	Operand,
	UNKNOWN,
} from "../../src/compiler/runtime-operations.ts";

function local(fields: Partial<FamilyContract> = {}): FamilyContract {
	return { effects: 0, operands: [0, 0], extra: 0, returns: 0, callees: [], ...fields };
}

function edge(fields: Partial<ContractCallee> = {}): ContractCallee {
	return { origins: ["fixture"], hands: [], outside: [], ...fields };
}

function graph(
	contracts: ContractGraph["contracts"],
	targets: ReadonlyArray<ReadonlyArray<ReadonlyArray<number> | undefined>>,
	components: ContractGraph["components"],
): ContractGraph {
	const callers = Array.from({ length: contracts.length }, () => new Array<number>());
	for (const [family, edges] of targets.entries())
		for (const resolved of edges)
			for (const target of resolved ?? []) callers[target]!.push(family);
	return {
		contracts,
		components,
		callers: (family) => callers[family]!,
		targets: (family, index) => targets[family]?.[index],
	};
}

test("inherits a transitive effect through a call chain", () => {
	const caller = local({ callees: [edge()] });
	const solved = solveContracts(
		graph(
			[caller, caller, local({ effects: Effect.writes })],
			[[[1]], [[2]]],
			[[2], [1], [0]],
		),
	);
	expect(solved.answers[0]!.effects.effects).toBe(Effect.writes);
});

test("joins effects and handoffs from each alternative of one edge", () => {
	const caller = local({
		callees: [
			edge({
				hands: [
					[1, 0],
					[1, 3],
					[2, 0],
				],
			}),
		],
	});
	const reader = local({ effects: Effect.reads, operands: [Operand.reads, 0] });
	const keeper = local({ effects: Effect.writes, extra: Operand.keeps });
	const solved = solveContracts(
		graph([caller, reader, keeper], [[[1, 2]]], [[1], [2], [0]]),
	);
	expect(solved.answers[0]).toMatchObject({
		effects: { effects: Effect.reads | Effect.writes },
		operands: [0, Operand.reads | Operand.keeps],
		extra: Operand.reads,
	});
});

test("propagates a local use around a mutually recursive component", () => {
	const pass = edge({ hands: [[1, 1]] });
	const left = local({ callees: [pass] });
	const right = local({ callees: [pass], operands: [0, Operand.changes] });
	const solved = solveContracts(graph([left, right], [[[1]], [[0]]], [[0, 1]]));
	expect(solved.answers.map(({ operands }) => operands[1])).toEqual([
		Operand.changes,
		Operand.changes,
	]);
});

test("solves a newly formed cycle against the same answer as a cold solve", () => {
	const withWrite = local({ effects: Effect.writes, callees: [edge()] });
	const before = solveContracts(graph([withWrite, local()], [[[1]]], [[1], [0]]));
	const joined = graph(
		[withWrite, local({ callees: [edge()] })],
		[[[1]], [[0]]],
		[[0, 1]],
	);
	const refreshed = solveContracts(joined, before, new Set([1]));
	expect(refreshed.answers).toEqual(solveContracts(joined).answers);
	expect(refreshed.answers[1]!.effects.effects).toBe(Effect.writes);
});

test("drops a removed effect when the cycle that carried it breaks", () => {
	const caller = local({ callees: [edge()] });
	const writingCaller = local({ effects: Effect.writes, callees: [edge()] });
	const before = solveContracts(graph([caller, writingCaller], [[[1]], [[0]]], [[0, 1]]));
	const after = graph([caller, local()], [[[1]]], [[1], [0]]);
	const refreshed = solveContracts(after, before, new Set([1]));
	expect(refreshed.answers.map(({ effects }) => effects.effects)).toEqual([0, 0]);
});

test("drops an effect with no remaining justification inside an intact cycle", () => {
	const caller = local({ callees: [edge()] });
	const writingCaller = local({ effects: Effect.writes, callees: [edge()] });
	const before = solveContracts(graph([caller, writingCaller], [[[1]], [[0]]], [[0, 1]]));
	const after = graph([caller, caller], [[[1]], [[0]]], [[0, 1]]);
	const refreshed = solveContracts(after, before, new Set([1]));
	expect(refreshed.answers.map(({ effects }) => effects.effects)).toEqual([0, 0]);
});

test("reports only the effects key when a callee starts writing", () => {
	const caller = local({ callees: [edge()] });
	const before = solveContracts(graph([caller, local()], [[[1]]], [[1], [0]]));
	const after = graph([caller, local({ effects: Effect.writes })], [[[1]]], [[1], [0]]);
	const refreshed = solveContracts(after, before, new Set([1]));
	expect(refreshed.answers[0]!.effects.effects).toBe(Effect.writes);
	expect(refreshed.changed.get(0)).toEqual({
		effects: true,
		operands: [],
		result: false,
	});
	expect(refreshed.answers[0]!.result).toBe(before.answers[0]!.result);
});

test("stops refresh work at a caller whose answer stays equal", () => {
	const caller = local({ callees: [edge()] });
	const alreadyWrites = local({ effects: Effect.writes, callees: [edge()] });
	const newWriter = local({ effects: Effect.writes });
	const before = solveContracts(
		graph([caller, alreadyWrites, local()], [[[1]], [[2]]], [[2], [1], [0]]),
	);
	const after = graph(
		[caller, alreadyWrites, newWriter],
		[[[1]], [[2]]],
		[[2], [1], [0]],
	);
	const reports: Array<ContractSolveWork> = [];
	observeContractSolves((report) => reports.push(report));
	try {
		const refreshed = solveContracts(after, before, new Set([2]));
		expect([...refreshed.changed.keys()]).toEqual([2]);
		expect(refreshed.answers[1]).toBe(before.answers[1]);
		expect(reports).toEqual([
			{
				componentsSolved: 2,
				recursiveRounds: 0,
				functionsResumed: 2,
				functionsChanged: 1,
			},
		]);
	} finally {
		observeContractSolves(undefined);
	}
});

test("withdraws a callee's guarantees without blaming unrelated incoming values", () => {
	const caller = local({ callees: [edge({ hands: [[1, 1]], resultUsed: true })] });
	const before = solveContracts(graph([caller, local()], [[[1]]], [[1], [0]]));
	const after = graph([caller, undefined], [[[1]]], [[1], [0]]);
	const refreshed = solveContracts(after, before, new Set([1]));
	expect(refreshed.answers).toEqual(solveContracts(after).answers);
	expect(refreshed.answers[1]).toEqual({
		effects: { effects: UNKNOWN, open: true },
		operands: [],
		extra: ANY_OPERAND,
		result: { returns: 0, returnsUnknown: true },
	});
	expect(refreshed.answers[0]).toMatchObject({
		effects: { effects: UNKNOWN, open: true },
		operands: [0, ANY_OPERAND],
		result: { returns: 2 },
	});
});

test("treats an unresolved alternative as arbitrary code", () => {
	const caller = local({
		callees: [edge({ origins: ["local", "external"], hands: [[1, 0]] })],
	});
	const solved = solveContracts(graph([caller], [[undefined]], [[0]]));
	expect(solved.answers[0]).toEqual({
		effects: { effects: UNKNOWN, open: true },
		operands: [0, ANY_OPERAND & ~Operand.returns],
		extra: 0,
		result: { returns: 0 },
	});
});

test.each([
	{
		name: "promotes changes to an outside argument to caller writes",
		bits: Operand.changes,
		expected: Effect.writes,
	},
	{
		name: "keeps an outside argument read free of caller writes",
		bits: Operand.reads,
		expected: 0,
	},
])("$name", ({ bits, expected }) => {
	const caller = local({ callees: [edge({ outside: [3], hands: [[1, 3]] })] });
	const callee = local({ extra: bits });
	const solved = solveContracts(graph([caller, callee], [[[1]]], [[1], [0]]));
	expect(solved.answers[0]!.effects.effects).toBe(expected);
});

test("gives a handed input every use when the callee returns it into a used result", () => {
	const caller = local({
		fresh: true,
		constructed: { returns: 0, fresh: true },
		callees: [edge({ hands: [[1, 0]], resultUsed: true })],
	});
	const callee = local({ operands: [Operand.returns, 0], returns: 1 });
	const solved = solveContracts(graph([caller, callee], [[[1]]], [[1], [0]]));
	expect(solved.answers[0]!.operands).toEqual([0, ANY_OPERAND]);
	expect(solved.answers[0]!.result).toEqual({ returns: 2, constructed: { returns: 2 } });
});

test("drops only the alias use when a returning callee's result is discarded", () => {
	const caller = local({ callees: [edge({ hands: [[1, 0]] })] });
	const callee = local({ operands: [Operand.returns | Operand.reads, 0], returns: 1 });
	const solved = solveContracts(graph([caller, callee], [[[1]]], [[1], [0]]));
	expect(solved.answers[0]!.operands[1]).toBe(Operand.reads);
	expect(solved.answers[0]!.result).toEqual({ returns: 0 });
});

test("widens a handoff when the used result may contain an unknown incoming alias", () => {
	const caller = local({ callees: [edge({ hands: [[1, 0]], resultUsed: true })] });
	const solved = solveContracts(
		graph([caller, local({ returnsUnknown: true })], [[[1]]], [[1], [0]]),
	);
	expect(solved.answers[0]!.operands[1]).toBe(ANY_OPERAND);
	expect(solved.answers[0]!.result.returns).toBe(2);
});

test("uses the construction result for a construction handoff", () => {
	const caller = local({
		callees: [edge({ hands: [[1, 1]], constructs: true, resultUsed: true })],
	});
	const callee = local({ constructed: { returns: 2 } });
	const solved = solveContracts(graph([caller, callee], [[[1]]], [[1], [0]]));
	expect(solved.answers[0]!.result.returns).toBe(2);
});

test("keeps a receiver's return alias separate from argument position 32", () => {
	const caller = local({ callees: [edge({ hands: [[1, 32]], resultUsed: true })] });
	const callee = local({ returns: 1, operands: [Operand.returns] });
	const solved = solveContracts(graph([caller, callee], [[[1]]], [[1], [0]]));
	expect(solved.answers[0]!.result).toEqual({ returns: 0 });
});

test("shows an alias to an unnumbered extra input as unknown", () => {
	const caller = local({ callees: [edge({ hands: [[2, 1]], resultUsed: true })] });
	const callee = local({ returns: 2 });
	const solved = solveContracts(graph([caller, callee], [[[1]]], [[1], [0]]));
	expect(solved.answers[0]!.extra).toBe(ANY_OPERAND);
	expect(solved.answers[0]!.result).toEqual({ returns: 0, returnsUnknown: true });
});

test("keeps a local freshness proof when a callee returns a nonfresh result", () => {
	const caller = local({ fresh: true, callees: [edge({ resultUsed: true })] });
	const solved = solveContracts(graph([caller, local()], [[[1]]], [[1], [0]]));
	expect(solved.answers[0]!.result.fresh).toBe(true);
});

test("keeps a caller's opaque result when its callee returns a fresh object", () => {
	const caller = local({ returnsUnknown: true, callees: [edge({ resultUsed: true })] });
	const solved = solveContracts(
		graph([caller, local({ fresh: true })], [[[1]]], [[1], [0]]),
	);
	expect(solved.answers[0]!.result).toEqual({ returns: 0, returnsUnknown: true });
});

test("retains stack-entry throws and collections for a body without effects", () => {
	const solved = solveContracts(graph([local()], [], [[0]]));
	expect(callSiteEffects(solved.answers[0]!.effects)).toBe(
		Effect.throws | Effect.collects,
	);
});

test("reports operand edits by effective position and shares the other answer keys", () => {
	const before = solveContracts(graph([local({ extra: Operand.reads })], [], [[0]]));
	const after = graph(
		[local({ operands: [Operand.calls, 0, Operand.reads], extra: Operand.keeps })],
		[],
		[[0]],
	);
	const refreshed = solveContracts(after, before, new Set([0]));
	expect(refreshed.changed.get(0)).toEqual({
		effects: false,
		operands: [0],
		extraFrom: 3,
		result: false,
	});
	expect(refreshed.answers[0]!.effects).toBe(before.answers[0]!.effects);
	expect(refreshed.answers[0]!.result).toBe(before.answers[0]!.result);
});

test("reports an edited result without marking otherwise equal keys", () => {
	const before = solveContracts(
		graph([local({ constructed: { returns: 1 } })], [], [[0]]),
	);
	const after = graph([local({ constructed: { returns: 2 } })], [], [[0]]);
	const refreshed = solveContracts(after, before, new Set([0]));
	expect(refreshed.changed.get(0)).toEqual({
		effects: false,
		operands: [],
		result: true,
	});
	expect(refreshed.answers[0]!.effects).toBe(before.answers[0]!.effects);
});

test("solves a chain of 50,000 calls without stack recursion", () => {
	const count = 50_001;
	const caller = local({ callees: [edge()] });
	const contracts = Array.from({ length: count }, () => caller);
	contracts[count - 1] = local({ effects: Effect.writes });
	const targets = Array.from({ length: count - 1 }, (_, family) => [[family + 1]]);
	const components = contracts.map((_, family) => [family]);
	const solved = solveContracts(graph(contracts, targets, components));
	expect(solved.answers[0]!.effects.effects).toBe(Effect.writes);
});

test("solves the same answers in every order of components and members", () => {
	const caller = local({ callees: [edge()] });
	const seed = local({ effects: Effect.reads, callees: [edge()] });
	const leaf = local({ effects: Effect.writes });
	const contracts = [caller, seed, caller, leaf];
	const edges = [[[1]], [[0, 3]], [[0]]];
	const expected = solveContracts(graph(contracts, edges, [[3], [0, 1], [2]]));
	const orders = [
		[[0, 1], [2], [3]],
		[[0, 1], [3], [2]],
		[[2], [0, 1], [3]],
		[[2], [3], [0, 1]],
		[[3], [0, 1], [2]],
		[[3], [2], [0, 1]],
	];
	for (const order of orders) {
		expect(solveContracts(graph(contracts, edges, order))).toEqual(expected);
		const reversed = order.map((members) => members.toReversed());
		expect(solveContracts(graph(contracts, edges, reversed))).toEqual(expected);
	}
});
