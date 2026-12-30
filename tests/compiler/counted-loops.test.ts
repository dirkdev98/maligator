import { describe, expect, test } from "vitest";
import { compact, Op, POLLED_TURNS, toGraph } from "../../src/compiler/ir.ts";
import type { FamilyIr, Graph } from "../../src/compiler/ir.ts";
import { verifySsa } from "../../src/compiler/verify-ssa.ts";
import { planUse } from "./program.ts";

const has = (ir: FamilyIr, op: number) => ir.op.subarray(0, ir.length).includes(op);

const overValues = (body: string, before = "") => `export function use(values, given) {
	let sum = 0
	${before}
	for (let i = 0; i < values.length; i++) { ${body} }
	return sum
}`;

const upTo = (limit: string | number, body = "sum += i", step = "i++") =>
	`export function use(given) {
	const end = +given
	let sum = 0
	for (let i = 0; i < ${limit}; ${step}) { ${body} }
	return sum
}`;

test.each<readonly [string, source: string]>([
	["reads elements", overValues("sum += values[i]")],
	[
		"compares elements with what it was given",
		overValues("if (values[i] === given) sum++"),
	],
	["skips turns", overValues("if (i & 1) continue; sum += values[i]")],
	[
		"goes over the values of an Array",
		"export function use(rows) { let sum = 0; for (const row of rows) sum += row; return sum }",
	],
	["counts to a Number", upTo("end")],
	["counts in larger steps", upTo("end", "sum += i", "i += 3")],
	["counts to a constant that is far", upTo(POLLED_TURNS + 1)],
])("a loop that %s polls once per chunk of turns", (_, source) => {
	expect(has(planUse({ "main.js": source }).ir, Op.NextPoll)).toBe(true);
});

test("a loop with few turns needs no poll", () => {
	const { ir } = planUse({ "main.js": upTo(POLLED_TURNS) });
	expect([has(ir, Op.CountsBelow), has(ir, Op.NextPoll)]).toEqual([true, false]);
});

test.each<readonly [string, source: string]>([
	["calls a function", upTo("end", "sum += given(i)")],
	[
		"goes around",
		upTo("end", "for (let j = i; ; j -= end) { if (j <= 0) break; sum++ }"),
	],
	["makes objects", overValues("last = { i }", "let last")],
	["makes strings", overValues('text += "a"', 'let text = ""')],
	["can stay where it is", upTo("end", "sum += i", "i += end")],
	["takes steps that a large index loses", upTo("end", "sum += i", "i += 0.5")],
	["goes back", upTo("end", "if (++sum > 5) i = 0")],
	["changes its limit", upTo("sum", "if (i < end) sum = end")],
])("a loop that %s polls at every turn", (_, source) => {
	expect(has(planUse({ "main.js": source }).ir, Op.CountsBelow)).toBe(false);
});

describe("the verifier rejects a loop that counts to its polls", () => {
	const LOOPS = `export function use(given, other) {
	const [end, from] = [+given, other | 0]
	let sum = 0
	for (let round = 0; round < other; round++) {
		if (round === from) sum++
		for (let i = from; i < end; i++) sum += i * 2
	}
	return sum
}`;
	/** Where the parts of the inner loop are. */
	function partsOf({ op, a, b, blocks, operands }: Graph) {
		const next = op.indexOf(Op.NextPoll);
		const test = op.indexOf(Op.CountsBelow);
		const blockWith = (index: number) =>
			blocks.findIndex((block) => block.includes(index));
		const last = blocks.findLast((block) => {
			const jump = block.at(-1)!;
			return op[jump] === Op.Jump && a[jump] === blockWith(test);
		})!;
		const phi = blocks[blockWith(test)]!.indexOf(a[test]!);
		const step = operands[b[last.at(-1)!]! + phi]!;
		return {
			next,
			test,
			step,
			product: op.indexOf(Op.Mul),
			limit: b[test]!,
			start: a[next]!,
			blockWith,
		};
	}
	type Parts = ReturnType<typeof partsOf>;

	test.each<readonly [string, (graph: Graph, parts: Parts) => void, message: RegExp]>([
		[
			"with an operation that can run other code",
			({ op }, { product }) => {
				op[product] = Op.GetElement;
			},
			/is in a loop that counts/,
		],
		[
			"with an index that doesn't always go up",
			({ op }, { step }) => {
				op[step] = Op.Mul;
			},
			/isn't past/,
		],
		[
			"from another start",
			({ a }, { next, limit }) => {
				a[next] = limit;
			},
			/starts from another index/,
		],
		[
			"to another limit",
			({ b }, { next, start }) => {
				b[next] = start;
			},
			/is no place to poll before/,
		],
		[
			"without a place to poll before a limit that can be far",
			({ c }, { test, limit }) => {
				c[test] = limit;
			},
			/more turns than it can do without a poll/,
		],
		[
			"whose place to poll something else reads",
			({ b }, { product, next }) => {
				b[product] = next;
			},
			/which is for another loop to count to/,
		],
		[
			"that finds its place to poll once for several runs",
			({ blocks }, { next, blockWith }) => {
				const home = blocks[blockWith(next)]!;
				home.splice(home.indexOf(next), 1);
				blocks[0]!.splice(-1, 0, next);
			},
			/is no place to poll before/,
		],
		[
			"that counts what is no index of it",
			({ a }, { test, start }) => {
				a[test] = start;
			},
			/is no index of the loop/,
		],
		[
			"with an operation in a turn before it polls",
			({ blocks, b }, { product, test, blockWith }) => {
				const body = blocks[blockWith(product)]!;
				const header = blocks[blockWith(test)]!;
				for (const moved of [b[product]!, product]) {
					body.splice(body.indexOf(moved), 1);
					header.splice(header.indexOf(test), 0, moved);
				}
			},
			/comes between the start of a turn and the poll/,
		],
		[
			"that goes on past its limit",
			({ b, c, blocks }, { test, product, blockWith }) => {
				c[blocks[blockWith(test)]!.at(-1)!] = b[test + 1] = blockWith(product);
			},
			/goes on past its limit/,
		],
		[
			"that goes on for another reason",
			(graph, { test, limit, blockWith }) => {
				const added = graph.op.push(Op.StrictEq) - 1;
				graph.a.push(limit);
				graph.b.push(limit);
				graph.c.push(0);
				graph.position.push(0);
				const header = graph.blocks[blockWith(test)]!;
				header.splice(-1, 0, added);
				graph.a[header.at(-1)!] = added;
			},
			/without the branch that leaves the loop/,
		],
	])("%s", (_, edit, message) => {
		const { ir } = planUse({ "main.js": LOOPS });
		const graph = toGraph(ir);
		edit(graph, partsOf(graph));
		expect(() => verifySsa(compact(graph))).toThrow(message);
	});

	test("around another loop", () => {
		const source = `export function use() {
	let sum = 0
	for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) sum += i * j
	return sum
}`;
		const graph = toGraph(planUse({ "main.js": source }).ir);
		const outer = graph.op.indexOf(Op.Lt);
		graph.op[outer] = Op.CountsBelow;
		graph.c[outer] = graph.b[outer]!;
		expect(() => verifySsa(compact(graph))).toThrow(/is in a loop that counts/);
	});

	test("with few turns from one start and many from another", () => {
		const source = `export function use(given) {
	let sum = 0
	if (given) sum = 5
	for (let i = 0; i < 9; i++) sum += i
	return sum
}`;
		const graph = toGraph(planUse({ "main.js": source }).ir);
		const { op, a, b, c, blocks, operands } = graph;
		const header = blocks.findIndex((block) =>
			block.includes(op.indexOf(Op.CountsBelow)),
		);
		const enters = blocks
			.map((block) => block.at(-1)!)
			.find((jump) => a[jump] === header)!;
		const passed = operands.slice(b[enters], b[enters]! + c[enters]!);
		const other = blocks[1]!;
		// A start far below the other one, where that way goes to the loop by itself.
		const start = op.push(Op.Number) - 1;
		a.push(graph.constants.push(-5000) - 1);
		b.push(0);
		c.push(0);
		graph.position.push(0);
		const jump = other.at(-1)!;
		other.splice(-1, 0, start);
		[a[jump], b[jump], c[jump]] = [header, operands.length, passed.length];
		operands.push(...passed.map(() => start));
		expect(() => verifySsa(compact(graph))).toThrow(/can begin in several places/);
	});
});
