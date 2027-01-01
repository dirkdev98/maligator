import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { emitFamily } from "../../src/compiler/compile.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import { analyzeProgram } from "./program.ts";

// The lowering then checks every operation against the registers it may write.
beforeEach(() => vi.stubEnv("MAL_VERIFY_LOOP_HOMES", "1"));
afterEach(() => vi.unstubAllEnvs());

/** Emits every function of a module for ARM64 with the few registers of x86-64. */
function emitNarrow(source: string, allocation: "narrow" | "narrow-spill-only") {
	const id = "main.js";
	const module = analyzeProgram(new Map([[id, source]]), id).get(id)!;
	const program = solveProgram(id, new Map([[id, module.outline]]), resolveSpecifier);
	for (const family of module.outline.families) {
		const { inputs } = familyInputs(
			module.outline,
			family,
			false,
			programScope(program),
		)!;
		emitFamily(module, family.name, inputs, {
			arch: "arm64",
			format: "elf",
			allocation,
		});
	}
}

test.each(["narrow", "narrow-spill-only"] as const)(
	"a receiver stays in its register until its method is found, with %s registers",
	(allocation) => {
		const source = `
class Row { found(name) { return name } }
export const define = (name) =>
	Object.defineProperty(Row.prototype, name, { get() { return this.found(name) } })
`;
		expect(() => emitNarrow(source, allocation)).not.toThrow();
	},
);
