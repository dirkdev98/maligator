import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compilerProgramFactsFromConfig } from "../src/compiler/shared/compiler-facts.ts";
import {
	Reader,
	readRuntimeFunction,
	Writer,
	writeRuntimeFunction,
} from "../src/compiler/target/program-image-codec.ts";
import {
	encodeRuntimeBodyColumns,
	relocateRuntimeBodyColumns,
	runtimeBodyColumnsMatch,
	writeRuntimeFunctionColumns,
} from "../src/compiler/target/runtime-body-columns.ts";
import type {
	BytecodeFunction,
	BytecodeInstruction,
} from "../src/compiler/target/runtime-image.ts";
import {
	visitRuntimeInstructionConstantIndices,
	vmValueOperandStringIndex,
} from "../src/compiler/target/runtime-image.ts";

// Bodies naming strings, a bigint, a literal template, template objects, string call
// operands and captured slots.
const { runtime } = compileSemanticProgramToProgramImage(
	analyzeSourceAndRunSemanticAnalysis(
		`
	function tag(strings, ...values) { return strings.raw.join("|") + values.join(","); }
	function counter(label) {
		let count = 0;
		let unused = 0;
		return {
			next() { unused = count; count += 1; return label + ":" + count; },
			report() { return tag\`count \${count} of \${label}\`; },
		};
	}
	const c = counter("items");
	c.next();
	globalThis.result = c.report() + String(2n ** 70n) + JSON.stringify({ label: "box" });
	globalThis.table = [["north", 1], ["east", 2], ["south", 3], ["west", 4], ["up", 5], ["down", 6], ["in", 7], ["out", 8]];
	`,
		"runtime-body-columns.js",
	),
	{ facts: compilerProgramFactsFromConfig(resolveBuildConfig({})) },
);

function record(write: (writer: Writer) => void): Uint8Array {
	const writer = new Writer();
	write(writer);
	return writer.finish();
}

type ConstantReference = readonly [string, number];

function constantReferences(fn: BytecodeFunction): Array<ConstantReference> {
	const references: Array<ConstantReference> = [];
	for (const instruction of fn.instructions) {
		visitRuntimeInstructionConstantIndices(instruction, (kind, index) => {
			if (index >= 0) references.push([kind, index]);
		});
		if (
			instruction.opcode === "CALL" ||
			instruction.opcode === "CALL_KNOWN" ||
			instruction.opcode === "CONSTRUCT"
		) {
			const operands = [
				...(instruction.opcode === "CALL_KNOWN" ? [] : [instruction.callee]),
				...(instruction.opcode === "CONSTRUCT" ? [] : [instruction.thisValue]),
				...instruction.arguments,
			];
			for (const operand of operands)
				if (vmValueOperandStringIndex(operand) >= 0)
					references.push(["string operand", vmValueOperandStringIndex(operand)]);
		}
	}
	return references;
}

// What capture compaction does after the image is built: renumber slots, turn dead
// stores into MOVE and shrink the header's slot count.
function replaceCaptureSlots(fn: BytecodeFunction): BytecodeFunction {
	const instructions = fn.instructions.map((instruction): BytecodeInstruction => {
		if (instruction.opcode === "STORE_CAPTURED")
			return { opcode: "MOVE", dst: instruction.src, src: instruction.src };
		if (instruction.opcode === "LOAD_CAPTURED") return { ...instruction, index: 0 };
		return instruction;
	});
	return { ...fn, instructions, capturedCount: Math.min(fn.capturedCount, 1) };
}

describe("runtime body columns", () => {
	it("write each function's wire record as its final instruction objects do", () => {
		expect(
			runtime.functions.some((fn) =>
				fn.instructions.some((instruction) => instruction.opcode === "STORE_CAPTURED"),
			),
		).toBe(true);
		for (const fn of runtime.functions) {
			const columns = encodeRuntimeBodyColumns(fn);
			const compacted = replaceCaptureSlots(fn);
			expect(runtimeBodyColumnsMatch(compacted, columns)).toBe(true);
			expect(
				record((w) => writeRuntimeFunctionColumns(w, compacted, columns, true)),
			).toEqual(record((w) => writeRuntimeFunction(w, compacted, true)));
		}
	});

	it("name every constant at its relocated index", () => {
		const shift = 1000;
		const poolLength = Math.max(
			runtime.stringConstants.length,
			runtime.bigintConstants.length,
			runtime.literalTemplateData.length,
		);
		const shifted = new Map(
			Array.from({ length: poolLength }, (_, index) => [index, index + shift]),
		);
		const relocation = {
			changed: true,
			stringOldToNew: shifted,
			bigintOldToNew: shifted,
			templateOldToNew: shifted,
		};
		const kinds = new Set<string>();
		for (const fn of runtime.functions) {
			const columns = encodeRuntimeBodyColumns(fn);
			relocateRuntimeBodyColumns(columns, relocation);
			const decoded = readRuntimeFunction(
				new Reader(record((w) => writeRuntimeFunctionColumns(w, fn, columns, false))),
			);
			const expected = constantReferences(fn);
			for (const [kind] of expected) kinds.add(kind);
			expect(constantReferences(decoded)).toEqual(
				expected.map(([kind, index]) => [kind, index + shift]),
			);
		}
		expect([...kinds].sort()).toEqual(["bigint", "string", "string operand", "template"]);
	});

	it("stop matching a body once another pass replaced a converted instruction", () => {
		const fn = runtime.functions.find((candidate) => candidate.instructions.length > 0)!;
		const columns = encodeRuntimeBodyColumns(fn);
		const replaced = {
			...fn,
			instructions: fn.instructions.map((instruction) => ({ ...instruction })),
		};
		expect(runtimeBodyColumnsMatch(fn, columns)).toBe(true);
		expect(runtimeBodyColumnsMatch(replaced, columns)).toBe(false);
	});
});
