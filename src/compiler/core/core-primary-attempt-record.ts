import type { CoreCompilationContext } from "./core-compilation.ts";
import type { CoreFunctionRecord } from "./core-function-record.ts";
import { coreCapturedKindReadChecker } from "./core-ir-value-kinds.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import { coreLexicalSlotAssignedElsewhere } from "./core-module-globals.ts";
import type { CorePrimaryStagedWrites } from "./core-primary-program-writes.ts";
import { CorePrimaryReads } from "./core-primary-reads.ts";
import type {
	CorePrimaryReadData,
	CorePrimaryReadRecord,
	CorePrimaryUncacheable,
} from "./core-primary-reads.ts";
import { coreModulePrivateNames } from "./core-private-names.ts";
import { CoreStaticValueExclusions } from "./core-static-values.ts";
import type { CoreStaticValueExclusionsSnapshot } from "./core-static-values.ts";
import type { CoreFunctionVersions, CoreProgram } from "./core-store.ts";

type CorePrimaryTurn = ReturnType<CoreProgram["_withPrimaryFunction"]>;

/**
 * What the join needs to commit a primary attempt without rerunning its session: the
 * function revision it started from, the data form of every read, its staged writes, and
 * its optimized record. Isolated attempts collect no report counters, so there are no
 * session diagnostics to carry.
 */
export interface CorePrimaryAttemptData {
	readonly function: CoreFunctionId;
	readonly generation: number;
	readonly input: CoreFunctionVersions;
	readonly reads: ReadonlyArray<CorePrimaryReadRecord>;
	readonly writes: CorePrimaryStagedWrites;
	readonly result: CoreFunctionRecord;
	/**
	 * The session kept the committed metadata object. Publication keys a default name's
	 * relocation on that identity, which bytes cannot carry.
	 */
	readonly metadataUnchanged: boolean;
	/**
	 * The exclusion witness the session left on its function: absent when it is the
	 * committed one unchanged, null when there is none.
	 */
	readonly ownWitness?: CoreStaticValueExclusionsSnapshot | null;
}

export type CorePrimaryAttemptCapture =
	| { readonly kind: "data"; readonly data: CorePrimaryAttemptData }
	| {
			readonly kind: "uncacheable";
			readonly reason: CorePrimaryUncacheable;
			readonly key: string;
	  };

/** The data form of a finished attempt, or the first prerequisite it lacks. */
export function captureCorePrimaryAttempt(
	turn: CorePrimaryTurn,
	result: CoreFunctionRecord,
	context: CoreCompilationContext,
): CorePrimaryAttemptCapture {
	const { reads } = turn;
	const journal = reads?.journal;
	if (reads === undefined || journal === undefined)
		throw new Error("Only a journaling primary attempt has a data form");
	const uncacheable = reads.uncacheableBy;
	if (uncacheable !== undefined) return { kind: "uncacheable", ...uncacheable };
	const before = turn.committed._staticValueWitness();
	const after = turn.working._staticValueWitness();
	// A witness the session forked and left at the committed revision holds the same
	// exclusions, so the restored store keeps the committed object.
	const changed =
		after === undefined
			? before !== undefined
			: before === undefined ||
				after.context !== before.context ||
				after.revision !== before.revision;
	if (changed && after !== undefined && after.context !== context)
		return { kind: "uncacheable", reason: "own-witness", key: String(turn.committed.id) };
	return {
		kind: "data",
		data: {
			function: turn.committed.id,
			generation: turn.committed.generation,
			input: turn.input,
			reads: journal,
			writes: turn.writes.staged,
			result,
			metadataUnchanged: turn.working.metadata === turn.committed.metadata,
			...(changed ? { ownWitness: after?.snapshot() ?? null } : {}),
		},
	};
}

/**
 * Checks reads recorded as data against the committed state. One checker serves one
 * validation pass, so it may share proof projections among the reads it checks.
 */
export function corePrimaryReadChecker(
	program: CoreProgram,
	context: CoreCompilationContext,
): (data: CorePrimaryReadData) => boolean {
	let capturedKinds: ReturnType<typeof coreCapturedKindReadChecker> | undefined;
	return (data) => {
		switch (data.type) {
			case "captured-kind":
				return (capturedKinds ??= coreCapturedKindReadChecker(program, context))(data);
			case "private-name":
				return (
					coreModulePrivateNames(program, context).committedSlotIsValid(data.slot) ===
					data.valid
				);
			case "global-slot-writer":
				return (
					coreLexicalSlotAssignedElsewhere(program, context, data.fn, data.slot) ===
					data.assigned
				);
			default:
				return program._primaryReadIsCurrent(data, context);
		}
	};
}

/**
 * The turn of a decoded attempt, ready for the ordinary commit: its reads check their
 * data against the committed state when that commit validates them. Undefined when the
 * function changed since the attempt's input.
 */
export function restoreCorePrimaryAttempt(
	program: CoreProgram,
	context: CoreCompilationContext,
	data: CorePrimaryAttemptData,
	now?: () => number,
): CorePrimaryTurn | undefined {
	const reads = new CorePrimaryReads({ now });
	const isCurrent = corePrimaryReadChecker(program, context);
	for (const read of data.reads)
		reads.record(read.kind, read.key, () => isCurrent(read.data));
	return program._restorePrimaryAttemptTurn(
		data.function,
		data.generation,
		data.input,
		data.result,
		data.metadataUnchanged,
		data.ownWitness === undefined
			? undefined
			: data.ownWitness === null
				? null
				: CoreStaticValueExclusions.restore(context, data.ownWitness),
		data.writes,
		reads,
		now,
	);
}
