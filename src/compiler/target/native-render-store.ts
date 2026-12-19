import { scanLiteralTemplateSegment } from "../shared/literal-template-data.ts";
import { fitNativeRender, nativeRenderReads } from "./native-render-job.ts";
import type {
	NativeCompilationAvailability,
	NativeFastTryReads,
	NativeRenderJob,
	NativeRenderResult,
	NativeRenderTables,
} from "./native-render-job.ts";
import type { NativeDirectEntryPlan, NativeFunctionPlan } from "./program-image.ts";
import type {
	CompiledFunction,
	NativeDirectClosureEnvironment,
	NativeLinkSlot,
} from "./render-native-c.ts";

/**
 * Rendered C kept across builds by native function key, so a function whose key
 * recurs skips rendering. A record holds no build's numbering: link slots name
 * strings, bigints and templates by content and globals by binding key, and every
 * function the render read about is named by its symbol stem and its identity.
 * Restoring rebuilds the link table under the current numbering after the record's
 * reads (availability, reference lists, cross-function tables, and the entry plans
 * and closure environments of the functions it calls) recur in this build.
 *
 * The rendered C spells other functions by stem, but a stem numbers functions of one
 * name per file in order, so an edit can hand it to another function. A named
 * function must therefore keep both its stem and its identity, the lanes keys hash
 * references to it by. Its key may change: what a render reads about it is in the
 * reads above, so a caller restores after a callee's body changes as long as
 * everything it read about the callee recurs. The 64-bit key never admits a record
 * alone: the function's own stem and the shape of its native plan must recur too.
 * Records hold one compiler build's output, so the store's owner keys the store by
 * compiler identity.
 */
export interface NativeRenderStore {
	/** Native function key by image function index; undefined for unkeyed functions. */
	readonly keys: ReadonlyArray<string | undefined>;
	/** Each image function's identity as other functions' keys name it. */
	readonly identities: ReadonlyArray<string | undefined>;
	/** Binding key by global slot, the identity link slots name globals by. */
	readonly globals: ReadonlyMap<number, string>;
	get(key: string): NativeRenderRecord | undefined;
	set(key: string, record: NativeRenderRecord): void;
	/** Called after each emission attempt. */
	report?(counts: NativeRenderStoreCounts): void;
}

export interface NativeRenderStoreCounts {
	/** Accepted renders that came from the store. */
	readonly restored: number;
	/** Keyed functions without a record under their key. */
	readonly missing: number;
	/**
	 * Records that failed verification, by reason; `availability` counts records whose
	 * availability reads never held, so the function rendered.
	 */
	readonly rejected: ReadonlyMap<string, number>;
	readonly written: number;
	/** Renders that name something without a stable identity, by reason. */
	readonly unstorable: ReadonlyMap<string, number>;
}

/** A link slot by what it names; functions by their index in the record's table. */
export type NativeStoredLinkSlot =
	| { readonly base: "function_base"; readonly function: number }
	| {
			readonly base:
				| "string_base"
				| "global_base"
				| "bigint_base"
				| "literal_template_base";
			readonly identity: string;
	  };

type StoredLinks<
	T extends { readonly link?: unknown; readonly directEntryCalls: unknown },
> = Omit<T, "link" | "directEntryCalls"> & {
	readonly link?: ReadonlyArray<NativeStoredLinkSlot>;
	/** Direct-entry targets by instruction, as record functions. */
	readonly directEntryCalls: ReadonlyMap<number, ReadonlySet<number>>;
};

export type NativeStoredRender = Omit<StoredLinks<CompiledFunction>, "directEntries"> & {
	readonly directEntries: ReadonlyArray<
		StoredLinks<CompiledFunction["directEntries"][number]>
	>;
};

/** One cross-function table read: its table, record function, entry id and answer. */
export type NativeStoredTableRead = readonly [
	table: number,
	fn: number,
	entry: number,
	answer: string,
];

export interface NativeRenderRecord {
	/** Emission settings and program-wide tables every render reads. */
	readonly context: string;
	/** Digest of the plan's opcode stream, checked beside the key. */
	readonly shape: string;
	/** Stem and identity of each function the render named, by record function number. */
	readonly functions: ReadonlyArray<readonly [stem: string, identity: string]>;
	readonly self: number;
	readonly raw: NativeStoredRender | null;
	readonly reads: string;
	readonly lookups: ReadonlyArray<
		readonly [fn: number, requirement: "all" | "undefined"]
	>;
	/** The render's reference lists, which give `reads` its positions. */
	readonly references: string;
	/** Digest of the referenced entry plans and closure environments, by identity. */
	readonly callees: string;
	readonly tables: ReadonlyArray<NativeStoredTableRead>;
}

const STRICT = 0;
const MODULE_WRAPPER = 1;
const ELIDABLE_CLOSURE = 2;
const SEEDED_HAS = 3;
const SEEDED_GET = 4;
const CALLBACK_ENTRY = 5;
const SORT_KERNEL_ENTRY = 6;
const REDUCTION_ENTRY = 7;
const STEM = 8;

type TableRead = readonly [table: number, fn: number, entry: number];

/**
 * The image's constant pools, whose entries link slots name by content, and the
 * plans of other functions a render reads beyond its availability reads.
 */
interface NativeRenderConstants {
	readonly strings: ReadonlyArray<ReadonlyArray<number>>;
	readonly bigints: ReadonlyArray<bigint>;
	readonly templates: ReadonlyArray<number>;
	/** Direct entry plans by `directCompiledEntryKey`. */
	readonly entries: ReadonlyMap<string, NativeDirectEntryPlan>;
	/** Direct closure environments by `nativeDirectClosureKey`. */
	readonly closures: ReadonlyMap<string, NativeDirectClosureEnvironment>;
}

interface VerifiedRender {
	readonly raw: CompiledFunction | null;
	readonly reads: string;
	readonly lookups: NativeFastTryReads | undefined;
}

/** Reads of cross-function tables, attributed to the function being rendered. */
class TableReads {
	current = -1;
	readonly byFunction = new Map<number, Map<number, TableRead>>();

	note(table: number, fn: number, entry = -1): void {
		if (this.current < 0) return;
		let reads = this.byFunction.get(this.current);
		if (reads === undefined)
			this.byFunction.set(this.current, (reads = new Map<number, TableRead>()));
		// Exact below 2^53: tables fit 4 bits, entry ids 20 and function indices 29.
		const id = (fn * 0x100000 + entry + 1) * 16 + table;
		if (!reads.has(id)) reads.set(id, [table, fn, entry]);
	}
}

class RecordedSet<T> extends Set<T> {
	readonly #note: (value: T) => void;

	constructor(values: Iterable<T>, note: (value: T) => void) {
		super(values);
		this.#note = note;
	}

	override has(value: T): boolean {
		this.#note(value);
		return super.has(value);
	}
}

class RecordedSeededSites extends Map<number, ReadonlySet<number>> {
	readonly #reads: TableReads;

	constructor(values: ReadonlyMap<number, ReadonlySet<number>>, reads: TableReads) {
		super(values);
		this.#reads = reads;
	}

	override has(fn: number): boolean {
		this.#reads.note(SEEDED_HAS, fn);
		return super.has(fn);
	}

	override get(fn: number): ReadonlySet<number> | undefined {
		this.#reads.note(SEEDED_GET, fn);
		return super.get(fn);
	}
}

function entryParts(entry: string): readonly [number, number] {
	const colon = entry.indexOf(":");
	return [Number(entry.slice(0, colon)), Number(entry.slice(colon + 1))];
}

function hashText(text: string): string {
	let a = 0x811c9dc5;
	let b = 0x01000193 ^ text.length;
	for (let index = 0; index < text.length; index++) {
		const unit = text.charCodeAt(index);
		a = Math.imul(a ^ unit, 0x01000193);
		b = Math.imul(b ^ unit, 0x5bd1e995) ^ (b >>> 15);
	}
	return `${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
}

/** Each opcode's hash, which records compare across processes. */
const OPCODE_HASHES = new Map<string, number>();

function opcodeHash(opcode: string): number {
	let hash = OPCODE_HASHES.get(opcode);
	if (hash === undefined) {
		hash = 0x811c9dc5;
		for (let index = 0; index < opcode.length; index++)
			hash = Math.imul(hash ^ opcode.charCodeAt(index), 0x01000193);
		OPCODE_HASHES.set(opcode, hash);
	}
	return hash;
}

/** Digest of the plan's opcode stream. */
function planShape(plan: NativeFunctionPlan): string {
	const instructions = plan.body.instructions;
	let a = Math.imul(instructions.length ^ 0x9e3779b9, 0x85ebca6b);
	let b = Math.imul(
		(plan.directEntries.length << 16) ^ plan.registerRepresentations.length,
		0xc2b2ae35,
	);
	for (const { opcode } of instructions) {
		const number = opcodeHash(opcode);
		a = Math.imul(a ^ number, 0x01000193);
		b = Math.imul(b ^ (number + 0x3c6ef372), 0x5bd1e995) ^ (b >>> 13);
	}
	return `${plan.mode}:${(a >>> 0).toString(16)}${(b >>> 0).toString(16)}`;
}

function unitsText(units: ReadonlyArray<number>): string {
	let text = "";
	for (let start = 0; start < units.length; start += 4096)
		text += String.fromCharCode(...units.slice(start, start + 4096));
	return text;
}

class Unstorable extends Error {}

/** Each table's answer for record function `fn`, under the current numbering. */
function tableAnswer(
	tables: NativeRenderTables,
	table: number,
	fn: number,
	entry: number,
): string {
	switch (table) {
		case STRICT:
			return tables.strictCompiledTargets.has(fn) ? "1" : "0";
		case MODULE_WRAPPER:
			return tables.moduleWrappers.has(fn) ? "1" : "0";
		case ELIDABLE_CLOSURE:
			return tables.elidableClosureTargets.has(fn) ? "1" : "0";
		case SEEDED_HAS:
			return tables.seededPropertySites.has(fn) ? "1" : "0";
		case SEEDED_GET: {
			const sites = tables.seededPropertySites.get(fn);
			return sites === undefined ? "-" : [...sites].sort((a, b) => a - b).join(",");
		}
		case CALLBACK_ENTRY:
			return tables.callbackEntries.has(`${fn}:${entry}`) ? "1" : "0";
		case SORT_KERNEL_ENTRY:
			return tables.sortKernelEntries.has(`${fn}:${entry}`) ? "1" : "0";
		case REDUCTION_ENTRY:
			return tables.reductionEntries.has(`${fn}:${entry}`) ? "1" : "0";
		default:
			return "";
	}
}

/**
 * One emission's use of a render store. It wraps the render tables so the owner's
 * renders record which cross-function facts they read, restores renders from
 * the store, and writes every render it recorded once an attempt settles.
 */
export class NativeRenderStoreSession {
	readonly #store: NativeRenderStore;
	readonly #base: NativeRenderTables;
	readonly #reads = new TableReads();
	readonly #context: string;
	readonly #stems: ReadonlyArray<string>;
	readonly #stemIndex = new Map<string, number>();
	readonly #strings: ReadonlyArray<ReadonlyArray<number>>;
	readonly #bigints: ReadonlyArray<bigint>;
	readonly #templates: ReadonlyArray<number>;
	readonly #entries: ReadonlyMap<string, NativeDirectEntryPlan>;
	readonly #closures: ReadonlyMap<string, NativeDirectClosureEnvironment>;
	/** Each entry plan's and closure environment's identity digest, by key. */
	readonly #calleeIdentities = new Map<string, string>();
	readonly #stringTexts: Array<string | undefined> = [];
	#stringIndex: Map<string, number> | undefined;
	#bigintIndex: Map<string, number> | undefined;
	#globalIndex: Map<string, number> | undefined;
	/** Each function's record once it verified, apart from its availability reads. */
	readonly #verified = new Map<number, VerifiedRender | null>();
	/** Results the owner's recording renderer produced, which may be written. */
	readonly #recorded = new WeakSet<NativeRenderResult>();
	readonly #restored = new WeakSet<NativeRenderResult>();
	readonly #written = new WeakSet<NativeRenderResult>();
	readonly tables: NativeRenderTables;
	#missing = 0;
	readonly #rejected = new Map<string, number>();
	readonly #unstorable = new Map<string, number>();

	constructor(
		store: NativeRenderStore,
		tables: NativeRenderTables,
		constants: NativeRenderConstants,
		context: string,
	) {
		const relocatable = tables.relocatable;
		if (relocatable === undefined || relocatable.relocation !== undefined)
			throw new Error("a native render store needs index-stable root emission");
		this.#store = store;
		this.#base = tables;
		this.#stems = relocatable.symbolStems;
		for (const [index, stem] of this.#stems.entries()) this.#stemIndex.set(stem, index);
		this.#strings = constants.strings;
		this.#bigints = constants.bigints;
		this.#templates = constants.templates;
		this.#entries = constants.entries;
		this.#closures = constants.closures;
		this.#context = hashText(
			JSON.stringify([
				context,
				tables.suffix,
				tables.linkage,
				tables.sourceBudget ?? null,
				tables.splitPolicy ?? null,
				tables.semanticProtectors,
			]),
		);
		const reads = this.#reads;
		const stems = this.#stems;
		const entryNote =
			(table: number) =>
			(entry: string): void => {
				const [fn, id] = entryParts(entry);
				reads.note(table, fn, id);
			};
		this.tables = {
			...tables,
			relocatable: {
				...relocatable,
				symbolStems: new Proxy(stems as Array<string>, {
					get(target, property, receiver) {
						if (typeof property === "string") {
							const index = Number(property);
							if (Number.isInteger(index) && index >= 0) reads.note(STEM, index);
						}
						return Reflect.get(target, property, receiver) as unknown;
					},
				}),
			},
			strictCompiledTargets: new RecordedSet(tables.strictCompiledTargets, (fn) =>
				reads.note(STRICT, fn),
			),
			moduleWrappers: new RecordedSet(tables.moduleWrappers, (fn) =>
				reads.note(MODULE_WRAPPER, fn),
			),
			elidableClosureTargets: new RecordedSet(tables.elidableClosureTargets, (fn) =>
				reads.note(ELIDABLE_CLOSURE, fn),
			),
			seededPropertySites: new RecordedSeededSites(tables.seededPropertySites, reads),
			callbackEntries: new RecordedSet(tables.callbackEntries, entryNote(CALLBACK_ENTRY)),
			sortKernelEntries: new RecordedSet(
				tables.sortKernelEntries,
				entryNote(SORT_KERNEL_ENTRY),
			),
			reductionEntries: new RecordedSet(
				tables.reductionEntries,
				entryNote(REDUCTION_ENTRY),
			),
		};
	}

	/**
	 * The owner's job, which restores a render from the store when the record verifies
	 * and its availability reads hold, and otherwise renders while recording. A record
	 * holds the build's final render, whose reads often match only once later passes
	 * admit its callees' fast paths, so every pass offers it again.
	 */
	job(
		render: NativeRenderJob,
		excludedSymbols: ReadonlySet<string> | undefined,
	): NativeRenderJob {
		return (functionIndex, availability) => {
			const restored = this.#restore(functionIndex, availability, excludedSymbols);
			if (restored !== undefined) return restored;
			const previous = this.#reads.current;
			this.#reads.current = functionIndex;
			try {
				const result = render(functionIndex, availability);
				this.#recorded.add(result);
				return result;
			} finally {
				this.#reads.current = previous;
			}
		};
	}

	/** Writes the accepted renders the owner recorded, then reports the counts. */
	settle(accepted: ReadonlyArray<NativeRenderResult | undefined>): void {
		let written = 0;
		let restored = 0;
		const rejected = new Map(this.#rejected);
		for (const result of accepted) {
			if (result === undefined) continue;
			if (this.#restored.has(result)) {
				restored++;
				continue;
			}
			const index = result.functionIndex;
			if (this.#verified.get(index))
				rejected.set("availability", (rejected.get("availability") ?? 0) + 1);
			const key = this.#store.keys[index];
			if (key === undefined || this.#written.has(result) || !this.#recorded.has(result))
				continue;
			this.#written.add(result);
			try {
				this.#store.set(key, this.#record(result));
				written++;
			} catch (error) {
				if (!(error instanceof Unstorable)) throw error;
				this.#unstorable.set(
					error.message,
					(this.#unstorable.get(error.message) ?? 0) + 1,
				);
			}
		}
		this.#store.report?.({
			restored,
			missing: this.#missing,
			rejected,
			written,
			unstorable: new Map(this.#unstorable),
		});
	}

	#reject(reason: string): undefined {
		this.#rejected.set(reason, (this.#rejected.get(reason) ?? 0) + 1);
		return undefined;
	}

	#restore(
		functionIndex: number,
		availability: NativeCompilationAvailability,
		excludedSymbols: ReadonlySet<string> | undefined,
	): NativeRenderResult | undefined {
		let verified = this.#verified.get(functionIndex);
		if (verified === undefined) {
			verified = this.#verify(functionIndex) ?? null;
			this.#verified.set(functionIndex, verified);
		}
		if (
			verified === null ||
			verified.reads !==
				nativeRenderReads(this.#base, functionIndex, availability, verified.lookups)
		)
			return undefined;
		const emitted = fitNativeRender(this.#base, verified.raw, excludedSymbols);
		const result: NativeRenderResult = {
			functionIndex,
			raw: verified.raw,
			emitted,
			reads: verified.reads,
			lookups: verified.lookups,
			proof:
				emitted?.trySymbol !== undefined && this.#base.candidateTargets.has(functionIndex)
					? emitted.tryAbi
					: undefined,
		};
		this.#restored.add(result);
		return result;
	}

	/** The function's record relinked to this build, if everything but availability recurs. */
	#verify(functionIndex: number): VerifiedRender | undefined {
		const key = this.#store.keys[functionIndex];
		if (key === undefined) return undefined;
		const record = this.#store.get(key);
		if (record === undefined) {
			this.#missing++;
			return undefined;
		}
		const tables = this.#base;
		if (record.context !== this.#context) return this.#reject("context");
		if (record.shape !== planShape(tables.plans[functionIndex]!))
			return this.#reject("plan shape");
		const current: Array<number> = [];
		const local = new Map<number, number>();
		for (const [position, [stem, identity]] of record.functions.entries()) {
			const index = this.#stemIndex.get(stem);
			if (index === undefined || this.#store.identities[index] !== identity)
				return this.#reject("named function");
			current.push(index);
			local.set(index, position);
		}
		if (current[record.self] !== functionIndex) return this.#reject("stem");
		const references = this.#referenceIdentity(functionIndex, local);
		if (references !== record.references) return this.#reject("references");
		if (this.#calleeDigest(functionIndex) !== record.callees)
			return this.#reject("callee plans");
		for (const [table, fn, entry, answer] of record.tables)
			if (tableAnswer(tables, table, current[fn]!, entry) !== answer)
				return this.#reject("table read");
		let raw: CompiledFunction | null;
		try {
			raw = record.raw === null ? null : this.#relink(record.raw, current, functionIndex);
		} catch (error) {
			if (error instanceof Unstorable) return this.#reject(error.message);
			throw error;
		}
		return {
			raw,
			reads: record.reads,
			lookups:
				record.lookups.length === 0
					? undefined
					: new Map(
							record.lookups.map(([fn, requirement]) => [current[fn]!, requirement]),
						),
		};
	}

	/**
	 * The function's reference lists by record function. `nativeRenderReads` encodes
	 * one answer per list position, so equal lists keep each position's meaning.
	 */
	#referenceIdentity(functionIndex: number, local: ReadonlyMap<number, number>): string {
		const referenced = this.#base.references[functionIndex]!;
		const fn = (index: number): string => {
			const position = local.get(index);
			if (position === undefined) throw new Unstorable("reference outside the record");
			return String(position);
		};
		const entry = (key: string): string => {
			const [target, id] = entryParts(key);
			return `${fn(target)}:${id}`;
		};
		try {
			return [
				referenced.targets.map(fn).join(","),
				referenced.entries.map(entry).join(","),
				[...(referenced.sortEntries ?? [])].map(entry).join(","),
				(referenced.closures ?? [])
					.map((closure) => closure.split(":").map(Number).map(fn).join(":"))
					.join(","),
			].join("|");
		} catch (error) {
			if (error instanceof Unstorable) return `!${error.message}`;
			throw error;
		}
	}

	#record(result: NativeRenderResult): NativeRenderRecord {
		const functionIndex = result.functionIndex;
		const keys = this.#store.keys;
		const functions: Array<readonly [string, string]> = [];
		const local = new Map<number, number>();
		const fn = (index: number): number => {
			let position = local.get(index);
			if (position === undefined) {
				const stem = this.#stems[index];
				const identity = this.#store.identities[index];
				if (keys[index] === undefined || stem === undefined || identity === undefined)
					throw new Unstorable("names an unkeyed function");
				position = functions.push([stem, identity]) - 1;
				local.set(index, position);
			}
			return position;
		};
		const self = fn(functionIndex);
		const referenced = this.#base.references[functionIndex]!;
		for (const target of referenced.targets) fn(target);
		for (const entry of [...referenced.entries, ...(referenced.sortEntries ?? [])])
			fn(entryParts(entry)[0]);
		for (const closure of referenced.closures ?? [])
			for (const index of closure.split(":")) fn(Number(index));
		const tables: Array<NativeStoredTableRead> = [];
		for (const [table, index, entry] of this.#reads.byFunction
			.get(functionIndex)
			?.values() ?? []) {
			const position = fn(index);
			if (table !== STEM)
				tables.push([
					table,
					position,
					entry,
					tableAnswer(this.#base, table, index, entry),
				]);
		}
		const raw = result.raw === null ? null : this.#unlink(result.raw, fn);
		const lookups = [...(result.lookups ?? [])].map(
			([target, requirement]) => [fn(target), requirement] as const,
		);
		const references = this.#referenceIdentity(functionIndex, local);
		if (references.startsWith("!")) throw new Unstorable(references.slice(1));
		const callees = this.#calleeDigest(functionIndex);
		if (callees.startsWith("!")) throw new Unstorable(callees.slice(1));
		return {
			context: this.#context,
			shape: planShape(this.#base.plans[functionIndex]!),
			functions,
			self,
			raw,
			reads: result.reads,
			lookups,
			references,
			callees,
			tables,
		};
	}

	/**
	 * What the render can read about the functions it calls beyond its availability
	 * reads: the plan of every entry it references and the environment of every
	 * closure site, with functions by stem and identity, property keys by content and
	 * globals by binding. Another number in a plan stays as it is, so a shift there is
	 * a miss.
	 */
	#calleeDigest(functionIndex: number): string {
		const referenced = this.#base.references[functionIndex]!;
		let digest = "";
		try {
			for (const entry of [...referenced.entries, ...(referenced.sortEntries ?? [])])
				digest += `${this.#calleeIdentity(entry, "entry")};`;
			for (const closure of referenced.closures ?? [])
				digest += `${this.#calleeIdentity(closure, "closure")};`;
		} catch (error) {
			if (error instanceof Unstorable) return `!${error.message}`;
			throw error;
		}
		return digest;
	}

	#calleeIdentity(key: string, kind: "entry" | "closure"): string {
		const memo = `${kind}:${key}`;
		let identity = this.#calleeIdentities.get(memo);
		if (identity === undefined) {
			const owner = (index: number): string => {
				const name = this.#functionName(index);
				if (name === undefined) throw new Unstorable("callee without a stem");
				return name;
			};
			let text: string;
			if (kind === "closure") {
				const environment = this.#closures.get(key);
				// `layout` lists the owner chain as indices joined by commas. An index
				// without a stem names no function, so it stays a number.
				text =
					environment === undefined
						? "-"
						: JSON.stringify({
								...environment,
								...("owner" in environment ? { owner: owner(environment.owner) } : {}),
								...("layout" in environment
									? {
											layout: environment.layout
												.split(",")
												.map((index) => this.#functionName(Number(index)) ?? index),
										}
									: {}),
							});
			} else {
				const entry = this.#entries.get(key);
				text = entry === undefined ? "-" : this.#entryText(entry);
			}
			identity = hashText(text);
			this.#calleeIdentities.set(memo, identity);
		}
		return identity;
	}

	/**
	 * The entry plan as text, naming fields the way native function keys classify
	 * them: `functionIndex` and `ownerFunctionIndex` are functions, and so is a
	 * capture plan's `layout` of owners; non-negative `key`, `keys` and
	 * `stringIndex` values are string constants. Any other number stays as it is.
	 */
	#entryText(entry: NativeDirectEntryPlan): string {
		const string = (index: unknown): unknown =>
			typeof index === "number" && index >= 0 ? `s${this.#stringText(index)}` : index;
		// An index without a stem names no function, so it stays a number.
		const fn = (index: unknown): unknown =>
			typeof index === "number" ? (this.#functionName(index) ?? index) : index;
		return JSON.stringify(entry, function (this: unknown, name, value: unknown): unknown {
			if (typeof value === "number") {
				if (name === "functionIndex" || name === "ownerFunctionIndex") return fn(value);
				if (name === "key" || name === "stringIndex") return string(value);
				return Number.isFinite(value) ? value : String(value);
			}
			if (Array.isArray(value)) {
				if (name === "keys") return value.map(string);
				if (
					name === "layout" &&
					typeof this === "object" &&
					this !== null &&
					"owners" in this
				)
					return value.map(fn);
			}
			if (typeof value === "bigint") return `${value}n`;
			if (value instanceof Map || value instanceof Set)
				return [...(value as Iterable<unknown>)];
			return value;
		});
	}

	/** A function the way records name it, by stem and identity. */
	#functionName(index: number): string | undefined {
		const stem = this.#stems[index];
		return stem === undefined
			? undefined
			: `${stem}/${this.#store.identities[index] ?? ""}`;
	}

	#unlinkSlot(slot: NativeLinkSlot, fn: (index: number) => number): NativeStoredLinkSlot {
		switch (slot.base) {
			case "function_base":
				return { base: slot.base, function: fn(slot.index) };
			case "string_base":
				return { base: slot.base, identity: this.#stringText(slot.index) };
			case "bigint_base":
				return { base: slot.base, identity: this.#bigints[slot.index]!.toString() };
			case "global_base": {
				const binding = this.#store.globals.get(slot.index);
				if (binding === undefined) throw new Unstorable("unnamed global");
				return { base: slot.base, identity: binding };
			}
			case "literal_template_base":
				return { base: slot.base, identity: this.#templateIdentity(slot.index) };
			default:
				throw new Unstorable(`link base ${slot.base}`);
		}
	}

	#unlink(raw: CompiledFunction, fn: (index: number) => number): NativeStoredRender {
		const slot = (value: NativeLinkSlot) => this.#unlinkSlot(value, fn);
		return {
			...mapLinks(raw, slot, fn),
			directEntries: raw.directEntries.map((entry) => mapLinks(entry, slot, fn)),
		};
	}

	#stringText(index: number): string {
		return (this.#stringTexts[index] ??= unitsText(this.#strings[index]!));
	}

	/** A template segment's words, with its string and bigint references as content. */
	#templateIdentity(offset: number): string {
		const segment = scanLiteralTemplateSegment(
			this.#templates,
			offset,
			"stored template",
		);
		const references = new Map<number, string>();
		for (const { index, position } of segment.stringReferences)
			references.set(position, `s${JSON.stringify(this.#stringText(index))}`);
		for (const { index, position } of segment.bigintReferences)
			references.set(position, `b${this.#bigints[index]!.toString()}`);
		let identity = "";
		for (let position = offset; position < segment.endOffset; position++)
			identity += `${references.get(position) ?? this.#templates[position]!},`;
		return identity;
	}

	#relinkSlot(
		slot: NativeStoredLinkSlot,
		current: ReadonlyArray<number>,
		templates: () => Map<string, number>,
	): NativeLinkSlot {
		const unique = (index: Map<string, number> | undefined, kind: string): number => {
			const found = index?.get((slot as { readonly identity: string }).identity);
			if (found === undefined || found < 0) throw new Unstorable(`${kind} not unique`);
			return found;
		};
		switch (slot.base) {
			case "function_base":
				return { base: slot.base, index: current[slot.function]! };
			case "string_base":
				this.#stringIndex ??= uniqueIndex(
					this.#strings.map((_units, index) => this.#stringText(index)),
				);
				return { base: slot.base, index: unique(this.#stringIndex, "string") };
			case "bigint_base":
				this.#bigintIndex ??= uniqueIndex(this.#bigints.map(String));
				return { base: slot.base, index: unique(this.#bigintIndex, "bigint") };
			case "global_base":
				this.#globalIndex ??= uniqueIndex(
					[...this.#store.globals].map(
						([slotIndex, binding]) => [binding, slotIndex] as const,
					),
				);
				return { base: slot.base, index: unique(this.#globalIndex, "global") };
			case "literal_template_base":
				return { base: slot.base, index: unique(templates(), "template") };
		}
	}

	#relink(
		raw: NativeStoredRender,
		current: ReadonlyArray<number>,
		functionIndex: number,
	): CompiledFunction {
		// A fresh render names the templates its own instructions name, so those offsets
		// are the only candidates.
		let templates: Map<string, number> | undefined;
		const templateOffsets = () =>
			(templates ??= uniqueIndex(
				this.#base.plans[functionIndex]!.body.instructions.flatMap((instruction) =>
					"templateOffset" in instruction &&
					typeof instruction.templateOffset === "number"
						? [
								[
									this.#templateIdentity(instruction.templateOffset),
									instruction.templateOffset,
								] as const,
							]
						: [],
				),
			));
		const slot = (value: NativeStoredLinkSlot) =>
			this.#relinkSlot(value, current, templateOffsets);
		const fn = (index: number) => current[index]!;
		return {
			...mapLinks(raw, slot, fn),
			directEntries: raw.directEntries.map((entry) => mapLinks(entry, slot, fn)),
		};
	}
}

/** Maps a render's link slots and direct-entry call targets between numberings. */
function mapLinks<
	From,
	To,
	Render extends {
		readonly link?: ReadonlyArray<From>;
		readonly directEntryCalls: ReadonlyMap<number, ReadonlySet<number>>;
	},
>(
	render: Render,
	slot: (value: From) => To,
	fn: (index: number) => number,
): Omit<Render, "link" | "directEntryCalls"> & {
	link?: ReadonlyArray<To>;
	directEntryCalls: ReadonlyMap<number, ReadonlySet<number>>;
} {
	const { link, directEntryCalls, ...rest } = render;
	return {
		...rest,
		...(link === undefined ? {} : { link: link.map(slot) }),
		directEntryCalls: new Map(
			[...directEntryCalls].map(([ip, targets]) => [ip, new Set([...targets].map(fn))]),
		),
	};
}

/** Index by identity; an identity that several different indices share maps to -1. */
function uniqueIndex(
	identities: ReadonlyArray<string> | ReadonlyArray<readonly [string, number]>,
): Map<string, number> {
	const index = new Map<string, number>();
	for (const [position, item] of identities.entries()) {
		const [identity, value] = typeof item === "string" ? [item, position] : item;
		const previous = index.get(identity);
		index.set(identity, previous === undefined || previous === value ? value : -1);
	}
	return index;
}
