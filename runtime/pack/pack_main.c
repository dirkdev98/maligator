#include "module_data.h"
#include "builtin_reflect.h"
#include "builtin_bigint.h"
#include "builtin_json.h"
#include "mal_poc.h"
#include "module_graph.h"
#include "pack_state.h"
#include "pack_installers.h"
#include "pack_operation_scope.h"

#include <errno.h>
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <stddef.h>

#include "arguments_object.h"
#include "ascii.h"
#include "array_buffer_object.h"
#include "array_object.h"
#include "async_function.h"
#include "base64.h"
#include "bound_function_object.h"
#include "builtin_array.h"
#include "builtin_disposable_stack.h"
#include "builtin_iterator.h"
#include "builtin_object.h"
#include "builtin_promise.h"
#include "builtin_regexp.h"
#include "builtin_string.h"
#include "error_text.h"
#include "gc.h"
#include "builtin_generator.h"
#include "generator_object.h"
#include "builtin_async_iterator.h"
#include "hex.h"
#include "intrinsics.h"
#include "layout.h"
#include "microtask.h"
#include "module_loader.h"
#include "module_namespace_object.h"
#include "promise_object.h"
#include "proxy_object.h"
#if MAL_PROFILE
#include "profile.h"
#include "runtime/mal_bridge.h"
#endif
#include "runtime/node_module.h"
#include "runtime/node_module_api.h"
#include "runtime/node_buffer.h"
#include "host/standard_stream.h"
#include "builtin_data_view.h"
#include "typed_array_object.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

#include "builtin_atomics.h"
#ifdef MAL_POC_TEST262
#include "runtime/test262_agent.h"
#include "test262_host.h"
#endif

/*
 * The runtime against mal_poc.h, then the compiler's own tables against both. The
 * header states the layout of a runtime without realms. Realm packs have other heap
 * tags and VM offsets, which only the compiler's tables state.
 */
static_assert(MAL_POC_NULL == MAL_VALUE_NULL, "mal_poc.h null encoding");
static_assert(MAL_POC_UNDEFINED == MAL_VALUE_UNDEFINED, "mal_poc.h undefined encoding");
static_assert(MAL_POC_TRUE == MAL_VALUE_TRUE, "mal_poc.h true encoding");
static_assert(MAL_POC_FALSE == MAL_VALUE_FALSE, "mal_poc.h false encoding");
static_assert(MAL_POC_INT32_TAG == MAL_VALUE_INT32, "mal_poc.h int32 encoding");
static_assert(MAL_POC_ARRAY_HOLE == MAL_VALUE_ARRAY_HOLE, "mal_poc.h hole encoding");
static_assert(
    MAL_VALUE_UNDEFINED == MAL_VALUE_NULL + 1 && MAL_VALUE_FALSE == MAL_VALUE_NULL + 2 &&
        MAL_VALUE_TRUE == MAL_VALUE_NULL + 3 &&
        __builtin_popcountll(MAL_VALUE_ARRAY_HOLE ^ MAL_VALUE_NULL) == 1,
    "the compiler tests for nullish, falsy and absent values as one range");
static_assert(MAL_POC_HEAP_LOW == MAL_VALUE_STRING, "mal_poc.h least heap reference");
static_assert(MAL_POC_PAYLOAD_MASK == MAKS_PTR, "mal_poc.h heap payload mask");
static_assert(MAL_POC_HEAP_TYPE_OFFSET == offsetof(MalHeapHeader, type), "mal_poc.h heap type offset");
static_assert(sizeof(MalHeapType) == 1, "mal_poc.h heap type size");
static_assert(MAL_POC_HEAP_TYPE_OBJECT == MAL_HEAP_OBJECT, "mal_poc.h object heap type");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_FUNCTION == MAL_HEAP_FUNCTION_OBJECT, "mal_poc.h function type");
static_assert(MAL_POC_FUNCTION_WINDOW_OFFSET == offsetof(MalFunctionObject, construct_slack.window), "mal_poc.h function window");
static_assert(MAL_POC_FUNCTION_SETTLED_OFFSET == offsetof(MalFunctionObject, initial_own_keys) &&
    MAL_POC_FUNCTION_SETTLED_OFFSET + sizeof(u32) ==
        offsetof(MalFunctionObject, construct_slack) + sizeof(MalConstructSlack), "mal_poc.h function settled word");
static_assert(MAL_POC_FUNCTION_INDEX_OFFSET == offsetof(MalFunctionObject, function_index), "mal_poc.h function index");
static_assert(
    MAL_POC_FUNCTION_ENVIRONMENT_OFFSET == offsetof(MalFunctionObject, creation_env), "mal_poc.h function environment");
#if !MAL_REALMS
static_assert(
    MAL_POC_PLAIN_FUNCTION_ENTRY_OFFSET == offsetof(MalFunctionObject, negated_call_entry),
    "mal_poc.h plain function call entry");
#endif
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_NATIVE_FUNCTION == MAL_HEAP_NATIVE_FUNCTION_OBJECT, "mal_poc.h native function type");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_BOUND_FUNCTION == MAL_HEAP_BOUND_FUNCTION_OBJECT, "mal_poc.h bound function type");
static_assert(MAL_POC_NATIVE_CALLBACK_OFFSET == offsetof(MalNativeFunctionObject, callback), "mal_poc.h native callback");
static_assert(MAL_POC_OBJECT_BORROWS_OFFSET == offsetof(MalObject, inline_payload_eights) &&
    MAL_POC_OBJECT_BORROWS == MAL_OBJECT_BORROWED_FUNCTION_STORAGE, "mal_poc.h borrowed storage");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_ARRAY == MAL_HEAP_ARRAY_OBJECT, "mal_poc.h array heap type");
static_assert(MAL_POC_OBJECT_SHAPE_OFFSET == offsetof(MalObject, shape_word), "mal_poc.h object shape");
static_assert(MAL_POC_OBJECT_RECORDED == MAL_OBJECT_RECORDED && MAL_POC_OBJECT_RECORDED >> MAL_POC_OBJECT_RECORDED_BIT == 1, "mal_poc.h recorded object");
static_assert(MAL_POC_OBJECT_OBSERVED == MAL_OBJECT_OBSERVED && MAL_POC_OBJECT_OBSERVED >> MAL_POC_OBJECT_OBSERVED_BIT == 1, "mal_poc.h observed object");
static_assert(MAL_POC_OBJECT_LAYOUT_SHIFT == MAL_SHAPE_WORD_BITS, "mal_poc.h object layout");
static_assert(MAL_POC_OBJECT_FLAGS_OFFSET == offsetof(MalObject, header) + sizeof(MalHeapHeader), "mal_poc.h object flags");
static_assert(
    MAL_POC_OBJECT_COMPACT_FIELDS_OFFSET == sizeof(MalObject) + sizeof(void *), "mal_poc.h compact fields");
static_assert(MAL_POC_SYMBOL_PRIVATE_SHAPE_OFFSET == offsetof(MalSymbol, private_shape), "mal_poc.h private name");
static_assert(MAL_POC_SHAPE_COUNT_OFFSET == offsetof(MalShape, inline_count), "mal_poc.h shape count");
static_assert(MAL_POC_SHAPE_LAYOUT_OFFSET == offsetof(MalShape, layout), "mal_poc.h shape layout");
static_assert(MAL_POC_SHAPE_FOR_IN_KEYS_OFFSET == offsetof(MalShape, for_in_keys), "mal_poc.h shape for-in keys");
static_assert(MAL_POC_SHAPE_PROPERTIES_OFFSET == offsetof(MalShape, props), "mal_poc.h shape properties");
static_assert(MAL_POC_SHAPE_BY_SLOT_OFFSET == offsetof(MalShape, by_slot), "mal_poc.h shape rows by slot");
static_assert(MAL_POC_SHAPE_PROPERTY_SIZE == sizeof(MalShapeProp) && offsetof(MalShapeProp, key) == 0,
    "mal_poc.h shape property");
static_assert(MAL_OBJECT_COMPACT == 0 && MAL_OBJECT_DEFERRED << 14 == MAL_POC_OBJECT_EXTERNAL_STORAGE &&
    MAL_OBJECT_EMBEDDED << 14 == MAL_POC_OBJECT_STORAGE_RECORD &&
    MAL_OBJECT_EXTERNAL << 14 == (MAL_POC_OBJECT_STORAGE_RECORD | MAL_POC_OBJECT_EXTERNAL_STORAGE),
    "mal_poc.h storage kinds");
static_assert(MAL_POC_OBJECT_STORAGE_OFFSET == sizeof(MalObject), "mal_poc.h object storage word");
static_assert(MAL_POC_STORAGE_PROTOTYPE_OFFSET == offsetof(MalObjectStorage, prototype), "mal_poc.h storage prototype");
static_assert(MAL_POC_STORAGE_FIELDS_OFFSET == offsetof(MalObjectStorage, fields), "mal_poc.h storage fields");
static_assert(MAL_POC_STORAGE_OVERFLOW_OFFSET == offsetof(MalObjectStorage, overflow), "mal_poc.h storage overflow");
static_assert(MAL_POC_TABLE_AS_MADE_OFFSET == offsetof(MalTable, as_made), "mal_poc.h table as made");
static_assert(MAL_POC_STRING_LENGTH_OFFSET == offsetof(MalString, length), "mal_poc.h string length");
static_assert(sizeof(((MalString *) nullptr)->length) == 4, "mal_poc.h string length size");
static_assert(MAL_POC_STRING_LENGTH_OFFSET == offsetof(MalBigInt, sign) && sizeof(((MalBigInt *) nullptr)->sign) == 4,
    "generated code reads the length of a string and the sign of a BigInt alike");
static_assert(MAL_POC_STRING_UNITS_OFFSET == offsetof(MalString, latin1_units) &&
        MAL_POC_STRING_UNITS_OFFSET == offsetof(MalString, code_units) &&
        MAL_POC_STRING_UNITS_OFFSET == offsetof(MalString, inline_latin1_units),
    "mal_poc.h string units");
static_assert(MAL_POC_STRING_INLINE_STORAGE == MAL_STRING_STORAGE_INLINE, "mal_poc.h inline string storage");
// Generated code treats every kind from DEPENDENT up as indirect by testing one bit, and
// tells a slice from a rope by another. No value is a BUILDER, only the parent of a slice.
static_assert(MAL_POC_STRING_INDIRECT_STORAGE == MAL_STRING_STORAGE_DEPENDENT, "mal_poc.h indirect string storage");
static_assert((MAL_POC_STRING_INDIRECT_STORAGE | MAL_POC_STRING_ROPE_STORAGE) == MAL_STRING_STORAGE_CONS, "mal_poc.h rope string storage");
static_assert(MAL_POC_STRING_PARENT_OFFSET == offsetof(MalString, parent), "mal_poc.h string parent");
static_assert(MAL_POC_STRING_SLICE_START_OFFSET == offsetof(MalString, slice_offset), "mal_poc.h string slice start");
static_assert(MAL_POC_SITE_CACHE_OFFSET == offsetof(MalPocSite, cache), "mal_poc.h site cache offset");
static_assert(MAL_POC_CACHE_SHAPE_OFFSET == offsetof(MalInlineCache, shape), "mal_poc.h cache shape");
static_assert(MAL_POC_SITE_OWN_SHAPE_OFFSET == offsetof(MalPocSite, own_shape), "mal_poc.h site own shape");
static_assert(MAL_POC_SITE_OWN_FIELD_OFFSET == offsetof(MalPocSite, own_field), "mal_poc.h site own field");
static_assert(MAL_POC_CACHE_MODE_OFFSET == offsetof(MalInlineCache, mode), "mal_poc.h cache mode");
static_assert(sizeof(((MalInlineCache *) nullptr)->mode) == 1, "mal_poc.h cache mode size");
static_assert(MAL_POC_ARRAY_ELEMENTS_OFFSET == offsetof(MalArrayObject, elements), "mal_poc.h array elements");
static_assert(MAL_POC_ARRAY_DENSE_COUNT_OFFSET == offsetof(MalArrayObject, dense_count), "mal_poc.h dense count");
static_assert(sizeof(((MalArrayObject *) nullptr)->dense_count) == 4, "mal_poc.h dense count size");
static_assert(
    MAL_POC_ARRAY_FLAGS_OFFSET == offsetof(MalArrayObject, dense_count) + sizeof(u32), "mal_poc.h array flags");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_TYPED_ARRAY == MAL_HEAP_TYPED_ARRAY_OBJECT, "mal_poc.h heap_type_typed_array");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_DATA_VIEW == MAL_HEAP_DATA_VIEW_OBJECT, "mal_poc.h data view heap type");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_PROXY == MAL_HEAP_PROXY_OBJECT, "mal_poc.h proxy heap type");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_MAP == MAL_HEAP_MAP_OBJECT, "mal_poc.h map heap type");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_SET == MAL_HEAP_SET_OBJECT, "mal_poc.h set heap type");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_ARRAY_BUFFER == MAL_HEAP_ARRAY_BUFFER_OBJECT, "mal_poc.h buffer heap type");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_PROMISE == MAL_HEAP_PROMISE_OBJECT, "mal_poc.h promise heap type");
static_assert(MAL_REALMS || MAL_POC_HEAP_TYPE_DATE == MAL_HEAP_DATE_OBJECT, "mal_poc.h date heap type");
/* Generated code reads the named fields of all these types itself. */
#define MAL_POC_TYPES_BETWEEN(first, last) ((UINT64_C(2) << (last)) - (UINT64_C(1) << (first)))
static_assert(MAL_HEAP_NATIVE_FUNCTION_OBJECT == MAL_HEAP_FUNCTION_OBJECT + 1 &&
        MAL_HEAP_BOUND_FUNCTION_OBJECT == MAL_HEAP_FUNCTION_OBJECT + 2 &&
        MAL_HEAP_ARRAY_OBJECT == MAL_HEAP_FUNCTION_OBJECT + 3 &&
        (MAL_POC_TYPES_BETWEEN(MAL_HEAP_ARRAY_OBJECT, MAL_HEAP_SET_OBJECT) & ~MAL_VM_OWN_SLOT_TYPES) == 0 &&
        (MAL_POC_TYPES_BETWEEN(MAL_HEAP_ARRAY_BUFFER_OBJECT, MAL_HEAP_PROMISE_OBJECT) & ~MAL_VM_OWN_SLOT_TYPES) == 0 &&
        (MAL_VM_OWN_SLOT_TYPES >> MAL_HEAP_DATE_OBJECT & 1) != 0,
    "movedFields takes only types with named own slots");
static_assert(MAL_POC_TYPEOF_ANSWERS == MAL_TYPEOF_RESULT_COUNT, "mal_poc.h typeof answers");
static_assert(MAL_POC_PROXY_CALLABLE_OFFSET == offsetof(MalProxyObject, callable), "mal_poc.h callable proxy");
static_assert(MAL_POC_TYPED_ARRAY_BUFFER_OFFSET == offsetof(MalTypedArrayObject, buffer), "mal_poc.h typed_array_buffer_offset");
static_assert(MAL_POC_TYPED_ARRAY_BYTE_OFFSET == offsetof(MalTypedArrayObject, byte_offset), "mal_poc.h typed_array_byte_offset");
static_assert(MAL_POC_TYPED_ARRAY_LENGTH_OFFSET == offsetof(MalTypedArrayObject, length), "mal_poc.h typed_array_length_offset");
static_assert(MAL_POC_TYPED_ARRAY_FIXED_BOUNDS_OFFSET == offsetof(MalTypedArrayObject, fixed_element_bounds), "mal_poc.h typed_array_fixed_bounds_offset");
static_assert(MAL_POC_ARRAY_BUFFER_DATA_OFFSET == offsetof(MalArrayBufferObject, data), "mal_poc.h array_buffer_data_offset");
static_assert(MAL_POC_ARRAY_BUFFER_STATE_OFFSET == offsetof(MalArrayBufferObject, resizable) &&
    offsetof(MalArrayBufferObject, detached) == offsetof(MalArrayBufferObject, resizable) + 1 &&
    offsetof(MalArrayBufferObject, shared) == offsetof(MalArrayBufferObject, resizable) + 2 &&
    offsetof(MalArrayBufferObject, immutable) == offsetof(MalArrayBufferObject, resizable) + 3,
    "mal_poc.h array buffer state");
static_assert(MAL_POC_DATA_VIEW_BUFFER_OFFSET == offsetof(MalDataViewObject, buffer), "mal_poc.h data view buffer");
static_assert(MAL_POC_DATA_VIEW_BYTE_OFFSET == offsetof(MalDataViewObject, byte_offset), "mal_poc.h data view byte offset");
static_assert(MAL_POC_DATA_VIEW_LENGTH_OFFSET == offsetof(MalDataViewObject, byte_length), "mal_poc.h data view length");
static_assert(MAL_POC_TYPED_ARRAY_INLINE_KIND_OFFSET == offsetof(MalTypedArrayObject, inline_kind), "mal_poc.h typed_array_inline_kind_offset");
static_assert(MAL_POC_TA_INT8 == MAL_TA_INT8, "mal_poc.h ta_int8");
static_assert(MAL_POC_TA_UINT8 == MAL_TA_UINT8, "mal_poc.h ta_uint8");
static_assert(MAL_POC_TA_UINT8_CLAMPED == MAL_TA_UINT8_CLAMPED, "mal_poc.h ta_uint8_clamped");
static_assert(MAL_POC_TA_INT16 == MAL_TA_INT16, "mal_poc.h ta_int16");
static_assert(MAL_POC_TA_UINT16 == MAL_TA_UINT16, "mal_poc.h ta_uint16");
static_assert(MAL_POC_TA_INT32 == MAL_TA_INT32, "mal_poc.h ta_int32");
static_assert(MAL_POC_TA_UINT32 == MAL_TA_UINT32, "mal_poc.h ta_uint32");
static_assert(MAL_POC_TA_FLOAT32 == MAL_TA_FLOAT32, "mal_poc.h ta_float32");
static_assert(MAL_POC_TA_FLOAT64 == MAL_TA_FLOAT64, "mal_poc.h ta_float64");
static_assert(MAL_POC_TA_FLOAT16 == MAL_TA_FLOAT16, "mal_poc.h ta_float16");
static_assert(MAL_POC_TA_NONE == MAL_TA_KIND_NONE, "mal_poc.h ta_none");
static_assert(sizeof(((MalTypedArrayObject *) nullptr)->byte_offset) == 4, "mal_poc.h typed array byte_offset size");
static_assert(sizeof(((MalTypedArrayObject *) nullptr)->length) == 4, "mal_poc.h typed array length size");
static_assert(sizeof(((MalTypedArrayObject *) nullptr)->fixed_element_bounds) == 1, "mal_poc.h typed array fixed_element_bounds size");
static_assert(MAL_POC_VM_ISOLATE_OFFSET == offsetof(MalVm, isolate), "mal_poc.h VM isolate");
static_assert(MAL_POC_VM_MARKING_OFFSET == offsetof(MalVm, gc_marking_active), "mal_poc.h VM marking");
static_assert(MAL_POC_HEAP_MARK_OFFSET == offsetof(MalHeapHeader, mark), "mal_poc.h heap mark");
static_assert(MAL_POC_HEAP_DIRTY_OFFSET == offsetof(MalHeapHeader, dirty), "mal_poc.h heap dirty");
static_assert(MAL_POC_HEAP_OLD == MAL_MARK_OLD, "mal_poc.h old heap mark");
static_assert(MAL_POC_HEAP_REMEMBERED == MAL_REMEMBERED_FULL, "mal_poc.h remembered heap state");
static_assert(MAL_POC_HEAP_REMEMBERED_RANGE == MAL_REMEMBERED_ARRAY_RANGE, "mal_poc.h remembered array range");
static_assert(MAL_POC_CAPTURE_SLOTS_OFFSET == offsetof(MalEnv, slots), "mal_poc.h capture slots");
static_assert(MAL_POC_CAPTURE_PARENT_OFFSET == offsetof(MalEnv, parent), "mal_poc.h capture parent");
static_assert(MAL_POC_CAPTURE_COUNT_OFFSET == offsetof(MalEnv, function_index) &&
    MAL_POC_CAPTURE_COUNT_OFFSET + 4 == offsetof(MalEnv, slot_count), "mal_poc.h capture count");
static_assert(MAL_POC_CELL_CURSOR_SIZE == sizeof(MalHeapCellCursor) && offsetof(MalHeapCellCursor, bits) == 0 &&
    MAL_POC_CELL_CURSOR_ADDRESS_OFFSET == offsetof(MalHeapCellCursor, word_address),
    "mal_poc.h cell cursor");
static_assert(1 << MAL_POC_CELL_UNIT_SHIFT == MAL_GC_CELL_ALIGN, "mal_poc.h cell unit");
static_assert(sizeof(((MalHeap *) nullptr)->fresh_mark) == 4, "mal_poc.h fresh mark size");
static_assert(MAL_POC_FUNCTION_SIZE == sizeof(MalFunctionObject), "mal_poc.h function size");
static_assert(MAL_POC_ARRAY_INLINE_ELEMENTS_OFFSET == sizeof(MalArrayObject), "mal_poc.h array inline elements");
#if !MAL_REALMS
static_assert(MAL_POC_HEAP_TYPE_ENV == MAL_HEAP_ENV, "mal_poc.h environment heap type");
static_assert(MAL_POC_HEAP_TYPE_ACCESSORS == MAL_HEAP_PROPERTY_ACCESSORS, "mal_poc.h accessors heap type");
static_assert(MAL_POC_VM_CELL_CURSORS_OFFSET == offsetof(MalVm, heap.cell_cursors), "mal_poc.h vm_cell_cursors_offset");
static_assert(MAL_POC_VM_FRESH_MARK_OFFSET == offsetof(MalVm, heap.fresh_mark), "mal_poc.h vm_fresh_mark_offset");
static_assert(MAL_POC_VM_SHAPE_ROOT_OFFSET == offsetof(MalVm, heap.shape_root), "mal_poc.h vm_shape_root_offset");
static_assert(MAL_POC_VM_OBJECT_PROTOTYPE_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]), "mal_poc.h vm_object_prototype_offset");
static_assert(MAL_POC_VM_ARRAY_PROTOTYPE_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), "mal_poc.h vm_array_prototype_offset");
static_assert(MAL_POC_VM_ARRAY_PUSH_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE_PUSH]), "mal_poc.h vm_array_push_offset");
static_assert(MAL_POC_VM_FUNCTION_CALL_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL]), "mal_poc.h vm_function_call_offset");
static_assert(MAL_POC_VM_FUNCTION_APPLY_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY]), "mal_poc.h vm_function_apply_offset");
static_assert(MAL_POC_VM_DATA_VIEW_PROTOTYPE_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_DATA_VIEW_PROTOTYPE]), "mal_poc.h vm_data_view_prototype_offset");
static_assert(MAL_POC_VM_MAP_PROTOTYPE_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE]), "mal_poc.h vm_map_prototype_offset");
static_assert(MAL_POC_VM_SET_PROTOTYPE_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_SET_PROTOTYPE]), "mal_poc.h vm_set_prototype_offset");
static_assert(MAL_POC_VM_CODE_UNIT_STRINGS_OFFSET == offsetof(MalVm, code_unit_strings), "mal_poc.h vm_code_unit_strings_offset");
static_assert(MAL_POC_CODE_UNIT_STRINGS == sizeof(((MalVm *) nullptr)->code_unit_strings) / sizeof(MalString *), "mal_poc.h code unit strings");
static_assert(MAL_POC_VM_STRING_PROTOTYPE_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_STRING_PROTOTYPE]), "mal_poc.h vm_string_prototype_offset");
static_assert(MAL_POC_VM_NUMBER_PROTOTYPE_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_NUMBER_PROTOTYPE]), "mal_poc.h vm_number_prototype_offset");
static_assert(MAL_POC_VM_MISSING_ROWS_OFFSET == offsetof(MalVm, builtin_missing_rows), "mal_poc.h vm_missing_rows_offset");
static_assert(MAL_POC_VM_CHAIN_ROWS_OFFSET == offsetof(MalVm, inherited_property_stub), "mal_poc.h vm_chain_rows_offset");
static_assert(MAL_POC_VM_PROPERTY_ROWS_OFFSET == offsetof(MalVm, property_stub), "mal_poc.h vm_property_rows_offset");
static_assert(MAL_POC_VM_CONSTRUCTIONS_OFFSET == offsetof(MalVm, constructions), "mal_poc.h vm_constructions_offset");
static_assert(MAL_POC_VM_ATOM_ROWS_OFFSET == offsetof(MalVm, key_atom_cache), "mal_poc.h vm_atom_rows_offset");
static_assert(MAL_POC_VM_HEAP_EPOCH_OFFSET == offsetof(MalVm, heap.epoch), "mal_poc.h vm_heap_epoch_offset");
static_assert(MAL_POC_VM_ARRAY_POP_OFFSET == offsetof(MalVm, intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE_POP]), "mal_poc.h vm_array_pop_offset");
#endif
static_assert(MAL_REALMS || MAL_POC_VM_ARRAY_ELEMENTS_EPOCH_OFFSET == offsetof(MalVm, semantic_epochs.array_elements), "mal_poc.h vm_array_elements_epoch_offset");
static_assert(MAL_REALMS || MAL_POC_VM_ARRAY_ITERATION_EPOCH_OFFSET == offsetof(MalVm, semantic_epochs.array_iteration), "mal_poc.h vm_array_iteration_epoch_offset");
static_assert(MAL_POC_OBJECT_PROTOTYPE_OFFSET == sizeof(MalObject), "mal_poc.h object_prototype_offset");
static_assert(MAL_POC_ARRAY_LENGTH_OFFSET == offsetof(MalArrayObject, length), "mal_poc.h array_length_offset");
static_assert(MAL_POC_ARRAY_CAPACITY_OFFSET == offsetof(MalArrayObject, capacity), "mal_poc.h array_capacity_offset");
static_assert(MAL_POC_CACHE_VALUE_OFFSET == offsetof(MalInlineCache, value), "mal_poc.h cache_value_offset");
static_assert(MAL_POC_CACHE_OBJECT_OFFSET == offsetof(MalInlineCache, obj), "mal_poc.h cache_object_offset");
static_assert(MAL_POC_CACHE_ANSWERED_SHAPE_OFFSET == offsetof(MalInlineCache, answered_shape), "mal_poc.h cache_answered_shape_offset");
static_assert(MAL_POC_CACHE_PROTO_OFFSET == offsetof(MalInlineCache, proto_object), "mal_poc.h cache_proto_offset");
static_assert(MAL_POC_CACHE_WATCHED_EPOCH_OFFSET == offsetof(MalInlineCache, watched_epoch), "mal_poc.h cache_watched_epoch_offset");
static_assert(MAL_POC_CACHE_POLY_COUNT_OFFSET == offsetof(MalInlineCache, poly_count), "mal_poc.h cache_poly_count_offset");
static_assert(MAL_POC_CACHE_RECEIVER_TYPE_OFFSET == offsetof(MalInlineCache, receiver_type), "mal_poc.h cache_receiver_type_offset");
static_assert(MAL_POC_CACHE_MODE_INHERITED_VALUE == MAL_IC_MODE_INHERITED_VALUE, "mal_poc.h cache_mode_inherited_value");
static_assert(MAL_POC_CACHE_MODE_TRANSITION == MAL_IC_MODE_TRANSITION, "mal_poc.h cache_mode_transition");
static_assert(MAL_POC_CACHE_PROTOTYPES_OFFSET == offsetof(MalInlineCache, proto_object[1]), "mal_poc.h cache_prototypes_offset");
static_assert(sizeof(MalPocLayout) == sizeof(MalPocSite), "a layout takes the place of a site");
static_assert(offsetof(MalPocLayout, served) == offsetof(MalPocSite, cache) &&
    sizeof(MalPocLayout) - offsetof(MalPocLayout, served) == sizeof(MalInlineCache), "a layout has the cache of a site");
static_assert(offsetof(MalPocLayout, prototype_object) == offsetof(MalPocLayout, served) + 8, "compiled code loads both at once");
static_assert(sizeof(MalPocConstruction) == sizeof(((MalVm *) nullptr)->constructions[0]) &&
    1 << MAL_POC_CONSTRUCTION_ROWS_BITS == MAL_CONSTRUCTION_ROWS, "a construction has a row of the VM");
static_assert(MAL_POC_LAYOUT_HEADER_OFFSET == offsetof(MalPocLayout, header) &&
    offsetof(MalPocLayout, header) == offsetof(MalObject, header), "mal_poc.h layout_header_offset");
static_assert(MAL_POC_LAYOUT_SHAPE_OFFSET == offsetof(MalPocLayout, shape) &&
    offsetof(MalPocLayout, shape) == offsetof(MalObject, shape_word) &&
    sizeof(((MalPocLayout *) nullptr)->shape) == sizeof(MalObject) - offsetof(MalObject, shape_word), "mal_poc.h layout_shape_offset");
static_assert(MAL_POC_LAYOUT_SETTLED_OFFSET == offsetof(MalPocLayout, settled), "mal_poc.h layout_settled_offset");
static_assert(MAL_POC_LAYOUT_CONSTRUCTOR_OFFSET == offsetof(MalPocLayout, constructor), "mal_poc.h layout_constructor_offset");
static_assert(MAL_POC_LAYOUT_PROTOTYPE_OFFSET == offsetof(MalPocLayout, prototype), "mal_poc.h layout_prototype_offset");
static_assert(MAL_POC_LAYOUT_CURSOR_OFFSET == offsetof(MalPocLayout, cursor), "mal_poc.h layout_cursor_offset");
static_assert(MAL_POC_LAYOUT_CELL_SIZE_OFFSET == offsetof(MalPocLayout, cell_size), "mal_poc.h layout_cell_size_offset");
static_assert(MAL_POC_LAYOUT_PROTOTYPE_SLOT_OFFSET == offsetof(MalPocLayout, prototype_slot), "mal_poc.h layout_prototype_slot_offset");
static_assert(MAL_POC_LAYOUT_SPARE_START_OFFSET == offsetof(MalPocLayout, spare_start), "mal_poc.h layout_spare_start_offset");
static_assert(MAL_POC_LAYOUT_SPARE_END_OFFSET == offsetof(MalPocLayout, spare_end), "mal_poc.h layout_spare_end_offset");
static_assert(MAL_POC_CACHE_CHILD_OFFSET == offsetof(MalInlineCache, child_word), "mal_poc.h cache_child_offset");
static_assert(MAL_POC_OBJECT_SLOT_CAPACITY_OFFSET == offsetof(MalObject, slot_capacity), "mal_poc.h object_slot_capacity_offset");
static_assert(MAL_POC_CACHE_MODE_WATCHED_VALUE == MAL_IC_MODE_WATCHED_VALUE, "mal_poc.h cache_mode_watched_value");
static_assert(MAL_POC_CACHE_MODE_PRIMITIVE_VALUE == MAL_IC_MODE_PRIMITIVE_VALUE, "mal_poc.h primitive value cache mode");
static_assert(MAL_POC_CACHE_MODE_TYPED_ARRAY_LENGTH == MAL_IC_MODE_TYPED_ARRAY_LENGTH, "mal_poc.h typed array length cache mode");
static_assert(MAL_REALMS || MAL_POC_VM_WATCHED_METHODS_EPOCH_OFFSET == offsetof(MalVm, semantic_epochs.watched_methods), "mal_poc.h vm_watched_methods_epoch_offset");
static_assert(MAL_REALMS || MAL_POC_VM_WATCHED_OBJECTS_EPOCH_OFFSET == offsetof(MalVm, semantic_epochs.watched_objects), "mal_poc.h vm_watched_objects_epoch_offset");
static_assert(MAL_POC_VM_COMPLETION_KIND_OFFSET == offsetof(MalVm, completion.kind), "mal_poc.h completion kind");
static_assert(sizeof(((MalVm *) nullptr)->completion.kind) == 1, "mal_poc.h completion kind size");
static_assert(MAL_COMPLETION_NORMAL == 0, "mal_poc.h normal completion");
static_assert(MAL_POC_VM_STACK_LIMIT_OFFSET == offsetof(MalVm, stack_limit), "mal_poc.h stack limit offset");
static_assert(sizeof(((MalVm *) nullptr)->stack_limit) == 8, "mal_poc.h stack limit size");
static_assert(
    MAL_POC_VM_ENTRY_STACK_LIMIT_OFFSET == offsetof(MalVm, stack_poll_limits.entry), "mal_poc.h entry stack limit");
static_assert(
    MAL_POC_VM_LOOP_BOUNDARY_OFFSET == offsetof(MalVm, stack_poll_limits.boundary), "mal_poc.h loop boundary");
static_assert(sizeof(_Atomic(uptr)) == 8, "mal_poc.h poll limit size");
static_assert(
    MAL_POC_VM_COMPILED_STATE_OFFSET == offsetof(MalVm, compiled_state), "mal_poc.h compiled state offset");
static_assert(MAL_POC_VM_CALL_ENTRIES_OFFSET == offsetof(MalVm, call_entries), "mal_poc.h call entries offset");
static_assert(MAL_POC_VM_CALL_ENTRY_COUNT_OFFSET == offsetof(MalVm, function_capacity), "mal_poc.h call entry count offset");
static_assert(sizeof(((MalVm *) nullptr)->function_capacity) == 4, "mal_poc.h call entry count size");
static_assert(MAL_POC_VM_ADDRESS_LOW == MAL_VM_ADDRESS_LOW, "mal_poc.h VM address");
static_assert((u64) MAL_VM_ADDRESS_LOW << 34 == MAL_VALUE_INT32, "int32 class from the VM address");
static_assert(MAL_POC_VM_WORDS_OFFSET == offsetof(MalVm, compiled_words), "mal_poc.h compiled words offset");
static_assert(
    MAL_REALMS || MAL_POC_VM_PRIMORDIAL_EPOCH_OFFSET == offsetof(MalVm, semantic_epochs.primordial_bindings),
    "mal_poc.h primordial epoch"
);
static_assert(sizeof(((MalVm *) nullptr)->semantic_epochs.primordial_bindings) == 8, "mal_poc.h primordial epoch size");
static_assert(MAL_POC_SEMANTIC_EPOCH_INITIAL == MAL_SEMANTIC_EPOCH_INITIAL, "mal_poc.h initial epoch");
static_assert(_Generic((MalPocEntry) nullptr, MalCompiledFunction: true, default: false), "mal_poc.h entry signature");
static_assert(offsetof(MalPocCopiedPosition, caller) == 8, "mal_poc.h copied position caller");
static_assert(offsetof(MalPocCopiedPosition, constructs) == 12, "mal_poc.h copied position constructs");
#if !MAL_NATIVE_FRAME_WALK
#error "a trace finds compiled code by the addresses that calls return to, which this target's stack walk does not follow"
#endif
static_assert(sizeof(MalPocFrameDescriptor) == sizeof(MalCompiledFrameDesc), "mal_poc.h frame descriptor size");
static_assert(
    offsetof(MalPocFrameDescriptor, record_offset) == offsetof(MalCompiledFrameDesc, record_offset),
    "mal_poc.h descriptor record offset");
static_assert(sizeof(MalPocFrame) == sizeof(MalExecutorFrameRecord), "mal_poc.h frame record size");
static_assert(offsetof(MalPocFrame, descriptor) == offsetof(MalExecutorFrameRecord, desc), "mal_poc.h record descriptor");
static_assert(offsetof(MalPocFrame, frame) == offsetof(MalExecutorFrameRecord, frame), "mal_poc.h record frame");
static_assert(offsetof(MalPocFrame, function) == offsetof(MalExecutorFrameRecord, row.function_index), "mal_poc.h record function");
static_assert(
    offsetof(MalPocFrame, position) == offsetof(MalExecutorFrameRecord, row.position_entry), "mal_poc.h record position");
static_assert(offsetof(MalPocFrame, code) == offsetof(MalExecutorFrameRecord, row.code_index), "mal_poc.h record code");
static_assert(sizeof(((MalPocSite *) nullptr)->cache) == sizeof(MalInlineCache), "mal_poc.h site cache size");
static_assert(_Alignof(MalInlineCache) <= _Alignof(uint64_t), "mal_poc.h site cache alignment");
static_assert(MAL_POC_SITE_CONSTANT_OFFSET == offsetof(MalPocSite, constant), "mal_poc.h site constant");
static_assert(MAL_POC_SITE_KEY_OFFSET == offsetof(MalPocSite, key), "mal_poc.h site key");
static_assert(sizeof(MalPocLiteralState) == 5 * sizeof(MalValue), "mal_poc.h literal state size");
static_assert(sizeof(MalPocAssignState) == sizeof(MalAssignedNames), "mal_poc.h assign state size");
static_assert(sizeof(MalPocArrayState) == 6 * sizeof(MalValue), "mal_poc.h array state size");
static_assert(sizeof(MalLiteralRoom) <= sizeof(((MalPocLiteralState *) nullptr)->room), "mal_poc.h literal room");
static_assert(MAL_POC_EMPTY == MAL_VALUE_EMPTY, "mal_poc.h empty encoding");

static_assert(MAL_POC_CONSTRUCTOR_FRAME == MAL_NATIVE_CONSTRUCTOR_FRAME, "constructor frame tag");
#include "compiler_abi.h"
#include "pack_kept.h"
#if defined(__aarch64__) || (defined(__x86_64__) && !defined(__APPLE__))
extern __typeof__(*(MalCompiledFunction) nullptr) mal_poc_shared_unresolved_call, mal_poc_shared_native_direct_call,
    mal_poc_shared_native_call, mal_poc_shared_forwarded_call, mal_poc_shared_bound_call;
#endif

#define MAL_RUNTIME_DECLARE_ENTRY(symbol, operation) typeof(mal_poc_runtime) symbol;
MAL_POC_RUNTIME_ENTRIES(MAL_RUNTIME_DECLARE_ENTRY)
#undef MAL_RUNTIME_DECLARE_ENTRY

#if MAL_OPERATION_ASSERTIONS
MAL_POC_ASSERT_HELPER_ROWS

static const MalOperationClaim builtin_claims[MAL_POC_BUILTIN_COUNT] = {
    MAL_POC_ASSERT_BUILTIN_ROWS
};

static const MalOperationClaim runtime_claims[][MAL_POC_RUNTIME_FUNCTION_COUNT] = {
    [MAL_POC_ASSERT_RUNTIME] = {MAL_POC_ASSERT_RUNTIME_ROWS},
    [MAL_POC_ASSERT_SPREAD] = {MAL_POC_ASSERT_SPREAD_ROWS},
    [MAL_POC_ASSERT_SPREAD_REST] = {MAL_POC_ASSERT_SPREAD_REST_ROWS},
    [MAL_POC_ASSERT_PORTABLE_SPECIAL] = {MAL_POC_ASSERT_PORTABLE_ROWS},
};

const MalOperationClaim *mal_poc_operation_claim(MalPocAssertionPath path, int32_t operation) {
    if (operation < 0 || operation >= MAL_POC_RUNTIME_FUNCTION_COUNT) abort();
    const MalOperationClaim *claim = &runtime_claims[path][operation];
    if (claim->name == nullptr) abort();
    return claim;
}
#endif


/*
 * The source root of a program linked without one: empty, so files stay relative.
 * Weak and hidden, so the root a link defines replaces it without an export.
 */
__attribute__((weak, visibility("hidden"))) const char mal_poc_source_root[] = "";

/*
 * The definition rows of every linked family. The linker synthesizes the
 * section bounds. Each object's row is aligned and sized to the row alignment, so
 * the linker leaves no gaps.
 */
#if defined(__APPLE__)
/* ld64 defines these, also as an empty range when no object contributes a row. */
extern byte mal_poc_definitions_start[] __asm("section$start$__DATA$__mal_poc_defs");
extern byte mal_poc_definitions_end[] __asm("section$end$__DATA$__mal_poc_defs");
#else
/*
 * GNU ld and lld define these only when some object has the section; weak, a
 * program without closures sees two null bounds, an empty range.
 */
extern byte mal_poc_definitions_start[] __asm("__start_mal_poc_defs") __attribute__((weak));
extern byte mal_poc_definitions_end[] __asm("__stop_mal_poc_defs") __attribute__((weak));
#endif

static usize mal_poc_padded(usize bytes) {
    return (bytes + _Alignof(MalPocDefinition) - 1) / _Alignof(MalPocDefinition) * _Alignof(MalPocDefinition);
}

static bool mal_poc_row_well_formed(const MalPocDefinition *row, bool launched) {
    return (row->name_length >= 0 || (row->name_length == MAL_POC_ENTRY_NAME_LENGTH && row->numbers != nullptr)) &&
        (!(row->flags & (MAL_POC_DEFINITION_CONSTRUCTOR | MAL_POC_DEFINITION_COMMONJS)) ||
            row->flags >> MAL_POC_DEFINITION_COUNT_SHIFT <= MAL_SHAPE_MAX_INLINE_SLOTS) &&
        (!(row->flags & (MAL_POC_DEFINITION_ASYNC | MAL_POC_DEFINITION_GENERATOR)) ||
            !(row->flags & MAL_POC_DEFINITION_CONSTRUCTOR)) &&
        (!(row->flags & MAL_POC_DEFINITION_SLOPPY) ||
            (row->flags & (MAL_POC_DEFINITION_CONSTRUCTOR | MAL_POC_DEFINITION_CLASS)) ==
                MAL_POC_DEFINITION_CONSTRUCTOR) &&
        (launched ? row->file >= 0 : row->file != 0) && row->attachment_bytes >= 0 &&
        (!(row->flags & MAL_POC_DEFINITION_POOL_ENTRY) || (row->flags & MAL_POC_DEFINITION_WORKER_ENTRY)) &&
        row->position_count >= 0 && row->positions > 0 && row->line >= 1 &&
        row->column >= 0 && row->site_count >= 0 && row->key_count >= 0 &&
        row->copied_count >= 0 && row->copied_count <= row->position_count;
}

/* The binding cells a row owns, unless its high bits count something else. */
static i32 mal_poc_module_cells(const MalPocDefinition *row) {
    return row->flags & (MAL_POC_DEFINITION_MODULE_GRAPH | MAL_POC_DEFINITION_CONSTRUCTOR |
            MAL_POC_DEFINITION_COMMONJS | MAL_POC_DEFINITION_GENERATOR)
        ? 0 : row->flags >> MAL_POC_DEFINITION_COUNT_SHIFT;
}

/* What a range of definitions takes in each isolate: their cells and then their blocks. */
typedef struct MalPocDefinitionLayout {
    usize block_bytes;
    i32 cell_count;
} MalPocDefinitionLayout;

static usize mal_poc_layout_bytes(const MalPocDefinitionLayout *layout) {
    return (usize) layout->cell_count * sizeof(MalValue) + layout->block_bytes;
}

/* The bytes of a definition's state block in each isolate. */
static usize mal_poc_block_bytes(const MalPocDefinition *row) {
    return (usize) row->site_count * sizeof(MalPocSite) + (usize) row->key_count * sizeof(MalValue);
}

static void mal_poc_layout_add(MalPocDefinitionLayout *layout, const MalPocDefinition *row) {
    usize bytes = mal_poc_block_bytes(row);
    i32 cells = mal_poc_module_cells(row);
    if (bytes > SIZE_MAX - layout->block_bytes || cells > INT32_MAX - layout->cell_count) abort();
    layout->block_bytes += bytes;
    layout->cell_count += cells;
}

/*
 * Places what the rows from `first` to `end` own in front of every VM, where `after` bytes
 * follow it. The rows then say how far from the VM, which is how generated code finds it.
 */
static void mal_poc_place_state(MalPocDefinition **rows, i32 first, i32 end,
    const MalPocDefinitionLayout *layout, usize after) {
    const usize bytes = mal_poc_layout_bytes(layout);
    if (bytes > INT32_MAX || after > INT32_MAX - bytes) {
        fputs("mal_poc: the program's functions keep more state than an isolate has room for\n", stderr);
        abort();
    }
    i32 cells = -(i32) (bytes + after);
    i32 block = -(i32) (layout->block_bytes + after);
    for (i32 function = first; function < end; function++) {
        MalPocDefinition *row = rows[function];
        row->state = block;
        block += (i32) mal_poc_block_bytes(row);
        const i32 count = mal_poc_module_cells(row);
        if (count == 0) continue;
        row->cells = cells;
        cells += count * (i32) sizeof(MalValue);
    }
}

static usize mal_poc_name_bytes(const MalPocDefinition *row) {
    if (row->name_length == MAL_POC_ENTRY_NAME_LENGTH) return 0;
    return (usize) row->name_length * (row->flags & MAL_POC_DEFINITION_WIDE_NAME ? sizeof(c16) : sizeof(u8));
}

/* A portable row owns the path bytes after its padded name. */
const char *mal_poc_launch_file(const MalPocDefinition *row) {
    return (const char *) (row + 1) + mal_poc_padded(mal_poc_name_bytes(row));
}

static inline const char *mal_poc_linked_file(const MalPocDefinition *row) {
    return (const char *) ((uptr) &row->file + (uptr) row->file);
}

static const char *mal_poc_row_attachment(const MalPocDefinition *row, bool launched) {
    return mal_poc_launch_file(row) + (launched ? mal_poc_padded((usize) row->file) : 0);
}

static const MalPocCopiedPosition *mal_poc_copied_positions(const MalPocDefinition *row, bool launched) {
    return (const MalPocCopiedPosition *)
        (mal_poc_row_attachment(row, launched) + mal_poc_padded((usize) row->attachment_bytes));
}

static usize mal_poc_definition_size(const MalPocDefinition *row) {
    return sizeof *row + mal_poc_padded(mal_poc_name_bytes(row))
        + mal_poc_padded((usize) row->attachment_bytes)
        + (usize) row->copied_count * sizeof(MalPocCopiedPosition);
}

static bool mal_poc_row_attachment_valid(const MalPocDefinition *row, bool launched) {
    return row->attachment_bytes == 0 || mal_poc_definition_attachment_valid(
        row, (const uint8_t *) mal_poc_row_attachment(row, launched), nullptr);
}

/* The row after `row`, or nullptr when the row overruns its section. */
static MalPocDefinition *mal_poc_next_definition(MalPocDefinition *row, const byte *end) {
    usize left = (usize) (end - (byte *) row);
    if (left < sizeof *row || !mal_poc_row_well_formed(row, false)) return nullptr;
    usize size = mal_poc_definition_size(row);
    if (size > left || !mal_poc_row_attachment_valid(row, false)) return nullptr;
    return (MalPocDefinition *) ((byte *) row + size);
}

/* An image string over a row's name, which stays in place for the process. */
static void mal_poc_name_string(MalString *string, const MalPocDefinition *row) {
    const void *units = row + 1;
    if (row->flags & MAL_POC_DEFINITION_WIDE_NAME) mal_string_init_external(string, units, (usize) row->name_length);
    else mal_string_init_external_latin1(string, units, (usize) row->name_length);
    // The row's bytes outlive any isolate or temporary header that refers to them.
    mal_heap_header_init(&string->header, MAL_HEAP_STRING, MAL_HEAP_STORAGE_IMMORTAL, 0, false);
}

/*
 * The pack's own launch, for every application that loads no code at run time. It
 * is weak, so an application that defines `mal_poc_launch` replaces it, and hidden,
 * so the executable exports nothing for the loader to coalesce.
 */
__attribute__((weak, visibility("hidden"))) void mal_poc_launch(MalPocLaunch *launch) {
    (void) launch;
}

/*
 * The pack's own turn after the main module, for programs without timers or
 * `process`: nothing more runs. Weak and hidden, so the host installer's member
 * replaces it without an export.
 */
__attribute__((weak, visibility("hidden"))) int mal_poc_after_run(MalVm *vm, int status) {
    return mal_poc_module_graph_status(vm, status);
}

__attribute__((weak, visibility("hidden"))) void mal_poc_release(MalVm *vm) {
    (void) vm;
}

#if MAL_REALMS
/* Weak and hidden like the launch above, for the links without a component. */
__attribute__((weak, visibility("hidden"))) const MalPocComponent mal_poc_component = {0};
#endif

/* Every definition row by its function index, from 1; index 0 is the entry. */
static MalPocDefinition **definition_rows;
/* The rows of the program, which come before those the launch added. */
static i32 linked_row_count;
static i32 program_row_count;
/* With the rows of a component, which are null until an isolate adds it. */
static i32 definition_row_count;

/*
 * Whether a function runs in the portable executor, as those of a launch and those compiled
 * at run time do. Their tables follow the row, where linked code has the row point at them.
 */
static bool mal_poc_launched_row(i32 function) {
    return function > linked_row_count &&
        (function <= program_row_count || function > definition_row_count);
}

const char *mal_poc_worker_aliases(const MalPocDefinition *row) {
    return mal_poc_row_attachment(row, mal_poc_launched_row(row->function));
}

static MalValue mal_poc_image_closure(MalVm *vm, const MalModuleDataImage *image, u32 index, MalEnv *captures) {
    const MalPocImageReference *reference = &((const MalPocImageReference *) image->references)[image->reference_start + index];
    const MalPocDefinition *definition = image->relative_references
        ? (const MalPocDefinition *) ((uptr) reference + (uptr) reference->source)
        : reference->definition;
    return mal_poc_closure_new(vm, definition, captures, nullptr);
}

static MalModuleDataImage mal_poc_prepared_data_image(const MalPocDefinition *row) {
    if (row == nullptr || (row->flags & MAL_POC_DEFINITION_WORKER_ENTRY) || row->attachment_bytes == 0)
        return (MalModuleDataImage) {0};
    bool launched = mal_poc_launched_row(row->function);
    const u8 *bytes = (const u8 *) mal_poc_row_attachment(row, launched);
    usize length = (usize) row->attachment_bytes;
    if (bytes[0] == '2') return (MalModuleDataImage) {.bytes = bytes, .length = length};
    if (bytes[0] == MAL_POC_ATTACHED_GETTER_RECIPE) return (MalModuleDataImage) {0};
    const MalPocImageAttachment *attachment = (const MalPocImageAttachment *) bytes;
    size_t prefix;
    if (!mal_poc_image_reference_bytes(attachment, length, &prefix)) return (MalModuleDataImage) {0};
    return (MalModuleDataImage) {
        .bytes = bytes + prefix, .length = length - prefix,
        .references = attachment->refs, .reference_count = attachment->count,
        .kind = attachment->kind == MAL_POC_ATTACHED_EXPORT_GRAPH ? MAL_MODULE_IMAGE_INITIALIZE_EXPORTS :
            attachment->kind == MAL_POC_ATTACHED_EXPORT_REGIONS ? MAL_MODULE_IMAGE_EXPORT_REGIONS :
            attachment->kind == MAL_POC_ATTACHED_VALUE_GRAPH ? MAL_MODULE_IMAGE_VALUE :
            MAL_MODULE_IMAGE_REPLACE_EXPORTS,
#if defined(__x86_64__) && defined(__ELF__)
        .relative_references = !launched,
#endif
        .closure = mal_poc_image_closure,
    };
}

static MalString *mal_poc_source_path(MalVm *vm, const MalPocDefinition *row) {
    bool launched = mal_poc_launched_row(row->function);
    const char *file = launched ? mal_poc_launch_file(row) : mal_poc_linked_file(row);
    return mal_string_from_utf8(&vm->heap, (const byte *) file, launched ? (usize) row->file : strlen(file));
}
#if MAL_NATIVE_FRAME_WALK
/* The linked code of a program or a component, by address. */
typedef struct MalPocCode {
    /* Around all of it, which keeps the runtime's own frames out of the search. */
    uptr start;
    usize size;
    MalPocDefinition *const *rows;
    i32 count;
} MalPocCode;

static int mal_poc_compare_entries(const void *left, const void *right) {
    uptr first = (uptr) (*(MalPocDefinition *const *) left)->entry;
    uptr second = (uptr) (*(MalPocDefinition *const *) right)->entry;
    return (first > second) - (first < second);
}

static MalPocCode mal_poc_code_of(MalPocDefinition *const *rows, i32 count) {
    if (count == 0) return (MalPocCode) {0};
    bool ordered = true;
    for (i32 index = 1; ordered && index < count; index++) ordered = rows[index - 1]->entry <= rows[index]->entry;
    if (!ordered) {
        // A patch of a development image moves a function that grew.
        MalPocDefinition **sorted = malloc((usize) count * sizeof *sorted);
        if (sorted == nullptr) abort();
        memcpy(sorted, rows, (usize) count * sizeof *sorted);
        qsort(sorted, (usize) count, sizeof *sorted, mal_poc_compare_entries);
        rows = sorted;
    }
    const uptr start = (uptr) rows[0]->entry;
    const MalPocDefinition *last = rows[count - 1];
    return (MalPocCode) {
        .start = start,
        .size = (uptr) last->entry + (uptr) last->positions - start,
        .rows = rows,
        .count = count,
    };
}

/* Null until the first trace, and for the component until an isolate adds it. */
static _Atomic(const MalPocCode *) program_code;
#if MAL_REALMS
static _Atomic(const MalPocCode *) component_code;
#endif

static void mal_poc_load_program_code(void) {
    static MalPocCode code;
    code = mal_poc_code_of(&definition_rows[1], linked_row_count);
    atomic_store_explicit(&program_code, &code, memory_order_release);
}

/* The row of the function that a call before `address` belongs to, or nullptr. */
static const MalPocDefinition *mal_poc_code_before(const MalPocCode *code, uptr address) {
    if (address - code->start - 1 >= code->size) return nullptr;
    i32 low = 0;
    i32 high = code->count - 1;
    while (low < high) {
        i32 middle = low + (high - low + 1) / 2;
        if ((uptr) code->rows[middle]->entry < address) low = middle;
        else high = middle - 1;
    }
    const MalPocDefinition *row = code->rows[low];
    return address - (uptr) row->entry - 1 < (uptr) row->positions ? row : nullptr;
}

/* The bytes that every distance in a list of returns is a multiple of. */
#if defined(__aarch64__)
#define MAL_POC_CODE_UNIT 4
#else
#define MAL_POC_CODE_UNIT 1
#endif

/* Finds `address` among the returns that the table of `row` starts with; see `encodePositions`. */
static MalNativeReturn mal_poc_read_return(const MalPocDefinition *row, uptr address) {
    MalPocPositionReader returns = {
        .at = (const uint8_t *) row->entry + row->positions, .end = (const uint8_t *) UINTPTR_MAX};
    const u32 listed = mal_poc_read_number(&returns);
    returns.end = returns.at + listed;
    const u32 wanted = (u32) (address - (uptr) row->entry) / MAL_POC_CODE_UNIT;
    const u32 header = listed == 0 ? 0 : mal_poc_read_number(&returns);
    const u32 shared = header >> 1;
    MalNativeFrameMap map = {0};
    u32 maps = 0;
    MalPocPositionReader map_rows = returns;
    if ((header & 1) != 0) {
        map.words = mal_poc_read_number(&returns);
        maps = mal_poc_read_number(&returns);
        map_rows = returns;
        for (u32 index = 0; index < maps; index++) {
            const u32 bytes = mal_poc_read_number(&returns);
            returns.at += bytes;
        }
    }
    // Which map it has, from one up, times two, plus whether traces leave the call out.
    u32 mapped = 0;
    u32 after = 0;
    u32 entry = 0;
    u32 moved = 0;
    // As the table has it: none, the shared one, or where one of its own is.
    u32 handler = 0;
    bool drops_exception = false;
    while (after < wanted && returns.at < returns.end) {
        u32 distance = mal_poc_read_number(&returns);
        drops_exception = distance == 0;
        after += drops_exception ? mal_poc_read_number(&returns) : distance;
        moved = mal_poc_read_number(&returns);
        entry += (u32) mal_poc_read_difference(moved >> 3);
        handler = moved & 3;
        if (handler > MAL_POC_RETURN_SHARED) handler = mal_poc_read_number(&returns);
        if (maps != 0) mapped = mal_poc_read_number(&returns);
    }
    if (after != wanted) return (MalNativeReturn) {.frame = {.function_index = -1}};
    if (mapped >> 1 == 0) map.words = 0;
    for (u32 index = 0; index < mapped >> 1; index++) {
        map_rows.at += map.bytes;
        map.bytes = mal_poc_read_number(&map_rows);
        map.live = map_rows.at;
    }
    const MalPocDefinition *shown = row->name_length == MAL_POC_ENTRY_NAME_LENGTH ? row->numbers : row;
    return (MalNativeReturn) {
        .frame = {
            .function_index = (mapped & 1) == 0 ? shown->function : -1,
            .position_entry = (i32) entry,
            .code_index = row->function,
        },
        .constructs = (moved & 3) == MAL_POC_RETURN_NEW,
        .in_loop = (moved & 4) != 0,
        .drops_exception = drops_exception,
        .map = map,
        .handler = handler == 0 ? 0 : (uptr) row->entry + (uptr) MAL_POC_CODE_UNIT *
            (handler == 1 ? shared : after + (u32) mal_poc_read_difference(handler - 2)),
    };
}

/*
 * What traces found before, by address, since a program that throws a lot captures the same
 * calls over and over and a table has to be read from its start.
 */
#define MAL_POC_KNOWN_RETURNS 1024
struct MalPocKnownReturns {
    /* Two each, so that a clash between two calls of one loop doesn't read a table every turn. */
    struct {
        uptr address;
        MalNativeReturn found;
    } rows[MAL_POC_KNOWN_RETURNS][2];
};

static MalPocIsolateState *mal_poc_state_of(MalVm *vm);

static inline const MalPocCode *mal_poc_program_code(void) {
    const MalPocCode *code = atomic_load_explicit(&program_code, memory_order_acquire);
    if (code == nullptr) {
        static pthread_once_t once = PTHREAD_ONCE_INIT;
        if (pthread_once(&once, mal_poc_load_program_code) != 0) abort();
        code = atomic_load_explicit(&program_code, memory_order_acquire);
    }
    return code;
}

static MalNativeTextRange mal_poc_native_stack_text(void) {
#if MAL_REALMS
    // The optional component registers a second range whose position lookup takes precedence.
    if (mal_poc_component.definitions_start != mal_poc_component.definitions_end)
        return (MalNativeTextRange) {0};
#endif
    const MalPocCode *code = mal_poc_program_code();
    return (MalNativeTextRange) {.start = code->start, .size = code->size < UINT32_MAX ? code->size : 0};
}

static const MalNativeReturn *mal_poc_native_return(MalVm *vm, uptr address) {
    const MalPocCode *code = mal_poc_program_code();
#if MAL_REALMS
    const MalPocCode *component = atomic_load_explicit(&component_code, memory_order_acquire);
    if (component != nullptr && address - component->start - 1 < component->size) code = component;
#endif
    if (address - code->start - 1 >= code->size) return nullptr;
    MalPocIsolateState *state = mal_poc_state_of(vm);
    if (state->known_returns == nullptr) {
        state->known_returns = calloc(1, sizeof *state->known_returns);
        if (state->known_returns == nullptr) abort();
    }
    auto known = state->known_returns->rows[address / MAL_POC_CODE_UNIT % MAL_POC_KNOWN_RETURNS];
    if (known[0].address == address) return &known[0].found;
    if (known[1].address == address) return &known[1].found;
    const MalPocDefinition *row = mal_poc_code_before(code, address);
    if (row == nullptr) return nullptr;
    known[1] = known[0];
    known[0].address = address;
    known[0].found = mal_poc_read_return(row, address);
    return &known[0].found;
}
#endif

static i32 *commonjs_ids;
static MalPocDefinitionLayout program_layout;
static i32 *name_rows;
static i32 base_string_count;
static const MalString *base_strings;
static void (*read_base_string)(i32 index, MalString *out);

static void mal_poc_read_image_name(i32 index, MalString *name) {
    if (index >= base_string_count) {
        mal_poc_name_string(name, definition_rows[name_rows[index - base_string_count]]);
    } else if (read_base_string != nullptr) {
        read_base_string(index, name);
    } else {
        *name = base_strings[index];
    }
}

/* Room for the entries of an object that a loop over them doesn't build one by one. */
enum { MAL_POC_ENTRY_CELLS = 64 };

/* The VM globals past the host slots: the pack's own state for one isolate. */
enum {
    MAL_POC_NAMESPACES_GLOBAL = MAL_POC_TOTAL_HOST_SLOTS,
    MAL_POC_DEFERRED_NAMESPACES_GLOBAL,
    MAL_POC_EVALUATIONS_GLOBAL,
    MAL_POC_GLOBAL_COUNT,
};

static void mal_poc_initialize_isolate(MalVm *vm);

/*
 * A program with top-level await, workers, `import defer` or a `require` of an ES
 * module evaluates its modules through the runtime's module records, which keep
 * their state in globals after the pack's own: the launcher's module table, the
 * namespaces of the modules dynamic and deferred imports and `require` load, the
 * records' shared status, error and context cells, the entry's evaluation promise,
 * what `require` returned for each module it loaded, then the record of each module
 * by its index in the table.
 */
enum {
    MAL_POC_GRAPH_MODULES = MAL_POC_GLOBAL_COUNT,
    MAL_POC_GRAPH_LOADED,
    MAL_POC_GRAPH_STATUS,
    MAL_POC_GRAPH_ERROR,
    MAL_POC_GRAPH_CONTEXT,
    MAL_POC_GRAPH_ENTRY,
    MAL_POC_GRAPH_REQUIRED,
    MAL_POC_GRAPH_FILES,
    MAL_POC_GRAPH_ALIASES,
    MAL_POC_GRAPH_IMPORT_CONDITIONS,
    MAL_POC_GRAPH_RECORDS,
};

/*
 * A file of the image: the source root, then the row's file. A module outside the
 * package root starts with `../` segments, each of which drops the root's last
 * directory, as resolving the file against the root URL would; the root's
 * `file:///` stays. A module of the compiler's library has no file on this machine,
 * so its name is its URL.
 */
static char *program_source_root;

char *mal_poc_file_url(const char *root, const char *file, usize file_length) {
    static const char scheme[] = "file:///";
    static const char library[] = "maligator:library/";
    usize root_length = strlen(root);
    if (file_length > sizeof library - 1 && memcmp(file, library, sizeof library - 1) == 0) root_length = 0;
    while (file_length >= 3 && memcmp(file, "../", 3) == 0 && root_length > sizeof scheme - 1) {
        usize end = root_length - 1;
        while (end > sizeof scheme - 1 && root[end - 1] != '/') end--;
        root_length = end;
        file += 3;
        file_length -= 3;
    }
    char *name = malloc(root_length + file_length + 1);
    if (name == nullptr) abort();
    memcpy(name, root, root_length);
    memcpy(name + root_length, file, file_length);
    name[root_length + file_length] = '\0';
    return name;
}

/* The sorted index limits comparisons of long common path prefixes and keeps
 * the file table in first-appearance order. */
static i32 mal_poc_intern_file(const char **files, i32 *sorted, i32 *count, char *url) {
    i32 first = 0;
    i32 past = *count;
    while (first < past) {
        i32 middle = first + (past - first) / 2;
        i32 index = sorted[middle];
        int order = strcmp(files[index], url);
        if (order < 0) first = middle + 1;
        else if (order > 0) past = middle;
        else {
            free(url);
            return index;
        }
    }
    i32 index = (*count)++;
    memmove(sorted + first + 1, sorted + first, (usize) (index - first) * sizeof *sorted);
    sorted[first] = index;
    files[index] = url;
    return index;
}

char *mal_poc_worker_alias_url(const char *alias) {
    return mal_poc_file_url(program_source_root, alias, strlen(alias));
}

static char *mal_poc_entry_path(const char *url) {
    static const char prefix[] = "file://";
    if (strncmp(url, prefix, sizeof prefix - 1) != 0 || url[sizeof prefix - 1] != '/') return nullptr;
    const char *path = url + sizeof prefix - 1;
    char *result = malloc(strlen(path) + 1);
    if (result == nullptr) abort();
    char *out = result;
    while (*path != '\0') {
        if (*path == '%' && path[1] != '\0' && path[2] != '\0') {
            i32 hi = mal_hex_decode_digit((byte) path[1]);
            i32 lo = mal_hex_decode_digit((byte) path[2]);
            if (hi >= 0 && lo >= 0 && (hi != 0 || lo != 0)) {
                *out++ = (char) (hi * 16 + lo);
                path += 3;
                continue;
            }
        }
        *out++ = *path++;
    }
    *out = '\0';
    return result;
}

/*
 * A linked row's table follows its function's code. A launch row has no code of its
 * own to follow, so its table follows the row. The rows come after the function's returns.
 */
MalPocPositionReader mal_poc_row_positions(const MalPocDefinition *row, bool launched) {
    const byte *base = launched ? (const byte *) row : (const byte *) row->entry;
    // The compiler checked what it wrote, and a runner what it loaded.
    MalPocPositionReader rows = {
        .at = (const uint8_t *) (base + row->positions), .end = (const uint8_t *) UINTPTR_MAX};
    const u32 returns = mal_poc_read_number(&rows);
    rows.at += returns;
    return rows;
}

static const MalPocDefinition *mal_poc_copied_function(const MalPocCopiedPosition *copied, bool launched) {
#if defined(__x86_64__) && defined(__ELF__)
    // Linked copies use displacements so only stack traces pay to find their definition.
    if (!launched) return (const MalPocDefinition *) ((uptr) copied + (uptr) copied->function_displacement);
#else
    (void) launched;
#endif
    return copied->function;
}

void mal_poc_read_positions(const MalPocDefinition *row, bool launched, i32 first, MalSourcePos *out) {
    MalPocPositionReader rows = mal_poc_row_positions(row, launched);
    const i32 own = row->position_count - row->copied_count;
    const MalPocCopiedPosition *copied = mal_poc_copied_positions(row, launched);
    for (i32 index = 0; index < row->position_count; index++) {
        const MalPocPosition at = mal_poc_read_position(&rows);
        const MalPocCopiedPosition *from = index >= own ? &copied[index - own] : nullptr;
        const MalPocDefinition *function = from != nullptr ? mal_poc_copied_function(from, launched) : row;
        out[index] = (MalSourcePos) {
            .line = function->line + at.line,
            .column = (at.line == 0 ? function->column : 0) + (at.column & MAL_POC_POSITION_COLUMN_MASK) - 1,
            .initializer = (MalStackInitializer) ((u32) at.column >> MAL_POC_POSITION_INITIALIZER_SHIFT),
            .inlined_function_index = from != nullptr ? function->function : -1,
            .caller_pos_id = from != nullptr && from->caller > 0 ? first + from->caller - 1 : -1,
            .constructs = from != nullptr && from->constructs != 0,
        };
    }
}

#define MAL_POC_RECENT_POSITIONS 64

/* The positions of each function that a trace has shown, by its index. Isolates share them. */
static _Atomic(MalSourcePos *) *read_positions;

/* A function without positions starts where the next one does, so the last that starts at
 * `id` or before it has it. */
static i32 mal_poc_function_at_position(i32 id) {
    // The stacks of a program's errors have most of their frames in common.
    static _Atomic(u64) recent[MAL_POC_RECENT_POSITIONS];
    _Atomic(u64) *row = &recent[(u32) id % MAL_POC_RECENT_POSITIONS];
    const u64 known = atomic_load_explicit(row, memory_order_relaxed);
    if (known >> 32 == (u32) id && (u32) known != 0) return (i32) (u32) known;
    const MalFunction *functions = mal_runtime_image.functions;
    i32 low = 1;
    i32 high = mal_runtime_image.function_count - 1;
    while (low < high) {
        i32 middle = low + (high - low + 1) / 2;
        if (functions[middle].first_position <= id) low = middle;
        else high = middle - 1;
    }
    atomic_store_explicit(row, (u64) (u32) id << 32 | (u32) low, memory_order_relaxed);
    return low;
}

static void mal_poc_read_source_position(const MalRuntimeImage *image, i32 id, MalSourcePos *out) {
    (void) image;
    const MalFunction *functions = mal_runtime_image.functions;
    const i32 low = mal_poc_function_at_position(id);
    MalSourcePos *positions = atomic_load_explicit(&read_positions[low], memory_order_acquire);
    if (positions == nullptr) {
        MalSourcePos *read = malloc((usize) functions[low].position_count * sizeof *read);
        if (read == nullptr) abort();
        mal_poc_read_positions(
            definition_rows[low], mal_poc_launched_row(low), functions[low].first_position, read);
        if (atomic_compare_exchange_strong(&read_positions[low], &positions, read)) positions = read;
        else free(read);
    }
    *out = positions[id - functions[low].first_position];
}

/* The runtime's record of a row's function, without a name, file or positions. */
static MalFunction mal_poc_function_of(const MalPocDefinition *row, bool launched) {
    MalFunction function = {
        .compiled = (MalCompiledFunction) row->entry,
        .name_string_index = -1,
        .kind = row->flags & MAL_POC_DEFINITION_GENERATOR
            ? (row->flags & MAL_POC_DEFINITION_ASYNC
                ? MAL_FUNCTION_KIND_ASYNC_GENERATOR : MAL_FUNCTION_KIND_GENERATOR)
            : (row->flags & MAL_POC_DEFINITION_ASYNC
                ? MAL_FUNCTION_KIND_ASYNC : MAL_FUNCTION_KIND_NORMAL),
        .parameter_count = row->parameter_count,
        .length = row->length,
        .file_index = -1,
        .commonjs_wrapper = (row->flags & MAL_POC_DEFINITION_COMMONJS) != 0,
        .strict = true,
        .binds_sloppy_this = (row->flags & MAL_POC_DEFINITION_SLOPPY) != 0,
        .has_prototype = (row->flags & (MAL_POC_DEFINITION_CONSTRUCTOR | MAL_POC_DEFINITION_GENERATOR)) != 0,
        .is_class_constructor = (row->flags & MAL_POC_DEFINITION_CLASS) != 0,
        .is_derived_constructor = (row->flags & MAL_POC_DEFINITION_DERIVED) != 0,
        .constructor_slot_reserve =
            row->flags & (MAL_POC_DEFINITION_CONSTRUCTOR | MAL_POC_DEFINITION_COMMONJS)
            ? (u8) (row->flags >> MAL_POC_DEFINITION_COUNT_SHIFT) : 0,
        // The portable executor reads a vector.
        .takes_register_arguments = !launched,
        .ignores_further_arguments = (row->flags & MAL_POC_DEFINITION_READS_REGISTERS_ALONE) != 0,
        .consecutive_positions = true,
        .has_iterator_next = row->iterator_next != nullptr,
    };
    if (function.has_iterator_next) {
        function.iterator_next = (MalCompiledFunction) row->iterator_next->entry;
    } else if (row->numbers != nullptr && row->name_length != MAL_POC_ENTRY_NAME_LENGTH) {
        // In the row of a private entry it is the row of the function.
        function.numbers = (MalNumbersFunction) row->numbers->entry;
    }
    return function;
}

/*
 * Extends the image every VM runs, `mal_runtime_image`, in place: the linked image's
 * functions, then one row per definition, the linked ones before those the launch
 * added, and its strings, then one per named definition. Definition i becomes
 * function i + 1, which the pack writes into the row, so creating a closure or naming
 * a frame needs only the row's address and no family needs an index assigned across
 * the program. Each distinct file becomes one of the image's files, and each position
 * table row one source position. In place, so a C entry that starts a VM from the
 * image itself runs the same program as the pack's isolates.
 */
static void mal_poc_extend_image(const MalPocLaunch *launch) {
    MalPocDefinition *start = (MalPocDefinition *) mal_poc_definitions_start;
    MalPocDefinition *end = (MalPocDefinition *) mal_poc_definitions_end;
    i32 linked = 0;
    for (MalPocDefinition *row = start; row != end; row = mal_poc_next_definition(row, mal_poc_definitions_end)) {
        if (row == nullptr) {
            fprintf(stderr, "mal_poc: a definition row is malformed or overruns its section\n");
            abort();
        }
        linked++;
    }
    linked_row_count = linked;
    bool malformed = launch->definition_count < 0 || (launch->definition_count > 0 && launch->definitions == nullptr) ||
        launch->source_root == nullptr;
    for (i32 index = 0; !malformed && index < launch->definition_count; index++) {
        const MalPocDefinition *row = launch->definitions[index];
        malformed = row == nullptr || row->entry == nullptr || !mal_poc_row_well_formed(row, true) ||
            !mal_poc_row_attachment_valid(row, true);
    }
    if (malformed) {
        fprintf(stderr, "mal_poc: the launch added a malformed definition row\n");
        abort();
    }
    i32 count = linked + launch->definition_count;
    if (count == 0) return;
    if (mal_runtime_image.function_count != 1 ||
        mal_runtime_image.file_count != 0 || mal_runtime_image.source_position_count != 0) {
        // Definitions number from 1 and bring their own files and positions; another
        // image layout would shift every index.
        fprintf(stderr, "mal_poc: definitions need the pack's one-row image\n");
        abort();
    }
    i32 capacity = count;
#if MAL_REALMS
    capacity += mal_poc_component.function_capacity;
#endif
    definition_rows = calloc((usize) capacity + 1, sizeof *definition_rows);
    if (definition_rows == nullptr) abort();
    // The scan above validated each row's extent before the table was allocated.
    for (MalPocDefinition *row = start; row != end;
            row = (MalPocDefinition *) ((byte *) row + mal_poc_definition_size(row))) {
        definition_rows[++program_row_count] = row;
    }
    for (i32 index = 0; index < launch->definition_count; index++)
        definition_rows[++program_row_count] = launch->definitions[index];
    definition_row_count = capacity;
    bool precise_roots = true;
    for (i32 index = 1; index <= count; index++)
        precise_roots &= (definition_rows[index]->flags & MAL_POC_DEFINITION_PRECISE_ROOTS) != 0;
    i32 named = 0;
    i32 commonjs_count = 0;
    i64 positions = 0;
    i32 module_records = -1;
    bool module_entry = false;
    for (i32 index = 1; index <= count; index++) {
        // Copied positions name functions of later rows.
        definition_rows[index]->function = index;
        if (definition_rows[index]->flags & MAL_POC_DEFINITION_MODULE_GRAPH)
            module_records = definition_rows[index]->flags >> MAL_POC_DEFINITION_COUNT_SHIFT;
        if (definition_rows[index]->flags & MAL_POC_DEFINITION_MODULE_ENTRY) module_entry = true;
        if (definition_rows[index]->name_length > 0) named++;
        if (definition_rows[index]->flags & MAL_POC_DEFINITION_COMMONJS) commonjs_count++;
        positions += definition_rows[index]->position_count;
    }
    if (positions > INT32_MAX) abort();
    i32 *commonjs_functions = nullptr;
    if (commonjs_count > 0) {
        commonjs_ids = calloc((usize) count + 1, sizeof *commonjs_ids);
        commonjs_functions = calloc((usize) commonjs_count, sizeof *commonjs_functions);
        if (commonjs_ids == nullptr || commonjs_functions == nullptr) abort();
    }

    MalFunction *functions = calloc((usize) capacity + 1, sizeof *functions);
    MalCompiledFunction *call_entries = calloc((usize) capacity + 1, sizeof *call_entries);
    // A file per distinct row file at most, and one per row bounds that.
    const char **files = calloc((usize) count, sizeof *files);
    const char **stack_files = calloc((usize) count, sizeof *stack_files);
    i32 *sorted_files = malloc((usize) count * sizeof *sorted_files);
    read_positions = calloc((usize) count + 1, sizeof *read_positions);
    if (functions == nullptr || call_entries == nullptr || files == nullptr || stack_files == nullptr ||
            sorted_files == nullptr || read_positions == nullptr) abort();
    functions[0] = mal_runtime_image.functions[0];
    call_entries[0] = mal_function_call_entry(&functions[0]);
    base_string_count = mal_runtime_image.string_constant_count;
    if (mal_runtime_image.reads_string_constants) read_base_string = mal_runtime_image.read_string_constant;
    else base_strings = mal_runtime_image.string_constants;
    if (named > INT32_MAX - base_string_count) abort();
    if (named > 0) {
        name_rows = malloc((usize) named * sizeof *name_rows);
        if (name_rows == nullptr) abort();
    }
    i32 string = base_string_count;
    i32 file_count = 0;
    i32 position = 0;
    const char *entry_path = mal_runtime_image.entry_path;
    i32 commonjs = 0;
    i32 file_index = 0;
    const char *previous_file = nullptr;
    usize previous_length = 0;
    program_source_root = strdup(launch->source_root);
    if (program_source_root == nullptr) abort();
    for (i32 index = 1; index <= count; index++) {
        MalPocDefinition *row = definition_rows[index];
        if (row->flags & MAL_POC_DEFINITION_COMMONJS) {
            commonjs_ids[index] = commonjs;
            commonjs_functions[commonjs++] = index;
        }
        i32 name = -1;
        if (row->name_length > 0) {
            name = string++;
            name_rows[name - base_string_count] = index;
        }
        bool launched = index > linked;
        const char *path = launched ? mal_poc_launch_file(row) : mal_poc_linked_file(row);
        // Adjacent native definitions from one file reach the same merged string.
        if (launched ? (previous_file == nullptr || (usize) row->file != previous_length ||
                memcmp(previous_file, path, previous_length) != 0) : path != previous_file) {
            previous_file = path;
            previous_length = launched ? (usize) row->file : strlen(path);
            char *file = mal_poc_file_url(launch->source_root, path, previous_length);
            file_index = mal_poc_intern_file(files, sorted_files, &file_count, file);
        }
        if (row == launch->entry_definition || row->entry == (void *) mal_app_main)
            entry_path = mal_poc_entry_path(files[file_index]);
        if (row->flags & MAL_POC_DEFINITION_COMMONJS)
            stack_files[file_index] = mal_poc_entry_path(files[file_index]);
        functions[index] = mal_poc_function_of(row, launched);
        call_entries[index] = mal_function_call_entry(&functions[index]);
        mal_poc_layout_add(&program_layout, row);
        functions[index].name_string_index = name;
        functions[index].file_index = file_index;
        functions[index].first_position = position;
        functions[index].position_count = row->position_count;
        position += row->position_count;
    }
    free(sorted_files);
    if (mal_runtime_image.global_count != 0) abort();
    mal_runtime_image.global_count =
        module_records >= 0 ? MAL_POC_GRAPH_RECORDS + module_records : MAL_POC_GLOBAL_COUNT;
    mal_runtime_image.entry_path = entry_path;
    mal_runtime_image.module_entry = module_entry;
    mal_runtime_image.cjs_module_count = commonjs_count;
    mal_runtime_image.cjs_module_function_indices = commonjs_functions;
    mal_runtime_image.conservative_stack_roots = !precise_roots;
    mal_runtime_image.compiled_entry_polls = true;
    mal_runtime_image.functions = functions;
    mal_runtime_image.call_entries = call_entries;
#if !MAL_REALMS && (defined(__aarch64__) || (defined(__x86_64__) && !defined(__APPLE__)))
    mal_shared_call_entries = (MalSharedCallEntries) {
        .unresolved = -(uptr) mal_poc_shared_unresolved_call,
        .native_direct = -(uptr) mal_poc_shared_native_direct_call,
        .native = -(uptr) mal_poc_shared_native_call,
        .forwarded = -(uptr) mal_poc_shared_forwarded_call,
        .bound = -(uptr) mal_poc_shared_bound_call,
    };
#endif
    mal_runtime_image.function_count = count + 1;
    mal_runtime_image.function_capacity = capacity + 1;
    mal_poc_place_state(definition_rows, 1, count + 1, &program_layout, 0);
    mal_runtime_image.isolate_bytes = (u32) mal_poc_layout_bytes(&program_layout);
#if MAL_REALMS
    mal_runtime_image.isolate_bytes += (u32) mal_poc_component.state_capacity;
#endif
    if (named > 0) {
        mal_runtime_image.reads_string_constants = true;
        mal_runtime_image.read_string_constant = mal_poc_read_image_name;
        mal_runtime_image.string_constant_count = string;
    }
    mal_runtime_image.files = files;
    mal_runtime_image.stack_files = stack_files;
    mal_runtime_image.stack_file_count = file_count;
    mal_runtime_image.file_count = file_count;
    mal_runtime_image.reads_source_positions = true;
    mal_runtime_image.read_source_position = mal_poc_read_source_position;
    mal_runtime_image.source_position_count = position;
    mal_runtime_image.initialize_isolate = mal_poc_initialize_isolate;
}

static pthread_once_t image_prepared = PTHREAD_ONCE_INIT;
/* The launch of mal_poc_prepare, which the process's one preparation consumes. */
static const MalPocLaunch *pending_launch;

static void mal_poc_prepare_pending(void) {
    MalPocLaunch empty = {.source_root = mal_poc_source_root};
    const MalPocLaunch *launch = pending_launch != nullptr ? pending_launch : &empty;
    pending_launch = nullptr;
    mal_poc_extend_image(launch);
}

void mal_poc_prepare(const MalPocLaunch *launch) {
    pending_launch = launch;
    if (pthread_once(&image_prepared, mal_poc_prepare_pending) != 0) abort();
    if (pending_launch != nullptr) {
        fputs("mal_poc: the program image is prepared once per process, before the first VM starts\n", stderr);
        abort();
    }
}

void mal_poc_prepare_image(void) {
    if (pthread_once(&image_prepared, mal_poc_prepare_pending) != 0) abort();
}

MAL_COMPILED_CALL MalValue mal_poc_entry(
    MalValue this_value, i32 arg_count, const MalValue *args, MalValue new_target,
    MalEnv *env, MalValue callee, void *entry_state, MAL_COMPILED_VM MalVm *vm) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) env;
    (void) callee;
    (void) entry_state;
    MalValue result = mal_app_main(vm);
    // A termination unwound every JavaScript frame with a completion no handler takes.
    // Here it has, and the process exits with the requested status instead of
    // reporting an uncaught exception.
    if (mal_gc_terminating()) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
        return MAL_VALUE_UNDEFINED;
    }
    return result;
}

/*
 * Where termination requests go: the VM's isolate, captured on its own thread
 * before it runs, so a request from another thread reaches it.
 */
static MalGcTerminationTarget *termination_target;
static MalGcPollTarget *termination_poll;
static atomic_bool termination_requested;
static atomic_int termination_status;

void mal_poc_terminate(int32_t status) {
    if (termination_target == nullptr) abort();
    bool expected = false;
    if (atomic_compare_exchange_strong(&termination_requested, &expected, true))
        atomic_store(&termination_status, status);
    mal_gc_request_termination(termination_target, termination_poll);
}

/* The MAL_POC_WATCHDOG_MS deadline: a thread that terminates the program unless the run ends first. */
typedef struct MalPocWatchdog {
    pthread_t thread;
    pthread_mutex_t lock;
    pthread_cond_t finished_changed;
    struct timespec deadline;
    bool finished;
} MalPocWatchdog;

static void *mal_poc_watchdog_run(void *data) {
    MalPocWatchdog *watchdog = data;
    pthread_mutex_lock(&watchdog->lock);
    int waited = 0;
    while (!watchdog->finished && waited != ETIMEDOUT)
        waited = pthread_cond_timedwait(&watchdog->finished_changed, &watchdog->lock, &watchdog->deadline);
    // Under the lock, so the run cannot finish and free the VM before the request lands.
    if (!watchdog->finished) mal_poc_terminate(1);
    pthread_mutex_unlock(&watchdog->lock);
    return nullptr;
}

/* Starts the watchdog when MAL_POC_WATCHDOG_MS asks for one; false otherwise. */
static bool mal_poc_watchdog_start(MalPocWatchdog *watchdog) {
    const char *setting = getenv("MAL_POC_WATCHDOG_MS");
    if (setting == nullptr) return false;
    char *end = nullptr;
    errno = 0;
    long long milliseconds = strtoll(setting, &end, 10);
    if (errno != 0 || end == setting || *end != '\0' || milliseconds <= 0 || milliseconds > INT32_MAX) {
        fprintf(stderr, "mal_poc: MAL_POC_WATCHDOG_MS must be a positive number of milliseconds\n");
        exit(2);
    }
    pthread_condattr_t attributes;
    pthread_condattr_init(&attributes);
#if !defined(__APPLE__)
    // Darwin's timed wait reads the realtime clock; elsewhere a monotonic deadline is
    // immune to clock changes.
    pthread_condattr_setclock(&attributes, CLOCK_MONOTONIC);
    clock_gettime(CLOCK_MONOTONIC, &watchdog->deadline);
#else
    clock_gettime(CLOCK_REALTIME, &watchdog->deadline);
#endif
    watchdog->deadline.tv_sec += (time_t) (milliseconds / 1000);
    watchdog->deadline.tv_nsec += (long) (milliseconds % 1000) * 1000000L;
    if (watchdog->deadline.tv_nsec >= 1000000000L) {
        watchdog->deadline.tv_sec++;
        watchdog->deadline.tv_nsec -= 1000000000L;
    }
    watchdog->finished = false;
    if (pthread_mutex_init(&watchdog->lock, nullptr) != 0 ||
        pthread_cond_init(&watchdog->finished_changed, &attributes) != 0 ||
        pthread_create(&watchdog->thread, nullptr, mal_poc_watchdog_run, watchdog) != 0) abort();
    pthread_condattr_destroy(&attributes);
    return true;
}

static void mal_poc_watchdog_stop(MalPocWatchdog *watchdog) {
    pthread_mutex_lock(&watchdog->lock);
    watchdog->finished = true;
    pthread_cond_signal(&watchdog->finished_changed);
    pthread_mutex_unlock(&watchdog->lock);
    pthread_join(watchdog->thread, nullptr);
    pthread_cond_destroy(&watchdog->finished_changed);
    pthread_mutex_destroy(&watchdog->lock);
}

/*
 * Generated code tests these bitfields inline, and C can't assert a bitfield's
 * position statically. A wrong position would read the wrong flag silently, so a
 * mismatch stops the program before any application code runs.
 */
static void mal_poc_check_bitfields(void) {
    MalObject object;
    memset(&object, 0, sizeof object);
    object.is_prototype = true;
    object.watched_method_proto = true;
    object.primordial_locked = true;
    object.extensible = true;
    object.storage_kind = 3;
    uint16_t object_flags;
    memcpy(&object_flags, (const byte *) &object + MAL_POC_OBJECT_FLAGS_OFFSET, sizeof object_flags);
    MalArrayObject array;
    memset(&array, 0, sizeof array);
    array.dense_elements_writable = 1;
    array.length_writable = 1;
    array.dense_deopted = 1;
    array.dense_elements_configurable = 1;
    array.dense_has_head = 1;
    array.inline_capacity = 5;
    array.minor_scan_start = 5;
    array.dense_pointer_free = 1;
    uint32_t array_flags;
    memcpy(&array_flags, (const byte *) &array + MAL_POC_ARRAY_FLAGS_OFFSET, sizeof array_flags);
    MalString string;
    memset(&string, 0, sizeof string);
    string.storage = (MalStringStorage) 7;
    string.latin1 = 1;
    string.property_atom = 1;
    string.array_index_impossible = 1;
    uint64_t string_flags;
    memcpy(&string_flags, (const byte *) &string + MAL_POC_STRING_FLAGS_OFFSET, sizeof string_flags);
    MalTable table;
    memset(&table, 0, sizeof table);
    table.string_keys = true;
    table.public_symbol_keys = true;
    table.index_rows_at_ordinal = true;
    uint8_t table_keys;
    memcpy(&table_keys, (const byte *) &table + MAL_POC_TABLE_KEYS_OFFSET, sizeof table_keys);
    MalSymbol symbol;
    memset(&symbol, 0, sizeof symbol);
    symbol.private_entry_hint = 5;
    for (usize size = 1; size <= MAL_POC_SMALL_CELL_LIMIT; size++) {
        if (mal_heap_size_class(size) == (size - 1) >> MAL_POC_CELL_UNIT_SHIFT) continue;
        fputs("mal_poc.h: size classes changed; rebuild the pack against them\n", stderr);
        abort();
    }
    uint32_t symbol_flags;
    memcpy(&symbol_flags, (const byte *) &symbol + MAL_POC_SYMBOL_FLAGS_OFFSET, sizeof symbol_flags);
    if (symbol_flags != 5u << MAL_POC_SYMBOL_HINT_SHIFT || table_keys != (MAL_POC_TABLE_NAMES | MAL_POC_TABLE_SYMBOLS | MAL_POC_TABLE_ORDINAL_INDICES) ||
        object_flags != (MAL_POC_OBJECT_PROTOTYPE_FLAG | MAL_POC_OBJECT_BUILTIN_FLAGS | MAL_POC_OBJECT_STORAGE_MASK |
            MAL_POC_OBJECT_EXTENSIBLE_FLAG) ||
        array_flags != (MAL_POC_ARRAY_WRITABLE_FLAG | MAL_POC_ARRAY_LENGTH_WRITABLE_FLAG |
            MAL_POC_ARRAY_DEOPTED_FLAG | MAL_POC_ARRAY_CONFIGURABLE_FLAG | MAL_POC_ARRAY_SHIFTED_FLAG |
            5u << MAL_POC_ARRAY_INLINE_CAPACITY_SHIFT |
            5u << MAL_POC_ARRAY_SCAN_START_SHIFT | 1u << MAL_POC_ARRAY_POINTER_FREE_BIT) ||
        string_flags != (UINT64_C(7) | (UINT64_C(1) << MAL_POC_STRING_LATIN1_BIT) |
            (UINT64_C(1) << MAL_POC_STRING_ATOM_BIT) | (UINT64_C(1) << MAL_POC_STRING_NO_INDEX_BIT))) {
        fputs("mal_poc.h: object, array, table, string or symbol bits moved; rebuild the pack against them\n", stderr);
        abort();
    }
}

/*
 * The runtime's root and frame stacks. Helpers push and pop them around every call
 * they make, also when an exception unwinds through them, so a run that returns
 * leaves them as it found them.
 */
typedef struct MalPocStackDepths {
    MalRootSpan *root_span_head;
    MalRootFrame *root_frame_head;
    i32 value_stack_size;
    i32 gc_native_frames;
} MalPocStackDepths;

static MalPocStackDepths mal_poc_stack_depths(const MalVm *vm) {
    return (MalPocStackDepths) {
        .root_span_head = mal_root_span_head,
        .root_frame_head = vm->root_frame_head,
        .value_stack_size = vm->value_stack_size,
        .gc_native_frames = vm->gc_native_frames,
    };
}

static bool mal_poc_stack_depths_equal(const MalPocStackDepths *before, const MalPocStackDepths *after) {
    return before->root_span_head == after->root_span_head && before->root_frame_head == after->root_frame_head &&
        before->value_stack_size == after->value_stack_size &&
        before->gc_native_frames == after->gc_native_frames;
}

/*
 * The state of the program's compiled code in one isolate, which every VM that adopts
 * the image gets from mal_poc_initialize_isolate. The VM's compiled_state points at
 * `blocks`, which generated code indexes by function index, so the record is found
 * from the VM alone and `blocks` comes last.
 */
/* What the pack's isolate API keeps besides the VM, which carries the state. */
struct MalPocIsolate {
    /* First, since what `mal_vm_allocate` returns starts with it. */
    MalVm vm;
    /* What `process.argv` reports. */
    MalHostLaunchContext host;
    /* Function 0, the image entry, which runs the main module. */
    MalCallable *callable;
    bool ran;
};

static MalPocIsolateState *mal_poc_state_of(MalVm *vm) {
    if (vm->compiled_state == nullptr) {
        fputs("mal_poc: a helper ran on a VM that did not adopt the program image\n", stderr);
        abort();
    }
    return (MalPocIsolateState *) ((byte *) vm->compiled_state - offsetof(MalPocIsolateState, blocks));
}

static const MalPocDefinition *mal_poc_definition_at(MalVm *vm, i32 index) {
    if (mal_vm_is_dynamic_function(index)) {
        MalDynamicCode *code = mal_vm_dynamic_code(vm, index);
        return code != nullptr ? code->definitions[index - code->first] : nullptr;
    }
    return (u32) index - 1 < (u32) definition_row_count ? definition_rows[index] : nullptr;
}

#if MAL_REALMS
MalValue mal_poc_eval_importer(MalVm *vm) {
    if (vm->current_realm->isolated) return MAL_VALUE_UNDEFINED;
    i32 function = mal_vm_innermost_function(vm);
    if (mal_vm_is_dynamic_function(function)) return mal_poc_portable_importer(vm, function);
    const MalPocDefinition *row = mal_poc_definition_at(vm, function);
    if (row == nullptr) return MAL_VALUE_UNDEFINED;
    MalString *file = mal_poc_source_path(vm, row);
    if (file != nullptr) return mal_value_from_string(file);
    mal_vm_throw_allocation_error(vm);
    return MAL_VALUE_UNDEFINED;
}
#endif

/* Whether a function came after the program started: compiled at run time, or a component's. */
static bool mal_poc_added_function(i32 function) {
    return mal_vm_is_dynamic_function(function) || function > program_row_count;
}

static MalPocIsolateState *mal_poc_function_state(MalVm *vm, i32 *index, MalHeapHeader **owner) {
    if (mal_vm_is_dynamic_function(*index)) {
        MalDynamicCode *code = mal_vm_dynamic_code(vm, *index);
        *index -= code->first;
        *owner = &code->header;
        return code->state;
    }
    *owner = nullptr;
    return mal_poc_state_of(vm);
}

/*
 * The state's values are roots of the VM that has it. A root source rather than a
 * root span, since spans unwind in order on their thread and the state lives from
 * mal_vm_init to mal_vm_free, whatever the embedder roots in between.
 */
static void mal_poc_mark_isolate_state(MalVm *vm, void *data) {
    (void) data;
    if (vm->compiled_state == nullptr) return;
    MalPocIsolateState *state = mal_poc_state_of(vm);
    mal_gc_mark_values(state->function_values, vm->runtime_image->function_count);
    if (state->bigint_literals != nullptr) mal_gc_mark_values(state->bigint_literals, 2 * MAL_POC_BIGINT_LITERALS);
    if (state->tables != nullptr) mal_gc_mark_values(state->tables, 2 * (i32) state->table_capacity);
    mal_gc_mark_values(state->own.cells, state->own.cell_count);
#if MAL_REALMS
    mal_gc_mark_values(state->component.cells, state->component.cell_count);
    if (state->evaluations != nullptr) mal_gc_mark_values(state->evaluations, 2 * vm->runtime_image->function_count);
    mal_gc_mark_values(&state->prepared_instances, 1);
#endif
}

/*
 * A teardown step of the VM: an inline cache that resolved through a prototype is
 * registered in the thread's prototype dependency table, which outlives the VM, so
 * every site's cache leaves it before the blocks are freed. The VM runs its cleanups
 * after the last code that could fill a cache.
 */
static void mal_poc_isolate_cleanup(MalVm *vm) {
    MalPocIsolateState *state = mal_poc_state_of(vm);
    for (i32 function = 1; function < vm->runtime_image->function_count; function++) {
        MalPocSite *sites = state->blocks[function];
        for (i32 site = 0; site < definition_rows[function]->site_count; site++)
            mal_object_unregister_prototype_cache(sites[site].cache);
    }
    for (i32 index = 0; index < vm->runtime_image->cjs_module_count; index++) {
        MalValue *guard = vm->cjs_registry[index].constant_guard;
        if (guard != nullptr) mal_object_unwatch_own_data(guard);
    }
    for (u32 row = 0; row < MAL_CONSTRUCTION_ROWS; row++)
        mal_object_unregister_prototype_cache(&((MalPocConstruction *) vm->constructions)[row].layout.served);
    vm->compiled_state = nullptr;
    free(state->module_cells);
    free(state->function_values);
    free(state->known_returns);
    free(state->copy_rows);
    free(state->bigint_literals);
    free(state->tables);
#if MAL_REALMS
    free(state->evaluations);
#endif
    free(state);
}

/*
 * The state of a program, and of its component, lies in front of `vm`. Rows that only an
 * interpreter runs come without one and get an allocation.
 */
static usize mal_poc_own_state(MalPocIsolateState *state, MalPocDefinitionState *own, MalVm *vm,
    usize after, MalPocDefinition **rows, i32 first, i32 end, MalPocDefinitionLayout layout) {
    const usize bytes = mal_poc_layout_bytes(&layout);
    // Without cells and blocks there is no address to count from.
    if (bytes == 0) return 0;
    own->allocated = vm == nullptr ? calloc(1, bytes) : nullptr;
    if (vm == nullptr && own->allocated == nullptr) abort();
    MalValue *cell = (MalValue *) (vm == nullptr ? own->allocated : (byte *) vm - after - bytes);
    own->cells = layout.cell_count > 0 ? cell : nullptr;
    own->cell_count = layout.cell_count;
    for (i32 index = 0; index < layout.cell_count; index++) cell[index] = MAL_VALUE_EMPTY;
    byte *block = (byte *) (cell + layout.cell_count);
    for (i32 function = first; function < end; function++) {
        const MalPocDefinition *row = rows[function];
        usize block_bytes = mal_poc_block_bytes(row);
        if (block_bytes > 0) {
            state->blocks[function] = block;
            block += block_bytes;
        }
        i32 count = mal_poc_module_cells(row);
        if (count > 0) {
            state->module_cells[function] = cell;
            cell += count;
        }
    }
    return bytes;
}

static MalPocIsolateState *mal_poc_allocate_with_layout(MalVm *vm, MalPocDefinition **rows,
    i32 first, i32 end, i32 capacity, MalPocDefinitionLayout layout) {
    MalPocIsolateState *state = calloc(1, sizeof *state + (usize) capacity * sizeof(void *));
    if (state == nullptr) abort();
    state->function_values = calloc((usize) capacity, sizeof *state->function_values);
    if (state->function_values == nullptr) abort();
    state->bytes = sizeof *state + (usize) capacity * (sizeof(void *) + sizeof *state->function_values);
    if (layout.cell_count > 0 || capacity > end) {
        state->module_cells = calloc((usize) capacity, sizeof *state->module_cells);
        if (state->module_cells == nullptr) abort();
        state->bytes += (usize) capacity * sizeof *state->module_cells;
    }
    state->bytes += mal_poc_own_state(state, &state->own, vm, 0, rows, first, end, layout);
    return state;
}

MalPocIsolateState *mal_poc_allocate_state(MalPocDefinition **rows, i32 first, i32 end, i32 capacity) {
    MalPocDefinitionLayout layout = {0};
    for (i32 function = first; function < end; function++) mal_poc_layout_add(&layout, rows[function]);
    return mal_poc_allocate_with_layout(nullptr, rows, first, end, capacity, layout);
}

static void mal_poc_initialize_isolate(MalVm *vm) {
    MalPocIsolateState *state = mal_poc_allocate_with_layout(
        vm, definition_rows, 1, program_row_count + 1, definition_row_count + 1, program_layout);
#if MAL_REALMS
    state->prepared_instances = MAL_VALUE_UNDEFINED;
#endif
    vm->compiled_state = state->blocks;
    static const u64 words[] = {MAL_POC_VM_WORDS};
    static_assert(sizeof words <= sizeof vm->compiled_words);
    memcpy(vm->compiled_words, words, sizeof words);
#if MAL_NATIVE_FRAME_WALK
    vm->native_return = mal_poc_native_return;
    vm->native_stack_text = mal_poc_native_stack_text;
    vm->native_boundary_polls = linked_row_count != 0;
#endif
    mal_gc_register_root_source(mal_poc_mark_isolate_state, nullptr);
    if (!mal_vm_register_runtime_cleanup(vm, mal_poc_isolate_cleanup)) abort();
}

#if MAL_REALMS
/*
 * Numbers the component's rows after the program's, for every isolate at once. Only an
 * isolate that adds the component reads these entries, and it comes through here first.
 * Nothing shows the component's frames, so its functions have no names, files or
 * positions.
 */
static i32 component_function_end;
static MalPocDefinitionLayout component_layout;

static void mal_poc_number_component(void) {
    byte *end = mal_poc_component.definitions_end;
    MalFunction *functions = (MalFunction *) mal_runtime_image.functions;
    MalCompiledFunction *call_entries = (MalCompiledFunction *) mal_runtime_image.call_entries;
    i32 function = program_row_count;
    MalPocDefinition *row = (MalPocDefinition *) mal_poc_component.definitions_start;
    while (row != (MalPocDefinition *) end) {
        if (row == nullptr || function == definition_row_count) {
            fputs("mal_poc: a component's definition row is malformed or overruns its section\n", stderr);
            abort();
        }
        row->function = ++function;
        definition_rows[function] = row;
        functions[function] = mal_poc_function_of(row, false);
        call_entries[function] = mal_function_call_entry(&functions[function]);
        mal_poc_layout_add(&component_layout, row);
        row = mal_poc_next_definition(row, end);
    }
    component_function_end = function + 1;
    if (mal_poc_layout_bytes(&component_layout) > (usize) mal_poc_component.state_capacity) abort();
    mal_poc_place_state(definition_rows, program_row_count + 1, component_function_end,
        &component_layout, mal_poc_layout_bytes(&program_layout));
#if MAL_NATIVE_FRAME_WALK
    static MalPocCode code;
    code = mal_poc_code_of(&definition_rows[program_row_count + 1], function - program_row_count);
    atomic_store_explicit(&component_code, &code, memory_order_release);
#endif
}

void mal_poc_add_component(MalVm *vm) {
    static pthread_once_t numbered = PTHREAD_ONCE_INIT;
    if (pthread_once(&numbered, mal_poc_number_component) != 0) abort();
    i32 end = component_function_end;
    if (vm->runtime_image->function_count == end) return;
    MalPocIsolateState *state = mal_poc_state_of(vm);
    (void) mal_poc_own_state(state, &state->component, vm, mal_poc_layout_bytes(&program_layout),
        definition_rows, program_row_count + 1, end, component_layout);
    state->evaluations = calloc(2 * (usize) end, sizeof *state->evaluations);
    if (state->evaluations == nullptr) abort();
    vm->live_runtime_image.function_count = end;
}
#endif

#ifdef MAL_POC_TEST262
static _Thread_local bool test262_started;

// The driver runs this after all harness scripts and before the test's first statement.
static MalValue mal_poc_test262_start(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalObject *global = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    (void) mal_object_delete_own(global, mal_intrinsic_string_key(vm, "__maligatorTest262Start"));
    test262_started = true;
    return MAL_VALUE_UNDEFINED;
}
#endif

/* `enter` is the callback's leaf for strings, or else what calls any callback. */
typedef struct MalPocKnownBuiltin {
    MalNativeFunctionCallback callback;
    MalStringLeaf enter;
} MalPocKnownBuiltin;

static MalPocKnownBuiltin known_builtins[MAL_POC_BUILTIN_COUNT] = {MAL_POC_BUILTINS MAL_POC_BUILTIN_ENTRIES};
/* A leaf reaches no safepoint, so a program whose collector is under stress goes without them. */
static void mal_poc_leave_out_leaves(void) {
    for (usize index = 0; index < countof(known_builtins); index++) known_builtins[index].enter = mal_vm_call_known_native;
}

MalPocIsolate *mal_poc_isolate_new(int argc, char **argv) {
    mal_standard_streams_protect();
    mal_poc_prepare_image();
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof(MalPocIsolate));
    if (vm == nullptr) abort();
    MalPocIsolate *isolate = (MalPocIsolate *) vm;
    mal_vm_init(vm, &mal_runtime_image);
    if (vm->gc_stress_enabled) mal_poc_leave_out_leaves();
    isolate->host = (MalHostLaunchContext) {
        .argc = argc,
        .argv = argv,
        .script_path = vm->runtime_image->entry_path,
    };
    mal_vm_run_host_installs(vm, &isolate->host);
#if MAL_PROFILE
    mal_host_install_maligator(vm, nullptr, 0, &isolate->host);
#endif
#ifdef MAL_POC_TEST262
    // INTERPRETING.md's host: $262 with agents, plus the event loop with timers and
    // waitAsync deadlines that the Atomics tests assume of a shell. Agents start their
    // VMs from this image, which outlives every isolate.
    if (!mal_test262_attach_host(vm, &mal_runtime_image, getenv("MAL_TEST262_CANNOT_BLOCK") == nullptr)) {
        fputs("mal_poc: the Test262 host could not start\n", stderr);
        exit(2);
    }
    MalObject *global = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    mal_intrinsic_define_method_n(vm, global, "__maligatorTest262Start", 0, mal_poc_test262_start);
    test262_started = false;
#else
    // As in Node, the main thread may block in Atomics.wait. Workers set up their own agent.
    mal_atomics_set_agent(true, nullptr);
#endif
    // Running function 0 as the image entry gives the application the runtime's own
    // uncaught-exception report, microtask drain and entry completion checks.
    isolate->callable = mal_vm_create_callable(vm, 0);
    return isolate;
}

MalVm *mal_poc_isolate_vm(MalPocIsolate *isolate) {
    return &isolate->vm;
}

int mal_poc_isolate_run(MalPocIsolate *isolate) {
    if (isolate->ran) {
        fputs("mal_poc: an isolate runs its main module once\n", stderr);
        abort();
    }
    isolate->ran = true;
    MalVm *vm = &isolate->vm;
    mal_vm_run(vm, isolate->callable);
#ifdef MAL_POC_TEST262
    // The verdict waits for timers, waitAsync deadlines and agents' notifications.
    mal_test262_run_event_loop(vm);
    mal_test262_report_completion(vm, test262_started ? "runtime" : "harness");
#endif
    int status = mal_poc_after_run(vm, vm->completion.kind == MAL_COMPLETION_THROW ? 1 : 0);
#if MAL_PROFILE
    mal_profile_safepoint(vm);
    mal_profile_finish(vm);
#endif
    return status;
}

void mal_poc_isolate_free(MalPocIsolate *isolate) {
    MalVm *vm = &isolate->vm;
    mal_gc_collect(vm);
    mal_vm_free_callable(isolate->callable);
#ifdef MAL_POC_TEST262
    mal_test262_detach_host(vm);
#endif
    mal_poc_release(vm);
    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
}

/*
 * The process entry of an application linked against the pack, which runs one
 * isolate. Weak, so an application that runs isolates of its own defines `main`
 * instead and starts them through the same functions.
 */
__attribute__((weak)) int main(int argc, char **argv) {
    mal_poc_check_bitfields();
    MalPocLaunch launch = {.argc = argc, .argv = argv, .source_root = mal_poc_source_root};
    mal_poc_launch(&launch);
    mal_poc_prepare(&launch);
    MalPocIsolate *isolate = mal_poc_isolate_new(launch.argc, launch.argv);
    MalVm *vm = mal_poc_isolate_vm(isolate);
    termination_target = mal_gc_current_termination_target();
    termination_poll = mal_gc_current_poll_target();
    MalPocStackDepths before = mal_poc_stack_depths(vm);
    MalPocWatchdog watchdog;
    bool watched = mal_poc_watchdog_start(&watchdog);
    int status = mal_poc_isolate_run(isolate);
    if (watched) mal_poc_watchdog_stop(&watchdog);
    if (atomic_load(&termination_requested)) status = atomic_load(&termination_status);
    // Leak audits (MAL_GC_AT_EXIT) need every reclaimable allocation freed, which is
    // only sound once the run left the root stacks as it found them; a normal exit
    // leaves freeing to the operating system.
    if (getenv("MAL_GC_AT_EXIT") != nullptr) {
        MalPocStackDepths after = mal_poc_stack_depths(vm);
        if (!mal_poc_stack_depths_equal(&before, &after)) {
            fputs("mal_poc: the run left the runtime's root or frame stacks unbalanced\n", stderr);
            abort();
        }
        mal_poc_isolate_free(isolate);
    }
    return status;
}

// Process arguments follow the runtime's own `process.argv`: the OS argv0, the image's
// entry path or the placeholder Maligator prints for stripped images, then the user's.
static const char script_placeholder[] = "<compiled>";

MalValue mal_poc_process_argv(MalVm *vm, int32_t index) {
    const MalHostLaunchContext *launch = &vm->launch;
    const char *text = nullptr;
    if (index == 0) {
        text = launch->argc > 0 && launch->argv[0] != nullptr ? launch->argv[0] : "";
    } else if (index == 1) {
        text = launch->script_path != nullptr ? launch->script_path : script_placeholder;
    } else if (index >= 2 && index - 1 < launch->argc) {
        text = launch->argv[index - 1];
    }
    if (text == nullptr) return mal_value_new_undefined();
    MalString *string = mal_string_from_utf8(&vm->heap, (const byte *) text, strlen(text));
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

MalValue mal_poc_number(MalVm *vm, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, number, value);
    MalValue numeric;
    if (!mal_vm_to_numeric(vm, value, &numeric)) return MAL_VALUE_UNDEFINED;
    return MAL_OPERATION_RESULT(mal_value_is_bigint(numeric)
        ? mal_value_from_f64(mal_bigint_operations()->to_number(mal_value_to_bigint(numeric)))
        : numeric);
}

MalValue mal_poc_to_number(MalVm *vm, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, toNumber, value);
    if (mal_ops_is_number(value)) return MAL_OPERATION_RESULT(value);
    i32 small;
    if (mal_value_is_string(value) && mal_ops_string_try_small_decimal(mal_value_to_string(value), &small))
        return MAL_OPERATION_RESULT(mal_value_from_i32(small));
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return MAL_OPERATION_RESULT(mal_value_new_undefined());
    return MAL_OPERATION_RESULT(mal_ops_number_value(number));
}

static const MalBinaryOp binary_ops[] = {
    [MAL_POC_ADD] = MAL_BIN_ADD,
    [MAL_POC_SUB] = MAL_BIN_SUB,
    [MAL_POC_MUL] = MAL_BIN_MUL,
    [MAL_POC_DIV] = MAL_BIN_DIV,
    [MAL_POC_MOD] = MAL_BIN_REM,
    [MAL_POC_LT] = MAL_BIN_LT,
    [MAL_POC_LE] = MAL_BIN_LTE,
    [MAL_POC_GT] = MAL_BIN_GT,
    [MAL_POC_GE] = MAL_BIN_GTE,
    [MAL_POC_EQ] = MAL_BIN_EQ,
    [MAL_POC_NE] = MAL_BIN_NEQ,
    [MAL_POC_STRICT_EQ] = MAL_BIN_STRICT_EQ,
    [MAL_POC_STRICT_NE] = MAL_BIN_STRICT_NEQ,
    [MAL_POC_POW] = MAL_BIN_POW,
    [MAL_POC_BIT_AND] = MAL_BIN_BIT_AND,
    [MAL_POC_BIT_OR] = MAL_BIN_BIT_OR,
    [MAL_POC_BIT_XOR] = MAL_BIN_BIT_XOR,
    [MAL_POC_SHL] = MAL_BIN_SHL,
    [MAL_POC_SHR] = MAL_BIN_SHR,
    [MAL_POC_USHR] = MAL_BIN_USHR,
};

static const MalUnaryOp unary_ops[] = {
    [MAL_POC_BIT_NOT] = MAL_UNARY_BIT_NOT,
    [MAL_POC_TYPEOF] = MAL_UNARY_TYPEOF,
    [MAL_POC_TO_NUMERIC] = MAL_UNARY_TO_NUMERIC,
    [MAL_POC_INCREMENT] = MAL_UNARY_INCREMENT,
    [MAL_POC_DECREMENT] = MAL_UNARY_DECREMENT,
};

/* Pack operation entries are collecting boundaries even when they never call JS. */
static inline void mal_poc_stress_effect(MalVm *vm) {
    if (vm->gc_stress_enabled) mal_gc_safepoint(vm);
}

/* Those that compiled code calls by their symbol. A program that calls one doesn't get the others. */
static const MalNativeFunctionCallback called_builtins[MAL_POC_BUILTIN_COUNT] = {MAL_POC_CALLED_BUILTINS};

MalValue mal_poc_builtin(
    MalVm *vm, int32_t builtin, MalValue receiver, const MalValue *args, int32_t count) {
    MAL_POC_BUILTIN_SCOPE(vm, builtin, receiver, args, count);
    const MalPocKnownBuiltin *known = &known_builtins[builtin];
    return MAL_OPERATION_RESULT(known->enter(vm, known->callback, receiver, args, count));
}

MalValue mal_poc_any_builtin(
    MalVm *vm, int32_t builtin, MalValue receiver, const MalValue *args, int32_t count) {
    MalNativeFunctionCallback callback = called_builtins[builtin];
    if (callback == nullptr) return mal_poc_builtin(vm, builtin, receiver, args, count);
    MAL_POC_BUILTIN_SCOPE(vm, builtin, receiver, args, count);
    return MAL_OPERATION_RESULT(mal_vm_call_known_native(vm, callback, receiver, args, count));
}

MalValue mal_poc_native(
    MalVm *vm, MalPocNative callback, MalValue receiver, const MalValue *args, int32_t count) {
    MAL_POC_HELPER_VECTOR(vm, native, args, count);
    return MAL_OPERATION_RESULT(mal_vm_call_known_native(vm, callback, receiver, args, count));
}

static __attribute__((noinline)) MalValue mal_poc_binary_other(MalVm *vm, int32_t op, MalValue left, MalValue right) {
    const bool strings = mal_value_is_string(left) && mal_value_is_string(right);
    if (op == MAL_POC_STRICT_EQ || op == MAL_POC_STRICT_NE || (strings && (op == MAL_POC_EQ || op == MAL_POC_NE))) {
        bool equal = mal_ops_strict_equal_boxed(left, right);
        return mal_value_new_boolean(equal == (op == MAL_POC_STRICT_EQ || op == MAL_POC_EQ));
    }
    MalValue text;
    if (op == MAL_POC_ADD && mal_ops_try_add_string_int32(&vm->heap, left, right, &text)) return text;
    if (op < 0 || op >= (int32_t) countof(binary_ops)) abort();
    MalBinaryOp binary = binary_ops[op];
    MalValue result;
    if ((binary == MAL_BIN_EQ || binary == MAL_BIN_NEQ) &&
        mal_vm_try_binary_equality_fast(binary, left, right, &result)) {
        return result;
    }
    return mal_vm_binary_op(vm, binary, left, right);
}

static MalValue mal_poc_ordered(int32_t op, i64 left, i64 right) {
    return mal_value_new_boolean(op == MAL_POC_LT ? left < right : op == MAL_POC_LE ? left <= right
        : op == MAL_POC_GT ? left > right : left >= right);
}

static __attribute__((noinline)) MalValue mal_poc_order_strings(int32_t op, MalString *left, MalString *right) {
    return mal_poc_ordered(op, mal_string_compare(left, right), 0);
}

/** The sums and the order of text, by far the commonest, keep no registers for the other operations. */
MalValue mal_poc_binary(MalVm *vm, int32_t op, MalValue left, MalValue right) {
    MAL_POC_HELPER_VALUES(vm, binary, left, right);
    if (op == MAL_POC_ADD && mal_value_is_string(left) && mal_value_is_string(right)) {
        return MAL_OPERATION_RESULT(mal_vm_concat_strings_known(vm, mal_value_to_string(left), mal_value_to_string(right)));
    }
    if (op >= MAL_POC_LT && op <= MAL_POC_GE && mal_value_is_string(left) && mal_value_is_string(right)) {
        MalString *a = mal_value_to_string(left), *b = mal_value_to_string(right);
        const u8 *a_units = mal_string_contiguous_latin1(a), *b_units = mal_string_contiguous_latin1(b);
        if (a_units == nullptr || b_units == nullptr) return MAL_OPERATION_RESULT(mal_poc_order_strings(op, a, b));
        // The first unit settles most orders, and next to a text of one unit the length does the rest.
        if (a_units[0] != b_units[0]) return MAL_OPERATION_RESULT(mal_poc_ordered(op, a_units[0], b_units[0]));
        if (a->length == 1 || b->length == 1) return MAL_OPERATION_RESULT(mal_poc_ordered(op, a->length, b->length));
        return MAL_OPERATION_RESULT(mal_poc_order_strings(op, a, b));
    }
    if (op == MAL_POC_ADD && mal_value_is_string(left) && mal_value_is_int32(right)) {
        MalString *string = mal_value_to_string(left);
        if (string->length != 0 && mal_string_is_short_cell(string))
            return MAL_OPERATION_RESULT(mal_vm_concat_short_int32(vm, string, mal_value_to_i32(right), false));
    }
    if (op == MAL_POC_ADD && mal_value_is_int32(left) && mal_value_is_string(right)) {
        MalString *string = mal_value_to_string(right);
        if (string->length != 0 && mal_string_is_short_cell(string))
            return MAL_OPERATION_RESULT(mal_vm_concat_short_int32(vm, string, mal_value_to_i32(left), true));
    }
    return MAL_OPERATION_RESULT(mal_poc_binary_other(vm, op, left, right));
}

MalValue mal_poc_append_owned_text(MalVm *vm, MalValue left, MalValue right) {
    MAL_POC_HELPER_VALUES(vm, appendOwnedText, left, right);
    MAL_SCOPED_TAIL_RETURN(mal_vm_append_owned_text(vm, left, right));
}

typedef struct MalPocFrameText {
    u32 length;
    u8 units[64];
} MalPocFrameText;

static_assert(sizeof(MalPocFrameText) <= MAL_POC_FRAME_TEXT_WORDS * sizeof(u64));

// In a proven string chain, the undefined marker names the bytes in this activation.
static MalValue mal_poc_materialize_frame_text(MalVm *vm, const MalPocFrameText *text) {
    MalString *string = mal_string_new_latin1_cell(&vm->heap, text->length);
    mal_string_copy_latin1_units(mal_string_inline_latin1(string), text->units, text->length);
    return mal_value_from_string(string);
}

MalValue mal_poc_frame_text_finish(MalVm *vm, MalValue value, const void *frame) {
    MAL_POC_HELPER_VALUES(vm, frameTextFinish, value, mal_value_from_i32(0));
    return MAL_OPERATION_RESULT(mal_value_is_undefined(value)
        ? mal_poc_materialize_frame_text(vm, frame) : mal_vm_seal_owned_text(value));
}

MalValue mal_poc_frame_text_append(MalVm *vm, MalValue left, MalValue right, void *frame) {
    MAL_POC_HELPER_VALUES(vm, frameTextAppend, left, right, mal_value_from_i32(0));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_OPERATION_RESULT(MAL_VALUE_UNDEFINED);
    MalPocFrameText *text = frame;
    const bool deferred = mal_value_is_undefined(left);
    if (mal_value_is_string(right)) {
        MalString *piece = mal_value_to_string(right);
        const usize part_length = piece->length;
        if (part_length == 0) return MAL_OPERATION_RESULT(left);
        MalString *prefix = deferred ? nullptr : mal_value_to_string(left);
        const usize length = deferred ? text->length : prefix->length;
        if (length == 0) return MAL_OPERATION_RESULT(right);
        if (length + part_length <= sizeof(text->units)) {
            const u8 *tail = mal_string_contiguous_latin1(piece);
            if (tail != nullptr) {
                if (!deferred) {
                    const u8 *head = mal_string_contiguous_latin1(prefix);
                    if (head == nullptr) goto spill;
                    mal_string_copy_latin1_units(text->units, head, length);
                }
                if (part_length == 1) text->units[length] = tail[0];
                else mal_string_copy_latin1_units(text->units + length, tail, part_length);
                text->length = (u32) (length + part_length);
                return MAL_OPERATION_RESULT(MAL_VALUE_UNDEFINED);
            }
        }
    }
spill:
    if (deferred) left = mal_poc_materialize_frame_text(vm, text);
    return MAL_OPERATION_RESULT(mal_vm_append_owned_text(vm, left, right));
}

static __attribute__((noinline)) MalValue mal_poc_join_around_number_slow(
    MalVm *vm, MalValue first, MalValue number, MalValue last, bool number_first
) {
    MalValue pair = number_first ? mal_vm_concat_primitive_strings(vm, number, last)
        : mal_vm_concat_primitive_strings(vm, first, number);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalString *left = mal_value_to_string(number_first ? first : pair);
    MalString *right = mal_value_to_string(number_first ? pair : last);
    // The helper call names the inner join. Only the caller names the outer join.
    if ((usize) left->length + right->length > MAL_STRING_MAX_CODE_UNITS) return MAL_VALUE_EMPTY;
    return mal_vm_concat_strings_known(vm, left, right);
}

// A medium result stays flat for its reader without giving the digits or the prefix their own cell.
static __attribute__((noinline)) MalString *mal_poc_join_around_int32_contiguous(
    MalHeap *heap, MalString *left, i32 number, MalString *right
) {
    usize left_length = left->length, right_length = right->length;
    if (left_length + right_length >= MAL_STRING_CELL_LATIN1_CODE_UNITS) return nullptr;
    const u8 *head = mal_string_contiguous_latin1(left);
    const u8 *tail = mal_string_contiguous_latin1(right);
    if (head == nullptr || tail == nullptr) return nullptr;
    usize prefix = left_length + mal_number_int32_decimal_length(number);
    usize length = prefix + right_length;
    if (length > MAL_STRING_CELL_LATIN1_CODE_UNITS) return nullptr;
    // Allocation does not collect, so both borrowed ranges remain valid.
    MalString *result = mal_string_new_latin1_cell(heap, length);
    u8 *out = mal_string_inline_latin1(result);
    mal_string_copy_latin1_units(out, head, left_length);
    mal_number_write_int32_digits(number, out + prefix);
    mal_string_copy_latin1_units(out + prefix, tail, right_length);
    return result;
}

MalValue mal_poc_join_around_number(
    MalVm *vm, MalValue first, MalValue number, MalValue last, bool number_first
) {
    MAL_POC_HELPER_VALUES(vm, joinAroundNumber, first, number, last, mal_value_new_boolean(number_first));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_OPERATION_RESULT(MAL_VALUE_UNDEFINED);
    MalString *left = mal_value_to_string(first);
    MalString *right = mal_value_to_string(last);
    if (mal_value_is_int32(number) && mal_string_is_short_cell(left) && mal_string_is_short_cell(right)) {
        usize digit_count;
        MalStringShortUnits digits = mal_string_short_int32_units(mal_value_to_i32(number), &digit_count);
        const usize prefix = left->length + digit_count;
        const usize length = prefix + right->length;
        if (length <= MAL_STRING_SHORT_TEXT_MAX) {
            MalStringShortText text = {.low = mal_string_short_units(left)};
            text = mal_string_short_text_append(text, digits, left->length);
            text = mal_string_short_text_append(text, mal_string_short_units(right), prefix);
            return MAL_OPERATION_RESULT(mal_value_from_string(mal_string_new_short_text(&vm->heap, text, length)));
        }
    }
    if (mal_value_is_int32(number)) {
        MalString *flat = mal_poc_join_around_int32_contiguous(&vm->heap, left, mal_value_to_i32(number), right);
        if (flat != nullptr) return MAL_OPERATION_RESULT(mal_value_from_string(flat));
    }
    MAL_SCOPED_TAIL_RETURN(mal_poc_join_around_number_slow(vm, first, number, last, number_first));
}

void mal_poc_string_length_error(MalVm *vm) {
    MAL_POC_HELPER_SCOPE(vm, stringLengthError);
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
}

bool mal_poc_strict_equals(MalVm *vm, MalValue left, MalValue right) {
    MAL_POC_HELPER_VALUES(vm, strictEquals, left, right);
    (void) vm;
    return mal_ops_strict_equal_boxed(left, right);
}

MalValue mal_poc_string_equals_code_unit(MalVm *vm, MalValue value, uint32_t unit) {
    MAL_POC_HELPER_VALUES(vm, stringEqualsCodeUnit, value, mal_value_from_i32((i32) unit));
    (void) vm;
    if (!mal_value_is_string(value)) return MAL_VALUE_FALSE;
    MalString *string = mal_value_to_string(value);
    // An indexed character may be a slice or a cached string. Compare its UTF-16
    // unit without flattening or depending on which string object holds it.
    return MAL_OPERATION_RESULT(mal_value_new_boolean(string->length == 1 && mal_string_code_unit_at(string, 0) == unit));
}

int32_t mal_poc_code_unit(MalVm *vm, MalValue object, MalValue key) {
    MAL_POC_HELPER_SCOPE(vm, codeUnit);
    (void) vm;
    if (!mal_value_is_string(object) || !mal_value_is_int32(key)) return -1;
    MalString *string = mal_value_to_string(object);
    i32 index = mal_value_to_i32(key);
    if (index < 0 || (u32) index >= string->length) return -1;
    mal_string_note_read(string);
    return mal_string_code_unit_at(string, (u32) index);
}

MalValue mal_poc_negate(MalVm *vm, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, negate, value);
    return MAL_OPERATION_RESULT(mal_vm_unary_op(vm, MAL_UNARY_NEGATE, value));
}

MalValue mal_poc_unary(MalVm *vm, int32_t op, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, unary, value);
    if (op < 0 || op >= (int32_t) countof(unary_ops)) abort();
    return MAL_OPERATION_RESULT(mal_vm_unary_op(vm, unary_ops[op], value));
}

MalValue mal_poc_typeof(MalVm *vm, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, typeof, value);
    return MAL_OPERATION_RESULT(mal_vm_unary_op(vm, MAL_UNARY_TYPEOF, value));
}

bool mal_poc_builtin_identity(MalVm *vm, int32_t builtin, MalValue callee, MalValue receiver) {
    if (builtin == MAL_POC_FORWARD_CALL || builtin == MAL_POC_FORWARD_APPLY) {
        const MalIntrinsic intrinsic = builtin == MAL_POC_FORWARD_CALL
            ? MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL : MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY;
        return callee == vm->intrinsics[intrinsic] && mal_value_is_callable(receiver);
    }
    static const MalNativeFunctionCallback *const identities[] = {MAL_POC_BUILTIN_IDENTITIES};
    if (!mal_value_is_native_function_object(callee)) return false;
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    MalNativeFunctionCallback callback = mal_native_function_object_callback(mal_value_to_native_function_object(callee));
    if (builtin == MAL_POC_REFLECT_APPLY) return callback == mal_reflect_apply && mal_value_is_callable(receiver);
    return callback == *identities[builtin];
}

bool mal_poc_builtin_has_receiver(int32_t builtin) {
    static const bool receivers[] = {MAL_POC_BUILTIN_RECEIVERS};
    return receivers[builtin];
}

bool mal_poc_typeof_is(MalValue value, int32_t answer) {
    return mal_vm_typeof_compare(value, (MalTypeofResult) answer);
}

bool mal_poc_to_boolean(MalVm *vm, MalValue value) {
    (void) vm;
    return mal_value_is_truthy(value);
}

MalValue mal_poc_add(MalVm *vm, MalValue left, MalValue right) {
    return mal_vm_binary_op(vm, MAL_BIN_ADD, left, right);
}

MalValue mal_poc_mul(MalVm *vm, MalValue left, MalValue right) {
    return mal_vm_binary_op(vm, MAL_BIN_MUL, left, right);
}

void mal_poc_console_log(MalVm *vm, const MalValue *args, int32_t count) {
    // `console` and its `log` are ordinary properties a program may replace, and either
    // read can run a getter that collects, so both stay rooted until the call.
    MalValue roots[2] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    if (mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS],
            mal_intrinsic_string_key(vm, (const byte *) "console"), &roots[0]) &&
        mal_vm_get_property(vm, roots[0],
            mal_intrinsic_string_key(vm, (const byte *) "log"), &roots[1])) {
        if (mal_value_is_callable(roots[1])) {
            (void) mal_vm_call_value(vm, roots[1], roots[0], args, count);
        } else {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "console.log is not a function");
        }
    }
    mal_gc_unroot(&span);
}

static void mal_poc_throw_class_error(MalVm *vm, const MalPocDefinition *definition) {
    if (definition->name_length == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Class constructors cannot be invoked without 'new'");
        return;
    }
    MalString name;
    mal_poc_name_string(&name, definition);
    MalValue printed = mal_value_from_string(&name);
    mal_error_throw_type_words(vm, "Class constructor %1 cannot be invoked without 'new'", printed, printed);
}

__attribute__((cold, noinline)) static MalValue mal_poc_throw_class_call(
    MalVm *vm, MalValue callee, const MalPocDefinition *definition) {
#if MAL_REALMS
    // A call enters the class's own realm before it refuses, so the error is of that realm.
    MalRealm *caller_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
    mal_poc_throw_class_error(vm, definition);
    mal_vm_realm_switch_to(vm, caller_realm);
#else
    (void) callee;
    mal_poc_throw_class_error(vm, definition);
#endif
    return MAL_VALUE_UNDEFINED;
}

static inline const MalPocDefinition *mal_poc_function_definition(const MalVm *vm, const MalFunctionObject *closure) {
    u32 index = (u32) mal_function_object_function_index(closure);
    if (__builtin_expect(index - 1 < (u32) definition_row_count, 1)) return definition_rows[index];
    // Functions compiled at run time have indices beyond the pack's definition rows.
    const MalDynamicCode *code = mal_vm_dynamic_code(vm, (i32) index);
    return code != nullptr ? code->definitions[(i32) index - code->first] : nullptr;
}

static MalValue mal_poc_completion_value(MalCompletion completion) {
    return completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : completion.value;
}

/* The longest name the compiler stores, of 240 UTF-16 units, with every byte escaped. */
#define MAL_POC_NAME_BYTES (240 * 3 * 2)

/*
 * Appends the name that the position table has for the operation in progress, or returns
 * false. Reading the table is slow, which only an error about to be thrown pays for.
 */
__attribute__((cold, noinline)) static bool mal_poc_append_site_name(
    MalVm *vm, MalPocNameKind kind, MalTextBuffer *text) {
    MalNativeFrame frame;
    if (!mal_vm_innermost_compiled_frame(vm, &frame) || frame.position_entry < 1) return false;
    const MalPocDefinition *definition = mal_poc_definition_at(vm, frame.code_index);
    i32 row = frame.position_entry - 1;
    if (definition == nullptr || row >= definition->position_count) return false;
    bool launched = mal_poc_launched_row(frame.code_index);
    i32 own = definition->position_count - definition->copied_count;
    if (row >= own) {
        // The function a copied body came from has the name, at the position the copy kept.
        MalPocPositionReader rows = mal_poc_row_positions(definition, launched);
        for (i32 index = 0; index <= row; index++) (void) mal_poc_read_position(&rows);
        const MalPocPosition kept = rows.last;
        definition = mal_poc_copied_function(&mal_poc_copied_positions(definition, launched)[row - own], launched);
        launched = mal_poc_launched_row(definition->function);
        rows = mal_poc_row_positions(definition, launched);
        i32 count = definition->position_count - definition->copied_count;
        for (row = 0; row < count; row++) {
            MalPocPosition at = mal_poc_read_position(&rows);
            if (at.line == kept.line && at.column == kept.column) break;
        }
        if (row == count) return false;
    }
    MalPocPositionReader names = mal_poc_row_positions(definition, launched);
    for (i32 index = 0; index < definition->position_count; index++) (void) mal_poc_read_position(&names);
    u32 count = mal_poc_read_number(&names);
    // A name continues an earlier one, so its parts turn up from the last to the first.
    byte parts[MAL_POC_NAME_BYTES];
    usize start = sizeof parts;
    for (u32 wanted = 0;;) {
        MalPocPositionReader entry = names;
        u32 named = 0;
        u32 continued = 0;
        u32 length = 0;
        u32 index = 1;
        for (; index <= count; index++) {
            u32 place = mal_poc_read_number(&entry);
            named += place >> 2;
            continued = mal_poc_read_number(&entry);
            length = mal_poc_read_number(&entry);
            if (wanted == 0 ? named == (u32) row && (place & 3) == (u32) kind : index == wanted) break;
            entry.at += length;
        }
        if (index > count || length > start) return false;
        start -= length;
        memcpy(parts + start, entry.at, length);
        if (continued == 0) break;
        wanted = continued;
    }
    usize length = 0;
    for (usize at = start; at < sizeof parts; at++) {
        byte part = parts[at];
        bool escape = part == MAL_POC_NAME_ESCAPE_HIGH || part == MAL_POC_NAME_ESCAPE_CONTROL;
        if (escape && at + 1 < sizeof parts)
            parts[length++] = (byte) (parts[++at] | (part == MAL_POC_NAME_ESCAPE_HIGH ? 0x80 : 0));
        else parts[length++] = part;
    }
    MalString *name = mal_string_from_utf8(&vm->heap, parts, length);
    if (name == nullptr) text->status = MAL_TEXT_BUFFER_ALLOCATION_FAILURE;
    else mal_text_buffer_append_string(text, name);
    return true;
}

__attribute__((cold, noinline)) static void mal_poc_throw_not_callable(MalVm *vm, MalValue callee) {
    MalTextBuffer text = {.heap = &vm->heap};
    if (!mal_poc_append_site_name(vm, MAL_POC_NAME_CALLED, &text)) {
        mal_error_throw_not_callable(vm, callee);
        return;
    }
    mal_text_buffer_append_ascii(&text, " is not a function");
    mal_error_throw_type(vm, &text);
}

__attribute__((noinline)) static MalValue mal_poc_invoke_fallback(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, int32_t count) {
    if (!mal_value_is_callable(callee)) {
        mal_poc_throw_not_callable(vm, callee);
        return MAL_VALUE_UNDEFINED;
    }
    return mal_poc_completion_value(mal_vm_call_value(vm, callee, receiver, args, count));
}

static MalValue mal_poc_call_script(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, int32_t count);
static MalValue mal_poc_invoke_wide_arguments(
    MalVm *vm, int32_t function, const MalValue *operands, int32_t leading,
    const MalValue *values, int32_t count);

/** Whether `callee` is the realm's `Function.prototype.call` or `apply` for something to call. */
static inline __attribute__((always_inline)) bool mal_poc_forwards(
    const MalVm *vm, MalValue callee, MalValue receiver) {
    return __builtin_expect(
        (callee == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL] ||
            callee == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY]) &&
            mal_value_is_callable(receiver), 0);
}

/**
 * Calls `target` as `target.call(...args)` or `target.apply(...args)` does. Neither shows in
 * a stack trace, so the frame of the built-in function isn't missed.
 */
static __attribute__((noinline)) MalValue mal_poc_forward(
    MalVm *vm, MalValue callee, MalValue target, const MalValue *args, int32_t count) {
    MalValue receiver = count > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    if (callee == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL])
        return mal_poc_call_script(vm, target, receiver, args + (count > 0), count > 0 ? count - 1 : 0);
    if (count < 2 || mal_value_is_nil(args[1]))
        return mal_poc_call_script(vm, target, receiver, nullptr, 0);
    // The callee can change the array, so it gets the elements in a copy.
    MalValue items[8];
    if (mal_value_is_array_object(args[1])) {
        const MalArrayObject *array = mal_value_to_array_object(args[1]);
        i32 length = (i32) array->length;
        if (array->length <= countof(items) && array->dense_count >= array->length &&
            !array->dense_maybe_holey) {
            for (i32 index = 0; index < length; index++) items[index] = array->elements[index];
            MalRootSpan span;
            mal_gc_root(&span, items, length);
            MalValue result = mal_poc_call_script(vm, target, receiver, items, length);
            mal_gc_unroot(&span);
            return result;
        }
        if (array->length > countof(items) && !array->dense_maybe_holey &&
            !array->dense_deopted && array->dense_count == array->length &&
            (u64) array->length + 3 <= (u64) (vm->value_stack_capacity - vm->value_stack_size)) {
            // Without a name for the error, as `target` can be called.
            const MalValue call[3] = {target, receiver, MAL_VALUE_UNDEFINED};
            return mal_poc_invoke_wide_arguments(
                vm, MAL_POC_RUNTIME_CALL_ITERABLE, call, 0, array->elements, length);
        }
    }
    return mal_vm_call_native_result(vm, callee, target, args, count);
}

/* Every call that the function object itself can't answer. */
static inline __attribute__((always_inline)) MalValue mal_poc_invoke_any(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, int32_t count) {
    if (mal_value_is_function_object(callee)) {
        MalFunctionObject *closure = mal_value_to_function_object(callee);
        const MalPocDefinition *definition = mal_poc_function_definition(vm, closure);
        if (definition != nullptr) {
            if (definition->flags & MAL_POC_DEFINITION_CLASS)
                return mal_poc_throw_class_call(vm, callee, definition);
#if !(MAL_PROFILE && MAL_PERF_STATS)
            if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
#if MAL_REALMS
            MalRealm *realm = vm->current_realm;
            if (closure->realm != nullptr && closure->realm != realm)
                return mal_poc_invoke_fallback(vm, callee, receiver, args, count);
            MAL_PERF_COUNT(call_cache_probes);
            MAL_PERF_COUNT(call_cache_compiled_dispatches);
            MalValue result = MAL_OPERATION_PROGRAM_CALL(vm, callee,
                ((MalPocEntry) definition->entry)(
                    receiver, count, args, MAL_VALUE_UNDEFINED, closure->creation_env, callee, nullptr, vm));
            mal_vm_realm_switch_to(vm, realm);
            return result;
#else
            // The entry binds its inputs and returns undefined on the exception edge.
            MAL_PERF_COUNT(call_cache_probes);
            MAL_PERF_COUNT(call_cache_compiled_dispatches);
            return MAL_OPERATION_PROGRAM_CALL(vm, callee,
                ((MalPocEntry) definition->entry)(
                    receiver, count, args, MAL_VALUE_UNDEFINED, closure->creation_env, callee, nullptr, vm));
#endif
#endif
        }
    }
    if (mal_value_is_native_function_object(callee)) {
        if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
        if (mal_poc_forwards(vm, callee, receiver))
            return mal_poc_forward(vm, callee, receiver, args, count);
#if MAL_PERF_STATS
        // The counted push also records element kinds.
        if (mal_perf_stats_enabled && callee == vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE_PUSH])
            return mal_poc_completion_value(
                mal_builtin_array_push_direct(vm, callee, receiver, args, count, nullptr));
#endif
#if !(MAL_PROFILE && MAL_PERF_STATS)
        return mal_vm_call_native_result(vm, callee, receiver, args, count);
#endif
    }
    return mal_poc_invoke_fallback(vm, callee, receiver, args, count);
}

static __attribute__((noinline)) MalValue mal_poc_invoke_resolved(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, int32_t count) {
    return mal_poc_invoke_any(vm, callee, receiver, args, count);
}

/* The code that a plain call of `callee` runs, or null when more than entering it is needed. */
static inline __attribute__((always_inline)) MalPocEntry mal_poc_plain_entry(MalVm *vm, MalValue callee) {
#if !MAL_REALMS && !(MAL_PROFILE && MAL_PERF_STATS)
    i32 index = mal_vm_compiled_call_index(vm, callee);
    if (__builtin_expect(index >= 0, 1)) return (MalPocEntry) vm->call_entries[index];
#else
    (void) vm;
    (void) callee;
#endif
    return nullptr;
}

static inline __attribute__((always_inline)) MalValue mal_poc_invoke(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, int32_t count) {
    MalPocEntry entry = mal_poc_plain_entry(vm, callee);
    if (__builtin_expect(entry == nullptr, 0)) return mal_poc_invoke_resolved(vm, callee, receiver, args, count);
    return MAL_OPERATION_PROGRAM_CALL(vm, callee,
        entry(receiver, count, args, MAL_VALUE_UNDEFINED,
            mal_value_to_function_object(callee)->creation_env, callee, nullptr, vm));
}

/**
 * Services a collection that waits, before a call whose callee may not do it. Compiled code
 * counts on a poll per call and has none of its own where it returns after one. The caller
 * has rooted what it passes.
 */
static inline __attribute__((always_inline)) void mal_poc_poll_call(MalVm *vm) {
    if (__builtin_expect(mal_vm_entry_stack_limit(vm) == UINTPTR_MAX, 0)) mal_gc_safepoint(vm);
}

/* Takes the registers of `mal_poc_call_method`, which then needs to move none of them. */
static __attribute__((noinline)) MalValue mal_poc_call_resolved(
    MalVm *vm, MalValue receiver, const MalValue *args, int32_t count, MalValue callee) {
    if (__builtin_expect(vm->gc_stress_enabled, 0)) mal_gc_safepoint(vm);
    else mal_poc_poll_call(vm);
    return mal_poc_invoke_any(vm, callee, receiver, args, count);
}

/* `mal_poc_invoke` for a call that compiled code makes, where a stressed collector runs. */
static MalValue mal_poc_call_script(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, int32_t count) {
    MalPocEntry entry = mal_poc_plain_entry(vm, callee);
    if (__builtin_expect(entry == nullptr, 0)) {
        if (count > MAL_NATIVE_DIRECT_ARGUMENTS)
            return mal_poc_call_resolved(vm, receiver, args, count, callee);
        return mal_poc_call_dispatched(receiver, ~count, count > 0 ? args[0] : MAL_VALUE_UNDEFINED,
            count > 1 ? args[1] : MAL_VALUE_UNDEFINED, nullptr, callee, nullptr, vm);
    }
    return MAL_OPERATION_PROGRAM_CALL(vm, callee,
        entry(receiver, count, args, MAL_VALUE_UNDEFINED,
            mal_value_to_function_object(callee)->creation_env, callee, nullptr, vm));
}

MalValue mal_poc_call(MalVm *vm, MalValue callee, const MalValue *args, int32_t count) {
    return mal_poc_call_script(vm, callee, MAL_VALUE_UNDEFINED, args, count);
}

static MalEnv *mal_poc_new_captures(MalVm *vm, int32_t count) {
    return mal_env_new_detached(vm, count, MAL_VALUE_UNDEFINED);
}

MalEnv *mal_poc_captures_new(MalVm *vm, int32_t count) {
    MAL_POC_HELPER_SCOPE(vm, captures);
    mal_poc_stress_effect(vm);
    MalEnv *captures = mal_poc_new_captures(vm, count);
    MAL_OPERATION_CHECK_RESULT(mal_value_from_heap(&captures->header));
    return captures;
}

void mal_poc_captures_store(MalVm *vm, MalEnv *captures, int32_t slot, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, captureStore,
        mal_value_from_heap(&captures->header), mal_value_from_i32(slot), value);
    (void) vm;
    if (slot < 0 || slot >= captures->slot_count) abort();
    mal_vm_replace_capture(captures, slot, value);
    mal_gc_card(&captures->header, value);
}

/* What the closures of `metadata` have in common, for code that makes the next one itself. */
static void mal_poc_note_closure(const MalFunctionObject *closure, MalPocClosureState *state) {
#if MAL_REALMS
    // The metadata belongs to a realm and the state to the isolate.
    (void) closure;
    (void) state;
#else
    static_assert(sizeof *state == offsetof(MalFunctionObject, creation_env) + sizeof(closure->negated_call_entry));
    memcpy(state, closure, offsetof(MalFunctionObject, creation_env));
    memcpy(state->words + 4, &closure->negated_call_entry, sizeof closure->negated_call_entry);
    const MalHeapHeader header = {.type = MAL_HEAP_FUNCTION_OBJECT, .storage = MAL_HEAP_STORAGE_DYNAMIC};
    memcpy(state, &header, sizeof header);
#endif
}

MalValue mal_poc_closure_new(
    MalVm *vm, const MalPocDefinition *definition, MalEnv *captures, MalPocClosureState *state
) {
    MAL_POC_HELPER_VALUES(vm, closure,
        captures == nullptr ? MAL_VALUE_UNDEFINED : mal_value_from_heap(&captures->header));
    mal_poc_stress_effect(vm);
    i32 function = definition->function;
    if (mal_poc_definition_at(vm, function) != definition) abort();
    MalValue closure = mal_vm_op_create_function(vm, function, captures);
    if (state != nullptr && state->words[0] == 0)
        mal_poc_note_closure(mal_value_to_function_object(closure), state);
    return MAL_OPERATION_RESULT(closure);
}

const MalPocDefinition *mal_poc_callee_definition(MalVm *vm, MalValue callee) {
    if (!mal_value_is_function_object(callee)) return nullptr;
    return mal_poc_definition_at(vm, mal_function_object_function_index(mal_value_to_function_object(callee)));
}

MalValue mal_poc_array_new(MalVm *vm, const MalValue *values, int32_t count) {
    MAL_POC_HELPER_VECTOR(vm, array, values, count);
    mal_poc_stress_effect(vm);
    MalArrayObject *array = mal_array_object_new_from_values(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), values,
        (u32) count);
    return MAL_OPERATION_RESULT(mal_value_from_array_object(array));
}

/**
 * Each of the lessons is the last of so many arrays, so that a few unusual ones don't decide.
 * Odd, as programs often take turns by two or four.
 */
#define MAL_POC_ARRAYS_PER_LESSON 5
#define MAL_POC_ARRAY_TRIES 4
/** What mal_array_object_new gives an array. */
#define MAL_POC_ARRAY_LEAST_ROOM 4

static u64 mal_poc_array_header(void) {
    const MalObject object = {
        .header = {.type = MAL_HEAP_ARRAY_OBJECT, .storage = MAL_HEAP_STORAGE_DYNAMIC},
        .extensible = true,
        .storage_kind = MAL_OBJECT_DEFERRED,
    };
    u64 header;
    static_assert(offsetof(MalObject, shape_word) == sizeof header);
    memcpy(&header, &object, sizeof header);
    return header;
}

/**
 * Gives the next arrays of a site a cell for as many elements as the longest of its lessons
 * has, when half of those outgrew theirs and would have fitted in a larger one.
 */
static MAL_RARELY_RUN void mal_poc_learn_array_room(MalPocArrayState *state) {
    u32 longer = 0, room = 0;
    for (u32 index = 0; index < countof(state->lessons); index++) {
        const MalArrayObject *array = state->lessons[index];
        if (array->capacity <= array->inline_capacity || array->capacity > MAL_ARRAY_FIRST_RAW_CAPACITY ||
            array->dense_count > MAL_ARRAY_INLINE_CAPACITY_MAX) continue;
        longer++;
        if (array->dense_count > room) room = array->dense_count;
    }
    // An outgrown array this short has lost elements since, such as a stack.
    room = room <= MAL_POC_ARRAY_LEAST_ROOM ? MAL_ARRAY_INLINE_CAPACITY_MAX : (room + 1) & ~1u;
    // The room that every array gets may not take more than the vectors that it saves.
    const u32 saved = longer * MAL_ARRAY_FIRST_RAW_CAPACITY;
    const u32 added = countof(state->lessons) * (room - MAL_POC_ARRAY_LEAST_ROOM);
    if (2 * longer >= countof(state->lessons) && saved >= added) state->room = (u8) room;
    else state->header = mal_poc_array_header();
}

static void mal_poc_teach_array_room(MalVm *vm, MalPocArrayState *state, const MalArrayObject *array) {
    if (state->epoch != vm->heap.epoch) {
        state->epoch = vm->heap.epoch;
        // A site that makes few arrays between collections doesn't gain from knowing more.
        if (state->made != 0 && ++state->tries == MAL_POC_ARRAY_TRIES) {
            state->header = mal_poc_array_header();
            return;
        }
        state->made = 0;
    }
    const u32 made = ++state->made, lesson = made / MAL_POC_ARRAYS_PER_LESSON;
    if (made % MAL_POC_ARRAYS_PER_LESSON != 0) return;
    if (lesson <= countof(state->lessons)) state->lessons[lesson - 1] = array;
    else mal_poc_learn_array_room(state);
}

MalValue mal_poc_empty_array(MalVm *vm, MalPocArrayState *state) {
    MAL_POC_HELPER_SCOPE(vm, emptyArray);
    mal_poc_stress_effect(vm);
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]);
    if (state->room != 0)
        return MAL_OPERATION_RESULT(mal_value_from_array_object(
            mal_array_object_new_reserved(&vm->heap, prototype, state->room)));
    MalArrayObject *array = mal_array_object_new(&vm->heap, prototype);
    if (state->header == 0) mal_poc_teach_array_room(vm, state, array);
    return MAL_OPERATION_RESULT(mal_value_from_array_object(array));
}

MalValue mal_poc_array_reserve(MalVm *vm, MalValue count) {
    MAL_POC_HELPER_VALUES(vm, arrayReserve, count);
    mal_poc_stress_effect(vm);
    u32 room = (u32) mal_value_to_i32(count);
    MalArrayObject *array;
    if (room <= MAL_ARRAY_INLINE_CAPACITY_MAX) {
        array = mal_array_object_new_reserved(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), room);
    } else {
        array = mal_intrinsic_new_array(vm, 0);
        // Without the memory it grows as it fills, which reports what fails.
        mal_array_object_try_fresh_dense_reserve_exact(array, room);
    }
    return MAL_OPERATION_RESULT(mal_value_from_array_object(array));
}

static void mal_poc_throw_not_iterable(MalVm *vm, MalTextBuffer *text, bool async) {
    // V8 says of a call that it may not have been one, and drops its parentheses only here.
    static const char call[] = "(...)";
    usize ending = sizeof call - 1;
    bool called = text->status == MAL_TEXT_BUFFER_OK && text->length > ending;
    for (usize index = 0; called && index < ending; index++)
        called = mal_text_buffer_code_unit_at(text, text->length - ending + index) == (c16) call[index];
    if (called && !async) text->length -= ending;
    if (called) mal_text_buffer_append_ascii(text, " is not a function or its return value");
    mal_text_buffer_append_ascii(text, async ? " is not async iterable" : " is not iterable");
    mal_error_throw_type(vm, text);
}

static void mal_poc_site_not_iterable(MalVm *vm, MalValue iterable, MalValue async) {
    MalTextBuffer text = {.heap = &vm->heap};
    if (mal_poc_append_site_name(vm, MAL_POC_NAME_ITERATED, &text))
        mal_poc_throw_not_iterable(vm, &text, async == MAL_VALUE_TRUE);
    else mal_error_throw_not_iterable(vm, iterable);
}

static MalString *mal_poc_intern_prepared_name(MalVm *vm, const byte *bytes, u32 packed) {
    enum {
        BUCKETS = 1u << MAL_POC_NAME_HASH_BUCKET_BITS,
        LENGTH_MASK = (1u << MAL_POC_NAME_HASH_LENGTH_BITS) - 1,
        TAG_SHIFT = MAL_POC_NAME_HASH_LENGTH_BITS + MAL_POC_NAME_HASH_BUCKET_BITS,
    };
    static_assert(LENGTH_MASK < MAL_STRING_LONG_HASH_THRESHOLD);
    usize length = packed & LENGTH_MASK;
    MalString probe;
    mal_string_init_external_latin1(&probe, (const u8 *) bytes, length);
    MalString *atom;
    if (vm->atoms.capacity <= BUCKETS) {
        u64 bucket = (packed >> MAL_POC_NAME_HASH_LENGTH_BITS) & (BUCKETS - 1);
        u64 tag = (packed >> TAG_SHIFT) & 0x7f;
        atom = mal_atom_store_find_prehashed(&vm->atoms, &probe, (tag << 57) | bucket);
    } else {
        atom = mal_atom_store_find(&vm->atoms, &probe);
    }
    if (atom != nullptr) return atom;
    // The table keeps only heap cells. An inline copy on a miss also gives compiled
    // string operations the same layout as they get for an ordinary ASCII string.
    atom = mal_string_new_ascii(&vm->heap, bytes, length);
    if (atom->property_atom) return atom;
    return mal_atom_store_intern(&vm->atoms, atom);
}

/* Null is the name of a site whose key is there from the start, a built-in's symbol for one. */
static inline bool mal_poc_is_private_name(const MalPocName *name) {
    return name != nullptr && name->length >= MAL_POC_PRIVATE_NAME_FLAG;
}

static __attribute__((noinline)) MalValue mal_poc_intern_name(MalVm *vm, const MalPocName *name, MalValue *key) {
    const byte *bytes = (const byte *) name + name->offset;
    MalString *atom;
    if (name->length < 0) {
        atom = mal_poc_intern_prepared_name(vm, bytes, (u32) name->length);
    } else {
        MalString *string = mal_string_from_utf8(
            &vm->heap, bytes, (usize) (name->length & ~MAL_POC_PRIVATE_NAME_FLAG));
        atom = string == nullptr ? nullptr : mal_property_atomize_string(vm, string);
    }
    if (atom == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return 0;
    }
    *key = mal_poc_is_private_name(name)
        ? mal_value_from_symbol(mal_private_names_intern(&vm->private_names, &vm->heap, atom))
        : mal_value_from_string(atom);
    return *key;
}

/**
 * The interned string of `name`, which the calling isolate caches in `*key`, or 0
 * with a pending throw.
 */
static inline __attribute__((always_inline)) MalValue mal_poc_name_key(
    MalVm *vm, const MalPocName *name, MalValue *key
) {
    return __builtin_expect(*key != 0, 1) ? *key : mal_poc_intern_name(vm, name, key);
}

static MalInlineCache *mal_poc_cache(MalPocSite *site) {
    return (MalInlineCache *) site->cache;
}

/* Lets compiled code answer the site's next access to an object with the shape of `word`. */
static inline __attribute__((always_inline)) void mal_poc_note_own_field(
    MalPocSite *site, uptr word, u32 slot
) {
    site->own_shape = word;
    site->own_field = MAL_POC_OBJECT_COMPACT_FIELDS_OFFSET / sizeof(MalValue) + slot;
}

/* What a site keeps of the word of an object, which says by itself that the fields are in the cell. */
static inline __attribute__((always_inline)) uptr mal_poc_site_word(const MalObject *object) {
    const uptr word = object->shape_word;
    return (word & MAL_OBJECT_HOLDS_FIELDS) != 0 ? word : word & ~(MAL_OBJECT_RECORDED | MAL_OBJECT_FIELDS_BESIDE);
}

/* The same after a load from `own`, so that its next access matches also when other code depends on it. */
static inline __attribute__((always_inline)) void mal_poc_note_loaded_field(
    MalPocSite *site, const MalObject *own, u32 slot
) {
    mal_poc_note_own_field(site, mal_poc_site_word(own), slot);
}

/* The same for what the site's cache holds, when that is an own field. */
static void mal_poc_note_cached_field(MalPocSite *site) {
    const MalInlineCache *cache = mal_poc_cache(site);
    if (cache->mode == MAL_IC_MODE_SHAPE && cache->prim_kind == 0 && cache->shape != nullptr)
        mal_poc_note_own_field(site, mal_shape_word(cache->shape), cache->slot);
}

static inline __attribute__((always_inline)) MalTableEntry *mal_poc_global_data_row(
    MalValue receiver, const MalInlineCache *cache
) {
    if (cache->mode != MAL_IC_MODE_GLOBAL_DATA || cache->key != receiver) return nullptr;
    const MalTable *table = mal_object_overflow(mal_value_to_object(receiver));
    if (table != cache->global_table) return nullptr;
    return mal_table_proven_row(table, cache->entry, cache->table_handle_epoch, cache->global_key_word);
}

static inline __attribute__((always_inline)) bool mal_poc_try_store_global_data(
    MalVm *vm, MalValue receiver, MalInlineCache *cache, MalValue value
) {
    MalTableEntry *row = mal_poc_global_data_row(receiver, cache);
    if (row == nullptr) return false;
    MalObject *object = mal_value_to_object(receiver);
    // A receiver can become a prototype even while its own descriptor stays the same.
    if (mal_object_is_observed(object)) return false;
    mal_vm_object_store_data_hit(vm, object, &row->payload.value, value);
    return true;
}

static __attribute__((noinline)) MalTableEntry *mal_poc_note_global_object(
    MalValue receiver, MalKey key, MalInlineCache *cache, bool store
) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT)) return nullptr;
    MalObject *object = mal_value_to_object(receiver);
    MalTable *table = mal_object_overflow(object);
    if (table == nullptr || table->process_environment || object->is_arguments) return nullptr;
    if (store && mal_object_is_observed(object)) return nullptr;
    MalPropertyLookup own = mal_property_lookup(table, key);
    if (!own.present || (store ? !mal_vm_can_overwrite_data(own.desc.flags)
                               : (own.desc.flags & MAL_PROPERTY_ACCESSOR))) return nullptr;
    MalTableEntry *row = mal_table_handle_row(table, own.entry);
    mal_object_unregister_prototype_cache(cache);
    *cache = (MalInlineCache) {
        .global_table = table,
        .key = receiver,
        .table_handle_epoch = table->handle_epoch,
        .entry = own.entry,
        .global_key_word = row->key,
        .mode = MAL_IC_MODE_GLOBAL_DATA,
    };
    return row;
}

/*
 * Each store site fills only for ordinary writable data, since a direct write
 * bypasses the setter, descriptor checks, and primordial invalidation.
 */
static inline __attribute__((always_inline)) MalTableEntry *mal_poc_note_global_data(
    MalVm *vm, MalValue receiver, MalKey key, MalInlineCache *cache, bool store
) {
    if (receiver != vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) return nullptr;
    return mal_poc_note_global_object(receiver, key, cache, store);
}

/* Throws a ReferenceError whose words print the name. */
__attribute__((cold, noinline)) static void mal_poc_throw_name(MalVm *vm, const MalPocName *name, const char *words) {
    MalValue key = 0;
    if (mal_poc_name_key(vm, name, &key) == 0) return;
    mal_error_throw_words(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, words, key, key);
}

static void mal_poc_throw_not_defined(MalVm *vm, const MalPocName *name) {
    mal_poc_throw_name(vm, name, "%1 is not defined");
}


/*
 * The global lexical binding a script declared under the site's name, which answers
 * before the global object. Only a site's cache miss asks: a declaration that shadows
 * a property some cache could hold resets the caches of that name first
 * (mal_poc_forget_lexical_sites), so the hit paths stay free of the check. Null when there is
 * none, or with an exception pending when the name could not be interned.
 */
static MalGlobalBinding *mal_poc_global_lexical(
    MalVm *vm, const MalPocName *name, MalPocSite *site, MalValue *key
) {
    if (mal_vm_global_environment(vm)->count == 0) return nullptr;
    *key = mal_poc_name_key(vm, name, &site->key);
    if (*key == 0) return nullptr;
    return mal_vm_global_lexical_binding(vm, mal_value_to_string(*key));
}

static MalValue mal_poc_global_lexical_read(MalVm *vm, const MalGlobalBinding *binding, MalValue key) {
    MalValue value = *binding->cell;
    if (value != MAL_VALUE_EMPTY) return value;
    mal_poc_throw_uninitialized(vm, key);
    return MAL_VALUE_UNDEFINED;
}

static void mal_poc_global_lexical_assign(
    MalVm *vm, const MalGlobalBinding *binding, MalValue key, MalValue value
) {
    MalValue *slot = binding->cell;
    if (*slot == MAL_VALUE_EMPTY) mal_poc_throw_uninitialized(vm, key);
    else if (binding->immutable)
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Assignment to constant variable.");
    else {
#if MAL_REALMS
        if (binding->owner != nullptr) mal_gc_write_barrier(*slot);
#endif
        *slot = value;
#if MAL_REALMS
        mal_gc_card(binding->owner, value);
#endif
    }
}

#if MAL_REALMS
MalValue mal_poc_load_context_global(
    MalVm *vm, MalValue global, MalKey key, const MalPocName *name, bool typeof_read
) {
    MalValue value;
    if (mal_proxy_traps.load_binding(vm, mal_value_to_proxy_object(global), key, &value)) return value;
    if (!typeof_read && vm->completion.kind != MAL_COMPLETION_THROW) mal_poc_throw_not_defined(vm, name);
    return MAL_VALUE_UNDEFINED;
}
#endif

static __attribute__((noinline)) MalValue mal_poc_load_global_slow(
    MalVm *vm, MalValue global, const MalPocName *name, MalPocSite *site, bool typeof_read
) {
    MalValue key;
    // A lexical binding in its dead zone throws even under `typeof`.
    MalGlobalBinding *lexical = mal_poc_global_lexical(vm, name, site, &key);
    if (lexical != nullptr) return mal_poc_global_lexical_read(vm, lexical, key);
    key = mal_poc_name_key(vm, name, &site->key);
    if (key == 0) return MAL_VALUE_UNDEFINED;

    MalKey property = {.kind = MAL_KEY_STRING, .value = key};
    MalTableEntry *row = mal_poc_note_global_data(vm, global, property, mal_poc_cache(site), false);
    if (row != nullptr) {
#if !MAL_REALMS
        // A lexical declaration cannot shadow a non-configurable own property.
        u64 mutable = (u64) (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE)
            << MAL_TABLE_FLAGS_SHIFT;
        if (!typeof_read && !(row->key & mutable)) site->constant = row->payload.value;
#endif
        return row->payload.value;
    }
#if MAL_REALMS
    if (vm->current_realm->context)
        return mal_poc_load_context_global(vm, global, property, name, typeof_read);
#endif

    // Only a missing binding throws; one whose value is undefined reads as undefined.
    if (!mal_vm_has_property(vm, global, property)) {
        if (!typeof_read && vm->completion.kind != MAL_COMPLETION_THROW)
            mal_poc_throw_not_defined(vm, name);
        return MAL_VALUE_UNDEFINED;
    }
    MalValue value = MAL_VALUE_UNDEFINED;
    mal_vm_get_property(vm, global, property, &value);
    return value;
}

MalValue mal_poc_global(MalVm *vm, const MalPocName *name, MalPocSite *site) {
    MAL_POC_HELPER_SCOPE(vm, global);
#if !MAL_REALMS
    // A cached value without a global-object guard is valid only in a single realm.
    if (site->constant != 0) return MAL_OPERATION_RESULT(site->constant);
#endif
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    MalTableEntry *row = mal_poc_global_data_row(global, mal_poc_cache(site));
    if (row != nullptr) return MAL_OPERATION_RESULT(row->payload.value);
    return MAL_OPERATION_RESULT(mal_poc_load_global_slow(vm, global, name, site, false));
}

MalValue mal_poc_global_typeof(MalVm *vm, const MalPocName *name, MalPocSite *site) {
    MAL_POC_HELPER_SCOPE(vm, globalTypeof);
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    MalTableEntry *row = mal_poc_global_data_row(global, mal_poc_cache(site));
    if (row != nullptr) return MAL_OPERATION_RESULT(row->payload.value);
    return MAL_OPERATION_RESULT(mal_poc_load_global_slow(vm, global, name, site, true));
}

static __attribute__((noinline)) void mal_poc_store_global_slow(
    MalVm *vm, MalValue global, const MalPocName *name, MalPocSite *site, MalValue value, bool strict
) {
    MalValue key;
    MalGlobalBinding *lexical = mal_poc_global_lexical(vm, name, site, &key);
    if (lexical != nullptr) {
        mal_poc_global_lexical_assign(vm, lexical, key, value);
        return;
    }
    key = mal_poc_name_key(vm, name, &site->key);
    if (key == 0) return;

    MalKey property = {.kind = MAL_KEY_STRING, .value = key};
    MalTableEntry *row = mal_poc_note_global_data(vm, global, property, mal_poc_cache(site), true);
    if (row != nullptr) {
        mal_vm_object_store_data_hit(vm, mal_value_to_object(global), &row->payload.value, value);
        return;
    }
    // A strict assignment never creates a global: the binding must exist at the store.
#if MAL_REALMS
    if (strict && vm->current_realm->context) {
        bool found = mal_proxy_traps.find_binding(vm, mal_value_to_proxy_object(global), property);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        if (!found) {
            mal_poc_throw_not_defined(vm, name);
            return;
        }
    } else
#endif
    if (strict && !mal_vm_has_property(vm, global, property)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) mal_poc_throw_not_defined(vm, name);
        return;
    }
    mal_vm_op_store_property(vm, global, key, value, strict);
}

void mal_poc_set_global(MalVm *vm, const MalPocName *name, MalPocSite *site, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, setGlobal, value);
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    if (mal_poc_try_store_global_data(vm, global, mal_poc_cache(site), value)) return;
    mal_poc_store_global_slow(vm, global, name, site, value, true);
}

void mal_poc_set_global_sloppy(MalVm *vm, const MalPocName *name, MalPocSite *site, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, setGlobalSloppy, value);
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    if (mal_poc_try_store_global_data(vm, global, mal_poc_cache(site), value)) return;
    mal_poc_store_global_slow(vm, global, name, site, value, false);
}

// Stands for an array of which only the length is read. The collector skips static values.
#define MAL_POC_COUNT ((u64) MAL_POC_COUNT_HIGH << 32)
static_assert((MAL_POC_COUNT & MAL_VALUE_CLASS_MASK) == MAL_VALUE_STATIC, "mal_poc.h count");

static bool mal_poc_is_count(MalValue value) {
    return (value & ~(MalValue) UINT32_MAX) == MAL_POC_COUNT;
}

// A name that the chain of a primitive, an array or another built-in lacks, such as
// `type` on whatever a syntax tree holds. No site can cache that for a chain of tables.
static __attribute__((noinline)) MalValue mal_poc_get_from_builtin(
    MalVm *vm, MalValue object, MalValue key, MalInlineCache *cache
) {
    // Proxies have already taken their own path. A dictionary function can
    // shadow the chain without a shape transition, so it cannot use this proof.
    const MalObject *function = mal_value_is_callable(object) ? mal_value_to_object(object) : nullptr;
    if (function != nullptr && mal_object_has_public_overflow(function)) function = nullptr;
    if (function != nullptr && vm->property_stub != nullptr) {
        const MalPropertyStubEntry *row = &vm->property_stub[mal_stub_hash(mal_object_shape(function), key)];
        if (row->function_chain && mal_vm_stub_answer(vm, function, key, row) == MAL_STUB_ABSENT)
            return MAL_VALUE_UNDEFINED;
    }
    MalRootSpan span;
    mal_gc_root(&span, &object, 1);
    MalValue value = mal_vm_op_load_property_ic(vm, object, key, cache);
    if (mal_value_is_undefined(value) && vm->completion.kind != MAL_COMPLETION_THROW) {
        if (function != nullptr) {
            mal_vm_stub_note(vm, function, key);
        } else {
            mal_vm_builtin_chain_note_missing(vm, object, key);
        }
    }
    mal_gc_unroot(&span);
    return value;
}

static __attribute__((noinline)) MalValue mal_poc_get_from_proxy(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    MalValue text = mal_poc_name_key(vm, name, &site->key);
    MalValue value = MAL_VALUE_UNDEFINED;
    MalKey key;
    if (text == 0 || !mal_vm_value_to_property_key(vm, text, &key)) return value;
    bool found = mal_proxy_traps.get(vm, mal_value_to_proxy_object(object), key, object, &value);
    return found ? value : MAL_VALUE_UNDEFINED;
}

static MalValue mal_poc_private_member(MalVm *vm, MalValue object, MalValue key, bool write);

/* Whether the cache of a site can have the private field `key` of `object`, which then is ordinary. */
static bool mal_poc_keeps_private_field(const MalObject *object, MalValue key, bool stores) {
    if (object->header.type != MAL_HEAP_OBJECT) return false;
    const MalShape *shape = mal_object_shape(object);
    const i32 index = mal_shape_find(shape, mal_key_from_value(key), MAL_SHAPE_FIND_LOAD_IC);
    return index >= 0 && (!stores || shape->props[index].attrs == MAL_PROPERTY_WRITABLE);
}

/* The loaded field of `own` as the site's row, once its cache has that. */
static void mal_poc_note_loaded_cache(MalPocSite *site, uptr loaded) {
    mal_poc_note_cached_field(site);
    // The cache has the shape alone. Without the other bits the site would take the long way to
    // an object that other code depends on, or that has a record, for as long as it exists.
    if (site->own_shape == (loaded & ~MAL_OBJECT_STATE_BITS)) site->own_shape = loaded;
}

static __attribute__((noinline)) MalValue mal_poc_get_private(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    const MalValue key = mal_poc_name_key(vm, name, &site->key);
    if (key == 0) return MAL_VALUE_UNDEFINED;
    if (!mal_value_is_object(object) ||
        !mal_poc_keeps_private_field(mal_value_to_object(object), key, false))
        return mal_poc_private_member(vm, object, key, false);
    const uptr loaded = mal_poc_site_word(mal_value_to_object(object));
    const MalValue value = mal_vm_op_load_property_ic(vm, object, key, mal_poc_cache(site));
    mal_poc_note_loaded_cache(site, loaded);
    return value;
}

static __attribute__((noinline)) MalValue mal_poc_get_slow(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    if (__builtin_expect(mal_poc_is_private_name(name), 0))
        MAL_TAIL_RETURN mal_poc_get_private(vm, object, name, site);
    if (mal_poc_is_count(object)) return mal_value_from_u32((u32) object);
    if (mal_value_is_proxy_object(object)) return mal_poc_get_from_proxy(vm, object, name, site);
    MalInlineCache *cache = mal_poc_cache(site);
    if (cache->mode == MAL_IC_MODE_GLOBAL_DATA) *cache = (MalInlineCache) {0};
    const MalObject *own = mal_vm_as_object(object);
    MalValue value;
    if (cache->mode == MAL_IC_MODE_OWN_GETTER &&
        mal_vm_getter_row_try_load(vm, object, cache->key, cache, &value)) return value;
    MalStaticPropertyProbeResult result =
        mal_vm_property_try_load_static_remaining(vm, object, own, cache);
    if (result.hit) return result.value;
    MalValue key = mal_poc_name_key(vm, name, &site->key);
    if (key == 0) return MAL_VALUE_UNDEFINED;
    MalTableEntry *row = mal_poc_note_global_data(vm, object, mal_key_from_value(key), cache, false);
    if (row != nullptr) return row->payload.value;
    if (own == nullptr || own->header.type != MAL_HEAP_OBJECT) {
        if (mal_value_is_module_namespace_object(object) && mal_vm_note_export(object, key, cache) &&
            mal_vm_export_row_try_load(vm, object, cache, &value)) return value;
        return mal_poc_get_from_builtin(vm, object, key, cache);
    }
    uptr loaded = mal_poc_site_word(own);
    value = mal_vm_op_load_property_ic(vm, object, key, cache);
    mal_poc_note_loaded_cache(site, loaded);
    return value;
}

/*
 * What follows answers a read from what the site or the isolate knows. Every function
 * leaves for the next one through a tail call, so an answer sets up no frame.
 */

static __attribute__((noinline)) MalValue mal_poc_get_from_iterator(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    if (mal_vm_builtin_chain_missing(vm, object, site->key)) return MAL_VALUE_UNDEFINED;
    return mal_poc_get_slow(vm, object, name, site);
}

/** A receiver that isn't an ordinary object: a syntax tree's strings and arrays lack most names. */
static __attribute__((noinline)) MalValue mal_poc_get_lacking(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    if (__builtin_expect(mal_poc_is_private_name(name), 0))
        MAL_TAIL_RETURN mal_poc_get_private(vm, object, name, site);
    // Only an iterator's prototype takes a call to find.
    if (mal_value_is_heap_type(object, MAL_HEAP_ITERATOR_OBJECT))
        MAL_TAIL_RETURN mal_poc_get_from_iterator(vm, object, name, site);
    if (mal_vm_builtin_chain_missing(vm, object, site->key)) return MAL_VALUE_UNDEFINED;
    MAL_TAIL_RETURN mal_poc_get_slow(vm, object, name, site);
}

/** The getter that the isolate's rows hold for an ordinary object, called apart from their other answers. */
static __attribute__((noinline)) MalValue mal_poc_get_shared_getter(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    MalValue getter;
    if (mal_vm_inherited_getter_stub_row(vm, object, site->key, &getter) != nullptr)
        return mal_poc_call_script(vm, getter, object, nullptr, 0);
    return mal_poc_get_slow(vm, object, name, site);
}

/**
 * The isolate's rows for a layout that the site holds none for. A site that can still take
 * the layout in goes on to do so, since its own rows answer sooner. That leaves own fields of a
 * site with too many layouts, and inherited and missing names, for which a site has one row.
 */
static __attribute__((noinline)) MalValue mal_poc_get_shared(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    const MalObject *own = (const MalObject *) mal_value_to_heap(object);
    if (own->header.type != MAL_HEAP_OBJECT) MAL_TAIL_RETURN mal_poc_get_lacking(vm, object, name, site);
    const MalInlineCache *cache = mal_poc_cache(site);
    const MalValue key = site->key;
    const MalShape *shape = mal_object_shape(own);
    if (cache->mode == MAL_IC_MODE_SHAPE) {
        // An empty site fills first.
        if (cache->shape == nullptr) MAL_TAIL_RETURN mal_poc_get_slow(vm, object, name, site);
        if (cache->megamorphic && vm->property_stub != nullptr) {
            const MalPropertyStubEntry *entry = &vm->property_stub[mal_stub_hash(shape, key)];
            if (entry->shape == shape && entry->key == key) {
                MAL_PERF_COUNT(ic_load_mega_hits);
                mal_poc_note_loaded_field(site, own, entry->slot);
                return mal_object_field_load_shaped(own, entry->slot);
            }
        }
    }
    if (vm->inherited_property_stub == nullptr || mal_object_has_public_overflow(own))
        MAL_TAIL_RETURN mal_poc_get_slow(vm, object, name, site);
    const MalObject *prototype = mal_object_prototype(own);
    const MalInlineCache *row =
        &vm->inherited_property_stub[mal_inherited_stub_hash(shape, prototype, key)];
    for (int way = 0; way < 2; way++, row += MAL_INHERITED_STUB_CACHE_SET_COUNT) {
        // A row without a count holds only for an epoch, which is not checked here.
        if (row->key != key || row->shape != shape || row->proto_object[0] != prototype ||
            row->poly_count == 0) continue;
        if (row->mode == MAL_IC_MODE_INHERITED_VALUE && row->receiver_type == MAL_HEAP_OBJECT) {
            mal_perf_ic_load_inherited_hit();
            return row->value;
        }
        if (row->mode == MAL_IC_MODE_MISSING && row->receiver_type == MAL_IC_MISSING_EXACT_CHAIN) {
            MAL_PERF_COUNT(ic_load_missing_hits);
            return MAL_VALUE_UNDEFINED;
        }
        if (row->mode == MAL_IC_MODE_INHERITED_GETTER && row->receiver_type == MAL_HEAP_OBJECT &&
            mal_value_is_function_object(row->value))
            MAL_TAIL_RETURN mal_poc_get_shared_getter(vm, object, name, site);
    }
    MAL_TAIL_RETURN mal_poc_get_slow(vm, object, name, site);
}

/**
 * What a site's row for arrays of one layout says of an array of another, which a named
 * property gives it. The isolate keeps rows for ordinary objects only.
 */
static __attribute__((noinline)) MalValue mal_poc_get_array_method(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    const MalInlineCache *cache = mal_poc_cache(site);
    if (!mal_value_is_array_object(object)) {
        if (mal_value_is_object(object)) MAL_TAIL_RETURN mal_poc_get_shared(vm, object, name, site);
        MAL_TAIL_RETURN mal_poc_get_lacking(vm, object, name, site);
    }
    // An array's `length` never comes from its prototype, so no row is for that name.
    const MalObject *own = (const MalObject *) mal_value_to_heap(object);
    const MalObject *prototype = cache->poly_count > 0 ? cache->proto_object[0]
        : mal_vm_watched_row_current(vm, cache->watched_epoch) ? cache->obj : nullptr;
    if (prototype != nullptr && mal_object_prototype(own) == prototype &&
        !mal_object_has_public_overflow(own) &&
        mal_shape_find(mal_object_shape(own), mal_key_from_value(cache->key), MAL_SHAPE_FIND_LOAD_IC) < 0)
        return cache->value;
    return mal_poc_get_lacking(vm, object, name, site);
}

/** A native getter that the site's row still holds for, such as `headers` of a request. */
static __attribute__((noinline)) MalValue mal_poc_get_native(MalVm *vm, MalValue object, MalPocSite *site) {
    const MalInlineCache *cache = mal_poc_cache(site);
    MalValue value = MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, &object, 1);
    (void) mal_vm_getter_row_try_load(vm, object, cache->key, cache, &value);
    mal_gc_unroot(&span);
    return value;
}

static __attribute__((noinline)) MalValue mal_poc_get_inherited_other(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    MalInlineCache *cache = mal_poc_cache(site);
    MalValue getter;
    bool held = mal_vm_inherited_accessor_row_holds(object, cache->key, cache, &getter);
    const bool view = mal_value_is_heap_type(object, MAL_HEAP_TYPED_ARRAY_OBJECT);
    if (!held && view &&
        mal_vm_is_intrinsic(vm, cache->proto_object[1], MAL_INTRINSIC_TYPED_ARRAY_PROTOTYPE) &&
        mal_vm_has_intrinsic_chain(vm, (const MalTypedArrayObject *) mal_value_to_heap(object))) {
        // The kinds share their accessors, such as `buffer`, so the row of one goes for all.
        getter = cache->value;
        held = true;
    }
    if (held && (view || mal_value_is_function_object(getter)))
        return mal_poc_call_script(vm, getter, object, nullptr, 0);
    if (held) return mal_poc_get_native(vm, object, site);
    if (!view && mal_value_is_object(object))
        return mal_poc_get_shared(vm, object, name, site);
    return mal_poc_get_slow(vm, object, name, site);
}

// Out of line, since a getter's call would give every other read a frame to set up. The
// generated caller publishes its roots before this helper can run a getter.
static __attribute__((noinline)) MalValue mal_poc_get_inherited(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    const MalInlineCache *cache = mal_poc_cache(site);
    const MalObject *own = mal_vm_as_object(object);
    // Only ordinary objects are compact, and none of them has a property outside its shape.
    if (own == nullptr || own->storage_kind != MAL_OBJECT_COMPACT || mal_object_shape(own) != cache->shape ||
        mal_object_prototype(own) != cache->proto_object[0])
        MAL_TAIL_RETURN mal_poc_get_inherited_other(vm, object, name, site);
    // A getter of a private field left the field's slot.
    if (cache->slot != MAL_IC_VALUE_SLOT) return mal_object_field_load_shaped(own, cache->slot);
    return mal_poc_call_script(vm, cache->value, object, nullptr, 0);
}

static __attribute__((noinline)) MalValue mal_poc_get_missing_other(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    const MalInlineCache *cache = mal_poc_cache(site);
    if (mal_vm_missing_row_needs_epoch(cache) ||
        !mal_vm_missing_row_matches(mal_value_to_object(object), cache))
        return mal_poc_get_shared(vm, object, name, site);
    MAL_PERF_COUNT(ic_load_missing_hits);
    return MAL_VALUE_UNDEFINED;
}

static __attribute__((noinline)) MalValue mal_poc_get_missing(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    const MalInlineCache *cache = mal_poc_cache(site);
    const MalObject *own = mal_vm_as_object(object);
    if (own == nullptr) {
        if (cache->receiver_type == MAL_IC_MISSING_TRACKED_RECEIVER && mal_value_is_object(object) &&
            mal_vm_missing_row_matches(mal_value_to_object(object), cache)) {
            MAL_PERF_COUNT(ic_load_missing_hits);
            return MAL_VALUE_UNDEFINED;
        }
        MAL_TAIL_RETURN mal_poc_get_lacking(vm, object, name, site);
    }
    // A chain that ends in Object.prototype has a table, so its row names the first prototype.
    if (own->storage_kind == MAL_OBJECT_COMPACT && cache->receiver_type == MAL_IC_MISSING_EXACT_CHAIN &&
        cache->poly_count > 0 && mal_object_prototype(own) == cache->exact_missing.prototype) {
        const MalShape *shape = mal_object_shape(own);
        if (shape == cache->shape || shape == cache->exact_missing.shapes[0] ||
            shape == cache->exact_missing.shapes[1]) {
            MAL_PERF_COUNT(ic_load_missing_hits);
            return MAL_VALUE_UNDEFINED;
        }
    }
    MAL_TAIL_RETURN mal_poc_get_missing_other(vm, object, name, site);
}

static __attribute__((noinline)) MalValue mal_poc_get_own_table(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    const bool callable = (object & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE;
    const MalObject *own = callable ? (const MalObject *) mal_value_to_heap(object)
                                    : mal_vm_as_object(object);
    MalValue out;
    if (own != nullptr && mal_vm_own_table_row_try_load(own, mal_poc_cache(site), true, &out)) return out;
    return mal_poc_get_lacking(vm, object, name, site);
}

static __attribute__((noinline)) const MalPocGetterRecipe *mal_poc_getter_recipe(const MalFunctionObject *getter) {
    i32 index = mal_function_object_function_index(getter);
    if (index <= 0 || index > program_row_count) return nullptr;
    const MalPocDefinition *row = definition_rows[index];
    if (row->attachment_bytes < (i32) sizeof(MalPocGetterRecipe) ||
        (row->flags & MAL_POC_DEFINITION_WORKER_ENTRY)) return nullptr;
    const char *attachment = mal_poc_row_attachment(row, mal_poc_launched_row(index));
    return *attachment == MAL_POC_ATTACHED_GETTER_RECIPE
        ? (const MalPocGetterRecipe *) attachment : nullptr;
}

/** An accessor of the object itself, such as `enabled` of a logger function. */
static __attribute__((noinline)) MalValue mal_poc_get_own_getter(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    const MalInlineCache *cache = mal_poc_cache(site);
    const MalObject *own = mal_vm_as_own_slot_object(object);
    MalValue getter;
    if (own == nullptr) MAL_TAIL_RETURN mal_poc_get_slow(vm, object, name, site);
    if (cache->mode == MAL_IC_MODE_OWN_ACCESSOR_SLOT) {
        u32 slot;
        if (!mal_ic_own_accessor_slot(own, cache, cache->key, &slot))
            MAL_TAIL_RETURN mal_poc_get_slow(vm, object, name, site);
        MalValue value;
        if (mal_object_accessor_value(mal_object_field_load_shaped(own, slot), &value)) return value;
        getter = mal_object_shaped_accessors(own, slot).getter;
        if (mal_value_is_undefined(getter)) return MAL_VALUE_UNDEFINED;
    } else if (!mal_ic_table_row_admits(own, cache) || mal_object_overflow(own) == nullptr ||
               !mal_property_read_getter_hint(mal_object_overflow(own), cache->entry, cache->key, &getter)) {
        MAL_TAIL_RETURN mal_poc_get_slow(vm, object, name, site);
    }
    if (!mal_value_is_function_object(getter)) MAL_TAIL_RETURN mal_poc_get_slow(vm, object, name, site);
    MAL_PERF_COUNT(ic_load_own_getter_hits);
    return mal_poc_call_script(vm, getter, object, nullptr, 0);
}

/**
 * How often a site answers for a typed array that isn't its row's. Compiled loops read the
 * row, but to fill it costs far more than an answer from here.
 */
#define MAL_POC_VIEW_PATIENCE UINT8_MAX

/** `length` of a site that has a row for a string, an array or a typed array. */
static __attribute__((noinline)) MalValue mal_poc_get_length(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    MalInlineCache *cache = mal_poc_cache(site);
    if (mal_value_is_string(object)) {
        mal_perf_ic_load_string_length_hit();
        return mal_value_from_i32((i32) mal_value_to_string(object)->length);
    }
    if (mal_value_is_heap_type(object, MAL_HEAP_ARRAY_OBJECT)) {
        mal_perf_ic_load_array_length_hit();
        return mal_value_from_u32(((const MalArrayObject *) mal_value_to_heap(object))->length);
    }
    if (mal_value_is_heap_type(object, MAL_HEAP_TYPED_ARRAY_OBJECT)) {
        const MalTypedArrayObject *array = (const MalTypedArrayObject *) mal_value_to_heap(object);
        const bool held = cache->mode == MAL_IC_MODE_TYPED_ARRAY_LENGTH &&
            mal_object_shape(&array->object) == cache->shape && !mal_object_has_public_overflow(&array->object) &&
            mal_object_prototype(&array->object) == cache->proto_object[0];
        if (held || (mal_vm_has_intrinsic_chain(vm, array) &&
                     (u8) cache->poly_data[0]++ < MAL_POC_VIEW_PATIENCE))
            return mal_value_from_u32(mal_vm_typed_array_length(array));
    }
    MAL_TAIL_RETURN mal_poc_get_lacking(vm, object, name, site);
}

static __attribute__((noinline)) MalValue mal_poc_get_byte_length(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    u32 length;
    if (mal_vm_admit_byte_length(vm, object, &length)) {
        MAL_PERF_COUNT(ic_load_byte_length_hits);
        return mal_value_from_u32(length);
    }
    return mal_poc_get_lacking(vm, object, name, site);
}

static __attribute__((noinline)) MalValue mal_poc_get_size(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    usize size;
    if (mal_vm_admit_collection_size(vm, object, &size)) return mal_value_from_i32((i32) size);
    return mal_poc_get_lacking(vm, object, name, site);
}

static __attribute__((noinline)) MalValue mal_poc_get_other(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    MalInlineCache *cache = mal_poc_cache(site);
    MalValue out;
    switch (cache->mode) {
        case MAL_IC_MODE_OWN_GETTER:
        case MAL_IC_MODE_OWN_ACCESSOR_SLOT:
            MAL_TAIL_RETURN mal_poc_get_own_getter(vm, object, name, site);
        case MAL_IC_MODE_OWN_TABLE:
            MAL_TAIL_RETURN mal_poc_get_own_table(vm, object, name, site);
        case MAL_IC_MODE_STRING_LENGTH:
        case MAL_IC_MODE_ARRAY_LENGTH:
        case MAL_IC_MODE_TYPED_ARRAY_LENGTH:
            MAL_TAIL_RETURN mal_poc_get_length(vm, object, name, site);
        case MAL_IC_MODE_TYPED_ARRAY_BYTE_LENGTH:
        case MAL_IC_MODE_ARRAY_BUFFER_BYTE_LENGTH:
        case MAL_IC_MODE_DATA_VIEW_BYTE_LENGTH:
            MAL_TAIL_RETURN mal_poc_get_byte_length(vm, object, name, site);
        case MAL_IC_MODE_COLLECTION_SIZE:
            MAL_TAIL_RETURN mal_poc_get_size(vm, object, name, site);
        case MAL_IC_MODE_PRIMITIVE_VALUE:
            if (mal_vm_primitive_value_row_try_load(vm, object, cache, &out)) return out;
            break;
        case MAL_IC_MODE_WATCHED_VALUE:
            if (mal_vm_watched_own_value_try_load_static(vm, object, cache, &out)) return out;
            break;
        case MAL_IC_MODE_FUNCTION_METADATA:
            if (mal_vm_function_metadata_try_load(object, cache, &out)) return out;
            break;
        case MAL_IC_MODE_EXPORT:
            if (mal_vm_export_row_try_load(vm, object, cache, &out)) return out;
            break;
        case MAL_IC_MODE_GLOBAL_DATA: {
            MalTableEntry *row = mal_poc_global_data_row(object, cache);
            if (row != nullptr) return row->payload.value;
            // Its key is the receiver, so nothing else can ask with it.
            MAL_TAIL_RETURN mal_poc_get_slow(vm, object, name, site);
        }
        default:
            break;
    }
    MAL_TAIL_RETURN mal_poc_get_lacking(vm, object, name, site);
}

/**
 * A site whose row isn't for own fields. Nearly all such rows are for a name on the prototype
 * chain or one that is nowhere, so those are told apart before the others' jump table.
 */
static __attribute__((noinline)) MalValue mal_poc_get_inheriting(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site
) {
    const MalInlineCache *cache = mal_poc_cache(site);
    MalValue out;
    if (cache->mode == MAL_IC_MODE_INHERITED_VALUE) {
        if (mal_vm_inherited_value_row_try_load(vm, object, cache, &out)) return out;
        if (cache->receiver_type == MAL_HEAP_ARRAY_OBJECT)
            MAL_TAIL_RETURN mal_poc_get_array_method(vm, object, name, site);
        if (mal_value_is_object(object)) MAL_TAIL_RETURN mal_poc_get_shared(vm, object, name, site);
        MAL_TAIL_RETURN mal_poc_get_lacking(vm, object, name, site);
    }
    if (cache->mode == MAL_IC_MODE_INHERITED_GETTER)
        MAL_TAIL_RETURN mal_poc_get_inherited(vm, object, name, site);
    if (cache->mode == MAL_IC_MODE_MISSING)
        MAL_TAIL_RETURN mal_poc_get_missing(vm, object, name, site);
    MAL_TAIL_RETURN mal_poc_get_other(vm, object, name, site);
}

MalValue mal_poc_get_in_runtime(MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site) {
    MAL_POC_HELPER_VALUES(vm, getNamed, object);
    const MalInlineCache *cache = mal_poc_cache(site);
    if (__builtin_expect(cache->mode != MAL_IC_MODE_SHAPE, 0))
        MAL_SCOPED_TAIL_RETURN(mal_poc_get_inheriting(vm, object, name, site));
    if (__builtin_expect(!mal_value_is_object(object), 0))
        MAL_SCOPED_TAIL_RETURN(mal_poc_get_lacking(vm, object, name, site));
    const MalObject *own = (const MalObject *) mal_value_to_heap(object);
    const MalShape *shape = mal_object_shape(own);
    u32 slot = cache->slot;
    if (shape != cache->shape) {
        for (u32 row = 0; row < cache->poly_count; row++) {
            if (shape != cache->poly_shape[row]) continue;
            MAL_PERF_COUNT(ic_load_poly_hits);
            slot = mal_ic_poly_slot(cache, row);
            goto found;
        }
        if (!mal_shape_slot_holds_data_key(shape, slot, cache->key))
            MAL_SCOPED_TAIL_RETURN(mal_poc_get_shared(vm, object, name, site));
        MAL_PERF_COUNT(ic_load_slot_key_hits);
    } else mal_perf_ic_load_mono_hit();
found:
#if MAL_PERF_STATS
    if ((object & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE) MAL_PERF_COUNT(ic_load_callable_shape_hits);
#endif
    // Compact storage says that the object is an ordinary one, a pattern or a callable.
    if (__builtin_expect(own->storage_kind == MAL_OBJECT_COMPACT, 1)) {
        mal_poc_note_loaded_field(site, own, slot);
        return MAL_OPERATION_RESULT(((const MalValue *) own)[site->own_field]);
    }
    if (!mal_vm_has_own_slots(object)) MAL_SCOPED_TAIL_RETURN(mal_poc_get_slow(vm, object, name, site));
    mal_poc_note_loaded_field(site, own, slot);
    return MAL_OPERATION_RESULT(mal_object_field_load_shaped(own, slot));
}

/* Whether all that changes a property of `object` tells who watches it. */
static bool mal_poc_tells_changes(const MalObject *object) {
    switch (object->header.type) {
    case MAL_HEAP_FUNCTION_OBJECT:
    case MAL_HEAP_NATIVE_FUNCTION_OBJECT:
        return true;
    case MAL_HEAP_OBJECT:
        return !object->is_arguments && !mal_object_is_process_environment(object);
    default:
        return false;
    }
}

/* An exact read that the site keeps must lose it on a forwarded source's writes too. */
static bool mal_poc_fixed_accessor(MalObject *holder, MalKey key, MalValue value, MalValue *guard) {
    const MalShape *shape = mal_object_shape(holder);
    i32 index = mal_shape_find(shape, key, MAL_SHAPE_FIND_GET_OWN);
    if (index < 0) return false;
    const MalShapeProp *property = &shape->props[index];
    MalValue field = mal_object_field_load_shaped(holder, property->slot);
    MalValue current;
    if (!mal_object_accessor_value(field, &current) || current != value) return false;
    const MalShapedAccessors *pair = (const MalShapedAccessors *) mal_value_to_heap(field);
    if (pair->kind == MAL_ACCESSOR_SLOT) {
        MalObject *source = mal_value_to_object(pair->accessors.setter);
        if (mal_object_kept_slots(source) != 0) return false;
        mal_object_watch_own_data(source, guard);
    }
    return true;
}

static MAL_RARELY_RUN void mal_poc_learn_fixed(
    MalValue object, MalValue value, MalPocSite *site, const void *entry
) {
    MalPocSite *row = site + 1;
    MalValue *fixed = (MalValue *) row->cache;
    row->own_field++;
    mal_object_unwatch_own_data(fixed);
    fixed[0] = 0;
    if (!mal_value_is_object(object) || !mal_value_is_string(site->key)) return;
#if MAL_REALMS
    assert(entry == nullptr);
#else
    if (entry != nullptr && (!mal_value_is_function_object(value) ||
            mal_value_to_function_object(value)->negated_call_entry + (uptr) entry != 0)) return;
#endif
    MalObject *own = mal_value_to_object(object);
    // To watch an object takes its slots away, which other code reads without a test.
    if (mal_object_kept_slots(own) != 0) return;
    const MalKey key = {.kind = MAL_KEY_STRING, .value = site->key};
    MalObject *holder = own;
    for (; holder != nullptr; holder = mal_object_prototype(holder)) {
        if (!mal_poc_tells_changes(holder)) return;
        const MalPropertyLookup found = mal_object_get_own(holder, key);
        if (!found.present) continue;
        if (found.desc.flags & MAL_PROPERTY_ACCESSOR) {
            if (!mal_poc_fixed_accessor(holder, key, value, fixed)) return;
        } else if (found.desc.value != value) return;
        break;
    }
    if (holder == nullptr && !mal_value_is_undefined(value)) return;
    if (holder != own) mal_object_watch_prototypes(mal_object_prototype(own), fixed);
    mal_object_watch_own_data(own, fixed);
    fixed[1] = value;
    fixed[0] = object;
}

MalValue mal_poc_get_fixed_in_runtime(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, const void *entry
) {
    if (site[1].own_field >= MAL_POC_SITE_FIXED_OBJECTS) return mal_poc_get_in_runtime(vm, object, name, site);
    MalRootSpan root;
    mal_gc_root(&root, &object, 1);
    const MalValue value = mal_poc_get_in_runtime(vm, object, name, site);
    if (vm->completion.kind != MAL_COMPLETION_THROW) mal_poc_learn_fixed(object, value, site, entry);
    mal_gc_unroot(&root);
    return value;
}

/** Calls the setter that the row has for `object`. The caller has rooted what it passes. */
static __attribute__((noinline)) bool mal_poc_set_inherited(
    MalVm *vm, MalValue object, const MalInlineCache *cache, MalValue value
) {
    MalValue setter;
    if (!mal_vm_inherited_accessor_row_holds(object, cache->key, cache, &setter) ||
        !mal_value_is_function_object(setter)) return false;
    mal_poc_call_script(vm, setter, object, &value, 1);
    return true;
}

/* Tries what the row of the site has for `object`. */
static inline __attribute__((always_inline)) bool mal_poc_store_by_row(
    MalVm *vm, MalValue object, MalPocSite *site, MalValue value
) {
    MalInlineCache *cache = mal_poc_cache(site);
    if (cache->mode == MAL_IC_MODE_INHERITED_SETTER && mal_poc_set_inherited(vm, object, cache, value)) return true;
    if (mal_poc_try_store_global_data(vm, object, cache, value)) return true;
    if (cache->mode == MAL_IC_MODE_GLOBAL_DATA) *cache = (MalInlineCache) {0};
    if (mal_vm_property_try_store_static(vm, object, value, cache)) {
        mal_poc_note_cached_field(site);
        return true;
    }
    return false;
}

/** Its callers leave compiled code for it, so a copy in each would only take room. */
static __attribute__((noinline)) void mal_poc_store_named(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, MalValue value, bool strict
) {
    MalInlineCache *cache = mal_poc_cache(site);
    const bool filled = cache->shape != nullptr || cache->mode != MAL_IC_MODE_SHAPE;
    if (filled && mal_poc_store_by_row(vm, object, site, value)) return;
    MalValue key = mal_poc_name_key(vm, name, &site->key);
    if (key == 0) return;
    if (__builtin_expect(mal_poc_is_private_name(name), 0)) {
        if (!mal_value_is_object(object) ||
            !mal_poc_keeps_private_field(mal_value_to_object(object), key, true)) {
            (void) mal_poc_private_member(vm, object, key, true);
            if (vm->completion.kind != MAL_COMPLETION_THROW) mal_vm_op_store_private(vm, object, key, value);
            return;
        }
        mal_vm_op_store_property_ic(vm, object, key, value, true, cache);
        mal_poc_note_cached_field(site);
        return;
    }
    // Overwriting a name of a dictionary leaves the row empty, so every one of them comes here.
    // So does the length of an array.
    if (!filled && (mal_value_is_heap_type(object, MAL_HEAP_OBJECT)
            ? mal_vm_dictionary_try_overwrite(vm, object, key, value, cache)
            : mal_vm_array_try_store_length(vm, object, key, value))) return;
    MalTableEntry *row = mal_poc_note_global_data(vm, object, mal_key_from_value(key), cache, true);
    if (row != nullptr) {
        mal_vm_object_store_data_hit(vm, mal_value_to_object(object), &row->payload.value, value);
        return;
    }
    mal_vm_op_store_property_ic(vm, object, key, value, strict, cache);
    mal_poc_note_cached_field(site);
}

void mal_poc_store_field(MalVm *vm, MalValue object, MalValue *field, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, storeField, object, MAL_VALUE_UNDEFINED, value);
    mal_vm_object_store_data_hit(vm, mal_value_to_object(object), field, value);
}

/** No row answers for the length of an Array, which is how a program empties or cuts one. */
static inline bool mal_poc_store_length(MalVm *vm, MalValue object, const MalPocSite *site, MalValue value) {
    return mal_vm_array_try_store_length(vm, object, site->key, value);
}

void mal_poc_set_in_runtime(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, MalValue value
) {
    MAL_POC_HELPER_VALUES(vm, setNamed, object, value);
    if (mal_poc_store_length(vm, object, site, value)) return;
    mal_poc_store_named(vm, object, name, site, value, true);
}

void mal_poc_set_sloppy_in_runtime(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, MalValue value
) {
    MAL_POC_HELPER_VALUES(vm, setNamedSloppy, object, value);
    if (mal_poc_store_length(vm, object, site, value)) return;
    mal_poc_store_named(vm, object, name, site, value, false);
}

/*
 * Whether the site answers for `key` alone, a symbol, as the site of a name does. It takes only
 * symbols that the isolate keeps for as long as the site. At a second one it turns into a keyed
 * site for good, whose rows name what they are for. Closures of a function called twice share
 * their sites, and so do the turns of a loop over symbols.
 */
static __attribute__((noinline)) bool mal_poc_fixed_symbol_admit_other(MalPocSite *site, MalValue key) {
    if (!mal_value_is_symbol(key)) return false;
    const MalSymbol *symbol = mal_value_to_symbol(key);
    const bool first = site->key == 0;
    if (first && !symbol->shape_resident && !symbol->registered && !symbol->well_known) return false;
    mal_object_unregister_prototype_cache(mal_poc_cache(site));
    *mal_poc_cache(site) = (MalInlineCache) {0};
    site->key = first ? key : MAL_VALUE_NULL;
    return first;
}

static inline bool mal_poc_fixed_symbol_admit(MalPocSite *site, MalValue key) {
    return __builtin_expect(site->key == key, 1) ||
        (site->key != MAL_VALUE_NULL && mal_poc_fixed_symbol_admit_other(site, key));
}

/* The rows of a site for a key that varies. Those of one symbol don't say which one it was. */
static inline MalInlineCache *mal_poc_keyed_cache(MalPocSite *site) {
    MalInlineCache *cache = mal_poc_cache(site);
    if (__builtin_expect(site->key != 0 && site->key != MAL_VALUE_NULL, 0)) {
        mal_object_unregister_prototype_cache(cache);
        *cache = (MalInlineCache) {0};
        site->key = MAL_VALUE_NULL;
    }
    return cache;
}

static MalValue mal_poc_get_symbol_element(
    MalVm *vm, MalValue object, MalValue key, MalPocSite *site
) {
    if (!mal_poc_fixed_symbol_admit(site, key))
        return mal_vm_load_symbol_property(vm, object, key, mal_poc_cache(site));
    // The named path's cold lookup takes the site's initialized key.
    if (mal_poc_cache(site)->mode == MAL_IC_MODE_MISSING)
        return mal_poc_get_missing(vm, object, nullptr, site);
    return mal_poc_get_in_runtime(vm, object, nullptr, site);
}

/* Calls the getter that the shared stub names. It finds the row again, since a tail call
 * needs the parameters of its caller. */
static __attribute__((noinline)) MalValue mal_poc_get_shaped_accessor(
    MalVm *vm, MalValue object, MalValue key, MalPocSite *site
) {
    (void) site;
    const MalObject *own = mal_value_to_object(object);
    const u32 slot = vm->property_stub[mal_stub_hash(mal_object_shape(own), key)].slot;
    MalValue value;
    if (mal_object_accessor_value(mal_object_field_load_shaped(own, slot), &value)) return value;
    const MalValue getter = mal_object_shaped_accessors(own, slot).getter;
    return mal_value_is_callable(getter)
        ? mal_poc_call_script(vm, getter, object, nullptr, 0) : mal_vm_op_load_property(vm, object, key);
}

/* A name on a plain object that the shared stub has no answer for. */
static __attribute__((noinline)) MalValue mal_poc_get_computed(
    MalVm *vm, MalValue object, MalValue key, MalPocSite *site
) {
    MalValue value;
    if (mal_vm_dictionary_try_read(object, key, &value)) return value;
    const MalObject *own = mal_value_to_object(object);
    // Also for an atom, which the text of a single digit is.
    u32 index;
    if (mal_vm_string_try_short_index(mal_value_to_string(key), &index)) {
        if (mal_vm_object_try_read_number(own, index, &value)) return value;
        return mal_vm_op_load_property(vm, object, mal_key_index(index).value);
    }
    MalKey name;
    if (!mal_value_to_string(key)->property_atom && mal_vm_to_property_query(vm, key, &name)) {
        if (name.kind == MAL_KEY_INDEX) {
            if (mal_vm_object_try_read_number(own, mal_key_index_value(name), &value)) return value;
            return mal_vm_op_load_property(vm, object, name.value);
        }
        // A word without an atom, such as the path of a request, mostly names nothing.
        if (name.value == key && mal_vm_plain_objects_lack(own, name))
            return MAL_VALUE_UNDEFINED;
        // The shared stub uses the canonical atom's identity across receivers.
        key = name.value;
        if (vm->property_stub != nullptr) {
            const MalPropertyStubEntry *row = &vm->property_stub[mal_stub_hash(mal_object_shape(own), key)];
            const MalStubAnswer answer = mal_vm_stub_answer(vm, own, key, row);
            if (answer == MAL_STUB_OWN) return mal_object_field_load_shaped(own, row->slot);
            if (answer == MAL_STUB_ABSENT) return MAL_VALUE_UNDEFINED;
            if (row->shape == mal_object_shape(own) && row->key == key + MAL_STUB_ACCESSOR)
                return mal_poc_get_shaped_accessor(vm, object, key, site);
        }
    }
    MalInlineCache *cache = mal_poc_keyed_cache(site);
    const MalString *atom = mal_value_to_string(key);
    if (cache->key != key && atom->property_atom && atom->array_index_impossible) {
        const MalShape *shape = mal_object_shape(own);
        const MalKey query = {.kind = MAL_KEY_STRING, .value = key};
        const i32 slot = mal_shape_find(shape, query, MAL_SHAPE_FIND_LOAD_IC);
        if (slot >= 0) {
            const MalShapeProp *prop = &shape->props[slot];
            // Varying names can use the live shape without replacing the site's single-key row.
            if (!(prop->attrs & MAL_PROPERTY_ACCESSOR)) {
                value = mal_object_field_load_shaped(own, prop->slot);
                if (value != MAL_VALUE_LAZY_ARRAY) {
                    MalPropertyStubEntry *rows = mal_vm_property_stub_cache(vm);
                    mal_vm_stub_fill_own(&rows[mal_stub_hash(shape, key)], shape, key, prop);
                    return value;
                }
            }
        }
    }
    value = mal_vm_indexed_fast_load(vm, object, key, cache);
    if (mal_value_is_undefined(value) && vm->completion.kind != MAL_COMPLETION_THROW)
        mal_vm_stub_note(vm, own, key);
    return value;
}

static __attribute__((noinline)) MalValue mal_poc_get_array_negative(
    MalVm *vm, MalValue object, MalValue key
) {
    if (mal_vm_builtin_chain_missing(vm, object, key)) return MAL_VALUE_UNDEFINED;
    MalValue value = mal_vm_op_load_property(vm, object, key);
    if (mal_value_is_undefined(value) && vm->completion.kind != MAL_COMPLETION_THROW)
        mal_vm_builtin_chain_note_missing(vm, object, key);
    return value;
}

/* A number of a plain object that isn't where such objects have them most, or that it lacks. */
static __attribute__((noinline)) MalValue mal_poc_get_numbered(
    MalVm *vm, MalValue object, MalValue key, MalPocSite *site
) {
    (void) site;
    MalValue value;
    const i32 index = mal_value_to_i32(key);
    if (index >= 0 && mal_vm_object_try_read_number(mal_value_to_object(object), (u32) index, &value)) return value;
    return mal_vm_op_load_property(vm, object, key);
}

static __attribute__((noinline)) MalValue mal_poc_get_other_element(
    MalVm *vm, MalValue object, MalValue key, MalPocSite *site
) {
    if (mal_value_is_symbol(key))
        return mal_poc_get_symbol_element(vm, object, key, site);
    MalArrayObject *array = mal_vm_as_array(object);
    MalValue out;
    u32 spelled;
    if (array != nullptr && (mal_vm_array_try_get_value_index(array, key, &out) ||
        (mal_value_is_string(key) && mal_vm_string_try_short_index(mal_value_to_string(key), &spelled) &&
         mal_vm_array_try_get_proven_index(array, spelled, &out)))) return out;
    if (mal_value_is_int32(key)) {
        i32 index = mal_value_to_i32(key);
        if (array != nullptr && index < 0) return mal_poc_get_array_negative(vm, object, key);
    }
    if (mal_value_is_string(object) && mal_value_is_int32(key)) {
        MalString *string = mal_value_to_string(object);
        i32 index = mal_value_to_i32(key);
        // Only an in-range index is an own String property. Misses can inherit a getter.
        if (index >= 0 && (u32) index < string->length)
            return mal_vm_string_index_value(vm, string, (u32) index);
    }
    // The keyed cache admits stable names. Coercing keys stay on the generic path
    // so converting them and looking up the result happen within the same rooted operation.
    if (mal_value_is_string(key)) {
        if (!mal_value_to_string(key)->array_index_impossible)
            return mal_vm_indexed_fast_load(vm, object, key, mal_poc_keyed_cache(site));
        if (mal_vm_builtin_chain_missing(vm, object, key)) return MAL_VALUE_UNDEFINED;
        MalValue value = mal_vm_indexed_fast_load(vm, object, key, mal_poc_keyed_cache(site));
        if (mal_value_is_undefined(value) && vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_builtin_chain_note_missing(vm, object, key);
        return value;
    }
    return mal_vm_op_load_property(vm, object, key);
}

// The keys of a computed read vary, so it asks the stub before the site's own row. All else
// leaves through a tail call, which spares a hit the frame.
MalValue mal_poc_get_element_in_runtime(MalVm *vm, MalValue object, MalValue key, MalPocSite *site) {
    MAL_POC_HELPER_VALUES(vm, getElement, object, key);
    if (!mal_value_is_heap_type(object, MAL_HEAP_OBJECT))
        MAL_SCOPED_TAIL_RETURN(mal_poc_get_other_element(vm, object, key, site));
    if (!mal_value_is_string(key)) {
        if (mal_value_is_int32(key)) MAL_SCOPED_TAIL_RETURN(mal_poc_get_numbered(vm, object, key, site));
        MAL_SCOPED_TAIL_RETURN(mal_poc_get_other_element(vm, object, key, site));
    }
    const MalPropertyStubEntry *stub = vm->property_stub;
    if (__builtin_expect(stub != nullptr, 1)) {
        const MalObject *own = (const MalObject *) mal_value_to_heap(object);
        const MalPropertyStubEntry *row = &stub[mal_stub_hash(mal_object_shape(own), key)];
        if (row->shape == mal_object_shape(own) && row->key == key) {
            MAL_PERF_COUNT(ic_load_mega_hits);
            return MAL_OPERATION_RESULT(mal_object_field_load_shaped(own, row->slot));
        }
        if (mal_vm_stub_answer(vm, own, key, row) == MAL_STUB_ABSENT) return MAL_VALUE_UNDEFINED;
        if (row->shape == mal_object_shape(own) && row->key == key + MAL_STUB_ACCESSOR)
            MAL_SCOPED_TAIL_RETURN(mal_poc_get_shaped_accessor(vm, object, key, site));
    }
    MAL_SCOPED_TAIL_RETURN(mal_poc_get_computed(vm, object, key, site));
}

/* The enumeration ordinal is only a prediction. A full key comparison at
 * the current receiver's row also admits a different object or shape. */
static inline const MalShapeProp *mal_poc_enumerated_field(
    const MalObject *object, MalValue key, u32 position
) {
    const MalShape *shape = mal_object_shape(object);
    if (position >= shape->inline_count) return nullptr;
    const MalShapeProp *row = &shape->props[position];
    return row->key == key && !(row->attrs & MAL_PROPERTY_ACCESSOR) ? row : nullptr;
}

/* A dictionary's insertion position can differ from its current order after
 * sorting, filtering or deletion. The live row must still name this key. */
static bool mal_poc_enumerated_data(const MalObject *object, MalValue key,
    u32 position, MalValue *out) {
    const MalShapeProp *prop = mal_poc_enumerated_field(object, key, position);
    if (prop != nullptr) {
        *out = mal_object_field_load_shaped(object, prop->slot);
        return *out != MAL_VALUE_LAZY_ARRAY;
    }
    if (mal_object_shape(object)->inline_count != 0 || object->is_arguments) return false;
    MalTable *table = mal_object_overflow(object);
    if (table != nullptr) {
        u8 flags;
        return position < table->entry_count && !table->process_environment &&
            mal_table_named_hint_read(table, (void *) ((uptr) position + 1), key, out, &flags) &&
            !(flags & MAL_PROPERTY_ACCESSOR) && *out != MAL_VALUE_LAZY_ARRAY;
    }
    return false;
}

static MalValue mal_poc_enumeration_cursor_position(MalValue cursor);

MalValue mal_poc_get_enumerated_element(MalVm *vm, MalValue receiver, MalValue key,
    MalValue index, MalValue cursor_mode, MalPocSite *site) {
    MAL_POC_HELPER_VALUES(vm, enumeratedRead, receiver, key, index, cursor_mode);
    // The true marker supplies the private cursor in place of its ordinal.
    if (cursor_mode == MAL_VALUE_TRUE) index = mal_poc_enumeration_cursor_position(index);
    MalValue value;
    if (mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT) && mal_value_is_int32(index)) {
        const MalObject *object = mal_value_to_object(receiver);
        u32 position = (u32) mal_value_to_i32(index);
        if (mal_poc_enumerated_data(object, key, position, &value))
            return MAL_OPERATION_RESULT(value);
    }
    if (site == nullptr) return MAL_OPERATION_RESULT(mal_vm_op_load_property(vm, receiver, key));
    // The site stops trying an ordinal that repeatedly falls through to lookup.
    if (site->enumeration_misses < MAL_POC_ENUMERATION_MISS_LIMIT) site->enumeration_misses++;
    return MAL_OPERATION_RESULT(mal_poc_get_element_in_runtime(vm, receiver, key, site));
}

enum { MAL_POC_TABLE_LIMIT = 4096 };

/* The text and the literal of `data`, or two empty words where they can go. */
static MalValue *mal_poc_table_row(MalValue *tables, u32 capacity, MalValue data) {
    for (u32 at = (u32) ((data * 0x9E3779B97F4A7C15ull) >> 32);; at++) {
        MalValue *row = &tables[2 * (at & (capacity - 1))];
        if (row[0] == data || row[0] == 0) return row;
    }
}

static bool mal_poc_tables_grow(MalPocIsolateState *state) {
    u32 capacity = state->table_capacity == 0 ? 16 : 2 * state->table_capacity;
    MalValue *tables = calloc(2 * (usize) capacity, sizeof *tables);
    if (tables == nullptr) return false;
    for (u32 at = 0; at < 2 * state->table_capacity; at += 2) {
        if (state->tables[at] == 0) continue;
        MalValue *row = mal_poc_table_row(tables, capacity, state->tables[at]);
        row[0] = state->tables[at];
        row[1] = state->tables[at + 1];
    }
    free(state->tables);
    state->tables = tables;
    state->table_capacity = capacity;
    return true;
}

/* The literal of `data` that the isolate keeps from its first use on, or 0 without one. */
static __attribute__((noinline)) MalValue mal_poc_table_kept(MalVm *vm, MalValue data, MalValue key) {
    MalPocIsolateState *state = mal_poc_state_of(vm);
    if (2 * (state->table_count + 1) > state->table_capacity && !mal_poc_tables_grow(state)) return 0;
    MalValue values[2] = {data, key};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    MalValue table = 0;
    const MalString *text = mal_value_to_string(data);
    MalKey atom = {.kind = MAL_KEY_STRING, .value = data};
    // Code that was compiled at run time has a text that can go, after which its address could
    // come to stand for another one. Its atom stays.
    if (text->property_atom || text->header.storage == MAL_HEAP_STORAGE_IMMORTAL ||
        (state->table_count < MAL_POC_TABLE_LIMIT && mal_vm_value_to_property_key(vm, data, &atom))) {
        MalValue *row = mal_poc_table_row(state->tables, state->table_capacity, atom.value);
        table = row[1];
        if (table == 0 && state->table_count < MAL_POC_TABLE_LIMIT) {
            MalValue made = mal_module_data_materialize(vm, atom.value, nullptr, 0);
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                row[0] = atom.value;
                row[1] = table = made;
                state->table_count++;
            }
        }
    }
    mal_gc_unroot(&root);
    return table;
}

/*
 * Code of the program runs when it converts the key, and as a getter that it gave a prototype.
 * That can see the literal, so it gets a new one.
 */
static __attribute__((noinline)) MalValue mal_poc_table_seen(MalVm *vm, MalValue data, MalValue key) {
    MalValue values[2] = {key, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    values[1] = mal_module_data_materialize(vm, data, nullptr, 0);
    MalValue value = vm->completion.kind == MAL_COMPLETION_THROW
        ? MAL_VALUE_UNDEFINED : mal_vm_op_load_property(vm, values[1], values[0]);
    mal_gc_unroot(&root);
    return value;
}

/*
 * The code that asks is the only one with this literal and does nothing else with it. So one
 * literal answers every time, as long as no other code gets to see that it is the same one.
 */
MalValue mal_poc_table_element(MalVm *vm, MalValue data, MalValue key) {
    MAL_POC_HELPER_VALUES(vm, tableElement, data, key);
    const MalPocIsolateState *state = mal_poc_state_of(vm);
    MalValue table = state->tables == nullptr ? 0 : mal_poc_table_row(state->tables, state->table_capacity, data)[1];
    if (table == 0) {
        table = mal_poc_table_kept(vm, data, key);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
        if (table == 0) return MAL_OPERATION_RESULT(mal_poc_table_seen(vm, data, key));
    }
    const MalArrayObject *array = mal_vm_as_array(table);
    if (array != nullptr) {
        MalValue value;
        if (mal_vm_array_try_get_value_index(array, key, &value)) return MAL_OPERATION_RESULT(value);
    } else if (!mal_value_is_object(key)) {
        const MalObject *own = mal_value_to_object(table);
        const MalShape *shape = mal_object_shape(own);
        MalPropertyStubEntry *stub = vm->property_stub;
        MalPropertyStubEntry *row = stub == nullptr ? nullptr : &stub[mal_stub_hash(shape, key)];
        if (row != nullptr && row->shape == shape && row->key == key)
            return MAL_OPERATION_RESULT(mal_object_field_load_shaped(own, row->slot));
        MalKey name;
        if (!mal_vm_to_property_query(vm, key, &name)) return MAL_VALUE_UNDEFINED;
        i32 at = name.kind == MAL_KEY_INDEX ? -1 : mal_shape_find(shape, name, MAL_SHAPE_FIND_GET_OWN);
        if (at >= 0) {
            const MalShapeProp *property = &shape->props[at];
            if (row != nullptr && mal_ic_key_is_stable_string(key)) mal_vm_stub_fill_own(row, shape, key, property);
            return MAL_OPERATION_RESULT(mal_object_field_load_shaped(own, property->slot));
        }
        // Nothing is behind the prototype that every such literal starts out with.
        const MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
        if (!mal_object_get_own(prototype, name).present) return MAL_VALUE_UNDEFINED;
    }
    return MAL_OPERATION_RESULT(mal_poc_table_seen(vm, data, key));
}

MalValue mal_poc_present_element(MalVm *vm, MalValue array, MalValue index, int32_t reads) {
    MAL_POC_HELPER_VALUES(vm, presentElement, array, index, mal_value_from_i32(reads));
    MalValue element;
    if (reads != 0) return MAL_OPERATION_RESULT(mal_vm_op_load_property(vm, array, index));
    if (mal_builtin_array_try_get(vm, array, (u32) mal_ops_number_as_f64(index), &element)) return MAL_OPERATION_RESULT(element);
    return MAL_OPERATION_RESULT(vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : MAL_VALUE_EMPTY);
}

/* The loop counts with int32 values, so a longer array takes the call. */
MalValue mal_poc_array_loop(MalVm *vm, MalValue method, MalValue receiver, MalValue id) {
    MAL_POC_HELPER_VALUES(vm, arrayLoop, method, receiver, id);
    // The compiler only asks for a callback that it knows to be a function.
    if (!mal_value_is_int32(id) ||
        !mal_builtin_array_iteration_eligible(vm, method, receiver, (u32) mal_value_to_i32(id)))
        return MAL_OPERATION_RESULT(mal_value_from_i32(-1));
    u32 length = mal_array_object_length(mal_value_to_array_object(receiver));
    return MAL_OPERATION_RESULT(mal_value_from_i32(length > INT32_MAX ? -1 : (i32) length));
}

MalValue mal_poc_get_registered_element(MalVm *vm, MalValue object, MalValue key, MalPocSite *site) {
    if (mal_ic_key_is_stable_string(key)) return mal_poc_get_element_in_runtime(vm, object, key, site);
    return mal_vm_load_registered_string_property(vm, object, key, mal_poc_keyed_cache(site));
}

static inline void mal_poc_store_element(
    MalVm *vm, MalValue object, MalValue key, MalValue value, bool strict
) {
    MalArrayObject *array = mal_vm_as_array(object);
    if (array != nullptr) {
        u32 index;
        if (mal_vm_int32_index(key, &index) ||
            (mal_value_is_string(key) && mal_vm_string_try_short_index(mal_value_to_string(key), &index))) {
            if (mal_vm_array_try_store_index(array, index, value)) return;
        } else if (mal_vm_array_try_store_number_key(array, key, value)) {
            return;
        }
    }
    if ((mal_value_is_string(key) || mal_value_is_symbol(key)) &&
        mal_value_is_heap_type(object, MAL_HEAP_OBJECT)) {
        mal_vm_op_store_property_named(vm, object, key, value, strict);
        return;
    }
    if (mal_value_is_int32(key) && mal_value_to_i32(key) >= 0 && mal_value_is_heap_type(object, MAL_HEAP_OBJECT) &&
        mal_vm_object_try_store_number(mal_value_to_object(object), (u32) mal_value_to_i32(key), value)) return;
    mal_vm_op_store_property(vm, object, key, value, strict);
}

/* The site keeps the first shape. The tables that all sites share answer for any other one. */
void mal_poc_set_fixed_symbol(
    MalVm *vm, MalValue object, MalValue key, MalValue value, MalPocSite *site, int32_t strict
) {
    MAL_POC_HELPER_VALUES(vm, setFixedSymbol, object, key, value);
    if (!mal_poc_fixed_symbol_admit(site, key)) {
        mal_poc_store_element(vm, object, key, value, strict != 0);
        return;
    }
    const MalInlineCache *cache = mal_poc_cache(site);
    // An unused row has the mode of one for a shape.
    if (cache->mode == MAL_IC_MODE_SHAPE && cache->shape != nullptr &&
        mal_value_is_heap_type(object, MAL_HEAP_OBJECT)) {
        MalObject *own = (MalObject *) mal_value_to_heap(object);
        if (mal_object_shape(own) == cache->shape && !mal_object_is_observed(own))
            mal_vm_object_store_hit(vm, own, cache->slot, value);
        else mal_vm_op_store_property_named(vm, object, key, value, strict != 0);
        return;
    }
    mal_poc_store_named(vm, object, nullptr, site, value, strict != 0);
}

void mal_poc_set_element_in_runtime(MalVm *vm, MalValue object, MalValue key, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, setElement, object, key, value);
    mal_poc_store_element(vm, object, key, value, true);
}

MalValue mal_poc_set_enumerated_element(MalVm *vm, MalValue receiver, MalValue key,
    MalValue index, MalValue value, MalValue strict) {
    MAL_POC_HELPER_VALUES(vm, enumeratedWrite, receiver, key, index, value, strict);
    if (mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT) && mal_value_is_int32(index)) {
        MalObject *object = mal_value_to_object(receiver);
        const MalShapeProp *prop = mal_poc_enumerated_field(object, key, (u32) mal_value_to_i32(index));
        if (prop != nullptr && mal_vm_can_overwrite_data(prop->attrs) &&
            !mal_object_is_observed(object)) {
            mal_vm_object_store_shape_prop(vm, object, prop, value);
            return MAL_OPERATION_RESULT(MAL_VALUE_UNDEFINED);
        }
    }
    mal_poc_store_element(vm, receiver, key, value, strict == MAL_VALUE_TRUE);
    return MAL_OPERATION_RESULT(MAL_VALUE_UNDEFINED);
}

void mal_poc_set_element_sloppy_in_runtime(MalVm *vm, MalValue object, MalValue key, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, setElementSloppy, object, key, value);
    mal_poc_store_element(vm, object, key, value, false);
}

/**
 * Whether a definition on `object` only changes its fields and its shape. A prototype's
 * fields are remembered elsewhere, and an overflow table can have the key as well.
 */
static inline bool mal_poc_defines_in_shape(const MalObject *object) {
    return mal_object_shape(object)->tree_root != nullptr && object->extensible && !mal_object_is_observed(object) &&
        !object->is_arguments &&
        !mal_object_has_public_overflow(object);
}

/** A field with a type stays out of the row, since its stores have to look at that. */
static inline void mal_poc_note_plain_field(MalInlineCache *cache, const MalShape *shape, const MalShapeProp *property) {
    if (!property->typed)
        *cache = (MalInlineCache) {.shape = shape, .slot = property->slot, .mode = MAL_IC_MODE_SHAPE};
}

static bool mal_poc_is_private_key(MalValue key) {
    return mal_value_is_symbol(key) && mal_symbol_is_private(mal_value_to_symbol(key));
}

/** Remembers what defining `key` did to an object that had the shape `before`. */
static void mal_poc_note_define(
    MalVm *vm, MalObject *object, MalShape *before, MalValue key_value, MalInlineCache *cache
) {
    MalKey key;
    MalShape *after = mal_object_shape(object);
    if (!mal_poc_defines_in_shape(object) || !mal_vm_value_to_property_key(vm, key_value, &key) ||
        key.kind == MAL_KEY_INDEX) return;
    // Another definition of a private field throws, so its row only ever adds one.
    const bool is_private = mal_poc_is_private_key(key_value);
    if (key.kind == MAL_KEY_SYMBOL && (!is_private || after == before || mal_object_overflow(object) != nullptr)) return;
    i32 index = mal_shape_find(after, key, MAL_SHAPE_FIND_DEFINE_OWN);
    if (index < 0) return;
    const MalShapeProp *property = &after->props[index];
    if (property->attrs != (is_private ? MAL_PROPERTY_WRITABLE
            : (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE))) return;
    if (after == before) {
        mal_poc_note_plain_field(cache, before, property);
        return;
    }
    MalShapeAppendPlan plan;
    // `mal_vm_op_define_private` does nothing but add the field at the end.
    if (is_private ? after->inline_count != before->inline_count + 1
            : !mal_object_append_plan_init(&plan, before, after, 1)) return;
    *cache = (MalInlineCache) {.shape = before};
    mal_ic_set_transition(cache, after);
}

static void mal_poc_define_field(MalVm *vm, MalValue target, MalValue key, MalValue value) {
    if (mal_poc_is_private_key(key)) mal_vm_op_define_private(vm, target, key, value);
    else mal_vm_op_define_property(vm, target, key, value, true, true, true);
}

MalValue mal_poc_define(MalVm *vm, MalValue target, MalValue key, MalValue value, MalPocSite *site) {
    MAL_POC_HELPER_VALUES(vm, define, target, key, value);
    mal_poc_stress_effect(vm);
    MalInlineCache *cache = mal_poc_cache(site);
    if (!mal_value_is_heap_type(target, MAL_HEAP_OBJECT)) {
        mal_poc_define_field(vm, target, key, value);
        return MAL_VALUE_UNDEFINED;
    }
    MalObject *object = mal_value_to_object(target);
    MalShape *before = mal_object_shape(object);
    if (before == cache->shape && mal_poc_defines_in_shape(object) &&
        (mal_object_overflow(object) == nullptr || !mal_poc_is_private_key(key))) {
        if (cache->mode == MAL_IC_MODE_SHAPE) mal_vm_object_store_hit(vm, object, cache->slot, value);
        else mal_object_append_shaped_field(object, (MalShape *) cache->poly_shape[0], value);
        return MAL_VALUE_UNDEFINED;
    }
    mal_poc_define_field(vm, target, key, value);
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        mal_poc_note_define(vm, object, before, key, cache);
    return MAL_VALUE_UNDEFINED;
}

/* How often a literal learns what its next source makes, after which it keeps plans for several. */
#define MAL_POC_COPY_ATTEMPTS 8
/* How often it does so in all. After that, a source of an unknown shape is copied in full. */
#define MAL_POC_COPY_PLANS UINT8_MAX

/* One literal's plan for the sources of one shape. */
typedef struct MalPocCopyRow {
    const MalPocCopyState *site;
    MalPocCopyPlan plan;
} MalPocCopyRow;

/* The rows come in this many pairs, where the one that was learned last is in front. */
#define MAL_POC_COPY_PAIR_BITS 6

static MalPocCopyRow *mal_poc_copy_pair(
    MalPocCopyRow *rows, const MalPocCopyState *site, const MalShape *source
) {
    const u64 mixed = ((u64) (uptr) source ^ (u64) (uptr) site << 7) * UINT64_C(0x9e3779b97f4a7c15);
    return &rows[2 * (mixed >> (64 - MAL_POC_COPY_PAIR_BITS))];
}

static const MalPocCopyPlan *mal_poc_find_copy_plan(
    MalVm *vm, const MalPocCopyState *site, const MalShape *source
) {
    MalPocCopyRow *rows = mal_poc_state_of(vm)->copy_rows;
    if (rows == nullptr) return nullptr;
    const MalPocCopyRow *pair = mal_poc_copy_pair(rows, site, source);
    for (u32 way = 0; way < 2; way++)
        if (pair[way].plan.source == source && pair[way].site == site) return &pair[way].plan;
    return nullptr;
}

/** Whether the copy of an object has the fields that its shape says and nothing else. */
static inline __attribute__((always_inline)) bool mal_poc_copies_fields(const MalObject *source) {
    return !source->is_arguments && !mal_object_has_public_overflow(source);
}

/* Remembers how the literal made `made` of `source`, if only the shape of that decided it. */
static bool mal_poc_learn_copy(
    const MalObject *source, const MalObject *made, const MalPocLiteral *literal, const MalValue *keys,
    MalPocCopyPlan *plan
) {
    const MalShape *from = mal_object_shape(source);
    MalShape *shape = mal_object_shape(made);
    if (from == nullptr || shape == nullptr || !mal_poc_copies_fields(source) || !mal_poc_copies_fields(made))
        return false;
    // Both keep the same slots, and one that is kept for a name without a value holds the marker.
    if (from->tree_root == nullptr || shape->tree_root != from->tree_root) return false;
    if ((usize) shape->slot_end + (usize) literal->count > countof(plan->slots)) return false;
    const u32 kept = from->tree_root->slot_end;
    MalPocCopyPlan next = {
        .source = from, .shape = shape, .copied = (u8) kept, .is_whole = true, .attempts = plan->attempts,
    };
    for (u32 slot = 0; slot < kept; slot++) next.slots[slot] = (u8) slot;
    for (u32 index = 0, names = 0; index < from->inline_count; index++) {
        const MalShapeProp *property = &from->props[index];
        if (!(property->attrs & MAL_PROPERTY_ENUMERABLE) ||
            (mal_value_is_symbol(property->key) && mal_value_to_symbol(property->key)->is_private)) {
            if (property->slot < kept) return false;
            continue;
        }
        if ((property->attrs & MAL_PROPERTY_ACCESSOR) || names == shape->inline_count) return false;
        const MalShapeProp *copied = &shape->props[names++];
        if (copied->key != property->key) return false;
        if (copied->slot < kept) continue;
        if (copied->slot != next.copied) return false;
        next.is_whole &= property->slot == next.copied;
        next.slots[next.copied++] = (u8) property->slot;
    }
    for (i32 index = 0; index < literal->count; index++) {
        i32 found = mal_shape_find(shape, mal_key_from_value(keys[index]), MAL_SHAPE_FIND_DEFINE_OWN);
        if (found < 0) return false;
        next.slots[next.copied + index] = (u8) shape->props[found].slot;
    }
    u32 capacity = shape->slot_end + (u32) literal->room;
    if (capacity > MAL_SHAPE_MAX_INLINE_SLOTS) capacity = MAL_SHAPE_MAX_INLINE_SLOTS;
    next.capacity = (u8) capacity;
    next.size_class = (u16) mal_heap_size_class(sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * capacity);
    next.cell_size = (u16) mal_heap_class_cell_size(next.size_class);
    *plan = next;
    return true;
}

/* The runtime takes how many fields a copy gets besides as a byte. */
static u8 mal_poc_copy_room(const MalPocLiteral *literal) {
    i32 room = literal->count + literal->room;
    return (u8) (room < MAL_SHAPE_MAX_INLINE_SLOTS ? room : MAL_SHAPE_MAX_INLINE_SLOTS);
}

static MAL_RARELY_RUN void mal_poc_learn_one_more_copy(
    MalVm *vm, const MalObject *source, const MalObject *made, const MalPocLiteral *literal, const MalPocCopyState *state
) {
    // Code that came later goes with its functions, and another site can then get the same address.
    if ((uptr) vm - (uptr) state - 1 >= program_layout.block_bytes) return;
    MalPocCopyRow learned = {.site = state};
    if (!mal_poc_learn_copy(source, made, literal, state->keys, &learned.plan)) return;
    MalPocIsolateState *isolate = mal_poc_state_of(vm);
    if (isolate->copy_rows == nullptr) {
        isolate->copy_rows = calloc((usize) 2 << MAL_POC_COPY_PAIR_BITS, sizeof *isolate->copy_rows);
        if (isolate->copy_rows == nullptr) return;
    }
    MalPocCopyRow *pair = mal_poc_copy_pair(isolate->copy_rows, state, learned.plan.source);
    pair[1] = pair[0];
    pair[0] = learned;
}

static __attribute__((noinline)) MalValue mal_poc_clone_unknown(
    MalVm *vm, MalValue source, const MalPocLiteral *literal, MalPocCopyState *state, const MalValue *values
) {
    MalValue result = mal_vm_op_clone_object(vm, source, mal_poc_copy_room(literal));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, &result, 1);
    for (i32 index = 0; index < literal->count && vm->completion.kind != MAL_COMPLETION_THROW; index++) {
        MalValue key = mal_poc_name_key(vm, &literal->entries[index].name, &state->keys[index]);
        if (key != 0) mal_vm_op_define_property(vm, result, key, values[index], true, true, true);
    }
    mal_gc_unroot(&span);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    // Most literals run once, so the first copy only counts.
    if (state->plan.attempts == MAL_POC_COPY_PLANS || state->plan.attempts++ == 0 ||
        !mal_value_is_heap_type(source, MAL_HEAP_OBJECT)) return result;
    const MalObject *from = mal_value_to_object(source);
    const MalObject *made = mal_value_to_object(result);
    if (state->plan.attempts <= MAL_POC_COPY_ATTEMPTS)
        (void) mal_poc_learn_copy(from, made, literal, state->keys, &state->plan);
    else
        mal_poc_learn_one_more_copy(vm, from, made, literal, state);
    return result;
}

/**
 * Makes the result that `plan` describes in `cell`, which nothing has written yet. What a realm
 * starts with has marked its `Object.prototype` as a prototype already.
 */
static inline __attribute__((always_inline)) MalValue mal_poc_clone_into(
    MalVm *vm, MalHeapHeader *cell, const MalObject *source, const MalPocLiteral *literal,
    const MalPocCopyPlan *plan, const MalValue *values
) {
    MalObject *object = (MalObject *) cell;
    mal_heap_copy_payload(object, &(MalObject) {
        .extensible = true,
        .storage_kind = MAL_OBJECT_COMPACT,
        .slot_capacity = plan->capacity,
        .shape_word = mal_object_shape_word(plan->shape, MAL_OBJECT_COMPACT),
    }, sizeof(MalObject));
    const MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    memcpy(object + 1, &prototype, sizeof(prototype));
    // Atomic, or clang calls libc for the few words. A helper thread may read all of them.
    _Atomic(MalValue) *fields = mal_object_fields_nonempty(object);
    const MalValue *from = mal_object_fields_nonempty(source);
    u32 copied = plan->copied;
    u32 index = 0;
    if (plan->is_whole) for (; index < copied; index++)
        atomic_store_explicit(&fields[index], from[index], memory_order_relaxed);
    else for (; index < copied; index++)
        atomic_store_explicit(&fields[index], from[plan->slots[index]], memory_order_relaxed);
    for (; index < plan->capacity; index++)
        atomic_store_explicit(&fields[index], MAL_VALUE_UNDEFINED, memory_order_relaxed);
    for (i32 name = 0; name < literal->count; name++)
        atomic_store_explicit(&fields[plan->slots[copied + (u32) name]], values[name], memory_order_relaxed);
    vm->isolate->object_slot_coallocations++;
    MAL_PERF_COUNT(merge_data_shaped_hits);
    mal_object_check_types(object);
    return mal_value_from_ordinary_object(object);
}

/* Out of cells of that size: only the allocator can claim more of them, or collect first. */
static __attribute__((noinline)) MalValue mal_poc_clone_without_cell(
    MalVm *vm, MalValue source, const MalPocLiteral *literal, const MalPocCopyPlan *plan, const MalValue *values
) {
    MalHeapHeader *cell = mal_heap_try_alloc_slow(&vm->heap,
        sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * plan->capacity, MAL_HEAP_OBJECT);
    if (cell != nullptr) return mal_poc_clone_into(vm, cell, mal_value_to_object(source), literal, plan, values);
    mal_vm_throw_allocation_error(vm);
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_poc_clone_object(
    MalVm *vm, MalValue source, const MalPocLiteral *literal, MalPocCopyState *state, const MalValue *values
) {
    MAL_POC_HELPER_VALUES(vm, cloneObject, source);
    mal_poc_stress_effect(vm);
    if (!mal_value_is_heap_type(source, MAL_HEAP_OBJECT))
        return MAL_OPERATION_RESULT(mal_poc_clone_unknown(vm, source, literal, state, values));
    const MalObject *from = mal_value_to_object(source);
    const MalShape *shape = mal_object_shape(from);
    const MalPocCopyPlan *plan = shape == state->plan.source || state->plan.attempts <= MAL_POC_COPY_ATTEMPTS
        ? &state->plan : mal_poc_find_copy_plan(vm, state, shape);
    if (shape == nullptr || plan == nullptr || shape != plan->source || !mal_poc_copies_fields(from))
        return MAL_OPERATION_RESULT(mal_poc_clone_unknown(vm, source, literal, state, values));
    MalHeapHeader *cell = vm->heap.fail_next_cell_allocation ? nullptr : mal_heap_cell_take_sized(
        &vm->heap, plan->size_class, plan->cell_size, MAL_HEAP_OBJECT, false);
    if (__builtin_expect(cell == nullptr, 0))
        return MAL_OPERATION_RESULT(mal_poc_clone_without_cell(vm, source, literal, plan, values));
    return MAL_OPERATION_RESULT(mal_poc_clone_into(vm, cell, from, literal, plan, values));
}

static MAL_RARELY_RUN bool mal_poc_resolve_assign_keys(
    MalVm *vm, const MalPocPlacement *names, MalValue *keys
) {
    for (i32 i = 0; i < names->count; i++) {
        if (keys[i] != 0) continue;
        MalValue atom = 0;
        MalValue value = mal_poc_name_key(vm, &names->names[i], &atom);
        MalKey key;
        if (value == 0 || !mal_vm_value_to_property_key(vm, value, &key)) return false;
        keys[i] = key.value;
    }
    return true;
}

MalValue mal_poc_assign_literal(
    MalVm *vm, const MalPocPlacement *names, MalPocAssignState *state, const MalValue *values, i32 prefix
) {
    MAL_POC_HELPER_VECTOR(vm, assignLiteral, values, prefix + names->count);
    mal_poc_stress_effect(vm);
    if (state->keys[names->count - 1] == 0 && !mal_poc_resolve_assign_keys(vm, names, state->keys))
        return MAL_OPERATION_RESULT(MAL_VALUE_UNDEFINED);
    return MAL_OPERATION_RESULT(mal_builtin_object_assign_literal(vm, values, prefix,
        state->keys, values + prefix, names->count, 1, (MalAssignedNames *) state->learned));
}

/* The same without a state. `operands` are the source, the room, then each name and its value. */
static MalValue mal_poc_clone_and_define(MalVm *vm, const MalValue *operands, i32 count) {
    MalValue result = mal_vm_op_clone_object(vm, operands[0], (u8) mal_value_to_i32(operands[1]));
    MalRootSpan span;
    mal_gc_root(&span, &result, 1);
    for (i32 index = 2; index < count && vm->completion.kind != MAL_COMPLETION_THROW; index += 2)
        mal_vm_op_define_property(vm, result, operands[index], operands[index + 1], true, true, true);
    mal_gc_unroot(&span);
    return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : result;
}

MalValue mal_poc_instance_of_in_runtime(MalVm *vm, MalValue value, MalValue target, MalPocSite *site) {
    MAL_POC_HELPER_VALUES(vm, instanceOf, value, target);
    mal_poc_stress_effect(vm);
    MalInlineCache *own = mal_poc_cache(site);
    const MalInlineCache *cache = own;
    MalValue result;
    // A site with many constructors or changing dependencies has a limited fill budget.
    if (own->key != target && (target & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE) {
        if (site->own_field < MAL_POC_INSTANCE_RECORDS) {
            site->own_field++;
            mal_vm_record_instance_target(vm, target, own);
        } else cache = mal_vm_shared_instance_target(vm, target, &site->own_field);
    }
    if (cache != nullptr && cache->key == target && cache->prototype != nullptr &&
        mal_vm_cached_instanceof_walk(vm, value, cache, &site->ancestry_fills, &result))
        return MAL_OPERATION_RESULT(result);
    return MAL_OPERATION_RESULT(mal_vm_instanceof_value(vm, value, target));
}

MalValue mal_poc_property_key(MalVm *vm, MalValue object, MalValue key) {
    MAL_POC_HELPER_VALUES(vm, propertyKey, object, key);
    return MAL_OPERATION_RESULT(mal_vm_op_to_property_key(vm, object, key));
}

static inline MalShape *mal_poc_keep_literal_shape(MalPocLiteralState *state, MalShape *shape) {
    state->shape = mal_shape_word(shape);
    return shape;
}

const uint64_t mal_poc_vacant_object[(sizeof(MalObject) + sizeof(void *)) / sizeof(uint64_t) + MAL_SHAPE_ORDINARY_SLOTS] = {0};

/* Whether a name stands for the types of the names before it. */
static bool mal_poc_is_closing(MalValue key) {
    if (!mal_value_is_string(key)) return false;
    MalString *name = mal_value_to_string(key);
    return mal_string_length(name) != 0 && mal_string_code_unit_at(name, 0) == MAL_LAYOUT_CLOSED;
}

/*
 * The empty `shape` with what the next of the names that an object keeps adds, or null for a
 * throw. `*key` gets the name's string, unless it has that.
 */
static MalShape *mal_poc_shape_with_slot(
    MalVm *vm, MalShape *shape, const MalPocName *name, MalValue *key, MalLayoutSearch *search
) {
    MalValue value = mal_poc_name_key(vm, name, key);
    if (value == 0) return nullptr;
    return mal_poc_is_closing(value) ? mal_shape_close(shape, mal_key_from_value(value), search)
        : mal_shape_reserve(shape, mal_key_from_value(value), search);
}

/* The empty shape that keeps a slot for each of `count` names in order, or null for a throw. */
static MAL_RARELY_RUN MalShape *mal_poc_shape_keeping(MalVm *vm, const MalPocName *const *names, MalValue *keys, u32 count) {
    MalShape *shape = mal_shape_root(&vm->heap);
    MalLayoutSearch search = {0};
    for (u32 slot = 0; slot < count && shape != nullptr; slot++)
        shape = mal_poc_shape_with_slot(vm, shape, names[slot], &keys[slot], &search);
    return shape;
}

/* The same for a literal whose object has its fields where the compiler wants them. All its
 * entries are data under different names, none of which is an array index. */
static MAL_RARELY_RUN MalShape *mal_poc_resolve_kept_literal(
    MalVm *vm, const MalPocLiteral *literal, MalPocLiteralState *state
) {
    const MalPocName *names[UINT8_MAX + 1];
    MalValue keys[UINT8_MAX + 1];
    u32 index = 0;
    for (u32 found = 0; found < literal->kept; index++) {
        const MalPocLiteralEntry *entry = &literal->entries[index];
        if (entry->slot >= literal->kept) continue;
        names[entry->slot] = &entry->name;
        keys[entry->slot] = 0;
        found++;
    }
    if (index < (u32) literal->count) index = (u32) literal->count;
    names[literal->kept] = &literal->entries[index].name;
    keys[literal->kept] = 0;
    MalValue closing = mal_poc_name_key(vm, names[literal->kept], &keys[literal->kept]);
    if (closing == 0) return nullptr;
    MalShape *shape = mal_poc_shape_keeping(
        vm, names, keys, literal->kept + (mal_poc_is_closing(closing) ? 1u : 0u));
    if (shape == nullptr) return nullptr;
    for (i32 index = 0; index < literal->count; index++) {
        const MalPocLiteralEntry *entry = &literal->entries[index];
        if (state->keys[index] == 0 && entry->slot < literal->kept) state->keys[index] = keys[entry->slot];
        MalValue value = mal_poc_name_key(vm, &entry->name, &state->keys[index]);
        if (value == 0) return nullptr;
        shape = mal_shape_add_property(shape, mal_key_from_value(value),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        if (shape->inline_count != index + 1 || mal_shape_last_slot(shape) != (u32) entry->slot) {
            fprintf(stderr, "mal_poc: a literal has a field where its shape does not\n");
            abort();
        }
    }
    return mal_poc_keep_literal_shape(state, shape);
}

static MAL_RARELY_RUN MalShape *mal_poc_resolve_literal_shape(
    MalVm *vm, const MalPocLiteral *literal, MalPocLiteralState *state
) {
    MalShape *root = mal_shape_root(&vm->heap);
    if (literal->kept != 0) return mal_poc_resolve_kept_literal(vm, literal, state);
    MalShape *shape = root;
    // The empty shape records that this site needs ordered definitions. Redefinitions use
    // the ordinary descriptor and enumeration paths.
    if (literal->count > MAL_SHAPE_MAX_INLINE_SLOTS) return mal_poc_keep_literal_shape(state, root);
    for (i32 index = 0; index < literal->count; index++) {
        const MalPocLiteralEntry *entry = &literal->entries[index];
        if (entry->kind != MAL_POC_LITERAL_DATA) return mal_poc_keep_literal_shape(state, root);
        MalValue value = mal_poc_name_key(vm, &entry->name, &state->keys[index]);
        if (value == 0) return nullptr;
        MalKey key;
        if (!mal_vm_value_to_property_key(vm, value, &key)) return nullptr;
        // The compiler puts index keys last, and those are never part of a shape.
        if (key.kind != MAL_KEY_STRING) break;
        if (mal_shape_find(shape, key, MAL_SHAPE_FIND_DEFINE_OWN) >= 0)
            return mal_poc_keep_literal_shape(state, root);
        shape = mal_shape_add_property(
            shape, key, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    return mal_poc_keep_literal_shape(state, shape);
}

/** The first word of an object with `slots` in its cell, without its mark. */
static u64 mal_poc_literal_header(u32 slots) {
    const MalObject object = {
        .header = {.type = MAL_HEAP_OBJECT, .storage = MAL_HEAP_STORAGE_DYNAMIC},
        .extensible = true,
        .storage_kind = MAL_OBJECT_COMPACT,
        .slot_capacity = (u8) slots,
    };
    u64 header;
    static_assert(offsetof(MalObject, shape_word) == sizeof header);
    memcpy(&header, &object, sizeof header);
    return header;
}

/** Lets compiled code make the next object itself, which has more slots than the compiler gave it. */
static MAL_RARELY_RUN void mal_poc_publish_roomy_literal(MalPocLiteralState *state, u32 slots) {
    const usize bytes = sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * slots;
    if (bytes > MAL_GC_LARGE_THRESHOLD) return;
    const u32 size_class = mal_heap_size_class(bytes);
    state->roomy_cursor = (u32) (offsetof(MalVm, heap.cell_cursors) + size_class * sizeof(MalHeapCellCursor));
    state->roomy_size = mal_heap_class_cell_size(size_class);
    state->roomy_header = mal_poc_literal_header(slots);
}

static __attribute__((noinline)) MalValue mal_poc_object_new_by_definition(
    MalVm *vm, const MalPocLiteral *literal, MalPocLiteralState *state, const MalValue *values, i32 count
) {
    MalShape *shape = mal_shape_of_word(state->shape);
    const i32 shaped = shape->inline_count;
    MalValue object;
    if (shaped != 0) {
        object = mal_vm_create_object_shaped(vm, shape, values, (u32) shaped);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
        mal_object_check_types(mal_value_to_object(object));
    } else {
        MalObject *created = mal_object_try_new_reserved(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
            (u8) (count < MAL_SHAPE_MAX_INLINE_SLOTS ? count : MAL_SHAPE_MAX_INLINE_SLOTS));
        if (created == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return MAL_VALUE_UNDEFINED;
        }
        object = mal_value_from_ordinary_object(created);
    }
    MalRootSpan span;
    mal_gc_root(&span, &object, 1);
    for (int32_t index = shaped; index < count && vm->completion.kind != MAL_COMPLETION_THROW; index++) {
        const MalPocLiteralEntry *entry = &literal->entries[index];
        if (entry->kind == MAL_POC_LITERAL_PROTOTYPE) {
            mal_vm_op_set_prototype(vm, object, values[index], true);
            continue;
        }
        MalValue key = mal_poc_name_key(vm, &entry->name, &state->keys[index]);
        if (key == 0) break;
        if (entry->kind == MAL_POC_LITERAL_DATA) {
            mal_vm_op_define_property(vm, object, key, values[index], true, true, true);
        } else {
            mal_vm_op_define_accessor(
                vm, object, key, values[index], true, entry->kind == MAL_POC_LITERAL_SETTER);
        }
    }
    mal_gc_unroot(&span);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalObject *made = mal_value_to_object(object);
    MalTable *table = mal_object_overflow(made);
    if (table == nullptr) return object;
    // Compiled code takes the numbers of an enum from the literal while its table says that
    // they are still those, so its names stay with the numeric keys at first.
    bool numbers = table->index_keys;
    for (i32 index = 0; numbers && index < shaped; index++) numbers = mal_value_is_int32(values[index]);
    if (numbers) (void) mal_object_properties(made);
    if (mal_object_shape(made)->inline_count == 0) table->as_made = true;
    return object;
}

static MalValue mal_poc_object_new_shaped(MalVm *vm, MalShape *shape, const MalValue *values, u32 count) {
    const MalValue made = mal_vm_create_object_shaped(vm, shape, values, count);
    if (mal_value_is_object(made)) mal_object_check_types(mal_value_to_object(made));
    return made;
}

/** Initial training capacity for empty objects and extra slots for literals with fields. */
#define MAL_POC_FIRST_EMPTY_SLOTS 40
#define MAL_POC_FIRST_MORE_SLOTS 8

/** Makes an object whose fields all are in its shape. */
static __attribute__((noinline)) MalValue mal_poc_object_new_with_room(
    MalVm *vm, const MalPocLiteral *literal, MalPocLiteralState *state, const MalValue *values
) {
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalShape *shape = mal_shape_of_word(state->shape);
    MalLiteralRoom *room = (MalLiteralRoom *) &state->room;
    const u32 count = shape->slot_end;
    u32 slots = (u32) literal->count + (u32) literal->room;
    // Code that came after the program started may go before the objects that it made.
    const bool lasting =
        (uptr) vm - (uptr) state - 1 < program_layout.block_bytes;
    MalObject *object;
    if (lasting && !literal->is_row && room->made < MAL_LITERAL_FIRST_OBJECTS && slots <= MAL_POC_FIRST_EMPTY_SLOTS) {
        const u32 capacity = count == 0 ? MAL_POC_FIRST_EMPTY_SLOTS : slots + MAL_POC_FIRST_MORE_SLOTS;
        object = mal_object_try_new_first(
            &vm->heap, prototype, shape, values, count, (u8) slots, (u8) capacity, room);
    } else {
        // Compiled code makes the next one itself.
        if (room->slots > slots) {
            slots = room->slots;
            mal_poc_publish_roomy_literal(state, slots);
        } else state->header = mal_poc_literal_header(slots);
        if (slots == count && count != 0) return mal_poc_object_new_shaped(vm, shape, values, count);
        object = count == 0
            ? mal_object_try_new_reserved(&vm->heap, prototype, (u8) slots)
            : mal_object_try_new_shaped_reserved(
                &vm->heap, prototype, shape, values, count, (u8) slots);
    }
    if (object == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    mal_object_check_types(object);
    return mal_value_from_ordinary_object(object);
}

MalValue mal_poc_object_new_in_runtime(
    MalVm *vm, const MalPocLiteral *literal, MalPocLiteralState *state, const MalValue *values, i32 count
) {
    MAL_POC_HELPER_VECTOR(vm, object, values, count);
    mal_poc_stress_effect(vm);
    if (literal->kept == 0 ? count != literal->count : count < literal->count) abort();
    MalShape *shape = mal_shape_of_word(state->shape);
    if (__builtin_expect(shape == nullptr, 0)) {
        shape = mal_poc_resolve_literal_shape(vm, literal, state);
        if (shape == nullptr) return MAL_VALUE_UNDEFINED;
    }
    if (__builtin_expect((i32) shape->slot_end == count, 1))
        return MAL_OPERATION_RESULT(mal_poc_object_new_with_room(vm, literal, state, values));
    return MAL_OPERATION_RESULT(mal_poc_object_new_by_definition(vm, literal, state, values, count));
}

MalValue mal_poc_call_method(
    MalVm *vm,
    MalValue receiver,
    const MalValue *args,
    int32_t count,
    MalValue callee
) {
    MAL_POC_HELPER_SCOPE(vm, callMethod);
    return MAL_OPERATION_RESULT(mal_poc_call_script(vm, callee, receiver, args, count));
}

MalValue mal_poc_object_create(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue prototype, uint64_t *state
) {
    MAL_POC_HELPER_VALUES(vm, objectCreate, callee, receiver, prototype);
    MalValue roots[] = {callee, receiver, prototype};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalValue result = MAL_VALUE_UNDEFINED;
    if (!mal_value_is_object(prototype) || !mal_builtin_object_create_matches(vm, callee)) {
        result = mal_poc_call_script(vm, callee, receiver, &roots[2], 1);
    } else {
        if (vm->gc_stress_enabled) mal_gc_safepoint(vm);
        else mal_poc_poll_call(vm);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            static_assert(sizeof(MalLiteralRoom) == sizeof(*state), "Object.create site state");
            MalLiteralRoom *room = (MalLiteralRoom *) state;
            MalObject *parent = mal_value_to_object(prototype);
            MalObject *object = nullptr;
            u8 slots = MAL_OBJECT_FIRST_GROWTH_SLOTS;
            // A learned object's pointer to the site must outlive the object, including after eval.
            if ((uptr) vm - (uptr) state - 1 < program_layout.block_bytes) {
                if (room->made < MAL_LITERAL_FIRST_OBJECTS)
                    object = mal_object_try_new_first(&vm->heap, parent, mal_shape_root(&vm->heap),
                        nullptr, 0, slots, MAL_POC_FIRST_EMPTY_SLOTS, room);
                if (room->slots > slots) slots = room->slots;
            }
            if (object == nullptr) object = mal_object_new_reserved(&vm->heap, parent, slots);
            result = mal_value_from_ordinary_object(object);
        }
    }
    mal_gc_unroot(&span);
    return MAL_OPERATION_RESULT(result);
}

/** Whether `native` has a direct entry to take, which doesn't switch to the realm of its function. */
static inline bool mal_poc_enters_directly(
    [[maybe_unused]] const MalVm *vm, const MalNativeFunctionObject *native
) {
#if MAL_REALMS
    if (native->realm != nullptr && native->realm != vm->current_realm) return false;
#endif
    return native->has_direct;
}

static bool mal_poc_direct_entry(const MalVm *vm, MalValue callee, MalNativeDirect *direct) {
    if (!mal_value_is_native_function_object(callee)) return false;
    const MalNativeFunctionObject *native = mal_value_to_native_function_object(callee);
    if (!mal_poc_enters_directly(vm, native)) return false;
    memcpy(direct, native->trailing, sizeof(*direct));
    return true;
}

/*
 * Whether calling `callee`, which has no direct entry, only takes its callback. The full call
 * collects first under stress, keeps an earlier throw, and lets `call` and `apply` run their
 * target without a frame of their own.
 */
static inline __attribute__((always_inline)) bool mal_poc_calls_callback(const MalVm *vm, MalValue callee) {
#if MAL_PROFILE && MAL_PERF_STATS
    (void) vm;
    (void) callee;
    return false;
#else
    return __builtin_expect(
        !vm->gc_stress_enabled && vm->completion.kind != MAL_COMPLETION_THROW &&
            callee != vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL] &&
            callee != vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY], 1);
#endif
}

static_assert(MAL_POC_DISPATCHED_ARGUMENTS == MAL_NATIVE_REGISTER_ARGUMENTS, "arguments in registers");

// Keeps the vector out of the frame of `mal_poc_call_dispatched`, which needs none.
static __attribute__((noinline)) MAL_COMPILED_CALL MalValue mal_poc_call_with_vector(MAL_NATIVE_DIRECT_PARAMETERS) {
    MalValue values[MAL_POC_DISPATCHED_ARGUMENTS] = {first, second, (MalValue) (uptr) entry_state};
    const MalValue *args = count < 0 ? values : (const MalValue *) (uptr) first;
    if (count < 0) count = ~count;
    MalNativeDirect direct;
    if (mal_poc_direct_entry(vm, callee, &direct))
        MAL_COMPILED_RETURN(vm, MAL_OPERATION_NATIVE_CALL(vm, callee,
            direct(receiver, count, (MalValue) (uptr) args, MAL_VALUE_UNDEFINED, env, callee, nullptr, vm)));
    MAL_COMPILED_RETURN(vm, mal_poc_call_resolved(vm, receiver, args, count, callee));
}

/*
 * `mal_poc_call_dispatched` with a collection that waits. Apart, since the arguments have to
 * survive the collection, for which the other calls would save their registers as well.
 */
static __attribute__((noinline)) MAL_COMPILED_CALL MalValue mal_poc_call_polled(MAL_NATIVE_DIRECT_PARAMETERS) {
    mal_gc_safepoint(vm);
    MalNativeDirect direct;
    if (count >= ~MAL_NATIVE_DIRECT_ARGUMENTS && mal_poc_direct_entry(vm, callee, &direct))
        MAL_COMPILED_RETURN(vm, MAL_OPERATION_NATIVE_CALL(vm, callee,
            direct(receiver, count, first, second, env, callee, entry_state, vm)));
    MAL_COMPILED_RETURN(vm, mal_poc_call_with_vector(receiver, count, first, second, env, callee, entry_state, vm));
}

// Out of line, since each caller in this file would otherwise get a copy.
__attribute__((noinline)) MAL_COMPILED_CALL MalValue mal_poc_call_dispatched(MAL_NATIVE_DIRECT_PARAMETERS) {
    MAL_POC_HELPER_SCOPE(vm, callDispatched);
    if (__builtin_expect(mal_vm_entry_stack_limit(vm) == UINTPTR_MAX, 0))
        MAL_SCOPED_COMPILED_RETURN(vm, mal_poc_call_polled(receiver, count, first, second, env, callee, entry_state, vm));
    if (mal_value_is_native_function_object(callee)) {
        const MalNativeFunctionObject *native = mal_value_to_native_function_object(callee);
        MalNativeDirect direct;
        if (!mal_poc_enters_directly(vm, native)) {
            if (mal_poc_calls_callback(vm, callee))
                MAL_SCOPED_COMPILED_RETURN(vm, mal_vm_call_native_declined(
                    receiver, count, first, second, env, callee, entry_state, vm));
        } else if (count >= ~MAL_NATIVE_DIRECT_ARGUMENTS) {
            memcpy(&direct, native->trailing, sizeof direct);
            MAL_SCOPED_COMPILED_RETURN(vm, MAL_OPERATION_NATIVE_CALL(vm, callee,
                direct(receiver, count, first, second, env, callee, entry_state, vm)));
        }
    }
    MAL_SCOPED_COMPILED_RETURN(vm, mal_poc_call_with_vector(receiver, count, first, second, env, callee, entry_state, vm));
}

typedef struct MalPocCalledName {
    MalPocName name;
    byte text[8];
} MalPocCalledName;

#define MAL_POC_CALLED_NAME(units) {{offsetof(MalPocCalledName, text), sizeof(units) - 1}, units}
static const MalPocCalledName mal_poc_called_names[] = {
    [MAL_POC_CALLED_NAME_GET] = MAL_POC_CALLED_NAME("get"),
    [MAL_POC_CALLED_NAME_HAS] = MAL_POC_CALLED_NAME("has"),
    [MAL_POC_CALLED_NAME_SET] = MAL_POC_CALLED_NAME("set"),
    [MAL_POC_CALLED_NAME_ADD] = MAL_POC_CALLED_NAME("add"),
    [MAL_POC_CALLED_NAME_DELETE] = MAL_POC_CALLED_NAME("delete"),
};
#undef MAL_POC_CALLED_NAME

__attribute__((noinline)) MAL_COMPILED_CALL MalValue mal_poc_call_named(MAL_NATIVE_DIRECT_PARAMETERS) {
    callee = mal_poc_get_in_runtime(
        vm, receiver, &mal_poc_called_names[(uptr) env].name, (MalPocSite *) (uptr) callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) MAL_COMPILED_RETURN(vm, MAL_VALUE_UNDEFINED);
    // A getter may have made the method, which nothing else has then. The site has the rest.
    MalRootSpan span;
    mal_gc_root(&span, &callee, 1);
    const MalValue result =
        mal_poc_call_dispatched(receiver, count, first, second, nullptr, callee, entry_state, vm);
    mal_gc_unroot(&span);
    MAL_COMPILED_RETURN(vm, result);
}

__attribute__((noinline)) MAL_COMPILED_CALL MalValue mal_poc_call_found(MAL_NATIVE_DIRECT_PARAMETERS) {
    const MalIntrinsic prototype = mal_value_is_map_object(receiver)
        ? MAL_INTRINSIC_MAP_PROTOTYPE : MAL_INTRINSIC_SET_PROTOTYPE;
    const MalKey key = mal_intrinsic_static_string_key(vm, mal_poc_called_names[(uptr) env].text);
    if (!mal_vm_get_property(vm, vm->intrinsics[prototype], key, &callee))
        MAL_COMPILED_RETURN(vm, MAL_VALUE_UNDEFINED);
    MAL_COMPILED_TAIL_RETURN(vm, mal_poc_call_dispatched(
        receiver, count, first, second, nullptr, callee, entry_state, vm));
}

// Keep the ordinary call's argument vector out of the guarded entries' frames.
static __attribute__((noinline)) MalValue mal_poc_call_single_argument(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument
) {
    return mal_poc_invoke(vm, callee, receiver, &argument, 1);
}

static __attribute__((noinline)) MalValue mal_poc_regexp_other_call(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument
) {
    MAL_COMPILED_RETURN(vm, mal_poc_call_single_argument(vm, callee, receiver, argument));
}

static __attribute__((noinline)) MalValue mal_poc_regexp_call_stressed(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument, typeof(&mal_regexp_exec_call) call
) {
    mal_gc_safepoint(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MAL_COMPILED_RETURN(vm, call(vm, callee, receiver, argument, mal_poc_regexp_other_call));
}

MalValue mal_poc_regexp_exec_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument) {
    MAL_POC_HELPER_VALUES(vm, regexpExecCall, callee, receiver, argument);
    if (__builtin_expect(vm->gc_stress_enabled, 0))
        return MAL_OPERATION_RESULT(mal_poc_regexp_call_stressed(vm, callee, receiver, argument, mal_regexp_exec_call));
    return MAL_OPERATION_RESULT(mal_regexp_exec_call(vm, callee, receiver, argument, mal_poc_regexp_other_call));
}

MalValue mal_poc_regexp_test_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument) {
    MAL_POC_HELPER_VALUES(vm, regexpTestCall, callee, receiver, argument);
    if (__builtin_expect(vm->gc_stress_enabled, 0))
        return MAL_OPERATION_RESULT(mal_poc_regexp_call_stressed(vm, callee, receiver, argument, mal_regexp_test_call));
    return MAL_OPERATION_RESULT(mal_regexp_test_call(vm, callee, receiver, argument, mal_poc_regexp_other_call));
}

/* Reads the method of a receiver that is no plain RegExp, and calls that. */
static inline __attribute__((always_inline)) MalValue mal_poc_regexp_read_call(
    MalVm *vm, MalValue receiver, MalValue argument, const void *name, void *site,
    typeof(&mal_regexp_exec_call) call
) {
    MalValue operands[] = {receiver, argument};
    MalRootSpan span;
    mal_gc_root(&span, operands, countof(operands));
    if (__builtin_expect(vm->gc_stress_enabled, 0)) mal_gc_safepoint(vm);
    MalValue callee = mal_poc_get_in_runtime(vm, receiver, name, site);
    mal_gc_unroot(&span);
    if (vm->completion.kind == MAL_COMPLETION_THROW) MAL_COMPILED_RETURN(vm, MAL_VALUE_UNDEFINED);
    MAL_COMPILED_RETURN(vm, call(vm, callee, receiver, argument, mal_poc_regexp_other_call));
}

static __attribute__((noinline)) MalValue mal_poc_regexp_other_exec(
    MalVm *vm, MalValue receiver, MalValue argument, const void *name, void *site
) {
    return mal_poc_regexp_read_call(vm, receiver, argument, name, site, mal_regexp_exec_call);
}

static __attribute__((noinline)) MalValue mal_poc_regexp_other_test(
    MalVm *vm, MalValue receiver, MalValue argument, const void *name, void *site
) {
    return mal_poc_regexp_read_call(vm, receiver, argument, name, site, mal_regexp_test_call);
}

MalValue mal_poc_regexp_exec(
    MalVm *vm, MalValue receiver, MalValue argument, const MalPocName *name, MalPocSite *site
) {
    MAL_POC_HELPER_VALUES(vm, regexpExec, receiver, argument);
    // The way around collects at the first safepoint, before the method is there to keep.
    if (__builtin_expect(vm->gc_stress_enabled, 0))
        return MAL_OPERATION_RESULT(mal_poc_regexp_other_exec(vm, receiver, argument, name, site));
    return MAL_OPERATION_RESULT(mal_regexp_exec_named(vm, receiver, argument, name, site, mal_poc_regexp_other_exec));
}

MalValue mal_poc_regexp_test(
    MalVm *vm, MalValue receiver, MalValue argument, const MalPocName *name, MalPocSite *site
) {
    MAL_POC_HELPER_VALUES(vm, regexpTest, receiver, argument);
    if (__builtin_expect(vm->gc_stress_enabled, 0))
        return MAL_OPERATION_RESULT(mal_poc_regexp_other_test(vm, receiver, argument, name, site));
    return MAL_OPERATION_RESULT(mal_regexp_test_named(vm, receiver, argument, name, site, mal_poc_regexp_other_test));
}

MalValue mal_poc_regexp_shared(MalVm *vm, MalValue pattern, MalValue flags, MalValue receiver) {
    MAL_POC_HELPER_VALUES(vm, regexpShared, pattern, flags, receiver);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalString *source = mal_value_to_string(pattern);
    MalString *flag_units = mal_value_to_string(flags);
    return MAL_OPERATION_RESULT(mal_value_is_string(receiver) ? mal_regexp_shared_optional(vm, source, flag_units)
        : mal_regexp_create_optional(vm, source, flag_units));
}

MalValue mal_poc_string_char_code_at_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument) {
    MAL_POC_HELPER_VALUES(vm, stringCharCodeAtCall, callee, receiver, argument);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    bool asks = callee == MAL_POC_EMPTY;
    // Reading a method that a string has from its prototype gives the string itself.
    bool known = (asks || callee == receiver) && mal_value_is_string(receiver);
    if (mal_value_is_string(receiver) && mal_ops_is_number(argument) &&
        (known ||
            (mal_value_is_native_function_object(callee) &&
                mal_native_function_object_callback(mal_value_to_native_function_object(callee)) ==
                    mal_builtin_string_char_code_at_callback))) {
        return MAL_OPERATION_RESULT(mal_builtin_string_char_code_at_number(receiver, mal_ops_number_as_f64(argument)));
    }
    if (known && mal_value_is_string(receiver))
        return MAL_OPERATION_RESULT(mal_vm_call_known_native(
            vm, mal_builtin_string_char_code_at_callback, receiver, &argument, 1));
    if (asks && !mal_vm_get_property(vm, receiver, mal_intrinsic_string_key(vm, "charCodeAt"), &callee))
        return MAL_VALUE_UNDEFINED;
    return MAL_OPERATION_RESULT(mal_poc_call_single_argument(vm, callee, receiver, argument));
}

MalValue mal_poc_has_own_property_in_runtime(MalVm *vm, MalValue receiver, MalValue key) {
    MAL_POC_HELPER_VALUES(vm, ownPropertyTest, receiver, key);
    return MAL_OPERATION_RESULT(mal_builtin_object_has_own_property_known(vm, receiver, key));
}

static __attribute__((noinline)) MalValue mal_poc_builtin_result_other(
    MalVm *vm, const MalValue *args, MalValue *fields, void *at
) {
    MalPocSite *site = at;
    MalValue callee = args[0], receiver = args[1], argument = args[2], recipe = args[3];
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (!site->projection_disabled) {
        MalStringSegment table = mal_string_flat_segment(mal_value_to_string(recipe));
        if (table.latin1_units[0] == 'j' &&
            mal_builtin_json_project(vm, callee, argument, table.latin1_units + 1,
                table.length - 1, fields, MAL_POC_BUILTIN_RESULT_WORDS))
            return MAL_VALUE_EMPTY;
    }
    site->projection_disabled = 1;
    return mal_poc_call_single_argument(vm, callee, receiver, argument);
}

MalValue mal_poc_builtin_result_call(MalVm *vm, const MalValue *args,
    MalValue *fields, MalPocSite *site) {
    MAL_POC_HELPER_VALUES(vm, builtinResultCall, args[0], args[1], args[2], args[3]);
#pragma clang loop unroll(full)
    for (usize i = 0; i < MAL_POC_BUILTIN_RESULT_WORDS; i++) {
        fields[i] = MAL_VALUE_UNDEFINED;
        // Without this the loop becomes a library call.
        __asm__ volatile("");
    }
    if (site->projection_disabled) return MAL_OPERATION_RESULT(mal_poc_builtin_result_other(vm, args, fields, site));
    if (__builtin_expect(vm->gc_stress_enabled, 0)) {
        mal_gc_safepoint(vm);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    }
    return MAL_OPERATION_RESULT(mal_regexp_project_string_match(
        vm, args, fields, site, &site->projection_disabled, mal_poc_builtin_result_other));
}

MalValue mal_poc_builtin_result_read(MalVm *vm, MalValue result, MalValue field,
    MalValue receiver, MalValue key, const MalPocName *name, MalPocSite *site) {
    MAL_POC_HELPER_VALUES(vm, builtinResultRead, result, field, receiver, key);
    if (result == MAL_VALUE_EMPTY) return MAL_OPERATION_RESULT(field);
    if (mal_value_is_undefined(key)) return MAL_OPERATION_RESULT(receiver);
    return MAL_OPERATION_RESULT(name != nullptr ? mal_poc_get_in_runtime(vm, receiver, name, site)
        : mal_poc_get_element_in_runtime(vm, receiver, key, site));
}

MalValue mal_poc_builtin_result_discard(MalVm *vm, MalValue callee, MalValue receiver,
    MalValue first, MalValue second, MalPocSite *site) {
    MAL_POC_HELPER_VALUES(vm, builtinResultDiscard, callee, receiver, first, second);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (site->projection_disabled ||
        !mal_builtin_array_try_discard_splice(vm, callee, receiver, first, second)) {
        site->projection_disabled = 1;
        MalValue args[] = {first, second};
        (void) mal_poc_invoke(vm, callee, receiver, args, 2);
    }
    return MAL_OPERATION_RESULT(MAL_VALUE_UNDEFINED);
}

MalValue mal_poc_builtin_result_whole(MalVm *vm, MalValue result,
    MalValue argument, MalValue recipe) {
    MAL_POC_HELPER_VALUES(vm, builtinResultWhole, result, argument, recipe);
    if (result != MAL_VALUE_EMPTY) return MAL_OPERATION_RESULT(result);
    MalStringSegment table;
    if (!mal_value_is_string(recipe) ||
        !mal_string_try_get_segment(mal_value_to_string(recipe), 0, 1, &table) ||
        !table.latin1 || table.latin1_units[0] != 'j') abort();
    return MAL_OPERATION_RESULT(mal_builtin_json_parse_intrinsic(vm, argument));
}

MalValue mal_poc_counted_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument) {
    MAL_POC_HELPER_VALUES(vm, countedCall, callee, receiver, argument);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    u32 count;
    if (mal_builtin_object_enumeration_count(callee, argument, false, MAL_OBJECT_ENUMERATION_KEYS, &count) ||
        mal_builtin_object_enumeration_count(callee, argument, false, MAL_OBJECT_ENUMERATION_VALUES, &count))
        return MAL_OPERATION_RESULT(MAL_POC_COUNT | count);
    return MAL_OPERATION_RESULT(mal_poc_call_single_argument(vm, callee, receiver, argument));
}

MalValue mal_poc_iterated_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument) {
    MAL_POC_HELPER_VALUES(vm, iteratedCall, callee, receiver, argument);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalValue array;
    if (mal_builtin_object_keys_array(vm, callee, argument, &array))
        return MAL_OPERATION_RESULT(array);
    MalArrayObject *keys = mal_builtin_object_keys_shared(vm, callee, argument);
    return MAL_OPERATION_RESULT(keys != nullptr ? mal_value_from_array_object(keys)
                           : mal_poc_call_single_argument(vm, callee, receiver, argument));
}

static_assert(sizeof(MalPocArguments) == 16 && offsetof(MalPocArguments, count) == 8);

/** The arguments object of a function none of whose parameters it maps. */
static MalValue mal_poc_arguments_object(
    MalVm *vm, const MalPocArguments *incoming, MalValue callee
) {
    mal_poc_stress_effect(vm);
    MalRootSpan span;
    mal_gc_root(&span, &callee, 1);
    MAL_PERF_COUNT(arguments_objects);
    MalArgumentsObject *object = mal_arguments_object_new(vm, nullptr, nullptr, 0,
        incoming->values, incoming->count, !mal_value_is_undefined(callee), callee);
    mal_gc_unroot(&span);
    return mal_value_from_object(&object->object);
}

MalValue mal_poc_arguments_element(
    MalVm *vm, MalValue *object, MalValue key, const MalPocArguments *incoming,
    MalValue callee, MalPocSite *site
) {
    MAL_POC_HELPER_VALUES(vm, argumentsElement, *object, key);
    MalRootSpan object_span, key_span;
    mal_gc_root(&object_span, object, 1);
    mal_gc_root(&key_span, &key, 1);
    if (mal_value_is_undefined(*object))
        *object = mal_poc_arguments_object(vm, incoming, callee);
    MalValue result = mal_poc_get_element_in_runtime(vm, *object, key, site);
    mal_gc_unroot(&key_span);
    mal_gc_unroot(&object_span);
    return MAL_OPERATION_RESULT(result);
}

// The caller roots the operands it passed, but not an object that takes the place of one.
static __attribute__((noinline)) MalValue mal_poc_call_with_built_arguments(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue *operands, int32_t count,
    int32_t position, const MalPocArguments *incoming
) {
    MalRootSpan span;
    mal_gc_root(&span, &operands[position], 1);
    if (mal_value_is_undefined(operands[position]))
        operands[position] = mal_poc_arguments_object(vm, incoming, operands[count]);
    MalValue result = mal_poc_call_script(vm, callee, receiver, operands, count);
    mal_gc_unroot(&span);
    return result;
}

MalValue mal_poc_apply_arguments(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue *operands,
    const MalPocArguments *incoming
) {
    MAL_POC_HELPER_SCOPE(vm, applyArguments);
    if (mal_value_is_undefined(operands[1]) &&
        callee == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY] &&
        mal_value_is_callable(receiver))
        return MAL_OPERATION_RESULT(mal_poc_call_script(
            vm, receiver, operands[0], incoming->values, incoming->count));
    return MAL_OPERATION_RESULT(mal_poc_call_with_built_arguments(vm, callee, receiver, operands, 2, 1, incoming));
}

MalValue mal_poc_apply_rest(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue *operands,
    const MalPocArguments *incoming, int32_t first
) {
    MAL_POC_HELPER_SCOPE(vm, applyRest);
    if (!mal_value_is_undefined(operands[1]))
        return MAL_OPERATION_RESULT(mal_poc_call_script(vm, callee, receiver, operands, 2));
    int32_t count = incoming->count > first ? incoming->count - first : 0;
    const MalValue *values = count > 0 ? incoming->values + first : nullptr;
    if (callee == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY] &&
        mal_value_is_callable(receiver))
        return MAL_OPERATION_RESULT(mal_poc_call_script(vm, receiver, operands[0], values, count));
    MalRootSpan span;
    mal_gc_root(&span, &operands[1], 1);
    operands[1] = mal_poc_array_new(vm, values, count);
    MalValue result = mal_poc_call_script(vm, callee, receiver, operands, 2);
    mal_gc_unroot(&span);
    return MAL_OPERATION_RESULT(result);
}

MalValue mal_poc_call_with_arguments(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue *operands,
    const MalPocArguments *incoming, int32_t count
) {
    MAL_POC_HELPER_SCOPE(vm, callWithArguments);
    MalValue copy;
    mal_poc_stress_effect(vm);
    if (mal_value_is_undefined(operands[0]) &&
        callee == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL] &&
        mal_builtin_array_slice_arguments(vm, receiver, incoming->values, incoming->count,
            operands + 1, count - 1, &copy))
        return MAL_OPERATION_RESULT(copy);
    return MAL_OPERATION_RESULT(mal_poc_call_with_built_arguments(vm, callee, receiver, operands, count, 0, incoming));
}

bool mal_poc_exception_pending(MalVm *vm) {
    MAL_POC_HELPER_SCOPE(vm, exceptionPending);
    return vm->completion.kind == MAL_COMPLETION_THROW;
}

void mal_poc_throw(MalVm *vm, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, throw, value);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = value};
}

MalValue mal_poc_catch(MalVm *vm) {
    MAL_POC_HELPER_SCOPE(vm, catch);
    if (mal_gc_terminating()) return MAL_VALUE_UNDEFINED;
    MalValue value = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    return MAL_OPERATION_RESULT(value);
}

void mal_poc_push_root_frame(MalVm *vm, MalRootFrame *frame) {
    frame->prev = vm->root_frame_head;
    vm->root_frame_head = frame;
}

void mal_poc_pop_root_frame(MalVm *vm, MalRootFrame *frame) {
    if (vm->root_frame_head != frame) abort();
    vm->root_frame_head = frame->prev;
}

bool mal_poc_enter(MalVm *vm) {
    MAL_POC_HELPER_SCOPE(vm, enter);
    return mal_vm_enter_compiled_limit(vm);
}

bool mal_poc_loop_boundary(MalVm *vm, const void *frame) {
    MAL_POC_HELPER_SCOPE(vm, loopBoundary);
    mal_gc_safepoint_at_loop(vm, (uptr) frame);
    return !mal_gc_poll_termination(vm);
}

MalValue mal_poc_leave(MalVm *vm, MalValue result) {
    MAL_POC_HELPER_VALUES(vm, leave, result);
    return MAL_OPERATION_RESULT(mal_vm_leave_with_result(vm, result));
}

MalValue mal_poc_leave_fields(MalVm *vm, MalValue result, MalValue *fields, int32_t count) {
    MAL_POC_HELPER_VALUES(vm, leaveFields, result);
    MalRootSpan span;
    mal_gc_root(&span, fields, count);
    result = mal_poc_leave(vm, result);
    mal_gc_unroot(&span);
    return MAL_OPERATION_RESULT(result);
}

MAL_COMPILED_CALL MalValue mal_poc_leave_thrown(MAL_COMPILED_VM MalVm *vm) {
    MAL_POC_HELPER_SCOPE(vm, leaveThrown);
    mal_vm_return_to_handler(vm, *(void **) __builtin_frame_address(0));
    return MAL_VALUE_UNDEFINED;
}

void mal_poc_stack_overflow(MalVm *vm) {
    MAL_POC_HELPER_SCOPE(vm, stackOverflow);
    mal_vm_throw_stack_overflow(vm);
}

/** Aborts on an allocation failure of an operation that reports no exception. */
static void mal_poc_require_memory(MalVm *vm, const char *what) {
    if (vm->completion.kind != MAL_COMPLETION_THROW) return;
    fprintf(stderr, "mal_poc: out of memory %s\n", what);
    abort();
}

MalValue mal_poc_string(MalVm *vm, const MalPocName *name, MalValue *key) {
    MAL_POC_HELPER_SCOPE(vm, string);
    // Compiled code reads an interned string without this call, so the portable executor does not collect for one.
    if (*key != 0) return MAL_OPERATION_RESULT(*key);
    mal_poc_stress_effect(vm);
    MalValue interned = mal_poc_name_key(vm, name, key);
    if (interned == 0) mal_poc_require_memory(vm, "interning a string");
    return MAL_OPERATION_RESULT(interned);
}

MalValue mal_poc_to_string(MalVm *vm, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, toString, value);
    if (mal_value_is_string(value)) return MAL_OPERATION_RESULT(value);
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return MAL_VALUE_UNDEFINED;
    return MAL_OPERATION_RESULT(mal_value_from_string(string));
}

static __attribute__((noinline)) MalValue mal_poc_parse_bigint_literal(MalVm *vm, MalValue text, MalValue *entry) {
    const MalString *string = mal_value_to_string(text);
    bool valid;
    MalBigInt *value = mal_bigint_operations()->parse(&vm->heap, mal_string_code_units(string),
        mal_string_length(string), &valid);
    if (!valid) abort();
    if (value == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MalPocIsolateState *state = mal_poc_state_of(vm);
    if (state->bigint_literals == nullptr) {
        state->bigint_literals = calloc(2 * MAL_POC_BIGINT_LITERALS, sizeof *state->bigint_literals);
        return mal_value_from_bigint(value);
    }
    if (entry != nullptr && entry[0] == 0) {
        entry[1] = mal_value_from_bigint(value);
        entry[0] = text;
    }
    return mal_value_from_bigint(value);
}

/* The value of a BigInt literal. The compiler gives all literals with one text the same atom. */
static MalValue mal_poc_bigint_literal(MalVm *vm, MalValue text) {
    MalValue *entry = mal_poc_state_of(vm)->bigint_literals;
    if (entry != nullptr) {
        entry += 2 * ((text >> 4 ^ text >> 11) % MAL_POC_BIGINT_LITERALS);
        if (entry[0] == text) return entry[1];
    }
    return mal_poc_parse_bigint_literal(vm, text, entry);
}

/* Keep the allocation's live state out of the cache hit. */
static __attribute__((noinline)) MalValue mal_poc_create_function_value(
    MalVm *vm, i32 index, MalValue *slot, MalHeapHeader *owner
) {
    MalValue created = mal_vm_op_create_function(vm, index, nullptr);
    mal_poc_require_memory(vm, "creating a function object");
    *slot = created;
    mal_gc_card(owner, created);
    return *slot;
}

MalValue mal_poc_function_value(MalVm *vm, const MalPocDefinition *definition) {
    MAL_POC_HELPER_SCOPE(vm, functionValue);
    i32 index = definition->function;
    if (mal_poc_definition_at(vm, index) != definition) abort();
    i32 function = index;
    MalHeapHeader *owner;
    MalPocIsolateState *state = mal_poc_function_state(vm, &function, &owner);
    MalValue *slot = &state->function_values[function];
    MalValue value = *slot;
    if (value == 0) value = mal_poc_create_function_value(vm, index, slot, owner);
    return MAL_OPERATION_RESULT(value);
}

/* Resumption shades and clears the traced prefix before the next snapshot replaces it. */
static inline __attribute__((always_inline)) void mal_poc_save_snapshot(
    MalVmFrame *frame, const MalValue *values, int32_t references, int32_t count
) {
    MalValue *slots = frame->registers;
    int32_t traced = 0;
#pragma clang loop vectorize(disable)
    for (int32_t slot = 0; slot < references; slot++) {
        slots[slot] = values[slot];
        if (mal_value_is_heap(values[slot])) traced = slot + 1;
    }
#pragma clang loop vectorize(disable)
    for (int32_t slot = references; slot < count; slot++) slots[slot] = values[slot];
    frame->compiled_register_count = traced;
}

typedef enum MalPocFirstGeneratorRoot {
    MAL_FIRST_GENERATOR_CALLEE,
    MAL_FIRST_GENERATOR_PROTOTYPE,
    MAL_FIRST_GENERATOR_OBJECT,
    MAL_FIRST_GENERATOR_ROOTS,
} MalPocFirstGeneratorRoot;

typedef struct MalPocFirstGenerator {
    MalValue roots[MAL_FIRST_GENERATOR_ROOTS];
    MalNativeCallPosition position;
} MalPocFirstGenerator;

static inline MalPocFirstGenerator mal_poc_first_generator(
    MalVm *vm, MalValue callee, void *frame, i32 call_position) {
    return (MalPocFirstGenerator) {
        .roots = {callee, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED},
        .position = {
            .previous = vm->isolate->native_call_position,
            .helper_frame = (uptr) frame,
            .entry = call_position,
        },
    };
}

MalValue mal_poc_generator_first_run(MalVm *vm, MalPocFirstGenerator *start) {
    MAL_POC_HELPER_SCOPE(vm, generatorFirstRun);
    MalValue prototype_value;
    const MalObject *callee = mal_value_to_object(start->roots[MAL_FIRST_GENERATOR_CALLEE]);
    if (!mal_vm_try_constructor_prototype_shape(vm, callee, &prototype_value) &&
        !mal_vm_constructor_prototype_data(vm, callee, &prototype_value)) return MAL_VALUE_FALSE;
    if (!mal_value_is_object(prototype_value)) prototype_value = vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE];
    if (!mal_vm_generator_prototype_iterates_itself(vm, mal_value_to_object(prototype_value)))
        return MAL_VALUE_FALSE;
    start->roots[MAL_FIRST_GENERATOR_PROTOTYPE] = prototype_value;
    start->position.entry = 0;
    return MAL_VALUE_TRUE;
}

MalValue mal_poc_first_generator_yield(
    MalVm *vm, const MalValue *words, i32 count, i32 suspension, i32 capacity,
    const MalPocDefinition *definition) {
    const MalValue *operands = words + MAL_POC_AWAIT_OPERANDS;
    i32 references = (i32) (words[MAL_POC_AWAIT_POSITION] >> 32);
    if (references < 0 || references > count - 2 || count - 2 > capacity) abort();
    MAL_POC_HELPER_VECTOR(vm, firstGeneratorYield, operands, references + 2);
    MalPocFirstGenerator *start = (MalPocFirstGenerator *) (uptr) words[MAL_POC_AWAIT_CALLEE];
    i32 point = suspension >> MAL_POC_SUSPENSION_KIND_BITS;
    i32 kind = suspension & ((1 << MAL_POC_SUSPENSION_KIND_BITS) - 1);
    MalEnv *env = (MalEnv *) (uptr) words[MAL_POC_AWAIT_CAPTURES];
    i32 position = (i32) words[MAL_POC_AWAIT_POSITION];
    MalValue receiver = (definition->flags & MAL_POC_DEFINITION_RELEASES_RECEIVER)
        ? MAL_VALUE_UNDEFINED : words[MAL_POC_AWAIT_THIS];
    MalValue callee = start->roots[MAL_FIRST_GENERATOR_CALLEE];
    MalObject *prototype = mal_value_to_object(start->roots[MAL_FIRST_GENERATOR_PROTOTYPE]);
    MalGeneratorObject *generator;
    if (__builtin_expect(capacity <= MAL_GENERATOR_INLINE_SLOTS, 1)) {
        generator = mal_generator_object_new_suspended(&vm->heap, prototype, capacity, (MalVmFrame) {
            .function = mal_vm_function(vm, definition->function),
            .this_value = receiver,
            .callee = callee,
            .env = env,
            .function_index = definition->function,
            .instruction_pointer = point,
            .compiled_suspend_position_entry = position,
#if MAL_REALMS
            .realm = vm->current_realm,
#endif
        }, operands[0], kind == MAL_POC_SUSPENSION_DELEGATE);
        for (i32 slot = capacity; slot > count - 2;) generator->activation.frame.registers[--slot] = MAL_VALUE_UNDEFINED;
        mal_gc_remember_if_old(&generator->object.header);
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    } else {
        generator = mal_vm_op_generator_start_with_prototype(vm, callee, definition->function, receiver, env,
            capacity, nullptr, nullptr, 0, point, false, prototype);
        mal_vm_generator_suspend_compiled(
            vm, generator, operands[0], kind == MAL_POC_SUSPENSION_DELEGATE, point, position);
    }
    // The mutator publishes the owner after every live slot has an initialized value.
    mal_poc_save_snapshot(&generator->activation.frame, operands + 2, references, count - 2);
    start->roots[MAL_FIRST_GENERATOR_OBJECT] = mal_value_from_object(&generator->object);
    return MAL_OPERATION_RESULT(MAL_VALUE_EMPTY);
}

MalValue mal_poc_yield(
    MalVm *vm, void *entry_state, MalValue yielded, int32_t position, int32_t references, int32_t suspension
) {
    MalGeneratorObject *generator = entry_state;
    MAL_POC_HELPER_VALUES(vm, yield, mal_value_from_heap(&generator->object.header), yielded);
    MalVmFrame *frame = &generator->activation.frame;
    while (references > 0 && !mal_value_is_heap(frame->registers[references - 1])) references--;
    frame->compiled_register_count = references;
    int32_t kind = suspension & ((1 << MAL_POC_SUSPENSION_KIND_BITS) - 1);
    mal_vm_generator_suspend_compiled(vm, generator, yielded, kind == MAL_POC_SUSPENSION_DELEGATE,
        suspension >> MAL_POC_SUSPENSION_KIND_BITS, position);
    return kind == MAL_POC_SUSPENSION_YIELD ? yielded : MAL_VALUE_EMPTY;
}

MalValue mal_poc_await(
    MalVm *vm, const MalValue *words, int32_t count, int32_t suspension, int32_t capacity,
    const MalPocDefinition *definition) {
    const MalValue *operands = words + MAL_POC_AWAIT_OPERANDS;
    MAL_POC_HELPER_VECTOR(vm, await, operands, count);
    int32_t saved = count - 2;
    if (saved < 0 || saved > capacity || suspension < 0) abort();
    int32_t point = suspension >> MAL_POC_SUSPENSION_KIND_BITS;
    int32_t kind = suspension & ((1 << MAL_POC_SUSPENSION_KIND_BITS) - 1);
    MalEnv *env = (MalEnv *) (uintptr_t) words[MAL_POC_AWAIT_CAPTURES];
    int32_t position = (int32_t) words[MAL_POC_AWAIT_POSITION] - 1;
    MalValue receiver = (definition->flags & MAL_POC_DEFINITION_RELEASES_RECEIVER)
        ? MAL_VALUE_UNDEFINED : words[MAL_POC_AWAIT_THIS];
    MalHeapHeader *owner;
    MalValue result = MAL_VALUE_UNDEFINED;

    if (kind == MAL_POC_SUSPENSION_START) {
        MalValue callee = words[MAL_POC_AWAIT_CALLEE];
        if (!mal_value_is_function_object(callee)) callee = mal_poc_function_value(vm, definition);
        MalGeneratorObject *generator = mal_vm_op_generator_start_compiled(
            vm, callee, definition->function, receiver, env, capacity,
            nullptr, nullptr, 0, false, point, (definition->flags & MAL_POC_DEFINITION_ASYNC) != 0);
        result = mal_value_from_object(&generator->object);
        owner = &generator->object.header;
    } else if (definition->flags & MAL_POC_DEFINITION_GENERATOR) {
        owner = (MalHeapHeader *) (uintptr_t) words[MAL_POC_AWAIT_CALLEE];
    } else {
        result = operands[1];
        if (!mal_value_is_promise_object(result)) abort();
        MalAsyncFunctionState *state = mal_value_to_promise_object(result)->async_owner;
        if (state == nullptr) {
            // A direct call passes no callee; the row's function object leads to the same entry.
            MalValue callee = words[MAL_POC_AWAIT_CALLEE];
            if (!mal_value_is_function_object(callee)) callee = mal_poc_function_value(vm, definition);
            state = mal_vm_op_async_suspend_compiled(vm, callee,
                definition->function, receiver, env, capacity, nullptr, nullptr, 0,
                false, result);
        }
        owner = &state->header;
    }

    mal_poc_save_snapshot(&mal_coroutine_activation(owner)->frame, operands + 2, saved, saved);
    mal_gc_remember_if_old(owner);
    if (kind == MAL_POC_SUSPENSION_AWAIT) {
        mal_vm_op_await_compiled(vm, owner, operands[0], point, position, env);
    } else if (kind != MAL_POC_SUSPENSION_START) {
        mal_vm_op_yield_compiled(vm, (MalGeneratorObject *) owner, operands[0],
            kind == MAL_POC_SUSPENSION_DELEGATE, false, point, position, env);
    }
    return MAL_OPERATION_RESULT(result);
}

MalValue mal_poc_generator_complete(MalVm *vm, void *entry_state, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, generatorComplete, entry_state == nullptr ? MAL_VALUE_UNDEFINED :
        mal_value_from_heap(entry_state), value);
    MalGeneratorObject *generator = entry_state;
    if (generator == nullptr)
        return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_EMPTY : value;
    if (vm->completion.kind == MAL_COMPLETION_THROW)
        mal_vm_op_coroutine_throw_compiled(vm, generator);
    else
        mal_vm_op_coroutine_return_compiled(vm, generator, value);
    return MAL_VALUE_EMPTY;
}

int32_t mal_poc_resume(MalVm *vm, void *entry_state, MalValue *out, int32_t capacity) {
    MAL_POC_HELPER_VALUES(vm, resume,
        entry_state == nullptr ? MAL_VALUE_UNDEFINED : mal_value_from_heap(entry_state));
    MalHeapHeader *owner = entry_state;
    if (owner == nullptr ||
        (owner->type != MAL_HEAP_ASYNC_FUNCTION_STATE && owner->type != MAL_HEAP_GENERATOR_OBJECT)) abort();
    MalVmFrame *frame = &mal_coroutine_activation(owner)->frame;
    if (out != nullptr) {
#pragma clang loop vectorize(disable)
        for (int32_t slot = 0; slot < capacity; slot++) out[slot] = frame->registers[slot];
        if (frame->compiled_register_count != 0)
            mal_coroutine_clear_snapshot(frame->registers, frame->compiled_register_count, frame->compiled_trace_mask);
    } else if (frame->compiled_register_count != 0 && vm->isolate->gc_marking_active) {
        // The native entry poll can start marking or let another fiber grow the function table.
        frame->function = mal_vm_function(vm, frame->function_index);
        mal_gc_satb_shade_frame(frame);
    }
    frame->compiled_register_count = 0;
    return frame->instruction_pointer;
}

/* Defines `value` after the last element of an array the compiler created, as an array literal does. */
static void mal_poc_append(MalVm *vm, MalValue array, MalValue value) {
    // Nothing else has seen the array, but holes at its end leave a gap.
    if (mal_array_object_fresh_dense_append(mal_value_to_array_object(array), value)) return;
    u32 length = mal_value_to_array_object(array)->length;
    mal_vm_define_default_data_property(vm, array, mal_ops_number_value((f64) length), value);
}

MalValue mal_poc_array_append_in_runtime(MalVm *vm, MalValue array, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, arrayAppend, array, value);
    // Only the code that fills the array has it, so nothing froze it or fixed its length.
    MalArrayObject *filled = mal_value_to_array_object(array);
    if (!filled->dense_deopted && filled->length == filled->dense_count && filled->dense_count < filled->capacity)
        mal_array_object_fresh_dense_append_reserved(filled, value);
    else mal_poc_append(vm, array, value);
    return MAL_VALUE_UNDEFINED;
}

/*
 * An iterator record is three words that only these operations ever see. Machine code
 * keeps them in the frame of a function that uses the record between two suspensions,
 * and passes their address. Any other record is a vector, passed as a boxed value.
 *
 * An ordinary record holds the iterator, its `next` method and the empty marker.
 * GetIterator over an Array, or over a flat String, whose iteration protector holds
 * creates no %ArrayIterator% or %StringIterator%, since nothing can observe one before a
 * close. Its record holds the source, the cursor's index and the cursor's flags instead.
 * The index uses an unsigned int32 payload while it fits; it never crosses the JavaScript
 * value boundary. Steps use the intrinsic `next` captured at acquisition, and a close
 * creates the iterator only when an inherited `return` could see it. A record that has to
 * hand out its iterator materializes it.
 *
 * A record in the caller's frame never outlives a suspension, and every way out of its loop
 * closes it, so it can also defer the iterator of a Set or a Map, whose storage it pins
 * meanwhile. A Map's entry whose only reader takes it apart is no Array either: that reader's
 * record holds the key and the value, and its flags count the parts it has given.
 *
 * The flags are small integers, which as values are Numbers that hold no reference.
 */
enum {
    MAL_POC_DEFERRED_ARRAY = MAL_POC_ACTIVE_ARRAY_CURSOR,
    MAL_POC_DEFERRED_DONE = MAL_POC_EXHAUSTED_ARRAY_CURSOR,
    MAL_POC_DEFERRED_STRING = 8,
    MAL_POC_DEFERRED_COLLECTION = 16,
    MAL_POC_DEFERRED_PINNED = 32,
    /* The array holds the key and the value of each entry, one after the other. */
    MAL_POC_DEFERRED_ENTRIES = 64,
};

static MalEnv *mal_poc_record_env(MalValue record) {
    MalEnv *env = (MalEnv *) mal_value_to_heap(record);
    if (env->header.type != MAL_HEAP_ENV || env->slot_count != MAL_POC_ITERATOR_RECORD_WORDS) abort();
    return env;
}

static MalValue mal_poc_record_load(MalValue record, i32 word) {
    // An address has none of a boxed value's upper bits.
    return mal_value_is_heap(record) ? mal_env_slot_load(mal_poc_record_env(record), word)
        : ((const MalValue *) (uptr) record)[word];
}

/* Stores a word that is no heap reference and replaces none. */
static void mal_poc_record_store(MalValue record, i32 word, MalValue value) {
    if (mal_value_is_heap(record)) mal_env_slot_store(mal_poc_record_env(record), word, value);
    else ((MalValue *) (uptr) record)[word] = value;
}

/* Deferred cursor flags are below the marker for a checked generator. */
#define MAL_POC_FRAME_GENERATOR (1ULL << 7)
#define MAL_POC_FRAME_BYTE_ITERATOR (1ULL << 8)
#define MAL_POC_FRAME_SIGNED_BYTE_ITERATOR (MAL_POC_FRAME_BYTE_ITERATOR | 1ULL)

#define MAL_POC_FRAME_GENERATOR_FIRST (1ULL << 9)
#define MAL_POC_FRAME_GENERATOR_FORWARDED (MAL_POC_FRAME_GENERATOR_FIRST + 1)
#define MAL_POC_FRAME_GENERATOR_DONE (MAL_POC_FRAME_GENERATOR_FIRST + 2)

static_assert(MAL_POC_DEFERRED_ENTRIES < MAL_POC_FRAME_GENERATOR, "iterator flag ranges overlap");

static bool mal_poc_record_deferred(MalValue record) {
    return mal_poc_record_load(record, 2) < MAL_POC_FRAME_GENERATOR;
}

/* How many parts of a Map's entry the reader took, or -1 for a record of anything else. */
static i32 mal_poc_entry_parts(MalValue record) {
    MalValue flags = mal_poc_record_load(record, 2);
    return flags - MAL_POC_ENTRY_CURSOR <= MAL_POC_ENTRY_PARTS ? (i32) (flags - MAL_POC_ENTRY_CURSOR) : -1;
}

static MalDeferredValuesCursor mal_poc_cursor_of(MalValue record) {
    u64 flags = mal_poc_record_load(record, 2);
    MalValue index = mal_poc_record_load(record, 1);
    return (MalDeferredValuesCursor) {
        .index = mal_value_is_int32(index) ? (u32) mal_value_to_i32(index) : (u64) mal_value_to_f64(index),
        .active = true,
        .done = (flags & MAL_POC_DEFERRED_DONE) != 0,
        .string = (flags & MAL_POC_DEFERRED_STRING) != 0,
        .collection = (flags & MAL_POC_DEFERRED_COLLECTION) != 0,
        .pinned = (flags & MAL_POC_DEFERRED_PINNED) != 0,
    };
}

static MalValue mal_poc_enumeration_cursor_position(MalValue cursor) {
    MalValue flags = mal_poc_record_load(cursor, 2);
    if (flags != MAL_POC_DEFERRED_ARRAY && flags != MAL_POC_DEFERRED_ENTRIES)
        return mal_value_from_i32(-1);
    MalValue next = mal_poc_record_load(cursor, 1);
    if (!mal_value_is_int32(next)) return mal_value_from_i32(-1);
    u32 index = (u32) mal_value_to_i32(next);
    if (flags == MAL_POC_DEFERRED_ENTRIES) index /= 2;
    return mal_value_from_i32((i32) (index - 1));
}

static MalValue mal_poc_cursor_index(u64 index) {
    return index <= UINT32_MAX ? mal_value_from_i32((i32) (u32) index) : mal_value_from_f64((f64) index);
}

static MalValue mal_poc_cursor_flags(const MalDeferredValuesCursor *cursor) {
    u64 kind = cursor->string ? MAL_POC_DEFERRED_STRING
        : cursor->collection ? MAL_POC_DEFERRED_COLLECTION : MAL_POC_DEFERRED_ARRAY;
    return kind | (cursor->done ? MAL_POC_DEFERRED_DONE : 0) | (cursor->pinned ? MAL_POC_DEFERRED_PINNED : 0);
}

static MalIteratorRecord mal_poc_record_of(MalValue record) {
    if (mal_poc_record_deferred(record)) abort();
    return (MalIteratorRecord) {mal_poc_record_load(record, 0), mal_poc_record_load(record, 1)};
}

/*
 * Creates the iterator a deferred record stands for. Only delegation needs it, and
 * `yield*` delegates right after GetIterator, before other code runs, so the protector
 * that admitted the cursor still holds and the prototype's `next` is the intrinsic one.
 * The record of a delegation is a vector, since it suspends.
 */
static bool mal_poc_record_materialize(MalVm *vm, MalValue record) {
    MalDeferredValuesCursor cursor = mal_poc_cursor_of(record);
    MalValue roots[3] = {record, mal_poc_record_load(record, 0), MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    roots[2] = mal_vm_new_builtin_iterator(
        vm, cursor.string ? MAL_ITERATOR_STRING_VALUES : MAL_ITERATOR_ARRAY_VALUES, roots[1]);
    bool ok = !mal_value_is_undefined(roots[2]);
    if (ok) {
        MalIteratorObject *iterator = mal_value_to_iterator_object(roots[2]);
        iterator->index = cursor.index;
        iterator->done = cursor.done;
        MalValue next = vm->intrinsics[MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE_NEXT];
        if (cursor.string) {
            MalPropertyLookup found = mal_object_get_own(
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_STRING_ITERATOR_PROTOTYPE]),
                mal_intrinsic_string_key(vm, (const byte *) "next"));
            if (!found.present) abort();
            next = found.desc.value;
        }
        // The new iterator can have collected, after which the vector is old.
        MalEnv *env = mal_poc_record_env(record);
        mal_vm_replace_capture(env, 0, roots[2]);
        mal_gc_card(&env->header, roots[2]);
        mal_vm_replace_capture(env, 1, next);
        mal_gc_card(&env->header, next);
        mal_env_slot_store(env, 2, MAL_VALUE_EMPTY);
    }
    mal_gc_unroot(&span);
    return ok;
}

/* A string's terminated UTF-8 bytes, which the caller frees, or null with a pending throw. */
static byte *mal_poc_utf8(MalVm *vm, MalValue value, usize *length) {
    byte *utf8 = mal_string_to_utf8(mal_value_to_string(value), length);
    if (utf8 == nullptr) mal_vm_throw_allocation_error(vm);
    return utf8;
}

static void mal_poc_not_iterable(MalVm *vm, MalValue iterable, MalValue name) {
    if (mal_value_is_undefined(name)) {
        mal_error_throw_not_iterable(vm, iterable);
        return;
    }
    MalTextBuffer text = {.heap = &vm->heap};
    mal_text_buffer_append_string(&text, mal_value_to_string(name));
    mal_poc_throw_not_iterable(vm, &text, false);
}

/* An array literal passes the name of what it spreads. Arguments leave it to the position table. */
static void mal_poc_not_spreadable(MalVm *vm, MalValue iterable, MalValue name) {
    MalTextBuffer text = {.heap = &vm->heap};
    if (!mal_value_is_undefined(name)) {
        mal_poc_not_iterable(vm, iterable, name);
    } else if (mal_value_is_nil(iterable) && mal_poc_append_site_name(vm, MAL_POC_NAME_ITERATED, &text)) {
        // V8 repeats the value where the property belongs.
        mal_text_buffer_append_ascii(&text, " is not iterable (cannot read property ");
        mal_error_append_printed(vm, &text, iterable);
        mal_text_buffer_push(&text, ')');
        mal_error_throw_type(vm, &text);
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Spread syntax requires ...iterable[Symbol.iterator] to be a function");
    }
}

static MalValue mal_poc_new_iterator_record(MalVm *vm, MalValue words[static MAL_POC_ITERATOR_RECORD_WORDS]) {
    MalRootSpan span;
    mal_gc_root(&span, words, MAL_POC_ITERATOR_RECORD_WORDS);
    MalEnv *env = mal_env_new(vm, nullptr, -1, MAL_POC_ITERATOR_RECORD_WORDS);
    for (i32 word = 0; word < MAL_POC_ITERATOR_RECORD_WORDS; word++) mal_env_slot_store(env, word, words[word]);
    mal_gc_unroot(&span);
    return mal_value_from_heap(&env->header);
}

static MalValue mal_poc_get_async_iterator(MalVm *vm, MalValue iterable) {
    MalIteratorRecord record = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, (MalValue *) &record, 2);
    bool found = mal_vm_get_async_iterator_with_error(
        vm, iterable, &record, mal_poc_site_not_iterable, MAL_VALUE_TRUE);
    mal_gc_unroot(&span);
    if (!found) return MAL_VALUE_UNDEFINED;
    return mal_poc_new_iterator_record(vm, (MalValue[]) {record.iterator, record.next_method, MAL_VALUE_EMPTY});
}

static bool mal_poc_acquire_iterator(MalVm *vm, MalValue iterable, MalValue *words, bool in_frame) {
    MalDeferredValuesCursor cursor;
    if (in_frame ? mal_vm_deferred_iterable_values_begin(vm, iterable, &cursor)
                 : mal_vm_deferred_values_begin(vm, iterable, &cursor)) {
        words[0] = iterable;
        words[1] = mal_poc_cursor_index(cursor.index);
        words[2] = mal_poc_cursor_flags(&cursor);
        return true;
    }
    MalIteratorRecord record = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, (MalValue *) &record, 2);
    bool found = mal_vm_get_iterator_with_error(vm, iterable, &record, mal_poc_site_not_iterable, MAL_VALUE_UNDEFINED);
    mal_gc_unroot(&span);
    words[0] = record.iterator;
    words[1] = record.next_method;
    words[2] = MAL_VALUE_EMPTY;
    if (in_frame && found && mal_value_is_typed_array_object(iterable)) {
        MalIteratorObject *iterator = mal_vm_iterator_protocol_cursor(
            &record, MAL_ITERATOR_CURSOR_TYPED_ARRAY_VALUES);
        if (iterator != nullptr) {
            // `next` can have exposed the cursor while it was read. Retain the
            // original iterator and update its index on every admitted step.
            const MalTypedArrayObject *view = mal_value_to_typed_array_object(iterator->target);
            if (view->inline_kind == MAL_TA_INT8) {
                words[2] = MAL_POC_FRAME_SIGNED_BYTE_ITERATOR;
            } else if (view->inline_kind == MAL_TA_UINT8 ||
                       view->inline_kind == MAL_TA_UINT8_CLAMPED) {
                words[2] = MAL_POC_FRAME_BYTE_ITERATOR;
            }
        }
    }
#if !MAL_REALMS
    // The frame keeps the captured method, so this check serves every step of its loop.
    if (in_frame && found && !vm->gc_stress_enabled &&
        mal_value_is_heap_type(record.iterator, MAL_HEAP_GENERATOR_OBJECT) &&
        record.next_method == vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE_NEXT]) {
        const MalGeneratorObject *generator = (const MalGeneratorObject *) mal_value_to_object(record.iterator);
        const MalVmFrame *frame = &generator->activation.frame;
        if (!generator->activation.is_async_generator && !mal_vm_is_dynamic_function(frame->function_index) &&
            frame->function != nullptr && frame->function->takes_register_arguments &&
            frame->function->compiled != nullptr) {
            words[2] = MAL_POC_FRAME_GENERATOR;
        }
    }
#endif
    return found;
}

MalValue mal_poc_get_iterator(MalVm *vm, MalValue iterable) {
    MAL_POC_HELPER_VALUES(vm, getIterator, iterable);
    mal_poc_stress_effect(vm);
    MalValue words[MAL_POC_ITERATOR_RECORD_WORDS];
    if (!mal_poc_acquire_iterator(vm, iterable, words, false)) return MAL_VALUE_UNDEFINED;
    return MAL_OPERATION_RESULT(mal_poc_new_iterator_record(vm, words));
}

MalValue mal_poc_open_iterator(MalVm *vm, MalValue iterable, MalValue *words) {
    MAL_POC_HELPER_VALUES(vm, openIterator, iterable);
    mal_poc_stress_effect(vm);
    (void) mal_poc_acquire_iterator(vm, iterable, words, true);
    return MAL_VALUE_UNDEFINED;
}

static MalValue mal_poc_get_delegate_iterator(MalVm *vm, MalValue iterable) {
    mal_poc_stress_effect(vm);
    MalValue words[MAL_POC_ITERATOR_RECORD_WORDS];
    if (!mal_poc_acquire_iterator(vm, iterable, words, false)) return MAL_VALUE_UNDEFINED;
#if !MAL_REALMS
    // A branded receiver records the captured intrinsic, even if its own next changes later.
    if (words[2] == MAL_VALUE_EMPTY &&
        words[1] == vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE_NEXT] &&
        mal_value_is_heap_type(words[0], MAL_HEAP_GENERATOR_OBJECT) &&
        !((MalGeneratorObject *) mal_value_to_object(words[0]))->activation.is_async_generator)
        return words[0];
#endif
    return mal_poc_new_iterator_record(vm, words);
}

static bool mal_poc_bare_delegate(MalValue record_value) {
#if MAL_REALMS
    (void) record_value;
    return false;
#else
    return mal_value_is_heap_type(record_value, MAL_HEAP_GENERATOR_OBJECT);
#endif
}

static bool mal_poc_iterator_call_record(
    MalVm *vm, MalValue record_value, int32_t mode, MalValue sent, MalIteratorRecord *record
) {
    if (mal_poc_bare_delegate(record_value)) {
        *record = (MalIteratorRecord) {
            .iterator = record_value,
            .next_method = vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE_NEXT],
        };
    } else {
        if (mal_poc_record_deferred(record_value)) {
            MalRootSpan sent_span;
            mal_gc_root(&sent_span, &sent, 1);
            bool materialized = mal_poc_record_materialize(vm, record_value);
            mal_gc_unroot(&sent_span);
            if (!materialized) return false;
        }
        *record = mal_poc_record_of(record_value);
    }
    if (mode != MAL_GENERATOR_RESUME_NEXT) {
        MalKey key = mode == MAL_GENERATOR_RESUME_THROW
            ? mal_intrinsic_string_key(vm, (const byte *) "throw")
            : mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_RETURN);
        if (!mal_vm_get_property(vm, record->iterator, key, &record->next_method)) return false;
        if (mal_value_is_null(record->next_method) || mal_value_is_undefined(record->next_method)) {
            record->next_method = MAL_VALUE_EMPTY;
            return true;
        }
    }
    if (mal_value_is_callable(record->next_method)) return true;
    // The name at this position can be of the call that gave the iterable.
    mal_error_throw_not_callable(vm, record->next_method);
    return false;
}

static MalValue mal_poc_iterator_invoke(
    MalVm *vm, MalValue record_value, MalValue mode, MalValue sent, bool pass_value
) {
    MalIteratorRecord record;
    if (!mal_poc_iterator_call_record(vm, record_value, mal_value_to_i32(mode), sent, &record))
        return MAL_VALUE_UNDEFINED;
    if (record.next_method == MAL_VALUE_EMPTY) return MAL_VALUE_EMPTY;
    return mal_poc_invoke(vm, record.next_method, record.iterator, &sent, pass_value ? 1 : 0);
}

static MalValue mal_poc_delegate_result(
    MalVm *vm, MalValue result, bool done, i32 resumed, MalValue *out) {
    if (resumed < 0) return MAL_VALUE_UNDEFINED;
    if (resumed == 1) {
        *out = result;
        return mal_value_from_i32(done ? MAL_POC_DELEGATE_DONE : MAL_POC_DELEGATE_YIELDED);
    }

    MalRootSpan span;
    mal_gc_root(&span, &result, 1);
    bool ok = mal_vm_iterator_read_result_general(vm, result, nullptr, &done);
    if (ok && done)
        ok = mal_vm_get_property(vm, result, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_VALUE), out);
    else if (ok) *out = result;
    mal_gc_unroot(&span);
    return ok ? mal_value_from_i32(done ? MAL_POC_DELEGATE_DONE : MAL_POC_DELEGATE_FORWARDED) : MAL_VALUE_UNDEFINED;
}
MalValue mal_poc_iterator_delegate(
    MalVm *vm, MalValue record_value, MalValue mode, MalValue sent, MalValue *out
) {
    MAL_POC_HELPER_VALUES(vm, iteratorDelegate, record_value, mode, sent);
    mal_poc_stress_effect(vm);
    int32_t code = mal_value_to_i32(mode);
    MalValue result = MAL_VALUE_UNDEFINED;
    bool done = false;
    int resumed;
    if (code == MAL_GENERATOR_RESUME_NEXT && mal_poc_bare_delegate(record_value)) {
        resumed = mal_generator_resume_intrinsic(vm, record_value, sent, code, &result, &done);
    } else {
        MalIteratorRecord record;
        if (!mal_poc_iterator_call_record(vm, record_value, code, sent, &record))
            return MAL_VALUE_UNDEFINED;
        if (record.next_method == MAL_VALUE_EMPTY) {
            *out = MAL_VALUE_UNDEFINED;
            return MAL_OPERATION_RESULT(mal_value_from_i32(MAL_POC_DELEGATE_MISSING));
        }

        resumed = mal_generator_try_iterator_resume(
            vm, record.iterator, record.next_method, sent, code, &result, &done);
        if (resumed == 0) {
            MalIteratorObject *cursor = code == MAL_GENERATOR_RESUME_NEXT
                ? mal_vm_iterator_exact_cursor(&record) : nullptr;
#if MAL_REALMS
            if (cursor != nullptr && mal_vm_callee_realm(vm, record.next_method) != vm->current_realm)
                cursor = nullptr;
#endif
            if (cursor != nullptr) {
                MAL_OPERATION_NATIVE_ENTRY(vm, record.next_method);
                bool ok = mal_vm_iterator_try_step_in_place(cursor, &result, &done) ||
                    mal_vm_iterator_step_protocol_cursor(vm, cursor, &record, &result, &done);
                resumed = ok ? 1 : -1;
            } else {
                result = mal_poc_invoke(vm, record.next_method, record.iterator, &sent, 1);
                if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
            }
        }
    }
    return MAL_OPERATION_RESULT(mal_poc_delegate_result(vm, result, done, resumed, out));
}

static MalValue mal_poc_delegate_begin(MalVm *vm, MalValue iterable, MalValue *out) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalValue initial = mal_poc_get_delegate_iterator(vm, iterable);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalValue values[] = {initial, MAL_VALUE_UNDEFINED};
    MalRootSpan roots;
    mal_gc_root(&roots, values, 2);
    MalValue status = mal_poc_iterator_delegate(vm, values[0],
        mal_value_from_i32(MAL_GENERATOR_RESUME_NEXT), MAL_VALUE_UNDEFINED, &values[1]);
    out[0] = values[0];
    out[1] = values[1];
    mal_gc_unroot(&roots);
    return status;
}

MalValue mal_poc_delegate_start(MalVm *vm, MalValue iterable, MalValue *out) {
    MAL_POC_HELPER_VALUES(vm, delegateStart, iterable);
    return MAL_OPERATION_RESULT(mal_poc_delegate_begin(vm, iterable, out));
}

static MalValue mal_poc_call_first_generator(
    MalVm *vm, MalPocFirstGenerator *start, MalValue receiver, const MalValue *args, i32 count, bool willing) {
    MalNativeCallPosition *shown = &start->position;
    vm->isolate->native_call_position = shown;
    MalValue callee = start->roots[MAL_FIRST_GENERATOR_CALLEE];
    MalValue value;
#if !MAL_REALMS
    i32 index = mal_vm_compiled_call_index(vm, callee);
    if (willing && index > 0 && index <= program_row_count &&
        (definition_rows[index]->flags & MAL_POC_DEFINITION_FIRST_GENERATOR_RUN) != 0) {
        MalFunctionObject *closure = mal_value_to_function_object(callee);
        value = MAL_OPERATION_PROGRAM_CALL(vm, callee,
            ((MalPocEntry) definition_rows[index]->entry)(receiver, count, args,
                (MalValue) (uptr) start, closure->creation_env, callee, nullptr, vm));
    } else
#else
    (void) willing;
#endif
    {
        value = mal_poc_invoke(vm, callee, receiver, args, count);
    }
    vm->isolate->native_call_position = shown->previous;
    // The fallback iterable must survive construction of a consumer's result.
    if (start->roots[MAL_FIRST_GENERATOR_PROTOTYPE] == MAL_VALUE_UNDEFINED)
        start->roots[MAL_FIRST_GENERATOR_OBJECT] = value;
    return value;
}

__attribute__((noinline)) MalValue mal_poc_delegate_call(
    MalVm *vm, const MalValue *words, i32 count, MalValue *out, i32 call_position) {
    MAL_POC_HELPER_VECTOR(vm, delegateCall, words, count);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalPocFirstGenerator start = mal_poc_first_generator(
        vm, words[0], __builtin_frame_address(0), call_position);
    MalRootSpan roots;
    mal_gc_root(&roots, start.roots, MAL_FIRST_GENERATOR_ROOTS);
    MalValue value = mal_poc_call_first_generator(vm, &start, words[1], words + 2, count - 2, true);
    MalValue status = MAL_VALUE_UNDEFINED;
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        if (start.roots[MAL_FIRST_GENERATOR_PROTOTYPE] == MAL_VALUE_UNDEFINED) {
            status = mal_poc_delegate_begin(vm, value, out);
        } else if (start.roots[MAL_FIRST_GENERATOR_OBJECT] == MAL_VALUE_UNDEFINED) {
            out[0] = MAL_VALUE_UNDEFINED;
            out[1] = value;
            status = mal_value_from_i32(MAL_POC_DELEGATE_DONE);
        } else {
            bool done = false;
            MalValue yielded = MAL_VALUE_UNDEFINED;
            out[0] = start.roots[MAL_FIRST_GENERATOR_OBJECT];
            MalGeneratorObject *generator = (MalGeneratorObject *) mal_value_to_object(out[0]);
            i32 resumed = mal_generator_finish_iterator_resume(vm, generator, &yielded, &done);
            status = mal_poc_delegate_result(vm, yielded, done, resumed, out + 1);
        }
    }
    mal_gc_unroot(&roots);
    return MAL_OPERATION_RESULT(status);
}

static bool mal_poc_generator_iterator_open(
    MalVm *vm, MalPocFirstGenerator *start, MalValue receiver, const MalValue *args, i32 count,
    MalValue *out) {
    MalRootSpan roots;
    mal_gc_root(&roots, start->roots, MAL_FIRST_GENERATOR_ROOTS);
    MalValue iterable = mal_poc_call_first_generator(vm, start, receiver, args, count, true);
    bool opened = false;
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        if (start->roots[MAL_FIRST_GENERATOR_PROTOTYPE] == MAL_VALUE_UNDEFINED) {
            opened = mal_poc_acquire_iterator(vm, iterable, out, true);
        } else if (start->roots[MAL_FIRST_GENERATOR_OBJECT] == MAL_VALUE_UNDEFINED) {
            out[0] = MAL_VALUE_UNDEFINED;
            out[1] = MAL_VALUE_UNDEFINED;
            out[2] = MAL_POC_FRAME_GENERATOR_DONE;
            opened = true;
        } else {
            bool done = false;
            MalValue yielded = MAL_VALUE_UNDEFINED;
            MalValue iterator = start->roots[MAL_FIRST_GENERATOR_OBJECT];
            i32 resumed = mal_generator_finish_iterator_resume(
                vm, (MalGeneratorObject *) mal_value_to_object(iterator), &yielded, &done);
            if (resumed > 0) {
                out[0] = iterator;
                out[1] = yielded;
                out[2] = resumed == 2 ? MAL_POC_FRAME_GENERATOR_FORWARDED : MAL_POC_FRAME_GENERATOR_FIRST;
                opened = true;
            }
        }
    }
    mal_gc_unroot(&roots);
    return opened;
}

__attribute__((noinline)) MalValue mal_poc_iterator_generator_call(
    MalVm *vm, const MalValue *words, i32 count, MalValue *out, i32 call_position) {
    MAL_POC_HELPER_VECTOR(vm, iteratorGeneratorCall, words, count);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalPocFirstGenerator start = mal_poc_first_generator(
        vm, words[0], __builtin_frame_address(0), call_position);
    (void) mal_poc_generator_iterator_open(vm, &start, words[1], words + 2, count - 2, out);
    return MAL_VALUE_UNDEFINED;
}

static __attribute__((noinline)) MalValue mal_poc_deferred_step_slow(
    MalVm *vm, MalValue record, MalValue source, MalDeferredValuesCursor *cursor) {
    // A getter or a string allocation can collect.
    MalValue roots[3] = {record, source, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    bool done = false;
    bool stepped = cursor->string
        ? mal_vm_deferred_string_values_step(vm, roots[1], cursor, &roots[2], &done)
        : cursor->collection
        ? mal_vm_deferred_collection_values_step(vm, roots[1], cursor, &roots[2], &done)
        : mal_vm_deferred_array_values_get(vm, roots[1], cursor->index++, &roots[2]);
    if (stepped) {
        mal_poc_record_store(record, 1, mal_poc_cursor_index(cursor->index));
        mal_poc_record_store(record, 2, mal_poc_cursor_flags(cursor));
    }
    MalValue value = roots[2];
    mal_gc_unroot(&span);
    if (!stepped) return MAL_VALUE_UNDEFINED;
    return done ? MAL_VALUE_EMPTY : value;
}

/*
 * The words of a record in the frame whose loop has pinned its collection, or null. Such a
 * step runs no code and only moves the index, so it needs no cursor.
 */
static MalValue *mal_poc_pinned_record(MalValue record) {
    if (mal_value_is_heap(record)) return nullptr;
    MalValue *words = (MalValue *) (uptr) record;
    return words[2] == (MAL_POC_DEFERRED_COLLECTION | MAL_POC_DEFERRED_PINNED) && mal_value_is_int32(words[1])
        ? words : nullptr;
}

/* The next member of a Set, or false for its last step and for a Map. */
static bool mal_poc_pinned_set_step(MalValue *words, MalValue *value) {
    if (!mal_value_is_set_object(words[0])) return false;
    MalSetObject *set = mal_value_to_set_object(words[0]);
    MalSetIter iter = {.storage = mal_set_storage(set), .index = (u32) mal_value_to_i32(words[1])};
    if (!mal_set_iter_next_member(&iter, value)) return false;
    words[1] = mal_poc_cursor_index(iter.index);
    mal_perf_collection_iteration_step(set);
    return true;
}

static __attribute__((noinline)) MalValue mal_poc_pinned_map_entry_end(MalValue *words) {
    // Drop the pin before compacting, which may allocate. The frame still owns the Map.
    MalValue source = words[0];
    MalRootSpan span;
    mal_gc_root(&span, &source, 1);
    MalMapObject *map = mal_value_to_map_object(source);
    words[2] = MAL_POC_DEFERRED_COLLECTION | MAL_POC_DEFERRED_DONE;
    mal_map_storage_unpin(map->entries);
    mal_map_object_compact(map);
    mal_gc_unroot(&span);
    return MAL_VALUE_EMPTY;
}

/*
 * The cells of the next entry of a record of entries, and null once there is none. No code
 * ever gets the array that holds them.
 */
static const MalValue *mal_poc_entries_step(MalValue record) {
    const MalArrayObject *cells = mal_value_to_array_object(mal_poc_record_load(record, 0));
    u32 index = (u32) mal_value_to_i32(mal_poc_record_load(record, 1));
    if (index >= cells->length) return nullptr;
    mal_poc_record_store(record, 1, mal_poc_cursor_index((u64) index + 2));
    return &cells->elements[index];
}

static bool mal_poc_record_of_entries(MalValue record) {
    return mal_poc_record_load(record, 2) == MAL_POC_DEFERRED_ENTRIES;
}

static inline MalValue mal_poc_iterator_resumed_value(
    MalVm *vm, int resumed, MalValue value, bool done
) {
    if (resumed < 0) return MAL_VALUE_UNDEFINED;
    if (resumed == 2) {
        MalValue result = value;
        value = MAL_VALUE_UNDEFINED;
        if (!mal_vm_iterator_read_result(vm, result, &value, &done)) return MAL_VALUE_UNDEFINED;
    }
    return done ? MAL_VALUE_EMPTY : value;
}

static __attribute__((noinline)) MalValue mal_poc_iterator_first_value(
    MalVm *vm, MalValue record, MalValue flags, bool skip) {
    if (flags == MAL_POC_FRAME_GENERATOR_DONE) return MAL_VALUE_EMPTY;
    MalValue *words = (MalValue *) (uptr) record;
    MalValue value = words[1];
    mal_gc_write_barrier(value);
    words[1] = vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE_NEXT];
    words[2] = vm->gc_stress_enabled ? MAL_VALUE_EMPTY : MAL_POC_FRAME_GENERATOR;
    if (flags == MAL_POC_FRAME_GENERATOR_FIRST) return skip ? MAL_VALUE_UNDEFINED : value;
    bool done = false;
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    bool ok = mal_vm_iterator_read_result_general(vm, value, skip ? nullptr : &value, &done);
    mal_gc_unroot(&root);
    return done && ok ? MAL_VALUE_EMPTY : ok && !skip ? value : MAL_VALUE_UNDEFINED;
}

static __attribute__((noinline)) MalValue mal_poc_iterator_step_general(
    MalVm *vm, MalValue record_value, MalValue flags
) {
    MAL_POC_HELPER_VALUES(vm, iteratorStep, record_value);
    if (__builtin_expect(vm->gc_stress_enabled, 0)) {
        mal_gc_safepoint(vm);
        flags = mal_poc_record_load(record_value, 2);
    }
    if (flags < MAL_POC_FRAME_GENERATOR) {
        MalValue *pinned_words = mal_poc_pinned_record(record_value);
        MalValue member;
        if (pinned_words != nullptr && mal_poc_pinned_set_step(pinned_words, &member)) return MAL_OPERATION_RESULT(member);
        i32 parts = mal_poc_entry_parts(record_value);
        if (parts >= 0) {
            if (parts == MAL_POC_ENTRY_PARTS) return MAL_VALUE_EMPTY;
            mal_poc_record_store(record_value, 2, MAL_POC_ENTRY_CURSOR + (u64) parts + 1);
            return MAL_OPERATION_RESULT(mal_poc_record_load(record_value, parts));
        }
        if (mal_poc_record_of_entries(record_value)) {
            const MalValue *entry = mal_poc_entries_step(record_value);
            return MAL_OPERATION_RESULT(entry == nullptr ? MAL_VALUE_EMPTY
                : mal_value_from_array_object(mal_intrinsic_new_dense_pair(vm, entry[0], entry[1])));
        }
        MalDeferredValuesCursor cursor = mal_poc_cursor_of(record_value);
        bool pinned = cursor.pinned;
        MalValue source = mal_poc_record_load(record_value, 0);
        MalValue value;
        bool done;
        if (!mal_vm_deferred_values_try_step(vm, source, &cursor, &value, &done))
            return MAL_OPERATION_RESULT(mal_poc_deferred_step_slow(vm, record_value, source, &cursor));
        if (done || cursor.pinned != pinned) mal_poc_record_store(record_value, 2, mal_poc_cursor_flags(&cursor));
        if (done) return MAL_VALUE_EMPTY;
        mal_poc_record_store(record_value, 1, mal_poc_cursor_index(cursor.index));
        return MAL_OPERATION_RESULT(value);
    }
    if (__builtin_expect(flags - MAL_POC_FRAME_GENERATOR_FIRST <= 2, 0))
        return MAL_OPERATION_RESULT(mal_poc_iterator_first_value(vm, record_value, flags, false));
    MalIteratorRecord record = mal_poc_record_of(record_value);
    MalValue value = MAL_VALUE_UNDEFINED;
    bool done = false;
    if (mal_value_is_heap_type(record.iterator, MAL_HEAP_GENERATOR_OBJECT)) {
        int resumed = mal_generator_try_iterator_resume(
            vm, record.iterator, record.next_method, MAL_VALUE_UNDEFINED, MAL_GENERATOR_RESUME_NEXT, &value, &done);
        if (resumed != 0) return MAL_OPERATION_RESULT(mal_poc_iterator_resumed_value(vm, resumed, value, done));
    }
    // Most steps of a builtin iterator run no code and allocate nothing, so they need no roots.
    MalIteratorObject *cursor = mal_vm_iterator_exact_cursor(&record);
    if (cursor != nullptr && mal_vm_iterator_try_step_in_place(cursor, &value, &done)) return MAL_OPERATION_RESULT(value);
    MalRootSpan span;
    mal_gc_root(&span, (MalValue *) &record, 2);
    bool stepped;
    if (cursor != nullptr) {
        MAL_OPERATION_NATIVE_ENTRY(vm, record.next_method);
        stepped = mal_vm_iterator_step_protocol_cursor(vm, cursor, &record, &value, &done);
    } else {
        stepped = mal_vm_iterator_step(vm, &record, &value, &done);
    }
    mal_gc_unroot(&span);
    if (!stepped) return MAL_VALUE_UNDEFINED;
    return MAL_OPERATION_RESULT(done ? MAL_VALUE_EMPTY : value);
}

#if !MAL_REALMS
static __attribute__((noinline)) MalValue mal_poc_iterator_step_generator(
    MalVm *vm, MalValue record_value, MalGeneratorObject *generator
) {
    MAL_POC_HELPER_VALUES(vm, iteratorStep, record_value);
    MalCoroutineActivation *activation = &generator->activation;
    // The caller's framed record roots the owner. Its compiled entry stays fixed.
    MalValue yielded = mal_vm_call_compiled_coroutine(vm, &generator->object.header, activation,
        activation->frame.function, MAL_VALUE_UNDEFINED, MAL_GENERATOR_RESUME_NEXT);
    if (mal_generator_take_direct_yield(vm, activation, yielded)) return MAL_OPERATION_RESULT(yielded);

    MalValue value = MAL_VALUE_UNDEFINED;
    bool done = false;
    int resumed = mal_generator_finish_iterator_resume(vm, generator, &value, &done);
    return MAL_OPERATION_RESULT(mal_poc_iterator_resumed_value(vm, resumed, value, done));
}
#endif

static inline MalValue mal_poc_iterator_step_byte(
    MalVm *vm, MalValue record_value, bool is_signed
) {
    MAL_POC_HELPER_VALUES(vm, iteratorStep, record_value);
    if (__builtin_expect(vm->gc_stress_enabled, 0)) mal_gc_safepoint(vm);
    const MalValue *words = (const MalValue *) (uptr) record_value;
    MalIteratorObject *iterator = mal_value_to_iterator_object(words[0]);
    MAL_OPERATION_NATIVE_ENTRY(vm, words[1]);
    if (iterator->done) return MAL_OPERATION_RESULT(MAL_VALUE_EMPTY);

    const MalTypedArrayObject *view = mal_value_to_typed_array_object(iterator->target);
    // The backing store can move or detach between two steps, even on a fixed view.
    const byte *data = view->buffer->data;
    if (data == nullptr) return MAL_VALUE_UNDEFINED;
    u64 index = iterator->index;
    if (index >= view->length) {
        iterator->done = true;
        return MAL_OPERATION_RESULT(MAL_VALUE_EMPTY);
    }
    u8 element = data[view->byte_offset + index];
    iterator->index = index + 1;
    return MAL_OPERATION_RESULT(mal_value_from_i32(is_signed ? (i8) element : element));
}

static __attribute__((noinline)) MalValue mal_poc_iterator_step_framed(
    MalVm *vm, MalValue record_value, MalValue flags
) {
#if !MAL_REALMS
    if (flags == MAL_POC_FRAME_GENERATOR) {
        const MalValue *words = (const MalValue *) (uptr) record_value;
        MalGeneratorObject *generator = (MalGeneratorObject *) mal_value_to_object(words[0]);
        if (generator->activation.state <= MAL_GENERATOR_SUSPENDED_YIELD &&
            !vm->isolate->gc_marking_active && vm->completion.kind != MAL_COMPLETION_THROW)
            return mal_poc_iterator_step_generator(vm, record_value, generator);
        return mal_poc_iterator_step_general(vm, record_value, flags);
    }
#endif
    MalValue value = mal_poc_iterator_step_byte(
        vm, record_value, flags == MAL_POC_FRAME_SIGNED_BYTE_ITERATOR);
    return value != MAL_VALUE_UNDEFINED ? value
                                        : mal_poc_iterator_step_general(vm, record_value, flags);
}

// Both calls are in tail position, so a step without one of these markers needs no frame here.
MalValue mal_poc_iterator_step(MalVm *vm, MalValue record_value) {
    MalValue flags = mal_poc_record_load(record_value, 2);
    bool framed = (flags & ~1ULL) == MAL_POC_FRAME_BYTE_ITERATOR;
#if !MAL_REALMS
    // Only the framed acquisition sets this marker.
    framed |= flags == MAL_POC_FRAME_GENERATOR;
#endif
    if (__builtin_expect(framed, 0)) return mal_poc_iterator_step_framed(vm, record_value, flags);
    return mal_poc_iterator_step_general(vm, record_value, flags);
}

static __attribute__((noinline)) MalValue mal_poc_iterator_step_entry_slow(
    MalVm *vm, MalValue record_value, MalValue *entry
) {
    MAL_POC_HELPER_VALUES(vm, iteratorStepEntry, record_value);
    mal_poc_stress_effect(vm);
    // Taking an entry apart looks up what iterates an Array, before anything else runs.
    if (mal_vm_array_iteration_intact(vm)) {
        MalValue first;
        MalValue second;
        bool done = false;
        bool taken;
        if (mal_poc_record_deferred(record_value)) {
            if (mal_poc_record_of_entries(record_value)) {
                const MalValue *cells = mal_poc_entries_step(record_value);
                if (cells == nullptr) return MAL_VALUE_EMPTY;
                entry[0] = cells[0];
                entry[1] = cells[1];
                return MAL_OPERATION_RESULT(MAL_POC_ENTRY_APART);
            }
            MalDeferredValuesCursor cursor = mal_poc_cursor_of(record_value);
            taken = cursor.collection && mal_vm_deferred_values_entry_pair_step(
                vm, mal_poc_record_load(record_value, 0), &cursor, &first, &second, &done);
            if (taken) {
                mal_poc_record_store(record_value, 1, mal_poc_cursor_index(cursor.index));
                mal_poc_record_store(record_value, 2, mal_poc_cursor_flags(&cursor));
            }
        } else {
            MalIteratorRecord record = mal_poc_record_of(record_value);
            taken = mal_vm_iterator_step_collection_entry_pair(vm, &record, &first, &second, &done);
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
        if (taken) {
            if (done) return MAL_VALUE_EMPTY;
            entry[0] = first;
            entry[1] = second;
            return MAL_OPERATION_RESULT(MAL_POC_ENTRY_APART);
        }
    }
    return MAL_OPERATION_RESULT(mal_poc_iterator_step(vm, record_value));
}

MalValue mal_poc_iterator_step_entry(MalVm *vm, MalValue record_value, MalValue *entry) {
    if (!vm->gc_stress_enabled && mal_vm_array_iteration_intact(vm)) {
        MalValue *words = mal_poc_pinned_record(record_value);
        if (words != nullptr && mal_value_is_map_object(words[0])) {
            MalMapObject *map = mal_value_to_map_object(words[0]);
            u32 next = mal_map_object_next_pair(map, (u32) mal_value_to_i32(words[1]), entry);
            if (next == 0) return mal_poc_pinned_map_entry_end(words);
            words[1] = mal_poc_cursor_index(next);
            mal_perf_collection_iteration_step(map);
            return MAL_POC_ENTRY_APART;
        }
    }
    MAL_TAIL_RETURN mal_poc_iterator_step_entry_slow(vm, record_value, entry);
}

MalValue mal_poc_iterator_skip(MalVm *vm, MalValue record_value) {
    MAL_POC_HELPER_VALUES(vm, iteratorSkip, record_value);
    MalValue flags = mal_poc_record_load(record_value, 2);
    if (__builtin_expect(flags - MAL_POC_FRAME_GENERATOR_FIRST <= 2, 0))
        return MAL_OPERATION_RESULT(mal_poc_iterator_first_value(vm, record_value, flags, true));
    // A builtin iterator's result has no getter to observe.
    if (mal_poc_record_deferred(record_value)) return MAL_OPERATION_RESULT(mal_poc_iterator_step(vm, record_value));
    mal_poc_stress_effect(vm);
    MalIteratorRecord record = mal_poc_record_of(record_value);
    MalRootSpan span;
    mal_gc_root(&span, (MalValue *) &record, 2);
    bool done = false;
    bool stepped = mal_vm_iterator_skip(vm, &record, &done);
    mal_gc_unroot(&span);
    return MAL_OPERATION_RESULT(stepped && done ? MAL_VALUE_EMPTY : MAL_VALUE_UNDEFINED);
}

/* Whether all values of the Array iterator can be read from its dense storage. */
static inline bool mal_poc_array_values_copyable(MalVm *vm, const MalArrayObject *array) {
    return !array->dense_deopted &&
        ((!array->dense_maybe_holey && array->dense_count == array->length) ||
         (mal_vm_array_elements_intact(vm) && mal_object_prototype(&array->object) ==
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE])));
}

/* The array of what an array cursor has left when all of it is there to copy, or null. */
static MalArrayObject *mal_poc_dense_rest(MalVm *vm, MalValue record) {
    if (mal_poc_record_load(record, 2) != MAL_POC_ACTIVE_ARRAY_CURSOR) return nullptr;
    MalValue source = mal_poc_record_load(record, 0);
    MalDeferredValuesCursor cursor = mal_poc_cursor_of(record);
    if (!mal_value_is_array_object(source)) return nullptr;
    const MalArrayObject *array = mal_value_to_array_object(source);
    if (cursor.index > array->length) return nullptr;
    u32 start = (u32) cursor.index;
    u32 count = array->length - start;
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]);
    MalArrayObject *rest;
    if (count <= MAL_ARRAY_INLINE_CAPACITY_MAX && !array->dense_maybe_holey &&
        array->dense_count == array->length) {
        rest = mal_array_object_new_from_values(
            &vm->heap, prototype, count == 0 ? nullptr : array->elements + start, count);
    } else {
        if (count > MAL_ARRAY_DENSE_MAX || !mal_poc_array_values_copyable(vm, array)) return nullptr;
        rest = mal_array_object_new_from_range(&vm->heap, prototype, array, start, count, true);
    }
    mal_poc_record_store(record, 2, MAL_POC_DEFERRED_DONE);
    return rest;
}

MalValue mal_poc_iterator_rest(MalVm *vm, MalValue record_value) {
    MAL_POC_HELPER_VALUES(vm, iteratorRest, record_value);
    mal_poc_stress_effect(vm);
    MalValue roots[2] = {record_value, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalArrayObject *rest = mal_poc_dense_rest(vm, record_value);
    if (rest != nullptr) {
        mal_gc_unroot(&span);
        return MAL_OPERATION_RESULT(mal_value_from_array_object(rest));
    }
    roots[1] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    for (;;) {
        MalValue value = mal_poc_iterator_step(vm, record_value);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            roots[1] = MAL_VALUE_UNDEFINED;
            break;
        }
        if (value == MAL_VALUE_EMPTY) break;
        mal_poc_append(vm, roots[1], value);
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
    }
    mal_gc_unroot(&span);
    return MAL_OPERATION_RESULT(roots[1]);
}

/*
 * No code can tell whether the entries exist before the loop gets to them: an object's
 * values are read ahead either way, and nothing else has the array that would hold them.
 */
MalValue mal_poc_entries_iterator(MalVm *vm, MalValue object) {
    MAL_POC_HELPER_VALUES(vm, entriesIterator, object);
    mal_poc_stress_effect(vm);
    MalValue cells[MAL_POC_ENTRY_CELLS];
    for (i32 cell = 0; cell < MAL_POC_ENTRY_CELLS; cell++) cells[cell] = MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, cells, MAL_POC_ENTRY_CELLS);
    MalValue words[MAL_POC_ITERATOR_RECORD_WORDS] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_EMPTY};
    u32 count;
    bool found;
    if (mal_builtin_object_enumeration_snapshot(
            vm, MAL_VALUE_UNDEFINED, object, true, MAL_OBJECT_ENUMERATION_ENTRIES, cells, MAL_POC_ENTRY_CELLS, &count)) {
        found = vm->completion.kind != MAL_COMPLETION_THROW;
        if (found) {
            words[0] = mal_value_from_array_object(mal_array_object_new_from_values(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), cells, count * 2));
            words[1] = mal_poc_cursor_index(0);
            words[2] = MAL_POC_DEFERRED_ENTRIES;
        }
    } else {
        cells[0] = mal_builtin_object_enumerable_entries(vm, object);
        found = vm->completion.kind != MAL_COMPLETION_THROW && mal_poc_acquire_iterator(vm, cells[0], words, false);
    }
    mal_gc_unroot(&span);
    return MAL_OPERATION_RESULT(found ? mal_poc_new_iterator_record(vm, words) : MAL_VALUE_UNDEFINED);
}

/* IteratorClose for a normal completion, or a quiet one that discards what `return` does. */
static void mal_poc_iterator_close_record(MalVm *vm, MalValue record_value, bool normal) {
    bool bare = mal_poc_bare_delegate(record_value);
    if (!bare && mal_poc_record_load(record_value, 2) == MAL_POC_FRAME_GENERATOR_DONE) return;
    if (!bare && mal_poc_record_deferred(record_value)) {
        MalDeferredValuesCursor cursor = mal_poc_cursor_of(record_value);
        if (!cursor.collection &&
            (cursor.string ? mal_vm_string_iteration_intact(vm) : mal_vm_array_iteration_intact(vm)))
            return;
        MalValue source = mal_poc_record_load(record_value, 0);
        MalRootSpan span;
        mal_gc_root(&span, &source, 1);
        i32 parts = mal_poc_entry_parts(record_value);
        if (parts >= 0) {
            MalValue second = mal_poc_record_load(record_value, 1);
            MalRootSpan second_span;
            mal_gc_root(&second_span, &second, 1);
            source = mal_value_from_array_object(mal_intrinsic_new_dense_pair(vm, source, second));
            mal_gc_unroot(&second_span);
            cursor = (MalDeferredValuesCursor) {.index = (u64) parts, .active = true};
        }
        (void) mal_vm_deferred_values_close(vm, source, &cursor, normal);
        mal_gc_unroot(&span);
        return;
    }
    MalIteratorRecord record = bare
        ? (MalIteratorRecord) {record_value, vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE_NEXT]}
        : mal_poc_record_of(record_value);
    MalRootSpan span;
    mal_gc_root(&span, (MalValue *) &record, 2);
    if (normal)
        (void) mal_vm_iterator_close_normal(vm, &record);
    else
        mal_vm_iterator_close(vm, &record);
    mal_gc_unroot(&span);
}

MalValue mal_poc_iterator_close(MalVm *vm, MalValue record_value) {
    MAL_POC_HELPER_VALUES(vm, iteratorClose, record_value);
    mal_poc_stress_effect(vm);
    mal_poc_iterator_close_record(vm, record_value, true);
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_poc_iterator_close_quietly(MalVm *vm, MalValue record_value) {
    MAL_POC_HELPER_VALUES(vm, iteratorCloseQuietly, record_value);
    mal_poc_stress_effect(vm);
    mal_poc_iterator_close_record(vm, record_value, false);
    // A termination is no exception the close may discard.
    if (!mal_gc_terminating())
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    return MAL_VALUE_UNDEFINED;
}

static void mal_poc_destructure_record(
    MalVm *vm, MalValue record, MalValue *out, i32 count, i32 skipped) {
    bool done = false;
    for (i32 index = 0; index < count && !done; index++) {
        bool elision = index < 31 && (skipped >> index & 1) != 0;
        MalValue value = elision ? mal_poc_iterator_skip(vm, record) : mal_poc_iterator_step(vm, record);
        done = mal_value_is_empty(value) || vm->completion.kind == MAL_COMPLETION_THROW;
        if (!done && !elision) out[index] = value;
    }
    if (!done) (void) mal_poc_iterator_close(vm, record);
}

static inline __attribute__((always_inline)) void mal_poc_destructure_steps(
    MalVm *vm, MalValue iterable, MalValue *out, int32_t count, int32_t skipped
) {
    for (int32_t index = 0; index < count; index++) out[index] = MAL_VALUE_UNDEFINED;
    // The record and the values read so far stay rooted while the protocol runs code.
    MalValue words[MAL_POC_ITERATOR_RECORD_WORDS] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_EMPTY};
    MalRootSpan span;
    mal_gc_root(&span, words, MAL_POC_ITERATOR_RECORD_WORDS);
    MalRootSpan outputs;
    mal_gc_root(&outputs, out, count);
    if (mal_poc_acquire_iterator(vm, iterable, words, true)) {
        mal_poc_destructure_record(vm, (MalValue) (uptr) words, out, count, skipped);
    }
    // The cached dispatch that calls the iterator's methods is also that of compiled
    // calls, whose caller polls, so it doesn't poll itself.
    (void) mal_vm_poll_returned(vm, MAL_VALUE_UNDEFINED);
    mal_gc_unroot(&outputs);
    mal_gc_unroot(&span);
}

void mal_poc_destructure(MalVm *vm, MalValue iterable, MalValue *out, int32_t count) {
    MAL_POC_HELPER_VALUES(vm, destructure, iterable);
    mal_poc_destructure_steps(vm, iterable, out, count, 0);
}

void mal_poc_destructure_skipping(MalVm *vm, MalValue iterable, MalValue *out, int32_t count, int32_t skipped) {
    MAL_POC_HELPER_VALUES(vm, destructureSkipping, iterable);
    mal_poc_destructure_steps(vm, iterable, out, count, skipped);
}

__attribute__((noinline)) MalValue mal_poc_destructure_generator_call(
    MalVm *vm, const MalValue *words, i32 argc, MalValue *out, i32 call_position) {
    MAL_POC_HELPER_VECTOR(vm, destructureGeneratorCall, words, argc);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalPocFirstGenerator start = mal_poc_first_generator(
        vm, words[0], __builtin_frame_address(0), call_position);
    i32 count = mal_value_to_i32(words[2]);
    i32 skipped = mal_value_to_i32(words[3]);
    for (i32 index = 0; index < count; index++) out[index] = MAL_VALUE_UNDEFINED;
    MalValue record[MAL_POC_ITERATOR_RECORD_WORDS] = {
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_EMPTY,
    };
    MalRootSpan record_roots, results;
    mal_gc_root(&record_roots, record, 2);
    mal_gc_root(&results, out, count);
    if (mal_poc_generator_iterator_open(vm, &start, words[1], words + 4, argc - 4, record))
        mal_poc_destructure_record(vm, (MalValue) (uptr) record, out, count, skipped);
    (void) mal_vm_poll_returned(vm, MAL_VALUE_UNDEFINED);
    mal_gc_unroot(&results);
    mal_gc_unroot(&record_roots);
    return MAL_VALUE_UNDEFINED;
}

/*
 * At most how many values a spread of `source` gives, for a source whose iteration runs no
 * code: a Set, a Map or a String that `cursor` admitted. A String has fewer when a
 * surrogate pair makes one value.
 */
static u32 mal_poc_spread_bound(MalValue source, const MalDeferredValuesCursor *cursor) {
    usize bound = cursor->string ? mal_string_length(mal_value_to_string(source))
        : mal_value_is_set_object(source) ? mal_set_object_size(mal_value_to_set_object(source))
        : mal_map_object_size(mal_value_to_map_object(source));
    return bound <= UINT32_MAX / 4 ? (u32) bound : 0;
}

/*
 * Appends all values of such a source to an array that only this code has. The members of
 * a Set need no pin of their storage, since nothing can change it meanwhile.
 */
static bool mal_poc_spread_bounded(
    MalVm *vm, MalArrayObject *array, MalValue source, MalDeferredValuesCursor *cursor
) {
    u32 bound = mal_poc_spread_bound(source, cursor);
    if (bound == 0 || array->dense_deopted || array->length != array->dense_count ||
        array->length > UINT32_MAX / 4 || !mal_array_object_dense_reserve(array, array->length + bound))
        return false;
    if (mal_value_is_set_object(source)) {
        MalSetStorage *storage = mal_set_storage(mal_value_to_set_object(source));
        const MalValue *dense = mal_set_storage_dense_members(storage);
        if (dense != nullptr) return mal_array_object_dense_append_many(array, dense, bound);
        MalSetIter members;
        mal_set_iter_init(&members, storage);
        MalValue member;
        while (mal_set_iter_next_member(&members, &member))
            mal_array_object_fresh_dense_append_reserved(array, member);
        return true;
    }
    MalValue value;
    bool done = false;
    while (mal_vm_deferred_values_step(vm, source, cursor, &value, &done) && !done)
        mal_array_object_fresh_dense_append_reserved(array, value);
    return true;
}

/* Every value `iterable` yields, appended to `array`. */
static void mal_poc_array_spread(MalVm *vm, MalValue array, MalValue iterable, MalValue name) {
    // The array, then the source or the record, then the value in flight stay rooted while
    // the protocol runs code.
    MalValue roots[4] = {array, iterable, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    if (mal_value_is_string(iterable) &&
        mal_vm_append_latin1_string_values(vm, mal_value_to_array_object(array), iterable)) {
        mal_gc_unroot(&span);
        return;
    }
    MalIteratorRecord *record = (MalIteratorRecord *) &roots[1];
    MalDeferredValuesCursor cursor;
    if (mal_vm_deferred_iterable_values_begin(vm, iterable, &cursor)) {
        const MalArrayObject *source =
            cursor.collection || cursor.string ? nullptr : mal_value_to_array_object(iterable);
        MalArrayObject *target = mal_value_to_array_object(array);
        bool done = source != nullptr && mal_poc_array_values_copyable(vm, source) &&
            mal_array_object_dense_build_range(target, target->length, source, 0, source->length, false, true);
        if (source == nullptr)
            done = mal_poc_spread_bounded(vm, mal_value_to_array_object(array), iterable, &cursor);
        while (!done && vm->completion.kind != MAL_COMPLETION_THROW &&
            mal_vm_deferred_values_step(vm, iterable, &cursor, &roots[3], &done) && !done)
            mal_poc_append(vm, array, roots[3]);
        // A spread doesn't close its iterator, but the storage of a collection stays pinned.
        if (!done && cursor.collection) (void) mal_vm_deferred_values_close(vm, iterable, &cursor, false);
    } else if (mal_vm_get_iterator_with_error(vm, iterable, record, mal_poc_not_spreadable, name) &&
        !mal_vm_iterator_drain_collection_scalars(record, mal_value_to_array_object(array))) {
        for (;;) {
            bool done = false;
            if (!mal_vm_iterator_step_fast(vm, record, &roots[3], &done) || done) break;
            mal_poc_append(vm, array, roots[3]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        }
    }
    mal_gc_unroot(&span);
}

__attribute__((noinline)) MalValue mal_poc_array_from_generator_call(
    MalVm *vm, const MalValue *words, i32 count, i32 call_position) {
    MAL_POC_HELPER_VECTOR(vm, arrayFromGeneratorCall, words, count);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalPocFirstGenerator start = mal_poc_first_generator(
        vm, words[0], __builtin_frame_address(0), call_position);
    MalRootSpan roots;
    mal_gc_root(&roots, start.roots, MAL_FIRST_GENERATOR_ROOTS);
    bool intrinsic = mal_builtin_array_from_is_intrinsic(vm, words[2], words[3]);
    MalValue value = mal_poc_call_first_generator(vm, &start, words[1], words + 4, count - 4, intrinsic);
    MalValue result = MAL_VALUE_UNDEFINED;
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        if (start.roots[MAL_FIRST_GENERATOR_PROTOTYPE] == MAL_VALUE_UNDEFINED) {
            result = mal_poc_invoke(vm, words[2], words[3], &value, 1);
        } else if (start.roots[MAL_FIRST_GENERATOR_OBJECT] == MAL_VALUE_UNDEFINED) {
            result = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
        } else {
            MalValue iterator = start.roots[MAL_FIRST_GENERATOR_OBJECT];
            MalValue first = MAL_VALUE_UNDEFINED;
            bool done = false;
            i32 resumed = mal_generator_finish_iterator_resume(
                vm, (MalGeneratorObject *) mal_value_to_object(iterator), &first, &done);
            first = mal_poc_iterator_resumed_value(vm, resumed, first, done);
            if (vm->completion.kind != MAL_COMPLETION_THROW)
                result = mal_builtin_array_from_started_generator(vm, iterator, first);
        }
    }
    mal_gc_unroot(&roots);
    return MAL_OPERATION_RESULT(result);
}

/* Calls `callee`, whose source text is `name`, with the elements of the array `list`. */
static MalValue mal_poc_call_list(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue list, MalValue name
) {
    if (!mal_value_is_callable(callee)) {
        mal_error_throw_type_words(vm, "%1 is not a function", name, name);
        return MAL_VALUE_UNDEFINED;
    }
    const MalPocDefinition *definition = mal_poc_callee_definition(vm, callee);
    if (definition != nullptr && (definition->flags & MAL_POC_DEFINITION_CLASS))
        return mal_poc_throw_class_call(vm, callee, definition);
    return mal_poc_completion_value(mal_vm_op_call_spread(vm, callee, receiver, list));
}

static MAL_CONSTRUCT_TEXT bool mal_poc_construct_compiled_out_of_line(
    MalVm *vm, MalValue callee, const MalValue *args, i32 count, MalValue new_target, MalValue *result);

/* The operands before the iterable, which are also what the same operation takes before a list. */
static int32_t mal_poc_spread_prefix(int32_t function) {
    return function == MAL_POC_RUNTIME_CONSTRUCT_ITERABLE ? 2 : 3;
}

/* The most arguments that a spread puts next to each other on the stack. */
#define MAL_POC_JOINED_ARGUMENTS 8

static inline __attribute__((always_inline)) MalValue mal_poc_invoke_joined_spread(
    MalVm *vm, int32_t function, const MalValue *joined, int32_t prefix, int32_t count
) {
    return function == MAL_POC_RUNTIME_CALL_ITERABLE
        ? mal_poc_call_script(vm, joined[0], joined[1], joined + prefix, count)
        : function == MAL_POC_RUNTIME_CONSTRUCT_ITERABLE
        ? mal_poc_construct(vm, MAL_POC_RUNTIME_CONSTRUCT, joined, prefix + count)
        : mal_poc_super_construct(vm, MAL_POC_RUNTIME_SUPER_CONSTRUCT, joined, prefix + count);
}

/*
 * `mal_poc_spread` with `count` values in the place of the iterable. Inlined, like what calls
 * it, for an operation that is known.
 */
static inline __attribute__((always_inline)) MalValue mal_poc_spread_joined(
    MalVm *vm, int32_t function, const MalValue *operands, int32_t leading, const MalValue *values, int32_t count
) {
    int32_t prefix = mal_poc_spread_prefix(function);
    // What runs may take the values from the array that they come from.
    MalValue joined[3 + MAL_POC_JOINED_ARGUMENTS];
    for (int32_t index = 0; index < prefix; index++) joined[index] = operands[index];
    MalValue *arguments = joined + prefix;
    for (int32_t index = 0; index < leading; index++) arguments[index] = operands[prefix + 1 + index];
    for (int32_t index = 0; index < count; index++) arguments[leading + index] = values[index];
    MalRootSpan span;
    mal_gc_root(&span, arguments, leading + count);
    MalValue result = mal_poc_invoke_joined_spread(vm, function, joined, prefix, leading + count);
    mal_gc_unroot(&span);
    return result;
}

/* The fixed-capacity VM stack keeps these copies rooted and stable as the callee reenters. */
static __attribute__((noinline)) MalValue mal_poc_invoke_wide_arguments(
    MalVm *vm, int32_t function, const MalValue *operands, int32_t leading,
    const MalValue *values, int32_t count
) {
    int32_t prefix = mal_poc_spread_prefix(function);
    i32 base = vm->value_stack_size;
    MalValue *joined = &vm->value_stack[base];
    for (i32 index = 0; index < prefix; index++) joined[index] = operands[index];
    for (i32 index = 0; index < leading; index++) joined[prefix + index] = operands[prefix + 1 + index];
    if (count != 0) memcpy(joined + prefix + leading, values, (usize) count * sizeof(*values));
    vm->value_stack_size = base + prefix + leading + count;
    MalValue result = mal_poc_invoke_joined_spread(vm, function, joined, prefix, leading + count);
    vm->value_stack_size = base;
    return result;
}

static void mal_poc_spread_started_generator(MalVm *vm, MalValue array, MalValue generator);

static __attribute__((noinline)) MalValue mal_poc_spread_iterated(
    MalVm *vm, int32_t function, const MalValue *operands, int32_t leading, MalValue generator) {
    int32_t prefix = mal_poc_spread_prefix(function);
    MalValue listed[4] = {operands[0], operands[1], operands[2], MAL_VALUE_UNDEFINED};
    MalValue *list = &listed[prefix];
    *list = mal_poc_array_new(vm, operands + prefix + 1, leading);
    MalRootSpan span;
    mal_gc_root(&span, list, 1);
    if (generator == MAL_VALUE_EMPTY)
        mal_poc_array_spread(vm, *list, operands[prefix], MAL_VALUE_UNDEFINED);
    else
        mal_poc_spread_started_generator(vm, *list, generator);
    MalValue result = MAL_VALUE_UNDEFINED;
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        result = function == MAL_POC_RUNTIME_CALL_ITERABLE
            ? mal_poc_call_list(vm, operands[0], operands[1], *list, operands[2])
            : function == MAL_POC_RUNTIME_CONSTRUCT_ITERABLE
            ? mal_poc_runtime_constructSpread(vm, MAL_POC_RUNTIME_CONSTRUCT_SPREAD, listed, prefix + 1)
            : mal_poc_runtime_superConstructSpread(vm, MAL_POC_RUNTIME_SUPER_CONSTRUCT_SPREAD, listed, prefix + 1);
    mal_gc_unroot(&span);
    return result;
}

static inline __attribute__((always_inline)) MalValue mal_poc_spread_of(
    MalVm *vm, int32_t function, const MalValue *operands, int32_t count
) {
    int32_t prefix = mal_poc_spread_prefix(function);
    int32_t leading = count - prefix - 1;
    mal_poc_stress_effect(vm);
    MalDeferredValuesCursor cursor;
    // The error for another callee comes after the iteration.
    if ((function != MAL_POC_RUNTIME_CALL_ITERABLE || mal_value_is_callable(operands[0])) &&
        mal_vm_deferred_array_values_try_begin(vm, operands[prefix], &cursor)) {
        // Without a hole no step of the iteration runs code.
        const MalArrayObject *source = mal_value_to_array_object(operands[prefix]);
        if (!source->dense_maybe_holey && !source->dense_deopted && source->dense_count == source->length) {
            u64 count = (u64) leading + source->length;
            if (count <= MAL_POC_JOINED_ARGUMENTS)
                return mal_poc_spread_joined(
                    vm, function, operands, leading, source->elements, (int32_t) source->length);
            if (count + prefix <= (u64) (vm->value_stack_capacity - vm->value_stack_size))
                return mal_poc_invoke_wide_arguments(
                    vm, function, operands, leading, source->elements, (int32_t) source->length);
        }
    }
    return mal_poc_spread_iterated(vm, function, operands, leading, MAL_VALUE_EMPTY);
}

MalValue mal_poc_spread(MalVm *vm, int32_t function, const MalValue *operands, int32_t count) {
    MAL_POC_OPERATION_SCOPE(vm, MAL_POC_ASSERT_SPREAD, function, operands, count);
    if (count <= mal_poc_spread_prefix(function)) abort();
    if (function == MAL_POC_RUNTIME_CALL_ITERABLE)
        return MAL_OPERATION_RESULT(mal_poc_spread_of(vm, MAL_POC_RUNTIME_CALL_ITERABLE, operands, count));
    return MAL_OPERATION_RESULT(mal_poc_spread_of(vm, function, operands, count));
}

/* `mal_poc_spread_rest` with an array, which it builds first when there is none. */
static __attribute__((noinline)) MalValue mal_poc_spread_built(
    MalVm *vm, int32_t function, MalValue *operands, int32_t count, const MalValue *values, int32_t further
) {
    MalValue *list = &operands[mal_poc_spread_prefix(function)];
    MalRootSpan span;
    mal_gc_root(&span, list, 1);
    if (mal_value_is_undefined(*list)) *list = mal_poc_array_new(vm, values, further);
    MalValue result = function == MAL_POC_RUNTIME_SUPER_CONSTRUCT_SPREAD
        ? mal_poc_runtime_superConstructSpread(vm, function, operands, count)
        : mal_poc_spread(vm, function, operands, count);
    mal_gc_unroot(&span);
    return result;
}

MalValue mal_poc_spread_rest(
    MalVm *vm, int32_t function, MalValue *operands, int32_t count, const MalPocArguments *incoming, int32_t first
) {
    MAL_POC_OPERATION_SCOPE(vm, MAL_POC_ASSERT_SPREAD_REST, function, operands, count);
    int32_t prefix = mal_poc_spread_prefix(function);
    int32_t leading = count - prefix - 1;
    int32_t further = incoming->count > first ? incoming->count - first : 0;
    const MalValue *values = further > 0 ? incoming->values + first : nullptr;
    // A default constructor passes on what it got without iterating it.
    if (mal_value_is_undefined(operands[prefix]) &&
        (function == MAL_POC_RUNTIME_SUPER_CONSTRUCT_SPREAD || mal_vm_array_iteration_intact(vm))) {
        bool joins = leading > 0 && (u64) leading + (u64) further <= MAL_POC_JOINED_ARGUMENTS;
        if (function == MAL_POC_RUNTIME_CALL_ITERABLE) {
            if (!mal_value_is_callable(operands[0])) goto build;
            if (leading == 0) return MAL_OPERATION_RESULT(mal_poc_call_script(vm, operands[0], operands[1], values, further));
            if (joins)
                return MAL_OPERATION_RESULT(mal_poc_spread_joined(
                    vm, MAL_POC_RUNTIME_CALL_ITERABLE, operands, leading, values, further));
        } else if (joins) {
            return MAL_OPERATION_RESULT(mal_poc_spread_joined(vm, function, operands, leading, values, further));
        } else if (leading == 0) {
            bool super = function != MAL_POC_RUNTIME_CONSTRUCT_ITERABLE;
            MalValue result;
            mal_poc_stress_effect(vm);
            // As in `mal_poc_super_construct`, which leaves a receiver that is bound to the runtime.
            if ((!super || mal_value_is_empty(operands[2])) &&
                mal_poc_construct_compiled_out_of_line(
                    vm, operands[0], values, further, operands[super ? 1 : 0], &result)) return MAL_OPERATION_RESULT(result);
        }
    }
build:
    return MAL_OPERATION_RESULT(mal_poc_spread_built(vm, function, operands, count, values, further));
}

MalValue mal_poc_get_prototype(MalVm *vm, MalValue object) {
    MAL_POC_HELPER_VALUES(vm, getPrototype, object);
    (void) vm;
    return MAL_OPERATION_RESULT(mal_vm_op_load_prototype(object));
}


// Large Array spreads share the bulk copy without adding live state to short literals.
static __attribute__((noinline)) MalValue mal_poc_array_from_range(
    MalHeap *heap, MalObject *prototype, const MalValue *leading, u32 before,
    const MalArrayObject *source, u32 after
) {
    MalArrayObject *array = mal_array_object_new_joined(
        heap, prototype, leading, before, nullptr, 0, source->length + after);
    if (!mal_array_object_dense_build_range(array, before, source, 0, source->length, false, true)) abort();
    return mal_value_from_array_object(array);
}

static MalValue mal_poc_array_from_parts(
    MalVm *vm, MalValue iterable, MalValue name, u32 after, const MalValue *leading, u32 before) {
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]);
    MalDeferredValuesCursor cursor;
    if (mal_vm_deferred_array_values_try_begin(vm, iterable, &cursor)) {
        const MalArrayObject *source = mal_value_to_array_object(iterable);
        u64 capacity = (u64) before + source->length + after;
        if (!source->dense_maybe_holey && !source->dense_deopted &&
            source->dense_count == source->length && capacity <= MAL_ARRAY_INLINE_CAPACITY_MAX) {
            return mal_value_from_array_object(mal_array_object_new_joined(
                &vm->heap, prototype, leading, before, source, source->length, after));
        }
        if (capacity <= MAL_ARRAY_DENSE_MAX && mal_poc_array_values_copyable(vm, source)) {
            return mal_poc_array_from_range(&vm->heap, prototype, leading, before, source, after);
        }
    }
    u64 bound = mal_vm_deferred_iterable_values_begin(vm, iterable, &cursor) && (cursor.string || cursor.collection)
        ? (u64) mal_poc_spread_bound(iterable, &cursor) + after : 0;
    MalValue array = mal_value_from_array_object(mal_array_object_new_joined(
        &vm->heap, prototype, leading, before, nullptr, 0, (u32) bound));
    MalRootSpan span;
    mal_gc_root(&span, &array, 1);
    mal_poc_array_spread(vm, array, iterable, name);
    mal_gc_unroot(&span);
    return array;
}

MalValue mal_poc_array_from(MalVm *vm, i32 function, const MalValue *operands, i32 count) {
    MAL_POC_HELPER_VECTOR(vm, arrayFrom, operands, count);
    (void) function;
    mal_poc_stress_effect(vm);
    if (count < 3 || !mal_value_is_int32(operands[2])) abort();
    return MAL_OPERATION_RESULT(mal_poc_array_from_parts(
        vm, operands[0], operands[1], (u32) mal_value_to_i32(operands[2]), operands + 3, (u32) count - 3));
}

static void mal_poc_spread_started_generator(MalVm *vm, MalValue array, MalValue generator) {
    if (generator == MAL_VALUE_UNDEFINED) return;
    MalIteratorRecord record = {generator, vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE_NEXT]};
    MalValue values[] = {array, MAL_VALUE_UNDEFINED};
    MalRootSpan roots;
    mal_gc_root(&roots, values, 2);
    bool done = false;
    i32 resumed = mal_generator_finish_iterator_resume(vm,
        (MalGeneratorObject *) mal_value_to_object(generator), &values[1], &done);
    values[1] = mal_poc_iterator_resumed_value(vm, resumed, values[1], done);
    while (vm->completion.kind != MAL_COMPLETION_THROW && values[1] != MAL_VALUE_EMPTY) {
        mal_poc_append(vm, values[0], values[1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW ||
            !mal_vm_iterator_step_fast(vm, &record, &values[1], &done) || done) break;
    }
    mal_gc_unroot(&roots);
}

__attribute__((noinline)) MalValue mal_poc_spread_generator_call(
    MalVm *vm, MalValue *words, i32 count, i32 call_position) {
    MAL_POC_HELPER_VECTOR(vm, spreadGeneratorCall, words, count);
    mal_poc_stress_effect(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    u32 dispatch = (u32) mal_value_to_i32(words[2]);
    i32 argc = (i32) (dispatch >> MAL_POC_GENERATOR_SPREAD_BITS);
    u32 mode = dispatch & ((1U << MAL_POC_GENERATOR_SPREAD_BITS) - 1);
    MalValue *suffix = words + 3 + argc;
    MalPocFirstGenerator start = mal_poc_first_generator(
        vm, words[0], __builtin_frame_address(0), call_position);
    MalRootSpan roots;
    mal_gc_root(&roots, start.roots, MAL_FIRST_GENERATOR_ROOTS);
    MalValue value = mal_poc_call_first_generator(vm, &start, words[1], words + 3, argc, true);
    MalValue result = MAL_VALUE_UNDEFINED;
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        bool started = start.roots[MAL_FIRST_GENERATOR_PROTOTYPE] != MAL_VALUE_UNDEFINED;
        if (mode >= MAL_POC_GENERATOR_SPREAD_CALL) {
            i32 function = mode == MAL_POC_GENERATOR_SPREAD_CALL ? MAL_POC_RUNTIME_CALL_ITERABLE
                : mode == MAL_POC_GENERATOR_SPREAD_CONSTRUCT ? MAL_POC_RUNTIME_CONSTRUCT_ITERABLE
                : MAL_POC_RUNTIME_SUPER_CONSTRUCT_ITERABLE;
            i32 prefix = mal_poc_spread_prefix(function);
            if (started) {
                result = mal_poc_spread_iterated(vm, function, suffix, count - argc - 4 - prefix,
                    start.roots[MAL_FIRST_GENERATOR_OBJECT]);
            } else {
                suffix[prefix] = value;
                result = mal_poc_spread_of(vm, function, suffix, count - argc - 3);
            }
        } else if (mode == MAL_POC_GENERATOR_SPREAD_ARRAY) {
            u32 before = (u32) (count - argc - 5);
            u32 after = (u32) mal_value_to_i32(suffix[1]);
            if (started) {
                result = mal_value_from_array_object(mal_array_object_new_joined(
                    &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
                    suffix + 2, before, nullptr, 0, after));
                mal_poc_spread_started_generator(vm, result, start.roots[MAL_FIRST_GENERATOR_OBJECT]);
            } else {
                result = mal_poc_array_from_parts(vm, value, suffix[0], after, suffix + 2, before);
            }
        } else if (started) {
            mal_poc_spread_started_generator(vm, suffix[0], start.roots[MAL_FIRST_GENERATOR_OBJECT]);
        } else {
            mal_poc_array_spread(vm, suffix[0], value, suffix[1]);
        }
    }
    mal_gc_unroot(&roots);
    return MAL_OPERATION_RESULT(result);
}

/*
 * V8's TypeError for destructuring null or undefined, which names the first
 * property the pattern reads when it has one, and the value by its source text
 * when V8 prints one, or else by its kind.
 */
static void mal_poc_require_destructurable(MalVm *vm, MalValue value, MalValue name, MalValue text) {
    if (!mal_value_is_null(value) && !mal_value_is_undefined(value)) return;
    bool null = mal_value_is_null(value);
    if (!mal_value_is_string(text)) text = value;
    mal_error_throw_type_words(vm, mal_value_is_string(name)
        ? null ? "Cannot destructure property '%1' of '%2' as it is null."
            : "Cannot destructure property '%1' of '%2' as it is undefined."
        : null ? "Cannot destructure '%2' as it is null." : "Cannot destructure '%2' as it is undefined.",
        name, text);
}

void mal_poc_throw_uninitialized(MalVm *vm, MalValue name) {
    MAL_POC_HELPER_VALUES(vm, throwUninitialized, name);
    mal_error_throw_words(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, "Cannot access '%1' before initialization", name, name);
}

MalValue mal_poc_module_read(MalVm *vm, const MalPocDefinition *row, const MalPocName *name, int32_t slot) {
    MAL_POC_HELPER_SCOPE(vm, moduleRead);
    bool var = slot < 0;
    if (var) slot = ~slot;
    bool filled = (slot & (1 << 29)) != 0;
    slot &= ~(1 << 29);
    if (slot >= mal_poc_module_cells(row)) abort();
    i32 index = row->function;
    MalHeapHeader *owner;
    MalValue value = mal_poc_function_state(vm, &index, &owner)->module_cells[index][slot];
    if (filled || value != MAL_VALUE_EMPTY) return MAL_OPERATION_RESULT(value);
    if (!var) mal_poc_throw_name(vm, name, "Cannot access '%1' before initialization");
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_poc_module_binding(MalVm *vm, const MalPocDefinition *row, const MalValue *operands, int32_t operation) {
    if (!mal_value_is_int32(operands[0])) abort();
    i32 slot = mal_value_to_i32(operands[0]);
    bool var = slot < 0;
    if (var) slot = ~slot;
    bool filled = (slot & (1 << 29)) != 0;
    slot &= ~(1 << 29);
    if (slot >= mal_poc_module_cells(row)) abort();
    i32 index = row->function;
    MalHeapHeader *owner;
    MalPocIsolateState *state = mal_poc_function_state(vm, &index, &owner);
    MalValue *cell = &state->module_cells[index][slot];
    switch (operation) {
    case MAL_POC_MODULE_READ:
        if (filled || *cell != MAL_VALUE_EMPTY) return *cell;
        if (!var) mal_poc_throw_uninitialized(vm, operands[1]);
        break;
    case MAL_POC_MODULE_INITIALIZE:
        if (owner != nullptr) mal_gc_write_barrier(*cell);
        *cell = operands[1];
        mal_gc_card(owner, *cell);
        break;
    case MAL_POC_MODULE_ASSIGN:
        if (*cell == MAL_VALUE_EMPTY && !var) mal_poc_throw_uninitialized(vm, operands[1]);
        else {
            if (owner != nullptr) mal_gc_write_barrier(*cell);
            *cell = operands[2];
            mal_gc_card(owner, *cell);
        }
        break;
    default:
        abort();
    }
    return MAL_VALUE_UNDEFINED;
}

static MalValue mal_poc_require_this(MalVm *vm, MalValue receiver) {
    if (mal_value_is_empty(receiver))
        mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE,
            "Must call super constructor in derived class before accessing 'this' or returning from derived constructor");
    return receiver;
}

static void mal_poc_bad_class_heritage(MalVm *vm, MalValue value, bool prototype) {
    mal_error_throw_type_words(vm, prototype
        ? "Class extends value does not have valid prototype property %1"
        : "Class extends value %1 is not a constructor or null", value, value);
}

static MalEnv *mal_poc_context(MalValue value) {
    if (!mal_value_is_heap_type(value, MAL_HEAP_ENV)) abort();
    return (MalEnv *) mal_value_to_heap(value);
}

static i32 mal_poc_context_slot(MalEnv *context, MalValue index) {
    if (!mal_value_is_int32(index)) abort();
    i32 slot = mal_value_to_i32(index);
    if (slot < 0 || slot >= context->slot_count) abort();
    return slot;
}

static MalValue mal_poc_context_allocate(MalVm *vm, MalValue count) {
    if (!mal_value_is_int32(count) || mal_value_to_i32(count) <= 0) abort();
    return mal_value_from_heap(&mal_env_new_detached(vm, mal_value_to_i32(count), MAL_VALUE_EMPTY)->header);
}

static MalValue mal_poc_context_clone(MalVm *vm, MalValue value) {
    MalEnv *source = mal_poc_context(value);
    MalEnv *copy = mal_env_new_detached(vm, source->slot_count, MAL_VALUE_EMPTY);
    // Every overwritten slot is empty, so only the generational barrier is needed.
    for (i32 slot = 0; slot < source->slot_count; slot++) {
        MalValue item = mal_env_slot_load(source, slot);
        mal_env_slot_store(copy, slot, item);
        mal_gc_card(&copy->header, item);
    }
    return mal_value_from_heap(&copy->header);
}

MalValue mal_poc_new_context(MalVm *vm, MalValue count) {
    MAL_POC_HELPER_VALUES(vm, newContext, count);
    mal_poc_stress_effect(vm);
    return MAL_OPERATION_RESULT(mal_poc_context_allocate(vm, count));
}

MalValue mal_poc_copy_context(MalVm *vm, MalValue context) {
    MAL_POC_HELPER_VALUES(vm, copyContext, context);
    mal_poc_stress_effect(vm);
    return MAL_OPERATION_RESULT(mal_poc_context_clone(vm, context));
}

/*
 * The namespace of the module `id`, one per module and phase. A deferred namespace
 * evaluates nothing until the module graph gives it its module's record; reading it
 * before then throws.
 */
static MalValue mal_poc_namespace(MalVm *vm, MalValue id, bool deferred) {
    if (!mal_value_is_string(id)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid module namespace identity");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue *cache = &vm->globals[deferred ? MAL_POC_DEFERRED_NAMESPACES_GLOBAL : MAL_POC_NAMESPACES_GLOBAL];
    if (mal_value_is_undefined(*cache)) {
        *cache = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    }
    MalObject *map = mal_value_to_object(*cache);
    MalKey key;
    if (!mal_vm_value_to_property_key(vm, id, &key)) return MAL_VALUE_UNDEFINED;
    MalPropertyLookup found = mal_object_get_own(map, key);
    if (found.present) return found.desc.value;
    MalValue value = mal_vm_op_create_module_namespace(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (deferred)
        mal_module_namespace_configure_deferred_evaluator(
            vm, mal_value_to_module_namespace_object(value), MAL_VALUE_UNDEFINED);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    bool stored = mal_object_set(map, key, value);
    mal_gc_unroot(&root);
    if (!stored) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    return value;
}

#if MAL_REALMS
/*
 * A module registration's cells live as long as the registration, which the isolate
 * keeps as long as the namespaces that read them.
 */
const MalValue *mal_poc_graph_cell(MalVm *vm, MalValue owner, i32 slot) {
    i32 function = mal_function_object_function_index(mal_value_to_function_object(owner));
    const MalPocDefinition *row = mal_poc_definition_at(vm, function);
    if (row == nullptr || slot >= mal_poc_module_cells(row)) return nullptr;
    MalHeapHeader *code;
    return &mal_poc_function_state(vm, &function, &code)->module_cells[function][slot];
}
#endif

static void mal_poc_populate_namespace(MalVm *vm, MalValue object, MalValue descriptors) {
    if (!mal_value_is_module_namespace_object(object) || !mal_value_is_array_object(descriptors))
        goto invalid;
    MalModuleNamespaceObject *ns = mal_value_to_module_namespace_object(object);
    MalArrayObject *array = mal_value_to_array_object(descriptors);
    if (ns->exports != nullptr || array->length % 3 != 0) goto invalid;
    i32 count = (i32) (array->length / 3);
    if (count == 0) return;
    MalModuleNamespaceExport *exports = calloc((usize) count, sizeof *exports);
    if (exports == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    for (i32 index = 0; index < count; index++) {
        u32 offset = (u32) index * 3;
        MalValue fields[3];
        if (!mal_array_object_dense_get(array, offset, &fields[0]) ||
            !mal_array_object_dense_get(array, offset + 1, &fields[1]) ||
            !mal_array_object_dense_get(array, offset + 2, &fields[2]) ||
            !mal_value_is_string(fields[0])) {
            free(exports);
            goto invalid;
        }
        MalModuleNamespaceExport *entry = &exports[index];
        entry->name = mal_value_to_string(fields[0]);
        entry->slot = -1;
        mal_gc_card(&ns->object.header, fields[0]);
        if (mal_value_is_undefined(fields[2])) {
            entry->value = fields[1];
            mal_gc_card(&ns->object.header, fields[1]);
            continue;
        }
        if (!mal_value_is_function_object(fields[1]) || !mal_value_is_int32(fields[2])) {
            free(exports);
            goto invalid;
        }
        i32 encoded = mal_value_to_i32(fields[2]);
        i32 slot = encoded < 0 ? ~encoded : encoded;
#if MAL_REALMS
        entry->hoisted = encoded < 0;
        entry->cell = mal_poc_graph_cell(vm, fields[1], slot);
        if (entry->cell == nullptr) {
            free(exports);
            goto invalid;
        }
#else
        i32 function = mal_function_object_function_index(mal_value_to_function_object(fields[1]));
        if (function < 1 || function > definition_row_count ||
            slot >= mal_poc_module_cells(definition_rows[function])) {
            free(exports);
            goto invalid;
        }
        entry->hoisted = encoded < 0;
        entry->cell = &mal_poc_state_of(vm)->module_cells[function][slot];
#endif
    }
    // The compiler sorts the names and makes every namespace available before evaluation.
    ns->exports = exports;
    ns->export_count = count;
    return;

invalid:
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid module namespace exports");
}

/*
 * Resets every site cache of the calling isolate named by a lexical binding among a
 * script's declarations, since the binding shadows whatever those caches resolved on
 * the global object. Telling which names the global object has would mean running
 * its prototype chain's traps, and a script declares its bindings once, so the hit
 * paths need no check of their own.
 */
static void mal_poc_forget_lexical_sites(MalVm *vm, const MalValue *entries, i32 count) {
#if MAL_REALMS
    // The sites of code registered at run time cannot be listed, so this outdates every
    // cached row of the realm's global object.
    (void) entries;
    (void) count;
    MalTable *table = mal_object_overflow(mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]));
    if (table != nullptr && ++table->handle_epoch == 0) table->handle_epoch = 1;
#else
    MalPocIsolateState *state = mal_poc_state_of(vm);
    for (i32 function = 1; function <= program_row_count; function++) {
        MalPocSite *sites = state->blocks[function];
        for (i32 index = 0; index < definition_rows[function]->site_count; index++) {
            MalPocSite *site = &sites[index];
            if (site->key == 0) continue;
            for (i32 entry = 0; entry < count; entry++) {
                i32 kind = mal_value_to_i32(entries[entry * 3]);
                if ((kind != MAL_POC_SCRIPT_LET && kind != MAL_POC_SCRIPT_CONST) ||
                    site->key != entries[entry * 3 + 1]) {
                    continue;
                }
                mal_object_unregister_prototype_cache(site->cache);
                memset(site->cache, 0, sizeof site->cache);
                break;
            }
        }
    }
#endif
}

/*
 * GlobalDeclarationInstantiation of a script, whose module body `body` holds its
 * lexical bindings and Annex B flags in cells: every check before any binding exists,
 * in the specification's order. `entries` holds `count` triples, as
 * MAL_POC_RUNTIME_SCRIPT_DECLARATIONS describes.
 */
static void mal_poc_script_declarations(MalVm *vm, MalValue body, const MalValue *entries, i32 count) {
    if (!mal_value_is_function_object(body)) abort();
    i32 function = mal_function_object_function_index(mal_value_to_function_object(body));
#if MAL_REALMS
    const MalPocDefinition *row = mal_poc_definition_at(vm, function);
    if (row == nullptr) abort();
    i32 cell_count = mal_poc_module_cells(row);
    MalHeapHeader *owner;
    MalPocIsolateState *state = mal_poc_function_state(vm, &function, &owner);
    MalValue *cells = cell_count > 0 ? state->module_cells[function] : nullptr;
#else
    if (function < 1 || function > definition_row_count) abort();
    i32 cell_count = mal_poc_module_cells(definition_rows[function]);
    // A program without module cells allocates no cell table.
    MalValue *cells = cell_count > 0 ? mal_poc_state_of(vm)->module_cells[function] : nullptr;
#endif
    for (i32 index = 0; index < count; index++) {
        const MalValue *entry = &entries[index * 3];
        if (!mal_value_is_int32(entry[0]) || !mal_value_is_string(entry[1])) abort();
        i32 kind = mal_value_to_i32(entry[0]);
        bool celled = kind == MAL_POC_SCRIPT_LET || kind == MAL_POC_SCRIPT_CONST ||
            kind == MAL_POC_SCRIPT_BLOCK_FUNCTION;
        if (kind < MAL_POC_SCRIPT_LET || kind > MAL_POC_SCRIPT_BLOCK_FUNCTION ||
            (celled && (!mal_value_is_int32(entry[2]) || mal_value_to_i32(entry[2]) < 0 ||
                mal_value_to_i32(entry[2]) >= cell_count))) {
            abort();
        }
    }
#define MAL_POC_ENTRY_KIND(index) mal_value_to_i32(entries[(index) * 3])
#define MAL_POC_ENTRY_NAME(index) mal_value_to_string(entries[(index) * 3 + 1])
#define MAL_POC_ENTRY_CELL(index) (&cells[mal_value_to_i32(entries[(index) * 3 + 2])])
#define MAL_POC_FAILED() (vm->completion.kind == MAL_COMPLETION_THROW)
    for (i32 index = 0; index < count; index++) {
        i32 kind = MAL_POC_ENTRY_KIND(index);
        if (kind == MAL_POC_SCRIPT_LET || kind == MAL_POC_SCRIPT_CONST)
            mal_vm_check_global_lexical(vm, MAL_POC_ENTRY_NAME(index));
        if (MAL_POC_FAILED()) return;
    }
    for (i32 index = 0; index < count; index++) {
        i32 kind = MAL_POC_ENTRY_KIND(index);
        if (kind == MAL_POC_SCRIPT_FUNCTION || kind == MAL_POC_SCRIPT_VAR)
            mal_vm_check_global_var_name(vm, MAL_POC_ENTRY_NAME(index));
        if (MAL_POC_FAILED()) return;
    }
    for (i32 index = count - 1; index >= 0; index--) {
        if (MAL_POC_ENTRY_KIND(index) == MAL_POC_SCRIPT_FUNCTION)
            mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_FUNCTION_CHECK,
                MAL_POC_ENTRY_NAME(index), MAL_VALUE_UNDEFINED, false);
        if (MAL_POC_FAILED()) return;
    }
    for (i32 index = 0; index < count; index++) {
        if (MAL_POC_ENTRY_KIND(index) == MAL_POC_SCRIPT_VAR)
            mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_VAR_CHECK,
                MAL_POC_ENTRY_NAME(index), MAL_VALUE_UNDEFINED, false);
        if (MAL_POC_FAILED()) return;
    }
    for (i32 index = 0; index < count; index++) {
        if (MAL_POC_ENTRY_KIND(index) != MAL_POC_SCRIPT_BLOCK_FUNCTION) continue;
        MalString *name = MAL_POC_ENTRY_NAME(index);
        bool definable = mal_vm_global_var_definable(vm, name);
        if (definable) mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_VAR, name, MAL_VALUE_UNDEFINED, false);
        if (MAL_POC_FAILED()) return;
        if (definable) *MAL_POC_ENTRY_CELL(index) = MAL_VALUE_TRUE;
    }
    bool lexical = false;
    for (i32 index = 0; index < count; index++) {
        i32 kind = MAL_POC_ENTRY_KIND(index);
        if (kind != MAL_POC_SCRIPT_LET && kind != MAL_POC_SCRIPT_CONST) continue;
#if MAL_REALMS
        mal_vm_declare_owned_global_lexical_cell(vm, MAL_POC_ENTRY_NAME(index),
            MAL_POC_ENTRY_CELL(index), kind == MAL_POC_SCRIPT_CONST, owner);
#else
        mal_vm_declare_global_lexical_cell(
            vm, MAL_POC_ENTRY_NAME(index), MAL_POC_ENTRY_CELL(index), kind == MAL_POC_SCRIPT_CONST);
#endif
        lexical = true;
    }
    if (lexical) mal_poc_forget_lexical_sites(vm, entries, count);
    for (i32 index = 0; index < count; index++) {
        if (MAL_POC_ENTRY_KIND(index) == MAL_POC_SCRIPT_FUNCTION)
            mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_FUNCTION,
                MAL_POC_ENTRY_NAME(index), entries[index * 3 + 2], false);
        if (MAL_POC_FAILED()) return;
    }
    for (i32 index = 0; index < count; index++) {
        if (MAL_POC_ENTRY_KIND(index) == MAL_POC_SCRIPT_VAR)
            mal_vm_declare_global(vm, MAL_GLOBAL_DECLARATION_VAR,
                MAL_POC_ENTRY_NAME(index), MAL_VALUE_UNDEFINED, false);
        if (MAL_POC_FAILED()) return;
    }
#undef MAL_POC_ENTRY_KIND
#undef MAL_POC_ENTRY_NAME
#undef MAL_POC_ENTRY_CELL
#undef MAL_POC_FAILED
}

/* The global environment's DeleteBinding: a lexical binding is never deleted. */
static MalValue mal_poc_delete_global(MalVm *vm, MalValue name) {
    if (!mal_value_is_string(name)) abort();
    if (mal_vm_global_lexical_binding(vm, mal_value_to_string(name)) != nullptr) return MAL_VALUE_FALSE;
    return mal_vm_op_delete_property(vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS], name, false);
}

/*
 * The global environment's HasBinding: a lexical binding counts from its declaration,
 * and looking for a global object property runs no accessor.
 */
static MalValue mal_poc_has_global(MalVm *vm, MalValue name) {
    if (!mal_value_is_string(name)) abort();
    if (mal_vm_global_lexical_binding(vm, mal_value_to_string(name)) != nullptr) return MAL_VALUE_TRUE;
    return mal_vm_in_operator(vm, name, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
}

static _Atomic(MalPocJsonParser) json_parser;

void mal_poc_set_json_parser(MalPocJsonParser parse) {
    atomic_store_explicit(&json_parser, parse, memory_order_relaxed);
}

static MalValue mal_poc_json_module(MalVm *vm, MalValue text) {
    MalPocJsonParser parse = atomic_load_explicit(&json_parser, memory_order_relaxed);
    if (parse == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The JSON installer is unavailable");
        return MAL_VALUE_UNDEFINED;
    }
    return parse(vm, text);
}

/*
 * CreateBytesModule: a Uint8Array over an immutable ArrayBuffer of the file's bytes,
 * which the compiler embeds as padded base64. It reads no global, so a program that
 * replaced `Uint8Array` before an import runs the module still gets one.
 */
static MalValue mal_poc_bytes_module(MalVm *vm, MalValue text) {
    if (!mal_value_is_string(text)) abort();
    usize units = mal_string_length(mal_value_to_string(text));
    u32 length = (u32) (units / 4 * 3);
    for (usize at = units; at > 0 && mal_string_code_unit_at(mal_value_to_string(text), at - 1) == '='; at--)
        length--;
    MalArrayBufferObject *buffer = mal_array_buffer_object_new_uninitialized(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        length, length, false, false, false);
    if (length > 0 && buffer->data == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    u32 bits = 0;
    for (usize at = 0, written = 0; written < length; at++) {
        bits = bits << 6 | (u32) mal_base64_decode_digit(
            mal_string_code_unit_at(mal_value_to_string(text), at), MAL_BASE64_ALPHABET_STANDARD);
        if (at % 4 != 0) buffer->data[written++] = (byte) (bits >> (6 - 2 * (at % 4)));
    }
    buffer->immutable = true;
    MalValue root = mal_value_from_array_buffer_object(buffer);
    MalRootSpan span;
    mal_gc_root(&span, &root, 1);
    MalTypedArrayObject *array = mal_typed_array_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        buffer, MAL_TA_UINT8, 0, length, false);
    mal_gc_unroot(&span);
    return mal_value_from_typed_array_object(array);
}

static MalValue mal_poc_import_meta(MalVm *vm, const MalValue *operands, i32 count) {
    MalValue owner = operands[0];
    bool main = operands[1] == MAL_VALUE_TRUE;
    if (!mal_value_is_function_object(owner)) abort();
    i32 function = mal_function_object_function_index(mal_value_to_function_object(owner));
#if MAL_REALMS
    // A module read from the disk is known by the URL it was requested with.
    char *loaded = nullptr;
    if (mal_vm_is_dynamic_function(function)) {
        MalValue importer = mal_poc_portable_importer(vm, function);
        usize size = 0;
        if (mal_value_is_string(importer)) loaded = (char *) mal_poc_utf8(vm, importer, &size);
        if (loaded == nullptr) return MAL_VALUE_UNDEFINED;
        main = vm->worker_module_url != nullptr && strcmp(loaded, vm->worker_module_url) == 0;
        loaded[strcspn(loaded, "?#")] = '\0';
    } else
#endif
    if (vm->worker_module_function > 0) main = function == vm->worker_module_function;
    const char *url =
#if MAL_REALMS
        loaded != nullptr ? loaded :
#endif
        vm->runtime_image->files[mal_vm_function(vm, function)->file_index];
    char *filename = mal_poc_entry_path(url);
    // Only a module of a `data:` URL has no file.
    if (filename == nullptr && !(mal_vm_is_dynamic_function(function) && strncmp(url, "data:", 5) == 0)) abort();
    MalValue roots[] = {
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    roots[0] = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) url, strlen(url)));
#if MAL_REALMS
    if (loaded != nullptr) roots[0] = mal_poc_portable_importer(vm, function);
    free(loaded);
#endif
    if (filename != nullptr) {
        roots[1] = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) filename, strlen(filename)));
        const char *last = strrchr(filename, '/');
        if (last == nullptr) abort();
        usize length = last == filename ? 1 : (usize) (last - filename);
        roots[2] = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) filename, length));
        free(filename);
    }
    MalValue resolve[] = {roots[0], roots[1], MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
#if MAL_REALMS
    if (mal_vm_is_dynamic_function(function)) resolve[1] = roots[0];
#endif
    if (count == countof(resolve)) memcpy(&resolve[2], &operands[2], 3 * sizeof(MalValue));
    MalCompletion factory = mal_vm_call_value(vm,
        vm->intrinsics[MAL_INTRINSIC_CREATE_IMPORT_META_RESOLVE], MAL_VALUE_UNDEFINED, resolve, count);
    if (factory.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&span);
        return MAL_VALUE_UNDEFINED;
    }
    roots[3] = factory.value;
    MalObject *meta = mal_object_new(&vm->heap, nullptr);
    roots[4] = mal_value_from_object(meta);
    MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    if (mal_value_is_string(roots[1])) {
        mal_intrinsic_define_data(vm, meta, "dirname", roots[2], flags);
        mal_intrinsic_define_data(vm, meta, "filename", roots[1], flags);
    }
    mal_intrinsic_define_data(vm, meta, "main", mal_value_new_boolean(main), flags);
    mal_intrinsic_define_data(vm, meta, "resolve", roots[3], flags);
    mal_intrinsic_define_data(vm, meta, "url", roots[0], flags);
    mal_gc_unroot(&span);
    return roots[4];
}

static MalValue mal_poc_string_code_units(MalVm *vm, MalString *hex) {
    usize length = mal_string_length(hex);
    if (length % 4 != 0) abort();
    const c16 *text = mal_string_code_units(hex);
    c16 *units = malloc(length / 4 * sizeof *units);
    if (units == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    for (usize index = 0; index < length; index += 4) {
        u32 value = 0;
        for (usize nibble = 0; nibble < 4; nibble++) {
            i32 digit = mal_hex_decode_digit((byte) text[index + nibble]);
            if (digit < 0) abort();
            value = (value << 4) | (u32) digit;
        }
        units[index / 4] = (c16) value;
    }
    MalString *result = mal_string_new_copy(&vm->heap, units, length / 4);
    free(units);
    return mal_value_from_string(result);
}

static void mal_poc_clear_cjs_constants(MalCjsModuleSlot *slot) {
    if (slot->constant_guard != nullptr) {
        mal_object_unwatch_own_data(slot->constant_guard);
        mal_gc_write_barrier(*slot->constant_guard);
        *slot->constant_guard = MAL_VALUE_ARRAY_HOLE;
    }
    mal_gc_write_barrier(slot->pending_constants);
    slot->pending_constants = MAL_VALUE_UNDEFINED;
}

static bool mal_poc_read_cjs_data(
    MalVm *vm, MalValue object, MalValue name, MalValue *out
) {
    if (!mal_value_is_heap_type(object, MAL_HEAP_OBJECT) || !mal_value_is_string(name)) return false;
    MalObject *holder = mal_value_to_object(object);
    if (holder->is_arguments || mal_object_is_process_environment(holder)) return false;
    MalKey key;
    if (!mal_vm_to_property_query(vm, name, &key)) return false;
    MalPropertyLookup own = mal_object_get_own(holder, key);
    if (!own.present || (own.desc.flags & MAL_PROPERTY_ACCESSOR)) return false;
    *out = own.desc.value;
    return true;
}

/* Validate own data before publishing a value that a reader could compare. */
static void mal_poc_finish_cjs_constants(MalVm *vm, MalCjsModuleSlot *slot, MalValue result) {
    if (!mal_value_is_string(slot->pending_constants)) return;
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_poc_clear_cjs_constants(slot);
        return;
    }
    MalValue *guard = slot->constant_guard;
    MalValue roots[] = {result, slot->pending_constants, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_gc_write_barrier(slot->pending_constants);
    slot->pending_constants = MAL_VALUE_UNDEFINED;
    MalValue own;
    MalValue exports = mal_value_from_string(mal_intrinsic_ascii(vm, "exports"));
    if (!mal_poc_read_cjs_data(vm, slot->module_object, exports, &own) ||
        own != result || !mal_value_is_heap_type(result, MAL_HEAP_OBJECT)) goto refused;

    MalCompletion pending = vm->completion;
    roots[2] = mal_module_data_materialize(vm, roots[1], nullptr, 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        // Verification is optional. Its scratch plan cannot become a module error.
        vm->completion = pending;
        goto refused;
    }
    if (!mal_value_is_array_object(roots[2])) goto refused;
    MalArrayObject *entries = mal_value_to_array_object(roots[2]);
    if (entries->dense_count % 2 != 0) goto refused;
    for (u32 entry = 0; entry < entries->dense_count; entry += 2) {
        MalValue predicted = entries->elements[entry + 1];
        MalValue value;
        if (!mal_poc_read_cjs_data(vm, result, entries->elements[entry], &value)) goto refused;
        if (!mal_value_is_array_object(predicted)) {
            if (!mal_ops_same_value(value, predicted)) goto refused;
            continue;
        }
        MalArrayObject *fields = mal_value_to_array_object(predicted);
        if (!mal_value_is_heap_type(value, MAL_HEAP_OBJECT) || fields->dense_count % 2 != 0) goto refused;
        for (u32 field = 0; field < fields->dense_count; field += 2) {
            MalValue property;
            if (!mal_poc_read_cjs_data(vm, value, fields->elements[field], &property) ||
                !mal_ops_same_value(property, fields->elements[field + 1])) goto refused;
        }
        mal_object_watch_own_data(mal_value_to_object(value), guard);
    }
    mal_object_watch_own_data(mal_value_to_object(slot->module_object), guard);
    mal_object_watch_own_data(mal_value_to_object(result), guard);
    *guard = result;
    mal_gc_unroot(&root);
    return;

refused:
    mal_poc_clear_cjs_constants(slot);
    mal_gc_unroot(&root);
}

#if MAL_REALMS
/*
 * A CommonJS module of code registered while the program runs, such as the compiler's own.
 * It requires nothing and belongs to no `require.cache`.
 */
static MalValue mal_poc_require_added_commonjs(MalVm *vm, MalValue wrapper, i32 function) {
    MalHeapHeader *owner;
    MalValue *module = &mal_poc_function_state(vm, &function, &owner)->evaluations[2 * function];
    MalKey key = mal_intrinsic_string_key(vm, "exports");
    if (*module == 0) {
        MalValue args[5] = {
            mal_value_from_object(mal_intrinsic_new_object(vm)), MAL_VALUE_UNDEFINED,
            mal_value_from_object(mal_intrinsic_new_object(vm)), MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        };
        mal_object_set(mal_value_to_object(args[2]), key, args[0]);
        *module = args[2];
        mal_gc_card(owner, args[2]);
        if (mal_vm_call_value(vm, wrapper, args[0], args, countof(args)).kind == MAL_COMPLETION_THROW) {
            *module = 0;
            return MAL_VALUE_UNDEFINED;
        }
    }
    MalValue exports = MAL_VALUE_UNDEFINED;
    mal_vm_get_property(vm, *module, key, &exports);
    return exports;
}

/*
 * What `require.cache` says of a module the program holds. Its entry decides, as in Node:
 * without one the module runs again, and another object's `exports` replace the module's.
 */
static bool mal_poc_commonjs_replaced(MalVm *vm, i32 function, MalValue parent, MalValue *exports) {
    if (vm->module_loader == nullptr) return false;
    char *filename = mal_poc_entry_path(vm->runtime_image->files[vm->runtime_image->functions[function].file_index]);
    if (filename == nullptr) return false;
    MalValue path = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) filename, strlen(filename)));
    free(filename);
    MalCjsModuleSlot *slot = &vm->cjs_registry[commonjs_ids[function]];
    MalValue cached = vm->module_loader->cached(vm, path, slot->loaded ? slot->module_object : MAL_VALUE_UNDEFINED);
    if (!mal_value_is_object(cached)) {
        mal_poc_clear_cjs_constants(slot);
        slot->loaded = false;
        slot->module_object = MAL_VALUE_UNDEFINED;
        return false;
    }
    if (slot->loaded && cached == slot->module_object) return false;
    mal_poc_clear_cjs_constants(slot);
    if (mal_vm_cjs_add_child(vm, parent, cached, true))
        mal_vm_get_property(vm, cached, mal_intrinsic_string_key(vm, "exports"), exports);
    return true;
}
#endif

typedef struct MalPocCjsGetter {
    MalValue value_or_source;
    uptr shape_word;
    u8 slot;
} MalPocCjsGetter;

static bool mal_poc_cjs_descriptor_value(MalValue bridge, MalValue name, MalPocCjsGetter *out) {
    if (!mal_value_is_function_object(bridge) || !mal_value_is_string(name)) return false;
    const MalFunctionObject *outer = mal_value_to_function_object(bridge);
    const MalPocGetterRecipe *forward = mal_poc_getter_recipe(outer);
    const MalEnv *env = outer->creation_env;
    if (forward == nullptr || forward->kind != MAL_POC_GETTER_ELEMENT || env == nullptr ||
        forward->capture >= env->slot_count || forward->operand >= env->slot_count) return false;
    MalValue source = mal_env_slot_load(env, forward->capture);
    MalValue key = mal_env_slot_load(env, forward->operand);
    if (!mal_value_is_heap_type(source, MAL_HEAP_OBJECT) ||
        (key != name && (!mal_value_is_string(key) ||
            !mal_string_equals(mal_value_to_string(name), mal_value_to_string(key))))) return false;
    const MalObject *holder = mal_value_to_object(source);
    if (holder->is_arguments || mal_object_is_process_environment(holder)) return false;
    const MalShape *shape = mal_object_shape(holder);
    i32 found = mal_shape_find(shape, mal_key_from_value(name), MAL_SHAPE_FIND_GET_OWN);
    if (found < 0) return false;
    const MalShapeProp *prop = &shape->props[found];
    if (!(prop->attrs & MAL_PROPERTY_ACCESSOR)) {
        if (holder->storage_kind != MAL_OBJECT_COMPACT) return false;
        *out = (MalPocCjsGetter) {
            .value_or_source = source,
            .shape_word = holder->shape_word & ~MAL_OBJECT_OBSERVED,
            .slot = (u8) prop->slot,
        };
        return true;
    }
    if (prop->attrs & (MAL_PROPERTY_CONFIGURABLE | MAL_SHAPE_DEFERRED_DATA)) return false;
    MalValue getter = mal_object_shaped_accessors(holder, prop->slot).getter;
    if (!mal_value_is_function_object(getter)) return false;
    const MalFunctionObject *leaf = mal_value_to_function_object(getter);
    const MalPocGetterRecipe *capture = mal_poc_getter_recipe(leaf);
    env = leaf->creation_env;
    if (capture == nullptr || capture->kind != MAL_POC_GETTER_CAPTURE ||
        env == nullptr || capture->capture >= env->slot_count) return false;
    MalValue value = mal_env_slot_load(env, capture->capture);
    *out = (MalPocCjsGetter) {.value_or_source = value};
    return value != 0 && value != MAL_VALUE_EMPTY;
}

/* Once the module returns, its non-configurable forwarding getters can retain
 * a captured value beside the original getter. Reflection still sees the same
 * descriptor, and a cycle that reads before publication runs the getter. */
static MAL_RARELY_RUN void mal_poc_certify_cjs_getters(MalVm *vm, MalValue result) {
    if (!mal_value_is_heap_type(result, MAL_HEAP_OBJECT) || vm->completion.kind == MAL_COMPLETION_THROW) return;
    MalObject *object = mal_value_to_object(result);
    if (object->is_arguments || mal_object_is_process_environment(object)) return;
    const MalShape *shape = mal_object_shape(object);
    for (u32 index = 0; index < shape->inline_count; index++) {
        const MalShapeProp *prop = &shape->props[index];
        if ((prop->attrs & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_CONFIGURABLE | MAL_SHAPE_DEFERRED_DATA)) !=
            MAL_PROPERTY_ACCESSOR) continue;
        MalValue getter = mal_object_field_load_shaped(object, prop->slot);
        MalPocCjsGetter access;
        // The raw slot must be a getter without a setter.
        if (!mal_poc_cjs_descriptor_value(getter, prop->key, &access)) continue;
        MalValue roots[] = {result, getter, access.value_or_source};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        MalValue certified = access.shape_word == 0
            ? mal_object_new_certified_accessor(&vm->heap, getter, access.value_or_source)
            : mal_object_new_forwarding_accessor(&vm->heap,
                getter, access.value_or_source, access.shape_word, access.slot);
        mal_object_field_store(object, prop->slot, certified);
        mal_gc_unroot(&root);
    }
}

static MalValue mal_poc_require_commonjs(MalVm *vm, MalValue wrapper, MalValue parent) {
    i32 function = mal_value_is_function_object(wrapper)
        ? mal_function_object_function_index(mal_value_to_function_object(wrapper)) : -1;
#if MAL_REALMS
    if (mal_poc_added_function(function)) return mal_poc_require_added_commonjs(vm, wrapper, function);
#endif
    if (function < 1 || function > program_row_count ||
        !(definition_rows[function]->flags & MAL_POC_DEFINITION_COMMONJS)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid CommonJS wrapper");
        return MAL_VALUE_UNDEFINED;
    }
    i32 id = commonjs_ids[function];
#if MAL_REALMS
    MalValue replaced = MAL_VALUE_UNDEFINED;
    if (mal_poc_commonjs_replaced(vm, function, parent, &replaced)) return replaced;
#endif
    if (vm->cjs_registry[id].loaded)
        return mal_vm_cjs_require_wrapper(vm, id, wrapper, MAL_VALUE_UNDEFINED,
            MAL_VALUE_UNDEFINED, parent, false, nullptr);
    i32 file = vm->runtime_image->functions[function].file_index;
    char *filename = mal_poc_entry_path(vm->runtime_image->files[file]);
    MalValue paths[2] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, paths, countof(paths));
    bool main = filename != nullptr && parent == MAL_VALUE_UNDEFINED &&
        vm->runtime_image->entry_path != nullptr && strcmp(filename, vm->runtime_image->entry_path) == 0;
    if (filename != nullptr) {
        paths[0] = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) filename, strlen(filename)));
        const char *last = strrchr(filename, '/');
        if (last != nullptr) {
            usize size = last == filename ? 1 : (usize) (last - filename);
            paths[1] = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) filename, size));
        }
        free(filename);
    }
    MalModuleDataImage image = mal_poc_prepared_data_image(definition_rows[function]);
    MalValue result = mal_vm_cjs_require_wrapper(vm, id, wrapper, paths[0], paths[1], parent, main,
        image.bytes == nullptr ? nullptr : &image);
    mal_poc_finish_cjs_constants(vm, &vm->cjs_registry[id], result);
    mal_poc_certify_cjs_getters(vm, result);
    mal_gc_unroot(&root);
    return result;
}

/* The path a CommonJS module object holds as its own data, or undefined. */
static MalValue mal_poc_module_filename(MalVm *vm, MalValue module) {
    if (!mal_value_is_object(module)) return MAL_VALUE_UNDEFINED;
    MalPropertyLookup found = mal_object_get_own(
        mal_value_to_object(module), mal_intrinsic_string_key(vm, "filename"));
    return found.present && mal_value_is_string(found.desc.value) ? found.desc.value : MAL_VALUE_UNDEFINED;
}

static MalValue mal_poc_source_builtin_namespace(MalVm *vm, MalString *name);
static MalValue mal_poc_require_module(MalVm *vm, MalValue namespace, MalValue path, MalValue parent,
    bool source_builtin);

static MalValue mal_poc_require_callback(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) receiver;
    (void) nt;
    if (argc < 1 || !mal_value_is_string(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "require expects a module specifier");
        return MAL_VALUE_UNDEFINED;
    }
    MalNativeFunctionObject *require = mal_value_to_native_function_object(callee);
    MalValue edges = mal_native_function_object_get_slot(require, 0);
    MalKey key;
    if (!mal_vm_value_to_property_key(vm, args[0], &key)) return MAL_VALUE_UNDEFINED;
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(edges), key);
    if (found.present) {
        if (mal_value_is_module_namespace_object(found.desc.value)) {
            MalValue paths = mal_native_function_object_get_slot(require, 2);
            MalPropertyLookup path = mal_value_is_object(paths)
                ? mal_object_get_own(mal_value_to_object(paths), key) : (MalPropertyLookup) {0};
            bool source_builtin = mal_poc_source_builtin_namespace(vm, mal_value_to_string(args[0]))
                == found.desc.value;
            return mal_poc_require_module(vm, found.desc.value, path.present ? path.desc.value : MAL_VALUE_UNDEFINED,
                mal_native_function_object_get_slot(require, 1), source_builtin);
        }
        // An alias of a built-in is in the table by the text of the alias.
        if (mal_value_is_string(found.desc.value))
            return mal_node_module_get_linked(vm, mal_value_to_string(found.desc.value));
        if (!mal_value_is_function_object(found.desc.value)) return found.desc.value;
        // The dispatcher's callee root owns the edge table and the selected wrapper.
        mal_gc_native_rooted_begin(vm);
        MalValue result = mal_poc_require_commonjs(
            vm, found.desc.value, mal_native_function_object_get_slot(require, 1));
        mal_gc_native_rooted_end(vm);
        return result;
    }
    MalValue linked = mal_node_module_get_linked(vm, mal_value_to_string(args[0]));
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_undefined(linked)) return linked;
#if MAL_REALMS
    if (vm->module_loader != nullptr) {
        MalValue parent = mal_native_function_object_get_slot(require, 1);
        return vm->module_loader->require(vm, args[0], mal_poc_module_filename(vm, parent), parent);
    }
#endif
    mal_node_module_require_miss(vm, args[0], mal_native_function_object_get_slot(require, 3),
        mal_native_function_object_get_slot(require, 1));
    return MAL_VALUE_UNDEFINED;
}

static bool mal_poc_require_filename(MalVm *vm, MalValue target, MalValue module_file, MalValue *out) {
    char *filename;
    if (mal_value_is_string(module_file)) {
        usize length;
        char *relative = (char *) mal_poc_utf8(vm, module_file, &length);
        if (relative == nullptr) return false;
        char *url = mal_poc_file_url(program_source_root, relative, length);
        free(relative);
        filename = mal_poc_entry_path(url);
        free(url);
    } else if (mal_value_is_function_object(target)) {
        i32 function = mal_function_object_function_index(mal_value_to_function_object(target));
        i32 file = vm->runtime_image->functions[function].file_index;
        filename = mal_poc_entry_path(vm->runtime_image->files[file]);
    } else {
        *out = MAL_VALUE_UNDEFINED;
        return true;
    }
    if (filename == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    MalString *path = mal_string_from_utf8(&vm->heap, (const byte *) filename, strlen(filename));
    free(filename);
    if (path == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    *out = mal_value_from_string(path);
    return true;
}

static MalValue mal_poc_require_function(MalVm *vm, MalValue fields, MalValue module) {
    if (!mal_value_is_array_object(fields)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid require module table");
        return MAL_VALUE_UNDEFINED;
    }
    MalArrayObject *array = mal_value_to_array_object(fields);
    // The edges, the requiring module, and the filename of each target: ES modules are named by it in
    // errors, and `require.resolve` returns it.
    MalValue values[] = {MAL_VALUE_UNDEFINED, module, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    values[0] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    values[2] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    for (u32 index = 0; index < array->length; index += 3) {
        MalValue name, target, module_file;
        if (!mal_array_object_dense_get(array, index, &name) || !mal_value_is_string(name) ||
            !mal_array_object_dense_get(array, index + 1, &target) ||
            !mal_array_object_dense_get(array, index + 2, &module_file)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid require module table");
            goto end;
        }
        MalKey key = mal_key_from_value(name);
        // A linked CommonJS wrapper's decoded path is already in the image.
        // Keep its identity until resolve() asks for the filename as a string.
        bool deferred_filename = false;
        if (mal_value_is_undefined(module_file) && mal_value_is_function_object(target)) {
            i32 index = mal_function_object_function_index(mal_value_to_function_object(target));
            const MalFunction *function = mal_vm_function(vm, index);
            i32 file = function->file_index;
            if (function->commonjs_wrapper && (u32) file < (u32) vm->runtime_image->stack_file_count &&
                vm->runtime_image->stack_files[file] != nullptr) {
                values[4] = target;
                deferred_filename = true;
            }
        }
        if (!deferred_filename && !mal_poc_require_filename(vm, target, module_file, &values[4])) goto end;
        if ((!mal_value_is_undefined(target) && !mal_object_set(mal_value_to_object(values[0]), key, target)) ||
            (!mal_value_is_undefined(values[4]) && !mal_object_set(mal_value_to_object(values[2]), key, values[4]))) {
            mal_vm_throw_allocation_error(vm);
            goto end;
        }
    }
    values[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "require"), 1, mal_poc_require_callback, values, 4));
    // Node's makeRequireFunction: each `require` copies the main module when it is created.
    mal_intrinsic_define_data(vm, mal_value_to_object(values[3]), "main", vm->intrinsics[MAL_INTRINSIC_CJS_MAIN_MODULE],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    if (mal_vm_get_property(vm, module, mal_intrinsic_string_key(vm, "path"), &values[4])) {
        values[5] = mal_node_module_add_require_resolve(
            vm, values[3], values[4], values[2], module, mal_poc_module_filename(vm, module));
        mal_native_function_object_set_slot(mal_value_to_native_function_object(values[3]), 3, values[5]);
    }
end:
    mal_gc_unroot(&root);
    return values[3];
}

static MalValue mal_poc_created_require_load(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *load = mal_value_to_native_function_object(callee);
    MalValue wrapper = mal_native_function_object_get_slot(load, 0);
    return mal_value_is_module_namespace_object(wrapper)
        ? mal_poc_require_module(vm, wrapper, mal_native_function_object_get_slot(load, 1), receiver, false)
        : mal_poc_require_commonjs(vm, wrapper, receiver);
}

static MalValue mal_poc_attach_created_require(MalVm *vm, MalValue require, MalValue fields) {
    if (!mal_value_is_array_object(fields)) abort();
    MalArrayObject *array = mal_value_to_array_object(fields);
    MalValue attach = vm->intrinsics[MAL_INTRINSIC_ATTACH_REQUIRE_TABLE];
    // Without `node:module`, the function called createRequire was one of the program.
    if (array->length == 0 || mal_value_is_undefined(attach)) return require;

    MalValue records[] = {require, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, records, countof(records));
    records[1] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    records[2] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    for (u32 index = 0; index < array->length; index += 3) {
        MalValue name, wrapper, module_file;
        if (!mal_array_object_dense_get(array, index, &name) || !mal_value_is_string(name) ||
            !mal_array_object_dense_get(array, index + 1, &wrapper) ||
            !mal_array_object_dense_get(array, index + 2, &module_file))
            abort();
        MalKey key = mal_key_from_value(name);
        if (!mal_poc_require_filename(vm, wrapper, module_file, &records[3])) {
            mal_gc_unroot(&root);
            return MAL_VALUE_UNDEFINED;
        }
        if (!mal_value_is_undefined(records[3]) &&
            !mal_object_set(mal_value_to_object(records[2]), key, records[3])) goto allocation_error;
        // A file that is only resolved has no target, and a built-in is there by its name.
        if (mal_value_is_undefined(wrapper)) continue;
        if (mal_value_is_string(wrapper)) {
            if (!mal_object_set(mal_value_to_object(records[1]), key, wrapper)) goto allocation_error;
            continue;
        }

        // The native module API invokes a thunk for a lazy target, preserving the
        // wrapper's normal CommonJS identity, cycle handling and failure rollback, or
        // an ES module's synchronous evaluation.
        MalValue slots[] = {wrapper, records[3]};
        MalArrayObject *thunk = mal_intrinsic_new_dense_array(vm, 1);
        records[3] = mal_value_from_array_object(thunk);
        MalNativeFunctionObject *load = mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, ""), 0, mal_poc_created_require_load, slots, 2);
        mal_array_object_store(thunk, mal_key_index(0), mal_value_from_native_function_object(load));
        if (!mal_object_set(mal_value_to_object(records[1]), key, records[3]))
            goto allocation_error;
    }
    mal_vm_call_value(vm, attach, MAL_VALUE_UNDEFINED, records, 3);
    mal_gc_unroot(&root);
    return require;

allocation_error:
    mal_vm_throw_allocation_error(vm);
    mal_gc_unroot(&root);
    return MAL_VALUE_UNDEFINED;
}

/*
 * Node's Module._load for the main module: process.mainModule and the main module
 * of every later `require` are set before the entry's body runs, so a dependency
 * the entry requires during startup already sees it.
 */
static void mal_poc_set_main_module(MalVm *vm, MalValue module) {
    vm->intrinsics[MAL_INTRINSIC_CJS_MAIN_MODULE] = module;
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    if (mal_value_is_object(process))
        mal_intrinsic_define_data(vm, mal_value_to_object(process), "mainModule", module,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
}

enum { MAL_POC_EVAL_RUNNING = 1, MAL_POC_EVAL_FINISHED, MAL_POC_EVAL_FAILED };

static void mal_poc_evaluate_module(MalVm *vm, MalValue body) {
    if (!mal_value_is_function_object(body)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid module body");
        return;
    }
    i32 function = mal_function_object_function_index(mal_value_to_function_object(body));
    if (mal_poc_added_function(function)) {
        MalHeapHeader *owner;
        MalPocIsolateState *state = mal_poc_function_state(vm, &function, &owner);
        MalValue *status = &state->evaluations[2 * function];
        if (*status == mal_value_from_i32(MAL_POC_EVAL_FAILED)) {
            mal_poc_throw(vm, status[1]);
        } else if (*status == 0) {
            *status = mal_value_from_i32(MAL_POC_EVAL_RUNNING);
            MalCompletion result = mal_vm_call_value(vm, body, MAL_VALUE_UNDEFINED, nullptr, 0);
            if (result.kind == MAL_COMPLETION_THROW) {
                status[1] = result.value;
                mal_gc_card(owner, result.value);
                *status = mal_value_from_i32(MAL_POC_EVAL_FAILED);
            } else {
                *status = mal_value_from_i32(MAL_POC_EVAL_FINISHED);
            }
        }
        return;
    }
    if (function < 1 || function > definition_row_count) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid module body");
        return;
    }
    MalValue *stored = &vm->globals[MAL_POC_EVALUATIONS_GLOBAL];
    if (mal_value_is_undefined(*stored)) {
        *stored = mal_value_from_array_object(mal_intrinsic_new_dense_array(
            vm, 2 * (u32) vm->runtime_image->function_count));
    }
    MalArrayObject *cache = mal_value_to_array_object(*stored);
    u32 index = 2 * (u32) function;
    MalValue status;
    if (mal_array_object_dense_get(cache, index, &status) && mal_value_is_int32(status)) {
        if (mal_value_to_i32(status) == MAL_POC_EVAL_FAILED) {
            MalValue error;
            if (!mal_array_object_dense_get(cache, index + 1, &error)) abort();
            mal_poc_throw(vm, error);
        }
        return;
    }
    mal_array_object_store(cache, mal_key_index(index), mal_value_from_i32(MAL_POC_EVAL_RUNNING));
    MalCompletion result = mal_vm_call_value(vm, body, MAL_VALUE_UNDEFINED, nullptr, 0);
    if (result.kind == MAL_COMPLETION_THROW) {
        mal_array_object_store(cache, mal_key_index(index + 1), result.value);
        mal_array_object_store(cache, mal_key_index(index), mal_value_from_i32(MAL_POC_EVAL_FAILED));
    } else {
        mal_array_object_store(cache, mal_key_index(index), mal_value_from_i32(MAL_POC_EVAL_FINISHED));
    }
}

static bool mal_poc_module_graph(MalVm *vm) {
    return vm->runtime_image->global_count > MAL_POC_GRAPH_RECORDS &&
        mal_value_is_array_object(vm->globals[MAL_POC_GRAPH_MODULES]);
}

static i32 mal_poc_module_function(MalValue body) {
    if (!mal_value_is_function_object(body)) return -1;
    i32 function = mal_function_object_function_index(mal_value_to_function_object(body));
#if MAL_REALMS
    if (mal_vm_is_dynamic_function(function)) return function;
#endif
    return function >= 1 && function <= definition_row_count ? function : -1;
}

static MalValue mal_poc_module_evaluate(MalVm *vm, i32 module, i32 parent);

/*
 * A module's requests in the launcher's table, in source order: the index of a
 * module an import evaluates, or its complement for an `import defer`, which
 * evaluates only the module's asynchronous dependencies until its namespace is read.
 */
static i32 mal_poc_request_module(MalValue request) {
    i32 encoded = mal_value_to_i32(request);
    return encoded < 0 ? ~encoded : encoded;
}

static MalArrayObject *mal_poc_module_requests(MalArrayObject *modules, i32 module) {
    MalValue requests = MAL_VALUE_UNDEFINED;
    (void) mal_array_object_dense_get(modules, 2 * (u32) module + 1, &requests);
    return mal_value_to_array_object(requests);
}

/* [[HasTLA]]: the module's body is the async function its evaluation awaits. */
static bool mal_poc_module_has_tla(MalVm *vm, MalArrayObject *modules, i32 module) {
    MalValue body = MAL_VALUE_UNDEFINED;
    (void) mal_array_object_dense_get(modules, 2 * (u32) module, &body);
    i32 function = mal_poc_module_function(body);
    return function > 0 && mal_vm_function(vm, function)->kind == MAL_FUNCTION_KIND_ASYNC;
}

static MalModuleRecordState mal_poc_record_state(MalVm *vm, i32 module) {
    return mal_module_record_state(mal_module_record(vm, MAL_POC_GRAPH_RECORDS + module));
}

/* Scratch for a walk over the module table, one entry per module. */
typedef struct MalPocModuleWalk {
    i32 count;
    u8 *seen;
    i32 *stack;
    i32 *cursor;
} MalPocModuleWalk;

static void mal_poc_walk_start(MalPocModuleWalk *walk, i32 count) {
    walk->count = count;
    walk->seen = calloc((usize) count, sizeof *walk->seen);
    walk->stack = calloc((usize) count, sizeof *walk->stack);
    walk->cursor = calloc((usize) count, sizeof *walk->cursor);
    if (walk->seen == nullptr || walk->stack == nullptr || walk->cursor == nullptr) abort();
}

static void mal_poc_walk_end(MalPocModuleWalk *walk) {
    free(walk->seen);
    free(walk->stack);
    free(walk->cursor);
}

/*
 * GatherAsynchronousTransitiveDependencies of `module`, appended to `list` unless
 * `listed` has them: a depth-first walk over every request that stops at a module
 * with top-level await or one evaluation has already reached. The walk keeps its
 * own stack, so a long chain of imports cannot exhaust the native one.
 */
static void mal_poc_gather_async(MalVm *vm, MalArrayObject *modules, i32 module, i32 *list,
    u8 *listed, i32 *length) {
    MalPocModuleWalk walk;
    mal_poc_walk_start(&walk, (i32) (modules->length / 2));
    i32 depth = 0;
    i32 next = module;
    for (;;) {
        if (next >= 0 && !walk.seen[next]) {
            walk.seen[next] = 1;
            MalModuleRecordState state = mal_poc_record_state(vm, next);
            bool tla = mal_poc_module_has_tla(vm, modules, next);
            if (state.scc_evaluated && (!tla || !state.failed)) {
                // Evaluated already, and nothing to report to the importer.
            } else if (state.status != MAL_MODULE_STATUS_LINKED || tla) {
                if (!listed[next]) {
                    listed[next] = 1;
                    list[(*length)++] = next;
                }
            } else {
                walk.stack[depth] = next;
                walk.cursor[depth++] = 0;
            }
        }
        next = -1;
        if (depth == 0) break;
        i32 top = walk.stack[depth - 1];
        MalArrayObject *requests = mal_poc_module_requests(modules, top);
        i32 at = walk.cursor[depth - 1]++;
        if ((u32) at >= requests->length) {
            depth--;
            continue;
        }
        MalValue request = MAL_VALUE_UNDEFINED;
        (void) mal_array_object_dense_get(requests, (u32) at, &request);
        next = mal_poc_request_module(request);
    }
    mal_poc_walk_end(&walk);
}

/*
 * ReadyForSyncExecution: whether `module` and everything it requests can evaluate
 * now without waiting, so reading its deferred namespace may evaluate it.
 */
static bool mal_poc_ready_for_sync(MalVm *vm, MalArrayObject *modules, i32 module) {
    MalPocModuleWalk walk;
    mal_poc_walk_start(&walk, (i32) (modules->length / 2));
    i32 depth = 0;
    walk.seen[module] = 1;
    walk.stack[depth++] = module;
    bool ready = true;
    while (ready && depth > 0) {
        i32 next = walk.stack[--depth];
        MalModuleRecordState state = mal_poc_record_state(vm, next);
        if (state.scc_evaluated) continue;
        if (state.status != MAL_MODULE_STATUS_LINKED || mal_poc_module_has_tla(vm, modules, next)) {
            ready = false;
            break;
        }
        MalArrayObject *requests = mal_poc_module_requests(modules, next);
        for (u32 at = 0; at < requests->length; at++) {
            MalValue request = MAL_VALUE_UNDEFINED;
            (void) mal_array_object_dense_get(requests, at, &request);
            i32 required = mal_poc_request_module(request);
            if (walk.seen[required]) continue;
            walk.seen[required] = 1;
            walk.stack[depth++] = required;
        }
    }
    mal_poc_walk_end(&walk);
    return ready;
}

/*
 * A module record's initializer: it evaluates the modules the module imports, with
 * the record as their parent, and returns the module's body, undefined for a module
 * without one. A deferred import contributes the asynchronous dependencies its
 * module gathers instead, as InnerModuleEvaluation builds its evaluation list before
 * it evaluates any of them. Slot 0 holds the module's index in the table.
 */
static MalValue mal_poc_module_initialize(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) receiver;
    (void) args;
    (void) argc;
    (void) nt;
    i32 module = mal_value_to_i32(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    MalArrayObject *modules = mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_MODULES]);
    i32 count = (i32) (modules->length / 2);
    MalValue body = MAL_VALUE_UNDEFINED;
    (void) mal_array_object_dense_get(modules, 2 * (u32) module, &body);
    MalArrayObject *requests = mal_poc_module_requests(modules, module);
    i32 *list = calloc((usize) count, sizeof *list);
    u8 *listed = calloc((usize) count, sizeof *listed);
    if (list == nullptr || listed == nullptr) abort();
    i32 length = 0;
    for (u32 at = 0; at < requests->length; at++) {
        MalValue request = MAL_VALUE_UNDEFINED;
        (void) mal_array_object_dense_get(requests, at, &request);
        i32 required = mal_poc_request_module(request);
        if (mal_value_to_i32(request) < 0) {
            mal_poc_gather_async(vm, modules, required, list, listed, &length);
        } else if (!listed[required]) {
            listed[required] = 1;
            list[length++] = required;
        }
    }
    free(listed);
    MalRootSpan span;
    mal_gc_root(&span, &body, 1);
    // Dependencies run module bodies, which may collect: everything held here is rooted.
    mal_gc_native_rooted_begin(vm);
    for (i32 index = 0; index < length; index++) {
        mal_poc_module_evaluate(vm, list[index], MAL_POC_GRAPH_RECORDS + module);
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
    }
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    free(list);
    return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : body;
}

/*
 * Evaluates the module at `module` in the table as a dependency of the record in
 * global `parent`, or as the root of an evaluation when `parent` is -1, which
 * returns its promise. With -2 it is EvaluateModuleSync's Evaluate(), which throws
 * the module's error, or a TypeError when it did not finish.
 */
static MalValue mal_poc_module_evaluate(MalVm *vm, i32 module, i32 parent) {
    i32 record = MAL_POC_GRAPH_RECORDS + module;
    // Only a new record runs its initializer.
    MalValue initializer = MAL_VALUE_UNDEFINED;
    if (!mal_value_is_array_object(mal_module_record(vm, record))) {
        MalValue index = mal_value_from_i32(module);
        initializer = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, ""), mal_poc_module_initialize, &index, 1));
    }
    MalRootSpan root;
    mal_gc_root(&root, &initializer, 1);
    MalValue result = mal_module_evaluate(vm, initializer, MAL_POC_GRAPH_STATUS, MAL_POC_GRAPH_ERROR,
        record, MAL_POC_GRAPH_CONTEXT, parent);
    mal_gc_unroot(&root);
    return result;
}

/*
 * EvaluateModuleSync for the deferred namespace of the module in slot 0: reading
 * one of its exports evaluates the module, unless something it requests is still
 * evaluating or awaits at top level, which nothing could wait for here.
 */
static MalValue mal_poc_evaluate_deferred(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) receiver;
    (void) args;
    (void) argc;
    (void) nt;
    i32 module = mal_value_to_i32(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    MalArrayObject *modules = mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_MODULES]);
    // Every read after the first finds the module evaluated, which skips the walk.
    if (!mal_poc_record_state(vm, module).scc_evaluated && !mal_poc_ready_for_sync(vm, modules, module)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Deferred module is not ready for sync execution");
        return MAL_VALUE_UNDEFINED;
    }
    // The module bodies may collect: this native call holds nothing across them.
    mal_gc_native_rooted_begin(vm);
    (void) mal_poc_module_evaluate(vm, module, -2);
    mal_gc_native_rooted_end(vm);
    return MAL_VALUE_UNDEFINED;
}

static bool mal_poc_module_index(MalValue value, i32 count) {
    return mal_value_is_int32(value) && mal_value_to_i32(value) >= 0 && mal_value_to_i32(value) < count;
}

/* Whether the launcher's tables describe the `count` modules the image has records for. */
static bool mal_poc_module_tables_valid(MalValue modules, MalValue loaded, i32 count) {
    if (count < 1 || !mal_value_is_array_object(modules) || !mal_value_is_array_object(loaded) ||
        mal_value_to_array_object(modules)->length != 2 * (u32) count ||
        mal_value_to_array_object(loaded)->length % 2 != 0)
        return false;
    MalArrayObject *table = mal_value_to_array_object(modules);
    for (u32 index = 0; index < table->length; index += 2) {
        MalValue body, requests;
        if (!mal_array_object_dense_get(table, index, &body) ||
            !mal_array_object_dense_get(table, index + 1, &requests) ||
            (!mal_value_is_undefined(body) && mal_poc_module_function(body) < 0) ||
            !mal_value_is_array_object(requests))
            return false;
        MalArrayObject *imports = mal_value_to_array_object(requests);
        for (u32 at = 0; at < imports->length; at++) {
            MalValue request;
            if (!mal_array_object_dense_get(imports, at, &request) || !mal_value_is_int32(request) ||
                !mal_poc_module_index(mal_value_from_i32(mal_poc_request_module(request)), count))
                return false;
        }
    }
    MalArrayObject *namespaces = mal_value_to_array_object(loaded);
    for (u32 index = 0; index < namespaces->length; index += 2) {
        MalValue namespace, module;
        if (!mal_array_object_dense_get(namespaces, index, &namespace) ||
            !mal_array_object_dense_get(namespaces, index + 1, &module))
            return false;
        if (mal_value_is_string(namespace)) {
            if (!mal_value_is_module_namespace_object(module)) return false;
        } else if (!mal_value_is_module_namespace_object(namespace) || !mal_poc_module_index(module, count)) {
            return false;
        }
    }
    return true;
}

static void mal_poc_rethrow(MalVm *vm, void *data, MalValue argument, bool rejected) {
    (void) data;
    (void) rejected;
    mal_poc_throw(vm, argument);
}

/*
 * The entry failed to evaluate. The exception of a rejected host job is reported as an
 * uncaught rejection and ends the run, as Node ends one whose main module fails.
 */
static MalValue mal_poc_module_graph_failed(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) receiver;
    (void) nt;
    (void) callee;
    mal_vm_enqueue_host_job(vm, mal_poc_rethrow, nullptr, true, argc > 0 ? args[0] : MAL_VALUE_UNDEFINED);
    return MAL_VALUE_UNDEFINED;
}

static i32 mal_poc_loaded_module(MalVm *vm, MalValue namespace) {
    MalArrayObject *loaded = mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_LOADED]);
    for (u32 index = 0; index < loaded->length; index += 2) {
        MalValue candidate, at;
        if (mal_array_object_dense_get(loaded, index, &candidate) && candidate == namespace &&
            mal_array_object_dense_get(loaded, index + 1, &at))
            return mal_value_to_i32(at);
    }
    return -1;
}

/* Named aliases share their module's namespace and evaluation record. */
static MalValue mal_poc_source_builtin_namespace(MalVm *vm, MalString *name) {
    if (!mal_poc_module_graph(vm)) return MAL_VALUE_UNDEFINED;
    MalArrayObject *loaded = mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_LOADED]);
    for (u32 index = 0; index < loaded->length; index += 2) {
        MalValue alias = loaded->elements[index];
        if (mal_value_is_string(alias) && mal_string_equals(name, mal_value_to_string(alias)))
            return loaded->elements[index + 1];
    }
    return MAL_VALUE_UNDEFINED;
}

#if MAL_REALMS
enum { MAL_POC_PREPARED_NAMESPACE, MAL_POC_PREPARED_ERROR, MAL_POC_PREPARED_REGISTRATION,
    MAL_POC_PREPARED_FIELDS };

/*
 * The evaluated namespace of a source built-in the program does not link, from the
 * eval component's prepared image. It evaluates in the program's realm on first use,
 * as a linked built-in's record does wherever its first import comes from, and the
 * isolate keeps its namespace, or the error its evaluation threw, for good. Undefined
 * when no prepared image provides `name` or the program lacks an installer it needs.
 */
static MalValue mal_poc_prepared_builtin(MalVm *vm, MalString *name) {
    MalPocIsolateState *state = mal_poc_state_of(vm);
    const MalPocPreparedBuiltins *builtins = state->prepared_builtins;
    i32 index = builtins == nullptr ? -1 : builtins->find(name);
    if (index < 0) return MAL_VALUE_UNDEFINED;
    if (!mal_value_is_array_object(state->prepared_instances))
        state->prepared_instances = mal_value_from_array_object(
            mal_intrinsic_new_dense_array(vm, (u32) (builtins->count * MAL_POC_PREPARED_FIELDS)));
    u32 at = (u32) (index * MAL_POC_PREPARED_FIELDS);
    MalArrayObject *instances = mal_value_to_array_object(state->prepared_instances);
    MalValue known = MAL_VALUE_UNDEFINED;
    if (mal_array_object_dense_get(instances, at + MAL_POC_PREPARED_ERROR, &known) &&
        !mal_value_is_undefined(known)) {
        mal_poc_throw(vm, known);
        return MAL_VALUE_UNDEFINED;
    }
    if (mal_array_object_dense_get(instances, at + MAL_POC_PREPARED_NAMESPACE, &known) &&
        !mal_value_is_undefined(known))
        return known;
    MalValue roots[2] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalRealm *caller = vm->current_realm;
    mal_realm_switch(vm, vm->initial_realm);
    roots[0] = builtins->load(vm, index, &roots[1]);
    mal_realm_switch(vm, caller);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[0] = MAL_VALUE_UNDEFINED;
        if (!mal_gc_terminating())
            mal_array_object_store(instances, mal_key_index(at + MAL_POC_PREPARED_ERROR), vm->completion.value);
    } else if (!mal_value_is_undefined(roots[0])) {
        mal_array_object_store(instances, mal_key_index(at + MAL_POC_PREPARED_NAMESPACE), roots[0]);
    }
    if (!mal_value_is_undefined(roots[1]))
        mal_array_object_store(instances, mal_key_index(at + MAL_POC_PREPARED_REGISTRATION), roots[1]);
    mal_gc_unroot(&span);
    return roots[0];
}
#endif

/*
 * Whether `module` or anything it requests awaits at top level. Node checks the
 * graph before it evaluates anything, and finds it asynchronous even after its
 * evaluation finished.
 */
static bool mal_poc_graph_has_tla(MalVm *vm, MalArrayObject *modules, i32 module) {
    MalPocModuleWalk walk;
    mal_poc_walk_start(&walk, (i32) (modules->length / 2));
    i32 depth = 0;
    walk.seen[module] = 1;
    walk.stack[depth++] = module;
    bool tla = false;
    while (!tla && depth > 0) {
        i32 next = walk.stack[--depth];
        tla = mal_poc_module_has_tla(vm, modules, next);
        MalArrayObject *requests = mal_poc_module_requests(modules, next);
        for (u32 at = 0; at < requests->length; at++) {
            MalValue request = MAL_VALUE_UNDEFINED;
            (void) mal_array_object_dense_get(requests, at, &request);
            i32 required = mal_poc_request_module(request);
            if (walk.seen[required]) continue;
            walk.seen[required] = 1;
            walk.stack[depth++] = required;
        }
    }
    mal_poc_walk_end(&walk);
    return tla;
}

/* The path that names a CommonJS module in errors. */
static char *mal_poc_parent_path(MalVm *vm, MalValue parent) {
    MalValue filename = mal_poc_module_filename(vm, parent);
    usize length = 0;
    return mal_value_is_string(filename) ? (char *) mal_poc_utf8(vm, filename, &length) : nullptr;
}

static void mal_poc_throw_required(MalVm *vm, MalValue path, MalValue parent, bool cycle) {
    usize length = 0;
    char *required = (char *) mal_poc_utf8(vm, path, &length);
    if (required == nullptr) return;
    char *from = cycle ? mal_poc_parent_path(vm, parent) : nullptr;
    const char *format = cycle
        ? "Cannot require() ES Module %s in a cycle.%s%s%s A cycle involving require(esm) is not allowed "
          "to maintain invariants mandated by the ECMAScript specification. Try making at least part of the "
          "dependency in the graph lazily loaded."
        : "require() cannot be used on an ESM graph with top-level await. Use import() instead. To see "
          "where the top-level await comes from, use --experimental-print-required-tla.\nRequired module: %s";
    const char *open = from == nullptr ? "" : " (from ";
    const char *parent_path = from == nullptr ? "" : from;
    const char *close = from == nullptr ? "" : ")";
    int size = snprintf(nullptr, 0, format, required, open, parent_path, close);
    char *message = size < 0 ? nullptr : malloc((usize) size + 1);
    if (message == nullptr) {
        mal_vm_throw_allocation_error(vm);
    } else {
        snprintf(message, (usize) size + 1, format, required, open, parent_path, close);
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message,
            cycle ? "ERR_REQUIRE_CYCLE_MODULE" : "ERR_REQUIRE_ASYNC_MODULE");
    }
    free(message);
    free(from);
    free(required);
}

static bool mal_poc_namespace_exports(const MalModuleNamespaceObject *ns, MalString *name) {
    for (i32 index = 0; index < ns->export_count; index++)
        if (mal_string_equals(ns->exports[index].name, name)) return true;
    return false;
}

/*
 * Node's facade for a required module with a default export: its exports, read
 * through the same bindings, and `__esModule` set to true, so CommonJS that tools
 * transpiled from ES modules finds its default export.
 */
static MalValue mal_poc_required_facade(MalVm *vm, MalModuleNamespaceObject *ns, MalString *marker) {
    i32 count = ns->export_count + 1;
    MalModuleNamespaceExport *exports = calloc((usize) count, sizeof *exports);
    if (exports == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MalModuleNamespaceExport flag = {.name = marker, .slot = -1, .value = MAL_VALUE_TRUE};
    i32 at = 0;
    bool placed = false;
    for (i32 index = 0; index < ns->export_count; index++) {
        if (!placed && mal_string_compare(marker, ns->exports[index].name) < 0) {
            exports[at++] = flag;
            placed = true;
        }
        exports[at++] = ns->exports[index];
    }
    if (!placed) exports[at] = flag;
    MalModuleNamespaceObject *facade = mal_module_namespace_object_new(&vm->heap, exports, count);
    for (i32 index = 0; index < count; index++)
        mal_gc_card(&facade->object.header, mal_value_from_string(exports[index].name));
    return mal_value_from_module_namespace_object(facade);
}

enum { MAL_POC_REQUIRE_NAMESPACE, MAL_POC_REQUIRE_PATH, MAL_POC_REQUIRE_PARENT,
    MAL_POC_REQUIRE_RESULT, MAL_POC_REQUIRE_ROOTS };

/*
 * Node's require() of an ES module, by its namespace: EvaluateModuleSync of its
 * record, unless its graph awaits at top level or reaches a module still
 * evaluating. The module's "module.exports" export is the result if it has one,
 * otherwise its namespace, or the facade of a namespace with a default export.
 * Every later require returns that same value; a failed evaluation throws its
 * error again. `path` names the module in errors.
 */
static MalValue mal_poc_require_module(MalVm *vm, MalValue namespace, MalValue path, MalValue parent,
    bool source_builtin) {
    i32 module = mal_poc_module_graph(vm) && mal_value_is_string(path) ? mal_poc_loaded_module(vm, namespace) : -1;
    if (module < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid module graph");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue required = vm->globals[MAL_POC_GRAPH_REQUIRED];
    MalValue done = MAL_VALUE_UNDEFINED;
    if (mal_value_is_array_object(required) &&
        mal_array_object_dense_get(mal_value_to_array_object(required), 2 * (u32) module, &done) &&
        done == MAL_VALUE_TRUE) {
        MalValue result = MAL_VALUE_UNDEFINED;
        (void) mal_array_object_dense_get(mal_value_to_array_object(required), 2 * (u32) module + 1, &result);
        return result;
    }
    MalArrayObject *modules = mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_MODULES]);
    if (mal_poc_graph_has_tla(vm, modules, module)) {
        mal_poc_throw_required(vm, path, parent, false);
        return MAL_VALUE_UNDEFINED;
    }
    if (!mal_poc_record_state(vm, module).scc_evaluated && !mal_poc_ready_for_sync(vm, modules, module)) {
        mal_poc_throw_required(vm, path, parent, true);
        return MAL_VALUE_UNDEFINED;
    }
    MalValue roots[MAL_POC_REQUIRE_ROOTS] = {namespace, path, parent, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    // The module bodies may collect: everything this call holds across them is rooted.
    mal_gc_native_rooted_begin(vm);
    (void) mal_poc_module_evaluate(vm, module, -2);
    mal_gc_native_rooted_end(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto end;

    MalModuleNamespaceObject *ns = mal_value_to_module_namespace_object(roots[MAL_POC_REQUIRE_NAMESPACE]);
    MalString *exports_name = mal_intrinsic_ascii(vm, source_builtin ? "default" : "module.exports");
    MalString *marker = mal_intrinsic_ascii(vm, "__esModule");
    if (mal_poc_namespace_exports(ns, exports_name)) {
        if (!mal_vm_get_property(vm, roots[MAL_POC_REQUIRE_NAMESPACE],
                mal_key_from_value(mal_value_from_string(exports_name)), &roots[MAL_POC_REQUIRE_RESULT]))
            goto end;
    } else if (mal_poc_namespace_exports(ns, mal_intrinsic_ascii(vm, "default")) &&
        !mal_poc_namespace_exports(ns, marker)) {
        roots[MAL_POC_REQUIRE_RESULT] = mal_poc_required_facade(vm, ns, marker);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto end;
    } else {
        roots[MAL_POC_REQUIRE_RESULT] = roots[MAL_POC_REQUIRE_NAMESPACE];
    }
    if (!mal_value_is_array_object(vm->globals[MAL_POC_GRAPH_REQUIRED]))
        vm->globals[MAL_POC_GRAPH_REQUIRED] = mal_value_from_array_object(
            mal_intrinsic_new_dense_array(vm, mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_MODULES])->length));
    MalArrayObject *cache = mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_REQUIRED]);
    mal_array_object_store(cache, mal_key_index(2 * (u32) module), MAL_VALUE_TRUE);
    mal_array_object_store(cache, mal_key_index(2 * (u32) module + 1), roots[MAL_POC_REQUIRE_RESULT]);

end:
    mal_gc_unroot(&span);
    return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : roots[MAL_POC_REQUIRE_RESULT];
}

#if MAL_REALMS
i32 mal_poc_graph_count(MalVm *vm) {
    return (i32) (mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_MODULES])->length / 2);
}

static void mal_poc_graph_push(MalValue table, MalValue first, MalValue second) {
    MalArrayObject *array = mal_value_to_array_object(table);
    u32 length = array->length;
    mal_array_object_store(array, mal_key_index(length), first);
    mal_array_object_store(array, mal_key_index(length + 1), second);
}

MalValue mal_poc_graph_add(MalVm *vm, MalPocAddedModule module) {
    MalValue index = mal_value_from_i32(mal_poc_graph_count(vm));
    MalValue ns = mal_vm_op_create_module_namespace(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    mal_poc_graph_push(vm->globals[MAL_POC_GRAPH_LOADED], ns, index);
    mal_poc_graph_push(vm->globals[MAL_POC_GRAPH_MODULES], module.body, module.requests);
    MalArrayObject *records = mal_value_to_array_object(mal_module_loader_value(vm, MAL_MODULE_LOADER_RECORDS));
    mal_array_object_store(records, mal_key_index(records->length), MAL_VALUE_UNDEFINED);
    if (mal_value_is_array_object(vm->globals[MAL_POC_GRAPH_REQUIRED]))
        mal_poc_graph_push(vm->globals[MAL_POC_GRAPH_REQUIRED], MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    return ns;
}

MalValue mal_poc_graph_namespace(MalVm *vm, i32 module, bool deferred) {
    MalArrayObject *loaded = mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_LOADED]);
    MalValue evaluated = MAL_VALUE_UNDEFINED;
    for (u32 index = 0; index < loaded->length; index += 2) {
        MalValue candidate = loaded->elements[index];
        if (!mal_value_is_module_namespace_object(candidate) ||
            loaded->elements[index + 1] != mal_value_from_i32(module)) continue;
        if (mal_value_to_module_namespace_object(candidate)->deferred == deferred) return candidate;
        if (!deferred) continue;
        evaluated = candidate;
    }
    if (mal_value_is_undefined(evaluated)) return MAL_VALUE_UNDEFINED;
    // Only a request made while the program runs asks for one the launcher did not prepare.
    MalModuleNamespaceObject *source = mal_value_to_module_namespace_object(evaluated);
    MalValue ns = mal_vm_op_create_module_namespace(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalModuleNamespaceObject *created = mal_value_to_module_namespace_object(ns);
    created->exports = calloc((usize) source->export_count + 1, sizeof *created->exports);
    if (created->exports == nullptr) abort();
    memcpy(created->exports, source->exports, (usize) source->export_count * sizeof *created->exports);
    created->export_count = source->export_count;
    for (i32 index = 0; index < created->export_count; index++) {
        mal_gc_card(&created->object.header, mal_value_from_string(created->exports[index].name));
        mal_gc_card(&created->object.header, created->exports[index].value);
    }
    MalValue slot = mal_value_from_i32(module);
    MalValue evaluate = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, ""), mal_poc_evaluate_deferred, &slot, 1));
    mal_module_namespace_configure_deferred_evaluator(vm, created, evaluate);
    mal_poc_graph_push(vm->globals[MAL_POC_GRAPH_LOADED], ns, slot);
    return ns;
}

static MalValue mal_poc_native_builtin_namespace(MalVm *vm, MalString *name);

MalValue mal_poc_graph_builtin(MalVm *vm, MalString *name, i32 *module) {
    MalValue ns = mal_poc_source_builtin_namespace(vm, name);
    *module = mal_value_is_undefined(ns) ? -1 : mal_poc_loaded_module(vm, ns);
    if (mal_value_is_undefined(ns)) ns = mal_poc_prepared_builtin(vm, name);
    if (mal_value_is_undefined(ns) && vm->completion.kind != MAL_COMPLETION_THROW)
        ns = mal_poc_native_builtin_namespace(vm, name);
    return ns;
}

MalObject *mal_poc_graph_files(MalVm *vm) {
    return mal_value_to_object(vm->globals[MAL_POC_GRAPH_FILES]);
}

MalValue mal_poc_graph_conditions(MalVm *vm) {
    return vm->globals[MAL_POC_GRAPH_IMPORT_CONDITIONS];
}

i32 mal_poc_graph_index(MalVm *vm, MalValue namespace) {
    return mal_poc_loaded_module(vm, namespace);
}

MalValue mal_poc_graph_path(MalVm *vm, MalValue id) {
    usize length = 0;
    byte *text = mal_poc_utf8(vm, id, &length);
    if (text == nullptr) return MAL_VALUE_UNDEFINED;
    char *url = mal_poc_file_url(program_source_root, (const char *) text, length);
    free(text);
    char *path = mal_poc_entry_path(url);
    free(url);
    MalValue result = path == nullptr ? MAL_VALUE_UNDEFINED
        : mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) path, strlen(path)));
    free(path);
    return result;
}

void mal_poc_graph_set_cell(MalVm *vm, MalValue owner, i32 slot, MalValue value) {
    MalValue operands[2] = {mal_value_from_i32(slot), value};
    mal_poc_module_binding(vm, mal_poc_definition_at(vm,
        mal_function_object_function_index(mal_value_to_function_object(owner))),
        operands, MAL_POC_MODULE_INITIALIZE);
}

char *mal_poc_graph_entry_path(MalVm *vm) {
    const char *path = vm->runtime_image->entry_path;
    return strdup(path != nullptr ? path : "/");
}

MalValue mal_poc_graph_require(MalVm *vm, MalValue namespace, MalValue path, MalValue parent) {
    return mal_poc_require_module(vm, namespace, path, parent, false);
}

bool mal_poc_graph_require_file(MalVm *vm, MalValue path, MalValue parent, MalValue *exports) {
    *exports = MAL_VALUE_UNDEFINED;
    usize length = 0;
    char *requested = (char *) mal_poc_utf8(vm, path, &length);
    if (requested == nullptr) return true;
    const MalRuntimeImage *image = vm->runtime_image;
    for (i32 id = 0; id < image->cjs_module_count; id++) {
        i32 function = image->cjs_module_function_indices[id];
        char *file = mal_poc_entry_path(image->files[image->functions[function].file_index]);
        bool same = file != nullptr && strcmp(file, requested) == 0;
        free(file);
        if (!same) continue;
        free(requested);
        // The module's body may collect: the callers root what they hold.
        mal_gc_native_rooted_begin(vm);
        *exports = mal_poc_require_commonjs(vm, mal_poc_function_value(vm, definition_rows[function]), parent);
        mal_gc_native_rooted_end(vm);
        return true;
    }
    free(requested);
    MalPropertyLookup found = mal_object_get_own(mal_poc_graph_files(vm), mal_key_from_value(path));
    if (!found.present || !mal_value_is_module_namespace_object(found.desc.value)) return false;
    *exports = mal_poc_require_module(vm, found.desc.value, path, parent, false);
    return true;
}
#endif

/* A source built-in's default export is its CommonJS value. */
static MalValue mal_poc_source_builtin(MalVm *vm, MalString *name) {
    MalValue namespace = mal_poc_source_builtin_namespace(vm, name);
    if (!mal_value_is_undefined(namespace))
        return mal_poc_require_module(vm, namespace, mal_value_from_string(name), MAL_VALUE_UNDEFINED, true);
#if MAL_REALMS
    namespace = mal_poc_prepared_builtin(vm, name);
    if (!mal_value_is_undefined(namespace)) {
        MalValue exports = MAL_VALUE_UNDEFINED;
        MalRootSpan root;
        mal_gc_root(&root, &namespace, 1);
        (void) mal_vm_get_property(vm, namespace, mal_intrinsic_string_key(vm, (const byte *) "default"), &exports);
        mal_gc_unroot(&root);
        return exports;
    }
#endif
    return namespace;
}

#if MAL_REALMS
void mal_poc_install_prepared_builtins(MalVm *vm, const MalPocPreparedBuiltins *builtins) {
    mal_poc_state_of(vm)->prepared_builtins = builtins;
    // Evaluating the module graph installs this lookup too, but a program may have no
    // graph and still reach a prepared built-in through require or getBuiltinModule.
    vm->linked_source_builtin = mal_poc_source_builtin;
}
#endif

static bool mal_poc_filename_key(MalVm *vm, const char *path, MalKey *key) {
    MalString *name = mal_string_from_utf8(&vm->heap, (const byte *) path, strlen(path));
    if (name == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    MalValue value = mal_value_from_string(name);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    bool ok = mal_vm_value_to_property_key(vm, value, key);
    mal_gc_unroot(&root);
    return ok;
}

static bool mal_poc_install_module_files(MalVm *vm, MalValue index) {
    if (mal_value_is_undefined(index)) return true;
    if (!mal_value_is_array_object(index)) return false;
    MalArrayObject *image = mal_value_to_array_object(index);
    MalValue files, aliases, conditions;
    MalValue installed = MAL_VALUE_UNDEFINED;
    // A program that loads modules from the disk also names the packages of its own.
    if ((image->length != 3 && (image->length != 4 || !mal_array_object_dense_get(image, 3, &installed) ||
            !mal_value_is_array_object(installed))) ||
        !mal_array_object_dense_get(image, 0, &files) || !mal_value_is_array_object(files) ||
        !mal_array_object_dense_get(image, 1, &aliases) || !mal_value_is_array_object(aliases) ||
        !mal_array_object_dense_get(image, 2, &conditions) || !mal_value_is_array_object(conditions))
        return false;
    MalArrayObject *packages = mal_value_to_array_object(aliases);
    if (packages->length % 3 != 0) return false;
    for (u32 at = 0; at < packages->length; at += 3) {
        MalValue importer, specifier, ns;
        if (!mal_array_object_dense_get(packages, at, &importer) || !mal_value_is_string(importer) ||
            !mal_array_object_dense_get(packages, at + 1, &specifier) || !mal_value_is_string(specifier) ||
            !mal_array_object_dense_get(packages, at + 2, &ns) || (!mal_value_is_module_namespace_object(ns) && !mal_value_is_string(ns)))
            return false;
    }
    MalArrayObject *keys = mal_value_to_array_object(conditions);
    for (u32 at = 0; at < keys->length; at++) {
        MalValue key;
        if (!mal_array_object_dense_get(keys, at, &key) || !mal_value_is_string(key)) return false;
    }
#if MAL_REALMS
    if (vm->module_loader != nullptr)
        mal_array_object_store(mal_value_to_array_object(vm->module_loader_state),
            mal_key_index(MAL_MODULE_LOADER_PACKAGES), installed);
#endif
    vm->globals[MAL_POC_GRAPH_ALIASES] = aliases;
    vm->globals[MAL_POC_GRAPH_IMPORT_CONDITIONS] = conditions;
    MalArrayObject *entries = mal_value_to_array_object(files);
    if (entries->length % 2 != 0) return false;
    MalObject *map = mal_object_new(&vm->heap, nullptr);
    vm->globals[MAL_POC_GRAPH_FILES] = mal_value_from_object(map);
    for (u32 index = 0; index < entries->length; index += 2) {
        MalValue id, ns;
        if (!mal_array_object_dense_get(entries, index, &id) || !mal_value_is_string(id) ||
            !mal_array_object_dense_get(entries, index + 1, &ns) || (!mal_value_is_module_namespace_object(ns) && !mal_value_is_string(ns)))
            return false;
        usize length = 0;
        byte *encoded = mal_poc_utf8(vm, id, &length);
        if (encoded == nullptr) return false;
        char *url = mal_poc_file_url(program_source_root, (const char *) encoded, length);
        free(encoded);
        char *path = mal_poc_entry_path(url);
        free(url);
        MalKey key;
        bool have_key = path != nullptr && mal_poc_filename_key(vm, path, &key);
        free(path);
        if (!have_key) return false;
        if (!mal_object_set(map, key, ns)) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
    }
    return true;
}

static void mal_poc_evaluate_module_graph(MalVm *vm, MalValue modules, MalValue loaded, MalValue files) {
    if (!mal_poc_module_tables_valid(modules, loaded, vm->runtime_image->global_count - MAL_POC_GRAPH_RECORDS)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid module graph");
        return;
    }
    vm->globals[MAL_POC_GRAPH_MODULES] = modules;
    vm->globals[MAL_POC_GRAPH_LOADED] = loaded;
    if (!mal_poc_install_module_files(vm, files)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid image module index");
        return;
    }
    vm->linked_source_builtin = mal_poc_source_builtin;
    // A worker's VM runs the same launcher, so its deferred namespaces get their
    // evaluators here too, before the worker's entry record evaluates.
    MalArrayObject *namespaces = mal_value_to_array_object(loaded);
    for (u32 index = 0; index < namespaces->length; index += 2) {
        MalValue namespace = namespaces->elements[index];
        if (!mal_value_is_module_namespace_object(namespace)) continue;
        MalModuleNamespaceObject *ns = mal_value_to_module_namespace_object(namespace);
        if (!ns->deferred) continue;
        MalValue slot = namespaces->elements[index + 1];
        MalValue evaluate = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, ""), mal_poc_evaluate_deferred, &slot, 1));
        mal_module_namespace_configure_deferred_evaluator(vm, ns, evaluate);
    }
    i32 module = 0;
    if (vm->worker_module_function > 0) {
        MalArrayObject *table = mal_value_to_array_object(modules);
        module = -1;
        for (u32 index = 0; index < table->length; index += 2) {
            MalValue body;
            (void) mal_array_object_dense_get(table, index, &body);
            if (mal_poc_module_function(body) == vm->worker_module_function) {
                module = (i32) (index / 2);
                break;
            }
        }
        if (module < 0) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Worker entry is missing from the module graph");
            return;
        }
    }
#if MAL_REALMS
    if (vm->worker_module_url != nullptr) {
        MalValue url = mal_value_from_string(mal_string_from_utf8(&vm->heap,
            (const byte *) vm->worker_module_url, strlen(vm->worker_module_url)));
        MalValue ns = vm->module_loader == nullptr ? MAL_VALUE_UNDEFINED
            : vm->module_loader->import(vm, url, MAL_VALUE_NULL, "");
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        module = mal_poc_loaded_module(vm, ns);
    }
#endif
    MalValue entry = mal_poc_module_evaluate(vm, module, -1);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    // The global roots the promise while the rejection handler allocates.
    vm->globals[MAL_POC_GRAPH_ENTRY] = entry;
    if (vm->worker_module_function > 0
#if MAL_REALMS
        || vm->worker_module_url != nullptr
#endif
        ) {
        vm->entry_async_promise = entry;
        return;
    }
    // A CommonJS entry is a record here only for the modules it requires. Its own throw
    // is an exception, which the host sees before any job the entry queued.
    MalPromiseObject *evaluation = mal_value_to_promise_object(entry);
    if (!vm->runtime_image->module_entry && evaluation->state == MAL_PROMISE_REJECTED) {
        mal_promise_mark_handled(vm, evaluation);
        mal_poc_throw(vm, evaluation->result);
        return;
    }
    MalValue failed = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, ""), mal_poc_module_graph_failed, nullptr, 0));
    MalRootSpan root;
    mal_gc_root(&root, &failed, 1);
    mal_promise_perform_then(vm, vm->globals[MAL_POC_GRAPH_ENTRY], MAL_VALUE_UNDEFINED, failed,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    mal_gc_unroot(&root);
}

__attribute__((visibility("hidden"))) int mal_poc_module_graph_status(MalVm *vm, int status) {
    if (status != 0 || vm->completion.kind == MAL_COMPLETION_THROW ||
        vm->runtime_image->global_count <= MAL_POC_GRAPH_RECORDS)
        return status;
    MalValue entry = vm->globals[MAL_POC_GRAPH_ENTRY];
    if (!mal_value_is_promise_object(entry) ||
        mal_value_to_promise_object(entry)->state != MAL_PROMISE_PENDING)
        return status;
    const char *file = "";
    for (i32 function = 1; function <= program_row_count; function++) {
        if (!(definition_rows[function]->flags & MAL_POC_DEFINITION_MODULE_GRAPH)) continue;
        i32 index = vm->runtime_image->functions[function].file_index;
        if (index >= 0) file = vm->runtime_image->files[index];
        break;
    }
    fprintf(stderr, "Warning: Detected unsettled top-level await at %s\n", file);
    return 13;
}

/* The module an import's `type` attribute asks for, named as DATA_TYPES in graph.ts lists them. */
typedef enum MalPocImportType {
    MAL_POC_IMPORT_SOURCE_TEXT, MAL_POC_IMPORT_JSON, MAL_POC_IMPORT_TEXT, MAL_POC_IMPORT_BYTES,
    MAL_POC_IMPORT_TYPES,
} MalPocImportType;

static const char *const import_types[MAL_POC_IMPORT_TYPES] = {"", "json", "text", "bytes"};

typedef enum MalPocImportPhase {
    MAL_POC_IMPORT_EVALUATION, MAL_POC_IMPORT_SOURCE, MAL_POC_IMPORT_DEFER,
} MalPocImportPhase;

enum { MAL_POC_IMPORT_PROMISE, MAL_POC_IMPORT_SPECIFIER, MAL_POC_IMPORT_NAMESPACE,
    MAL_POC_IMPORT_INITIALIZERS, MAL_POC_IMPORT_IMPORTER, MAL_POC_IMPORT_PHASE,
    MAL_POC_IMPORT_TYPE, MAL_POC_IMPORT_PENDING, MAL_POC_IMPORT_FIELDS };

/* Both evaluation and deferred imports wait for their outstanding module promises. */
static MalValue mal_poc_import_evaluated(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) receiver;
    (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[2] = {mal_native_function_object_get_slot(function, 0),
        argc > 0 ? args[0] : MAL_VALUE_UNDEFINED};
    bool failed = mal_value_to_boolean(mal_native_function_object_get_slot(function, 1));
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalArrayObject *job = mal_value_to_array_object(roots[0]);
    i32 pending = mal_value_to_i32(job->elements[MAL_POC_IMPORT_PENDING]);
    if (pending > 0) {
        pending = failed ? 0 : pending - 1;
        mal_array_object_store(job, mal_key_index(MAL_POC_IMPORT_PENDING), mal_value_from_i32(pending));
        if (pending == 0)
            mal_promise_settle_direct(vm, job->elements[MAL_POC_IMPORT_PROMISE],
                vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], failed,
                failed ? roots[1] : job->elements[MAL_POC_IMPORT_NAMESPACE]);
    }
    mal_gc_unroot(&span);
    return MAL_VALUE_UNDEFINED;
}

#if !MAL_REALMS
static MalValue mal_poc_import_deferred_namespace(MalVm *vm, i32 module) {
    MalArrayObject *loaded = mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_LOADED]);
    for (u32 index = 0; index < loaded->length; index += 2) {
        MalValue candidate = loaded->elements[index];
        MalValue at = loaded->elements[index + 1];
        if (mal_value_is_module_namespace_object(candidate) && mal_value_is_int32(at) &&
            mal_value_to_i32(at) == module && mal_value_to_module_namespace_object(candidate)->deferred)
            return candidate;
    }
    return MAL_VALUE_UNDEFINED;
}
#endif

/* FinishLoadingImportedModule waits only for asynchronous dependencies of a deferred import. */
static bool mal_poc_import_through_graph(MalVm *vm, MalValue job, i32 module, bool defer) {
    MalValue roots[4] = {job, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    i32 one = module;
    i32 *list = &one;
    i32 length = 1;
    if (defer) {
        MalArrayObject *modules = mal_value_to_array_object(vm->globals[MAL_POC_GRAPH_MODULES]);
        i32 count = (i32) (modules->length / 2);
        list = calloc((usize) count, sizeof *list);
        u8 *listed = calloc((usize) count, sizeof *listed);
        if (list == nullptr || listed == nullptr) abort();
        length = 0;
        mal_poc_gather_async(vm, modules, module, list, listed, &length);
        free(listed);
    }
    mal_array_object_store(mal_value_to_array_object(job), mal_key_index(MAL_POC_IMPORT_PENDING),
        mal_value_from_i32(length));
    if (length > 0) {
        for (i32 failed = 0; failed < 2; failed++) {
            MalValue slots[2] = {roots[0], mal_value_new_boolean(failed != 0)};
            roots[2 + failed] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, ""), mal_poc_import_evaluated, slots, 2));
        }
        // A host job is not a native call seam: it runs at the drain's suppression
        // count, so lifting a frame here would leave collection off for the module
        // bodies, or enable it under an outer builtin's unrooted scratch.
        for (i32 index = 0; index < length; index++) {
            roots[1] = mal_poc_module_evaluate(vm, list[index], -1);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            mal_promise_perform_then(vm, roots[1], roots[2], roots[3], MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
        }
    }
    if (defer) free(list);
    mal_gc_unroot(&span);
    return length > 0 && vm->completion.kind != MAL_COMPLETION_THROW;
}

static MalValue mal_poc_resolve_import(
    MalVm *vm, MalValue specifier, MalValue importer, MalPocImportType type, bool *evaluate);
static MalValue mal_poc_import_alias(MalVm *vm, MalValue specifier, MalValue importer, MalPocImportType type);

/*
 * A module that failed to load or link rejects its import with the error `importRejection`
 * in facts.ts describes: a constructor and a code, then the message from the second line.
 */
static void mal_poc_throw_import_failure(MalVm *vm, MalValue failure) {
    usize length;
    char *text = (char *) mal_poc_utf8(vm, failure, &length);
    if (text == nullptr) return;
    char *code = strchr(text, ' ');
    char *message = strchr(text, '\n');
    if (code == nullptr || message == nullptr || code > message) abort();
    *code++ = '\0';
    *message++ = '\0';
    MalIntrinsic prototype = strcmp(text, "SyntaxError") == 0 ? MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE
        : strcmp(text, "TypeError") == 0 ? MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE
        : MAL_INTRINSIC_ERROR_PROTOTYPE;
    if (*code != '\0') {
        mal_node_module_throw(vm, prototype,
            mal_string_from_utf8(&vm->heap, (const byte *) message, strlen(message)), code);
    } else {
        MalValue value = mal_value_from_string(
            mal_string_from_utf8(&vm->heap, (const byte *) message, strlen(message)));
        MalRootSpan root;
        mal_gc_root(&root, &value, 1);
        mal_vm_throw_error_value(vm, prototype, value);
        mal_gc_unroot(&root);
    }
    free(text);
}

static void mal_poc_run_import(MalVm *vm, void *data, MalValue argument, bool rejected) {
    (void) data;
    (void) rejected;
    MalArrayObject *job = mal_value_to_array_object(argument);
    const MalValue *fields = job->elements;
    MalValue ns = fields[MAL_POC_IMPORT_NAMESPACE];
    bool evaluate = !mal_value_is_undefined(fields[MAL_POC_IMPORT_INITIALIZERS]);
    i32 phase = mal_value_to_i32(fields[MAL_POC_IMPORT_PHASE]);
    if (!mal_value_is_undefined(fields[MAL_POC_IMPORT_IMPORTER])) {
        MalValue specifier = fields[MAL_POC_IMPORT_SPECIFIER];
        MalValue importer = fields[MAL_POC_IMPORT_IMPORTER];
        MalPocImportType type = (MalPocImportType) mal_value_to_i32(fields[MAL_POC_IMPORT_TYPE]);
        MalValue data = mal_poc_import_alias(vm, specifier, importer,
            type == MAL_POC_IMPORT_SOURCE_TEXT ? MAL_POC_IMPORT_JSON : type);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto settle;
        if (!mal_value_is_undefined(data)) {
            if (type == MAL_POC_IMPORT_SOURCE_TEXT) {
                mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "JSON module requires an import attribute of type json", "ERR_IMPORT_ATTRIBUTE_MISSING");
                goto settle;
            }
            ns = data;
            evaluate = true;
        } else if (type != MAL_POC_IMPORT_TEXT && type != MAL_POC_IMPORT_BYTES) {
            // Any file has text and bytes, so the module of one the program lacks is missing.
            ns = mal_poc_resolve_import(vm, specifier, importer, type, &evaluate);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto settle;
            if (type == MAL_POC_IMPORT_JSON && !mal_value_is_undefined(ns)
#if MAL_REALMS
                // The loader checked the file it read.
                && (vm->module_loader == nullptr || !evaluate)
#endif
                ) {
                mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Module is not a JSON module", "ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE");
                goto settle;
            }
        }
        mal_array_object_store(job, mal_key_index(MAL_POC_IMPORT_NAMESPACE), ns);
    }
    if (mal_value_is_string(ns)) {
        mal_poc_throw_import_failure(vm, ns);
        goto settle;
    }
    if (phase == MAL_POC_IMPORT_SOURCE && !mal_value_is_undefined(ns)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE,
            "Source phase imports require a WebAssembly module", "ERR_SOURCE_PHASE_NOT_DEFINED");
        goto settle;
    }
    if (mal_value_is_undefined(ns)) {
        MalString *specifier = mal_value_to_string(fields[MAL_POC_IMPORT_SPECIFIER]);
        if (!mal_node_module_throw_unknown_builtin(vm, specifier))
            mal_node_module_throw_not_found(vm, specifier, "ERR_MODULE_NOT_FOUND");
    } else if (evaluate) {
        if (mal_poc_module_graph(vm)) {
            i32 module = mal_poc_loaded_module(vm, ns);
            if (phase == MAL_POC_IMPORT_DEFER && module >= 0) {
#if MAL_REALMS
                ns = mal_poc_graph_namespace(vm, module, true);
#else
                ns = mal_poc_import_deferred_namespace(vm, module);
#endif
                mal_array_object_store(job, mal_key_index(MAL_POC_IMPORT_NAMESPACE), ns);
            }
            if (module < 0 || mal_value_is_undefined(ns))
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid module graph");
            else if (mal_poc_import_through_graph(vm, argument, module, phase == MAL_POC_IMPORT_DEFER))
                return;
        } else {
            MalArrayObject *initializers = mal_value_to_array_object(fields[MAL_POC_IMPORT_INITIALIZERS]);
            for (u32 index = 0; index < initializers->length; index++) {
                MalValue body;
                if (!mal_array_object_dense_get(initializers, index, &body)) {
                    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid initializer for dynamic import");
                    break;
                }
                mal_poc_evaluate_module(vm, body);
                if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            }
        }
    }
settle:
    if (mal_gc_terminating()) return;
    bool failed = vm->completion.kind == MAL_COMPLETION_THROW;
    MalValue result = failed ? mal_poc_catch(vm) : ns;
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    mal_promise_settle_direct(vm, fields[MAL_POC_IMPORT_PROMISE],
        vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], failed, result);
    mal_gc_unroot(&root);
}

static void mal_poc_schedule_import(MalVm *vm, void *data, MalValue argument, bool rejected) {
    (void) data;
    (void) rejected;
    // Continue loading after the requesting job and the microtasks it has already queued.
    mal_vm_enqueue_host_job(vm, mal_poc_run_import, nullptr, false, argument);
}

static MalValue mal_poc_queue_import(MalVm *vm, const MalValue *operands, MalValue importer,
    i32 phase, MalPocImportType type) {
    if (!mal_value_is_string(operands[0]) ||
        (!mal_value_is_undefined(operands[2]) && !mal_value_is_array_object(operands[2])) ||
        (!mal_value_is_undefined(operands[1]) && !mal_value_is_string(operands[1]) &&
         !mal_value_is_module_namespace_object(operands[1]))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid dynamic import metadata");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue fields[MAL_POC_IMPORT_FIELDS] = {
        MAL_VALUE_UNDEFINED, operands[0], operands[1], operands[2], importer,
        mal_value_from_i32(phase), mal_value_from_i32(type), mal_value_from_i32(0),
    };
    MalRootSpan root;
    mal_gc_root(&root, fields, countof(fields));
    MalValue resolve, reject;
    mal_promise_new_direct_capability(vm, &fields[MAL_POC_IMPORT_PROMISE], &resolve, &reject);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        MalValue job = mal_value_from_array_object(
            mal_array_object_new_from_values(&vm->heap, nullptr, fields, countof(fields)));
        MalRootSpan job_root;
        mal_gc_root(&job_root, &job, 1);
        mal_vm_enqueue_host_job(vm, mal_poc_schedule_import, nullptr, false, job);
        mal_gc_unroot(&job_root);
    }
    mal_gc_unroot(&root);
    return fields[MAL_POC_IMPORT_PROMISE];
}

static MalValue mal_poc_import_module(MalVm *vm, const MalValue *operands, MalValue importer) {
    return mal_poc_queue_import(vm, operands, importer, MAL_POC_IMPORT_EVALUATION, MAL_POC_IMPORT_SOURCE_TEXT);
}

const MalPocDefinition *mal_poc_worker_entry(i32 function) {
    if (function <= 0 || function > program_row_count) return nullptr;
    const MalPocDefinition *row = definition_rows[function];
    return row->flags & MAL_POC_DEFINITION_WORKER_ENTRY ? row : nullptr;
}

MalValue mal_poc_import_worker_module(MalVm *vm, i32 function) {
    const MalPocDefinition *row = mal_poc_worker_entry(function);
    if (row == nullptr || !mal_poc_module_graph(vm)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid worker module");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue roots[3] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_string(mal_poc_source_path(vm, row));
    roots[1] = mal_poc_namespace(vm, roots[0], false);
    roots[2] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED
        : mal_poc_import_module(vm, roots, MAL_VALUE_UNDEFINED);
    mal_gc_unroot(&root);
    return result;
}

static _Atomic(MalPocWorkerModuleResolver) worker_module_resolver;

void mal_poc_set_worker_module_resolver(MalPocWorkerModuleResolver resolve) {
    atomic_store_explicit(&worker_module_resolver, resolve, memory_order_relaxed);
}

static _Atomic(MalPocImportPathResolver) import_path_resolver;

void mal_poc_set_import_path_resolver(MalPocImportPathResolver resolve) {
    atomic_store_explicit(&import_path_resolver, resolve, memory_order_relaxed);
}

static MalValue mal_poc_lookup_module_file(MalVm *vm, MalValue map, const char *path) {
    MalKey key;
    if (!mal_poc_filename_key(vm, path, &key)) return MAL_VALUE_UNDEFINED;
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(map), key);
    return found.present ? found.desc.value : MAL_VALUE_UNDEFINED;
}

/* The module a request of `importer` loads as `type`, which a data type's alias carries as a prefix. */
static MalValue mal_poc_import_alias(MalVm *vm, MalValue specifier, MalValue importer, MalPocImportType type) {
    if (!mal_poc_module_graph(vm)) return MAL_VALUE_UNDEFINED;
#if MAL_REALMS
    if (!mal_value_is_string(importer)) return MAL_VALUE_UNDEFINED;
#endif
    MalValue table = vm->globals[MAL_POC_GRAPH_ALIASES];
    if (!mal_value_is_array_object(table)) return MAL_VALUE_UNDEFINED;
    MalArrayObject *aliases = mal_value_to_array_object(table);
    char prefix[16] = {0};
    usize prefix_length = 1 + (usize) snprintf(prefix + 1, sizeof prefix - 1, "data:%s:", import_types[type]);
    MalString *requested = mal_value_to_string(specifier);
    for (u32 at = 0; at < aliases->length; at += 3) {
        if (!mal_string_equals(mal_value_to_string(importer), mal_value_to_string(aliases->elements[at])))
            continue;
        MalString *alias = mal_value_to_string(aliases->elements[at + 1]);
        if (type == MAL_POC_IMPORT_SOURCE_TEXT) {
            if (mal_string_length(alias) > 0 && mal_string_code_unit_at(alias, 0) != 0 &&
                mal_string_equals(requested, alias)) return aliases->elements[at + 2];
            continue;
        }
        if (mal_string_length(alias) != prefix_length + mal_string_length(requested)) continue;
        usize unit = 0;
        while (unit < prefix_length && mal_string_code_unit_at(alias, unit) == (c16) prefix[unit]) unit++;
        if (unit != prefix_length) continue;
        while (unit < mal_string_length(alias) &&
            mal_string_code_unit_at(alias, unit) == mal_string_code_unit_at(requested, unit - prefix_length)) unit++;
        if (unit == mal_string_length(alias)) return aliases->elements[at + 2];
    }
    return MAL_VALUE_UNDEFINED;
}

static MalValue mal_poc_import_image_file(MalVm *vm, MalValue specifier, MalValue importer) {
    if (!mal_value_is_string(importer)) return MAL_VALUE_UNDEFINED;
    bool graph = mal_poc_module_graph(vm);
    MalValue map = graph ? vm->globals[MAL_POC_GRAPH_FILES] : MAL_VALUE_UNDEFINED;
    MalValue alias = mal_poc_import_alias(vm, specifier, importer, MAL_POC_IMPORT_SOURCE_TEXT);
    if (!mal_value_is_undefined(alias)) return alias;
    MalPocImportPathResolver resolve = atomic_load_explicit(&import_path_resolver, memory_order_relaxed);
    if (resolve == nullptr) return MAL_VALUE_UNDEFINED;
    usize length = 0;
    byte *encoded = mal_poc_utf8(vm, importer, &length);
    if (encoded == nullptr) return MAL_VALUE_UNDEFINED;
    char *url = mal_poc_file_url(program_source_root, (const char *) encoded, length);
    free(encoded);
    MalString *base = mal_string_from_utf8(&vm->heap, (const byte *) url, strlen(url));
    if (base == nullptr) {
        free(url);
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MalValue roots[] = {mal_value_from_string(base), graph
        ? vm->globals[MAL_POC_GRAPH_IMPORT_CONDITIONS] : MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_undefined(roots[1])) {
        roots[1] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 1));
        mal_array_object_store(mal_value_to_array_object(roots[1]), mal_key_index(0),
            mal_value_from_string(mal_intrinsic_ascii(vm, "node")));
    }
    char *path = resolve(vm, mal_value_to_string(specifier), base, roots[1]);
    mal_gc_unroot(&root);

    MalValue ns = MAL_VALUE_UNDEFINED;
    if (path != nullptr && mal_value_is_object(map)) {
        ns = mal_poc_lookup_module_file(vm, map, path);
        if (mal_value_is_undefined(ns) && vm->completion.kind != MAL_COMPLETION_THROW) {
            char canonical[PATH_MAX];
            if (realpath(path, canonical) != nullptr && strcmp(path, canonical) != 0)
                ns = mal_poc_lookup_module_file(vm, map, canonical);
        }
    }
    if (path != nullptr && mal_value_is_undefined(ns) && vm->completion.kind != MAL_COMPLETION_THROW) {
        char *from = mal_poc_entry_path(url);
        char message[2 * PATH_MAX + 200];
        snprintf(message, sizeof message, "Cannot find module '%s' imported from %s%s", path,
            from == nullptr ? url : from, access(path, F_OK) == 0 ? MAL_NODE_MODULE_NOT_IN_PROGRAM : "");
        free(from);
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_MODULE_NOT_FOUND");
    }
    free(path);
    free(url);
    return ns;
}

static MalValue mal_poc_native_builtin_namespace(MalVm *vm, MalString *name) {
    static const struct { const char *name; i32 slot; } builtins[] = MAL_POC_BUILTIN_NAMESPACES;
    for (usize index = 0; index < countof(builtins); index++) {
        if (!mal_string_equals_ascii(name, builtins[index].name)) continue;
        MalValue builtin = vm->globals[builtins[index].slot];
        if (mal_value_is_module_namespace_object(builtin)) return builtin;
        break;
    }
    return MAL_VALUE_UNDEFINED;
}

#if MAL_REALMS
static bool mal_poc_starts_with(MalValue text, const char *prefix) {
    MalString *string = mal_value_to_string(text);
    usize length = strlen(prefix);
    usize unit = 0;
    while (unit < length && unit < mal_string_length(string) &&
        mal_string_code_unit_at(string, unit) == (c16) prefix[unit]) unit++;
    return unit == length;
}
#endif

static MalValue mal_poc_resolve_import(
    MalVm *vm, MalValue specifier, MalValue importer, MalPocImportType type, bool *evaluate) {
    (void) type;
    MalString *name = mal_value_to_string(specifier);
    MalValue ns = mal_poc_source_builtin_namespace(vm, name);
    if (!mal_value_is_undefined(ns)) {
        *evaluate = true;
        return ns;
    }
#if MAL_REALMS
    // Already evaluated, so the import settles with it, or with its evaluation error.
    ns = mal_poc_prepared_builtin(vm, name);
    if (!mal_value_is_undefined(ns) || vm->completion.kind == MAL_COMPLETION_THROW) {
        *evaluate = false;
        return ns;
    }
#endif
    ns = mal_poc_native_builtin_namespace(vm, name);
    if (!mal_value_is_undefined(ns)) return ns;
#if MAL_REALMS
    if (vm->module_loader != nullptr) {
        ns = mal_poc_import_alias(vm, specifier, importer, MAL_POC_IMPORT_SOURCE_TEXT);
        if (mal_value_is_undefined(ns)) {
            // Its source file names a module of the program, a URL one loaded while it runs.
            MalValue from = mal_poc_starts_with(importer, "file:") || mal_poc_starts_with(importer, "data:")
                ? importer : mal_poc_graph_path(vm, importer);
            MalRootSpan root;
            mal_gc_root(&root, &from, 1);
            if (vm->completion.kind != MAL_COMPLETION_THROW)
                ns = vm->module_loader->import(vm, specifier, from, import_types[type]);
            mal_gc_unroot(&root);
        }
        *evaluate = mal_value_is_string(ns) || mal_poc_loaded_module(vm, ns) >= 0;
        return ns;
    }
#endif
    ns = mal_poc_import_image_file(vm, specifier, importer);
    if (!mal_value_is_undefined(ns)) {
        *evaluate = true;
        return ns;
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;

    MalPocWorkerModuleResolver resolve = atomic_load_explicit(&worker_module_resolver, memory_order_relaxed);
    if (resolve == nullptr) return MAL_VALUE_UNDEFINED;
    usize length;
    byte *text = mal_poc_utf8(vm, specifier, &length);
    if (text == nullptr) return MAL_VALUE_UNDEFINED;
    i32 function = memchr(text, '\0', length) == nullptr
        ? resolve(vm, &mal_runtime_image, (const char *) text) : 0;
    free(text);
    const MalPocDefinition *row = mal_poc_worker_entry(function);
    if (row == nullptr || !mal_poc_module_graph(vm)) return MAL_VALUE_UNDEFINED;
    MalValue file = mal_value_from_string(mal_poc_source_path(vm, row));
    MalRootSpan root;
    mal_gc_root(&root, &file, 1);
    ns = mal_poc_namespace(vm, file, false);
    mal_gc_unroot(&root);
    *evaluate = true;
    return ns;
}

static bool mal_poc_get_import_attributes(MalVm *vm, MalValue options, MalPocImportType *type) {
    if (mal_value_is_undefined(options)) return true;
    MalValue roots[3] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    bool ok = false;
    bool unsupported = false;
    bool invalid_value = false;
    if (!mal_value_is_object(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Import options must be an object");
        goto done;
    }
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "with"), &roots[0]))
        goto done;
    if (mal_value_is_undefined(roots[0])) {
        ok = true;
        goto done;
    }
    if (!mal_value_is_object(roots[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Import attributes must be an object");
        goto done;
    }
    if (!mal_vm_own_property_keys(vm, roots[0], &roots[1])) goto done;
    MalArrayObject *keys = mal_value_to_array_object(roots[1]);
    for (u32 index = 0; index < keys->length; index++) {
        MalValue name;
        if (!mal_array_object_dense_get(keys, index, &name) || !mal_value_is_string(name)) continue;
        MalKey key;
        if (!mal_vm_value_to_property_key(vm, name, &key)) goto done;
        bool present;
        MalPropertyDesc property;
        if (!mal_vm_get_own_property(vm, roots[0], key, &present, &property)) goto done;
        if (!present || !(property.flags & MAL_PROPERTY_ENUMERABLE)) continue;
        if (!mal_vm_get_property(vm, roots[0], key, &roots[2])) goto done;
        if (!mal_value_is_string(roots[2])) {
            invalid_value = true;
            continue;
        }
        i32 requested = mal_string_equals_ascii(mal_value_to_string(name), "type")
            ? MAL_POC_IMPORT_TYPES - 1 : MAL_POC_IMPORT_SOURCE_TEXT;
        while (requested > MAL_POC_IMPORT_SOURCE_TEXT &&
            !mal_string_equals_ascii(mal_value_to_string(roots[2]), import_types[requested])) requested--;
        if (requested == MAL_POC_IMPORT_SOURCE_TEXT) unsupported = true;
        else *type = (MalPocImportType) requested;
    }
    if (invalid_value)
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Import attribute values must be strings");
    else if (unsupported)
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Unsupported import attribute", "ERR_IMPORT_ATTRIBUTE_UNSUPPORTED");
    else ok = true;
done:
    mal_gc_unroot(&span);
    return ok;
}

static MalValue mal_poc_import_request(MalVm *vm, MalValue specifier, MalValue importer,
    MalValue options, i32 phase) {
    MalValue roots[3] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalString *name;
    MalPocImportType type = MAL_POC_IMPORT_SOURCE_TEXT;
    if (mal_vm_to_string(vm, specifier, &name)) {
        roots[0] = mal_value_from_string(name);
        bool resolvable = mal_poc_get_import_attributes(vm, options, &type);
#if MAL_REALMS
        // Code compiled at run time names no importer, so that its plan does not depend
        // on the script that requested it.
        if (resolvable && mal_value_is_undefined(importer)) {
            importer = mal_poc_eval_importer(vm);
            if (mal_value_is_undefined(importer)) {
                resolvable = false;
                // A context has no loader of its own, so what one throws is the program's.
                MalRealm *realm = vm->current_realm;
                if (realm->context) mal_realm_switch(vm, vm->initial_realm);
                mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "A dynamic import callback was not specified.",
                    "ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING");
                mal_realm_switch(vm, realm);
            }
        }
#endif
        if (resolvable) {
            MalValue operands[3] = {roots[0], MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
            roots[2] = mal_poc_queue_import(vm, operands, importer, phase, type);
        }
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW && !mal_gc_terminating()) {
        roots[1] = mal_poc_catch(vm);
        MalValue resolve, reject;
        mal_promise_new_direct_capability(vm, &roots[2], &resolve, &reject);
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_promise_settle_direct(vm, roots[2], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], true, roots[1]);
    }
    mal_gc_unroot(&span);
    return roots[2];
}

static MalValue mal_poc_import_registered_module(MalVm *vm, MalValue specifier, MalValue importer) {
    return mal_poc_import_request(vm, specifier, importer, MAL_VALUE_UNDEFINED, MAL_POC_IMPORT_EVALUATION);
}

/* The name of the private member that the operation in progress uses, which its symbol lacks. */
static MalValue mal_poc_private_name(MalVm *vm) {
    MalTextBuffer text = {.heap = &vm->heap};
    if (!mal_poc_append_site_name(vm, MAL_POC_NAME_PRIVATE, &text)) return MAL_VALUE_UNDEFINED;
    if (text.status == MAL_TEXT_BUFFER_OK) return mal_value_from_string(mal_text_buffer_finish(&vm->heap, &text));
    mal_error_throw_type(vm, &text);
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_poc_has_private(MalVm *vm, MalValue object, MalValue key) {
    MAL_POC_HELPER_VALUES(vm, hasPrivate, object, key);
    if (mal_value_is_object(object)) return MAL_OPERATION_RESULT(mal_vm_op_has_private(vm, object, key));
    MalValue name = mal_poc_private_name(vm);
    if (vm->completion.kind != MAL_COMPLETION_THROW) mal_error_throw_in(vm, name, object);
    return MAL_VALUE_UNDEFINED;
}

/* The value of a private member, or undefined with a TypeError that `write` words when it is absent. */
static MalValue mal_poc_private_member(MalVm *vm, MalValue object, MalValue key, bool write) {
    MalValue value;
    if (mal_value_is_object(object) &&
        mal_object_get_private(mal_value_to_object(object), mal_value_to_symbol(key), &value)) return value;
    MalValue name = mal_poc_private_name(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (mal_value_is_null(object) || mal_value_is_undefined(object)) {
        mal_error_throw_nullish(vm, object, name, write);
        return MAL_VALUE_UNDEFINED;
    }
    mal_error_throw_type_words(vm, write
        ? "Cannot write private member %1 to an object whose class did not declare it"
        : "Cannot read private member %1 from an object whose class did not declare it", name, name);
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_poc_load_private(MalVm *vm, MalValue object, MalValue key) {
    MAL_POC_HELPER_VALUES(vm, loadPrivate, object, key);
    MalValue value;
    if (mal_vm_private_try_load(object, key, &value)) return MAL_OPERATION_RESULT(value);
    return MAL_OPERATION_RESULT(mal_poc_private_member(vm, object, key, false));
}

MalValue mal_poc_store_private(MalVm *vm, MalValue object, MalValue key, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, storePrivate, object, key, value);
    if (mal_vm_private_try_store(object, key, value)) return MAL_VALUE_UNDEFINED;
    (void) mal_poc_private_member(vm, object, key, true);
    if (vm->completion.kind != MAL_COMPLETION_THROW) mal_vm_op_store_private(vm, object, key, value);
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_poc_require_private(MalVm *vm, MalValue object, MalValue key, MalValue write) {
    MAL_POC_HELPER_VALUES(vm, requirePrivate, object, key, write);
    MalValue ignored;
    if (!mal_vm_private_try_load(object, key, &ignored)) (void) mal_poc_private_member(vm, object, key, write == MAL_VALUE_TRUE);
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_poc_define_private(MalVm *vm, MalValue object, MalValue key, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, definePrivate, object, key, value);
    mal_poc_stress_effect(vm);
    mal_vm_op_define_private(vm, object, key, value);
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_poc_has_property_in_runtime(MalVm *vm, MalValue key, MalValue object) {
    MAL_POC_HELPER_VALUES(vm, hasProperty, key, object);
    mal_poc_stress_effect(vm);
    MAL_SCOPED_TAIL_RETURN(mal_vm_in_operator(vm, key, object));
}

MalValue mal_poc_test_enumerated_element(MalVm *vm, MalValue receiver, MalValue key,
    MalValue index, MalValue own) {
    MAL_POC_HELPER_VALUES(vm, enumeratedTest, receiver, key, index, own);
    MalValue ignored;
    if (mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT) && mal_value_is_int32(index) &&
        mal_poc_enumerated_data(mal_value_to_object(receiver), key, (u32) mal_value_to_i32(index),
            &ignored)) return MAL_OPERATION_RESULT(MAL_VALUE_TRUE);
    return MAL_OPERATION_RESULT(own == MAL_VALUE_TRUE
        ? mal_poc_has_own_property_in_runtime(vm, receiver, key)
        : mal_poc_has_property_in_runtime(vm, key, receiver));
}

MalValue mal_poc_for_in_has(MalVm *vm, MalValue source, MalValue keys, MalValue key) {
    MAL_POC_HELPER_VALUES(vm, forInHas, source, keys, key);
    mal_poc_stress_effect(vm);
    return MAL_OPERATION_RESULT(mal_value_new_boolean(
        mal_for_in_snapshot_holds(vm, source, keys) || mal_for_in_has(vm, source, key)));
}

void mal_poc_install_direct_eval(MalVm *vm, MalPocDirectEval eval) {
    mal_poc_state_of(vm)->direct_eval = eval;
}

/* Stress must preserve non-collecting rows and the safepoint behavior of an
 * inline path whose dispatcher cannot reenter. */
static bool mal_poc_runtime_skips_stress(int32_t function) {
    switch (function) {
    MAL_POC_RUNTIME_SKIP_STRESS
        return true;
    default:
        return false;
    }
}

#pragma GCC diagnostic push
// The compiler's table lists the operations that never get here. All others need a case.
#pragma GCC diagnostic error "-Wswitch"
/** Field slots of the largest receiver whose cell size the allocator finds without a search. */
#define MAL_POC_SMALL_RECEIVER_SLOTS 13

/** The object that a constructor fills in, once `target` has settled how many slots it gets. */
static inline __attribute__((always_inline)) MalValue mal_poc_receiver_of(
    MalVm *vm, MalFunctionObject *target
) {
    MalValue new_target = mal_value_from_function_object(target);
    u8 slots = mal_vm_construct_slots(&target->construct_slack);
    return slots <= MAL_POC_SMALL_RECEIVER_SLOTS
        ? mal_vm_op_create_base_construct_receiver(vm, new_target, slots)
        : mal_vm_create_base_construct_receiver_slow(vm, new_target, slots);
}

static inline u32 mal_poc_settled_word(const MalFunctionObject *constructor) {
    u32 word;
    memcpy(&word, (const u8 *) constructor + MAL_POC_FUNCTION_SETTLED_OFFSET, sizeof(word));
    return word;
}

static inline bool mal_poc_layout_serves(const MalFunctionObject *constructor, const MalPocLayout *layout) {
    return layout->served == mal_value_from_function_object((MalFunctionObject *) constructor) ||
        (layout->constructor == constructor->object.shape_word && layout->settled == mal_poc_settled_word(constructor));
}

/*
 * How compiled code sees that `constructor` still has the prototype of the layout. A function
 * never has a record of its own fields in its cell, so its shape word says where they are.
 * Once nothing is left to learn, the constructor alone tells it until that changes.
 */
static MAL_RARELY_RUN void mal_poc_layout_meets(
    MalVm *vm, MalFunctionObject *constructor, MalPocLayout *layout
) {
    MalObject *object = &constructor->object;
    layout->settled = mal_poc_settled_word(constructor);
    layout->constructor = 0;
    mal_object_unwatch_own_data(&layout->served);
    layout->served = 0;
    if (object->storage_kind != MAL_OBJECT_EXTERNAL) return;
    const MalKey key = {
        .kind = MAL_KEY_STRING, .value = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_PROTOTYPE])};
    const MalShape *shape = mal_object_shape(object);
    i32 index = mal_shape_find(shape, key, MAL_SHAPE_FIND_GET_OWN);
    if (index < 0 || (shape->props[index].attrs & (MAL_PROPERTY_ACCESSOR | MAL_SHAPE_DEFERRED_DATA)) != 0) return;
    layout->prototype_slot = shape->props[index].slot;
    // As the word is without this watch, which ends when a program stores in the constructor.
    layout->constructor = object->shape_word;
    if (constructor->construct_slack.window != 0 || constructor->construct_slack.outgrown != 0) return;
    layout->prototype_object = mal_value_to_object(layout->prototype);
    layout->served = mal_value_from_function_object(constructor);
    mal_object_watch_own_data(object, &layout->served);
}

/** The object that `layout` has for `constructor`, or empty with nothing done. */
static inline MalValue mal_poc_take_instance(MalVm *vm, MalValue constructor, MalPocLayout *layout) {
    MalFunctionObject *target = mal_value_to_function_object(constructor);
    MalObject *prototype;
    if (!mal_vm_try_constructor_prototype_object(vm, constructor, &prototype) ||
        layout->prototype != mal_value_from_object(prototype) ||
        layout->slots != target->construct_slack.slots || vm->heap.fail_next_cell_allocation) return MAL_VALUE_EMPTY;
    if (__builtin_expect(!mal_poc_layout_serves(target, layout), 0)) mal_poc_layout_meets(vm, target, layout);
    MalHeapHeader *cell = mal_heap_cell_take_class(&vm->heap, layout->size_class, MAL_HEAP_OBJECT, false);
    if (__builtin_expect(cell == nullptr, 0)) return MAL_VALUE_EMPTY;
    (void) mal_vm_construct_slots(&target->construct_slack);
    MalObject *object = (MalObject *) cell;
    mal_heap_copy_payload(object, layout, sizeof(MalObject));
    memcpy(object + 1, &prototype, sizeof(prototype));
    // The constructor's stores fill the fields of the shape before anything can collect. A slot
    // past them can still be empty when a collection starts, and its helpers can see a later
    // store's shape before the value.
    // Volatile, or the few stores become a library call.
    for (u32 at = layout->spare_start; at < layout->spare_end; at += sizeof(u64))
        *(volatile u64 *) ((u8 *) object + at) = 0;
    vm->isolate->object_slot_coallocations++;
    return mal_value_from_ordinary_object(object);
}

/**
 * Lets an object that has no properties yet keep a slot for each name of `placement`. `start`
 * remembers the word of the empty shape that such objects have in this isolate. What has no room
 * for them, or isn't an ordinary object that has its fields in its own cell, stays as it is.
 */
void mal_poc_keep_slots(MalVm *vm, MalValue value, const MalPocPlacement *placement, uint64_t *start) {
    MAL_POC_HELPER_VALUES(vm, keepSlots, value);
    MalShape *shape = mal_shape_of_word((uptr) *start);
    if (shape == nullptr) {
        const MalPocName *names[MAL_SHAPE_ORDINARY_SLOTS + 1];
        MalValue keys[MAL_SHAPE_ORDINARY_SLOTS + 1] = {0};
        if (placement->count > (i32) countof(names)) abort();
        for (i32 index = 0; index < placement->count; index++) names[index] = &placement->names[index];
        shape = mal_poc_shape_keeping(vm, names, keys, (u32) placement->count);
        if (shape == nullptr) {
            // The object is as good without them.
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
            return;
        }
        *start = mal_shape_word(shape);
    }
    if (mal_value_is_heap_type(value, MAL_HEAP_OBJECT))
        mal_object_keep_slots(mal_value_to_object(value), mal_shape_root(&vm->heap), shape);
}

/*
 * What an object of `shape` has once it keeps slots for the names of `placement` as well. Null
 * for one that isn't what the compiler expects of the parent: none of its code looks for the
 * layout of that.
 */
static MAL_RARELY_RUN MalShape *mal_poc_shape_keeping_more(MalVm *vm, const MalShape *shape, const MalPocPlacement *placement) {
    MalShape *next = shape->tree_root;
    if (next == nullptr || shape->slot_end != next->slot_end ||
        next->slot_end + (u32) placement->count - 1 > MAL_SHAPE_ORDINARY_SLOTS) return nullptr;
    const u16 before = next->layout;
    MalLayoutSearch search = {0};
    for (i32 index = 0; index < placement->count; index++) {
        MalValue key = 0;
        next = mal_poc_shape_with_slot(vm, next, &placement->names[index], &key, &search);
        if (next == nullptr) abort();
    }
    if (next->layout == before) return nullptr;
    for (u32 index = 0; index < shape->inline_count; index++)
        next = mal_shape_add_property(next, mal_key_from_value(shape->props[index].key), shape->props[index].attrs);
    assert(next->slot_end == next->tree_root->slot_end);
    return next;
}

void mal_poc_keep_more_slots(MalVm *vm, MalValue value, const MalPocPlacement *placement, uint64_t *known) {
    MAL_POC_HELPER_VALUES(vm, keepMoreSlots, value);
    if (!mal_value_is_heap_type(value, MAL_HEAP_OBJECT)) return;
    MalObject *object = mal_value_to_object(value);
    const MalShape *shape = mal_object_shape(object);
    if (object->shape_word != mal_shape_word(shape)) return;
    if (known[0] != object->shape_word) {
        MalShape *next = mal_poc_shape_keeping_more(vm, shape, placement);
        known[0] = object->shape_word;
        known[1] = next == nullptr ? 0 : mal_shape_word(next);
    }
    if (known[1] != 0) mal_object_keep_slots(object, shape, mal_shape_of_word((uptr) known[1]));
}

/* The shape that a store leaves an object of `shape` in when it only touches its fields. */
static const MalShape *mal_poc_shape_after(
    const MalPocSite *site, const MalShape *shape, const MalObject *prototype
) {
    const MalInlineCache *cache = (const MalInlineCache *) site->cache;
    if (mal_ic_adds_field(cache) && cache->shape == shape &&
        (prototype == nullptr || mal_ic_transition_serves(cache, prototype))) return cache->poly_shape[0];
    bool present = (site->own_shape & ~MAL_OBJECT_STATE_BITS) == mal_shape_word(shape) || (cache->mode == MAL_IC_MODE_SHAPE && cache->shape == shape);
    return present ? shape : nullptr;
}

static MAL_RARELY_RUN void mal_poc_learn_layout(
    MalVm *vm, MalValue constructor, MalPocLayout *layout, const MalPocSite *defined,
    const MalPocSite *assigned, int32_t counts
) {
    MalFunctionObject *target = mal_value_to_function_object(constructor);
    u8 slots = target->construct_slack.slots;
    MalObject *prototype;
    MalInlineCache *known = (MalInlineCache *) &layout->served;
    bool ordinary = mal_vm_try_constructor_prototype_object(vm, constructor, &prototype);
    // It is here for want of a cell.
    if (ordinary && layout->prototype == mal_value_from_object(prototype) && layout->slots == slots) {
        // Or the constructor itself changed, which code asks before the prototype.
        if (!mal_poc_layout_serves(target, layout)) mal_poc_layout_meets(vm, target, layout);
        return;
    }
    // Prototypes that have a setter, or keep changing, cost more than this saves.
    layout->attempts++;
    if (!ordinary) return;
    const MalShape *shape = layout->start != 0
        ? mal_shape_of_word((uptr) layout->start) : mal_shape_root(&vm->heap);
    // A definition asks nothing of the prototypes.
    for (i32 index = 0; shape != nullptr && index < counts >> 16; index++)
        shape = mal_poc_shape_after(&defined[index], shape, nullptr);
    for (i32 index = 0; shape != nullptr && index < (counts & 0xffff); index++)
        shape = mal_poc_shape_after(&assigned[index], shape, prototype);
    if (shape == nullptr || shape->slot_end > slots) return;
    // Like the rows of the stores, it is cleared when anything about the prototypes changes. An
    // object without fields has it only from the first of them, whose address may get another.
    MalObject *last = shape->inline_count == 0 ? prototype : nullptr;
    if (!mal_object_register_prototype_cache(prototype, last, known, true)) return;
    const MalObject object = {
        .header = {.type = MAL_HEAP_OBJECT, .storage = MAL_HEAP_STORAGE_DYNAMIC},
        .extensible = true,
        .storage_kind = MAL_OBJECT_COMPACT,
        .slot_capacity = slots,
        .shape_word = mal_object_shape_word(shape, MAL_OBJECT_COMPACT),
    };
    const usize fields = sizeof(MalObject) + sizeof(void *);
    const usize bytes = fields + sizeof(MalValue) * slots;
    const u32 size_class = mal_heap_size_class(bytes);
    const u64 start = layout->start;
    memset(known, 0, sizeof(MalInlineCache));
    layout->start = start;
    memcpy(layout, &object, sizeof(object));
    layout->prototype = mal_value_from_object(prototype);
    layout->cursor = (u32) (offsetof(MalVm, heap.cell_cursors) + size_class * sizeof(MalHeapCellCursor));
    layout->cell_size = mal_heap_class_cell_size(size_class);
    // Pairs of words from the start of the cell. The first one may begin with a word that the
    // object gets a value for after this.
    layout->spare_start = (u32) (fields + sizeof(MalValue) * shape->slot_end) & ~15u;
    layout->spare_end = (u32) (bytes + 15) & ~15u;
    layout->slots = slots;
    layout->size_class = size_class;
    mal_poc_layout_meets(vm, target, layout);
}

MalValue mal_poc_new_instance(
    MalVm *vm, MalValue constructor, MalPocLayout *layout, const MalPocSite *defined,
    const MalPocSite *assigned, int32_t counts
) {
    MAL_POC_HELPER_VALUES(vm, newInstance, constructor);
    const bool keeps = (counts & MAL_POC_INSTANCE_KEEPS_SLOTS) != 0;
    if (layout->attempts == MAL_POC_LAYOUT_ATTEMPTS || (keeps && layout->start == 0)) return MAL_VALUE_EMPTY;
    const MalValue made = mal_poc_take_instance(vm, constructor, layout);
    if (!mal_value_is_empty(made)) return MAL_OPERATION_RESULT(made);
    mal_poc_learn_layout(vm, constructor, layout, defined, assigned, counts & ~MAL_POC_INSTANCE_KEEPS_SLOTS);
    return MAL_VALUE_EMPTY;
}

MAL_RARELY_RUN bool mal_poc_learn_fields(
    MalVm *vm, MalValue value, MalPocSite *row, const uint64_t *start,
    const MalPocSite *assigned, int32_t counts
) {
    MAL_POC_HELPER_VALUES(vm, learnFields, value);
    // Objects that no row can serve cost more than this saves.
    row->own_field++;
    if (!mal_value_is_heap_type(value, MAL_HEAP_OBJECT)) return false;
    MalObject *object = mal_value_to_object(value);
    const MalShape *before = mal_object_shape(object);
    if (object->shape_word != mal_shape_word(before)) return false;
    const bool behind = (counts & MAL_POC_FIELDS_BEHIND_PARENT) != 0;
    if (before != (behind ? mal_shape_of_word((uptr) start[0]) : mal_shape_root(&vm->heap))) return false;
    const MalObject *prototype = mal_object_prototype(object);
    const MalShape *shape = mal_shape_of_word((uptr) start[behind ? 1 : 0]);
    const i32 definitions = counts >> 16;
    for (i32 index = 0; shape != nullptr && index < definitions; index++)
        shape = mal_poc_shape_after(&row[1 + index], shape, nullptr);
    for (i32 index = 0; shape != nullptr && index < (counts & (MAL_POC_FIELDS_BEHIND_PARENT - 1)); index++)
        shape = mal_poc_shape_after(&assigned[index], shape, prototype);
    if (shape == nullptr) return false;
    MalInlineCache *cache = (MalInlineCache *) row->cache;
    return mal_ic_record_transition(object, before, MAL_VALUE_UNDEFINED, shape, cache) &&
        mal_ic_transition_serves(cache, prototype);
}

MalValue mal_poc_new_receiver(MalVm *vm, MalValue constructor, MalPocLayout *layout) {
    MAL_POC_HELPER_VALUES(vm, newReceiver, constructor);
    mal_poc_stress_effect(vm);
    if (layout != nullptr && layout->attempts < MAL_POC_LAYOUT_ATTEMPTS)
        mal_poc_learn_layout(vm, constructor, layout, nullptr, nullptr, 0);
    return MAL_OPERATION_RESULT(mal_poc_receiver_of(vm, mal_value_to_function_object(constructor)));
}

MalValue mal_poc_new_kept_receiver(
    MalVm *vm, MalValue constructor, MalPocLayout *layout, const MalPocPlacement *placement,
    bool remembers
) {
    MAL_POC_HELPER_VALUES(vm, newKeptReceiver, constructor);
    // A layout that doesn't begin with the slots would give receivers without them.
    const MalValue receiver = mal_poc_new_receiver(vm, constructor, remembers && layout->start != 0 ? layout : nullptr);
    if (vm->completion.kind != MAL_COMPLETION_THROW) mal_poc_keep_slots(vm, receiver, placement, &layout->start);
    return MAL_OPERATION_RESULT(receiver);
}

/* Learning costs more than a few misses, so two constructors with one row take turns of this many. */
#define MAL_POC_CONSTRUCTION_MISSES 8

/*
 * How the objects begin that a constructor gets from a `new` or a `super()` without a place of
 * its own for that, by the function that is new.target. Compiled code finds the row as here.
 */
static __attribute__((noinline)) void mal_poc_learn_construction(MalVm *vm, MalFunctionObject *target) {
#if !MAL_REALMS
    uptr hash = (uptr) target >> MAL_POC_CONSTRUCTION_ADDRESS_SHIFT;
    MalPocConstruction *rows = (MalPocConstruction *) vm->constructions;
    MalPocConstruction *row = &rows[(hash ^ hash >> MAL_POC_CONSTRUCTION_ROWS_BITS) % MAL_CONSTRUCTION_ROWS];
    u32 misses = row->layout.attempts;
    if (misses % MAL_POC_CONSTRUCTION_MISSES == 0) {
        const MalValue constructor = mal_value_from_function_object(target);
        mal_poc_learn_layout(vm, constructor, &row->layout, nullptr, nullptr, 0);
        const i32 index = mal_function_object_function_index(target);
        const MalFunction *function = mal_vm_function(vm, index);
        const bool receives = !mal_vm_is_dynamic_function(index) && function->kind == MAL_FUNCTION_KIND_NORMAL &&
            function->has_prototype && !function->is_derived_constructor;
        // Otherwise the row still is the one of another constructor.
        if (row->layout.served == constructor) row->code = receives ? (void *) function->compiled : nullptr;
    }
    row->layout.attempts = misses + 1;
#else
    (void) vm;
    (void) target;
#endif
}

/*
 * [[Construct]] of a compiled function of this realm, once new.target has settled how many
 * slots a receiver gets. False leaves every other callee to the runtime, with nothing done.
 * Always inlined: what a caller knows of the callee and new.target decides most tests.
 */
static inline __attribute__((always_inline)) bool mal_poc_construct_compiled(
    MalVm *vm, MalValue callee, const MalValue *args, i32 count, MalValue new_target, MalValue *result
) {
    if (!mal_value_is_function_object(callee) || !mal_value_is_function_object(new_target)) return false;
    MalFunctionObject *object = mal_value_to_function_object(callee);
    MalFunctionObject *target = mal_value_to_function_object(new_target);
    const MalFunction *function = mal_vm_function(vm, mal_function_object_function_index(object));
    if (function->kind != MAL_FUNCTION_KIND_NORMAL || !function->has_prototype ||
        function->compiled == nullptr || target->construct_slack.window != 0) return false;
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    bool derived = function->is_derived_constructor;
    MalValue receiver = MAL_VALUE_EMPTY;
    if (!derived) {
        mal_poc_learn_construction(vm, target);
        receiver = mal_poc_receiver_of(vm, target);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            *result = MAL_VALUE_UNDEFINED;
            return true;
        }
    }
    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm, &roots, receiver, new_target, callee, args, count);
    MalValue value = MAL_OPERATION_PROGRAM_CALL(vm, callee,
        function->compiled(
            receiver, count, args, new_target, object->creation_env, callee, nullptr, vm));
    mal_gc_callee_roots_end(vm, &roots);
    if (vm->completion.kind == MAL_COMPLETION_THROW ||
        (derived && !mal_vm_check_derived_construct_result(vm, value))) *result = MAL_VALUE_UNDEFINED;
    else *result = mal_vm_compiled_construct_result(value, receiver);
    return true;
}

static MAL_CONSTRUCT_TEXT bool mal_poc_construct_compiled_out_of_line(
    MalVm *vm, MalValue callee, const MalValue *args, i32 count, MalValue new_target, MalValue *result
) {
    return mal_poc_construct_compiled(vm, callee, args, count, new_target, result);
}

MalValue mal_poc_constructed(MalVm *vm, MalValue value) {
    MAL_POC_HELPER_VALUES(vm, constructed, value);
    if (mal_vm_check_derived_construct_result(vm, value)) return MAL_OPERATION_RESULT(value);
    return MAL_VALUE_UNDEFINED;
}

MAL_CONSTRUCT_TEXT MalValue mal_poc_construct(
    MalVm *vm, int32_t function, const MalValue *operands, int32_t count
) {
    MAL_POC_HELPER_VECTOR(vm, construct, operands, count);
    mal_poc_stress_effect(vm);
    // What the shared entry leaves to this is mostly a built-in constructor.
    if (mal_value_is_native_function_object(operands[0]) &&
        mal_native_function_object_is_constructor(mal_value_to_native_function_object(operands[0])))
        return MAL_OPERATION_RESULT(mal_vm_construct_native_self(vm, operands[0], operands + 2, count - 2));
    MalValue result;
    if (mal_poc_construct_compiled_out_of_line(vm, operands[0], operands + 2, count - 2, operands[0], &result))
        return MAL_OPERATION_RESULT(result);
    MAL_SCOPED_TAIL_RETURN(mal_poc_runtime_construct(vm, function, operands, count));
}

MAL_CONSTRUCT_TEXT MalValue mal_poc_super_construct(
    MalVm *vm, int32_t function, const MalValue *operands, int32_t count
) {
    MAL_POC_HELPER_VECTOR(vm, superConstruct, operands, count);
    mal_poc_stress_effect(vm);
    MalValue result;
    // A receiver that is bound already makes the runtime throw after it constructed.
    if (mal_value_is_empty(operands[2]) &&
        mal_poc_construct_compiled(vm, operands[0], operands + 3, count - 3, operands[1], &result)) return MAL_OPERATION_RESULT(result);
    MAL_SCOPED_TAIL_RETURN(mal_poc_runtime_superConstruct(vm, function, operands, count));
}

static inline __attribute__((always_inline)) MalValue mal_poc_runtime_operation(
    MalVm *vm, int32_t function, const MalValue *operands, int32_t count
) {
    if (!mal_poc_runtime_skips_stress(function)) mal_poc_stress_effect(vm);
    switch ((MalPocRuntimeFunction) function) {
    case MAL_POC_RUNTIME_CONSTRUCT:
    case MAL_POC_RUNTIME_CONSTRUCT_SPREAD:
        if (count < 2 || (function == MAL_POC_RUNTIME_CONSTRUCT_SPREAD && count != 3)) abort();
        if (!mal_vm_is_constructor(vm, operands[0])) {
            mal_error_throw_type_words(vm, "%1 is not a constructor", operands[1], operands[1]);
            return MAL_VALUE_UNDEFINED;
        }
        if (function == MAL_POC_RUNTIME_CONSTRUCT_SPREAD)
            return mal_poc_completion_value(mal_vm_op_construct_spread(vm, operands[0], operands[2]));
        return mal_poc_completion_value(mal_vm_construct_value(vm, operands[0], operands + 2, count - 2));
    case MAL_POC_RUNTIME_IS_EVAL_INTRINSIC:
        if (count != 1) abort();
        return mal_value_is_native_function_object(operands[0]) &&
            operands[0] == vm->intrinsics[MAL_INTRINSIC_EVAL] ? MAL_VALUE_TRUE : MAL_VALUE_FALSE;
    case MAL_POC_RUNTIME_DIRECT_EVAL: {
        if (count != 4) abort();
        MalPocDirectEval eval = mal_poc_state_of(vm)->direct_eval;
        if (eval == nullptr) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE, "Runtime eval is disabled");
            return MAL_VALUE_UNDEFINED;
        }
        MalValue text = operands[0];
        if (operands[1] == MAL_VALUE_TRUE) {
            if (!mal_value_is_array_object(text)) abort();
            if (!mal_array_object_dense_get(mal_value_to_array_object(text), 0, &text))
                text = MAL_VALUE_UNDEFINED;
        }
        return eval(vm, text, operands[2], operands[3]);
    }
    case MAL_POC_RUNTIME_EVAL_MODULE_READ:
    case MAL_POC_RUNTIME_EVAL_MODULE_ASSIGN: {
        bool read = function == MAL_POC_RUNTIME_EVAL_MODULE_READ;
        if (count != (read ? 3 : 4)) abort();
        const MalPocDefinition *definition = mal_poc_callee_definition(vm, operands[0]);
        if (definition == nullptr) abort();
        return mal_poc_module_binding(vm, definition, operands + 1,
            read ? MAL_POC_MODULE_READ : MAL_POC_MODULE_ASSIGN);
    }
    case MAL_POC_RUNTIME_APPLY_LIST:
        if (count != 4) abort();
        // `Reflect.apply` differs only in a list that isn't an object.
        if (mal_value_is_callable(operands[0]) &&
            (operands[3] == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY] ||
                mal_value_is_array_object(operands[2])))
            return mal_poc_forward(vm, vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY], operands[0],
                operands + 1, 2);
        return mal_poc_call_script(vm, operands[3], MAL_VALUE_UNDEFINED, operands, 3);
    case MAL_POC_RUNTIME_CALL_SPREAD:
        if (count != 4) abort();
        return mal_poc_call_list(vm, operands[0], operands[1], operands[2], operands[3]);
    case MAL_POC_RUNTIME_CALL_ITERABLE:
    case MAL_POC_RUNTIME_CONSTRUCT_ITERABLE:
    case MAL_POC_RUNTIME_SUPER_CONSTRUCT_ITERABLE:
        return mal_poc_spread(vm, function, operands, count);
    case MAL_POC_RUNTIME_ARRAY_APPEND:
        if (count < 1 || !mal_value_is_array_object(operands[0])) abort();
        for (int32_t index = 1; index < count && vm->completion.kind != MAL_COMPLETION_THROW; index++)
            mal_poc_append(vm, operands[0], operands[index]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_ARRAY_SPREAD:
        if (count != 3 || !mal_value_is_array_object(operands[0])) abort();
        mal_poc_array_spread(vm, operands[0], operands[1], operands[2]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_ARRAY_FROM:
        return mal_poc_array_from(vm, function, operands, count);
    case MAL_POC_RUNTIME_REQUIRE_DESTRUCTURABLE:
        if (count != 3) abort();
        mal_poc_require_destructurable(vm, operands[0], operands[1], operands[2]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_ASSIGN_LITERAL: {
        if (count < 4 || !mal_value_is_int32(operands[0])) abort();
        const i32 prefix = mal_value_to_i32(operands[0]);
        if (prefix < 1 || prefix > count - 3 || ((count - prefix - 1) & 1)) abort();
        const MalValue *keys = operands + prefix + 1;
        return mal_builtin_object_assign_literal(vm, operands + 1, prefix,
            keys, keys + 1, (count - prefix - 1) / 2, 2, nullptr);
    }
    case MAL_POC_RUNTIME_DEFINE_PROPERTY_FIELDS: {
        if (count < 3 || count > 11 || !mal_value_is_int32(operands[2])) abort();
        i32 recipe = mal_value_to_i32(operands[2]);
        if (recipe >= 0) {
            if (count > 9) abort();
            return mal_builtin_object_define_property_fields(vm, operands, count, (u32) recipe);
        }
        if (count < 5) abort();
        MalValue callee = operands[count - 2], receiver = operands[count - 1];
        count -= 2;
        if (mal_builtin_object_define_property_matches(vm, callee)) {
            return mal_builtin_object_define_property_fields(vm, operands, count, (u32) ~recipe);
        }
        MalValue args[] = {operands[0], operands[1], MAL_VALUE_UNDEFINED};
        MalRootSpan span;
        mal_gc_root(&span, args, countof(args));
        args[2] = mal_builtin_object_materialize_descriptor(vm, (u32) ~recipe, operands + 3, count - 3);
        MalValue result = mal_poc_call_script(vm, callee, receiver, args, 3);
        mal_gc_unroot(&span);
        return result;
    }
    case MAL_POC_RUNTIME_OBJECT_REST:
        if (count < 1) abort();
        return mal_vm_op_copy_data_properties(vm, operands[0], operands + 1, count - 1, 0, 0);
    case MAL_POC_RUNTIME_INSTANCE_OF:
        if (count != 2) abort();
        return mal_vm_binary_op(vm, MAL_BIN_INSTANCEOF, operands[0], operands[1]);
    case MAL_POC_RUNTIME_CLASS_HERITAGE: {
        if (count != 1) abort();
        MalValue parent = operands[0];
        if (mal_value_is_null(parent)) return parent;
        if (!mal_vm_is_constructor(vm, parent)) {
            mal_poc_bad_class_heritage(vm, parent, false);
            return MAL_VALUE_UNDEFINED;
        }
        MalValue prototype;
        if (!mal_vm_get_property(vm, parent,
                mal_intrinsic_string_key(vm, (const byte *) "prototype"), &prototype))
            return MAL_VALUE_UNDEFINED;
        if (!mal_value_is_object(prototype) && !mal_value_is_null(prototype)) {
            mal_poc_bad_class_heritage(vm, prototype, true);
            return MAL_VALUE_UNDEFINED;
        }
        return prototype;
    }
    case MAL_POC_RUNTIME_CLASS_LINK: {
        if (count != 4) abort();
        MalValue parent = operands[2];
        if (!mal_value_is_null(parent))
            mal_vm_op_set_prototype(vm, operands[0], parent, false);
        if (mal_value_is_function_object(parent))
            mal_function_object_reserve_inherited(
                mal_value_to_function_object(operands[0]), mal_value_to_function_object(parent));
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_op_set_prototype(vm, operands[1], operands[3], false);
        return MAL_VALUE_UNDEFINED;
    }
    case MAL_POC_RUNTIME_DEFINE_METHOD:
        if (count != 3) abort();
        mal_vm_op_set_function_name(vm, operands[2], operands[1], 0);
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_op_define_property(vm, operands[0], operands[1], operands[2], false, true, true);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_DEFINE_FIELD:
        if (count != 3) abort();
        mal_poc_define_field(vm, operands[0], operands[1], operands[2]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_DEFINE_GETTER:
    case MAL_POC_RUNTIME_DEFINE_SETTER:
        if (count != 3) abort();
        mal_vm_op_set_function_name(vm, operands[2], operands[1],
            function == MAL_POC_RUNTIME_DEFINE_SETTER ? 2 : 1);
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_op_define_accessor(vm, operands[0], operands[1], operands[2], false,
                function == MAL_POC_RUNTIME_DEFINE_SETTER);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_SUPER_CONSTRUCT:
    case MAL_POC_RUNTIME_SUPER_CONSTRUCT_SPREAD: {
        if (count < 3 || (function == MAL_POC_RUNTIME_SUPER_CONSTRUCT_SPREAD && count != 4)) abort();
        MalValue parent = operands[0];
        MalValue receiver;
        if (function == MAL_POC_RUNTIME_SUPER_CONSTRUCT_SPREAD)
            mal_vm_op_construct_super(vm, parent, operands[3], operands[1], operands[2], &receiver);
        else
            mal_vm_op_construct_super_arguments(vm, parent, operands + 3, count - 3,
                operands[1], operands[2], &receiver);
        return receiver;
    }
    case MAL_POC_RUNTIME_SUPER_GET:
        if (count != 3) abort();
        return mal_vm_op_load_super_property(vm, operands[0], operands[1], operands[2], nullptr, false);
    case MAL_POC_RUNTIME_SUPER_SET:
        if (count != 5) abort();
        mal_vm_op_store_super_property(vm, operands[0],
            operands[1], operands[3], operands[2], operands[4] == MAL_VALUE_TRUE);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_REQUIRE_THIS:
        if (count != 1) abort();
        return mal_poc_require_this(vm, operands[0]);
    case MAL_POC_RUNTIME_UNINITIALIZED:
        if (count != 1) abort();
        mal_poc_throw_uninitialized(vm, operands[0]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_DERIVED_RETURN:
        if (count != 2) abort();
        // The construct seam checks the result after restoring the caller's realm.
        return mal_value_is_undefined(operands[0]) ? operands[1] : operands[0];
    case MAL_POC_RUNTIME_KEY:
        if (count != 1) abort();
        return mal_vm_op_to_property_key(vm, MAL_VALUE_TRUE, operands[0]);
    case MAL_POC_RUNTIME_GET_PROTOTYPE:
        if (count != 1) abort();
        return mal_vm_op_load_prototype(operands[0]);
    case MAL_POC_RUNTIME_PRIVATE_NAME:
        if (count != 0) abort();
        return mal_vm_op_create_private_name(vm);
    case MAL_POC_RUNTIME_NEW_CONTEXT:
        if (count != 1) abort();
        return mal_poc_context_allocate(vm, operands[0]);
    case MAL_POC_RUNTIME_COPY_CONTEXT:
        if (count != 1) abort();
        return mal_poc_context_clone(vm, operands[0]);
    case MAL_POC_RUNTIME_NEW_RECEIVER:
        // The slots that its caller's code keeps are of no use to a portable image.
        if (count < 1 || count > 2 || !mal_value_is_function_object(operands[0])) abort();
        return mal_poc_receiver_of(vm, mal_value_to_function_object(operands[0]));
    case MAL_POC_RUNTIME_RAW_CONTEXT:
    case MAL_POC_RUNTIME_READ_CONTEXT:
    case MAL_POC_RUNTIME_READ_SEALED_CONTEXT: {
        if (count != 2 && (function == MAL_POC_RUNTIME_RAW_CONTEXT || count != 3)) abort();
        MalEnv *context = mal_poc_context(operands[0]);
        i32 slot = mal_poc_context_slot(context, operands[1]);
        MalValue value = mal_env_slot_load(context, slot);
        if (function != MAL_POC_RUNTIME_RAW_CONTEXT && value == MAL_VALUE_EMPTY) {
            if (count != 3) abort();
            mal_poc_throw_uninitialized(vm, operands[2]);
        }
        return function == MAL_POC_RUNTIME_READ_SEALED_CONTEXT
            ? mal_vm_seal_owned_text(value) : value;
    }
    case MAL_POC_RUNTIME_APPEND_OWNED_TEXT:
        if (count != 2) abort();
        return mal_vm_append_owned_text(vm, operands[0], operands[1]);
    case MAL_POC_RUNTIME_INITIALIZE_CONTEXT:
    case MAL_POC_RUNTIME_ASSIGN_CONTEXT: {
        if (count != 3 && (function == MAL_POC_RUNTIME_INITIALIZE_CONTEXT || count != 4)) abort();
        MalEnv *context = mal_poc_context(operands[0]);
        i32 slot = mal_poc_context_slot(context, operands[1]);
        if (function == MAL_POC_RUNTIME_ASSIGN_CONTEXT && mal_env_slot_load(context, slot) == MAL_VALUE_EMPTY) {
            if (count != 4) abort();
            mal_poc_throw_uninitialized(vm, operands[3]);
        } else mal_poc_captures_store(vm, context, slot, operands[2]);
        return MAL_VALUE_UNDEFINED;
    }
    case MAL_POC_RUNTIME_BIGINT_LITERAL: {
        if (count != 1 || !mal_value_is_string(operands[0])) abort();
        return mal_poc_bigint_literal(vm, operands[0]);
    }
    case MAL_POC_RUNTIME_LITERAL_DEFINE: {
        if (count != 4 || !mal_value_is_int32(operands[3])) abort();
        i32 kind = mal_value_to_i32(operands[3]);
        if (kind < 0 || kind > 3) abort();
        if (kind != 0)
            mal_vm_op_set_function_name(vm, operands[2], operands[1], kind == 3 ? 0 : (u8) kind);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            if (kind == 1 || kind == 2)
                mal_vm_op_define_accessor(vm, operands[0], operands[1], operands[2], true, kind == 2);
            else
                mal_vm_op_define_property(vm, operands[0], operands[1], operands[2], true, true, true);
        }
        return MAL_VALUE_UNDEFINED;
    }
    case MAL_POC_RUNTIME_LITERAL_PROTO:
        if (count != 2) abort();
        mal_vm_op_set_prototype(vm, operands[0], operands[1], true);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_REFUSE_PRIVATE: {
        if (count != 2 || !mal_value_is_string(operands[0]) || !mal_value_is_int32(operands[1])) abort();
        static const char *const words[] = {
            [MAL_POC_REFUSAL_ASSIGN] = "Private method '%1' is not writable",
            [MAL_POC_REFUSAL_GET] = "'%1' was defined without a getter",
            [MAL_POC_REFUSAL_SET] = "'%1' was defined without a setter",
        };
        mal_error_throw_type_words(vm, words[mal_value_to_i32(operands[1])], operands[0], operands[0]);
        return MAL_VALUE_UNDEFINED;
    }
    case MAL_POC_RUNTIME_PUBLISH_SOURCE_BUILTIN: {
        if (count != 2 || !mal_value_is_string(operands[0])) abort();
        usize length;
        byte *id = mal_poc_utf8(vm, operands[0], &length);
        if (id == nullptr) return MAL_VALUE_UNDEFINED;
        mal_node_module_publish(vm, (const char *) id, nullptr, 0, operands[1]);
        free(id);
        return MAL_VALUE_UNDEFINED;
    }
    case MAL_POC_RUNTIME_HOST_READ: {
        if (count != 1 || !mal_value_is_int32(operands[0])) abort();
        i32 slot = mal_value_to_i32(operands[0]);
        if (slot < 0 || slot >= MAL_POC_TOTAL_HOST_SLOTS) abort();
        // Installer selection enforces availability. Some bindings, such as workerData, export undefined.
        return vm->globals[slot];
    }
    case MAL_POC_RUNTIME_HAS_MODULE_NAMESPACE: {
        if (count != 1 || !mal_value_is_string(operands[0])) abort();
        MalValue cache = vm->globals[MAL_POC_NAMESPACES_GLOBAL];
        MalKey key;
        return mal_value_new_boolean(mal_value_is_object(cache) &&
            mal_vm_to_property_query(vm, operands[0], &key) &&
            mal_object_get_own(mal_value_to_object(cache), key).present);
    }
    case MAL_POC_RUNTIME_MODULE_NAMESPACE:
        return mal_poc_namespace(vm, operands[0], false);
    case MAL_POC_RUNTIME_DEFERRED_NAMESPACE:
        return mal_poc_namespace(vm, operands[0], true);
    case MAL_POC_RUNTIME_POPULATE_NAMESPACE:
        mal_poc_populate_namespace(vm, operands[0], operands[1]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_REQUIRE_COMMON_JS:
        if (count < 1 || count > 2) abort();
        return mal_poc_require_commonjs(vm, operands[0], count == 2 ? operands[1] : MAL_VALUE_UNDEFINED);
    case MAL_POC_RUNTIME_PREPARE_COMMON_JS_EXPORTS: {
        if (count != 5 || !mal_value_is_function_object(operands[0]) ||
            !mal_value_is_function_object(operands[2]) || !mal_value_is_int32(operands[3]) ||
            !mal_value_is_string(operands[4])) return MAL_VALUE_UNDEFINED;
        i32 wrapper = mal_function_object_function_index(mal_value_to_function_object(operands[0]));
        i32 body = mal_function_object_function_index(mal_value_to_function_object(operands[2]));
        i32 index = mal_value_to_i32(operands[3]);
        if (wrapper <= 0 || wrapper > program_row_count || body <= 0 || body > program_row_count ||
            !(definition_rows[wrapper]->flags & MAL_POC_DEFINITION_COMMONJS) ||
            index < 0 || index >= mal_poc_module_cells(definition_rows[body]))
            return MAL_VALUE_UNDEFINED;
        MalCjsModuleSlot *slot = &vm->cjs_registry[commonjs_ids[wrapper]];
        if (slot->module_object != operands[1] || slot->constant_guard != nullptr)
            return MAL_VALUE_UNDEFINED;
        MalValue *guard = &mal_poc_state_of(vm)->module_cells[body][index];
        if (*guard == MAL_VALUE_EMPTY) {
            slot->pending_constants = operands[4];
            slot->constant_guard = guard;
        }
        return MAL_VALUE_UNDEFINED;
    }
    case MAL_POC_RUNTIME_REQUIRE_BUILTIN:
        if (count != 1 || !mal_value_is_string(operands[0])) abort();
        return mal_node_module_get_linked(vm, mal_value_to_string(operands[0]));
    case MAL_POC_RUNTIME_REQUIRE_FUNCTION:
        return mal_poc_require_function(vm, operands[0], operands[1]);
    case MAL_POC_RUNTIME_SET_MAIN_MODULE:
        if (count != 1) abort();
        mal_poc_set_main_module(vm, operands[0]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_SNAPSHOT_COMMON_JS_EXPORT: {
        MalValue exports = operands[0];
        if (mal_value_is_nil(exports)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object");
            return MAL_VALUE_UNDEFINED;
        }
        if (!mal_value_is_object(exports)) {
            exports = mal_builtin_object_box_primitive(vm, exports);
            if (mal_value_is_undefined(exports)) return MAL_VALUE_UNDEFINED;
        }
        MalRootSpan root;
        mal_gc_root(&root, &exports, 1);
        MalValue value = MAL_VALUE_UNDEFINED;
        MalKey key;
        bool present;
        MalPropertyDesc property;
        if (mal_vm_to_property_query(vm, operands[1], &key) &&
            mal_vm_get_own_property(vm, exports, key, &present, &property) && present &&
            !mal_vm_get_property(vm, exports, key, &value)) {
            value = MAL_VALUE_UNDEFINED;
            if (vm->completion.kind == MAL_COMPLETION_THROW) (void) mal_poc_catch(vm);
        }
        mal_gc_unroot(&root);
        return value;
    }
    case MAL_POC_RUNTIME_EVALUATE_MODULE:
        mal_poc_evaluate_module(vm, operands[0]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_EVALUATE_MODULE_GRAPH:
        if (count != 3) abort();
        mal_poc_evaluate_module_graph(vm, operands[0], operands[1], operands[2]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_NEW_DISPOSE_CAPABILITY:
        if (count != 0) abort();
        return mal_dispose_capability_new(vm);
    case MAL_POC_RUNTIME_ADD_DISPOSABLE_RESOURCE:
        if (count != 3) abort();
        return mal_dispose_capability_add(vm, operands[0], operands[1], mal_value_to_boolean(operands[2]));
    case MAL_POC_RUNTIME_DISPOSE_SCOPE:
        if (count != 3) abort();
        return mal_dispose_capability_sync(vm, operands[0], mal_value_to_boolean(operands[1]), operands[2]);
    case MAL_POC_RUNTIME_DISPOSE_SCOPE_STEP:
        if (count != 3) abort();
        return mal_dispose_capability_step(vm, operands[0], mal_value_to_boolean(operands[1]), operands[2]);
    case MAL_POC_RUNTIME_WITH_OBJECT:
        if (count != 1) abort();
        return mal_vm_with_object(vm, operands[0]);
    case MAL_POC_RUNTIME_WITH_HAS_BINDING:
        if (count != 2) abort();
        return mal_value_new_boolean(mal_vm_with_has_binding(vm, operands[0], operands[1]));
    case MAL_POC_RUNTIME_WITH_GET_BINDING:
        if (count != 3) abort();
        return mal_vm_with_get_binding(vm, operands[0], operands[1], operands[2] == MAL_VALUE_TRUE);
    case MAL_POC_RUNTIME_WITH_SET_BINDING:
        if (count != 4) abort();
        mal_vm_with_set_binding(vm, operands[0], operands[1], operands[2], operands[3] == MAL_VALUE_TRUE);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_ATTACH_CREATED_REQUIRE:
        return mal_poc_attach_created_require(vm, operands[0], operands[1]);
    case MAL_POC_RUNTIME_STRING_CODE_UNITS:
        if (count != 1 || !mal_value_is_string(operands[0])) abort();
        return mal_poc_string_code_units(vm, mal_value_to_string(operands[0]));
    case MAL_POC_RUNTIME_REGEXP_LITERAL:
        if (count != 2 || !mal_value_is_string(operands[0]) || !mal_value_is_string(operands[1])) abort();
        return mal_regexp_create_optional(vm, mal_value_to_string(operands[0]), mal_value_to_string(operands[1]));
    case MAL_POC_RUNTIME_FOR_IN_KEYS:
        if (count != 1) abort();
        return mal_for_in_keys(vm, operands[0]);
    case MAL_POC_RUNTIME_TEMPLATE_OBJECT:
        if (count != 2 || !mal_value_is_array_object(operands[0]) ||
                !mal_value_is_array_object(operands[1])) abort();
        mal_vm_freeze_template_object(vm, mal_value_to_array_object(operands[0]),
            mal_value_to_array_object(operands[1]));
        return operands[0];
    case MAL_POC_RUNTIME_GET_ASYNC_ITERATOR:
        return mal_poc_get_async_iterator(vm, operands[0]);
    case MAL_POC_RUNTIME_ITERATOR_INVOKE:
        return mal_poc_iterator_invoke(vm, operands[0], operands[1], operands[2], operands[3] == MAL_VALUE_TRUE);
    case MAL_POC_RUNTIME_ITERATOR_RESULT:
        if (mal_value_is_object(operands[0])) return operands[0];
        mal_error_throw_iterator_result(vm, operands[0]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_MISSING_ITERATOR_THROW:
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The iterator does not provide a 'throw' method");
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_JSON_MODULE:
        if (count != 1) abort();
        return mal_poc_json_module(vm, operands[0]);
    case MAL_POC_RUNTIME_CONSTRUCT_MODULE_COLLECTION: {
        if (count != 4) abort();
        bool map = operands[3] == MAL_VALUE_TRUE;
        MalIntrinsic constructor = map ? MAL_INTRINSIC_MAP_CONSTRUCTOR : MAL_INTRINSIC_SET_CONSTRUCTOR;
        if (mal_value_is_native_function_object(operands[0]) &&
                operands[0] == vm->intrinsics[constructor] && mal_vm_watched_methods_intact(vm) && mal_builtin_array_iterator_protocol_guard(vm)) {
            return mal_module_data_collection(vm, operands[2], map);
        }
        MalValue arguments[] = {
            operands[0], operands[1], mal_module_data_materialize(vm, operands[2], nullptr, 0),
        };
        if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
        MalRootSpan roots;
        mal_gc_root(&roots, arguments, countof(arguments));
        MalValue result = mal_poc_construct(vm, MAL_POC_RUNTIME_CONSTRUCT, arguments, countof(arguments));
        mal_gc_unroot(&roots);
        return result;
    }
    case MAL_POC_RUNTIME_MATERIALIZE_MODULE_DATA: {
        if (count < 1) abort();
        if (mal_value_is_function_object(operands[0])) {
            MalModuleDataImage image = mal_poc_prepared_data_image(mal_poc_callee_definition(vm, operands[0]));
            if (image.bytes != nullptr)
                return mal_module_data_image(vm, &image, MAL_VALUE_UNDEFINED, operands + 1, (u32) count - 1);
        }
        return mal_module_data_materialize(vm, operands[0], operands + 1, (u32) count - 1);
    }
    case MAL_POC_RUNTIME_TRY_INSTALL_MODULE_DATA: {
        if (count < 3 || !mal_value_is_function_object(operands[0]) || !mal_value_is_int32(operands[2])) abort();
        MalModuleDataImage image = mal_poc_prepared_data_image(mal_poc_callee_definition(vm, operands[0]));
        MalModuleDataImage selected;
        if (!mal_module_data_select_exports(&image, mal_value_to_i32(operands[2]), &selected)) abort();
        return mal_value_new_boolean(mal_module_data_try_exports(
            vm, &selected, operands[1], operands + 3, (u32) count - 3));
    }
    case MAL_POC_RUNTIME_BYTES_MODULE:
        if (count != 1) abort();
        return mal_poc_bytes_module(vm, operands[0]);
    case MAL_POC_RUNTIME_IMPORT_META:
        if (count != 2 && count != 5) abort();
        return mal_poc_import_meta(vm, operands, count);
    case MAL_POC_RUNTIME_DELETE_PROPERTY:
        if (count != 3) abort();
        return mal_vm_op_delete_property(vm, operands[0], operands[1], operands[2] == MAL_VALUE_TRUE);
    case MAL_POC_RUNTIME_DELETE_SUPER:
        if (count != 0) abort();
        mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, "Unsupported reference to 'super'");
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_SCRIPT_DECLARATIONS:
        if (count < 1 || (count - 1) % 3 != 0) abort();
        mal_poc_script_declarations(vm, operands[0], &operands[1], (count - 1) / 3);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_DELETE_GLOBAL:
        if (count != 1) abort();
        return mal_poc_delete_global(vm, operands[0]);
    case MAL_POC_RUNTIME_HAS_GLOBAL:
        if (count != 1) abort();
        return mal_poc_has_global(vm, operands[0]);
    case MAL_POC_RUNTIME_REFERENCE_ERROR:
    case MAL_POC_RUNTIME_SYNTAX_ERROR: {
        if (count != 1 || !mal_value_is_string(operands[0])) abort();
        usize length;
        byte *message = mal_poc_utf8(vm, operands[0], &length);
        if (message == nullptr) return MAL_VALUE_UNDEFINED;
        mal_vm_throw_error(vm, function == MAL_POC_RUNTIME_SYNTAX_ERROR
            ? MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE : MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, message);
        free(message);
        return MAL_VALUE_UNDEFINED;
    }
    case MAL_POC_RUNTIME_GLOBAL_OBJECT:
        if (count != 0) abort();
        return vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    case MAL_POC_RUNTIME_ARRAY_APPEND_HOLES: {
        if (count != 2 || !mal_value_is_array_object(operands[0]) ||
                !mal_value_is_int32(operands[1]) || mal_value_to_i32(operands[1]) <= 0) abort();
        MalArrayObject *array = mal_value_to_array_object(operands[0]);
        u32 holes = (u32) mal_value_to_i32(operands[1]);
        if (holes > UINT32_MAX - array->length) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid array length");
            return MAL_VALUE_UNDEFINED;
        }
        mal_array_object_set_length(array, array->length + holes);
        return MAL_VALUE_UNDEFINED;
    }
    case MAL_POC_RUNTIME_SLOPPY_THIS:
        if (count != 1) abort();
        if (mal_value_is_undefined(operands[0]) || mal_value_is_null(operands[0]))
            return vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
        return mal_value_is_object(operands[0])
            ? operands[0] : mal_builtin_object_box_primitive(vm, operands[0]);
    case MAL_POC_RUNTIME_ASSIGN_CONSTANT:
        if (count != 0) abort();
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Assignment to constant variable.");
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_BIND_THIS: {
        if (count != 3) abort();
        MalEnv *context = mal_poc_context(operands[0]);
        i32 slot = mal_poc_context_slot(context, operands[1]);
        // BindThisValue checks the binding once the parent constructor returns: an
        // arrow that ran super() during that constructor has bound it already.
        if (mal_env_slot_load(context, slot) != MAL_VALUE_EMPTY) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE,
                (const byte *) "Super constructor may only be called once");
            return MAL_VALUE_UNDEFINED;
        }
        mal_poc_captures_store(vm, context, slot, operands[2]);
        return MAL_VALUE_UNDEFINED;
    }
    case MAL_POC_RUNTIME_ARGUMENTS_OBJECT: {
        if (count < 3 || !mal_value_is_array_object(operands[0])) abort();
        MalArrayObject *actual = mal_value_to_array_object(operands[0]);
        bool mapped = operands[1] == MAL_VALUE_TRUE;
        int32_t map_count = count - 3;
        if ((u32) map_count > actual->dense_count) map_count = (i32) actual->dense_count;
        MalEnv *bindings = map_count ? mal_poc_new_captures(vm, map_count) : nullptr;
        MalValue root = bindings ? mal_value_from_heap(&bindings->header) : MAL_VALUE_UNDEFINED;
        MalRootSpan span;
        mal_gc_root(&span, &root, 1);
        i32 *map = map_count ? malloc((usize) map_count * sizeof(i32)) : nullptr;
        if (map_count && map == nullptr) {
            mal_gc_unroot(&span);
            mal_vm_throw_allocation_error(vm);
            return MAL_VALUE_UNDEFINED;
        }
        for (i32 index = 0; index < map_count; index++) {
            MalValue cell = operands[3 + index];
            map[index] = cell == MAL_VALUE_UNDEFINED ? -1 : index;
            mal_poc_captures_store(vm, bindings, index, cell);
        }
        MAL_PERF_COUNT(arguments_objects);
        MalArgumentsObject *object = mal_arguments_object_new(vm, bindings, map, map_count,
            actual->elements, (i32) actual->dense_count, mapped, operands[2]);
        object->indirect_map = map_count != 0;
        free(map);
        mal_gc_unroot(&span);
        return mal_value_from_object(&object->object);
    }
    case MAL_POC_RUNTIME_IMPORT_MODULE_REQUEST:
        if (count != 4 || !mal_value_is_int32(operands[3])) abort();
#if !MAL_REALMS
        if (!mal_value_is_string(operands[2])) abort();
#endif
        return mal_poc_import_request(vm, operands[0], operands[2], operands[1],
            mal_value_to_i32(operands[3]));
    case MAL_POC_RUNTIME_IMPORT_REGISTERED_MODULE:
        if (count != 2 || !mal_value_is_string(operands[1])) abort();
        return mal_poc_import_registered_module(vm, operands[0], operands[1]);
    case MAL_POC_RUNTIME_IMPORT_MODULE:
        return mal_poc_import_module(vm, operands, MAL_VALUE_UNDEFINED);
    case MAL_POC_RUNTIME_OBJECT_SPREAD:
        if (count != 2) abort();
        if (!mal_value_is_heap_type(operands[0], MAL_HEAP_OBJECT)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid object spread target");
            return MAL_VALUE_UNDEFINED;
        }
        mal_vm_op_merge_data_properties(vm, operands[0], operands[1]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_CLONE_OBJECT:
        if (count < 2 || count % 2 != 0 || !mal_value_is_int32(operands[1])) abort();
        return mal_poc_clone_and_define(vm, operands, count);
    case MAL_POC_RUNTIME_TO_NUMERIC:
        if (count != 1) abort();
        return mal_vm_unary_op_fast(vm, MAL_UNARY_TO_NUMERIC, operands[0]);
    case MAL_POC_RUNTIME_NUMERIC_UPDATE:
        if (count != 2 || !mal_value_is_int32(operands[1])) abort();
        return mal_vm_unary_op_fast(vm,
            mal_value_to_i32(operands[1]) == 1 ? MAL_UNARY_INCREMENT : MAL_UNARY_DECREMENT,
            operands[0]);
    case MAL_POC_RUNTIME_ASYNC_START:
        if (count != 0) abort();
        return mal_vm_op_async_result_compiled(vm);
    case MAL_POC_RUNTIME_ASYNC_RESOLVE:
    case MAL_POC_RUNTIME_ASYNC_REJECT:
        if (count != 2 || !mal_value_is_promise_object(operands[0])) abort();
        mal_vm_op_async_complete_compiled(vm, mal_value_to_promise_object(operands[0])->async_owner,
            operands[0], function == MAL_POC_RUNTIME_ASYNC_REJECT, operands[1]);
        return MAL_VALUE_UNDEFINED;
    case MAL_POC_RUNTIME_TEMPLATE_PART:
        if (count != 1) abort();
        return mal_ops_is_number(operands[0]) ? operands[0] : mal_poc_to_string(vm, operands[0]);
    case MAL_POC_RUNTIME_TEMPLATE_LENGTH:
        if (count != 3 || !mal_value_is_int32(operands[2])) abort();
        return mal_vm_string_concat_length(vm, operands[0], operands[1], (u32) mal_value_to_i32(operands[2]));
    case MAL_POC_RUNTIME_TEMPLATE_CONCAT:
        return mal_vm_concat_strings(vm, operands, count);
    case MAL_POC_RUNTIME_ENUMERATED_READ: {
        MalValue cursor_mode = count == 4 ? operands[3] : MAL_VALUE_UNDEFINED;
        if (cursor_mode == MAL_VALUE_TRUE && (!mal_value_is_heap_type(operands[2], MAL_HEAP_ENV) ||
            ((const MalEnv *) mal_value_to_heap(operands[2]))->slot_count != MAL_POC_ITERATOR_RECORD_WORDS))
            return mal_vm_op_load_property(vm, operands[0], operands[1]);
        return mal_poc_get_enumerated_element(vm, operands[0], operands[1], operands[2], cursor_mode, nullptr);
    }
    MAL_POC_RUNTIME_ELSEWHERE
    case MAL_POC_RUNTIME_FUNCTION_COUNT:
        break;
    }
    abort();
}
#pragma GCC diagnostic pop

MalValue mal_poc_runtime(MalVm *vm, int32_t function, const MalValue *operands, int32_t count) {
    MAL_POC_OPERATION_SCOPE(vm, MAL_POC_ASSERT_RUNTIME, function, operands, count);
    return MAL_OPERATION_RESULT(mal_poc_runtime_operation(vm, function, operands, count));
}

/* A native site names the entry for its operation, so the linker can drop every other case. */
#define MAL_RUNTIME_ENTRY(symbol, operation) \
    MalValue symbol(MalVm *vm, int32_t function, const MalValue *operands, int32_t count) { \
        (void) function; \
        MAL_POC_OPERATION_SCOPE(vm, MAL_POC_ASSERT_RUNTIME, operation, operands, count); \
        return MAL_OPERATION_RESULT(mal_poc_runtime_operation(vm, operation, operands, count)); \
    }
MAL_POC_RUNTIME_ENTRIES(MAL_RUNTIME_ENTRY)
#undef MAL_RUNTIME_ENTRY

