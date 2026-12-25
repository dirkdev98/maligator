// Portions derived from Node.js lib/internal/streams/compose.js, lib/internal/streams/duplex.js, lib/internal/streams/duplexify.js, lib/internal/streams/from.js, lib/internal/streams/pipeline.js, lib/internal/streams/readable.js, lib/internal/streams/utils.js, lib/internal/streams/writable.js (MIT); see THIRD_PARTY_NOTICES.md.
#include "node_stream.h"

#include <limits.h>
#include <math.h>
#include <stdio.h>
#include <string.h>

#include "array_object.h"
#include "builtin_async_generator.h"
#include "builtin_data_view.h"
#include "builtin_iterator.h"
#include "builtin_promise.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "microtask.h"
#include "node_buffer.h"
#include "node_byte_array.h"
#include "node_events.h"
#include "node_http.h"
#include "node_module.h"
#include "node_string_decoder.h"
#include "ascii.h"
#include "web_events_object.h"
#include "utf8.h"
#include "web_readable_stream_object.h"
#include "object.h"
#include "object_ops.h"
#include "promise_object.h"
#include "property_iter.h"
#include "property_store.h"
#include "set_object.h"
#include "text_buffer.h"
#include "typed_array_object.h"
#include "value.h"
#include "vm_ops.h"
#include "web_surface.h"
#include "web_transform_stream.h"

#define STREAM_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)
#define STREAM_METHOD (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE)

static MalKey stream_static_key(MalVm *vm, const char *name) {
    return mal_intrinsic_static_string_key(vm, (const byte *) name);
}

/*
 * Node keeps a ReadableState's and WritableState's flags in one bit field behind
 * getters on the state prototypes. These states do the same: each is a
 * MalStreamStateObject whose flags, and the values Node also exposes only through
 * prototype accessors, live in C fields, so per-chunk bookkeeping never resolves a
 * property. Node's own data fields (highWaterMark, length, ...) stay ordinary own
 * properties of the state object. The `_mal*` fields are this file's bookkeeping,
 * which has no accessor, so the stream and its state show only Node's keys.
 */
#define STREAM_STATE_FLAGS(X)                                                             \
    X(OBJECT_MODE, "objectMode") X(ENDED, "ended") X(DESTROYED, "destroyed")             \
    X(CLOSE_EMITTED, "closeEmitted") X(ERROR_EMITTED, "errorEmitted")                    \
    X(NEED_DRAIN, "needDrain") X(ENDING, "ending") X(FINISHED, "finished")               \
    X(DECODE_STRINGS, "decodeStrings") X(WRITING, "writing")                             \
    X(BUFFER_PROCESSING, "bufferProcessing") X(END_EMITTED, "endEmitted")                \
    X(READING, "reading") X(SYNC, "sync") X(NEED_READABLE, "needReadable")                \
    X(EMITTED_READABLE, "emittedReadable") X(READABLE_LISTENING, "readableListening")    \
    X(RESUME_SCHEDULED, "resumeScheduled") X(DATA_EMITTED, "dataEmitted")                \
    X(READING_MORE, "readingMore") X(PAUSED, "paused")                                 \
    X(READABLE_ONCE, "readableOnce") X(MAL_END_SCHEDULED, "_malEndScheduled")            \
    X(MAL_FINAL_BUSY, "_malFinalBusy") X(MAL_FINAL_STARTED, "_malFinalStarted")          \
    X(MAL_FINISH_SCHEDULED, "_malFinishScheduled") \
    X(MAL_PREFINISHED, "_malPrefinished")                                               \
    X(MAL_READING, "_malReading") X(MAL_READ_SCHEDULED, "_malReadScheduled")                \
    X(MAL_TRANSFORM, "_malTransform") X(MAL_SIDE_CLOSED, "_malSideClosed")                 \
    X(MAL_NO_AUTO_DESTROY, "_malNoAutoDestroy") X(MAL_NO_EMIT_CLOSE, "_malNoEmitClose")  \
    X(MAL_CONSTRUCTING, "_malConstructing")

typedef enum StreamFlag : u8 {
#define STREAM_FLAG_ENUM(id, name) STREAM_FLAG_##id,
    STREAM_STATE_FLAGS(STREAM_FLAG_ENUM)
#undef STREAM_FLAG_ENUM
    STREAM_FLAG_COUNT,
    // `flowing` is null until a consumer picks a mode, so it takes two bits.
    STREAM_FLAG_HAS_FLOWING = STREAM_FLAG_COUNT,
    STREAM_FLAG_FLOWING, STREAM_FLAG_DATA_LISTENING, STREAM_FLAG_HAS_ONWRITE, STREAM_FLAG_EXPECT_WRITE_CALLBACK, STREAM_FLAG_TERMINAL_CALLBACK,
} StreamFlag;
static_assert(STREAM_FLAG_TERMINAL_CALLBACK < 64);

// Ids past the flags: the native values Node keeps behind accessors, then this file's own.
enum {
    STREAM_VALUE_ERRORED = STREAM_FLAG_TERMINAL_CALLBACK + 1, STREAM_VALUE_FLOWING, STREAM_VALUE_DECODER, STREAM_VALUE_ENCODING,
    STREAM_VALUE_WRITE_QUEUE, STREAM_VALUE_WRITE_INDEX, STREAM_VALUE_END_CALLBACKS, STREAM_VALUE_PENDING_AFTER_WRITES,
    STREAM_VALUE_STREAM_ERROR, STREAM_VALUE_CONSTRUCTED,
};

static const char *const stream_flag_names[STREAM_FLAG_COUNT] = {
#define STREAM_FLAG_NAME(id, name) name,
    STREAM_STATE_FLAGS(STREAM_FLAG_NAME)
#undef STREAM_FLAG_NAME
};

static const char *const stream_value_names[] = {
    "errored", "flowing", "decoder", "encoding",
    "_malWriteQueue", "_malWriteIndex", "_malEndCallbacks", "_malPendingAfterWrites", "_malStreamError", "constructed",
};
static_assert(countof(stream_value_names) == STREAM_VALUE_CONSTRUCTED - STREAM_VALUE_ERRORED + 1);

enum {
    STREAM_CTOR_CONSTRUCT_EVENT, STREAM_CTOR_DESTROY_EVENT, STREAM_CTOR_TRANSFORM_CALLBACK,
    STREAM_CTOR_STATE, STREAM_CTOR_BUFFERED, STREAM_CTOR_SLOTS,
};
static MalValue stream_constructor_slot(MalVm *vm, i32 slot);

/* Node's own data fields, as the constructors add them. */
enum {
    STREAM_WRITABLE_DATA_HIGH_WATER_MARK, STREAM_WRITABLE_DATA_LENGTH, STREAM_WRITABLE_DATA_CORKED,
    STREAM_WRITABLE_DATA_ONWRITE, STREAM_WRITABLE_DATA_WRITELEN, STREAM_WRITABLE_DATA_BUFFERED_INDEX,
    STREAM_WRITABLE_DATA_PENDING_CB, STREAM_WRITABLE_DATA_FLAGS, STREAM_WRITABLE_DATA_BUFFERED,
    STREAM_WRITABLE_DATA_COUNT,
};
enum {
    STREAM_READABLE_DATA_HIGH_WATER_MARK, STREAM_READABLE_DATA_BUFFER, STREAM_READABLE_DATA_BUFFER_INDEX,
    STREAM_READABLE_DATA_LENGTH, STREAM_READABLE_DATA_FAST_CHUNK, STREAM_READABLE_DATA_PIPE_ON_DATA,
    STREAM_READABLE_DATA_PIPE_PAUSE, STREAM_READABLE_DATA_PIPES, STREAM_READABLE_DATA_AWAIT_DRAIN,
    STREAM_READABLE_DATA_FLAGS, STREAM_READABLE_DATA_COUNT,
};

static_assert(STREAM_READABLE_DATA_COUNT >= STREAM_WRITABLE_DATA_COUNT);

typedef struct MalStreamStateObject {
    MalObject object;
    MalObjectStorage object_storage;
    u64 flags;
    bool writable;
    /*
     * The shape the constructor left, whose first slots hold Node's own data fields
     * in stream_state_data_slot order. Shapes live as long as their heap, so the
     * pointer stays comparable after the state reshapes.
     */
    const MalShape *data_shape;
    MalValue errored;
    MalValue stream_error;
    MalValue decoder;
    MalValue pipe_on_data;
} MalStreamStateObject;

typedef struct {
    MalStreamStateObject common;
    MalValue encoding;
    MalValue blocked_pipes;
    MalValue data_slots[STREAM_READABLE_DATA_COUNT];
} MalReadableState;

typedef struct {
    MalStreamStateObject common;
    MalValue owner;
    MalValue write_done;
    MalValue write_queue;
    MalValue write_index;
    MalValue end_callbacks;
    MalValue pending_after_writes;
    MalValue pipe_sources;
    MalCompiledFunction inspected_callback;
    i32 transform_length;
    i32 write_length;
    MalValue data_slots[STREAM_WRITABLE_DATA_COUNT];
} MalWritableState;

static inline MalStreamStateObject *stream_state_native(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_NODE_STREAM_STATE_OBJECT)
        ? (MalStreamStateObject *) mal_value_to_heap(value) : nullptr;
}

// State storage stays embedded when its slots grow or gain an overflow table.
static inline __attribute__((always_inline)) MalValue *stream_state_data(MalStreamStateObject *state) {
    return state->object.shape == state->data_shape ? state->object_storage.fields : nullptr;
}

static inline __attribute__((always_inline)) void stream_state_data_store(
    MalStreamStateObject *state, MalValue *data, u32 slot, MalValue value) {
    if (!mal_value_is_heap(value) && !mal_value_is_heap(data[slot])) {
        data[slot] = value;
        return;
    }
    mal_object_field_store_shaped(&state->object, slot, value);
}

static inline bool stream_native_flag(const MalStreamStateObject *state, StreamFlag flag) {
    return (state->flags & (1ull << flag)) != 0;
}

static inline void stream_native_set_flag(MalStreamStateObject *state, StreamFlag flag, bool value) {
    state->flags = value ? state->flags | (1ull << flag) : state->flags & ~(1ull << flag);
}

static void stream_state_store(MalStreamStateObject *state, MalValue *field, MalValue value) {
    mal_gc_write_barrier(*field);
    *field = value;
    mal_gc_card(&state->object.header, value);
}

static void stream_state_trace(MalHeapHeader *cell) {
    MalStreamStateObject *state = (MalStreamStateObject *) cell;
    mal_gc_mark_value(state->errored);
    mal_gc_mark_value(state->stream_error);
    mal_gc_mark_value(state->decoder);
    mal_gc_mark_value(state->pipe_on_data);
    if (state->writable) {
        const MalWritableState *side = (const MalWritableState *) state;
        mal_gc_mark_value(side->owner);
        mal_gc_mark_value(side->write_done);
        mal_gc_mark_value(side->write_queue);
        mal_gc_mark_value(side->write_index);
        mal_gc_mark_value(side->end_callbacks);
        mal_gc_mark_value(side->pending_after_writes);
        mal_gc_mark_value(side->pipe_sources);
        return;
    }
    const MalReadableState *side = (const MalReadableState *) state;
    mal_gc_mark_value(side->encoding);
    mal_gc_mark_value(side->blocked_pipes);
}

static MalValue stream_native_flowing(const MalStreamStateObject *state) {
    return stream_native_flag(state, STREAM_FLAG_HAS_FLOWING)
        ? mal_value_new_boolean(stream_native_flag(state, STREAM_FLAG_FLOWING)) : mal_value_new_null();
}

static void stream_native_set_flowing(MalStreamStateObject *state, MalValue value) {
    stream_native_set_flag(state, STREAM_FLAG_HAS_FLOWING, !mal_value_is_nil(value));
    stream_native_set_flag(state, STREAM_FLAG_FLOWING, !mal_value_is_nil(value) && mal_value_is_truthy(value));
}

// One native field by id: a StreamFlag or a STREAM_VALUE_* id. Constant ids fold.
static inline MalValue stream_native_get(const MalStreamStateObject *state, i32 id) {
    switch (id) {
        case STREAM_VALUE_ERRORED: return state->errored;
        case STREAM_VALUE_FLOWING: return stream_native_flowing(state);
        case STREAM_VALUE_DECODER: return state->decoder;
        case STREAM_VALUE_ENCODING: return state->writable ? MAL_VALUE_NULL : ((const MalReadableState *) state)->encoding;
        case STREAM_VALUE_WRITE_QUEUE: return state->writable ? ((const MalWritableState *) state)->write_queue : MAL_VALUE_UNDEFINED;
        case STREAM_VALUE_WRITE_INDEX: return state->writable ? ((const MalWritableState *) state)->write_index : mal_value_from_i32(0);
        case STREAM_VALUE_END_CALLBACKS: return state->writable ? ((const MalWritableState *) state)->end_callbacks : MAL_VALUE_UNDEFINED;
        case STREAM_VALUE_PENDING_AFTER_WRITES: return state->writable ? ((const MalWritableState *) state)->pending_after_writes : mal_value_from_i32(0);
        case STREAM_VALUE_STREAM_ERROR: return state->stream_error;
        case STREAM_VALUE_CONSTRUCTED: return mal_value_new_boolean(!stream_native_flag(state, STREAM_FLAG_MAL_CONSTRUCTING));
        default: return mal_value_new_boolean(stream_native_flag(state, (StreamFlag) id));
    }
}

static inline void stream_native_set(MalStreamStateObject *state, i32 id, MalValue value) {
    switch (id) {
        case STREAM_VALUE_ERRORED: stream_state_store(state, &state->errored, value); return;
        case STREAM_VALUE_FLOWING: stream_native_set_flowing(state, value); return;
        case STREAM_VALUE_DECODER: stream_state_store(state, &state->decoder, value); return;
        case STREAM_VALUE_ENCODING: if (!state->writable) stream_state_store(state, &((MalReadableState *) state)->encoding, value); return;
        case STREAM_VALUE_WRITE_QUEUE: if (state->writable) stream_state_store(state, &((MalWritableState *) state)->write_queue, value); return;
        case STREAM_VALUE_WRITE_INDEX: if (state->writable) stream_state_store(state, &((MalWritableState *) state)->write_index, value); return;
        case STREAM_VALUE_END_CALLBACKS: if (state->writable) stream_state_store(state, &((MalWritableState *) state)->end_callbacks, value); return;
        case STREAM_VALUE_PENDING_AFTER_WRITES: if (state->writable) stream_state_store(state, &((MalWritableState *) state)->pending_after_writes, value); return;
        case STREAM_VALUE_STREAM_ERROR: stream_state_store(state, &state->stream_error, value); return;
        case STREAM_VALUE_CONSTRUCTED: stream_native_set_flag(state, STREAM_FLAG_MAL_CONSTRUCTING, !mal_value_is_truthy(value)); return;
        default: stream_native_set_flag(state, (StreamFlag) id, mal_value_is_truthy(value));
    }
}

static i32 stream_state_field_scan(const char *name) {
    for (i32 flag = 0; flag < STREAM_FLAG_COUNT; flag++) {
        if (stream_flag_names[flag][0] == name[0] && strcmp(stream_flag_names[flag], name) == 0) return flag;
    }
    for (i32 value = 0; value < (i32) countof(stream_value_names); value++) {
        if (stream_value_names[value][0] == name[0] && strcmp(stream_value_names[value], name) == 0) {
            return STREAM_VALUE_ERRORED + value;
        }
    }
    return -1;
}

/*
 * Every named access to a native state passes through here, including the many for
 * its data fields, which match nothing. Names are static strings, the same contract
 * as the VM's static slot cache, so a name's id is cached by its address instead of
 * comparing it against every field name. The cache is process-wide and an entry packs
 * the address with id + 1 in its top byte, so a worker thread reads a whole entry.
 */
#define STREAM_NAMED_CACHE_SIZE 256
static u64 stream_named_cache[STREAM_NAMED_CACHE_SIZE];
static_assert(STREAM_VALUE_STREAM_ERROR + 1 < 256);

static inline i32 stream_state_field_named(const char *name) {
    u64 address = (u64) (uptr) name;
    usize index = (usize) ((address * 0x9E3779B97F4A7C15ull) >> 56);
    u64 entry = __atomic_load_n(&stream_named_cache[index], __ATOMIC_RELAXED);
    if (entry != 0 && (entry & 0x00FFFFFFFFFFFFFFull) == address) return (i32) (entry >> 56) - 1;
    i32 id = stream_state_field_scan(name);
    if ((address >> 56) == 0) {
        __atomic_store_n(&stream_named_cache[index], address | ((u64) (id + 1) << 56), __ATOMIC_RELAXED);
    }
    return id;
}

/*
 * The bookkeeping below names state fields as strings; a native state answers the
 * ones it keeps in C. Plain objects standing in for a state, such as a user's
 * replacement `_writableState`, keep every field as an own property.
 */
static bool stream_state_get_named(MalStreamStateObject *state, const char *name, MalValue *out) {
    i32 id = stream_state_field_named(name);
    if (id < 0) return false;
    *out = stream_native_get(state, id);
    return true;
}

static bool stream_state_set_named(MalStreamStateObject *state, const char *name, MalValue value) {
    i32 id = stream_state_field_named(name);
    if (id < 0) return false;
    stream_native_set(state, id, value);
    return true;
}

static MalValue stream_own(MalVm *vm, MalValue object, const char *name) {
    if (!mal_value_is_object(object)) {
        return mal_value_new_undefined();
    }
    MalStreamStateObject *native = stream_state_native(object);
    MalValue value;
    if (native != nullptr && stream_state_get_named(native, name, &value)) return value;
    MalPropertyLookup lookup =
        mal_object_get_own_static(vm, mal_value_to_object(object), (const byte *) name);
    return lookup.present ? lookup.desc.value : mal_value_new_undefined();
}

/*
 * Stream bookkeeping rewrites the same fields on every chunk. When the static slot
 * cache that stream_own reads through already places `name` as a writable own data
 * property, ordinary [[Set]] reduces to storing that field. Everything else, including
 * additions and objects whose stores report to protectors, takes mal_object_set.
 */
static void stream_set(MalVm *vm, MalValue value_object, const char *name, MalValue value) {
    MalStreamStateObject *native = stream_state_native(value_object);
    if (native != nullptr && stream_state_set_named(native, name, value)) return;
    MalObject *object = mal_value_to_object(value_object);
    if ((object->header.type == MAL_HEAP_OBJECT || object->header.type == MAL_HEAP_NODE_STREAM_STATE_OBJECT)
        && !object->is_prototype && !object->watched_method_proto
        && !object->primordial_locked && !mal_object_is_process_environment(object)) {
        const MalShape *shape = object->shape;
        const MalStaticSlotCacheEntry *set = mal_static_slot_cache_set(vm, shape, (const byte *) name);
        // Fields that are only ever written here would otherwise never enter the cache.
        for (u32 attempt = 0; attempt < 2; attempt++) {
            for (u32 way = 0; way < MAL_STATIC_SLOT_CACHE_WAYS; way++) {
                const MalStaticSlotCacheEntry *entry = &set[way];
                if (entry->name != (const byte *) name || entry->shape != shape) continue;
                if (entry->index < 0) goto general;
                const MalShapeProp *prop = &shape->props[entry->index];
                if ((prop->attrs & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_WRITABLE)) == MAL_PROPERTY_WRITABLE) {
                    mal_object_field_store_shaped(object, prop->slot, value);
                    return;
                }
                goto general;
            }
            if (attempt == 0) mal_object_get_own_static_resolve(vm, object, (const byte *) name);
        }
    }
general:
    mal_object_set(object, stream_static_key(vm, name), value);
}

/*
 * The fields each chunk reads and writes on a stream, its _readableState and its
 * _writableState. The state objects' shared names (highWaterMark, length,
 * objectMode) are one field, since a layout belongs to one shape.
 */
#define STREAM_HOT_FIELDS(X)                                                              \
    X(READABLE_STATE, "_readableState") X(WRITABLE_STATE, "_writableState")              \
    X(DESTROYED, "destroyed") X(MAL_READING, "_malReading")                               \
    X(MAL_CONSTRUCTING, "_malConstructing")                                              \
    X(MAL_READ_SCHEDULED, "_malReadScheduled") X(MAL_STREAM_ERROR, "_malStreamError")     \
    X(ENDING, "ending") X(MAL_WRITE_QUEUE, "_malWriteQueue")                              \
    X(MAL_WRITE_INDEX, "_malWriteIndex") X(MAL_PENDING_AFTER_WRITES, "_malPendingAfterWrites") \
    X(BUFFER_PROCESSING, "bufferProcessing")                                              \
    X(MAL_TRANSFORM, "_malTransform") X(HIGH_WATER_MARK, "highWaterMark")                 \
    X(LENGTH, "length") X(OBJECT_MODE, "objectMode") X(BUFFER, "buffer")                  \
    X(BUFFER_INDEX, "bufferIndex") X(PIPES, "pipes") X(FLOWING, "flowing")                \
    X(DECODER, "decoder") X(ENDED, "ended") X(END_EMITTED, "endEmitted")                  \
    X(READING, "reading") X(SYNC, "sync") X(DATA_EMITTED, "dataEmitted")                  \
    X(NEED_READABLE, "needReadable") X(READABLE_LISTENING, "readableListening")           \
    X(EMITTED_READABLE, "emittedReadable") X(RESUME_SCHEDULED, "resumeScheduled")         \
    X(READING_MORE, "readingMore") X(READABLE_ONCE, "readableOnce") X(PAUSED, "paused")                       \
    X(CORKED, "corked") X(NEED_DRAIN, "needDrain") X(WRITING, "writing")                  \
    X(READ_IMPL, "_read") X(WRITE_IMPL, "_write") X(TRANSFORM_IMPL, "_transform") X(PUSH_PUBLIC, "push")

typedef enum StreamField : u8 {
#define STREAM_FIELD_ENUM(id, name) STREAM_FIELD_##id,
    STREAM_HOT_FIELDS(STREAM_FIELD_ENUM)
#undef STREAM_FIELD_ENUM
    STREAM_FIELD_COUNT
} StreamField;

static const char *const stream_field_names[STREAM_FIELD_COUNT] = {
#define STREAM_FIELD_NAME(id, name) name,
    STREAM_HOT_FIELDS(STREAM_FIELD_NAME)
#undef STREAM_FIELD_NAME
};

enum {
    // Not in the shape: the field is absent, or lives in the overflow table.
    STREAM_SLOT_UNSHAPED = -1,
    // An accessor or read-only property, which only the named path handles.
    STREAM_SLOT_GENERAL = -2,
};

/*
 * Methods a chunk loads from its streams, and the options every construction reads,
 * most of them absent. The VM's shared static sites hash every name into a few sets,
 * where these names evict each other, and one site serves every stream class, so
 * these loads kept missing. Each name here keeps its own sites, one per bucket of
 * receiver shapes. They are ordinary inline caches, so a reassigned, shadowed or
 * deleted property misses them like any other load.
 */
#define STREAM_LOADS(X) \
    X(READ, "_read") X(WRITE, "write") X(WRITE_IMPL, "_write") X(WRITEV_IMPL, "_writev") \
    X(TRANSFORM, "_transform") X(PUSH, "push") X(READ_PUBLIC, "read") X(RESUME, "resume") X(PAUSE, "pause") X(DESTROYED, "destroyed") X(THEN, "then") \
    X(NEXT, "next") X(DONE, "done") X(VALUE, "value") \
    X(OPT_ENCODING, "encoding") X(OPT_OBJECT_MODE, "objectMode") \
    X(OPT_READABLE_OBJECT_MODE, "readableObjectMode") X(OPT_WRITABLE_OBJECT_MODE, "writableObjectMode") \
    X(OPT_HIGH_WATER_MARK, "highWaterMark") X(OPT_READABLE_HIGH_WATER_MARK, "readableHighWaterMark") \
    X(OPT_WRITABLE_HIGH_WATER_MARK, "writableHighWaterMark") X(OPT_DECODE_STRINGS, "decodeStrings") \
    X(OPT_ALLOW_HALF_OPEN, "allowHalfOpen") X(OPT_AUTO_DESTROY, "autoDestroy") X(OPT_EMIT_CLOSE, "emitClose") \
    X(OPT_READABLE, "readable") X(OPT_WRITABLE, "writable") X(OPT_READ, "read") X(OPT_WRITE, "write") \
    X(OPT_WRITEV, "writev") X(OPT_FINAL, "final") X(OPT_TRANSFORM, "transform") X(OPT_FLUSH, "flush") \
    X(OPT_DESTROY, "destroy") X(OPT_CONSTRUCT, "construct") X(OPT_CAPTURE_REJECTIONS, "captureRejections") X(OPT_SIGNAL, "signal")

typedef enum StreamLoad : u8 {
#define STREAM_LOAD_ENUM(id, name) STREAM_LOAD_##id,
    STREAM_LOADS(STREAM_LOAD_ENUM)
#undef STREAM_LOAD_ENUM
    STREAM_LOAD_COUNT
} StreamLoad;

static const char *const stream_load_names[STREAM_LOAD_COUNT] = {
#define STREAM_LOAD_NAME(id, name) name,
    STREAM_LOADS(STREAM_LOAD_NAME)
#undef STREAM_LOAD_NAME
};

/*
 * Where one shape keeps the hot fields, all resolved when the shape is first seen.
 * Shapes never change their properties and outlive every object of their heap, so
 * an entry stays exact for the shape it names.
 */
typedef struct StreamLayout {
    const MalShape *shape;
    i16 slots[STREAM_FIELD_COUNT];
    i16 transform_callback;
} StreamLayout;

#define STREAM_LAYOUT_CAPACITY 64
#define STREAM_LOAD_WAYS 4

/*
 * Where one options object's shape keeps every construction option, resolved when the
 * shape is first met with its prototype: a one-based own data slot, or zero when neither the
 * object nor its prototype chain has the option. A construction reads 8 to 14 options,
 * most of them absent. This answers a group of reads after one shape check. Structural
 * changes to a prototype invalidate the layout through the chain epoch. Accessors,
 * inherited options and exotic prototypes take the ordinary inline-cache path.
 */
// Node installs the Duplex hooks before Transform adds its own two hooks.
enum {
    STREAM_HOOK_READ, STREAM_HOOK_WRITE, STREAM_HOOK_WRITEV, STREAM_HOOK_DESTROY, STREAM_HOOK_FINAL,
    STREAM_HOOK_CONSTRUCT, STREAM_HOOK_TRANSFORM, STREAM_HOOK_FLUSH, STREAM_HOOK_COUNT,
};
static_assert(STREAM_HOOK_COUNT <= 8);
#define STREAM_TRANSFORM_HOOKS (1u << STREAM_HOOK_TRANSFORM | 1u << STREAM_HOOK_FLUSH)
static const char *const stream_hook_names[STREAM_HOOK_COUNT] = {
    "_read", "_write", "_writev", "_destroy", "_final", "_construct", "_transform", "_flush",
};
static const StreamLoad stream_hook_options[STREAM_HOOK_COUNT] = {
    STREAM_LOAD_OPT_READ, STREAM_LOAD_OPT_WRITE, STREAM_LOAD_OPT_WRITEV, STREAM_LOAD_OPT_DESTROY,
    STREAM_LOAD_OPT_FINAL, STREAM_LOAD_OPT_CONSTRUCT, STREAM_LOAD_OPT_TRANSFORM, STREAM_LOAD_OPT_FLUSH,
};
static const u8 stream_kind_hooks[STREAM_TRANSFORM + 1] = {
    [STREAM_LEGACY] = 1u << STREAM_HOOK_DESTROY,
    [STREAM_READABLE] = 1u << STREAM_HOOK_READ | 1u << STREAM_HOOK_DESTROY | 1u << STREAM_HOOK_CONSTRUCT,
    [STREAM_WRITABLE] = 1u << STREAM_HOOK_WRITE | 1u << STREAM_HOOK_WRITEV | 1u << STREAM_HOOK_FINAL
        | 1u << STREAM_HOOK_DESTROY | 1u << STREAM_HOOK_CONSTRUCT,
    [STREAM_DUPLEX] = 1u << STREAM_HOOK_READ | 1u << STREAM_HOOK_WRITE | 1u << STREAM_HOOK_WRITEV
        | 1u << STREAM_HOOK_FINAL | 1u << STREAM_HOOK_DESTROY | 1u << STREAM_HOOK_CONSTRUCT,
    [STREAM_TRANSFORM] = (1u << STREAM_HOOK_COUNT) - 1,
};

#define STREAM_OPTION_FIRST STREAM_LOAD_OPT_ENCODING
#define STREAM_OPTION_COUNT (STREAM_LOAD_COUNT - STREAM_OPTION_FIRST)
#define STREAM_OPTION_LAYOUTS 4

#define STREAM_HOOK_WAYS 4

typedef struct StreamOptionsLayout {
    const MalShape *shape;
    const MalObject *prototype;
    u64 epoch;
    u64 heap_epoch;
    bool plain;
    u8 hooks;
    i16 slots[STREAM_OPTION_COUNT];
} StreamOptionsLayout;

typedef struct StreamConstructionLayout {
    const MalObject *prototype;
    MalShape *shape;
    MalShape *state_shapes[2];
    MalShapeAppendPlan append;
#if MAL_REALMS
    MalRealm *realm;
#endif
    u64 epoch;
    u64 heap_epoch;
    u8 hooks;
    bool seed_prefinish;
    bool existing;
} StreamConstructionLayout;

/*
 * The VM's node:stream tables, reached through the VM so a chunk pays no thread-local
 * lookups. Layouts use open addressing, so shapes that hash alike share the table
 * instead of evicting each other on every chunk; it empties once half full, which only
 * a program with that many stream shapes reaches. The load sites are inline caches,
 * which register with the prototypes they depend on until the VM frees them.
 */
typedef struct {
    const MalShape *shape;
    u32 slot;
} StreamStateSite;

struct MalNodeStreamCaches {
    StreamStateSite public_states[2][2];
    u32 layout_count;
    MalShape *write_record_shape;
    StreamLayout layouts[STREAM_LAYOUT_CAPACITY];
    MalInlineCache sites[STREAM_LOAD_COUNT][STREAM_LOAD_WAYS];
    u8 load_victims[STREAM_LOAD_COUNT];
    StreamOptionsLayout option_layouts[STREAM_OPTION_LAYOUTS];
    u8 option_victim;
    StreamConstructionLayout constructors[STREAM_TRANSFORM + 1][STREAM_HOOK_WAYS];
    u8 constructor_victims[STREAM_TRANSFORM + 1];
    // setDefaultHighWaterMark's byte and object-mode values; bit `object_mode` of the mask marks one as set.
    u8 default_high_water_mark_set;
    f64 default_high_water_marks[2];
    const StreamLayout *pipe_layout;
    struct StreamFlowFrame *flow;
};

static void stream_caches_free(MalVm *vm) {
    struct MalNodeStreamCaches *caches = vm->node_stream_caches;
    if (caches == nullptr) return;
    for (u32 name = 0; name < STREAM_LOAD_COUNT; name++) {
        for (u32 way = 0; way < STREAM_LOAD_WAYS; way++) {
            mal_object_unregister_prototype_cache(&caches->sites[name][way]);
        }
    }
    free(caches);
    vm->node_stream_caches = nullptr;
}

// Null only when the tables cannot be allocated, and callers then take the named path.
static __attribute__((noinline)) struct MalNodeStreamCaches *stream_caches_create(MalVm *vm) {
    struct MalNodeStreamCaches *caches = calloc(1, sizeof(*caches));
    if (caches == nullptr || !mal_vm_register_runtime_cleanup(vm, stream_caches_free)) {
        free(caches);
        return nullptr;
    }
    vm->node_stream_caches = caches;
    return caches;
}

static inline struct MalNodeStreamCaches *stream_caches(MalVm *vm) {
    struct MalNodeStreamCaches *caches = vm->node_stream_caches;
    return __builtin_expect(caches != nullptr, 1) ? caches : stream_caches_create(vm);
}

/*
 * One stream object's hot fields through its shape's layout, so a chunk's many
 * bookkeeping reads and writes skip the hashed static slot cache. Every access
 * checks the object still has the layout's shape and otherwise takes the named
 * path, so a view stays correct across calls that run JavaScript.
 */
typedef struct StreamView {
    MalValue value;
    // Null unless `value` is an ordinary object or a state, which the named path then serves.
    MalObject *object;
    const StreamLayout *layout;
    // Set for a native state, whose flags the view reads without a layout.
    MalStreamStateObject *native;
} StreamView;

static usize stream_layout_hash(const MalShape *shape) {
    return (usize) ((((uptr) shape >> 4) * 0x9E3779B97F4A7C15ull) >> 58) & (STREAM_LAYOUT_CAPACITY - 1);
}

static i16 stream_layout_resolve(MalVm *vm, const MalShape *shape, StreamField field) {
    i32 index = mal_shape_find(shape, stream_static_key(vm, stream_field_names[field]), MAL_SHAPE_FIND_GET_OWN);
    if (index < 0) return STREAM_SLOT_UNSHAPED;
    const MalShapeProp *prop = &shape->props[index];
    return (prop->attrs & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_WRITABLE)) == MAL_PROPERTY_WRITABLE
            && prop->slot <= INT16_MAX
        ? (i16) prop->slot : STREAM_SLOT_GENERAL;
}

static __attribute__((noinline)) const StreamLayout *stream_layout_insert(
    MalVm *vm, struct MalNodeStreamCaches *caches, const MalShape *shape, usize index) {
    if (caches->layout_count >= STREAM_LAYOUT_CAPACITY / 2) {
        memset(caches->layouts, 0, sizeof(caches->layouts));
        caches->layout_count = 0;
        index = stream_layout_hash(shape);
    }
    StreamLayout *layout = &caches->layouts[index];
    for (u32 field = 0; field < STREAM_FIELD_COUNT; field++) {
        layout->slots[field] = stream_layout_resolve(vm, shape, (StreamField) field);
    }
    MalValue transform_key = stream_constructor_slot(vm, STREAM_CTOR_TRANSFORM_CALLBACK);
    i32 callback = mal_value_is_symbol(transform_key)
        ? mal_shape_find(shape, mal_key_from_value(transform_key), MAL_SHAPE_FIND_GET_OWN) : -1;
    layout->transform_callback = callback >= 0 &&
        (shape->props[callback].attrs & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_WRITABLE)) == MAL_PROPERTY_WRITABLE
        ? (i16) shape->props[callback].slot : STREAM_SLOT_GENERAL;
    layout->shape = shape;
    caches->layout_count++;
    return layout;
}

// Null only when the VM's tables cannot be allocated.
static inline const StreamLayout *stream_layout_for(MalVm *vm, const MalShape *shape) {
    struct MalNodeStreamCaches *caches = stream_caches(vm);
    if (__builtin_expect(caches == nullptr, 0)) return nullptr;
    usize index = stream_layout_hash(shape);
    for (;;) {
        const StreamLayout *layout = &caches->layouts[index];
        if (layout->shape == shape) return layout;
        if (layout->shape == nullptr) break;
        index = (index + 1) & (STREAM_LAYOUT_CAPACITY - 1);
    }
    return stream_layout_insert(vm, caches, shape, index);
}

static inline StreamView stream_view(MalVm *vm, MalValue value) {
    if (!mal_value_is_object(value)) {
        return (StreamView) {.value = value, .object = nullptr, .layout = nullptr, .native = nullptr};
    }
    MalObject *object = mal_value_to_object(value);
    if (object->header.type == MAL_HEAP_NODE_STREAM_STATE_OBJECT) {
        return (StreamView) {
            .value = value, .object = nullptr, .layout = nullptr, .native = (MalStreamStateObject *) object,
        };
    }
    if (object->header.type != MAL_HEAP_OBJECT) {
        return (StreamView) {.value = value, .object = nullptr, .layout = nullptr, .native = nullptr};
    }
    const StreamLayout *layout = stream_layout_for(vm, object->shape);
    return (StreamView) {
        .value = value, .object = layout != nullptr ? object : nullptr, .layout = layout, .native = nullptr,
    };
}

// A native state's own data slot for `field`, or -1. Callers pass constants.
static inline __attribute__((always_inline)) i32 stream_field_writable_data(StreamField field) {
    switch (field) {
        case STREAM_FIELD_HIGH_WATER_MARK: return STREAM_WRITABLE_DATA_HIGH_WATER_MARK;
        case STREAM_FIELD_LENGTH: return STREAM_WRITABLE_DATA_LENGTH;
        case STREAM_FIELD_CORKED: return STREAM_WRITABLE_DATA_CORKED;
        default: return -1;
    }
}

static inline __attribute__((always_inline)) i32 stream_field_readable_data(StreamField field) {
    switch (field) {
        case STREAM_FIELD_HIGH_WATER_MARK: return STREAM_READABLE_DATA_HIGH_WATER_MARK;
        case STREAM_FIELD_BUFFER: return STREAM_READABLE_DATA_BUFFER;
        case STREAM_FIELD_BUFFER_INDEX: return STREAM_READABLE_DATA_BUFFER_INDEX;
        case STREAM_FIELD_LENGTH: return STREAM_READABLE_DATA_LENGTH;
        case STREAM_FIELD_PIPES: return STREAM_READABLE_DATA_PIPES;
        default: return -1;
    }
}

static inline __attribute__((always_inline)) i32 stream_field_data(const MalStreamStateObject *state, StreamField field) {
    return state->writable ? stream_field_writable_data(field) : stream_field_readable_data(field);
}

// The fields a native state keeps as flags. Every caller passes a constant, so this folds.
static inline __attribute__((always_inline)) i32 stream_field_flag(StreamField field) {
    switch (field) {
        case STREAM_FIELD_OBJECT_MODE: return STREAM_FLAG_OBJECT_MODE;
        case STREAM_FIELD_ENDED: return STREAM_FLAG_ENDED;
        case STREAM_FIELD_DESTROYED: return STREAM_FLAG_DESTROYED;
        case STREAM_FIELD_NEED_DRAIN: return STREAM_FLAG_NEED_DRAIN;
        case STREAM_FIELD_ENDING: return STREAM_FLAG_ENDING;
        case STREAM_FIELD_WRITING: return STREAM_FLAG_WRITING;
        case STREAM_FIELD_BUFFER_PROCESSING: return STREAM_FLAG_BUFFER_PROCESSING;
        case STREAM_FIELD_END_EMITTED: return STREAM_FLAG_END_EMITTED;
        case STREAM_FIELD_READING: return STREAM_FLAG_READING;
        case STREAM_FIELD_SYNC: return STREAM_FLAG_SYNC;
        case STREAM_FIELD_DATA_EMITTED: return STREAM_FLAG_DATA_EMITTED;
        case STREAM_FIELD_NEED_READABLE: return STREAM_FLAG_NEED_READABLE;
        case STREAM_FIELD_READABLE_LISTENING: return STREAM_FLAG_READABLE_LISTENING;
        case STREAM_FIELD_EMITTED_READABLE: return STREAM_FLAG_EMITTED_READABLE;
        case STREAM_FIELD_RESUME_SCHEDULED: return STREAM_FLAG_RESUME_SCHEDULED;
        case STREAM_FIELD_READING_MORE: return STREAM_FLAG_READING_MORE;
        case STREAM_FIELD_READABLE_ONCE: return STREAM_FLAG_READABLE_ONCE;
        case STREAM_FIELD_PAUSED: return STREAM_FLAG_PAUSED;
        case STREAM_FIELD_MAL_READING: return STREAM_FLAG_MAL_READING;
        case STREAM_FIELD_MAL_CONSTRUCTING: return STREAM_FLAG_MAL_CONSTRUCTING;
        case STREAM_FIELD_MAL_READ_SCHEDULED: return STREAM_FLAG_MAL_READ_SCHEDULED;
        case STREAM_FIELD_MAL_TRANSFORM: return STREAM_FLAG_MAL_TRANSFORM;
        default: return -1;
    }
}

// The fields a native state keeps as values, as STREAM_VALUE_* ids. Callers pass constants.
static inline __attribute__((always_inline)) i32 stream_field_value(StreamField field) {
    switch (field) {
        case STREAM_FIELD_FLOWING: return STREAM_VALUE_FLOWING;
        case STREAM_FIELD_DECODER: return STREAM_VALUE_DECODER;
        case STREAM_FIELD_MAL_WRITE_QUEUE: return STREAM_VALUE_WRITE_QUEUE;
        case STREAM_FIELD_MAL_WRITE_INDEX: return STREAM_VALUE_WRITE_INDEX;
        case STREAM_FIELD_MAL_PENDING_AFTER_WRITES: return STREAM_VALUE_PENDING_AFTER_WRITES;
        case STREAM_FIELD_MAL_STREAM_ERROR: return STREAM_VALUE_STREAM_ERROR;
        default: return -1;
    }
}

// A store into a shaped slot is ordinary [[Set]] unless the object reports its stores.
static inline __attribute__((always_inline)) bool stream_plain_store_target(const MalObject *object) {
    return !object->is_prototype && !object->watched_method_proto && !object->primordial_locked
        && !mal_object_is_process_environment(object);
}

/*
 * The fast paths below inline at every field access, so they only handle the
 * shape the view already holds. A new shape, an absent field and every object
 * the layout cannot describe take these out-of-line fallbacks.
 */
static __attribute__((noinline)) MalValue stream_view_get_named(MalVm *vm, StreamView *view, StreamField field) {
    MalObject *object = view->object;
    if (object != nullptr && view->layout->shape != object->shape) {
        view->layout = stream_layout_for(vm, object->shape);
        if (view->layout == nullptr) object = view->object = nullptr;
    }
    if (object != nullptr) {
        i32 slot = view->layout->slots[field];
        if (slot >= 0) return mal_object_field_load_shaped(object, (u32) slot);
        if (slot == STREAM_SLOT_UNSHAPED && !mal_object_has_public_overflow(object)) {
            return mal_value_new_undefined();
        }
    }
    return stream_own(vm, view->value, stream_field_names[field]);
}

static __attribute__((noinline)) void stream_view_set_named(
    MalVm *vm, StreamView *view, StreamField field, MalValue value) {
    MalObject *object = view->object;
    if (object != nullptr && view->layout->shape != object->shape) {
        view->layout = stream_layout_for(vm, object->shape);
        if (view->layout == nullptr) object = view->object = nullptr;
    }
    if (object != nullptr) {
        i32 slot = view->layout->slots[field];
        if (slot >= 0 && stream_plain_store_target(object)) {
            mal_object_field_store_shaped(object, (u32) slot, value);
            return;
        }
    }
    stream_set(vm, view->value, stream_field_names[field], value);
}

static inline __attribute__((always_inline)) MalValue stream_view_get(
    MalVm *vm, StreamView *view, StreamField field) {
    if (view->native != nullptr) {
        i32 flag = stream_field_flag(field);
        if (flag >= 0) return mal_value_new_boolean(stream_native_flag(view->native, (StreamFlag) flag));
        i32 value = stream_field_value(field);
        if (value >= 0) return stream_native_get(view->native, value);
        i32 slot = stream_field_data(view->native, field);
        MalValue *data = stream_state_data(view->native);
        if (slot >= 0 && data != nullptr) {
#if !MAL_REALMS
            if (field == STREAM_FIELD_BUFFER || field == STREAM_FIELD_PIPES) {
                if (__builtin_expect(data[slot] == MAL_VALUE_LAZY_ARRAY, 0)) {
                    return mal_object_materialize_empty_array(&view->native->object, (u32) slot);
                }
            }
#endif
            return data[slot];
        }
    }
    // Replacement state objects use the same shaped lookup as any other named fallback.
    if (field != STREAM_FIELD_READABLE_STATE && field != STREAM_FIELD_WRITABLE_STATE)
        return stream_view_get_named(vm, view, field);
    MalObject *object = view->object;
    if (__builtin_expect(object != nullptr && view->layout->shape == object->shape, 1)) {
        i32 slot = view->layout->slots[field];
        if (__builtin_expect(slot >= 0, 1)) return mal_object_field_load_shaped(object, (u32) slot);
        // Fields such as a stream's pending error are absent on most chunks.
        if (slot == STREAM_SLOT_UNSHAPED && !mal_object_has_public_overflow(object)) return MAL_VALUE_UNDEFINED;
    }
    return stream_view_get_named(vm, view, field);
}

static inline __attribute__((always_inline)) bool stream_view_true(
    MalVm *vm, StreamView *view, StreamField field) {
    i32 flag = stream_field_flag(field);
    if (flag >= 0 && view->native != nullptr) return stream_native_flag(view->native, (StreamFlag) flag);
    if (field == STREAM_FIELD_FLOWING && view->native != nullptr) {
        return stream_native_flag(view->native, STREAM_FLAG_HAS_FLOWING)
            && stream_native_flag(view->native, STREAM_FLAG_FLOWING);
    }
    MalValue value = stream_view_get(vm, view, field);
    return mal_value_is_boolean(value) && mal_value_to_boolean(value);
}

static inline __attribute__((always_inline)) i32 stream_view_i32(
    MalVm *vm, StreamView *view, StreamField field, i32 fallback) {
    MalValue value = stream_view_get(vm, view, field);
    return mal_value_is_int32(value) ? mal_value_to_i32(value) : fallback;
}

static inline __attribute__((always_inline)) void stream_view_set(
    MalVm *vm, StreamView *view, StreamField field, MalValue value) {
    if (view->native != nullptr) {
        i32 flag = stream_field_flag(field);
        if (flag >= 0) {
            stream_native_set_flag(view->native, (StreamFlag) flag, mal_value_is_truthy(value));
            return;
        }
        i32 id = stream_field_value(field);
        if (id >= 0) {
            stream_native_set(view->native, id, value);
            return;
        }
        i32 slot = stream_field_data(view->native, field);
        MalValue *data = stream_state_data(view->native);
        if (slot >= 0 && data != nullptr) {
            stream_state_data_store(view->native, data, (u32) slot, value);
            return;
        }
    }
    stream_view_set_named(vm, view, field, value);
}

/*
 * Field runs every construction of one stream kind sets back to back. Each site
 * serves one fixed name list, indexed by kind where the receiver's prototype differs.
 * It keeps the names as this heap's atoms: the shared static atom cache is
 * direct-mapped by name address, and construction names that collide there would
 * hash again on every stream.
 */
typedef struct {
    MalObjectFieldsCache cache;
    u64 heap_identity;
    const char *const *names;
    MalKey keys[8];
} StreamFieldsSite;


static bool stream_truthy_own(MalVm *vm, MalValue object, const char *name) {
    MalValue value = stream_own(vm, object, name);
    return mal_value_is_boolean(value) && mal_value_to_boolean(value);
}

/*
 * As in Node, a stream's `destroyed`, `readable` and `writable` are prototype
 * accessors over its states; `readable: false` and the deprecated setters close a
 * side through the `_malSideClosed` flag, Node's `state.readable === false`. Objects
 * without a state, such as legacy streams and ServerResponse, keep own properties,
 * which these helpers read instead. A plain object standing in for a state keeps
 * each field as an own property.
 */
static bool stream_state_has(MalVm *vm, MalValue state, StreamFlag flag) {
    MalStreamStateObject *native = stream_state_native(state);
    if (native != nullptr) return stream_native_flag(native, flag);
    return mal_value_is_object(state) && mal_value_is_truthy(stream_own(vm, state, stream_flag_names[flag]));
}

static bool stream_is_destroyed(MalVm *vm, MalValue stream) {
    if (!mal_value_is_object(stream)) return false;
    MalValue readable = stream_own(vm, stream, "_readableState");
    MalValue writable = stream_own(vm, stream, "_writableState");
    if (!mal_value_is_object(readable) && !mal_value_is_object(writable)) return stream_truthy_own(vm, stream, "destroyed");
    return stream_state_has(vm, readable, STREAM_FLAG_DESTROYED) || stream_state_has(vm, writable, STREAM_FLAG_DESTROYED);
}

static inline bool stream_native_side_open(const MalStreamStateObject *state, bool writable) {
    u64 flags = (1ull << STREAM_FLAG_MAL_SIDE_CLOSED) | (1ull << STREAM_FLAG_DESTROYED);
    flags |= writable ? (1ull << STREAM_FLAG_ENDING) | (1ull << STREAM_FLAG_ENDED)
        : (1ull << STREAM_FLAG_ERROR_EMITTED) | (1ull << STREAM_FLAG_END_EMITTED);
    return (state->flags & flags) == 0 && (!writable || !mal_value_is_truthy(state->errored));
}

// Node's Readable `readable` and Writable `writable` getters.
static bool stream_side_open(MalVm *vm, MalValue stream, bool writable) {
    if (!mal_value_is_object(stream)) return false;
    MalValue state = stream_own(vm, stream, writable ? "_writableState" : "_readableState");
    const MalStreamStateObject *native = stream_state_native(state);
    if (native != nullptr) return stream_native_side_open(native, writable);
    if (!mal_value_is_object(state)) return stream_truthy_own(vm, stream, writable ? "writable" : "readable");
    if (stream_state_has(vm, state, STREAM_FLAG_MAL_SIDE_CLOSED) || stream_state_has(vm, state, STREAM_FLAG_DESTROYED)) {
        return false;
    }
    if (!writable) {
        return !stream_state_has(vm, state, STREAM_FLAG_ERROR_EMITTED) && !stream_state_has(vm, state, STREAM_FLAG_END_EMITTED);
    }
    MalValue errored = stream_own(vm, state, "errored");
    return !mal_value_is_truthy(errored) && !stream_state_has(vm, state, STREAM_FLAG_ENDING)
        && !stream_state_has(vm, state, STREAM_FLAG_ENDED);
}

static void stream_state_put(MalVm *vm, MalValue state, StreamFlag flag, bool value) {
    MalStreamStateObject *native = stream_state_native(state);
    if (native != nullptr) {
        stream_native_set_flag(native, flag, value);
    } else if (mal_value_is_object(state)) {
        stream_set(vm, state, stream_flag_names[flag], mal_value_new_boolean(value));
    }
}

// Node's autoDestroy and emitClose live in each state; a stream answers for either side.
static bool stream_option_off(MalVm *vm, MalValue stream, StreamFlag flag) {
    return stream_state_has(vm, stream_own(vm, stream, "_readableState"), flag)
        || stream_state_has(vm, stream_own(vm, stream, "_writableState"), flag);
}

static void stream_set_option_off(MalVm *vm, MalValue stream, StreamFlag flag, bool off) {
    stream_state_put(vm, stream_own(vm, stream, "_readableState"), flag, off);
    stream_state_put(vm, stream_own(vm, stream, "_writableState"), flag, off);
}

/*
 * The error destroy() recorded and whether 'close' went out live in the states too,
 * readable side first; a stream without states keeps them as own properties.
 */
static MalValue stream_error_of(MalVm *vm, MalValue stream) {
    MalStreamStateObject *readable = stream_state_native(stream_own(vm, stream, "_readableState"));
    if (readable != nullptr) return readable->stream_error;
    MalStreamStateObject *writable = stream_state_native(stream_own(vm, stream, "_writableState"));
    return writable != nullptr ? writable->stream_error : stream_own(vm, stream, "_malStreamError");
}

static void stream_set_error(MalVm *vm, MalValue stream, MalValue error) {
    MalStreamStateObject *readable = stream_state_native(stream_own(vm, stream, "_readableState"));
    MalStreamStateObject *writable = stream_state_native(stream_own(vm, stream, "_writableState"));
    if (readable != nullptr) stream_state_store(readable, &readable->stream_error, error);
    if (writable != nullptr) stream_state_store(writable, &writable->stream_error, error);
    if (readable == nullptr && writable == nullptr) stream_set(vm, stream, "_malStreamError", error);
}

static bool stream_close_emitted(MalVm *vm, MalValue stream) {
    MalValue readable = stream_own(vm, stream, "_readableState");
    MalValue writable = stream_own(vm, stream, "_writableState");
    if (!mal_value_is_object(readable) && !mal_value_is_object(writable)) return stream_truthy_own(vm, stream, "_malCloseEmitted");
    return stream_state_has(vm, readable, STREAM_FLAG_CLOSE_EMITTED) || stream_state_has(vm, writable, STREAM_FLAG_CLOSE_EMITTED);
}

// A destination's pipe sources live in its writable state, or as an own property without one.
static MalValue stream_pipe_sources(MalVm *vm, MalValue destination) {
    MalStreamStateObject *state = stream_state_native(stream_own(vm, destination, "_writableState"));
    return state != nullptr && state->writable
        ? ((MalWritableState *) state)->pipe_sources : stream_own(vm, destination, "_malPipeSources");
}

MalValue mal_node_stream_pipe_sources(MalVm *vm, MalValue destination) {
    return mal_value_is_object(destination) ? stream_pipe_sources(vm, destination) : mal_value_new_undefined();
}

void mal_node_stream_set_auto_destroy(MalVm *vm, MalValue stream, bool auto_destroy) {
    stream_set_option_off(vm, stream, STREAM_FLAG_MAL_NO_AUTO_DESTROY, !auto_destroy);
}

void mal_node_stream_set_emit_close(MalVm *vm, MalValue stream, bool emit_close) {
    stream_set_option_off(vm, stream, STREAM_FLAG_MAL_NO_EMIT_CLOSE, !emit_close);
}

static MalValue stream_array_at(MalArrayObject *array, u32 index) {
    MalValue value = mal_value_new_undefined();
    mal_array_object_dense_get(array, index, &value);
    return value;
}

static MalValue stream_new_array(MalVm *vm) {
    return mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
}

static bool stream_get(MalVm *vm, MalValue object, const char *name, MalValue *out) {
    return mal_vm_get_static(vm, object, (const byte *) name, out);
}

/*
 * A name's ways hold the receiver shapes it meets in the order they arrive. Choosing
 * the way by hashing the shape's malloc address made which receivers evicted each
 * other, and so a chunk's instruction count, differ between runs of one executable.
 */
static MalInlineCache *stream_load_site(struct MalNodeStreamCaches *caches, MalValue receiver, StreamLoad name) {
    MalInlineCache *ways = caches->sites[name];
    if (!mal_value_is_object(receiver)) return &ways[0];
    const MalShape *shape = mal_value_to_object(receiver)->shape;
    for (usize way = 0; way < STREAM_LOAD_WAYS; way++) {
        if (ways[way].shape == shape || ways[way].shape == nullptr) return &ways[way];
    }
    return &ways[caches->load_victims[name]++ % STREAM_LOAD_WAYS];
}

static bool stream_load(MalVm *vm, MalValue receiver, StreamLoad name, MalValue *out) {
    struct MalNodeStreamCaches *caches = stream_caches(vm);
    if (__builtin_expect(caches == nullptr, 0)) return stream_get(vm, receiver, stream_load_names[name], out);
    MalInlineCache *site = stream_load_site(caches, receiver, name);
    if (mal_vm_property_try_load_static_method(vm, receiver, site, out)) return true;
    *out = mal_vm_op_load_property_ic(vm, receiver, stream_static_key(vm, stream_load_names[name]).value, site);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

// Speculation ends at the cache: loading an accessor must wait for actual delivery.
static inline MalValue stream_peek_method(MalVm *vm, MalValue receiver, StreamLoad name) {
    struct MalNodeStreamCaches *caches = vm->node_stream_caches;
    if (caches == nullptr) return MAL_VALUE_UNDEFINED;
    MalInlineCache *site = stream_load_site(caches, receiver, name);
    MalValue out;
    return mal_vm_property_try_load_static_method(vm, receiver, site, &out) ? out : MAL_VALUE_UNDEFINED;
}

/*
 * A per-chunk method such as `_write`. Construction options install it as an own
 * data property, which the view's layout already locates for the receiver's shape,
 * so that case skips the inline cache; an inherited method still takes it.
 */
static inline bool stream_view_load(
    MalVm *vm, StreamView *view, StreamField field, StreamLoad name, MalValue *out) {
    MalObject *object = view->object;
    if (object != nullptr && view->layout->shape == object->shape) {
        i32 slot = view->layout->slots[field];
        if (slot >= 0) {
            *out = mal_object_field_load_shaped(object, (u32) slot);
            return true;
        }
    }
    return stream_load(vm, view->value, name, out);
}

// Readable decoding goes through a real node:string_decoder StringDecoder, as in Node.
static MalValue stream_new_decoder(MalVm *vm, MalValue encoding) {
    MalValue roots[2] = {encoding, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalValue result = mal_value_new_undefined();
    mal_host_install_node_string_decoder(vm, nullptr, 0, nullptr);
    if (vm->completion.kind != MAL_COMPLETION_THROW
        && stream_get(vm, mal_node_module_get_cached(vm, "node:string_decoder"), "StringDecoder", &roots[1])
        && vm->completion.kind != MAL_COMPLETION_THROW) {
        MalCompletion decoder = mal_vm_construct_value(vm, roots[1], roots, 1);
        if (decoder.kind != MAL_COMPLETION_THROW) result = decoder.value;
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_decoder_call(MalVm *vm, MalValue decoder, const char *method, MalValue chunk) {
    MalValue roots[2] = {decoder, chunk};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalValue function = mal_value_new_undefined();
    MalValue result = mal_value_new_undefined();
    if (stream_get(vm, roots[0], method, &function) && vm->completion.kind != MAL_COMPLETION_THROW) {
        MalCompletion completion = mal_vm_call_value(
            vm, function, roots[0], roots + 1, mal_value_is_undefined(chunk) ? 0 : 1);
        if (completion.kind != MAL_COMPLETION_THROW) result = completion.value;
    }
    mal_gc_unroot(&root);
    return result;
}

static MalCompletion stream_call_method(
    MalVm *vm, MalValue receiver, const char *name, const MalValue *args, i32 argc) {
    MalValue roots[] = {receiver, mal_value_new_undefined(), mal_value_new_undefined(),
                        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (i32 i = 0; i < argc && i < 2; i++) {
        roots[2 + i] = args[i];
    }
    if (!stream_get(vm, roots[0], name, &roots[1])) {
        MalCompletion completion = vm->completion;
        mal_gc_unroot(&root);
        return completion;
    }
    MalCompletion completion = mal_vm_call_value(
        vm, roots[1], roots[0], argc > 0 ? roots + 2 : nullptr, argc);
    mal_gc_unroot(&root);
    return completion;
}

static MalValue stream_option(MalVm *vm, MalValue options, const char *name) {
    MalValue value = mal_value_new_undefined();
    if (mal_value_is_object(options)) {
        stream_get(vm, options, name, &value);
    }
    return value;
}

static __attribute__((noinline)) const StreamOptionsLayout *stream_options_layout_insert(
    MalVm *vm, struct MalNodeStreamCaches *caches, const MalObject *object, const MalObject *prototype,
    u64 epoch) {
    StreamOptionsLayout *layout = &caches->option_layouts[caches->option_victim++ % STREAM_OPTION_LAYOUTS];
    *layout = (StreamOptionsLayout) {
        .shape = object->shape, .prototype = prototype, .epoch = epoch, .heap_epoch = vm->heap.epoch, .plain = true,
    };
    for (const MalObject *cursor = prototype; cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT && mal_tag_for_heap_type(cursor->header.type) != MAL_VALUE_CALLABLE) {
            layout->plain = false;
            return nullptr;
        }
    }
    for (u32 option = 0; option < STREAM_OPTION_COUNT && layout->plain; option++) {
        MalKey key = stream_static_key(vm, stream_load_names[STREAM_OPTION_FIRST + option]);
        i32 index = mal_shape_find(object->shape, key, MAL_SHAPE_FIND_GET_OWN);
        if (index >= 0) {
            const MalShapeProp *prop = &object->shape->props[index];
            layout->plain = !(prop->attrs & MAL_PROPERTY_ACCESSOR);
            layout->slots[option] = (i16) (prop->slot + 1);
        } else {
            layout->plain = prototype == nullptr || !mal_object_resolve_property(prototype, key).found;
        }
    }
    if (layout->plain) {
        for (u32 hook = 0; hook < STREAM_HOOK_COUNT; hook++) {
            if (layout->slots[stream_hook_options[hook] - STREAM_OPTION_FIRST] != 0) {
                layout->hooks |= (u8) (1u << hook);
            }
        }
    }
    return layout->plain ? layout : nullptr;
}

// The layout of a plain options object's shape, or null where each option takes its inline cache.
static inline const StreamOptionsLayout *stream_options_layout(MalVm *vm, const MalObject *object) {
    if (object->header.type != MAL_HEAP_OBJECT || mal_object_has_public_overflow(object)) return nullptr;
    struct MalNodeStreamCaches *caches = stream_caches(vm);
    u64 epoch = mal_prototype_chain_epoch;
    if (__builtin_expect(caches == nullptr || epoch == 0, 0)) return nullptr;
    const MalObject *prototype = mal_object_prototype(object);
    for (u32 index = 0; index < STREAM_OPTION_LAYOUTS; index++) {
        const StreamOptionsLayout *layout = &caches->option_layouts[index];
        if (layout->shape == object->shape && layout->prototype == prototype && layout->epoch == epoch
            && layout->heap_epoch == vm->heap.epoch) {
            return layout->plain ? layout : nullptr;
        }
    }
    return stream_options_layout_insert(vm, caches, object, prototype, epoch);
}

typedef struct StreamOptions {
    MalValue value;
    const StreamOptionsLayout *layout;
} StreamOptions;

// A plain plan needs one guard for a group of reads that cannot call JavaScript.
static inline __attribute__((always_inline)) const StreamOptionsLayout *stream_options_plan(
    MalVm *vm, StreamOptions *options) {
    static const StreamOptionsLayout absent;
    if (!mal_value_is_object(options->value)) return mal_value_is_nil(options->value) ? &absent : nullptr;
    const MalObject *object = mal_value_to_object(options->value);
    const StreamOptionsLayout *layout = options->layout;
    // A reentrant constructor can reuse this entry for a layout that needs getters.
    if (__builtin_expect(layout != nullptr && layout->shape == object->shape && layout->plain, 1)
        && layout->prototype == mal_object_prototype(object) && layout->epoch == mal_prototype_chain_epoch
        && layout->heap_epoch == vm->heap.epoch
        && !mal_object_has_public_overflow(object)) {
        return layout;
    }
    options->layout = stream_options_layout(vm, object);
    return options->layout;
}

static __attribute__((noinline)) MalValue stream_options_get_slow(MalVm *vm, MalValue options, StreamLoad name) {
    MalValue value = MAL_VALUE_UNDEFINED;
    stream_load(vm, options, name, &value);
    return value;
}

static inline __attribute__((always_inline)) MalValue stream_option_read(
    MalVm *vm, const StreamOptions *options, const StreamOptionsLayout *plan, StreamLoad name) {
    if (plan == nullptr) return stream_options_get_slow(vm, options->value, name);
    i16 field = plan->slots[name - STREAM_OPTION_FIRST];
    return field == 0 ? MAL_VALUE_UNDEFINED
        : mal_object_field_load_shaped(mal_value_to_object(options->value), (u32) (field - 1));
}

static inline __attribute__((always_inline)) MalValue stream_options_get(
    MalVm *vm, StreamOptions *options, StreamLoad name) {
    return stream_option_read(vm, options, stream_options_plan(vm, options), name);
}

static f64 stream_default_high_water_mark(MalVm *vm, bool object_mode);

#define STREAM_STATE_PROJECTION_BASE (MAL_VALUE_STATIC | 0x30)
enum {
    STREAM_STATE_FAST_CHUNK, STREAM_STATE_PIPE_ON_DATA, STREAM_STATE_PIPE_PAUSE, STREAM_STATE_AWAIT_DRAIN,
    STREAM_STATE_ONWRITE, STREAM_STATE_WRITELEN, STREAM_STATE_BUFFERED_INDEX, STREAM_STATE_PENDING_CB,
    STREAM_STATE_BITMAP, STREAM_STATE_BUFFERED,
};

static MalValue stream_project_state_data(
    MalVm *vm, MalObject *object, MalValue placeholder, bool *replace);
static bool stream_plain_constructor_write(const MalObject *prototype, MalKey key);

static const char *const stream_readable_data_names[STREAM_READABLE_DATA_COUNT] = {
    "highWaterMark", "buffer", "bufferIndex", "length", "fastChunk", "pipeOnData",
    "pipePause", "pipes", "awaitDrainWriters", nullptr,
};
static const char *const stream_writable_data_names[STREAM_WRITABLE_DATA_COUNT] = {
    "highWaterMark", "length", "corked", "onwrite", "writelen", "bufferedIndex", "pendingcb",
    nullptr, nullptr,
};

typedef struct StreamStateLayout {
    const MalObject *prototype;
    MalShape *shape;
    u64 heap_identity;
    u64 epoch;
    MalKey keys[STREAM_READABLE_DATA_COUNT];
} StreamStateLayout;

static __attribute__((noinline)) void stream_learn_state_layout(
    MalVm *vm, StreamStateLayout *layout, MalObject *prototype, bool writable) {
    u32 count = writable ? STREAM_WRITABLE_DATA_COUNT : STREAM_READABLE_DATA_COUNT;
    *layout = (StreamStateLayout) {
        .prototype = prototype, .heap_identity = vm->heap.identity, .epoch = mal_prototype_chain_epoch,
    };
    const char *const *names = writable ? stream_writable_data_names : stream_readable_data_names;
    bool plain = layout->epoch != 0;
    for (const MalObject *cursor = prototype; cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT) {
            plain = false;
            break;
        }
    }
    for (u32 slot = 0; slot < count; slot++) {
        const char *name = names[slot];
        MalKey key = name != nullptr ? stream_static_key(vm, name)
            : mal_key_from_value(stream_constructor_slot(vm, slot == (writable
                ? STREAM_WRITABLE_DATA_FLAGS : STREAM_READABLE_DATA_FLAGS) ? STREAM_CTOR_STATE : STREAM_CTOR_BUFFERED));
        layout->keys[slot] = key;
        plain = plain && stream_plain_constructor_write(prototype, key)
            && (key.kind != MAL_KEY_SYMBOL || mal_shape_admit_symbol(&vm->heap, mal_value_to_symbol(key.value)));
    }
    if (!plain) return;
    MalShape *shape = mal_shape_root(&vm->heap);
    for (u32 slot = 0; slot < count; slot++) {
        u8 attrs = STREAM_VISIBLE;
        bool projected = writable ? slot >= STREAM_WRITABLE_DATA_ONWRITE
            : slot >= STREAM_READABLE_DATA_FAST_CHUNK && slot != STREAM_READABLE_DATA_PIPES;
        if (projected) attrs |= MAL_PROPERTY_ACCESSOR | MAL_SHAPE_DEFERRED_DATA;
        shape = mal_shape_add_property(shape, layout->keys[slot], attrs);
    }
    layout->shape = shape;
}

static inline MalObject *stream_state_prototype(MalVm *vm, bool writable) {
    MalValue prototype = vm->intrinsics[
        writable ? MAL_INTRINSIC_NODE_WRITABLE_STATE_PROTOTYPE : MAL_INTRINSIC_NODE_READABLE_STATE_PROTOTYPE];
    if (!mal_value_is_object(prototype)) prototype = vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE];
    return mal_value_to_object(prototype);
}

static inline const StreamStateLayout *stream_state_layout(MalVm *vm, MalObject *prototype, bool writable) {
    static MAL_ISOLATE_LOCAL StreamStateLayout layouts[2];
    StreamStateLayout *layout = &layouts[writable];
    if (layout->heap_identity != vm->heap.identity || layout->prototype != prototype
        || layout->epoch != mal_prototype_chain_epoch) {
        stream_learn_state_layout(vm, layout, prototype, writable);
    }
    return layout;
}

static __attribute__((noinline)) void stream_assign_state_fields(
    MalVm *vm, MalStreamStateObject *state, const MalKey *keys, const MalValue *values, u32 count) {
    MalKey retained_keys[STREAM_READABLE_DATA_COUNT];
    memcpy(retained_keys, keys, count * sizeof(*keys));
    MalValue roots[] = {mal_value_from_object(&state->object), MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    u32 flags = state->writable ? STREAM_WRITABLE_DATA_FLAGS : STREAM_READABLE_DATA_FLAGS;
    for (u32 index = 0; index < count; index++) {
        u32 slot = index == 0 ? flags : (index <= flags ? index - 1 : index);
        roots[1] = values[slot];
        if (roots[1] - STREAM_STATE_PROJECTION_BASE <= STREAM_STATE_BUFFERED) {
            bool replace = false;
            roots[1] = stream_project_state_data(vm, &state->object, roots[1], &replace);
        }
#if !MAL_REALMS
        if (roots[1] == MAL_VALUE_LAZY_ARRAY) roots[1] = stream_new_array(vm);
#endif
        if (!mal_vm_set_property(vm, roots[0], retained_keys[slot], roots[1], roots[0])) break;
    }
    mal_gc_unroot(&root);
}

static inline __attribute__((always_inline)) MalValue stream_new_state(
    MalVm *vm, bool writable, u64 flags, MalValue decoder, MalValue encoding, MalValue owner,
    const MalValue *values, u32 count, MalShape *shape) {
    MalObject *parent = stream_state_prototype(vm, writable);
    const StreamStateLayout *layout = nullptr;
    if (shape == nullptr) {
        layout = stream_state_layout(vm, parent, writable);
        shape = layout->shape;
    }
    MalStreamStateObject *state;
    MalValue *fields;
    if (writable) {
        MalWritableState *side = mal_heap_alloc_uninitialized(
            &vm->heap, sizeof(*side), MAL_HEAP_NODE_STREAM_STATE_OBJECT);
        state = &side->common;
        fields = side->data_slots;
        side->owner = owner;
        side->write_done = MAL_VALUE_UNDEFINED;
        side->write_queue = MAL_VALUE_UNDEFINED;
        side->write_index = mal_value_from_i32(0);
        side->end_callbacks = MAL_VALUE_UNDEFINED;
        side->pending_after_writes = mal_value_from_i32(0);
        side->pipe_sources = MAL_VALUE_UNDEFINED;
        side->inspected_callback = nullptr;
        side->transform_length = -1;
        side->write_length = 0;
    } else {
        MalReadableState *side = mal_heap_alloc_uninitialized(
            &vm->heap, sizeof(*side), MAL_HEAP_NODE_STREAM_STATE_OBJECT);
        state = &side->common;
        fields = side->data_slots;
        side->encoding = encoding;
        side->blocked_pipes = MAL_VALUE_UNDEFINED;
    }
    mal_heap_copy_payload(&state->object, &(MalObject) {
        .storage_kind = MAL_OBJECT_EMBEDDED, .extensible = true,
        .shape = shape == nullptr ? mal_shape_root(&vm->heap) : shape, .slot_capacity = (u8) count,
    }, sizeof(MalObject));
    state->object_storage = (MalObjectStorage) {.prototype = parent, .fields = fields};
    mal_object_mark_as_prototype(parent);
    state->flags = flags;
    state->writable = writable;
    state->data_shape = shape;
    state->errored = MAL_VALUE_NULL;
    state->stream_error = MAL_VALUE_UNDEFINED;
    state->decoder = decoder;
    state->pipe_on_data = MAL_VALUE_UNDEFINED;
    if (shape != nullptr) {
        memcpy(fields, values, count * sizeof(*values));
    } else {
        stream_assign_state_fields(vm, state, layout->keys, values, count);
    }
    return mal_value_from_object(&state->object);
}

static bool stream_is_high_water_mark(MalValue value) {
    if (mal_value_is_nil(value)) return true;
    if (mal_value_is_int32(value)) return mal_value_to_i32(value) >= 0;
    if (!mal_ops_is_number(value)) return false;
    f64 mark = mal_ops_number_as_f64(value);
    return isfinite(mark) && mark >= 0 && floor(mark) == mark;
}

static inline MalValue stream_box_mark(f64 mark) {
    return mark <= INT32_MAX && !(mark == 0 && signbit(mark))
        ? mal_value_from_i32((i32) mark) : mal_value_from_f64(mark);
}

static MalValue stream_option_mark(
    MalVm *vm, StreamOptions *options, const StreamOptionsLayout *plan,
    bool writable, bool duplex) {
    StreamLoad side = writable ? STREAM_LOAD_OPT_WRITABLE_HIGH_WATER_MARK : STREAM_LOAD_OPT_READABLE_HIGH_WATER_MARK;
    MalValue mark = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_HIGH_WATER_MARK);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (!mal_value_is_nil(mark)) {
        // An accessor supplies the tested value and then the value used by Node.
        if (plan == nullptr) mark = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_HIGH_WATER_MARK);
    } else if (duplex) {
        mark = stream_option_read(vm, options, plan, side);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    return mark;
}

static MalValue stream_validated_mark(MalVm *vm, MalValue mark, bool writable, bool duplex, bool object_mode) {
    if (mal_value_is_nil(mark)) return stream_box_mark(stream_default_high_water_mark(vm, object_mode));
    if (stream_is_high_water_mark(mark)) {
        return mal_value_is_int32(mark) ? mark : stream_box_mark(mal_ops_number_as_f64(mark));
    }
    char message[100];
    StreamLoad side = writable ? STREAM_LOAD_OPT_WRITABLE_HIGH_WATER_MARK : STREAM_LOAD_OPT_READABLE_HIGH_WATER_MARK;
    snprintf(message, sizeof(message), "The property 'options.%s' is invalid.",
        stream_load_names[duplex ? side : STREAM_LOAD_OPT_HIGH_WATER_MARK]);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_state_high_water_mark(
    MalVm *vm, StreamOptions *options, const StreamOptionsLayout *plan,
    bool writable, bool duplex, bool object_mode) {
    MalValue mark = stream_option_mark(vm, options, plan, writable, duplex);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    return stream_validated_mark(vm, mark, writable, duplex, object_mode);
}

static inline __attribute__((always_inline)) u64 stream_read_destruction_flags(
    MalVm *vm, StreamOptions *options, const StreamOptionsLayout *plan) {
    const MalValue off = mal_value_new_boolean(false);
    bool emit_close = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_EMIT_CLOSE) != off;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return 0;
    bool auto_destroy = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_AUTO_DESTROY) != off;
    return ((u64) !emit_close << STREAM_FLAG_MAL_NO_EMIT_CLOSE)
        | ((u64) !auto_destroy << STREAM_FLAG_MAL_NO_AUTO_DESTROY);
}

static inline __attribute__((always_inline)) MalValue stream_initial_readable_state(
    MalVm *vm, MalValue mark, u64 flags, MalValue decoder, MalValue encoding, MalValue *buffer, MalValue *pipes, MalShape *shape) {
#if MAL_REALMS
    // The queues belong to the stream's realm, even if another realm first reads them.
    *buffer = stream_new_array(vm);
    *pipes = stream_new_array(vm);
#else
    *buffer = MAL_VALUE_LAZY_ARRAY;
    *pipes = MAL_VALUE_LAZY_ARRAY;
#endif
    MalValue values[] = {
        mark, *buffer, mal_value_from_i32(0), mal_value_from_i32(0),
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_FAST_CHUNK,
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_PIPE_ON_DATA,
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_PIPE_PAUSE,
        *pipes, STREAM_STATE_PROJECTION_BASE + STREAM_STATE_AWAIT_DRAIN,
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_BITMAP,
    };
    static_assert(countof(values) == STREAM_READABLE_DATA_COUNT);
    return stream_new_state(vm, false, flags, decoder, encoding, MAL_VALUE_UNDEFINED, values, countof(values), shape);
}

static inline __attribute__((always_inline)) MalValue stream_initial_writable_state(
    MalVm *vm, MalValue mark, u64 flags, MalValue owner, MalShape *shape) {
    MalValue values[] = {
        mark, mal_value_from_i32(0), mal_value_from_i32(0),
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_ONWRITE,
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_WRITELEN,
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_BUFFERED_INDEX,
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_PENDING_CB,
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_BITMAP,
        STREAM_STATE_PROJECTION_BASE + STREAM_STATE_BUFFERED,
    };
    static_assert(countof(values) == STREAM_WRITABLE_DATA_COUNT);
    return stream_new_state(vm, true, flags | (1ull << STREAM_FLAG_SYNC), MAL_VALUE_NULL, MAL_VALUE_NULL, owner, values, countof(values), shape);
}

/*
 * Node's ReadableState(options, stream, isDuplex), without the stream: a Duplex also
 * takes readableObjectMode and readableHighWaterMark. Undefined if the decoder throws.
 */
static MalValue stream_new_readable_state(MalVm *vm, StreamOptions *options, bool duplex, bool sync) {
    enum { OPTIONS, ENCODING, DECODER, NORMALIZED_ENCODING, BUFFER, PIPES };
    MalValue roots[] = {
        [OPTIONS] = options->value, [ENCODING] = MAL_VALUE_UNDEFINED, [DECODER] = MAL_VALUE_NULL,
        [NORMALIZED_ENCODING] = MAL_VALUE_NULL, [BUFFER] = MAL_VALUE_UNDEFINED, [PIPES] = MAL_VALUE_UNDEFINED,
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    const StreamOptionsLayout *plan = stream_options_plan(vm, options);
    MalValue state = MAL_VALUE_UNDEFINED;
    bool object_mode = mal_value_is_truthy(stream_option_read(vm, options, plan, STREAM_LOAD_OPT_OBJECT_MODE));
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (duplex) {
        object_mode |= mal_value_is_truthy(stream_option_read(vm, options, plan, STREAM_LOAD_OPT_READABLE_OBJECT_MODE));
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalValue mark = stream_state_high_water_mark(vm, options, plan, false, duplex, object_mode);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    u64 flags = stream_read_destruction_flags(vm, options, plan)
        | ((u64) object_mode << STREAM_FLAG_OBJECT_MODE) | ((u64) sync << STREAM_FLAG_SYNC);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[ENCODING] = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_ENCODING);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (mal_value_is_truthy(roots[ENCODING])) {
        if (plan == nullptr) roots[ENCODING] = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_ENCODING);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        roots[DECODER] = stream_new_decoder(vm, roots[ENCODING]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        roots[NORMALIZED_ENCODING] = plan == nullptr
            ? stream_option_read(vm, options, plan, STREAM_LOAD_OPT_ENCODING) : roots[ENCODING];
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    state = stream_initial_readable_state(vm, mark, flags, roots[DECODER], roots[NORMALIZED_ENCODING],
        &roots[BUFFER], &roots[PIPES], nullptr);
done:
    mal_gc_unroot(&root);
    return state;
}

MalValue mal_node_stream_new_readable_state(MalVm *vm) {
    MalObject *prototype = stream_state_prototype(vm, false);
    MalShape *shape = stream_state_layout(vm, prototype, false)->shape;
    if (shape != nullptr) {
        MalValue buffer, pipes;
        return stream_initial_readable_state(vm, stream_box_mark(stream_default_high_water_mark(vm, false)),
            1ull << STREAM_FLAG_SYNC, MAL_VALUE_NULL, MAL_VALUE_NULL, &buffer, &pipes, shape);
    }
    StreamOptions options = {.value = MAL_VALUE_UNDEFINED};
    return stream_new_readable_state(vm, &options, false, true);
}

f64 mal_node_stream_default_high_water_mark(MalVm *vm) {
    return stream_default_high_water_mark(vm, false);
}

// Node's WritableState(options, stream, isDuplex), without the stream.
static MalValue stream_new_writable_state(MalVm *vm, StreamOptions *options, bool duplex, MalValue owner) {
    MalValue option_root = options->value;
    MalRootSpan root;
    mal_gc_root(&root, &option_root, 1);
    const StreamOptionsLayout *plan = stream_options_plan(vm, options);
    MalValue state = MAL_VALUE_UNDEFINED;
    bool object_mode = mal_value_is_truthy(stream_option_read(vm, options, plan, STREAM_LOAD_OPT_OBJECT_MODE));
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (duplex) {
        object_mode |= mal_value_is_truthy(stream_option_read(vm, options, plan, STREAM_LOAD_OPT_WRITABLE_OBJECT_MODE));
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalValue mark = stream_state_high_water_mark(vm, options, plan, true, duplex, object_mode);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalValue decode_strings = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_DECODE_STRINGS);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    u64 flags = stream_read_destruction_flags(vm, options, plan) | ((u64) object_mode << STREAM_FLAG_OBJECT_MODE)
        | ((u64) (decode_strings != mal_value_new_boolean(false)) << STREAM_FLAG_DECODE_STRINGS);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    state = stream_initial_writable_state(vm, mark, flags, owner, nullptr);
done:
    mal_gc_unroot(&root);
    return state;
}

/*
 * Slots stream_init_kind fills on a fresh receiver: the emitter fields, each side's
 * state and a Duplex's allowHalfOpen, and room for option hooks and the handful of
 * properties callers such as HTTP requests add. Reserving them up front keeps the
 * fields in the object's cell instead of growing malloc'd slot storage per add.
 */
static u8 stream_receiver_slots(i32 kind) {
    u8 slots = 5 + 6;
    if (kind == STREAM_READABLE || kind == STREAM_DUPLEX || kind == STREAM_TRANSFORM) slots += 7;
    if (kind == STREAM_WRITABLE || kind == STREAM_DUPLEX || kind == STREAM_TRANSFORM) slots += 12;
    return slots;
}

static const char *const *stream_receiver_fields(i32 kind, u32 *count) {
    static const char *const readable[] = {"_events", "_readableState"};
    static const char *const writable[] = {"_events", "_writableState"};
    static const char *const duplex[] = {
        "_events", "_readableState", "_writableState", "allowHalfOpen",
    };
    *count = kind == STREAM_READABLE || kind == STREAM_WRITABLE ? countof(readable) : countof(duplex);
    return kind == STREAM_READABLE ? readable : kind == STREAM_WRITABLE ? writable : duplex;
}

static inline __attribute__((always_inline)) u32 stream_collect_hooks(
    MalVm *vm, StreamOptions *options, const StreamOptionsLayout *plan, i32 kind, MalValue *values, u8 *hook_mask) {
    u8 hooks = 0;
    u32 count = 0;
    for (u8 pending = stream_kind_hooks[kind] & plan->hooks; pending != 0; pending &= pending - 1) {
        u32 hook = (u32) __builtin_ctz(pending);
        MalValue value = stream_option_read(vm, options, plan, stream_hook_options[hook]);
        if (!mal_value_is_callable(value)) continue;
        hooks |= (u8) (1u << hook);
        values[count++] = value;
    }
    *hook_mask = hooks;
    return count;
}

static void stream_install_hooks(MalVm *vm, MalValue receiver, StreamOptions *options, u8 pending) {
    if (!mal_value_is_truthy(options->value)) return;
    for (; pending != 0; pending &= pending - 1) {
        u32 hook = (u32) __builtin_ctz(pending);
        MalValue test = stream_options_get(vm, options, stream_hook_options[hook]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        if (!mal_value_is_callable(test)) continue;
        // Node tests the option and reads it again for the assignment. Both the read
        // and the assignment can affect the next option through user accessors.
        MalValue value = stream_options_get(vm, options, stream_hook_options[hook]);
        if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_vm_set_property(
                vm, receiver, stream_static_key(vm, stream_hook_names[hook]), value, receiver)) return;
    }
}

// A zero mark makes Transform buffer on its readable side only. Node spreads the
// options before Duplex can observe any of them, so reads after the spread see its copy.
static bool stream_prepare_transform_options(MalVm *vm, MalValue receiver, StreamOptions *options, MalValue *root) {
    if (!mal_value_is_truthy(options->value)) return true;
    MalValue mark = stream_option_mark(vm, options, stream_options_plan(vm, options), false, true);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    bool object_mode = false;
    if (mal_value_is_nil(mark)) {
        MalValue value;
        if (!stream_get(vm, receiver, "objectMode", &value)) return false;
        object_mode = mal_value_is_truthy(value);
    }
    mark = stream_validated_mark(vm, mark, false, true, object_mode);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    if (mark != mal_value_from_i32(0) && mark != MAL_VALUE_NEGATIVE_ZERO) return true;
    MalValue copy = mal_vm_op_clone_object(vm, options->value, 3);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    MalRootSpan keep_copy;
    mal_gc_root(&keep_copy, &copy, 1);
    MalValue writable = stream_options_get(vm, options, STREAM_LOAD_OPT_WRITABLE_HIGH_WATER_MARK);
    bool ok = vm->completion.kind != MAL_COMPLETION_THROW;
    if (ok) {
        MalObject *target = mal_value_to_object(copy);
        MalPropertyDesc high = mal_intrinsic_data_desc(MAL_VALUE_NULL, STREAM_VISIBLE);
        MalPropertyDesc readable_high = mal_intrinsic_data_desc(mark, STREAM_VISIBLE);
        MalPropertyDesc writable_high = mal_intrinsic_data_desc(
            mal_value_is_truthy(writable) ? writable : mal_value_from_i32(0), STREAM_VISIBLE);
        mal_object_define_own(target, stream_static_key(vm, "highWaterMark"), &high);
        mal_object_define_own(target, stream_static_key(vm, "readableHighWaterMark"), &readable_high);
        mal_object_define_own(target, stream_static_key(vm, "writableHighWaterMark"), &writable_high);
        *root = copy;
        *options = (StreamOptions) {.value = copy};
    }
    mal_gc_unroot(&keep_copy);
    return ok;
}

static MalValue stream_function(
    MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback);
static MalValue stream_transform_prefinish(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee);
static MalValue stream_on(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee);
static MalValue stream_add_abort_signal(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee);
static void stream_schedule_construct_hook(MalVm *vm, MalValue receiver);

static MalValue stream_prefinish_listener(MalVm *vm) {
    MalNativeFunctionObject *transform = mal_value_to_native_function_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_TRANSFORM_CONSTRUCTOR]);
    return mal_native_function_object_get_slot(transform, 0);
}

static void stream_install_prefinish(MalVm *vm, MalValue receiver) {
    MalValue args[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "prefinish")),
        stream_prefinish_listener(vm),
    };
    stream_call_method(vm, receiver, "on", args, countof(args));
}

static bool stream_plain_constructor_write(const MalObject *prototype, MalKey key) {
    MalPropertyResolution inherited = mal_object_resolve_property(prototype, key);
    return !inherited.found || (inherited.desc.flags & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_WRITABLE))
        == MAL_PROPERTY_WRITABLE;
}

static bool stream_is_native(MalVm *vm, MalValue function, MalNativeFunctionCallback callback);

static bool stream_plain_prefinish(MalVm *vm, const MalObject *prototype) {
    MalPropertyResolution on = mal_object_resolve_property(prototype, stream_static_key(vm, "on"));
    if (!on.found || on.desc.flags & MAL_PROPERTY_ACCESSOR) return false;
    MalValue method = on.desc.value;
    if (!mal_value_is_native_function_object(method)) return false;
    const MalNativeFunctionObject *function = mal_value_to_native_function_object(method);
    if (mal_native_function_object_callback(function) == stream_on) {
        if (function->slot_count == 0) return stream_is_native(vm, method, stream_on);
        method = mal_native_function_object_get_slot(function, 0);
    }
    return stream_is_native(vm, method, mal_node_events_on);
}

static __attribute__((noinline)) const StreamConstructionLayout *stream_learn_construction_layout(
    MalVm *vm, MalObject *prototype, i32 kind, u8 hooks, bool existing, u64 epoch, struct MalNodeStreamCaches *caches) {
    StreamConstructionLayout *row =
        &caches->constructors[kind][caches->constructor_victims[kind]++ % STREAM_HOOK_WAYS];
    *row = (StreamConstructionLayout) {
        .prototype = prototype, .hooks = hooks, .existing = existing, .epoch = epoch, .heap_epoch = vm->heap.epoch,
#if MAL_REALMS
        .realm = vm->current_realm,
#endif
    };
    if (kind != STREAM_WRITABLE) {
        row->state_shapes[0] = stream_state_layout(vm, stream_state_prototype(vm, false), false)->shape;
        if (row->state_shapes[0] == nullptr) return nullptr;
    }
    if (kind != STREAM_READABLE) {
        row->state_shapes[1] = stream_state_layout(vm, stream_state_prototype(vm, true), true)->shape;
        if (row->state_shapes[1] == nullptr) return nullptr;
    }
    for (const MalObject *cursor = prototype; cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT) return nullptr;
    }
    if (kind == STREAM_TRANSFORM &&
        mal_object_resolve_property(prototype, stream_static_key(vm, "objectMode")).found) return nullptr;
    MalPropertyResolution construct = mal_object_resolve_property(prototype, stream_static_key(vm, "_construct"));
    if (construct.found && ((construct.desc.flags & MAL_PROPERTY_ACCESSOR) || !mal_value_is_nil(construct.desc.value))) {
        return nullptr;
    }

    MalPropertyResolution events = mal_object_resolve_property(prototype, stream_static_key(vm, "_events"));
    MalPropertyResolution maximum = mal_object_resolve_property(prototype, stream_static_key(vm, "_maxListeners"));
    if ((events.found && ((events.desc.flags & MAL_PROPERTY_ACCESSOR) || !mal_value_is_nil(events.desc.value)))
        || (maximum.found && ((maximum.desc.flags & MAL_PROPERTY_ACCESSOR) || mal_value_is_truthy(maximum.desc.value)))) return nullptr;

    MalKey keys[9 + STREAM_HOOK_COUNT];
    u32 count;
    const char *const *names = stream_receiver_fields(kind, &count);
    for (u32 index = 0; index < count; index++) keys[index] = stream_static_key(vm, names[index]);
    for (u8 pending = hooks & ~STREAM_TRANSFORM_HOOKS; pending != 0; pending &= pending - 1) {
        keys[count++] = stream_static_key(vm, stream_hook_names[__builtin_ctz(pending)]);
    }
    MalKey symbols[2];
    mal_node_events_symbol_fields(vm, symbols);
    // Subclass fields append to the shape left by EventEmitter.init on this receiver.
    if (existing) keys[count++] = symbols[0];
    keys[count++] = stream_static_key(vm, "_maxListeners");
    if (existing) {
        keys[count++] = symbols[1];
        if (kind == STREAM_TRANSFORM) {
            keys[count++] = mal_key_from_value(stream_constructor_slot(vm, STREAM_CTOR_TRANSFORM_CALLBACK));
        }
    }
    // When Transform adds its first listener, _eventsCount follows any _transform
    // and _flush own methods. Constructor hooks take the ordinary path.
    for (u8 pending = hooks & STREAM_TRANSFORM_HOOKS; pending != 0; pending &= pending - 1) {
        keys[count++] = stream_static_key(vm, stream_hook_names[__builtin_ctz(pending)]);
    }
    if (!existing && kind == STREAM_TRANSFORM && stream_plain_prefinish(vm, prototype)) {
        row->seed_prefinish = true;
        keys[count++] = stream_static_key(vm, "_eventsCount");
    }
    if (!existing) {
        keys[count++] = symbols[0];
        keys[count++] = symbols[1];
        if (kind == STREAM_TRANSFORM) {
            keys[count++] = mal_key_from_value(stream_constructor_slot(vm, STREAM_CTOR_TRANSFORM_CALLBACK));
        }
    }
    for (u32 index = 0; index < count; index++) {
        if (keys[index].kind == MAL_KEY_SYMBOL &&
            !mal_shape_admit_symbol(&vm->heap, mal_value_to_symbol(keys[index].value))) return nullptr;
        if (!stream_plain_constructor_write(prototype, keys[index])) return nullptr;
    }
    MalShape *shape = mal_shape_root(&vm->heap);
    for (u32 index = 0; index < count; index++) {
        u8 attrs = STREAM_VISIBLE;
#if !MAL_REALMS
        if (index == 0 && !existing && !row->seed_prefinish) attrs |= MAL_PROPERTY_ACCESSOR | MAL_SHAPE_DEFERRED_DATA;
#endif
        shape = mal_shape_add_property(shape, keys[index], attrs);
    }
    if (existing && !mal_object_append_plan_init(&row->append, mal_shape_root(&vm->heap), shape, count)) return nullptr;
    row->shape = shape;
    return row;
}

static inline const StreamConstructionLayout *stream_construction_layout(
    MalVm *vm, MalObject *prototype, i32 kind, u8 hooks, bool existing) {
    struct MalNodeStreamCaches *caches = stream_caches(vm);
    u64 epoch = mal_prototype_chain_epoch;
    if (caches == nullptr || epoch == 0) return nullptr;
    u64 heap_epoch = vm->heap.epoch;
    for (u32 way = 0; way < STREAM_HOOK_WAYS; way++) {
        const StreamConstructionLayout *row = &caches->constructors[kind][way];
#if MAL_REALMS
        if (row->realm != vm->current_realm) continue;
#endif
        if (row->prototype == prototype && row->hooks == hooks && row->existing == existing && row->epoch == epoch
            && row->heap_epoch == heap_epoch) return row->shape == nullptr ? nullptr : row;
    }
    return stream_learn_construction_layout(vm, prototype, kind, hooks, existing, epoch, caches);
}

typedef struct StreamPreparedOptions {
    MalValue read_mark;
    MalValue write_mark;
    MalValue half_open;
    u64 read_flags;
    u64 write_flags;
} StreamPreparedOptions;

// Decode options before allocating anything; the shape plan proved these reads cannot reenter.
static bool stream_prepare_plain_options(
    MalVm *vm, StreamOptions *options, const StreamOptionsLayout *plan, i32 kind, StreamPreparedOptions *out) {
    bool readable = kind != STREAM_WRITABLE;
    bool writable = kind != STREAM_READABLE;
    bool duplex = readable && writable;
    bool transform = kind == STREAM_TRANSFORM;
    u64 read_flags = (u64) !transform << STREAM_FLAG_SYNC;
    u64 write_flags = (1ull << STREAM_FLAG_DECODE_STRINGS) | ((u64) transform << STREAM_FLAG_MAL_TRANSFORM);
    if (mal_value_is_nil(options->value)) {
        MalValue mark = stream_box_mark(stream_default_high_water_mark(vm, false));
        *out = (StreamPreparedOptions) {
            .read_mark = mark, .write_mark = mark, .half_open = MAL_VALUE_TRUE,
            .read_flags = read_flags, .write_flags = write_flags,
        };
        return true;
    }
    const MalValue off = MAL_VALUE_FALSE;
    u64 destruction = stream_read_destruction_flags(vm, options, plan);
    MalValue common_mark = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_HIGH_WATER_MARK);
    MalValue read_mark = common_mark;
    MalValue write_mark = common_mark;
    if (duplex && mal_value_is_nil(common_mark)) {
        read_mark = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_READABLE_HIGH_WATER_MARK);
        write_mark = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_WRITABLE_HIGH_WATER_MARK);
    }
    if (transform && mal_value_is_truthy(options->value)) {
        if (!stream_is_high_water_mark(read_mark)) return false;
        MalValue mark = mal_value_is_nil(read_mark)
            ? stream_box_mark(stream_default_high_water_mark(vm, false)) : read_mark;
        if (mark == mal_value_from_i32(0) || mark == MAL_VALUE_NEGATIVE_ZERO) {
            read_mark = mark;
            write_mark = stream_option_read(vm, options, plan, STREAM_LOAD_OPT_WRITABLE_HIGH_WATER_MARK);
            if (!mal_value_is_truthy(write_mark)) write_mark = mal_value_from_i32(0);
        }
    }
    if ((readable && !stream_is_high_water_mark(read_mark)) || (writable && !stream_is_high_water_mark(write_mark))) {
        return false;
    }

    bool object_mode = mal_value_is_truthy(stream_option_read(vm, options, plan, STREAM_LOAD_OPT_OBJECT_MODE));
    if (readable) {
        bool objects = object_mode || (duplex && mal_value_is_truthy(
            stream_option_read(vm, options, plan, STREAM_LOAD_OPT_READABLE_OBJECT_MODE)));
        read_flags |= destruction | ((u64) objects << STREAM_FLAG_OBJECT_MODE);
        if (!mal_value_is_int32(read_mark)) {
            read_mark = stream_box_mark(mal_value_is_nil(read_mark) ? stream_default_high_water_mark(vm, objects)
                : mal_ops_number_as_f64(read_mark));
        }
        if (duplex && stream_option_read(vm, options, plan, STREAM_LOAD_OPT_READABLE) == off) {
            read_flags |= (1ull << STREAM_FLAG_MAL_SIDE_CLOSED) | (1ull << STREAM_FLAG_ENDED)
                | (1ull << STREAM_FLAG_END_EMITTED);
        }
    }
    if (writable) {
        bool objects = object_mode || (duplex && mal_value_is_truthy(
            stream_option_read(vm, options, plan, STREAM_LOAD_OPT_WRITABLE_OBJECT_MODE)));
        write_flags |= destruction | ((u64) objects << STREAM_FLAG_OBJECT_MODE);
        if (!mal_value_is_int32(write_mark)) {
            write_mark = stream_box_mark(mal_value_is_nil(write_mark) ? stream_default_high_water_mark(vm, objects)
                : mal_ops_number_as_f64(write_mark));
        }
        if (stream_option_read(vm, options, plan, STREAM_LOAD_OPT_DECODE_STRINGS) == off) {
            write_flags &= ~(1ull << STREAM_FLAG_DECODE_STRINGS);
        }
        if (duplex && stream_option_read(vm, options, plan, STREAM_LOAD_OPT_WRITABLE) == off) {
            write_flags |= (1ull << STREAM_FLAG_MAL_SIDE_CLOSED) | (1ull << STREAM_FLAG_ENDING)
                | (1ull << STREAM_FLAG_ENDED) | (1ull << STREAM_FLAG_FINISHED);
        }
    }
    *out = (StreamPreparedOptions) {
        .read_mark = read_mark, .write_mark = write_mark,
        .half_open = mal_value_new_boolean(stream_option_read(vm, options, plan, STREAM_LOAD_OPT_ALLOW_HALF_OPEN) != off),
        .read_flags = read_flags, .write_flags = write_flags,
    };
    return true;
}

/*
 * Plain option slots and a receiver chain with no intercepted writes can be
 * initialized as a batch. Keep the resolved shapes, never the option values.
 */
static MalValue stream_try_construct_planned(
    MalVm *vm, MalObject *receiver, MalObject *prototype, MalValue option_value, i32 kind) {
    StreamOptions options = {.value = option_value};
    const StreamOptionsLayout *plan = stream_options_plan(vm, &options);
    if (plan == nullptr) return MAL_VALUE_UNDEFINED;

    MalValue capture_option = MAL_VALUE_UNDEFINED;
    MalValue hook_values[STREAM_HOOK_COUNT];
    u8 hooks = 0;
    u32 hook_count = 0;
    if (mal_value_is_object(option_value)) {
        if (mal_value_is_truthy(stream_option_read(vm, &options, plan, STREAM_LOAD_OPT_ENCODING))
            || mal_value_is_truthy(stream_option_read(vm, &options, plan, STREAM_LOAD_OPT_SIGNAL))) return MAL_VALUE_UNDEFINED;
        capture_option = stream_option_read(vm, &options, plan, STREAM_LOAD_OPT_CAPTURE_REJECTIONS);
        if (mal_value_is_truthy(capture_option) && !mal_value_is_boolean(capture_option)) return MAL_VALUE_UNDEFINED;
        hook_count = stream_collect_hooks(vm, &options, plan, kind, hook_values, &hooks);
        if (hooks & (1u << STREAM_HOOK_CONSTRUCT)) return MAL_VALUE_UNDEFINED;
    }
    StreamPreparedOptions prepared;
    if (!stream_prepare_plain_options(vm, &options, plan, kind, &prepared)) return MAL_VALUE_UNDEFINED;

    bool fresh = receiver == nullptr;
    // EventEmitter.captureRejections can change while the construction shape stays valid.
    if (capture_option != MAL_VALUE_TRUE && !mal_node_events_capture_data(vm, &capture_option)) return MAL_VALUE_UNDEFINED;
    const StreamConstructionLayout *layout = stream_construction_layout(vm, prototype, kind, hooks, !fresh);
    if (layout == nullptr) return MAL_VALUE_UNDEFINED;

    // Allocation may request a poll, but the guarded shapes need no JS calls.
    MalValue values[9 + STREAM_HOOK_COUNT];
    bool readable = kind != STREAM_WRITABLE;
    bool writable = kind != STREAM_READABLE;
    bool duplex = readable && writable;
    bool transform = kind == STREAM_TRANSFORM;
    bool seed_prefinish = layout->seed_prefinish;
    MalNodeEventsTable table_kind = duplex ? MAL_NODE_EVENTS_TABLE_DUPLEX
        : readable ? MAL_NODE_EVENTS_TABLE_READABLE : MAL_NODE_EVENTS_TABLE_WRITABLE;
    if (seed_prefinish) {
        values[0] = mal_node_events_new_transform_table(vm, stream_prefinish_listener(vm));
    } else {
        values[0] = !MAL_REALMS && fresh ? mal_node_events_deferred_table(table_kind)
            : mal_node_events_new_table(vm, table_kind);
    }
    u32 next = 1;
    if (readable) {
        MalValue buffer, pipes;
        values[next++] = stream_initial_readable_state(vm, prepared.read_mark, prepared.read_flags,
            MAL_VALUE_NULL, MAL_VALUE_NULL, &buffer, &pipes, layout->state_shapes[0]);
    }
    if (writable) {
        values[next++] = stream_initial_writable_state(vm, prepared.write_mark, prepared.write_flags,
            fresh ? MAL_VALUE_UNDEFINED : mal_value_from_object(receiver), layout->state_shapes[1]);
    }
    if (duplex) values[next++] = prepared.half_open;
    u32 base_hooks = (u32) __builtin_popcount(hooks & ~STREAM_TRANSFORM_HOOKS);
    memcpy(values + next, hook_values, base_hooks * sizeof(*values));
    next += base_hooks;
    if (!fresh) values[next++] = MAL_VALUE_TRUE;
    values[next++] = MAL_VALUE_UNDEFINED;
    if (!fresh) {
        values[next++] = capture_option;
        if (transform) values[next++] = MAL_VALUE_NULL;
    }
    u32 transform_hooks = hook_count - base_hooks;
    memcpy(values + next, hook_values + base_hooks, transform_hooks * sizeof(*values));
    next += transform_hooks;
    if (seed_prefinish) values[next++] = mal_value_from_i32(1);
    if (fresh) {
        values[next++] = MAL_VALUE_TRUE;
        values[next++] = capture_option;
        if (transform) values[next++] = MAL_VALUE_NULL;
        receiver = mal_object_try_new_shaped_reserved(&vm->heap, prototype, layout->shape, values, next, (u8) (next + 8));
        if (receiver == nullptr) abort();
    } else if (!mal_object_try_append_shaped_values(receiver, &layout->append, values, next)) {
        return MAL_VALUE_UNDEFINED;
    }
    receiver->node_event_fields = true;
    MalValue result = mal_value_from_object(receiver);
    if (fresh && writable) {
        MalWritableState *side = (MalWritableState *) stream_state_native(values[readable ? 2 : 1]);
        stream_state_store(&side->common, &side->owner, result);
    }
    if (transform && !seed_prefinish) stream_install_prefinish(vm, result);
    return result;
}

static bool stream_assign(MalVm *vm, MalValue receiver, const char *name, MalValue value) {
    return mal_vm_set_property(vm, receiver, stream_static_key(vm, name), value, receiver);
}

static MalValue stream_init_kind(
    MalVm *vm, MalValue receiver, MalValue options_value, MalValue receiver_prototype, i32 kind) {
    StreamOptions options = {.value = options_value};
    enum { RECEIVER, OPTIONS, PROTOTYPE, READ_STATE, WRITE_STATE };
    MalValue roots[] = {receiver, options_value, receiver_prototype, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_object(receiver)) {
        receiver = mal_value_from_object(mal_object_new_reserved(
            &vm->heap, mal_value_to_object(roots[PROTOTYPE]), stream_receiver_slots(kind)));
        roots[RECEIVER] = receiver;
    }
    if (kind == STREAM_LEGACY) {
        mal_node_events_init(vm, receiver, options_value);
        goto done;
    }
    bool readable = kind != STREAM_WRITABLE;
    bool writable = kind != STREAM_READABLE;
    bool duplex = readable && writable;
    bool transform = kind == STREAM_TRANSFORM;

    if (transform && !stream_prepare_transform_options(vm, receiver, &options, &roots[OPTIONS])) goto done;
    MalValue events;
    if (!stream_get(vm, receiver, "_events", &events)) goto done;
    if (mal_value_is_nil(events)) {
        MalValue table = mal_node_events_new_table(vm, duplex ? MAL_NODE_EVENTS_TABLE_DUPLEX
            : readable ? MAL_NODE_EVENTS_TABLE_READABLE : MAL_NODE_EVENTS_TABLE_WRITABLE);
        if (!stream_assign(vm, receiver, "_events", table)) goto done;
    }
    if (readable) {
        roots[READ_STATE] = stream_new_readable_state(vm, &options, duplex, true);
        if (vm->completion.kind == MAL_COMPLETION_THROW ||
            !stream_assign(vm, receiver, "_readableState", roots[READ_STATE])) goto done;
    }
    if (writable) {
        roots[WRITE_STATE] = stream_new_writable_state(vm, &options, duplex, receiver);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        stream_native_set_flag(stream_state_native(roots[WRITE_STATE]), STREAM_FLAG_MAL_TRANSFORM, transform);
        if (!stream_assign(vm, receiver, "_writableState", roots[WRITE_STATE])) goto done;
    }
    if (duplex) {
        MalValue half_open = stream_options_get(vm, &options, STREAM_LOAD_OPT_ALLOW_HALF_OPEN);
        if (vm->completion.kind == MAL_COMPLETION_THROW || !stream_assign(vm, receiver, "allowHalfOpen",
                mal_value_new_boolean(half_open != mal_value_new_boolean(false)))) goto done;
        MalValue read_option = stream_options_get(vm, &options, STREAM_LOAD_OPT_READABLE);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (read_option == mal_value_new_boolean(false)) {
            MalValue state = stream_own(vm, receiver, "_readableState");
            stream_state_put(vm, state, STREAM_FLAG_MAL_SIDE_CLOSED, true);
            if (mal_value_is_object(state)) {
                stream_set(vm, state, "ended", mal_value_new_boolean(true));
                stream_set(vm, state, "endEmitted", mal_value_new_boolean(true));
            }
        }
        MalValue write_option = stream_options_get(vm, &options, STREAM_LOAD_OPT_WRITABLE);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (write_option == mal_value_new_boolean(false)) {
            MalValue state = stream_own(vm, receiver, "_writableState");
            stream_state_put(vm, state, STREAM_FLAG_MAL_SIDE_CLOSED, true);
            if (mal_value_is_object(state)) {
                stream_set(vm, state, "ending", mal_value_new_boolean(true));
                stream_set(vm, state, "ended", mal_value_new_boolean(true));
                stream_set(vm, state, "finished", mal_value_new_boolean(true));
            }
        }
    }
    stream_install_hooks(vm, receiver, &options, stream_kind_hooks[kind] & ~STREAM_TRANSFORM_HOOKS);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalValue signal = stream_options_get(vm, &options, STREAM_LOAD_OPT_SIGNAL);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (mal_value_is_truthy(signal)) {
        MalValue args[] = {stream_options_get(vm, &options, STREAM_LOAD_OPT_SIGNAL), receiver};
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        stream_add_abort_signal(vm, MAL_VALUE_UNDEFINED, args, countof(args), MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    mal_node_events_init(vm, receiver, options.value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    stream_schedule_construct_hook(vm, receiver);
    if (transform && vm->completion.kind != MAL_COMPLETION_THROW) {
        MalValue readable_state = stream_own(vm, receiver, "_readableState");
        if (mal_value_is_object(readable_state)) stream_set(vm, readable_state, "sync", MAL_VALUE_FALSE);
        MalKey callback = mal_key_from_value(stream_constructor_slot(vm, STREAM_CTOR_TRANSFORM_CALLBACK));
        if (vm->completion.kind == MAL_COMPLETION_THROW
            || !mal_vm_set_property(vm, receiver, callback, MAL_VALUE_NULL, receiver)) goto done;
        stream_install_hooks(vm, receiver, &options, STREAM_TRANSFORM_HOOKS);
        if (vm->completion.kind != MAL_COMPLETION_THROW) stream_install_prefinish(vm, receiver);
    }
done:
    mal_gc_unroot(&root);
    return receiver;
}

static void stream_init_legacy_receiver(MalVm *vm, MalValue receiver, MalValue options_value) {
    MalValue values[] = {mal_value_from_object(mal_object_new_reserved(&vm->heap, nullptr, 4)),
        mal_value_from_i32(0), MAL_VALUE_UNDEFINED, MAL_VALUE_FALSE};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    MalKey keys[] = {stream_static_key(vm, "_events"), stream_static_key(vm, "_eventsCount"),
        stream_static_key(vm, "_maxListeners"), stream_static_key(vm, "destroyed")};
    static MAL_ISOLATE_LOCAL MalObjectFieldsCache fields;
    // OutgoingMessage and ServerResponse append their fields to this parent layout.
    mal_object_set_fields(&vm->heap, mal_value_to_object(receiver), &fields, keys, values, countof(values));
    mal_gc_unroot(&root);

    StreamOptions options = {.value = options_value};
    MalValue auto_destroy = stream_options_get(vm, &options, STREAM_LOAD_OPT_AUTO_DESTROY);
    if (auto_destroy == MAL_VALUE_FALSE) stream_set_option_off(vm, receiver, STREAM_FLAG_MAL_NO_AUTO_DESTROY, true);
    MalValue emit_close = stream_options_get(vm, &options, STREAM_LOAD_OPT_EMIT_CLOSE);
    if (emit_close == MAL_VALUE_FALSE) stream_set_option_off(vm, receiver, STREAM_FLAG_MAL_NO_EMIT_CLOSE, true);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        stream_install_hooks(vm, receiver, &options, stream_kind_hooks[STREAM_LEGACY]);
    }
}

static bool stream_can_initialize_empty(MalObject *object, MalVm *vm) {
    return object->header.type == MAL_HEAP_OBJECT && object->extensible && !object->slots_owned &&
        object->shape == mal_shape_root(&vm->heap) && mal_object_overflow(object) == nullptr &&
        !object->is_prototype && !object->primordial_locked && !object->watched_method_proto;
}

static MalValue stream_construct(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee, i32 kind) {
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_undefined(new_target) && mal_value_is_object(receiver)) {
        if (kind == STREAM_LEGACY) {
            stream_init_legacy_receiver(vm, receiver, options);
        } else {
            MalObject *object = mal_value_to_object(receiver);
            if (stream_can_initialize_empty(object, vm)) {
                MalValue result = stream_try_construct_planned(vm, object, mal_object_prototype(object), options, kind);
                if (!mal_value_is_undefined(result)) return MAL_VALUE_UNDEFINED;
            }
            stream_init_kind(vm, receiver, options, MAL_VALUE_UNDEFINED, kind);
        }
        return mal_value_new_undefined();
    }

    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalValue prototype_value = MAL_VALUE_UNDEFINED;
    if (target == callee || mal_value_is_function_object(target)) {
        MalObject *function = mal_value_to_object(target);
        MalValue key = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_PROTOTYPE]);
        if (mal_shape_slot_holds_data_key(function->shape, 2, key)) {
            prototype_value = mal_object_field_load_shaped(function, 2);
        }
    }
    if (!mal_value_is_object(prototype_value)) {
        MalObject *prototype;
        if (!mal_vm_get_prototype_from_constructor(vm, target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
            return MAL_VALUE_UNDEFINED;
        }
        prototype_value = mal_value_from_object(prototype);
    }
    if (kind != STREAM_LEGACY) {
        MalValue planned = stream_try_construct_planned(vm, nullptr, mal_value_to_object(prototype_value), options, kind);
        if (!mal_value_is_undefined(planned)) return planned;
    }
    return stream_init_kind(vm, MAL_VALUE_UNDEFINED, options, prototype_value, kind);
}

#define STREAM_CONSTRUCTOR(name, kind)                                             \
    static MalValue name(                                                          \
        MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,               \
        MalValue new_target, MalValue callee) {                                     \
        return stream_construct(vm, receiver, args, argc, new_target, callee, kind); \
    }

STREAM_CONSTRUCTOR(stream_legacy_constructor, STREAM_LEGACY)
STREAM_CONSTRUCTOR(stream_readable_constructor, STREAM_READABLE)
STREAM_CONSTRUCTOR(stream_writable_constructor, STREAM_WRITABLE)
STREAM_CONSTRUCTOR(stream_duplex_constructor, STREAM_DUPLEX)
STREAM_CONSTRUCTOR(stream_transform_constructor, STREAM_TRANSFORM)
STREAM_CONSTRUCTOR(stream_pass_through_constructor, STREAM_TRANSFORM)

static MalValue stream_unimplemented(MalVm *vm, const char *message) {
    vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_THROW,
        .value = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_METHOD_NOT_IMPLEMENTED"),
    };
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_default_read(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt; (void) callee;
    return stream_unimplemented(vm, "The _read() method is not implemented");
}

static MalValue stream_default_transform(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt; (void) callee;
    return stream_unimplemented(vm, "The _transform() method is not implemented");
}

static MalValue stream_pass_through_transform(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue roots[] = {
        argc > 2 ? args[2] : mal_value_new_undefined(),
        mal_value_new_null(),
        argc > 0 ? args[0] : mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_vm_call_value(
        vm, roots[0], mal_value_new_undefined(), roots + 1, 2).value;
    mal_gc_unroot(&root);
    return result;
}

/*
 * Whether calling `function` is calling this file's `callback` in the current realm,
 * so a stream stage can enter the next one with a direct C call. The caller is
 * already inside native stream code, whose temporaries are rooted.
 */
static bool stream_is_native(MalVm *vm, MalValue function, MalNativeFunctionCallback callback) {
    return mal_value_is_native_function_object(function)
        && mal_native_function_object_callback(mal_value_to_native_function_object(function)) == callback
#if MAL_REALMS
        && mal_vm_callee_realm(vm, function) == vm->current_realm
#endif
        ;
}

static __attribute__((noinline)) MalValue stream_public_state_slow(MalVm *vm, MalValue stream, bool writable) {
    if (mal_value_is_heap_type(stream, MAL_HEAP_OBJECT) && vm->node_stream_caches != nullptr) {
        MalObject *owner = mal_value_to_object(stream);
        const StreamLayout *layout = stream_layout_for(vm, owner->shape);
        i16 slot = layout == nullptr ? -1 : layout->slots[writable ? STREAM_FIELD_WRITABLE_STATE : STREAM_FIELD_READABLE_STATE];
        if (slot >= 0) {
            StreamStateSite *sites = vm->node_stream_caches->public_states[writable];
            sites[1] = sites[0];
            sites[0] = (StreamStateSite) {.shape = owner->shape, .slot = (u32) slot};
            return mal_object_field_load_shaped(owner, (u32) slot);
        }
    }
    MalValue state = MAL_VALUE_UNDEFINED;
    stream_get(vm, stream, writable ? "_writableState" : "_readableState", &state);
    return state;
}

static inline __attribute__((always_inline)) MalValue stream_public_state(MalVm *vm, MalValue stream, bool writable) {
    if (mal_value_is_heap_type(stream, MAL_HEAP_OBJECT) && vm->node_stream_caches != nullptr) {
        MalObject *owner = mal_value_to_object(stream);
        StreamStateSite *sites = vm->node_stream_caches->public_states[writable];
        if (sites[0].shape == owner->shape) return mal_object_field_load_shaped(owner, sites[0].slot);
        if (sites[1].shape == owner->shape) return mal_object_field_load_shaped(owner, sites[1].slot);
    }
    return stream_public_state_slow(vm, stream, writable);
}

static bool stream_is_readable(MalVm *vm, MalValue receiver) {
    StreamView self = stream_view(vm, receiver);
    return mal_value_is_object(receiver) && mal_value_is_object(stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
}

static bool stream_is_writable(MalVm *vm, MalValue receiver) {
    StreamView self = stream_view(vm, receiver);
    return mal_value_is_object(receiver) && mal_value_is_object(stream_view_get(vm, &self, STREAM_FIELD_WRITABLE_STATE));
}

static void stream_require_readable(MalVm *vm, MalValue receiver) {
    if (!stream_is_readable(vm, receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "Readable method called on incompatible receiver");
    }
}

static void stream_require_writable(MalVm *vm, MalValue receiver) {
    if (!stream_is_writable(vm, receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "Writable method called on incompatible receiver");
    }
}

static MalValue stream_read_core(MalVm *vm, MalValue receiver, MalValue n_value, bool require_state);
enum { STREAM_SIDE_READABLE = 1, STREAM_SIDE_WRITABLE = 2, STREAM_SIDE_BOTH = 3 };
static MalValue stream_destroyed_get(MalVm *vm, MalValue self, i32 sides);
static MalValue stream_readable_destroyed_get(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee);
static MalValue stream_duplex_destroyed_get(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee);
static i32 stream_chunk_length(MalValue chunk);
static void stream_schedule_pull(MalVm *vm, MalValue receiver);
static void stream_start_pull(MalVm *vm, MalValue receiver, bool resumed);
static i32 stream_i32_own(MalVm *vm, MalValue receiver, const char *name, i32 fallback);
static void stream_emit_readable(MalVm *vm, MalValue receiver);
static void stream_emit_readable_from(MalVm *vm, MalValue receiver, StreamView *state);
static void stream_emit_readable_now(MalVm *vm, MalValue receiver);
static void stream_maybe_read_more(MalVm *vm, MalValue receiver);
static void stream_maybe_read_more_from(MalVm *vm, MalValue receiver, StreamView *state);
static void stream_read_more_now(MalVm *vm, MalValue stream);
static void stream_finish_if_ready(MalVm *vm, MalValue receiver, bool final_callback);
static void stream_process_writes(MalVm *vm, MalValue receiver);
static void stream_error_or_destroy(MalVm *vm, MalValue stream, MalValue error);
static bool stream_flag(MalVm *vm, MalValue object, const char *name);
static void stream_next_tick_callback(MalVm *vm, MalValue finish, MalValue error);
static MalValue stream_write(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee);
static MalValue stream_run_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee);

enum {
    STREAM_TASK_WRITE_DONE,
    STREAM_TASK_TRANSFORM_END_WRITE,
    STREAM_TASK_FINISH,
    STREAM_TASK_FINISH_AFTER_FINAL,
    STREAM_TASK_END_READABLE,
    STREAM_TASK_END_WRITABLE,
    STREAM_TASK_PULL,
    STREAM_TASK_RESUME,
    STREAM_TASK_EMIT_READABLE,
    STREAM_TASK_READ_MORE,
    STREAM_TASK_READ_ZERO,
    STREAM_TASK_UPDATE_READABLE_LISTENING,
    STREAM_TASK_DESTROY_EVENTS,
    STREAM_TASK_EMIT_ERROR,
    STREAM_TASK_CONSTRUCT,
    STREAM_TASK_CONSTRUCT_DONE,
};

static void stream_enqueue_task(
    MalVm *vm, i32 action, MalValue receiver, MalValue callback,
    MalValue error) {
    MalValue roots[] = {mal_value_from_i32(action), receiver, callback, error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[4] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "streamTask"),
            stream_run_task, roots, 4));
    mal_vm_enqueue_next_tick(vm, roots[4]);
    mal_gc_unroot(&root);
}

static void stream_clear_completion(MalVm *vm);
static void stream_run_receiver_task(MalVm *vm, i32 action, MalValue stream);

#if !MAL_REALMS
static void stream_run_receiver_job(MalVm *vm, void *data, MalValue stream, bool is_reject) {
    (void) is_reject;
    stream_clear_completion(vm);
    // A listener can re-enter JS while the stream code holds native temporaries.
    vm->gc_native_frames++;
    stream_run_receiver_task(vm, (i32) (uptr) data, stream);
    vm->gc_native_frames--;
}
#endif

static void stream_enqueue_receiver_task(MalVm *vm, i32 action, MalValue receiver) {
    // A native function also captures its creation realm. In single-realm images
    // the job's traced argument alone keeps the stream alive until dispatch.
#if MAL_REALMS
    stream_enqueue_task(vm, action, receiver, mal_value_new_undefined(), mal_value_new_undefined());
#else
    mal_vm_enqueue_next_tick_job(vm, stream_run_receiver_job, (void *) (uptr) action, receiver);
#endif
}

static void stream_schedule_readable_end(MalVm *vm, MalValue receiver) {
    MalValue state = stream_own(vm, receiver, "_readableState");
    if (stream_truthy_own(vm, state, "_malEndScheduled") || stream_truthy_own(vm, state, "endEmitted")) return;
    mal_node_stream_state_set(vm, state, "_malEndScheduled", mal_value_new_boolean(true));
    stream_enqueue_receiver_task(vm, STREAM_TASK_END_READABLE, receiver);
}

static void stream_schedule_pull_from(MalVm *vm, StreamView *self, StreamView *state, bool read_ahead_if_paused) {
    if (!mal_value_is_object(state->value)) return;
    // An outstanding producer read must not block delivery of already-buffered data.
    if (stream_view_true(vm, state, STREAM_FIELD_MAL_READ_SCHEDULED)
        || stream_view_true(vm, state, STREAM_FIELD_DESTROYED)
        || stream_view_true(vm, state, STREAM_FIELD_END_EMITTED)) {
        return;
    }
    if (!stream_view_true(vm, state, STREAM_FIELD_FLOWING)) {
        // A consumer can pause the source as it receives a chunk. Reading ahead to the
        // high-water mark lets the next read overlap the consumer's write.
        if (read_ahead_if_paused) stream_maybe_read_more(vm, self->value);
        return;
    }
    if (stream_view_true(vm, state, STREAM_FIELD_MAL_READING)
        && stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0) == 0) return;
    stream_view_set(vm, state, STREAM_FIELD_MAL_READ_SCHEDULED, mal_value_new_boolean(true));
    stream_enqueue_receiver_task(vm, STREAM_TASK_PULL, self->value);
}

static void stream_schedule_pull(MalVm *vm, MalValue receiver) {
    StreamView self = stream_view(vm, receiver);
    StreamView state = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
    stream_schedule_pull_from(vm, &self, &state, false);
}

static void stream_resume_core(MalVm *vm, MalValue receiver, StreamView *state) {
    if (stream_view_true(vm, state, STREAM_FIELD_DESTROYED)) return;
    if (!stream_view_true(vm, state, STREAM_FIELD_FLOWING)) {
        stream_view_set(vm, state, STREAM_FIELD_FLOWING,
            mal_value_new_boolean(!stream_view_true(vm, state, STREAM_FIELD_READABLE_LISTENING)));
        if (!stream_view_true(vm, state, STREAM_FIELD_RESUME_SCHEDULED)) {
            stream_view_set(vm, state, STREAM_FIELD_RESUME_SCHEDULED, mal_value_new_boolean(true));
            stream_enqueue_receiver_task(vm, STREAM_TASK_RESUME, receiver);
        }
    }
    stream_view_set(vm, state, STREAM_FIELD_PAUSED, mal_value_new_boolean(false));
}

static MalValue stream_resume(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);

static void stream_resume_current(MalVm *vm, MalValue receiver, StreamView *state) {
    if (state != nullptr) {
        // A data-property cache hit cannot run a getter that replaces the read state.
        MalValue resume = stream_peek_method(vm, receiver, STREAM_LOAD_RESUME);
        if (stream_is_native(vm, resume, stream_resume)) {
            stream_resume_core(vm, receiver, state);
            return;
        }
    }
    MalValue resume;
    if (!stream_load(vm, receiver, STREAM_LOAD_RESUME, &resume)) return;
    if (stream_is_native(vm, resume, stream_resume)) {
        stream_resume(vm, receiver, nullptr, 0, MAL_VALUE_UNDEFINED, resume);
    } else {
        mal_vm_call_value(vm, resume, receiver, nullptr, 0);
    }
}

static void stream_update_readable_listening(MalVm *vm, MalValue receiver) {
    MalValue state = stream_own(vm, receiver, "_readableState");
    if (!stream_truthy_own(vm, state, "readableListening")
        || mal_node_events_listener_count(vm, receiver, "readable") > 0) return;
    stream_set(vm, state, "readableListening", mal_value_new_boolean(false));
    if (stream_truthy_own(vm, state, "resumeScheduled") && !stream_truthy_own(vm, state, "paused")) {
        stream_set(vm, state, "flowing", mal_value_new_boolean(true));
    } else if (mal_node_events_listener_count(vm, receiver, "data") > 0) {
        stream_resume_current(vm, receiver, nullptr);
    } else {
        stream_set(vm, state, "flowing", mal_value_new_null());
    }
}

static void stream_schedule_readable_listening_update(MalVm *vm, MalValue receiver) {
    // A once('readable') handler can install its replacement before flowing mode resumes.
    stream_enqueue_receiver_task(vm, STREAM_TASK_UPDATE_READABLE_LISTENING, receiver);
}

static bool stream_array_contains(MalValue array, MalValue value) {
    if (!mal_value_is_array_object(array)) return false;
    MalArrayObject *items = mal_value_to_array_object(array);
    u32 length = mal_array_object_length(items);
    for (u32 i = 0; i < length; i++) {
        if (mal_ops_same_value(stream_array_at(items, i), value)) return true;
    }
    return false;
}

static MalValue stream_pipes(MalVm *vm, MalValue source) {
    StreamView self = stream_view(vm, source);
    StreamView state = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
    return stream_view_get(vm, &state, STREAM_FIELD_PIPES);
}

static bool stream_pipe_contains(MalVm *vm, MalValue source, MalValue destination) {
    return stream_array_contains(stream_pipes(vm, source), destination);
}

static MalValue stream_slot_function(MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback,
    const MalValue *slots, i32 count);

static MalStreamStateObject *stream_readable_native(MalVm *vm, MalValue source) {
    MalStreamStateObject *state = stream_state_native(stream_public_state(vm, source, false));
    return state != nullptr && !state->writable ? state : nullptr;
}

static i32 stream_array_index(MalValue array, MalValue value, u32 stride) {
    if (!mal_value_is_array_object(array)) return -1;
    MalArrayObject *items = mal_value_to_array_object(array);
    u32 length = mal_array_object_length(items);
    for (u32 i = 0; i < length; i += stride) {
        if (mal_ops_same_value(stream_array_at(items, i), value)) return (i32) i;
    }
    return -1;
}

// Removes `count` items at `index` from an internal array, keeping the rest in order.
static void stream_array_remove(MalValue array, u32 index, u32 count) {
    MalArrayObject *items = mal_value_to_array_object(array);
    u32 length = mal_array_object_length(items);
    for (u32 i = index + count; i < length; i++) {
        mal_array_object_store(items, mal_key_index(i - count), stream_array_at(items, i));
    }
    mal_array_object_set_length(items, length - count);
}

static void stream_array_push(MalValue array, MalValue value) {
    MalArrayObject *items = mal_value_to_array_object(array);
    mal_array_object_store(items, mal_key_index(mal_array_object_length(items)), value);
}

static u32 stream_blocked_count(const MalStreamStateObject *state) {
    const MalReadableState *readable = (const MalReadableState *) state;
    if (readable == nullptr || mal_value_is_nil(readable->blocked_pipes)) return 0;
    return mal_value_is_set_object(readable->blocked_pipes)
        ? (u32) mal_set_object_size(mal_value_to_set_object(readable->blocked_pipes)) : 1;
}

// Stops waiting on `destination`; returns whether the source waited on it.
static bool stream_unblock_pipe(MalStreamStateObject *state, MalValue destination) {
    MalReadableState *readable = (MalReadableState *) state;
    if (mal_value_is_set_object(readable->blocked_pipes)) {
        return mal_set_object_delete(mal_value_to_set_object(readable->blocked_pipes), destination);
    }
    if (readable->blocked_pipes != destination) return false;
    stream_state_store(state, &readable->blocked_pipes, MAL_VALUE_NULL);
    return true;
}

enum {
    STREAM_PIPE_SOURCE,
    STREAM_PIPE_DESTINATION,
    STREAM_PIPE_CLEANED_UP,
    STREAM_PIPE_DRAIN,
    STREAM_PIPE_PAUSE_CALLBACK,
    STREAM_PIPE_END,
    STREAM_PIPE_UNPIPE,
    STREAM_PIPE_ERROR,
    STREAM_PIPE_CLOSE,
    STREAM_PIPE_FINISH,
    STREAM_PIPE_SLOTS,
};

static void stream_pipe_listener(
    MalVm *vm, MalValue emitter, const char *method, const char *event, MalValue listener) {
    MalValue args[] = {mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) event)), listener};
    stream_call_method(vm, emitter, method, args, countof(args));
}

static void stream_pipe_unblock(MalVm *vm, MalValue source, MalValue destination) {
    MalStreamStateObject *state = stream_readable_native(vm, source);
    if (state != nullptr && stream_unblock_pipe(state, destination) && stream_blocked_count(state) == 0
        && stream_native_flag(state, STREAM_FLAG_DATA_LISTENING)) {
        StreamView current = {.value = mal_value_from_object(&state->object), .native = state};
        stream_resume_current(vm, source, &current);
    }
}

static MalValue stream_drain_resume(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    stream_pipe_unblock(vm, function->slots[0], function->slots[1]);
    return MAL_VALUE_UNDEFINED;
}

static MalSetObject *stream_multiple_drain_writers(MalVm *vm, MalReadableState *state) {
    if (mal_value_is_set_object(state->blocked_pipes)) return mal_value_to_set_object(state->blocked_pipes);
    MalSetObject *writers = mal_set_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_SET_PROTOTYPE]));
    if (!mal_value_is_nil(state->blocked_pipes)) mal_set_object_add(writers, state->blocked_pipes);
    stream_state_store(&state->common, &state->blocked_pipes, mal_value_from_object(&writers->object));
    return writers;
}

static MalValue stream_pause(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);

static void stream_pipe_pause(MalVm *vm, MalNativeFunctionObject *pipe) {
    MalValue source = pipe->slots[STREAM_PIPE_SOURCE];
    MalValue destination = pipe->slots[STREAM_PIPE_DESTINATION];
    if (!mal_value_is_truthy(pipe->slots[STREAM_PIPE_CLEANED_UP])) {
        MalStreamStateObject *state = stream_readable_native(vm, source);
        if (state != nullptr && stream_pipe_contains(vm, source, destination)) {
            MalReadableState *readable = (MalReadableState *) state;
            if (mal_value_is_set_object(readable->blocked_pipes)) {
                mal_set_object_add(mal_value_to_set_object(readable->blocked_pipes), destination);
            } else {
                stream_state_store(state, &readable->blocked_pipes, destination);
            }
        }
        MalValue pause;
        if (!stream_load(vm, source, STREAM_LOAD_PAUSE, &pause)) return;
        if (stream_is_native(vm, pause, stream_pause))
            stream_pause(vm, source, nullptr, 0, MAL_VALUE_UNDEFINED, pause);
        else mal_vm_call_value(vm, pause, source, nullptr, 0);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW || mal_value_is_truthy(pipe->slots[STREAM_PIPE_CLEANED_UP])
        || mal_value_is_callable(pipe->slots[STREAM_PIPE_DRAIN])) return;
    MalValue slots[] = {source, destination};
    MalValue drain = stream_slot_function(vm, "pipeOnDrainFunctionResult", 0, stream_drain_resume, slots, countof(slots));
    mal_native_function_object_set_slot(pipe, STREAM_PIPE_DRAIN, drain);
    stream_pipe_listener(vm, destination, "on", "drain", drain);
}

static MalValue stream_pipe_pause_view(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt;
    MalValue pipe = mal_value_to_native_function_object(callee)->slots[0];
    stream_pipe_pause(vm, mal_value_to_native_function_object(pipe));
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_pipe_on_end(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *pipe = mal_value_to_native_function_object(
        mal_value_to_native_function_object(callee)->slots[0]);
    stream_call_method(vm, pipe->slots[STREAM_PIPE_DESTINATION], "end", nullptr, 0);
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_pipe_unpipe(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *pipe = mal_value_to_native_function_object(
        mal_value_to_native_function_object(callee)->slots[0]);
    stream_call_method(vm, pipe->slots[STREAM_PIPE_SOURCE], "unpipe", &pipe->slots[STREAM_PIPE_DESTINATION], 1);
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_pipe_on_unpipe(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalValue data_listener = mal_value_to_native_function_object(callee)->slots[0];
    MalNativeFunctionObject *pipe = mal_value_to_native_function_object(data_listener);
    MalValue source = pipe->slots[STREAM_PIPE_SOURCE];
    MalValue destination = pipe->slots[STREAM_PIPE_DESTINATION];
    MalValue handled;
    if (argc < 2 || args[0] != source || !mal_value_is_object(args[1])
        || !stream_get(vm, args[1], "hasUnpiped", &handled) || handled != mal_value_new_boolean(false)) {
        return MAL_VALUE_UNDEFINED;
    }
    // A destination can be piped more than once. Only one listener claims this event.
    stream_set(vm, args[1], "hasUnpiped", mal_value_new_boolean(true));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    static const struct { const char *event; i32 slot; } listeners[] = {
        {"close", STREAM_PIPE_CLOSE}, {"finish", STREAM_PIPE_FINISH}, {"drain", STREAM_PIPE_DRAIN},
        {"error", STREAM_PIPE_ERROR}, {"unpipe", STREAM_PIPE_UNPIPE},
    };
    for (usize i = 0; i < countof(listeners); i++) {
        MalValue listener = pipe->slots[listeners[i].slot];
        if (!mal_value_is_undefined(listener)) {
            stream_pipe_listener(vm, destination, "removeListener", listeners[i].event, listener);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
        }
    }
    stream_pipe_listener(vm, source, "removeListener", "end", pipe->slots[STREAM_PIPE_END]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    stream_pipe_listener(vm, source, "removeListener", "data", data_listener);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    mal_native_function_object_set_slot(pipe, STREAM_PIPE_CLEANED_UP, mal_value_new_boolean(true));
    MalValue sources = stream_pipe_sources(vm, destination);
    i32 index = stream_array_index(sources, source, 1);
    if (index >= 0) stream_array_remove(sources, (u32) index, 1);
    stream_pipe_unblock(vm, source, destination);
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_pipe_on_error(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalNativeFunctionObject *pipe = mal_value_to_native_function_object(
        mal_value_to_native_function_object(callee)->slots[0]);
    MalValue destination = pipe->slots[STREAM_PIPE_DESTINATION];
    stream_call_method(vm, pipe->slots[STREAM_PIPE_SOURCE], "unpipe", &destination, 1);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    stream_pipe_listener(vm, destination, "removeListener", "error", callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalValue event = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "error"));
    MalCompletion count = stream_call_method(vm, destination, "listenerCount", &event, 1);
    if (count.kind == MAL_COMPLETION_THROW || count.value != mal_value_from_i32(0)) return MAL_VALUE_UNDEFINED;
    MalValue error = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    MalValue state = stream_own(vm, destination, "_writableState");
    if (!mal_value_is_object(state)) state = stream_own(vm, destination, "_readableState");
    if (mal_value_is_object(state) && !stream_truthy_own(vm, state, "errorEmitted")) {
        stream_error_or_destroy(vm, destination, error);
    } else {
        mal_node_events_emit_named(vm, destination, "error", &error);
    }
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_pipe_on_close_or_finish(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *listener = mal_value_to_native_function_object(callee);
    MalNativeFunctionObject *pipe = mal_value_to_native_function_object(listener->slots[0]);
    MalValue destination = pipe->slots[STREAM_PIPE_DESTINATION];
    bool closed = mal_value_to_boolean(listener->slots[1]);
    stream_pipe_listener(vm, destination, "removeListener", closed ? "finish" : "close",
        pipe->slots[closed ? STREAM_PIPE_FINISH : STREAM_PIPE_CLOSE]);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        stream_call_method(vm, pipe->slots[STREAM_PIPE_SOURCE], "unpipe", &destination, 1);
    }
    return MAL_VALUE_UNDEFINED;
}

static void stream_pipe_written(MalVm *vm, MalNativeFunctionObject *pipe, MalValue destination, MalValue written) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        MalValue error = vm->completion.value;
        MalRootSpan root;
        mal_gc_root(&root, &error, 1);
        stream_clear_completion(vm);
        stream_call_method(vm, destination, "destroy", &error, 1);
        mal_gc_unroot(&root);
    } else if (written == mal_value_new_boolean(false)) {
        stream_pipe_pause(vm, pipe);
    }
}

/*
 * The 'data' listener pipe() adds, Node's ondata(): the chunk goes to the destination's
 * write(), entering a native Writable's write directly. A refusal pauses the source,
 * and a write that throws destroys the destination with the error.
 */
static void stream_pipe_write(MalVm *vm, MalValue on_data, MalValue destination, MalValue chunk, MalValue write) {
    MalNativeFunctionObject *pipe = mal_value_to_native_function_object(on_data);
    MalValue roots[] = {on_data, chunk, write};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue written = MAL_VALUE_UNDEFINED;
    if (!mal_value_is_undefined(write) || stream_load(vm, destination, STREAM_LOAD_WRITE, &roots[2])) {
        if (stream_is_native(vm, roots[2], stream_write)) {
            written = stream_write(vm, destination, &roots[1], 1, MAL_VALUE_UNDEFINED, roots[2]);
        } else {
            written = mal_vm_call_value(vm, roots[2], destination, &roots[1], 1).value;
        }
    }
    stream_pipe_written(vm, pipe, destination, written);
    mal_gc_unroot(&root);
}

static MalValue stream_pipe_on_data(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue destination = mal_value_to_native_function_object(callee)->slots[STREAM_PIPE_DESTINATION];
    stream_pipe_write(vm, callee, destination, argc > 0 ? args[0] : mal_value_new_undefined(), MAL_VALUE_UNDEFINED);
    return mal_value_new_undefined();
}

/*
 * Emits 'data'. With one pipe() listener alone on the event and EventEmitter's own
 * emit, the chunk goes to its destination without the emit, as Node 26's
 * deliverFlowChunk does.
 */
static void stream_deliver_chunk(MalVm *vm, MalValue receiver, MalStreamStateObject *state, MalValue chunk) {
    MalValue pipe = state == nullptr ? MAL_VALUE_UNDEFINED : state->pipe_on_data;
    if (mal_value_is_undefined(pipe)) {
        mal_node_events_emit_named(vm, receiver, "data", &chunk);
        return;
    }
    MalValue destination = mal_value_to_native_function_object(pipe)->slots[STREAM_PIPE_DESTINATION];
    MalValue write = stream_peek_method(vm, destination, STREAM_LOAD_WRITE);
    if (mal_node_events_emit_data(vm, receiver, chunk, pipe)) stream_pipe_write(vm, pipe, destination, chunk, write);
}

// A user-wired pipe can be cyclic. Bound both the speculative walk and its callback stack.
enum { STREAM_FLOW_MIDDLE_LIMIT = 8 };
enum {
    STREAM_FLOW_LISTENER, STREAM_FLOW_DESTINATION, STREAM_FLOW_STATE, STREAM_FLOW_WRITE,
    STREAM_FLOW_ONWRITE, STREAM_FLOW_CONSUMER, STREAM_FLOW_PRODUCER, STREAM_FLOW_MAPPED_OUTPUT, STREAM_FLOW_MIDDLE,
    STREAM_FLOW_PIN_COUNT = STREAM_FLOW_MIDDLE + 2 * STREAM_FLOW_MIDDLE_LIMIT
};

// Reuse a delivery only across callbacks that ran without arbitrary JS. Polls and
// unhandled callbacks invalidate the route before the following chunk.
typedef struct {
    MalValue pins[STREAM_FLOW_PIN_COUNT];
    i32 first_argument, argument_count;
    MalCompiledFunction middle_entries[STREAM_FLOW_MIDDLE_LIMIT];
    u32 middle_count;
    bool transform_warmed, transform_missed;
    MalWritableState *side;
    bool ready;
    bool objects;
    MalCompiledFunction leaf_entry;
} StreamFlowRoute;

// A user callback or safepoint can remove the destination and its listener while flow continues.
static void stream_flow_forget_listener(StreamFlowRoute *route) {
    for (u32 i = STREAM_FLOW_LISTENER; i <= STREAM_FLOW_CONSUMER; i++) route->pins[i] = MAL_VALUE_UNDEFINED;
    for (u32 i = 0; i < 2 * route->middle_count; i++) route->pins[STREAM_FLOW_MIDDLE + i] = MAL_VALUE_UNDEFINED;
    route->middle_count = 0;
    route->side = nullptr;
    route->leaf_entry = nullptr;
    route->ready = false;
}

static bool stream_route_write(MalVm *vm, StreamFlowRoute *route, const MalValue *chunk, i32 known_bytes, MalValue *written);
static bool stream_probe_transform_stage(MalVm *vm, StreamFlowRoute *route, u32 index, MalValue chunk, i32 bytes);
static bool stream_probe_transform_chunk(MalVm *vm, StreamFlowRoute *route, u32 index, MalValue chunk);
static MalValue stream_finish_mapped_output(MalVm *vm, StreamFlowRoute *route);

static bool stream_pipe_write_idle(
    MalVm *vm, MalValue destination, const MalValue *chunk, bool byte_flow, bool *ordinary_emit,
    MalValue *live, StreamFlowRoute *route, MalValue *result);

// A byte flow reads the destination from the public pipes array at delivery time.
static bool stream_flow_destination(MalVm *vm, StreamView *view, MalValue *dest, bool *ordinary_emit) {
    MalValue *data = view->native == nullptr ? nullptr : stream_state_data(view->native);
    if (data != nullptr) {
        MalValue pipes = data[STREAM_READABLE_DATA_PIPES];
        if (mal_value_is_array_object(pipes) && mal_array_object_own_data_get(mal_value_to_array_object(pipes), 0, dest)) {
            return true;
        }
    }
    // A replacement getter can change emit or the listener before writeKnownBuffer declines.
    *ordinary_emit = false;
    MalValue pipes = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, &pipes, 1);
    bool ok = stream_get(vm, view->value, "pipes", &pipes)
        && mal_vm_get_property(vm, pipes, mal_key_index(0), dest);
    mal_gc_unroot(&root);
    return ok;
}

// A refused known Buffer consults the pause hook after _write, which may have unpiped.
static __attribute__((noinline)) void stream_flow_pipe_pause(MalVm *vm, StreamView *view) {
    MalStreamStateObject *state = view->native;
    MalValue *data = state == nullptr ? nullptr : stream_state_data(state);
    if (data != nullptr && data[STREAM_READABLE_DATA_PIPE_PAUSE] == STREAM_STATE_PROJECTION_BASE + STREAM_STATE_PIPE_PAUSE) {
        if (!mal_value_is_undefined(state->pipe_on_data)) stream_pipe_pause(vm, mal_value_to_native_function_object(state->pipe_on_data));
        return;
    }
    MalValue value = view->value;
    MalValue pause;
    if (stream_get(vm, value, "pipePause", &pause) && !mal_value_is_null(pause))
        stream_call_method(vm, value, "pipePause", nullptr, 0);
}

// The pipe selector and event table are public. Their getters can replace the listener, destination or emit.
static __attribute__((noinline)) void stream_flow_deliver_slow(MalVm *vm, MalValue receiver, StreamView *state,
    const MalValue *chunk, StreamFlowRoute *route, MalValue *live) {
    if (!stream_get(vm, state->value, "pipeOnData", live) || !stream_get(vm, receiver, "_events", live + 1)) return;
    if (!mal_value_is_null(live[0]) && !mal_value_is_undefined(live[1])) {
        if (!stream_get(vm, live[1], "data", live + 2)) return;
        if (live[0] == live[2]) {
            bool ordinary_emit = false;
            if (!stream_flow_destination(vm, state, live + 1, &ordinary_emit)) return;
            MalValue result;
            if (stream_pipe_write_idle(vm, live[1], chunk, true, &ordinary_emit, live + 2, route, &result)) {
                if (vm->completion.kind == MAL_COMPLETION_THROW) {
                    live[0] = vm->completion.value;
                    stream_clear_completion(vm);
                    stream_call_method(vm, live[1], "destroy", live, 1);
                } else if (result == MAL_VALUE_FALSE) stream_flow_pipe_pause(vm, state);
                return;
            }
        }
    }
    mal_node_events_emit_named(vm, receiver, "data", chunk);
}

static void stream_flow_deliver(MalVm *vm, MalValue receiver, StreamView *view, const MalValue *chunk,
    MalValue *listener, bool byte_flow, i32 known_bytes, StreamFlowRoute *route) {
    if (route->ready) {
        route->ready = false;
        if (route->side == nullptr) {
            MalValue listener = route->pins[STREAM_FLOW_LISTENER];
            if (route->leaf_entry != nullptr) {
                MalHostCallback probe = {.probe_only=true};
                MalValue result = route->leaf_entry(vm, receiver, chunk, 1, MAL_VALUE_UNDEFINED,
                    mal_value_to_function_object(listener)->creation_env, listener, &probe);
                if (!mal_value_is_empty(result)) {
                    route->ready = mal_value_is_nil(result);
                    if (!route->ready) mal_node_events_flow_listener_result(vm, receiver, chunk, result);
                    return;
                }
            }
            route->ready = mal_node_events_call_flow_listener(vm, receiver, chunk, listener, &route->leaf_entry);
            return;
        }
        MalValue result;
        if (route->middle_count != 0) {
            if (known_bytes > 0 ? stream_probe_transform_stage(vm, route, 0, *chunk, known_bytes)
                : stream_probe_transform_chunk(vm, route, 0, *chunk)) {
                if (__builtin_expect(mal_value_is_undefined(route->pins[STREAM_FLOW_MAPPED_OUTPUT]), 1)) {
                    route->ready = true;
                    return;
                }
                MalWritableState *first = (MalWritableState *) mal_value_to_heap(route->pins[STREAM_FLOW_MIDDLE]);
                result = stream_finish_mapped_output(vm, route);
                if (vm->completion.kind == MAL_COMPLETION_THROW)
                    stream_pipe_written(vm, mal_value_to_native_function_object(route->pins[STREAM_FLOW_LISTENER]), first->owner, result);
                else if (result == MAL_VALUE_FALSE) stream_flow_pipe_pause(vm, view);
                return;
            }
            route->transform_missed = true;
        } else if (stream_route_write(vm, route, chunk, known_bytes, &result)) {
            if (vm->completion.kind == MAL_COMPLETION_THROW)
                stream_pipe_written(vm, mal_value_to_native_function_object(route->pins[STREAM_FLOW_LISTENER]), route->pins[STREAM_FLOW_DESTINATION], result);
            else if (result == MAL_VALUE_FALSE) {
                if (byte_flow) stream_flow_pipe_pause(vm, view);
                else stream_pipe_pause(vm, mal_value_to_native_function_object(route->pins[STREAM_FLOW_LISTENER]));
            }
            return;
        }
    }
    stream_flow_forget_listener(route);
    MalStreamStateObject *state = view->native;
    if (byte_flow) {
        MalValue *data = state == nullptr ? nullptr : stream_state_data(state);
        if (data == nullptr || data[STREAM_READABLE_DATA_PIPE_ON_DATA] != STREAM_STATE_PROJECTION_BASE + STREAM_STATE_PIPE_ON_DATA) {
            stream_flow_deliver_slow(vm, receiver, view, chunk, route, listener);
            return;
        }
    }
    bool ordinary_emit;
    *listener = mal_node_events_flow_listener(vm, receiver, &ordinary_emit);
    if (!mal_value_is_callable(*listener)) {
        if (byte_flow) stream_flow_deliver_slow(vm, receiver, view, chunk, route, listener);
        else stream_deliver_chunk(vm, receiver, state, *chunk);
        return;
    }
    if (state != nullptr && *listener == state->pipe_on_data && (byte_flow || ordinary_emit)
#if MAL_REALMS
        && mal_vm_callee_realm(vm, *listener) == vm->current_realm
#endif
    ) {
        MalNativeFunctionObject *pipe = mal_value_to_native_function_object(*listener);
        MalValue dest = pipe->slots[STREAM_PIPE_DESTINATION];
        listener[1] = dest;
        if (byte_flow && !stream_flow_destination(vm, view, listener + 1, &ordinary_emit)) return;
        MalValue result;
        route->pins[STREAM_FLOW_LISTENER] = *listener;
        if (stream_pipe_write_idle(vm, listener[1], chunk, byte_flow, &ordinary_emit, listener + 2, route, &result)) {
            if (vm->completion.kind == MAL_COMPLETION_THROW) stream_pipe_written(vm, pipe, listener[1], result);
            else if (result == MAL_VALUE_FALSE) {
                if (byte_flow) stream_flow_pipe_pause(vm, view);
                else stream_pipe_pause(vm, pipe);
            }
            return;
        }
        if (ordinary_emit) {
            stream_pipe_write(vm, *listener, dest, *chunk, stream_peek_method(vm, dest, STREAM_LOAD_WRITE));
            return;
        }
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    if (ordinary_emit) {
        route->side = nullptr;
        route->pins[STREAM_FLOW_LISTENER] = *listener;
        route->ready = mal_node_events_call_flow_listener(vm, receiver, chunk, *listener, &route->leaf_entry);
    }
    else mal_node_events_emit_named(vm, receiver, "data", chunk);
}

static void stream_end_readable(MalVm *vm, MalValue receiver) {
    MalValue state = stream_own(vm, receiver, "_readableState");
    if (stream_truthy_own(vm, state, "endEmitted")) {
        return;
    }
    stream_set(vm, state, "endEmitted", mal_value_new_boolean(true));
    mal_node_events_emit_named(vm, receiver, "end", nullptr);
}

/*
 * Node 26's flowSync(): a flowing byte stream whose _read pushes one chunk per call
 * keeps that chunk off the buffer array until the loop delivers it, and the loop
 * skips the general read() bookkeeping. Each active loop has a frame on the native
 * stack. While `armed` (inside that loop's _read call) the stream's first byte push
 * parks in values[1]; state.length already counts a parked chunk.
 */
typedef struct StreamFlowFrame {
    struct StreamFlowFrame *previous;
    MalValue values[8]; // receiver, parked chunk, state, delivered chunk, listener, destination, writable state and _write
    bool armed;
    StreamView self;
    StreamView state;
} StreamFlowFrame;

static inline StreamFlowFrame *stream_current_flow(const MalVm *vm) {
    return vm->node_stream_caches == nullptr ? nullptr : vm->node_stream_caches->flow;
}

static StreamFlowFrame *stream_flow_frame(MalVm *vm, MalValue receiver) {
    for (StreamFlowFrame *frame = stream_current_flow(vm); frame != nullptr; frame = frame->previous) {
        if (frame->values[0] == receiver) return frame;
    }
    return nullptr;
}

static void stream_queue_unshift(MalVm *vm, MalValue state, MalValue chunk);

// Puts a parked chunk back at the head of the buffer before anything else reads it.
static void stream_flow_materialize(MalVm *vm, MalValue state) {
    StreamFlowFrame *frame = stream_current_flow(vm);
    while (frame != nullptr && frame->state.value != state) frame = frame->previous;
    if (frame == nullptr || mal_value_is_undefined(frame->values[1])) return;
    MalValue chunk = frame->values[1];
    frame->values[1] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &chunk, 1);
    stream_queue_unshift(vm, state, chunk);
    mal_gc_unroot(&root);
}

// Without a 'data' listener a flowing stream buffers, so that a listener or pipe attached
// before the next pull still gets the chunk.
static bool stream_delivers_directly(MalVm *vm, StreamView *view) {
    return stream_view_true(vm, view, STREAM_FIELD_FLOWING) && !stream_view_true(vm, view, STREAM_FIELD_SYNC)
        && (view->native == nullptr || stream_native_flag(view->native, STREAM_FLAG_DATA_LISTENING))
        && stream_view_i32(vm, view, STREAM_FIELD_LENGTH, 0) == 0;
}

static void stream_push_chunk(MalVm *vm, StreamView *self, StreamView *view, MalValue chunk, i32 added) {
    MalValue receiver = self->value;
    if (stream_delivers_directly(vm, view)) {
        stream_deliver_chunk(vm, receiver, view->native, chunk);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            stream_schedule_pull_from(vm, self, view, true);
        }
    } else {
        MalValue queue_value = stream_view_get(vm, view, STREAM_FIELD_BUFFER);
        MalRootSpan root;
        mal_gc_root(&root, &queue_value, 1);
        MalArrayObject *queue = mal_value_to_array_object(queue_value);
        mal_array_object_store(queue, mal_key_index(mal_array_object_length(queue)), chunk);
        i32 length = stream_view_i32(vm, view, STREAM_FIELD_LENGTH, 0);
        stream_view_set(
            vm, view, STREAM_FIELD_LENGTH,
            mal_value_from_i32(added > INT32_MAX - length ? INT32_MAX : length + added));
        mal_gc_unroot(&root);
        // A decoder may have replaced the receiver's state before it handed us the chunk.
        MalValue state = stream_view_get(vm, self, STREAM_FIELD_READABLE_STATE);
        StreamView current = state == view->value ? *view : stream_view(vm, state);
        if (stream_view_true(vm, view, STREAM_FIELD_NEED_READABLE)) stream_emit_readable_from(vm, receiver, &current);
        stream_maybe_read_more_from(vm, receiver, &current);
        if (vm->completion.kind != MAL_COMPLETION_THROW) stream_schedule_pull_from(vm, self, &current, false);
    }
}

// False for a detached or out-of-bounds view. Chunks are nearly always plain Buffers,
// whose fixed span needs no extent check.
static inline bool stream_chunk_span(const MalTypedArrayObject *array, MalTypedArraySpan *span) {
    return mal_typed_array_object_fixed_span(array, span) || mal_typed_array_object_span(array, span);
}

// A byte view other than a Buffer, which Node's _uint8ArrayToBuffer wraps before streams see it.
static inline bool stream_chunk_needs_buffer(MalValue chunk) {
    return mal_value_is_typed_array_object(chunk) ? !mal_value_to_typed_array_object(chunk)->is_buffer
                                                  : mal_value_is_data_view_object(chunk);
}

static inline usize stream_chunk_bytes(const MalTypedArrayObject *array) {
    MalTypedArraySpan span;
    return stream_chunk_span(array, &span) ? (usize) span.length * span.element_size : 0;
}

// A branded Buffer has byte-sized elements. A fixed backing can still detach between pushes.
static inline bool stream_buffer_length(const MalTypedArrayObject *buffer, u32 *length) {
    if (buffer->fixed_element_bounds && !buffer->buffer->detached) {
        *length = buffer->length;
        return true;
    }
    return mal_typed_array_object_extent(buffer, length);
}

// Node's canPushMore, push()'s result.
static bool stream_can_push_more(MalVm *vm, StreamView *state) {
    i32 length = stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0);
    return !stream_view_true(vm, state, STREAM_FIELD_ENDED)
        && (length < stream_view_i32(vm, state, STREAM_FIELD_HIGH_WATER_MARK, 16384) || length == 0);
}

// The flags with which a pushed byte chunk goes straight to the consumers, and their values.
#define STREAM_PUSH_FLOW_MASK                                                                                  \
    ((1ull << STREAM_FLAG_OBJECT_MODE) | (1ull << STREAM_FLAG_ENDED) | (1ull << STREAM_FLAG_DESTROYED)         \
     | (1ull << STREAM_FLAG_SYNC) | (1ull << STREAM_FLAG_HAS_FLOWING) | (1ull << STREAM_FLAG_FLOWING))
#define STREAM_PUSH_FLOW_FLAGS ((1ull << STREAM_FLAG_HAS_FLOWING) | (1ull << STREAM_FLAG_FLOWING))

static bool stream_buffer_append_reserved(MalArrayObject *buffer, MalValue chunk) {
    u32 end = buffer->length;
    if (buffer->dense_deopted || !buffer->object.extensible || buffer->object.is_prototype
        || !buffer->length_writable || !buffer->dense_elements_writable || !buffer->dense_elements_configurable
        || end != buffer->dense_count || end >= buffer->capacity || buffer->elements == nullptr) return false;
    mal_array_object_fresh_dense_append_reserved(buffer, chunk);
    return true;
}

// A synchronous push to an already scheduled flow needs no additional pull or readable tick.
static bool stream_push_object_buffered(MalStreamStateObject *state, MalValue chunk, MalValue *result, bool grow) {
    MalValue *data = stream_state_data(state);
    const u64 expected = STREAM_PUSH_FLOW_FLAGS | (1ull << STREAM_FLAG_OBJECT_MODE)
        | (1ull << STREAM_FLAG_SYNC) | (1ull << STREAM_FLAG_MAL_READ_SCHEDULED);
    const u64 mask = expected | (1ull << STREAM_FLAG_ENDED) | (1ull << STREAM_FLAG_DESTROYED)
        | (1ull << STREAM_FLAG_NEED_READABLE) | (1ull << STREAM_FLAG_READABLE_LISTENING);
    if (data == nullptr || state->writable || (state->flags & mask) != expected
        || mal_value_is_null(chunk) || mal_value_is_object(state->decoder) || !mal_value_is_nil(state->errored)) {
        return false;
    }
    MalValue length = data[STREAM_READABLE_DATA_LENGTH];
    MalValue queue = data[STREAM_READABLE_DATA_BUFFER];
    if (!mal_value_is_int32(length) || !mal_value_is_array_object(queue)) return false;
    i32 count = mal_value_to_i32(length);
    if (count < 0 || count == INT32_MAX) return false;
    MalArrayObject *buffer = mal_value_to_array_object(queue);
    if (!stream_buffer_append_reserved(buffer, chunk)) {
        if (!grow) return false;
        mal_array_object_store(buffer, mal_key_index(buffer->length), chunk);
    }
    state->flags &= ~((1ull << STREAM_FLAG_MAL_READING) | (1ull << STREAM_FLAG_READING));
    data[STREAM_READABLE_DATA_LENGTH] = mal_value_from_i32(count + 1);
    MalValue mark = data[STREAM_READABLE_DATA_HIGH_WATER_MARK];
    *result = mal_value_new_boolean(count + 1 < (mal_value_is_int32(mark) ? mal_value_to_i32(mark) : 16384));
    return true;
}

static MalValue stream_push_general(MalVm *vm, MalValue receiver, MalValue state, const MalValue *args, i32 argc);

// A nested source can share or replace _readableState while the producer is running.
static inline StreamFlowFrame *stream_armed_flow(MalVm *vm, MalValue state) {
    for (StreamFlowFrame *flow = stream_current_flow(vm); flow != nullptr; flow = flow->previous) {
        if (flow->armed && flow->state.value == state) return flow;
    }
    return nullptr;
}

static MalValue stream_push(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalValue state = stream_public_state(vm, receiver, false);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalStreamStateObject *native = stream_state_native(state);
    MalValue chunk = argc == 0 ? MAL_VALUE_UNDEFINED : args[0];
    StreamFlowFrame *flow = stream_armed_flow(vm, state);
    if (flow != nullptr) {
        u32 bytes;
        if (mal_value_is_undefined(flow->values[1]) && (argc < 2 || mal_value_is_nil(args[1]))
            && mal_value_is_typed_array_object(chunk) && mal_value_to_typed_array_object(chunk)->is_buffer
            && stream_buffer_length(mal_value_to_typed_array_object(chunk), &bytes) && bytes > 0 && bytes <= INT32_MAX) {
            flow->values[1] = chunk;
            MalValue *data = native != nullptr ? stream_state_data(native) : nullptr;
            if (data != nullptr) {
                stream_state_data_store(native, data, STREAM_READABLE_DATA_LENGTH, mal_value_from_i32((i32) bytes));
                native->flags &= ~((1ull << STREAM_FLAG_MAL_READING) | (1ull << STREAM_FLAG_READING));
                MalValue mark = data[STREAM_READABLE_DATA_HIGH_WATER_MARK];
                return mal_value_new_boolean((i32) bytes < (mal_value_is_int32(mark) ? mal_value_to_i32(mark) : 16384));
            }
            stream_view_set(vm, &flow->state, STREAM_FIELD_LENGTH, mal_value_from_i32((i32) bytes));
            stream_view_set(vm, &flow->state, STREAM_FIELD_MAL_READING, MAL_VALUE_FALSE);
            stream_view_set(vm, &flow->state, STREAM_FIELD_READING, MAL_VALUE_FALSE);
            return mal_value_new_boolean((i32) bytes < stream_view_i32(vm, &flow->state, STREAM_FIELD_HIGH_WATER_MARK, 16384));
        }
        flow->armed = false;
        if (!mal_value_is_undefined(flow->values[1])) {
            MalValue first = flow->values[1];
            flow->values[1] = MAL_VALUE_UNDEFINED;
            stream_view_set(vm, &flow->state, STREAM_FIELD_LENGTH, mal_value_from_i32(0));
            stream_push_general(vm, receiver, state, &first, 1);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
        }
    }
    MalValue result;
    if (native != nullptr && stream_push_object_buffered(native, chunk, &result, true)) return result;
    return stream_push_general(vm, receiver, state, args, argc);
}

/*
 * A flowing byte stream with an empty buffer can hand a normalized, non-empty
 * chunk straight to its consumers. False leaves the chunk to the general push.
 */
static bool stream_push_flowing_bytes(
    MalVm *vm, StreamView *self, StreamView *state, MalValue chunk, MalValue *result) {
    MalStreamStateObject *native = state->native;
    MalValue *data = stream_state_data(native);
    if (data == nullptr || native->writable || (native->flags & STREAM_PUSH_FLOW_MASK) != STREAM_PUSH_FLOW_FLAGS
        || !stream_native_flag(native, STREAM_FLAG_DATA_LISTENING)
        || mal_value_is_object(native->decoder) || data[STREAM_READABLE_DATA_LENGTH] != mal_value_from_i32(0)) {
        return false;
    }
    stream_native_set_flag(native, STREAM_FLAG_MAL_READING, false);
    stream_native_set_flag(native, STREAM_FLAG_READING, false);
    // Delivery runs JavaScript, which can replace the stream's state; the result reads this one.
    MalRootSpan root;
    mal_gc_root(&root, &state->value, 1);
    stream_deliver_chunk(vm, self->value, state->native, chunk);
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_schedule_pull_from(vm, self, state, true);
    *result = mal_value_new_boolean(stream_can_push_more(vm, state));
    mal_gc_unroot(&root);
    return true;
}

static bool stream_push_flowing(
    MalVm *vm, StreamView *self, StreamView *state, MalValue chunk, MalValue *result) {
    return mal_value_is_typed_array_object(chunk) && stream_chunk_bytes(mal_value_to_typed_array_object(chunk)) != 0
        && stream_push_flowing_bytes(vm, self, state, chunk, result);
}

// A Transform returning a Buffer may be paused by its downstream pipe. A paused
// push still publishes the chunk to the readable buffer before scheduling reads.
static bool stream_transform_push_buffer(MalVm *vm, MalValue stream, MalValue chunk, u32 bytes, bool allow_buffered, MalValue *more) {
    if (!mal_value_is_heap_type(stream, MAL_HEAP_OBJECT)) return false;
    MalObject *object = mal_value_to_object(stream);
    MalValue key = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_READABLE_STATE]);
    if (!mal_shape_slot_holds_data_key(object->shape, 1, key)) return false;
    MalValue state = mal_object_field_load_shaped(object, 1);
    MalStreamStateObject *native = stream_state_native(state);
    if (native == nullptr || native->writable || stream_armed_flow(vm, state) != nullptr) return false;
    StreamView self = {.value = stream};
    StreamView readable = {.value = state, .native = native};
    if (stream_push_flowing_bytes(vm, &self, &readable, chunk, more)) return true;
    MalValue *data = stream_state_data(native);
    if (!allow_buffered || data == nullptr || bytes == 0 || bytes > INT32_MAX || (native->flags & ((1ull << STREAM_FLAG_ENDED)
        | (1ull << STREAM_FLAG_DESTROYED) | (1ull << STREAM_FLAG_OBJECT_MODE) | (1ull << STREAM_FLAG_FLOWING)))
        || mal_value_is_object(native->decoder) || !mal_value_is_array_object(data[STREAM_READABLE_DATA_BUFFER])
        || !mal_value_is_int32(data[STREAM_READABLE_DATA_LENGTH]) || !mal_value_is_int32(data[STREAM_READABLE_DATA_HIGH_WATER_MARK]))
        return false;
    i32 before = mal_value_to_i32(data[STREAM_READABLE_DATA_LENGTH]);
    if (before < 0 || before > INT32_MAX - (i32) bytes
        || !stream_buffer_append_reserved(mal_value_to_array_object(data[STREAM_READABLE_DATA_BUFFER]), chunk)) return false;
    native->flags &= ~((1ull << STREAM_FLAG_MAL_READING) | (1ull << STREAM_FLAG_READING));
    i32 length = before + (i32) bytes;
    data[STREAM_READABLE_DATA_LENGTH] = mal_value_from_i32(length);
    if (stream_native_flag(native, STREAM_FLAG_NEED_READABLE)) stream_emit_readable_from(vm, stream, &readable);
    stream_maybe_read_more_from(vm, stream, &readable);
    *more = mal_value_new_boolean(length < mal_value_to_i32(data[STREAM_READABLE_DATA_HIGH_WATER_MARK]));
    return true;
}

static __attribute__((noinline)) MalValue stream_push_general(
    MalVm *vm, MalValue receiver, MalValue state, const MalValue *args, i32 argc) {
    if (!mal_value_is_object(state)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Readable method called on incompatible receiver");
        return MAL_VALUE_UNDEFINED;
    }
    StreamView self = stream_view(vm, receiver);
    StreamView state_view = stream_view(vm, state);
    MalValue chunk = argc > 0 ? args[0] : mal_value_new_undefined();
    if (stream_chunk_needs_buffer(chunk) && !stream_view_true(vm, &state_view, STREAM_FIELD_OBJECT_MODE)) {
        // Node's readableAddChunk hands consumers a Buffer over the view's memory.
        MalRootSpan root;
        mal_gc_root(&root, &state, 1);
        chunk = mal_node_buffer_fixed_view(vm, chunk);
        mal_gc_unroot(&root);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    }
    MalValue flowed;
    if (state_view.native != nullptr && argc > 0 && stream_push_flowing(vm, &self, &state_view, chunk, &flowed)) {
        return flowed;
    }
    // The decoder runs JavaScript; the state it started with stays the one pushed to.
    MalValue roots[] = {chunk, state, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    stream_view_set(vm, &state_view, STREAM_FIELD_MAL_READING, mal_value_new_boolean(false));
    stream_view_set(vm, &state_view, STREAM_FIELD_READING, mal_value_new_boolean(false));
    MalValue decoder = stream_view_get(vm, &state_view, STREAM_FIELD_DECODER);
    if (mal_value_is_object(decoder) && !stream_view_true(vm, &state_view, STREAM_FIELD_OBJECT_MODE)
        && !stream_view_true(vm, &state_view, STREAM_FIELD_ENDED)
        && !stream_view_true(vm, &state_view, STREAM_FIELD_DESTROYED)) {
        if (mal_value_is_null(roots[0])) {
            roots[2] = stream_decoder_call(vm, decoder, "end", mal_value_new_undefined());
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            if (mal_value_is_string(roots[2]) && mal_string_length(mal_value_to_string(roots[2])) > 0) {
                i32 added = stream_view_true(vm, &state_view, STREAM_FIELD_OBJECT_MODE) ? 1 : stream_chunk_length(roots[2]);
                stream_push_chunk(vm, &self, &state_view, roots[2], added);
                if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            }
        } else if (mal_value_is_typed_array_object(roots[0])) {
            roots[0] = stream_decoder_call(vm, decoder, "write", roots[0]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            if (!mal_value_is_string(roots[0])) roots[0] = mal_value_new_undefined();
        }
    }
    if (mal_value_is_null(roots[0])) {
        bool was_ended = stream_truthy_own(vm, state, "ended");
        stream_set(vm, state, "ended", mal_value_new_boolean(true));
        bool flowing = stream_truthy_own(vm, state, "flowing");
        bool sync = stream_truthy_own(vm, state, "sync");
        if (!was_ended && (flowing || stream_truthy_own(vm, state, "readableListening") || stream_truthy_own(vm, state, "needReadable"))) {
            if (sync) stream_emit_readable(vm, receiver);
            else {
                stream_set(vm, state, "needReadable", MAL_VALUE_FALSE);
                stream_set(vm, state, "emittedReadable", MAL_VALUE_TRUE);
                stream_emit_readable_now(vm, receiver);
            }
        }
        if (flowing && vm->completion.kind != MAL_COMPLETION_THROW) {
            if (sync) stream_schedule_pull(vm, receiver);
            else stream_start_pull(vm, receiver, false);
        }
        result = mal_value_new_boolean(false);
        goto done;
    }
    bool object_mode = stream_view_true(vm, &state_view, STREAM_FIELD_OBJECT_MODE);
    i32 added = 1;
    if (!object_mode) {
        if (mal_value_is_string(roots[0]) && !mal_value_is_object(decoder)) {
            roots[0] = mal_node_buffer_from_value(vm, roots[0], argc > 1 ? args[1] : mal_value_new_undefined());
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        }
        added = mal_value_is_undefined(roots[0]) ? 0 : stream_chunk_length(roots[0]);
        if (added == 0) {
            // readableAddChunk: an empty chunk only ends the pending read, even after EOF.
            // Reading on is maybeReadMore's job, or the pull's while the stream flows.
            stream_maybe_read_more(vm, receiver);
            if (vm->completion.kind != MAL_COMPLETION_THROW) stream_schedule_pull(vm, receiver);
            result = mal_value_new_boolean(stream_can_push_more(vm, &state_view));
            goto done;
        }
    }
    if (stream_view_true(vm, &state_view, STREAM_FIELD_ENDED) || stream_view_true(vm, &state_view, STREAM_FIELD_DESTROYED)) {
        result = mal_value_new_boolean(false);
        goto done;
    }
    stream_push_chunk(vm, &self, &state_view, roots[0], added);
    result = mal_value_new_boolean(stream_can_push_more(vm, &state_view));
done:
    mal_gc_unroot(&root);
    return result;
}

/* Puts a chunk back ahead of everything buffered. Unlike push() it passes the decoder by and
 * is allowed after the source ended, as long as 'end' has not been emitted. */
static __attribute__((cold, noinline)) MalValue stream_unshift(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalValue roots[] = {argc > 0 ? args[0] : MAL_VALUE_UNDEFINED, stream_public_state(vm, receiver, false)};
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (mal_value_is_null(roots[0])) return stream_push(vm, receiver, args, 1, new_target, callee);
    if (!mal_value_is_object(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Readable method called on incompatible receiver");
        return MAL_VALUE_UNDEFINED;
    }
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    StreamView self = stream_view(vm, receiver);
    StreamView state = stream_view(vm, roots[1]);
    MalValue result = MAL_VALUE_UNDEFINED;
    i32 added = 1;
    if (!stream_state_has(vm, roots[1], STREAM_FLAG_OBJECT_MODE)) {
        if (mal_value_is_string(roots[0])) {
            roots[0] = mal_node_buffer_from_value(vm, roots[0], argc > 1 ? args[1] : MAL_VALUE_UNDEFINED);
            // A stream that decodes holds strings.
            MalValue encoding = stream_own(vm, roots[1], "encoding");
            if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_string(encoding))
                roots[0] = stream_call_method(vm, roots[0], "toString", &encoding, 1).value;
        } else if (stream_chunk_needs_buffer(roots[0])) {
            roots[0] = mal_node_buffer_fixed_view(vm, roots[0]);
        } else if (!mal_value_is_undefined(roots[0]) && !mal_value_is_typed_array_object(roots[0])) {
            mal_node_throw_invalid_arg_type(
                vm, "chunk", "of type string or an instance of Buffer, TypedArray, or DataView", roots[0]);
            roots[0] = vm->completion.value;
            stream_clear_completion(vm);
            stream_error_or_destroy(vm, receiver, roots[0]);
            result = MAL_VALUE_FALSE;
            goto done;
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        added = mal_value_is_undefined(roots[0]) ? 0 : stream_chunk_length(roots[0]);
    }
    if (added > 0 && stream_state_has(vm, roots[1], STREAM_FLAG_END_EMITTED)) {
        stream_error_or_destroy(vm, receiver, mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "stream.unshift() after end event", "ERR_STREAM_UNSHIFT_AFTER_END_EVENT"));
    } else if (added > 0 && (stream_state_has(vm, roots[1], STREAM_FLAG_DESTROYED)
                   || mal_value_is_truthy(stream_own(vm, roots[1], "errored")))) {
        result = MAL_VALUE_FALSE;
        goto done;
    } else if (added > 0) {
        stream_flow_materialize(vm, roots[1]);
        i32 length = stream_view_i32(vm, &state, STREAM_FIELD_LENGTH, 0);
        bool direct = stream_delivers_directly(vm, &state);
        if (direct) {
            stream_deliver_chunk(vm, receiver, state.native, roots[0]);
        } else {
            stream_queue_unshift(vm, roots[1], roots[0]);
            stream_view_set(vm, &state, STREAM_FIELD_LENGTH,
                mal_value_from_i32(added > INT32_MAX - length ? INT32_MAX : length + added));
            if (stream_state_has(vm, roots[1], STREAM_FLAG_NEED_READABLE)) stream_emit_readable_from(vm, receiver, &state);
            stream_maybe_read_more_from(vm, receiver, &state);
        }
        if (vm->completion.kind != MAL_COMPLETION_THROW) stream_schedule_pull_from(vm, &self, &state, direct);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) result = mal_value_new_boolean(stream_can_push_more(vm, &state));
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_pause(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    StreamView state = stream_view(vm, stream_public_state(vm, receiver, false));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (!mal_value_is_object(state.value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Readable method called on incompatible receiver");
        return MAL_VALUE_UNDEFINED;
    }
    if (stream_view_true(vm, &state, STREAM_FIELD_DESTROYED)) return receiver;
    if (stream_view_get(vm, &state, STREAM_FIELD_FLOWING) == MAL_VALUE_FALSE) {
        stream_view_set(vm, &state, STREAM_FIELD_PAUSED, MAL_VALUE_TRUE);
        return receiver;
    }
    // A pause listener may resume or replace the state before pause records the explicit request.
    MalRootSpan root;
    mal_gc_root(&root, &state.value, 1);
    stream_view_set(vm, &state, STREAM_FIELD_FLOWING, MAL_VALUE_FALSE);
    mal_node_events_emit_named(vm, receiver, "pause", nullptr);
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_view_set(vm, &state, STREAM_FIELD_PAUSED, MAL_VALUE_TRUE);
    mal_gc_unroot(&root);
    return receiver;
}

static MalValue stream_resume(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    StreamView self = stream_view(vm, receiver);
    StreamView state = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
    if (!mal_value_is_object(state.value)) {
        stream_require_readable(vm, receiver);
        return MAL_VALUE_UNDEFINED;
    }
    stream_resume_core(vm, receiver, &state);
    return receiver;
}

static MalValue stream_is_paused(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    StreamView state = stream_view(vm, stream_public_state(vm, receiver, false));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (!mal_value_is_object(state.value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Readable method called on incompatible receiver");
        return MAL_VALUE_UNDEFINED;
    }
    return mal_value_new_boolean(stream_view_true(vm, &state, STREAM_FIELD_PAUSED)
        || stream_view_get(vm, &state, STREAM_FIELD_FLOWING) == MAL_VALUE_FALSE);
}

static MalValue stream_set_encoding(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    stream_require_readable(vm, receiver);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    if (stream_current_flow(vm) != nullptr) stream_flow_materialize(vm, stream_public_state(vm, receiver, false));
    MalValue encoding = argc > 0 ? args[0] : mal_value_new_undefined();
    MalString *string;
    if (!mal_vm_to_string(vm, encoding, &string)) {
        return mal_value_new_undefined();
    }
    MalValue roots[] = {
        receiver, mal_value_from_string(string), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = stream_new_decoder(vm, roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    roots[3] = stream_own(vm, roots[0], "_readableState");
    MalValue normalized = stream_own(vm, roots[2], "encoding");
    stream_set(vm, roots[3], "encoding", mal_value_is_string(normalized) ? normalized : roots[1]);
    stream_set(vm, roots[3], "decoder", roots[2]);
    // Node re-decodes buffered Buffers into one string chunk.
    roots[4] = stream_own(vm, roots[3], "buffer");
    if (mal_value_is_array_object(roots[4])) {
        MalArrayObject *queue = mal_value_to_array_object(roots[4]);
        MalValue index_value = stream_own(vm, roots[3], "bufferIndex");
        u32 index = mal_value_is_int32(index_value) && mal_value_to_i32(index_value) > 0
            ? (u32) mal_value_to_i32(index_value) : 0;
        MalTextBuffer text = {0};
        bool any = false;
        for (u32 i = index; i < mal_array_object_length(queue); i++) {
            MalValue chunk = stream_array_at(queue, i);
            MalValue decoded = mal_value_is_typed_array_object(chunk)
                ? stream_decoder_call(vm, roots[2], "write", chunk) : chunk;
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            if (mal_value_is_string(decoded)) mal_text_buffer_append_string(&text, mal_value_to_string(decoded));
            any = true;
        }
        if (any && vm->completion.kind != MAL_COMPLETION_THROW) {
            MalValue joined = mal_value_from_string(mal_text_buffer_finish(&vm->heap, &text));
            MalRootSpan joined_root;
            mal_gc_root(&joined_root, &joined, 1);
            roots[4] = stream_new_array(vm);
            mal_array_object_store(mal_value_to_array_object(roots[4]), mal_key_index(0), joined);
            stream_set(vm, roots[3], "buffer", roots[4]);
            stream_set(vm, roots[3], "bufferIndex", mal_value_from_i32(0));
            mal_gc_unroot(&joined_root);
        } else {
            mal_text_buffer_dispose(&text);
        }
    }
    mal_gc_unroot(&root);
    return receiver;
}

enum { STREAM_LISTENER_ONCE = 1, STREAM_LISTENER_PREPEND = 2 };

static MalValue stream_on(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue added;
    if (function->slot_count == 0) {
        added = mal_node_events_on(vm, receiver, args, argc, new_target, callee);
    } else {
        MalValue base = function->slots[0];
        if (!mal_node_events_call_listener_method(vm, base, receiver, args, argc, &added))
            added = mal_vm_call_value(vm, base, receiver, args, argc).value;
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW || argc == 0 || !mal_value_is_string(args[0])) {
        return added;
    }
    // Only 'data' and 'readable' listeners touch the read state, so every other event
    // returns before looking the state up.
    MalString *event = mal_value_to_string(args[0]);
    bool data = mal_string_equals(event, vm->hot_intrinsic_keys[MAL_HOT_KEY_DATA]);
    if (!data && !mal_string_equals(event, vm->hot_intrinsic_keys[MAL_HOT_KEY_READABLE])) {
        return added;
    }
    StreamView self = stream_view(vm, receiver);
    MalValue state = stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE);
    if (!mal_value_is_object(state)) return added;
    u32 method_flags = function->slot_count > 1 ? (u32) mal_value_to_i32(function->slots[1]) : 0;
    if (data) {
        StreamView view = stream_view(vm, state);
        if (view.native != nullptr && !view.native->writable && !(method_flags & STREAM_LISTENER_PREPEND))
            stream_native_set_flag(view.native, STREAM_FLAG_DATA_LISTENING, true);
        if (stream_view_get(vm, &view, STREAM_FIELD_FLOWING) != mal_value_new_boolean(false)) {
            stream_resume_current(vm, receiver, &view);
        }
        return added;
    }
    if (stream_truthy_own(vm, state, "endEmitted")) return added;
    if (method_flags & STREAM_LISTENER_ONCE) {
        stream_set(vm, state, "readableOnce", mal_value_new_boolean(true));
    }
    if (stream_truthy_own(vm, state, "readableListening")) return added;
    stream_set(vm, state, "readableListening", mal_value_new_boolean(true));
    stream_set(vm, state, "needReadable", mal_value_new_boolean(true));
    stream_set(vm, state, "flowing", mal_value_new_boolean(false));
    stream_set(vm, state, "emittedReadable", mal_value_new_boolean(false));
    if (stream_i32_own(vm, state, "length", 0) > 0) {
        stream_emit_readable(vm, receiver);
    } else if (!stream_truthy_own(vm, state, "_malReading")) {
        // nReadingNextTick: one read(0) on the next tick.
        stream_enqueue_receiver_task(vm, STREAM_TASK_READ_ZERO, receiver);
    }
    return added;
}

static inline __attribute__((always_inline)) MalValue stream_remove_captured_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    if (function->slot_count == 0) {
        return mal_node_events_remove_listener(vm, receiver, args, argc, new_target, callee);
    }
    MalValue base = function->slots[0];
    MalValue removed;
    if (mal_node_events_call_listener_method(vm, base, receiver, args, argc, &removed)) return removed;
    return mal_vm_call_value(vm, base, receiver, args, argc).value;
}

static __attribute__((noinline)) MalValue stream_remove_data_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalValue event = args[0];
    // A removeListener hook can replace the read state or the live listenerCount method.
    MalValue original = stream_public_state(vm, receiver, false);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, &original, 1);
    MalValue removed = stream_remove_captured_listener(vm, receiver, args, argc, new_target, callee);
    MalStreamStateObject *state = stream_state_native(original);
    if (vm->completion.kind != MAL_COMPLETION_THROW && state != nullptr && !state->writable) {
        MalValue method;
        if (stream_get(vm, receiver, "listenerCount", &method)) {
            MalValue count;
            if (!mal_node_events_call_listener_method(vm, method, receiver, &event, 1, &count))
                count = mal_vm_call_value(vm, method, receiver, &event, 1).value;
            if (vm->completion.kind != MAL_COMPLETION_THROW && mal_ops_is_number(count) && mal_ops_number_as_f64(count) == 0)
                stream_native_set_flag(state, STREAM_FLAG_DATA_LISTENING, false);
        }
    }
    mal_gc_unroot(&root);
    return removed;
}

static __attribute__((noinline)) MalValue stream_remove_readable_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalValue removed = stream_remove_captured_listener(vm, receiver, args, argc, new_target, callee);
    if (vm->completion.kind != MAL_COMPLETION_THROW && stream_is_readable(vm, receiver)) {
        stream_schedule_readable_listening_update(vm, receiver);
    }
    return removed;
}

static MalValue stream_remove_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    bool all = function->slot_count > 1 && mal_value_to_boolean(function->slots[1]);
    MalValue event = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    if (mal_value_is_string(event)) {
        const MalString *name = mal_value_to_string(event);
        if (!all && mal_string_equals_constant(name, vm->hot_intrinsic_keys[MAL_HOT_KEY_DATA], 4)) {
            return stream_remove_data_listener(vm, receiver, args, argc, new_target, callee);
        }
        if (mal_string_equals_constant(name, vm->hot_intrinsic_keys[MAL_HOT_KEY_READABLE], 8)) {
            return stream_remove_readable_listener(vm, receiver, args, argc, new_target, callee);
        }
    } else if (all && mal_value_is_undefined(event)) {
        return stream_remove_readable_listener(vm, receiver, args, argc, new_target, callee);
    }
    return stream_remove_captured_listener(vm, receiver, args, argc, new_target, callee);
}

static void stream_pipe_prepend_error(MalVm *vm, MalValue destination, MalValue listener) {
    MalValue event = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "error"));
    MalValue roots[] = {destination, listener, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!stream_get(vm, destination, "prependListener", &roots[2])) goto done;
    if (mal_value_is_callable(roots[2])) {
        MalValue args[] = {event, listener};
        mal_vm_call_value(vm, roots[2], destination, args, countof(args));
        goto done;
    }
    // Older stream-like destinations expose on() but no prependListener().
    if (!stream_get(vm, destination, "_events", &roots[2])) goto done;
    if (mal_value_is_object(roots[2]) && !stream_get(vm, roots[2], "error", &roots[3])) goto done;
    if (!mal_value_is_truthy(roots[3])) {
        stream_pipe_listener(vm, destination, "on", "error", listener);
    } else if (mal_value_is_array_object(roots[3])) {
        stream_call_method(vm, roots[3], "unshift", &roots[1], 1);
    } else {
        roots[4] = stream_new_array(vm);
        stream_array_push(roots[4], listener);
        stream_array_push(roots[4], roots[3]);
        stream_set(vm, roots[2], "error", roots[4]);
    }
done:
    mal_gc_unroot(&root);
}

static MalValue stream_pipe(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    stream_require_readable(vm, receiver);
    MalValue destination = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_object(destination)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                               "The pipe destination must be an object");
        }
        return MAL_VALUE_UNDEFINED;
    }
    MalValue roots[] = {
        receiver, destination, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        argc > 1 ? args[1] : MAL_VALUE_UNDEFINED,
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue end_option = stream_option(vm, roots[4], "end");
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = stream_pipes(vm, receiver);
    if (!mal_value_is_array_object(roots[2])) {
        roots[2] = stream_new_array(vm);
        stream_set(vm, stream_own(vm, receiver, "_readableState"), "pipes", roots[2]);
    }
    stream_array_push(roots[2], destination);
    u32 pipe_count = mal_array_object_length(mal_value_to_array_object(roots[2]));
    roots[2] = stream_pipe_sources(vm, destination);
    if (!mal_value_is_array_object(roots[2])) {
        roots[2] = stream_new_array(vm);
        MalStreamStateObject *destination_state = stream_state_native(stream_own(vm, destination, "_writableState"));
        if (destination_state != nullptr && destination_state->writable) {
            stream_state_store(destination_state, &((MalWritableState *) destination_state)->pipe_sources, roots[2]);
        }
        else stream_set(vm, destination, "_malPipeSources", roots[2]);
    }
    stream_array_push(roots[2], receiver);
    MalValue slots[STREAM_PIPE_SLOTS] = {receiver, destination, mal_value_new_boolean(false)};
    for (i32 i = STREAM_PIPE_DRAIN; i < STREAM_PIPE_SLOTS; i++) slots[i] = MAL_VALUE_UNDEFINED;
    roots[3] = stream_slot_function(vm, "ondata", 1, stream_pipe_on_data, slots, countof(slots));
    MalNativeFunctionObject *pipe = mal_value_to_native_function_object(roots[3]);
    MalStreamStateObject *state = stream_readable_native(vm, receiver);
    if (state != nullptr) {
        stream_state_store(state, &state->pipe_on_data, pipe_count == 1 ? roots[3] : MAL_VALUE_UNDEFINED);
        if (pipe_count == 2) stream_multiple_drain_writers(vm, (MalReadableState *) state);
    }
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    bool end = end_option != mal_value_new_boolean(false)
        && destination != stream_own(vm, process, "stdout") && destination != stream_own(vm, process, "stderr");
    MalValue end_listener = stream_slot_function(vm, end ? "onend" : "unpipe", 0,
        end ? stream_pipe_on_end : stream_pipe_unpipe, roots + 3, 1);
    mal_native_function_object_set_slot(pipe, STREAM_PIPE_END, end_listener);
    if (stream_truthy_own(vm, stream_own(vm, receiver, "_readableState"), "endEmitted")) {
        mal_vm_enqueue_next_tick(vm, end_listener);
    } else {
        stream_pipe_listener(vm, receiver, "once", "end", end_listener);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }

    MalValue unpipe = stream_slot_function(vm, "onunpipe", 2, stream_pipe_on_unpipe, roots + 3, 1);
    mal_native_function_object_set_slot(pipe, STREAM_PIPE_UNPIPE, unpipe);
    stream_pipe_listener(vm, destination, "on", "unpipe", unpipe);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    stream_pipe_listener(vm, receiver, "on", "data", roots[3]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalValue error = stream_slot_function(vm, "onerror", 1, stream_pipe_on_error, roots + 3, 1);
    mal_native_function_object_set_slot(pipe, STREAM_PIPE_ERROR, error);
    stream_pipe_prepend_error(vm, destination, error);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;

    MalValue close_slots[] = {roots[3], mal_value_new_boolean(true)};
    MalValue close = stream_slot_function(vm, "onclose", 0, stream_pipe_on_close_or_finish, close_slots, countof(close_slots));
    mal_native_function_object_set_slot(pipe, STREAM_PIPE_CLOSE, close);
    stream_pipe_listener(vm, destination, "once", "close", close);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    close_slots[1] = mal_value_new_boolean(false);
    MalValue finish = stream_slot_function(vm, "onfinish", 0, stream_pipe_on_close_or_finish, close_slots, countof(close_slots));
    mal_native_function_object_set_slot(pipe, STREAM_PIPE_FINISH, finish);
    stream_pipe_listener(vm, destination, "once", "finish", finish);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    mal_node_events_emit_named(vm, destination, "pipe", roots);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;

    MalValue need_drain;
    if (stream_get(vm, destination, "writableNeedDrain", &need_drain)) {
        if (need_drain == mal_value_new_boolean(true)) stream_pipe_pause(vm, pipe);
        else if (!stream_truthy_own(vm, stream_own(vm, receiver, "_readableState"), "flowing")) {
            stream_resume_current(vm, receiver, nullptr);
        }
    }
done:
    mal_gc_unroot(&root);
    return destination;
}

static void stream_emit_unpipe(MalVm *vm, MalValue destination, MalValue source) {
    MalValue roots[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "unpipe")),
        source, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, destination,
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    stream_set(vm, roots[2], "hasUnpiped", mal_value_new_boolean(false));
    if (stream_get(vm, destination, "emit", &roots[3])) {
        mal_vm_call_value(vm, roots[3], destination, roots, 3);
    }
    mal_gc_unroot(&root);
}

static MalValue stream_unpipe(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    stream_require_readable(vm, receiver);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;

    MalValue pipes = stream_pipes(vm, receiver);
    if (!mal_value_is_array_object(pipes)) return receiver;
    MalArrayObject *array = mal_value_to_array_object(pipes);
    u32 count = mal_array_object_length(array);
    if (count == 0) return receiver;
    MalValue destination = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    MalValue roots[] = {receiver, pipes, destination};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalStreamStateObject *state = stream_readable_native(vm, receiver);
    if (!mal_value_is_truthy(destination)) {
        if (state != nullptr) stream_state_store(state, &state->pipe_on_data, MAL_VALUE_UNDEFINED);
        stream_set(vm, stream_own(vm, receiver, "_readableState"), "pipes", stream_new_array(vm));
        stream_call_method(vm, receiver, "pause", nullptr, 0);
        for (u32 i = 0; i < count && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
            stream_emit_unpipe(vm, stream_array_at(array, i), receiver);
        }
    } else {
        i32 index = stream_array_index(pipes, destination, 1);
        if (index >= 0) {
            if (state != nullptr) stream_state_store(state, &state->pipe_on_data, MAL_VALUE_UNDEFINED);
            stream_array_remove(pipes, (u32) index, 1);
            if (count == 1) stream_call_method(vm, receiver, "pause", nullptr, 0);
            if (vm->completion.kind != MAL_COMPLETION_THROW) stream_emit_unpipe(vm, destination, receiver);
        }
    }
    mal_gc_unroot(&root);
    return receiver;
}

void mal_node_stream_record_error(MalVm *vm, MalValue stream, MalValue error) {
    if (!mal_value_is_truthy(error) || mal_value_is_truthy(stream_error_of(vm, stream))) return;
    stream_set_error(vm, stream, error);
    MalValue readable = stream_own(vm, stream, "_readableState");
    MalValue writable = stream_own(vm, stream, "_writableState");
    if (mal_value_is_object(readable)) stream_set(vm, readable, "errored", error);
    if (mal_value_is_object(writable)) stream_set(vm, writable, "errored", error);
}

void mal_node_stream_destroy_complete(MalVm *vm, MalValue stream, MalValue error) {
    MalValue roots[] = {stream, error};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_node_stream_record_error(vm, stream, error);
    stream_set(vm, stream, "closed", mal_value_new_boolean(true));
    stream_enqueue_task(vm, STREAM_TASK_DESTROY_EVENTS, stream, mal_value_new_undefined(), error);
    mal_gc_unroot(&root);
}

// Node's emitErrorNT: a stream emits 'error' once, whichever side reports it.
static void stream_emit_error_once(MalVm *vm, MalValue stream, MalValue error) {
    MalValue readable = stream_own(vm, stream, "_readableState");
    MalValue writable = stream_own(vm, stream, "_writableState");
    if (stream_truthy_own(vm, readable, "errorEmitted") || stream_truthy_own(vm, writable, "errorEmitted")) return;
    if (mal_value_is_object(readable)) stream_set(vm, readable, "errorEmitted", mal_value_new_boolean(true));
    if (mal_value_is_object(writable)) stream_set(vm, writable, "errorEmitted", mal_value_new_boolean(true));
    mal_node_events_emit_named(vm, stream, "error", &error);
}

// Node's errorOrDestroy for an error raised during a call: a destroyed stream ignores it,
// autoDestroy destroys with it, and otherwise the states record it before 'error' follows
// on the next tick.
static void stream_error_or_destroy(MalVm *vm, MalValue stream, MalValue error) {
    if (stream_is_destroyed(vm, stream)) return;
    if (!stream_option_off(vm, stream, STREAM_FLAG_MAL_NO_AUTO_DESTROY)) {
        stream_call_method(vm, stream, "destroy", &error, 1);
        return;
    }
    mal_node_stream_record_error(vm, stream, error);
    stream_enqueue_task(vm, STREAM_TASK_EMIT_ERROR, stream, mal_value_new_undefined(), error);
}

static void stream_emit_destroy_events(MalVm *vm, MalValue stream, MalValue error) {
    MalValue readable = stream_own(vm, stream, "_readableState");
    MalValue writable = stream_own(vm, stream, "_writableState");
    if (mal_value_is_truthy(error)) stream_emit_error_once(vm, stream, error);
    if (vm->completion.kind == MAL_COMPLETION_THROW || stream_close_emitted(vm, stream)) return;
    if (!mal_value_is_object(readable) && !mal_value_is_object(writable)) {
        stream_set(vm, stream, "_malCloseEmitted", mal_value_new_boolean(true));
    }
    if (mal_value_is_object(readable)) stream_set(vm, readable, "closeEmitted", mal_value_new_boolean(true));
    if (mal_value_is_object(writable)) stream_set(vm, writable, "closeEmitted", mal_value_new_boolean(true));
    if (!stream_option_off(vm, stream, STREAM_FLAG_MAL_NO_EMIT_CLOSE)) mal_node_events_emit_named(vm, stream, "close", nullptr);
}

static MalValue stream_destroy_done(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    if (mal_value_is_truthy(mal_native_function_object_get_slot(function, 1))) return mal_value_new_undefined();
    mal_native_function_object_set_slot(function, 1, mal_value_new_boolean(true));
    mal_node_stream_destroy_complete(vm, mal_native_function_object_get_slot(function, 0),
        argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static void stream_invoke_destroy(MalVm *vm, MalValue receiver, MalValue error) {
    MalValue roots[4] = {receiver, error,
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!stream_get(vm, roots[0], "_destroy", &roots[3])) goto finished;
    if (mal_value_is_callable(roots[3])) {
        MalValue done_slots[] = {roots[0], mal_value_new_boolean(false)};
        roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "destroyDone"), 1, stream_destroy_done, done_slots, countof(done_slots)));
        MalValue destroy_args[] = {mal_value_is_truthy(roots[1]) ? roots[1] : mal_value_new_null(), roots[2]};
        MalCompletion completion = mal_vm_call_value(vm, roots[3], roots[0], destroy_args, 2);
        if (completion.kind == MAL_COMPLETION_THROW) {
            roots[1] = completion.value;
            stream_clear_completion(vm);
            mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), roots + 1, 1);
        }
    } else mal_node_stream_destroy_complete(vm, roots[0], roots[1]);
finished:
    mal_gc_unroot(&root);
}

static MalValue stream_constructor_slot(MalVm *vm, i32 slot) {
    MalValue constructor = vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR];
    return mal_value_is_native_function_object(constructor)
        ? mal_native_function_object_get_slot(mal_value_to_native_function_object(constructor), slot)
        : MAL_VALUE_UNDEFINED;
}

static MalValue stream_aggregate_errors(MalVm *vm, MalValue inner, MalValue outer);

static MalValue stream_destroy_after_construct(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue error = stream_error_of(vm, receiver);
    if (argc > 0) error = stream_aggregate_errors(vm, args[0], error);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    stream_invoke_destroy(vm, receiver, error);
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    if (!mal_value_is_object(receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Stream.destroy called on incompatible receiver");
        return MAL_VALUE_UNDEFINED;
    }
    if (stream_is_destroyed(vm, receiver)) return receiver;
    MalValue error = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    MalValue readable_state = stream_own(vm, receiver, "_readableState");
    MalValue writable_state = stream_own(vm, receiver, "_writableState");
    if (!mal_value_is_object(readable_state) && !mal_value_is_object(writable_state)) {
        stream_set(vm, receiver, "destroyed", mal_value_new_boolean(true));
        stream_set(vm, receiver, "readable", mal_value_new_boolean(false));
        stream_set(vm, receiver, "writable", mal_value_new_boolean(false));
    }
    mal_node_stream_record_error(vm, receiver, error);
    if (mal_value_is_object(readable_state)) stream_set(vm, readable_state, "destroyed", mal_value_new_boolean(true));
    if (mal_value_is_object(writable_state)) stream_set(vm, writable_state, "destroyed", mal_value_new_boolean(true));
    if (stream_state_has(vm, readable_state, STREAM_FLAG_MAL_CONSTRUCTING)
        || stream_state_has(vm, writable_state, STREAM_FLAG_MAL_CONSTRUCTING)) {
        MalValue listener[] = {stream_constructor_slot(vm, STREAM_CTOR_DESTROY_EVENT),
            stream_function(vm, "onDestroy", 1, stream_destroy_after_construct)};
        stream_call_method(vm, receiver, "once", listener, countof(listener));
    } else {
        stream_invoke_destroy(vm, receiver, error);
    }
    return receiver;
}

static void stream_call_callback(
    MalVm *vm, MalValue callback, MalValue argument, bool has_argument) {
    if (!mal_value_is_callable(callback)) {
        return;
    }
    mal_vm_call_value(vm, callback, mal_value_new_undefined(),
                      has_argument ? &argument : nullptr, has_argument ? 1 : 0);
}

static void stream_clear_completion(MalVm *vm) {
    vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_NORMAL,
        .value = mal_value_new_undefined(),
    };
}

static i32 stream_i32_own(
    MalVm *vm, MalValue receiver, const char *name, i32 fallback) {
    MalValue value = stream_own(vm, receiver, name);
    return mal_value_is_int32(value) ? mal_value_to_i32(value) : fallback;
}

#define STREAM_BUFFER_COMPACT_AFTER 1024

static u32 stream_queue_start(MalVm *vm, StreamView *state);

// flowSync()'s kFastFlowBlock: any of these leaves the chunk to read().
static bool stream_flow_blocked(MalVm *vm, StreamView *state) {
    MalStreamStateObject *native = state->native;
    if (native != nullptr) {
        u64 mask = STREAM_PUSH_FLOW_MASK | (1ull << STREAM_FLAG_MAL_READING) | (1ull << STREAM_FLAG_MAL_CONSTRUCTING);
        return (native->flags & mask) != STREAM_PUSH_FLOW_FLAGS || mal_value_is_object(native->decoder)
            || mal_value_is_object(native->stream_error);
    }
    return !stream_view_true(vm, state, STREAM_FIELD_FLOWING) || stream_view_true(vm, state, STREAM_FIELD_OBJECT_MODE)
        || mal_value_is_object(stream_view_get(vm, state, STREAM_FIELD_DECODER))
        || stream_view_true(vm, state, STREAM_FIELD_ENDED) || stream_view_true(vm, state, STREAM_FIELD_SYNC)
        || stream_view_true(vm, state, STREAM_FIELD_DESTROYED) || stream_view_true(vm, state, STREAM_FIELD_MAL_READING)
        || stream_view_true(vm, state, STREAM_FIELD_MAL_CONSTRUCTING)
        || mal_value_is_object(stream_view_get(vm, state, STREAM_FIELD_MAL_STREAM_ERROR));
}

/*
 * A synchronous flow can move an unbounded stream through one receiver job, whose
 * collection suppression would keep every chunk alive until the job returns. Between
 * chunks no native temporaries are live and each frame from that job down roots its
 * values, so the loop lifts the job's contribution while a requested collection runs.
 * Under any other unrooted native the count stays above zero and nothing is collected.
 * An ended stream produces nothing more, and push(null) enters from frames this does
 * not vouch for, so it skips the poll. Returns whether the isolate is terminating.
 */
static bool stream_flow_safepoint(MalVm *vm, MalValue state) {
    if (!mal_gc_poll_requested_in(vm->isolate) || stream_truthy_own(vm, state, "ended")) return false;
    mal_gc_native_rooted_begin(vm);
    mal_gc_safepoint(vm);
    mal_gc_native_rooted_end(vm);
    return mal_gc_poll_termination(vm);
}

typedef struct {
    MalHostCallback scope;
    MalValue receiver;
    MalStreamStateObject *state;
    StreamFlowFrame *frame;
} StreamPullCall;

static MalValue stream_try_pull_push(MalHostCallback *scope, MalVm *vm, MalValue callee, MalValue receiver,
    const MalValue *args, i32 argc) {
    StreamPullCall *pull = (StreamPullCall *) scope;
    if (receiver != pull->receiver || argc != 1 || !stream_is_native(vm, callee, stream_push)) return MAL_VALUE_EMPTY;
    if (pull->frame == nullptr) {
        MalValue result;
        return stream_push_object_buffered(pull->state, args[0], &result, false) ? result : MAL_VALUE_EMPTY;
    }
    MalValue chunk = args[0];
    MalValue *data = stream_state_data(pull->state);
    u32 bytes;
    if (!pull->frame->armed || !mal_value_is_undefined(pull->frame->values[1]) || data == nullptr
        || !mal_value_is_int32(data[STREAM_READABLE_DATA_LENGTH]) || !mal_value_is_int32(data[STREAM_READABLE_DATA_HIGH_WATER_MARK])
        || !mal_value_is_typed_array_object(chunk) || !mal_value_to_typed_array_object(chunk)->is_buffer
        || !stream_buffer_length(mal_value_to_typed_array_object(chunk), &bytes) || bytes == 0 || bytes > INT32_MAX)
        return MAL_VALUE_EMPTY;
    pull->frame->values[1] = chunk;
    data[STREAM_READABLE_DATA_LENGTH] = mal_value_from_i32((i32) bytes);
    pull->state->flags &= ~((1ull << STREAM_FLAG_READING) | (1ull << STREAM_FLAG_MAL_READING));
    return mal_value_new_boolean((i32) bytes < mal_value_to_i32(data[STREAM_READABLE_DATA_HIGH_WATER_MARK]));
}

static __attribute__((noinline)) bool stream_prepare_flow_read(
    MalVm *vm, StreamFlowFrame *frame, MalValue *size) {
    if (stream_flow_blocked(vm, &frame->state)
        || !stream_view_load(vm, &frame->self, STREAM_FIELD_READ_IMPL, STREAM_LOAD_READ, &frame->values[4])
        || !mal_value_is_callable(frame->values[4])) return false;
    frame->values[3] = frame->values[1];
    frame->values[1] = MAL_VALUE_UNDEFINED;
    stream_view_set(vm, &frame->state, STREAM_FIELD_LENGTH, mal_value_from_i32(0));
    stream_view_set(vm, &frame->state, STREAM_FIELD_MAL_READING, MAL_VALUE_TRUE);
    stream_view_set(vm, &frame->state, STREAM_FIELD_READING, MAL_VALUE_TRUE);
    stream_view_set(vm, &frame->state, STREAM_FIELD_SYNC, MAL_VALUE_TRUE);
    *size = stream_view_get(vm, &frame->state, STREAM_FIELD_HIGH_WATER_MARK);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

/*
 * The flowing loop of Node 26's flowSync(), entered after read(0) with at most the
 * one chunk that read prefetched. Each turn calls _read for the next chunk before it
 * delivers the current one, the order read() keeps, and stops where read() would
 * behave differently: no synchronous single-chunk push, a pause, end, error, or a
 * nested read. The caller's read() loop then continues from the buffer.
 */
static __attribute__((noinline)) void stream_flow_sync(MalVm *vm, MalValue receiver, MalValue state) {
    StreamView self_view = stream_view(vm, receiver);
    StreamView state_view = stream_view(vm, state);
    i32 high_water_mark = stream_view_i32(vm, &state_view, STREAM_FIELD_HIGH_WATER_MARK, 16384);
    if (vm->node_stream_caches == nullptr || high_water_mark <= 0 || stream_flow_blocked(vm, &state_view)
        || stream_view_true(vm, &state_view, STREAM_FIELD_READABLE_LISTENING)
        || stream_flow_frame(vm, receiver) != nullptr) {
        return;
    }
    StreamFlowFrame frame = {
        .previous = stream_current_flow(vm),
        .values = {receiver, MAL_VALUE_UNDEFINED, state, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
            MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED},
        .armed = false,
        .self = self_view,
        .state = state_view,
    };
    i32 length = stream_view_i32(vm, &state_view, STREAM_FIELD_LENGTH, 0);
    if (length != 0) {
        MalValue buffer = stream_view_get(vm, &state_view, STREAM_FIELD_BUFFER);
        u32 index = stream_queue_start(vm, &state_view);
        if (!mal_value_is_array_object(buffer)
            || mal_array_object_length(mal_value_to_array_object(buffer)) != index + 1) {
            return;
        }
        MalValue chunk = stream_array_at(mal_value_to_array_object(buffer), index);
        if (!mal_value_is_typed_array_object(chunk)
            || stream_chunk_bytes(mal_value_to_typed_array_object(chunk)) != (usize) length) {
            return;
        }
        MalArrayObject *queue = mal_value_to_array_object(buffer);
        if (index == 0 && !queue->dense_deopted && queue->dense_count == 1 && queue->length_writable
            && queue->dense_elements_configurable && queue->object.extensible && !queue->object.is_prototype)
            mal_array_object_remove_dense_tail(queue, 0, chunk);
        else mal_array_object_set_length(queue, 0);
        if (index != 0) stream_view_set(vm, &state_view, STREAM_FIELD_BUFFER_INDEX, mal_value_from_i32(0));
        frame.values[1] = chunk;
    }
    MalRootSpan root;
    mal_gc_root(&root, frame.values, countof(frame.values));
    vm->node_stream_caches->flow = &frame;
    MalObject *source = self_view.object;
    const StreamLayout *layout = source == nullptr ? nullptr : stream_layout_for(vm, source->shape);
    const MalShape *shape = layout == nullptr ? nullptr : layout->shape;
    i16 state_slot = layout == nullptr ? -1 : layout->slots[STREAM_FIELD_READABLE_STATE];
    i16 read_slot = layout == nullptr ? -1 : layout->slots[STREAM_FIELD_READ_IMPL];
    MalStreamStateObject *native = state_view.native;
    const u64 blocked = STREAM_PUSH_FLOW_MASK | (1ull << STREAM_FLAG_MAL_READING) | (1ull << STREAM_FLAG_MAL_CONSTRUCTING);
    StreamFlowRoute route = {0};
    MalRootSpan route_root;
    mal_gc_root(&route_root, route.pins, countof(route.pins));
    StreamPullCall pull = {.scope = {.try_call = stream_try_pull_push}, .receiver = receiver, .state = native, .frame = &frame};
    MalCompiledFunction producer = nullptr;
    bool repeat = false;
    while (!mal_value_is_undefined(frame.values[1])) {
        MalValue size;
        MalValue *data = repeat ? native->object_storage.fields
            : native != nullptr && !native->writable ? stream_state_data(native) : nullptr;
        // Both probes on the preceding iteration completed without calling arbitrary JS.
        // The readable length still describes the Buffer retained by the producer.
        i32 known_bytes = repeat && mal_value_to_typed_array_object(frame.values[1])->fixed_element_bounds
            ? mal_value_to_i32(data[STREAM_READABLE_DATA_LENGTH]) : 0;
        bool own_read = repeat || (data != nullptr && state_slot >= 0 && read_slot >= 0 && source->shape == shape
            && mal_value_is_int32(data[STREAM_READABLE_DATA_LENGTH]));
        if (own_read) {
            if (!repeat) {
                if ((native->flags & blocked) != STREAM_PUSH_FLOW_FLAGS || mal_value_is_object(native->decoder)
                    || mal_value_is_object(native->stream_error)
                    || mal_object_field_load_shaped(source, (u32) state_slot) != state) break;
                frame.values[4] = mal_object_field_load_shaped(source, (u32) read_slot);
                if (!mal_value_is_callable(frame.values[4])) break;
            }
            frame.values[3] = frame.values[1];
            frame.values[1] = MAL_VALUE_UNDEFINED;
            data[STREAM_READABLE_DATA_LENGTH] = mal_value_from_i32(0);
            native->flags |= (1ull << STREAM_FLAG_MAL_READING) | (1ull << STREAM_FLAG_READING) | (1ull << STREAM_FLAG_SYNC);
            size = data[STREAM_READABLE_DATA_HIGH_WATER_MARK];
        } else if (stream_view_get(vm, &frame.self, STREAM_FIELD_READABLE_STATE) != state
            || !stream_prepare_flow_read(vm, &frame, &size)) {
            break;
        }
        frame.armed = true;
        pull.scope.handled = false;
        if (repeat) {
            MalValue read = route.pins[STREAM_FLOW_PRODUCER];
            producer(vm, receiver, &size, 1, MAL_VALUE_UNDEFINED, mal_value_to_function_object(read)->creation_env, read, &pull.scope);
        } else if (own_read) {
            mal_vm_call_host_callback(vm, frame.values[4], receiver, &size, 1, &pull.scope);
            if (pull.scope.handled) {
                route.pins[STREAM_FLOW_PRODUCER] = frame.values[4];
                producer = vm->call_entries[mal_vm_compiled_call_index(vm, frame.values[4])];
            }
        } else mal_vm_call_cached_checked(vm, frame.values[4], receiver, &size, 1);
        repeat = false;
        if (!pull.scope.handled) {
            known_bytes = 0;
            route.ready = false;
            route.pins[STREAM_FLOW_PRODUCER] = MAL_VALUE_UNDEFINED;
        }
        frame.armed = false;
        stream_view_set(vm, &frame.state, STREAM_FIELD_SYNC, mal_value_new_boolean(false));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            // flowSync() drops the chunk it held and leaves what _read pushed to read().
            MalValue error = vm->completion.value;
            MalRootSpan error_root;
            mal_gc_root(&error_root, &error, 1);
            stream_clear_completion(vm);
            stream_error_or_destroy(vm, receiver, error);
            mal_gc_unroot(&error_root);
            break;
        }
        if (native != nullptr) {
            if ((native->flags & ((1ull << STREAM_FLAG_ERROR_EMITTED) | (1ull << STREAM_FLAG_CLOSE_EMITTED))) != 0) continue;
            native->flags |= 1ull << STREAM_FLAG_DATA_EMITTED;
        } else {
            stream_view_set(vm, &frame.state, STREAM_FIELD_DATA_EMITTED, MAL_VALUE_TRUE);
        }
        stream_flow_deliver(vm, receiver, &frame.state, &frame.values[3], &frame.values[4], true, known_bytes, &route);
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        repeat = own_read && pull.scope.handled && route.ready;
        if (repeat && !mal_gc_poll_requested_in(vm->isolate)) continue;
        route.pins[STREAM_FLOW_PRODUCER] = MAL_VALUE_UNDEFINED;
        frame.values[3] = MAL_VALUE_UNDEFINED;
        frame.values[4] = MAL_VALUE_UNDEFINED;
        frame.values[5] = MAL_VALUE_UNDEFINED;
        if (mal_gc_poll_requested_in(vm->isolate)) {
            repeat = false;
            stream_flow_forget_listener(&route);
            if (stream_flow_safepoint(vm, state)) break;
        }
    }
    mal_gc_unroot(&route_root);
    vm->node_stream_caches->flow = frame.previous;
    if (!mal_value_is_undefined(frame.values[1])) {
        MalValue chunk = frame.values[1];
        frame.values[1] = mal_value_new_undefined();
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            MalCompletion pending = vm->completion;
            stream_clear_completion(vm);
            stream_queue_unshift(vm, state, chunk);
            vm->completion = pending;
        } else {
            stream_queue_unshift(vm, state, chunk);
        }
    }
    mal_gc_unroot(&root);
}

static MalValue stream_read_method(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);

static MalValue stream_resume_read(MalVm *vm, MalValue stream, const MalValue *size) {
    MalValue read;
    if (!stream_load(vm, stream, STREAM_LOAD_READ_PUBLIC, &read)) return MAL_VALUE_UNDEFINED;
    if (stream_is_native(vm, read, stream_read_method)) {
        return stream_read_method(vm, stream, size, size != nullptr, MAL_VALUE_UNDEFINED, read);
    }
    return mal_vm_call_value(vm, read, stream, size, size != nullptr).value;
}

static __attribute__((noinline)) bool stream_flow_objects(MalVm *vm, StreamView *self, StreamView *state);

static void stream_start_pull(MalVm *vm, MalValue receiver, bool resumed) {
    StreamView self = stream_view(vm, receiver);
    MalValue state = stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE);
    if (!mal_value_is_object(state)) return;
    StreamView state_view = stream_view(vm, state);
    if (!resumed && stream_view_true(vm, &state_view, STREAM_FIELD_DESTROYED)) return;
    if (!resumed && !stream_view_true(vm, &state_view, STREAM_FIELD_FLOWING)) {
        // The push that scheduled this pull owes maybeReadMore's read-ahead to a stream
        // paused since, such as from a 'data' listener.
        if (!stream_view_true(vm, &state_view, STREAM_FIELD_READING_MORE)) stream_read_more_now(vm, receiver);
        return;
    }
    MalValue roots[] = {receiver, state};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue zero = mal_value_from_i32(0);
    if (resumed) {
        if (!stream_view_true(vm, &state_view, STREAM_FIELD_READING)) {
            stream_resume_read(vm, receiver, &zero);
        }
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            stream_view_set(vm, &state_view, STREAM_FIELD_RESUME_SCHEDULED, mal_value_new_boolean(false));
            mal_node_events_emit_named(vm, receiver, "resume", nullptr);
        }
        if (vm->completion.kind != MAL_COMPLETION_THROW) stream_flow_sync(vm, receiver, state);
    } else if (stream_view_true(vm, &state_view, STREAM_FIELD_ENDED)
        && stream_view_i32(vm, &state_view, STREAM_FIELD_LENGTH, 0) == 0
        && stream_view_i32(vm, &state_view, STREAM_FIELD_HIGH_WATER_MARK, 16384) >= 0) {
        // Neither read can call the producer or deliver data after EOF with an
        // empty buffer, but read() still resets the readable notification flag.
        stream_schedule_readable_end(vm, receiver);
        if (vm->completion.kind != MAL_COMPLETION_THROW && stream_view_true(vm, &state_view, STREAM_FIELD_FLOWING)) {
            stream_view_set(vm, &state_view, STREAM_FIELD_EMITTED_READABLE, mal_value_new_boolean(false));
            stream_schedule_readable_end(vm, receiver);
        }
        mal_gc_unroot(&root);
        return;
    } else {
        stream_read_core(vm, receiver, zero, false);
    }
    bool drained = state_view.native != nullptr && stream_native_flag(state_view.native, STREAM_FLAG_OBJECT_MODE)
        && stream_flow_frame(vm, receiver) == nullptr
        && stream_flow_objects(vm, &self, &state_view);
    // A destroy() from a 'data' listener still lets buffered chunks out up to 'close'.
    while (!drained && vm->completion.kind != MAL_COMPLETION_THROW
           && stream_view_true(vm, &state_view, STREAM_FIELD_FLOWING)) {
        MalValue chunk = resumed ? stream_resume_read(vm, receiver, nullptr)
                                : stream_read_core(vm, receiver, mal_value_new_undefined(), false);
        if (mal_value_is_null(chunk)) break;
        stream_flow_safepoint(vm, state);
    }
    if (resumed && vm->completion.kind != MAL_COMPLETION_THROW
        && stream_view_true(vm, &state_view, STREAM_FIELD_FLOWING)
        && !stream_view_true(vm, &state_view, STREAM_FIELD_READING)) {
        stream_resume_read(vm, receiver, &zero);
    }
    mal_gc_unroot(&root);
}

static void stream_set_buffered_length(MalVm *vm, MalValue state, i32 length) {
    if (mal_value_is_object(state)) stream_set(vm, state, "length", mal_value_from_i32(length < 0 ? 0 : length));
}

static void stream_set_writing(MalVm *vm, MalValue state, bool writing) {
    if (mal_value_is_object(state)) stream_set(vm, state, "writing", mal_value_new_boolean(writing));
}

static i32 stream_chunk_size(MalVm *vm, bool object_mode, MalValue chunk) {
    if (object_mode) {
        return 1;
    }
    if (mal_value_is_typed_array_object(chunk)) {
        MalTypedArraySpan span;
        if (!stream_chunk_span(mal_value_to_typed_array_object(chunk), &span)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                               "The chunk argument is detached or out of bounds");
            return 0;
        }
        usize length = (usize) span.length * span.element_size;
        return length > INT32_MAX ? INT32_MAX : (i32) length;
    }
    if (mal_value_is_data_view_object(chunk)) {
        MalValue byte_length;
        if (!stream_get(vm, chunk, "byteLength", &byte_length)) return 0;
        if (mal_ops_is_number(byte_length)) {
            f64 number = mal_ops_number_as_f64(byte_length);
            return number > INT32_MAX ? INT32_MAX : (i32) number;
        }
        return 0;
    }
    if (mal_value_is_string(chunk)) {
        usize length = mal_string_length(mal_value_to_string(chunk));
        return length > INT32_MAX ? INT32_MAX : (i32) length;
    }
    return 1;
}

static void stream_call_callbacks(
    MalVm *vm, MalValue callbacks, MalValue error, bool has_error) {
    if (!mal_value_is_array_object(callbacks)) {
        return;
    }
    MalArrayObject *array = mal_value_to_array_object(callbacks);
    u32 length = mal_array_object_length(array);
    for (u32 i = 0; i < length; i++) {
        stream_call_callback(vm, stream_array_at(array, i), error, has_error);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            break;
        }
    }
}

static void stream_clear_end_callbacks(MalVm *vm, MalValue receiver, MalValue error) {
    MalValue roots[] = {stream_own(vm, receiver, "_writableState"), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = stream_own(vm, roots[0], "_malEndCallbacks");
    stream_call_callbacks(vm, roots[1], error, true);
    if (mal_value_is_object(roots[0])) mal_node_stream_state_set(vm, roots[0], "_malEndCallbacks", mal_value_new_undefined());
    mal_gc_unroot(&root);
}

static void stream_fail_writes(
    MalVm *vm, MalValue receiver, MalValue current_callback, MalValue error) {
    MalValue roots[] = {
        receiver, current_callback, error, mal_value_new_undefined(), mal_value_new_undefined(),
        stream_own(vm, receiver, "_writableState"),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[3] = stream_own(vm, roots[5], "_malWriteQueue");
    stream_set_writing(vm, roots[5], false);
    mal_node_stream_state_set(vm, roots[5], "_malFinalBusy", mal_value_new_boolean(false));
    stream_call_callback(vm, roots[1], roots[2], true);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root);
        return;
    }

    if (mal_value_is_array_object(roots[3])) {
        MalArrayObject *queue = mal_value_to_array_object(roots[3]);
        i32 raw_index = stream_i32_own(vm, roots[5], "_malWriteIndex", 0);
        u32 index = raw_index > 0 ? (u32) raw_index : 0;
        u32 length = mal_array_object_length(queue);
        for (u32 i = index; i < length; i++) {
            roots[4] = stream_array_at(queue, i);
            MalValue callback = stream_own(vm, roots[4], "callback");
            stream_call_callback(vm, callback, roots[2], true);
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
                mal_gc_unroot(&root);
                return;
            }
        }
    }
    roots[5] = stream_own(vm, roots[0], "_writableState");
    mal_node_stream_state_set(vm, roots[5], "_malWriteQueue", mal_value_new_undefined());
    mal_node_stream_state_set(vm, roots[5], "_malWriteIndex", mal_value_from_i32(0));
    stream_set_buffered_length(vm, roots[5], 0);
    stream_clear_end_callbacks(vm, roots[0], roots[2]);
    if (!stream_is_destroyed(vm, roots[0])) {
        stream_destroy(vm, roots[0], roots + 2, 1,
                       mal_value_new_undefined(), mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
}

// Keep the completed write's state through drain and the callback. Either can start another write or call end.
static void stream_after_write(MalVm *vm, MalValue stream, StreamView *state, MalValue callback, MalValue error) {
    if (!mal_value_is_nil(error)) {
        stream_fail_writes(vm, stream, callback, error);
        return;
    }
    MalRootSpan root;
    mal_gc_root(&root, &state->value, 1);
    if (!stream_view_true(vm, state, STREAM_FIELD_ENDING) && stream_view_true(vm, state, STREAM_FIELD_NEED_DRAIN)
        && !stream_view_true(vm, state, STREAM_FIELD_DESTROYED) && stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0) == 0) {
        stream_view_set(vm, state, STREAM_FIELD_NEED_DRAIN, MAL_VALUE_FALSE);
        mal_node_events_emit_named(vm, stream, "drain", nullptr);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_call_callback(vm, callback, MAL_VALUE_NULL, true);
    if (vm->completion.kind != MAL_COMPLETION_THROW && stream_view_true(vm, state, STREAM_FIELD_ENDING))
        stream_finish_if_ready(vm, stream, false);
    mal_gc_unroot(&root);
}

/*
 * A done function's slots: the stream, the caller's callback, the mode (0 write,
 * 1 flush, 2 final), whether it was called, the chunk size, and whether the call
 * that received it is still running. Every write rewrites the scalar ones, so they
 * are read and written in place rather than through the out-of-line slot API.
 */
enum {
    STREAM_DONE_STREAM, STREAM_DONE_CALLBACK, STREAM_DONE_MODE, STREAM_DONE_CALLED, STREAM_DONE_SIZE, STREAM_DONE_SYNC,
    STREAM_DONE_STATE,
};
enum { STREAM_DONE_WRITE, STREAM_DONE_TRANSFORM, STREAM_DONE_FINAL };
// The public writable callback is stable, including while its _write is reentered.
enum { STREAM_ONWRITE_OWNER, STREAM_ONWRITE_CALLBACK, STREAM_ONWRITE_TRANSFORM };

static inline void stream_done_set(MalNativeFunctionObject *done, u32 index, MalValue value) {
    MalValue *slot = &done->slots[index];
    if (!mal_value_is_heap(value) && !mal_value_is_heap(*slot)) {
        *slot = value;
        return;
    }
    mal_gc_write_barrier(*slot);
    *slot = value;
    mal_gc_card(&done->object.header, value);
}

// Node's onwrite takes the write's bytes off the state's length after a Transform's push.
static __attribute__((noinline)) void stream_write_release(MalVm *vm, StreamView *state, i32 chunk_size) {
    i32 length = stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0) - chunk_size;
    stream_view_set(vm, state, STREAM_FIELD_LENGTH, mal_value_from_i32(length < 0 ? 0 : length));
}

// Push's result, Node's canPushMore, or undefined after a throw.
static MalValue stream_transform_push(MalVm *vm, MalValue stream, const MalValue *chunk) {
    MalValue push;
    if (!stream_load(vm, stream, STREAM_LOAD_PUSH, &push)) return MAL_VALUE_UNDEFINED;
    if (stream_is_native(vm, push, stream_push)) {
        MalValue value = *chunk;
        MalValue more;
        if (mal_value_is_typed_array_object(value)) {
            MalTypedArrayObject *buffer = mal_value_to_typed_array_object(value);
            u32 bytes;
            if (buffer->is_buffer && stream_buffer_length(buffer, &bytes) && bytes != 0
                && stream_transform_push_buffer(vm, stream, value, bytes, true, &more)) return more;
        }
        return stream_push(vm, stream, chunk, 1, MAL_VALUE_UNDEFINED, push);
    }
    mal_vm_call_value(vm, push, stream, chunk, 1);
    return MAL_VALUE_UNDEFINED;
}

static __attribute__((noinline)) MalValue stream_write_settled_push(
    MalVm *vm, MalValue state, MalValue stream, MalValue callback, MalValue chunk) {
    MalValue roots[] = {state, stream, callback, chunk};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue more = stream_transform_push(vm, stream, roots + 3);
    mal_gc_unroot(&root);
    return more;
}

static MalValue stream_new_done(MalVm *vm, MalValue receiver, MalValue callback, MalValue state, i32 mode, i32 chunk_size);

static inline bool stream_write_is_sync(MalNativeFunctionObject *done) {
    MalStreamStateObject *state = stream_state_native(done->slots[STREAM_DONE_STATE]);
    return state != nullptr && state->writable ? stream_native_flag(state, STREAM_FLAG_SYNC)
        : mal_value_to_boolean(done->slots[STREAM_DONE_SYNC]);
}

static __attribute__((noinline)) void stream_transform_begin_named(
    MalVm *vm, MalStreamStateObject *writable, MalValue readable) {
    StreamView view = stream_view(vm, readable);
    ((MalWritableState *) writable)->transform_length = mal_value_is_object(readable) ? stream_view_i32(vm, &view, STREAM_FIELD_LENGTH, 0) : -1;
}

// Node's Transform._write reads the readable length before it calls _transform.
static inline __attribute__((always_inline)) void stream_transform_begin(
    MalVm *vm, StreamView *self, MalStreamStateObject *writable) {
    MalValue readable = stream_view_get(vm, self, STREAM_FIELD_READABLE_STATE);
    MalStreamStateObject *native = stream_state_native(readable);
    MalValue *data = native != nullptr && !native->writable ? stream_state_data(native) : nullptr;
    if (data != nullptr && mal_value_is_int32(data[STREAM_READABLE_DATA_LENGTH])) {
        ((MalWritableState *) writable)->transform_length = mal_value_to_i32(data[STREAM_READABLE_DATA_LENGTH]);
        return;
    }
    stream_transform_begin_named(vm, writable, readable);
}

static bool stream_set_transform_callback(MalVm *vm, StreamView *self, MalValue callback) {
    MalObject *object = self->object;
    if (object != nullptr && object->shape == self->layout->shape
        && self->layout->transform_callback >= 0 && stream_plain_store_target(object)) {
        mal_object_field_store_shaped(object, (u32) self->layout->transform_callback, callback);
        return true;
    }
    MalKey key = mal_key_from_value(stream_constructor_slot(vm, STREAM_CTOR_TRANSFORM_CALLBACK));
    return mal_vm_set_property(vm, self->value, key, callback, self->value);
}

/*
 * The writable side stays in flight until _read frees space or an EOF tick lets the
 * completed transform propagate its readable end. PassThrough makes a completion
 * record only when it needs to defer a write.
 */
static __attribute__((noinline)) bool stream_transform_defer(
    MalVm *vm, MalValue stream, MalStreamStateObject *writable, MalValue done, MalValue callback, i32 chunk_size) {
    i32 before = ((MalWritableState *) writable)->transform_length;
    if (before < 0) return false;
    StreamView self = stream_view(vm, stream);
    StreamView readable = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
    if (!mal_value_is_object(readable.value)) return false;
    bool ended = stream_view_true(vm, &readable, STREAM_FIELD_ENDED);
    if (!ended) {
        i32 length = stream_view_i32(vm, &readable, STREAM_FIELD_LENGTH, 0);
        if (stream_native_flag(writable, STREAM_FLAG_ENDED) || length == before
            || length < stream_view_i32(vm, &readable, STREAM_FIELD_HIGH_WATER_MARK, 16384)) return false;
    }
    if (mal_value_is_undefined(done)) {
        MalValue roots[] = {stream, callback, mal_value_from_object(&writable->object)};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        done = stream_new_done(vm, roots[0], roots[1], roots[2], STREAM_DONE_TRANSFORM, chunk_size);
        MalNativeFunctionObject *record = mal_value_to_native_function_object(done);
        stream_done_set(record, STREAM_DONE_CALLED, mal_value_new_boolean(true));
        stream_done_set(record, STREAM_DONE_SYNC, mal_value_new_boolean(false));
        mal_gc_unroot(&root);
    }
    if (ended) {
        stream_enqueue_task(vm, STREAM_TASK_TRANSFORM_END_WRITE, stream, done, mal_value_from_object(&writable->object));
    } else {
        stream_set_transform_callback(vm, &self, done);
    }
    return true;
}

static void stream_process_writes(MalVm *vm, MalValue receiver);

/* Starts what was written while the write that just completed was still running. False with
 * a pending exception. */
static __attribute__((noinline)) bool stream_continue_writes(
    MalVm *vm, MalValue stream, MalStreamStateObject *native, MalValue callback) {
    MalValue queue = ((MalWritableState *) native)->write_queue;
    if (!mal_value_is_array_object(queue) || mal_value_to_array_object(queue)->length == 0
        || stream_native_flag(native, STREAM_FLAG_BUFFER_PROCESSING)) return true;
    MalValue roots[] = {stream, mal_value_from_object(&native->object), callback};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_process_writes(vm, stream);
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

/* A synchronous write that leaves no task behind completes here. end() may have come from
 * within its _write, and found the write still running. */
static void stream_finish_written(
    MalVm *vm, MalValue stream, MalStreamStateObject *native) {
    // Queued writes are still in process: whoever drains the queue finishes the stream.
    const u64 mask = (1ull << STREAM_FLAG_ENDING) | (1ull << STREAM_FLAG_BUFFER_PROCESSING);
    if ((native->flags & mask) == 1ull << STREAM_FLAG_ENDING) stream_finish_if_ready(vm, stream, false);
}

/* What follows a synchronous write that something waits for: queued writes, a callback, a
 * 'drain' listener or end(). */
static __attribute__((noinline)) void stream_write_settle(
    MalVm *vm, MalValue stream, MalStreamStateObject *native, MalValue callback) {
    if (!stream_continue_writes(vm, stream, native, callback)) return;
    // Only afterWrite waits for a tick.
    if (mal_value_is_callable(callback) || stream_native_flag(native, STREAM_FLAG_NEED_DRAIN)) {
        MalValue pending = ((MalWritableState *) native)->pending_after_writes;
        stream_state_store(
            native, &((MalWritableState *) native)->pending_after_writes,
            mal_value_from_i32((mal_value_is_int32(pending) ? mal_value_to_i32(pending) : 0) + 1));
        stream_enqueue_task(vm, STREAM_TASK_WRITE_DONE, stream, callback, MAL_VALUE_UNDEFINED);
    } else {
        stream_finish_written(vm, stream, native);
    }
}

/*
 * The completion below of a write whose _write or _transform called back before
 * returning, without an error, on the native writable state `state`. Without data no
 * JavaScript runs, so nothing needs roots; data goes through push, which can run
 * JavaScript, and the completion then keeps the state it started with. A Transform's
 * write can stay in flight instead; see stream_transform_defer. Push returning true
 * leaves the readable side below its highWaterMark or empty, so a write that found
 * it empty cannot wait, which spares flowing pipes the check.
 */
static inline __attribute__((always_inline)) void stream_write_complete_after_push(
    MalVm *vm, MalValue state, MalStreamStateObject *native, MalValue stream, MalValue done, MalValue callback,
    i32 chunk_size, bool transform, bool room) {
    if (transform && !(room && ((MalWritableState *) native)->transform_length <= 0)
        && stream_transform_defer(vm, stream, native, done, callback, chunk_size)) {
        return;
    }
    MalValue *data = stream_state_data(native);
    if (data != nullptr) {
        MalValue length = data[STREAM_WRITABLE_DATA_LENGTH];
        i32 remaining = (mal_value_is_int32(length) ? mal_value_to_i32(length) : 0) - chunk_size;
        stream_state_data_store(native, data, STREAM_WRITABLE_DATA_LENGTH, mal_value_from_i32(remaining < 0 ? 0 : remaining));
    } else {
        StreamView view = {.value = state, .object = nullptr, .layout = nullptr, .native = native};
        stream_write_release(vm, &view, chunk_size);
    }
    stream_native_set_flag(native, STREAM_FLAG_WRITING, false);
    MalValue queue = ((MalWritableState *) native)->write_queue;
    const u64 mask = (1ull << STREAM_FLAG_NEED_DRAIN) | (1ull << STREAM_FLAG_ENDING);
    if (mal_value_is_callable(callback) || (native->flags & mask) != 0
        || (mal_value_is_array_object(queue) && mal_value_to_array_object(queue)->length != 0))
        stream_write_settle(vm, stream, native, callback);
}

static inline __attribute__((always_inline)) void stream_write_complete(
    MalVm *vm, MalValue state, MalStreamStateObject *native, MalValue stream, MalValue done, MalValue callback,
    i32 chunk_size, MalValue chunk, bool transform) {
    bool room = false;
    if (!mal_value_is_nil(chunk)) {
        MalValue more = stream_write_settled_push(vm, state, stream, callback, chunk);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        room = more == mal_value_new_boolean(true);
    }
    stream_write_complete_after_push(vm, state, native, stream, done, callback, chunk_size, transform, room);
}

static bool stream_view_peek(MalVm *vm, StreamView *view, StreamField field, StreamLoad name, MalValue *out);

static __attribute__((noinline)) void stream_write_pass_through(
    MalVm *vm, StreamView *self, StreamView *writable, MalValue callback, i32 chunk_size, MalValue chunk,
    bool known_buffer) {
    MalStreamStateObject *native = writable->native;
    MalValue push;
    MalValue more;
    if (known_buffer && chunk_size > 0
        && stream_view_peek(vm, self, STREAM_FIELD_PUSH_PUBLIC, STREAM_LOAD_PUSH, &push)
        && stream_is_native(vm, push, stream_push)
        && stream_transform_push_buffer(vm, self->value, chunk, (u32) chunk_size, false, &more)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            // A direct push starts with an empty buffer.
            ((MalWritableState *) native)->transform_length = 0;
            stream_write_complete_after_push(vm, writable->value, native, self->value, MAL_VALUE_UNDEFINED,
                callback, chunk_size, true, more == mal_value_new_boolean(true));
        }
        return;
    }
    if (known_buffer) stream_transform_begin(vm, self, native);
    stream_write_complete(vm, writable->value, native, self->value, MAL_VALUE_UNDEFINED, callback, chunk_size, chunk, true);
}

// stream_write_complete for a done function's stream. False, having changed nothing, leaves it to the general completion.
static bool stream_write_settled(
    MalVm *vm, MalValue stream, MalValue state, MalValue done, MalValue callback, i32 chunk_size, MalValue chunk,
    bool transform) {
    MalStreamStateObject *native = stream_state_native(state);
    if (native == nullptr || !native->writable || stream_state_data(native) == nullptr) return false;
    stream_write_complete(vm, state, native, stream, done, callback, chunk_size, chunk, transform);
    return true;
}

/*
 * Node's onwrite without an error, after a Transform's push: the write's bytes leave
 * the writable state, then the queue continues and afterWrite runs, which waits for a
 * tick while the write's _write or _transform call is still running.
 */
static __attribute__((noinline)) void stream_write_finish(
    MalVm *vm, MalValue stream, StreamView *state, MalValue callback, i32 chunk_size, bool sync) {
    bool has_state = mal_value_is_object(state->value);
    if (has_state) {
        stream_write_release(vm, state, chunk_size);
        stream_view_set(vm, state, STREAM_FIELD_WRITING, mal_value_new_boolean(false));
    }
    if (sync && state->native != nullptr && state->native->writable
        && !stream_continue_writes(vm, stream, state->native, callback)) return;
    if (!sync) {
        stream_process_writes(vm, stream);
        if (vm->completion.kind != MAL_COMPLETION_THROW) stream_after_write(vm, stream, state, callback, MAL_VALUE_UNDEFINED);
        return;
    }
    if (!mal_value_is_callable(callback) && !(has_state && stream_view_true(vm, state, STREAM_FIELD_NEED_DRAIN))) {
        if (state->native != nullptr) stream_finish_written(vm, stream, state->native);
        return;
    }
    if (has_state) {
        i32 pending = stream_view_i32(vm, state, STREAM_FIELD_MAL_PENDING_AFTER_WRITES, 0);
        stream_view_set(vm, state, STREAM_FIELD_MAL_PENDING_AFTER_WRITES, mal_value_from_i32(pending + 1));
    }
    stream_enqueue_task(vm, STREAM_TASK_WRITE_DONE, stream, callback, MAL_VALUE_UNDEFINED);
}

// stream_transform_done once the done function is marked called.
static __attribute__((noinline)) MalValue stream_transform_done_general(
    MalVm *vm, MalNativeFunctionObject *done, const MalValue *args, i32 argc) {
    MalValue stream = done->slots[STREAM_DONE_STREAM];
    MalValue callback = done->slots[STREAM_DONE_CALLBACK];
    i32 mode = mal_value_to_i32(done->slots[STREAM_DONE_MODE]);
    MalValue error = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    if (mode == STREAM_DONE_FINAL) {
        if (!mal_value_is_truthy(error)) {
            mal_node_stream_state_set(vm, stream_own(vm, stream, "_writableState"), "_malFinalBusy",
                mal_value_new_boolean(false));
            stream_finish_if_ready(vm, stream, true);
        } else {
            stream_fail_writes(vm, stream, callback, error);
        }
        return MAL_VALUE_UNDEFINED;
    }

    bool sync = stream_write_is_sync(done);
    StreamView state = stream_view(vm, done->slots[STREAM_DONE_STATE]);
    i32 chunk_size = mal_value_to_i32(done->slots[STREAM_DONE_SIZE]);
    if (mal_value_is_truthy(error)) {
        if (mal_value_is_object(state.value)) stream_write_release(vm, &state, chunk_size);
        if (sync) stream_enqueue_task(vm, STREAM_TASK_WRITE_DONE, stream, callback, error);
        else stream_fail_writes(vm, stream, callback, error);
        return MAL_VALUE_UNDEFINED;
    }
    MalRootSpan state_root;
    mal_gc_root(&state_root, &state.value, 1);
    if (mode == STREAM_DONE_TRANSFORM && argc > 1 && !mal_value_is_nil(args[1])) {
        stream_transform_push(vm, stream, args + 1);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW
        && (mode != STREAM_DONE_TRANSFORM || state.native == nullptr
            || !state.native->writable
            || !stream_transform_defer(vm, stream, state.native, mal_value_from_native_function_object(done), callback, chunk_size))) {
        stream_write_finish(vm, stream, &state, callback, chunk_size, sync);
    }
    mal_gc_unroot(&state_root);
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_transform_done(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee);

// Transform.prototype._read: the readable side wants more, so a held write completes.
static MalValue stream_transform_read(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    StreamView self = stream_view(vm, receiver);
    MalValue callback;
    if (self.object != nullptr && self.object->shape == self.layout->shape && self.layout->transform_callback >= 0) {
        callback = mal_object_field_load_shaped(self.object, (u32) self.layout->transform_callback);
    } else {
        MalKey key = mal_key_from_value(stream_constructor_slot(vm, STREAM_CTOR_TRANSFORM_CALLBACK));
        if (!mal_vm_get_property(vm, receiver, key, &callback)) return MAL_VALUE_UNDEFINED;
    }
    if (!mal_value_is_callable(callback)) return MAL_VALUE_UNDEFINED;
    MalValue roots[] = {receiver, callback, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!stream_set_transform_callback(vm, &self, MAL_VALUE_NULL)) {
        mal_gc_unroot(&root);
        return MAL_VALUE_UNDEFINED;
    }
    if (stream_is_native(vm, roots[1], stream_transform_done)
        && mal_value_is_truthy(mal_value_to_native_function_object(roots[1])->slots[STREAM_DONE_CALLED])) {
        MalNativeFunctionObject *done = mal_value_to_native_function_object(roots[1]);
        roots[2] = done->slots[STREAM_DONE_STATE];
        StreamView state = stream_view(vm, roots[2]);
        stream_write_finish(
            vm, roots[0], &state, done->slots[STREAM_DONE_CALLBACK], mal_value_to_i32(done->slots[STREAM_DONE_SIZE]),
            stream_write_is_sync(done));
    } else {
        stream_call_callback(vm, roots[1], MAL_VALUE_UNDEFINED, false);
    }
    mal_gc_unroot(&root);
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_transform_done(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalNativeFunctionObject *done = mal_value_to_native_function_object(callee);
    if (mal_value_to_boolean(done->slots[STREAM_DONE_CALLED])) return MAL_VALUE_UNDEFINED;
    stream_done_set(done, STREAM_DONE_CALLED, mal_value_new_boolean(true));
    i32 mode = mal_value_to_i32(done->slots[STREAM_DONE_MODE]);
    bool transform = mode == STREAM_DONE_TRANSFORM;
    if (mode != STREAM_DONE_FINAL && stream_write_is_sync(done)
        && (argc < 1 || mal_value_is_nil(args[0]))
        && stream_write_settled(
            vm, done->slots[STREAM_DONE_STREAM], done->slots[STREAM_DONE_STATE], callee, done->slots[STREAM_DONE_CALLBACK],
            mal_value_to_i32(done->slots[STREAM_DONE_SIZE]), transform && argc > 1 ? args[1] : MAL_VALUE_UNDEFINED, transform)) {
        return MAL_VALUE_UNDEFINED;
    }
    return stream_transform_done_general(vm, done, args, argc);
}

static MalValue stream_new_done(
    MalVm *vm, MalValue receiver, MalValue callback, MalValue state, i32 mode, i32 chunk_size) {
    MalValue slots[] = {
        receiver, callback, mal_value_from_i32(mode), mal_value_new_boolean(false),
        mal_value_from_i32(chunk_size), mal_value_new_boolean(true), state,
    };
    return mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) (mode == STREAM_DONE_WRITE ? "" : "done")),
            mode == STREAM_DONE_WRITE ? 1 : 0,
            stream_transform_done, slots, countof(slots)));
}

static inline bool stream_writable_onwrite_projected(MalStreamStateObject *state) {
    MalValue *data = stream_state_data(state);
    return data != nullptr && data[STREAM_WRITABLE_DATA_ONWRITE] == STREAM_STATE_PROJECTION_BASE + STREAM_STATE_ONWRITE;
}

static inline bool stream_is_bound_onwrite(MalStreamStateObject *state, MalValue done) {
    return state != nullptr && state->writable && stream_native_flag(state, STREAM_FLAG_HAS_ONWRITE)
        && ((MalWritableState *) state)->write_done == done;
}

static MalValue stream_public_onwrite(MalVm *vm, StreamView *state, MalValue done) {
    if (!stream_is_bound_onwrite(state->native, done) || stream_writable_onwrite_projected(state->native)) return done;
    MalValue result = MAL_VALUE_UNDEFINED;
    stream_get(vm, state->value, "onwrite", &result);
    return result;
}

static __attribute__((noinline)) MalValue stream_onwrite_general(
    MalVm *vm, MalValue stream, MalWritableState *side, MalValue callback, MalValue error, i32 length, bool sync) {
    StreamView state = {.native = &side->common, .value = mal_value_from_object(&side->common.object)};
    MalValue roots[] = {state.value, callback, error, stream};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_undefined(callback)) {
        stream_done_set(mal_value_to_native_function_object(side->write_done), STREAM_ONWRITE_CALLBACK, MAL_VALUE_UNDEFINED);
    }
    if (mal_value_is_truthy(error)) {
        stream_write_release(vm, &state, length);
        stream_native_set_flag(&side->common, STREAM_FLAG_WRITING, false);
        if (sync) stream_enqueue_task(vm, STREAM_TASK_WRITE_DONE, roots[3], callback, error);
        else stream_fail_writes(vm, roots[3], callback, error);
    } else {
        stream_write_finish(vm, roots[3], &state, callback, length, sync);
    }
    mal_gc_unroot(&root);
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_onwrite(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue target, MalValue callee) {
    (void) receiver; (void) target;
    MalNativeFunctionObject *called = mal_value_to_native_function_object(callee);
    MalValue stream = called->slots[STREAM_ONWRITE_OWNER];
    MalValue state = stream_public_state(vm, stream, true);
    MalStreamStateObject *native = stream_state_native(state);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalWritableState *side = native != nullptr && native->writable ? (MalWritableState *) native : nullptr;
    if (side == nullptr || !stream_native_flag(&side->common, STREAM_FLAG_EXPECT_WRITE_CALLBACK)) {
        MalValue error = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Callback called multiple times", "ERR_MULTIPLE_CALLBACK");
        stream_error_or_destroy(vm, stream, error);
        return MAL_VALUE_UNDEFINED;
    }
    stream_native_set_flag(&side->common, STREAM_FLAG_EXPECT_WRITE_CALLBACK, false);
    bool sync = stream_native_flag(&side->common, STREAM_FLAG_SYNC);
    MalNativeFunctionObject *onwrite = mal_value_to_native_function_object(side->write_done);
    MalValue callback = onwrite->slots[STREAM_ONWRITE_CALLBACK];
    i32 length = side->write_length;
    MalValue error = argc == 0 ? MAL_VALUE_UNDEFINED : args[0];
    bool queued = mal_value_is_array_object(side->write_queue)
        && ((MalArrayObject *) mal_value_to_heap(side->write_queue))->length != 0;
    if (callback == MAL_VALUE_UNDEFINED && !queued && mal_value_is_nil(error)
        && (!sync || !stream_native_flag(&side->common, STREAM_FLAG_NEED_DRAIN))) {
        MalValue *data = stream_state_data(&side->common);
        if (data != nullptr && data[STREAM_WRITABLE_DATA_LENGTH] == mal_value_from_i32(length)) {
            data[STREAM_WRITABLE_DATA_LENGTH] = mal_value_from_i32(0);
            stream_native_set_flag(&side->common, STREAM_FLAG_WRITING, false);
            if (!sync) {
                StreamView completed = {.value = state, .native = native};
                stream_after_write(vm, stream, &completed, callback, MAL_VALUE_UNDEFINED);
            } else {
                stream_finish_written(vm, stream, &side->common);
            }
            return MAL_VALUE_UNDEFINED;
        }
    }
    return stream_onwrite_general(vm, stream, side, callback, error, length, sync);
}

static __attribute__((noinline)) MalValue stream_make_onwrite(MalVm *vm, MalWritableState *side) {
    MalValue slots[] = {side->owner, MAL_VALUE_UNDEFINED, side->write_done};
    MalValue onwrite = stream_slot_function(vm, "", 1, stream_onwrite, slots, countof(slots));
    stream_state_store(&side->common, &side->write_done, onwrite);
    stream_native_set_flag(&side->common, STREAM_FLAG_HAS_ONWRITE, true);
    return onwrite;
}

static u32 stream_state_bitmap(const MalStreamStateObject *state) {
    // Node's shared bits precede the side-specific map in each state.
    u32 bits = (u32) stream_native_flag(state, STREAM_FLAG_OBJECT_MODE)
        | ((u32) stream_native_flag(state, STREAM_FLAG_ERROR_EMITTED) << 1)
        | ((u32) !stream_native_flag(state, STREAM_FLAG_MAL_NO_AUTO_DESTROY) << 2)
        | ((u32) !stream_native_flag(state, STREAM_FLAG_MAL_NO_EMIT_CLOSE) << 3)
        | ((u32) stream_native_flag(state, STREAM_FLAG_DESTROYED) << 4)
        | ((u32) stream_native_flag(state, STREAM_FLAG_CLOSE_EMITTED) << 5)
        | ((u32) stream_native_flag(state, STREAM_FLAG_CLOSE_EMITTED) << 6)
        | ((u32) !mal_value_is_nil(state->errored) << 7)
        | ((u32) !stream_native_flag(state, STREAM_FLAG_MAL_CONSTRUCTING) << 8);
    static const StreamFlag read_bits[] = {
        STREAM_FLAG_ENDED, STREAM_FLAG_END_EMITTED, STREAM_FLAG_READING, STREAM_FLAG_SYNC,
        STREAM_FLAG_NEED_READABLE, STREAM_FLAG_EMITTED_READABLE, STREAM_FLAG_READABLE_LISTENING,
        STREAM_FLAG_RESUME_SCHEDULED, STREAM_FLAG_COUNT, STREAM_FLAG_READING_MORE, STREAM_FLAG_DATA_EMITTED,
    };
    static const StreamFlag write_bits[] = {
        STREAM_FLAG_SYNC, STREAM_FLAG_MAL_FINAL_STARTED, STREAM_FLAG_NEED_DRAIN, STREAM_FLAG_ENDING,
        STREAM_FLAG_FINISHED, STREAM_FLAG_DECODE_STRINGS, STREAM_FLAG_WRITING, STREAM_FLAG_BUFFER_PROCESSING,
        STREAM_FLAG_MAL_PREFINISHED,
    };
    const StreamFlag *flags = state->writable ? write_bits : read_bits;
    u32 count = state->writable ? countof(write_bits) : countof(read_bits);
    for (u32 index = 0; index < count; index++) {
        if (flags[index] != STREAM_FLAG_COUNT && stream_native_flag(state, flags[index])) bits |= 1u << (index + 9);
    }
    if (state->writable) {
        const MalWritableState *side = (const MalWritableState *) state;
        bits |= (1u << 18) | (1u << 19) | (1u << 24);
        if (stream_native_flag(state, STREAM_FLAG_ENDED)) bits |= 1u << 30;
        if (mal_value_is_array_object(side->write_queue)
            && mal_array_object_length(mal_value_to_array_object(side->write_queue)) != 0) bits |= 1u << 29;
        if (mal_value_is_array_object(side->end_callbacks)) bits |= 1u << 20;
        if (stream_native_flag(state, STREAM_FLAG_MAL_SIDE_CLOSED)) bits |= 1u << 21;
        return bits;
    }
    const MalReadableState *side = (const MalReadableState *) state;
    if (mal_value_is_set_object(side->blocked_pipes)) bits |= 1u << 17;
    bits |= 1u << 20;
    if (!mal_value_is_nil(state->decoder)) bits |= 1u << 21;
    if (!mal_value_is_nil(side->encoding)) bits |= 1u << 22;
    if (stream_native_flag(state, STREAM_FLAG_HAS_FLOWING)) bits |= 1u << 23;
    if (stream_native_flag(state, STREAM_FLAG_FLOWING)) bits |= 1u << 24;
    if (stream_native_flag(state, STREAM_FLAG_PAUSED)) bits |= (1u << 25) | (1u << 26);
    if (stream_native_flag(state, STREAM_FLAG_DATA_LISTENING)) bits |= 1u << 27;
    if (stream_native_flag(state, STREAM_FLAG_MAL_END_SCHEDULED)) bits |= 1u << 28;
    return bits;
}

static MalValue stream_project_state_data(MalVm *vm, MalObject *object, MalValue placeholder, bool *replace) {
    (void) replace;
    MalStreamStateObject *state = (MalStreamStateObject *) object;
    u32 field = (u32) (placeholder - STREAM_STATE_PROJECTION_BASE);
    if (field == STREAM_STATE_BITMAP) return mal_value_from_u32(stream_state_bitmap(state));
    if (!state->writable) {
        MalReadableState *readable = (MalReadableState *) state;
        if (field == STREAM_STATE_AWAIT_DRAIN) {
            return mal_value_is_nil(readable->blocked_pipes) ? MAL_VALUE_NULL : readable->blocked_pipes;
        }
        if (field == STREAM_STATE_FAST_CHUNK) {
            for (const StreamFlowFrame *frame = stream_current_flow(vm); frame != nullptr; frame = frame->previous) {
                if (frame->state.native == state && !mal_value_is_undefined(frame->values[1])) return frame->values[1];
            }
            return MAL_VALUE_NULL;
        }
        MalValue on_data = state->pipe_on_data;
        if (mal_value_is_undefined(on_data)) return MAL_VALUE_NULL;
        if (field == STREAM_STATE_PIPE_ON_DATA) return on_data;
        MalNativeFunctionObject *pipe = mal_value_to_native_function_object(on_data);
        MalValue pause = pipe->slots[STREAM_PIPE_PAUSE_CALLBACK];
        if (mal_value_is_undefined(pause)) {
            pause = stream_slot_function(vm, "pause", 0, stream_pipe_pause_view, &on_data, 1);
            mal_native_function_object_set_slot(pipe, STREAM_PIPE_PAUSE_CALLBACK, pause);
        }
        return pause;
    }
    MalWritableState *writable = (MalWritableState *) state;
    if (field == STREAM_STATE_ONWRITE)
        return stream_native_flag(state, STREAM_FLAG_HAS_ONWRITE) ? writable->write_done : stream_make_onwrite(vm, writable);
    if (field == STREAM_STATE_WRITELEN) {
        return mal_value_from_i32(stream_native_flag(state, STREAM_FLAG_WRITING) ? writable->write_length : 0);
    }
    if (field == STREAM_STATE_BUFFERED_INDEX) return writable->write_index;
    u32 queued = mal_value_is_array_object(writable->write_queue)
        ? mal_array_object_length(mal_value_to_array_object(writable->write_queue)) : 0;
    if (field == STREAM_STATE_BUFFERED) return queued == 0 ? MAL_VALUE_NULL : writable->write_queue;
    u32 index = mal_value_is_int32(writable->write_index) ? (u32) mal_value_to_i32(writable->write_index) : 0;
    i32 pending = mal_value_is_int32(writable->pending_after_writes)
        ? mal_value_to_i32(writable->pending_after_writes) : 0;
    return mal_value_from_i32(pending + (i32) (queued > index ? queued - index : 0)
        + (i32) stream_native_flag(state, STREAM_FLAG_WRITING));
}

// A Transform needs its own completion record until both its write and its callback return.
static __attribute__((noinline)) MalValue stream_write_done_new(
    MalVm *vm, StreamView *self, StreamView *state, MalValue callback, i32 chunk_size, i32 mode) {
    MalValue done = stream_new_done(vm, self->value, callback, state->value, mode, chunk_size);
    if (state->native != nullptr && state->native->writable) {
        MalWritableState *side = (MalWritableState *) state->native;
        if (stream_native_flag(state->native, STREAM_FLAG_HAS_ONWRITE)) {
            stream_done_set(mal_value_to_native_function_object(side->write_done), STREAM_ONWRITE_TRANSFORM, done);
        } else {
            stream_state_store(state->native, &side->write_done, done);
        }
    }
    return done;
}

static inline __attribute__((always_inline)) MalValue stream_write_done(
    MalVm *vm, StreamView *self, StreamView *state, MalValue callback, i32 chunk_size, i32 mode) {
    if (mode == STREAM_DONE_WRITE && state->native != nullptr && state->native->writable) {
        MalWritableState *side = (MalWritableState *) state->native;
        if (side->owner == self->value) {
            MalValue onwrite = stream_native_flag(state->native, STREAM_FLAG_HAS_ONWRITE) ? side->write_done : stream_make_onwrite(vm, side);
            MalNativeFunctionObject *record = mal_value_to_native_function_object(onwrite);
            stream_native_set_flag(state->native, STREAM_FLAG_EXPECT_WRITE_CALLBACK, true);
            if (record->slots[STREAM_ONWRITE_CALLBACK] != callback) stream_done_set(record, STREAM_ONWRITE_CALLBACK, callback);
            return onwrite;
        }
    }
    MalValue previous = state->native != nullptr && state->native->writable
        ? ((MalWritableState *) state->native)->write_done : MAL_VALUE_UNDEFINED;
    if (state->native != nullptr && state->native->writable && stream_native_flag(state->native, STREAM_FLAG_HAS_ONWRITE))
        previous = mal_value_to_native_function_object(previous)->slots[STREAM_ONWRITE_TRANSFORM];
    if (mal_value_is_native_function_object(previous)) {
        MalNativeFunctionObject *done = mal_value_to_native_function_object(previous);
        if (mal_value_to_boolean(done->slots[STREAM_DONE_CALLED])
            && (!mal_value_to_boolean(done->slots[STREAM_DONE_SYNC])
                || done->slots[STREAM_DONE_SIZE] == mal_value_from_i32(-1))) {
            stream_done_set(done, STREAM_DONE_CALLBACK, callback);
            stream_done_set(done, STREAM_DONE_MODE, mal_value_from_i32(mode));
            stream_done_set(done, STREAM_DONE_CALLED, mal_value_new_boolean(false));
            stream_done_set(done, STREAM_DONE_SIZE, mal_value_from_i32(chunk_size));
            stream_done_set(done, STREAM_DONE_SYNC, mal_value_new_boolean(true));
            return previous;
        }
    }
    return stream_write_done_new(vm, self, state, callback, chunk_size, mode);
}

static inline void stream_leave_write_call(StreamView *state, MalValue done) {
    if (stream_is_bound_onwrite(state->native, done)) return;
    stream_done_set(mal_value_to_native_function_object(done), STREAM_DONE_SYNC, MAL_VALUE_FALSE);
}

/* Completes every write of a _writev batch with the batch's result, as Node does. */
static MalValue stream_writev_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalValue roots[] = {
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        argc > 0 ? args[0] : mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalArrayObject *entries = mal_value_to_array_object(roots[0]);
    for (u32 i = 0; i < mal_array_object_length(entries) && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
        stream_call_callback(vm, stream_own(vm, stream_array_at(entries, i), "callback"), roots[1], true);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* One _writev(chunks, callback) call for the queued writes from `index`, as Node's
 * clearBuffer makes. The chunks are the queue's { chunk, encoding, callback } entries. */
static void stream_start_writev(
    MalVm *vm, MalValue receiver, MalValue writev, MalValue queue, u32 index) {
    MalValue roots[] = {
        receiver, writev, queue, stream_new_array(vm), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalArrayObject *source = mal_value_to_array_object(roots[2]);
    MalArrayObject *chunks = mal_value_to_array_object(roots[3]);
    u32 length = mal_array_object_length(source);
    i64 size = 0;
    bool all_buffers = true;
    for (u32 i = index; i < length; i++) {
        MalValue entry = stream_array_at(source, i);
        mal_array_object_store(chunks, mal_key_index(i - index), entry);
        size += stream_i32_own(vm, entry, "size", 1);
        MalValue encoding = stream_own(vm, entry, "encoding");
        all_buffers = all_buffers && mal_value_is_string(encoding)
            && mal_string_equals_ascii(mal_value_to_string(encoding), "buffer");
    }
    stream_set(vm, roots[3], "allBuffers", mal_value_new_boolean(all_buffers));
    roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_static_ascii(vm, (const byte *) "callback"), stream_writev_callback, &roots[3], 1));
    roots[6] = stream_own(vm, roots[0], "_writableState");
    StreamView self = stream_view(vm, roots[0]);
    StreamView state = stream_view(vm, roots[6]);
    i32 write_length = size > INT32_MAX ? INT32_MAX : (i32) size;
    if (state.native != nullptr && state.native->writable) {
        ((MalWritableState *) state.native)->write_length = write_length;
        stream_native_set_flag(state.native, STREAM_FLAG_SYNC, true);
    }
    stream_set_writing(vm, roots[6], true);
    roots[5] = stream_write_done(vm, &self, &state, roots[4], write_length, STREAM_DONE_WRITE);
    MalValue call_args[] = {roots[3], stream_public_onwrite(vm, &state, roots[5])};
    mal_vm_call_value(vm, roots[1], roots[0], call_args, 2);
    if (vm->completion.kind != MAL_COMPLETION_THROW && state.native != nullptr && state.native->writable)
        stream_native_set_flag(state.native, STREAM_FLAG_SYNC, false);
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_leave_write_call(&state, roots[5]);
    mal_gc_unroot(&root);
}

static MalValue stream_default_write(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue roots[] = {
        receiver, argc > 0 ? args[0] : MAL_VALUE_UNDEFINED, argc > 1 ? args[1] : MAL_VALUE_UNDEFINED,
        argc > 2 ? args[2] : MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_load(vm, receiver, STREAM_LOAD_WRITEV_IMPL, &roots[4])) {
        if (mal_value_is_truthy(roots[4])) {
            roots[5] = mal_value_from_object(mal_intrinsic_new_object(vm));
            stream_set(vm, roots[5], "chunk", roots[1]);
            stream_set(vm, roots[5], "encoding", roots[2]);
            roots[6] = stream_new_array(vm);
            stream_array_push(roots[6], roots[5]);
            MalValue call_args[] = {roots[6], roots[3]};
            mal_vm_call_value(vm, roots[4], receiver, call_args, countof(call_args));
        } else {
            stream_unimplemented(vm, "The _write() method is not implemented");
        }
    }
    mal_gc_unroot(&root);
    return MAL_VALUE_UNDEFINED;
}

// The public _write can be called with a callback other than Writable's internal onwrite.
static MalValue stream_transform_write_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *closure = mal_value_to_native_function_object(callee);
    MalValue stream = closure->slots[0];
    MalValue callback = closure->slots[1];
    if (argc > 0 && mal_value_is_truthy(args[0])) {
        mal_vm_call_value(vm, callback, MAL_VALUE_UNDEFINED, args, 1);
        return MAL_VALUE_UNDEFINED;
    }
    if (argc > 1 && !mal_value_is_nil(args[1])) stream_transform_push(vm, stream, args + 1);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    StreamView readable = stream_view(vm, closure->slots[2]);
    StreamView writable = stream_view(vm, closure->slots[3]);
    i32 before = mal_value_to_i32(closure->slots[4]);
    i32 length = stream_view_i32(vm, &readable, STREAM_FIELD_LENGTH, 0);
    if (stream_view_true(vm, &readable, STREAM_FIELD_ENDED)) {
        if (mal_value_is_callable(callback)) mal_vm_enqueue_next_tick(vm, callback);
    } else if (writable.native != nullptr && writable.native->writable
        && !stream_view_true(vm, &writable, STREAM_FIELD_ENDED)
        && length != before && length >= stream_view_i32(vm, &readable, STREAM_FIELD_HIGH_WATER_MARK, 16384)) {
        StreamView self = stream_view(vm, stream);
        stream_set_transform_callback(vm, &self, callback);
    } else {
        mal_vm_call_value(vm, callback, MAL_VALUE_UNDEFINED, nullptr, 0);
    }
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_transform_write(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    StreamView self = stream_view(vm, receiver);
    StreamView readable = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
    MalValue slots[] = {
        receiver, argc > 2 ? args[2] : MAL_VALUE_UNDEFINED, readable.value,
        stream_view_get(vm, &self, STREAM_FIELD_WRITABLE_STATE),
        mal_value_from_i32(stream_view_i32(vm, &readable, STREAM_FIELD_LENGTH, 0)),
    };
    if (!mal_value_is_object(slots[2]) || !mal_value_is_object(slots[3])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Transform._write called on incompatible receiver");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue call_args[] = {
        argc > 0 ? args[0] : MAL_VALUE_UNDEFINED, argc > 1 ? args[1] : MAL_VALUE_UNDEFINED,
        stream_slot_function(vm, "", 2, stream_transform_write_callback, slots, countof(slots)),
    };
    MalValue method = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, call_args, countof(call_args));
    if (stream_view_load(vm, &self, STREAM_FIELD_TRANSFORM_IMPL, STREAM_LOAD_TRANSFORM, &method)) {
        mal_vm_call_value(vm, method, receiver, call_args, countof(call_args));
    }
    mal_gc_unroot(&root);
    return MAL_VALUE_UNDEFINED;
}

static MalCompiledFunction stream_compiled_entry(MalVm *vm, MalValue function) {
    i32 index = mal_vm_compiled_call_index(vm, function);
    return index >= 0 ? vm->call_entries[index] : nullptr;
}

static MalCompiledFunction stream_probe_entry(MalVm *vm, MalWritableState *side, MalValue method) {
    return stream_native_flag(&side->common, STREAM_FLAG_TERMINAL_CALLBACK)
        && side->inspected_callback == stream_compiled_entry(vm, method) ? side->inspected_callback : nullptr;
}

static void stream_call_transform(MalVm *vm, MalWritableState *side, MalValue method, MalValue receiver, const MalValue *args) {
    MalCompiledFunction entry = stream_compiled_entry(vm, method);
    if (entry == nullptr || entry == side->inspected_callback) {
        mal_vm_call_cached_checked(vm, method, receiver, args, 3);
        return;
    }
    MalHostCallback scope = {0};
    mal_vm_call_host_callback(vm, method, receiver, args, 3, &scope);
    side->inspected_callback = entry;
    stream_native_set_flag(&side->common, STREAM_FLAG_TERMINAL_CALLBACK, scope.terminal_argument == 3);
}

static void stream_start_write(
    MalVm *vm, StreamView *self, StreamView *state, MalValue chunk,
    MalValue encoding, MalValue callback, i32 chunk_size, bool known_buffer) {
    MalValue roots[] = {self->value, chunk, encoding, callback, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_object(state->value)) {
        if (state->native != nullptr && state->native->writable) {
            ((MalWritableState *) state->native)->write_length = chunk_size;
            stream_native_set_flag(state->native, STREAM_FLAG_SYNC, true);
        }
        stream_view_set(vm, state, STREAM_FIELD_WRITING, mal_value_new_boolean(true));
    }
    bool loaded = stream_view_load(vm, self, STREAM_FIELD_WRITE_IMPL, STREAM_LOAD_WRITE_IMPL, &roots[5]);
    bool transform = loaded && state->native != nullptr && state->native->writable
        && stream_writable_onwrite_projected(state->native) && stream_is_native(vm, roots[5], stream_transform_write);
    if (transform) {
        stream_transform_begin(vm, self, state->native);
        loaded = stream_view_load(vm, self, STREAM_FIELD_TRANSFORM_IMPL, STREAM_LOAD_TRANSFORM, &roots[5]);
        if (loaded && stream_is_native(vm, roots[5], stream_pass_through_transform)) {
            stream_write_pass_through(vm, self, state, roots[3], chunk_size, roots[1], known_buffer);
            if (vm->completion.kind != MAL_COMPLETION_THROW) stream_native_set_flag(state->native, STREAM_FLAG_SYNC, false);
            mal_gc_unroot(&root);
            return;
        }
    }
    roots[4] = stream_write_done(vm, self, state, roots[3], chunk_size,
        transform ? STREAM_DONE_TRANSFORM : STREAM_DONE_WRITE);
    if (loaded) {
        MalValue call_args[] = {roots[1], roots[2], stream_public_onwrite(vm, state, roots[4])};
        if (transform) stream_call_transform(vm, (MalWritableState *) state->native, roots[5], roots[0], call_args);
        else mal_vm_call_cached_checked(vm, roots[5], roots[0], call_args, countof(call_args));
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW && state->native != nullptr && state->native->writable)
        stream_native_set_flag(state->native, STREAM_FLAG_SYNC, false);
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_leave_write_call(state, roots[4]);
    mal_gc_unroot(&root);
}

// Node's clearBuffer, on the state it started with.
static void stream_process_writes(MalVm *vm, MalValue receiver) {
    StreamView self = stream_view(vm, receiver);
    MalValue state_value = stream_view_get(vm, &self, STREAM_FIELD_WRITABLE_STATE);
    StreamView state = stream_view(vm, state_value);
    if (!mal_value_is_object(state_value) || stream_view_true(vm, &state, STREAM_FIELD_BUFFER_PROCESSING)
        || stream_view_true(vm, &state, STREAM_FIELD_WRITING) || stream_view_i32(vm, &state, STREAM_FIELD_CORKED, 0) > 0
        || stream_view_true(vm, &state, STREAM_FIELD_DESTROYED)
        || stream_view_true(vm, &state, STREAM_FIELD_MAL_CONSTRUCTING)) {
        return;
    }
    MalValue roots[] = {
        receiver, stream_view_get(vm, &state, STREAM_FIELD_MAL_WRITE_QUEUE),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), state_value,
    };
    if (!mal_value_is_array_object(roots[1])) {
        return;
    }
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    i32 raw_index = stream_view_i32(vm, &state, STREAM_FIELD_MAL_WRITE_INDEX, 0);
    u32 index = raw_index > 0 ? (u32) raw_index : 0;
    MalArrayObject *queue = mal_value_to_array_object(roots[1]);
    stream_view_set(vm, &state, STREAM_FIELD_BUFFER_PROCESSING, mal_value_new_boolean(true));
    if (mal_array_object_length(queue) - index > 1 && stream_load(vm, roots[0], STREAM_LOAD_WRITEV_IMPL, &roots[2])
        && mal_value_is_callable(roots[2])) {
        u32 length = mal_array_object_length(queue);
        stream_view_set(vm, &state, STREAM_FIELD_MAL_WRITE_INDEX, mal_value_from_i32((i32) length));
        stream_start_writev(vm, roots[0], roots[2], roots[1], index);
        index = length;
    }
    while (index < mal_array_object_length(queue) && vm->completion.kind != MAL_COMPLETION_THROW
           && !stream_view_true(vm, &state, STREAM_FIELD_WRITING)) {
        roots[2] = stream_array_at(queue, index++);
        stream_view_set(vm, &state, STREAM_FIELD_MAL_WRITE_INDEX, mal_value_from_i32((i32) index));
        roots[3] = stream_own(vm, roots[2], "chunk");
        roots[4] = stream_own(vm, roots[2], "encoding");
        MalValue callback = stream_own(vm, roots[2], "callback");
        i32 chunk_size = stream_i32_own(vm, roots[2], "size", 1);
        stream_start_write(vm, &self, &state, roots[3], roots[4], callback, chunk_size, false);
        if (vm->completion.kind == MAL_COMPLETION_THROW || stream_view_true(vm, &state, STREAM_FIELD_WRITING)
            || stream_view_true(vm, &state, STREAM_FIELD_DESTROYED)) break;
    }
    if (index >= mal_array_object_length(queue) && index != 0) {
        mal_array_object_set_length(queue, 0);
        stream_view_set(vm, &state, STREAM_FIELD_MAL_WRITE_INDEX, mal_value_from_i32(0));
    }
    stream_view_set(vm, &state, STREAM_FIELD_BUFFER_PROCESSING, mal_value_new_boolean(false));
    mal_gc_unroot(&root);
}

/* What stream_process_writes requires to start the next queued write at once, with an
 * empty queue so that write would be the one just requested. */
static bool stream_write_can_start(MalVm *vm, StreamView *self, StreamView *state) {
    MalValue queue = stream_view_get(vm, state, STREAM_FIELD_MAL_WRITE_QUEUE);
    return (mal_value_is_undefined(queue)
            || (mal_value_is_array_object(queue) && mal_array_object_length(mal_value_to_array_object(queue)) == 0))
        && !stream_view_true(vm, state, STREAM_FIELD_BUFFER_PROCESSING)
        && !stream_view_true(vm, state, STREAM_FIELD_WRITING) && stream_view_i32(vm, state, STREAM_FIELD_CORKED, 0) <= 0
        && !stream_view_true(vm, state, STREAM_FIELD_DESTROYED)
        && !stream_view_true(vm, state, STREAM_FIELD_MAL_CONSTRUCTING);
}

static MalShape *stream_write_record_shape(MalVm *vm) {
    struct MalNodeStreamCaches *caches = stream_caches(vm);
    if (caches != nullptr && caches->write_record_shape != nullptr) return caches->write_record_shape;
    MalString *keys[] = {
        mal_intrinsic_static_ascii(vm, (const byte *) "chunk"),
        mal_intrinsic_static_ascii(vm, (const byte *) "encoding"),
        mal_intrinsic_static_ascii(vm, (const byte *) "callback"),
        mal_intrinsic_static_ascii(vm, (const byte *) "size"),
    };
    MalShape *shape = mal_shape_from_string_keys(&vm->heap, keys, countof(keys));
    if (caches != nullptr) caches->write_record_shape = shape;
    return shape;
}

static void stream_enqueue_write(
    MalVm *vm, StreamView *state, MalValue chunk,
    MalValue encoding, MalValue callback, i32 chunk_size) {
    MalValue roots[] = {
        state->value, chunk, encoding, callback,
        stream_view_get(vm, state, STREAM_FIELD_MAL_WRITE_QUEUE), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // A replacement `_writableState` starts its own queue.
    if (!mal_value_is_array_object(roots[4])) {
        roots[4] = stream_new_array(vm);
        stream_view_set(vm, state, STREAM_FIELD_MAL_WRITE_QUEUE, roots[4]);
    }
    MalShape *shape = stream_write_record_shape(vm);
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    const MalValue fields[] = {roots[1], roots[2], roots[3], mal_value_from_i32(chunk_size)};
    roots[5] = mal_value_from_object(mal_object_new_shaped(
        &vm->heap, prototype, shape, fields, countof(fields)));
    MalArrayObject *queue = mal_value_to_array_object(roots[4]);
    mal_array_object_store(queue, mal_key_index(mal_array_object_length(queue)), roots[5]);
    mal_gc_unroot(&root);
}

static bool stream_decode_write_chunk(
    MalVm *vm, MalValue state, MalValue *chunk, MalValue *encoding) {
    if (!mal_value_is_string(*chunk)
        || !stream_truthy_own(vm, state, "decodeStrings")) {
        return true;
    }
    if (mal_value_is_undefined(
            vm->intrinsics[MAL_INTRINSIC_NODE_BUFFER_CONSTRUCTOR])) {
        mal_node_buffer_ensure(vm);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return false;
        }
    }
    MalValue roots[] = {
        state, *chunk, *encoding,
        vm->intrinsics[MAL_INTRINSIC_NODE_BUFFER_CONSTRUCTOR],
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!stream_get(vm, roots[3], "from", &roots[4])) {
        mal_gc_unroot(&root);
        return false;
    }
    MalCompletion completion = mal_vm_call_value(
        vm, roots[4], roots[3], roots + 1, 2);
    if (completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root);
        return false;
    }
    roots[5] = completion.value;
    *chunk = roots[5];
    *encoding = mal_value_from_string(
        vm->hot_intrinsic_keys[MAL_HOT_KEY_READABLE_BUFFER]);
    mal_gc_unroot(&root);
    return true;
}

/*
 * stream_view_load's answer when reading it runs no code: an own data slot, or a hit in
 * a way of the name's inline cache that already serves the receiver's shape.
 */
static bool stream_view_peek(MalVm *vm, StreamView *view, StreamField field, StreamLoad name, MalValue *out) {
    MalObject *object = view->object;
    if (object == nullptr) return false;
    if (view->layout->shape == object->shape && view->layout->slots[field] >= 0) {
        *out = mal_object_field_load_shaped(object, (u32) view->layout->slots[field]);
        return true;
    }
    MalInlineCache *ways = vm->node_stream_caches->sites[name];
    for (usize way = 0; way < STREAM_LOAD_WAYS; way++) {
        if (ways[way].shape == object->shape) return mal_vm_property_try_load_static_method(vm, view->value, &ways[way], out);
    }
    return false;
}

// The flags that keep a byte chunk from going straight to _write.
#define STREAM_WRITE_READY_BLOCKERS                                                                     \
    ((1ull << STREAM_FLAG_OBJECT_MODE) | (1ull << STREAM_FLAG_ENDING) | (1ull << STREAM_FLAG_DESTROYED) \
     | (1ull << STREAM_FLAG_WRITING) | (1ull << STREAM_FLAG_BUFFER_PROCESSING) \
     | (1ull << STREAM_FLAG_MAL_CONSTRUCTING))

static bool stream_write_has_room(MalVm *vm, StreamView *state) {
    if (state->native != nullptr && state->native->writable) {
        MalValue *data = stream_state_data(state->native);
        if (data != nullptr && data[STREAM_WRITABLE_DATA_LENGTH] == mal_value_from_i32(0)) return true;
    }
    i32 mark = stream_view_i32(vm, state, STREAM_FIELD_HIGH_WATER_MARK, 16384);
    i32 remaining = stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0);
    if (remaining == 0 || remaining < mark) return true;
    stream_view_set(vm, state, STREAM_FIELD_NEED_DRAIN, MAL_VALUE_TRUE);
    return false;
}

typedef struct {
    MalHostCallback scope;
    MalWritableState *side;
    MalValue done;
    i32 bytes;
} StreamWriteCall;

static bool stream_can_forward_onwrite(StreamWriteCall *offer, MalValue callee, i32 argc) {
    if (argc != 0 || callee != offer->done) return false;
    MalStreamStateObject *state = &offer->side->common;
    const u64 mask = (1ull << STREAM_FLAG_WRITING) | (1ull << STREAM_FLAG_EXPECT_WRITE_CALLBACK) | (1ull << STREAM_FLAG_SYNC) | (1ull << STREAM_FLAG_NEED_DRAIN);
    MalValue *data = stream_state_data(state);
    return data != nullptr && (state->flags & mask) == (mask & ~(1ull << STREAM_FLAG_NEED_DRAIN))
        && data[STREAM_WRITABLE_DATA_LENGTH] == mal_value_from_i32(offer->bytes);
}

static MalValue stream_complete_forwarded_write(StreamWriteCall *offer) {
    MalStreamStateObject *state = &offer->side->common;
    stream_state_data(state)[STREAM_WRITABLE_DATA_LENGTH] = mal_value_from_i32(0);
    state->flags &= ~((1ull << STREAM_FLAG_WRITING) | (1ull << STREAM_FLAG_EXPECT_WRITE_CALLBACK));
    return MAL_VALUE_UNDEFINED;
}

#if !MAL_REALMS
static void stream_onwrite_microtask(MalVm *vm, void *data, MalValue onwrite, bool rejected) {
    (void) data; (void) rejected;
    // The job roots onwrite. Its native body can hold unrooted stream temporaries.
    stream_clear_completion(vm);
    vm->gc_native_frames++;
    stream_onwrite(vm, MAL_VALUE_UNDEFINED, nullptr, 0, MAL_VALUE_UNDEFINED, onwrite);
    vm->gc_native_frames--;
}
#endif

static MalValue stream_try_forward_onwrite(MalHostCallback *scope, MalVm *vm, MalValue callee, MalValue receiver,
    const MalValue *args, i32 argc) {
    StreamWriteCall *offer = (StreamWriteCall *) scope;
    if (argc == 1 && args[0] == offer->done && stream_is_native(vm, callee, mal_web_queue_microtask)
        && stream_is_native(vm, offer->done, stream_onwrite)) {
#if MAL_REALMS
        return mal_web_queue_microtask(vm, receiver, args, argc, MAL_VALUE_UNDEFINED, callee);
#else
        (void) receiver;
        mal_vm_enqueue_host_job(vm, stream_onwrite_microtask, nullptr, false, offer->done);
        return MAL_VALUE_UNDEFINED;
#endif
    }
    return stream_can_forward_onwrite(offer, callee, argc) ? stream_complete_forwarded_write(offer) : MAL_VALUE_EMPTY;
}

/*
 * Writable.prototype.write of a byte chunk that a native state starts at once, with
 * nothing queued, in flight, corked, ended or destroyed, into a _write or _transform
 * found without running code. It takes stream_write_chunk's and stream_start_write's
 * steps in their order; the method is only read earlier, which nothing between can
 * observe. False, having changed nothing, leaves the write to them.
 */
static bool stream_write_ready(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue *result) {
    if (argc < 1 || !mal_value_is_typed_array_object(args[0]) || !mal_value_to_typed_array_object(args[0])->is_buffer) {
        return false;
    }
    StreamView self = stream_view(vm, receiver);
    StreamView state = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_WRITABLE_STATE));
    MalStreamStateObject *native = state.native;
    MalValue *data = native != nullptr ? stream_state_data(native) : nullptr;
    if (data == nullptr || !native->writable || (native->flags & STREAM_WRITE_READY_BLOCKERS) != 0) return false;
    MalValue chunk = args[0];
    MalValue callback = mal_value_new_undefined();
    if (argc > 1 && mal_value_is_callable(args[1])) callback = args[1];
    else if (argc > 2 && mal_value_is_callable(args[2])) callback = args[2];
    MalValue queue = ((MalWritableState *) native)->write_queue;
    if (!mal_value_is_undefined(queue)
        && !(mal_value_is_array_object(queue) && mal_array_object_length(mal_value_to_array_object(queue)) == 0)) {
        return false;
    }
    MalValue corked = data[STREAM_WRITABLE_DATA_CORKED];
    u32 bytes;
    if ((mal_value_is_int32(corked) && mal_value_to_i32(corked) > 0)
        || !stream_buffer_length(mal_value_to_typed_array_object(chunk), &bytes)) {
        return false;
    }
    MalValue method;
    if (!stream_view_peek(vm, &self, STREAM_FIELD_WRITE_IMPL, STREAM_LOAD_WRITE_IMPL, &method)
        || !mal_value_is_callable(method)) return false;
    bool transform = stream_native_flag(native, STREAM_FLAG_MAL_TRANSFORM);
    if (transform) {
        if (!stream_writable_onwrite_projected(native) || !stream_is_native(vm, method, stream_transform_write)
            || !stream_view_peek(vm, &self, STREAM_FIELD_TRANSFORM_IMPL, STREAM_LOAD_TRANSFORM, &method)
            || !mal_value_is_callable(method)) return false;
    } else if (stream_is_native(vm, method, stream_default_write)) {
        return false;
    }
    i32 chunk_size = bytes > INT32_MAX ? INT32_MAX : (i32) bytes;
    MalValue length = data[STREAM_WRITABLE_DATA_LENGTH];
    i32 buffered = mal_value_is_int32(length) ? mal_value_to_i32(length) : 0;
    stream_state_data_store(
        native, data, STREAM_WRITABLE_DATA_LENGTH,
        mal_value_from_i32(chunk_size > INT32_MAX - buffered ? INT32_MAX : buffered + chunk_size));
    ((MalWritableState *) native)->write_length = chunk_size;
    native->flags |= (1ull << STREAM_FLAG_WRITING) | (1ull << STREAM_FLAG_SYNC);
    // The caller roots the stream, the chunk and the callback; the done function holds the callback.
    MalValue roots[] = {state.value, method, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalWritableState *side = (MalWritableState *) native;
    if (transform && stream_is_native(vm, roots[1], stream_pass_through_transform)) {
        // PassThrough's _transform calls back at once with the chunk, and no code sees its done function.
        stream_write_pass_through(vm, &self, &state, callback, chunk_size, chunk, true);
    } else {
        if (transform) stream_transform_begin(vm, &self, native);
        roots[2] = stream_write_done(vm, &self, &state, callback, chunk_size,
            transform ? STREAM_DONE_TRANSFORM : STREAM_DONE_WRITE);
        MalValue call_args[] = {chunk, mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_READABLE_BUFFER]), stream_public_onwrite(vm, &state, roots[2])};
        i16 slot = self.object != nullptr && self.layout->shape == self.object->shape
            ? self.layout->slots[STREAM_FIELD_WRITABLE_STATE] : -1;
        if (mal_value_is_undefined(callback) && mal_value_is_function_object(roots[1]) && slot >= 0
            && ((MalWritableState *) native)->owner == receiver && mal_object_field_load_shaped(self.object, (u32) slot) == state.value
            && stream_is_bound_onwrite(native, roots[2])) {
            StreamWriteCall offer = {.scope = {.try_call=stream_try_forward_onwrite}, .side=(MalWritableState *) native,
                .done=roots[2], .bytes=(i32) bytes};
            mal_vm_call_host_callback(vm, roots[1], receiver, call_args, countof(call_args), &offer.scope);
            side->inspected_callback = stream_compiled_entry(vm, roots[1]);
            stream_native_set_flag(native, STREAM_FLAG_TERMINAL_CALLBACK, offer.scope.terminal_argument == 3);
        } else if (transform) stream_call_transform(vm, side, roots[1], receiver, call_args);
        else mal_vm_call_cached_checked(vm, roots[1], receiver, call_args, countof(call_args));
        if (vm->completion.kind != MAL_COMPLETION_THROW) stream_leave_write_call(&state, roots[2]);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_native_set_flag(native, STREAM_FLAG_SYNC, false);
    bool below = stream_write_has_room(vm, &state);
    mal_gc_unroot(&root);
    *result = mal_value_new_boolean(below);
    return true;
}

static MalValue stream_route_call(MalVm *vm, StreamFlowRoute *route, const MalValue *chunk,
    MalValue encoding, i32 bytes, bool stable) {
    MalWritableState *side = route->side;
    MalStreamStateObject *native = &side->common;
    stream_state_data(native)[STREAM_WRITABLE_DATA_LENGTH] = mal_value_from_i32(bytes);
    side->write_length = bytes;
    native->flags |= (1ull << STREAM_FLAG_WRITING) | (1ull << STREAM_FLAG_SYNC) | (1ull << STREAM_FLAG_EXPECT_WRITE_CALLBACK);
    MalValue args[] = {*chunk, encoding, route->pins[STREAM_FLOW_ONWRITE]};
    MalHostForwarding forwarding = {0};
    StreamWriteCall offer = {.scope = {.try_call=stable ? stream_try_forward_onwrite : nullptr,
        .forwarding=stable ? &forwarding : nullptr}, .side=side, .done=args[2], .bytes=bytes};
    if (stable && mal_value_is_function_object(route->pins[STREAM_FLOW_CONSUMER])) {
        MalValue leaf = route->pins[STREAM_FLOW_CONSUMER];
        MalHostCallback probe = {.probe_only=true};
        MalValue value = route->leaf_entry(vm, MAL_VALUE_UNDEFINED, args + route->first_argument, route->argument_count,
            MAL_VALUE_UNDEFINED, mal_value_to_function_object(leaf)->creation_env, leaf, &probe);
        if (!mal_value_is_empty(value)) {
            stream_complete_forwarded_write(&offer);
            stream_native_set_flag(native, STREAM_FLAG_SYNC, false);
            route->ready = true;
            return MAL_VALUE_TRUE;
        }
        route->pins[STREAM_FLOW_CONSUMER] = MAL_VALUE_UNDEFINED;
    }
    mal_vm_call_host_callback(vm, route->pins[STREAM_FLOW_WRITE], route->pins[STREAM_FLOW_DESTINATION], args, countof(args), &offer.scope);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    stream_native_set_flag(native, STREAM_FLAG_SYNC, false);
    if (stable && offer.scope.handled && !stream_native_flag(native, STREAM_FLAG_EXPECT_WRITE_CALLBACK)
        && vm->completion.kind != MAL_COMPLETION_THROW) {
        if (forwarding.entry != nullptr && forwarding.completion_argument == 2 && forwarding.first_argument <= 3 - forwarding.argument_count) {
            route->pins[STREAM_FLOW_CONSUMER] = forwarding.callee;
            route->leaf_entry = forwarding.entry;
            route->first_argument = forwarding.first_argument;
            route->argument_count = forwarding.argument_count;
        }
        route->ready = true;
        return MAL_VALUE_TRUE;
    }
    StreamView state = {.value=route->pins[STREAM_FLOW_STATE], .native=native};
    bool room = stream_write_has_room(vm, &state);
    return mal_value_new_boolean(room && !stream_native_flag(native, STREAM_FLAG_DESTROYED) && mal_value_is_nil(native->errored));
}

static bool stream_route_write(MalVm *vm, StreamFlowRoute *route, const MalValue *chunk, i32 known_bytes, MalValue *written) {
    MalValue encoding = MAL_VALUE_UNDEFINED;
    u32 bytes = 1;
    if (route->objects) {
        if (mal_value_is_null(*chunk)) return false;
    } else {
        if (known_bytes > 0) bytes = (u32) known_bytes;
        else if (!mal_value_is_typed_array_object(*chunk) || !mal_value_to_typed_array_object(*chunk)->is_buffer
            || !stream_buffer_length(mal_value_to_typed_array_object(*chunk), &bytes) || bytes > INT32_MAX) return false;
        encoding = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_READABLE_BUFFER]);
    }
    *written = stream_route_call(vm, route, chunk, encoding, (i32) bytes, true);
    return true;
}

// A Transform can consume a Buffer synchronously without ever allocating a done function.
static __attribute__((noinline)) MalValue stream_pipe_start_buffer(
    MalVm *vm, StreamView *self, StreamView *state, MalValue chunk, MalValue encoding, i32 bytes) {
    stream_start_write(vm, self, state, chunk, encoding, MAL_VALUE_UNDEFINED, bytes, true);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    bool below = stream_write_has_room(vm, state);
    return mal_value_new_boolean(below && !stream_native_flag(state->native, STREAM_FLAG_DESTROYED)
        && mal_value_is_nil(state->native->errored));
}

static bool stream_pipe_writable_idle(MalStreamStateObject *native) {
    const u64 blocked = (1ull << STREAM_FLAG_SYNC) | (STREAM_WRITE_READY_BLOCKERS & ~(1ull << STREAM_FLAG_OBJECT_MODE))
        | (1ull << STREAM_FLAG_ENDED) | (1ull << STREAM_FLAG_FINISHED)
        | (1ull << STREAM_FLAG_NEED_DRAIN) | (1ull << STREAM_FLAG_ERROR_EMITTED) | (1ull << STREAM_FLAG_MAL_FINAL_STARTED)
        | (1ull << STREAM_FLAG_MAL_PREFINISHED);
    return native != nullptr && native->writable && (native->flags & blocked) == 0 && mal_value_is_nil(native->errored);
}

typedef struct {
    MalHostCallback scope;
    StreamFlowRoute *route;
    MalValue input;
    u32 next;
    i32 bytes;
} StreamTransformCall;

static bool stream_probe_transform_chunk(MalVm *vm, StreamFlowRoute *route, u32 index, MalValue chunk) {
    u32 bytes;
    if (!mal_value_is_typed_array_object(chunk) || !mal_value_to_typed_array_object(chunk)->is_buffer
        || !stream_buffer_length(mal_value_to_typed_array_object(chunk), &bytes) || bytes == 0 || bytes > INT32_MAX)
        return false;
    return stream_probe_transform_stage(vm, route, index, chunk, (i32) bytes);
}

static MalValue stream_probe_transform_push(MalVm *vm, StreamTransformCall *call, MalValue chunk) {
    bool delivered = chunk == call->input
        ? stream_probe_transform_stage(vm, call->route, call->next, chunk, call->bytes)
        : stream_probe_transform_chunk(vm, call->route, call->next, chunk);
    return delivered ? MAL_VALUE_UNDEFINED : MAL_VALUE_EMPTY;
}

static MalValue stream_probe_transform_output(MalHostCallback *scope, MalVm *vm, MalValue callee, MalValue receiver,
    const MalValue *args, i32 argc) {
    (void) receiver;
    if (callee != MAL_VALUE_UNDEFINED || (argc > 0 && !mal_value_is_nil(args[0]))) return MAL_VALUE_EMPTY;
    if (argc < 2 || mal_value_is_nil(args[1])) return MAL_VALUE_UNDEFINED;
    return stream_probe_transform_push(vm, (StreamTransformCall *) scope, args[1]);
}

static MalValue stream_probe_sink_done(MalHostCallback *scope, MalVm *vm, MalValue callee, MalValue receiver,
    const MalValue *args, i32 argc) {
    (void) vm; (void) receiver; (void) args;
    StreamFlowRoute *route = ((StreamTransformCall *) scope)->route;
    return argc == 0 && callee == route->pins[STREAM_FLOW_ONWRITE] ? MAL_VALUE_UNDEFINED : MAL_VALUE_EMPTY;
}

static MalValue stream_probe_mapped_view(MalVm *vm, StreamTransformCall *call, MalValue callee,
    MalValue receiver, const MalValue *args, i32 argc) {
    // Once a view exists, the outer write can always finish by pushing that
    // same view normally. A nested probe still has to be able to roll back.
    if (call->next != 1) return MAL_VALUE_EMPTY;
    MalValue output = mal_node_buffer_try_subarray(vm, callee, receiver, args, argc);
    if (mal_value_is_empty(output)) return MAL_VALUE_EMPTY;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    // The guarded call just constructed this fixed Buffer without running JavaScript.
    u32 bytes = mal_value_to_typed_array_object(output)->length;
    if (bytes == 0 || bytes > INT32_MAX || !stream_probe_transform_stage(vm, call->route, call->next, output, (i32) bytes))
        call->route->pins[STREAM_FLOW_MAPPED_OUTPUT] = output;
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_probe_call_then_done(MalHostCallback *scope, MalVm *vm, MalValue callee, MalValue receiver,
    const MalValue *args, i32 argc, MalValue done, const MalValue *done_args, i32 done_argc) {
    StreamTransformCall *call = (StreamTransformCall *) scope;
    if (done != MAL_VALUE_UNDEFINED) return MAL_VALUE_EMPTY;
    if (done_argc == 0) {
        MalValue state = call->route->pins[STREAM_FLOW_MIDDLE + 2 * (call->next - 1)];
        if (argc != 1 || receiver != ((MalWritableState *) mal_value_to_heap(state))->owner
            || !stream_is_native(vm, callee, stream_push)) return MAL_VALUE_EMPTY;
        return stream_probe_transform_push(vm, call, args[0]);
    }
    if (done_argc != 2 || !mal_value_is_nil(done_args[0]) || done_args[1] != MAL_VALUE_EMPTY) return MAL_VALUE_EMPTY;
    return stream_probe_mapped_view(vm, call, callee, receiver, args, argc);
}

static MalValue stream_probe_mapped_push(MalHostCallback *scope, MalVm *vm, MalValue callee, MalValue receiver,
    const MalValue *args, i32 argc, MalValue push, MalValue target, MalValue done) {
    StreamTransformCall *call = (StreamTransformCall *) scope;
    MalValue state = call->route->pins[STREAM_FLOW_MIDDLE + 2 * (call->next - 1)];
    if (done != MAL_VALUE_UNDEFINED || target != ((MalWritableState *) mal_value_to_heap(state))->owner
        || !stream_is_native(vm, push, stream_push)) return MAL_VALUE_EMPTY;
    return stream_probe_mapped_view(vm, call, callee, receiver, args, argc);
}

static const MalHostCallSequence stream_transform_sequence = {
    .call_then_done = stream_probe_call_then_done,
    .map_then_call_then_done = stream_probe_mapped_push,
};

/*
 * Every stage enters with its own input length and stays in flight through the
 * downstream call. A guard miss unwinds its state and the callbacks' numeric
 * writes before the ordinary flow can call user code.
 */
static bool stream_probe_transform_stage(MalVm *vm, StreamFlowRoute *route, u32 index, MalValue chunk, i32 bytes) {
    bool terminal = index == route->middle_count;
    MalWritableState *side = terminal ? route->side
        : (MalWritableState *) mal_value_to_heap(route->pins[STREAM_FLOW_MIDDLE + 2 * index]);
    const u64 writing = (1ull << STREAM_FLAG_WRITING) | (1ull << STREAM_FLAG_SYNC)
        | (terminal ? 1ull << STREAM_FLAG_EXPECT_WRITE_CALLBACK : 0);
    MalValue *data = stream_state_data(&side->common);
    data[STREAM_WRITABLE_DATA_LENGTH] = mal_value_from_i32((i32) bytes);
    i32 previous_length = side->write_length;
    side->write_length = (i32) bytes;
    side->common.flags |= writing;
    MalValue function = terminal ? route->pins[STREAM_FLOW_WRITE] : route->pins[STREAM_FLOW_MIDDLE + 2 * index + 1];
    bool complete;
    if (function == MAL_VALUE_UNDEFINED) {
        complete = stream_probe_transform_stage(vm, route, index + 1, chunk, bytes);
    } else {
        MalValue args[] = {chunk, mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_READABLE_BUFFER]),
            terminal ? route->pins[STREAM_FLOW_ONWRITE] : MAL_VALUE_UNDEFINED};
        StreamTransformCall offer = {
            .scope = {
                .try_call = terminal ? stream_probe_sink_done : stream_probe_transform_output,
                .sequence = terminal ? nullptr : &stream_transform_sequence,
                .probe_only = true,
            },
            .route = route, .input = chunk, .next = index + 1, .bytes = bytes,
        };
        MalCompiledFunction entry = terminal ? route->leaf_entry : route->middle_entries[index];
        entry(vm, side->owner, args, countof(args), MAL_VALUE_UNDEFINED,
            mal_value_to_function_object(function)->creation_env, function, &offer.scope);
        complete = offer.scope.handled;
    }
    data[STREAM_WRITABLE_DATA_LENGTH] = mal_value_from_i32(0);
    side->common.flags &= ~writing;
    if (!complete) side->write_length = previous_length;
    else if (!terminal) side->transform_length = 0;
    return complete;
}

static __attribute__((noinline)) MalValue stream_finish_mapped_output(MalVm *vm, StreamFlowRoute *route) {
    MalValue state_value = route->pins[STREAM_FLOW_MIDDLE];
    MalWritableState *side = (MalWritableState *) mal_value_to_heap(state_value);
    MalStreamStateObject *state = &side->common;
    i32 bytes = side->write_length;
    // The failed downstream probe restored its writes. The outer Transform
    // has already produced the view, so continue from push().
    state->flags |= (1ull << STREAM_FLAG_WRITING) | (1ull << STREAM_FLAG_SYNC);
    stream_state_data(state)[STREAM_WRITABLE_DATA_LENGTH] = mal_value_from_i32(bytes);
    stream_write_complete(vm, state_value, state, side->owner, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        bytes, route->pins[STREAM_FLOW_MAPPED_OUTPUT], true);
    route->pins[STREAM_FLOW_MAPPED_OUTPUT] = MAL_VALUE_UNDEFINED;
    route->transform_missed = true;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    stream_native_set_flag(state, STREAM_FLAG_SYNC, false);
    StreamView view = {.value = state_value, .native = state};
    return mal_value_new_boolean(stream_write_has_room(vm, &view) && !stream_native_flag(state, STREAM_FLAG_DESTROYED)
        && mal_value_is_nil(state->errored));
}

static bool stream_prepare_transform_route(MalVm *vm, StreamFlowRoute *route, StreamView self,
    MalStreamStateObject *native) {
    if (!mal_vm_leaf_unobserved(vm) || !mal_vm_leaf_stack_available(vm)) return false;
    MalValue *middle = route->pins + STREAM_FLOW_MIDDLE;
    for (u32 count = 0; ; count++) {
        MalWritableState *side = (MalWritableState *) native;
        if (!stream_writable_onwrite_projected(native)) return false;
        MalValue method;
        if (!stream_view_peek(vm, &self, STREAM_FIELD_WRITE_IMPL, STREAM_LOAD_WRITE_IMPL, &method)) return false;
        if (!stream_native_flag(native, STREAM_FLAG_MAL_TRANSFORM)) {
            MalCompiledFunction entry = stream_probe_entry(vm, side, method);
            if (entry == nullptr || !stream_native_flag(native, STREAM_FLAG_HAS_ONWRITE)
                || mal_value_to_native_function_object(side->write_done)->slots[STREAM_ONWRITE_CALLBACK] != MAL_VALUE_UNDEFINED)
                return false;
            route->pins[STREAM_FLOW_WRITE] = method;
            route->pins[STREAM_FLOW_DESTINATION] = self.value;
            route->pins[STREAM_FLOW_STATE] = mal_value_from_object(&native->object);
            route->pins[STREAM_FLOW_ONWRITE] = side->write_done;
            route->side = side;
            route->leaf_entry = entry;
            return true;
        }
        if (count >= STREAM_FLOW_MIDDLE_LIMIT || !stream_is_native(vm, method, stream_transform_write)
            || !stream_view_peek(vm, &self, STREAM_FIELD_TRANSFORM_IMPL, STREAM_LOAD_TRANSFORM, &method)) return false;
        route->middle_count = count + 1;
        middle[2 * count] = mal_value_from_object(&native->object);
        if (stream_is_native(vm, method, stream_pass_through_transform)) {
            middle[2 * count + 1] = MAL_VALUE_UNDEFINED;
        } else {
            route->middle_entries[count] = stream_probe_entry(vm, side, method);
            if (route->middle_entries[count] == nullptr) return false;
            middle[2 * count + 1] = method;
        }
        if (!stream_view_peek(vm, &self, STREAM_FIELD_PUSH_PUBLIC, STREAM_LOAD_PUSH, &method)
            || !stream_is_native(vm, method, stream_push) || stream_flow_frame(vm, self.value) != nullptr)
            return false;
        i16 slot = self.layout->slots[STREAM_FIELD_READABLE_STATE];
        if (slot < 0) return false;
        MalStreamStateObject *readable = stream_state_native(mal_object_field_load_shaped(self.object, (u32) slot));
        MalValue *read_data = readable != nullptr && !readable->writable ? stream_state_data(readable) : nullptr;
        const u64 required = STREAM_PUSH_FLOW_FLAGS | (1ull << STREAM_FLAG_MAL_READ_SCHEDULED);
        const u64 mask = STREAM_PUSH_FLOW_MASK | required | (1ull << STREAM_FLAG_READING) | (1ull << STREAM_FLAG_MAL_READING);
        if (read_data == nullptr || (readable->flags & mask) != required || mal_value_is_object(readable->decoder)
            || read_data[STREAM_READABLE_DATA_LENGTH] != mal_value_from_i32(0) || mal_value_is_undefined(readable->pipe_on_data)) return false;
        bool ordinary = false;
        if (mal_node_events_flow_listener(vm, self.value, &ordinary) != readable->pipe_on_data || !ordinary) return false;
        MalValue dest = mal_value_to_native_function_object(readable->pipe_on_data)->slots[STREAM_PIPE_DESTINATION];
        // Transform.push emits 'data', whose pipe listener calls the public write.
        self = stream_view(vm, dest);
        if (self.object == nullptr || !stream_is_native(vm, stream_peek_method(vm, dest, STREAM_LOAD_WRITE), stream_write)) return false;
        slot = self.layout->slots[STREAM_FIELD_WRITABLE_STATE];
        if (slot < 0) return false;
        native = stream_state_native(mal_object_field_load_shaped(self.object, (u32) slot));
        if (!stream_pipe_writable_idle(native)) return false;
        side = (MalWritableState *) native;
        MalValue *data = stream_state_data(native);
        if (data == nullptr || (native->flags & ((1ull << STREAM_FLAG_OBJECT_MODE) | (1ull << STREAM_FLAG_EXPECT_WRITE_CALLBACK)))
            || side->owner != dest || mal_value_is_array_object(side->end_callbacks)
            || data[STREAM_WRITABLE_DATA_LENGTH] != mal_value_from_i32(0) || data[STREAM_WRITABLE_DATA_CORKED] != mal_value_from_i32(0)
            || !(mal_value_is_undefined(side->write_queue)
                || (mal_value_is_array_object(side->write_queue) && mal_value_to_array_object(side->write_queue)->length == 0))) return false;
    }
}

// Node's writeKnownBuffer hands a sole pipe destination its next Buffer after the first write.
static bool stream_pipe_write_idle(
    MalVm *vm, MalValue dest, const MalValue *chunk, bool byte_flow, bool *ordinary_emit,
    MalValue *live, StreamFlowRoute *route, MalValue *result) {
    if (!mal_value_is_heap_type(dest, MAL_HEAP_OBJECT)) return false;
    MalObject *sink = mal_value_to_object(dest);
    const StreamLayout *layout = vm->node_stream_caches->pipe_layout;
    if (layout == nullptr || layout->shape != sink->shape) {
        layout = stream_layout_for(vm, sink->shape);
        vm->node_stream_caches->pipe_layout = layout;
    }
    i16 state_slot = layout == nullptr ? -1 : layout->slots[STREAM_FIELD_WRITABLE_STATE];
    MalValue state_value;
    if (state_slot >= 0) {
        state_value = mal_object_field_load_shaped(sink, (u32) state_slot);
    } else {
        if (!byte_flow) return false;
        // A public getter may change the listener or emit before writeKnownBuffer declines.
        *ordinary_emit = false;
        state_value = stream_public_state_slow(vm, dest, true);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            *result = MAL_VALUE_UNDEFINED;
            return true;
        }
        layout = stream_layout_for(vm, sink->shape);
    }
    MalStreamStateObject *native = stream_state_native(state_value);
    StreamView state = {.value = state_value, .native = native};
    if (!stream_pipe_writable_idle(native)) return false;
    MalWritableState *side = (MalWritableState *) native;
    MalValue *data = stream_state_data(native);
    if (mal_value_is_array_object(side->end_callbacks)) return false;
    if (data != nullptr) {
        if (data[STREAM_WRITABLE_DATA_LENGTH] != mal_value_from_i32(0)
            || data[STREAM_WRITABLE_DATA_CORKED] != mal_value_from_i32(0)) return false;
    } else {
        if (!byte_flow || stream_native_flag(native, STREAM_FLAG_OBJECT_MODE)) return false;
        *ordinary_emit = false;
        live[0] = state_value;
        MalValue length;
        if (!stream_get(vm, state_value, "length", &length)) {
            *result = MAL_VALUE_UNDEFINED;
            return true;
        }
        if (length != mal_value_from_i32(0) || stream_view_i32(vm, &state, STREAM_FIELD_CORKED, 0) != 0
            || !stream_pipe_writable_idle(native)) return false;
        layout = stream_layout_for(vm, sink->shape);
    }
    if (!mal_value_is_undefined(side->write_queue)
        && !(mal_value_is_array_object(side->write_queue) && mal_value_to_array_object(side->write_queue)->length == 0)) return false;
    u32 bytes = 1;
    MalValue encoding = MAL_VALUE_UNDEFINED;
    if (stream_native_flag(native, STREAM_FLAG_OBJECT_MODE)) {
        if (byte_flow || !*ordinary_emit || mal_value_is_null(*chunk) || !stream_is_native(vm, stream_peek_method(vm, dest, STREAM_LOAD_WRITE), stream_write))
            return false;
    } else {
        if (!byte_flow || !mal_value_is_typed_array_object(*chunk) || !mal_value_to_typed_array_object(*chunk)->is_buffer
            || !stream_buffer_length(mal_value_to_typed_array_object(*chunk), &bytes) || bytes > INT32_MAX) return false;
        encoding = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_READABLE_BUFFER]);
    }
    MalValue length = mal_value_from_i32((i32) bytes);
    if (stream_native_flag(native, STREAM_FLAG_EXPECT_WRITE_CALLBACK) || side->owner != dest) return false;
    i16 write_slot = layout == nullptr ? -1 : layout->slots[STREAM_FIELD_WRITE_IMPL];
    if (write_slot < 0 || stream_native_flag(native, STREAM_FLAG_MAL_TRANSFORM)
        || !stream_writable_onwrite_projected(native) || !stream_native_flag(native, STREAM_FLAG_HAS_ONWRITE)) {
        if (mal_value_is_undefined(encoding)) return false;
        StreamView self = {.value = dest, .object = layout == nullptr ? nullptr : sink, .layout = layout};
        if (byte_flow && *ordinary_emit && state_slot >= 0 && stream_native_flag(native, STREAM_FLAG_MAL_TRANSFORM)
            && route->transform_warmed && !route->transform_missed && bytes != 0
            && mal_value_is_function_object(route->pins[STREAM_FLOW_PRODUCER])) {
            route->pins[STREAM_FLOW_MAPPED_OUTPUT] = MAL_VALUE_UNDEFINED;
            if (stream_prepare_transform_route(vm, route, self, native)
                && stream_probe_transform_stage(vm, route, 0, *chunk, (i32) bytes)) {
                route->ready = mal_value_is_undefined(route->pins[STREAM_FLOW_MAPPED_OUTPUT]);
                *result = route->ready ? MAL_VALUE_TRUE : stream_finish_mapped_output(vm, route);
                return true;
            }
            stream_flow_forget_listener(route);
            route->transform_missed = true;
        }
        route->transform_warmed = true;
        live[0] = state_value;
        stream_view_set(vm, &state, STREAM_FIELD_LENGTH, length);
        *result = stream_pipe_start_buffer(vm, &self, &state, *chunk, encoding, (i32) bytes);
        live[0] = MAL_VALUE_UNDEFINED;
        return true;
    }
    route->side = side;
    route->objects = mal_value_is_undefined(encoding);
    route->pins[STREAM_FLOW_DESTINATION] = dest;
    route->pins[STREAM_FLOW_STATE] = state_value;
    route->pins[STREAM_FLOW_WRITE] = mal_object_field_load_shaped(sink, (u32) write_slot);
    route->pins[STREAM_FLOW_ONWRITE] = side->write_done;
    bool stable = *ordinary_emit && state_slot >= 0;
    *result = stream_route_call(vm, route, chunk, encoding, (i32) bytes, stable);
    return true;
}

// Writable.prototype.write. *late_error receives the error a write after end() or destroy() reported.
static MalValue stream_write_chunk(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue *late_error) {
    StreamView self = stream_view(vm, receiver);
    StreamView state = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_WRITABLE_STATE));
    if (!mal_value_is_object(state.value)) {
        stream_require_writable(vm, receiver);
        return mal_value_new_undefined();
    }
    MalValue chunk = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue encoding = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue callback = mal_value_new_undefined();
    if (argc > 1 && mal_value_is_callable(args[1])) {
        callback = args[1];
        encoding = mal_value_new_null();
    } else if (argc > 2 && mal_value_is_callable(args[2])) callback = args[2];
    bool object_mode = stream_view_true(vm, &state, STREAM_FIELD_OBJECT_MODE);
    if (!object_mode) {
        if (!mal_value_is_string(chunk)) {
            encoding = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_READABLE_BUFFER]);
        } else if (mal_value_is_nil(encoding)) {
            encoding = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "utf8"));
        }
    }
    if (mal_value_is_null(chunk)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "May not write null values to stream");
        return mal_value_new_undefined();
    }
    if (!object_mode && !mal_value_is_string(chunk)
        && !mal_value_is_typed_array_object(chunk)
        && !mal_value_is_data_view_object(chunk)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The chunk argument must be a string or byte view");
        return mal_value_new_undefined();
    }
    if (!object_mode && mal_value_is_string(chunk)
        && !stream_decode_write_chunk(vm, state.value, &chunk, &encoding)) {
        return mal_value_new_undefined();
    }
    if (!object_mode && stream_chunk_needs_buffer(chunk)) {
        MalValue roots[] = {state.value, callback};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        chunk = mal_node_buffer_fixed_view(vm, chunk);
        mal_gc_unroot(&root);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    }
    bool ending = stream_view_true(vm, &state, STREAM_FIELD_ENDING);
    if (ending || stream_view_true(vm, &state, STREAM_FIELD_DESTROYED)) {
        // Node's _write reports a late write to its callback and errorOrDestroy, never by throwing.
        MalValue roots[] = {receiver, callback, ending
            ? mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "write after end", "ERR_STREAM_WRITE_AFTER_END")
            : mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Cannot call write after a stream was destroyed",
                "ERR_STREAM_DESTROYED")};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        if (mal_value_is_callable(roots[1])) stream_next_tick_callback(vm, roots[1], roots[2]);
        stream_error_or_destroy(vm, roots[0], roots[2]);
        if (late_error != nullptr) *late_error = roots[2];
        mal_gc_unroot(&root);
        return mal_value_new_boolean(false);
    }
    i32 chunk_size = stream_chunk_size(vm, object_mode, chunk);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    i32 buffered = stream_view_i32(vm, &state, STREAM_FIELD_LENGTH, 0);
    stream_view_set(vm, &state, STREAM_FIELD_LENGTH,
        mal_value_from_i32(chunk_size > INT32_MAX - buffered ? INT32_MAX : buffered + chunk_size));
    // _write may replace `_writableState`; the result still reads the state it started with.
    MalValue live[] = {state.value, chunk};
    MalRootSpan state_root;
    mal_gc_root(&state_root, live, countof(live));
    if (stream_write_can_start(vm, &self, &state)) {
        // Node's writeOrBuffer: with nothing queued or in flight the chunk goes straight
        // to _write, so it never becomes a queue entry.
        stream_start_write(vm, &self, &state, chunk, encoding, callback, chunk_size, false);
    } else {
        stream_enqueue_write(vm, &state, chunk, encoding, callback, chunk_size);
        stream_process_writes(vm, receiver);
    }
    bool below = stream_write_has_room(vm, &state);
    mal_gc_unroot(&state_root);
    return mal_value_new_boolean(below);
}

static MalValue stream_write(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalValue ready;
    if (stream_write_ready(vm, receiver, args, argc, &ready)) return ready;
    return stream_write_chunk(vm, receiver, args, argc, nullptr);
}

/* finish()/endReadableNT autoDestroy: the other side must be done or absent. An explicit
 * _malAutoDestroyAfterEnd/_malAutoDestroyAfterFinish flag (fs, child_process) wins. */
static bool stream_auto_destroy_after(MalVm *vm, MalValue receiver, bool after_finish) {
    MalValue explicit_flag = stream_own(vm, receiver, after_finish ? "_malAutoDestroyAfterFinish" : "_malAutoDestroyAfterEnd");
    if (mal_value_is_boolean(explicit_flag)) return mal_value_to_boolean(explicit_flag);
    if (stream_option_off(vm, receiver, STREAM_FLAG_MAL_NO_AUTO_DESTROY)) return false;
    if (after_finish) {
        MalValue state = stream_own(vm, receiver, "_readableState");
        return !mal_value_is_object(state) || stream_truthy_own(vm, state, "endEmitted")
            || !stream_side_open(vm, receiver, false);
    }
    MalValue state = stream_own(vm, receiver, "_writableState");
    return !mal_value_is_object(state) || stream_truthy_own(vm, state, "finished");
}

static void stream_emit_finish(MalVm *vm, MalValue receiver) {
    MalValue state = stream_own(vm, receiver, "_writableState");
    if (stream_truthy_own(vm, state, "finished")) {
        return;
    }
    stream_set(vm, receiver, "writable", mal_value_new_boolean(false));
    stream_set(vm, state, "finished", mal_value_new_boolean(true));
    stream_clear_end_callbacks(vm, receiver, mal_value_new_null());
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_node_events_emit_named(vm, receiver, "finish", nullptr);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW && !stream_is_destroyed(vm, receiver)
        && stream_auto_destroy_after(vm, receiver, true)) {
        stream_call_method(vm, receiver, "destroy", nullptr, 0);
    }
}

static void stream_schedule_finish(MalVm *vm, MalValue receiver, i32 action) {
    MalValue state = stream_own(vm, receiver, "_writableState");
    if (stream_truthy_own(vm, state, "_malFinishScheduled") || stream_truthy_own(vm, state, "finished")) return;
    mal_node_stream_state_set(vm, state, "_malFinishScheduled", mal_value_new_boolean(true));
    stream_enqueue_receiver_task(vm, action, receiver);
}

void mal_node_stream_schedule_finish(MalVm *vm, MalValue receiver) {
    stream_schedule_finish(vm, receiver, STREAM_TASK_FINISH);
}

static MalValue stream_transform_flush_done(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *closure = mal_value_to_native_function_object(callee);
    MalValue stream = closure->slots[0];
    MalValue callback = closure->slots[1];
    if (argc > 0 && mal_value_is_truthy(args[0])) {
        if (mal_value_is_truthy(callback)) mal_vm_call_value(vm, callback, MAL_VALUE_UNDEFINED, args, 1);
        else stream_call_method(vm, stream, "destroy", args, 1);
        return MAL_VALUE_UNDEFINED;
    }
    if (argc > 1 && !mal_value_is_nil(args[1])) stream_transform_push(vm, stream, args + 1);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalValue end = mal_value_new_null();
    stream_transform_push(vm, stream, &end);
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_truthy(callback)) {
        mal_vm_call_value(vm, callback, MAL_VALUE_UNDEFINED, nullptr, 0);
    }
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_transform_final(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue roots[] = {receiver, argc > 0 ? args[0] : MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_get(vm, receiver, "_flush", &roots[2])) {
        if (mal_value_is_callable(roots[2]) && !stream_is_destroyed(vm, receiver)) {
            roots[3] = stream_slot_function(vm, "", 2, stream_transform_flush_done, roots, 2);
            mal_vm_call_value(vm, roots[2], receiver, roots + 3, 1);
        } else {
            MalValue end = mal_value_new_null();
            stream_transform_push(vm, receiver, &end);
            if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_truthy(roots[1])) {
                mal_vm_call_value(vm, roots[1], MAL_VALUE_UNDEFINED, nullptr, 0);
            }
        }
    }
    mal_gc_unroot(&root);
    return MAL_VALUE_UNDEFINED;
}

static MalValue stream_transform_prefinish(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue final;
    if (stream_get(vm, receiver, "_final", &final) && !stream_is_native(vm, final, stream_transform_final)) {
        stream_transform_final(vm, receiver, nullptr, 0, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    }
    return MAL_VALUE_UNDEFINED;
}

static void stream_finish_if_ready(MalVm *vm, MalValue receiver, bool final_callback) {
    MalValue state = stream_own(vm, receiver, "_writableState");
    if (!stream_truthy_own(vm, state, "ending") || stream_truthy_own(vm, state, "writing")
        || stream_truthy_own(vm, state, "_malConstructing") || stream_truthy_own(vm, state, "_malFinalBusy")
        || stream_truthy_own(vm, state, "finished")
        || stream_is_destroyed(vm, receiver)) {
        return;
    }
    MalValue queue = stream_own(vm, state, "_malWriteQueue");
    i32 raw_index = stream_i32_own(vm, state, "_malWriteIndex", 0);
    u32 index = raw_index > 0 ? (u32) raw_index : 0;
    if (mal_value_is_array_object(queue)
        && index < mal_array_object_length(mal_value_to_array_object(queue))) {
        stream_process_writes(vm, receiver);
        return;
    }
    if (!stream_truthy_own(vm, state, "_malFinalStarted")) {
        stream_set(vm, state, "_malFinalStarted", mal_value_new_boolean(true));
        MalValue roots[] = {receiver, mal_value_new_undefined(), mal_value_new_undefined(), state};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        roots[2] = stream_new_done(
            vm, roots[0], mal_value_new_undefined(), roots[3], STREAM_DONE_FINAL, 0);
        stream_get(vm, roots[0], "_final", &roots[1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            MalValue error = vm->completion.value;
            stream_clear_completion(vm);
            stream_transform_done(
                vm, mal_value_new_undefined(), &error, 1,
                mal_value_new_undefined(), roots[2]);
            mal_gc_unroot(&root);
            return;
        }
        if (mal_value_is_callable(roots[1])) {
            stream_set(vm, roots[3], "_malFinalBusy", mal_value_new_boolean(true));
            mal_vm_call_value(vm, roots[1], roots[0], roots + 2, 1);
            if (vm->completion.kind == MAL_COMPLETION_THROW && !mal_value_to_boolean(
                    mal_native_function_object_get_slot(mal_value_to_native_function_object(roots[2]), 3))) {
                MalValue error = vm->completion.value;
                stream_clear_completion(vm);
                stream_transform_done(
                    vm, mal_value_new_undefined(), &error, 1,
                    mal_value_new_undefined(), roots[2]);
            }
            mal_gc_unroot(&root);
            return;
        }
        mal_gc_unroot(&root);
    }
    // prefinish(): once _final (or a Transform's flush) has completed, before 'finish'.
    state = stream_own(vm, receiver, "_writableState");
    if (!stream_truthy_own(vm, state, "_malPrefinished")) {
        mal_node_stream_state_set(vm, state, "_malPrefinished", mal_value_new_boolean(true));
        mal_node_events_emit_named(vm, receiver, "prefinish", nullptr);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    }
    // Node's onFinish commits to 'finish' once _final completes; a destroy() before the
    // tick runs emits it with `destroyed` set. Without _final, finishMaybe checks again.
    if (final_callback) {
        stream_schedule_finish(vm, receiver, STREAM_TASK_FINISH_AFTER_FINAL);
    } else if (stream_i32_own(vm, stream_own(vm, receiver, "_writableState"), "_malPendingAfterWrites", 0) == 0) {
        stream_schedule_finish(vm, receiver, STREAM_TASK_FINISH);
    }
}

void mal_node_stream_state_set(MalVm *vm, MalValue state, const char *name, MalValue value) {
    if (!mal_value_is_object(state)) return;
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    stream_set(vm, state, name, value);
    mal_gc_unroot(&root);
}

void mal_node_stream_append_end_callback(
    MalVm *vm, MalValue receiver, MalValue callback) {
    if (!mal_value_is_callable(callback)) {
        return;
    }
    MalValue roots[] = {callback, stream_own(vm, receiver, "_writableState"), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = stream_own(vm, roots[1], "_malEndCallbacks");
    // A replacement `_writableState` starts its own list.
    if (!mal_value_is_array_object(roots[2]) && mal_value_is_object(roots[1])) {
        roots[2] = stream_new_array(vm);
        stream_set(vm, roots[1], "_malEndCallbacks", roots[2]);
    }
    if (mal_value_is_array_object(roots[2])) {
        MalArrayObject *array = mal_value_to_array_object(roots[2]);
        mal_array_object_store(array, mal_key_index(mal_array_object_length(array)), roots[0]);
    }
    mal_gc_unroot(&root);
}

static MalValue stream_end(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    stream_require_writable(vm, receiver);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalValue callback = mal_value_new_undefined();
    for (i32 i = argc - 1; i >= 0; i--) {
        if (mal_value_is_callable(args[i])) {
            callback = args[i];
            break;
        }
    }
    bool has_chunk = argc > 0 && !mal_value_is_callable(args[0])
        && !mal_value_is_null(args[0]) && !mal_value_is_undefined(args[0]);
    MalValue roots[] = {receiver, callback, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (has_chunk) {
        MalValue encoding = argc > 1 ? args[1] : mal_value_new_undefined();
        MalValue write_args[] = {args[0], mal_value_is_callable(encoding) ? mal_value_new_null() : encoding};
        stream_write_chunk(vm, roots[0], write_args, countof(write_args), &roots[2]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    // end() fully uncorks, so writes buffered under cork() reach _write before _final.
    roots[3] = stream_own(vm, roots[0], "_writableState");
    if (stream_i32_own(vm, roots[3], "corked", 0) > 0) {
        stream_set(vm, roots[3], "corked", mal_value_from_i32(0));
        stream_process_writes(vm, roots[0]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    roots[3] = stream_own(vm, roots[0], "_writableState");
    // Node's end(): only the first end() of a stream without an error ends it. A late
    // chunk, a finished stream or a destroyed one fails the callback instead.
    if (mal_value_is_undefined(roots[2]) && mal_value_is_object(roots[3])
        && (stream_truthy_own(vm, roots[3], "ending") || mal_value_is_truthy(stream_own(vm, roots[3], "errored")))) {
        if (stream_truthy_own(vm, roots[3], "finished")) {
            roots[2] = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "Cannot call end after a stream was finished", "ERR_STREAM_ALREADY_FINISHED");
        } else if (stream_is_destroyed(vm, roots[0])) {
            roots[2] = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "Cannot call end after a stream was destroyed", "ERR_STREAM_DESTROYED");
        } else {
            mal_node_stream_append_end_callback(vm, roots[0], roots[1]);
        }
    } else if (mal_value_is_undefined(roots[2])) {
        mal_node_stream_append_end_callback(vm, roots[0], roots[1]);
        if (mal_value_is_object(roots[3])) {
            stream_set(vm, roots[3], "ending", mal_value_new_boolean(true));
            stream_set(vm, roots[3], "ended", mal_value_new_boolean(true));
        }
        if (vm->completion.kind != MAL_COMPLETION_THROW) stream_finish_if_ready(vm, roots[0], false);
    }
    if (!mal_value_is_undefined(roots[2]) && mal_value_is_callable(roots[1])) {
        stream_next_tick_callback(vm, roots[1], roots[2]);
    }
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[0];
}

MalValue mal_node_stream_end(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc) {
    return stream_end(vm, receiver, args, argc, mal_value_new_undefined(), mal_value_new_undefined());
}

bool mal_node_stream_awaits_finish(MalVm *vm, MalValue receiver) {
    return mal_value_is_array_object(stream_own(vm, stream_own(vm, receiver, "_writableState"), "_malEndCallbacks"));
}

void mal_node_stream_fail_end_callbacks(MalVm *vm, MalValue receiver, MalValue error) {
    stream_clear_end_callbacks(vm, receiver, error);
}

static MalValue stream_cork(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    stream_require_writable(vm, receiver);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalValue state = stream_own(vm, receiver, "_writableState");
    i32 corked = stream_i32_own(vm, state, "corked", 0);
    stream_set(vm, state, "corked", mal_value_from_i32(corked < INT32_MAX ? corked + 1 : corked));
    return mal_value_new_undefined();
}

static MalValue stream_uncork(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    stream_require_writable(vm, receiver);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalValue state = stream_own(vm, receiver, "_writableState");
    i32 corked = stream_i32_own(vm, state, "corked", 0);
    if (corked <= 0) return mal_value_new_undefined();
    stream_set(vm, state, "corked", mal_value_from_i32(corked - 1));
    stream_process_writes(vm, receiver);
    return mal_value_new_undefined();
}

/* Readable.prototype.read and the 'readable' event, translated from Node 26
 * lib/internal/streams/readable.js (read, howMuchToRead, fromList, emitReadable,
 * maybeReadMore) over the state's `buffer` from `bufferIndex`. Consumed slots hold null
 * like Node's, since libraries walk the array from `bufferIndex`. */
static u32 stream_queue_start(MalVm *vm, StreamView *state) {
    i32 index = stream_view_i32(vm, state, STREAM_FIELD_BUFFER_INDEX, 0);
    return index > 0 ? (u32) index : 0;
}

/*
 * A dense, extensible buffer without holes, whose prefix removal reads and writes only
 * its own data elements, as Array.prototype.splice would.
 */
static bool stream_buffer_compactable(const MalArrayObject *array) {
    return mal_array_object_is_dense(array) && !array->dense_deopted && array->object.extensible
        && array->length_writable && array->dense_count == array->length;
}

static bool stream_queue_shift(MalVm *vm, StreamView *state, MalValue *chunk) {
    MalValue queue = stream_view_get(vm, state, STREAM_FIELD_BUFFER);
    if (!mal_value_is_array_object(queue)) return false;
    MalArrayObject *array = mal_value_to_array_object(queue);
    u32 start = stream_queue_start(vm, state);
    if (start >= mal_array_object_length(array)) return false;
    *chunk = stream_array_at(array, start);
    // Like Node's fromList, a drained buffer is truncated in place rather than replaced.
    if (start + 1 >= mal_array_object_length(array)) {
        mal_array_object_set_length(array, 0);
        if (start != 0) stream_view_set(vm, state, STREAM_FIELD_BUFFER_INDEX, mal_value_from_i32(0));
    } else {
        mal_array_object_store(array, mal_key_index(start++), mal_value_new_null());
        // Like fromList, drop a long consumed prefix: a reader that keeps the buffer
        // non-empty, such as an async iterator over a producer, never truncates it.
        if (start > STREAM_BUFFER_COMPACT_AFTER && stream_buffer_compactable(array) && mal_array_object_dense_splice(array, 0, start, nullptr, 0)) {
            start = 0;
        }
        stream_view_set(vm, state, STREAM_FIELD_BUFFER_INDEX, mal_value_from_i32((i32) start));
    }
    return true;
}

static void stream_queue_unshift(MalVm *vm, MalValue state, MalValue chunk) {
    StreamView state_view = stream_view(vm, state);
    MalValue roots[] = {chunk, stream_view_get(vm, &state_view, STREAM_FIELD_BUFFER), state};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    u32 start = stream_queue_start(vm, &state_view);
    if (start > 0) {
        mal_array_object_store(mal_value_to_array_object(roots[1]), mal_key_index(start - 1), roots[0]);
        stream_view_set(vm, &state_view, STREAM_FIELD_BUFFER_INDEX, mal_value_from_i32((i32) start - 1));
    } else if (mal_value_is_array_object(roots[1])) {
        // In place, like Node's buffer.unshift().
        MalArrayObject *buffer = mal_value_to_array_object(roots[1]);
        if (buffer->length != 0 || !stream_buffer_append_reserved(buffer, roots[0])) {
            for (u32 i = mal_array_object_length(buffer); i > 0; i--)
                mal_array_object_store(buffer, mal_key_index(i), stream_array_at(buffer, i - 1));
            mal_array_object_store(buffer, mal_key_index(0), roots[0]);
        }
    } else {
        MalValue fresh = stream_new_array(vm);
        MalRootSpan fresh_root;
        mal_gc_root(&fresh_root, &fresh, 1);
        mal_array_object_store(mal_value_to_array_object(fresh), mal_key_index(0), roots[0]);
        stream_set(vm, roots[2], "buffer", fresh);
        mal_gc_unroot(&fresh_root);
    }
    mal_gc_unroot(&root);
}

static void stream_emit_readable_from(MalVm *vm, MalValue receiver, StreamView *state) {
    stream_view_set(vm, state, STREAM_FIELD_NEED_READABLE, mal_value_new_boolean(false));
    if (stream_view_true(vm, state, STREAM_FIELD_EMITTED_READABLE)) return;
    stream_view_set(vm, state, STREAM_FIELD_EMITTED_READABLE, mal_value_new_boolean(true));
#if MAL_REALMS
    stream_enqueue_receiver_task(vm, STREAM_TASK_EMIT_READABLE, receiver);
#else
    mal_vm_enqueue_repeatable_next_tick_job(vm, stream_run_receiver_job, (void *) (uptr) STREAM_TASK_EMIT_READABLE, receiver);
#endif
}

static void stream_emit_readable(MalVm *vm, MalValue receiver) {
    StreamView self = stream_view(vm, receiver);
    StreamView state = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
    stream_emit_readable_from(vm, receiver, &state);
}

// Node's emitReadable_, which keeps the state it started with across the 'readable' listeners.
static void stream_emit_readable_now(MalVm *vm, MalValue receiver) {
    StreamView self = stream_view(vm, receiver);
    MalValue roots[] = {receiver, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    StreamView state = stream_view(vm, roots[1]);
    i32 length = stream_view_i32(vm, &state, STREAM_FIELD_LENGTH, 0);
    bool ended = stream_view_true(vm, &state, STREAM_FIELD_ENDED);
    if (!stream_view_true(vm, &state, STREAM_FIELD_DESTROYED)
        && !mal_value_is_object(stream_view_get(vm, &state, STREAM_FIELD_MAL_STREAM_ERROR)) && (length > 0 || ended)) {
        // The emitter removes once listeners before invoking their callbacks.
        if (stream_view_true(vm, &state, STREAM_FIELD_READABLE_ONCE)) {
            stream_view_set(vm, &state, STREAM_FIELD_READABLE_ONCE, mal_value_new_boolean(false));
            stream_schedule_readable_listening_update(vm, receiver);
        }
        mal_node_events_emit_named(vm, receiver, "readable", nullptr);
        stream_view_set(vm, &state, STREAM_FIELD_EMITTED_READABLE, mal_value_new_boolean(false));
    }
    bool need_readable = !stream_view_true(vm, &state, STREAM_FIELD_FLOWING)
        && !stream_view_true(vm, &state, STREAM_FIELD_ENDED)
        && stream_view_i32(vm, &state, STREAM_FIELD_LENGTH, 0)
            <= stream_view_i32(vm, &state, STREAM_FIELD_HIGH_WATER_MARK, 16384);
    stream_view_set(vm, &state, STREAM_FIELD_NEED_READABLE, mal_value_new_boolean(need_readable));
    if (ended && length == 0 && vm->completion.kind != MAL_COMPLETION_THROW) {
        // The readable tick re-enters flow even at EOF. An overridden read can
        // observe this final call or resume the stream from its own buffer.
        StreamView current = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
        MalRootSpan current_root;
        mal_gc_root(&current_root, &current.value, 1);
        while (vm->completion.kind != MAL_COMPLETION_THROW && stream_view_true(vm, &current, STREAM_FIELD_FLOWING)
            && !mal_value_is_null(stream_resume_read(vm, receiver, nullptr))) {}
        mal_gc_unroot(&current_root);
    }
    mal_gc_unroot(&root);
}

// Node's maybeReadMore. While a stream flows without a 'readable' listener the pull task
// reads ahead instead, and runs this loop itself if the stream paused before it ran.
static void stream_maybe_read_more_from(MalVm *vm, MalValue receiver, StreamView *state) {
    if (!mal_value_is_object(state->value) || stream_view_true(vm, state, STREAM_FIELD_READING_MORE)
        || (stream_view_true(vm, state, STREAM_FIELD_FLOWING)
            && !stream_view_true(vm, state, STREAM_FIELD_READABLE_LISTENING))) {
        return;
    }
    stream_view_set(vm, state, STREAM_FIELD_READING_MORE, mal_value_new_boolean(true));
    stream_enqueue_receiver_task(vm, STREAM_TASK_READ_MORE, receiver);
}

static void stream_maybe_read_more(MalVm *vm, MalValue receiver) {
    StreamView self = stream_view(vm, receiver);
    StreamView state = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
    stream_maybe_read_more_from(vm, receiver, &state);
}

// Node's maybeReadMore_, on the state it started with: fill the buffer to the high-water
// mark, flowing or not, until a read stays pending or adds nothing.
static void stream_read_more_now(MalVm *vm, MalValue stream) {
    StreamView self = stream_view(vm, stream);
    MalValue state_value = stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE);
    if (!mal_value_is_object(state_value)) return;
    MalRootSpan root;
    mal_gc_root(&root, &state_value, 1);
    StreamView state = stream_view(vm, state_value);
    stream_view_set(vm, &state, STREAM_FIELD_READING_MORE, mal_value_new_boolean(true));
    while (vm->completion.kind != MAL_COMPLETION_THROW && !stream_view_true(vm, &state, STREAM_FIELD_MAL_READING)
        && !stream_view_true(vm, &state, STREAM_FIELD_ENDED)) {
        i32 before = stream_view_i32(vm, &state, STREAM_FIELD_LENGTH, 0);
        if (before >= stream_view_i32(vm, &state, STREAM_FIELD_HIGH_WATER_MARK, 16384)
            && (before != 0 || !stream_view_true(vm, &state, STREAM_FIELD_FLOWING))) {
            break;
        }
        stream_read_core(vm, stream, mal_value_from_i32(0), false);
        if (before == stream_view_i32(vm, &state, STREAM_FIELD_LENGTH, 0)) break;
    }
    stream_view_set(vm, &state, STREAM_FIELD_READING_MORE, mal_value_new_boolean(false));
    mal_gc_unroot(&root);
}

static i32 stream_how_much_to_read(MalVm *vm, StreamView *state, f64 n) {
    if (n <= 0) return 0;
    i32 length = stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0);
    bool ended = stream_view_true(vm, state, STREAM_FIELD_ENDED);
    if (length == 0 && ended) return 0;
    if (stream_view_true(vm, state, STREAM_FIELD_OBJECT_MODE)) return 1;
    if (isnan(n)) {
        bool decoder = mal_value_is_object(stream_view_get(vm, state, STREAM_FIELD_DECODER));
        if ((!decoder || stream_view_true(vm, state, STREAM_FIELD_FLOWING)) && length > 0) {
            MalValue queue = stream_view_get(vm, state, STREAM_FIELD_BUFFER);
            return stream_chunk_length(stream_array_at(mal_value_to_array_object(queue), stream_queue_start(vm, state)));
        }
        return length;
    }
    if (n <= length) return (i32) n;
    return ended ? length : 0;
}

static MalValue stream_buffer_call(MalVm *vm, MalValue target, const char *name, const MalValue *args, i32 argc) {
    MalCompletion completion = stream_call_method(vm, target, name, args, argc);
    return completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : completion.value;
}

// unshift() passes the decoder by, so a decoding stream can hold Buffers between its strings.
static MalValue stream_chunk_text(MalVm *vm, MalValue chunk) {
    return mal_value_is_string(chunk) ? chunk : stream_buffer_call(vm, chunk, "toString", nullptr, 0);
}

// The first chunk has left the queue. Split it or join it with the following chunks.
static __attribute__((noinline)) MalValue stream_read_bytes(
    MalVm *vm, MalValue receiver, StreamView *state, i32 n, MalValue first) {
    MalValue roots[] = {receiver, mal_value_new_undefined(), first, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_null();
    bool strings = mal_value_is_object(stream_view_get(vm, state, STREAM_FIELD_DECODER));
    bool everything = n >= stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0);
    i32 remaining = n;
    u32 parts = 0;
    do {
        i32 size = stream_chunk_length(roots[2]);
        if (size > remaining) {
            MalValue split[] = {mal_value_from_i32(0), mal_value_from_i32(remaining)};
            if (mal_value_is_string(roots[2])) {
                MalString *text = mal_value_to_string(roots[2]);
                roots[3] = mal_value_from_string(mal_string_new_slice(&vm->heap, text, (usize) remaining,
                    mal_string_length(text) - (usize) remaining));
                stream_queue_unshift(vm, state->value, roots[3]);
                roots[2] = mal_value_from_string(mal_string_new_slice(&vm->heap, mal_value_to_string(roots[2]), 0,
                    (usize) remaining));
            } else {
                roots[3] = stream_buffer_call(vm, roots[2], "slice", &split[1], 1);
                stream_queue_unshift(vm, state->value, roots[3]);
                roots[2] = stream_buffer_call(vm, roots[2], "slice", split, 2);
            }
            size = remaining;
        }
        remaining -= size;
        if (parts == 0 && remaining == 0) {
            result = strings && everything ? stream_chunk_text(vm, roots[2]) : roots[2];
            goto done;
        }
        if (parts == 0) roots[1] = stream_new_array(vm);
        mal_array_object_store(mal_value_to_array_object(roots[1]), mal_key_index(parts), roots[2]);
        parts++;
    } while (vm->completion.kind != MAL_COMPLETION_THROW && remaining > 0
             && stream_queue_shift(vm, state, &roots[2]));
    if (parts == 1) {
        result = stream_array_at(mal_value_to_array_object(roots[1]), 0);
    } else if (parts > 1 && strings) {
        MalTextBuffer text = {0};
        for (u32 i = 0; i < parts; i++) {
            MalValue part = stream_chunk_text(vm, stream_array_at(mal_value_to_array_object(roots[1]), i));
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
                mal_text_buffer_dispose(&text);
                goto done;
            }
            if (mal_value_is_string(part)) mal_text_buffer_append_string(&text, mal_value_to_string(part));
        }
        result = mal_value_from_string(mal_text_buffer_finish(&vm->heap, &text));
    } else if (parts > 1) {
        MalValue args[] = {roots[1], mal_value_from_i32(n - remaining)};
        result = stream_buffer_call(vm, vm->intrinsics[MAL_INTRINSIC_NODE_BUFFER_CONSTRUCTOR], "concat", args, 2);
    }
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_read_buffered(MalVm *vm, StreamView *state, MalValue *roots, f64 n_orig, i32 amount) {
    MalValue result = MAL_VALUE_NULL;
    if (amount > 0 && stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0) != 0
        && stream_queue_shift(vm, state, &roots[3])) {
        bool whole = stream_view_true(vm, state, STREAM_FIELD_OBJECT_MODE)
            || (stream_chunk_length(roots[3]) == amount
                && (mal_value_is_string(roots[3]) || !mal_value_is_object(stream_view_get(vm, state, STREAM_FIELD_DECODER))));
        result = whole ? roots[3] : stream_read_bytes(vm, roots[0], state, amount, roots[3]);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    i32 length = stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0);
    if (mal_value_is_null(result)) {
        i32 hwm = stream_view_i32(vm, state, STREAM_FIELD_HIGH_WATER_MARK, 16384);
        stream_view_set(vm, state, STREAM_FIELD_NEED_READABLE, mal_value_new_boolean(length <= hwm));
        amount = 0;
    } else {
        length -= amount;
        stream_view_set(vm, state, STREAM_FIELD_LENGTH, mal_value_from_i32(length < 0 ? 0 : length));
    }
    if (length <= 0) {
        if (!stream_view_true(vm, state, STREAM_FIELD_ENDED)) {
            stream_view_set(vm, state, STREAM_FIELD_NEED_READABLE, mal_value_new_boolean(true));
        }
        if (n_orig != amount && stream_view_true(vm, state, STREAM_FIELD_ENDED)) stream_schedule_readable_end(vm, roots[0]);
    }
    // A destroyed or errored stream still hands out what it buffered until 'error' or 'close'.
    if (!mal_value_is_null(result)
        && !((stream_view_true(vm, state, STREAM_FIELD_DESTROYED)
                 || mal_value_is_object(stream_view_get(vm, state, STREAM_FIELD_MAL_STREAM_ERROR)))
            && (stream_truthy_own(vm, roots[1], "errorEmitted") || stream_truthy_own(vm, roots[1], "closeEmitted")))) {
        roots[3] = result;
        stream_view_set(vm, state, STREAM_FIELD_DATA_EMITTED, mal_value_new_boolean(true));
        stream_deliver_chunk(vm, roots[0], state->native, roots[3]);
    }
    return result;
}

// _read runs before the head leaves the visible buffer. A nested read or state mutation
// resumes at the same point in read() without invoking the producer a second time.
static MalValue stream_read_prefetched_object(MalVm *vm, StreamView *state, MalValue *roots, StreamPullCall *pull, StreamFlowRoute *route) {
    MalStreamStateObject *native = state->native;
    const u64 expected = STREAM_PUSH_FLOW_FLAGS | (1ull << STREAM_FLAG_OBJECT_MODE);
    const u64 blocked = (1ull << STREAM_FLAG_ENDED) | (1ull << STREAM_FLAG_MAL_READING)
        | (1ull << STREAM_FLAG_DESTROYED) | (1ull << STREAM_FLAG_MAL_CONSTRUCTING);
    MalValue *data = native != nullptr && !native->writable ? stream_state_data(native) : nullptr;
    if (data == nullptr || (native->flags & (expected | blocked)) != expected || mal_value_is_object(native->stream_error))
        return MAL_VALUE_EMPTY;
    MalValue length = data[STREAM_READABLE_DATA_LENGTH];
    MalValue mark = data[STREAM_READABLE_DATA_HIGH_WATER_MARK];
    if (!mal_value_is_int32(length) || !mal_value_is_int32(mark) || mal_value_to_i32(length) <= 0
        || mal_value_to_i32(length) > mal_value_to_i32(mark)) return MAL_VALUE_EMPTY;
    native->flags = (native->flags & ~(1ull << STREAM_FLAG_EMITTED_READABLE)) |
        (1ull << STREAM_FLAG_SYNC) | (1ull << STREAM_FLAG_MAL_READING) | (1ull << STREAM_FLAG_READING);
    mal_vm_call_host_callback(vm, roots[2], roots[0], &mark, 1, &pull->scope);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[3] = vm->completion.value;
        stream_clear_completion(vm);
        stream_error_or_destroy(vm, roots[0], roots[3]);
    }
    native->flags &= ~(1ull << STREAM_FLAG_SYNC);
    data = stream_state_data(native);
    if (vm->completion.kind != MAL_COMPLETION_THROW && data != nullptr && (native->flags & (blocked | expected)) == expected
        && !mal_value_is_object(native->stream_error) && mal_value_is_int32(data[STREAM_READABLE_DATA_LENGTH])
        && mal_value_to_i32(data[STREAM_READABLE_DATA_LENGTH]) > 1
        && mal_value_is_int32(data[STREAM_READABLE_DATA_BUFFER_INDEX]) && mal_value_is_array_object(data[STREAM_READABLE_DATA_BUFFER])) {
        i32 start = mal_value_to_i32(data[STREAM_READABLE_DATA_BUFFER_INDEX]);
        MalArrayObject *queue = mal_value_to_array_object(data[STREAM_READABLE_DATA_BUFFER]);
        if ((u32) start < STREAM_BUFFER_COMPACT_AFTER && (u32) start + 1 < queue->length && !queue->dense_deopted
            && queue->dense_elements_writable && queue->dense_elements_configurable && queue->object.extensible
            && !queue->object.is_prototype && mal_array_object_dense_get(queue, (u32) start, &roots[3]) && !mal_value_is_null(roots[3])) {
            mal_array_object_dense_store(queue, (u32) start, MAL_VALUE_NULL);
            data[STREAM_READABLE_DATA_BUFFER_INDEX] = mal_value_from_i32(start + 1);
            data[STREAM_READABLE_DATA_LENGTH] = mal_value_from_i32(mal_value_to_i32(data[STREAM_READABLE_DATA_LENGTH]) - 1);
            native->flags |= 1ull << STREAM_FLAG_DATA_EMITTED;
            if (!pull->scope.handled) route->ready = false;
            stream_flow_deliver(vm, roots[0], state, &roots[3], &roots[4], false, 0, route);
            return roots[3];
        }
    }
    route->ready = false;
    i32 amount = stream_native_flag(native, STREAM_FLAG_MAL_READING) ? 1 : stream_how_much_to_read(vm, state, NAN);
    return stream_read_buffered(vm, state, roots, NAN, amount);
}

static __attribute__((noinline)) bool stream_flow_objects(MalVm *vm, StreamView *self, StreamView *state) {
    MalObject *source = self->object;
    if (source == nullptr || source->storage_kind != MAL_OBJECT_COMPACT || self->layout->shape != source->shape) return false;
    MalInlineCache *public_read = stream_load_site(vm->node_stream_caches, self->value, STREAM_LOAD_READ_PUBLIC);
    if (public_read->mode != MAL_IC_MODE_INHERITED_VALUE || public_read->shape != source->shape
        || public_read->receiver_type != MAL_HEAP_OBJECT || public_read->poly_count == 0
        || public_read->proto_object[0] != mal_object_prototype(source)
        || !stream_is_native(vm, public_read->value, stream_read_method)) return false;
    i16 state_slot = self->layout->slots[STREAM_FIELD_READABLE_STATE];
    i16 read_slot = self->layout->slots[STREAM_FIELD_READ_IMPL];
    if (state_slot < 0 || read_slot < 0) return false;
    const MalShape *shape = source->shape;
    MalObject *prototype = mal_object_prototype(source);
    u64 epoch = vm->isolate->prototype_chain_epoch;
    if (epoch == 0) return false;
    // read, chunk and the four delivery slots stay rooted across user callbacks and polls.
    MalValue roots[] = {self->value, state->value, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool drained = false;
    StreamFlowRoute route = {0};
    MalRootSpan route_root;
    mal_gc_root(&route_root, route.pins, countof(route.pins));
    StreamPullCall pull = {.scope={.try_call=stream_try_pull_push},.receiver=self->value,.state=state->native};
    while (vm->completion.kind != MAL_COMPLETION_THROW && source->shape == shape
        && source->storage_kind == MAL_OBJECT_COMPACT && vm->isolate->prototype_chain_epoch == epoch
        && mal_object_prototype(source) == prototype && mal_object_field_load_shaped(source, (u32) state_slot) == state->value) {
        roots[2] = mal_object_field_load_shaped(source, (u32) read_slot);
        if (!mal_value_is_callable(roots[2])) break;
        MalValue result = stream_read_prefetched_object(vm, state, roots, &pull, &route);
        if (mal_value_is_empty(result)) break;
        if (mal_value_is_null(result)) {
            drained = true;
            break;
        }
        roots[2] = MAL_VALUE_UNDEFINED;
        roots[3] = MAL_VALUE_UNDEFINED;
        roots[4] = MAL_VALUE_UNDEFINED;
        roots[5] = MAL_VALUE_UNDEFINED;
        if (mal_gc_poll_requested_in(vm->isolate)) stream_flow_forget_listener(&route);
        if (stream_flow_safepoint(vm, state->value)) {
            drained = true;
            break;
        }
    }
    mal_gc_unroot(&route_root);
    mal_gc_unroot(&root);
    return drained;
}

static MalValue stream_read_core(MalVm *vm, MalValue receiver, MalValue n_value, bool require_state) {
    StreamView self = stream_view(vm, receiver);
    MalValue state_value = stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE);
    if (require_state && !mal_value_is_object(state_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "Readable method called on incompatible receiver");
        return MAL_VALUE_UNDEFINED;
    }
    if (stream_current_flow(vm) != nullptr) stream_flow_materialize(vm, state_value);
    MalValue roots[] = {receiver, state_value, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // Like Node's read(), the state it started with is the one it updates.
    StreamView state = stream_view(vm, roots[1]);
    MalValue result = mal_value_new_null();
    f64 n = NAN;
    if (!mal_value_is_undefined(n_value)) {
        if (mal_ops_is_number(n_value) && mal_ops_number_as_f64(n_value) == trunc(mal_ops_number_as_f64(n_value))) {
            n = mal_ops_number_as_f64(n_value);
        } else {
            // Number.parseInt(n, 10)
            MalString *text;
            if (!mal_vm_to_string(vm, n_value, &text)) goto done;
            // Base 10 only: "1e3" reads 1 and "0x10" reads 0, unlike strtod.
            const c16 *units = mal_string_code_units(text);
            usize length = mal_string_length(text), at = 0;
            while (at < length && (units[at] == ' ' || (units[at] >= '\t' && units[at] <= '\r') ||
                       units[at] == 0xa0 || units[at] == 0xfeff)) {
                at++;
            }
            bool negative = at < length && units[at] == '-';
            if (at < length && (units[at] == '-' || units[at] == '+')) at++;
            usize start = at;
            f64 value = 0;
            while (at < length && units[at] >= '0' && units[at] <= '9') value = value * 10 + (units[at++] - '0');
            n = at == start ? NAN : (negative ? -value : value);
        }
    }
    f64 n_orig = n;
    i32 hwm = stream_view_i32(vm, &state, STREAM_FIELD_HIGH_WATER_MARK, 16384);
    if (n > hwm) {
        if (n > 0x40000000) {
            char message[160];
            snprintf(message, sizeof message,
                "The value of \"size\" is out of range. It must be <= 1GiB. Received %.0f", n);
            mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message, "ERR_OUT_OF_RANGE");
            goto done;
        }
        u32 grown = (u32) n - 1;
        grown |= grown >> 1; grown |= grown >> 2; grown |= grown >> 4; grown |= grown >> 8; grown |= grown >> 16;
        hwm = (i32) (grown + 1);
        stream_view_set(vm, &state, STREAM_FIELD_HIGH_WATER_MARK, mal_value_from_i32(hwm));
    }
    if (n != 0) stream_view_set(vm, &state, STREAM_FIELD_EMITTED_READABLE, mal_value_new_boolean(false));
    i32 length = stream_view_i32(vm, &state, STREAM_FIELD_LENGTH, 0);
    bool ended = stream_view_true(vm, &state, STREAM_FIELD_ENDED);
    if (n == 0 && stream_view_true(vm, &state, STREAM_FIELD_NEED_READABLE)
        && ((hwm != 0 ? length >= hwm : length > 0) || ended)) {
        if (length == 0 && ended) stream_schedule_readable_end(vm, roots[0]);
        else stream_emit_readable(vm, roots[0]);
        goto done;
    }
    i32 amount = stream_how_much_to_read(vm, &state, n);
    if (amount == 0 && ended) {
        if (length == 0) stream_schedule_readable_end(vm, roots[0]);
        goto done;
    }
    bool do_read = stream_view_true(vm, &state, STREAM_FIELD_NEED_READABLE);
    if (length == 0 || length - amount < hwm) do_read = true;
    if (ended || stream_view_true(vm, &state, STREAM_FIELD_MAL_READING) || stream_view_true(vm, &state, STREAM_FIELD_DESTROYED)
        || stream_view_true(vm, &state, STREAM_FIELD_MAL_CONSTRUCTING)
        || mal_value_is_object(stream_view_get(vm, &state, STREAM_FIELD_MAL_STREAM_ERROR))) {
        do_read = false;
    } else if (do_read) {
        stream_view_set(vm, &state, STREAM_FIELD_SYNC, mal_value_new_boolean(true));
        if (stream_view_load(vm, &self, STREAM_FIELD_READ_IMPL, STREAM_LOAD_READ, &roots[2])
            && mal_value_is_callable(roots[2])) {
            stream_view_set(vm, &state, STREAM_FIELD_MAL_READING, mal_value_new_boolean(true));
            stream_view_set(vm, &state, STREAM_FIELD_READING, mal_value_new_boolean(true));
            if (length == 0) stream_view_set(vm, &state, STREAM_FIELD_NEED_READABLE, mal_value_new_boolean(true));
            MalValue size = mal_value_from_i32(hwm);
            mal_vm_call_cached_checked(vm, roots[2], roots[0], &size, 1);
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
                roots[3] = vm->completion.value;
                stream_clear_completion(vm);
                stream_error_or_destroy(vm, roots[0], roots[3]);
            }
        }
        stream_view_set(vm, &state, STREAM_FIELD_SYNC, mal_value_new_boolean(false));
        if (!stream_view_true(vm, &state, STREAM_FIELD_MAL_READING)) amount = stream_how_much_to_read(vm, &state, n_orig);
    }
    result = stream_read_buffered(vm, &state, roots, n_orig, amount);
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

static MalValue stream_readable_did_read(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_boolean(stream_truthy_own(vm, stream_own(vm, receiver, "_readableState"), "dataEmitted"));
}

static MalValue stream_readable_aborted(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue state = stream_own(vm, receiver, "_readableState");
    return mal_value_new_boolean(stream_truthy_own(vm, state, "destroyed")
        && !stream_truthy_own(vm, state, "endEmitted"));
}

// readable.errored and writable.errored: the error the side's state recorded.
static MalValue stream_side_errored(MalVm *vm, MalValue receiver, const char *side) {
    MalValue state = stream_own(vm, receiver, side);
    MalValue errored = mal_value_new_null();
    if (mal_value_is_truthy(state)) stream_get(vm, state, "errored", &errored);
    return errored;
}

static MalValue stream_readable_errored(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return stream_side_errored(vm, receiver, "_readableState");
}

static MalValue stream_writable_errored(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return stream_side_errored(vm, receiver, "_writableState");
}

/* Node's writableNeedDrain: a write returned false and no drain has followed, on a stream
 * still open for writing. Sockets mark only the stream itself destroyed. */
static MalValue stream_writable_need_drain(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue state = stream_own(vm, receiver, "_writableState");
    return mal_value_new_boolean(mal_value_is_object(state) && stream_truthy_own(vm, state, "needDrain")
        && !stream_truthy_own(vm, state, "destroyed") && !stream_is_destroyed(vm, receiver)
        && !stream_truthy_own(vm, state, "ending"));
}

static bool stream_side_flag(MalVm *vm, MalValue receiver, const char *side, const char *flag) {
    if (!mal_value_is_object(receiver)) return false;
    MalValue state = stream_own(vm, receiver, side);
    return mal_value_is_object(state) && stream_truthy_own(vm, state, flag);
}

static MalValue stream_readable_ended(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_boolean(stream_side_flag(vm, receiver, "_readableState", "endEmitted"));
}

static MalValue stream_writable_ended(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_boolean(stream_side_flag(vm, receiver, "_writableState", "ending"));
}

static MalValue stream_writable_finished(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_boolean(stream_side_flag(vm, receiver, "_writableState", "finished"));
}

// Writable.prototype.pipe: a stream that is only writable cannot be a pipe source.
static MalValue stream_writable_pipe(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue error = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Cannot pipe, not readable",
        "ERR_STREAM_CANNOT_PIPE");
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    stream_error_or_destroy(vm, receiver, error);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/*
 * Writable[Symbol.hasInstance]: besides its own subclasses, Writable claims any object
 * whose `_writableState` is a WritableState, so a Duplex or Transform is a Writable.
 * Subclasses inherit this function but keep the ordinary answer. Slots hold Writable
 * and WritableState.
 */
static MalValue stream_writable_has_instance(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    MalValue instance = argc > 0 ? args[0] : mal_value_new_undefined();
    if (mal_vm_ordinary_has_instance(vm, receiver, instance)) return mal_value_new_boolean(true);
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW || receiver != mal_native_function_object_get_slot(self, 0)
        || !mal_value_is_truthy(instance)) {
        return mal_value_new_boolean(false);
    }
    MalValue state = mal_value_new_undefined();
    if (!mal_vm_get_property(vm, instance, mal_intrinsic_static_string_key(vm, (const byte *) "_writableState"), &state))
        return mal_value_new_boolean(false);
    return mal_value_new_boolean(mal_vm_ordinary_has_instance(vm, mal_native_function_object_get_slot(self, 1), state));
}

static MalValue stream_read_method(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    return stream_read_core(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(), true);
}

static MalValue stream_construct_ready(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue readable = stream_own(vm, receiver, "_readableState");
    if (mal_value_is_object(readable)) {
        stream_schedule_pull(vm, receiver);
        if (stream_truthy_own(vm, readable, "needReadable")) stream_maybe_read_more(vm, receiver);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_process_writes(vm, receiver);
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_finish_if_ready(vm, receiver, false);
    return MAL_VALUE_UNDEFINED;
}

static void stream_schedule_construct_hook(MalVm *vm, MalValue receiver) {
    MalValue hook;
    if (!stream_get(vm, receiver, "_construct", &hook) || mal_value_is_nil(hook)
        || !stream_get(vm, receiver, "_construct", &hook) || !mal_value_is_callable(hook)) return;
    stream_set_option_off(vm, receiver, STREAM_FLAG_MAL_CONSTRUCTING, true);
    MalValue listener[] = {stream_constructor_slot(vm, STREAM_CTOR_CONSTRUCT_EVENT),
        stream_function(vm, "", 0, stream_construct_ready)};
    stream_call_method(vm, receiver, "once", listener, countof(listener));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    MalCompletion count = stream_call_method(vm, receiver, "listenerCount", listener, 1);
    f64 listeners;
    if (count.kind != MAL_COMPLETION_THROW && mal_vm_to_number(vm, count.value, &listeners) && !(listeners > 1)) {
        stream_enqueue_receiver_task(vm, STREAM_TASK_CONSTRUCT, receiver);
    }
}

static MalValue stream_construct_hook_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalValue stream = mal_value_to_native_function_object(callee)->slots[0];
    MalValue error = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    stream_enqueue_task(vm, STREAM_TASK_CONSTRUCT_DONE, stream, callee, error);
    return MAL_VALUE_UNDEFINED;
}

static void stream_call_construct_hook(MalVm *vm, MalValue stream) {
    MalValue slots[] = {stream, mal_value_new_boolean(false)};
    MalValue roots[] = {stream, stream_slot_function(vm, "", 1, stream_construct_hook_callback, slots, countof(slots))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion completion = stream_call_method(vm, stream, "_construct", roots + 1, 1);
    if (completion.kind == MAL_COMPLETION_THROW) {
        MalValue error = completion.value;
        stream_clear_completion(vm);
        stream_construct_hook_callback(vm, MAL_VALUE_UNDEFINED, &error, 1, MAL_VALUE_UNDEFINED, roots[1]);
    }
    mal_gc_unroot(&root);
}

static void stream_complete_construct_hook(MalVm *vm, MalValue stream, MalValue callback_value, MalValue error) {
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callback_value);
    if (mal_value_is_truthy(callback->slots[1])) {
        if (mal_value_is_nil(error)) {
            error = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Callback called multiple times",
                "ERR_MULTIPLE_CALLBACK");
        }
        stream_error_or_destroy(vm, stream, error);
        return;
    }
    mal_native_function_object_set_slot(callback, 1, mal_value_new_boolean(true));
    stream_set_option_off(vm, stream, STREAM_FLAG_MAL_CONSTRUCTING, false);
    if (stream_is_destroyed(vm, stream)) {
        MalValue args[] = {stream_constructor_slot(vm, STREAM_CTOR_DESTROY_EVENT), error};
        stream_call_method(vm, stream, "emit", args, countof(args));
    } else if (mal_value_is_truthy(error)) {
        stream_error_or_destroy(vm, stream, error);
    } else {
        MalValue event = stream_constructor_slot(vm, STREAM_CTOR_CONSTRUCT_EVENT);
        stream_call_method(vm, stream, "emit", &event, 1);
    }
}

static MalValue stream_run_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) args;
    (void) argc;
    (void) new_target;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    i32 action = mal_value_to_i32(mal_native_function_object_get_slot(task, 0));
    MalValue stream = mal_native_function_object_get_slot(task, 1);
    if (action == STREAM_TASK_WRITE_DONE) {
        MalValue error = mal_native_function_object_get_slot(task, 3);
        StreamView state = {.value = MAL_VALUE_UNDEFINED};
        if (mal_value_is_nil(error)) {
            state = stream_view(vm, stream_public_state(vm, stream, true));
            if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
            if (mal_value_is_object(state.value)) {
                i32 pending = stream_view_i32(vm, &state, STREAM_FIELD_MAL_PENDING_AFTER_WRITES, 0);
                stream_view_set(vm, &state, STREAM_FIELD_MAL_PENDING_AFTER_WRITES, mal_value_from_i32(pending - 1));
            }
        }
        stream_after_write(vm, stream, &state, mal_native_function_object_get_slot(task, 2), error);
    } else if (action == STREAM_TASK_TRANSFORM_END_WRITE) {
        MalNativeFunctionObject *done = mal_value_to_native_function_object(task->slots[2]);
        StreamView state = stream_view(vm, task->slots[3]);
        stream_write_finish(vm, stream, &state, done->slots[STREAM_DONE_CALLBACK],
            mal_value_to_i32(done->slots[STREAM_DONE_SIZE]), false);
    } else if (action == STREAM_TASK_DESTROY_EVENTS) {
        stream_emit_destroy_events(vm, stream, mal_native_function_object_get_slot(task, 3));
    } else if (action == STREAM_TASK_EMIT_ERROR) {
        stream_emit_error_once(vm, stream, mal_native_function_object_get_slot(task, 3));
    } else if (action == STREAM_TASK_CONSTRUCT_DONE) {
        stream_complete_construct_hook(vm, stream, task->slots[2], task->slots[3]);
    } else {
        stream_run_receiver_task(vm, action, stream);
    }
    return mal_value_new_undefined();
}

static void stream_run_receiver_task(MalVm *vm, i32 action, MalValue stream) {
    if (action == STREAM_TASK_FINISH || action == STREAM_TASK_FINISH_AFTER_FINAL) {
        mal_node_stream_state_set(vm, stream_own(vm, stream, "_writableState"), "_malFinishScheduled",
            mal_value_new_boolean(false));
        if (action == STREAM_TASK_FINISH_AFTER_FINAL || !stream_is_destroyed(vm, stream)) {
            stream_emit_finish(vm, stream);
        }
    } else if (action == STREAM_TASK_END_READABLE) {
        mal_node_stream_state_set(vm, stream_own(vm, stream, "_readableState"), "_malEndScheduled",
            mal_value_new_boolean(false));
        // Like endReadableNT, a destroy() before this tick still emits 'end' unless the
        // stream errored or already emitted 'close'.
        if (!mal_value_is_truthy(stream_error_of(vm, stream)) && !stream_close_emitted(vm, stream)) {
            stream_end_readable(vm, stream);
            if (vm->completion.kind == MAL_COMPLETION_THROW || stream_is_destroyed(vm, stream)) return;
            if (stream_side_open(vm, stream, true)
                && stream_own(vm, stream, "allowHalfOpen") == mal_value_new_boolean(false)) {
                // end listeners can still queue writes on this tick.
                stream_enqueue_receiver_task(vm, STREAM_TASK_END_WRITABLE, stream);
            } else if (stream_auto_destroy_after(vm, stream, false)) {
                stream_call_method(vm, stream, "destroy", nullptr, 0);
            }
        }
    } else if (action == STREAM_TASK_END_WRITABLE) {
        if (stream_side_open(vm, stream, true) && !stream_is_destroyed(vm, stream))
            stream_call_method(vm, stream, "end", nullptr, 0);
    } else if (action == STREAM_TASK_PULL) {
        StreamView self = stream_view(vm, stream);
        StreamView state = stream_view(vm, stream_view_get(vm, &self, STREAM_FIELD_READABLE_STATE));
        if (mal_value_is_object(state.value)) {
            stream_view_set(vm, &state, STREAM_FIELD_MAL_READ_SCHEDULED, mal_value_new_boolean(false));
        }
        // The resume tick owns flow while a resume is pending. A synchronous
        // push(null) still takes the EOF path and can queue 'end' before 'finish'.
        if (!stream_view_true(vm, &state, STREAM_FIELD_RESUME_SCHEDULED)) stream_start_pull(vm, stream, false);
    } else if (action == STREAM_TASK_RESUME) {
        stream_start_pull(vm, stream, true);
    } else if (action == STREAM_TASK_EMIT_READABLE) {
        stream_emit_readable_now(vm, stream);
    } else if (action == STREAM_TASK_READ_ZERO) {
        stream_read_core(vm, stream, mal_value_from_i32(0), false);
    } else if (action == STREAM_TASK_UPDATE_READABLE_LISTENING) {
        stream_update_readable_listening(vm, stream);
    } else if (action == STREAM_TASK_READ_MORE) {
        stream_read_more_now(vm, stream);
    } else if (action == STREAM_TASK_CONSTRUCT) {
        stream_call_construct_hook(vm, stream);
    }
}

typedef struct StreamMethod {
    const char *name;
    i32 length;
    MalNativeFunctionCallback callback;
} StreamMethod;

static MalValue stream_function(
    MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback) {
    return mal_value_from_native_function_object(
        mal_native_function_object_new_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) name), length, callback));
}

enum {
    STREAM_COMPLETION_FINISHED,
    STREAM_COMPLETION_PIPELINE,
};

enum {
    STREAM_LIFECYCLE_END,
    STREAM_LIFECYCLE_FINISH,
    STREAM_LIFECYCLE_ERROR,
    STREAM_LIFECYCLE_CLOSE,
    STREAM_PIPELINE_ERROR,
    STREAM_PIPELINE_CLOSE,
    STREAM_PIPELINE_COMPLETE,
};

static MalValue stream_lifecycle_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee);

static void stream_array_push_value(MalArrayObject *array, MalValue value) {
    mal_array_object_store(
        array, mal_key_index(mal_array_object_length(array)), value);
}

static void stream_complete_lifecycle(MalVm *vm, MalValue state) {
    MalRootSpan root;
    mal_gc_root(&root, &state, 1);
    if (stream_truthy_own(vm, state, "called")) {
        mal_gc_unroot(&root);
        return;
    }
    stream_set(vm, state, "called", mal_value_new_boolean(true));
    stream_set(vm, state, "scheduled", mal_value_new_boolean(false));
    MalValue callback = stream_own(vm, state, "callback");
    MalValue error = stream_own(vm, state, "error");
    bool has_error = stream_truthy_own(vm, state, "hasError");
    i32 mode = stream_i32_own(
        vm, state, "mode", STREAM_COMPLETION_FINISHED);
    MalValue callback_args[] = {
        has_error ? error : mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    if (mal_value_is_callable(callback)) {
        if (mode == STREAM_COMPLETION_PIPELINE) {
            mal_vm_call_value(
                vm, callback, mal_value_new_undefined(), callback_args, 2);
        } else {
            mal_vm_call_value(
                vm, callback, stream_own(vm, state, "stream"),
                has_error ? callback_args : nullptr, has_error ? 1 : 0);
        }
    }
    mal_gc_unroot(&root);
}

static MalValue stream_completion_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    stream_complete_lifecycle(vm, mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    return MAL_VALUE_UNDEFINED;
}

static void stream_schedule_completion(
    MalVm *vm, MalValue state, MalValue error, bool has_error) {
    if (stream_truthy_own(vm, state, "called")
        || stream_truthy_own(vm, state, "scheduled")) {
        return;
    }
    MalValue roots[] = {state, error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[0], "scheduled", mal_value_new_boolean(true));
    stream_set(vm, roots[0], "hasError", mal_value_new_boolean(has_error));
    stream_set(
        vm, roots[0], "error",
        has_error ? roots[1] : mal_value_new_undefined());
    roots[2] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "streamCompletion"),
            stream_completion_task, roots, 1));
    mal_vm_enqueue_next_tick(vm, roots[2]);
    mal_gc_unroot(&root);
}

static bool stream_register_lifecycle_listener(
    MalVm *vm, MalValue state, MalValue stream, const char *event,
    i32 kind, i32 stream_index) {
    MalValue roots[] = {
        state,
        stream,
        mal_value_from_string(
            mal_intrinsic_ascii(vm, (const byte *) event)),
        mal_value_new_undefined(),
        stream_own(vm, state, "registrations"),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue slots[] = {
        roots[0], mal_value_from_i32(kind), mal_value_from_i32(stream_index),
    };
    roots[3] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "streamLifecycle"),
            stream_lifecycle_listener, slots, countof(slots)));
    MalValue on_args[] = {roots[2], roots[3]};
    stream_call_method(vm, roots[1], "on", on_args, 2);
    bool ok = vm->completion.kind != MAL_COMPLETION_THROW;
    if (ok && mal_value_is_array_object(roots[4])) {
        MalArrayObject *registrations = mal_value_to_array_object(roots[4]);
        stream_array_push_value(registrations, roots[1]);
        stream_array_push_value(registrations, roots[2]);
        stream_array_push_value(registrations, roots[3]);
    }
    mal_gc_unroot(&root);
    return ok;
}

static MalValue stream_cleanup_finished(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) args;
    (void) argc;
    (void) new_target;
    MalValue roots[] = {
        mal_native_function_object_get_slot(
            mal_value_to_native_function_object(callee), 0),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = stream_own(vm, roots[0], "registrations");
    if (mal_value_is_array_object(roots[1])) {
        MalArrayObject *registrations = mal_value_to_array_object(roots[1]);
        u32 length = mal_array_object_length(registrations);
        for (u32 i = 0; i + 2 < length; i += 3) {
            roots[2] = stream_array_at(registrations, i);
            MalValue remove_args[] = {
                stream_array_at(registrations, i + 1),
                stream_array_at(registrations, i + 2),
            };
            stream_call_method(vm, roots[2], "removeListener", remove_args, 2);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        }
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[3] = stream_new_array(vm);
        stream_set(vm, roots[0], "registrations", roots[3]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool stream_option_enabled(
    MalVm *vm, MalValue options, const char *name, bool fallback) {
    if (mal_value_is_nil(options)) return fallback;
    MalValue value = stream_option(vm, options, name);
    return vm->completion.kind != MAL_COMPLETION_THROW
        && (!mal_value_is_boolean(value) || mal_value_to_boolean(value));
}

static bool stream_finished_sides(
    MalVm *vm, MalValue stream, bool *readable, bool *writable,
    bool *legacy_readable, bool *legacy_writable) {
    MalValue roots[] = {stream, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    *readable = stream_is_readable(vm, roots[0]);
    *writable = stream_is_writable(vm, roots[0]);
    *legacy_readable = false;
    *legacy_writable = false;
    if (!stream_get(vm, roots[0], "on", &roots[1])) goto failed;
    if (mal_value_is_callable(roots[1])) {
        if (!*writable) {
            if (!stream_get(vm, roots[0], "write", &roots[1])) goto failed;
            *legacy_writable = mal_value_is_callable(roots[1]);
            *writable = *legacy_writable;
        }
        if (!*readable) {
            if (!stream_get(vm, roots[0], "pipe", &roots[1])) goto failed;
            bool pipe = mal_value_is_callable(roots[1]);
            if (!stream_get(vm, roots[0], "readable", &roots[1])) goto failed;
            *legacy_readable = pipe && (!*writable || mal_value_is_truthy(roots[1]));
            *readable = *legacy_readable;
        }
    }
    mal_gc_unroot(&root);
    return true;
failed:
    mal_gc_unroot(&root);
    return false;
}

static bool stream_finished_side_done(
    MalVm *vm, MalValue stream, const char *ended, const char *enabled, bool legacy) {
    MalValue value = mal_value_new_undefined();
    if (!stream_get(vm, stream, ended, &value)) return false;
    if (mal_value_is_boolean(value)) return mal_value_to_boolean(value);
    if (!legacy || !stream_get(vm, stream, enabled, &value)) return false;
    return mal_value_is_boolean(value) && !mal_value_to_boolean(value);
}

static MalValue stream_finished_close_error(MalVm *vm, MalValue stream, bool done) {
    MalValue error = stream_error_of(vm, stream);
    if (!done && mal_value_is_nil(error)) {
        error = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "Premature close", "ERR_STREAM_PREMATURE_CLOSE");
    }
    return error;
}

static bool stream_finished_common(
    MalVm *vm, MalValue stream, MalValue options, MalValue callback,
    MalValue *cleanup_out) {
    if (!mal_value_is_callable(callback)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The callback argument must be a function");
        return false;
    }
    if (!mal_value_is_nil(options) && !mal_value_is_object(options)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The options argument must be an object");
        return false;
    }
    bool has_readable, has_writable, legacy_readable, legacy_writable;
    if (!mal_value_is_object(stream)
        || !stream_finished_sides(vm, stream, &has_readable, &has_writable,
                                  &legacy_readable, &legacy_writable)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                               "The stream argument must be a Node.js stream");
        return false;
    }
    if (!has_readable && !has_writable) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The stream argument must be a Node.js stream");
        return false;
    }
    bool readable = has_readable
        && stream_option_enabled(vm, options, "readable", true);
    bool writable = has_writable
        && stream_option_enabled(vm, options, "writable", true);
    bool monitor_error = stream_option_enabled(vm, options, "error", true);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;

    MalValue roots[] = {
        stream, options, callback, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[4] = stream_new_array(vm);
    stream_set(vm, roots[3], "callback", roots[2]);
    stream_set(vm, roots[3], "stream", roots[0]);
    stream_set(vm, roots[3], "legacyWritable", mal_value_new_boolean(legacy_writable));
    stream_set(vm, roots[3], "registrations", roots[4]);
    stream_set(vm, roots[3], "mode",
               mal_value_from_i32(STREAM_COMPLETION_FINISHED));
    stream_set(vm, roots[3], "called", mal_value_new_boolean(false));
    stream_set(vm, roots[3], "scheduled", mal_value_new_boolean(false));
    stream_set(vm, roots[3], "readable", mal_value_new_boolean(readable));
    stream_set(vm, roots[3], "writable", mal_value_new_boolean(writable));
    stream_set(
        vm, roots[3], "readableDone",
        mal_value_new_boolean(!readable
            || stream_finished_side_done(vm, roots[0], "readableEnded", "readable", legacy_readable)));
    stream_set(
        vm, roots[3], "writableDone",
        mal_value_new_boolean(!writable
            || stream_finished_side_done(vm, roots[0], "writableFinished", "writable", legacy_writable)));

    bool ok = vm->completion.kind != MAL_COMPLETION_THROW
        && (!readable || stream_register_lifecycle_listener(
                   vm, roots[3], roots[0], "end", STREAM_LIFECYCLE_END, 0))
        && (!writable || stream_register_lifecycle_listener(
                   vm, roots[3], roots[0], "finish", STREAM_LIFECYCLE_FINISH, 0))
        && (!legacy_writable || readable || stream_register_lifecycle_listener(
                   vm, roots[3], roots[0], "end", STREAM_LIFECYCLE_END, 0))
        && (!monitor_error || stream_register_lifecycle_listener(
                   vm, roots[3], roots[0], "error", STREAM_LIFECYCLE_ERROR, 0))
        && stream_register_lifecycle_listener(
            vm, roots[3], roots[0], "close", STREAM_LIFECYCLE_CLOSE, 0);
    if (ok) {
        MalValue slot = roots[3];
        roots[5] = mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots_arity(
                &vm->heap,
                mal_value_to_object(
                    vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_static_ascii(vm, (const byte *) "cleanup"), 0,
                stream_cleanup_finished, &slot, 1));
        if (cleanup_out != nullptr) *cleanup_out = roots[5];
        bool done = stream_truthy_own(vm, roots[3], "readableDone")
            && stream_truthy_own(vm, roots[3], "writableDone");
        bool closed = stream_truthy_own(vm, roots[0], "closed")
            || ((legacy_readable || legacy_writable) && stream_is_destroyed(vm, roots[0]));
        if (closed) {
            roots[6] = stream_finished_close_error(vm, roots[0], done);
            stream_schedule_completion(vm, roots[3], roots[6], !mal_value_is_nil(roots[6]));
        } else if (done) {
            stream_schedule_completion(
                vm, roots[3], mal_value_new_undefined(), false);
        }
    }
    mal_gc_unroot(&root);
    return ok;
}

static MalValue stream_finished(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue stream = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue options = argc > 2 ? args[1] : mal_value_new_undefined();
    MalValue callback = argc > 2
        ? args[2]
        : (argc > 1 ? args[1] : mal_value_new_undefined());
    MalValue cleanup = mal_value_new_undefined();
    if (!stream_finished_common(vm, stream, options, callback, &cleanup)) {
        return mal_value_new_undefined();
    }
    return cleanup;
}

static bool stream_pipeline_role_complete(
    MalVm *vm, MalValue stream, i32 index, i32 count) {
    return (index >= count - 1 || stream_flag(vm, stream, "readableEnded"))
        && (index <= 0 || stream_flag(vm, stream, "writableFinished"));
}

static void stream_pipeline_fail(
    MalVm *vm, MalValue state, MalValue error) {
    if (stream_truthy_own(vm, state, "called")
        || stream_truthy_own(vm, state, "scheduled")) {
        return;
    }
    MalValue roots[] = {
        state, error, stream_own(vm, state, "streams"),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_schedule_completion(vm, roots[0], roots[1], true);
    if (mal_value_is_array_object(roots[2])) {
        MalArrayObject *streams = mal_value_to_array_object(roots[2]);
        u32 length = mal_array_object_length(streams);
        for (u32 i = 0; i < length; i++) {
            roots[3] = stream_array_at(streams, i);
            if (mal_value_is_object(roots[3])
                && !stream_is_destroyed(vm, roots[3])) {
                stream_destroy(
                    vm, roots[3], roots + 1, 1,
                    mal_value_new_undefined(), mal_value_new_undefined());
                if (vm->completion.kind == MAL_COMPLETION_THROW) {
                    stream_clear_completion(vm);
                }
            }
        }
    }
    mal_gc_unroot(&root);
}

static MalValue stream_lifecycle_listener(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalNativeFunctionObject *listener =
        mal_value_to_native_function_object(callee);
    MalValue roots[] = {
        mal_native_function_object_get_slot(listener, 0),
        argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_truthy_own(vm, roots[0], "called")
        || stream_truthy_own(vm, roots[0], "scheduled")) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    i32 kind = mal_value_to_i32(
        mal_native_function_object_get_slot(listener, 1));
    if (kind == STREAM_LIFECYCLE_END) {
        stream_set(vm, roots[0], "readableDone", mal_value_new_boolean(true));
        if (stream_truthy_own(vm, roots[0], "legacyWritable")
            && stream_finished_side_done(vm, receiver, "writableFinished", "writable", true))
            stream_set(vm, roots[0], "writableDone", mal_value_new_boolean(true));
    } else if (kind == STREAM_LIFECYCLE_FINISH) {
        stream_set(vm, roots[0], "writableDone", mal_value_new_boolean(true));
    } else if (kind == STREAM_LIFECYCLE_ERROR) {
        stream_set(vm, roots[0], "error", roots[1]);
        stream_set(vm, roots[0], "hasError", mal_value_new_boolean(true));
        stream_complete_lifecycle(vm, roots[0]);
    } else if (kind == STREAM_LIFECYCLE_CLOSE) {
        if (stream_truthy_own(vm, roots[0], "legacyWritable")
            && stream_finished_side_done(vm, receiver, "writableFinished", "writable", true))
            stream_set(vm, roots[0], "writableDone", mal_value_new_boolean(true));
        bool done = stream_truthy_own(vm, roots[0], "readableDone")
            && stream_truthy_own(vm, roots[0], "writableDone");
        roots[2] = stream_finished_close_error(vm, receiver, done);
        stream_set(vm, roots[0], "error", roots[2]);
        stream_set(vm, roots[0], "hasError", mal_value_new_boolean(!mal_value_is_nil(roots[2])));
        stream_complete_lifecycle(vm, roots[0]);
    } else if (kind == STREAM_PIPELINE_ERROR) {
        stream_pipeline_fail(vm, roots[0], roots[1]);
    } else if (kind == STREAM_PIPELINE_CLOSE) {
        i32 index = mal_value_to_i32(
            mal_native_function_object_get_slot(listener, 2));
        roots[2] = stream_own(vm, roots[0], "streams");
        i32 count = mal_value_is_array_object(roots[2])
            ? (i32) mal_array_object_length(mal_value_to_array_object(roots[2]))
            : 0;
        MalValue stream = count > index
            ? stream_array_at(mal_value_to_array_object(roots[2]), (u32) index)
            : mal_value_new_undefined();
        if (!stream_pipeline_role_complete(vm, stream, index, count)) {
            MalValue error = mal_node_code_error(
                vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "Premature close", "ERR_STREAM_PREMATURE_CLOSE");
            stream_pipeline_fail(vm, roots[0], error);
        }
    } else if (kind == STREAM_PIPELINE_COMPLETE) {
        stream_schedule_completion(
            vm, roots[0], mal_value_new_undefined(), false);
    }
    if ((kind == STREAM_LIFECYCLE_END || kind == STREAM_LIFECYCLE_FINISH)
        && stream_truthy_own(vm, roots[0], "readableDone")
        && stream_truthy_own(vm, roots[0], "writableDone")) {
        stream_complete_lifecycle(vm, roots[0]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool stream_prototype_chain_has(MalValue value, MalValue prototype) {
    if (!mal_value_is_object(value) || !mal_value_is_object(prototype)) return false;
    for (MalObject *cursor = mal_object_get_prototype(mal_value_to_object(value)); cursor != nullptr;
         cursor = mal_object_get_prototype(cursor)) {
        if (cursor == mal_value_to_object(prototype)) return true;
    }
    return false;
}

/* A stage qualifies by its state ([[Get]], as Node checks) or, for lazily initialized
 * streams such as crypto Hash whose state appears on first stream method call, by
 * inheriting the Readable/Writable prototypes. */
static bool stream_has_state(MalVm *vm, MalValue value, const char *name) {
    MalValue state = mal_value_new_undefined();
    if (mal_value_is_object(value) && stream_get(vm, value, name, &state) && mal_value_is_object(state)) return true;
    if (strcmp(name, "_readableState") == 0) {
        return stream_prototype_chain_has(value, vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_PROTOTYPE]);
    }
    return stream_prototype_chain_has(value, vm->intrinsics[MAL_INTRINSIC_NODE_WRITABLE_PROTOTYPE])
        || stream_prototype_chain_has(value, vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_PROTOTYPE]);
}

static bool stream_collect_pipeline_streams(
    MalVm *vm, const MalValue *args, i32 argc, MalValue *out) {
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    i32 count = argc;
    MalArrayObject *input = nullptr;
    if (argc == 1 && mal_value_is_array_object(args[0])) {
        input = mal_value_to_array_object(args[0]);
        count = (i32) mal_array_object_length(input);
    }
    if (count < 2) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The streams argument must contain at least two streams");
        mal_gc_unroot(&root);
        return false;
    }
    roots[0] = mal_value_from_array_object(
        mal_intrinsic_new_dense_array(vm, (u32) count));
    MalArrayObject *streams = mal_value_to_array_object(roots[0]);
    for (i32 i = 0; i < count; i++) {
        roots[1] = input != nullptr
            ? stream_array_at(input, (u32) i)
            : args[i];
        // Node checks through [[Get]], so a lazily initialized stream initializes here.
        bool readable_stage = stream_has_state(vm, roots[1], "_readableState");
        bool writable_stage = stream_has_state(vm, roots[1], "_writableState");
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&root);
            return false;
        }
        bool valid = i == 0
            ? readable_stage
            : (i == count - 1 ? writable_stage : readable_stage && writable_stage);
        if (!valid) {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Each pipeline stage must be a compatible Node.js stream");
            mal_gc_unroot(&root);
            return false;
        }
        mal_array_object_store(streams, mal_key_index((u32) i), roots[1]);
    }
    *out = roots[0];
    mal_gc_unroot(&root);
    return true;
}

static MalValue stream_pipeline_common(
    MalVm *vm, const MalValue *args, i32 argc, MalValue callback) {
    MalValue roots[] = {
        mal_value_new_undefined(), callback, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!stream_collect_pipeline_streams(vm, args, argc, roots)) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[3] = stream_new_array(vm);
    MalArrayObject *streams = mal_value_to_array_object(roots[0]);
    i32 count = (i32) mal_array_object_length(streams);
    roots[4] = stream_array_at(streams, (u32) count - 1);
    stream_set(vm, roots[2], "callback", roots[1]);
    stream_set(vm, roots[2], "streams", roots[0]);
    stream_set(vm, roots[2], "registrations", roots[3]);
    stream_set(vm, roots[2], "mode",
               mal_value_from_i32(STREAM_COMPLETION_PIPELINE));
    stream_set(vm, roots[2], "called", mal_value_new_boolean(false));
    stream_set(vm, roots[2], "scheduled", mal_value_new_boolean(false));

    bool ok = true;
    for (i32 i = 0; i < count && ok; i++) {
        roots[5] = stream_array_at(streams, (u32) i);
        ok = stream_register_lifecycle_listener(
            vm, roots[2], roots[5], "error", STREAM_PIPELINE_ERROR, i)
            && stream_register_lifecycle_listener(
                vm, roots[2], roots[5], "close", STREAM_PIPELINE_CLOSE, i);
    }
    if (ok) {
        ok = stream_register_lifecycle_listener(
            vm, roots[2], roots[4], "finish", STREAM_PIPELINE_COMPLETE,
            count - 1);
    }
    for (i32 i = 0; i + 1 < count && ok; i++) {
        roots[5] = stream_array_at(streams, (u32) i);
        roots[6] = stream_array_at(streams, (u32) i + 1);
        MalCompletion completion = stream_call_method(
            vm, roots[5], "pipe", roots + 6, 1);
        if (completion.kind == MAL_COMPLETION_THROW) {
            roots[6] = completion.value;
            stream_clear_completion(vm);
            stream_pipeline_fail(vm, roots[2], roots[6]);
            break;
        }
    }
    if (ok && stream_flag(vm, roots[4], "writableFinished")) {
        stream_schedule_completion(
            vm, roots[2], mal_value_new_undefined(), false);
    }
    MalValue result = roots[4];
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_slot_function(MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback,
    const MalValue *slots, i32 count);
static bool stream_is_node_stream(MalVm *vm, MalValue value);
static bool stream_has_state(MalVm *vm, MalValue value, const char *name);
static MalValue df_duplexify(MalVm *vm, MalValue body, const char *name);
static bool df_is_readable(MalVm *vm, MalValue value);
static MalValue pl_from_readable(MalVm *vm, MalValue stream);
static MalValue stream_finished(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee);

/* pipeline() with function, iterable and Web Stream stages, translated from Node 26
 * lib/internal/streams/pipeline.js. Pure Node stream pipelines use the pipe-based path above.
 * State lives on one object: the callback, first error, final value, outstanding finish
 * count, the stream stages to destroy on error, and the AbortController whose signal
 * function stages receive. */
static bool pl_is_iterable(MalVm *vm, MalValue value, i32 which) {
    if (!mal_value_is_object(value) && !mal_value_is_string(value)) return false;
    MalValue method = mal_value_new_undefined();
    if (which != 2) {
        mal_vm_get_property(vm, value, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &method);
        if (mal_value_is_callable(method)) return true;
        if (which == 1 || vm->completion.kind == MAL_COMPLETION_THROW) return false;
    }
    mal_vm_get_property(vm, value, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &method);
    return mal_value_is_callable(method);
}

static bool pl_has_method(MalVm *vm, MalValue value, const char *name) {
    MalValue method = mal_value_new_undefined();
    return mal_value_is_object(value) && stream_get(vm, value, name, &method) && mal_value_is_callable(method);
}

/* lib/internal/streams/utils.js duck typing for Web Streams. The runtime's own streams
 * are recognized by brand first, since their native objects may expose Node-stream-like
 * fields. */
static bool stream_is_web_readable(MalValue value) {
    // All Web Streams share the same heap type, including their readers and controllers.
    return mal_value_is_readable_stream_object(value)
        && mal_value_to_readable_stream_object(value)->kind == MAL_READABLE_STREAM;
}

static bool pl_is_node_stream(MalVm *vm, MalValue value) {
    return !mal_value_is_readable_stream_object(value) && stream_is_node_stream(vm, value);
}

static bool pl_is_web_readable(MalVm *vm, MalValue value) {
    if (stream_is_web_readable(value)) return true;
    return mal_value_is_object(value) && !pl_is_node_stream(vm, value) && pl_has_method(vm, value, "pipeThrough")
        && pl_has_method(vm, value, "getReader") && pl_has_method(vm, value, "cancel");
}

static bool pl_is_web_writable(MalVm *vm, MalValue value) {
    if (mal_writable_stream_is_stream(value)) return true;
    return mal_value_is_object(value) && !pl_is_node_stream(vm, value) && pl_has_method(vm, value, "getWriter")
        && pl_has_method(vm, value, "abort");
}

static bool pl_is_web_transform(MalVm *vm, MalValue value) {
    if (!mal_value_is_object(value) || pl_is_node_stream(vm, value)) return false;
    MalValue roots[] = {value, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool result = stream_get(vm, roots[0], "readable", &roots[1])
        && mal_value_is_object(roots[1]) && !mal_value_is_callable(roots[1])
        && stream_get(vm, roots[0], "writable", &roots[2])
        && mal_value_is_object(roots[2]) && !mal_value_is_callable(roots[2]);
    mal_gc_unroot(&root);
    return result;
}

static MalValue pl_make_async_iterable(MalVm *vm, MalValue value) {
    if (pl_is_iterable(vm, value, 0)) return value;
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        if (df_is_readable(vm, value)) return pl_from_readable(vm, value);
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_node_throw_invalid_arg_type(vm, "val", "an instance of Readable, Iterable, or AsyncIterable", value);
    }
    return mal_value_new_undefined();
}

static MalValue pl_slot(MalValue callee, i32 index) {
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), index);
}

static MalValue pl_invoke_callback(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue state = pl_slot(callee, 0);
    MalValue roots[] = {stream_own(vm, state, "callback"), stream_own(vm, state, "error"), stream_own(vm, state, "value")};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue call_args[] = {mal_value_is_undefined(roots[1]) ? mal_value_new_undefined() : roots[1], roots[2]};
    mal_vm_call_value(vm, roots[0], mal_value_new_undefined(), call_args, 2);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool pl_is_teardown_error(MalVm *vm, MalValue error) {
    if (!mal_value_is_object(error)) return false;
    MalValue field = mal_value_new_undefined();
    if (stream_get(vm, error, "code", &field) && mal_value_is_string(field)
        && mal_string_equals_ascii(mal_value_to_string(field), "ERR_STREAM_PREMATURE_CLOSE")) return true;
    return stream_get(vm, error, "name", &field) && mal_value_is_string(field)
        && mal_string_equals_ascii(mal_value_to_string(field), "AbortError");
}

static void pl_finish_impl(MalVm *vm, MalValue state, MalValue error, bool final) {
    if (stream_truthy_own(vm, state, "called")) return;
    MalValue roots[] = {state, error, stream_own(vm, state, "error"), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_truthy(roots[1])) {
        if (!mal_value_is_truthy(roots[2]) || pl_is_teardown_error(vm, roots[2])) {
            stream_set(vm, roots[0], "error", roots[1]);
            roots[2] = roots[1];
        }
    }
    if (!mal_value_is_truthy(roots[2]) && !final) {
        mal_gc_unroot(&root);
        return;
    }
    mal_abort_signal_remove_algorithm(stream_own(vm, roots[0], "outerSignal"),
        stream_own(vm, roots[0], "outerAbort"));
    roots[3] = stream_own(vm, roots[0], "destroys");
    if (!stream_truthy_own(vm, roots[0], "tearingDown")) {
        stream_set(vm, roots[0], "tearingDown", mal_value_new_boolean(true));
        stream_set(vm, roots[0], "destroyed", mal_value_new_boolean(mal_value_is_truthy(roots[2])));
        for (u32 i = 0; i < mal_array_object_length(mal_value_to_array_object(roots[3])); i++) {
            MalValue target = stream_array_at(mal_value_to_array_object(roots[3]), i);
            if (mal_value_is_undefined(target) || stream_is_destroyed(vm, target)) continue;
            MalValue reason = mal_value_is_truthy(roots[2]) ? roots[2]
                : mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                    "Cannot call pipe after a stream was destroyed", "ERR_STREAM_DESTROYED");
            stream_call_method(vm, target, "destroy", &reason, 1);
            stream_clear_completion(vm);
        }
    }
    MalValue controller = stream_own(vm, roots[0], "controller");
    if (mal_value_is_object(controller)) {
        stream_call_method(vm, controller, "abort", nullptr, 0);
        stream_clear_completion(vm);
    }
    if (final) {
        stream_set(vm, roots[0], "called", mal_value_new_boolean(true));
        MalValue cleanup = stream_own(vm, roots[0], "tailCleanup");
        if (!mal_value_is_truthy(roots[2]) && mal_value_is_callable(cleanup)) {
            mal_vm_call_value(vm, cleanup, mal_value_new_undefined(), nullptr, 0);
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
                mal_gc_unroot(&root);
                return;
            }
        }
        MalValue task = stream_slot_function(vm, "pipelineCallback", 0, pl_invoke_callback, &roots[0], 1);
        mal_vm_enqueue_next_tick(vm, task);
    }
    mal_gc_unroot(&root);
}

static MalValue pl_finish(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = pl_slot(callee, 0);
    i32 remaining = stream_i32_own(vm, state, "finishCount", 0) - 1;
    stream_set(vm, state, "finishCount", mal_value_from_i32(remaining));
    pl_finish_impl(vm, state, argc > 0 ? args[0] : mal_value_new_undefined(), remaining == 0);
    return mal_value_new_undefined();
}

static MalValue pl_observe_source(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    if (!argc || !mal_value_is_truthy(args[0])) return mal_value_new_undefined();
    if (!pl_is_teardown_error(vm, args[0]))
        pl_finish_impl(vm, pl_slot(callee, 0), args[0], false);
    return mal_value_new_undefined();
}

static MalValue pl_stage_finished(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    if (!argc || !mal_value_is_truthy(args[0])) {
        MalArrayObject *targets = mal_value_to_array_object(pl_slot(callee, 0));
        mal_array_object_store(targets, mal_key_index((u32) mal_value_to_i32(pl_slot(callee, 1))), mal_value_new_undefined());
    }
    return mal_vm_call_value(vm, pl_slot(callee, 2), mal_value_new_undefined(), args, argc).value;
}

// Only stages still unfinished when the last consumer settles need destruction.
static MalValue pl_watch_stage(MalVm *vm, MalValue state, MalValue stage, MalValue options, MalValue callback) {
    MalValue targets = stream_own(vm, state, "destroys");
    u32 index = mal_array_object_length(mal_value_to_array_object(targets));
    mal_array_object_store(mal_value_to_array_object(targets), mal_key_index(index), stage);
    MalValue slots[] = {targets, mal_value_from_i32((i32) index), callback};
    MalValue eos_args[] = {stage, options, stream_slot_function(vm, "", 1, pl_stage_finished, slots, 3)};
    return stream_finished(vm, mal_value_new_undefined(), eos_args, 3, mal_value_new_undefined(), mal_value_new_undefined());
}

static MalValue pl_finish_function(MalVm *vm, MalValue state) {
    stream_set(vm, state, "finishCount", mal_value_from_i32(stream_i32_own(vm, state, "finishCount", 0) + 1));
    return stream_slot_function(vm, "finish", 1, pl_finish, &state, 1);
}

static void pl_pump_step(MalVm *vm, MalValue pump);
static MalValue pl_web_abort(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee);

static void pl_pump_finish(MalVm *vm, MalValue pump, MalValue error) {
    MalValue roots[] = {stream_own(vm, pump, "finish"), error};
    if (!mal_value_is_callable(roots[0])) return;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, pump, "finish", mal_value_new_undefined());
    mal_vm_call_value(vm, roots[0], mal_value_new_undefined(), &roots[1], 1);
    mal_gc_unroot(&root);
}

static MalValue pl_pump_continue(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    pl_pump_step(vm, pl_slot(callee, 0));
    return mal_value_new_undefined();
}

static MalValue pl_pump_fail(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue pump = pl_slot(callee, 0);
    if (stream_truthy_own(vm, pump, "web")) return pl_web_abort(vm, self, args, argc, nt, callee);
    pl_pump_finish(vm, pump, argc ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue pl_noop(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_undefined();
}

/* Runs `then` once writer.ready settles; a rejected ready aborts the pump. */
static void pl_web_after_ready(MalVm *vm, MalValue pump, MalValue then) {
    MalValue roots[] = {pump, then, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_get(vm, stream_own(vm, roots[0], "writer"), "ready", &roots[2]);
    roots[3] = stream_slot_function(vm, "", 1, pl_web_abort, &roots[0], 1);
    MalValue then_args[] = {roots[1], roots[3]};
    MalCompletion chained = stream_call_method(vm, roots[2], "then", then_args, 2);
    if (chained.kind == MAL_COMPLETION_THROW) {
        roots[2] = chained.value;
        stream_clear_completion(vm);
        pl_web_abort(vm, mal_value_new_undefined(), &roots[2], 1, mal_value_new_undefined(), roots[3]);
    }
    mal_gc_unroot(&root);
}

static MalValue pl_web_write_ready(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_truthy_own(vm, roots[0], "aborted")) goto done;
    roots[1] = stream_own(vm, roots[0], "chunk");
    MalCompletion written = stream_call_method(vm, stream_own(vm, roots[0], "writer"), "write", &roots[1], 1);
    if (written.kind == MAL_COMPLETION_THROW) {
        roots[1] = written.value;
        stream_clear_completion(vm);
        pl_web_abort(vm, mal_value_new_undefined(), &roots[1], 1, mal_value_new_undefined(), callee);
    } else {
        roots[2] = stream_function(vm, "", 0, pl_noop);
        stream_call_method(vm, written.value, "catch", &roots[2], 1);
        stream_clear_completion(vm);
        pl_pump_step(vm, roots[0]);
    }
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue pl_web_closed(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue pump = pl_slot(callee, 0);
    if (!stream_truthy_own(vm, pump, "aborted")) pl_pump_finish(vm, pump, mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue pl_web_done_ready(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_truthy_own(vm, roots[0], "aborted")) goto done;
    if (!stream_truthy_own(vm, roots[0], "end")) {
        pl_pump_finish(vm, roots[0], mal_value_new_undefined());
    } else {
        roots[1] = stream_slot_function(vm, "", 0, pl_web_closed, &roots[0], 1);
        roots[2] = stream_slot_function(vm, "", 1, pl_web_abort, &roots[0], 1);
        MalCompletion closed = stream_call_method(vm, stream_own(vm, roots[0], "writer"), "close", nullptr, 0);
        if (closed.kind == MAL_COMPLETION_THROW) {
            MalValue error = closed.value;
            stream_clear_completion(vm);
            mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), &error, 1);
        } else {
            MalValue then_args[] = {roots[1], roots[2]};
            stream_call_method(vm, closed.value, "then", then_args, 2);
            stream_clear_completion(vm);
        }
    }
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue pl_web_abort_fulfilled(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    pl_pump_finish(vm, pl_slot(callee, 0), pl_slot(callee, 1));
    return mal_value_new_undefined();
}

static MalValue pl_web_abort_rejected(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    pl_pump_finish(vm, pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue pl_web_abort(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_callable(stream_own(vm, roots[0], "finish")) && !stream_truthy_own(vm, roots[0], "aborted")) {
        stream_set(vm, roots[0], "aborted", mal_value_new_boolean(true));
        roots[2] = stream_slot_function(vm, "", 0, pl_web_abort_fulfilled, roots, 2);
        roots[3] = stream_slot_function(vm, "", 1, pl_web_abort_rejected, roots, 1);
        MalCompletion aborted = stream_call_method(vm, stream_own(vm, roots[0], "writer"), "abort", &roots[1], 1);
        if (aborted.kind != MAL_COMPLETION_THROW) {
            aborted = stream_call_method(vm, aborted.value, "then", roots + 2, 2);
        }
        if (aborted.kind == MAL_COMPLETION_THROW) {
            roots[1] = aborted.value;
            stream_clear_completion(vm);
            pl_pump_finish(vm, roots[0], roots[1]);
        }
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue pl_stop_web_pump(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc;
    MalValue state = stream_own(vm, pl_slot(callee, 0), "state");
    MalValue error = stream_own(vm, state, "error");
    if (mal_value_is_truthy(error)) pl_web_abort(vm, self, &error, 1, nt, callee);
    return mal_value_new_undefined();
}

static MalValue pl_pump_result(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_truthy_own(vm, roots[0], "aborted")) goto done;
    MalValue writable = stream_own(vm, roots[0], "writable");
    MalValue done = mal_value_new_undefined();
    if (!mal_value_is_object(roots[1])) {
        roots[2] = mal_node_code_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator result is not an object",
            "ERR_INVALID_RETURN_VALUE");
        pl_pump_fail(vm, mal_value_new_undefined(), &roots[2], 1, mal_value_new_undefined(), callee);
        goto done;
    }
    stream_get(vm, roots[1], "done", &done);
    if (mal_value_is_truthy(done) && stream_truthy_own(vm, roots[0], "web")) {
        roots[3] = stream_slot_function(vm, "", 0, pl_web_done_ready, &roots[0], 1);
        pl_web_after_ready(vm, roots[0], roots[3]);
        goto done;
    }
    if (mal_value_is_truthy(done)) {
        if (stream_truthy_own(vm, roots[0], "end")) {
            stream_call_method(vm, writable, "end", nullptr, 0);
        }
        pl_pump_finish(vm, roots[0], mal_value_new_undefined());
        goto done;
    }
    stream_get(vm, roots[1], "value", &roots[2]);
    if (stream_truthy_own(vm, roots[0], "web")) {
        // pumpToWeb: await writer.ready, then write without awaiting the write itself.
        stream_set(vm, roots[0], "chunk", roots[2]);
        roots[3] = stream_slot_function(vm, "", 0, pl_web_write_ready, &roots[0], 1);
        pl_web_after_ready(vm, roots[0], roots[3]);
        goto done;
    }
    MalCompletion written = stream_call_method(vm, writable, "write", &roots[2], 1);
    if (written.kind == MAL_COMPLETION_THROW) {
        roots[2] = written.value;
        stream_clear_completion(vm);
        pl_pump_fail(vm, mal_value_new_undefined(), &roots[2], 1, mal_value_new_undefined(), callee);
        goto done;
    }
    roots[3] = stream_slot_function(vm, "", 0, pl_pump_continue, &roots[0], 1);
    if (mal_value_is_truthy(written.value)) {
        mal_vm_enqueue_reaction_job(vm, roots[3], false, mal_value_new_undefined(), mal_value_new_undefined(),
            mal_value_new_undefined());
    } else {
        MalValue once_args[] = {mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "drain")), roots[3]};
        stream_call_method(vm, writable, "once", once_args, 2);
    }
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue pl_pump_result(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee);

static MalValue pl_pump_sync_value(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_from_object(mal_intrinsic_new_object(vm))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[1], "value", roots[0]);
    stream_set(vm, roots[1], "done", mal_value_new_boolean(false));
    pl_pump_result(vm, mal_value_new_undefined(), &roots[1], 1, mal_value_new_undefined(), callee);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static void pl_pump_step(MalVm *vm, MalValue pump) {
    MalValue roots[] = {pump, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_truthy_own(vm, stream_own(vm, roots[0], "state"), "destroyed")) goto done;
    MalCompletion next = stream_call_method(vm, stream_own(vm, roots[0], "iterator"), "next", nullptr, 0);
    roots[1] = next.value;
    if (next.kind == MAL_COMPLETION_THROW) stream_clear_completion(vm);
    roots[2] = stream_slot_function(vm, "", 1, pl_pump_result, &roots[0], 1);
    roots[3] = stream_slot_function(vm, "", 1, pl_pump_fail, &roots[0], 1);
    if (next.kind == MAL_COMPLETION_THROW) {
        mal_vm_call_value(vm, roots[3], mal_value_new_undefined(), &roots[1], 1);
        goto done;
    }
    // for await: every step (sync iterators included) resumes after a promise settles.
    MalValue resolve_args[] = {roots[1]};
    MalValue promise_constructor = vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR];
    if (stream_truthy_own(vm, roots[0], "sync")) {
        stream_get(vm, roots[1], "value", &resolve_args[0]);
        MalValue done_value = mal_value_new_undefined();
        stream_get(vm, roots[1], "done", &done_value);
        if (mal_value_is_truthy(done_value)) {
            mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), &roots[1], 1);
            goto done;
        }
    }
    MalCompletion as_promise = stream_call_method(vm, promise_constructor, "resolve", resolve_args, 1);
    if (as_promise.kind == MAL_COMPLETION_THROW) {
        roots[1] = as_promise.value;
        stream_clear_completion(vm);
        mal_vm_call_value(vm, roots[3], mal_value_new_undefined(), &roots[1], 1);
        goto done;
    }
    roots[1] = as_promise.value;
    if (stream_truthy_own(vm, roots[0], "sync")) {
        // The awaited value becomes a {value, done:false} step result.
        roots[2] = stream_slot_function(vm, "", 1, pl_pump_sync_value, &roots[0], 1);
    }
    MalValue then_args[] = {roots[2], roots[3]};
    stream_call_method(vm, roots[1], "then", then_args, 2);
    stream_clear_completion(vm);
done:
    mal_gc_unroot(&root);
}

static MalValue pl_iterator_stopped(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    pl_pump_finish(vm, pl_slot(callee, 0), argc && mal_value_is_truthy(pl_slot(callee, 1))
        ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue pl_stop_node_pump(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue pump = pl_slot(callee, 0);
    if (!mal_value_is_callable(stream_own(vm, pump, "finish"))
        || !stream_truthy_own(vm, stream_own(vm, pump, "state"), "destroyed")) return mal_value_new_undefined();
    stream_set(vm, pump, "aborted", mal_value_new_boolean(true));
    MalValue roots[] = {pump, stream_own(vm, pump, "iterator"), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_get(vm, roots[1], "return", &roots[2]) && mal_value_is_callable(roots[2])) {
        MalCompletion closed = mal_vm_call_value(vm, roots[2], roots[1], nullptr, 0);
        if (closed.kind != MAL_COMPLETION_THROW && mal_promise_resolve_value(vm, closed.value, &roots[2])) {
            MalValue slots[] = {pump, mal_value_new_boolean(false)};
            roots[3] = stream_slot_function(vm, "", 1, pl_iterator_stopped, slots, 2);
            slots[1] = mal_value_new_boolean(true);
            roots[4] = stream_slot_function(vm, "", 1, pl_iterator_stopped, slots, 2);
            mal_promise_perform_then(vm, roots[2], roots[3], roots[4], mal_value_new_undefined(), mal_value_new_undefined());
            goto done;
        }
    }
    roots[2] = vm->completion.kind == MAL_COMPLETION_THROW ? vm->completion.value : mal_value_new_undefined();
    stream_clear_completion(vm);
    pl_pump_finish(vm, pump, roots[2]);
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static void pl_start_pump_into(MalVm *vm, MalValue state, MalValue iterable, MalValue writable, bool end, bool web);

static void pl_start_pump(MalVm *vm, MalValue state, MalValue iterable, MalValue writable, bool end) {
    pl_start_pump_into(vm, state, iterable, writable, end, false);
}

static void pl_start_pump_into(MalVm *vm, MalValue state, MalValue iterable, MalValue writable, bool end, bool web) {
    MalValue roots[] = {state, iterable, writable, mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[3], "state", roots[0]);
    stream_set(vm, roots[3], "writable", roots[2]);
    stream_set(vm, roots[3], "end", mal_value_new_boolean(end));
    if (web) {
        // A TransformStream accepts writes through its writable side.
        roots[4] = roots[2];
        if (pl_is_web_transform(vm, roots[2]) && !stream_get(vm, roots[2], "writable", &roots[4])) goto done;
        MalCompletion writer = stream_call_method(vm, roots[4], "getWriter", nullptr, 0);
        if (writer.kind == MAL_COMPLETION_THROW) goto done;
        stream_set(vm, roots[3], "writer", writer.value);
        stream_set(vm, roots[3], "web", mal_value_new_boolean(true));
    }
    stream_set(vm, roots[3], "finish", pl_finish_function(vm, roots[0]));

    bool sync = !pl_is_iterable(vm, roots[1], 1);
    MalValue method = mal_value_new_undefined();
    bool got_method = vm->completion.kind != MAL_COMPLETION_THROW
        && mal_vm_get_property(vm, roots[1], mal_intrinsic_symbol_key(vm,
            sync ? MAL_INTRINSIC_SYMBOL_ITERATOR : MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &method);
    MalCompletion iterator = got_method
        ? mal_vm_call_value(vm, method, roots[1], nullptr, 0) : vm->completion;
    if (iterator.kind == MAL_COMPLETION_THROW) {
        roots[4] = iterator.value;
        stream_clear_completion(vm);
        MalValue fail = stream_slot_function(vm, "", 1, pl_pump_fail, &roots[3], 1);
        pl_pump_fail(vm, mal_value_new_undefined(), &roots[4], 1, mal_value_new_undefined(), fail);
        goto done;
    }
    stream_set(vm, roots[3], "iterator", iterator.value);
    stream_set(vm, roots[3], "sync", mal_value_new_boolean(sync));
    roots[4] = stream_slot_function(vm, "", 0, web ? pl_stop_web_pump : pl_stop_node_pump, &roots[3], 1);
    MalValue signal = stream_own(vm, roots[0], "signal");
    if (mal_abort_signal_is_aborted(signal)) mal_vm_call_value(vm, roots[4], mal_value_new_undefined(), nullptr, 0);
    else mal_abort_signal_add_algorithm(signal, roots[4]);
    pl_pump_step(vm, roots[3]);
done:
    mal_gc_unroot(&root);
}

static MalValue stream_run_tick_callback(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue error = pl_slot(callee, 1);
    mal_vm_call_value(vm, pl_slot(callee, 0), mal_value_new_undefined(), &error, mal_value_is_undefined(error) ? 0 : 1);
    return mal_value_new_undefined();
}

static void stream_next_tick_callback(MalVm *vm, MalValue finish, MalValue error) {
    MalValue slots[] = {finish, error};
    MalValue task = stream_slot_function(vm, "", 0, stream_run_tick_callback, slots, 2);
    mal_vm_enqueue_next_tick(vm, task);
}

/* Slots: state, the PassThrough destination, finish, end. */
static MalValue pl_consumer_fulfilled(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), pl_slot(callee, 1), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[0], "value", roots[2]);
    if (!mal_value_is_nil(roots[2])) stream_call_method(vm, roots[1], "write", &roots[2], 1);
    if (mal_value_is_truthy(pl_slot(callee, 3))) stream_call_method(vm, roots[1], "end", nullptr, 0);
    stream_clear_completion(vm);
    stream_next_tick_callback(vm, pl_slot(callee, 2), mal_value_new_undefined());
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue pl_consumer_rejected(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 1), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_call_method(vm, roots[0], "destroy", &roots[1], 1);
    stream_clear_completion(vm);
    stream_next_tick_callback(vm, pl_slot(callee, 2), roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue pl_outer_abort(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue state = pl_slot(callee, 0);
    MalValue cause = mal_abort_signal_reason(stream_own(vm, state, "outerSignal"));
    pl_finish_impl(vm, state, mal_node_abort_error(vm, cause), false);
    return mal_value_new_undefined();
}

static void pl_throw_return_value(MalVm *vm, const char *input, const char *name, MalValue value) {
    char received[256];
    if (!mal_node_describe_received(vm, value, received, sizeof received)) return;
    char message[512];
    snprintf(message, sizeof message, "Expected %s to be returned from the \"%s\" function but got %s.", input, name,
        received);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_RETURN_VALUE");
}

static MalValue pl_signal_options(MalVm *vm, MalValue signal) {
    MalValue roots[] = {signal, mal_value_from_object(mal_intrinsic_new_object(vm))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[1], "signal", roots[0]);
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue pl_pipeline(MalVm *vm, MalValue stages, MalValue callback, bool end_option, MalValue outer_signal) {
    MalValue roots[] = {stages, callback, mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    stream_set(vm, roots[2], "callback", roots[1]);
    stream_set(vm, roots[2], "finishCount", mal_value_from_i32(0));
    stream_set(vm, roots[2], "destroys", stream_new_array(vm));
    MalCompletion controller = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_ABORT_CONTROLLER_CONSTRUCTOR], nullptr, 0);
    if (controller.kind == MAL_COMPLETION_THROW) goto done;
    stream_set(vm, roots[2], "controller", controller.value);
    stream_get(vm, controller.value, "signal", &roots[3]);
    stream_set(vm, roots[2], "signal", roots[3]);
    if (mal_value_is_object(outer_signal)) {
        roots[4] = stream_slot_function(vm, "abort", 0, pl_outer_abort, &roots[2], 1);
        stream_set(vm, roots[2], "outerSignal", outer_signal);
        stream_set(vm, roots[2], "outerAbort", roots[4]);
        mal_abort_signal_add_algorithm(outer_signal, roots[4]);
    }
    u32 count = mal_array_object_length(mal_value_to_array_object(roots[0]));
    for (u32 i = 0; i < count && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
        roots[4] = stream_array_at(mal_value_to_array_object(roots[0]), i);
        bool reading = i + 1 < count;
        bool writing = i > 0;
        bool end = reading || end_option;
        bool node_stream = pl_is_node_stream(vm, roots[4]);
        // With end: false the last stream never finishes; its feeding edge reports completion.
        if (node_stream && (reading || (writing && end))) {
            roots[5] = mal_value_from_object(mal_intrinsic_new_object(vm));
            stream_set(vm, roots[5], "readable", mal_value_new_boolean(reading));
            stream_set(vm, roots[5], "writable", mal_value_new_boolean(writing && end));
            bool consumed_by_function = reading && mal_value_is_callable(stream_array_at(mal_value_to_array_object(roots[0]), i + 1));
            roots[6] = consumed_by_function ? stream_slot_function(vm, "", 1, pl_observe_source, &roots[2], 1)
                : pl_finish_function(vm, roots[2]);
            pl_watch_stage(vm, roots[2], roots[4], roots[5], roots[6]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        } else if (node_stream && !end) {
            roots[5] = mal_value_from_object(mal_intrinsic_new_object(vm));
            stream_set(vm, roots[5], "readable", mal_value_new_boolean(false));
            roots[6] = stream_slot_function(vm, "", 1, pl_observe_source, &roots[2], 1);
            if (!stream_finished_common(vm, roots[4], roots[5], roots[6], &roots[5])) break;
            stream_set(vm, roots[2], "tailCleanup", roots[5]);
        }
        if (i == 0) {
            if (mal_value_is_callable(roots[4])) {
                roots[5] = pl_signal_options(vm, roots[3]);
                MalCompletion called = mal_vm_call_value(vm, roots[4], mal_value_new_undefined(), &roots[5], 1);
                if (called.kind == MAL_COMPLETION_THROW) break;
                roots[7] = called.value;
                if (!pl_is_iterable(vm, roots[7], 0)) {
                    pl_throw_return_value(vm, "Iterable, AsyncIterable or Stream", "source", roots[7]);
                    break;
                }
            } else if (pl_is_iterable(vm, roots[4], 0) || df_is_readable(vm, roots[4])
                || pl_is_web_transform(vm, roots[4])) {
                roots[7] = roots[4];
            } else {
                roots[7] = df_duplexify(vm, roots[4], "body");
                if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            }
        } else if (mal_value_is_callable(roots[4])) {
            if (pl_is_web_transform(vm, roots[7]) && !stream_get(vm, roots[7], "readable", &roots[7])) break;
            roots[7] = pl_make_async_iterable(vm, roots[7]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            MalValue call_args[] = {roots[7], pl_signal_options(vm, roots[3])};
            roots[5] = call_args[1];
            MalCompletion called = mal_vm_call_value(vm, roots[4], mal_value_new_undefined(), call_args, 2);
            if (called.kind == MAL_COMPLETION_THROW) break;
            roots[7] = called.value;
            if (reading) {
                if (!pl_is_iterable(vm, roots[7], 1)) {
                    char name[32];
                    snprintf(name, sizeof name, "transform[%u]", i - 1);
                    pl_throw_return_value(vm, "AsyncIterable", name, roots[7]);
                    break;
                }
            } else {
                roots[5] = mal_value_from_object(mal_intrinsic_new_object(vm));
                stream_set(vm, roots[5], "objectMode", mal_value_new_boolean(true));
                MalValue pass_through = mal_value_new_undefined();
                stream_get(vm, vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR], "PassThrough", &pass_through);
                MalCompletion pass = mal_vm_construct_value(vm, pass_through, &roots[5], 1);
                if (pass.kind == MAL_COMPLETION_THROW) break;
                roots[8] = pass.value;
                roots[4] = mal_value_new_undefined();
                if (mal_value_is_object(roots[7]) && !stream_get(vm, roots[7], "then", &roots[4])) break;
                bool thenable = mal_value_is_callable(roots[4]);
                if (!thenable && !pl_is_iterable(vm, roots[7], 1)) {
                    pl_throw_return_value(vm, "AsyncIterable or Promise", "destination", roots[7]);
                    break;
                }
                roots[5] = mal_value_from_object(mal_intrinsic_new_object(vm));
                stream_set(vm, roots[5], "readable", mal_value_new_boolean(false));
                roots[6] = !thenable && end ? pl_finish_function(vm, roots[2]) : stream_function(vm, "", 1, pl_noop);
                roots[5] = pl_watch_stage(vm, roots[2], roots[8], roots[5], roots[6]);
                if (vm->completion.kind == MAL_COMPLETION_THROW) break;
                stream_set(vm, roots[2], "tailCleanup", roots[5]);
                if (thenable) {
                    roots[6] = pl_finish_function(vm, roots[2]);
                    MalValue slots[] = {roots[2], roots[8], roots[6], mal_value_new_boolean(end)};
                    MalValue handlers[] = {
                        stream_slot_function(vm, "", 1, pl_consumer_fulfilled, slots, 4), mal_value_new_undefined()};
                    MalRootSpan handler_root;
                    mal_gc_root(&handler_root, handlers, countof(handlers));
                    handlers[1] = stream_slot_function(vm, "", 1, pl_consumer_rejected, slots, 4);
                    mal_vm_call_value(vm, roots[4], roots[7], handlers, 2);
                    mal_gc_unroot(&handler_root);
                    if (vm->completion.kind == MAL_COMPLETION_THROW) break;
                } else {
                    pl_start_pump(vm, roots[2], roots[7], roots[8], end);
                }
                roots[7] = roots[8];
            }
        } else if (node_stream) {
            if (pl_is_node_stream(vm, roots[7]) && stream_has_state(vm, roots[7], "_readableState")) {
                MalValue pipe_args[] = {roots[4], mal_value_new_undefined()};
                i32 pipe_argc = 1;
                if (!end) {
                    roots[5] = mal_value_from_object(mal_intrinsic_new_object(vm));
                    stream_set(vm, roots[5], "end", mal_value_new_boolean(false));
                    pipe_args[1] = roots[5];
                    pipe_argc = 2;
                }
                MalCompletion piped = stream_call_method(vm, roots[7], "pipe", pipe_args, pipe_argc);
                if (piped.kind == MAL_COMPLETION_THROW) break;
            } else if (pl_is_web_transform(vm, roots[7])) {
                roots[5] = mal_value_new_undefined();
                stream_get(vm, roots[7], "readable", &roots[5]);
                pl_start_pump(vm, roots[2], roots[5], roots[4], end);
            } else if (pl_is_web_readable(vm, roots[7]) || pl_is_iterable(vm, roots[7], 0)) {
                pl_start_pump(vm, roots[2], roots[7], roots[4], end);
            } else {
                mal_node_throw_invalid_arg_type(vm, "val", "an instance of Readable, Iterable, or AsyncIterable", roots[7]);
                break;
            }
            roots[7] = roots[4];
        } else if (pl_is_web_readable(vm, roots[4]) || pl_is_web_writable(vm, roots[4]) || pl_is_web_transform(vm, roots[4])) {
            if (pl_is_web_transform(vm, roots[7])) {
                roots[5] = mal_value_new_undefined();
                stream_get(vm, roots[7], "readable", &roots[5]);
                pl_start_pump_into(vm, roots[2], roots[5], roots[4], end, true);
            } else if (df_is_readable(vm, roots[7]) || pl_is_web_readable(vm, roots[7])
                || pl_is_iterable(vm, roots[7], 0)) {
                roots[5] = pl_make_async_iterable(vm, roots[7]);
                if (vm->completion.kind == MAL_COMPLETION_THROW) break;
                pl_start_pump_into(vm, roots[2], roots[5], roots[4], end, true);
            } else {
                mal_node_throw_invalid_arg_type(vm, "val",
                    "an instance of ReadableStream, TransformStream, Readable, Iterable, or AsyncIterable", roots[7]);
                break;
            }
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            roots[7] = roots[4];
        } else {
            // pipelineImpl's last branch: ret = Duplex.from(stream), without connecting it.
            roots[7] = df_duplexify(vm, roots[4], "body");
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        }
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        if (mal_abort_signal_is_aborted(outer_signal)) {
            stream_next_tick_callback(vm, stream_own(vm, roots[2], "outerAbort"), mal_value_new_undefined());
        }
        result = roots[7];
    }
done:
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_abort_signal_remove_algorithm(outer_signal, stream_own(vm, roots[2], "outerAbort"));
    }
    mal_gc_unroot(&root);
    return result;
}

static bool pl_needs_general(MalVm *vm, MalValue stages) {
    u32 count = mal_array_object_length(mal_value_to_array_object(stages));
    for (u32 i = 0; i < count; i++) {
        MalValue stage = stream_array_at(mal_value_to_array_object(stages), i);
        if (!pl_is_node_stream(vm, stage)) return true;
        if (!stream_prototype_chain_has(stage, vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_PROTOTYPE])
            && !stream_prototype_chain_has(stage, vm->intrinsics[MAL_INTRINSIC_NODE_WRITABLE_PROTOTYPE])
            && !stream_prototype_chain_has(stage, vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_PROTOTYPE])) return true;
    }
    return false;
}

/* Collects pipeline(...streams) or pipeline([streams]) into an array. */
static MalValue pl_stage_array(MalVm *vm, const MalValue *args, i32 argc) {
    if (argc == 1 && mal_value_is_array_object(args[0])) return args[0];
    return mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), args, (u32) (argc < 0 ? 0 : argc)));
}

static MalValue stream_pipeline(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue callback = argc > 0
        ? args[argc - 1]
        : mal_value_new_undefined();
    if (!mal_value_is_callable(callback)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The last pipeline argument must be a callback function");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {callback, pl_stage_array(vm, args, argc - 1)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_array_object_length(mal_value_to_array_object(roots[1])) >= 2 && pl_needs_general(vm, roots[1])
        ? pl_pipeline(vm, roots[1], roots[0], true, mal_value_new_undefined())
        : stream_pipeline_common(vm, args, argc - 1, roots[0]);
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_promise_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalPromiseObject *promise = mal_value_to_promise_object(
        mal_native_function_object_get_slot(
            mal_value_to_native_function_object(callee), 0));
    if (argc > 0 && !mal_value_is_nil(args[0])) {
        mal_promise_reject(vm, promise, args[0]);
    } else {
        // stream/promises pipeline resolves with the final async consumer's value.
        mal_promise_fulfill(vm, promise, argc > 1 ? args[1] : mal_value_new_undefined());
    }
    return mal_value_new_undefined();
}

static MalValue stream_new_promise_callback(
    MalVm *vm, MalValue *promise_out) {
    MalValue roots[] = {
        mal_value_from_promise_object(mal_promise_object_new(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]))),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "callback"),
            stream_promise_callback, roots, 1));
    *promise_out = roots[0];
    MalValue callback = roots[1];
    mal_gc_unroot(&root);
    return callback;
}

static MalValue stream_promises_finished(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue roots[] = {
        mal_value_new_undefined(), mal_value_new_undefined(),
        argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = stream_new_promise_callback(vm, roots);
    if (!stream_finished_common(
            vm, roots[2], roots[3], roots[1], roots + 4)) {
        roots[4] = vm->completion.value;
        stream_clear_completion(vm);
        mal_promise_reject(
            vm, mal_value_to_promise_object(roots[0]), roots[4]);
    }
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_promises_pipeline(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue roots[] = {
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = stream_new_promise_callback(vm, roots);
    // A trailing options object ({ signal, end }) is not a stage (lib/stream/promises.js).
    MalValue last = argc > 0 ? args[argc - 1] : mal_value_new_undefined();
    bool has_options = argc > 1 && mal_value_is_object(last) && !mal_value_is_callable(last)
        && !pl_is_node_stream(vm, last) && !pl_is_iterable(vm, last, 0) && !pl_is_web_readable(vm, last)
        && !pl_is_web_writable(vm, last) && !pl_is_web_transform(vm, last);
    MalValue options_roots[] = {pl_stage_array(vm, args, has_options ? argc - 1 : argc), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan options_root;
    mal_gc_root(&options_root, options_roots, countof(options_roots));
    bool end_option = true;
    if (has_options) {
        stream_get(vm, last, "signal", &options_roots[1]);
        stream_get(vm, last, "end", &options_roots[2]);
        end_option = !(mal_value_is_boolean(options_roots[2]) && !mal_value_to_boolean(options_roots[2]));
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[2] = mal_value_new_undefined();
    } else if (mal_array_object_length(mal_value_to_array_object(options_roots[0])) >= 2
        && (has_options || pl_needs_general(vm, options_roots[0]))) {
        roots[2] = pl_pipeline(vm, options_roots[0], roots[1], end_option, options_roots[1]);
    } else {
        roots[2] = stream_pipeline_common(vm, args, argc, roots[1]);
    }
    mal_gc_unroot(&options_root);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[2] = vm->completion.value;
        stream_clear_completion(vm);
        mal_promise_reject(
            vm, mal_value_to_promise_object(roots[0]), roots[2]);
    }
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

static void stream_define_methods(
    MalVm *vm, MalObject *prototype,
    const StreamMethod *methods, usize count, MalValue *scratch) {
    for (usize i = 0; i < count; i++) {
        *scratch = stream_function(
            vm, methods[i].name, methods[i].length, methods[i].callback);
        mal_intrinsic_define_data(vm, prototype, (const byte *) methods[i].name,
                                  *scratch, STREAM_METHOD);
    }
}

static MalValue stream_define_hook(
    MalVm *vm, MalValue proto, const char *key, const char *name, i32 length, MalNativeFunctionCallback callback) {
    MalValue roots[] = {proto, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = stream_function(vm, name, length, callback);
    mal_native_function_object_set_constructor(mal_value_to_native_function_object(roots[1]));
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), "prototype", roots[2], MAL_PROPERTY_WRITABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), "constructor", roots[1], STREAM_METHOD);
    mal_intrinsic_define_data(vm, mal_value_to_object(proto), key, roots[1], STREAM_VISIBLE);
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue stream_constructor_value(
    MalVm *vm, const char *name, MalNativeFunctionCallback callback,
    MalValue prototype, const MalValue *slots, i32 slot_count) {
    MalNativeFunctionObject *constructor = mal_native_function_object_new_with_slots_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), 1, callback, slots, slot_count);
    mal_native_function_object_set_constructor(constructor);
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalValue value = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype",
                              prototype, MAL_PROPERTY_WRITABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(prototype),
                              (const byte *) "constructor", value, STREAM_METHOD);
    return value;
}

// A buffered chunk's share of `length` outside objectMode: bytes, or a decoded string's code units.
static i32 stream_chunk_length(MalValue chunk) {
    usize length = mal_value_is_typed_array_object(chunk) ? stream_chunk_bytes(mal_value_to_typed_array_object(chunk))
        : mal_value_is_string(chunk) ? mal_string_length(mal_value_to_string(chunk)) : 1;
    return length > INT32_MAX ? INT32_MAX : (i32) length;
}

static i32 stream_readable_capacity(MalVm *vm, StreamView *state) {
    i32 high_water_mark = stream_view_i32(vm, state, STREAM_FIELD_HIGH_WATER_MARK, 16384);
    i32 length = stream_view_i32(vm, state, STREAM_FIELD_LENGTH, 0);
    return high_water_mark > length ? high_water_mark - length : 0;
}

i32 mal_node_stream_readable_capacity(MalVm *vm, MalValue receiver) {
    StreamView state = stream_view(vm, stream_own(vm, receiver, "_readableState"));
    return stream_readable_capacity(vm, &state);
}

bool mal_node_stream_push_chunk(MalVm *vm, MalValue receiver, MalValue chunk) {
    MalValue result = stream_push(vm, receiver, &chunk, 1, mal_value_new_undefined(), mal_value_new_undefined());
    return mal_value_is_truthy(result);
}

/*
 * Node 26's createAsyncIterator. Each request reads with stream.read(); with nothing
 * buffered it waits for 'readable' or the end finished() reports and reads again one
 * microtask later. Requests made while one is in flight queue behind it, and a
 * thenable chunk is awaited before it is delivered. next, return and throw share one
 * native function whose slots hold the state.
 */
enum {
    STREAM_ITER_STREAM,
    STREAM_ITER_OPTIONS,
    STREAM_ITER_FLAGS,
    // Undefined while active, null once the stream ended cleanly, else what ended it.
    STREAM_ITER_ERROR,
    // The promise of the request in flight, while it waits or awaits a thenable chunk.
    STREAM_ITER_REQUEST,
    STREAM_ITER_WAKEUP,
    STREAM_ITER_CLEANUP,
    // Requests made while one was in flight, as kind, value, promise triples.
    STREAM_ITER_QUEUE,
    STREAM_ITER_QUEUE_HEAD,
    STREAM_ITER_SLOTS,
};

enum {
    STREAM_ITER_STARTED = 1,
    STREAM_ITER_COMPLETED = 2,
    STREAM_ITER_IN_FLIGHT = 4,
    STREAM_ITER_DRAINING = 8,
    // The request in flight waits for 'readable' or the end.
    STREAM_ITER_WAITING = 16,
};

typedef enum StreamIterKind { STREAM_ITER_NEXT, STREAM_ITER_RETURN, STREAM_ITER_THROW } StreamIterKind;

// How a thenable chunk settles: for next() itself, or for a request that waited.
typedef enum StreamIterChunk {
    STREAM_ITER_CHUNK_FULFILLED, STREAM_ITER_CHUNK_REJECTED,
    STREAM_ITER_PUMP_FULFILLED, STREAM_ITER_PUMP_REJECTED,
} StreamIterChunk;

static MalValue stream_destroy_fn(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee);
static MalValue stream_new_promise(MalVm *vm);
static void stream_iter_pump(MalVm *vm, MalNativeFunctionObject *iterator);
static void stream_iter_drain(MalVm *vm, MalNativeFunctionObject *iterator);

static MalValue stream_iter_slot(MalNativeFunctionObject *iterator, i32 slot) {
    return mal_native_function_object_get_slot(iterator, slot);
}

static void stream_iter_store(MalNativeFunctionObject *iterator, i32 slot, MalValue value) {
    mal_native_function_object_set_slot(iterator, slot, value);
}

static bool stream_iter_has(MalNativeFunctionObject *iterator, i32 flag) {
    return (mal_value_to_i32(stream_iter_slot(iterator, STREAM_ITER_FLAGS)) & flag) != 0;
}

static void stream_iter_flag(MalNativeFunctionObject *iterator, i32 flag, bool on) {
    i32 flags = mal_value_to_i32(stream_iter_slot(iterator, STREAM_ITER_FLAGS));
    stream_iter_store(iterator, STREAM_ITER_FLAGS, mal_value_from_i32(on ? flags | flag : flags & ~flag));
}

static MalNativeFunctionObject *stream_iter_of(MalValue callee) {
    return mal_value_to_native_function_object(pl_slot(callee, 0));
}

/*
 * Node's `{ done, value }` literal, which orders its keys unlike CreateIterResultObject.
 * It shares the Web Streams read result's shape, which promise resolution knows has no
 * `then` of its own.
 */
static MalValue stream_iter_result(MalVm *vm, bool done, MalValue value) {
    if (vm->read_result_shape == nullptr) {
        MalRootSpan root;
        mal_gc_root(&root, &value, 1);
        MalString *keys[2] = {
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_DONE),
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_VALUE),
        };
        vm->read_result_shape = mal_shape_from_string_keys(&vm->heap, keys, 2);
        mal_gc_unroot(&root);
    }
    MalValue values[2] = {mal_value_new_boolean(done), value};
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    // Allocation cannot collect before the local value pair is copied into the cell.
    return mal_value_from_object(mal_object_new_shaped(&vm->heap, prototype, vm->read_result_shape, values, 2));
}

static void stream_iter_settle(MalVm *vm, MalValue promise, bool reject, MalValue value) {
    mal_promise_settle_direct(vm, promise, vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], reject, value);
}

static void stream_iter_resolve(MalVm *vm, MalValue promise, bool done, MalValue value) {
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    stream_iter_settle(vm, promise, false, stream_iter_result(vm, done, value));
    mal_gc_unroot(&root);
}

// Takes the promise of the request in flight.
static MalValue stream_iter_take_request(MalNativeFunctionObject *iterator) {
    MalValue request = stream_iter_slot(iterator, STREAM_ITER_REQUEST);
    stream_iter_store(iterator, STREAM_ITER_REQUEST, mal_value_new_undefined());
    stream_iter_flag(iterator, STREAM_ITER_IN_FLIGHT, false);
    return request;
}

/*
 * aggregateTwoErrors: a second, different error joins the first in an AggregateError,
 * or in the errors list of one it already is.
 */
static MalValue stream_aggregate_errors(MalVm *vm, MalValue inner, MalValue outer) {
    if (!mal_value_is_truthy(inner) || !mal_value_is_truthy(outer) || inner == outer) {
        return mal_value_is_truthy(inner) ? inner : outer;
    }
    MalValue roots[] = {inner, outer, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = roots[1];
    if (mal_value_is_object(roots[1]) && stream_get(vm, roots[1], "errors", &roots[2])
        && mal_value_is_array_object(roots[2])) {
        stream_array_push_value(mal_value_to_array_object(roots[2]), roots[0]);
        goto done;
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = stream_new_array(vm);
    stream_array_push_value(mal_value_to_array_object(roots[2]), roots[1]);
    stream_array_push_value(mal_value_to_array_object(roots[2]), roots[0]);
    if (!mal_value_is_object(roots[1]) || !stream_get(vm, roots[1], "message", &roots[3])) goto done;
    MalValue args[] = {roots[2], roots[3]};
    MalCompletion created = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_AGGREGATE_ERROR_CONSTRUCTOR], args, 2);
    if (created.kind == MAL_COMPLETION_THROW) {
        vm->completion = created;
        goto done;
    }
    roots[2] = created.value;
    if (stream_get(vm, roots[1], "code", &roots[3])) stream_set(vm, roots[2], "code", roots[3]);
    result = roots[2];
done:
    mal_gc_unroot(&root);
    return result;
}

// `stream._readableState.autoDestroy`, which the native state keeps inverted.
static bool stream_iter_auto_destroy(MalVm *vm, MalValue stream) {
    MalValue state = stream_own(vm, stream, "_readableState");
    MalStreamStateObject *native = stream_state_native(state);
    if (native != nullptr) return !stream_native_flag(native, STREAM_FLAG_MAL_NO_AUTO_DESTROY);
    return mal_value_is_truthy(stream_own(vm, state, "autoDestroy"));
}

// Completes the iterator, then destroys the stream or detaches from it.
static void stream_iter_finalize(MalVm *vm, MalNativeFunctionObject *iterator) {
    stream_iter_flag(iterator, STREAM_ITER_COMPLETED, true);
    MalValue roots[] = {mal_value_from_native_function_object(iterator), stream_iter_slot(iterator, STREAM_ITER_STREAM),
        stream_iter_slot(iterator, STREAM_ITER_ERROR), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool keep = false;
    MalValue options = stream_iter_slot(iterator, STREAM_ITER_OPTIONS);
    if (mal_value_is_object(options)) {
        if (!stream_get(vm, options, "destroyOnReturn", &roots[3])) goto done;
        keep = mal_value_is_boolean(roots[3]) && !mal_value_to_boolean(roots[3]);
    }
    if ((mal_value_is_truthy(roots[2]) || !keep)
        && (mal_value_is_undefined(roots[2]) || stream_iter_auto_destroy(vm, roots[1]))) {
        stream_destroy_fn(vm, mal_value_new_undefined(), &roots[1], 1, mal_value_new_undefined(), mal_value_new_undefined());
    } else {
        roots[3] = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "readable"));
        roots[4] = stream_iter_slot(iterator, STREAM_ITER_WAKEUP);
        MalCompletion removed = stream_call_method(vm, roots[1], "off", roots + 3, 2);
        if (removed.kind == MAL_COMPLETION_THROW) {
            vm->completion = removed;
            goto done;
        }
        roots[3] = stream_iter_slot(iterator, STREAM_ITER_CLEANUP);
        if (mal_value_is_callable(roots[3])) {
            MalCompletion cleaned = mal_vm_call_value(vm, roots[3], mal_value_new_undefined(), nullptr, 0);
            if (cleaned.kind == MAL_COMPLETION_THROW) vm->completion = cleaned;
        }
    }
done:
    mal_gc_unroot(&root);
}

static void stream_iter_settle_error(MalVm *vm, MalNativeFunctionObject *iterator, MalValue error, MalValue promise) {
    MalValue roots[] = {mal_value_from_native_function_object(iterator), promise, error};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = stream_aggregate_errors(vm, stream_iter_slot(iterator, STREAM_ITER_ERROR), roots[2]);
    stream_iter_store(iterator, STREAM_ITER_ERROR, roots[2]);
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_iter_finalize(vm, iterator);
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_iter_settle(vm, roots[1], true, roots[2]);
    mal_gc_unroot(&root);
}

// The 'readable' listener and the end callback wake a waiting request one microtask later.
static void stream_iter_pump_job(MalVm *vm, void *data, MalValue argument, bool is_reject) {
    (void) data; (void) is_reject;
    stream_iter_pump(vm, mal_value_to_native_function_object(argument));
}

static void stream_iter_wake(MalVm *vm, MalNativeFunctionObject *iterator) {
    if (!stream_iter_has(iterator, STREAM_ITER_WAITING)) return;
    stream_iter_flag(iterator, STREAM_ITER_WAITING, false);
    mal_vm_enqueue_host_job(vm, stream_iter_pump_job, nullptr, false, mal_value_from_native_function_object(iterator));
}

static MalValue stream_iter_wakeup(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *iterator = stream_iter_of(callee);
    if (self == stream_iter_slot(iterator, STREAM_ITER_STREAM)) stream_iter_wake(vm, iterator);
    return mal_value_new_undefined();
}

static MalValue stream_iter_on_end(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *iterator = stream_iter_of(callee);
    MalValue error = argc > 0 ? args[0] : mal_value_new_undefined();
    error = mal_value_is_truthy(error)
        ? stream_aggregate_errors(vm, stream_iter_slot(iterator, STREAM_ITER_ERROR), error) : mal_value_new_null();
    stream_iter_store(iterator, STREAM_ITER_ERROR, error);
    stream_iter_wake(vm, iterator);
    return mal_value_new_undefined();
}

// stream.on('readable', wakeup) and finished(stream, { writable: false }, onEnd).
static bool stream_iter_start(MalVm *vm, MalNativeFunctionObject *iterator) {
    stream_iter_flag(iterator, STREAM_ITER_STARTED, true);
    MalValue roots[] = {mal_value_from_native_function_object(iterator), stream_iter_slot(iterator, STREAM_ITER_STREAM),
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "readable")),
        stream_iter_slot(iterator, STREAM_ITER_WAKEUP), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool started = false;
    MalCompletion added = stream_call_method(vm, roots[1], "on", roots + 2, 2);
    if (added.kind == MAL_COMPLETION_THROW) {
        vm->completion = added;
        goto done;
    }
    roots[4] = mal_value_from_object(mal_intrinsic_new_object(vm));
    stream_set(vm, roots[4], "writable", mal_value_new_boolean(false));
    roots[5] = stream_slot_function(vm, "", 1, stream_iter_on_end, roots, 1);
    MalValue cleanup = mal_value_new_undefined();
    if (!stream_finished_common(vm, roots[1], roots[4], roots[5], &cleanup)) goto done;
    stream_iter_store(iterator, STREAM_ITER_CLEANUP, cleanup);
    started = true;
done:
    mal_gc_unroot(&root);
    return started;
}

/*
 * `stream.destroyed`. While the stream's site row still resolves the accessor of
 * Readable.prototype or Duplex.prototype, the states answer without a getter call.
 */
static bool stream_iter_destroyed(MalVm *vm, MalValue stream, MalValue *destroyed) {
    struct MalNodeStreamCaches *caches = stream_caches(vm);
    if (caches != nullptr) {
        MalInlineCache *site = stream_load_site(caches, stream, STREAM_LOAD_DESTROYED);
        MalValue getter;
        if (site->mode == MAL_IC_MODE_INHERITED_GETTER
            && mal_vm_inherited_accessor_row_holds(stream, site->key, site, &getter)
            && mal_value_is_native_function_object(getter)) {
            MalNativeFunctionCallback callback =
                mal_native_function_object_callback(mal_value_to_native_function_object(getter));
            if (callback == stream_readable_destroyed_get || callback == stream_duplex_destroyed_get) {
                *destroyed = stream_destroyed_get(
                    vm, stream, callback == stream_readable_destroyed_get ? STREAM_SIDE_READABLE : STREAM_SIDE_BOTH);
                return true;
            }
        }
    }
    return stream_load(vm, stream, STREAM_LOAD_DESTROYED, destroyed);
}

/*
 * `stream.destroyed ? null : stream.read()`. Both go through the stream's own
 * properties; Readable.prototype.read runs without a call frame.
 */
static bool stream_iter_read(MalVm *vm, MalValue stream, MalValue *chunk) {
    MalValue destroyed;
    if (!stream_iter_destroyed(vm, stream, &destroyed)) return false;
    if (mal_value_is_truthy(destroyed)) {
        *chunk = mal_value_new_null();
        return true;
    }
    MalValue read;
    if (!stream_load(vm, stream, STREAM_LOAD_READ_PUBLIC, &read)) return false;
    if (mal_value_is_native_function_object(read)
        && mal_native_function_object_callback(mal_value_to_native_function_object(read)) == stream_read_method
#if MAL_REALMS
        && mal_vm_callee_realm(vm, read) == vm->current_realm
#endif
    ) {
        *chunk = stream_read_method(vm, stream, nullptr, 0, mal_value_new_undefined(), read);
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    MalCompletion completion = mal_vm_call_value(vm, read, stream, nullptr, 0);
    if (completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = completion;
        return false;
    }
    *chunk = completion.value;
    return true;
}

/*
 * `chunk?.then`, read once. `undefined` is a valid chunk. A primitive's prototypes
 * define no `then` while the watched built-ins are untouched.
 */
static bool stream_iter_then(MalVm *vm, MalValue chunk, MalValue *then) {
    *then = mal_value_new_undefined();
    if (mal_value_is_nil(chunk) || (!mal_value_is_object(chunk) && mal_vm_watched_objects_intact(vm))) return true;
    // A Buffer chunk's builtin chain lacks `then`, which the property cache answers
    // only after probing every row it keeps for the name.
    MalValue key = stream_static_key(vm, stream_load_names[STREAM_LOAD_THEN]).value;
    if (mal_vm_builtin_chain_missing(vm, chunk, key)) return true;
    if (!stream_load(vm, chunk, STREAM_LOAD_THEN, then)) return false;
    if (mal_value_is_undefined(*then)) mal_vm_builtin_chain_note_missing(vm, chunk, key);
    return true;
}

static MalValue stream_iter_chunk_settled(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *iterator = stream_iter_of(callee);
    StreamIterChunk how = (StreamIterChunk) mal_value_to_i32(pl_slot(callee, 1));
    MalValue roots[] = {mal_value_from_native_function_object(iterator), argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    switch (how) {
        case STREAM_ITER_CHUNK_FULFILLED:
            stream_iter_flag(iterator, STREAM_ITER_IN_FLIGHT, false);
            stream_iter_drain(vm, iterator);
            if (vm->completion.kind != MAL_COMPLETION_THROW) result = stream_iter_result(vm, false, roots[1]);
            break;
        case STREAM_ITER_CHUNK_REJECTED:
            stream_iter_flag(iterator, STREAM_ITER_IN_FLIGHT, false);
            roots[2] = stream_aggregate_errors(vm, stream_iter_slot(iterator, STREAM_ITER_ERROR), roots[1]);
            stream_iter_store(iterator, STREAM_ITER_ERROR, roots[2]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            stream_iter_finalize(vm, iterator);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            stream_iter_drain(vm, iterator);
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = roots[2]};
            }
            break;
        case STREAM_ITER_PUMP_FULFILLED:
            roots[2] = stream_iter_take_request(iterator);
            stream_iter_resolve(vm, roots[2], false, roots[1]);
            stream_iter_drain(vm, iterator);
            break;
        case STREAM_ITER_PUMP_REJECTED:
            roots[2] = stream_iter_take_request(iterator);
            stream_iter_settle_error(vm, iterator, roots[1], roots[2]);
            if (vm->completion.kind != MAL_COMPLETION_THROW) stream_iter_drain(vm, iterator);
            break;
    }
    mal_gc_unroot(&root);
    return result;
}

// then.call(chunk, onFulfilled, onRejected), with the settle callbacks `how` names.
static MalCompletion stream_iter_await_chunk(
    MalVm *vm, MalNativeFunctionObject *iterator, MalValue then, MalValue chunk, StreamIterChunk how) {
    MalValue roots[] = {then, chunk, mal_value_from_native_function_object(iterator), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue slots[] = {roots[2], mal_value_from_i32((i32) how)};
    roots[3] = stream_slot_function(vm, "", 1, stream_iter_chunk_settled, slots, 2);
    slots[1] = mal_value_from_i32((i32) how + 1);
    roots[4] = stream_slot_function(vm, "", 1, stream_iter_chunk_settled, slots, 2);
    MalCompletion completion = mal_vm_call_value(vm, roots[0], roots[1], roots + 3, 2);
    mal_gc_unroot(&root);
    return completion;
}

// Reads for the request in flight, or leaves it waiting.
static void stream_iter_pump(MalVm *vm, MalNativeFunctionObject *iterator) {
    MalValue roots[] = {mal_value_from_native_function_object(iterator), stream_iter_slot(iterator, STREAM_ITER_STREAM),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!stream_iter_read(vm, roots[1], &roots[2])) goto done;
    if (!mal_value_is_null(roots[2])) {
        if (!stream_iter_then(vm, roots[2], &roots[3])) goto done;
        if (mal_value_is_callable(roots[3])) {
            MalCompletion completion =
                stream_iter_await_chunk(vm, iterator, roots[3], roots[2], STREAM_ITER_PUMP_FULFILLED);
            if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
            goto done;
        }
        roots[4] = stream_iter_take_request(iterator);
        stream_iter_resolve(vm, roots[4], false, roots[2]);
    } else if (mal_value_is_truthy(roots[3] = stream_iter_slot(iterator, STREAM_ITER_ERROR))) {
        roots[4] = stream_iter_take_request(iterator);
        stream_iter_settle_error(vm, iterator, roots[3], roots[4]);
    } else if (mal_value_is_null(roots[3])) {
        roots[4] = stream_iter_take_request(iterator);
        stream_iter_finalize(vm, iterator);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        stream_iter_resolve(vm, roots[4], true, mal_value_new_undefined());
    } else {
        stream_iter_flag(iterator, STREAM_ITER_WAITING, true);
        goto done;
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_iter_drain(vm, iterator);
done:
    mal_gc_unroot(&root);
}

static void stream_iter_process_next(MalVm *vm, MalNativeFunctionObject *iterator, MalValue promise) {
    if (stream_iter_has(iterator, STREAM_ITER_COMPLETED)) {
        stream_iter_resolve(vm, promise, true, mal_value_new_undefined());
        return;
    }
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    if (stream_iter_has(iterator, STREAM_ITER_STARTED) || stream_iter_start(vm, iterator)) {
        stream_iter_flag(iterator, STREAM_ITER_IN_FLIGHT, true);
        stream_iter_store(iterator, STREAM_ITER_REQUEST, promise);
        stream_iter_pump(vm, iterator);
    }
    mal_gc_unroot(&root);
}

static void stream_iter_process_return(MalVm *vm, MalNativeFunctionObject *iterator, MalValue value, MalValue promise) {
    MalValue roots[] = {value, promise};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!stream_iter_has(iterator, STREAM_ITER_COMPLETED)) {
        // Never started: complete without touching the stream.
        if (stream_iter_has(iterator, STREAM_ITER_STARTED)) stream_iter_finalize(vm, iterator);
        else stream_iter_flag(iterator, STREAM_ITER_COMPLETED, true);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) stream_iter_resolve(vm, roots[1], true, roots[0]);
    mal_gc_unroot(&root);
}

static void stream_iter_process_throw(MalVm *vm, MalNativeFunctionObject *iterator, MalValue error, MalValue promise) {
    if (stream_iter_has(iterator, STREAM_ITER_COMPLETED) || !stream_iter_has(iterator, STREAM_ITER_STARTED)) {
        stream_iter_flag(iterator, STREAM_ITER_COMPLETED, true);
        stream_iter_settle(vm, promise, true, error);
        return;
    }
    stream_iter_settle_error(vm, iterator, error, promise);
}

// Settles queued requests in order until one goes in flight. A request settled
// synchronously calls back in here; the guard keeps one loop running.
static void stream_iter_drain(MalVm *vm, MalNativeFunctionObject *iterator) {
    if (stream_iter_has(iterator, STREAM_ITER_DRAINING)) return;
    MalValue queue = stream_iter_slot(iterator, STREAM_ITER_QUEUE);
    if (!mal_value_is_array_object(queue)) return;
    MalValue roots[] = {mal_value_from_native_function_object(iterator), queue, mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_iter_flag(iterator, STREAM_ITER_DRAINING, true);
    MalArrayObject *requests = mal_value_to_array_object(roots[1]);
    while (vm->completion.kind != MAL_COMPLETION_THROW && !stream_iter_has(iterator, STREAM_ITER_IN_FLIGHT)) {
        u32 head = (u32) mal_value_to_i32(stream_iter_slot(iterator, STREAM_ITER_QUEUE_HEAD));
        if (head >= mal_array_object_length(requests)) break;
        StreamIterKind kind = (StreamIterKind) mal_value_to_i32(stream_array_at(requests, head));
        roots[2] = stream_array_at(requests, head + 1);
        roots[3] = stream_array_at(requests, head + 2);
        if (head + 3 >= mal_array_object_length(requests)) {
            mal_array_object_set_length(requests, 0);
            head = 0;
        } else {
            for (u32 i = 0; i < 3; i++) mal_array_object_store(requests, mal_key_index(head + i), mal_value_new_undefined());
            head += 3;
        }
        stream_iter_store(iterator, STREAM_ITER_QUEUE_HEAD, mal_value_from_i32((i32) head));
        if (kind == STREAM_ITER_NEXT) stream_iter_process_next(vm, iterator, roots[3]);
        else if (kind == STREAM_ITER_RETURN) stream_iter_process_return(vm, iterator, roots[2], roots[3]);
        else stream_iter_process_throw(vm, iterator, roots[2], roots[3]);
    }
    stream_iter_flag(iterator, STREAM_ITER_DRAINING, false);
    mal_gc_unroot(&root);
}

// A request made while another is in flight waits its turn.
static void stream_iter_enqueue(MalVm *vm, MalNativeFunctionObject *iterator, StreamIterKind kind, MalValue value,
    MalValue promise) {
    MalValue roots[] = {mal_value_from_native_function_object(iterator), value, promise,
        stream_iter_slot(iterator, STREAM_ITER_QUEUE)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_array_object(roots[3])) {
        roots[3] = stream_new_array(vm);
        stream_iter_store(iterator, STREAM_ITER_QUEUE, roots[3]);
    }
    MalArrayObject *queue = mal_value_to_array_object(roots[3]);
    stream_array_push_value(queue, mal_value_from_i32((i32) kind));
    stream_array_push_value(queue, roots[1]);
    stream_array_push_value(queue, roots[2]);
    mal_gc_unroot(&root);
}

/*
 * next(). With `raw`, a buffered chunk that is not a thenable comes back in *out as is,
 * without a promise or result object, and the call returns true. Otherwise *out is
 * next()'s promise.
 */
static bool stream_iter_request(MalVm *vm, MalNativeFunctionObject *iterator, bool raw, MalValue *out) {
    MalValue roots[] = {mal_value_from_native_function_object(iterator), stream_iter_slot(iterator, STREAM_ITER_STREAM),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool taken = false;
    if (stream_iter_has(iterator, STREAM_ITER_IN_FLIGHT) || stream_iter_has(iterator, STREAM_ITER_COMPLETED)) {
        roots[4] = stream_new_promise(vm);
        if (stream_iter_has(iterator, STREAM_ITER_IN_FLIGHT)) {
            stream_iter_enqueue(vm, iterator, STREAM_ITER_NEXT, mal_value_new_undefined(), roots[4]);
        } else {
            stream_iter_resolve(vm, roots[4], true, mal_value_new_undefined());
        }
        goto done;
    }
    if (!stream_iter_has(iterator, STREAM_ITER_STARTED) && !stream_iter_start(vm, iterator)) goto done;
    // Fast path: a chunk is already buffered.
    if (!stream_iter_read(vm, roots[1], &roots[2])) goto done;
    if (!mal_value_is_null(roots[2])) {
        if (!stream_iter_then(vm, roots[2], &roots[3])) goto done;
        if (mal_value_is_callable(roots[3])) {
            stream_iter_flag(iterator, STREAM_ITER_IN_FLIGHT, true);
            MalCompletion completion =
                stream_iter_await_chunk(vm, iterator, roots[3], roots[2], STREAM_ITER_CHUNK_FULFILLED);
            if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
            else roots[4] = completion.value;
            goto done;
        }
        if (raw) {
            roots[4] = roots[2];
            taken = true;
            goto done;
        }
        roots[4] = stream_new_promise(vm);
        stream_iter_resolve(vm, roots[4], false, roots[2]);
        goto done;
    }
    roots[3] = stream_iter_slot(iterator, STREAM_ITER_ERROR);
    if (!mal_value_is_truthy(roots[3]) && !mal_value_is_null(roots[3])) {
        // No data buffered yet; wait for 'readable' or the end.
        roots[4] = stream_new_promise(vm);
        stream_iter_flag(iterator, STREAM_ITER_IN_FLIGHT | STREAM_ITER_WAITING, true);
        stream_iter_store(iterator, STREAM_ITER_REQUEST, roots[4]);
        goto done;
    }
    stream_iter_finalize(vm, iterator);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[4] = stream_new_promise(vm);
    if (mal_value_is_truthy(roots[3])) stream_iter_settle(vm, roots[4], true, roots[3]);
    else stream_iter_resolve(vm, roots[4], true, mal_value_new_undefined());
done:
    mal_gc_unroot(&root);
    *out = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[4];
    return taken;
}

static MalValue stream_iter_next(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue result;
    stream_iter_request(vm, stream_iter_of(callee), false, &result);
    return result;
}

/*
 * next() for a for-await that awaits its result at once (see
 * mal_async_iterator_next_awaited). A buffered chunk settles the loop directly,
 * without the promise next() would make only for the loop to await it; the loop
 * awaits whatever any other request returns, as it would next()'s. Nothing else
 * can see that promise: requests made while it is in flight queue with promises of
 * their own.
 */
static MalAwaitedNext stream_iter_next_awaited(MalVm *vm, MalValue next_method, MalValue iterator,
    MalHeapHeader *awaiter) {
    (void) iterator;
    if (vm->async_hook_flags != 0 || vm->async_context != nullptr) return (MalAwaitedNext) {.kind = MAL_AWAITED_NEXT_DECLINED};
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, next_method) != vm->current_realm) return (MalAwaitedNext) {.kind = MAL_AWAITED_NEXT_DECLINED};
#endif
    MalValue roots[] = {mal_value_from_heap(awaiter), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool taken = stream_iter_request(vm, stream_iter_of(next_method), true, &roots[1]);
    MalAwaitedNext next = {.kind = MAL_AWAITED_NEXT_PERFORMED};
    if (taken) {
        // The read may have made resolving or awaiting next()'s promise observable.
        if (vm->async_context == nullptr && mal_promise_try_settle_iterator_value(vm, awaiter, roots[1])) {
            roots[1] = MAL_VALUE_EMPTY;
        } else {
            roots[2] = stream_iter_result(vm, false, roots[1]);
            roots[1] = stream_new_promise(vm);
            stream_iter_settle(vm, roots[1], false, roots[2]);
        }
    } else if (vm->completion.kind == MAL_COMPLETION_THROW) {
        next.kind = MAL_AWAITED_NEXT_THREW;
    }
    next.awaitable = roots[1];
    mal_gc_unroot(&root);
    return next;
}

// return(value) and throw(error): settled at once unless a request is in flight.
static MalValue stream_iter_close(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *iterator = stream_iter_of(callee);
    StreamIterKind kind = (StreamIterKind) mal_value_to_i32(pl_slot(callee, 1));
    MalValue roots[] = {mal_value_from_native_function_object(iterator), argc > 0 ? args[0] : mal_value_new_undefined(),
        stream_new_promise(vm)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_iter_has(iterator, STREAM_ITER_IN_FLIGHT)) {
        stream_iter_enqueue(vm, iterator, kind, roots[1], roots[2]);
    } else if (kind == STREAM_ITER_RETURN) {
        stream_iter_process_return(vm, iterator, roots[1], roots[2]);
    } else {
        stream_iter_process_throw(vm, iterator, roots[1], roots[2]);
    }
    // As in the Promise executor Node runs this in, a throw rejects the result.
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        MalValue error = vm->completion.value;
        stream_clear_completion(vm);
        stream_iter_settle(vm, roots[2], true, error);
    }
    mal_gc_unroot(&root);
    return roots[2];
}

static MalValue stream_readable_wrap_static(MalVm *vm, MalValue src, MalValue options);

/*
 * streamToAsyncIterator: the iterator, with the stream it reads as its `stream`. A
 * native consumer gets the iterator's state in *state.
 */
static MalValue stream_to_async_iterator(MalVm *vm, MalValue stream, MalValue options, MalValue *state) {
    MalValue roots[] = {stream, options, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (!stream_get(vm, roots[0], "read", &roots[2])) goto done;
    if (!mal_value_is_callable(roots[2])) {
        roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
        stream_set(vm, roots[2], "objectMode", mal_value_new_boolean(true));
        roots[0] = stream_readable_wrap_static(vm, roots[0], roots[2]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    MalValue slots[STREAM_ITER_SLOTS];
    for (usize i = 0; i < countof(slots); i++) slots[i] = mal_value_new_undefined();
    slots[STREAM_ITER_STREAM] = roots[0];
    slots[STREAM_ITER_OPTIONS] = roots[1];
    slots[STREAM_ITER_FLAGS] = mal_value_from_i32(0);
    slots[STREAM_ITER_QUEUE_HEAD] = mal_value_from_i32(0);
    roots[2] = stream_slot_function(vm, "", 0, stream_iter_next, slots, STREAM_ITER_SLOTS);
    roots[3] = stream_slot_function(vm, "wakeup", 1, stream_iter_wakeup, roots + 2, 1);
    stream_iter_store(mal_value_to_native_function_object(roots[2]), STREAM_ITER_WAKEUP, roots[3]);
    roots[3] = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ASYNC_ITERATOR_PROTOTYPE])));
    roots[4] = stream_slot_function(vm, "next", 0, stream_iter_next, roots + 2, 1);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]), (const byte *) "next", roots[4], STREAM_VISIBLE);
    MalValue close_slots[] = {roots[2], mal_value_from_i32(STREAM_ITER_RETURN)};
    roots[4] = stream_slot_function(vm, "return", 1, stream_iter_close, close_slots, 2);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]), (const byte *) "return", roots[4], STREAM_VISIBLE);
    close_slots[1] = mal_value_from_i32(STREAM_ITER_THROW);
    roots[4] = stream_slot_function(vm, "throw", 1, stream_iter_close, close_slots, 2);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]), (const byte *) "throw", roots[4], STREAM_VISIBLE);
    stream_set(vm, roots[3], "stream", roots[0]);
    result = roots[3];
    if (state != nullptr) *state = roots[2];
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_async_iterator(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return stream_to_async_iterator(vm, self, mal_value_new_undefined(), nullptr);
}

static MalValue stream_iterator_method(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_undefined(options)
        && (!mal_value_is_object(options) || mal_value_is_callable(options) || mal_value_is_array_object(options))) {
        mal_node_throw_invalid_arg_type(vm, "options", "of type object", options);
        return mal_value_new_undefined();
    }
    return stream_to_async_iterator(vm, self, options, nullptr);
}

enum PlIteratorRequest { PL_ITER_NEXT, PL_ITER_RETURN, PL_ITER_THROW };

static MalValue pl_iterator_settled(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = pl_slot(callee, 0);
    MalValue result = argc ? args[0] : mal_value_new_undefined();
    if (mal_value_is_truthy(pl_slot(callee, 1))) {
        stream_set(vm, state, "done", mal_value_new_boolean(true));
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = result};
    } else {
        MalValue done = mal_value_new_undefined();
        if (stream_get(vm, result, "done", &done) && mal_value_is_truthy(done))
            stream_set(vm, state, "done", mal_value_new_boolean(true));
    }
    return result;
}

static MalValue pl_iterator_resume(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue state = pl_slot(callee, 0);
    i32 mode = mal_value_to_i32(pl_slot(callee, 1));
    MalValue value = pl_slot(callee, 2);
    MalValue roots[] = {state, stream_own(vm, state, "iterator"), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_truthy_own(vm, state, "done") || (mal_value_is_undefined(roots[1]) && mode != PL_ITER_NEXT)) {
        if (mode == PL_ITER_THROW) vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = value};
        else roots[2] = mal_vm_create_iter_result(vm, mode == PL_ITER_RETURN ? value : mal_value_new_undefined(), true);
    } else {
        if (mal_value_is_undefined(roots[1])) {
            MalValue method = mal_value_new_undefined();
            if (!mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_PROTOTYPE],
                mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &method)) goto done;
            MalCompletion created = mal_vm_call_value(vm, method, stream_own(vm, state, "source"), nullptr, 0);
            if (created.kind == MAL_COMPLETION_THROW) goto done;
            roots[1] = created.value;
            stream_set(vm, state, "iterator", roots[1]);
        }
        const char *method = mode == PL_ITER_NEXT ? "next" : mode == PL_ITER_RETURN ? "return" : "throw";
        roots[2] = stream_call_method(vm, roots[1], method, &value, 1).value;
    }
done:
    mal_gc_unroot(&root);
    return roots[2];
}

// A queued return or throw must wait for an outstanding read. The first next starts
// the delegate synchronously so an old-style source can emit data as soon as pipeline returns.
static MalValue pl_iterator_request(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = pl_slot(callee, 0);
    MalValue roots[] = {state, stream_own(vm, state, "pending"), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue slots[] = {state, pl_slot(callee, 1), argc ? args[0] : mal_value_new_undefined()};
    roots[2] = stream_slot_function(vm, "", 0, pl_iterator_resume, slots, countof(slots));
    roots[3] = stream_new_promise(vm);
    roots[4] = stream_new_promise(vm);
    stream_set(vm, state, "pending", roots[4]);
    MalValue constructor = vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR];
    if (mal_value_is_promise_object(roots[1])) {
        mal_promise_perform_then(vm, roots[1], roots[2], roots[2], roots[3], constructor);
    } else {
        MalCompletion resumed = mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), nullptr, 0);
        stream_clear_completion(vm);
        mal_promise_settle_direct(vm, roots[3], constructor, resumed.kind == MAL_COMPLETION_THROW, resumed.value);
    }
    MalValue settle_slots[] = {state, mal_value_new_boolean(false)};
    roots[2] = stream_slot_function(vm, "", 1, pl_iterator_settled, settle_slots, 2);
    settle_slots[1] = mal_value_new_boolean(true);
    roots[5] = stream_slot_function(vm, "", 1, pl_iterator_settled, settle_slots, 2);
    mal_promise_perform_then(vm, roots[3], roots[2], roots[5], roots[4], constructor);
    mal_gc_unroot(&root);
    return roots[4];
}

static MalValue pl_from_readable(MalVm *vm, MalValue stream) {
    MalValue roots[] = {stream, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    stream_set(vm, roots[1], "source", roots[0]);
    roots[2] = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ASYNC_GENERATOR_PROTOTYPE])));
    static const char *const methods[] = {"next", "return", "throw"};
    for (i32 mode = PL_ITER_NEXT; mode <= PL_ITER_THROW; mode++) {
        MalValue slots[] = {roots[1], mal_value_from_i32(mode)};
        MalValue fn = stream_slot_function(vm, methods[mode], 1, pl_iterator_request, slots, 2);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) methods[mode], fn, STREAM_METHOD);
    }
    mal_gc_unroot(&root);
    return roots[2];
}

/*
 * Node's from(): the stream reads its source through `fromRead`, whose slots hold the
 * source state, so the per-element path reads no named properties of the stream.
 */
enum {
    FROM_ITERATOR, FROM_ASYNC, FROM_PULLING, FROM_DESTROY_DONE, FROM_ON_RESULT, FROM_ON_RESULT_ERROR, FROM_SLOTS
};

typedef enum StreamFromStep { STREAM_FROM_STOP, STREAM_FROM_MORE, STREAM_FROM_WAIT } StreamFromStep;
typedef enum StreamFromAwait { STREAM_FROM_AWAIT_RESULT, STREAM_FROM_AWAIT_VALUE, STREAM_FROM_AWAIT_CLOSE } StreamFromAwait;

static void stream_from_await(MalVm *vm, MalValue stream, MalValue source, MalValue value, StreamFromAwait mode);
static void stream_from_pull(MalVm *vm, MalValue stream, MalValue source);

static MalValue stream_from_slot(MalValue source, i32 slot) {
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(source), slot);
}

static void stream_from_store(MalValue source, i32 slot, MalValue value) {
    mal_native_function_object_set_slot(mal_value_to_native_function_object(source), slot, value);
}

static StreamFromStep stream_from_push(MalVm *vm, MalValue stream, MalValue value) {
    if (mal_value_is_null(value)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "May not write null values to stream",
            "ERR_STREAM_NULL_VALUES");
        return STREAM_FROM_STOP;
    }
    MalValue pushed = stream_push(vm, stream, &value, 1, mal_value_new_undefined(), mal_value_new_undefined());
    return vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_truthy(pushed)
        ? STREAM_FROM_MORE : STREAM_FROM_STOP;
}

// `value && typeof value.then === 'function' ? await value : value`, then push.
static StreamFromStep stream_from_value(MalVm *vm, MalValue stream, MalValue source, MalValue value) {
    MalValue roots[] = {stream, source, value, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    StreamFromStep step = STREAM_FROM_STOP;
    bool await_value = mal_value_is_promise_object(roots[2]);
    if (!await_value && mal_value_is_object(roots[2])) {
        if (!stream_load(vm, roots[2], STREAM_LOAD_THEN, &roots[3])) goto done;
        await_value = mal_value_is_callable(roots[3]);
    }
    if (await_value) {
        stream_from_await(vm, roots[0], roots[1], roots[2], STREAM_FROM_AWAIT_VALUE);
        if (vm->completion.kind != MAL_COMPLETION_THROW) step = STREAM_FROM_WAIT;
    } else step = stream_from_push(vm, roots[0], roots[2]);
done:
    mal_gc_unroot(&root);
    return step;
}

// `const { value, done } = result`, read in that order.
static StreamFromStep stream_from_result(MalVm *vm, MalValue stream, MalValue source, MalValue result) {
    MalValue roots[] = {stream, source, result, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    StreamFromStep step = STREAM_FROM_STOP;
    if (!mal_value_is_object(roots[2])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator result must be an object");
    } else if (stream_load(vm, roots[2], STREAM_LOAD_VALUE, &roots[3])
               && stream_load(vm, roots[2], STREAM_LOAD_DONE, &roots[4])) {
        if (mal_value_is_truthy(roots[4])) {
            roots[4] = mal_value_new_null();
            stream_push(vm, roots[0], roots + 4, 1, mal_value_new_undefined(), mal_value_new_undefined());
        } else if (mal_value_is_truthy(stream_from_slot(roots[1], FROM_ASYNC))) {
            // Node awaits only a sync iterator's thenables; an async iterator's value is the chunk.
            step = stream_from_push(vm, roots[0], roots[3]);
        } else {
            step = stream_from_value(vm, roots[0], roots[1], roots[3]);
        }
    }
    mal_gc_unroot(&root);
    return step;
}

static MalValue stream_from_rejected(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(), pl_slot(callee, 2)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_to_i32(pl_slot(callee, 1)) == STREAM_FROM_AWAIT_CLOSE) {
        stream_next_tick_callback(vm, stream_from_slot(roots[2], FROM_DESTROY_DONE), roots[1]);
    } else stream_destroy(vm, roots[0], &roots[1], 1, mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_from_fulfilled(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(), pl_slot(callee, 2)};
    StreamFromAwait mode = (StreamFromAwait) mal_value_to_i32(pl_slot(callee, 1));
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mode == STREAM_FROM_AWAIT_CLOSE) {
        roots[1] = stream_error_of(vm, roots[0]);
        stream_next_tick_callback(vm, stream_from_slot(roots[2], FROM_DESTROY_DONE), roots[1]);
    } else if (!stream_is_destroyed(vm, roots[0])) {
        StreamFromStep step = mode == STREAM_FROM_AWAIT_RESULT ? stream_from_result(vm, roots[0], roots[2], roots[1])
            : stream_from_push(vm, roots[0], roots[1]);
        if (step == STREAM_FROM_MORE) stream_from_pull(vm, roots[0], roots[2]);
        else if (step == STREAM_FROM_STOP) stream_from_store(roots[2], FROM_PULLING, mal_value_new_boolean(false));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            roots[1] = vm->completion.value;
            stream_clear_completion(vm);
            stream_destroy(vm, roots[0], roots + 1, 1, mal_value_new_undefined(), mal_value_new_undefined());
        }
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/*
 * `await value`, without a `then` lookup on a native promise. The reactions for
 * iterator results are made once per stream; the other awaits are rare.
 */
static void stream_from_await(MalVm *vm, MalValue stream, MalValue source, MalValue value, StreamFromAwait mode) {
    MalValue roots[] = {stream, source, value, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_promise_resolve_value(vm, roots[2], &roots[3])) goto done;
    bool cached = mode == STREAM_FROM_AWAIT_RESULT;
    roots[4] = cached ? stream_from_slot(roots[1], FROM_ON_RESULT) : mal_value_new_undefined();
    roots[5] = cached ? stream_from_slot(roots[1], FROM_ON_RESULT_ERROR) : mal_value_new_undefined();
    if (mal_value_is_undefined(roots[4])) {
        MalValue slots[] = {roots[0], mal_value_from_i32((i32) mode), roots[1]};
        roots[4] = stream_slot_function(vm, "sourceResolved", 1, stream_from_fulfilled, slots, countof(slots));
        roots[5] = stream_slot_function(vm, "sourceRejected", 1, stream_from_rejected, slots, countof(slots));
        if (cached) {
            stream_from_store(roots[1], FROM_ON_RESULT, roots[4]);
            stream_from_store(roots[1], FROM_ON_RESULT_ERROR, roots[5]);
        }
    }
    mal_promise_perform_then(vm, roots[3], roots[4], roots[5], mal_value_new_undefined(), mal_value_new_undefined());
done:
    mal_gc_unroot(&root);
}

static void stream_from_pull(MalVm *vm, MalValue stream, MalValue source) {
    MalValue roots[] = {stream, source, stream_from_slot(source, FROM_ITERATOR), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool async = mal_value_is_truthy(stream_from_slot(roots[1], FROM_ASYNC));
    while (!stream_is_destroyed(vm, roots[0])) {
        if (!stream_load(vm, roots[2], STREAM_LOAD_NEXT, &roots[3])) break;
        MalCompletion completion = mal_vm_call_value(vm, roots[3], roots[2], nullptr, 0);
        if (completion.kind == MAL_COMPLETION_THROW) {
            vm->completion = completion;
            break;
        }
        roots[3] = completion.value;
        if (async) {
            stream_from_await(vm, roots[0], roots[1], roots[3], STREAM_FROM_AWAIT_RESULT);
            if (vm->completion.kind != MAL_COMPLETION_THROW) goto done;
            break;
        }
        StreamFromStep step = stream_from_result(vm, roots[0], roots[1], roots[3]);
        if (step == STREAM_FROM_WAIT) goto done;
        if (step != STREAM_FROM_MORE) break;
    }
    stream_from_store(roots[1], FROM_PULLING, mal_value_new_boolean(false));
done:
    mal_gc_unroot(&root);
}

static MalValue stream_from_read(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    if (!mal_value_is_truthy(stream_from_slot(callee, FROM_PULLING))) {
        stream_from_store(callee, FROM_PULLING, mal_value_new_boolean(true));
        stream_from_pull(vm, self, callee);
    }
    return mal_value_new_undefined();
}

static MalValue stream_from_destroy(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    MalValue roots[] = {self, pl_slot(callee, 0), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = stream_from_slot(roots[1], FROM_ITERATOR);
    stream_from_store(roots[1], FROM_DESTROY_DONE, argc > 1 ? args[1] : mal_value_new_undefined());
    if (stream_get(vm, roots[2], "return", &roots[3]) && mal_value_is_callable(roots[3])) {
        MalCompletion completion = mal_vm_call_value(vm, roots[3], roots[2], nullptr, 0);
        if (completion.kind != MAL_COMPLETION_THROW) {
            stream_from_await(vm, roots[0], roots[1], completion.value, STREAM_FROM_AWAIT_CLOSE);
        }
    } else if (vm->completion.kind != MAL_COMPLETION_THROW) {
        stream_from_await(vm, roots[0], roots[1], mal_value_new_undefined(), STREAM_FROM_AWAIT_CLOSE);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

// Sets the `read` and `destroy` options that drive a stream from `iterator`.
static void stream_from_options(MalVm *vm, MalValue options, MalValue iterator, bool async) {
    MalValue slots[FROM_SLOTS] = {iterator, mal_value_new_boolean(async), mal_value_new_boolean(false)};
    for (i32 i = FROM_DESTROY_DONE; i < FROM_SLOTS; i++) slots[i] = mal_value_new_undefined();
    MalValue roots[] = {options, stream_slot_function(vm, "fromRead", 1, stream_from_read, slots, FROM_SLOTS)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[0], "read", roots[1]);
    stream_set(vm, roots[0], "destroy", stream_slot_function(vm, "fromDestroy", 2, stream_from_destroy, roots + 1, 1));
    mal_gc_unroot(&root);
}

static MalValue stream_from(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[5] = {argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool single = mal_value_is_string(roots[0]) || (mal_value_is_typed_array_object(roots[0])
        && mal_value_to_typed_array_object(roots[0])->is_buffer);
    if (single) {
        roots[2] = stream_new_array(vm);
        mal_array_object_store(mal_value_to_array_object(roots[2]), mal_key_index(0), roots[0]);
        roots[0] = roots[2];
    }
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &roots[2])) goto finished;
    bool async = mal_value_is_callable(roots[2]);
    if (!async) {
        if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &roots[2])) goto finished;
    }
    if (!mal_value_is_callable(roots[2])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Readable.from expects an iterable");
        goto finished;
    }
    MalCompletion iterator = mal_vm_call_value(vm, roots[2], roots[0], nullptr, 0);
    if (iterator.kind == MAL_COMPLETION_THROW) goto finished;
    roots[2] = iterator.value;
    roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
    stream_set(vm, roots[3], "objectMode", mal_value_new_boolean(true));
    if (!single) stream_set(vm, roots[3], "highWaterMark", mal_value_from_i32(1));
    if (mal_value_is_object(roots[1])) {
        static const char *names[] = {"objectMode", "highWaterMark", "encoding"};
        for (usize i = 0; i < countof(names); i++) {
            MalValue option = stream_option(vm, roots[1], names[i]);
            if (!mal_value_is_undefined(option)) stream_set(vm, roots[3], names[i], option);
        }
    }
    stream_from_options(vm, roots[3], roots[2], async);
    MalCompletion stream = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_CONSTRUCTOR], roots + 3, 1);
    if (stream.kind != MAL_COMPLETION_THROW) roots[4] = stream.value;
finished:
    MalValue result = roots[4];
    mal_gc_unroot(&root);
    return result;
}

/*
 * Node 26's Readable operators, lib/internal/streams/operators.js. Each call runs one
 * state machine, kept in the slots of a native function, in place of the operator's
 * async generator or async function. It pulls the source as `for await` does, runs the
 * callback within map()'s concurrency and highWaterMark, and hands the results in order
 * to the output: the Readable that Readable.from() makes of a generator, or the promise
 * of toArray(), forEach(), reduce(), some(), every() or find(). Node builds forEach,
 * filter, some, every and find on map()'s generator; here that stage is fused into the
 * same machine. Callbacks, signals, errors and the source's destruction follow Node,
 * while a step Node spreads over a few microtasks may take fewer here.
 */
enum {
    // The output Readable, or the output promise.
    OP_STREAM,
    OP_RESULT,
    // The iterable until the operator starts, then its iterator and that iterator's
    // next(), read once as for await does. A native stream iterator's state lets
    // buffered chunks through without a promise.
    OP_SOURCE,
    OP_SOURCE_NEXT,
    OP_SOURCE_STATE,
    // flatMap()'s iterator over the current mapped value.
    OP_INNER,
    OP_INNER_NEXT,
    OP_FN,
    // The signal the operator checks: map()'s own signal for the map stages, else
    // options.signal.
    OP_SIGNAL,
    // `{ signal }`, the callback's second argument.
    OP_CALLBACK_OPTIONS,
    // reduce()'s AbortController, aborted once it settles.
    OP_CONTROLLER,
    // toArray()'s array or reduce()'s accumulator.
    OP_ACC,
    // Settled values, kEmpty, error boxes and pending promises, in source order from
    // OP_QUEUE_HEAD on. OP_QUEUE_BASE numbers the array's first element, so a pending
    // entry finds its place after the consumed prefix is dropped.
    OP_QUEUE,
    OP_QUEUE_HEAD,
    OP_QUEUE_BASE,
    // What ends the output once the queue drains, with OP_FAILED.
    OP_ERROR,
    OP_KIND,
    OP_OUTPUT,
    OP_FLAGS,
    OP_CONCURRENCY,
    OP_HIGH_WATER_MARK,
    // Callback promises still pending, map()'s `cnt`.
    OP_ACTIVE,
    // drop() and take()'s remaining count.
    OP_COUNT,
    // Fulfilled and rejected reactions per OpAwait, made on first use.
    OP_REACTIONS,
    OP_SLOTS = OP_REACTIONS + 10,
};

enum {
    OP_STARTED = 1 << 0,
    // map()'s `done`: the source is read no further.
    OP_DONE = 1 << 1,
    OP_PULLING = 1 << 2,
    // The output Readable's _read asked for data.
    OP_WANTED = 1 << 3,
    OP_RUNNING = 1 << 4,
    OP_RERUN = 1 << 5,
    OP_EOF = 1 << 6,
    OP_FAILED = 1 << 7,
    OP_FINISHED = 1 << 8,
    OP_SOURCE_ASYNC = 1 << 9,
    // The source ended, failed or was returned: closing it calls no return().
    OP_SOURCE_CLOSED = 1 << 10,
    OP_INNER_ASYNC = 1 << 11,
    OP_INNER_PULLING = 1 << 12,
    // reduce()'s reducer or a thenable flatMap() value is awaited.
    OP_AWAITING = 1 << 13,
    OP_HAS_ACC = 1 << 14,
    // take() reached its count.
    OP_EXHAUSTED = 1 << 15,
};

typedef enum OpKind {
    OP_EACH, OP_MAP, OP_FILTER, OP_REJECT, OP_FOR_EACH, OP_FLAT_MAP, OP_DROP, OP_TAKE,
} OpKind;

typedef enum OpOutput {
    OP_TO_STREAM, OP_TO_ARRAY, OP_TO_NOTHING, OP_TO_SOME, OP_TO_EVERY, OP_TO_FIND, OP_TO_REDUCE,
} OpOutput;

typedef enum OpAwait {
    OP_AWAIT_SOURCE, OP_AWAIT_SOURCE_VALUE, OP_AWAIT_INNER, OP_AWAIT_INNER_VALUE, OP_AWAIT_REDUCE,
} OpAwait;

typedef enum OpOperator {
    OP_DROP_METHOD, OP_FILTER_METHOD, OP_FLAT_MAP_METHOD, OP_MAP_METHOD, OP_TAKE_METHOD,
    OP_EVERY_METHOD, OP_FOR_EACH_METHOD, OP_REDUCE_METHOD, OP_TO_ARRAY_METHOD, OP_SOME_METHOD, OP_FIND_METHOD,
} OpOperator;

static void op_run(MalVm *vm, MalNativeFunctionObject *op);

static MalValue op_slot(MalNativeFunctionObject *op, i32 slot) {
    return mal_native_function_object_get_slot(op, slot);
}

static void op_store(MalNativeFunctionObject *op, i32 slot, MalValue value) {
    mal_native_function_object_set_slot(op, slot, value);
}

static bool op_has(MalNativeFunctionObject *op, i32 flag) {
    return (mal_value_to_i32(op_slot(op, OP_FLAGS)) & flag) != 0;
}

static void op_flag(MalNativeFunctionObject *op, i32 flag, bool on) {
    i32 flags = mal_value_to_i32(op_slot(op, OP_FLAGS));
    op_store(op, OP_FLAGS, mal_value_from_i32(on ? flags | flag : flags & ~flag));
}

static i32 op_int(MalNativeFunctionObject *op, i32 slot) {
    return mal_value_to_i32(op_slot(op, slot));
}

static f64 op_number(MalNativeFunctionObject *op, i32 slot) {
    return mal_ops_number_as_f64(op_slot(op, slot));
}

// The stages that run a callback through map().
static bool op_maps(MalNativeFunctionObject *op) {
    OpKind kind = (OpKind) op_int(op, OP_KIND);
    return kind != OP_EACH && kind != OP_DROP && kind != OP_TAKE;
}

// The state function stands for kEmpty, which no callback can return.
static MalValue op_empty(MalNativeFunctionObject *op) {
    return mal_value_from_native_function_object(op);
}

static MalValue op_noop(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_undefined();
}

// Never called: the callback marks error boxes apart from the state function and values.
static MalValue op_error_box_call(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_undefined();
}

// A queue entry for a rejected callback promise.
static bool op_is_error_box(MalValue entry, MalValue *error) {
    if (!mal_value_is_native_function_object(entry)
        || mal_native_function_object_callback(mal_value_to_native_function_object(entry)) != op_error_box_call) {
        return false;
    }
    *error = pl_slot(entry, 0);
    return true;
}

// `signal.aborted`. map()'s own signal is always an AbortSignal.
static bool op_aborted(MalVm *vm, MalNativeFunctionObject *op) {
    MalValue signal = op_slot(op, OP_SIGNAL);
    if (mal_value_is_nil(signal)) return false;
    if (op_maps(op)) return mal_abort_signal_is_aborted(signal);
    MalValue aborted;
    return stream_get(vm, signal, "aborted", &aborted) && mal_value_is_truthy(aborted);
}

static MalValue op_take_error(MalVm *vm) {
    MalValue error = vm->completion.value;
    stream_clear_completion(vm);
    return error;
}

// `iterator.return?.()`, as for await leaves a loop early. Its outcome is not awaited.
static void op_return(MalVm *vm, MalValue iterator) {
    MalValue roots[] = {iterator, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_object(roots[0]) && stream_get(vm, roots[0], "return", &roots[1])
        && mal_value_is_callable(roots[1])) {
        mal_vm_call_value(vm, roots[1], roots[0], nullptr, 0);
    }
    stream_clear_completion(vm);
    mal_gc_unroot(&root);
}

static void op_close(MalVm *vm, MalNativeFunctionObject *op) {
    op_flag(op, OP_FINISHED | OP_DONE, true);
    MalValue inner = op_slot(op, OP_INNER);
    if (!mal_value_is_undefined(inner)) {
        op_store(op, OP_INNER, mal_value_new_undefined());
        op_return(vm, inner);
    }
    if (op_has(op, OP_STARTED) && !op_has(op, OP_SOURCE_CLOSED)) {
        op_flag(op, OP_SOURCE_CLOSED, true);
        op_return(vm, op_slot(op, OP_SOURCE));
    }
}

static void op_abort_controller(MalVm *vm, MalNativeFunctionObject *op) {
    MalValue controller = op_slot(op, OP_CONTROLLER);
    if (!mal_value_is_object(controller)) return;
    stream_call_method(vm, controller, "abort", nullptr, 0);
    stream_clear_completion(vm);
}

static void op_settle(MalVm *vm, MalNativeFunctionObject *op, bool reject, MalValue value) {
    MalValue roots[] = {mal_value_from_native_function_object(op), value, mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    op_abort_controller(vm, op);
    if (!reject && mal_value_is_object(roots[1]) && op_int(op, OP_OUTPUT) == OP_TO_REDUCE) {
        // Like reduce()'s `return initialValue`, the result adopts a thenable accumulator.
        mal_promise_create_resolving(vm, op_slot(op, OP_RESULT), &roots[2], &roots[3]);
        mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), &roots[1], 1);
    } else {
        stream_iter_settle(vm, op_slot(op, OP_RESULT), reject, roots[1]);
    }
    mal_gc_unroot(&root);
}

static void op_finish_error(MalVm *vm, MalNativeFunctionObject *op, MalValue error) {
    if (op_has(op, OP_FINISHED)) return;
    MalValue roots[] = {mal_value_from_native_function_object(op), error};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    op_close(vm, op);
    if (op_int(op, OP_OUTPUT) == OP_TO_STREAM) {
        stream_destroy(vm, op_slot(op, OP_STREAM), &roots[1], 1, mal_value_new_undefined(), mal_value_new_undefined());
    } else {
        op_settle(vm, op, true, roots[1]);
    }
    mal_gc_unroot(&root);
}

// The source or a callback failed; the queued results still go first.
static void op_fail(MalVm *vm, MalNativeFunctionObject *op, MalValue error) {
    (void) vm;
    if (op_has(op, OP_FAILED)) return;
    op_flag(op, OP_FAILED | OP_DONE, true);
    op_store(op, OP_ERROR, error);
}

static void op_source_failed(MalVm *vm, MalNativeFunctionObject *op, MalValue error) {
    op_flag(op, OP_SOURCE_CLOSED, true);
    op_fail(vm, op, error);
}

static void op_finish_end(MalVm *vm, MalNativeFunctionObject *op) {
    MalValue roots[] = {mal_value_from_native_function_object(op), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    op_close(vm, op);
    switch ((OpOutput) op_int(op, OP_OUTPUT)) {
        case OP_TO_STREAM:
            roots[1] = mal_value_new_null();
            stream_push(vm, op_slot(op, OP_STREAM), &roots[1], 1, mal_value_new_undefined(), mal_value_new_undefined());
            break;
        case OP_TO_ARRAY: op_settle(vm, op, false, op_slot(op, OP_ACC)); break;
        case OP_TO_NOTHING:
        case OP_TO_FIND: op_settle(vm, op, false, mal_value_new_undefined()); break;
        case OP_TO_SOME: op_settle(vm, op, false, mal_value_new_boolean(false)); break;
        case OP_TO_EVERY: op_settle(vm, op, false, mal_value_new_boolean(true)); break;
        case OP_TO_REDUCE:
            if (op_has(op, OP_HAS_ACC)) {
                op_settle(vm, op, false, op_slot(op, OP_ACC));
            } else {
                roots[1] = mal_node_code_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Reduce of an empty stream requires an initial value", "ERR_MISSING_ARGS");
                op_settle(vm, op, true, roots[1]);
            }
            break;
    }
    mal_gc_unroot(&root);
}

static MalValue op_settled(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee);

// `await value`, resuming at `what`.
static void op_await(MalVm *vm, MalNativeFunctionObject *op, MalValue value, OpAwait what) {
    MalValue roots[] = {mal_value_from_native_function_object(op), value, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_promise_resolve_value(vm, roots[1], &roots[2])) goto done;
    i32 slot = OP_REACTIONS + 2 * (i32) what;
    if (mal_value_is_undefined(op_slot(op, slot))) {
        for (i32 rejected = 0; rejected < 2; rejected++) {
            MalValue slots[] = {roots[0], mal_value_from_i32((i32) what), mal_value_new_boolean(rejected == 1)};
            op_store(op, slot + rejected, stream_slot_function(vm, "", 1, op_settled, slots, countof(slots)));
        }
    }
    mal_promise_perform_then(vm, roots[2], op_slot(op, slot), op_slot(op, slot + 1), mal_value_new_undefined(),
        mal_value_new_undefined());
done:
    mal_gc_unroot(&root);
}

// A callable `then`, as await and Readable.from() look for it.
static bool op_thenable(MalVm *vm, MalValue value, bool *thenable) {
    *thenable = mal_value_is_promise_object(value);
    if (*thenable || !mal_value_is_object(value)) return true;
    MalValue then;
    if (!stream_iter_then(vm, value, &then)) return false;
    *thenable = mal_value_is_callable(then);
    return true;
}

static bool op_wants(MalNativeFunctionObject *op) {
    if (op_has(op, OP_FINISHED | OP_AWAITING)) return false;
    return op_int(op, OP_OUTPUT) != OP_TO_STREAM || op_has(op, OP_WANTED);
}

static void op_push(MalVm *vm, MalNativeFunctionObject *op, MalValue value) {
    if (stream_from_push(vm, op_slot(op, OP_STREAM), value) != STREAM_FROM_MORE) op_flag(op, OP_WANTED, false);
}

// yield* value: flatMap() iterates each mapped value, async iterable or not.
static void op_open_inner(MalVm *vm, MalNativeFunctionObject *op, MalValue value) {
    MalValue roots[] = {mal_value_from_native_function_object(op), value, mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool async = true;
    if (mal_value_is_nil(roots[1])) goto not_iterable;
    if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &roots[2])) {
        goto done;
    }
    if (mal_value_is_nil(roots[2])) {
        async = false;
        if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &roots[2])) {
            goto done;
        }
    }
    if (!mal_value_is_callable(roots[2])) goto not_iterable;
    MalCompletion iterator = mal_vm_call_value(vm, roots[2], roots[1], nullptr, 0);
    if (iterator.kind == MAL_COMPLETION_THROW) {
        vm->completion = iterator;
        goto done;
    }
    roots[2] = iterator.value;
    if (!mal_value_is_object(roots[2])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Result of the Symbol.asyncIterator method is not an object");
        goto done;
    }
    if (!stream_load(vm, roots[2], STREAM_LOAD_NEXT, &roots[3])) goto done;
    op_store(op, OP_INNER, roots[2]);
    op_store(op, OP_INNER_NEXT, roots[3]);
    op_flag(op, OP_INNER_ASYNC, async);
    goto done;
not_iterable:
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "yield* operand is not iterable");
done:
    mal_gc_unroot(&root);
}

// A value for the output, after map()'s checks.
static void op_deliver(MalVm *vm, MalNativeFunctionObject *op, MalValue value) {
    MalValue roots[] = {mal_value_from_native_function_object(op), value, mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    switch ((OpOutput) op_int(op, OP_OUTPUT)) {
        case OP_TO_STREAM:
            if (op_int(op, OP_KIND) == OP_FLAT_MAP) op_open_inner(vm, op, roots[1]);
            else op_push(vm, op, roots[1]);
            break;
        case OP_TO_ARRAY:
            if (op_aborted(vm, op)) {
                if (!stream_get(vm, op_slot(op, OP_SIGNAL), "reason", &roots[3])) break;
                op_finish_error(vm, op, mal_node_abort_error(vm, roots[3]));
            } else {
                stream_array_push_value(mal_value_to_array_object(op_slot(op, OP_ACC)), roots[1]);
            }
            break;
        case OP_TO_NOTHING: break;
        case OP_TO_SOME: op_close(vm, op); op_settle(vm, op, false, mal_value_new_boolean(true)); break;
        case OP_TO_EVERY: op_close(vm, op); op_settle(vm, op, false, mal_value_new_boolean(false)); break;
        case OP_TO_FIND: op_close(vm, op); op_settle(vm, op, false, roots[1]); break;
        case OP_TO_REDUCE: {
            if (op_aborted(vm, op)) {
                op_finish_error(vm, op, mal_node_abort_error(vm, mal_value_new_undefined()));
                break;
            }
            if (!op_has(op, OP_HAS_ACC)) {
                op_store(op, OP_ACC, roots[1]);
                op_flag(op, OP_HAS_ACC, true);
                break;
            }
            MalValue args[] = {op_slot(op, OP_ACC), roots[1], op_slot(op, OP_CALLBACK_OPTIONS)};
            MalCompletion result = mal_vm_call_value(vm, op_slot(op, OP_FN), mal_value_new_undefined(), args, 3);
            if (result.kind == MAL_COMPLETION_THROW) {
                vm->completion = result;
                break;
            }
            roots[2] = result.value;
            bool thenable;
            if (!op_thenable(vm, roots[2], &thenable)) break;
            if (thenable) {
                op_flag(op, OP_AWAITING, true);
                op_await(vm, op, roots[2], OP_AWAIT_REDUCE);
            } else {
                op_store(op, OP_ACC, roots[2]);
            }
            break;
        }
    }
    mal_gc_unroot(&root);
}

// One settled entry, as map()'s consumer loop takes it.
static void op_consume(MalVm *vm, MalNativeFunctionObject *op, MalValue entry) {
    MalValue error;
    if (op_is_error_box(entry, &error)) {
        op_finish_error(vm, op, error);
    } else if (op_maps(op) && op_aborted(vm, op)) {
        op_finish_error(vm, op, mal_node_abort_error(vm, mal_value_new_undefined()));
    } else if (entry != op_empty(op)) {
        op_deliver(vm, op, entry);
    }
}

static u32 op_queued(MalNativeFunctionObject *op) {
    MalValue queue = op_slot(op, OP_QUEUE);
    if (!mal_value_is_array_object(queue)) return 0;
    return mal_array_object_length(mal_value_to_array_object(queue)) - (u32) op_int(op, OP_QUEUE_HEAD);
}

static void op_shift(MalNativeFunctionObject *op) {
    MalArrayObject *queue = mal_value_to_array_object(op_slot(op, OP_QUEUE));
    u32 head = (u32) op_int(op, OP_QUEUE_HEAD) + 1;
    u32 length = mal_array_object_length(queue);
    f64 base = op_number(op, OP_QUEUE_BASE);
    if (head == length) {
        mal_array_object_set_length(queue, 0);
        base += head;
        head = 0;
    } else {
        mal_array_object_store(queue, mal_key_index(head - 1), mal_value_new_undefined());
        if (head > 1024 && mal_array_object_is_dense(queue) && mal_array_object_dense_splice(queue, 0, head, nullptr, 0)) {
            base += head;
            head = 0;
        }
    }
    op_store(op, OP_QUEUE_HEAD, mal_value_from_i32((i32) head));
    op_store(op, OP_QUEUE_BASE, mal_value_from_f64(base));
}

// A settled entry skips the queue when nothing waits ahead of it and the output takes it.
static void op_enqueue(MalVm *vm, MalNativeFunctionObject *op, MalValue entry) {
    if (!mal_value_is_promise_object(entry) && op_queued(op) == 0 && op_wants(op)
        && mal_value_is_undefined(op_slot(op, OP_INNER))) {
        op_consume(vm, op, entry);
        return;
    }
    MalValue roots[] = {mal_value_from_native_function_object(op), entry};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_array_object(op_slot(op, OP_QUEUE))) op_store(op, OP_QUEUE, stream_new_array(vm));
    stream_array_push_value(mal_value_to_array_object(op_slot(op, OP_QUEUE)), roots[1]);
    mal_gc_unroot(&root);
}

// Slots: the state, the entry's number, the source value, and 1 for the rejection.
static MalValue op_entry_settled(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *op = mal_value_to_native_function_object(pl_slot(callee, 0));
    if (op_has(op, OP_FINISHED)) return mal_value_new_undefined();
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(), pl_slot(callee, 2)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    op_store(op, OP_ACTIVE, mal_value_from_f64(op_number(op, OP_ACTIVE) - 1));
    if (mal_value_to_i32(pl_slot(callee, 3)) == 1) {
        // map()'s onCatch stops reading at once; the error waits its turn in the queue.
        op_flag(op, OP_DONE, true);
        roots[1] = stream_slot_function(vm, "", 0, op_error_box_call, &roots[1], 1);
    } else {
        switch ((OpKind) op_int(op, OP_KIND)) {
            case OP_FILTER: roots[1] = mal_value_is_truthy(roots[1]) ? roots[2] : op_empty(op); break;
            case OP_REJECT: roots[1] = mal_value_is_truthy(roots[1]) ? op_empty(op) : roots[2]; break;
            case OP_FOR_EACH: roots[1] = op_empty(op); break;
            default: break;
        }
    }
    f64 index = mal_ops_number_as_f64(pl_slot(callee, 1)) - op_number(op, OP_QUEUE_BASE);
    mal_array_object_store(mal_value_to_array_object(op_slot(op, OP_QUEUE)), mal_key_index((u32) index), roots[1]);
    op_run(vm, op);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

// The loop body of map()'s pump, drop() or take() for one source value.
static void op_process(MalVm *vm, MalNativeFunctionObject *op, MalValue value) {
    MalValue roots[] = {mal_value_from_native_function_object(op), value, mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    OpKind kind = (OpKind) op_int(op, OP_KIND);
    if (kind == OP_EACH) {
        op_enqueue(vm, op, roots[1]);
        goto done;
    }
    if (op_aborted(vm, op)) {
        op_fail(vm, op, mal_node_abort_error(vm, mal_value_new_undefined()));
        goto done;
    }
    if (kind == OP_DROP || kind == OP_TAKE) {
        f64 count = op_number(op, OP_COUNT);
        op_store(op, OP_COUNT, mal_value_from_f64(count - 1));
        if (kind == OP_DROP ? count <= 0 : count > 0) op_enqueue(vm, op, roots[1]);
        if (kind == OP_TAKE && count - 1 <= 0) op_flag(op, OP_EXHAUSTED | OP_DONE, true);
        goto done;
    }
    MalValue args[] = {roots[1], op_slot(op, OP_CALLBACK_OPTIONS)};
    MalCompletion result = mal_vm_call_value(vm, op_slot(op, OP_FN), mal_value_new_undefined(), args, 2);
    bool thenable = false;
    if (result.kind != MAL_COMPLETION_THROW) {
        roots[2] = result.value;
        if (!op_thenable(vm, roots[2], &thenable)) result = (MalCompletion) {.kind = MAL_COMPLETION_THROW};
    } else {
        vm->completion = result;
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        op_fail(vm, op, op_take_error(vm));
        goto done;
    }
    if (thenable) {
        if (!mal_promise_resolve_value(vm, roots[2], &roots[3])) goto done;
        op_store(op, OP_ACTIVE, mal_value_from_f64(op_number(op, OP_ACTIVE) + 1));
        MalValue slots[] = {roots[0], mal_value_from_f64(op_number(op, OP_QUEUE_BASE) + op_int(op, OP_QUEUE_HEAD)
            + op_queued(op)), roots[1], mal_value_from_i32(0)};
        roots[1] = stream_slot_function(vm, "", 1, op_entry_settled, slots, countof(slots));
        slots[3] = mal_value_from_i32(1);
        roots[2] = stream_slot_function(vm, "", 1, op_entry_settled, slots, countof(slots));
        mal_promise_perform_then(vm, roots[3], roots[1], roots[2], mal_value_new_undefined(), mal_value_new_undefined());
        op_enqueue(vm, op, roots[3]);
        goto done;
    }
    switch (kind) {
        case OP_FILTER: roots[2] = mal_value_is_truthy(roots[2]) ? roots[1] : op_empty(op); break;
        case OP_REJECT: roots[2] = mal_value_is_truthy(roots[2]) ? op_empty(op) : roots[1]; break;
        case OP_FOR_EACH: roots[2] = op_empty(op); break;
        default: break;
    }
    op_enqueue(vm, op, roots[2]);
done:
    mal_gc_unroot(&root);
}

/*
 * One `{ done, value }` from the source. A sync iterator's values are awaited, as
 * for await's async-from-sync wrapper does.
 */
static void op_source_result(MalVm *vm, MalNativeFunctionObject *op, MalValue result, bool async) {
    MalValue roots[] = {mal_value_from_native_function_object(op), result, mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_object(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator result is not an object");
    } else if (stream_load(vm, roots[1], STREAM_LOAD_DONE, &roots[2])) {
        if (mal_value_is_truthy(roots[2])) {
            op_flag(op, OP_EOF | OP_SOURCE_CLOSED, true);
        } else if (stream_load(vm, roots[1], STREAM_LOAD_VALUE, &roots[3])) {
            bool thenable = false;
            if (!async && !op_thenable(vm, roots[3], &thenable)) goto done;
            if (thenable) {
                op_flag(op, OP_PULLING, true);
                op_await(vm, op, roots[3], OP_AWAIT_SOURCE_VALUE);
            } else {
                op_process(vm, op, roots[3]);
            }
        }
    }
done:
    if (vm->completion.kind == MAL_COMPLETION_THROW) op_source_failed(vm, op, op_take_error(vm));
    mal_gc_unroot(&root);
}

static void op_pull(MalVm *vm, MalNativeFunctionObject *op) {
    MalValue roots[] = {mal_value_from_native_function_object(op), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue state = op_slot(op, OP_SOURCE_STATE);
    if (mal_value_is_native_function_object(state)) {
        bool taken = stream_iter_request(vm, mal_value_to_native_function_object(state), true, &roots[1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            op_source_failed(vm, op, op_take_error(vm));
        } else if (taken) {
            op_process(vm, op, roots[1]);
        } else {
            op_flag(op, OP_PULLING, true);
            op_await(vm, op, roots[1], OP_AWAIT_SOURCE);
        }
        goto done;
    }
    MalCompletion result = mal_vm_call_value(vm, op_slot(op, OP_SOURCE_NEXT), op_slot(op, OP_SOURCE), nullptr, 0);
    if (result.kind == MAL_COMPLETION_THROW) {
        vm->completion = result;
        op_source_failed(vm, op, op_take_error(vm));
    } else if (op_has(op, OP_SOURCE_ASYNC)) {
        op_flag(op, OP_PULLING, true);
        op_await(vm, op, result.value, OP_AWAIT_SOURCE);
    } else {
        op_source_result(vm, op, result.value, false);
    }
done:
    mal_gc_unroot(&root);
}

// The next value of flatMap()'s inner iterator, or its end.
static void op_inner_result(MalVm *vm, MalNativeFunctionObject *op, MalValue result) {
    MalValue roots[] = {mal_value_from_native_function_object(op), result, mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_object(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator result is not an object");
    } else if (stream_load(vm, roots[1], STREAM_LOAD_DONE, &roots[2])) {
        if (mal_value_is_truthy(roots[2])) {
            op_store(op, OP_INNER, mal_value_new_undefined());
        } else if (stream_load(vm, roots[1], STREAM_LOAD_VALUE, &roots[3])) {
            bool thenable;
            if (op_thenable(vm, roots[3], &thenable)) {
                if (thenable) {
                    op_flag(op, OP_AWAITING, true);
                    op_await(vm, op, roots[3], OP_AWAIT_INNER_VALUE);
                } else {
                    op_push(vm, op, roots[3]);
                }
            }
        }
    }
    mal_gc_unroot(&root);
}

static void op_pull_inner(MalVm *vm, MalNativeFunctionObject *op) {
    MalCompletion result = mal_vm_call_value(vm, op_slot(op, OP_INNER_NEXT), op_slot(op, OP_INNER), nullptr, 0);
    if (result.kind == MAL_COMPLETION_THROW) {
        vm->completion = result;
        return;
    }
    if (op_has(op, OP_INNER_ASYNC)) {
        op_flag(op, OP_INNER_PULLING, true);
        op_await(vm, op, result.value, OP_AWAIT_INNER);
    } else {
        op_inner_result(vm, op, result.value);
    }
}

static MalValue op_settled(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *op = mal_value_to_native_function_object(pl_slot(callee, 0));
    OpAwait what = (OpAwait) mal_value_to_i32(pl_slot(callee, 1));
    bool rejected = mal_value_is_truthy(pl_slot(callee, 2));
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    switch (what) {
        case OP_AWAIT_SOURCE:
        case OP_AWAIT_SOURCE_VALUE:
            op_flag(op, OP_PULLING, false);
            if (op_has(op, OP_FINISHED)) break;
            if (rejected) op_source_failed(vm, op, roots[1]);
            else if (what == OP_AWAIT_SOURCE) op_source_result(vm, op, roots[1], true);
            else op_process(vm, op, roots[1]);
            break;
        case OP_AWAIT_INNER:
            op_flag(op, OP_INNER_PULLING, false);
            if (op_has(op, OP_FINISHED)) break;
            if (rejected) {
                op_store(op, OP_INNER, mal_value_new_undefined());
                op_finish_error(vm, op, roots[1]);
            } else {
                op_inner_result(vm, op, roots[1]);
            }
            break;
        case OP_AWAIT_INNER_VALUE:
        case OP_AWAIT_REDUCE:
            op_flag(op, OP_AWAITING, false);
            if (op_has(op, OP_FINISHED)) break;
            if (rejected) op_finish_error(vm, op, roots[1]);
            else if (what == OP_AWAIT_REDUCE) op_store(op, OP_ACC, roots[1]);
            else op_push(vm, op, roots[1]);
            break;
    }
    op_run(vm, op);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

// for await's GetIterator(source, async), with a Readable's own iterator read natively.
static void op_open_source(MalVm *vm, MalNativeFunctionObject *op) {
    MalValue roots[] = {mal_value_from_native_function_object(op), op_slot(op, OP_SOURCE), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool async = true;
    if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &roots[2])) {
        goto done;
    }
    if (mal_value_is_native_function_object(roots[2])
        && mal_native_function_object_callback(mal_value_to_native_function_object(roots[2])) == stream_async_iterator
        && mal_value_is_object(roots[1])) {
        roots[3] = stream_to_async_iterator(vm, roots[1], mal_value_new_undefined(), &roots[4]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        op_store(op, OP_SOURCE_STATE, roots[4]);
        if (!stream_get(vm, roots[3], "next", &roots[4])) goto done;
    } else {
        if (mal_value_is_nil(roots[2])) {
            async = false;
            if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &roots[2])) {
                goto done;
            }
        }
        if (!mal_value_is_callable(roots[2])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The stream is not async iterable");
            goto done;
        }
        MalCompletion iterator = mal_vm_call_value(vm, roots[2], roots[1], nullptr, 0);
        if (iterator.kind == MAL_COMPLETION_THROW) {
            vm->completion = iterator;
            goto done;
        }
        roots[3] = iterator.value;
        if (!mal_value_is_object(roots[3])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Result of the Symbol.asyncIterator method is not an object");
            goto done;
        }
        if (!stream_load(vm, roots[3], STREAM_LOAD_NEXT, &roots[4])) goto done;
    }
    op_store(op, OP_SOURCE, roots[3]);
    op_store(op, OP_SOURCE_NEXT, roots[4]);
    op_flag(op, OP_SOURCE_ASYNC, async);
done:
    if (vm->completion.kind == MAL_COMPLETION_THROW) op_source_failed(vm, op, op_take_error(vm));
    mal_gc_unroot(&root);
}

static void op_start(MalVm *vm, MalNativeFunctionObject *op) {
    op_flag(op, OP_STARTED, true);
    OpKind kind = (OpKind) op_int(op, OP_KIND);
    // drop() and take() check the signal before they read.
    if ((kind == OP_DROP || kind == OP_TAKE) && op_aborted(vm, op)) {
        op_flag(op, OP_SOURCE_CLOSED, true);
        op_fail(vm, op, mal_node_abort_error(vm, mal_value_new_undefined()));
        return;
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) op_open_source(vm, op);
}

static bool op_can_pull(MalNativeFunctionObject *op) {
    if (!op_has(op, OP_STARTED)
        || op_has(op, OP_DONE | OP_PULLING | OP_EOF | OP_FAILED | OP_FINISHED | OP_EXHAUSTED)) {
        return false;
    }
    return op_number(op, OP_ACTIVE) < op_number(op, OP_CONCURRENCY) && op_queued(op) < op_number(op, OP_HIGH_WATER_MARK);
}

// Takes one step and reports whether it made progress.
static bool op_step(MalVm *vm, MalNativeFunctionObject *op) {
    if (op_wants(op)) {
        if (!mal_value_is_undefined(op_slot(op, OP_INNER))) {
            if (!op_has(op, OP_INNER_PULLING)) {
                op_pull_inner(vm, op);
                return true;
            }
        } else if (op_queued(op) > 0) {
            MalArrayObject *queue = mal_value_to_array_object(op_slot(op, OP_QUEUE));
            MalValue entry = stream_array_at(queue, (u32) op_int(op, OP_QUEUE_HEAD));
            if (!mal_value_is_promise_object(entry)) {
                MalRootSpan root;
                mal_gc_root(&root, &entry, 1);
                op_shift(op);
                op_consume(vm, op, entry);
                mal_gc_unroot(&root);
                return true;
            }
        } else if (op_has(op, OP_FAILED)) {
            op_finish_error(vm, op, op_slot(op, OP_ERROR));
            return true;
        } else if (op_has(op, OP_EOF | OP_EXHAUSTED) && op_number(op, OP_ACTIVE) == 0) {
            op_finish_end(vm, op);
            return true;
        }
    }
    if (!op_can_pull(op)) return false;
    op_pull(vm, op);
    return true;
}

/*
 * Runs steps until none makes progress. Callbacks that settle while it runs only ask
 * for another round. A throw that no stage turned into a failure ends the output.
 */
static void op_run(MalVm *vm, MalNativeFunctionObject *op) {
    if (op_has(op, OP_RUNNING)) {
        op_flag(op, OP_RERUN, true);
        return;
    }
    MalValue self = mal_value_from_native_function_object(op);
    MalRootSpan root;
    mal_gc_root(&root, &self, 1);
    op_flag(op, OP_RUNNING, true);
    do {
        op_flag(op, OP_RERUN, false);
        for (;;) {
            if (vm->completion.kind == MAL_COMPLETION_THROW) op_finish_error(vm, op, op_take_error(vm));
            if (op_has(op, OP_FINISHED) || !op_step(vm, op)) break;
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) op_finish_error(vm, op, op_take_error(vm));
    } while (op_has(op, OP_RERUN));
    op_flag(op, OP_RUNNING, false);
    mal_gc_unroot(&root);
}

// The output Readable's _read, as Readable.from() pulls its generator.
static MalValue op_stream_read(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *op = mal_value_to_native_function_object(pl_slot(callee, 0));
    op_flag(op, OP_WANTED, true);
    if (!op_has(op, OP_STARTED)) op_start(vm, op);
    op_run(vm, op);
    return mal_value_new_undefined();
}

// The output Readable's _destroy: the generator's finally, then the callback.
static MalValue op_stream_destroy(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *op = mal_value_to_native_function_object(pl_slot(callee, 0));
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!op_has(op, OP_FINISHED)) op_close(vm, op);
    stream_next_tick_callback(vm, roots[2], roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue op_new(MalVm *vm, MalValue source, OpKind kind, OpOutput output) {
    MalValue slots[OP_SLOTS];
    for (usize i = 0; i < countof(slots); i++) slots[i] = mal_value_new_undefined();
    slots[OP_SOURCE] = source;
    slots[OP_KIND] = mal_value_from_i32((i32) kind);
    slots[OP_OUTPUT] = mal_value_from_i32((i32) output);
    slots[OP_FLAGS] = mal_value_from_i32(0);
    slots[OP_CONCURRENCY] = mal_value_from_i32(1);
    slots[OP_HIGH_WATER_MARK] = mal_value_from_i32(1);
    slots[OP_ACTIVE] = mal_value_from_i32(0);
    slots[OP_COUNT] = mal_value_from_i32(0);
    slots[OP_QUEUE_HEAD] = mal_value_from_i32(0);
    slots[OP_QUEUE_BASE] = mal_value_from_i32(0);
    return stream_slot_function(vm, "", 0, op_noop, slots, OP_SLOTS);
}

// Readable.from(generator): an object-mode Readable with a high-water mark of 1.
static MalValue op_new_stream(MalVm *vm, MalValue op_value) {
    MalValue roots[] = {op_value, mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    stream_set(vm, roots[1], "objectMode", mal_value_new_boolean(true));
    stream_set(vm, roots[1], "highWaterMark", mal_value_from_i32(1));
    roots[2] = stream_slot_function(vm, "read", 1, op_stream_read, roots, 1);
    stream_set(vm, roots[1], "read", roots[2]);
    roots[2] = stream_slot_function(vm, "destroy", 2, op_stream_destroy, roots, 1);
    stream_set(vm, roots[1], "destroy", roots[2]);
    MalCompletion stream = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_CONSTRUCTOR], roots + 1, 1);
    if (stream.kind == MAL_COMPLETION_THROW) {
        vm->completion = stream;
    } else {
        op_store(mal_value_to_native_function_object(roots[0]), OP_STREAM, stream.value);
        result = stream.value;
    }
    mal_gc_unroot(&root);
    return result;
}

static bool op_validate_function(MalVm *vm, MalValue fn, const char *name) {
    if (mal_value_is_callable(fn)) return true;
    mal_node_throw_invalid_arg_type(vm, name, "of type function", fn);
    return false;
}

// validateObject(options) and validateAbortSignal(options.signal), when given.
static bool op_validate_options(MalVm *vm, MalValue options, MalValue *signal) {
    *signal = mal_value_new_undefined();
    if (mal_value_is_nil(options)) return true;
    if (!mal_value_is_object(options) || mal_value_is_callable(options) || mal_value_is_array_object(options)) {
        mal_node_throw_invalid_arg_type(vm, "options", "of type object", options);
        return false;
    }
    if (!stream_get(vm, options, "signal", signal)) return false;
    if (mal_value_is_nil(*signal)) return true;
    if (mal_value_is_object(*signal) && !mal_value_is_callable(*signal)
        && mal_vm_has_property(vm, *signal, mal_intrinsic_static_string_key(vm, (const byte *) "aborted"))) {
        return true;
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_node_throw_invalid_arg_type(vm, "options.signal", "an instance of AbortSignal", *signal);
    }
    return false;
}

// `MathFloor(options[name])` when it is not nullish.
static bool op_floor_option(MalVm *vm, MalValue options, const char *name, MalValue *out) {
    MalValue value;
    if (mal_value_is_nil(options) || !stream_get(vm, options, name, &value)) return vm->completion.kind != MAL_COMPLETION_THROW;
    if (mal_value_is_nil(value)) return true;
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return false;
    *out = mal_value_from_f64(floor(number));
    return true;
}

/*
 * map()'s argument checks and options, for every stage built on it. The callback gets
 * `{ signal }` with a signal of its own that follows options.signal.
 */
static bool op_setup_map(MalVm *vm, MalNativeFunctionObject *op, MalValue fn, const char *fn_name, MalValue options) {
    MalValue roots[] = {mal_value_from_native_function_object(op), fn, options, mal_value_new_undefined(),
        mal_value_from_i32(1), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    if (!op_validate_function(vm, roots[1], fn_name) || !op_validate_options(vm, roots[2], &roots[3])) goto done;
    if (!op_floor_option(vm, roots[2], "concurrency", &roots[4])) goto done;
    if (mal_ops_is_number(roots[4])) roots[5] = mal_value_from_f64(mal_ops_number_as_f64(roots[4]) - 1);
    if (!op_floor_option(vm, roots[2], "highWaterMark", &roots[5])) goto done;
    f64 concurrency, high_water_mark;
    if (!mal_node_validate_integer(vm, roots[4], "options.concurrency", 1, 9007199254740991.0, &concurrency)
        || !mal_node_validate_integer(vm, roots[5], "options.highWaterMark", 0, 9007199254740991.0, &high_water_mark)) {
        goto done;
    }
    op_store(op, OP_FN, roots[1]);
    op_store(op, OP_CONCURRENCY, mal_value_from_f64(concurrency));
    op_store(op, OP_HIGH_WATER_MARK, mal_value_from_f64(high_water_mark + concurrency));
    roots[6] = mal_abort_signal_create_dependent(vm,
        mal_value_is_nil(roots[3]) || !mal_value_is_object(roots[3]) ? mal_value_new_null() : roots[3]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    op_store(op, OP_SIGNAL, roots[6]);
    roots[5] = mal_value_from_object(mal_intrinsic_new_object(vm));
    stream_set(vm, roots[5], "signal", roots[6]);
    op_store(op, OP_CALLBACK_OPTIONS, roots[5]);
    ok = true;
done:
    mal_gc_unroot(&root);
    return ok;
}

// toIntegerOrInfinity: Number(value), NaN as 0, never negative.
static bool op_count(MalVm *vm, MalValue value, f64 *out) {
    if (!mal_vm_to_number(vm, value, out)) return false;
    if (isnan(*out)) *out = 0;
    if (*out < 0) {
        mal_node_throw_out_of_range(vm, "number", ">= 0", mal_value_from_f64(*out));
        return false;
    }
    return true;
}

static MalValue op_reject_slot(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    stream_iter_settle(vm, pl_slot(callee, 0), true, pl_slot(callee, 1));
    return mal_value_new_undefined();
}

static MalValue op_abort_slot(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    stream_call_method(vm, pl_slot(callee, 0), "abort", nullptr, 0);
    return mal_value_new_undefined();
}

/*
 * reduce() with an aborted signal destroys the stream with an AbortError and rejects
 * with it once the stream has finished.
 */
static void op_reduce_aborted(MalVm *vm, MalValue stream, MalValue signal, MalValue promise) {
    MalValue roots[] = {stream, signal, promise, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!stream_get(vm, roots[1], "reason", &roots[3])) goto done;
    roots[3] = mal_node_abort_error(vm, roots[3]);
    roots[4] = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "error"));
    roots[5] = stream_function(vm, "", 0, op_noop);
    MalValue listen[] = {roots[4], roots[5]};
    MalCompletion completion = stream_call_method(vm, roots[0], "once", listen, 2);
    if (completion.kind != MAL_COMPLETION_THROW) completion = stream_call_method(vm, roots[0], "destroy", &roots[3], 1);
    if (completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = completion;
        goto done;
    }
    roots[4] = completion.value;
    MalValue slots[] = {roots[2], roots[3]};
    roots[5] = stream_slot_function(vm, "", 1, op_reject_slot, slots, 2);
    MalValue cleanup = mal_value_new_undefined();
    stream_finished_common(vm, roots[4], mal_value_new_undefined(), roots[5], &cleanup);
done:
    mal_gc_unroot(&root);
}

// reduce(): an AbortController whose signal the reducer gets, aborted with options.signal.
static bool op_setup_reduce(MalVm *vm, MalNativeFunctionObject *op, MalValue signal) {
    MalValue roots[] = {mal_value_from_native_function_object(op), signal, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    MalCompletion controller = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_ABORT_CONTROLLER_CONSTRUCTOR],
        nullptr, 0);
    if (controller.kind == MAL_COMPLETION_THROW) {
        vm->completion = controller;
        goto done;
    }
    roots[2] = controller.value;
    op_store(op, OP_CONTROLLER, roots[2]);
    if (!stream_get(vm, roots[2], "signal", &roots[3])) goto done;
    roots[4] = mal_value_from_object(mal_intrinsic_new_object(vm));
    stream_set(vm, roots[4], "signal", roots[3]);
    op_store(op, OP_CALLBACK_OPTIONS, roots[4]);
    if (mal_value_is_truthy(roots[1])) {
        roots[4] = mal_value_from_object(mal_intrinsic_new_object(vm));
        stream_set(vm, roots[4], "once", mal_value_new_boolean(true));
        roots[5] = stream_slot_function(vm, "", 0, op_abort_slot, &roots[2], 1);
        roots[3] = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "abort"));
        MalValue args[] = {roots[3], roots[5], roots[4]};
        MalValue listener;
        if (!stream_get(vm, roots[1], "addEventListener", &listener)) goto done;
        MalCompletion added = mal_vm_call_value(vm, listener, roots[1], args, 3);
        if (added.kind == MAL_COMPLETION_THROW) {
            vm->completion = added;
            goto done;
        }
    }
    ok = true;
done:
    mal_gc_unroot(&root);
    return ok;
}

// The operators, as stream.js installs them on Readable.prototype.
static MalValue op_method(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    if (!mal_value_is_undefined(nt)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal constructor", "ERR_ILLEGAL_CONSTRUCTOR");
        return mal_value_new_undefined();
    }
    OpOperator id = (OpOperator) mal_value_to_i32(pl_slot(callee, 0));
    MalValue arg0 = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue arg1 = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue arg2 = argc > 2 ? args[2] : mal_value_new_undefined();
    static const struct {
        OpKind kind;
        OpOutput output;
    } shapes[] = {
        [OP_DROP_METHOD] = {OP_DROP, OP_TO_STREAM}, [OP_FILTER_METHOD] = {OP_FILTER, OP_TO_STREAM},
        [OP_FLAT_MAP_METHOD] = {OP_FLAT_MAP, OP_TO_STREAM}, [OP_MAP_METHOD] = {OP_MAP, OP_TO_STREAM},
        [OP_TAKE_METHOD] = {OP_TAKE, OP_TO_STREAM}, [OP_EVERY_METHOD] = {OP_REJECT, OP_TO_EVERY},
        [OP_FOR_EACH_METHOD] = {OP_FOR_EACH, OP_TO_NOTHING}, [OP_REDUCE_METHOD] = {OP_EACH, OP_TO_REDUCE},
        [OP_TO_ARRAY_METHOD] = {OP_EACH, OP_TO_ARRAY}, [OP_SOME_METHOD] = {OP_FILTER, OP_TO_SOME},
        [OP_FIND_METHOD] = {OP_FILTER, OP_TO_FIND},
    };
    MalValue roots[] = {self, arg0, arg1, arg2, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[4] = op_new(vm, roots[0], shapes[id].kind, shapes[id].output);
    MalNativeFunctionObject *op = mal_value_to_native_function_object(roots[4]);
    bool promise = shapes[id].output != OP_TO_STREAM;
    MalValue result = mal_value_new_undefined();
    if (promise) {
        roots[5] = stream_new_promise(vm);
        op_store(op, OP_RESULT, roots[5]);
    }
    switch (id) {
        case OP_MAP_METHOD:
        case OP_FLAT_MAP_METHOD:
        case OP_FILTER_METHOD:
        case OP_FOR_EACH_METHOD:
        case OP_SOME_METHOD:
        case OP_EVERY_METHOD:
        case OP_FIND_METHOD:
            op_setup_map(vm, op, roots[1], "fn", roots[2]);
            break;
        case OP_DROP_METHOD:
        case OP_TAKE_METHOD: {
            f64 count;
            if (!op_validate_options(vm, roots[2], &roots[6]) || !op_count(vm, roots[1], &count)) break;
            op_store(op, OP_SIGNAL, roots[6]);
            op_store(op, OP_COUNT, mal_value_from_f64(count));
            break;
        }
        case OP_TO_ARRAY_METHOD:
            if (!op_validate_options(vm, roots[1], &roots[6])) break;
            op_store(op, OP_SIGNAL, roots[6]);
            op_store(op, OP_ACC, stream_new_array(vm));
            break;
        case OP_REDUCE_METHOD:
            if (!op_validate_function(vm, roots[1], "reducer") || !op_validate_options(vm, roots[3], &roots[6])) break;
            op_store(op, OP_FN, roots[1]);
            op_store(op, OP_SIGNAL, roots[6]);
            if (argc > 1) {
                op_store(op, OP_ACC, roots[2]);
                op_flag(op, OP_HAS_ACC, true);
            }
            if (op_aborted(vm, op)) {
                op_flag(op, OP_FINISHED, true);
                op_reduce_aborted(vm, roots[0], roots[6], roots[5]);
                break;
            }
            op_setup_reduce(vm, op, roots[6]);
            break;
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        if (!promise) goto done;
        stream_iter_settle(vm, roots[5], true, op_take_error(vm));
        result = roots[5];
        goto done;
    }
    if (!promise) {
        result = op_new_stream(vm, roots[4]);
    } else {
        result = roots[5];
        if (!op_has(op, OP_FINISHED)) {
            op_start(vm, op);
            op_run(vm, op);
        }
    }
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_compose(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee);
static MalValue stream_add_abort_signal(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee);

// readable.compose(stream, options): compose(this, stream), aborted with options.signal.
static MalValue stream_readable_compose(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) nt;
    MalValue roots[] = {self, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!op_validate_options(vm, roots[2], &roots[3])) goto done;
    roots[4] = stream_compose(vm, mal_value_new_undefined(), roots, 2, mal_value_new_undefined(), callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_truthy(roots[3])) goto done;
    MalValue signal_args[] = {roots[3], roots[4]};
    stream_add_abort_signal(vm, mal_value_new_undefined(), signal_args, 2, mal_value_new_undefined(), callee);
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[4];
}

static void stream_define_operators(MalVm *vm, MalObject *prototype, MalValue *scratch) {
    static const struct {
        const char *name;
        i32 length;
        OpOperator id;
    } operators[] = {
        {"drop", 1, OP_DROP_METHOD}, {"filter", 2, OP_FILTER_METHOD}, {"flatMap", 2, OP_FLAT_MAP_METHOD},
        {"map", 2, OP_MAP_METHOD}, {"take", 1, OP_TAKE_METHOD}, {"every", 1, OP_EVERY_METHOD},
        {"forEach", 2, OP_FOR_EACH_METHOD}, {"reduce", 3, OP_REDUCE_METHOD}, {"toArray", 1, OP_TO_ARRAY_METHOD},
        {"some", 1, OP_SOME_METHOD}, {"find", 2, OP_FIND_METHOD},
    };
    for (usize i = 0; i < countof(operators); i++) {
        MalValue slot = mal_value_from_i32((i32) operators[i].id);
        MalNativeFunctionObject *function = mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) operators[i].name), operators[i].length, op_method, &slot, 1);
        // Constructible, so that `new` reaches ERR_ILLEGAL_CONSTRUCTOR as in Node.
        mal_native_function_object_set_constructor(function);
        *scratch = mal_value_from_native_function_object(function);
        mal_intrinsic_define_data(vm, prototype, (const byte *) operators[i].name, *scratch, STREAM_METHOD);
    }
    // readable.js assigns compose, so unlike the operators it is enumerable.
    *scratch = stream_function(vm, "compose", 2, stream_readable_compose);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "compose", *scratch, STREAM_VISIBLE);
}

static f64 stream_default_high_water_mark(MalVm *vm, bool object_mode) {
    const struct MalNodeStreamCaches *caches = vm->node_stream_caches;
    if (caches != nullptr && (caches->default_high_water_mark_set & (1u << object_mode)) != 0) {
        return caches->default_high_water_marks[object_mode];
    }
    return object_mode ? 16 : 65536;
}

static MalValue stream_get_default_hwm(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    return mal_value_from_f64(stream_default_high_water_mark(vm, argc > 0 && mal_value_is_truthy(args[0])));
}

static MalValue stream_set_default_hwm(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    f64 value;
    if (!mal_node_validate_integer(vm, argc > 1 ? args[1] : mal_value_new_undefined(), "value", 0,
            9007199254740991.0, &value)) {
        return mal_value_new_undefined();
    }
    struct MalNodeStreamCaches *caches = stream_caches(vm);
    if (caches == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Out of memory");
        return mal_value_new_undefined();
    }
    bool object_mode = argc > 0 && mal_value_is_truthy(args[0]);
    caches->default_high_water_marks[object_mode] = value;
    caches->default_high_water_mark_set |= (u8) (1u << object_mode);
    return mal_value_new_undefined();
}

static bool stream_probe(MalVm *vm, MalValue object, const char *name, MalValue *out) {
    *out = mal_value_new_undefined();
    if (!mal_value_is_object(object)) return true;
    return stream_get(vm, object, name, out) && vm->completion.kind != MAL_COMPLETION_THROW;
}

static bool stream_is_node_stream(MalVm *vm, MalValue value) {
    if (!mal_value_is_object(value)) return false;
    MalValue state;
    if (stream_probe(vm, value, "_readableState", &state) && mal_value_is_object(state)) return true;
    if (stream_probe(vm, value, "_writableState", &state) && mal_value_is_object(state)) return true;
    MalValue on, method;
    return stream_probe(vm, value, "on", &on) && mal_value_is_callable(on)
        && ((stream_probe(vm, value, "write", &method) && mal_value_is_callable(method))
            || (stream_probe(vm, value, "pipe", &method) && mal_value_is_callable(method)));
}

static bool stream_flag(MalVm *vm, MalValue object, const char *name) {
    MalValue value;
    return stream_probe(vm, object, name, &value) && mal_value_is_truthy(value);
}

static bool stream_is_disturbed(MalVm *vm, MalValue value) {
    return stream_flag(vm, value, "readableDidRead") || stream_flag(vm, value, "readableAborted");
}

static i32 stream_destroyed_state(MalVm *vm, MalValue stream) {
    if (!stream_is_node_stream(vm, stream)) return -1;
    MalValue state;
    stream_probe(vm, stream, "_writableState", &state);
    if (!mal_value_is_object(state)) stream_probe(vm, stream, "_readableState", &state);
    return stream_flag(vm, stream, "destroyed") || stream_flag(vm, state, "destroyed");
}

typedef enum StreamPredicate {
    STREAM_IS_READABLE,
    STREAM_IS_WRITABLE,
    STREAM_IS_ERRORED,
    STREAM_IS_DESTROYED,
    STREAM_IS_DISTURBED,
} StreamPredicate;

static MalValue stream_predicate(MalVm *vm, MalValue stream, StreamPredicate predicate) {
    MalValue value, state;
    switch (predicate) {
        case STREAM_IS_READABLE:
            if (!stream_probe(vm, stream, "readable", &value) || !mal_value_is_boolean(value)) return mal_value_new_null();
            if (stream_destroyed_state(vm, stream) == 1) return mal_value_new_boolean(false);
            stream_probe(vm, stream, "_readableState", &state);
            return mal_value_new_boolean(mal_value_is_object(state) && mal_value_to_boolean(value)
                && !stream_flag(vm, state, "endEmitted"));
        case STREAM_IS_WRITABLE:
            if (!stream_probe(vm, stream, "writable", &value) || !mal_value_is_boolean(value)) return mal_value_new_null();
            if (stream_destroyed_state(vm, stream) == 1) return mal_value_new_boolean(false);
            stream_probe(vm, stream, "_writableState", &state);
            return mal_value_new_boolean(mal_value_is_object(state) && mal_value_to_boolean(value)
                && !stream_flag(vm, stream, "writableEnded") && !stream_flag(vm, state, "ended"));
        case STREAM_IS_ERRORED: {
            MalValue readable_state, writable_state;
            stream_probe(vm, stream, "_readableState", &readable_state);
            stream_probe(vm, stream, "_writableState", &writable_state);
            return mal_value_new_boolean(stream_flag(vm, stream, "readableErrored")
                || stream_flag(vm, stream, "writableErrored")
                || stream_flag(vm, readable_state, "errorEmitted") || stream_flag(vm, writable_state, "errorEmitted")
                || stream_flag(vm, readable_state, "errored") || stream_flag(vm, writable_state, "errored"));
        }
        case STREAM_IS_DESTROYED: {
            i32 destroyed = stream_destroyed_state(vm, stream);
            return destroyed < 0 ? mal_value_new_null() : mal_value_new_boolean(destroyed == 1);
        }
        case STREAM_IS_DISTURBED:
            return mal_value_new_boolean(stream_is_disturbed(vm, stream));
    }
    return mal_value_new_null();
}

#define STREAM_PREDICATE(name, predicate_kind) \
    static MalValue name(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) { \
        (void) self; (void) nt; (void) callee; \
        MalValue result = stream_predicate(vm, argc > 0 ? args[0] : mal_value_new_undefined(), predicate_kind); \
        return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result; \
    }

STREAM_PREDICATE(stream_is_readable_fn, STREAM_IS_READABLE)
STREAM_PREDICATE(stream_is_writable_fn, STREAM_IS_WRITABLE)
STREAM_PREDICATE(stream_is_errored_fn, STREAM_IS_ERRORED)
STREAM_PREDICATE(stream_is_destroyed_fn, STREAM_IS_DESTROYED)
STREAM_PREDICATE(stream_is_disturbed_fn, STREAM_IS_DISTURBED)

static MalValue stream_abort_error(MalVm *vm, MalValue signal);

static MalValue stream_destroy_fn(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[2] = {argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    if (!mal_value_is_object(roots[0]) || stream_destroyed_state(vm, roots[0]) == 1) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    // Node's destroyer aborts an unfinished stream when no error is given: one whose
    // readable side has not emitted 'end' or whose writable side has not ended.
    if (!mal_value_is_truthy(roots[1])
        && (mal_value_is_truthy(stream_predicate(vm, roots[0], STREAM_IS_READABLE))
            || mal_value_is_truthy(stream_predicate(vm, roots[0], STREAM_IS_WRITABLE)))) {
        roots[1] = stream_abort_error(vm, mal_value_new_undefined());
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (mal_node_http_is_server_request(roots[0])) {
        if (!mal_vm_set_property(vm, roots[0], mal_intrinsic_static_string_key(vm, (const byte *) "socket"),
                mal_value_new_null(), roots[0])) goto done;
    }
    stream_call_method(vm, roots[0], "destroy", &roots[1], 1);
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_abort_error(MalVm *vm, MalValue signal) {
    MalValue roots[2] = {signal, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalObject *error = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_PROTOTYPE]));
    roots[1] = mal_value_from_object(error);
    mal_intrinsic_define_data(vm, error, (const byte *) "message",
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "The operation was aborted")),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, error, (const byte *) "name",
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "AbortError")),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, error, (const byte *) "code",
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "ABORT_ERR")), STREAM_VISIBLE);
    MalValue reason;
    if (stream_probe(vm, roots[0], "reason", &reason)) {
        mal_intrinsic_define_data(vm, error, (const byte *) "cause", reason,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue stream_abort_listener(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[2] = {mal_native_function_object_get_slot(function, 0),
        mal_native_function_object_get_slot(function, 1)};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalValue error = stream_abort_error(vm, roots[1]);
    stream_call_method(vm, roots[0], "destroy", &error, 1);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_add_abort_signal(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[3] = {argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalValue aborted;
    if (!mal_value_is_object(roots[0]) || !stream_probe(vm, roots[0], "aborted", &aborted)
        || !mal_value_is_boolean(aborted)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_node_throw_invalid_arg_type(vm, "signal", "an instance of AbortSignal", roots[0]);
        }
        return mal_value_new_undefined();
    }
    if (!stream_is_node_stream(vm, roots[1])) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_node_throw_invalid_arg_type(vm, "stream",
                "an instance of ReadableStream, WritableStream, or Stream", roots[1]);
        }
        return mal_value_new_undefined();
    }
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    if (mal_value_to_boolean(aborted)) {
        MalValue error = stream_abort_error(vm, roots[0]);
        stream_call_method(vm, roots[1], "destroy", &error, 1);
    } else {
        MalValue slots[2] = {roots[1], roots[0]};
        roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "onAbort"), 0, stream_abort_listener, slots, 2));
        MalValue listen[2] = {mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "abort")), roots[2]};
        stream_call_method(vm, roots[0], "addEventListener", listen, 2);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[1];
}

static bool stream_state_accessor_leaf(
    const MalNativeFunctionObject *getter, MalValue receiver, MalValue *out) {
    const MalStreamStateObject *state = stream_state_native(receiver);
    *out = state == nullptr ? MAL_VALUE_UNDEFINED : stream_native_get(state, mal_value_to_i32(getter->slots[0]));
    return true;
}

/* The state prototypes' accessors. Slot 0 is the native field's accessor id. */
static MalValue stream_state_accessor_get(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) nt;
    MalValue result;
    stream_state_accessor_leaf(mal_value_to_native_function_object(callee), self, &result);
    return result;
}

static MalValue stream_state_accessor_set(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) nt;
    MalStreamStateObject *state = stream_state_native(self);
    if (state == nullptr) return mal_value_new_undefined();
    stream_native_set(state, mal_value_to_i32(mal_value_to_native_function_object(callee)->slots[0]),
        argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue stream_readable_state_constructor(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    StreamOptions options = {.value = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED};
    return stream_new_readable_state(vm, &options, argc > 2 && mal_value_is_truthy(args[2]), true);
}

static MalValue stream_writable_state_constructor(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    StreamOptions options = {.value = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED};
    return stream_new_writable_state(vm, &options, argc > 2 && mal_value_is_truthy(args[2]),
        argc > 1 ? args[1] : MAL_VALUE_UNDEFINED);
}

/*
 * Node's ReadableState/WritableState constructor and prototype, whose accessors read
 * the native flags. Like Node's bit-map descriptors they are neither enumerable nor
 * configurable.
 */
static void stream_install_state_prototype(
    MalVm *vm, MalValue owner, const char *name, MalNativeFunctionCallback constructor,
    const i32 *fields, usize field_count, MalIntrinsic slot) {
    MalValue roots[] = {owner, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[2] = stream_function(vm, name, 3, constructor);
    mal_native_function_object_set_constructor(mal_value_to_native_function_object(roots[2]));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "prototype", roots[1], 0);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) "constructor", roots[2], STREAM_METHOD);
    for (usize i = 0; i < field_count; i++) {
        i32 id = fields[i];
        const char *field = id < STREAM_FLAG_COUNT ? stream_flag_names[id] : stream_value_names[id - STREAM_VALUE_ERRORED];
        MalValue slots[] = {mal_value_from_i32(id)};
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_getter_leaf(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) field), stream_state_accessor_get, slots, 1, stream_state_accessor_leaf));
        roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) field), 1, stream_state_accessor_set, slots, 1));
        MalPropertyDesc accessor = {
            .flags = MAL_PROPERTY_ACCESSOR, .value = mal_value_new_undefined(),
            .getter = roots[3], .setter = roots[4],
        };
        mal_object_define_own(mal_value_to_object(roots[1]), stream_static_key(vm, field), &accessor);
    }
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) name, roots[2], STREAM_VISIBLE);
    vm->intrinsics[slot] = roots[1];
    mal_gc_unroot(&root);
}

static const struct {
    const char *name;
    // The state field it reads, by name and as a hot field, or STREAM_FIELD_COUNT where it has none.
    const char *state_field;
    StreamField field;
} stream_state_getters[] = {
    {"readableHighWaterMark", "highWaterMark", STREAM_FIELD_HIGH_WATER_MARK},
    {"readableEncoding", "encoding", STREAM_FIELD_COUNT},
    {"readableObjectMode", "objectMode", STREAM_FIELD_OBJECT_MODE},
    {"readableLength", "length", STREAM_FIELD_LENGTH},
    {"readableFlowing", "flowing", STREAM_FIELD_FLOWING},
    {"writableHighWaterMark", "highWaterMark", STREAM_FIELD_HIGH_WATER_MARK},
    {"writableObjectMode", "objectMode", STREAM_FIELD_OBJECT_MODE},
    {"writableLength", "length", STREAM_FIELD_LENGTH},
    {"writableCorked", "corked", STREAM_FIELD_CORKED},
};

/*
 * Node's `destroyed`, `readable` and `writable` accessors: Readable's and Writable's
 * read their own state, Duplex's `destroyed` needs both. The setters are Node's
 * deprecated compatibility writes into the states.
 */

static MalValue stream_state_destroyed_value(MalVm *vm, MalValue state) {
    MalStreamStateObject *native = stream_state_native(state);
    return native != nullptr ? mal_value_new_boolean(stream_native_flag(native, STREAM_FLAG_DESTROYED))
        : stream_own(vm, state, "destroyed");
}

static MalValue stream_destroyed_get(MalVm *vm, MalValue self, i32 sides) {
    StreamView view = stream_view(vm, self);
    MalValue readable = (sides & STREAM_SIDE_READABLE) != 0
        ? stream_view_get(vm, &view, STREAM_FIELD_READABLE_STATE) : MAL_VALUE_UNDEFINED;
    MalValue writable = (sides & STREAM_SIDE_WRITABLE) != 0
        ? stream_view_get(vm, &view, STREAM_FIELD_WRITABLE_STATE) : MAL_VALUE_UNDEFINED;
    if (sides == STREAM_SIDE_BOTH) {
        if (!mal_value_is_truthy(readable) || !mal_value_is_truthy(writable)) return mal_value_new_boolean(false);
        MalValue value = stream_state_destroyed_value(vm, readable);
        return mal_value_is_truthy(value) ? stream_state_destroyed_value(vm, writable) : value;
    }
    MalValue state = sides == STREAM_SIDE_READABLE ? readable : writable;
    return mal_value_is_truthy(state) ? stream_state_destroyed_value(vm, state) : mal_value_new_boolean(false);
}

static void stream_destroyed_set(MalVm *vm, MalValue self, i32 sides, MalValue value) {
    MalValue readable = (sides & STREAM_SIDE_READABLE) != 0 ? stream_own(vm, self, "_readableState") : MAL_VALUE_UNDEFINED;
    MalValue writable = (sides & STREAM_SIDE_WRITABLE) != 0 ? stream_own(vm, self, "_writableState") : MAL_VALUE_UNDEFINED;
    if (sides == STREAM_SIDE_BOTH && (!mal_value_is_truthy(readable) || !mal_value_is_truthy(writable))) return;
    if (mal_value_is_truthy(readable)) stream_set(vm, readable, "destroyed", value);
    if (mal_value_is_truthy(writable)) stream_set(vm, writable, "destroyed", value);
}

#define STREAM_DESTROYED_ACCESSORS(name, sides)                                                              \
    static MalValue name##_get(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,        \
        MalValue callee) {                                                                                   \
        (void) args; (void) argc; (void) nt; (void) callee;                                                  \
        return stream_destroyed_get(vm, self, sides);                                                        \
    }                                                                                                        \
    static MalValue name##_set(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,        \
        MalValue callee) {                                                                                   \
        (void) nt; (void) callee;                                                                            \
        stream_destroyed_set(vm, self, sides, argc > 0 ? args[0] : mal_value_new_undefined());               \
        return mal_value_new_undefined();                                                                    \
    }
STREAM_DESTROYED_ACCESSORS(stream_readable_destroyed, STREAM_SIDE_READABLE)
STREAM_DESTROYED_ACCESSORS(stream_writable_destroyed, STREAM_SIDE_WRITABLE)
STREAM_DESTROYED_ACCESSORS(stream_duplex_destroyed, STREAM_SIDE_BOTH)
#undef STREAM_DESTROYED_ACCESSORS

static void stream_side_open_set(MalVm *vm, MalValue self, bool writable, MalValue value) {
    MalValue state = stream_own(vm, self, writable ? "_writableState" : "_readableState");
    if (mal_value_is_truthy(state)) stream_state_put(vm, state, STREAM_FLAG_MAL_SIDE_CLOSED, !mal_value_is_truthy(value));
}

#define STREAM_SIDE_ACCESSORS(name, writable)                                                                \
    static MalValue name##_get(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,        \
        MalValue callee) {                                                                                   \
        (void) args; (void) argc; (void) nt; (void) callee;                                                  \
        return mal_value_new_boolean(                                                                        \
            mal_value_is_object(stream_own(vm, self, writable ? "_writableState" : "_readableState"))        \
            && stream_side_open(vm, self, writable));                                                        \
    }                                                                                                        \
    static MalValue name##_set(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,        \
        MalValue callee) {                                                                                   \
        (void) nt; (void) callee;                                                                            \
        stream_side_open_set(vm, self, writable, argc > 0 ? args[0] : mal_value_new_undefined());           \
        return mal_value_new_undefined();                                                                    \
    }
STREAM_SIDE_ACCESSORS(stream_readable_open, false)
STREAM_SIDE_ACCESSORS(stream_writable_open, true)
#undef STREAM_SIDE_ACCESSORS

static MalStreamStateObject *stream_leaf_side(MalValue receiver, MalValue key) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT)) return nullptr;
    const MalObject *stream = mal_value_to_object(receiver);
    u32 slot = 1;
    if (!mal_shape_slot_holds_data_key(stream->shape, slot, key)) {
        slot = 2;
        if (!mal_shape_slot_holds_data_key(stream->shape, slot, key)) return nullptr;
    }
    return stream_state_native(mal_object_field_load_shaped(stream, stream->shape->props[slot].slot));
}

static bool stream_side_open_leaf(
    const MalNativeFunctionObject *getter, MalValue receiver, MalValue *out) {
    const MalStreamStateObject *state = stream_leaf_side(receiver, getter->slots[0]);
    if (state == nullptr) return false;
    *out = mal_value_new_boolean(stream_native_side_open(state, mal_value_to_boolean(getter->slots[1])));
    return true;
}

static void stream_define_side_accessor(MalVm *vm, MalValue prototype, const char *name,
    MalNativeFunctionCallback getter, MalNativeFunctionCallback setter) {
    char getter_name[32];
    char setter_name[32];
    snprintf(getter_name, sizeof(getter_name), "get %s", name);
    snprintf(setter_name, sizeof(setter_name), "set %s", name);
    // Node defines these with bare accessors: neither enumerable nor configurable.
    MalKey key = stream_static_key(vm, name);
    if (getter != stream_readable_open_get && getter != stream_writable_open_get) {
        mal_intrinsic_define_accessor_n(vm, mal_value_to_object(prototype), key,
            (const byte *) getter_name, 0, getter, (const byte *) setter_name, 1, setter, 0);
        return;
    }
    bool writable = getter == stream_writable_open_get;
    MalObject *function_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalValue slots[] = {stream_static_key(vm, writable ? "_writableState" : "_readableState").value,
        mal_value_new_boolean(writable)};
    MalPropertyDesc accessor = {
        .flags = MAL_PROPERTY_ACCESSOR, .value = MAL_VALUE_UNDEFINED,
        .getter = mal_value_from_native_function_object(mal_native_function_object_new_getter_leaf(
            &vm->heap, function_proto, mal_intrinsic_ascii(vm, (const byte *) getter_name), getter,
            slots, countof(slots), stream_side_open_leaf)),
        .setter = stream_function(vm, setter_name, 1, setter),
    };
    mal_object_define_own(mal_value_to_object(prototype), key, &accessor);
}

/* Slot 0 indexes stream_state_getters, whose prefix picks the state. */
static MalValue stream_state_getter(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    i32 index = mal_value_to_i32(mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    StreamView stream = stream_view(vm, self);
    MalValue state = stream_state_getters[index].name[0] == 'w'
        ? stream_view_get(vm, &stream, STREAM_FIELD_WRITABLE_STATE)
        : stream_view_get(vm, &stream, STREAM_FIELD_READABLE_STATE);
    if (!mal_value_is_object(state)) return mal_value_new_undefined();
    StreamView view = stream_view(vm, state);
    // Each case passes its field as a constant, so the view's accessors fold to that field's storage.
    switch (stream_state_getters[index].field) {
        case STREAM_FIELD_HIGH_WATER_MARK: return stream_view_get(vm, &view, STREAM_FIELD_HIGH_WATER_MARK);
        case STREAM_FIELD_OBJECT_MODE: return stream_view_get(vm, &view, STREAM_FIELD_OBJECT_MODE);
        case STREAM_FIELD_LENGTH: return stream_view_get(vm, &view, STREAM_FIELD_LENGTH);
        case STREAM_FIELD_FLOWING: return stream_view_get(vm, &view, STREAM_FIELD_FLOWING);
        case STREAM_FIELD_CORKED: return stream_view_get(vm, &view, STREAM_FIELD_CORKED);
        default: return stream_own(vm, state, stream_state_getters[index].state_field);
    }
}

static bool stream_high_water_mark_leaf(
    const MalNativeFunctionObject *getter, MalValue receiver, MalValue *out
) {
    MalStreamStateObject *state = stream_leaf_side(receiver, getter->slots[1]);
    if (state == nullptr) return false;
    const MalValue *data = stream_state_data(state);
    if (data == nullptr) return false;
    static_assert(STREAM_READABLE_DATA_HIGH_WATER_MARK == 0 && STREAM_WRITABLE_DATA_HIGH_WATER_MARK == 0);
    *out = data[0];
    return true;
}

// duplexPair side hooks; slot 0 is a two-element array holding both sides, slot 1 this side's index.
static MalValue stream_pair_other(MalNativeFunctionObject *function) {
    MalValue sides = mal_native_function_object_get_slot(function, 0);
    i32 index = mal_value_to_i32(mal_native_function_object_get_slot(function, 1));
    return stream_array_at(mal_value_to_array_object(sides), (u32) (1 - index));
}

static MalValue stream_pair_write(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[3] = {stream_pair_other(mal_value_to_native_function_object(callee)),
        argc > 0 ? args[0] : mal_value_new_undefined(), argc > 2 ? args[2] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    stream_call_method(vm, roots[0], "push", &roots[1], 1);
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_callable(roots[2])) {
        mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), nullptr, 0);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_pair_final(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[3] = {stream_pair_other(mal_value_to_native_function_object(callee)),
        mal_value_new_null(), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    stream_call_method(vm, roots[0], "push", &roots[1], 1);
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_callable(roots[2])) {
        mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), nullptr, 0);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_pair_read(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_undefined();
}

static MalValue stream_duplex_pair(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[4] = {stream_new_array(vm), mal_value_new_undefined(), mal_value_new_undefined(),
        argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 4);
    static const struct { const char *name; i32 length; MalNativeFunctionCallback callback; } hooks[] = {
        {"write", 3, stream_pair_write}, {"final", 1, stream_pair_final}, {"read", 1, stream_pair_read},
    };
    for (i32 side = 0; side < 2 && vm->completion.kind != MAL_COMPLETION_THROW; side++) {
        roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
        if (mal_value_is_object(roots[3])) {
            MalPropertyIter iter;
            MalKey key;
            MalPropertyDesc desc;
            mal_property_iter_init(&iter, mal_value_to_object(roots[3]), MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER);
            while (mal_property_iter_next(&iter, &key, &desc)) {
                if ((desc.flags & MAL_PROPERTY_ACCESSOR) == 0) mal_object_set(mal_value_to_object(roots[1]), key, desc.value);
            }
        }
        for (usize i = 0; i < countof(hooks); i++) {
            MalValue slots[2] = {roots[0], mal_value_from_i32(side)};
            roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) hooks[i].name), hooks[i].length, hooks[i].callback, slots, 2));
            stream_set(vm, roots[1], hooks[i].name, roots[2]);
        }
        MalCompletion duplex = mal_vm_construct_value(
            vm, vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_CONSTRUCTOR], &roots[1], 1);
        if (duplex.kind == MAL_COMPLETION_THROW) break;
        mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index((u32) side), duplex.value);
    }
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[0];
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_slot_function(MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback,
    const MalValue *slots, i32 count) {
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback, slots, count));
}

static MalValue stream_slot(MalValue callee, i32 index) {
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), index);
}

// Readable.toWeb listeners and source hooks; slot 0 is the Node readable.
static MalValue stream_to_web_data(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[3] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    roots[2] = stream_own(vm, roots[0], "_malWebController");
    MalValue state = stream_own(vm, roots[0], "_readableState");
    if (mal_value_is_typed_array_object(roots[1]) && !stream_truthy_own(vm, state, "objectMode")) {
        MalBufferSourceSpan source = {0};
        u32 length = mal_buffer_source_span(roots[1], &source) == MAL_BUFFER_SOURCE_SPAN_OK
            ? (u32) source.length : 0;
        // The byte copy initializes the entire store before enqueue can expose it.
        MalValue copy = mal_byte_array_allocate(vm,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
            length, false, false);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (length > 0) {
            mal_buffer_source_span_read(&source, 0,
                mal_value_to_typed_array_object(copy)->buffer->data, length);
        }
        roots[1] = copy;
    }
    stream_call_method(vm, roots[2], "enqueue", &roots[1], 1);
    MalValue desired;
    if (vm->completion.kind != MAL_COMPLETION_THROW && stream_get(vm, roots[2], "desiredSize", &desired)
        && mal_ops_is_number(desired) && mal_ops_number_as_f64(desired) <= 0) {
        stream_call_method(vm, roots[0], "pause", nullptr, 0);
    }
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_to_web_end(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[2] = {stream_own(vm, stream_slot(callee, 0), "_malWebController"),
        argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    bool error = mal_value_to_i32(stream_slot(callee, 1)) == 1;
    if (error) stream_call_method(vm, roots[0], "error", &roots[1], 1);
    else stream_call_method(vm, roots[0], "close", nullptr, 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) vm->completion = (MalCompletion) {MAL_COMPLETION_NORMAL, MAL_VALUE_UNDEFINED};
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_to_web_start(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    stream_set(vm, stream_slot(callee, 0), "_malWebController", argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue stream_to_web_pull(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    stream_call_method(vm, stream_slot(callee, 0), "resume", nullptr, 0);
    return mal_value_new_undefined();
}

static MalValue stream_to_web_cancel(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue destroy_args[] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined()};
    return stream_destroy_fn(vm, mal_value_new_undefined(), destroy_args, countof(destroy_args),
        mal_value_new_undefined(), mal_value_new_undefined());
}

static MalValue stream_readable_to_web(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[5] = {argc > 0 ? args[0] : mal_value_new_undefined(), MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 5);
    MalValue result = mal_value_new_undefined();
    MalValue state = stream_own(vm, roots[0], "_readableState");
    if (!mal_value_is_object(state)) {
        mal_node_throw_invalid_arg_type(vm, "streamReadable", "an instance of Readable", roots[0]);
        goto done;
    }
    bool object_mode = stream_truthy_own(vm, state, "objectMode");
    MalValue hwm = stream_own(vm, state, "highWaterMark");
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    static const struct { const char *name; i32 length; MalNativeFunctionCallback callback; } hooks[] = {
        {"start", 1, stream_to_web_start}, {"pull", 1, stream_to_web_pull}, {"cancel", 1, stream_to_web_cancel},
    };
    for (usize i = 0; i < countof(hooks); i++) {
        roots[2] = stream_slot_function(vm, hooks[i].name, hooks[i].length, hooks[i].callback, &roots[0], 1);
        stream_set(vm, roots[1], hooks[i].name, roots[2]);
    }
    roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
    stream_set(vm, roots[3], "highWaterMark", mal_ops_is_number(hwm) ? hwm : mal_value_from_i32(object_mode ? 16 : 65536));
    if (!object_mode) {
        MalValue strategy_args = roots[3];
        MalCompletion strategy = mal_vm_construct_value(vm,
            vm->intrinsics[MAL_INTRINSIC_BYTE_LENGTH_QUEUING_STRATEGY_CONSTRUCTOR], &strategy_args, 1);
        if (strategy.kind == MAL_COMPLETION_THROW) goto done;
        roots[3] = strategy.value;
    }
    MalValue construct_args[2] = {roots[1], roots[3]};
    MalCompletion readable = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_READABLE_STREAM_CONSTRUCTOR],
        construct_args, 2);
    if (readable.kind == MAL_COMPLETION_THROW) goto done;
    roots[4] = readable.value;
    static const char *const events[] = {"data", "end", "error"};
    for (i32 i = 0; i < 3 && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
        MalValue slots[2] = {roots[0], mal_value_from_i32(i == 2 ? 1 : 0)};
        roots[2] = i == 0 ? stream_slot_function(vm, "onData", 1, stream_to_web_data, slots, 1)
            : stream_slot_function(vm, "onFinished", 1, stream_to_web_end, slots, 2);
        MalValue listen[2] = {mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) events[i])), roots[2]};
        stream_call_method(vm, roots[0], "on", listen, 2);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) result = roots[4];
done:
    mal_gc_unroot(&root);
    return result;
}

// Readable.fromWeb read hook and reader reactions; slot 0 is the Node readable, slot 1 the web reader.
static MalValue stream_from_web_settled(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[3] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(), MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    if (mal_value_to_i32(stream_slot(callee, 1)) == 1) {
        stream_call_method(vm, roots[0], "destroy", &roots[1], 1);
    } else {
        MalValue done = mal_value_new_undefined();
        stream_get(vm, roots[1], "done", &done);
        if (mal_value_is_truthy(done)) {
            roots[2] = mal_value_new_null();
        } else {
            stream_get(vm, roots[1], "value", &roots[2]);
        }
        stream_call_method(vm, roots[0], "push", &roots[2], 1);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_from_web_read(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue roots[4] = {stream_own(vm, stream_slot(callee, 0), "_malWebReadable"), stream_slot(callee, 0),
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 4);
    MalCompletion read = stream_call_method(vm, roots[1], "read", nullptr, 0);
    if (read.kind != MAL_COMPLETION_THROW) {
        roots[2] = read.value;
        MalValue handlers[2];
        MalValue fulfilled_slots[2] = {roots[0], mal_value_from_i32(0)};
        MalValue rejected_slots[2] = {roots[0], mal_value_from_i32(1)};
        handlers[0] = stream_slot_function(vm, "", 1, stream_from_web_settled, fulfilled_slots, 2);
        roots[3] = handlers[0];
        handlers[1] = stream_slot_function(vm, "", 1, stream_from_web_settled, rejected_slots, 2);
        MalRootSpan handler_root;
        mal_gc_root(&handler_root, handlers, 2);
        stream_call_method(vm, roots[2], "then", handlers, 2);
        mal_gc_unroot(&handler_root);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_readable_from_web(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[5] = {argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined(),
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 5);
    MalValue result = mal_value_new_undefined();
    if (!stream_is_web_readable(roots[0])) {
        mal_node_throw_invalid_arg_type(vm, "readableStream", "an instance of ReadableStream", roots[0]);
        goto done;
    }
    MalCompletion reader = stream_call_method(vm, roots[0], "getReader", nullptr, 0);
    if (reader.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = reader.value;
    roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
    static const char *const names[] = {"highWaterMark", "encoding", "objectMode", "signal"};
    for (usize i = 0; i < countof(names); i++) {
        MalValue option = stream_option(vm, roots[1], names[i]);
        if (!mal_value_is_undefined(option)) stream_set(vm, roots[3], names[i], option);
    }
    roots[4] = stream_slot_function(vm, "read", 0, stream_from_web_read, &roots[2], 1);
    stream_set(vm, roots[3], "read", roots[4]);
    MalCompletion readable = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_CONSTRUCTOR],
        &roots[3], 1);
    if (readable.kind == MAL_COMPLETION_THROW) goto done;
    stream_set(vm, roots[2], "_malWebReadable", readable.value);
    result = readable.value;
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_new_promise(MalVm *vm) {
    return mal_value_from_object((MalObject *) mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
}

// Settles slot 0's promise: slot 1 is 0 to fulfill, 1 to reject with the first argument.
static MalValue stream_settle_slot(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalPromiseObject *promise = mal_value_to_promise_object(stream_slot(callee, 0));
    if (promise->state != MAL_PROMISE_PENDING) return mal_value_new_undefined();
    if (mal_value_to_i32(stream_slot(callee, 1)) == 1) {
        mal_promise_reject(vm, promise, argc > 0 ? args[0] : mal_value_new_undefined());
    } else {
        mal_promise_fulfill(vm, promise, mal_value_new_undefined());
    }
    return mal_value_new_undefined();
}

static void stream_once_settle(MalVm *vm, MalValue emitter, const char *event, MalValue promise, bool reject) {
    MalValue slots[2] = {promise, mal_value_from_i32(reject ? 1 : 0)};
    MalValue listen[2] = {mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) event)), MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, listen, 2);
    listen[1] = stream_slot_function(vm, "", 1, stream_settle_slot, slots, 2);
    stream_call_method(vm, emitter, "once", listen, 2);
    mal_gc_unroot(&root);
}

static MalValue stream_writable_web_write(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[3] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(), MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    MalValue result = mal_value_new_undefined();
    MalCompletion written = stream_call_method(vm, roots[0], "write", &roots[1], 1);
    if (written.kind != MAL_COMPLETION_THROW && mal_value_is_boolean(written.value)
        && !mal_value_to_boolean(written.value)) {
        roots[2] = stream_new_promise(vm);
        stream_once_settle(vm, roots[0], "drain", roots[2], false);
        stream_once_settle(vm, roots[0], "error", roots[2], true);
        result = roots[2];
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_writable_web_close(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue roots[2] = {stream_slot(callee, 0), stream_new_promise(vm)};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    stream_once_settle(vm, roots[0], "finish", roots[1], false);
    stream_once_settle(vm, roots[0], "error", roots[1], true);
    stream_call_method(vm, roots[0], "end", nullptr, 0);
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[1];
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_writable_web_abort(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue reason = argc > 0 ? args[0] : mal_value_new_undefined();
    stream_call_method(vm, stream_slot(callee, 0), "destroy", &reason, 1);
    return mal_value_new_undefined();
}

static MalValue stream_writable_to_web(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[4] = {argc > 0 ? args[0] : mal_value_new_undefined(), MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 4);
    MalValue result = mal_value_new_undefined();
    if (!mal_value_is_object(stream_own(vm, roots[0], "_writableState"))) {
        mal_node_throw_invalid_arg_type(vm, "streamWritable", "an instance of Writable", roots[0]);
        goto done;
    }
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    static const struct { const char *name; i32 length; MalNativeFunctionCallback callback; } hooks[] = {
        {"write", 1, stream_writable_web_write}, {"close", 0, stream_writable_web_close},
        {"abort", 1, stream_writable_web_abort},
    };
    for (usize i = 0; i < countof(hooks); i++) {
        roots[2] = stream_slot_function(vm, hooks[i].name, hooks[i].length, hooks[i].callback, &roots[0], 1);
        stream_set(vm, roots[1], hooks[i].name, roots[2]);
    }
    MalCompletion writable = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_WRITABLE_STREAM_CONSTRUCTOR],
        &roots[1], 1);
    if (writable.kind != MAL_COMPLETION_THROW) result = writable.value;
done:
    mal_gc_unroot(&root);
    return result;
}

// Writable.fromWeb hooks; slot 0 is the web writer. The Node callback settles after the web write.
static MalValue stream_callback_settled(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue callback = stream_slot(callee, 0);
    MalValue error = mal_value_to_i32(stream_slot(callee, 1)) == 1 && argc > 0 ? args[0] : mal_value_new_null();
    if (mal_value_is_callable(callback)) mal_vm_call_value(vm, callback, mal_value_new_undefined(), &error, 1);
    return mal_value_new_undefined();
}

static void stream_then_callback(MalVm *vm, MalValue promise, MalValue callback) {
    MalValue roots[3] = {promise, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    MalValue fulfilled[2] = {callback, mal_value_from_i32(0)};
    MalValue rejected[2] = {callback, mal_value_from_i32(1)};
    roots[1] = stream_slot_function(vm, "", 1, stream_callback_settled, fulfilled, 2);
    roots[2] = stream_slot_function(vm, "", 1, stream_callback_settled, rejected, 2);
    stream_call_method(vm, roots[0], "then", roots + 1, 2);
    mal_gc_unroot(&root);
}

static MalValue stream_web_writer_write(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[3] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 2 ? args[2] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    MalCompletion written = stream_call_method(vm, roots[0], "write", &roots[1], 1);
    if (written.kind != MAL_COMPLETION_THROW) stream_then_callback(vm, written.value, roots[2]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_web_writer_final(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[2] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalCompletion closed = stream_call_method(vm, roots[0], "close", nullptr, 0);
    if (closed.kind != MAL_COMPLETION_THROW) stream_then_callback(vm, closed.value, roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_writable_from_web(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[4] = {argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined(),
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 4);
    MalValue result = mal_value_new_undefined();
    if (!mal_writable_stream_is_stream(roots[0])) {
        mal_node_throw_invalid_arg_type(vm, "writableStream", "an instance of WritableStream", roots[0]);
        goto done;
    }
    MalCompletion writer = stream_call_method(vm, roots[0], "getWriter", nullptr, 0);
    if (writer.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = writer.value;
    roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
    static const char *const names[] = {"highWaterMark", "decodeStrings", "objectMode", "signal"};
    for (usize i = 0; i < countof(names); i++) {
        MalValue option = stream_option(vm, roots[1], names[i]);
        if (!mal_value_is_undefined(option)) stream_set(vm, roots[3], names[i], option);
    }
    MalValue hook = stream_slot_function(vm, "write", 3, stream_web_writer_write, &roots[2], 1);
    stream_set(vm, roots[3], "write", hook);
    hook = stream_slot_function(vm, "final", 1, stream_web_writer_final, &roots[2], 1);
    stream_set(vm, roots[3], "final", hook);
    MalCompletion writable = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_WRITABLE_CONSTRUCTOR],
        &roots[3], 1);
    if (writable.kind != MAL_COMPLETION_THROW) result = writable.value;
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_duplex_to_web(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    MalValue roots[3] = {argc > 0 ? args[0] : mal_value_new_undefined(), MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    MalValue result = mal_value_new_undefined();
    roots[1] = stream_readable_to_web(vm, self, roots, 1, nt, callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = stream_writable_to_web(vm, self, roots, 1, nt, callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalObject *pair = mal_intrinsic_new_object(vm);
    result = mal_value_from_object(pair);
    mal_intrinsic_define_data(vm, pair, (const byte *) "writable", roots[2], STREAM_VISIBLE);
    mal_intrinsic_define_data(vm, pair, (const byte *) "readable", roots[1], STREAM_VISIBLE);
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue stream_duplex_from_web(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[6] = {argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined(),
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalValue readable = stream_option(vm, roots[0], "readable");
    roots[4] = readable;
    MalValue writable = stream_option(vm, roots[0], "writable");
    roots[5] = writable;
    if (!stream_is_web_readable(roots[4]) || !mal_writable_stream_is_stream(roots[5])) {
        mal_node_throw_invalid_arg_type(vm, "pair", "an object with readable and writable web streams", roots[0]);
        goto done;
    }
    MalCompletion reader = stream_call_method(vm, roots[4], "getReader", nullptr, 0);
    if (reader.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = reader.value;
    MalCompletion writer = stream_call_method(vm, roots[5], "getWriter", nullptr, 0);
    if (writer.kind == MAL_COMPLETION_THROW) goto done;
    roots[3] = writer.value;
    MalValue options = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[4] = options;
    static const char *const names[] = {"allowHalfOpen", "decodeStrings", "encoding", "highWaterMark",
        "objectMode", "signal"};
    for (usize i = 0; i < countof(names); i++) {
        MalValue option = stream_option(vm, roots[1], names[i]);
        if (!mal_value_is_undefined(option)) stream_set(vm, roots[4], names[i], option);
    }
    MalValue hook = stream_slot_function(vm, "read", 0, stream_from_web_read, &roots[2], 1);
    stream_set(vm, roots[4], "read", hook);
    hook = stream_slot_function(vm, "write", 3, stream_web_writer_write, &roots[3], 1);
    stream_set(vm, roots[4], "write", hook);
    hook = stream_slot_function(vm, "final", 1, stream_web_writer_final, &roots[3], 1);
    stream_set(vm, roots[4], "final", hook);
    MalCompletion duplex = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_CONSTRUCTOR],
        &roots[4], 1);
    if (duplex.kind == MAL_COMPLETION_THROW) goto done;
    stream_set(vm, roots[2], "_malWebReadable", duplex.value);
    result = duplex.value;
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue df_from_web(MalVm *vm, MalNativeFunctionCallback converter, MalValue body) {
    return converter(vm, mal_value_new_undefined(), &body, 1, mal_value_new_undefined(), mal_value_new_undefined());
}

static bool stream_predicate_true(MalVm *vm, MalValue value, StreamPredicate kind) {
    return mal_value_is_truthy(stream_predicate(vm, value, kind));
}

static MalValue stream_compose_take(MalVm *vm, MalValue state, const char *name) {
    MalValue value = stream_own(vm, state, name);
    stream_set(vm, state, name, mal_value_new_null());
    return value;
}

static void stream_compose_call(MalVm *vm, MalValue callback, const MalValue *args, i32 argc) {
    MalValue roots[] = {callback, argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_vm_call_value(vm, roots[0], mal_value_new_undefined(), roots + 1, argc);
    mal_gc_unroot(&root);
}

static MalValue stream_compose_onfinished(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = stream_compose_take(vm, roots[0], "onclose");
    if (mal_value_is_truthy(roots[2])) {
        stream_compose_call(vm, roots[2], &roots[1], 1);
    } else if (mal_value_is_truthy(roots[1])) {
        stream_call_method(vm, stream_own(vm, roots[0], "d"), "destroy", &roots[1], 1);
    } else if (stream_truthy_own(vm, roots[0], "webSink") && mal_value_is_callable(stream_own(vm, roots[0], "onfinish"))) {
        roots[2] = stream_compose_take(vm, roots[0], "onfinish");
        stream_compose_call(vm, roots[2], nullptr, 0);
    } else if (!mal_value_is_truthy(stream_own(vm, roots[0], "readable"))
        && !mal_value_is_truthy(stream_own(vm, roots[0], "writable"))) {
        stream_call_method(vm, stream_own(vm, roots[0], "d"), "destroy", nullptr, 0);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_compose_write(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), argc > 2 ? args[2] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion written = stream_call_method(vm, stream_own(vm, roots[0], "head"), "write", roots + 1, 2);
    if (written.kind != MAL_COMPLETION_THROW) {
        if (mal_value_is_truthy(written.value)) stream_compose_call(vm, roots[3], nullptr, 0);
        else stream_set(vm, roots[0], "ondrain", roots[3]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_compose_final(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion ended = stream_call_method(vm, stream_own(vm, roots[0], "head"), "end", nullptr, 0);
    if (ended.kind != MAL_COMPLETION_THROW) stream_set(vm, roots[0], "onfinish", roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Slot 1 selects the continuation to run once and clear: 0 for ondrain, 1 for onfinish. */
static MalValue stream_compose_continue(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue roots[] = {stream_slot(callee, 0), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    const char *field = mal_value_to_i32(stream_slot(callee, 1)) == 0 ? "ondrain" : "onfinish";
    if (mal_value_is_truthy(stream_own(vm, roots[0], field))) {
        roots[1] = stream_compose_take(vm, roots[0], field);
        stream_compose_call(vm, roots[1], nullptr, 0);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_compose_read(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    stream_call_method(vm, stream_own(vm, stream_slot(callee, 0), "tail"), "resume", nullptr, 0);
    return mal_value_new_undefined();
}

static MalValue stream_compose_data(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion pushed = stream_call_method(vm, stream_own(vm, roots[0], "d"), "push", &roots[1], 1);
    if (pushed.kind != MAL_COMPLETION_THROW && !mal_value_is_truthy(pushed.value)) {
        stream_call_method(vm, stream_own(vm, roots[0], "tail"), "pause", nullptr, 0);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue stream_compose_end(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue end = mal_value_new_null();
    stream_call_method(vm, stream_own(vm, stream_slot(callee, 0), "d"), "push", &end, 1);
    return mal_value_new_undefined();
}

static MalValue stream_compose_destroy(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {stream_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool closed = mal_value_is_null(stream_own(vm, roots[0], "onclose"));
    if (!mal_value_is_truthy(roots[1]) && !closed) roots[1] = stream_abort_error(vm, mal_value_new_undefined());
    stream_set(vm, roots[0], "ondrain", mal_value_new_null());
    stream_set(vm, roots[0], "onfinish", mal_value_new_null());
    MalValue tail = stream_own(vm, roots[0], "pipelineTail");
    if (stream_is_node_stream(vm, tail)) stream_call_method(vm, tail, "destroy", &roots[1], 1);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        if (closed) stream_compose_call(vm, roots[2], &roots[1], 1);
        else stream_set(vm, roots[0], "onclose", roots[2]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool stream_compose_listen(MalVm *vm, MalValue target, const char *event, MalValue listener) {
    MalValue roots[] = {target, mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) event)), listener};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion added = stream_call_method(vm, roots[0], "on", roots + 1, 2);
    mal_gc_unroot(&root);
    return added.kind != MAL_COMPLETION_THROW;
}

static MalValue stream_compose_adapter_error(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue duplex = stream_own(vm, pl_slot(callee, 0), "d");
    return stream_call_method(vm, duplex, "destroy", args, argc).value;
}

static MalValue stream_compose_web_side(MalVm *vm, MalValue state, MalValue transform, const char *side,
    MalNativeFunctionCallback converter) {
    MalValue roots[] = {state, transform, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (stream_get(vm, transform, side, &roots[2])) {
        roots[2] = df_from_web(vm, converter, roots[2]);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            roots[3] = stream_slot_function(vm, "", 1, stream_compose_adapter_error, &roots[0], 1);
            stream_compose_listen(vm, roots[2], "error", roots[3]);
        }
    }
    mal_gc_unroot(&root);
    return roots[2];
}

static void stream_compose_invalid(MalVm *vm, i32 index, MalValue value, const char *reason) {
    char name[32];
    snprintf(name, sizeof name, "streams[%d]", index);
    char received[256];
    if (stream_is_web_readable(value)) {
        MalReadableStreamObject *stream = mal_value_to_readable_stream_object(value);
        const char *state = stream->as.stream.state == MAL_READABLE_STREAM_CLOSED ? "closed"
            : stream->as.stream.state == MAL_READABLE_STREAM_ERRORED ? "errored" : "readable";
        snprintf(received, sizeof received, "ReadableStream { locked: %s, state: '%s', supportsBYOB: %s }",
            mal_readable_stream_is_locked(value) ? "true" : "false", state, stream->as.stream.byte_stream ? "true" : "false");
    } else if (mal_writable_stream_is_stream(value)) {
        MalReadableStreamState status = mal_value_to_readable_stream_object(value)->as.writable_stream.state;
        const char *state = status == MAL_READABLE_STREAM_CLOSED ? "closed"
            : status == MAL_READABLE_STREAM_ERRORED ? "errored"
            : status == MAL_WRITABLE_STREAM_ERRORING ? "erroring" : "writable";
        snprintf(received, sizeof received, "WritableStream { locked: %s, state: '%s' }",
            mal_writable_stream_is_locked(value) ? "true" : "false", state);
    } else if (!mal_node_describe_received(vm, value, received, sizeof received)) return;
    char message[400];
    snprintf(message, sizeof message, "The argument '%s' %s. Received %s", name, reason, received);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
}

static MalValue stream_compose(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    if (argc == 0) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The \"streams\" argument must be specified",
            "ERR_MISSING_ARGS");
        return mal_value_new_undefined();
    }
    if (argc == 1) return df_duplexify(vm, args[0], "body");
    MalValue stages = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), args, (u32) argc));
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        stages};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalArrayObject *stage_array = mal_value_to_array_object(roots[6]);
    if (mal_value_is_callable(args[0])) {
        roots[1] = df_duplexify(vm, args[0], "body");
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        mal_array_object_store(stage_array, mal_key_index(0), roots[1]);
    }
    if (mal_value_is_callable(args[argc - 1])) {
        roots[1] = df_duplexify(vm, args[argc - 1], "body");
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        mal_array_object_store(stage_array, mal_key_index((u32) argc - 1), roots[1]);
    }
    for (i32 n = 0; n < argc; n++) {
        MalValue stage = stream_array_at(stage_array, (u32) n);
        bool node = pl_is_node_stream(vm, stage);
        bool web_readable = !node && pl_is_web_readable(vm, stage);
        bool web_writable = !node && pl_is_web_writable(vm, stage);
        if (!node && ((!web_readable && !web_writable) || pl_is_web_transform(vm, stage))) continue;
        if (n < argc - 1 && !(node ? stream_predicate_true(vm, stage, STREAM_IS_READABLE) : web_readable)) {
            stream_compose_invalid(vm, n, args[n], "must be readable");
            goto done;
        }
        if (n > 0 && !(node ? stream_predicate_true(vm, stage, STREAM_IS_WRITABLE) : web_writable)) {
            stream_compose_invalid(vm, n, args[n], "must be writable");
            goto done;
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    MalValue head = stream_array_at(stage_array, 0);
    stream_set(vm, roots[0], "onclose", mal_value_new_undefined());
    roots[1] = stream_slot_function(vm, "onfinished", 1, stream_compose_onfinished, &roots[0], 1);
    MalValue tail = pl_needs_general(vm, roots[6]) ? pl_pipeline(vm, roots[6], roots[1], true, mal_value_new_undefined())
        : stream_pipeline_common(vm, &roots[6], 1, roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = tail;
    // Pipeline owns the inward sides. Only a Web transform exposes another side to the Duplex.
    bool writable = stream_predicate_true(vm, head, STREAM_IS_WRITABLE);
    bool readable = stream_predicate_true(vm, tail, STREAM_IS_READABLE);
    if (pl_is_web_transform(vm, head)) {
        head = stream_compose_web_side(vm, roots[0], head, "writable", stream_writable_from_web);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        writable = true;
    }
    stream_set(vm, roots[0], "head", head);
    stream_set(vm, roots[0], "pipelineTail", tail);
    bool web_sink = pl_is_web_writable(vm, tail);
    if (pl_is_web_transform(vm, tail)) {
        roots[2] = stream_compose_web_side(vm, roots[0], tail, "readable", stream_readable_from_web);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        tail = roots[2];
        readable = true;
    }
    stream_set(vm, roots[0], "webSink", mal_value_new_boolean(web_sink));
    stream_set(vm, roots[0], "tail", tail);
    stream_set(vm, roots[0], "writable", mal_value_new_boolean(writable));
    stream_set(vm, roots[0], "readable", mal_value_new_boolean(readable));
    roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalValue head_mode = mal_value_new_undefined(), tail_mode = mal_value_new_undefined();
    if (mal_value_is_object(head)) stream_probe(vm, head, "writableObjectMode", &head_mode);
    if (mal_value_is_object(tail)) stream_probe(vm, tail, "readableObjectMode", &tail_mode);
    stream_set(vm, roots[3], "writableObjectMode", mal_value_new_boolean(mal_value_is_truthy(head_mode)));
    stream_set(vm, roots[3], "readableObjectMode", mal_value_new_boolean(mal_value_is_truthy(tail_mode)));
    stream_set(vm, roots[3], "writable", mal_value_new_boolean(writable));
    stream_set(vm, roots[3], "readable", mal_value_new_boolean(readable));
    MalCompletion constructed = mal_vm_construct_value(
        vm, vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_CONSTRUCTOR], &roots[3], 1);
    if (constructed.kind == MAL_COMPLETION_THROW) goto done;
    roots[4] = constructed.value;
    stream_set(vm, roots[0], "d", roots[4]);
    if (writable) {
        roots[5] = stream_slot_function(vm, "_write", 3, stream_compose_write, &roots[0], 1);
        stream_set(vm, roots[4], "_write", roots[5]);
        roots[5] = stream_slot_function(vm, "_final", 1, stream_compose_final, &roots[0], 1);
        stream_set(vm, roots[4], "_final", roots[5]);
        MalValue drain_slots[] = {roots[0], mal_value_from_i32(0)};
        roots[5] = stream_slot_function(vm, "", 0, stream_compose_continue, drain_slots, 2);
        if (!stream_compose_listen(vm, head, "drain", roots[5])) goto done;
        if (!web_sink) {
            MalValue finish_slots[] = {roots[0], mal_value_from_i32(1)};
            roots[5] = stream_slot_function(vm, "", 0, stream_compose_continue, finish_slots, 2);
            MalValue eos_args[] = {tail, roots[5]};
            stream_finished(vm, mal_value_new_undefined(), eos_args, 2, mal_value_new_undefined(), mal_value_new_undefined());
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        }
    }
    if (readable) {
        roots[5] = stream_slot_function(vm, "_read", 0, stream_compose_read, &roots[0], 1);
        stream_set(vm, roots[4], "_read", roots[5]);
        roots[5] = stream_slot_function(vm, "", 1, stream_compose_data, &roots[0], 1);
        if (!stream_compose_listen(vm, tail, "data", roots[5])) goto done;
        roots[5] = stream_slot_function(vm, "", 0, stream_compose_end, &roots[0], 1);
        if (!stream_compose_listen(vm, tail, "end", roots[5])) goto done;
    }
    roots[5] = stream_slot_function(vm, "_destroy", 2, stream_compose_destroy, &roots[0], 1);
    stream_set(vm, roots[4], "_destroy", roots[5]);
    result = roots[4];
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

/* Readable.prototype.wrap and Readable.wrap, translated from Node 26
 * lib/internal/streams/readable.js. Hook slots: 0 the wrapping Readable, 1 the old-style
 * source, 2 a state object holding `paused`. */
static MalValue wrap_on_data(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), pl_slot(callee, 1), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion pushed = stream_call_method(vm, roots[0], "push", &roots[2], 1);
    MalValue pause = mal_value_new_undefined();
    stream_get(vm, roots[1], "pause", &pause);
    if (pushed.kind != MAL_COMPLETION_THROW && !mal_value_is_truthy(pushed.value) && mal_value_is_truthy(pause)) {
        stream_set(vm, pl_slot(callee, 2), "paused", mal_value_new_boolean(true));
        stream_call_method(vm, roots[1], "pause", nullptr, 0);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue wrap_on_end(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue end = mal_value_new_null();
    stream_call_method(vm, pl_slot(callee, 0), "push", &end, 1);
    return mal_value_new_undefined();
}

/* 'error' (errorOrDestroy), 'close' and 'destroy' all destroy the wrapper; slot 3 marks error. */
static MalValue wrap_on_destroying(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 && mal_value_is_truthy(pl_slot(callee, 3)) ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!stream_is_destroyed(vm, roots[0])) {
        stream_call_method(vm, roots[0], "destroy", &roots[1], mal_value_is_undefined(roots[1]) ? 0 : 1);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue wrap_read(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue state = pl_slot(callee, 2);
    MalValue resume = mal_value_new_undefined();
    stream_get(vm, pl_slot(callee, 1), "resume", &resume);
    if (stream_truthy_own(vm, state, "paused") && mal_value_is_truthy(resume)) {
        stream_set(vm, state, "paused", mal_value_new_boolean(false));
        stream_call_method(vm, pl_slot(callee, 1), "resume", nullptr, 0);
    }
    return mal_value_new_undefined();
}

static MalValue wrap_bound_call(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    return mal_vm_call_value(vm, pl_slot(callee, 1), pl_slot(callee, 0), args, argc).value;
}

static MalValue stream_wrap_method(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue roots[] = {self, argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[2], "paused", mal_value_new_boolean(false));
    static const struct {
        const char *event;
        MalNativeFunctionCallback callback;
        bool error;
    } handlers[] = {
        {"data", wrap_on_data, false}, {"end", wrap_on_end, false}, {"error", wrap_on_destroying, true},
        {"close", wrap_on_destroying, false}, {"destroy", wrap_on_destroying, false},
    };
    for (usize i = 0; i < countof(handlers) && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
        MalValue slots[] = {roots[0], roots[1], roots[2], mal_value_new_boolean(handlers[i].error)};
        roots[3] = stream_slot_function(vm, "", 1, handlers[i].callback, slots, 4);
        stream_compose_listen(vm, roots[1], handlers[i].event, roots[3]);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalValue read_slots[] = {roots[0], roots[1], roots[2]};
    roots[3] = stream_slot_function(vm, "_read", 0, wrap_read, read_slots, 3);
    stream_set(vm, roots[0], "_read", roots[3]);
    // Copy the source's own function properties that the wrapper lacks, bound to the source.
    roots[3] = mal_value_new_undefined();
    if (mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_OBJECT_CONSTRUCTOR],
            mal_intrinsic_static_string_key(vm, (const byte *) "keys"), &roots[3])) {
        MalCompletion keys = mal_vm_call_value(vm, roots[3], vm->intrinsics[MAL_INTRINSIC_OBJECT_CONSTRUCTOR], &roots[1], 1);
        if (keys.kind == MAL_COMPLETION_THROW) goto done;
        roots[3] = keys.value;
        u32 count = mal_array_object_length(mal_value_to_array_object(roots[3]));
        for (u32 i = 0; i < count; i++) {
            MalValue key_value = stream_array_at(mal_value_to_array_object(roots[3]), i);
            MalKey key;
            if (!mal_vm_to_property_key(vm, key_value, &key)) goto done;
            MalValue existing = mal_value_new_undefined();
            MalValue method = mal_value_new_undefined();
            if (!mal_vm_get_property(vm, roots[0], key, &existing)) goto done;
            if (!mal_value_is_undefined(existing)) continue;
            if (!mal_vm_get_property(vm, roots[1], key, &method)) goto done;
            if (!mal_value_is_callable(method)) continue;
            MalValue slots[] = {roots[1], method};
            roots[4] = stream_slot_function(vm, "bound", 0, wrap_bound_call, slots, 2);
            mal_vm_set_property(vm, roots[0], key, roots[4], roots[0]);
        }
    }
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[0];
}

static MalValue wrap_destroy(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue destroy = mal_value_new_undefined();
    stream_get(vm, roots[0], "destroy", &destroy);
    if (mal_value_is_callable(destroy)) {
        mal_vm_call_value(vm, destroy, roots[0], &roots[1], mal_value_is_undefined(roots[1]) ? 0 : 1);
        stream_clear_completion(vm);
    }
    mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), &roots[1], 1);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Readable.wrap(src, options): objectMode defaults to src.readableObjectMode ?? src.objectMode ?? true. */
static MalValue stream_readable_wrap_static(MalVm *vm, MalValue src, MalValue options) {
    MalValue roots[] = {src, options, mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalValue mode = mal_value_new_undefined();
    stream_get(vm, roots[0], "readableObjectMode", &mode);
    if (mal_value_is_nil(mode)) stream_get(vm, roots[0], "objectMode", &mode);
    stream_set(vm, roots[2], "objectMode", mal_value_is_nil(mode) ? mal_value_new_boolean(true) : mode);
    if (mal_value_is_object(roots[1])) {
        MalValue assign = mal_value_new_undefined();
        stream_get(vm, vm->intrinsics[MAL_INTRINSIC_OBJECT_CONSTRUCTOR], "assign", &assign);
        MalValue assign_args[] = {roots[2], roots[1]};
        MalCompletion assigned = mal_vm_call_value(vm, assign, vm->intrinsics[MAL_INTRINSIC_OBJECT_CONSTRUCTOR], assign_args, 2);
        if (assigned.kind == MAL_COMPLETION_THROW) goto done;
    }
    stream_set(vm, roots[2], "destroy", stream_slot_function(vm, "destroy", 2, wrap_destroy, &roots[0], 1));
    MalCompletion constructed = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_CONSTRUCTOR],
        &roots[2], 1);
    if (constructed.kind == MAL_COMPLETION_THROW) goto done;
    roots[3] = constructed.value;
    result = stream_wrap_method(vm, roots[3], &roots[0], 1, mal_value_new_undefined(), mal_value_new_undefined());
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

static MalValue stream_readable_wrap_fn(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) self; (void) nt; (void) callee;
    return stream_readable_wrap_static(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined());
}

/* Duplex.from, translated from Node 26 lib/internal/streams/duplexify.js (duplexify,
 * fromAsyncGen, _duplexify) and the Duplex form of lib/internal/streams/from.js. */
static MalValue df_duplexify(MalVm *vm, MalValue body, const char *name);

static bool df_callable_property(MalVm *vm, MalValue value, const char *name) {
    MalValue property = mal_value_new_undefined();
    return mal_value_is_object(value) && stream_get(vm, value, name, &property) && mal_value_is_callable(property);
}

/* lib/internal/streams/utils.js isReadableNodeStream. */
static bool df_is_readable(MalVm *vm, MalValue value) {
    if (!df_callable_property(vm, value, "pipe") || !df_callable_property(vm, value, "on")) return false;
    bool writable_state = stream_has_state(vm, value, "_writableState");
    bool readable_state = stream_has_state(vm, value, "_readableState");
    if (!writable_state) return true;
    if (!readable_state) return false;
    MalValue state = mal_value_new_undefined(), readable = mal_value_new_undefined();
    stream_get(vm, value, "_readableState", &state);
    stream_get(vm, state, "readable", &readable);
    return !(mal_value_is_boolean(readable) && !mal_value_to_boolean(readable));
}

/* isWritableNodeStream. */
static bool df_is_writable(MalVm *vm, MalValue value) {
    if (!df_callable_property(vm, value, "write") || !df_callable_property(vm, value, "on")) return false;
    if (!stream_has_state(vm, value, "_readableState")) return true;
    MalValue state = mal_value_new_undefined(), writable = mal_value_new_undefined();
    stream_get(vm, value, "_writableState", &state);
    if (mal_value_is_object(state)) stream_get(vm, state, "writable", &writable);
    return !(mal_value_is_boolean(writable) && !mal_value_to_boolean(writable));
}

/* isDuplexNodeStream. */
static bool df_is_duplex(MalVm *vm, MalValue value) {
    return df_callable_property(vm, value, "pipe") && stream_has_state(vm, value, "_readableState")
        && df_callable_property(vm, value, "on") && df_callable_property(vm, value, "write");
}

static bool df_has_prototype(MalVm *vm, MalValue value, MalIntrinsic slot) {
    return stream_prototype_chain_has(value, vm->intrinsics[slot]);
}

static MalValue df_construct(MalVm *vm, MalValue options) {
    MalCompletion constructed = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_CONSTRUCTOR], &options, 1);
    return constructed.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : constructed.value;
}

/* from(Duplex, iterable, opts): objectMode, highWaterMark 1, reading from the iterator. */
static MalValue df_from_iterable(MalVm *vm, MalValue iterable, MalValue extra) {
    MalValue roots[] = {iterable, extra, mal_value_new_undefined(), mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    bool async = pl_is_iterable(vm, roots[0], 1);
    mal_vm_get_property(vm, roots[0], mal_intrinsic_symbol_key(vm,
        async ? MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR : MAL_INTRINSIC_SYMBOL_ITERATOR), &roots[2]);
    MalCompletion iterator = mal_vm_call_value(vm, roots[2], roots[0], nullptr, 0);
    if (iterator.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = iterator.value;
    stream_set(vm, roots[3], "objectMode", mal_value_new_boolean(true));
    stream_set(vm, roots[3], "highWaterMark", mal_value_from_i32(1));
    if (mal_value_is_object(roots[1])) {
        static const char *const names[] = {"writable", "write", "final"};
        for (usize i = 0; i < countof(names); i++) {
            MalValue option = stream_option(vm, roots[1], names[i]);
            if (!mal_value_is_undefined(option)) stream_set(vm, roots[3], names[i], option);
        }
    }
    // from.js replaces any destroy option with its iterator-closing _destroy.
    stream_from_options(vm, roots[3], roots[2], async);
    roots[4] = df_construct(vm, roots[3]);
    if (mal_value_is_object(roots[4])) result = roots[4];
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

/* fromAsyncGen's source generator: slot 0 is the shared state object. `pending` is the
 * promise write()/final() settle with {chunk, done, cb}; it is replaced after each chunk. */
static MalValue df_new_pending(MalVm *vm, MalValue state) {
    MalValue promise = mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    stream_set(vm, state, "pending", promise);
    stream_set(vm, state, "hasResolve", mal_value_new_boolean(true));
    return promise;
}

static void df_settle_pending(MalVm *vm, MalValue state, MalValue message) {
    MalValue roots[] = {state, message};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[0], "hasResolve", mal_value_new_boolean(false));
    MalValue pending = stream_own(vm, roots[0], "pending");
    if (mal_value_is_promise_object(pending)) mal_promise_fulfill(vm, mal_value_to_promise_object(pending), roots[1]);
    mal_gc_unroot(&root);
}

static MalValue df_message(MalVm *vm, MalValue chunk, bool done, MalValue cb) {
    MalValue roots[] = {chunk, cb, mal_value_from_object(mal_object_new(&vm->heap, nullptr))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[2], "chunk", roots[0]);
    stream_set(vm, roots[2], "done", mal_value_new_boolean(done));
    stream_set(vm, roots[2], "cb", roots[1]);
    mal_gc_unroot(&root);
    return roots[2];
}

static MalValue df_iter_result(MalVm *vm, MalValue value, bool done) {
    MalValue roots[] = {value, mal_value_from_object(mal_intrinsic_new_object(vm))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[1], "value", roots[0]);
    stream_set(vm, roots[1], "done", mal_value_new_boolean(done));
    mal_gc_unroot(&root);
    return roots[1];
}

/* Slots: state, the next() result promise. Runs when `pending` settles. */
static MalValue df_source_received(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), pl_slot(callee, 1), argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalPromiseObject *result = mal_value_to_promise_object(roots[1]);
    roots[3] = stream_own(vm, roots[2], "cb");
    if (mal_value_is_callable(roots[3])) stream_next_tick_callback(vm, roots[3], mal_value_new_undefined());
    if (stream_truthy_own(vm, roots[2], "done")) {
        stream_set(vm, roots[0], "finished", mal_value_new_boolean(true));
        mal_promise_fulfill(vm, result, df_iter_result(vm, mal_value_new_undefined(), true));
    } else {
        MalValue signal = stream_own(vm, roots[0], "signal");
        if (mal_value_is_object(signal) && mal_abort_signal_is_aborted(signal)) {
            stream_set(vm, roots[0], "finished", mal_value_new_boolean(true));
            mal_promise_reject(vm, result, mal_node_abort_error(vm, mal_abort_signal_reason(signal)));
        } else {
            df_new_pending(vm, roots[0]);
            mal_promise_fulfill(vm, result, df_iter_result(vm, stream_own(vm, roots[2], "chunk"), false));
        }
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue df_source_next(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]))), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue pending = stream_own(vm, roots[0], "pending");
    if (stream_truthy_own(vm, roots[0], "finished") || !mal_value_is_promise_object(pending)) {
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[1]), df_iter_result(vm, mal_value_new_undefined(), true));
    } else {
        // write()/final() keep settling this promise until a received chunk replaces it.
        MalValue slots[] = {roots[0], roots[1]};
        roots[2] = stream_slot_function(vm, "", 1, df_source_received, slots, 2);
        MalValue then_args[] = {roots[2], mal_value_new_undefined()};
        stream_call_method(vm, pending, "then", then_args, 2);
        stream_clear_completion(vm);
    }
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue df_source_return(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = pl_slot(callee, 0);
    stream_set(vm, state, "finished", mal_value_new_boolean(true));
    MalValue roots[] = {mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]),
        df_iter_result(vm, argc > 0 ? args[0] : mal_value_new_undefined(), true));
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue df_source_iterator(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) nt; (void) callee;
    return self;
}

static MalValue df_gen_write(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = pl_slot(callee, 0);
    MalValue message = df_message(vm, argc > 0 ? args[0] : mal_value_new_undefined(), false,
        argc > 2 ? args[2] : mal_value_new_undefined());
    df_settle_pending(vm, state, message);
    return mal_value_new_undefined();
}

static MalValue df_gen_final(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = pl_slot(callee, 0);
    df_settle_pending(vm, state, df_message(vm, mal_value_new_undefined(), true, argc > 0 ? args[0] : mal_value_new_undefined()));
    return mal_value_new_undefined();
}

static MalValue df_noop(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_undefined();
}

static MalValue df_gen_destroy(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue controller = stream_own(vm, roots[0], "controller");
    stream_call_method(vm, controller, "abort", &roots[1], 1);
    stream_clear_completion(vm);
    if (stream_truthy_own(vm, roots[0], "hasResolve")) {
        df_settle_pending(vm, roots[0], df_message(vm, mal_value_new_undefined(), true,
            stream_function(vm, "cb", 0, df_noop)));
    }
    mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), &roots[1], 1);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Then-handlers for an async function body; slot 0 is the hook state. */
static MalValue df_body_fulfilled(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = pl_slot(callee, 0);
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_nil(value)) {
        pl_throw_return_value(vm, "nully", "body", value);
        return mal_value_new_undefined();
    }
    if (!stream_truthy_own(vm, state, "finalized")) {
        MalValue d = stream_own(vm, state, "d");
        if (mal_value_is_object(d) && !stream_is_destroyed(vm, d)) stream_call_method(vm, d, "destroy", nullptr, 0);
    }
    return mal_value_new_undefined();
}

static MalValue df_body_rejected(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = pl_slot(callee, 0);
    MalValue error = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue d = stream_own(vm, state, "d");
    if (mal_value_is_object(d) && !stream_is_destroyed(vm, d)) stream_call_method(vm, d, "destroy", &error, 1);
    stream_clear_completion(vm);
    return mal_value_new_undefined();
}

/* final(cb) of an async-function sink: end the source, then report the body's outcome. */
static MalValue df_final_settled(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    bool rejected = mal_value_is_truthy(pl_slot(callee, 2));
    stream_next_tick_callback(vm, pl_slot(callee, 1), rejected && argc > 0 ? args[0] : mal_value_new_null());
    return mal_value_new_undefined();
}

static MalValue df_final_after_source(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue state = pl_slot(callee, 0);
    MalValue roots[] = {state, pl_slot(callee, 1), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue ok_slots[] = {roots[0], roots[1], mal_value_new_boolean(false)};
    roots[2] = stream_slot_function(vm, "", 1, df_final_settled, ok_slots, 3);
    MalValue fail_slots[] = {roots[0], roots[1], mal_value_new_boolean(true)};
    roots[3] = stream_slot_function(vm, "", 1, df_final_settled, fail_slots, 3);
    MalValue then_args[] = {roots[2], roots[3]};
    stream_call_method(vm, stream_own(vm, roots[0], "bodyPromise"), "then", then_args, 2);
    stream_clear_completion(vm);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue df_sink_final(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[0], "finalized", mal_value_new_boolean(true));
    MalValue slots[] = {roots[0], roots[1]};
    roots[2] = stream_slot_function(vm, "", 0, df_final_after_source, slots, 2);
    df_settle_pending(vm, roots[0], df_message(vm, mal_value_new_undefined(), true, roots[2]));
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue df_from_function(MalVm *vm, MalValue body, const char *name) {
    MalValue roots[] = {body, mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalCompletion controller = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_ABORT_CONTROLLER_CONSTRUCTOR], nullptr, 0);
    if (controller.kind == MAL_COMPLETION_THROW) goto done;
    stream_set(vm, roots[1], "controller", controller.value);
    stream_get(vm, controller.value, "signal", &roots[2]);
    stream_set(vm, roots[1], "signal", roots[2]);
    df_new_pending(vm, roots[1]);
    roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[4] = stream_slot_function(vm, "next", 0, df_source_next, &roots[1], 1);
    stream_set(vm, roots[3], "next", roots[4]);
    roots[4] = stream_slot_function(vm, "return", 1, df_source_return, &roots[1], 1);
    stream_set(vm, roots[3], "return", roots[4]);
    roots[4] = stream_slot_function(vm, "[Symbol.asyncIterator]", 0, df_source_iterator, &roots[1], 1);
    MalPropertyDesc iterator_desc = mal_intrinsic_data_desc(roots[4], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(mal_value_to_object(roots[3]), mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR),
        &iterator_desc);
    MalValue call_args[] = {roots[3], pl_signal_options(vm, roots[2])};
    roots[4] = call_args[1];
    MalCompletion called = mal_vm_call_value(vm, roots[0], mal_value_new_undefined(), call_args, 2);
    if (called.kind == MAL_COMPLETION_THROW) goto done;
    roots[5] = called.value;
    if (df_is_duplex(vm, roots[5])) {
        result = roots[5];
        goto done;
    }
    roots[6] = mal_value_from_object(mal_intrinsic_new_object(vm));
    stream_set(vm, roots[6], "write", stream_slot_function(vm, "write", 3, df_gen_write, &roots[1], 1));
    if (pl_is_iterable(vm, roots[5], 0)) {
        stream_set(vm, roots[6], "final", stream_slot_function(vm, "final", 1, df_gen_final, &roots[1], 1));
        result = df_from_iterable(vm, roots[5], roots[6]);
        goto done;
    }
    MalValue then = mal_value_new_undefined();
    if (mal_value_is_object(roots[5])) stream_get(vm, roots[5], "then", &then);
    if (mal_value_is_callable(then)) {
        MalValue handlers[] = {stream_slot_function(vm, "", 1, df_body_fulfilled, &roots[1], 1), mal_value_new_undefined()};
        MalRootSpan handler_root;
        mal_gc_root(&handler_root, handlers, countof(handlers));
        handlers[1] = stream_slot_function(vm, "", 1, df_body_rejected, &roots[1], 1);
        MalCompletion chained = mal_vm_call_value(vm, then, roots[5], handlers, 2);
        mal_gc_unroot(&handler_root);
        if (chained.kind == MAL_COMPLETION_THROW) goto done;
        stream_set(vm, roots[1], "bodyPromise", chained.value);
        stream_set(vm, roots[6], "objectMode", mal_value_new_boolean(true));
        stream_set(vm, roots[6], "readable", mal_value_new_boolean(false));
        stream_set(vm, roots[6], "final", stream_slot_function(vm, "final", 1, df_sink_final, &roots[1], 1));
        stream_set(vm, roots[6], "destroy", stream_slot_function(vm, "destroy", 2, df_gen_destroy, &roots[1], 1));
        roots[5] = df_construct(vm, roots[6]);
        if (!mal_value_is_object(roots[5])) goto done;
        stream_set(vm, roots[1], "d", roots[5]);
        result = roots[5];
        goto done;
    }
    pl_throw_return_value(vm, "Iterable, AsyncIterable or AsyncFunction", name, roots[5]);
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

/* _duplexify({ readable, writable }): hooks close over a state object (slot 0) holding
 * d, r, w and the ondrain/onfinish/onreadable/onclose continuations. */
static MalValue df_take(MalVm *vm, MalValue state, const char *name) {
    MalValue value = stream_own(vm, state, name);
    stream_set(vm, state, name, mal_value_new_null());
    return value;
}

static void df_destroyer(MalVm *vm, MalValue stream, MalValue error) {
    if (!mal_value_is_object(stream) || stream_is_destroyed(vm, stream)) return;
    MalValue roots[] = {stream, error};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_call_method(vm, roots[0], "destroy", &roots[1], mal_value_is_undefined(roots[1]) ? 0 : 1);
    stream_clear_completion(vm);
    mal_gc_unroot(&root);
}

static void df_onfinished(MalVm *vm, MalValue state, MalValue error) {
    MalValue roots[] = {state, error, df_take(vm, state, "onclose")};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_callable(roots[2])) {
        mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), &roots[1], 1);
    } else if (mal_value_is_truthy(roots[1])) {
        df_destroyer(vm, stream_own(vm, roots[0], "d"), roots[1]);
    }
    mal_gc_unroot(&root);
}

/* Slot 1 is true for the writable side's eos. */
static MalValue df_side_done(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool writable_side = mal_value_is_truthy(pl_slot(callee, 1));
    if (mal_value_is_truthy(roots[1])) df_destroyer(vm, stream_own(vm, roots[0], writable_side ? "r" : "w"), roots[1]);
    df_onfinished(vm, roots[0], roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue df_pair_write(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), argc > 2 ? args[2] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion written = stream_call_method(vm, stream_own(vm, roots[0], "w"), "write", roots + 1, 2);
    if (written.kind != MAL_COMPLETION_THROW) {
        if (mal_value_is_truthy(written.value)) mal_vm_call_value(vm, roots[3], mal_value_new_undefined(), nullptr, 0);
        else stream_set(vm, roots[0], "ondrain", roots[3]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue df_pair_final(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_call_method(vm, stream_own(vm, roots[0], "w"), "end", nullptr, 0);
    stream_set(vm, roots[0], "onfinish", roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Slot 1 names the continuation: 0 ondrain, 1 onfinish, 2 onreadable. */
static MalValue df_pair_continue(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    static const char *const fields[] = {"ondrain", "onfinish", "onreadable"};
    const char *field = fields[mal_value_to_i32(pl_slot(callee, 1))];
    MalValue state = pl_slot(callee, 0);
    if (mal_value_is_callable(stream_own(vm, state, field))) {
        MalValue callback = df_take(vm, state, field);
        MalRootSpan root;
        mal_gc_root(&root, &callback, 1);
        MalValue d = stream_own(vm, state, "d");
        mal_vm_call_value(vm, callback, d, nullptr, 0);
        mal_gc_unroot(&root);
    }
    return mal_value_new_undefined();
}

static MalValue df_pair_read(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue r = stream_own(vm, roots[0], "r");
    MalValue d = stream_own(vm, roots[0], "d");
    for (;;) {
        MalCompletion read = stream_call_method(vm, r, "read", nullptr, 0);
        if (read.kind == MAL_COMPLETION_THROW) break;
        roots[1] = read.value;
        if (mal_value_is_null(roots[1])) {
            stream_set(vm, roots[0], "onreadable", callee);
            break;
        }
        MalCompletion pushed = stream_call_method(vm, d, "push", &roots[1], 1);
        if (pushed.kind == MAL_COMPLETION_THROW || !mal_value_is_truthy(pushed.value)) break;
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue df_pair_end(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue end = mal_value_new_null();
    stream_call_method(vm, stream_own(vm, pl_slot(callee, 0), "d"), "push", &end, 1);
    return mal_value_new_undefined();
}

static MalValue df_pair_destroy(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool closed = mal_value_is_null(stream_own(vm, roots[0], "onclose"));
    if (!mal_value_is_truthy(roots[1]) && !closed) roots[1] = mal_node_abort_error(vm, mal_value_new_undefined());
    stream_set(vm, roots[0], "onreadable", mal_value_new_null());
    stream_set(vm, roots[0], "ondrain", mal_value_new_null());
    stream_set(vm, roots[0], "onfinish", mal_value_new_null());
    if (closed) {
        mal_vm_call_value(vm, roots[2], mal_value_new_undefined(), &roots[1], 1);
    } else {
        stream_set(vm, roots[0], "onclose", roots[2]);
        df_destroyer(vm, stream_own(vm, roots[0], "w"), roots[1]);
        df_destroyer(vm, stream_own(vm, roots[0], "r"), roots[1]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue df_pair(MalVm *vm, MalValue r, MalValue w) {
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), r, w,
        mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (mal_value_is_truthy(roots[1]) && !df_callable_property(vm, roots[1], "read")) {
        roots[1] = stream_readable_wrap_static(vm, roots[1], mal_value_new_undefined());
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    bool readable = mal_value_is_object(roots[1]) && stream_predicate_true(vm, roots[1], STREAM_IS_READABLE);
    bool writable = mal_value_is_object(roots[2]) && stream_predicate_true(vm, roots[2], STREAM_IS_WRITABLE);
    stream_set(vm, roots[0], "r", roots[1]);
    stream_set(vm, roots[0], "w", roots[2]);
    stream_set(vm, roots[0], "onclose", mal_value_new_undefined());
    MalValue mode = mal_value_new_undefined();
    if (mal_value_is_object(roots[1])) stream_probe(vm, roots[1], "readableObjectMode", &mode);
    stream_set(vm, roots[3], "readableObjectMode", mal_value_new_boolean(mal_value_is_truthy(mode)));
    mode = mal_value_new_undefined();
    if (mal_value_is_object(roots[2])) stream_probe(vm, roots[2], "writableObjectMode", &mode);
    stream_set(vm, roots[3], "writableObjectMode", mal_value_new_boolean(mal_value_is_truthy(mode)));
    stream_set(vm, roots[3], "readable", mal_value_new_boolean(readable));
    stream_set(vm, roots[3], "writable", mal_value_new_boolean(writable));
    roots[4] = df_construct(vm, roots[3]);
    if (!mal_value_is_object(roots[4])) goto done;
    stream_set(vm, roots[0], "d", roots[4]);
    if (writable) {
        MalValue slots[] = {roots[0], mal_value_new_boolean(true)};
        roots[5] = stream_slot_function(vm, "", 1, df_side_done, slots, 2);
        MalValue eos_args[] = {roots[2], roots[5]};
        stream_finished(vm, mal_value_new_undefined(), eos_args, 2, mal_value_new_undefined(), mal_value_new_undefined());
        stream_set(vm, roots[4], "_write", stream_slot_function(vm, "_write", 3, df_pair_write, &roots[0], 1));
        stream_set(vm, roots[4], "_final", stream_slot_function(vm, "_final", 1, df_pair_final, &roots[0], 1));
        MalValue drain_slots[] = {roots[0], mal_value_from_i32(0)};
        roots[5] = stream_slot_function(vm, "", 0, df_pair_continue, drain_slots, 2);
        stream_compose_listen(vm, roots[2], "drain", roots[5]);
        MalValue finish_slots[] = {roots[0], mal_value_from_i32(1)};
        roots[5] = stream_slot_function(vm, "", 0, df_pair_continue, finish_slots, 2);
        stream_compose_listen(vm, roots[2], "finish", roots[5]);
    }
    if (readable) {
        MalValue slots[] = {roots[0], mal_value_new_boolean(false)};
        roots[5] = stream_slot_function(vm, "", 1, df_side_done, slots, 2);
        MalValue eos_args[] = {roots[1], roots[5]};
        stream_finished(vm, mal_value_new_undefined(), eos_args, 2, mal_value_new_undefined(), mal_value_new_undefined());
        MalValue readable_slots[] = {roots[0], mal_value_from_i32(2)};
        roots[5] = stream_slot_function(vm, "", 0, df_pair_continue, readable_slots, 2);
        stream_compose_listen(vm, roots[1], "readable", roots[5]);
        roots[5] = stream_slot_function(vm, "", 0, df_pair_end, &roots[0], 1);
        stream_compose_listen(vm, roots[1], "end", roots[5]);
        stream_set(vm, roots[4], "_read", stream_slot_function(vm, "_read", 0, df_pair_read, &roots[0], 1));
    }
    stream_set(vm, roots[4], "_destroy", stream_slot_function(vm, "_destroy", 2, df_pair_destroy, &roots[0], 1));
    result = roots[4];
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

static MalValue df_promise_fulfilled(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_nil(roots[1])) stream_call_method(vm, roots[0], "push", &roots[1], 1);
    MalValue end = mal_value_new_null();
    stream_call_method(vm, roots[0], "push", &end, 1);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue df_promise_rejected(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    df_destroyer(vm, pl_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue df_from_promise(MalVm *vm, MalValue body, MalValue then) {
    MalValue roots[] = {body, then, mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_set(vm, roots[2], "objectMode", mal_value_new_boolean(true));
    stream_set(vm, roots[2], "writable", mal_value_new_boolean(false));
    stream_set(vm, roots[2], "read", stream_function(vm, "read", 0, df_noop));
    roots[3] = df_construct(vm, roots[2]);
    if (mal_value_is_object(roots[3])) {
        roots[4] = stream_slot_function(vm, "", 1, df_promise_fulfilled, &roots[3], 1);
        roots[5] = stream_slot_function(vm, "", 1, df_promise_rejected, &roots[3], 1);
        MalValue handlers[] = {roots[4], roots[5]};
        mal_vm_call_value(vm, roots[1], roots[0], handlers, 2);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[3];
}

static MalValue df_duplexify(MalVm *vm, MalValue body, const char *name) {
    MalValue roots[] = {body, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    bool readable = df_is_readable(vm, roots[0]);
    bool writable = df_is_writable(vm, roots[0]);
    if (df_is_duplex(vm, roots[0])) {
        result = roots[0];
    } else if (readable) {
        result = df_pair(vm, roots[0], mal_value_new_undefined());
    } else if (writable) {
        result = df_pair(vm, mal_value_new_undefined(), roots[0]);
    } else if (pl_is_node_stream(vm, roots[0])) {
        result = df_pair(vm, mal_value_new_undefined(), mal_value_new_undefined());
    } else if (stream_is_web_readable(roots[0])) {
        roots[1] = df_from_web(vm, stream_readable_from_web, roots[0]);
        if (vm->completion.kind != MAL_COMPLETION_THROW) result = df_pair(vm, roots[1], mal_value_new_undefined());
    } else if (mal_writable_stream_is_stream(roots[0])) {
        roots[1] = df_from_web(vm, stream_writable_from_web, roots[0]);
        if (vm->completion.kind != MAL_COMPLETION_THROW) result = df_pair(vm, mal_value_new_undefined(), roots[1]);
    } else if (mal_value_is_callable(roots[0])) {
        result = df_from_function(vm, roots[0], name);
    } else if (df_has_prototype(vm, roots[0], MAL_INTRINSIC_BLOB_PROTOTYPE)) {
        MalCompletion buffer = stream_call_method(vm, roots[0], "arrayBuffer", nullptr, 0);
        if (buffer.kind != MAL_COMPLETION_THROW) result = df_duplexify(vm, buffer.value, name);
    } else if (pl_is_iterable(vm, roots[0], 0)) {
        roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
        stream_set(vm, roots[1], "writable", mal_value_new_boolean(false));
        result = df_from_iterable(vm, roots[0], roots[1]);
    } else {
        if (mal_value_is_object(roots[0])) {
            stream_get(vm, roots[0], "readable", &roots[1]);
            stream_get(vm, roots[0], "writable", &roots[2]);
        }
        if (stream_is_web_readable(roots[1]) && mal_writable_stream_is_stream(roots[2])) {
            result = df_from_web(vm, stream_duplex_from_web, roots[0]);
        } else if ((mal_value_is_object(roots[1]) && !mal_value_is_callable(roots[1]))
            || (mal_value_is_object(roots[2]) && !mal_value_is_callable(roots[2]))) {
            if (mal_value_is_truthy(roots[1]) && !df_is_readable(vm, roots[1])) roots[1] = df_duplexify(vm, roots[1], name);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            if (mal_value_is_truthy(roots[2]) && !df_is_writable(vm, roots[2])) roots[2] = df_duplexify(vm, roots[2], name);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            result = df_pair(vm, mal_value_is_truthy(roots[1]) ? roots[1] : mal_value_new_undefined(),
                mal_value_is_truthy(roots[2]) ? roots[2] : mal_value_new_undefined());
        } else {
            if (mal_value_is_object(roots[0])) stream_get(vm, roots[0], "then", &roots[3]);
            if (mal_value_is_callable(roots[3])) {
                result = df_from_promise(vm, roots[0], roots[3]);
            } else {
                mal_node_throw_invalid_arg_type(vm, name,
                    "of type function or an instance of Blob, ReadableStream, WritableStream, Stream, Iterable, "
                    "AsyncIterable, or Promise or { readable, writable } pair", roots[0]);
            }
        }
    }
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

static MalValue stream_duplex_from(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    return df_duplexify(vm, argc > 0 ? args[0] : mal_value_new_undefined(), "body");
}

static const MalIntrinsic stream_constructor_slots[] = {
    MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR,
    MAL_INTRINSIC_NODE_READABLE_CONSTRUCTOR,
    MAL_INTRINSIC_NODE_WRITABLE_CONSTRUCTOR,
    MAL_INTRINSIC_NODE_DUPLEX_CONSTRUCTOR,
    MAL_INTRINSIC_NODE_TRANSFORM_CONSTRUCTOR,
};

static const MalIntrinsic stream_prototype_slots[] = {
    MAL_INTRINSIC_NODE_STREAM_PROTOTYPE,
    MAL_INTRINSIC_NODE_READABLE_PROTOTYPE,
    MAL_INTRINSIC_NODE_WRITABLE_PROTOTYPE,
    MAL_INTRINSIC_NODE_DUPLEX_PROTOTYPE,
    MAL_INTRINSIC_NODE_TRANSFORM_PROTOTYPE,
};

static void stream_install_exports(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count) {
    MAL_NODE_MODULE_PUBLISH(vm, "node:stream", slots, count, vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR], node_stream);
}

void mal_host_install_node_stream(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    if (mal_web_events_ensure(vm) == nullptr || mal_web_streams_ensure(vm) == nullptr)
        return;
    if (!mal_value_is_undefined(
            vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR])) {
        stream_install_exports(vm, slots, count);
        return;
    }

    /* Ensure the current realm's EventEmitter graph without borrowing a caller's
     * global slot. This also makes count-zero internal installation safe. */
    mal_host_install_node_events(vm, nullptr, 0, launch);

    MalValue roots[21];
    for (usize i = 0; i < countof(roots); i++) {
        roots[i] = mal_value_new_undefined();
    }
    roots[0] = vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR];
    roots[1] = vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));

    if (!mal_value_is_object(roots[1])) {
        mal_gc_unroot(&root);
        return;
    }
    roots[2] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(roots[1])));
    roots[3] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(roots[2])));
    roots[4] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(roots[2])));
    roots[5] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(roots[3])));
    roots[6] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(roots[5])));

    roots[15] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_ascii(vm, "kConstruct")));
    roots[16] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_ascii(vm, "kDestroy")));
    roots[17] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_ascii(vm, "kCallback")));
    roots[18] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_ascii(vm, "kState")));
    roots[19] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_ascii(vm, "kBufferedValue")));
    static_assert(STREAM_CTOR_SLOTS == 5);
    roots[7] = stream_constructor_value(
        vm, "Stream", stream_legacy_constructor, roots[2], &roots[15], STREAM_CTOR_SLOTS);
    roots[8] = stream_constructor_value(
        vm, "Readable", stream_readable_constructor, roots[3], nullptr, 0);
    roots[9] = stream_constructor_value(
        vm, "Writable", stream_writable_constructor, roots[4], nullptr, 0);
    roots[10] = stream_constructor_value(
        vm, "Duplex", stream_duplex_constructor, roots[5], nullptr, 0);
    roots[12] = stream_function(vm, "prefinish", 0, stream_transform_prefinish);
    roots[11] = stream_constructor_value(
        vm, "Transform", stream_transform_constructor, roots[6], &roots[12], 1);
    roots[13] = mal_value_from_object(
        mal_object_new(&vm->heap, mal_value_to_object(roots[6])));
    roots[14] = stream_constructor_value(
        vm, "PassThrough", stream_pass_through_constructor, roots[13], nullptr, 0);

    mal_object_set_prototype(mal_value_to_object(roots[7]), mal_value_to_object(roots[0]));
    mal_object_set_prototype(mal_value_to_object(roots[8]), mal_value_to_object(roots[7]));
    mal_object_set_prototype(mal_value_to_object(roots[9]), mal_value_to_object(roots[7]));
    mal_object_set_prototype(mal_value_to_object(roots[10]), mal_value_to_object(roots[8]));
    mal_object_set_prototype(mal_value_to_object(roots[11]), mal_value_to_object(roots[10]));
    mal_object_set_prototype(mal_value_to_object(roots[14]), mal_value_to_object(roots[11]));
    // Node's ReadableState/WritableState accessors that these states keep natively.
    static const i32 readable_state_fields[] = {
        STREAM_FLAG_OBJECT_MODE, STREAM_FLAG_ENDED, STREAM_FLAG_END_EMITTED, STREAM_FLAG_READING,
        STREAM_FLAG_SYNC, STREAM_FLAG_NEED_READABLE, STREAM_FLAG_EMITTED_READABLE,
        STREAM_FLAG_READABLE_LISTENING, STREAM_FLAG_RESUME_SCHEDULED, STREAM_FLAG_ERROR_EMITTED,
        STREAM_FLAG_DESTROYED, STREAM_FLAG_CLOSE_EMITTED, STREAM_FLAG_READING_MORE,
        STREAM_FLAG_DATA_EMITTED, STREAM_VALUE_ERRORED, STREAM_VALUE_DECODER, STREAM_VALUE_ENCODING,
        STREAM_VALUE_FLOWING, STREAM_FLAG_PAUSED, STREAM_VALUE_CONSTRUCTED,
    };
    static const i32 writable_state_fields[] = {
        STREAM_FLAG_OBJECT_MODE, STREAM_FLAG_SYNC, STREAM_FLAG_NEED_DRAIN, STREAM_FLAG_ENDING, STREAM_FLAG_ENDED,
        STREAM_FLAG_FINISHED, STREAM_FLAG_DESTROYED, STREAM_FLAG_DECODE_STRINGS, STREAM_FLAG_WRITING,
        STREAM_FLAG_BUFFER_PROCESSING, STREAM_FLAG_CLOSE_EMITTED, STREAM_FLAG_ERROR_EMITTED,
        STREAM_VALUE_ERRORED, STREAM_VALUE_CONSTRUCTED,
    };
    stream_install_state_prototype(vm, roots[8], "ReadableState", stream_readable_state_constructor,
        readable_state_fields, countof(readable_state_fields), MAL_INTRINSIC_NODE_READABLE_STATE_PROTOTYPE);
    stream_install_state_prototype(vm, roots[9], "WritableState", stream_writable_state_constructor,
        writable_state_fields, countof(writable_state_fields), MAL_INTRINSIC_NODE_WRITABLE_STATE_PROTOTYPE);
    mal_gc_register_tracer(MAL_HEAP_NODE_STREAM_STATE_OBJECT, stream_state_trace);
    mal_object_register_deferred_data_initializer(MAL_HEAP_NODE_STREAM_STATE_OBJECT, stream_project_state_data);

    static const StreamMethod stream_methods[] = {
        {"destroy", 1, stream_destroy},
    };
    static const StreamMethod readable_methods[] = {
        {"isPaused", 0, stream_is_paused},
        {"pause", 0, stream_pause},
        {"pipe", 1, stream_pipe},
        {"push", 1, stream_push},
        {"read", 1, stream_read_method},
        {"wrap", 1, stream_wrap_method},
        {"resume", 0, stream_resume},
        {"setEncoding", 1, stream_set_encoding},
        {"unpipe", 1, stream_unpipe},
        {"unshift", 2, stream_unshift},
    };
    static const StreamMethod writable_methods[] = {
        {"cork", 0, stream_cork},
        {"end", 1, stream_end},
        {"uncork", 0, stream_uncork},
        {"write", 1, stream_write},
    };
    // Duplex.prototype keeps Readable's pipe, as Node copies only the methods it lacks.
    static const StreamMethod writable_only_methods[] = {
        {"pipe", 0, stream_writable_pipe},
    };
    stream_define_methods(vm, mal_value_to_object(roots[2]), stream_methods,
                          countof(stream_methods), &roots[12]);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[3]),
        mal_intrinsic_static_string_key(vm, (const byte *) "readableDidRead"),
        (const byte *) "get readableDidRead", 0, stream_readable_did_read, nullptr, 0, nullptr,
        MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[3]),
        mal_intrinsic_static_string_key(vm, (const byte *) "readableAborted"),
        (const byte *) "get readableAborted", 0, stream_readable_aborted, nullptr, 0, nullptr,
        MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_ENUMERABLE);
    // Node defines these with bare getters: neither enumerable nor configurable.
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[3]),
        mal_intrinsic_static_string_key(vm, (const byte *) "readableEnded"),
        (const byte *) "get readableEnded", 0, stream_readable_ended, nullptr, 0, nullptr, 0);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[3]),
        mal_intrinsic_static_string_key(vm, (const byte *) "errored"),
        (const byte *) "get errored", 0, stream_readable_errored, nullptr, 0, nullptr, 0);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[4]),
        mal_intrinsic_static_string_key(vm, (const byte *) "errored"),
        (const byte *) "get errored", 0, stream_writable_errored, nullptr, 0, nullptr, 0);
    stream_define_side_accessor(vm, roots[3], "readable", stream_readable_open_get, stream_readable_open_set);
    stream_define_side_accessor(vm, roots[3], "destroyed", stream_readable_destroyed_get, stream_readable_destroyed_set);
    stream_define_side_accessor(vm, roots[4], "writable", stream_writable_open_get, stream_writable_open_set);
    stream_define_side_accessor(vm, roots[4], "destroyed", stream_writable_destroyed_get, stream_writable_destroyed_set);
    stream_define_side_accessor(vm, roots[5], "writable", stream_writable_open_get, stream_writable_open_set);
    stream_define_side_accessor(vm, roots[5], "destroyed", stream_duplex_destroyed_get, stream_duplex_destroyed_set);
    stream_define_methods(vm, mal_value_to_object(roots[3]), readable_methods,
                          countof(readable_methods), &roots[12]);
    stream_define_methods(vm, mal_value_to_object(roots[4]), writable_methods,
                          countof(writable_methods), &roots[12]);
    stream_define_methods(vm, mal_value_to_object(roots[5]), writable_methods,
                          countof(writable_methods), &roots[12]);
    stream_define_methods(vm, mal_value_to_object(roots[4]), writable_only_methods,
                          countof(writable_only_methods), &roots[12]);
    {
        MalPropertyLookup writable_state =
            mal_object_get_own_static(vm, mal_value_to_object(roots[9]), (const byte *) "WritableState");
        MalValue slots[] = {roots[9], writable_state.present ? writable_state.desc.value : mal_value_new_undefined()};
        roots[12] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "[Symbol.hasInstance]"), 1, stream_writable_has_instance,
            slots, countof(slots)));
        MalPropertyDesc has_instance = mal_intrinsic_data_desc(roots[12], 0);
        mal_object_define_own(mal_value_to_object(roots[9]),
            mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_HAS_INSTANCE), &has_instance);
    }
    for (usize i = 4; i <= 5; i++) {
        mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[i]),
            mal_intrinsic_static_string_key(vm, (const byte *) "writableNeedDrain"),
            (const byte *) "get writableNeedDrain", 0, stream_writable_need_drain, nullptr, 0, nullptr,
            MAL_PROPERTY_CONFIGURABLE);
        mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[i]),
            mal_intrinsic_static_string_key(vm, (const byte *) "writableEnded"),
            (const byte *) "get writableEnded", 0, stream_writable_ended, nullptr, 0, nullptr, 0);
        mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[i]),
            mal_intrinsic_static_string_key(vm, (const byte *) "writableFinished"),
            (const byte *) "get writableFinished", 0, stream_writable_finished, nullptr, 0, nullptr, 0);
    }
    stream_define_hook(vm, roots[3], "_read", "", 1, stream_default_read);
    roots[15] = stream_define_hook(vm, roots[4], "_write", "", 3, stream_default_write);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[5]), "_write", roots[15], STREAM_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[4]), "_writev", mal_value_new_null(), STREAM_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[5]), "_writev", mal_value_new_null(), STREAM_VISIBLE);
    stream_define_hook(vm, roots[6], "_read", "", 0, stream_transform_read);
    stream_define_hook(vm, roots[6], "_write", "", 3, stream_transform_write);
    stream_define_hook(vm, roots[6], "_transform", "", 3, stream_default_transform);
    stream_define_hook(vm, roots[6], "_final", "final", 1, stream_transform_final);
    stream_define_hook(vm, roots[13], "_transform", "", 3, stream_pass_through_transform);

    MalValue base_on;
    if (stream_get(vm, roots[1], "on", &base_on)) {
        // The prototype supplies the base operation once, when Readable installs its wrappers.
        i32 slots = stream_is_native(vm, base_on, mal_node_events_on) ? 0 : 1;
        MalNativeFunctionObject *on = mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "on"), 2, stream_on, &base_on, slots);
        roots[12] = mal_value_from_native_function_object(on);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]),
                                  (const byte *) "on", roots[12], STREAM_METHOD);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]),
                                  (const byte *) "addListener", roots[12], STREAM_METHOD);
    }
    static const struct { const char *name; u32 flags; } flowing_listener_methods[] = {
        {"once", STREAM_LISTENER_ONCE}, {"prependListener", STREAM_LISTENER_PREPEND},
        {"prependOnceListener", STREAM_LISTENER_PREPEND | STREAM_LISTENER_ONCE},
    };
    for (usize i = 0; i < countof(flowing_listener_methods); i++) {
        const char *name = flowing_listener_methods[i].name;
        MalValue slots[] = {mal_value_new_undefined(),
            mal_value_from_i32((i32) flowing_listener_methods[i].flags)};
        if (!stream_get(vm, roots[1], name, &slots[0])) {
            break;
        }
        MalNativeFunctionObject *method = mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) name),
            2, stream_on, slots, countof(slots));
        roots[12] = mal_value_from_native_function_object(method);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]),
                                  (const byte *) name,
                                  roots[12], STREAM_METHOD);
    }
    static const char *const removal_methods[] = {"removeListener", "removeAllListeners"};
    for (usize i = 0; i < countof(removal_methods); i++) {
        MalValue slots[] = {mal_value_new_undefined(), mal_value_new_boolean(i != 0)};
        if (!stream_get(vm, roots[1], removal_methods[i], &slots[0])) break;
        i32 captured = i == 0 && stream_is_native(vm, slots[0], mal_node_events_remove_listener) ? 0 : countof(slots);
        roots[12] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) removal_methods[i]),
            i == 0 ? 2 : 1, stream_remove_listener, slots, captured));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]),
            (const byte *) removal_methods[i], roots[12], STREAM_METHOD);
        if (i == 0) {
            mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]),
                (const byte *) "off", roots[12], STREAM_METHOD);
        }
    }

    for (usize i = 0; i < countof(stream_state_getters); i++) {
        bool writable = stream_state_getters[i].name[0] == 'w';
        MalValue index = mal_value_from_i32((i32) i);
        MalObject *function_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
        MalString *name = mal_intrinsic_ascii(vm, (const byte *) stream_state_getters[i].name);
        MalNativeFunctionObject *getter;
        if (stream_state_getters[i].field == STREAM_FIELD_HIGH_WATER_MARK) {
            MalValue slots[] = {index, stream_static_key(vm, writable ? "_writableState" : "_readableState").value};
            getter = mal_native_function_object_new_getter_leaf(
                &vm->heap, function_proto, name, stream_state_getter, slots, countof(slots), stream_high_water_mark_leaf);
        } else {
            getter = mal_native_function_object_new_with_slots_arity(
                &vm->heap, function_proto, name, 0, stream_state_getter, &index, 1);
        }
        roots[12] = mal_value_from_native_function_object(getter);
        MalPropertyDesc accessor = {
            .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_CONFIGURABLE,
            .value = mal_value_new_undefined(),
            .getter = roots[12],
            .setter = mal_value_new_undefined(),
        };
        // Writable getters live on Writable.prototype and Duplex.prototype (Node copies them).
        if (writable) {
            mal_object_define_own(mal_value_to_object(roots[4]), stream_static_key(vm, stream_state_getters[i].name), &accessor);
            mal_object_define_own(mal_value_to_object(roots[5]), stream_static_key(vm, stream_state_getters[i].name), &accessor);
        } else {
            mal_object_define_own(mal_value_to_object(roots[3]), stream_static_key(vm, stream_state_getters[i].name), &accessor);
        }
    }
    roots[12] = stream_function(vm, "from", 2, stream_from);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[8]), "from", roots[12], STREAM_METHOD);
    roots[12] = stream_function(vm, "wrap", 2, stream_readable_wrap_fn);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[8]), "wrap", roots[12], STREAM_METHOD);
    // Node assigns an anonymous function: Duplex.from.name is "".
    roots[12] = stream_function(vm, "", 1, stream_duplex_from);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[10]), "from", roots[12], STREAM_METHOD);
    roots[12] = stream_function(vm, "toWeb", 1, stream_readable_to_web);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[8]), "toWeb", roots[12], STREAM_METHOD);
    roots[12] = stream_function(vm, "fromWeb", 2, stream_readable_from_web);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[8]), "fromWeb", roots[12], STREAM_METHOD);
    roots[12] = stream_function(vm, "toWeb", 1, stream_writable_to_web);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[9]), "toWeb", roots[12], STREAM_METHOD);
    roots[12] = stream_function(vm, "fromWeb", 2, stream_writable_from_web);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[9]), "fromWeb", roots[12], STREAM_METHOD);
    roots[12] = stream_function(vm, "toWeb", 1, stream_duplex_to_web);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[10]), "toWeb", roots[12], STREAM_METHOD);
    roots[12] = stream_function(vm, "fromWeb", 2, stream_duplex_from_web);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[10]), "fromWeb", roots[12], STREAM_METHOD);
    vm->node_stream_iterator_next = stream_iter_next;
    vm->node_stream_iterator_next_awaited = stream_iter_next_awaited;
    roots[12] = stream_function(vm, "[Symbol.asyncIterator]", 0, stream_async_iterator);
    MalPropertyDesc async_iterator = mal_intrinsic_data_desc(roots[12], STREAM_METHOD);
    mal_object_define_own(mal_value_to_object(roots[3]), mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &async_iterator);
    roots[12] = stream_function(vm, "iterator", 1, stream_iterator_method);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]), "iterator", roots[12], STREAM_METHOD);
    stream_define_operators(vm, mal_value_to_object(roots[3]), &roots[12]);

    static const char *export_names[] = {
        "Stream", "Readable", "Writable", "Duplex", "Transform",
    };
    for (usize i = 0; i < countof(export_names); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[7]),
                                  (const byte *) export_names[i], roots[7 + i],
                                  STREAM_VISIBLE);
        vm->intrinsics[stream_constructor_slots[i]] = roots[7 + i];
        vm->intrinsics[stream_prototype_slots[i]] = roots[2 + i];
    }
    mal_intrinsic_define_data(
        vm, mal_value_to_object(roots[7]), (const byte *) "PassThrough", roots[14],
        STREAM_VISIBLE);
    roots[16] = stream_function(vm, "finished", 3, stream_finished);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[7]),
                              (const byte *) "finished", roots[16],
                              STREAM_VISIBLE);
    roots[17] = stream_function(vm, "pipeline", 0, stream_pipeline);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[7]),
                              (const byte *) "pipeline", roots[17],
                              STREAM_VISIBLE);
    roots[18] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[19] = stream_function(
        vm, "finished", 2, stream_promises_finished);
    roots[20] = stream_function(
        vm, "pipeline", 0, stream_promises_pipeline);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[18]),
                              (const byte *) "finished", roots[19],
                              STREAM_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[18]),
                              (const byte *) "pipeline", roots[20],
                              STREAM_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[7]),
                              (const byte *) "promises", roots[18],
                              STREAM_VISIBLE);
    vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_PROMISES_MODULE] = roots[18];
    static const StreamMethod helpers[] = {
        {"isReadable", 1, stream_is_readable_fn}, {"isWritable", 1, stream_is_writable_fn},
        {"isErrored", 1, stream_is_errored_fn}, {"isDestroyed", 1, stream_is_destroyed_fn},
        {"isDisturbed", 1, stream_is_disturbed_fn}, {"destroy", 2, stream_destroy_fn},
        {"addAbortSignal", 2, stream_add_abort_signal}, {"duplexPair", 1, stream_duplex_pair},
        {"compose", 0, stream_compose},
        {"getDefaultHighWaterMark", 1, stream_get_default_hwm},
        {"setDefaultHighWaterMark", 2, stream_set_default_hwm},
    };
    for (usize i = 0; i < countof(helpers); i++) {
        roots[12] = stream_function(vm, helpers[i].name, helpers[i].length, helpers[i].callback);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[7]), (const byte *) helpers[i].name,
                                  roots[12], STREAM_VISIBLE);
    }
    stream_install_exports(vm, slots, count);
    mal_gc_unroot(&root);
}

void mal_host_install_node_stream_promises(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    mal_host_install_node_stream(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    MalValue module =
        vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_PROMISES_MODULE];
    if (!mal_value_is_undefined(module)) {
        mal_node_module_publish(vm, "node:stream/promises", slots, count, module);
    }
}

enum {
    CONSUME_TEXT,
    CONSUME_JSON,
    CONSUME_BUFFER,
    CONSUME_BYTES,
    CONSUME_ARRAY_BUFFER,
    CONSUME_BLOB,
};

static MalValue consume_concat(MalVm *vm, MalValue chunks) {
    MalValue roots[3] = {chunks, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    MalValue result = mal_value_new_undefined();
    if (mal_value_is_undefined(vm->intrinsics[MAL_INTRINSIC_NODE_BUFFER_CONSTRUCTOR])) {
        mal_node_buffer_ensure(vm);
    }
    roots[2] = vm->intrinsics[MAL_INTRINSIC_NODE_BUFFER_CONSTRUCTOR];
    MalArrayObject *list = mal_value_to_array_object(roots[0]);
    for (u32 i = 0; vm->completion.kind != MAL_COMPLETION_THROW && i < mal_array_object_length(list); i++) {
        MalValue chunk = stream_array_at(list, i);
        if (mal_value_is_typed_array_object(chunk)) continue;
        MalCompletion converted = stream_call_method(vm, roots[2], "from", &chunk, 1);
        if (converted.kind == MAL_COMPLETION_THROW) break;
        mal_array_object_store(list, mal_key_index(i), converted.value);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        MalCompletion joined = stream_call_method(vm, roots[2], "concat", roots, 1);
        if (joined.kind != MAL_COMPLETION_THROW) result = joined.value;
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue consume_finish(MalVm *vm, MalValue chunks, i32 kind) {
    MalValue roots[3] = {chunks, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    MalValue result = mal_value_new_undefined();
    if (kind == CONSUME_BLOB) {
        MalObject *fetch = mal_web_fetch_ensure(vm);
        if (fetch != nullptr) {
            MalCompletion made =
                mal_vm_construct_value(vm, mal_web_group_export(vm, fetch, "Blob"), roots, 1);
            if (made.kind != MAL_COMPLETION_THROW) result = made.value;
        }
        goto done;
    }
    roots[1] = consume_concat(vm, roots[0]);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_typed_array_object(roots[1])) goto done;
    MalTypedArrayObject *buffer = mal_value_to_typed_array_object(roots[1]);
    if (kind == CONSUME_BUFFER) {
        result = roots[1];
    } else if (kind == CONSUME_BYTES || kind == CONSUME_ARRAY_BUFFER) {
        MalValue args[3] = {mal_value_new_undefined(), mal_value_from_i32((i32) buffer->byte_offset),
            mal_value_from_i32((i32) mal_typed_array_object_length(buffer))};
        if (!stream_get(vm, roots[1], "buffer", &args[0])) goto done;
        roots[2] = args[0];
        if (kind == CONSUME_BYTES) {
            MalCompletion bytes = mal_vm_construct_value(
                vm, vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_CONSTRUCTOR], args, 3);
            if (bytes.kind != MAL_COMPLETION_THROW) result = bytes.value;
        } else {
            MalValue range[2] = {args[1], mal_value_from_i32((i32) (buffer->byte_offset
                + mal_typed_array_object_length(buffer)))};
            MalCompletion slice = stream_call_method(vm, roots[2], "slice", range, 2);
            if (slice.kind != MAL_COMPLETION_THROW) result = slice.value;
        }
    } else {
        MalCompletion text = stream_call_method(vm, roots[1], "toString", nullptr, 0);
        if (text.kind == MAL_COMPLETION_THROW) goto done;
        result = text.value;
        if (kind == CONSUME_JSON) {
            roots[2] = text.value;
            MalCompletion parsed = stream_call_method(vm, vm->intrinsics[MAL_INTRINSIC_JSON], "parse", &roots[2], 1);
            result = parsed.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : parsed.value;
        }
    }
done:
    mal_gc_unroot(&root);
    return result;
}

// Listener slots: 0 the chunk array, 1 the promise, 2 the consumer kind.
static MalValue consume_listener(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[4] = {mal_native_function_object_get_slot(function, 0),
        mal_native_function_object_get_slot(function, 1), mal_native_function_object_get_slot(function, 3),
        argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 4);
    MalPromiseObject *promise = mal_value_to_promise_object(roots[1]);
    i32 event = mal_value_to_i32(roots[2]);
    if (promise->state != MAL_PROMISE_PENDING) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (event == 0) {
        MalArrayObject *chunks = mal_value_to_array_object(roots[0]);
        mal_array_object_store(chunks, mal_key_index(mal_array_object_length(chunks)), roots[3]);
    } else if (event == 1) {
        MalValue result = consume_finish(vm, roots[0],
            mal_value_to_i32(mal_native_function_object_get_slot(function, 2)));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            MalValue error = vm->completion.value;
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
            mal_promise_reject(vm, promise, error);
        } else {
            mal_promise_fulfill(vm, promise, result);
        }
    } else {
        mal_promise_reject(vm, promise, roots[3]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue consume_stream(MalVm *vm, MalValue stream, i32 kind) {
    MalValue roots[4] = {stream, mal_value_new_undefined(), stream_new_array(vm), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 4);
    roots[1] = mal_value_from_object((MalObject *) mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalValue on;
    if (!mal_value_is_object(roots[0]) || !stream_get(vm, roots[0], "on", &on) || !mal_value_is_callable(on)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_node_throw_invalid_arg_type(vm, "stream", "an instance of Readable", roots[0]);
        }
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    static const char *const events[] = {"data", "end", "error"};
    for (i32 i = 0; i < 3 && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
        MalValue slots[4] = {roots[2], roots[1], mal_value_from_i32(kind), mal_value_from_i32(i)};
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) events[i]), 1, consume_listener, slots, 4));
        MalValue listen[2] = {mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) events[i])), roots[3]};
        stream_call_method(vm, roots[0], "on", listen, 2);
    }
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[1];
    mal_gc_unroot(&root);
    return result;
}

#define STREAM_CONSUMER(name, consumer_kind) \
    static MalValue name(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) { \
        (void) self; (void) nt; (void) callee; \
        return consume_stream(vm, argc > 0 ? args[0] : mal_value_new_undefined(), consumer_kind); \
    }

STREAM_CONSUMER(stream_consume_text, CONSUME_TEXT)
STREAM_CONSUMER(stream_consume_json, CONSUME_JSON)
STREAM_CONSUMER(stream_consume_buffer, CONSUME_BUFFER)
STREAM_CONSUMER(stream_consume_bytes, CONSUME_BYTES)
STREAM_CONSUMER(stream_consume_array_buffer, CONSUME_ARRAY_BUFFER)
STREAM_CONSUMER(stream_consume_blob, CONSUME_BLOB)

void mal_host_install_node_stream_consumers(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:stream/consumers", slots, count)) return;
    static const StreamMethod consumers[] = {
        {"arrayBuffer", 1, stream_consume_array_buffer}, {"blob", 1, stream_consume_blob},
        {"buffer", 1, stream_consume_buffer}, {"bytes", 1, stream_consume_bytes},
        {"text", 1, stream_consume_text}, {"json", 1, stream_consume_json},
    };
    MalValue roots[2] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    for (usize i = 0; i < countof(consumers); i++) {
        roots[1] = stream_function(vm, consumers[i].name, consumers[i].length, consumers[i].callback);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) consumers[i].name,
                                  roots[1], STREAM_VISIBLE);
    }
    mal_node_module_publish(vm, "node:stream/consumers", slots, count, roots[0]);
    mal_gc_unroot(&root);
}

void mal_host_install_node_stream_web(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:stream/web", slots, count)) return;
    static const char *const names[] = {
        "ReadableStream", "ReadableStreamDefaultReader", "ReadableStreamBYOBReader",
        "ReadableStreamBYOBRequest", "ReadableByteStreamController", "ReadableStreamDefaultController",
        "TransformStream", "TransformStreamDefaultController", "WritableStream",
        "WritableStreamDefaultWriter", "WritableStreamDefaultController", "ByteLengthQueuingStrategy",
        "CountQueuingStrategy", "TextEncoderStream", "TextDecoderStream", "CompressionStream",
        "DecompressionStream",
    };
    MalObject *streams = mal_web_compression_ensure(vm);
    if (streams == nullptr) return;
    MalValue roots[1] = {mal_value_from_object(mal_intrinsic_new_object(vm))};
    MalRootSpan root;
    mal_gc_root(&root, roots, 1);
    for (usize i = 0; i < countof(names); i++) {
        MalValue value = mal_web_group_export(vm, streams, names[i]);
        if (mal_value_is_undefined(value)) continue;
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) names[i],
                                  value, STREAM_VISIBLE);
    }
    MAL_NODE_MODULE_PUBLISH(vm, "node:stream/web", slots, count, roots[0], node_stream_web);
    mal_gc_unroot(&root);
}
