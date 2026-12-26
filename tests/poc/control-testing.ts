import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { build } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { cleanCopy } from "./support.ts";
import type { Project } from "./support.ts";

export function buildProduct(
	target: Project,
	pack: string,
	options: Omit<BuildOptions, "entry" | "output" | "store" | "pack">,
) {
	return build({
		...options,
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		pack,
	});
}

/** One compiler participant reads and writes no records, so the control is independent of reuse. */
export async function buildCleanControl(
	target: Project,
	pack: string,
	product: "native" | "portable" = "native",
) {
	const control = cleanCopy(target);
	const { trace } = await buildProduct(control, pack, {
		product,
		listFamilies: true,
		persistence: "off",
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
	});
	return { trace, output: control.output, executable: readFileSync(control.output) };
}

export async function expectCleanControlBytes(
	target: Project,
	pack: string,
	step?: string,
) {
	const { executable } = await buildCleanControl(target, pack);
	expect(readFileSync(target.output).equals(executable), step).toBe(true);
}
