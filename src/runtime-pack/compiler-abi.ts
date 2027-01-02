import { compilerOperationAssertions } from "../../contracts/runtime/operation-assertions.ts";
import * as abi from "../compiler/abi.ts";
import type { Relocation as Arm64Relocation } from "../compiler/arm64/assembler.ts";
import { Arm64Machine, roles as arm64Roles } from "../compiler/arm64/machine.ts";
import {
	BUILTIN_CALLBACK_SYMBOLS,
	BUILTINS,
	FORWARD_APPLY,
	FORWARD_CALL,
	REFLECT_APPLY,
	builtinHasReceiver,
	nativeIdentity,
} from "../compiler/builtins.ts";
import type { Builtin } from "../compiler/builtins.ts";
import { Op, ResumeMode, Suspension } from "../compiler/ir.ts";
import { Reach } from "../compiler/machine.ts";
import type { Machine, MachineCode } from "../compiler/machine.ts";
import {
	Effect,
	MAX_STRING_CONCAT_INPUTS,
	RUNTIME,
	runtimeEntrySymbol,
} from "../compiler/runtime-operations.ts";
import { emitArrayAppend } from "../compiler/shared-arrays.ts";
import {
	emitElementRead,
	emitFixedHelper,
	emitObjectHelper,
	emitNamedHelper,
	SHARED_BODIES,
	SHARED_ENTRIES,
} from "../compiler/shared-code.ts";
import type { SharedCode, SharedCodeTarget } from "../compiler/shared-code.ts";
import {
	emitElementStore,
	emitKeptNumberedStore,
	emitInstanceTest,
	emitPresence,
} from "../compiler/shared-rows.ts";
import { TYPEOF_ANSWERS } from "../compiler/value-types.ts";
import type { X64Relocation } from "../compiler/x64/assembler.ts";
import { roles as x64Roles, X64Machine } from "../compiler/x64/machine.ts";

type Constant = number | bigint;

/** `snapshotCommonJSExport` as the header spells it, `SNAPSHOT_COMMON_JS_EXPORT`. */
function upperSnake(name: string): string {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
		.toUpperCase();
}

/** The enumerator of `MalPocRuntimeFunction` for a runtime operation. */
export function runtimeEnumerator(name: string): string {
	return `MAL_POC_RUNTIME_${upperSnake(name)}`;
}

/** `case` labels for operations, which a macro puts in a switch over the enumeration. */
export function runtimeCases(
	operations: ReadonlyArray<{ readonly name: string }>,
): string {
	return operations.map(({ name }) => `case ${runtimeEnumerator(name)}:`).join(" ");
}

/** The external entry for a callback defined in a runtime source. */
export function knownNativeEntry(symbol: string): string {
	return `mal_known_native_${symbol}`;
}

/** The entries by index of the built-in functions that compiled code calls by their symbol, or of the others. */
function callbackTable(areCalled: boolean, member = ""): string {
	return BUILTIN_CALLBACK_SYMBOLS.flatMap((symbol, index) =>
		(BUILTINS[index]!.called ?? false) === areCalled
			? [`[${index}]${member} = ${knownNativeEntry(symbol)},`]
			: [],
	).join(" ");
}

/** What enters a built-in function that compiled code calls by its index. */
function builtinEntry({ leaf, called }: Builtin, index: number): string {
	if (called) return "";
	const entry = leaf
		? `${BUILTIN_CALLBACK_SYMBOLS[index]}_leaf`
		: "mal_vm_call_known_native";
	return `[${index}].enter = ${entry},`;
}

/** Members the header names with `prefix`, spelled its own way where `spellings` says so. */
function prefixed(prefix: string, spellings: Readonly<Record<string, string>> = {}) {
	// A table may have a member called `constructor`, which every object inherits.
	return (member: string) =>
		prefix + (Object.hasOwn(spellings, member) ? spellings[member] : upperSnake(member));
}

/** Members that each have their own C expression. */
function expressions(byMember: Readonly<Record<string, string>>) {
	return (member: string) => byMember[member];
}

function vmOffset(member: string): string {
	return `MAL_POC_VM_${upperSnake(member)}_OFFSET`;
}

/** The C expression each member of the compiler's tables equals. */
const coroutineFrame = expressions({
	generator: "offsetof(MalGeneratorObject, activation.frame)",
	asyncFunction: "offsetof(MalAsyncFunctionState, activation.frame)",
	registers: "offsetof(MalVmFrame, registers)",
	point: "offsetof(MalVmFrame, instruction_pointer)",
	references: "offsetof(MalVmFrame, compiled_register_count)",
});

const TABLES: Readonly<Record<string, (member: string) => string | undefined>> = {
	BufferNumberAccess: expressions({
		slot: "MAL_BUFFER_ACCESS_SLOT",
		unsigned: "MAL_BUFFER_NUMBER_UINT",
		signed: "MAL_BUFFER_NUMBER_INT",
		widthShift: "__builtin_ctz(MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_UINT, 1, false))",
		littleEndian: "MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_UINT, 0, true)",
	}),
	ShapeWord: expressions({
		address: "((uptr) 1 << MAL_SHAPE_WORD_BITS) - 1",
		recorded: "(((uptr) 1 << MAL_SHAPE_WORD_BITS) - 1) | MAL_OBJECT_RECORDED",
		state: "(((uptr) 1 << MAL_SHAPE_WORD_BITS) - 1) | MAL_OBJECT_STATE_BITS",
		layout: "~MAL_OBJECT_STATE_BITS",
	}),
	ArrayIterationMethod: prefixed("MAL_ARRAY_ITERATION_"),
	BinaryCode: prefixed("MAL_POC_", {
		shiftLeft: "SHL",
		shiftRight: "SHR",
		shiftRightUnsigned: "USHR",
	}),
	UnaryCode: prefixed("MAL_POC_", { typeOf: "TYPEOF" }),
	Value: expressions({
		null: "MAL_POC_NULL",
		undefined: "MAL_POC_UNDEFINED",
		true: "MAL_POC_TRUE",
		false: "MAL_POC_FALSE",
		nan: "MAL_VALUE_NAN",
		int32Tag: "MAL_POC_INT32_TAG",
		hole: "MAL_POC_ARRAY_HOLE",
		heapLow: "MAL_POC_HEAP_LOW",
		objectClass: "MAL_VALUE_OBJECT >> 48",
		empty: "MAL_POC_EMPTY",
		lazyArray: "MAL_VALUE_LAZY_ARRAY",
		payload: "MAL_POC_PAYLOAD_MASK",
	}),
	HeapType: prefixed("MAL_POC_HEAP_TYPE_"),
	CoroutineFrame: coroutineFrame,
	PlainVm: vmOffset,
	PlainIntrinsic: vmOffset,
	BoundFunction: expressions({
		target: "offsetof(MalBoundFunctionObject, target)",
		receiver: "offsetof(MalBoundFunctionObject, bound_this)",
		count: "offsetof(MalBoundFunctionObject, bound_count)",
		args: "sizeof(MalBoundFunctionObject)",
	}),
	TypedArrayKind: prefixed("MAL_POC_TA_", { clamped: "UINT8_CLAMPED" }),
	DefinitionField: (member) =>
		`offsetof(MalPocDefinition, ${upperSnake(member).toLowerCase()})`,
	DefinitionFlag: prefixed("MAL_POC_DEFINITION_", {
		classConstructor: "CLASS",
		derivedConstructor: "DERIVED",
		commonJS: "COMMONJS",
	}),
	GetterRecipe: prefixed("MAL_POC_GETTER_"),
	AccessorKind: prefixed("MAL_ACCESSOR_"),
	AwaitWord: prefixed("MAL_POC_AWAIT_"),
	ScriptDeclaration: prefixed("MAL_POC_SCRIPT_"),
	LiteralKind: prefixed("MAL_POC_LITERAL_"),
	PositionName: expressions({
		called: "MAL_POC_NAME_CALLED",
		iterated: "MAL_POC_NAME_ITERATED",
		private: "MAL_POC_NAME_PRIVATE",
	}),
	PrivateRefusal: prefixed("MAL_POC_REFUSAL_"),
	NameEscape: prefixed("MAL_POC_NAME_ESCAPE_"),
	CalledName: prefixed("MAL_POC_CALLED_NAME_"),
	ReturnKind: prefixed("MAL_POC_RETURN_"),
	PositionInitializer: expressions({
		instance: "MAL_STACK_INITIALIZER_INSTANCE << MAL_POC_POSITION_INITIALIZER_SHIFT",
		static: "MAL_STACK_INITIALIZER_STATIC << MAL_POC_POSITION_INITIALIZER_SHIFT",
	}),
	RootFrame: expressions({
		prev: "offsetof(MalRootFrame, prev)",
		descriptor: "offsetof(MalRootFrame, desc)",
		slots: "offsetof(MalRootFrame, slots)",
		inactive: "offsetof(MalRootFrame, inactive_slots)",
		inactiveTail: "offsetof(MalRootFrame, inactive_slot_words)",
		inactiveCount: "offsetof(MalRootFrame, inactive_slot_word_count)",
		env: "offsetof(MalRootFrame, env)",
		args: "offsetof(MalRootFrame, arguments)",
		argc: "offsetof(MalRootFrame, argument_count)",
		descriptorOffset: "sizeof(MalRootFrame)",
		slotCount: "sizeof(MalRootFrame) + offsetof(MalFrameDescriptor, slot_count)",
		values: "sizeof(MalRootFrame) + sizeof(MalFrameDescriptor)",
	}),
	Suspension: prefixed("MAL_POC_SUSPENSION_"),
	DelegateResult: prefixed("MAL_POC_DELEGATE_"),
	GeneratorSpread: prefixed("MAL_POC_GENERATOR_SPREAD_"),
	ResumeMode: expressions({
		next: "MAL_POC_RESUME_NEXT",
		throw: "MAL_POC_RESUME_THROW",
		// Only a generator is resumed this way, by the runtime rather than through the pack.
		return: "MAL_GENERATOR_RESUME_RETURN",
	}),
	ModuleOperation: prefixed("MAL_POC_MODULE_"),
	TypeofAnswer: prefixed("MAL_TYPEOF_"),
};

/** The same for tables that hold in realm packs alone, which the header leaves out. */
const REALM_TABLES: typeof TABLES = {
	RealmHeapType: expressions({
		object: "MAL_HEAP_OBJECT",
		function: "MAL_HEAP_FUNCTION_OBJECT",
		nativeFunction: "MAL_HEAP_NATIVE_FUNCTION_OBJECT",
		boundFunction: "MAL_HEAP_BOUND_FUNCTION_OBJECT",
		array: "MAL_HEAP_ARRAY_OBJECT",
		map: "MAL_HEAP_MAP_OBJECT",
		set: "MAL_HEAP_SET_OBJECT",
		arrayBuffer: "MAL_HEAP_ARRAY_BUFFER_OBJECT",
		typedArray: "MAL_HEAP_TYPED_ARRAY_OBJECT",
		dataView: "MAL_HEAP_DATA_VIEW_OBJECT",
		promise: "MAL_HEAP_PROMISE_OBJECT",
		proxy: "MAL_HEAP_PROXY_OBJECT",
		date: "MAL_HEAP_DATE_OBJECT",
		env: "MAL_HEAP_ENV",
		accessors: "MAL_HEAP_PROPERTY_ACCESSORS",
	}),
	RealmVm: expressions({
		primordialEpoch: "offsetof(MalVm, semantic_epochs.primordial_bindings)",
		watchedMethodsEpoch: "offsetof(MalVm, semantic_epochs.watched_methods)",
		watchedObjectsEpoch: "offsetof(MalVm, semantic_epochs.watched_objects)",
		arrayElementsEpoch: "offsetof(MalVm, semantic_epochs.array_elements)",
		arrayIterationEpoch: "offsetof(MalVm, semantic_epochs.array_iteration)",
		cellCursors: "offsetof(MalVm, heap.cell_cursors)",
		freshMark: "offsetof(MalVm, heap.fresh_mark)",
		shapeRoot: "offsetof(MalVm, heap.shape_root)",
		codeUnitStrings: "offsetof(MalVm, code_unit_strings)",
		chainRows: "offsetof(MalVm, inherited_property_stub)",
		missingRows: "offsetof(MalVm, builtin_missing_rows)",
		propertyRows: "offsetof(MalVm, property_stub)",
		atomRows: "offsetof(MalVm, key_atom_cache)",
		heapEpoch: "offsetof(MalVm, heap.epoch)",
		currentRealm: "offsetof(MalVm, current_realm)",
		intrinsics: "offsetof(MalVm, intrinsics)",
	}),
	RealmIntrinsic: expressions({
		objectPrototype: realmIntrinsic("MAL_INTRINSIC_OBJECT_PROTOTYPE"),
		arrayPrototype: realmIntrinsic("MAL_INTRINSIC_ARRAY_PROTOTYPE"),
		stringPrototype: realmIntrinsic("MAL_INTRINSIC_STRING_PROTOTYPE"),
		numberPrototype: realmIntrinsic("MAL_INTRINSIC_NUMBER_PROTOTYPE"),
		arrayPush: realmIntrinsic("MAL_INTRINSIC_ARRAY_PROTOTYPE_PUSH"),
		arrayPop: realmIntrinsic("MAL_INTRINSIC_ARRAY_PROTOTYPE_POP"),
		functionCall: realmIntrinsic("MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL"),
		functionApply: realmIntrinsic("MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY"),
		dataViewPrototype: realmIntrinsic("MAL_INTRINSIC_DATA_VIEW_PROTOTYPE"),
		mapPrototype: realmIntrinsic("MAL_INTRINSIC_MAP_PROTOTYPE"),
		setPrototype: realmIntrinsic("MAL_INTRINSIC_SET_PROTOTYPE"),
	}),
	RealmFunction: expressions({ realm: "offsetof(MalFunctionObject, realm)" }),
	RealmNativeFunction: expressions({
		realm: "offsetof(MalNativeFunctionObject, realm)",
		direct: "offsetof(MalNativeFunctionObject, trailing)",
	}),
};

function realmIntrinsic(intrinsic: string): string {
	return `offsetof(MalRealm, intrinsics[${intrinsic}]) - offsetof(MalRealm, intrinsics)`;
}

/** The constants of `abi.ts` that the header has no `MAL_POC_` macro of the same name for. */
const EXPRESSIONS: Readonly<Record<string, string>> = {
	INT32_CLASS: "(int64_t) MAL_POC_INT32_TAG >> 48",
	STATIC_CLASS_HIGH: "MAL_VALUE_STATIC >> 48",
	STRING_CLASS: "(int64_t) MAL_VALUE_STRING >> 48",
	SYMBOL_CLASS: "(int64_t) MAL_VALUE_SYMBOL >> 48",
	BIGINT_CLASS: "(int64_t) MAL_VALUE_BIGINT >> 48",
	OBJECT_CLASS: "(int64_t) MAL_VALUE_OBJECT >> 48",
	ARRAY_CLASS: "(int64_t) MAL_VALUE_ARRAY >> 48",
	CALLABLE_CLASS: "(int64_t) MAL_VALUE_CALLABLE >> 48",
	CALLABLE_LOW: "MAL_VALUE_CALLABLE",
	VM_ROOT_FRAME_HEAD_OFFSET: "offsetof(MalVm, root_frame_head)",
	NATIVE_DIRECT_ARGUMENTS: "MAL_NATIVE_DIRECT_ARGUMENTS",
	NATIVE_HAS_DIRECT_OFFSET: "offsetof(MalNativeFunctionObject, has_direct)",
	NATIVE_SLOTS_OFFSET: "offsetof(MalNativeFunctionObject, slots)",
	// Only a pack with realms has one of those before it, which `RealmNativeFunction` counts.
	NATIVE_DIRECT_OFFSET:
		"offsetof(MalNativeFunctionObject, trailing) - (MAL_REALMS ? sizeof(void *) : 0)",
	DEFINITION_HEADER_SIZE: "sizeof(MalPocDefinition)",
	MAX_SHAPED_FIELDS: "MAL_SHAPE_MAX_INLINE_SLOTS",
	ORDINARY_SHAPED_FIELDS: "MAL_SHAPE_ORDINARY_SLOTS",
	DEFINITION_ALIGNMENT: "_Alignof(MalPocDefinition)",
	POSITIONS_END: "MAL_POC_POSITIONS_END",
	POSITION_LIMIT: "MAL_POC_POSITION_COLUMN_MASK",
	COPIED_ROW_SIZE: "sizeof(MalPocCopiedPosition)",
	MODULE_IMAGE_HEADER: "sizeof(MalPocImageAttachment)",
	MODULE_IMAGE_REFERENCE: "sizeof(MalPocImageReference)",
	ATTACHED_GRAPH: "MAL_POC_ATTACHED_GRAPH",
	ATTACHED_GETTER_RECIPE: "MAL_POC_ATTACHED_GETTER_RECIPE",
	NAME_SIZE: "sizeof(MalPocName)",
	STRING_KIND_BITS: "MAL_POC_STRING_LATIN1_BIT + 1",
	STRING_INLINE_LATIN1: "MAL_STRING_STORAGE_INLINE | 1u << MAL_POC_STRING_LATIN1_BIT",
	NAME_HASH_SHORT_SEED: "MAL_STRING_HASH_SHORT_SEED",
	NAME_HASH_SHORT_BASE: "MAL_STRING_HASH_SHORT_BASE",
	NAME_HASH_SHORT_MASK: "MAL_STRING_HASH_MASK",
	NAME_HASH_LONG_SEED: "MAL_STRING_HASH_LONG_SEED",
	NAME_HASH_LONG_BASE: "MAL_STRING_HASH_LONG_BASE",
	NAME_HASH_LONG_PRIME: "MAL_STRING_HASH_LONG_PRIME",
	NAME_HASH_MIX: "MAL_KEY_HASH_MIX_MULTIPLIER",
	LITERAL_HEADER_SIZE: "sizeof(MalPocLiteral)",
	PLACEMENT_HEADER_SIZE: "sizeof(MalPocPlacement)",
	LAYOUT_SERVED_OFFSET: "offsetof(MalPocLayout, served)",
	COPY_STATE_SIZE: "sizeof(MalPocCopyState)",
	LITERAL_STATE_SIZE: "sizeof(MalPocLiteralState)",
	ASSIGN_STATE_SIZE: "sizeof(MalPocAssignState)",
	LITERAL_ROOM_SLOTS_OFFSET:
		"offsetof(MalPocLiteralState, room) + offsetof(MalLiteralRoom, slots)",
	LITERAL_ROOMY_HEADER_OFFSET: "offsetof(MalPocLiteralState, roomy_header)",
	LITERAL_ROOMY_CURSOR_OFFSET: "offsetof(MalPocLiteralState, roomy_cursor)",
	LITERAL_ROOMY_SIZE_OFFSET: "offsetof(MalPocLiteralState, roomy_size)",
	LITERAL_ENTRY_SIZE: "sizeof(MalPocLiteralEntry)",
	ARRAY_STATE_SIZE: "sizeof(MalPocArrayState)",
	CLOSURE_STATE_SIZE: "sizeof(MalPocClosureState)",
	SITE_SIZE: "sizeof(MalPocSite)",
	PRIVATE_NAME_FLAG: "MAL_POC_PRIVATE_NAME_FLAG",
	KEY_SIZE: "sizeof(MalValue)",
	OBJECT_LAYOUT_OFFSET:
		"offsetof(MalObject, shape_word) + MAL_POC_OBJECT_LAYOUT_SHIFT / 8",
	SHAPE_SLOT_END_OFFSET: "offsetof(MalShape, slot_end)",
	SHAPE_PROPERTY_PLACE_OFFSET: "offsetof(MalShapeProp, slot)",
	SHAPE_PROPERTY_ATTRIBUTES_OFFSET: "offsetof(MalShapeProp, attrs)",
	SHAPE_PROPERTY_TYPED_OFFSET: "offsetof(MalShapeProp, typed)",
	SHAPE_WRITABLE_BIT: "__builtin_ctz(MAL_PROPERTY_WRITABLE)",
	SHAPE_ACCESSOR_BIT: "__builtin_ctz(MAL_PROPERTY_ACCESSOR)",
	SHAPE_SPECIAL_ATTRIBUTES:
		"MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_INTERNAL_FLAGS | MAL_SHAPE_DEFERRED_DATA",
	ISOLATE_PROTOTYPE_EPOCH_OFFSET: "offsetof(MalIsolateLocals, prototype_chain_epoch)",
	ISOLATE_ADDITIONS_OFFSET: "offsetof(MalIsolateLocals, object_set_sites)",
	CONSTRUCTION_ROWS_BITS: "MAL_POC_CONSTRUCTION_ROWS_BITS",
	CONSTRUCTION_ADDRESS_SHIFT: "MAL_POC_CONSTRUCTION_ADDRESS_SHIFT",
	CONSTRUCTION_ROW_SHIFT: "__builtin_ctz(sizeof(MalPocConstruction))",
	CONSTRUCTION_CODE_OFFSET: "offsetof(MalPocConstruction, code)",
	VM_RUNTIME_IMAGE_OFFSET: "offsetof(MalVm, runtime_image)",
	IMAGE_FUNCTION_COUNT_OFFSET: "offsetof(MalRuntimeImage, function_count)",
	IMAGE_FUNCTIONS_OFFSET: "offsetof(MalRuntimeImage, functions)",
	DEFINITION_SIZE: "sizeof(MalFunction)",
	DEFINITION_CODE_OFFSET: "offsetof(MalFunction, compiled)",
	DEFINITION_KIND_OFFSET: "offsetof(MalFunction, kind)",
	DEFINITION_KIND_NORMAL: "MAL_FUNCTION_KIND_NORMAL",
	DEFINITION_DERIVED_OFFSET: "offsetof(MalFunction, is_derived_constructor)",
	DEFINITION_HAS_PROTOTYPE_OFFSET: "offsetof(MalFunction, has_prototype)",
	ATOM_ROWS_BITS: "__builtin_ctz(MAL_KEY_ATOM_ROWS)",
	ATOM_ROWS_SHIFT: "MAL_KEY_ATOM_SHIFT",
	ATOM_ROW_SIZE: "sizeof(((MalVm *) 0)->key_atom_cache[0])",
	ATOM_ROW_ATOM_OFFSET:
		"offsetof(MalVm, key_atom_cache[0].atom) - offsetof(MalVm, key_atom_cache)",
	ATOM_ROW_EPOCH_OFFSET:
		"offsetof(MalVm, key_atom_cache[0].heap_epoch) - offsetof(MalVm, key_atom_cache)",
	ADDITION_ROWS_BITS: "__builtin_ctz(MAL_OBJECT_SET_SITES)",
	ADDITION_ROW_SIZE: "sizeof(MalObjectSetSite)",
	ADDITION_KEY_SPREAD: "MAL_OBJECT_SET_KEY_SPREAD",
	ADDITION_SHAPE_OFFSET: "offsetof(MalObjectSetSite, shape)",
	ADDITION_KEY_OFFSET: "offsetof(MalObjectSetSite, key)",
	ADDITION_PROTOTYPE_OFFSET: "offsetof(MalObjectSetSite, prototype)",
	ADDITION_EPOCH_OFFSET: "offsetof(MalObjectSetSite, epoch)",
	ADDITION_CHILD_OFFSET: "offsetof(MalObjectSetSite, child_word)",
	ADDITION_SLOT_OFFSET: "offsetof(MalObjectSetSite, slot)",
	VM_ANCESTRY_HEADS_OFFSET: "offsetof(MalVm, ancestry_heads)",
	ANCESTRY_ROWS_BITS: "__builtin_ctz(MAL_ANCESTRY_ROWS)",
	ANCESTRY_ROW_SHIFT: "__builtin_ctz(MAL_ANCESTRY_DEPTH * sizeof(MalObject *))",
	CACHE_KEY_OFFSET: "offsetof(MalInlineCache, key)",
	CACHE_SLOT_OFFSET: "offsetof(MalInlineCache, slot)",
	CACHE_OTHER_SHAPES_OFFSET: "offsetof(MalInlineCache, poly_shape)",
	CACHE_OTHER_SLOTS_OFFSET: "offsetof(MalInlineCache, poly_data)",
	CACHE_MODE_TYPED_TRANSITION: "MAL_IC_MODE_TYPED_TRANSITION",
	CACHE_TYPE_FIRST_OFFSET:
		"offsetof(MalInlineCache, poly_data) + MAL_IC_TYPE_START + offsetof(MalIcType, first)",
	CACHE_TYPE_COUNT_OFFSET:
		"offsetof(MalInlineCache, poly_data) + MAL_IC_TYPE_START + offsetof(MalIcType, count)",
	CACHE_TYPE_OPTIONAL_OFFSET:
		"offsetof(MalInlineCache, poly_data) + MAL_IC_TYPE_START + offsetof(MalIcType, optional)",
	CACHE_OTHER_SHAPES: "MAL_IC_POLY_EXTRA",
	CACHE_TABLE_ROW_OFFSET: "offsetof(MalInlineCache, entry)",
	CACHE_MODE_OWN_TABLE: "MAL_IC_MODE_OWN_TABLE",
	CACHE_MODE_OWN_ACCESSOR_SLOT: "MAL_IC_MODE_OWN_ACCESSOR_SLOT",
	CACHE_MODE_INHERITED_GETTER: "MAL_IC_MODE_INHERITED_GETTER",
	CACHE_MODE_INHERITED_SETTER: "MAL_IC_MODE_INHERITED_SETTER",
	ACCESSORS_GETTER_OFFSET: "offsetof(MalShapedAccessors, accessors.getter)",
	ACCESSORS_KIND_OFFSET: "offsetof(MalShapedAccessors, kind)",
	ACCESSORS_SLOT_OFFSET: "offsetof(MalShapedAccessors, slot)",
	ACCESSORS_SHAPE_WORD_OFFSET: "offsetof(MalForwardingAccessor, shape_word)",
	CACHE_NO_SLOT: "MAL_IC_VALUE_SLOT",
	CACHE_ACCESSOR_ROWS: "MAL_IC_ACCESSOR_ROWS",
	CACHE_OTHER_ACCESSOR_SHAPE_OFFSET: "offsetof(MalInlineCache, entry)",
	CACHE_OTHER_ACCESSOR_OFFSET: "offsetof(MalInlineCache, poly_data)",
	CACHE_MODE_MISSING: "MAL_IC_MODE_MISSING",
	CACHE_MISSING_SHAPES_OFFSET: "offsetof(MalInlineCache, exact_missing.shapes)",
	CACHE_SIZE: "sizeof(MalInlineCache)",
	CHAIN_ROWS_BITS: "MAL_INHERITED_STUB_CACHE_BITS",
	MISSING_ROWS_BITS: "MAL_BUILTIN_MISSING_ROW_BITS",
	MISSING_ROW_SIZE: "sizeof(MalBuiltinMissingRow)",
	MISSING_KEY_OFFSET: "offsetof(MalBuiltinMissingRow, key)",
	MISSING_PROTOTYPE_OFFSET: "offsetof(MalBuiltinMissingRow, prototype)",
	MISSING_EPOCH_OFFSET: "offsetof(MalBuiltinMissingRow, watched_epoch)",
	CHAIN_ROWS_SPREAD: "MAL_INHERITED_STUB_SPREAD",
	PROPERTY_ROWS_BITS: "MAL_STUB_CACHE_BITS",
	PROPERTY_ROWS_SPREAD: "MAL_STUB_SPREAD",
	PROPERTY_ROW_SIZE: "sizeof(MalPropertyStubEntry)",
	PROPERTY_ROW_KEY_OFFSET: "offsetof(MalPropertyStubEntry, key)",
	PROPERTY_ROW_PROTOTYPE_OFFSET: "offsetof(MalPropertyStubEntry, prototype)",
	PROPERTY_ROW_SLOT_OFFSET: "offsetof(MalPropertyStubEntry, slot)",
	PROPERTY_ROW_FUNCTION_CHAIN_OFFSET: "offsetof(MalPropertyStubEntry, function_chain)",
	PROPERTY_ROW_STORABLE_OFFSET: "offsetof(MalPropertyStubEntry, storable)",
	PROPERTY_ROW_ABSENT: "MAL_STUB_ABSENT",
	PROPERTY_ROW_INHERITED: "MAL_STUB_INHERITED",
	PROPERTY_ROW_ACCESSOR: "MAL_STUB_ACCESSOR",
	SHAPE_ADDRESS_SHIFT: "MAL_SHAPE_SIZE_BITS",
	OBJECT_HOLDS_FIELDS_BIT: "__builtin_ctzll(MAL_OBJECT_HOLDS_FIELDS)",
	OBJECT_FIELDS_BESIDE_BIT: "__builtin_ctzll(MAL_OBJECT_FIELDS_BESIDE)",
	OBJECT_LAYOUT_BITS: "__builtin_ctz(MAL_LAYOUT_LIMIT)",
	TABLE_SIZE_OFFSET: "offsetof(MalTable, size)",
	TABLE_COUNT_OFFSET: "offsetof(MalTable, entry_count)",
	TABLE_ENTRY_CAPACITY_OFFSET: "offsetof(MalTable, entry_capacity)",
	TABLE_ROWS_OFFSET: "offsetof(MalTable, entries)",
	TABLE_INDEX_ORDER_OFFSET: "offsetof(MalTable, index_order)",
	TABLE_SLOT_CAPACITY_OFFSET: "offsetof(MalTable, slot_capacity)",
	TABLE_SMALL_MIN_CAPACITY: "MAL_TABLE_SMALL_MIN_CAPACITY",
	TABLE_ROW_SIZE: "sizeof(MalTableEntry)",
	TABLE_ROW_VALUE_OFFSET: "offsetof(MalTableEntry, payload)",
	TABLE_KIND_SHIFT: "MAL_TABLE_KIND_SHIFT",
	TABLE_KIND_BITS: "__builtin_popcountll(MAL_TABLE_KIND_MASK)",
	TABLE_STRING_KIND: "MAL_TABLE_STRING >> MAL_TABLE_KIND_SHIFT",
	TABLE_ACCESSOR_BIT: "__builtin_ctz(MAL_PROPERTY_ACCESSOR) + MAL_TABLE_FLAGS_SHIFT",
	TABLE_OWNS_DATA_BIT: "__builtin_ctzll(MAL_TABLE_OWNS_DATA)",
	TABLE_FLAGS_OFFSET: "offsetof(MalTable, process_environment)",
	TABLE_STORE_FLAGS:
		"UINT32_C(0xff) << 8 * (offsetof(MalTable, as_made) - offsetof(MalTable, process_environment)) | UINT32_C(0xff)",
	TABLE_ROW_STATE_BITS: "__builtin_ctzll(MAL_TABLE_OWNS_DATA) + 1 - MAL_TABLE_KIND_SHIFT",
	TABLE_PLAIN_NUMBER:
		"MAL_TABLE_INDEX >> MAL_TABLE_KIND_SHIFT | (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE) << (MAL_TABLE_FLAGS_SHIFT - MAL_TABLE_KIND_SHIFT)",
};

/** What `abi.ts` exports that no C constant states. */
const COMPILER_ONLY: ReadonlySet<string> = new Set([
	// Goes into the manifest of the pack, which the driver compares.
	"PACK_ABI_VERSION",
	// Names of symbols, segments and sections, which the linker resolves.
	"MATH_CALLBACKS",
	"MATH_ENTRIES",
	"DATA_VIEW_CALLBACKS",
	"BUFFER_READ_CALLBACK",
	"KEPT_HELPERS",
	"SHARED_CODE",
	"RUNTIME_HALVES",
	"KEPT_REGISTERS",
	"KEEP_GENERAL",
	"KEEP_DOUBLE",
	"DEFINITION_SEGMENT",
	"DEFINITION_SECTION",
	"ELF_DEFINITION_SECTION",
	"SOURCE_ROOT_SYMBOL",
	"SITE_SEGMENT",
	"SITE_SECTION",
	"SITE_SYMBOL",
	// A generated macro hands these to the pack.
	"VM_WORDS",
]);

/** What `mal_poc.h` defines that the compiler has no name for. */
const HEADER_ONLY: ReadonlySet<string> = new Set([
	// The section of the pack's own frame descriptor, which code reaches by its symbol.
	"MAL_POC_FRAMES_SECTION",
	// Code stores this one and tests for it as a zero word.
	"MAL_POC_ACTIVE_ARRAY_CURSOR",
	// The portable executor finds state by function index, generated code through its row.
	"MAL_POC_VM_COMPILED_STATE_OFFSET",
	// Attributes, which keep the VM where `Roles.VM` has it.
	"MAL_POC_COMPILED_CALL",
	"MAL_POC_COMPILED_VM",
]);

type RuntimeOperation = (typeof RUNTIME)[number];

function dispatcherPath({ paths }: RuntimeOperation) {
	return paths.find(({ by }) => by === "runtime");
}

/** Whether the dispatcher avoids adding a GC-stress allocation boundary. */
function dispatcherSkipsStress(operation: RuntimeOperation): boolean {
	const path = dispatcherPath(operation);
	if (path === undefined) return false;
	return (
		(path.effects & Effect.collects) === 0 ||
		((path.effects & Effect.reenters) === 0 &&
			operation.paths.some(({ by }) => by === "inline"))
	);
}

/** The macros and enumerators `header` defines. */
function headerConstants(header: string): Set<string> {
	const code = header.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
	const names = [...code.matchAll(/^#define (MAL_POC_\w+)/gm)].map(([, name]) => name!);
	for (const [, body] of code.matchAll(/\benum\b[^{;]*\{([^}]*)\}/g))
		for (const [, name] of body!.matchAll(/(?:^|,)\s*(\w+)/g)) names.push(name!);
	return new Set(names);
}

/**
 * Which kept helpers their entries can't call, by what `header` declares of them. An entry
 * moves the first operand itself and leaves the others in the registers of the C convention
 * for integers, so an operand on the stack or in another register would get lost.
 */
function keptProblems(header: string): Array<string> {
	const code = header.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "").replace(/\s+/g, " ");
	return abi.KEPT_HELPERS.flatMap((symbol) => {
		const name = symbol.slice(1);
		const declared = new RegExp(`(\\w+) ${name}\\(([^()]*)\\);`).exec(code);
		if (declared === null) return [`${name} keeps registers, but is not declared`];
		const [vm, ...operands] = declared[2]!.trim().split(/ ?, ?/);
		return /^(?:void|bool|int32_t|MalValue)$/.test(declared[1]!) &&
			vm === "MalVm *vm" &&
			operands.length <= 5 &&
			operands.every((operand) =>
				/^(?:(?:MalValue|int32_t|uint32_t|MalPocNative) |[\w ]+ \*)\w+$/.test(operand),
			)
			? []
			: [`${name} keeps registers, but is ${declared[0]}`];
	});
}

function difference(left: ReadonlySet<string>, right: ReadonlySet<string>) {
	return [...left].filter((name) => !right.has(name));
}

/** Lines of assembly as a C string. */
function assembly(lines: ReadonlyArray<string>): string {
	return JSON.stringify(lines.map((line) => `\t${line}\n`).join(""));
}

function packSymbol(symbol: string): string {
	return `MAL_KEPT_PREFIX "${symbol.slice(1)}"`;
}

/** Machine code as C strings of assembly, whose jumps out of it go to symbols of the pack. */
function arm64Assembly({ code, relocations }: MachineCode<Arm64Relocation>): string {
	const words = new DataView(code.buffer, code.byteOffset, code.byteLength);
	const symbols = new Map(relocations.map(({ offset, symbol }) => [offset, symbol]));
	return Array.from({ length: code.length / 4 }, (_, index) => {
		const symbol = symbols.get(index * 4);
		const word = words.getUint32(index * 4, true);
		if (symbol === undefined) return assembly([`.inst ${word}`]);
		return `"\\t${word >>> 31 === 1 ? "bl" : "b"} " ${packSymbol(symbol)} "\\n"`;
	}).join(" ");
}

function x64Assembly({ code, relocations }: MachineCode<X64Relocation>): string {
	const result: Array<string> = [];
	let at = 0;
	const bytes = (end: number) => {
		if (end > at) result.push(assembly([`.byte ${code.subarray(at, end).join(",")}`]));
	};
	for (const { offset, symbol, addend } of relocations) {
		bytes(offset);
		result.push(`"\\t.long " ${packSymbol(symbol)} " - . + ${addend}\\n"`);
		at = offset + 4;
	}
	bytes(code.length);
	return result.join(" ");
}

/**
 * What the compiler's own machines make in each kind of pack. `emit` gets a new machine per
 * piece of code.
 */
function perPack(
	name: string,
	emit: (
		write: (body: (asm: Machine, target: SharedCodeTarget) => void) => string,
	) => string,
): ReadonlyArray<string> {
	const arm64 = (realms: boolean) =>
		emit((body) => {
			const asm = new Arm64Machine(Reach.short, false);
			body(asm, { roles: arm64Roles, float16: true, realms });
			return arm64Assembly(asm.finish());
		});
	const x64 = (realms: boolean) =>
		emit((body) => {
			const asm = new X64Machine();
			body(asm, { roles: x64Roles, float16: false, realms });
			return x64Assembly(asm.finish(true));
		});
	return [
		["defined(__aarch64__) && MAL_REALMS", arm64(true)],
		["defined(__aarch64__)", arm64(false)],
		["MAL_REALMS", x64(true)],
		["1", x64(false)],
	].flatMap(([condition, code], index, { length }) => [
		`#${index === 0 ? "if" : "elif"} ${condition}`,
		`#define ${name} ${code}`,
		...(index === length - 1 ? ["#endif"] : []),
	]);
}

/** The bodies whose sites keep no value in the word scratch. */
const WORD_SCRATCH_BODIES: ReadonlySet<SharedCode> = new Set([
	"construct",
	"constructOwn",
	"newObject",
	"privateShape",
	"siteStore",
]);

/**
 * The machine code of `SHARED_CODE` and of the helpers in `RUNTIME_HALVES`, as rows of
 * `MAL_POC_SHARED_CODE(M)` per kind of pack. A pack that counts what its helpers do, or checks
 * each call of one, leaves every access to C.
 */
const isSharedEntry = (name: SharedCode): name is keyof typeof SHARED_ENTRIES =>
	name in SHARED_ENTRIES;

function sharedAssembly(): ReadonlyArray<string> {
	return [
		"#if MAL_PERF_STATS || MAL_OPERATION_ASSERTIONS",
		...sharedRows(true),
		"#else",
		...sharedRows(false),
		"#endif",
	];
}

function sharedRows(leavesReads: boolean): ReadonlyArray<string> {
	return perPack("MAL_POC_SHARED_CODE(M)", (write) => {
		const row = (
			symbol: string,
			body: (asm: Machine, target: SharedCodeTarget) => void,
			usesWordScratch = false,
		) => {
			const code = write((asm, target) => {
				asm.beginShared();
				asm.reserveWordScratch?.(usesWordScratch);
				body(asm, target);
			});
			return `M(${symbol.slice(1)}, ${code})`;
		};
		return [
			...(Object.keys(abi.SHARED_CODE) as Array<SharedCode>).map((name) =>
				row(
					abi.SHARED_CODE[name],
					(asm, target) => {
						const reads = { ...target, leavesReads };
						if (isSharedEntry(name)) {
							SHARED_ENTRIES[name](asm, reads);
							return;
						}
						const leave = () => asm.returnFromShared();
						SHARED_BODIES[name](asm, reads, leave);
						leave();
					},
					WORD_SCRATCH_BODIES.has(name),
				),
			),
			...(Object.keys(abi.RUNTIME_HALVES) as Array<keyof typeof abi.RUNTIME_HALVES>).map(
				(name) =>
					row(abi.HELPERS[name], (asm, target) =>
						emitHelper(asm, { ...target, leavesReads }, name),
					),
			),
		].join(" ");
	});
}

function emitHelper(
	asm: Machine,
	target: SharedCodeTarget,
	name: keyof typeof abi.RUNTIME_HALVES,
): void {
	const [, first, second, third] = target.roles.ARGS;
	switch (name) {
		case "getNamed":
		case "setNamed":
		case "setNamedSloppy":
			return emitNamedHelper(asm, target, name);
		case "getFixed":
			return emitFixedHelper(asm, target);
		case "object":
			return emitObjectHelper(asm, target);
		case "arrayAppend":
			emitArrayAppend(asm, target, { array: first, value: second });
			break;
		case "getElement":
			emitElementRead(asm, target, first, true);
			break;
		case "setElement":
		case "setElementSloppy":
			emitElementStore(asm, target, first);
			break;
		case "hasProperty":
			emitPresence(asm, target, { object: second, key: first }, true);
			break;
		case "ownPropertyTest":
			emitPresence(asm, target, { object: first, key: second }, false);
			break;
		case "instanceOf":
			emitInstanceTest(asm, target, { value: first, constructor: second, site: third });
			break;
	}
	asm.continueAt(abi.RUNTIME_HALVES[name]);
}

function keptAssembly(): ReadonlyArray<string> {
	const instructions = (name: string, lines: ReadonlyArray<string>) =>
		`#define MAL_POC_KEPT_${name} ${assembly(lines)}`;
	const result: Array<string> = [];
	for (const [mode, doubles] of [
		["GENERAL", false],
		["ALL", true],
	] as const) {
		const save: Array<string> = [];
		const load: Array<string> = [];
		let offset = 0;
		const arm = (registers: ReadonlyArray<number>, prefix: "x" | "d") => {
			for (let index = 0; index < registers.length; index += 2) {
				const first = `${prefix}${registers[index]}`;
				const second = registers[index + 1];
				const address = `[sp, #${offset}]`;
				if (second !== undefined) {
					save.push(`stp ${first}, ${prefix}${second}, ${address}`);
					load.push(`ldp ${first}, ${prefix}${second}, ${address}`);
				} else {
					save.push(`stp ${first}, xzr, ${address}`);
					load.push(`ldr ${first}, ${address}`);
				}
				offset += 16;
			}
		};
		arm(abi.KEPT_REGISTERS.arm64.general, "x");
		if (doubles) arm(abi.KEPT_REGISTERS.arm64.double, "d");
		result.push(
			instructions(`ARM64_SAVE_${mode}`, [
				`sub sp, sp, #${offset}`,
				...save,
				"mov x1, x0",
				`mov x0, x${arm64Roles.VM}`,
			]),
			instructions(`ARM64_LOAD_${mode}`, [...load, `add sp, sp, #${offset}`]),
		);
	}
	const narrowDoubles = abi.KEPT_REGISTERS.arm64.double.slice(
		0,
		abi.KEPT_REGISTERS.x64.double.length,
	);
	const narrowBytes = Math.ceil((2 + narrowDoubles.length) / 2) * 16;
	result.push(
		instructions("ARM64_SAVE_NARROW", [
			`sub sp, sp, #${narrowBytes}`,
			"stp x1, x0, [sp]",
			...narrowDoubles.map((reg, index) => `str d${reg}, [sp, #${(index + 2) * 8}]`),
			`mov x0, x${arm64Roles.VM}`,
			"mov x1, x8",
		]),
		instructions("ARM64_LOAD_NARROW", [
			"mov x8, x0",
			"ldp x1, x0, [sp]",
			...narrowDoubles.map((reg, index) => `ldr d${reg}, [sp, #${(index + 2) * 8}]`),
			`add sp, sp, #${narrowBytes}`,
		]),
	);
	for (const [mode, fp] of [
		["GENERAL", []],
		["ALL", abi.KEPT_REGISTERS.x64.double],
	] as const) {
		const bytes = Math.ceil((2 + fp.length) / 2) * 16;
		result.push(
			instructions(`X64_SAVE_${mode}`, [
				`subq $${bytes}, %rsp`,
				"movq %rsi, (%rsp)",
				"movq %rdi, 8(%rsp)",
				...fp.map((reg, index) => `movsd %xmm${reg}, ${(index + 2) * 8}(%rsp)`),
				"movq %r13, %rdi",
				"movq %rax, %rsi",
			]),
			instructions(`X64_LOAD_${mode}`, [
				"movq (%rsp), %rsi",
				"movq 8(%rsp), %rdi",
				...fp.map((reg, index) => `movsd ${(index + 2) * 8}(%rsp), %xmm${reg}`),
				`addq $${bytes}, %rsp`,
			]),
		);
	}
	const firsts: ReadonlyMap<string, string> = new Map([
		[abi.HELPERS.getElement, "MAL_POC_KEPT_ELEMENT_READ"],
		[abi.HELPERS.setElement, "MAL_POC_KEPT_NUMBERED_STORE"],
		[abi.HELPERS.setElementSloppy, "MAL_POC_KEPT_NUMBERED_STORE"],
	]);
	const helpers = abi.KEPT_HELPERS.map(
		(name) => `M(${name.slice(1)}, ${firsts.get(name) ?? '""'})`,
	);
	// Anything else goes on to the helper itself, which starts with more of the same.
	const elementRead = perPack("MAL_POC_KEPT_ELEMENT_READ", (write) =>
		write((asm, target) => {
			asm.beginShared();
			asm.reserveWordScratch?.(false);
			emitElementRead(asm, target, target.roles.RET, false);
		}),
	);
	const numberedStore = perPack("MAL_POC_KEPT_NUMBERED_STORE", (write) =>
		write((asm, target) => {
			asm.beginShared();
			asm.reserveWordScratch?.(false);
			emitKeptNumberedStore(asm, target);
		}),
	);
	result.push(
		"#if MAL_PERF_STATS || MAL_OPERATION_ASSERTIONS",
		'#define MAL_POC_KEPT_ELEMENT_READ ""',
		'#define MAL_POC_KEPT_NUMBERED_STORE ""',
		"#else",
		...elementRead,
		...numberedStore,
		"#endif",
		`#define MAL_POC_KEPT_HELPERS(M) ${helpers.join(" ")}`,
	);
	return result;
}

/**
 * The static assertions that hold a pack to the compiler's own tables, as a C header
 * for a source file that includes `header`, the text of `mal_poc.h`, and the runtime's
 * headers. Throws for a constant that only one side has, unless it is listed here as
 * one: an unrelated constant would otherwise go unchecked without anyone deciding so.
 */
export function compilerAbiAssertions(header: string): string {
	const declared = headerConstants(header);
	const asserted = new Set<string>();
	const problems = keptProblems(header);

	function assertion(name: string, value: Constant, expression: string | undefined) {
		if (expression === undefined) {
			problems.push(`${name} has no C expression`);
			return "";
		}
		for (const [constant] of expression.matchAll(/\bMAL_POC_\w+/g)) {
			asserted.add(constant);
			if (!declared.has(constant)) problems.push(`${name} needs ${constant}`);
		}
		const literal = `0x${BigInt.asUintN(64, BigInt(value)).toString(16)}ull`;
		return `static_assert((uint64_t) (${expression}) == ${literal}, "the compiler's ${name}");`;
	}
	function table(
		tables: typeof TABLES,
		name: string,
		values: Readonly<Record<string, Constant>>,
	) {
		return Object.entries(values).map(([member, value]) =>
			assertion(`${name}.${member}`, value, tables[name]!(member)),
		);
	}

	const always: Array<string> = [];
	const realms: Array<string> = [];
	const unrelated = new Set<string>();
	// The generated header keys the runtime pack. Module loaders must emit it in the same order.
	for (const name of Object.keys(abi).sort()) {
		const value = abi[name as keyof typeof abi];
		if (typeof value === "function") continue;
		if (name === "HELPERS") {
			for (const symbol of Object.values(value as typeof abi.HELPERS))
				always.push(
					`static_assert(sizeof(&${symbol.slice(1)}) != 0, "the compiler's helper");`,
				);
		} else if (name in TABLES) {
			always.push(...table(TABLES, name, value as Record<string, Constant>));
		} else if (name in REALM_TABLES) {
			realms.push(...table(REALM_TABLES, name, value as Record<string, Constant>));
		} else if (
			(typeof value === "number" || typeof value === "bigint") &&
			(name in EXPRESSIONS || declared.has(`MAL_POC_${name}`))
		) {
			always.push(assertion(name, value, EXPRESSIONS[name] ?? `MAL_POC_${name}`));
		} else {
			unrelated.add(name);
		}
	}
	always.push(
		...table(TABLES, "Suspension", Suspension),
		...table(TABLES, "ResumeMode", ResumeMode),
		// Generated code passes the distance from the first of these operations.
		...table(TABLES, "ModuleOperation", {
			read: 0,
			initialize: Op.ModuleInitialize - Op.ModuleRead,
			assign: Op.ModuleAssign - Op.ModuleRead,
		}),
		...table(
			TABLES,
			"TypeofAnswer",
			Object.fromEntries(TYPEOF_ANSWERS.map(({ answer }, index) => [answer, index])),
		),
		assertion("TYPEOF_ANSWERS.length", TYPEOF_ANSWERS.length, "MAL_POC_TYPEOF_ANSWERS"),
		assertion(
			"MAX_STRING_CONCAT_INPUTS",
			MAX_STRING_CONCAT_INPUTS,
			"MAL_STRING_CONCAT_MAX_INPUTS",
		),
		assertion("BUILTINS.length", BUILTINS.length, "MAL_POC_BUILTIN_COUNT"),
		assertion("FORWARD_CALL", FORWARD_CALL, "MAL_POC_FORWARD_CALL"),
		assertion("FORWARD_APPLY", FORWARD_APPLY, "MAL_POC_FORWARD_APPLY"),
		assertion("REFLECT_APPLY", REFLECT_APPLY, "MAL_POC_REFLECT_APPLY"),
		...RUNTIME.map(({ name }, index) =>
			assertion(`RUNTIME.${name}`, index, runtimeEnumerator(name)),
		),
		assertion("RUNTIME.length", RUNTIME.length, "MAL_POC_RUNTIME_FUNCTION_COUNT"),
	);

	for (const name of difference(unrelated, COMPILER_ONLY))
		problems.push(`${name} of abi.ts has no counterpart in mal_poc.h`);
	for (const name of difference(COMPILER_ONLY, unrelated))
		problems.push(`${name} is listed as the compiler's alone, but it is not`);
	const headerAlone = new Set(difference(declared, asserted));
	for (const name of difference(headerAlone, HEADER_ONLY))
		problems.push(`${name} of mal_poc.h has no counterpart in the compiler`);
	for (const name of difference(HEADER_ONLY, headerAlone))
		problems.push(`${name} is listed as the header's alone, but it is not`);
	if (problems.length > 0)
		throw new Error(
			`the compiler and mal_poc.h disagree; relate each constant in src/runtime-pack/compiler-abi.ts:\n${problems.join("\n")}`,
		);

	return [
		"/* Generated by src/runtime-pack/compiler-abi.ts from the compiler's tables. */",
		"#pragma once",
		...always,
		...keptAssembly(),
		...sharedAssembly(),
		"#if MAL_REALMS",
		...realms,
		"#endif",
		"#if MAL_OPERATION_ASSERTIONS",
		...compilerOperationAssertions(),
		"#endif",
		`#define MAL_POC_VM_WORDS ${abi.VM_WORDS.map((word) => `0x${word.toString(16)}ull`).join(", ")}`,
		`#define MAL_POC_BUILTINS ${callbackTable(false, ".callback")}`,
		`#define MAL_POC_CALLED_BUILTINS ${callbackTable(true)}`,
		`#define MAL_POC_BUILTIN_IDENTITIES ${BUILTIN_CALLBACK_SYMBOLS.map((symbol) => `&${nativeIdentity(symbol)}`).join(", ")}`,
		`#define MAL_POC_BUILTIN_RECEIVERS ${BUILTINS.map((_, index) => Number(builtinHasReceiver(index))).join(", ")}`,
		`#define MAL_POC_BUILTIN_ENTRIES ${BUILTINS.map(builtinEntry).join(" ")}`,
		`#define MAL_POC_RUNTIME_SKIP_STRESS ${runtimeCases(RUNTIME.filter(dispatcherSkipsStress))}`,
		`#define MAL_POC_RUNTIME_ELSEWHERE ${runtimeCases(RUNTIME.filter((operation) => dispatcherPath(operation) === undefined))}`,
		`#define MAL_POC_RUNTIME_ENTRIES(M) ${RUNTIME.filter(dispatcherPath)
			.map(
				({ name }) =>
					`M(${runtimeEntrySymbol(name).slice(1)}, ${runtimeEnumerator(name)})`,
			)
			.join(" ")}`,
		"",
	].join("\n");
}
