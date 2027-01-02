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
#include "date_object.h"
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
#include "error_text.h"
#include "function_object.h"
#include "gc.h"
#include "generator_object.h"
#include "intrinsics.h"
#include "layout.h"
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
static bool mal_ic_chain_object_admits(const MalObject *object, MalKey key);
static bool mal_vm_key_is_legacy_function_property(MalKey key);
static void mal_ic_detach_prototype_cache(MalInlineCache *ic);
static MalStubAnswer mal_vm_plain_chain_answer(
    const MalObject *object, MalKey key, bool allow_functions);

// Diagnostic counter for the isolate on the current mutator thread.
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

static MalString *mal_vm_concat_mixed_parts(MalVm *vm, MalValue *parts, i32 count) {
    usize length = 0;
    bool integers = false, converted = false;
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
        MalString *flat = mal_ops_try_concat_text_parts(&vm->heap, parts, count, true);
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
    bool built = mal_string_new_template_parts_checked(&vm->heap, strings, (usize) count, &result);
    return built ? result : nullptr;
}

// Keeps the rooted copy of the operands, which conversions replace, off the short case's frame.
static __attribute__((noinline)) MalValue mal_vm_concat_strings_rooted(
    MalVm *vm, const MalValue *operands, i32 count
) {
    MalString *result = nullptr;
    MalValue parts[MAL_STRING_CONCAT_MAX_INPUTS];
    memcpy(parts, operands, (usize) count * sizeof(*parts));
    MalRootSpan span;
    mal_gc_root(&span, parts, count);
    MalString *strings[MAL_STRING_CONCAT_MAX_INPUTS];
    for (i32 i = 0; i < count; i++) {
        if (mal_value_is_string(parts[i])) {
            strings[i] = mal_value_to_string(parts[i]);
            continue;
        }
        result = mal_vm_concat_mixed_parts(vm, parts, count);
        if (result == nullptr) goto overflow;
        break;
    }
    if (result == nullptr) {
        bool built = mal_string_new_template_parts_checked(&vm->heap, strings, (usize) count, &result);
        if (!built) goto overflow;
    }
    mal_gc_unroot(&span);
    return mal_value_from_string(result);
overflow:
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    mal_gc_unroot(&span);
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_vm_concat_strings(MalVm *vm, const MalValue *operands, i32 count) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (count < 2 || count > MAL_STRING_CONCAT_MAX_INPUTS || operands == nullptr) abort();
    // Allocation runs no collection, so a result that takes one copy needs no roots.
    MalString *flat = mal_ops_try_concat_text_parts(&vm->heap, operands, count, true);
    if (flat != nullptr) return mal_value_from_string(flat);
    return mal_vm_concat_strings_rooted(vm, operands, count);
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
    if (string->array_index_impossible) return false;
    if (mal_vm_string_index_units_inline(string)) {
        if (mal_vm_string_parse_inline_index(string, index_out)) return true;
        string->array_index_impossible = true;
        return false;
    }
    return mal_vm_string_parse_array_index(string, index_out);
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

/** Resolve an image string through the isolate's mutable header and atom store. */
static MalString *mal_vm_string_constant_atom(MalVm *vm, const MalString *string, bool atomize) {
    if (string->header.storage != MAL_HEAP_STORAGE_IMMORTAL) return nullptr;
    i32 index = mal_vm_string_table_index(string, vm->string_constant_cells,
        vm->program_image->string_constant_count);
    if (index < 0) return nullptr;
    MalString *atom = vm->string_constant_atoms[index];
    if (atom == nullptr) {
        MalString *cell = mal_vm_string_constant(vm, index);
        atom = atomize ? mal_property_atomize_string(vm, cell) : mal_atom_store_find(&vm->atoms, cell);
        vm->string_constant_atoms[index] = atom;
    }
    if (atom != nullptr) MAL_PERF_COUNT(property_constant_atom_hits);
    return atom;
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

static inline usize mal_vm_atom_memo_slot(const MalVm *vm, const MalString *string) {
    uptr address = (uptr) string;
    address ^= address >> MAL_KEY_ATOM_SHIFT;
    return (address >> MAL_KEY_ATOM_SHIFT) % countof(vm->key_atom_cache);
}

static inline MalString *mal_vm_memoized_atom(const MalVm *vm, const MalString *string) {
    const usize slot = mal_vm_atom_memo_slot(vm, string);
    return vm->key_atom_cache[slot].string == string &&
        vm->key_atom_cache[slot].heap_epoch == vm->heap.epoch
        ? vm->key_atom_cache[slot].atom : nullptr;
}

/** The text of a short name, as a row of `name_atoms` has it. */
static inline struct MalNameAtom mal_vm_name_atom_text(const MalString *string) {
    const usize length = string->length;
    struct MalNameAtom text = {.length = length};
    memcpy(&text.first, string->inline_latin1_units, sizeof text.first);
    if (length > sizeof text.first)
        memcpy(&text.last, string->inline_latin1_units + length - sizeof text.last, sizeof text.last);
    // What the cell has behind the text says nothing.
    else if (length < sizeof text.first) text.first &= ((u64) 1 << (8 * length)) - 1;
    return text;
}

static inline usize mal_vm_name_atom_row(const struct MalNameAtom *text) {
    static_assert((MAL_NAME_ATOM_ROWS & (MAL_NAME_ATOM_ROWS - 1)) == 0);
    const u64 mixed = (text->first ^ (text->last << 31 | text->last >> 33) ^ text->length) * 0x9e3779b97f4a7c15u;
    return (usize) (mixed >> 32) & (MAL_NAME_ATOM_ROWS - 1);
}

/** The atom for a name that is none itself, or `string` for a query when there is none. */
static MalString *mal_vm_resolve_name(MalVm *vm, MalString *string, bool atomize) {
    MalString *atom = mal_vm_string_constant_atom(vm, string, atomize);
    if (atom != nullptr) return atom;
    if (!mal_string_is_short_cell(string))
        return atomize ? mal_property_atomize_string(vm, string) : mal_property_query_string(vm, string);
    struct MalNameAtom text = mal_vm_name_atom_text(string);
    struct MalNameAtom *row = &vm->name_atoms[mal_vm_name_atom_row(&text)];
    if (row->first == text.first && row->last == text.last && row->length == text.length && row->atom != nullptr)
        return row->atom;
    atom = atomize ? mal_property_atomize_string(vm, string) : mal_property_query_string(vm, string);
    if (atom->property_atom) {
        text.atom = atom;
        *row = text;
    }
    return atom;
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
    MalString *atom = string;
    if (!string->property_atom) {
        const usize slot = mal_vm_atom_memo_slot(vm, string);
        const bool same_string = vm->key_atom_cache[slot].string == string &&
            vm->key_atom_cache[slot].heap_epoch == vm->heap.epoch;
        if (same_string && vm->key_atom_cache[slot].atom != nullptr) {
            atom = vm->key_atom_cache[slot].atom;
        } else if (atomize || !same_string || vm->key_atom_cache[slot].atom_count != vm->atoms.size) {
            atom = mal_vm_resolve_name(vm, string, atomize);
            // An interned atom is retained. A query without one is reusable only
            // until the atom store grows. Defining a new property still interns it.
            vm->key_atom_cache[slot].string = string;
            vm->key_atom_cache[slot].atom = atom->property_atom ? atom : nullptr;
            vm->key_atom_cache[slot].heap_epoch = vm->heap.epoch;
            vm->key_atom_cache[slot].atom_count = vm->atoms.size;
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
    // Only strings that are no index get into the memo.
    MalString *atom = mal_vm_memoized_atom(vm, string);
    if (atom != nullptr) {
        *key_out = (MalKey) {.kind = MAL_KEY_STRING, .value = mal_value_from_string(atom)};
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
    usize count = exotic_count + mal_object_shape(object)->inline_count;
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

bool mal_vm_note_export(MalValue receiver, MalValue key, MalInlineCache *ic) {
    MalModuleNamespaceObject *ns = mal_value_to_module_namespace_object(receiver);
    if (ns->deferred) return false;
    i32 index = mal_module_namespace_export_for_key(ns, mal_key_from_value(key));
    if (index < 0) return false;
    // A hit compares the interned name of the site by its address.
    mal_gc_write_barrier(mal_value_from_string(ns->exports[index].name));
    ns->exports[index].name = mal_value_to_string(key);
    mal_gc_card(&ns->object.header, key);
    mal_object_unregister_prototype_cache(ic);
    *ic = (MalInlineCache) {
        .key = key,
        .export_index = (u32) index,
        .slot = MAL_IC_VALUE_SLOT,
        .mode = MAL_IC_MODE_EXPORT,
    };
    return true;
}

static void mal_vm_throw_uninitialized(MalVm *vm, MalString *name) {
    MalValue printed = mal_value_from_string(name);
    mal_error_throw_words(
        vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, "Cannot access '%1' before initialization", printed, printed);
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
                mal_vm_throw_uninitialized(vm, ns->exports[export_index].name);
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
            .flags = (array->length_writable || array->length_shown_writable
                          ? MAL_PROPERTY_WRITABLE : MAL_PROPERTY_NONE) |
                (array->object.primordial_locked ? MAL_PROPERTY_PRIMORDIAL : MAL_PROPERTY_NONE),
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
        desc_out->flags = mal_property_flags_shown(desc_out->flags);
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
        if (!mal_object_has_public_overflow(object)) capacity += mal_object_shape(object)->inline_count;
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

// An object a derived constructor returns in place of its instance only changes the
// bounded reservation.
void mal_vm_construct_learn_receiver_slow(
    MalConstructSlack *slack, MalValue receiver, MalValue result
) {
    if ((!mal_value_is_empty(receiver) && result != receiver) ||
        !mal_value_is_heap_type(result, MAL_HEAP_OBJECT)) {
        return;
    }
    slack->window--;
    const MalObject *object = mal_value_to_object(result);
    u32 count = mal_object_shape(object)->slot_end;
    if (count > MAL_CONSTRUCT_SLACK_MAX_SLOTS) {
        if (slack->slots < MAL_CONSTRUCT_SLACK_MAX_SLOTS) slack->slots = MAL_CONSTRUCT_SLACK_MAX_SLOTS;
        return;
    }
    if (count > slack->slots) slack->slots = (u8) count;
}

MalValue mal_vm_create_first_construct_receiver(MalVm *vm, MalValue new_target, u8 slots) {
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) return MAL_VALUE_UNDEFINED;
    MalFunctionObject *constructor = mal_value_to_function_object(new_target);
    MalConstructRoom *place = &vm->construct_rooms[(u32) constructor->function_index % MAL_CONSTRUCT_ROOMS];
    if (place->closure != constructor) {
        const bool known = place->closure != nullptr && place->function_index == constructor->function_index;
        const i32 closures = known ? place->closures + 1 : 1;
        if (closures <= MAL_CONSTRUCT_ROOM_CLOSURES)
            *place = (MalConstructRoom) {
                .closure = constructor, .function_index = constructor->function_index, .closures = closures};
    }
    MalLiteralRoom *room = &place->room;
    if (place->closure == constructor) {
        place->prototype = prototype;
        if (room->slots > slots) {
            slots = room->slots;
            constructor->construct_slack.slots = slots;
        }
    }
    const u32 capacity = slots + MAL_CONSTRUCT_FIRST_MORE_SLOTS;
    MalObject *object = place->closure == constructor && room->made < MAL_LITERAL_FIRST_OBJECTS &&
            capacity <= MAL_SHAPE_ORDINARY_SLOTS
        ? mal_object_try_new_first(&vm->heap, prototype, nullptr, nullptr, 0, slots, (u8) capacity, room)
        : mal_object_try_new_reserved(&vm->heap, prototype, slots);
    if (object == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    return mal_value_from_ordinary_object(object);
}

MalValue mal_vm_create_base_construct_receiver_slow(
    MalVm *vm, MalValue new_target, u8 capacity
) {
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
        return MAL_VALUE_UNDEFINED;
    }
    return mal_value_from_ordinary_object(mal_object_new_reserved(&vm->heap, prototype, capacity));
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

MalValue mal_vm_op_create_module_namespace(MalVm *vm) {
    return mal_value_from_module_namespace_object(
        mal_module_namespace_object_new(&vm->heap, nullptr, 0));
}

void mal_vm_freeze_template_object(MalVm *vm, MalArrayObject *cooked, MalArrayObject *raw) {
    mal_object_set_integrity_level(&raw->object, true);
    // Keep `raw` in the shape so this read still uses the array's fast paths.
    MalKey raw_key = mal_intrinsic_string_key(vm, "raw");
    mal_object_append_shaped_field(
        &cooked->object,
        mal_shape_add_property(mal_object_shape(&cooked->object), raw_key, (u8) MAL_PROPERTY_NONE),
        mal_value_from_array_object(raw));
    mal_object_set_integrity_level(&cooked->object, true);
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
    if (!mal_vm_set_property(vm, object, key, value, object) && strict) {
        mal_error_throw_refused(vm, object, key, MAL_REFUSED_SET);
    }
}

// Resolve a sorted unique selection in one traversal. No allocation or safepoint.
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
    return row;
}

MalValue mal_vm_op_create_function(MalVm *vm, i32 function_index, MalEnv *creation_env) {
    MalClosureMetadata *metadata = mal_vm_closure_metadata_row(vm, function_index);
    MalFunctionObject *function;
    if (__builtin_expect(metadata == nullptr, 0)) {
        const MalFunction *definition = mal_vm_function(vm, function_index);
        metadata = mal_vm_init_closure_metadata(vm, function_index, definition);
        function = mal_function_object_new(&vm->heap, vm->closure_metadata_shape, function_index, metadata);
    } else {
        MalHeapHeader *cell = mal_heap_cell_take_class(
            &vm->heap, mal_heap_size_class(sizeof(MalFunctionObject)), MAL_HEAP_FUNCTION_OBJECT, false);
        function = cell != nullptr
            ? mal_function_object_init(
                &vm->heap, (MalFunctionObject *) cell, vm->closure_metadata_shape, function_index, metadata)
            : mal_function_object_new(&vm->heap, vm->closure_metadata_shape, function_index, metadata);
    }
    function->construct_slack.slots = mal_vm_function(vm, function_index)->constructor_slot_reserve;
    function->creation_env = creation_env;
#if !MAL_REALMS
    MalCompiledFunction entry = (u32) function_index < (u32) vm->function_capacity
        ? vm->call_entries[function_index] : nullptr;
    function->negated_call_entry = entry != nullptr ? -(uptr) entry : mal_shared_call_entries.unresolved;
#endif
    return mal_value_from_function_object(function);
}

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

MalPropertyStubEntry *mal_vm_property_stub_cache(MalVm *vm) {
    if (vm->property_stub == nullptr) {
        vm->property_stub = calloc(
            (usize) MAL_STUB_CACHE_SIZE, sizeof(MalPropertyStubEntry));
    }
    return vm->property_stub;
}

MAL_RARELY_RUN void mal_vm_stub_fill_own(
    MalPropertyStubEntry *row, const MalShape *shape, MalValue key, const MalShapeProp *prop
) {
    *row = (MalPropertyStubEntry) {
        .shape = shape, .key = key, .slot = prop->slot, .attrs = prop->attrs,
        .storable = mal_vm_can_overwrite_data(prop->attrs) && !prop->typed,
    };
}

/** Tells the shared stub where objects of `shape` hold the stable name `key`. */
static void mal_vm_stub_note_own(
    MalVm *vm, const MalShape *shape, MalValue key, const MalShapeProp *prop
) {
    mal_vm_stub_fill_own(&mal_vm_property_stub_cache(vm)[mal_stub_hash(shape, key)], shape, key, prop);
}

MalInlineCache *mal_vm_inherited_property_stub_cache(MalVm *vm) {
    if (vm->inherited_property_stub == nullptr) {
        vm->inherited_property_stub = calloc(
            (usize) MAL_INHERITED_STUB_CACHE_ROW_COUNT, sizeof(MalInlineCache));
        if (vm->inherited_property_stub == nullptr) return nullptr;
    }
    return vm->inherited_property_stub;
}

/** Notes that `key`, which a row may know by its address, is on nothing from `start` up, if that is so. */
static void mal_vm_note_missing_from(MalVm *vm, const MalObject *start, MalValue key, MalKey query) {
    if (!mal_vm_epoch_row_fillable(vm->semantic_epochs.watched_objects)) return;
    // Any later change to a watched object, including a reparent, advances the epoch the row
    // records. Function.prototype isn't watched, since a program that replaces one of its methods
    // would then lose every quick path that relies on the methods of watched objects.
    const MalObject *functions = nullptr;
    for (const MalObject *prototype = start; prototype != nullptr; prototype = mal_object_prototype(prototype)) {
        if (!prototype->watched_method_proto) {
            if (!mal_vm_is_intrinsic(vm, prototype, MAL_INTRINSIC_FUNCTION_PROTOTYPE)) return;
            functions = prototype;
        }
        if (mal_object_get_own(prototype, query).present) return;
    }
    if (vm->builtin_missing_rows == nullptr) {
        vm->builtin_missing_rows =
            calloc(MAL_BUILTIN_MISSING_ROW_COUNT, sizeof(MalBuiltinMissingRow));
        if (vm->builtin_missing_rows == nullptr) return;
    }
    MalBuiltinMissingRow *row = &vm->builtin_missing_rows[mal_vm_builtin_missing_hash(start, key)];
    mal_object_unwatch_own_data(&row->key);
    *row = (MalBuiltinMissingRow) {
        .key = key, .prototype = start, .watched_epoch = (u32) vm->semantic_epochs.watched_objects,
    };
    // A change to Function.prototype takes the key out of the row instead.
    if (functions != nullptr) mal_object_watch_own_data((MalObject *) functions, &row->key);
}

void mal_vm_builtin_chain_note_missing(MalVm *vm, MalValue receiver, MalValue key) {
    const i32 slot = mal_vm_builtin_chain_slot(vm, receiver);
    if (slot < 0) return;
    MalKey query;
    if (slot == MAL_INTRINSIC_ARRAY_PROTOTYPE && mal_value_is_int32(key) && mal_value_to_i32(key) < 0) {
        // A negative integer names an ordinary array property. The indexed
        // protector cannot rule out this property on the array's prototype.
        if (!mal_vm_to_property_query(vm, key, &query)) return;
    } else if (mal_value_is_symbol(key)) {
        const MalSymbol *symbol = mal_value_to_symbol(key);
        if (!mal_symbol_stays(symbol)) return;
        query = mal_key_from_value(key);
    } else {
        if (!mal_ic_key_is_stable_string(key)) return;
        query = (MalKey) {.kind = MAL_KEY_STRING, .value = key};
        // What a receiver has of its own, whatever its prototypes lack.
        const bool counted = slot == MAL_INTRINSIC_STRING_PROTOTYPE || slot == MAL_INTRINSIC_ARRAY_PROTOTYPE;
        if ((counted && mal_array_key_is_length(query)) ||
            (slot == MAL_INTRINSIC_REGEXP_PROTOTYPE &&
                mal_string_equals_ascii(mal_value_to_string(key), "lastIndex")) ||
            mal_vm_string_is_canonical_numeric_index(vm, mal_value_to_string(key))) return;
    }
    mal_vm_note_missing_from(vm, mal_value_to_object(vm->intrinsics[slot]), key, query);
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
            mal_object_shape(object), mal_object_prototype(object), key)];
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
    const MalPropertyStubEntry *e = &cache[mal_stub_hash(mal_object_shape(object), key_value)];
    return e->shape == mal_object_shape(object) && e->key == key_value ? e : nullptr;
}

static __attribute__((noinline)) MalValue mal_vm_load_stub_adopt(
    MalInlineCache *ic, const MalObject *object, MalValue key_value, u32 slot
) {
    mal_vm_record_own_slot(ic, mal_object_shape(object), key_value, slot);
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
    if ((mal_ic_key_is_stable_string(key_value) || mal_value_is_symbol(key_value)) &&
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

static MalValue mal_vm_load_unretained_symbol(
    MalVm *vm, MalValue receiver, MalValue key, const MalSymbol *symbol, MalInlineCache *ic
) {
    const MalObject *object = mal_vm_as_object(receiver);
    if (object == nullptr || object->is_arguments || mal_object_has_public_overflow(object))
        return mal_vm_op_load_property(vm, receiver, key);

    const u64 chain_epoch = vm->isolate->prototype_chain_epoch;
    if (ic->mode == MAL_IC_MODE_WEAK_SYMBOL_MISSING && ic->key == key &&
        ic->obj == mal_object_prototype(object) && ic->watched_epoch == vm->heap.epoch &&
        ic->weak_symbol_chain_epoch == chain_epoch) {
        MAL_PERF_COUNT(ic_load_missing_hits);
        return MAL_VALUE_UNDEFINED;
    }

    MalValue result = mal_vm_op_load_property(vm, receiver, key);
    // A symbol that has never been admitted to a shape needs only a prototype
    // proof. The generic read can invoke a getter that admits it in the meantime.
    if (mal_value_is_undefined(result) && vm->completion.kind != MAL_COMPLETION_THROW &&
        !symbol->shape_resident && vm->isolate->prototype_chain_epoch != 0 &&
        mal_vm_plain_chain_answer(object, mal_key_from_value(key), false) == MAL_STUB_ABSENT) {
        mal_ic_detach_prototype_cache(ic);
        *ic = (MalInlineCache) {
            .key = key,
            .obj = mal_object_prototype(object),
            .watched_epoch = vm->heap.epoch,
            .weak_symbol_chain_epoch = vm->isolate->prototype_chain_epoch,
            .mode = MAL_IC_MODE_WEAK_SYMBOL_MISSING,
        };
    }
    return result;
}

static __attribute__((noinline)) MalValue mal_vm_load_retained_symbol_slow(
    MalVm *vm, MalValue receiver, MalValue key, MalInlineCache *ic
) {
    const MalObject *object = mal_vm_as_own_slot_object(receiver);
    if (object != nullptr && vm->property_stub != nullptr) {
        const MalPropertyStubEntry *row = &vm->property_stub[mal_stub_hash(mal_object_shape(object), key)];
        if (row->shape == mal_object_shape(object) && row->key == key) {
            MAL_PERF_COUNT(ic_load_mega_hits);
            return mal_object_field_load_shaped(object, row->slot);
        }
        if (mal_vm_stub_answer(vm, object, key, row) == MAL_STUB_ABSENT) {
            return MAL_VALUE_UNDEFINED;
        }
    }
    if (mal_vm_builtin_chain_missing(vm, receiver, key)) return MAL_VALUE_UNDEFINED;
    MalValue result = mal_vm_op_load_property_ic(vm, receiver, key, ic);
    if (mal_value_is_undefined(result) && vm->completion.kind != MAL_COMPLETION_THROW) {
        if (object != nullptr) mal_vm_stub_note(vm, object, key);
        mal_vm_builtin_chain_note_missing(vm, receiver, key);
    }
    return result;
}

MalValue mal_vm_load_symbol_property(
    MalVm *vm, MalValue receiver, MalValue key, MalInlineCache *ic
) {
    const MalSymbol *symbol = mal_value_to_symbol(key);
    if (!mal_symbol_stays(symbol) && !symbol->is_private)
        return mal_vm_load_unretained_symbol(vm, receiver, key, symbol, ic);
    // A repeat site can use the same guarded rows as a named read. The stub
    // remains the next probe for sites that alternate between retained keys.
    if (ic->key == key) {
        MalValue out;
        if (ic->mode == MAL_IC_MODE_INHERITED_VALUE) {
            if (mal_vm_inherited_value_row_try_load(vm, receiver, ic, &out)) return out;
        } else if (mal_vm_property_try_load(vm, receiver, key, ic, &out)) {
            return out;
        }
    }
    return mal_vm_load_retained_symbol_slow(vm, receiver, key, ic);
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
        mal_value_is_string(key_value)) {
        if (!mal_ic_key_is_stable_string(key_value)) {
            const MalString *string = mal_value_to_string(key_value);
            MalString *atom = string->array_index_impossible ? mal_vm_memoized_atom(vm, string) : nullptr;
            if (atom == nullptr) return mal_vm_indexed_load_keyed_full(vm, object_value, key_value, ic);
            key_value = mal_value_from_string(atom);
        }
        const MalObject *object = (const MalObject *) mal_value_to_heap(object_value);
        const MalPropertyStubEntry *e =
            mal_vm_load_stub_probe(vm->property_stub, object, key_value, ic);
        if (e != nullptr) return mal_vm_load_stub_hit(ic, object, key_value, e);
    } else if (mal_value_is_symbol(key_value)) {
        return mal_vm_load_symbol_property(vm, object_value, key_value, ic);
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
    if (mal_ic_adds_field(ic) && mal_object_has_plain_shape(object, ic->shape) &&
        object->extensible &&
        mal_ic_transition_serves(ic, mal_object_prototype(object))) {
        MalShape *child = (MalShape *) ic->poly_shape[0];
        if (child->slot_end <= object->slot_capacity &&
            !mal_heap_mark_is_old(mal_heap_mark_load(&object->header))) {
            ((MalValue *) mal_object_fields_nonempty(object))[ic->slot] = value;
            mal_object_set_shape(object, child);
            if (ic->mode == MAL_IC_MODE_TYPED_TRANSITION) mal_object_check_type(object, ic->slot, value);
            MAL_PERF_COUNT(ic_store_transition_hits);
            return true;
        }
        MAL_TAIL_RETURN mal_vm_object_store_transition_append(object, value, ic);
    }
    MAL_TAIL_RETURN mal_vm_object_try_store_static_rows(object, value, ic);
}

void mal_vm_object_store_hit_marking(MalObject *object, MalValue *field, MalValue value) {
    mal_gc_satb_record(*field);
    *field = value;
    mal_gc_card(&object->header, value);
}

void mal_vm_object_store_hit_card(MalObject *object, MalValue value) {
    if (object->header.dirty != MAL_REMEMBERED_FULL &&
        !mal_heap_mark_is_old(mal_heap_mark_load(mal_value_to_heap(value)))) {
        mal_gc_remember(&object->header);
    }
}

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_rows(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
);

static inline bool mal_vm_builtin_extent_row_holds(
    const MalObject *object, const MalInlineCache *ic
) {
    return mal_object_shape(object) == ic->shape && !mal_object_has_public_overflow(object) &&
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
    MAL_TAIL_RETURN mal_vm_property_try_load_static_missing_fallback(
        vm, receiver, object, ic);
}

static __attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_missing(
    MalVm *vm, MalValue receiver, const MalObject *object, MalInlineCache *ic
) {
    // The epoch is isolate-local, and reading it calls out. A call here would make every
    // entry save and restore the registers preserve_most keeps, so only rows that need
    // the epoch continue to a tier of their own.
    if (object == nullptr && ic->receiver_type == MAL_IC_MISSING_TRACKED_RECEIVER &&
        mal_value_is_object(receiver)) {
        object = mal_value_to_object(receiver);
    }
    if (object != nullptr && mal_vm_missing_row_matches(object, ic)) {
        if (mal_vm_missing_row_needs_epoch(ic)) {
            MAL_TAIL_RETURN mal_vm_property_try_load_static_missing_epoch(
                vm, receiver, object, ic);
        }
        MAL_PERF_COUNT(ic_load_missing_hits);
        return (MalStaticPropertyProbeResult) {.hit = true, .value = MAL_VALUE_UNDEFINED};
    }
    MAL_TAIL_RETURN mal_vm_property_try_load_static_missing_fallback(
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
    if (mal_object_shape(callable) == ic->shape) {
        mal_perf_ic_load_mono_hit();
        MAL_PERF_COUNT(ic_load_callable_shape_hits);
        return (MalStaticPropertyProbeResult) {
            .hit = true, .value = mal_object_field_load_shaped(callable, ic->slot)};
    }
    if (mal_vm_object_try_load_slot_key(callable, ic, &value)) {
        MAL_PERF_COUNT(ic_load_callable_shape_hits);
        return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
    }
    MAL_TAIL_RETURN mal_vm_property_try_load_static_rows(vm, receiver, object, ic);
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
            MalString *atom = mal_vm_string_constant_atom(vm, name, false);
            if (atom != nullptr) key = mal_value_from_string(atom);
        }
        const MalPropertyStubEntry *entry =
            &vm->property_stub[mal_stub_hash(mal_object_shape(object), key)];
        if (entry->shape == mal_object_shape(object) && entry->key == key) {
            MAL_PERF_COUNT(ic_load_mega_hits);
            mal_vm_record_own_slot(ic, mal_object_shape(object), key, entry->slot);
            return (MalStaticPropertyProbeResult) {
                .hit = true, .value = mal_object_field_load(object, entry->slot)};
        }
    }
    MAL_TAIL_RETURN mal_vm_property_try_load_static_rows_full(vm, receiver, object, ic);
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
        MAL_TAIL_RETURN mal_vm_property_try_load_static_megamorphic_full(
            vm, receiver, object, ic);
    }
    const MalPropertyStubEntry *entry = &stub[mal_stub_hash(mal_object_shape(object), key)];
    if (entry->shape != mal_object_shape(object) || entry->key != key) {
        MAL_TAIL_RETURN mal_vm_property_try_load_static_rows_full(vm, receiver, object, ic);
    }
    MAL_PERF_COUNT(ic_load_mega_hits);
    if (ic->shape != mal_object_shape(object)) {
        // The polymorphic rows already missed, so the hit only rotates the two inline
        // rows to keep an alternating pair of shapes inline.
        ic->poly_shape[0] = ic->shape;
        mal_ic_set_poly_slot(ic, 0, slot);
        ic->shape = mal_object_shape(object);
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
        MAL_TAIL_RETURN mal_vm_property_try_load_static_megamorphic(vm, receiver, object, ic);
    }
    if (mode == MAL_IC_MODE_PRIMITIVE_VALUE) {
        MalValue value;
        if (mal_vm_primitive_value_row_try_load(vm, receiver, ic, &value)) {
            return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
        }
        return (MalStaticPropertyProbeResult) {.hit = false};
    }
    if (mode == MAL_IC_MODE_MISSING) {
        MAL_TAIL_RETURN mal_vm_property_try_load_static_missing(vm, receiver, object, ic);
    }
    if (mode == MAL_IC_MODE_OWN_TABLE) {
        MAL_TAIL_RETURN mal_vm_property_try_load_static_own_table(vm, receiver, object, ic);
    }
    if (mode == MAL_IC_MODE_INHERITED_GETTER) {
        MalValue value;
        if (mal_vm_compact_private_getter_try_load(object, ic, &value)) {
            return (MalStaticPropertyProbeResult) {.hit = true, .value = value};
        }
        // A script getter's call belongs to the miss path, outside this noncollecting probe.
        if (!mal_value_is_native_function_object(ic->value) &&
            (ic->poly_count != MAL_IC_ACCESSOR_ROWS ||
             !mal_value_is_native_function_object(mal_ic_accessor_alternate_value(ic)))) {
            return (MalStaticPropertyProbeResult) {.hit = false};
        }
        MAL_TAIL_RETURN mal_vm_property_try_load_static_getter(vm, receiver, object, ic);
    }
    if (mode == MAL_IC_MODE_OWN_GETTER) return (MalStaticPropertyProbeResult) {.hit = false};
    if (mode == MAL_IC_MODE_SHAPE && (receiver & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE) {
        MAL_TAIL_RETURN mal_vm_property_try_load_static_callable(vm, receiver, object, ic);
    }
    MAL_TAIL_RETURN mal_vm_property_try_load_static_rows(vm, receiver, object, ic);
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
        MAL_TAIL_RETURN mal_vm_property_try_load_static_rows(vm, receiver, object, ic);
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
    MAL_TAIL_RETURN mal_vm_property_try_load_static_rows_full(vm, receiver, object, ic);
}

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
            mal_inherited_stub_hash(mal_object_shape(object), prototype, ic->key)];
        if (stub->key == ic->key && stub->mode == MAL_IC_MODE_INHERITED_VALUE &&
            stub->poly_count > 0 && stub->receiver_type == MAL_HEAP_OBJECT &&
            (u8) object->header.type == MAL_HEAP_OBJECT && mal_object_shape(object) == stub->shape &&
            prototype == stub->proto_object[0] && !mal_object_overflow_may_hold(object, ic->key)) {
            mal_perf_ic_load_inherited_hit();
            return (MalStaticPropertyProbeResult) { .hit = true, .value = stub->value };
        }
        const MalInlineCache *second = stub + MAL_INHERITED_STUB_CACHE_SET_COUNT;
        if (second->key == ic->key && second->mode == MAL_IC_MODE_INHERITED_VALUE &&
            second->poly_count > 0 && second->receiver_type == MAL_HEAP_OBJECT &&
            (u8) object->header.type == MAL_HEAP_OBJECT && mal_object_shape(object) == second->shape &&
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
        return (MalStaticPropertyProbeResult) {.hit = true, .value = mal_value_new_undefined()};
    }
    return (MalStaticPropertyProbeResult) {
        .hit = hit,
        .value = hit ? value : mal_value_new_undefined(),
    };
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
        ((mal_object_shape(object)->inline_count != 0 || mal_object_overflow(object) != nullptr) &&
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

// The fixed-capacity value stack keeps the staged arguments at the same address
// even when dispatch re-enters the VM. Restore the caller's stack boundary after
// dispatch so nested calls can reuse the staging space.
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

// `super(a, b)` constructs
// the parent with the derived new.target and BindThisValue-binds the result as
// `this`. `current_this` is the (uninitialized EMPTY) binding; on success *this_out
// receives the bound `this` (which the caller stores back into its this binding and
// the result). Sets vm->completion and returns it on any throw.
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

static bool mal_stub_function_type(MalHeapType type) {
    return type == MAL_HEAP_FUNCTION_OBJECT || type == MAL_HEAP_NATIVE_FUNCTION_OBJECT ||
        type == MAL_HEAP_BOUND_FUNCTION_OBJECT;
}

/** What a receiver without `key` inherits through links with ordinary named-property semantics. */
static MalStubAnswer mal_vm_plain_chain_answer(
    const MalObject *object, MalKey key, bool allow_functions
) {
    if (object->is_arguments || mal_object_has_public_overflow(object)) return MAL_STUB_UNKNOWN;
    MalStubAnswer answer = MAL_STUB_ABSENT;
    for (const MalObject *cursor = mal_object_prototype(object); cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if ((cursor->header.type != MAL_HEAP_OBJECT &&
             !(allow_functions && mal_stub_function_type(cursor->header.type))) ||
            cursor->is_arguments) return MAL_STUB_UNKNOWN;
        if (answer == MAL_STUB_ABSENT && mal_object_get_own(cursor, key).present)
            answer = MAL_STUB_INHERITED;
    }
    return answer;
}

bool mal_vm_plain_objects_lack(const MalObject *object, MalKey key) {
    for (; object != nullptr; object = mal_object_prototype(object))
        if (object->header.type != MAL_HEAP_OBJECT || object->is_arguments ||
            mal_object_get_own(object, key).present) return false;
    return true;
}

__attribute__((noinline)) void mal_vm_stub_note(MalVm *vm, const MalObject *object, MalValue key_value) {
    const bool ordinary = object->header.type == MAL_HEAP_OBJECT;
    const bool function = !ordinary && mal_stub_function_type(object->header.type);
    MalKey key;
    if (mal_value_is_symbol(key_value)) {
        const MalSymbol *symbol = mal_value_to_symbol(key_value);
        if (symbol->is_private || !mal_symbol_stays(symbol) ||
            !mal_vm_has_own_slots(mal_value_from_object((MalObject *) object)))
            return;
        key = mal_key_from_value(key_value);
    } else {
        if ((!ordinary && !function) || !mal_ic_key_is_stable_string(key_value) ||
            !mal_value_to_string(key_value)->property_atom ||
            !mal_vm_string_to_property_key(vm, key_value, &key) || key.value != key_value)
            return;
        // A script function can materialize these properties without a shape match.
        if (function && (mal_vm_key_is_prototype(key) || mal_vm_key_is_legacy_function_property(key)))
            return;
    }
    const MalShape *shape = mal_object_shape(object);
    i32 index = mal_shape_find(shape, key, MAL_SHAPE_FIND_GET_OWN);
    if (index >= 0) {
        if (!(shape->props[index].attrs & MAL_PROPERTY_ACCESSOR))
            mal_vm_stub_note_own(vm, shape, key_value, &shape->props[index]);
        return;
    }
    const u64 epoch = mal_prototype_chain_epoch;
    if (!mal_vm_epoch_row_fillable(epoch)) return;
    MalStubAnswer answer = mal_vm_plain_chain_answer(object, key, function);
    if (answer == MAL_STUB_UNKNOWN) {
        // A walk over the prototypes of a class ends at built-in ones, whose names are in tables.
        if (object->watched_method_proto || mal_vm_is_intrinsic(vm, object, MAL_INTRINSIC_FUNCTION_PROTOTYPE))
            mal_vm_note_missing_from(vm, object, key_value, key);
        return;
    }
    mal_vm_property_stub_cache(vm)[mal_stub_hash(shape, key_value)] = (MalPropertyStubEntry) {
        .shape = shape, .key = key_value + answer, .prototype = mal_object_prototype(object),
        .epoch = (u32) epoch, .function_chain = function,
    };
}

/** What the rows that `mal_vm_stub_note` fills say of `key` on `object`, if it makes one for such an object. */
static inline MalStubAnswer mal_vm_known_presence(const MalVm *vm, MalValue object_value, MalValue key) {
    if (vm->property_stub == nullptr || !mal_vm_has_own_slots(object_value)) return MAL_STUB_UNKNOWN;
    const bool callable = (object_value & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE;
    const MalObject *object = mal_value_to_object(object_value);
    if (!mal_value_is_symbol(key) && !callable && object->header.type != MAL_HEAP_OBJECT) return MAL_STUB_UNKNOWN;
    const MalPropertyStubEntry *row = &vm->property_stub[mal_stub_hash(mal_object_shape(object), key)];
    const MalStubAnswer answer = mal_vm_stub_answer(vm, object, key, row);
    if (answer == MAL_STUB_UNKNOWN)
        return mal_vm_builtin_missing_from(vm, object, key) ? MAL_STUB_ABSENT : MAL_STUB_UNKNOWN;
    return answer == MAL_STUB_OWN || !callable || row->function_chain ? answer : MAL_STUB_UNKNOWN;
}

static __attribute__((noinline)) MalValue mal_vm_in_operator_full(MalVm *vm, MalValue left, MalValue right) {
    MalValue roots[] = {right, left};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalKey key;
    bool present = false;
    if (mal_vm_to_property_query(vm, left, &key)) {
        roots[1] = key.value;
        present = mal_vm_has_property(vm, right, key);
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_stub_note(vm, mal_value_to_object(right), left);
    }
    mal_gc_unroot(&span);
    return mal_value_new_boolean(present);
}

MalValue mal_vm_in_operator(MalVm *vm, MalValue left, MalValue right) {
    if (mal_value_is_int32(left) && mal_value_to_i32(left) >= 0 && mal_value_is_array_object(right)) {
        MalStubAnswer answer = mal_vm_array_index_presence(
            mal_value_to_array_object(right), (u32) mal_value_to_i32(left));
        if (answer != MAL_STUB_UNKNOWN) return mal_value_new_boolean(answer == MAL_STUB_OWN);
    }
    if (!mal_value_is_object(right)) {
        mal_error_throw_in(vm, left, right);
        return mal_value_new_undefined();
    }
    const MalStubAnswer answer = mal_vm_known_presence(vm, right, left);
    if (answer == MAL_STUB_UNKNOWN) return mal_vm_in_operator_full(vm, left, right);
    MAL_PERF_COUNT(has_cache_hits);
    return mal_value_new_boolean(answer != MAL_STUB_ABSENT);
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
    MAL_TAIL_RETURN mal_vm_instanceof_operator(vm, value, target);
}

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

    MAL_OPERATION_CONVERT(vm, value);
#if MAL_PRIMORDIALS_LOCKED
    // Date's numeric hint calls the intrinsic valueOf immediately. This receiver
    // cannot shadow either protocol method, and its own realm locked both.
    if (hint == MAL_TO_PRIMITIVE_NUMBER && mal_value_is_heap_type(value, MAL_HEAP_DATE_OBJECT)) {
        const MalDateObject *date = (const MalDateObject *) mal_value_to_object(value);
        const MalObject *prototype = mal_object_prototype(&date->object);
        if (prototype != nullptr && mal_vm_is_intrinsic(vm, prototype, MAL_INTRINSIC_DATE_PROTOTYPE) &&
            mal_object_is_locked_primordial(prototype) &&
            mal_object_shape(&date->object)->inline_count == 0 && mal_object_overflow(&date->object) == nullptr) {
            *out = mal_ops_number_value(date->date_value);
            return true;
        }
    }
    if (mal_value_is_heap_type(value, MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT)) {
        const MalPrimitiveWrapperObject *wrapper = (const MalPrimitiveWrapperObject *) mal_value_to_object(value);
        if (wrapper->kind == MAL_PRIMITIVE_WRAPPER_STRING &&
            wrapper->object.storage_kind == MAL_OBJECT_DEFERRED) {
            const MalObject *prototype = mal_object_prototype(&wrapper->object);
            // Deferred storage rules out own hooks. The locked chain has no
            // @@toPrimitive, and both String methods return the same slot.
            if (prototype != nullptr && mal_vm_is_intrinsic(vm, prototype, MAL_INTRINSIC_STRING_PROTOTYPE) &&
                mal_object_is_locked_primordial(prototype)) {
                *out = wrapper->primitive_data;
                return true;
            }
        }
    }
#endif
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
                   mal_object_shape(cursor)->inline_count == 0 && mal_object_overflow(cursor) != nullptr) {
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
            mal_object_shape(cursor)->inline_count == 0 && mal_object_overflow(cursor) == nullptr &&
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

/**
 * What the shared stub says an ordinary object has under a name. The runtime asks the same few
 * names of the same few layouts: whether a result has a `then`, or an object of options a member
 * that it mostly lacks.
 */
static __attribute__((noinline)) bool mal_vm_known_property(
    MalVm *vm, const MalObject *object, MalValue key, MalValue *out
) {
    if (vm->property_stub == nullptr || mal_object_overflow(object) != nullptr) return false;
    const MalPropertyStubEntry *row = &vm->property_stub[mal_stub_hash(mal_object_shape(object), key)];
    switch (mal_vm_stub_answer(vm, object, key, row)) {
        case MAL_STUB_OWN:
            *out = mal_object_field_read(object, row->slot);
            return true;
        case MAL_STUB_ABSENT:
            *out = MAL_VALUE_UNDEFINED;
            return true;
        case MAL_STUB_INHERITED:
            return false;
        case MAL_STUB_UNKNOWN:
            break;
    }
    mal_vm_stub_note(vm, object, key);
    return false;
}

// One copy: C reads properties all over, and each place would get the test for a plain object.
__attribute__((noinline)) bool mal_vm_get_property(MalVm *vm, MalValue object_value, MalKey key, MalValue *out) {
    if (mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT) && key.kind != MAL_KEY_INDEX &&
        mal_vm_known_property(vm, mal_value_to_object(object_value), key.value, out)) return true;
    return mal_vm_get_property_with_receiver(vm, object_value, key, object_value, out);
}

bool mal_vm_get_property_with_receiver(MalVm *vm, MalValue object_value, MalKey key, MalValue receiver, MalValue *out) {
    *out = mal_value_new_undefined();

    // A proxy routes [[Get]] through its handler trap (or its target).
    if (mal_value_is_proxy_object(object_value)) {
        return mal_proxy_traps.get(vm, mal_value_to_proxy_object(object_value), key, receiver, out);
    }

    if (mal_value_is_nil(object_value)) {
        mal_error_throw_nullish(vm, object_value, key.value, false);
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
        }

        u8 kind = mal_vm_primitive_method_kind(object_value);
        if (kind == 0) return true;
        // GetValue reads through ToObject(value). No wrapper is needed, since its only
        // own properties are the string's, answered above.
        return mal_vm_ordinary_get(
            vm, mal_value_to_object(vm->intrinsics[mal_vm_primitive_method_proto_slot(kind)]),
            key, receiver, out);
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
            MalModuleNamespaceObject *ns = mal_value_to_module_namespace_object(object_value);
            mal_vm_throw_uninitialized(vm, ns->exports[mal_module_namespace_export_for_key(ns, key)].name);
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

    if (key.kind == MAL_KEY_INDEX && mal_value_is_array_object(object_value)) {
        MalStubAnswer answer = mal_vm_array_index_presence(
            mal_value_to_array_object(object_value), mal_key_index_value(key));
        if (answer != MAL_STUB_UNKNOWN) return answer == MAL_STUB_OWN;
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

static void mal_vm_throw_locked_assignment(MalVm *vm, const MalObject *object, MalKey key) {
    mal_primordials_throw_property_mutation(
        vm, mal_object_is_locked_primordial(object)
            ? "Cannot assign locked primordial property '"
            : "Cannot assign locked primordial binding '", key);
}

static bool mal_vm_locked_primordial_refuses_set(const MalObject *object, MalKey key) {
    MalPropertyLookup own = mal_object_get_own(object, key);
    if (!own.present) return mal_object_refuses_addition(object, key);
    if (!mal_property_flags_locked_primordial(own.desc.flags)) return false;
    return !(own.desc.flags & MAL_PROPERTY_ACCESSOR) ||
        !(own.desc.flags & MAL_PROPERTY_LOCKED_SETTER) ||
        !mal_value_is_callable(own.desc.setter);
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

static bool mal_vm_set_plain(MalVm *vm, MalObject *object, MalKey key, MalValue value);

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
            mal_vm_locked_primordial_refuses_set(object, key)) {
            mal_vm_throw_locked_assignment(vm, object, key);
            return false;
        }
        if (mal_object_is_arguments(object) && !mal_object_is_observed(object)) {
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
        if (object->header.type == MAL_HEAP_OBJECT && key.kind != MAL_KEY_INDEX &&
            mal_vm_set_plain(vm, object, key, value)) return true;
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

    if (!(own_desc.flags & MAL_PROPERTY_WRITABLE)) {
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
            mal_vm_throw_locked_assignment(vm, mal_value_to_object(receiver), key);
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
        if (mal_property_flags_locked_primordial(desc.flags)) {
            mal_primordials_throw_property_mutation(
                vm, "Cannot delete locked primordial property '", key);
            return false;
        }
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

/** The prototypes of `object`, or -1 where a Proxy or a long chain leaves the answer to a walk. */
static MAL_RARELY_RUN i32 mal_vm_ancestry_depth(const MalObject *object) {
    for (i32 depth = 0; depth < MAL_ANCESTRY_DEPTH; depth++) {
        if (object->header.type == MAL_HEAP_PROXY_OBJECT) return -1;
        object = mal_object_prototype(object);
        if (object == nullptr) return depth;
    }
    return -1;
}

static bool mal_vm_has_ancestry(const MalVm *vm, u32 row) {
    return vm->ancestry_heads[row] != 0 && vm->ancestry_heads[row] != MAL_VALUE_ARRAY_HOLE;
}

// A site that sees new prototypes all the time would only fill rows.
#define MAL_ANCESTRY_FILLS 128u

/** The row of a prototype, or -1. */
static i32 mal_vm_ancestry_row(MalVm *vm, MalObject *head, u64 *fills) {
    // An object without a prototype looks for null, which the first row has for good.
    u32 row = ((uptr) head >> 4) % MAL_ANCESTRY_ROWS;
    if (vm->ancestry_heads[row] == (uptr) head) return (i32) row;
    if (vm->ancestry_heads[row + 1] == (uptr) head) return (i32) row + 1;
    const i32 depth = mal_vm_ancestry_depth(head);
    if (depth < 0 || *fills >= MAL_ANCESTRY_FILLS) return -1;
    ++*fills;

    if (row == 0 || (mal_vm_has_ancestry(vm, row) && (!mal_vm_has_ancestry(vm, row + 1) || (*fills & 1) != 0))) row++;
    if (mal_vm_has_ancestry(vm, row)) mal_object_unwatch_own_data(&vm->ancestry_heads[row]);
    memset(vm->ancestors[row], 0, sizeof(vm->ancestors[row]));
    i32 at = depth;
    for (MalObject *link = head; link != nullptr; link = mal_object_prototype(link)) vm->ancestors[row][at--] = link;
    vm->ancestry_heads[row] = (uptr) head;
    mal_object_watch_prototypes(head, &vm->ancestry_heads[row]);
    return (i32) row;
}

void mal_vm_release_ancestry(MalVm *vm) {
    for (u32 row = 0; row <= MAL_ANCESTRY_ROWS; row++)
        if (mal_vm_has_ancestry(vm, row)) mal_object_unwatch_own_data(&vm->ancestry_heads[row]);
}

bool mal_vm_cached_instanceof_walk(
    MalVm *vm, MalValue value, const MalInlineCache *ic, u64 *fills, MalValue *out
) {
    if (mal_value_is_object(value) && !mal_value_is_proxy_object(value)) {
        MalObject *head = mal_object_prototype(mal_value_to_object(value));
        const i32 row = head == nullptr || head == ic->prototype ? -1 : mal_vm_ancestry_row(vm, head, fills);
        if (row >= 0) {
            *out = mal_value_new_boolean(
                ((MalObject *const *) vm)[(u32) ic->value + (u32) row * MAL_ANCESTRY_DEPTH] == ic->prototype);
            return true;
        }
    }
    return mal_vm_instanceof_prototype_walk(value, ic->prototype, out);
}

MAL_RARELY_RUN void mal_vm_record_instance_target(MalVm *vm, MalValue target, MalInlineCache *ic) {
    MalValue value;
    if (!(mal_value_is_function_object(target) || mal_value_is_native_function_object(target)) ||
        !mal_vm_inherits_default_has_instance(vm, target) ||
        !mal_vm_constructor_prototype_data(vm, mal_value_to_object(target), &value) ||
        !mal_value_is_object(value)) return;
    MalObject *prototype = mal_value_to_object(value);
    const i32 depth = mal_vm_ancestry_depth(prototype);
    if (depth < 0) return;
    MalObject *constructor = mal_value_to_object(target);
    MalObject *holder = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    // The method and the property are both found through the constructor, so a change to it
    // or to a class it extends clears the row, as one to the prototypes that `depth` counts does.
    if (!mal_object_register_prototype_cache(constructor, holder, ic, true) ||
        !mal_object_extend_prototype_cache(prototype, nullptr, ic, true)) return;
    *ic = (MalInlineCache) {
        .prototype = prototype,
        .key = target,
        .value = offsetof(MalVm, ancestors) / sizeof(MalObject *) + (u32) depth,
        .proto_object = {mal_object_prototype(constructor), holder},
        .slot = MAL_IC_VALUE_SLOT,
        .poly_count = 1,
        .mode = MAL_IC_MODE_INHERITED_VALUE,
        .receiver_type = MAL_IC_RECEIVER_DICTIONARY,
    };
}

// A site that sees new constructors all the time would only fill rows.
#define MAL_INSTANCE_TARGET_FILLS 256u

const MalInlineCache *mal_vm_shared_instance_target(MalVm *vm, MalValue target, u64 *fills) {
    // Names that are inherited have these rows too. Their keys are strings and symbols.
    MalInlineCache *rows = mal_vm_inherited_property_stub_cache(vm);
    if (rows == nullptr) return nullptr;
    MalInlineCache *first = &rows[(u32) (target >> 4) % MAL_INHERITED_STUB_CACHE_SET_COUNT];
    MalInlineCache *second = first + MAL_INHERITED_STUB_CACHE_SET_COUNT;
    if (first->key == target) return first;
    if (second->key == target) return second;
    if (*fills >= MAL_INSTANCE_TARGET_FILLS) return nullptr;
    ++*fills;
    MalInlineCache *row = first->key == 0 ? first : second;
    mal_vm_record_instance_target(vm, target, row);
    return row->key == target ? row : nullptr;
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
        mal_error_throw_instance_prototype(vm, prototype_value);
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

// Get with an already-evaluated key. A conversion or lookup can throw, so
// callers check vm->completion before using the returned value.
MalValue mal_vm_op_load_property(MalVm *vm, MalValue object_value, MalValue key_value) {
    if (mal_value_is_nil(object_value)) {
        mal_error_throw_nullish(vm, object_value, key_value, false);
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
 * A key a per-site or shared inherited row may hold. Shape transitions,
 * intrinsics and the symbol registry also retain their symbols for the VM's lifetime.
 */
static bool mal_ic_key_is_stable(MalValue key) {
    if (mal_ic_key_is_stable_name(key)) return true;
    if (!mal_value_is_symbol(key)) return false;
    const MalSymbol *symbol = mal_value_to_symbol(key);
    return symbol->well_known || symbol->registered;
}

/** Compiled code stops answering from the row, whatever a new one leaves in place. */
static void mal_ic_close_answer(MalInlineCache *ic) {
    if (ic->poly_count > 0 && (ic->mode == MAL_IC_MODE_INHERITED_VALUE ||
            (ic->mode == MAL_IC_MODE_MISSING && ic->receiver_type == MAL_IC_MISSING_EXACT_CHAIN)))
        ic->answered_shape = 0;
}

static void mal_ic_detach_prototype_cache(MalInlineCache *ic) {
    if ((ic->mode == MAL_IC_MODE_INHERITED_VALUE && ic->poly_count > 0) ||
		ic->mode == MAL_IC_MODE_INHERITED_SLOT ||
		ic->mode == MAL_IC_MODE_INHERITED_TABLE ||
		ic->mode == MAL_IC_MODE_INHERITED_GETTER ||
		ic->mode == MAL_IC_MODE_INHERITED_SETTER ||
		(mal_ic_adds_field(ic) && ic->obj != nullptr) ||
        ic->mode == MAL_IC_MODE_TYPED_ARRAY_LENGTH ||
        ic->mode == MAL_IC_MODE_TYPED_ARRAY_BYTE_LENGTH ||
        ic->mode == MAL_IC_MODE_ARRAY_BUFFER_BYTE_LENGTH ||
		(ic->mode == MAL_IC_MODE_MISSING &&
         ic->receiver_type != MAL_IC_MISSING_SHAPE_CHAIN &&
         ic->poly_count > 0)) {
        mal_object_unregister_prototype_cache(ic);
    }
    mal_ic_close_answer(ic);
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

/** Records what the table of an object has under a name that none of its fields has. */
static void mal_ic_record_own_entry(
    MalInlineCache *ic, const MalShape *shape, MalValue key, const MalPropertyLookup *own
) {
    mal_ic_detach_prototype_cache(ic);
    *ic = (MalInlineCache) {
        .shape = shape,
        .key = key,
        .entry = own->entry,
        .mode = (own->desc.flags & MAL_PROPERTY_ACCESSOR) ? MAL_IC_MODE_OWN_GETTER : MAL_IC_MODE_OWN_TABLE,
    };
}

static void mal_ic_record_special(
    MalVm *vm, MalInlineCache *ic, u8 mode, u8 prim_kind, MalValue key,
    MalValue value, const MalObject *prototype
) {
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
    mal_ic_detach_prototype_cache(ic);
    ic->shape = mal_object_shape(object);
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
static void mal_ic_record_own_slot(
    MalInlineCache *ic, const MalShape *shape, MalValue key, u32 slot, u8 mode
) {
    mal_ic_detach_prototype_cache(ic);
    if (ic->mode != mode || key != ic->key || ic->shape == nullptr ||
        ic->prim_kind != 0) {
        ic->shape = shape;
        ic->key = key;
        ic->slot = slot;
        ic->prim_kind = 0;
        ic->mode = mode;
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

void mal_vm_record_own_slot(MalInlineCache *ic, const MalShape *shape, MalValue key, u32 slot) {
    mal_ic_record_own_slot(ic, shape, key, slot, MAL_IC_MODE_SHAPE);
}

__attribute__((noinline)) bool mal_vm_inherited_missing_try_load(
    MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT) &&
        (ic->receiver_type != MAL_IC_MISSING_TRACKED_RECEIVER || !mal_value_is_object(receiver))) {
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
    if (mal_object_shape(object) != ic->shape || mal_object_overflow_may_hold(object, ic->key)) {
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
 * Whether a registered row only says what a name other than `key` has on a chain of prototypes. Other
 * kinds of rows have no name as their key, or aren't of a kind below.
 */
bool mal_vm_property_cache_names_other(const void *cache, MalValue key) {
    const MalInlineCache *ic = (const MalInlineCache *) cache;
    switch (ic->mode) {
        case MAL_IC_MODE_INHERITED_VALUE:
        case MAL_IC_MODE_INHERITED_SLOT:
        case MAL_IC_MODE_INHERITED_TABLE:
        case MAL_IC_MODE_INHERITED_GETTER:
        case MAL_IC_MODE_INHERITED_SETTER:
        case MAL_IC_MODE_MISSING:
        case MAL_IC_MODE_TRANSITION:
        case MAL_IC_MODE_TYPED_TRANSITION:
            break;
        default:
            return false;
    }
    if (mal_value_is_symbol(ic->key)) return ic->key != key;
    // A literal of the program and the atom of its text can be two strings.
    return mal_value_is_string(ic->key) &&
        (!mal_value_is_string(key) ||
         !mal_string_equals(mal_value_to_string(ic->key), mal_value_to_string(key)));
}

/** Whether the address of `key` is that of its name for as long as the VM lives. */
bool mal_vm_property_cache_keeps_name(MalValue key) {
    return mal_ic_key_is_stable(key);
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
        mal_ic_close_answer(ic);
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
    mal_ic_close_answer(ic);
    if (same_positive_chain || same_missing_chain) {
        mal_object_note_prototype_cache_renamed();
    } else if (!mal_object_register_prototype_cache(receiver, holder, ic, include_receiver)) {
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
        *ic = (MalInlineCache) {
            .shape = mal_object_shape(object),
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

/** Prototypes a full transition row turns away before it starts over with a new one. */
#define MAL_IC_TRANSITION_PATIENCE 255u

/**
 * Whether a transition row that already holds this store can serve one more prototype, or
 * keeps the ones it has. Registering a row costs more than the store it saves, so a site
 * that meets more prototypes than fit replaces them only once in a while.
 */
static bool mal_ic_extend_transition(MalObject *object, MalInlineCache *ic) {
    MalObject *prototype = mal_object_prototype(object);
    if (prototype == nullptr || ic->obj == nullptr) return false;
    if (mal_ic_transition_serves(ic, prototype)) return true;
    if (ic->poly_count == MAL_IC_POLY_EXTRA - 1)
        return ic->poly_data[0]++ < MAL_IC_TRANSITION_PATIENCE;
    // A failure leaves the row unregistered, so it has to be filled again.
    if (!mal_object_extend_prototype_cache(object, nullptr, ic, false)) return false;
    ic->poly_count++;
    ic->proto_object[ic->poly_count] = prototype;
    return true;
}

/**
 * Record an ordinary-object fresh-property transition. The child shape and slot
 * are immutable VM-lifetime identities. When the receiver has a prototype,
 * register the row against the complete chain so any structural mutation
 * invalidates this shortcut before it can bypass [[Set]] semantics.
 */
MAL_RARELY_RUN bool mal_ic_record_transition(
    MalObject *object, const MalShape *source, MalValue key,
    const MalShape *child, MalInlineCache *ic
) {
    if (mal_ic_adds_field(ic) && ic->shape == source && ic->key == key &&
        ic->poly_shape[0] == child && mal_ic_extend_transition(object, ic)) return true;
    if (mal_object_prototype(object) == nullptr) {
        mal_ic_detach_prototype_cache(ic);
    } else if (mal_ic_adds_field(ic) && ic->poly_count == 0 && ic->obj == mal_object_prototype(object)) {
        mal_object_note_prototype_cache_renamed();
    } else if (!mal_object_register_prototype_cache(object, nullptr, ic, false)) {
        mal_vm_property_cache_invalidate(ic);
        return false;
    }
    ic->shape = source;
    ic->key = key;
    ic->obj = mal_object_prototype(object);
    mal_ic_set_transition(ic, child);
    ic->proto_object[1] = ic->obj;
    ic->proto_object[2] = ic->obj;
    ic->poly_data[0] = 0;
    ic->prim_kind = 0;
    ic->poly_count = 0;
    ic->megamorphic = false;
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
        if (!mal_ic_chain_object_admits(cursor, key)) {
            return false;
        }
        MalPropertyLookup lookup = mal_object_get_own(cursor, key);
        if (!lookup.present) {
            continue;
        }
        return !(lookup.desc.flags & MAL_PROPERTY_ACCESSOR) &&
            (mal_property_flags_shown(lookup.desc.flags) & MAL_PROPERTY_WRITABLE);
    }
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
         !mal_vm_key_is_prototype(key) && !mal_vm_key_is_legacy_function_property(key));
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
    if ((dictionary_receiver && (internal_state || mal_object_shape(object)->inline_count != 0)) ||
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
        ic->shape = mal_object_shape(object);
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
        else ic->answered_shape = -mal_shape_word(ic->shape);
        if (count_fill) MAL_PERF_COUNT(ic_inherited_fills);
        return true;
    }

    u8 mode;
    u32 slot;
    if (!mal_object_has_public_overflow(resolution.holder)) {
        i32 index = mal_shape_find(
            mal_object_shape(resolution.holder), key, MAL_SHAPE_FIND_LOAD_IC);
        if (index < 0 || (mal_object_shape(resolution.holder)->props[index].attrs & MAL_PROPERTY_ACCESSOR)) {
            return false;
        }
        mode = MAL_IC_MODE_INHERITED_SLOT;
        slot = mal_object_shape(resolution.holder)->props[index].slot;
    } else {
        if (own.entry == nullptr) {
            return false;
        }
        mode = MAL_IC_MODE_INHERITED_TABLE;
        ic->entry = own.entry;
        ic->table_handle_epoch = mal_table_handle_epoch(mal_object_overflow(resolution.holder));
    }

    ic->shape = mal_object_shape(object);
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

typedef enum MalMissingRowResult {
    MAL_MISSING_ROW_UNAVAILABLE,
    MAL_MISSING_ROW_RETAINED,
    MAL_MISSING_ROW_RECORDED,
} MalMissingRowResult;

static MalMissingRowResult mal_ic_try_record_missing(
    MalValue receiver, MalValue key_value, MalInlineCache *ic, bool site_row
) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT)) {
        return MAL_MISSING_ROW_UNAVAILABLE;
    }
    MalObject *object = mal_value_to_object(receiver);
    if (mal_object_overflow_may_hold(object, key_value)) {
        return MAL_MISSING_ROW_UNAVAILABLE;
    }

    const MalShape *prototype_shapes[MAL_IC_POLY_EXTRA];
    u32 depth = 0;
    bool shape_chain = true;
    for (MalObject *cursor = mal_object_prototype(object); cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT) {
            return MAL_MISSING_ROW_UNAVAILABLE;
        }
        if (mal_object_has_public_overflow(cursor) || depth >= MAL_IC_POLY_EXTRA) {
            shape_chain = false;
        } else if (shape_chain) {
            prototype_shapes[depth] = mal_object_shape(cursor);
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
        return MAL_MISSING_ROW_RETAINED;
    }

    // A receiver shape proves only own absence. Every hit still checks its
    // overflow and the entire prototype proof selected for the new row.
    const MalShape *alternate[MAL_IC_POLY_EXTRA - 1] = {0};
    if (site_row && ic->mode == MAL_IC_MODE_MISSING && ic->key == key_value) {
        const bool exact = ic->receiver_type == MAL_IC_MISSING_EXACT_CHAIN;
        const bool compared = ic->receiver_type == MAL_IC_MISSING_SHAPE_CHAIN;
        const MalShape *prior[] = {ic->shape, compared ? ic->alternate_missing_shape : nullptr,
            exact ? ic->exact_missing.shapes[0] : nullptr,
            exact ? ic->exact_missing.shapes[1] : nullptr};
        u32 count = 0;
        for (u32 i = 0; i < countof(prior) && count < countof(alternate); i++) {
            if (prior[i] != nullptr && prior[i] != mal_object_shape(object)) alternate[count++] = prior[i];
        }
    }
    if (shape_chain) {
        mal_ic_detach_prototype_cache(ic);
        for (u32 i = 0; i < depth; i++) {
            ic->poly_shape[i] = prototype_shapes[i];
        }
        ic->poly_count = (u8) depth;
        ic->alternate_missing_shape = alternate[0];
        ic->receiver_type = MAL_IC_MISSING_SHAPE_CHAIN;
    } else {
        if (!mal_ic_record_local_prototype_chain(
                object, nullptr, ic, false)) {
            if (mal_prototype_chain_epoch == 0) {
                return MAL_MISSING_ROW_UNAVAILABLE;
            }
            ic->proto_object[0] = mal_object_prototype(object);
            mal_ic_set_recorded_prototype_epoch(ic, mal_prototype_chain_epoch);
            ic->poly_count = 0;
        }
        ic->answered_shape = ic->poly_count > 0 ? -mal_shape_word(mal_object_shape(object)) : 0;
        ic->exact_missing.shapes[0] = alternate[0];
        ic->exact_missing.shapes[1] = alternate[1];
        ic->receiver_type = MAL_IC_MISSING_EXACT_CHAIN;
    }
    ic->shape = mal_object_shape(object);
    ic->key = key_value;
    ic->value = MAL_VALUE_UNDEFINED;
    ic->slot = MAL_IC_VALUE_SLOT;
    ic->prim_kind = 0;
    ic->megamorphic = false;
    ic->mode = MAL_IC_MODE_MISSING;
    if (site_row) MAL_PERF_COUNT(ic_load_missing_fills);
    return MAL_MISSING_ROW_RECORDED;
}

/** Exclude virtual keys and prototype links whose own-property lookup can observe a read. */
static bool mal_ic_can_track_named_receiver(MalVm *vm, MalObject *object, MalKey key) {
    if (object->header.type == MAL_HEAP_PROXY_OBJECT ||
        object->header.type == MAL_HEAP_MODULE_NAMESPACE_OBJECT) return false;
    if (key.kind == MAL_KEY_SYMBOL) return true;
    if (key.kind != MAL_KEY_STRING) return false;
    if ((object->header.type == MAL_HEAP_ARRAY_OBJECT ||
         object->header.type == MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT) && mal_array_key_is_length(key)) {
        return false;
    }
    if (object->header.type == MAL_HEAP_TYPED_ARRAY_OBJECT &&
        mal_vm_string_is_canonical_numeric_index(vm, mal_value_to_string(key.value))) return false;
    if (object->header.type == MAL_HEAP_FUNCTION_OBJECT) {
        if (mal_vm_key_is_legacy_function_property(key)) return false;
        if (mal_vm_key_is_prototype(key) &&
            mal_vm_script_function_has_prototype(vm, mal_value_from_object(object))) return false;
    }
    return true;
}

static void mal_ic_try_record_tracked_missing(
    MalVm *vm, MalObject *object, MalKey key, MalInlineCache *ic
) {
    bool exact = mal_object_overflow_may_hold(object, key.value);
    if (exact) {
        const MalTable *table = mal_object_overflow(object);
        // Installing a dependency on the receiver itself also changes its store path.
        // Leave growing dictionaries alone until lookup commits them to table storage.
        if (!object->watched_method_proto && table->named_reads != MAL_TABLE_KEEPS_NAMES)
            return;
    }
    exact = exact ||
        (object->header.type == MAL_HEAP_FUNCTION_OBJECT && mal_vm_key_is_prototype(key));
    for (MalObject *cursor = object; cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        if (!mal_ic_can_track_named_receiver(vm, cursor, key)) return;
    }
    if (exact && ic->mode == MAL_IC_MODE_MISSING &&
        ic->receiver_type == MAL_IC_MISSING_TRACKED_RECEIVER &&
        ic->obj != nullptr && ic->key == key.value && ic->poly_count < MAL_IC_POLY_EXTRA &&
        object != ic->obj) {
        for (u8 row = 1; row < ic->poly_count; row++) {
            if (ic->proto_object[row] == object) return;
        }
        if (mal_object_extend_prototype_cache(object, nullptr, ic, true)) {
            ic->proto_object[ic->poly_count++] = object;
            return;
        }
    }
    MalObject *prototype = mal_object_prototype(object);
    mal_ic_detach_prototype_cache(ic);
    if (!mal_object_register_prototype_cache(object, nullptr, ic, exact)) return;
    *ic = (MalInlineCache) {
        .shape = mal_object_shape(object),
        .key = key.value,
        .value = MAL_VALUE_UNDEFINED,
        .obj = exact ? object : nullptr,
        .proto_object = {prototype},
        .slot = MAL_IC_VALUE_SLOT,
        .prim_kind = object->header.type,
        .poly_count = 1,
        .mode = MAL_IC_MODE_MISSING,
        .receiver_type = MAL_IC_MISSING_TRACKED_RECEIVER,
    };
    MAL_PERF_COUNT(ic_load_missing_fills);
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
        (mal_object_shape(object) == ic->shape && mal_object_prototype(object) == ic->proto_object[0])) {
        return false;
    }
    if (!mal_object_extend_prototype_cache(object, holder, ic, false)) {
        mal_vm_property_cache_invalidate(ic);
        return false;
    }
    ic->entry = (void *) mal_object_shape(object);
    ic->proto_object[2] = mal_object_prototype(object);
    mal_ic_set_accessor_alternate_value(ic, accessor);
    ic->poly_count = MAL_IC_ACCESSOR_ROWS;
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
    if (!(mal_vm_accessor_row_receiver(receiver) || mal_value_is_typed_array_object(receiver)) ||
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
    ic->shape = mal_object_shape(object);
    ic->key = key_value;
    ic->value = resolution.desc.getter;
    ic->slot = MAL_IC_VALUE_SLOT;
    if (object->header.type == MAL_HEAP_OBJECT && mal_value_is_native_function_object(ic->value)) {
        MalNativeFunctionObject *getter = mal_value_to_native_function_object(ic->value);
        if (mal_native_function_object_callback(getter) == mal_vm_native_private_getter) {
            MalKey private_key = mal_key_from_value(getter->slots[getter->slot_count - 1]);
            i32 index = mal_shape_find(mal_object_shape(object), private_key, MAL_SHAPE_FIND_GET_OWN);
            if (index >= 0 && mal_object_shape(object)->props[index].slot < MAL_IC_VALUE_SLOT)
                ic->slot = (u8) mal_object_shape(object)->props[index].slot;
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
    ic->shape = mal_object_shape(object);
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
    ic->shape = mal_object_shape(object);
    ic->key = key_value;
    ic->value = mal_native_function_object_get_slot(function, function->slot_count - 1);
    ic->slot = MAL_IC_VALUE_SLOT;
    ic->prim_kind = 0;
    ic->megamorphic = false;
    ic->mode = MAL_IC_MODE_INHERITED_VALUE;
    ic->receiver_type = MAL_HEAP_OBJECT;
    ic->answered_shape = -mal_shape_word(ic->shape);
    MAL_PERF_COUNT(ic_inherited_fills);
    return true;
}

static MalInlineCache *mal_vm_inherited_stub_for_fill(
    MalVm *vm, const MalObject *object, MalValue key, MalInlineCache *site
) {
    MalInlineCache *rows = mal_vm_inherited_property_stub_cache(vm);
    if (rows == nullptr) return nullptr;
    MalInlineCache *first = &rows[mal_inherited_stub_hash(
        mal_object_shape(object), mal_object_prototype(object), key)];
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
    MalVm *vm, MalValue receiver, MalKey key, MalValue result, MalInlineCache *ic, bool fill_shared
) {
    MalValue key_value = key.value;
    if (!mal_value_is_object(receiver) || mal_value_is_proxy_object(receiver)) {
        return;
    }
    if (!mal_ic_key_is_stable(key_value)) {
        return;
    }

    MalObject *object = mal_value_to_object(receiver);
    // A numeric name of a typed array never reaches its prototypes.
    if (object->header.type == MAL_HEAP_TYPED_ARRAY_OBJECT && key.kind == MAL_KEY_STRING &&
        mal_vm_string_is_canonical_numeric_index(vm, mal_value_to_string(key.value))) return;
    MalPropertyResolution resolution = mal_object_resolve_property(object, key);
    if (!resolution.found) {
        if (result != MAL_VALUE_UNDEFINED) return;
        MalMissingRowResult missing = mal_ic_try_record_missing(receiver, key_value, ic, true);
        if (missing == MAL_MISSING_ROW_UNAVAILABLE) {
            mal_ic_try_record_tracked_missing(vm, object, key, ic);
            return;
        }
        if (!fill_shared) return;

        // A site may keep its first exact chain while the isolate learns other chains.
        MalInlineCache *stub = mal_vm_inherited_stub_for_fill(vm, object, key_value, ic);
        if (stub != nullptr && stub != ic) {
            mal_ic_detach_prototype_cache(stub);
            *stub = (MalInlineCache) {0};
            (void) mal_ic_try_record_missing(receiver, key_value, stub, false);
        }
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
        return;
    }

    // Compiled code answers a row that its prototypes clear without a call.
    if (mal_ic_try_record_inherited_slot(receiver, key_value, resolution, ic, true)) {
        // Like ordinary objects, internal-state receivers can share the guarded data row.
        if (!fill_shared || (object->header.type != MAL_HEAP_OBJECT &&
            !mal_ic_internal_state_receiver(object->header.type))) return;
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
        if (fillable) MAL_PERF_COUNT(ic_inherited_reject_chain);
        return;
    }

    mal_ic_detach_prototype_cache(ic);
    ic->shape = mal_object_shape(object);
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

static inline bool mal_ic_is_getter_row(const MalInlineCache *ic) {
    return ic->mode == MAL_IC_MODE_INHERITED_GETTER || ic->mode == MAL_IC_MODE_OWN_GETTER ||
        ic->mode == MAL_IC_MODE_OWN_ACCESSOR_SLOT;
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
    if (ic->mode == MAL_IC_MODE_OWN_ACCESSOR_SLOT) {
        const MalObject *object = mal_vm_as_own_slot_object(object_value);
        u32 slot;
        if (object == nullptr || !mal_ic_own_accessor_slot(object, ic, key_value, &slot)) return false;
        if (mal_object_accessor_value(mal_object_field_load_shaped(object, slot), out)) return true;
        getter = mal_object_shaped_accessors(object, slot).getter;
        if (mal_value_is_empty(getter)) return false;
        MAL_PERF_COUNT(ic_load_own_getter_hits);
        if (!mal_value_is_callable(getter)) {
            *out = MAL_VALUE_UNDEFINED;
            return true;
        }
    } else if (ic->mode == MAL_IC_MODE_INHERITED_GETTER &&
        mal_vm_inherited_accessor_row_holds(object_value, key_value, ic, &getter)) {
    } else {
        const MalObject *object = ic->mode == MAL_IC_MODE_OWN_GETTER && key_value == ic->key
            ? mal_vm_as_own_slot_object(object_value) : nullptr;
        if (object == nullptr || !mal_ic_table_row_admits(object, ic) ||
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
    bool static_probe_missed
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
    if (getter_stub != nullptr) {
        // As for a shared value row below. The getter runs code, so its row is kept first.
        if (ic->mode == MAL_IC_MODE_SHAPE && ic->shape == nullptr) {
            mal_ic_try_record_inherited(
                vm, object_value, key, MAL_VALUE_UNDEFINED, ic, false);
        }
        if (mal_vm_getter_row_try_load(vm, object_value, key_value, getter_stub, &getter_value)) {
            return getter_value;
        }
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
        mal_vm_accessor_row_receiver(object_value) &&
        mal_ic_key_is_stable(key_value)) {
        const MalObject *object = mal_value_to_object(object_value);
        if (mal_vm_inherited_stub_try_load_key(vm, object_value, object, key_value, &inherited_value)) {
            // An empty site would otherwise reach this shared row through the slow path forever.
            if (ic->mode == MAL_IC_MODE_SHAPE && ic->shape == nullptr) {
                // The shared hit already occupies a way; copying it again could evict its peer.
                mal_ic_try_record_inherited(vm, object_value, key, inherited_value, ic, false);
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
            mal_vm_admit_typed_array_length(vm, object_value, ic, &array, &length)) {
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
            mal_vm_record_builtin_extent(
                 mal_value_to_object(object_value),
                 (MalKey) {.kind = MAL_KEY_STRING, .value = key_value}, byte_length_mode, ic)) {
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
            ic->mode == MAL_IC_MODE_SHAPE && mal_object_shape(object) == ic->shape && key_value == ic->key) {
            MAL_PERF_COUNT(ic_load_slow_mono_hits);
            return mal_object_field_load(object, ic->slot);
        }
        // A watched intrinsic's own overflow property, cached by value. Same-layout
        // intrinsics share a shape but differ in overflow values, so the row also
        // requires exact object identity. Otherwise re-resolve, which may refill.
        if (!ordinary_static_probe_missed &&
            ic->mode == MAL_IC_MODE_WATCHED_VALUE && mal_object_shape(object) == ic->shape &&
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
                if (mal_object_shape(object) == ic->poly_shape[i]) {
                    MAL_PERF_COUNT(ic_load_poly_hits);
                    return mal_vm_object_poly_load(object, ic, i);
                }
            }
        }
        // A cold inline probe can still use the shared stub before searching the shape.
        MalValue stub_value;
        if (mal_vm_load_stub_try(vm, object, key_value, ic, &stub_value)) {
            return stub_value;
        }
        if (ic->megamorphic || key_value != ic->key) MAL_PERF_COUNT(ic_load_mega_misses);
        if (key.kind == MAL_KEY_STRING && mal_object_shape(object)->inline_count == 0 &&
            mal_object_overflow(object) != nullptr && mal_ic_key_is_stable_string(key_value)) {
            mal_object_note_named_read(object);
        }
        if (key.kind == MAL_KEY_STRING || mal_ic_key_is_shape_symbol(key_value)) {
            i32 idx = mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_LOAD_IC);
            if (idx >= 0) {
                const MalShapeProp *prop = &mal_object_shape(object)->props[idx];
                if (prop->attrs & MAL_PROPERTY_ACCESSOR) {
                    if ((prop->attrs & MAL_SHAPE_DEFERRED_DATA) ||
                        mal_value_is_empty(mal_object_field_load_shaped(object, prop->slot))) {
                        return mal_vm_op_load_property_keyed(vm, object_value, key);
                    }
                    if (mal_ic_key_is_stable_name(key_value)) {
                        // One site that reads the getters of a whole module has room for a single one.
                        if (!static_probe_missed && ic->key != 0 && ic->key != key_value) {
                            const MalShape *shape = mal_object_shape(object);
                            mal_vm_property_stub_cache(vm)[mal_stub_hash(shape, key_value)] =
                                (MalPropertyStubEntry) {
                                    .shape = shape, .key = key_value + MAL_STUB_ACCESSOR, .slot = prop->slot};
                        }
                        mal_ic_record_own_slot(ic, mal_object_shape(object), key_value, prop->slot,
                            MAL_IC_MODE_OWN_ACCESSOR_SLOT);
                    }
                    MalValue value = MAL_VALUE_UNDEFINED;
                    mal_vm_desc_read(vm, mal_object_shaped_descriptor(object, prop), object_value, &value);
                    return value;
                }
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
                    mal_vm_record_own_slot(ic, mal_object_shape(object), key_value, prop->slot);
                    // Warm the shared stub cache so a megamorphic site's next access to
                    // this (shape,key) is an O(1) probe rather than another shape search.
                    mal_vm_stub_note_own(vm, mal_object_shape(object), key_value, prop);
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
                    return own.desc.value;
                }
            }
        }
        // No field has the name, and the rest of what the object has is in its table.
        if (object->header.type == MAL_HEAP_OBJECT && mal_object_overflow(object) != nullptr &&
            (key.kind == MAL_KEY_STRING || mal_ic_key_is_stable(key_value))) {
            MalValue result = mal_value_new_undefined();
            MalPropertyLookup own = mal_property_lookup(mal_object_overflow(object), key);
            if (own.present) {
                if (mal_ic_key_is_stable(key_value))
                    mal_ic_record_own_entry(ic, mal_object_shape(object), key_value, &own);
                if (!(own.desc.flags & MAL_PROPERTY_ACCESSOR)) return own.desc.value;
                mal_vm_desc_read(vm, own.desc, object_value, &result);
            } else if (mal_object_prototype(object) != nullptr) {
                mal_vm_get_property_with_receiver(
                    vm, mal_value_from_object(mal_object_prototype(object)), key, object_value, &result);
            }
            if (!own.present && vm->completion.kind != MAL_COMPLETION_THROW) {
                mal_ic_try_record_inherited(
                    vm, object_value, key, result, ic, true);
            }
            return result;
        }
        // Indexed and internal fields never occupy these named data rows.
        if (object->header.type != MAL_HEAP_OBJECT && mal_object_overflow(object) != nullptr && key.kind == MAL_KEY_STRING &&
            mal_ic_key_is_stable_string(key_value)) {
            MalPropertyLookup own = mal_property_lookup(mal_object_overflow(object), key);
            if (own.present) {
                if (mal_native_function_lazy_prototype(object, own.desc)) {
                    return mal_vm_function_prototype(vm, object_value);
                }
                mal_ic_record_own_entry(ic, mal_object_shape(object), key_value, &own);
                MalValue result = MAL_VALUE_UNDEFINED;
                (void) mal_vm_desc_read(vm, own.desc, object_value, &result);
                return result;
            }
        }
        MAL_PERF_COUNT(ic_load_plain_generic);
        MalValue result = mal_vm_op_load_property_keyed(vm, object_value, key);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_ic_try_record_inherited(vm, object_value, key, result, ic, true);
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
        MalValue result = mal_vm_op_load_property_keyed(vm, object_value, key);
        // Cache only a plain DATA method resolved on the watched prototype chain:
        // an immortal string key that is not a string-receiver exotic own (length /
        // canonical index, resolved on the value not the prototype) and not an
        // accessor (whose getter must run each time).
        if (mal_vm_watched_rows_fillable(vm)
            && vm->completion.kind != MAL_COMPLETION_THROW
            && mal_ic_key_is_stable(key_value)) {
            MalKey key = mal_key_from_value(key_value);
            bool string_exotic = prim_kind == MAL_PRIM_KIND_STRING && key.kind == MAL_KEY_STRING &&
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
                }
            }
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
                MalKey key = {.kind = MAL_KEY_STRING, .value = key_value};
                MalPropertyLookup own = mal_object_get_own(object, key);
                if (own.present && !(own.desc.flags & MAL_PROPERTY_ACCESSOR)) {
                    mal_ic_record_watched(vm, ic, object, key_value, own.desc.value);
                    return own.desc.value;
                }
            }
        }
    }
    MalValue result = mal_vm_op_load_property_keyed(vm, object_value, key);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_ic_try_record_inherited(vm, object_value, key, result, ic, true);
    }
    return result;
}

static MalValue mal_vm_op_load_property_ic_impl(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic,
    bool static_probe_missed
) {
    if (mal_value_is_nil(object_value)) {
        mal_error_throw_nullish(vm, object_value, key_value, false);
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
            vm, object_value, key, ic, static_probe_missed);
        if (retarget && ic->key == key.value) ic->key = key_value;
    }
    mal_gc_unroot(&span);
    return result;
}

/*
 * Dictionary receivers addressed by varying string keys defeat per-site caches.
 * Probe a short decimal spelling as an index, since ordinary dictionaries
 * normalize those keys at insertion. A name can be queried without atomizing it.
 */
static MalTable *mal_vm_dictionary_receiver_table(MalValue object_value, MalValue key_value) {
    if (!mal_value_is_string(key_value) ||
        !mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT)) {
        return nullptr;
    }
    const MalObject *object = (const MalObject *) mal_value_to_heap(object_value);
    return mal_object_shape(object)->inline_count == 0 && mal_object_has_public_overflow(object)
        ? mal_object_overflow(object) : nullptr;
}

static __attribute__((noinline)) bool mal_vm_dictionary_read_string(
    const MalObject *object, MalValue key_value, MalValue *out, const MalTable *table
) {
    u32 index;
    const MalString *string = mal_value_to_string(key_value);
    const bool indexed = table->index_keys && !table->process_environment &&
        !string->array_index_impossible && mal_vm_string_try_short_index(string, &index);
    if (indexed || table->string_keys) {
        const MalPropertyRead read = indexed ? mal_property_read_index(table, index)
            : mal_property_read(table, (MalKey) {.kind = MAL_KEY_STRING, .value = key_value});
        if (read.kind == MAL_PROPERTY_READ_DATA) {
            MAL_PERF_COUNT(ic_load_dictionary_direct_hits);
            *out = read.value;
            return true;
        }
        if (read.kind != MAL_PROPERTY_READ_MISSING) return false;
    }
    if ((!indexed && table->index_keys) || mal_object_prototype(object) != nullptr) return false;
    *out = MAL_VALUE_UNDEFINED;
    return true;
}

bool mal_vm_dictionary_try_read(MalValue object_value, MalValue key_value, MalValue *out) {
    const MalTable *table = mal_vm_dictionary_receiver_table(object_value, key_value);
    // Ordinary layouts return before setting up the table probe's argument or frame.
    if (table == nullptr) return false;
    return mal_vm_dictionary_read_string(mal_value_to_object(object_value), key_value, out, table);
}

// Out of line with the rooted slow path, which would otherwise give the stub hits a frame.
static __attribute__((noinline)) MalValue mal_vm_op_load_property_ic_uncached(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
) {
    // A cacheable key at a cold or same-key site fills and keeps the entry-hinted
    // own-table row; keys the site cannot cache, or one varying past its row, probe directly.
    bool cacheable = mal_ic_key_is_stable_string(key_value) &&
        (ic->mode != MAL_IC_MODE_OWN_TABLE || ic->key == key_value);
    MalValue entry;
    if (!cacheable && mal_vm_dictionary_try_read(object_value, key_value, &entry)) return entry;
    const MalObject *object = mal_vm_as_object(object_value);
    if (object != nullptr && mal_ic_key_is_stable_string(key_value) &&
        (ic->mode != MAL_IC_MODE_SHAPE || ic->shape != nullptr)) {
        // Compiled constants and the VM atoms used by shared rows can be distinct strings.
        MalValue stub_key = key_value;
        const MalString *name = mal_value_to_string(key_value);
        if (!name->property_atom) {
            MalString *atom = mal_vm_string_constant_atom(vm, name, false);
            if (atom != nullptr) {
                stub_key = mal_value_from_string(atom);
                if (vm->property_stub != nullptr) {
                    const MalPropertyStubEntry *own =
                        &vm->property_stub[mal_stub_hash(mal_object_shape(object), stub_key)];
                    if (own->shape == mal_object_shape(object) && own->key == stub_key) {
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
        vm, object_value, key_value, ic, false);
}

/**
 * An array receiver's string key that may name an element: index strings, such as for-in
 * keys over an array, name the same elements as numbers. A key that reads no element here,
 * including a name on its first, memoizing rejection, skips the stub for the complete
 * load, which answers it as well.
 */
static __attribute__((noinline)) MalValue mal_vm_op_load_property_ic_array_index(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
) {
    u32 index;
    MalValue element;
    if (mal_vm_string_to_array_index(mal_value_to_string(key_value), &index) &&
        mal_vm_array_try_get_proven_index(
            (const MalArrayObject *) mal_value_to_heap(object_value), index, &element)) {
        return element;
    }
    return mal_vm_op_load_property_ic_uncached(
        vm, object_value, key_value, ic);
}

MalValue mal_vm_op_load_property_ic(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
) {
    // The index parse takes an out-parameter, and so a frame; a name whose rejection is
    // memoized goes straight to the stub.
    if (mal_value_is_string(key_value) &&
        mal_value_is_heap_type(object_value, MAL_HEAP_ARRAY_OBJECT) &&
        !mal_value_to_string(key_value)->array_index_impossible) {
        return mal_vm_op_load_property_ic_array_index(
            vm, object_value, key_value, ic);
    }
    // Stub rows are keyed by atom identity, so any other string merely misses and a
    // hit needs neither key conversion nor rooting.
    const MalObject *object = mal_value_is_string(key_value) && vm->property_stub != nullptr
        ? mal_vm_as_own_slot_object(object_value) : nullptr;
    const MalPropertyStubEntry *e = object != nullptr
        ? mal_vm_load_stub_probe(vm->property_stub, object, key_value, ic) : nullptr;
    if (e != nullptr) return mal_vm_load_stub_hit(ic, object, key_value, e);
    return mal_vm_op_load_property_ic_uncached(
        vm, object_value, key_value, ic);
}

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

#define MAL_STATIC_LOAD_SET_COUNT 256

typedef struct MalStaticLoadSite {
    MalValue key;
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
    return mal_vm_get_cached(vm, receiver, mal_intrinsic_static_string_key(vm, name), out);
}

__attribute__((noinline)) bool mal_vm_get_cached(MalVm *vm, MalValue receiver, MalKey key, MalValue *out) {
    struct MalStaticLoadSites *table = vm->static_load_sites;
    if (table == nullptr) {
        table = calloc(1, sizeof(*table));
        if (table == nullptr || !mal_vm_register_runtime_cleanup(vm, mal_vm_static_load_sites_free)) {
            free(table);
            return mal_vm_get_property(vm, receiver, key, out);
        }
        vm->static_load_sites = table;
    }
    // A name that several kinds of object are asked for, such as `destroyed`, has a row for each.
    // Built-ins without a property of their own, such as promises and responses, share a shape.
    uptr kind = 0;
    if (mal_value_is_object(receiver)) {
        const MalObject *object = mal_value_to_object(receiver);
        kind = (uptr) mal_object_shape(object) ^ (uptr) mal_object_prototype(object);
    }
    u32 index = (u32) (((key.value ^ kind) * 0x9E3779B97F4A7C15ull) >> 32) & (MAL_STATIC_LOAD_SET_COUNT - 1);
    MalStaticLoadSite *set = table->sets[index];
    MalStaticLoadSite *site = &set[0];
    if (site->key != key.value) {
        site = &set[1];
        if (site->key != key.value) {
            // Alternating victims lets colliding option names keep their chain dependencies.
            // Registered rows must stay at the same address until eviction.
            site = &set[table->next[index]];
            table->next[index] ^= 1;
            mal_object_unregister_prototype_cache(&site->ic);
            *site = (MalStaticLoadSite) {.key = key.value};
        }
    }
    if (mal_vm_property_try_load_static(vm, receiver, &site->ic, out)) return true;
    *out = mal_vm_op_load_property_ic(vm, receiver, key.value, &site->ic);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

bool mal_vm_dictionary_try_overwrite(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, MalInlineCache *ic
) {
    MalTable *table = mal_vm_dictionary_receiver_table(object_value, key_value);
    if (table == nullptr || !table->string_keys) return false;
    MalObject *object = (MalObject *) mal_value_to_heap(object_value);
    if (mal_object_is_observed(object) ||
        object_value == vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) {
        return false;
    }
    void *entry = nullptr;
    u8 flags;
    if (table->process_environment) {
        if (ic == nullptr || !mal_value_is_string(value)) return false;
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
    return true;
}

/*
 * Receivers whose string-keyed own properties all live in MalObject storage, so
 * the shaped rows apply unchanged. Arrays (`length`), typed arrays (numeric
 * strings) and functions (lazy `prototype`) resolve some names elsewhere.
 */
static inline bool mal_vm_store_ic_receiver(MalValue value) {
    if (!mal_value_is_object(value)) return false;
    const MalHeapType type = mal_value_heap_type(value);
    return type == MAL_HEAP_OBJECT || mal_object_is_builtin_storage(type);
}

/**
 * Adds the property `key`, which the object's shape lacks, where an assignment only
 * appends a field: the new shape, or null with nothing done when it can do more.
 */
static MalShape *mal_vm_try_add_shaped(MalObject *object, MalKey key, MalValue value) {
    // A shape symbol is added here only where define_own would shape it: an
    // ordinary object without a public table, which can hold no older symbol.
    // A locked built-in's additions need define_own to accept them.
    if (!object->extensible || object->primordial_locked ||
        !(key.kind == MAL_KEY_SYMBOL
            ? object->header.type == MAL_HEAP_OBJECT && !object->is_arguments &&
                !object->watched_method_proto &&
                !mal_object_has_public_overflow(object) &&
                mal_object_shape(object) != mal_shape_dictionary_empty()
            : !mal_object_has_public_overflow(object) ||
                (mal_object_strings_shaped(object) &&
                 mal_object_shape(object) != mal_shape_dictionary_empty())) ||
        !mal_object_can_add_shaped_property(object) ||
        !mal_ic_key_is_stable_name(key.value) ||
        !mal_ic_can_apply_transition_store(object, key)) return nullptr;
    MalShape *child = mal_shape_add_property(
        mal_object_shape(object), key,
        (u8) (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
              MAL_PROPERTY_CONFIGURABLE));
    if (object->watched_method_proto) mal_invalidate_watched_key(object, key);
    mal_object_note_prototype_mutation(object);
    mal_object_append_shaped_field(object, child, value);
    return child;
}

/**
 * A named store on a plain object where no code runs: over a writable field, or a new field that
 * no prototype has a say in. Whoever builds its objects through [[Set]] repeats the same ones.
 */
static __attribute__((noinline)) bool mal_vm_set_plain(
    MalVm *vm, MalObject *object, MalKey key, MalValue value
) {
    if (!mal_ic_key_is_stable_name(key.value) || object->primordial_locked || object->watched_method_proto ||
        mal_value_from_object(object) == vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) return false;
    if (mal_object_add_cached(object, key, value)) return true;
    MalShape *shape = mal_object_shape(object);
    const i32 field = mal_shape_find(shape, key, MAL_SHAPE_FIND_SET_OWN);
    if (field >= 0) {
        if (!mal_vm_can_overwrite_data(shape->props[field].attrs)) return false;
        mal_object_note_prototype_overwrite(object, key.value);
        mal_object_field_store(object, shape->props[field].slot, value);
        return true;
    }
    if (mal_vm_try_add_shaped(object, key, value) == nullptr) return false;
    mal_object_note_added_property(object, shape, key);
    return true;
}

static bool mal_vm_store_accessor_slot(
    MalVm *vm, MalValue receiver, MalValue key, MalValue value, bool strict,
    const MalInlineCache *ic
) {
    const MalObject *object = mal_vm_as_own_slot_object(receiver);
    u32 slot;
    if (object == nullptr || !mal_ic_own_accessor_slot(object, ic, key, &slot)) return false;
    MalValue setter = mal_object_shaped_accessors(object, slot).setter;
    if (object->primordial_locked || mal_value_is_empty(setter)) return false;
    if (mal_value_is_callable(setter)) {
        MalCompletion completion = mal_vm_call_value(vm, setter, receiver, &value, 1);
        if (completion.kind != MAL_COMPLETION_NORMAL) vm->completion = completion;
    } else if (strict) {
        mal_error_throw_refused(vm, receiver, mal_key_from_value(key), MAL_REFUSED_SET);
    }
    return true;
}

/** Has a store find the field here the next time, unless the field has a type that a store has to look at. */
static inline void mal_vm_record_own_field(
    MalInlineCache *ic, const MalShape *shape, MalValue key, const MalShapeProp *prop
) {
    if (!prop->typed) mal_vm_record_own_slot(ic, shape, key, prop->slot);
}

static void mal_vm_op_store_object_property_ic(
    MalVm *vm, MalValue object_value, MalValue key_value, const MalKey *converted_key,
    MalValue value, bool strict, MalInlineCache *ic
) {
    MalObject *object = (MalObject *) mal_value_to_heap(object_value);
    if (ic->mode == MAL_IC_MODE_OWN_ACCESSOR_SLOT &&
        mal_vm_store_accessor_slot(vm, object_value, key_value, value, strict, ic)) return;
    MalValue setter;
    if (ic->mode == MAL_IC_MODE_INHERITED_SETTER &&
        mal_vm_inherited_accessor_row_holds(object_value, key_value, ic, &setter)) {
        MalCompletion completion = mal_vm_call_value(vm, setter, object_value, &value, 1);
        if (completion.kind != MAL_COMPLETION_NORMAL) vm->completion = completion;
        return;
    }
    if (ic->mode == MAL_IC_MODE_SHAPE && mal_object_shape(object) == ic->shape &&
        key_value == ic->key) {
        MAL_PERF_COUNT(ic_store_slow_mono_hits);
        mal_object_note_prototype_overwrite(object, key_value);
        mal_object_field_store(object, ic->slot, value);
        return;
    }
    // Polymorphic overflow: an alternate shape for the same key. Entries are only
    // added for writable data slots (below), so this overwrite is sound.
    if (ic->mode == MAL_IC_MODE_SHAPE && ic->poly_count > 0 && key_value == ic->key) {
        for (u8 i = 0; i < ic->poly_count; i++) {
            if (mal_object_shape(object) == ic->poly_shape[i]) {
                u8 slot = mal_ic_poly_slot(ic, i);
                mal_object_note_prototype_overwrite(object, key_value);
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
                mal_stub_hash(mal_object_shape(object), key_value)];
        if (stub->shape == mal_object_shape(object) && stub->key == key_value &&
            mal_vm_can_overwrite_data(stub->attrs)) {
            MAL_PERF_COUNT(ic_store_mega_hits);
            mal_object_note_prototype_overwrite(object, key_value);
            mal_object_field_store(object, stub->slot, value);
            return;
        }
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
        i32 idx = mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_STORE_IC);
        // A store to a writable data slot cannot run a setter or change the shape.
        if (idx >= 0 && mal_vm_can_overwrite_data(mal_object_shape(object)->props[idx].attrs)) {
            const MalShapeProp *prop = &mal_object_shape(object)->props[idx];
            // Canonical string atoms and shape symbols share the VM/cache lifetime.
            // Accumulate alternate shapes (polymorphic sites) like the load path.
            if (mal_ic_key_is_stable_name(key_value)) {
                mal_vm_record_own_field(ic, mal_object_shape(object), key_value, prop);
                mal_vm_stub_note_own(vm, mal_object_shape(object), key_value, prop);
            }
            mal_object_note_prototype_overwrite(object, key.value);
            mal_object_field_store(object, prop->slot, value);
            return;
        }
        if (idx >= 0 && mal_ic_key_is_stable_name(key_value) &&
            (mal_object_shape(object)->props[idx].attrs & (MAL_PROPERTY_ACCESSOR | MAL_SHAPE_DEFERRED_DATA)) ==
                MAL_PROPERTY_ACCESSOR) {
            mal_ic_record_own_slot(ic, mal_object_shape(object), key_value, mal_object_shape(object)->props[idx].slot,
                MAL_IC_MODE_OWN_ACCESSOR_SLOT);
        }
        MalShape *source = mal_object_shape(object);
        MalShape *child = idx < 0 && mal_ic_key_is_stable_name(key_value)
            ? mal_vm_try_add_shaped(object, key, value) : nullptr;
        if (child != nullptr) {
            // Only sites already serving another key or shape read the table, and
            // every symbol site, since it fills no transition row.
            if (ic->shape != nullptr || shape_symbol) {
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
    if (mal_object_shape(object) == ic->shape) {
        *slot_out = ic->slot;
        return true;
    }
    for (u8 i = 0; i < ic->poly_count; i++) {
        if (mal_object_shape(object) == ic->poly_shape[i]) {
            *slot_out = mal_ic_poly_slot(ic, i);
            return true;
        }
    }
    return false;
}

static void mal_vm_callable_store_slot(MalObject *object, MalValue key, u32 slot, MalValue value) {
    mal_object_note_prototype_overwrite(object, key);
    mal_object_field_store_shaped(object, slot, value);
}

/*
 * A callable keeps its named own properties in shaped MalObject storage like a plain
 * object, so overwriting a writable data slot its shape lists is the whole [[Set]], and
 * the site's shape row then serves later stores. Additions and inherited setter rows
 * stay with the general path: a key the shape doesn't list may still be an own property
 * installed lazily, such as an ordinary function's `prototype`.
 */
static bool mal_vm_callable_try_store_own_slot(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict, MalInlineCache *ic
) {
    if ((object_value & MAL_VALUE_CLASS_MASK) != MAL_VALUE_CALLABLE ||
        !mal_ic_key_is_stable_string(key_value)) {
        return false;
    }
    MalObject *object = (MalObject *) mal_value_to_heap(object_value);
    u32 slot;
    if (key_value == ic->key && mal_vm_callable_store_row_slot(object, ic, &slot)) {
        MAL_PERF_COUNT(ic_store_slow_mono_hits);
        mal_vm_callable_store_slot(object, key_value, slot, value);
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
    i32 idx = mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_STORE_IC);
    if (idx < 0) return false;
    const MalShapeProp *prop = &mal_object_shape(object)->props[idx];
    if ((prop->attrs & (MAL_PROPERTY_ACCESSOR | MAL_SHAPE_DEFERRED_DATA)) == MAL_PROPERTY_ACCESSOR &&
        !mal_value_is_empty(mal_object_field_load_shaped(object, prop->slot))) {
        mal_ic_record_own_slot(ic, mal_object_shape(object), key_value, prop->slot, MAL_IC_MODE_OWN_ACCESSOR_SLOT);
        return mal_vm_store_accessor_slot(vm, object_value, key_value, value, strict, ic);
    }
    if (!mal_vm_can_overwrite_data(prop->attrs)) return false;
    slot = prop->slot;
    mal_vm_record_own_slot(ic, mal_object_shape(object), key_value, slot);
    mal_vm_callable_store_slot(object, key_value, slot, value);
    return true;
}

/** Whether a store at a site can go to this slot by itself: the key stays what it is and the field has no type. */
static inline bool mal_ic_can_adopt_slot(MalValue key, const MalShape *shape, u32 slot) {
    return mal_ic_key_is_stable_string(key) && !mal_layout_types_slot(shape, slot);
}

bool mal_vm_array_try_store_length(const MalVm *vm, MalValue object_value, MalValue key_value, MalValue value) {
    if (!mal_value_is_heap_type(object_value, MAL_HEAP_ARRAY_OBJECT) ||
        !mal_value_is_int32(value) || mal_value_to_i32(value) < 0 ||
        key_value != mal_value_from_string(mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_LENGTH))) return false;
    MalArrayObject *array = (MalArrayObject *) mal_value_to_heap(object_value);
    // Configurable dense elements cannot block a shrink, so the write always succeeds.
    if (!array->length_writable || array->dense_deopted || !array->dense_elements_configurable ||
        array->object.is_prototype) return false;
    mal_array_object_set_dense_length(&vm->heap, array, (u32) mal_value_to_i32(value));
    return true;
}

/** Whether nothing from `at` up the chain has a property under a number, or answers for one in another way. */
static bool mal_vm_chain_lacks_numbers(const MalObject *at) {
    for (; at != nullptr; at = mal_object_prototype(at)) {
        if (at->header.type != MAL_HEAP_OBJECT) return false;
        const MalTable *table = mal_object_overflow(at);
        if (table != nullptr && table->index_keys) return false;
    }
    return true;
}

bool mal_vm_object_try_read_number(const MalObject *object, u32 index, MalValue *out) {
    const MalTable *table = mal_object_overflow(object);
    if (table != nullptr && table->index_keys) {
        const MalPropertyRead read = mal_property_read_index(table, index);
        *out = read.value;
        if (read.kind == MAL_PROPERTY_READ_DATA) return true;
        if (read.kind != MAL_PROPERTY_READ_MISSING) return false;
    }
    *out = MAL_VALUE_UNDEFINED;
    return mal_vm_chain_lacks_numbers(mal_object_prototype(object));
}

bool mal_vm_object_try_store_number(MalObject *object, u32 index, MalValue value) {
    if (object->primordial_locked || object->watched_method_proto || object->fast_elements_proto ||
        mal_object_is_observed(object)) return false;
    MalTable *table = mal_object_overflow(object);
    if (table != nullptr && table->process_environment) return false;
    if (table != nullptr && table->index_keys) {
        const MalTableLookup own = mal_table_lookup_index(table, index);
        if (own.present) {
            if (!mal_vm_can_overwrite_data(mal_table_entry_property_flags(table, own.entry))) return false;
            mal_table_entry_set_value(table, own.entry, value);
            mal_gc_card(&object->header, value);
            return true;
        }
    }
    if (!object->extensible || !mal_vm_chain_lacks_numbers(mal_object_prototype(object))) return false;
    const MalKey key = mal_key_index(index);
    if (table != nullptr && table->index_keys) {
        object->overflow_private_only = false;
        table->as_made = false;
        mal_table_append_new_data(table, key, value,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_gc_card(&object->header, value);
        return true;
    }
    const MalPropertyDesc desc = mal_intrinsic_data_desc(
        value, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    return mal_object_define_own(object, key, &desc) == MAL_DEFINE_OWN_APPLIED;
}

static __attribute__((noinline)) void mal_vm_op_store_property_ic_slow(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict, MalInlineCache *ic
) {
    // Setter rows hit before key conversion; the caller has rooted its operands.
    if (ic->mode == MAL_IC_MODE_OWN_ACCESSOR_SLOT &&
        mal_vm_store_accessor_slot(vm, object_value, key_value, value, strict, ic)) return;
    MalValue setter;
    if (ic->mode == MAL_IC_MODE_INHERITED_SETTER &&
        mal_vm_inherited_accessor_row_holds(object_value, key_value, ic, &setter)) {
        MalCompletion completion = mal_vm_call_value(vm, setter, object_value, &value, 1);
        if (completion.kind != MAL_COMPLETION_NORMAL) vm->completion = completion;
        return;
    }
    if (mal_vm_array_try_store_length(vm, object_value, key_value, value)) return;
    if (mal_vm_dictionary_try_overwrite(vm, object_value, key_value, value, ic)) return;
    MAL_PERF_COUNT(ic_store_fallbacks);
    if (!mal_vm_store_ic_receiver(object_value)) {
        if (mal_vm_callable_try_store_own_slot(vm, object_value, key_value, value, strict, ic)) return;
        if (mal_ic_key_is_stable_string(key_value) &&
            (mal_value_is_array_object(object_value) ||
             (object_value & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE)) {
            MalObject *object = mal_value_to_object(object_value);
            MalKey key;
            if (!object->primordial_locked && !object->watched_method_proto &&
                mal_vm_string_to_property_key(vm, key_value, &key) &&
                key.kind == MAL_KEY_STRING && mal_ic_chain_object_admits(object, key)) {
                if (mal_object_storage_is_borrowed(object)) {
                    mal_object_materialize_borrowed_storage(object);
                }
                if (mal_vm_object_try_store(object, key.value, value, ic)) return;
                mal_vm_op_store_object_property_ic(
                    vm, object_value, key.value, &key, value, strict, ic);
                return;
            }
        }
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
        !mal_object_is_observed(receiver) &&
        object_value != vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) {
        const MalPropertyStubEntry *stub =
            &vm->property_stub[mal_stub_hash(mal_object_shape(receiver), key_value)];
        if (stub->shape == mal_object_shape(receiver) && stub->key == key_value &&
            mal_vm_can_overwrite_data(stub->attrs)) {
            MAL_PERF_COUNT(ic_store_mega_hits);
            // Adopt a key on its second consecutive stub hit, as computed-key loads do,
            // so a site whose key changes once per phase serves it inline again.
            if (mal_ic_can_adopt_slot(key_value, mal_object_shape(receiver), stub->slot) &&
                (ic->megamorphic || ic->value == key_value)) {
                mal_vm_record_own_slot(ic, mal_object_shape(receiver), key_value, stub->slot);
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
                mal_object_append_shaped_field(object, child, value);
                return;
            }
        }
    }
    mal_vm_op_store_property_ic_slow(vm, object_value, key_value, value, strict, ic);
}

static __attribute__((noinline)) void mal_vm_op_store_property_named_slow(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict
) {
    MalObject *object = mal_value_to_object(object_value);
    if (mal_vm_dictionary_try_overwrite(vm, object_value, key_value, value, nullptr)) return;
    MalKey key;
    if (mal_value_is_symbol(key_value)) {
        key = mal_key_from_value(key_value);
    } else if (!mal_vm_string_to_property_key(vm, key_value, &key)) {
        return;
    }
    if ((key.kind == MAL_KEY_STRING || mal_ic_key_is_shape_symbol(key_value)) &&
        !object->is_arguments && !object->primordial_locked &&
        object_value != vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) {
        MalShape *shape = mal_object_shape(object);
        i32 index = mal_shape_find(shape, key, MAL_SHAPE_FIND_STORE_IC);
        if (index >= 0 && mal_vm_can_overwrite_data(shape->props[index].attrs)) {
            const MalShapeProp *prop = &shape->props[index];
            if (mal_ic_key_is_stable_name(key.value)) mal_vm_stub_note_own(vm, shape, key.value, prop);
            mal_object_note_prototype_overwrite(object, key.value);
            mal_object_field_store(object, prop->slot, value);
            return;
        }
        if (index < 0 && mal_vm_try_add_shaped(object, key, value) != nullptr) {
            mal_object_note_added_property(object, shape, key);
            return;
        }
    }
    mal_vm_op_store_property_keyed(vm, object_value, key, value, strict);
}

/*
 * A store under a name that the program just made. The tables know it by its atom, and the
 * search for that is apart so that the other stores need no frame.
 */
static __attribute__((noinline)) void mal_vm_op_store_property_made(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict
) {
    MalKey name;
    if (mal_vm_to_property_query(vm, key_value, &name)) {
        if (name.kind == MAL_KEY_STRING && name.value != key_value) {
            mal_vm_op_store_property_named(vm, object_value, name.value, value, strict);
            return;
        }
        if (name.kind == MAL_KEY_INDEX) {
            MalObject *object = mal_value_to_object(object_value);
            // Overflow names must still get the direct string overwrite probe.
            if (mal_object_strings_shaped(object)) {
                if (!mal_vm_object_try_store_number(object, mal_key_index_value(name), value))
                    mal_vm_op_store_property_keyed(vm, object_value, name, value, strict);
                return;
            }
        }
    }
    mal_vm_op_store_property_named_slow(vm, object_value, key_value, value, strict);
}

/*
 * The keys of a computed store vary, so it asks the tables that all sites share instead of
 * keeping a row. Objects whose stores have more to do than change a field take the slow path.
 */
void mal_vm_op_store_property_named(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict
) {
    MalObject *object = mal_value_to_object(object_value);
    const bool is_string = mal_value_is_string(key_value);
    if (is_string && !mal_value_to_string(key_value)->array_index_impossible) {
        u32 index;
        if (mal_vm_string_try_short_index(mal_value_to_string(key_value), &index) &&
            mal_object_strings_shaped(object)) {
            if (!mal_vm_object_try_store_number(object, index, value))
                mal_vm_op_store_property_keyed(vm, object_value, mal_key_index(index), value, strict);
            return;
        }
    }
    if (vm->property_stub != nullptr && !mal_object_is_observed(object) &&
        object_value != vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) {
        const MalPropertyStubEntry *own =
            &vm->property_stub[mal_stub_hash(mal_object_shape(object), key_value)];
        if (own->shape == mal_object_shape(object) && own->key == key_value &&
            mal_vm_can_overwrite_data(own->attrs)) {
            mal_object_field_store_shaped(object, own->slot, value);
            return;
        }
        if (is_string && !mal_ic_key_is_stable_string(key_value)) {
            MalString *atom = mal_vm_memoized_atom(vm, mal_value_to_string(key_value));
            if (atom == nullptr) {
                mal_vm_op_store_property_made(vm, object_value, key_value, value, strict);
                return;
            }
            key_value = mal_value_from_string(atom);
            own = &vm->property_stub[mal_stub_hash(mal_object_shape(object), key_value)];
            if (own->shape == mal_object_shape(object) && own->key == key_value &&
                mal_vm_can_overwrite_data(own->attrs)) {
                mal_object_field_store_shaped(object, own->slot, value);
                return;
            }
        }
        if (mal_value_is_symbol(key_value)) {
            if (mal_object_add_cached(object, mal_key_from_value(key_value), value)) return;
        } else {
            MalShape *child = mal_object_cached_string_add_shape(vm->isolate, object, key_value);
            if (child != nullptr) {
                mal_object_append_shaped_field(object, child, value);
                return;
            }
        }
    }
    mal_vm_op_store_property_named_slow(vm, object_value, key_value, value, strict);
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
        mal_error_throw_nullish(vm, object_value, key_value, false);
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
            mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_SET);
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
            mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_SET);
        }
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
                    mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_SET);
                }
                return;
            }
            mal_typed_array_object_set(vm, array, mal_key_index_value(key), value);
            return;
        } else if (key.kind == MAL_KEY_STRING &&
                   mal_vm_string_is_canonical_numeric_index(vm, mal_value_to_string(key.value))) {
            if (array->buffer->immutable) {
                if (strict) {
                    mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_SET);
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
        mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_SET);
    }
}

// Set with an already-evaluated key and the assignment site's strictness.
// Callers propagate any throw through vm->completion.
void mal_vm_op_store_property(MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict) {
    if (mal_value_is_nil(object_value)) {
        mal_error_throw_nullish(vm, object_value, key_value, true);
        return;
    }
    MalKey key;
    if (!mal_vm_value_to_property_key(vm, key_value, &key)) {
        return;
    }
    mal_vm_op_store_property_keyed(vm, object_value, key, value, strict);
}

// For a super assignment, look up the controlling descriptor on the
// home object's prototype and write through the receiver.
void mal_vm_op_store_super_property(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, MalValue receiver, bool strict
) {
    if (mal_value_is_nil(object_value)) {
        mal_error_throw_nullish(vm, object_value, key_value, true);
        return;
    }
    MalKey key;
    if (!mal_vm_value_to_property_key(vm, key_value, &key)) {
        return;
    }

    if (!mal_vm_set_property(vm, object_value, key, value, receiver) && strict) {
        // The receiver only refuses what the prototype chain leaves to it.
        MalPropertyResolution found = {0};
        if (mal_value_is_object(object_value))
            found = mal_object_resolve_property(mal_value_to_object(object_value), key);
        bool inherited = found.found && !(found.desc.flags & MAL_PROPERTY_WRITABLE);
        mal_error_throw_refused(vm, inherited ? object_value : receiver, key, MAL_REFUSED_SET);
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
        MalInlineCache row = {.shape = mal_object_shape(base), .key = site_key, .proto_object = {base, holder}};
        if (own.desc.flags & MAL_PROPERTY_ACCESSOR) {
            row.mode = MAL_IC_MODE_SUPER_GETTER;
            row.value = own.desc.getter;
        } else if (own.entry != nullptr) {
            row.mode = MAL_IC_MODE_SUPER_TABLE;
            row.entry = own.entry;
            const MalTableEntry *entry = mal_table_handle_row(mal_object_overflow(holder), own.entry);
            row.table_key_identity = entry->key & MAL_TABLE_IDENTITY_MASK;
        } else {
            i32 index = mal_shape_find(mal_object_shape(holder), key, MAL_SHAPE_FIND_LOAD_IC);
            if (index < 0) return false;
            row.mode = MAL_IC_MODE_SUPER_SLOT;
            row.slot = mal_object_shape(holder)->props[index].slot;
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
        mal_error_throw_nullish(vm, base, key_value, false);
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

MalArrayObject *mal_vm_shape_key_list(MalVm *vm, MalShape *shape) {
    if (shape->for_in_keys != nullptr) return shape->for_in_keys;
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
    if (shape != mal_shape_dictionary_empty()) mal_shape_retain_for_in_keys(shape, array);
    return array;
}

// A trap can go on giving proxies for ever.
#define MAL_FOR_IN_PROXY_LIMIT 100000

/** Takes a walk of a prototype chain one step further. False when a trap throws. */
static bool mal_for_in_advance(MalVm *vm, MalValue *at, u32 *proxies) {
    if (!mal_value_is_proxy_object(*at)) {
        MalObject *prototype = mal_object_get_prototype(mal_value_to_object(*at));
        *at = prototype == nullptr ? mal_value_new_null() : mal_value_from_object(prototype);
        return true;
    }
    if (++*proxies > MAL_FOR_IN_PROXY_LIMIT) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return false;
    }
    MalValue prototype;
    if (!mal_proxy_traps.get_prototype_of(vm, mal_value_to_proxy_object(*at), &prototype)) return false;
    *at = prototype;
    return true;
}

/**
 * Adds the names of a proxy that no nearer object has. Whether one is enumerable is asked
 * when the loop gets to it. False when a trap throws.
 */
static bool mal_for_in_proxy_keys(
    MalVm *vm, MalProxyObject *proxy, MalArrayObject *result, MalObject *seen, u32 *count
) {
    MalValue live[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, live, countof(live));
    const MalPropertyDesc marker = mal_intrinsic_data_desc(mal_value_new_undefined(), 0);
    bool ok = mal_proxy_traps.own_property_keys(vm, proxy, &live[0]);
    const u32 key_count = ok ? mal_array_object_length(mal_value_to_array_object(live[0])) : 0;
    for (u32 i = 0; ok && i < key_count; i++) {
        MalKey key;
        ok = mal_vm_get_property(vm, live[0], mal_key_index(i), &live[1]);
        if (!ok || !mal_value_is_string(live[1])) continue;
        ok = mal_vm_value_to_property_key(vm, live[1], &key);
        if (!ok || mal_object_get_own(seen, key).present) continue;
        mal_object_define_own(seen, key, &marker);
        mal_array_object_store(result, mal_key_index((*count)++), live[1]);
    }
    mal_gc_unroot(&span);
    return ok;
}

/** Whether a chain has nothing but objects whose every change advances the epoch. */
static bool mal_for_in_chain_is_plain(const MalObject *head) {
    for (const MalObject *at = head; at != nullptr; at = mal_object_prototype(at)) {
        if (at->header.type != MAL_HEAP_OBJECT && at->header.type != MAL_HEAP_ARRAY_OBJECT) return false;
    }
    return true;
}

static void mal_for_in_remember(MalVm *vm, const MalObject *object, MalArrayObject *keys) {
    const u64 epoch = mal_prototype_chain_epoch;
    if (epoch == 0 || !mal_for_in_chain_is_plain(mal_object_prototype(object))) return;
    if (vm->for_in_lists == nullptr) {
        vm->for_in_lists = calloc(MAL_FOR_IN_LIST_COUNT, sizeof(MalForInList));
        if (vm->for_in_lists == nullptr) return;
    }
    bool held;
    MalForInList *row = mal_for_in_list_of(vm, object, &held);
    if (!held && row->epoch == epoch) vm->for_in_lists[(usize) (row - vm->for_in_lists) ^ 1] = *row;
    *row = (MalForInList) {
        .shape = mal_object_shape(object),
        .prototype = mal_object_prototype(object),
        .epoch = epoch,
        .keys = keys,
    };
}

MalValue mal_for_in_keys(MalVm *vm, MalValue source) {
    // Shaped storage holds string and symbol keys only, in insertion order, so the keys of a
    // plain object without overflow follow from its shape and its prototypes.
    const bool shaped = mal_value_is_heap_type(source, MAL_HEAP_OBJECT) &&
        mal_object_overflow(mal_value_to_object(source)) == nullptr;
    if (shaped) {
        MalObject *object = mal_value_to_object(source);
        MalShape *shape = mal_object_shape(object);
        MalArrayObject *own = shape->for_in_keys;
        if (own != nullptr) {
            const MalObject *prototype = mal_object_prototype(object);
            // Null and the locked intrinsic Object prototype contribute no enumerable names.
            if (prototype == nullptr
#if MAL_PRIMORDIALS_LOCKED
                || (mal_vm_is_intrinsic(vm, prototype, MAL_INTRINSIC_OBJECT_PROTOTYPE) &&
                    mal_object_is_locked_primordial(prototype))
#endif
            ) return mal_value_from_array_object(own);
        }
        if (vm->for_in_lists != nullptr) {
            bool held;
            const MalForInList *row = mal_for_in_list_of(vm, object, &held);
            if (held) return mal_value_from_array_object(row->keys);
        }
        if (mal_for_in_own_keys_suffice(&vm->heap, object)) {
            MalArrayObject *keys = mal_vm_shape_key_list(vm, shape);
            mal_for_in_remember(vm, object, keys);
            return mal_value_from_array_object(keys);
        }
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
                mal_vm_throw_uninitialized(vm, ns->exports[i].name);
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

    // The traps of a proxy run JavaScript, which may collect what only this walk holds.
    MalValue live[] = {
        mal_value_from_array_object(result), mal_value_from_object(seen), source,
    };
    MalRootSpan span;
    mal_gc_root(&span, live, countof(live));
    u32 proxies = 0;
    while (mal_value_is_object(live[2])) {
        if (mal_value_is_proxy_object(live[2])) {
            if (!mal_for_in_proxy_keys(
                    vm, mal_value_to_proxy_object(live[2]), result, seen, &count) ||
                !mal_for_in_advance(vm, &live[2], &proxies)) break;
            continue;
        }
        MalObject *current = mal_value_to_object(live[2]);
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

        // An array's `length` is no table entry either, and it hides an inherited one.
        if (current->header.type == MAL_HEAP_ARRAY_OBJECT) {
            mal_object_define_own(seen, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH), &marker);
        }
        // Nor is the `prototype` of a function, until something reads it.
        mal_vm_prepare_script_function_own_keys(vm, mal_value_from_object(current));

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
        mal_for_in_advance(vm, &live[2], &proxies);
    }

    if (shaped) mal_for_in_remember(vm, mal_value_to_object(source), result);
    mal_gc_unroot(&span);
    return mal_value_from_array_object(result);
}

/**
 * Whether the nearest object of a chain that has the key has it enumerable, for a chain
 * with a proxy, whose names came without that answer. A trap that throws sets
 * vm->completion.
 */
static bool mal_for_in_has_past_proxy(MalVm *vm, MalValue source, MalKey key) {
    MalValue live[] = {source, key.value};
    MalRootSpan span;
    mal_gc_root(&span, live, countof(live));
    u32 proxies = 0;
    bool enumerable = false;
    while (mal_value_is_object(live[0])) {
        bool present;
        MalPropertyDesc desc;
        if (!mal_vm_get_own_property(vm, live[0], key, &present, &desc)) break;
        if (present) {
            enumerable = (desc.flags & MAL_PROPERTY_ENUMERABLE) != 0;
            break;
        }
        if (!mal_for_in_advance(vm, &live[0], &proxies)) break;
    }
    mal_gc_unroot(&span);
    return enumerable;
}

bool mal_for_in_has_slow(MalVm *vm, MalValue source, MalValue key_value) {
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
    if (mal_value_is_object(source)) {
        for (MalObject *at = mal_value_to_object(source); at != nullptr; at = mal_object_get_prototype(at)) {
            if (at->header.type == MAL_HEAP_PROXY_OBJECT) return mal_for_in_has_past_proxy(vm, source, key);
        }
        return mal_vm_has_property(vm, source, key);
    }
    // A primitive's own keys are its immutable string indices; the rest are inherited.
    if (mal_value_is_string(source) && key.kind == MAL_KEY_INDEX &&
        mal_key_index_value(key) < mal_string_length(mal_value_to_string(source))) {
        return true;
    }
    u8 prim_kind = mal_vm_primitive_method_kind(source);
    return prim_kind != 0 &&
        mal_vm_has_property(vm, vm->intrinsics[mal_vm_primitive_method_proto_slot(prim_kind)], key);
}

/** A failed delete throws TypeError in strict mode. */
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
        mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_DELETE);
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

static void mal_vm_throw_undeclared_name(MalVm *vm, MalValue name) {
    mal_error_throw_words(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, "%1 is not defined", name, name);
}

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

void mal_vm_declare_global_lexical_cell(
    MalVm *vm, MalString *name, MalValue *cell, bool immutable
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
    environment->bindings[environment->count++] = (MalGlobalBinding) {
        .name = name, .cell = cell, .immutable = immutable,
    };
}

void mal_vm_check_global_lexical(MalVm *vm, MalString *name) {
    MalObject *global_object;
    MalPropertyLookup own = mal_vm_global_own_lookup(vm, mal_vm_global_key(name), &global_object);
    if (mal_vm_global_lexical_binding(vm, name) != nullptr ||
        (own.present && (mal_property_flags_locked_primordial(own.desc.flags) ||
                         !(own.desc.flags & MAL_PROPERTY_CONFIGURABLE)))) {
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

#if MAL_REALMS
void mal_vm_declare_owned_global_lexical_cell(
    MalVm *vm, MalString *name, MalValue *cell, bool immutable, MalHeapHeader *owner
) {
    mal_vm_declare_global_lexical_cell(vm, name, cell, immutable);
    MalGlobalEnvironment *environment = mal_vm_global_environment(vm);
    environment->bindings[environment->count - 1].owner = owner;
}
#endif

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
            mal_object_note_prototype_mutation(global_object);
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

static void mal_vm_define_copied_property(MalObject *target, MalKey key, MalValue value) {
    MalPropertyDesc data = mal_intrinsic_data_desc(
        value, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(target, key, &data);
}

static bool mal_vm_copy_excludes(MalKey key, const MalKey *excluded, i32 count) {
    for (i32 i = 0; i < count; i++) {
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
    const MalObject *ordinary = mal_value_is_heap_type(source, MAL_HEAP_OBJECT)
        ? mal_value_to_object(source) : nullptr;
    for (usize index = 0; ok && index < keys.count; index++) {
        MalKey key = keys.keys[index];
        if (mal_vm_copy_excludes(key, excluded, excluded_count)) continue;
        MalPropertyDesc desc;
        if (ordinary != nullptr) {
            MalPropertyLookup own = mal_object_get_own(ordinary, key);
            if (!own.present) continue;
            desc = own.desc;
        } else {
            bool present;
            ok = mal_vm_get_own_property(vm, source, key, &present, &desc);
            if (!ok || !present) continue;
        }
        if (!(desc.flags & MAL_PROPERTY_ENUMERABLE)) continue;
        // An ordinary data descriptor already supplies the result of [[Get]].
        MalValue value = desc.value;
        if (ordinary == nullptr || (desc.flags & MAL_PROPERTY_ACCESSOR)) {
            ok = mal_vm_get_property(vm, source, key, &value);
        }
        if (ok) mal_vm_define_copied_property(mal_value_to_object(target), key, value);
    }
    mal_rooted_key_snapshot_dispose(&keys);
    mal_gc_unroot(&root);
    return ok;
}

// An overflow descriptor can become enumerable without changing the shape.
// Recheck the table before copying from a cached shaped key list.
static bool mal_vm_copy_keys_are_shaped(const MalObject *source) {
    if (source->is_arguments || mal_object_shape(source) == nullptr) return false;
    if (!mal_object_has_public_overflow(source)) return true;
    return mal_object_shape(source)->inline_count != 0 &&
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
        MalShape *source_shape = mal_object_shape(source_object);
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
                mal_gc_unroot(&excluded_span);
                return result;
            }
        }
    }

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

/** Whether the fields of an object of `source_shape` can go behind `prefix` in one go, in `cached` if so. */
static MAL_RARELY_RUN bool mal_vm_plan_shape_copy(
    MalShapeCopyCacheEntry *cached, MalShape *source_shape, MalShape *prefix
) {
    const u32 source_count = source_shape->inline_count;
    const u8 default_attrs = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
        MAL_PROPERTY_CONFIGURABLE;
    u8 source_slots[MAL_SHAPE_MAX_INLINE_SLOTS];
    u8 replaced_slots[MAL_SHAPE_MAX_INLINE_SLOTS];
    u32 count = 0;
    u32 replaced = 0;
    bool identity = true;
    bool reusable_shape = prefix == source_shape->tree_root;
    for (u32 i = 0; i < source_count; ++i) {
        const MalShapeProp *prop = &source_shape->props[i];
        reusable_shape &= prop->attrs == default_attrs;
        if (!(prop->attrs & MAL_PROPERTY_ENUMERABLE)) continue;
        if (prop->attrs & MAL_PROPERTY_ACCESSOR) return false;
        const i32 held = prefix->inline_count == 0 ? -1
            : mal_shape_find(prefix, mal_key_from_value(prop->key), MAL_SHAPE_FIND_DEFINE_OWN);
        if (held >= 0) {
            if (prefix->props[held].attrs != default_attrs || replaced == sizeof(replaced_slots) / 2) return false;
            replaced_slots[2 * replaced] = (u8) prop->slot;
            replaced_slots[2 * replaced++ + 1] = (u8) prefix->props[held].slot;
            continue;
        }
        source_slots[count] = (u8) prop->slot;
        identity &= prop->slot == count;
        count++;
    }
    if (count + 2 * replaced > MAL_SHAPE_MAX_INLINE_SLOTS) return false;
    MalShape *result_shape = source_shape;
    if (!reusable_shape) {
        // New prefix combinations follow the ordinary object's shape growth bound.
        if (count > MAL_SHAPE_MAX_INLINE_SLOTS - prefix->slot_end ||
            (prefix->inline_count != 0 && prefix->inline_count + count > MAL_SHAPE_ORDINARY_SLOTS))
            return false;
        result_shape = prefix;
        for (u32 i = 0; i < source_count; ++i) {
            const MalShapeProp *prop = &source_shape->props[i];
            if (!(prop->attrs & MAL_PROPERTY_ENUMERABLE)) continue;
            MalKey key = mal_key_from_value(prop->key);
            if (replaced != 0 && mal_shape_find(prefix, key, MAL_SHAPE_FIND_DEFINE_OWN) >= 0) continue;
            result_shape = mal_shape_add_property(result_shape, key, default_attrs);
        }
    }
    MalShapeAppendPlan plan = {.source = prefix, .final = prefix};
    if (count != 0 ? !mal_object_append_plan_init(&plan, prefix, result_shape, count) : replaced == 0) return false;
    *cached = (MalShapeCopyCacheEntry) {
        .source_shape = source_shape,
        .append_plan = plan,
        .count = (u8) count,
        .replaced = (u8) replaced,
        .identity_projection = identity,
    };
    memcpy(cached->source_slots, source_slots, count);
    memcpy(cached->source_slots + count, replaced_slots, 2 * replaced);
    return true;
}

static MalShapeCopyCacheEntry *mal_vm_shape_copy_plan(
    MalVm *vm, const MalObject *source, MalShape *prefix
) {
    if (!mal_vm_copy_keys_are_shaped(source)) return nullptr;
    MalShape *source_shape = mal_object_shape(source);
    if (source_shape->inline_count == 0 || mal_object_fields(source) == nullptr) return nullptr;
    // Two copies that take turns each keep their plan, which costs far more to make than to find.
    const uptr home = (((uptr) prefix >> 4) ^ ((uptr) source_shape >> 4)) & (MAL_SHAPE_COPY_CACHE_CAPACITY - 1);
    for (uptr way = 0; way < 2; way++) {
        MalShapeCopyCacheEntry *row = &vm->shape_copy_cache[home ^ way];
        if (row->source_shape == source_shape && row->append_plan.source == prefix)
            return row->append_plan.final != nullptr ? row : nullptr;
    }
    MalShapeCopyCacheEntry *cached = &vm->shape_copy_cache[home];
    if (cached->append_plan.final != nullptr) vm->shape_copy_cache[home ^ 1] = *cached;
    if (mal_vm_plan_shape_copy(cached, source_shape, prefix)) return cached;
    // That there is no plan takes as long to find out.
    cached->source_shape = source_shape;
    cached->append_plan = (MalShapeAppendPlan) {.source = prefix};
    return nullptr;
}

/** What a new object with a copy of `source` has in its slots, in `projected` unless that is the same. */
static const MalValue *mal_vm_copied_slots(
    const MalObject *source, const MalShapeCopyCacheEntry *plan, MalValue *projected
) {
    const MalShape *final = plan->append_plan.final;
    if (final == plan->source_shape || (plan->identity_projection && mal_shape_is_in_order(final)))
        return mal_object_fields_nonempty(source);
    for (u32 slot = 0; slot < final->slot_end; slot++) projected[slot] = MAL_VALUE_VACANT;
    for (u32 i = 0; i < plan->count; i++)
        projected[final->props[i].slot] = mal_object_field_load(source, plan->source_slots[i]);
    return projected;
}

/** What starts as a copy has each name where the original has it, like a clone. */
static void mal_vm_keep_slots_of(MalVm *vm, MalObject *target, const MalObject *source) {
    const MalShape *shape = mal_object_shape(source);
    MalShape *root = mal_shape_root(&vm->heap);
    if (mal_object_shape(target) == root && shape != nullptr && shape->tree_root != nullptr &&
        shape->tree_root->slot_end != 0 && target->slot_capacity >= shape->slot_end)
        mal_object_keep_slots(target, root, shape->tree_root);
}

/** Writes the fields of `source` whose names `target` has already, each into its own. */
static __attribute__((noinline)) void mal_vm_replace_copied_fields(
    MalObject *target, const MalObject *source, const MalShapeCopyCacheEntry *plan
) {
    const u8 *slots = plan->source_slots + plan->count;
    for (u32 i = 0; i < plan->replaced; i++, slots += 2)
        mal_object_field_store_shaped(target, slots[1], mal_object_field_load(source, slots[0]));
}

static bool mal_vm_try_merge_shaped_data_properties(
    MalVm *vm, MalValue target_value, MalValue source
) {
    if (!mal_value_is_heap_type(target_value, MAL_HEAP_OBJECT) ||
        !mal_value_is_heap_type(source, MAL_HEAP_OBJECT)) return false;
    MalObject *target = mal_value_to_object(target_value);
    if (mal_object_shape(target) == nullptr || mal_object_shape(target)->tree_root == nullptr ||
        !target->extensible || target->is_arguments || target->watched_method_proto ||
        target->primordial_locked || mal_object_has_public_overflow(target)) return false;
    const MalObject *source_object = mal_value_to_object(source);
    mal_vm_keep_slots_of(vm, target, source_object);
    const MalShapeCopyCacheEntry *plan = mal_vm_shape_copy_plan(vm, source_object, mal_object_shape(target));
    if (plan == nullptr) return false;
    if (plan->replaced != 0) {
        if (mal_object_is_observed(target)) return false;
        mal_vm_replace_copied_fields(target, source_object, plan);
        if (plan->count == 0) return true;
    }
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
    return true;
}

static __attribute__((noinline)) MalValue mal_vm_try_clone_dictionary(
    MalVm *vm, const MalObject *source
) {
    MalTable *table = mal_object_try_copy_dictionary(source);
    if (table == nullptr) return MAL_VALUE_EMPTY;

    MalObject *copy = mal_object_try_new_dictionary(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]), table);
    if (copy != nullptr) return mal_value_from_ordinary_object(copy);
    mal_table_free(table);
    mal_vm_throw_allocation_error(vm);
    return MAL_VALUE_UNDEFINED;
}

MalValue mal_vm_op_clone_object(MalVm *vm, MalValue source, u8 trailing_capacity) {
    if (mal_value_is_heap_type(source, MAL_HEAP_OBJECT)) {
        const MalObject *source_object = mal_value_to_object(source);
        MalShape *source_shape = mal_object_shape(source_object);
        // A copy has each name where the original has it.
        const MalShapeCopyCacheEntry *plan = source_shape == nullptr || source_shape->tree_root == nullptr
            ? nullptr : mal_vm_shape_copy_plan(vm, source_object, source_shape->tree_root);
        if (plan != nullptr) {
            MalValue projected[MAL_SHAPE_MAX_INLINE_SLOTS];
            const MalValue *values = mal_vm_copied_slots(source_object, plan, projected);
            const u32 count = plan->append_plan.final->slot_end;
            u32 capacity = count + trailing_capacity;
            if (capacity > MAL_SHAPE_MAX_INLINE_SLOTS) capacity = MAL_SHAPE_MAX_INLINE_SLOTS;
            MalObject *copy = mal_object_try_new_shaped_reserved(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
                plan->append_plan.final, values, count, (u8) capacity);
            if (copy == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return MAL_VALUE_UNDEFINED;
            }
            // A source that left its slots can have anything in its fields.
            mal_object_check_types(copy);
            MAL_PERF_COUNT(merge_data_shaped_hits);
            return mal_value_from_object(copy);
        }
        MalValue dictionary = mal_vm_try_clone_dictionary(vm, source_object);
        if (!mal_value_is_empty(dictionary)) return dictionary;
    }
    MalValue target = mal_vm_op_create_object_for_spread(vm, source, trailing_capacity);
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        mal_vm_op_merge_data_properties(vm, target, source);
    return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : target;
}

/** Like `mal_vm_define_copied_property`, without a descriptor for a name that stays in the fields of its object. */
static void mal_vm_define_merged_property(MalVm *vm, MalObject *target, MalValue name, MalValue value) {
    const MalKey key = {.kind = MAL_KEY_STRING, .value = name};
    if (target->header.type == MAL_HEAP_OBJECT && target->extensible && !mal_object_is_observed(target) &&
        !mal_object_has_public_overflow(target)) {
        MalShape *shape = mal_object_shape(target);
        const u8 attrs = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
        const i32 index = mal_shape_find(shape, key, MAL_SHAPE_FIND_DEFINE_OWN);
        if (index >= 0 && shape->props[index].attrs == attrs) {
            mal_vm_object_store_shape_prop(vm, target, &shape->props[index], value);
            return;
        }
    }
    mal_vm_define_copied_property(target, key, value);
}

// Inline string data cannot run code, so shape order needs no observable key snapshot.
static bool mal_vm_try_merge_plain_data_properties(MalVm *vm, MalObject *target, MalValue source) {
    if (!mal_value_is_heap_type(source, MAL_HEAP_OBJECT)) return false;
    const MalObject *source_object = mal_value_to_object(source);
    if (mal_object_has_public_overflow(source_object)) return false;
    const MalShape *shape = mal_object_shape(source_object);
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        if (mal_value_is_symbol(prop->key) && mal_value_to_symbol(prop->key)->is_private) continue;
        if (!mal_value_is_string(prop->key) || (prop->attrs & MAL_PROPERTY_ACCESSOR)) return false;
    }
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        if (!mal_value_is_string(prop->key) || !(prop->attrs & MAL_PROPERTY_ENUMERABLE)) continue;
        mal_vm_define_merged_property(vm, target, prop->key, mal_object_field_load(source_object, prop->slot));
    }
    return true;
}

bool mal_vm_try_merge_data_properties(MalVm *vm, MalValue target_value, MalValue source) {
    return mal_vm_try_merge_shaped_data_properties(vm, target_value, source) ||
        mal_vm_try_merge_plain_data_properties(vm, mal_value_to_object(target_value), source);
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
        mal_vm_try_merge_plain_data_properties(vm, target, source)) {
        return;
    }

    mal_vm_copy_own_properties(vm, target_value, source, nullptr, 0);
}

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
    if (mal_object_define_own_script(object, key, &desc) != MAL_DEFINE_OWN_APPLIED) {
        mal_error_throw_refused(vm, mal_value_from_object(object), key, MAL_REFUSED_DEFINE);
    }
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
            mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_DEFINE);
        }
        return;
    }

    if (mal_value_is_module_namespace_object(object_value)) {
        MalModuleNamespaceObject *ns =
            mal_value_to_module_namespace_object(object_value);
        if (!mal_module_namespace_ensure_for_key(vm, ns, key)) return;
        mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_DEFINE);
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
            mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_DEFINE);
        }
        return;
    }

    MalPropertyDesc desc = mal_intrinsic_data_desc(value, flags);
    if (mal_object_define_own_script(mal_value_to_object(object_value), key, &desc) != MAL_DEFINE_OWN_APPLIED) {
        // CreateDataPropertyOrThrow: a rejected define (e.g. a public class field
        // on a receiver a prior initializer froze) surfaces a TypeError. The op's
        // other callers target fresh extensible objects, which never reject.
        mal_error_throw_refused(vm, object_value, key, MAL_REFUSED_DEFINE);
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

/**
 * The shared error for reading or writing a private member on a receiver that
 * was not branded by the declaring class (PrivateElementFind returned empty).
 */
static const byte *const mal_private_absent_message =
    "Cannot access private member on an object whose class did not declare it";

MalValue mal_vm_op_create_private_name(MalVm *vm) {
    return mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
}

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
    MalShape *source = mal_object_shape(object);
    u32 base = source->inline_count;
    // A private-only table could already hold one of the names, so only table-free objects qualify.
    bool shaped = mal_object_overflow(object) == nullptr &&
        source != mal_shape_dictionary_empty() && source->slot_end + count <= MAL_SHAPE_MAX_INLINE_SLOTS;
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
            mal_object_grow_slots(object, source->slot_end, final->slot_end);
            MalValue *fields = mal_object_fields_nonempty(object);
            for (u32 i = 0; i < count; i++) {
                MalValue value = values == nullptr ? MAL_VALUE_UNDEFINED : values[i];
                const u32 slot = final->props[base + i].slot;
                fields[slot] = value;
                mal_gc_card(&object->header, value);
                mal_symbol_set_private_hint(mal_value_to_symbol(keys[i]), mal_shape_word(final), slot + 1);
            }
            mal_object_set_shape(object, final);
            mal_object_check_types(object);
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
    if (shaped && mal_object_shape(object)->inline_count == base + count) {
        vm->private_append_cache[row].source = source;
        vm->private_append_cache[row].final = mal_object_shape(object);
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

// PrivateGet requires the receiver to carry the declaring class's private member.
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

// PrivateSet requires the private name to be installed on the receiver.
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
        // A slot that the object keeps for the field can have a type.
        mal_object_check_types(object);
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

// The private brand check throws on a non-object receiver.
MalValue mal_vm_op_has_private(MalVm *vm, MalValue object_value, MalValue key_value) {
    MalValue result;
    if (mal_vm_try_has_private(object_value, key_value, true, &result)) return result;
    mal_vm_throw_error(
        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Cannot use 'in' to check for a private member of a non-object"
    );
    return mal_value_new_undefined();
}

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

MalGeneratorObject *mal_vm_op_generator_start_with_prototype(
    MalVm *vm, MalValue callee, i32 function_index, MalValue this_value, MalEnv *env,
    i32 register_count, const u32 *trace_mask, MalValue *owned_arguments,
    i32 argument_count, i32 resume_ip, bool is_async_generator, MalObject *generator_prototype) {
    MalGeneratorObject *generator = is_async_generator
        ? mal_generator_object_new_async(&vm->heap, generator_prototype, register_count)
        : mal_generator_object_new(&vm->heap, generator_prototype, register_count);

    if (register_count > 0 && generator->activation.frame.registers == nullptr) {
        generator->activation.frame.registers = mal_vm_alloc_coroutine_buffer(vm, register_count);
    }
    generator->activation.frame.function_index = function_index;
    generator->activation.frame.function = mal_vm_function(vm, function_index);
    generator->activation.frame.compiled_register_count = register_count;
    generator->activation.frame.compiled_suspend_position_entry = 0;
    generator->activation.frame.arguments = owned_arguments;
    mal_generator_note_owned_storage(generator);
    generator->activation.frame.argument_count = generator->activation.frame.function->needs_arguments
        ? argument_count
        : 0;
    generator->activation.frame.this_value = this_value;
    generator->activation.frame.compiled_trace_mask = trace_mask;
    generator->activation.frame.callee = callee;
    generator->activation.frame.generator = generator;
    generator->activation.frame.env = env;
    generator->activation.frame.instruction_pointer = resume_ip;
#if MAL_REALMS
    generator->activation.frame.realm = vm->current_realm;
#endif
    generator->activation.state = MAL_GENERATOR_SUSPENDED_START;

    // The generator now owns a frame of (possibly young) register values; if it is
    // old, remember it so a minor collection traces that frame.
    mal_gc_remember_if_old(&generator->object.header);
    return generator;
}

MalGeneratorObject *mal_vm_op_generator_start_compiled(
    MalVm *vm, MalValue callee, i32 function_index, MalValue this_value, MalEnv *env,
    i32 register_count, const u32 *trace_mask, const MalValue *arguments, i32 argument_count,
    bool retain_arguments, i32 resume_ip, bool is_async_generator) {
    MalValue *owned_arguments = mal_compiled_coroutine_arguments(
        vm, arguments, argument_count, retain_arguments);
    // The caller roots the pending activation across a possible .prototype getter.
    MalObject *prototype = mal_vm_generator_instance_prototype(vm, callee, is_async_generator);
    return mal_vm_op_generator_start_with_prototype(vm, callee, function_index, this_value,
        env, register_count, trace_mask, owned_arguments, argument_count, resume_ip,
        is_async_generator, prototype);
}

void mal_vm_op_yield_compiled(
    MalVm *vm, MalGeneratorObject *generator, MalValue yielded, bool delegated_result,
    bool await_operand, i32 resume_ip, i32 suspend_position_entry,
    MalEnv *env) {
    if (generator->activation.frame.env != nullptr) {
        mal_gc_write_barrier_env(generator->activation.frame.env);
    }
    generator->activation.frame.env = env;
    mal_vm_generator_suspend_compiled(
        vm, generator, yielded, delegated_result, resume_ip, suspend_position_entry + 1);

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

void mal_vm_op_coroutine_return_compiled(MalVm *vm, MalGeneratorObject *generator, MalValue value) {
    MalValue roots[] = {mal_value_from_object((MalObject *) generator), value};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    // COMPLETED before freeing: the finalizer frees the buffers only while
    // suspended, so marking first keeps a swept-after-completion object from
    // double-freeing.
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

    state->activation.frame.function_index = function_index;
    state->activation.frame.function = mal_vm_function(vm, function_index);
    state->activation.frame.registers = registers;
    state->activation.frame.compiled_register_count = register_count;
    state->activation.frame.compiled_suspend_position_entry = 0;
    state->activation.frame.arguments = owned_arguments;
    mal_async_function_note_owned_storage(state);
    state->activation.frame.argument_count = state->activation.frame.function->needs_arguments
        ? argument_count
        : 0;
    state->activation.frame.this_value = this_value;
    state->activation.frame.compiled_trace_mask = trace_mask;
    state->activation.frame.callee = callee;
    state->activation.frame.async_function = state;
    state->activation.frame.env = env;
    state->activation.frame.instruction_pointer = -1; // set at each await
#if MAL_REALMS
    state->activation.frame.realm = vm->current_realm;
#endif

    mal_gc_remember_if_old(&state->header);

    mal_gc_unroot(&promise_root);
    return state;
}

void mal_vm_op_await_compiled(
    MalVm *vm, MalHeapHeader *state, MalValue awaited, i32 resume_ip,
    i32 suspend_position_entry, MalEnv *env) {
    MalValue roots[] = {mal_value_from_heap(state), awaited};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    MalCoroutineActivation *activation = mal_coroutine_activation(state);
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
