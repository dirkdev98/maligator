import { readFileSync, renameSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { oracle, requireBuild, WatchProcess } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { run } from "../compiler/program.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	preparedPack,
	removeProjects,
	sourceProject,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

function reader(binding: "A" | "B"): string {
	// Keep both modules reachable so the redirect changes the read within a fixed graph.
	return `import { A } from "./a.js"
import { B } from "./b.js"
export function f() { return ${binding} }
`;
}

type Rebuild = (
	edits: Readonly<Record<string, string>>,
) => TraceDocument | Promise<TraceDocument>;

/** Builds a target cold, then gives `use` a way to edit files and rebuild with the traced work. */
async function withRebuilds(
	mode: "restart" | "watch",
	target: Project,
	pack: string,
	use: (rebuild: Rebuild) => Promise<void>,
): Promise<void> {
	const write = (edits: Readonly<Record<string, string>>) => {
		const files = Object.keys(edits).map((file) => path.join(target.graph.root, file));
		// A write in place is several events on Linux. A late one for a file outside the
		// graph starts another build, whose trace replaces the one a test is about to read.
		for (const [index, text] of Object.values(edits).entries()) {
			const saved = `${files[index]!}.saved`;
			writeFileSync(saved, text);
			renameSync(saved, files[index]!);
		}
		return files.at(-1)!;
	};
	if (mode === "restart") {
		requireBuild("cold build", build(target, pack));
		await use((edits) => {
			write(edits);
			return requireBuild(Object.keys(edits).join(), build(target, pack));
		});
		return;
	}
	const traceFile = path.join(target.root, "watch.json");
	const watcher = new WatchProcess({
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		pack,
		args: ["--placement", "production", "--trace", traceFile],
	});
	try {
		expect((await watcher.build(0, 60_000)).ok).toBe(true);
		await use(async (edits) => {
			const after = watcher.messages.length;
			const last = write(edits);
			const report = await watcher.next(
				({ type, changedInputs }) =>
					type === "build" &&
					((changedInputs as Array<string> | undefined) ?? []).includes(last),
				after,
				30_000,
			);
			expect(report?.ok).toBe(true);
			// The report is printed before its trace file is written.
			return await vi.waitFor(() => {
				const trace = JSON.parse(readFileSync(traceFile, "utf8")) as TraceDocument & {
					generation: number;
				};
				expect(trace.generation).toBe(report!.generation);
				return trace;
			});
		});
	} finally {
		await watcher.quit();
	}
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
				const clean = cleanCopy(target);
				requireBuild("clean build", build(clean, pack));
				expect(executableDigest(target)).toBe(executableDigest(clean));
			};
			const dependencies = ({ details, families }: TraceDocument) => ({
				changed: (details.changedInputs as Array<string>).map((file) =>
					path.basename(file),
				),
				rediscoverBecause: details.rediscoverBecause ?? null,
				emitted: families
					.filter(({ action }) => action === "emitted")
					.map(({ id }) => id)
					.sort(),
			});
			await withRebuilds(mode, target, pack, async (rebuild) => {
				expectPrinted("0\n1\n");

				const repointed = await rebuild({
					"bridge.js": 'export { n, step } from "./second.js"\n',
				});
				expect(dependencies(repointed)).toEqual({
					changed: ["bridge.js"],
					rediscoverBecause: "imports of bridge.js changed",
					emitted: [
						"main.js#<main>",
						"main.js#<module>",
						"second.js#<module>",
						"second.js#step",
					],
				});
				expectPrinted("0\n1\n");

				const edited = await rebuild({
					"counter.js": counter(9),
					"second.js": counter(5),
				});
				expect(dependencies(edited)).toEqual({
					changed: ["second.js"],
					rediscoverBecause: null,
					emitted: ["second.js#<module>"],
				});
				expectPrinted("5\n6\n");
			});
		},
	);
});
