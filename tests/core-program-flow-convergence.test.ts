import { expect, it } from "vitest";
import { CoreAnalysisManager } from "../src/compiler/core/core-analysis-manager.ts";
import { CoreFunctionBuilder } from "../src/compiler/core/core-builder.ts";
import {
	CORE_CALLEE_TARGET_CAP,
	CORE_CALLEE_TARGETS_BOTTOM,
	CORE_CALLEE_TARGETS_NON_CALLABLE,
	CORE_CALLEE_TARGETS_OPAQUE,
} from "../src/compiler/core/core-callee-targets.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { analyzeCoreCallGraph } from "../src/compiler/core/core-ir-call-targets.ts";
import type { CoreCallGraphIndexState } from "../src/compiler/core/core-ir-call-targets.ts";
import { buildCoreControlFlow } from "../src/compiler/core/core-ir-control-flow.ts";
import { CoreOptimizationReportBuilder } from "../src/compiler/core/core-optimization-report.ts";
import { CORE_PROGRAM_FLOW_ANALYSIS } from "../src/compiler/core/core-program-flow-analysis.ts";
import type { CoreProgram } from "../src/compiler/core/core-store.ts";
import {
	analysisProgram,
	appendCaller,
	appendLeaf,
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

it("retracts a closure published only through a recursive argument after its source call is removed", () => {
	const program = analysisProgram();
	const caller = new CoreFunctionBuilder(program);
	const entry = caller.createBlock();
	const [receiver] = caller.appendInstruction(entry, "createUndefined", []);
	const [loop] = caller.appendInstruction(entry, "createFunction", [], {
		attributes: { functionIndex: 1 },
	});
	const [callback] = caller.appendInstruction(entry, "createFunction", [], {
		attributes: { functionIndex: 2 },
	});
	caller.appendInstruction(entry, "call", [loop!, receiver!, callback!]);
	const source = caller.bodyInstructionIds(entry).at(-1)!;
	caller.appendInstruction(entry, "call", [loop!, receiver!, receiver!]);
	caller.setTerminator(entry, { kind: "return", value: receiver! });
	const callerId = caller.finish(entry).function;

	const recursive = new CoreFunctionBuilder(program, { parameterCount: 1 });
	const body = recursive.createBlock([{}]);
	const parameter = recursive.blockParameterValue(body, 0);
	const [missing] = recursive.appendInstruction(body, "createUndefined", []);
	const [self] = recursive.appendInstruction(body, "loadCallee", []);
	recursive.appendInstruction(body, "call", [self!, missing!, parameter]);
	recursive.setTerminator(body, { kind: "return", value: parameter });
	recursive.finish(body);
	const callbackId = appendLeaf(program).function;

	const manager = new CoreAnalysisManager(
		program,
		programAnalysisContext(),
		new CoreOptimizationReportBuilder(program),
	);
	const escapes = () =>
		manager
			.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" })
			.summaries.summary(callbackId)?.externallyReachable;
	expect(escapes()).toBe(true);

	const editor = CoreEditor.open(program, callerId);
	editor.replaceInstruction(source, "createUndefined", []);
	editor.commit();

	expect(escapes()).toBe(false);
});

it.each([
	{ route: "as a forwarded argument", throughCall: false },
	{ route: "through a call result", throughCall: true },
])(
	"retracts a closure circulated $route when its source call is removed",
	({ throughCall }) => {
		const program = analysisProgram();
		const caller = new CoreFunctionBuilder(program);
		const entry = caller.createBlock();
		const [missing] = caller.appendInstruction(entry, "createUndefined", []);
		const [head] = caller.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: 1 },
		});
		const [callback] = caller.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: 3 },
		});
		caller.appendInstruction(entry, "call", [head!, missing!, callback!]);
		const source = caller.bodyInstructionIds(entry).at(-1)!;
		caller.appendInstruction(entry, "call", [head!, missing!, missing!]);
		caller.setTerminator(entry, { kind: "return", value: missing! });
		const callerId = caller.finish(entry).function;

		const appendRelay = (target: number) => {
			const relay = new CoreFunctionBuilder(program, { parameterCount: 1 });
			const body = relay.createBlock([{}]);
			const parameter = relay.blockParameterValue(body, 0);
			const [missing] = relay.appendInstruction(body, "createUndefined", []);
			const [callee] = relay.appendInstruction(body, "createFunction", [], {
				attributes: { functionIndex: target },
			});
			const argument = throughCall
				? relay.appendInstruction(body, "call", [parameter, missing!])[0]!
				: parameter;
			relay.appendInstruction(body, "call", [callee!, missing!, argument]);
			relay.setTerminator(body, { kind: "return", value: missing! });
			return relay.finish(body).function;
		};
		const relay = appendRelay(2);
		appendRelay(relay);
		const appendConverter = (target: number) => {
			const builder = new CoreFunctionBuilder(program);
			const entry = builder.createBlock();
			const [closure] = builder.appendInstruction(entry, "createFunction", [], {
				attributes: { functionIndex: target },
			});
			builder.setTerminator(entry, { kind: "return", value: closure! });
			return builder.finish(entry).function;
		};
		let published: number;
		if (throughCall) {
			appendConverter(4);
			published = appendConverter(3);
		} else {
			published = appendLeaf(program).function;
		}

		const before = callTargets(program);
		expect(before.publishedFunctions(relay)).toContain(published);

		const editor = CoreEditor.open(program, callerId);
		editor.replaceInstruction(source, "createUndefined", []);
		editor.commit();

		expect(callTargets(program, before).publishedFunctions(relay)).not.toContain(
			published,
		);
	},
);

it("retracts a recursive argument bound after the calls that widened it are removed", () => {
	const program = analysisProgram();
	const caller = new CoreFunctionBuilder(program);
	const entry = caller.createBlock();
	const [missing] = caller.appendInstruction(entry, "createUndefined", []);
	const [callee] = caller.appendInstruction(entry, "createFunction", [], {
		attributes: { functionIndex: 1 },
	});
	const sources = [];
	for (let index = 0; index <= CORE_CALLEE_TARGET_CAP; index++) {
		const [argument] = caller.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: index + 2 },
		});
		caller.appendInstruction(entry, "call", [callee!, missing!, argument!]);
		sources.push(caller.bodyInstructionIds(entry).at(-1)!);
	}
	caller.appendInstruction(entry, "call", [callee!, missing!, missing!]);
	caller.setTerminator(entry, { kind: "return", value: missing! });
	const callerId = caller.finish(entry).function;

	const relay = new CoreFunctionBuilder(program, { parameterCount: 1 });
	const body = relay.createBlock([{}]);
	const parameter = relay.blockParameterValue(body, 0);
	const [self] = relay.appendInstruction(body, "loadCallee", []);
	const [receiver] = relay.appendInstruction(body, "createUndefined", []);
	relay.appendInstruction(body, "call", [self!, receiver!, parameter]);
	relay.setTerminator(body, { kind: "return", value: receiver! });
	const relayId = relay.finish(body).function;
	for (const _ of sources) appendLeaf(program);

	const before = callTargets(program);
	expect(before.targets(relayId, parameter).anyScript).toBe(true);

	const editor = CoreEditor.open(program, callerId);
	for (const instruction of sources)
		editor.replaceInstruction(instruction, "createUndefined", []);
	editor.commit();

	expect(callTargets(program, before).targets(relayId, parameter)).toEqual(
		CORE_CALLEE_TARGETS_NON_CALLABLE,
	);
});

it("gives a call to a noncallable value no normal return target", () => {
	const program = analysisProgram();
	const builder = new CoreFunctionBuilder(program);
	const entry = builder.createBlock();
	const [missing] = builder.appendInstruction(entry, "createUndefined", []);
	const [result] = builder.appendInstruction(entry, "call", [missing!, missing!]);
	builder.setTerminator(entry, { kind: "return", value: result! });
	const caller = builder.finish(entry).function;

	expect(callTargets(program).returnTargets(caller)).toEqual(CORE_CALLEE_TARGETS_BOTTOM);
});

it("retracts the unknown-caller bound when a new closure closes an uncalled function", () => {
	const program = analysisProgram();
	const entry = appendLeaf(program);
	const builder = new CoreFunctionBuilder(program, { parameterCount: 1 });
	const body = builder.createBlock([{}]);
	const parameter = builder.blockParameterValue(body, 0);
	builder.setTerminator(body, { kind: "return", value: parameter });
	const closed = builder.finish(body).function;
	const before = callTargets(program);
	expect(before.returnTargets(closed)).toEqual(CORE_CALLEE_TARGETS_OPAQUE);

	const editor = CoreEditor.open(program, entry.function);
	editor.replaceInstruction(entry.valueInstruction, "createFunction", [], {
		attributes: { functionIndex: closed },
	});
	const [unused] = editor.insertInstruction(
		editor.function.entry,
		editor.function.blockTerminator(editor.function.entry),
		"createUndefined",
		[],
	).outputs;
	editor.replaceTerminator(editor.function.entry, { kind: "return", value: unused! });
	editor.commit();

	expect(callTargets(program, before).returnTargets(closed)).toEqual(
		CORE_CALLEE_TARGETS_BOTTOM,
	);
});

it("wakes a caller that read a withdrawn return after an edit restores the same target", () => {
	const program = analysisProgram();
	const caller = appendCaller(program, 1).function;
	const leaf = new CoreFunctionBuilder(program);
	const entry = leaf.createBlock();
	const [closure] = leaf.appendInstruction(entry, "createFunction", [], {
		attributes: { functionIndex: 2 },
	});
	leaf.setTerminator(entry, { kind: "return", value: closure! });
	const callee = leaf.finish(entry).function;
	const target = appendLeaf(program).function;
	const before = callTargets(program);

	const editCaller = CoreEditor.open(program, caller);
	const [, receiver] = editCaller.function.bodyInstructionIds(editCaller.function.entry);
	editCaller.replaceInstruction(receiver!, "createNull", []);
	editCaller.commit();
	const editCallee = CoreEditor.open(program, callee);
	editCallee.insertInstruction(
		entry,
		editCallee.function.blockTerminator(entry),
		"createUndefined",
		[],
	);
	editCallee.commit();

	expect(callTargets(program, before).returnTargets(caller).functions).toEqual([target]);
});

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
