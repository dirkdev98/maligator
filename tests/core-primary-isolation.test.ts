import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { CoreFunctionBuilder } from "../src/compiler/core/core-builder.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { coreOpcodeRegistry } from "../src/compiler/core/core-ir-opcodes.ts";
import { analyzeCoreCapturedCellKinds } from "../src/compiler/core/core-ir-value-kinds.ts";
import { coreInstructionId, formatCoreProgram } from "../src/compiler/core/core-ir.ts";
import { coreEvaluatorGlobalWrites } from "../src/compiler/core/core-module-globals.ts";
import type { CoreInstrumentationMode } from "../src/compiler/core/core-optimization-report.ts";
import type {
	CorePrimaryExecutionOptions,
	CorePrimarySessionMeasurement,
} from "../src/compiler/core/core-primary-execution.ts";
import { CorePrimaryReads } from "../src/compiler/core/core-primary-reads.ts";
import { CorePrimaryTrace } from "../src/compiler/core/core-primary-trace.ts";
import { coreModulePrivateNames } from "../src/compiler/core/core-private-names.ts";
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
	expect(samples.some(({ outcome }) => outcome === "retried")).toBe(true);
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

it("rejects malformed operand ranges even when the record matches its digest", () => {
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
	const encoded = JSON.stringify(malformed);
	const digest = createHash("sha256").update(encoded).digest("hex");
	const received = JSON.parse(encoded) as typeof malformed;
	expect(createHash("sha256").update(JSON.stringify(received)).digest("hex")).toBe(
		digest,
	);
	expect(() => fixture.program._preparePrimaryFunctionCommit(turn, received)).toThrow(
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

it("rejects a held raw duplicate when an earlier turn takes its literal slot", () => {
	const fixture = programForPrimaryTurn();
	const { program } = fixture;
	const earlierId = appendTurnFunction(program);
	const { turn, result } = stageTurn(
		fixture,
		(editor) => {
			editor.appendStringConstants([[65]]);
			editor.commit();
		},
		new CorePrimaryReads(),
	);

	const edit = CoreEditor.open(program, earlierId);
	edit.appendStringConstants([[65]]);
	edit.commit();
	expect(program._preparePrimaryFunctionCommit(turn, result)).toBeUndefined();
	expect(program.stringConstants).toEqual([[65], [65], [65]]);
	const retry = CoreEditor.open(program, fixture.id);
	retry.appendStringConstants([[65]]);
	retry.commit();
	expect(program.stringConstantSlot("A", "first")).toBe(0);
	expect(program.stringConstantSlot("A", "last")).toBe(3);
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
