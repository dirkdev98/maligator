import type { CoreCompilationContext } from "./core-compilation.ts";
import {
	CoreFunctionRecordCodecError,
	decodeCoreFunctionRecord,
	decodeCorePrimaryAttemptEnvelope,
	encodeCoreFunctionRecord,
	encodeCorePrimaryAttemptEnvelope,
} from "./core-function-record-codec.ts";
import type { CoreFunctionRecord } from "./core-function-record.ts";
import { coreCapturedKindReadChecker } from "./core-ir-value-kinds.ts";
import type { CoreCapturedKindContribution } from "./core-ir-value-kinds.ts";
import { coreFunctionId } from "./core-ir.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import { coreLexicalSlotAssignedElsewhere } from "./core-module-globals.ts";
import type {
	CorePrimaryStagedOperation,
	CorePrimaryStagedWrites,
} from "./core-primary-program-writes.ts";
import { CorePrimaryReads } from "./core-primary-reads.ts";
import type {
	CorePrimaryReadData,
	CorePrimaryReadKind,
	CorePrimaryReadRecord,
	CorePrimaryUncacheable,
} from "./core-primary-reads.ts";
import { coreModulePrivateNames } from "./core-private-names.ts";
import { CoreStaticValueExclusions } from "./core-static-values.ts";
import type { CoreStaticValueExclusionsSnapshot } from "./core-static-values.ts";
import { CORE_FUNCTION_VERSION_DOMAINS } from "./core-store.ts";
import type { CoreFunctionVersions, CoreProgram } from "./core-store.ts";

export const CORE_PRIMARY_ATTEMPT_SCHEMA = "core-primary-attempt/1";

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
 * Encodes an attempt. Reads name functions through a dictionary, the part a cache across
 * builds maps to symbolic origins; within one program it holds function IDs. Read keys
 * only deduplicate within an attempt, so the encoding drops them.
 */
export function encodeCorePrimaryAttempt(data: CorePrimaryAttemptData): Uint8Array {
	const functions: Array<CoreFunctionId> = [];
	const names = new Map<CoreFunctionId, number>();
	const name = (fn: CoreFunctionId): number => {
		let index = names.get(fn);
		if (index === undefined) {
			names.set(fn, (index = functions.length));
			functions.push(fn);
		}
		return index;
	};
	name(data.function);
	// A captured-kind analysis shares one contribution among its reads.
	const contributions: Array<CoreCapturedKindContribution> = [];
	const contributionIndex = new Map<CoreCapturedKindContribution, number>();
	const contribution = (value: CoreCapturedKindContribution): number => {
		let index = contributionIndex.get(value);
		if (index === undefined) {
			contributionIndex.set(value, (index = contributions.length));
			contributions.push(value);
		}
		return index;
	};
	const reads = data.reads.map(({ kind, data: answer }) => [
		kind,
		answer.type === "captured-kind"
			? {
					...answer,
					fn: name(answer.fn),
					contribution: contribution(answer.contribution),
				}
			: "fn" in answer
				? { ...answer, fn: name(answer.fn) }
				: answer,
	]);
	return encodeCorePrimaryAttemptEnvelope(
		{
			schema: CORE_PRIMARY_ATTEMPT_SCHEMA,
			functions,
			contributions,
			generation: data.generation,
			input: data.input,
			reads,
			writes: data.writes,
			metadataUnchanged: data.metadataUnchanged,
			ownWitness: data.ownWitness,
		},
		encodeCoreFunctionRecord(data.result),
	);
}

const READ_KINDS: ReadonlySet<string> = new Set<CorePrimaryReadKind>([
	"captured-kind",
	"cross-function",
	"global-slot-writer",
	"private-name",
	"program-data",
	"program-flow",
	"program-functions",
	"static-cell",
	"static-cell-budget",
	"static-cell-function",
	"static-cell-revision",
	"static-cell-witness",
	"witness",
]);

const OPERATION_KINDS: ReadonlySet<string> = new Set<CorePrimaryStagedOperation["kind"]>([
	"function-change",
	"program-versions",
	"strings",
	"bigints",
	"positions",
	"template",
	"description",
	"string-slot",
	"bigint-slot",
]);

function reject(detail: string): never {
	throw new CoreFunctionRecordCodecError(`Invalid Core primary attempt: ${detail}`);
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ordinal(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
		reject(field);
	return value;
}

function nullableOrdinal(value: unknown, field: string): number | null {
	return value === null ? null : ordinal(value, field);
}

function flag(value: unknown, field: string): boolean {
	if (typeof value !== "boolean") reject(field);
	return value;
}

function versions(value: unknown, field: string): CoreFunctionVersions {
	if (!isRecord(value)) reject(field);
	const result: Record<string, number> = {};
	for (const domain of CORE_FUNCTION_VERSION_DOMAINS)
		result[domain] = ordinal(value[domain], `${field}.${domain}`);
	return result as unknown as CoreFunctionVersions;
}

function cells(value: unknown, field: string): ReadonlyArray<number> {
	if (
		!Array.isArray(value) ||
		!value.every((cell) => typeof cell === "number" && Number.isSafeInteger(cell))
	)
		reject(field);
	return value as ReadonlyArray<number>;
}

function capturedKindContribution(value: unknown): CoreCapturedKindContribution {
	if (!isRecord(value) || !Array.isArray(value.stores)) reject("contribution");
	flag(value.dynamicScope, "contribution scope");
	cells(value.aliased, "contribution aliases");
	for (const store of value.stores as ReadonlyArray<unknown>) {
		if (!isRecord(store)) reject("contribution store");
		cells([store.cell], "contribution cell");
		for (const field of ["number", "string"] as const)
			if (store[field] !== null) cells(store[field], `contribution ${field}`);
		if (store.int32 !== null) {
			if (!isRecord(store.int32)) reject("contribution int32");
			cells(store.int32.numbers, "contribution int32 numbers");
			cells(store.int32.int32, "contribution int32 cells");
		}
	}
	return value as unknown as CoreCapturedKindContribution;
}

function readData(
	value: unknown,
	functions: ReadonlyArray<CoreFunctionId>,
	contributions: ReadonlyArray<CoreCapturedKindContribution>,
): CorePrimaryReadData {
	if (!isRecord(value)) reject("read");
	const fn = (): CoreFunctionId => {
		const index = ordinal(value.fn, "read function");
		if (index >= functions.length) reject("read function");
		return functions[index]!;
	};
	switch (value.type) {
		case "data-epoch":
			return { type: "data-epoch", epoch: ordinal(value.epoch, "epoch") };
		case "global-count":
			return { type: "global-count", count: ordinal(value.count, "global count") };
		case "flow-revision":
			return {
				type: "flow-revision",
				revision: ordinal(value.revision, "flow revision"),
			};
		case "function-capacity":
			return { type: "function-capacity", capacity: ordinal(value.capacity, "capacity") };
		case "function-present":
			return {
				type: "function-present",
				fn: fn(),
				present: flag(value.present, "present"),
			};
		case "function-versions":
			return {
				type: "function-versions",
				fn: fn(),
				generation: ordinal(value.generation, "generation"),
				versions: versions(value.versions, "versions"),
			};
		case "witness-revision":
			return {
				type: "witness-revision",
				fn: fn(),
				witness: nullableOrdinal(value.witness, "witness"),
				revision: nullableOrdinal(value.revision, "witness revision"),
			};
		case "captured-kind": {
			const index = ordinal(value.contribution, "contribution");
			if (index >= contributions.length) reject("contribution");
			const kind = value.query === "kind";
			if (
				!kind && value.query !== "int32"
					? true
					: kind
						? value.answer !== null && typeof value.answer !== "number"
						: typeof value.answer !== "boolean"
			)
				reject("captured-kind answer");
			return {
				type: "captured-kind",
				fn: fn(),
				contribution: contributions[index]!,
				cell: cells([value.cell], "cell")[0]!,
				query: kind ? "kind" : "int32",
				answer: value.answer as number | boolean | null,
			};
		}
		case "private-name":
			return {
				type: "private-name",
				slot: ordinal(value.slot, "slot"),
				valid: flag(value.valid, "valid"),
			};
		case "global-slot-writer":
			return {
				type: "global-slot-writer",
				fn: fn(),
				slot: ordinal(value.slot, "slot"),
				assigned: flag(value.assigned, "assigned"),
			};
		case "exclusion":
			return {
				type: "exclusion",
				fn: fn(),
				value: ordinal(value.value, "value"),
				excluded: flag(value.excluded, "excluded"),
			};
		default:
			return reject("read type");
	}
}

function stagedWrites(value: unknown): CorePrimaryStagedWrites {
	if (
		!isRecord(value) ||
		!isRecord(value.prefix) ||
		!Array.isArray(value.operations) ||
		!Array.isArray(value.numericReads)
	)
		reject("writes");
	for (const operation of value.operations as ReadonlyArray<unknown>)
		if (!isRecord(operation) || !OPERATION_KINDS.has(operation.kind as string))
			reject("write operation");
	// Restoring checks the table prefix and the numeric reads; publication's replay checks
	// every appended entry, as it does for an in-memory turn.
	return value as unknown as CorePrimaryStagedWrites;
}

function ownWitness(value: unknown): CoreStaticValueExclusionsSnapshot | null {
	if (value === null) return null;
	if (
		!isRecord(value) ||
		!Array.isArray(value.dependencies) ||
		!Array.isArray(value.slotLoads) ||
		(value.dependencies as ReadonlyArray<unknown>).some(
			(entry) => !Array.isArray(entry) || entry.length !== 2,
		)
	)
		reject("own witness");
	// Restoring checks every entry against the witness's value and marker ranges.
	return value as unknown as CoreStaticValueExclusionsSnapshot;
}

/** Decodes an attempt and checks its shape; a malformed attempt throws a codec error. */
export function decodeCorePrimaryAttempt(bytes: Uint8Array): CorePrimaryAttemptData {
	const { journal, result } = decodeCorePrimaryAttemptEnvelope(bytes);
	if (!isRecord(journal) || journal.schema !== CORE_PRIMARY_ATTEMPT_SCHEMA)
		reject("schema");
	if (!Array.isArray(journal.functions) || journal.functions.length === 0)
		reject("functions");
	const functions = (journal.functions as ReadonlyArray<unknown>).map((fn) =>
		coreFunctionId(ordinal(fn, "function")),
	);
	if (!Array.isArray(journal.contributions)) reject("contributions");
	const contributions = (journal.contributions as ReadonlyArray<unknown>).map(
		capturedKindContribution,
	);
	if (!Array.isArray(journal.reads)) reject("reads");
	const reads = (journal.reads as ReadonlyArray<unknown>).map(
		(entry, index): CorePrimaryReadRecord => {
			if (!Array.isArray(entry) || entry.length !== 2) reject("read");
			const kind: unknown = entry[0];
			if (typeof kind !== "string" || !READ_KINDS.has(kind)) reject("read kind");
			return {
				kind: kind as CorePrimaryReadKind,
				key: String(index),
				data: readData(entry[1], functions, contributions),
			};
		},
	);
	return {
		function: functions[0]!,
		generation: ordinal(journal.generation, "generation"),
		input: versions(journal.input, "input"),
		reads,
		writes: stagedWrites(journal.writes),
		result: decodeCoreFunctionRecord(result),
		metadataUnchanged: flag(journal.metadataUnchanged, "metadata"),
		...(journal.ownWitness === undefined
			? {}
			: { ownWitness: ownWitness(journal.ownWitness) }),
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
