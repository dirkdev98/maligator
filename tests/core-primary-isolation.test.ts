import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { coreOpcodeRegistry } from "../src/compiler/core/core-ir-opcodes.ts";
import type { CoreInstrumentationMode } from "../src/compiler/core/core-optimization-report.ts";
import type {
	CorePrimaryExecutionOptions,
	CorePrimarySessionMeasurement,
} from "../src/compiler/core/core-primary-execution.ts";
import { CorePrimaryTrace } from "../src/compiler/core/core-primary-trace.ts";
import {
	CORE_FUNCTION_VERSION_DOMAINS,
	CoreProgram,
} from "../src/compiler/core/core-store.ts";
import type { CoreSourcePosition } from "../src/compiler/core/core-store.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compileEntrypoint } from "../src/compiler/pipeline/compile-program.ts";
import { serializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";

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
): Uint8Array {
	const { runtime } = compileSemanticProgramToProgramImage(
		analyzeSourceAndRunSemanticAnalysis(SOURCE, "/entry.js"),
		{ corePrimaryExecution: execution, coreInstrumentation: instrumentation },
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
	expect(samples.every((sample) => sample.outcome === "committed")).toBe(true);
	expect(samples.length).toBeGreaterThan(0);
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
	expect(
		samples.some(
			({ outcome, ownerOperations }) =>
				outcome === "committed" && Object.keys(ownerOperations).length > 0,
		),
	).toBe(true);
	expect(inline).toEqual(compile());
});

function programForPrimaryTurn() {
	const program = new CoreProgram(coreOpcodeRegistry, {
		stringConstants: [[65], [65]],
		bigintConstants: [7n, 7n],
		literalTemplateData: [0],
		globalCount: 2,
	});
	const editor = CoreEditor.createFunction(program);
	const entry = editor.createBlock();
	const returned = editor.appendInstruction(entry, "createUndefined", []).outputs[0]!;
	editor.setTerminator(entry, { kind: "return", value: returned });
	editor.finishFunction(entry);
	const id = editor.commit().function;
	program.finalizeConstructionGeneration();
	return { program, id };
}

function stageTurn(
	{ program, id }: ReturnType<typeof programForPrimaryTurn>,
	edit: (editor: CoreEditor) => void,
) {
	const committed = program.function(id);
	const input = committed.functionRecord();
	const working = program.rebuildFunctionRecord(input, committed);
	const turn = program._withPrimaryFunction(committed, working, input, () =>
		edit(CoreEditor.open(program, id)),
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

it("keeps staged appends private when a function result has a malformed operand range", () => {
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

it("keeps stale-answer probe analyses current after committing a rebuilt store", () => {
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
	const inline = compileEntrypoint(entry, {
		buildConfig,
		corePrimaryExecution: { mode: "inline" },
		corePrimaryTrace: trace,
	});
	const serial = compileEntrypoint(entry, { buildConfig });
	expect(serializeRuntimeImage(inline.runtime, { debugInfo: false })).toEqual(
		serializeRuntimeImage(serial.runtime, { debugInfo: false }),
	);
});
