import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { oracle, requireBuild } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { run } from "../compiler/program.ts";
import {
	build,
	buildsNative,
	controlBuild,
	expectControlBytes,
	preparedPack,
	removeProjects,
	save,
	sourceProject,
	withRebuilds,
} from "./support.ts";

afterAll(removeProjects);

function reader(binding: "A" | "B"): string {
	// Keep both modules reachable so the redirect changes the read within a fixed graph.
	return `import { A } from "./a.js"
import { B } from "./b.js"
export function f() { return ${binding} }
`;
}

describe.skipIf(!buildsNative)("R09 equal-value redirects", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("an equal-value redirect follows the new binding across restarts and stops following the old one", () => {
		const target = sourceProject({
			"a.js": "export const A = 7\n",
			"b.js": "export const B = 7\n",
			"f.js": reader("A"),
			"main.js": 'import { f } from "./f.js"\nconsole.log(f() * 10)\n',
		});

		function reference(step: string, value: number) {
			const expected = { stdout: `${value}\n`, status: 0 };
			expect(oracle(target.graph.entry, [[]])[0], step).toMatchObject(expected);
			return { expected, executable: controlBuild(target, pack).executable };
		}

		function checkBuild(
			step: string,
			{ expected, executable }: ReturnType<typeof reference>,
		) {
			const trace = requireBuild(step, build(target, pack));
			expect(run(target.output), step).toMatchObject(expected);
			expect(readFileSync(target.output).equals(executable), step).toBe(true);
			return trace;
		}

		const first = reference("cold build", 70);
		checkBuild("cold build", first);
		const restart = checkBuild("unchanged restart", first);
		expect(restart.mode).toBe("unchanged");
		expect(restart.counters).toMatchObject({
			bodyOpens: 0,
			lowerings: 0,
			emissions: 0,
			linkJobs: 0,
		});

		writeFileSync(path.join(target.graph.root, "f.js"), reader("B"));
		const redirected = checkBuild(
			"redirect to equally valued B",
			reference("redirect to equally valued B", 70),
		);
		expect(redirected.families).toContainEqual(
			expect.objectContaining({ id: "f.js#f", action: "emitted" }),
		);

		writeFileSync(path.join(target.graph.root, "b.js"), "export const B = 9\n");
		const newBinding = checkBuild("change only B", reference("change only B", 90));
		expect(newBinding.families).toContainEqual(
			expect.objectContaining({ id: "f.js#f", action: "emitted" }),
		);

		writeFileSync(path.join(target.graph.root, "a.js"), "export const A = 8\n");
		const oldBinding = checkBuild("change only A", reference("change only A", 90));
		expect(oldBinding.counters).toMatchObject({
			changedFiles: 1,
			modulesReopened: 0,
			lowerings: 0,
			emissions: 0,
			linkJobs: 0,
		});
	});

	test.each(["restart", "watch"] as const)(
		"live bindings follow a reexport to an identical module and, on %s, only that module's edits",
		async (mode) => {
			const counter = (start: number) =>
				`export let n = ${start}\nexport function step() {\n\tn++\n}\n`;
			const target = sourceProject({
				"counter.js": counter(0),
				"second.js": counter(0),
				"bridge.js": 'export { n, step } from "./counter.js"\n',
				"main.js":
					'import { n, step } from "./bridge.js"\nconsole.log(n)\nstep()\nconsole.log(n)\n',
			});
			const expectPrinted = (stdout: string) => {
				expect(oracle(target.graph.entry, [[]])[0]).toMatchObject({ stdout, status: 0 });
				expect(run(target.output)).toMatchObject({ stdout, status: 0 });
				expectControlBytes(target, pack);
			};
			const dependencies = ({ details, families }: TraceDocument) => ({
				changed: (details.changedInputs as Array<string>).map((file) =>
					path.basename(file),
				),
				rediscoverBecause: details.rediscoverBecause ?? null,
				emitted: families
					.filter(({ action }) => action === "emitted")
					.map(({ id }) => id.split("#")[0]),
			});
			await withRebuilds(mode, target, pack, async (rebuild) => {
				expectPrinted("0\n1\n");

				const repointed = await rebuild(() =>
					save(target, { "bridge.js": 'export { n, step } from "./second.js"\n' }),
				);
				expect(dependencies(repointed).changed).toEqual(["bridge.js"]);
				expect(dependencies(repointed).rediscoverBecause).toBeTruthy();
				expectPrinted("0\n1\n");

				const edited = await rebuild(() =>
					save(target, { "counter.js": counter(9), "second.js": counter(5) }),
				);
				const { changed, rediscoverBecause, emitted } = dependencies(edited);
				expect(changed).toEqual(["second.js"]);
				expect(rediscoverBecause).toBeNull();
				expect([...new Set(emitted)]).toEqual(["second.js"]);
				expectPrinted("5\n6\n");
			});
		},
	);
});
