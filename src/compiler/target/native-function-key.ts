import { CORE_FUNCTION_INDEX_LIST_ATTRIBUTES } from "../core/core-internal-attributes.ts";
import type {
	CoreDirectEntryPlan,
	CoreOptimizationPlan,
} from "../core/core-ir-regions.ts";
import type {
	CoreAttributeValue,
	CoreBlockId,
	CoreFunctionId,
	CoreImmediate,
	CoreInstructionAttributes,
	CoreInstructionId,
} from "../core/core-ir.ts";
import { coreFunctionId } from "../core/core-ir.ts";
import type { CoreInstructionFacts } from "../core/core-native-instruction-facts.ts";
import * as Op from "../core/core-opcode-ids.ts";
import type {
	CoreSpecializationRecipeColumns,
	CoreSpecializationRecipeTable,
} from "../core/core-specialization-recipes.ts";
import {
	CoreSpecializationRecipePayloadTag as RecipeTag,
	coreSpecializationRecipeColumns,
} from "../core/core-specialization-recipes.ts";
import type { CoreFunctionStore, CoreProgram } from "../core/core-store.ts";
import type { SourceRecordReferences } from "../frontend/source-function-origins.ts";
import type { CompilerIntegerRange } from "../shared/integer-range.ts";
import type { CoreTargetClassLayout } from "./core-target-ir.ts";

/**
 * Per-function keys over everything native lowering reads for one function, so a
 * later build can reuse the lowered function and its rendered C when the key
 * matches. Cross-function and shared-table references enter as stable identities
 * (function origin, global binding, string content, class layout structure) rather
 * than the numbers that one edit can shift. Counters, versions and worker state
 * stay out.
 *
 * The key is a 64-bit non-cryptographic hash. A store that reuses output by key
 * must back a hit with byte verification of what it restores.
 */
export interface NativeFunctionKeyIdentities {
	readonly program: CoreProgram;
	readonly executionToCore: ReadonlyArray<CoreFunctionId>;
	readonly references: SourceRecordReferences | undefined;
	readonly functions: IdentityTable;
	readonly strings: IdentityTable;
	readonly positions: IdentityTable;
	readonly layouts: ReadonlyArray<CoreTargetClassLayout>;
	readonly layoutIdentities: IdentityTable;
	readonly entries: ReadonlyMap<CoreFunctionId, ReadonlyMap<number, CoreDirectEntryPlan>>;
	readonly hashers: HasherPool;
	/** Lanes of global slots, by slot. */
	readonly globals: Map<number, readonly [number, number]>;
	/** Lanes of plan objects that many keys share, by object. */
	readonly sharedObjects: Map<object, readonly [number, number]>;
	/** Each recipe table's strings and payload keys, resolved on first use. */
	readonly recipes: Map<CoreSpecializationRecipeTable, RecipeIdentities>;
	/** Shared program tables every function's lowering consults. */
	readonly rootA: number;
	readonly rootB: number;
}

/** Stable names from the frontend's record references. */
export interface NativeFunctionKeyOrigins {
	readonly references: SourceRecordReferences;
	/** A function's stable origin key, or undefined when it has no unique origin. */
	readonly functionOrigin: (id: CoreFunctionId) => string | undefined;
}

/**
 * Asks native lowering for one key per execution slot. `nativeFunctionKeyRequest`
 * builds one that names functions and globals by the references Core construction
 * records.
 */
export interface NativeFunctionKeyRequest {
	/** Receives the stable references Core construction records for this build. */
	readonly references?: (references: SourceRecordReferences) => void;
	/**
	 * Origins of the optimized program. Without them, functions are named by path,
	 * name and ordinal, and globals by slot number.
	 */
	readonly origins?: (program: CoreProgram) => NativeFunctionKeyOrigins | undefined;
	/** An omitted body, or a build with per-site profile facts, has no key. */
	readonly receive: (keys: ReadonlyArray<string | undefined>) => void;
	/**
	 * Receives, before the keys, each execution slot's function identity: the lanes
	 * other functions' keys name it by. A build that keys nothing delivers none.
	 */
	readonly identities?: (identities: ReadonlyArray<string | undefined>) => void;
}

/** What lowering reads for one function, beyond its Core body. */
export interface NativeFunctionKeyInputs {
	readonly fn: CoreFunctionStore;
	readonly flags: number;
	readonly blockOrder: ReadonlyArray<CoreBlockId>;
	readonly recipeTable: CoreSpecializationRecipeTable;
	readonly recipeRows: ReadonlyArray<number>;
	/** Facts by instruction ID. */
	readonly instructionFacts: ReadonlyArray<CoreInstructionFacts | undefined>;
	/** The function's own entries; their call sites name other callers. */
	readonly directEntryPlans: ReadonlyArray<CoreDirectEntryPlan>;
	/** Plan rows by the field name that classifies their references. */
	readonly plans: ReadonlyArray<readonly [field: string, value: unknown]>;
	readonly directEntryTargets: ReadonlyMap<
		CoreInstructionId,
		{ readonly target: CoreFunctionId; readonly guarded: boolean }
	>;
	readonly directEntryIds: ReadonlyMap<CoreInstructionId, number>;
	readonly layoutSites: ReadonlyMap<CoreInstructionId, unknown> | undefined;
	readonly layoutMethodCalls:
		| ReadonlyMap<CoreInstructionId, ReadonlyArray<number>>
		| undefined;
}

/**
 * Identities resolved lazily into a pair of 32-bit lanes, once per root. Both lanes
 * zero marks an unresolved entry; an identity that hashes to zero is just resolved
 * again on each use.
 */
class IdentityTable {
	readonly #lanes: Int32Array;
	readonly #hashers: HasherPool;
	readonly #resolve: (index: number, hasher: KeyHasher) => void;

	constructor(
		size: number,
		hashers: HasherPool,
		resolve: (index: number, hasher: KeyHasher) => void,
	) {
		this.#lanes = new Int32Array(size * 2);
		this.#hashers = hashers;
		this.#resolve = resolve;
	}

	write(hasher: KeyHasher, index: number): void {
		const slot = this.#resolved(index);
		if (slot === undefined) {
			hasher.int(-0x5a5a5a5a);
			hasher.number(index);
		} else hasher.pair(this.#lanes[slot]!, this.#lanes[slot + 1]!);
	}

	/** The entry's lanes as text; undefined for an index outside the table. */
	identity(index: number): string | undefined {
		const slot = this.#resolved(index);
		return slot === undefined
			? undefined
			: lanesText(this.#lanes[slot]!, this.#lanes[slot + 1]!);
	}

	/** The entry's slot in the lane array once its lanes are resolved. */
	#resolved(index: number): number | undefined {
		const lanes = this.#lanes;
		const slot = index * 2;
		if (!(slot >= 0 && slot < lanes.length && (index | 0) === index)) return undefined;
		if (lanes[slot] === 0 && lanes[slot + 1] === 0) {
			const identity = this.#hashers.acquire();
			try {
				this.#resolve(index, identity);
				identity.seal();
				lanes[slot] = identity.a;
				lanes[slot + 1] = identity.b;
			} finally {
				this.#hashers.release();
			}
		}
		return slot;
	}
}

/**
 * Reusable hashers, one per depth of nested identity resolution, so resolving
 * hundreds of thousands of identities allocates nothing. Field names and longer
 * strings such as source paths recur across functions; their lanes are memoized.
 */
class HasherPool {
	readonly #hashers: Array<KeyHasher> = [];
	readonly #fields = new Map<string, FieldName>();
	readonly #shortStrings = new Map<string, readonly [number, number]>();
	#depth = 0;

	stringLanes(value: string): readonly [number, number] {
		let lanes = this.#shortStrings.get(value);
		if (lanes === undefined) {
			const content = this.acquire();
			try {
				content.chars(10, value);
				content.seal();
				lanes = [content.a, content.b];
			} finally {
				this.release();
			}
			this.#shortStrings.set(value, lanes);
		}
		return lanes;
	}

	/** An object key's lanes with its attribute and plan classification. */
	field(name: string): FieldName {
		let field = this.#fields.get(name);
		if (field === undefined) {
			const lanes = this.stringLanes(name);
			field = {
				attribute: ATTRIBUTE_KINDS.get(name) ?? ATTRIBUTE_PLAIN,
				plan: PLAN_FIELD_KINDS.get(name) ?? PLAN_PLAIN,
				// The set sign bit keeps a key's first word apart from every value tag and
				// `TAG_END`, so an object's encoding stays prefix-free without a tag per key.
				a: lanes[0] | 0x80000000,
				b: lanes[1],
			};
			this.#fields.set(name, field);
		}
		return field;
	}

	acquire(): KeyHasher {
		const hasher = (this.#hashers[this.#depth] ??= new KeyHasher(this));
		this.#depth++;
		hasher.length = 0;
		return hasher;
	}

	release(): void {
		this.#depth--;
	}
}

const INLINE_STRING = 32;
// Longer strings, such as long literal source text, would make the memo hold every
// one; source paths and binding keys stay below this.
const SHORT_STRING = 512;

interface FieldName {
	readonly attribute: number;
	readonly plan: number;
	readonly a: number;
	readonly b: number;
}

const FLOAT = new Float64Array(1);
const FLOAT_WORDS = new Int32Array(FLOAT.buffer);

/**
 * Buffers a stream of words and hashes it in one pass into two independently
 * seeded MurmurHash3 32-bit lanes; a per-word hash call costs several times more.
 * Hot loops write `words[length++]` directly after `reserve`.
 */
class KeyHasher {
	a = 0;
	b = 0;
	words = new Int32Array(4096);
	length = 0;
	readonly #pool: HasherPool;

	constructor(pool: HasherPool) {
		this.#pool = pool;
	}

	/** Room for `count` more words; returns the buffer to write them into. */
	reserve(count: number): Int32Array {
		const needed = this.length + count;
		if (needed > this.words.length) {
			let size = this.words.length * 2;
			while (size < needed) size *= 2;
			const words = new Int32Array(size);
			words.set(this.words.subarray(0, this.length));
			this.words = words;
		}
		return this.words;
	}

	int(value: number): void {
		if (this.length === this.words.length) this.reserve(1);
		this.words[this.length++] = value;
	}

	pair(first: number, second: number): void {
		const words = this.reserve(2);
		words[this.length] = first;
		words[this.length + 1] = second;
		this.length += 2;
	}

	number(value: number): void {
		if ((value | 0) === value && !Object.is(value, -0)) {
			this.pair(1, value);
			return;
		}
		FLOAT[0] = value;
		const words = this.reserve(3);
		words[this.length] = 2;
		words[this.length + 1] = FLOAT_WORDS[0]!;
		words[this.length + 2] = FLOAT_WORDS[1]!;
		this.length += 3;
	}

	/**
	 * A string by content. Short ones are written inline, which costs less than a memo
	 * lookup; longer ones recur as field values and paths, so their lanes are memoized.
	 */
	string(value: string): void {
		if (value.length <= INLINE_STRING) this.chars(9, value);
		else if (value.length <= SHORT_STRING) {
			const lanes = this.#pool.stringLanes(value);
			const words = this.reserve(3);
			words[this.length] = 10;
			words[this.length + 1] = lanes[0];
			words[this.length + 2] = lanes[1];
			this.length += 3;
		} else this.chars(3, value);
	}

	/** `tag`, the length and the UTF-16 units two per word. */
	chars(tag: number, value: string): void {
		const words = this.reserve(2 + ((value.length + 1) >> 1));
		let length = this.length;
		words[length++] = tag;
		words[length++] = value.length;
		let index = 0;
		for (; index + 1 < value.length; index += 2)
			words[length++] = value.charCodeAt(index) | (value.charCodeAt(index + 1) << 16);
		if (index < value.length) words[length++] = value.charCodeAt(index);
		this.length = length;
	}

	/**
	 * Hash the buffered words into `a` and `b`. Each lane keeps two MurmurHash3
	 * accumulators, for even and odd words, so consecutive words don't wait on each
	 * other's multiply chain.
	 */
	seal(): void {
		const words = this.words;
		const length = this.length;
		let a0 = 0x2f0b3c1d;
		let a1 = 0x1b8a4e27;
		let b0 = 0x6c8e9cf5 | 0;
		let b1 = 0x3d4a5b19;
		let index = 0;
		for (; index + 1 < length; index += 2) {
			const even = words[index]!;
			const odd = words[index + 1]!;
			let k = Math.imul(even, 0xcc9e2d51);
			k = (k << 15) | (k >>> 17);
			a0 ^= Math.imul(k, 0x1b873593);
			a0 = (a0 << 13) | (a0 >>> 19);
			a0 = (Math.imul(a0, 5) + 0xe6546b64) | 0;
			let l = Math.imul(odd, 0xcc9e2d51);
			l = (l << 15) | (l >>> 17);
			a1 ^= Math.imul(l, 0x1b873593);
			a1 = (a1 << 13) | (a1 >>> 19);
			a1 = (Math.imul(a1, 5) + 0xe6546b64) | 0;
			let j = Math.imul(even ^ index, 0x85ebca6b);
			j = (j << 16) | (j >>> 16);
			b0 ^= Math.imul(j, 0xc2b2ae35);
			b0 = (b0 << 11) | (b0 >>> 21);
			b0 = (Math.imul(b0, 9) + 0x52dce729) | 0;
			let m = Math.imul(odd ^ index, 0x85ebca6b);
			m = (m << 16) | (m >>> 16);
			b1 ^= Math.imul(m, 0xc2b2ae35);
			b1 = (b1 << 11) | (b1 >>> 21);
			b1 = (Math.imul(b1, 9) + 0x52dce729) | 0;
		}
		if (index < length) {
			const last = words[index]!;
			let k = Math.imul(last, 0xcc9e2d51);
			k = (k << 15) | (k >>> 17);
			a0 ^= Math.imul(k, 0x1b873593);
			let j = Math.imul(last ^ index, 0x85ebca6b);
			j = (j << 16) | (j >>> 16);
			b0 ^= Math.imul(j, 0xc2b2ae35);
		}
		this.a = fmix(a0 ^ fmix(a1 ^ length));
		this.b = fmix(b0 ^ fmix(b1 ^ length));
	}

	finish(): string {
		this.seal();
		return lanesText(this.a, this.b);
	}
}

function lanesText(a: number, b: number): string {
	return (
		(a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0")
	);
}

function fmix(value: number): number {
	let h = value;
	h ^= h >>> 16;
	h = Math.imul(h, 0x85ebca6b);
	h ^= h >>> 13;
	h = Math.imul(h, 0xc2b2ae35);
	h ^= h >>> 16;
	return h;
}

// Reference classification of Core instruction payloads; it follows
// `mapCoreFunctionRecordReferences`, which owns the record contract.
const STRING_ATTRIBUTES: ReadonlySet<string> = new Set([
	"keyStringIndex",
	"methodStringIndex",
	"nameStringIndex",
	"separatorStringIndex",
	"stringIndex",
]);
const STRING_LIST_ATTRIBUTES: ReadonlySet<string> = new Set([
	"cookedIndices",
	"keyIndices",
	"keyStringIndices",
	"nameIndices",
	"nameStringIndices",
	"rawIndices",
]);
const FUNCTION_ATTRIBUTES: ReadonlySet<string> = new Set([
	"functionIndex",
	"methodFunctionIndex",
	"directFunctionIndex",
	"directCallTargetFunctionIndex",
	"directCallbackFunctionIndex",
	"ownerFunctionIndex",
	"numericSortCallback",
	"shapeFunctionIndex",
	...CORE_FUNCTION_INDEX_LIST_ATTRIBUTES,
]);
const ATTRIBUTE_PLAIN = 0;
const ATTRIBUTE_STRING = 1;
const ATTRIBUTE_STRING_LIST = 2;
const ATTRIBUTE_FUNCTION = 3;
const ATTRIBUTE_CONTEXTUAL = 4;
// `sourceCall` numbers call sites program-wide for diagnostics; target lowering
// never reads it.
const ATTRIBUTE_UNREAD = 5;
// One lookup per attribute; contextual names depend on the opcode and depth.
const ATTRIBUTE_KINDS: ReadonlyMap<string, number> = new Map([
	...[...STRING_ATTRIBUTES].map((name) => [name, ATTRIBUTE_STRING] as const),
	...[...STRING_LIST_ATTRIBUTES].map((name) => [name, ATTRIBUTE_STRING_LIST] as const),
	...[...FUNCTION_ATTRIBUTES].map((name) => [name, ATTRIBUTE_FUNCTION] as const),
	...["bigintIndex", "cacheSlot", "foreignSlot", "scopeId", "index", "slot", "value"].map(
		(name) => [name, ATTRIBUTE_CONTEXTUAL] as const,
	),
	["sourceCall", ATTRIBUTE_UNREAD],
]);

const PLAN_PLAIN = 0;
const PLAN_CORE_FUNCTION = 1;
const PLAN_EXECUTION_FUNCTION = 2;
const PLAN_STRING = 3;
const PLAN_UNREAD = 4;
// Plan rows name Core functions under these fields and execution slots as `functionIndex`.
const PLAN_FIELD_KINDS: ReadonlyMap<string, number> = new Map([
	...[
		"function",
		"caller",
		"target",
		"owner",
		"targets",
		"targetFunction",
		"targetFunctions",
	].map((field) => [field, PLAN_CORE_FUNCTION] as const),
	["functionIndex", PLAN_EXECUTION_FUNCTION],
	...[...STRING_ATTRIBUTES, ...STRING_LIST_ATTRIBUTES].map(
		(field) => [field, PLAN_STRING] as const,
	),
	// Record layouts and field sources name property keys by string constant.
	["key", PLAN_STRING],
	["keys", PLAN_STRING],
	["sourceCall", PLAN_UNREAD],
]);

const TAG_UNDEFINED = 11;
const TAG_NULL = 12;
const TAG_TRUE = 13;
const TAG_FALSE = 14;
const TAG_ARRAY = 15;
const TAG_OBJECT = 16;
const TAG_MAP = 17;
const TAG_SET = 18;
const TAG_BIGINT = 19;
const TAG_END = 20;
const TAG_SHARED = 21;

/**
 * Seal the identities every key of one root refers to. A function without a
 * stable origin is named by its source path, name and ordinal among same-named
 * functions of that path; without origins, globals keep their slot numbers.
 */
export function sealNativeFunctionKeyIdentities(
	program: CoreProgram,
	plan: Pick<CoreOptimizationPlan, "directEntries" | "recordStorageWidths">,
	executionToCore: ReadonlyArray<CoreFunctionId>,
	layouts: ReadonlyArray<CoreTargetClassLayout>,
	origins?: NativeFunctionKeyOrigins,
): NativeFunctionKeyIdentities {
	const capacity = program.functionCapacity;
	const fallback = new Array<string | undefined>(capacity);
	const ordinals = new Map<string, number>();
	const hashers = new HasherPool();
	const strings = new IdentityTable(
		program.stringConstants.length,
		hashers,
		(index, hasher) => {
			// Two UTF-16 units per word; the length keeps an odd tail unambiguous.
			const units = program.stringConstants[index]!;
			const words = hasher.reserve(1 + ((units.length + 1) >> 1));
			let length = hasher.length;
			words[length++] = units.length;
			let unit = 0;
			for (; unit + 1 < units.length; unit += 2)
				words[length++] = units[unit]! | (units[unit + 1]! << 16);
			if (unit < units.length) words[length++] = units[unit]!;
			hasher.length = length;
		},
	);
	for (const id of program.functionIds()) {
		const metadata = program.function(id).metadata;
		const name =
			metadata.nameStringIndex >= 0 &&
			metadata.nameStringIndex < program.stringConstants.length
				? program.stringConstantText(metadata.nameStringIndex)
				: "";
		const base = `${metadata.sourcePath}\u0000${name}`;
		const ordinal = ordinals.get(base) ?? 0;
		ordinals.set(base, ordinal + 1);
		fallback[id] = `${base}\u0000${ordinal}`;
	}
	const functions = new IdentityTable(capacity, hashers, (id, hasher) => {
		const origin = origins?.functionOrigin(coreFunctionId(id));
		// Each origin names one function, so a memo would only grow.
		if (origin === undefined) hasher.chars(2, fallback[id] ?? `#${id}`);
		else hasher.chars(1, origin);
	});
	const positions = new IdentityTable(
		program.sourcePositionCount,
		hashers,
		(index, hasher) => {
			const position = program.sourcePositionAt(index);
			if (position === undefined) {
				hasher.int(-1);
				return;
			}
			hasher.int(position.line);
			hasher.int(position.column);
			if (position.inlinedFunctionIndex === undefined) hasher.int(-1);
			else functions.write(hasher, position.inlinedFunctionIndex);
			if (position.callerPosId === undefined) hasher.int(-1);
			else positions.write(hasher, position.callerPosId);
		},
	);
	const entries = new Map<CoreFunctionId, Map<number, CoreDirectEntryPlan>>();
	for (const entry of plan.directEntries) {
		let byId = entries.get(entry.function);
		if (byId === undefined)
			entries.set(entry.function, (byId = new Map<number, CoreDirectEntryPlan>()));
		byId.set(entry.id, entry);
	}
	const identities: NativeFunctionKeyIdentities = {
		program,
		executionToCore,
		references: origins?.references,
		functions,
		strings,
		positions,
		layouts,
		entries,
		hashers,
		globals: new Map(),
		sharedObjects: new Map(),
		recipes: new Map(),
		layoutIdentities: new IdentityTable(layouts.length, hashers, (index, hasher) => {
			const layout = layouts[index]!;
			executionFunction(identities, hasher, layout.constructor);
			hasher.int(layout.keys.length);
			// A negative key is the complement of the global slot that holds a
			// module-private name, not a string constant.
			for (const key of layout.keys) {
				if (key >= 0) strings.write(hasher, key);
				else {
					hasher.int(-1);
					globalSlot(identities, hasher, ~key);
				}
			}
			hasher.int(layout.methods.length);
			for (let method = 0; method < layout.methods.length; method += 2) {
				strings.write(hasher, layout.methods[method]!);
				executionFunction(identities, hasher, layout.methods[method + 1]!);
			}
			planValue(identities, hasher, layout.accessors, "accessors");
		}),
		rootA: 0,
		rootB: 0,
	};
	const root = hashers.acquire();
	try {
		planValue(identities, root, plan.recordStorageWidths, "recordStorageWidths");
		root.seal();
		return { ...identities, rootA: root.a, rootB: root.b };
	} finally {
		hashers.release();
	}
}

/**
 * Each execution slot's function as other functions' keys name it, so a store that
 * names a referenced function can check that it still is the one a key hashed.
 */
export function nativeFunctionIdentities(
	identities: NativeFunctionKeyIdentities,
): Array<string | undefined> {
	return identities.executionToCore.map((core) => identities.functions.identity(core));
}

function executionFunction(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	index: number,
): void {
	const core = identities.executionToCore[index];
	if (core === undefined) {
		hasher.int(-0x3c3c3c3c);
		hasher.number(index);
	} else identities.functions.write(hasher, core);
}

/**
 * A global slot by its binding key, resolved once per slot. Without origins, or for a
 * slot no binding names, the slot number itself.
 */
function globalSlot(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	value: CoreAttributeValue,
): void {
	if (typeof value !== "number") {
		hasher.int(4);
		structural(hasher, value);
		return;
	}
	let lanes = identities.globals.get(value);
	if (lanes === undefined) {
		const key = identities.references?.globals.get(value);
		const global = identities.hashers.acquire();
		try {
			if (key === undefined) {
				global.int(4);
				global.number(value);
			} else {
				global.int(5);
				global.string(key);
			}
			global.seal();
			lanes = [global.a, global.b];
		} finally {
			identities.hashers.release();
		}
		identities.globals.set(value, lanes);
	}
	hasher.pair(lanes[0], lanes[1]);
}

function namedReference(
	hasher: KeyHasher,
	names: ReadonlyMap<number, string> | undefined,
	value: CoreAttributeValue,
): void {
	const key = typeof value === "number" ? names?.get(value) : undefined;
	if (key === undefined) {
		hasher.int(4);
		structural(hasher, value);
	} else {
		hasher.int(5);
		hasher.string(key);
	}
}

/** Hash a value whose numbers are local to the function or plain data. */
function structural(hasher: KeyHasher, value: unknown): void {
	switch (typeof value) {
		case "number":
			hasher.number(value);
			return;
		case "string":
			hasher.string(value);
			return;
		case "boolean":
			hasher.int(value ? TAG_TRUE : TAG_FALSE);
			return;
		case "undefined":
			hasher.int(TAG_UNDEFINED);
			return;
		case "bigint":
			hasher.int(TAG_BIGINT);
			hasher.string(value.toString(16));
			return;
		case "object":
			break;
		default:
			throw new Error(`Native function keys cannot hash a ${typeof value}`);
	}
	if (value === null) {
		hasher.int(TAG_NULL);
		return;
	}
	if (Array.isArray(value)) {
		hasher.int(TAG_ARRAY);
		hasher.int(value.length);
		for (const item of value as ReadonlyArray<unknown>) structural(hasher, item);
		return;
	}
	if (value instanceof Map) {
		hasher.int(TAG_MAP);
		hasher.int(value.size);
		for (const [key, item] of value) {
			structural(hasher, key);
			structural(hasher, item);
		}
		return;
	}
	if (value instanceof Set) {
		hasher.int(TAG_SET);
		hasher.int(value.size);
		for (const item of value) structural(hasher, item);
		return;
	}
	hasher.int(TAG_OBJECT);
	const object = value as Record<string, unknown>;
	for (const key in object) {
		const item = object[key];
		if (item === undefined) continue;
		hasher.string(key);
		structural(hasher, item);
	}
	hasher.int(TAG_END);
}

/**
 * Hash a plan row. Fields that name Core functions or execution slots enter as
 * function identities and string-constant fields as their content.
 */
function planValue(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	value: unknown,
	field: string,
): void {
	planWalk(identities, hasher, value, PLAN_FIELD_KINDS.get(field) ?? PLAN_PLAIN);
}

function planWalk(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	value: unknown,
	kind: number,
): void {
	if (typeof value === "number") {
		if (kind === PLAN_CORE_FUNCTION) identities.functions.write(hasher, value);
		else if (kind === PLAN_EXECUTION_FUNCTION)
			executionFunction(identities, hasher, value);
		else if (kind === PLAN_STRING && value >= 0) identities.strings.write(hasher, value);
		else hasher.number(value);
		return;
	}
	if (value === null || typeof value !== "object") {
		structural(hasher, value);
		return;
	}
	if (Array.isArray(value)) {
		hasher.pair(TAG_ARRAY, value.length);
		for (const item of value as ReadonlyArray<unknown>) {
			if (kind === PLAN_PLAIN && typeof item === "number") hasher.number(item);
			else planWalk(identities, hasher, item, kind);
		}
		return;
	}
	if (value instanceof Map) {
		hasher.pair(TAG_MAP, value.size);
		for (const [key, item] of value) {
			structural(hasher, key);
			planWalk(identities, hasher, item, kind);
		}
		return;
	}
	if (value instanceof Set) {
		hasher.pair(TAG_SET, value.size);
		for (const item of value) planWalk(identities, hasher, item, kind);
		return;
	}
	planObject(identities, hasher, value, undefined, undefined);
}

/**
 * A plan object without the keys `skip` and `skipAlso`, which lowering does not read
 * or the caller hashes on its own.
 */
function planObject(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	row: object,
	skip: string | undefined,
	skipAlso: string | undefined,
): void {
	const object = row as Readonly<Record<string, unknown>>;
	hasher.int(TAG_OBJECT);
	const functionScope = object.kind === "function";
	const obligation = object.kind === "fallback" || object.kind === "materialize";
	const pool = identities.hashers;
	for (const key in object) {
		const item = object[key];
		if (item === undefined || key === skip || key === skipAlso) continue;
		const field = pool.field(key);
		if (field.plan === PLAN_UNREAD) continue;
		hasher.pair(field.a, field.b);
		if (obligation && key === "id" && typeof item === "string")
			obligationId(identities, hasher, item);
		else
			planWalk(
				identities,
				hasher,
				item,
				functionScope && key === "id" ? PLAN_CORE_FUNCTION : field.plan,
			);
	}
	hasher.int(TAG_END);
}

/**
 * A plan object that many functions' keys share, such as a callee entry's ABI row,
 * hashed once per root and written as its lanes.
 */
function sharedPlanObject(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	object: object,
	skip: string | undefined,
	skipAlso: string | undefined,
): void {
	let lanes = identities.sharedObjects.get(object);
	if (lanes === undefined) {
		const shared = identities.hashers.acquire();
		try {
			planObject(identities, shared, object, skip, skipAlso);
			shared.seal();
			lanes = [shared.a, shared.b];
		} finally {
			identities.hashers.release();
		}
		identities.sharedObjects.set(object, lanes);
	}
	const words = hasher.reserve(3);
	words[hasher.length] = TAG_SHARED;
	words[hasher.length + 1] = lanes[0];
	words[hasher.length + 2] = lanes[1];
	hasher.length += 3;
}

/** An instruction payload: its keys classify the numbers they hold. */
function attributeObject(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	opcode: number,
	object: Readonly<Record<string, CoreAttributeValue>>,
	depth: number,
): void {
	hasher.int(TAG_OBJECT);
	// A fact proof scoped to one function names it by Core ID.
	const functionScope = object.kind === "function";
	const obligation = object.kind === "fallback" || object.kind === "materialize";
	const pool = identities.hashers;
	for (const key in object) {
		const entry = object[key];
		if (entry === undefined) continue;
		const field = pool.field(key);
		if (field.attribute === ATTRIBUTE_UNREAD) continue;
		hasher.pair(field.a, field.b);
		if (functionScope && key === "id" && typeof entry === "number")
			identities.functions.write(hasher, entry);
		else if (obligation && key === "id" && typeof entry === "string")
			obligationId(identities, hasher, entry);
		else
			attributeValue(identities, hasher, opcode, entry, key, field.attribute, depth + 1);
	}
	hasher.int(TAG_END);
}

function attributeValue(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	opcode: number,
	value: CoreAttributeValue,
	attribute: string,
	kind: number,
	depth: number,
): void {
	if (typeof value === "number") {
		switch (kind) {
			case ATTRIBUTE_PLAIN:
				hasher.number(value);
				return;
			case ATTRIBUTE_STRING:
				if (value >= 0) identities.strings.write(hasher, value);
				else hasher.int(value);
				return;
			case ATTRIBUTE_FUNCTION:
				identities.functions.write(hasher, value);
				return;
			case ATTRIBUTE_CONTEXTUAL:
				contextualAttribute(identities, hasher, opcode, value, attribute, depth);
				return;
		}
		hasher.number(value);
		return;
	}
	if (value === undefined) {
		hasher.int(TAG_UNDEFINED);
		return;
	}
	if (value === null || typeof value !== "object") {
		structural(hasher, value);
		return;
	}
	if (Array.isArray(value)) {
		hasher.pair(TAG_ARRAY, value.length);
		if (kind === ATTRIBUTE_STRING_LIST) {
			for (const entry of value as ReadonlyArray<CoreAttributeValue>) {
				if (typeof entry === "number" && entry >= 0)
					identities.strings.write(hasher, entry);
				else structural(hasher, entry);
			}
		} else if (kind === ATTRIBUTE_FUNCTION) {
			for (const entry of value as ReadonlyArray<CoreAttributeValue>) {
				if (typeof entry === "number") identities.functions.write(hasher, entry);
				else structural(hasher, entry);
			}
		} else
			for (const entry of value as ReadonlyArray<CoreAttributeValue>)
				attributeValue(identities, hasher, opcode, entry, "", ATTRIBUTE_PLAIN, depth + 1);
		return;
	}
	if (kind === ATTRIBUTE_FUNCTION) {
		structural(hasher, value);
		return;
	}
	attributeObject(
		identities,
		hasher,
		opcode,
		value as Readonly<Record<string, CoreAttributeValue>>,
		depth,
	);
}

/** Numbers whose meaning depends on the opcode and nesting depth. */
function contextualAttribute(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	opcode: number,
	value: number,
	attribute: string,
	depth: number,
): void {
	switch (attribute) {
		case "bigintIndex":
			hasher.int(6);
			hasher.string(identities.program.bigintConstants[value]?.toString(16) ?? "?");
			return;
		case "cacheSlot":
		case "foreignSlot":
			globalSlot(identities, hasher, value);
			return;
		case "scopeId":
			if (depth === 1 && (opcode === Op.envPush || opcode === Op.envCopy)) {
				namedReference(hasher, identities.references?.captureScopes, value);
				return;
			}
			break;
		case "index":
			if (
				depth === 1 &&
				(opcode === Op.loadGlobal ||
					opcode === Op.storeGlobal ||
					opcode === Op.loadGlobalIndex)
			) {
				globalSlot(identities, hasher, value);
				return;
			}
			break;
		case "slot":
			if (opcode === Op.createModuleNamespace) {
				globalSlot(identities, hasher, value);
				return;
			}
			break;
	}
	// A CommonJS module number (`value` of `createNumber`) is a slot the module table
	// assigns, so it stays a plain number like every other contextual case.
	hasher.number(value);
}

/**
 * Instruction facts by instruction ID, without field names: kind and effect masks
 * are int32 bit sets and the rest is optional. Adding a field to
 * `CoreInstructionFacts` fails to type-check here until it is hashed.
 */
function instructionFacts(
	hasher: KeyHasher,
	facts: ReadonlyArray<
		| (CoreInstructionFacts &
				Readonly<Record<Exclude<keyof CoreInstructionFacts, HashedFactField>, never>>)
		| undefined
	>,
): void {
	hasher.int(facts.length);
	for (let index = 0; index < facts.length; index++) {
		const fact = facts[index];
		if (fact === undefined) {
			hasher.int(0);
			continue;
		}
		const { masks, results } = fact;
		const words = hasher.reserve(4 + masks.length + results.length);
		let length = hasher.length;
		words[length++] =
			1 |
			(fact.exactStringLength === true ? 2 : 0) |
			(fact.inputIntegerRanges === undefined ? 0 : 4) |
			(fact.resultIntegerRanges === undefined ? 0 : 8) |
			(fact.inputHeapBrand === undefined ? 0 : 16);
		words[length++] = fact.effectMask;
		words[length++] = masks.length;
		for (let mask = 0; mask < masks.length; mask++) words[length++] = masks[mask]!;
		words[length++] = results.length;
		for (let mask = 0; mask < results.length; mask++) words[length++] = results[mask]!;
		hasher.length = length;
		if (fact.inputIntegerRanges !== undefined)
			integerRanges(hasher, fact.inputIntegerRanges);
		if (fact.resultIntegerRanges !== undefined)
			integerRanges(hasher, fact.resultIntegerRanges);
		if (fact.inputHeapBrand !== undefined) hasher.string(fact.inputHeapBrand);
	}
}

type HashedFactField =
	| "masks"
	| "results"
	| "inputIntegerRanges"
	| "resultIntegerRanges"
	| "effectMask"
	| "inputHeapBrand"
	| "exactStringLength";

/** The other range fields are the literal `true`. */
function integerRanges(
	hasher: KeyHasher,
	ranges: ReadonlyArray<
		| (CompilerIntegerRange &
				Readonly<
					Record<
						Exclude<
							keyof CompilerIntegerRange,
							"minimum" | "maximum" | "exactSafeIntegers" | "excludesNegativeZero"
						>,
						never
					>
				>)
		| undefined
	>,
): void {
	hasher.int(ranges.length);
	for (const range of ranges) {
		if (range === undefined) hasher.int(TAG_UNDEFINED);
		else {
			hasher.number(range.minimum);
			hasher.number(range.maximum);
		}
	}
}

/**
 * Obligation ids label the recipe or call site that owes a fallback, as
 * `prefix:function:...`, so the Core function number inside them moves with
 * unrelated edits. The other tokens are anchors, kinds and families, hashed as
 * their characters. Nothing here may depend on the digits of a function number,
 * not even the id's length.
 */
function obligationId(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	id: string,
): void {
	const prefixEnd = id.indexOf(":");
	const prefix = prefixEnd < 0 ? id : id.slice(0, prefixEnd);
	const functionToken = prefix === "region-twin" || prefix === "loaded-callee" ? 2 : 1;
	// A guarded direct call also names its candidate targets after the instruction.
	const targetsToken = prefix === "guarded-direct-call" ? 3 : -1;
	hasher.int(-3);
	let token = 0;
	let start = 0;
	while (start <= id.length) {
		let end = id.indexOf(":", start);
		if (end < 0) end = id.length;
		const functions =
			token === functionToken
				? functionNumbers(id, start, end, false)
				: token === targetsToken
					? functionNumbers(id, start, end, true)
					: 0;
		if (functions > 0) {
			hasher.pair(-2, functions);
			let value = 0;
			for (let index = start; index <= end; index++) {
				const code = index < end ? id.charCodeAt(index) : 44;
				if (code === 44) {
					identities.functions.write(hasher, value);
					value = 0;
				} else value = value * 10 + (code - 48);
			}
		} else {
			const words = hasher.reserve(2 + end - start);
			let length = hasher.length;
			words[length++] = -4;
			words[length++] = end - start;
			for (let index = start; index < end; index++)
				words[length++] = id.charCodeAt(index);
			hasher.length = length;
		}
		token++;
		start = end + 1;
	}
	hasher.int(-5);
}

/**
 * How many function numbers `id.slice(start, end)` holds: one decimal number, or a
 * comma-separated list of them when `list` is set; zero when it is anything else.
 */
function functionNumbers(id: string, start: number, end: number, list: boolean): number {
	if (start === end) return 0;
	let count = 1;
	let digits = 0;
	for (let index = start; index < end; index++) {
		const code = id.charCodeAt(index);
		if (code >= 48 && code <= 57) digits++;
		else if (list && code === 44 && digits > 0 && index + 1 < end) {
			digits = 0;
			count++;
		} else return 0;
	}
	return digits === 0 ? 0 : count;
}

function immediate(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	value: CoreImmediate | undefined,
): void {
	if (value === undefined) hasher.int(TAG_UNDEFINED);
	else if (value.kind === "string") {
		hasher.int(7);
		identities.strings.write(hasher, value.index);
	} else structural(hasher, value);
}

/** A recipe table's strings and key classifications, resolved once per root. */
interface RecipeIdentities {
	readonly columns: CoreSpecializationRecipeColumns;
	/** The table's strings by content. */
	readonly strings: IdentityTable;
	/** Payload object keys by string id. */
	readonly fields: Array<FieldName | undefined>;
	/** String ids of the keys and kinds `planObject` treats specially, or -1. */
	readonly kindKey: number;
	readonly idKey: number;
	readonly functionKind: number;
	readonly fallbackKind: number;
	readonly materializeKind: number;
}

function recipeIdentities(
	identities: NativeFunctionKeyIdentities,
	table: CoreSpecializationRecipeTable,
): RecipeIdentities {
	let recipes = identities.recipes.get(table);
	if (recipes === undefined) {
		const columns = coreSpecializationRecipeColumns(table);
		const texts = columns.strings;
		recipes = {
			columns,
			strings: new IdentityTable(texts.length, identities.hashers, (id, hasher) =>
				hasher.string(texts[id]!),
			),
			fields: new Array<FieldName | undefined>(texts.length),
			kindKey: texts.indexOf("kind"),
			idKey: texts.indexOf("id"),
			functionKind: texts.indexOf("function"),
			fallbackKind: texts.indexOf("fallback"),
			materializeKind: texts.indexOf("materialize"),
		};
		identities.recipes.set(table, recipes);
	}
	return recipes;
}

/**
 * One recipe row straight from the table's columns. The row's id names its function
 * and anchors by number and its costs only rank rows, so neither is hashed; the other
 * columns carry the same facts under stable identities.
 */
function recipeRow(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	recipes: RecipeIdentities,
	row: number,
): void {
	const columns = recipes.columns;
	hasher.int(columns.kindIds[row]!);
	identities.functions.write(hasher, columns.functions[row]!);
	recipes.strings.write(hasher, columns.representationStringIds[row]!);
	recipeRange(hasher, columns.anchorOffsets, columns.anchors, row);
	recipeRange(hasher, columns.claimOffsets, columns.claims, row);
	recipeRange(hasher, columns.ordinaryBlockOffsets, columns.ordinaryBlocks, row);
	recipeRange(hasher, columns.exceptionalBlockOffsets, columns.exceptionalBlocks, row);
	const requirementStart = columns.requirementOffsets[row]!;
	const requirementEnd = columns.requirementOffsets[row + 1]!;
	hasher.int(requirementEnd - requirementStart);
	for (let index = requirementStart; index < requirementEnd; index++) {
		hasher.int(columns.requirementValues[index]!);
		recipes.strings.write(hasher, columns.requirementRepresentationStringIds[index]!);
	}
	const targetStart = columns.targetFunctionOffsets[row]!;
	const targetEnd = columns.targetFunctionOffsets[row + 1]!;
	hasher.int(targetEnd - targetStart);
	for (let index = targetStart; index < targetEnd; index++)
		identities.functions.write(hasher, columns.targetFunctions[index]!);
	const words = hasher.reserve(3);
	words[hasher.length] = columns.admissionModes[row]!;
	words[hasher.length + 1] = columns.admissionAnchors[row]!;
	words[hasher.length + 2] = columns.compositions[row]!;
	hasher.length += 3;
	const end = recipePayload(
		identities,
		hasher,
		recipes,
		columns.payloadOffsets[row]!,
		PLAN_PLAIN,
	);
	if (end !== columns.payloadOffsets[row + 1])
		throw new Error(`Native function keys misread recipe row ${row}`);
}

function recipeRange(
	hasher: KeyHasher,
	offsets: Uint32Array,
	values: Int32Array,
	row: number,
): void {
	const start = offsets[row]!;
	const end = offsets[row + 1]!;
	const words = hasher.reserve(1 + end - start);
	let length = hasher.length;
	words[length++] = end - start;
	for (let index = start; index < end; index++) words[length++] = values[index]!;
	hasher.length = length;
}

/**
 * The encoded payload value at `cursor`, classified like `planWalk` classifies the
 * projected value; returns the cursor after it. Guards and proofs are objects the
 * table shares across rows, so they enter once per root.
 */
function recipePayload(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	recipes: RecipeIdentities,
	cursor: number,
	kind: number,
): number {
	const { payload } = recipes.columns;
	const tag = payload[cursor++]!;
	switch (tag) {
		case RecipeTag.Undefined:
			hasher.int(TAG_UNDEFINED);
			return cursor;
		case RecipeTag.False:
			hasher.int(TAG_FALSE);
			return cursor;
		case RecipeTag.True:
			hasher.int(TAG_TRUE);
			return cursor;
		case RecipeTag.Number: {
			const value = payload[cursor++]!;
			if (kind === PLAN_CORE_FUNCTION) identities.functions.write(hasher, value);
			else if (kind === PLAN_EXECUTION_FUNCTION)
				executionFunction(identities, hasher, value);
			else if (kind === PLAN_STRING && value >= 0)
				identities.strings.write(hasher, value);
			else hasher.number(value);
			return cursor;
		}
		case RecipeTag.String:
			hasher.int(9);
			recipes.strings.write(hasher, payload[cursor++]!);
			return cursor;
		case RecipeTag.Guard:
			sharedPlanObject(
				identities,
				hasher,
				recipes.columns.guards[payload[cursor++]!]!,
				undefined,
				undefined,
			);
			return cursor;
		case RecipeTag.Proof:
			sharedPlanObject(
				identities,
				hasher,
				recipes.columns.proofs[payload[cursor++]!]!,
				undefined,
				undefined,
			);
			return cursor;
		case RecipeTag.Array: {
			const length = payload[cursor++]!;
			hasher.pair(TAG_ARRAY, length);
			for (let index = 0; index < length; index++)
				cursor = recipePayload(identities, hasher, recipes, cursor, kind);
			return cursor;
		}
		case RecipeTag.Object:
			return recipePayloadObject(identities, hasher, recipes, cursor);
	}
	throw new Error(`Native function keys cannot read recipe payload tag ${tag}`);
}

/** An encoded payload object, with `planObject`'s function scopes and obligation ids. */
function recipePayloadObject(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	recipes: RecipeIdentities,
	start: number,
): number {
	const { payload, strings } = recipes.columns;
	const count = payload[start]!;
	let objectKind = -1;
	if (recipes.kindKey >= 0) {
		let cursor = start + 1;
		for (let entry = 0; entry < count; entry++) {
			const key = payload[cursor++]!;
			if (key === recipes.kindKey && payload[cursor] === RecipeTag.String)
				objectKind = payload[cursor + 1]!;
			cursor = skipRecipePayload(payload, cursor);
		}
	}
	const functionScope = objectKind >= 0 && objectKind === recipes.functionKind;
	const obligation =
		objectKind >= 0 &&
		(objectKind === recipes.fallbackKind || objectKind === recipes.materializeKind);
	const pool = identities.hashers;
	hasher.int(TAG_OBJECT);
	let cursor = start + 1;
	for (let entry = 0; entry < count; entry++) {
		const key = payload[cursor++]!;
		const field = (recipes.fields[key] ??= pool.field(strings[key]!));
		if (field.plan === PLAN_UNREAD) {
			cursor = skipRecipePayload(payload, cursor);
			continue;
		}
		hasher.pair(field.a, field.b);
		if (obligation && key === recipes.idKey && payload[cursor] === RecipeTag.String) {
			obligationId(identities, hasher, strings[payload[cursor + 1]!]!);
			cursor += 2;
		} else
			cursor = recipePayload(
				identities,
				hasher,
				recipes,
				cursor,
				functionScope && key === recipes.idKey ? PLAN_CORE_FUNCTION : field.plan,
			);
	}
	hasher.int(TAG_END);
	return cursor;
}

function skipRecipePayload(payload: Float64Array, cursor: number): number {
	const tag = payload[cursor++]!;
	switch (tag) {
		case RecipeTag.Undefined:
		case RecipeTag.False:
		case RecipeTag.True:
			return cursor;
		case RecipeTag.Number:
		case RecipeTag.String:
		case RecipeTag.Guard:
		case RecipeTag.Proof:
			return cursor + 1;
		case RecipeTag.Array: {
			const length = payload[cursor++]!;
			for (let index = 0; index < length; index++)
				cursor = skipRecipePayload(payload, cursor);
			return cursor;
		}
		case RecipeTag.Object: {
			const count = payload[cursor++]!;
			for (let entry = 0; entry < count; entry++)
				cursor = skipRecipePayload(payload, cursor + 1);
			return cursor;
		}
	}
	throw new Error(`Native function keys cannot read recipe payload tag ${tag}`);
}

/** Key one function from its Core body and the plan rows lowering reads. */
export function nativeFunctionKey(
	identities: NativeFunctionKeyIdentities,
	inputs: NativeFunctionKeyInputs,
): string {
	const hasher = identities.hashers.acquire();
	try {
		return functionKey(identities, inputs, hasher);
	} finally {
		identities.hashers.release();
	}
}

function functionKey(
	identities: NativeFunctionKeyIdentities,
	inputs: NativeFunctionKeyInputs,
	hasher: KeyHasher,
): string {
	const { fn } = inputs;
	const kernel = fn.kernel;
	const metadata = fn.metadata;
	hasher.pair(identities.rootA, identities.rootB);
	identities.functions.write(hasher, fn.id);
	hasher.int(inputs.flags);
	hasher.string(metadata.sourcePath);
	if (metadata.nameStringIndex >= 0)
		identities.strings.write(hasher, metadata.nameStringIndex);
	else hasher.int(metadata.nameStringIndex);
	hasher.int(
		(fn.isGenerator ? 1 : 0) |
			(fn.isAsync ? 2 : 0) |
			(metadata.mappedArguments ? 4 : 0) |
			(metadata.strict ? 8 : 0) |
			(metadata.sourceStrict ? 16 : 0) |
			(metadata.isClassConstructor ? 32 : 0) |
			(metadata.isDerivedConstructor ? 64 : 0) |
			(metadata.hasPrototype ? 128 : 0) |
			(metadata.lexicalThis ? 256 : 0) |
			(metadata.toolchain === true ? 512 : 0) |
			(metadata.directEvalBridge === true ? 1024 : 0),
	);
	hasher.int(fn.parameterCount);
	hasher.number(metadata.length);
	hasher.int(metadata.capturedCount);
	structural(hasher, metadata.mappedArgumentSlots);
	if (metadata.canonicalPlatformSource !== undefined)
		hasher.string(metadata.canonicalPlatformSource);
	for (let index = 0; index < fn.parameterCount; index++) {
		const value = kernel.functionParameter(index);
		hasher.pair(value, kernel.valueRepresentation(value));
	}
	hasher.int(inputs.blockOrder.length);
	for (const block of inputs.blockOrder) coreBlock(identities, hasher, fn, block);
	hasher.int(inputs.recipeRows.length);
	if (inputs.recipeRows.length > 0) {
		const recipes = recipeIdentities(identities, inputs.recipeTable);
		for (const row of inputs.recipeRows) recipeRow(identities, hasher, recipes, row);
	}
	instructionFacts(hasher, inputs.instructionFacts);
	for (const [field, value] of inputs.plans) {
		const lanes = identities.hashers.field(field);
		hasher.pair(lanes.a, lanes.b);
		planWalk(identities, hasher, value, lanes.plan);
	}
	hasher.int(inputs.directEntryPlans.length);
	for (const entry of inputs.directEntryPlans)
		planObject(identities, hasher, entry, "callSites", "cost");
	hasher.int(inputs.directEntryTargets.size);
	for (const [instruction, { target, guarded }] of inputs.directEntryTargets) {
		hasher.int(instruction);
		identities.functions.write(hasher, target);
		const entryId = inputs.directEntryIds.get(instruction);
		hasher.pair(guarded ? 1 : 0, entryId ?? -1);
		// The caller binds to the callee entry's ABI, not to the callee's other callers.
		const entry =
			entryId === undefined ? undefined : identities.entries.get(target)?.get(entryId);
		if (entry === undefined) hasher.int(TAG_UNDEFINED);
		else sharedPlanObject(identities, hasher, entry, "callSites", "cost");
	}
	hasher.int(inputs.layoutSites?.size ?? -1);
	for (const [instruction, site] of inputs.layoutSites ?? []) {
		hasher.int(instruction);
		const { candidates } = site as {
			readonly candidates: ReadonlyArray<{
				readonly layout: number;
				readonly index: number;
			}>;
		};
		hasher.int(candidates.length);
		for (const candidate of candidates) {
			identities.layoutIdentities.write(hasher, candidate.layout);
			hasher.int(candidate.index);
		}
		// Accessors are the layouts' own objects, shared by every site that reads them.
		const { accessors } = site as { readonly accessors?: ReadonlyArray<object | null> };
		if (accessors === undefined) hasher.int(TAG_UNDEFINED);
		else {
			hasher.pair(TAG_ARRAY, accessors.length);
			for (const accessor of accessors) {
				if (accessor === null) hasher.int(TAG_NULL);
				else sharedPlanObject(identities, hasher, accessor, undefined, undefined);
			}
		}
		planObject(identities, hasher, site as object, "candidates", "accessors");
	}
	hasher.int(inputs.layoutMethodCalls?.size ?? -1);
	for (const [instruction, targets] of inputs.layoutMethodCalls ?? []) {
		hasher.pair(instruction, targets.length);
		for (const target of targets) executionFunction(identities, hasher, target);
	}
	return hasher.finish();
}

/**
 * One block's parameters, handler and instructions, written straight from the
 * kernel's columns.
 */
function coreBlock(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	fn: CoreFunctionStore,
	block: CoreBlockId,
): void {
	const kernel = fn.kernel;
	const parameterStart = kernel.blockParameterStart(block);
	const parameterCount = kernel.blockParameterCount(block);
	const handlerStart = kernel.blockHandlerArgumentStart(block);
	const handlerCount = kernel.blockHandlerArgumentCount(block);
	let words = hasher.reserve(4 + 3 * parameterCount + handlerCount);
	let length = hasher.length;
	words[length++] = block;
	words[length++] = parameterCount;
	for (let index = parameterStart; index < parameterStart + parameterCount; index++) {
		const value = kernel.blockParameterValue(index);
		words[length++] = value;
		words[length++] = kernel.blockParameterRole(index);
		words[length++] = kernel.valueRepresentation(value);
	}
	words[length++] = kernel.blockHandlerBlock(block) ?? -1;
	words[length++] = handlerCount;
	for (let index = handlerStart; index < handlerStart + handlerCount; index++)
		words[length++] = kernel.handlerArgumentAt(index);
	hasher.length = length;
	for (
		let index = kernel.blockFirstInstruction(block);
		index >= 0;
		index = kernel.instructionNext(index as CoreInstructionId)
	) {
		const instruction = index as CoreInstructionId;
		const opcode = kernel.instructionOpcode(instruction);
		const operandStart = kernel.instructionOperandStart(instruction);
		const operandCount = kernel.instructionOperandCount(instruction);
		const resultStart = kernel.instructionResultStart(instruction);
		const resultCount = kernel.instructionResultCount(instruction);
		words = hasher.reserve(6 + operandCount + 2 * resultCount);
		length = hasher.length;
		words[length++] = instruction;
		words[length++] = opcode;
		words[length++] = kernel.instructionEffectRefinementRef(instruction);
		words[length++] = operandCount;
		for (let index = operandStart; index < operandStart + operandCount; index++)
			words[length++] = kernel.operandAt(index);
		words[length++] = resultCount;
		for (let index = resultStart; index < resultStart + resultCount; index++) {
			const value = kernel.resultAt(index);
			words[length++] = value;
			words[length++] = kernel.valueRepresentation(value);
		}
		const position = kernel.instructionSourcePosition(instruction);
		if (position < 0) words[length++] = position;
		hasher.length = length;
		if (position >= 0) identities.positions.write(hasher, position);
		if (opcode < 0) terminator(identities, hasher, fn, instruction);
		else {
			const attributes: CoreInstructionAttributes | undefined =
				kernel.instructionAttributes(instruction);
			if (attributes === undefined) hasher.int(TAG_UNDEFINED);
			else attributeObject(identities, hasher, opcode, attributes, 0);
		}
	}
}

function terminator(
	identities: NativeFunctionKeyIdentities,
	hasher: KeyHasher,
	fn: CoreFunctionStore,
	instruction: CoreInstructionId,
): void {
	const kernel = fn.kernel;
	const edgeStart = kernel.terminatorEdgeStart(instruction);
	const edgeCount = kernel.terminatorEdgeCount(instruction);
	hasher.int(edgeCount);
	for (let edge = edgeStart; edge < edgeStart + edgeCount; edge++) {
		const argumentStart = kernel.terminatorEdgeArgumentStart(edge);
		const argumentCount = kernel.terminatorEdgeArgumentCount(edge);
		const words = hasher.reserve(2 + argumentCount);
		let length = hasher.length;
		words[length++] = kernel.terminatorEdgeBlock(edge);
		words[length++] = argumentCount;
		for (let index = argumentStart; index < argumentStart + argumentCount; index++)
			words[length++] = kernel.operandAt(index);
		hasher.length = length;
		immediate(identities, hasher, kernel.terminatorEdgeCaseValue(edge));
	}
	const fact = kernel.terminatorFact(instruction);
	if (fact === undefined) hasher.int(-1);
	else structural(hasher, fn.fact(fact));
}
