import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { beforeAll, expect } from "vitest";
import { requireBuild } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { LIMITS } from "../../src/compiler/limits.ts";
import { buildCleanControl, buildProduct } from "./control-testing.ts";
import { build, cleanCopy, preparedPack, sourceProject } from "./support.ts";
import type { Project } from "./support.ts";

export let pack = "";

export function setupIncrementalTests(): void {
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);
}

export function edit(project: Project, file: string, source: string): void {
	writeFileSync(path.join(project.graph.root, file), source);
}

export function output(command: string, args: ReadonlyArray<string>): string {
	const run = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 });
	expect(run.status, run.stderr || run.error?.message).toBe(0);
	return run.stdout;
}

export function family(trace: TraceDocument, id: string) {
	const found = trace.families.find((entry) => entry.id === id);
	if (found === undefined) throw new Error(`missing family ${id} in trace`);
	return found;
}

export function emittedFamilies({ families }: TraceDocument): Array<string> {
	return families
		.filter(({ action }) => action === "emitted")
		.map(({ id }) => id)
		.toSorted();
}

export function rebuild(
	project: Project,
	step: string,
	args: ReadonlyArray<string> = [],
) {
	return requireBuild(step, build(project, pack, args));
}
/** Declares what `mark` calls. */
export const kept = "function mark() {}\n";
/**
 * Keeps a function that starts with it and computes anything from being copied into its
 * callers: that is more than one which always makes calls may have. With more of them it can
 * get too large for an entry that takes Numbers.
 */
export const mark = "mark();".repeat(LIMITS.standard.calling);

export function expectPrinted(
	project: Project,
	args: ReadonlyArray<string>,
	printed: string,
) {
	expect(output(process.execPath, [project.graph.entry, ...args])).toBe(printed);
	expect(output(project.output, args)).toBe(printed);
}

/** What a build that kept the previous graph has in its trace. */
export const KEPT_GRAPH = { rediscoverBecause: null, moduleVisits: 0 };
export function graphWork({ counters, details }: TraceDocument) {
	return {
		rediscoverBecause: details.rediscoverBecause ?? null,
		moduleVisits: counters.moduleVisits,
	};
}

export interface FamilyProgram {
	readonly files: Readonly<Record<string, string>>;
	readonly edits: ReadonlyArray<{
		readonly change: string;
		readonly files: Readonly<Record<string, string>>;
		readonly emitted: ReadonlyArray<string>;
	}>;
}

export async function expectConsumedFamilies(
	name: string,
	{ files, edits }: FamilyProgram,
) {
	const project = sourceProject(files);
	rebuild(project, `${name}: seed`);
	for (const { change, files: edited, emitted } of edits) {
		for (const [file, source] of Object.entries(edited)) edit(project, file, source);
		const trace = rebuild(project, `${name}: ${change}`);
		const node = output(process.execPath, [project.graph.entry]);
		expect(output(project.output, []), change).toBe(node);
		const { executable } = await buildCleanControl(project, pack);
		expect(readFileSync(project.output).equals(executable), change).toBe(true);
		const shuffled = cleanCopy(project);
		await buildProduct(shuffled, pack, {
			schedule: { helpers: 7, coordinatorCompiles: false, spawn: "eager" },
			persistence: "full",
			perturb: 3,
		});
		expect(readFileSync(shuffled.output).equals(executable), change).toBe(true);
		expect(emittedFamilies(trace), change).toEqual(emitted);
	}
}
