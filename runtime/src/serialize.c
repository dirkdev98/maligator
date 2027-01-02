#include "serialize.h"

#include <stdlib.h>
#include <string.h>

#include "array_buffer_object.h"
#include "array_object.h"
#include "ascii.h"
#include "builtin_data_view.h"
#include "builtin_date.h"
#include "date_object.h"
#include "gc.h"
#include "gc_process.h"
#include "heap.h"
#include "builtin_bigint.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "key.h"
#include "map_object.h"
#include "object.h"
#include "object_ops.h"
#include "primitive_wrapper_object.h"
#include "property_iter.h"
#include "regexp_object.h"
#include "regexp_engine.h"
#include "rooted_collection.h"
#include "secure_scrub.h"
#include "set_object.h"
#include "shared_memory.h"
#include "typed_array_object.h"
#include "value_ops.h"
#include "runtime/web_surface.h"
#include "vm.h"
#include "vm_ops.h"

typedef enum {
    SER_UNDEFINED = 1,
    SER_NULL,
    SER_TRUE,
    SER_FALSE,
    SER_NUMBER,
    SER_STRING,
    SER_BIGINT,
    SER_BACKREF,
    SER_OBJECT,
    SER_ARRAY,
    SER_DATE,
    SER_ARRAY_BUFFER,
    SER_SHARED_ARRAY_BUFFER,
    SER_TYPED_ARRAY,
    SER_MAP,
    SER_SET,
    SER_HOST,
    SER_DATA_VIEW,
    SER_REGEXP,
    SER_ERROR,
    SER_BOXED,
    SER_DOM_EXCEPTION,
    SER_ARRAY_BUFFER_BYTES,
} SerTag;

// Error prototypes a clone may name; anything else deserializes as Error.
static const struct {
    const char *name;
    MalIntrinsic prototype;
} ser_error_kinds[] = {
    {"Error", MAL_INTRINSIC_ERROR_PROTOTYPE},
    {"EvalError", MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE},
    {"RangeError", MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE},
    {"ReferenceError", MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE},
    {"SyntaxError", MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE},
    {"TypeError", MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE},
    {"URIError", MAL_INTRINSIC_URI_ERROR_PROTOTYPE},
};

typedef enum {
    SER_RESOURCE_BUFFER,
    SER_RESOURCE_SHARED,
    SER_RESOURCE_HOST,
} SerResourceKind;

typedef struct {
    SerResourceKind kind;
    bool sensitive;
    // Transferred buffers stay sender-owned (no bytes) until commit.
    bool transfer;
    bool resizable;
    // A transferred store small enough for an inline ArrayBuffer travels as payload
    // bytes: commit copies it to `payload_offset`, or drops it when that is
    // UINT32_MAX (listed but unreachable), and detaches the source, which keeps its
    // store until then. The resource only carries validation and commit.
    bool payload_copy;
    u32 payload_offset;
    byte *data;
    u32 length;
    u32 max_length;
    // Bytes owned at `data`: length for copies, the source allocation for
    // transfers (a resizable store reserves up to max_length or more). A
    // transfer records it at encode, while the sender still owns it; an
    // attached store's allocation never changes, so admission sees the final
    // size. Whenever `data` is non-null, this many bytes are charged to the
    // process budget (a transfer keeps the sender's charge).
    u32 capacity;
    MalSharedMemory *shared;
    MalArrayBufferStoreLease *store_lease;
    MalSerializeHostDescriptor host;
} SerResource;

// Payload bytes kept inside the snapshot record, enough for a small typed array.
#define SER_INLINE_BYTES 128u

struct MalSerializedValue {
    // `inline_bytes` until the payload outgrows it.
    byte *bytes;
    usize length;
    SerResource *resources;
    u32 resource_count;
    u32 object_count;
    bool committed;
    bool consumed;
    // Set by a failed commit, which dropped transfer_sources: the snapshot can
    // never commit, and validate keeps reporting this DataCloneError.
    const char *abort_error;
    // Sender-mutator-only until commit, which frees it on either outcome.
    // Callers keep the transfer list reachable between serialize and commit.
    MalArrayBufferObject **transfer_sources;
    u32 *transfer_resources;
    u32 transfer_count;
    // Process-budget charge for the snapshot's own allocations (record, byte
    // vector, resource and transfer tables); buffer payloads charge apart.
    usize native_charge;
    const MalSerializeHooks *hooks;
    // A small message is one allocation: the transport's header, the start of the
    // payload and the first resource and transfer slot live in the record. The sender
    // allocates it and the receiving thread frees it, so every extra block is a
    // cross-thread free. Transfer-only parts come last, after the bytes every message
    // touches.
    alignas(16) byte user_data[MAL_SERIALIZE_USER_DATA_BYTES];
    alignas(16) byte inline_bytes[SER_INLINE_BYTES];
    SerResource inline_resource;
    MalArrayBufferObject *inline_transfer_source;
    u32 inline_transfer_resource;
};

#define ENC_INLINE_ROOTS 64
#define ENC_INLINE_MEMO 32
// Graphs up to this many records find backreferences by scanning memo_roots, which
// holds every memoized value in id order; a larger one builds the hash table.
#define ENC_MEMO_LINEAR 8u

// A rooted value stack whose first entries live in the encoder itself.
typedef struct {
    MalValue *values;
    u32 count;
    u32 capacity;
    MalRootSpan span;
    MalValue inline_values[ENC_INLINE_ROOTS];
} EncRoots;

// Open-addressed identity table from object values to record ids, null until the
// graph passes ENC_MEMO_LINEAR records. It keys on raw value bits, so the encoder
// roots every memoized object: a getter may drop the last other reference, and a
// collection would let a new object reuse the address.
typedef struct {
    MalValue *keys;
    u32 *ids;
    u32 mask;
    u32 count;
    MalValue inline_keys[ENC_INLINE_MEMO];
    u32 inline_ids[ENC_INLINE_MEMO];
} EncMemo;

typedef struct {
    MalVm *vm;
    MalSerializedValue *snap;
    usize capacity;
    u32 resource_capacity;
    EncMemo memo;
    EncRoots memo_roots;
    // Keys and values of the objects being encoded, one frame per nesting level.
    EncRoots scratch;
    // Counts calls that may run JavaScript, which can redefine any property.
    u64 user_code_calls;
    // Transfer list items read once before encoding: a getter may mutate the
    // caller's array, and every later lookup must match transfer_sources.
    MalRootedValueList transfers;
    const MalSerializeLimits *limits;
    const MalSerializeHooks *hooks;
    const char *error;
    u64 copied_bytes;
} SerEncoder;

static bool enc_fail(SerEncoder *enc, const char *message) {
    if (enc->error == nullptr) {
        enc->error = message;
    }
    return false;
}

static void enc_roots_init(EncRoots *roots) {
    roots->values = roots->inline_values;
    roots->count = 0;
    roots->capacity = ENC_INLINE_ROOTS;
    mal_gc_root(&roots->span, roots->values, 0);
}

static void enc_roots_dispose(EncRoots *roots) {
    mal_gc_unroot(&roots->span);
    if (roots->values != roots->inline_values) free(roots->values);
}

static bool enc_roots_push(SerEncoder *enc, EncRoots *roots, MalValue value) {
    if (roots->count == roots->capacity) {
        if (roots->capacity > UINT32_MAX / 2) return enc_fail(enc, "out of memory while serializing");
        u32 capacity = roots->capacity * 2;
        MalValue *values = malloc((usize) capacity * sizeof(MalValue));
        if (values == nullptr) return enc_fail(enc, "out of memory while serializing");
        memcpy(values, roots->values, (usize) roots->count * sizeof(MalValue));
        if (roots->values != roots->inline_values) free(roots->values);
        roots->values = values;
        roots->capacity = capacity;
        roots->span.slots = values;
    }
    roots->values[roots->count++] = value;
    roots->span.count = (i32) roots->count;
    return true;
}

static void enc_roots_truncate(EncRoots *roots, u32 count) {
    roots->count = count;
    roots->span.count = (i32) count;
}

static void enc_memo_init(EncMemo *memo) {
    memo->keys = nullptr;
    memo->ids = nullptr;
    memo->mask = 0;
    memo->count = 0;
}

static void enc_memo_dispose(EncMemo *memo) {
    if (memo->keys == nullptr || memo->keys == memo->inline_keys) return;
    free(memo->keys);
    free(memo->ids);
}

// Object values are tagged pointers, never the all-zero empty slot.
static u32 enc_memo_slot(MalValue value, u32 mask) {
    return (u32) (((value >> 3) * UINT64_C(0x9E3779B97F4A7C15)) >> 32) & mask;
}

static bool enc_memo_find(const SerEncoder *enc, MalValue value, u32 *id) {
    const EncMemo *memo = &enc->memo;
    if (memo->keys == nullptr) {
        const EncRoots *records = &enc->memo_roots;
        for (u32 i = 0; i < records->count; i++) {
            if (records->values[i] == value) {
                *id = i;
                return true;
            }
        }
        return false;
    }
    for (u32 i = enc_memo_slot(value, memo->mask);; i = (i + 1) & memo->mask) {
        if (memo->keys[i] == value) {
            *id = memo->ids[i];
            return true;
        }
        if (memo->keys[i] == 0) return false;
    }
}

static void enc_memo_place(EncMemo *memo, MalValue value, u32 id) {
    u32 i = enc_memo_slot(value, memo->mask);
    while (memo->keys[i] != 0) i = (i + 1) & memo->mask;
    memo->keys[i] = value;
    memo->ids[i] = id;
    memo->count++;
}

// Called after `value` was pushed to memo_roots as record `id`.
static bool enc_memo_insert(SerEncoder *enc, MalValue value, u32 id) {
    EncMemo *memo = &enc->memo;
    if (memo->keys == nullptr) {
        if (id < ENC_MEMO_LINEAR) return true;
        memset(memo->inline_keys, 0, sizeof memo->inline_keys);
        memo->keys = memo->inline_keys;
        memo->ids = memo->inline_ids;
        memo->mask = ENC_INLINE_MEMO - 1;
        for (u32 i = 0; i < id; i++) enc_memo_place(memo, enc->memo_roots.values[i], i);
    }
    if ((memo->count + 1) * 2 > memo->mask + 1) {
        if (memo->mask >= UINT32_MAX / 4) return enc_fail(enc, "out of memory while serializing");
        u32 capacity = (memo->mask + 1) * 2;
        MalValue *keys = calloc(capacity, sizeof(MalValue));
        u32 *ids = malloc((usize) capacity * sizeof(u32));
        if (keys == nullptr || ids == nullptr) {
            free(keys);
            free(ids);
            return enc_fail(enc, "out of memory while serializing");
        }
        MalValue *old_keys = memo->keys;
        u32 *old_ids = memo->ids;
        u32 old_capacity = memo->mask + 1;
        memo->keys = keys;
        memo->ids = ids;
        memo->mask = capacity - 1;
        memo->count = 0;
        for (u32 i = 0; i < old_capacity; i++) {
            if (old_keys[i] != 0) enc_memo_place(memo, old_keys[i], old_ids[i]);
        }
        if (old_keys != memo->inline_keys) {
            free(old_keys);
            free(old_ids);
        }
    }
    enc_memo_place(memo, value, id);
    return true;
}

static bool enc_reserve(SerEncoder *enc, usize extra) {
    MalSerializedValue *snap = enc->snap;
    if (extra > SIZE_MAX - snap->length)
        return enc_fail(enc, "out of memory while serializing");
    usize required = snap->length + extra;
    if (enc->limits != nullptr && enc->limits->max_bytes != 0) {
        u64 maximum = enc->limits->max_bytes;
        if (enc->copied_bytes > maximum || required > maximum - enc->copied_bytes)
            return enc_fail(enc, "structured clone exceeds the byte limit");
    }
    if (required <= enc->capacity) {
        return true;
    }
    usize capacity = enc->capacity * 2;
    while (capacity < required) {
        capacity = capacity > SIZE_MAX / 2 ? required : capacity * 2;
    }
    bool inline_bytes = snap->bytes == snap->inline_bytes;
    byte *bytes = realloc(inline_bytes ? nullptr : snap->bytes, capacity);
    if (bytes == nullptr) {
        return enc_fail(enc, "out of memory while serializing");
    }
    if (inline_bytes) memcpy(bytes, snap->inline_bytes, snap->length);
    snap->bytes = bytes;
    enc->capacity = capacity;
    return true;
}

static bool enc_put(SerEncoder *enc, const void *data, usize size) {
    if (!enc_reserve(enc, size)) {
        return false;
    }
    memcpy(enc->snap->bytes + enc->snap->length, data, size);
    enc->snap->length += size;
    return true;
}

static bool enc_u8(SerEncoder *enc, u8 value) {
    return enc_put(enc, &value, 1);
}

static bool enc_u32(SerEncoder *enc, u32 value) {
    return enc_put(enc, &value, sizeof value);
}

static SerResource *enc_resource(SerEncoder *enc, u32 *out_index) {
    MalSerializedValue *snap = enc->snap;
    if (snap->resource_count == enc->resource_capacity) {
        u32 capacity = enc->resource_capacity * 4;
        bool inline_resources = snap->resources == &snap->inline_resource;
        SerResource *resources = realloc(inline_resources ? nullptr : snap->resources,
            capacity * sizeof(SerResource));
        if (resources == nullptr) {
            enc_fail(enc, "out of memory while serializing");
            return nullptr;
        }
        if (inline_resources) memcpy(resources, &snap->inline_resource, sizeof(SerResource));
        snap->resources = resources;
        enc->resource_capacity = capacity;
    }
    *out_index = snap->resource_count;
    SerResource *resource = &snap->resources[snap->resource_count++];
    memset(resource, 0, sizeof *resource);
    return resource;
}

// Assign the next record id; ids are implicit in encode order on both sides.
static bool enc_memoize(SerEncoder *enc, MalValue value) {
    MalSerializedValue *snap = enc->snap;
    if (enc->limits != nullptr && enc->limits->max_objects != 0 &&
        snap->object_count >= enc->limits->max_objects) {
        return enc_fail(enc, "structured clone exceeds the object limit");
    }
    return enc_roots_push(enc, &enc->memo_roots, value) &&
        enc_memo_insert(enc, value, snap->object_count++);
}

static bool enc_string(SerEncoder *enc, MalString *string) {
    usize length = mal_string_length(string);
    if (length > UINT32_MAX || length > SIZE_MAX / sizeof(c16) ||
        !enc_u8(enc, SER_STRING) || !enc_u32(enc, (u32) length)) {
        return enc_fail(enc, "string too large to serialize");
    }
    // String helpers read and write c16 values, so packed payloads need alignment.
    if ((enc->snap->length % sizeof(c16) != 0 && !enc_u8(enc, 0)) ||
        !enc_reserve(enc, length * sizeof(c16))) {
        return false;
    }
    mal_string_copy_range_to(string, 0, length, (c16 *) (enc->snap->bytes + enc->snap->length));
    enc->snap->length += length * sizeof(c16);
    return true;
}

static i32 transfer_index_of(SerEncoder *enc, MalValue value) {
    for (usize i = 0; i < enc->transfers.count; i++) {
        if (enc->transfers.values[i] == value) {
            return (i32) i;
        }
    }
    return -1;
}

static bool enc_value(SerEncoder *enc, MalValue value);

static bool enc_array_buffer(SerEncoder *enc, MalValue value) {
    MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(value);
    u32 index;
    if (buffer->shared) {
        SerResource *resource = enc_resource(enc, &index);
        if (resource == nullptr) {
            return false;
        }
        resource->kind = SER_RESOURCE_SHARED;
        mal_shared_memory_retain(buffer->shared_memory);
        resource->shared = buffer->shared_memory;
        return enc_memoize(enc, value) && enc_u8(enc, SER_SHARED_ARRAY_BUFFER) && enc_u32(enc, index);
    }
    if (buffer->detached) {
        return enc_fail(enc, "a detached ArrayBuffer cannot be cloned");
    }
    i32 transfer = transfer_index_of(enc, value);
    // A small fixed buffer's bytes travel in the payload and the receiver copies them
    // into an inline store, so neither side allocates or frees a native store. A
    // transfer only takes this path from an inline store, which is never pinned,
    // leased or sensitive; commit fills in its bytes.
    if (transfer >= 0 ? mal_array_buffer_object_store_is_inline(buffer)
                      : !buffer->resizable && !buffer->sensitive &&
                            buffer->byte_length <= MAL_ARRAY_BUFFER_INLINE_MAX_BYTES) {
        u32 length = buffer->byte_length;
        if (!enc_memoize(enc, value) || !enc_u8(enc, SER_ARRAY_BUFFER_BYTES) || !enc_u32(enc, length) ||
            !enc_reserve(enc, length)) {
            return false;
        }
        usize offset = enc->snap->length;
        if (transfer >= 0) {
            SerResource *resource = enc_resource(enc, &index);
            if (resource == nullptr) {
                return false;
            }
            resource->kind = SER_RESOURCE_BUFFER;
            resource->transfer = true;
            resource->payload_copy = true;
            resource->payload_offset = (u32) offset;
            resource->length = length;
            resource->max_length = length;
            resource->capacity = buffer->allocation_capacity;
            enc->snap->transfer_resources[transfer] = index;
        } else if (length > 0) {
            memcpy(enc->snap->bytes + offset, buffer->data, length);
        }
        enc->snap->length += length;
        return true;
    }
    SerResource *resource = enc_resource(enc, &index);
    if (resource == nullptr) {
        return false;
    }
    resource->kind = SER_RESOURCE_BUFFER;
    resource->sensitive = buffer->sensitive;
    resource->length = buffer->byte_length;
    resource->max_length = buffer->max_byte_length;
    resource->resizable = buffer->resizable;
    if (transfer >= 0) {
        resource->transfer = true;
        resource->capacity = buffer->allocation_capacity;
        enc->snap->transfer_resources[transfer] = index;
    } else if (buffer->byte_length > 0) {
        enc->copied_bytes += buffer->byte_length;
        if (enc->limits != nullptr && enc->limits->max_bytes != 0 &&
            enc->snap->length + enc->copied_bytes > enc->limits->max_bytes) {
            return enc_fail(enc, "structured clone exceeds the byte limit");
        }
        resource->data = malloc(buffer->byte_length);
        if (resource->data == nullptr) {
            return enc_fail(enc, "out of memory while serializing");
        }
        resource->capacity = buffer->byte_length;
        mal_gc_process_charge(resource->capacity);
        memcpy(resource->data, buffer->data, buffer->byte_length);
    }
    return enc_memoize(enc, value) && enc_u8(enc, SER_ARRAY_BUFFER) && enc_u32(enc, index);
}

static bool enc_typed_array(SerEncoder *enc, MalValue value) {
    MalTypedArrayObject *array = mal_value_to_typed_array_object(value);
    mal_array_buffer_object_refresh_shared_length(array->buffer);
    if (mal_typed_array_object_is_out_of_bounds(array)) {
        return enc_fail(enc, "an out-of-bounds TypedArray cannot be cloned");
    }
    if (!enc_memoize(enc, value) || !enc_u8(enc, SER_TYPED_ARRAY) || !enc_u8(enc, (u8) array->kind) ||
        !enc_u32(enc, array->byte_offset) || !enc_u32(enc, mal_typed_array_object_length(array)) ||
        !enc_u8(enc, array->length_tracking ? 1 : 0)) {
        return false;
    }
    // The buffer is its own record so views sharing it stay aliased.
    return enc_value(enc, mal_value_from_array_buffer_object(array->buffer));
}

static bool enc_collection(SerEncoder *enc, MalValue value, bool is_set) {
    if (!enc_memoize(enc, value) || !enc_u8(enc, is_set ? SER_SET : SER_MAP)) {
        return false;
    }
    // Snapshot entries first: a getter reached while encoding a member may
    // mutate the collection.
    MalRootedValueList entries;
    mal_rooted_value_list_init(&entries);
    if (is_set) {
        MalValue key;
        MalSetIter iter;
        mal_set_iter_init(&iter, mal_set_storage(mal_value_to_set_object(value)));
        while (mal_set_iter_next(&iter, &key)) {
            mal_rooted_value_list_append(&entries, key);
        }
    } else {
        MalValue key, mapped;
        MalMapIter iter;
        mal_map_iter_init(&iter, mal_value_to_map_object(value)->entries);
        while (mal_map_iter_next(&iter, &key, &mapped)) {
            mal_rooted_value_list_append(&entries, key);
            mal_rooted_value_list_append(&entries, mapped);
        }
    }
    bool ok = entries.count <= UINT32_MAX && enc_u32(enc, (u32) entries.count);
    for (usize i = 0; ok && i < entries.count; i++) {
        ok = enc_value(enc, entries.values[i]);
    }
    mal_rooted_value_list_dispose(&entries);
    return ok;
}

static bool enc_collect_properties(SerEncoder *enc, MalObject *object) {
    EncRoots *scratch = &enc->scratch;
    if (object->header.type == MAL_HEAP_OBJECT && mal_object_overflow(object) == nullptr) {
        // Shape slots preserve string insertion order. Index keys use overflow
        // storage, where the general iterator also handles property order.
        const MalShape *shape = mal_object_shape(object);
        for (u32 slot = 0; slot < shape->inline_count; slot++) {
            const MalShapeProp *property = &shape->props[slot];
            if ((property->attrs & MAL_PROPERTY_ENUMERABLE) == 0 || !mal_value_is_string(property->key)) continue;
            MalPropertyDesc desc = mal_object_shaped_descriptor(object, property);
            MalValue data = (desc.flags & MAL_PROPERTY_ACCESSOR) == 0 ? desc.value : mal_value_new_empty();
            if (!enc_roots_push(enc, scratch, property->key) || !enc_roots_push(enc, scratch, data)) return false;
        }
        return true;
    }
    MalPropertyIter iter;
    mal_property_iter_init(&iter, object, MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER);
    MalKey key;
    MalPropertyDesc desc;
    while (mal_property_iter_next(&iter, &key, &desc)) {
        if (key.kind == MAL_KEY_SYMBOL) continue;
        // An accessor's value is read later through Get.
        MalValue data = (desc.flags & MAL_PROPERTY_ACCESSOR) == 0 ? desc.value : mal_value_new_empty();
        if (!enc_roots_push(enc, scratch, key.value) || !enc_roots_push(enc, scratch, data)) return false;
    }
    return true;
}

// StructuredSerialize collects the keys first, then rechecks HasOwnProperty and
// calls Get per key, because a getter may delete or redefine later keys. The
// collected data values remain valid until serialization first invokes JavaScript.
static bool enc_properties(SerEncoder *enc, MalValue value) {
    EncRoots *scratch = &enc->scratch;
    u32 base = scratch->count;
    bool ok = enc_collect_properties(enc, mal_value_to_object(value));
    u64 collected_at = enc->user_code_calls;
    // The count is patched afterwards: a getter may delete a later key, which is then skipped.
    usize count_at = enc->snap->length;
    u32 written = 0;
    ok = ok && enc_u32(enc, 0);
    for (u32 i = base; ok && i < scratch->count; i += 2) {
        if (enc->user_code_calls != collected_at || mal_value_is_empty(scratch->values[i + 1])) {
            MalKey own_key = mal_key_from_value(scratch->values[i]);
            bool present = false;
            MalPropertyDesc own;
            if (!mal_vm_get_own_property(enc->vm, value, own_key, &present, &own)) {
                ok = false;
                break;
            }
            if (!present) continue;
            enc->user_code_calls++;
            MalValue property = mal_value_new_undefined();
            if (!mal_vm_get_property(enc->vm, value, own_key, &property)) {
                ok = false;
                break;
            }
            // A getter's fresh result stays rooted in this frame until encoded.
            scratch->values[i + 1] = property;
        }
        ok = enc_value(enc, scratch->values[i]) && enc_value(enc, scratch->values[i + 1]);
        written++;
    }
    if (ok) {
        memcpy(enc->snap->bytes + count_at, &written, sizeof written);
    }
    enc_roots_truncate(scratch, base);
    return ok;
}

// Reads an own data property without running accessors; *out stays undefined
// when the property is absent or an accessor.
static bool enc_own_data(SerEncoder *enc, MalValue object, const char *name, bool *found, MalValue *out) {
    MalPropertyDesc own;
    *found = false;
    if (!mal_vm_get_own_property(enc->vm, object, mal_intrinsic_string_key(enc->vm, name), found, &own)) {
        return false;
    }
    *found = *found && (own.flags & MAL_PROPERTY_ACCESSOR) == 0;
    if (*found) {
        *out = own.value;
    }
    return true;
}

// A DOMException keeps its [[name]] and [[message]] slots under private keys, so
// it serializes as itself (HTML) rather than as an Error without a message.
static bool ser_dom_exception_slots(MalVm *vm, MalValue value, MalValue *name, MalValue *message) {
    MalValue name_key = vm->intrinsics[MAL_INTRINSIC_DOM_EXCEPTION_NAME_KEY];
    if (!mal_value_is_symbol(name_key)) {
        return false;
    }
    MalObject *object = mal_value_to_object(value);
    MalPropertyLookup name_slot = mal_object_get_own(object, (MalKey) {.kind = MAL_KEY_SYMBOL, .value = name_key});
    MalPropertyLookup message_slot = mal_object_get_own(object,
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = vm->intrinsics[MAL_INTRINSIC_DOM_EXCEPTION_MESSAGE_KEY]});
    if (!name_slot.present || !message_slot.present || !mal_value_is_string(name_slot.desc.value) ||
        !mal_value_is_string(message_slot.desc.value)) {
        return false;
    }
    *name = name_slot.desc.value;
    *message = message_slot.desc.value;
    return true;
}

static bool enc_dom_exception(SerEncoder *enc, MalValue value, MalValue name, MalValue message) {
    return enc_memoize(enc, value) && enc_u8(enc, SER_DOM_EXCEPTION) &&
        enc_string(enc, mal_value_to_string(name)) && enc_string(enc, mal_value_to_string(message));
}

// HTML StructuredSerialize for Error: Get(name) mapped to a standard name (else
// "Error"; no ToString), the own data "message" ToString'd. As accompanying
// data (HTML allows it; V8 does the same) a string Get(stack) and an own data
// "cause", which is serialized as a value. Each field is read once and written
// immediately, so no getter result outlives its root.
static bool enc_error(SerEncoder *enc, MalValue value) {
    MalVm *vm = enc->vm;
    if (!enc_memoize(enc, value)) {
        return false;
    }
    MalValue field = mal_value_new_undefined();
    MalRootSpan span;
    mal_gc_root(&span, &field, 1);
    // Get and ToString below may run getters or toString.
    enc->user_code_calls++;
    bool ok = mal_vm_get_property(vm, value, mal_intrinsic_string_key(vm, "name"), &field);
    u8 kind = 0;
    if (ok && mal_value_is_string(field)) {
        for (u8 i = 0; i < sizeof ser_error_kinds / sizeof ser_error_kinds[0]; i++) {
            if (mal_string_equals_ascii(mal_value_to_string(field), ser_error_kinds[i].name)) {
                kind = i;
                break;
            }
        }
    }
    ok = ok && enc_u8(enc, SER_ERROR) && enc_u8(enc, kind);

    bool found = false;
    field = mal_value_new_undefined();
    ok = ok && enc_own_data(enc, value, "message", &found, &field);
    MalString *message = nullptr;
    ok = ok && (!found || mal_vm_to_string(vm, field, &message));
    ok = ok && enc_u8(enc, message != nullptr ? 1 : 0) && (message == nullptr || enc_string(enc, message));

    field = mal_value_new_undefined();
    ok = ok && mal_vm_get_property(vm, value, mal_intrinsic_string_key(vm, "stack"), &field);
    bool has_stack = ok && mal_value_is_string(field);
    ok = ok && enc_u8(enc, has_stack ? 1 : 0) && (!has_stack || enc_string(enc, mal_value_to_string(field)));

    field = mal_value_new_undefined();
    ok = ok && enc_own_data(enc, value, "cause", &found, &field);
    ok = ok && enc_u8(enc, found ? 1 : 0) && (!found || enc_value(enc, field));
    mal_gc_unroot(&span);
    return ok;
}

static bool enc_value(SerEncoder *enc, MalValue value) {
    MalVm *vm = enc->vm;
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return false;
    }
    if (mal_value_is_undefined(value)) {
        return enc_u8(enc, SER_UNDEFINED);
    }
    if (mal_value_is_null(value)) {
        return enc_u8(enc, SER_NULL);
    }
    if (mal_value_is_boolean(value)) {
        return enc_u8(enc, mal_value_to_boolean(value) ? SER_TRUE : SER_FALSE);
    }
    if (mal_value_is_string(value)) {
        return enc_string(enc, mal_value_to_string(value));
    }
    if (mal_value_is_bigint(value)) {
        const MalBigInt *big = mal_value_to_bigint(value);
        return enc_u8(enc, SER_BIGINT) && enc_u8(enc, big->sign < 0 ? 1 : 0)
            && enc_u32(enc, big->digit_count)
            && enc_put(enc, mal_bigint_digits(big), (usize) big->digit_count * sizeof(u64));
    }
    if (mal_value_is_symbol(value)) {
        return enc_fail(enc, "a Symbol cannot be cloned");
    }
    if (!mal_value_is_object(value)) {
        f64 number = mal_ops_to_number(value);
        return enc_u8(enc, SER_NUMBER) && enc_put(enc, &number, sizeof number);
    }
    u32 id;
    if (enc_memo_find(enc, value, &id)) {
        return enc_u8(enc, SER_BACKREF) && enc_u32(enc, id);
    }
    if (enc->hooks != nullptr && enc->hooks->reject != nullptr && enc->hooks->reject(enc->hooks->data, vm, value)) {
        return vm->completion.kind != MAL_COMPLETION_THROW &&
            enc_fail(enc, "an object marked as uncloneable cannot be cloned");
    }
    if (mal_value_is_callable(value)) {
        return enc_fail(enc, "a function cannot be cloned");
    }
    if (mal_value_is_array_buffer_object(value)) {
        return enc_array_buffer(enc, value);
    }
    if (mal_value_is_typed_array_object(value)) {
        return enc_typed_array(enc, value);
    }
    if (mal_value_is_date_object(value)) {
        f64 time = mal_value_to_date_object(value)->date_value;
        return enc_memoize(enc, value) && enc_u8(enc, SER_DATE) && enc_put(enc, &time, sizeof time);
    }
    if (mal_value_is_map_object(value) || mal_value_is_set_object(value)) {
        return enc_collection(enc, value, mal_value_is_set_object(value));
    }
    if (mal_value_is_array_object(value)) {
        u32 length = mal_array_object_length(mal_value_to_array_object(value));
        return enc_memoize(enc, value) && enc_u8(enc, SER_ARRAY) && enc_u32(enc, length) &&
            enc_properties(enc, value);
    }
    if (mal_value_is_data_view_object(value)) {
        MalDataViewObject *view = mal_value_to_data_view_object(value);
        if (mal_data_view_object_is_out_of_bounds(view)) {
            return enc_fail(enc, "an out-of-bounds DataView cannot be cloned");
        }
        bool tracking = mal_data_view_object_length_tracking(view);
        if (!enc_memoize(enc, value) || !enc_u8(enc, SER_DATA_VIEW) ||
            !enc_u32(enc, mal_data_view_object_byte_offset(view)) ||
            !enc_u32(enc, mal_data_view_object_byte_length(view)) ||
            !enc_u8(enc, tracking ? 1 : 0)) {
            return false;
        }
        return enc_value(enc, mal_value_from_array_buffer_object(mal_data_view_object_buffer(view)));
    }
    if (mal_value_is_regexp_object(value)) {
        MalRegExpObject *regexp = mal_value_to_regexp_object(value);
        return enc_memoize(enc, value) && enc_u8(enc, SER_REGEXP) &&
            enc_string(enc, regexp->source) && enc_string(enc, regexp->flags);
    }
    if (mal_value_is_primitive_wrapper(value)) {
        MalPrimitiveWrapperObject *wrapper = mal_value_to_primitive_wrapper(value);
        if (wrapper->kind == MAL_PRIMITIVE_WRAPPER_SYMBOL) {
            return enc_fail(enc, "a Symbol object cannot be cloned");
        }
        return enc_memoize(enc, value) && enc_u8(enc, SER_BOXED) &&
            enc_value(enc, wrapper->primitive_data);
    }
    if (mal_value_heap_type(value) == MAL_HEAP_OBJECT && mal_value_to_object(value)->has_error_data) {
        MalValue name, message;
        if (ser_dom_exception_slots(vm, value, &name, &message)) {
            return enc_dom_exception(enc, value, name, message);
        }
        return enc_error(enc, value);
    }
    if (enc->hooks != nullptr && enc->hooks->encode != nullptr) {
        MalSerializeHostDescriptor descriptor = {0};
        i32 transfer_index = transfer_index_of(enc, value);
        bool transfer = transfer_index >= 0;
        if (enc->hooks->encode(enc->hooks->data, vm, value, transfer, &descriptor)) {
            u32 index;
            SerResource *resource = enc_resource(enc, &index);
            if (resource == nullptr) {
                if (enc->hooks->release != nullptr) {
                    enc->hooks->release(&descriptor);
                }
                return false;
            }
            resource->kind = SER_RESOURCE_HOST;
            resource->transfer = transfer;
            resource->host = descriptor;
            if (transfer) {
                enc->snap->transfer_resources[transfer_index] = index;
            }
            return enc_memoize(enc, value) && enc_u8(enc, SER_HOST) && enc_u32(enc, index);
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return false;
        }
    }
    // Plain objects only: proxies, RegExp, Error, DataView, weak collections
    // and other exotic/host objects are rejected rather than flattened.
    if (mal_value_heap_type(value) == MAL_HEAP_OBJECT) {
        return enc_memoize(enc, value) && enc_u8(enc, SER_OBJECT) && enc_properties(enc, value);
    }
    return enc_fail(enc, "value cannot be cloned");
}

static bool enc_validate_transfers(SerEncoder *enc, MalValue list_value) {
    if (mal_value_is_undefined(list_value)) {
        return true;
    }
    if (!mal_value_is_array_object(list_value)) {
        return enc_fail(enc, "transfer list must be an array");
    }
    MalArrayObject *list = mal_value_to_array_object(list_value);
    u32 length = mal_array_object_length(list);
    if (length == 0) {
        return true;
    }
    MalSerializedValue *snap = enc->snap;
    if (length == 1) {
        snap->inline_transfer_source = nullptr;
        snap->transfer_sources = &snap->inline_transfer_source;
        snap->transfer_resources = &snap->inline_transfer_resource;
    } else {
        snap->transfer_sources = calloc(length, sizeof(MalArrayBufferObject *));
        snap->transfer_resources = calloc(length, sizeof(u32));
        if (snap->transfer_sources == nullptr || snap->transfer_resources == nullptr) {
            return enc_fail(enc, "out of memory while serializing");
        }
    }
    for (u32 i = 0; i < length; i++) {
        MalValue item;
        if (!mal_array_object_dense_get(list, i, &item)) {
            return enc_fail(enc, "transfer list item is not transferable");
        }
        if (transfer_index_of(enc, item) >= 0) {
            return enc_fail(enc, "duplicate transferable");
        }
        if (enc->hooks != nullptr && enc->hooks->untransferable != nullptr &&
            enc->hooks->untransferable(enc->hooks->data, enc->vm, item)) {
            return enc_fail(enc, "Cannot transfer object of unsupported type.");
        }
        mal_rooted_value_list_append(&enc->transfers, item);
        snap->transfer_resources[i] = UINT32_MAX;
        if (mal_value_is_array_buffer_object(item)) {
            MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(item);
            if (buffer->detached || buffer->shared || buffer->immutable ||
                mal_array_buffer_object_is_pinned(buffer)) {
                return enc_fail(enc, "ArrayBuffer cannot be transferred");
            }
            // Commit hands a native store itself to the receiver. An inline store
            // cannot outlive the sender's cell, so commit copies it instead.
            snap->transfer_sources[i] = buffer;
        } else if (enc->hooks == nullptr || enc->hooks->encode == nullptr) {
            return enc_fail(enc, "transfer list item is not transferable");
        }
    }
    snap->transfer_count = length;
    return true;
}

static bool ser_transfer_tables_inline(const MalSerializedValue *snap) {
    return snap->transfer_resources == &snap->inline_transfer_resource;
}

// Allocated transfer tables hold one slot per transfer list item.
static usize ser_transfer_sources_bytes(const MalSerializedValue *snap) {
    return snap->transfer_sources == nullptr || ser_transfer_tables_inline(snap)
        ? 0 : snap->transfer_count * sizeof(MalArrayBufferObject *);
}

static usize ser_transfer_resources_bytes(const MalSerializedValue *snap) {
    return snap->transfer_resources == nullptr || ser_transfer_tables_inline(snap)
        ? 0 : snap->transfer_count * sizeof(u32);
}

// Commit drops the sender heap pointers on either outcome, before the snapshot
// can leave the sender mutator.
static void ser_drop_transfer_sources(MalSerializedValue *snap) {
    usize bytes = ser_transfer_sources_bytes(snap);
    if (!ser_transfer_tables_inline(snap)) free(snap->transfer_sources);
    snap->transfer_sources = nullptr;
    mal_gc_process_release(bytes);
    snap->native_charge -= bytes;
}

MalSerializedValue *mal_serialize(
    MalVm *vm, MalValue value, MalValue transfer_list,
    const MalSerializeLimits *limits, const MalSerializeHooks *hooks,
    const char **out_error) {
    *out_error = nullptr;
    // Header fields only: the inline payload and slots are written before use.
    MalSerializedValue *snap = malloc(sizeof(MalSerializedValue));
    if (snap == nullptr) {
        *out_error = "out of memory while serializing";
        return nullptr;
    }
    snap->bytes = snap->inline_bytes;
    snap->length = 0;
    snap->resources = &snap->inline_resource;
    snap->resource_count = 0;
    snap->object_count = 0;
    snap->committed = false;
    snap->consumed = false;
    snap->abort_error = nullptr;
    snap->transfer_sources = nullptr;
    snap->transfer_resources = nullptr;
    snap->transfer_count = 0;
    snap->native_charge = 0;
    snap->hooks = hooks;
    MalValue roots[2] = {value, transfer_list};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    // Field by field: an aggregate initializer would zero the inline memo and root
    // arrays, about 1.5 KB per message, which their users initialize before reading.
    SerEncoder enc;
    enc.vm = vm;
    enc.snap = snap;
    enc.capacity = SER_INLINE_BYTES;
    enc.resource_capacity = 1;
    enc.user_code_calls = 0;
    enc.limits = limits;
    enc.hooks = hooks;
    enc.error = nullptr;
    enc.copied_bytes = 0;
    enc_memo_init(&enc.memo);
    enc_roots_init(&enc.memo_roots);
    enc_roots_init(&enc.scratch);
    mal_rooted_value_list_init(&enc.transfers);
    bool ok = enc_validate_transfers(&enc, transfer_list) && enc_value(&enc, value);
    // Every ArrayBuffer listed for transfer must appear in the graph so commit
    // can detach exactly the buffers the receiver will own.
    for (u32 i = 0; ok && i < snap->transfer_count; i++) {
        if (snap->transfer_resources[i] != UINT32_MAX) {
            continue;
        }
        if (snap->transfer_sources[i] != nullptr) {
            SerResource *resource = enc_resource(&enc, &snap->transfer_resources[i]);
            ok = resource != nullptr;
            if (ok) {
                resource->kind = SER_RESOURCE_BUFFER;
                resource->transfer = true;
                // The receiver cannot reach it, so an inline store is only detached.
                resource->payload_copy = mal_array_buffer_object_store_is_inline(snap->transfer_sources[i]);
                resource->payload_offset = UINT32_MAX;
                resource->sensitive = snap->transfer_sources[i]->sensitive;
                resource->length = snap->transfer_sources[i]->byte_length;
                resource->max_length = snap->transfer_sources[i]->max_byte_length;
                resource->resizable = snap->transfer_sources[i]->resizable;
                resource->capacity = snap->transfer_sources[i]->allocation_capacity;
            }
            continue;
        }
        // Host transferables listed but unreachable from the value (a Node
        // MessagePort reply port) still move with the message.
        MalValue item = enc.transfers.values[i];
        if (hooks->reject != nullptr && hooks->reject(hooks->data, vm, item)) {
            ok = vm->completion.kind != MAL_COMPLETION_THROW &&
                enc_fail(&enc, "an object marked as uncloneable cannot be transferred");
            break;
        }
        MalSerializeHostDescriptor descriptor = {0};
        if (!hooks->encode(hooks->data, vm, item, true, &descriptor)) {
            ok = vm->completion.kind != MAL_COMPLETION_THROW &&
                enc_fail(&enc, "transfer list item is not transferable");
            break;
        }
        u32 index;
        SerResource *resource = enc_resource(&enc, &index);
        if (resource == nullptr) {
            if (hooks->release != nullptr) {
                hooks->release(&descriptor);
            }
            ok = false;
            break;
        }
        resource->kind = SER_RESOURCE_HOST;
        resource->transfer = true;
        resource->host = descriptor;
        snap->transfer_resources[i] = index;
    }
    mal_rooted_value_list_dispose(&enc.transfers);
    enc_roots_dispose(&enc.scratch);
    enc_roots_dispose(&enc.memo_roots);
    enc_memo_dispose(&enc.memo);
    mal_gc_unroot(&span);
    // Getters have all run; reject a transferable they detached, closed or
    // re-transferred before the caller admits or commits anything.
    if (ok && !mal_serialized_value_validate(vm, snap, &enc.error)) {
        ok = false;
    }
    if (!ok) {
        *out_error = vm->completion.kind == MAL_COMPLETION_THROW ? nullptr : enc.error;
        mal_serialized_value_release(snap);
        return nullptr;
    }
    snap->native_charge = sizeof *snap +
        (snap->bytes == snap->inline_bytes ? 0 : enc.capacity) +
        (snap->resources == &snap->inline_resource ? 0 : (usize) enc.resource_capacity * sizeof(SerResource)) +
        ser_transfer_sources_bytes(snap) + ser_transfer_resources_bytes(snap);
    mal_gc_process_charge(snap->native_charge);
    return snap;
}

bool mal_serialized_value_validate(MalVm *vm, const MalSerializedValue *snap, const char **out_error) {
    *out_error = nullptr;
    if (snap->committed) {
        return true;
    }
    if (snap->abort_error != nullptr) {
        *out_error = snap->abort_error;
        return false;
    }
    for (u32 i = 0; i < snap->transfer_count; i++) {
        MalArrayBufferObject *source = snap->transfer_sources[i];
        if (source == nullptr) {
            continue;
        }
        // Admission sized the message by the allocation recorded at encode;
        // an attached ordinary store keeps it, so a mismatch is a defect.
        u32 index = snap->transfer_resources[i];
        if (source->detached || source->immutable ||
            mal_array_buffer_object_is_pinned(source) || index == UINT32_MAX ||
            snap->resources[index].capacity != source->allocation_capacity) {
            *out_error = "a transferred ArrayBuffer was detached during serialization";
            return false;
        }
    }
    const MalSerializeHooks *hooks = snap->hooks;
    if (hooks == nullptr || hooks->validate == nullptr) {
        return true;
    }
    for (u32 i = 0; i < snap->resource_count; i++) {
        const SerResource *resource = &snap->resources[i];
        if (resource->kind == SER_RESOURCE_HOST && resource->transfer &&
            !hooks->validate(hooks->data, vm, &resource->host)) {
            *out_error = "a transferred object was closed or transferred during serialization";
            return false;
        }
    }
    return true;
}

bool mal_serialize_commit(MalVm *vm, MalSerializedValue *snap) {
    if (snap->committed) {
        return true;
    }
    const char *error;
    if (!mal_serialized_value_validate(vm, snap, &error)) {
        if (snap->abort_error == nullptr) {
            snap->abort_error = error;
            ser_drop_transfer_sources(snap);
        }
        return false;
    }
    for (u32 i = 0; i < snap->transfer_count; i++) {
        MalArrayBufferObject *source = snap->transfer_sources[i];
        u32 index = snap->transfer_resources[i];
        if (source == nullptr || index == UINT32_MAX) {
            continue;
        }
        SerResource *resource = &snap->resources[index];
        if (resource->payload_copy) {
            // A getter may have moved the store out of the cell since encode, and
            // detach then frees it. The length is fixed.
            if (resource->payload_offset != UINT32_MAX && resource->length > 0) {
                memcpy(snap->bytes + resource->payload_offset, source->data, resource->length);
            }
            mal_array_buffer_object_detach(&vm->heap, source);
            continue;
        }
        // Steal the allocation together with its process charge; the sender
        // wrapper keeps no path to it and releases nothing. A getter may have
        // resized the source since encode, so take its current length; the
        // receiver views were encoded against the resizable/max metadata, and
        // validate proved the capacity unchanged.
        resource->data = source->data;
        resource->store_lease = mal_array_buffer_object_take_store_lease(source);
        resource->length = source->byte_length;
        resource->sensitive = source->sensitive;
        if (source->data != nullptr) {
            mal_heap_array_buffer_release(&vm->heap, source->allocation_capacity);
        }
        source->data = nullptr;
        source->allocation_capacity = 0;
        source->sensitive = false;
        mal_array_buffer_object_detach(&vm->heap, source);
    }
    for (u32 i = 0; i < snap->resource_count; i++) {
        SerResource *resource = &snap->resources[i];
        if (resource->kind == SER_RESOURCE_HOST && resource->transfer &&
            snap->hooks != nullptr && snap->hooks->commit != nullptr) {
            snap->hooks->commit(snap->hooks->data, vm, mal_value_new_undefined(), &resource->host);
        }
    }
    // transfer_resources stays for the receiver's transferred-host lookup.
    ser_drop_transfer_sources(snap);
    snap->committed = true;
    return true;
}

void *mal_serialized_value_user_data(MalSerializedValue *snap) {
    return snap->user_data;
}

u32 mal_serialized_value_transfer_count(const MalSerializedValue *snap) {
    return snap->transfer_count;
}

const MalSerializeHostDescriptor *mal_serialized_value_transferred_host(
    const MalSerializedValue *snap, u32 transfer_index) {
    if (transfer_index >= snap->transfer_count) {
        return nullptr;
    }
    u32 index = snap->transfer_resources[transfer_index];
    if (index == UINT32_MAX || snap->resources[index].kind != SER_RESOURCE_HOST) {
        return nullptr;
    }
    return &snap->resources[index].host;
}

static u64 ser_add_saturating(u64 total, u64 extra) {
    u64 sum;
    return __builtin_add_overflow(total, extra, &sum) ? UINT64_MAX : sum;
}

u64 mal_serialized_value_size(const MalSerializedValue *snap) {
    if (snap == nullptr) {
        return 0;
    }
    u64 total = sizeof *snap;
    total = ser_add_saturating(total, snap->length);
    total = ser_add_saturating(total, (u64) snap->resource_count * sizeof(SerResource));
    total = ser_add_saturating(total, (u64) snap->transfer_count * (sizeof(u32) + sizeof(void *)));
    for (u32 i = 0; i < snap->resource_count; i++) {
        const SerResource *resource = &snap->resources[i];
        // Copied and transferred buffers are owned by the message; shared
        // memory is already accounted by the process shared-memory cap. A
        // transfer's capacity is its source allocation from encode, so the
        // size is the same before and after commit even if a getter resized
        // the source.
        if (resource->kind == SER_RESOURCE_BUFFER) {
            total = ser_add_saturating(total, resource->capacity > resource->length ? resource->capacity : resource->length);
        }
    }
    return total;
}

typedef struct {
    MalVm *vm;
    MalSerializedValue *snap;
    usize cursor;
    MalValue *table; // rooted object records by id
    u32 next_id;
    const MalSerializeHooks *hooks;
    bool take;
} SerDecoder;

static bool dec_get(SerDecoder *dec, void *out, usize size) {
    if (dec->cursor + size > dec->snap->length) {
        return false;
    }
    memcpy(out, dec->snap->bytes + dec->cursor, size);
    dec->cursor += size;
    return true;
}

static bool dec_u32(SerDecoder *dec, u32 *out) {
    return dec_get(dec, out, sizeof *out);
}

static void dec_record(SerDecoder *dec, MalValue value) {
    // The encoder counted every record; a mismatch would be a codec bug.
    if (dec->next_id >= dec->snap->object_count) {
        abort();
    }
    dec->table[dec->next_id++] = value;
}

static bool dec_value(SerDecoder *dec, MalValue *out);

static bool dec_properties(SerDecoder *dec, MalObject *object) {
    u32 count;
    if (!dec_u32(dec, &count)) {
        return false;
    }
    for (u32 i = 0; i < count; i++) {
        MalValue pair[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
        MalRootSpan span;
        mal_gc_root(&span, pair, 2);
        bool ok = dec_value(dec, &pair[0]) && dec_value(dec, &pair[1]);
        if (ok) {
            // CreateDataProperty: inherited setters and __proto__ never run.
            MalPropertyDesc desc = {
                .flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
                .value = pair[1],
                .getter = mal_value_new_undefined(),
                .setter = mal_value_new_undefined(),
            };
            (void) mal_object_define_own(object, mal_key_from_value(pair[0]), &desc);
        }
        mal_gc_unroot(&span);
        if (!ok) {
            return false;
        }
    }
    return true;
}

static MalArrayBufferObject *dec_buffer(SerDecoder *dec, SerResource *resource) {
    MalVm *vm = dec->vm;
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]);
    // Resizable buffers keep resizable/maxByteLength (HTML [[ArrayBufferMaxByteLength]]).
    u32 max_length = resource->resizable ? resource->max_length : resource->length;
    if (max_length < resource->length || (resource->transfer && max_length > resource->capacity)) {
        return nullptr;
    }
    if (resource->length > resource->capacity ||
        (resource->capacity > 0 && resource->data == nullptr)) {
        return nullptr;
    }
    if (dec->take && max_length <= resource->capacity) {
        // The backing already carries its process charge; only the empty wrapper is new.
        MalArrayBufferObject *buffer = mal_array_buffer_object_new_uninitialized(
            &vm->heap, prototype, 0, 0, false, false, false);
        buffer->data = resource->data;
        buffer->store_lease = resource->store_lease;
        resource->store_lease = nullptr;
        buffer->byte_length = resource->length;
        buffer->max_byte_length = max_length;
        buffer->allocation_capacity = resource->capacity;
        buffer->resizable = resource->resizable;
        buffer->sensitive = resource->sensitive;
        if (buffer->data != nullptr) {
            mal_heap_array_buffer_acquire(&vm->heap, buffer->allocation_capacity);
        }
        resource->data = nullptr;
        return buffer;
    }
    MalArrayBufferObject *buffer = mal_array_buffer_object_new_uninitialized(
        &vm->heap, prototype, resource->length, max_length, resource->resizable, false,
        resource->sensitive);
    if (max_length > 0 && buffer->data == nullptr) {
        return nullptr;
    }
    if (resource->length > 0) {
        memcpy(buffer->data, resource->data, resource->length);
    }
    return buffer;
}

static bool dec_value(SerDecoder *dec, MalValue *out) {
    MalVm *vm = dec->vm;
    u8 tag;
    if (!dec_get(dec, &tag, 1)) {
        return false;
    }
    switch ((SerTag) tag) {
    case SER_UNDEFINED:
        *out = mal_value_new_undefined();
        return true;
    case SER_NULL:
        *out = mal_value_new_null();
        return true;
    case SER_TRUE:
    case SER_FALSE:
        *out = mal_value_new_boolean(tag == SER_TRUE);
        return true;
    case SER_NUMBER: {
        f64 number;
        if (!dec_get(dec, &number, sizeof number)) {
            return false;
        }
        *out = mal_ops_number_value(number);
        return true;
    }
    case SER_STRING: {
        u32 length;
        if (!dec_u32(dec, &length)) {
            return false;
        }
        if (dec->cursor % sizeof(c16) != 0) {
            u8 padding;
            if (!dec_get(dec, &padding, 1) || padding != 0) {
                return false;
            }
        }
        if (length > (dec->snap->length - dec->cursor) / sizeof(c16)) {
            return false;
        }
        *out = mal_value_from_string(mal_string_new_copy(
            &vm->heap, (const c16 *) (dec->snap->bytes + dec->cursor), length));
        dec->cursor += (usize) length * sizeof(c16);
        return true;
    }
    case SER_BIGINT: {
        u8 negative;
        u32 count;
        if (!dec_get(dec, &negative, 1) || !dec_u32(dec, &count) || negative > 1
            || count > MAL_BIGINT_MAX_DIGITS || (count == 0 && negative != 0)
            || count > (dec->snap->length - dec->cursor) / sizeof(u64)) return false;
        u64 small[2];
        u64 *digits = count <= countof(small) ? small : malloc((usize) count * sizeof(u64));
        if (digits == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        bool valid = dec_get(dec, digits, (usize) count * sizeof(u64))
            && (count == 0 || digits[count - 1] != 0);
        MalBigInt *big = valid ? mal_bigint_operations()->from_digits(&vm->heap, negative != 0 ? -1 : 1, digits, count) : nullptr;
        if (digits != small) free(digits);
        if (big == nullptr) return false;
        *out = mal_value_from_bigint(big);
        return true;
    }

    case SER_BACKREF: {
        u32 id;
        if (!dec_u32(dec, &id) || id >= dec->next_id) {
            return false;
        }
        *out = dec->table[id];
        return true;
    }
    case SER_OBJECT: {
        MalObject *object = mal_intrinsic_new_object(vm);
        *out = mal_value_from_object(object);
        dec_record(dec, *out);
        return dec_properties(dec, object);
    }
    case SER_ARRAY: {
        u32 length;
        if (!dec_u32(dec, &length)) {
            return false;
        }
        *out = mal_value_from_array_object(mal_intrinsic_new_array(vm, length));
        dec_record(dec, *out);
        return dec_properties(dec, mal_value_to_object(*out));
    }
    case SER_DATE: {
        f64 time;
        if (!dec_get(dec, &time, sizeof time)) {
            return false;
        }
        MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_DATE_PROTOTYPE]);
        *out = mal_value_from_date_object(mal_date_object_new(&vm->heap, prototype, mal_date_time_clip(time)));
        dec_record(dec, *out);
        return true;
    }
    case SER_ARRAY_BUFFER:
    case SER_SHARED_ARRAY_BUFFER: {
        u32 index;
        if (!dec_u32(dec, &index) || index >= dec->snap->resource_count) {
            return false;
        }
        SerResource *resource = &dec->snap->resources[index];
        MalArrayBufferObject *buffer;
        if (tag == SER_SHARED_ARRAY_BUFFER) {
            buffer = mal_array_buffer_object_wrap_shared(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_SHARED_ARRAY_BUFFER_PROTOTYPE]),
                resource->shared);
        } else {
            buffer = dec_buffer(dec, resource);
            if (buffer == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return false;
            }
        }
        *out = mal_value_from_array_buffer_object(buffer);
        dec_record(dec, *out);
        return true;
    }
    case SER_ARRAY_BUFFER_BYTES: {
        u32 length;
        if (!dec_u32(dec, &length) || length > MAL_ARRAY_BUFFER_INLINE_MAX_BYTES ||
            length > dec->snap->length - dec->cursor) {
            return false;
        }
        MalArrayBufferObject *buffer = mal_array_buffer_object_new_uninitialized(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), length, length,
            false, false, false);
        if (length > 0) {
            memcpy(buffer->data, dec->snap->bytes + dec->cursor, length);
        }
        dec->cursor += length;
        *out = mal_value_from_array_buffer_object(buffer);
        dec_record(dec, *out);
        return true;
    }
    case SER_TYPED_ARRAY: {
        u8 kind;
        u32 byte_offset;
        u32 length;
        u8 tracking;
        if (!dec_get(dec, &kind, 1) || !dec_u32(dec, &byte_offset) || !dec_u32(dec, &length) ||
            !dec_get(dec, &tracking, 1) || kind >= MAL_TA_KIND_COUNT) {
            return false;
        }
        // Reserve the view's id before its buffer record, matching encode order.
        u32 id = dec->next_id++;
        MalValue buffer_value = mal_value_new_undefined();
        MalRootSpan span;
        mal_gc_root(&span, &buffer_value, 1);
        bool ok = dec_value(dec, &buffer_value) && mal_value_is_array_buffer_object(buffer_value);
        if (ok) {
            // A view over a resizable or growable buffer may legitimately be
            // out of bounds (a getter shrank it after the view was encoded);
            // the runtime bounds-checks those. A fixed-length buffer cannot
            // change length, so an out-of-range view there is a codec defect.
            MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(buffer_value);
            u64 end = (u64) byte_offset +
                (tracking != 0 ? 0 : (u64) length * mal_typed_array_element_size((MalTypedArrayKind) kind));
            ok = buffer->resizable || buffer->shared || end <= mal_array_buffer_object_byte_length(buffer);
        }
        if (ok) {
            MalObject *prototype = mal_value_to_object(
                vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_PROTOTYPE_BASE + kind]);
            *out = mal_value_from_typed_array_object(mal_typed_array_object_new(
                &vm->heap, prototype, mal_value_to_array_buffer_object(buffer_value),
                (MalTypedArrayKind) kind, byte_offset, length, tracking != 0));
            dec->table[id] = *out;
        }
        mal_gc_unroot(&span);
        return ok;
    }
    case SER_MAP:
    case SER_SET: {
        bool is_set = tag == SER_SET;
        MalObject *prototype = mal_value_to_object(
            vm->intrinsics[is_set ? MAL_INTRINSIC_SET_PROTOTYPE : MAL_INTRINSIC_MAP_PROTOTYPE]);
        *out = is_set ? mal_value_from_set_object(mal_set_object_new(&vm->heap, prototype))
                      : mal_value_from_map_object(mal_map_object_new(&vm->heap, prototype));
        dec_record(dec, *out);
        u32 count;
        if (!dec_u32(dec, &count)) {
            return false;
        }
        usize stride = is_set ? 1 : 2;
        for (u32 i = 0; i < count; i += (u32) stride) {
            MalValue pair[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
            MalRootSpan span;
            mal_gc_root(&span, pair, 2);
            bool ok = dec_value(dec, &pair[0]) && (is_set || dec_value(dec, &pair[1]));
            if (ok && is_set) {
                mal_set_object_add(mal_value_to_set_object(*out), pair[0]);
            } else if (ok) {
                mal_map_object_set(mal_value_to_map_object(*out), pair[0], pair[1]);
            }
            mal_gc_unroot(&span);
            if (!ok) {
                return false;
            }
        }
        return true;
    }
    case SER_DATA_VIEW: {
        u32 byte_offset;
        u32 byte_length;
        u8 tracking;
        if (!dec_u32(dec, &byte_offset) || !dec_u32(dec, &byte_length) || !dec_get(dec, &tracking, 1)) {
            return false;
        }
        u32 id = dec->next_id++;
        MalValue buffer_value = mal_value_new_undefined();
        MalRootSpan span;
        mal_gc_root(&span, &buffer_value, 1);
        bool ok = dec_value(dec, &buffer_value) && mal_value_is_array_buffer_object(buffer_value);
        if (ok) {
            MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(buffer_value);
            u32 available = mal_array_buffer_object_byte_length(buffer);
            ok = buffer->resizable || buffer->shared ||
                (byte_offset <= available && (tracking != 0 || (u64) byte_offset + byte_length <= available));
        }
        if (ok) {
            MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_DATA_VIEW_PROTOTYPE]);
            *out = mal_value_from_data_view_object(mal_data_view_object_new(
                &vm->heap, prototype, mal_value_to_array_buffer_object(buffer_value),
                byte_offset, byte_length, tracking != 0));
            dec->table[id] = *out;
        }
        mal_gc_unroot(&span);
        return ok;
    }
    case SER_REGEXP: {
        MalValue strings[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
        MalRootSpan span;
        mal_gc_root(&span, strings, 2);
        bool ok = dec_value(dec, &strings[0]) && dec_value(dec, &strings[1]) &&
            mal_value_is_string(strings[0]) && mal_value_is_string(strings[1]);
        if (ok) {
            *out = mal_regexp_create_optional(vm, mal_value_to_string(strings[0]), mal_value_to_string(strings[1]));
            ok = vm->completion.kind != MAL_COMPLETION_THROW;
        }
        mal_gc_unroot(&span);
        if (ok) {
            dec_record(dec, *out);
        }
        return ok;
    }
    case SER_ERROR: {
        u8 kind;
        if (!dec_get(dec, &kind, 1) || kind >= sizeof ser_error_kinds / sizeof ser_error_kinds[0]) {
            return false;
        }
        MalObject *error = mal_object_new(
            &vm->heap, mal_value_to_object(vm->intrinsics[ser_error_kinds[kind].prototype]));
        error->has_error_data = true;
        *out = mal_value_from_object(error);
        dec_record(dec, *out);
        // message and stack (strings), then cause (any value); each is a
        // non-enumerable own data property like the constructor installs.
        static const char *const fields[] = {"message", "stack", "cause"};
        MalValue field = mal_value_new_undefined();
        MalRootSpan span;
        mal_gc_root(&span, &field, 1);
        bool ok = true;
        for (usize i = 0; ok && i < sizeof fields / sizeof fields[0]; i++) {
            u8 present;
            ok = dec_get(dec, &present, 1);
            if (!ok || present == 0) {
                continue;
            }
            ok = dec_value(dec, &field) && (i == 2 || mal_value_is_string(field));
            if (ok) {
                mal_intrinsic_define_data(vm, error, fields[i], field,
                    MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
            }
        }
        mal_gc_unroot(&span);
        return ok;
    }
    case SER_DOM_EXCEPTION: {
        // The receiver may not have named DOMException; its slots are the intrinsic keys.
        if (mal_web_events_ensure(vm) == nullptr) {
            return false;
        }
        MalObject *exception = mal_object_new(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_DOM_EXCEPTION_PROTOTYPE]));
        exception->has_error_data = true;
        *out = mal_value_from_object(exception);
        dec_record(dec, *out);
        MalValue fields[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
        MalRootSpan span;
        mal_gc_root(&span, fields, 2);
        bool ok = dec_value(dec, &fields[0]) && mal_value_is_string(fields[0]) &&
            dec_value(dec, &fields[1]) && mal_value_is_string(fields[1]);
        if (ok) {
            MalPropertyDesc desc = mal_intrinsic_data_desc(fields[0], MAL_PROPERTY_NONE);
            mal_object_define_own(exception, (MalKey) {.kind = MAL_KEY_SYMBOL,
                .value = vm->intrinsics[MAL_INTRINSIC_DOM_EXCEPTION_NAME_KEY]}, &desc);
            desc.value = fields[1];
            mal_object_define_own(exception, (MalKey) {.kind = MAL_KEY_SYMBOL,
                .value = vm->intrinsics[MAL_INTRINSIC_DOM_EXCEPTION_MESSAGE_KEY]}, &desc);
        }
        mal_gc_unroot(&span);
        return ok;
    }
    case SER_BOXED: {
        // The payload is a primitive, so no record id is consumed before ours.
        MalValue primitive = mal_value_new_undefined();
        MalRootSpan span;
        mal_gc_root(&span, &primitive, 1);
        bool ok = dec_value(dec, &primitive);
        MalPrimitiveWrapperKind kind = MAL_PRIMITIVE_WRAPPER_NUMBER;
        MalIntrinsic prototype = MAL_INTRINSIC_NUMBER_PROTOTYPE;
        if (ok && mal_value_is_string(primitive)) {
            kind = MAL_PRIMITIVE_WRAPPER_STRING;
            prototype = MAL_INTRINSIC_STRING_PROTOTYPE;
        } else if (ok && mal_value_is_boolean(primitive)) {
            kind = MAL_PRIMITIVE_WRAPPER_BOOLEAN;
            prototype = MAL_INTRINSIC_BOOLEAN_PROTOTYPE;
        } else if (ok && mal_value_is_bigint(primitive)) {
            kind = MAL_PRIMITIVE_WRAPPER_BIGINT;
            prototype = MAL_INTRINSIC_BIGINT_PROTOTYPE;
        } else if (ok && !mal_ops_is_number(primitive)) {
            ok = false;
        }
        if (ok) {
            *out = mal_value_from_primitive_wrapper(mal_primitive_wrapper_object_new(
                &vm->heap, mal_value_to_object(vm->intrinsics[prototype]), kind, primitive));
            dec_record(dec, *out);
        }
        mal_gc_unroot(&span);
        return ok;
    }
    case SER_HOST: {
        u32 index;
        if (!dec_u32(dec, &index) || index >= dec->snap->resource_count ||
            dec->hooks == nullptr || dec->hooks->decode == nullptr) {
            return false;
        }
        if (!dec->hooks->decode(dec->hooks->data, vm, &dec->snap->resources[index].host, out)) {
            return false;
        }
        dec_record(dec, *out);
        return true;
    }
    }
    return false;
}

static bool deserialize(
    MalVm *vm, MalSerializedValue *snap, const MalSerializeHooks *hooks, MalValue *out, bool take) {
    *out = mal_value_new_undefined();
    if (snap->consumed) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "structured clone was already consumed");
        return false;
    }
    if (!snap->committed && snap->transfer_count > 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "structured clone was not committed");
        return false;
    }
    if (take) snap->consumed = true;
    u32 slots = snap->object_count == 0 ? 1 : snap->object_count;
    MalValue inline_table[ENC_MEMO_LINEAR];
    MalValue *table = slots <= countof(inline_table) ? inline_table : malloc((usize) slots * sizeof(MalValue));
    if (table == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    for (u32 i = 0; i < slots; i++) {
        table[i] = mal_value_new_undefined();
    }
    MalRootSpan table_span;
    mal_gc_root(&table_span, table, (i32) slots);
    MalRootSpan out_span;
    mal_gc_root(&out_span, out, 1);
    SerDecoder dec = {.vm = vm, .snap = snap, .table = table, .hooks = hooks, .take = take};
    bool ok = dec_value(&dec, out);
    mal_gc_unroot(&out_span);
    mal_gc_unroot(&table_span);
    if (table != inline_table) free(table);
    if (!ok && vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "malformed structured clone");
    }
    return ok;
}

bool mal_deserialize(
    MalVm *vm, MalSerializedValue *snap, const MalSerializeHooks *hooks, MalValue *out) {
    return deserialize(vm, snap, hooks, out, false);
}

bool mal_deserialize_take(
    MalVm *vm, MalSerializedValue *snap, const MalSerializeHooks *hooks, MalValue *out) {
    return deserialize(vm, snap, hooks, out, true);
}

void mal_serialized_value_release(MalSerializedValue *snap) {
    if (snap == nullptr) {
        return;
    }
    for (u32 i = 0; i < snap->resource_count; i++) {
        SerResource *resource = &snap->resources[i];
        switch (resource->kind) {
        case SER_RESOURCE_BUFFER:
            if (resource->store_lease != nullptr) {
                mal_array_buffer_store_release(resource->store_lease);
            } else if (resource->data != nullptr) {
                if (resource->sensitive) {
                    mal_secure_scrub(resource->data, resource->capacity);
                }
                free(resource->data);
                mal_gc_process_release(resource->capacity);
            }
            break;
        case SER_RESOURCE_SHARED:
            mal_shared_memory_release(resource->shared);
            break;
        case SER_RESOURCE_HOST:
            if (snap->hooks != nullptr && snap->hooks->release != nullptr) {
                snap->hooks->release(&resource->host);
            }
            break;
        }
    }
    if (snap->resources != &snap->inline_resource) free(snap->resources);
    if (!ser_transfer_tables_inline(snap)) {
        free(snap->transfer_sources);
        free(snap->transfer_resources);
    }
    if (snap->bytes != snap->inline_bytes) free(snap->bytes);
    mal_gc_process_release(snap->native_charge);
    free(snap);
}
