#include "builtin_members.h"
#include "builtin_typed_array.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "array_buffer_object.h"
#include "base64.h"
#include "error_text.h"
#include "mal_simdutf.h"
#include "builtin_bigint.h"
#include "builtin_iterator.h"
#include "checked_size.h"
#include "heap_bigint.h"
#include "hex.h"
#include "object_ops.h"
#include "rooted_collection.h"
#include "scalar_bits.h"
#include "text_buffer.h"
#include "typed_array_conversion.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

static MalObject *mal_ta_kind_prototype(MalVm *vm, MalTypedArrayKind kind) {
    return mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_PROTOTYPE_BASE + kind]);
}

static bool mal_ta_prototype_from_constructor(
    MalVm *vm, MalTypedArrayKind kind, MalValue new_target, MalObject **prototype
) {
    MalIntrinsic constructor =
        (MalIntrinsic) (MAL_INTRINSIC_TYPED_ARRAY_KIND_CONSTRUCTOR_BASE + kind);
    MalIntrinsic fallback =
        (MalIntrinsic) (MAL_INTRINSIC_TYPED_ARRAY_KIND_PROTOTYPE_BASE + kind);
    if (mal_vm_watched_methods_intact(vm) &&
        mal_ops_same_value(new_target, vm->intrinsics[constructor])) {
        *prototype = mal_value_to_object(vm->intrinsics[fallback]);
        return true;
    }
    return mal_vm_get_prototype_from_constructor(vm, new_target, fallback, prototype);
}

static bool mal_ta_default_species(
    MalVm *vm, MalTypedArrayObject *array
) {
    if (!mal_vm_watched_methods_intact(vm) ||
        mal_object_prototype(&array->object) != mal_ta_kind_prototype(vm, array->kind)) {
        return false;
    }
    // The watched methods keep the prototype's `constructor` and species getter, so only
    // an own `constructor` can redirect. Own string keys live in the shape or the public
    // overflow table, and a view with neither skips the keyed lookup.
    return (array->object.shape->inline_count == 0 &&
               !mal_object_has_public_overflow(&array->object)) ||
        !mal_object_get_own(
            &array->object,
            mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_CONSTRUCTOR)).present;
}

static MalValue mal_ta_create_impl(
    MalVm *vm, MalTypedArrayKind kind, u32 length, bool initialize) {
    u32 element_size = mal_typed_array_element_size(kind);
    u32 byte_length = length * element_size;
    MalObject *buffer_prototype = mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]);
    MalArrayBufferObject *buffer = initialize
        ? mal_array_buffer_object_new(&vm->heap, buffer_prototype,
            byte_length, byte_length, false, false)
        : mal_array_buffer_object_new_uninitialized(
            &vm->heap, buffer_prototype,
            byte_length, byte_length, false, false, false);
    MalTypedArrayObject *array = mal_typed_array_object_new(&vm->heap, mal_ta_kind_prototype(vm, kind), buffer, kind, 0, length, false);
    return mal_value_from_typed_array_object(array);
}

// Allocate a fresh same-kind view backed by a new exact-size zeroed buffer.
static MalValue mal_ta_create(MalVm *vm, MalTypedArrayKind kind, u32 length) {
    return mal_ta_create_impl(vm, kind, length, true);
}

// Leaf native kernels use this only when every byte is overwritten before the
// result can become observable.
static MalValue mal_ta_create_uninitialized(
    MalVm *vm, MalTypedArrayKind kind, u32 length) {
    return mal_ta_create_impl(vm, kind, length, false);
}

// SpeciesConstructor(exemplar, defaultCtor): exemplar.constructor, then its
// @@species (defaulting to the matching %TypedArray% intrinsic when either is
// undefined/null; a non-object constructor or non-constructor @@species throws).
static bool mal_ta_species_constructor(MalVm *vm, MalTypedArrayObject *exemplar, MalValue *out) {
    MalValue species = vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_CONSTRUCTOR_BASE + exemplar->kind];

    MalValue constructor;
    if (!mal_vm_get_property(vm, mal_value_from_typed_array_object(exemplar), mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_CONSTRUCTOR), &constructor)) {
        return false;
    }
    if (!mal_value_is_undefined(constructor)) {
        if (!mal_value_is_object(constructor)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "constructor is not an object");
            return false;
        }
        MalValue species_value;
        if (!mal_vm_get_property(vm, constructor, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_SPECIES), &species_value)) {
            return false;
        }
        if (!mal_value_is_nil(species_value)) {
            if (!mal_vm_is_constructor(vm, species_value)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Symbol(Symbol.species) is not a constructor");
                return false;
            }
            species = species_value;
        }
    }
    *out = species;
    return true;
}

// Construct via the species constructor and require the result to be a
// non-out-of-bounds TypedArray (TypedArrayCreate's ValidateTypedArray). When a
// minimum length is given (>= 0; pass -1 to skip, as subarray does), the result
// must be at least that long.
static bool mal_ta_species_construct(MalVm *vm, MalValue species, const MalValue *args, i32 arg_count, i64 min_length, bool writable, MalValue *out) {
    MalCompletion completion = mal_vm_construct_value(vm, species, args, arg_count);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        vm->completion = completion;
        return false;
    }
    if (!mal_value_is_typed_array_object(completion.value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "TypedArray species constructor did not return a TypedArray");
        return false;
    }
    MalTypedArrayObject *result = mal_value_to_typed_array_object(completion.value);
    if (writable && result->buffer->immutable) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot write to an immutable buffer");
        return false;
    }
    if (mal_typed_array_object_is_out_of_bounds(result)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "TypedArray is out of bounds");
        return false;
    }
    if (min_length >= 0 && (i64) mal_typed_array_object_length(result) < min_length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Derived TypedArray is too small");
        return false;
    }
    *out = completion.value;
    return true;
}

// TypedArraySpeciesCreate(exemplar, «length»).
static bool mal_ta_species_create(MalVm *vm, MalTypedArrayObject *exemplar, u32 length, bool writable, MalValue *out) {
    if (mal_ta_default_species(vm, exemplar)) {
        // The watched concrete prototype/constructor chain still resolves the
        // builtin constructor and inherited @@species getter. Its construction
        // is exactly an unobservable same-kind allocation.
        *out = mal_ta_create(vm, exemplar->kind, length);
        return true;
    }
    MalValue species;
    if (!mal_ta_species_constructor(vm, exemplar, &species)) {
        return false;
    }
    MalValue length_arg = mal_value_from_f64((f64) length);
    return mal_ta_species_construct(vm, species, &length_arg, 1, (i64) length, writable, out);
}

// RequireInternalSlot([[TypedArrayName]]) only — used by the getters and by
// `subarray`/`set`, which tolerate an out-of-bounds view.
static MalTypedArrayObject *mal_ta_this_raw(MalVm *vm, MalValue this_value) {
    if (!mal_value_is_typed_array_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not a TypedArray");
        return nullptr;
    }
    return mal_value_to_typed_array_object(this_value);
}

static bool mal_ta_revalidate(MalVm *vm, MalTypedArrayObject *array) {
    if (mal_typed_array_object_is_out_of_bounds(array)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "TypedArray is out of bounds");
        return false;
    }
    return true;
}

// ValidateTypedArray: RequireInternalSlot, then throw if the view is out of
// bounds (detached buffer, or a resizable buffer shrunk past its extent). Most
// prototype methods begin with this.
static MalTypedArrayObject *mal_ta_this(MalVm *vm, MalValue this_value) {
    MalTypedArrayObject *array = mal_ta_this_raw(vm, this_value);
    if (array == nullptr) {
        return nullptr;
    }
    if (!mal_ta_revalidate(vm, array)) {
        return nullptr;
    }
    return array;
}

static MalTypedArrayObject *mal_ta_this_writable(MalVm *vm, MalValue this_value) {
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array != nullptr && array->buffer->immutable) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot write to an immutable buffer");
        return nullptr;
    }
    return array;
}

// ToIndex: ToIntegerOrInfinity, then require an integer in [0, 2^53-1] (we cap
// at u32 range for practicality). Runs user coercion (may throw). On a throw
// leaves vm->completion set and returns false.
static bool mal_ta_to_index(MalVm *vm, MalValue value, u32 *out) {
    f64 number;
    if (mal_ops_is_number(value)) {
        number = mal_ops_number_as_f64(value);
    } else if (!mal_vm_to_number(vm, value, &number)) {
        return false;
    }
    number = mal_ops_number_to_integer_or_infinity(number);
    if (number < 0 || isinf(number) || number > 4294967295.0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid length");
        return false;
    }
    *out = (u32) number;
    return true;
}

// ToIntegerOrInfinity for a TypedArray index argument, running user coercion
// (ToPrimitive → ToNumber, which may throw). On a throw returns false with
// vm->completion set; otherwise writes the truncated integer (NaN → 0).
static bool mal_ta_to_integer(MalVm *vm, MalValue value, f64 *out) {
    f64 number;
    if (mal_ops_is_number(value)) {
        number = mal_ops_number_as_f64(value);
    } else if (mal_value_is_undefined(value)) {
        // The usual omitted argument: ToNumber(undefined) is NaN, which truncates to 0.
        *out = 0;
        return true;
    } else if (!mal_vm_to_number(vm, value, &number)) {
        return false;
    }
    *out = mal_ops_number_to_integer_or_infinity(number);
    return true;
}

// Resolve a relative index (negative counts from the end) clamped into
// [0, length], running ToIntegerOrInfinity on the argument. On a throw returns
// false with vm->completion set.
static bool mal_ta_relative(MalVm *vm, MalValue value, u32 length, u32 fallback, u32 *out) {
    if (mal_value_is_undefined(value)) {
        *out = fallback;
        return true;
    }
    f64 number;
    if (mal_ops_is_number(value)) {
        number = mal_ops_number_as_f64(value);
    } else if (!mal_vm_to_number(vm, value, &number)) {
        return false;
    }
    *out = (u32) mal_ops_number_clamp_relative(number, length);
    return true;
}

static f64 mal_ta_span_number_at(const MalTypedArraySpan *span, u32 index) {
    return mal_typed_array_number_from_bits(span->kind, mal_typed_array_span_load_bits(span, index));
}

static bool mal_ta_span_matches(
    const MalTypedArraySpan *span, u32 index, MalValue target,
    bool same_value_zero) {
    if (mal_typed_array_is_bigint(span->kind)) {
        if (!mal_value_is_bigint(target)) {
            return false;
        }
        u64 bits = mal_typed_array_span_load_bits(span, index);
        i128 element = span->kind == MAL_TA_BIGINT64
            ? (i128) mal_scalar_i64_from_bits(bits)
            : (i128) (u128) bits;
        i128 sought;
        return mal_bigint_try_i128(mal_value_to_bigint(target), &sought) && element == sought;
    }
    if (!mal_ops_is_number(target)) {
        return false;
    }
    f64 element = mal_ta_span_number_at(span, index);
    f64 sought = mal_ops_number_as_f64(target);
    return element == sought ||
        (same_value_zero && isnan(element) && isnan(sought));
}

static bool mal_ta_byte_search_target(
    const MalTypedArraySpan *span, MalValue target, u8 *out
) {
    if (span->element_size != 1 || !mal_ops_is_number(target)) {
        return false;
    }
    f64 number = mal_ops_number_as_f64(target);
    if (!isfinite(number) || trunc(number) != number) {
        return false;
    }
    if (span->kind == MAL_TA_INT8) {
        if (number < -128 || number > 127) return false;
    } else if (number < 0 || number > 255) {
        return false;
    }
    *out = (u8) mal_ops_number_to_uint_width(number, 8);
    return true;
}

static bool mal_ta_copy_elements(MalVm *vm, MalTypedArrayObject *dst, u32 dst_start, MalTypedArrayObject *src, u32 src_start, u32 count) {
    if (count == 0) {
        return true;
    }

    MalTypedArraySpan dst_span, src_span;
    if (!mal_typed_array_object_span(dst, &dst_span) ||
        !mal_typed_array_object_span(src, &src_span)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "TypedArray is out of bounds");
        return false;
    }
    if (mal_typed_array_is_bigint(dst_span.kind) != mal_typed_array_is_bigint(src_span.kind)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot mix BigInt and non-BigInt typed arrays");
        return false;
    }
    mal_typed_array_span_copy(&dst_span, dst_start, &src_span, src_start, count,
        dst->buffer != src->buffer);
    return true;
}

static void mal_ta_set_from_same_buffer(
    MalTypedArraySpan *dst_span,
    u32 dst_start,
    const MalTypedArraySpan *src_span,
    u32 count
) {
    byte *dst_at = dst_span->data + (usize) dst_start * dst_span->element_size;
    usize snapshot_size = (usize) count * src_span->element_size;
    if (dst_span->kind == src_span->kind) {
        mal_typed_array_copy_bytes(dst_at, dst_span->shared, src_span->data, src_span->shared,
            snapshot_size);
        return;
    }

    MalTypedArraySpan read_span = *src_span;
    byte *snapshot = nullptr;
    usize dst_size = (usize) count * dst_span->element_size;
    // Disjoint private ranges cannot observe the source snapshot that
    // SetTypedArrayFromTypedArray specifies.
    if (src_span->shared ||
        (dst_at < src_span->data + snapshot_size && src_span->data < dst_at + dst_size)) {
        snapshot = malloc(snapshot_size);
        mal_typed_array_copy_bytes(snapshot, false, src_span->data, src_span->shared, snapshot_size);
        read_span.data = snapshot;
        read_span.shared = false;
    }
    mal_typed_array_span_copy(dst_span, dst_start, &read_span, 0, count, snapshot != nullptr);
    if (snapshot != nullptr) {
        free(snapshot);
    }
}

/*
 * A copy of an Array whose elements are all Numbers of its own, on the kind's prototype, or null.
 * The caller has established that iterating the Array runs no code.
 */
static MalTypedArrayObject *mal_ta_from_number_array(MalVm *vm, MalTypedArrayKind kind, MalValue source) {
    MalArrayObject *array = mal_value_to_array_object(source);
    u32 length = array->length;
    if (array->dense_deopted || array->dense_count != length || length == 0 ||
        !mal_ops_is_number(array->elements[0]) ||
        (u64) length * mal_typed_array_element_size(kind) > UINT32_MAX) {
        return nullptr;
    }
    MalTypedArrayObject *result = mal_value_to_typed_array_object(mal_ta_create_uninitialized(vm, kind, length));
    return mal_typed_array_object_store_number_prefix(vm, result, 0, array->elements, length) == length
        ? result : nullptr;
}

static MalValue mal_typed_array_construct(MalVm *vm, MalTypedArrayKind kind, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Constructor TypedArray requires 'new'");
        return mal_value_new_undefined();
    }

    u32 element_size = mal_typed_array_element_size(kind);
    MalValue arg = arg_count >= 1 ? args[0] : mal_value_new_undefined();

    // AllocateTypedArray comes first for an object argument, so a `prototype` getter
    // sees none of its conversions and can still resize or detach what it holds.
    MalObject *prototype;
    if (mal_value_is_object(arg) &&
        !mal_ta_prototype_from_constructor(vm, kind, new_target, &prototype)) {
        return mal_value_new_undefined();
    }

    // new T(arrayBuffer, byteOffset, length): a view over an existing buffer.
    if (mal_value_is_array_buffer_object(arg)) {
        MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(arg);
        u32 byte_offset = 0;
        if (arg_count >= 2 && !mal_ta_to_index(vm, args[1], &byte_offset)) {
            return mal_value_new_undefined();
        }
        if (byte_offset % element_size != 0) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "byteOffset must be a multiple of element size");
            return mal_value_new_undefined();
        }
        // Both conversions precede the detached check.
        bool has_length = arg_count >= 3 && !mal_value_is_undefined(args[2]);
        u32 length = 0;
        if (has_length && !mal_ta_to_index(vm, args[2], &length)) {
            return mal_value_new_undefined();
        }
        if (buffer->detached) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot construct over a detached ArrayBuffer");
            return mal_value_new_undefined();
        }

        bool length_tracking = false;
        if (!has_length) {
            if (byte_offset > buffer->byte_length) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "byteOffset exceeds buffer length");
                return mal_value_new_undefined();
            }
            if (buffer->resizable) {
                length_tracking = true;
            } else {
                if (byte_offset > buffer->byte_length || (buffer->byte_length - byte_offset) % element_size != 0) {
                    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Buffer length minus offset is not a multiple of element size");
                    return mal_value_new_undefined();
                }
                length = (buffer->byte_length - byte_offset) / element_size;
            }
        } else if ((u64) byte_offset + (u64) length * element_size > buffer->byte_length) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid typed array length");
            return mal_value_new_undefined();
        }

        MalTypedArrayObject *array = mal_typed_array_object_new(&vm->heap, prototype, buffer, kind, byte_offset, length, length_tracking);
        return mal_value_from_typed_array_object(array);
    }

    // new T(typedArray): copy converting elements.
    if (mal_value_is_typed_array_object(arg)) {
        MalTypedArrayObject *source = mal_value_to_typed_array_object(arg);
        if (!mal_ta_revalidate(vm, source)) {
            return mal_value_new_undefined();
        }
        if (mal_typed_array_is_bigint(kind) != mal_typed_array_is_bigint(source->kind)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot mix BigInt and non-BigInt typed arrays");
            return mal_value_new_undefined();
        }
        u32 length = mal_typed_array_object_length(source);
        MalValue result = mal_ta_create_uninitialized(vm, kind, length);
        MalTypedArrayObject *array = mal_value_to_typed_array_object(result);
        mal_object_set_prototype(&array->object, prototype);
        if (!mal_ta_copy_elements(vm, array, 0, source, 0, length)) {
            return mal_value_new_undefined();
        }
        return result;
    }

    // new T(object): an iterable or array-like.
    if (mal_value_is_object(arg)) {
        // The deferred cursor admits an Array whose @@iterator and %ArrayIterator% next
        // are the intrinsics, so GetMethod(@@iterator) runs no code and the cursor's
        // steps are the iterator's.
        MalDeferredValuesCursor cursor;
        MalIteratorRecord record = {
            .iterator = mal_value_new_undefined(), .next_method = mal_value_new_undefined()};
        bool deferred = mal_vm_deferred_array_values_begin(vm, arg, &cursor);
        MalValue iterator_method = mal_value_new_undefined();
        if (!deferred) {
            if (!mal_vm_get_property(vm, arg, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &iterator_method)) {
                return mal_value_new_undefined();
            }
            // GetMethod(@@iterator): a present-but-non-callable value is a TypeError.
            if (!mal_value_is_nil(iterator_method) && !mal_value_is_callable(iterator_method)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "TypedArray's constructor requires that the property of the first argument, "
                    "items[Symbol.iterator], when exists, be a function");
                return mal_value_new_undefined();
            }
        }

        if (deferred || mal_value_is_callable(iterator_method)) {
            if (!deferred && !mal_vm_get_iterator_from_method(vm, arg, iterator_method, &record)) {
                return mal_value_new_undefined();
            }
            MalTypedArrayObject *copied = deferred ? mal_ta_from_number_array(vm, kind, arg) : nullptr;
            if (copied != nullptr) {
                mal_object_set_prototype(&copied->object, prototype);
                return mal_value_from_typed_array_object(copied);
            }
            // Collect the iterated values, then build a view of that length.
            MalValue inline_values[16];
            MalValue *values = inline_values;
            usize count = 0;
            usize capacity = countof(inline_values);
            // Each step can re-enter JS (iterator.next or an element getter) and
            // collect; the items collected so far are arbitrary heap values, so root
            // the buffer (its pointer is refreshed when it moves to the heap), the
            // iterator and the selected prototype, and lift GC suppression.
            MalValue result = mal_value_new_undefined();
            MalValue prototype_value = mal_value_from_object(prototype);
            MalRootSpan values_span, result_span, prototype_span, record_span;
            mal_gc_root(&values_span, values, 0);
            mal_gc_root(&result_span, &result, 1);
            mal_gc_root(&prototype_span, &prototype_value, 1);
            mal_gc_root(&record_span, &record.iterator, 2);
            mal_gc_native_rooted_begin(vm);
            while (true) {
                MalValue item;
                bool done;
                if (!(deferred ? mal_vm_deferred_values_step(vm, arg, &cursor, &item, &done)
                               : mal_vm_iterator_step(vm, &record, &item, &done))) {
                    result = mal_value_new_undefined();
                    goto iter_done;
                }
                if (done) {
                    break;
                }
                if (count == capacity) {
                    capacity *= 2;
                    if (values == inline_values) {
                        values = malloc(sizeof(MalValue) * capacity);
                        memcpy(values, inline_values, sizeof(inline_values));
                    } else {
                        values = realloc(values, sizeof(MalValue) * capacity);
                    }
                    values_span.slots = values;
                }
                values[count++] = item;
                values_span.count = (i32) count;
            }

            result = mal_ta_create(vm, kind, (u32) count);
            MalTypedArrayObject *array = mal_value_to_typed_array_object(result);
            mal_object_set_prototype(&array->object, prototype);
            for (usize i = mal_typed_array_object_store_number_prefix(vm, array, 0, values, count);
                 i < count; i++) {
                mal_typed_array_object_set(vm, array, (u32) i, values[i]);
                if (vm->completion.kind != MAL_COMPLETION_NORMAL) {
                    result = mal_value_new_undefined();
                    goto iter_done;
                }
            }

        iter_done:
            mal_gc_native_rooted_end(vm);
            mal_gc_unroot(&record_span);
            mal_gc_unroot(&prototype_span);
            mal_gc_unroot(&result_span);
            mal_gc_unroot(&values_span);
            if (values != inline_values) {
                free(values);
            }
            return result;
        }

        // Array-like: ? ToLength(? Get(arrayLike, "length")) then read indices.
        MalValue length_value;
        if (!mal_vm_get_property(vm, arg, mal_intrinsic_string_key(vm, "length"), &length_value)) {
            return mal_value_new_undefined();
        }
        f64 length_number;
        if (!mal_vm_to_number(vm, length_value, &length_number)) {
            return mal_value_new_undefined();
        }
        length_number = mal_ops_number_to_length(length_number);
        // AllocateTypedArrayBuffer rejects a length that overflows a valid
        // buffer with a RangeError (e.g. 2^53).
        if (length_number > 4294967295.0 || (u64) length_number * element_size > 4294967295u) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid typed array length");
            return mal_value_new_undefined();
        }
        u32 length = (u32) length_number;

        MalValue result = mal_ta_create(vm, kind, length);
        MalTypedArrayObject *array = mal_value_to_typed_array_object(result);
        mal_object_set_prototype(&array->object, prototype);
        for (u32 i = 0; i < length; i++) {
            MalValue element;
            if (!mal_vm_get_property(vm, arg, mal_key_index(i), &element)) {
                return mal_value_new_undefined();
            }
            mal_typed_array_object_set(vm, array, i, element);
            if (vm->completion.kind != MAL_COMPLETION_NORMAL) {
                return mal_value_new_undefined();
            }
        }
        return result;
    }

    // new T(length)
    u32 length = 0;
    if (!mal_value_is_undefined(arg)) {
        if (!mal_ta_to_index(vm, arg, &length)) {
            return mal_value_new_undefined();
        }
    }
    if (!mal_ta_prototype_from_constructor(vm, kind, new_target, &prototype)) {
        return mal_value_new_undefined();
    }
    MalValue result = mal_ta_create(vm, kind, length);
    mal_object_set_prototype(&mal_value_to_typed_array_object(result)->object, prototype);
    return result;
}

static MalValue mal_builtin_typed_array_abstract_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Abstract class TypedArray not directly constructable");
    return mal_value_new_undefined();
}

#define MAL_TA_CONSTRUCTOR(fn_name, kind_value) \
    static MalValue fn_name(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) { \
        (void) this_value; \
        return mal_typed_array_construct(vm, kind_value, args, arg_count, new_target, callee); \
    }

MAL_TA_CONSTRUCTOR(mal_ta_ctor_int8, MAL_TA_INT8)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_uint8, MAL_TA_UINT8)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_uint8_clamped, MAL_TA_UINT8_CLAMPED)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_int16, MAL_TA_INT16)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_uint16, MAL_TA_UINT16)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_int32, MAL_TA_INT32)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_uint32, MAL_TA_UINT32)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_float32, MAL_TA_FLOAT32)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_float16, MAL_TA_FLOAT16)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_float64, MAL_TA_FLOAT64)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_bigint64, MAL_TA_BIGINT64)
MAL_TA_CONSTRUCTOR(mal_ta_ctor_biguint64, MAL_TA_BIGUINT64)

static MalNativeFunctionCallback mal_ta_constructor_callbacks[MAL_TA_KIND_COUNT] = {
    [MAL_TA_INT8] = mal_ta_ctor_int8,
    [MAL_TA_UINT8] = mal_ta_ctor_uint8,
    [MAL_TA_UINT8_CLAMPED] = mal_ta_ctor_uint8_clamped,
    [MAL_TA_INT16] = mal_ta_ctor_int16,
    [MAL_TA_UINT16] = mal_ta_ctor_uint16,
    [MAL_TA_INT32] = mal_ta_ctor_int32,
    [MAL_TA_UINT32] = mal_ta_ctor_uint32,
    [MAL_TA_FLOAT32] = mal_ta_ctor_float32,
    [MAL_TA_FLOAT16] = mal_ta_ctor_float16,
    [MAL_TA_FLOAT64] = mal_ta_ctor_float64,
    [MAL_TA_BIGINT64] = mal_ta_ctor_bigint64,
    [MAL_TA_BIGUINT64] = mal_ta_ctor_biguint64,
};

// ---- getters -------------------------------------------------------------

static MalValue mal_ta_get_length(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_raw(vm, this_value);
    return array == nullptr ? mal_value_new_undefined() : mal_value_from_u32(mal_typed_array_object_length(array));
}

bool mal_builtin_typed_array_is_length_getter(MalValue getter) {
    return mal_value_is_native_function_object(getter) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(getter)) == mal_ta_get_length;
}

static MalValue mal_ta_get_byte_length(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_raw(vm, this_value);
    return array == nullptr ? mal_value_new_undefined() : mal_value_from_u32(mal_typed_array_object_byte_length(array));
}

bool mal_builtin_typed_array_is_byte_length_getter(MalValue getter) {
    return mal_value_is_native_function_object(getter) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(getter)) == mal_ta_get_byte_length;
}

// A private result starts directly on its kind's prototype. The watched
// chain can answer without a lookup while its installed identities hold.
static bool mal_ta_result_extent_intact(
    MalVm *vm, MalTypedArrayKind kind, bool byte_length
) {
    if (mal_vm_watched_methods_intact(vm)) return true;
    MalObject *prototype = mal_ta_kind_prototype(vm, kind);
    MalObject *base = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_PROTOTYPE]);
    MalKey key = mal_intrinsic_static_string_key(vm, byte_length ? "byteLength" : "length");
    if (mal_object_prototype(prototype) != base || mal_object_get_own(prototype, key).present) {
        return false;
    }
    MalPropertyLookup lookup = mal_object_get_own(base, key);
    return lookup.present && (lookup.desc.flags & MAL_PROPERTY_ACCESSOR) &&
        (byte_length ? mal_builtin_typed_array_is_byte_length_getter(lookup.desc.getter)
                     : mal_builtin_typed_array_is_length_getter(lookup.desc.getter));
}

static MalValue mal_ta_read_result_extent(
    MalVm *vm, MalCompletion result, const byte *name
) {
    if (result.kind != MAL_COMPLETION_NORMAL) {
        vm->completion = result;
        return MAL_VALUE_UNDEFINED;
    }
    MalRootSpan root;
    mal_gc_root(&root, &result.value, 1);
    MalValue extent = MAL_VALUE_UNDEFINED;
    mal_vm_get_property(vm, result.value, mal_intrinsic_static_string_key(vm, name), &extent);
    mal_gc_unroot(&root);
    return extent;
}

static MalValue mal_ta_constructor_byte_length(
    MalVm *vm, MalValue constructor, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) new_target;
    (void) callee;
    if (arg_count == 1 &&
        constructor == vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_CONSTRUCTOR] &&
        mal_value_is_array_buffer_object(args[0])) {
        const MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(args[0]);
        if (!buffer->detached && !buffer->resizable && !buffer->shared &&
            mal_ta_result_extent_intact(vm, MAL_TA_UINT8, true)) {
            return mal_value_from_u32(buffer->byte_length);
        }
    }
    return mal_ta_read_result_extent(
        vm, mal_vm_construct_value(vm, constructor, args, arg_count), "byteLength");
}

// Constant read flags keep each single-extent entry on its original checks.
static inline __attribute__((always_inline)) bool mal_ta_try_subarray_extent(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 arg_count,
    bool read_length, bool read_byte_length, u32 *extent
) {
    MalValue method = args[0];
    MalValue start = arg_count > 1 ? args[1] : MAL_VALUE_UNDEFINED;
    MalValue end = arg_count > 2 ? args[2] : MAL_VALUE_UNDEFINED;
    if (method == vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_PROTOTYPE_SUBARRAY] &&
        mal_value_is_native_function_object(method) && mal_value_is_typed_array_object(receiver) &&
        (mal_value_is_int32(start) || mal_value_is_undefined(start)) &&
        (mal_value_is_int32(end) || mal_value_is_undefined(end))) {
        MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
        const MalArrayBufferObject *buffer = array->buffer;
        if (!buffer->detached && mal_ta_default_species(vm, array) &&
            (!read_length || mal_ta_result_extent_intact(vm, array->kind, false)) &&
            (!read_byte_length || mal_ta_result_extent_intact(vm, array->kind, true))) {
            u32 length = array->length;
            if (!array->fixed_element_bounds) {
                // Primitive bounds and intact builtins leave no opportunity to resize
                // between clipping and the result reads, except from another agent.
                u32 current_length;
                if ((buffer->shared && buffer->resizable) ||
                    !mal_typed_array_object_extent(array, &current_length)) return false;
                length = current_length;
            }
            u32 begin = mal_value_is_undefined(start)
                ? 0 : (u32) mal_ops_number_clamp_relative(mal_value_to_i32(start), length);
            u32 final = mal_value_is_undefined(end)
                ? length : (u32) mal_ops_number_clamp_relative(mal_value_to_i32(end), length);
            *extent = final > begin ? final - begin : 0;
            return true;
        }
    }
    return false;
}

static inline __attribute__((always_inline)) MalValue mal_ta_subarray_extent(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 arg_count, bool byte_length
) {
    if (arg_count < 1) return MAL_VALUE_UNDEFINED;
    u32 extent;
    if (mal_ta_try_subarray_extent(vm, receiver, args, arg_count, !byte_length, byte_length, &extent)) {
        if (byte_length) {
            extent *= mal_typed_array_element_size(mal_value_to_typed_array_object(receiver)->kind);
        }
        return mal_value_from_u32(extent);
    }
    return mal_ta_read_result_extent(
        vm, mal_vm_call_value(vm, args[0], receiver, args + 1, arg_count - 1),
        byte_length ? "byteLength" : "length");
}

static MalValue mal_ta_subarray_length(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) new_target;
    (void) callee;
    return mal_ta_subarray_extent(vm, receiver, args, arg_count, false);
}

static MalValue mal_ta_subarray_byte_length(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) new_target;
    (void) callee;
    return mal_ta_subarray_extent(vm, receiver, args, arg_count, true);
}

static MalValue mal_ta_try_subarray_extents(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) new_target;
    (void) callee;
    u32 extent;
    if (arg_count < 1 ||
        !mal_ta_try_subarray_extent(vm, receiver, args, arg_count, true, true, &extent) ||
        extent > (UINT32_MAX >> 2)) {
        return MAL_VALUE_UNDEFINED;
    }
    // Keep both extents in one scalar across the native call boundary. The
    // clipped element count leaves two bits for log2 of the element width.
    u32 width = mal_typed_array_element_size(mal_value_to_typed_array_object(receiver)->kind);
    return mal_value_from_u32((extent << 2) | (u32) __builtin_ctz(width));
}

static MalValue mal_ta_get_byte_offset(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_raw(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    // An out-of-bounds view reports a 0 offset.
    u32 offset = mal_typed_array_object_is_out_of_bounds(array) ? 0 : array->byte_offset;
    return mal_value_from_u32(offset);
}

static MalValue mal_ta_get_buffer(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_raw(vm, this_value);
    return array == nullptr ? mal_value_new_undefined() : mal_value_from_array_buffer_object(array->buffer);
}

static bool mal_ta_inherited_getter(const MalObject *prototype, MalKey key, MalNativeFunctionCallback getter) {
    for (const MalObject *holder = prototype; holder != nullptr; holder = mal_object_prototype(holder)) {
        if (holder->header.type != MAL_HEAP_OBJECT) return false;
        MalPropertyLookup field = mal_object_get_own(holder, key);
        if (field.present) return (field.desc.flags & MAL_PROPERTY_ACCESSOR) && mal_value_is_native_function_object(field.desc.getter)
            && mal_value_to_native_function_object(field.desc.getter)->callback == getter;
    }
    return false;
}

bool mal_builtin_typed_array_has_view_getters(MalVm *vm, const MalObject *prototype) {
    return mal_ta_inherited_getter(prototype, mal_intrinsic_static_string_key(vm, "buffer"), mal_ta_get_buffer)
        && mal_ta_inherited_getter(prototype, mal_intrinsic_static_string_key(vm, "byteOffset"), mal_ta_get_byte_offset);
}

static MalValue mal_ta_get_to_string_tag(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm;
    (void) args;
    (void) arg_count;
    (void) new_target;
    if (!mal_value_is_typed_array_object(this_value)) {
        return mal_value_new_undefined();
    }
    return mal_value_from_string(mal_intrinsic_ascii(vm, mal_typed_array_name(mal_value_to_typed_array_object(this_value)->kind)));
}

// ---- prototype methods ---------------------------------------------------

static MalValue mal_ta_at(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    f64 relative;
    if (!mal_ta_to_integer(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &relative)) {
        return mal_value_new_undefined();
    }
    f64 actual = relative < 0 ? (f64) length + relative : relative;
    if (actual < 0 || actual >= (f64) length) {
        return mal_value_new_undefined();
    }
    return mal_typed_array_object_get(vm, array, (u32) actual);
}

static bool mal_ta_uniform_fill_byte(u64 bits, u32 element_size, u8 *fill_byte) {
    u8 byte_value = (u8) bits;
    u64 repeated = (u64) byte_value * UINT64_C(0x0101010101010101);
    *fill_byte = byte_value;
    switch (element_size) {
        case 1:
            return true;
        case 2:
            return (u16) bits == (u16) repeated;
        case 4:
            return (u32) bits == (u32) repeated;
        case 8:
            return bits == repeated;
        default:
            return false;
    }
}

static void mal_ta_fill_span(const MalTypedArraySpan *span, u64 bits, u32 start, u32 end) {
    if (start >= end) return;
    u8 fill_byte;
    bool uniform_bytes = mal_ta_uniform_fill_byte(bits, span->element_size, &fill_byte);
    byte *data = span->data + (usize) start * span->element_size;
    if (span->shared) {
        // Keep multi-byte stores element-sized; memset would change write granularity.
        if (span->element_size == 1) mal_shared_bytes_fill(data, fill_byte, end - start);
        else for (u32 i = start; i < end; i++) mal_typed_array_span_store_bits(span, i, bits);
    } else if (uniform_bytes) memset(data, fill_byte, (usize) (end - start) * span->element_size);
    else if (span->element_size == 2) for (u32 i = 0; i < end - start; i++) mal_scalar_store_native_u16(data + (usize) i * 2, (u16) bits);
    else if (span->element_size == 4) for (u32 i = 0; i < end - start; i++) mal_scalar_store_native_u32(data + (usize) i * 4, (u32) bits);
    else for (u32 i = 0; i < end - start; i++) mal_scalar_store_native_u64(data + (usize) i * 8, bits);
}

static MalValue mal_ta_fill(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_writable(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    // Coerce and lower the fill value exactly once, before start/end coercion.
    u64 bits;
    if (!mal_typed_array_coerce_element_bits(vm, array->kind,
            arg_count >= 1 ? args[0] : mal_value_new_undefined(), &bits)) {
        return mal_value_new_undefined();
    }

    u32 start;
    if (!mal_ta_relative(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), length, 0, &start)) {
        return mal_value_new_undefined();
    }
    u32 end;
    if (!mal_ta_relative(vm, arg_count >= 3 ? args[2] : mal_value_new_undefined(), length, length, &end)) {
        return mal_value_new_undefined();
    }
    if (!mal_ta_revalidate(vm, array)) {
        return mal_value_new_undefined();
    }
    // The view length is re-read after coercion (a resizable buffer may have
    // shrunk); clamp start/end so we never write past the current extent.
    MalTypedArraySpan span;
    if (!mal_typed_array_object_span(array, &span)) {
        return mal_value_new_undefined();
    }
    u32 current = span.length;
    if (start > current) {
        start = current;
    }
    if (end > current) {
        end = current;
    }
    mal_ta_fill_span(&span, bits, start, end);
    return this_value;
}

/** What compiled code enters, which only answers when every argument is a Number. */
static MalValue mal_ta_fill_direct_entry(MAL_NATIVE_DIRECT_PARAMETERS) {
    MalValue values[3] = {first, count == ~2 ? second : MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    if (count == 3) memcpy(values, (const MalValue *) (uptr) first, sizeof values);
    else if (count != ~1 && count != ~2) MAL_NATIVE_DECLINE();
    if (!mal_value_is_typed_array_object(receiver) || !mal_ops_is_number(values[0]) ||
        !(mal_value_is_undefined(values[1]) || mal_ops_is_number(values[1])) ||
        !(mal_value_is_undefined(values[2]) || mal_ops_is_number(values[2]))) MAL_NATIVE_DECLINE();
    const MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
    MalTypedArraySpan span;
    if (array->buffer->immutable || mal_typed_array_is_bigint(array->kind) ||
        !mal_typed_array_object_span(array, &span)) MAL_NATIVE_DECLINE();
    u64 bits;
    u32 start;
    u32 end;
    (void) mal_typed_array_coerce_element_bits(vm, span.kind, values[0], &bits);
    (void) mal_ta_relative(vm, values[1], span.length, 0, &start);
    (void) mal_ta_relative(vm, values[2], span.length, span.length, &end);
    mal_ta_fill_span(&span, bits, start, end);
    return receiver;
}

static MalValue mal_ta_set(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_raw(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    if (array->buffer->immutable) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot write to an immutable buffer");
        return mal_value_new_undefined();
    }
    MalValue source = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    // ToIntegerOrInfinity(offset), then a negative offset is a RangeError.
    f64 offset_number;
    if (!mal_ta_to_integer(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), &offset_number)) {
        return mal_value_new_undefined();
    }
    if (offset_number < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Start offset is negative");
        return mal_value_new_undefined();
    }
    // The offset was the last coercion before a typed-array source's copy, so the spans
    // validated here stay current through it.
    MalTypedArraySpan target_span;
    if (!mal_typed_array_object_span(array, &target_span)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "TypedArray is out of bounds");
        return mal_value_new_undefined();
    }
    u32 offset = offset_number > 4294967295.0 ? UINT32_MAX : (u32) offset_number;
    u32 length = target_span.length;

    if (mal_value_is_typed_array_object(source)) {
        MalTypedArrayObject *src = mal_value_to_typed_array_object(source);
        MalTypedArraySpan source_span;
        if (!mal_typed_array_object_span(src, &source_span)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "TypedArray is out of bounds");
            return mal_value_new_undefined();
        }
        u32 src_length = source_span.length;
        if ((u64) offset + src_length > length) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Source is too large");
            return mal_value_new_undefined();
        }
        // SetTypedArrayFromTypedArray checks the extent before the content types, so a
        // source that is too large reports the RangeError even across BigInt kinds.
        if (mal_typed_array_is_bigint(array->kind) != mal_typed_array_is_bigint(src->kind)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot mix BigInt and non-BigInt typed arrays");
            return mal_value_new_undefined();
        }
        // Distinct wrappers of one shared backing alias the same data block.
        bool same_block = array->buffer == src->buffer ||
            (array->buffer->shared_memory != nullptr &&
                array->buffer->shared_memory == src->buffer->shared_memory);
        if (src_length != 0) {
            if (same_block) {
                mal_ta_set_from_same_buffer(&target_span, offset, &source_span, src_length);
            } else {
                mal_typed_array_span_copy(&target_span, offset, &source_span, 0, src_length, true);
            }
        }
        return mal_value_new_undefined();
    }

    // Array-like source: ToObject then ? ToLength(? Get(src, "length")).
    MalValue length_value;
    if (!mal_vm_get_property(vm, source, mal_intrinsic_string_key(vm, "length"), &length_value)) {
        return mal_value_new_undefined();
    }
    f64 src_length_number;
    if (!mal_vm_to_number(vm, length_value, &src_length_number)) {
        return mal_value_new_undefined();
    }
    src_length_number = mal_ops_number_to_length(src_length_number);
    u32 src_length = src_length_number > 4294967295.0 ? UINT32_MAX : (u32) src_length_number;
    if ((u64) offset + src_length > length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Source is too large");
        return mal_value_new_undefined();
    }
    u32 stored = 0;
    if (mal_value_is_array_object(source)) {
        // Reading an Array's own Numbers and storing them runs no code.
        MalArrayObject *numbers = mal_value_to_array_object(source);
        if (!numbers->dense_deopted) {
            stored = (u32) mal_typed_array_object_store_number_prefix(vm, array, offset, numbers->elements,
                src_length < numbers->dense_count ? src_length : numbers->dense_count);
        }
    }
    for (u32 i = stored; i < src_length; i++) {
        MalValue element;
        if (!mal_vm_get_property(vm, source, mal_key_index(i), &element)) {
            return mal_value_new_undefined();
        }
        mal_typed_array_object_set(vm, array, offset + i, element);
        if (vm->completion.kind != MAL_COMPLETION_NORMAL) {
            return mal_value_new_undefined();
        }
    }
    return mal_value_new_undefined();
}

static MalValue mal_ta_subarray(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_raw(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    u32 start;
    if (!mal_ta_relative(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), length, 0, &start)) {
        return mal_value_new_undefined();
    }
    u32 end;
    if (!mal_ta_relative(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), length, length, &end)) {
        return mal_value_new_undefined();
    }
    u32 element_size = mal_typed_array_element_size(array->kind);
    // A length-tracking view re-derives its length from the buffer, so subarray
    // over one without an explicit end passes undefined (no count) to species.
    bool length_tracking_to_end = array->length_tracking && (arg_count < 2 || mal_value_is_undefined(args[1]));
    u32 new_length = end > start ? end - start : 0;

    u64 result_byte_offset =
        (u64) array->byte_offset + (u64) start * element_size;
    bool result_fits = result_byte_offset <= array->buffer->byte_length &&
        (length_tracking_to_end ||
            result_byte_offset + (u64) new_length * element_size <=
                array->buffer->byte_length);
    if (mal_ta_default_species(vm, array) &&
        !mal_typed_array_object_is_out_of_bounds(array) && result_fits) {
        // The default constructor would only validate these already-derived
        // in-bounds arguments and allocate a same-kind view over the same
        // buffer. Build that private view directly.
        MalTypedArrayObject *result = mal_typed_array_object_new(
            &vm->heap, mal_ta_kind_prototype(vm, array->kind),
            array->buffer, array->kind,
            (u32) result_byte_offset,
            length_tracking_to_end ? 0 : new_length,
            length_tracking_to_end);
        return mal_value_from_typed_array_object(result);
    }

    // subarray builds a new view over the SAME buffer via TypedArraySpeciesCreate
    // with «buffer, beginByteOffset[, newLength]».
    MalValue species;
    if (!mal_ta_species_constructor(vm, array, &species)) {
        return mal_value_new_undefined();
    }
    MalValue ctor_args[3] = {
        mal_value_from_array_buffer_object(array->buffer),
        mal_value_from_f64((f64) (array->byte_offset + start * element_size)),
        mal_value_from_f64((f64) new_length),
    };
    MalValue result;
    if (!mal_ta_species_construct(vm, species, ctor_args, length_tracking_to_end ? 2 : 3, -1, false, &result)) {
        return mal_value_new_undefined();
    }
    return result;
}

static MalValue mal_ta_slice(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    u32 start;
    if (!mal_ta_relative(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), length, 0, &start)) {
        return mal_value_new_undefined();
    }
    u32 end;
    if (!mal_ta_relative(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), length, length, &end)) {
        return mal_value_new_undefined();
    }
    u32 new_length = end > start ? end - start : 0;

    MalValue result;
    if (!mal_ta_species_create(vm, array, new_length, true, &result)) {
        return mal_value_new_undefined();
    }
    if (new_length > 0 && !mal_ta_revalidate(vm, array)) {
        return mal_value_new_undefined();
    }
    u32 current = mal_typed_array_object_length(array);
    u32 current_end = end < current ? end : current;
    u32 copy_length = current_end > start ? current_end - start : 0;
    if (!mal_ta_copy_elements(vm, mal_value_to_typed_array_object(result), 0, array, start, copy_length)) {
        return mal_value_new_undefined();
    }
    return result;
}

static MalValue mal_ta_copy_within(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_writable(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    u32 target;
    if (!mal_ta_relative(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), length, 0, &target)) {
        return mal_value_new_undefined();
    }
    u32 start;
    if (!mal_ta_relative(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), length, 0, &start)) {
        return mal_value_new_undefined();
    }
    u32 end;
    if (!mal_ta_relative(vm, arg_count >= 3 ? args[2] : mal_value_new_undefined(), length, length, &end)) {
        return mal_value_new_undefined();
    }
    u32 count = end > start ? end - start : 0;
    if (count > length - target) {
        count = length - target;
    }
    if (!mal_ta_revalidate(vm, array)) {
        return mal_value_new_undefined();
    }
    // Re-read the current length after coercion; clamp indices to the live
    // extent so a buffer that shrank during ToInteger can't drive an OOB move.
    u32 current = mal_typed_array_object_length(array);
    if (target > current) {
        target = current;
    }
    if (start > current) {
        start = current;
    }
    if (end > current) {
        end = current;
    }
    u32 live_count = end > start ? end - start : 0;
    if (live_count > current - target) {
        live_count = current - target;
    }
    if (count > live_count) {
        count = live_count;
    }
    u32 element_size = mal_typed_array_element_size(array->kind);
    // Overlap-safe move; the element bits move verbatim.
    bool shared = array->buffer->shared_memory != nullptr;
    mal_typed_array_copy_bytes(
        array->buffer->data + array->byte_offset + (usize) target * element_size, shared,
        array->buffer->data + array->byte_offset + (usize) start * element_size, shared,
        (usize) count * element_size);
    return this_value;
}

static MalValue mal_ta_join_numbers(
    MalVm *vm, MalValue this_value, u32 length, MalString *separator
) {
    usize separator_units;
    if (!mal_checked_size_multiply(
            mal_string_length(separator), length == 0 ? 0 : length - 1,
            MAL_STRING_MAX_CODE_UNITS, &separator_units)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return mal_value_new_undefined();
    }
    MalValue roots[2] = {this_value, mal_value_from_string(separator)};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    mal_gc_native_rooted_begin(vm);
    MalTextBuffer buffer = {.heap = &vm->heap};
    MalTextBufferStatus status = mal_text_buffer_hint_capacity(&buffer, separator_units);
    for (u32 i = 0; status == MAL_TEXT_BUFFER_OK && i < length; i++) {
        if (i != 0) {
            status = mal_text_buffer_append_string(&buffer, mal_value_to_string(roots[1]));
        }
        if (status != MAL_TEXT_BUFFER_OK) break;
        // Separator coercion may detach or resize the view after length was fixed.
        MalValue element = mal_typed_array_object_get(
            vm, mal_value_to_typed_array_object(roots[0]), i);
        if (!mal_value_is_undefined(element)) {
            status = mal_text_buffer_append_number(&buffer, element);
        }
    }
    MalValue result = mal_value_new_undefined();
    if (status == MAL_TEXT_BUFFER_OK) {
        result = mal_value_from_string(mal_text_buffer_finish(&vm->heap, &buffer));
    } else if (status == MAL_TEXT_BUFFER_LENGTH_OVERFLOW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    } else {
        mal_vm_throw_allocation_error(vm);
    }
    mal_text_buffer_dispose(&buffer);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    return result;
}

static MalValue mal_ta_join(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    MalString *separator;
    if (arg_count >= 1 && !mal_value_is_undefined(args[0])) {
        if (!mal_vm_to_string(vm, args[0], &separator)) {
            return mal_value_new_undefined();
        }
    } else {
        separator = mal_intrinsic_ascii(vm, ",");
    }

    if (!mal_typed_array_is_bigint(array->kind)) {
        return mal_ta_join_numbers(vm, this_value, length, separator);
    }

    MalRootedStringParts parts;
    if (!mal_rooted_string_parts_init(&parts, separator, length)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Invalid string length");
        return mal_value_new_undefined();
    }
    MalRootSpan this_span;
    mal_gc_root(&this_span, &this_value, 1);
    mal_gc_native_rooted_begin(vm);
    MalValue ret = mal_value_new_undefined();
    for (u32 i = 0; i < length; i++) {
        MalValue element = mal_typed_array_object_get(vm, array, i);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (mal_value_is_nil(element)) {
            if (!mal_rooted_string_parts_append(&parts, nullptr)) {
                mal_vm_throw_error(
                    vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                    "Invalid string length");
                goto done;
            }
            continue;
        }
        MalString *part = mal_ops_to_string(&vm->heap, element);
        if (part == nullptr) goto done;
        if (!mal_rooted_string_parts_append(&parts, part)) {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "Invalid string length");
            goto done;
        }
    }
    MalString *result;
    if (!mal_rooted_string_parts_flatten(vm, &parts, &result)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Invalid string length");
        goto done;
    }
    ret = mal_value_from_string(result);
done:
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&this_span);
    mal_rooted_string_parts_dispose(&parts);
    return ret;
}

// %TypedArray%.prototype.toLocaleString: each element formats through
// ? ToString(? Invoke(element, "toLocaleString", « locales, options »)), joined with ",".
static MalValue mal_ta_to_locale_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    MalKey to_locale_key = mal_intrinsic_string_key(vm, "toLocaleString");
    MalString *separator = mal_intrinsic_ascii(vm, ",");

    MalRootedStringParts parts;
    if (!mal_rooted_string_parts_init(&parts, separator, length)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Invalid string length");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {this_value, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalValue locale_args[] = {
        arg_count > 0 ? args[0] : mal_value_new_undefined(),
        arg_count > 1 ? args[1] : mal_value_new_undefined(),
    };
    MalRootSpan locale_span;
    mal_gc_root(&locale_span, locale_args, countof(locale_args));
    MalRootSpan this_span;
    mal_gc_root(&this_span, roots, countof(roots));
    mal_gc_native_rooted_begin(vm);
    MalValue ret = mal_value_new_undefined();
    for (u32 i = 0; i < length; i++) {
        roots[1] = mal_typed_array_object_get(vm, array, i);
        MalValue element = roots[1];
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (mal_value_is_nil(element)) {
            if (!mal_rooted_string_parts_append(&parts, nullptr)) {
                mal_vm_throw_error(
                    vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                    "Invalid string length");
                goto done;
            }
            continue;
        }
        if (!mal_vm_get_property(vm, element, to_locale_key, &roots[2])) {
            goto done;
        }
        MalCompletion completion = mal_vm_call_value(vm, roots[2], element, locale_args, countof(locale_args));
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            vm->completion = completion;
            goto done;
        }
        MalString *part;
        if (!mal_vm_to_string(vm, completion.value, &part)) {
            goto done;
        }
        if (!mal_rooted_string_parts_append(&parts, part)) {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "Invalid string length");
            goto done;
        }
    }
    MalString *result;
    if (!mal_rooted_string_parts_flatten(vm, &parts, &result)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Invalid string length");
        goto done;
    }
    ret = mal_value_from_string(result);
done:
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&this_span);
    mal_gc_unroot(&locale_span);
    mal_rooted_string_parts_dispose(&parts);
    return ret;
}

static MalValue mal_ta_index_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    MalValue target = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (length == 0) {
        return mal_value_from_i32(-1);
    }
    u32 from;
    if (!mal_ta_relative(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), length, 0, &from)) {
        return mal_value_new_undefined();
    }
    // indexOf consults HasProperty: an index past the current (possibly shrunk
    // or detached) extent is "not present" and never matches. Clamp the bound.
    u32 current = mal_typed_array_object_length(array);
    MalTypedArraySpan span;
    if (!mal_typed_array_object_span(array, &span)) {
        return mal_value_from_i32(-1);
    }
    if (span.element_size == 1) {
        u8 needle;
        u32 search_end = current < length ? current : length;
        if (!mal_ta_byte_search_target(&span, target, &needle) ||
            from >= search_end) {
            return mal_value_from_i32(-1);
        }
        if (span.shared) {
            for (u32 i = from; i < search_end; i++) {
                if ((u8) mal_typed_array_span_load_bits(&span, i) == needle) {
                    return mal_ops_number_value((f64) i);
                }
            }
            return mal_value_from_i32(-1);
        }
        const byte *found = memchr(
            span.data + from, needle, search_end - from);
        return found == nullptr
            ? mal_value_from_i32(-1)
            : mal_ops_number_value((f64) (found - span.data));
    }
    for (u32 i = from; i < length && i < current; i++) {
        if (mal_ta_span_matches(&span, i, target, false)) {
            return mal_ops_number_value((f64) i);
        }
    }
    return mal_value_from_i32(-1);
}

static MalValue mal_ta_last_index_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    MalValue target = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (length == 0) {
        return mal_value_from_i32(-1);
    }
    // fromIndex defaults to length-1; a negative value counts from the end.
    i64 from = (i64) length - 1;
    if (arg_count >= 2) {
        f64 number;
        if (!mal_ta_to_integer(vm, args[1], &number)) {
            return mal_value_new_undefined();
        }
        if (isinf(number) && number > 0) {
            from = (i64) length - 1;
        } else if (number < 0) {
            f64 adjusted = (f64) length + number;
            if (adjusted < 0) {
                return mal_value_from_i32(-1);
            }
            from = (i64) adjusted;
        } else {
            from = number > (f64) (length - 1) ? (i64) length - 1 : (i64) number;
        }
    }
    // lastIndexOf consults HasProperty: indices past the current (possibly
    // shrunk or detached) extent are "not present" and never match.
    u32 current = mal_typed_array_object_length(array);
    if (current == 0) {
        return mal_value_from_i32(-1);
    }
    if (from > (i64) current - 1) {
        from = (i64) current - 1;
    }
    MalTypedArraySpan span;
    if (!mal_typed_array_object_span(array, &span)) {
        return mal_value_from_i32(-1);
    }
    if (span.element_size == 1) {
        u8 needle;
        if (!mal_ta_byte_search_target(&span, target, &needle)) {
            return mal_value_from_i32(-1);
        }
        for (i64 i = from; i >= 0; i--) {
            if ((u8) mal_typed_array_span_load_bits(&span, (u32) i) == needle) {
                return mal_ops_number_value((f64) i);
            }
        }
        return mal_value_from_i32(-1);
    }
    for (i64 i = from; i >= 0; i--) {
        if (mal_ta_span_matches(&span, (u32) i, target, false)) {
            return mal_ops_number_value((f64) i);
        }
    }
    return mal_value_from_i32(-1);
}

static MalValue mal_ta_includes(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    MalValue target = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (length == 0) {
        return mal_value_new_boolean(false);
    }
    u32 from;
    if (!mal_ta_relative(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), length, 0, &from)) {
        return mal_value_new_undefined();
    }
    MalTypedArraySpan span;
    if (mal_typed_array_object_span(array, &span)) {
        u32 present_end = span.length < length ? span.length : length;
        if (span.element_size == 1) {
            u8 needle;
            if (!mal_ta_byte_search_target(&span, target, &needle)) {
                return mal_value_new_boolean(
                    mal_value_is_undefined(target) &&
                    (from > span.length ? from : span.length) < length);
            }
            if (from >= present_end) {
                return mal_value_new_boolean(false);
            }
            if (span.shared) {
                for (u32 i = from; i < present_end; i++) {
                    if ((u8) mal_typed_array_span_load_bits(&span, i) == needle) {
                        return mal_value_new_boolean(true);
                    }
                }
                return mal_value_new_boolean(false);
            }
            return mal_value_new_boolean(
                memchr(span.data + from, needle, present_end - from) !=
                nullptr);
        }
        for (u32 i = from; i < present_end; i++) {
            if (mal_ta_span_matches(&span, i, target, true)) {
                return mal_value_new_boolean(true);
            }
        }
        if (mal_value_is_undefined(target) &&
            (from > span.length ? from : span.length) < length) {
            return mal_value_new_boolean(true);
        }
        return mal_value_new_boolean(false);
    }

    // A coercing fromIndex can detach the buffer. includes still performs Get
    // for every captured index, whose IntegerIndexedElementGet result is then
    // undefined; retain that observable edge instead of treating it as a span.
    bool target_nan = mal_value_is_nan(target);
    for (u32 i = from; i < length; i++) {
        MalValue element = mal_typed_array_object_get(vm, array, i);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
        // includes uses SameValueZero, so NaN matches NaN.
        if (mal_value_is_truthy(mal_ops_strict_equal(element, target)) || (target_nan && mal_value_is_nan(element))) {
            return mal_value_new_boolean(true);
        }
    }
    return mal_value_new_boolean(false);
}

static MalValue mal_ta_reverse(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_writable(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    MalTypedArraySpan span;
    if (!mal_typed_array_object_span(array, &span)) {
        return mal_value_new_undefined();
    }
    for (u32 i = 0; i < span.length / 2; i++) {
        u32 other = span.length - 1 - i;
        u64 a = mal_typed_array_span_load_bits(&span, i);
        u64 b = mal_typed_array_span_load_bits(&span, other);
        mal_typed_array_span_store_bits(&span, i, b);
        mal_typed_array_span_store_bits(&span, other, a);
    }
    return this_value;
}

typedef enum MalTaIterOp {
    MAL_TA_FOR_EACH,
    MAL_TA_MAP,
    MAL_TA_FILTER,
    MAL_TA_FIND,
    MAL_TA_FIND_INDEX,
    MAL_TA_FIND_LAST,
    MAL_TA_FIND_LAST_INDEX,
    MAL_TA_SOME,
    MAL_TA_EVERY,
} MalTaIterOp;

static MalValue mal_ta_iterate(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalTaIterOp op) {
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    MalValue callback = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_callable(callback)) {
        mal_error_throw_not_callable(vm, callback);
        return mal_value_new_undefined();
    }
    MalValue this_arg = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    u32 length = mal_typed_array_object_length(array);

    MalValue mapped = mal_value_new_undefined();
    MalTypedArrayObject *map_result = nullptr;
    if (op == MAL_TA_MAP) {
        // TypedArraySpeciesCreate(O, «len») runs before the callbacks.
        if (!mal_ta_species_create(vm, array, length, true, &mapped)) {
            return mal_value_new_undefined();
        }
        map_result = mal_value_to_typed_array_object(mapped);
    }
    // filter collects matching elements first, then builds the result.
    MalValue *kept = nullptr;
    usize kept_count = 0;
    if (op == MAL_TA_FILTER) {
        kept = malloc(sizeof(MalValue) * (length == 0 ? 1 : length));
    }

    // Lift GC suppression so a long allocating callback cannot grow the heap
    // without bound. Heap scratch that must survive a collection inside a callback
    // is rooted: obj_roots[0] = MAP result; obj_roots[1] = the in-flight callback
    // return (held across the element store, whose ToNumber/ToBigInt may re-enter
    // JS) and later the FILTER result; the `kept` span = collected elements; and
    // call_args per call. Numeric elements are non-heap and ignored by the scan,
    // but a BigInt typed array yields heap values, so root uniformly.
    MalValue obj_roots[2] = {mapped, mal_value_new_undefined()};
    MalRootSpan obj_span, kept_span;
    mal_gc_root(&obj_span, obj_roots, 2);
    mal_gc_root(&kept_span, kept, 0);
    mal_gc_native_rooted_begin(vm);
    MalValue ret = mal_value_new_undefined();

    // Numeric elements load inline; each load still rechecks detachment and extent.
    bool numeric = array->kind != MAL_TA_BIGINT64 && array->kind != MAL_TA_BIGUINT64;
    u32 element_size = mal_typed_array_element_size(array->kind);
    bool last = op == MAL_TA_FIND_LAST || op == MAL_TA_FIND_LAST_INDEX;
    for (u32 step = 0; step < length; step++) {
        u32 i = last ? length - 1 - step : step;
        MalValue element = numeric
            ? mal_vm_exact_numeric_typed_array_load(array, i, array->kind, element_size)
            : mal_typed_array_object_get(vm, array, i);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        MalValue call_args[3] = {element, mal_value_from_i32((i32) i), this_value};
        MalRootSpan call_span;
        mal_gc_root(&call_span, call_args, 3);
        MalCompletion completion = mal_vm_call_builtin_callback(vm, callback, this_arg, call_args, 3);
        mal_gc_unroot(&call_span);
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            vm->completion = completion;
            goto done;
        }
        obj_roots[1] = completion.value; // held across the MAP element store
        bool truthy = mal_value_is_truthy(completion.value);

        switch (op) {
            case MAL_TA_MAP:
                mal_typed_array_object_set(vm, map_result, i, completion.value);
                break;
            case MAL_TA_FILTER:
                if (truthy) {
                    kept[kept_count++] = element;
                    kept_span.count = (i32) kept_count;
                }
                break;
            case MAL_TA_FIND:
            case MAL_TA_FIND_LAST:
                if (truthy) {
                    ret = element;
                    goto done;
                }
                break;
            case MAL_TA_FIND_INDEX:
            case MAL_TA_FIND_LAST_INDEX:
                if (truthy) {
                    ret = mal_ops_number_value((f64) i);
                    goto done;
                }
                break;
            case MAL_TA_SOME:
                if (truthy) {
                    ret = mal_value_new_boolean(true);
                    goto done;
                }
                break;
            case MAL_TA_EVERY:
                if (!truthy) {
                    ret = mal_value_new_boolean(false);
                    goto done;
                }
                break;
            case MAL_TA_FOR_EACH:
                break;
        }
    }

    switch (op) {
        case MAL_TA_MAP:
            ret = mapped;
            break;
        case MAL_TA_FILTER: {
            MalValue result;
            if (!mal_ta_species_create(vm, array, (u32) kept_count, true, &result)) {
                break; // ret stays undefined; throw pending
            }
            obj_roots[1] = result;
            MalTypedArrayObject *out = mal_value_to_typed_array_object(result);
            for (usize i = 0; i < kept_count; i++) {
                mal_typed_array_object_set(vm, out, (u32) i, kept[i]);
            }
            ret = result;
            break;
        }
        case MAL_TA_FIND:
        case MAL_TA_FIND_LAST:
            ret = mal_value_new_undefined();
            break;
        case MAL_TA_FIND_INDEX:
        case MAL_TA_FIND_LAST_INDEX:
            ret = mal_value_from_i32(-1);
            break;
        case MAL_TA_SOME:
            ret = mal_value_new_boolean(false);
            break;
        case MAL_TA_EVERY:
            ret = mal_value_new_boolean(true);
            break;
        case MAL_TA_FOR_EACH:
            ret = mal_value_new_undefined();
            break;
    }

done:
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&kept_span);
    mal_gc_unroot(&obj_span);
    free(kept);
    return ret;
}

#define MAL_TA_ITER_METHOD(fn_name, op_value) \
    static MalValue fn_name(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) { \
        (void) new_target; \
        return mal_ta_iterate(vm, this_value, args, arg_count, op_value); \
    }

MAL_TA_ITER_METHOD(mal_ta_for_each, MAL_TA_FOR_EACH)
MAL_TA_ITER_METHOD(mal_ta_map, MAL_TA_MAP)
MAL_TA_ITER_METHOD(mal_ta_filter, MAL_TA_FILTER)
MAL_TA_ITER_METHOD(mal_ta_find, MAL_TA_FIND)
MAL_TA_ITER_METHOD(mal_ta_find_index, MAL_TA_FIND_INDEX)
MAL_TA_ITER_METHOD(mal_ta_find_last, MAL_TA_FIND_LAST)
MAL_TA_ITER_METHOD(mal_ta_find_last_index, MAL_TA_FIND_LAST_INDEX)
MAL_TA_ITER_METHOD(mal_ta_some, MAL_TA_SOME)
MAL_TA_ITER_METHOD(mal_ta_every, MAL_TA_EVERY)

static MalValue mal_ta_reduce_impl(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool from_right) {
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    MalValue callback = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_callable(callback)) {
        mal_error_throw_not_callable(vm, callback);
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    bool has_accumulator = arg_count >= 2;
    MalValue roots[] = {has_accumulator ? args[1] : MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, this_value};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    mal_gc_native_rooted_begin(vm);
    MalValue ret = MAL_VALUE_UNDEFINED;

    for (u32 step = 0; step < length; step++) {
        u32 i = from_right ? length - 1 - step : step;
        // Each Get observes the current buffer extent, while iteration keeps its initial length.
        MalValue element = mal_typed_array_object_get(vm, array, i);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        roots[1] = element;
        if (!has_accumulator) {
            roots[0] = element;
            has_accumulator = true;
        } else {
            MalValue call_args[] = {roots[0], element, mal_ops_number_value((f64) i), this_value};
            MalCompletion completion = mal_vm_call_builtin_callback(
                vm, callback, MAL_VALUE_UNDEFINED, call_args, 4);
            if (completion.kind != MAL_COMPLETION_NORMAL) {
                vm->completion = completion;
                goto done;
            }
            roots[0] = completion.value;
        }
    }

    if (!has_accumulator) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Reduce of empty array with no initial value");
        goto done;
    }
    ret = roots[0];

done:
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    return ret;
}

static MalValue mal_ta_reduce(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    return mal_ta_reduce_impl(vm, this_value, args, arg_count, false);
}

static MalValue mal_ta_reduce_right(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    return mal_ta_reduce_impl(vm, this_value, args, arg_count, true);
}

// Default TypedArray sort order over raw element bits: numeric ascending (NaN
// last, -0 before +0). Equal values compare equal so the merge remains stable,
// including distinct NaN payloads.
static i32 mal_ta_compare_raw(
    MalTypedArrayKind kind, u64 a, u64 b) {
    switch (kind) {
        case MAL_TA_INT8: {
            i8 x = mal_scalar_i8_from_bits((u8) a);
            i8 y = mal_scalar_i8_from_bits((u8) b);
            return x < y ? -1 : x > y ? 1 : 0;
        }
        case MAL_TA_UINT8:
        case MAL_TA_UINT8_CLAMPED: {
            u8 x = (u8) a;
            u8 y = (u8) b;
            return x < y ? -1 : x > y ? 1 : 0;
        }
        case MAL_TA_INT16: {
            i16 x = mal_scalar_i16_from_bits((u16) a);
            i16 y = mal_scalar_i16_from_bits((u16) b);
            return x < y ? -1 : x > y ? 1 : 0;
        }
        case MAL_TA_UINT16: {
            u16 x = (u16) a;
            u16 y = (u16) b;
            return x < y ? -1 : x > y ? 1 : 0;
        }
        case MAL_TA_INT32: {
            i32 x = mal_scalar_i32_from_bits((u32) a);
            i32 y = mal_scalar_i32_from_bits((u32) b);
            return x < y ? -1 : x > y ? 1 : 0;
        }
        case MAL_TA_UINT32: {
            u32 x = (u32) a;
            u32 y = (u32) b;
            return x < y ? -1 : x > y ? 1 : 0;
        }
        case MAL_TA_BIGINT64: {
            i64 x = mal_scalar_i64_from_bits(a);
            i64 y = mal_scalar_i64_from_bits(b);
            return x < y ? -1 : x > y ? 1 : 0;
        }
        case MAL_TA_BIGUINT64:
            return a < b ? -1 : a > b ? 1 : 0;
        default:
            break;
    }

    f64 x = mal_typed_array_number_from_bits(kind, a);
    f64 y = mal_typed_array_number_from_bits(kind, b);
    if (isnan(x)) {
        return isnan(y) ? 0 : 1;
    }
    if (isnan(y)) {
        return -1;
    }
    if (x < y) {
        return -1;
    }
    if (x > y) {
        return 1;
    }
    if (x == 0 && y == 0) {
        if (signbit(x) && !signbit(y)) {
            return -1;
        }
        if (!signbit(x) && signbit(y)) {
            return 1;
        }
    }
    return 0;
}

static void mal_ta_sort_default(MalTypedArrayObject *array) {
    MalTypedArraySpan target;
    if (!mal_typed_array_object_span(array, &target) || target.length < 2) {
        return;
    }

    if (target.length <= MAL_SORT_LINEAR_INSERTION_BLOCK) {
        // Keep the original bits for stable NaN payloads. Complete the snapshot
        // before writing back to a potentially shared view.
        u64 sorted[MAL_SORT_LINEAR_INSERTION_BLOCK];
        for (u32 i = 0; i < target.length; i++) {
            u64 value = mal_typed_array_span_load_bits(&target, i);
            u32 j = i;
            while (j > 0 && mal_ta_compare_raw(target.kind, sorted[j - 1], value) > 0) {
                sorted[j] = sorted[j - 1];
                j--;
            }
            sorted[j] = value;
        }
        for (u32 i = 0; i < target.length; i++) {
            mal_typed_array_span_store_bits(&target, i, sorted[i]);
        }
        return;
    }

    usize byte_length = (usize) target.length * target.element_size;
    byte *source_data = malloc(byte_length);
    byte *scratch_data = malloc(byte_length);
    mal_typed_array_copy_bytes(source_data, false, target.data, target.shared, byte_length);

    MalTypedArraySpan source = target;
    MalTypedArraySpan scratch = target;
    source.shared = false;
    scratch.shared = false;
    u32 width = 1;
    while (width < target.length) {
        source.data = source_data;
        scratch.data = scratch_data;
        u32 base = 0;
        while (base < target.length) {
            u32 remaining = target.length - base;
            u32 middle = width < remaining ? base + width : target.length;
            remaining = target.length - middle;
            u32 end = width < remaining ? middle + width : target.length;
            u32 left = base;
            u32 right = middle;
            for (u32 out = base; out < end; out++) {
                bool take_left = right >= end ||
                    (left < middle && mal_ta_compare_raw(target.kind,
                        mal_typed_array_span_load_bits(&source, left),
                        mal_typed_array_span_load_bits(&source, right)) <= 0);
                u32 selected = take_left ? left++ : right++;
                mal_typed_array_span_store_bits(&scratch, out,
                    mal_typed_array_span_load_bits(&source, selected));
            }
            base = end;
        }
        byte *swap = source_data;
        source_data = scratch_data;
        scratch_data = swap;
        width = width > target.length / 2 ? target.length : width * 2;
    }

    mal_typed_array_copy_bytes(target.data, target.shared, source_data, false, byte_length);
    free(source_data);
    free(scratch_data);
}

static bool mal_ta_compare_callback(
    MalVm *vm, MalValue compare, MalValue left, MalValue right, i32 *order) {
    f64 direct_order;
    MalNumericSortComparison direct = mal_vm_try_numeric_sort_comparison(
        vm, compare, left, right, &direct_order);
    if (direct != MAL_NUMERIC_SORT_FALLBACK) {
        if (direct == MAL_NUMERIC_SORT_THROW) return false;
        *order = direct_order < 0 ? -1 : direct_order > 0 ? 1 : 0;
        return true;
    }
    MalValue call_args[2] = {left, right};
    MalRootSpan call_span;
    mal_gc_root(&call_span, call_args, 2);
    MalCompletion completion = mal_vm_call_builtin_callback(
        vm, compare, mal_value_new_undefined(), call_args, 2);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        mal_gc_unroot(&call_span);
        vm->completion = completion;
        return false;
    }
    call_args[0] = completion.value;
    f64 result;
    if (!mal_vm_to_number(vm, completion.value, &result)) {
        mal_gc_unroot(&call_span);
        return false;
    }
    mal_gc_unroot(&call_span);
    *order = isnan(result) ? 0 : (result < 0 ? -1 : result > 0 ? 1 : 0);
    return true;
}

MalValue mal_builtin_typed_array_sort(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalTypedArrayObject *array = mal_ta_this_writable(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    MalValue compare = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_undefined(compare) && !mal_value_is_callable(compare)) {
        mal_error_throw_comparator(vm, compare);
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    if (length < 2) {
        return this_value;
    }
    if (mal_value_is_undefined(compare)) {
        mal_ta_sort_default(array);
        return this_value;
    }

    MalValue *values = malloc(sizeof(MalValue) * length);
    MalValue *scratch = malloc(sizeof(MalValue) * length);
    for (u32 i = 0; i < length; i++) {
        values[i] = mal_typed_array_object_get(vm, array, i);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            free(scratch);
            free(values);
            return mal_value_new_undefined();
        }
        scratch[i] = mal_value_new_undefined();
    }

    // A user comparator can collect; root both merge buffers (BigInt arrays hold
    // heap elements) and lift GC suppression. Bottom-up stable merge sort bounds
    // comparator calls to O(n log n), while keeping all array writes until after
    // the comparator phase.
    MalRootSpan values_span, scratch_span;
    mal_gc_root(&values_span, values, (i32) length);
    mal_gc_root(&scratch_span, scratch, (i32) length);
    mal_gc_native_rooted_begin(vm);
    MalValue ret = this_value;

    MalExactScriptCall runtime_callback;
    bool nominated = (vm->exact_script_call == nullptr ||
        vm->exact_script_call->callee != compare) &&
        mal_vm_prepare_builtin_callback(vm, compare, &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
    }
    MalValue *source = values;
    MalValue *destination = scratch;
    // A whole-sort kernel is a non-reentrant scalar leaf; direct callbacks alone
    // can still call JavaScript and must keep the rooted per-pair path.
    MalExactScriptCall *leaf = vm->exact_script_call;
    if (leaf == nullptr || leaf->callee != compare || leaf->numeric_sort_kernel == nullptr ||
        leaf->numeric_sort_comparator == nullptr || leaf->numeric_sort_key_count != 0) {
        leaf = nullptr;
    }
#if MAL_PROFILE
    leaf = nullptr;
#endif
#if MAL_REALMS
    if (leaf != nullptr && mal_vm_callee_realm(vm, compare) != vm->current_realm) {
        leaf = nullptr;
    }
#endif
    // NaN inputs retain the existing merge's choice for inconsistent ordering.
    for (u32 i = 0; leaf != nullptr && i < length; i++) {
        if (!mal_ops_is_number(values[i]) || isnan(mal_ops_number_as_f64(values[i]))) {
            leaf = nullptr;
        }
    }
    usize key_bytes;
    f64 *keys = leaf == nullptr ||
        !mal_checked_size_multiply(length, sizeof(f64) * 2, SIZE_MAX, &key_bytes)
        ? nullptr : malloc(key_bytes);
    if (keys != nullptr) {
        if (!mal_vm_enter_compiled(vm, leaf->function_index)) {
            free(keys);
            ret = mal_value_new_undefined();
            goto done;
        }
        leaf->numeric_sort_kernel(values, scratch, keys, length);
        mal_vm_leave_compiled(vm);
        free(keys);
        goto writeback;
    }
    u32 width = 1;
    while (width < length) {
        u32 base = 0;
        while (base < length) {
            u32 remaining = length - base;
            u32 middle = width < remaining ? base + width : length;
            remaining = length - middle;
            u32 end = width < remaining ? middle + width : length;
            u32 left = base;
            u32 right = middle;
            for (u32 out = base; out < end; out++) {
                bool take_left = right >= end;
                if (!take_left && left < middle) {
                    i32 order;
                    if (!mal_ta_compare_callback(
                            vm, compare, source[left], source[right], &order)) {
                        ret = mal_value_new_undefined();
                        goto done;
                    }
                    take_left = order <= 0;
                } else if (left < middle) {
                    take_left = true;
                }
                destination[out] = take_left
                    ? source[left++] : source[right++];
            }
            base = end;
        }
        MalValue *swap = source;
        source = destination;
        destination = swap;
        width = width > length / 2 ? length : width * 2;
    }

writeback:
    for (u32 i = 0; i < length; i++) {
        mal_typed_array_object_set(vm, array, i, source[i]);
    }

done:
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&scratch_span);
    mal_gc_unroot(&values_span);
    free(scratch);
    free(values);
    return ret;
}

// %TypedArray%.prototype.toReversed(): a new array of the SAME type (not via
// @@species) holding this array's elements in reverse. The receiver is left
// unchanged. Elements are already numeric, so no user coercion runs.
static MalValue mal_ta_to_reversed(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    MalValue result = mal_ta_create_uninitialized(vm, array->kind, length);
    MalTypedArrayObject *out = mal_value_to_typed_array_object(result);
    MalTypedArraySpan source_span, result_span;
    if (!mal_typed_array_object_span(array, &source_span) ||
        !mal_typed_array_object_span(out, &result_span)) {
        return mal_value_new_undefined();
    }
    for (u32 i = 0; i < length; i++) {
        mal_typed_array_span_store_bits(&result_span, i,
            mal_typed_array_span_load_bits(&source_span, length - 1 - i));
    }
    return result;
}

// %TypedArray%.prototype.toSorted(comparefn): a new same-type array holding this
// array's elements sorted. Validates the comparator first, copies into a fresh
// array, then sorts that copy in place (so the comparator can never observe or
// mutate the original through the sort). Same-type, not @@species.
MalValue mal_builtin_typed_array_to_sorted(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalValue compare = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_undefined(compare) && !mal_value_is_callable(compare)) {
        mal_error_throw_comparator(vm, compare);
        return mal_value_new_undefined();
    }
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    MalValue result = mal_ta_create_uninitialized(vm, array->kind, length);
    // Comparator entry can collect the fresh copy before it reaches a VM register.
    MalRootSpan result_root;
    mal_gc_root(&result_root, &result, 1);
    if (!mal_ta_copy_elements(vm, mal_value_to_typed_array_object(result), 0, array, 0, length)) {
        mal_gc_unroot(&result_root);
        return mal_value_new_undefined();
    }
    MalValue sorted = mal_builtin_typed_array_sort(vm, result, args, arg_count, new_target, callee);
    mal_gc_unroot(&result_root);
    if (vm->completion.kind != MAL_COMPLETION_NORMAL) {
        return mal_value_new_undefined();
    }
    return sorted;
}

// %TypedArray%.prototype.with(index, value): a new same-type array equal to this
// one but with element `index` replaced by `value`. ToIntegerOrInfinity(index)
// and the value coercion (ToBigInt/ToNumber) run before the bounds check, which
// throws RangeError for an out-of-range index. Same-type, not @@species.
static MalValue mal_ta_with(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalTypedArrayObject *array = mal_ta_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);

    f64 relative;
    if (!mal_ta_to_integer(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &relative)) {
        return mal_value_new_undefined();
    }
    f64 actual = relative >= 0 ? relative : (f64) length + relative;

    u64 replacement_bits;
    if (!mal_typed_array_coerce_element_bits(vm, array->kind,
            arg_count >= 2 ? args[1] : mal_value_new_undefined(),
            &replacement_bits)) {
        return mal_value_new_undefined();
    }

    // IsValidIntegerIndex observes the live post-coercion extent. The result
    // still has the original captured length, so a newly-valid grown index can
    // lie beyond it and simply replace no copied element.
    u32 current_length = mal_typed_array_object_length(array);
    if (mal_typed_array_object_is_out_of_bounds(array) || actual < 0 || actual >= (f64) current_length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid typed array index");
        return mal_value_new_undefined();
    }
    u32 actual_index = (u32) actual;

    MalValue result = mal_ta_create_uninitialized(vm, array->kind, length);
    MalTypedArrayObject *out = mal_value_to_typed_array_object(result);
    MalTypedArraySpan source_span, result_span;
    if (!mal_typed_array_object_span(array, &source_span) ||
        !mal_typed_array_object_span(out, &result_span)) {
        return mal_value_new_undefined();
    }
    for (u32 i = 0; i < length; i++) {
        u64 bits;
        if (i == actual_index) {
            bits = replacement_bits;
        } else if (i < source_span.length) {
            bits = mal_typed_array_span_load_bits(&source_span, i);
        } else if (!mal_typed_array_coerce_element_bits(
                vm, array->kind, mal_value_new_undefined(), &bits)) {
            return mal_value_new_undefined();
        }
        mal_typed_array_span_store_bits(&result_span, i, bits);
    }
    return result;
}

static MalValue mal_ta_keys(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    if (mal_ta_this(vm, this_value) == nullptr) {
        return mal_value_new_undefined();
    }
    return mal_vm_new_builtin_iterator(vm, MAL_ITERATOR_ARRAY_KEYS, this_value);
}

static MalValue mal_ta_values(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    if (mal_ta_this(vm, this_value) == nullptr) {
        return mal_value_new_undefined();
    }
    return mal_vm_new_builtin_iterator(vm, MAL_ITERATOR_ARRAY_VALUES, this_value);
}

static MalValue mal_ta_entries(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    if (mal_ta_this(vm, this_value) == nullptr) {
        return mal_value_new_undefined();
    }
    return mal_vm_new_builtin_iterator(vm, MAL_ITERATOR_ARRAY_ENTRIES, this_value);
}

// ---- statics -------------------------------------------------------------

// Which of the realm's own typed array constructors this is, or -1.
static i32 mal_ta_kind_of_constructor(MalVm *vm, MalValue constructor) {
    if (!mal_value_is_native_function_object(constructor)) return -1;
    for (i32 index = 0; index < MAL_TA_KIND_COUNT; index++) {
        if (constructor == vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_CONSTRUCTOR_BASE + index]) return index;
    }
    return -1;
}

// TypedArrayCreate(constructor, «length»): Construct(constructor, [length]) and
// require the result to be a TypedArray with at least `length` elements. The
// receiver `this_value` is the (possibly user-supplied) constructor, so of/from
// are generic over any constructor, not just the built-in kinds. Returns false
// (vm->completion set) on a throw.
static bool mal_ta_create_from_constructor(MalVm *vm, MalValue constructor, u32 length, MalValue *out) {
    if (!mal_value_is_callable(constructor)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Constructor is not a function");
        return false;
    }
    if (vm->completion.kind == MAL_COMPLETION_NORMAL &&
        mal_vm_watched_methods_intact(vm) && length <= INT32_MAX) {
        i32 index = mal_ta_kind_of_constructor(vm, constructor);
        MalTypedArrayKind kind = (MalTypedArrayKind) index;
        if (index >= 0 && (u64) length * mal_typed_array_element_size(kind) <= UINT32_MAX) {
            vm->gc_native_frames++;
            *out = mal_ta_create(vm, kind, length);
            vm->gc_native_frames--;
            return true;
        }
    }
    MalValue arg = mal_value_from_i32((i32) length);
    MalCompletion completion = mal_vm_construct_value(vm, constructor, &arg, 1);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        vm->completion = completion;
        return false;
    }
    if (!mal_value_is_typed_array_object(completion.value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Constructor did not produce a TypedArray");
        return false;
    }
    MalTypedArrayObject *result = mal_value_to_typed_array_object(completion.value);
    if (result->buffer->immutable) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot write to an immutable buffer");
        return false;
    }
    if (mal_typed_array_object_length(result) < length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Derived TypedArray is too small");
        return false;
    }
    *out = completion.value;
    return true;
}

static MalValue mal_ta_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    u32 length = (u32) (arg_count < 0 ? 0 : arg_count);
    MalValue result;
    if (!mal_ta_create_from_constructor(vm, this_value, length, &result)) {
        return mal_value_new_undefined();
    }
    MalTypedArrayObject *array = mal_value_to_typed_array_object(result);
    // The result is held across the element stores, whose ToNumber/ToBigInt may
    // re-enter JS (valueOf) and collect; root it. The args are value-stack rooted.
    MalRootSpan result_span;
    mal_gc_root(&result_span, &result, 1);
    mal_gc_native_rooted_begin(vm);
    MalValue ret = result;
    for (i32 i = 0; i < arg_count; i++) {
        mal_typed_array_object_set(vm, array, (u32) i, args[i]);
        if (vm->completion.kind != MAL_COMPLETION_NORMAL) {
            ret = mal_value_new_undefined();
            break;
        }
    }
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&result_span);
    return ret;
}

static MalValue mal_ta_from(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    // from is generic: C is the receiver constructor (must be a constructor).
    if (!mal_value_is_callable(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "TypedArray.from requires a constructor receiver");
        return mal_value_new_undefined();
    }
    MalValue source = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue map_fn = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    if (!mal_value_is_undefined(map_fn) && !mal_value_is_callable(map_fn)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "mapfn is not a function");
        return mal_value_new_undefined();
    }
    MalValue this_arg = arg_count >= 3 ? args[2] : mal_value_new_undefined();

    MalDeferredValuesCursor cursor;
    i32 own_kind = mal_value_is_undefined(map_fn) && mal_vm_watched_methods_intact(vm)
        ? mal_ta_kind_of_constructor(vm, this_value) : -1;
    if (own_kind >= 0 && mal_vm_deferred_array_values_begin(vm, source, &cursor)) {
        MalTypedArrayObject *copied = mal_ta_from_number_array(vm, (MalTypedArrayKind) own_kind, source);
        if (copied != nullptr) return mal_value_from_typed_array_object(copied);
    }

    // Collect source elements (iterable preferred, array-like fallback).
    MalValue *values = nullptr;
    usize count = 0;
    usize capacity = 0;
    MalValue iterator_method;
    if (!mal_vm_get_property(vm, source, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &iterator_method)) {
        return mal_value_new_undefined();
    }
    if (!mal_value_is_nil(iterator_method) && !mal_value_is_callable(iterator_method)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "%TypedArray%.from requires that the property of the first argument, items[Symbol.iterator], "
            "when exists, be a function");
        return mal_value_new_undefined();
    }
    // Every phase below re-enters JS and can collect: iterator.next / array-like
    // index gets during collection, Construct during creation, and the mapfn +
    // element store during the build. Root the growing snapshot (refreshing its
    // pointer after each realloc, and only scanning filled entries), iterator
    // record, result, and in-flight mapped element, and lift GC suppression.
    MalValue extra[2] = {mal_value_new_undefined(), mal_value_new_undefined()}; // [0]=result, [1]=mapped element
    MalIteratorRecord record;
    MalRootSpan values_span, extra_span, record_span;
    bool record_rooted = false;
    MalExactScriptCall runtime_callback;
    bool nominated = false;
    mal_gc_root(&values_span, values, 0);
    mal_gc_root(&extra_span, extra, 2);
    mal_gc_native_rooted_begin(vm);
    MalValue ret = mal_value_new_undefined();

    if (mal_value_is_callable(iterator_method)) {
        if (!mal_vm_get_iterator_from_method(vm, source, iterator_method, &record)) {
            goto done;
        }
        mal_gc_root(&record_span, &record.iterator, 2);
        record_rooted = true;
        MalIteratorObject *dense_array_cursor = mal_vm_iterator_dense_array_cursor(&record);
        // Select once so generic iterators retain their original per-step path.
        if (dense_array_cursor != nullptr) {
            MalArrayObject *source_array = mal_value_to_array_object(dense_array_cursor->target);
            usize size_hint;
            if (source_array->elements != nullptr &&
                source_array->dense_count >= source_array->length &&
                mal_vm_builtin_iterator_size_hint(&record, &size_hint) &&
                size_hint > 8 && size_hint <= INT32_MAX &&
                size_hint <= SIZE_MAX / sizeof(MalValue)) {
                MalValue *reserved = malloc(size_hint * sizeof(MalValue));
                if (reserved != nullptr) {
                    values = reserved;
                    capacity = size_hint;
                    values_span.slots = values;
                }
            }
            while (true) {
                MalValue item;
                bool done_flag;
                if (!mal_vm_iterator_step_dense_array_cursor(vm, dense_array_cursor, &record, &item, &done_flag)) {
                    goto done;
                }
                if (done_flag) {
                    break;
                }
                if (count == capacity) {
                    capacity = capacity == 0 ? 8 : capacity * 2;
                    values = realloc(values, sizeof(MalValue) * capacity);
                    values_span.slots = values;
                }
                values[count++] = item;
                values_span.count = (i32) count;
            }
        } else {
            while (true) {
                MalValue item;
                bool done_flag;
                if (!mal_vm_iterator_step(vm, &record, &item, &done_flag)) {
                    goto done;
                }
                if (done_flag) {
                    break;
                }
                if (count == capacity) {
                    capacity = capacity == 0 ? 8 : capacity * 2;
                    values = realloc(values, sizeof(MalValue) * capacity);
                    values_span.slots = values;
                }
                values[count++] = item;
                values_span.count = (i32) count;
            }
        }
    } else {
        MalValue length_value;
        if (!mal_vm_get_property(vm, source, mal_intrinsic_string_key(vm, "length"), &length_value)) {
            goto done;
        }
        f64 length_number;
        if (!mal_vm_to_number(vm, length_value, &length_number)) {
            goto done;
        }
        length_number = mal_ops_number_to_length(length_number);
        u32 length = length_number > 4294967295.0 ? UINT32_MAX : (u32) length_number;
        MalValue result;
        if (!mal_ta_create_from_constructor(vm, this_value, length, &result)) {
            goto done;
        }
        extra[0] = result;
        nominated = (vm->exact_script_call == nullptr ||
            vm->exact_script_call->callee != map_fn) &&
            mal_vm_prepare_builtin_callback(vm, map_fn, &runtime_callback);
        if (nominated) {
            vm->exact_script_call = &runtime_callback;
        }
        MalTypedArrayObject *array = mal_value_to_typed_array_object(result);
        for (u32 i = 0; i < length; i++) {
            MalValue element;
            if (!mal_vm_get_property(vm, source, mal_key_index(i), &element)) {
                goto done;
            }
            if (mal_value_is_callable(map_fn)) {
                MalValue call_args[2] = {element, mal_value_from_i32((i32) i)};
                MalRootSpan call_span;
                mal_gc_root(&call_span, call_args, 2);
                MalCompletion completion = mal_vm_call_builtin_callback(vm, map_fn, this_arg, call_args, 2);
                mal_gc_unroot(&call_span);
                if (completion.kind != MAL_COMPLETION_NORMAL) {
                    vm->completion = completion;
                    goto done;
                }
                element = completion.value;
            }
            extra[1] = element;
            mal_typed_array_object_set(vm, array, i, element);
            if (vm->completion.kind != MAL_COMPLETION_NORMAL) {
                goto done;
            }
        }
        ret = result;
        goto done;
    }

    MalValue result;
    if (!mal_ta_create_from_constructor(vm, this_value, (u32) count, &result)) {
        goto done;
    }
    extra[0] = result;
    nominated = (vm->exact_script_call == nullptr ||
        vm->exact_script_call->callee != map_fn) &&
        mal_vm_prepare_builtin_callback(vm, map_fn, &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
    }
    MalTypedArrayObject *array = mal_value_to_typed_array_object(result);
    usize i = mal_value_is_undefined(map_fn)
        ? mal_typed_array_object_store_number_prefix(vm, array, 0, values, count)
        : 0;
    for (; i < count; i++) {
        MalValue element = values[i];
        if (mal_value_is_callable(map_fn)) {
            MalValue call_args[2] = {element, mal_value_from_i32((i32) i)};
            MalRootSpan call_span;
            mal_gc_root(&call_span, call_args, 2);
            MalCompletion completion = mal_vm_call_builtin_callback(vm, map_fn, this_arg, call_args, 2);
            mal_gc_unroot(&call_span);
            if (completion.kind != MAL_COMPLETION_NORMAL) {
                vm->completion = completion;
                goto done;
            }
            element = completion.value;
        }
        extra[1] = element; // held across the element store (ToNumber may re-enter)
        mal_typed_array_object_set(vm, array, (u32) i, element);
        if (vm->completion.kind != MAL_COMPLETION_NORMAL) {
            goto done;
        }
    }
    ret = result;

done:
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_gc_native_rooted_end(vm);
    if (record_rooted) {
        mal_gc_unroot(&record_span);
    }
    mal_gc_unroot(&extra_span);
    mal_gc_unroot(&values_span);
    free(values);
    return ret;
}

// ---- Uint8Array base64/hex (Uint8Array-to/from-base64 proposal) ----------

/** ValidateUint8Array: receiver must be a Uint8Array. */
static MalTypedArrayObject *mal_ta_uint8_this(MalVm *vm, MalValue this_value) {
    if (!mal_value_is_typed_array_object(this_value) ||
        mal_value_to_typed_array_object(this_value)->kind != MAL_TA_UINT8) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not a Uint8Array");
        return nullptr;
    }
    return mal_value_to_typed_array_object(this_value);
}

/** GetOptionsObject: undefined -> a fresh null-proto object, an object passes
 * through, anything else throws a TypeError. */
static bool mal_b64_get_options(MalVm *vm, MalValue value, MalValue *out) {
    if (mal_value_is_undefined(value)) {
        *out = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        return true;
    }
    if (mal_value_is_object(value)) {
        *out = value;
        return true;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "options is not an object");
    return false;
}

/** Read the "alphabet" option: "base64" (default) or "base64url". */
static bool mal_b64_read_alphabet(MalVm *vm, MalValue options, bool *url) {
    MalValue value;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "alphabet"), &value)) {
        return false;
    }
    if (mal_value_is_undefined(value)) {
        *url = false;
        return true;
    }
    if (mal_value_is_string(value)) {
        MalString *string = mal_value_to_string(value);
        if (mal_string_equals(string, mal_intrinsic_ascii(vm, "base64"))) {
            *url = false;
            return true;
        }
        if (mal_string_equals(string, mal_intrinsic_ascii(vm, "base64url"))) {
            *url = true;
            return true;
        }
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "alphabet must be 'base64' or 'base64url'");
    return false;
}

/** Read the "lastChunkHandling" option: loose (default) / strict / stop-before-partial. */
static bool mal_b64_read_last_chunk(MalVm *vm, MalValue options, MalB64LastChunk *mode) {
    MalValue value;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "lastChunkHandling"), &value)) {
        return false;
    }
    if (mal_value_is_undefined(value)) {
        *mode = MAL_B64_LOOSE;
        return true;
    }
    if (mal_value_is_string(value)) {
        MalString *string = mal_value_to_string(value);
        if (mal_string_equals(string, mal_intrinsic_ascii(vm, "loose"))) {
            *mode = MAL_B64_LOOSE;
            return true;
        }
        if (mal_string_equals(string, mal_intrinsic_ascii(vm, "strict"))) {
            *mode = MAL_B64_STRICT;
            return true;
        }
        if (mal_string_equals(string, mal_intrinsic_ascii(vm, "stop-before-partial"))) {
            *mode = MAL_B64_STOP;
            return true;
        }
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "lastChunkHandling must be 'loose', 'strict', or 'stop-before-partial'");
    return false;
}

/**
 * Decode base64 `s` into `out` (cap `max_out` bytes). Sets *read (code units
 * consumed yielding committed output) and *written. Throws SyntaxError on an
 * illegal character / bad padding / extra bits (strict). When max_out is reached
 * mid-stream, decoding stops cleanly (for setFromBase64).
 */
static bool mal_b64_decode(MalVm *vm, const MalStringSegment *s, usize len, bool url, MalB64LastChunk last_chunk, byte *out, usize max_out, usize *read_out, usize *written_out) {
    usize i = 0;
    usize written = 0;
    usize read = 0;
    u32 acc = 0;
    i32 nsext = 0;

    // maxLength reached up front (empty target): read nothing, ignore the input.
    if (max_out == 0) {
        *read_out = 0;
        *written_out = 0;
        return true;
    }

    while (i < len) {
        c16 c = mal_string_segment_code_unit_at(s, i);
        if (mal_base64_is_ascii_whitespace(c)) {
            i++;
            continue;
        }
        if (c == '=') {
            break;
        }
        i32 v = mal_base64_decode_digit(
            c, url ? MAL_BASE64_ALPHABET_URL : MAL_BASE64_ALPHABET_STANDARD);
        if (v < 0) {
            // Commit the bytes decoded so far (setFromBase64 writes up to the error).
            *read_out = read;
            *written_out = written;
            mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Invalid base64 character");
            return false;
        }
        acc = (acc << 6) | (u32) v;
        nsext++;
        i++;
        if (nsext == 4) {
            if (written + 3 > max_out) {
                // The next 3-byte chunk won't fit: stop before it (unread).
                *read_out = read;
                *written_out = written;
                return true;
            }
            out[written++] = (byte) ((acc >> 16) & 0xFF);
            out[written++] = (byte) ((acc >> 8) & 0xFF);
            out[written++] = (byte) (acc & 0xFF);
            acc = 0;
            nsext = 0;
            read = i;
            // Target full after this chunk: stop, ignoring any trailing input.
            if (written == max_out) {
                *read_out = read;
                *written_out = written;
                return true;
            }
        }
    }

    // Tail: pending sextets and/or '=' padding.
    if (nsext == 0) {
        // Only whitespace may remain (stray '=' is malformed).
        while (i < len) {
            if (!mal_base64_is_ascii_whitespace(mal_string_segment_code_unit_at(s, i))) {
                *read_out = read;
                *written_out = written;
                mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Unexpected base64 padding");
                return false;
            }
            i++;
        }
        *read_out = len;
        *written_out = written;
        return true;
    }

    bool has_padding = i < len && mal_string_segment_code_unit_at(s, i) == '=';
    i32 produced = nsext == 2 ? 1 : 2;  // bytes a 2/3-sextet partial chunk yields
    i32 used_bits = produced * 8;
    u32 extra_mask = nsext == 1 ? 0 : (1u << (nsext * 6 - used_bits)) - 1;

    // If the partial chunk's bytes cannot fit the output, stop before it (the
    // chunk and any padding stay unread) — matching the maxLength early-out.
    if (nsext >= 2 && written + (usize) produced > max_out) {
        *read_out = read;
        *written_out = written;
        return true;
    }

    if (!has_padding) {
        // No padding follows the partial chunk.
        if (last_chunk == MAL_B64_STOP) {
            // Leave the partial chunk unread.
            *read_out = read;
            *written_out = written;
            return true;
        }
        if (nsext == 1) {
            *read_out = read;
            *written_out = written;
            mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Invalid base64 length");
            return false;
        }
        if (last_chunk == MAL_B64_STRICT) {
            *read_out = read;
            *written_out = written;
            mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Missing base64 padding");
            return false;
        }
        // loose: decode the partial chunk, ignoring any extra low bits.
    } else {
        if (nsext == 1) {
            *read_out = read;
            *written_out = written;
            mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Invalid base64 length");
            return false;
        }
        i32 needed_padding = 4 - nsext;
        i32 seen = 0;
        while (seen < needed_padding && i < len && mal_string_segment_code_unit_at(s, i) == '=') {
            i++;
            seen++;
            while (i < len && mal_base64_is_ascii_whitespace(mal_string_segment_code_unit_at(s, i))) i++;
        }
        if (seen < needed_padding) {
            // Incomplete padding: stop-before-partial stops here; others error.
            if (last_chunk == MAL_B64_STOP) {
                *read_out = read;
                *written_out = written;
                return true;
            }
            *read_out = read;
            *written_out = written;
            mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Malformed base64 padding");
            return false;
        }
        // Exactly the needed padding: only whitespace may follow.
        while (i < len) {
            if (!mal_base64_is_ascii_whitespace(mal_string_segment_code_unit_at(s, i))) {
                *read_out = read;
                *written_out = written;
                mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Unexpected character after base64 padding");
                return false;
            }
            i++;
        }
        if (last_chunk == MAL_B64_STRICT && (acc & extra_mask) != 0) {
            *read_out = read;
            *written_out = written;
            mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Extra bits in base64 chunk");
            return false;
        }
    }

    u32 value = acc >> (nsext * 6 - used_bits);
    if (written + (usize) produced <= max_out) {
        for (i32 b = produced - 1; b >= 0; b--) {
            out[written++] = (byte) ((value >> (b * 8)) & 0xFF);
        }
    }

    *read_out = len;
    *written_out = written;
    return true;
}

/** Decode hex `s` into `out` (cap max_out). Throws SyntaxError on a non-hex
 * character or odd length. */
static bool mal_hex_decode(MalVm *vm, const MalStringSegment *s, usize len, byte *out, usize max_out, usize *read_out, usize *written_out) {
    if (len % 2 != 0) {
        *read_out = 0;
        *written_out = 0;
        mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Hex string length must be even");
        return false;
    }
    usize written = 0;
    usize i = 0;
    while (i + 2 <= len) {
        if (written + 1 > max_out) {
            break;
        }
        i32 hi = mal_hex_decode_digit(mal_string_segment_code_unit_at(s, i));
        i32 lo = mal_hex_decode_digit(mal_string_segment_code_unit_at(s, i + 1));
        if (hi < 0 || lo < 0) {
            // Commit the bytes decoded so far (setFromHex writes up to the error).
            *read_out = i;
            *written_out = written;
            mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Invalid hex character");
            return false;
        }
        out[written++] = (byte) ((hi << 4) | lo);
        i += 2;
    }
    *read_out = i;
    *written_out = written;
    return true;
}

/** Encode `bytes` as base64 into a fresh String. */
static MalValue mal_b64_encode(MalVm *vm, const byte *bytes, usize length, bool url, bool omit_padding) {
    usize out_length;
    if (!mal_base64_encoded_length(
            length, !omit_padding, MAL_STRING_MAX_CODE_UNITS, &out_length)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return mal_value_new_undefined();
    }
    MalString *result = mal_base64_encode_string(
        &vm->heap, bytes, length,
        url ? MAL_BASE64_ALPHABET_URL : MAL_BASE64_ALPHABET_STANDARD,
        !omit_padding);
    return mal_value_from_string(result);
}

/** Encode `bytes` as lowercase hex into a fresh String. */
static MalValue mal_hex_encode(MalVm *vm, const byte *bytes, usize length) {
    usize out_length;
    if (!mal_hex_encoded_length(length, MAL_STRING_MAX_CODE_UNITS, &out_length)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return mal_value_new_undefined();
    }
    return mal_value_from_string(
        mal_hex_encode_string(&vm->heap, bytes, length));
}

// Require a String argument (these methods never coerce).
static bool mal_b64_require_string(MalVm *vm, MalValue value, MalString **out) {
    if (!mal_value_is_string(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "argument must be a string");
        return false;
    }
    *out = mal_value_to_string(value);
    return true;
}

static MalValue mal_ta_from_base64(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalString *string;
    if (!mal_b64_require_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &string)) {
        return mal_value_new_undefined();
    }
    MalValue options;
    if (!mal_b64_get_options(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), &options)) {
        return mal_value_new_undefined();
    }
    bool url;
    MalB64LastChunk last_chunk;
    if (!mal_b64_read_alphabet(vm, options, &url) || !mal_b64_read_last_chunk(vm, options, &last_chunk)) {
        return mal_value_new_undefined();
    }

    usize len = mal_string_length(string);
    MalStringSegment units = mal_string_flat_segment(string);
    usize cap = len / 4 * 3 + 3;
    byte *bytes = malloc(cap);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    usize written;
    bool decoded = false;
    if (len >= MAL_SIMDUTF_MIN_LENGTH) {
        const void *input = units.latin1 ? (const void *) units.latin1_units : (const void *) units.utf16_units;
        decoded = mal_simdutf_from_base64(input, units.latin1, len, url, last_chunk, bytes, &written);
    }
    // The scalar decoder supplies the JS error for a malformed final chunk.
    usize read;
    if (!decoded && !mal_b64_decode(vm, &units, len, url, last_chunk, bytes, cap, &read, &written)) {
        free(bytes);
        return mal_value_new_undefined();
    }
    MalValue result = mal_ta_create(vm, MAL_TA_UINT8, (u32) written);
    MalTypedArrayObject *array = mal_value_to_typed_array_object(result);
    if (written > 0) memcpy(array->buffer->data, bytes, written);
    free(bytes);
    return result;
}

static MalValue mal_ta_from_hex(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalString *string;
    if (!mal_b64_require_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &string)) {
        return mal_value_new_undefined();
    }
    usize len = mal_string_length(string);
    MalStringSegment units = mal_string_flat_segment(string);
    byte *bytes = malloc(len / 2 + 1);
    usize read;
    usize written;
    if (!mal_hex_decode(vm, &units, len, bytes, len / 2 + 1, &read, &written)) {
        free(bytes);
        return mal_value_new_undefined();
    }
    MalValue result = mal_ta_create(vm, MAL_TA_UINT8, (u32) written);
    MalTypedArrayObject *array = mal_value_to_typed_array_object(result);
    if (written > 0) memcpy(array->buffer->data, bytes, written);
    free(bytes);
    return result;
}

// Encoders read every byte more than once; give them a private race-free copy.
static byte *mal_ta_shared_byte_snapshot(
    const MalTypedArrayObject *array, const byte *bytes, u32 length) {
    if (array->buffer->shared_memory == nullptr || length == 0) {
        return nullptr;
    }
    byte *snapshot = malloc(length);
    if (snapshot != nullptr) {
        mal_shared_bytes_read(snapshot, bytes, length);
    }
    return snapshot;
}

static MalValue mal_ta_to_base64(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalTypedArrayObject *array = mal_ta_uint8_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    MalValue options;
    if (!mal_b64_get_options(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &options)) {
        return mal_value_new_undefined();
    }
    bool url;
    if (!mal_b64_read_alphabet(vm, options, &url)) {
        return mal_value_new_undefined();
    }
    MalValue omit_value;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "omitPadding"), &omit_value)) {
        return mal_value_new_undefined();
    }
    bool omit_padding = mal_value_is_truthy(omit_value);
    if (array->buffer->detached) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot encode a detached buffer");
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    const byte *bytes = length == 0
        ? nullptr
        : array->buffer->data + array->byte_offset;
    byte *snapshot = mal_ta_shared_byte_snapshot(array, bytes, length);
    MalValue result = mal_b64_encode(vm, snapshot != nullptr ? snapshot : bytes, length, url, omit_padding);
    free(snapshot);
    return result;
}

static MalValue mal_ta_to_hex(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalTypedArrayObject *array = mal_ta_uint8_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    if (array->buffer->detached) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot encode a detached buffer");
        return mal_value_new_undefined();
    }
    u32 length = mal_typed_array_object_length(array);
    const byte *bytes = length == 0
        ? nullptr
        : array->buffer->data + array->byte_offset;
    byte *snapshot = mal_ta_shared_byte_snapshot(array, bytes, length);
    MalValue result = mal_hex_encode(vm, snapshot != nullptr ? snapshot : bytes, length);
    free(snapshot);
    return result;
}

/** Build the { read, written } result record for setFromBase64/setFromHex. */
static MalValue mal_b64_set_result(MalVm *vm, usize read, usize written) {
    if (vm->uint8_set_from_result_shape == nullptr) {
        MalString *keys[] = {
            mal_intrinsic_ascii(vm, (const byte *) "read"),
            mal_intrinsic_ascii(vm, (const byte *) "written"),
        };
        vm->uint8_set_from_result_shape =
            mal_shape_from_string_keys(&vm->heap, keys, countof(keys));
    }
    MalValue values[] = {mal_value_from_f64((f64) read), mal_value_from_f64((f64) written)};
    MalObject *prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    return mal_value_from_object(mal_object_new_shaped(
        &vm->heap, prototype, vm->uint8_set_from_result_shape, values, countof(values)));
}

/**
 * Where setFromBase64/setFromHex decode: the view itself, since both decoders store
 * only bytes they commit and never past the view's length, or a scratch buffer of
 * `capacity` bytes for shared memory, which takes the bytes through
 * mal_typed_array_copy_bytes.
 */
static byte *mal_ta_set_from_target(MalTypedArrayObject *array, u32 length, usize capacity) {
    if (array->buffer->shared_memory != nullptr) return malloc(capacity);
    return length == 0 ? nullptr : array->buffer->data + array->byte_offset;
}

static void mal_ta_set_from_commit(MalTypedArrayObject *array, byte *bytes, usize written) {
    if (array->buffer->shared_memory == nullptr) return;
    if (written > 0) {
        mal_typed_array_copy_bytes(
            array->buffer->data + array->byte_offset, true, bytes, false, written);
    }
    free(bytes);
}

static MalValue mal_ta_set_from_base64(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalTypedArrayObject *array = mal_ta_uint8_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    // Mutability is verified before any argument coercion (string/options).
    if (array->buffer->immutable) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot write to an immutable buffer");
        return mal_value_new_undefined();
    }
    MalString *string;
    if (!mal_b64_require_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &string)) {
        return mal_value_new_undefined();
    }
    MalValue options;
    if (!mal_b64_get_options(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), &options)) {
        return mal_value_new_undefined();
    }
    bool url;
    MalB64LastChunk last_chunk;
    if (!mal_b64_read_alphabet(vm, options, &url) || !mal_b64_read_last_chunk(vm, options, &last_chunk)) {
        return mal_value_new_undefined();
    }
    if (array->buffer->detached) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot write to a detached buffer");
        return mal_value_new_undefined();
    }

    u32 target_length = mal_typed_array_object_length(array);
    usize len = mal_string_length(string);
    MalStringSegment units = mal_string_flat_segment(string);
    byte *bytes = mal_ta_set_from_target(array, target_length, len / 4 * 3 + 3);
    usize read;
    usize written;
    bool ok = mal_b64_decode(vm, &units, len, url, last_chunk, bytes, target_length, &read, &written);
    // The bytes decoded before an error stay written.
    mal_ta_set_from_commit(array, bytes, written);
    if (!ok) {
        return mal_value_new_undefined();
    }
    return mal_b64_set_result(vm, read, written);
}

static MalValue mal_ta_set_from_hex(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalTypedArrayObject *array = mal_ta_uint8_this(vm, this_value);
    if (array == nullptr) {
        return mal_value_new_undefined();
    }
    if (array->buffer->immutable) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot write to an immutable buffer");
        return mal_value_new_undefined();
    }
    MalString *string;
    if (!mal_b64_require_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &string)) {
        return mal_value_new_undefined();
    }
    if (array->buffer->detached) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot write to a detached buffer");
        return mal_value_new_undefined();
    }
    u32 target_length = mal_typed_array_object_length(array);
    usize len = mal_string_length(string);
    MalStringSegment units = mal_string_flat_segment(string);
    byte *bytes = mal_ta_set_from_target(array, target_length, len / 2 + 1);
    usize read;
    usize written;
    bool ok = mal_hex_decode(vm, &units, len, bytes, target_length, &read, &written);
    mal_ta_set_from_commit(array, bytes, written);
    if (!ok) {
        return mal_value_new_undefined();
    }
    return mal_b64_set_result(vm, read, written);
}

// ---- install -------------------------------------------------------------

static void mal_ta_define_getter(MalVm *vm, MalObject *object, MalKey key, const byte *name, MalNativeFunctionCallback getter) {
    mal_intrinsic_define_accessor_n(
        vm, object, key, name, 0, getter, nullptr, 0, nullptr,
        MAL_PROPERTY_CONFIGURABLE);
}

#define MAL_TYPED_ARRAY_MEMBERS_1(X) \
    X(typed_array_members_1_at, "at", 1, mal_ta_at) \
    X(typed_array_members_1_fill, "fill", 1, mal_ta_fill, mal_ta_fill_direct_entry) \
    X(typed_array_members_1_set, "set", 1, mal_ta_set) \
    X(typed_array_members_1_subarray, "subarray", 2, mal_ta_subarray) \
    X(typed_array_members_1_slice, "slice", 2, mal_ta_slice) \
    X(typed_array_members_1_copyWithin, "copyWithin", 2, mal_ta_copy_within) \
    X(typed_array_members_1_join, "join", 1, mal_ta_join)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(typed_array_members_1, MAL_TYPED_ARRAY_MEMBERS_1)
#undef MAL_TYPED_ARRAY_MEMBERS_1

#define MAL_TYPED_ARRAY_MEMBERS_2(X) \
    X(typed_array_members_2_toLocaleString, "toLocaleString", 0, mal_ta_to_locale_string) \
    X(typed_array_members_2_indexOf, "indexOf", 1, mal_ta_index_of) \
    X(typed_array_members_2_lastIndexOf, "lastIndexOf", 1, mal_ta_last_index_of) \
    X(typed_array_members_2_includes, "includes", 1, mal_ta_includes) \
    X(typed_array_members_2_reverse, "reverse", 0, mal_ta_reverse) \
    X(typed_array_members_2_sort, "sort", 1, mal_builtin_typed_array_sort) \
    X(typed_array_members_2_toReversed, "toReversed", 0, mal_ta_to_reversed) \
    X(typed_array_members_2_toSorted, "toSorted", 1, mal_builtin_typed_array_to_sorted) \
    X(typed_array_members_2_with, "with", 2, mal_ta_with) \
    X(typed_array_members_2_forEach, "forEach", 1, mal_ta_for_each) \
    X(typed_array_members_2_map, "map", 1, mal_ta_map) \
    X(typed_array_members_2_filter, "filter", 1, mal_ta_filter) \
    X(typed_array_members_2_find, "find", 1, mal_ta_find) \
    X(typed_array_members_2_findIndex, "findIndex", 1, mal_ta_find_index) \
    X(typed_array_members_2_findLast, "findLast", 1, mal_ta_find_last) \
    X(typed_array_members_2_findLastIndex, "findLastIndex", 1, mal_ta_find_last_index) \
    X(typed_array_members_2_some, "some", 1, mal_ta_some) \
    X(typed_array_members_2_every, "every", 1, mal_ta_every) \
    X(typed_array_members_2_reduce, "reduce", 1, mal_ta_reduce) \
    X(typed_array_members_2_reduceRight, "reduceRight", 1, mal_ta_reduce_right) \
    X(typed_array_members_2_keys, "keys", 0, mal_ta_keys) \
    X(typed_array_members_2_entries, "entries", 0, mal_ta_entries)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(typed_array_members_2, MAL_TYPED_ARRAY_MEMBERS_2)
#undef MAL_TYPED_ARRAY_MEMBERS_2

#define MAL_TYPED_ARRAY_MEMBERS_3(X) \
    X(typed_array_members_3_from, "from", 1, mal_ta_from) \
    X(typed_array_members_3_of, "of", 0, mal_ta_of)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(typed_array_members_3, MAL_TYPED_ARRAY_MEMBERS_3)
#undef MAL_TYPED_ARRAY_MEMBERS_3

#define MAL_TYPED_ARRAY_MEMBERS_4(X) \
    X(typed_array_members_4_fromBase64, "fromBase64", 1, mal_ta_from_base64) \
    X(typed_array_members_4_fromHex, "fromHex", 1, mal_ta_from_hex)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(typed_array_members_4, MAL_TYPED_ARRAY_MEMBERS_4)
#undef MAL_TYPED_ARRAY_MEMBERS_4

#define MAL_TYPED_ARRAY_MEMBERS_5(X) \
    X(typed_array_members_5_toBase64, "toBase64", 0, mal_ta_to_base64) \
    X(typed_array_members_5_toHex, "toHex", 0, mal_ta_to_hex) \
    X(typed_array_members_5_setFromBase64, "setFromBase64", 1, mal_ta_set_from_base64)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(typed_array_members_5, MAL_TYPED_ARRAY_MEMBERS_5)
#undef MAL_TYPED_ARRAY_MEMBERS_5

void mal_builtin_typed_array_install(MalVm *vm) {
    MalObject *object_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);

    // %TypedArray% and %TypedArray%.prototype.
    MalObject *ta_prototype = mal_object_new(&vm->heap, object_prototype);
    MalNativeFunctionObject *ta_constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "TypedArray"), 0, mal_builtin_typed_array_abstract_constructor);
    vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_CONSTRUCTOR] = mal_value_from_native_function_object(ta_constructor);
    vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_PROTOTYPE] = mal_value_from_object(ta_prototype);

    mal_intrinsic_define_data(vm, (MalObject *) ta_constructor, "prototype", vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, ta_prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    // Shared accessors and methods live on %TypedArray%.prototype.
    mal_ta_define_getter(vm, ta_prototype, mal_intrinsic_string_key(vm, "length"), "get length", mal_ta_get_length);
    mal_ta_define_getter(vm, ta_prototype, mal_intrinsic_string_key(vm, "byteLength"), "get byteLength", mal_ta_get_byte_length);
    mal_ta_define_getter(vm, ta_prototype, mal_intrinsic_string_key(vm, "byteOffset"), "get byteOffset", mal_ta_get_byte_offset);
    mal_ta_define_getter(vm, ta_prototype, mal_intrinsic_string_key(vm, "buffer"), "get buffer", mal_ta_get_buffer);
    mal_ta_define_getter(vm, ta_prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), "get [Symbol.toStringTag]", mal_ta_get_to_string_tag);

    mal_builtin_members_define(vm, ta_prototype, MAL_BUILTIN_MEMBER_typed_array_members_1);
    MalPropertyLookup set = mal_object_get_own(ta_prototype, mal_intrinsic_string_key(vm, MAL_LOCAL_MEMBER_KEY("set")));
    if (set.present) vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_PROTOTYPE_SET] = set.desc.value;
    MalPropertyLookup subarray = mal_object_get_own(ta_prototype, mal_intrinsic_string_key(vm, MAL_LOCAL_MEMBER_KEY("subarray")));
    if (subarray.present) vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_PROTOTYPE_SUBARRAY] = subarray.desc.value;
    vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_SUBARRAY_LENGTH] =
        mal_value_from_native_function_object(mal_native_function_object_new_arity(
            &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "__typedArraySubarrayLength"),
            1, mal_ta_subarray_length));
    vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_SUBARRAY_BYTE_LENGTH] =
        mal_value_from_native_function_object(mal_native_function_object_new_arity(
            &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "__typedArraySubarrayByteLength"),
            1, mal_ta_subarray_byte_length));
    vm->intrinsics[MAL_INTRINSIC_TRY_TYPED_ARRAY_SUBARRAY_EXTENTS] =
        mal_value_from_native_function_object(mal_native_function_object_new_arity(
            &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "__tryTypedArraySubarrayExtents"),
            1, mal_ta_try_subarray_extents));
    MalPropertyLookup array_to_string = mal_object_get_own(
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
        mal_intrinsic_string_key(vm, "toString"));
    mal_intrinsic_define_data(
        vm, ta_prototype, "toString", array_to_string.desc.value,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_builtin_members_define(vm, ta_prototype, MAL_BUILTIN_MEMBER_typed_array_members_2);

    MalValue values_method = mal_intrinsic_define_method_n(vm, ta_prototype, "values", 0, mal_ta_values);
    MalPropertyDesc iterator_desc = mal_intrinsic_data_desc(values_method, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(ta_prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &iterator_desc);

    mal_builtin_members_define(vm, (MalObject *) ta_constructor, MAL_BUILTIN_MEMBER_typed_array_members_3);
    mal_intrinsic_define_species(vm, (MalObject *) ta_constructor);

    for (i32 k = 0; k < MAL_TA_KIND_COUNT; k++) {
        MalTypedArrayKind kind = (MalTypedArrayKind) k;
        const byte *name = mal_typed_array_name(kind);

        MalObject *prototype = mal_object_new(&vm->heap, ta_prototype);
        MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
            &vm->heap, (MalObject *) ta_constructor, mal_intrinsic_ascii(vm, name), 3, mal_ta_constructor_callbacks[kind]);
        mal_native_function_object_set_handles_new_target_prototype(constructor);

        vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_CONSTRUCTOR_BASE + kind] = mal_value_from_native_function_object(constructor);
        vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_PROTOTYPE_BASE + kind] = mal_value_from_object(prototype);

        mal_intrinsic_define_data(vm, (MalObject *) constructor, "prototype", mal_value_from_object(prototype), MAL_PROPERTY_NONE);
        mal_intrinsic_define_data(vm, prototype, "constructor", mal_value_from_native_function_object(constructor), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

        // BYTES_PER_ELEMENT on both the constructor and the prototype.
        MalValue bytes = mal_value_from_i32((i32) mal_typed_array_element_size(kind));
        mal_intrinsic_define_data(vm, (MalObject *) constructor, "BYTES_PER_ELEMENT", bytes, MAL_PROPERTY_NONE);
        mal_intrinsic_define_data(vm, prototype, "BYTES_PER_ELEMENT", bytes, MAL_PROPERTY_NONE);

        // Each concrete constructor inherits from %TypedArray%.
        mal_object_set_prototype((MalObject *) constructor, (MalObject *) ta_constructor);
    }

    vm->intrinsics[MAL_INTRINSIC_UINT8_ARRAY_CONSTRUCTOR_BYTE_LENGTH] =
        mal_value_from_native_function_object(mal_native_function_object_new_arity(
            &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "__uint8ArrayConstructorByteLength"),
            1, mal_ta_constructor_byte_length));

    // Uint8Array base64/hex (Uint8Array-to/from-base64 proposal): statics on the
    // Uint8Array constructor and methods on Uint8Array.prototype.
    MalObject *u8_constructor = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_CONSTRUCTOR_BASE + MAL_TA_UINT8]);
    MalObject *u8_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_PROTOTYPE_BASE + MAL_TA_UINT8]);
    mal_builtin_members_define(vm, u8_constructor, MAL_BUILTIN_MEMBER_typed_array_members_4);
    mal_builtin_members_define(vm, u8_prototype, MAL_BUILTIN_MEMBER_typed_array_members_5);
    mal_intrinsic_define_method_n(vm, u8_prototype, "setFromHex", 1, mal_ta_set_from_hex);
}

#include "generated/known_native_builtin_typed_array_c.inc"
