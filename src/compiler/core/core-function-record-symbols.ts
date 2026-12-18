import { hash } from "node:crypto";
import { sourceLineOffsets } from "../frontend/source-function-origins.ts";
import type {
	SourceRecordOrigin,
	SourceRecordReferences,
} from "../frontend/source-function-origins.ts";
import { scanLiteralTemplateSegment } from "../shared/literal-template-data.ts";
import { coreFunctionDerivations } from "./core-function-derivations.ts";
import type { CoreFunctionDerivation } from "./core-function-derivations.ts";
import type { CoreRecordReferenceKind } from "./core-function-record-references.ts";
import { coreFunctionId, coreInstructionId } from "./core-ir.ts";
import type { CoreFunctionId } from "./core-ir.ts";
import type { CoreProgram, CoreSourcePosition } from "./core-store.ts";

type KnownOrigin = Extract<SourceRecordOrigin, { status: "known" }>;

export interface CoreSymbolicRecordRejection {
	readonly kind: "rejected";
	readonly reference: CoreRecordReferenceKind | "fact" | "record" | "revision";
	readonly field: string;
	readonly reason: string;
	readonly symbol?: string | number;
}

export class CoreSymbolicReferenceError extends Error {
	readonly rejection: CoreSymbolicRecordRejection;

	constructor(rejection: CoreSymbolicRecordRejection) {
		super(`${rejection.field}: ${rejection.reason}`);
		this.rejection = rejection;
	}
}

export function rejectCoreRecordReference(
	reference: CoreSymbolicRecordRejection["reference"],
	field: string,
	reason: string,
	symbol?: string | number,
): never {
	throw new CoreSymbolicReferenceError({
		kind: "rejected",
		reference,
		field,
		reason,
		...(symbol === undefined ? {} : { symbol }),
	});
}

function indexIsValid(value: unknown): value is number {
	return (
		typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0)
	);
}

export function referenceIndex(
	kind: CoreRecordReferenceKind,
	value: unknown,
	field: string,
): number {
	if (!indexIsValid(value)) rejectCoreRecordReference(kind, field, "invalid-index");
	return value;
}

function parseReference(
	kind: CoreRecordReferenceKind,
	key: string,
	field: string,
): unknown {
	try {
		return JSON.parse(key) as unknown;
	} catch {
		rejectCoreRecordReference(kind, field, "invalid-symbol-key", key);
	}
}

class ReferenceNames {
	readonly #byKey = new Map<string, number | string>();
	readonly #byIndex: ReadonlyMap<number, string>;
	readonly #kind: CoreRecordReferenceKind;

	constructor(kind: CoreRecordReferenceKind, byIndex: ReadonlyMap<number, string>) {
		this.#kind = kind;
		this.#byIndex = byIndex;
		for (const [id, key] of byIndex) {
			this.#byKey.set(key, this.#byKey.has(key) ? "ambiguous-reference" : id);
		}
	}

	block(key: string, reason: string): void {
		this.#byKey.set(key, reason);
	}

	resolves(index: number): boolean {
		const key = this.#byIndex.get(index);
		return key !== undefined && this.#byKey.get(key) === index;
	}

	key(index: number, field: string): string {
		const key = this.#byIndex.get(index);
		if (key === undefined)
			rejectCoreRecordReference(this.#kind, field, "unknown-reference", index);
		this.index(key, field);
		return key;
	}

	index(key: string, field: string): number {
		const entry = this.#byKey.get(key);
		if (typeof entry !== "number")
			rejectCoreRecordReference(this.#kind, field, entry ?? "missing-reference", key);
		return entry;
	}
}

/**
 * An offset into the declaration of the record's function or of an inlined one
 * named by its origin. A constructor inlines its class's field initializers, so
 * its frame can instead count from the start of a field named by its key, which
 * edits elsewhere in the class leave in place.
 */
type PositionFrame =
	| number
	| readonly [offset: number, origin: string]
	| readonly [offset: number, origin: string | null, field: string];

function positionKey(position: CoreSourcePosition): string {
	return JSON.stringify([
		position.line,
		position.column,
		position.inlinedFunctionIndex ?? null,
		position.callerPosId ?? null,
	]);
}

function positionFrames(key: string, field: string): ReadonlyArray<PositionFrame> {
	const frames = parseReference("source-position", key, field);
	if (!Array.isArray(frames) || frames.length === 0 || frames.length > 256)
		rejectCoreRecordReference("source-position", field, "invalid-position-chain", key);
	for (const frame of frames as ReadonlyArray<unknown>) {
		if (indexIsValid(frame) && frame >= 0) continue;
		if (
			!Array.isArray(frame) ||
			!indexIsValid(frame[0]) ||
			frame[0] < 0 ||
			!(
				(frame.length === 2 && typeof frame[1] === "string") ||
				(frame.length === 3 &&
					(frame[1] === null || typeof frame[1] === "string") &&
					typeof frame[2] === "string")
			)
		)
			rejectCoreRecordReference("source-position", field, "invalid-position-frame", key);
	}
	return frames as ReadonlyArray<PositionFrame>;
}

function wordsKey(
	program: CoreProgram,
	offset: number,
): { readonly end: number; readonly key: string } {
	const table = program.literalTemplateData;
	const segment = scanLiteralTemplateSegment(table, offset, "Core record template");
	const words: Array<number | string> = table.slice(offset, segment.endOffset);
	for (const reference of segment.stringReferences) {
		if (program.stringConstants[reference.index] === undefined)
			rejectCoreRecordReference(
				"template",
				`literalTemplateData[${reference.position}]`,
				"unknown-string-word",
				reference.index,
			);
		words[reference.position - offset] =
			`s:${program.stringConstantText(reference.index)}`;
	}
	for (const reference of segment.bigintReferences) {
		const value = program.bigintConstants[reference.index];
		if (value === undefined)
			rejectCoreRecordReference(
				"template",
				`literalTemplateData[${reference.position}]`,
				"unknown-bigint-word",
				reference.index,
			);
		words[reference.position - offset] = `b:${String(value)}`;
	}
	return { end: segment.endOffset, key: JSON.stringify(words) };
}

/**
 * An optimizer-created function's origin: its target's declaration, keyed by the
 * target's origin and the derivation. A lifted helper's trailing parameters are named
 * by the bindings they carry, in order, so a changed capture ABI names another helper.
 */
function derivedOrigin(
	derivation: CoreFunctionDerivation,
	references: SourceRecordReferences,
): SourceRecordOrigin {
	const target = references.functions.get(derivation.target);
	if (target?.status !== "known")
		return { status: "unknown", reason: target?.reason ?? "unmapped-owner" };
	const owner = references.functions.get(derivation.owner);
	const bindings = references.captured.get(derivation.owner);
	const names = derivation.slots.map((slot) => bindings?.get(slot));
	if (
		owner?.status !== "known" ||
		names.some(
			(name) =>
				name === undefined ||
				[...bindings!.values()].filter((other) => other === name).length !== 1,
		)
	)
		return { status: "unknown", reason: "unsymbolic-derivation" };
	return {
		status: "known",
		key: JSON.stringify(["derived", derivation.kind, target.key, owner.key, names]),
		contents: target.contents,
		start: target.start,
		end: target.end,
		...(target.fields === undefined ? {} : { fields: target.fields }),
	};
}

/** A read-only view over the program's tables at a single compilation boundary. */
export class CoreFunctionRecordSymbols {
	readonly program: CoreProgram;
	readonly #generation: number;
	readonly #dataEpoch: number;
	readonly #dataVersion: number;
	readonly #positionVersion: number;
	readonly #functionVersion: number;
	readonly #references: SourceRecordReferences;
	readonly #derived = new Map<number, SourceRecordOrigin>();
	readonly #functions: ReferenceNames;
	readonly #globals: ReferenceNames;
	readonly #calls: ReferenceNames;
	readonly #scopes: ReferenceNames;
	readonly #commonJS: ReferenceNames;
	readonly #captured = new Map<number, ReferenceNames>();
	readonly #sourceLines = new Map<string, ReadonlyArray<number>>();
	readonly #sourceDigests = new Map<number, string>();
	#positions: ReferenceNames | undefined;
	#templates: ReferenceNames | undefined;

	constructor(program: CoreProgram, references: SourceRecordReferences) {
		this.program = program;
		this.#generation = program.generation;
		this.#dataEpoch = program.dataEpoch;
		this.#dataVersion = program.programVersion("data");
		this.#positionVersion = program.programVersion("sourcePositions");
		this.#functionVersion = program.programVersion("functions");
		this.#references = references;
		const derivations = coreFunctionDerivations(program);
		const functions = new Map<number, string>();
		for (const id of program.functionIds()) {
			const derivation = derivations.get(id);
			if (derivation !== undefined)
				this.#derived.set(id, derivedOrigin(derivation, references));
			const origin = references.functions.get(id) ?? this.#derived.get(id);
			if (origin?.status === "known") functions.set(id, origin.key);
		}
		this.#functions = new ReferenceNames("function", functions);
		for (const origin of references.functions.values()) {
			if (origin.status === "unknown" && origin.key !== undefined)
				this.#functions.block(origin.key, origin.reason);
			// A record saved before a sibling took the same role names neither sibling.
			else if (origin.status === "known" && origin.ambiguousKey !== undefined)
				this.#functions.block(origin.ambiguousKey, "ambiguous-origin");
		}
		// A unique derived key over an ambiguous target or owner would let the record of
		// one declaration's helper restore onto another's.
		for (const [id, origin] of this.#derived) {
			const derivation = derivations.get(coreFunctionId(id))!;
			if (
				origin.status === "known" &&
				!(
					this.#functions.resolves(derivation.target) &&
					this.#functions.resolves(derivation.owner)
				)
			)
				this.#functions.block(origin.key, "ambiguous-derivation");
		}
		this.#globals = new ReferenceNames("global", references.globals);
		this.#calls = new ReferenceNames("source-call", references.calls);
		this.#scopes = new ReferenceNames("capture-owner", references.captureScopes);
		this.#commonJS = new ReferenceNames("commonjs-module", references.commonJSModules);
	}

	assertCurrent(): void {
		const program = this.program;
		if (
			program.generation !== this.#generation ||
			program.dataEpoch !== this.#dataEpoch ||
			program.programVersion("data") !== this.#dataVersion ||
			program.programVersion("sourcePositions") !== this.#positionVersion ||
			program.programVersion("functions") !== this.#functionVersion
		)
			rejectCoreRecordReference("record", "program", "changed-symbol-namespace");
	}

	functionOrigin(id: number, field: string): KnownOrigin {
		const origin = this.#references.functions.get(id) ?? this.#derived.get(id);
		if (origin?.status !== "known")
			rejectCoreRecordReference(
				"function",
				field,
				origin?.reason ?? "unmapped-owner",
				id,
			);
		this.#functions.key(id, field);
		return origin;
	}

	#lines(source: string): ReadonlyArray<number> {
		let starts = this.#sourceLines.get(source);
		if (starts === undefined) {
			starts = sourceLineOffsets(source);
			this.#sourceLines.set(source, starts);
		}
		return starts;
	}

	#positionIndex(): ReferenceNames {
		if (this.#positions !== undefined) return this.#positions;
		const names = new Map<number, string>();
		for (let index = 0; index < this.program.sourcePositionCount; index++) {
			const current = this.program.sourcePositionAt(index);
			if (current !== undefined) names.set(index, positionKey(current));
		}
		return (this.#positions = new ReferenceNames("source-position", names));
	}

	#positionSymbol(index: number, root: number, field: string): string {
		// An un-inlined position is shared by functions at the same line and column.
		// Its declaration-relative span therefore depends on the record that names it.
		const frames: Array<PositionFrame> = [];
		let current: number | undefined = index;
		while (current !== undefined) {
			if (frames.length === 256)
				rejectCoreRecordReference(
					"source-position",
					field,
					"invalid-position-chain",
					index,
				);
			const position = this.program.sourcePositionAt(current);
			if (position === undefined)
				rejectCoreRecordReference("source-position", field, "unknown-position", current);
			this.#positionIndex().key(current, field);
			const owner = this.functionOrigin(position.inlinedFunctionIndex ?? root, field);
			const starts = this.#lines(owner.contents);
			const start = starts[position.line - 1];
			const end = starts[position.line] ?? owner.contents.length + 1;
			const offset = start === undefined ? -1 : start + position.column;
			const own = offset >= owner.start && offset <= owner.end;
			let anchor: readonly [key: string, start: number] | undefined;
			if (!own)
				for (const [key, span] of owner.fields ?? [])
					if (offset >= span[0] && offset <= span[1]) anchor = [key, span[0]];
			if (
				start === undefined ||
				!indexIsValid(position.column) ||
				position.column < 0 ||
				offset >= end ||
				(!own && anchor === undefined)
			)
				rejectCoreRecordReference(
					"source-position",
					field,
					"outside-declaration",
					current,
				);
			if (
				position.inlinedFunctionIndex === undefined &&
				position.callerPosId !== undefined
			)
				rejectCoreRecordReference("source-position", field, "invalid-caller", current);
			const inlined = position.inlinedFunctionIndex !== undefined;
			if (own) {
				const relative = offset - owner.start;
				frames.push(inlined ? [relative, owner.key] : relative);
			} else frames.push([offset - anchor![1], inlined ? owner.key : null, anchor![0]]);
			current = position.callerPosId;
		}
		return JSON.stringify(frames);
	}

	#resolvePosition(key: string, root: number, field: string): number {
		const frames = positionFrames(key, field);
		let callerPosId: number | undefined;
		for (let index = frames.length - 1; index >= 0; index--) {
			const frame = frames[index]!;
			const origin = typeof frame === "number" ? null : frame[1];
			const inlined = origin !== null;
			const offset = typeof frame === "number" ? frame : frame[0];
			const id = inlined ? this.#functions.index(origin, field) : root;
			if (!inlined && callerPosId !== undefined)
				rejectCoreRecordReference("source-position", field, "invalid-caller", key);
			const declaration = this.functionOrigin(id, field);
			const span =
				typeof frame !== "number" && frame.length === 3
					? declaration.fields?.get(frame[2])
					: [declaration.start, declaration.end];
			const absolute = span === undefined ? -1 : span[0] + offset;
			if (span === undefined || absolute > span[1])
				rejectCoreRecordReference("source-position", field, "outside-declaration", key);
			const starts = this.#lines(declaration.contents);
			let first = 0;
			let last = starts.length;
			while (first + 1 < last) {
				const middle = first + Math.floor((last - first) / 2);
				if (starts[middle]! <= absolute) first = middle;
				else last = middle;
			}
			const dense = positionKey({
				line: first + 1,
				column: absolute - starts[first]!,
				inlinedFunctionIndex: inlined ? id : undefined,
				callerPosId,
			});
			callerPosId = this.#positionIndex().index(dense, field);
		}
		return callerPosId!;
	}

	#templateNames(): ReferenceNames {
		if (this.#templates !== undefined) return this.#templates;
		const names = new Map<number, string>();
		let offset = 0;
		while (offset < this.program.literalTemplateData.length) {
			const { key, end } = wordsKey(this.program, offset);
			names.set(offset, key);
			offset = end;
		}
		return (this.#templates = new ReferenceNames("template", names));
	}

	#captureOwnerKey(owner: number, field: string): string {
		return JSON.stringify(
			owner < 0
				? ["scope", this.#scopes.key(owner, field)]
				: ["function", this.functionOrigin(owner, field).key],
		);
	}

	#resolveCaptureOwner(key: string, field: string): number {
		const parsed = parseReference("capture-owner", key, field);
		if (
			!Array.isArray(parsed) ||
			parsed.length !== 2 ||
			(parsed[0] !== "scope" && parsed[0] !== "function") ||
			typeof parsed[1] !== "string"
		)
			rejectCoreRecordReference("capture-owner", field, "invalid-capture-owner", key);
		return parsed[0] === "scope"
			? this.#scopes.index(parsed[1], field)
			: this.#functions.index(parsed[1], field);
	}

	#captureNames(owner: number): ReferenceNames {
		let names = this.#captured.get(owner);
		if (names === undefined) {
			names = new ReferenceNames(
				"captured-binding",
				this.#references.captured.get(owner) ?? new Map(),
			);
			this.#captured.set(owner, names);
		}
		return names;
	}

	#uniqueConstant(kind: "string" | "bigint", key: string, field: string): number {
		const first =
			kind === "string"
				? this.program.stringConstantSlot(key, "first")
				: this.program.bigintConstantSlot(key, "first");
		if (first === undefined)
			rejectCoreRecordReference(kind, field, "missing-reference", key);
		const last =
			kind === "string"
				? this.program.stringConstantSlot(key, "last")
				: this.program.bigintConstantSlot(key, "last");
		if (first !== last)
			rejectCoreRecordReference(kind, field, "ambiguous-reference", key);
		return first;
	}

	key(
		kind: CoreRecordReferenceKind,
		index: number,
		field: string,
		owner?: number,
	): string {
		switch (kind) {
			case "function":
				return this.functionOrigin(index, field).key;
			case "capture-owner":
				return this.#captureOwnerKey(index, field);
			case "captured-binding": {
				const name = this.#captureNames(owner!).key(index, field);
				return JSON.stringify([this.#captureOwnerKey(owner!, field), name]);
			}
			case "global":
				if (index < 0 || index >= this.program.globalCount)
					rejectCoreRecordReference(kind, field, "invalid-global-slot", index);
				return this.#globals.key(index, field);
			case "source-call":
				return this.#calls.key(index, field);
			case "commonjs-module":
				return this.#commonJS.key(index, field);
			case "template":
				return this.#templateNames().key(index, field);
			case "source-position":
				return this.#positionSymbol(index, owner!, field);
			case "string":
			case "bigint": {
				if (
					kind === "string" &&
					field === "metadata.nameStringIndex" &&
					index === 0 &&
					this.program.stringConstants.length === 0
				)
					return "-";
				const entry =
					kind === "string"
						? this.program.stringConstants[index]
						: this.program.bigintConstants[index];
				if (entry === undefined)
					rejectCoreRecordReference(kind, field, "unknown-reference", index);
				const key =
					kind === "string" ? this.program.stringConstantText(index) : String(entry);
				this.#uniqueConstant(kind, key, field);
				return `=${key}`;
			}
			case "shape":
				rejectCoreRecordReference(kind, field, "missing-shape-instruction");
		}
	}

	index(
		kind: CoreRecordReferenceKind,
		key: string,
		field: string,
		owner?: number,
	): number {
		switch (kind) {
			case "function":
				return this.#functions.index(key, field);
			case "capture-owner":
				return this.#resolveCaptureOwner(key, field);
			case "captured-binding": {
				const parsed = parseReference("captured-binding", key, field);
				if (
					!Array.isArray(parsed) ||
					parsed.length !== 2 ||
					typeof parsed[0] !== "string" ||
					typeof parsed[1] !== "string"
				)
					rejectCoreRecordReference(kind, field, "invalid-binding", key);
				if (this.#resolveCaptureOwner(parsed[0], field) !== owner)
					rejectCoreRecordReference(kind, field, "wrong-binding-owner", key);
				const slot = this.#captureNames(owner).index(parsed[1], field);
				if (
					owner >= 0 &&
					slot >= this.program.function(coreFunctionId(owner)).metadata.capturedCount
				)
					rejectCoreRecordReference(kind, field, "invalid-captured-slot", slot);
				return slot;
			}
			case "global": {
				const slot = this.#globals.index(key, field);
				if (slot < 0 || slot >= this.program.globalCount)
					rejectCoreRecordReference(kind, field, "invalid-global-slot", slot);
				return slot;
			}
			case "source-call":
				return this.#calls.index(key, field);
			case "commonjs-module":
				return this.#commonJS.index(key, field);
			case "template":
				return this.#templateNames().index(key, field);
			case "source-position":
				return this.#resolvePosition(key, owner!, field);
			case "string":
			case "bigint":
				if (
					key === "-" &&
					kind === "string" &&
					field === "metadata.nameStringIndex" &&
					this.program.stringConstants.length === 0
				)
					return 0;
				if (!key.startsWith("="))
					rejectCoreRecordReference(kind, field, "invalid-constant-key", key);
				return this.#uniqueConstant(kind, key.slice(1), field);
			case "shape":
				rejectCoreRecordReference(kind, field, "missing-shape-instruction");
		}
	}

	shapeKey(id: number, instruction: number, field: string): string {
		const origin = this.functionOrigin(id, field);
		let digest = this.#sourceDigests.get(id);
		if (digest === undefined) {
			digest = hash(
				"sha256",
				JSON.stringify(origin.contents.slice(origin.start, origin.end)),
				"hex",
			);
			this.#sourceDigests.set(id, digest);
		}
		let opcode: number;
		try {
			opcode = this.program
				.function(coreFunctionId(id))
				.instructionCode(coreInstructionId(instruction));
		} catch {
			rejectCoreRecordReference("shape", field, "missing-shape-instruction", instruction);
		}
		return JSON.stringify([origin.key, digest, instruction, opcode]);
	}

	resolveShape(key: string, field: string): readonly [CoreFunctionId, number] {
		const parsed = parseReference("shape", key, field);
		if (
			!Array.isArray(parsed) ||
			parsed.length !== 4 ||
			typeof parsed[0] !== "string" ||
			!indexIsValid(parsed[2]) ||
			parsed[2] < 0
		)
			rejectCoreRecordReference("shape", field, "invalid-shape", key);
		const id = coreFunctionId(this.#functions.index(parsed[0], field));
		if (this.shapeKey(id, parsed[2], field) !== key)
			rejectCoreRecordReference("shape", field, "changed-shape-owner", key);
		return [id, parsed[2]];
	}
}
