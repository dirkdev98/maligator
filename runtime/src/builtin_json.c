#include "builtin_members.h"
#include "builtin_json.h"

#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "arguments_object.h"
#include "builtin_array.h"
#include "checked_size.h"
#include "endian.h"
#include "error_text.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "number_text.h"
#include "object_ops.h"
#include "perf_stats.h"
#include "primitive_wrapper_object.h"
#include "property_iter.h"
#include "proxy_object.h"
#include "rooted_collection.h"
#include "shape.h"
#include "text_buffer.h"
#include "utf16.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

typedef struct MalJsonBuilder {
    MalVm *vm;
    MalTextBuffer buffer;
} MalJsonBuilder;

static bool mal_json_throw_string_length(MalVm *vm) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    return false;
}

static bool mal_json_builder_push(MalJsonBuilder *builder, c16 code_unit) {
    return mal_text_buffer_push(&builder->buffer, code_unit) == MAL_TEXT_BUFFER_OK ||
        mal_json_throw_string_length(builder->vm);
}

static bool mal_json_builder_push_ascii(MalJsonBuilder *builder, const byte *text) {
    return mal_text_buffer_append_ascii(&builder->buffer, text) == MAL_TEXT_BUFFER_OK ||
        mal_json_throw_string_length(builder->vm);
}

static bool mal_json_builder_push_units(
    MalJsonBuilder *builder, const c16 *code_units, usize length
) {
    return mal_text_buffer_append_units(
        &builder->buffer, code_units, length) == MAL_TEXT_BUFFER_OK ||
        mal_json_throw_string_length(builder->vm);
}

static bool mal_json_builder_push_string(MalJsonBuilder *builder, const MalString *string) {
    return mal_text_buffer_append_string(
        &builder->buffer, string) == MAL_TEXT_BUFFER_OK ||
        mal_json_throw_string_length(builder->vm);
}

static bool mal_json_builder_push_segment(
    MalJsonBuilder *builder, const MalStringSegment *segment,
    usize offset, usize length
) {
    MalTextBufferStatus status = segment->latin1
        ? mal_text_buffer_append_latin1(
            &builder->buffer, segment->latin1_units + offset, length)
        : mal_text_buffer_append_units(
            &builder->buffer, segment->utf16_units + offset, length);
    return status == MAL_TEXT_BUFFER_OK ||
        mal_json_throw_string_length(builder->vm);
}

static bool mal_json_builder_push_unicode_escape(
    MalJsonBuilder *builder, c16 code_unit
) {
    static const byte hex_digits[] = "0123456789abcdef";
    byte escaped[7] = {
        '\\', 'u', hex_digits[code_unit >> 12],
        hex_digits[(code_unit >> 8) & 0xf],
        hex_digits[(code_unit >> 4) & 0xf], hex_digits[code_unit & 0xf], 0,
    };
    return mal_json_builder_push_ascii(builder, escaped);
}

static __attribute__((noinline)) bool mal_json_builder_push_escape(MalJsonBuilder *builder, c16 code_unit) {
    u8 escaped[2] = {'\\', 0};
    switch (code_unit) {
        case '"':
        case '\\': escaped[1] = (u8) code_unit; break;
        case '\b': escaped[1] = 'b'; break;
        case '\f': escaped[1] = 'f'; break;
        case '\n': escaped[1] = 'n'; break;
        case '\r': escaped[1] = 'r'; break;
        case '\t': escaped[1] = 't'; break;
        default: return mal_json_builder_push_unicode_escape(builder, code_unit);
    }
    return mal_text_buffer_append_latin1(
        &builder->buffer, escaped, sizeof(escaped)) == MAL_TEXT_BUFFER_OK ||
        mal_json_throw_string_length(builder->vm);
}

static bool mal_json_word_has_zero(u64 word) {
    return ((word - UINT64_C(0x0101010101010101)) & ~word &
        UINT64_C(0x8080808080808080)) != 0;
}

/** Whether none of eight Latin-1 units is a control character, a quote or a backslash. */
static inline bool mal_json_latin1_word_is_plain(u64 word) {
    bool control = ((word - UINT64_C(0x2020202020202020)) & ~word &
        UINT64_C(0x8080808080808080)) != 0;
    return !control &&
        !mal_json_word_has_zero(word ^ UINT64_C(0x2222222222222222)) &&
        !mal_json_word_has_zero(word ^ UINT64_C(0x5c5c5c5c5c5c5c5c));
}

static usize mal_json_latin1_safe_run(const u8 *units, usize length) {
    usize position = 0;
    while (length - position >= sizeof(u64)) {
        u64 word;
        memcpy(&word, units + position, sizeof(word));
        if (!mal_json_latin1_word_is_plain(word)) break;
        position += sizeof(word);
    }
    while (position < length && units[position] >= 0x20 &&
        units[position] != '"' && units[position] != '\\') {
        position++;
    }
    return position;
}

typedef u8 MalJsonBlock __attribute__((vector_size(16)));

/**
 * Copies units up to the first that needs an escape and gives how many those are. It may
 * write more, so `to` has room for all `length` of them.
 */
static usize mal_json_copy_plain_latin1(u8 *to, const u8 *units, usize length) {
    if (length < sizeof(MalJsonBlock)) {
        if (length >= sizeof(u64)) {
            u64 first, last;
            memcpy(&first, units, sizeof(first));
            memcpy(&last, units + length - sizeof(last), sizeof(last));
            memcpy(to, &first, sizeof(first));
            memcpy(to + length - sizeof(last), &last, sizeof(last));
            if (mal_json_latin1_word_is_plain(first) && mal_json_latin1_word_is_plain(last)) return length;
        }
        usize position = 0;
        while (position < length && units[position] >= 0x20 &&
            units[position] != '"' && units[position] != '\\') {
            to[position] = units[position];
            position++;
        }
        return position;
    }
    usize last = length - sizeof(MalJsonBlock);
    for (usize i = 0;; i += sizeof(MalJsonBlock)) {
        // The last block overlaps the one before it, in which nothing needs an escape.
        usize at = i < last ? i : last;
        MalJsonBlock block;
        memcpy(&block, units + at, sizeof(block));
        memcpy(to + at, &block, sizeof(block));
        MalJsonBlock escaped = (MalJsonBlock) ((block < 0x20) | (block == '"') | (block == '\\'));
        u64 words[2];
        memcpy(words, &escaped, sizeof(words));
        if ((words[0] | words[1]) != 0) {
            return at + (usize) (words[0] != 0 ? __builtin_ctzll(words[0]) : 64 + __builtin_ctzll(words[1])) / 8;
        }
        if (at == last) return length;
    }
}

static bool mal_json_halfword_has_zero(u64 word) {
    return ((word - UINT64_C(0x0001000100010001)) & ~word &
        UINT64_C(0x8000800080008000)) != 0;
}

static usize mal_json_utf16_unescaped_run(const c16 *units, usize length) {
    usize position = 0;
    while (length - position >= sizeof(u64) / sizeof(c16)) {
        u64 word;
        memcpy(&word, units + position, sizeof(word));
        bool control = ((word - UINT64_C(0x0020002000200020)) & ~word &
            UINT64_C(0x8000800080008000)) != 0;
        if (control ||
            mal_json_halfword_has_zero(word ^ UINT64_C(0x0022002200220022)) ||
            mal_json_halfword_has_zero(word ^ UINT64_C(0x005c005c005c005c))) break;
        position += sizeof(u64) / sizeof(c16);
    }
    while (position < length && units[position] >= 0x20 &&
        units[position] != '"' && units[position] != '\\') {
        position++;
    }
    return position;
}

/**
 * Whether none of four UTF-16 units needs an escape or surrogate pairing: no control
 * character, quote, backslash or surrogate.
 */
static inline bool mal_json_utf16_word_is_plain(u64 word) {
    bool control = ((word - UINT64_C(0x0020002000200020)) & ~word &
        UINT64_C(0x8000800080008000)) != 0;
    return !control &&
        !mal_json_halfword_has_zero(word ^ UINT64_C(0x0022002200220022)) &&
        !mal_json_halfword_has_zero(word ^ UINT64_C(0x005c005c005c005c)) &&
        !mal_json_halfword_has_zero(
            (word & UINT64_C(0xf800f800f800f800)) ^ UINT64_C(0xd800d800d800d800));
}

/**
 * Copies units into a two-byte buffer up to the first that needs an escape or surrogate
 * pairing and gives how many those are. It may write more, so `to` has room for all.
 */
static usize mal_json_copy_plain_to_utf16(c16 *to, const MalStringSegment *segment, usize offset, usize length) {
    typedef u8 Narrow __attribute__((vector_size(8)));
    typedef u16 Block __attribute__((vector_size(16)));
    usize step = length < 8 ? 1 : 8;
    usize last = length - step;
    for (usize i = 0;; i += step) {
        usize at = i < last ? i : last;
        Block block = {' ', ' ', ' ', ' ', ' ', ' ', ' ', ' '};
        if (step == 1) {
            block[0] = mal_string_segment_code_unit_at(segment, offset + at);
            to[at] = block[0];
        } else {
            if (segment->latin1) {
                Narrow narrow;
                memcpy(&narrow, segment->latin1_units + offset + at, sizeof(narrow));
                block = __builtin_convertvector(narrow, Block);
            } else {
                memcpy(&block, segment->utf16_units + offset + at, sizeof(block));
            }
            memcpy(to + at, &block, sizeof(block));
        }
        Block escaped = (Block) ((block < 0x20) | (block == '"') | (block == '\\') | ((block & 0xf800) == 0xd800));
        u64 words[2];
        memcpy(words, &escaped, sizeof(words));
        if ((words[0] | words[1]) != 0) {
            return at + (usize) (words[0] != 0 ? __builtin_ctzll(words[0]) : 64 + __builtin_ctzll(words[1])) / 16;
        }
        if (at == last) return length;
    }
}

// A high surrogate ending one leaf pairs with a low surrogate starting the next.
static bool mal_json_builder_push_quoted_segment(
    MalJsonBuilder *builder, const MalStringSegment *segment, c16 *pending_high
) {
    if (segment->latin1) MAL_PERF_ADD(json_quote_latin1_code_units, segment->length);
    usize position = 0;
    if (*pending_high != 0) {
        c16 first = mal_string_segment_code_unit_at(segment, 0);
        bool ok;
        if (first >= 0xdc00 && first <= 0xdfff) {
            c16 pair[2] = {*pending_high, first};
            ok = mal_json_builder_push_units(builder, pair, 2);
            position++;
        } else {
            ok = mal_json_builder_push_unicode_escape(builder, *pending_high);
        }
        *pending_high = 0;
        if (!ok) return false;
    }
    while (position < segment->length) {
        MalTextBuffer *buffer = &builder->buffer;
        usize rest = segment->length - position;
        bool utf16 = buffer->utf16 || !segment->latin1;
        // Escapes only add units, so text that has no room without them fails either way.
        if ((!mal_text_buffer_fits(buffer, rest) || utf16 != buffer->utf16) &&
            (utf16 ? mal_text_buffer_reserve_utf16(buffer, rest)
                : mal_text_buffer_reserve(buffer, rest)) != MAL_TEXT_BUFFER_OK)
            return mal_json_throw_string_length(builder->vm);
        usize copied = utf16
            ? mal_json_copy_plain_to_utf16((c16 *) buffer->data + buffer->length, segment, position, rest)
            : mal_json_copy_plain_latin1(
                (u8 *) buffer->data + buffer->length, segment->latin1_units + position, rest);
        buffer->length += copied;
        position += copied;
        if (position == segment->length) break;
        c16 unit = mal_string_segment_code_unit_at(segment, position++);
        if (unit >= 0xd800 && unit <= 0xdbff) {
            if (position == segment->length) {
                *pending_high = unit;
                break;
            }
            c16 next = mal_string_segment_code_unit_at(segment, position);
            if (next >= 0xdc00 && next <= 0xdfff) {
                c16 pair[2] = {unit, next};
                if (!mal_json_builder_push_units(builder, pair, 2)) return false;
                position++;
                continue;
            }
        }
        // Escapes often come together, where looking for a plain run after each would dominate.
        while (true) {
            if (!mal_json_builder_push_escape(builder, unit)) return false;
            if (position == segment->length) return true;
            unit = mal_string_segment_code_unit_at(segment, position);
            if (unit >= 0x20 && unit != '"' && unit != '\\') break;
            position++;
        }
    }
    return true;
}

static bool mal_json_builder_push_quoted(MalJsonBuilder *builder, const MalString *string) {
    // Even unescaped content needs both quotes; reject before traversing or
    // copying a rope whose minimum output cannot fit.
    usize remaining = MAL_STRING_MAX_CODE_UNITS - builder->buffer.length;
    if (remaining < 2 || mal_string_length(string) > remaining - 2)
        return mal_json_throw_string_length(builder->vm);
    if (!mal_json_builder_push(builder, '"')) return false;
    c16 pending_high = 0;
    bool ok = true;
    MalStringSegment whole = {
        .latin1 = true, .length = mal_string_length(string), .latin1_units = mal_string_contiguous_latin1(string),
    };
    if (whole.latin1_units != nullptr ||
        mal_string_try_get_segment(string, 0, mal_string_length(string), &whole)) {
        ok = mal_json_builder_push_quoted_segment(builder, &whole, &pending_high);
    } else {
        MalStringIterator iterator;
        MalStringSegment segment;
        mal_string_iterator_init(&iterator, string, 0, mal_string_length(string));
        while (ok && mal_string_iterator_next(&iterator, &segment)) {
            ok = mal_json_builder_push_quoted_segment(builder, &segment, &pending_high);
        }
        mal_string_iterator_dispose(&iterator);
    }
    if (ok && pending_high != 0) {
        ok = mal_json_builder_push_unicode_escape(builder, pending_high);
    }
    return ok && mal_json_builder_push(builder, '"');
}

typedef struct MalJsonPointerEntry {
    const void *key;
    void *value;
} MalJsonPointerEntry;

#define MAL_JSON_POINTER_INLINE_CAPACITY 16

// Most serializations touch a few shapes, prototypes and nesting levels, so the
// first table lives in the map itself; move a map with mal_json_pointer_move.
typedef struct MalJsonPointerMap {
    MalJsonPointerEntry *entries;
    usize capacity;
    usize count;
    usize used;
    MalJsonPointerEntry inline_entries[MAL_JSON_POINTER_INLINE_CAPACITY];
} MalJsonPointerMap;

// The first insert zeroes the inline table, so an empty map leaves it untouched.
static void mal_json_pointer_init(MalJsonPointerMap *map) {
    map->entries = nullptr;
    map->capacity = 0;
    map->count = 0;
    map->used = 0;
}

// Most stringify calls leave several maps unused; a free(nullptr) still costs a libc call.
static void mal_json_pointer_dispose(MalJsonPointerMap *map) {
    if (map->entries != nullptr && map->entries != map->inline_entries) free(map->entries);
}

static void mal_json_pointer_move(MalJsonPointerMap *to, MalJsonPointerMap *from) {
    mal_json_pointer_dispose(to);
    if (from->entries == from->inline_entries) {
        memcpy(to->inline_entries, from->inline_entries, sizeof(from->inline_entries));
        to->entries = to->inline_entries;
    } else {
        to->entries = from->entries;
    }
    to->capacity = from->capacity;
    to->count = from->count;
    to->used = from->used;
    mal_json_pointer_init(from);
}

static usize mal_json_pointer_hash(const void *pointer) {
    u64 bits = (u64) (uintptr_t) pointer;
    bits ^= bits >> 33;
    bits *= UINT64_C(0xff51afd7ed558ccd);
    bits ^= bits >> 33;
    return (usize) bits;
}

static MalJsonPointerEntry *mal_json_pointer_find(
    MalJsonPointerMap *map, const void *key
) {
    if (map->capacity == 0) return nullptr;
    usize slot = mal_json_pointer_hash(key) & (map->capacity - 1);
    while (map->entries[slot].key != nullptr) {
        if (map->entries[slot].key == key) return &map->entries[slot];
        slot = (slot + 1) & (map->capacity - 1);
    }
    return nullptr;
}

static void mal_json_pointer_insert(
    MalJsonPointerMap *map, const void *key, void *value
) {
    if (map->used >= map->capacity - map->capacity / 4) {
        usize capacity = map->capacity == 0 ? 16 : map->capacity;
        if (map->count >= capacity / 2) {
            if (capacity > SIZE_MAX / 2) abort();
            capacity *= 2;
        }
        if (capacity > SIZE_MAX / sizeof(MalJsonPointerEntry)) abort();
        MalJsonPointerEntry *entries;
        if (map->capacity == 0 && capacity == MAL_JSON_POINTER_INLINE_CAPACITY) {
            entries = map->inline_entries;
            memset(entries, 0, sizeof(map->inline_entries));
        } else {
            entries = calloc(capacity, sizeof(*entries));
            if (entries == nullptr) abort();
        }
        for (usize i = 0; i < map->capacity; i++) {
            MalJsonPointerEntry entry = map->entries[i];
            if (entry.key == nullptr) continue;
            usize slot = mal_json_pointer_hash(entry.key) & (capacity - 1);
            while (entries[slot].key != nullptr) slot = (slot + 1) & (capacity - 1);
            entries[slot] = entry;
        }
        mal_json_pointer_dispose(map);
        map->entries = entries;
        map->capacity = capacity;
        map->used = map->count;
    }
    usize slot = mal_json_pointer_hash(key) & (map->capacity - 1);
    while (map->entries[slot].key != nullptr) {
        if (map->entries[slot].key == key) {
            map->entries[slot].value = value;
            return;
        }
        slot = (slot + 1) & (map->capacity - 1);
    }
    if (map->entries[slot].key == nullptr) map->used++;
    map->entries[slot] = (MalJsonPointerEntry) {.key = key, .value = value};
    map->count++;
}

static void mal_json_pointer_remove(MalJsonPointerMap *map, const void *key) {
    MalJsonPointerEntry *entry = mal_json_pointer_find(map, key);
    if (entry == nullptr) return;
    usize mask = map->capacity - 1;
    usize hole = (usize) (entry - map->entries);
    usize next = (hole + 1) & mask;
    while (map->entries[next].key != nullptr) {
        usize home = mal_json_pointer_hash(map->entries[next].key) & mask;
        if (((next - home) & mask) >= ((next - hole) & mask)) {
            map->entries[hole] = map->entries[next];
            hole = next;
        }
        next = (next + 1) & mask;
    }
    map->entries[hole] = (MalJsonPointerEntry) {0};
    map->count--;
    map->used--;
}

/* A property being written. Links live in the frames of the serializer. */
typedef struct MalJsonLink {
    const struct MalJsonLink *outer;
    // The key, undefined for an array's index, and the holder. Rooted.
    const MalValue *names;
    u32 index;
} MalJsonLink;

typedef struct MalJsonState {
    MalVm *vm;
    MalValue replacer_fn;
    bool has_property_list;
    MalRootedValueList property_list;
    const c16 *gap;
    const u8 *latin1_gap;
    usize gap_length;
    MalJsonPointerMap active;
    // The way to the value being written: links, innermost first, then the frames of the
    // plain traversal that the outermost link continues.
    const MalJsonLink *path;
    const struct MalJsonPlainState *plain;
} MalJsonState;

// Result of attempting to serialize a property: omitted (no output), written, or
// an abrupt throw (vm->completion holds the error).
typedef enum MalJsonResult {
    MAL_JSON_OMITTED,
    MAL_JSON_WROTE,
    MAL_JSON_THROW,
} MalJsonResult;

static bool mal_json_is_number(MalValue value) {
    return mal_ops_is_number(value);
}

static MalJsonResult mal_json_serialize_property(MalJsonState *state, MalJsonBuilder *builder, MalKey get_key, MalValue key_string, MalValue holder, usize depth);
static MalJsonResult mal_json_serialize_value(MalJsonState *state, MalJsonBuilder *builder, MalKey get_key, MalValue key_string, MalValue holder, MalValue value, usize depth);

static MalJsonResult mal_json_serialize_member(
    MalJsonState *state, MalJsonBuilder *builder, MalKey get_key,
    MalValue key_string, MalValue holder, bool has_value, MalValue value,
    usize depth, bool any);

/** Reserve indentation once; narrow gaps need no UTF-16 scan on each append. */
static bool mal_json_push_indent(MalJsonState *state, MalJsonBuilder *builder, usize depth) {
    if (state->gap_length == 0) {
        return true;
    }
    usize gap_units;
    usize extra;
    if (!mal_checked_size_multiply(
            depth, state->gap_length, MAL_STRING_MAX_CODE_UNITS, &gap_units) ||
        !mal_checked_size_add(gap_units, 1, MAL_STRING_MAX_CODE_UNITS, &extra)) {
        return mal_json_throw_string_length(state->vm);
    }
    MalTextBuffer *buffer = &builder->buffer;
    MalTextBufferStatus status = state->latin1_gap != nullptr
        ? mal_text_buffer_reserve(buffer, extra)
        : mal_text_buffer_reserve_utf16(buffer, extra);
    if (status != MAL_TEXT_BUFFER_OK) return mal_json_throw_string_length(state->vm);
    if (buffer->utf16) {
        c16 *out = (c16 *) buffer->data + buffer->length;
        *out++ = '\n';
        for (usize i = 0; i < depth; i++) {
            mal_text_buffer_copy_bytes(out, state->gap, state->gap_length * sizeof(c16));
            out += state->gap_length;
        }
    } else {
        u8 *out = (u8 *) buffer->data + buffer->length;
        *out++ = '\n';
        for (usize i = 0; i < depth; i++) {
            mal_text_buffer_copy_bytes(out, state->latin1_gap, state->gap_length);
            out += state->gap_length;
        }
    }
    buffer->length += extra;
    return true;
}

// Shallow inputs need no heap-frame allocation. A subtree that
// reaches this threshold or the fiber's stack margin continues on heap frames.
static inline bool mal_json_use_heap_frames(MalVm *vm, usize depth) {
    return depth >= 16 || (vm->stack_limit != 0 &&
        (uptr) __builtin_frame_address(0) < vm->stack_limit);
}

static void mal_json_throw_circular(MalJsonState *state, MalValue start);

static bool mal_json_stack_push(MalJsonState *state, MalValue value) {
    MalObject *object = mal_value_to_object(value);
    if (mal_json_pointer_find(&state->active, object) != nullptr) {
        mal_json_throw_circular(state, value);
        return false;
    }
    // The serializing frame roots every active object across callback reentry.
    mal_json_pointer_insert(&state->active, object, nullptr);
    return true;
}

/** SerializeJSONArray. */
static MalJsonResult mal_json_serialize_array(MalJsonState *state, MalJsonBuilder *builder, MalValue value, usize depth) {
    MalVm *vm = state->vm;
    if (!mal_json_stack_push(state, value)) {
        return MAL_JSON_THROW;
    }

    u32 length;
    if (!mal_builtin_array_this_length(vm, value, &length)) {
        return MAL_JSON_THROW;
    }

    if (!mal_json_builder_push(builder, '[')) {
        return MAL_JSON_THROW;
    }
    for (u32 index = 0; index < length; index++) {
        if (index > 0 && !mal_json_builder_push(builder, ',')) {
            return MAL_JSON_THROW;
        }
        if (!mal_json_push_indent(state, builder, depth + 1)) {
            return MAL_JSON_THROW;
        }

        MalKey get_key = mal_key_index(index);
        MalJsonResult result = mal_json_serialize_property(
            state, builder, get_key, mal_value_new_undefined(), value,
            depth + 1);
        if (result == MAL_JSON_THROW) {
            return MAL_JSON_THROW;
        }
        if (result == MAL_JSON_OMITTED) {
            // undefined / function / symbol elements serialize as null.
            if (!mal_json_builder_push_ascii(builder, "null")) {
                return MAL_JSON_THROW;
            }
        }
    }
    if (length > 0 && !mal_json_push_indent(state, builder, depth)) {
        return MAL_JSON_THROW;
    }
    if (!mal_json_builder_push(builder, ']')) {
        return MAL_JSON_THROW;
    }

    mal_json_pointer_remove(&state->active, mal_value_to_object(value));
    return MAL_JSON_WROTE;
}

/** SerializeJSONObject. */
static MalJsonResult mal_json_serialize_object(MalJsonState *state, MalJsonBuilder *builder, MalValue value, usize depth) {
    MalVm *vm = state->vm;
    if (!mal_json_stack_push(state, value)) {
        return MAL_JSON_THROW;
    }

    if (!mal_json_builder_push(builder, '{')) {
        return MAL_JSON_THROW;
    }
    bool any = false;

    bool ok = true;
    if (state->has_property_list) {
        for (usize i = 0; i < state->property_list.count && ok; i++) {
            MalValue key = state->property_list.values[i];
            // Canonicalize so a numeric key string ("0") resolves to the holder's
            // integer-indexed property rather than a missing string key.
            MalKey get_key;
            mal_vm_to_property_query(vm, key, &get_key);
            MalJsonResult result = mal_json_serialize_member(
                state, builder, get_key, key, value, false,
                mal_value_new_undefined(), depth + 1, any);
            if (result == MAL_JSON_THROW) {
                ok = false;
                break;
            }
            if (result == MAL_JSON_OMITTED) continue;
            any = true;
        }
    } else {
        // K is EnumerableOwnProperties(value, KEY): snapshot [[OwnPropertyKeys]],
        // then resolve every enumerable own String key via [[GetOwnProperty]]
        // BEFORE any Get. Filtering and serialization must not interleave: a
        // getter run while serializing an earlier key may delete or redefine a
        // later key, but that key is already fixed in K, so SerializeJSONProperty
        // still Gets it (undefined for a deleted property) and runs the replacer.
        // Deferring the enumerability check into the loop would instead drop the
        // deleted key and would reorder Proxy getOwnPropertyDescriptor traps after
        // get traps.
        MalObject *object = mal_value_to_object(value);
        const MalShape *shape_snapshot = nullptr;
        if (object->header.type == MAL_HEAP_OBJECT &&
            !mal_object_has_public_overflow(object) && mal_object_shape(object) != nullptr) {
            shape_snapshot = mal_object_shape(object);
            for (u32 i = 0; i < shape_snapshot->inline_count; i++) {
                // Shaped private elements are never enumerable, so the snapshot skips them.
                MalValue key = shape_snapshot->props[i].key;
                if (!mal_value_is_string(key) &&
                    !(mal_value_is_symbol(key) && mal_symbol_is_private(mal_value_to_symbol(key)))) {
                    shape_snapshot = nullptr;
                    break;
                }
            }
        }

        MalRootedKeySnapshot own_keys = {0};
        MalRootedKeySnapshot keys = {0};
        bool has_rooted_snapshots = shape_snapshot == nullptr;
        if (has_rooted_snapshots) {
            mal_rooted_key_snapshot_init(&own_keys);
            mal_rooted_key_snapshot_init(&keys);
        }

        if (shape_snapshot == nullptr && object->header.type == MAL_HEAP_OBJECT) {
            // A plain ordinary object exposes exactly its shape/table properties.
            // Snapshot their already-available descriptors directly; exotics and
            // proxies retain the full [[OwnPropertyKeys]]/[[GetOwnProperty]] path.
            MalPropertyIter iter;
            mal_property_iter_init(
                &iter, object, MAL_PROPERTY_ITER_OWN_PROPERTY_ORDER);
            MalKey key;
            MalPropertyDesc desc;
            while (mal_property_iter_next(&iter, &key, &desc)) {
                if (key.kind != MAL_KEY_SYMBOL &&
                    (desc.flags & MAL_PROPERTY_ENUMERABLE)) {
                    mal_rooted_key_snapshot_append(&keys, key);
                }
            }
        } else if (shape_snapshot == nullptr) {
            ok = mal_rooted_key_snapshot_own_keys(vm, value, &own_keys);
            for (usize i = 0; ok && i < own_keys.count; i++) {
                if (own_keys.keys[i].kind == MAL_KEY_SYMBOL) {
                    continue;
                }
                bool present;
                MalPropertyDesc desc;
                if (!mal_vm_get_own_property(
                        vm, value, own_keys.keys[i], &present, &desc)) {
                    ok = false;
                    break;
                }
                if (present && (desc.flags & MAL_PROPERTY_ENUMERABLE)) {
                    mal_rooted_key_snapshot_append(
                        &keys, own_keys.keys[i]);
                }
            }
        }
        usize key_count = shape_snapshot != nullptr
            ? shape_snapshot->inline_count
            : keys.count;
        for (usize i = 0; ok && i < key_count; i++) {
            MalKey key;
            MalValue key_string;
            if (shape_snapshot != nullptr) {
                const MalShapeProp *prop = &shape_snapshot->props[i];
                if ((prop->attrs & MAL_PROPERTY_ENUMERABLE) == 0) {
                    continue;
                }
                key = mal_key_from_value(prop->key);
                key_string = prop->key;
            } else {
                key = keys.keys[i];
                key_string = mal_value_from_string(
                    mal_ops_to_string(&vm->heap, key.value));
            }
            bool direct = shape_snapshot != nullptr &&
                mal_object_shape(object) == shape_snapshot &&
                !(shape_snapshot->props[i].attrs & MAL_PROPERTY_ACCESSOR) &&
                !mal_object_has_public_overflow(object);
            MalJsonResult result = mal_json_serialize_member(
                state, builder, key, key_string, value, direct,
                direct ? mal_object_field_load(object, shape_snapshot->props[i].slot)
                    : mal_value_new_undefined(), depth + 1, any);
            if (result == MAL_JSON_THROW) {
                ok = false;
                break;
            }
            if (result == MAL_JSON_OMITTED) continue;
            any = true;
        }
        if (has_rooted_snapshots) {
            // Root spans are stack-linked: unwind the snapshots in reverse order.
            mal_rooted_key_snapshot_dispose(&keys);
            mal_rooted_key_snapshot_dispose(&own_keys);
        }
    }

    if (!ok) {
        return MAL_JSON_THROW;
    }

    if (any && !mal_json_push_indent(state, builder, depth)) {
        return MAL_JSON_THROW;
    }
    if (!mal_json_builder_push(builder, '}')) {
        return MAL_JSON_THROW;
    }

    mal_json_pointer_remove(&state->active, mal_value_to_object(value));
    return MAL_JSON_WROTE;
}

/**
 * SerializeJSONProperty(state, key, holder): Get(holder, key), apply toJSON and
 * the replacer function, unwrap primitive wrappers, then serialize. Writes the
 * serialization into `builder`; returns OMITTED for values JSON drops entirely
 * (undefined, callables, symbols) and THROW on an abrupt completion.
 */
static MalJsonResult mal_json_serialize_property(MalJsonState *state, MalJsonBuilder *builder, MalKey get_key, MalValue key_string, MalValue holder, usize depth) {
    MalVm *vm = state->vm;

    MalValue value;
    if (!mal_vm_get_property(vm, holder, get_key, &value)) {
        return MAL_JSON_THROW;
    }

    return mal_json_serialize_value(
        state, builder, get_key, key_string, holder, value, depth);
}

static MalValue mal_json_materialize_key_string(
    MalVm *vm, MalKey get_key, MalValue key_string
) {
    if (!mal_value_is_undefined(key_string)) {
        return key_string;
    }
    return mal_value_from_string(mal_ops_to_string(
        &vm->heap, mal_value_from_u32(mal_key_index_value(get_key))));
}

static bool mal_json_prepare_value(
    MalJsonState *state, MalKey get_key, MalValue key_string,
    MalValue holder, MalValue *value
) {
    MalVm *vm = state->vm;
    if (mal_value_is_object(*value) || mal_value_is_bigint(*value)) {
        MalValue to_json;
        if (!mal_vm_get_property(vm, *value, mal_intrinsic_static_string_key(vm, "toJSON"), &to_json)) {
            return false;
        }
        if (mal_value_is_callable(to_json)) {
            key_string = mal_json_materialize_key_string(vm, get_key, key_string);
            MalCompletion completion = mal_vm_call_value(vm, to_json, *value, &key_string, 1);
            if (completion.kind == MAL_COMPLETION_THROW) return false;
            *value = completion.value;
        }
    }
    if (mal_value_is_callable(state->replacer_fn)) {
        key_string = mal_json_materialize_key_string(vm, get_key, key_string);
        MalValue replacer_args[2] = {key_string, *value};
        MalCompletion completion = mal_vm_call_builtin_callback(
            vm, state->replacer_fn, holder, replacer_args, 2);
        if (completion.kind == MAL_COMPLETION_THROW) return false;
        *value = completion.value;
    }
    if (mal_value_is_primitive_wrapper(*value)) {
        MalPrimitiveWrapperKind kind = mal_value_to_primitive_wrapper(*value)->kind;
        if (kind == MAL_PRIMITIVE_WRAPPER_NUMBER) {
            f64 number;
            if (!mal_vm_to_number(vm, *value, &number)) return false;
            *value = mal_ops_number_value(number);
        } else if (kind == MAL_PRIMITIVE_WRAPPER_STRING) {
            MalString *string;
            if (!mal_vm_to_string(vm, *value, &string)) return false;
            *value = mal_value_from_string(string);
        } else if (kind == MAL_PRIMITIVE_WRAPPER_BOOLEAN || kind == MAL_PRIMITIVE_WRAPPER_BIGINT) {
            *value = mal_value_to_primitive_wrapper(*value)->primitive_data;
        }
    }
    return true;
}

static bool mal_json_value_is_omitted(MalValue value) {
    return !mal_value_is_null(value) && !mal_value_is_boolean(value) &&
        !mal_value_is_string(value) && !mal_json_is_number(value) &&
        !mal_value_is_bigint(value) &&
        (!mal_value_is_object(value) || mal_value_is_callable(value));
}

static MalJsonResult mal_json_serialize_heap(
    MalJsonState *state, MalJsonBuilder *builder, MalValue value, usize depth);

static MalJsonResult mal_json_serialize_prepared(
    MalJsonState *state, MalJsonBuilder *builder, MalValue value, usize depth
) {
    MalVm *vm = state->vm;
    // A JSON.rawJSON object is emitted verbatim from its "rawJSON" text.
    if (mal_value_is_object(value) && mal_value_to_object(value)->is_raw_json) {
        MalValue raw;
        if (!mal_vm_get_property(vm, value, mal_intrinsic_string_key(vm, "rawJSON"), &raw)) {
            return MAL_JSON_THROW;
        }
        return mal_json_builder_push_string(builder, mal_value_to_string(raw))
            ? MAL_JSON_WROTE : MAL_JSON_THROW;
    }

    if (mal_value_is_null(value)) {
        return mal_json_builder_push_ascii(builder, "null")
            ? MAL_JSON_WROTE : MAL_JSON_THROW;
    }
    if (mal_value_is_boolean(value)) {
        return mal_json_builder_push_ascii(
            builder, mal_value_to_boolean(value) ? "true" : "false")
            ? MAL_JSON_WROTE : MAL_JSON_THROW;
    }
    if (mal_value_is_string(value)) {
        return mal_json_builder_push_quoted(builder, mal_value_to_string(value))
            ? MAL_JSON_WROTE : MAL_JSON_THROW;
    }
    if (mal_value_is_bigint(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Do not know how to serialize a BigInt");
        return MAL_JSON_THROW;
    }
    if (mal_json_is_number(value)) {
        f64 number = mal_ops_to_number(value);
        if (isfinite(number)) {
            if (mal_text_buffer_append_number(&builder->buffer, value) != MAL_TEXT_BUFFER_OK) {
                mal_json_throw_string_length(vm);
                return MAL_JSON_THROW;
            }
        } else {
            if (!mal_json_builder_push_ascii(builder, "null")) {
                return MAL_JSON_THROW;
            }
        }
        return MAL_JSON_WROTE;
    }
    if (mal_value_is_object(value) && !mal_value_is_callable(value)) {
        if (mal_json_use_heap_frames(vm, depth))
            return mal_json_serialize_heap(state, builder, value, depth);
        bool is_array;
        if (!mal_vm_is_array(vm, value, &is_array)) {
            return MAL_JSON_THROW;
        }
        return is_array
            ? mal_json_serialize_array(state, builder, value, depth)
            : mal_json_serialize_object(state, builder, value, depth);
    }

    // undefined, callables, and symbols have no JSON serialization.
    return MAL_JSON_OMITTED;
}

typedef struct MalJsonSerializeFrame {
    struct MalJsonSerializeFrame *parent;
    MalRootSpan span;
    // The key and holder of the current member, as its link names them, and its value.
    MalValue roots[3];
    MalJsonLink link;
    MalRootedKeySnapshot own_keys;
    MalRootedKeySnapshot keys;
    usize next;
    usize count;
    usize depth;
    bool entered;
    bool array;
    bool any;
    bool active;
    bool snapshots;
} MalJsonSerializeFrame;

static MalJsonSerializeFrame *mal_json_serialize_frame(
    MalJsonState *state, MalJsonSerializeFrame *parent, MalValue value, usize depth
) {
    MalJsonSerializeFrame *frame = calloc(1, sizeof(*frame));
    if (frame == nullptr) abort();
    frame->parent = parent;
    frame->depth = depth;
    frame->roots[1] = value;
    frame->roots[0] = frame->roots[2] = mal_value_new_undefined();
    frame->link = (MalJsonLink) {.outer = state->path, .names = frame->roots};
    mal_gc_root(&frame->span, frame->roots, countof(frame->roots));
    return frame;
}

static MalJsonSerializeFrame *mal_json_serialize_pop(
    MalJsonState *state, MalJsonSerializeFrame *frame
) {
    MalJsonSerializeFrame *parent = frame->parent;
    if (frame->active)
        mal_json_pointer_remove(&state->active, mal_value_to_object(frame->roots[1]));
    if (frame->snapshots) {
        mal_rooted_key_snapshot_dispose(&frame->keys);
        mal_rooted_key_snapshot_dispose(&frame->own_keys);
    }
    mal_gc_unroot(&frame->span);
    free(frame);
    return parent;
}

static MalJsonResult mal_json_serialize_heap(
    MalJsonState *state, MalJsonBuilder *builder, MalValue value, usize depth
) {
    MalVm *vm = state->vm;
    MalJsonSerializeFrame *frame = mal_json_serialize_frame(state, nullptr, value, depth);
    while (frame != nullptr) {
        if (!frame->entered) {
            frame->entered = true;
            if (!mal_json_stack_push(state, frame->roots[1])) goto fail;
            frame->active = true;
            if (!mal_vm_is_array(vm, frame->roots[1], &frame->array)) goto fail;
            if (frame->array) {
                u32 length;
                if (!mal_builtin_array_this_length(vm, frame->roots[1], &length)) goto fail;
                frame->count = length;
            } else if (state->has_property_list) {
                frame->count = state->property_list.count;
            } else {
                // Fix enumerable keys before any value Get, including proxy traps.
                mal_rooted_key_snapshot_init(&frame->own_keys);
                mal_rooted_key_snapshot_init(&frame->keys);
                frame->snapshots = true;
                if (!mal_rooted_key_snapshot_own_keys(vm, frame->roots[1], &frame->own_keys)) goto fail;
                for (usize i = 0; i < frame->own_keys.count; i++) {
                    MalKey key = frame->own_keys.keys[i];
                    if (key.kind == MAL_KEY_SYMBOL) continue;
                    bool present;
                    MalPropertyDesc desc;
                    if (!mal_vm_get_own_property(vm, frame->roots[1], key, &present, &desc)) goto fail;
                    if (present && (desc.flags & MAL_PROPERTY_ENUMERABLE))
                        mal_rooted_key_snapshot_append(&frame->keys, key);
                }
                frame->count = frame->keys.count;
            }
            if (!mal_json_builder_push(builder, frame->array ? '[' : '{')) goto fail;
        }
        if (frame->next == frame->count) {
            if ((frame->any && !mal_json_push_indent(state, builder, frame->depth)) ||
                !mal_json_builder_push(builder, frame->array ? ']' : '}')) goto fail;
            frame = mal_json_serialize_pop(state, frame);
            continue;
        }
        usize index = frame->next++;
        MalKey key;
        if (frame->array) {
            key = mal_key_index((u32) index);
            frame->link.index = (u32) index;
            frame->roots[0] = mal_value_new_undefined();
        } else if (state->has_property_list) {
            frame->roots[0] = state->property_list.values[index];
            mal_vm_to_property_query(vm, frame->roots[0], &key);
        } else {
            key = frame->keys.keys[index];
            frame->roots[0] = mal_value_from_string(mal_ops_to_string(&vm->heap, key.value));
        }
        if (!mal_vm_get_property(vm, frame->roots[1], key, &frame->roots[2]) ||
            !mal_json_prepare_value(state, key, frame->roots[0], frame->roots[1], &frame->roots[2])) goto fail;
        bool omitted = mal_json_value_is_omitted(frame->roots[2]);
        if (omitted && !frame->array) continue;
        if ((frame->any && !mal_json_builder_push(builder, ',')) ||
            !mal_json_push_indent(state, builder, frame->depth + 1)) goto fail;
        if (!frame->array &&
            (!mal_json_builder_push_quoted(builder, mal_value_to_string(frame->roots[0])) ||
                !mal_json_builder_push(builder, ':') ||
                (state->gap_length != 0 && !mal_json_builder_push(builder, ' ')))) goto fail;
        frame->any = true;
        if (omitted) {
            if (!mal_json_builder_push_ascii(builder, "null")) goto fail;
        } else if (mal_value_is_object(frame->roots[2]) &&
            !mal_value_is_callable(frame->roots[2]) && !mal_value_to_object(frame->roots[2])->is_raw_json) {
            // This value is already transformed; the child must not call toJSON
            // or the replacer a second time.
            state->path = &frame->link;
            frame = mal_json_serialize_frame(state, frame, frame->roots[2], frame->depth + 1);
        } else if (mal_json_serialize_prepared(state, builder, frame->roots[2], frame->depth + 1)
            == MAL_JSON_THROW) goto fail;
    }
    return MAL_JSON_WROTE;

fail:
    while (frame != nullptr) frame = mal_json_serialize_pop(state, frame);
    return MAL_JSON_THROW;
}

/** Writes the prepared `roots[2]`, reached through the key and holder before it. */
static MalJsonResult mal_json_serialize_linked(
    MalJsonState *state, MalJsonBuilder *builder, const MalValue *roots, u32 index, usize depth
) {
    MalJsonLink link = {.outer = state->path, .names = roots, .index = index};
    state->path = &link;
    MalJsonResult result = mal_json_serialize_prepared(state, builder, roots[2], depth);
    state->path = link.outer;
    return result;
}

static MalJsonResult mal_json_serialize_value(
    MalJsonState *state, MalJsonBuilder *builder, MalKey get_key,
    MalValue key_string, MalValue holder, MalValue value, usize depth
) {
    MalValue roots[3] = {key_string, holder, value};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalJsonResult result = mal_json_prepare_value(
        state, get_key, roots[0], roots[1], &roots[2])
        ? mal_json_serialize_linked(state, builder, roots,
            get_key.kind == MAL_KEY_INDEX ? mal_key_index_value(get_key) : 0, depth)
        : MAL_JSON_THROW;
    mal_gc_unroot(&span);
    return result;
}

static MalJsonResult mal_json_serialize_member(
    MalJsonState *state, MalJsonBuilder *builder, MalKey get_key,
    MalValue key_string, MalValue holder, bool has_value, MalValue value,
    usize depth, bool any
) {
    MalValue roots[3] = {key_string, holder, value};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalJsonResult result = MAL_JSON_THROW;
    if ((!has_value && !mal_vm_get_property(state->vm, roots[1], get_key, &roots[2])) ||
        !mal_json_prepare_value(state, get_key, roots[0], roots[1], &roots[2])) {
        goto done;
    }
    // Transformations may omit a member. Resolve them before reserving its key,
    // so an omitted large key cannot consume output space or throw a length error.
    if (mal_json_value_is_omitted(roots[2])) {
        result = MAL_JSON_OMITTED;
        goto done;
    }
    usize checkpoint = builder->buffer.length;
    if (!((!any || mal_json_builder_push(builder, ',')) &&
        mal_json_push_indent(state, builder, depth) &&
        mal_json_builder_push_quoted(builder, mal_value_to_string(roots[0])) &&
        mal_json_builder_push(builder, ':') &&
        (state->gap_length == 0 || mal_json_builder_push(builder, ' ')))) {
        goto done;
    }
    result = mal_json_serialize_linked(state, builder, roots, 0, depth);
    if (result != MAL_JSON_WROTE) {
        mal_text_buffer_truncate(&builder->buffer, checkpoint);
    }
done:
    mal_gc_unroot(&span);
    return result;
}

/** Build the PropertyList allow-list from an array replacer (spec step 4.b.ii). */
static bool mal_json_build_property_list(MalJsonState *state, MalValue replacer) {
    MalVm *vm = state->vm;
    u32 length;
    if (!mal_builtin_array_this_length(vm, replacer, &length)) {
        return false;
    }

    state->has_property_list = true;

    for (u32 index = 0; index < length; index++) {
        MalValue element;
        if (!mal_vm_get_property(vm, replacer, mal_key_index(index), &element)) {
            return false;
        }

        bool use_item = false;
        if (mal_value_is_string(element)) {
            use_item = true;
        } else if (mal_json_is_number(element)) {
            use_item = true;
        } else if (mal_value_is_primitive_wrapper(element)) {
            MalPrimitiveWrapperKind kind = mal_value_to_primitive_wrapper(element)->kind;
            use_item = kind == MAL_PRIMITIVE_WRAPPER_STRING || kind == MAL_PRIMITIVE_WRAPPER_NUMBER;
        }
        if (!use_item) {
            continue;
        }

        MalString *item_string;
        if (!mal_vm_to_string(vm, element, &item_string)) {
            return false;
        }
        MalValue item = mal_value_from_string(item_string);

        bool duplicate = false;
        for (usize i = 0; i < state->property_list.count; i++) {
            if (mal_string_equals(mal_value_to_string(state->property_list.values[i]), mal_value_to_string(item))) {
                duplicate = true;
                break;
            }
        }
        if (!duplicate) {
            mal_rooted_value_list_append(&state->property_list, item);
        }
    }
    return true;
}

typedef struct MalJsonEscapedKey {
    usize offset;
    usize length;
} MalJsonEscapedKey;

typedef struct MalJsonKeyPlan {
    u32 slot;
    MalString *key;
    usize offset;
    usize length;
} MalJsonKeyPlan;

typedef struct MalJsonShapePlan {
    MalJsonBuilder escaped_keys;
    usize count;
    MalJsonKeyPlan keys[];
} MalJsonShapePlan;

#define MAL_JSON_FLAT_RECORD_MEMBERS 16
#define MAL_JSON_FLAT_FORMAT_BYTES 512

typedef struct MalJsonFlatFormat {
    const MalJsonShapePlan *plan;
    usize depth;
    usize length;
    usize extra;
    u16 offsets[MAL_JSON_FLAT_RECORD_MEMBERS + 2];
    u8 bytes[MAL_JSON_FLAT_FORMAT_BYTES];
} MalJsonFlatFormat;

typedef struct MalJsonFrame {
    MalValue value;
    union {
        MalJsonShapePlan *plan;
        const MalShape *shape;
    };
    usize position;
    usize count;
    bool array;
    bool any;
    bool cached_plan;
} MalJsonFrame;

#define MAL_JSON_PLAN_DATA_BUDGET ((usize) 64 * 1024)
#define MAL_JSON_PLAN_ENTRY_LIMIT ((usize) 256)

#define MAL_JSON_INLINE_FRAMES 8

typedef struct MalJsonPlainState {
    MalVm *vm;
    MalKey to_json;
    // The plan cache's own map when borrowed, so its plans need no copy in or out.
    MalJsonPointerMap *shapes;
    MalJsonPointerMap own_shapes;
    MalJsonPointerMap keys;
    MalTextBuffer shared_escaped_keys;
    MalJsonPointerMap prototypes;
    MalJsonPointerMap active;
    MalJsonFrame *frames;
    usize count;
    usize capacity;
    usize cache_data_bytes;
    // Plans and their escaped keys, which outlive the call in the VM's plan cache.
    usize plan_bytes;
    // Shapes this call has laid out; the cache's own count spans earlier calls.
    usize call_shapes;
    u32 compact_failed_values;
    struct MalJsonPlanCache *plan_cache;
    usize prototype_eviction_slot;
    // The traversal runs no JavaScript, so the last proven layouts and prototype
    // stay valid for the rest of the call. Record arrays repeat them; a record with
    // a nested object alternates two layouts, so the newest two are kept.
    const MalShape *last_shapes[2];
    MalJsonShapePlan *last_plans[2];
    const MalObject *last_prototype;
    MalJsonFlatFormat flat_format;
    MalJsonFrame inline_frames[MAL_JSON_INLINE_FRAMES];
} MalJsonPlainState;

static bool mal_json_cached_plain_prototype(const MalHeap *heap, const MalObject *prototype) {
    if (prototype == nullptr) return true;
    const u64 chain_epoch = mal_prototype_chain_epoch;
    for (usize i = 0; i < countof(heap->json_plain_prototypes); i++) {
        if (heap->json_plain_prototypes[i].object == prototype &&
            chain_epoch != 0 && heap->json_plain_prototypes[i].chain_epoch == chain_epoch &&
            heap->json_plain_prototypes[i].heap_epoch == heap->epoch) {
            return true;
        }
    }
    return false;
}

static bool mal_json_plain_prototype(MalJsonPlainState *state, MalObject *prototype) {
    MalHeap *heap = &state->vm->heap;
    if (mal_json_cached_plain_prototype(heap, prototype)) return true;
    const u64 chain_epoch = mal_prototype_chain_epoch;
    MalObject *proven = prototype;
    MalObject *current = prototype;
    while (current != nullptr) {
        if (mal_json_pointer_find(&state->prototypes, current) != nullptr) break;
        if ((current->header.type != MAL_HEAP_OBJECT &&
                current->header.type != MAL_HEAP_ARRAY_OBJECT) ||
            current->is_arguments ||
            mal_object_get_own(current, state->to_json).present) {
            return false;
        }
        current = mal_object_prototype(current);
    }
    usize admitted = 0;
    while (prototype != current && admitted++ < MAL_JSON_PLAN_ENTRY_LIMIT) {
        if (state->prototypes.count == MAL_JSON_PLAN_ENTRY_LIMIT) {
            // Proofs are optional and independent of traversal frames. Rotate
            // eviction so changing prototype chains cannot grow this table.
            usize slot = state->prototype_eviction_slot;
            usize mask = state->prototypes.capacity - 1;
            while (state->prototypes.entries[slot].key == nullptr) {
                slot = (slot + 1) & mask;
            }
            mal_json_pointer_remove(
                &state->prototypes, state->prototypes.entries[slot].key);
            state->prototype_eviction_slot = (slot + 1) & mask;
        }
        mal_json_pointer_insert(&state->prototypes, prototype, nullptr);
        prototype = mal_object_prototype(prototype);
    }
    if (proven != nullptr) {
        usize slot = heap->json_plain_prototype_next++ % countof(heap->json_plain_prototypes);
        heap->json_plain_prototypes[slot].object = proven;
        heap->json_plain_prototypes[slot].chain_epoch = chain_epoch;
        heap->json_plain_prototypes[slot].heap_epoch = heap->epoch;
    }
    return true;
}

static inline bool mal_json_has_plain_record_storage(const MalObject *object) {
    return mal_object_shape(object) != nullptr && !mal_object_has_public_overflow(object) &&
        !object->is_arguments && !object->is_raw_json;
}

static bool mal_json_plain_shape(
    MalJsonPlainState *state, MalObject *object, MalJsonFrame *frame
) {
    if (!mal_json_has_plain_record_storage(object)) return false;
    state->call_shapes++;
    MalJsonPointerEntry *cached = mal_json_pointer_find(state->shapes, mal_object_shape(object));
    if (cached != nullptr && cached->value != nullptr) {
        frame->plan = cached->value;
        frame->count = frame->plan->count;
        frame->cached_plan = true;
        return true;
    }
    const MalShape *shape = mal_object_shape(object);
    const MalShape **known =
        &state->vm->heap.json_plain_shapes[((uptr) shape >> 4) % countof(state->vm->heap.json_plain_shapes)];
    if (*known != shape) {
        for (u32 i = 0; i < shape->inline_count; i++) {
            const MalShapeProp *prop = &shape->props[i];
            if ((prop->attrs & MAL_PROPERTY_ACCESSOR) != 0) return false;
            if (mal_value_is_string(prop->key) &&
                mal_string_equals(mal_value_to_string(prop->key),
                    mal_value_to_string(state->to_json.value))) return false;
        }
        *known = shape;
    }
    // Exhausting the optional cache does not discard output or enter the
    // observable serializer. Eligible immutable shapes can be walked directly.
    frame->shape = shape;
    frame->count = shape->inline_count;
    // Null entries retain eligibility without building an escaped-key plan before reuse.
    if (cached == nullptr) {
        if (state->shapes->count < MAL_JSON_PLAN_ENTRY_LIMIT) {
            mal_json_pointer_insert(state->shapes, shape, nullptr);
        }
        return true;
    }
    usize count = 0;
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        if (mal_value_is_string(prop->key) && (prop->attrs & MAL_PROPERTY_ENUMERABLE) != 0) count++;
    }
    usize available = MAL_JSON_PLAN_DATA_BUDGET - state->cache_data_bytes;
    if (available < sizeof(MalJsonShapePlan) ||
        count > (available - sizeof(MalJsonShapePlan)) / sizeof(MalJsonKeyPlan)) {
        return true;
    }
    usize bytes = sizeof(MalJsonShapePlan) + count * sizeof(MalJsonKeyPlan);
    MalJsonShapePlan *plan = calloc(1, bytes);
    if (plan == nullptr) abort();
    state->cache_data_bytes += bytes;
    state->plan_bytes += bytes;
    plan->escaped_keys.vm = state->vm;
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        if (mal_value_is_string(prop->key) &&
            (prop->attrs & MAL_PROPERTY_ENUMERABLE) != 0) {
            plan->keys[plan->count++] = (MalJsonKeyPlan) {
                .slot = prop->slot, .key = mal_value_to_string(prop->key),
            };
        }
    }
    mal_json_pointer_insert(state->shapes, mal_object_shape(object), plan);
    frame->plan = plan;
    frame->count = plan->count;
    frame->cached_plan = true;
    return true;
}

__attribute__((noinline))
static bool mal_json_plain_shared_key(
    MalJsonPlainState *state, MalJsonBuilder *builder,
    MalJsonKeyPlan *key
) {
    bool cache = state->call_shapes > 1;
    MalJsonPointerEntry *cached = cache ? mal_json_pointer_find(&state->keys, key->key) : nullptr;
    MalJsonEscapedKey *escaped = cached == nullptr ? nullptr : cached->value;
    if (escaped != nullptr) {
        MalTextBuffer *keys = &state->shared_escaped_keys;
        MalTextBufferStatus status = keys->utf16
            ? mal_text_buffer_append_units(
                &builder->buffer, (const c16 *) keys->data + escaped->offset, escaped->length)
            : mal_text_buffer_append_latin1(
                &builder->buffer, (const u8 *) keys->data + escaped->offset, escaped->length);
        return status == MAL_TEXT_BUFFER_OK || mal_json_throw_string_length(builder->vm);
    }

    // Quote once into final output. Only retain its encoded range when the
    // exact buffer capacity, including a possible width promotion, fits.
    usize start = builder->buffer.length;
    if (!mal_json_builder_push_quoted(builder, key->key) ||
        !mal_json_builder_push(builder, ':')) return false;
    if (!cache) return true;
    if (cached == nullptr) {
        if (state->keys.count == MAL_JSON_PLAN_ENTRY_LIMIT) return true;
        usize capacity = state->keys.capacity;
        if (state->keys.used >= capacity - capacity / 4) capacity = capacity == 0 ? 16 : capacity * 2;
        usize extra = (capacity - state->keys.capacity) * sizeof(MalJsonPointerEntry);
        if (extra > MAL_JSON_PLAN_DATA_BUDGET - state->cache_data_bytes) return true;
        mal_json_pointer_insert(&state->keys, key->key, nullptr);
        state->cache_data_bytes += extra;
        return true;
    }
    usize length = builder->buffer.length - start;
    MalTextBuffer *keys = &state->shared_escaped_keys;
    usize required;
    usize capacity = keys->capacity;
    if (!mal_checked_size_add(
            keys->length, length, MAL_STRING_MAX_CODE_UNITS, &required)) {
        return true;
    }
    if (capacity == 0) {
        MalTextBuffer hint = {0};
        mal_text_buffer_hint_capacity(&hint, required);
        capacity = hint.capacity;
    } else if (!mal_checked_size_growth(
            capacity, required, capacity, MAL_STRING_MAX_CODE_UNITS, &capacity)) {
        return true;
    }
    usize old_bytes = keys->capacity * (keys->utf16 ? sizeof(c16) : sizeof(u8));
    usize available = MAL_JSON_PLAN_DATA_BUDGET - state->cache_data_bytes;
    if (available < sizeof(MalJsonEscapedKey)) return true;
    available = available - sizeof(MalJsonEscapedKey) + old_bytes;
    if (capacity > available) {
        return true;
    }
    bool utf16 = keys->utf16;
    if (!utf16 && builder->buffer.utf16) {
        const c16 *units = (const c16 *) builder->buffer.data + start;
        for (usize i = 0; i < length; i++) {
            if (units[i] > UINT8_MAX) {
                utf16 = true;
                break;
            }
        }
    }
    if (capacity > available / (utf16 ? sizeof(c16) : sizeof(u8))) {
        return true;
    }
    if (keys->capacity == 0) mal_text_buffer_hint_capacity(keys, required);
    MalTextBufferStatus status = builder->buffer.utf16
        ? mal_text_buffer_append_units(
            keys, (const c16 *) builder->buffer.data + start, length)
        : mal_text_buffer_append_latin1(
            keys, (const u8 *) builder->buffer.data + start, length);
    if (status != MAL_TEXT_BUFFER_OK) return mal_json_throw_string_length(builder->vm);
    state->cache_data_bytes +=
        keys->capacity * (keys->utf16 ? sizeof(c16) : sizeof(u8)) - old_bytes;
    escaped = malloc(sizeof(*escaped));
    if (escaped == nullptr) abort();
    *escaped = (MalJsonEscapedKey) {.offset = required - length, .length = length};
    cached->value = escaped;
    state->cache_data_bytes += sizeof(*escaped);
    return true;
}

static bool mal_json_plain_key(
    MalJsonPlainState *state, MalJsonBuilder *builder,
    MalJsonShapePlan *plan, MalJsonKeyPlan *key
) {
    if (plan == nullptr) return mal_json_plain_shared_key(state, builder, key);
    if (key->length != 0) {
        MalTextBuffer *keys = &plan->escaped_keys.buffer;
        MalTextBufferStatus status = keys->utf16
            ? mal_text_buffer_append_units(
                &builder->buffer, (const c16 *) keys->data + key->offset, key->length)
            : mal_text_buffer_append_latin1(
                &builder->buffer, (const u8 *) keys->data + key->offset, key->length);
        return status == MAL_TEXT_BUFFER_OK || mal_json_throw_string_length(builder->vm);
    }

    // Quote once into final output. Only retain its encoded range when the
    // exact buffer capacity, including a possible width promotion, fits.
    usize start = builder->buffer.length;
    if (!mal_json_builder_push_quoted(builder, key->key) ||
        !mal_json_builder_push(builder, ':')) return false;
    if (key->offset == SIZE_MAX) return true;
    usize length = builder->buffer.length - start;
    MalTextBuffer *keys = &plan->escaped_keys.buffer;
    usize required;
    usize capacity = keys->capacity;
    if (!mal_checked_size_add(
            keys->length, length, MAL_STRING_MAX_CODE_UNITS, &required)) {
        key->offset = SIZE_MAX;
        return true;
    }
    if (capacity == 0) {
        MalTextBuffer hint = {0};
        mal_text_buffer_hint_capacity(&hint, required);
        capacity = hint.capacity;
    } else if (!mal_checked_size_growth(
            capacity, required, capacity, MAL_STRING_MAX_CODE_UNITS, &capacity)) {
        key->offset = SIZE_MAX;
        return true;
    }
    usize old_bytes = keys->capacity * (keys->utf16 ? sizeof(c16) : sizeof(u8));
    usize available = MAL_JSON_PLAN_DATA_BUDGET - state->cache_data_bytes + old_bytes;
    if (capacity > available) {
        key->offset = SIZE_MAX;
        return true;
    }
    bool utf16 = keys->utf16;
    if (!utf16 && builder->buffer.utf16) {
        const c16 *units = (const c16 *) builder->buffer.data + start;
        for (usize i = 0; i < length; i++) {
            if (units[i] > UINT8_MAX) {
                utf16 = true;
                break;
            }
        }
    }
    if (capacity > available / (utf16 ? sizeof(c16) : sizeof(u8))) {
        key->offset = SIZE_MAX;
        return true;
    }
    if (keys->capacity == 0) mal_text_buffer_hint_capacity(keys, required);
    MalTextBufferStatus status = builder->buffer.utf16
        ? mal_text_buffer_append_units(
            keys, (const c16 *) builder->buffer.data + start, length)
        : mal_text_buffer_append_latin1(
            keys, (const u8 *) builder->buffer.data + start, length);
    if (status != MAL_TEXT_BUFFER_OK) return mal_json_throw_string_length(builder->vm);
    usize grown = keys->capacity * (keys->utf16 ? sizeof(c16) : sizeof(u8)) - old_bytes;
    state->cache_data_bytes += grown;
    state->plan_bytes += grown;
    key->offset = required - length;
    key->length = length;
    return true;
}

// Members of the nested records one flat record may write, across all of them.
#define MAL_JSON_FLAT_NESTED_MEMBERS 32

typedef struct MalJsonFlatMember {
    union {
        struct {
            MalValue value;
            const u8 *units;
        } scalar;
        u8 number_digits[16];
    };
    u32 width;
    bool formatted_number;
} MalJsonFlatMember;

/** A member written as a nested record, whose members start at `first`. */
typedef struct MalJsonFlatNested {
    const MalJsonShapePlan *plan;
    u32 first;
} MalJsonFlatNested;

/** Nested members of one flat record: a bit per record member, then their layouts. */
typedef struct MalJsonFlatNesting {
    u32 mask;
    u32 count;
    MalJsonFlatNested records[MAL_JSON_FLAT_RECORD_MEMBERS];
    MalJsonFlatMember members[MAL_JSON_FLAT_NESTED_MEMBERS];
} MalJsonFlatNesting;

static u32 mal_json_i32_width(i32 value) {
    u32 magnitude = value < 0 ? (u32) -(i64) value : (u32) value;
    u32 width = value < 0 ? 2 : 1;
    while (magnitude >= 10) {
        magnitude /= 10;
        width++;
    }
    return width;
}

static u8 *mal_json_write_latin1_indent(
    u8 *out, const u8 *gap, usize gap_length, usize depth
) {
    *out++ = '\n';
    for (usize i = 0; i < depth; i++) {
        mal_text_buffer_copy_bytes(out, gap, gap_length);
        out += gap_length;
    }
    return out;
}

// A call fixes its gap; a repeated layout can copy punctuation, indentation and
// escaped keys together. An oversized layout declines once for that plan/depth.
static const MalJsonFlatFormat *mal_json_flat_format(
    MalJsonPlainState *plain, const MalJsonShapePlan *plan,
    const u8 *gap, usize gap_length, usize depth
) {
    MalJsonFlatFormat *format = &plain->flat_format;
    if (format->plan != plan || format->depth != depth) {
        format->plan = plan;
        format->depth = depth;
        format->length = 0;
        return nullptr;
    }
    if (format->length != 0)
        return format->length == SIZE_MAX ? nullptr : format;
    format->length = SIZE_MAX;
    if (depth >= MAL_JSON_FLAT_FORMAT_BYTES / gap_length) return nullptr;
    usize member_indent = 1 + (depth + 1) * gap_length;
    usize fixed = 1 + plan->count;
    usize required = 2 + plan->count * (member_indent + 1) + plan->count - 1
        + 1 + depth * gap_length;
    if (required > MAL_JSON_FLAT_FORMAT_BYTES) return nullptr;
    for (usize i = 0; i < plan->count; i++) {
        usize length = plan->keys[i].length;
        if (length > MAL_JSON_FLAT_FORMAT_BYTES - required) return nullptr;
        required += length;
        fixed += length;
    }
    u8 *out = format->bytes;
    for (usize i = 0; i < plan->count; i++) {
        format->offsets[i] = (u16) (out - format->bytes);
        *out++ = i == 0 ? '{' : ',';
        out = mal_json_write_latin1_indent(out, gap, gap_length, depth + 1);
        const MalJsonKeyPlan *key = &plan->keys[i];
        memcpy(out, (const u8 *) plan->escaped_keys.buffer.data + key->offset, key->length);
        out += key->length;
        *out++ = ' ';
    }
    format->offsets[plan->count] = (u16) (out - format->bytes);
    out = mal_json_write_latin1_indent(out, gap, gap_length, depth);
    *out++ = '}';
    format->length = (usize) (out - format->bytes);
    format->extra = format->length - fixed;
    format->offsets[plan->count + 1] = (u16) format->length;
    return format;
}

static inline __attribute__((always_inline)) void mal_json_write_flat_scalar(
    u8 *out, const MalJsonFlatMember *member
) {
    if (member->formatted_number) {
        mal_text_buffer_copy_bytes(out, member->number_digits, member->width);
    } else if (mal_value_is_int32(member->scalar.value)) {
        mal_number_write_int32_digits(mal_value_to_i32(member->scalar.value), out + member->width);
    } else if (member->scalar.units != nullptr) {
        out[0] = '"';
        mal_text_buffer_copy_bytes(out + 1, member->scalar.units, member->width - 2);
        out[member->width - 1] = '"';
    } else if (mal_value_is_null(member->scalar.value)) {
        memcpy(out, "null", 4);
    } else if (mal_value_to_boolean(member->scalar.value)) {
        memcpy(out, "true", 4);
    } else {
        memcpy(out, "false", 5);
    }
}

/** A compact nested record of scalar members, `width` bytes from `{` to `}`. */
static void mal_json_write_flat_nested(
    u8 *out, const MalJsonShapePlan *plan, const MalJsonFlatMember *members
) {
    const MalTextBuffer *keys = &plan->escaped_keys.buffer;
    *out++ = '{';
    for (usize i = 0; i < plan->count; i++) {
        if (i != 0) *out++ = ',';
        const MalJsonKeyPlan *key = &plan->keys[i];
        mal_text_buffer_copy_bytes(out, (const u8 *) keys->data + key->offset, key->length);
        out += key->length;
        mal_json_write_flat_scalar(out, &members[i]);
        out += members[i].width;
    }
    *out = '}';
}

// The caller reserves all bytes; inlining specializes compact and indented writes.
static inline __attribute__((always_inline)) void mal_json_write_flat_record(
    u8 *out, const MalJsonShapePlan *plan, const MalTextBuffer *keys,
    const MalJsonFlatMember *members, const MalJsonFlatNesting *nesting,
    const u8 *gap, usize gap_length, usize depth
) {
    // Byte stores may alias the plan and nesting, so loop bounds stay in locals.
    const usize count = plan->count;
    const u32 nested_mask = nesting == nullptr ? 0 : nesting->mask;
    *out++ = '{';
    for (usize i = 0; i < count; i++) {
        if (i != 0) *out++ = ',';
        if (gap_length != 0) {
            out = mal_json_write_latin1_indent(out, gap, gap_length, depth + 1);
        }
        const MalJsonKeyPlan *key = &plan->keys[i];
        mal_text_buffer_copy_bytes(out, (const u8 *) keys->data + key->offset, key->length);
        out += key->length;
        if (gap_length != 0) *out++ = ' ';
        const MalJsonFlatMember *member = &members[i];
        if ((nested_mask >> i) & 1u) {
            const MalJsonFlatNested *record = &nesting->records[i];
            mal_json_write_flat_nested(out, record->plan, nesting->members + record->first);
        } else {
            mal_json_write_flat_scalar(out, member);
        }
        out += member->width;
    }
    if (gap_length != 0) {
        out = mal_json_write_latin1_indent(out, gap, gap_length, depth);
    }
    *out = '}';
}

static __attribute__((noinline)) bool mal_json_flat_number(f64 number, MalJsonFlatMember *member) {
    if (!isfinite(number)) {
        memcpy(member->number_digits, "null", 4);
        member->width = 4;
    } else if (number == 0) {
        member->number_digits[0] = '0';
        member->width = 1;
    } else {
        byte digits[32];
        usize length = mal_number_format_shortest_plain(number, digits);
        if (length == 0 || length > sizeof(member->number_digits)) return false;
        memcpy(member->number_digits, digits, length);
        member->width = (u32) length;
    }
    member->formatted_number = true;
    return true;
}

/** Classifies a member that can be emitted without callbacks or a second sizing pass. */
static inline __attribute__((always_inline)) bool mal_json_flat_scalar(
    MalValue value, MalJsonFlatMember *member
) {
    member->scalar.value = value;
    member->scalar.units = nullptr;
    member->formatted_number = false;
    if (mal_value_is_int32(value)) {
        member->width = (u32) mal_number_int32_decimal_length(mal_value_to_i32(value));
    } else if (mal_value_is_boolean(value)) {
        member->width = mal_value_to_boolean(value) ? 4 : 5;
    } else if (mal_value_is_null(value)) {
        member->width = 4;
    } else if (mal_value_is_string(value)) {
        const MalString *string = mal_value_to_string(value);
        usize length = mal_string_length(string);
        MalStringSegment segment;
        if (length > UINT32_MAX - 2 ||
            !mal_string_try_get_segment(string, 0, length, &segment) || !segment.latin1 ||
            mal_json_latin1_safe_run(segment.latin1_units, length) != length) return false;
        member->scalar.units = segment.latin1_units;
        member->width = (u32) length + 2;
    } else if (mal_json_is_number(value)) {
        return mal_json_flat_number(mal_ops_to_number(value), member);
    } else {
        return false;
    }
    return true;
}

static bool mal_json_plain_frame(
    MalJsonPlainState *state, MalValue value, MalJsonFrame *frame);
static bool mal_json_plain_is_active(MalJsonPlainState *state, const MalObject *object);

/**
 * Classifies a compact member that is itself a record of scalar members, which the
 * member loop would write the same way: the plain frame proves its layout and the
 * absence of toJSON, and an object that is the record or one of its ancestors
 * declines so the member loop can report the cycle.
 */
static bool mal_json_flat_nested(
    MalJsonPlainState *plain, const MalObject *record, MalValue value, usize index,
    MalJsonFlatMember *member, MalJsonFlatNesting *nesting
) {
    const MalObject *object = mal_value_to_object(value);
    MalJsonFrame frame;
    if (object == record || object->header.type != MAL_HEAP_OBJECT ||
        !mal_json_plain_frame(plain, value, &frame) || !frame.cached_plan ||
        mal_json_plain_is_active(plain, object)) return false;
    const MalJsonShapePlan *plan = frame.plan;
    if (plan->escaped_keys.buffer.utf16 || plan->count == 0 ||
        plan->count > MAL_JSON_FLAT_NESTED_MEMBERS - nesting->count) return false;
    u64 width = 1 + plan->count;
    for (usize i = 0; i < plan->count; i++) {
        const MalJsonKeyPlan *key = &plan->keys[i];
        MalJsonFlatMember *item = &nesting->members[nesting->count + i];
        if (key->length == 0 ||
            !mal_json_flat_scalar(mal_object_field_load(object, key->slot), item)) return false;
        width += (u64) key->length + item->width;
    }
    if (width > UINT32_MAX) return false;
    member->scalar.value = value;
    member->scalar.units = nullptr;
    member->formatted_number = false;
    member->width = (u32) width;
    nesting->records[index] = (MalJsonFlatNested) {.plan = plan, .first = nesting->count};
    nesting->mask |= 1u << index;
    nesting->count += (u32) plan->count;
    return true;
}

/**
 * mal_json_plain_flat_record for a compact record with at least one nested record
 * member. Kept out of line so records without one keep their own loop.
 */
static __attribute__((noinline)) bool mal_json_plain_flat_nested_record(
    MalJsonPlainState *plain, MalJsonBuilder *builder, const MalObject *object,
    const MalJsonShapePlan *plan, MalJsonFlatMember *members, usize first,
    u64 record_bytes
) {
    MalTextBuffer *buffer = &builder->buffer;
    MalJsonFlatNesting nesting;
    nesting.mask = 0;
    nesting.count = 0;
    // Members before `first` are classified scalars already counted in record_bytes.
    for (usize i = first; i < plan->count; i++) {
        const MalJsonKeyPlan *key = &plan->keys[i];
        if (key->length == 0) return false;
        MalValue value = mal_object_field_load(object, key->slot);
        MalJsonFlatMember *member = &members[i];
        if (!mal_json_flat_scalar(value, member) &&
            (!mal_value_is_object(value) ||
                !mal_json_flat_nested(plain, object, value, i, member, &nesting))) return false;
        record_bytes += (u64) key->length + member->width;
    }
    if (record_bytes > SIZE_MAX) return false;
    usize needed = (usize) record_bytes;
    if (!mal_text_buffer_fits(buffer, needed) &&
        mal_text_buffer_reserve(buffer, needed) != MAL_TEXT_BUFFER_OK) return false;
    mal_json_write_flat_record(
        (u8 *) buffer->data + buffer->length, plan, &plan->escaped_keys.buffer, members,
        &nesting, nullptr, 0, 0);
    buffer->length += needed;
    MAL_PERF_COUNT(json_flat_records);
    return true;
}

/** Returns the first member that needs more than the flat scalar writer. */
static inline usize mal_json_classify_flat_members(
    const MalObject *object, const MalJsonShapePlan *plan,
    MalJsonFlatMember *members, u64 *record_bytes
) {
    // At most MAL_JSON_FLAT_RECORD_MEMBERS bounded widths fit in u64.
    u64 bytes = 1 + plan->count;
    for (usize i = 0; i < plan->count; i++) {
        const MalJsonKeyPlan *key = &plan->keys[i];
        if (key->length == 0) {
            members[i].scalar.value = MAL_VALUE_UNDEFINED;
            *record_bytes = bytes;
            return i;
        }
        const MalValue value = mal_object_field_load(object, key->slot);
        MalJsonFlatMember *member = &members[i];
        if (!mal_json_flat_scalar(value, member)) {
            *record_bytes = bytes;
            return i;
        }
        bytes += (u64) key->length + member->width;
    }
    *record_bytes = bytes;
    return plan->count;
}

/**
 * Writes a cached-plan record with readily representable scalar members in one reservation.
 * Without indentation a member can also be such a record itself. Any other record
 * returns false before writing.
 */
static bool mal_json_plain_flat_record(
    MalJsonPlainState *plain, MalJsonState *state, MalJsonBuilder *builder,
    const MalObject *object, const MalJsonShapePlan *plan, usize depth
) {
    MalTextBuffer *buffer = &builder->buffer;
    const MalTextBuffer *keys = &plan->escaped_keys.buffer;
    if (buffer->utf16 || keys->utf16 || plan->count == 0 ||
        plan->count > MAL_JSON_FLAT_RECORD_MEMBERS) return false;
    if (state->gap_length != 0 && state->latin1_gap == nullptr) return false;
    MalJsonFlatMember members[MAL_JSON_FLAT_RECORD_MEMBERS];
    u64 record_bytes;
    const usize first = mal_json_classify_flat_members(object, plan, members, &record_bytes);
    if (first < plan->count) {
        const MalValue value = members[first].scalar.value;
        return state->gap_length == 0 && mal_value_is_object(value) &&
            mal_json_plain_flat_nested_record(
                plain, builder, object, plan, members, first, record_bytes);
    }
    if (record_bytes > SIZE_MAX) return false;
    usize needed = (usize) record_bytes;
    const MalJsonFlatFormat *format = state->gap_length == 0 ? nullptr
        : mal_json_flat_format(plain, plan, state->latin1_gap, state->gap_length, depth);
    if (format != nullptr) {
        if (!mal_checked_size_add(needed, format->extra, MAL_STRING_MAX_CODE_UNITS, &needed))
            return false;
    } else if (state->gap_length != 0) {
        usize member_depth, member_indent, closing_indent, extra;
        if (!mal_checked_size_add(depth, 1, SIZE_MAX, &member_depth) ||
            !mal_checked_size_multiply(member_depth, state->gap_length,
                MAL_STRING_MAX_CODE_UNITS, &member_indent) ||
            !mal_checked_size_multiply(depth, state->gap_length,
                MAL_STRING_MAX_CODE_UNITS, &closing_indent) ||
            !mal_checked_size_add(member_indent, 2, MAL_STRING_MAX_CODE_UNITS, &extra) ||
            !mal_checked_size_multiply(plan->count, extra, MAL_STRING_MAX_CODE_UNITS, &extra) ||
            !mal_checked_size_add(extra, closing_indent + 1, MAL_STRING_MAX_CODE_UNITS, &extra) ||
            !mal_checked_size_add(needed, extra, MAL_STRING_MAX_CODE_UNITS, &needed)) return false;
    }
    if (!mal_text_buffer_fits(buffer, needed) &&
        mal_text_buffer_reserve(buffer, needed) != MAL_TEXT_BUFFER_OK) return false;
    u8 *out = (u8 *) buffer->data + buffer->length;
    if (format != nullptr) {
        const usize count = plan->count;
        for (usize i = 0; i < count; i++) {
            usize length = format->offsets[i + 1] - format->offsets[i];
            mal_text_buffer_copy_bytes(out, format->bytes + format->offsets[i], length);
            out += length;
            mal_json_write_flat_scalar(out, &members[i]);
            out += members[i].width;
        }
        mal_text_buffer_copy_bytes(out, format->bytes + format->offsets[count],
            format->offsets[count + 1] - format->offsets[count]);
    } else if (state->gap_length == 0) {
        mal_json_write_flat_record(out, plan, keys, members, nullptr, nullptr, 0, 0);
    } else {
        mal_json_write_flat_record(out, plan, keys, members, nullptr,
            state->latin1_gap, state->gap_length, depth);
    }
    buffer->length += needed;
    MAL_PERF_COUNT(json_flat_records);
    return true;
}

#define MAL_JSON_COMPACT_UNITS 512
#define MAL_JSON_COMPACT_VALUES 64
#define MAL_JSON_COMPACT_DEPTH 2
#define MAL_JSON_COMPACT_FAILED_VALUES 8

typedef struct MalJsonCompactRecord {
    c16 units[MAL_JSON_COMPACT_UNITS];
    const MalObject *parents[MAL_JSON_COMPACT_DEPTH];
    usize length;
    u32 remaining;
    bool wide;
} MalJsonCompactRecord;

static bool mal_json_compact_ascii(
    MalJsonCompactRecord *record, const u8 *bytes, usize length
) {
    // A byte load may alias the record's length, so the copy indexes from a local start.
    usize start = record->length;
    if (length > MAL_JSON_COMPACT_UNITS - start) return false;
    c16 *out = record->units + start;
    for (usize i = 0; i < length; i++) out[i] = bytes[i];
    record->length = start + length;
    return true;
}

static bool mal_json_compact_string(MalJsonCompactRecord *record, const MalString *string) {
    usize length = mal_string_length(string);
    usize available = MAL_JSON_COMPACT_UNITS - record->length;
    MalStringSegment segment;
    // The worst-case escape width bounds every store without per-unit reservations.
    if (available < 2 || length > (available - 2) / 6 ||
        !mal_string_try_get_segment(string, 0, length, &segment)) return false;
    c16 *out = record->units + record->length;
    *out++ = '"';
    static const u8 hex[] = "0123456789abcdef";
    usize position = 0;
    while (true) {
        // Units that quote as themselves are copied a word at a time. Each input unit
        // reserves at least one output unit, so a whole word is stored before its check
        // and kept only when it holds no unit that needs an escape or pairing.
        if (segment.latin1) {
            const u8 *units = segment.latin1_units;
            while (length - position >= sizeof(u64)) {
                u64 word = mal_load_u64_le(units + position);
                for (usize i = 0; i < sizeof(u64); i++) out[i] = (u8) (word >> (8 * i));
                if (!mal_json_latin1_word_is_plain(word)) break;
                out += sizeof(u64);
                position += sizeof(u64);
            }
            while (position < length && units[position] >= 0x20 &&
                units[position] != '"' && units[position] != '\\') {
                *out++ = units[position++];
            }
        } else {
            const c16 *units = segment.utf16_units;
            u64 bits = 0;
            while (length - position >= sizeof(u64) / sizeof(c16)) {
                u64 word;
                memcpy(&word, units + position, sizeof(word));
                if (!mal_json_utf16_word_is_plain(word)) break;
                memcpy(out, &word, sizeof(word));
                bits |= word;
                out += sizeof(u64) / sizeof(c16);
                position += sizeof(u64) / sizeof(c16);
            }
            while (position < length) {
                c16 unit = units[position];
                if (unit < 0x20 || unit == '"' || unit == '\\' || mal_utf16_is_surrogate(unit))
                    break;
                bits |= unit;
                *out++ = unit;
                position++;
            }
            record->wide |= (bits & UINT64_C(0xff00ff00ff00ff00)) != 0;
        }
        if (position == length) break;
        c16 unit = mal_string_segment_code_unit_at(&segment, position++);
        c16 escape = 0;
        switch (unit) {
            case '"': escape = '"'; break;
            case '\\': escape = '\\'; break;
            case '\b': escape = 'b'; break;
            case '\f': escape = 'f'; break;
            case '\n': escape = 'n'; break;
            case '\r': escape = 'r'; break;
            case '\t': escape = 't'; break;
        }
        if (escape != 0) {
            *out++ = '\\';
            *out++ = escape;
        } else if (unit >= 0xd800 && unit <= 0xdbff && position < length &&
            mal_string_segment_code_unit_at(&segment, position) >= 0xdc00 &&
            mal_string_segment_code_unit_at(&segment, position) <= 0xdfff) {
            *out++ = unit;
            *out++ = mal_string_segment_code_unit_at(&segment, position++);
            record->wide = true;
        } else {
            // The remaining stops are other controls and lone surrogates.
            *out++ = '\\';
            *out++ = 'u';
            *out++ = hex[unit >> 12];
            *out++ = hex[(unit >> 8) & 0xf];
            *out++ = hex[(unit >> 4) & 0xf];
            *out++ = hex[unit & 0xf];
        }
    }
    *out++ = '"';
    record->length = (usize) (out - record->units);
    return true;
}

static bool mal_json_compact_key(MalJsonCompactRecord *record, const MalJsonShapePlan *plan,
    const MalJsonKeyPlan *key) {
    if (key->length == 0 || key->length > MAL_JSON_COMPACT_UNITS - record->length)
        return false;
    const MalTextBuffer *keys = &plan->escaped_keys.buffer;
    if (keys->utf16) {
        memcpy(record->units + record->length,
            (const c16 *) keys->data + key->offset, key->length * sizeof(c16));
        record->length += key->length;
        record->wide = true;
        return true;
    }
    return mal_json_compact_ascii(record, (const u8 *) keys->data + key->offset, key->length);
}

/*
 * Out of line so that the digit buffer gives only doubles a stack-protector frame;
 * mal_json_compact_value recurses once per value and otherwise needs no canary.
 */
static __attribute__((noinline)) bool mal_json_compact_double(
    MalJsonCompactRecord *record, f64 number
) {
    if (!isfinite(number)) return mal_json_compact_ascii(record, (const u8 *) "null", 4);
    if (number == 0) return mal_json_compact_ascii(record, (const u8 *) "0", 1);
    u8 digits[32];
    usize length = mal_number_format_shortest_plain(number, digits);
    return length != 0 && mal_json_compact_ascii(record, digits, length);
}

static bool mal_json_compact_value(
    MalJsonPlainState *plain, MalJsonCompactRecord *record, MalValue value,
    const MalJsonShapePlan *known_plan, usize depth
) {
    if (record->remaining == 0) return false;
    record->remaining--;
    if (mal_value_is_string(value))
        return mal_json_compact_string(record, mal_value_to_string(value));
    if (mal_value_is_null(value)) return mal_json_compact_ascii(record, (const u8 *) "null", 4);
    if (mal_value_is_boolean(value)) return mal_value_to_boolean(value)
        ? mal_json_compact_ascii(record, (const u8 *) "true", 4)
        : mal_json_compact_ascii(record, (const u8 *) "false", 5);
    if (mal_json_is_number(value)) {
        if (!mal_value_is_int32(value))
            return mal_json_compact_double(record, mal_ops_to_number(value));
        i32 number = mal_value_to_i32(value);
        usize width = mal_json_i32_width(number);
        if (width > MAL_JSON_COMPACT_UNITS - record->length) return false;
        u32 magnitude = number < 0 ? (u32) -(i64) number : (u32) number;
        c16 *out = record->units + record->length + width;
        do {
            *--out = (c16) ('0' + magnitude % 10);
            magnitude /= 10;
        } while (magnitude != 0);
        if (number < 0) *--out = '-';
        record->length += width;
        return true;
    }
    if (!mal_value_is_object(value) || depth == MAL_JSON_COMPACT_DEPTH) return false;
    const MalObject *object = mal_value_to_object(value);
    for (usize i = 0; i < depth; i++) {
        if (record->parents[i] == object) return false;
    }
    if (mal_json_plain_is_active(plain, object)) return false;
    MalJsonFrame frame;
    if (known_plan != nullptr) {
        frame = (MalJsonFrame) {.plan = (MalJsonShapePlan *) known_plan,
            .cached_plan = true, .count = known_plan->count};
    } else if (!mal_json_plain_frame(plain, value, &frame)) {
        return false;
    }
    if (frame.count > MAL_JSON_FLAT_RECORD_MEMBERS || (!frame.array && !frame.cached_plan))
        return false;
    record->parents[depth] = object;
    if (!mal_json_compact_ascii(record, (const u8 *) (frame.array ? "[" : "{"), 1)) return false;
    bool any = false;
    for (usize i = 0; i < frame.count; i++) {
        const MalJsonKeyPlan *key = frame.array ? nullptr : &frame.plan->keys[i];
        MalValue member = frame.array ? mal_value_to_array_object(value)->elements[i]
            : mal_object_field_load(object, key->slot);
        if (!mal_value_is_object(member) && mal_json_value_is_omitted(member)) {
            if (!frame.array) continue;
            member = mal_value_new_null();
        }
        if ((any && !mal_json_compact_ascii(record, (const u8 *) ",", 1)) ||
            (key != nullptr && !mal_json_compact_key(record, frame.plan, key)) ||
            !mal_json_compact_value(plain, record, member, nullptr, depth + 1)) return false;
        any = true;
    }
    return mal_json_compact_ascii(record, (const u8 *) (frame.array ? "]" : "}"), 1);
}

/**
 * Stage a bounded plain record graph before reserving final output. This removes
 * per-token buffer operations across escaped text, numbers and small containers.
 * No JavaScript runs while staging, and a declined graph has written no output.
 */
static __attribute__((noinline)) bool mal_json_plain_compact_record(
    MalJsonPlainState *plain, MalJsonBuilder *builder,
    const MalObject *object, const MalJsonShapePlan *plan
) {
    MalJsonCompactRecord record;
    record.length = 0;
    record.remaining = MAL_JSON_COMPACT_VALUES;
    record.wide = false;
    if (!mal_json_compact_value(plain, &record, mal_value_from_object((MalObject *) object),
            plan, 0)) {
        plain->compact_failed_values += MAL_JSON_COMPACT_VALUES - record.remaining;
        return false;
    }
    MalTextBuffer *buffer = &builder->buffer;
    if ((record.wide ? mal_text_buffer_reserve_utf16(buffer, record.length)
            : mal_text_buffer_reserve(buffer, record.length)) != MAL_TEXT_BUFFER_OK) return false;
    if (buffer->utf16) {
        memcpy((c16 *) buffer->data + buffer->length, record.units, record.length * sizeof(c16));
    } else {
        // Byte stores may alias the record's length, so a local count keeps the copy vectorized.
        usize length = record.length;
        u8 *out = (u8 *) buffer->data + buffer->length;
        for (usize i = 0; i < length; i++) out[i] = (u8) record.units[i];
    }
    buffer->length += record.length;
    MAL_PERF_COUNT(json_flat_records);
    return true;
}

static bool mal_json_plain_frame(
    MalJsonPlainState *state, MalValue value, MalJsonFrame *frame
) {
    MalObject *object = mal_value_to_object(value);
    *frame = (MalJsonFrame) {.value = value};
    if (object->header.type == MAL_HEAP_ARRAY_OBJECT) {
        MalArrayObject *array = mal_value_to_array_object(value);
        if (array->dense_deopted || array->dense_maybe_holey ||
            array->dense_count != array->length ||
            mal_object_get_own(object, state->to_json).present) return false;
        frame->array = true;
        frame->count = array->length;
    } else if (object->header.type == MAL_HEAP_OBJECT) {
        usize recent = mal_object_shape(object) == state->last_shapes[0] ? 0
            : mal_object_shape(object) == state->last_shapes[1] ? 1 : 2;
        if (recent < 2 && !mal_object_has_public_overflow(object) &&
            !object->is_arguments && !object->is_raw_json) {
            frame->plan = state->last_plans[recent];
            frame->count = frame->plan->count;
            frame->cached_plan = true;
        } else if (!mal_json_plain_shape(state, object, frame)) {
            return false;
        } else if (frame->cached_plan) {
            state->last_shapes[1] = state->last_shapes[0];
            state->last_plans[1] = state->last_plans[0];
            state->last_shapes[0] = mal_object_shape(object);
            state->last_plans[0] = frame->plan;
        }
    } else {
        return false;
    }
    MalObject *prototype = mal_object_prototype(object);
    if (prototype != nullptr && prototype == state->last_prototype) return true;
    if (!mal_json_plain_prototype(state, prototype)) return false;
    state->last_prototype = prototype;
    return true;
}

static void mal_json_shape_plans_free(MalJsonPointerMap *shapes) {
    for (usize i = 0; i < shapes->capacity; i++) {
        MalJsonPointerEntry *entry = &shapes->entries[i];
        if (entry->key != nullptr && entry->value != nullptr) {
            MalJsonShapePlan *plan = entry->value;
            mal_text_buffer_dispose(&plan->escaped_keys.buffer);
            free(plan);
        }
    }
}

/**
 * Shapes never die before their heap, so a plan stays exact across calls: a
 * response object serialized on every request reuses its escaped keys. A nested
 * stringify, reached through the generic path's toJSON or replacer calls, finds
 * the cache borrowed and keeps call-local plans.
 */
struct MalJsonPlanCache {
    MalJsonPointerMap shapes;
    usize plan_bytes;
    bool borrowed;
};

static void mal_json_plan_cache_clear(struct MalJsonPlanCache *plans) {
    mal_json_shape_plans_free(&plans->shapes);
    mal_json_pointer_dispose(&plans->shapes);
    mal_json_pointer_init(&plans->shapes);
    plans->plan_bytes = 0;
}

static void mal_json_plan_cache_free(MalVm *vm) {
    mal_json_plan_cache_clear(vm->json_plan_cache);
    free(vm->json_plan_cache);
    vm->json_plan_cache = nullptr;
}

static struct MalJsonPlanCache *mal_json_plan_cache_borrow(MalVm *vm) {
    struct MalJsonPlanCache *plans = vm->json_plan_cache;
    if (plans == nullptr) {
        plans = calloc(1, sizeof(*plans));
        if (plans == nullptr) return nullptr;
        if (!mal_vm_register_runtime_cleanup(vm, mal_json_plan_cache_free)) {
            free(plans);
            return nullptr;
        }
        mal_json_pointer_init(&plans->shapes);
        vm->json_plan_cache = plans;
    }
    if (plans->borrowed) return nullptr;
    // Shapes outnumbering the budget start over rather than keeping the first ones.
    if (plans->shapes.count >= MAL_JSON_PLAN_ENTRY_LIMIT ||
        plans->plan_bytes > MAL_JSON_PLAN_DATA_BUDGET / 2) {
        mal_json_plan_cache_clear(plans);
    }
    plans->borrowed = true;
    return plans;
}

static void mal_json_plain_dispose(MalJsonPlainState *state) {
    if (state->plan_cache != nullptr) {
        state->plan_cache->plan_bytes = state->plan_bytes;
        state->plan_cache->borrowed = false;
    } else {
        mal_json_shape_plans_free(&state->own_shapes);
    }
    for (usize i = 0; i < state->keys.capacity; i++) free(state->keys.entries[i].value);
    mal_text_buffer_dispose(&state->shared_escaped_keys);
    mal_json_pointer_dispose(&state->keys);
    mal_json_pointer_dispose(&state->own_shapes);
    mal_json_pointer_dispose(&state->prototypes);
    mal_json_pointer_dispose(&state->active);
    if (state->frames != state->inline_frames) free(state->frames);
}

static MalValue mal_json_frame_key(const MalJsonFrame *frame, usize position) {
    if (frame->cached_plan) {
        return mal_value_from_string(frame->plan->keys[position].key);
    }
    const MalShapeProp *prop = &frame->shape->props[position];
    return mal_value_is_string(prop->key) &&
        (prop->attrs & MAL_PROPERTY_ENUMERABLE) != 0
        ? prop->key : mal_value_new_undefined();
}

typedef struct MalJsonStep {
    MalValue key;
    MalValue holder;
    MalValue value;
    bool index;
} MalJsonStep;

MAL_ERROR_TEXT static void mal_json_append_step(
    MalVm *vm, MalTextBuffer *text, const char *start, const MalJsonStep *step
) {
    mal_text_buffer_append_ascii(text, start);
    mal_text_buffer_append_ascii(text, step->index ? "index " : "property '");
    mal_error_append_printed(vm, text, step->key);
    if (!step->index) mal_text_buffer_push(text, '\'');
}

MAL_ERROR_TEXT static void mal_json_append_object(MalVm *vm, MalTextBuffer *text, const char *start, MalValue object) {
    mal_text_buffer_append_ascii(text, start);
    mal_text_buffer_append_ascii(text, "object with constructor '");
    // V8's other messages give an arguments object the name of its constructor, `Object`.
    if (mal_object_is_arguments(mal_value_to_object(object))) mal_text_buffer_append_ascii(text, "Arguments");
    else mal_error_append_constructor(vm, text, object);
    mal_text_buffer_push(text, '\'');
}

/* Throws V8's description of the circle that the path makes from `start` back to it. */
MAL_ERROR_TEXT static void mal_json_throw_circular(MalJsonState *state, MalValue start) {
    MalVm *vm = state->vm;
    const MalJsonLink *link = state->path;
    // The outermost link is the current member of the innermost frame.
    usize frames = state->plain == nullptr ? 0 : state->plain->count - (link != nullptr);
    // From the outside in, the first two steps and the last two, which can be the same.
    MalJsonStep first = {.holder = start};
    MalJsonStep second, last, closing;
    usize steps = 0;
    do {
        second = first;
        first.value = first.holder;
        if (link != nullptr) {
            first.holder = link->names[1];
            first.index = mal_value_is_undefined(link->names[0]);
            first.key = first.index ? mal_value_from_u32(link->index) : link->names[0];
            link = link->outer;
        } else {
            const MalJsonFrame *frame = &state->plain->frames[--frames];
            first.holder = frame->value;
            first.index = frame->array;
            first.key = frame->array ? mal_value_from_u32((u32) (frame->position - 1))
                : mal_json_frame_key(frame, frame->position - 1);
        }
        if (steps == 0) closing = first;
        if (steps == 1) last = first;
        steps++;
    } while (mal_value_to_object(first.holder) != mal_value_to_object(start));

    MalTextBuffer text = {.heap = &vm->heap};
    mal_json_append_object(vm, &text, MAL_JSON_CIRCULAR_HEADLINE "\n    --> starting at ", start);
    const MalJsonStep *shown[] = {&first, &second, &last};
    for (usize i = 0; i < countof(shown) && i + 1 < steps; i++) {
        if (i == 2 && steps > 4) mal_text_buffer_append_ascii(&text, "\n    |     ...");
        mal_json_append_step(vm, &text, "\n    |     ", shown[i]);
        mal_json_append_object(vm, &text, " -> ", shown[i]->value);
    }
    mal_json_append_step(vm, &text, "\n    --- ", &closing);
    mal_text_buffer_append_ascii(&text, " closes the circle");
    mal_error_throw_type(vm, &text);
}

// Ancestors below this depth are found by scanning the frame stack; only deeper
// frames enter the active set, so shallow documents never hash an object.
#define MAL_JSON_SCANNED_ANCESTORS 64

static bool mal_json_plain_is_active(MalJsonPlainState *state, const MalObject *object) {
    usize scanned = state->count < MAL_JSON_SCANNED_ANCESTORS
        ? state->count : MAL_JSON_SCANNED_ANCESTORS;
    for (usize i = 0; i < scanned; i++) {
        if (mal_value_to_object(state->frames[i].value) == object) return true;
    }
    return state->count > MAL_JSON_SCANNED_ANCESTORS &&
        mal_json_pointer_find(&state->active, object) != nullptr;
}

static MalJsonResult mal_json_resume_generic(
    MalJsonPlainState *plain, MalJsonState *generic, MalJsonBuilder *builder
) {
    // Ancestor keys and array lengths were fixed before any callback. Retain
    // their holders and remaining keys even if reentry deletes the input graph.
    MalRootedValueList roots;
    mal_rooted_value_list_init(&roots);
    for (usize i = 0; i < plain->count; i++) {
        const MalJsonFrame *frame = &plain->frames[i];
        mal_rooted_value_list_append(&roots, frame->value);
        if (!frame->array) {
            // The member before the position is still being written, in all but the last frame.
            for (usize k = frame->position == 0 ? 0 : frame->position - 1; k < frame->count; k++) {
                MalValue key = mal_json_frame_key(frame, k);
                if (!mal_value_is_undefined(key)) {
                    mal_rooted_value_list_append(&roots, key);
                }
            }
        }
    }
    for (usize i = 0; i < plain->count && i < MAL_JSON_SCANNED_ANCESTORS; i++) {
        mal_json_pointer_insert(&plain->active, mal_value_to_object(plain->frames[i].value), nullptr);
    }
    mal_json_pointer_move(&generic->active, &plain->active);
    generic->plain = plain;
    MalJsonResult result = MAL_JSON_THROW;
    while (plain->count != 0) {
        MalJsonFrame *frame = &plain->frames[plain->count - 1];
        while (frame->position < frame->count) {
            usize position = frame->position++;
            MalJsonResult member;
            if (frame->array) {
                if (frame->any && !mal_json_builder_push(builder, ',')) goto done;
                if (!mal_json_push_indent(generic, builder, plain->count)) goto done;
                member = mal_json_serialize_property(generic, builder,
                    mal_key_index((u32) position), mal_value_new_undefined(),
                    frame->value, plain->count);
                if (member == MAL_JSON_OMITTED &&
                    !mal_json_builder_push_ascii(builder, "null")) goto done;
            } else {
                MalValue key = mal_json_frame_key(frame, position);
                if (mal_value_is_undefined(key)) continue;
                // Slots, descriptors, and prototypes can all change after the
                // first callback; only the original enumerable key list survives.
                member = mal_json_serialize_member(generic, builder,
                    mal_key_from_value(key), key, frame->value, false,
                    mal_value_new_undefined(), plain->count, frame->any);
                if (member == MAL_JSON_OMITTED) continue;
            }
            if (member == MAL_JSON_THROW) goto done;
            frame->any = true;
        }
        if ((frame->any && !mal_json_push_indent(generic, builder, plain->count - 1)) ||
            !mal_json_builder_push(builder, frame->array ? ']' : '}')) goto done;
        mal_json_pointer_remove(&generic->active, mal_value_to_object(frame->value));
        plain->count--;
    }
    result = MAL_JSON_WROTE;
done:
    mal_rooted_value_list_dispose(&roots);
    return result;
}

static void mal_json_plain_push_frame(
    MalJsonPlainState *state, MalObject *object, const MalJsonFrame *frame
) {
    if (state->count >= MAL_JSON_SCANNED_ANCESTORS) {
        mal_json_pointer_insert(&state->active, object, nullptr);
    }
    if (state->count == state->capacity) {
        usize capacity;
        usize bytes;
        if (!mal_checked_size_growth(
                state->capacity, state->count + 1, 16, SIZE_MAX, &capacity) ||
            !mal_checked_size_multiply(
                capacity, sizeof(MalJsonFrame), SIZE_MAX, &bytes)) abort();
        MalJsonFrame *frames = state->frames == state->inline_frames
            ? malloc(bytes) : realloc(state->frames, bytes);
        if (frames == nullptr) abort();
        if (state->frames == state->inline_frames) {
            memcpy(frames, state->inline_frames, sizeof(state->inline_frames));
        }
        state->frames = frames;
        state->capacity = capacity;
    }
    state->frames[state->count++] = *frame;
}

static bool mal_json_try_serialize_plain(
    MalJsonState *generic, MalJsonBuilder *builder, MalValue root,
    MalJsonResult *result
) {
    if (!mal_value_is_object(root) || mal_value_is_callable(generic->replacer_fn) ||
        generic->has_property_list) return false;
    // Field by field: a designated initializer would zero every inline table.
    MalJsonPlainState state;
    state.vm = generic->vm;
    state.to_json = mal_intrinsic_static_string_key(generic->vm, "toJSON");
    mal_json_pointer_init(&state.own_shapes);
    state.plan_cache = mal_json_plan_cache_borrow(generic->vm);
    state.shapes = &state.own_shapes;
    state.plan_bytes = 0;
    if (state.plan_cache != nullptr) {
        state.shapes = &state.plan_cache->shapes;
        state.plan_bytes = state.plan_cache->plan_bytes;
    }
    state.call_shapes = 0;
    state.compact_failed_values = 0;
    mal_json_pointer_init(&state.keys);
    mal_json_pointer_init(&state.prototypes);
    mal_json_pointer_init(&state.active);
    state.shared_escaped_keys = (MalTextBuffer) {0};
    state.frames = state.inline_frames;
    state.count = 0;
    state.capacity = MAL_JSON_INLINE_FRAMES;
    state.cache_data_bytes = state.plan_bytes;
    state.prototype_eviction_slot = 0;
    state.last_shapes[0] = state.last_shapes[1] = nullptr;
    state.last_plans[0] = state.last_plans[1] = nullptr;
    state.last_prototype = nullptr;
    state.flat_format.plan = nullptr;
    // Before fallback, descendants and prototypes remain reachable from root:
    // the plain traversal never invokes JS or changes a property.
    MalRootSpan span;
    mal_gc_root(&span, &root, 1);
    MalValue value = root;
    MalJsonFrame pending_frame;
    bool has_pending_frame = false;
    bool handled = true;
    *result = MAL_JSON_WROTE;
    while (true) {
        if (mal_value_is_object(value)) {
            MalObject *object = mal_value_to_object(value);
            MalJsonFrame frame;
            if (has_pending_frame) {
                frame = pending_frame;
                has_pending_frame = false;
            } else if (!mal_json_plain_frame(&state, value, &frame)) {
                goto unsupported;
            }
            if (mal_json_plain_is_active(&state, object)) {
                generic->plain = &state;
                mal_json_throw_circular(generic, value);
                goto failed;
            }
            // A flat record is written whole, so the parent continues with its next member.
            bool flat_record = false;
            if (!frame.array && frame.cached_plan) {
                flat_record = mal_json_plain_flat_record(
                    &state, generic, builder, object, frame.plan, state.count);
                if (!flat_record && frame.count > 2 &&
                    frame.count <= MAL_JSON_FLAT_RECORD_MEMBERS &&
                    generic->gap_length == 0 &&
                    state.compact_failed_values < MAL_JSON_COMPACT_FAILED_VALUES) {
                    flat_record = mal_json_plain_compact_record(&state, builder, object, frame.plan);
                }
            }
            if (!flat_record) {
                mal_json_plain_push_frame(&state, object, &frame);
                if (!mal_json_builder_push(builder, frame.array ? '[' : '{')) goto failed;
            }
        } else if (mal_value_is_int32(value)) {
            if (mal_text_buffer_append_i32(&builder->buffer, mal_value_to_i32(value)) !=
                MAL_TEXT_BUFFER_OK) {
                mal_json_throw_string_length(generic->vm);
                goto failed;
            }
        } else if (mal_value_is_boolean(value)) {
            if (!mal_json_builder_push_ascii(
                    builder, mal_value_to_boolean(value) ? "true" : "false")) {
                goto failed;
            }
        } else {
            // BigInt can inherit toJSON, so it must take the observable path.
            if (mal_value_is_bigint(value)) goto unsupported;
            MalJsonResult leaf = mal_json_serialize_prepared(generic, builder, value, 0);
            if (leaf == MAL_JSON_THROW) goto failed;
        }

        bool next = false;
        while (state.count != 0) {
            MalJsonFrame *frame = &state.frames[state.count - 1];
            if (frame->position == frame->count) {
                if ((frame->any && !mal_json_push_indent(generic, builder, state.count - 1)) ||
                    !mal_json_builder_push(builder, frame->array ? ']' : '}')) goto failed;
                if (state.count > MAL_JSON_SCANNED_ANCESTORS) {
                    mal_json_pointer_remove(&state.active, mal_value_to_object(frame->value));
                }
                state.count--;
                continue;
            }
            MalJsonKeyPlan *key = nullptr;
            MalJsonKeyPlan uncached_key;
            if (frame->array) {
                MalArrayObject *array = mal_value_to_array_object(frame->value);
                value = array->elements[frame->position++];
                if (!mal_value_is_object(value) && mal_json_value_is_omitted(value)) {
                    value = mal_value_new_null();
                }
            } else {
                if (frame->cached_plan) {
                    key = &frame->plan->keys[frame->position++];
                } else {
                    const MalShapeProp *prop = &frame->shape->props[frame->position++];
                    if (!mal_value_is_string(prop->key) ||
                        (prop->attrs & MAL_PROPERTY_ENUMERABLE) == 0) continue;
                    uncached_key = (MalJsonKeyPlan) {
                        .slot = prop->slot, .key = mal_value_to_string(prop->key),
                    };
                    key = &uncached_key;
                }
                value = mal_object_field_load(mal_value_to_object(frame->value), key->slot);
                if (!mal_value_is_object(value) && mal_json_value_is_omitted(value)) continue;
            }
            // An observable toJSON may omit this member. Prove its absence
            // before reserving a key that would then not belong to the output.
            if (mal_value_is_object(value)) {
                if (!mal_json_plain_frame(&state, value, &pending_frame)) goto unsupported_child;
                has_pending_frame = true;
            } else if (mal_value_is_bigint(value)) {
                goto unsupported_child;
            }
            if ((frame->any && !mal_json_builder_push(builder, ',')) ||
                !mal_json_push_indent(generic, builder, state.count) ||
                (key != nullptr && !mal_json_plain_key(
                    &state, builder, frame->cached_plan ? frame->plan : nullptr, key)) ||
                (key != nullptr && generic->gap_length != 0 &&
                    !mal_json_builder_push(builder, ' '))) goto failed;
            frame->any = true;
            next = true;
            break;
        }
        if (!next) break;
    }
    goto done;

unsupported_child:
    // The current member has no comma, key, or output yet. Generic completion
    // must read it before invoking any observable transformation exactly once.
    state.frames[state.count - 1].position--;
unsupported:
    MAL_PERF_COUNT(json_plain_fallbacks);
    if (state.count != 0) {
        *result = mal_json_resume_generic(&state, generic, builder);
    } else {
        handled = false;
    }
    goto done;
failed:
    *result = MAL_JSON_THROW;
done:
    mal_json_plain_dispose(&state);
    mal_gc_unroot(&span);
    return handled;
}

// A warmed shape plan proves its own descriptors. Its prototype proof is separate
// because changing a prototype does not have to change the receiver's shape.
static __attribute__((noinline)) MalString *mal_json_try_flat_root(
    MalVm *vm, const MalObject *object
) {
    MalJsonPointerEntry *cached =
        mal_json_pointer_find(&vm->json_plan_cache->shapes, mal_object_shape(object));
    if (cached == nullptr || cached->value == nullptr) return nullptr;
    const MalJsonShapePlan *plan = cached->value;
    if (plan->count == 0 || plan->count > MAL_JSON_FLAT_RECORD_MEMBERS ||
        plan->escaped_keys.buffer.utf16 ||
        !mal_json_cached_plain_prototype(&vm->heap, mal_object_prototype(object))) return nullptr;

    MalJsonFlatMember members[MAL_JSON_FLAT_RECORD_MEMBERS];
    u64 bytes;
    if (mal_json_classify_flat_members(object, plan, members, &bytes) != plan->count ||
        bytes > MAL_STRING_LONG_CELL_LATIN1_CODE_UNITS) return nullptr;
    MalString *result = mal_string_new_latin1_cell(&vm->heap, (usize) bytes);
    mal_json_write_flat_record(mal_string_inline_latin1(result), plan,
        &plan->escaped_keys.buffer, members, nullptr, nullptr, 0, 0);
    MAL_PERF_COUNT(json_flat_records);
    return result;
}

static MalValue mal_builtin_json_stringify(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;

    MalValue value = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue replacer = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    MalValue space = arg_count >= 3 ? args[2] : mal_value_new_undefined();

    if (mal_value_is_undefined(replacer) && mal_value_is_undefined(space) &&
        vm->json_plan_cache != nullptr && !vm->json_plan_cache->borrowed &&
        mal_value_is_heap_type(value, MAL_HEAP_OBJECT)) {
        const MalObject *object = mal_value_to_object(value);
        if (mal_json_has_plain_record_storage(object)) {
            MalString *flat = mal_json_try_flat_root(vm, object);
            if (flat != nullptr) return mal_value_from_string(flat);
        }
    }

    // Field by field: a designated initializer would zero the inline cycle table.
    MalJsonState state;
    state.vm = vm;
    state.replacer_fn = mal_value_new_undefined();
    state.has_property_list = false;
    state.gap = nullptr;
    state.latin1_gap = nullptr;
    state.gap_length = 0;
    state.path = nullptr;
    state.plain = nullptr;
    mal_json_pointer_init(&state.active);
    mal_rooted_value_list_init(&state.property_list);

    // Replacer: a callable is the ReplacerFunction; an array builds the
    // PropertyList allow-list. Anything else is ignored.
    if (mal_value_is_object(replacer)) {
        if (mal_value_is_callable(replacer)) {
            state.replacer_fn = replacer;
        } else {
            bool is_array;
            if (!mal_vm_is_array(vm, replacer, &is_array)) {
                mal_rooted_value_list_dispose(&state.property_list);
                return mal_value_new_undefined();
            }
            if (is_array && !mal_json_build_property_list(&state, replacer)) {
                mal_rooted_value_list_dispose(&state.property_list);
                return mal_value_new_undefined();
            }
        }
    }

    // Space: unwrap a Number/String wrapper (ToNumber/ToString may run valueOf),
    // then a number yields min(10, ToInteger) spaces and a string its first 10
    // code units.
    c16 gap_buffer[10];
    u8 latin1_gap[10];
    if (mal_value_is_primitive_wrapper(space)) {
        MalPrimitiveWrapperKind kind = mal_value_to_primitive_wrapper(space)->kind;
        if (kind == MAL_PRIMITIVE_WRAPPER_NUMBER) {
            f64 number;
            if (!mal_vm_to_number(vm, space, &number)) {
                mal_rooted_value_list_dispose(&state.property_list);
                return mal_value_new_undefined();
            }
            space = mal_ops_number_value(number);
        } else if (kind == MAL_PRIMITIVE_WRAPPER_STRING) {
            MalString *string_value;
            if (!mal_vm_to_string(vm, space, &string_value)) {
                mal_rooted_value_list_dispose(&state.property_list);
                return mal_value_new_undefined();
            }
            space = mal_value_from_string(string_value);
        }
    }
    if (mal_ops_is_number(space)) {
        f64 number = mal_ops_to_number(space);
        i32 count = isnan(number) ? 0 : (i32) fmin(10.0, fmax(0.0, trunc(number)));
        for (i32 i = 0; i < count; i++) {
            gap_buffer[i] = ' ';
        }
        state.gap = gap_buffer;
        state.gap_length = (usize) count;
    } else if (mal_value_is_string(space)) {
        MalString *string = mal_value_to_string(space);
        usize length = mal_string_length(string);
        if (length > 10) {
            length = 10;
        }
        mal_string_copy_range_to(string, 0, length, gap_buffer);
        state.gap = gap_buffer;
        state.gap_length = length;
    }
    if (state.gap_length != 0) {
        bool narrow = true;
        for (usize i = 0; i < state.gap_length; i++) {
            if (state.gap[i] > UINT8_MAX) {
                narrow = false;
                break;
            }
            latin1_gap[i] = (u8) state.gap[i];
        }
        if (narrow) state.latin1_gap = latin1_gap;
    }

    MalExactScriptCall runtime_callback;
    bool nominated = (vm->exact_script_call == nullptr ||
        vm->exact_script_call->callee != state.replacer_fn) &&
        mal_vm_prepare_builtin_callback(vm, state.replacer_fn, &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
    }
    MalValue empty_key = mal_value_from_string(mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY));
    MalTextScratch scratch;
    MalJsonBuilder builder = {.vm = vm, .buffer = mal_text_buffer_in(&vm->heap, &scratch)};
    // Size the first allocation of a larger text from the root's members, about 16 units
    // each, so that it grows less often.
    if (mal_value_is_heap_type(value, MAL_HEAP_OBJECT) ||
        mal_value_is_heap_type(value, MAL_HEAP_ARRAY_OBJECT)) {
        const MalObject *object = mal_value_to_object(value);
        usize members = object->header.type == MAL_HEAP_ARRAY_OBJECT
            ? mal_value_to_array_object(value)->length
            : mal_object_shape(object) != nullptr ? mal_object_shape(object)->inline_count : 0;
        mal_text_buffer_hint_capacity(
            &builder.buffer, members < 64 ? members * 16 + 2 : 1024);
    }
    MalKey root_key = {.kind = MAL_KEY_STRING, .value = empty_key};
    MalValue holder = mal_value_new_undefined();
    MalJsonResult result;
    if (mal_json_try_serialize_plain(&state, &builder, value, &result)) {
        // The plain traversal or its generic continuation handled the result.
    } else if (mal_value_is_callable(state.replacer_fn)) {
        // A replacer observes the synthetic root holder as its `this` value.
        MalObject *wrapper = mal_intrinsic_new_object(vm);
        mal_intrinsic_define_data(
            vm, wrapper, "", value,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                MAL_PROPERTY_CONFIGURABLE);
        holder = mal_value_from_object(wrapper);
        result = mal_json_serialize_property(
            &state, &builder, root_key, empty_key, holder, 0);
    } else {
        // Without a replacer, the wrapper's only observable work is reading
        // back the value just stored in it. Serialize the argument directly.
        result = mal_json_serialize_value(
            &state, &builder, root_key, empty_key, holder, value, 0);
    }

    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_rooted_value_list_dispose(&state.property_list);
    mal_json_pointer_dispose(&state.active);

    if (result != MAL_JSON_WROTE) {
        mal_text_buffer_dispose(&builder.buffer);
        return mal_value_new_undefined();
    }

    MalValue serialized = mal_value_from_string(
        mal_text_buffer_finish(&vm->heap, &builder.buffer));
    return serialized;
}

typedef enum MalJsonParseNodeKind {
    MAL_JSON_PARSE_PRIMITIVE,
    MAL_JSON_PARSE_ARRAY,
    MAL_JSON_PARSE_OBJECT,
} MalJsonParseNodeKind;

typedef struct MalJsonParseNode MalJsonParseNode;

typedef struct MalJsonParseChild {
    MalKey key;
    usize key_root_index;
    MalJsonParseNode *node;
} MalJsonParseChild;

struct MalJsonParseNode {
    MalJsonParseNodeKind kind;
    usize value_root_index;
    usize source_start;
    usize source_end;
    MalJsonParseChild *children;
    usize child_count;
    usize child_capacity;
    usize *key_index;
    usize key_index_capacity;
    MalJsonParseNode *dispose_next;
};

typedef struct MalJsonParseState {
    MalRootedValueList roots;
} MalJsonParseState;

typedef struct MalJsonParser {
    MalVm *vm;
    MalString *source;
    MalStringIterator iterator;
    MalStringSegment segment;
    usize segment_start;
    usize length;
    usize position;
    usize depth;
    MalJsonParseState *state;
    u8 key_cache_misses;
} MalJsonParser;

static void mal_json_parser_init(MalJsonParser *parser) {
    if (!mal_string_try_get_segment(
            parser->source, 0, parser->length, &parser->segment)) {
        mal_string_iterator_init(&parser->iterator, parser->source, 0, parser->length);
        mal_string_iterator_next(&parser->iterator, &parser->segment);
    }
}

__attribute__((noinline))
static c16 mal_json_parser_unit_slow(MalJsonParser *parser, usize position) {
    if (position < parser->segment_start) {
        mal_string_iterator_dispose(&parser->iterator);
        mal_string_iterator_init(
            &parser->iterator, parser->source, position, parser->length - position);
        parser->segment_start = position;
        mal_string_iterator_next(&parser->iterator, &parser->segment);
    }
    while (position - parser->segment_start >= parser->segment.length) {
        parser->segment_start += parser->segment.length;
        mal_string_iterator_next(&parser->iterator, &parser->segment);
    }
    return mal_string_segment_code_unit_at(
        &parser->segment, position - parser->segment_start);
}

static inline c16 mal_json_parser_unit(MalJsonParser *parser, usize position) {
    usize offset = position - parser->segment_start;
    if (offset < parser->segment.length) {
        return mal_string_segment_code_unit_at(&parser->segment, offset);
    }
    return mal_json_parser_unit_slow(parser, position);
}

// Raw JSON string runs may contain surrogate code units. Only controls, the
// delimiter, and backslashes interrupt a run; decoding escapes is a separate step.
static bool mal_json_parser_unescaped_run(
    MalJsonParser *parser, MalJsonBuilder *builder
) {
    while (parser->position < parser->length) {
        usize offset = parser->position - parser->segment_start;
        if (offset >= parser->segment.length) {
            mal_json_parser_unit_slow(parser, parser->position);
            offset = parser->position - parser->segment_start;
        }
        usize available = parser->segment.length - offset;
        usize run = parser->segment.latin1
            ? mal_json_latin1_safe_run(parser->segment.latin1_units + offset, available)
            : mal_json_utf16_unescaped_run(parser->segment.utf16_units + offset, available);
        if (builder != nullptr && run != 0 &&
            !mal_json_builder_push_segment(builder, &parser->segment, offset, run)) return false;
        parser->position += run;
        if (run < available) break;
    }
    return true;
}

static MalValue mal_json_parse_value(
    MalJsonParser *parser, MalJsonParseNode **node_out);

static MalJsonParseNode *mal_json_parse_node_new(
    MalJsonParser *parser, MalJsonParseNodeKind kind, MalValue value,
    usize source_start
) {
    if (parser->state == nullptr) {
        return nullptr;
    }
    MalJsonParseNode *node = calloc(1, sizeof(MalJsonParseNode));
    if (node == nullptr) {
        abort();
    }
    node->kind = kind;
    node->value_root_index = parser->state->roots.count;
    node->source_start = source_start;
    mal_rooted_value_list_append(&parser->state->roots, value);
    return node;
}

static void mal_json_parse_node_append(
    MalJsonParser *parser, MalJsonParseNode *parent, MalKey key,
    MalJsonParseNode *child
) {
    if (parent == nullptr) {
        return;
    }
    if (parent->child_count == parent->child_capacity) {
        usize capacity = parent->child_capacity == 0
            ? 8 : parent->child_capacity * 2;
        MalJsonParseChild *children = realloc(
            parent->children, sizeof(MalJsonParseChild) * capacity);
        if (children == nullptr) {
            abort();
        }
        parent->children = children;
        parent->child_capacity = capacity;
    }
    usize key_root_index = SIZE_MAX;
    if (key.kind == MAL_KEY_STRING || key.kind == MAL_KEY_SYMBOL) {
        key_root_index = parser->state->roots.count;
        mal_rooted_value_list_append(&parser->state->roots, key.value);
    }
    parent->children[parent->child_count++] = (MalJsonParseChild) {
        .key = key,
        .key_root_index = key_root_index,
        .node = child,
    };
}

static void mal_json_parse_node_dispose(MalJsonParseNode *node) {
    while (node != nullptr) {
        MalJsonParseNode *next = node->dispose_next;
        for (usize i = 0; i < node->child_count; i++) {
            MalJsonParseNode *child = node->children[i].node;
            if (child != nullptr) {
                child->dispose_next = next;
                next = child;
            }
        }
        free(node->key_index);
        free(node->children);
        free(node);
        node = next;
    }
}

static void mal_json_parse_error(MalJsonParser *parser) {
    mal_vm_throw_error(parser->vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Unexpected token in JSON");
}

typedef enum MalJsonDiagnostic {
    MAL_JSON_DIAGNOSTIC_END,
    MAL_JSON_DIAGNOSTIC_FIRST_KEY,
    MAL_JSON_DIAGNOSTIC_KEY,
    MAL_JSON_DIAGNOSTIC_STRING,
    MAL_JSON_DIAGNOSTIC_TRAILING,
} MalJsonDiagnostic;

static void mal_json_parse_diagnostic(MalJsonParser *parser, MalJsonDiagnostic kind) {
    const byte *message;
    switch (kind) {
        case MAL_JSON_DIAGNOSTIC_END:
            mal_vm_throw_error(parser->vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE,
                "Unexpected end of JSON input");
            return;
        case MAL_JSON_DIAGNOSTIC_FIRST_KEY:
            message = "Expected property name or '}' in JSON";
            break;
        case MAL_JSON_DIAGNOSTIC_KEY:
            message = "Expected double-quoted property name in JSON";
            break;
        case MAL_JSON_DIAGNOSTIC_STRING:
            message = "Unterminated string in JSON";
            break;
        case MAL_JSON_DIAGNOSTIC_TRAILING:
            message = "Unexpected non-whitespace character after JSON";
            break;
    }
    usize line = 1;
    usize column = 1;
    bool carriage_return = false;
    for (usize i = 0; i < parser->position; i++) {
        c16 unit = mal_json_parser_unit(parser, i);
        if (unit == '\r' || (unit == '\n' && !carriage_return)) {
            line++;
            column = 1;
        } else if (unit != '\n') {
            column++;
        }
        carriage_return = unit == '\r';
    }
    byte formatted[192];
    snprintf(formatted, sizeof(formatted), "%s at position %zu (line %zu column %zu)",
        message, parser->position, line, column);
    mal_vm_throw_error(parser->vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, formatted);
}

static void mal_json_skip_whitespace(MalJsonParser *parser) {
    while (parser->position < parser->length) {
        c16 code_unit = mal_json_parser_unit(parser, parser->position);
        if (code_unit != ' ' && code_unit != '\t' && code_unit != '\n' && code_unit != '\r') {
            break;
        }
        parser->position++;
    }
}

static bool mal_json_consume(MalJsonParser *parser, c16 expected) {
    if (parser->position < parser->length && mal_json_parser_unit(parser, parser->position) == expected) {
        parser->position++;
        return true;
    }

    return false;
}

static bool mal_json_consume_keyword(MalJsonParser *parser, const byte *keyword) {
    usize length = 0;
    while (keyword[length] != '\0') {
        length++;
    }

    if (parser->position + length > parser->length) {
        return false;
    }
    for (usize i = 0; i < length; i++) {
        if (mal_json_parser_unit(parser, parser->position + i) != (c16) keyword[i]) {
            return false;
        }
    }

    parser->position += length;
    return true;
}

// Escaped tokens up to this many decoded units decode through a stack buffer.
#define MAL_JSON_STACK_STRING_UNITS 1024

static inline i32 mal_json_hex_digit(c16 unit) {
    if (unit >= '0' && unit <= '9') return unit - '0';
    if (unit >= 'a' && unit <= 'f') return unit - 'a' + 10;
    if (unit >= 'A' && unit <= 'F') return unit - 'A' + 10;
    return -1;
}

static inline c16 mal_json_segment_unit(const MalStringSegment *segment, usize index) {
    return segment->latin1 ? (c16) segment->latin1_units[index] : segment->utf16_units[index];
}

/**
 * Decodes the escape at `index` (its backslash), returning its unit and storing the
 * escape's width, or false for a malformed escape.
 */
static inline bool mal_json_segment_escape(
    const MalStringSegment *segment, usize index, c16 *unit, usize *width
) {
    switch (mal_json_segment_unit(segment, index + 1)) {
        case '"': *unit = '"'; break;
        case '\\': *unit = '\\'; break;
        case '/': *unit = '/'; break;
        case 'b': *unit = '\b'; break;
        case 'f': *unit = '\f'; break;
        case 'n': *unit = '\n'; break;
        case 'r': *unit = '\r'; break;
        case 't': *unit = '\t'; break;
        case 'u': {
            if (index + 5 >= segment->length) return false;
            c16 value = 0;
            for (usize digit = 0; digit < 4; digit++) {
                i32 nibble = mal_json_hex_digit(mal_json_segment_unit(segment, index + 2 + digit));
                if (nibble < 0) return false;
                value = (c16) ((value << 4) | (c16) nibble);
            }
            *unit = value;
            *width = 6;
            return true;
        }
        default: return false;
    }
    *width = 2;
    return true;
}

/**
 * Validate and decode a token confined to one segment into bounded UTF-16 scratch.
 * Narrowing a Latin-1 result needs no second escape walk. A malformed, long or
 * segment-crossing token leaves the parser unmoved for the diagnostic builder.
 */
static bool mal_json_parse_escaped_in_segment(MalJsonParser *parser, usize start, MalValue *out) {
    const MalStringSegment *segment = &parser->segment;
    if (start < parser->segment_start) return false;
    usize index = start - parser->segment_start;
    usize decoded = 0;
    bool wide = false;
    c16 units[MAL_JSON_STACK_STRING_UNITS];
    for (;;) {
        if (index >= segment->length) return false;
        c16 unit = mal_json_segment_unit(segment, index);
        if (unit == '"') break;
        if (unit < 0x20 || decoded == countof(units)) return false;
        usize width = 1;
        if (unit == '\\' &&
            (index + 1 >= segment->length || !mal_json_segment_escape(segment, index, &unit, &width)))
            return false;
        wide |= unit > UINT8_MAX;
        units[decoded++] = unit;
        index += width;
    }
    MalHeap *heap = &parser->vm->heap;
    MalString *string;
    if (wide) {
        string = mal_string_new_copy(heap, units, decoded);
    } else {
        // Forward compaction cannot overwrite a UTF-16 unit that is still unread.
        u8 *bytes = (u8 *) units;
        for (usize i = 0; i < decoded; i++) bytes[i] = (u8) units[i];
        string = mal_string_new_latin1_copy(heap, bytes, decoded);
    }
    parser->position = parser->segment_start + index + 1;
    *out = mal_value_from_string(string);
    return true;
}

static MalValue mal_json_parse_string(MalJsonParser *parser) {
    // Borrow a token confined to this leaf; copy crossed segments as we visit
    // them, before advancing the cursor. Neither path descends from the root.
    usize start = parser->position;
    MalJsonBuilder builder = {.vm = parser->vm};
    while (parser->position < parser->length) {
        usize offset = parser->position - parser->segment_start;
        if (offset >= parser->segment.length) {
            mal_json_parser_unit_slow(parser, parser->position);
            offset = parser->position - parser->segment_start;
        }
        usize available = parser->segment.length - offset;
        usize run = parser->segment.latin1
            ? mal_json_latin1_safe_run(parser->segment.latin1_units + offset, available)
            : mal_json_utf16_unescaped_run(parser->segment.utf16_units + offset, available);
        parser->position += run;
        if (run < available && builder.buffer.length == 0 &&
            mal_string_segment_code_unit_at(&parser->segment, offset + run) == '\\') {
            MalValue escaped;
            if (mal_json_parse_escaped_in_segment(parser, start, &escaped)) return escaped;
        }
        if (run < available && builder.buffer.length == 0 &&
            mal_string_segment_code_unit_at(&parser->segment, offset + run) == '"') {
            parser->position++;
            const MalStringIteratorPart *current = &parser->iterator.current;
            MalString *owner = current->string != nullptr
                ? (MalString *) current->string : parser->source;
            usize owner_offset = current->string != nullptr
                ? current->offset + offset : start;
            return mal_value_from_string(mal_string_new_slice(
                &parser->vm->heap, owner, owner_offset, run));
        }
        if (run != 0 && !mal_json_builder_push_segment(
                &builder, &parser->segment, offset, run)) goto length_error;
        if (run < available) break;
    }

    while (parser->position < parser->length) {
        if (!mal_json_parser_unescaped_run(parser, &builder)) goto length_error;
        if (parser->position == parser->length) break;
        c16 code_unit = mal_json_parser_unit(parser, parser->position++);
        if (code_unit == '"') {
            MalValue result = mal_value_from_string(
                mal_text_buffer_finish(&parser->vm->heap, &builder.buffer));
            return result;
        }

        if (code_unit < 0x20) {
            // JSONString may not contain unescaped control characters U+0000..U+001F.
            mal_text_buffer_dispose(&builder.buffer);
            mal_json_parse_error(parser);
            return mal_value_new_undefined();
        }

        if (parser->position >= parser->length) {
            mal_text_buffer_dispose(&builder.buffer);
            mal_json_parse_diagnostic(parser, MAL_JSON_DIAGNOSTIC_END);
            return mal_value_new_undefined();
        }

        c16 escape = mal_json_parser_unit(parser, parser->position++);
        switch (escape) {
            case '"':
            case '\\':
            case '/':
                if (!mal_json_builder_push(&builder, escape)) goto length_error;
                break;
            case 'b':
                if (!mal_json_builder_push(&builder, '\b')) goto length_error;
                break;
            case 'f':
                if (!mal_json_builder_push(&builder, '\f')) goto length_error;
                break;
            case 'n':
                if (!mal_json_builder_push(&builder, '\n')) goto length_error;
                break;
            case 'r':
                if (!mal_json_builder_push(&builder, '\r')) goto length_error;
                break;
            case 't':
                if (!mal_json_builder_push(&builder, '\t')) goto length_error;
                break;
            case 'u': {
                if (parser->position + 4 > parser->length) {
                    mal_text_buffer_dispose(&builder.buffer);
                    mal_json_parse_error(parser);
                    return mal_value_new_undefined();
                }

                c16 value = 0;
                for (i32 i = 0; i < 4; i++) {
                    c16 digit = mal_json_parser_unit(parser, parser->position++);
                    value = (c16) (value << 4);
                    if (digit >= '0' && digit <= '9') {
                        value = (c16) (value + (digit - '0'));
                    } else if (digit >= 'a' && digit <= 'f') {
                        value = (c16) (value + (digit - 'a' + 10));
                    } else if (digit >= 'A' && digit <= 'F') {
                        value = (c16) (value + (digit - 'A' + 10));
                    } else {
                        mal_text_buffer_dispose(&builder.buffer);
                        mal_json_parse_error(parser);
                        return mal_value_new_undefined();
                    }
                }
                if (!mal_json_builder_push(&builder, value)) goto length_error;
                break;
            }
            default:
                mal_text_buffer_dispose(&builder.buffer);
                mal_json_parse_error(parser);
                return mal_value_new_undefined();
        }
    }

    mal_text_buffer_dispose(&builder.buffer);
    mal_json_parse_diagnostic(parser, MAL_JSON_DIAGNOSTIC_STRING);
    return mal_value_new_undefined();

length_error:
    mal_text_buffer_dispose(&builder.buffer);
    return mal_value_new_undefined();
}

typedef struct MalJsonNumberToken {
    byte *data;
    usize length;
    usize capacity;
    byte inline_data[64];
} MalJsonNumberToken;

static inline void mal_json_number_token_push(MalJsonNumberToken *token, byte unit) {
    if (token->length == token->capacity) {
        if (token->capacity > SIZE_MAX / 2) abort();
        usize capacity = token->capacity * 2;
        byte *data = malloc(capacity);
        if (data == nullptr) abort();
        memcpy(data, token->data, token->length);
        if (token->data != token->inline_data) free(token->data);
        token->data = data;
        token->capacity = capacity;
    }
    token->data[token->length++] = unit;
}

static bool mal_json_number_consume(
    MalJsonParser *parser, MalJsonNumberToken *token, c16 expected
) {
    if (!mal_json_consume(parser, expected)) return false;
    mal_json_number_token_push(token, (byte) expected);
    return true;
}

// Most JSON numbers are short integers inside one Latin-1 segment; they need
// neither the decimal token nor the per-character consume checks.
static bool mal_json_try_parse_small_integer(MalJsonParser *parser, MalValue *out) {
    usize offset = parser->position - parser->segment_start;
    if (offset >= parser->segment.length) return false;
    const MalStringSegment *segment = &parser->segment;
    usize available = segment->length - offset;
    bool negative = mal_json_segment_unit(segment, offset) == '-';
    usize start = negative ? 1 : 0;
    usize position = start;
    u64 magnitude = 0;
    if (position < available && mal_json_segment_unit(segment, offset + position) == '0') {
        position++;
    } else {
        while (position < available && position - start < 15) {
            u32 digit = (u32) mal_json_segment_unit(segment, offset + position) - '0';
            if (digit >= 10) break;
            magnitude = magnitude * 10 + digit;
            position++;
        }
    }
    // The general path handles a missing digit, a number reaching the segment's
    // end, more digits, a fraction, and an exponent.
    if (position == start || position >= available) return false;
    c16 next = mal_json_segment_unit(segment, offset + position);
    if ((u32) (next - '0') < 10 || next == '.' || next == 'e' || next == 'E') return false;
    parser->position += position;
    *out = negative && magnitude == 0 ? MAL_VALUE_NEGATIVE_ZERO
        : mal_ops_number_value(negative ? -(f64) magnitude : (f64) magnitude);
    return true;
}

static MalValue mal_json_parse_number(MalJsonParser *parser) {
    MalValue small;
    if (mal_json_try_parse_small_integer(parser, &small)) return small;
    MalJsonNumberToken token;
    token.data = token.inline_data;
    token.length = 0;
    token.capacity = sizeof(token.inline_data);
    bool negative = mal_json_number_consume(parser, &token, '-');
    usize integer_digits = 0;
    u64 magnitude = 0;
    if (mal_json_number_consume(parser, &token, '0')) {
        // Leave subsequent leading-zero digits for the container's syntax check.
        integer_digits = 1;
    } else if (parser->position < parser->length &&
               (u32) (mal_json_parser_unit(parser, parser->position) - '1') < 9) {
        while (parser->position < parser->length) {
            u32 digit = (u32) (mal_json_parser_unit(parser, parser->position) - '0');
            if (digit >= 10) break;
            if (integer_digits < 16) magnitude = magnitude * 10 + digit;
            integer_digits++;
            mal_json_number_token_push(&token, (byte) ('0' + digit));
            parser->position++;
        }
    } else {
        goto syntax_error;
    }
    bool integer_literal = true;
    if (mal_json_number_consume(parser, &token, '.')) {
        integer_literal = false;
        usize fraction_start = parser->position;
        while (parser->position < parser->length) {
            c16 unit = mal_json_parser_unit(parser, parser->position);
            if ((u32) (unit - '0') >= 10) break;
            mal_json_number_token_push(&token, (byte) unit);
            parser->position++;
        }
        if (parser->position == fraction_start) goto syntax_error;
    }
    if (mal_json_number_consume(parser, &token, 'e') ||
        mal_json_number_consume(parser, &token, 'E')) {
        integer_literal = false;
        if (!mal_json_number_consume(parser, &token, '+')) {
            mal_json_number_consume(parser, &token, '-');
        }
        usize exponent_start = parser->position;
        while (parser->position < parser->length) {
            c16 unit = mal_json_parser_unit(parser, parser->position);
            if ((u32) (unit - '0') >= 10) break;
            mal_json_number_token_push(&token, (byte) unit);
            parser->position++;
        }
        if (parser->position == exponent_start) goto syntax_error;
    }

    MalValue value;
    if (integer_literal && integer_digits <= 16 &&
        magnitude <= (u64) MAL_NUMBER_MAX_SAFE_INTEGER) {
        f64 number = (f64) magnitude;
        value = negative && magnitude == 0 ? MAL_VALUE_NEGATIVE_ZERO
            : mal_ops_number_value(negative ? -number : number);
    } else {
        value = mal_ops_number_value(mal_number_parse_decimal(token.data, token.length));
    }
    if (token.data != token.inline_data) free(token.data);
    return value;

syntax_error:
    if (token.data != token.inline_data) free(token.data);
    mal_json_parse_error(parser);
    return mal_value_new_undefined();
}

static MalValue mal_json_parse_array(
    MalJsonParser *parser, usize source_start, MalJsonParseNode **node_out
) {
    MalArrayObject *array = mal_intrinsic_new_array(parser->vm, 0);
    MalValue array_value = mal_value_from_array_object(array);
    MalRootSpan array_span;
    mal_gc_root(&array_span, &array_value, 1);
    MalJsonParseNode *node = mal_json_parse_node_new(
        parser, MAL_JSON_PARSE_ARRAY, array_value, source_start);
    *node_out = node;

    mal_json_skip_whitespace(parser);
    if (mal_json_consume(parser, ']')) {
        if (node != nullptr) {
            node->source_end = parser->position;
        }
        mal_gc_unroot(&array_span);
        return array_value;
    }

    u32 index = 0;
    while (true) {
        MalJsonParseNode *element_node = nullptr;
        MalValue element = mal_json_parse_value(parser, &element_node);
        if (parser->vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_json_parse_node_dispose(element_node);
            mal_gc_unroot(&array_span);
            return mal_value_new_undefined();
        }
        MalRootSpan element_span;
        mal_gc_root(&element_span, &element, 1);

        MalKey element_key = mal_key_index(index++);
        array = mal_value_to_array_object(array_value);
        if (!mal_array_object_fresh_dense_append(array, element)) {
            mal_array_object_store(array, element_key, element);
        }
        mal_json_parse_node_append(parser, node, element_key, element_node);
        mal_gc_unroot(&element_span);

        mal_json_skip_whitespace(parser);
        if (mal_json_consume(parser, ',')) {
            mal_json_skip_whitespace(parser);
            continue;
        }
        if (mal_json_consume(parser, ']')) {
            if (node != nullptr) {
                node->source_end = parser->position;
            }
            mal_gc_unroot(&array_span);
            return array_value;
        }

        mal_json_parse_error(parser);
        mal_gc_unroot(&array_span);
        return mal_value_new_undefined();
    }
}

typedef struct MalJsonObjectMembers {
    // Canonical JSON keys are String or index values; the rooted value preserves their kind.
    MalValue *roots;
    usize count;
    usize capacity;
    MalRootSpan root_span;
    MalValue inline_roots[16];
} MalJsonObjectMembers;

static void mal_json_object_members_init(MalJsonObjectMembers *members) {
    members->roots = members->inline_roots;
    members->count = 0;
    members->capacity = countof(members->inline_roots) / 2;
    mal_gc_root(&members->root_span, members->roots, 0);
}

static __attribute__((noinline)) void mal_json_object_members_grow(MalJsonObjectMembers *members) {
    usize capacity;
    usize roots_bytes;
    if (!mal_checked_size_growth(members->capacity, members->count + 1,
            8, INT32_MAX / 2, &capacity) ||
        !mal_checked_size_multiply(capacity, sizeof(MalValue) * 2, SIZE_MAX, &roots_bytes)) abort();
    MalValue *roots = malloc(roots_bytes);
    if (roots == nullptr) abort();
    memcpy(roots, members->roots, sizeof(*roots) * members->count * 2);
    if (members->roots != members->inline_roots) {
        free(members->roots);
    }
    members->roots = roots;
    members->capacity = capacity;
    members->root_span.slots = roots;
}

static inline void mal_json_object_members_append_key(MalJsonObjectMembers *members, MalKey key) {
    if (members->count == members->capacity) mal_json_object_members_grow(members);
    members->roots[members->count * 2] = key.value;
    // The key must stay rooted while its value is parsed recursively.
    members->roots[members->count * 2 + 1] = MAL_VALUE_UNDEFINED;
    members->count++;
    members->root_span.count = (i32) (members->count * 2);
}

static void mal_json_object_members_dispose(MalJsonObjectMembers *members) {
    mal_gc_unroot(&members->root_span);
    if (members->roots != members->inline_roots) {
        free(members->roots);
    }
}

#define MAL_JSON_KEY_CACHE_ENTRIES 256
#define MAL_JSON_KEY_CACHE_BYTES 24
#define MAL_JSON_KEY_CACHE_MISS_LIMIT 16
#define MAL_JSON_SHAPE_MEMO_KEYS 16
#define MAL_JSON_SHAPE_MEMOS 2

typedef struct MalJsonKeyCacheEntry {
    bool filled;
    u8 length;
    u8 bytes[MAL_JSON_KEY_CACHE_BYTES];
    MalKey key;
} MalJsonKeyCacheEntry;

typedef struct MalJsonShapeMemo {
    MalShape *shape;
    u32 count;
    bool raw_keys;
    MalValue keys[MAL_JSON_SHAPE_MEMO_KEYS];
} MalJsonShapeMemo;

/**
 * Records repeat their keys within one document and across documents. Entries
 * hold index keys or atoms, which the collector always retains, so a short
 * escape-free key resolves from its source bytes without a string, and a record
 * whose ordered keys repeat reuses a retained shape. A bounded set prevents
 * alternating nested layouts from evicting one another.
 */
struct MalJsonKeyCache {
    MalJsonKeyCacheEntry entries[MAL_JSON_KEY_CACHE_ENTRIES];
    MalJsonShapeMemo shapes[MAL_JSON_SHAPE_MEMOS];
    u32 next_shape;
};

static void mal_json_key_cache_free(MalVm *vm) {
    free(vm->json_key_cache);
    vm->json_key_cache = nullptr;
}

static struct MalJsonKeyCache *mal_json_key_cache(MalVm *vm) {
    if (vm->json_key_cache == nullptr) {
        struct MalJsonKeyCache *cache = calloc(1, sizeof(*cache));
        if (cache == nullptr) return nullptr;
        if (!mal_vm_register_runtime_cleanup(vm, mal_json_key_cache_free)) {
            free(cache);
            return nullptr;
        }
        vm->json_key_cache = cache;
    }
    return vm->json_key_cache;
}

static bool mal_json_key_is_retained(MalKey key) {
    return key.kind == MAL_KEY_INDEX ||
        (key.kind == MAL_KEY_STRING && mal_value_to_string(key.value)->property_atom);
}

static MalValue mal_json_object_members_finalize(
    MalJsonParser *parser, MalJsonObjectMembers *members, MalShape *matched_shape
) {
    if (members->count == 0) {
        return mal_value_from_object(mal_intrinsic_new_object(parser->vm));
    }

    if (matched_shape != nullptr && matched_shape->inline_count == members->count) {
        MalValue values[MAL_JSON_SHAPE_MEMO_KEYS];
        for (usize i = 0; i < members->count; i++) values[i] = members->roots[i * 2 + 1];
        MAL_PERF_COUNT(json_parse_shape_memo_hits);
        MalObject *prototype = mal_value_to_object(
            parser->vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
        return mal_value_from_ordinary_object(mal_object_new_shaped(
            &parser->vm->heap, prototype, matched_shape, values, (u32) members->count));
    }

    struct MalJsonKeyCache *cache = parser->vm->json_key_cache;
    if (cache != nullptr) {
        for (usize memo_index = 0; memo_index < countof(cache->shapes); memo_index++) {
            MalJsonShapeMemo *memo = &cache->shapes[memo_index];
            if (memo->shape == nullptr || memo->count != members->count) continue;
            MalValue values[MAL_JSON_SHAPE_MEMO_KEYS];
            usize i = 0;
            while (i < members->count && mal_value_is_string(members->roots[i * 2]) &&
                   members->roots[i * 2] == memo->keys[i]) {
                values[i] = members->roots[i * 2 + 1];
                i++;
            }
            if (i == members->count) {
                MAL_PERF_ADD(json_parse_shape_memo_hits, 1);
                MalObject *prototype = mal_value_to_object(
                    parser->vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
                return mal_value_from_ordinary_object(mal_object_new_shaped(
                    &parser->vm->heap, prototype, memo->shape, values, (u32) i));
            }
        }
    }

    MalString *shape_keys[MAL_SHAPE_MAX_INLINE_SLOTS];
    MalValue shape_values[MAL_SHAPE_MAX_INLINE_SLOTS];
    u32 shape_count = 0;
    bool shaped = true;
    for (usize i = 0; i < members->count; i++) {
        MalKey key = mal_key_from_value(members->roots[i * 2]);
        if (key.kind != MAL_KEY_STRING) {
            shaped = false;
            break;
        }

        MalString *string = mal_value_to_string(members->roots[i * 2]);
        u32 slot = 0;
        while (slot < shape_count &&
               !mal_string_equals(shape_keys[slot], string)) {
            slot++;
        }
        if (slot < shape_count) {
            // CreateDataProperty overwrites a duplicate without changing its
            // first insertion position.
            shape_values[slot] = members->roots[i * 2 + 1];
            continue;
        }
        if (shape_count == MAL_SHAPE_ORDINARY_SLOTS) {
            shaped = false;
            break;
        }
        shape_keys[shape_count] = string;
        shape_values[shape_count] = members->roots[i * 2 + 1];
        shape_count++;
    }

    if (shaped) {
        MalShape *shape =
            mal_shape_from_string_keys(&parser->vm->heap, shape_keys, shape_count);
        bool memoizable = cache != nullptr && shape_count == members->count &&
            shape_count <= MAL_JSON_SHAPE_MEMO_KEYS;
        for (u32 i = 0; memoizable && i < shape_count; i++) {
            memoizable = shape_keys[i]->property_atom;
        }
        if (memoizable) {
            MalJsonShapeMemo *memo = &cache->shapes[cache->next_shape];
            memo->shape = shape;
            memo->count = shape_count;
            memo->raw_keys = true;
            for (u32 i = 0; i < shape_count; i++) {
                memo->keys[i] = mal_value_from_string(shape_keys[i]);
                usize length = mal_string_length(shape_keys[i]);
                MalStringSegment segment;
                if (length > MAL_JSON_KEY_CACHE_BYTES ||
                    !mal_string_try_get_segment(shape_keys[i], 0, length, &segment) ||
                    (segment.latin1
                        ? mal_json_latin1_safe_run(segment.latin1_units, length)
                        : mal_json_utf16_unescaped_run(segment.utf16_units, length)) != length)
                    memo->raw_keys = false;
            }
            cache->next_shape = (cache->next_shape + 1) % MAL_JSON_SHAPE_MEMOS;
        }
        MalObject *prototype = mal_value_to_object(
            parser->vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
        return mal_value_from_ordinary_object(mal_object_new_shaped(
            &parser->vm->heap, prototype, shape, shape_values, shape_count));
    }

    MalValue object_value = mal_value_from_object(mal_intrinsic_new_object(parser->vm));
    MalRootSpan object_span;
    mal_gc_root(&object_span, &object_value, 1);
    for (usize i = 0; i < members->count; i++) {
        MalPropertyDesc desc = mal_intrinsic_data_desc(
            members->roots[i * 2 + 1],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                MAL_PROPERTY_CONFIGURABLE
        );
        mal_object_define_own(
            mal_value_to_object(object_value), mal_key_from_value(members->roots[i * 2]), &desc);
    }
    mal_gc_unroot(&object_span);
    return object_value;
}

static u32 mal_json_key_hash(const u8 *bytes, usize length) {
    u32 hash = 2166136261u ^ (u32) length;
    for (usize i = 0; i < length; i++) hash = (hash ^ bytes[i]) * 16777619u;
    return hash;
}

/** Cached keys are a few bytes long, where a libc call costs more than the compare;
 * overlapping fixed-size loads cover every length without reading past either range. */
static inline bool mal_json_key_bytes_equal(const u8 *left, const u8 *right, usize length) {
    if (length > 16) {
        u64 a[2], b[2], tail_a, tail_b;
        memcpy(a, left, 16);
        memcpy(b, right, 16);
        memcpy(&tail_a, left + length - 8, 8);
        memcpy(&tail_b, right + length - 8, 8);
        return ((a[0] ^ b[0]) | (a[1] ^ b[1]) | (tail_a ^ tail_b)) == 0;
    }
    if (length >= 8) {
        u64 head_a, head_b, tail_a, tail_b;
        memcpy(&head_a, left, 8);
        memcpy(&head_b, right, 8);
        memcpy(&tail_a, left + length - 8, 8);
        memcpy(&tail_b, right + length - 8, 8);
        return ((head_a ^ head_b) | (tail_a ^ tail_b)) == 0;
    }
    if (length >= 4) {
        u32 head_a, head_b, tail_a, tail_b;
        memcpy(&head_a, left, 4);
        memcpy(&head_b, right, 4);
        memcpy(&tail_a, left + length - 4, 4);
        memcpy(&tail_b, right + length - 4, 4);
        return ((head_a ^ head_b) | (tail_a ^ tail_b)) == 0;
    }
    for (usize i = 0; i < length; i++) {
        if (left[i] != right[i]) return false;
    }
    return true;
}

// The opening quote is consumed; the key's closing quote is consumed on success.
static bool mal_json_parse_key(MalJsonParser *parser, MalKey *out) {
    // Source tracking also parses wide unique objects. Bound unsuccessful cache
    // probes within a parse; repeated record keys reset the budget on each hit.
    struct MalJsonKeyCache *cache =
        parser->state != nullptr && parser->key_cache_misses >= MAL_JSON_KEY_CACHE_MISS_LIMIT
            ? nullptr : mal_json_key_cache(parser->vm);
    MalJsonKeyCacheEntry *entry = nullptr;
    u8 bytes[MAL_JSON_KEY_CACHE_BYTES];
    usize length = 0;
    usize offset = parser->position - parser->segment_start;
    if (cache != nullptr && offset < parser->segment.length) {
        usize available = parser->segment.length - offset;
        usize window = available < MAL_JSON_KEY_CACHE_BYTES + 1
            ? available : MAL_JSON_KEY_CACHE_BYTES + 1;
        const u8 *units;
        bool closed;
        if (parser->segment.latin1) {
            units = parser->segment.latin1_units + offset;
            length = mal_json_latin1_safe_run(units, window);
            closed = length < window && units[length] == '"';
        } else {
            // A key of Latin-1 units in a UTF-16 document shares the narrow cache.
            const c16 *wide = parser->segment.utf16_units + offset;
            while (length < window && wide[length] >= 0x20 && wide[length] <= UINT8_MAX &&
                   wide[length] != '"' && wide[length] != '\\') {
                length++;
            }
            closed = length < window && wide[length] == '"';
            if (closed) {
                for (usize i = 0; i < length; i++) bytes[i] = (u8) wide[i];
            }
            units = bytes;
        }
        if (closed) {
            entry = &cache->entries[
                mal_json_key_hash(units, length) & (MAL_JSON_KEY_CACHE_ENTRIES - 1)];
            if (entry->filled && entry->length == length &&
                mal_json_key_bytes_equal(entry->bytes, units, length)) {
                parser->position += length + 1;
                if (parser->state != nullptr) parser->key_cache_misses = 0;
                *out = entry->key;
                return true;
            }
            if (units != bytes) memcpy(bytes, units, length);
        }
    }

    MalValue key = mal_json_parse_string(parser);
    if (parser->vm->completion.kind == MAL_COMPLETION_THROW) return false;
    MalRootSpan key_span;
    mal_gc_root(&key_span, &key, 1);
    bool converted = mal_vm_value_to_property_key(parser->vm, key, out);
    mal_gc_unroot(&key_span);
    if (!converted) return false;
    if (cache != nullptr && parser->state != nullptr) parser->key_cache_misses++;
    if (entry != nullptr && mal_json_key_is_retained(*out)) {
        *entry = (MalJsonKeyCacheEntry) {.filled = true, .length = (u8) length, .key = *out};
        memcpy(entry->bytes, bytes, length);
    }
    return true;
}

/**
 * A memo admitting only escape-free keys predicts the ordered shape. The source
 * must still match every unit and the closing quote; escapes and segment
 * boundaries keep the decoding path.
 */
static bool mal_json_parse_shape_key(
    MalJsonParser *parser, const MalShape *shape, usize index, MalKey *out
) {
    if (index >= shape->inline_count) return false;
    MalValue value = shape->props[index].key;
    MalString *string = mal_value_to_string(value);
    usize length = mal_string_length(string);
    usize offset = parser->position - parser->segment_start;
    MalStringSegment key;
    if (length > MAL_JSON_KEY_CACHE_BYTES || offset >= parser->segment.length ||
        length >= parser->segment.length - offset ||
        !mal_string_try_get_segment(string, 0, length, &key) ||
        mal_string_segment_code_unit_at(&parser->segment, offset + length) != '"') return false;
    if (parser->segment.latin1 && key.latin1) {
        if (!mal_json_key_bytes_equal(
                parser->segment.latin1_units + offset, key.latin1_units, length)) return false;
    } else if (!parser->segment.latin1 && !key.latin1) {
        if (memcmp(parser->segment.utf16_units + offset, key.utf16_units,
                length * sizeof(c16)) != 0) return false;
    } else {
        for (usize i = 0; i < length; i++) {
            if (mal_string_segment_code_unit_at(&parser->segment, offset + i) !=
                mal_string_segment_code_unit_at(&key, i)) return false;
        }
    }
    parser->position += length + 1;
    *out = (MalKey) {.kind = MAL_KEY_STRING, .value = value};
    return true;
}

static MalValue mal_json_parse_object_staged(
    MalJsonParser *parser, MalJsonParseNode **node_out
) {
    *node_out = nullptr;
    MalJsonObjectMembers members;
    mal_json_object_members_init(&members);
    MalShape *matched_shape = nullptr;

    mal_json_skip_whitespace(parser);
    if (mal_json_consume(parser, '}')) {
        MalValue result = mal_json_object_members_finalize(parser, &members, nullptr);
        mal_json_object_members_dispose(&members);
        return result;
    }

    while (true) {
        mal_json_skip_whitespace(parser);
        if (!mal_json_consume(parser, '"')) {
            mal_json_parse_diagnostic(parser, members.count == 0
                ? MAL_JSON_DIAGNOSTIC_FIRST_KEY : MAL_JSON_DIAGNOSTIC_KEY);
            goto fail;
        }

        MalKey property_key;
        if (matched_shape == nullptr ||
            !mal_json_parse_shape_key(parser, matched_shape, members.count, &property_key)) {
            matched_shape = nullptr;
            if (!mal_json_parse_key(parser, &property_key)) goto fail;
            if (members.count == 0 && property_key.kind == MAL_KEY_STRING) {
                struct MalJsonKeyCache *cache = parser->vm->json_key_cache;
                if (cache != nullptr) {
                    for (usize i = 0; i < countof(cache->shapes); i++) {
                        MalJsonShapeMemo *memo = &cache->shapes[i];
                        if (memo->shape != nullptr && memo->count != 0 && memo->raw_keys &&
                            memo->keys[0] == property_key.value) {
                            // Retain the immutable shape, since nested values may replace the memo.
                            matched_shape = memo->shape;
                            break;
                        }
                    }
                }
            }
        }
        mal_json_object_members_append_key(&members, property_key);

        mal_json_skip_whitespace(parser);
        if (!mal_json_consume(parser, ':')) {
            mal_json_parse_error(parser);
            goto fail;
        }

        MalJsonParseNode *value_node = nullptr;
        MalValue value = mal_json_parse_value(parser, &value_node);
        if (parser->vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_json_parse_node_dispose(value_node);
            goto fail;
        }
        members.roots[members.count * 2 - 1] = value;

        mal_json_skip_whitespace(parser);
        if (mal_json_consume(parser, ',')) {
            continue;
        }
        if (mal_json_consume(parser, '}')) {
            MalValue result = mal_json_object_members_finalize(parser, &members, matched_shape);
            mal_json_object_members_dispose(&members);
            return result;
        }

        mal_json_parse_error(parser);
        goto fail;
    }

fail:
    mal_json_object_members_dispose(&members);
    return mal_value_new_undefined();
}

static MalValue mal_json_parse_object(
    MalJsonParser *parser, usize source_start, MalJsonParseNode **node_out
) {
    if (parser->state == nullptr) {
        return mal_json_parse_object_staged(parser, node_out);
    }

    MalObject *object = mal_intrinsic_new_object(parser->vm);
    MalValue object_value = mal_value_from_object(object);
    MalRootSpan object_span;
    mal_gc_root(&object_span, &object_value, 1);
    MalJsonParseNode *node = mal_json_parse_node_new(
        parser, MAL_JSON_PARSE_OBJECT, object_value, source_start);
    *node_out = node;

    mal_json_skip_whitespace(parser);
    if (mal_json_consume(parser, '}')) {
        if (node != nullptr) {
            node->source_end = parser->position;
        }
        mal_gc_unroot(&object_span);
        return object_value;
    }

    while (true) {
        mal_json_skip_whitespace(parser);
        if (!mal_json_consume(parser, '"')) {
            mal_json_parse_diagnostic(parser, node->child_count == 0
                ? MAL_JSON_DIAGNOSTIC_FIRST_KEY : MAL_JSON_DIAGNOSTIC_KEY);
            mal_gc_unroot(&object_span);
            return mal_value_new_undefined();
        }

        MalKey property_key;
        if (!mal_json_parse_key(parser, &property_key)) {
            mal_gc_unroot(&object_span);
            return mal_value_new_undefined();
        }
        MalValue key = property_key.value;
        MalRootSpan key_span;
        mal_gc_root(&key_span, &key, 1);

        mal_json_skip_whitespace(parser);
        if (!mal_json_consume(parser, ':')) {
            mal_gc_unroot(&key_span);
            mal_json_parse_error(parser);
            mal_gc_unroot(&object_span);
            return mal_value_new_undefined();
        }

        MalJsonParseNode *value_node = nullptr;
        MalValue value = mal_json_parse_value(parser, &value_node);
        if (parser->vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_json_parse_node_dispose(value_node);
            mal_gc_unroot(&key_span);
            mal_gc_unroot(&object_span);
            return mal_value_new_undefined();
        }
        MalRootSpan value_span;
        mal_gc_root(&value_span, &value, 1);

        object = mal_value_to_object(object_value);
        property_key.value = key;
        // CreateDataProperty: JSON members become own properties, never
        // routed through inherited setters (notably __proto__).
        MalPropertyDesc desc = mal_intrinsic_data_desc(
            value,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE
        );
        mal_object_define_own(object, property_key, &desc);
        mal_json_parse_node_append(parser, node, property_key, value_node);
        mal_gc_unroot(&value_span);
        mal_gc_unroot(&key_span);

        mal_json_skip_whitespace(parser);
        if (mal_json_consume(parser, ',')) {
            continue;
        }
        if (mal_json_consume(parser, '}')) {
            if (node != nullptr) {
                node->source_end = parser->position;
            }
            mal_gc_unroot(&object_span);
            return object_value;
        }

        mal_json_parse_error(parser);
        mal_gc_unroot(&object_span);
        return mal_value_new_undefined();
    }
}

typedef struct MalJsonParseFrame {
    struct MalJsonParseFrame *parent;
    MalRootSpan span;
    MalValue roots[2];
    MalJsonParseNode *node;
    u32 index;
    bool array;
} MalJsonParseFrame;

static MalValue mal_json_parse_heap(
    MalJsonParser *parser, MalJsonParseNode **node_out
) {
    MalJsonParseFrame *frame = nullptr;
    MalJsonParseNode *node = nullptr;
    MalValue value = mal_value_new_undefined();
    MalRootSpan value_span;
    mal_gc_root(&value_span, &value, 1);
    *node_out = nullptr;

read_value:
    mal_json_skip_whitespace(parser);
    if (parser->position >= parser->length) {
        mal_json_parse_diagnostic(parser, MAL_JSON_DIAGNOSTIC_END);
        goto fail;
    }
    c16 unit = mal_json_parser_unit(parser, parser->position);
    if (unit != '[' && unit != '{') {
        value = mal_json_parse_value(parser, &node);
        if (parser->vm->completion.kind == MAL_COMPLETION_THROW) goto fail;
        goto complete_value;
    }
    usize start = parser->position++;
    MalJsonParseFrame *child = calloc(1, sizeof(*child));
    if (child == nullptr) abort();
    child->parent = frame;
    child->array = unit == '[';
    child->roots[0] = child->array
        ? mal_value_from_array_object(mal_intrinsic_new_array(parser->vm, 0))
        : mal_value_from_object(mal_intrinsic_new_object(parser->vm));
    child->roots[1] = mal_value_new_undefined();
    mal_gc_root(&child->span, child->roots, countof(child->roots));
    child->node = mal_json_parse_node_new(parser,
        child->array ? MAL_JSON_PARSE_ARRAY : MAL_JSON_PARSE_OBJECT,
        child->roots[0], start);
    frame = child;
    mal_json_skip_whitespace(parser);
    if (mal_json_consume(parser, frame->array ? ']' : '}')) goto close_frame;
    if (frame->array) goto read_value;

read_key:
    mal_json_skip_whitespace(parser);
    if (!mal_json_consume(parser, '"')) {
        mal_json_parse_diagnostic(parser, frame->index == 0
            ? MAL_JSON_DIAGNOSTIC_FIRST_KEY : MAL_JSON_DIAGNOSTIC_KEY);
        goto fail;
    }
    MalKey parsed_key;
    if (!mal_json_parse_key(parser, &parsed_key)) goto fail;
    frame->roots[1] = parsed_key.value;
    mal_json_skip_whitespace(parser);
    if (!mal_json_consume(parser, ':')) goto syntax_error;
    goto read_value;

complete_value:
    if (frame == nullptr) {
        *node_out = node;
        mal_gc_unroot(&value_span);
        return value;
    }
    MalKey key;
    if (frame->array) {
        key = mal_key_index(frame->index++);
        MalArrayObject *array = mal_value_to_array_object(frame->roots[0]);
        if (!mal_array_object_fresh_dense_append(array, value)) {
            mal_array_object_store(array, key, value);
        }
    } else {
        key = mal_key_from_value(frame->roots[1]);
        MalPropertyDesc desc = mal_intrinsic_data_desc(value,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(mal_value_to_object(frame->roots[0]), key, &desc);
        frame->index++;
    }
    mal_json_parse_node_append(parser, frame->node, key, node);
    node = nullptr;
    mal_json_skip_whitespace(parser);
    if (mal_json_consume(parser, ',')) {
        if (frame->array) goto read_value;
        goto read_key;
    }
    if (!mal_json_consume(parser, frame->array ? ']' : '}')) goto syntax_error;

close_frame:
    value = frame->roots[0];
    node = frame->node;
    if (node != nullptr) node->source_end = parser->position;
    MalJsonParseFrame *parent = frame->parent;
    mal_gc_unroot(&frame->span);
    free(frame);
    frame = parent;
    goto complete_value;

syntax_error:
    mal_json_parse_error(parser);
fail:
    mal_json_parse_node_dispose(node);
    while (frame != nullptr) {
        MalJsonParseFrame *parent = frame->parent;
        mal_json_parse_node_dispose(frame->node);
        mal_gc_unroot(&frame->span);
        free(frame);
        frame = parent;
    }
    mal_gc_unroot(&value_span);
    return mal_value_new_undefined();
}

static MalValue mal_json_parse_value(
    MalJsonParser *parser, MalJsonParseNode **node_out
) {
    mal_json_skip_whitespace(parser);
    usize source_start = parser->position;
    if (parser->position >= parser->length) {
        mal_json_parse_diagnostic(parser, MAL_JSON_DIAGNOSTIC_END);
        return mal_value_new_undefined();
    }

    MalValue value;
    switch (mal_json_parser_unit(parser, parser->position)) {
        case '"':
            parser->position++;
            value = mal_json_parse_string(parser);
            goto primitive;
        case '[':
        case '{': {
            if (mal_json_use_heap_frames(parser->vm, parser->depth))
                return mal_json_parse_heap(parser, node_out);
            bool array = mal_json_parser_unit(parser, parser->position++) == '[';
            parser->depth++;
            value = array
                ? mal_json_parse_array(parser, source_start, node_out)
                : mal_json_parse_object(parser, source_start, node_out);
            parser->depth--;
            return value;
        }
        case 'n':
            if (mal_json_consume_keyword(parser, "null")) {
                value = mal_value_new_null();
                goto primitive;
            }
            break;
        case 't':
            if (mal_json_consume_keyword(parser, "true")) {
                value = mal_value_new_boolean(true);
                goto primitive;
            }
            break;
        case 'f':
            if (mal_json_consume_keyword(parser, "false")) {
                value = mal_value_new_boolean(false);
                goto primitive;
            }
            break;
        default:
            break;
    }

    value = mal_json_parse_number(parser);

primitive:
    if (parser->vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalJsonParseNode *node = mal_json_parse_node_new(
        parser, MAL_JSON_PARSE_PRIMITIVE, value, source_start);
    if (node != nullptr) {
        node->source_end = parser->position;
    }
    *node_out = node;
    return value;
}

/** CreateDataProperty through the holder's actual [[DefineOwnProperty]]. */
static bool mal_json_internalize_set(MalVm *vm, MalValue holder, MalKey key, MalValue value) {
    MalPropertyDescriptorParse desc = {
        .has_value = true,
        .has_writable = true,
        .has_enumerable = true,
        .has_configurable = true,
        .desc = mal_intrinsic_data_desc(
            value, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                MAL_PROPERTY_CONFIGURABLE),
    };
    (void) mal_builtin_object_define_own_property_parsed(vm, holder, key, &desc);
    // InternalizeJSONProperty performs ? CreateDataProperty: a normal false is
    // ignored, while an abrupt completion propagates.
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static bool mal_json_parse_child_key_equals(
    MalJsonParseState *state, const MalJsonParseChild *child, MalKey key
) {
    if (child->key.kind != key.kind) {
        return false;
    }
    if (key.kind == MAL_KEY_INDEX) {
        return mal_key_index_value(child->key) == mal_key_index_value(key);
    }
    MalValue child_value = state->roots.values[child->key_root_index];
    if (key.kind == MAL_KEY_STRING) {
        return mal_string_equals(
            mal_value_to_string(child_value), mal_value_to_string(key.value));
    }
    return child_value == key.value;
}

static MalJsonParseNode *mal_json_parse_array_child(
    MalJsonParseNode *node, u32 index
) {
    if (node == nullptr || node->kind != MAL_JSON_PARSE_ARRAY ||
        index >= node->child_count) {
        return nullptr;
    }
    return node->children[index].node;
}

static usize mal_json_parse_key_hash(MalKey key) {
    if (key.kind == MAL_KEY_STRING) {
        return (usize) mal_string_hash(mal_value_to_string(key.value));
    }
    return mal_json_pointer_hash((const void *) (uintptr_t) key.value);
}

static MalJsonParseNode *mal_json_parse_object_child(
    MalJsonParseState *state, MalJsonParseNode *node, MalKey key
) {
    if (node == nullptr || node->kind != MAL_JSON_PARSE_OBJECT ||
        node->child_count == 0) {
        return nullptr;
    }
    if (node->key_index == nullptr) {
        usize capacity = 16;
        while (capacity / 2 < node->child_count) {
            if (capacity > SIZE_MAX / 2) abort();
            capacity *= 2;
        }
        node->key_index = calloc(capacity, sizeof(*node->key_index));
        if (node->key_index == nullptr) abort();
        node->key_index_capacity = capacity;
        for (usize i = 0; i < node->child_count; i++) {
            MalJsonParseChild *child = &node->children[i];
            usize slot = mal_json_parse_key_hash(child->key) & (capacity - 1);
            for (;;) {
                if (node->key_index[slot] == 0 ||
                    mal_json_parse_child_key_equals(state,
                        &node->children[node->key_index[slot] - 1], child->key)) break;
                slot = (slot + 1) & (capacity - 1);
            }
            // Keep the final duplicate's token without changing property order.
            node->key_index[slot] = i + 1;
        }
    }
    usize mask = node->key_index_capacity - 1;
    usize slot = mal_json_parse_key_hash(key) & mask;
    for (;;) {
        if (node->key_index[slot] == 0) break;
        MalJsonParseChild *child = &node->children[node->key_index[slot] - 1];
        if (mal_json_parse_child_key_equals(state, child, key)) return child->node;
        slot = (slot + 1) & mask;
    }
    return nullptr;
}

static bool mal_json_internalize_call(
    MalVm *vm, MalValue roots[6], MalJsonParseState *parse_state,
    MalJsonParseNode *parse_node, MalValue *out
) {
    roots[4] = mal_value_from_object(mal_intrinsic_new_object(vm));
    if (parse_node != nullptr && !mal_value_is_object(roots[3])) {
        MalString *source = mal_value_to_string(parse_state->roots.values[0]);
        roots[5] = mal_value_from_string(mal_string_new_slice(
            &vm->heap, source, parse_node->source_start,
            parse_node->source_end - parse_node->source_start));
        mal_intrinsic_define_data(
            vm, mal_value_to_object(roots[4]), "source", roots[5],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                MAL_PROPERTY_CONFIGURABLE);
    }
    MalValue reviver_args[3] = {roots[2], roots[3], roots[4]};
    MalCompletion completion = mal_vm_call_builtin_callback(
        vm, roots[0], roots[1], reviver_args, 3);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        vm->completion = completion;
        return false;
    }
    *out = completion.value;
    return true;
}

typedef struct MalJsonReviverFrame {
    struct MalJsonReviverFrame *parent;
    MalRootSpan span;
    MalValue roots[6];
    MalRootedKeySnapshot own_keys;
    MalRootedKeySnapshot keys;
    MalJsonParseNode *node;
    usize next;
    usize count;
    bool entered;
    bool array;
    bool snapshots;
} MalJsonReviverFrame;

static MalJsonReviverFrame *mal_json_reviver_frame(
    MalJsonReviverFrame *parent, MalValue reviver, MalValue holder,
    MalValue name, MalJsonParseNode *node
) {
    MalJsonReviverFrame *frame = calloc(1, sizeof(*frame));
    if (frame == nullptr) abort();
    frame->parent = parent;
    frame->node = node;
    for (usize i = 0; i < countof(frame->roots); i++)
        frame->roots[i] = mal_value_new_undefined();
    frame->roots[0] = reviver;
    frame->roots[1] = holder;
    frame->roots[2] = name;
    mal_gc_root(&frame->span, frame->roots, countof(frame->roots));
    return frame;
}

static MalJsonReviverFrame *mal_json_reviver_pop(MalJsonReviverFrame *frame) {
    MalJsonReviverFrame *parent = frame->parent;
    if (frame->snapshots) {
        mal_rooted_key_snapshot_dispose(&frame->keys);
        mal_rooted_key_snapshot_dispose(&frame->own_keys);
    }
    mal_gc_unroot(&frame->span);
    free(frame);
    return parent;
}

static bool mal_json_internalize_heap(
    MalVm *vm, MalValue reviver, MalValue holder, MalValue name,
    MalJsonParseState *parse_state, MalJsonParseNode *parse_node, MalValue *out
) {
    MalValue result = mal_value_new_undefined();
    MalRootSpan result_span;
    mal_gc_root(&result_span, &result, 1);
    MalJsonReviverFrame *frame = mal_json_reviver_frame(
        nullptr, reviver, holder, name, parse_node);
    while (frame != nullptr) {
        if (!frame->entered) {
            frame->entered = true;
            MalKey key;
            if (!mal_vm_value_to_property_key(vm, frame->roots[2], &key) ||
                !mal_vm_get_property(vm, frame->roots[1], key, &frame->roots[3])) goto fail;
            if (frame->node != nullptr && !mal_ops_same_value(frame->roots[3],
                    parse_state->roots.values[frame->node->value_root_index]))
                frame->node = nullptr;
            if (mal_value_is_object(frame->roots[3])) {
                if (!mal_vm_is_array(vm, frame->roots[3], &frame->array)) goto fail;
                if (frame->array) {
                    u32 length;
                    if (!mal_builtin_array_this_length(vm, frame->roots[3], &length)) goto fail;
                    frame->count = length;
                } else {
                    mal_rooted_key_snapshot_init(&frame->own_keys);
                    mal_rooted_key_snapshot_init(&frame->keys);
                    frame->snapshots = true;
                    if (!mal_rooted_key_snapshot_own_keys(vm, frame->roots[3], &frame->own_keys)) goto fail;
                    for (usize i = 0; i < frame->own_keys.count; i++) {
                        MalKey key = frame->own_keys.keys[i];
                        if (key.kind == MAL_KEY_SYMBOL) continue;
                        bool present;
                        MalPropertyDesc desc;
                        if (!mal_vm_get_own_property(vm, frame->roots[3], key, &present, &desc)) goto fail;
                        if (present && (desc.flags & MAL_PROPERTY_ENUMERABLE))
                            mal_rooted_key_snapshot_append(&frame->keys, key);
                    }
                    frame->count = frame->keys.count;
                }
            }
        }
        if (frame->next < frame->count) {
            usize index = frame->next++;
            MalKey key = frame->array ? mal_key_index((u32) index) : frame->keys.keys[index];
            frame->roots[5] = mal_value_from_string(mal_ops_to_string(&vm->heap,
                frame->array ? mal_value_from_u32((u32) index) : key.value));
            MalJsonParseNode *node = frame->array
                ? mal_json_parse_array_child(frame->node, (u32) index)
                : mal_json_parse_object_child(parse_state, frame->node, key);
            frame = mal_json_reviver_frame(frame, frame->roots[0], frame->roots[3], frame->roots[5], node);
            continue;
        }
        if (!mal_json_internalize_call(vm, frame->roots, parse_state, frame->node, &result)) goto fail;
        frame = mal_json_reviver_pop(frame);
        if (frame != nullptr) {
            MalKey key = frame->array ? mal_key_index((u32) (frame->next - 1))
                : frame->keys.keys[frame->next - 1];
            if (mal_value_is_undefined(result)) {
                if (!mal_vm_delete_property(vm, frame->roots[3], key) &&
                    vm->completion.kind == MAL_COMPLETION_THROW) goto fail;
            } else if (!mal_json_internalize_set(vm, frame->roots[3], key, result)) goto fail;
        }
    }
    *out = result;
    mal_gc_unroot(&result_span);
    return true;

fail:
    while (frame != nullptr) frame = mal_json_reviver_pop(frame);
    mal_gc_unroot(&result_span);
    return false;
}

/**
 * InternalizeJSONProperty(holder, name, reviver): recurse into the value's
 * elements/properties (deleting members the reviver maps to undefined, replacing
 * the rest), then call the reviver with (name, value) and `holder` as `this`.
 * Returns false with a pending throw on any abrupt completion.
 */
static bool mal_json_internalize(
    MalVm *vm, MalValue reviver, MalValue holder, MalValue name,
    MalJsonParseState *parse_state, MalJsonParseNode *parse_node,
    MalValue *out, usize depth
) {
    if (mal_json_use_heap_frames(vm, depth))
        return mal_json_internalize_heap(vm, reviver, holder, name, parse_state, parse_node, out);
    // Get(holder, name): `name` is a String (ToString of the array index or the
    // object key). Canonicalize it to a property key so a numeric index string
    // ("0","1",…) resolves to the dense array element — a raw MAL_KEY_STRING never
    // reaches the dense-element vector and would read undefined. `name` itself stays
    // the String for the reviver's key argument below.
    MalValue roots[6] = {
        reviver, holder, name, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, 6);
    bool ok = false;
    MalKey get_key;
    if (!mal_vm_value_to_property_key(vm, roots[2], &get_key)) {
        goto done;
    }
    if (!mal_vm_get_property(vm, roots[1], get_key, &roots[3])) {
        goto done;
    }
    if (parse_node != nullptr && !mal_ops_same_value(
            roots[3], parse_state->roots.values[parse_node->value_root_index])) {
        parse_node = nullptr;
    }

    if (mal_value_is_object(roots[3])) {
        bool is_array;
        if (!mal_vm_is_array(vm, roots[3], &is_array)) {
            goto done;
        }
        if (is_array) {
            u32 length;
            if (!mal_builtin_array_this_length(vm, roots[3], &length)) {
                goto done;
            }
            for (u32 i = 0; i < length; i++) {
                MalValue key_string = mal_value_from_string(mal_ops_to_string(&vm->heap, mal_value_from_i32((i32) i)));
                MalValue new_element;
                MalJsonParseNode *element_node = mal_json_parse_array_child(
                    parse_node, i);
                if (!mal_json_internalize(
                        vm, roots[0], roots[3], key_string,
                        parse_state, element_node, &new_element, depth + 1)) {
                    goto done;
                }
                MalKey element_key = mal_key_index(i);
                if (mal_value_is_undefined(new_element)) {
                    if (!mal_vm_delete_property(vm, roots[3], element_key) && vm->completion.kind == MAL_COMPLETION_THROW) {
                        goto done;
                    }
                } else if (!mal_json_internalize_set(vm, roots[3], element_key, new_element)) {
                    goto done;
                }
            }
        } else {
            // EnumerableOwnProperties snapshots [[OwnPropertyKeys]], then checks
            // each string key's current [[GetOwnProperty]] descriptor.
            MalRootedKeySnapshot own_keys;
            MalRootedKeySnapshot keys;
            mal_rooted_key_snapshot_init(&own_keys);
            mal_rooted_key_snapshot_init(&keys);
            bool keys_ok = mal_rooted_key_snapshot_own_keys(
                vm, roots[3], &own_keys);
            for (usize i = 0; keys_ok && i < own_keys.count; i++) {
                if (own_keys.keys[i].kind == MAL_KEY_SYMBOL) {
                    continue;
                }
                bool present;
                MalPropertyDesc desc;
                if (!mal_vm_get_own_property(
                        vm, roots[3], own_keys.keys[i], &present, &desc)) {
                    keys_ok = false;
                    break;
                }
                if (present && (desc.flags & MAL_PROPERTY_ENUMERABLE)) {
                    mal_rooted_key_snapshot_append(&keys, own_keys.keys[i]);
                }
            }
            for (usize i = 0; keys_ok && i < keys.count; i++) {
                MalValue key_string = mal_value_from_string(mal_ops_to_string(&vm->heap, keys.keys[i].value));
                MalValue new_element;
                MalJsonParseNode *property_node = mal_json_parse_object_child(
                    parse_state, parse_node, keys.keys[i]);
                if (!mal_json_internalize(
                        vm, roots[0], roots[3], key_string,
                        parse_state, property_node, &new_element, depth + 1)) {
                    keys_ok = false;
                    break;
                }
                if (mal_value_is_undefined(new_element)) {
                    if (!mal_vm_delete_property(vm, roots[3], keys.keys[i]) && vm->completion.kind == MAL_COMPLETION_THROW) {
                        keys_ok = false;
                        break;
                    }
                } else if (!mal_json_internalize_set(vm, roots[3], keys.keys[i], new_element)) {
                    keys_ok = false;
                    break;
                }
            }
            // Root spans are stack-linked: unwind the snapshots in reverse order.
            mal_rooted_key_snapshot_dispose(&keys);
            mal_rooted_key_snapshot_dispose(&own_keys);
            if (!keys_ok) {
                goto done;
            }
        }
    }

    if (!mal_json_internalize_call(vm, roots, parse_state, parse_node, out)) goto done;
    ok = true;

done:
    mal_gc_unroot(&roots_span);
    return ok;
}

#define MAL_JSON_CURSOR(name) mal_json_latin1_cursor_##name
#define MAL_JSON_UNIT u8
#define MAL_JSON_UNITS(segment) ((segment).latin1_units)
#include "json_parse_cursor.h"
#undef MAL_JSON_UNITS
#undef MAL_JSON_UNIT
#undef MAL_JSON_CURSOR

#define MAL_JSON_CURSOR(name) mal_json_utf16_cursor_##name
#define MAL_JSON_UNIT c16
#define MAL_JSON_UNITS(segment) ((segment).utf16_units)
#include "json_parse_cursor.h"
#undef MAL_JSON_UNITS
#undef MAL_JSON_UNIT
#undef MAL_JSON_CURSOR

// Member selection changes the preceding linked text. Keep the decoder's entry aligned.
static __attribute__((aligned(32))) MalValue mal_builtin_json_parse(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    // ToString(text) through the VM so an object argument runs toString/valueOf
    // (which may throw) and a Symbol throws a TypeError.
    MalString *text;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &text)) {
        return mal_value_new_undefined();
    }
    MalValue text_value = mal_value_from_string(text);
    MalRootSpan text_span;
    mal_gc_root(&text_span, &text_value, 1);

    MalValue reviver = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    bool track_source = mal_value_is_callable(reviver);

    MalJsonParseState parse_state = {0};
    if (track_source) {
        mal_rooted_value_list_init(&parse_state.roots);
        mal_rooted_value_list_append(&parse_state.roots, text_value);
    }
    MalJsonParser parser = {
        .vm = vm,
        .source = text,
        .length = mal_string_length(text),
        .position = 0,
        .state = track_source ? &parse_state : nullptr,
    };

    mal_json_parser_init(&parser);
    MalJsonParseNode *root_node = nullptr;
    MalValue result = !track_source && parser.segment.length == parser.length
        ? parser.segment.latin1 ? mal_json_latin1_cursor_value(&parser, 0)
            : mal_json_utf16_cursor_value(&parser, 0)
        : mal_json_parse_value(&parser, &root_node);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_json_parse_node_dispose(root_node);
        if (track_source) {
            mal_rooted_value_list_dispose(&parse_state.roots);
        }
        mal_string_iterator_dispose(&parser.iterator);
        mal_gc_unroot(&text_span);
        return mal_value_new_undefined();
    }
    if (track_source) {
        result = parse_state.roots.values[root_node->value_root_index];
    }

    mal_json_skip_whitespace(&parser);
    if (parser.position != parser.length) {
        mal_json_parse_diagnostic(&parser, MAL_JSON_DIAGNOSTIC_TRAILING);
        mal_json_parse_node_dispose(root_node);
        if (track_source) {
            mal_rooted_value_list_dispose(&parse_state.roots);
        }
        mal_string_iterator_dispose(&parser.iterator);
        mal_gc_unroot(&text_span);
        return mal_value_new_undefined();
    }

    // A callable reviver walks the result bottom-up via InternalizeJSONProperty,
    // rooted in {"" : result}.
    if (track_source) {
        MalObject *root = mal_intrinsic_new_object(vm);
        MalValue empty_key = mal_value_from_string(mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY));
        mal_intrinsic_define_data(vm, root, "", result, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        MalExactScriptCall runtime_callback;
        bool nominated = (vm->exact_script_call == nullptr ||
            vm->exact_script_call->callee != reviver) &&
            mal_vm_prepare_builtin_callback(vm, reviver, &runtime_callback);
        if (nominated) {
            vm->exact_script_call = &runtime_callback;
        }
        MalValue revived;
        bool revived_ok = mal_json_internalize(
            vm, reviver, mal_value_from_object(root), empty_key,
            &parse_state, root_node, &revived, 0);
        if (nominated) vm->exact_script_call = runtime_callback.previous;
        if (!revived_ok) {
            mal_json_parse_node_dispose(root_node);
            mal_rooted_value_list_dispose(&parse_state.roots);
            mal_string_iterator_dispose(&parser.iterator);
            mal_gc_unroot(&text_span);
            return mal_value_new_undefined();
        }
        mal_json_parse_node_dispose(root_node);
        mal_rooted_value_list_dispose(&parse_state.roots);
        mal_string_iterator_dispose(&parser.iterator);
        mal_gc_unroot(&text_span);
        return revived;
    }

    mal_string_iterator_dispose(&parser.iterator);
    mal_gc_unroot(&text_span);
    return result;
}

typedef struct MalJsonProjectedKey {
    const u8 *name;
    usize width;
    u8 mode;
} MalJsonProjectedKey;

static bool mal_json_is_json_whitespace(c16 c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r';
}

static inline void mal_json_project_skip(const u8 **cursor, const u8 *end) {
    while (*cursor != end && mal_json_is_json_whitespace(**cursor)) {
        (*cursor)++;
    }
}

static inline bool mal_json_project_take(const u8 **cursor, const u8 *end, u8 unit) {
    if (*cursor == end || **cursor != unit) return false;
    (*cursor)++;
    return true;
}

static bool mal_json_project_string(const u8 **cursor, const u8 *end, usize *width) {
    *width = mal_json_latin1_safe_run(*cursor, (usize) (end - *cursor));
    *cursor += *width;
    return mal_json_project_take(cursor, end, '"');
}

static bool mal_json_project_integer(const u8 **cursor, const u8 *end, MalValue *value) {
    bool negative = mal_json_project_take(cursor, end, '-');
    if (*cursor == end || (u32) (**cursor - '0') > 9) return false;
    u64 integer = *(*cursor)++ - '0';
    if (integer != 0) {
        for (usize digits = 1; *cursor != end && (u32) (**cursor - '0') < 10; digits++) {
            if (digits == 15) return false;
            integer = integer * 10 + *(*cursor)++ - '0';
        }
    }
    *value = negative && integer == 0 ? MAL_VALUE_NEGATIVE_ZERO
        : mal_ops_number_value(negative ? -(f64) integer : (f64) integer);
    return true;
}

static bool mal_json_project_value(const u8 **cursor, const u8 *end, u8 mode, MalValue *value) {
    if (mode != 'n' && mal_json_project_take(cursor, end, '"')) {
        usize width;
        if (!mal_json_project_string(cursor, end, &width)) return false;
        *value = mal_value_from_i32((i32) width);
        return true;
    }
    if (mode == 'l') return false;
    if (mode == 0 && *cursor != end) {
        const char *literal = nullptr;
        usize width = 4;
        switch (**cursor) {
            case 't': literal = "true"; break;
            case 'f': literal = "false"; width = 5; break;
            case 'n': literal = "null"; break;
        }
        if (literal != nullptr) {
            if ((usize) (end - *cursor) < width || memcmp(*cursor, literal, width) != 0)
                return false;
            *cursor += width;
            return true;
        }
    }
    return mal_json_project_integer(cursor, end, value);
}

bool mal_builtin_json_project(MalVm *vm, MalValue callee, MalValue text,
    const u8 *recipe, usize length, MalValue *fields, usize capacity) {
    if (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != mal_builtin_json_parse ||
        !mal_value_is_string(text) || length == 0) return false;
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#else
    (void) vm;
#endif
    MalString *source = mal_value_to_string(text);
    MalStringSegment segment;
    if (!mal_string_try_get_segment(source, 0, mal_string_length(source), &segment) ||
        !segment.latin1) return false;

    MalJsonProjectedKey requested[8];
    MalJsonProjectedKey names[16];
    MalValue values[countof(requested)];
    u32 count = recipe[0] - '0';
    if (count == 0 || count > capacity || count > countof(requested)) return false;
    usize offset = 1;
    for (u32 i = 0; i < count; i++) {
        if (length - offset < 2) return false;
        u8 mode = recipe[offset++];
        usize width = recipe[offset++];
        if ((mode != 'n' && mode != 'l') || width == 0 || width > length - offset) return false;
        requested[i] = (MalJsonProjectedKey) {.name = recipe + offset, .width = width, .mode = mode};
        offset += width;
    }
    if (offset != length) return false;

    const u8 *cursor = segment.latin1_units;
    const u8 *end = cursor + segment.length;
    mal_json_project_skip(&cursor, end);
    if (!mal_json_project_take(&cursor, end, '{')) return false;
    u32 seen = 0;
    usize named = 0;
    for (;;) {
        mal_json_project_skip(&cursor, end);
        if (!mal_json_project_take(&cursor, end, '"') || named == countof(names)) return false;
        const u8 *key = cursor;
        usize width;
        if (!mal_json_project_string(&cursor, end, &width)) return false;
        if (width == 9 && memcmp(key, "__proto__", width) == 0) return false;
        for (usize i = 0; i < named; i++)
            if (width == names[i].width && memcmp(key, names[i].name, width) == 0) return false;
        names[named++] = (MalJsonProjectedKey) {.name = key, .width = width};
        mal_json_project_skip(&cursor, end);
        if (!mal_json_project_take(&cursor, end, ':')) return false;
        mal_json_project_skip(&cursor, end);
        u32 field = 0;
        for (; field < count; field++)
            if (width == requested[field].width && memcmp(key, requested[field].name, width) == 0) break;
        MalValue value;
        if (!mal_json_project_value(&cursor, end, field < count ? requested[field].mode : 0, &value))
            return false;
        if (field < count) {
            values[field] = value;
            seen |= (u32) 1 << field;
        }
        mal_json_project_skip(&cursor, end);
        if (mal_json_project_take(&cursor, end, '}')) break;
        if (!mal_json_project_take(&cursor, end, ',')) return false;
    }
    mal_json_project_skip(&cursor, end);
    if (cursor != end || seen != ((u32) 1 << count) - 1) return false;
    // Until the complete document validates, the ordinary parser owns every diagnostic.
    memcpy(fields, values, count * sizeof(*fields));
    return true;
}

MalValue mal_builtin_json_stringify_intrinsic(MalVm *vm, MalValue value) {
    return mal_builtin_json_stringify(vm, MAL_VALUE_UNDEFINED, &value, 1, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
}

MalValue mal_builtin_json_parse_intrinsic(MalVm *vm, MalValue text) {
    return mal_builtin_json_parse(
        vm, mal_value_new_undefined(), &text, 1,
        mal_value_new_undefined(), mal_value_new_undefined());
}

/** JSON.isRawJSON(O): true iff O is an object with the [[IsRawJSON]] slot. */
static MalValue mal_builtin_json_is_raw_json(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm;
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalValue value = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    return mal_value_new_boolean(mal_value_is_object(value) && mal_value_to_object(value)->is_raw_json);
}

/**
 * JSON.rawJSON(text): ToString, reject empty / whitespace-edged / invalid JSON,
 * then return a frozen null-prototype object carrying the text as "rawJSON" and
 * the internal [[IsRawJSON]] marker.
 */
static MalValue mal_builtin_json_raw_json(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalString *text;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &text)) {
        return mal_value_new_undefined();
    }
    usize length = mal_string_length(text);
    if (length == 0 ||
        mal_json_is_json_whitespace(mal_string_code_unit_at(text, 0)) ||
        mal_json_is_json_whitespace(mal_string_code_unit_at(text, length - 1))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Invalid raw JSON text");
        return mal_value_new_undefined();
    }

    // Validate as a complete JSON text (rejecting trailing content).
    MalValue text_value = mal_value_from_string(text);
    MalRootSpan text_span;
    mal_gc_root(&text_span, &text_value, 1);
    MalJsonParser parser = {
        .vm = vm,
        .source = text,
        .length = length,
        .position = 0,
        .state = nullptr,
    };
    mal_json_parser_init(&parser);
    MalJsonParseNode *root_node = nullptr;
    mal_json_parse_value(&parser, &root_node);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_string_iterator_dispose(&parser.iterator);
        mal_gc_unroot(&text_span);
        return mal_value_new_undefined();
    }
    mal_json_skip_whitespace(&parser);
    if (parser.position != length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Invalid raw JSON text");
        mal_string_iterator_dispose(&parser.iterator);
        mal_gc_unroot(&text_span);
        return mal_value_new_undefined();
    }

    MalObject *object = mal_object_new(&vm->heap, nullptr);
    mal_intrinsic_define_data(
        vm, object, "rawJSON", text_value,
        MAL_PROPERTY_ENUMERABLE);
    object->is_raw_json = true;
    object->extensible = false;
    mal_string_iterator_dispose(&parser.iterator);
    mal_gc_unroot(&text_span);
    return mal_value_from_object(object);
}

#define MAL_JSON_MEMBERS(X) \
    X(json_stringify, "stringify", 3, mal_builtin_json_stringify) \
    X(json_parse, "parse", 2, mal_builtin_json_parse) \
    X(json_rawJSON, "rawJSON", 1, mal_builtin_json_raw_json) \
    X(json_isRawJSON, "isRawJSON", 1, mal_builtin_json_is_raw_json)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(json, MAL_JSON_MEMBERS)
#undef MAL_JSON_MEMBERS

void mal_builtin_json_install(MalVm *vm) {
    MalObject *json = mal_intrinsic_new_object(vm);
    vm->intrinsics[MAL_INTRINSIC_JSON] = mal_value_from_object(json);

    MalPropertyDesc tag_desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, "JSON")),
        MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(json, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag_desc);

    mal_builtin_members_define(vm, json, MAL_BUILTIN_MEMBER_json);
}
