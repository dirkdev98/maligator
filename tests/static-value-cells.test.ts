import { describe, expect, it } from "vitest";
import { CoreFunctionBuilder } from "../src/compiler/core/core-builder.ts";
import { CoreEditor } from "../src/compiler/core/core-editor.ts";
import { buildCoreControlFlow } from "../src/compiler/core/core-ir-control-flow.ts";
import { analyzeCoreMemoryVersions } from "../src/compiler/core/core-ir-memory.ts";
import { coreOpcodeRegistry } from "../src/compiler/core/core-ir-opcodes.ts";
import { CORE_NO_EFFECTS, coreInstructionId } from "../src/compiler/core/core-ir.ts";
import type {
	CoreFunctionId,
	CoreInstructionId,
	CoreValueId,
} from "../src/compiler/core/core-ir.ts";
import { CorePrimaryReads } from "../src/compiler/core/core-primary-reads.ts";
import { CorePrimaryTrace } from "../src/compiler/core/core-primary-trace.ts";
import { CoreStaticCellIndex } from "../src/compiler/core/core-static-value-cells.ts";
import { CoreStaticValueAnalysis } from "../src/compiler/core/core-static-values.ts";
import { CoreProgram } from "../src/compiler/core/core-store.ts";
import { conservativeCompilerProgramFacts } from "../src/compiler/shared/compiler-facts.ts";
import { COMPILER_VALUE_KIND_NUMBER } from "../src/compiler/shared/compiler-value-kinds.ts";
import { programAnalysisContext } from "./helpers/core-program-analysis.ts";

type Scenario =
	| "private"
	| "escape"
	| "primitive"
	| "alias"
	| "alias-write"
	| "self"
	| "early-getter";
function fixture(scenario: Scenario, closed = true, globalCount = 1) {
	const program = new CoreProgram(coreOpcodeRegistry, {
		globalCount,
		stringConstants: [[120], [121], [115, 101, 108, 102]],
	});
	const context = {
		facts: conservativeCompilerProgramFacts(),
		data: {
			entrypointPath: "cells.js",
			moduleEvaluationOrder: [],
			sourceFiles: [],
			cjsModuleFunctionIndices: [],
			sourceBuiltinProviders: [],
			hostInstallCandidates: [],
			singleAssignmentGlobalSlots: closed ? [0] : [],
			sourceImmutableCapturedSlots: [],
			retainedHostInstallers: [],
		},
	};
	const writer = new CoreFunctionBuilder(program),
		entry = writer.createBlock();
	const [seven] = writer.appendInstruction(entry, "createNumber", [], {
		attributes: { value: 7 },
	});
	const [nine] = writer.appendInstruction(entry, "createNumber", [], {
		attributes: { value: 9 },
	});
	writer.appendInstruction(entry, "storeLocal", [nine!], { attributes: { index: 0 } });
	const [unused] = writer.appendInstruction(entry, "loadLocal", [], {
		attributes: { index: 0 },
	});
	const [object] = writer.appendInstruction(
		entry,
		"createObjectShaped",
		[seven!, unused!],
		{ attributes: { keyStringIndices: [0, 1] } },
	);
	let value = scenario === "primitive" ? seven! : object!;
	if (scenario === "alias-write" || scenario === "alias")
		value = writer.appendInstruction(entry, "move", [object!])[0]!;
	if (scenario === "self") {
		const [self] = writer.appendInstruction(entry, "createString", [], {
			attributes: { stringIndex: 2 },
		});
		writer.appendInstruction(entry, "defineProperty", [object!, self!, object!]);
	}
	let escaped;
	if (scenario === "early-getter") {
		const [key] = writer.appendInstruction(entry, "createString", [], {
			attributes: { stringIndex: 1 },
		});
		const [getter] = writer.appendInstruction(entry, "createFunction", [], {
			attributes: { functionIndex: 0 },
		});
		writer.appendInstruction(entry, "defineAccessor", [object!, key!, getter!], {
			attributes: { kind: "get" },
		});
		[escaped] = writer.appendInstruction(entry, "loadPropertyStatic", [object!], {
			attributes: { stringIndex: 1 },
		});
		writer.appendInstruction(entry, "defineProperty", [object!, key!, seven!]);
		writer.appendInstruction(entry, "storePropertyStatic", [object!, seven!], {
			attributes: { stringIndex: 0 },
		});
	}
	writer.appendInstruction(entry, "storeGlobal", [value], { attributes: { index: 0 } });
	if (scenario === "alias-write" || escaped !== undefined)
		writer.appendInstruction(entry, "storePropertyStatic", [escaped ?? object!, nine!], {
			attributes: { stringIndex: 0 },
		});
	writer.setTerminator(entry, { kind: "return", value: seven! });
	const writerFn = program.function(writer.finish(entry).function);
	const reader = new CoreFunctionBuilder(program),
		readEntry = reader.createBlock();
	const [loaded] = reader.appendInstruction(readEntry, "loadGlobal", [], {
		attributes: { index: 0 },
	});
	reader.appendInstruction(readEntry, "throwIfTdz", [loaded!]);
	if (scenario === "self") {
		const [self] = reader.appendInstruction(readEntry, "loadPropertyStatic", [loaded!], {
			attributes: { stringIndex: 2 },
		});
		const [replacement] = reader.appendInstruction(readEntry, "createNumber", [], {
			attributes: { value: 9 },
		});
		reader.appendInstruction(readEntry, "storePropertyStatic", [self!, replacement!], {
			attributes: { stringIndex: 0 },
		});
	}
	const [read] = reader.appendInstruction(readEntry, "loadPropertyStatic", [loaded!], {
		attributes: { stringIndex: 0 },
	});
	reader.setTerminator(readEntry, {
		kind: "return",
		value: scenario === "escape" || scenario === "primitive" ? loaded! : read!,
	});
	const readerFn = program.function(reader.finish(readEntry).function);
	const index = new CoreStaticCellIndex(program, context);
	const writerFacts = new CoreStaticValueAnalysis(
		program,
		writerFn,
		() => buildCoreControlFlow(program, writerFn.id),
		undefined,
		context,
		() => analyzeCoreMemoryVersions(program, writerFn.id),
	);
	const readerFacts: CoreStaticValueAnalysis = new CoreStaticValueAnalysis(
		program,
		readerFn,
		() => buildCoreControlFlow(program, readerFn.id),
		undefined,
		context,
		undefined,
		{
			contains: (fn, load) => index.contains(fn, load),
			revision: () => index.revision,
			query: (fn, load, value, consumer, requestedKey) =>
				index.query(
					fn,
					load,
					value,
					consumer,
					(functionId) => (functionId === writerFn.id ? writerFacts : readerFacts),
					() => buildCoreControlFlow(program, fn.id),
					requestedKey,
				),
		},
	);
	return {
		program,
		context,
		index,
		writerFn,
		readerFn,
		entry,
		readEntry,
		readerFacts,
		loaded: loaded!,
		consumer: coreInstructionId(readerFn.kernel.valueDefinitionOwner(read!)),
	};
}

interface CellRead {
	readonly functionId: CoreFunctionId;
	readonly loaded: CoreValueId;
	readonly consumer: CoreInstructionId;
}

function readCell(
	program: CoreProgram,
	index: CoreStaticCellIndex,
	read: CellRead,
	property?: string,
) {
	const fn = program.function(read.functionId);
	return index.query(
		fn,
		coreInstructionId(fn.kernel.valueDefinitionOwner(read.loaded)),
		read.loaded,
		read.consumer,
		(id) =>
			new CoreStaticValueAnalysis(program, program.function(id), () =>
				buildCoreControlFlow(program, id),
			),
		() => buildCoreControlFlow(program, fn.id),
		property,
	);
}

// A held attempt runs while earlier turns are still pending, as run-ahead dispatches it.
function projectCell(
	program: CoreProgram,
	read: CellRead,
	query: () => ReturnType<typeof readCell>,
	held = false,
) {
	const committed = program.function(read.functionId);
	const input = committed.functionRecord();
	const working = program.rebuildFunctionRecord(input, committed, true);
	let answer: ReturnType<typeof readCell>;
	const turn = program._withPrimaryFunction(
		committed,
		working,
		input,
		() => {
			answer = query();
		},
		undefined,
		new CorePrimaryReads({ pending: held }),
	);
	let rejected: ReadonlyArray<string> = [];
	return {
		answer,
		prepare: () =>
			program._preparePrimaryFunctionCommit(
				turn,
				working.functionRecord(),
				undefined,
				(failures) => {
					rejected = failures;
				},
			),
		get rejected() {
			return rejected;
		},
	};
}

function addObjectCell(program: CoreProgram, slot: number, escaping: boolean) {
	const writer = new CoreFunctionBuilder(program);
	const start = writer.createBlock();
	const [number] = writer.appendInstruction(start, "createNumber", [], {
		attributes: { value: 7 },
	});
	const [settings] = writer.appendInstruction(start, "createObjectShaped", [number!], {
		attributes: { keyStringIndices: [0] },
	});
	writer.appendInstruction(start, "storeGlobal", [settings!], {
		attributes: { index: slot },
	});
	writer.setTerminator(start, { kind: "return", value: number! });
	const writerId = writer.finish(start).function;
	const settingsAt = coreInstructionId(
		program.function(writerId).kernel.valueDefinitionOwner(settings!),
	);

	const reader = new CoreFunctionBuilder(program);
	const entry = reader.createBlock();
	const [loaded] = reader.appendInstruction(entry, "loadGlobal", [], {
		attributes: { index: slot },
	});
	reader.appendInstruction(entry, "throwIfTdz", [loaded!]);
	const [value] = reader.appendInstruction(entry, "loadPropertyStatic", [loaded!], {
		attributes: { stringIndex: 0 },
	});
	reader.setTerminator(entry, { kind: "return", value: escaping ? loaded! : value! });
	const functionId = reader.finish(entry).function;
	return {
		functionId,
		loaded: loaded!,
		// The writer's committed turn: an unrelated edit, or a new value for field `x`.
		editWriter(x?: number) {
			const edit = CoreEditor.open(program, writerId);
			const [created] = edit.appendInstruction(start, "createNumber", [], {
				attributes: { value: x ?? 2 },
			}).outputs;
			if (x !== undefined) edit.replaceOperands(settingsAt, [created!]);
			edit.commit();
		},
		consumer: coreInstructionId(
			program.function(functionId).kernel.valueDefinitionOwner(value!),
		),
	};
}

// Another reader of `slot`'s field `x`, and the edits a committed turn can make to it.
function addFieldReader(program: CoreProgram, slot: number) {
	const reader = new CoreFunctionBuilder(program);
	const entry = reader.createBlock();
	const [loaded] = reader.appendInstruction(entry, "loadGlobal", [], {
		attributes: { index: slot },
	});
	reader.appendInstruction(entry, "throwIfTdz", [loaded!]);
	const [value] = reader.appendInstruction(entry, "loadPropertyStatic", [loaded!], {
		attributes: { stringIndex: 0 },
	});
	reader.setTerminator(entry, { kind: "return", value: value! });
	const functionId = reader.finish(entry).function;
	return (change: "unrelated" | "check" | "escape") => {
		const edit = CoreEditor.open(program, functionId);
		if (change === "unrelated")
			edit.appendInstruction(entry, "createNumber", [], { attributes: { value: 2 } });
		else if (change === "check") edit.appendInstruction(entry, "throwIfTdz", [loaded!]);
		else edit.replaceTerminator(entry, { kind: "return", value: loaded! });
		edit.commit();
	};
}

function addEscapingReader(program: CoreProgram, slot: number): void {
	const reader = new CoreFunctionBuilder(program);
	const entry = reader.createBlock();
	const [loaded] = reader.appendInstruction(entry, "loadGlobal", [], {
		attributes: { index: slot },
	});
	reader.appendInstruction(entry, "throwIfTdz", [loaded!]);
	reader.setTerminator(entry, { kind: "return", value: loaded! });
	reader.finish(entry);
}

function addUnrelatedFunction(program: CoreProgram) {
	const builder = new CoreFunctionBuilder(program);
	const entry = builder.createBlock();
	const [one] = builder.appendInstruction(entry, "createNumber", [], {
		attributes: { value: 1 },
	});
	builder.setTerminator(entry, { kind: "return", value: one! });
	const functionId = builder.finish(entry).function;
	return {
		edit() {
			const edit = CoreEditor.open(program, functionId);
			edit.appendInstruction(entry, "createNumber", [], { attributes: { value: 2 } });
			edit.commit();
		},
	};
}

function budgetFixture(budget: number) {
	const f = fixture("primitive", true, 3);
	const { program } = f;
	const memo = { ...f, functionId: f.readerFn.id };
	const escape = addObjectCell(program, 1, true);
	const privateRead = addObjectCell(program, 2, false);
	const index = new CoreStaticCellIndex(
		program,
		{
			...f.context,
			data: { ...f.context.data, singleAssignmentGlobalSlots: [0, 1, 2] },
		},
		{ budget, traced: true },
	);
	const trace = new CorePrimaryTrace({
		host: "node",
		clock: "test",
		now: () => 0,
		ownerOperationsOnly: true,
	});
	trace.beginLoop(program, [...program.functionIds()]);
	function serial(read: CellRead, property?: string) {
		trace.beginOwnerOperations(read.functionId);
		const answer = readCell(program, index, read, property);
		const operations = trace.endOwnerOperations();
		return {
			answer,
			precheck: operations.get("static-cell-precheck-visits") ?? 0,
			proof: operations.get("static-cell-proof-visits") ?? 0,
			precheckMemoized: operations.has("static-cell-memo:prechecks"),
		};
	}
	return { program, serial, memo, escape, privateRead, index };
}

describe("projected static cells", () => {
	it.each(["private", "escape"] as const)(
		"reuses a committed %s cell answer",
		(scenario) => {
			const f = fixture(scenario);
			const read = { ...f, functionId: f.readerFn.id };
			const query = () => readCell(f.program, f.index, read, "x");
			const expected = query();
			expect(expected?.kind).toBe(scenario === "private" ? "known" : undefined);
			const projected = projectCell(f.program, read, query);
			expect(projected.answer).toEqual(expected);
			expect(projected.prepare()?.()).toBe(true);
		},
	);

	it("rejects a held settings answer when another function makes the const escape", () => {
		const f = fixture("private");
		const read = { ...f, functionId: f.readerFn.id };
		const query = () => readCell(f.program, f.index, read, "x");
		expect(query()?.kind).toBe("known");
		const projected = projectCell(f.program, read, query);
		expect(projected.answer?.kind).toBe("known");
		const edit = CoreEditor.open(f.program, f.writerFn.id);
		const escape = edit.appendInstruction(f.entry, "loadGlobal", [], {
			attributes: { index: 0 },
		}).outputs[0]!;
		edit.replaceTerminator(f.entry, { kind: "return", value: escape });
		edit.commit();
		expect(projected.prepare()).toBeUndefined();
		expect(query()).toBeUndefined();
	});

	it("answers after the private function removes its own escape as serial does", () => {
		const stopEscaping = (f: ReturnType<typeof fixture>) => {
			const edit = CoreEditor.open(f.program, f.readerFn.id);
			const [one] = edit.appendInstruction(f.readEntry, "createNumber", [], {
				attributes: { value: 1 },
			}).outputs;
			edit.replaceTerminator(f.readEntry, { kind: "return", value: one! });
			edit.commit();
		};
		const f = fixture("escape"),
			twin = fixture("escape");
		const read = { ...f, functionId: f.readerFn.id };
		const twinRead = { ...twin, functionId: twin.readerFn.id };
		const query = () => readCell(f.program, f.index, read, "x");
		const twinQuery = () => readCell(twin.program, twin.index, twinRead, "x");
		expect(query()).toEqual(twinQuery());
		const projected = projectCell(f.program, read, () => {
			stopEscaping(f);
			return query();
		});
		stopEscaping(twin);
		const expected = twinQuery();
		expect(expected?.kind).toBe("known");
		expect(projected.answer).toEqual(expected);
		expect(projected.prepare()?.()).toBe(true);
		expect(query()).toEqual(twinQuery());
	});

	it.each([
		["keeps", true],
		["rejects", false],
	] as const)(
		"%s a held recomputation when an earlier turn cleared the memo: %s",
		(_, cleared) => {
			const f = fixture("private");
			const unrelated = addUnrelatedFunction(f.program);
			const read = { ...f, functionId: f.readerFn.id };
			const query = () => readCell(f.program, f.index, read, "x");
			expect(query()?.kind).toBe("known");
			const held = projectCell(f.program, read, query, true);
			expect(held.answer?.kind).toBe("known");
			if (cleared) unrelated.edit();
			expect(held.prepare() !== undefined).toBe(cleared);
		},
	);

	it("keeps a held primitive answer when a new function loads the cell", () => {
		const f = fixture("primitive"),
			twin = fixture("primitive");
		const read = { ...f, functionId: f.readerFn.id };
		const held = projectCell(
			f.program,
			read,
			() => readCell(f.program, f.index, read),
			true,
		);
		addEscapingReader(f.program, 0);
		addEscapingReader(twin.program, 0);
		const expected = readCell(twin.program, twin.index, {
			...twin,
			functionId: twin.readerFn.id,
		});
		expect(expected?.kind).toBe("known");
		expect(held.answer).toEqual(expected);
		expect(held.prepare()?.()).toBe(true);
	});

	it("rejects a held object answer when a new function lets the cell escape", () => {
		const f = fixture("private");
		const read = { ...f, functionId: f.readerFn.id };
		const query = () => readCell(f.program, f.index, read, "x");
		const held = projectCell(f.program, read, query, true);
		expect(held.answer?.kind).toBe("known");
		addEscapingReader(f.program, 0);
		expect(held.prepare()).toBeUndefined();
		expect(query()).toBeUndefined();
	});

	it("publishes a held proof under the committed ID of a description it staged", () => {
		const f = budgetFixture(1 << 16),
			twin = budgetFixture(1 << 16);
		const earlier = { kind: "string", codeUnits: [113] } as const;
		const held = projectCell(
			f.program,
			f.privateRead,
			() => readCell(f.program, f.index, f.privateRead, "x"),
			true,
		);
		expect(held.answer?.kind).toBe("known");
		f.program.staticDescriptions.intern(earlier);
		twin.program.staticDescriptions.intern(earlier);
		twin.serial(twin.privateRead, "x");
		expect(held.prepare()?.()).toBe(true);
		expect(f.serial(f.privateRead, "x")).toEqual(twin.serial(twin.privateRead, "x"));
	});

	it.each([4, 5])(
		"replays a held proof's visits as serial does at limit %i",
		(budget) => {
			const f = budgetFixture(budget),
				twin = budgetFixture(budget);
			const held = projectCell(
				f.program,
				f.privateRead,
				() => readCell(f.program, f.index, f.privateRead, "x"),
				true,
			);
			const expected = twin.serial(twin.privateRead, "x");
			expect(expected.answer?.kind).toBe("known");
			expect(held.answer).toEqual(expected.answer);
			expect(held.prepare()?.()).toBe(true);
			expect(f.serial(f.privateRead, "x")).toEqual(twin.serial(twin.privateRead, "x"));
			expect(f.serial(f.escape, "x")).toEqual(twin.serial(twin.escape, "x"));
		},
	);

	it.each([5, 6, 7])(
		"commits a held proof after another reader's edit leaves its walk as it was at limit %i",
		(budget) => {
			const f = budgetFixture(budget),
				twin = budgetFixture(budget);
			const edit = addFieldReader(f.program, 2),
				twinEdit = addFieldReader(twin.program, 2);
			const held = projectCell(
				f.program,
				f.privateRead,
				() => readCell(f.program, f.index, f.privateRead, "x"),
				true,
			);
			edit("unrelated");
			twinEdit("unrelated");
			const expected = twin.serial(twin.privateRead, "x");
			expect(expected.answer?.kind).toBe("known");
			expect(held.answer).toEqual(expected.answer);
			expect(held.prepare()?.()).toBe(true);
			expect(f.serial(f.escape, "x")).toEqual(twin.serial(twin.escape, "x"));
			expect(f.serial(f.privateRead, "x")).toEqual(twin.serial(twin.privateRead, "x"));
		},
	);

	it("reruns a held proof after another reader's edit lets the cell escape", () => {
		const f = budgetFixture(1 << 16);
		const edit = addFieldReader(f.program, 2);
		const held = projectCell(
			f.program,
			f.privateRead,
			() => readCell(f.program, f.index, f.privateRead, "x"),
			true,
		);
		expect(held.answer?.kind).toBe("known");
		edit("escape");
		expect(held.prepare()).toBeUndefined();
		expect(held.rejected).toEqual(["static-cell-walk"]);
		expect(f.serial(f.privateRead, "x").answer).toBeUndefined();
	});

	it.each([6, 7, 8])(
		"commits a held proof with serial's charge after another reader's new use at limit %i",
		(budget) => {
			const f = budgetFixture(budget),
				twin = budgetFixture(budget);
			const edit = addFieldReader(f.program, 2),
				twinEdit = addFieldReader(twin.program, 2);
			const held = projectCell(
				f.program,
				f.privateRead,
				() => readCell(f.program, f.index, f.privateRead, "x"),
				true,
			);
			edit("check");
			twinEdit("check");
			expect(held.answer).toEqual(twin.serial(twin.privateRead, "x").answer);
			expect(held.prepare()?.()).toBe(true);
			expect(f.serial(f.escape, "x")).toEqual(twin.serial(twin.escape, "x"));
			expect(f.serial(f.privateRead, "x")).toEqual(twin.serial(twin.privateRead, "x"));
		},
	);

	it("reruns a held proof after another reader's new use takes its walk past the limit", () => {
		const f = budgetFixture(5);
		const edit = addFieldReader(f.program, 2);
		const held = projectCell(
			f.program,
			f.privateRead,
			() => readCell(f.program, f.index, f.privateRead, "x"),
			true,
		);
		expect(held.answer?.kind).toBe("known");
		edit("check");
		expect(held.prepare()).toBeUndefined();
		expect(held.rejected).toEqual(["static-cell-walk"]);
		expect(f.serial(f.privateRead, "x").answer).toBeUndefined();
	});

	it.each([5, 6, 7])(
		"commits a held proof after its writer's edit leaves the written fact as it was at limit %i",
		(budget) => {
			const f = budgetFixture(budget),
				twin = budgetFixture(budget);
			const held = projectCell(
				f.program,
				f.privateRead,
				() => readCell(f.program, f.index, f.privateRead, "x"),
				true,
			);
			f.privateRead.editWriter();
			twin.privateRead.editWriter();
			const expected = twin.serial(twin.privateRead, "x");
			expect(expected.answer?.kind).toBe("known");
			expect(held.answer).toEqual(expected.answer);
			expect(held.prepare()?.()).toBe(true);
			expect(f.serial(f.escape, "x")).toEqual(twin.serial(twin.escape, "x"));
			expect(f.serial(f.privateRead, "x")).toEqual(twin.serial(twin.privateRead, "x"));
		},
	);

	it("reruns a held proof after its writer's edit changes the written fact", () => {
		const f = budgetFixture(1 << 16),
			twin = budgetFixture(1 << 16);
		const held = projectCell(
			f.program,
			f.privateRead,
			() => readCell(f.program, f.index, f.privateRead, "x"),
			true,
		);
		f.privateRead.editWriter(8);
		twin.privateRead.editWriter(8);
		expect(held.prepare()).toBeUndefined();
		expect(held.rejected).toEqual(["static-cell-replay"]);
		expect(f.serial(f.privateRead, "x")).toEqual(twin.serial(twin.privateRead, "x"));
	});

	it("rechecks the proof limit when an earlier reader spends the last visit", () => {
		const f = budgetFixture(3);
		expect(f.serial(f.memo)).toMatchObject({
			answer: { kind: "known" },
			precheck: 0,
			proof: 0,
		});
		const held = projectCell(f.program, f.memo, () =>
			readCell(f.program, f.index, f.memo),
		);
		expect(held.answer?.kind).toBe("known");
		expect(f.serial(f.privateRead, "x")).toMatchObject({
			answer: { kind: "known" },
			precheck: 3,
			proof: 3,
		});
		expect(held.prepare()).toBeUndefined();
		const denied = projectCell(f.program, f.memo, () =>
			readCell(f.program, f.index, f.memo),
		);
		expect(denied.answer).toBeUndefined();
		expect(f.serial(f.memo)).toMatchObject({ answer: undefined, precheck: 0, proof: 0 });
		expect(denied.prepare()?.()).toBe(true);
	});

	it.each([4, 5])(
		"keeps the same remaining precheck work after a projected hit at limit %i",
		(budget) => {
			const f = budgetFixture(budget);
			const serial = budgetFixture(budget);
			expect(f.serial(f.memo)).toEqual(serial.serial(serial.memo));
			expect(f.serial(f.escape, "x")).toMatchObject({
				answer: undefined,
				precheck: 2,
				proof: 0,
			});
			expect(serial.serial(serial.escape, "x")).toMatchObject({
				answer: undefined,
				precheck: 2,
				proof: 0,
			});
			const held = projectCell(f.program, f.memo, () =>
				readCell(f.program, f.index, f.memo),
			);
			expect(held.answer?.kind).toBe("known");
			expect(held.prepare()?.()).toBe(true);
			expect(serial.serial(serial.memo)).toMatchObject({ precheck: 0, proof: 0 });
			const after = f.serial(f.privateRead, "x");
			expect(after).toEqual(serial.serial(serial.privateRead, "x"));
			expect(after).toMatchObject({
				answer: { kind: "known" },
				precheck: 3,
				proof: 3,
				precheckMemoized: budget === 5,
			});
		},
	);
});

describe("demanded private-cell contents", () => {
	it.each([
		["fresh global", "Symbol", "global"],
		["dynamic registry global", "Symbol.for", "global"],
		["dynamic registry capture", "Symbol.for", "captured"],
		["rebound fresh capture", "Symbol", "rebound"],
		["rebound dynamic registry capture", "Symbol.for", "rebound"],
	] as const)(
		"rebinds %s identity within the reader's cell lifetime",
		(_label, operation, binding) => {
			const program = new CoreProgram(coreOpcodeRegistry, {
				globalCount: 1,
				stringConstants: [[107]],
			});
			const base = programAnalysisContext(false);
			const context = {
				...base,
				facts: {
					...base.facts,
					world: { ...base.facts.world, primordialPolicy: "locked" as const },
				},
				data: {
					...base.data,
					singleAssignmentGlobalSlots: binding === "global" ? [0] : [],
					sourceImmutableCapturedSlots:
						binding === "global" ? [] : [{ owner: -1, index: 0 }],
				},
			};
			const writer = new CoreFunctionBuilder(program, { parameterCount: 1 }),
				entry = writer.createBlock([{}]);
			const [nil] = writer.appendInstruction(entry, "createUndefined", []);
			const [symbol] = writer.appendInstruction(
				entry,
				"callKnown",
				[nil!, writer.blockParameterValue(entry, 0)],
				{
					attributes: { operation },
				},
			);
			const [alias] = writer.appendInstruction(entry, "move", [symbol!]);
			const attributes =
				binding === "global" ? { index: 0 } : { functionIndex: -1, index: 0 };
			writer.appendInstruction(
				entry,
				binding === "global" ? "storeGlobal" : "storeCaptured",
				[alias!],
				{
					attributes,
				},
			);
			writer.setTerminator(entry, { kind: "return", value: nil! });
			const producer = program.function(writer.finish(entry).function);
			const reader = new CoreFunctionBuilder(program),
				readEntry = reader.createBlock();
			if (binding === "rebound")
				reader.appendInstruction(readEntry, "envCopy", [], {
					attributes: { scopeId: -1, slotCount: 1 },
				});
			const [loaded] = reader.appendInstruction(
				readEntry,
				binding === "global" ? "loadGlobal" : "loadCaptured",
				[],
				{
					attributes,
				},
			);
			const load = reader.bodyInstructionIds(readEntry).at(-1)!;
			reader.appendInstruction(readEntry, "throwIfTdz", [loaded!]);
			reader.setTerminator(readEntry, { kind: "return", value: loaded! });
			const consumer = program.function(reader.finish(readEntry).function);
			const analysis = new CoreStaticValueAnalysis(
				program,
				producer,
				() => buildCoreControlFlow(program, producer.id),
				65536,
				context,
			);
			expect(analysis.query(alias!)).toMatchObject({
				kind: "known",
				discriminator: symbol,
			});
			const index = new CoreStaticCellIndex(program, context);
			const stored = index.query(
				consumer,
				load,
				loaded!,
				consumer.blockTerminator(readEntry),
				() => analysis,
				() => buildCoreControlFlow(program, consumer.id),
			);
			expect(stored).toMatchObject({ kind: "known", brand: "symbol" });
			if (binding === "rebound") expect(stored?.identity).toBeUndefined();
			else
				expect(stored?.identity).toMatchObject({
					kind: "private-cell",
					function: consumer.id,
				});
			expect(stored?.discriminator).toBeUndefined();
		},
	);
	it("retires cell proofs after an effect refinement and proves the contents again", () => {
		const f = fixture("private");
		const helper = new CoreFunctionBuilder(f.program);
		const entry = helper.createBlock();
		const [one] = helper.appendInstruction(entry, "createNumber", [], {
			attributes: { value: 1 },
		});
		const [two] = helper.appendInstruction(entry, "createNumber", [], {
			attributes: { value: 2 },
		});
		const [sum] = helper.appendInstruction(entry, "binary", [one!, two!], {
			attributes: { operator: "+" },
		});
		const add = helper.bodyInstructionIds(entry).at(-1)!;
		helper.setTerminator(entry, { kind: "return", value: sum! });
		const functionId = helper.finish(entry).function;
		const property = f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer);
		if (property === undefined) throw new Error("Expected private field");
		const revision = f.index.revision;
		const edit = CoreEditor.open(f.program, functionId);
		const proof = edit.addFact({
			kind: "constant-number-addition",
			value: true,
			claims: [{ kind: "effect", instruction: add, effects: CORE_NO_EFFECTS }],
			validity: { kind: "summary", digest: "1+2" },
			obligations: [],
			origin: "test",
		});
		edit.setInstructionEffectRefinement(add, { effects: CORE_NO_EFFECTS, proof });
		edit.commit();
		expect(f.index.revision).not.toBe(revision);
		expect(() => f.readerFacts.verifyProperty(property, f.consumer)).toThrow("not owned");
		const after = f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer);
		if (after === undefined || after.member.kind !== "constant")
			throw new Error("Expected revised private field");
		expect(f.readerFacts.descriptionConstant(after.member.description)).toEqual({
			kind: "number",
			value: 7,
		});
		f.readerFacts.verifyProperty(after, f.consumer);
	});

	it("does not prove private-cell contents for an open binding", () => {
		const f = fixture("private", false);
		expect(f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer)).toBeUndefined();
	});
	it.each(["normal-result", "own-slot hint", "unrelated proof"])(
		"retains object descriptors and proof ownership across %s publication",
		(kind) => {
			const f = fixture("private");
			const before = f.readerFacts.queryAt(f.loaded, f.consumer);
			const property = f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer);
			if (property === undefined) throw new Error("Expected private field");
			const revision = f.program.programFlowRevision;
			const edit = CoreEditor.open(
				f.program,
				kind === "unrelated proof" ? f.writerFn.id : f.readerFn.id,
			);
			if (kind === "normal-result")
				edit.setNormalResultFacts(f.consumer, { mask: COMPILER_VALUE_KIND_NUMBER });
			else if (kind === "own-slot hint") {
				const allocation = [...f.writerFn.instructionIds()].find(
					(instruction) =>
						f.writerFn.instructionKind(instruction) === "operation" &&
						f.writerFn.instructionOpcodeName(instruction) === "createObjectShaped",
				)!;
				edit.setKnownOwnSlotHint(f.consumer, [
					{ shapeFunctionIndex: f.writerFn.id, shapeInstruction: allocation, slot: 0 },
				]);
			} else
				edit.addFact({
					kind: "unrelated",
					value: true,
					claims: [],
					validity: { kind: "summary", digest: "unrelated" },
					obligations: [],
					origin: "test",
				});
			edit.commit();
			expect(f.program.programFlowRevision).toBeGreaterThan(revision);
			expect(() => f.readerFacts.verifyProperty(property, f.consumer)).not.toThrow();
			expect(f.readerFacts.queryAt(f.loaded, f.consumer)).toBe(before);
		},
	);

	it("proves direct and memory-backed private-cell fields alongside the full object", () => {
		const f = fixture("private");
		const x = f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer);
		if (x?.member.kind !== "constant") throw new Error("Expected selected x");
		expect(f.readerFacts.descriptionConstant(x.member.description)).toEqual({
			kind: "number",
			value: 7,
		});
		f.readerFacts.verifyProperty(x, f.consumer);
		const complete = f.readerFacts.queryAt(f.loaded, f.consumer);
		if (complete.kind !== "known") throw new Error("Expected full object");
		const y = f.readerFacts.queryPropertyAt(f.loaded, "y", f.consumer);
		if (y?.member.kind !== "constant") throw new Error("Expected later y");
		expect(f.readerFacts.descriptionConstant(y.member.description)).toEqual({
			kind: "number",
			value: 9,
		});
	});

	it("retains a safe move alias through the full proof fallback", () => {
		const f = fixture("alias");
		const property = f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer);
		if (property?.member.kind !== "constant")
			throw new Error("Expected safe alias property");
		expect(f.readerFacts.descriptionConstant(property.member.description)).toEqual({
			kind: "number",
			value: 7,
		});
	});

	it("rejects escaping objects", () => {
		const f = fixture("escape");
		expect(f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer)).toBeUndefined();
	});

	it("retains primitive facts even when the cell is returned", () => {
		const f = fixture("primitive");
		expect(f.readerFacts.constant(f.loaded, f.consumer)).toEqual({
			kind: "number",
			value: 7,
		});
	});

	it.each(["alias-write", "self", "early-getter"] as const)(
		"does not hide a mutable alias from %s",
		(scenario) => {
			const f = fixture(scenario);
			expect(f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer)).toBeUndefined();
		},
	);

	it("does not cache a failed initialization check as an ineligible cell", () => {
		const f = fixture("private");
		const load = coreInstructionId(f.readerFn.kernel.valueDefinitionOwner(f.loaded));
		expect(f.readerFacts.queryPropertyAt(f.loaded, "x", load)).toBeUndefined();
		expect(f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer)).toBeDefined();
	});

	it("retires projected proofs when another helper exposes the cell", () => {
		const f = fixture("private");
		const property = f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer);
		if (property === undefined) throw new Error("Expected private field");
		const editor = CoreEditor.open(f.program, f.writerFn.id);
		const {
			outputs: [exposed],
		} = editor.appendInstruction(f.entry, "loadGlobal", [], { attributes: { index: 0 } });
		editor.replaceTerminator(f.entry, { kind: "return", value: exposed! });
		editor.commit();
		expect(() => f.readerFacts.verifyProperty(property, f.consumer)).toThrow("not owned");
		expect(f.readerFacts.queryPropertyAt(f.loaded, "x", f.consumer)).toBeUndefined();
	});

	it("refreshes cell descriptors after a data-only revision", () => {
		const f = fixture("private");
		const before = f.readerFacts.queryAt(f.loaded, f.consumer);
		if (before.kind !== "known") throw new Error("Expected initial cell contents");
		const original = f.program.staticDescriptions.description(before.description);
		if (original.kind !== "object") throw new Error("Expected object cell");
		expect(original.properties.map((property) => property.key)).toEqual(["x", "y"]);
		const flowRevision = f.program.programFlowRevision;
		CoreEditor.configureProgram(f.program, {
			globalCount: 1,
			stringConstants: [[122], [121], [115, 101, 108, 102]],
		});
		expect(f.program.programFlowRevision).toBe(flowRevision);
		expect(() => f.readerFacts.verify(before, f.consumer)).toThrow("Stale");
		const after = f.index.query(
			f.readerFn,
			coreInstructionId(f.readerFn.kernel.valueDefinitionOwner(f.loaded)),
			f.loaded,
			f.consumer,
			(functionId) =>
				new CoreStaticValueAnalysis(f.program, f.program.function(functionId), () =>
					buildCoreControlFlow(f.program, functionId),
				),
			() => buildCoreControlFlow(f.program, f.readerFn.id),
		);
		if (after === undefined) throw new Error("Expected revised cell contents");
		const revised = f.program.staticDescriptions.description(after.description);
		if (revised.kind !== "object") throw new Error("Expected revised object cell");
		expect(revised.properties.map((property) => property.key)).toEqual(["z", "y"]);
	});
});
