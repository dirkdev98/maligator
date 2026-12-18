import { createHash } from "node:crypto";
import {
	CORE_SYMBOLIC_FUNCTION_RECORD_SCHEMA_VERSION,
	decodeCoreFunctionRecord,
	decodeCoreSymbolicRecordEnvelope,
	encodeCoreFunctionRecord,
	encodeCoreSymbolicRecordEnvelope,
} from "./core-function-record-codec.ts";
import { mapCoreFunctionRecordReferences } from "./core-function-record-references.ts";
import type { CoreRecordReferenceKind } from "./core-function-record-references.ts";
import {
	CoreSymbolicReferenceError,
	referenceIndex,
	rejectCoreRecordReference,
} from "./core-function-record-symbols.ts";
import type {
	CoreFunctionRecordSymbols,
	CoreSymbolicRecordRejection,
} from "./core-function-record-symbols.ts";
import { checkCoreFunctionRecordExtents } from "./core-function-record.ts";
import type { CoreFunctionRecord } from "./core-function-record.ts";

type Reference = readonly [kind: CoreRecordReferenceKind, key: string];

const REFERENCE_KINDS = new Set<string>([
	"function",
	"string",
	"bigint",
	"template",
	"global",
	"capture-owner",
	"captured-binding",
	"shape",
	"source-position",
	"source-call",
	"commonjs-module",
]);

const INITIAL_VERSIONS: CoreFunctionRecord["versions"] = {
	body: 0,
	cfg: 0,
	exceptionFlow: 0,
	calls: 0,
	memoryEffects: 0,
	facts: 0,
	normalResults: 0,
	representations: 0,
	specializationInputs: 0,
};

export interface CoreFunctionRecordRevisionInputs {
	readonly optionsFingerprint: string;
	readonly environmentFingerprint: string;
}

export type CoreSymbolicRecordEncoding =
	| {
			readonly kind: "encoded";
			readonly origin: string;
			readonly revision: string;
			readonly bytes: Uint8Array;
	  }
	| CoreSymbolicRecordRejection;

export type CoreSymbolicRecordRestore =
	| {
			readonly kind: "restored";
			readonly origin: string;
			readonly revision: string;
			readonly record: CoreFunctionRecord;
	  }
	| CoreSymbolicRecordRejection;

function recordRevision(
	inputs: CoreFunctionRecordRevisionInputs,
	dictionary: string,
	body: Uint8Array,
): string {
	const identity = JSON.stringify([
		CORE_SYMBOLIC_FUNCTION_RECORD_SCHEMA_VERSION,
		inputs.optionsFingerprint,
		inputs.environmentFingerprint,
		dictionary,
	]);
	return createHash("sha256").update(identity).update(body).digest("hex");
}

function readDictionary(text: string): ReadonlyArray<Reference> {
	const entries: unknown = JSON.parse(text);
	if (!Array.isArray(entries))
		rejectCoreRecordReference("record", "symbols", "invalid-dictionary");
	const seen = new Set<string>();
	for (let index = 0; index < entries.length; index++) {
		const entry: unknown = entries[index];
		if (
			!Array.isArray(entry) ||
			entry.length !== 2 ||
			typeof entry[0] !== "string" ||
			!REFERENCE_KINDS.has(entry[0]) ||
			typeof entry[1] !== "string"
		)
			rejectCoreRecordReference("record", `symbols[${index}]`, "invalid-symbol");
		const key = JSON.stringify(entry);
		if (seen.has(key))
			rejectCoreRecordReference("record", `symbols[${index}]`, "duplicate-symbol");
		seen.add(key);
	}
	return entries as ReadonlyArray<Reference>;
}

/** Encode the post-construction body against a producing program's symbol namespace. */
export function encodeCoreSymbolicFunctionRecord(
	program: CoreFunctionRecordSymbols,
	record: CoreFunctionRecord,
	revisionInputs: CoreFunctionRecordRevisionInputs,
): CoreSymbolicRecordEncoding {
	try {
		program.assertCurrent();
		checkCoreFunctionRecordExtents(record);
		if (record.generation !== program.program.generation)
			rejectCoreRecordReference("record", "generation", "wrong-program-generation");

		const dictionary: Array<Reference> = [];
		const interned = new Map<CoreRecordReferenceKind, Map<string, number>>();
		const encoded = new Map<string, number>();
		const use = (kind: CoreRecordReferenceKind, key: string): number => {
			let byKey = interned.get(kind);
			if (byKey === undefined) interned.set(kind, (byKey = new Map<string, number>()));
			let index = byKey.get(key);
			if (index === undefined) {
				index = dictionary.length;
				dictionary.push([kind, key]);
				byKey.set(key, index);
			}
			return index;
		};
		const symbolic = mapCoreFunctionRecordReferences(record, {
			restoring: false,
			map(kind, value, field, owner) {
				const index = referenceIndex(kind, value, field);
				const lookup = `${kind}:${owner ?? ""}:${index}`;
				let slot = encoded.get(lookup);
				if (slot === undefined) {
					const key = program.key(kind, index, field, owner);
					slot = use(kind, key);
					if (kind !== "string" || key !== "-") encoded.set(lookup, slot);
				}
				return slot;
			},
			shape(fn, instruction, field) {
				const id = referenceIndex("shape", fn, `${field}.shapeFunctionIndex`);
				const local = referenceIndex("shape", instruction, `${field}.shapeInstruction`);
				return [use("shape", program.shapeKey(id, local, field)), 0];
			},
			reject: rejectCoreRecordReference,
		});
		const { sourceOrigin: _origin, ...metadata } = symbolic.metadata;
		const body = encodeCoreFunctionRecord({
			...symbolic,
			generation: 0,
			versions: INITIAL_VERSIONS,
			featureVersion: 0,
			liveUseVisits: 0,
			deadUseSkips: 0,
			trackUseTraversal: false,
			metadata: { ...metadata, sourcePath: "" },
		});
		const symbols = JSON.stringify(dictionary);
		const revision = recordRevision(revisionInputs, symbols, body);
		return {
			kind: "encoded",
			origin: dictionary[symbolic.function]![1],
			revision,
			bytes: encodeCoreSymbolicRecordEnvelope({ symbols, body, revision, state: record }),
		};
	} catch (error) {
		return rejectedRecord(error);
	}
}

/**
 * Rebuild a checked dense record in the current generation. A caller authorizing reuse
 * supplies the expected revision computed from the current input.
 */
export function restoreCoreSymbolicFunctionRecord(
	program: CoreFunctionRecordSymbols,
	bytes: Uint8Array,
	revisionInputs: CoreFunctionRecordRevisionInputs,
	expectedRevision?: string,
): CoreSymbolicRecordRestore {
	try {
		program.assertCurrent();
		const envelope = decodeCoreSymbolicRecordEnvelope(bytes);
		const revision = recordRevision(revisionInputs, envelope.symbols, envelope.body);
		if (
			envelope.revision !== revision ||
			(expectedRevision !== undefined && expectedRevision !== revision)
		)
			rejectCoreRecordReference("revision", "revision", "revision-mismatch");
		const dictionary = readDictionary(envelope.symbols);
		const record = decodeCoreFunctionRecord(envelope.body);
		if (
			record.generation !== 0 ||
			record.featureVersion !== 0 ||
			record.liveUseVisits !== 0 ||
			record.deadUseSkips !== 0 ||
			record.trackUseTraversal ||
			Object.values(record.versions).some((version) => version !== 0) ||
			record.metadata.sourcePath !== "" ||
			record.metadata.sourceOrigin !== undefined
		)
			rejectCoreRecordReference("record", "body", "unrelocated-record-state");

		const used = new Set<number>();
		const restored = new Map<number, number>();
		const get = (
			kind: CoreRecordReferenceKind,
			value: unknown,
			field: string,
		): string => {
			const slot = referenceIndex(kind, value, field);
			const entry = dictionary[slot];
			if (entry?.[0] !== kind)
				rejectCoreRecordReference(kind, field, "invalid-symbol-reference", slot);
			used.add(slot);
			return entry[1];
		};
		const dense = mapCoreFunctionRecordReferences(record, {
			restoring: true,
			map(kind, value, field, owner) {
				const key = get(kind, value, field);
				const slot = value as number;
				// Bindings must agree with the owner at every use of a dictionary entry.
				if (kind === "captured-binding" || key === "-")
					return program.index(kind, key, field, owner);
				let index = restored.get(slot);
				if (index === undefined) {
					index = program.index(kind, key, field, owner);
					restored.set(slot, index);
				}
				return index;
			},
			shape(fn, instruction, field) {
				if (instruction !== 0)
					rejectCoreRecordReference("shape", field, "unrelocated-shape-instruction");
				return program.resolveShape(get("shape", fn, field), field);
			},
			reject: rejectCoreRecordReference,
		});
		if (used.size !== dictionary.length)
			rejectCoreRecordReference("record", "symbols", "unused-symbol");
		const current = program.program.function(dense.function).metadata;
		if (current.capturedCount !== dense.metadata.capturedCount)
			rejectCoreRecordReference(
				"captured-binding",
				"metadata.capturedCount",
				"changed-capture-layout",
			);
		const rebuilt = {
			...dense,
			...envelope.state,
			generation: program.program.generation,
			metadata: {
				...dense.metadata,
				sourcePath: current.sourcePath,
				...(current.sourceOrigin === undefined
					? {}
					: { sourceOrigin: current.sourceOrigin }),
			},
		};
		checkCoreFunctionRecordExtents(rebuilt);
		return {
			kind: "restored",
			origin: dictionary[record.function]![1],
			revision,
			record: rebuilt,
		};
	} catch (error) {
		return rejectedRecord(error);
	}
}

function rejectedRecord(error: unknown): CoreSymbolicRecordRejection {
	if (error instanceof CoreSymbolicReferenceError) return error.rejection;
	return {
		kind: "rejected",
		reference: "record",
		field: "body",
		reason: error instanceof Error ? error.message : "invalid-record",
	};
}
