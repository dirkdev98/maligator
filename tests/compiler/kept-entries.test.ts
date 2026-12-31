import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HELPERS, KEEP_DOUBLE, KEEP_GENERAL, keptEntry } from "../../src/compiler/abi.ts";
import { arm64Elf } from "../../src/compiler/arm64/target.ts";
import { emitFamily } from "../../src/compiler/compile.ts";
import { elfSymbol, readElf } from "../../src/compiler/elf.ts";
import { familyInputs, programScope, solveProgram } from "../../src/compiler/facts.ts";
import { resolveSpecifier } from "../../src/compiler/graph.ts";
import type { Target } from "../../src/compiler/target.ts";
import { x64Elf } from "../../src/compiler/x64/target.ts";
import { compilerAbiAssertions } from "../../src/runtime-pack/compiler-abi.ts";
import { analyzeProgram } from "./program.ts";

const source = `
export function read(object, a, b) {
	const number = +a / +b;
	const property = object.x;
	return number * (property === 0 ? 2 : 3);
}
`;
const id = "main.js";

describe.each([
	{ target: { arch: "arm64", format: "elf" } as const, machine: arm64Elf as Target },
	{ target: { arch: "x86-64" } as const, machine: x64Elf as Target },
])("$target.arch helper ABI", ({ target, machine }) => {
	it("has no allocated volatile homes in the role registers of a local shared body", () => {
		const { roles, registers } = machine;
		const general = [
			...roles.ARGS.slice(2),
			...roles.ENTRY,
			roles.RET,
			roles.CELL,
			roles.ROW,
			...(machine.wordRegister === undefined ? [roles.WORD] : []),
			roles.LOADED,
			roles.CALLEE,
			roles.T0,
			roles.T1,
			roles.T2,
			roles.DIVIDEND,
			roles.TAG,
			roles.SPARE,
			roles.VM,
			roles.FP,
		];
		const double = [
			roles.D0,
			roles.D1,
			roles.D2,
			roles.D3,
			roles.D4,
			roles.SLOT_DOUBLE,
			roles.CYCLE_DOUBLE,
		];
		expect(
			general.filter(
				(reg) =>
					(registers.general.allMask & ~registers.general.keptMask & (1 << reg)) !== 0,
			),
		).toEqual([]);
		expect(
			double.filter(
				(reg) =>
					(registers.double.allMask & ~registers.double.keptMask & (1 << reg)) !== 0,
			),
		).toEqual([]);
	});

	it("saves and restores exactly the target's volatile value homes in its pack entry", () => {
		const header = readFileSync(
			new URL("../../runtime/pack/mal_poc.h", import.meta.url),
			"utf8",
		);
		const generated = compilerAbiAssertions(header);
		const { general, double } = machine.registers;
		const volatile = (pool: typeof general, prefix: string) =>
			pool.all.filter((reg) => !pool.kept.includes(reg)).map((reg) => `${prefix}${reg}`);
		const arm = target.arch === "arm64";
		const registers = [...volatile(general, "x"), ...volatile(double, "d")];
		for (const direction of ["SAVE", "LOAD"]) {
			const name = arm ? `ARM64_${direction}_ALL` : `X64_${direction}_ALL`;
			const asm = generated
				.split("\n")
				.find((line) => line.startsWith(`#define MAL_POC_KEPT_${name} `))!;
			if (!arm) {
				const moves = asm.match(/movq [^\\]+/g) ?? [];
				expect(moves).toEqual(
					direction === "SAVE"
						? [
								"movq %rsi, (%rsp)",
								"movq %rdi, 8(%rsp)",
								"movq %r13, %rdi",
								"movq %rax, %rsi",
							]
						: ["movq (%rsp), %rsi", "movq 8(%rsp), %rdi"],
				);
				expect(asm.match(/xmm[0-9]+/g)).toEqual(volatile(double, "xmm"));
				continue;
			}
			// The entry takes its first argument and the VM from registers that are no homes.
			const passes = direction === "SAVE" ? ["x1", "x0", "x0", "x20"] : [];
			expect(asm.match(/(?:x|d)[0-9]+/g)).toEqual([...registers, ...passes]);
			const generalAsm = generated
				.split("\n")
				.find((line) =>
					line.startsWith(`#define MAL_POC_KEPT_ARM64_${direction}_GENERAL `),
				)!;
			expect(generalAsm.match(/(?:x|d)[0-9]+/g)).toEqual([
				...volatile(general, "x"),
				...passes,
			]);
		}
	});

	it("links the preserving get entry when the caller has a live volatile double", () => {
		const module = analyzeProgram(new Map([[id, source]]), id).get(id)!;
		const program = solveProgram(id, new Map([[id, module.outline]]), resolveSpecifier);
		const family = module.outline.families.find(({ name }) => name === "read")!;
		const inputs = familyInputs(
			module.outline,
			family,
			false,
			programScope(program),
		)!.inputs;
		// emitFamily verifies the object in each target's normal pipeline.
		const readSymbols = (allocation: "linear-scan" | "spill-only") => {
			const object = emitFamily(module, family.name, inputs, {
				...target,
				allocation,
			}).object;
			return readElf(object).symbols.map(({ name }) => name);
		};
		const kept = elfSymbol(keptEntry(HELPERS.getNamed, KEEP_DOUBLE)!);
		const general = elfSymbol(keptEntry(HELPERS.getNamed, KEEP_GENERAL)!);
		expect(readSymbols("linear-scan")).toContain(kept);
		const spilled = readSymbols("spill-only");
		expect(spilled).toContain(elfSymbol(HELPERS.getNamed));
		expect(spilled).not.toContain(kept);
		expect(spilled).not.toContain(general);
	});
});
