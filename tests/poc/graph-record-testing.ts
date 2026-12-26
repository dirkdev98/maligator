import * as path from "node:path";
import { expect } from "vitest";
import { editLeaf, leafConstants, moduleFile } from "../../bench/poc/scaling/graph.ts";
import { storedHead } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { automaticPolicy } from "../../src/driver/pool.ts";
import { buildProduct, expectCleanControlBytes } from "./control-testing.ts";
import { build, cleanCopy, project } from "./support.ts";
import type { Project } from "./support.ts";

/** Makes the private function of module `index` return something else, by its `revision`. */
export function editBody(target: Project, index: number, revision = 1): string {
	const file = moduleFile(index);
	const leaf = target.graph.leaves.find((entry) => entry.file === file)!;
	const [first, ...rest] = leafConstants(target.options, leaf);
	editLeaf(target.graph, leaf, [first! + revision, ...rest]);
	return path.join(target.graph.root, file);
}

/** One private function in each of `modules` modules, which the entry imports. */
export const wide = (modules: number) => project({ leaves: modules, modules });

export function succeed(target: Project, pack: string): TraceDocument {
	const { status, stderr, trace } = build(target, pack);
	expect(status, stderr).toBe(0);
	return trace!;
}

/** The product is the control's, and the stored head the one a build without a history stores. */
export async function expectClean(
	target: Project,
	pack: string,
	step?: string,
): Promise<void> {
	await expectCleanControlBytes(target, pack, step);
	const clean = cleanCopy(target);
	await buildProduct(clean, pack, { schedule: automaticPolicy(), persistence: "full" });
	expect(storedHead(target.store).head, step).toEqual(storedHead(clean.store).head);
}
