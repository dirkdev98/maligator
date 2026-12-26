import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import { prepareRunner } from "../../src/runtime-pack/runner.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	outputs,
	preparedPack,
	removeProjects,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

/**
 * Owner: G2. An entry that the code of a body turns out not to keep costs the entry and
 * those chosen with it, never the build. `contradict-entries` makes that happen to all,
 * `contradict-fields` to an entry for the fields of a record that a caller keeps, and
 * `contradict-arguments` to entries whose callers pass them other fields than they get.
 */

afterAll(removeProjects);

const program = (last: number): Record<string, string> => ({
	"main.js": `import { sum, turns } from "./numbers.js";
function point(x, y) { if (x > y) return { x: y, y: x }; return { x: x * 2, y: y * 3 }; }
function length(x, y) { const { x: a, y: b } = point(x, y); return a * a + b * b; }
const orders = [3, 1, 2].sort((left, right) => left - right);
console.log(sum(+process.argv.length, 4), turns(9), length(1, 2), orders.join(), ${last});
`,
	"numbers.js": `export function sum(a, b) { return a - b + 1; }
function even(n) { return n < 1 ? 1 : odd(n - 1) * 2; }
function odd(n) { return n < 1 ? 0 : even(n - 1) + 1; }
export const turns = (n) => even(+n) - odd(+n);
`,
});

const CONTRADICTED = ["--fault", "contradict-entries"];

describe.skipIf(!buildsNative)("a build whose entries contradict their code", () => {
	let pack: string;
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	const nodeOutput = (target: Project) => {
		const node = spawnSync(process.execPath, [target.graph.entry], { encoding: "utf8" });
		expect(node.status, node.stderr).toBe(0);
		return node.stdout;
	};

	const entriesOf = (
		target: Project,
		expected: string,
		args: ReadonlyArray<string> = [],
	) => {
		const { status, stderr, trace } = build(target, pack, args);
		expect(status, stderr).toBe(0);
		const printed = args.includes("portable")
			? spawnSync(prepareRunner(pack).runner, [target.output], { encoding: "utf8" })
			: spawnSync(target.output, [], { encoding: "utf8" });
		expect(printed.status, printed.stderr).toBe(0);
		expect(printed.stdout).toBe(expected);
		return {
			linked: trace!.families
				.map(({ id }) => id)
				.filter((id) => /:(?:numbers|fields)$/u.test(id)),
			contradicted: (trace!.details.contradictedEntries ?? []) as Array<string>,
		};
	};

	test.each([["0"], ["2"]])(
		"finishes with the public functions alone, with %s helpers",
		(workers) => {
			const target = sourceProject(program(1));
			const args = ["--workers", workers];
			const expected = nodeOutput(target);
			const chosen = entriesOf(cleanCopy(target), expected, args);
			expect(chosen.contradicted).toEqual([]);
			expect(chosen.linked.some((id) => id.endsWith(":fields"))).toBe(true);
			const { linked, contradicted } = entriesOf(target, expected, [
				...args,
				...CONTRADICTED,
			]);
			expect(linked).toEqual([]);
			// One of each group that calls each other is enough to drop the whole group.
			expect(contradicted.length).toBeGreaterThan(1);
			expect(contradicted.length).toBeLessThan(chosen.linked.length);
		},
	);

	/**
	 * Owner: J. The entry of `point` returns its fields to `length`, and `kept` keeps the
	 * object. The entry of `span` has nothing to do with either.
	 */
	const SPLITTING = `let last;
function scaled(n) { return n * 2 - 1; }
function point(x, y) { return { x: scaled(+x) + scaled(+y), y: scaled(+y) }; }
function length(x, y) { const { x: a, y: b } = point(x, y); return x * y - a * b; }
function area(n) { return length(+n, 5) | 0; }
function kept(x, y) { const at = point(x, y); if (at) last = at; return at.x; }
function span(from, to) { return { from: from * 2, to: to * 3 }; }
function width(from, to) { const { from: a, to: b } = span(from, to); return b - a; }
const n = process.argv.length;
console.log(length(+n, 2), area(n), kept(n, 3), last.x, last.y, width(n, 7), scaled(+n));
`;

	test("does without an entry for the fields of a record that a caller keeps", () => {
		const target = sourceProject({ "main.js": SPLITTING });
		const nameOf = (id: string) => id.slice(id.lastIndexOf("#") + 1);
		const expected = nodeOutput(target);
		const chosen = entriesOf(cleanCopy(target), expected).linked.map(nameOf);
		expect(chosen).toEqual(
			expect.arrayContaining(["point:fields", "scaled:numbers", "span:fields"]),
		);
		const { linked, contradicted } = entriesOf(target, expected, [
			"--fault",
			"contradict-fields",
		]);
		expect(contradicted).toHaveLength(1);
		const left = linked.map(nameOf);
		expect(left).toContain("span:fields");
		expect(left).not.toContain("point:fields");
		expect(left).not.toContain("scaled:numbers");
	});

	const TAKING = `let last;
function scaled(size) { let sum = 0; for (let i = 0; i < 9; i++) sum += size.by * i; return sum; }
function span(edges, unit) {
	let wide = 0;
	for (let i = 0; i < unit; i++) wide += edges.to * scaled({ by: i }) - edges.from;
	return wide;
}
function doubled(n) { let sum = 0; for (let i = 0; i < 9; i++) sum += n * i; return sum; }
const n = process.argv.length;
console.log(span({ from: n, to: 9 }, 3), span({ to: 4, from: 7 }, 2), scaled({ by: n }), doubled(+n));
`;

	test.each([
		["native", []],
		["portable", ["--product", "portable"]],
	] as const)(
		"does without entries that get other fields than callers pass, %s",
		(_, args) => {
			const target = sourceProject({ "main.js": TAKING });
			const clean = cleanCopy(target);
			const nameOf = (id: string) => id.slice(id.lastIndexOf("#") + 1);
			const expected = nodeOutput(target);
			const chosen = entriesOf(clean, expected, args).linked.map(nameOf);
			expect(chosen).toEqual(
				expect.arrayContaining(["scaled:fields", "span:fields", "doubled:numbers"]),
			);
			const refused = entriesOf(target, expected, [
				...args,
				"--fault",
				"contradict-arguments",
			]);
			expect(refused.contradicted.length).toBeGreaterThan(0);
			expect(refused.linked.map(nameOf)).toEqual(["doubled:numbers"]);
			expect(entriesOf(target, expected, args).linked.map(nameOf)).toEqual(chosen);
			expect(executableDigest(target)).toBe(executableDigest(clean));
		},
	);

	test("leaves nothing that the next build would keep", () => {
		const target = sourceProject(program(1));
		entriesOf(target, nodeOutput(target));
		const { graph } = target;
		writeFileSync(graph.entry, program(2)["main.js"]!);
		const expected = nodeOutput(target);
		entriesOf(target, expected, CONTRADICTED);
		entriesOf(target, expected);
		const clean = cleanCopy(target);
		entriesOf(clean, expected);
		expect(executableDigest(target)).toBe(executableDigest(clean));
	});

	test("goes on in a watch session", async () => {
		const target = sourceProject(program(1));
		const watcher = new WatchProcess({
			entry: target.graph.entry,
			output: target.output,
			store: target.store,
			pack,
			args: CONTRADICTED,
		});
		try {
			expect((await watcher.build(0, 60_000)).ok).toBe(true);
			const from = watcher.messages.length;
			writeFileSync(target.graph.entry, program(2)["main.js"]!);
			// The first may have read the entry while it was written, and then refuses.
			const rebuilt = await watcher.next(
				({ type, ok }) => type === "build" && ok === true,
				from,
				60_000,
			);
			expect(rebuilt).toBeDefined();
			const { product, node } = outputs(target);
			expect(product).toBe(node);
		} finally {
			await watcher.quit();
		}
	});
});
