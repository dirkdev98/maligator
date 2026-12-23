import { readFileSync } from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";

const compiler = path.resolve(import.meta.dirname, "../../src/compiler");
const ASSEMBLERS = ["arm64.ts", "x64/assembler.ts"];

/**
 * The shortest import chain from a compiler module to each assembler it reaches. Imports of
 * types count too: every emitter, object writer and verifier names an instruction or a
 * relocation of an assembler, so whatever reaches none of them is free of all of those.
 */
function chainsToAssemblers(entry: string): Array<string> {
	const chains = new Map([[path.join(compiler, entry), entry]]);
	for (const [file, chain] of chains)
		for (const [, specifier] of readFileSync(file, "utf8").matchAll(
			/^(?:import|export|\}).* from "(\.[^"]+)";$/gm,
		)) {
			const imported = path.resolve(path.dirname(file), specifier!);
			if (!chains.has(imported))
				chains.set(imported, `${chain} > ${path.relative(compiler, imported)}`);
		}
	return ASSEMBLERS.flatMap((name) => chains.get(path.join(compiler, name)) ?? []);
}

test("native output reaches both assemblers", () => {
	expect(chainsToAssemblers("compile.ts")).toHaveLength(ASSEMBLERS.length);
});

test.each([
	["planning a family", "plan.ts"],
	["the portable encoder", "portable.ts"],
	["the compiler in executables that allow eval", "runtime-compiler.ts"],
])("%s reaches no emitter, assembler, verifier or object writer", (_, entry) => {
	expect(chainsToAssemblers(entry)).toEqual([]);
});
