import { CoreAnalysisManager } from "./core-analysis-manager.ts";
import type { CoreAnalysisDefinition } from "./core-analysis-manager.ts";
import type { CoreCompilationContext } from "./core-compilation.ts";
import {
	coreCapturedCellKindProbe,
	coreLoadedCapturedCells,
} from "./core-ir-value-kinds.ts";
import type { CoreCapturedCellKindSnapshot } from "./core-ir-value-kinds.ts";
import { coreFunctionId } from "./core-ir.ts";
import type { CoreFunctionId, CoreOpcodeId } from "./core-ir.ts";
import { coreAssignedLexicalSlots } from "./core-module-globals.ts";
import * as Op from "./core-opcode-ids.ts";
import { CoreOptimizationReportBuilder } from "./core-optimization-report.ts";
import { CoreStaticCellIndex } from "./core-static-value-cells.ts";
import { coreStaticValueAnalysisOver } from "./core-static-values.ts";
import type { CoreStaticValueAnalysis } from "./core-static-values.ts";
import type { CoreFunctionStore, CoreProgram } from "./core-store.ts";

/** What one primary session changed that another session's consult can observe. */
export interface CorePrimaryProbeRecord {
	/** Closed cells whose shared answer differs before and after the session. */
	readonly changedCells: ReadonlyArray<string>;
	/** Packed captured cells whose proven kind differs before and after the session. */
	readonly changedCapturedKinds: ReadonlyArray<number>;
	/** Packed captured cells the body loads before or after the session. */
	readonly loadedCapturedCells: ReadonlyArray<number>;
	/** Module lexical slots the function starts or stops assigning a value in the session. */
	readonly changedLexicalSlots: ReadonlyArray<number>;
	/** Module lexical slots the body loads or stores before or after the session. */
	readonly lexicalSlots: ReadonlyArray<number>;
	/**
	 * Other functions a dispatcher can name from the pre-session body: the writers of the
	 * closed cells and module lexical slots it touches, the closures those cells hold, the
	 * lexical owners of the captured cells it loads and the functions it creates.
	 */
	readonly declared: ReadonlyArray<CoreFunctionId>;
}

// Probe analyses hold whole-function caches; dropping them now and then bounds memory.
const RELEASE_EVERY_SESSIONS = 64;

function symmetricDifference(
	before: ReadonlyArray<number>,
	after: ReadonlyArray<number>,
): Array<number> {
	const left = new Set(before);
	const right = new Set(after);
	const changed = new Set<number>();
	for (const value of left) if (!right.has(value)) changed.add(value);
	for (const value of right) if (!left.has(value)) changed.add(value);
	return [...changed].sort((first, second) => first - second);
}

function changedKinds(
	before: CoreCapturedCellKindSnapshot | undefined,
	after: CoreCapturedCellKindSnapshot | undefined,
): Array<number> {
	if (before === undefined || after === undefined || before === after) return [];
	const changed = new Set<number>();
	for (const kind of ["numbers", "strings", "int32"] as const) {
		for (const cell of before[kind]) if (!after[kind].has(cell)) changed.add(cell);
		for (const cell of after[kind]) if (!before[kind].has(cell)) changed.add(cell);
	}
	return [...changed].sort((left, right) => left - right);
}

/**
 * Measures, per primary session, what other sessions could see differently if they ran
 * against the function's state before the session instead of after it. It answers every
 * closed static cell the function touches and the captured-cell kinds from indexes of its
 * own, with unlimited budgets, so the compile's shared index, memos, budgets and analysis
 * caches stay as an untraced compile leaves them.
 */
export class CorePrimaryStaleProbe {
	readonly #program: CoreProgram;
	readonly #context: CoreCompilationContext;
	readonly #cells: CoreStaticCellIndex;
	readonly #analysis: CoreAnalysisDefinition<CoreStaticValueAnalysis>;
	readonly #manager: CoreAnalysisManager;
	readonly #kinds: (() => CoreCapturedCellKindSnapshot) | undefined;
	readonly #getAnalysis = (functionId: CoreFunctionId) =>
		this.#manager.get(this.#analysis, { scope: "function", function: functionId });
	#before = new Map<string, string>();
	#kindsBefore: CoreCapturedCellKindSnapshot | undefined;
	#loadedBefore: ReadonlyArray<number> = [];
	#assignedBefore: ReadonlyArray<number> = [];
	#lexicalBefore: ReadonlyArray<number> = [];
	#declared: ReadonlyArray<CoreFunctionId> = [];
	#sessions = 0;
	#lexical: ReadonlySet<number> | undefined;
	// Which functions assign each module lexical slot; only a session's own function changes.
	#lexicalWriters: Map<number, Set<CoreFunctionId>> | undefined;

	constructor(program: CoreProgram, context: CoreCompilationContext) {
		this.#program = program;
		this.#context = context;
		this.#cells = new CoreStaticCellIndex(program, context, {
			budget: Number.POSITIVE_INFINITY,
			traced: false,
		});
		this.#analysis = coreStaticValueAnalysisOver(
			"primary-probe-static-values",
			this.#cells,
		);
		this.#manager = new CoreAnalysisManager(
			program,
			context,
			new CoreOptimizationReportBuilder(program, "off"),
		);
		this.#kinds = coreCapturedCellKindProbe(program, context);
	}

	begin(functionId: CoreFunctionId): void {
		this.#before = new Map();
		for (const key of this.#cells.keysOf(functionId))
			this.#before.set(key, this.#cells.sharedAnswer(key, this.#getAnalysis));
		this.#kindsBefore = this.#kinds?.();
		const fn = this.#program.function(functionId);
		this.#loadedBefore = coreLoadedCapturedCells(fn);
		this.#assignedBefore = coreAssignedLexicalSlots(this.#context, fn);
		this.#lexicalBefore = this.#lexicalSlots(fn);
		const writers = this.#writersOfLexicalSlots();
		const declared = new Set<CoreFunctionId>();
		for (const slot of this.#lexicalBefore)
			for (const writer of writers.get(slot) ?? []) declared.add(writer);
		for (const key of this.#before.keys()) {
			for (const writer of this.#cells.writersOf(key)) declared.add(writer);
			const closure = this.#cells.writtenFunction(key);
			if (closure !== undefined) declared.add(closure);
		}
		for (const instruction of fn
			.opcodeSites()
			.instructions([
				Op.loadCaptured as CoreOpcodeId,
				Op.storeCaptured as CoreOpcodeId,
				Op.createFunction as CoreOpcodeId,
			])) {
			// Module scopes own captured cells under negative indexes; they name no function.
			const target = fn.instructionAttributes(instruction).functionIndex;
			if (
				typeof target === "number" &&
				target >= 0 &&
				this.#program.hasFunction(coreFunctionId(target))
			)
				declared.add(coreFunctionId(target));
		}
		declared.delete(functionId);
		this.#declared = [...declared].sort((left, right) => left - right);
	}

	end(functionId: CoreFunctionId): CorePrimaryProbeRecord {
		const changedCells: Array<string> = [];
		for (const [key, before] of this.#before)
			if (this.#cells.sharedAnswer(key, this.#getAnalysis) !== before)
				changedCells.push(key);
		// A cell the session started touching had the answer it has without the function.
		for (const key of this.#cells.keysOf(functionId))
			if (
				!this.#before.has(key) &&
				this.#cells.sharedAnswer(key, this.#getAnalysis) !==
					this.#cells.sharedAnswer(key, this.#getAnalysis, functionId)
			)
				changedCells.push(key);
		const fn = this.#program.function(functionId);
		const loaded = new Set(this.#loadedBefore);
		for (const cell of coreLoadedCapturedCells(fn)) loaded.add(cell);
		const assigned = coreAssignedLexicalSlots(this.#context, fn);
		const changedLexicalSlots = symmetricDifference(this.#assignedBefore, assigned);
		const writers = this.#writersOfLexicalSlots();
		for (const slot of changedLexicalSlots) {
			const slotWriters = writers.get(slot) ?? new Set<CoreFunctionId>();
			if (assigned.includes(slot)) slotWriters.add(functionId);
			else slotWriters.delete(functionId);
			writers.set(slot, slotWriters);
		}
		const lexical = new Set(this.#lexicalBefore);
		for (const slot of this.#lexicalSlots(fn)) lexical.add(slot);
		const record: CorePrimaryProbeRecord = {
			changedCells: changedCells.sort(),
			changedCapturedKinds: changedKinds(this.#kindsBefore, this.#kinds?.()),
			loadedCapturedCells: [...loaded].sort((left, right) => left - right),
			changedLexicalSlots,
			lexicalSlots: [...lexical].sort((left, right) => left - right),
			declared: this.#declared,
		};
		this.#before = new Map();
		this.#kindsBefore = undefined;
		if (++this.#sessions % RELEASE_EVERY_SESSIONS === 0)
			this.#manager.releaseCachedResults();
		return record;
	}

	// The module lexical slots `fn` loads or stores, which bound the slots it can own.
	#lexicalSlots(fn: CoreFunctionStore): Array<number> {
		const lexical = (this.#lexical ??= new Set(
			(this.#context.data.moduleLexicalSlots ?? []).map(({ slot }) => slot),
		));
		const slots = new Set<number>();
		for (const instruction of fn
			.opcodeSites()
			.instructions([Op.loadGlobal as CoreOpcodeId, Op.storeGlobal as CoreOpcodeId])) {
			const slot = fn.instructionAttributes(instruction).index;
			if (typeof slot === "number" && lexical.has(slot)) slots.add(slot);
		}
		return [...slots];
	}

	#writersOfLexicalSlots(): Map<number, Set<CoreFunctionId>> {
		if (this.#lexicalWriters !== undefined) return this.#lexicalWriters;
		const writers = new Map<number, Set<CoreFunctionId>>();
		for (const functionId of this.#program.functionIds())
			for (const slot of coreAssignedLexicalSlots(
				this.#context,
				this.#program.function(functionId),
			)) {
				const slotWriters = writers.get(slot) ?? new Set<CoreFunctionId>();
				slotWriters.add(functionId);
				writers.set(slot, slotWriters);
			}
		return (this.#lexicalWriters = writers);
	}
}
