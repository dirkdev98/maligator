import { readFileSync } from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";

const compiler = path.resolve(import.meta.dirname, "../../src/compiler");
const ASSEMBLERS = ["arm64.ts", "x64/assembler.ts"];

/** The shortest import chain from a compiler module to each of `targets` that it reaches. */
function chains(entry: string, targets: ReadonlyArray<string>): Array<string> {
	const reached = new Map([[path.join(compiler, entry), entry]]);
	for (const [file, chain] of reached)
		for (const [, specifier] of readFileSync(file, "utf8").matchAll(
			/^(?:import|export|\}).* from "(\.[^"]+)";$/gm,
		)) {
			const imported = path.resolve(path.dirname(file), specifier!);
			if (!reached.has(imported))
				reached.set(imported, `${chain} > ${path.relative(compiler, imported)}`);
		}
	return targets.flatMap((name) => reached.get(path.join(compiler, name)) ?? []);
}

/**
 * Imports of types count too: every emitter, object writer and verifier names an instruction
 * or a relocation of an assembler, so whatever reaches none of them is free of all of those.
 */
const chainsToAssemblers = (entry: string) => chains(entry, ASSEMBLERS);

test("native output reaches both assemblers", () => {
	expect(chainsToAssemblers("compile.ts")).toHaveLength(ASSEMBLERS.length);
});

test.each([
	["planning a family", "plan.ts"],
	["the portable encoder", "portable.ts"],
	["the compiler in executables that allow eval", "runtime-compiler.ts"],
	["lowering for any machine", "codegen.ts"],
])("%s reaches no emitter, assembler, verifier or object writer", (_, entry) => {
	expect(chainsToAssemblers(entry)).toEqual([]);
});

test("a machine knows its instructions and nothing about operations, sites or objects", () => {
	expect(
		chains("arm64-machine.ts", [
			"ir.ts",
			"sites.ts",
			"exits.ts",
			"codegen.ts",
			"macho.ts",
		]),
	).toEqual([]);
});
