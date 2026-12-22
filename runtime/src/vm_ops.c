#include "vm_ops.h"
#include "number_text.h"

#include <assert.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include "ascii.h"
#include "array_object.h"
#include "arguments_object.h"
#include "async_function.h"
#include "bound_function_object.h"
#include "checked_size.h"
#include "builtin_array.h"
#include "builtin_array_buffer.h"
#include "builtin_typed_array.h"
#include "builtin_async_generator.h"
#include "builtin_async_iterator.h"
#include "builtin_bigint.h"
#include "builtin_boolean.h"
#include "builtin_date.h"
#include "language_components.h"
#include "builtin_function.h"
#include "builtin_iterator.h"
#include "builtin_map.h"
#include "builtin_math.h"
#include "builtin_number.h"
#include "builtin_object.h"
#include "builtin_promise.h"
#include "builtin_set.h"
#include "builtin_string.h"
#include "function_object.h"
#include "gc.h"
#include "generator_object.h"
#include "intrinsics.h"
#include "map_object.h"
#include "promise_object.h"
#include "primordials.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "module_namespace_object.h"
#include "object_ops.h"
#include "primitive_wrapper_object.h"
#include "profile.h"
#include "property_iter.h"
#include "proxy_object.h"
#include "rooted_collection.h"
#include "shape.h"
#include "typed_array_object.h"
#include "value_ops.h"
#include "weak_collection.h"

__attribute__((noinline)) MAL_PRESERVE_MOST MalValue mal_leaf_non_number_i32(MalValue value) {
    if (mal_value_is_string(value)) {
        MalValue number = mal_ops_string_value_to_number(mal_value_to_string(value));
        return mal_value_from_i32(mal_ops_number_value_to_i32(number));
    }
    if (mal_value_is_boolean(value)) return mal_value_from_i32(mal_value_to_boolean(value));
    if (mal_value_is_nil(value)) return mal_value_from_i32(0);
    return MAL_VALUE_EMPTY;
}

MalValue mal_vm_function_prototype(MalVm *vm, MalValue function_value);

static bool mal_vm_resolve_synthetic_property(MalVm *vm, MalValue object_value, MalKey key, MalValue *value_out);

static bool mal_module_namespace_key_triggers(
    MalVm *vm,
    MalModuleNamespaceObject *ns,
    MalKey key
) {
    if (!ns->deferred || key.kind == MAL_KEY_SYMBOL) return false;
    return key.kind != MAL_KEY_STRING ||
        !mal_string_equals(
            mal_value_to_string(key.value),
            mal_intrinsic_ascii(vm, "then"));
}

static bool mal_module_namespace_ensure_for_key(
    MalVm *vm,
    MalModuleNamespaceObject *ns,
    MalKey key
) {
    return !mal_module_namespace_key_triggers(vm, ns, key) ||
        mal_module_namespace_ensure_evaluated(vm, ns);
}
static bool mal_vm_key_is_prototype(MalKey key);
static bool mal_vm_key_is_legacy_function_property(MalKey key);

// Diagnostic counter for the isolate on the current mutator thread.
static MAL_ISOLATE_LOCAL u64 g_stack_object_materializations = 0;

u64 mal_vm_stack_object_materialization_count(void) {
    return g_stack_object_materializations;
}

bool mal_vm_try_fresh_dense_indexed_fill_reserve(
    MalVm *vm, MalValue array_value, u32 needed
) {
    if (!mal_vm_array_elements_intact(vm) || !mal_value_is_array_object(array_value)) {
        MAL_PERF_COUNT(array_indexed_fill_guard_fallbacks);
        return false;
    }
    MalArrayObject *array = mal_value_to_array_object(array_value);
    MalValue prototype = vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE];
    if (!mal_value_is_array_object(prototype) ||
        mal_object_prototype(&array->object) != mal_value_to_object(prototype)) {
        MAL_PERF_COUNT(array_indexed_fill_guard_fallbacks);
        return false;
    }
    if (!mal_array_object_fresh_dense_reserve_exact(array, needed)) {
        MAL_PERF_COUNT(array_indexed_fill_guard_fallbacks);
        return false;
    }

#if MAL_PERF_STATS
    if (mal_perf_stats_enabled) {
        u64 geometric_allocations = 0;
        u64 geometric_bytes = 0;
        u32 capacity = 0;
        while (capacity < needed) {
            capacity = capacity == 0 ? 4 : capacity * 2;
            geometric_allocations++;
            geometric_bytes += mal_heap_allocation_charge(sizeof(MalValue) * (usize) capacity);
        }
        u64 exact_bytes = mal_heap_allocation_charge(sizeof(MalValue) * (usize) needed);
        MAL_PERF_COUNT(array_indexed_fill_reserves);
        MAL_PERF_ADD(array_indexed_fill_reserved_slots, needed);
        MAL_PERF_ADD(
            array_indexed_fill_allocations_avoided,
            geometric_allocations == 0 ? 0 : geometric_allocations - 1
        );
        MAL_PERF_ADD(
            array_indexed_fill_raw_bytes_avoided,
            geometric_bytes > exact_bytes ? geometric_bytes - exact_bytes : 0
        );
    }
#endif
    return true;
}

static const i32 *mal_op_instruction_data(MalCallable *callable, i32 offset) {
    return callable->function->instruction_data + offset;
}

MalValue mal_vm_add(MalVm *vm, MalValue left, MalValue right) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_symbol(left) || mal_value_is_symbol(right)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert a Symbol value");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue result;
    if (!mal_ops_add_checked(&vm->heap, left, right, &result)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        }
        return mal_value_new_undefined();
    }
    return result;
}

MalValue mal_vm_concat_strings_known(MalVm *vm, MalString *left, MalString *right) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (mal_string_length(left) == 0) return mal_value_from_string(right);
    if (mal_string_length(right) == 0) return mal_value_from_string(left);
    MalString *result;
    if (!mal_string_append_checked(&vm->heap, left, right, &result)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return MAL_VALUE_UNDEFINED;
    }
    return mal_value_from_string(result);
}

MalValue mal_vm_concat_primitive_strings(MalVm *vm, MalValue left, MalValue right) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (mal_value_is_object(left) || mal_value_is_object(right) || mal_value_is_symbol(left) ||
        mal_value_is_symbol(right) ||
        (!mal_value_is_string(left) && !mal_value_is_string(right))) {
        abort();
    }
    return mal_vm_add(vm, left, right);
}

MalValue mal_vm_string_concat_length_slow(
    MalVm *vm, MalValue prefix_length, MalValue part, u32 following_quasi_length
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (!mal_ops_is_number(prefix_length) ||
        !(mal_value_is_string(part) || mal_ops_is_number(part))) abort();
    f64 prefix = mal_ops_number_as_f64(prefix_length);
    if (!(prefix >= 0 && prefix <= MAL_STRING_MAX_CODE_UNITS) ||
        prefix != (usize) prefix || following_quasi_length > MAL_STRING_MAX_CODE_UNITS) abort();
    usize part_length = mal_value_is_string(part)
        ? mal_string_length(mal_value_to_string(part)) : mal_ops_number_string_length(part);
    usize length;
    if (!mal_checked_size_add((usize) prefix, part_length,
            MAL_STRING_MAX_CODE_UNITS, &length) ||
        !mal_checked_size_add(length, following_quasi_length, MAL_STRING_MAX_CODE_UNITS, &length)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return MAL_VALUE_UNDEFINED;
    }
    return mal_ops_number_value((f64) length);
}

static MalString *mal_vm_concat_mixed_parts(MalVm *vm, MalValue *parts, i32 count, bool template) {
    usize length = 0;
    bool integers = false, converted = false;
    // A fused chain must raise a prefix length error before converting a later part.
    for (i32 i = 0; i < count; i++) {
        usize part_length;
        if (mal_value_is_int32(parts[i])) {
            integers = true;
            part_length = mal_number_int32_decimal_length(mal_value_to_i32(parts[i]));
        } else {
            if (!mal_value_is_string(parts[i])) {
                if (mal_value_is_object(parts[i]) || mal_value_is_symbol(parts[i])) abort();
                parts[i] = mal_value_from_string(mal_ops_to_string(&vm->heap, parts[i]));
                converted = true;
            }
            part_length = mal_value_to_string(parts[i])->length;
        }
        if (!mal_checked_size_add(length, part_length, MAL_STRING_MAX_CODE_UNITS, &length))
            return nullptr;
    }
    if (integers && converted) {
        MalString *flat = mal_ops_try_concat_int32_parts(&vm->heap, parts, count, template);
        if (flat != nullptr) return flat;
    }
    // A rope keeps real heap strings as children, including its integer leaves.
    MalString *strings[MAL_STRING_CONCAT_MAX_INPUTS];
    for (i32 i = 0; i < count; i++) {
        if (mal_value_is_int32(parts[i]))
            parts[i] = mal_value_from_string(mal_ops_to_string(&vm->heap, parts[i]));
        strings[i] = mal_value_to_string(parts[i]);
    }
    MalString *result;
    bool built = template ? mal_string_new_template_parts_checked(&vm->heap, strings, (usize) count, &result)
        : mal_string_new_parts_checked(&vm->heap, strings, (usize) count, &result);
    return built ? result : nullptr;
}

MalValue mal_vm_concat_strings(MalVm *vm, MalValue *parts, i32 count, bool template) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (count < 2 || count > MAL_STRING_CONCAT_MAX_INPUTS || parts == nullptr) abort();
    MalRootSpan span;
    mal_gc_root(&span, parts, count);
    MalString *strings[MAL_STRING_CONCAT_MAX_INPUTS];
    MalString *result = nullptr;
    for (i32 i = 0; i < count; i++) {
        if (mal_value_is_string(parts[i])) {
            strings[i] = mal_value_to_string(parts[i]);
            continue;
        }
        if (mal_value_is_int32(parts[i]))
            result = mal_ops_try_concat_int32_parts(&vm->heap, parts, count, template);
        if (result == nullptr && mal_ops_is_number(parts[i]))
            result = mal_ops_try_concat_number_parts(&vm->heap, parts, count,
                template ? MAL_STRING_SHORT_CONCAT_MAX : MAL_STRING_CELL_LATIN1_CODE_UNITS);
        if (result != nullptr) break;
        result = mal_vm_concat_mixed_parts(vm, parts, count, template);
        if (result == nullptr) goto overflow;
        break;
    }
    if (result == nullptr) {
        bool built = template ? mal_string_new_template_parts_checked(&vm->heap, strings, (usize) count, &result)
            : mal_string_new_parts_checked(&vm->heap, strings, (usize) count, &result);
        if (!built) goto overflow;
    }
    mal_gc_unroot(&span);
    return mal_value_from_string(result);
overflow:
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    mal_gc_unroot(&span);
    return MAL_VALUE_UNDEFINED;
}

static bool mal_local_string_builder_copy(MalLocalStringBuilder *builder, MalString *string) {
    usize length = string->length;
    if (length > MAL_LOCAL_STRING_BUILDER_CAPACITY - builder->length) return false;
    if (builder->wide) {
        mal_string_copy_range_to(string, 0, length, builder->units.utf16 + builder->length);
    } else if (string->latin1) {
        mal_string_copy_latin1_to(string, builder->units.latin1 + builder->length);
    } else {
        // Descending order reads each narrow unit before its widened slot overwrites it.
        for (u32 index = builder->length; index-- > 0;)
            builder->units.utf16[index] = builder->units.latin1[index];
        builder->wide = true;
        mal_string_copy_range_to(string, 0, length, builder->units.utf16 + builder->length);
    }
    builder->length += (u32) length;
    return true;
}

bool mal_local_string_builder_adopt_string(MalLocalStringBuilder *builder, MalString *string) {
    mal_local_string_builder_clear(builder);
    builder->active = mal_local_string_builder_copy(builder, string);
    return builder->active;
}

bool mal_local_string_builder_append_string(MalLocalStringBuilder *builder, MalString *string) {
    if (!mal_local_string_builder_copy(builder, string)) return false;
    builder->synced = false;
    MAL_PERF_COUNT(string_builder_appends);
    return true;
}

MalValue mal_local_string_builder_materialize(MalVm *vm, MalLocalStringBuilder *builder) {
    MAL_PERF_COUNT(string_builder_materializations);
    builder->synced = true;
    if (builder->wide)
        return mal_value_from_string(
            mal_string_new_copy(&vm->heap, builder->units.utf16, builder->length));
    if (builder->length == 1) {
        MalString *character = vm->code_unit_strings[builder->units.latin1[0]];
        if (character != nullptr) return mal_value_from_string(character);
    }
    return mal_value_from_string(
        mal_string_new_latin1_copy(&vm->heap, builder->units.latin1, builder->length));
}

MalValue mal_vm_string_from_code_point(MalVm *vm, u32 point) {
    MAL_PERF_COUNT(string_code_point_materializations);
    if (point <= UINT16_MAX)
        return mal_value_from_string(mal_intrinsic_code_unit(vm, (c16) point));
    c16 units[2];
    mal_utf16_emit_pair(point, units);
    return mal_value_from_string(mal_string_new_copy(&vm->heap, units, 2));
}

bool mal_local_string_builder_equals_string(
    const MalLocalStringBuilder *builder, MalString *string
) {
    for (u32 index = 0; index < builder->length; index++) {
        c16 unit = builder->wide ? builder->units.utf16[index] : builder->units.latin1[index];
        if (mal_string_code_unit_at(string, index) != unit) return false;
    }
    return true;
}

/**
 * Apart from the memo check in `mal_vm_string_to_array_index`, because the copy
 * buffer gives this frame a stack guard that a memoized rejection should not pay.
 */
static __attribute__((noinline)) bool mal_vm_string_parse_array_index(
    MalString *string, u32 *index_out
) {
    usize length = mal_string_length(string);
    if (length == 0 || length > 10) {
        string->array_index_impossible = true;
        return false;
    }

    MalStringSegment segment;
    c16 units[10];
    if (!mal_string_try_get_segment(string, 0, length, &segment)) {
        mal_string_copy_range_to(string, 0, length, units);
        segment = (MalStringSegment) {.latin1 = false, .length = length, .utf16_units = units};
    }
    u64 value = 0;
    for (usize i = 0; i < length; i++) {
        c16 unit = mal_string_segment_code_unit_at(&segment, i);
        if (unit < '0' || unit > '9' || (i == 0 && length > 1 && unit == '0')) {
            string->array_index_impossible = true;
            return false;
        }
        value = value * 10 + (u64) (unit - '0');
    }
    if (value >= UINT32_MAX) {
        string->array_index_impossible = true;
        return false;
    }
    *index_out = (u32) value;
    return true;
}

static inline bool mal_vm_string_to_array_index(MalString *string, u32 *index_out) {
    return !string->array_index_impossible && mal_vm_string_parse_array_index(string, index_out);
}

static i32 mal_vm_string_table_index(
    const MalString *string, const MalString *table, i32 count
) {
    if (count <= 0) return -1;
    uptr address = (uptr) string;
    uptr base = (uptr) table;
    if (address < base) return -1;
    usize offset = address - base;
    usize bytes = sizeof(MalString) * (usize) count;
    return offset < bytes && offset % sizeof(MalString) == 0
        ? (i32) (offset / sizeof(MalString))
        : -1;
}

/** Return this VM's canonical atom for a baked string constant, if applicable. */
static MalString *mal_vm_string_constant_atom(MalVm *vm, const MalString *string) {
    if (string->header.storage != MAL_HEAP_STORAGE_IMMORTAL) return nullptr;
    i32 index = mal_vm_string_table_index(
        string, vm->initial_string_constants,
        vm->initial_string_constant_count);
    if (index < 0) {
        i32 count = vm->runtime_image->string_constant_count;
        if (count > vm->string_primary_capacity) count = vm->string_primary_capacity;
        index = mal_vm_string_table_index(
            string, vm->runtime_image->string_constants, count);
    }
    if (index < 0) {
        i32 remaining = vm->runtime_image->string_constant_count - vm->string_primary_capacity;
        for (i32 page = 0; remaining > 0; page++, remaining -= MAL_CONSTANT_PAGE_SIZE) {
            i32 count = remaining < MAL_CONSTANT_PAGE_SIZE ? remaining : MAL_CONSTANT_PAGE_SIZE;
            i32 offset = mal_vm_string_table_index(string, vm->string_constant_pages.pages[page], count);
            if (offset >= 0) {
                index = vm->string_primary_capacity + page * MAL_CONSTANT_PAGE_SIZE + offset;
                break;
            }
        }
    }
    if (index < 0) return nullptr;
    MAL_PERF_COUNT(property_constant_atom_hits);
    return vm->string_constant_atoms[index];
}

bool mal_vm_string_is_canonical_numeric_index(MalVm *vm, MalString *string) {
    // CanonicalNumericIndexString (7.1.21): "-0" is canonical by fiat; otherwise
    // a string is canonical iff ToString(ToNumber(string)) reproduces it exactly.
    // That text starts with a digit, '-', "Infinity" or "NaN", so any other name,
    // such as `then` on a typed array, skips the round trip and its allocation.
    if (mal_string_length(string) == 0) return false;
    c16 first = mal_string_code_unit_at(string, 0);
    if ((first < '0' || first > '9') && first != '-' && first != 'I' && first != 'N') return false;
    if (mal_string_equals_ascii(string, "-0")) {
        return true;
    }
    f64 number = mal_ops_to_number(mal_value_from_string(string));
    // Canonicalize NaN before boxing: a raw NaN f64 aliases the NaN-boxed object
    // tag, so mal_value_from_f64(NaN) would produce a garbage value (stringifying to
    // "[object Object]") and wrongly reject "NaN" (a canonical numeric index string).
    MalString *round_trip = mal_ops_to_string(&vm->heap, mal_value_from_f64_convert_nan(number));
    return mal_string_equals(string, round_trip);
}

static __attribute__((noinline)) bool mal_vm_string_to_property_key_slow(
    MalVm *vm, MalValue value, MalKey *key_out, bool atomize
) {
    u32 index = 0;
    if (mal_vm_string_to_array_index(mal_value_to_string(value), &index)) {
        *key_out = mal_key_index(index);
        return true;
    }

    MalString *string = mal_value_to_string(value);
    // `counts[word] = (counts[word] ?? 0) + 1` converts one fresh string twice. An
    // address names the same immutable string until a sweep can reuse it.
    MalString *atom;
    if (vm->key_atom_cache.string == string && vm->key_atom_cache.heap_epoch == vm->heap.epoch) {
        atom = vm->key_atom_cache.atom;
    } else {
        atom = mal_vm_string_constant_atom(vm, string);
        if (atom == nullptr) {
            atom = atomize
                ? mal_property_atomize_string(vm, string)
                : mal_property_query_string(vm, string);
        }
        if (atom != string && atom->property_atom) {
            vm->key_atom_cache.string = string;
            vm->key_atom_cache.atom = atom;
            vm->key_atom_cache.heap_epoch = vm->heap.epoch;
        }
    }
    *key_out = (MalKey) {
        .kind = MAL_KEY_STRING,
        .value = mal_value_from_string(atom),
    };
    return true;
}

/**
 * Static keys, constants and repeated names arrive as atoms, and an atom whose
 * array-index parse already failed is its own string key. Both flags share one
 * header word, so this answers before the conversion's frame, its constant-table
 * search and the parse's stack guard. An index-like atom such as "0" keeps the
 * slow path, which yields an index key.
 */
static inline bool mal_vm_string_to_property_key_impl(
    MalVm *vm, MalValue value, MalKey *key_out, bool atomize
) {
    const MalString *string = mal_value_to_string(value);
    if (string->property_atom && string->array_index_impossible) {
        *key_out = (MalKey) {.kind = MAL_KEY_STRING, .value = value};
        return true;
    }
    return mal_vm_string_to_property_key_slow(vm, value, key_out, atomize);
}

static bool mal_vm_string_to_property_key(MalVm *vm, MalValue value, MalKey *key_out) {
    return mal_vm_string_to_property_key_impl(vm, value, key_out, true);
}

bool mal_vm_value_to_property_key(MalVm *vm, MalValue value, MalKey *key_out) {
    // Spec ToPropertyKey, running an object's @@toPrimitive / valueOf / toString.
    // Compound assignment and ++/-- hoist their conversion into one toPropertyKey
    // op, so the load and store that follow re-key its string, symbol or index
    // result here without running user code twice.
    return mal_vm_to_property_key(vm, value, key_out);
}

/** ToPropertyKey's ToPrimitive and ToString steps, for a key that is not yet a property key. */
static __attribute__((noinline)) bool mal_vm_to_property_key_coerce(
    MalVm *vm, MalValue value, MalKey *key_out, bool atomize
) {
    MalValue primitive;
    if (!mal_vm_to_primitive(vm, value, MAL_TO_PRIMITIVE_STRING, &primitive)) {
        return false;
    }
    if (mal_value_is_symbol(primitive)) {
        *key_out = (MalKey) {.kind = MAL_KEY_SYMBOL, .value = primitive};
        return true;
    }
    MalString *string;
    if (!mal_vm_to_string(vm, primitive, &string)) {
        return false;
    }
    return mal_vm_string_to_property_key_impl(
        vm, mal_value_from_string(string), key_out, atomize);
}

// Spec ToPropertyKey (7.1.19): key = ? ToPrimitive(value, string); if it is a
// Symbol return it, else return ? ToString(key). An object's @@toPrimitive,
// valueOf or toString runs exactly once, so callers that convert a key a single
// time (the reflective Object/Reflect builtins) observe correct coercion.
// Returns false on an abrupt completion. Keys that are already indices, symbols
// or atoms return before any frame; everything else converts out of line.
static inline bool mal_vm_to_property_key_impl(
    MalVm *vm, MalValue value, MalKey *key_out, bool atomize
) {
    if (mal_value_is_int32(value) && mal_value_to_i32(value) >= 0) {
        *key_out = mal_key_index(mal_value_to_i32(value));
        return true;
    }
    if (mal_value_is_string(value)) {
        return mal_vm_string_to_property_key_impl(vm, value, key_out, atomize);
    }
    if (mal_value_is_symbol(value)) {
        *key_out = (MalKey) {.kind = MAL_KEY_SYMBOL, .value = value};
        return true;
    }
    return mal_vm_to_property_key_coerce(vm, value, key_out, atomize);
}

// One copy each: link-time inlining would copy the fast checks into every caller
// for a few saved instructions, and the checks need no frame here.
__attribute__((noinline)) bool mal_vm_to_property_key(MalVm *vm, MalValue value, MalKey *key_out) {
    return mal_vm_to_property_key_impl(vm, value, key_out, true);
}

__attribute__((noinline)) bool mal_vm_to_property_query(
    MalVm *vm, MalValue value, MalKey *key_out
) {
    return mal_vm_to_property_key_impl(vm, value, key_out, false);
}

bool mal_vm_desc_read(MalVm *vm, MalPropertyDesc desc, MalValue receiver, MalValue *out) {
    if (!(desc.flags & MAL_PROPERTY_ACCESSOR)) {
        *out = desc.value;
        return true;
    }

    if (!mal_value_is_callable(desc.getter)) {
        // Set-only accessors read as undefined.
        *out = mal_value_new_undefined();
        return true;
    }

    MalCompletion completion = mal_vm_call_value(vm, desc.getter, receiver, nullptr, 0);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        vm->completion = completion;
        return false;
    }

    *out = completion.value;
    return true;
}

bool mal_vm_create_list_from_array_like(
    MalVm *vm, MalValue list, MalValue *inline_items, i32 inline_capacity,
    MalValue **items_out, i32 *count_out
) {
    *items_out = inline_items;
    *count_out = 0;
    if (!mal_value_is_object(list)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Arguments list must be an object");
        return false;
    }

    i32 count;
    const MalArrayObject *dense_array = nullptr;
    bool packed = false;
    if (mal_value_is_array_object(list)) {
        const MalArrayObject *array = mal_value_to_array_object(list);
        if (array->length > (u32) INT32_MAX) {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "Arguments list exceeds the maximum call size");
            return false;
        }
        count = (i32) array->length;
        packed = array->elements != nullptr &&
            array->dense_count >= array->length &&
            !array->dense_maybe_holey;
        MalValue absent;
        if (packed || mal_vm_array_try_get_absent_index(array, &absent)) {
            dense_array = array;
        }
    } else {
        MalValue length_value;
        if (!mal_vm_get_property(
                vm, list, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH),
                &length_value)) {
            return false;
        }
        f64 length_number;
        if (!mal_vm_to_number(vm, length_value, &length_number)) {
            return false;
        }

        f64 safe_length = mal_ops_number_to_length(length_number);
        if (safe_length > (f64) INT32_MAX) {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "Arguments list exceeds the maximum call size");
            return false;
        }
        count = (i32) safe_length;
    }
    if (count == 0) {
        return true;
    }

    MalValue *items = count <= inline_capacity
        ? inline_items
        : malloc(sizeof(MalValue) * (usize) count);
    if (items == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }

    // Array length is a non-overridable own data property and present dense
    // elements are own data properties. A hole reads undefined only while the
    // indexed-prototype protector proves the intrinsic Array prototype chain holds
    // no index property, so this snapshot cannot skip a user-code checkpoint. Any
    // other hole keeps the indexed Get loop below.
    if (dense_array != nullptr) {
        if (packed) {
            memcpy(items, dense_array->elements, sizeof(MalValue) * (usize) count);
        } else {
            for (i32 index = 0; index < count; index++) {
                if (!mal_array_object_dense_get(dense_array, (u32) index, &items[index])) {
                    items[index] = MAL_VALUE_UNDEFINED;
                }
            }
        }
        *items_out = items;
        *count_out = count;
        return true;
    }

    MalRootSpan items_span;
    mal_gc_root(&items_span, items, 0);
    mal_gc_native_rooted_begin(vm);
    bool ok = true;
    for (i32 index = 0; index < count; index++) {
        items_span.count = index;
        if (!mal_vm_get_property(vm, list, mal_key_index((u32) index), &items[index])) {
            ok = false;
            break;
        }
    }
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&items_span);
    if (!ok) {
        if (items != inline_items) free(items);
        return false;
    }

    *items_out = items;
    *count_out = count;
    return true;
}

static MalValue mal_vm_own_key_value(MalVm *vm, MalKey key) {
    return key.kind == MAL_KEY_INDEX
        ? mal_value_from_string(mal_ops_to_string(&vm->heap, key.value))
        : key.value;
}

static void mal_vm_own_keys_append(MalArrayObject *keys, MalValue value) {
    u32 index = mal_array_object_length(keys);
    if (!mal_array_object_fresh_dense_append(keys, value)) {
        mal_array_object_store(keys, mal_key_index(index), value);
    }
}

static void mal_vm_own_keys_reserve(
    MalArrayObject *keys, const MalObject *object, usize exotic_count
) {
    usize count = exotic_count + object->shape->inline_count;
    if (mal_object_overflow(object) != nullptr) {
        count += mal_table_size(mal_object_overflow(object));
    }
    if (object->header.type == MAL_HEAP_ARRAY_OBJECT) {
        count += ((const MalArrayObject *) object)->dense_count;
    }
    if (count <= UINT32_MAX) {
        mal_array_object_fresh_dense_reserve_exact(keys, (u32) count);
    }
}

static bool mal_vm_script_function_has_prototype(MalVm *vm, MalValue value) {
    if (!mal_value_is_function_object(value)) {
        return false;
    }
    i32 index = mal_function_object_function_index(mal_value_to_function_object(value));
    const MalFunction *function = mal_vm_function(vm, index);
    return function->has_prototype && function->kind != MAL_FUNCTION_KIND_ASYNC;
}

void mal_vm_prepare_script_function_own_keys(MalVm *vm, MalValue object_value) {
    // A constructor's prototype and legacy properties share the lazy setup.
    if (mal_vm_script_function_has_prototype(vm, object_value) &&
        !mal_object_get_own(mal_value_to_object(object_value),
            mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_PROTOTYPE)).present) {
        mal_vm_function_prototype(vm, object_value);
    }
}

bool mal_vm_own_property_keys(MalVm *vm, MalValue object_value, MalValue *keys_out) {
    if (!mal_value_is_object(object_value)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Own property keys require an object");
        return false;
    }
    if (mal_value_is_proxy_object(object_value)) {
        return mal_proxy_traps.own_property_keys(
            vm, mal_value_to_proxy_object(object_value), keys_out);
    }


    if (mal_value_is_function_object(object_value)) {
        MalObject *function = mal_value_to_object(object_value);
        if (mal_object_storage_is_borrowed(function)) mal_object_materialize_borrowed_storage(function);
    }
    mal_vm_prepare_script_function_own_keys(vm, object_value);

    MalArrayObject *keys = mal_intrinsic_new_array(vm, 0);
    *keys_out = mal_value_from_array_object(keys);

    if (mal_value_is_module_namespace_object(object_value)) {
        MalModuleNamespaceObject *ns = mal_value_to_module_namespace_object(object_value);
        if (!mal_module_namespace_ensure_evaluated(vm, ns)) return false;
        mal_array_object_fresh_dense_reserve_exact(
            keys, (u32) ns->export_count + 1);
        for (i32 i = 0; i < ns->export_count; i++) {
            mal_vm_own_keys_append(
                keys, mal_value_from_string(ns->exports[i].name));
        }
        mal_vm_own_keys_append(
            keys,
            mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG).value);
        return true;
    }

    MalValue lazy_function_keys[3];
    u32 lazy_function_key_count = 0;
    u32 initial_function_metadata = 0;
    if (mal_value_is_function_object(object_value)) {
        u8 initial = mal_value_to_function_object(object_value)->initial_own_keys;
        if (initial & MAL_FUNCTION_OWN_PROTOTYPE) {
            initial_function_metadata = (u32) ((initial & MAL_FUNCTION_OWN_LENGTH) != 0) +
                (u32) ((initial & MAL_FUNCTION_OWN_NAME) != 0);
            if (initial & MAL_FUNCTION_OWN_ARGUMENTS) {
                lazy_function_keys[lazy_function_key_count++] =
                    mal_intrinsic_string_key(vm, (const byte *) "arguments").value;
            }
            if (initial & MAL_FUNCTION_OWN_CALLER) {
                lazy_function_keys[lazy_function_key_count++] =
                    mal_intrinsic_string_key(vm, (const byte *) "caller").value;
            }
            lazy_function_keys[lazy_function_key_count++] =
                mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_PROTOTYPE).value;
        }
    }

    MalObject *object = mal_value_to_object(object_value);
    bool typed_array = mal_value_is_typed_array_object(object_value);
    u32 typed_array_length = typed_array
        ? mal_typed_array_object_length(
            mal_value_to_typed_array_object(object_value))
        : 0;
    MalPropertyDesc string_exotic;
    bool string_wrapper = mal_primitive_wrapper_string_exotic_own(
        &vm->heap, object, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH),
        &string_exotic);
    u32 string_length = string_wrapper
        ? (u32) mal_value_to_i32(string_exotic.value)
        : 0;
    usize exotic_count = (usize) typed_array_length + string_length;
    if (string_wrapper || mal_value_is_array_object(object_value)) {
        exotic_count++;
    }
    mal_vm_own_keys_reserve(keys, object, exotic_count);

    if (typed_array) {
        for (u32 index = 0; index < typed_array_length; index++) {
            mal_vm_own_keys_append(
                keys,
                mal_value_from_string(mal_ops_to_string(
                    &vm->heap, mal_value_from_i32((i32) index))));
        }
    }

    if (string_wrapper) {
        for (u32 index = 0; index < string_length; index++) {
            mal_vm_own_keys_append(
                keys,
                mal_value_from_string(mal_ops_to_string(
                    &vm->heap, mal_value_from_i32((i32) index))));
        }
    }

    bool length_pending = mal_value_is_array_object(object_value);
    bool string_length_pending = string_wrapper;
    bool lazy_function_keys_pending = lazy_function_key_count != 0;
    MalPropertyIter iter;
    mal_property_iter_init(&iter, object, MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
    MalKey key;
    MalPropertyDesc desc;
    while (mal_property_iter_next(&iter, &key, &desc)) {
        if (key.kind == MAL_KEY_SYMBOL && mal_symbol_is_private(mal_value_to_symbol(key.value))) {
            continue;
        }
        if (typed_array && key.kind == MAL_KEY_INDEX) {
            continue;
        }
        if (string_wrapper && key.kind == MAL_KEY_INDEX) {
            u32 index = mal_key_index_value(key);
            if (index < string_length) {
                continue;
            }
        }
        if (string_length_pending && key.kind != MAL_KEY_INDEX) {
            mal_vm_own_keys_append(
                keys,
                mal_value_from_string(mal_intrinsic_ascii(vm, "length")));
            string_length_pending = false;
        }
        if (length_pending && key.kind != MAL_KEY_INDEX) {
            mal_vm_own_keys_append(
                keys,
                mal_value_from_string(mal_intrinsic_ascii(vm, "length")));
            length_pending = false;
        }
        if (lazy_function_key_count != 0 && key.kind == MAL_KEY_STRING) {
            if (initial_function_metadata != 0) {
                initial_function_metadata--;
            } else {
                // Storage order puts the lazy keys at the time of the first access.
                // Only surviving creation-time metadata precedes them in string-key order.
                bool lazy_key = false;
                for (u32 i = 0; i < lazy_function_key_count; i++) {
                    if (lazy_function_keys_pending) mal_vm_own_keys_append(keys, lazy_function_keys[i]);
                    lazy_key |= mal_key_value_equals(key.value, lazy_function_keys[i]);
                }
                lazy_function_keys_pending = false;
                if (lazy_key) continue;
            }
        }
        mal_vm_own_keys_append(keys, mal_vm_own_key_value(vm, key));
    }
    if (length_pending) {
        mal_vm_own_keys_append(
            keys,
            mal_value_from_string(mal_intrinsic_ascii(vm, "length")));
    }
    if (string_length_pending) {
        mal_vm_own_keys_append(
            keys,
            mal_value_from_string(mal_intrinsic_ascii(vm, "length")));
    }
    return true;
}
static i32 mal_module_namespace_compare_key(
    MalString *name, MalString *string, const char *digits, usize digit_count
) {
    if (string != nullptr && name->storage != MAL_STRING_STORAGE_CONS &&
            string->storage != MAL_STRING_STORAGE_CONS) {
        return mal_string_compare(name, string);
    }

    // Deep ropes can grow a string iterator's stack. Read their units directly
    // so lookup needs no scratch allocation, including for decimal index keys.
    usize key_length = string != nullptr ? mal_string_length(string) : digit_count;
    usize name_length = mal_string_length(name);
    usize common = name_length < key_length ? name_length : key_length;
    for (usize i = 0; i < common; i++) {
        c16 key_unit = string != nullptr ? mal_string_code_unit_at(string, i) : (u8) digits[i];
        i32 difference = (i32) mal_string_code_unit_at(name, i) - key_unit;
        if (difference != 0) return difference;
    }
    return (name_length > key_length) - (name_length < key_length);
}

/* An integer-index key names the export spelled as that integer,
 * such as `export { x as "0" }`. */
static i32 mal_module_namespace_export_for_key(const MalModuleNamespaceObject *ns, MalKey key) {
    MalString *string = nullptr;
    char digits[10];
    usize digit_count = 0;
    if (key.kind == MAL_KEY_INDEX) {
        u32 index = mal_key_index_value(key);
        for (u32 rest = index; digit_count == 0 || rest != 0; rest /= 10) digit_count++;
        for (usize at = digit_count; at-- > 0; index /= 10) digits[at] = (char) ('0' + index % 10);
    } else if (key.kind == MAL_KEY_STRING) {
        string = mal_value_to_string(key.value);
    } else {
        return -1;
    }

    // Namespace producers deduplicate and sort the names by UTF-16 code unit.
    i32 first = 0;
    i32 end = ns->export_count;
    while (first < end) {
        i32 middle = first + (end - first) / 2;
        i32 order = mal_module_namespace_compare_key(ns->exports[middle].name, string, digits, digit_count);
        if (order < 0) {
            first = middle + 1;
        } else if (order > 0) {
            end = middle;
        } else {
            return middle;
        }
    }
    return -1;
}


bool mal_vm_get_own_property(
    MalVm *vm, MalValue object_value, MalKey key, bool *present_out,
    MalPropertyDesc *desc_out) {
    *present_out = false;
    if (!mal_value_is_object(object_value)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Own property lookup requires an object");
        return false;
    }
    if (mal_value_is_proxy_object(object_value)) {
        return mal_proxy_traps.get_own_property_descriptor(
            vm, mal_value_to_proxy_object(object_value), key, present_out, desc_out);
    }

    if (mal_value_heap_type(object_value) == MAL_HEAP_ARGUMENTS_OBJECT) {
        MalArgumentsObject *arguments = (MalArgumentsObject *) mal_value_to_object(object_value);
        MalPropertyLookup own = mal_object_get_own(&arguments->object, key);
        if (own.present) {
            *present_out = true;
            *desc_out = own.desc;
        }
        return true;
    }

    if (mal_vm_script_function_has_prototype(vm, object_value) &&
        (mal_vm_key_is_prototype(key) || mal_vm_key_is_legacy_function_property(key)) &&
        !mal_object_get_own(mal_value_to_object(object_value), key).present) {
        mal_vm_function_prototype(vm, object_value);
        MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(object_value), key);
        if (lookup.present) {
            *desc_out = lookup.desc;
            *present_out = true;
            return true;
        }
    }

    if (mal_value_is_module_namespace_object(object_value)) {
        MalModuleNamespaceObject *ns = mal_value_to_module_namespace_object(object_value);
        if (!mal_module_namespace_ensure_for_key(vm, ns, key)) return false;
        MalKey tag = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG);
        if (key.kind == MAL_KEY_SYMBOL && key.value == tag.value) {
            *desc_out = (MalPropertyDesc) {
                .flags = MAL_PROPERTY_NONE,
                .value = mal_value_from_string(
                    mal_intrinsic_ascii(vm, ns->deferred ? "Deferred Module" : "Module")),
                .getter = mal_value_new_undefined(),
                .setter = mal_value_new_undefined(),
            };
            *present_out = true;
            return true;
        }
        i32 export_index = mal_module_namespace_export_for_key(ns, key);
        if (export_index >= 0) {
            MalValue value = mal_module_namespace_read(vm, &ns->exports[export_index]);
            if (mal_value_is_empty(value)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE,
                    "Cannot access module export before initialization");
                return false;
            }
            *desc_out = (MalPropertyDesc) {
                .flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE,
                .value = value,
                .getter = mal_value_new_undefined(),
                .setter = mal_value_new_undefined(),
            };
            *present_out = true;
        }
        return true;
    }

    if (mal_value_is_typed_array_object(object_value) && key.kind == MAL_KEY_INDEX) {
        MalTypedArrayObject *array = mal_value_to_typed_array_object(object_value);
        u32 index = mal_key_index_value(key);
        if (index < mal_typed_array_object_length(array)) {
            MalPropertyFlags flags = MAL_PROPERTY_ENUMERABLE;
            if (!array->buffer->immutable) {
                flags |= MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE;
            }
            *desc_out = (MalPropertyDesc) {
                .flags = flags,
                .value = mal_typed_array_object_get(vm, array, index),
                .getter = mal_value_new_undefined(),
                .setter = mal_value_new_undefined(),
            };
            if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
            *present_out = true;
        }
        return true;
    }
    if (mal_value_is_typed_array_object(object_value) && key.kind == MAL_KEY_STRING &&
        mal_vm_string_is_canonical_numeric_index(vm, mal_value_to_string(key.value))) {
        return true;
    }

    if (mal_value_is_array_object(object_value) && mal_array_key_is_length(key)) {
        MalArrayObject *array = mal_value_to_array_object(object_value);
        *desc_out = (MalPropertyDesc) {
            .flags = array->length_writable ? MAL_PROPERTY_WRITABLE
                : array->length_shadow_writable ? MAL_PROPERTY_SHADOW_WRITABLE
                : MAL_PROPERTY_NONE,
            .value = mal_value_from_u32(mal_array_object_length(array)),
            .getter = mal_value_new_undefined(),
            .setter = mal_value_new_undefined(),
        };
        *present_out = true;
        return true;
    }

    MalPropertyDesc string_exotic;
    if (mal_primitive_wrapper_string_exotic_own(
            &vm->heap, mal_value_to_object(object_value), key, &string_exotic)) {
        *desc_out = string_exotic;
        *present_out = true;
        return true;
    }

    MalObject *object = mal_value_to_object(object_value);
    MalPropertyLookup lookup = mal_object_get_own(object, key);
    if (lookup.present) {
        if (mal_object_storage_is_borrowed(object)) mal_object_materialize_borrowed_storage(object);
        *desc_out = mal_native_function_lazy_prototype(object, lookup.desc)
            ? mal_intrinsic_data_desc(mal_vm_function_prototype(vm, object_value), MAL_PROPERTY_WRITABLE)
            : lookup.desc;
        *present_out = true;
    }
    return true;
}

bool mal_vm_is_extensible_object(
    MalVm *vm, MalValue object_value, bool *extensible_out) {
    if (!mal_value_is_object(object_value)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "IsExtensible requires an object");
        return false;
    }
    if (mal_value_is_proxy_object(object_value)) {
        return mal_proxy_traps.is_extensible(
            vm, mal_value_to_proxy_object(object_value), extensible_out);
    }
    *extensible_out = mal_object_is_extensible(mal_value_to_object(object_value));
    return true;
}

/** IsTypedArrayFixedLength: a growable shared buffer only ever adds bytes. */
static bool mal_vm_typed_array_is_fixed_length(const MalTypedArrayObject *array) {
    if (array->length_tracking) {
        return false;
    }
    const MalArrayBufferObject *buffer = array->buffer;
    return buffer == nullptr || !buffer->resizable || buffer->shared;
}

bool mal_vm_prevent_extensions(MalVm *vm, MalValue object_value, bool *prevented_out) {
    if (!mal_value_is_object(object_value)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "PreventExtensions requires an object");
        return false;
    }
    MalRootSpan root;
    mal_gc_root(&root, &object_value, 1);
    bool ok;
    if (mal_value_is_proxy_object(object_value)) {
        ok = mal_proxy_traps.prevent_extensions(
            vm, mal_value_to_proxy_object(object_value), prevented_out);
    } else if (mal_value_heap_type(object_value) == MAL_HEAP_TYPED_ARRAY_OBJECT &&
               !mal_vm_typed_array_is_fixed_length(
                   (MalTypedArrayObject *) mal_value_to_object(object_value))) {
        // A view whose integer-indexed properties can appear when its buffer
        // resizes cannot promise a fixed key set, so it refuses to close.
        ok = true;
        *prevented_out = false;
    } else {
        // Lazy own properties must exist before the ordinary extensibility gate closes.
        if (mal_vm_script_function_has_prototype(vm, object_value)) {
            mal_vm_function_prototype(vm, object_value);
        } else if (mal_value_is_native_function_object(object_value)) {
            MalObject *function = mal_value_to_object(object_value);
            MalPropertyLookup prototype = mal_object_get_own(function,
                mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_PROTOTYPE));
            if (prototype.present && mal_native_function_lazy_prototype(function, prototype.desc)) {
                mal_vm_function_prototype(vm, object_value);
            }
        }
        ok = vm->completion.kind != MAL_COMPLETION_THROW;
        if (ok) {
            mal_object_set_extensible(mal_value_to_object(object_value), false);
            *prevented_out = true;
        }
    }
    mal_gc_unroot(&root);
    return ok;
}

void mal_op_move(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.move.dst] = callable->registers[instruction->as.move.src];
}

void mal_op_base_construct_result(
    MalCallable *callable, const MalInstruction *instruction) {
    MalValue value = callable->registers[instruction->as.base_construct_result.value];
    callable->registers[instruction->as.base_construct_result.dst] =
        mal_value_is_object(value)
        ? value
        : callable->registers[instruction->as.base_construct_result.receiver];
}

void mal_op_create_number(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.create_number.dst] = mal_value_from_i32(instruction->as.create_number.value);
}

void mal_op_create_f64(MalCallable *callable, const MalInstruction *instruction) {
    u64 bits = (u64) instruction->as.create_f64.bits_low |
        ((u64) instruction->as.create_f64.bits_high << 32);
    f64 value;
    memcpy(&value, &bits, sizeof(value));
    callable->registers[instruction->as.create_f64.dst] = mal_value_from_f64_convert_nan(value);
}

void mal_op_create_boolean(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.create_boolean.dst] = mal_value_new_boolean(instruction->as.create_boolean.value != 0);
}

void mal_op_create_string(MalCallable *callable, const MalInstruction *instruction) {
    // The string constant is an immortal, pre-hashed static; hand back a
    // pointer instead of allocating a fresh MalString per execution.
    MalString *string = mal_vm_string_constant(callable->vm, instruction->as.create_string.string_index);
    callable->registers[instruction->as.create_string.dst] = mal_value_from_string(string);
}

void mal_op_create_bigint(MalCallable *callable, const MalInstruction *instruction) {
    // The bigint constant is an immortal static with its value baked at compile
    // time; hand back a pointer instead of parsing and allocating per execution.
    MalBigInt *bigint = mal_vm_bigint_constant(callable->vm, instruction->as.create_bigint.bigint_index);
    callable->registers[instruction->as.create_bigint.dst] = mal_value_from_bigint(bigint);
}

MalValue mal_vm_op_create_object(MalVm *vm) {
    MalObject *object = mal_object_try_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])
    );
    if (object == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MAL_PERF_COUNT(object_empty_creations);
    return mal_value_from_ordinary_object(object);
}

MalValue mal_vm_op_create_object_for_spread(MalVm *vm, MalValue source, u8 trailing_capacity) {
    u32 capacity = trailing_capacity;
    if (mal_value_is_heap_type(source, MAL_HEAP_OBJECT)) {
        const MalObject *object = mal_value_to_object(source);
        if (!mal_object_has_public_overflow(object)) capacity += object->shape->inline_count;
    }
    if (capacity > MAL_SHAPE_MAX_INLINE_SLOTS) capacity = MAL_SHAPE_MAX_INLINE_SLOTS;
    MalObject *object = mal_object_try_new_reserved(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
        (u8) capacity);
    if (object == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MAL_PERF_COUNT(object_empty_creations);
    return mal_value_from_ordinary_object(object);
}

MalConstructSlack mal_construct_slack_settled;

// An object a derived constructor returns in place of its instance only widens the
// bounded reservation.
void mal_vm_construct_learn_receiver_slow(
    MalConstructSlack *slack, MalValue receiver, MalValue result
) {
    if ((!mal_value_is_empty(receiver) && result != receiver) ||
        !mal_value_is_heap_type(result, MAL_HEAP_OBJECT)) {
        return;
    }
    slack->window--;
    u32 count = mal_value_to_object(result)->shape->inline_count;
    if (count > MAL_CONSTRUCT_SLACK_MAX_SLOTS) count = MAL_CONSTRUCT_SLACK_MAX_SLOTS;
    if (count > slack->slots) slack->slots = (u8) count;
}

MalValue mal_vm_create_base_construct_receiver_slow(
    MalVm *vm, MalValue new_target, u8 capacity
) {
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
        return MAL_VALUE_UNDEFINED;
    }
    return mal_value_from_ordinary_object(mal_object_new_reserved(
        &vm->heap, prototype,
        mal_vm_construct_receiver_reserve(mal_vm_construct_slack(new_target), capacity)));
}

MalValue mal_vm_materialize_stack_object(MalVm *vm, const MalObject *source) {
    assert((source->shape->inline_count == 0) == (mal_object_fields(source) == nullptr));
    MalValue values[MAL_SHAPE_MAX_INLINE_SLOTS];
    u32 count = source->shape->inline_count;
    assert(count <= MAL_SHAPE_MAX_INLINE_SLOTS);
    for (u32 i = 0; i < count; i++) {
        values[i] = mal_object_field_load(source, i);
    }
    return mal_vm_materialize_stack_object_fields(vm, source, values, count);
}

MalValue mal_vm_materialize_stack_object_fields(
    MalVm *vm, const MalObject *source, MalValue *values, u32 count) {
    assert(source->header.type == MAL_HEAP_OBJECT);
    assert(source->header.storage == MAL_HEAP_STORAGE_IMMORTAL);
    assert(mal_object_overflow(source) == nullptr);
    assert(count == source->shape->inline_count);
    assert(count <= MAL_SHAPE_MAX_INLINE_SLOTS);
    assert(count == 0 || values != nullptr);
    MalRootSpan roots;
    if (count > 0) mal_gc_root(&roots, values, (i32) count);
    MalObject *object = count == 0
        ? mal_object_try_new(&vm->heap, mal_object_prototype(source))
        : mal_object_try_new_shaped(
            &vm->heap, mal_object_prototype(source),
            source->shape, values, count);
    if (count > 0) mal_gc_unroot(&roots);
    if (object == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MalShape *shape = object->shape;
    u8 slot_capacity = object->slot_capacity;
    u8 inline_payload_eights = object->inline_payload_eights;
    u8 storage_kind = object->storage_kind;
    mal_heap_copy_payload(object, source, sizeof(*object));
    object->shape = shape;
    object->slots_owned = false;
    object->storage_kind = storage_kind;
    object->slot_capacity = slot_capacity;
    object->inline_payload_eights = inline_payload_eights;
    // The stack object may already be a prototype or carry a captured stack.
    if (mal_object_finalizes(object)) mal_heap_cell_needs_finalizer(&object->header);
    g_stack_object_materializations++;
    MAL_PERF_COUNT(stack_object_materializations);
    return mal_value_from_ordinary_object(object);
}

MalValue mal_vm_create_object_shaped_slow(
    MalVm *vm, MalShape *shape, const MalValue *values, u32 count
) {
    MAL_PERF_COUNT(object_shaped_creations);
    MalObject *prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalObject *object = mal_object_try_new_shaped(
        &vm->heap, prototype, shape, values, count);
    if (object == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    return mal_value_from_ordinary_object(object);
}

MalValue mal_vm_materialize_record(
    MalVm *vm, MalValue producer, MalString **keys, MalValue *values, u32 count) {
    assert(count >= 1 && count <= MAL_SHAPE_MAX_INLINE_SLOTS);
#if MAL_REALMS
    // A callee's literal would have taken its prototype from the callee's realm.
    MalValue prototype =
        mal_value_is_function_object(producer) || mal_value_is_native_function_object(producer) ||
                mal_value_is_empty(producer)
            ? mal_vm_callee_realm(vm, producer)->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]
            : producer;
#else
    (void) producer;
    MalValue prototype = vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE];
#endif
    // A union record's values arrive in a temporary array that only this span roots.
    MalRootSpan roots;
    mal_gc_root(&roots, values, (i32) count);
    MalShape *shape = mal_shape_from_string_keys(&vm->heap, keys, count);
    MalObject *object = mal_object_try_new_shaped(
        &vm->heap, mal_value_to_object(prototype), shape, values, count);
    mal_gc_unroot(&roots);
    if (object == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MAL_PERF_COUNT(record_materializations);
    return mal_value_from_ordinary_object(object);
}

void mal_op_create_object(MalCallable *callable, const MalInstruction *instruction) {
    i32 source = instruction->as.create_object.reserve_source;
    callable->registers[instruction->as.create_object.dst] = source < 0
        ? mal_vm_op_create_object(callable->vm)
        : mal_vm_op_create_object_for_spread(callable->vm, callable->registers[source],
            (u8) instruction->as.create_object.slot_reserve);
}

void mal_op_create_base_construct_receiver(
    MalCallable *callable, const MalInstruction *instruction
) {
    callable->registers[instruction->as.create_base_construct_receiver.dst] =
        mal_vm_op_create_base_construct_receiver(
            callable->vm,
            callable->registers[instruction->as.create_base_construct_receiver.new_target],
            (u8) instruction->as.create_base_construct_receiver.constructor_slot_reserve);
}

MalShape *mal_vm_mixed_literal_shape(MalVm *vm, const i32 *key_indices, u32 count) {
    MalShape *shape = mal_shape_root(&vm->heap);
    for (u32 i = 0; i < count; ++i) {
        i32 index = key_indices[i];
        MalKey key;
        if (index >= 0) {
            key = (MalKey) {
                .kind = MAL_KEY_STRING, .value = mal_value_from_string(vm->string_constant_atoms[index])
            };
        } else {
            MalValue value = mal_vm_load_primordial(vm, ~index);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return nullptr;
            if (!mal_value_is_symbol(value) || !mal_value_to_symbol(value)->well_known) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid literal symbol key");
                return nullptr;
            }
            mal_shape_admit_symbol(&vm->heap, mal_value_to_symbol(value));
            key = (MalKey) {.kind = MAL_KEY_SYMBOL, .value = value};
        }
        shape = mal_shape_add_property(
            shape, key, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    return shape;
}

static inline MalShape *mal_vm_literal_shape_from_indices(
    MalVm *vm, MalShape **cache, const i32 *key_indices, u32 count
) {
    MalShape *shape = *cache;
    if (shape == nullptr) {
        MalString *keys[MAL_SHAPE_MAX_INLINE_SLOTS];
        for (u32 i = 0; i < count; ++i) {
            keys[i] = vm->string_constant_atoms[key_indices[i]];
        }
        shape = mal_shape_from_string_keys(&vm->heap, keys, count);
        *cache = shape;
    }
    return shape;
}

__attribute__((minsize, noinline)) MalValue mal_vm_create_object_shaped_compact(
    MalVm *vm, MalShape **cache, const i32 *key_indices, const MalValue *values, u32 count
) {
    MalShape *shape = mal_vm_literal_shape_from_indices(vm, cache, key_indices, count);
    return mal_vm_create_object_shaped(vm, shape, values, count);
}

void mal_op_create_object_shaped(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_ensure_function_caches(
        callable->vm, callable->function_index);
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.create_object_shaped.data_offset);
    u32 count = (u32) data[0];
    const i32 *key_indices = &data[1];
    const i32 *value_registers = &data[1 + count];
    MalValue values[MAL_SHAPE_MAX_INLINE_SLOTS];
    MalShape **cache = &callable->vm->literal_shape_cache[callable->function_index][
        instruction->as.create_object_shaped.shape_cache_index];
    for (u32 i = 0; i < count; ++i) {
        values[i] = callable->registers[value_registers[i]];
    }
    MalShape *shape = *cache;
    if (shape == nullptr) {
        bool mixed = false;
        for (u32 i = 0; i < count; ++i) mixed |= key_indices[i] < 0;
        shape = mixed ? mal_vm_mixed_literal_shape(callable->vm, key_indices, count)
            : mal_vm_literal_shape_from_indices(callable->vm, cache, key_indices, count);
        if (shape == nullptr) return;
        *cache = shape;
    }
    callable->registers[instruction->as.create_object_shaped.dst] =
        mal_vm_create_object_shaped(callable->vm, shape, values, count);
}

MalValue mal_vm_op_create_array_sparse(MalVm *vm, i32 length) {
    MalArrayObject *array = mal_array_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE])
    );
    mal_array_object_set_length(array, (u32) length);
    return mal_value_from_array_object(array);
}

void mal_op_create_array(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.create_array.dst] =
        mal_vm_op_create_array(callable->vm, instruction->as.create_array.length);
}

typedef struct MalLiteralBuildFrame {
    MalValue container;
    u32 remaining;
    u32 next_index;
    bool is_object;
} MalLiteralBuildFrame;

typedef struct MalLiteralCursor {
    const u32 *data;
    u32 count;
    u32 pos;
} MalLiteralCursor;

static bool mal_literal_read(MalLiteralCursor *cursor, u32 *out) {
    if (cursor->pos >= cursor->count) {
        return false;
    }
    *out = cursor->data[cursor->pos++];
    return true;
}

static bool mal_literal_decode_value(
    MalVm *vm, MalLiteralCursor *cursor, MalValue *out, bool *is_container,
    bool *is_object, u32 *child_count
) {
    u32 tag;
    if (!mal_literal_read(cursor, &tag)) {
        return false;
    }
    *is_container = false;
    *is_object = false;
    *child_count = 0;
    switch ((MalLiteralTemplateTag) tag) {
        case MAL_LITERAL_UNDEFINED:
            *out = MAL_VALUE_UNDEFINED;
            return true;
        case MAL_LITERAL_NULL:
            *out = mal_value_new_null();
            return true;
        case MAL_LITERAL_FALSE:
            *out = mal_value_new_boolean(false);
            return true;
        case MAL_LITERAL_TRUE:
            *out = mal_value_new_boolean(true);
            return true;
        case MAL_LITERAL_I32: {
            u32 bits;
            if (!mal_literal_read(cursor, &bits)) return false;
            *out = mal_value_from_i32((i32) bits);
            return true;
        }
        case MAL_LITERAL_F64: {
            u32 lo, hi;
            if (!mal_literal_read(cursor, &lo) || !mal_literal_read(cursor, &hi)) return false;
            u64 bits = (u64) lo | ((u64) hi << 32);
            f64 value;
            memcpy(&value, &bits, sizeof(value));
            *out = mal_value_from_f64_convert_nan(value);
            return true;
        }
        case MAL_LITERAL_STRING: {
            u32 index;
            if (!mal_literal_read(cursor, &index) || index >= (u32) vm->runtime_image->string_constant_count) {
                return false;
            }
            *out = mal_value_from_string(mal_vm_string_constant(vm, index));
            return true;
        }
        case MAL_LITERAL_BIGINT: {
            u32 index;
            if (!mal_literal_read(cursor, &index) || index >= (u32) vm->runtime_image->bigint_constant_count) {
                return false;
            }
            *out = mal_value_from_bigint(mal_vm_bigint_constant(vm, index));
            return true;
        }
        case MAL_LITERAL_HOLE:
            *out = mal_value_new_array_hole();
            return true;
        case MAL_LITERAL_ARRAY: {
            u32 count;
            if (!mal_literal_read(cursor, &count)) return false;
            MalArrayObject *array = mal_array_object_try_new(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]));
            if (array == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return false;
            }
            mal_array_object_set_length(array, count);
            *out = mal_value_from_array_object(array);
            *is_container = true;
            *child_count = count;
            return true;
        }
        case MAL_LITERAL_OBJECT: {
            u32 count;
            if (!mal_literal_read(cursor, &count)) return false;
            *out = mal_vm_op_create_object(vm);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
            *is_container = true;
            *is_object = true;
            *child_count = count;
            return true;
        }
        case MAL_LITERAL_KEY:
        case MAL_LITERAL_INDEX_KEY:
            return false;
    }
    return false;
}

MalValue mal_vm_query_static_data(MalVm *vm, i32 template_offset, i32 query_kind, MalValue needle, MalValue from_index) {
    const MalRuntimeImage *image = vm->runtime_image;
    if (template_offset < 0 || template_offset >= image->literal_template_data_count - 1 ||
        image->literal_template_data[template_offset] != MAL_LITERAL_ARRAY ||
        query_kind < 0 || query_kind > 3) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid static data query");
        return MAL_VALUE_UNDEFINED;
    }
    u32 length = image->literal_template_data[template_offset + 1];
    bool returns_index = query_kind >= 2;
    MalValue absent = returns_index ? mal_value_from_i32(-1) : MAL_VALUE_FALSE;
    if (query_kind != 1 && length == 0) return absent;
    MalValue roots[2] = { needle, from_index };
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    u32 start = 0, end = length;
    if (query_kind == 1) {
        MalKey key;
        if (!mal_vm_to_property_query(vm, needle, &key)) {
            mal_gc_unroot(&span);
            return MAL_VALUE_UNDEFINED;
        }
        roots[0] = key.value;
    } else {
        f64 number;
        if (!mal_vm_to_number(vm, from_index, &number)) {
            mal_gc_unroot(&span);
            return MAL_VALUE_UNDEFINED;
        }
        if (query_kind == 3) {
            f64 integer = isnan(number) ? 0 : trunc(number);
            if (integer < 0) integer += length;
            if (integer < 0) end = 0;
            else if (integer < length) end = (u32) integer + 1;
        } else {
            start = (u32) mal_ops_number_clamp_relative(number, length);
        }
    }
    if (start >= end) {
        mal_gc_unroot(&span);
        return absent;
    }
    // Coercion can adopt an image; offsets still name the retained prefix of its relocated pools.
    MalLiteralCursor cursor = {
        .data = vm->runtime_image->literal_template_data,
        .count = (u32) vm->runtime_image->literal_template_data_count,
        .pos = (u32) template_offset + 2,
    };
    i32 found = -1;
    bool valid = true;
    bool numeric_needle = query_kind != 1 && mal_ops_is_number(roots[0]);
    f64 number_needle = numeric_needle ? mal_ops_number_as_f64(roots[0]) : 0;
    for (u32 index = 0; index < end; index++) {
        if (cursor.pos >= cursor.count) { valid = false; break; }
        u32 tag = cursor.data[cursor.pos];
        if ((tag >= MAL_LITERAL_ARRAY && tag != MAL_LITERAL_UNDEFINED) ||
            (query_kind == 1 && tag != MAL_LITERAL_STRING)) { valid = false; break; }
        bool equal;
        if (tag == MAL_LITERAL_I32) {
            cursor.pos++;
            u32 bits;
            if (!mal_literal_read(&cursor, &bits)) { valid = false; break; }
            equal = numeric_needle && number_needle == (i32) bits;
        } else if (tag == MAL_LITERAL_STRING) {
            cursor.pos++;
            u32 slot;
            if (!mal_literal_read(&cursor, &slot) ||
                slot >= (u32) vm->runtime_image->string_constant_count) { valid = false; break; }
            MalString *string = mal_vm_string_constant(vm, slot);
            if (query_kind == 1 && mal_ops_is_number(roots[0])) {
                u32 key_index;
                equal = mal_vm_string_to_array_index(string, &key_index) &&
                    mal_ops_number_as_f64(roots[0]) == key_index;
            } else {
                equal = mal_value_is_string(roots[0]) &&
                    mal_string_equals(string, mal_value_to_string(roots[0]));
            }
        } else {
            MalValue element;
            bool container, object;
            u32 children;
            if (!mal_literal_decode_value(vm, &cursor, &element, &container, &object, &children)) { valid = false; break; }
            if (tag == MAL_LITERAL_HOLE) element = MAL_VALUE_UNDEFINED;
            equal = (!returns_index || tag != MAL_LITERAL_HOLE) &&
                (mal_ops_strict_equal_bool(element, roots[0]) ||
                    (query_kind == 0 && mal_value_is_nan(element) && mal_value_is_nan(roots[0])));
        }
        if (index >= start && equal) {
            found = (i32) index;
            // Primitive comparisons are effect-free; retaining the last match avoids a reverse offset table.
            if (query_kind != 3) break;
        }
        if (((index + 1) % MAL_STATIC_DATA_QUERY_POLL_INTERVAL) == 0 && mal_vm_gc_poll_requested(vm)) {
            mal_gc_safepoint(vm);
            cursor.data = vm->runtime_image->literal_template_data;
            cursor.count = (u32) vm->runtime_image->literal_template_data_count;
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
                mal_gc_unroot(&span);
                return MAL_VALUE_UNDEFINED;
            }
        }
    }
    mal_gc_unroot(&span);
    if (!valid) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid static query payload");
        return MAL_VALUE_UNDEFINED;
    }
    return returns_index ? mal_value_from_i32(found) : mal_value_new_boolean(found >= 0);
}

void mal_op_query_static_data(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(callable, instruction->as.query_static_data.data_offset);
    callable->registers[instruction->as.query_static_data.dst] = mal_vm_query_static_data(
        callable->vm, data[0], data[1],
        callable->registers[instruction->as.query_static_data.needle],
        callable->registers[instruction->as.query_static_data.from_index]);
}

#define MAL_LITERAL_SHAPE_CACHE_COUNT 64

/** Longest flat Array template whose decoded elements are kept for direct instantiation. */
#define MAL_LITERAL_ARRAY_CACHE_MAX 256u

/* A flat object template, one whose values are all constants from the image pools,
 * always builds the same shape, and a flat Array template the same dense elements.
 * Later instantiations allocate them directly instead of decoding the template and
 * defining each property or element. An Array entry has no shape. */
typedef struct MalLiteralShapeEntry {
    MalShape *shape;
    MalValue *values;
    const MalString *string_pool;
    const void *bigint_pool;
    i32 template_offset;
    u32 count;
    bool array;
} MalLiteralShapeEntry;

struct MalLiteralTemplateShapes {
    MalLiteralShapeEntry entries[MAL_LITERAL_SHAPE_CACHE_COUNT];
};

static void mal_vm_literal_template_shapes_free(MalVm *vm) {
    struct MalLiteralTemplateShapes *cache = vm->literal_template_shapes;
    if (cache == nullptr) return;
    for (usize i = 0; i < countof(cache->entries); i++) free(cache->entries[i].values);
    free(cache);
    vm->literal_template_shapes = nullptr;
}

static MalLiteralShapeEntry *mal_vm_literal_shape_entry(MalVm *vm, i32 template_offset) {
    struct MalLiteralTemplateShapes *cache = vm->literal_template_shapes;
    if (cache == nullptr) {
        cache = calloc(1, sizeof(*cache));
        if (cache == nullptr || !mal_vm_register_runtime_cleanup(vm, mal_vm_literal_template_shapes_free)) {
            free(cache);
            return nullptr;
        }
        vm->literal_template_shapes = cache;
    }
    return &cache->entries[(u32) template_offset % MAL_LITERAL_SHAPE_CACHE_COUNT];
}

// Decoded constants point into the image pools, which an adopted image may relocate.
static bool mal_vm_literal_shape_entry_holds(
    const MalVm *vm, const MalLiteralShapeEntry *entry, i32 template_offset) {
    return (entry->shape != nullptr || entry->array) && entry->template_offset == template_offset &&
        entry->string_pool == vm->runtime_image->string_constants &&
        entry->bigint_pool == (const void *) vm->runtime_image->bigint_constants;
}

static void mal_vm_literal_shape_record(
    MalVm *vm, i32 template_offset, const MalObject *object, u32 count) {
    if (count == 0 || count > MAL_SHAPE_ORDINARY_SLOTS || object->shape->inline_count != count ||
        mal_object_overflow(object) != nullptr) {
        return;
    }
    MalLiteralShapeEntry *entry = mal_vm_literal_shape_entry(vm, template_offset);
    if (entry == nullptr) return;
    MalValue *values = malloc(sizeof(MalValue) * count);
    if (values == nullptr) return;
    for (u32 slot = 0; slot < count; slot++) values[slot] = mal_object_field_load(object, slot);
    free(entry->values);
    *entry = (MalLiteralShapeEntry) {
        .shape = object->shape,
        .values = values,
        .string_pool = vm->runtime_image->string_constants,
        .bigint_pool = vm->runtime_image->bigint_constants,
        .template_offset = template_offset,
        .count = count,
    };
}

static void mal_vm_literal_array_record(
    MalVm *vm, i32 template_offset, const MalArrayObject *array) {
    u32 count = array->length;
    if (count == 0 || count > MAL_LITERAL_ARRAY_CACHE_MAX || array->dense_deopted ||
        array->dense_count != count) {
        return;
    }
    // Holes would replay as present elements in the literal-sized Array.
    for (u32 index = 0; index < count; index++) {
        if (mal_value_is_array_hole(array->elements[index])) return;
    }
    MalLiteralShapeEntry *entry = mal_vm_literal_shape_entry(vm, template_offset);
    if (entry == nullptr) return;
    MalValue *values = malloc(sizeof(MalValue) * count);
    if (values == nullptr) return;
    memcpy(values, array->elements, sizeof(MalValue) * count);
    free(entry->values);
    *entry = (MalLiteralShapeEntry) {
        .values = values,
        .string_pool = vm->runtime_image->string_constants,
        .bigint_pool = vm->runtime_image->bigint_constants,
        .template_offset = template_offset,
        .count = count,
        .array = true,
    };
}

MalValue mal_vm_instantiate_literal_template(MalVm *vm, i32 template_offset, i32 cache_slot) {
    if (cache_slot < -1 || cache_slot >= vm->runtime_image->global_count) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid literal constant slot");
        return MAL_VALUE_UNDEFINED;
    }
    if (cache_slot >= 0 && !mal_value_is_undefined(vm->globals[cache_slot]))
        return vm->globals[cache_slot];
    if (cache_slot < 0 && template_offset >= 0 && vm->literal_template_shapes != nullptr) {
        const MalLiteralShapeEntry *entry = &vm->literal_template_shapes->entries[
            (u32) template_offset % MAL_LITERAL_SHAPE_CACHE_COUNT];
        if (mal_vm_literal_shape_entry_holds(vm, entry, template_offset) && entry->array) {
            return mal_value_from_array_object(mal_array_object_new_from_values(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
                entry->values, entry->count));
        }
        if (mal_vm_literal_shape_entry_holds(vm, entry, template_offset)) {
            MalObject *object = mal_object_try_new_shaped(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
                entry->shape, entry->values, entry->count);
            if (object == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return MAL_VALUE_UNDEFINED;
            }
            return mal_value_from_ordinary_object(object);
        }
    }
    MalValue result = mal_value_new_undefined();
    MalRootSpan result_root;
    mal_gc_root(&result_root, &result, 1);

    MalLiteralBuildFrame *frames = nullptr;
    MalValue *active = nullptr;
    u32 depth = 0;
    u32 capacity = 0;
    MalRootSpan active_root;
    mal_gc_root(&active_root, active, 0);

    const u32 data_count = (u32) vm->runtime_image->literal_template_data_count;
    MalLiteralCursor cursor = {
        .data = vm->runtime_image->literal_template_data,
        .count = data_count,
        .pos = template_offset >= 0 ? (u32) template_offset : data_count,
    };
    bool root_container, root_object;
    u32 root_children;
    bool ok = cursor.pos < data_count && mal_literal_decode_value(
        vm, &cursor, &result, &root_container, &root_object, &root_children);

    if (ok && root_container) {
        capacity = 8;
        frames = malloc(sizeof(MalLiteralBuildFrame) * capacity);
        active = malloc(sizeof(MalValue) * capacity);
        active_root.slots = active;
        if (frames == nullptr || active == nullptr) {
            mal_vm_throw_allocation_error(vm);
            ok = false;
        } else {
            frames[0] = (MalLiteralBuildFrame) {
                .container = result,
                .remaining = root_children,
                .next_index = 0,
                .is_object = root_object,
            };
            active[0] = result;
            depth = 1;
            active_root.count = 1;
        }
    }

    u32 built = 0;
    bool flat = true;
    while (ok && depth > 0) {
        MalLiteralBuildFrame *parent = &frames[depth - 1];
        if (parent->remaining == 0) {
            depth--;
            active_root.count = (i32) depth;
            continue;
        }

        u32 key_index = 0;
        u32 key_tag = MAL_LITERAL_KEY;
        if (parent->is_object) {
            ok = mal_literal_read(&cursor, &key_tag) && mal_literal_read(&cursor, &key_index) &&
                 (key_tag == MAL_LITERAL_KEY
                     ? key_index < (u32) vm->runtime_image->string_constant_count
                     : key_tag == MAL_LITERAL_INDEX_KEY && key_index <= UINT32_MAX - 1);
            if (!ok) break;
            // Index keys live in element storage, which a cached shape cannot replay.
            if (key_tag == MAL_LITERAL_INDEX_KEY) flat = false;
        }

        MalValue child;
        bool child_container, child_object;
        u32 child_count;
        ok = mal_literal_decode_value(
            vm, &cursor, &child, &child_container, &child_object, &child_count);
        if (!ok || (!parent->is_object && parent->next_index >= mal_value_to_array_object(parent->container)->length)) {
            ok = false;
            break;
        }

        if (parent->is_object) {
            MalKey key = key_tag == MAL_LITERAL_INDEX_KEY
                ? mal_key_index(key_index)
                : (MalKey) {
                      .kind = MAL_KEY_STRING,
                      .value = mal_value_from_string(vm->string_constant_atoms[key_index]),
                  };
            MalPropertyDesc desc = {
                .flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
                .value = child,
            };
            ok = mal_object_define_own(mal_value_to_object(parent->container), key, &desc) ==
                 MAL_DEFINE_OWN_APPLIED;
        } else {
            MalArrayObject *array = mal_value_to_array_object(parent->container);
            ok = mal_array_object_dense_store(array, parent->next_index, child) == MAL_ARRAY_DENSE_APPLIED;
            parent->next_index++;
        }
        if (!ok) break;
        parent->remaining--;

        if (child_container) {
            flat = false;
            if (depth == capacity) {
                capacity *= 2;
                MalLiteralBuildFrame *grown_frames = realloc(frames, sizeof(MalLiteralBuildFrame) * capacity);
                if (grown_frames == nullptr) {
                    mal_vm_throw_allocation_error(vm);
                    ok = false;
                    break;
                }
                frames = grown_frames;
                MalValue *grown_active = realloc(active, sizeof(MalValue) * capacity);
                if (grown_active == nullptr) {
                    mal_vm_throw_allocation_error(vm);
                    ok = false;
                    break;
                }
                active = grown_active;
                active_root.slots = active;
            }
            frames[depth] = (MalLiteralBuildFrame) {
                .container = child,
                .remaining = child_count,
                .next_index = 0,
                .is_object = child_object,
            };
            active[depth] = child;
            depth++;
            active_root.count = (i32) depth;
        }

        if ((++built & 1023u) == 0 && mal_vm_gc_poll_requested(vm)) {
            mal_gc_safepoint(vm);
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
                ok = false;
                break;
            }
        }
    }

    if (!ok) {
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid literal template");
        result = mal_value_new_undefined();
    } else if (cache_slot < 0 && root_container && flat) {
        if (root_object) {
            mal_vm_literal_shape_record(
                vm, template_offset, mal_value_to_object(result), root_children);
        } else {
            mal_vm_literal_array_record(vm, template_offset, mal_value_to_array_object(result));
        }
    }
    if (ok && cache_slot >= 0 && cursor.pos - (u32) template_offset <= MAL_LITERAL_CACHE_MAX_WORDS) {
        MalLiteralCacheEntry *entry = &vm->literal_cache_entries[vm->literal_cache_cursor];
        // Private instances carry no observable identity; active receivers remain independently rooted.
        if (vm->literal_cache_count == MAL_LITERAL_CACHE_CAPACITY) {
#if MAL_REALMS
            entry->realm->globals[entry->slot] = MAL_VALUE_UNDEFINED;
#else
            vm->globals[entry->slot] = MAL_VALUE_UNDEFINED;
#endif
        } else {
            vm->literal_cache_count++;
        }
        *entry = (MalLiteralCacheEntry) {
            .slot = cache_slot,
#if MAL_REALMS
            .realm = vm->current_realm,
#endif
        };
        vm->literal_cache_cursor = (vm->literal_cache_cursor + 1) % MAL_LITERAL_CACHE_CAPACITY;
        vm->globals[cache_slot] = result;
    }
    mal_gc_unroot(&active_root);
    mal_gc_unroot(&result_root);
    free(active);
    free(frames);
    return result;
}

void mal_op_instantiate_literal_template(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.instantiate_literal_template.dst] =
        mal_vm_instantiate_literal_template(
            callable->vm, instruction->as.instantiate_literal_template.template_offset,
            instruction->as.instantiate_literal_template.cache_slot);
}

// Every import of one module must observe the same namespace identity.
MalValue mal_vm_op_create_module_namespace(
    MalVm *vm, i32 cache_slot, i32 count, const i32 *name_indices, const i32 *slots
) {
    if (cache_slot >= 0 && !mal_value_is_undefined(vm->globals[cache_slot])) {
        return vm->globals[cache_slot];
    }
    MalModuleNamespaceExport *exports =
        count > 0 ? malloc(sizeof(MalModuleNamespaceExport) * (usize) count) : nullptr;
    if (count > 0 && exports == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    for (i32 i = 0; i < count; i++) {
        exports[i].name = mal_vm_string_constant(vm, name_indices[i]);
        exports[i].slot = slots[i];
    }

    MalModuleNamespaceObject *ns = mal_module_namespace_object_new(&vm->heap, exports, count);
    MalValue result = mal_value_from_module_namespace_object(ns);
    if (cache_slot >= 0) vm->globals[cache_slot] = result;
    return result;
}

void mal_op_create_module_namespace(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.create_module_namespace.data_offset);
    i32 count = data[0];
    callable->registers[instruction->as.create_module_namespace.dst] = mal_vm_op_create_module_namespace(
        callable->vm,
        instruction->as.create_module_namespace.cache_slot,
        count,
        &data[1],
        &data[1 + count]
    );
}

// One of a tagged template's two string arrays, still unfrozen so the cooked array
// can take `raw` first. Appending ordinary elements and freezing afterwards, as
// GetTemplateObject does, keeps the array packed: per-element frozen definitions
// would move every string into the property table and off the dense fast paths.
static MalArrayObject *mal_vm_build_template_string_array(MalVm *vm, const i32 *indices, i32 count) {
    MalArrayObject *array = mal_value_to_array_object(mal_vm_op_create_array(vm, 0));
    for (i32 i = 0; i < count; i++) {
        MalValue element = indices[i] < 0
                               ? mal_value_new_undefined()
                               : mal_value_from_string(mal_vm_string_constant(vm, indices[i]));
        if (!mal_array_object_fresh_dense_append(array, element)) {
            mal_array_object_store(array, mal_key_index((u32) i), element);
        }
    }
    return array;
}

void mal_vm_freeze_template_object(MalVm *vm, MalArrayObject *cooked, MalArrayObject *raw) {
    mal_object_set_integrity_level(&raw->object, true);
    // Keep `raw` in the shape so this read still uses the array's fast paths.
    MalKey raw_key = mal_intrinsic_string_key(vm, "raw");
    mal_object_append_shaped_field(
        &cooked->object,
        mal_shape_add_property(cooked->object.shape, raw_key, (u8) MAL_PROPERTY_NONE),
        mal_value_from_array_object(raw));
    mal_object_set_integrity_level(&cooked->object, true);
}

MalValue mal_vm_op_create_template_object(
    MalVm *vm, i32 cache_slot, i32 count, const i32 *cooked_indices, const i32 *raw_indices
) {
    if (!mal_value_is_undefined(vm->globals[cache_slot])) {
        return vm->globals[cache_slot];
    }

    MalArrayObject *raw = mal_vm_build_template_string_array(vm, raw_indices, count);
    MalValue roots[2] = {mal_value_from_array_object(raw), MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalArrayObject *cooked = mal_vm_build_template_string_array(vm, cooked_indices, count);
    roots[1] = mal_value_from_array_object(cooked);
    mal_vm_freeze_template_object(vm, cooked, raw);
    vm->globals[cache_slot] = roots[1];
    mal_gc_unroot(&span);
    return roots[1];
}

void mal_op_create_template_object(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.create_template_object.data_offset);
    i32 count = data[0];
    callable->registers[instruction->as.create_template_object.dst] = mal_vm_op_create_template_object(
        callable->vm,
        instruction->as.create_template_object.cache_slot,
        count,
        &data[1],
        &data[1 + count]
    );
}

// HasBinding filters HasProperty through @@unscopables. A failed probe must
// finish before another environment or a binding's data can be consulted.
static bool mal_vm_object_env_has_binding(MalVm *vm, MalValue object, MalKey key, bool with_environment) {
    if (!mal_value_is_object(object)) {
        return false;
    }
    bool present = mal_vm_has_property(vm, object, key);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !present) return false;
    if (!with_environment) return true;

    MalKey unscopables_key = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_UNSCOPABLES);
    MalValue unscopables = mal_value_new_undefined();
    bool has_unscopables = mal_vm_get_property(vm, object, unscopables_key, &unscopables);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    if (has_unscopables && mal_value_is_object(unscopables)) {
        MalValue blocked = mal_value_new_undefined();
        bool has_blocked = mal_vm_get_property(vm, unscopables, key, &blocked);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
        if (has_blocked && mal_value_is_truthy(blocked)) return false;
    }
    return true;
}

static void mal_vm_throw_undeclared_name(MalVm *vm, MalValue name);

MalValue mal_vm_with_object(MalVm *vm, MalValue value) {
    if (mal_value_is_nil(value)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert undefined or null to object"
        );
        return MAL_VALUE_UNDEFINED;
    }
    return mal_value_is_object(value) ? value : mal_builtin_object_box_primitive(vm, value);
}

bool mal_vm_with_has_binding(MalVm *vm, MalValue object, MalValue name) {
    MalKey key;
    return mal_vm_to_property_query(vm, name, &key) &&
        mal_vm_object_env_has_binding(vm, object, key, true);
}

static MalValue mal_vm_object_env_get_binding(
    MalVm *vm, MalValue object, MalValue name, MalKey key, bool strict
) {
    // A proxy or an unscopables getter can remove the binding after HasBinding.
    if (!mal_vm_has_property(vm, object, key)) {
        if (strict && vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_vm_throw_undeclared_name(vm, name);
        }
        return MAL_VALUE_UNDEFINED;
    }
    MalValue value;
    return mal_vm_get_property(vm, object, key, &value) ? value : MAL_VALUE_UNDEFINED;
}

MalValue mal_vm_with_get_binding(MalVm *vm, MalValue object, MalValue name, bool strict) {
    MalKey key;
    return mal_vm_to_property_query(vm, name, &key)
        ? mal_vm_object_env_get_binding(vm, object, name, key, strict) : MAL_VALUE_UNDEFINED;
}

void mal_vm_with_set_binding(MalVm *vm, MalValue object, MalValue name, MalValue value, bool strict) {
    MalKey key;
    if (!mal_vm_value_to_property_key(vm, name, &key)) return;
    bool present = mal_vm_has_property(vm, object, key);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    if (!present && strict) {
        mal_vm_throw_undeclared_name(vm, name);
        return;
    }
    if (!mal_vm_set_property(vm, object, key, value, object) && strict &&
            vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot assign to read only property");
    }
}

// Shared by the interpreter op and the native backend: WithBaseObject. Returns a
// new `with` object environment record linked onto `parent` (the caller assigns it
// to its `env`), or null with a pending TypeError if the with-expression is null or
// undefined. Placing the with-object on the env chain (rather than a frame-local
// stack) means a closure created in the body captures it via its creation_env.
MalEnv *mal_vm_op_with_enter(MalVm *vm, MalEnv *parent, MalValue object,
    i32 function_index, i32 scope_index, i32 record_kind) {
    MalValue boxed = mal_vm_with_object(vm, object);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return nullptr;
    MalRootSpan span;
    mal_gc_root(&span, &boxed, 1);
    MalEnv *env = mal_env_new_with_object(vm, parent, boxed, function_index, scope_index, record_kind);
    mal_gc_unroot(&span);
    return env;
}

MalValue mal_vm_op_with_capture_object(MalEnv *env, i32 function_index, i32 scope_index, i32 record_kind) {
    for (MalEnv *entry = env; entry != nullptr && !mal_env_is_single_owner(entry) &&
            !mal_env_is_capture_display(entry); entry = entry->parent) {
        if (entry->function_index == MAL_ENV_WITH_OBJECT &&
            mal_value_to_i32(entry->slots[MAL_ENV_RECORD_KIND]) == record_kind &&
            mal_value_to_i32(entry->slots[MAL_ENV_RECORD_OWNER]) == function_index &&
            mal_value_to_i32(entry->slots[MAL_ENV_RECORD_SCOPE]) == scope_index) {
            return entry->slots[MAL_ENV_RECORD_OBJECT];
        }
    }
    return mal_value_new_undefined();
}

void mal_op_with_enter(MalCallable *callable, const MalInstruction *instruction) {
    MalValue object = callable->registers[instruction->as.with_enter.object];
    MalEnv *env = mal_vm_op_with_enter(callable->vm, callable->env, object,
        instruction->as.with_enter.function_index, instruction->as.with_enter.scope_index,
        instruction->as.with_enter.record_kind);
    if (env != nullptr) {
        callable->env = env;
    }
}

void mal_op_with_exit(MalCallable *callable, const MalInstruction *instruction) {
    (void) instruction;
    // Pop the with object environment record pushed by the matching WITH_ENTER.
    callable->env = callable->env->parent;
}

// Shared by the interpreter op and the native backend: resolve a name against the
// `with` object environment records on the env chain (innermost first). Returns the
// bound value, or the EMPTY sentinel on a miss (the compiled/interpreted fallback
// then reads the static binding). A getter / @@unscopables probe can throw; callers
// check the completion.
MalValue mal_vm_op_with_get(MalVm *vm, MalEnv *env, i32 name_string_index, bool strict) {
    MalValue name = mal_value_from_string(mal_vm_string_constant(vm, name_string_index));
    MalKey key;
    if (mal_vm_value_to_property_key(vm, name, &key)) {
        for (MalEnv *e = env; e != nullptr && !mal_env_is_single_owner(e) &&
                !mal_env_is_capture_display(e); e = e->parent) {
            if (e->function_index != MAL_ENV_WITH_OBJECT) {
                continue;
            }
            MalValue object = e->slots[0];
            // Eval's declarative records are null-prototype binding objects. No
            // has trap or unscopables getter can intervene before the value read.
            if (mal_value_to_i32(e->slots[MAL_ENV_RECORD_KIND]) != MAL_RECORD_WITH &&
                mal_value_heap_type(object) == MAL_HEAP_OBJECT &&
                mal_object_prototype(mal_value_to_object(object)) == nullptr) {
                MalPropertyLookup own = mal_object_get_own(mal_value_to_object(object), key);
                if (!own.present) continue;
                MalValue value;
                return mal_vm_desc_read(vm, own.desc, object, &value) ? value : mal_value_new_empty();
            }
            bool found = mal_vm_object_env_has_binding(vm, object, key,
                mal_value_to_i32(e->slots[MAL_ENV_RECORD_KIND]) == MAL_RECORD_WITH);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_empty();
            if (found) return mal_vm_object_env_get_binding(vm, object, name, key, strict);
        }
    }
    // Miss: the EMPTY sentinel tells the caller to use the static binding.
    return mal_value_new_empty();
}

void mal_op_with_get(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.with_get.dst] = mal_vm_op_with_get(
        callable->vm, callable->env, instruction->as.with_get.name_string_index,
        instruction->as.with_get.strict
    );
}

// Shared: resolve the reference BASE (the with-object itself, not its value) so the
// caller reads/writes the property through it. EMPTY sentinel on a miss.
MalValue mal_vm_op_with_resolve_base(MalVm *vm, MalEnv *env, i32 name_string_index, MalValue *record_kind) {
    *record_kind = mal_value_from_i32(MAL_RECORD_WITH);
    MalValue name = mal_value_from_string(mal_vm_string_constant(vm, name_string_index));
    MalKey key;
    if (mal_vm_value_to_property_key(vm, name, &key)) {
        for (MalEnv *e = env; e != nullptr && !mal_env_is_single_owner(e) &&
                !mal_env_is_capture_display(e); e = e->parent) {
            if (e->function_index != MAL_ENV_WITH_OBJECT) {
                continue;
            }
            MalValue object = e->slots[0];
            bool found = mal_vm_object_env_has_binding(vm, object, key,
                mal_value_to_i32(e->slots[MAL_ENV_RECORD_KIND]) == MAL_RECORD_WITH);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_empty();
            if (found) {
                *record_kind = e->slots[MAL_ENV_RECORD_KIND];
                return object;
            }
        }
    }
    // Miss: the EMPTY sentinel tells the caller to use the static binding.
    return mal_value_new_empty();
}

void mal_op_with_resolve_base(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.with_resolve_base.dst] = mal_vm_op_with_resolve_base(
        callable->vm, callable->env, instruction->as.with_resolve_base.name_string_index,
        &callable->registers[instruction->as.with_resolve_base.kind_dst]
    );
}

bool mal_vm_op_with_set(
    MalVm *vm, MalEnv *env, i32 name_string_index, MalValue value, bool strict
) {
    MalValue name = mal_value_from_string(mal_vm_string_constant(vm, name_string_index));
    MalKey key;
    if (mal_vm_value_to_property_key(vm, name, &key)) {
        for (MalEnv *e = env; e != nullptr && !mal_env_is_single_owner(e) &&
                !mal_env_is_capture_display(e); e = e->parent) {
            if (e->function_index != MAL_ENV_WITH_OBJECT) {
                continue;
            }
            MalValue object = e->slots[0];
            bool found = mal_vm_object_env_has_binding(vm, object, key,
                mal_value_to_i32(e->slots[MAL_ENV_RECORD_KIND]) == MAL_RECORD_WITH);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
            if (found) {
                if (!mal_vm_set_property(vm, object, key, value, object)) {
                    if (vm->completion.kind != MAL_COMPLETION_THROW) {
                        if (strict) mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                            "Assignment to constant variable.");
                    }
                    return true;
                }

                return true;
            }
        }
    }
    return false;
}

void mal_op_with_set(MalCallable *callable, const MalInstruction *instruction) {
    bool found = mal_vm_op_with_set(
        callable->vm, callable->env, instruction->as.with_set.name_string_index,
        callable->registers[instruction->as.with_set.value],
        instruction->as.with_set.strict
    );
    callable->registers[instruction->as.with_set.found] = mal_value_new_boolean(found);
}

void mal_op_is_empty(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.is_empty.dst] =
        mal_value_new_boolean(mal_value_is_empty(callable->registers[instruction->as.is_empty.src]));
}

void mal_op_create_undefined(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.create_undefined.dst] = mal_value_new_undefined();
}

void mal_op_create_empty(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.create_empty.dst] = mal_value_new_empty();
}

// Shared by the interpreter op and the native (render-native-c) backend: throw a
// ReferenceError naming the binding when `value` is the uninitialized sentinel.
// A no-op (no completion change) otherwise; callers check vm->completion.
void mal_vm_op_throw_if_tdz(MalVm *vm, MalValue value, i32 name_string_index) {
    if (mal_value_is_empty(value)) {
        MalString *constant = mal_vm_string_constant(vm, name_string_index);
        MalValue message = mal_vm_add(
            vm, mal_value_from_string(constant),
            mal_value_from_string(mal_intrinsic_ascii(vm, "' before initialization")));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return;
        }
        message = mal_vm_add(
            vm, mal_value_from_string(mal_intrinsic_ascii(vm, "Cannot access '")), message);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return;
        }
        mal_vm_throw_error_value(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, message);
    }
}

void mal_op_throw_if_tdz(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_throw_if_tdz(
        callable->vm,
        callable->registers[instruction->as.throw_if_tdz.src],
        instruction->as.throw_if_tdz.name_string_index
    );
}

void mal_op_create_null(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.create_null.dst] = mal_value_new_null();
}

// Resolve a sorted unique selection in one traversal. No allocation or safepoint.
bool mal_vm_capture_owners(MalEnv *source_env, const i32 *owners, i32 count, MalEnv **scopes) {
    // Function-only chains have reverse-sorted owners. Fill their rows
    // directly; sparse, shadowed, and vector layouts use the general merge below.
    MalEnv *ordered = source_env;
    for (i32 i = count - 1; i >= 0 && ordered != nullptr; i--) {
        bool terminal = mal_env_is_single_owner(ordered);
        MalEnv *scope = terminal ? mal_env_untag_single_owner(ordered) : ordered;
        if (scope->function_index != owners[i]) break;
        scopes[i] = scope;
        if (i == 0) return true;
        if (terminal) break;
        ordered = scope->parent;
    }
    // Nested block scopes take decreasing ids, so the innermost scopes of a chain
    // appear in sorted order. Owners are unique, so each one matched here is also
    // its nearest activation, which the general merge would select.
    ordered = source_env;
    for (i32 i = 0; i < count && ordered != nullptr; i++) {
        bool terminal = mal_env_is_single_owner(ordered);
        MalEnv *scope = terminal ? mal_env_untag_single_owner(ordered) : ordered;
        if (scope->function_index != owners[i]) break;
        scopes[i] = scope;
        if (i == count - 1) return true;
        if (terminal) break;
        ordered = scope->parent;
    }
    for (i32 i = 0; i < count; i++) scopes[i] = nullptr;
    i32 remaining = count;
    i32 next = count - 1;
    for (MalEnv *env = source_env; env != nullptr && remaining > 0;) {
        bool terminal = mal_env_is_single_owner(env);
        if (terminal) env = mal_env_untag_single_owner(env);
        if (env->function_index == MAL_ENV_CAPTURE_VALUES) break;
        if (env->function_index == MAL_ENV_CAPTURE_VECTOR) {
            // Both layouts are sorted. Copy selected owners once, leaving
            // any nearer activation of the same lexical owner in place.
            const i32 *source_owners = mal_env_capture_layout(env);
            MalEnv **source_scopes = mal_env_capture_scopes(env);
            i32 source = 0;
            for (i32 i = 0; i < count && source < env->slot_count; i++) {
                while (source < env->slot_count && source_owners[source] < owners[i]) source++;
                if (source < env->slot_count && source_owners[source] == owners[i] && scopes[i] == nullptr) {
                    scopes[i] = source_scopes[source];
                    remaining--;
                }
            }
            break;
        }
        i32 low = next, high = count;
        if (low < 0 || owners[low] != env->function_index) low = 0;
        else high = low;
        while (low < high) {
            i32 mid = low + (high - low) / 2;
            if (owners[mid] < env->function_index) low = mid + 1;
            else high = mid;
        }
        if (low < count && owners[low] == env->function_index && scopes[low] == nullptr) {
            scopes[low] = env;
            remaining--;
            while (next >= 0 && scopes[next] != nullptr) next--;
        }
        if (terminal) break;
        env = env->parent;
    }
    return remaining == 0;
}

// A closure created in a loop body over its per-iteration scope and the
// consecutive function scopes enclosing it, innermost last in the layout.
static inline bool mal_vm_capture_layout_is_block_owner(const i32 *owners, i32 count) {
    return count >= 2 && owners[0] < 0 && owners[1] >= 0 &&
        owners[count - 1] - owners[1] == count - 2;
}

// A block's certificate covers its parent's consecutive function chain, so a
// length of `count` with the innermost owner as parent proves the chain is the
// block followed by exactly the function owners, as the block-first walk would find.
static inline __attribute__((always_inline)) bool mal_vm_block_owner_certified(
    const MalEnv *env, i32 block, i32 owner, i32 count
) {
    if (env == nullptr || mal_env_is_single_owner(env) || env->function_index != block ||
            env->compact_chain_length != count) {
        return false;
    }
    // A certified block always has a parent; it may be a tagged terminal owner.
    return mal_env_untag_single_owner(env->parent)->function_index == owner;
}

static bool mal_vm_capture_chain_is_complete(MalEnv *env, const i32 *owners, i32 count) {
    // Sorted unique IDs with this span are consecutive. The immutable chain
    // certificate avoids revisiting every ancestor when a factory creates leaves.
    if (env != nullptr && !mal_env_is_single_owner(env) && owners[0] >= 0 &&
            owners[count - 1] - owners[0] == count - 1 &&
            env->compact_chain_length == count && env->function_index == owners[count - 1]) {
        return true;
    }
    if (mal_vm_capture_layout_is_block_owner(owners, count) &&
            mal_vm_block_owner_certified(env, owners[0], owners[count - 1], count)) {
        return true;
    }
    // Chain tracing retains exactly these owners; a tagged tail bounds traversal
    // without retaining an inline display's function object or any skipped scope.
    // Nested block IDs decrease and nested function IDs increase, so a chain that
    // starts at the innermost block walks the blocks in layout order, then the
    // function owners in reverse. The complete-layout initialization of compiled
    // closures reads the chain in the same order.
    bool block_first = count > 1 && owners[0] < 0 && env != nullptr &&
        !mal_env_is_single_owner(env) && env->function_index == owners[0];
    i32 blocks = 0;
    while (block_first && blocks < count && owners[blocks] < 0) blocks++;
    for (i32 step = 0; step < count; step++) {
        i32 index = step < blocks ? step : count - 1 - (step - blocks);
        if (env == nullptr) return false;
        bool terminal = mal_env_is_single_owner(env);
        MalEnv *scope = terminal ? mal_env_untag_single_owner(env) : env;
        if (mal_env_is_capture_display(scope) ||
                scope->function_index == MAL_ENV_WITH_OBJECT ||
                !scope->compact_parent || scope->function_index != owners[index]) {
            return false;
        }
        if (terminal) return step + 1 == count;
        env = scope->parent;
    }
    return env == nullptr;
}

bool mal_vm_closure_chain_has_owners(MalVm *vm, i32 function_index, MalEnv *creation_env) {
    const MalFunction *definition = mal_vm_function(vm, function_index);
    if (definition->closure_captures == nullptr) return false;
    const i32 *owners = definition->closure_captures->owners;
    MalEnv *env = creation_env;
    for (i32 index = definition->closure_capture_owner_count - 1; index >= 0; index--) {
        if (env == nullptr) return false;
        bool terminal = mal_env_is_single_owner(env);
        MalEnv *scope = terminal ? mal_env_untag_single_owner(env) : env;
        if (scope->function_index != owners[index] || (terminal && index != 0)) return false;
        env = scope->parent;
    }
    return true;
}

// A value display is terminal; its parent is the allocating function object.
static bool mal_vm_capture_value(MalEnv *env, i32 owner_function_index, i32 index, MalValue *value) {
    for (; env != nullptr;) {
        bool terminal = mal_env_is_single_owner(env);
        if (terminal) env = mal_env_untag_single_owner(env);
        if (env->function_index == MAL_ENV_CAPTURE_VALUES) {
            const MalClosureCaptureValue *layout = mal_env_capture_values_layout(env);
            i32 low = 0, high = env->slot_count;
            while (low < high) {
                i32 mid = low + (high - low) / 2;
                if (layout[mid].owner_function_index < owner_function_index ||
                        (layout[mid].owner_function_index == owner_function_index &&
                         layout[mid].captured_index < index)) low = mid + 1;
                else high = mid;
            }
            if (low == env->slot_count || layout[low].owner_function_index != owner_function_index ||
                    layout[low].captured_index != index) return false;
            *value = mal_env_slot_load(env, low + 1);
            return true;
        }
        if (env->function_index == MAL_ENV_CAPTURE_VECTOR) {
            env = mal_vm_capture_owner(env, owner_function_index);
            terminal = true;
            if (env == nullptr) return false;
        }
        if (env->function_index == owner_function_index) {
            if (index < 0 || index >= env->slot_count) return false;
            *value = mal_env_slot_load(env, index);
            return true;
        }
        if (terminal) return false;
        env = env->parent;
    }
    return false;
}

// Snapshot only a sparse slice whose owner exceeds the copied display.
static i32 mal_vm_closure_snapshot_count(const MalVm *vm, const MalClosureCaptureLayout *layout) {
    i32 value_count = layout != nullptr && layout->values != nullptr &&
            layout->value_count > 0 && layout->value_count <= 16 ? layout->value_count : 0;
    if (value_count == 0) return 0;
    i32 owner = layout->values[0].owner_function_index;
    if (owner < 0 || owner >= vm->runtime_image->function_count ||
            mal_vm_function(vm, owner)->captured_count <= value_count + 1) {
        return 0;
    }
    for (i32 i = 1; i < value_count; i++) {
        if (layout->values[i].owner_function_index != owner) return 0;
    }
    return value_count;
}

// Owner vectors up to this length come from a fixed size class; longer layouts
// keep the general path.
#define MAL_CLOSURE_OWNER_VECTOR_MAX 16

// Each plan reproduces exactly what mal_vm_create_function derives for a layout
// without a value snapshot; everything else keeps the general path.
static void mal_vm_plan_closure_captures(
    const MalVm *vm, const MalFunction *definition, MalClosureMetadata *metadata
) {
    const MalClosureCaptureLayout *layout = definition->closure_captures;
    i32 count = definition->closure_capture_owner_count;
    metadata->capture_plan = MAL_CLOSURE_CAPTURES_GENERAL;
    metadata->capture_owners = nullptr;
    metadata->capture_owner = -1;
    metadata->capture_owner_count = 0;
    metadata->owner_vector_size_class = 0;
    if (layout == nullptr) {
        metadata->capture_plan = MAL_CLOSURE_CAPTURES_CHAIN;
    } else if (mal_vm_closure_snapshot_count(vm, layout) == 0) {
        if (count == 0) {
            metadata->capture_plan = MAL_CLOSURE_CAPTURES_NONE;
        } else if (count == 1) {
            metadata->capture_plan = MAL_CLOSURE_CAPTURES_OWNER;
            metadata->capture_owner = layout->owners[0];
        } else if (count > 1 && count <= UINT8_MAX && layout->owners[0] >= 0 &&
                layout->owners[count - 1] - layout->owners[0] == count - 1) {
            metadata->capture_plan = MAL_CLOSURE_CAPTURES_CONSECUTIVE;
            metadata->capture_owner = layout->owners[count - 1];
            metadata->capture_owner_count = (u8) count;
        } else if (count <= MAL_CLOSURE_OWNER_VECTOR_MAX &&
                mal_vm_capture_layout_is_block_owner(layout->owners, count)) {
            metadata->capture_plan = MAL_CLOSURE_CAPTURES_BLOCK_OWNER;
            metadata->capture_owner = layout->owners[count - 1];
            metadata->capture_owner_count = (u8) count;
        } else if (count > 1 && count <= MAL_CLOSURE_OWNER_VECTOR_MAX) {
            metadata->capture_plan = MAL_CLOSURE_CAPTURES_OWNERS;
            metadata->capture_owner_count = (u8) count;
        }
        if (count > 1 && count <= MAL_CLOSURE_OWNER_VECTOR_MAX) {
            metadata->capture_owners = layout->owners;
            metadata->owner_vector_size_class = (u8) mal_heap_size_class(
                sizeof(MalFunctionObject) + sizeof(MalEnv) + ((usize) count + 1) * sizeof(void *));
        }
    }
    // A frame copy fills every value of the layout.
    bool copies = layout != nullptr && layout->values != nullptr &&
        layout->value_count > 0 && layout->value_count <= 16;
    metadata->capture_values = copies ? layout->values : nullptr;
    metadata->capture_value_count = copies ? (u8) layout->value_count : 0;
    metadata->frame_copy_size_class = copies
        ? (u8) mal_heap_size_class(
            sizeof(MalFunctionObject) + sizeof(MalEnv) + ((usize) layout->value_count + 1) * sizeof(MalValue))
        : 0;
}

static inline __attribute__((always_inline)) MalClosureMetadataPool *mal_vm_closure_metadata_pool(MalVm *vm) {
#if MAL_REALMS
    return &vm->current_realm->closure_metadata;
#else
    return &vm->closure_metadata;
#endif
}

// Null until the definition's first closure in this realm builds the row.
static inline __attribute__((always_inline)) MalClosureMetadata *mal_vm_closure_metadata_row(
    MalVm *vm, i32 function_index
) {
    if (__builtin_expect(mal_vm_is_dynamic_function(function_index), 0)) {
        MalDynamicCode *code = mal_vm_dynamic_code(vm, function_index);
        MalClosureMetadata *row = &code->metadata[function_index - code->first];
        return row->storage.fields != nullptr ? row : nullptr;
    }
    usize page_index = (u32) function_index / MAL_CLOSURE_METADATA_PAGE_SIZE;
    usize slot = (u32) function_index % MAL_CLOSURE_METADATA_PAGE_SIZE;
    MalClosureMetadataPool *pool = mal_vm_closure_metadata_pool(vm);
    MalClosureMetadata *page = page_index < pool->page_count ? pool->pages[page_index] : nullptr;
    return page != nullptr && page[slot].values[MAL_FUNCTION_NAME_SLOT] != 0 ? &page[slot] : nullptr;
}

static __attribute__((noinline)) MalClosureMetadata *mal_vm_init_closure_metadata(
    MalVm *vm, i32 function_index, const MalFunction *definition
) {
    if (definition->compiled != nullptr &&
        (definition->property_ic_count > 0 || definition->literal_shape_count > 0)) {
        // Later closures share the definition's rows, just as they share this metadata.
        mal_vm_ensure_function_caches(vm, function_index);
    }
    if (vm->closure_metadata_shape == nullptr) {
        // Every closure cell is built from a row, so the fast paths load the shape unchecked.
        vm->closure_metadata_shape = mal_function_object_metadata_shape(
            &vm->heap,
            mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH),
            mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NAME),
            true);
        assert(vm->closure_metadata_shape->inline_count == 2);
    }
    MalClosureMetadata *row;
    if (mal_vm_is_dynamic_function(function_index)) {
        MalDynamicCode *code = mal_vm_dynamic_code(vm, function_index);
        row = &code->metadata[function_index - code->first];
    } else {
        usize page_index = (u32) function_index / MAL_CLOSURE_METADATA_PAGE_SIZE;
        usize slot = (u32) function_index % MAL_CLOSURE_METADATA_PAGE_SIZE;
        MalClosureMetadataPool *pool = mal_vm_closure_metadata_pool(vm);
        if (page_index >= pool->page_count) {
            usize count = ((usize) vm->function_capacity + MAL_CLOSURE_METADATA_PAGE_SIZE - 1)
                / MAL_CLOSURE_METADATA_PAGE_SIZE;
            MalClosureMetadata **pages = realloc(pool->pages, sizeof(*pages) * count);
            if (pages == nullptr) abort();
            memset(pages + pool->page_count, 0, sizeof(*pages) * (count - pool->page_count));
            pool->pages = pages;
            pool->page_count = count;
        }
        MalClosureMetadata *page = pool->pages[page_index];
        if (page == nullptr) {
            page = calloc(MAL_CLOSURE_METADATA_PAGE_SIZE, sizeof(*page));
            if (page == nullptr) abort();
            pool->pages[page_index] = page;
        }
        row = &page[slot];
    }
    MalString *name = mal_vm_is_dynamic_function(function_index)
        ? mal_vm_dynamic_function_name(vm, function_index)
        : definition->name_string_index >= 0 &&
            definition->name_string_index < vm->runtime_image->string_constant_count
        ? mal_vm_string_constant(vm, definition->name_string_index)
        : mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY);
    // Generator/async-generator function objects inherit their respective
    // %GeneratorFunction.prototype% / %AsyncGenerator%.
    MalIntrinsic prototype_slot;
    switch (definition->kind) {
        case MAL_FUNCTION_KIND_GENERATOR:
            prototype_slot = MAL_INTRINSIC_GENERATOR_FUNCTION_PROTOTYPE;
            break;
        case MAL_FUNCTION_KIND_ASYNC_GENERATOR:
            prototype_slot = MAL_INTRINSIC_ASYNC_GENERATOR_FUNCTION_PROTOTYPE;
            break;
        case MAL_FUNCTION_KIND_ASYNC:
            prototype_slot = MAL_INTRINSIC_ASYNC_FUNCTION_PROTOTYPE;
            break;
        default:
            prototype_slot = MAL_INTRINSIC_FUNCTION_PROTOTYPE;
            break;
    }
    MalObject *prototype = mal_value_to_object(vm->intrinsics[prototype_slot]);
    // Each realm installs the intrinsic once before its script closures can borrow it.
    mal_object_mark_as_prototype(prototype);
    *row = (MalClosureMetadata) {
        .values = {mal_value_from_i32(definition->length), mal_value_from_string(name)},
        .storage = {.prototype = prototype, .fields = row->values},
    };
    mal_vm_plan_closure_captures(vm, definition, row);
    return row;
}

static inline __attribute__((always_inline)) MalClosureMetadata *mal_vm_closure_metadata(
    MalVm *vm, i32 function_index, const MalFunction *definition
) {
    MalClosureMetadata *metadata = mal_vm_closure_metadata_row(vm, function_index);
    return metadata != nullptr ? metadata : mal_vm_init_closure_metadata(vm, function_index, definition);
}

// The caller fills the capture tail and sets the creation environment.
static MalFunctionObject *mal_vm_new_closure(
    MalVm *vm, i32 function_index, const MalFunction *definition, usize capture_bytes
) {
    MalClosureMetadata *metadata = mal_vm_closure_metadata(vm, function_index, definition);
    return mal_function_object_new(
        &vm->heap,
        vm->closure_metadata_shape,
        function_index,
        metadata,
        capture_bytes);
}

// A closure cell from the definition's precomputed size class, or null when the
// class has no claimed cell left and the general allocator must refill it.
static inline __attribute__((always_inline)) MalFunctionObject *mal_vm_try_take_closure(
    MalVm *vm, i32 function_index, MalClosureMetadata *metadata, u32 size_class
) {
    MalHeapHeader *cell = mal_heap_cell_take_class(
        &vm->heap, size_class, MAL_HEAP_FUNCTION_OBJECT, false);
    if (__builtin_expect(cell == nullptr, 0)) return nullptr;
    return mal_function_object_init(
        &vm->heap, (MalFunctionObject *) cell, vm->closure_metadata_shape, function_index, metadata);
}

// Links the closure to an inline vector of its owners' nearest scopes. The
// closure keeps the creation chain when an owner is missing from it.
static inline __attribute__((always_inline)) void mal_vm_link_owner_vector(
    MalFunctionObject *function, const i32 *owners, i32 count, MalEnv *creation_env
) {
    MalEnv *captures = (MalEnv *) (function + 1);
    captures->parent = (MalEnv *) function;
    captures->function_index = MAL_ENV_CAPTURE_VECTOR;
    captures->slot_count = count;
    captures->compact_parent = false;
    captures->compact_chain_length = 0;
    ((const i32 **)(void *) captures->slots)[0] = owners;
    if (mal_vm_capture_owners(creation_env, owners, count, mal_env_capture_scopes(captures))) {
        function->creation_env = captures;
    }
}

static __attribute__((noinline)) MalValue mal_vm_create_function(
    MalVm *vm, i32 function_index, MalEnv *creation_env
) {
    const MalFunction *definition = mal_vm_function(vm, function_index);
    const MalClosureCaptureLayout *layout = definition->closure_captures;
    i32 capture_count = layout != nullptr
        ? definition->closure_capture_owner_count : -1;
    bool complete_capture_chain = capture_count > 1 && mal_vm_capture_chain_is_complete(
        creation_env, layout->owners, capture_count);
    usize capture_bytes = capture_count > 1 && !complete_capture_chain
        ? sizeof(MalEnv) + ((usize) capture_count + 1) * sizeof(void *) : 0;
    i32 value_count = mal_vm_closure_snapshot_count(vm, layout);
    usize value_bytes = value_count > 0 ? sizeof(MalEnv) + ((usize) value_count + 1) * sizeof(MalValue) : 0;
    if (value_bytes > capture_bytes) capture_bytes = value_bytes;
    MalFunctionObject *function = mal_vm_new_closure(vm, function_index, definition, capture_bytes);
    function->creation_env = creation_env;
    if (value_count > 0) {
        MalEnv *captures = (MalEnv *) (function + 1);
        captures->parent = (MalEnv *) function;
        captures->function_index = MAL_ENV_CAPTURE_VALUES;
        captures->slot_count = value_count;
        captures->compact_parent = false;
        captures->compact_chain_length = 0;
        ((const MalClosureCaptureValue **)(void *) captures->slots)[0] = layout->values;
        bool complete = true;
        for (i32 i = 0; i < value_count; i++) {
            const MalClosureCaptureValue *capture = &layout->values[i];
            MalValue value;
            if (!mal_vm_capture_value(
                    creation_env, capture->owner_function_index, capture->captured_index, &value) ||
                    mal_value_is_empty(value)) {
                complete = false;
                break;
            }
#if defined(__wasi__)
            captures->slots[i + 1] = value;
#else
            atomic_init(&captures->slots[i + 1], value);
#endif
        }
        if (complete) {
            function->creation_env = captures;
            mal_gc_remember_if_old(&function->object.header);
            return mal_value_from_function_object(function);
        }
    }
    if (capture_count == 0) {
        function->creation_env = nullptr;
    } else if (capture_count == 1) {
        MalEnv *owner = mal_vm_capture_owner_at(creation_env, layout->owners[0], 0);
        if (owner != nullptr) function->creation_env = mal_env_tag_single_owner(owner);
    } else if (capture_count > 1 && !complete_capture_chain) {
        mal_vm_link_owner_vector(function, layout->owners, capture_count, creation_env);
    }

    return mal_value_from_function_object(function);
}

// mal_vm_create_function for several owners and no value snapshot, from the
// definition's fixed size classes.
static inline __attribute__((always_inline)) MalValue mal_vm_create_owner_closure(
    MalVm *vm, i32 function_index, MalClosureMetadata *metadata, MalEnv *creation_env
) {
    const i32 *owners = metadata->capture_owners;
    i32 count = metadata->capture_owner_count;
    bool complete = mal_vm_capture_chain_is_complete(creation_env, owners, count);
    MalFunctionObject *function = mal_vm_try_take_closure(
        vm, function_index, metadata,
        complete ? mal_heap_size_class(sizeof(MalFunctionObject)) : metadata->owner_vector_size_class);
    if (__builtin_expect(function == nullptr, 0)) {
        return mal_vm_create_function(vm, function_index, creation_env);
    }
    function->creation_env = creation_env;
    if (!complete) mal_vm_link_owner_vector(function, owners, count, creation_env);
    return mal_value_from_function_object(function);
}

// Closures are created per call. Once the definition has a row, its plan resolves
// the creation scope without consulting the layout, and the cell comes from a
// fixed size class; any other case takes mal_vm_create_function.
MalValue mal_vm_op_create_function(MalVm *vm, i32 function_index, MalEnv *creation_env) {
    MalClosureMetadata *metadata = mal_vm_closure_metadata_row(vm, function_index);
    if (__builtin_expect(metadata == nullptr, 0)) {
        return mal_vm_create_function(vm, function_index, creation_env);
    }
    MalEnv *env;
    switch (metadata->capture_plan) {
        case MAL_CLOSURE_CAPTURES_NONE:
            env = nullptr;
            break;
        case MAL_CLOSURE_CAPTURES_CHAIN:
            env = creation_env;
            break;
        case MAL_CLOSURE_CAPTURES_OWNER: {
            MalEnv *owner = mal_vm_capture_owner_at(creation_env, metadata->capture_owner, 0);
            env = owner != nullptr ? mal_env_tag_single_owner(owner) : creation_env;
            break;
        }
        case MAL_CLOSURE_CAPTURES_CONSECUTIVE:
            // The chain certificate of mal_vm_capture_chain_is_complete; a chain
            // without one may still be complete, which the owner walk decides.
            if (creation_env == nullptr || mal_env_is_single_owner(creation_env) ||
                    creation_env->compact_chain_length != metadata->capture_owner_count ||
                    creation_env->function_index != metadata->capture_owner) {
                return metadata->capture_owners != nullptr
                    ? mal_vm_create_owner_closure(vm, function_index, metadata, creation_env)
                    : mal_vm_create_function(vm, function_index, creation_env);
            }
            env = creation_env;
            break;
        case MAL_CLOSURE_CAPTURES_BLOCK_OWNER:
            // Without the certificate the chain may still be exact; the walk decides.
            if (!mal_vm_block_owner_certified(
                    creation_env, metadata->capture_owners[0], metadata->capture_owner,
                    metadata->capture_owner_count)) {
                return mal_vm_create_owner_closure(vm, function_index, metadata, creation_env);
            }
            env = creation_env;
            break;
        case MAL_CLOSURE_CAPTURES_OWNERS:
            return mal_vm_create_owner_closure(vm, function_index, metadata, creation_env);
        default:
            return mal_vm_create_function(vm, function_index, creation_env);
    }
    MalFunctionObject *function = mal_vm_try_take_closure(
        vm, function_index, metadata, mal_heap_size_class(sizeof(MalFunctionObject)));
    if (__builtin_expect(function == nullptr, 0)) {
        return mal_vm_create_function(vm, function_index, creation_env);
    }
    function->creation_env = env;
    return mal_value_from_function_object(function);
}

static __attribute__((noinline)) MalValue mal_vm_remember_closure(MalFunctionObject *function) {
    mal_gc_remember_if_old(&function->object.header);
    return mal_value_from_function_object(function);
}

static inline __attribute__((always_inline)) MalValue mal_vm_fill_frame_copy(
    MalFunctionObject *function, const MalClosureCaptureValue *layout, i32 value_count,
    const MalValue *values
) {
    MalEnv *captures = (MalEnv *) (function + 1);
    captures->parent = (MalEnv *) function;
    captures->function_index = MAL_ENV_CAPTURE_VALUES;
    captures->slot_count = value_count;
    captures->compact_parent = false;
    captures->compact_chain_length = 0;
    ((const MalClosureCaptureValue **)(void *) captures->slots)[0] = layout;
    for (i32 i = 0; i < value_count; i++) {
        MalValue value = values[layout[i].captured_index];
        assert(!mal_value_is_empty(value));
#if defined(__wasi__)
        captures->slots[i + 1] = value;
#else
        atomic_init(&captures->slots[i + 1], value);
#endif
    }
    function->creation_env = captures;
    // A cell born old remembers the values in its display. The call stays a tail
    // call, so the fast path keeps no register live across it.
    if (__builtin_expect(mal_heap_mark_is_old(mal_heap_mark_load(&function->object.header)), 0)) {
        return mal_vm_remember_closure(function);
    }
    return mal_value_from_function_object(function);
}

static __attribute__((noinline)) MalValue mal_vm_create_function_from_frame_slow(
    MalVm *vm, i32 function_index, const MalValue *values
) {
    const MalFunction *definition = mal_vm_function(vm, function_index);
    const MalClosureCaptureLayout *layout = definition->closure_captures;
    assert(layout != nullptr && layout->values != nullptr);
    i32 value_count = layout->value_count;
    assert(value_count > 0 && value_count <= 16);
    MalFunctionObject *function = mal_vm_new_closure(
        vm, function_index, definition,
        sizeof(MalEnv) + ((usize) value_count + 1) * sizeof(MalValue));
    return mal_vm_fill_frame_copy(function, layout->values, value_count, values);
}

// The compiler emits a frame copy only for a closure whose every capture is an
// initialized immutable value in this frame, so the display is always complete
// and the cell needs no room for an owner vector fallback.
MalValue mal_vm_create_function_from_frame(MalVm *vm, i32 function_index, const MalValue *values) {
    MalClosureMetadata *metadata = mal_vm_closure_metadata_row(vm, function_index);
    MalFunctionObject *function = metadata != nullptr && metadata->capture_values != nullptr
        ? mal_vm_try_take_closure(vm, function_index, metadata, metadata->frame_copy_size_class)
        : nullptr;
    if (__builtin_expect(function == nullptr, 0)) {
        return mal_vm_create_function_from_frame_slow(vm, function_index, values);
    }
    return mal_vm_fill_frame_copy(
        function, metadata->capture_values, metadata->capture_value_count, values);
}

void mal_op_create_function(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.create_function.dst] = mal_vm_op_create_function(
        callable->vm,
        instruction->as.create_function.function_index,
        callable->env
    );
}

// A repeated computed method name can use one immutable variant of the definition.
static bool mal_vm_share_computed_function_name(MalFunctionObject *function, MalValue name) {
    if (function->object.is_prototype || !mal_object_storage_is_borrowed(&function->object)) {
        return false;
    }
    MalClosureMetadata *base = (MalClosureMetadata *) function->property_storage;
    if (base->values[MAL_FUNCTION_NAME_SLOT] == name) return true;
    const MalString *string = mal_value_to_string(name);
    // A definition outlives its closures. Only retain names already rooted by the VM.
    if (!string->property_atom && string->header.storage != MAL_HEAP_STORAGE_IMMORTAL) return false;
    MalClosureMetadata *named = base->named;
    if (named == nullptr) {
        named = malloc(sizeof(*named));
        if (named == nullptr) abort();
        *named = *base;
        named->values[MAL_FUNCTION_NAME_SLOT] = name;
        named->storage.fields = named->values;
        named->bound_name = nullptr;
        // SetFunctionName runs before publication. An already named row cannot grow variants.
        named->named = named;
        base->named = named;
    } else if (named->values[MAL_FUNCTION_NAME_SLOT] != name) {
        return false;
    }
    function->property_storage = &named->storage;
    return true;
}

// Property-key coercion precedes naming, so only string construction can throw here.
void mal_vm_op_set_function_name(MalVm *vm, MalValue func, MalValue key, u8 prefix) {
    if (!mal_value_is_object(func)) {
        return;
    }

    MalValue name_value;
    if (key == vm->intrinsics[MAL_INTRINSIC_SYMBOL_ITERATOR]) {
        // This agent-shared Symbol's immutable description already names builtin methods.
        name_value = mal_value_from_string(mal_intrinsic_ascii(vm, "[Symbol.iterator]"));
    } else if (mal_value_is_symbol(key)) {
        MalString *description = mal_symbol_description(mal_value_to_symbol(key));
        if (description == nullptr) {
            name_value = mal_value_from_string(mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY));
        } else {
            name_value = mal_vm_add(
                vm, mal_value_from_string(description),
                mal_value_from_string(mal_intrinsic_ascii(vm, "]")));
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
                return;
            }
            name_value = mal_vm_add(
                vm, mal_value_from_string(mal_intrinsic_ascii(vm, "[")), name_value);
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
                return;
            }
        }
    } else {
        // String / numeric-index key: its string form (the key is already an
        // evaluated primitive property key, so no @@toPrimitive re-entry).
        name_value = mal_value_from_string(mal_ops_to_string(&vm->heap, key));
    }

    // A getter/setter prefixes the name with "get "/"set " (SetFunctionName's
    // prefix), so `get [sym]` names the function "get [desc]".
    if (prefix != 0) {
        const char *text = prefix == 1 ? "get " : "set ";
        name_value = mal_vm_add(
            vm, mal_value_from_string(mal_intrinsic_ascii(vm, text)), name_value);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return;
        }
    }

    if (mal_value_is_function_object(func) &&
        mal_vm_share_computed_function_name(mal_value_to_function_object(func), name_value)) {
        return;
    }
    MalPropertyDesc name_desc = mal_intrinsic_data_desc(name_value, MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(mal_value_to_object(func), mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NAME), &name_desc);
}

void mal_op_set_function_name(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_set_function_name(
        callable->vm,
        callable->registers[instruction->as.set_function_name.func],
        callable->registers[instruction->as.set_function_name.key],
        instruction->as.set_function_name.prefix
    );
}

MalEnv *mal_vm_capture_owner(MalEnv *env, i32 owner_function_index) {
    for (; env != nullptr; env = env->parent) {
        if (mal_env_is_single_owner(env)) {
            MalEnv *owner = mal_env_untag_single_owner(env);
            return owner->function_index == owner_function_index ? owner : nullptr;
        }
        if (env->function_index == MAL_ENV_CAPTURE_VALUES) return nullptr;
        if (env->function_index == owner_function_index) return env;
        if (env->function_index == MAL_ENV_CAPTURE_VECTOR) {
            const i32 *owners = mal_env_capture_layout(env);
            i32 low = 0, high = env->slot_count;
            while (low < high) {
                i32 mid = low + (high - low) / 2;
                if (owners[mid] < owner_function_index) low = mid + 1;
                else high = mid;
            }
            return low < env->slot_count && owners[low] == owner_function_index
                ? mal_env_capture_scopes(env)[low] : nullptr;
        }
    }
    return nullptr;
}

MalValue mal_vm_load_captured_slow(MalEnv *env, i32 owner_function_index, i32 index) {
    MalValue value;
    return mal_vm_capture_value(env, owner_function_index, index, &value)
        ? value : mal_value_new_undefined();
}

void mal_op_load_captured(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.load_captured.dst] = mal_vm_load_captured(
        callable->env,
        instruction->as.load_captured.owner_function_index,
        instruction->as.load_captured.index
    );
}

void mal_op_guard_function_index(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.guard_function_index.dst] = mal_value_new_boolean(
        mal_vm_callee_has_index(
            callable->vm,
            callable->registers[instruction->as.guard_function_index.callee],
            instruction->as.guard_function_index.function_index
        )
    );
}

void mal_op_guard_base_constructor_layout(
    MalCallable *callable, const MalInstruction *instruction
) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.guard_base_constructor_layout.data_offset);
    callable->registers[instruction->as.guard_base_constructor_layout.dst] =
        mal_value_new_boolean(mal_vm_guard_base_constructor_layout(
            callable->vm,
            callable->registers[instruction->as.guard_base_constructor_layout.callee],
            instruction->as.guard_base_constructor_layout.function_index,
            data[0], &data[4], data[2], data[3],
            mal_vm_property_ic_at(callable, data[1])));
}

void mal_op_store_captured(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_store_captured(
        callable->env,
        instruction->as.store_captured.owner_function_index,
        instruction->as.store_captured.index,
        callable->registers[instruction->as.store_captured.src]
    );
}

// Enter a per-iteration loop scope: a fresh env whose parent is the current env,
// tagged with the synthetic scope id, becomes the activation's capture env.
void mal_op_env_push(MalCallable *callable, const MalInstruction *instruction) {
    callable->env = mal_env_new(
        callable->vm, callable->env, instruction->as.env_scope.scope_id, instruction->as.env_scope.slot_count
    );
}

// Copy the loop bindings forward into a fresh sibling env (same parent as the
// current scope env), per CreatePerIterationEnvironment. The old env stays alive
// for any closures that captured it this iteration.
void mal_op_env_copy(MalCallable *callable, const MalInstruction *instruction) {
    MalEnv *old = callable->env;
    i32 slot_count = instruction->as.env_scope.slot_count;
    MalEnv *fresh = mal_env_new(callable->vm, old->parent, instruction->as.env_scope.scope_id, slot_count);
    for (i32 i = 0; i < slot_count; i++) {
        mal_env_slot_store(fresh, i, mal_env_slot_load(old, i));
    }
    callable->env = fresh;
}

// Leave the loop scope: restore the enclosing env.
void mal_op_env_pop(MalCallable *callable) {
    callable->env = callable->env->parent;
}

void mal_op_env_restore(MalCallable *callable, const MalInstruction *instruction) {
    callable->env = mal_vm_env_restored(callable->registers[instruction->as.env_restore.src]);
}

MalValue mal_create_arguments_object(
    MalVm *vm, const MalValue *args, i32 arg_count, MalValue callee, MalEnv *env,
    i32 owner_function_index, bool mapped, i32 mapped_argument_count,
    const i32 *mapped_argument_slots
) {
    MAL_PERF_COUNT(arguments_objects);
    // Sloppy eval can prepend its persistent object scope before arguments are
    // materialized; the parameter map must retain the activation's own cells.
    MalEnv *parameter_env = mapped && mapped_argument_count > 0
        ? mal_vm_capture_owner(env, owner_function_index) : nullptr;
    MalArgumentsObject *arguments = mal_arguments_object_new(vm, parameter_env,
        mapped_argument_slots, mapped ? mapped_argument_count : 0, args, arg_count, mapped, callee);
    return mal_value_from_object(&arguments->object);
}

void mal_op_create_arguments_object(MalCallable *callable, const MalInstruction *instruction) {
    if (!mal_value_is_undefined(callable->arguments_object)) {
        callable->registers[instruction->as.create_arguments_object.dst] = callable->arguments_object;
        return;
    }

    callable->arguments_object = mal_create_arguments_object(
        callable->vm, callable->arguments, callable->argument_count,
        callable->callee, callable->env, callable->function_index,
        callable->function->mapped_arguments,
        callable->function->mapped_argument_count,
        callable->function->mapped_argument_slots
    );
    callable->registers[instruction->as.create_arguments_object.dst] = callable->arguments_object;
}

void mal_op_load_argument_count(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.load_argument_count.dst] =
        mal_value_from_i32(callable->argument_count);
}

void mal_op_load_argument(MalCallable *callable, const MalInstruction *instruction) {
    i32 index = instruction->as.load_argument.index;
    callable->registers[instruction->as.load_argument.dst] = index >= 0 && index < callable->argument_count
        ? callable->arguments[index]
        : mal_value_new_undefined();
}

void mal_op_load_static_argument(MalCallable *callable, const MalInstruction *instruction) {
    i32 index = instruction->as.load_static_argument.index;
    i32 direct = instruction->as.load_static_argument.direct;
    MalValue fallback = callable->registers[instruction->as.load_static_argument.fallback];
    if (index < callable->argument_count) {
        callable->registers[instruction->as.load_static_argument.dst] = direct >= 0
            ? callable->registers[direct]
            : callable->arguments[index];
        return;
    }

    if (mal_value_is_undefined(fallback)) {
        if (mal_vm_static_argument_absent(callable->arguments_object)) {
            callable->registers[instruction->as.load_static_argument.dst] =
                mal_value_new_undefined();
            return;
        }
        if (mal_value_is_undefined(callable->arguments_object)) {
            callable->arguments_object = mal_create_arguments_object(
                callable->vm, callable->arguments, callable->argument_count,
                callable->callee, callable->env, callable->function_index,
                callable->function->mapped_arguments,
                callable->function->mapped_argument_count,
                callable->function->mapped_argument_slots
            );
        }
        fallback = callable->arguments_object;
    }
    callable->registers[instruction->as.load_static_argument.fallback] = fallback;
    callable->registers[instruction->as.load_static_argument.dst] = mal_vm_op_load_property(
        callable->vm, fallback, mal_value_from_i32(index)
    );
}

void mal_op_load_this(MalCallable *callable, const MalInstruction *instruction) {
    // GetThisBinding: `this` in a derived constructor is in a TDZ until super()
    // binds it. Reading it (directly, or as the receiver of a super property
    // reference) before then is a ReferenceError.
    if (mal_value_is_empty(callable->this_value)) {
        mal_vm_throw_error(callable->vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE,
            "Must call super constructor in derived class before accessing 'this'");
        return;
    }
    callable->registers[instruction->as.load_this.dst] = callable->this_value;
}

void mal_op_load_new_target(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.load_new_target.dst] = callable->new_target;
}

void mal_op_load_callee(MalCallable *callable, const MalInstruction *instruction) {
    // The executing function is independent of a constructor's new.target.
    callable->registers[instruction->as.load_callee.dst] = callable->callee;
}

/**
 * A bound function's combined arguments aren't the region the caller marshaled
 * at `base`, so replace that region with them in place — restoring the calling
 * convention (args are the top arg_count slots) before the frame is pushed.
 * Leaves a pending RangeError (and the stack reset to base) on overflow.
 */
static void mal_vm_remarshal_bound_args(MalVm *vm, i32 base, const MalBoundResolution *resolution) {
    if (!resolution->args_merged) {
        return;
    }

    vm->value_stack_size = base;
    if (base + resolution->arg_count > vm->value_stack_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return;
    }
    for (i32 i = 0; i < resolution->arg_count; i++) {
        vm->value_stack[base + i] = resolution->args[i];
    }
    vm->value_stack_size = base + resolution->arg_count;
}

static MalInterpCallCacheEntry *mal_vm_interp_call_cache_entry(
    MalVm *vm, i32 caller_function_index, i32 call_ip
) {
    if (vm->interp_call_cache == nullptr) {
        vm->interp_call_cache = calloc(
            (usize) MAL_INTERP_CALL_CACHE_SIZE,
            sizeof(MalInterpCallCacheEntry));
        MAL_PERF_COUNT(interp_call_cache_allocations);
    }
    u32 hash = (u32) caller_function_index * 2654435761u ^ (u32) call_ip;
    hash ^= hash >> 16;
    return &vm->interp_call_cache[hash & (MAL_INTERP_CALL_CACHE_SIZE - 1u)];
}

static bool mal_vm_try_interp_call_targets(
    MalVm *vm, i32 exact_function_index,
    const i32 *guarded_function_indices, i32 guarded_function_count, MalValue callee,
    MalValue this_value, i32 base, i32 argument_count, i32 dst
) {
    MalFunctionObject *function_object = mal_value_to_function_object(callee);
    i32 actual_function_index = mal_function_object_function_index(function_object);
    i32 expected_function_index = -1;
    if (exact_function_index == actual_function_index) {
        expected_function_index = exact_function_index;
    } else {
        for (i32 i = 0; i < guarded_function_count; i++) {
            if (guarded_function_indices[i] == actual_function_index) {
                expected_function_index = actual_function_index;
                break;
            }
        }
    }
    if (expected_function_index < 0 ||
        expected_function_index >= vm->runtime_image->function_count) {
        return false;
    }

    const MalFunction *function = mal_vm_function(vm, expected_function_index);
    if (function->compiled != nullptr || function->is_class_constructor) {
        i32 caller_frame_index = vm->frame_count - 1;
        MalCompletion completion = mal_vm_call_exact_script(
            vm, expected_function_index, callee, this_value,
            &vm->value_stack[base], argument_count);
        if (completion.kind == MAL_COMPLETION_NORMAL) {
            vm->frames[caller_frame_index].registers[dst] = completion.value;
        }
        vm->value_stack_size = base;
        return true;
    }

#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
    if (mal_vm_push_function_frame(
            vm, expected_function_index,
            mal_value_to_function_object(callee)->creation_env, this_value,
            argument_count, dst, vm->frame_count - 1)) {
        vm->frames[vm->frame_count - 1].callee = callee;
    } else {
        vm->value_stack_size = base;
#if MAL_REALMS
        mal_vm_realm_switch_to(vm, saved_realm);
#endif
    }
    return true;
}

static bool mal_vm_try_interp_construct_exact(
    MalVm *vm, i32 expected_function_index, MalValue callee,
    i32 base, i32 argument_count, i32 dst
) {
    if (expected_function_index < 0 ||
        expected_function_index >= vm->runtime_image->function_count ||
        !mal_value_is_function_object(callee)) {
        return false;
    }
    MalFunctionObject *function_object = mal_value_to_function_object(callee);
    if (mal_function_object_function_index(function_object) != expected_function_index) {
        return false;
    }
    const MalFunction *function = mal_vm_function(vm, expected_function_index);
    if (function->compiled != nullptr) {
        i32 caller_frame_index = vm->frame_count - 1;
        MalCompletion completion = mal_vm_construct_direct(
            vm, expected_function_index, callee,
            &vm->value_stack[base], argument_count);
        if (completion.kind == MAL_COMPLETION_NORMAL) {
            vm->frames[caller_frame_index].registers[dst] = completion.value;
        }
        vm->value_stack_size = base;
        return true;
    }
    if (function->kind != MAL_FUNCTION_KIND_NORMAL || !function->has_prototype) {
        return false;
    }

#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
    MalValue this_value;
    if (function->is_derived_constructor) {
        this_value = mal_value_new_empty();
    } else {
        MalObject *prototype;
        if (!mal_vm_get_prototype_from_constructor(
                vm, callee, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
            vm->value_stack_size = base;
#if MAL_REALMS
            mal_vm_realm_switch_to(vm, saved_realm);
#endif
            return true;
        }
        this_value = mal_value_from_ordinary_object(mal_object_new_reserved(
            &vm->heap, prototype,
            mal_vm_construct_receiver_reserve(
                &function_object->construct_slack, function->constructor_slot_reserve)));
    }

    if (mal_vm_push_function_frame(
            vm, expected_function_index,
            mal_value_to_function_object(callee)->creation_env, this_value,
            argument_count, dst, vm->frame_count - 1)) {
        MalVmFrame *frame = &vm->frames[vm->frame_count - 1];
        frame->is_construct = true;
        frame->callee = callee;
        frame->new_target = callee;
    } else {
        vm->value_stack_size = base;
#if MAL_REALMS
        mal_vm_realm_switch_to(vm, saved_realm);
#endif
    }
    return true;
}

MalPropertyStubEntry *mal_vm_property_stub_cache(MalVm *vm) {
    if (vm->property_stub == nullptr) {
        vm->property_stub = calloc(
            (usize) MAL_STUB_CACHE_SIZE, sizeof(MalPropertyStubEntry));
        MAL_PERF_COUNT(property_stub_cache_allocations);
    }
    return vm->property_stub;
}

MalInlineCache *mal_vm_inherited_property_stub_cache(MalVm *vm) {
    if (vm->inherited_property_stub == nullptr) {
        vm->inherited_property_stub = calloc(
            (usize) MAL_INHERITED_STUB_CACHE_ROW_COUNT, sizeof(MalInlineCache));
        if (vm->inherited_property_stub == nullptr) return nullptr;
        MAL_PERF_COUNT(inherited_property_stub_cache_allocations);
        MAL_PERF_ADD(
            inherited_property_stub_cache_bytes,
            (u64) MAL_INHERITED_STUB_CACHE_ROW_COUNT * sizeof(MalInlineCache));
    }
    return vm->inherited_property_stub;
}

/**
 * The intrinsic prototype a receiver's lookup starts at, when everything above its
 * own properties is a builtin chain and it has no own property the key could name.
 * Strings own only `length` and indices, and typed arrays only their elements, which
 * a recorded key never names: it is never a canonical numeric index string.
 */
static i32 mal_vm_builtin_chain_slot(const MalVm *vm, MalValue receiver) {
    if (mal_value_is_string(receiver)) return MAL_INTRINSIC_STRING_PROTOTYPE;
    if (mal_ops_is_number(receiver)) return MAL_INTRINSIC_NUMBER_PROTOTYPE;
    if (mal_value_is_boolean(receiver)) return MAL_INTRINSIC_BOOLEAN_PROTOTYPE;
    MalIntrinsic slot;
    bool typed_array = false;
    if (mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_OBJECT)) {
        slot = MAL_INTRINSIC_ARRAY_PROTOTYPE;
    } else if (mal_value_is_heap_type(receiver, MAL_HEAP_ITERATOR_OBJECT)) {
        const MalIteratorObject *iterator = (const MalIteratorObject *) mal_value_to_heap(receiver);
        slot = mal_vm_iterator_prototype_slot(iterator->kind);
    } else if (mal_value_is_typed_array_object(receiver)) {
        const MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
        slot = (MalIntrinsic) (MAL_INTRINSIC_TYPED_ARRAY_KIND_PROTOTYPE_BASE + array->kind);
        typed_array = true;
    } else {
        return -1;
    }
    const MalObject *object = (const MalObject *) mal_value_to_heap(receiver);
    MalObject *prototype = mal_object_prototype(object);
    if (object->shape->inline_count != 0 || mal_object_overflow(object) != nullptr ||
        prototype == nullptr) {
        return -1;
    }
    MalValue prototype_value = mal_value_from_object(prototype);
    // A Buffer is a Uint8Array whose chain starts at Buffer.prototype.
    if (typed_array && prototype_value == vm->intrinsics[MAL_INTRINSIC_NODE_BUFFER_PROTOTYPE]) {
        slot = MAL_INTRINSIC_NODE_BUFFER_PROTOTYPE;
    }
    return prototype_value == vm->intrinsics[slot] ? slot : -1;
}

static inline u32 mal_vm_builtin_missing_hash(i32 slot, MalValue key) {
    u64 bits = (u64) key ^ ((u64) (u32) slot * 0x9E3779B97F4A7C15ULL);
    return (u32) ((bits ^ (bits >> 29)) >> 4) & (MAL_BUILTIN_MISSING_ROW_COUNT - 1);
}

bool mal_vm_builtin_chain_missing(const MalVm *vm, MalValue receiver, MalValue key) {
    if (vm->builtin_missing_rows == nullptr) return false;
    i32 slot = mal_vm_builtin_chain_slot(vm, receiver);
    if (slot < 0) return false;
    const MalBuiltinMissingRow *row =
        &vm->builtin_missing_rows[mal_vm_builtin_missing_hash(slot, key)];
    return row->key == key && row->prototype == vm->intrinsics[slot] &&
        row->watched_epoch == vm->semantic_epochs.watched_objects;
}

void mal_vm_builtin_chain_note_missing(MalVm *vm, MalValue receiver, MalValue key) {
    if (!mal_vm_epoch_row_fillable(vm->semantic_epochs.watched_objects) ||
        !mal_ic_key_is_stable_string(key)) {
        return;
    }
    i32 slot = mal_vm_builtin_chain_slot(vm, receiver);
    if (slot < 0) return;
    MalKey query = {.kind = MAL_KEY_STRING, .value = key};
    MalString *name = mal_value_to_string(key);
    if (mal_array_key_is_length(query) || mal_vm_string_is_canonical_numeric_index(vm, name)) {
        return;
    }
    // Every object on the chain is watched, so any later change to it, including a
    // reparent, advances the epoch the row records.
    for (const MalObject *prototype = mal_value_to_object(vm->intrinsics[slot]);
         prototype != nullptr; prototype = mal_object_prototype(prototype)) {
        if (!prototype->watched_method_proto || mal_object_get_own(prototype, query).present) {
            return;
        }
    }
    if (vm->builtin_missing_rows == nullptr) {
        vm->builtin_missing_rows =
            calloc(MAL_BUILTIN_MISSING_ROW_COUNT, sizeof(MalBuiltinMissingRow));
        if (vm->builtin_missing_rows == nullptr) return;
    }
    MalBuiltinMissingRow *row =
        &vm->builtin_missing_rows[mal_vm_builtin_missing_hash(slot, key)];
    row->key = key;
    row->prototype = vm->intrinsics[slot];
    row->watched_epoch = (u32) vm->semantic_epochs.watched_objects;
}

/**
 * Shared handler for a compiled static-name site's second-level inherited
 * or missing-chain row. The static probes have already rejected the local
 * own/inherited/special handlers. Keeping full chain and table-handle
 * validation here avoids cloning it into every generated property access.
 */
/** Sites whose cached key is their static name, so it can address the shared stub. */
static bool mal_vm_inherited_stub_site(const MalInlineCache *site) {
    switch (site->mode) {
        case MAL_IC_MODE_SHAPE:
            return site->shape != nullptr;
        case MAL_IC_MODE_INHERITED_VALUE:
        case MAL_IC_MODE_INHERITED_SLOT:
        case MAL_IC_MODE_INHERITED_TABLE:
        case MAL_IC_MODE_MISSING:
            return true;
        default:
            return false;
    }
}

static bool mal_vm_inherited_stub_try_load_key(
    const MalVm *vm, MalValue receiver, const MalObject *object, MalValue key, MalValue *out
) {
    const MalInlineCache *stub =
        &vm->inherited_property_stub[mal_inherited_stub_hash(
            object->shape, mal_object_prototype(object), key)];
    return mal_vm_inherited_try_load(vm, receiver, key, stub, out) ||
        mal_vm_inherited_try_load(
            vm, receiver, key, stub + MAL_INHERITED_STUB_CACHE_SET_COUNT, out);
}

bool mal_vm_inherited_stub_try_load_static(
    const MalVm *vm, MalValue receiver, const MalObject *object,
    const MalInlineCache *site, MalValue *out
) {
    if (object == nullptr || vm->inherited_property_stub == nullptr ||
        !mal_vm_inherited_stub_site(site)) {
        return false;
    }
    return mal_vm_inherited_stub_try_load_key(vm, receiver, object, site->key, out);
}

/**
 * The shared stub's row for `key_value` on the object's shape, or null. A computed-key
 * site restarts its row on every new key and never becomes megamorphic, so a key
 * other than the row's probes the stub as well; the row's own key declines at once.
 */
static inline __attribute__((always_inline)) const MalPropertyStubEntry *mal_vm_load_stub_probe(
    const MalPropertyStubEntry *cache, const MalObject *object, MalValue key_value,
    const MalInlineCache *ic
) {
    if (!ic->megamorphic && key_value == ic->key) return nullptr;
    const MalPropertyStubEntry *e = &cache[mal_stub_hash(object->shape, key_value)];
    return e->shape == object->shape && e->key == key_value ? e : nullptr;
}

static __attribute__((noinline)) MalValue mal_vm_load_stub_adopt(
    MalInlineCache *ic, const MalObject *object, MalValue key_value, u32 slot
) {
    mal_vm_record_own_slot(ic, object->shape, key_value, slot);
    return mal_object_field_load(object, slot);
}

/**
 * The value of a stub row hit. The row adoption leaves through a tail call, so a caller
 * that returns this needs no frame for the hit.
 */
static inline __attribute__((always_inline)) MalValue mal_vm_load_stub_hit(
    MalInlineCache *ic, const MalObject *object, MalValue key_value, const MalPropertyStubEntry *e
) {
    MAL_PERF_COUNT(ic_load_mega_hits);
    // A computed-key site adopts a key on its second consecutive stub hit, so
    // a site cycling between keys keeps its row while a new phase still
    // moves the row. A real-slot shape row leaves `value` free to remember
    // the candidate; stable keys make the identity comparison ABA-safe.
    if (mal_ic_key_is_stable_string(key_value) &&
        (ic->megamorphic || ic->value == key_value)) {
        return mal_vm_load_stub_adopt(ic, object, key_value, e->slot);
    }
    if (ic->mode == MAL_IC_MODE_SHAPE) ic->value = key_value;
    return mal_object_field_load(object, e->slot);
}

static inline bool mal_vm_load_stub_try(
    MalVm *vm, const MalObject *object, MalValue key_value, MalInlineCache *ic, MalValue *out
) {
    // The row's own key declines before the stub cache is first allocated.
    if (!ic->megamorphic && key_value == ic->key) return false;
    const MalPropertyStubEntry *e =
        mal_vm_load_stub_probe(mal_vm_property_stub_cache(vm), object, key_value, ic);
    if (e == nullptr) return false;
    *out = mal_vm_load_stub_hit(ic, object, key_value, e);
    return true;
}

// Out of line so that a stub hit in `mal_vm_indexed_load_keyed` returns without a frame.
static __attribute__((noinline)) MalValue mal_vm_indexed_load_keyed_full(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
) {
    return mal_vm_indexed_fast_load_full(vm, object_value, key_value, ic);
}

MalValue mal_vm_indexed_load_keyed(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
) {
    if (mal_value_is_heap_type(object_value, MAL_HEAP_ARGUMENTS_OBJECT) &&
        mal_value_is_int32(key_value) && mal_value_to_i32(key_value) >= 0) {
        const MalArgumentsObject *arguments = (const MalArgumentsObject *) mal_value_to_heap(object_value);
        u32 index = (u32) mal_value_to_i32(key_value);
        // Deleting an index or replacing its data descriptor with an accessor
        // severs the map. A live slot therefore supplies the own property's value.
        i32 slot = mal_arguments_object_mapped_slot(arguments, mal_key_index(index));
        if (slot >= 0) return mal_arguments_object_read_parameter(arguments, slot);
        if (index < arguments->dense_count) return arguments->elements[index];
    }
    // Keys cycling through one record miss the site's row on most reads; answer them
    // from the shared stub, which holds only stable names, before the complete load.
    if (vm->property_stub != nullptr && mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT) &&
        mal_ic_key_is_stable_string(key_value)) {
        const MalObject *object = (const MalObject *) mal_value_to_heap(object_value);
        const MalPropertyStubEntry *e =
            mal_vm_load_stub_probe(vm->property_stub, object, key_value, ic);
        if (e != nullptr) return mal_vm_load_stub_hit(ic, object, key_value, e);
    }
    return mal_vm_indexed_load_keyed_full(vm, object_value, key_value, ic);
}

bool mal_vm_array_try_get_absent_index(const MalArrayObject *arr, MalValue *out) {
    if (!arr->dense_deopted && mal_array_elements_protector &&
        mal_array_prototype_object != nullptr &&
        mal_object_prototype(&arr->object) == mal_array_prototype_object) {
        *out = mal_value_new_undefined();
        return true;
    }
    return false;
}

#if defined(__clang__) && !defined(__wasm__) && __has_attribute(musttail)
#define MAL_STATIC_PROBE_TAIL __attribute__((musttail)) return
#else
#define MAL_STATIC_PROBE_TAIL return
#endif

static __attribute__((noinline)) bool mal_vm_object_try_store_static_rows(
    MalObject *object, MalValue value, MalInlineCache *ic
) {
    return mal_vm_object_try_store(object, ic->key, value, ic);
}

static __attribute__((noinline)) bool mal_vm_object_store_transition_append(
    MalObject *object, MalValue value, MalInlineCache *ic
) {
    mal_object_append_shaped_field(object, (MalShape *) ic->poly_shape[0], value);
    MAL_PERF_COUNT(ic_store_transition_hits);
    return true;
}

/*
 * A transition row adds the field a constructor or initializer stores into a fresh
 * receiver, the commonest store that misses the inline overwrite. A receiver that
 * nothing observes structurally, with the slot already allocated and no old-generation
 * barrier to record, takes the row without a frame. A hit that must grow the slots or
 * record a barrier goes straight to the append, and every other store to the general
 * rows; both stay out of line so the leaf needs no frame. Testing the mode here rather
 * than at each site costs polymorphic stores a compare, but keeps the inline probe the
 * same size, which hot compiled functions are laid out around.
 */
bool mal_vm_object_try_store_static_remaining(
    MalObject *object, MalValue value, MalInlineCache *ic
) {
    if (ic->mode == MAL_IC_MODE_TRANSITION && object->shape == ic->shape &&
        object->storage_kind == MAL_OBJECT_COMPACT && object->extensible &&
        !object->is_prototype && !object->watched_method_proto &&
        mal_object_prototype(object) == ic->obj) {
        MalShape *child = (MalShape *) ic->poly_shape[0];
        u32 count = child->inline_count;
        if (count <= object->slot_capacity &&
            !mal_heap_mark_is_old(mal_heap_mark_load(&object->header))) {
            ((MalValue *) mal_object_fields_nonempty(object))[count - 1] = value;
            object->shape = child;
            MAL_PERF_COUNT(ic_store_transition_hits);
            return true;
        }
        MAL_STATIC_PROBE_TAIL mal_vm_object_store_transition_append(object, value, ic);
    }
    MAL_STATIC_PROBE_TAIL mal_vm_object_try_store_static_rows(object, value, ic);
}

void mal_vm_object_store_hit_marking(MalObject *object, MalValue *field, MalValue value) {
    mal_gc_satb_record(*field);
    *field = value;
    mal_gc_card(&object->header, value);
}

void mal_vm_object_slot_store_prototype(MalObject *object) {
    mal_object_note_prototype_mutation(object);
    MAL_PERF_COUNT(prototype_epoch_define_invalidations);
}

void mal_vm_object_store_hit_card(MalObject *object, MalValue value) {
    if (object->header.dirty != MAL_REMEMBERED_FULL &&
        !mal_heap_mark_is_old(mal_heap_mark_load(mal_value_to_heap(value)))) {
        mal_gc_remember(&object->header);
    }
}

static __attribute__((noinline)) MAL_PRESERVE_MOST bool mal_vm_property_try_load_length_static_rows(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out
) {
    if (mal_value_is_heap_type(receiver, MAL_HEAP_ARGUMENTS_OBJECT) &&
        mal_vm_object_try_load_monomorphic(mal_value_to_object(receiver), ic->key, ic, out)) return true;
    return mal_vm_property_try_load_static(vm, receiver, ic, out);
}

static __attribute__((noinline)) MAL_PRESERVE_MOST bool mal_vm_property_try_load_typed_array_length(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out
) {
    if (mal_vm_typed_array_length_try_load(vm, receiver, ic, out, false)) return true;
    return mal_vm_property_try_load_length_static_rows(vm, receiver, ic, out);
}

/*
 * Dispatches by row through tail calls, so a Buffer's or Uint8Array's `length` reaches
 * a leaf that needs no frame: a probe that calls out on a miss makes its function
 * save every register preserve_most promises to keep, before any row runs.
 */
MAL_PRESERVE_MOST bool mal_vm_property_try_load_length_static_remaining(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out
) {
    if (ic->mode == MAL_IC_MODE_TYPED_ARRAY_LENGTH)
        return mal_vm_property_try_load_typed_array_length(vm, receiver, ic, out);
    return mal_vm_property_try_load_length_static_rows(vm, receiver, ic, out);
}

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_rows(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
);

static inline bool mal_vm_builtin_extent_row_holds(
    const MalObject *object, const MalInlineCache *ic
) {
    return object->shape == ic->shape && !mal_object_has_public_overflow(object) &&
        mal_object_prototype(object) == ic->proto_object[0];
}

/**
 * The receiver's current `byteLength` under a held typed-array or ArrayBuffer row, or -1.
 * The result comes back by value: an out-parameter took a stack slot in the
 * preserve_most static probe, whose larger frame every probe entry then paid for.
 */
static inline i64 mal_vm_byte_length_row_read(MalValue receiver, const MalInlineCache *ic) {
    if (ic->mode == MAL_IC_MODE_TYPED_ARRAY_BYTE_LENGTH) {
        if (!mal_value_is_typed_array_object(receiver)) return -1;
        const MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
        if (!mal_vm_builtin_extent_row_holds(&array->object, ic)) return -1;
        return mal_typed_array_object_byte_length(array);
    }
    if (ic->mode == MAL_IC_MODE_ARRAY_BUFFER_BYTE_LENGTH) {
        if (!mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_BUFFER_OBJECT)) return -1;
        const MalArrayBufferObject *buffer =
            (const MalArrayBufferObject *) mal_value_to_heap(receiver);
        // The ArrayBuffer getter rejects a SharedArrayBuffer whatever chain reaches it.
        if (buffer->shared || !mal_vm_builtin_extent_row_holds(&buffer->object, ic)) {
            return -1;
        }
        // Detaching zeroes the length.
        return buffer->byte_length;
    }
    return -1;
}

static bool mal_ic_prototype_epoch_current(const MalInlineCache *ic) {
    u64 epoch = mal_prototype_chain_epoch;
    return epoch != 0 && epoch == mal_ic_unpack_prototype_epoch(ic);
}

/** An exact-chain missing row without registered dependencies also needs the current epoch. */
static inline bool mal_vm_missing_row_needs_epoch(const MalInlineCache *ic) {
    return ic->receiver_type == MAL_IC_MISSING_EXACT_CHAIN && ic->poly_count == 0;
}

/** A missing row's receiver and chain checks, apart from the epoch some rows need. */
static inline __attribute__((always_inline)) bool mal_vm_missing_row_matches(
    const MalObject *object, const MalInlineCache *ic
) {
    const MalShape *shape = object->shape;
    if (shape != ic->shape && shape != ic->alternate_missing_shape &&
        (ic->receiver_type != MAL_IC_MISSING_EXACT_CHAIN ||
         (shape != ic->exact_missing.shapes[0] && shape != ic->exact_missing.shapes[1]))) {
        return false;
    }
    if (mal_object_overflow_may_hold(object, ic->key)) {
        return false;
    }
    if (ic->receiver_type == MAL_IC_MISSING_EXACT_CHAIN) {
        if (mal_object_prototype(object) != ic->exact_missing.prototype) return false;
    } else {
        const MalObject *cursor = object;
        for (u8 depth = 0; depth < ic->poly_count; depth++) {
            cursor = mal_object_prototype(cursor);
            if (cursor == nullptr || cursor->header.type != MAL_HEAP_OBJECT ||
                cursor->shape != ic->poly_shape[depth] ||
                mal_object_has_public_overflow(cursor)) {
                return false;
            }
        }
        if (mal_object_prototype(cursor) != nullptr) {
            return false;
        }
    }
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_missing_row_holds(
    const MalObject *object, const MalInlineCache *ic
) {
    return mal_vm_missing_row_matches(object, ic) &&
        (!mal_vm_missing_row_needs_epoch(ic) || mal_ic_prototype_epoch_current(ic));
}

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_missing_fallback(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    MalValue value;
    if (mal_vm_inherited_stub_try_load_static(vm, receiver, object, ic, &value)) {
        return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
    }
    if (mal_vm_builtin_chain_missing(vm, receiver, ic->key)) {
        MAL_PERF_COUNT(ic_load_builtin_missing_hits);
        return (MalStaticPropertyProbeResult) {.hit = true, .value = MAL_VALUE_UNDEFINED};
    }
    return (MalStaticPropertyProbeResult) {.hit = false, .value = MAL_VALUE_UNDEFINED};
}

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_missing_epoch(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    if (mal_ic_prototype_epoch_current(ic)) {
        MAL_PERF_COUNT(ic_load_missing_hits);
        return (MalStaticPropertyProbeResult) {.hit = true, .value = MAL_VALUE_UNDEFINED};
    }
    MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_missing_fallback(
        vm, receiver, object, ic);
}

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_missing(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    // The epoch is isolate-local, and reading it calls out. A call here would make every
    // entry save and restore the registers preserve_most keeps, so only rows that need
    // the epoch continue to a tier of their own.
    if (object != nullptr && mal_vm_missing_row_matches(object, ic)) {
        if (mal_vm_missing_row_needs_epoch(ic)) {
            MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_missing_epoch(
                vm, receiver, object, ic);
        }
        MAL_PERF_COUNT(ic_load_missing_hits);
        return (MalStaticPropertyProbeResult) {.hit = true, .value = MAL_VALUE_UNDEFINED};
    }
    MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_missing_fallback(
        vm, receiver, object, ic);
}

static _Atomic(MalNativeGetterRead) mal_vm_native_getter_read = nullptr;

void mal_vm_register_native_getter_read(MalNativeGetterRead read) {
    atomic_store_explicit(&mal_vm_native_getter_read, read, memory_order_relaxed);
}

/** A constant getter's slot, which stands for its call. */
static inline bool mal_vm_constant_getter_try_read(MalValue getter, MalValue *out) {
    if (!mal_value_is_native_function_object(getter)) return false;
    const MalNativeFunctionObject *function = mal_value_to_native_function_object(getter);
    if (mal_native_function_object_callback(function) != mal_native_constant_getter) return false;
    MAL_PERF_COUNT(ic_load_constant_getter_reads);
    *out = mal_native_function_object_get_slot(function, function->slot_count - 1);
    return true;
}

/**
 * An inherited accessor can answer inside a noncollecting probe when it has a
 * constant result or a native reader that admits this receiver.
 */
static inline bool mal_vm_getter_row_try_read_leaf(
    MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    MalValue getter;
    return mal_vm_inherited_accessor_row_holds(receiver, ic->key, ic, &getter) &&
        mal_value_is_native_function_object(getter) &&
        (mal_native_function_object_try_getter_leaf(mal_value_to_native_function_object(getter), receiver, out) ||
         mal_vm_constant_getter_try_read(getter, out));
}

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_getter(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    (void) vm, (void) object;
    MalValue value;
    return mal_vm_getter_row_try_read_leaf(receiver, ic, &value)
        ? (MalStaticPropertyProbeResult) {.hit = true, .value = value}
        : (MalStaticPropertyProbeResult) {.hit = false};
}

/**
 * A native getter's result for `receiver` without its call: a constant getter's slot,
 * or the registered reader's answer.
 */
static inline bool mal_vm_native_getter_try_read(
    MalVm *vm, MalValue getter, MalValue receiver, MalValue *out
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_native_function_object(getter)) {
        return false;
    }
    if (mal_native_function_object_try_getter_leaf(mal_value_to_native_function_object(getter), receiver, out))
        return true;
    if (mal_vm_constant_getter_try_read(getter, out)) return true;
    MalNativeGetterRead read =
        atomic_load_explicit(&mal_vm_native_getter_read, memory_order_relaxed);
    return read != nullptr && read(vm, getter, receiver, out);
}

/** A native getter's result for an inherited getter row that still holds for `receiver`. */
static inline bool mal_vm_native_getter_row_try_read(
    MalVm *vm, MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    MalValue getter;
    return ic->mode == MAL_IC_MODE_INHERITED_GETTER &&
        mal_vm_inherited_accessor_row_holds(receiver, ic->key, ic, &getter) &&
        mal_value_is_native_function_object(getter) &&
        mal_vm_native_getter_try_read(vm, getter, receiver, out);
}

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_own_table(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    (void) vm;
    if (object == nullptr && (receiver & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE) {
        object = (const MalObject *) mal_value_to_heap(receiver);
    }
    MalValue value;
    if (object != nullptr && mal_vm_own_table_row_try_load(object, ic, true, &value)) {
        if ((receiver & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE) {
            MAL_PERF_COUNT(ic_load_callable_own_table_hits);
        }
        return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
    }
    return (MalStaticPropertyProbeResult) {.hit = false};
}

/**
 * A callable receiver's own-slot row. Script, native and bound functions keep named own
 * properties in MalObject storage under their shape like plain objects, so a shape or
 * slot-key match reads the same field. Admitting functions in the inline probes would grow
 * every static load site and add a test for every other receiver, so those stay guarded to
 * plain objects and this small tier answers a function before the shared row search and its
 * larger frame. Rows that prove a key absent stay with plain objects: lazily installed
 * function keys such as `prototype` are own properties a function's shape doesn't list yet.
 */
static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_callable(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    const MalObject *callable = (const MalObject *) mal_value_to_heap(receiver);
    MalValue value;
    if (callable->shape == ic->shape) {
        mal_perf_ic_load_mono_hit();
        MAL_PERF_COUNT(ic_load_callable_shape_hits);
        return (MalStaticPropertyProbeResult) {
            .hit = true, .value = mal_object_field_load_shaped(callable, ic->slot)};
    }
    if (mal_vm_object_try_load_slot_key(callable, ic, &value)) {
        MAL_PERF_COUNT(ic_load_callable_shape_hits);
        return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
    }
    MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_rows(vm, receiver, object, ic);
}

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_rows_full(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
);

/**
 * The megamorphic stub probe for sites the frameless tier below declines. A site still
 * keyed by its baked constant maps it to the VM atom the stub rows speak, and a hit
 * records its row through the general update, which also covers rows the rotation
 * cannot hold.
 */
static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_megamorphic_full(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    if (vm->property_stub != nullptr && mal_value_is_string(ic->key)) {
        MalValue key = ic->key;
        const MalString *name = mal_value_to_string(key);
        if (!name->property_atom && name->header.storage == MAL_HEAP_STORAGE_IMMORTAL) {
            MalString *atom = mal_vm_string_constant_atom(vm, name);
            if (atom != nullptr) key = mal_value_from_string(atom);
        }
        const MalPropertyStubEntry *entry =
            &vm->property_stub[mal_stub_hash(object->shape, key)];
        if (entry->shape == object->shape && entry->key == key) {
            MAL_PERF_COUNT(ic_load_mega_hits);
            mal_vm_record_own_slot(ic, object->shape, key, entry->slot);
            return (MalStaticPropertyProbeResult) {
                .hit = true, .value = mal_object_field_load(object, entry->slot)};
        }
    }
    MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_rows_full(vm, receiver, object, ic);
}

/**
 * A megamorphic own-slot site misses its inline rows on most receivers of a record loop.
 * Its polymorphic rows and the shared stub answer them before the mode dispatch and the
 * general row search. Anything that needs a call leaves through a tail call, so a hit
 * spills none of the registers preserve_most makes a calling tier save.
 */
static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_megamorphic(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    MalValue value;
    if (mal_vm_object_try_load_polymorphic(object, ic->key, ic, false, &value)) {
        return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
    }
    const MalPropertyStubEntry *stub = vm->property_stub;
    MalValue key = ic->key;
    const u8 slot = ic->slot;
    if (stub == nullptr || !mal_value_is_string(key) ||
        !mal_value_to_string(key)->property_atom || ic->shape == nullptr || ic->prim_kind != 0 ||
        slot == MAL_IC_VALUE_SLOT) {
        MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_megamorphic_full(
            vm, receiver, object, ic);
    }
    const MalPropertyStubEntry *entry = &stub[mal_stub_hash(object->shape, key)];
    if (entry->shape != object->shape || entry->key != key) {
        MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_rows_full(vm, receiver, object, ic);
    }
    MAL_PERF_COUNT(ic_load_mega_hits);
    if (ic->shape != object->shape) {
        // The polymorphic rows already missed, so the hit only rotates the two inline
        // rows to keep an alternating pair of shapes inline.
        ic->poly_shape[0] = ic->shape;
        mal_ic_set_poly_slot(ic, 0, slot);
        ic->shape = object->shape;
        ic->slot = (u8) entry->slot;
    }
    return (MalStaticPropertyProbeResult) {
        .hit = true, .value = mal_object_field_load(object, entry->slot)};
}

// Keep the same signature so unhandled modes can transfer without a caller frame.
static inline __attribute__((always_inline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_mode(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    const u8 mode = ic->mode;
    if (mode == MAL_IC_MODE_SHAPE && ic->megamorphic && object != nullptr) {
        MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_megamorphic(vm, receiver, object, ic);
    }
    if (mode == MAL_IC_MODE_PRIMITIVE_VALUE) {
        MalValue value;
        if (mal_vm_primitive_value_row_try_load(vm, receiver, ic, &value)) {
            return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
        }
        return (MalStaticPropertyProbeResult) {.hit = false};
    }
    if (mode == MAL_IC_MODE_MISSING) {
        MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_missing(vm, receiver, object, ic);
    }
    if (mode == MAL_IC_MODE_OWN_TABLE) {
        MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_own_table(vm, receiver, object, ic);
    }
    if (mode == MAL_IC_MODE_INHERITED_GETTER) {
        MalValue value;
        if (mal_vm_compact_private_getter_try_load(object, ic, &value)) {
            return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
        }
        // A script getter's call belongs to the miss path, outside this noncollecting probe.
        if (!mal_value_is_native_function_object(ic->value) &&
            (ic->poly_count != 2 ||
             !mal_value_is_native_function_object(mal_ic_accessor_alternate_value(ic)))) {
            return (MalStaticPropertyProbeResult) {.hit = false};
        }
        MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_getter(vm, receiver, object, ic);
    }
    if (mode == MAL_IC_MODE_OWN_GETTER) return (MalStaticPropertyProbeResult) {.hit = false};
    if (mode == MAL_IC_MODE_SHAPE && (receiver & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE) {
        MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_callable(vm, receiver, object, ic);
    }
    MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_rows(vm, receiver, object, ic);
}

// These probes must remain noncollecting while generated callers hold private roots.
__attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_after_own_slot(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    if (__builtin_expect(ic->mode == MAL_IC_MODE_INHERITED_VALUE, 1)) {
        MalValue value;
        // The inline probe passes an ordinary receiver's object, so a row for ordinary
        // receivers skips the type test the general row check repeats.
        bool ordinary_row = object != nullptr && ic->poly_count > 0 &&
            ic->receiver_type == MAL_HEAP_OBJECT;
        if (ordinary_row ? mal_vm_local_inherited_value_try_load_static(object, ic, &value)
                         : mal_vm_inherited_value_row_try_load(vm, receiver, ic, &value)) {
            return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
        }
        MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_rows(vm, receiver, object, ic);
    }
    return mal_vm_property_try_load_static_mode(vm, receiver, object, ic);
}

__attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_remaining(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    return mal_vm_property_try_load_static_mode(vm, receiver, object, ic);
}

// These two row hits need no calls. Leaving misses through a tail call keeps the
// full search's preserve_most register saves off both hit paths.
static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_rows(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    MalValue value;
    if (object != nullptr ? mal_vm_object_try_load_polymorphic(object, ic->key, ic, false, &value)
                          : mal_vm_function_metadata_try_load(receiver, ic, &value)) {
        return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
    }
    // An ordinary shape row has no exotic or watched handler. After its own
    // slots miss, only the shared inherited row can answer a nonmegamorphic site.
    if (object != nullptr && ic->mode == MAL_IC_MODE_SHAPE && !ic->megamorphic) {
        bool hit = mal_vm_inherited_stub_try_load_static(vm, receiver, object, ic, &value);
        return (MalStaticPropertyProbeResult) {.hit = hit, .value = hit ? value : MAL_VALUE_UNDEFINED};
    }
    MAL_STATIC_PROBE_TAIL mal_vm_property_try_load_static_rows_full(vm, receiver, object, ic);
}

#undef MAL_STATIC_PROBE_TAIL

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_rows_full(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    if (object == nullptr && ic->mode == MAL_IC_MODE_SHAPE) {
        MalValue value;
        const MalObject *own = mal_vm_as_own_slot_object(receiver);
        if (own != nullptr &&
            (mal_vm_object_try_load_monomorphic(own, ic->key, ic, &value) ||
             mal_vm_object_try_load_polymorphic(own, ic->key, ic, false, &value))) {
            return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
        }
    }
    // A method site that alternates between classes misses its one row for every class
    // but one; the shared stub holds the others, so try it before the unrelated rows.
    if (object != nullptr && ic->mode == MAL_IC_MODE_INHERITED_VALUE && ic->poly_count > 0 &&
        vm->inherited_property_stub != nullptr) {
        const MalObject *prototype = mal_object_prototype(object);
        const MalInlineCache *stub = &vm->inherited_property_stub[
            mal_inherited_stub_hash(object->shape, prototype, ic->key)];
        if (stub->key == ic->key && stub->mode == MAL_IC_MODE_INHERITED_VALUE &&
            stub->poly_count > 0 && stub->receiver_type == MAL_HEAP_OBJECT &&
            (u8) object->header.type == MAL_HEAP_OBJECT && object->shape == stub->shape &&
            prototype == stub->proto_object[0] && !mal_object_overflow_may_hold(object, ic->key)) {
            mal_perf_ic_load_inherited_hit();
            return (MalStaticPropertyProbeResult) { .hit = true, .value = stub->value };
        }
        const MalInlineCache *second = stub + MAL_INHERITED_STUB_CACHE_SET_COUNT;
        if (second->key == ic->key && second->mode == MAL_IC_MODE_INHERITED_VALUE &&
            second->poly_count > 0 && second->receiver_type == MAL_HEAP_OBJECT &&
            (u8) object->header.type == MAL_HEAP_OBJECT && object->shape == second->shape &&
            prototype == second->proto_object[0] && !mal_object_has_public_overflow(object)) {
            mal_perf_ic_load_inherited_hit();
            return (MalStaticPropertyProbeResult) { .hit = true, .value = second->value };
        }
    }
    // Watched built-ins such as `Math.round` are the hottest rows the inline probe
    // leaves out; they hit by identity once the inline checks miss.
    if (object != nullptr && ic->mode == MAL_IC_MODE_WATCHED_VALUE &&
        object == ic->obj && ic->prim_kind == 0 &&
        mal_vm_watched_row_current(vm, ic->watched_epoch)) {
        MAL_PERF_COUNT(ic_load_watched_hits);
        return (MalStaticPropertyProbeResult) { .hit = true, .value = ic->value };
    }
    if (ic->mode == MAL_IC_MODE_ARRAY_LENGTH &&
        mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_OBJECT)) {
        const MalArrayObject *array = (const MalArrayObject *) mal_value_to_heap(receiver);
        MalValue value = mal_ops_number_value((f64) array->length);
        mal_perf_ic_load_array_length_hit();
        return (MalStaticPropertyProbeResult) { .hit = true, .value = value };
    }
    if (ic->mode == MAL_IC_MODE_TYPED_ARRAY_LENGTH) {
        MalTypedArrayObject *array;
        u32 length;
        if (mal_vm_try_typed_array_length(receiver, ic, &array, &length)) {
            MalValue value = mal_value_from_u32(length);
            mal_perf_ic_load_typed_array_length_hit();
            return (MalStaticPropertyProbeResult) { .hit = true, .value = value };
        }
    }
    if (ic->mode == MAL_IC_MODE_DATA_VIEW_BYTE_LENGTH) {
        u32 length;
        if (mal_vm_admit_data_view_byte_length(vm, receiver, &length)) {
            return (MalStaticPropertyProbeResult) {
                .hit = true, .value = mal_value_from_u32(length)};
        }
    }
    if (ic->mode == MAL_IC_MODE_COLLECTION_SIZE) {
        usize size;
        if (mal_vm_admit_collection_size(vm, receiver, &size)) {
            MAL_PERF_COUNT(ic_load_collection_size_hits);
            return (MalStaticPropertyProbeResult) {
                .hit = true, .value = mal_value_from_i32((i32) size)};
        }
    }
    MalValue value;
    bool hit;
    if (ic->mode == MAL_IC_MODE_INHERITED_VALUE && ic->poly_count > 0 &&
        ic->receiver_type == MAL_HEAP_OBJECT) {
        // A site that alternates between classes keeps one row; the stub holds the others.
        hit = mal_vm_local_inherited_value_try_load_static(object, ic, &value) ||
            mal_vm_inherited_stub_try_load_static(vm, receiver, object, ic, &value);
    } else if (ic->mode == MAL_IC_MODE_INHERITED_VALUE ||
        ic->mode == MAL_IC_MODE_INHERITED_SLOT ||
        ic->mode == MAL_IC_MODE_INHERITED_TABLE ||
        ic->mode == MAL_IC_MODE_MISSING) {
        hit = mal_vm_inherited_try_load_static(vm, receiver, ic, &value) ||
            mal_vm_inherited_stub_try_load_static(vm, receiver, object, ic, &value);
    } else {
        // The byteLength rows test their modes here rather than beside the extent rows
        // above, which every polymorphic inherited-row probe passes through.
        i64 byte_length = mal_vm_byte_length_row_read(receiver, ic);
        if (byte_length >= 0) {
            MAL_PERF_COUNT(ic_load_byte_length_hits);
            return (MalStaticPropertyProbeResult) {
                .hit = true, .value = mal_value_from_u32((u32) byte_length)};
        }
        hit = mal_vm_watched_try_load_static(vm, receiver, ic, &value) ||
            mal_vm_special_try_load_static(vm, receiver, ic, &value) ||
            mal_vm_inherited_stub_try_load_static(vm, receiver, object, ic, &value);
    }
    // A site whose objects fill its row still sees strings and arrays that lack the name.
    if (!hit && mal_vm_inherited_stub_site(ic) &&
        mal_vm_builtin_chain_missing(vm, receiver, ic->key)) {
        MAL_PERF_COUNT(ic_load_builtin_missing_hits);
        return (MalStaticPropertyProbeResult) {.hit = true, .value = mal_value_new_undefined()};
    }
    return (MalStaticPropertyProbeResult) {
        .hit = hit,
        .value = hit ? value : mal_value_new_undefined(),
    };
}

/**
 * Enter a cached plain interpreted function through the same realm/frame seam as
 * the generic dispatcher. No collectable pointer is retained by the cache: the
 * closure environment is read from the exact live callee after the epoch guard.
 */
static bool mal_vm_try_interp_call_cached(
    MalVm *vm, i32 caller_function_index, i32 call_ip, MalValue callee,
    MalValue this_value, i32 base, i32 argument_count, i32 dst
) {
    u32 heap_epoch = vm->heap.epoch;
    MalInterpCallCacheEntry *entry = mal_vm_interp_call_cache_entry(
        vm, caller_function_index, call_ip);
    if (entry->heap_epoch != heap_epoch ||
        entry->caller_function_index != caller_function_index ||
        entry->call_ip != call_ip || entry->callee != callee ||
        entry->callee_function_index < 0) {
        return false;
    }

    // Fill admits only an ordinary direct interpreted function. Exact identity in
    // the same epoch means this is still that live function object and its index is
    // immutable.
    i32 function_index = entry->callee_function_index;
    MalFunctionObject *function_object = mal_value_to_function_object(callee);

#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
    if (mal_vm_push_function_frame(
            vm, function_index, function_object->creation_env, this_value,
            argument_count, dst, vm->frame_count - 1)) {
        vm->frames[vm->frame_count - 1].callee = callee;
    } else {
        vm->value_stack_size = base;
#if MAL_REALMS
        mal_vm_realm_switch_to(vm, saved_realm);
#endif
    }
    return true;
}

static void mal_vm_fill_interp_call_cache(
    MalVm *vm, i32 caller_function_index, i32 call_ip, MalValue callee
) {
    if (!mal_value_is_function_object(callee)) {
        return;
    }
    i32 function_index = mal_function_object_function_index(mal_value_to_function_object(callee));
    if (function_index < 0 || function_index >= vm->runtime_image->function_count ||
        mal_vm_function(vm, function_index)->compiled != nullptr ||
        mal_vm_function(vm, function_index)->is_class_constructor) {
        return;
    }

    u32 heap_epoch = vm->heap.epoch;
    MalInterpCallCacheEntry *entry = mal_vm_interp_call_cache_entry(
        vm, caller_function_index, call_ip);
    *entry = (MalInterpCallCacheEntry) {
        .callee = callee,
        .caller_function_index = caller_function_index,
        .call_ip = call_ip,
        .callee_function_index = function_index,
        .heap_epoch = heap_epoch,
    };
}

/**
 * Invoke a native function for an interpreted call whose arguments start at `base`
 * on the value stack, storing its result in the caller frame's `dst` register.
 */
static void mal_vm_call_native_into(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count,
    i32 base, i32 dst
) {
    MalNativeFunctionObject *native_function = mal_value_to_native_function_object(callee);
    MAL_PROFILE_NATIVE_CALL(vm, native_function);
    MalNativeFunctionCallback callback = mal_native_function_object_callback(native_function);
    // The callback may push frames and realloc the frame array, which
    // invalidates any frame pointers. Snapshot what we need and
    // re-resolve the frame afterwards.
    i32 caller_frame_index = vm->frame_count - 1;
    // A native builtin holds MalValue scratch in C locals the root scan
    // cannot see, and many re-enter JS for callbacks; count it as a live C
    // frame so a safepoint inside it does not collect (see gc_native_frames).
    // The receiver/args/new.target are rooted so a builtin that lifts that
    // suppression itself cannot lose them to a collection.
    MalCalleeRoots ncr;
    mal_gc_callee_roots_begin(vm, &ncr, this_value, mal_value_new_undefined(), callee, args, arg_count);
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
    vm->gc_native_frames++;
    MalValue result = callback(vm, this_value, args, arg_count, mal_value_new_undefined(), callee);
    vm->gc_native_frames--;
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    mal_gc_callee_roots_end(vm, &ncr);
    vm->frames[caller_frame_index].registers[dst] = result;
    vm->value_stack_size = base;
}

/**
 * Shared call dispatch: bound resolution, then script frame push or native
 * invocation. The arguments occupy the top `argument_count` value-stack slots
 * starting at `base`. The result register lives on the frame that was current
 * when the dispatch started.
 */
static void mal_vm_call_dispatch(MalVm *vm, MalValue callee, MalValue this_value, i32 base, i32 argument_count, i32 dst) {
    // A callable proxy routes [[Call]] through its apply trap. Snapshot the
    // caller frame by index — the trap may relocate the frame array.
    if (mal_value_is_proxy_object(callee)) {
        i32 caller_frame_index = vm->frame_count - 1;
        MalCompletion completion = mal_proxy_traps.apply(vm, mal_value_to_proxy_object(callee), this_value, &vm->value_stack[base], argument_count);
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            vm->completion = completion;
        } else {
            vm->frames[caller_frame_index].registers[dst] = completion.value;
        }
        vm->value_stack_size = base;
        return;
    }

    MalValue inline_args[MAL_BOUND_INLINE_ARGS];
    MalBoundResolution resolution = mal_bound_function_object_resolve(
        callee, this_value, &vm->value_stack[base], argument_count, true,
        inline_args, countof(inline_args));

    // A bound function's target can be a callable proxy, which only its apply trap calls.
    if (mal_value_is_proxy_object(resolution.callee)) {
        i32 caller_frame_index = vm->frame_count - 1;
        MalCompletion completion = mal_proxy_traps.apply(
            vm, mal_value_to_proxy_object(resolution.callee), resolution.this_value,
            resolution.args, resolution.arg_count);
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            vm->completion = completion;
        } else {
            vm->frames[caller_frame_index].registers[dst] = completion.value;
        }
        vm->value_stack_size = base;
        free(resolution.owned_args);
        return;
    }

    if (mal_value_is_function_object(resolution.callee)) {
        mal_vm_remarshal_bound_args(vm, base, &resolution);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            i32 function_index = mal_function_object_function_index(mal_value_to_function_object(resolution.callee));
            const MalFunction *function = mal_vm_function(vm, function_index);
            MalEnv *env = mal_value_to_function_object(resolution.callee)->creation_env;

#if MAL_REALMS
            // Enter the callee's realm for the body. The compiled arm restores before
            // returning to the caller frame; the interpreted arm keeps it entered and
            // lets the shared loop restore the caller's realm when the pushed frame
            // (stamped with this realm) returns or unwinds.
            MalRealm *saved_realm = vm->current_realm;
            mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, resolution.callee));
#endif
            if (!mal_vm_require_ordinary_call_target(vm, function)) {
                vm->value_stack_size = base;
#if MAL_REALMS
                mal_vm_realm_switch_to(vm, saved_realm);
#endif
            } else if (function->compiled != nullptr) {
                // Native-backend function: invoke directly, no bytecode frame.
                // The C stack, not the value stack, bounds this recursion.
                i32 caller_frame_index = vm->frame_count - 1;
                MalValue this_value = mal_vm_callee_this(vm, function, resolution.this_value);
                MalValue result = function->compiled(vm, this_value, &vm->value_stack[base], resolution.arg_count, mal_value_new_undefined(), env, resolution.callee, nullptr);
                vm->frames[caller_frame_index].registers[dst] = result;
                vm->value_stack_size = base;
#if MAL_REALMS
                mal_vm_realm_switch_to(vm, saved_realm);
#endif
            } else if (mal_vm_push_function_frame(vm, function_index, env, resolution.this_value, resolution.arg_count, dst, vm->frame_count - 1)) {
                vm->frames[vm->frame_count - 1].callee = resolution.callee;
            } else {
                vm->value_stack_size = base;
#if MAL_REALMS
                mal_vm_realm_switch_to(vm, saved_realm);
#endif
            }
        }
    } else if (mal_value_is_native_function_object(resolution.callee)) {
        mal_vm_call_native_into(
            vm, resolution.callee, resolution.this_value, resolution.args,
            resolution.arg_count, base, dst);
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a function");
        vm->value_stack_size = base;
    }

    free(resolution.owned_args);
}

/**
 * Shared construct dispatch, mirroring mal_vm_call_dispatch.
 */
static void mal_vm_construct_dispatch(MalVm *vm, MalValue callee, i32 base, i32 argument_count, i32 dst) {
    // A constructable proxy routes [[Construct]] through its construct trap, with
    // newTarget = the proxy itself (the spec forwards the proxy as new.target).
    if (mal_value_is_proxy_object(callee)) {
        i32 caller_frame_index = vm->frame_count - 1;
        MalCompletion completion = mal_proxy_traps.construct(vm, mal_value_to_proxy_object(callee), &vm->value_stack[base], argument_count, callee);
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            vm->completion = completion;
        } else {
            vm->frames[caller_frame_index].registers[dst] = completion.value;
        }
        vm->value_stack_size = base;
        return;
    }

    // The bound this is ignored when constructing.
    MalValue inline_args[MAL_BOUND_INLINE_ARGS];
    MalBoundResolution resolution = mal_bound_function_object_resolve(
        callee, mal_value_new_undefined(), &vm->value_stack[base], argument_count,
        false, inline_args, countof(inline_args));

    if (mal_value_is_proxy_object(resolution.callee)) {
        i32 caller_frame_index = vm->frame_count - 1;
        MalCalleeRoots roots;
        mal_gc_callee_roots_begin(vm, &roots, MAL_VALUE_UNDEFINED, resolution.callee,
            resolution.callee, resolution.args, resolution.arg_count);
        MalCompletion completion = mal_proxy_traps.construct(vm,
            mal_value_to_proxy_object(resolution.callee), resolution.args,
            resolution.arg_count, resolution.callee);
        mal_gc_callee_roots_end(vm, &roots);
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            vm->completion = completion;
        } else {
            vm->frames[caller_frame_index].registers[dst] = completion.value;
        }
        vm->value_stack_size = base;
    } else if (mal_value_is_function_object(resolution.callee)) {
        i32 callee_index = mal_function_object_function_index(mal_value_to_function_object(resolution.callee));
        const MalFunction *callee_fn = mal_vm_function(vm, callee_index);
        if (callee_fn->kind != MAL_FUNCTION_KIND_NORMAL || !callee_fn->has_prototype) {
            // Not a constructor: generators/async (non-normal kind) and, among
            // normal-kind functions, methods/getters/setters/arrows (no prototype).
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a constructor");
            vm->value_stack_size = base;
            free(resolution.owned_args);
            return;
        }

        mal_vm_remarshal_bound_args(vm, base, &resolution);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            free(resolution.owned_args);
            return;
        }

        const MalFunction *function = mal_vm_function(vm, callee_index);

#if MAL_REALMS
        // Enter the constructor's realm BEFORE allocating the default `this`, so a
        // base constructor's instance is built from the constructor realm's
        // %Object.prototype%. The compiled arm restores before returning; the
        // interpreted arm keeps it entered and lets the shared loop restore the
        // caller's realm when the pushed construct frame returns or unwinds. Bound
        // resolution and remarshaling above ran in the caller realm.
        MalRealm *saved_realm = vm->current_realm;
        mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, resolution.callee));
#endif

        // A derived constructor's `this` is uninitialized (the EMPTY sentinel)
        // until super() binds it; a base constructor gets `this` created from the
        // callee's prototype property (OrdinaryCreateFromConstructor).
        MalValue this_value;
        if (function->is_derived_constructor) {
            this_value = mal_value_new_empty();
        } else {
            MalObject *prototype;
            if (!mal_vm_get_prototype_from_constructor(
                    vm, resolution.callee, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
                vm->value_stack_size = base;
#if MAL_REALMS
                mal_vm_realm_switch_to(vm, saved_realm);
#endif
                free(resolution.owned_args);
                return;
            }
            this_value = mal_value_from_ordinary_object(mal_object_new_reserved(
                &vm->heap, prototype,
                mal_vm_construct_receiver_reserve(
                    &mal_value_to_function_object(resolution.callee)->construct_slack,
                    function->constructor_slot_reserve)));
        }
        MalEnv *env = mal_value_to_function_object(resolution.callee)->creation_env;

        if (function->compiled != nullptr) {
            // Native-backend constructor: invoke directly with the allocated
            // `this` and new_target = the constructor. A promoted-param guard that
            // bails reaches mal_vm_interpret_function, which re-runs as a construct
            // because new_target is an object.
            i32 caller_frame_index = vm->frame_count - 1;
            // The instance exists only as this_value until the body stores it,
            // so root it (plus new.target/args) for the call: a collection
            // inside the constructor would otherwise sweep it.
            MalCalleeRoots ncr;
            mal_gc_callee_roots_begin(vm, &ncr, this_value, resolution.callee,
                                      resolution.callee, &vm->value_stack[base], resolution.arg_count);
            MalValue result = function->compiled(vm, this_value, &vm->value_stack[base], resolution.arg_count, resolution.callee, env, resolution.callee, nullptr);
            mal_gc_callee_roots_end(vm, &ncr);
#if MAL_REALMS
            mal_vm_realm_switch_to(vm, saved_realm);
#endif
            if (vm->completion.kind != MAL_COMPLETION_THROW &&
                function->is_derived_constructor)
                (void) mal_vm_check_derived_construct_result(vm, result);
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                MalValue instance = mal_vm_compiled_construct_result(result, this_value);
                mal_vm_construct_learn_receiver(
                    &mal_value_to_function_object(resolution.callee)->construct_slack,
                    this_value, instance);
                vm->frames[caller_frame_index].registers[dst] = instance;
            }
            vm->value_stack_size = base;
        } else if (mal_vm_push_function_frame(vm, callee_index, env, this_value, resolution.arg_count, dst, vm->frame_count - 1)) {
            vm->frames[vm->frame_count - 1].is_construct = true;
            vm->frames[vm->frame_count - 1].callee = resolution.callee;
            // new.target is the constructor being invoked through `new`.
            vm->frames[vm->frame_count - 1].new_target = resolution.callee;
            // Realm stays entered: the pushed construct frame is stamped with it and
            // the shared loop restores the caller's realm when it returns/unwinds.
        } else {
            vm->value_stack_size = base;
#if MAL_REALMS
            mal_vm_realm_switch_to(vm, saved_realm);
#endif
        }
    } else if (mal_value_is_native_function_object(resolution.callee)) {
        // Native constructors allocate their own this; new_target carries the
        // construct-ness signal. A native that does not implement [[Construct]]
        // (a prototype method, accessor, parseInt, …) is not new-able.
        if (!mal_native_function_object_is_constructor(mal_value_to_native_function_object(resolution.callee))) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a constructor");
            vm->value_stack_size = base;
            free(resolution.owned_args);
            return;
        }
        MalNativeFunctionObject *native_function =
            mal_value_to_native_function_object(resolution.callee);
        MAL_PROFILE_NATIVE_CALL(vm, native_function);
        MalNativeFunctionCallback callback =
            mal_native_function_object_callback(native_function);
        i32 caller_frame_index = vm->frame_count - 1;
        MalCalleeRoots ncr;
        mal_gc_callee_roots_begin(vm, &ncr, mal_value_new_undefined(), resolution.callee,
                                  resolution.callee, resolution.args, resolution.arg_count);
#if MAL_REALMS
        // Native constructors allocate their own instance; enter their realm so those
        // default allocations come from it, and restore after.
        MalRealm *saved_realm = vm->current_realm;
        mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, resolution.callee));
#endif
        vm->gc_native_frames++;
        MalValue result = callback(vm, mal_value_new_undefined(), resolution.args, resolution.arg_count, resolution.callee, resolution.callee);
        vm->gc_native_frames--;
#if MAL_REALMS
        mal_vm_realm_switch_to(vm, saved_realm);
#endif
        mal_gc_callee_roots_end(vm, &ncr);
        vm->frames[caller_frame_index].registers[dst] = result;
        vm->value_stack_size = base;
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a constructor");
        vm->value_stack_size = base;
    }

    free(resolution.owned_args);
}

/**
 * Marshal a spread-call array's elements onto the top of the value stack,
 * returning their count (the new top region for the call to adopt). Returns -1
 * with a pending RangeError on overflow.
 */
static i32 mal_vm_marshal_spread(MalVm *vm, MalValue array_value) {
    if (!mal_value_is_array_object(array_value)) {
        return 0;
    }

    u32 length = mal_array_object_length(mal_value_to_array_object(array_value));
    if (vm->value_stack_size + (i32) length > vm->value_stack_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return -1;
    }

    i32 base = vm->value_stack_size;
    for (u32 i = 0; i < length; i++) {
        MalValue element = mal_value_new_undefined();
        mal_builtin_array_try_get(vm, array_value, i, &element);
        vm->value_stack[base + (i32) i] = element;
    }
    vm->value_stack_size = base + (i32) length;
    return (i32) length;
}

/** Copy the built-in values iterator's elements while every Get is free of user code. */
static bool mal_vm_try_marshal_dense_array(
    MalVm *vm, MalArrayObject *array,
    MalIteratorObject *iterator, i32 *count_out) {
    u32 length = array->length;
    i32 base = vm->value_stack_size;
    if (length > (u32) (vm->value_stack_capacity - base) ||
        (iterator != nullptr && (iterator->done || iterator->index != 0))) return false;

    MalValue *destination = &vm->value_stack[base];
    if (array->elements != nullptr && array->dense_count >= length && !array->dense_maybe_holey) {
        memcpy(destination, array->elements, (usize) length * sizeof(MalValue));
    } else if (length != 0) {
        MalValue absent;
        if (!mal_vm_array_try_get_absent_index(array, &absent)) return false;
        for (u32 i = 0; i < length; i++) {
            if (!mal_array_object_dense_get(array, i, &destination[i])) destination[i] = absent;
        }
    }
    vm->value_stack_size = base + (i32) length;
    if (iterator != nullptr) {
        iterator->index = length;
        iterator->done = true;
    }
    *count_out = (i32) length;
    return true;
}

/*
 * An Array with the intrinsic prototype and no own @@iterator spreads through the
 * intact ArrayIterator protocol, which the array-iteration protector covers; its
 * dense walk observes nothing, so the generic @@iterator lookup can be skipped.
 */
static bool mal_vm_try_marshal_intrinsic_array(
    MalVm *vm, MalValue iterable, i32 *count_out) {
    if (!mal_vm_array_iteration_intact(vm) || !mal_value_is_array_object(iterable)) {
        return false;
    }
    MalArrayObject *array = mal_value_to_array_object(iterable);
    MalObject *object = &array->object;
    // An empty own-property layout cannot hold an @@iterator override.
    if (mal_object_prototype(object) !=
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]) ||
        ((object->shape->inline_count != 0 || mal_object_overflow(object) != nullptr) &&
         mal_object_get_own(
             object, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR)).present)) {
        return false;
    }
    return mal_vm_try_marshal_dense_array(vm, array, nullptr, count_out);
}

static i32 mal_vm_marshal_spread_iterable(
    MalVm *vm, MalValue iterable) {
    i32 marshalled;
    if (mal_vm_try_marshal_intrinsic_array(vm, iterable, &marshalled)) return marshalled;
    MalValue method;
    if (!mal_vm_get_property(
            vm, iterable,
            mal_intrinsic_symbol_key(
                vm, MAL_INTRINSIC_SYMBOL_ITERATOR),
            &method)) {
        return -1;
    }
    if (mal_value_is_array_object(iterable)
        && mal_value_is_native_function_object(method)
        && mal_native_function_object_callback(
            mal_value_to_native_function_object(method))
            == mal_array_values_callback
#if MAL_REALMS
        && mal_value_to_native_function_object(method)->realm == vm->current_realm
#endif
        && mal_builtin_array_iterator_protocol_guard(vm)) {
        i32 count;
        if (mal_vm_try_marshal_dense_array(
                vm, mal_value_to_array_object(iterable),
                nullptr, &count)) {
            return count;
        }
    }

    MalIteratorRecord record;
    if (!mal_vm_get_iterator_from_method(
            vm, iterable, method, &record)) {
        return -1;
    }

    MalValue roots[4] = {
        record.iterator, record.next_method,
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, countof(roots));

    if (mal_value_is_iterator_object(record.iterator)
        && mal_value_is_native_function_object(record.next_method)
        && mal_native_function_object_callback(
            mal_value_to_native_function_object(record.next_method))
            == mal_array_iterator_next_callback) {
        MalIteratorObject *iterator =
            mal_value_to_iterator_object(record.iterator);
        if (iterator->kind == MAL_ITERATOR_ARRAY_VALUES
            && mal_value_is_heap_type(
                iterator->target, MAL_HEAP_ARRAY_OBJECT)) {
            MalArrayObject *array =
                (MalArrayObject *) mal_value_to_heap(iterator->target);
            i32 count;
            if (mal_vm_try_marshal_dense_array(
                    vm, array, iterator, &count)) {
                mal_gc_unroot(&roots_span);
                return count;
            }
        }
    }

    MalArrayObject *arguments = mal_intrinsic_new_array(vm, 0);
    roots[2] = mal_value_from_array_object(arguments);
    while (true) {
        bool done;
        if (!mal_vm_iterator_step_fast(
                vm, &record, &roots[3], &done)) {
            mal_gc_unroot(&roots_span);
            return -1;
        }
        if (done) break;
        if (!mal_array_object_fresh_dense_append(arguments, roots[3])) {
            mal_vm_throw_allocation_error(vm);
            mal_gc_unroot(&roots_span);
            return -1;
        }
    }

    i32 count = mal_vm_marshal_spread(vm, roots[2]);
    mal_gc_unroot(&roots_span);
    return count;
}

void mal_op_call(
    MalCallable *callable, const MalInstruction *instruction, const i32 *data,
    MalValue callee, MalHeapType callee_type
) {
    MalVm *vm = callable->vm;
    i32 caller_function_index = callable->function_index;
    i32 call_ip = callable->instruction_pointer - 1;
    MalValue this_value = mal_op_value_operand(callable, instruction->as.call.this_value);
    i32 dst = instruction->as.call.dst;
    i32 argument_count = data[0];
    i32 exact_function_index = data[1];
    i32 guarded_function_count = data[2];
    const i32 *guarded_function_indices = &data[3];
    const i32 *arguments = &data[3 + guarded_function_count];

    // Marshal the arguments onto the top of the value stack; the callee adopts
    // that region as its register window (no temp allocation, no param copy).
    if (vm->value_stack_size + argument_count > vm->value_stack_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return;
    }
    i32 base = vm->value_stack_size;
    for (i32 i = 0; i < argument_count; i++) {
        vm->value_stack[base + i] = mal_op_value_operand(callable, arguments[i]);
    }
    vm->value_stack_size = base + argument_count;

    // Builtin methods such as `view.setUint32` have no script target to probe
    // and need no bound resolution.
    if (callee_type == MAL_HEAP_NATIVE_FUNCTION_OBJECT) {
        mal_vm_call_native_into(
            vm, callee, this_value, &vm->value_stack[base], argument_count, base, dst);
        return;
    }
    if (callee_type == MAL_HEAP_FUNCTION_OBJECT && mal_vm_try_interp_call_targets(
            vm, exact_function_index,
            guarded_function_indices, guarded_function_count, callee, this_value,
            base, argument_count, dst)) {
        return;
    }
    if (mal_vm_try_interp_call_cached(
            vm, caller_function_index, call_ip, callee, this_value,
            base, argument_count, dst)) {
        return;
    }
    mal_vm_call_dispatch(vm, callee, this_value, base, argument_count, dst);
    mal_vm_fill_interp_call_cache(vm, caller_function_index, call_ip, callee);
}

bool mal_op_call_guarded_math(
    MalCallable *callable, const MalInstruction *instruction
) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.call.data_offset);
    i32 argument_count = data[0];
    i32 guarded_function_count = data[2];
    const i32 *arguments = &data[3 + guarded_function_count];
    i32 math_tag = arguments[argument_count];
    MalValue callee = mal_op_value_operand(callable, instruction->as.call.callee);
    MalValue result;
    if (math_tag > 0) {
        MalMathUnaryOp operation = (MalMathUnaryOp) math_tag;
        if (!mal_builtin_math_unary_fast(
                callee, &operation,
                mal_op_value_operand(callable, arguments[0]), &result)) {
            return false;
        }
    } else if (math_tag < 0) {
        MalMathBinaryOp operation = (MalMathBinaryOp) -math_tag;
        if (!mal_builtin_math_binary_fast(
                callee, &operation,
                mal_op_value_operand(callable, arguments[0]),
                mal_op_value_operand(callable, arguments[1]), &result)) {
            return false;
        }
    } else {
        return false;
    }
    callable->registers[instruction->as.call.dst] = result;
    return true;
}

MAL_PRESERVE_MOST bool mal_op_call_data_view(
    MalCallable *callable, const MalInstruction *instruction, const i32 *data, MalValue receiver
) {
    static const u8 sizes[MAL_DATA_VIEW_ACCESSOR_COUNT] = {
        [MAL_DATA_VIEW_GET_INT8] = 1, [MAL_DATA_VIEW_GET_UINT8] = 1,
        [MAL_DATA_VIEW_GET_INT16] = 2, [MAL_DATA_VIEW_GET_UINT16] = 2,
        [MAL_DATA_VIEW_GET_INT32] = 4, [MAL_DATA_VIEW_GET_UINT32] = 4,
        [MAL_DATA_VIEW_GET_FLOAT32] = 4, [MAL_DATA_VIEW_GET_FLOAT64] = 8,
        [MAL_DATA_VIEW_SET_INT8] = 1, [MAL_DATA_VIEW_SET_UINT8] = 1,
        [MAL_DATA_VIEW_SET_INT16] = 2, [MAL_DATA_VIEW_SET_UINT16] = 2,
        [MAL_DATA_VIEW_SET_INT32] = 4, [MAL_DATA_VIEW_SET_UINT32] = 4,
        [MAL_DATA_VIEW_SET_FLOAT32] = 4, [MAL_DATA_VIEW_SET_FLOAT64] = 8,
    };
    MalValue callee = mal_op_value_operand(callable, instruction->as.call.callee);
    if (!mal_value_is_native_function_object(callee)) return false;
    MalNativeFunctionCallback callback =
        mal_native_function_object_callback(mal_value_to_native_function_object(callee));
    MalVm *vm = callable->vm;
    MalDataViewAccessor accessor = (MalDataViewAccessor) vm->data_view_accessor_hint;
    if (mal_data_view_accessor_callbacks[accessor] != callback) {
        accessor = MAL_DATA_VIEW_ACCESSOR_COUNT;
        for (i32 candidate = 0; candidate < MAL_DATA_VIEW_ACCESSOR_COUNT; candidate++) {
            if (mal_data_view_accessor_callbacks[candidate] == callback) {
                accessor = (MalDataViewAccessor) candidate;
                break;
            }
        }
        if (accessor == MAL_DATA_VIEW_ACCESSOR_COUNT) return false;
        vm->data_view_accessor_hint = (u8) accessor;
    }
    bool set = accessor >= MAL_DATA_VIEW_SET_INT8;

    i32 argument_count = data[0];
    const i32 *arguments = &data[3 + data[2]];
    if (argument_count >= 2 &&
        (accessor == MAL_DATA_VIEW_SET_INT32 || accessor == MAL_DATA_VIEW_SET_UINT32)) {
        MalValue offset = mal_op_value_operand(callable, arguments[0]);
        MalValue value = mal_op_value_operand(callable, arguments[1]);
        if (mal_value_is_int32(offset) && mal_value_is_int32(value)) {
            byte *bytes = mal_data_view_try_bytes(receiver, mal_value_to_i32(offset), sizeof(u32), true);
            if (bytes == nullptr) return false;
            bool little_endian = argument_count >= 3 &&
                mal_value_is_truthy(mal_op_value_operand(callable, arguments[2]));
            mal_data_view_write_bits(bytes, accessor, (u32) mal_value_to_i32(value), little_endian);
            callable->registers[instruction->as.call.dst] = MAL_VALUE_UNDEFINED;
            MAL_PERF_COUNT(interpreter_data_view_set_hits);
            return true;
        }
    }
    // ToIndex(undefined) is 0; any other non-Number offset may convert through user code.
    f64 index = 0.0;
    if (argument_count >= 1) {
        MalValue offset = mal_op_value_operand(callable, arguments[0]);
        if (!mal_ops_is_number(offset)) return false;
        index = mal_ops_number_as_f64(offset);
    }
    // ToNumber(undefined) is NaN; any other non-Number value may convert through user code.
    MalValue value = MAL_VALUE_UNDEFINED;
    if (set && argument_count >= 2) {
        value = mal_op_value_operand(callable, arguments[1]);
        if (!mal_ops_is_number(value)) return false;
    }
    i32 endian_argument = set ? 2 : 1;
    bool little_endian = argument_count > endian_argument &&
        mal_value_is_truthy(mal_op_value_operand(callable, arguments[endian_argument]));
    byte *bytes = mal_data_view_try_bytes(receiver, index, sizes[accessor], set);
    if (bytes == nullptr) return false;
    if (set) {
        if (accessor <= MAL_DATA_VIEW_SET_UINT32 && mal_value_is_int32(value)) {
            mal_data_view_write_bits(bytes, accessor, (u32) mal_value_to_i32(value), little_endian);
        } else {
            f64 number = argument_count < 2 ? NAN : mal_ops_number_as_f64(value);
            mal_data_view_write(bytes, accessor, number, little_endian);
        }
        callable->registers[instruction->as.call.dst] = MAL_VALUE_UNDEFINED;
        MAL_PERF_COUNT(interpreter_data_view_set_hits);
    } else {
        callable->registers[instruction->as.call.dst] =
            mal_ops_number_value(mal_data_view_read(bytes, accessor, little_endian));
        MAL_PERF_COUNT(interpreter_data_view_get_hits);
    }
    return true;
}

bool mal_op_call_guarded_builtin(
    MalCallable *callable, const MalInstruction *instruction
) {
    MalVm *vm = callable->vm;
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.call.data_offset);
    i32 argument_count = data[0];
    i32 guarded_function_count = data[2];
    const i32 *argument_operands = &data[3 + guarded_function_count];
    i32 operation = argument_operands[argument_count] -
        (MAL_MATH_UNARY_ROUND + 1);
    MalValue receiver = mal_op_value_operand(
        callable, instruction->as.call.this_value);
    if (operation >= MAL_GUARDED_BUILTIN_BOOLEAN_CALL &&
        operation <= MAL_GUARDED_BUILTIN_BOOLEAN_TO_STRING) {
        MalValue argument = argument_count == 0 ? MAL_VALUE_UNDEFINED
            : mal_op_value_operand(callable, argument_operands[0]);
        MalValue result;
        if (!mal_builtin_boolean_try_direct(vm,
                (MalBooleanOperation) (operation - MAL_GUARDED_BUILTIN_BOOLEAN_CALL),
                mal_op_value_operand(callable, instruction->as.call.callee),
                receiver, argument, &result)) return false;
        callable->registers[instruction->as.call.dst] = result;
        return true;
    }
    if (operation >= MAL_GUARDED_BUILTIN_NUMBER_IS_NAN &&
        operation <= MAL_GUARDED_BUILTIN_NUMBER_IS_SAFE_INTEGER) {
        MalValue callee = mal_op_value_operand(callable, instruction->as.call.callee);
        if (!mal_value_is_native_function_object(callee)) return false;
        MalNumberPredicate predicate = (MalNumberPredicate) (operation - MAL_GUARDED_BUILTIN_NUMBER_IS_NAN);
        MalValue argument = argument_count == 0 ? MAL_VALUE_UNDEFINED
            : mal_op_value_operand(callable, argument_operands[0]);
        MalValue result;
        if (!mal_builtin_number_predicate_try_direct(predicate, callee, argument, &result)) return false;
        callable->registers[instruction->as.call.dst] = result;
        return true;
    }
    if (operation >= MAL_GUARDED_BUILTIN_NUMBER_TO_STRING &&
        operation <= MAL_GUARDED_BUILTIN_NUMBER_TO_PRECISION) {
        if (!mal_ops_is_number(receiver)) return false;
        MalNumberFormatMethod method = (MalNumberFormatMethod) (operation - MAL_GUARDED_BUILTIN_NUMBER_TO_STRING);
        MalValue option = argument_count == 0 ? MAL_VALUE_UNDEFINED
            : mal_op_value_operand(callable, argument_operands[0]);
        MalValue result;
        if (!mal_builtin_number_format_try_direct(vm, method,
                mal_op_value_operand(callable, instruction->as.call.callee), receiver, option, &result)) return false;
        callable->registers[instruction->as.call.dst] = result;
        return true;
    }
    if (operation == MAL_GUARDED_BUILTIN_ARRAY_PUSH) {
        if (argument_count > 4) {
            MAL_PERF_COUNT(array_push_direct_fallbacks);
            return false;
        }
        MalValue arguments[4] = {
            mal_value_new_undefined(),
            mal_value_new_undefined(),
            mal_value_new_undefined(),
            mal_value_new_undefined(),
        };
        for (i32 i = 0; i < argument_count; i++) {
            arguments[i] = mal_op_value_operand(callable, argument_operands[i]);
        }
        MalValue result;
        if (!mal_builtin_array_push_try_direct(
                vm,
                mal_op_value_operand(callable, instruction->as.call.callee),
                receiver,
                arguments,
                argument_count,
                &result)) {
            MAL_PERF_COUNT(array_push_direct_fallbacks);
            return false;
        }
        MAL_PERF_COUNT(array_push_direct_hits);
        callable->registers[instruction->as.call.dst] = result;
        return true;
    }
    if (operation == MAL_GUARDED_BUILTIN_ARRAY_POP ||
        operation == MAL_GUARDED_BUILTIN_ARRAY_SHIFT ||
        operation == MAL_GUARDED_BUILTIN_ARRAY_UNSHIFT) {
        if (argument_count > 4) {
            MAL_PERF_COUNT(array_deque_direct_fallbacks);
            return false;
        }
        MalValue arguments[4];
        for (i32 i = 0; i < argument_count; i++) {
            arguments[i] = mal_op_value_operand(callable, argument_operands[i]);
        }
        MalValue result;
        if (!mal_builtin_array_deque_try_direct(
                vm,
                (MalGuardedBuiltinCallOp) operation,
                mal_op_value_operand(callable, instruction->as.call.callee),
                receiver,
                arguments,
                argument_count,
                &result)) {
            MAL_PERF_COUNT(array_deque_direct_fallbacks);
            return false;
        }
        MAL_PERF_COUNT(array_deque_direct_hits);
        callable->registers[instruction->as.call.dst] = result;
        return true;
    }
    if (operation == MAL_GUARDED_BUILTIN_ARRAY_AT) {
        MalValue argument = argument_count == 0 ? MAL_VALUE_UNDEFINED
            : mal_op_value_operand(callable, argument_operands[0]);
        MalValue result;
        if ((!mal_value_is_undefined(argument) && !mal_ops_is_number(argument)) ||
            !mal_builtin_array_at_try(
                mal_op_value_operand(callable, instruction->as.call.callee), receiver,
                mal_value_is_undefined(argument) ? 0 : mal_ops_number_as_f64(argument), &result))
            return false;
        callable->registers[instruction->as.call.dst] = result;
        return true;
    }
    MalValue callee = mal_op_value_operand(callable, instruction->as.call.callee);
    if (operation == MAL_GUARDED_BUILTIN_MAP_SET ||
        operation == MAL_GUARDED_BUILTIN_WEAK_MAP_SET) {
        if (callee == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_SET]) {
            operation = MAL_GUARDED_BUILTIN_MAP_SET;
        } else if (callee == vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_SET]) {
            operation = MAL_GUARDED_BUILTIN_WEAK_MAP_SET;
        }
    } else if (operation == MAL_GUARDED_BUILTIN_SET_ADD ||
               operation == MAL_GUARDED_BUILTIN_WEAK_SET_ADD) {
        if (callee == vm->intrinsics[MAL_INTRINSIC_SET_PROTOTYPE_ADD]) {
            operation = MAL_GUARDED_BUILTIN_SET_ADD;
        } else if (callee == vm->intrinsics[MAL_INTRINSIC_WEAK_SET_PROTOTYPE_ADD]) {
            operation = MAL_GUARDED_BUILTIN_WEAK_SET_ADD;
        }
    }
    MalIntrinsic expected;
    bool receiver_matches;
    switch ((MalGuardedBuiltinCallOp) operation) {
        case MAL_GUARDED_BUILTIN_MAP_GET:
            expected = MAL_INTRINSIC_MAP_PROTOTYPE_GET;
            receiver_matches = mal_value_is_map_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_MAP_SET:
            expected = MAL_INTRINSIC_MAP_PROTOTYPE_SET;
            receiver_matches = mal_value_is_map_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_MAP_HAS:
            expected = MAL_INTRINSIC_MAP_PROTOTYPE_HAS;
            receiver_matches = mal_value_is_map_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_MAP_DELETE:
            expected = MAL_INTRINSIC_MAP_PROTOTYPE_DELETE;
            receiver_matches = mal_value_is_map_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_SET_ADD:
            expected = MAL_INTRINSIC_SET_PROTOTYPE_ADD;
            receiver_matches = mal_value_is_set_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_SET_HAS:
            expected = MAL_INTRINSIC_SET_PROTOTYPE_HAS;
            receiver_matches = mal_value_is_set_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_SET_DELETE:
            expected = MAL_INTRINSIC_SET_PROTOTYPE_DELETE;
            receiver_matches = mal_value_is_set_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_GET:
            expected = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_GET;
            receiver_matches = mal_value_is_weak_map_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_SET:
            expected = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_SET;
            receiver_matches = mal_value_is_weak_map_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_HAS:
            expected = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_HAS;
            receiver_matches = mal_value_is_weak_map_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_DELETE:
            expected = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_DELETE;
            receiver_matches = mal_value_is_weak_map_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_SET_HAS:
            expected = MAL_INTRINSIC_WEAK_SET_PROTOTYPE_HAS;
            receiver_matches = mal_value_is_weak_set_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_SET_ADD:
            expected = MAL_INTRINSIC_WEAK_SET_PROTOTYPE_ADD;
            receiver_matches = mal_value_is_weak_set_object(receiver);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_SET_DELETE:
            expected = MAL_INTRINSIC_WEAK_SET_PROTOTYPE_DELETE;
            receiver_matches = mal_value_is_weak_set_object(receiver);
            break;
        default:
            return false;
    }
    if (!receiver_matches || callee != vm->intrinsics[expected]) return false;

    MalValue arguments[2] = {
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    for (i32 i = 0; i < argument_count && i < 2; i++) {
        arguments[i] = mal_op_value_operand(callable, argument_operands[i]);
    }
    // Interpreter direct hits cannot throw or collect before their caller state is synchronized.
    if ((operation == MAL_GUARDED_BUILTIN_WEAK_MAP_SET ||
         operation == MAL_GUARDED_BUILTIN_WEAK_SET_ADD) &&
        !mal_weak_key_can_be_held(arguments[0])) return false;
    MalValue result;
    switch ((MalGuardedBuiltinCallOp) operation) {
        case MAL_GUARDED_BUILTIN_MAP_GET:
            result = mal_builtin_map_get_known(vm, receiver, arguments, argument_count);
            break;
        case MAL_GUARDED_BUILTIN_MAP_SET:
            result = mal_builtin_map_set_known(vm, receiver, arguments, argument_count);
            break;
        case MAL_GUARDED_BUILTIN_MAP_HAS:
            result = mal_builtin_map_has_known(vm, receiver, arguments, argument_count);
            break;
        case MAL_GUARDED_BUILTIN_MAP_DELETE:
            result = mal_builtin_map_delete_known(vm, receiver, arguments, argument_count);
            break;
        case MAL_GUARDED_BUILTIN_SET_ADD:
            result = mal_builtin_set_add_known(vm, receiver, arguments, argument_count);
            break;
        case MAL_GUARDED_BUILTIN_SET_HAS:
            result = mal_builtin_set_has_known(vm, receiver, arguments, argument_count);
            break;
        case MAL_GUARDED_BUILTIN_SET_DELETE:
            result = mal_builtin_set_delete_known(vm, receiver, arguments, argument_count);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_GET:
            result = mal_builtin_weak_map_get_key(receiver, arguments[0]);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_SET:
            result = mal_builtin_weak_map_set_key_value(vm, receiver, arguments[0], arguments[1]);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_HAS:
            result = mal_value_new_boolean(mal_builtin_weak_map_has_key(receiver, arguments[0]));
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_DELETE:
            result = mal_value_new_boolean(mal_builtin_weak_map_delete_key(receiver, arguments[0]));
            break;
        case MAL_GUARDED_BUILTIN_WEAK_SET_HAS:
            result = mal_value_new_boolean(mal_builtin_weak_set_has_key(receiver, arguments[0]));
            break;
        case MAL_GUARDED_BUILTIN_WEAK_SET_ADD:
            result = mal_builtin_weak_set_add_key(vm, receiver, arguments[0]);
            break;
        case MAL_GUARDED_BUILTIN_WEAK_SET_DELETE:
            result = mal_value_new_boolean(mal_builtin_weak_set_delete_key(receiver, arguments[0]));
            break;
        default:
            abort();
    }
    callable->registers[instruction->as.call.dst] = result;
    return true;
}

/** The primordial node each known operation calls. */
static const i32 mal_known_operation_nodes[] = {
#define MAL_KNOWN_OPERATION(index, node) node,
#include "generated/known_primordials.inc"
#undef MAL_KNOWN_OPERATION
};

#if !MAL_REALMS
static_assert(MAL_MATH_UNARY_ROUND < MAL_VM_KNOWN_MATH_BINARY, "Math kernel tags overlap");
static_assert(MAL_VM_KNOWN_MATH_BINARY + MAL_MATH_BINARY_MAX <= INT8_MAX, "Math kernel tags overflow");

static i8 mal_vm_resolve_known_math(MalValue callee) {
    if (!mal_value_is_native_function_object(callee)) return -1;
    MalNativeFunctionCallback callback =
        mal_native_function_object_callback(mal_value_to_native_function_object(callee));
    for (i32 unary = MAL_MATH_UNARY_NONE + 1; unary <= MAL_MATH_UNARY_ROUND; unary++) {
        if (mal_builtin_math_unary_callbacks[unary] == callback) return (i8) unary;
    }
    for (i32 binary = MAL_MATH_BINARY_NONE + 1; binary <= MAL_MATH_BINARY_MAX; binary++) {
        if (mal_builtin_math_binary_callbacks[binary] == callback) {
            return (i8) (MAL_VM_KNOWN_MATH_BINARY + binary);
        }
    }
    return -1;
}

bool mal_op_call_known_math(MalCallable *callable, const MalInstruction *instruction) {
    u32 operation = instruction->as.call_known.operation;
    u32 known = (operation >> 4) & 0xfffffu;
    if ((operation & 15) != 0 || known >= MAL_KNOWN_OPERATION_COUNT) return false;
    MalVm *vm = callable->vm;
    i8 kernel = vm->known_math_operations[known];
    if (kernel < 0) return false;
    if (kernel == 0) {
        // An unloaded primordial is left to the generic call, which loads it.
        MalValue callee = vm->known_primordial_values[mal_known_operation_nodes[known]];
        if (callee == 0) return false;
        kernel = mal_vm_resolve_known_math(callee);
        vm->known_math_operations[known] = kernel;
        if (kernel < 0) return false;
    }
    const i32 *data = mal_op_instruction_data(callable, instruction->as.call_known.data_offset);
    i32 count = data[0];
    f64 result;
    if (kernel < MAL_VM_KNOWN_MATH_BINARY) {
        if (count < 1) return false;
        MalValue argument = mal_op_value_operand(callable, data[1]);
        if (!mal_ops_is_number(argument)) return false;
        result = mal_builtin_math_unary_number_known(
            (MalMathUnaryOp) kernel, mal_ops_number_as_f64(argument));
    } else {
        if (count != 2) return false;
        MalValue left = mal_op_value_operand(callable, data[1]);
        MalValue right = mal_op_value_operand(callable, data[2]);
        if (!mal_ops_is_number(left) || !mal_ops_is_number(right)) return false;
        result = mal_builtin_math_binary_number_known(
            (MalMathBinaryOp) (kernel - MAL_VM_KNOWN_MATH_BINARY),
            mal_ops_number_as_f64(left), mal_ops_number_as_f64(right));
    }
    callable->registers[instruction->as.call_known.dst] = mal_ops_number_value(result);
    return true;
}
#endif

static __attribute__((noinline)) MalValue mal_vm_call_known_native_general(
    MalVm *vm, MalNativeFunctionCallback callback, i32 node, MalValue receiver,
    const MalValue *args, i32 count, i32 flags
);

// The calls of a loaded primordial return before the general path's rooted frame,
// which is out of line so that they do not save its registers or guard its buffers.
MalValue mal_vm_call_known_dispatch(MalVm *vm, MalNativeFunctionCallback callback, i32 node, MalValue receiver, const MalValue *args, i32 count, i32 flags) {
#if !MAL_REALMS
    // A plain call to a loaded primordial cannot collect before the exact call roots
    // its own operands, so it needs neither this frame's roots nor its value stack.
    // Interpreted calls pass no callback; a native primordial supplies its own.
    if (flags == 0 && (u32) node < MAL_KNOWN_PRIMORDIAL_COUNT) {
        MalValue loaded = vm->known_primordial_values[node];
        MalNativeFunctionCallback exact = callback;
        if (exact == nullptr && loaded != 0 && mal_value_is_native_function_object(loaded)) {
            exact = mal_native_function_object_callback(mal_value_to_native_function_object(loaded));
        }
        if (loaded != 0 && exact != nullptr) {
            MalCompletion completion =
                mal_vm_call_exact_native(vm, exact, loaded, receiver, args, count);
            if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
            return completion.value;
        }
    }
    // `new P(...)` of a loaded primordial with P as new.target, such as a regex literal.
    if (flags == 1 && callback != nullptr && (u32) node < MAL_KNOWN_PRIMORDIAL_COUNT) {
        MalValue loaded = vm->known_primordial_values[node];
        if (loaded != 0 && receiver == loaded) {
            MalCompletion completion =
                mal_vm_construct_exact_native(vm, callback, loaded, args, count, receiver);
            if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
            return completion.value;
        }
    }
#endif
    return mal_vm_call_known_native_general(vm, callback, node, receiver, args, count, flags);
}

static __attribute__((noinline)) MalValue mal_vm_call_known_native_general(
    MalVm *vm, MalNativeFunctionCallback callback, i32 node, MalValue receiver,
    const MalValue *args, i32 count, i32 flags
) {
    i32 mode = flags >> 1;
    bool construct = (flags & 1) != 0;
    if ((u32) node >= MAL_KNOWN_PRIMORDIAL_COUNT || flags < 0 || flags > 9 || (mode != 0 && count < 1)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid known operation");
        return MAL_VALUE_UNDEFINED;
    }
    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm, &roots, receiver, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, args, count);
    i32 base = vm->value_stack_size;
    MalValue result = MAL_VALUE_UNDEFINED;
    MalValue callee = mal_vm_load_primordial(vm, node);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots.receiver_slots[2] = callee;
    // Reflect checks constructors before reading its array-like argument list.
    if (construct && mode < 3 && (!mal_vm_is_constructor(vm, callee) || !mal_vm_is_constructor(vm, receiver))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a constructor");
        goto done;
    }
    if (mode != 0) {
        MalValue list = args[count - 1];
        i32 prefix = count - 1;
        if (prefix > vm->value_stack_capacity - base) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
            goto done;
        }
        for (i32 i = 0; i < prefix; i++) vm->value_stack[base + i] = args[i];
        vm->value_stack_size = base + prefix;
        i32 expanded = 0;
        if (mode == 1 || mode == 2) {
            if (!(mode == 2 && (mal_value_is_null(list) || mal_value_is_undefined(list)))) {
                MalValue inline_items[16];
                MalValue *items;
                if (!mal_vm_create_list_from_array_like(vm, list, inline_items, countof(inline_items), &items, &expanded)) goto done;
                if (expanded > vm->value_stack_capacity - vm->value_stack_size) {
                    if (items != inline_items) free(items);
                    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
                    goto done;
                }
                memcpy(&vm->value_stack[vm->value_stack_size], items, (usize) expanded * sizeof(MalValue));
                vm->value_stack_size += expanded;
                if (items != inline_items) free(items);
            }
        } else {
            expanded = mode == 3 ? mal_vm_marshal_spread(vm, list) : mal_vm_marshal_spread_iterable(vm, list);
            if (expanded < 0 || vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        }
        args = &vm->value_stack[base];
        count = prefix + expanded;
    }
    MalCompletion completion = construct
        ? (callback == nullptr ? mal_vm_construct_value_with_target(vm, callee, args, count, receiver)
                               : mal_vm_construct_exact_native(vm, callback, callee, args, count, receiver))
        : (callback == nullptr ? mal_vm_call_value(vm, callee, receiver, args, count)
                               : mal_vm_call_exact_native(vm, callback, callee, receiver, args, count));
    if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
    result = completion.value;
done:
    vm->value_stack_size = base;
    mal_gc_callee_roots_end(vm, &roots);
    return result;
}

MalValue mal_vm_call_known(MalVm *vm, i32 operation, MalValue receiver, const MalValue *args, i32 count, i32 flags) {
    i32 node = (u32) operation < MAL_KNOWN_OPERATION_COUNT ? mal_known_operation_nodes[operation] : -1;
    return mal_vm_call_known_dispatch(vm, nullptr, node, receiver, args, count, flags);
}

void mal_op_call_known(MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    const i32 *data = mal_op_instruction_data(callable, instruction->as.call_known.data_offset);
    i32 count = data[0];
    if ((instruction->as.call_known.operation & 15) == 0) {
        // Fixed consumers preserve the callee selected before argument reentry.
        switch (instruction->as.call_known.operation >> 24) {
            case MAL_DIRECT_BUILTIN_NUMBER_IS_NAN + 1: {
                MalValue first = count == 0 ? MAL_VALUE_UNDEFINED : mal_op_value_operand(callable, data[1]);
                callable->registers[instruction->as.call_known.dst] = mal_builtin_number_is_nan_known(&first, count == 0 ? 0 : 1);
                return;
            }
            case MAL_DIRECT_BUILTIN_NUMBER_IS_FINITE + 1: {
                MalValue first = count == 0 ? MAL_VALUE_UNDEFINED : mal_op_value_operand(callable, data[1]);
                callable->registers[instruction->as.call_known.dst] = mal_builtin_number_is_finite_known(&first, count == 0 ? 0 : 1);
                return;
            }
            case MAL_DIRECT_BUILTIN_NUMBER_IS_INTEGER + 1: {
                MalValue first = count == 0 ? MAL_VALUE_UNDEFINED : mal_op_value_operand(callable, data[1]);
                callable->registers[instruction->as.call_known.dst] = mal_builtin_number_is_integer_known(&first, count == 0 ? 0 : 1);
                return;
            }
            case MAL_DIRECT_BUILTIN_NUMBER_IS_SAFE_INTEGER + 1: {
                MalValue first = count == 0 ? MAL_VALUE_UNDEFINED : mal_op_value_operand(callable, data[1]);
                callable->registers[instruction->as.call_known.dst] = mal_builtin_number_is_safe_integer_known(&first, count == 0 ? 0 : 1);
                return;
            }
            case MAL_DIRECT_BUILTIN_DATE_PARSE + 1: {
                if (count < 1) break;
                MalValue first = mal_op_value_operand(callable, data[1]);
                if (!mal_value_is_string(first)) break;
                const MalDateOperations *date = mal_language_component_operations(MAL_LANGUAGE_COMPONENT_DATE);
                if (date == nullptr) break;
                callable->registers[instruction->as.call_known.dst] = date->parse(vm, &first, 1);
                return;
            }
            default: break;
        }
    }
    if (vm->value_stack_size + count > vm->value_stack_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return;
    }
    i32 base = vm->value_stack_size;
    for (i32 i = 0; i < count; i++) vm->value_stack[base + i] = mal_op_value_operand(callable, data[i + 1]);
    vm->value_stack_size = base + count;
    MalValue receiver = mal_op_value_operand(callable, instruction->as.call_known.this_value);
    MalValue result = mal_vm_call_known(vm, (instruction->as.call_known.operation >> 4) & 0xfffffu, receiver, &vm->value_stack[base], count, instruction->as.call_known.operation & 15);
    vm->value_stack_size = base;
    callable->registers[instruction->as.call_known.dst] = result;
}

void mal_op_call_spread(MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    MalValue callee = callable->registers[instruction->as.call_spread.callee];
    MalValue this_value = callable->registers[instruction->as.call_spread.this_value];
    MalValue arguments_array = callable->registers[instruction->as.call_spread.arguments_array];
    i32 dst = instruction->as.call_spread.dst;

    i32 base = vm->value_stack_size;
    i32 argument_count = mal_vm_marshal_spread(vm, arguments_array);
    if (argument_count < 0) {
        return;
    }

    mal_vm_call_dispatch(vm, callee, this_value, base, argument_count, dst);
}

void mal_op_call_spread_iterable(
    MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    MalValue callee =
        callable->registers[instruction->as.call_spread_iterable.callee];
    MalValue this_value =
        callable->registers[
            instruction->as.call_spread_iterable.this_value];
    const i32 *data = mal_op_instruction_data(callable,
        instruction->as.call_spread_iterable.data_offset);
    MalValue iterable = callable->registers[data[0]];
    i32 prefix_count = data[1];
    i32 dst = instruction->as.call_spread_iterable.dst;

    i32 base = vm->value_stack_size;
    if (prefix_count > vm->value_stack_capacity - base) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Maximum call stack size exceeded");
        return;
    }
    for (i32 i = 0; i < prefix_count; i++)
        vm->value_stack[base + i] = callable->registers[data[2 + i]];
    vm->value_stack_size = base + prefix_count;
    i32 argument_count =
        mal_vm_marshal_spread_iterable(vm, iterable);
    if (argument_count < 0) {
        vm->value_stack_size = base;
        return;
    }

    mal_vm_call_dispatch(
        vm, callee, this_value, base, prefix_count + argument_count, dst);
}

// Shared spread call/construct for the native backend: marshal the spread array's
// elements onto the value stack (bounds-checked — RangeError on overflow), dispatch
// through the compiled calling convention, then pop the marshaled window and return
// the completion. The value stack is fixed-capacity (never realloc'd), so the args
// pointer stays valid across the call. A throw (overflow, or from the callee)
// arrives via the returned completion.
MalCompletion mal_vm_op_call_spread(
    MalVm *vm, MalValue callee, MalValue this_value, MalValue arguments_array
) {
    i32 base = vm->value_stack_size;
    i32 argument_count = mal_vm_marshal_spread(vm, arguments_array);
    if (argument_count < 0) {
        return vm->completion;
    }
    MalCompletion completion =
        mal_vm_call_cached_checked(vm, callee, this_value, &vm->value_stack[base], argument_count);
    vm->value_stack_size = base;
    return completion;
}

MalCompletion mal_vm_op_call_spread_iterable(
    MalVm *vm, MalValue callee, MalValue this_value,
    MalValue iterable, const MalValue *prefix, i32 prefix_count) {
    MAL_PERF_COUNT(native_spread_call_marshals);
    i32 base = vm->value_stack_size;
    if (prefix_count > vm->value_stack_capacity - base) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Maximum call stack size exceeded");
        return vm->completion;
    }
    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm, &roots, this_value, callee, iterable, prefix, prefix_count);
    for (i32 i = 0; i < prefix_count; i++) vm->value_stack[base + i] = prefix[i];
    vm->value_stack_size = base + prefix_count;
    i32 argument_count =
        mal_vm_marshal_spread_iterable(vm, iterable);
    MalCompletion completion = argument_count < 0 ? vm->completion : mal_vm_call_cached_checked(
        vm, callee, this_value, &vm->value_stack[base], prefix_count + argument_count);
    vm->value_stack_size = base;
    mal_gc_callee_roots_end(vm, &roots);
    return completion;
}

MalCompletion mal_vm_op_construct_spread_iterable(
    MalVm *vm, MalValue callee, MalValue iterable,
    const MalValue *prefix, i32 prefix_count) {
    i32 base = vm->value_stack_size;
    if (prefix_count > vm->value_stack_capacity - base) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Maximum call stack size exceeded");
        return vm->completion;
    }
    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm, &roots, MAL_VALUE_UNDEFINED, callee, iterable, prefix, prefix_count);
    for (i32 i = 0; i < prefix_count; i++) vm->value_stack[base + i] = prefix[i];
    vm->value_stack_size = base + prefix_count;
    i32 argument_count = mal_vm_marshal_spread_iterable(vm, iterable);
    MalCompletion completion = argument_count < 0 ? vm->completion : mal_vm_construct_value(
        vm, callee, &vm->value_stack[base], prefix_count + argument_count);
    vm->value_stack_size = base;
    mal_gc_callee_roots_end(vm, &roots);
    return completion;
}

static MalValue mal_vm_rest_forward_state(
    MalVm *vm, const MalValue *args, i32 arg_count, i32 start, i32 flags,
    MalValue owner_callee, MalEnv *owner_env, i32 owner_index) {
    if ((flags & MAL_REST_FORWARD_ARGUMENTS_OBJECT) == 0)
        return mal_create_rest_arguments(vm, args, arg_count, start);
    bool mapped = (flags & MAL_REST_FORWARD_MAPPED) != 0;
    const MalFunction *owner = mapped ? mal_vm_function(vm, owner_index) : nullptr;
    return mal_create_arguments_object(vm, args, arg_count, owner_callee,
        owner_env, owner_index, mapped, mapped ? owner->mapped_argument_count : 0,
        mapped ? owner->mapped_argument_slots : nullptr);
}

static MalValue mal_vm_rest_forward_argument(
    const MalValue *args, i32 index, const MalFunction *owner, MalEnv *parameter_env) {
    i32 slot = owner != nullptr && index < owner->mapped_argument_count
        ? owner->mapped_argument_slots[index] : -1;
    return slot < 0 ? args[index] : parameter_env->slots[slot];
}

MalCompletion mal_vm_op_call_rest_arguments(
    MalVm *vm, MalValue callee, MalValue this_value, MalValue receiver,
    const MalValue *args, i32 arg_count, i32 start, i32 flags,
    MalValue *state, const MalValue *prefix, i32 prefix_count,
    MalValue owner_callee, MalEnv *owner_env, i32 owner_index) {
    bool apply = (flags & MAL_REST_FORWARD_APPLY) != 0;
    bool construct = (flags & MAL_REST_FORWARD_CONSTRUCT) != 0;
    bool mapped = (flags & MAL_REST_FORWARD_MAPPED) != 0;
    const MalFunction *owner = mapped ? mal_vm_function(vm, owner_index) : nullptr;
    bool mapped_values = mapped && owner->mapped_argument_count > 0;
    MalEnv *parameter_env = mapped_values ? mal_vm_capture_owner(owner_env, owner_index) : nullptr;
    i32 count = arg_count > start ? arg_count - start : 0;
    i32 base = vm->value_stack_size;
    if (mal_value_is_undefined(*state)
        && prefix_count <= vm->value_stack_capacity - base
        && count <= vm->value_stack_capacity - base - prefix_count
        && mal_vm_rest_arguments_can_forward(vm, callee, this_value, apply)) {
        MAL_PERF_COUNT(rest_forward_calls);
        MAL_PERF_ADD(rest_forward_values, count);
        if (prefix_count == 0 && !mapped_values) return construct
            ? mal_vm_construct_value(vm, callee, count > 0 ? args + start : nullptr, count)
            : mal_vm_call_value(vm, apply ? this_value : callee,
                apply ? receiver : this_value, count > 0 ? args + start : nullptr, count);
        MAL_PERF_ADD(rest_forward_copies, count);
        for (i32 i = 0; i < prefix_count; i++) vm->value_stack[base + i] = prefix[i];
        if (mapped_values) {
            for (i32 i = 0; i < count; i++)
                vm->value_stack[base + prefix_count + i] =
                    mal_vm_rest_forward_argument(args, start + i, owner, parameter_env);
        } else if (count > 0) {
            memcpy(&vm->value_stack[base + prefix_count], args + start, (usize) count * sizeof(MalValue));
        }
        vm->value_stack_size = base + prefix_count + count;
        MalCompletion completion = construct
            ? mal_vm_construct_value(vm, callee, &vm->value_stack[base], prefix_count + count)
            : mal_vm_call_value(vm, apply ? this_value : callee, apply ? receiver : this_value,
                &vm->value_stack[base], prefix_count + count);
        vm->value_stack_size = base;
        return completion;
    }

    MalValue roots[4] = {callee, this_value, receiver, owner_callee};
    MalRootSpan root, state_root, prefix_root;
    mal_gc_root(&root, roots, countof(roots));
    mal_gc_root(&state_root, state, 1);
    mal_gc_root(&prefix_root, (MalValue *) prefix, prefix_count);
    // Exposure makes the same object authoritative, including after a protocol guard recovers.
    if (mal_value_is_undefined(*state))
        *state = mal_vm_rest_forward_state(vm, args, arg_count, start, flags,
            owner_callee, owner_env, owner_index);
    MalCompletion completion;
    if (apply) {
        MalValue call_args[2] = {receiver, *state};
        completion = mal_vm_call_value(vm, callee, this_value, call_args, 2);
    } else if (construct) {
        completion = mal_vm_op_construct_spread_iterable(vm, callee, *state, prefix, prefix_count);
    } else {
        completion = mal_vm_op_call_spread_iterable(vm, callee, this_value, *state, prefix, prefix_count);
    }
    mal_gc_unroot(&prefix_root);
    mal_gc_unroot(&state_root);
    mal_gc_unroot(&root);
    return completion;
}

void mal_op_call_rest_arguments(MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    MalValue callee = callable->registers[instruction->as.call_rest_arguments.callee];
    MalValue this_value = callable->registers[instruction->as.call_rest_arguments.this_value];
    const i32 *data = mal_op_instruction_data(callable, instruction->as.call_rest_arguments.data_offset);
    MalValue receiver = callable->registers[data[0]];
    i32 start = data[1];
    i32 flags = data[2];
    bool apply = (flags & MAL_REST_FORWARD_APPLY) != 0;
    bool construct = (flags & MAL_REST_FORWARD_CONSTRUCT) != 0;
    bool mapped = (flags & MAL_REST_FORWARD_MAPPED) != 0;
    MalValue owner_callee = data[4] < 0 ? MAL_VALUE_UNDEFINED : callable->registers[data[4]];
    const MalFunction *owner = mapped ? mal_vm_function(vm, callable->function_index) : nullptr;
    bool mapped_values = mapped && owner->mapped_argument_count > 0;
    MalEnv *parameter_env = mapped_values ? mal_vm_capture_owner(callable->env, callable->function_index) : nullptr;
    MalValue *state = &callable->registers[data[3]];
    i32 prefix_count = data[5];
    MalValue positional[16];
    const MalValue *arguments = callable->arguments;
    i32 argument_count = callable->argument_count;
    if ((flags & MAL_REST_FORWARD_POSITIONAL) != 0) {
        argument_count = data[6 + prefix_count];
        if (argument_count < 0 || argument_count > (i32) countof(positional)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid forwarded argument span");
            return;
        }
        for (i32 index = 0; index < argument_count; index++)
            positional[index] = callable->registers[data[7 + prefix_count + index]];
        arguments = positional;
    }
    i32 count = argument_count > start ? argument_count - start : 0;
    i32 base = vm->value_stack_size;
    if (mal_value_is_undefined(*state)
        && prefix_count <= vm->value_stack_capacity - base
        && count <= vm->value_stack_capacity - base - prefix_count
        && mal_vm_rest_arguments_can_forward(vm, callee, this_value, apply)) {
        MAL_PERF_COUNT(rest_forward_calls);
        MAL_PERF_ADD(rest_forward_values, count);
        MAL_PERF_ADD(rest_forward_copies, count);
        for (i32 i = 0; i < prefix_count; i++)
            vm->value_stack[base + i] = callable->registers[data[6 + i]];
        if (mapped_values) {
            for (i32 i = 0; i < count; i++)
                vm->value_stack[base + prefix_count + i] =
                    mal_vm_rest_forward_argument(arguments, start + i, owner, parameter_env);
        } else if (count > 0) {
            memcpy(&vm->value_stack[base + prefix_count], arguments + start, (usize) count * sizeof(MalValue));
        }
        count += prefix_count;
        vm->value_stack_size = base + count;
        if (apply) {
            callee = this_value;
            this_value = receiver;
        }
    } else {
        if (mal_value_is_undefined(*state)) {
            MalRootSpan source_roots;
            mal_gc_root(&source_roots, (MalValue *) arguments, argument_count);
            *state = mal_vm_rest_forward_state(vm, arguments, argument_count, start, flags, owner_callee, callable->env, callable->function_index);
            mal_gc_unroot(&source_roots);
        }
        if (apply) {
            if (vm->value_stack_capacity - base < 2) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
                return;
            }
            vm->value_stack[base] = receiver;
            vm->value_stack[base + 1] = *state;
            count = 2;
            vm->value_stack_size = base + count;
        } else {
            if (prefix_count > vm->value_stack_capacity - base) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
                return;
            }
            for (i32 i = 0; i < prefix_count; i++)
                vm->value_stack[base + i] = callable->registers[data[6 + i]];
            vm->value_stack_size = base + prefix_count;
            count = mal_vm_marshal_spread_iterable(vm, *state);
            if (count < 0) { vm->value_stack_size = base; return; }
            count += prefix_count;
        }
    }
    // The iterative dispatcher preserves interpreter stack depth for repeated forwarding.
    if (construct)
        mal_vm_construct_dispatch(vm, callee, base, count, instruction->as.call_rest_arguments.dst);
    else
        mal_vm_call_dispatch(vm, callee, this_value, base, count, instruction->as.call_rest_arguments.dst);
}

MalCompletion mal_vm_op_construct_spread(MalVm *vm, MalValue callee, MalValue arguments_array) {
    i32 base = vm->value_stack_size;
    i32 argument_count = mal_vm_marshal_spread(vm, arguments_array);
    if (argument_count < 0) {
        return vm->completion;
    }
    MalCompletion completion =
        mal_vm_construct_value(vm, callee, &vm->value_stack[base], argument_count);
    vm->value_stack_size = base;
    return completion;
}

void mal_op_construct(MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    MalValue callee = mal_op_value_operand(callable, instruction->as.construct.callee);
    i32 dst = instruction->as.construct.dst;
    const i32 *data = mal_op_instruction_data(callable, instruction->as.construct.data_offset);
    i32 argument_count = data[0];
    i32 exact_function_index = data[1];
    const i32 *arguments = &data[3];

    if (vm->value_stack_size + argument_count > vm->value_stack_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return;
    }
    i32 base = vm->value_stack_size;
    for (i32 i = 0; i < argument_count; i++) {
        vm->value_stack[base + i] = mal_op_value_operand(callable, arguments[i]);
    }
    vm->value_stack_size = base + argument_count;

    if (mal_vm_try_interp_construct_exact(
            vm, exact_function_index, callee, base, argument_count, dst)) {
        return;
    }

    mal_vm_construct_dispatch(vm, callee, base, argument_count, dst);
}

void mal_op_construct_spread(MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    MalValue callee = callable->registers[instruction->as.construct_spread.callee];
    MalValue arguments_array = callable->registers[instruction->as.construct_spread.arguments_array];
    i32 dst = instruction->as.construct_spread.dst;

    i32 base = vm->value_stack_size;
    i32 argument_count = mal_vm_marshal_spread(vm, arguments_array);
    if (argument_count < 0) {
        return;
    }

    mal_vm_construct_dispatch(vm, callee, base, argument_count, dst);
}

void mal_op_construct_spread_iterable(
    MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    MalValue callee = callable->registers[instruction->as.construct_spread_iterable.callee];
    const i32 *data = mal_op_instruction_data(callable,
        instruction->as.construct_spread_iterable.data_offset);
    MalValue iterable = callable->registers[data[0]];
    i32 prefix_count = data[1];
    i32 dst = instruction->as.construct_spread_iterable.dst;
    i32 base = vm->value_stack_size;
    if (prefix_count > vm->value_stack_capacity - base) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Maximum call stack size exceeded");
        return;
    }
    for (i32 i = 0; i < prefix_count; i++)
        vm->value_stack[base + i] = callable->registers[data[2 + i]];
    vm->value_stack_size = base + prefix_count;
    i32 argument_count = mal_vm_marshal_spread_iterable(vm, iterable);
    if (argument_count < 0) {
        vm->value_stack_size = base;
        return;
    }
    mal_vm_construct_dispatch(vm, callee, base, prefix_count + argument_count, dst);
}

// Shared by the interpreter ops and the native backend: `super(a, b)`. Constructs
// the parent with the derived new.target and BindThisValue-binds the result as
// `this`. `current_this` is the (uninitialized EMPTY) binding; on success *this_out
// receives the bound `this` (which the caller stores back into its this binding and
// the dst register). Sets vm->completion and returns it on any throw.
MalCompletion mal_vm_op_construct_super_arguments(
    MalVm *vm, MalValue parent, const MalValue *args, i32 arg_count, MalValue new_target,
    MalValue current_this, MalValue *this_out
) {
    *this_out = current_this;
    // A super() with no new.target means the derived class constructor was invoked
    // without `new` (a class constructor has no [[Call]]); that is a TypeError.
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Class constructor cannot be invoked without 'new'");
        return vm->completion;
    }
    MalCompletion completion = mal_value_is_function_object(parent)
        ? mal_vm_construct_direct_with_target(
              vm, mal_function_object_function_index(mal_value_to_function_object(parent)),
              parent, args, arg_count, new_target)
        : mal_vm_construct_value_with_target(vm, parent, args, arg_count, new_target);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        vm->completion = completion;
        return completion;
    }

    // BindThisValue checks initialization after Construct, so a repeated super()
    // still runs the parent constructor's observable side effects first.
    if (!mal_value_is_empty(current_this)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, "Super constructor may only be called once");
        return vm->completion;
    }

    // BindThisValue: the derived constructor's `this` is the object the super
    // constructor produced. A non-object result only arises from the deliberate
    // lack of primitive wrapper objects (super to Number/String/Boolean returns
    // a primitive); keep the uninitialized binding as-is in that case.
    if (mal_value_is_object(completion.value)) {
        *this_out = completion.value;
    }
    return completion;
}

MalCompletion mal_vm_op_construct_super(
    MalVm *vm, MalValue parent, MalValue arguments_array, MalValue new_target,
    MalValue current_this, MalValue *this_out
) {
    MalArrayObject *list = mal_value_is_array_object(arguments_array)
        ? mal_value_to_array_object(arguments_array) : nullptr;
    if (list != nullptr &&
        (list->length == 0 ||
         (list->elements != nullptr && list->dense_count >= list->length &&
          !list->dense_maybe_holey))) {
        // The list is this call's own fresh array, rooted by the caller and
        // unreachable from the parent, so its dense elements serve as the
        // argument vector in place.
        return mal_vm_op_construct_super_arguments(
            vm, parent, list->elements, (i32) list->length, new_target,
            current_this, this_out);
    }
    // Marshal the super arguments onto the value stack (bounds-checked); the
    // value stack is fixed-capacity, so the args pointer stays valid across the
    // construct.
    *this_out = current_this;
    i32 base = vm->value_stack_size;
    i32 argument_count = mal_vm_marshal_spread(vm, arguments_array);
    if (argument_count < 0) {
        return vm->completion;
    }
    MalCompletion completion = mal_vm_op_construct_super_arguments(
        vm, parent, &vm->value_stack[base], argument_count, new_target,
        current_this, this_out);
    vm->value_stack_size = base;
    return completion;
}

MalCompletion mal_vm_op_construct_super_explicit(
    MalVm *vm, MalValue parent, MalValue arguments_array, MalValue new_target,
    MalValue state, MalValue state_key
) {
    MalValue roots[] = {state, state_key, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalCompletion completion = mal_vm_op_construct_super(
        vm, parent, arguments_array, new_target, MAL_VALUE_EMPTY, &roots[2]);
    if (completion.kind == MAL_COMPLETION_NORMAL) {
        MalKey key;
        MalValue current_this;
        if (!mal_vm_to_property_key(vm, roots[1], &key) ||
                !mal_vm_get_property(vm, roots[0], key, &current_this)) {
            completion = vm->completion;
        } else if (!mal_value_is_empty(current_this)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE,
                "Super constructor may only be called once");
            completion = vm->completion;
        } else if (mal_value_is_object(roots[2]) &&
                !mal_vm_set_property(vm, roots[0], key, roots[2], roots[0])) {
            completion = vm->completion;
        } else {
            completion.value = roots[2];
        }
    }
    mal_gc_unroot(&span);
    return completion;
}

void mal_op_construct_super(MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    // Frames may relocate while the parent constructor runs; address the caller
    // by index for the post-construct writes rather than holding `callable`.
    i32 caller_frame_index = vm->frame_count - 1;
    const i32 *data = mal_op_instruction_data(callable, instruction->as.construct_super.data_offset);
    i32 argument_count = data[0];
    i32 base = vm->value_stack_size;
    if (argument_count > vm->value_stack_capacity - base) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return;
    }
    for (i32 i = 0; i < argument_count; i++) {
        vm->value_stack[base + i] = callable->registers[data[1 + i]];
    }
    vm->value_stack_size = base + argument_count;
    MalValue bound_this;
    MalCompletion completion = mal_vm_op_construct_super_arguments(
        vm,
        callable->registers[instruction->as.construct_super.parent],
        &vm->value_stack[base],
        argument_count,
        callable->new_target,
        callable->this_value,
        &bound_this
    );
    vm->value_stack_size = base;
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        return;
    }
    vm->frames[caller_frame_index].this_value = bound_this;
    vm->frames[caller_frame_index].registers[instruction->as.construct_super.dst] = bound_this;
}

void mal_op_construct_super_forward(MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    i32 caller_frame_index = vm->frame_count - 1;
    MalValue bound_this;
    // The frame's arguments sit below its registers on the fixed-capacity value
    // stack, so they stay put and rooted while the parent runs.
    MalCompletion completion = mal_vm_op_construct_super_arguments(
        vm,
        callable->registers[instruction->as.construct_super_forward.parent],
        callable->arguments,
        callable->argument_count,
        callable->new_target,
        callable->this_value,
        &bound_this
    );
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        return;
    }
    vm->frames[caller_frame_index].this_value = bound_this;
    vm->frames[caller_frame_index].registers[instruction->as.construct_super_forward.dst] = bound_this;
}

void mal_op_construct_super_spread(MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    // Frames may relocate while the parent constructor runs; address the caller
    // by index for the post-construct writes rather than holding `callable`.
    i32 caller_frame_index = vm->frame_count - 1;
    MalValue bound_this;
    MalCompletion completion = mal_vm_op_construct_super(
        vm,
        callable->registers[instruction->as.construct_super_spread.parent],
        callable->registers[instruction->as.construct_super_spread.arguments_array],
        callable->new_target,
        callable->this_value,
        &bound_this
    );
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        return;
    }
    vm->frames[caller_frame_index].this_value = bound_this;
    vm->frames[caller_frame_index].registers[instruction->as.construct_super_spread.dst] = bound_this;
}

void mal_op_construct_super_explicit(MalCallable *callable, const MalInstruction *instruction) {
    MalVm *vm = callable->vm;
    i32 caller_frame_index = vm->frame_count - 1;
    const i32 *data = mal_op_instruction_data(callable, instruction->as.construct_super_explicit.data_offset);
    MalCompletion completion = mal_vm_op_construct_super_explicit(
        vm,
        callable->registers[instruction->as.construct_super_explicit.parent],
        callable->registers[instruction->as.construct_super_explicit.arguments_array],
        callable->registers[data[0]],
        callable->registers[data[1]],
        callable->registers[data[2]]
    );
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        return;
    }
    vm->frames[caller_frame_index].registers[instruction->as.construct_super_explicit.dst] = completion.value;
}

void mal_op_set_this(MalCallable *callable, const MalInstruction *instruction) {
    callable->this_value = callable->registers[instruction->as.set_this.value];
}

__attribute__((cold, noinline)) void mal_vm_throw_this_before_super(MalVm *vm) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE,
        "Must call super constructor in derived class before accessing 'this'");
}

void mal_op_throw(MalCallable *callable, const MalInstruction *instruction) {
    callable->vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_THROW,
        .value = callable->registers[instruction->as.thrown.value],
    };
}

void mal_op_catch(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.caught.dst] = callable->vm->completion.value;
    callable->vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
}

static bool mal_vm_op_is_bigint_arith(MalBinaryOp op) {
    switch (op) {
        case MAL_BIN_ADD:
        case MAL_BIN_SUB:
        case MAL_BIN_MUL:
        case MAL_BIN_DIV:
        case MAL_BIN_REM:
        case MAL_BIN_POW:
        case MAL_BIN_BIT_AND:
        case MAL_BIN_BIT_OR:
        case MAL_BIN_BIT_XOR:
        case MAL_BIN_SHL:
        case MAL_BIN_SHR:
        case MAL_BIN_USHR:
            return true;
        default:
            return false;
    }
}

// Arithmetic/bitwise/shift over BigInt operands. Mixing BigInt with any non-
// BigInt (other than string concatenation via `+`) throws TypeError, matching
// the spec's refusal to implicitly convert.
static MalValue mal_vm_bigint_arith(MalVm *vm, MalBinaryOp op, MalValue left, MalValue right) {
    if (op == MAL_BIN_ADD && (mal_value_is_string(left) || mal_value_is_string(right))) {
        return mal_vm_add(vm, left, right);
    }

    if (!mal_value_is_bigint(left) || !mal_value_is_bigint(right)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot mix BigInt and other types, use explicit conversions");
        return mal_value_new_undefined();
    }

    switch (op) {
        case MAL_BIN_ADD:
        case MAL_BIN_SUB:
        case MAL_BIN_MUL:
        case MAL_BIN_DIV:
        case MAL_BIN_REM:
        case MAL_BIN_POW:
        case MAL_BIN_BIT_AND:
        case MAL_BIN_BIT_OR:
        case MAL_BIN_BIT_XOR:
        case MAL_BIN_SHL:
        case MAL_BIN_SHR:
            return mal_bigint_operations()->binary(vm, op, left, right);
        case MAL_BIN_USHR:
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "BigInts have no unsigned right shift, use >> instead");
            return mal_value_new_undefined();
        default:
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Unsupported BigInt operation");
            return mal_value_new_undefined();
    }
}

// Whether the operator's operands flow through ToNumeric (ToPrimitive(number)
// then ToNumber/ToBigInt): all arithmetic except `+` (which is ToPrimitive with
// no hint, handled separately), plus bitwise/shift. A Symbol operand therefore
// throws, and an object is reduced via valueOf/toString.
static bool mal_vm_op_is_numeric(MalBinaryOp op) {
    switch (op) {
        case MAL_BIN_SUB:
        case MAL_BIN_MUL:
        case MAL_BIN_DIV:
        case MAL_BIN_REM:
        case MAL_BIN_POW:
        case MAL_BIN_BIT_AND:
        case MAL_BIN_BIT_OR:
        case MAL_BIN_BIT_XOR:
        case MAL_BIN_SHL:
        case MAL_BIN_SHR:
        case MAL_BIN_USHR:
            return true;
        default:
            return false;
    }
}

// Whether the operator is an abstract relational comparison (`<`/`<=`/`>`/`>=`),
// which runs ToPrimitive(number) on both operands.
static bool mal_vm_op_is_relational(MalBinaryOp op) {
    return op == MAL_BIN_LT || op == MAL_BIN_LTE || op == MAL_BIN_GT || op == MAL_BIN_GTE;
}

static bool mal_vm_binary_coerce_operands(MalVm *vm, MalBinaryOp op, MalValue *left, MalValue *right) {
    if (op == MAL_BIN_ADD) {
        return mal_vm_to_primitive(vm, *left, MAL_TO_PRIMITIVE_DEFAULT, left) &&
            mal_vm_to_primitive(vm, *right, MAL_TO_PRIMITIVE_DEFAULT, right);
    } else if (mal_vm_op_is_numeric(op)) {
        return mal_vm_to_numeric(vm, *left, left) && mal_vm_to_numeric(vm, *right, right);
    } else if (mal_vm_op_is_relational(op)) {
        // IsLessThan's swapped arguments and LeftFirst flag preserve source operand order.
        if (mal_value_is_object(*left) && !mal_vm_to_primitive(vm, *left, MAL_TO_PRIMITIVE_NUMBER, left)) {
            return false;
        }
        if (mal_value_is_object(*right) && !mal_vm_to_primitive(vm, *right, MAL_TO_PRIMITIVE_NUMBER, right)) {
            return false;
        }
        if (mal_value_is_symbol(*left) || mal_value_is_symbol(*right)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert a Symbol value to a number");
            return false;
        }
    } else if (op == MAL_BIN_EQ || op == MAL_BIN_NEQ) {
        // Equality skips ToPrimitive for object/object and object/nullish pairs.
        bool left_object = mal_value_is_object(*left);
        bool right_object = mal_value_is_object(*right);
        bool left_coercible_primitive = !left_object && !mal_value_is_nil(*left);
        bool right_coercible_primitive = !right_object && !mal_value_is_nil(*right);
        if (left_object && right_coercible_primitive &&
            !mal_vm_to_primitive(vm, *left, MAL_TO_PRIMITIVE_DEFAULT, left)) {
            return false;
        }
        if (right_object && left_coercible_primitive &&
            !mal_vm_to_primitive(vm, *right, MAL_TO_PRIMITIVE_DEFAULT, right)) {
            return false;
        }
    }
    return true;
}

static MalValue mal_vm_binary_dispatch(MalVm *vm, MalBinaryOp op, MalValue left, MalValue right) {
    if ((mal_value_is_bigint(left) || mal_value_is_bigint(right)) && mal_vm_op_is_bigint_arith(op)) {
        return mal_vm_bigint_arith(vm, op, left, right);
    }

    bool mixed_bigint_string = (mal_value_is_bigint(left) && mal_value_is_string(right)) ||
        (mal_value_is_string(left) && mal_value_is_bigint(right));
    if (mixed_bigint_string && (mal_vm_op_is_relational(op) || op == MAL_BIN_EQ || op == MAL_BIN_NEQ)) {
        bool bigint_left = mal_value_is_bigint(left), valid;
        MalString *text = mal_value_to_string(bigint_left ? right : left);
        MalBigInt *parsed = mal_bigint_operations()->parse(&vm->heap,
            mal_string_code_units(text), mal_string_length(text), &valid);
        if (!valid) return mal_value_new_boolean(op == MAL_BIN_NEQ);
        if (parsed == nullptr) return mal_value_new_undefined();
        i32 order = mal_bigint_compare(mal_value_to_bigint(bigint_left ? left : right), parsed);
        if (!bigint_left) order = -order;
        bool answer = op == MAL_BIN_EQ ? order == 0 : op == MAL_BIN_NEQ ? order != 0
            : op == MAL_BIN_LT ? order < 0 : op == MAL_BIN_LTE ? order <= 0
            : op == MAL_BIN_GT ? order > 0 : order >= 0;
        return mal_value_new_boolean(answer);
    }
    switch (op) {
        case MAL_BIN_ADD:
            return mal_vm_add(vm, left, right);
        case MAL_BIN_SUB:
            return mal_ops_subtract(left, right);
        case MAL_BIN_MUL:
            return mal_ops_multiply(left, right);
        case MAL_BIN_DIV:
            return mal_ops_divide(left, right);
        case MAL_BIN_REM:
            return mal_ops_remainder(left, right);
        case MAL_BIN_POW:
            return mal_ops_exponentiate(left, right);
        case MAL_BIN_BIT_AND:
            return mal_ops_bit_and(left, right);
        case MAL_BIN_BIT_OR:
            return mal_ops_bit_or(left, right);
        case MAL_BIN_BIT_XOR:
            return mal_ops_bit_xor(left, right);
        case MAL_BIN_SHL:
            return mal_ops_shift_left(left, right);
        case MAL_BIN_SHR:
            return mal_ops_shift_right(left, right);
        case MAL_BIN_USHR:
            return mal_ops_shift_right_unsigned(left, right);
        case MAL_BIN_LT:
            return mal_ops_less_than(left, right);
        case MAL_BIN_LTE:
            return mal_ops_less_equal(left, right);
        case MAL_BIN_GT:
            return mal_ops_greater_than(left, right);
        case MAL_BIN_GTE:
            return mal_ops_greater_equal(left, right);
        case MAL_BIN_EQ:
            return mal_ops_equal(left, right);
        case MAL_BIN_NEQ:
            return mal_ops_not_equal(left, right);
        case MAL_BIN_STRICT_EQ:
            return mal_ops_strict_equal(left, right);
        case MAL_BIN_STRICT_NEQ:
            return mal_ops_strict_not_equal(left, right);
        case MAL_BIN_IN:
            return mal_vm_in_operator(vm, left, right);
        case MAL_BIN_INSTANCEOF: {
            bool result = mal_vm_instanceof(vm, left, right);
            return vm->completion.kind == MAL_COMPLETION_THROW
                ? mal_value_new_undefined()
                : mal_value_new_boolean(result);
        }
    }

    return mal_value_new_undefined();
}

/**
 * Whether a later `key in object_value` may reuse this answer: an atom string key over a
 * plain object whose whole chain is plain, so the lookup runs no user code and depends
 * only on the receiver's shape, its prototype, and the prototype-chain epoch.
 */
static bool mal_vm_has_cacheable(MalValue object_value, MalValue key_value, MalKey key) {
    if (key.kind != MAL_KEY_STRING || key.value != key_value ||
        !mal_value_to_string(key_value)->property_atom ||
        !mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT) ||
        mal_prototype_chain_epoch == 0) {
        return false;
    }
    const MalObject *object = mal_value_to_object(object_value);
    if (object->is_arguments || mal_object_has_public_overflow(object)) return false;
    for (const MalObject *cursor = mal_object_prototype(object); cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT || cursor->is_arguments) return false;
    }
    return true;
}

MalValue mal_vm_in_operator(MalVm *vm, MalValue left, MalValue right) {
    if (!mal_value_is_object(right)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot use 'in' operator on a non-object");
        return mal_value_new_undefined();
    }
    i32 cached = mal_vm_has_cached(vm, right, left);
    if (cached >= 0) return mal_value_new_boolean(cached != 0);

    MalValue roots[] = {right, left};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalKey key;
    bool present = false;
    // Key conversion can run user code, so admission follows it and precedes the lookup.
    if (mal_vm_to_property_query(vm, left, &key)) {
        roots[1] = key.value;
        bool cacheable = mal_vm_has_cacheable(right, left, key);
        present = mal_vm_has_property(vm, right, key);
        if (cacheable) {
            const MalObject *object = mal_value_to_object(right);
            *mal_vm_has_cache_row(vm, object->shape, left) = (MalHasCacheRow) {
                .shape = object->shape,
                .key = left,
                .prototype = mal_object_prototype(object),
                .epoch = mal_prototype_chain_epoch,
                .present = present,
            };
            MAL_PERF_COUNT(has_cache_fills);
        }
    }
    mal_gc_unroot(&span);
    return mal_value_new_boolean(present);
}

// Out of line so that the operations above it neither guard nor save registers for its roots.
static __attribute__((noinline)) MalValue mal_vm_binary_op_coerced(
    MalVm *vm, MalBinaryOp op, MalValue left, MalValue right
) {
    // A fresh primitive from the first coercion must survive the second coercion's reentry.
    MalValue operands[] = {left, right};
    MalRootSpan span;
    mal_gc_root(&span, operands, countof(operands));
    MalValue result = mal_vm_binary_coerce_operands(vm, op, &operands[0], &operands[1])
        ? mal_vm_binary_dispatch(vm, op, operands[0], operands[1])
        : MAL_VALUE_UNDEFINED;
    mal_gc_unroot(&span);
    return result;
}

// A proxy is the first point at which OrdinaryHasInstance can run user code.
static i32 mal_vm_try_instance_chain(MalObject **link, const MalObject *prototype) {
    while ((*link)->header.type != MAL_HEAP_PROXY_OBJECT) {
        *link = mal_object_prototype(*link);
        if (*link == prototype) return 1;
        if (*link == nullptr) return 0;
    }
    return -1;
}

static const MalObject *mal_vm_watched_instance_prototype(MalVm *vm, const MalObject *constructor) {
    u32 hash = (u32) (((u64) (uptr) constructor * UINT64_C(0x9e3779b97f4a7c15)) >> 32);
    MalBuiltinInstancePrototype *row =
        &vm->builtin_instance_prototypes[hash % countof(vm->builtin_instance_prototypes)];
    if (row->constructor == constructor) return row->prototype;

    // A native subclass may inherit @@hasInstance through another constructor.
    // The protector must cover every link up to Function.prototype's immutable method.
    const MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    for (const MalObject *holder = constructor; holder != function_prototype; holder = mal_object_prototype(holder)) {
        if (holder == nullptr || holder->header.type != MAL_HEAP_NATIVE_FUNCTION_OBJECT ||
            !holder->watched_method_proto || !mal_vm_lacks_own_has_instance(vm, holder)) return nullptr;
    }
    MalValue prototype;
    if (!mal_vm_constructor_prototype_data(vm, constructor, &prototype) ||
        !mal_value_is_object(prototype)) return nullptr;
    *row = (MalBuiltinInstancePrototype) { constructor, mal_value_to_object(prototype) };
    return row->prototype;
}

// Only the generic branch can invoke JavaScript and needs its operand roots.
static __attribute__((noinline)) MalValue mal_vm_instanceof_operator(MalVm *vm, MalValue left, MalValue right) {
    MalValue decided;
    if (mal_vm_try_default_instanceof(vm, left, right, &decided)) return decided;
    if (vm->completion.kind != MAL_COMPLETION_THROW &&
        mal_value_is_native_function_object(right) &&
        mal_vm_watched_methods_intact(vm) && mal_value_to_object(right)->watched_method_proto) {
        const MalObject *prototype = mal_vm_watched_instance_prototype(vm, mal_value_to_object(right));
        if (prototype != nullptr) {
            if (!mal_value_is_object(left)) return MAL_VALUE_FALSE;
            MalObject *link = mal_value_to_object(left);
            i32 result = mal_vm_try_instance_chain(&link, prototype);
            if (result >= 0) return mal_value_new_boolean(result != 0);
        }
    }
    return mal_vm_binary_op_coerced(vm, MAL_BIN_INSTANCEOF, left, right);
}

#if defined(__clang__) && !defined(__wasm__) && __has_attribute(musttail)
#define MAL_INSTANCEOF_TAIL __attribute__((musttail)) return
#else
#define MAL_INSTANCEOF_TAIL return
#endif

/*
 * The default case decides without a frame, using only what the caches already hold:
 * a target whose overflow table has symbol keys, or whose `prototype` slot the
 * constructor shape entries have not recorded yet, takes the full operator, which
 * looks them up and records them.
 */
MalValue mal_vm_instanceof_value(MalVm *vm, MalValue value, MalValue target) {
    if (mal_value_is_function_object(target) || mal_value_is_native_function_object(target)) {
        const MalObject *callable = mal_value_to_object(target);
        const MalTable *table = mal_object_overflow(callable);
        MalValue prototype;
        MalValue decided;
        if (mal_object_prototype(callable) ==
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]) &&
            (table == nullptr || !table->public_symbol_keys) &&
            mal_vm_try_constructor_prototype_shape(vm, callable, &prototype) &&
            mal_vm_default_instanceof_walk(value, prototype, &decided)) {
            return decided;
        }
    }
    MAL_INSTANCEOF_TAIL mal_vm_instanceof_operator(vm, value, target);
}

#undef MAL_INSTANCEOF_TAIL

// A known string needs no ToPrimitive. Root the other operand's conversion
// result alongside it before concatenation, which may allocate.
static __attribute__((noinline)) MalValue mal_vm_add_object_string(MalVm *vm, MalValue left, MalValue right) {
    MalValue operands[] = { left, right };
    MalValue *object = mal_value_is_string(left) ? &operands[1] : &operands[0];
    MalRootSpan span;
    mal_gc_root(&span, operands, countof(operands));
    MalValue result = MAL_VALUE_UNDEFINED;
    if (mal_vm_to_primitive(vm, *object, MAL_TO_PRIMITIVE_DEFAULT, object))
        result = mal_vm_add(vm, operands[0], operands[1]);
    mal_gc_unroot(&span);
    return result;
}

MalValue mal_vm_binary_op(MalVm *vm, MalBinaryOp op, MalValue left, MalValue right) {
    if (op == MAL_BIN_INSTANCEOF) return mal_vm_instanceof_operator(vm, left, right);
    if (mal_ops_is_number(left) && mal_ops_is_number(right)) {
        return mal_vm_binary_dispatch(vm, op, left, right);
    }
    // ToNumeric returns a BigInt unchanged, so BigInt arithmetic skips the rooted path.
    if (mal_value_is_bigint(left) && mal_value_is_bigint(right) && mal_vm_op_is_bigint_arith(op)) {
        return mal_vm_bigint_arith(vm, op, left, right);
    }
    // ToPrimitive of a primitive is the identity. Addition still checks Symbols
    // and performs ToString after deciding whether to concatenate.
    if (op == MAL_BIN_ADD && vm->completion.kind != MAL_COMPLETION_THROW) {
        if (mal_value_is_string(left) && mal_value_is_string(right)) {
            return mal_vm_concat_strings_known(
                vm, mal_value_to_string(left), mal_value_to_string(right));
        }
        if ((mal_value_is_string(left) && mal_value_is_object(right)) ||
            (mal_value_is_string(right) && mal_value_is_object(left))) {
            return mal_vm_add_object_string(vm, left, right);
        }
        MalValue concatenated;
        if (mal_ops_try_add_string_int32(&vm->heap, left, right, &concatenated)) {
            return concatenated;
        }
        if ((mal_value_is_string(left) && !mal_value_is_object(right)) ||
            (mal_value_is_string(right) && !mal_value_is_object(left))) {
            return mal_vm_add(vm, left, right);
        }
    }
    // ToNumeric of a String runs no user code and cannot throw or collect, so numeric
    // operators over parsed text skip the rooted path.
    if (op >= MAL_BIN_SUB && op <= MAL_BIN_USHR &&
        (mal_ops_is_number(left) || mal_value_is_string(left)) &&
        (mal_ops_is_number(right) || mal_value_is_string(right))) {
        if (mal_value_is_string(left)) left = mal_ops_string_value_to_number(mal_value_to_string(left));
        if (mal_value_is_string(right)) right = mal_ops_string_value_to_number(mal_value_to_string(right));
        return mal_vm_binary_dispatch(vm, op, left, right);
    }
    return mal_vm_binary_op_coerced(vm, op, left, right);
}

__attribute__((noinline)) MalValue mal_vm_add_number_left(MalVm *vm, f64 left, MalValue right) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (mal_ops_is_number(right)) {
        return mal_ops_number_value(left + mal_ops_number_as_f64(right));
    }
    if (!mal_value_is_object(right)) {
        return mal_vm_binary_op(vm, MAL_BIN_ADD, mal_ops_number_value(left), right);
    }

    // The primitive returned by user code can be a String or BigInt needed by the dispatcher.
    MalRootSpan span;
    mal_gc_root(&span, &right, 1);
    MalValue result = MAL_VALUE_UNDEFINED;
    if (mal_vm_to_primitive(vm, right, MAL_TO_PRIMITIVE_DEFAULT, &right)) {
        result = mal_ops_is_number(right)
            ? mal_ops_number_value(left + mal_ops_number_as_f64(right))
            : mal_vm_binary_dispatch(vm, MAL_BIN_ADD, mal_ops_number_value(left), right);
    }
    mal_gc_unroot(&span);
    return result;
}

void mal_op_binary(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.binary.dst] = mal_vm_binary_op(
        callable->vm,
        instruction->as.binary.op,
        callable->registers[instruction->as.binary.left],
        callable->registers[instruction->as.binary.right]
    );
}

MalTypeofResult mal_vm_typeof_result(MalValue value) {
    if (mal_value_is_undefined(value)) {
        return MAL_TYPEOF_UNDEFINED;
    }
    if (mal_value_is_null(value)) {
        return MAL_TYPEOF_OBJECT;
    }
    if (mal_value_is_boolean(value)) {
        return MAL_TYPEOF_BOOLEAN;
    }
    if (mal_value_is_string(value)) {
        return MAL_TYPEOF_STRING;
    }
    if (mal_value_is_symbol(value)) {
        return MAL_TYPEOF_SYMBOL;
    }
    if (mal_value_is_bigint(value)) {
        return MAL_TYPEOF_BIGINT;
    }
    if (mal_value_is_callable(value)) {
        return MAL_TYPEOF_FUNCTION;
    }
    if (mal_value_is_object(value)) {
        return MAL_TYPEOF_OBJECT;
    }

    return MAL_TYPEOF_NUMBER;
}

static MalValue mal_vm_typeof_string(MalVm *vm, MalValue value) {
    static const byte tags[MAL_TYPEOF_RESULT_COUNT][sizeof("undefined")] = {
        [MAL_TYPEOF_UNDEFINED] = "undefined",
        [MAL_TYPEOF_OBJECT] = "object",
        [MAL_TYPEOF_BOOLEAN] = "boolean",
        [MAL_TYPEOF_NUMBER] = "number",
        [MAL_TYPEOF_STRING] = "string",
        [MAL_TYPEOF_SYMBOL] = "symbol",
        [MAL_TYPEOF_BIGINT] = "bigint",
        [MAL_TYPEOF_FUNCTION] = "function",
    };
    return mal_value_from_string(mal_intrinsic_static_ascii(vm, tags[mal_vm_typeof_result(value)]));
}

// Value-returning core of a unary operator, shared by mal_op_unary and the
// compiled backend. Unary `+` on a BigInt throws (via vm->completion); the
// numeric unary ops (`-`/`+`/`~`) run their operand through ToNumeric (so an
// object's valueOf/toString and a Symbol's TypeError are honored) before the
// per-type arithmetic.
MalValue mal_vm_unary_op(MalVm *vm, MalUnaryOp op, MalValue value) {
    // UpdateExpression coercion: ToNumeric keeps a BigInt as a BigInt (unlike
    // unary `+`), running an object's valueOf and throwing on a Symbol exactly
    // once. INCREMENT/DECREMENT then act on that already-numeric value.
    if (op == MAL_UNARY_TO_NUMERIC) {
        MalValue numeric;
        if (!mal_vm_to_numeric(vm, value, &numeric)) {
            return mal_value_new_undefined();
        }
        return numeric;
    }
    if (op == MAL_UNARY_INCREMENT || op == MAL_UNARY_DECREMENT) {
        if (mal_value_is_bigint(value)) {
            return mal_bigint_operations()->unary(vm, op, value);
        }
        f64 unit = op == MAL_UNARY_INCREMENT ? 1.0 : -1.0;
        return mal_value_from_f64_convert_nan(mal_ops_to_number(value) + unit);
    }
    if (op == MAL_UNARY_NEGATE || op == MAL_UNARY_PLUS || op == MAL_UNARY_BIT_NOT) {
        if (mal_value_is_object(value) || mal_value_is_symbol(value)) {
            if (!mal_vm_to_numeric(vm, value, &value)) {
                return mal_value_new_undefined();
            }
        }
    }

    switch (op) {
        case MAL_UNARY_NOT:
            return mal_value_new_boolean(!mal_value_is_truthy(value));
        case MAL_UNARY_NEGATE:
            if (mal_value_is_bigint(value)) {
                return mal_bigint_operations()->unary(vm, op, value);
            }
            if (mal_value_is_int32(value) && mal_value_to_i32(value) != 0 && mal_value_to_i32(value) != INT32_MIN) {
                return mal_value_from_i32(-mal_value_to_i32(value));
            }
            // Keeps -0 and -INT32_MIN exact by going through f64.
            return mal_value_from_f64_convert_nan(-mal_ops_to_number(value));
        case MAL_UNARY_PLUS:
            if (mal_value_is_bigint(value)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Cannot convert a BigInt value to a number");
                return mal_value_new_undefined();
            }
            if (mal_value_is_string(value)) {
                return mal_ops_string_value_to_number(mal_value_to_string(value));
            }
            return mal_ops_number_value(mal_ops_to_number(value));
        case MAL_UNARY_BIT_NOT:
            if (mal_value_is_bigint(value)) {
                return mal_bigint_operations()->unary(vm, op, value);
            }
            return mal_ops_bit_xor(value, mal_value_from_i32(-1));
        case MAL_UNARY_STRING_LENGTH:
            if (mal_value_is_int32(value)) {
                return mal_value_from_i32((i32) mal_number_int32_decimal_length(mal_value_to_i32(value)));
            }
            [[fallthrough]];
        case MAL_UNARY_TO_STRING: {
            MalString *string;
            if (!mal_vm_to_string(vm, value, &string)) {
                return mal_value_new_undefined();
            }
            return op == MAL_UNARY_STRING_LENGTH
                ? mal_value_from_i32((i32) mal_string_length(string))
                : mal_value_from_string(string);
        }
        case MAL_UNARY_TYPEOF:
            return mal_vm_typeof_string(vm, value);
        case MAL_UNARY_TO_NUMERIC:
        case MAL_UNARY_INCREMENT:
        case MAL_UNARY_DECREMENT:
            break;
    }

    return mal_value_new_undefined();
}

void mal_op_unary(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.unary.dst] = mal_vm_unary_op(
        callable->vm,
        instruction->as.unary.op,
        callable->registers[instruction->as.unary.src]
    );
}

void mal_op_typeof_compare(MalCallable *callable, const MalInstruction *instruction) {
    bool result = mal_vm_typeof_compare(
        callable->registers[instruction->as.typeof_compare.src],
        instruction->as.typeof_compare.expected
    );
    callable->registers[instruction->as.typeof_compare.dst] =
        mal_value_new_boolean(instruction->as.typeof_compare.negated ? !result : result);
}

void mal_op_store_global(MalCallable *callable, const MalInstruction *instruction) {
    callable->vm->globals[instruction->as.store_global.index] = callable->registers[instruction->as.store_global.src];
}

void mal_op_load_global(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.load_global.dst] = callable->vm->globals[instruction->as.load_global.index];
}

void mal_op_load_primordial(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.load_intrinsic.dst] = mal_vm_load_primordial(callable->vm, instruction->as.load_intrinsic.intrinsic);
}

void mal_op_load_intrinsic(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.load_intrinsic.dst] = callable->vm->intrinsics[instruction->as.load_intrinsic.intrinsic];
}

static bool mal_vm_key_is_prototype(MalKey key) {
    if (key.kind != MAL_KEY_STRING || !mal_value_is_string(key.value)) {
        return false;
    }

    return mal_string_equals_ascii(mal_value_to_string(key.value), "prototype");
}

static bool mal_vm_key_is_legacy_function_property(MalKey key) {
    if (key.kind != MAL_KEY_STRING || !mal_value_is_string(key.value)) return false;
    const MalString *name = mal_value_to_string(key.value);
    return mal_string_equals_ascii(name, "caller") || mal_string_equals_ascii(name, "arguments");
}

/*
 * Sloppy ordinary functions own `arguments` and `caller` as non-writable null data
 * properties, as V8, SpiderMonkey and JavaScriptCore define them, so reading them
 * never reaches %Function.prototype%'s %ThrowTypeError% accessors. They appear
 * with the lazy `prototype`, ahead of it in own-key order.
 */
static bool mal_vm_function_has_legacy_properties(const MalFunction *function) {
    return function->kind == MAL_FUNCTION_KIND_NORMAL && function->has_prototype &&
        !function->is_class_constructor && (!function->strict || function->binds_sloppy_this);
}

/**
 * Whether a function object is a generator (its definition's kind).
 */
static bool mal_vm_function_is_generator(MalVm *vm, MalValue function_value) {
    if (!mal_value_is_function_object(function_value)) {
        return false;
    }

    i32 index = mal_function_object_function_index(mal_value_to_function_object(function_value));
    return mal_vm_function(vm, index)->kind == MAL_FUNCTION_KIND_GENERATOR;
}

/**
 * Script functions get their prototype property created lazily on first use.
 * Ordinary functions get the spec-mandated constructor back reference and an
 * %Object.prototype%-backed object; generator functions get a
 * %GeneratorPrototype%-backed object with no constructor.
 */
MalValue mal_vm_function_prototype(MalVm *vm, MalValue function_value) {
    MalObject *function = mal_value_to_object(function_value);
    MalFunctionObject *function_object = mal_value_is_function_object(function_value)
        ? mal_value_to_function_object(function_value)
        : nullptr;
    MalKey key = mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_PROTOTYPE);

    MalPropertyLookup lookup = mal_object_get_own(function, key);
    bool lazy_native = lookup.present && mal_native_function_lazy_prototype(function, lookup.desc);
    if (lookup.present && !lazy_native) {
        return lookup.desc.value;
    }

    MalFunctionKind kind = MAL_FUNCTION_KIND_NORMAL;
    bool is_class_constructor = false;
    u8 lazy_keys = 0;
    if (function_object != nullptr) {
        i32 index = mal_function_object_function_index(function_object);
        const MalFunction *definition = mal_vm_function(vm, index);
        kind = definition->kind;
        is_class_constructor = definition->is_class_constructor;
        if (!is_class_constructor && definition->has_prototype && kind != MAL_FUNCTION_KIND_ASYNC) {
            lazy_keys = MAL_FUNCTION_OWN_PROTOTYPE;
        }
        if (mal_vm_function_has_legacy_properties(definition)) {
            MalPropertyDesc legacy = mal_intrinsic_data_desc(mal_value_new_null(), MAL_PROPERTY_NONE);
            MalKey arguments = mal_intrinsic_string_key(vm, (const byte *) "arguments");
            bool new_arguments = !mal_object_get_own(function, arguments).present;
            if (mal_object_define_own(function, arguments, &legacy) == MAL_DEFINE_OWN_APPLIED && new_arguments) {
                lazy_keys |= MAL_FUNCTION_OWN_ARGUMENTS;
            }
            MalKey caller = mal_intrinsic_string_key(vm, (const byte *) "caller");
            bool new_caller = !mal_object_get_own(function, caller).present;
            if (mal_object_define_own(function, caller, &legacy) == MAL_DEFINE_OWN_APPLIED && new_caller) {
                lazy_keys |= MAL_FUNCTION_OWN_CALLER;
            }
        }
    }
    bool is_generator_kind = kind == MAL_FUNCTION_KIND_GENERATOR || kind == MAL_FUNCTION_KIND_ASYNC_GENERATOR;

    MalIntrinsic parent_slot = kind == MAL_FUNCTION_KIND_ASYNC_GENERATOR ? MAL_INTRINSIC_ASYNC_GENERATOR_PROTOTYPE
        : kind == MAL_FUNCTION_KIND_GENERATOR                            ? MAL_INTRINSIC_GENERATOR_PROTOTYPE
                                                                         : MAL_INTRINSIC_OBJECT_PROTOTYPE;
#if MAL_REALMS
    MalRealm *realm = lazy_native ? mal_vm_callee_realm(vm, function_value)
        : function_object != nullptr ? function_object->realm : nullptr;
    MalValue parent_value = realm != nullptr ? realm->intrinsics[parent_slot] : vm->intrinsics[parent_slot];
#else
    MalValue parent_value = vm->intrinsics[parent_slot];
#endif
    MalObject *parent = mal_value_to_object(parent_value);
    MalValue roots[] = {function_value, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *prototype = mal_object_new(&vm->heap, parent);
    roots[1] = mal_value_from_object(prototype);
    if (!is_generator_kind) {
        mal_intrinsic_define_data(vm, prototype, "constructor", function_value, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }

    // MakeConstructor: a class constructor's prototype is non-writable (and
    // non-configurable, non-enumerable); an ordinary function's is writable.
    MalPropertyDesc desc = mal_intrinsic_data_desc(
        mal_value_from_object(prototype), is_class_constructor ? 0 : MAL_PROPERTY_WRITABLE);
    if (lazy_native) {
        mal_object_materialize_native_prototype(function, key, desc.value);
    } else if (mal_object_define_own(function, key, &desc) == MAL_DEFINE_OWN_APPLIED && lazy_keys != 0) {
        function_object->initial_own_keys |= lazy_keys;
    }
    mal_gc_unroot(&root);
    return desc.value;
}

static bool mal_vm_value_is_number(MalValue value) {
    return mal_ops_is_number(value);
}

/**
 * Resolve the synthetic properties that have no backing slot in the ordinary
 * property tables: array length and the lazily
 * materialized script function prototype. Shared by load, `in`, and delete so
 * the three operators agree on what exists.
 */
static bool mal_vm_resolve_synthetic_property(MalVm *vm, MalValue object_value, MalKey key, MalValue *value_out) {
    if (mal_value_is_array_object(object_value) && mal_array_key_is_length(key)) {
        *value_out = mal_value_from_u32(mal_array_object_length(mal_value_to_array_object(object_value)));
        return true;
    }

    // Integer-indexed TypedArray reads bypass the property table. Only in-bounds
    // indices resolve here; an out-of-bounds index is not an own property, so it
    // falls through to the ordinary (empty) lookup, yielding undefined and a
    // correct `in` result.
    if (mal_value_is_typed_array_object(object_value) && key.kind == MAL_KEY_INDEX) {
        MalTypedArrayObject *array = mal_value_to_typed_array_object(object_value);
        u32 index = mal_key_index_value(key);
        if (index < mal_typed_array_object_length(array)) {
            *value_out = mal_typed_array_object_get(vm, array, index);
            return vm->completion.kind != MAL_COMPLETION_THROW;
        }
    }

    if (mal_value_is_callable(object_value)) {
        // length and name are materialized as real own data properties at
        // function creation (function_object.c / mal_vm_op_create_function /
        // Function.prototype.bind), so the reflective machinery and delete see
        // them; they are deliberately NOT resolved synthetically here.
        // The legacy pair materializes with `prototype`; the ordinary Get then finds it.
        if (mal_value_is_function_object(object_value) &&
            mal_vm_key_is_legacy_function_property(key) &&
            mal_vm_script_function_has_prototype(vm, object_value) &&
            !mal_object_get_own(mal_value_to_object(object_value), key).present) {
            mal_vm_function_prototype(vm, object_value);
            return false;
        }
        if (mal_value_is_function_object(object_value) && mal_vm_key_is_prototype(key)) {
            // A user-defined own `prototype` (a data value or accessor installed
            // via defineProperty/assignment) overrides the synthetic default:
            // defer to the ordinary [[Get]] so an accessor's getter actually runs
            // and a replaced data value is read.
            if (mal_object_get_own(mal_value_to_object(object_value), key).present) {
                return false;
            }
            // Methods, getters, setters and arrows are not constructors and own
            // no `prototype`; async (non-generator) functions likewise. Only
            // constructors and generators materialize one.
            i32 function_index = mal_function_object_function_index(mal_value_to_function_object(object_value));
            const MalFunction *fn = mal_vm_function(vm, function_index);
            if (fn->has_prototype && fn->kind != MAL_FUNCTION_KIND_ASYNC) {
                *value_out = mal_vm_function_prototype(vm, object_value);
                return true;
            }
        }
    }

    if (mal_value_is_module_namespace_object(object_value)) {
        MalModuleNamespaceObject *ns = mal_value_to_module_namespace_object(object_value);
        if (!mal_module_namespace_ensure_for_key(vm, ns, key)) return false;

        // The phase-specific tag remains non-enumerable and non-configurable.
        MalKey tag = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG);
        if (key.kind == MAL_KEY_SYMBOL && key.value == tag.value) {
            *value_out = mal_value_from_string(
                mal_intrinsic_ascii(vm, ns->deferred ? "Deferred Module" : "Module"));
            return true;
        }

        // An export reads its live global slot, which may still be the TDZ
        // sentinel: the GET path turns that into a ReferenceError, while
        // HasProperty and delete must report the export as present without throwing.
        i32 export_index = mal_module_namespace_export_for_key(ns, key);
        if (export_index >= 0) {
            *value_out = mal_module_namespace_read(vm, &ns->exports[export_index]);
            return true;
        }
    }

    return false;
}

static bool mal_vm_get_from_prototype_slot(MalVm *vm, MalIntrinsic prototype_slot, MalValue receiver, MalKey key, MalValue *out) {
    MalPropertyResolution resolution = mal_object_resolve_property(
        mal_value_to_object(vm->intrinsics[prototype_slot]),
        key
    );
    if (!resolution.found) {
        *out = mal_value_new_undefined();
        return true;
    }

    if (mal_native_function_lazy_prototype(resolution.holder, resolution.desc)) {
        *out = mal_vm_function_prototype(vm, mal_value_from_object(resolution.holder));
        return true;
    }
    return mal_vm_desc_read(vm, resolution.desc, receiver, out);
}

// A null name selects @@toPrimitive. Until an object keeps @@toPrimitive in its
// shape, a table that has never held a public symbol proves the hook is absent.
static bool mal_vm_get_primitive_method(
    MalVm *vm, MalValue receiver, const byte *ordinary_name, MalValue *out
) {
    for (MalObject *object = mal_value_to_object(receiver); object != nullptr;
         object = mal_object_prototype(object)) {
        if (object->header.type != MAL_HEAP_OBJECT) {
            MalKey key = ordinary_name != nullptr ? mal_intrinsic_static_string_key(vm, ordinary_name)
                : mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_PRIMITIVE);
            return mal_vm_get_property_with_receiver(vm, mal_value_from_object(object), key, receiver, out);
        }
        MalPropertyLookup own;
        if (ordinary_name != nullptr) {
            own = mal_object_get_own_static(vm, object, ordinary_name);
        } else {
            MalKey key = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_PRIMITIVE);
            if (mal_value_to_symbol(key.value)->shape_resident) {
                own = mal_object_get_own(object, key);
            } else {
                const MalTable *table = mal_object_overflow(object);
                if (table == nullptr || !table->public_symbol_keys) continue;
                own = mal_property_lookup(table, key);
            }
        }
        if (own.present) return mal_vm_desc_read(vm, own.desc, receiver, out);
    }
    *out = MAL_VALUE_UNDEFINED;
    return true;
}

bool mal_vm_to_primitive(MalVm *vm, MalValue value, MalToPrimitiveHint hint, MalValue *out) {
    if (!mal_value_is_object(value)) {
        *out = value;
        return true;
    }

    // A @@toPrimitive method, if present, takes precedence and is given the
    // hint string ("default"/"number"/"string").
    MalValue exotic;
    if (!mal_vm_get_primitive_method(vm, value, nullptr, &exotic)) return false;
    if (!mal_value_is_nil(exotic)) {
        if (!mal_value_is_callable(exotic)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Symbol.toPrimitive is not a function");
            return false;
        }
        const byte *hint_name = hint == MAL_TO_PRIMITIVE_STRING
            ? "string"
            : (hint == MAL_TO_PRIMITIVE_NUMBER ? "number" : "default");
        MalValue hint_value = mal_value_from_string(mal_intrinsic_static_ascii(vm, hint_name));
        MalCompletion result = mal_vm_call_value(vm, exotic, value, &hint_value, 1);
        if (result.kind != MAL_COMPLETION_NORMAL) {
            return false;
        }
        if (mal_value_is_object(result.value)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert object to primitive value");
            return false;
        }
        *out = result.value;
        return true;
    }

    // OrdinaryToPrimitive: a string hint tries toString first, otherwise
    // valueOf leads (default and number hints share this order).
    const byte *methods[2];
    if (hint == MAL_TO_PRIMITIVE_STRING) {
        methods[0] = "toString";
        methods[1] = "valueOf";
    } else {
        methods[0] = "valueOf";
        methods[1] = "toString";
    }
    for (i32 i = 0; i < 2; i++) {
        MalValue method;
        if (!mal_vm_get_primitive_method(vm, value, methods[i], &method)) {
            return false;
        }
        if (mal_value_is_callable(method)) {
            MalCompletion result = mal_vm_call_value(vm, method, value, nullptr, 0);
            if (result.kind != MAL_COMPLETION_NORMAL) {
                return false;
            }
            if (!mal_value_is_object(result.value)) {
                *out = result.value;
                return true;
            }
        }
    }

    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert object to primitive value");
    return false;
}

bool mal_vm_to_number(MalVm *vm, MalValue value, f64 *out) {
    // Numbers dominate coercion-heavy native call sites (Math, typed views,
    // string indices, and Date fields). Avoid the cross-TU ToPrimitive call
    // and its object test when the value is already known to be a Number.
    if (mal_ops_is_number(value)) {
        *out = mal_ops_number_as_f64(value);
        return true;
    }

    // Objects first go through ToPrimitive(number): @@toPrimitive, else the
    // OrdinaryToPrimitive order valueOf → toString.
    MalValue primitive = value;
    if (mal_value_is_object(value)) {
        if (!mal_vm_to_primitive(vm, value, MAL_TO_PRIMITIVE_NUMBER, &primitive)) {
            return false;
        }
    }

    // ToNumber proper: BigInt and Symbol are not convertible.
    if (mal_value_is_bigint(primitive)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert a BigInt value to a number");
        return false;
    }
    if (mal_value_is_symbol(primitive)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert a Symbol value to a number");
        return false;
    }

    *out = mal_ops_to_number(primitive);
    return true;
}

bool mal_vm_to_string(MalVm *vm, MalValue value, MalString **out) {
    // String arguments dominate constructors, property helpers, URI methods,
    // and symbol-registry traffic. Preserve the existing string object and
    // avoid generic ToPrimitive dispatch for every primitive input.
    if (mal_value_is_string(value)) {
        *out = mal_value_to_string(value);
        return true;
    }

    // ToString(object) is ToPrimitive(string) then ToString of the primitive.
    MalValue primitive = value;
    if (mal_value_is_object(value)) {
        if (!mal_vm_to_primitive(vm, value, MAL_TO_PRIMITIVE_STRING, &primitive)) {
            return false;
        }
    }

    // A Symbol has no string coercion (only String(sym) / sym.toString()).
    if (mal_value_is_symbol(primitive)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert a Symbol value to a string");
        return false;
    }

    *out = mal_ops_to_string(&vm->heap, primitive);
    return *out != nullptr;
}

bool mal_vm_to_numeric(MalVm *vm, MalValue value, MalValue *out) {
    if (mal_ops_is_number(value) || mal_value_is_bigint(value)) {
        *out = value;
        return true;
    }
    // ToNumeric: ToPrimitive(number); a BigInt primitive stays a BigInt, every
    // other primitive goes through ToNumber.
    MalValue primitive;
    if (!mal_vm_to_primitive(vm, value, MAL_TO_PRIMITIVE_NUMBER, &primitive)) {
        return false;
    }

    if (mal_value_is_bigint(primitive)) {
        *out = primitive;
        return true;
    }

    if (mal_value_is_symbol(primitive)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert a Symbol value to a number");
        return false;
    }

    *out = mal_ops_number_value(mal_ops_to_number(primitive));
    return true;
}

/**
 * OrdinaryGet with a proxy-aware prototype chain. Walks ordinary prototype links
 * (own table lookup at each, like mal_object_resolve_property); on reaching a
 * proxy link it delegates the remainder of the lookup to the proxy's [[Get]]
 * (its trap or forwarding), passing the original receiver. A plain
 * mal_object_resolve_property treats a proxy as an ordinary (empty) object, so an
 * object inheriting from a proxy would never see the proxy's exposed properties.
 * Returns false with a pending throw on an abrupt trap; on a clean miss returns
 * true with *out left as the caller's undefined.
 */
static bool mal_vm_ordinary_get(MalVm *vm, MalObject *start, MalKey key, MalValue receiver, MalValue *out) {
    for (MalObject *cursor = start; cursor != nullptr;) {
        bool present;
        MalPropertyDesc desc;
        if (cursor->header.type == MAL_HEAP_OBJECT &&
                   cursor->shape->inline_count == 0 && mal_object_overflow(cursor) != nullptr) {
            MalPropertyRead read = mal_property_read(mal_object_overflow(cursor), key);
            if (read.kind == MAL_PROPERTY_READ_DATA) {
                *out = read.value;
                return true;
            }
            if (read.kind == MAL_PROPERTY_READ_ACCESSOR) {
                desc = (MalPropertyDesc) {
                    .flags = MAL_PROPERTY_ACCESSOR,
                    .getter = read.value,
                };
                present = true;
            } else {
                present = false;
            }
        } else if (
            cursor->shape->inline_count == 0 && mal_object_overflow(cursor) == nullptr &&
            !(key.kind == MAL_KEY_INDEX &&
              (cursor->header.type == MAL_HEAP_ARRAY_OBJECT || mal_object_is_arguments(cursor)))
        ) {
            present = false;
        } else {
            MalPropertyLookup lookup = mal_object_get_own(cursor, key);
            present = lookup.present;
            desc = lookup.desc;
        }
        if (present) {
            if (mal_native_function_lazy_prototype(cursor, desc)) {
                *out = mal_vm_function_prototype(vm, mal_value_from_object(cursor));
                return true;
            }
            return mal_vm_desc_read(vm, desc, receiver, out);
        }
        MalObject *parent = mal_object_get_prototype(cursor);
        if (parent == nullptr) {
            return true;
        }
        if (parent->header.type != MAL_HEAP_OBJECT) {
            // OrdinaryGet delegates to an exotic prototype's actual [[Get]], so
            // Proxy traps and synthetic own properties remain observable.
            return mal_vm_get_property_with_receiver(
                vm, mal_value_from_object(parent), key, receiver, out);
        }
        cursor = parent;
    }
    return true;
}

bool mal_vm_get_property(MalVm *vm, MalValue object_value, MalKey key, MalValue *out) {
    return mal_vm_get_property_with_receiver(vm, object_value, key, object_value, out);
}

bool mal_vm_get_property_with_receiver(MalVm *vm, MalValue object_value, MalKey key, MalValue receiver, MalValue *out) {
    *out = mal_value_new_undefined();

    // A proxy routes [[Get]] through its handler trap (or its target).
    if (mal_value_is_proxy_object(object_value)) {
        return mal_proxy_traps.get(vm, mal_value_to_proxy_object(object_value), key, receiver, out);
    }

    if (mal_value_is_nil(object_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot read properties of null or undefined");
        return false;
    }

    // Primitive receivers resolve against their prototype intrinsic, with
    // string length and index reads answered by the string itself.
    if (!mal_value_is_object(object_value)) {
        if (mal_value_is_string(object_value)) {
            MalString *string = mal_value_to_string(object_value);
            if (mal_array_key_is_length(key)) {
                *out = mal_value_from_i32((i32) mal_string_length(string));
                return true;
            }

            if (key.kind == MAL_KEY_INDEX) {
                u32 index = mal_key_index_value(key);
                if ((usize) index < mal_string_length(string)) {
                    *out = mal_vm_string_index_value(vm, string, (usize) index);
                    return true;
                }
                // Indices past the length are not own, so they are inherited.
                if (mal_vm_array_elements_intact(vm)) return true;
            }

            return mal_vm_get_from_prototype_slot(vm, MAL_INTRINSIC_STRING_PROTOTYPE, receiver, key, out);
        }

        if (mal_vm_value_is_number(object_value)) {
            return mal_vm_get_from_prototype_slot(vm, MAL_INTRINSIC_NUMBER_PROTOTYPE, receiver, key, out);
        }

        if (mal_value_is_boolean(object_value)) {
            return mal_vm_get_from_prototype_slot(vm, MAL_INTRINSIC_BOOLEAN_PROTOTYPE, receiver, key, out);
        }

        if (mal_value_is_symbol(object_value)) {
            return mal_vm_get_from_prototype_slot(vm, MAL_INTRINSIC_SYMBOL_PROTOTYPE, receiver, key, out);
        }

        if (mal_value_is_bigint(object_value)) {
            return mal_vm_get_from_prototype_slot(vm, MAL_INTRINSIC_BIGINT_PROTOTYPE, receiver, key, out);
        }

        return true;
    }

    // Fast path: a present dense array element is an own writable data property,
    // so return it directly — skipping the synthetic/string-exotic/resolve machinery
    // and the prototype walk. A miss (hole or out-of-range) falls through to the full
    // path, which consults the prototype chain. This is the arr[i] read hot path.
    if (key.kind == MAL_KEY_INDEX && mal_value_heap_type(object_value) == MAL_HEAP_ARRAY_OBJECT) {
        const MalArrayObject *array = (const MalArrayObject *) mal_value_to_object(object_value);
        u32 index = mal_key_index_value(key);
        if (mal_array_object_dense_get(array, index, out)) {
            return true;
        }
    }

    // Mapped arguments overlay their parameter cells on stored own properties.
    // Neither receiver needs the synthetic-property probes below.
    if (mal_value_heap_type(object_value) == MAL_HEAP_OBJECT ||
        mal_value_heap_type(object_value) == MAL_HEAP_ARGUMENTS_OBJECT) {
        return mal_vm_ordinary_get(vm, mal_value_to_object(object_value), key, receiver, out);
    }

    MalValue synthetic;
    if (mal_vm_resolve_synthetic_property(vm, object_value, key, &synthetic)) {
        if (mal_value_is_empty(synthetic)) {
            // A module-namespace export read while its binding is in the TDZ.
            mal_vm_throw_error(
                vm,
                MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE,
                "Cannot access module export before initialization"
            );
            *out = mal_value_new_undefined();
            return true;
        }
        *out = synthetic;
        return true;
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;

    // Integer-indexed exotic [[Get]] owns every canonical numeric key. Invalid
    // and out-of-bounds indices return undefined without consulting the
    // prototype chain.
    if (mal_value_is_typed_array_object(object_value) &&
        (key.kind == MAL_KEY_INDEX ||
         (key.kind == MAL_KEY_STRING &&
          mal_vm_string_is_canonical_numeric_index(
              vm, mal_value_to_string(key.value))))) {
        return true;
    }

    // A String wrapper exposes its [[StringData]] code units as own integer-
    // indexed single-char data properties plus a non-writable, non-configurable
    // own `length`. Other wrapper kinds (Number/Boolean/Symbol/BigInt) are
    // ordinary objects and fall through. An out-of-bounds index or any other key
    // falls through to the ordinary table + prototype-chain resolution below.
    MalPropertyDesc string_exotic;
    if (mal_primitive_wrapper_string_exotic_own(&vm->heap, mal_value_to_object(object_value), key, &string_exotic)) {
        return mal_vm_desc_read(vm, string_exotic, receiver, out);
    }

    return mal_vm_ordinary_get(vm, mal_value_to_object(object_value), key, receiver, out);
}

/**
 * Spec HasProperty(O, P): consults synthetic properties (array length, callable
 * prototype, in-bounds typed-array indices) and the ordinary prototype chain.
 * The caller has already verified O is an object.
 */
bool mal_vm_has_property(MalVm *vm, MalValue object_value, MalKey key) {
    // A proxy routes [[HasProperty]] through its handler trap (or its target).
    if (mal_value_is_proxy_object(object_value)) {
        return mal_proxy_traps.has(vm, mal_value_to_proxy_object(object_value), key);
    }

    MalValue synthetic;
    if (mal_vm_resolve_synthetic_property(vm, object_value, key, &synthetic)) {
        return true;
    }

    // Integer-indexed exotic [[HasProperty]] answers every canonical numeric
    // index itself. An invalid or out-of-bounds index is false; it must not fall
    // through to a same-named property on the TypedArray prototype.
    if (mal_value_is_typed_array_object(object_value) &&
        (key.kind == MAL_KEY_INDEX ||
         (key.kind == MAL_KEY_STRING &&
          mal_vm_string_is_canonical_numeric_index(
              vm, mal_value_to_string(key.value))))) {
        return false;
    }

    // String wrapper exotic index/length own properties precede the prototype
    // chain; forEach/indexOf and friends probe HasProperty per index.
    MalPropertyDesc string_exotic;
    if (mal_primitive_wrapper_string_exotic_own(&vm->heap, mal_value_to_object(object_value), key, &string_exotic)) {
        return true;
    }

    for (MalObject *cursor = mal_value_to_object(object_value); cursor != nullptr;) {
        if (mal_object_get_own(cursor, key).present) {
            return true;
        }
        MalObject *parent = mal_object_get_prototype(cursor);
        if (parent == nullptr) {
            return false;
        }
        if (parent->header.type != MAL_HEAP_OBJECT) {
            // OrdinaryHasProperty delegates to an exotic prototype's actual
            // [[HasProperty]], rather than flattening it into table probes.
            return mal_vm_has_property(vm, mal_value_from_object(parent), key);
        }
        cursor = parent;
    }
    return false;
}

// ArraySetLength value handling (10.4.2.4 steps 3-15): ToUint32 must round-trip
// ToNumber (a fractional/negative/NaN/>= 2^32 length is a RangeError; ToNumber
// runs user coercion and may throw). A non-writable length only accepts its
// current value. Returns false (and on RangeError/abrupt, sets vm->completion)
// when the length is not fully set; a non-configurable element can block the
// shrink, leaving length at that element + 1.
static bool mal_vm_array_set_length(MalVm *vm, MalArrayObject *array, MalValue value) {
    f64 uint32_number;
    if (!mal_vm_to_number(vm, value, &uint32_number)) {
        return false;
    }
    u32 new_length = mal_ops_number_to_uint32(uint32_number);
    f64 number_length;
    if (!mal_vm_to_number(vm, value, &number_length)) {
        return false;
    }
    if ((f64) new_length != number_length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid array length");
        return false;
    }
    if (!array->length_writable && new_length != mal_array_object_length(array)) {
        return false;
    }
    mal_array_object_set_length(array, new_length);
    return mal_array_object_length(array) == new_length;
}

static bool mal_vm_locked_primordial_allows_set(
    MalValue target, MalKey key
) {
    MalPropertyLookup own =
        mal_object_get_own(mal_value_to_object(target), key);
    return own.present &&
        (own.desc.flags & MAL_PROPERTY_ACCESSOR) &&
        (own.desc.flags & MAL_PROPERTY_LOCKED_SETTER) &&
        mal_value_is_callable(own.desc.setter);
}

bool mal_vm_set_process_env(MalVm *vm, MalValue env, MalKey key, MalValue value) {
    if (key.kind == MAL_KEY_SYMBOL) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Environment keys must be strings");
        return false;
    }
    MalValue roots[] = {env, key.value, value};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalString *string;
    bool applied = false;
    if (mal_vm_to_string(vm, value, &string)) {
        roots[2] = mal_value_from_string(string);
        MalPropertyDesc desc = mal_intrinsic_data_desc(
            roots[2], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        applied = mal_object_define_own(mal_value_to_object(env), key, &desc) ==
            MAL_DEFINE_OWN_APPLIED;
    }
    mal_gc_unroot(&root);
    return applied;
}

bool mal_vm_array_prototype_allows_index(
    const MalObject *prototype, u32 index, const MalObject *clean_prototype
) {
    MalKey key = mal_key_index(index);
    // An intact intrinsic tail contains no indexed property. Only the links
    // before it can intercept this [[Set]].
    for (const MalObject *cursor = prototype;
         cursor != nullptr && cursor != clean_prototype; cursor = mal_object_prototype(cursor)) {
        // A Proxy can intercept even an absent index. Other exotics can synthesize
        // indexed descriptors that ordinary property storage cannot see.
        if (cursor->header.type != MAL_HEAP_OBJECT && cursor->header.type != MAL_HEAP_ARRAY_OBJECT) {
            return false;
        }
        MalPropertyLookup own = mal_object_get_own(cursor, key);
        if (own.present) {
            if (!mal_vm_can_overwrite_data(own.desc.flags)) return false;
            break;
        }
    }
    return true;
}

bool mal_vm_array_try_store_index_slow(MalArrayObject *arr, u32 index, MalValue value) {
    return mal_vm_array_try_store_proven_index(arr, index, value);
}

bool mal_vm_array_try_store_number_key(MalArrayObject *arr, MalValue key, MalValue value) {
    return mal_ops_is_number(key) &&
        mal_vm_array_try_store(arr, mal_ops_number_as_f64(key), value);
}

static void mal_vm_update_mapped_parameter(MalArgumentsObject *arguments, MalKey key, MalValue value) {
    i32 slot = mal_arguments_object_mapped_slot(arguments, key);
    if (slot >= 0) {
        mal_arguments_object_write_parameter(arguments, slot, value);
    }
}

/**
 * Spec [[Set]] returning the boolean success (never throwing on a plain
 * rejection) used by Reflect.set: an accessor invokes its setter with the
 * receiver, a writable data property (or absent property) is created/updated on
 * the receiver. A throwing user setter propagates through vm->completion.
 */
bool mal_vm_set_property(MalVm *vm, MalValue target, MalKey key, MalValue value, MalValue receiver) {
    // A proxy routes [[Set]] through its handler trap (or its target).
    if (mal_value_is_proxy_object(target)) {
        return mal_proxy_traps.set(vm, mal_value_to_proxy_object(target), key, value, receiver);
    }
    if (mal_value_is_module_namespace_object(target)) return false;
    if (target == receiver && mal_value_is_object(target)) {
        MalObject *object = mal_value_to_object(target);
        if (mal_object_is_locked_primordial(object) &&
            !mal_vm_locked_primordial_allows_set(target, key)) {
            mal_primordials_throw_property_mutation(
                vm, "Cannot assign locked primordial property '", key);
            return false;
        }
        if (mal_object_is_arguments(object) && !object->is_prototype &&
            !object->watched_method_proto && !object->primordial_locked) {
            MalArgumentsObject *arguments = (MalArgumentsObject *) object;
            if (key.kind == MAL_KEY_INDEX && mal_key_index_value(key) < arguments->dense_count) {
                mal_arguments_element_store(arguments, mal_key_index_value(key), value);
                mal_vm_update_mapped_parameter(arguments, key, value);
                return true;
            }
            MalTable *table = mal_object_overflow(object);
            if (table != nullptr) {
                MalTableLookup own = mal_table_lookup(table, key);
                if (own.present && mal_vm_can_overwrite_data(mal_table_entry_property_flags(table, own.entry))) {
                    mal_table_entry_set_value(table, own.entry, value);
                    mal_gc_card(&object->header, value);
                    mal_vm_update_mapped_parameter(arguments, key, value);
                    return true;
                }
            }
        }
        if (mal_object_is_process_environment(object))
            return mal_vm_set_process_env(vm, target, key, value);
    }

    // IntegerIndexedElementSet coerces the value before checking index validity.
    // A valid index with a distinct receiver takes OrdinarySetWithOwnDescriptor
    // below; an invalid index with a distinct receiver is a successful no-op.
    if (mal_value_is_typed_array_object(target)) {
        MalTypedArrayObject *array = mal_value_to_typed_array_object(target);
        if (key.kind == MAL_KEY_INDEX) {
            if (array->buffer->immutable) {
                return false;
            }
            u32 index = mal_key_index_value(key);
            if (target == receiver) {
                mal_typed_array_object_set(vm, array, index, value);
                return true;
            }
            if (index >= mal_typed_array_object_length(array)) {
                return true;
            }
        } else if (key.kind == MAL_KEY_STRING &&
                   mal_vm_string_is_canonical_numeric_index(
                       vm, mal_value_to_string(key.value))) {
            if (array->buffer->immutable) {
                return false;
            }
            if (target == receiver) {
                mal_typed_array_object_set(vm, array, UINT32_MAX, value);
            }
            return true;
        }
    }

    if (target == receiver && key.kind == MAL_KEY_INDEX && mal_value_is_array_object(target)) {
        u32 index = mal_key_index_value(key);
        if (index < UINT32_MAX &&
            mal_vm_array_try_store_proven_index(mal_value_to_array_object(target), index, value)) return true;
    }

    bool own_present;
    MalPropertyDesc own_desc;
    if (!mal_vm_get_own_property(vm, target, key, &own_present, &own_desc)) {
        return false;
    }
    if (!own_present) {
        MalObject *parent = mal_object_get_prototype(mal_value_to_object(target));
        if (parent != nullptr) {
            // OrdinarySetWithOwnDescriptor step 2 preserves Receiver while
            // dispatching the prototype's actual [[Set]] internal method.
            return mal_vm_set_property(
                vm, mal_value_from_object(parent), key, value, receiver);
        }
        own_desc = mal_intrinsic_data_desc(
            mal_value_new_undefined(),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                MAL_PROPERTY_CONFIGURABLE);
    }

    if (own_present && mal_property_flags_locked_primordial(own_desc.flags)) {
        mal_primordials_throw_property_mutation(
            vm, "Cannot assign locked primordial binding '", key);
        return false;
    }

    if (own_desc.flags & MAL_PROPERTY_ACCESSOR) {
        if (!mal_value_is_callable(own_desc.setter)) {
            return false;
        }
        MalCompletion completion =
            mal_vm_call_value(vm, own_desc.setter, receiver, &value, 1);
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            vm->completion = completion;
            return false;
        }
        return true;
    }

    if (!(own_desc.flags & MAL_PROPERTY_WRITABLE) &&
        !(own_desc.flags & MAL_PROPERTY_SHADOW_WRITABLE)) {
        return false;
    }
    if (!mal_value_is_object(receiver)) {
        return false;
    }
    // A proxy receiver routes the create/update of its own property through its
    // [[DefineOwnProperty]] (the defineProperty trap → its target), per the spec
    // OrdinarySetWithOwnDescriptor with Receiver being the proxy.
    if (mal_value_is_proxy_object(receiver)) {
        bool present;
        MalPropertyDesc rdesc;
        if (!mal_proxy_traps.get_own_property_descriptor(vm, mal_value_to_proxy_object(receiver), key, &present, &rdesc)) {
            return false;
        }
        MalObject *descriptor;
        if (present) {
            if ((rdesc.flags & MAL_PROPERTY_ACCESSOR) || !(rdesc.flags & MAL_PROPERTY_WRITABLE)) {
                return false;
            }
            descriptor = mal_intrinsic_new_object(vm);
            mal_intrinsic_define_data(vm, descriptor, "value", value, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        } else {
            descriptor = mal_intrinsic_new_object(vm);
            MalPropertyFlags df = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
            mal_intrinsic_define_data(vm, descriptor, "value", value, df);
            mal_intrinsic_define_data(vm, descriptor, "writable", mal_value_new_boolean(true), df);
            mal_intrinsic_define_data(vm, descriptor, "enumerable", mal_value_new_boolean(true), df);
            mal_intrinsic_define_data(vm, descriptor, "configurable", mal_value_new_boolean(true), df);
        }
        bool ok = mal_proxy_traps.define_own_property(vm, mal_value_to_proxy_object(receiver), key, mal_value_from_object(descriptor));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return false;
        }
        return ok;
    }
    if (target != receiver && mal_object_is_process_environment(mal_value_to_object(receiver)))
        return mal_vm_set_process_env(vm, receiver, key, value);
    // No code ran since the target's own lookup, so it still answers for the same object.
    bool receiver_present = own_present;
    MalPropertyDesc receiver_desc = own_desc;
    if (target != receiver &&
        !mal_vm_get_own_property(
            vm, receiver, key, &receiver_present, &receiver_desc)) {
        return false;
    }
    if (receiver_present) {
        if (mal_property_flags_locked_primordial(receiver_desc.flags)) {
            mal_primordials_throw_property_mutation(
                vm, "Cannot assign locked primordial binding '", key);
            return false;
        }
        if ((receiver_desc.flags & MAL_PROPERTY_ACCESSOR) ||
            !(receiver_desc.flags & MAL_PROPERTY_WRITABLE)) {
            return false;
        }
        if (mal_value_is_array_object(receiver) && mal_array_key_is_length(key)) {
            return mal_vm_array_set_length(
                vm, mal_value_to_array_object(receiver), value);
        }
        if (mal_value_is_array_object(receiver) && key.kind == MAL_KEY_INDEX) {
            return mal_array_object_set(
                mal_value_to_array_object(receiver), key, value);
        }
        if (mal_value_is_typed_array_object(receiver) && key.kind == MAL_KEY_INDEX) {
            u32 index = mal_key_index_value(key);
            mal_typed_array_object_set(
                vm, mal_value_to_typed_array_object(receiver), index, value);
            return vm->completion.kind != MAL_COMPLETION_THROW;
        }
        receiver_desc.value = value;
        bool applied = mal_object_define_own(
                           mal_value_to_object(receiver), key, &receiver_desc) ==
            MAL_DEFINE_OWN_APPLIED;
        if (applied &&
            mal_value_heap_type(receiver) == MAL_HEAP_ARGUMENTS_OBJECT) {
            mal_vm_update_mapped_parameter((MalArgumentsObject *) mal_value_to_object(receiver), key, value);
        }
        return applied;
    }
    if (mal_value_is_module_namespace_object(receiver)) {
        return false;
    }
    if (mal_value_is_typed_array_object(receiver) &&
        (key.kind == MAL_KEY_INDEX ||
         (key.kind == MAL_KEY_STRING &&
          mal_vm_string_is_canonical_numeric_index(
              vm, mal_value_to_string(key.value))))) {
        return false;
    }
    if (mal_value_is_array_object(receiver) && key.kind == MAL_KEY_INDEX) {
        return mal_array_object_store(
            mal_value_to_array_object(receiver), key, value);
    }
    MalPropertyDesc desc = mal_intrinsic_data_desc(
        value, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                   MAL_PROPERTY_CONFIGURABLE);
    if (mal_object_define_own(mal_value_to_object(receiver), key, &desc) !=
        MAL_DEFINE_OWN_APPLIED) {
        return false;
    }
    return true;
}

/**
 * Spec [[Delete]] returning the boolean success used by Reflect.deleteProperty
 * and the delete operator: a real own property is removed honoring
 * configurable; a non-configurable synthetic property (array length, callable
 * prototype) cannot be deleted. The caller has verified O is an object.
 */
bool mal_vm_delete_property(MalVm *vm, MalValue object_value, MalKey key) {
    // A proxy routes [[Delete]] through its handler trap (or its target).
    if (mal_value_is_proxy_object(object_value)) {
        return mal_proxy_traps.delete(vm, mal_value_to_proxy_object(object_value), key);
    }

    MalObject *object = mal_value_to_object(object_value);
    if (mal_object_is_locked_primordial(object)) {
        bool present;
        MalPropertyDesc desc;
        if (!mal_vm_get_own_property(vm, object_value, key, &present, &desc)) {
            return false;
        }
        if (!present) return true;
        mal_primordials_throw_property_mutation(
            vm, "Cannot delete locked primordial property '", key);
        return false;
    }

    MalPropertyLookup ordinary_own = mal_object_get_own(object, key);
    if (ordinary_own.present &&
        mal_property_flags_locked_primordial(ordinary_own.desc.flags)) {
        mal_primordials_throw_property_mutation(
            vm, "Cannot delete locked primordial binding '", key);
        return false;
    }

    if (ordinary_own.present) {
        bool deleted = mal_object_delete_own(object, key);
        if (deleted && mal_object_is_arguments(object)) {
            mal_arguments_object_unmap((MalArgumentsObject *) object, key);
        }
        return deleted;
    }

    MalPropertyDesc string_exotic;
    if (mal_primitive_wrapper_string_exotic_own(
            &vm->heap, object, key, &string_exotic)) {
        return false;
    }

    MalValue synthetic;
    if (mal_vm_resolve_synthetic_property(vm, object_value, key, &synthetic)) {
        return false;
    }

    return mal_object_delete_own(object, key);
}

static bool mal_vm_is_default_has_instance(MalValue method) {
    return mal_value_is_heap_type(method, MAL_HEAP_NATIVE_FUNCTION_OBJECT) &&
        ((const MalNativeFunctionObject *) mal_value_to_heap(method))->callback ==
            mal_builtin_function_prototype_has_instance;
}

// Ordinary function objects can inherit the immutable @@hasInstance through
// their base constructors. A proxy or an own override needs the full GetMethod.
static bool mal_vm_inherits_default_has_instance(MalVm *vm, MalValue target) {
    if ((target & MAL_VALUE_CLASS_MASK) != MAL_VALUE_CALLABLE) return false;
    const MalObject *function_prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    const MalObject *holder = mal_value_to_object(target);
    do {
        if (holder == function_prototype) return true;
        if (!mal_vm_lacks_own_has_instance(vm, holder)) return false;
        holder = mal_object_prototype(holder);
    } while (holder != nullptr && mal_tag_for_heap_type(holder->header.type) == MAL_VALUE_CALLABLE);
    return false;
}

bool mal_vm_instanceof(MalVm *vm, MalValue value, MalValue target) {
    if (!mal_value_is_object(target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Right-hand side of 'instanceof' is not an object");
        return false;
    }

    // OrdinaryHasInstance re-enters InstanceofOperator with a bound function's target,
    // so a bind chain loops here instead of recursing.
    while (true) {
        // An own data @@hasInstance is the whole GetMethod answer for a script or
        // native function, so a class's static method skips the generic [[Get]].
        MalValue method = mal_value_new_undefined();
        bool own_method = (mal_value_is_function_object(target) ||
            mal_value_is_native_function_object(target)) &&
            mal_vm_own_has_instance_data(vm, mal_value_to_object(target), &method);
        if (own_method || !mal_vm_inherits_default_has_instance(vm, target)) {
            if (!own_method) {
                MalKey has_instance_key = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_HAS_INSTANCE);
                if (!mal_vm_get_property(vm, target, has_instance_key, &method)) {
                    return false;
                }
            }
            if (!mal_value_is_nil(method)) {
                if (!mal_value_is_callable(method)) {
                    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Symbol.hasInstance method is not callable");
                    return false;
                }
                // The intrinsic method is OrdinaryHasInstance, so reaching it through
                // another chain decides without a call.
                if (!mal_vm_is_default_has_instance(method)) {
                    MalCompletion completion = mal_vm_call_value(vm, method, target, &value, 1);
                    return completion.kind == MAL_COMPLETION_NORMAL &&
                        mal_value_is_truthy(completion.value);
                }
            } else if (!mal_value_is_callable(target)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Right-hand side of 'instanceof' is not callable");
                return false;
            }
        }
        if (!mal_value_is_bound_function_object(target)) {
            return mal_vm_ordinary_has_instance(vm, target, value);
        }
        target = mal_value_to_bound_function_object(target)->target;
    }
}

bool mal_vm_ordinary_has_instance(MalVm *vm, MalValue target, MalValue value) {
    if (!mal_value_is_callable(target)) {
        return false;
    }
    if (mal_value_is_bound_function_object(target)) {
        return mal_vm_instanceof(vm, value, mal_value_to_bound_function_object(target)->target);
    }

    // Non-object values answer false before the prototype read.
    if (!mal_value_is_object(value)) {
        return false;
    }

    // An own data `prototype` is what both the synthetic resolution and [[Get]] read.
    MalValue prototype_value = mal_value_new_undefined();
    bool own_data = (mal_value_is_function_object(target) ||
        mal_value_is_native_function_object(target)) &&
        mal_vm_constructor_prototype_data(vm, mal_value_to_object(target), &prototype_value);
    if (!own_data) {
        MalKey key = mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_PROTOTYPE);
        MalValue synthetic;
        if (mal_vm_resolve_synthetic_property(vm, target, key, &synthetic)) {
            prototype_value = synthetic;
        } else if (mal_value_is_object(target)) {
            // Spec OrdinaryHasInstance step 4: P = Get(C, "prototype"), a full [[Get]]
            // that INVOKES a getter-defined `.prototype` and (step 5, ReturnIfAbrupt)
            // propagates a throw.
            MalPropertyLookup own = mal_value_is_proxy_object(target)
                ? (MalPropertyLookup) {.present = false}
                : mal_object_get_own(mal_value_to_object(target), key);
            if (own.present && !(own.desc.flags & MAL_PROPERTY_ACCESSOR)) {
                prototype_value = own.desc.value;
            } else if (!mal_vm_get_property(vm, target, key, &prototype_value)) {
                return false;
            }
        }
    }

    if (!mal_value_is_object(prototype_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Function has non-object prototype in instanceof check");
        return false;
    }

    MalObject *link = mal_value_to_object(value);
    i32 ordinary = mal_vm_try_instance_chain(&link, mal_value_to_object(prototype_value));
    if (ordinary >= 0) return ordinary != 0;

    // A prototype getter may have returned the only reference to its result.
    // Keep it live across the proxy trap and resume at the first observable link.
    MalRootSpan span;
    mal_gc_root(&span, &prototype_value, 1);
    bool found = false;
    MalValue walk = mal_value_from_object(link);
    while (true) {
        MalValue proto;
        if (mal_value_is_proxy_object(walk)) {
            if (!mal_proxy_traps.get_prototype_of(vm, mal_value_to_proxy_object(walk), &proto)) {
                break; // trap threw — leave the throw pending
            }
        } else {
            MalObject *next = mal_object_get_prototype(mal_value_to_object(walk));
            proto = next != nullptr ? mal_value_from_object(next) : mal_value_new_null();
        }

        if (!mal_value_is_object(proto)) {
            break;
        }
        if (mal_value_to_object(proto) == mal_value_to_object(prototype_value)) {
            found = true;
            break;
        }
        walk = proto;
    }
    mal_gc_unroot(&span);
    return found;
}

bool mal_vm_is_constructor(MalVm *vm, MalValue value) {
    while (mal_value_is_bound_function_object(value)) {
        value = mal_value_to_bound_function_object(value)->target;
    }
    if (mal_value_is_proxy_object(value)) {
        // ProxyCreate fixes the presence of [[Construct]] from its target. A
        // revoked constructor proxy remains a constructor whose [[Construct]] throws.
        return mal_value_to_proxy_object(value)->constructor;
    }
    if (mal_value_is_native_function_object(value)) {
        return mal_native_function_object_is_constructor(mal_value_to_native_function_object(value));
    }
    if (mal_value_is_function_object(value)) {
        i32 index = mal_function_object_function_index(mal_value_to_function_object(value));
        const MalFunction *fn = mal_vm_function(vm, index);
        // A normal function or class constructor is a constructor; a
        // method/getter/setter/arrow (normal kind, no `prototype`) is not.
        return fn->kind == MAL_FUNCTION_KIND_NORMAL && fn->has_prototype;
    }
    return false;
}

bool mal_vm_is_array(MalVm *vm, MalValue value, bool *is_array_out) {
    while (mal_value_is_proxy_object(value)) {
        MalProxyObject *proxy = mal_value_to_proxy_object(value);
        if (proxy->revoked || mal_value_is_null(proxy->handler)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Cannot perform IsArray on a revoked Proxy");
            return false;
        }
        value = proxy->target;
    }

    *is_array_out = mal_value_is_array_object(value);
    return true;
}

// Spec Set with an already-converted key (defined below); the store inline cache
// converts once and reuses it on the slow path to avoid a second ToPropertyKey.
static void mal_vm_op_store_property_keyed(
    MalVm *vm, MalValue object_value, MalKey key, MalValue value, bool strict);

// Spec Get with an already-converted property key — no further ToPropertyKey, so
// the inline cache can convert the key once and reuse it on the slow path.
static MalValue mal_vm_op_load_property_keyed(MalVm *vm, MalValue object_value, MalKey key) {
    MalValue value;
    if (mal_vm_get_property(vm, object_value, key, &value)) {
        return value;
    }
    return mal_value_new_undefined();
}

// Spec Get over a value with an already-evaluated key value, returning the
// result (undefined on a non-coercible key or a throw — the caller propagates
// vm->completion). Shared by the interpreter op and the native-C backend.
MalValue mal_vm_op_load_property(MalVm *vm, MalValue object_value, MalValue key_value) {
    if (mal_value_is_nil(object_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot read properties of null or undefined");
        return mal_value_new_undefined();
    }

    MalValue roots[] = {object_value, key_value};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalValue result = MAL_VALUE_UNDEFINED;
    MalKey key;
    if (mal_vm_to_property_query(vm, key_value, &key)) {
        roots[1] = key.value;
        result = mal_vm_op_load_property_keyed(vm, object_value, key);
    }
    mal_gc_unroot(&span);
    return result;
}

/** A public symbol the heap's shape transition tree retains, so it never dies. */
static bool mal_ic_key_is_shape_symbol(MalValue key) {
    return mal_value_is_symbol(key) && mal_value_to_symbol(key)->shape_resident;
}

/**
 * A key a shaped-slot row may hold: a stable string, or a symbol that keys shape
 * properties. Only such symbols can name a shape slot.
 */
static bool mal_ic_key_is_stable_name(MalValue key) {
    return mal_ic_key_is_stable_string(key) || mal_ic_key_is_shape_symbol(key);
}

/**
 * A key a per-site or shared inherited row may hold: a stable name, or a
 * well-known symbol, which the VM's intrinsics root. The own-slot stub, keyed by
 * atom identity, takes stable strings only.
 */
static bool mal_ic_key_is_stable(MalValue key) {
    return mal_ic_key_is_stable_name(key) ||
        (mal_value_is_symbol(key) && mal_value_to_symbol(key)->well_known);
}

/**
 * Attribute destructive cache-row replacement without changing shipping builds.
 * A populated property IC always owns a canonical nonzero string key; zero-key
 * rows are untouched allocation-time state and are not mode transitions.
 */
static void mal_perf_ic_note_replacement(const MalInlineCache *ic, u8 next_mode) {
#if MAL_PERF_STATS
    if (mal_perf_stats_enabled && ic->key != 0 &&
        ic->mode < MAL_PERF_IC_MODE_COUNT &&
        next_mode < MAL_PERF_IC_MODE_COUNT) {
        mal_perf_stats.ic_mode_replacements[ic->mode][next_mode]++;
    }
#else
    (void) ic;
    (void) next_mode;
#endif
}

static void mal_ic_detach_prototype_cache(MalInlineCache *ic) {
    if ((ic->mode == MAL_IC_MODE_INHERITED_VALUE && ic->poly_count > 0) ||
		ic->mode == MAL_IC_MODE_INHERITED_SLOT ||
		ic->mode == MAL_IC_MODE_INHERITED_TABLE ||
		ic->mode == MAL_IC_MODE_INHERITED_GETTER ||
		ic->mode == MAL_IC_MODE_INHERITED_SETTER ||
		(ic->mode == MAL_IC_MODE_TRANSITION && ic->obj != nullptr) ||
		ic->mode == MAL_IC_MODE_CONSTRUCTOR_LAYOUT ||
		ic->mode == MAL_IC_MODE_PROTOTYPE_MEMBER ||
        ic->mode == MAL_IC_MODE_TYPED_ARRAY_LENGTH ||
        ic->mode == MAL_IC_MODE_TYPED_ARRAY_BYTE_LENGTH ||
        ic->mode == MAL_IC_MODE_ARRAY_BUFFER_BYTE_LENGTH ||
		(ic->mode == MAL_IC_MODE_MISSING &&
         ic->receiver_type == MAL_IC_MISSING_EXACT_CHAIN &&
         ic->poly_count > 0)) {
        mal_object_unregister_prototype_cache(ic);
    }
}

bool mal_vm_own_table_try_load(
    const MalObject *object, MalValue key, const MalInlineCache *ic, MalValue *out
) {
    if ((object->header.type != MAL_HEAP_OBJECT &&
         mal_tag_for_heap_type(object->header.type) != MAL_VALUE_CALLABLE) || key != ic->key) {
        return false;
    }
    return mal_vm_own_table_row_try_load(object, ic, false, out);
}

static void mal_ic_record_own_entry(MalInlineCache *ic, u8 mode, MalValue key, void *entry) {
    mal_perf_ic_note_replacement(ic, mode);
    mal_ic_detach_prototype_cache(ic);
    *ic = (MalInlineCache) {
        .key = key,
        .entry = entry,
        .mode = mode,
    };
    if (mode == MAL_IC_MODE_OWN_GETTER) {
        MAL_PERF_COUNT(ic_own_getter_fills);
    } else {
        MAL_PERF_COUNT(ic_load_own_table_fills);
    }
}

static u8 mal_ic_own_entry_mode(MalPropertyFlags flags) {
    return (flags & MAL_PROPERTY_ACCESSOR) ? MAL_IC_MODE_OWN_GETTER : MAL_IC_MODE_OWN_TABLE;
}

static void mal_ic_record_special(
    MalVm *vm, MalInlineCache *ic, u8 mode, u8 prim_kind, MalValue key,
    MalValue value, const MalObject *prototype
) {
    mal_perf_ic_note_replacement(ic, mode);
    mal_ic_detach_prototype_cache(ic);
    ic->prototype = prototype;
    ic->key = key;
    ic->value = value;
    ic->watched_epoch = (u32) vm->semantic_epochs.watched_methods;
    ic->slot = MAL_IC_VALUE_SLOT;
    ic->prim_kind = prim_kind;
    ic->poly_count = 0;
    ic->megamorphic = false;
    ic->mode = mode;
    ic->receiver_type = 0;
#if MAL_REALMS
    if (mode == MAL_IC_MODE_PRIMITIVE_VALUE) {
        ic->realm = vm->current_realm;
    } else {
        ic->obj = nullptr;
    }
#else
    ic->obj = nullptr;
    (void) vm;
#endif
}

/** Record an own value on one exact watched intrinsic object, valid until it changes. */
static void mal_ic_record_watched(
    const MalVm *vm, MalInlineCache *ic, const MalObject *object, MalValue key, MalValue value
) {
    mal_perf_ic_note_replacement(ic, MAL_IC_MODE_WATCHED_VALUE);
    mal_ic_detach_prototype_cache(ic);
    ic->shape = object->shape;
    ic->key = key;
    ic->value = value;
    ic->obj = object;
    ic->watched_epoch = (u32) vm->semantic_epochs.watched_methods;
    ic->slot = MAL_IC_VALUE_SLOT;
    ic->prim_kind = 0;
    // A cache row may previously have held a shaped missing-chain entry. Clear
    // every own-slot discriminator so its prototype shapes/undefined slot words
    // cannot be reinterpreted as polymorphic own-slot rows after this mode switch.
    ic->poly_count = 0;
    ic->megamorphic = false;
    ic->mode = MAL_IC_MODE_WATCHED_VALUE;
    ic->receiver_type = 0;
}

// Record a resolved plain-object data slot (shape -> slot for `key`) in the site
// cache. The primary (shape/slot) stays the first entry; a fixed-key site that
// sees another shape accumulates it into the polymorphic overflow, up to
// MAL_IC_POLY_EXTRA, after which the site is marked megamorphic and stops growing.
// A key change (computed-key site) or a site currently holding a protector-gated
// special entry (prim-method / watched-value) restarts monomorphic for this slot.
void mal_vm_record_own_slot(MalInlineCache *ic, const MalShape *shape, MalValue key, u32 slot) {
    mal_ic_detach_prototype_cache(ic);
    if (ic->mode != MAL_IC_MODE_SHAPE || key != ic->key || ic->shape == nullptr ||
        ic->prim_kind != 0) {
        mal_perf_ic_note_replacement(ic, MAL_IC_MODE_SHAPE);
        ic->shape = shape;
        ic->key = key;
        ic->slot = slot;
        ic->prim_kind = 0;
        ic->mode = MAL_IC_MODE_SHAPE;
#if MAL_REALMS
        ic->realm = nullptr;
#endif
        ic->poly_count = 0;
        ic->megamorphic = false;
        return;
    }
    if (shape == ic->shape) {
        return;
    }
    if (ic->megamorphic) {
        for (u8 i = 0; i < ic->poly_count; i++) {
            if (ic->poly_shape[i] == shape) {
                mal_ic_promote_poly_slot(ic, i);
                return;
            }
        }
        ic->poly_shape[0] = ic->shape;
        mal_ic_set_poly_slot(ic, 0, ic->slot);
        ic->shape = shape;
        ic->slot = (u8) slot;
        return;
    }
    for (u8 i = 0; i < ic->poly_count; i++) {
        if (ic->poly_shape[i] == shape) {
            mal_ic_promote_poly_slot(ic, i);
            return;
        }
    }
    if (ic->poly_count < MAL_IC_POLY_EXTRA) {
        ic->poly_shape[ic->poly_count] = shape;
        mal_ic_set_poly_slot(ic, ic->poly_count, slot);
        ic->poly_count++;
    } else {
        ic->megamorphic = true;
        ic->poly_shape[0] = ic->shape;
        mal_ic_set_poly_slot(ic, 0, ic->slot);
        ic->shape = shape;
        ic->slot = (u8) slot;
    }
}

// A loop entered once never warms its site through the original load, nor does a load
// that a class layout serves, so a cold or other-shape row still admits a data property
// of ordinary objects along the chain, which the search finds without running code.
// Only an own slot fills the row: an inherited row needs the chain's invalidation.
__attribute__((noinline)) MalValue mal_vm_loop_invariant_load_miss(
    MalVm *vm, MalValue receiver, i32 atom, MalInlineCache *ic
) {
    MalObject *object = mal_vm_as_object(receiver);
    if (object == nullptr) return MAL_VALUE_EMPTY;
    MalValue key_value = mal_value_from_string(vm->string_constant_atoms[atom]);
    MalKey key = mal_key_from_value(key_value);
    for (const MalObject *holder = object; holder != nullptr;
         holder = mal_object_prototype(holder)) {
        if (holder->header.type != MAL_HEAP_OBJECT) return MAL_VALUE_EMPTY;
        // A namespace such as Math keeps its methods in an overflow table, whose ordinary
        // own lookup runs no code either; no cache row can prove the entry, so none fills.
        if (mal_object_has_public_overflow(holder)) {
            MalPropertyLookup own = mal_object_get_own(holder, key);
            if (!own.present) continue;
            if (own.desc.flags & MAL_PROPERTY_ACCESSOR) return MAL_VALUE_EMPTY;
            MAL_PERF_COUNT(loop_invariant_load_misses);
            return own.desc.value;
        }
        i32 found = mal_shape_find(holder->shape, key, MAL_SHAPE_FIND_GET_OWN);
        if (found < 0) continue;
        const MalShapeProp *prop = &holder->shape->props[found];
        if (prop->attrs & MAL_PROPERTY_ACCESSOR) return MAL_VALUE_EMPTY;
        MAL_PERF_COUNT(loop_invariant_load_misses);
        if (holder == object) mal_vm_record_own_slot(ic, object->shape, key_value, prop->slot);
        return mal_object_field_load(holder, prop->slot);
    }
    return MAL_VALUE_EMPTY;
}

MalValue mal_vm_load_known_own_data_miss(MalObject *object, MalValue key_value, MalInlineCache *ic) {
    assert(object->header.type == MAL_HEAP_OBJECT);
    assert(mal_value_is_string(key_value));
    MalKey key = mal_key_from_value(key_value);
    u32 index;
    if (mal_vm_string_to_array_index(mal_value_to_string(key_value), &index)) {
        key = mal_key_index(index);
    }
    if (key.kind == MAL_KEY_STRING) {
        i32 found = mal_shape_find(object->shape, key, MAL_SHAPE_FIND_GET_OWN);
        if (found >= 0) {
            const MalShapeProp *prop = &object->shape->props[found];
            if (prop->attrs & MAL_SHAPE_DEFERRED_DATA) {
                return mal_object_materialize_deferred_data(object, prop->slot);
            }
            assert(!(prop->attrs & MAL_PROPERTY_ACCESSOR));
            if (ic != nullptr) mal_vm_record_own_slot(ic, object->shape, key_value, prop->slot);
            return mal_object_field_load(object, prop->slot);
        }
    }
    MalPropertyLookup own = mal_object_get_own(object, key);
    assert(own.present && !(own.desc.flags & MAL_PROPERTY_ACCESSOR));
    return own.desc.value;
}

void mal_vm_store_known_own_data_miss(
    const MalVm *vm, MalObject *object, MalValue key_value, MalValue value, MalInlineCache *ic
) {
    assert(object->header.type == MAL_HEAP_OBJECT);
    assert(mal_value_is_string(key_value));
    MalKey key = mal_key_from_value(key_value);
    u32 index;
    if (mal_vm_string_to_array_index(mal_value_to_string(key_value), &index)) {
        key = mal_key_index(index);
    }
    if (key.kind == MAL_KEY_STRING) {
        i32 found = mal_shape_find(object->shape, key, MAL_SHAPE_FIND_SET_OWN);
        if (found >= 0) {
            const MalShapeProp *prop = &object->shape->props[found];
            if (prop->attrs & MAL_SHAPE_DEFERRED_DATA) {
                MalPropertyDesc desc = mal_object_shaped_descriptor(object, prop);
                desc.value = value;
                mal_object_define_own(object, key, &desc);
                return;
            }
            assert(!(prop->attrs & MAL_PROPERTY_ACCESSOR) && (prop->attrs & MAL_PROPERTY_WRITABLE));
            mal_vm_object_slot_store(vm, object, prop->slot, value);
            if (ic != nullptr) mal_vm_record_own_slot(ic, object->shape, key_value, prop->slot);
            return;
        }
    }
    MalPropertyLookup own = mal_object_get_own(object, key);
    assert(own.present && own.entry != nullptr && !(own.desc.flags & MAL_PROPERTY_ACCESSOR) &&
           (own.desc.flags & MAL_PROPERTY_WRITABLE));
    mal_object_note_prototype_mutation(object);
    own.desc.value = value;
    mal_property_write_entry(mal_object_overflow(object), own.entry, &own.desc);
    mal_gc_card(&object->header, value);
}

bool mal_vm_load_known_own_slot_miss(
    MalVm *vm, MalObject *object, MalInlineCache *ic,
    i32 candidate_count, const i32 *candidates, MalValue *out
) {
    if (object != nullptr) {
        if (mal_vm_object_try_load_static(object, ic, out)) {
            MAL_PERF_COUNT(known_own_slot_load_hits);
            return true;
        }
        for (i32 index = 0; index < candidate_count; index++) {
            i32 shape_function_index = candidates[index * 3];
            i32 shape_cache_index = candidates[index * 3 + 1];
            i32 slot = candidates[index * 3 + 2];
            MalShape **row = vm->literal_shape_cache[shape_function_index];
            MalShape *expected = row == nullptr ? nullptr : row[shape_cache_index];
            if (expected == nullptr || object->shape != expected) continue;
            mal_vm_record_own_slot(ic, object->shape, expected->props[slot].key, (u32) slot);
            *out = mal_object_field_load(object, slot);
            MAL_PERF_COUNT(known_own_slot_load_hits);
            return true;
        }
    }
    MAL_PERF_COUNT(known_own_slot_load_fallbacks);
    return false;
}

__attribute__((noinline)) bool mal_vm_inherited_missing_try_load(
    MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT)) {
        return false;
    }
    const MalObject *object = mal_value_to_object(receiver);
    if (!mal_vm_missing_row_holds(object, ic)) return false;
    *out = mal_value_new_undefined();
    MAL_PERF_COUNT(ic_load_missing_hits);
    return true;
}

__attribute__((noinline)) bool mal_vm_inherited_holder_try_load(
    MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    if (!mal_value_is_heap_type(receiver, ic->receiver_type)) {
        return false;
    }

    const MalObject *object = mal_value_to_object(receiver);
    if (object->shape != ic->shape || mal_object_overflow_may_hold(object, ic->key)) {
        return false;
    }
    if (mal_object_prototype(object) != ic->proto_object[0] ||
        (ic->poly_count == 0 && !mal_ic_prototype_epoch_current(ic))) {
        return false;
    }
    const MalObject *holder = ic->proto_object[1];

    if (ic->mode == MAL_IC_MODE_INHERITED_SLOT) {
        *out = mal_object_field_load(holder, ic->slot);
    } else {
        const MalTable *overflow = mal_object_overflow(holder);
        if (overflow == nullptr || !mal_table_entry_matches(
                overflow, ic->entry, ic->table_handle_epoch, mal_key_from_value(ic->key))) {
            return false;
        }
        MalPropertyDesc desc = mal_property_entry_desc(overflow, ic->entry);
        if (desc.flags & MAL_PROPERTY_ACCESSOR) {
            return false;
        }
        *out = desc.value;
    }
    mal_perf_ic_load_inherited_hit();
    return true;
}

void mal_vm_property_cache_invalidate(void *cache) {
    *(MalInlineCache *) cache = (MalInlineCache) {0};
}

/**
 * Attach this stable VM-owned site to every object whose mutation can invalidate
 * the resolved chain. Hits then need only the receiver's exact first-prototype
 * identity; mutations eagerly clear the dependent row.
 */
static bool mal_ic_record_local_prototype_chain(
    MalObject *receiver, MalObject *holder, MalInlineCache *ic,
    bool include_receiver
) {
    if (mal_object_prototype(receiver) == nullptr) {
        return false;
    }
    bool same_positive_chain =
        ((ic->mode == MAL_IC_MODE_INHERITED_VALUE && ic->poly_count > 0) ||
         ic->mode == MAL_IC_MODE_INHERITED_SLOT ||
         ic->mode == MAL_IC_MODE_INHERITED_TABLE ||
         ic->mode == MAL_IC_MODE_INHERITED_GETTER ||
         ic->mode == MAL_IC_MODE_INHERITED_SETTER ||
         ic->mode == MAL_IC_MODE_TYPED_ARRAY_LENGTH ||
         ic->mode == MAL_IC_MODE_TYPED_ARRAY_BYTE_LENGTH ||
         ic->mode == MAL_IC_MODE_ARRAY_BUFFER_BYTE_LENGTH) &&
        ic->poly_count > 0 &&
        ic->proto_object[0] == mal_object_prototype(receiver) &&
        ic->proto_object[1] == holder &&
        (!include_receiver ||
         (ic->receiver_type == MAL_IC_RECEIVER_DICTIONARY &&
          ic->obj == receiver));
    bool same_missing_chain =
        ic->mode == MAL_IC_MODE_MISSING &&
        ic->receiver_type == MAL_IC_MISSING_EXACT_CHAIN &&
        ic->poly_count > 0 &&
        ic->proto_object[0] == mal_object_prototype(receiver) &&
        holder == nullptr;
    if (!same_positive_chain && !same_missing_chain &&
        !mal_object_register_prototype_cache(
            receiver, holder, ic, include_receiver)) {
        return false;
    }
    ic->proto_object[0] = mal_object_prototype(receiver);
    ic->proto_object[1] = holder;
    ic->poly_count = 1;
    return true;
}

/** Whether `getter` is the intrinsic accessor whose result a builtin-extent `mode` reads. */
static bool mal_ic_builtin_extent_getter(u8 mode, MalValue getter) {
    switch (mode) {
        case MAL_IC_MODE_TYPED_ARRAY_LENGTH:
            return mal_builtin_typed_array_is_length_getter(getter);
        case MAL_IC_MODE_TYPED_ARRAY_BYTE_LENGTH:
            return mal_builtin_typed_array_is_byte_length_getter(getter);
        case MAL_IC_MODE_ARRAY_BUFFER_BYTE_LENGTH:
            return mal_builtin_array_buffer_is_byte_length_getter(getter);
        default:
            return false;
    }
}

/**
 * Record builtin-extent `mode` for a receiver whose `key` resolves through ordinary
 * prototypes to that mode's intrinsic accessor; the chain registration clears the row
 * on any change between the receiver and that holder.
 */
static bool mal_vm_record_builtin_extent(
    MalObject *object, MalKey key, u8 mode, MalInlineCache *ic
) {
    if (mal_object_has_public_overflow(object)) return false;
    if (mal_object_get_own(object, key).present) return false;
    for (MalObject *holder = mal_object_prototype(object); holder != nullptr;
         holder = mal_object_prototype(holder)) {
        if (holder->header.type != MAL_HEAP_OBJECT) return false;
        MalPropertyLookup lookup = mal_object_get_own(holder, key);
        if (!lookup.present) continue;
        if (!(lookup.desc.flags & MAL_PROPERTY_ACCESSOR) ||
            !mal_ic_builtin_extent_getter(mode, lookup.desc.getter)) {
            return false;
        }
        if (!mal_ic_record_local_prototype_chain(object, holder, ic, false)) return false;
        mal_perf_ic_note_replacement(ic, mode);
        *ic = (MalInlineCache) {
            .shape = object->shape,
            .key = key.value,
            .proto_object = {mal_object_prototype(object), holder},
            .slot = MAL_IC_VALUE_SLOT,
            .poly_count = 1,
            .mode = mode,
        };
        return true;
    }
    return false;
}

bool mal_vm_resolve_typed_array_length(
    MalVm *vm, MalValue receiver, MalInlineCache *ic,
    MalTypedArrayObject **out, u32 *length
) {
    if (!mal_value_is_typed_array_object(receiver)) return false;
    MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
    if (!mal_vm_record_builtin_extent(
            &array->object, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH),
            MAL_IC_MODE_TYPED_ARRAY_LENGTH, ic)) {
        return false;
    }
    *out = array;
    // Cache getter resolution; detachment and resizing still change each read.
    *length = mal_typed_array_object_length(array);
    return true;
}

/**
 * Record an ordinary-object fresh-property transition. The child shape and slot
 * are immutable VM-lifetime identities. When the receiver has a prototype,
 * register the row against the complete chain so any structural mutation
 * invalidates this shortcut before it can bypass [[Set]] semantics.
 */
static bool mal_ic_record_transition(
    MalObject *object, const MalShape *source, MalValue key,
    const MalShape *child, MalInlineCache *ic
) {
    if (mal_object_prototype(object) == nullptr) {
        mal_ic_detach_prototype_cache(ic);
    } else if (!(ic->mode == MAL_IC_MODE_TRANSITION &&
                 ic->obj == mal_object_prototype(object)) &&
               !mal_object_register_prototype_cache(
                   object, nullptr, ic, false)) {
        mal_vm_property_cache_invalidate(ic);
        return false;
    }
    mal_perf_ic_note_replacement(ic, MAL_IC_MODE_TRANSITION);
    ic->shape = source;
    ic->key = key;
    ic->obj = mal_object_prototype(object);
    ic->poly_shape[0] = child;
    ic->slot = (u8) (child->inline_count - 1);
    ic->prim_kind = 0;
    ic->poly_count = 0;
    ic->megamorphic = false;
    ic->mode = MAL_IC_MODE_TRANSITION;
    ic->receiver_type = 0;
    return true;
}

/**
 * Whether OrdinarySet on a receiver with no own `key` may directly create the
 * default own data property. Exotic prototypes must dispatch their actual
 * [[Set]], accessors intercept, and non-writable inherited data rejects. A
 * writable inherited data property (or an absent property) permits creation.
 */
static bool mal_prototype_chain_allows_transition_store(
    const MalObject *prototype, MalKey key
) {
    for (const MalObject *cursor = prototype; cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT) {
            return false;
        }
        MalPropertyLookup lookup = mal_object_get_own(cursor, key);
        if (!lookup.present) {
            continue;
        }
        return !(lookup.desc.flags & MAL_PROPERTY_ACCESSOR) &&
            (lookup.desc.flags &
             (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_SHADOW_WRITABLE));
    }
    return true;
}

__attribute__((noinline)) MAL_PRESERVE_MOST bool mal_vm_learn_prototype_member(
    MalVm *vm, MalValue receiver, i32 member_index, MalInlineCache *ic,
    MalValue *prototype, MalValue *member
) {
    if (!mal_value_is_function_object(receiver)) return false;
    MalObject *constructor = &mal_value_to_function_object(receiver)->object;
    if (!mal_vm_constructor_prototype_data(vm, constructor, prototype) ||
        !mal_value_is_heap_type(*prototype, MAL_HEAP_OBJECT)) return false;
    MalObject *object = mal_value_to_object(*prototype);
    MalString *name = vm->string_constant_atoms[member_index];
    if (object->is_arguments || object->has_captured_stack ||
        mal_object_is_process_environment(object) || !name->array_index_impossible) return false;
    MalPropertyLookup property = mal_object_get_own(object, mal_key_from_value(mal_value_from_string(name)));
    if (!property.present || (property.desc.flags & MAL_PROPERTY_ACCESSOR)) return false;

    // Mutation or finalization of either owner clears the two untraced values.
    u8 fills = ic->mode == MAL_IC_MODE_PROTOTYPE_MEMBER ? ic->poly_count + 1 : 1;
    mal_object_register_constructor_cache(constructor, object, object, ic);
    *ic = (MalInlineCache) {
        .mode = MAL_IC_MODE_PROTOTYPE_MEMBER, .key = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_PROTOTYPE]),
        .obj = constructor, .proto_object = {object}, .value = property.desc.value, .poly_count = fills,
    };
    *member = property.desc.value;
    return true;
}

/*
 * Whether `method` resolves every scope it captures to the scope `constructor` resolves.
 * A method the class body defines does, since both close over the scope the class was
 * created in. The guard's inline copy calls the method in the caller's scope, which the
 * compiler proved only for the constructor; a method of the same template moved over
 * from a class created in another scope fails here and keeps the generic call.
 */
static bool mal_vm_method_shares_constructor_scopes(
    const MalVm *vm, const MalFunctionObject *method, const MalFunctionObject *constructor
) {
    MalEnv *env = method->creation_env;
    if (env == nullptr || env == constructor->creation_env) return true;
    const MalFunction *definition =
        mal_vm_function(vm, mal_function_object_function_index(method));
    const MalClosureCaptureLayout *layout = definition->closure_captures;
    if (layout == nullptr || constructor->creation_env == nullptr) return false;
    for (i32 index = 0; index < definition->closure_capture_owner_count; index++) {
        MalEnv *scope = mal_vm_capture_owner(env, layout->owners[index]);
        if (scope == nullptr ||
            scope != mal_vm_capture_owner(constructor->creation_env, layout->owners[index])) {
            return false;
        }
    }
    return true;
}

bool mal_vm_guard_base_constructor_layout(
    MalVm *vm, MalValue callee, i32 function_index, i32 key_count,
    const i32 *key_string_indices, i32 method_string_index,
    i32 method_function_index, MalInlineCache *ic
) {
    if (!mal_vm_callee_has_index(vm, callee, function_index) || key_count < 1 ||
        key_count > MAL_SHAPE_MAX_INLINE_SLOTS) {
        return false;
    }
    MalFunctionObject *function = mal_value_to_function_object(callee);
#if MAL_REALMS
    if (method_function_index >= 0 && function->realm != vm->current_realm) return false;
#endif
    if (ic->mode == MAL_IC_MODE_CONSTRUCTOR_LAYOUT &&
        ic->obj == &function->object) {
        return true;
    }
    MalPropertyLookup prototype_property = mal_object_get_own(
        &function->object,
        mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_PROTOTYPE));
    if (!prototype_property.present ||
        (prototype_property.desc.flags & MAL_PROPERTY_ACCESSOR) ||
        !mal_value_is_heap_type(prototype_property.desc.value, MAL_HEAP_OBJECT)) {
        return false;
    }
    MalObject *prototype = mal_value_to_object(prototype_property.desc.value);
    if ((method_string_index < 0) != (method_function_index < 0)) return false;
    if (method_string_index >= 0) {
        if (method_string_index >= vm->runtime_image->string_constant_count) return false;
        MalKey method_key = {
            .kind = MAL_KEY_STRING,
            .value = mal_value_from_string(vm->string_constant_atoms[method_string_index]),
        };
        // A derived class inherits the method from its parent's prototype. The cache
        // below depends on every object of the chain, so the holder is covered too.
        MalPropertyLookup method = {0};
        for (MalObject *cursor = prototype; cursor != nullptr && !method.present;
             cursor = mal_object_prototype(cursor)) {
            if (cursor->header.type != MAL_HEAP_OBJECT) return false;
            method = mal_object_get_own(cursor, method_key);
        }
        if (!method.present || (method.desc.flags & MAL_PROPERTY_ACCESSOR) ||
            !mal_vm_callee_has_index(vm, method.desc.value, method_function_index) ||
            !mal_vm_method_shares_constructor_scopes(
                vm, mal_value_to_function_object(method.desc.value), function)) {
            return false;
        }
#if MAL_REALMS
        if (mal_value_to_function_object(method.desc.value)->realm != vm->current_realm) {
            return false;
        }
#endif
    }
    for (i32 index = 0; index < key_count; index++) {
        i32 string_index = key_string_indices[index];
        if (string_index < 0 || string_index >= vm->runtime_image->string_constant_count) {
            return false;
        }
        MalKey key = {
            .kind = MAL_KEY_STRING,
            .value = mal_value_from_string(vm->string_constant_atoms[string_index]),
        };
        if (!mal_prototype_chain_allows_transition_store(prototype, key)) return false;
    }
    mal_object_register_constructor_cache(&function->object, prototype, nullptr, ic);
    *ic = (MalInlineCache) {
        .obj = &function->object,
        .proto_object = {prototype},
        .mode = MAL_IC_MODE_CONSTRUCTOR_LAYOUT,
    };
    return true;
}

static bool mal_ic_can_apply_transition_store(const MalObject *object, MalKey key) {
	return mal_prototype_chain_allows_transition_store(mal_object_prototype(object), key);
}

/** Arrays expose length and indices outside their shape, and functions lazily provide prototype. */
static bool mal_ic_chain_object_admits(const MalObject *object, MalKey key) {
    if (object->header.type == MAL_HEAP_ARRAY_OBJECT) {
        return key.kind == MAL_KEY_SYMBOL || (key.kind == MAL_KEY_STRING &&
            mal_value_to_string(key.value)->array_index_impossible && !mal_array_key_is_length(key));
    }
    return object->header.type == MAL_HEAP_OBJECT ||
        (mal_tag_for_heap_type(object->header.type) == MAL_VALUE_CALLABLE &&
         !mal_vm_key_is_prototype(key));
}

static bool mal_ic_try_record_inherited_slot(
    MalValue receiver, MalValue key_value, MalPropertyResolution resolution,
    MalInlineCache *ic, bool count_fill
) {
    MalHeapType receiver_type = mal_value_heap_type(receiver);
    MalObject *object = mal_value_to_object(receiver);
    MalKey key = mal_key_from_value(key_value);
    bool internal_state = mal_ic_internal_state_receiver(receiver_type);
    if ((!internal_state && !mal_ic_chain_object_admits(object, key)) ||
        (resolution.desc.flags & MAL_PROPERTY_ACCESSOR)) {
        return false;
    }

    bool dictionary_receiver = mal_object_overflow_may_hold(object, key_value);
    if ((dictionary_receiver && (internal_state || object->shape->inline_count != 0)) ||
        resolution.holder == nullptr ||
        !mal_ic_chain_object_admits(resolution.holder, key)) {
        return false;
    }

    if (dictionary_receiver && mal_object_get_own(object, key).present) {
        return false;
    }

    // Admit any-depth ordinary chains, including dictionary intermediates. Every
    // object reached after the receiver is marked as a prototype at attachment
    // time, so a later structural mutation invalidates the shared epoch.
    bool found_holder = false;
    for (MalObject *cursor = mal_object_prototype(object); cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        if (!mal_ic_chain_object_admits(cursor, key)) {
            return false;
        }
        if (cursor == resolution.holder) {
            found_holder = true;
            break;
        }
    }
    if (!found_holder) {
        return false;
    }

    MalPropertyLookup own = mal_object_get_own(resolution.holder, key);
    if (!own.present || (own.desc.flags & MAL_PROPERTY_ACCESSOR) ||
        own.desc.value != resolution.desc.value) {
        return false;
    }

    if (mal_ic_record_local_prototype_chain(
            object, resolution.holder, ic, dictionary_receiver)) {
        mal_perf_ic_note_replacement(ic, MAL_IC_MODE_INHERITED_VALUE);
        ic->shape = object->shape;
        ic->key = key_value;
        ic->value = resolution.desc.value;
        ic->slot = MAL_IC_VALUE_SLOT;
        ic->prim_kind = 0;
        ic->megamorphic = false;
        ic->mode = MAL_IC_MODE_INHERITED_VALUE;
        ic->receiver_type = dictionary_receiver
            ? MAL_IC_RECEIVER_DICTIONARY
            : (u8) receiver_type;
        if (dictionary_receiver) ic->obj = object;
        if (count_fill) MAL_PERF_COUNT(ic_inherited_fills);
        return true;
    }

    u8 mode;
    u32 slot;
    if (!mal_object_has_public_overflow(resolution.holder)) {
        i32 index = mal_shape_find(
            resolution.holder->shape, key, MAL_SHAPE_FIND_LOAD_IC);
        if (index < 0 || (resolution.holder->shape->props[index].attrs & MAL_PROPERTY_ACCESSOR)) {
            return false;
        }
        mode = MAL_IC_MODE_INHERITED_SLOT;
        slot = resolution.holder->shape->props[index].slot;
    } else {
        if (own.entry == nullptr) {
            return false;
        }
        mode = MAL_IC_MODE_INHERITED_TABLE;
        ic->entry = own.entry;
        ic->table_handle_epoch = mal_table_handle_epoch(mal_object_overflow(resolution.holder));
    }

    mal_perf_ic_note_replacement(ic, mode);
    ic->shape = object->shape;
    ic->key = key_value;
    ic->slot = slot;
    ic->prim_kind = 0;
    if (mal_prototype_chain_epoch == 0) {
        return false;
    }
    ic->proto_object[0] = mal_object_prototype(object);
    ic->proto_object[1] = resolution.holder;
    mal_ic_set_recorded_prototype_epoch(ic, mal_prototype_chain_epoch);
    ic->poly_count = 0;
    ic->megamorphic = false;
    ic->mode = mode;
    ic->receiver_type = (u8) receiver_type;
    if (count_fill) MAL_PERF_COUNT(ic_inherited_fills);
    return true;
}

bool mal_vm_probe_named_read_miss(
    MalVm *vm, MalValue receiver, i32 string_index, MalInlineCache *ic, MalValue *out
) {
    MalValue key_value = mal_value_from_string(vm->string_constant_atoms[string_index]);
    MalKey key = mal_key_from_value(key_value);
    MalObject *object = mal_value_to_object(receiver);
    for (u32 depth = 0; depth < 8; depth++) {
        if (object->header.type != MAL_HEAP_OBJECT || object->is_arguments) {
            MAL_PERF_COUNT(probe_read_unsupported[1]);
            return false;
        }
        MalPropertyLookup own = mal_object_get_own(object, key);
        if (own.present) {
            if (own.desc.flags & MAL_PROPERTY_ACCESSOR) {
                MAL_PERF_COUNT(probe_read_named_getters);
                return false;
            }
            *out = own.desc.value;
            if (depth > 0) {
                (void) mal_ic_try_record_inherited_slot(receiver, key_value,
                    (MalPropertyResolution) { .found = true, .holder = object, .desc = own.desc },
                    ic, true);
            } else if (own.entry != nullptr) {
                if (object->shape->inline_count == 0)
                    mal_ic_record_own_entry(ic, MAL_IC_MODE_OWN_TABLE, key_value, own.entry);
            } else {
                i32 index = mal_shape_find(object->shape, key, MAL_SHAPE_FIND_LOAD_IC);
                if (index >= 0 && !(object->shape->props[index].attrs & MAL_PROPERTY_ACCESSOR))
                    mal_vm_record_own_slot(ic, object->shape, key_value,
                        object->shape->props[index].slot);
            }
            return true;
        }
        object = mal_object_prototype(object);
        if (object == nullptr) {
            MAL_PERF_COUNT(probe_read_named_missing);
            return false;
        }
    }
    MAL_PERF_COUNT(probe_read_unsupported[1]);
    return false;
}

static bool mal_ic_try_record_missing(
    MalValue receiver, MalValue key_value, MalInlineCache *ic, bool site_row
) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT)) {
        return false;
    }
    MalObject *object = mal_value_to_object(receiver);
    if (mal_object_overflow_may_hold(object, key_value)) {
        return false;
    }

    const MalShape *prototype_shapes[MAL_IC_POLY_EXTRA];
    u32 depth = 0;
    bool shape_chain = true;
    for (MalObject *cursor = mal_object_prototype(object); cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT) {
            return false;
        }
        if (mal_object_has_public_overflow(cursor) || depth >= MAL_IC_POLY_EXTRA) {
            shape_chain = false;
        } else if (shape_chain) {
            prototype_shapes[depth] = cursor->shape;
        }
        depth++;
    }

    // An exact-chain entry is deliberately monomorphic. Replacing it at a site
    // that alternates dictionary/deep prototype objects turns every access into
    // a miss+refill; retain the first exact chain until a broader shaped-chain
    // entry becomes available. A later mutation of the same chain may refresh
    // its epoch normally.
    if (!shape_chain && ic->mode == MAL_IC_MODE_MISSING &&
        (ic->receiver_type == MAL_IC_MISSING_SHAPE_CHAIN ||
         ic->proto_object[0] != mal_object_prototype(object))) {
        return false;
    }

    // A receiver shape proves only own absence. Every hit still checks its
    // overflow and the entire prototype proof selected for the new row.
    const MalShape *alternate[MAL_IC_POLY_EXTRA] = {0};
    if (site_row && ic->mode == MAL_IC_MODE_MISSING && ic->key == key_value) {
        const bool exact = ic->receiver_type == MAL_IC_MISSING_EXACT_CHAIN;
        const MalShape *prior[] = {ic->shape, ic->alternate_missing_shape,
            exact ? ic->exact_missing.shapes[0] : nullptr,
            exact ? ic->exact_missing.shapes[1] : nullptr};
        u32 count = 0;
        for (u32 i = 0; i < sizeof(prior) / sizeof(prior[0]) && count < MAL_IC_POLY_EXTRA; i++) {
            if (prior[i] != nullptr && prior[i] != object->shape) alternate[count++] = prior[i];
        }
    }
    if (shape_chain) {
        for (u32 i = 0; i < depth; i++) {
            ic->poly_shape[i] = prototype_shapes[i];
        }
        ic->poly_count = (u8) depth;
        ic->receiver_type = MAL_IC_MISSING_SHAPE_CHAIN;
    } else {
        if (!mal_ic_record_local_prototype_chain(
                object, nullptr, ic, false)) {
            if (mal_prototype_chain_epoch == 0) {
                return false;
            }
            ic->proto_object[0] = mal_object_prototype(object);
            mal_ic_set_recorded_prototype_epoch(ic, mal_prototype_chain_epoch);
            ic->poly_count = 0;
        }
        ic->exact_missing.shapes[0] = alternate[1];
        ic->exact_missing.shapes[1] = alternate[2];
        ic->receiver_type = MAL_IC_MISSING_EXACT_CHAIN;
    }
    mal_perf_ic_note_replacement(ic, MAL_IC_MODE_MISSING);
    ic->shape = object->shape;
    ic->key = key_value;
    ic->slot = MAL_IC_VALUE_SLOT;
    ic->prim_kind = 0;
    ic->alternate_missing_shape = alternate[0];
    ic->megamorphic = false;
    ic->mode = MAL_IC_MODE_MISSING;
    if (site_row) MAL_PERF_COUNT(ic_load_missing_fills);
    return true;
}

/**
 * Admit a second receiver layout into an accessor row, with the holder and accessor its
 * own chain resolves. Its chain joins the row's dependencies, so a mutation along either
 * chain still clears the whole row.
 */
static bool mal_ic_try_extend_inherited_accessor(
    MalObject *object, MalValue key_value, MalObject *holder, MalValue accessor, u8 mode,
    MalInlineCache *ic
) {
    if (ic->mode != mode || ic->poly_count != 1 || ic->key != key_value ||
        object->header.type != ic->receiver_type ||
        (object->shape == ic->shape && mal_object_prototype(object) == ic->proto_object[0])) {
        return false;
    }
    if (!mal_object_extend_prototype_cache(object, holder, ic)) {
        mal_vm_property_cache_invalidate(ic);
        return false;
    }
    ic->entry = (void *) object->shape;
    ic->proto_object[2] = mal_object_prototype(object);
    mal_ic_set_accessor_alternate_value(ic, accessor);
    ic->poly_count = 2;
    return true;
}

/**
 * Record an ordinary-chain accessor's getter. The chain registration clears the row
 * on any mutation of an object between the receiver and the holder, so a hit only
 * needs the receiver's shape and first prototype, as for inherited value rows.
 */
static bool mal_ic_try_record_inherited_getter(
    MalValue receiver, MalValue key_value, MalPropertyResolution resolution,
    MalInlineCache *ic
) {
    if (!mal_vm_accessor_row_receiver(receiver) ||
        !mal_value_is_callable(resolution.desc.getter) ||
        resolution.holder == nullptr ||
        resolution.holder->header.type != MAL_HEAP_OBJECT) {
        return false;
    }
    MalObject *object = mal_value_to_object(receiver);
    if (mal_object_overflow_may_hold(object, key_value)) return false;
    bool found_holder = false;
    for (MalObject *cursor = mal_object_prototype(object); cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT) return false;
        if (cursor == resolution.holder) {
            found_holder = true;
            break;
        }
    }
    if (!found_holder) return false;
    MalPropertyLookup own =
        mal_object_get_own(resolution.holder, mal_key_from_value(key_value));
    if (!own.present || !(own.desc.flags & MAL_PROPERTY_ACCESSOR) ||
        own.desc.getter != resolution.desc.getter) {
        return false;
    }
    if (mal_ic_try_extend_inherited_accessor(
            object, key_value, resolution.holder, resolution.desc.getter,
            MAL_IC_MODE_INHERITED_GETTER, ic)) {
        return true;
    }
    if (!mal_ic_record_local_prototype_chain(object, resolution.holder, ic, false)) {
        return false;
    }
    mal_perf_ic_note_replacement(ic, MAL_IC_MODE_INHERITED_GETTER);
    ic->shape = object->shape;
    ic->key = key_value;
    ic->value = resolution.desc.getter;
    ic->slot = MAL_IC_VALUE_SLOT;
    if (object->header.type == MAL_HEAP_OBJECT && mal_value_is_native_function_object(ic->value)) {
        MalNativeFunctionObject *getter = mal_value_to_native_function_object(ic->value);
        if (mal_native_function_object_callback(getter) == mal_vm_native_private_getter) {
            MalKey private_key = mal_key_from_value(getter->slots[getter->slot_count - 1]);
            i32 index = mal_shape_find(object->shape, private_key, MAL_SHAPE_FIND_GET_OWN);
            if (index >= 0 && object->shape->props[index].slot < MAL_IC_VALUE_SLOT)
                ic->slot = (u8) object->shape->props[index].slot;
        }
    }
    ic->prim_kind = 0;
    ic->megamorphic = false;
    ic->mode = MAL_IC_MODE_INHERITED_GETTER;
    ic->receiver_type = (u8) mal_value_heap_type(receiver);
    MAL_PERF_COUNT(ic_inherited_getter_fills);
    return true;
}

/**
 * Record an ordinary-chain accessor's setter for a store site. As for getters, the
 * chain registration clears the row when anything between receiver and holder
 * changes, and the receiver's shape proves it still has no own property to write.
 */
static bool mal_ic_try_record_inherited_setter(
    MalObject *object, MalKey key, MalValue key_value, MalInlineCache *ic
) {
    if (object->header.type != MAL_HEAP_OBJECT || mal_object_overflow_may_hold(object, key_value)) {
        return false;
    }
    MalPropertyResolution resolution = mal_object_resolve_property(object, key);
    if (!resolution.found || resolution.own || !(resolution.desc.flags & MAL_PROPERTY_ACCESSOR) ||
        !mal_value_is_callable(resolution.desc.setter) || resolution.holder == nullptr ||
        resolution.holder->header.type != MAL_HEAP_OBJECT) {
        return false;
    }
    bool found_holder = false;
    for (MalObject *cursor = mal_object_prototype(object); cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT) return false;
        if (cursor == resolution.holder) {
            found_holder = true;
            break;
        }
    }
    if (!found_holder) return false;
    MalPropertyLookup own = mal_object_get_own(resolution.holder, key);
    if (!own.present || !(own.desc.flags & MAL_PROPERTY_ACCESSOR) ||
        own.desc.setter != resolution.desc.setter) {
        return false;
    }
    if (mal_ic_try_extend_inherited_accessor(
            object, key_value, resolution.holder, resolution.desc.setter,
            MAL_IC_MODE_INHERITED_SETTER, ic)) {
        return true;
    }
    if (!mal_ic_record_local_prototype_chain(object, resolution.holder, ic, false)) {
        return false;
    }
    mal_perf_ic_note_replacement(ic, MAL_IC_MODE_INHERITED_SETTER);
    ic->shape = object->shape;
    ic->key = key_value;
    ic->value = resolution.desc.setter;
    ic->slot = MAL_IC_VALUE_SLOT;
    ic->prim_kind = 0;
    ic->megamorphic = false;
    ic->mode = MAL_IC_MODE_INHERITED_SETTER;
    ic->receiver_type = MAL_HEAP_OBJECT;
    MAL_PERF_COUNT(ic_inherited_setter_fills);
    return true;
}

/**
 * Record an ordinary-chain constant getter as an inherited value row. Its callback runs
 * no code and the slot it answers is fixed when the getter is created, so while the chain
 * registration holds, every read returns that slot. As a value row it hits in the static
 * probes' value tiers, inline in full and leaf probes, instead of re-proving an accessor
 * row behind the out-of-line mode dispatch on every read.
 */
static bool mal_ic_try_record_inherited_constant_getter(
    MalValue receiver, MalValue key_value, MalPropertyResolution resolution,
    MalInlineCache *ic
) {
    MalValue getter = resolution.desc.getter;
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT) ||
        !mal_value_is_native_function_object(getter) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(getter)) !=
            mal_native_constant_getter ||
        resolution.holder == nullptr || resolution.holder->header.type != MAL_HEAP_OBJECT) {
        return false;
    }
    MalObject *object = mal_value_to_object(receiver);
    // Value rows prove the key's absence on the receiver by its shape alone.
    if (mal_object_has_public_overflow(object)) return false;
    bool found_holder = false;
    for (MalObject *cursor = mal_object_prototype(object); cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT) return false;
        if (cursor == resolution.holder) {
            found_holder = true;
            break;
        }
    }
    if (!found_holder) return false;
    MalPropertyLookup own =
        mal_object_get_own(resolution.holder, mal_key_from_value(key_value));
    if (!own.present || !(own.desc.flags & MAL_PROPERTY_ACCESSOR) || own.desc.getter != getter ||
        !mal_ic_record_local_prototype_chain(object, resolution.holder, ic, false)) {
        return false;
    }
    const MalNativeFunctionObject *function = mal_value_to_native_function_object(getter);
    mal_perf_ic_note_replacement(ic, MAL_IC_MODE_INHERITED_VALUE);
    ic->shape = object->shape;
    ic->key = key_value;
    ic->value = mal_native_function_object_get_slot(function, function->slot_count - 1);
    ic->slot = MAL_IC_VALUE_SLOT;
    ic->prim_kind = 0;
    ic->megamorphic = false;
    ic->mode = MAL_IC_MODE_INHERITED_VALUE;
    ic->receiver_type = MAL_HEAP_OBJECT;
    MAL_PERF_COUNT(ic_inherited_fills);
    return true;
}

static MalInlineCache *mal_vm_inherited_stub_for_fill(
    MalVm *vm, const MalObject *object, MalValue key, MalInlineCache *site
) {
    MalInlineCache *rows = mal_vm_inherited_property_stub_cache(vm);
    if (rows == nullptr) return nullptr;
    MalInlineCache *first = &rows[mal_inherited_stub_hash(
        object->shape, mal_object_prototype(object), key)];
    MalInlineCache *second = first + MAL_INHERITED_STUB_CACHE_SET_COUNT;
    if (site == first || site == second) return site;
    if (first->key == 0) return first;
    if (first->poly_count == 0 &&
        (first->mode == MAL_IC_MODE_INHERITED_SLOT ||
         first->mode == MAL_IC_MODE_INHERITED_TABLE ||
         (first->mode == MAL_IC_MODE_MISSING &&
          first->receiver_type == MAL_IC_MISSING_EXACT_CHAIN)) &&
        (mal_prototype_chain_epoch == 0 ||
         mal_ic_unpack_prototype_epoch(first) != mal_prototype_chain_epoch)) {
        return first;
    }
    // Keep the first resident stable; only a full set's second way is replaced.
    return second;
}

static void mal_ic_try_record_inherited(
    MalVm *vm, MalValue receiver, MalValue key_value, MalValue result,
    MalInlineCache *ic, bool fill_shared
) {
    if (!mal_value_is_object(receiver) || mal_value_is_proxy_object(receiver)) {
        MAL_PERF_COUNT(ic_inherited_reject_basic);
        return;
    }
    if (!mal_ic_key_is_stable(key_value)) {
        MAL_PERF_COUNT(ic_inherited_reject_key);
        return;
    }

    MalObject *object = mal_value_to_object(receiver);
    MalKey key;
    if (!mal_vm_value_to_property_key(vm, key_value, &key)) {
        MAL_PERF_COUNT(ic_inherited_reject_resolution);
        return;
    }
    MalPropertyResolution resolution = mal_object_resolve_property(object, key);
    if (!resolution.found) {
        if (result == mal_value_new_undefined() &&
            mal_ic_try_record_missing(receiver, key_value, ic, true)) {
            if (!fill_shared) return;
            MalInlineCache *stub = mal_vm_inherited_stub_for_fill(vm, object, key_value, ic);
            if (stub != nullptr && stub != ic) {
                // Shared replacement must bypass the per-site exact missing-chain retention policy.
                mal_ic_detach_prototype_cache(stub);
                *stub = (MalInlineCache) {0};
                (void) mal_ic_try_record_missing(
                    receiver, key_value, stub, false);
            }
            return;
        }
        MAL_PERF_COUNT(ic_inherited_reject_resolution);
        return;
    }
    if (!resolution.own && (resolution.desc.flags & MAL_PROPERTY_ACCESSOR)) {
        if (mal_ic_try_record_inherited_constant_getter(receiver, key_value, resolution, ic)) {
            if (!fill_shared) return;
            MalInlineCache *stub = mal_vm_inherited_stub_for_fill(vm, object, key_value, ic);
            if (stub != nullptr && stub != ic) {
                (void) mal_ic_try_record_inherited_constant_getter(
                    receiver, key_value, resolution, stub);
            }
            return;
        }
        if (mal_ic_try_record_inherited_getter(receiver, key_value, resolution, ic)) {
            // Shared getter rows are probed for ordinary receivers' script getters only.
            if (!fill_shared || object->header.type != MAL_HEAP_OBJECT ||
                !mal_value_is_function_object(resolution.desc.getter)) {
                return;
            }
            MalInlineCache *stub = mal_vm_inherited_stub_for_fill(vm, object, key_value, ic);
            if (stub != nullptr && stub != ic) {
                (void) mal_ic_try_record_inherited_getter(receiver, key_value, resolution, stub);
            }
            return;
        }
    }
    if (resolution.own ||
        (resolution.desc.flags & MAL_PROPERTY_ACCESSOR) ||
        resolution.desc.value != result) {
        MAL_PERF_COUNT(ic_inherited_reject_resolution);
        return;
    }

    // Builtin method calls prefer the watched row their compiled loops recognize.
    // A subclass can still register the intervening prototypes as dependencies.
    bool builtin_storage = mal_ic_builtin_storage_receiver(object->header.type) ||
        object->header.type == MAL_HEAP_ARRAY_OBJECT;
    if (!builtin_storage && mal_ic_try_record_inherited_slot(
            receiver, key_value, resolution, ic, true)) {
        // Shared rows are probed for ordinary receivers only.
        if (!fill_shared || object->header.type != MAL_HEAP_OBJECT) return;
        MalInlineCache *stub = mal_vm_inherited_stub_for_fill(vm, object, key_value, ic);
        if (stub != nullptr && stub != ic) {
            (void) mal_ic_try_record_inherited_slot(
                receiver, key_value, resolution, stub, false);
        }
        return;
    }

    // The watched row rejects a receiver with public overflow on every hit.
    // An exact dictionary row also tracks mutations that could shadow the method.
    bool fillable = mal_vm_watched_rows_fillable(vm) && !mal_object_has_public_overflow(object);
    bool stable_chain = false;
    for (MalObject *cursor = fillable ? mal_object_prototype(object) : nullptr; cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (!cursor->watched_method_proto) {
            break;
        }
        if (cursor == resolution.holder) {
            stable_chain = true;
            break;
        }
    }
    if (!stable_chain) {
        if (builtin_storage &&
            mal_ic_try_record_inherited_slot(receiver, key_value, resolution, ic, true)) {
            return;
        }
        if (fillable) MAL_PERF_COUNT(ic_inherited_reject_chain);
        else MAL_PERF_COUNT(ic_inherited_reject_basic);
        return;
    }

    mal_perf_ic_note_replacement(ic, MAL_IC_MODE_INHERITED_VALUE);
    mal_ic_detach_prototype_cache(ic);
    ic->shape = object->shape;
    ic->key = key_value;
    ic->value = result;
    ic->obj = mal_object_prototype(object);
    ic->watched_epoch = (u32) vm->semantic_epochs.watched_methods;
    ic->slot = MAL_IC_VALUE_SLOT;
    ic->prim_kind = 0;
    ic->poly_count = 0;
    ic->megamorphic = false;
    ic->mode = MAL_IC_MODE_INHERITED_VALUE;
    ic->receiver_type = (u8) object->header.type;
    MAL_PERF_COUNT(ic_inherited_fills);
}

// Receivers alternating between classes would otherwise re-register the row on every miss.
#define MAL_ACCESSOR_PROBE_REFILL_LIMIT 4

static bool mal_vm_record_super_property(
    MalObject *base, MalKey key, MalValue site_key, MalInlineCache *ic, MalPropertyDesc *resolved);

bool mal_vm_probe_accessor_read_miss(
    MalVm *vm, MalValue receiver, i32 string_index, MalInlineCache *ic, bool setter,
    MalValue *out
) {
    u8 mode = setter ? MAL_IC_MODE_INHERITED_SETTER : MAL_IC_MODE_INHERITED_GETTER;
    // prim_kind is unused by accessor rows; a probe's row counts its refills there.
    u8 refills = ic->mode == mode || ic->mode == MAL_IC_MODE_OWN_GETTER ||
            ic->mode == MAL_IC_MODE_SUPER_GETTER
        ? (u8) (ic->prim_kind + 1) : 0;
    MalValue key_value = mal_value_from_string(vm->string_constant_atoms[string_index]);
    MalKey key = mal_key_from_value(key_value);
    bool recorded = false;
    // Exotic and primitive receivers decline too: the site's own access serves them.
    if (refills <= MAL_ACCESSOR_PROBE_REFILL_LIMIT && mal_vm_accessor_row_receiver(receiver)) {
        MalObject *object = mal_value_to_object(receiver);
        if (setter) {
            recorded = mal_ic_try_record_inherited_setter(object, key, key_value, ic);
        } else {
            void *entry;
            MalPropertyResolution resolution = mal_object_resolve_property_with_entry(object, key, &entry);
            if (resolution.found && (resolution.desc.flags & MAL_PROPERTY_ACCESSOR)) {
                // A super base, or any object serving as a prototype, is usually the one
                // receiver its site sees. Its row keeps the getter itself, valid while the
                // registration from that object through the holder sees no mutation, so
                // a hit compares identity instead of reading the holder's table. Like an
                // inherited row it refills for a new object up to the limit; the last
                // refill leaves alternating receivers to the shape-keyed rows below.
                MalPropertyDesc resolved;
                if (refills < MAL_ACCESSOR_PROBE_REFILL_LIMIT && object->is_prototype &&
                    object->header.type == MAL_HEAP_OBJECT &&
                    mal_value_is_callable(resolution.desc.getter) &&
                    mal_vm_record_super_property(object, key, key_value, ic, &resolved)) {
                    MAL_PERF_COUNT(ic_accessor_probe_exact_fills);
                    ic->prim_kind = refills;
                    *out = ic->value;
                    return true;
                }
                if (resolution.own && object->header.type == MAL_HEAP_OBJECT && entry != nullptr &&
                    mal_value_is_callable(resolution.desc.getter)) {
                    mal_ic_record_own_entry(ic, MAL_IC_MODE_OWN_GETTER, key_value, entry);
                    ic->shape = object->shape;
                    ic->prim_kind = refills;
                    *out = resolution.desc.getter;
                    return true;
                }
                recorded = !resolution.own &&
                    mal_ic_try_record_inherited_getter(receiver, key_value, resolution, ic);
            }
        }
    }
    if (!recorded) {
        mal_perf_ic_note_replacement(ic, MAL_IC_MODE_ACCESSOR_DECLINED);
        mal_ic_detach_prototype_cache(ic);
        ic->mode = MAL_IC_MODE_ACCESSOR_DECLINED;
        return false;
    }
    ic->prim_kind = refills;
    // The receiver may have joined the row as its second layout, with its own accessor.
    return mal_vm_inherited_accessor_row_holds(receiver, key_value, ic, out);
}

bool mal_vm_probe_super_home_getter_miss(
    MalVm *vm, MalValue home, i32 string_index, MalInlineCache *ic, MalValue *out
) {
    return mal_vm_probe_accessor_read(
        vm, mal_vm_op_load_prototype(home), string_index, ic, false, out);
}

static inline bool mal_ic_is_getter_row(const MalInlineCache *ic) {
    return ic->mode == MAL_IC_MODE_INHERITED_GETTER || ic->mode == MAL_IC_MODE_OWN_GETTER;
}

/**
 * The shared inherited row holding a script getter for this ordinary receiver's layout.
 * A site keeps one row, so a site that reads an own field from most receivers and an
 * inherited getter from others would refill that row, with its chain registration, on
 * every alternation. The shared row answers the getter receivers and leaves the site's
 * own-slot row in place, as the shared value rows do for inherited data.
 */
static const MalInlineCache *mal_vm_inherited_getter_stub_row(
    const MalVm *vm, MalValue object_value, MalValue key_value, MalValue *getter
) {
    if (vm->inherited_property_stub == nullptr ||
        !mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT)) {
        return nullptr;
    }
    const MalObject *object = mal_value_to_object(object_value);
    const MalInlineCache *row = &vm->inherited_property_stub[mal_inherited_stub_hash(
        object->shape, mal_object_prototype(object), key_value)];
    for (int way = 0; way < 2; way++, row += MAL_INHERITED_STUB_CACHE_SET_COUNT) {
        if (row->mode == MAL_IC_MODE_INHERITED_GETTER &&
            mal_vm_inherited_accessor_row_holds(object_value, key_value, row, getter)) {
            return row;
        }
    }
    return nullptr;
}

/**
 * Call the getter of a getter row that still holds for the receiver. Getters run user
 * code, so these rows hit only on slow paths, after the caller rooted its operands.
 */
__attribute__((noinline)) bool mal_vm_getter_row_try_load(
    MalVm *vm, MalValue object_value, MalValue key_value, const MalInlineCache *ic,
    MalValue *out
) {
    MalValue getter;
    if (ic->mode == MAL_IC_MODE_INHERITED_GETTER &&
        mal_vm_inherited_accessor_row_holds(object_value, key_value, ic, &getter)) {
        MAL_PERF_COUNT(ic_load_inherited_getter_hits);
    } else {
        // Own table keys never repeat a shaped key only while the shape is empty.
        const MalObject *object = ic->mode == MAL_IC_MODE_OWN_GETTER && key_value == ic->key
            ? mal_vm_as_own_slot_object(object_value) : nullptr;
        if (object == nullptr || object->shape->inline_count != 0 ||
            mal_object_overflow(object) == nullptr ||
            !mal_property_read_getter_hint(mal_object_overflow(object), ic->entry, key_value, &getter)) {
            return false;
        }
        MAL_PERF_COUNT(ic_load_own_getter_hits);
        if (!mal_value_is_callable(getter)) {
            *out = MAL_VALUE_UNDEFINED;
            return true;
        }
    }
    if (mal_vm_native_getter_try_read(vm, getter, object_value, out)) return true;
    MalCompletion completion = mal_vm_call_value(vm, getter, object_value, nullptr, 0);
    if (completion.kind != MAL_COMPLETION_NORMAL) vm->completion = completion;
    *out = completion.kind == MAL_COMPLETION_NORMAL ? completion.value : MAL_VALUE_UNDEFINED;
    return true;
}

static MalValue mal_vm_op_load_property_ic_keyed(
    MalVm *vm, MalValue object_value, MalKey key, MalInlineCache *ic,
    bool static_probe_missed MAL_PROFILE_PROPERTY_LOAD_SITE
) {
    MAL_PERF_COUNT(ic_load_fallbacks);
    MalValue key_value = key.value;
    MalValue getter_value;
    if (mal_ic_is_getter_row(ic) &&
        mal_vm_getter_row_try_load(vm, object_value, key_value, ic, &getter_value)) {
        return getter_value;
    }
    // The static miss front already probed the shared getter rows.
    MalValue stub_getter;
    const MalInlineCache *getter_stub = static_probe_missed
        ? nullptr : mal_vm_inherited_getter_stub_row(vm, object_value, key_value, &stub_getter);
    if (getter_stub != nullptr &&
        mal_vm_getter_row_try_load(vm, object_value, key_value, getter_stub, &getter_value)) {
        return getter_value;
    }
    MalValue special_value;
    if (!static_probe_missed &&
        mal_vm_special_try_load(vm, object_value, key_value, ic, &special_value)) {
        return special_value;
    }
    MalValue inherited_value;
    if (!static_probe_missed &&
        mal_vm_inherited_try_load(vm, object_value, key_value, ic, &inherited_value)) {
        return inherited_value;
    }
    bool inherited_stub_already_probed =
        static_probe_missed &&
        mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT) &&
        mal_vm_inherited_stub_site(ic);
    if (!inherited_stub_already_probed &&
        vm->inherited_property_stub != nullptr &&
        mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT) &&
        mal_ic_key_is_stable(key_value)) {
        const MalObject *object = mal_value_to_object(object_value);
        const MalInlineCache *stub =
            &vm->inherited_property_stub[mal_inherited_stub_hash(
                object->shape, mal_object_prototype(object), key_value)];
        if (mal_vm_inherited_try_load(
                vm, object_value, key_value, stub, &inherited_value) ||
            mal_vm_inherited_try_load(
                vm, object_value, key_value, stub + MAL_INHERITED_STUB_CACHE_SET_COUNT,
                &inherited_value)) {
            // An empty site would otherwise reach this shared row through the slow path forever.
            if (ic->mode == MAL_IC_MODE_SHAPE && ic->shape == nullptr) {
                // The shared hit already occupies a way; copying it again could evict its peer.
                mal_ic_try_record_inherited(vm, object_value, key_value, inherited_value, ic, false);
            }
            return inherited_value;
        }
    }
    // Array `.length`: an exotic own field (not a shape slot, and arrays are not
    // MAL_HEAP_OBJECT). Read it directly and record an exact-key mode so subsequent
    // accesses can read the current length in the caller's inline fast path.
    if (mal_value_is_heap_type(object_value, MAL_HEAP_ARRAY_OBJECT) && mal_value_is_string(key_value)
        && mal_array_key_is_length((MalKey){.kind = MAL_KEY_STRING, .value = key_value})) {
        if (mal_ic_key_is_stable_string(key_value)) {
            mal_ic_record_special(
                vm, ic, MAL_IC_MODE_ARRAY_LENGTH, 0, key_value,
                mal_value_new_undefined(), nullptr);
        }
        return mal_ops_number_value((f64) ((const MalArrayObject *) mal_value_to_heap(object_value))->length);
    }
    if (mal_value_is_typed_array_object(object_value) && mal_value_is_string(key_value) &&
        mal_array_key_is_length((MalKey) {.kind = MAL_KEY_STRING, .value = key_value})) {
        MalTypedArrayObject *array;
        u32 length;
        if (mal_ic_key_is_stable_string(key_value) &&
#if MAL_PROFILE && MAL_PERF_STATS
            (mal_vm_try_typed_array_length(object_value, ic, &array, &length) ||
             (MAL_PROFILE_PROPERTY_LOOKUP(vm, profile_site_id),
              mal_vm_resolve_typed_array_length(vm, object_value, ic, &array, &length)))) {
#else
            mal_vm_admit_typed_array_length(vm, object_value, ic, &array, &length)) {
#endif
            return mal_value_from_u32(length);
        }
    }
    u8 byte_length_mode = mal_value_is_typed_array_object(object_value)
        ? MAL_IC_MODE_TYPED_ARRAY_BYTE_LENGTH
        : mal_value_is_heap_type(object_value, MAL_HEAP_ARRAY_BUFFER_OBJECT) &&
                !mal_value_to_array_buffer_object(object_value)->shared
            ? MAL_IC_MODE_ARRAY_BUFFER_BYTE_LENGTH
            : MAL_IC_MODE_SHAPE;
    if (byte_length_mode != MAL_IC_MODE_SHAPE && mal_value_is_string(key_value) &&
        mal_string_equals_ascii(mal_value_to_string(key_value), "byteLength") &&
        mal_ic_key_is_stable_string(key_value)) {
        i64 byte_length =
            key_value == ic->key ? mal_vm_byte_length_row_read(object_value, ic) : -1;
        if (byte_length < 0 &&
            (MAL_PROFILE_PROPERTY_LOOKUP(vm, profile_site_id),
             mal_vm_record_builtin_extent(
                 mal_value_to_object(object_value),
                 (MalKey) {.kind = MAL_KEY_STRING, .value = key_value}, byte_length_mode, ic))) {
            byte_length = mal_vm_byte_length_row_read(object_value, ic);
        }
        if (byte_length >= 0) return mal_value_from_u32((u32) byte_length);
    }
    u32 data_view_length;
    if (mal_value_is_data_view_object(object_value) && mal_value_is_string(key_value) &&
        mal_string_equals_ascii(mal_value_to_string(key_value), "byteLength") &&
        mal_vm_admit_data_view_byte_length(vm, object_value, &data_view_length)) {
        if (mal_ic_key_is_stable_string(key_value)) {
            mal_ic_record_special(
                vm, ic, MAL_IC_MODE_DATA_VIEW_BYTE_LENGTH, 0, key_value,
                mal_value_new_undefined(), nullptr);
        }
        return mal_value_from_u32(data_view_length);
    }
    usize collection_size;
    if ((mal_value_is_map_object(object_value) || mal_value_is_set_object(object_value)) &&
        mal_value_is_string(key_value) &&
        mal_string_equals_ascii(mal_value_to_string(key_value), "size") &&
        mal_vm_admit_collection_size(vm, object_value, &collection_size)) {
        if (mal_ic_key_is_stable_string(key_value)) {
            mal_ic_record_special(
                vm, ic, MAL_IC_MODE_COLLECTION_SIZE, 0, key_value,
                mal_value_new_undefined(), nullptr);
        }
        return mal_value_from_i32((i32) collection_size);
    }
    MalObject *slot_object = mal_vm_as_own_slot_object(object_value);
    if (slot_object != nullptr) {
        MalObject *object = slot_object;
        bool ordinary_static_probe_missed =
            static_probe_missed && object->header.type == MAL_HEAP_OBJECT;
        MalValue own_table_value;
        if (!ordinary_static_probe_missed &&
            ic->mode == MAL_IC_MODE_OWN_TABLE &&
            mal_vm_own_table_try_load(object, key_value, ic, &own_table_value)) {
            return own_table_value;
        }
        // Hit needs the same shape AND the same key: a computed-key site (o[k])
        // reuses one cache entry across different keys, so the key must match too.
        if (!ordinary_static_probe_missed &&
            ic->mode == MAL_IC_MODE_SHAPE && object->shape == ic->shape && key_value == ic->key) {
            MAL_PERF_COUNT(ic_load_slow_mono_hits);
            return mal_object_field_load(object, ic->slot);
        }
        // A watched intrinsic's own overflow property, cached by value. Same-layout
        // intrinsics share a shape but differ in overflow values, so the row also
        // requires exact object identity. Otherwise re-resolve, which may refill.
        if (!ordinary_static_probe_missed &&
            ic->mode == MAL_IC_MODE_WATCHED_VALUE && object->shape == ic->shape &&
            key_value == ic->key && mal_vm_watched_row_current(vm, ic->watched_epoch) &&
            object == ic->obj) {
            MAL_PERF_COUNT(ic_load_watched_hits);
            return ic->value;
        }
        // Polymorphic overflow: a previously-seen alternate shape for the same key
        // (matches the inline fast path in mal_vm_indexed_fast_load).
        if (!ordinary_static_probe_missed &&
            ic->mode == MAL_IC_MODE_SHAPE && ic->poly_count > 0 && key_value == ic->key) {
            for (u8 i = 0; i < ic->poly_count; i++) {
                if (object->shape == ic->poly_shape[i]) {
                    MAL_PERF_COUNT(ic_load_poly_hits);
                    return mal_vm_object_poly_load(object, ic, i);
                }
            }
        }
        // Megamorphic: consult the shared stub cache before a shape search (serves
        // the interpreter and any compiled access whose inline stub probe was cold).
        MalValue stub_value;
        if (mal_vm_load_stub_try(vm, object, key_value, ic, &stub_value)) {
            return stub_value;
        }
        MAL_PROFILE_PROPERTY_LOOKUP(vm, profile_site_id);
        if (ic->megamorphic || key_value != ic->key) MAL_PERF_COUNT(ic_load_mega_misses);
        if (key.kind == MAL_KEY_STRING || mal_ic_key_is_shape_symbol(key_value)) {
            i32 idx = mal_shape_find(object->shape, key, MAL_SHAPE_FIND_LOAD_IC);
            if (idx >= 0) {
                MAL_PERF_COUNT(ic_load_shape_hits);
                const MalShapeProp *prop = &object->shape->props[idx];
                if (prop->attrs & MAL_PROPERTY_ACCESSOR)
                    return mal_vm_op_load_property_keyed(vm, object_value, key);
                // Canonical string atoms are rooted by the VM, and shape symbols by
                // the transition tree, for the lifetime of this VM-owned cache row,
                // so pointer identity is ABA-safe even when the source expression
                // produced a collectable string.
                if (mal_ic_key_is_stable_name(key_value)) {
                    if (mal_object_storage_is_borrowed(object)) {
                        mal_ic_record_special(
                            vm, ic, MAL_IC_MODE_FUNCTION_METADATA, 0, key_value,
                            MAL_VALUE_UNDEFINED, nullptr);
                        ic->slot = prop->slot;
                        return mal_object_field_load_shaped(object, prop->slot);
                    }
                    mal_vm_record_own_slot(ic, object->shape, key_value, prop->slot);
                    MAL_PERF_COUNT(ic_load_shape_fills);
                    // Warm the shared stub cache so a megamorphic site's next access to
                    // this (shape,key) is an O(1) probe rather than another shape search.
                    MalPropertyStubEntry *stub =
                        &mal_vm_property_stub_cache(vm)[
                            mal_stub_hash(object->shape, key_value)];
                    stub->shape = object->shape;
                    stub->key = key_value;
                    stub->slot = prop->slot;
                    stub->attrs = prop->attrs;
                } else {
                    MAL_PERF_COUNT(ic_load_shape_uncacheable);
                }
                return mal_object_field_load(object, prop->slot);
            }
            // Own overflow-table data property on a watched intrinsic (String, Math,
            // JSON, Object, Array, …): its many static/namespace methods live in the
            // overflow table (no shape slot), so `String.fromCharCode` / `Math.floor`
            // would re-hash every call. Cache the value until a watched intrinsic
            // changes. Accessors are excluded (their getter must run per access).
            if (key.kind == MAL_KEY_STRING &&
                object->watched_method_proto && mal_vm_watched_rows_fillable(vm)
                && mal_ic_key_is_stable_string(key_value)) {
                MalPropertyLookup own = mal_object_get_own(object, key);
                if (own.present && !(own.desc.flags & MAL_PROPERTY_ACCESSOR)) {
                    mal_ic_record_watched(vm, ic, object, key_value, own.desc.value);
                    MAL_PERF_COUNT(ic_load_watched_fills);
                    return own.desc.value;
                }
            }
        }
        if (object->header.type == MAL_HEAP_OBJECT &&
            object->shape->inline_count == 0 && mal_object_overflow(object) != nullptr &&
            (key.kind == MAL_KEY_STRING || mal_ic_key_is_stable(key_value))) {
            MalValue result = mal_value_new_undefined();
            MalPropertyLookup own = mal_property_lookup(mal_object_overflow(object), key);
            if (own.present) {
                if (mal_ic_key_is_stable(key_value)) {
                    mal_ic_record_own_entry(
                        ic, mal_ic_own_entry_mode(own.desc.flags), key_value, own.entry);
                }
                if (!(own.desc.flags & MAL_PROPERTY_ACCESSOR)) return own.desc.value;
                mal_vm_desc_read(vm, own.desc, object_value, &result);
            } else if (mal_object_prototype(object) != nullptr) {
                mal_vm_get_property_with_receiver(
                    vm, mal_value_from_object(mal_object_prototype(object)), key, object_value, &result);
            }
            if (!own.present && vm->completion.kind != MAL_COMPLETION_THROW) {
                mal_ic_try_record_inherited(
                    vm, object_value, key_value, result, ic, true);
            }
            return result;
        }
        // Indexed and internal fields never occupy these named data rows.
        if (object->header.type != MAL_HEAP_OBJECT && object->shape->inline_count == 0 &&
            mal_object_overflow(object) != nullptr && key.kind == MAL_KEY_STRING &&
            mal_ic_key_is_stable_string(key_value)) {
            MalPropertyLookup own = mal_property_lookup(mal_object_overflow(object), key);
            if (own.present) {
                if (mal_native_function_lazy_prototype(object, own.desc)) {
                    return mal_vm_function_prototype(vm, object_value);
                }
                mal_ic_record_own_entry(
                    ic, mal_ic_own_entry_mode(own.desc.flags), key_value, own.entry);
                MalValue result = MAL_VALUE_UNDEFINED;
                (void) mal_vm_desc_read(vm, own.desc, object_value, &result);
                return result;
            }
        }
        MAL_PERF_COUNT(ic_load_plain_generic);
        MalValue result = mal_vm_op_load_property_keyed(vm, object_value, key);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_ic_try_record_inherited(vm, object_value, key_value, result, ic, true);
        }
        return result;
    }

    // Primitive-method inline cache: a method-name load on a string/number/boolean/
    // symbol/bigint resolves on that kind's prototype every time otherwise (the
    // dominant cost of string/number-method-heavy loops). Cache the resolved method
    // until a watched prototype changes.
    u8 prim_kind = mal_vm_primitive_method_kind(object_value);
    if (prim_kind != 0) {
        if (prim_kind == MAL_PRIM_KIND_STRING && mal_value_is_string(key_value) &&
            mal_array_key_is_length((MalKey){.kind = MAL_KEY_STRING, .value = key_value})) {
            if (mal_ic_key_is_stable_string(key_value)) {
                mal_ic_record_special(
                    vm, ic, MAL_IC_MODE_STRING_LENGTH, 0, key_value,
                    mal_value_new_undefined(), nullptr);
            }
            return mal_value_from_i32((i32) mal_value_to_string(object_value)->length);
        }
        MAL_PROFILE_PROPERTY_LOOKUP(vm, profile_site_id);
        MalValue result = mal_vm_op_load_property_keyed(vm, object_value, key);
        // Cache only a plain DATA method resolved on the watched prototype chain:
        // an immortal string key that is not a string-receiver exotic own (length /
        // canonical index, resolved on the value not the prototype) and not an
        // accessor (whose getter must run each time).
        if (mal_vm_watched_rows_fillable(vm)
            && vm->completion.kind != MAL_COMPLETION_THROW
            && mal_ic_key_is_stable_string(key_value)) {
            MalKey key = {.kind = MAL_KEY_STRING, .value = key_value};
            bool string_exotic = prim_kind == MAL_PRIM_KIND_STRING &&
                (mal_array_key_is_length(key) ||
                    mal_vm_string_is_canonical_numeric_index(vm, mal_value_to_string(key_value)));
            if (!string_exotic) {
                MalObject *proto =
                    mal_value_to_object(vm->intrinsics[mal_vm_primitive_method_proto_slot(prim_kind)]);
                MalPropertyResolution res = mal_object_resolve_property(proto, key);
                // Only a change to a watched object advances the row's epoch, so the
                // resolution must not pass any other, such as a reparenting target.
                bool watched_chain = res.found;
                for (const MalObject *cursor = proto; watched_chain && cursor != res.holder;
                     cursor = mal_object_prototype(cursor)) {
                    watched_chain = cursor != nullptr && cursor->watched_method_proto;
                }
                if (watched_chain && res.holder->watched_method_proto &&
                    !(res.desc.flags & MAL_PROPERTY_ACCESSOR) &&
                    res.desc.value == result) {
                    mal_ic_record_special(
                        vm, ic, MAL_IC_MODE_PRIMITIVE_VALUE, prim_kind,
                        key_value, result, proto);
                    MAL_PERF_COUNT(ic_load_primitive_fills);
                }
            }
        } else {
            MAL_PERF_COUNT(ic_load_primitive_uncacheable);
        }
        return result;
    }

    // Watched-intrinsic constructor/function own property (String.fromCharCode,
    // Object.keys, Array.from, …): these are native-function objects, not
    // MAL_HEAP_OBJECT, so the object branch above skipped them. Cache their own
    // overflow-table methods by value while the protector holds (same rules as the
    // plain-object namespaces Math/JSON handled above). Non-watched objects fall
    // straight through (one predictable flag load).
    if (mal_value_is_object(object_value)) {
        MalObject *object = mal_value_to_object(object_value);
        if (object->watched_method_proto && mal_vm_watched_rows_fillable(vm)) {
            // Object identity — not just shape — because the typed-array
            // constructors share one shape yet differ in overflow values
            // (BYTES_PER_ELEMENT, name, …); shape+key alone would false-hit at a
            // polymorphic site iterating over constructors.
            if (ic->mode == MAL_IC_MODE_WATCHED_VALUE
#if MAL_REALMS
                && ic->prim_kind == 0
#endif
                && object == ic->obj && key_value == ic->key &&
                mal_vm_watched_row_current(vm, ic->watched_epoch)) {
                MAL_PERF_COUNT(ic_load_watched_hits);
                return ic->value;
            }
            if (mal_ic_key_is_stable_string(key_value)) {
                MAL_PROFILE_PROPERTY_LOOKUP(vm, profile_site_id);
                MalKey key = {.kind = MAL_KEY_STRING, .value = key_value};
                MalPropertyLookup own = mal_object_get_own(object, key);
                if (own.present && !(own.desc.flags & MAL_PROPERTY_ACCESSOR)) {
                    mal_ic_record_watched(vm, ic, object, key_value, own.desc.value);
                    MAL_PERF_COUNT(ic_load_watched_fills);
                    return own.desc.value;
                }
            }
        }
    }
    MAL_PROFILE_PROPERTY_LOOKUP(vm, profile_site_id);
    MAL_PERF_COUNT(ic_load_other_generic);
    MalValue result = mal_vm_op_load_property_keyed(vm, object_value, key);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_ic_try_record_inherited(vm, object_value, key_value, result, ic, true);
    }
    return result;
}

static MalValue mal_vm_op_load_property_ic_impl(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic,
    bool static_probe_missed MAL_PROFILE_PROPERTY_LOAD_SITE
) {
    if (mal_value_is_nil(object_value)) {
        MAL_PROFILE_PROPERTY_LOOKUP(vm, profile_site_id);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot read properties of null or undefined");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue roots[] = {object_value, key_value};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalKey key;
    MalValue result = MAL_VALUE_UNDEFINED;
    if (mal_vm_to_property_query(vm, key_value, &key)) {
        // A coercion-created query has no atom root. Keep it alive through
        // getters/proxies and the subsequent cache-admission checks.
        roots[1] = key.value;
        // A baked string constant queries through this VM's atom, but the caller's
        // inline probe compares the constant itself. Both name the same property,
        // so the row speaks the atom inside the slow path and the constant outside.
        bool retarget = !static_probe_missed && key.kind == MAL_KEY_STRING &&
            key.value != key_value && mal_value_is_string(key_value) &&
            mal_value_to_string(key_value)->header.storage == MAL_HEAP_STORAGE_IMMORTAL;
        if (retarget && ic->key == key_value) ic->key = key.value;
        result = mal_vm_op_load_property_ic_keyed(
            vm, object_value, key, ic, static_probe_missed MAL_PROFILE_PROPERTY_LOAD_ARG(profile_site_id));
        if (retarget && ic->key == key.value) ic->key = key_value;
#if MAL_PROFILE && MAL_PERF_STATS
    } else {
        MAL_PROFILE_PROPERTY_LOOKUP(vm, profile_site_id);
#endif
    }
    mal_gc_unroot(&span);
    return result;
}

/*
 * Dictionary receivers addressed by varying string keys defeat per-site caches.
 * A STRING probe of the own table is exact for these keys: canonical index
 * strings live in INDEX rows, so they miss here and keep the generic path, as do
 * accessors, absent keys and every non-dictionary receiver.
 */
static MalTable *mal_vm_dictionary_receiver_table(MalValue object_value, MalValue key_value) {
    if (!mal_value_is_string(key_value) ||
        !mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT)) {
        return nullptr;
    }
    const MalObject *object = (const MalObject *) mal_value_to_heap(object_value);
    return object->shape->inline_count == 0 && mal_object_has_public_overflow(object)
        ? mal_object_overflow(object) : nullptr;
}

// Out of line with the rooted slow path, which would otherwise give the stub hits a frame.
static __attribute__((noinline)) MalValue mal_vm_op_load_property_ic_uncached(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
    MAL_PROFILE_PROPERTY_LOAD_SITE
) {
    // A cacheable key at a cold or same-key site fills and keeps the entry-hinted
    // own-table row; keys the site cannot cache, or one varying past its row, probe directly.
    bool cacheable = mal_ic_key_is_stable_string(key_value) &&
        (ic->mode != MAL_IC_MODE_OWN_TABLE || ic->key == key_value);
    MalTable *table = cacheable ? nullptr : mal_vm_dictionary_receiver_table(object_value, key_value);
    if (table != nullptr) {
        MalPropertyRead read = mal_property_read(
            table, (MalKey) {.kind = MAL_KEY_STRING, .value = key_value});
        if (read.kind == MAL_PROPERTY_READ_DATA) {
            MAL_PERF_COUNT(ic_load_dictionary_direct_hits);
            return read.value;
        }
    }
    const MalObject *object = mal_vm_as_object(object_value);
    if (object != nullptr && mal_ic_key_is_stable_string(key_value) &&
        (ic->mode != MAL_IC_MODE_SHAPE || ic->shape != nullptr)) {
        // Compiled constants and the VM atoms used by shared rows can be distinct strings.
        MalValue stub_key = key_value;
        const MalString *name = mal_value_to_string(key_value);
        if (!name->property_atom) {
            MalString *atom = mal_vm_string_constant_atom(vm, name);
            if (atom != nullptr) {
                stub_key = mal_value_from_string(atom);
                if (vm->property_stub != nullptr) {
                    const MalPropertyStubEntry *own =
                        &vm->property_stub[mal_stub_hash(object->shape, stub_key)];
                    if (own->shape == object->shape && own->key == stub_key) {
                        MAL_PERF_COUNT(ic_load_mega_hits);
                        return mal_object_field_load(object, own->slot);
                    }
                }
            }
        }
        MalValue value;
        if (vm->inherited_property_stub != nullptr &&
            mal_vm_inherited_stub_try_load_key(vm, object_value, object, stub_key, &value)) {
            return value;
        }
    }
    return mal_vm_op_load_property_ic_impl(
        vm, object_value, key_value, ic, false MAL_PROFILE_PROPERTY_LOAD_ARG(profile_site_id));
}

/**
 * An array receiver's string key that may name an element: index strings, such as for-in
 * keys over an array, name the same elements as numbers. A key that reads no element here,
 * including a name on its first, memoizing rejection, skips the stub for the complete
 * load, which answers it as well.
 */
static __attribute__((noinline)) MalValue mal_vm_op_load_property_ic_array_index(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
    MAL_PROFILE_PROPERTY_LOAD_SITE
) {
    u32 index;
    MalValue element;
    if (mal_vm_string_to_array_index(mal_value_to_string(key_value), &index) &&
        mal_vm_array_try_get_proven_index(
            (const MalArrayObject *) mal_value_to_heap(object_value), index, &element)) {
        MAL_PERF_COUNT(ic_load_index_string_hits);
        return element;
    }
    return mal_vm_op_load_property_ic_uncached(
        vm, object_value, key_value, ic MAL_PROFILE_PROPERTY_LOAD_ARG(profile_site_id));
}

MalValue MAL_PROFILE_PROPERTY_LOAD_HELPER(mal_vm_op_load_property_ic)(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
    MAL_PROFILE_PROPERTY_LOAD_SITE
) {
    // The index parse takes an out-parameter, and so a frame; a name whose rejection is
    // memoized goes straight to the stub.
    if (mal_value_is_string(key_value) &&
        mal_value_is_heap_type(object_value, MAL_HEAP_ARRAY_OBJECT) &&
        !mal_value_to_string(key_value)->array_index_impossible) {
        return mal_vm_op_load_property_ic_array_index(
            vm, object_value, key_value, ic MAL_PROFILE_PROPERTY_LOAD_ARG(profile_site_id));
    }
    // Stub rows are keyed by atom identity, so any other string merely misses and a
    // hit needs neither key conversion nor rooting.
    const MalObject *object = mal_value_is_string(key_value) && vm->property_stub != nullptr
        ? mal_vm_as_own_slot_object(object_value) : nullptr;
    const MalPropertyStubEntry *e = object != nullptr
        ? mal_vm_load_stub_probe(vm->property_stub, object, key_value, ic) : nullptr;
    if (e != nullptr) return mal_vm_load_stub_hit(ic, object, key_value, e);
    return mal_vm_op_load_property_ic_uncached(
        vm, object_value, key_value, ic MAL_PROFILE_PROPERTY_LOAD_ARG(profile_site_id));
}

#if MAL_PROFILE && MAL_PERF_STATS
MalValue mal_vm_op_load_property_ic(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
) {
    return mal_vm_op_load_property_ic_profiled(vm, object_value, key_value, ic, -1);
}
#endif

MalValue mal_vm_load_registered_string_property(
    MalVm *vm, MalValue receiver, MalValue key, MalInlineCache *site
) {
    MalValue result;
    if (site->mode == MAL_IC_MODE_MISSING &&
        mal_vm_inherited_try_load(vm, receiver, key, site, &result)) return result;
    result = mal_vm_indexed_fast_load(vm, receiver, key, site);
    if (result == MAL_VALUE_UNDEFINED && vm->completion.kind != MAL_COMPLETION_THROW &&
        mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT) &&
        mal_value_to_string(key)->array_index_impossible &&
        !mal_object_resolve_property(mal_value_to_object(receiver), mal_key_from_value(key)).found) {
        mal_ic_try_record_missing(receiver, key, site, true);
    }
    return result;
}

#define MAL_STATIC_LOAD_SET_COUNT 32

typedef struct MalStaticLoadSite {
    const byte *name;
    MalInlineCache ic;
} MalStaticLoadSite;

struct MalStaticLoadSites {
    MalStaticLoadSite sets[MAL_STATIC_LOAD_SET_COUNT][2];
    u8 next[MAL_STATIC_LOAD_SET_COUNT];
};

static void mal_vm_static_load_sites_free(MalVm *vm) {
    struct MalStaticLoadSites *table = vm->static_load_sites;
    if (table == nullptr) return;
    for (usize i = 0; i < countof(table->sets); i++) {
        for (usize way = 0; way < countof(table->sets[i]); way++) {
            mal_object_unregister_prototype_cache(&table->sets[i][way].ic);
        }
    }
    free(table);
    vm->static_load_sites = nullptr;
}

bool mal_vm_get_static(MalVm *vm, MalValue receiver, const byte *name, MalValue *out) {
    MalKey key = mal_intrinsic_static_string_key(vm, name);
    struct MalStaticLoadSites *table = vm->static_load_sites;
    if (table == nullptr) {
        table = calloc(1, sizeof(*table));
        if (table == nullptr || !mal_vm_register_runtime_cleanup(vm, mal_vm_static_load_sites_free)) {
            free(table);
            return mal_vm_get_property(vm, receiver, key, out);
        }
        vm->static_load_sites = table;
    }
    u32 index = (u32) (((uptr) name * 0x9E3779B97F4A7C15ull) >> 32) & (MAL_STATIC_LOAD_SET_COUNT - 1);
    MalStaticLoadSite *set = table->sets[index];
    MalStaticLoadSite *site = &set[0];
    if (site->name != name) {
        site = &set[1];
        if (site->name != name) {
            // Alternating victims lets colliding option names keep their chain dependencies.
            // Registered rows must stay at the same address until eviction.
            site = &set[table->next[index]];
            table->next[index] ^= 1;
            mal_object_unregister_prototype_cache(&site->ic);
            *site = (MalStaticLoadSite) {.name = name};
        }
    }
    if (mal_vm_property_try_load_static(vm, receiver, &site->ic, out)) return true;
    *out = mal_vm_op_load_property_ic(vm, receiver, key.value, &site->ic);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static __attribute__((noinline)) MalValue mal_vm_op_load_property_ic_static_miss_general(
    MalVm *vm, MalValue object_value, i32 atom, MalInlineCache *ic MAL_PROFILE_PROPERTY_LOAD_SITE
);

// Out of line so link-time inlining does not copy the front into every generated miss site.
__attribute__((noinline)) MalValue MAL_PROFILE_PROPERTY_LOAD_HELPER(mal_vm_op_load_property_ic_static_miss)(
    MalVm *vm, MalValue object_value, i32 atom, MalInlineCache *ic MAL_PROFILE_PROPERTY_LOAD_SITE
) {
    // Accessor sites such as `debug.enabled` hit here on every read, so their row skips
    // the general path's frame and its rooted operand buffer. A getter row never holds
    // for a nullish receiver, whose TypeError the general path raises. A held row has
    // its key on the receiver's chain, so the key is not missing, and nothing here
    // reads the receiver once the getter's own frame has rooted it.
    MalValue key_value = mal_value_from_string(vm->string_constant_atoms[atom]);
    // A class getter, which most getter rows hold, is called the way a compiled call site
    // calls it, before the row's frame for every other getter.
    MalValue getter;
    if (ic->mode == MAL_IC_MODE_INHERITED_GETTER &&
        mal_vm_inherited_accessor_row_holds(object_value, key_value, ic, &getter) &&
        mal_value_is_function_object(getter)) {
        MAL_PERF_COUNT(ic_load_inherited_getter_hits);
        MalCompletion completion = mal_vm_call_cached_checked(vm, getter, object_value, nullptr, 0);
        return completion.kind == MAL_COMPLETION_NORMAL ? completion.value : MAL_VALUE_UNDEFINED;
    }
    MalValue result;
    // A native reader, such as a C struct field's, answers before the getter call's frame.
    if (mal_vm_native_getter_row_try_read(vm, object_value, ic, &result)) return result;
    if (mal_ic_is_getter_row(ic) &&
        mal_vm_getter_row_try_load(vm, object_value, key_value, ic, &result)) {
        return result;
    }
    if (mal_vm_inherited_getter_stub_row(vm, object_value, key_value, &getter) != nullptr) {
        MAL_PERF_COUNT(ic_load_inherited_getter_hits);
        MalCompletion completion = mal_vm_call_cached_checked(vm, getter, object_value, nullptr, 0);
        return completion.kind == MAL_COMPLETION_NORMAL ? completion.value : MAL_VALUE_UNDEFINED;
    }
    return mal_vm_op_load_property_ic_static_miss_general(
        vm, object_value, atom, ic MAL_PROFILE_PROPERTY_LOAD_ARG(profile_site_id));
}

#if MAL_PROFILE && MAL_PERF_STATS
MalValue mal_vm_op_load_property_ic_static_miss(
    MalVm *vm, MalValue object_value, i32 atom, MalInlineCache *ic
) {
    return mal_vm_op_load_property_ic_static_miss_profiled(vm, object_value, atom, ic, -1);
}
#endif

static __attribute__((noinline)) MalValue mal_vm_op_load_property_ic_static_miss_general(
    MalVm *vm, MalValue object_value, i32 atom, MalInlineCache *ic MAL_PROFILE_PROPERTY_LOAD_SITE
) {
    if (mal_value_is_nil(object_value)) {
        MAL_PROFILE_PROPERTY_LOOKUP(vm, profile_site_id);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot read properties of null or undefined");
        return MAL_VALUE_UNDEFINED;
    }
    MalString *name = vm->string_constant_atoms[atom];
    MalValue name_value = mal_value_from_string(name);
    MalValue result;
    if (mal_vm_builtin_chain_missing(vm, object_value, name_value)) {
        MAL_PERF_COUNT(ic_load_builtin_missing_hits);
        return MAL_VALUE_UNDEFINED;
    }
    MalValue roots[] = {object_value};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    // The VM atom is already this property's canonical query key; only an
    // index-shaped name needs the INDEX kind.
    u32 index = 0;
    MalKey key = mal_vm_string_to_array_index(name, &index)
        ? mal_key_index(index)
        : (MalKey) {.kind = MAL_KEY_STRING, .value = name_value};
    result = mal_vm_op_load_property_ic_keyed(
        vm, object_value, key, ic, true MAL_PROFILE_PROPERTY_LOAD_ARG(profile_site_id));
    if (key.kind == MAL_KEY_STRING && mal_value_is_undefined(result) &&
        vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_builtin_chain_note_missing(vm, object_value, name_value);
    }
    mal_gc_unroot(&span);
    return result;
}

/*
 * Overwrite an existing plain writable data property of a dictionary receiver.
 * Prototypes, watched or locked primordials and the global object keep the
 * generic path because their stores carry cache invalidation duties.
 */
static bool mal_vm_dictionary_try_overwrite(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, MalInlineCache *ic
) {
    MalTable *table = mal_vm_dictionary_receiver_table(object_value, key_value);
    if (table == nullptr) return false;
    MalObject *object = (MalObject *) mal_value_to_heap(object_value);
    if (object->is_prototype || object->watched_method_proto || object->primordial_locked ||
        object_value == vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) {
        return false;
    }
    void *entry = nullptr;
    u8 flags;
    if (table->process_environment) {
        if (!mal_value_is_string(value)) return false;
        MalValue previous;
        if (ic->mode == MAL_IC_MODE_OWN_TABLE && ic->key == key_value &&
            mal_table_named_hint_read(table, ic->entry, key_value, &previous, &flags)) {
            entry = ic->entry;
        }
    }
    if (entry == nullptr) {
        MalTableLookup lookup = mal_table_lookup(
            table, (MalKey) {.kind = MAL_KEY_STRING, .value = key_value});
        if (!lookup.present) return false;
        entry = lookup.entry;
        flags = mal_table_entry_property_flags(table, entry);
        if (table->process_environment && mal_ic_key_is_stable_string(key_value)) {
            mal_perf_ic_note_replacement(ic, MAL_IC_MODE_OWN_TABLE);
            mal_ic_detach_prototype_cache(ic);
            *ic = (MalInlineCache) {
                .key = key_value,
                .entry = entry,
                .mode = MAL_IC_MODE_OWN_TABLE,
            };
        }
    }
    if (!mal_vm_can_overwrite_data(flags)) {
        return false;
    }
    mal_table_entry_set_value(table, entry, value);
    mal_gc_card(&object->header, value);
    MAL_PERF_COUNT(ic_store_dictionary_direct_hits);
    return true;
}

/*
 * Receivers whose string-keyed own properties all live in MalObject storage, so
 * the shaped rows apply unchanged. Arrays (`length`), typed arrays (numeric
 * strings) and functions (lazy `prototype`) resolve some names elsewhere.
 */
static inline bool mal_vm_store_ic_receiver(MalValue value) {
    if (!mal_value_is_object(value)) return false;
    switch (mal_value_heap_type(value)) {
        case MAL_HEAP_OBJECT:
        case MAL_HEAP_MAP_OBJECT:
        case MAL_HEAP_SET_OBJECT:
        case MAL_HEAP_DATE_OBJECT:
        case MAL_HEAP_REGEXP_OBJECT:
        case MAL_HEAP_PROMISE_OBJECT:
        case MAL_HEAP_ARRAY_BUFFER_OBJECT:
        case MAL_HEAP_DATA_VIEW_OBJECT:
            return true;
        default:
            return false;
    }
}

static void mal_vm_op_store_object_property_ic(
    MalVm *vm, MalValue object_value, MalValue key_value, const MalKey *converted_key,
    MalValue value, bool strict, MalInlineCache *ic
) {
    MalObject *object = (MalObject *) mal_value_to_heap(object_value);
    MalValue setter;
    if (ic->mode == MAL_IC_MODE_INHERITED_SETTER &&
        mal_vm_inherited_accessor_row_holds(object_value, key_value, ic, &setter)) {
        MAL_PERF_COUNT(ic_store_inherited_setter_hits);
        MalCompletion completion = mal_vm_call_value(vm, setter, object_value, &value, 1);
        if (completion.kind != MAL_COMPLETION_NORMAL) vm->completion = completion;
        return;
    }
    if (ic->mode == MAL_IC_MODE_SHAPE && object->shape == ic->shape &&
        key_value == ic->key) {
        MAL_PERF_COUNT(ic_store_slow_mono_hits);
        if (mal_object_note_prototype_mutation(object)) {
            MAL_PERF_COUNT(prototype_epoch_define_invalidations);
        }
        mal_object_field_store(object, ic->slot, value);
        return;
    }
    // Polymorphic overflow: an alternate shape for the same key. Entries are only
    // added for writable data slots (below), so this overwrite is sound.
    if (ic->mode == MAL_IC_MODE_SHAPE && ic->poly_count > 0 && key_value == ic->key) {
        for (u8 i = 0; i < ic->poly_count; i++) {
            if (object->shape == ic->poly_shape[i]) {
                MAL_PERF_COUNT(ic_store_poly_hits);
                u8 slot = mal_ic_poly_slot(ic, i);
                if (mal_object_note_prototype_mutation(object)) {
                    MAL_PERF_COUNT(prototype_epoch_define_invalidations);
                }
                mal_object_field_store(object, slot, value);
                return;
            }
        }
    }
    // Once the inline four-way cache overflows, share the VM-wide shaped
    // property stub with loads. The attribute guard is part of the entry:
    // a load may have warmed a read-only slot, which must never become a
    // store hit.
    if (ic->mode == MAL_IC_MODE_SHAPE && ic->megamorphic) {
        const MalPropertyStubEntry *stub =
            &mal_vm_property_stub_cache(vm)[
                mal_stub_hash(object->shape, key_value)];
        if (stub->shape == object->shape && stub->key == key_value &&
            mal_vm_can_overwrite_data(stub->attrs)) {
            MAL_PERF_COUNT(ic_store_mega_hits);
            if (mal_object_note_prototype_mutation(object)) {
                MAL_PERF_COUNT(prototype_epoch_define_invalidations);
            }
            mal_object_field_store(object, stub->slot, value);
            return;
        }
        MAL_PERF_COUNT(ic_store_mega_misses);
    }
    // Convert the key ONCE (running any user toString/valueOf once) and reuse
    // it for the cache fill and the slow path — never re-convert via the
    // generic op (that would fire the key's side effect a second time).
    MalKey key;
    if (converted_key != nullptr) {
        key = *converted_key;
    } else if (!mal_vm_value_to_property_key(vm, key_value, &key)) {
        return;
    }
    // A symbol joins shapes once define_own admits it; after that its stores take the
    // shaped paths below, except that a transition row, whose inline hit only proves
    // the table holds no string, is never filled for it.
    bool shape_symbol = key.kind == MAL_KEY_SYMBOL && mal_ic_key_is_shape_symbol(key.value);
    if (key.kind == MAL_KEY_STRING || shape_symbol) {
        // A site whose row serves another key or shape repeats a known addition from
        // the isolate's table instead of re-proving the chain and replacing its row.
        // Overwrites keep the path below, which grows the row's alternate shapes.
        if ((ic->shape != nullptr || shape_symbol) && !object->primordial_locked &&
            object_value != vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS] &&
            mal_object_add_cached(object, key, value)) {
            return;
        }
        i32 idx = mal_shape_find(object->shape, key, MAL_SHAPE_FIND_STORE_IC);
        // A store to a writable data slot cannot run a setter or change the shape.
        if (idx >= 0 && mal_vm_can_overwrite_data(object->shape->props[idx].attrs)) {
            MAL_PERF_COUNT(ic_store_shape_hits);
            const MalShapeProp *prop = &object->shape->props[idx];
            // Canonical string atoms and shape symbols share the VM/cache lifetime.
            // Accumulate alternate shapes (polymorphic sites) like the load path.
            if (mal_ic_key_is_stable_name(key_value)) {
                mal_vm_record_own_slot(ic, object->shape, key_value, prop->slot);
                MalPropertyStubEntry *stub =
                    &mal_vm_property_stub_cache(vm)[
                        mal_stub_hash(object->shape, key_value)];
                stub->shape = object->shape;
                stub->key = key_value;
                stub->slot = prop->slot;
                stub->attrs = prop->attrs;
                MAL_PERF_COUNT(ic_store_shape_fills);
            } else {
                MAL_PERF_COUNT(ic_store_shape_uncacheable);
            }
            if (mal_object_note_prototype_mutation(object)) {
                MAL_PERF_COUNT(prototype_epoch_define_invalidations);
            }
            mal_object_field_store(object, prop->slot, value);
            return;
        }
        // A shape symbol is added here only where define_own would shape it: an
        // ordinary object without a public table, which can hold no older symbol.
        if (idx < 0 && object->extensible &&
            (shape_symbol
                ? object->header.type == MAL_HEAP_OBJECT && !object->is_arguments &&
                    !object->watched_method_proto && !object->primordial_locked &&
                    !mal_object_has_public_overflow(object) &&
                    object->shape != mal_shape_dictionary_empty()
                : !mal_object_has_public_overflow(object) ||
                    (mal_object_strings_shaped(object) &&
                     object->shape != mal_shape_dictionary_empty())) &&
            mal_object_can_add_shaped_property(object) &&
            mal_ic_key_is_stable_name(key_value) &&
            mal_ic_can_apply_transition_store(object, key)) {
            MalShape *source = object->shape;
            MalShape *child = mal_shape_add_property(
                object->shape, key,
                (u8) (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                      MAL_PROPERTY_CONFIGURABLE));
            if (object->watched_method_proto) {
                mal_invalidate_watched_key(object, key);
            }
            if (mal_object_note_prototype_mutation(object)) {
                MAL_PERF_COUNT(prototype_epoch_define_invalidations);
            }
            mal_object_append_shaped_field(object, child, value);
            // Only sites already serving another key or shape read the table, and
            // every symbol site, since it fills no transition row.
            if ((ic->shape != nullptr || shape_symbol) && !object->primordial_locked) {
                mal_object_note_added_property(object, source, key);
            }
            if (!shape_symbol && mal_ic_record_transition(
                    object, source, key_value, child, ic)) {
                MAL_PERF_COUNT(ic_store_transition_fills);
            }
            return;
        }
        // Only a key absent from the receiver's shape can reach an inherited setter.
        if (idx < 0 && mal_ic_key_is_stable_string(key_value)) {
            (void) mal_ic_try_record_inherited_setter(object, key, key_value, ic);
        }
    }
    // Prototype setter / overflow / index / symbol key: store with the
    // converted key (no re-conversion).
    MAL_PERF_COUNT(ic_store_plain_generic);
    mal_vm_op_store_property_keyed(vm, object_value, key, value, strict);
}

/*
 * A callable's own slot under its site row, for receivers that rows of the static store
 * probe may serve. A function that still borrows its definition's storage never
 * qualifies: a write there would reach every closure of that definition.
 */
static bool mal_vm_callable_store_row_slot(
    const MalObject *object, const MalInlineCache *ic, u32 *slot_out
) {
    if (ic->mode != MAL_IC_MODE_SHAPE || object->primordial_locked ||
        mal_object_storage_is_borrowed(object)) {
        return false;
    }
    if (object->shape == ic->shape) {
        *slot_out = ic->slot;
        return true;
    }
    for (u8 i = 0; i < ic->poly_count; i++) {
        if (object->shape == ic->poly_shape[i]) {
            *slot_out = mal_ic_poly_slot(ic, i);
            return true;
        }
    }
    return false;
}

static void mal_vm_callable_store_slot(MalObject *object, u32 slot, MalValue value) {
    if (mal_object_note_prototype_mutation(object)) {
        MAL_PERF_COUNT(prototype_epoch_define_invalidations);
    }
    mal_object_field_store_shaped(object, slot, value);
}

MAL_PRESERVE_MOST bool mal_vm_callable_try_store_static(
    MalValue receiver, MalValue value, MalInlineCache *ic
) {
    if ((receiver & MAL_VALUE_CLASS_MASK) != MAL_VALUE_CALLABLE) return false;
    MalObject *object = (MalObject *) mal_value_to_heap(receiver);
    u32 slot;
    if (!mal_vm_callable_store_row_slot(object, ic, &slot)) return false;
    mal_perf_ic_store_mono_hit();
    mal_vm_callable_store_slot(object, slot, value);
    return true;
}

/*
 * A callable keeps its named own properties in shaped MalObject storage like a plain
 * object, so overwriting a writable data slot its shape lists is the whole [[Set]], and
 * the site's shape row then serves later stores. Additions and inherited setter rows
 * stay with the general path: a key the shape doesn't list may still be an own property
 * installed lazily, such as an ordinary function's `prototype`.
 */
static bool mal_vm_callable_try_store_own_slot(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, MalInlineCache *ic
) {
    if ((object_value & MAL_VALUE_CLASS_MASK) != MAL_VALUE_CALLABLE ||
        !mal_ic_key_is_stable_string(key_value)) {
        return false;
    }
    MalObject *object = (MalObject *) mal_value_to_heap(object_value);
    u32 slot;
    if (key_value == ic->key && mal_vm_callable_store_row_slot(object, ic, &slot)) {
        MAL_PERF_COUNT(ic_store_slow_mono_hits);
        mal_vm_callable_store_slot(object, slot, value);
        return true;
    }
    if (object->primordial_locked || object->watched_method_proto ||
        mal_object_storage_is_borrowed(object)) {
        return false;
    }
    MalKey key;
    if (!mal_vm_string_to_property_key(vm, key_value, &key) || key.kind != MAL_KEY_STRING) {
        return false;
    }
    i32 idx = mal_shape_find(object->shape, key, MAL_SHAPE_FIND_STORE_IC);
    if (idx < 0 || !mal_vm_can_overwrite_data(object->shape->props[idx].attrs)) return false;
    slot = object->shape->props[idx].slot;
    mal_vm_record_own_slot(ic, object->shape, key_value, slot);
    MAL_PERF_COUNT(ic_store_shape_fills);
    mal_vm_callable_store_slot(object, slot, value);
    return true;
}

static __attribute__((noinline)) void mal_vm_op_store_property_ic_slow(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict, MalInlineCache *ic
) {
    // Setter rows hit before key conversion; the caller has rooted its operands.
    MalValue setter;
    if (ic->mode == MAL_IC_MODE_INHERITED_SETTER &&
        mal_vm_inherited_accessor_row_holds(object_value, key_value, ic, &setter)) {
        MAL_PERF_COUNT(ic_store_inherited_setter_hits);
        MalCompletion completion = mal_vm_call_value(vm, setter, object_value, &value, 1);
        if (completion.kind != MAL_COMPLETION_NORMAL) vm->completion = completion;
        return;
    }
    // Stacks truncate through `array.length = n`, the store arrays receive most often.
    if (mal_value_is_heap_type(object_value, MAL_HEAP_ARRAY_OBJECT) &&
        mal_value_is_int32(value) && mal_value_to_i32(value) >= 0 &&
        key_value == mal_value_from_string(mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_LENGTH))) {
        MalArrayObject *array = (MalArrayObject *) mal_value_to_heap(object_value);
        // Configurable dense elements cannot block a shrink, so the write always succeeds.
        if (array->length_writable && !array->dense_deopted &&
            array->dense_elements_configurable && !array->object.is_prototype) {
            MAL_PERF_COUNT(ic_store_array_length_hits);
            mal_array_object_set_length(array, (u32) mal_value_to_i32(value));
            return;
        }
    }
    if (mal_vm_dictionary_try_overwrite(vm, object_value, key_value, value, ic)) return;
    MAL_PERF_COUNT(ic_store_fallbacks);
    if (!mal_vm_store_ic_receiver(object_value)) {
        if (mal_vm_callable_try_store_own_slot(vm, object_value, key_value, value, ic)) return;
        MAL_PERF_COUNT(ic_store_other_generic);
        mal_vm_op_store_property(vm, object_value, key_value, value, strict);
        return;
    }
    if (!mal_value_is_string(key_value)) {
        mal_vm_op_store_object_property_ic(
            vm, object_value, key_value, nullptr, value, strict, ic);
        return;
    }
    // A computed key that varies never settles in the site's row, which the complete
    // path still fills for an empty or same-key site. Stub rows are keyed by atom
    // identity and record only shaped data slots, so a hit with default attributes
    // overwrites a plain writable property; objects whose stores carry invalidation
    // or locking duties keep the complete path.
    MalObject *receiver = (MalObject *) mal_value_to_heap(object_value);
    if (vm->property_stub != nullptr &&
        (ic->megamorphic || (ic->shape != nullptr && key_value != ic->key)) &&
        !receiver->is_prototype &&
        !receiver->watched_method_proto && !receiver->primordial_locked &&
        object_value != vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) {
        const MalPropertyStubEntry *stub =
            &vm->property_stub[mal_stub_hash(receiver->shape, key_value)];
        if (stub->shape == receiver->shape && stub->key == key_value &&
            mal_vm_can_overwrite_data(stub->attrs)) {
            MAL_PERF_COUNT(ic_store_mega_hits);
            // Adopt a key on its second consecutive stub hit, as computed-key loads do,
            // so a site whose key changes once per phase serves it inline again.
            if (mal_ic_key_is_stable_string(key_value) &&
                (ic->megamorphic || ic->value == key_value)) {
                mal_vm_record_own_slot(ic, receiver->shape, key_value, stub->slot);
            } else if (ic->mode == MAL_IC_MODE_SHAPE) {
                ic->value = key_value;
            }
            mal_object_field_store(receiver, stub->slot, value);
            return;
        }
    }
    MalKey key;
    if (!mal_vm_string_to_property_key(vm, key_value, &key)) return;
    if (key.kind != MAL_KEY_STRING) {
        mal_vm_op_store_object_property_ic(
            vm, object_value, key_value, &key, value, strict, ic);
        return;
    }
    // A baked string constant stores through this VM's atom, but the caller's
    // inline probe compares the constant itself. Both name the same property,
    // so the row speaks the atom inside the slow path and the constant outside.
    bool retarget = key.value != key_value &&
        mal_value_to_string(key_value)->header.storage == MAL_HEAP_STORAGE_IMMORTAL;
    if (retarget && ic->key == key_value) ic->key = key.value;
    mal_vm_op_store_object_property_ic(
        vm, object_value, key.value, &key, value, strict, ic);
    if (retarget && ic->key == key.value) ic->key = key_value;
}

__attribute__((noinline)) void mal_vm_op_store_property_ic(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict, MalInlineCache *ic
) {
    if (ic->shape != nullptr && mal_value_is_string(key_value) &&
        mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT) &&
        object_value != vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) {
        MalObject *object = mal_value_to_object(object_value);
        if (!object->primordial_locked) {
            MalShape *child = mal_object_cached_string_add_shape(vm->isolate, object, key_value);
            if (child != nullptr) {
                MAL_PERF_COUNT(object_set_cache_hits);
                mal_object_append_shaped_field(object, child, value);
                return;
            }
        }
    }
    mal_vm_op_store_property_ic_slow(vm, object_value, key_value, value, strict, ic);
}

void mal_op_load_property(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.load_property.dst] = mal_vm_indexed_fast_load(
        callable->vm,
        callable->registers[instruction->as.load_property.object],
        callable->registers[instruction->as.load_property.key],
        mal_vm_property_ic_at(callable, instruction->as.load_property.ic_index)
    );
}

void mal_op_load_property_static(MalCallable *callable, const MalInstruction *instruction) {
    MalValue key = mal_value_from_string(
        callable->vm->string_constant_atoms[
            instruction->as.load_property_static.string_index]);
    callable->registers[instruction->as.load_property_static.dst] = mal_vm_indexed_fast_load(
        callable->vm,
        callable->registers[instruction->as.load_property_static.object],
        key,
        mal_vm_property_ic_at(callable, instruction->as.load_property_static.ic_index)
    );
}

void mal_op_load_property_static_known_own_slot_fallback(
    MalCallable *callable, const MalInstruction *instruction
) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.load_property_static_known_own_slot.data_offset);
    MalValue key = mal_value_from_string(callable->vm->string_constant_atoms[data[0]]);
    callable->registers[instruction->as.load_property_static_known_own_slot.dst] =
        mal_vm_indexed_fast_load(
            callable->vm,
            callable->registers[
                instruction->as.load_property_static_known_own_slot.object],
            key,
            mal_vm_property_ic_at(
                callable,
                instruction->as.load_property_static_known_own_slot.ic_index));
}

// ToPropertyKey applied once and returned as a re-keyable value, so a
// read-modify-write member access (compound assignment, ++/--) converts the key
// (running its @@toPrimitive / valueOf / toString) exactly once and feeds the
// resulting string / symbol / index back into the load and the store. The base's
// object-coercibility is checked first (matching the spec: a null/undefined base
// throws before ToPropertyKey runs the key's user coercion). Already-key values
// pass through untouched. Signals a throw via vm->completion.
MalValue mal_vm_op_to_property_key(MalVm *vm, MalValue object_value, MalValue key_value) {
    if (mal_value_is_nil(object_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot read properties of null or undefined");
        return mal_value_new_undefined();
    }
    if ((mal_value_is_int32(key_value) && mal_value_to_i32(key_value) >= 0) ||
        mal_value_is_string(key_value) || mal_value_is_symbol(key_value)) {
        return key_value;
    }
    MalKey key;
    if (!mal_vm_to_property_query(vm, key_value, &key)) {
        return mal_value_new_undefined();
    }
    return key.value;
}

void mal_op_to_property_key(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.to_property_key.dst] = mal_vm_op_to_property_key(
        callable->vm,
        callable->registers[instruction->as.to_property_key.object],
        callable->registers[instruction->as.to_property_key.key]
    );
}

void mal_op_load_property_static_shape_case_fallback(
    MalCallable *callable, const MalInstruction *instruction
) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.load_property_static_shape_case.data_offset);
    MalValue key = mal_value_from_string(callable->vm->string_constant_atoms[data[0]]);
    callable->registers[instruction->as.load_property_static_shape_case.dst] =
        mal_vm_indexed_fast_load(
            callable->vm,
            callable->registers[instruction->as.load_property_static_shape_case.object],
            key,
            mal_vm_property_ic_at(callable, data[1]));
}

// Spec Set with an already-converted key — no further ToPropertyKey, so the
// store inline cache converts the key once and reuses it on the slow path.
static void mal_vm_op_store_property_keyed(
    MalVm *vm, MalValue object_value, MalKey key, MalValue value, bool strict
) {
    // A proxy routes the assignment through its [[Set]] (handler trap → target),
    // with the proxy itself as the receiver.
    if (mal_value_is_proxy_object(object_value)) {
        bool ok = mal_proxy_traps.set(vm, mal_value_to_proxy_object(object_value), key, value, object_value);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return;
        }
        if (!ok && strict) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot assign to read only property");
        }
        return;
    }

    if (!mal_value_is_object(object_value)) {
        // PutValue runs [[Set]] on the wrapper with the primitive as the receiver,
        // so inherited setters and proxies observe the write; creating an own
        // property on the primitive itself always fails.
        bool stored = false;
        MalIntrinsic prototype = MAL_INTRINSIC_COUNT;
        if (mal_value_is_string(object_value)) {
            bool own = mal_array_key_is_length(key) ||
                (key.kind == MAL_KEY_INDEX &&
                 (usize) mal_key_index_value(key) < mal_string_length(mal_value_to_string(object_value)));
            if (!own) prototype = MAL_INTRINSIC_STRING_PROTOTYPE;
        } else if (mal_vm_value_is_number(object_value)) {
            prototype = MAL_INTRINSIC_NUMBER_PROTOTYPE;
        } else if (mal_value_is_boolean(object_value)) {
            prototype = MAL_INTRINSIC_BOOLEAN_PROTOTYPE;
        } else if (mal_value_is_symbol(object_value)) {
            prototype = MAL_INTRINSIC_SYMBOL_PROTOTYPE;
        } else if (mal_value_is_bigint(object_value)) {
            prototype = MAL_INTRINSIC_BIGINT_PROTOTYPE;
        }
        if (prototype != MAL_INTRINSIC_COUNT) {
            stored = mal_vm_set_property(vm, vm->intrinsics[prototype], key, value, object_value);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        }
        if (!stored && strict) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot create property on a primitive");
        }
        return;
    }

    if (mal_object_is_locked_primordial(mal_value_to_object(object_value)) &&
        !mal_vm_locked_primordial_allows_set(object_value, key)) {
        mal_primordials_throw_property_mutation(
            vm, "Cannot assign locked primordial property '", key);
        return;
    }

    // Integer-indexed TypedArray writes go through IntegerIndexedElementSet
    // (coerce, then write in-bounds; out-of-bounds is silently dropped) and
    // never define an ordinary property.
    if (mal_value_is_typed_array_object(object_value)) {
        MalTypedArrayObject *array = mal_value_to_typed_array_object(object_value);
        if (key.kind == MAL_KEY_INDEX) {
            if (array->buffer->immutable) {
                if (strict) {
                    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot assign to read only property");
                }
                return;
            }
            mal_typed_array_object_set(vm, array, mal_key_index_value(key), value);
            return;
        } else if (key.kind == MAL_KEY_STRING &&
                   mal_vm_string_is_canonical_numeric_index(vm, mal_value_to_string(key.value))) {
            if (array->buffer->immutable) {
                if (strict) {
                    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot assign to read only property");
                }
                return;
            }
            // Invalid integer indices still coerce the value before the bounds
            // check, then drop the write without creating an ordinary property.
            mal_typed_array_object_set(vm, array, UINT32_MAX, value);
            return;
        }
    }

    bool stored = mal_vm_set_property(vm, object_value, key, value, object_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return;
    }

    if (!stored && strict) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot assign to read only property");
    }
}

// Spec Set over a value with an already-evaluated key value, signalling a throw
// through vm->completion. Shared by the interpreter op and the native-C backend
// (which passes its statically-known strictness).
void mal_vm_op_store_property(MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict) {
    if (mal_value_is_nil(object_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot set properties of null or undefined");
        return;
    }
    MalKey key;
    if (!mal_vm_value_to_property_key(vm, key_value, &key)) {
        return;
    }
    mal_vm_op_store_property_keyed(vm, object_value, key, value, strict);
}

void mal_op_store_property(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_indexed_fast_store(
        callable->vm,
        callable->registers[instruction->as.store_property.object],
        callable->registers[instruction->as.store_property.key],
        callable->registers[instruction->as.store_property.value],
        callable->function->strict,
        mal_vm_property_ic_at(callable, instruction->as.store_property.ic_index)
    );
}

void mal_op_store_property_static(MalCallable *callable, const MalInstruction *instruction) {
    MalValue key = mal_value_from_string(
        callable->vm->string_constant_atoms[
            instruction->as.store_property_static.string_index]);
    mal_vm_indexed_fast_store(
        callable->vm,
        callable->registers[instruction->as.store_property_static.object],
        key,
        callable->registers[instruction->as.store_property_static.value],
        callable->function->strict,
        mal_vm_property_ic_at(callable, instruction->as.store_property_static.ic_index)
    );
}

void mal_op_store_property_static_known_own_slot_fallback(
    MalCallable *callable, const MalInstruction *instruction
) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.store_property_static_known_own_slot.data_offset);
    MalValue key = mal_value_from_string(callable->vm->string_constant_atoms[data[0]]);
    mal_vm_indexed_fast_store(
        callable->vm,
        callable->registers[
            instruction->as.store_property_static_known_own_slot.object],
        key,
        callable->registers[
            instruction->as.store_property_static_known_own_slot.value],
        callable->function->strict,
        mal_vm_property_ic_at(
            callable,
            instruction->as.store_property_static_known_own_slot.ic_index)
    );
}

// Shared by the interpreter op and the native backend: `super.p = value` /
// `super[k] = value`. `object` is the [[HomeObject]]'s prototype (the controlling
// descriptor's source); the write applies to `receiver` (the derived `this`). A
// setter can throw, and strict-mode rejections throw; sets vm->completion.
void mal_vm_op_store_super_property(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, MalValue receiver, bool strict
) {
    if (mal_value_is_nil(object_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot set properties of null or undefined");
        return;
    }
    MalKey key;
    if (!mal_vm_value_to_property_key(vm, key_value, &key)) {
        return;
    }

    bool stored = mal_vm_set_property(vm, object_value, key, value, receiver);
    if (!stored && vm->completion.kind != MAL_COMPLETION_THROW && strict) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot assign to read only property");
    }
}

static bool mal_vm_record_super_property(
    MalObject *base, MalKey key, MalValue site_key, MalInlineCache *ic, MalPropertyDesc *resolved
) {
    // Frame-local embedded objects have no heap finalizer to clear a registration.
    if (base->header.storage != MAL_HEAP_STORAGE_DYNAMIC) return false;
    for (MalObject *holder = base; holder != nullptr; holder = mal_object_prototype(holder)) {
        if (holder->header.type != MAL_HEAP_OBJECT &&
            (holder->header.type != MAL_HEAP_FUNCTION_OBJECT ||
             mal_vm_key_is_prototype(key) || mal_vm_key_is_legacy_function_property(key))) {
            return false;
        }
        MalPropertyLookup own = mal_object_get_own(holder, key);
        if (!own.present) continue;
        MalInlineCache row = {.shape = base->shape, .key = site_key, .proto_object = {base, holder}};
        if (own.desc.flags & MAL_PROPERTY_ACCESSOR) {
            row.mode = MAL_IC_MODE_SUPER_GETTER;
            row.value = own.desc.getter;
        } else if (own.entry != nullptr) {
            row.mode = MAL_IC_MODE_SUPER_TABLE;
            row.entry = own.entry;
            const MalTableEntry *entry = mal_table_handle_row(mal_object_overflow(holder), own.entry);
            row.table_key_identity = entry->key & MAL_TABLE_IDENTITY_MASK;
        } else {
            i32 index = mal_shape_find(holder->shape, key, MAL_SHAPE_FIND_LOAD_IC);
            if (index < 0) return false;
            row.mode = MAL_IC_MODE_SUPER_SLOT;
            row.slot = holder->shape->props[index].slot;
        }
        // Shadowing anywhere from the base to the holder changes this resolution.
        if (!mal_object_register_prototype_cache(base, holder, ic, true)) return false;
        *ic = row;
        *resolved = own.desc;
        return true;
    }
    return false;
}

MalValue mal_vm_load_super_property_miss(
    MalVm *vm, MalValue base, MalValue key_value, MalValue receiver, MalInlineCache *ic
) {
    if (mal_value_is_nil(base)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot read properties of null or undefined");
        return MAL_VALUE_UNDEFINED;
    }

    MalValue roots[] = {base, key_value, receiver};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalKey key;
    MalValue out = MAL_VALUE_UNDEFINED;
    if (mal_vm_to_property_query(vm, key_value, &key)) {
        roots[1] = key.value;
        MalPropertyDesc resolved;
        if (ic != nullptr && mal_value_is_object(base) &&
            (key.kind == MAL_KEY_STRING || key.kind == MAL_KEY_SYMBOL) &&
            mal_ic_key_is_stable(key_value) &&
            mal_vm_record_super_property(mal_value_to_object(base), key, key_value, ic, &resolved)) {
            mal_vm_desc_read(vm, resolved, receiver, &out);
        } else {
            mal_vm_get_property_with_receiver(vm, base, key, receiver, &out);
        }
    }
    mal_gc_unroot(&span);
    return out;
}

void mal_op_load_super_property(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(callable, instruction->as.load_super_property.data_offset);
    callable->registers[instruction->as.load_super_property.dst] =
        mal_vm_op_load_super_property(
            callable->vm,
            callable->registers[instruction->as.load_super_property.object],
            callable->registers[data[0]], callable->registers[data[1]],
            mal_vm_property_ic_at(callable, instruction->as.load_super_property.ic_index), false);
}

void mal_op_store_super_property(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_store_super_property(
        callable->vm,
        callable->registers[instruction->as.store_super_property.object],
        callable->registers[instruction->as.store_super_property.key],
        callable->registers[instruction->as.store_super_property.value],
        callable->registers[instruction->as.store_super_property.receiver],
        callable->function->strict
    );
}

void mal_op_get_iterator(MalCallable *callable, const MalInstruction *instruction) {
    MalValue source = callable->registers[instruction->as.get_iterator.source];

    MalIteratorRecord record;
    if (!mal_vm_get_iterator(callable->vm, source, &record)) {
        return;
    }

    callable->registers[instruction->as.get_iterator.iterator_dst] = record.iterator;
    callable->registers[instruction->as.get_iterator.next_dst] = record.next_method;
}

void mal_op_get_async_iterator(MalCallable *callable, const MalInstruction *instruction) {
    MalValue source = callable->registers[instruction->as.get_async_iterator.source];

    MalIteratorRecord record;
    if (!mal_vm_get_async_iterator(callable->vm, source, &record)) {
        return;
    }

    callable->registers[instruction->as.get_async_iterator.iterator_dst] = record.iterator;
    callable->registers[instruction->as.get_async_iterator.next_dst] = record.next_method;
}

void mal_op_iterator_next(MalCallable *callable, const MalInstruction *instruction) {
    MalValue iterator = callable->registers[instruction->as.iterator_next.iterator];
    MalValue next = callable->registers[instruction->as.iterator_next.next];

    MalCompletion completion = mal_vm_call_value(callable->vm, next, iterator, nullptr, 0);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        return; // throw left pending; the run loop unwinds
    }
    callable->registers[instruction->as.iterator_next.result_dst] = completion.value;
}

void mal_op_iterator_step(MalCallable *callable, const MalInstruction *instruction) {
    MalIteratorRecord record = {
        .iterator = callable->registers[instruction->as.iterator_step.iterator],
        .next_method = callable->registers[instruction->as.iterator_step.next],
    };

    MalValue value;
    bool done;
    if (!mal_vm_iterator_step(callable->vm, &record, &value, &done)) {
        return;
    }

    callable->registers[instruction->as.iterator_step.value_dst] = value;
    callable->registers[instruction->as.iterator_step.done_dst] = mal_value_new_boolean(done);
}

void mal_op_iterator_close(MalCallable *callable, const MalInstruction *instruction) {
    MalIteratorRecord record = {
        .iterator = callable->registers[instruction->as.iterator_close.iterator],
        .next_method = mal_value_new_undefined(),
    };

    if (instruction->as.iterator_close.normal) {
        // A normal-completion close: any throw it raises is left pending and the
        // interpreter's post-op unwinder propagates it.
        mal_vm_iterator_close_normal(callable->vm, &record);
    } else {
        mal_vm_iterator_close(callable->vm, &record);
    }
}

static MalValue mal_vm_for_in_key_string(MalVm *vm, MalKey key) {
    if (key.kind == MAL_KEY_INDEX) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, key.value));
    }

    return key.value;
}

static __attribute__((noinline)) bool mal_for_in_chain_is_silent(MalObject *head) {
    for (MalObject *proto = head; proto != nullptr; proto = mal_object_prototype(proto)) {
        if (proto->header.type != MAL_HEAP_OBJECT && proto->header.type != MAL_HEAP_ARRAY_OBJECT) {
            return false;
        }
        MalPropertyIter iter;
        mal_property_iter_init(&iter, proto, MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
        MalKey key;
        MalPropertyDesc desc;
        while (mal_property_iter_next(&iter, &key, &desc)) {
            if (key.kind != MAL_KEY_SYMBOL && (desc.flags & MAL_PROPERTY_ENUMERABLE)) return false;
        }
    }
    return true;
}

// The chain epoch covers structural changes to every prototype, including array elements.
static bool mal_for_in_own_keys_suffice(MalHeap *heap, MalObject *object) {
    if (object->header.type != MAL_HEAP_OBJECT && object->header.type != MAL_HEAP_ARRAY_OBJECT) {
        return false;
    }
    MalObject *head = mal_object_prototype(object);
    if (head == nullptr) return true;
    u64 chain_epoch = mal_prototype_chain_epoch;
    usize slot = ((uptr) head >> 4) % countof(heap->for_in_silent_prototypes);
    if (chain_epoch != 0 && heap->for_in_silent_prototypes[slot].object == head &&
        heap->for_in_silent_prototypes[slot].chain_epoch == chain_epoch &&
        heap->for_in_silent_prototypes[slot].heap_epoch == heap->epoch) {
        return true;
    }
    if (!mal_for_in_chain_is_silent(head)) return false;
    heap->for_in_silent_prototypes[slot].object = head;
    heap->for_in_silent_prototypes[slot].chain_epoch = chain_epoch;
    heap->for_in_silent_prototypes[slot].heap_epoch = heap->epoch;
    return true;
}

MalValue mal_for_in_keys(MalVm *vm, MalValue source) {
    // Shaped storage holds string and symbol keys only, in insertion order, so a
    // plain object without overflow has its whole for-in result in its shape.
    if (mal_value_is_heap_type(source, MAL_HEAP_OBJECT) &&
        mal_object_overflow(mal_value_to_object(source)) == nullptr &&
        mal_for_in_own_keys_suffice(&vm->heap, mal_value_to_object(source))) {
        MAL_PERF_COUNT(for_in_own_key_snapshots);
        MalShape *shape = mal_value_to_object(source)->shape;
        // Key arrays never reach JavaScript, so one immutable array serves every loop.
        if (shape->for_in_keys != nullptr) {
            MAL_PERF_COUNT(for_in_shape_key_reuses);
            return mal_value_from_array_object(shape->for_in_keys);
        }
        MalValue keys[MAL_SHAPE_MAX_INLINE_SLOTS];
        u32 count = 0;
        for (u32 i = 0; i < shape->inline_count; i++) {
            const MalShapeProp *prop = &shape->props[i];
            if ((prop->attrs & MAL_PROPERTY_ENUMERABLE) && mal_value_is_string(prop->key)) {
                keys[count++] = prop->key;
            }
        }
        MalArrayObject *array = mal_array_object_new_from_values(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
            keys, count);
        if (shape != mal_shape_dictionary_empty()) shape->for_in_keys = array;
        return mal_value_from_array_object(array);
    }
    MalArrayObject *result = mal_intrinsic_new_array(vm, 0);
    u32 count = 0;

    // for-in over null/undefined performs no iteration.
    if (mal_value_is_nil(source)) {
        return mal_value_from_array_object(result);
    }

    // Strings expose their characters as enumerable index properties; without a
    // wrapper object we synthesize the index keys directly.
    if (mal_value_is_string(source)) {
        MalString *string = mal_value_to_string(source);
        for (usize i = 0; i < mal_string_length(string); i++) {
            mal_array_object_store(
                result,
                mal_key_index(count),
                mal_value_from_string(mal_ops_to_string(&vm->heap, mal_value_from_i32((i32) i)))
            );
            count++;
        }
        return mal_value_from_array_object(result);
    }

    // A module namespace enumerates its sorted string exports (all enumerable).
    // Enumeration reads each export's descriptor, so an uninitialized binding throws.
    if (mal_value_is_module_namespace_object(source)) {
        MalModuleNamespaceObject *ns = mal_value_to_module_namespace_object(source);
        if (!mal_module_namespace_ensure_evaluated(vm, ns)) {
            return mal_value_from_array_object(result);
        }
        for (i32 i = 0; i < ns->export_count; i++) {
            if (mal_value_is_empty(mal_module_namespace_read(vm, &ns->exports[i]))) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE,
                    "Cannot access module export before initialization");
                return mal_value_from_array_object(result);
            }
            mal_array_object_store(
                result,
                mal_key_index(count),
                mal_value_from_string(ns->exports[i].name)
            );
            count++;
        }
        return mal_value_from_array_object(result);
    }

    // Numbers, booleans, and symbols have no enumerable own properties.
    if (!mal_value_is_object(source)) {
        return mal_value_from_array_object(result);
    }

    if (mal_for_in_own_keys_suffice(&vm->heap, mal_value_to_object(source))) {
        MAL_PERF_COUNT(for_in_own_key_snapshots);
        MalPropertyIter iter;
        mal_property_iter_init(&iter, mal_value_to_object(source), MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
        MalKey key;
        MalPropertyDesc desc;
        while (mal_property_iter_next(&iter, &key, &desc)) {
            if (key.kind == MAL_KEY_SYMBOL || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) continue;
            mal_array_object_store(result, mal_key_index(count), mal_vm_for_in_key_string(vm, key));
            count++;
        }
        return mal_value_from_array_object(result);
    }

    // EnumerateObjectProperties: walk the prototype chain visiting each string
    // key once. A key seen on a nearer object shadows the same key further up,
    // even when the nearer one is non-enumerable, so the shadow set records
    // every own key regardless of enumerability. A throwaway object reuses the
    // table's key equality for the set.
    MalObject *seen = mal_intrinsic_new_object(vm);
    MalPropertyDesc marker = mal_intrinsic_data_desc(mal_value_new_undefined(), 0);

    // A proxy source enumerates through its ownKeys + getOwnPropertyDescriptor
    // traps. The remaining-chain walk continues from the proxy's [[GetPrototypeOf]]
    // (which may itself be a proxy, but the ordinary walk below handles only plain
    // objects; a proxy-in-the-middle prototype is a pragmatic gap).
    if (mal_value_is_proxy_object(source)) {
        MalProxyObject *proxy = mal_value_to_proxy_object(source);
        MalValue keys_value;
        if (!mal_proxy_traps.own_property_keys(vm, proxy, &keys_value)) {
            return mal_value_from_array_object(result);
        }
        MalArrayObject *keys = mal_value_to_array_object(keys_value);
        u32 key_count = mal_array_object_length(keys);
        for (u32 i = 0; i < key_count; i++) {
            MalValue key_value;
            if (!mal_vm_get_property(vm, keys_value, mal_key_index(i), &key_value)) {
                return mal_value_from_array_object(result);
            }
            if (!mal_value_is_string(key_value)) {
                continue;
            }
            MalKey key;
            if (!mal_vm_value_to_property_key(vm, key_value, &key)) {
                return mal_value_from_array_object(result);
            }
            if (mal_object_get_own(seen, key).present) {
                continue;
            }
            mal_object_define_own(seen, key, &marker);
            bool present;
            MalPropertyDesc desc;
            if (!mal_proxy_traps.get_own_property_descriptor(vm, proxy, key, &present, &desc)) {
                return mal_value_from_array_object(result);
            }
            if (!present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) {
                continue;
            }
            mal_array_object_store(result, mal_key_index(count), key_value);
            count++;
        }
        MalValue proto;
        if (!mal_proxy_traps.get_prototype_of(vm, proxy, &proto)) {
            return mal_value_from_array_object(result);
        }
        if (!mal_value_is_object(proto) || mal_value_is_proxy_object(proto)) {
            return mal_value_from_array_object(result);
        }
        source = proto;
        // fall through to walk the (plain-object) prototype chain
    }

    for (MalObject *current = mal_value_to_object(source); current != nullptr;
         current = mal_object_get_prototype(current)) {
        // A String wrapper's exotic own keys (enumerable indices, then the
        // non-enumerable `length`) are not in the property table; surface them
        // first so they enumerate (indices) and shadow (length) like own keys.
        MalPropertyDesc string_exotic;
        if (current->header.type == MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT &&
            mal_primitive_wrapper_string_exotic_own(
                &vm->heap, current, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH), &string_exotic
            )) {
            u32 string_length = (u32) mal_value_to_i32(string_exotic.value);
            for (u32 i = 0; i < string_length; i++) {
                MalKey index_key = mal_key_index(i);
                if (mal_object_get_own(seen, index_key).present) {
                    continue;
                }
                mal_object_define_own(seen, index_key, &marker);
                mal_array_object_store(
                    result,
                    mal_key_index(count),
                    mal_vm_for_in_key_string(vm, index_key)
                );
                count++;
            }
            MalKey length_key = mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH);
            if (!mal_object_get_own(seen, length_key).present) {
                mal_object_define_own(seen, length_key, &marker);
            }
        }

        // A TypedArray's exotic own keys are its enumerable integer indices,
        // also not table-backed; enumerate them ahead of the ordinary keys.
        if (current->header.type == MAL_HEAP_TYPED_ARRAY_OBJECT) {
            u32 typed_length = mal_typed_array_object_length((MalTypedArrayObject *) current);
            for (u32 i = 0; i < typed_length; i++) {
                MalKey index_key = mal_key_index(i);
                if (mal_object_get_own(seen, index_key).present) {
                    continue;
                }
                mal_object_define_own(seen, index_key, &marker);
                mal_array_object_store(
                    result,
                    mal_key_index(count),
                    mal_vm_for_in_key_string(vm, index_key)
                );
                count++;
            }
        }

        MalPropertyIter iter;
        mal_property_iter_init(&iter, current, MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);

        MalKey key;
        MalPropertyDesc desc;
        while (mal_property_iter_next(&iter, &key, &desc)) {
            // Symbol keys are not enumerated by for-in.
            if (key.kind == MAL_KEY_SYMBOL) {
                continue;
            }

            if (mal_object_get_own(seen, key).present) {
                continue;
            }
            mal_object_define_own(seen, key, &marker);

            if (!(desc.flags & MAL_PROPERTY_ENUMERABLE)) {
                continue;
            }

            mal_array_object_store(
                result,
                mal_key_index(count),
                mal_vm_for_in_key_string(vm, key)
            );
            count++;
        }
    }

    return mal_value_from_array_object(result);
}

bool mal_for_in_has_slow(MalVm *vm, MalValue source, MalValue key_value) {
    // A proxy answered its traps when the keys were collected.
    if (mal_value_is_proxy_object(source)) return true;
    MalKey key;
    if (!mal_vm_to_property_query(vm, key_value, &key)) return false;
    if (mal_value_is_heap_type(source, MAL_HEAP_ARRAY_OBJECT) && key.kind == MAL_KEY_INDEX) {
        MalValue element;
        if (mal_array_object_dense_get(
                (const MalArrayObject *) mal_value_to_heap(source), mal_key_index_value(key),
                &element)) {
            return true;
        }
    }
    if (mal_value_is_object(source)) return mal_vm_has_property(vm, source, key);
    // A primitive's own keys are its immutable string indices; the rest are inherited.
    if (mal_value_is_string(source) && key.kind == MAL_KEY_INDEX &&
        mal_key_index_value(key) < mal_string_length(mal_value_to_string(source))) {
        return true;
    }
    u8 prim_kind = mal_vm_primitive_method_kind(source);
    return prim_kind != 0 &&
        mal_vm_has_property(vm, vm->intrinsics[mal_vm_primitive_method_proto_slot(prim_kind)], key);
}

void mal_op_for_in_has(MalCallable *callable, const MalInstruction *instruction) {
    MalValue source = callable->registers[instruction->as.for_in_has.object];
    bool present =
        mal_for_in_snapshot_holds(
            source, callable->registers[instruction->as.for_in_has.keys]) ||
        mal_for_in_has(callable->vm, source, callable->registers[instruction->as.for_in_has.key]);
    if (callable->vm->completion.kind != MAL_COMPLETION_THROW) {
        callable->registers[instruction->as.for_in_has.dst] = mal_value_new_boolean(present);
    }
}

void mal_op_for_in_keys(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.for_in_keys.dst] =
        mal_for_in_keys(callable->vm, callable->registers[instruction->as.for_in_keys.source]);
}

void mal_op_load_prototype(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.load_prototype.dst] =
        mal_vm_op_load_prototype(callable->registers[instruction->as.load_prototype.object]);
}

/**
 * Store a delete result, upgrading failures to the strict-mode TypeError.
 */
// Shared by the interpreter op and the native backend: `delete object[key]`,
// returning the boolean result. A strict-mode failed delete throws TypeError
// (sets vm->completion); callers check completion.
static MalValue mal_vm_op_delete_property_keyed(
    MalVm *vm, MalValue object_value, MalKey key, bool strict
) {
    bool deleted;
    if (!mal_value_is_object(object_value)) {
        // The only own properties a primitive can carry live on strings:
        // length and the in-range indices, all non-configurable.
        deleted = true;
        if (mal_value_is_string(object_value)) {
            MalString *string = mal_value_to_string(object_value);
            if (mal_array_key_is_length(key) ||
                (key.kind == MAL_KEY_INDEX && (usize) mal_key_index_value(key) < mal_string_length(string))) {
                deleted = false;
            }
        }
    } else {
        deleted = mal_vm_delete_property(vm, object_value, key);
    }

    if (!deleted && vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    if (!deleted && strict) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot delete property");
        return mal_value_new_undefined();
    }

    return mal_value_new_boolean(deleted);
}

MalValue mal_vm_op_delete_property(MalVm *vm, MalValue object_value, MalValue key_value, bool strict) {
    if (mal_value_is_nil(object_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot convert undefined or null to object");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue roots[] = {object_value, key_value};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalKey key;
    MalValue result = MAL_VALUE_TRUE;
    if (mal_vm_to_property_query(vm, key_value, &key)) {
        roots[1] = key.value;
        result = mal_vm_op_delete_property_keyed(vm, object_value, key, strict);
    }
    mal_gc_unroot(&span);
    return result;
}

void mal_op_delete_property(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.delete_property.dst] = mal_vm_op_delete_property(
        callable->vm,
        callable->registers[instruction->as.delete_property.object],
        callable->registers[instruction->as.delete_property.key],
        callable->function->strict
    );
}

static void mal_vm_throw_undeclared_name(MalVm *vm, MalValue name) {
    MalValue message = mal_vm_add(
        vm, name, mal_value_from_string(mal_intrinsic_ascii(vm, " is not defined")));
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return;
    }
    mal_vm_throw_error_value(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, message);
}

void mal_vm_op_load_undeclared(MalVm *vm, i32 name_string_index) {
    mal_vm_throw_undeclared_name(vm, mal_value_from_string(mal_vm_string_constant(vm, name_string_index)));
}

void mal_op_load_undeclared(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_load_undeclared(callable->vm, instruction->as.load_undeclared.name_string_index);
}

static MalPropertyLookup mal_vm_global_dictionary_lookup(
    MalVm *vm, i32 name_string_index, MalObject **global_object_out, MalKey *key_out
) {
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    *global_object_out = nullptr;
    *key_out = (MalKey) {
        .kind = MAL_KEY_STRING,
        .value = mal_value_from_string(vm->string_constant_atoms[name_string_index]),
    };

    // The global object is ordinarily a plain object. Proxies/exotics, shaped
    // properties, and absent own tables stay on the generic MOP path.
    if (!mal_value_is_heap_type(global, MAL_HEAP_OBJECT)) {
        return (MalPropertyLookup) {.present = false, .entry = nullptr};
    }
    MalObject *global_object = (MalObject *) mal_value_to_heap(global);
    MalTable *table = mal_object_overflow(global_object);
    if (table == nullptr) {
        return (MalPropertyLookup) {.present = false, .entry = nullptr};
    }

    if (vm->global_property_cache == nullptr) {
        vm->global_property_cache = calloc(
            (usize) MAL_GLOBAL_PROPERTY_CACHE_SIZE,
            sizeof(MalGlobalPropertyCacheEntry));
        MAL_PERF_COUNT(global_property_cache_allocations);
    }
    MalGlobalPropertyCacheEntry *cache = &vm->global_property_cache[
        (u32) name_string_index & (MAL_GLOBAL_PROPERTY_CACHE_SIZE - 1u)];
    if (cache->string_index == name_string_index
        && cache->realm_intrinsics == vm->intrinsics
        && cache->global_object == global_object
        && cache->table == table
        && mal_table_entry_matches(
            table, cache->entry, cache->table_handle_epoch, *key_out)) {
        *global_object_out = global_object;
        return (MalPropertyLookup) {
            .present = true,
            .entry = cache->entry,
            .desc = mal_property_entry_desc(table, cache->entry),
        };
    }

    MalPropertyLookup lookup = mal_property_lookup(table, *key_out);
    if (lookup.present) {
        *cache = (MalGlobalPropertyCacheEntry) {
            .realm_intrinsics = vm->intrinsics,
            .global_object = global_object,
            .table = table,
            .entry = lookup.entry,
            .table_handle_epoch = mal_table_handle_epoch(table),
            .string_index = name_string_index,
        };
        *global_object_out = global_object;
    }
    return lookup;
}


/* `mal_vm_global_dictionary_lookup` without its cache, for a name that has no string index. */
static MalPropertyLookup mal_vm_global_own_lookup(
    MalVm *vm, MalKey key, MalObject **global_object_out
) {
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    *global_object_out = nullptr;
#if MAL_REALMS
    if (vm->current_realm->context) {
        MalPropertyLookup own = {.present = false, .entry = nullptr};
        (void) mal_vm_get_own_property(vm, global, key, &own.present, &own.desc);
        return own;
    }
#endif
    if (!mal_value_is_heap_type(global, MAL_HEAP_OBJECT)) {
        return (MalPropertyLookup) {.present = false, .entry = nullptr};
    }
    MalObject *global_object = (MalObject *) mal_value_to_heap(global);
    MalTable *table = mal_object_overflow(global_object);
    if (table == nullptr) {
        return (MalPropertyLookup) {.present = false, .entry = nullptr};
    }
    MalPropertyLookup lookup = mal_property_lookup(table, key);
    if (lookup.present) *global_object_out = global_object;
    return lookup;
}

static MalKey mal_vm_global_key(const MalString *name) {
    return (MalKey) {.kind = MAL_KEY_STRING, .value = mal_value_from_string(name)};
}

MalGlobalBinding *mal_vm_global_lexical_binding(MalVm *vm, const MalString *name) {
    MalGlobalEnvironment *environment = mal_vm_global_environment(vm);
    for (i32 i = 0; i < environment->count; i++) {
        MalGlobalBinding *binding = &environment->bindings[i];
        if (mal_string_equals(binding->name, name)) return binding;
    }
    return nullptr;
}

static MalGlobalBinding *mal_vm_global_binding(MalVm *vm, i32 name_string_index) {
    return mal_vm_global_lexical_binding(vm, vm->string_constant_atoms[name_string_index]);
}

static void mal_vm_add_global_lexical_binding(
    MalVm *vm, MalString *name, i32 index, MalValue *cell, bool immutable
) {
    // A lexical declaration answers before the global object, so it shadows a
    // primordial binding of the same name for every later global load.
    MalObject *global_object;
    MalPropertyLookup own = mal_vm_global_own_lookup(vm, mal_vm_global_key(name), &global_object);
    if (own.present && (own.desc.flags & MAL_PROPERTY_PRIMORDIAL)) {
        mal_invalidate_primordial_binding();
    }
    MalGlobalEnvironment *environment = mal_vm_global_environment(vm);
    if (environment->count == environment->capacity) {
        environment->capacity = environment->capacity ? environment->capacity * 2 : 16;
        environment->bindings = realloc(
            environment->bindings, (usize) environment->capacity * sizeof(MalGlobalBinding));
    }
    environment->generation++;
    environment->bindings[environment->count++] = (MalGlobalBinding) {
        .name = name, .global_index = index, .cell = cell, .immutable = immutable,
    };
}

void mal_vm_check_global_lexical(MalVm *vm, MalString *name) {
    MalObject *global_object;
    MalPropertyLookup own = mal_vm_global_own_lookup(vm, mal_vm_global_key(name), &global_object);
    if (mal_vm_global_lexical_binding(vm, name) != nullptr ||
        (own.present && !(own.desc.flags & MAL_PROPERTY_CONFIGURABLE))) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Cannot redeclare global lexical binding");
    }
}

void mal_vm_check_global_var_name(MalVm *vm, MalString *name) {
    if (mal_vm_global_lexical_binding(vm, name) != nullptr) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Cannot redeclare global lexical binding");
    }
}

void mal_vm_declare_global_lexical_cell(MalVm *vm, MalString *name, MalValue *cell, bool immutable) {
    mal_vm_add_global_lexical_binding(vm, name, -1, cell, immutable);
}

#if MAL_REALMS
void mal_vm_declare_owned_global_lexical_cell(
    MalVm *vm, MalString *name, MalValue *cell, bool immutable, MalHeapHeader *owner
) {
    mal_vm_declare_global_lexical_cell(vm, name, cell, immutable);
    MalGlobalEnvironment *environment = mal_vm_global_environment(vm);
    environment->bindings[environment->count - 1].owner = owner;
}
#endif

void mal_vm_op_declare_global_lexical(
    MalVm *vm, i32 name_string_index, i32 index, bool immutable, bool check_only
) {
    MalString *name = vm->string_constant_atoms[name_string_index];
    if (check_only) mal_vm_check_global_lexical(vm, name);
    else mal_vm_add_global_lexical_binding(vm, name, index, nullptr, immutable);
}

void mal_op_declare_global_lexical(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_declare_global_lexical(callable->vm, instruction->as.declare_global_lexical.name_string_index,
        instruction->as.declare_global_lexical.index, instruction->as.declare_global_lexical.immutable,
        instruction->as.declare_global_lexical.check_only);
}

/* Let `mal_vm_global_data_property_cached` answer a name that a lookup just resolved
 * to this own data entry of the global object, with no lexical binding in the way. */
static void mal_vm_global_note_data(
    MalVm *vm, i32 name_string_index, const MalObject *global_object, const void *entry
) {
    MalGlobalPropertyCacheEntry *cache = vm->global_property_cache == nullptr
        ? nullptr
        : &vm->global_property_cache[
            (u32) name_string_index & (MAL_GLOBAL_PROPERTY_CACHE_SIZE - 1u)];
    const MalTable *table = global_object == nullptr ? nullptr : mal_object_overflow(global_object);
    const MalTableEntry *row = table == nullptr ? nullptr : mal_table_handle_row(table, entry);
    if (cache != nullptr && row != nullptr && cache->string_index == name_string_index &&
        cache->entry == entry && cache->table == table) {
        cache->binding_generation = mal_vm_global_environment(vm)->generation;
        cache->data_key = row->key;
    }
}

/*
 * Let `mal_vm_global_name_absent_cached` answer a name that a lookup just found in no
 * lexical binding, own property or inherited property. Only a chain of ordinary
 * objects qualifies: its lookups run no code and depend only on the structure the
 * entry records. A process environment table answers from outside the heap.
 */
static void mal_vm_global_note_absent(MalVm *vm, i32 name_string_index) {
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    if (vm->global_property_cache == nullptr || mal_prototype_chain_epoch == 0 ||
        !mal_value_is_heap_type(global, MAL_HEAP_OBJECT)) {
        return;
    }
    MalObject *global_object = mal_value_to_object(global);
    MalTable *table = mal_object_overflow(global_object);
    if (table == nullptr || table->process_environment || global_object->is_arguments) return;
    for (const MalObject *cursor = mal_object_prototype(global_object); cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT || cursor->is_arguments ||
            mal_object_is_process_environment(cursor)) {
            return;
        }
    }
    vm->global_property_cache[(u32) name_string_index & (MAL_GLOBAL_PROPERTY_CACHE_SIZE - 1u)] =
        (MalGlobalPropertyCacheEntry) {
            .realm_intrinsics = vm->intrinsics,
            .global_object = global_object,
            .table = table,
            .table_handle_epoch = mal_table_handle_epoch(table),
            .string_index = name_string_index,
            .binding_generation = mal_vm_global_environment(vm)->generation,
            .absent_chain_epoch = mal_prototype_chain_epoch,
            .absent_shape = global_object->shape,
            .absent_prototype = mal_object_prototype(global_object),
            .absent_rows = table->entry_count,
        };
}

MalValue mal_vm_loop_invariant_global(MalVm *vm, i32 name_string_index) {
    MalValue value;
    if (mal_vm_global_data_property_cached(vm, name_string_index, &value)) return value;
    MalGlobalBinding *binding = mal_vm_global_binding(vm, name_string_index);
    // A lexical binding in its dead zone holds the empty value.
    if (binding != nullptr) return *mal_vm_global_binding_slot(vm, binding);
    MalObject *global_object;
    MalKey key;
    MalPropertyLookup own = mal_vm_global_dictionary_lookup(
        vm, name_string_index, &global_object, &key);
    return own.present && !(own.desc.flags & MAL_PROPERTY_ACCESSOR)
        ? own.desc.value
        : MAL_VALUE_EMPTY;
}

/*
 * HasBinding of the global environment, with GetBindingValue into `value` when `read`
 * asks for it. A lexical binding in its dead zone throws on the read, even under
 * typeof. A pending throw leaves the answer meaningless.
 */
static bool mal_vm_global_resolve(MalVm *vm, i32 name_string_index, bool read, MalValue *value) {
    *value = mal_value_new_undefined();
    if (mal_vm_global_data_property_cached(vm, name_string_index, value)) return true;
    if (mal_vm_global_name_absent_cached(vm, name_string_index)) return false;
    MalGlobalBinding *binding = mal_vm_global_binding(vm, name_string_index);
    if (binding != nullptr) {
        if (read) {
            *value = *mal_vm_global_binding_slot(vm, binding);
            if (mal_value_is_empty(*value)) {
                *value = mal_value_new_undefined();
                mal_vm_op_load_undeclared(vm, name_string_index);
            }
        }
        return true;
    }
    MalObject *global_object;
    MalKey key;
    MalPropertyLookup own = mal_vm_global_dictionary_lookup(
        vm, name_string_index, &global_object, &key);
    if (own.present && !(own.desc.flags & MAL_PROPERTY_ACCESSOR)) {
        mal_vm_global_note_data(vm, name_string_index, global_object, own.entry);
        *value = own.desc.value;
        return true;
    }
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    if (!mal_vm_has_property(vm, global, key)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_vm_global_note_absent(vm, name_string_index);
        }
        return false;
    }
    if (read) mal_vm_get_property(vm, global, key, value);
    return true;
}

MalValue mal_vm_op_load_global_property_slow(MalVm *vm, i32 name_string_index) {
    MalValue value;
    if (mal_vm_global_resolve(vm, name_string_index, true, &value)) return value;
    // Unresolved even on the global object: a ReferenceError, as in strict mode.
    if (vm->completion.kind != MAL_COMPLETION_THROW) mal_vm_op_load_undeclared(vm, name_string_index);
    return mal_value_new_undefined();
}

void mal_op_load_global_property(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.load_global_property.dst] =
        mal_vm_op_load_global_property(callable->vm, instruction->as.load_global_property.name_string_index);
}

static bool mal_vm_can_declare_global_var(MalVm *vm, MalPropertyLookup own) {
    return own.present ||
        mal_object_is_extensible(mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]));
}

static bool mal_vm_can_declare_global_function(MalVm *vm, MalPropertyLookup own) {
    if (!own.present) return mal_vm_can_declare_global_var(vm, own);
    return (own.desc.flags & MAL_PROPERTY_CONFIGURABLE) ||
        (!(own.desc.flags & MAL_PROPERTY_ACCESSOR) && (own.desc.flags & MAL_PROPERTY_WRITABLE) &&
            (own.desc.flags & MAL_PROPERTY_ENUMERABLE));
}

/*
 * One GlobalDeclarationInstantiation step for a var or function name that no global
 * lexical binding has. Configurable accessors are replaced without invoking their
 * setters.
 */
static void mal_vm_global_declaration_step(
    MalVm *vm, MalGlobalDeclaration step, MalObject *global_object, MalKey key,
    MalPropertyLookup own, MalValue value, bool configurable
) {
    bool function = step == MAL_GLOBAL_DECLARATION_FUNCTION_CHECK ||
        step == MAL_GLOBAL_DECLARATION_FUNCTION;
    if (own.present && mal_property_flags_locked_primordial(own.desc.flags) && function) {
        mal_primordials_throw_property_mutation(
            vm, "Cannot declare locked primordial binding '", key);
        return;
    }
    // A failed CanDeclareGlobalFunction or CanDeclareGlobalVar is a TypeError;
    // only a clash with a lexical declaration is a SyntaxError.
    switch (step) {
    case MAL_GLOBAL_DECLARATION_FUNCTION_CHECK:
        if (!mal_vm_can_declare_global_function(vm, own)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot declare global function");
        }
        return;
    case MAL_GLOBAL_DECLARATION_VAR_CHECK:
        if (!mal_vm_can_declare_global_var(vm, own)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot declare global variable");
        }
        return;
    case MAL_GLOBAL_DECLARATION_VAR:
        if (own.present) return;
        break;
    case MAL_GLOBAL_DECLARATION_FUNCTION:
        if (own.present && !(own.desc.flags & MAL_PROPERTY_CONFIGURABLE)) {
            own.desc.value = value;
            mal_property_write_entry(mal_object_overflow(global_object), own.entry, &own.desc);
            mal_gc_card(&global_object->header, value);
            return;
        }
        break;
    }
    global_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE;
    if (configurable) {
        flags |= MAL_PROPERTY_CONFIGURABLE;
    }
    MalPropertyDesc desc = mal_intrinsic_data_desc(
        function ? value : mal_value_new_undefined(), flags);
    if (mal_object_define_own(global_object, key, &desc) != MAL_DEFINE_OWN_APPLIED) {
        mal_vm_throw_error(
            vm,
            MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            function ? "Cannot declare global function" : "Cannot declare global variable");
    }
}

void mal_vm_declare_global(
    MalVm *vm, MalGlobalDeclaration step, MalString *name, MalValue value, bool configurable
) {
    mal_vm_check_global_var_name(vm, name);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    MalKey key = mal_vm_global_key(name);
#if MAL_REALMS
    if (vm->current_realm->context) {
        MalProxyObject *global = mal_value_to_proxy_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
        mal_proxy_traps.declare_binding(vm, global, step, key, value, configurable);
        return;
    }
#endif
    MalObject *global_object;
    MalPropertyLookup own = mal_vm_global_own_lookup(vm, key, &global_object);
    mal_vm_global_declaration_step(vm, step, global_object, key, own, value, configurable);
}

bool mal_vm_global_var_definable(MalVm *vm, MalString *name) {
    if (mal_vm_global_lexical_binding(vm, name) != nullptr) return false;
    MalObject *global_object;
    return mal_vm_can_declare_global_var(
        vm, mal_vm_global_own_lookup(vm, mal_vm_global_key(name), &global_object));
}

void mal_vm_op_store_global_property(
    MalVm *vm, i32 name_string_index, MalValue value, bool strict,
    bool declaration, bool declaration_configurable
) {
    MalGlobalBinding *binding = mal_vm_global_binding(vm, name_string_index);
    if (binding != nullptr) {
        if (declaration) {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Cannot redeclare global lexical binding");
        } else if (mal_value_is_empty(*mal_vm_global_binding_slot(vm, binding))) {
            mal_vm_op_load_undeclared(vm, name_string_index);
        } else if (binding->immutable) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Assignment to constant binding");
        } else {
            *mal_vm_global_binding_slot(vm, binding) = value;
        }
        return;
    }
    MalObject *global_object;
    MalKey key;
    MalPropertyLookup own = mal_vm_global_dictionary_lookup(
        vm, name_string_index, &global_object, &key);

    if (declaration) {
        // The compiler encodes the step in the value: EMPTY, which no JavaScript value
        // is, for the function check, null for the var check and undefined for a var.
        MalGlobalDeclaration step = mal_value_is_empty(value) ? MAL_GLOBAL_DECLARATION_FUNCTION_CHECK
            : mal_value_is_null(value) ? MAL_GLOBAL_DECLARATION_VAR_CHECK
            : mal_value_is_undefined(value) ? MAL_GLOBAL_DECLARATION_VAR
            : MAL_GLOBAL_DECLARATION_FUNCTION;
        mal_vm_global_declaration_step(
            vm, step, global_object, key, own, value, declaration_configurable);
        return;
    }

    if (own.present
        && !(own.desc.flags & MAL_PROPERTY_ACCESSOR)
        && (own.desc.flags & MAL_PROPERTY_WRITABLE)) {
        own.desc.value = value;
        mal_property_write_entry(mal_object_overflow(global_object), own.entry, &own.desc);
        mal_gc_card(&global_object->header, value);
        return;
    }

    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    if (!own.present) {
        bool still_exists = mal_vm_has_property(vm, global, key);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        if (!still_exists && strict) {
            // Object Environment Record SetMutableBinding re-checks HasProperty:
            // a binding deleted between GetValue and PutValue is unresolvable.
            mal_vm_op_load_undeclared(vm, name_string_index);
            return;
        }
    }
    mal_vm_op_store_property(vm, global, key.value, value, strict);
}

MalValue mal_vm_op_global_binding_query(MalVm *vm, i32 name_string_index, u8 query) {
    if (query == 2) {
        if (mal_vm_global_binding(vm, name_string_index) != nullptr) return mal_value_new_boolean(false);
        MalKey key = {
            .kind = MAL_KEY_STRING,
            .value = mal_value_from_string(vm->string_constant_atoms[name_string_index]),
        };
        return mal_value_new_boolean(
            mal_vm_delete_property(vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS], key));
    }
    MalValue value;
    bool present = mal_vm_global_resolve(vm, name_string_index, query == 0, &value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    if (query == 1) return mal_value_new_boolean(present);
    return mal_vm_typeof_string(vm, value);
}

void mal_op_global_binding_query(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.global_binding_query.dst] = mal_vm_op_global_binding_query(
        callable->vm, instruction->as.global_binding_query.name_string_index, instruction->as.global_binding_query.query);
}

void mal_op_store_global_property(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_store_global_property(
        callable->vm,
        instruction->as.store_global_property.name_string_index,
        callable->registers[instruction->as.store_global_property.src],
        callable->function->strict,
        instruction->as.store_global_property.declaration,
        instruction->as.store_global_property.declaration_configurable
    );
}

void mal_vm_op_init_global_vars(
    MalVm *vm, i32 count, const i32 *name_string_indices, bool declaration_configurable
) {
    for (i32 i = 0; i < count; i++) {
        mal_vm_op_store_global_property(
            vm, name_string_indices[i], mal_value_new_undefined(), false, true,
            declaration_configurable);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    }
}

void mal_op_init_global_vars(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.init_global_vars.data_offset);
    mal_vm_op_init_global_vars(
        callable->vm, data[0], &data[1],
        instruction->as.init_global_vars.declaration_configurable);
}

// Shared by the interpreter op and the native backend: throw a TypeError when
// `value` is null or undefined (RequireObjectCoercible). Sets vm->completion.
void mal_vm_op_require_coercible(MalVm *vm, MalValue value) {
    if (mal_value_is_nil(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot destructure null or undefined");
    }
}

void mal_op_require_coercible(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_require_coercible(
        callable->vm,
        callable->registers[instruction->as.require_coercible.src]
    );
}

void mal_op_builtin_error(MalCallable *callable, const MalInstruction *instruction) {
    static const struct {
        MalIntrinsic prototype;
        const byte *message;
    } failures[] = {
#define MAL_KNOWN_BUILTIN_ERROR(name, prototype, message) { prototype, message },
#include "generated/known_builtin_errors.inc"
#undef MAL_KNOWN_BUILTIN_ERROR
    };
    const MalBuiltinError error = instruction->as.builtin_error.error;
    callable->registers[instruction->as.builtin_error.dst] = MAL_VALUE_UNDEFINED;
    mal_vm_throw_error(callable->vm, failures[error].prototype, failures[error].message);
}

void mal_op_precise_number_sum(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(callable, instruction->as.precise_number_sum.data_offset);
    f64 values[MAL_PRECISE_NUMBER_SUM_MAX_INPUTS];
    for (i32 index = 0; index < data[0]; index++)
        values[index] = mal_ops_number_as_f64(callable->registers[data[index + 1]]);
    f64 result = mal_builtin_math_sum_precise_numbers(callable->vm, values, (usize) data[0]);
    callable->registers[instruction->as.precise_number_sum.dst] = mal_ops_number_value(result);
}

void mal_op_string_concat_length(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.string_concat_length.dst] = mal_vm_string_concat_length(
        callable->vm, callable->registers[instruction->as.string_concat_length.prefix_length],
        callable->registers[instruction->as.string_concat_length.part],
        instruction->as.string_concat_length.following_quasi_length);
}

void mal_op_concat_strings(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(callable, instruction->as.concat_strings.data_offset);
    MalValue parts[MAL_STRING_CONCAT_MAX_INPUTS];
    for (i32 i = 0; i < data[0]; i++) parts[i] = callable->registers[data[i + 1]];
    callable->registers[instruction->as.concat_strings.dst] = mal_vm_concat_strings(callable->vm, parts, data[0], false);
}

void mal_op_prepared_string_compare(MalCallable *callable, const MalInstruction *instruction) {
    u32 plan = instruction->as.prepared_string_compare.locale_options;
    callable->registers[instruction->as.prepared_string_compare.dst] = mal_builtin_string_locale_compare_prepared_tag(
        callable->vm, callable->registers[instruction->as.prepared_string_compare.left],
        callable->registers[instruction->as.prepared_string_compare.right],
        mal_vm_string_constant(callable->vm, plan >> 6), (u8) (plan & 63));
}

// ClassDefinitionEvaluation heritage check: the superclass must be null or a
// constructor. The compiler reads and validates its `prototype` itself, once,
// as the spec's single Get requires. Sets vm->completion on a violation.
void mal_vm_op_check_super_class(MalVm *vm, MalValue parent) {
    if (!mal_value_is_null(parent) && !mal_vm_is_constructor(vm, parent)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Class extends value is not a constructor or null");
    }
}

void mal_op_check_super_class(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_check_super_class(
        callable->vm,
        callable->registers[instruction->as.check_super_class.parent]
    );
}

MalValue mal_create_rest_arguments(MalVm *vm, const MalValue *args, i32 arg_count, i32 start) {
    i32 count = arg_count > start ? arg_count - start : 0;
    MAL_PERF_COUNT(rest_array_allocations);
    MAL_PERF_ADD(rest_array_values, count);

    // Rest creates own elements even over inherited accessors or read-only indices.
    MalArrayObject *rest = mal_array_object_new_from_values(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
        count > 0 ? args + start : nullptr,
        (u32) count
    );

    return mal_value_from_array_object(rest);
}

void mal_op_create_rest_arguments(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.create_rest_arguments.dst] = mal_create_rest_arguments(
        callable->vm, callable->arguments, callable->argument_count,
        instruction->as.create_rest_arguments.start_index
    );
}

// Build the array-destructuring rest (`[a, ...rest] = source`): the source's
// elements from `start` onward as a fresh Array. Shared by the interpreter op and
// compiled code. On a null/undefined source or a throwing element read, sets
// vm->completion to THROW and returns undefined; callers must check.
MalValue mal_array_rest(MalVm *vm, MalValue source, u32 start) {
    if (mal_value_is_nil(source)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot destructure null or undefined");
        return mal_value_new_undefined();
    }

    // Legacy index-read implementation retained for the arrayRest opcode. Current
    // destructuring lowering uses the iterator protocol directly.
    u32 length;
    if (!mal_builtin_array_this_length(vm, source, &length)) {
        return mal_value_new_undefined();
    }

    u32 count = length > start ? length - start : 0;
    MalArrayObject *rest = mal_array_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE])
    );
    mal_array_object_set_length(rest, count);

    for (u32 i = 0; i < count; i++) {
        // Holes read as dense undefined elements, like the array iterator
        // yields them.
        MalValue element = mal_value_new_undefined();
        if (!mal_builtin_array_try_get(vm, source, start + i, &element) &&
            vm->completion.kind == MAL_COMPLETION_THROW) {
            return mal_value_new_undefined();
        }

        mal_object_set(
            (MalObject *) rest,
            mal_key_index(i),
            element
        );
    }

    return mal_value_from_array_object(rest);
}

void mal_op_array_rest(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.array_rest.dst] = mal_array_rest(
        callable->vm,
        callable->registers[instruction->as.array_rest.src],
        (u32) instruction->as.array_rest.start_index
    );
}

void mal_op_create_array_from_iterable(
    MalCallable *callable, const MalInstruction *instruction
) {
    MalVm *vm = callable->vm;
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.create_array_from_iterable.data_offset);
    i32 prefix_count = data[0];
    i32 base = vm->value_stack_size;
    if (prefix_count > vm->value_stack_capacity - base) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Maximum call stack size exceeded");
        return;
    }
    // The value stack keeps the gathered prefix rooted and never reallocates.
    for (i32 i = 0; i < prefix_count; i++)
        vm->value_stack[base + i] = callable->registers[data[1 + i]];
    vm->value_stack_size = base + prefix_count;
    MalValue array = mal_builtin_array_from_spread_literal(
        vm, callable->registers[instruction->as.create_array_from_iterable.src],
        &vm->value_stack[base], (u32) prefix_count,
        (u32) instruction->as.create_array_from_iterable.reserve);
    vm->value_stack_size = base;
    callable->registers[instruction->as.create_array_from_iterable.dst] = array;
}

static void mal_vm_define_copied_property(MalObject *target, MalKey key, MalValue value) {
    MalPropertyDesc data = mal_intrinsic_data_desc(
        value, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(target, key, &data);
}

static bool mal_vm_copy_excludes(MalKey key, const MalKey *excluded, i32 count) {
    for (i32 i = 0; i < count; i++) {
        MAL_PERF_COUNT(copy_data_linear_exclusion_checks);
        if (excluded[i].kind == key.kind && mal_key_value_equals(excluded[i].value, key.value))
            return true;
    }
    return false;
}

static bool mal_vm_copy_own_properties(
    MalVm *vm, MalValue target, MalValue source, const MalKey *excluded, i32 excluded_count
) {
    MalValue roots[] = {target, source};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalRootedKeySnapshot keys;
    mal_rooted_key_snapshot_init(&keys);
    bool ok = mal_rooted_key_snapshot_own_keys(vm, source, &keys);
    for (usize index = 0; ok && index < keys.count; index++) {
        MalKey key = keys.keys[index];
        if (mal_vm_copy_excludes(key, excluded, excluded_count)) continue;
        MalPropertyDesc desc;
        bool present;
        ok = mal_vm_get_own_property(vm, source, key, &present, &desc);
        if (!ok || !present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) continue;
        MalValue value;
        ok = mal_vm_get_property(vm, source, key, &value);
        if (ok) mal_vm_define_copied_property(mal_value_to_object(target), key, value);
    }
    mal_rooted_key_snapshot_dispose(&keys);
    mal_gc_unroot(&root);
    return ok;
}

// A hidden accessor lives in the overflow table but CopyDataProperties never reads it.
// Check the current table even on a shape-cache hit: its descriptors can change in place.
static bool mal_vm_copy_keys_are_shaped(const MalObject *source) {
    if (source->is_arguments || source->shape == nullptr) return false;
    if (!mal_object_has_public_overflow(source)) return true;
    return source->shape->inline_count != 0 &&
        !mal_table_has_enumerable_properties(mal_object_overflow(source));
}

MalValue mal_vm_op_copy_data_properties(
    MalVm *vm, MalValue source, const MalValue *excluded_keys, i32 excluded_count,
    u8 copy_mode, u8 trailing_capacity
) {
    if (copy_mode == 1) return mal_vm_op_clone_object(vm, source, trailing_capacity);
    if (copy_mode == 2) return mal_builtin_object_assign_fresh(vm, source);
    if (mal_value_is_nil(source)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot destructure null or undefined");
        return mal_value_new_undefined();
    }

    MalKey excluded[excluded_count > 0 ? excluded_count : 1];
    MalValue excluded_roots[excluded_count > 0 ? excluded_count : 1];
    MalRootSpan excluded_span;
    for (i32 i = 0; i < excluded_count; i++) {
        excluded_roots[i] = mal_value_new_undefined();
    }
    mal_gc_root(&excluded_span, excluded_roots, excluded_count);
    for (i32 i = 0; i < excluded_count; i++) {
        if (!mal_vm_to_property_query(vm, excluded_keys[i], &excluded[i])) {
            mal_gc_unroot(&excluded_span);
            return mal_value_new_undefined();
        }
        excluded_roots[i] = excluded[i].value;
    }

    MalObject *prototype = mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);

    if (mal_value_is_heap_type(source, MAL_HEAP_OBJECT)) {
        MalObject *source_object = mal_value_to_object(source);
        MalShape *source_shape = source_object->shape;
        if (mal_vm_copy_keys_are_shaped(source_object)) {
            MalShape *result_shape = mal_shape_root(&vm->heap);
            MalValue values[MAL_SHAPE_MAX_INLINE_SLOTS];
            u32 count = 0;
            u32 i = 0;
            for (; i < source_shape->inline_count; i++) {
                const MalShapeProp *prop = &source_shape->props[i];
                MalKey key = mal_key_from_value(prop->key);
                if (!(prop->attrs & MAL_PROPERTY_ENUMERABLE) ||
                    mal_vm_copy_excludes(key, excluded, excluded_count)) {
                    continue;
                }
                if (prop->attrs & MAL_PROPERTY_ACCESSOR) break;
                result_shape = mal_shape_add_property(
                    result_shape, key,
                    MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                        MAL_PROPERTY_CONFIGURABLE);
                values[count++] = mal_object_field_load(source_object, prop->slot);
            }
            if (i == source_shape->inline_count) {
                MalValue result = count == 0
                    ? mal_value_from_ordinary_object(mal_object_new(&vm->heap, prototype))
                    : mal_value_from_ordinary_object(mal_object_new_shaped(
                          &vm->heap, prototype, result_shape, values, count));
                MAL_PERF_COUNT(copy_data_shaped_hits);
                MAL_PERF_ADD(copy_data_shaped_slots, count);
                mal_gc_unroot(&excluded_span);
                return result;
            }
        }
    }

    MAL_PERF_COUNT(copy_data_fallbacks);
    MalObject *copy = mal_object_new(&vm->heap, prototype);
    MalValue copy_root = mal_value_from_object(copy);
    MalRootSpan copy_span;
    mal_gc_root(&copy_span, &copy_root, 1);
    bool ok = true;

    if (mal_value_is_string(source)) {
        // String sources expose their code units as own enumerable index
        // properties.
        MalString *string = mal_value_to_string(source);
        MalStringIterator iterator;
        MalStringSegment segment;
        mal_string_iterator_init(&iterator, string, 0, mal_string_length(string));
        usize offset = 0;
        while (mal_string_iterator_next(&iterator, &segment)) {
            for (usize i = 0; i < segment.length; i++) {
                MalKey key = mal_key_index(offset + i);
                if (mal_vm_copy_excludes(key, excluded, excluded_count)) continue;
                mal_vm_define_copied_property(
                    copy, key,
                    mal_value_from_string(mal_intrinsic_code_unit(
                        vm, mal_string_segment_code_unit_at(&segment, i))));
            }
            offset += segment.length;
        }
        mal_string_iterator_dispose(&iterator);
    } else if (mal_value_is_object(source)) {
        ok = mal_vm_copy_own_properties(vm, copy_root, source, excluded, excluded_count);
    }
    mal_gc_unroot(&copy_span);
    mal_gc_unroot(&excluded_span);
    return ok ? mal_value_from_object(copy) : mal_value_new_undefined();
}

void mal_op_copy_data_properties(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.copy_data_properties.data_offset);
    i32 excluded_count = data[0];
    const i32 *excluded = &data[1];
    // Marshal the excluded-key registers into a contiguous buffer for the shared
    // op. The values alias rooted frame registers and no collection runs before
    // the op consumes them (allocation only requests a poll), so the copies stay live.
    MalValue excluded_keys[excluded_count > 0 ? excluded_count : 1];
    for (i32 i = 0; i < excluded_count; i++) {
        excluded_keys[i] = callable->registers[excluded[i]];
    }

    MalValue result = mal_vm_op_copy_data_properties(
        callable->vm, callable->registers[instruction->as.copy_data_properties.src],
        excluded_keys, excluded_count, instruction->as.copy_data_properties.copy_mode,
        instruction->as.copy_data_properties.slot_reserve
    );
    if (callable->vm->completion.kind != MAL_COMPLETION_THROW) {
        callable->registers[instruction->as.copy_data_properties.dst] = result;
    }
}

static MalShapeCopyCacheEntry *mal_vm_shape_copy_plan(
    MalVm *vm, const MalObject *source, MalShape *prefix
) {
    if (!mal_vm_copy_keys_are_shaped(source)) return nullptr;
    MalShape *source_shape = source->shape;
    u32 source_count = source_shape->inline_count;
    if (source_count == 0 || mal_object_fields(source) == nullptr) return nullptr;
    uptr cache_hash = ((uptr) prefix >> 4) ^ ((uptr) source_shape >> 4);
    MalShapeCopyCacheEntry *cached =
        &vm->shape_copy_cache[cache_hash & (MAL_SHAPE_COPY_CACHE_CAPACITY - 1)];
    MAL_PERF_COUNT(merge_shape_cache_probes);
    if (cached->source_shape == source_shape && cached->append_plan.source == prefix &&
        cached->append_plan.final != nullptr) {
        MAL_PERF_COUNT(merge_shape_cache_hits);
        return cached;
    }
    MAL_PERF_COUNT(merge_shape_cache_misses);
    const u8 default_attrs = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
        MAL_PROPERTY_CONFIGURABLE;
    u8 source_slots[MAL_SHAPE_MAX_INLINE_SLOTS];
    u32 count = 0;
    bool identity = true;
    bool reusable_shape = prefix == mal_shape_root(&vm->heap);
    for (u32 i = 0; i < source_count; ++i) {
        const MalShapeProp *prop = &source_shape->props[i];
        reusable_shape &= prop->attrs == default_attrs;
        if (!(prop->attrs & MAL_PROPERTY_ENUMERABLE)) continue;
        if (prop->attrs & MAL_PROPERTY_ACCESSOR) return nullptr;
        source_slots[count] = (u8) prop->slot;
        identity &= prop->slot == count;
        count++;
    }
    MalShape *result_shape = source_shape;
    if (!reusable_shape) {
        // New prefix combinations follow the ordinary object's shape growth bound.
        if (count > MAL_SHAPE_MAX_INLINE_SLOTS - prefix->inline_count ||
            (prefix->inline_count != 0 && prefix->inline_count + count > MAL_SHAPE_ORDINARY_SLOTS))
            return nullptr;
        result_shape = prefix;
        for (u32 i = 0; i < source_count; ++i) {
            const MalShapeProp *prop = &source_shape->props[i];
            if (!(prop->attrs & MAL_PROPERTY_ENUMERABLE)) continue;
            MalKey key = mal_key_from_value(prop->key);
            if (prefix->inline_count != 0 &&
                mal_shape_find(prefix, key, MAL_SHAPE_FIND_DEFINE_OWN) >= 0) return nullptr;
            result_shape = mal_shape_add_property(result_shape, key, default_attrs);
        }
    }
    MalShapeAppendPlan plan;
    if (!mal_object_append_plan_init(&plan, prefix, result_shape, count)) return nullptr;
    *cached = (MalShapeCopyCacheEntry) {
        .source_shape = source_shape,
        .append_plan = plan,
        .count = (u8) count,
        .identity_projection = identity,
    };
    if (!identity) memcpy(cached->source_slots, source_slots, count);
    MAL_PERF_COUNT(merge_shape_cache_builds);
    return cached;
}

static bool mal_vm_try_merge_shaped_data_properties(
    MalVm *vm, MalValue target_value, MalValue source
) {
    if (!mal_value_is_heap_type(target_value, MAL_HEAP_OBJECT) ||
        !mal_value_is_heap_type(source, MAL_HEAP_OBJECT)) return false;
    MalObject *target = mal_value_to_object(target_value);
    if (target->shape == nullptr || target->shape->tree_root == nullptr ||
        !target->extensible || target->is_arguments || target->watched_method_proto ||
        target->primordial_locked || mal_object_has_public_overflow(target)) return false;
    const MalObject *source_object = mal_value_to_object(source);
    const MalShapeCopyCacheEntry *plan = mal_vm_shape_copy_plan(vm, source_object, target->shape);
    if (plan == nullptr) return false;
    MalValue projected[MAL_SHAPE_MAX_INLINE_SLOTS];
    const MalValue *values = mal_object_fields_nonempty(source_object);
    if (!plan->identity_projection) {
        for (u32 i = 0; i < plan->count; ++i)
            projected[i] = mal_object_field_load(source_object, plan->source_slots[i]);
        values = projected;
    }
    if (!mal_object_try_append_shaped_values(target, &plan->append_plan, values, plan->count))
        return false;
    MAL_PERF_COUNT(merge_data_shaped_hits);
    MAL_PERF_ADD(merge_data_shaped_slots, plan->count);
    return true;
}

MalValue mal_vm_op_clone_object(MalVm *vm, MalValue source, u8 trailing_capacity) {
    if (mal_value_is_heap_type(source, MAL_HEAP_OBJECT)) {
        const MalObject *source_object = mal_value_to_object(source);
        const MalShapeCopyCacheEntry *plan = mal_vm_shape_copy_plan(
            vm, source_object, mal_shape_root(&vm->heap));
        if (plan != nullptr) {
            MalValue projected[MAL_SHAPE_MAX_INLINE_SLOTS];
            const MalValue *values = mal_object_fields_nonempty(source_object);
            if (!plan->identity_projection) {
                for (u32 i = 0; i < plan->count; ++i)
                    projected[i] = mal_object_field_load(source_object, plan->source_slots[i]);
                values = projected;
            }
            u32 capacity = plan->count + trailing_capacity;
            if (capacity > MAL_SHAPE_MAX_INLINE_SLOTS) capacity = MAL_SHAPE_MAX_INLINE_SLOTS;
            MalObject *copy = mal_object_try_new_shaped_reserved(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
                plan->append_plan.final, values, plan->count, (u8) capacity);
            if (copy == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return MAL_VALUE_UNDEFINED;
            }
            MAL_PERF_COUNT(merge_data_shaped_hits);
            MAL_PERF_ADD(merge_data_shaped_slots, plan->count);
            return mal_value_from_object(copy);
        }
    }
    MalValue target = mal_vm_op_create_object_for_spread(vm, source, trailing_capacity);
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        mal_vm_op_merge_data_properties(vm, target, source);
    return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : target;
}

// Inline string data cannot run code, so shape order needs no observable key snapshot.
static bool mal_vm_try_merge_plain_data_properties(MalObject *target, MalValue source) {
    if (!mal_value_is_heap_type(source, MAL_HEAP_OBJECT)) return false;
    const MalObject *source_object = mal_value_to_object(source);
    if (mal_object_has_public_overflow(source_object)) return false;
    const MalShape *shape = source_object->shape;
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        if (mal_value_is_symbol(prop->key) && mal_value_to_symbol(prop->key)->is_private) continue;
        if (!mal_value_is_string(prop->key) || (prop->attrs & MAL_PROPERTY_ACCESSOR)) return false;
    }
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        if (!mal_value_is_string(prop->key) || !(prop->attrs & MAL_PROPERTY_ENUMERABLE)) continue;
        mal_vm_define_copied_property(target, (MalKey) {.kind = MAL_KEY_STRING, .value = prop->key},
            mal_object_field_load(source_object, prop->slot));
    }
    return true;
}

bool mal_vm_try_merge_data_properties(MalVm *vm, MalValue target_value, MalValue source) {
    return mal_vm_try_merge_shaped_data_properties(vm, target_value, source) ||
        mal_vm_try_merge_plain_data_properties(mal_value_to_object(target_value), source);
}

void mal_vm_op_merge_data_properties(MalVm *vm, MalValue target_value, MalValue source) {
    // Spreading null/undefined contributes nothing.
    if (mal_value_is_nil(source)) {
        return;
    }

    MalObject *target = mal_value_to_object(target_value);

    if (mal_value_is_string(source)) {
        MalString *string = mal_value_to_string(source);
        MalStringIterator iterator;
        MalStringSegment segment;
        mal_string_iterator_init(&iterator, string, 0, mal_string_length(string));
        usize offset = 0;
        while (mal_string_iterator_next(&iterator, &segment)) {
            for (usize i = 0; i < segment.length; i++) {
                mal_vm_define_copied_property(target, mal_key_index(offset + i),
                    mal_value_from_string(mal_intrinsic_code_unit(
                        vm, mal_string_segment_code_unit_at(&segment, i))));
            }
            offset += segment.length;
        }
        mal_string_iterator_dispose(&iterator);
        return;
    }

    if (!mal_value_is_object(source)) {
        return;
    }

    if (mal_vm_try_merge_shaped_data_properties(vm, target_value, source) ||
        mal_vm_try_merge_plain_data_properties(target, source)) {
        return;
    }
    MAL_PERF_COUNT(merge_data_fallbacks);

    mal_vm_copy_own_properties(vm, target_value, source, nullptr, 0);
}

void mal_op_merge_data_properties(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_merge_data_properties(
        callable->vm,
        callable->registers[instruction->as.merge_data_properties.target],
        callable->registers[instruction->as.merge_data_properties.src]
    );
}

// Shared by the interpreter op and the native backend: define a getter or setter
// on an object literal / class. Cannot run user code, so no completion to check.
void mal_vm_op_define_accessor(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue accessor, bool enumerable, bool is_setter
) {
    MalKey key;
    if (!mal_value_is_object(object_value) || !mal_vm_value_to_property_key(vm, key_value, &key)) {
        return;
    }

    MalObject *object = mal_value_to_object(object_value);

    // Merge into an existing own accessor so get/set pairs land in a single
    // descriptor; literal definitions are enumerable, class ones are not.
    MalPropertyFlags flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_CONFIGURABLE;
    if (enumerable) {
        flags |= MAL_PROPERTY_ENUMERABLE;
    }

    MalPropertyDesc desc = mal_intrinsic_data_desc(mal_value_new_undefined(), flags);
    MalPropertyLookup existing = mal_object_get_own(object, key);
    if (existing.present && (existing.desc.flags & MAL_PROPERTY_ACCESSOR)) {
        desc = existing.desc;
    }

    if (is_setter) {
        desc.setter = accessor;
    } else {
        desc.getter = accessor;
    }

    // DefinePropertyOrThrow: a rejected define (e.g. a static accessor named
    // 'prototype', which is non-configurable on the constructor) throws. The
    // object-literal and fresh-prototype callers only define configurable own
    // properties, which never reject.
    if (mal_object_define_own(object, key, &desc) != MAL_DEFINE_OWN_APPLIED) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot redefine property");
    }
}

void mal_op_define_accessor(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_define_accessor(
        callable->vm,
        callable->registers[instruction->as.define_accessor.object],
        callable->registers[instruction->as.define_accessor.key],
        callable->registers[instruction->as.define_accessor.accessor],
        instruction->as.define_accessor.enumerable,
        instruction->as.define_accessor.is_setter
    );
}

/**
 * Whether [[DefineOwnProperty]] does more than write the receiver's own property
 * storage: a Proxy runs its trap, a typed array writes a buffer element, a String
 * wrapper protects its characters, an arguments object updates the mapped parameter
 * and an Array's `length` converts its value. A class field can meet each of them on
 * the object a base constructor returned.
 */
static bool mal_vm_defines_outside_storage(MalValue target, MalKey key) {
    switch (mal_value_heap_type(target)) {
        case MAL_HEAP_PROXY_OBJECT:
        case MAL_HEAP_TYPED_ARRAY_OBJECT:
        case MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT:
        case MAL_HEAP_ARGUMENTS_OBJECT:
            return true;
        case MAL_HEAP_ARRAY_OBJECT:
            return mal_array_key_is_length(key);
        default:
            return false;
    }
}

static void mal_vm_define_property_key(MalVm *vm, MalValue object_value, MalKey key,
                                       MalValue value, bool enumerable, bool writable,
                                       bool configurable) {
    MalPropertyFlags flags = MAL_PROPERTY_NONE;
    if (writable) {
        flags |= MAL_PROPERTY_WRITABLE;
    }
    if (configurable) {
        flags |= MAL_PROPERTY_CONFIGURABLE;
    }
    if (enumerable) {
        flags |= MAL_PROPERTY_ENUMERABLE;
    }

    if (key.kind == MAL_KEY_INDEX &&
        flags == (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE) &&
        mal_value_is_array_object(object_value)) {
        if (!mal_array_object_store(mal_value_to_array_object(object_value), key, value)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot create array element");
        }
        return;
    }

    if (mal_value_is_module_namespace_object(object_value)) {
        MalModuleNamespaceObject *ns =
            mal_value_to_module_namespace_object(object_value);
        if (!mal_module_namespace_ensure_for_key(vm, ns, key)) return;
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot create property on module namespace object");
        return;
    }

    if (mal_vm_defines_outside_storage(object_value, key)) {
        MalPropertyDescriptorParse descriptor = {
            .has_value = true,
            .has_writable = true,
            .has_enumerable = true,
            .has_configurable = true,
            .desc = mal_intrinsic_data_desc(value, flags),
        };
        if (!mal_builtin_object_define_own_property_parsed(vm, object_value, key, &descriptor) &&
            vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot define property");
        }
        return;
    }

    MalPropertyDesc desc = mal_intrinsic_data_desc(value, flags);
    if (mal_object_define_own(mal_value_to_object(object_value), key, &desc) != MAL_DEFINE_OWN_APPLIED) {
        // CreateDataPropertyOrThrow: a rejected define (e.g. a public class field
        // on a receiver a prior initializer froze) surfaces a TypeError. The op's
        // other callers target fresh extensible objects, which never reject.
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot create property on non-extensible object");
        return;
    }
    // Array exotic [[DefineOwnProperty]]: defining an index at or past length
    // grows length (CreateDataProperty on a fresh array must keep length in step).
    if (mal_value_is_array_object(object_value) && key.kind == MAL_KEY_INDEX) {
        MalArrayObject *array = mal_value_to_array_object(object_value);
        u32 index = mal_key_index_value(key);
        if (index >= mal_array_object_length(array)) {
            mal_array_object_set_length(array, index + 1);
        }
    }
}

bool mal_vm_create_data_property_or_throw(MalVm *vm, MalValue target, MalKey key, MalValue value) {
    mal_vm_define_property_key(vm, target, key, value, true, true, true);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

void mal_vm_op_define_property(MalVm *vm, MalValue object_value, MalValue key_value,
                               MalValue value, bool enumerable, bool writable,
                               bool configurable) {
    MalKey key;
    if (!mal_value_is_object(object_value) ||
        !mal_vm_value_to_property_key(vm, key_value, &key)) {
        return;
    }
    mal_vm_define_property_key(
        vm, object_value, key, value, enumerable, writable, configurable);
}

__attribute__((minsize, noinline)) void mal_vm_define_default_data_property(
    MalVm *vm, MalValue object, MalValue key, MalValue value
) {
    MalArrayObject *array = mal_vm_as_array(object);
    if (array != nullptr && mal_ops_is_number(key) &&
        mal_vm_array_try_define_index(array, mal_ops_number_as_f64(key), value)) {
        return;
    }
    mal_vm_op_define_property(vm, object, key, value, true, true, true);
}

void mal_vm_op_define_property_static(MalVm *vm, MalValue object_value,
                                      i32 string_index, MalValue value,
                                      bool enumerable, bool writable,
                                      bool configurable) {
    if (!mal_value_is_object(object_value)) return;
    MalKey key = {
        .kind = MAL_KEY_STRING,
        .value = mal_value_from_string(vm->string_constant_atoms[string_index]),
    };
    mal_vm_define_property_key(
        vm, object_value, key, value, enumerable, writable, configurable);
}

void mal_vm_receiver_fields_define(
    MalVm *vm, MalValue receiver, MalReceiverFieldsCache *cache, MalString **keys, u32 count
) {
    MalObject *object = mal_value_to_object(receiver);
    if (object->shape == mal_shape_root(&vm->heap) && count <= object->slot_capacity &&
        mal_object_fields(object) != nullptr) {
        MalShape *shape = mal_shape_from_string_keys(&vm->heap, keys, count);
        bool inline_slots = shape != nullptr && shape->inline_count == count;
        for (u32 index = 0; inline_slots && index < count; index++)
            inline_slots = shape->props[index].slot == index;
        if (inline_slots) {
            *cache = (MalReceiverFieldsCache) {
                .shape = shape,
                .heap_identity = vm->heap.identity,
                .heap_epoch = vm->heap.epoch,
            };
            MalValue *fields = mal_object_fields(object);
            for (u32 index = 0; index < count; index++) fields[index] = MAL_VALUE_UNDEFINED;
            object->shape = shape;
            return;
        }
    }
    for (u32 index = 0; index < count; index++) {
        MalKey key = {.kind = MAL_KEY_STRING, .value = mal_value_from_string(keys[index])};
        mal_vm_define_property_key(vm, receiver, key, MAL_VALUE_UNDEFINED, true, true, true);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    }
}

void mal_vm_op_define_property_static_cached(
    MalVm *vm, MalDefinePropertyCache *cache, MalValue object_value,
    i32 string_index, MalValue value, bool enumerable, bool writable,
    bool configurable
) {
    if (!mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT) ||
        !enumerable || !writable || !configurable) {
        mal_vm_op_define_property_static(
            vm, object_value, string_index, value,
            enumerable, writable, configurable);
        return;
    }

    MalObject *object = mal_value_to_object(object_value);
    if (cache->heap_identity == vm->heap.identity &&
        cache->heap_epoch == vm->heap.epoch &&
        mal_object_try_append_shaped_values(object, &cache->append, &value, 1)) {
        MAL_PERF_COUNT(define_property_transition_hits);
        return;
    }

    MalShape *source = object->shape;
    MalKey key = {
        .kind = MAL_KEY_STRING,
        .value = mal_value_from_string(vm->string_constant_atoms[string_index]),
    };
    mal_vm_define_property_key(
        vm, object_value, key, value, enumerable, writable, configurable);
    if (vm->completion.kind == MAL_COMPLETION_THROW || object->shape == source ||
        object->shape->inline_count == 0 ||
        object->shape->props[object->shape->inline_count - 1].key != key.value ||
        !mal_object_append_plan_init(&cache->append, source, object->shape, 1)) {
        return;
    }
    cache->heap_identity = vm->heap.identity;
    cache->heap_epoch = vm->heap.epoch;
    MAL_PERF_COUNT(define_property_transition_fills);
}

void mal_op_define_property(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_define_property(
        callable->vm,
        callable->registers[instruction->as.define_property.object],
        callable->registers[instruction->as.define_property.key],
        callable->registers[instruction->as.define_property.value],
        instruction->as.define_property.enumerable,
        instruction->as.define_property.writable,
        instruction->as.define_property.configurable
    );
}

/**
 * The shared error for reading or writing a private member on a receiver that
 * was not branded by the declaring class (PrivateElementFind returned empty).
 */
static const byte *const mal_private_absent_message =
    "Cannot access private member on an object whose class did not declare it";

// Shared by the interpreter op and the native backend: a fresh unique private
// name (a hidden private symbol). Never throws.
MalValue mal_vm_op_create_private_name(MalVm *vm) {
    return mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
}

void mal_op_create_private_name(MalCallable *callable, const MalInstruction *instruction) {
    callable->registers[instruction->as.create_private_name.dst] =
        mal_vm_op_create_private_name(callable->vm);
}

void mal_vm_op_create_private_names(
    MalVm *vm, MalEnv *env, i32 owner_function_index, i32 count, const i32 *captured_indices
) {
    for (i32 i = 0; i < count; i++) {
        mal_vm_store_captured(
            env, owner_function_index, captured_indices[i], mal_vm_op_create_private_name(vm));
    }
}

void mal_op_create_private_names(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.create_private_names.data_offset);
    mal_vm_op_create_private_names(
        callable->vm, callable->env,
        instruction->as.create_private_names.owner_function_index, data[0], &data[1]);
}

// Shared by the interpreter op and the native backend: AddPrivateName — install a
// private field/method/brand on a freshly built instance or class object. A second
// install of the same name on one object throws; sets vm->completion.
static void mal_vm_throw_private_reinstall(MalVm *vm) {
    // AddPrivateName rejects installing the same private element twice on
    // one object (re-entrant construction of the same this).
    mal_vm_throw_error(
        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Cannot initialize the same private member twice on an object"
    );
}

/**
 * Install `count` private elements; null `values` installs undefined. Returns
 * false after throwing on a reinstalled name.
 */
static bool mal_vm_append_private_elements(
    MalVm *vm, MalObject *object, u32 count, const MalValue *keys, const MalValue *values
) {
    MalShape *source = object->shape;
    u32 base = source->inline_count;
    // A private-only table could already hold one of the names, so only table-free objects qualify.
    bool shaped = mal_object_overflow(object) == nullptr &&
        source != mal_shape_dictionary_empty() && base + count <= MAL_SHAPE_MAX_INLINE_SLOTS;
    usize row = (((uptr) source >> 4) ^ ((uptr) keys[0] >> 4)) % countof(vm->private_append_cache);
    if (shaped && vm->private_append_cache[row].source == source) {
        MalShape *final = vm->private_append_cache[row].final;
        bool exact = final->inline_count == base + count;
        for (u32 i = 0; exact && i < count; i++) {
            exact = final->props[base + i].key == keys[i] &&
                !mal_value_to_symbol(keys[i])->private_table_resident;
        }
        // A cached tail can be reached only through duplicate-checked additions from `source`.
        if (exact) {
            mal_object_grow_slots(object, base, base + count);
            MalValue *fields = mal_object_fields_nonempty(object);
            for (u32 i = 0; i < count; i++) {
                MalValue value = values == nullptr ? MAL_VALUE_UNDEFINED : values[i];
                fields[base + i] = value;
                mal_gc_card(&object->header, value);
                mal_value_to_symbol(keys[i])->private_entry_hint = base + i + 1;
            }
            object->shape = final;
            return true;
        }
    }
    for (u32 i = 0; i < count; i++) {
        MalKey key = {.kind = MAL_KEY_SYMBOL, .value = keys[i]};
        if (!mal_object_add_private(
                object, key, values == nullptr ? MAL_VALUE_UNDEFINED : values[i])) {
            mal_vm_throw_private_reinstall(vm);
            return false;
        }
    }
    if (shaped && object->shape->inline_count == base + count) {
        vm->private_append_cache[row].source = source;
        vm->private_append_cache[row].final = object->shape;
    }
    return true;
}

void mal_vm_op_define_private(MalVm *vm, MalValue object_value, MalValue key_value, MalValue value) {
    // The receiver is always a freshly built instance or the class object.
    if (!mal_value_is_object(object_value)) {
        return;
    }
    mal_vm_append_private_elements(vm, mal_value_to_object(object_value), 1, &key_value, &value);
}

void mal_op_define_private(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_define_private(
        callable->vm,
        callable->registers[instruction->as.define_private.object],
        callable->registers[instruction->as.define_private.key],
        callable->registers[instruction->as.define_private.value]
    );
}

void mal_vm_op_init_private_fields(
    MalVm *vm, MalValue object_value, i32 count, const MalValue *keys
) {
    if (count <= 0 || !mal_value_is_object(object_value)) return;
    mal_vm_append_private_elements(vm, mal_value_to_object(object_value), (u32) count, keys, nullptr);
}

void mal_op_init_private_fields(MalCallable *callable, const MalInstruction *instruction) {
    const i32 *data = mal_op_instruction_data(
        callable, instruction->as.init_private_fields.data_offset);
    for (i32 i = 0; i < data[0]; i++) {
        mal_vm_op_define_private(
            callable->vm,
            callable->registers[instruction->as.init_private_fields.object],
            callable->registers[data[i + 1]], mal_value_new_undefined());
        if (callable->vm->completion.kind == MAL_COMPLETION_THROW) return;
    }
}

// Shared by the interpreter op and the native backend: PrivateGet. A receiver not
// branded by the declaring class throws; sets vm->completion and returns undefined.
MalValue mal_vm_op_load_private(MalVm *vm, MalValue object_value, MalValue key_value) {
    if (!mal_value_is_object(object_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, mal_private_absent_message);
        return mal_value_new_undefined();
    }

    MalValue value;
    if (!mal_object_get_private(
            mal_value_to_object(object_value), mal_value_to_symbol(key_value), &value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, mal_private_absent_message);
        return mal_value_new_undefined();
    }

    return value;
}

MalValue mal_vm_native_private_getter(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee
) {
    (void) args, (void) argc, (void) new_target;
    MalNativeFunctionObject *getter = mal_value_to_native_function_object(callee);
    return mal_vm_op_load_private(vm, receiver, getter->slots[getter->slot_count - 1]);
}

void mal_op_load_private(MalCallable *callable, const MalInstruction *instruction) {
    MalValue result = mal_vm_op_load_private(
        callable->vm,
        callable->registers[instruction->as.load_private.object],
        callable->registers[instruction->as.load_private.key]
    );
    if (callable->vm->completion.kind != MAL_COMPLETION_THROW) {
        callable->registers[instruction->as.load_private.dst] = result;
    }
}

// Shared by the interpreter op and the native backend: PrivateSet. Requires the
// private name to already be installed on the receiver, else throws.
void mal_vm_op_store_private(MalVm *vm, MalValue object_value, MalValue key_value, MalValue value) {
    if (!mal_value_is_object(object_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, mal_private_absent_message);
        return;
    }

    MalObject *object = mal_value_to_object(object_value);
    MalValue *field = mal_object_private_value_slot(object, mal_value_to_symbol(key_value));
    if (field != nullptr) {
        mal_gc_write_barrier(*field);
        *field = value;
        mal_gc_card(&object->header, value);
        return;
    }
    MalKey key = {.kind = MAL_KEY_SYMBOL, .value = key_value};
    MalPropertyLookup lookup = mal_object_get_own(object, key);
    if (!lookup.present) {
        // PrivateSet requires the private name to already be installed.
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, mal_private_absent_message);
        return;
    }

    // SATB: PrivateSet overwrites an already-installed data field (checked above),
    // so shade the old value that mal_property_set_value is about to replace.
    mal_gc_write_barrier(lookup.desc.value);
    mal_property_set_value(mal_object_overflow(object), key, value);
    mal_gc_card(&object->header, value); // old instance -> young private field value
}

void mal_op_store_private(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_store_private(
        callable->vm,
        callable->registers[instruction->as.store_private.object],
        callable->registers[instruction->as.store_private.key],
        callable->registers[instruction->as.store_private.value]
    );
}

// Shared by the interpreter op and the native backend: the ergonomic brand check
// `#x in obj`. `#x in <non-object>` throws; otherwise returns the presence boolean.
MalValue mal_vm_op_has_private(MalVm *vm, MalValue object_value, MalValue key_value) {
    MalValue result;
    if (mal_vm_try_has_private(object_value, key_value, true, &result)) return result;
    mal_vm_throw_error(
        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Cannot use 'in' to check for a private member of a non-object"
    );
    return mal_value_new_undefined();
}

void mal_op_has_private(MalCallable *callable, const MalInstruction *instruction) {
    MalValue result = mal_vm_op_has_private(
        callable->vm,
        callable->registers[instruction->as.has_private.object],
        callable->registers[instruction->as.has_private.key]
    );
    if (callable->vm->completion.kind != MAL_COMPLETION_THROW) {
        callable->registers[instruction->as.has_private.dst] = result;
    }
}

// Shared by the interpreter op and the native backend: set [[Prototype]] for an
// object literal `__proto__:` member or class heritage wiring.
void mal_vm_op_set_prototype(MalVm *vm, MalValue object_value, MalValue prototype_value, bool literal) {
    (void) vm;
    if (!mal_value_is_object(object_value)) {
        return;
    }

    if (literal && !mal_value_is_object(prototype_value) && !mal_value_is_null(prototype_value)) {
        // B.3.1: object literal `__proto__:` members ignore other values.
        return;
    }

    MalObject *prototype = mal_value_is_object(prototype_value) ? mal_value_to_object(prototype_value) : nullptr;
    mal_object_set_prototype(mal_value_to_object(object_value), prototype);
}

void mal_op_set_prototype(MalCallable *callable, const MalInstruction *instruction) {
    mal_vm_op_set_prototype(
        callable->vm,
        callable->registers[instruction->as.set_prototype.object],
        callable->registers[instruction->as.set_prototype.prototype],
        instruction->as.set_prototype.literal
    );
}

// ---------------------------------------------------------------------------
// Compiled coroutines (native-backend generators & async).
// ---------------------------------------------------------------------------

static MalValue *mal_compiled_coroutine_arguments(
    MalVm *vm, const MalValue *arguments, i32 argument_count, bool retain_arguments
) {
    if (!retain_arguments || argument_count == 0) {
        return nullptr;
    }
    MalValue *owned = mal_vm_alloc_coroutine_buffer(vm, argument_count);
    for (i32 i = 0; i < argument_count; i++) {
        owned[i] = arguments[i];
    }
    return owned;
}

MalObject *mal_vm_generator_instance_prototype(
    MalVm *vm, MalValue callee, bool is_async_generator
) {
    MalObject *fallback = mal_value_to_object(vm->intrinsics[
        is_async_generator
            ? MAL_INTRINSIC_ASYNC_GENERATOR_PROTOTYPE
            : MAL_INTRINSIC_GENERATOR_PROTOTYPE
    ]);
    if (!mal_value_is_object(callee)) return fallback;

    MalKey prototype_key = mal_intrinsic_hot_string_key(
        vm, MAL_HOT_KEY_PROTOTYPE);
    if (!mal_value_is_proxy_object(callee)) {
        // Every generator call reads it; the static slot cache spares the shape search.
        MalPropertyLookup own = mal_object_get_own_static(
            vm, mal_value_to_object(callee), (const byte *) "prototype");
        if (own.present && !(own.desc.flags & MAL_PROPERTY_ACCESSOR)) {
            return mal_value_is_object(own.desc.value)
                ? mal_value_to_object(own.desc.value)
                : fallback;
        }
    }

    MalValue prototype_value;
    if (mal_vm_get_property(vm, callee, prototype_key, &prototype_value) &&
        mal_value_is_object(prototype_value)) {
        return mal_value_to_object(prototype_value);
    }
    return fallback;
}

MalGeneratorObject *mal_vm_op_generator_start_compiled(
    MalVm *vm, MalValue callee, i32 function_index, MalValue this_value, MalEnv *env,
    i32 register_count, const u32 *trace_mask, const MalValue *arguments, i32 argument_count,
    bool retain_arguments, i32 resume_ip, bool is_async_generator) {
    MalValue *owned_arguments = mal_compiled_coroutine_arguments(
        vm, arguments, argument_count, retain_arguments
    );
    // The instance inherits the generator function's own .prototype (which
    // inherits %GeneratorPrototype% / %AsyncGeneratorPrototype%), else the
    // intrinsic prototype. The caller roots each snapshot value until adoption,
    // so a getter on .prototype cannot sweep the pending activation.
    MalObject *generator_prototype = mal_vm_generator_instance_prototype(
        vm, callee, is_async_generator);

    MalGeneratorObject *generator = is_async_generator
        ? mal_generator_object_new_async(&vm->heap, generator_prototype, register_count)
        : mal_generator_object_new(&vm->heap, generator_prototype, register_count);

    if (register_count > 0 && generator->activation.frame.registers == nullptr) {
        generator->activation.frame.registers = mal_vm_alloc_coroutine_buffer(vm, register_count);
    }
    generator->activation.frame.vm = vm;
    generator->activation.frame.function_index = function_index;
    generator->activation.frame.function = mal_vm_function(vm, function_index);
    generator->activation.frame.compiled_register_count = register_count;
    generator->activation.frame.compiled_suspend_position_entry = 0;
    generator->activation.frame.is_compiled = true;
    generator->activation.frame.arguments = owned_arguments;
    mal_generator_note_owned_storage(generator);
    generator->activation.frame.argument_count = generator->activation.frame.function->needs_arguments
        ? argument_count
        : 0;
    generator->activation.frame.stack_base = -1;
    generator->activation.frame.this_value = this_value;
    generator->activation.frame.compiled_trace_mask = trace_mask;
    generator->activation.frame.callee = callee;
    generator->activation.frame.generator = generator;
    generator->activation.frame.env = env;
    generator->activation.frame.is_construct = false;
    generator->activation.frame.new_target = mal_value_new_undefined();
    generator->activation.frame.instruction_pointer = resume_ip;
    generator->activation.frame.gc_safepoint_ip = -1;
#if MAL_REALMS
    generator->activation.frame.realm = vm->current_realm;
#endif
    generator->activation.state = MAL_GENERATOR_SUSPENDED_START;

    // The generator now owns a frame of (possibly young) register values; if it is
    // old, remember it so a minor collection traces that frame.
    mal_gc_remember_if_old(&generator->object.header);
    return generator;
}

void mal_vm_op_yield_compiled(
    MalVm *vm, MalGeneratorObject *generator, MalValue yielded, bool delegated_result,
    bool await_operand, i32 value_dst, i32 mode_dst, i32 resume_ip, i32 suspend_position_entry,
    MalEnv *env) {
    // Snapshot replacement shades its old slots; these independently traced fields need barriers too.
    mal_gc_write_barrier(generator->activation.yielded_value);
    generator->activation.yielded_value = yielded;
    generator->activation.yielded_result = delegated_result;
    generator->activation.resume_value_register = value_dst;
    generator->activation.resume_mode_register = mode_dst;
    generator->activation.state = MAL_GENERATOR_SUSPENDED_YIELD;
    generator->activation.frame.instruction_pointer = resume_ip;
    generator->activation.frame.compiled_suspend_position_entry = suspend_position_entry + 1;
    if (generator->activation.frame.env != nullptr) {
        mal_gc_write_barrier_env(generator->activation.frame.env);
    }
    generator->activation.frame.env = env;
    mal_gc_remember_if_old(&generator->object.header);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};

    // An async generator's yield settles the front request promise with
    // { value, done: false } and drives the next request; a plain `yield v` first
    // awaits v, and its await job settles instead. Only the settlement and the
    // await allocate; the caller unlinked its frame, so root the generator.
    if (generator->activation.is_async_generator) {
        MalValue root = mal_value_from_object((MalObject *) generator);
        MalRootSpan root_span;
        mal_gc_root(&root_span, &root, 1);
        if (await_operand) mal_async_generator_await_yield(vm, generator);
        else mal_async_generator_yield(vm, generator);
        mal_gc_unroot(&root_span);
    }
}

void mal_vm_op_terminal_yield_compiled(
    MalVm *vm, MalGeneratorObject *generator, MalValue yielded) {
    mal_gc_write_barrier(generator->activation.yielded_value);
    generator->activation.yielded_value = yielded;
    generator->activation.state = MAL_GENERATOR_COMPLETED;
    generator->activation.terminal_yield_pending = true;
    mal_gc_remember_if_old(&generator->object.header);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
}

void mal_vm_op_coroutine_return_compiled(MalVm *vm, MalGeneratorObject *generator, MalValue value) {
    MalValue roots[] = {mal_value_from_object((MalObject *) generator), value};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    // COMPLETED before freeing: the finalizer frees the buffers only while
    // suspended, so marking first keeps a swept-after-completion object from
    // double-freeing (matching the interpreter's RETURN + finalizer contract).
    generator->activation.state = MAL_GENERATOR_COMPLETED;
    // Shade and release before settlement can collect after the activation leaves the graph.
    mal_generator_release_frame(vm, generator);
    mal_generator_note_released_storage(generator);

    if (generator->activation.is_async_generator) {
        // Completing the async generator settles the front request { value, done: true }.
        mal_async_generator_return(vm, generator, value);
    } else {
        // Plain generator: the .next() driver reads the value from the completion.
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
    }

    mal_gc_unroot(&root_span);
}

void mal_vm_op_coroutine_throw_compiled(MalVm *vm, MalGeneratorObject *generator) {
    // Parameter initialization can throw synchronously before the generator exists.
    if (generator == nullptr) return;

    // Capture the pending exception, then reset the completion to NORMAL *before*
    // settling: settle_* / throw_done re-enter the VM via mal_vm_call_value, which
    // must not run the reject reaction with a pending THROW (it would swallow it).
    // This mirrors the interpreter's async-uncaught-throw handler (vm.c).
    MalValue reason = vm->completion.value;
    MalValue roots[] = {mal_value_from_object((MalObject *) generator), reason};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    generator->activation.state = MAL_GENERATOR_COMPLETED;
    mal_generator_release_frame(vm, generator);
    mal_generator_note_released_storage(generator);

    if (generator->activation.is_async_generator) {
        // Reject the front request with the pending exception and settle the agen.
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_async_generator_throw_done(vm, generator, reason);
    }
    // Plain generator: leave vm->completion == THROW(reason) for the .next() caller
    // to re-raise.

    mal_gc_unroot(&root_span);
}

MalValue mal_vm_op_async_result_compiled(MalVm *vm) {
    MalPromiseObject *promise = mal_promise_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]));
    mal_promise_note_direct_async_result();
    return mal_value_from_promise_object(promise);
}

void mal_vm_op_async_complete_compiled(
    MalVm *vm, MalAsyncFunctionState *state, MalValue promise, bool is_reject, MalValue value
) {
    if (state != nullptr) {
        MalValue roots[] = {mal_value_from_heap(&state->header), value};
        MalRootSpan root_span;
        mal_gc_root(&root_span, roots, 2);
        state->activation.state = MAL_GENERATOR_COMPLETED;
        mal_async_function_release_frame(vm, state);
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
        if (is_reject) {
            mal_async_function_settle_throw(vm, state, value);
        } else {
            mal_async_function_settle_return(vm, state, value);
        }
        mal_gc_unroot(&root_span);
        return;
    }
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    mal_promise_settle_direct(
        vm, promise, vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], is_reject, value);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
}

MalAsyncFunctionState *mal_vm_op_async_suspend_compiled(
    MalVm *vm, MalValue callee, i32 function_index, MalValue this_value, MalEnv *env,
    i32 register_count, const u32 *trace_mask, const MalValue *arguments, i32 argument_count,
    bool retain_arguments, MalValue promise_value) {
    MalValue *owned_arguments = mal_compiled_coroutine_arguments(
        vm, arguments, argument_count, retain_arguments
    );
    MalRootSpan promise_root;
    mal_gc_root(&promise_root, &promise_value, 1);

    MalAsyncFunctionState *state = mal_async_function_state_new(vm);
    state->activation.promise = promise_value;
    state->activation.state = MAL_GENERATOR_EXECUTING;
    // Link the result promise back to this async state for async stack stitching.
    MalPromiseObject *promise = mal_value_to_promise_object(promise_value);
    promise->async_owner = state;
    mal_gc_remember_if_old(&promise->object.header);

    MalValue *registers;
    if (register_count <= 2) {
        registers = state->registers;
        for (i32 i = 0; i < register_count; i++) registers[i] = mal_value_new_undefined();
    } else {
        registers = mal_vm_alloc_coroutine_buffer(vm, register_count);
    }

    state->activation.frame.vm = vm;
    state->activation.frame.function_index = function_index;
    state->activation.frame.function = mal_vm_function(vm, function_index);
    state->activation.frame.registers = registers;
    state->activation.frame.compiled_register_count = register_count;
    state->activation.frame.compiled_suspend_position_entry = 0;
    state->activation.frame.is_compiled = true;
    state->activation.frame.arguments = owned_arguments;
    mal_async_function_note_owned_storage(state);
    state->activation.frame.argument_count = state->activation.frame.function->needs_arguments
        ? argument_count
        : 0;
    state->activation.frame.stack_base = -1;
    state->activation.frame.this_value = this_value;
    state->activation.frame.compiled_trace_mask = trace_mask;
    state->activation.frame.callee = callee;
    state->activation.frame.async_function = state;
    state->activation.frame.env = env;
    state->activation.frame.is_construct = false;
    state->activation.frame.new_target = mal_value_new_undefined();
    state->activation.frame.instruction_pointer = -1; // set at each await
    state->activation.frame.gc_safepoint_ip = -1;
#if MAL_REALMS
    state->activation.frame.realm = vm->current_realm;
#endif

    mal_gc_remember_if_old(&state->header);

    mal_gc_unroot(&promise_root);
    return state;
}

void mal_vm_op_await_compiled(
    MalVm *vm, MalHeapHeader *state, MalValue awaited, i32 value_dst, i32 mode_dst,
    i32 resume_ip, i32 suspend_position_entry, MalEnv *env) {
    MalValue roots[] = {mal_value_from_heap(state), awaited};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    MalCoroutineActivation *activation = mal_coroutine_activation(state);
    activation->resume_value_register = value_dst;
    activation->resume_mode_register = mode_dst;
    activation->state = MAL_GENERATOR_SUSPENDED_YIELD;
    activation->frame.instruction_pointer = resume_ip;
    activation->frame.compiled_suspend_position_entry = suspend_position_entry + 1;
    // SATB: frame.env is a traced heap field being overwritten; shade the previous env.
    if (activation->frame.env != nullptr) {
        mal_gc_write_barrier_env(activation->frame.env);
    }
    activation->frame.env = env;
    mal_gc_remember_if_old(state);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    // Hook the settlement continuation; when the awaited value settles a microtask
    // resumes this state. (If PromiseResolve throws, this resumes synchronously with
    // a throw — a nested resume of the same compiled function, which then returns.)
    mal_async_function_await(vm, state, awaited);
    mal_gc_unroot(&root_span);
}

void mal_vm_op_await_bound_compiled(
    MalVm *vm, MalHeapHeader *state, i32 value_dst, i32 mode_dst, i32 resume_ip,
    i32 suspend_position_entry, MalEnv *env) {
    // The suspension half of mal_vm_op_await_compiled. Keep the two in step; a
    // shared helper changed how LTO inlined the await into the hot op.
    MalCoroutineActivation *activation = mal_coroutine_activation(state);
    activation->resume_value_register = value_dst;
    activation->resume_mode_register = mode_dst;
    activation->state = MAL_GENERATOR_SUSPENDED_YIELD;
    activation->frame.instruction_pointer = resume_ip;
    activation->frame.compiled_suspend_position_entry = suspend_position_entry + 1;
    if (activation->frame.env != nullptr) {
        mal_gc_write_barrier_env(activation->frame.env);
    }
    activation->frame.env = env;
    mal_gc_remember_if_old(state);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
}

MalCompletion mal_builtin_sort_numeric(
    MalVm *vm, bool copy, bool via_call, i32 function_index,
    MalNumericSortComparator comparator, MalNumericSortKernel kernel,
    MalRecordSortKernel record_kernel,
    MalString *const *field_keys, u32 field_count, MalValue callee,
    MalValue receiver, const MalValue *args, i32 arg_count
) {
    MalNativeFunctionCallback expected = mal_value_is_native_function_object(callee)
        ? mal_native_function_object_callback(mal_value_to_native_function_object(callee)) : nullptr;
    if (arg_count != (via_call ? 2 : 1))
        return mal_vm_call_cached_checked(vm, callee, receiver, args, arg_count);
    MalValue sort_callee = via_call ? receiver : callee;
    MalValue sort_receiver = via_call ? args[0] : receiver;
    MalValue callback = args[via_call ? 1 : 0];
    MalNativeFunctionCallback sort = mal_value_is_native_function_object(sort_callee)
        ? mal_native_function_object_callback(mal_value_to_native_function_object(sort_callee)) : nullptr;
    bool array_sort = sort == (copy ? mal_builtin_array_to_sorted : mal_builtin_array_sort);
    bool typed_sort = sort == (copy ? mal_builtin_typed_array_to_sorted : mal_builtin_typed_array_sort);
    bool numeric = comparator != nullptr && field_count == 0 && field_keys == nullptr;
    bool records = comparator == nullptr && (kernel != nullptr || record_kernel != nullptr) &&
        field_keys != nullptr && field_count > 0 && field_count <= 4 && array_sort;
    bool admitted = (numeric || records) && function_index >= 0 &&
        function_index < vm->runtime_image->function_count &&
        (!via_call || expected == mal_builtin_function_prototype_call) &&
        ((array_sort && mal_value_is_array_object(sort_receiver)) ||
         (typed_sort && mal_value_is_typed_array_object(sort_receiver))) &&
        mal_value_is_function_object(callback) &&
        mal_function_object_function_index(mal_value_to_function_object(callback)) == function_index;
#if MAL_REALMS
    admitted = admitted && mal_vm_callee_realm(vm, callee) == vm->current_realm &&
        mal_vm_callee_realm(vm, sort_callee) == vm->current_realm;
#endif
    if (!admitted) return mal_vm_call_cached_checked(vm, callee, receiver, args, arg_count);
    MalExactScriptCall exact = {
        .previous = vm->exact_script_call,
        .callee = callback,
        .function_index = function_index,
        .numeric_sort_comparator = comparator,
        .numeric_sort_kernel = kernel,
        .record_sort_kernel = record_kernel,
        .numeric_sort_keys = field_keys,
        .numeric_sort_key_count = field_count,
        .env = mal_value_to_function_object(callback)->creation_env,
    };
    vm->exact_script_call = &exact;
    MalCompletion completion = mal_vm_call_exact_native(vm, expected, callee, receiver, args, arg_count);
    vm->exact_script_call = exact.previous;
    return completion;
}

bool mal_vm_iterator_try_string_cursor_step_full(
    MalVm *vm, MalIteratorObject *iterator, MalValue *value_out, bool *done_out
) {
    if (iterator->done) {
        *value_out = MAL_VALUE_UNDEFINED;
        *done_out = true;
        return true;
    }
    MalString *string = mal_value_to_string(iterator->target);
    MalStringCursor *cursor = iterator->string_cursor;
    if (iterator->index >= string->length) {
        if (cursor != nullptr) return false;
        iterator->done = true;
        *value_out = MAL_VALUE_UNDEFINED;
        *done_out = true;
        return true;
    }
    c16 unit;
    if (cursor != nullptr) {
        MalStringIterator *frontier = cursor->iterator;
        if (frontier == nullptr) return false;
        if (cursor->local >= frontier->current.length) {
            // Enter only a flat leaf whose first unit hits: popping it pushes nothing, so
            // hits stay allocation-free and misses leave the frontier untouched.
            if (frontier->count == 0) return false;
            const MalStringIteratorPart *next = &frontier->stack[frontier->count - 1];
            if (next->string->storage >= MAL_STRING_STORAGE_DEPENDENT) return false;
            c16 first = mal_string_flat_code_unit_at(next->string, next->offset);
            if (mal_utf16_is_lead_surrogate(first) || mal_vm_cached_code_unit(vm, first) == nullptr) return false;
            MalStringSegment segment;
            if (!mal_string_cursor_segment(cursor, &segment)) return false;
        }
        MalStringIteratorPart *part = &frontier->current;
        unit = mal_string_flat_code_unit_at(part->string, part->offset + cursor->local);
    } else {
        if (string->storage == MAL_STRING_STORAGE_CONS) return false;
        unit = mal_string_code_unit_at(string, (usize) iterator->index);
    }
    if (mal_utf16_is_lead_surrogate(unit)) return false;
    MalString *character = mal_vm_cached_code_unit(vm, unit);
    if (character == nullptr) return false;
    iterator->index++;
    if (cursor != nullptr) {
        cursor->local++;
        cursor->position++;
    }
    *value_out = mal_value_from_string(character);
    *done_out = false;
    return true;
}
