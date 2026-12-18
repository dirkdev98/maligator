import { expect, it } from "vitest";
import { CoreFunctionBuilder } from "../src/compiler/core/core-builder.ts";
import { CORE_CALLEE_TARGETS_OPAQUE } from "../src/compiler/core/core-callee-targets.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { analyzeCoreCallGraph } from "../src/compiler/core/core-ir-call-targets.ts";
import type { CoreCallGraphIndexState } from "../src/compiler/core/core-ir-call-targets.ts";
import { buildCoreControlFlow } from "../src/compiler/core/core-ir-control-flow.ts";
import type { CoreProgram } from "../src/compiler/core/core-store.ts";
import {
	analysisProgram,
	appendCaller,
	programAnalysisContext,
} from "./helpers/core-program-analysis.ts";

const solveTimeoutMs = 750;

function callTargets(program: CoreProgram, previous?: CoreCallGraphIndexState) {
	const deadline = performance.now() + solveTimeoutMs;
	return analyzeCoreCallGraph(
		program,
		true,
		previous,
		(functionId) => {
			// A synchronous worklist can keep running after Vitest's timer expires.
			if (performance.now() > deadline) throw new Error("Call-target solve timed out");
			return buildCoreControlFlow(program, functionId);
		},
		programAnalysisContext(),
	);
}

function appendConditionalRelay(program: CoreProgram, target: number) {
	const builder = new CoreFunctionBuilder(program, { parameterCount: 1 });
	const entry = builder.createBlock([{}]);
	const recurse = builder.createBlock();
	const base = builder.createBlock();
	const argument = builder.blockParameterValue(entry, 0);
	const [receiver] = builder.appendInstruction(entry, "createUndefined", []);
	const [callee] = builder.appendInstruction(entry, "createFunction", [], {
		attributes: { functionIndex: target },
	});
	const [result] = builder.appendInstruction(entry, "call", [callee!, receiver!]);
	builder.setTerminator(entry, {
		kind: "branch",
		condition: argument,
		consequent: { block: recurse, arguments: [] },
		alternate: { block: base, arguments: [] },
	});
	builder.setTerminator(recurse, { kind: "return", value: result! });
	builder.setTerminator(base, { kind: "return", value: argument });
	return builder.finish(entry).function;
}

function appendKnownCall(program: CoreProgram, target: number, hint: number) {
	const builder = new CoreFunctionBuilder(program);
	const entry = builder.createBlock();
	const [receiver] = builder.appendInstruction(entry, "createUndefined", []);
	const [argument] = builder.appendInstruction(entry, "createFunction", [], {
		attributes: { functionIndex: hint },
	});
	const [callee] = builder.appendInstruction(entry, "createFunction", [], {
		attributes: { functionIndex: target },
	});
	builder.appendInstruction(entry, "call", [callee!, receiver!, argument!]);
	builder.setTerminator(entry, { kind: "return", value: receiver! });
	builder.finish(entry);
}

function appendEscapingClosure(program: CoreProgram, target: number) {
	const builder = new CoreFunctionBuilder(program);
	const entry = builder.createBlock();
	const [closure] = builder.appendInstruction(entry, "createFunction", [], {
		attributes: { functionIndex: target },
	});
	builder.setTerminator(entry, { kind: "return", value: closure! });
	builder.finish(entry);
}

it(
	"retracts a provisional return target after a recursive callee escapes",
	{ timeout: 1_500 },
	() => {
		const program = analysisProgram();
		const first = appendCaller(program, 1).function;
		appendCaller(program, 3);
		appendKnownCall(program, 3, first);
		const head = appendConditionalRelay(program, first);
		appendEscapingClosure(program, head);

		expect(callTargets(program).returnTargets(head)).toEqual(CORE_CALLEE_TARGETS_OPAQUE);
	},
);

it(
	"retracts a cached return target when an edit closes a recursive return cycle",
	{ timeout: 1_500 },
	() => {
		const program = analysisProgram();
		const head = appendConditionalRelay(program, 1);
		const forwarder = appendCaller(program, 2).function;
		appendCaller(program, 3);
		const builder = new CoreFunctionBuilder(program);
		const entry = builder.createBlock();
		const [receiver] = builder.appendInstruction(entry, "createUndefined", []);
		const [callee] = builder.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: head },
		});
		const [result] = builder.appendInstruction(entry, "createUndefined", []);
		const instruction = builder.bodyInstructionIds(entry).at(-1)!;
		builder.setTerminator(entry, { kind: "return", value: result! });
		const edited = builder.finish(entry).function;
		appendKnownCall(program, head, forwarder);

		const before = callTargets(program);
		expect(before.returnTargets(head).functions).toEqual([forwarder]);

		appendEscapingClosure(program, head);
		const editor = CoreEditor.open(program, edited);
		editor.replaceInstruction(instruction, "call", [callee!, receiver!]);
		editor.commit();

		expect(callTargets(program, before).returnTargets(head)).toEqual(
			CORE_CALLEE_TARGETS_OPAQUE,
		);
	},
);
