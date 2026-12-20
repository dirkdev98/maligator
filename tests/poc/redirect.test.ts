import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { oracle, requireBuild } from "../../bench/poc/scaling/harness.ts";
import { run } from "../compiler/program.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	preparedPack,
	removeProjects,
	sourceProject,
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

		function checkBuild(step: string, value: number) {
			const trace = requireBuild(step, build(target, pack));
			const clean = cleanCopy(target);
			requireBuild(`${step} (clean)`, build(clean, pack));
			const expected = { stdout: `${value}\n`, status: 0 };
			expect(oracle(target.graph.entry, [[]])[0], step).toMatchObject(expected);
			expect(run(clean.output), `${step} (clean)`).toMatchObject(expected);
			expect(run(target.output), step).toMatchObject(expected);
			return trace;
		}

		checkBuild("cold build", 70);
		const restart = checkBuild("unchanged restart", 70);
		expect(restart.mode).toBe("unchanged");
		expect(restart.counters).toMatchObject({
			bodyOpens: 0,
			lowerings: 0,
			emissions: 0,
			linkJobs: 0,
		});

		writeFileSync(path.join(target.graph.root, "f.js"), reader("B"));
		const redirected = checkBuild("redirect to equally valued B", 70);
		expect(redirected.families).toContainEqual(
			expect.objectContaining({ id: "f.js#f", action: "emitted" }),
		);

		writeFileSync(path.join(target.graph.root, "b.js"), "export const B = 9\n");
		const newBinding = checkBuild("change only B", 90);
		expect(newBinding.families).toContainEqual(
			expect.objectContaining({ id: "f.js#f", action: "emitted" }),
		);

		writeFileSync(path.join(target.graph.root, "a.js"), "export const A = 8\n");
		const oldBinding = checkBuild("change only A", 90);
		expect(oldBinding.counters).toMatchObject({
			changedFiles: 1,
			modulesReopened: 0,
			lowerings: 0,
			emissions: 0,
			linkJobs: 0,
		});
	});
});
