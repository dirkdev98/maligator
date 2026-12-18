import { expect, it } from "vitest";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";

function suspendedProgram() {
	const { program } = lowerSemanticProgramToCore(
		analyzeSourceAndRunSemanticAnalysis(
			`
			async function* inspect(value, select) {
				let next = value;
				try {
					if (select) next = await select(next);
					yield next;
					switch (next) {
						case 1: return 2;
						case "label": return 3;
						default: return next;
					}
				} catch (error) {
					yield error;
				}
			}
			globalThis.inspect = inspect;
			`,
			"/entry.js",
		),
	);
	program.finalizeConstructionGeneration();
	return program;
}

it("rebuilds every function without renumbering occupied or abandoned slots", () => {
	const program = suspendedProgram();
	const generator = [...program.functionIds()].find(
		(id) => program.function(id).isGenerator,
	)!;
	const fn = program.function(generator);
	const editor = CoreEditor.open(program, generator);
	const before = fn.blockTerminator(fn.entry);
	const dead = editor.insertInstruction(fn.entry, before, "createArray", [], {
		attributes: { length: 0 },
	});
	const use = editor.insertInstruction(fn.entry, before, "move", dead.outputs);
	editor.removeInstruction(use.instruction);
	editor.removeInstruction(dead.instruction);
	editor.commit();

	for (const id of program.functionIds()) {
		const original = program.function(id).functionRecord();
		const rebuilt = program.rebuildFunctionRecord(original).functionRecord();
		expect(rebuilt).toStrictEqual(original);
		expect(rebuilt.columns.instructionOpcode).not.toBe(
			original.columns.instructionOpcode,
		);
	}
});

it("rejects an operand extent outside the record's columns", () => {
	const program = suspendedProgram();
	const generator = [...program.functionIds()].find(
		(id) => program.function(id).isGenerator,
	)!;
	const original = program.function(generator).functionRecord();
	const columns = {
		...original.columns,
		instructionOperandStart: original.columns.instructionOperandStart.map(() => -1),
	};
	expect(() => program.rebuildFunctionRecord({ ...original, columns })).toThrow(
		"Invalid Core function record extent",
	);
});
