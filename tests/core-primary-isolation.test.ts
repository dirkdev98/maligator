import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { CoreFunctionBuilder } from "../src/compiler/core/core-builder.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { CORE_RECORD_OWN_DATA_EFFECT_FACT } from "../src/compiler/core/core-internal-attributes.ts";
import { coreOpcodeRegistry } from "../src/compiler/core/core-ir-opcodes.ts";
import { analyzeCoreCapturedCellKinds } from "../src/compiler/core/core-ir-value-kinds.ts";
import { verifyCoreFunction } from "../src/compiler/core/core-ir-verifier.ts";
import { coreInstructionId, formatCoreProgram } from "../src/compiler/core/core-ir.ts";
import { coreEvaluatorGlobalWrites } from "../src/compiler/core/core-module-globals.ts";
import type { CoreInstrumentationMode } from "../src/compiler/core/core-optimization-report.ts";
import {
	corePrimaryAttemptCodec,
	decodeCorePrimaryAttempt,
	encodeCorePrimaryAttempt,
} from "../src/compiler/core/core-primary-attempt-record-codec.ts";
import {
	captureCorePrimaryAttempt,
	restoreCorePrimaryAttempt,
} from "../src/compiler/core/core-primary-attempt-record.ts";
import type {
	CorePrimaryExecutionOptions,
	CorePrimaryHelperExecutor,
	CorePrimarySessionMeasurement,
} from "../src/compiler/core/core-primary-execution.ts";
import { CorePrimaryHelper } from "../src/compiler/core/core-primary-helper.ts";
import type { CorePrimaryHelperResult } from "../src/compiler/core/core-primary-helper.ts";
import { CorePrimaryReads } from "../src/compiler/core/core-primary-reads.ts";
import { CorePrimaryTrace } from "../src/compiler/core/core-primary-trace.ts";
import { coreModulePrivateNames } from "../src/compiler/core/core-private-names.ts";
import { lowerPrivateRestIteration } from "../src/compiler/core/core-rest-iteration.ts";
import {
	CORE_FUNCTION_VERSION_DOMAINS,
	CoreProgram,
} from "../src/compiler/core/core-store.ts";
import type { CoreSourcePosition } from "../src/compiler/core/core-store.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import type { CompileCoreOptions } from "../src/compiler/pipeline/compile-core-common.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compileEntrypoint } from "../src/compiler/pipeline/compile-program.ts";
import { COMPILER_VALUE_KIND_NUMBER } from "../src/compiler/shared/compiler-value-kinds.ts";
import { serializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";
import { programAnalysisContext } from "./helpers/core-program-analysis.ts";

const SOURCE = `
	const settings = { limit: 3, label: "field" };
	function read(extra) { return settings.limit + extra; }
	async function* inspect(next) {
		try {
			yield await next(settings.label);
			return read(4);
		} catch (error) {
			yield error;
		}
	}
	function first(value) { return value; }
	function second(value) { return value; }
	function third(value) { return value; }
	globalThis.entries = [read, inspect, first, second, third];
`;

// Earlier turns here change cell proofs that later attempts recorded, so the join recheck
// still sends some attempt back to rerun.
const RERUN_SOURCE = `
	const settings = { limit: 3, label: "field" };
	function outer(extra) {
		const box = { size: settings.limit, extra };
		return () => box.size + settings.limit;
	}
	function read(extra) { return settings.limit + extra; }
	async function* inspect(next) {
		try {
			yield await next(settings.label);
			return read(4);
		} catch (error) {
			yield error;
		}
	}
	function first(value) { return value; }
	globalThis.entries = [outer, read, inspect, first];
`;

function compile(
	execution?: CorePrimaryExecutionOptions,
	instrumentation?: CoreInstrumentationMode,
	source = SOURCE,
	afterCoreOptimization?: CompileCoreOptions["afterCoreOptimization"],
): Uint8Array {
	const { runtime } = compileSemanticProgramToProgramImage(
		analyzeSourceAndRunSemanticAnalysis(source, "/entry.js"),
		{
			corePrimaryExecution: execution,
			coreInstrumentation: instrumentation,
			afterCoreOptimization,
		},
	);
	return serializeRuntimeImage(runtime, { debugInfo: false });
}

it("keeps the emitted image when primary sessions run on private stores", () => {
	const samples: Array<CorePrimarySessionMeasurement> = [];
	const inline = compile(
		{ mode: "inline", onSession: (sample) => samples.push(sample) },
		"phases",
	);
	expect(inline).toEqual(compile(undefined, "phases"));
	expect(samples.some(({ outcome }) => outcome === "committed")).toBe(true);
});

it("reruns a discarded primary session at its serial turn", () => {
	const samples: Array<CorePrimarySessionMeasurement> = [];
	const inline = compile({
		mode: "inline",
		discardEvery: 1,
		onSession: (sample) => samples.push(sample),
	});
	expect(
		samples.some(
			({ outcome, stagedOperations }) =>
				outcome === "discarded" && (stagedOperations["function-journal"] ?? 0) > 0,
		),
	).toBe(true);
	expect(inline).toEqual(compile());
});

it("records the blockers of every rerun attempt without changing the image", () => {
	const samples: Array<CorePrimarySessionMeasurement> = [];
	const ahead = compile(
		{
			mode: "ahead",
			lookahead: 4,
			diagnose: true,
			onSession: (sample) => samples.push(sample),
		},
		undefined,
		RERUN_SOURCE,
	);
	expect(ahead).toEqual(compile(undefined, undefined, RERUN_SOURCE));
	expect(samples.some(({ outcome }) => outcome === "retried")).toBe(true);
	for (const { outcome, blockers, fallbackReasons } of samples) {
		const reasons = blockers?.map(({ reason }) => reason) ?? [];
		expect(reasons.length > 0).toBe(outcome !== "committed");
		expect(reasons).toEqual(expect.arrayContaining([...fallbackReasons]));
	}
});

it("preserves the final Core stores and publication order when attempts run ahead", () => {
	const states: Array<unknown> = [];
	const snapshot: NonNullable<CompileCoreOptions["afterCoreOptimization"]> = (
		program,
	) => {
		states.push({
			core: formatCoreProgram(program),
			tables: [
				program.stringConstants,
				program.bigintConstants,
				program.literalTemplateData,
				program.globalCount,
			],
			versions: program.versions,
			journal: Array.from({ length: program.programFlowRevision }, (_, revision) => [
				program.programFlowFunctionAt(revision),
				program.programFlowDomainMaskAt(revision),
			]),
		});
	};
	compile(undefined, undefined, SOURCE, snapshot);
	compile({ mode: "ahead", lookahead: 4 }, undefined, SOURCE, snapshot);
	expect(states).toHaveLength(2);
	expect(states[1]).toEqual(states[0]);
});

it.each([1, 4, 256])(
	"publishes held attempts in serial order at lookahead %i",
	(lookahead) => {
		const samples: Array<CorePrimarySessionMeasurement> = [];
		const ahead = compile({
			mode: "ahead",
			lookahead,
			onSession: (sample) => samples.push(sample),
		});
		expect(ahead).toEqual(compile());
		expect(samples.some(({ outcome }) => outcome === "committed")).toBe(true);
		expect(samples.map(({ dispatchedAfter }) => dispatchedAfter)).toEqual(
			samples.map((_, ordinal) => Math.max(-1, ordinal - lookahead)),
		);
	},
);

// Runs the helper on the owner's thread; structured clones stand in for the worker port.
function inThreadHelper(): CorePrimaryHelperExecutor {
	let helper: CorePrimaryHelper | undefined;
	const answers: Array<CorePrimaryHelperResult> = [];
	return {
		post(message) {
			const copy = structuredClone(message);
			if (copy.kind === "setup")
				helper = new CorePrimaryHelper(copy, () => 0, lowerPrivateRestIteration);
			else answers.push(structuredClone(helper!.run(copy)));
		},
		receive: () => ({ result: answers.shift()!, waitNs: 0 }),
	};
}

it("keeps the emitted image when a helper replica's edits are committed", () => {
	const samples: Array<CorePrimarySessionMeasurement> = [];
	const ahead = compile({
		mode: "ahead",
		lookahead: 4,
		helper: inThreadHelper(),
		onSession: (sample) => samples.push(sample),
	});
	expect(ahead).toEqual(compile());
	expect(
		samples.some(
			({ helper, outcome }) => helper?.edited === true && outcome === "committed",
		),
	).toBe(true);
});

it.each([
	[
		"counter with a later writer",
		`function counter() {
			let value = 1;
			function read() { return value + 1; }
			function update() { value = "2"; }
			update();
			return read();
		}
		globalThis.inspect = counter;`,
	],
	[
		"settings with an escaping const",
		`function settings(escape) {
			const config = { enabled: true };
			function read() { return config.enabled; }
			escape(config);
			return read();
		}
		globalThis.inspect = settings;`,
	],
])("keeps the emitted image for %s", (_, source) => {
	expect(compile({ mode: "ahead", lookahead: 32 }, undefined, source)).toEqual(
		compile(undefined, undefined, source),
	);
});

it("rejects a held counter reader after a later writer changes the captured kind", () => {
	const program = new CoreProgram(coreOpcodeRegistry, { stringConstants: [[50], [65]] });
	const cell = { functionIndex: -1, index: 0 };
	const counter = new CoreFunctionBuilder(program);
	const start = counter.createBlock();
	const [one] = counter.appendInstruction(start, "createNumber", [], {
		attributes: { value: 1 },
	});
	counter.appendInstruction(start, "storeCaptured", [one!], { attributes: cell });
	counter.setTerminator(start, { kind: "return", value: one! });
	counter.finish(start);

	const update = new CoreFunctionBuilder(program);
	const updateEntry = update.createBlock();
	const [empty] = update.appendInstruction(updateEntry, "createUndefined", []);
	update.setTerminator(updateEntry, { kind: "return", value: empty! });
	const updater = update.finish(updateEntry).function;
	const read = new CoreFunctionBuilder(program);
	const readEntry = read.createBlock();
	const [loaded] = read.appendInstruction(readEntry, "loadCaptured", [], {
		attributes: cell,
	});
	read.setTerminator(readEntry, { kind: "return", value: loaded! });
	const reader = read.finish(readEntry).function;
	const input = program.function(reader);
	const load = coreInstructionId(input.kernel.valueDefinitionOwner(loaded!));
	const base = programAnalysisContext();
	const context = {
		...base,
		data: {
			...base.data,
			initializedCapturedReads: [{ function: reader, owner: -1, index: 0 }],
		},
	};
	const snapshot = input.functionRecord();
	const working = program.rebuildFunctionRecord(snapshot, input, true);
	const turn = program._withPrimaryFunction(
		input,
		working,
		snapshot,
		() => {
			const kinds = analyzeCoreCapturedCellKinds(program, context);
			expect(kinds.loadKind(working, load)).toBe(COMPILER_VALUE_KIND_NUMBER);
			const edit = CoreEditor.open(program, reader);
			edit.appendStringConstants([[66]]);
			edit.commit();
		},
		undefined,
		new CorePrimaryReads(),
	);

	const edit = CoreEditor.open(program, updater);
	const str = edit.appendInstruction(updateEntry, "createString", [], {
		attributes: { stringIndex: 0 },
	}).outputs[0]!;
	edit.appendInstruction(updateEntry, "storeCaptured", [str], { attributes: cell });
	edit.commit();

	const reasons: Array<string> = [];
	const publish = program._preparePrimaryFunctionCommit(
		turn,
		working.functionRecord(),
		undefined,
		(failures) => reasons.push(...failures),
	);
	expect(reasons).toEqual(["captured-kind"]);
	expect(publish).toBeUndefined();
	expect(program.stringConstants).toHaveLength(2);
	expect(
		analyzeCoreCapturedCellKinds(program, context).loadKind(input, load),
	).toBeUndefined();
});

function appendTurnFunction(program: CoreProgram) {
	const editor = CoreEditor.createFunction(program);
	const entry = editor.createBlock();
	const returned = editor.appendInstruction(entry, "createUndefined", []).outputs[0]!;
	editor.setTerminator(entry, { kind: "return", value: returned });
	editor.finishFunction(entry);
	return editor.commit().function;
}

function programForPrimaryTurn() {
	const program = new CoreProgram(coreOpcodeRegistry, {
		stringConstants: [[65], [65]],
		bigintConstants: [7n, 7n],
		literalTemplateData: [0],
		globalCount: 2,
	});
	const id = appendTurnFunction(program);
	program.finalizeConstructionGeneration();
	return { program, id };
}

function stageTurn(
	{ program, id }: ReturnType<typeof programForPrimaryTurn>,
	edit: (editor: CoreEditor) => void,
	reads?: CorePrimaryReads,
) {
	const committed = program.function(id);
	const input = committed.functionRecord();
	const working = program.rebuildFunctionRecord(input, committed, reads !== undefined);
	const turn = program._withPrimaryFunction(
		committed,
		working,
		input,
		() => edit(CoreEditor.open(program, id)),
		undefined,
		reads,
	);
	return { turn, result: working.functionRecord() };
}

function tableState({ program, id }: ReturnType<typeof programForPrimaryTurn>) {
	return {
		stringConstants: program.stringConstants,
		bigintConstants: program.bigintConstants,
		literalTemplateData: program.literalTemplateData,
		globalCount: program.globalCount,
		sourcePositions: program.sourcePositions,
		function: program.function(id).functionRecord(),
		descriptions: program.staticDescriptionCount,
		versions: program.versions,
		functionVersions: CORE_FUNCTION_VERSION_DOMAINS.map((domain) =>
			program.functionVersion(domain),
		),
		journal: Array.from({ length: program.programFlowRevision }, (_, revision) => [
			program.programFlowFunctionAt(revision),
			program.programFlowDomainMaskAt(revision),
		]),
	};
}

function expectSerialPublication(
	earlier: (editor: CoreEditor) => void,
	later: (editor: CoreEditor) => void,
): CoreProgram {
	const held = programForPrimaryTurn();
	const serial = programForPrimaryTurn();
	const earlierHeld = appendTurnFunction(held.program);
	const earlierSerial = appendTurnFunction(serial.program);
	const { turn } = stageTurn(held, later, new CorePrimaryReads());
	const result = held.program._recordVerifiedPrimaryFunctionResult(turn, () =>
		verifyCoreFunction(held.program, held.id),
	);
	const prefix = stageTurn(
		{ program: held.program, id: earlierHeld },
		earlier,
		new CorePrimaryReads(),
	);
	expect(held.program._preparePrimaryFunctionCommit(prefix.turn, prefix.result)?.()).toBe(
		true,
	);
	earlier(CoreEditor.open(serial.program, earlierSerial));
	later(CoreEditor.open(serial.program, serial.id));

	expect(held.program._preparePrimaryFunctionCommit(turn, result)?.()).toBe(true);
	expect(tableState(held)).toEqual(tableState(serial));
	return held.program;
}

it("publishes a primary turn's ordered edits exactly once", () => {
	function edit(editor: CoreEditor) {
		const { program } = editor;
		const before = [
			program.stringConstantSlot("A", "first"),
			program.stringConstantSlot("A", "last"),
			program.stringConstantSlot("B", "last"),
			program.bigintConstantSlot("8"),
		];
		editor.appendStringConstants([[65], [66], [65]]);
		editor.appendBigintConstants([7n, 8n, 7n]);
		const after = [
			program.stringConstantSlot("A", "first"),
			program.stringConstantSlot("A", "last"),
			program.stringConstantSlot("B", "last"),
			program.bigintConstantSlot("8"),
		];
		const words = [8, 2, 5, after[2]!, 6, after[3]!];
		const template = editor.appendLiteralTemplate(words, false);
		const cached = editor.appendLiteralTemplate(words, true);
		const reused = editor.appendLiteralTemplate(words, true);
		const positions = new Array<CoreSourcePosition>(2);
		positions[1] = { line: 7, column: 0 };
		const caller = editor.appendSourcePositions(positions) + 1;
		const callee = editor.appendSourcePositions([
			{
				line: 8,
				column: 1,
				inlinedFunctionIndex: editor.function.id,
				callerPosId: caller,
			},
		]);
		const description = program.staticDescriptions.intern({ kind: "null" });
		const object = program.staticDescriptions.intern({
			kind: "object",
			prototype: { kind: "null" },
			properties: [
				{
					key: "element",
					enumerable: true,
					configurable: true,
					descriptor: {
						kind: "data",
						writable: true,
						value: { kind: "constant", description },
					},
				},
			],
		});
		editor.commit();
		const next = CoreEditor.open(program, editor.function.id);
		const { entry } = editor.function;
		const result = next.appendInstruction(entry, "instantiateLiteralTemplate", [], {
			attributes: { ...cached, materialization: "private-read-only" },
			sourcePosition: callee,
		}).outputs[0]!;
		next.replaceTerminator(entry, { kind: "return", value: result });
		next.commit();
		return { before, after, template, cached, reused, object };
	}

	const isolated = programForPrimaryTurn();
	const serial = programForPrimaryTurn();
	const initial = tableState(isolated);
	const expected = edit(CoreEditor.open(serial.program, serial.id));
	expect(expected.before).toEqual([0, 1, undefined, undefined]);
	expect(expected.after).toEqual([0, 4, 3, 3]);
	expect(expected.cached).toEqual(expected.reused);
	expect(expected.cached.templateOffset).toBe(expected.template.templateOffset);

	const { turn, result } = stageTurn(isolated, (editor) => {
		expect(edit(editor)).toEqual(expected);
		expect(tableState(isolated)).toEqual(tableState(serial));
	});
	expect(tableState(isolated)).toEqual(initial);
	const publish = isolated.program._preparePrimaryFunctionCommit(turn, result)!;
	expect(tableState(isolated)).toEqual(initial);
	expect(publish()).toBe(true);
	expect(publish()).toBe(false);
	expect(tableState(isolated)).toEqual(tableState(serial));
	expect(Object.hasOwn(isolated.program.sourcePositions, 0)).toBe(true);
	expect(isolated.program.sourcePositionAt(0)).toBeUndefined();
	expect(isolated.program.staticDescriptions.description(expected.object)).toEqual(
		serial.program.staticDescriptions.description(expected.object),
	);
});

it("keeps earlier staged appends private when a template names an unallocated constant", () => {
	const fixture = programForPrimaryTurn();
	const initial = tableState(fixture);
	const { turn, result } = stageTurn(fixture, (editor) => {
		const index = editor.appendStringConstants([[66]]);
		editor.appendLiteralTemplate([5, index + 1], true);
		editor.commit();
	});
	expect(() => fixture.program._preparePrimaryFunctionCommit(turn, result)).toThrow(
		"Invalid Core primary string index",
	);
	expect(tableState(fixture)).toEqual(initial);
});

it("rejects a result whose operand ranges leave its record", () => {
	const fixture = programForPrimaryTurn();
	const initial = tableState(fixture);
	const { turn, result } = stageTurn(fixture, (editor) => {
		editor.appendBigintConstants([11n]);
		editor.commit();
	});
	const malformed = {
		...result,
		columns: {
			...result.columns,
			instructionOperandStart: result.columns.instructionOperandStart.map(() => -1),
		},
	};
	expect(() => fixture.program._preparePrimaryFunctionCommit(turn, malformed)).toThrow(
		"Invalid Core function record extent",
	);
	expect(tableState(fixture)).toEqual(initial);
});

it("rejects a structurally valid result that names an unallocated global slot", () => {
	const fixture = programForPrimaryTurn();
	const { program } = fixture;
	let instruction = -1;
	const { turn, result } = stageTurn(fixture, (editor) => {
		const load = editor.appendInstruction(editor.function.entry, "loadGlobal", [], {
			attributes: { index: 0 },
		});
		instruction = load.instruction;
		editor.replaceTerminator(editor.function.entry, {
			kind: "return",
			value: load.outputs[0]!,
		});
		editor.commit();
	});
	const instructionPayload = [...result.columns.instructionPayload];
	instructionPayload[instruction] = { index: program.globalCount };
	const corrupt = { ...result, columns: { ...result.columns, instructionPayload } };
	expect(() => program._preparePrimaryFunctionCommit(turn, corrupt)).toThrow(
		"global slot",
	);
	expect(program.function(fixture.id).functionRecord()).not.toEqual(result);
});

it("rejects a locally verified result after a committed constant changes meaning", () => {
	const fixture = programForPrimaryTurn();
	const { program, id } = fixture;
	const { turn } = stageTurn(
		fixture,
		(editor) => {
			const { entry } = editor.function;
			const value = editor.appendInstruction(entry, "createString", [], {
				attributes: { stringIndex: 0 },
			}).outputs[0]!;
			editor.replaceTerminator(entry, { kind: "return", value });
			editor.commit();
		},
		new CorePrimaryReads(),
	);
	const result = program._recordVerifiedPrimaryFunctionResult(turn, () =>
		verifyCoreFunction(program, id),
	);
	program._configureProgramData({ stringConstants: [[66]] });

	expect(program._preparePrimaryFunctionCommit(turn, result)).toBeUndefined();
	expect(program.function(id).functionRecord()).not.toEqual(result);
});

it("rejects a held evaluator read after another function assigns its lexical slot", () => {
	const fixture = programForPrimaryTurn();
	const { program, id } = fixture;
	const writer = appendTurnFunction(program);
	const base = programAnalysisContext();
	const context = {
		...base,
		facts: { ...base.facts, world: { ...base.facts.world, eval: "disabled" as const } },
		data: { ...base.data, moduleLexicalSlots: [{ slot: 0, evaluator: id }] },
	};
	const { turn, result } = stageTurn(
		fixture,
		(editor) => {
			expect(coreEvaluatorGlobalWrites(program, context, editor.function).has(0)).toBe(
				true,
			);
			editor.commit();
		},
		new CorePrimaryReads(),
	);

	const edit = CoreEditor.open(program, writer);
	const value = edit.appendInstruction(edit.function.entry, "createNumber", [], {
		attributes: { value: 1 },
	}).outputs[0]!;
	edit.appendInstruction(edit.function.entry, "storeGlobal", [value], {
		attributes: { index: 0 },
	});
	edit.commit();

	expect(program._preparePrimaryFunctionCommit(turn, result)).toBeUndefined();
	expect(coreEvaluatorGlobalWrites(program, context, program.function(id)).has(0)).toBe(
		false,
	);
});

it("rejects a held private name proof after another function adds a writer", () => {
	const fixture = programForPrimaryTurn();
	const { program, id } = fixture;
	const writer = appendTurnFunction(program);
	const reader = appendTurnFunction(program);
	const base = programAnalysisContext();
	const context = {
		...base,
		data: { ...base.data, modulePrivateNames: [{ slot: 0, evaluator: id }] },
	};
	const mint = (id: typeof fixture.id) => {
		const edit = CoreEditor.open(program, id);
		const value = edit.appendInstruction(edit.function.entry, "createPrivateName", [], {
			attributes: { stringIndex: 0 },
		}).outputs[0]!;
		edit.appendInstruction(edit.function.entry, "storeGlobal", [value], {
			attributes: { index: 0 },
		});
		edit.commit();
	};
	mint(id);
	const index = coreModulePrivateNames(program, context);
	const { turn, result } = stageTurn(
		{ program, id: reader },
		(editor) => {
			expect(index.validSlot(0)).toBe(true);
			editor.commit();
		},
		new CorePrimaryReads(),
	);
	mint(writer);

	expect(program._preparePrimaryFunctionCommit(turn, result)).toBeUndefined();
	expect(index.validSlot(0)).toBe(false);
});

it.each(["cross-function", "program-flow"] as const)(
	"rejects a held %s read after the referenced state changes",
	(kind) => {
		const fixture = programForPrimaryTurn();
		const { program } = fixture;
		const earlier = appendTurnFunction(program);
		const { turn, result } = stageTurn(
			fixture,
			(editor) => {
				if (kind === "cross-function") program.function(earlier);
				else expect(program.programFlowRevision).toBeGreaterThanOrEqual(0);
				editor.commit();
			},
			new CorePrimaryReads(),
		);
		const edit = CoreEditor.open(program, earlier);
		const value = edit.appendInstruction(edit.function.entry, "createNumber", [], {
			attributes: { value: 1 },
		}).outputs[0]!;
		edit.replaceTerminator(edit.function.entry, { kind: "return", value });
		edit.commit();

		const reasons: Array<string> = [];
		expect(
			program._preparePrimaryFunctionCommit(turn, result, undefined, (failures) =>
				reasons.push(...failures),
			),
		).toBeUndefined();
		expect(reasons).toEqual([kind]);
	},
);

it("cannot prepare the same projected result a second time", () => {
	const fixture = programForPrimaryTurn();
	const { program } = fixture;
	const { turn, result } = stageTurn(
		fixture,
		(editor) => {
			editor.appendStringConstants([[66]]);
			editor.commit();
		},
		new CorePrimaryReads(),
	);
	const publish = program._preparePrimaryFunctionCommit(turn, result);
	expect(publish).toBeDefined();
	expect(program._preparePrimaryFunctionCommit(turn, result)).toBeUndefined();
	expect(publish?.()).toBe(true);
	expect(program.stringConstants).toEqual([[65], [65], [66]]);
});

it.each(["same", "different"])(
	"publishes raw strings after an earlier %s append",
	(kind) => {
		function earlier(editor: CoreEditor) {
			editor.appendStringConstants([[kind === "same" ? 65 : 66]]);
			editor.commit();
		}
		function later(editor: CoreEditor) {
			const { program, function: fn } = editor;
			const first = program.stringConstantSlot("A", "first");
			editor.appendStringConstants([[65]]);
			const last = program.stringConstantSlot("A", "last")!;
			expect(first).toBe(0);
			const value = editor.appendInstruction(fn.entry, "createString", [], {
				attributes: { stringIndex: last },
			}).outputs[0]!;
			const done = editor.createBlock();
			editor.setTerminator(done, { kind: "return", value });
			const edge = { block: done, arguments: [] };
			editor.replaceTerminator(fn.entry, {
				kind: "switch",
				discriminant: value,
				cases: [{ value: { kind: "string", index: last }, edge }],
				default: edge,
			});
			editor.configureFunction({ metadata: { nameStringIndex: last } });
			editor.commit();
		}
		expectSerialPublication(earlier, later);
	},
);

it.each(["miss", "last hit"])(
	"reruns a string lookup whose %s changes before publication",
	(kind) => {
		const { program, id } = programForPrimaryTurn();
		const earlier = appendTurnFunction(program);
		const text = kind === "miss" ? "B" : "A";
		const { turn, result } = stageTurn(
			{ program, id },
			(editor) => {
				expect(program.stringConstantSlot(text, "last")).toBe(
					kind === "miss" ? undefined : 1,
				);
				// A later raw append cannot repair an earlier read of the same key.
				editor.appendStringConstants([[text.charCodeAt(0)]]);
				editor.commit();
			},
			new CorePrimaryReads(),
		);
		const edit = CoreEditor.open(program, earlier);
		edit.appendStringConstants([[text.charCodeAt(0)]]);
		edit.commit();

		const before = tableState({ program, id });
		const reasons: Array<string | undefined> = [];
		expect(
			program._preparePrimaryFunctionCommit(
				turn,
				result,
				undefined,
				undefined,
				(reason) => reasons.push(reason),
			),
		).toBeUndefined();
		expect(reasons).toEqual(["table-lookup"]);
		expect(tableState({ program, id })).toEqual(before);
	},
);

it("replays first and last BigInt lookups after a moved raw duplicate", () => {
	function earlier(editor: CoreEditor) {
		editor.appendBigintConstants([7n]);
		editor.commit();
	}
	function later(editor: CoreEditor) {
		const { program, function: fn } = editor;
		editor.appendBigintConstants([7n]);
		const first = program.bigintConstantSlot("7", "first");
		const last = program.bigintConstantSlot("7");
		expect(first).toBe(0);
		const value = editor.appendInstruction(fn.entry, "createBigint", [], {
			attributes: { bigintIndex: last },
		}).outputs[0]!;
		editor.replaceTerminator(fn.entry, { kind: "return", value });
		editor.commit();
	}
	expectSerialPublication(earlier, later);
});

it("patches literal template words and cached template references at publication", () => {
	function earlier(editor: CoreEditor) {
		editor.appendStringConstants([[66]]);
		editor.appendBigintConstants([8n]);
		editor.appendLiteralTemplate([5, 0], true);
		editor.commit();
	}
	function later(editor: CoreEditor) {
		const { entry } = editor.function;
		const key = editor.appendStringConstants([[67]]);
		const bigint = editor.appendBigintConstants([9n]);
		const template = editor.appendLiteralTemplate(
			[9, 1, 10, key, 8, 3, 5, key, 6, bigint, 3, 2],
			true,
		);
		editor.appendInstruction(entry, "instantiateLiteralTemplate", [], {
			attributes: { ...template, materialization: "private-read-only" },
		});
		const value = editor.appendInstruction(entry, "loadGlobal", [], {
			attributes: { index: template.cacheSlot },
		}).outputs[0]!;
		editor.replaceTerminator(entry, { kind: "return", value });
		editor.commit();
	}
	expectSerialPublication(earlier, later);
});

it("reuses a template and cache slot installed by an earlier turn", () => {
	const fixture = programForPrimaryTurn();
	const { program, id } = fixture;
	const earlier = appendTurnFunction(program);
	const { turn, result } = stageTurn(
		fixture,
		(editor) => {
			const template = editor.appendLiteralTemplate([2], true);
			const { entry } = editor.function;
			const value = editor.appendInstruction(entry, "instantiateLiteralTemplate", [], {
				attributes: { ...template, materialization: "private-read-only" },
			}).outputs[0]!;
			editor.replaceTerminator(entry, { kind: "return", value });
			editor.commit();
		},
		new CorePrimaryReads(),
	);
	const edit = CoreEditor.open(program, earlier);
	edit.appendLiteralTemplate([1], true);
	const template = edit.appendLiteralTemplate([2], true);
	edit.commit();

	expect(program._preparePrimaryFunctionCommit(turn, result)?.()).toBe(true);
	const fn = program.function(id);
	const instruction = [...fn.instructionIds()].find(
		(candidate) =>
			fn.instructionCode(candidate) >= 0 &&
			fn.instructionOpcodeName(candidate) === "instantiateLiteralTemplate",
	)!;
	expect(fn.instructionAttributes(instruction)).toMatchObject(template);
	expect(program.literalTemplateData).toEqual([0, 1, 2]);
	expect(program.globalCount).toBe(4);
});

it("relocates source positions across a hole and a forward caller link", () => {
	function earlier(editor: CoreEditor) {
		editor.appendSourcePositions([{ line: 12, column: 0 }]);
		editor.commit();
	}
	function later(editor: CoreEditor) {
		const { entry } = editor.function;
		const base = editor.program.sourcePositionCount;
		const rows = new Array<CoreSourcePosition>(3);
		rows[0] = { line: 8, column: 0, callerPosId: base + 2 };
		rows[2] = { line: 7, column: 1 };
		const position = editor.appendSourcePositions(rows);
		const value = editor.appendInstruction(entry, "createNumber", [], {
			attributes: { value: 32 },
			sourcePosition: position,
		}).outputs[0]!;
		editor.replaceTerminator(entry, {
			kind: "return",
			value,
			sourcePosition: position + 2,
		});
		editor.commit();
	}
	const program = expectSerialPublication(earlier, later);
	expect(program.sourcePositionAt(2)).toBeUndefined();
});

it("re-interns a description with a relocated child", () => {
	const fixture = programForPrimaryTurn();
	const { program } = fixture;
	const later = {
		kind: "function",
		codeIdentity: "fictional-code",
		captures: [],
	} as const;
	const { turn, result } = stageTurn(
		fixture,
		(editor) => {
			const description = program.staticDescriptions.intern({ kind: "null" });
			program.staticDescriptions.intern({
				...later,
				captures: [{ kind: "constant", description }],
			});
			editor.commit();
		},
		new CorePrimaryReads(),
	);
	program.staticDescriptions.intern({ kind: "undefined" });
	const description = program.staticDescriptions.intern({ kind: "null" });

	expect(program._preparePrimaryFunctionCommit(turn, result)?.()).toBe(true);
	expect(program.staticDescriptionCount).toBe(3);
	program.staticDescriptions.intern({
		...later,
		captures: [{ kind: "constant", description }],
	});
	expect(program.staticDescriptionCount).toBe(3);
});

it("relocates the key and digest of a returned-record proof", () => {
	function earlier(editor: CoreEditor) {
		editor.appendStringConstants([[66]]);
		editor.commit();
	}
	function later(editor: CoreEditor) {
		const key = editor.appendStringConstants([[67]]);
		editor.addFact({
			kind: CORE_RECORD_OWN_DATA_EFFECT_FACT,
			value: key,
			claims: [],
			validity: { kind: "summary", digest: `${CORE_RECORD_OWN_DATA_EFFECT_FACT}:${key}` },
			obligations: [],
			origin: "program-record-flow",
		});
		editor.commit();
	}
	expectSerialPublication(earlier, later);
});

it("reruns a held turn when an absolute numerical observation moves", () => {
	const fixture = programForPrimaryTurn();
	const { program, id } = fixture;
	const earlier = appendTurnFunction(program);
	function choose(editor: CoreEditor) {
		const start = editor.appendStringConstants([[67]]);
		const index = program.observePrimaryTableIndex("string", start);
		const { entry } = editor.function;
		const value = editor.appendInstruction(entry, "createNumber", [], {
			attributes: { value: index % 2 },
		}).outputs[0]!;
		editor.replaceTerminator(entry, { kind: "return", value });
		editor.commit();
		return editor.function.instructionAttributes(
			coreInstructionId(editor.function.kernel.valueDefinitionOwner(value)),
		).value;
	}
	const { turn, result } = stageTurn(fixture, choose, new CorePrimaryReads());
	const edit = CoreEditor.open(program, earlier);
	edit.appendStringConstants([[66]]);
	edit.commit();
	const reasons: Array<string | undefined> = [];
	expect(
		program._preparePrimaryFunctionCommit(turn, result, undefined, undefined, (reason) =>
			reasons.push(reason),
		),
	).toBeUndefined();
	expect(reasons).toEqual(["numeric-id"]);
	expect(choose(CoreEditor.open(program, id))).toBe(1);
});

it("rejects a prepared result when an owner change moves the serial append slot", () => {
	const fixture = programForPrimaryTurn();
	const { program, id } = fixture;
	const { turn, result } = stageTurn(fixture, (editor) => {
		editor.appendStringConstants([[66]]);
		editor.commit();
	});
	const publish = program._preparePrimaryFunctionCommit(turn, result)!;
	const owner = CoreEditor.open(program, id);
	owner.appendStringConstants([[67]]);
	owner.commit();
	const after = tableState(fixture);
	expect(publish()).toBe(false);
	expect(tableState(fixture)).toEqual(after);
	expect(program.stringConstantSlot("B", "last")).toBeUndefined();
});

it("runs the serial turn when a full trace observes primary execution", () => {
	const entry = fileURLToPath(
		new URL("../bench/core-primary-workloads/closure-heavy.mjs", import.meta.url),
	);
	const buildConfig = resolveBuildConfig({});
	let clock = 0;
	const trace = new CorePrimaryTrace({
		host: "node",
		clock: "test",
		now: () => clock++,
		probe: true,
	});
	const report: Array<CorePrimarySessionMeasurement> = [];
	const inline = compileEntrypoint(entry, {
		buildConfig,
		corePrimaryExecution: { mode: "inline", onSession: (sample) => report.push(sample) },
		corePrimaryTrace: trace,
	});
	const serial = compileEntrypoint(entry, { buildConfig });
	expect(report).not.toHaveLength(0);
	expect(
		report.every(({ fallbackReasons }) => fallbackReasons.includes("instrumentation")),
	).toBe(true);
	expect(serializeRuntimeImage(inline.runtime, { debugInfo: false })).toEqual(
		serializeRuntimeImage(serial.runtime, { debugInfo: false }),
	);
});

it("commits finished attempts from their decoded bytes without changing the image", () => {
	const samples: Array<CorePrimarySessionMeasurement> = [];
	const ahead = compile(
		{
			mode: "ahead",
			lookahead: 4,
			roundTripAttempts: corePrimaryAttemptCodec,
			onSession: (sample) => samples.push(sample),
		},
		undefined,
		RERUN_SOURCE,
	);
	expect(ahead).toEqual(compile(undefined, undefined, RERUN_SOURCE));
	expect(samples.some(({ attemptRecord }) => attemptRecord?.outcome === "restored")).toBe(
		true,
	);
	for (const { outcome, attemptRecord } of samples)
		if (attemptRecord?.outcome === "restored") expect(outcome).toBe("committed");
});

/** Encodes a staged turn's data form and restores the decoded turn on the same program. */
function roundTripTurn(
	{ program, id }: ReturnType<typeof programForPrimaryTurn>,
	turn: ReturnType<CoreProgram["_withPrimaryFunction"]>,
) {
	const result = program._recordVerifiedPrimaryFunctionResult(turn, () =>
		verifyCoreFunction(program, id),
	);
	const capture = captureCorePrimaryAttempt(turn, result, programAnalysisContext());
	if (capture.kind !== "data") throw new Error(`no data form: ${capture.reason}`);
	const data = decodeCorePrimaryAttempt(encodeCorePrimaryAttempt(capture.data));
	return {
		data,
		restore: () => restoreCorePrimaryAttempt(program, programAnalysisContext(), data),
	};
}

it("publishes a decoded turn's appends and journal as the serial turn would", () => {
	const held = programForPrimaryTurn();
	const serial = programForPrimaryTurn();
	const earlierHeld = appendTurnFunction(held.program);
	const earlierSerial = appendTurnFunction(serial.program);
	function later(editor: CoreEditor) {
		const index = editor.appendStringConstants([[66], [67]]);
		editor.appendBigintConstants([9n]);
		const { entry } = editor.function;
		const value = editor.appendInstruction(entry, "createString", [], {
			attributes: { stringIndex: index + 1 },
		}).outputs[0]!;
		editor.replaceTerminator(entry, { kind: "return", value });
		editor.commit();
	}
	function earlier(editor: CoreEditor) {
		editor.appendStringConstants([[68]]);
		editor.commit();
	}
	const { turn } = stageTurn(held, later, new CorePrimaryReads({ journal: true }));
	const { restore } = roundTripTurn(held, turn);
	earlier(CoreEditor.open(held.program, earlierHeld));
	earlier(CoreEditor.open(serial.program, earlierSerial));
	later(CoreEditor.open(serial.program, serial.id));

	const restored = restore()!;
	const result = restored.working.functionRecord();
	expect(
		held.program._preparePrimaryFunctionCommit(restored, result, () =>
			verifyCoreFunction(held.program, held.id),
		)?.(),
	).toBe(true);
	expect(tableState(held)).toEqual(tableState(serial));
});

it("reruns a decoded attempt after a function it read changes", () => {
	const fixture = programForPrimaryTurn();
	const { program } = fixture;
	const callee = appendTurnFunction(program);
	const { turn } = stageTurn(
		fixture,
		(editor) => {
			program.function(callee);
			editor.appendStringConstants([[66]]);
			editor.commit();
		},
		new CorePrimaryReads({ journal: true }),
	);
	const { data, restore } = roundTripTurn(fixture, turn);
	expect(data.reads.map(({ data: { type } }) => type)).toContain("function-versions");
	const edit = CoreEditor.open(program, callee);
	const { entry } = edit.function;
	const value = edit.appendInstruction(entry, "createNumber", [], {
		attributes: { value: 1 },
	}).outputs[0]!;
	edit.replaceTerminator(entry, { kind: "return", value });
	edit.commit();
	const initial = tableState(fixture);

	const restored = restore()!;
	const reasons: Array<string> = [];
	expect(
		program._preparePrimaryFunctionCommit(
			restored,
			restored.working.functionRecord(),
			() => verifyCoreFunction(program, fixture.id),
			(failures) => reasons.push(...failures),
		),
	).toBeUndefined();
	expect(reasons).toEqual(["cross-function"]);
	expect(tableState(fixture)).toEqual(initial);
});

it("reruns a decoded attempt after a later writer changes the captured kind it read", () => {
	const program = new CoreProgram(coreOpcodeRegistry, { stringConstants: [[50]] });
	const cell = { functionIndex: -1, index: 0 };
	const counter = new CoreFunctionBuilder(program);
	const start = counter.createBlock();
	const [one] = counter.appendInstruction(start, "createNumber", [], {
		attributes: { value: 1 },
	});
	counter.appendInstruction(start, "storeCaptured", [one!], { attributes: cell });
	counter.setTerminator(start, { kind: "return", value: one! });
	counter.finish(start);
	const update = new CoreFunctionBuilder(program);
	const updateEntry = update.createBlock();
	const [empty] = update.appendInstruction(updateEntry, "createUndefined", []);
	update.setTerminator(updateEntry, { kind: "return", value: empty! });
	const updater = update.finish(updateEntry).function;
	const read = new CoreFunctionBuilder(program);
	const readEntry = read.createBlock();
	const [loaded] = read.appendInstruction(readEntry, "loadCaptured", [], {
		attributes: cell,
	});
	read.setTerminator(readEntry, { kind: "return", value: loaded! });
	const reader = read.finish(readEntry).function;
	program.finalizeConstructionGeneration();
	const base = programAnalysisContext();
	const context = {
		...base,
		data: {
			...base.data,
			initializedCapturedReads: [{ function: reader, owner: -1, index: 0 }],
		},
	};
	const load = coreInstructionId(
		program.function(reader).kernel.valueDefinitionOwner(loaded!),
	);
	const { turn } = stageTurn(
		{ program, id: reader },
		(editor) => {
			expect(
				analyzeCoreCapturedCellKinds(program, context).loadKind(editor.function, load),
			).toBe(COMPILER_VALUE_KIND_NUMBER);
			editor.appendStringConstants([[66]]);
			editor.commit();
		},
		new CorePrimaryReads({ journal: true }),
	);
	const result = program._recordVerifiedPrimaryFunctionResult(turn, () =>
		verifyCoreFunction(program, reader),
	);
	const capture = captureCorePrimaryAttempt(turn, result, context);
	if (capture.kind !== "data") throw new Error(`no data form: ${capture.reason}`);
	const data = decodeCorePrimaryAttempt(encodeCorePrimaryAttempt(capture.data));
	expect(data.reads.map(({ kind }) => kind)).toContain("captured-kind");

	const edit = CoreEditor.open(program, updater);
	const str = edit.appendInstruction(updateEntry, "createString", [], {
		attributes: { stringIndex: 0 },
	}).outputs[0]!;
	edit.appendInstruction(updateEntry, "storeCaptured", [str], { attributes: cell });
	edit.commit();

	const restored = restoreCorePrimaryAttempt(program, context, data)!;
	const reasons: Array<string> = [];
	expect(
		program._preparePrimaryFunctionCommit(
			restored,
			restored.working.functionRecord(),
			() => verifyCoreFunction(program, reader),
			(failures) => reasons.push(...failures),
		),
	).toBeUndefined();
	expect(reasons).toEqual(["captured-kind"]);
	expect(program.stringConstants).toHaveLength(1);
});

it("reruns a decoded attempt after another function assigns the lexical slot it read", () => {
	const fixture = programForPrimaryTurn();
	const { program, id } = fixture;
	const writer = appendTurnFunction(program);
	const base = programAnalysisContext();
	const context = {
		...base,
		facts: { ...base.facts, world: { ...base.facts.world, eval: "disabled" as const } },
		data: { ...base.data, moduleLexicalSlots: [{ slot: 0, evaluator: id }] },
	};
	const { turn } = stageTurn(
		fixture,
		(editor) => {
			expect(coreEvaluatorGlobalWrites(program, context, editor.function).has(0)).toBe(
				true,
			);
			editor.commit();
		},
		new CorePrimaryReads({ journal: true }),
	);
	const result = program._recordVerifiedPrimaryFunctionResult(turn, () =>
		verifyCoreFunction(program, id),
	);
	const capture = captureCorePrimaryAttempt(turn, result, context);
	if (capture.kind !== "data") throw new Error(`no data form: ${capture.reason}`);
	const data = decodeCorePrimaryAttempt(encodeCorePrimaryAttempt(capture.data));

	const edit = CoreEditor.open(program, writer);
	const value = edit.appendInstruction(edit.function.entry, "createNumber", [], {
		attributes: { value: 1 },
	}).outputs[0]!;
	edit.appendInstruction(edit.function.entry, "storeGlobal", [value], {
		attributes: { index: 0 },
	});
	edit.commit();

	const restored = restoreCorePrimaryAttempt(program, context, data)!;
	const reasons: Array<string> = [];
	expect(
		program._preparePrimaryFunctionCommit(
			restored,
			restored.working.functionRecord(),
			() => verifyCoreFunction(program, id),
			(failures) => reasons.push(...failures),
		),
	).toBeUndefined();
	expect(reasons).toEqual(["global-slot-writer"]);
});

it("leaves an attempt without a data form when a read records no answer", () => {
	const fixture = programForPrimaryTurn();
	const { program, id } = fixture;
	const { turn } = stageTurn(
		fixture,
		(editor) => {
			program.primaryReads!.record("program-flow", "unanswered", () => true);
			editor.commit();
		},
		new CorePrimaryReads({ journal: true }),
	);
	const result = program._recordVerifiedPrimaryFunctionResult(turn, () =>
		verifyCoreFunction(program, id),
	);
	expect(captureCorePrimaryAttempt(turn, result, programAnalysisContext())).toMatchObject(
		{ kind: "uncacheable", reason: "program-flow" },
	);
});
