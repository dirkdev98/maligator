import type { FfiDirectEntry } from "../../build-config-values.ts";
import type { DirectBuiltinOperationId } from "./builtin-registry.ts";
import type { KnownBuiltinCall } from "./compiler-facts.ts";
import type { InstructionFacts } from "./instruction-facts.ts";
import type { KnownBuiltinError } from "./known-builtin-errors.ts";
import type { KnownArgumentMode } from "./known-operations.ts";
import type { StaticDataQueryKind } from "./static-data-query.ts";

export const MAX_PRECISE_NUMBER_SUM_INPUTS = 64;
// Bounded operands limit native and interpreter stack/root scratch.
export const MAX_STRING_CONCAT_INPUTS = 64;
// Keep in sync with runtime/src/heap_string.h.
export const MAX_STRING_CODE_UNITS = 2 ** 31 - 1;

// Wire order must match wire_unops in runtime/src/vm_load.c.
export const COMPILER_UNARY_OPERATORS = [
	"!",
	"-",
	"+",
	"~",
	"typeof",
	"tonumeric",
	"increment",
	"decrement",
	"tostring",
	"stringLength",
] as const;

/**
 * Protector families a compiled speculation can check at runtime. A speculation
 * names the narrowest one that covers what it skips. `watched-methods` covers the
 * identities of built-in methods and survives a polyfill that only adds names;
 * `array-iteration` and `generator-protocol` also survive replacing unrelated
 * built-in methods. `primordial-bindings` adds the global bindings such as `Math`
 * to `watched-methods`, so a global namespace call needs no load.
 */
export type GuardedSemanticEpochFamily =
	| "watched-methods"
	| "array-elements"
	| "array-iteration"
	| "generator-protocol"
	| "primordial-bindings";

/** Each family's `MalSemanticDependencyMask` bit in runtime/src/vm.h. */
export const GUARDED_SEMANTIC_EPOCH_MASKS = {
	"watched-methods": 2,
	"array-elements": 4,
	"array-iteration": 8,
	"generator-protocol": 16,
	"primordial-bindings": 32,
} as const satisfies Record<GuardedSemanticEpochFamily, number>;

/** Number-valued typed arrays in compiler artifact tag order. */
export const NUMERIC_TYPED_ARRAY_KINDS = [
	"Int8Array",
	"Uint8Array",
	"Uint8ClampedArray",
	"Int16Array",
	"Uint16Array",
	"Int32Array",
	"Uint32Array",
	"Float32Array",
	"Float64Array",
	"Float16Array",
] as const;
export type CompilerNumericTypedArrayKind = (typeof NUMERIC_TYPED_ARRAY_KINDS)[number];

export type CompilerExactCollectionBrand = "Map" | "Set" | "WeakMap" | "WeakSet";

/**
 * Non-observable read probes, in wire order. Named, getter, and setter probes name
 * a static property and own a property cache row; getter and setter probes answer
 * the accessor a static load or store would call. The has-instance probe reads an
 * own data method without invoking any getter or proxy trap.
 */
export const PROBE_READ_KINDS = [
	"private",
	"named",
	"indexed",
	"getter",
	"setter",
	"has-instance",
] as const;
export type ProbeReadKind = (typeof PROBE_READ_KINDS)[number];
export type NamedProbeReadKind = "named" | "getter" | "setter";

export function probeReadKindIsNamed(kind: ProbeReadKind): kind is NamedProbeReadKind {
	return kind === "named" || kind === "getter" || kind === "setter";
}

export function probeReadIsNamed<T extends { readonly readKind: ProbeReadKind }>(
	probe: T,
): probe is Extract<T, { readonly readKind: NamedProbeReadKind }> {
	return probeReadKindIsNamed(probe.readKind);
}

export type CompilerImmediateValue =
	| { kind: "undefined" }
	| { kind: "null" }
	| { kind: "boolean"; value: boolean }
	| { kind: "number"; value: number }
	| { kind: "string"; index: number };

export type CompilerTypeofResult =
	| "undefined"
	| "object"
	| "boolean"
	| "number"
	| "string"
	| "symbol"
	| "bigint"
	| "function";

/** One guarded initial shaped-object slot candidate retained by target lowering. */
export interface CompilerKnownOwnSlotCandidate {
	readonly shapeFunctionIndex: number;
	readonly shapeInstruction: number;
	readonly slot: number;
}

/** Bounded polymorphic own-slot certificate; every candidate retains fallback. */
export interface CompilerKnownOwnSlot {
	readonly candidates: ReadonlyArray<CompilerKnownOwnSlotCandidate>;
}

/**
 * COMPILE-ONLY class-member site: per candidate, the ordinal of a class layout in
 * the native plan and the slot (field) or method ordinal (method) it licenses once
 * the runtime has admitted a receiver of that layout. Every site keeps its fallback.
 */
export interface CompilerClassLayoutSite {
	/** An `accessor` site is a call of the method ordinal `index` on its receiver. */
	readonly kind: "slot" | "method" | "accessor";
	readonly candidates: ReadonlyArray<{ readonly layout: number; readonly index: number }>;
	/**
	 * COMPILE-ONLY: for an `accessor` site, each candidate's accessor from its layout's
	 * `accessors`, which own them; null where the layout has none. Artifacts store only
	 * the layouts' copy and decoding links sites back to it.
	 */
	readonly accessors?: ReadonlyArray<CompilerClassAccessor | null>;
	/**
	 * For an `accessor` site with named reads, its first cache row past the calling
	 * function's own rows; each named step of each arm takes the next one in order.
	 */
	readonly row?: number;
}

/** The private cache rows an accessor site's named reads use, arm after arm. */
export function classAccessorSiteRows(site: CompilerClassLayoutSite): number {
	let rows = 0;
	for (const accessor of site.accessors ?? []) rows += classAccessorNamedReads(accessor);
	return rows;
}

/** The cache rows one arm's named reads take, in step order. */
export function classAccessorNamedReads(accessor: CompilerClassAccessor | null): number {
	let rows = 0;
	for (const step of accessor?.steps ?? []) if (step.kind === "named") rows++;
	return rows;
}

/** An accessor site with its candidates' current accessors from `layouts`. */
export function linkClassAccessorSite(
	site: CompilerClassLayoutSite,
	layouts: ReadonlyArray<{
		readonly accessors?: ReadonlyArray<CompilerClassAccessor | null>;
	}>,
): CompilerClassLayoutSite {
	return {
		...site,
		accessors: site.candidates.map(
			({ layout, index }) => layouts[layout]?.accessors?.[index] ?? null,
		),
	};
}

/** An operand of a class accessor read: the receiver, a call argument, an earlier step or a constant. */
export type CompilerClassAccessorValue =
	| { readonly kind: "receiver" }
	| { readonly kind: "argument"; readonly index: number }
	| { readonly kind: "step"; readonly index: number }
	| { readonly kind: "int32"; readonly value: number }
	| { readonly kind: "string"; readonly stringIndex: number }
	| { readonly kind: "undefined" }
	| { readonly kind: "null" };

export const COMPILER_CLASS_ACCESSOR_COMPARISONS = [
	"<",
	"<=",
	">",
	">=",
	"==",
	"===",
	"!=",
	"!==",
] as const;

export type CompilerClassAccessorComparison =
	(typeof COMPILER_CLASS_ACCESSOR_COMPARISONS)[number];

/**
 * One step of a class method's guarded read path, relative to its layout. `slot` reads
 * the receiver's layout slot, which the cell's shape guard licenses; a `compare` yields a
 * boolean and admits only Numbers, or a nil test against an `undefined` or `null`
 * constant. A step that cannot complete, or a `require` that fails, makes the original
 * call instead, so the method keeps its own throws and slow paths.
 */
export type CompilerClassAccessorStep =
	| { readonly kind: "slot"; readonly slot: number }
	| {
			readonly kind: "named";
			readonly object: CompilerClassAccessorValue;
			readonly stringIndex: number;
	  }
	| {
			readonly kind: "element";
			readonly object: CompilerClassAccessorValue;
			readonly key: CompilerClassAccessorValue;
	  }
	| {
			readonly kind: "compare";
			readonly operator: CompilerClassAccessorComparison;
			readonly left: CompilerClassAccessorValue;
			readonly right: CompilerClassAccessorValue;
	  }
	| {
			readonly kind: "require";
			readonly condition: CompilerClassAccessorValue;
			readonly truthy: boolean;
	  }
	| {
			readonly kind: "select";
			readonly condition: CompilerClassAccessorValue;
			readonly consequent: CompilerClassAccessorValue;
			readonly alternate: CompilerClassAccessorValue;
	  };

/**
 * COMPILE-ONLY: what a class method computes when its guards pass, as reads that never
 * write, allocate or run user code. A caller that checks the callee and receiver against
 * the method's class cell may run it in place of the call.
 */
export interface CompilerClassAccessor {
	readonly steps: ReadonlyArray<CompilerClassAccessorStep>;
	readonly result: CompilerClassAccessorValue;
}

/** Relocates an accessor's string constants; undefined when one of them has no new index. */
export function mapClassAccessorStrings(
	accessor: CompilerClassAccessor,
	map: (stringIndex: number) => number | undefined,
): CompilerClassAccessor | undefined {
	let complete = true;
	const value = (operand: CompilerClassAccessorValue): CompilerClassAccessorValue => {
		if (operand.kind !== "string") return operand;
		const stringIndex = map(operand.stringIndex);
		if (stringIndex === undefined) complete = false;
		return { kind: "string", stringIndex: stringIndex ?? 0 };
	};
	const steps = accessor.steps.map((step): CompilerClassAccessorStep => {
		switch (step.kind) {
			case "slot":
				return step;
			case "named": {
				const stringIndex = map(step.stringIndex);
				if (stringIndex === undefined) complete = false;
				return {
					kind: "named",
					object: value(step.object),
					stringIndex: stringIndex ?? 0,
				};
			}
			case "element":
				return { kind: "element", object: value(step.object), key: value(step.key) };
			case "compare":
				return { ...step, left: value(step.left), right: value(step.right) };
			case "require":
				return { ...step, condition: value(step.condition) };
			case "select":
				return {
					kind: "select",
					condition: value(step.condition),
					consequent: value(step.consequent),
					alternate: value(step.alternate),
				};
		}
	});
	const result = value(accessor.result);
	return complete ? { steps, result } : undefined;
}

/** One layout admitted by a shared exact-shape case selector. */
export interface CompilerShapeCaseCandidate {
	readonly shapeFunctionIndex: number;
	readonly shapeInstruction: number;
}

export interface CompilerNumericSortCallback {
	readonly viaCall?: true;
	readonly operation: "sort" | "toSorted";
	readonly entries: ReadonlyArray<{
		readonly functionIndex: number;
		readonly entryId: number;
	}>;
}

export type CompilerInstruction = CompilerOperation & {
	readonly sourceCall?: number;
	readonly facts?: InstructionFacts;
};

type CompilerOperation =
	| {
			/**
			 * Source-position marker — carries no runtime opcode. Records the
			 * interned source position (an index into program.sourcePositions) of
			 * the statement that follows. lowerFunctionToBytecodeFunction consumes these
			 * into the per-function position table (which drives VM stack traces and
			 * the native backend's `pos` writes) and strips them from the bytecode,
			 * so the VM never dispatches one. Core construction strips it into source
			 * metadata before optimization and allocation.
			 */
			type: "sourcePos";
			pos: number;
	  }
	| {
			/**
			 * COMPILE-ONLY: keep traced registers reachable through every preceding
			 * safepoint until this marker. Execution liveness consumes the reads and
			 * runtime/native lowering strips the marker without emitting an opcode.
			 */
			type: "rootUse";
			registers: [number, ...Array<number>];
	  }
	| {
			type: "move";

			// [dest, source]
			registers: [number, number];
			/** Verified Core claim consumed by the native boxed-to-scalar conversion. */
			exactScalarAfterTdz?: {
				readonly kind: "int32" | "number" | "boolean" | "string";
				readonly coreInstruction: number;
			};
	  }
	| {
			type: "return";

			// [return value]
			registers: [number];
	  }
	| {
			type: "jumpIf";

			// [ifTrueRegister]
			registers: [number];

			// [jumpTarget];
			blocks: [number];
	  }
	| {
			type: "jump";

			// [jumpTarget]
			blocks: [number];
	  }
	| {
			// Slot identities relocate with the image and cannot be folded as numeric literals.
			type: "loadGlobalIndex";
			registers: [number];
			index: number;
	  }
	| {
			type: "createNumber";

			// [destination]
			registers: [number];

			value: number;
			commonJSModule?: true;
	  }
	| {
			type: "createF64";

			// [destination]
			registers: [number];

			value: number;
	  }
	| {
			type: "createBoolean";

			// [destination]
			registers: [number];

			value: boolean;
	  }
	| {
			type: "createString";

			// [destination]
			registers: [number];

			stringIndex: number;
	  }
	| {
			type: "createBigint";

			// [destination]
			registers: [number];

			// Index into the program's immortal bigint constant pool.
			bigintIndex: number;
	  }
	| {
			type: "createObject";

			// With slotReserve, the first input supplies only the initial spread's capacity.
			// Remaining inputs are finite-region Number guards.
			registers: [number, ...Array<number>];
			slotReserve?: number;
			hasComputedLiteralKeys?: true;
	  }
	| {
			type: "createBaseConstructReceiver";
			// [destination, new.target]
			registers: [number, number];
			constructorSlotReserve: number;
	  }
	| {
			// A fully static data-property object literal: all keys are known
			// non-index strings, so the final shape is built once and the slots are
			// filled directly, skipping per-property defineProperty transitions.
			type: "createObjectShaped";

			// [destination, ...valueRegisters] — one value register per key, in order
			registers: [number, ...Array<number>];

			// String-constant index of each key, parallel to the value registers.
			keyStringIndices: Array<number>;
	  }
	| {
			type: "createObjectWithStaticKeys";
			registers: [number, ...Array<number>];
			// Nonnegative string constants and complemented well-known primordial node indices.
			keyIndices: Array<number>;
	  }
	| {
			type: "createArray";
			/** COMPILE-ONLY: a pristine empty Array is immediately followed by an
			 * exact canonical `[0, length)` indexed fill. Native code may reserve the
			 * final dense capacity before executing the otherwise-unchanged loop. */
			freshDenseReserveLength?: number;
			// [destination]
			registers: [number];

			length: number;
	  }
	| {
			type: "createArrayFromIterable";
			/** Elements the literal appends after the spread; the result reserves them. */
			reserve?: number;
			// [destination, source, ...elements before the spread]
			registers: [number, number, ...Array<number>];
	  }
	| {
			type: "instantiateLiteralTemplate";
			/** Private GC-rooted slot, present only after Core proves identity cannot escape. */
			cacheSlot?: number;

			// [destination]
			registers: [number];

			// Offset into the program's literal-template pool.
			templateOffset: number;
	  }
	| {
			type: "getOwnDescriptorValue";
			registers: [number, number, number];
			optional: boolean;
	  }
	| {
			type: "queryStaticData";
			registers: [number, number, number];
			templateOffset: number;
			queryKind: StaticDataQueryKind;
	  }
	| {
			// Build an `import * as ns` module namespace exotic object. Each export
			// names a string constant and the global slot holding its live value.
			type: "createModuleNamespace";
			cacheSlot?: number;

			// [destination]
			registers: [number];

			exports: Array<{ nameStringIndex: number; slot: number }>;
	  }
	| {
			// Build (and cache, per call site) a tagged-template strings object: a
			// frozen array of the cooked strings with a frozen `.raw` array of the
			// raw strings. `cacheSlot` is a dedicated global slot the runtime fills
			// on first evaluation so the object identity is stable across calls. A
			// cooked index of -1 means the cooked value is `undefined` (an invalid
			// escape sequence, legal only in a tagged template).
			type: "createTemplateObject";

			// [destination]
			registers: [number];

			cacheSlot: number;
			cookedIndices: Array<number>;
			rawIndices: Array<number>;
	  }
	| {
			type: "createUndefined";

			// [destination]
			registers: [number];
	  }
	| {
			// The uninitialized ("empty") sentinel for a binding in its temporal
			// dead zone. Stored into let/const/class binding slots before the
			// declaration runs; reading one (via throwIfTdz) throws ReferenceError.
			type: "createEmpty";

			// [destination]
			registers: [number];
	  }
	| {
			type: "createNull";

			// [destination]
			registers: [number];
	  }
	| {
			type: "createFunction";

			// [destination]
			registers: [number];

			functionIndex: number;
			/**
			 * NATIVE-ONLY: every use of the closure is an exact call that native code
			 * enters from the owner scope, so the object is created only when that
			 * scope cannot supply the closure's creation environment.
			 */
			directClosure?: true;
	  }
	| {
			type: "createArgumentsObject";

			// [destination]
			registers: [number];
	  }
	| {
			// Direct non-escaping `arguments.length` from frame metadata.
			type: "loadArgumentCount";
			registers: [number];
	  }
	| {
			// Direct non-escaping `arguments[index]` from the retained argument slice.
			type: "loadArgument";
			registers: [number];
			index: number;
	  }
	| {
			/** Read the retained incoming slice; invalid indices produce undefined without coercion. */
			type: "loadDynamicArgument";
			registers: [number, number];
	  }
	| {
			// Direct static index read. Supplied indexes use the optional live mapped
			// value; missing indexes lazily materialize and cache the arguments object.
			type: "loadStaticArgument";
			// [destination, updated fallback cache, mapped value or -1,
			// previous fallback cache]. The duplicated cache operand makes its
			// read/write contract explicit to Core dataflow and allocation.
			registers: [number, number, number, number];
			index: number;
	  }
	| {
			type: "loadThis";

			// [destination]
			registers: [number];
	  }
	| {
			type: "baseConstructResult";
			// [destination, receiver, returned value]
			registers: [number, number, number];
	  }
	| {
			type: "guardBaseConstructorLayout";
			// [destination (boolean), callee]
			registers: [number, number];
			functionIndex: number;
			keyStringIndices: ReadonlyArray<number>;
			methodStringIndex?: number;
			methodFunctionIndex?: number;
	  }
	| {
			// Speculative-call-inlining guard (produced by the inliner, not the front end):
			// dst := callee is a function object with `functionIndex`. Feeds a jumpIf that
			// picks the inlined body vs the deopt call.
			type: "guardFunctionIndex";
			// [destination (boolean), callee]
			registers: [number, number];
			functionIndex: number;
	  }
	| {
			// dst := callee is a function object with `functionIndex` whose creation
			// environment resolves `ownerFunctionIndex` to the same scope as the executing
			// frame. A copy of its body then reads and writes the bindings the call would.
			type: "guardClosureEnvironment";
			// [destination (boolean), callee]
			registers: [number, number];
			functionIndex: number;
			ownerFunctionIndex: number;
	  }
	| {
			// dst := callee is a bound function exotic object with exactly
			// `boundArgumentCount` bound arguments. Its internal slots never change, so
			// a call through it may call its target directly with them.
			type: "guardBoundFunction";
			// [destination (boolean), callee]
			registers: [number, number];
			boundArgumentCount: number;
	  }
	| {
			// dst := a bound function's internal slot: 0 is [[BoundTargetFunction]], 1
			// [[BoundThis]] and 2 + i [[BoundArguments]][i]. Undefined for any other value
			// or a missing argument, so the read is safe wherever it moves.
			type: "loadBoundFunctionSlot";
			// [destination, callee]
			registers: [number, number];
			slot: number;
			// Core's hint of the target's script function; not part of the operation.
			functionIndex?: number;
	  }
	| {
			// Pure exact-shape selector shared by a bounded cluster of static loads.
			// Returns the matching candidate index or -1 for the generic path.
			type: "selectShapeCase";
			// [destination (i32), object]
			registers: [number, number];
			shapeCaseCandidates: ReadonlyArray<CompilerShapeCaseCandidate>;
	  }
	| {
			// Synthetic lexical scopes use negative IDs to stay separate from function
			// environments. envPush creates a child scope; envCopy replaces the current
			// loop scope with a sibling retaining its bindings; envPop restores the parent.
			type: "envPush" | "envCopy";
			scopeId: number;
			slotCount: number;
	  }
	| {
			type: "envPop";
	  }
	| {
			// A handler runs in the environment its try statement had, whatever scopes
			// the throw left on the chain. envSave reads the activation's environment
			// before the protected range; envRestore reinstates it after `catch`.
			type: "envSave";
			// [destination]
			registers: [number];
	  }
	| {
			type: "envRestore";
			// [saved environment]
			registers: [number];
	  }
	| {
			/**
			 * A static C binding whose conversions and callbacks cannot enter JavaScript.
			 * Arguments exclude the callee and receiver; late lowering supplies the import.
			 */
			type: "callForeign";
			foreignSlot: number;
			registers: [number, ...Array<number>];
			foreignCall?: Pick<FfiDirectEntry, "symbol" | "arity" | "scalar">;
			immediateValues?: Array<CompilerImmediateValue | undefined>;
	  }
	| {
			type: "call";

			// [destination, callee, this, ...arguments]
			registers: [number, number, number, ...Array<number>];
			/** COMPILE-ONLY: this call is the semantic fallback for a guarded inline path. */
			guardedInlineFallback?: true;
			/**
			 * Canonical fact-system call target. Consumers must validate the identity
			 * proof and preserve its fallback obligation before specializing the call.
			 */
			knownBuiltinCall?: KnownBuiltinCall;
			/**
			 * COMPILE-ONLY: the receiver has this immutable collection brand on every
			 * reaching path. Native lowering may omit receiver/weak-kind guards while
			 * retaining the loaded-callee identity fallback.
			 */
			exactCollectionReceiver?: CompilerExactCollectionBrand;
			/**
			 * COMPILE-ONLY: the exact ordinary script-function index held by the callee.
			 * Closed callee-target analysis has ruled out every mismatch, so native
			 * lowering enters this target without an identity guard or dispatch fallback.
			 */
			directFunctionIndex?: number;
			/**
			 * COMPILE-ONLY: sorted finite script candidates for an open callee. Native
			 * lowering guards the live function identity and retains generic fallback.
			 */
			guardedFunctionIndices?: ReadonlyArray<number>;
			/** Native-only ABI sibling selected for this exact direct target. */
			directEntryId?: number;
			/**
			 * COMPILE-ONLY: the callee is a C library import, so native lowering calls the
			 * binding's direct entry with the arguments instead of the function object.
			 */
			foreignCall?: Pick<FfiDirectEntry, "symbol" | "arity" | "scalar">;
			/**
			 * NATIVE-ONLY: the exact target is a direct closure created by this function's
			 * activation; an empty callee means its environment comes from that scope.
			 */
			directClosureOwner?: number;
			/** COMPILE-ONLY: the callee is a class method load on this call's receiver. */
			classLayout?: CompilerClassLayoutSite;
			numericSortCallback?: CompilerNumericSortCallback;
			/**
			 * COMPILE-ONLY: this is an exact `target.call(thisArg, ...args)` property-call
			 * shape. Native lowering guards the loaded method against the retained
			 * %Function.prototype.call% before calling `target` with shifted arguments.
			 */
			directFunctionCall?: true;
			/** Script target whose index directFunctionCall checks against the loaded function. */
			directCallTargetFunctionIndex?: number;
			/**
			 * COMPILE-ONLY: exact ordinary script target of the callback argument for a
			 * statically identified callback-driving builtin. Native lowering may carry
			 * this proof into the builtin's repeated callback seam without a guard.
			 */
			directCallbackFunctionIndex?: number;
			/**
			 * COMPILE-ONLY: the Number position is statically known to be an exact
			 * non-negative integer and, for `inBounds`, below this primitive String
			 * receiver's length on every path reaching the call.
			 */
			directStringCharCodeAtPosition?: "inBounds";
			/** COMPILE-ONLY: values embedded in place of the parallel register operands. */
			immediateValues?: Array<CompilerImmediateValue | undefined>;
	  }
	| {
			/**
			 * A locked canonical unary Math call after its identity, exact arity, and
			 * Number representation obligations have all been discharged. The ordinary
			 * namespace/property/call twin has been removed; this operation cannot invoke
			 * user code or coerce its operand.
			 */
			type: "mathUnaryNumber";
			// [destination, operand]
			registers: [number, number];
			operation: string;
	  }
	| {
			/** Locked two-Number Math.min/Math.max with no remaining fallback edge. */
			type: "mathBinaryNumber";
			// [destination, left, right]
			registers: [number, number, number];
			operation: string;
	  }
	| {
			type: "builtinError";
			// The unreachable normal result keeps SSA replacement independent of handler CFG edits.
			registers: [number];
			error: KnownBuiltinError;
	  }
	| {
			type: "preparedStringCompare";
			registers: [number, number, number];
			stringIndex: number;
			options: number;
	  }
	| {
			type: "preciseNumberSum";
			registers: [number, ...Array<number>];
	  }
	| {
			type: "stringConcatLength";
			registers: [number, number, number];
			followingQuasiLength: number;
	  }
	| {
			type: "concatStrings";
			// Inputs must be non-Symbol primitives. A caller must finish any user coercion first.
			registers: [number, number, number, ...Array<number>];
	  }
	| {
			type: "callKnown";
			registers: [number, number, ...Array<number>];
			operation: string;
			construct?: true;
			argumentMode?: KnownArgumentMode;
			specialized?: DirectBuiltinOperationId;
			knownBuiltinCall: KnownBuiltinCall;
			immediateValues?: Array<CompilerImmediateValue | undefined>;
	  }
	| {
			type: "construct";

			// [destination, callee, ...arguments]
			registers: [number, number, ...Array<number>];
			/**
			 * COMPILE-ONLY: the exact ordinary script-constructor index held by the
			 * callee. Native lowering guards the live callee before direct construction
			 * and falls back to generic [[Construct]] dispatch on a mismatch.
			 */
			directFunctionIndex?: number;
			/** COMPILE-ONLY: values embedded in place of the parallel register operands. */
			immediateValues?: Array<CompilerImmediateValue | undefined>;
	  }
	| {
			type: "throw";

			// [value]
			registers: [number];
	  }
	| {
			type: "catch";

			// [destination]
			registers: [number];
	  }
	| {
			// Marks the start of a protected instruction range. Lowering turns the
			// marker positions into the static exception handler table.
			type: "tryBegin";

			// [handlerBlock, tryEndBlock]
			// The tryEnd block is referenced here so the optimizer cannot drop
			// it when the try body terminates early (return / throw).
			blocks: [number, number];
	  }
	| {
			// Marks the end of a protected instruction range.
			type: "tryEnd";
	  }
	| {
			type: "loadPrimordial";
			registers: [number];
			nodeIndex: number;
	  }
	| {
			type: "loadIntrinsic";

			// [destination]
			registers: [number];

			intrinsic: CompilerIntrinsic;
	  }
	| {
			type: `load${"Local" | "Captured" | "Global"}`;

			// [destination]
			registers: [number];

			functionIndex?: number;
			index: number;
			/**
			 * NATIVE-ONLY, captured loads: the binding holds this closure, whose owner
			 * may have left the elided-object marker in it. Native code creates the
			 * object here and stores it back, so this load is a collection point.
			 */
			materializeClosure?: number;
	  }
	| {
			// [destination]; the active frame's new.target (undefined for a
			// plain call, the constructor for a `new`/construct activation).
			type: "loadNewTarget";

			registers: [number];
	  }
	| {
			// [destination]; the function object that pushed the active frame. Used
			// to initialize a named function expression's own-name binding to the
			// closure at entry (the interpreter reads frame->callee, compiled reads
			// its callee parameter).
			type: "loadCallee";

			registers: [number];
	  }
	| {
			type: `store${"Local" | "Captured" | "Global"}`;

			// [source]
			registers: [number];

			functionIndex?: number;
			index: number;
	  }
	| {
			type: "loadProperty";

			// [destination, object, key]
			registers: [number, number, number];
			/** COMPILE-ONLY: the receiver is an exact private Array and the key is a
			 * primitive Number. Native code may resolve clean holes without prototype
			 * lookup, but must retain generic fallback for deopted storage and non-indices. */
			exactContainedArrayElement?: true;
			/** COMPILE-ONLY: the receiver is an Array exotic object, so native code may
			 * skip its class test but keeps the element and prototype checks. */
			exactArrayElement?: true;
			/** COMPILE-ONLY: the receiver is an unescaped, read-only rest Array whose
			 * dense storage contains every index below length. */
			exactPackedRestArrayElement?: true;
			/** COMPILE-ONLY: index in the original call argument vector where the
			 * virtual packed rest view begins. */
			packedRestStartIndex?: number;
			/** COMPILE-ONLY: Core proved this exact numeric TypedArray brand. Native
			 * code may skip receiver branding, the property cache, prototype lookup,
			 * and the generic element-kind dispatch. */
			exactTypedArrayKind?: CompilerNumericTypedArrayKind;
			/** COMPILE-ONLY: Core additionally proved unexposed locally owned storage,
			 * excluding detachment and resizing for this access. */
			containedFixedTypedArrayKind?: CompilerNumericTypedArrayKind;
			containedFixedTypedArrayInBounds?: true;
	  }
	| {
			type: "loadPropertyStatic";

			// [destination, object]
			registers: [number, number];
			stringIndex: number;
			knownOwnSlot?: CompilerKnownOwnSlot;
			classLayout?: CompilerClassLayoutSite;
			/** COMPILE-ONLY: Core proved this receiver remains a contained ordinary
			 * shaped allocation and this key is its writable data slot. Native code
			 * may address the slot exactly, without a shape guard, IC, or fallback. */
			exactOwnSlot?: number;
			/** COMPILE-ONLY: this unexposed ordinary receiver still owns a data field;
			 * its physical slot and value kind may vary between producers. */
			knownOwnData?: true;
			/** COMPILE-ONLY: Core proved this is the non-configurable Number length
			 * cell of a fresh ordinary Array. Native code may read it unboxed. */
			exactArrayLength?: true;
			/** COMPILE-ONLY: Core proved unexposed locally owned TypedArray storage,
			 * excluding detachment and resizing for this length read. */
			containedFixedTypedArrayLength?: true;
			/** COMPILE-ONLY: this loop-bound `length` load has a matched guarded
			 * primitive-String consumer, so native code may try the String brand first. */
			primitiveStringLength?: true;
			/** COMPILE-ONLY: this private rest length can be read from arg_count. */
			packedRestStartIndex?: number;
	  }
	| {
			// A preceding selectShapeCase licenses slots[case] on the exact live
			// receiver shape. Case -1 executes the ordinary static-property IC.
			type: "loadPropertyStaticShapeCase";
			// [destination, object, shape case]
			registers: [number, number, number];
			stringIndex: number;
			shapeCaseSlots: ReadonlyArray<number>;
	  }
	| {
			type: "loadSuperProperty";

			// [destination, base, key, receiver] — lookup starts at base while
			// accessors are invoked with receiver (the super reference's thisValue).
			registers: [number, number, number, number];
	  }
	| {
			type: "storeProperty";

			// [object, key, value]
			registers: [number, number, number];
			/** COMPILE-ONLY: the receiver is an Array exotic object. */
			exactArrayElement?: true;
			/** COMPILE-ONLY: Core proved this exact numeric TypedArray brand. Native
			 * code may skip receiver branding, the property cache, prototype lookup,
			 * and the generic element-kind dispatch. */
			exactTypedArrayKind?: CompilerNumericTypedArrayKind;
			/** COMPILE-ONLY: Core additionally proved unexposed locally owned storage,
			 * excluding detachment and resizing for this access. */
			containedFixedTypedArrayKind?: CompilerNumericTypedArrayKind;
			containedFixedTypedArrayInBounds?: true;
	  }
	| {
			type: "storePropertyStatic";

			// [object, value]
			registers: [number, number];
			stringIndex: number;
			knownOwnSlot?: CompilerKnownOwnSlot;
			classLayout?: CompilerClassLayoutSite;
			/** COMPILE-ONLY counterpart of the exact contained-slot load fact. */
			exactOwnSlot?: number;
			/** Core proved this unexposed ordinary receiver owns a writable data field. */
			knownOwnData?: true;
	  }
	| {
			type: "toPropertyKey";

			// [destination, object, key] — object-coercibility-check the base (a nil
			// base throws first) then ToPropertyKey(key) once, so a read-modify-write
			// member access converts a computed key a single time in the right order.
			registers: [number, number, number];
	  }
	| {
			type: "storeSuperProperty";

			// [object, key, value, receiver] — the lookup walks object (the
			// super base) while the write applies to receiver (this).
			registers: [number, number, number, number];
	  }
	| {
			type: "loadPrototype";

			// [destination, object] — the object's [[Prototype]], null for
			// non-objects and end-of-chain.
			registers: [number, number];
	  }
	| {
			type: "getIterator";

			// [iterator_dst, next_dst, source] — spec GetIterator; the
			// iterator object and its cached next method (the IteratorRecord).
			registers: [number, number, number];
	  }
	| {
			type: "getAsyncIterator";

			// [iterator_dst, next_dst, source] — GetIterator(source, async):
			// @@asyncIterator, or the sync iterator wrapped. For for-await-of.
			registers: [number, number, number];
	  }
	| {
			type: "iteratorNext";

			// [result_dst, iterator, next] — call next() and leave the raw
			// result (a promise for async iteration) to be awaited.
			registers: [number, number, number];
	  }
	| {
			type: "iteratorStep";

			// [value_dst, done_dst, iterator, next] — spec IteratorStep; the
			// step value and a done boolean.
			registers: [number, number, number, number];
	  }
	| {
			type: "iteratorClose";

			// [iterator] — spec IteratorClose. `normal` selects the
			// normal-completion variant (propagates return()'s throw, TypeError on a
			// non-object result), used after a destructuring pattern finishes without
			// exhausting the iterator. The default (omitted/false) is the
			// abrupt-completion variant for break/return/throw loop exits.
			registers: [number];
			normal?: boolean;
	  }
	| {
			type: "forInKeys";

			// The private dense key snapshot can be shared by objects of the same shape.
			registers: [number, number];
	  }
	| {
			type: "forInHas";

			// [destination, source, key, keys] — whether a key from the forInKeys
			// array is still a property of source, so keys deleted before their turn
			// are skipped.
			registers: [number, number, number, number];
	  }
	| {
			// Generator prologue: suspend the activation and return a generator
			// object to the caller. No operands; uses the frame's return target.
			type: "generatorStart";
	  }
	| {
			// Async-function prologue: create the result promise + hidden state,
			// hand the promise to the caller, then keep running the body. No
			// operands.
			type: "asyncStart";
	  }
	| {
			type: "yield";
			/**
			 * COMPILE-ONLY: resumption can only perform the standard completed-generator
			 * next/return/throw behavior, so the runtime may release the activation now.
			 */
			terminal?: true;
			/**
			 * A sync `yield*` hands its inner iterator's result object to the caller
			 * unchanged (GeneratorYield(innerResult)), so `yieldedSrc` is that object.
			 */
			delegatedResult?: true;
			/**
			 * An async generator's `yield v` is AsyncGeneratorYield(? Await(v)). The
			 * runtime awaits `yieldedSrc` and yields the fulfillment without resuming
			 * the body in between; a rejection resumes it here as a throw.
			 */
			awaitOperand?: true;

			// [valueDst, modeDst, yieldedSrc] — yieldedSrc is handed out; on
			// resume the sent value lands in valueDst and the resume mode code in
			// modeDst.
			registers: [number, number, number];
	  }
	| {
			type: "await";

			// [valueDst, modeDst, awaitedSrc] — awaitedSrc is awaited; on resume
			// the settled value lands in valueDst and the resume mode code in
			// modeDst (same layout as yield, so the resume dispatch is shared).
			registers: [number, number, number];
	  }
	| {
			type: "awaitFulfilled";
			registers: [destination: number, resumedValue: number];
	  }
	| {
			type: "callSpread";

			// [destination, callee, this, arguments_array]
			registers: [number, number, number, number];
	  }
	| {
			type: "callRestArguments";
			// [result, callee, this, receiver, state, ...owning callee, ...prefix, ...source]
			registers: [number, number, number, number, number, ...Array<number>];
			startIndex: number;
			apply: boolean;
			/** The fallback materializes the owning arguments object. */
			argumentsObject?: boolean;
			mappedArguments?: boolean;
			/** Trailing operands snapshot an inlined activation instead of this frame. */
			sourceArgumentCount?: number;
	  }
	| {
			type: "constructRestArguments";
			// [result, callee, this, receiver, state, ...owning callee, ...prefix, ...source]
			registers: [number, number, number, number, number, ...Array<number>];
			startIndex: number;
			apply: boolean;
			/** The fallback materializes the owning arguments object. */
			argumentsObject?: boolean;
			mappedArguments?: boolean;
			/** Trailing operands snapshot an inlined activation instead of this frame. */
			sourceArgumentCount?: number;
	  }
	| {
			type: "callSpreadIterable";
			// The iterable stays at a fixed operand; prefix expressions are evaluated first.
			registers: [number, number, number, number, ...Array<number>];
	  }
	| {
			type: "constructSpreadIterable";
			registers: [number, number, number, ...Array<number>];
	  }
	| {
			type: "constructSpread";

			// [destination, callee, arguments_array]
			registers: [number, number, number];
	  }
	| {
			type: "constructSuper";

			// [destination, parent, ...arguments]
			registers: [number, number, ...Array<number>];
	  }
	| {
			type: "constructSuperForward";

			// [destination, parent]: the default derived constructor passes its own
			// argument list through unchanged.
			registers: [number, number];
	  }
	| {
			type: "constructSuperSpread";

			// [destination, parent, arguments_array]
			registers: [number, number, number];
	  }
	| {
			type: "constructSuperExplicit";
			// The shared state is read and bound after the parent returns, since
			// reentry can initialize it while the parent constructor runs.
			// [destination, parent, arguments_array, new_target, state, state_key]
			registers: [number, number, number, number, number, number];
	  }
	| {
			type: "setThis";

			// [value] — synchronize the current activation's this binding.
			registers: [number];
	  }
	| {
			type: "mergeDataProperties";

			// [target, source] — object spread {...source} into target.
			registers: [number, number];
	  }
	| {
			type: "deleteProperty";

			// [destination, object, key]
			registers: [number, number, number];
	  }
	| {
			type: "defineAccessor";

			// [object, key, accessor]
			registers: [number, number, number];

			kind: "get" | "set";

			// Object literal accessors are enumerable, class accessors not.
			enumerable: boolean;
	  }
	| {
			type: "defineProperty";
			/** Fresh default-species result and valid Array index; append also proves key equals length. */
			privateArrayStore?: "indexed" | "append";

			// [object, key, value]; defines an own data property. Ordinary
			// object/class members use the writable/configurable defaults; class
			// constructor prototype wiring overrides both to false.
			registers: [number, number, number];

			enumerable: boolean;
			writable?: boolean;
			configurable?: boolean;
	  }
	| {
			// SetFunctionName([func], [key]): set an anonymous function/class value's
			// `name` own property from a *computed* property key (spec
			// NamedEvaluation / PropertyDefinitionEvaluation) — a string key names it
			// directly, a symbol key names it `[description]` (or "" if the symbol has
			// none). Emitted for a computed-key literal member whose value is an
			// anonymous function definition (static keys use the compile-time nameHint).
			type: "setFunctionName";

			// A getter/setter prefixes the computed name with "get "/"set "
			// (SetFunctionName's prefix argument). Undefined for plain members.
			namePrefix?: "get" | "set";

			// [func, key] — both uses (no destination).
			registers: [number, number];
	  }
	| {
			// [destination]; mints a fresh hidden symbol that keys a private
			// class member for this class evaluation.
			type: "createPrivateName";

			registers: [number];
	  }
	| {
			// Mint fresh hidden symbols directly into captured slots. The slots are
			// parallel to capturedIndices and all belong to functionIndex.
			type: "createPrivateNames";
			functionIndex: number;
			capturedIndices: Array<number>;
	  }
	| {
			// [object, key, value]; installs a private member (field or brand
			// marker) keyed by the private symbol in key. Throws if already
			// present.
			type: "definePrivate";

			registers: [number, number, number];
	  }
	| {
			// [object, ...keys]; install undefined-valued private instance fields
			// in source order, stopping on the first duplicate stamp.
			type: "initPrivateFields";

			registers: [number, ...Array<number>];
	  }
	| {
			// [destination, object, key, cached?]; own-only read keyed by a
			// private symbol. Throws TypeError when the receiver lacks the member.
			// A cached value that is not empty is this field's current value.
			type: "loadPrivate";

			registers: [number, number, number] | [number, number, number, number];
			classLayout?: CompilerClassLayoutSite;
	  }
	| {
			type: "guardServiceEpoch";
			registers: [number, number];
	  }
	| {
			// [destination (boolean)]: whether a runtime-invalidated protector still
			// holds, so a speculation checked here may run instead of its generic twin.
			type: "guardSemanticEpoch";
			registers: [number];
			family: GuardedSemanticEpochFamily;
	  }
	| {
			type: "readServiceEpoch";
			registers: [number];
	  }
	| {
			/** Only a successful sum can be committed. A miss returns an i32 without coercing either operand. */
			type: "checkedInt32Add";
			registers: [number, number, number, number];
	  }
	| {
			/** A miss is non-observable and must enter the original JavaScript continuation. */
			type: "probeRead";
			registers: [number, number, number, number];
			readKind: ProbeReadKind;
			stringIndex?: number;
	  }
	| {
			// [object, key, value]; own-only write keyed by a private symbol.
			// Throws TypeError when the receiver lacks the member.
			type: "storePrivate";

			registers: [number, number, number];
			classLayout?: CompilerClassLayoutSite;
	  }
	| {
			// [destination, object, key]; the `#x in o` brand check. Yields a
			// boolean; throws TypeError when the receiver is not an object.
			type: "hasPrivate";

			registers: [number, number, number];
	  }
	| {
			type: "setPrototype";

			// [object, prototype]
			registers: [number, number];

			// Object literal `__proto__:` definitions ignore values that are
			// neither object nor null; class extends wiring always applies.
			literal: boolean;
	  }
	| {
			type: "loadUndeclared";

			// [destination]; never written, the instruction always throws a
			// ReferenceError naming the unresolvable identifier.
			registers: [number];

			nameStringIndex: number;
	  }
	| {
			// Earlier scripts can introduce bindings absent from this compilation's scopes.
			type: "loadGlobalProperty";
			registers: [number];
			nameStringIndex: number;
	  }
	| {
			// Write [src] to a global object property (created if absent): a
			// script top-level `var`/`function` binding store. A declaration-only
			// write creates a missing non-configurable var property but preserves an
			// existing property's value and descriptor.
			type: "storeGlobalProperty";
			registers: [number];
			nameStringIndex: number;
			declaration?: boolean;
			declarationConfigurable?: boolean;
	  }
	| {
			type: "declareGlobalLexical";
			nameStringIndex: number;
			index: number;
			immutable: boolean;
			checkOnly: boolean;
	  }
	| {
			type: "globalBindingQuery";
			registers: [number];
			nameStringIndex: number;
			query: "typeof" | "has" | "delete";
	  }
	| {
			// Declaration-initialize a contiguous run of script `var` global
			// properties to undefined. Global declaration checks and Annex B's
			// EMPTY-valued stores remain scalar storeGlobalProperty instructions.
			type: "initGlobalVars";
			nameStringIndices: Array<number>;
			declarationConfigurable: boolean;
	  }
	| {
			// Throw ReferenceError if [source] holds the uninitialized sentinel:
			// the named let/const/class binding is still in its temporal dead zone.
			type: "throwIfTdz";

			// [source]
			registers: [number];

			nameStringIndex: number;
	  }
	| {
			// `with (obj)` entry: ToObject([object]) and push it onto the frame's
			// with-object stack (throws if [object] is null/undefined).
			type: "withEnter";

			// [object]
			registers: [number];
			functionIndex: number;
			scopeIndex: number;
			recordKind: 0 | 2;
	  }
	| {
			type: "withCaptureObject";
			registers: [number];
			functionIndex: number;
			scopeIndex: number;
			recordKind: 0 | 2;
	  }
	| {
			// Pop the innermost with-object off the frame's stack. Emitted on every
			// edge that leaves the with body (normal, break, continue, return).
			type: "withExit";
			registers: [];
	  }
	| {
			// Dynamic `with`-scope read: [destination] gets the value if the named
			// binding is provided by some active with-object (HasProperty honoring
			// `Symbol.unscopables`, innermost first), else the EMPTY sentinel so the
			// compiler can fall back to the static binding.
			type: "withGet";

			// [destination]
			registers: [number];

			nameStringIndex: number;
			/** Strict code: a binding gone before GetBindingValue throws a ReferenceError. */
			strict?: true;
	  }
	| {
			// Dynamic `with`-scope reference base: [destination] gets the with-object
			// that provides the named binding (HasProperty honoring `Symbol.unscopables`,
			// innermost first), else the EMPTY sentinel. Unlike withGet this returns the
			// *object* (not its value) so an assignment can capture the reference base
			// BEFORE evaluating the right-hand side — PutValue uses the initially-created
			// Reference (spec 11.13.1 / with S12.10). The compiler then reads/stores the
			// property on that captured base, or falls back to the static binding on EMPTY.
			type: "withResolveBase";

			// [base, recordKind]; actual with = 0, fixed binding = 1, deletable var = 2.
			registers: [number, number];

			nameStringIndex: number;
	  }
	| {
			// Dynamic `with`-scope write: if some active with-object provides the
			// named binding, set it there and write `true` to [found]; otherwise
			// write `false` so the compiler falls back to the static store. [value]
			// holds the value to assign.
			type: "withSet";

			// [found, value]
			registers: [number, number];

			nameStringIndex: number;
			/** Strict code: a rejected Set throws, as object environments require. */
			strict?: true;
	  }
	| {
			// [destination] = ([source] is the EMPTY sentinel). Lets the compiler
			// branch on a withGet miss.
			type: "isEmpty";

			// [destination, source]
			registers: [number, number];
	  }
	| {
			// RequireObjectCoercible: throws a TypeError when the value is null
			// or undefined. Emitted at the start of destructuring patterns so
			// nil sources throw even when the pattern reads no properties.
			type: "requireCoercible";

			// [value]
			registers: [number];
	  }
	| {
			// ClassDefinitionEvaluation heritage check: throws a TypeError unless
			// the superclass is a constructor whose `prototype` is an object or
			// null. Emitted before a class uses its (non-null) superclass.
			type: "checkSuperClass";

			// [parent]
			registers: [number];
	  }
	| {
			// The private state memoizes one Array if a forwarding guard fails.
			type: "createRestArgumentsState";
			registers: [number];
	  }
	| {
			// Collect the frame arguments from startIndex onward into a fresh
			// array, for rest parameters.
			type: "createRestArguments";

			// [destination]
			registers: [number];

			startIndex: number;
			/** COMPILE-ONLY: all uses consume a private packed virtual rest view. */
			virtualPackedRest?: true;
	  }
	| {
			// Collect the elements of an array-like source from startIndex
			// onward into a fresh array, for array pattern rest elements.
			// Approximates the spec's iterator protocol with index reads.
			type: "arrayRest";

			// [destination, source]
			registers: [number, number];

			startIndex: number;
	  }
	| {
			// Fresh copies retain one safepoint for allocation and observable source reads.
			// Rest requires a coercible source; spread skips nil, and assign retains Set.
			type: "copyDataProperties";
			copyMode?: "spread" | "assign";
			slotReserve?: number;

			// [destination, source, ...excludedKeys]
			registers: [number, number, ...Array<number>];
	  }
	| {
			type: "binary";

			// [destination, left, right]
			registers: [number, number, number];

			unsignedArithmetic?: true;

			operator:
				| "+"
				| "-"
				| "*"
				| "/"
				| "%"
				| "**"
				| "&"
				| "|"
				| "^"
				| "<<"
				| ">>"
				| ">>>"
				| "<"
				| "<="
				| ">"
				| ">="
				| "=="
				| "!="
				| "==="
				| "!=="
				| "in"
				| "instanceof";
	  }
	| {
			type: "unary";

			// [destination, operand]
			registers: [number, number];

			operator: (typeof COMPILER_UNARY_OPERATORS)[number];
	  }
	| {
			// Non-allocating comparison against one of the canonical typeof results.
			type: "typeofCompare";

			// [destination, operand]
			registers: [number, number];

			expected: CompilerTypeofResult;
			negated: boolean;
	  };

/**
 * Packed VM operations that read and write one register. The operation reads only
 * the `result` position at run time, so target lowering must make `operand` name
 * the same register and the target verifier proves that it did; the duplicated
 * operand exists to keep the read-before-write dependency explicit to Core.
 */
export const COMPILER_TWO_ADDRESS_OPERANDS: Readonly<
	Partial<
		Record<
			CompilerInstruction["type"],
			{
				readonly result: number;
				readonly operand: number;
				readonly requirement: string;
			}
		>
	>
> = {
	loadStaticArgument: {
		result: 1,
		operand: 3,
		requirement: "one register for both of its fallback-cache operands",
	},
};

export type CompilerBinaryOperator = Extract<
	CompilerInstruction,
	{ type: "binary" }
>["operator"];
export type CompilerIntrinsic =
	| "Object"
	| "Array"
	| "Function"
	| "Error"
	| "TypeError"
	| "RangeError"
	| "ReferenceError"
	| "SyntaxError"
	| "URIError"
	| "EvalError"
	| "AggregateError"
	| "DisposableStack"
	| "AsyncDisposableStack"
	| "SuppressedError"
	| "String"
	| "Number"
	| "Boolean"
	| "Symbol"
	| "BigInt"
	| "ArrayBuffer"
	| "SharedArrayBuffer"
	| CompilerNumericTypedArrayKind
	| "BigInt64Array"
	| "BigUint64Array"
	| "DataView"
	| "Map"
	| "Set"
	| "WeakMap"
	| "WeakSet"
	| "WeakRef"
	| "FinalizationRegistry"
	| "Promise"
	| "Date"
	| "RegExp"
	| "Intl"
	| "Iterator"
	| "AsyncIterator"
	| "parseInt"
	| "parseFloat"
	| "isNaN"
	| "isFinite"
	| "decodeURI"
	| "decodeURIComponent"
	| "encodeURI"
	| "encodeURIComponent"
	| "Math"
	| "JSON"
	| "Atomics"
	| "Reflect"
	| "Proxy"
	| "console"
	| "globalThis"
	| "eval"
	| "NaN"
	| "Infinity"
	// The CommonJS require native. Not a user-visible global: the compiler emits
	// it for the synthetic CJS entry and for resolved `require("specifier")` calls.
	| "__cjs_require"
	// Internal helper for guarded array-iteration inlining (the inliner emits
	// LOAD_INTRINSIC + call to test a receiver before the inlined loop). Not a
	// user-visible global.
	| "__arrayIterationEligible"
	// Internal flatMap append helper for guarded inlining: flattens a mapped value
	// one level into the result array being built. Not a user-visible global.
	| "__arrayFlatMapAppend"
	| "__arraySpreadCount"
	| "__arrayKeysSpreadCount"
	| "__iteratorRestCount"
	| "__arraySliceLastElement"
	| "__collectionConstructorSize"
	| "__promiseAllFixed"
	// The direct-eval intrinsic (builtin_eval.c). Emitted as the callee of a
	// direct `eval(...)` call; receives the source + a marshaled scope object.
	// Not a user-visible global.
	| "__directEval"
	// HostImportModuleDynamically entry point. Not a user-visible global; emitted
	// for the syntactic ImportCall form `import(specifier)`.
	| "__dynamicImport"
	| "__configureDeferredNamespace"
	| "__evaluateModuleSync"
	| "__newDisposeCapability"
	| "__addDisposableResource"
	| "__disposeResources"
	// Attaches a module's resolved require edges to its createRequire(import.meta.url)
	// result. Not a user-visible global.
	| "__attachRequireTable"
	// Builds a module's import.meta.resolve from its URL, filename and resolutions.
	| "__createImportMetaResolve"
	// The realm's %Function.prototype.call%, apply and bind, which guarded rewrites of
	// their sites compare a loaded method against. Not user-visible globals.
	| "__functionPrototypeCall"
	| "__functionPrototypeApply"
	| "__functionPrototypeBind"
	// The realm's own iterator methods, which a guarded iteration uses to rebuild the
	// iterator a fused loop would hold for a replaced `return`. Not user-visible globals.
	| "__generatorPrototypeNext"
	| "__arrayPrototypeValues"
	| "__arrayIteratorPrototypeNext"
	| "__dataViewConstructorRead"
	| "__uint8ArrayConstructorByteLength"
	| "__typedArraySubarrayByteLength"
	| "__tryTypedArraySubarrayExtents"
	| "__typedArraySubarrayLength";
