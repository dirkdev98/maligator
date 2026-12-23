import { writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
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
 * `contradict-fields` to an entry for the fields of a record that a caller keeps.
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
	});

	const entriesOf = (target: Project, args: ReadonlyArray<string> = []) => {
		const { status, stderr, trace } = build(target, pack, args);
		expect(status, stderr).toBe(0);
		const { product, node } = outputs(target);
		expect(product).toBe(node);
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
			const chosen = entriesOf(cleanCopy(target), args);
			expect(chosen.contradicted).toEqual([]);
			expect(chosen.linked.some((id) => id.endsWith(":fields"))).toBe(true);
			const { linked, contradicted } = entriesOf(target, [...args, ...CONTRADICTED]);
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
	const splitting = (point: string) => `let last;
function scaled(n) { return n * 2 - 1; }
function point(x, y) { ${point} }
function length(x, y) { const { x: a, y: b } = point(x, y); return x * y - a * b; }
function area(n) { return length(+n, 5) | 0; }
function kept(x, y) { const at = point(x, y); if (at) last = at; return at.x; }
function span(from, to) { return { from: from * 2, to: to * 3 }; }
function width(from, to) { const { from: a, to: b } = span(from, to); return b - a; }
const n = process.argv.length;
console.log(length(+n, 2), area(n), kept(n, 3), last.x, last.y, width(n, 7), scaled(+n));
`;

	test.each<readonly [name: string, point: string, neighbour: string]>([
		[
			"a call returns",
			"return { x: scaled(+x) + scaled(+y), y: scaled(+y) };",
			"scaled:numbers",
		],
		["a copied body makes", "return { x: +x, y };", "length:numbers"],
	])(
		"does without an entry for the fields of a record that %s and that stays whole",
		(_, point, neighbour) => {
			const target = sourceProject({ "main.js": splitting(point) });
			const nameOf = (id: string) => id.slice(id.lastIndexOf("#") + 1);
			const chosen = entriesOf(cleanCopy(target)).linked.map(nameOf);
			expect(chosen).toEqual(
				expect.arrayContaining(["point:fields", neighbour, "span:fields"]),
			);
			const { linked, contradicted } = entriesOf(target, [
				"--fault",
				"contradict-fields",
			]);
			expect(contradicted).toHaveLength(1);
			const left = linked.map(nameOf);
			expect(left).toContain("span:fields");
			expect(left).not.toContain("point:fields");
			expect(left).not.toContain(neighbour);
		},
	);

	test("leaves nothing that the next build would keep", () => {
		const target = sourceProject(program(1));
		entriesOf(target);
		const { graph } = target;
		writeFileSync(graph.entry, program(2)["main.js"]!);
		entriesOf(target, CONTRADICTED);
		entriesOf(target);
		const clean = cleanCopy(target);
		entriesOf(clean);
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
