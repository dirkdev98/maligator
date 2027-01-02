#include "builtin_members.h"
#include "./builtin_regexp.h"

#include <assert.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "ascii.h"
#include "array_object.h"
#include "builtin_iterator.h"
#include "builtin_object.h"
#include "builtin_string.h"
#include "checked_size.h"
#include "ecma_whitespace.h"
#include "error_text.h"
#include "function_object.h"
#include "gc_process.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "profile.h"
#include "regexp_engine.h"
#include "regexp_object.h"
#include "text_buffer.h"
#include "utf16.h"
#include "value.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

// The CreateDataPropertyOrThrow descriptor used for exec result-array members.
#define REGEXP_WEC (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

static inline void regexp_dense_append(
    MalArrayObject *array, u32 index, MalValue value
) {
    if (!mal_array_object_fresh_dense_append(array, value)) {
        mal_array_object_store(array, mal_key_index(index), value);
    }
}

static bool regexp_threw(MalVm *vm) {
    return vm->completion.kind == MAL_COMPLETION_THROW;
}

static bool regexp_throw_string_length(MalVm *vm) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    return false;
}

// Out of line so that the Latin-1 path keeps no local array, which Darwin's stack
// protector would otherwise guard on every call.
static __attribute__((noinline)) MalString *regexp_inline_utf16_copy(
    MalVm *vm, const c16 *units, usize length
) {
    u8 narrow[MAL_STRING_INLINE_LATIN1_CODE_UNITS];
    c16 aggregate = 0;
    for (usize i = 0; i < length; i++) {
        aggregate |= units[i];
        narrow[i] = (u8) units[i];
    }
    return aggregate <= 0xff
        ? mal_string_new_inline_latin1(&vm->heap, narrow, length)
        : mal_string_new_copy(&vm->heap, units, length);
}

// Pieces up to the inline length copy their units straight from the flat subject, as
// split's pieces do: such a copy costs no more than a dependent string and retains
// nothing. Longer pieces keep the slice rules.
static MalValue regexp_substring(MalVm *vm, MalString *s, i32 start, i32 end) {
    usize length = (usize) (end - start);
    if (length == mal_string_length(s)) {
        return mal_value_from_string(s);
    }
    if (length == 1) {
        c16 unit = mal_string_code_unit_at(s, (usize) start);
        MalString *cached = mal_vm_cached_code_unit(vm, unit);
        return mal_value_from_string(cached != nullptr ? cached : mal_intrinsic_code_unit(vm, unit));
    }
    if (length == 0) return mal_value_from_string(mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY));
    if (length > MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        return mal_value_from_string(
            mal_string_new_slice(&vm->heap, s, (usize) start, length)
        );
    }
    MalStringSegment subject = mal_string_flat_segment(s);
    return mal_value_from_string(subject.latin1
        ? mal_string_new_inline_latin1(&vm->heap, subject.latin1_units + start, length)
        : regexp_inline_utf16_copy(vm, subject.utf16_units + start, length));
}

typedef enum RegexpLegacyField {
    REGEXP_LEGACY_INPUT,
    REGEXP_LEGACY_LAST_MATCH,
    REGEXP_LEGACY_LAST_PAREN,
    REGEXP_LEGACY_LEFT_CONTEXT,
    REGEXP_LEGACY_RIGHT_CONTEXT,
    REGEXP_LEGACY_PAREN_1,
} RegexpLegacyField;

enum { REGEXP_LEGACY_PAREN_COUNT = 9 };

// The realm's private Array traces the two strings. Matcher offsets are native
// integers in its cell tail, outside the two dense elements scanned by the GC.
enum { REGEXP_LEGACY_SLOT_INPUT, REGEXP_LEGACY_SLOT_SUBJECT, REGEXP_LEGACY_REFERENCES };

enum {
    REGEXP_COLLECTION_PATTERN = 128,
    REGEXP_COLLECTION_SUBJECT = 64,
    REGEXP_COLLECTION_SLOTS = 256,
    // Matches from which a copy costs less than finding them again.
    REGEXP_COLLECTION_MATCHES = 4,
};

// A formatter matches one pattern against the same format string in every call, and the
// pattern, flags and code units decide the whole batch. Copies root neither string and
// keep a recompiled RegExp apart from its old pattern.
typedef struct RegexpCollectionMemo {
    u16 pattern_length;
    u16 subject_length;
    u16 count;
    u16 groups;
    u32 flags;
    u8 pattern[REGEXP_COLLECTION_PATTERN];
    u8 subject[REGEXP_COLLECTION_SUBJECT];
    i32 pairs[REGEXP_COLLECTION_SLOTS];
} RegexpCollectionMemo;

typedef struct RegexpLegacyState {
    MalArrayObject array;
    MalValue references[REGEXP_LEGACY_REFERENCES];
    i32 groups;
    i32 last_paren[2];
    u32 active;
    i32 pairs[2][MAL_REGEXP_FAST_CAPTURE_SLOTS];
    u32 cached_collections;
    u32 next_collection;
    RegexpCollectionMemo collections[2];
} RegexpLegacyState;

static_assert(offsetof(RegexpLegacyState, references) == sizeof(MalArrayObject));

static RegexpLegacyState *regexp_legacy_state(MalVm *vm) {
    return (RegexpLegacyState *) mal_value_to_array_object(
        vm->intrinsics[MAL_INTRINSIC_REGEXP_LEGACY_STATE]);
}

static __attribute__((noinline)) void regexp_legacy_replace(
    RegexpLegacyState *state, u32 slot, MalValue value
) {
    mal_gc_write_barrier(state->references[slot]);
    state->references[slot] = value;
    mal_array_object_card(&state->array, slot, value);
}

// A miss, a rejected sticky match and a throwing lastIndex write all preserve
// the previous successful match. The matcher writes into the other buffer and
// the realm publishes it only after those checks.
static inline i32 *regexp_match_scratch(RegexpLegacyState *state) {
    return state->pairs[state->active ^ 1u];
}

/* Publishes the match whose captures are in the buffer that `regexp_match_scratch` gave. */
static inline __attribute__((always_inline)) void regexp_legacy_publish(
    RegexpLegacyState *state, MalString *subject, int32_t group_count
) {
    if (__builtin_expect(state->references[REGEXP_LEGACY_SLOT_INPUT] != mal_value_new_undefined(), 0)) {
        regexp_legacy_replace(state, REGEXP_LEGACY_SLOT_INPUT, mal_value_new_undefined());
    }
    MalValue subject_value = mal_value_from_string(subject);
    if (state->references[REGEXP_LEGACY_SLOT_SUBJECT] != subject_value) {
        regexp_legacy_replace(state, REGEXP_LEGACY_SLOT_SUBJECT, subject_value);
    }
    state->groups = group_count;
    state->active ^= 1u;
}

static __attribute__((noinline)) void regexp_legacy_update(
    MalVm *vm, MalString *subject, const int32_t *captures, int32_t group_count
) {
    RegexpLegacyState *state = regexp_legacy_state(vm);
    i32 *next = regexp_match_scratch(state);
    if (captures != next) {
        i32 count = group_count < MAL_REGEXP_FAST_CAPTURE_SLOTS / 2 ? group_count : MAL_REGEXP_FAST_CAPTURE_SLOTS / 2;
        memcpy(next, captures, 2 * (usize) count * sizeof(*next));
    }
    if (group_count > MAL_REGEXP_FAST_CAPTURE_SLOTS / 2) {
        memcpy(state->last_paren, captures + 2 * (usize) (group_count - 1), 2 * sizeof(*next));
    }
    regexp_legacy_publish(state, subject, group_count);
}

static MalValue regexp_legacy_read(MalVm *vm, RegexpLegacyField field) {
    RegexpLegacyState *state = regexp_legacy_state(vm);
    MalValue subject_value = state->references[REGEXP_LEGACY_SLOT_SUBJECT];
    if (field == REGEXP_LEGACY_INPUT) {
        MalValue input = state->references[REGEXP_LEGACY_SLOT_INPUT];
        return mal_value_is_undefined(input) ? subject_value : input;
    }
    MalString *subject = mal_value_to_string(subject_value);
    const i32 *pairs = state->pairs[state->active];
    switch (field) {
    case REGEXP_LEGACY_LAST_MATCH:
        return regexp_substring(vm, subject, pairs[0], pairs[1]);
    case REGEXP_LEGACY_LEFT_CONTEXT:
        return regexp_substring(vm, subject, 0, pairs[0]);
    case REGEXP_LEGACY_RIGHT_CONTEXT:
        return regexp_substring(vm, subject, pairs[1], (i32) mal_string_length(subject));
    default:
        break;
    }
    i32 group = field == REGEXP_LEGACY_LAST_PAREN ? state->groups - 1 :
        (i32) (field - REGEXP_LEGACY_PAREN_1) + 1;
    if (group > 0 && group < state->groups) {
        const i32 *range = group < MAL_REGEXP_FAST_CAPTURE_SLOTS / 2 ? pairs + 2 * group : state->last_paren;
        if (range[0] >= 0) return regexp_substring(vm, subject, range[0], range[1]);
    }
    return mal_value_from_string(mal_intrinsic_ascii(vm, ""));
}

// Decode UTF-8 (regress group names) into a heap MalString of UTF-16 units.
static MalString *regexp_string_from_utf8(MalVm *vm, const uint8_t *bytes, usize len) {
    c16 stack_units[128];
    // UTF-8 can use up to four bytes for two UTF-16 code units. Cap scratch at
    // the output limit and enforce that limit while decoding, not against bytes.
    usize capacity = len < MAL_STRING_MAX_CODE_UNITS ? len : MAL_STRING_MAX_CODE_UNITS;
    usize units_bytes;
    if (!mal_checked_size_multiply(sizeof(c16), capacity, SIZE_MAX, &units_bytes)) {
        regexp_throw_string_length(vm);
        return mal_intrinsic_ascii(vm, (const byte *) "");
    }
    c16 *units = capacity <= 128 ? stack_units : malloc(units_bytes);
    if (units == nullptr) {
        regexp_throw_string_length(vm);
        return mal_intrinsic_ascii(vm, (const byte *) "");
    }
    usize count = 0;
    usize i = 0;
    while (i < len) {
        u32 cp;
        uint8_t b = bytes[i];
        if (b < 0x80) {
            cp = b;
            i += 1;
        } else if ((b & 0xE0) == 0xC0 && len - i >= 2) {
            cp = ((u32) (b & 0x1F) << 6) | (bytes[i + 1] & 0x3F);
            i += 2;
        } else if ((b & 0xF0) == 0xE0 && len - i >= 3) {
            cp = ((u32) (b & 0x0F) << 12) | ((u32) (bytes[i + 1] & 0x3F) << 6) | (bytes[i + 2] & 0x3F);
            i += 3;
        } else if ((b & 0xF8) == 0xF0 && len - i >= 4) {
            cp = ((u32) (b & 0x07) << 18) | ((u32) (bytes[i + 1] & 0x3F) << 12) |
                 ((u32) (bytes[i + 2] & 0x3F) << 6) | (bytes[i + 3] & 0x3F);
            i += 4;
        } else {
            cp = 0xFFFD;
            i += 1;
        }
        usize width = cp <= 0xFFFF ? 1 : 2;
        if (count > MAL_STRING_MAX_CODE_UNITS - width) {
            if (units != stack_units) {
                free(units);
            }
            regexp_throw_string_length(vm);
            return mal_intrinsic_ascii(vm, (const byte *) "");
        }
        if (width == 1) {
            units[count++] = (c16) cp;
        } else {
            mal_utf16_emit_pair(cp, units + count);
            count += 2;
        }
    }
    MalString *result = mal_string_new_copy(&vm->heap, units, count);
    if (units != stack_units) {
        free(units);
    }
    return result;
}

// ParseFlags: validate the flags string and produce the MalRegExpFlag bitmask.
// Rejects duplicates, unknown letters, and `u` together with `v`.
static bool regexp_parse_flags(MalString *flags, u32 *out_bits) {
    usize n = mal_string_length(flags);
    u32 bits = 0;
    for (usize i = 0; i < n; i++) {
        u32 bit;
        switch (mal_string_code_unit_at(flags, i)) {
            case 'd': bit = MAL_REGEXP_JS_HAS_INDICES; break;
            case 'g': bit = MAL_REGEXP_JS_GLOBAL; break;
            case 'i': bit = MAL_REGEXP_JS_IGNORE_CASE; break;
            case 'm': bit = MAL_REGEXP_JS_MULTILINE; break;
            case 's': bit = MAL_REGEXP_JS_DOT_ALL; break;
            case 'u': bit = MAL_REGEXP_JS_UNICODE; break;
            case 'v': bit = MAL_REGEXP_JS_UNICODE_SETS; break;
            case 'y': bit = MAL_REGEXP_JS_STICKY; break;
            default: return false;
        }
        if (bits & bit) {
            return false;
        }
        bits |= bit;
    }
    if ((bits & MAL_REGEXP_JS_UNICODE) && (bits & MAL_REGEXP_JS_UNICODE_SETS)) {
        return false;
    }
    *out_bits = bits;
    return true;
}

static __attribute__((noinline)) MalShape *regexp_instance_shape_create(MalVm *vm) {
    vm->regexp_instance_shape = mal_shape_add_property(
        mal_shape_root(&vm->heap),
        mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LAST_INDEX),
        MAL_PROPERTY_WRITABLE);
    return vm->regexp_instance_shape;
}

// The one-time creation stays out of line so its callers save no registers.
static inline MalShape *regexp_instance_shape(MalVm *vm) {
    MalShape *shape = vm->regexp_instance_shape;
    return shape != nullptr ? shape : regexp_instance_shape_create(vm);
}

// Whether the built-in prototypes still have the methods that they were made with.
static inline bool regexp_methods_intact(const MalVm *vm) {
#if MAL_PRIMORDIALS_LOCKED
    // The locked primordial graph can neither replace one nor take another before it.
    (void) vm;
    return true;
#else
    return mal_vm_watched_methods_intact(vm);
#endif
}

// Exact type + layout reject subclasses, proxies, own overrides, descriptor
// changes, and deleted/re-added symbol/index properties. The monotonic protector
// proves the current realm's RegExp prototype and constructor are still built-ins.
// Every RegExp starts with the instance shape, so the VM holds it whenever a receiver
// can; reading the field keeps the check free of calls and frames. The storage is part of
// the cell from the start and stays the object's own.
static inline __attribute__((always_inline)) bool regexp_is_canonical(
    const MalVm *vm, const MalRegExpObject *re
) {
    assert(re->object.storage_kind == MAL_OBJECT_EMBEDDED);
    return regexp_methods_intact(vm) && mal_object_shape(&re->object) == vm->regexp_instance_shape &&
        re->object_storage.overflow == nullptr &&
        re->object_storage.prototype ==
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]);
}

static inline __attribute__((always_inline)) bool regexp_canonical_instance(
    MalVm *vm, MalValue value, MalRegExpObject **out
) {
    if (!mal_value_is_regexp_object(value)) return false;
    MalRegExpObject *re = mal_value_to_regexp_object(value);
    if (!regexp_is_canonical(vm, re)) return false;
    *out = re;
    return true;
}

/* The slot of `lastIndex` in a RegExp with the instance shape, of which it is the only property. */
static inline MalValue *regexp_last_index_slot(const MalRegExpObject *re) {
    return (MalValue *) re->object_storage.fields;
}

/* Whether that holds an index, as every match leaves it, of which the conversion runs no code. */
static inline bool regexp_last_index_is_plain(const MalRegExpObject *re) {
    MalValue value = *regexp_last_index_slot(re);
    return mal_value_is_int32(value) && mal_value_to_i32(value) >= 0;
}

// RegExp.prototype.flags returns flags in d g i m s u v y order, which can
// differ from [[OriginalFlags]]. Reuse that internal string when it is already
// canonical; otherwise materialize the same primitive string as the generic
// eight-getter algorithm.
static MalString *regexp_canonical_flags_string(MalVm *vm, MalRegExpObject *re) {
    static const struct {
        u32 bit;
        c16 ch;
    } table[] = {
        {MAL_REGEXP_JS_HAS_INDICES, 'd'}, {MAL_REGEXP_JS_GLOBAL, 'g'},
        {MAL_REGEXP_JS_IGNORE_CASE, 'i'}, {MAL_REGEXP_JS_MULTILINE, 'm'},
        {MAL_REGEXP_JS_DOT_ALL, 's'}, {MAL_REGEXP_JS_UNICODE, 'u'},
        {MAL_REGEXP_JS_UNICODE_SETS, 'v'}, {MAL_REGEXP_JS_STICKY, 'y'},
    };
    c16 units[8];
    usize length = 0;
    for (usize i = 0; i < countof(table); i++) {
        if ((re->flag_bits & table[i].bit) != 0) {
            units[length++] = table[i].ch;
        }
    }
    if (mal_string_length(re->flags) == length) {
        usize i = 0;
        while (i < length && mal_string_code_unit_at(re->flags, i) == units[i]) {
            i++;
        }
        if (i == length) {
            return re->flags;
        }
    }
    return mal_string_new_copy(&vm->heap, units, length);
}

static u32 regexp_regress_flags(u32 js) {
    u32 r = 0;
    if (js & MAL_REGEXP_JS_IGNORE_CASE) r |= MAL_REGEXP_FLAG_IGNORE_CASE;
    if (js & MAL_REGEXP_JS_MULTILINE) r |= MAL_REGEXP_FLAG_MULTILINE;
    if (js & MAL_REGEXP_JS_DOT_ALL) r |= MAL_REGEXP_FLAG_DOT_ALL;
    if (js & MAL_REGEXP_JS_UNICODE) r |= MAL_REGEXP_FLAG_UNICODE;
    if (js & MAL_REGEXP_JS_UNICODE_SETS) r |= MAL_REGEXP_FLAG_UNICODE_SETS;
    if (js & MAL_REGEXP_JS_STICKY) r |= MAL_REGEXP_FLAG_STICKY;
    return r;
}

// EscapeRegExpPattern: the `.source` form. Empty -> "(?:)"; otherwise escape an
// unescaped "/" outside a character class and the four line terminators. One that a
// backslash precedes takes that one: another would leave an escaped backslash.
static MalValue regexp_escape_pattern(MalVm *vm, MalString *src, bool unicode_sets) {
    usize n = mal_string_length(src);
    if (n == 0) {
        return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "(?:)"));
    }
    usize capacity = 0;
    usize bytes;
    bool rewrites = false;
    bool prev_backslash = false;
    usize class_depth = 0;
    for (usize i = 0; i < n; i++) {
        c16 c = mal_string_code_unit_at(src, i);
        if (!prev_backslash) {
            if (c == '[' && (class_depth == 0 || unicode_sets)) class_depth++;
            else if (c == ']' && class_depth > 0) class_depth--;
        }
        bool separates = c == 0x2028 || c == 0x2029;
        bool ends_line = separates || c == '\n' || c == '\r';
        bool escapes = ends_line || (c == '/' && class_depth == 0);
        usize extra = (separates ? 5 : 1) + (escapes && !prev_backslash ? 1 : 0);
        rewrites |= ends_line || extra > 1;
        if (!mal_checked_size_add(capacity, extra, MAL_STRING_MAX_CODE_UNITS, &capacity)) {
            regexp_throw_string_length(vm);
            return mal_value_new_undefined();
        }
        prev_backslash = (c == '\\') && !prev_backslash;
    }
    // The overwhelmingly common source contains no literal delimiter or line
    // terminator that EscapeRegExpPattern must rewrite. Primitive strings are
    // immutable, so the retained [[OriginalSource]] is already the exact result.
    if (!rewrites) {
        return mal_value_from_string(src);
    }
    if (!mal_checked_size_multiply(sizeof(c16), capacity, SIZE_MAX, &bytes)) {
        regexp_throw_string_length(vm);
        return mal_value_new_undefined();
    }
    c16 *buf = mal_heap_alloc_raw_profiled(
        &vm->heap, bytes, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    usize out = 0;
    prev_backslash = false;
    class_depth = 0;
    for (usize i = 0; i < n; i++) {
        c16 c = mal_string_code_unit_at(src, i);
        if (!prev_backslash) {
            if (c == '[' && (class_depth == 0 || unicode_sets)) class_depth++;
            else if (c == ']' && class_depth > 0) class_depth--;
        }
        bool ends_line = c == '\n' || c == '\r' || c == 0x2028 || c == 0x2029;
        if (!prev_backslash && (ends_line || (c == '/' && class_depth == 0))) {
            buf[out++] = '\\';
        }
        if (c == '\n') {
            buf[out++] = 'n';
        } else if (c == '\r') {
            buf[out++] = 'r';
        } else if (ends_line) {
            const char *hex = "0123456789abcdef";
            buf[out++] = 'u';
            buf[out++] = '2';
            buf[out++] = '0';
            buf[out++] = (c16) hex[(c >> 4) & 0xF];
            buf[out++] = (c16) hex[c & 0xF];
        } else {
            buf[out++] = c;
        }
        prev_backslash = (c == '\\') && !prev_backslash;
    }
    return mal_value_from_string(mal_string_new_owned(&vm->heap, buf, out));
}

static void regexp_initialize_state(
    MalVm *vm, MalRegExpObject *re, void *matcher, bool borrowed, MalString *pattern,
    MalString *flags_str, u32 bits
) {
    re->matcher = matcher;
    re->matcher_borrowed = borrowed;
    re->source = pattern;
    re->source_plain = false;
    re->flags = flags_str;
    re->flag_bits = bits;
    // lastIndex is a { writable, !enumerable, !configurable } own data property,
    // stored in the object's own cell so a RegExp needs no separate field array.
    MalObject *object = (MalObject *) re;
    assert(mal_object_shape(object)->inline_count == 0 && mal_object_fields(object) == nullptr);
    re->last_index_field = mal_value_from_i32(0);
    mal_object_set_fields_pointer(object, &re->last_index_field);
    object->slot_capacity = 1;
    mal_object_set_shape(object, regexp_instance_shape(vm));
}

#define REGEXP_TEMPLATE_LIMIT 4096
enum {
    REGEXP_COMPUTED_TEMPLATE_LIMIT = 32,
    REGEXP_COMPUTED_TEMPLATE_MISS_INDEX_BITS = 6,
    REGEXP_COMPUTED_TEMPLATE_MAX_PATTERN = 4096,
};

typedef struct RegexpTemplate {
    const MalString *pattern;
    const MalString *flags;
    // Null until something matches with the pair.
    void *matcher;
    // The object `mal_regexp_shared` gives, or null. `regexp_mark_shared` roots it.
    MalRegExpObject *shared;
    u32 bits;
} RegexpTemplate;

typedef struct RegexpComputedTemplate {
    // Borrows `units`, which the entry owns; null marks a free entry.
    MalString pattern;
    void *units;
    void *matcher;
    u32 bits;
} RegexpComputedTemplate;

typedef struct RegexpComputedTemplates {
    usize count;
    RegexpComputedTemplate entries[2 * REGEXP_COMPUTED_TEMPLATE_LIMIT];
    u64 recent_miss_hashes[1u << REGEXP_COMPUTED_TEMPLATE_MISS_INDEX_BITS];
    u64 recent_miss_bits;
} RegexpComputedTemplates;

/** Open addressing over (pattern, flags) identity; a null pattern marks a free entry. */
struct MalRegExpTemplates {
    RegexpTemplate *entries;
    usize capacity;
    usize count;
    RegexpComputedTemplates *computed;
};

static void regexp_templates_free(MalVm *vm) {
    struct MalRegExpTemplates *templates = vm->regexp_templates;
    if (templates == nullptr) return;
    for (usize i = 0; i < templates->capacity; i++) {
        mal_gc_process_release(mal_regexp_release_matcher(templates->entries[i].matcher));
    }
    if (templates->computed != nullptr) {
        RegexpComputedTemplates *computed = templates->computed;
        for (usize i = 0; i < countof(computed->entries); i++) {
            mal_gc_process_release(mal_regexp_release_matcher(computed->entries[i].matcher));
            free(computed->entries[i].units);
        }
        free(computed);
    }
    free(templates->entries);
    free(templates);
    vm->regexp_templates = nullptr;
}

static usize regexp_template_home(
    const struct MalRegExpTemplates *templates, const MalString *pattern, const MalString *flags
) {
    u64 key = ((uptr) pattern ^ ((uptr) flags << 1)) * 0x9E3779B97F4A7C15ull;
    return (usize) (key >> 32) & (templates->capacity - 1);
}

static bool regexp_templates_grow(struct MalRegExpTemplates *templates) {
    usize capacity = templates->capacity == 0 ? 64 : templates->capacity * 2;
    RegexpTemplate *entries = calloc(capacity, sizeof(*entries));
    if (entries == nullptr) return false;
    RegexpTemplate *old = templates->entries;
    usize old_capacity = templates->capacity;
    templates->entries = entries;
    templates->capacity = capacity;
    for (usize i = 0; i < old_capacity; i++) {
        if (old[i].pattern == nullptr) continue;
        usize index = regexp_template_home(templates, old[i].pattern, old[i].flags);
        while (entries[index].pattern != nullptr) index = (index + 1) & (capacity - 1);
        entries[index] = old[i];
    }
    free(old);
    return true;
}

static struct MalRegExpTemplates *regexp_templates_get(MalVm *vm) {
    struct MalRegExpTemplates *templates = vm->regexp_templates;
    if (templates == nullptr) {
        templates = calloc(1, sizeof(*templates));
        if (templates == nullptr) return nullptr;
        if (!mal_vm_register_runtime_cleanup(vm, regexp_templates_free)) {
            free(templates);
            return nullptr;
        }
        vm->regexp_templates = templates;
    }
    return templates;
}

static bool regexp_template_has_identity(const MalString *pattern, const MalString *flags) {
    return (pattern->property_atom || pattern->header.storage == MAL_HEAP_STORAGE_IMMORTAL) &&
        (flags->property_atom || flags->header.storage == MAL_HEAP_STORAGE_IMMORTAL);
}

// Atoms and image constants live as long as the VM, so their identity names one
// matcher that objects can borrow for the VM's lifetime.
static RegexpTemplate *regexp_template_slot(
    MalVm *vm, const MalString *pattern, const MalString *flags
) {
    struct MalRegExpTemplates *templates = regexp_templates_get(vm);
    if (templates == nullptr) return nullptr;
    if (templates->count < REGEXP_TEMPLATE_LIMIT &&
        (templates->count + 1) * 2 > templates->capacity && !regexp_templates_grow(templates)) {
        return nullptr;
    }
    usize index = regexp_template_home(templates, pattern, flags);
    while (templates->entries[index].pattern != nullptr) {
        RegexpTemplate *entry = &templates->entries[index];
        if (entry->pattern == pattern && entry->flags == flags) return entry;
        index = (index + 1) & (templates->capacity - 1);
    }
    return templates->count < REGEXP_TEMPLATE_LIMIT ? &templates->entries[index] : nullptr;
}

// A pattern built at run time is a new string every time, so no hash of it is cached yet. An
// entry is compared in full, so a sample is enough to tell long patterns apart.
static u64 regexp_computed_template_hash(MalString *pattern, u32 bits) {
    enum { SAMPLE = 16 };
    usize length = mal_string_length(pattern);
    u64 hash;
    if (length <= 4 * SAMPLE) {
        hash = mal_string_hash(pattern);
    } else {
        c16 units[3 * SAMPLE];
        mal_string_copy_range_to(pattern, 0, SAMPLE, units);
        mal_string_copy_range_to(pattern, length / 2, SAMPLE, units + SAMPLE);
        mal_string_copy_range_to(pattern, length - SAMPLE, SAMPLE, units + 2 * SAMPLE);
        hash = mal_string_hash_code_units(units, countof(units)) + length;
    }
    return (hash ^ bits) * UINT64_C(0x9e3779b97f4a7c15);
}

// The pair's entry, or with `reserves` a free one once the pair comes back soon enough. A
// first match must not count as coming back.
static RegexpComputedTemplate *regexp_computed_template_slot(
    MalVm *vm, MalString *pattern, u32 bits, bool reserves
) {
    if (mal_string_length(pattern) > REGEXP_COMPUTED_TEMPLATE_MAX_PATTERN) return nullptr;
    struct MalRegExpTemplates *templates = regexp_templates_get(vm);
    if (templates == nullptr) return nullptr;
    if (templates->computed == nullptr) {
        templates->computed = calloc(1, sizeof(*templates->computed));
        if (templates->computed == nullptr) return nullptr;
    }
    RegexpComputedTemplates *computed = templates->computed;
    u64 hash = regexp_computed_template_hash(pattern, bits);
    usize mask = countof(computed->entries) - 1;
    usize index = (hash >> 32) & mask;
    for (;;) {
        RegexpComputedTemplate *entry = &computed->entries[index];
        if (entry->units == nullptr) {
            if (!reserves || computed->count >= REGEXP_COMPUTED_TEMPLATE_LIMIT) return nullptr;
            // Require recent reuse before reserving a slot for the VM's lifetime.
            usize miss_index = hash >> (64 - REGEXP_COMPUTED_TEMPLATE_MISS_INDEX_BITS);
            u64 miss_bit = UINT64_C(1) << miss_index;
            if (computed->recent_miss_hashes[miss_index] == hash &&
                (computed->recent_miss_bits & miss_bit) != 0) return entry;
            computed->recent_miss_hashes[miss_index] = hash;
            computed->recent_miss_bits |= miss_bit;
            return nullptr;
        }
        if (entry->bits == bits && mal_string_equals(pattern, &entry->pattern)) return entry;
        index = (index + 1) & mask;
    }
}

static bool regexp_computed_template_fill(
    MalVm *vm, RegexpComputedTemplate *entry, MalString *pattern, void *matcher, u32 bits
) {
    // Own only the key units. The original string may be collected while other
    // RegExps still borrow the matcher, so entries stay until VM teardown.
    usize length = mal_string_length(pattern);
    void *units = malloc((length + 1) * (pattern->latin1 ? sizeof(u8) : sizeof(c16)));
    if (units == nullptr) return false;
    if (pattern->latin1) {
        mal_string_copy_latin1_to(pattern, units);
        mal_string_init_external_latin1(&entry->pattern, units, length);
    } else {
        mal_string_copy_range_to(pattern, 0, length, units);
        mal_string_init_external(&entry->pattern, units, length);
    }
    mal_string_hash(&entry->pattern);
    entry->units = units;
    entry->matcher = matcher;
    entry->bits = bits;
    vm->regexp_templates->computed->count++;
    return true;
}

/*
 * Checks a pattern under parsed flags, and sets `matcher` to null or to what matches it, which
 * `matching` needs now. False with a pending SyntaxError for a pattern the engine rejects.
 */
static bool regexp_compile_pattern(
    MalVm *vm, MalString *pattern, MalString *flags, u32 bits, bool matching, void **matcher
) {
    // Copy instead of bridging: widening would permanently double the storage
    // of a compact pattern string that the engine only reads during compilation.
    usize pattern_length = mal_string_length(pattern);
    c16 stack_units[256];
    c16 *pattern_units = pattern_length <= countof(stack_units)
        ? stack_units : malloc(sizeof(c16) * pattern_length);
    if (pattern_units == nullptr) abort();
    mal_string_copy_range_to(pattern, 0, pattern_length, pattern_units);
    // The engine's reason completes the words, so it can't have a directive of its own.
    char words[128] = "Invalid regular expression: /%1/%2: ";
    usize prefix = strlen(words);
    const MalRegExpEngine *engine = mal_regexp_require_engine();
    const uint16_t *units = (const uint16_t *) pattern_units;
    u32 engine_flags = regexp_regress_flags(bits);
    bool accepted;
    if (matching) {
        *matcher = engine->compile(
            units, pattern_length, engine_flags, words + prefix, sizeof words - prefix);
        accepted = *matcher != nullptr;
    } else {
        accepted = engine->check(
            units, pattern_length, engine_flags, matcher, words + prefix, sizeof words - prefix);
    }
    if (pattern_units != stack_units) free(pattern_units);
    if (!accepted) {
        mal_error_throw_words(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, words,
            mal_value_from_string(pattern), mal_value_from_string(flags));
    }
    return accepted;
}

static void regexp_template_fill(
    MalVm *vm, RegexpTemplate *template, MalString *pattern, MalString *flags, void *matcher,
    u32 bits
) {
    *template = (RegexpTemplate) {
        .pattern = pattern,
        .flags = flags,
        .matcher = matcher,
        .bits = bits,
    };
    vm->regexp_templates->count++;
}

typedef struct RegexpMatcherBinding {
    // Null until something matches with the pair.
    void *matcher;
    u32 bits;
    // A VM template owns the matcher; otherwise the caller owns one reference.
    bool borrowed;
} RegexpMatcherBinding;

/*
 * RegExpInitialize's flag validation and pattern parse, answered from the VM's templates when
 * the pair has one. Throws the SyntaxError without touching any object, so a failed
 * RegExp.prototype.compile leaves its receiver unchanged.
 *
 * Programs make many RegExps while their modules load and match with few of them, and the
 * matcher costs several times the parse. So a new RegExp gets a matcher only when a template or
 * the engine has one, and `regexp_matcher` asks again with `matching` for the first match.
 */
static bool regexp_bind_matcher(
    MalVm *vm, MalString *pattern, MalString *flags_str, bool matching, RegexpMatcherBinding *out
) {
    RegexpTemplate *template = nullptr;
    RegexpComputedTemplate *computed = nullptr;
    void **kept = nullptr;
    u32 bits;
    bool identity = regexp_template_has_identity(pattern, flags_str);
    if (identity) {
        template = regexp_template_slot(vm, pattern, flags_str);
        if (template != nullptr && template->pattern != nullptr) {
            kept = &template->matcher;
            bits = template->bits;
        }
    }
    if (kept == nullptr && !regexp_parse_flags(flags_str, &bits)) {
        MalValue flags = mal_value_from_string(flags_str);
        mal_error_throw_words(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE,
            "Invalid flags supplied to RegExp constructor '%1'", flags, flags);
        return false;
    }
    if (!identity) {
        computed = regexp_computed_template_slot(vm, pattern, bits, !matching);
        if (computed != nullptr && computed->units != nullptr) kept = &computed->matcher;
    }
    if (kept != nullptr) {
        if (matching && *kept == nullptr &&
            !regexp_compile_pattern(vm, pattern, flags_str, bits, true, kept)) return false;
        *out = (RegexpMatcherBinding) { *kept, bits, true };
        return true;
    }
    void *matcher;
    if (!regexp_compile_pattern(vm, pattern, flags_str, bits, matching, &matcher)) return false;
    if (template != nullptr) {
        regexp_template_fill(vm, template, pattern, flags_str, matcher, bits);
    }
    bool borrowed = template != nullptr || (computed != nullptr &&
        regexp_computed_template_fill(vm, computed, pattern, matcher, bits));
    *out = (RegexpMatcherBinding) { matcher, bits, borrowed };
    return true;
}

// The compiler has checked a literal's grammar, so it borrows its template without a parse.
static bool regexp_initialize_literal(
    MalVm *vm, MalRegExpObject *re, MalString *pattern, MalString *flags_str
) {
    if (!regexp_template_has_identity(pattern, flags_str)) return false;
    RegexpTemplate *template = regexp_template_slot(vm, pattern, flags_str);
    if (template == nullptr) return false;
    if (template->pattern == nullptr) {
        u32 bits;
        if (!regexp_parse_flags(flags_str, &bits)) return false;
        regexp_template_fill(vm, template, pattern, flags_str, nullptr, bits);
    }
    regexp_initialize_state(vm, re, template->matcher, true, pattern, flags_str, template->bits);
    return true;
}

static __attribute__((noinline)) void *regexp_first_matcher(MalVm *vm, MalRegExpObject *re) {
    RegexpMatcherBinding binding;
    if (!regexp_bind_matcher(vm, re->source, re->flags, true, &binding)) return nullptr;
    re->matcher = binding.matcher;
    re->matcher_borrowed = binding.borrowed;
    return re->matcher;
}

// The object's matcher, or null with a pending SyntaxError.
static inline __attribute__((always_inline)) void *regexp_matcher(MalVm *vm, MalRegExpObject *re) {
    return __builtin_expect(re->matcher != nullptr, 1) ? re->matcher : regexp_first_matcher(vm, re);
}

static bool regexp_initialize(MalVm *vm, MalRegExpObject *re, MalString *pattern, MalString *flags_str) {
    RegexpMatcherBinding binding;
    if (!regexp_bind_matcher(vm, pattern, flags_str, false, &binding)) return false;
    regexp_initialize_state(
        vm, re, binding.matcher, binding.borrowed, pattern, flags_str, binding.bits);
    return true;
}

// `engine.regexp: false` leaves %RegExp% uninstalled. Every RegExp object starts at
// a guarded entry, so under that policy none exists and no matcher compiles.
static bool regexp_policy_allows(MalVm *vm) {
    if ((vm->engine_policy & MAL_ENGINE_POLICY_NO_REGEXP) == 0) return true;
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "RegExp is disabled (engine.regexp is false)");
    return false;
}

MalValue mal_regexp_create(MalVm *vm, MalString *pattern, MalString *flags) {
    if (!regexp_policy_allows(vm)) return mal_value_new_undefined();
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]);
    MalRegExpObject *re = mal_regexp_object_new(&vm->heap, prototype);
    if (!regexp_initialize_literal(vm, re, pattern, flags) && !regexp_initialize(vm, re, pattern, flags)) {
        return mal_value_new_undefined();
    }
    return mal_value_from_regexp_object(re);
}

static void regexp_mark_shared(MalVm *vm, void *data) {
    (void) data;
    const struct MalRegExpTemplates *templates = vm->regexp_templates;
    if (templates == nullptr) return;
    for (usize i = 0; i < templates->capacity; i++) {
        MalRegExpObject *shared = templates->entries[i].shared;
        if (shared != nullptr) mal_gc_mark_value(mal_value_from_regexp_object(shared));
    }
}

static __attribute__((noinline)) MalValue regexp_make_shared(
    MalVm *vm, MalString *pattern, MalString *flags
) {
    // An object holds the prototype of its realm.
    if (MAL_REALMS || !regexp_template_has_identity(pattern, flags)) {
        return mal_regexp_create(vm, pattern, flags);
    }
    RegexpTemplate *template = regexp_template_slot(vm, pattern, flags);
    if (template != nullptr && template->shared != nullptr) {
        return mal_value_from_regexp_object(template->shared);
    }
    MalValue created = mal_regexp_create(vm, pattern, flags);
    // Without an error the template is filled now, unless the table is full.
    if (template != nullptr && template->pattern != nullptr) {
        template->shared = mal_value_to_regexp_object(created);
        mal_gc_register_root_source(regexp_mark_shared, nullptr);
    }
    return created;
}

// A program asks for the same few RegExps over and over, most of which are where their hash
// says. Strings that have an entry outlive it, so no other string is at their address.
MalValue mal_regexp_shared(MalVm *vm, MalString *pattern, MalString *flags) {
    const struct MalRegExpTemplates *templates = vm->regexp_templates;
    if (templates != nullptr && templates->capacity != 0) {
        const RegexpTemplate *entry = &templates->entries[regexp_template_home(templates, pattern, flags)];
        if (entry->pattern == pattern && entry->flags == flags && entry->shared != nullptr) {
            return mal_value_from_regexp_object(entry->shared);
        }
    }
    return regexp_make_shared(vm, pattern, flags);
}

// ---------------------------------------------------------------------------
// lastIndex helpers
// ---------------------------------------------------------------------------

static MalObject *regexp_exact_last_index_object(
    MalVm *vm, MalValue value
) {
    if (!mal_value_is_regexp_object(value)) return nullptr;
    MalObject *object = (MalObject *) mal_value_to_regexp_object(value);
    if (mal_object_shape(object) != regexp_instance_shape(vm) || mal_object_fields(object) == nullptr) {
        return nullptr;
    }
    return object;
}

static bool regexp_get_last_index_slow(MalVm *vm, MalValue r, i64 *out) {
    MalValue v;
    MalObject *exact = regexp_exact_last_index_object(vm, r);
    if (exact != nullptr) {
        v = mal_object_field_load(exact, mal_object_shape(exact)->props[0].slot);
    } else {
        if (!mal_vm_get_property(
                vm, r,
                mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LAST_INDEX),
                &v)) {
            return false;
        }
    }
    f64 num;
    if (!mal_vm_to_number(vm, v, &num)) {
        return false;
    }
    // ToLength: NaN/negatives clamp to 0, cap at 2^53-1.
    *out = (i64) mal_ops_number_to_length(num);
    return true;
}

// Every exec reads and writes lastIndex. The exact layout keeps it in a plain
// writable slot, and a small integer there, which a match end always leaves,
// needs no conversion: reading and writing it runs no code.
static inline __attribute__((always_inline)) bool regexp_plain_last_index(
    MalVm *vm, MalValue r, i64 *out
) {
    if (!mal_value_is_regexp_object(r)) return false;
    const MalObject *object = (const MalObject *) mal_value_to_regexp_object(r);
    if (mal_object_shape(object) != vm->regexp_instance_shape) return false;
    MalValue value = mal_object_field_load_shaped(object, 0);
    if (!mal_value_is_int32(value) || mal_value_to_i32(value) < 0) return false;
    *out = mal_value_to_i32(value);
    return true;
}

static inline __attribute__((always_inline)) bool regexp_get_last_index(
    MalVm *vm, MalValue r, i64 *out
) {
    return regexp_plain_last_index(vm, r, out) || regexp_get_last_index_slow(vm, r, out);
}

static bool regexp_set_last_index_slow(MalVm *vm, MalValue r, i64 value) {
    // Match ends fit the string-length cap, but the empty-match advance path
    // applies ToLength to user-observable lastIndex and may advance 2^53-1 to
    // exactly 2^53. Preserve that value instead of assuming every write is a
    // native match offset.
    assert(value >= 0 && (f64) value <= MAL_NUMBER_MAX_SAFE_INTEGER + 1.0);
    MalValue index_value = mal_ops_number_value((f64) value);
    MalObject *exact = regexp_exact_last_index_object(vm, r);
    if (exact != nullptr) {
        mal_object_field_store(exact, mal_object_shape(exact)->props[0].slot, index_value);
        return true;
    }
    MalKey key = mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LAST_INDEX);
    if (!mal_vm_set_property(vm, r, key, index_value, r))
        mal_error_throw_refused(vm, r, key, MAL_REFUSED_SET);
    return !regexp_threw(vm);
}

static inline __attribute__((always_inline)) bool regexp_set_last_index(
    MalVm *vm, MalValue r, i64 value
) {
    if (value <= INT32_MAX && mal_value_is_regexp_object(r)) {
        MalObject *object = (MalObject *) mal_value_to_regexp_object(r);
        if (mal_object_shape(object) == vm->regexp_instance_shape) {
            mal_object_field_store_shaped(object, 0, mal_value_from_i32((i32) value));
            return true;
        }
    }
    return regexp_set_last_index_slow(vm, r, value);
}

static MalRegExpGroupLayout regexp_unnamed_layout;

static __attribute__((noinline)) MalRegExpGroupLayout *regexp_group_layout_create(
    MalVm *vm, MalRegExpObject *re
) {
    i32 count = mal_regexp_require_engine()->capture_name_count(re->matcher);
    if (count == 0) {
        re->group_layout = &regexp_unnamed_layout;
        return re->group_layout;
    }
    usize bytes;
    if (!mal_checked_size_multiply(sizeof(MalRegExpNamedCapture), (usize) count,
                                   SIZE_MAX - sizeof(MalRegExpGroupLayout), &bytes)) {
        regexp_throw_string_length(vm);
        return nullptr;
    }
    MalRegExpGroupLayout *layout = malloc(sizeof(*layout) + bytes);
    if (layout == nullptr) {
        regexp_throw_string_length(vm);
        return nullptr;
    }
    *layout = (MalRegExpGroupLayout) {
        .refs = 1,
        .count = (u32) count,
        .shape = mal_shape_root(&vm->heap),
    };
    for (i32 i = 0; i < count; i++) {
        const uint8_t *name_bytes;
        i32 capture;
        i32 name_length = mal_regexp_require_engine()->capture_name(re->matcher, i, &name_bytes, &capture);
        assert(name_length > 0 && capture > 0);
        MalString *name = mal_property_atomize_string(
            vm, regexp_string_from_utf8(vm, name_bytes, (usize) name_length));
        u32 slot = layout->distinct_count;
        for (i32 previous = 0; previous < i; previous++) {
            if (layout->captures[previous].name == name) {
                slot = layout->captures[previous].slot;
                break;
            }
        }
        if (slot == layout->distinct_count) {
            layout->distinct_count++;
            if (layout->distinct_count <= MAL_SHAPE_MAX_INLINE_SLOTS) {
                MalKey key = {.kind = MAL_KEY_STRING, .value = mal_value_from_string(name)};
                layout->shape = mal_shape_add_property(layout->shape, key, REGEXP_WEC);
            } else {
                layout->shape = nullptr;
            }
        }
        layout->captures[i] = (MalRegExpNamedCapture) {
            .name = name, .capture = (u32) capture, .slot = slot,
        };
        mal_gc_card(&re->object.header, mal_value_from_string(name));
        if (mal_gc_marking_active) mal_gc_satb_record(mal_value_from_string(name));
    }
    mal_profile_native_allocation(&vm->heap, sizeof(*layout) + bytes, MAL_PROFILE_ALLOCATION_FAMILY_REGEXP);
    re->group_layout = layout;
    mal_heap_cell_needs_finalizer(&re->object.header);
    return layout;
}

// Every result reads the layout, which is built once per matcher; the hit keeps the
// builder's frame off the exec path.
static inline MalRegExpGroupLayout *regexp_group_layout(MalVm *vm, MalRegExpObject *re) {
    return re->group_layout != nullptr ? re->group_layout : regexp_group_layout_create(vm, re);
}

static u32 regexp_participating_named_capture(
    const MalRegExpGroupLayout *layout, const int32_t *offsets, const MalString *name
) {
    for (u32 i = 0; i < layout->count; i++) {
        const MalRegExpNamedCapture *capture = &layout->captures[i];
        if (offsets[2 * capture->capture] >= 0 && mal_string_equals(capture->name, name)) {
            return capture->capture;
        }
    }
    return UINT32_MAX;
}

// Both named views select values from their already built numeric captures. In
// particular, an indices name must reuse that capture's pair, even when another
// capture has the same range. Duplicate names select the participating alternative.
static MalValue regexp_build_groups(
    MalVm *vm, const MalRegExpGroupLayout *layout, const MalValue *captures, u32 capture_count
) {
    if (layout->count == 0) return mal_value_new_undefined();
    MalValue inline_values[MAL_SHAPE_MAX_INLINE_SLOTS];
    MalValue *values = layout->shape != nullptr
        ? inline_values : malloc(sizeof(MalValue) * layout->distinct_count);
    if (values == nullptr) {
        regexp_throw_string_length(vm);
        return mal_value_new_undefined();
    }
    for (u32 i = 0; i < layout->distinct_count; i++) values[i] = mal_value_new_undefined();
    for (u32 i = 0; i < layout->count; i++) {
        const MalRegExpNamedCapture *capture = &layout->captures[i];
        assert(capture->capture < capture_count);
        (void) capture_count;
        MalValue value = captures[capture->capture];
        if (!mal_value_is_undefined(value)) values[capture->slot] = value;
    }
    MalObject *groups;
    if (layout->shape != nullptr) {
        groups = mal_object_new_shaped(&vm->heap, nullptr, layout->shape, values, layout->distinct_count);
    } else {
        groups = mal_object_new(&vm->heap, nullptr);
        u32 defined = 0;
        for (u32 i = 0; i < layout->count; i++) {
            const MalRegExpNamedCapture *capture = &layout->captures[i];
            if (capture->slot != defined) continue;
            MalKey key = {.kind = MAL_KEY_STRING, .value = mal_value_from_string(capture->name)};
            MalPropertyDesc desc = mal_intrinsic_data_desc(values[defined++], REGEXP_WEC);
            mal_object_define_own(groups, key, &desc);
        }
        free(values);
    }
    return mal_value_from_object(groups);
}

static MalValue regexp_build_indices(
    MalVm *vm, const MalRegExpGroupLayout *layout, const int32_t *caps, int32_t ngroups, MalValue *elements
) {
    if (vm->regexp_indices_shape == nullptr) {
        MalString *keys[1] = {mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_GROUPS)};
        vm->regexp_indices_shape = mal_shape_from_string_keys(&vm->heap, keys, 1);
    }
    for (int32_t i = 0; i < ngroups; i++) {
        int32_t cs = caps[2 * i];
        int32_t ce = caps[2 * i + 1];
        MalValue entry;
        if (cs < 0) {
            entry = mal_value_new_undefined();
        } else {
            MalValue values[2] = {
                mal_value_from_i32(cs), mal_value_from_i32(ce),
            };
            MalArrayObject *pair = mal_array_object_new_from_values(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
                values, 2);
            entry = mal_value_from_object((MalObject *) pair);
        }
        elements[i] = entry;
    }
    MalValue groups = layout->count == 0 ? mal_value_new_undefined()
        : regexp_build_groups(vm, layout, elements, (u32) ngroups);
    MalArrayObject *indices = mal_array_object_new_shaped_from_values(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
        vm->regexp_indices_shape, &groups, 1, elements, (u32) ngroups);
    return mal_value_from_array_object(indices);
}

typedef enum RegexpBuiltinExecResult {
    REGEXP_BUILTIN_EXEC_RESULT,
    REGEXP_BUILTIN_EXEC_MATCH_ONLY,
    REGEXP_BUILTIN_EXEC_INDEX_ONLY,
    REGEXP_BUILTIN_EXEC_OFFSETS,
} RegexpBuiltinExecResult;

/* The capture pairs of `count / (2 * groups)` matches, one after another. */
typedef struct RegexpMatches {
    const i32 *pairs;
    usize count;
    i32 groups;
} RegexpMatches;

// Holds a pointer into itself while the inline pairs suffice, so it never moves.
typedef struct RegexpMatchOffsets {
    int32_t *pairs;
    usize count;
    usize capacity;
    int32_t groups;
    int32_t inline_pairs[32];
} RegexpMatchOffsets;

static inline void regexp_match_offsets_init(RegexpMatchOffsets *offsets) {
    offsets->pairs = offsets->inline_pairs;
    offsets->count = 0;
    offsets->capacity = countof(offsets->inline_pairs);
    offsets->groups = 0;
}

static bool regexp_match_offsets_reserve(RegexpMatchOffsets *offsets, usize entries) {
    if (offsets->capacity - offsets->count < entries) {
        usize capacity = offsets->capacity;
        while (capacity - offsets->count < entries) {
            if (capacity > SIZE_MAX / (2 * sizeof(int32_t))) return false;
            capacity *= 2;
        }
        bool inline_storage = offsets->pairs == offsets->inline_pairs;
        int32_t *pairs = realloc(inline_storage ? nullptr : offsets->pairs, capacity * sizeof(int32_t));
        if (pairs == nullptr) return false;
        if (inline_storage) memcpy(pairs, offsets->inline_pairs, offsets->count * sizeof(int32_t));
        offsets->pairs = pairs;
        offsets->capacity = capacity;
    }
    return true;
}

static bool regexp_match_offsets_append(RegexpMatchOffsets *offsets, const int32_t *caps, int32_t ngroups) {
    usize entries = 2 * (usize) ngroups;
    if (!regexp_match_offsets_reserve(offsets, entries)) return false;
    memcpy(offsets->pairs + offsets->count, caps, entries * sizeof(int32_t));
    offsets->count += entries;
    offsets->groups = ngroups;
    return true;
}

static void regexp_match_offsets_dispose(RegexpMatchOffsets *offsets) {
    if (offsets->pairs != offsets->inline_pairs) free(offsets->pairs);
}

// The backtracking engine, with its widened subject and retained scratch, for what the fast
// entries decline.
static __attribute__((noinline)) int32_t regexp_matcher_exec_general(
    MalVm *vm, MalRegExpObject *re, MalString *s, usize start, int32_t *caps, int32_t caps_cap
) {
    void *matcher = re->matcher;
    MalStringSegment subject = mal_string_flat_segment(s);
    u32 execution_flags = 0;
    usize length = mal_string_length(s);
    const MalRegExpEngine *engine = mal_regexp_require_engine();
    int32_t ngroups;
    if (subject.latin1) {
        ngroups = engine->exec_latin1(
            matcher, subject.latin1_units, length, start, s,
            vm->heap.identity, vm->heap.epoch, caps, caps_cap, &execution_flags);
    } else {
        ngroups = engine->exec_utf16(
            matcher, (const uint16_t *) subject.utf16_units, length, start, caps, caps_cap,
            &execution_flags);
    }
    if ((execution_flags & MAL_REGEXP_EXEC_FAST) == 0) {
        i64 scratch_delta = engine->scratch_delta(matcher);
        if (scratch_delta > 0) mal_heap_charge_external(&vm->heap, (usize) scratch_delta);
        else if (scratch_delta < 0) mal_gc_process_release((usize) -scratch_delta);
    }
    MAL_PERF_COUNT(regexp_exec_calls);
    if ((execution_flags & MAL_REGEXP_EXEC_LATIN1) != 0) MAL_PERF_COUNT(regexp_latin1_exec_calls);
    if ((execution_flags & MAL_REGEXP_EXEC_FAST) != 0) MAL_PERF_COUNT(regexp_fast_exec_calls);
    else MAL_PERF_COUNT(regexp_general_exec_calls);
    if ((execution_flags & MAL_REGEXP_EXEC_CACHE_HIT) != 0) MAL_PERF_COUNT(regexp_subject_cache_hits);
    if ((execution_flags & MAL_REGEXP_EXEC_CACHE_FILL) != 0) MAL_PERF_COUNT(regexp_subject_cache_fills);
    if (ngroups < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "regular expression execution failed");
    }
    return ngroups;
}

// A search that first has to make the matcher or to flatten the subject, or that has a
// UTF-16 subject.
static __attribute__((noinline)) int32_t regexp_matcher_exec_other(
    MalVm *vm, MalRegExpObject *re, MalString *s, usize start, int32_t *caps, int32_t caps_cap
) {
    void *matcher = regexp_matcher(vm, re);
    if (__builtin_expect(matcher == nullptr, 0)) return -1;
    usize length = mal_string_length(s);
    assert(start <= length);
    MalStringSegment subject = mal_string_flat_segment(s);
    const MalRegExpEngine *engine = mal_regexp_require_engine();
    int32_t ngroups = subject.latin1
        ? engine->exec_fast_latin1(matcher, subject.latin1_units, length, start, caps)
        : engine->exec_fast_utf16(
            matcher, (const uint16_t *) subject.utf16_units, length, start, caps);
    if (ngroups != MAL_REGEXP_EXEC_NO_FAST_PLAN) {
        MAL_PERF_COUNT(regexp_exec_calls);
        if (subject.latin1) MAL_PERF_COUNT(regexp_latin1_exec_calls);
        MAL_PERF_COUNT(regexp_fast_exec_calls);
        return ngroups;
    }
    return regexp_matcher_exec_general(vm, re, s, start, caps, caps_cap);
}

// Runs the object's matcher from `start`, at most the subject's length: the group count with
// the captures in `caps`, 0 without a match, or -1 with a pending throw. `units` are those of
// `mal_string_contiguous_latin1`. Inlined
// because a whole match can cost less than another call frame. The fast entry takes
// neither the subject's identity nor scratch accounting.
static inline __attribute__((always_inline)) int32_t regexp_matcher_exec_in(
    MalVm *vm, MalRegExpObject *re, MalString *s, const u8 *units, usize start, int32_t *caps, int32_t caps_cap
) {
    assert(caps_cap >= MAL_REGEXP_FAST_CAPTURE_SLOTS && start <= mal_string_length(s));
    const MalRegExpFirstBytes *matcher = re->matcher;
    if (__builtin_expect(matcher == nullptr || units == nullptr, 0)) {
        return regexp_matcher_exec_other(vm, re, s, start, caps, caps_cap);
    }
    int32_t ngroups = matcher->search(re->matcher, units, s->length, start, caps);
    if (__builtin_expect(ngroups == MAL_REGEXP_EXEC_NO_FAST_PLAN, 0)) {
        return regexp_matcher_exec_general(vm, re, s, start, caps, caps_cap);
    }
    MAL_PERF_COUNT(regexp_exec_calls);
    MAL_PERF_COUNT(regexp_latin1_exec_calls);
    MAL_PERF_COUNT(regexp_fast_exec_calls);
    return ngroups;
}

static inline __attribute__((always_inline)) int32_t regexp_matcher_exec(
    MalVm *vm, MalRegExpObject *re, MalString *s, usize start, int32_t *caps, int32_t caps_cap
) {
    return regexp_matcher_exec_in(vm, re, s, mal_string_contiguous_latin1(s), start, caps, caps_cap);
}

static inline void regexp_capture_values(
    MalVm *vm, MalString *s, const i32 *caps, i32 ngroups, MalValue *elements
) {
    elements[0] = caps[1] - caps[0] == (i32) mal_string_length(s)
        ? mal_value_from_string(s) : regexp_substring(vm, s, caps[0], caps[1]);
    for (i32 i = 1; i < ngroups; ++i) {
        i32 start = caps[i * 2];
        elements[i] = start < 0 ? mal_value_new_undefined()
            : regexp_substring(vm, s, start, caps[i * 2 + 1]);
    }
}

static __attribute__((noinline)) MalValue regexp_new_result_from_values(
    MalVm *vm, MalString *s, const i32 *caps, i32 ngroups, MalShape *shape,
    const MalRegExpGroupLayout *layout, bool has_indices
) {
    u32 named_count = has_indices ? 4 : 3;
    // Named indices reuse their numeric pair objects. Those references occupy
    // the temporary slots only until the capture strings are built.
    MalValue inline_elements[32];
    MalValue *elements = inline_elements;
    if (ngroups > 32) {
        elements = malloc(sizeof(MalValue) * (usize) ngroups);
        if (elements == nullptr) {
            regexp_throw_string_length(vm);
            return mal_value_new_undefined();
        }
    }
    MalValue indices = has_indices ? regexp_build_indices(vm, layout, caps, ngroups, elements)
        : mal_value_new_undefined();
    regexp_capture_values(vm, s, caps, ngroups, elements);
    MalValue named_values[4] = {
        mal_value_from_i32(caps[0]),
        mal_value_from_string(s),
        layout->count == 0 ? mal_value_new_undefined()
            : regexp_build_groups(vm, layout, elements, (u32) ngroups),
        indices,
    };
    MalArrayObject *array = mal_array_object_new_shaped_from_values(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
        shape, named_values, named_count, elements, (u32) ngroups);
    if (elements != inline_elements) free(elements);

    return mal_value_from_array_object(array);
}

// Out of line, as the shape is made once and its keys take a place in the caller's frame.
static __attribute__((noinline)) MalShape *regexp_result_shape_create(MalVm *vm, bool has_indices) {
    MalString *keys[4] = {
        mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_INDEX),
        mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_INPUT),
        mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_GROUPS),
        mal_intrinsic_ascii(vm, (const byte *) "indices"),
    };
    return mal_shape_from_string_keys(&vm->heap, keys, has_indices ? 4 : 3);
}

static __attribute__((noinline)) MalValue regexp_other_capture(MalVm *vm, MalString *s, i32 start, i32 end) {
    return regexp_substring(vm, s, start, end);
}

// `units` are those of `mal_string_contiguous_latin1`.
static inline __attribute__((always_inline)) MalValue regexp_capture(
    MalVm *vm, MalString *s, const u8 *units, i32 start, i32 end
) {
    usize length = (usize) (end - start);
    // One unit is kept as a string, and longer ones and the whole text take no copy.
    if (units != nullptr && length - 2 <= MAL_STRING_INLINE_LATIN1_CODE_UNITS - 2 && length != s->length) {
        return mal_value_from_string(mal_string_new_inline_latin1(&vm->heap, units + start, length));
    }
    if (length == 0) return mal_value_from_string(mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY));
    return regexp_other_capture(vm, s, start, end);
}

// The result of a match without names and indices, in one cell with `room` for elements, an
// even number.
static inline __attribute__((always_inline)) MalValue regexp_plain_result(
    MalVm *vm, MalShape *shape, MalString *s, const u8 *units, const i32 *caps, i32 ngroups, u32 room
) {
    assert(ngroups > 0 && (u32) ngroups <= room && room % 2 == 0);
    MalValue input = mal_value_from_string(s);
    MalArrayObject *array = mal_array_object_new_shaped_cell(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), shape, 3, room);
    MalValue *elements = mal_array_object_inline_elements(array);
    MalValue *fields = (MalValue *) ((MalObjectFieldStorage *) (elements + room))->fields;
    fields[0] = mal_value_from_i32(caps[0]);
    fields[1] = input;
    fields[2] = mal_value_new_undefined();
    // Allocation cannot collect or enter JS. A concurrent marker may observe
    // spare slots, and the whole match makes this vector pointer-bearing.
    for (u32 i = 0; i < room; i += 2) {
        elements[i] = elements[i + 1] = mal_value_new_undefined();
        // Without this the loop becomes a library call, slower for a few slots.
        __asm__ volatile("");
    }
    elements[0] = regexp_capture(vm, s, units, caps[0], caps[1]);
    for (i32 i = 1; i < ngroups; ++i) {
        if (caps[2 * i] >= 0) elements[i] = regexp_capture(vm, s, units, caps[2 * i], caps[2 * i + 1]);
    }
    array->dense_count = (u32) ngroups;
    array->length = (u32) ngroups;
    if (mal_heap_mark_is_old(array->object.header.mark)) {
        mal_gc_card(&array->object.header, input);
        for (i32 i = 0; i < ngroups; ++i) mal_gc_card(&array->object.header, elements[i]);
    }
    return mal_value_from_array_object(array);
}

static __attribute__((noinline)) MalValue regexp_new_result(
    MalVm *vm, MalRegExpObject *re, MalString *s, const i32 *caps, i32 ngroups
) {
    MalRegExpGroupLayout *layout = regexp_group_layout(vm, re);
    if (layout == nullptr) return mal_value_new_undefined();
    bool has_indices = (re->flag_bits & MAL_REGEXP_JS_HAS_INDICES) != 0;
    MalShape **shape_slot = has_indices
        ? &vm->regexp_result_indices_shape
        : &vm->regexp_result_shape;
    if (*shape_slot == nullptr) *shape_slot = regexp_result_shape_create(vm, has_indices);
    if (!MAL_PERF_STATS && !has_indices && layout->count == 0 && ngroups <= (i32) MAL_ARRAY_INLINE_CAPACITY_MAX) {
        return regexp_plain_result(
            vm, *shape_slot, s, mal_string_contiguous_latin1(s), caps, ngroups, ((u32) ngroups + 1) & ~1u);
    }
    return regexp_new_result_from_values(vm, s, caps, ngroups, *shape_slot, layout, has_indices);
}

// The room in most results, as in other small arrays. That makes the size of the cell a constant.
enum { REGEXP_FEW_GROUPS = 4 };

// The same for a caller in which most results are made, without another frame for those.
static inline __attribute__((always_inline)) MalValue regexp_new_result_in(
    MalVm *vm, MalRegExpObject *re, MalString *s, const u8 *units, const i32 *caps, i32 ngroups
) {
    const MalRegExpGroupLayout *layout = re->group_layout;
    MalShape *shape = vm->regexp_result_shape;
    return !MAL_PERF_STATS && ngroups <= REGEXP_FEW_GROUPS && layout != nullptr && layout->count == 0 &&
            shape != nullptr && (re->flag_bits & MAL_REGEXP_JS_HAS_INDICES) == 0
        ? regexp_plain_result(vm, shape, s, units, caps, ngroups, REGEXP_FEW_GROUPS)
        : regexp_new_result(vm, re, s, caps, ngroups);
}

// Shapes RegExpBuiltinExec's result for a match whose lastIndex effects are done.
// `match_caps` holds the first 32 capture pairs; a wider match reads all of them
// from the matcher's retained copy.
static __attribute__((noinline)) MalValue regexp_builtin_exec_result(
    MalVm *vm, MalRegExpObject *re, MalString *s, RegexpBuiltinExecResult result_kind,
    const int32_t *match_caps, int32_t ngroups, RegexpMatchOffsets *offsets
) {
    const int32_t *caps = match_caps;
    int32_t *heap_caps = nullptr;
    if (ngroups > 32) {
        usize capture_count;
        usize capture_bytes;
        if (!mal_checked_size_multiply((usize) ngroups, 2, MAL_STRING_MAX_CODE_UNITS, &capture_count) ||
            !mal_checked_size_multiply(sizeof(int32_t), capture_count, SIZE_MAX, &capture_bytes)) {
            regexp_throw_string_length(vm);
            return mal_value_new_undefined();
        }
        heap_caps = malloc(capture_bytes);
        if (heap_caps == nullptr) {
            regexp_throw_string_length(vm);
            return mal_value_new_undefined();
        }
        mal_profile_native_allocation(
            &vm->heap, capture_bytes, MAL_PROFILE_ALLOCATION_FAMILY_REGEXP);
        mal_regexp_require_engine()->copy_captures(re->matcher, heap_caps, (int32_t) capture_count);
        caps = heap_caps;
    }

    int32_t match_start = caps[0];

    regexp_legacy_update(vm, s, caps, ngroups);

    if (result_kind == REGEXP_BUILTIN_EXEC_MATCH_ONLY) {
        if (heap_caps != nullptr) free(heap_caps);
        return mal_value_new_boolean(true);
    }

    if (result_kind == REGEXP_BUILTIN_EXEC_INDEX_ONLY) {
        if (heap_caps != nullptr) free(heap_caps);
        return mal_value_from_f64((f64) match_start);
    }

    if (result_kind == REGEXP_BUILTIN_EXEC_OFFSETS) {
        bool stored = regexp_match_offsets_append(offsets, caps, ngroups);
        if (heap_caps != nullptr) free(heap_caps);
        if (!stored) {
            regexp_throw_string_length(vm);
            return mal_value_new_undefined();
        }
        return mal_value_new_boolean(true);
    }

    MalValue result = regexp_new_result(vm, re, s, caps, ngroups);
    if (heap_caps != nullptr) free(heap_caps);
    return result;
}

// RegExpBuiltinExec(R, S) from its flags on, for the lastIndex its caller read and
// converted. That conversion can run code that recompiles R, so the flags and
// matcher are read only here. Returns the result array, or null on no match, or
// undefined with a pending throw on error. The closed consumers used by test() and
// canonical @@search do not materialize that array: MATCH_ONLY returns true,
// INDEX_ONLY returns the match-start number, and OFFSETS appends every capture
// pair and returns true. In each case lastIndex and matcher state still follow the
// ordinary algorithm.
static __attribute__((noinline)) MalValue regexp_builtin_exec_at(
    MalVm *vm, MalRegExpObject *re, MalValue r_value, MalString *s,
    RegexpBuiltinExecResult result_kind, i64 last_index, RegexpMatchOffsets *offsets
) {
    bool global = (re->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0;
    bool sticky = (re->flag_bits & MAL_REGEXP_JS_STICKY) != 0;
    if (!global && !sticky) {
        last_index = 0;
    }

    if (last_index > (i64) mal_string_length(s)) {
        if (global || sticky) {
            if (!regexp_set_last_index(vm, r_value, 0)) {
                return mal_value_new_undefined();
            }
        }
        return mal_value_new_null();
    }

    // The matcher always writes the match range, so the first pair is valid however
    // many groups the match has.
    int32_t *caps = regexp_match_scratch(regexp_legacy_state(vm));
    int32_t ngroups = regexp_matcher_exec(
        vm, re, s, (usize) last_index, caps, MAL_REGEXP_FAST_CAPTURE_SLOTS);
    if (ngroups < 0) return mal_value_new_undefined();
    // The engine anchors a sticky search itself: at lastIndex, or in u or v mode at
    // the lead of the surrogate pair whose trail lastIndex names.
    if (ngroups == 0) {
        if (global || sticky) {
            if (!regexp_set_last_index(vm, r_value, 0)) {
                return mal_value_new_undefined();
            }
        }
        return mal_value_new_null();
    }
    if (global || sticky) {
        if (!regexp_set_last_index(vm, r_value, caps[1])) {
            return mal_value_new_undefined();
        }
    }
    return regexp_builtin_exec_result(vm, re, s, result_kind, caps, ngroups, offsets);
}

// RegExpBuiltinExec(R, S), reading lastIndex first unless the caller knows it is 0.
static MalValue regexp_builtin_exec(
    MalVm *vm, MalRegExpObject *re, MalValue r_value, MalString *s,
    RegexpBuiltinExecResult result_kind, bool last_index_known_zero,
    RegexpMatchOffsets *offsets
) {
    i64 last_index = 0;
    if (!last_index_known_zero &&
        !regexp_get_last_index(vm, r_value, &last_index)) {
        return mal_value_new_undefined();
    }
    return regexp_builtin_exec_at(vm, re, r_value, s, result_kind, last_index, offsets);
}

/* Whether a match of `re` starts at its `lastIndex` and sets it. */
static inline bool regexp_moves_last_index(const MalRegExpObject *re) {
    return (re->flag_bits & (MAL_REGEXP_JS_GLOBAL | MAL_REGEXP_JS_STICKY)) != 0;
}

// RegExpBuiltinExec up to its result for a RegExp with a plain `lastIndex`, which no step
// runs code for: the group count with the captures in `*captures`, 0 without a match, or -1
// with a pending throw. The legacy statics of a match with more groups than `*captures` holds
// are left to regexp_builtin_exec_result, which reads the others.
static inline __attribute__((always_inline)) i32 regexp_plain_run(
    MalVm *vm, MalRegExpObject *re, MalString *s, const u8 *units, usize start, const i32 **captures, bool moves
) {
    RegexpLegacyState *state = regexp_legacy_state(vm);
    i32 *caps = regexp_match_scratch(state);
    *captures = caps;
    i32 ngroups = regexp_matcher_exec_in(vm, re, s, units, start, caps, MAL_REGEXP_FAST_CAPTURE_SLOTS);
    if (ngroups < 0) return ngroups;
    // The engine anchors a sticky search itself. One index takes the place of another in the
    // slot, which is nothing to the collector.
    if (moves) *regexp_last_index_slot(re) = mal_value_from_i32(ngroups == 0 ? 0 : caps[1]);
    if (ngroups != 0 && ngroups <= MAL_REGEXP_FAST_CAPTURE_SLOTS / 2) regexp_legacy_publish(state, s, ngroups);
    return ngroups;
}

// The matcher looks at more units at once than a loop here does, but has to be called.
enum { REGEXP_LEADING_UNITS = 16 };

// Whether the units from `*start` on settle that there is no match, as they do for most texts
// that a program only asks about, without a frame or a call. Otherwise `*start` moves to the
// first place where one can begin, as far as this looked, for the search to go on from.
static inline __attribute__((always_inline)) bool regexp_lacks_start(
    const MalRegExpObject *re, const MalString *s, const u8 *units, usize *start
) {
    usize at = *start, length = mal_string_length(s);
    if (at > length) return true;
    const MalRegExpFirstBytes *first = re->matcher;
    // An empty text has no units, and only the end to start at.
    if (first == nullptr || (units == nullptr && length != 0) || first->place == 0) return false;
    if (first->place == MAL_REGEXP_STARTS_FIRST) {
        if (at == length || (first->set[units[at] >> 6] >> (units[at] & 63) & 1) != 0) return false;
    } else {
        usize end = length - at > REGEXP_LEADING_UNITS ? at + REGEXP_LEADING_UNITS : length;
        for (; at < end; at++) {
            if ((first->set[units[at] >> 6] >> (units[at] & 63) & 1) == 0) continue;
            *start = at;
            return false;
        }
        if (at < length) {
            *start = at;
            return false;
        }
    }
    MAL_PERF_COUNT(regexp_exec_calls);
    MAL_PERF_COUNT(regexp_latin1_exec_calls);
    MAL_PERF_COUNT(regexp_fast_exec_calls);
    return true;
}

// Where a search with a plain `lastIndex` starts, which can be past the text.
static inline usize regexp_plain_start(const MalRegExpObject *re) {
    return regexp_moves_last_index(re) ? (usize) mal_value_to_i32(*regexp_last_index_slot(re)) : 0;
}

// What such a search leaves when it finds nothing.
static inline void regexp_plain_miss(const MalRegExpObject *re) {
    if (regexp_moves_last_index(re)) *regexp_last_index_slot(re) = mal_value_from_i32(0);
}

static __attribute__((noinline)) MalValue regexp_plain_exec_from(
    MalVm *vm, MalRegExpObject *re, MalString *s, const u8 *units, usize start, bool moves
) {
    const i32 *caps;
    i32 ngroups = regexp_plain_run(vm, re, s, units, start, &caps, moves);
    if (ngroups == 0) return mal_value_new_null();
    if (ngroups < 0) MAL_COMPILED_RETURN(vm, mal_value_new_undefined());
    MAL_COMPILED_RETURN(vm, ngroups <= MAL_REGEXP_FAST_CAPTURE_SLOTS / 2
        ? regexp_new_result_in(vm, re, s, units, caps, ngroups)
        : regexp_builtin_exec_result(vm, re, s, REGEXP_BUILTIN_EXEC_RESULT, caps, ngroups, nullptr));
}

static inline __attribute__((always_inline)) MalValue regexp_plain_exec(MalVm *vm, MalRegExpObject *re, MalString *s) {
    const u8 *units = mal_string_contiguous_latin1(s);
    usize start = regexp_plain_start(re);
    if (regexp_lacks_start(re, s, units, &start)) {
        regexp_plain_miss(re);
        return mal_value_new_null();
    }
    return regexp_plain_exec_from(vm, re, s, units, start, regexp_moves_last_index(re));
}

// Compiled code can enter each of these for a call of its own. A match that leaves `lastIndex`
// alone keeps less over the search.
static inline __attribute__((always_inline)) MalValue regexp_plain_test_as(
    MalVm *vm, MalRegExpObject *re, MalString *s, const u8 *units, usize start, bool moves
) {
    const i32 *caps;
    i32 ngroups = regexp_plain_run(vm, re, s, units, start, &caps, moves);
    if (ngroups >= 0 && ngroups <= MAL_REGEXP_FAST_CAPTURE_SLOTS / 2) return mal_value_new_boolean(ngroups != 0);
    MAL_COMPILED_RETURN(vm, ngroups < 0 ? mal_value_new_undefined()
        : regexp_builtin_exec_result(vm, re, s, REGEXP_BUILTIN_EXEC_MATCH_ONLY, caps, ngroups, nullptr));
}

static __attribute__((noinline)) MalValue regexp_plain_test_moving(
    MalVm *vm, MalRegExpObject *re, MalString *s, const u8 *units, usize start
) {
    return regexp_plain_test_as(vm, re, s, units, start, true);
}

static __attribute__((noinline)) MalValue regexp_plain_test_staying(
    MalVm *vm, MalRegExpObject *re, MalString *s, const u8 *units, usize start
) {
    return regexp_plain_test_as(vm, re, s, units, start, false);
}

static inline __attribute__((always_inline)) MalValue regexp_plain_test(MalVm *vm, MalRegExpObject *re, MalString *s) {
    const u8 *units = mal_string_contiguous_latin1(s);
    usize start = regexp_plain_start(re);
    if (regexp_lacks_start(re, s, units, &start)) {
        regexp_plain_miss(re);
        return MAL_VALUE_FALSE;
    }
    return regexp_moves_last_index(re) ? regexp_plain_test_moving(vm, re, s, units, start)
        : regexp_plain_test_staying(vm, re, s, units, start);
}

// RegExpExec(R, S): use a user-defined `exec` if callable; else RegExpBuiltinExec.
// Returns object or null; sets *ok=false (with a pending throw) on error.
static MalValue regexp_exec_abstract(MalVm *vm, MalValue r, MalString *s, bool match_only, bool *ok) {
    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, r, &canonical)) {
        MalValue result = regexp_builtin_exec(
            vm, canonical, r, s,
            match_only ? REGEXP_BUILTIN_EXEC_MATCH_ONLY : REGEXP_BUILTIN_EXEC_RESULT,
            false, nullptr);
        *ok = !regexp_threw(vm);
        return result;
    }
    MalValue exec_fn;
    if (!mal_vm_get_property(vm, r, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_EXEC), &exec_fn)) {
        *ok = false;
        return mal_value_new_undefined();
    }
    if (mal_value_is_callable(exec_fn)) {
        MalValue arg = mal_value_from_string(s);
        MalCompletion completion = mal_vm_call_value(vm, exec_fn, r, &arg, 1);
        if (completion.kind == MAL_COMPLETION_THROW) {
            *ok = false;
            return mal_value_new_undefined();
        }
        if (!mal_value_is_object(completion.value) && !mal_value_is_null(completion.value)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "exec method must return an object or null");
            *ok = false;
            return mal_value_new_undefined();
        }
        *ok = true;
        return completion.value;
    }
    if (!mal_value_is_regexp_object(r)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype.exec called on incompatible receiver");
        *ok = false;
        return mal_value_new_undefined();
    }
    MalValue result = regexp_builtin_exec(
        vm, mal_value_to_regexp_object(r), r, s,
        match_only ? REGEXP_BUILTIN_EXEC_MATCH_ONLY : REGEXP_BUILTIN_EXEC_RESULT,
        false, nullptr);
    *ok = !regexp_threw(vm);
    return result;
}

// IsRegExp(argument):
static bool regexp_is_regexp(MalVm *vm, MalValue arg, bool *out) {
    if (!mal_value_is_object(arg)) {
        *out = false;
        return true;
    }
    MalValue matcher;
    if (!mal_vm_get_property(vm, arg, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_MATCH), &matcher)) {
        return false;
    }
    if (!mal_value_is_undefined(matcher)) {
        *out = mal_value_is_truthy(matcher);
        return true;
    }
    *out = mal_value_is_regexp_object(arg);
    return true;
}

// ---------------------------------------------------------------------------
// Constructor
// ---------------------------------------------------------------------------

static MalValue regexp_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    if (!regexp_policy_allows(vm)) return mal_value_new_undefined();
    // A regex literal: string operands run no IsRegExp or ToString step, and the
    // intrinsic new.target names the intrinsic prototype.
    if (arg_count == 2 && new_target == vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR] &&
        mal_value_is_string(args[0]) && mal_value_is_string(args[1])) {
        MalRegExpObject *re = mal_regexp_object_new(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]));
        if (!regexp_initialize(vm, re, mal_value_to_string(args[0]), mal_value_to_string(args[1]))) {
            return mal_value_new_undefined();
        }
        return mal_value_from_regexp_object(re);
    }
    MalValue pattern = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue flags = arg_count >= 2 ? args[1] : mal_value_new_undefined();

    bool pattern_is_regexp;
    if (!regexp_is_regexp(vm, pattern, &pattern_is_regexp)) {
        return mal_value_new_undefined();
    }

    MalValue used_new_target = new_target;
    if (mal_value_is_undefined(new_target)) {
        used_new_target = callee; // the active RegExp function
        // RegExp(re) with no flags and re.constructor === RegExp returns re.
        if (pattern_is_regexp && mal_value_is_undefined(flags)) {
            MalValue pattern_constructor;
            if (!mal_vm_get_property(vm, pattern, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_CONSTRUCTOR), &pattern_constructor)) {
                return mal_value_new_undefined();
            }
            if (pattern_constructor == used_new_target) {
                return pattern;
            }
        }
    }

    MalValue source_value = pattern;
    MalValue flags_value = flags;
    if (mal_value_is_regexp_object(pattern)) {
        MalRegExpObject *source = mal_value_to_regexp_object(pattern);
        source_value = mal_value_from_string(source->source);
        if (mal_value_is_undefined(flags)) flags_value = mal_value_from_string(source->flags);
    } else if (pattern_is_regexp) {
        if (!mal_vm_get_property(vm, pattern, mal_intrinsic_string_key(vm, (const byte *) "source"), &source_value) ||
            (mal_value_is_undefined(flags) &&
             !mal_vm_get_property(vm, pattern, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_FLAGS), &flags_value))) {
            return mal_value_new_undefined();
        }
    }

    // RegExpAlloc reads the prototype before RegExpInitialize converts either operand.
    MalObject *prototype;
    // %RegExp%.prototype is non-writable and non-configurable, so the intrinsic
    // constructor (every regex literal) needs no observable property read.
    if (used_new_target == vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR]) {
        prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]);
    } else if (!mal_vm_get_prototype_from_constructor(
            vm, used_new_target, MAL_INTRINSIC_REGEXP_PROTOTYPE, &prototype)) {
        return mal_value_new_undefined();
    }
    MalString *p_str = mal_intrinsic_ascii(vm, (const byte *) "");
    MalString *f_str = p_str;
    if ((!mal_value_is_undefined(source_value) && !mal_vm_to_string(vm, source_value, &p_str)) ||
        (!mal_value_is_undefined(flags_value) && !mal_vm_to_string(vm, flags_value, &f_str))) {
        return mal_value_new_undefined();
    }
    MalRegExpObject *re = mal_regexp_object_new(&vm->heap, prototype);
    re->legacy_features = used_new_target == vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR];
    if (!regexp_initialize(vm, re, p_str, f_str)) {
        return mal_value_new_undefined();
    }
    return mal_value_from_regexp_object(re);
}

// ---------------------------------------------------------------------------
// Prototype: exec / test
// ---------------------------------------------------------------------------

static bool regexp_this(MalVm *vm, MalValue this_value, MalRegExpObject **out) {
    if (!mal_value_is_regexp_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype method called on incompatible receiver");
        return false;
    }
    *out = mal_value_to_regexp_object(this_value);
    return true;
}

// RegExp.prototype.compile (Annex B, with the legacy RegExp features check).
// Reinitializes the receiver in place: its other properties survive.
static MalValue regexp_proto_compile(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalRegExpObject *re;
    if (!regexp_this(vm, this_value, &re)) {
        return mal_value_new_undefined();
    }
#if MAL_REALMS
    if (re->realm != vm->current_realm) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "RegExp.prototype.compile called on a RegExp from another realm");
        return mal_value_new_undefined();
    }
#endif
    if (!re->legacy_features) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype.compile called on a RegExp subclass instance");
        return mal_value_new_undefined();
    }
    MalValue pattern = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue flags = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    MalString *p_str;
    MalString *f_str;
    if (mal_value_is_regexp_object(pattern)) {
        if (!mal_value_is_undefined(flags)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype.compile: flags must be undefined with a RegExp pattern");
            return mal_value_new_undefined();
        }
        p_str = mal_value_to_regexp_object(pattern)->source;
        f_str = mal_value_to_regexp_object(pattern)->flags;
    } else {
        if (mal_value_is_undefined(pattern)) {
            p_str = mal_intrinsic_ascii(vm, (const byte *) "");
        } else if (!mal_vm_to_string(vm, pattern, &p_str)) {
            return mal_value_new_undefined();
        }
        MalValue rooted = mal_value_from_string(p_str);
        MalRootSpan root;
        mal_gc_root(&root, &rooted, 1);
        bool ok = true;
        if (mal_value_is_undefined(flags)) {
            f_str = mal_intrinsic_ascii(vm, (const byte *) "");
        } else {
            ok = mal_vm_to_string(vm, flags, &f_str);
        }
        mal_gc_unroot(&root);
        if (!ok) {
            return mal_value_new_undefined();
        }
    }
    RegexpMatcherBinding binding;
    if (!regexp_bind_matcher(vm, p_str, f_str, false, &binding)) {
        return mal_value_new_undefined();
    }
    // No exec keeps the old matcher across user code, so it can go right away.
    mal_regexp_object_clear_group_layout(re);
    if (!re->matcher_borrowed) mal_gc_process_release(mal_regexp_release_matcher(re->matcher));
    re->matcher = binding.matcher;
    re->matcher_borrowed = binding.borrowed;
    re->source = p_str;
    re->source_plain = false;
    re->flags = f_str;
    re->flag_bits = binding.bits;
    mal_gc_card(&re->object.header, mal_value_from_string(p_str));
    mal_gc_card(&re->object.header, mal_value_from_string(f_str));
    if (!regexp_set_last_index(vm, this_value, 0)) {
        return mal_value_new_undefined();
    }
    return this_value;
}

static MalValue regexp_proto_exec(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalRegExpObject *re;
    if (!regexp_this(vm, this_value, &re)) {
        return mal_value_new_undefined();
    }
    MalString *s;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &s)) {
        return mal_value_new_undefined();
    }
    return regexp_builtin_exec(
        vm, re, this_value, s, REGEXP_BUILTIN_EXEC_RESULT, false, nullptr);
}

// The current realm's own built-in `callback`, which the canonical checks presume.
static inline bool regexp_is_own_builtin(
    MalVm *vm, MalValue callee, MalNativeFunctionCallback callback
) {
    (void) vm;
    return mal_value_is_native_function_object(callee) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) == callback
#if MAL_REALMS
        && mal_vm_callee_realm(vm, callee) == vm->current_realm
#endif
        ;
}

// The exec and test that compiled code calls are kept, which settles the next call of the same
// one. Nothing else keeps them alive, but while the watched methods are intact the prototype does.
static inline bool regexp_is_known_method(MalVm *vm, MalValue callee, MalValue known) {
    return __builtin_expect(callee == known && regexp_methods_intact(vm), 1);
}

static inline bool regexp_know_method(
    MalVm *vm, MalValue callee, MalNativeFunctionCallback callback, MalValue *known
) {
    if (!regexp_is_own_builtin(vm, callee, callback)) return false;
    if (!MAL_REALMS && regexp_methods_intact(vm)) *known = callee;
    return true;
}

static inline __attribute__((always_inline)) MalValue regexp_known_exec_call(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument, MalRegExpOtherCall other
) {
    // The object's own `lastIndex` is all that the built-in asks for, whatever it inherits.
    if (!mal_value_is_string(argument) || !mal_value_is_regexp_object(receiver) ||
        mal_object_shape(&mal_value_to_regexp_object(receiver)->object) != vm->regexp_instance_shape ||
        !regexp_last_index_is_plain(mal_value_to_regexp_object(receiver))) {
        return other(vm, callee, receiver, argument);
    }
    // Neither the conversions nor the match can then run JavaScript or reach a safepoint.
    return regexp_plain_exec(vm, mal_value_to_regexp_object(receiver), mal_value_to_string(argument));
}

static __attribute__((noinline)) MalValue regexp_first_exec_call(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument, MalRegExpOtherCall other
) {
    return regexp_know_method(vm, callee, regexp_proto_exec, &vm->regexp_exec_method)
        ? regexp_known_exec_call(vm, callee, receiver, argument, other) : other(vm, callee, receiver, argument);
}

MalValue mal_regexp_exec_call(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument, MalRegExpOtherCall other
) {
    return regexp_is_known_method(vm, callee, vm->regexp_exec_method)
        ? regexp_known_exec_call(vm, callee, receiver, argument, other)
        : regexp_first_exec_call(vm, callee, receiver, argument, other);
}

static MalValue regexp_proto_test(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype.test called on non-object");
        return mal_value_new_undefined();
    }
    MalString *s;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &s)) {
        return mal_value_new_undefined();
    }
    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, this_value, &canonical) && regexp_last_index_is_plain(canonical)) {
        return regexp_plain_test(vm, canonical, s);
    }
    bool ok;
    MalValue match = regexp_exec_abstract(vm, this_value, s, true, &ok);
    if (!ok) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(!mal_value_is_null(match));
}

static inline __attribute__((always_inline)) MalValue regexp_known_test_call(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument, MalRegExpOtherCall other
) {
    MalRegExpObject *canonical;
    if (!mal_value_is_string(argument) || !regexp_canonical_instance(vm, receiver, &canonical) ||
        !regexp_last_index_is_plain(canonical)) {
        return other(vm, callee, receiver, argument);
    }
    return regexp_plain_test(vm, canonical, mal_value_to_string(argument));
}

static __attribute__((noinline)) MalValue regexp_first_test_call(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument, MalRegExpOtherCall other
) {
    return regexp_know_method(vm, callee, regexp_proto_test, &vm->regexp_test_method)
        ? regexp_known_test_call(vm, callee, receiver, argument, other) : other(vm, callee, receiver, argument);
}

MalValue mal_regexp_test_call(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument, MalRegExpOtherCall other
) {
    return regexp_is_known_method(vm, callee, vm->regexp_test_method)
        ? regexp_known_test_call(vm, callee, receiver, argument, other)
        : regexp_first_test_call(vm, callee, receiver, argument, other);
}

__attribute__((always_inline)) MalValue mal_regexp_exec_named(
    MalVm *vm, MalValue receiver, MalValue argument, const void *name, void *site, MalRegExpNamedCall other
) {
    MalRegExpObject *re;
    if (!mal_value_is_string(argument) || !regexp_canonical_instance(vm, receiver, &re) ||
        !regexp_last_index_is_plain(re)) return other(vm, receiver, argument, name, site);
    return regexp_plain_exec(vm, re, mal_value_to_string(argument));
}

__attribute__((always_inline)) MalValue mal_regexp_test_named(
    MalVm *vm, MalValue receiver, MalValue argument, const void *name, void *site, MalRegExpNamedCall other
) {
    MalRegExpObject *re;
    if (!mal_value_is_string(argument) || !regexp_canonical_instance(vm, receiver, &re) ||
        !regexp_last_index_is_plain(re)) return other(vm, receiver, argument, name, site);
    return regexp_plain_test(vm, re, mal_value_to_string(argument));
}

static MAL_COMPILED_CALL MalValue regexp_direct_test(MAL_NATIVE_DIRECT_PARAMETERS) {
    MalRegExpObject *canonical;
    if (count > ~1 || !mal_value_is_string(first) ||
        !regexp_canonical_instance(vm, receiver, &canonical) || !regexp_last_index_is_plain(canonical)) MAL_NATIVE_DECLINE();
    MAL_COMPILED_RETURN(vm, regexp_plain_test(vm, canonical, mal_value_to_string(first)));
}

// ---------------------------------------------------------------------------
// Prototype: flag accessors + source + flags + toString
// ---------------------------------------------------------------------------

static bool regexp_getter_this(MalVm *vm, MalValue this_value, MalRegExpObject **out, bool *is_prototype) {
    *is_prototype = false;
    if (mal_value_is_regexp_object(this_value)) {
        *out = mal_value_to_regexp_object(this_value);
        return true;
    }
    if (this_value == vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]) {
        *is_prototype = true;
        return true;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype accessor called on incompatible receiver");
    return false;
}

static MalValue regexp_flag_getter(MalVm *vm, MalValue this_value, u32 bit) {
    MalRegExpObject *re;
    bool is_prototype;
    if (!regexp_getter_this(vm, this_value, &re, &is_prototype)) {
        return mal_value_new_undefined();
    }
    if (is_prototype) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean((re->flag_bits & bit) != 0);
}

#define REGEXP_FLAG_GETTER(fn, bit)                                                                                     \
    static MalValue fn(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) { \
        (void) args;                                                                                                   \
        (void) arg_count;                                                                                              \
        (void) new_target;                                                                                             \
        (void) callee;                                                                                                 \
        return regexp_flag_getter(vm, this_value, (bit));                                                              \
    }

REGEXP_FLAG_GETTER(regexp_proto_get_global, MAL_REGEXP_JS_GLOBAL)
REGEXP_FLAG_GETTER(regexp_proto_get_ignore_case, MAL_REGEXP_JS_IGNORE_CASE)
REGEXP_FLAG_GETTER(regexp_proto_get_multiline, MAL_REGEXP_JS_MULTILINE)
REGEXP_FLAG_GETTER(regexp_proto_get_dot_all, MAL_REGEXP_JS_DOT_ALL)
REGEXP_FLAG_GETTER(regexp_proto_get_unicode, MAL_REGEXP_JS_UNICODE)
REGEXP_FLAG_GETTER(regexp_proto_get_sticky, MAL_REGEXP_JS_STICKY)
REGEXP_FLAG_GETTER(regexp_proto_get_has_indices, MAL_REGEXP_JS_HAS_INDICES)
REGEXP_FLAG_GETTER(regexp_proto_get_unicode_sets, MAL_REGEXP_JS_UNICODE_SETS)

static MalValue regexp_proto_get_source(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalRegExpObject *re;
    bool is_prototype;
    if (!regexp_getter_this(vm, this_value, &re, &is_prototype)) {
        return mal_value_new_undefined();
    }
    if (is_prototype) {
        return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "(?:)"));
    }
    if (re->source_plain) return mal_value_from_string(re->source);
    MalValue source = regexp_escape_pattern(
        vm, re->source, (re->flag_bits & MAL_REGEXP_JS_UNICODE_SETS) != 0);
    re->source_plain = source == mal_value_from_string(re->source);
    return source;
}

// The generic `get flags` per spec: read the eight boolean flag getters off
// `this` in order and concatenate. Works on any object (so subclasses observe
// their overridden getters).
static MalValue regexp_proto_get_flags(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype.flags getter called on non-object");
        return mal_value_new_undefined();
    }
    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, this_value, &canonical)) {
        return mal_value_from_string(regexp_canonical_flags_string(vm, canonical));
    }
    static const struct {
        const char *name;
        char ch;
    } table[] = {
        {"hasIndices", 'd'}, {"global", 'g'}, {"ignoreCase", 'i'}, {"multiline", 'm'},
        {"dotAll", 's'}, {"unicode", 'u'}, {"unicodeSets", 'v'}, {"sticky", 'y'},
    };
    c16 buf[8];
    usize n = 0;
    for (usize i = 0; i < sizeof(table) / sizeof(table[0]); i++) {
        MalValue value;
        if (!mal_vm_get_property(vm, this_value, mal_intrinsic_string_key(vm, (const byte *) table[i].name), &value)) {
            return mal_value_new_undefined();
        }
        if (mal_value_is_truthy(value)) {
            buf[n++] = (c16) table[i].ch;
        }
    }
    return mal_value_from_string(mal_string_new_copy(&vm->heap, buf, n));
}

static MalValue regexp_proto_to_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype.toString called on non-object");
        return mal_value_new_undefined();
    }
    MalString *source;
    MalString *flags;
    MalValue string_roots[2] = {
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, this_value, &canonical)) {
        string_roots[0] = regexp_escape_pattern(vm, canonical->source,
            (canonical->flag_bits & MAL_REGEXP_JS_UNICODE_SETS) != 0);
        if (regexp_threw(vm)) {
            return mal_value_new_undefined();
        }
        mal_gc_root(&root_span, string_roots, 2);
        flags = regexp_canonical_flags_string(vm, canonical);
        string_roots[1] = mal_value_from_string(flags);
    } else {
        MalValue source_value;
        if (!mal_vm_get_property(vm, this_value, mal_intrinsic_string_key(vm, (const byte *) "source"), &source_value)) {
            return mal_value_new_undefined();
        }
        if (!mal_vm_to_string(vm, source_value, &source)) {
            return mal_value_new_undefined();
        }
        string_roots[0] = mal_value_from_string(source);
        mal_gc_root(&root_span, string_roots, 2);
        MalValue flags_value;
        if (!mal_vm_get_property(vm, this_value, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_FLAGS), &flags_value)) {
            mal_gc_unroot(&root_span);
            return mal_value_new_undefined();
        }
        if (!mal_vm_to_string(vm, flags_value, &flags)) {
            mal_gc_unroot(&root_span);
            return mal_value_new_undefined();
        }
        string_roots[1] = mal_value_from_string(flags);
    }
    source = mal_value_to_string(string_roots[0]);
    flags = mal_value_to_string(string_roots[1]);
    usize source_len = mal_string_length(source);
    usize flags_len = mal_string_length(flags);
    usize total;
    usize bytes;
    if (!mal_checked_size_add(source_len, flags_len, MAL_STRING_MAX_CODE_UNITS, &total) ||
        !mal_checked_size_add(total, 2, MAL_STRING_MAX_CODE_UNITS, &total) ||
        !mal_checked_size_multiply(sizeof(c16), total, SIZE_MAX, &bytes)) {
        regexp_throw_string_length(vm);
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }
    c16 *buf = mal_heap_alloc_raw_profiled(
        &vm->heap, bytes, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    source = mal_value_to_string(string_roots[0]);
    flags = mal_value_to_string(string_roots[1]);
    usize out = 0;
    buf[out++] = '/';
    mal_string_copy_range_to(source, 0, source_len, buf + out);
    out += source_len;
    buf[out++] = '/';
    mal_string_copy_range_to(flags, 0, flags_len, buf + out);
    out += flags_len;
    MalValue result = mal_value_from_string(
        mal_string_new_owned(&vm->heap, buf, out));
    mal_gc_unroot(&root_span);
    return result;
}

// ---------------------------------------------------------------------------
// Symbol.* protocol helpers
// ---------------------------------------------------------------------------

typedef MalTextBuffer RegexpBuilder;

static bool regexp_builder_append_units(MalVm *vm, RegexpBuilder *b, const c16 *units, usize n) {
    return mal_text_buffer_append_units(b, units, n) == MAL_TEXT_BUFFER_OK ||
        regexp_throw_string_length(vm);
}

static bool regexp_builder_append_range(
    MalVm *vm, RegexpBuilder *b, const MalString *s, usize offset, usize length
) {
    const u8 *units = mal_string_contiguous_latin1(s);
    return (units != nullptr ? mal_text_buffer_append_latin1(b, units + offset, length)
        : mal_text_buffer_append_range(b, s, offset, length)) == MAL_TEXT_BUFFER_OK ||
        regexp_throw_string_length(vm);
}

static bool regexp_builder_append_string(MalVm *vm, RegexpBuilder *b, const MalString *s) {
    return regexp_builder_append_range(vm, b, s, 0, mal_string_length(s));
}

static MalValue regexp_builder_finish(MalVm *vm, RegexpBuilder *b) {
    return mal_value_from_string(mal_text_buffer_finish(&vm->heap, b));
}

// AdvanceStringIndex(S, index, unicode): +2 across a surrogate pair in unicode
// mode, else +1.
static i64 regexp_advance_string_index(MalString *s, i64 index, bool unicode) {
    if (!unicode) {
        return index + 1;
    }
    usize length = mal_string_length(s);
    if (index + 1 >= (i64) length) {
        return index + 1;
    }
    return mal_utf16_is_pair(mal_string_code_unit_at(s, (usize) index),
        mal_string_code_unit_at(s, (usize) index + 1)) ? index + 2 : index + 1;
}

static bool regexp_flags_string(MalVm *vm, MalValue rx, MalString **out) {
    MalValue value;
    if (!mal_vm_get_property(vm, rx, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_FLAGS), &value)) {
        return false;
    }
    return mal_vm_to_string(vm, value, out);
}

static bool regexp_flags_has(MalString *flags, c16 ch) {
    usize n = mal_string_length(flags);
    for (usize i = 0; i < n; i++) {
        if (mal_string_code_unit_at(flags, i) == ch) {
            return true;
        }
    }
    return false;
}

// SpeciesConstructor(rx, %RegExp%). Sets *ok=false on a pending throw.
static MalValue regexp_species_constructor(MalVm *vm, MalValue rx, bool *ok) {
    *ok = true;
    MalValue constructor;
    if (!mal_vm_get_property(vm, rx, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_CONSTRUCTOR), &constructor)) {
        *ok = false;
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(constructor)) {
        return vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR];
    }
    if (!mal_value_is_object(constructor)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "constructor is not an object");
        *ok = false;
        return mal_value_new_undefined();
    }
    MalValue species;
    if (!mal_vm_get_property(vm, constructor, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_SPECIES), &species)) {
        *ok = false;
        return mal_value_new_undefined();
    }
    if (mal_value_is_nil(species)) {
        return vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR];
    }
    if (!mal_vm_is_constructor(vm, species)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "@@species is not a constructor");
        *ok = false;
        return mal_value_new_undefined();
    }
    return species;
}

// Get(obj, index) -> ToString, using a canonical integer-index key (the result
// array stores elements under index keys, so a string "0" key would miss).
static bool regexp_get_index_string(MalVm *vm, MalValue obj, i32 index, MalString **out) {
    MalValue value;
    MalKey key = mal_key_index(index);
    if (!mal_vm_get_property(vm, obj, key, &value)) {
        return false;
    }
    return mal_vm_to_string(vm, value, out);
}

// Generic Get(obj, "length") -> ToLength.
static bool regexp_get_length_prop(MalVm *vm, MalValue obj, const byte *name, i64 *out) {
    MalValue value;
    if (!mal_vm_get_property(vm, obj, mal_intrinsic_string_key(vm, name), &value)) {
        return false;
    }
    f64 num;
    if (!mal_vm_to_number(vm, value, &num)) {
        return false;
    }
    *out = (i64) mal_ops_number_to_length(num);
    return true;
}

// ---------------------------------------------------------------------------
// RegExp.prototype[@@search]
// ---------------------------------------------------------------------------

// @@search of a canonical instance, whose `lastIndex` holds a Number: that is set to zero for
// the search and back after it without property operations, unless the search throws.
static __attribute__((noinline)) MalValue regexp_canonical_search(MalVm *vm, MalRegExpObject *re, MalString *s) {
    const u8 *units = mal_string_contiguous_latin1(s);
    usize start = 0;
    if (regexp_lacks_start(re, s, units, &start)) return mal_value_from_i32(-1);
    // A Number takes the place of another one, which is nothing to the collector.
    MalValue previous = *regexp_last_index_slot(re);
    *regexp_last_index_slot(re) = mal_value_from_i32(0);
    const i32 *caps;
    i32 groups = regexp_plain_run(vm, re, s, units, start, &caps, regexp_moves_last_index(re));
    if (groups > MAL_REGEXP_FAST_CAPTURE_SLOTS / 2) {
        regexp_builtin_exec_result(vm, re, s, REGEXP_BUILTIN_EXEC_MATCH_ONLY, caps, groups, nullptr);
    }
    if (regexp_threw(vm)) return mal_value_new_undefined();
    *regexp_last_index_slot(re) = previous;
    return mal_value_from_i32(groups == 0 ? -1 : caps[0]);
}

static MalValue regexp_proto_search(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype[Symbol.search] called on non-object");
        return mal_value_new_undefined();
    }
    MalString *s;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &s)) {
        return mal_value_new_undefined();
    }

    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, this_value, &canonical) &&
        mal_ops_is_number(*regexp_last_index_slot(canonical))) {
        return regexp_canonical_search(vm, canonical, s);
    }

    MalValue subject = mal_value_from_string(s);
    MalValue previous_last_index = mal_value_new_undefined();
    MalValue result = mal_value_new_undefined();
    MalRootSpan subject_span, previous_span, result_span;
    mal_gc_root(&subject_span, &subject, 1);
    mal_gc_root(&previous_span, &previous_last_index, 1);
    mal_gc_root(&result_span, &result, 1);
    MalValue index = mal_value_new_undefined();

    MalKey last_index_key = mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LAST_INDEX);
    if (!mal_vm_get_property(vm, this_value, last_index_key, &previous_last_index)) goto done;
    if (!mal_ops_same_value(previous_last_index, mal_value_from_i32(0)) &&
        !regexp_set_last_index(vm, this_value, 0)) {
        goto done;
    }

    bool ok;
    bool index_only = false;
    if (regexp_canonical_instance(vm, this_value, &canonical)) {
        // Canonical @@search observes only null versus the result's `index`.
        // Execute that closed consumer directly so the full match Array, matched
        // substring, named properties, groups, and optional indices never exist.
        // A custom/overridden exec makes the instance non-canonical and retains
        // the complete abstract operation below.
        result = regexp_builtin_exec(
            vm, canonical, this_value, s, REGEXP_BUILTIN_EXEC_INDEX_ONLY,
            false, nullptr);
        ok = !regexp_threw(vm);
        index_only = ok && !mal_value_is_null(result);
    } else {
        result = regexp_exec_abstract(vm, this_value, s, false, &ok);
    }
    if (!ok) goto done;

    MalValue current_last_index;
    if (!mal_vm_get_property(vm, this_value, last_index_key, &current_last_index)) goto done;
    if (!mal_ops_same_value(current_last_index, previous_last_index)) {
        bool restore = mal_vm_set_property(
            vm, this_value, last_index_key, previous_last_index, this_value
        );
        if (regexp_threw(vm) || !restore) {
            if (!regexp_threw(vm)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "cannot restore lastIndex");
            }
            goto done;
        }
    }

    if (mal_value_is_null(result)) {
        index = mal_value_from_i32(-1);
    } else if (index_only) {
        index = result;
    } else if (!mal_vm_get_property(vm, result, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_INDEX), &index)) {
        index = mal_value_new_undefined();
    }

done:
    mal_gc_unroot(&result_span);
    mal_gc_unroot(&previous_span);
    mal_gc_unroot(&subject_span);
    return index;
}

// ---------------------------------------------------------------------------
// RegExp.prototype[@@match]
// ---------------------------------------------------------------------------

// Of a canonical instance. Only an object in the slot is of interest to the collector.
static inline void regexp_reset_last_index(MalRegExpObject *re) {
    if (mal_value_is_int32(*regexp_last_index_slot(re))) *regexp_last_index_slot(re) = mal_value_from_i32(0);
    else mal_object_field_store_shaped(&re->object, 0, mal_value_from_i32(0));
}

// No user code observes intermediate matches in canonical collection. Keep the
// subject borrowed across a batch and copy captures straight into their final rows.
// Returns 0 when the matcher can't tell about the next batch, for the general loop to go on
// at `start` behind the matches that are in `offsets` by then.
static int regexp_collect_fast(
    MalVm *vm, MalRegExpObject *re, MalString *s, RegexpMatchOffsets *offsets, usize *start
) {
    if (!regexp_match_offsets_reserve(offsets, 0)) return -1;
    void *matcher = regexp_matcher(vm, re);
    if (matcher == nullptr) return -1;
    MalStringSegment subject = mal_string_flat_segment(s);
    usize position = 0;
    const MalRegExpEngine *engine = mal_regexp_require_engine();
    for (;;) {
        usize slots, next, attempts;
        int32_t groups = engine->collect_fast(
            matcher, subject.latin1 ? (const void *) subject.latin1_units
                : (const void *) subject.utf16_units,
            subject.length, subject.latin1, position,
            offsets->pairs + offsets->count, offsets->capacity - offsets->count,
            &slots, &next, &attempts);
        if (groups == 0) {
            *start = position;
            return 0;
        }
        MAL_PERF_ADD(regexp_exec_calls, attempts);
        MAL_PERF_ADD(regexp_fast_exec_calls, attempts);
        if (subject.latin1) MAL_PERF_ADD(regexp_latin1_exec_calls, attempts);
        offsets->count += slots;
        offsets->groups = groups;
        position = next;
        if (position > subject.length) {
            if (offsets->count > 0) {
                regexp_legacy_update(vm, s,
                    offsets->pairs + offsets->count - 2 * (usize) groups, groups);
            }
            return 1;
        }
        if (!regexp_match_offsets_reserve(offsets, 2 * (usize) groups)) {
            regexp_throw_string_length(vm);
            return -1;
        }
    }
}

static bool regexp_collection_cached(
    RegexpLegacyState *state, const MalRegExpObject *re, const MalString *s, const u8 *pattern, const u8 *subject,
    RegexpMatchOffsets *offsets
) {
    for (u32 i = 0; i < state->cached_collections; i++) {
        const RegexpCollectionMemo *memo = &state->collections[i];
        if (memo->flags != re->flag_bits || memo->pattern_length != re->source->length ||
            memo->subject_length != s->length || memcmp(memo->pattern, pattern, re->source->length) != 0 ||
            memcmp(memo->subject, subject, s->length) != 0)
            continue;
        if (!regexp_match_offsets_reserve(offsets, memo->count)) return false;
        memcpy(offsets->pairs, memo->pairs, memo->count * sizeof(i32));
        offsets->count = memo->count;
        offsets->groups = memo->groups;
        return true;
    }
    return false;
}

static void regexp_remember_collection(
    RegexpLegacyState *state, const MalRegExpObject *re, const MalString *s, const u8 *pattern, const u8 *subject,
    const RegexpMatchOffsets *offsets
) {
    if (offsets->count > REGEXP_COLLECTION_SLOTS) return;
    u32 i = state->cached_collections < countof(state->collections)
        ? state->cached_collections++ : state->next_collection++ % countof(state->collections);
    RegexpCollectionMemo *memo = &state->collections[i];
    memo->flags = re->flag_bits;
    memo->pattern_length = (u16) re->source->length;
    memo->subject_length = (u16) s->length;
    memo->count = (u16) offsets->count;
    memo->groups = (u16) offsets->groups;
    memcpy(memo->pattern, pattern, re->source->length);
    memcpy(memo->subject, subject, s->length);
    memcpy(memo->pairs, offsets->pairs, offsets->count * sizeof(i32));
}

// The canonical loop never returns to JavaScript, so only its final state is
// observable: lastIndex is zero and the legacy statics describe the last match.
static bool regexp_canonical_collect_global(
    MalVm *vm, MalRegExpObject *re, MalString *s, RegexpMatchOffsets *offsets
) {
    regexp_reset_last_index(re);
    const u8 *pattern = nullptr, *subject = nullptr;
    if (re->source->length <= REGEXP_COLLECTION_PATTERN && s->length <= REGEXP_COLLECTION_SUBJECT) {
        pattern = mal_string_contiguous_latin1(re->source);
        subject = mal_string_contiguous_latin1(s);
    }
    bool cacheable = pattern != nullptr && subject != nullptr;
    RegexpLegacyState *state = regexp_legacy_state(vm);
    if (cacheable && regexp_collection_cached(state, re, s, pattern, subject, offsets)) {
        regexp_legacy_update(vm, s,
            offsets->pairs + offsets->count - 2 * (usize) offsets->groups, offsets->groups);
        return true;
    }
    usize position = 0;
    int collected = regexp_collect_fast(vm, re, s, offsets, &position);
    if (collected != 0) {
        if (cacheable && collected > 0 &&
            offsets->count >= 2 * REGEXP_COLLECTION_MATCHES * (usize) offsets->groups) {
            regexp_remember_collection(state, re, s, pattern, subject, offsets);
        }
        return collected > 0;
    }
    bool sticky = (re->flag_bits & MAL_REGEXP_JS_STICKY) != 0;
    bool full_unicode = (re->flag_bits & (MAL_REGEXP_JS_UNICODE | MAL_REGEXP_JS_UNICODE_SETS)) != 0;
    usize length = mal_string_length(s);
    int32_t stack_caps[64];
    int32_t *wide_caps = nullptr;
    bool ok = true;
    while (position <= length) {
        int32_t ngroups = regexp_matcher_exec(vm, re, s, position, stack_caps, 64);
        if (ngroups <= 0) {
            ok = ngroups == 0;
            break;
        }
        const int32_t *caps = stack_caps;
        if (ngroups > 32) {
            if (wide_caps == nullptr) wide_caps = malloc(2 * sizeof(int32_t) * (usize) ngroups);
            if (wide_caps == nullptr) {
                regexp_throw_string_length(vm);
                ok = false;
                break;
            }
            mal_regexp_require_engine()->copy_captures(re->matcher, wide_caps, 2 * ngroups);
            caps = wide_caps;
        }
        if (sticky && (usize) caps[0] != position) break;
        if (!regexp_match_offsets_append(offsets, caps, ngroups)) {
            regexp_throw_string_length(vm);
            ok = false;
            break;
        }
        position = caps[1] != caps[0]
            ? (usize) caps[1]
            : (usize) regexp_advance_string_index(s, caps[1], full_unicode);
    }
    if (ok && offsets->count > 0) {
        regexp_legacy_update(
            vm, s, offsets->pairs + offsets->count - 2 * (usize) offsets->groups, offsets->groups);
    }
    free(wide_caps);
    return ok;
}

// The matches @@replace substitutes: every match of a global instance, else at most one.
static bool regexp_canonical_collect(
    MalVm *vm, MalRegExpObject *re, MalString *s, RegexpMatchOffsets *offsets
) {
    if ((re->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0) {
        return regexp_canonical_collect_global(vm, re, s, offsets);
    }
    regexp_builtin_exec(
        vm, re, mal_value_from_regexp_object(re), s, REGEXP_BUILTIN_EXEC_OFFSETS, false, offsets);
    return !regexp_threw(vm);
}

// The global loop of @@match for a canonical instance: its flags getter and exec are
// the built-ins, so match ranges replace the result arrays the loop would only index.
static MalValue regexp_canonical_match_global(MalVm *vm, MalRegExpObject *re, MalString *s) {
    RegexpMatchOffsets offsets;
    regexp_match_offsets_init(&offsets);
    MalValue ret = mal_value_new_undefined();
    if (!regexp_canonical_collect_global(vm, re, s, &offsets)) goto done;
    if (offsets.count == 0) {
        ret = mal_value_new_null();
        goto done;
    }
    usize stride = 2 * (usize) offsets.groups;
    MalArrayObject *array = mal_intrinsic_new_array(vm, 0);
    u32 n = 0;
    const i32 *end = offsets.pairs + offsets.count;
    for (const i32 *pair = offsets.pairs; pair < end; pair += stride) {
        regexp_dense_append(array, n++, regexp_substring(vm, s, pair[0], pair[1]));
    }
    ret = mal_value_from_object((MalObject *) array);

done:
    regexp_match_offsets_dispose(&offsets);
    return ret;
}

static MalValue regexp_match_generic(MalVm *vm, MalValue receiver, MalString *s) {
    // The partially filled array and the current match belong to this call while user hooks can collect.
    MalValue roots[4] = {receiver, mal_value_from_string(s), MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue ret = MAL_VALUE_UNDEFINED;
    MalString *flags;
    if (!regexp_flags_string(vm, receiver, &flags)) {
        goto done;
    }
    bool global = regexp_flags_has(flags, 'g');

    if (!global) {
        bool ok;
        MalValue result = regexp_exec_abstract(vm, receiver, s, false, &ok);
        if (ok) ret = result;
        goto done;
    }

    bool full_unicode = regexp_flags_has(flags, 'u') || regexp_flags_has(flags, 'v');
    if (!regexp_set_last_index(vm, receiver, 0)) {
        goto done;
    }

    MalArrayObject *array = mal_intrinsic_new_array(vm, 0);
    roots[2] = mal_value_from_array_object(array);
    u32 n = 0;
    while (true) {
        bool ok;
        MalValue result = regexp_exec_abstract(vm, receiver, s, false, &ok);
        if (!ok) {
            goto done;
        }
        if (mal_value_is_null(result)) {
            ret = n == 0 ? MAL_VALUE_NULL : roots[2];
            goto done;
        }
        roots[3] = result;
        MalString *match_str;
        if (!regexp_get_index_string(vm, result, 0, &match_str)) {
            goto done;
        }
        roots[3] = mal_value_from_string(match_str);
        regexp_dense_append(array, n, roots[3]);
        if (mal_string_length(match_str) == 0) {
            i64 this_index;
            if (!regexp_get_last_index(vm, receiver, &this_index)) {
                goto done;
            }
            i64 next_index = regexp_advance_string_index(s, this_index, full_unicode);
            if (!regexp_set_last_index(vm, receiver, next_index)) {
                goto done;
            }
        }
        n++;
    }
done:
    mal_gc_unroot(&root);
    return ret;
}

static MalValue regexp_proto_match(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype[Symbol.match] called on non-object");
        return mal_value_new_undefined();
    }
    MalString *s;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &s)) {
        return mal_value_new_undefined();
    }
    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, this_value, &canonical)) {
        if ((canonical->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0) {
            return regexp_canonical_match_global(vm, canonical, s);
        }
        return regexp_builtin_exec(
            vm, canonical, this_value, s, REGEXP_BUILTIN_EXEC_RESULT, false, nullptr);
    }
    return regexp_match_generic(vm, this_value, s);
}

typedef struct RegexpSubstitutionMatch {
    MalString *matched;
    usize matched_offset;
    usize matched_length;
    const MalValue *captures;
    // A canonical result borrows the matcher's name layout and the whole match's
    // offset row. A custom result can supply observable getters on its groups object.
    MalRegExpObject *regexp;
    const int32_t *offsets;
    i64 capture_count;
} RegexpSubstitutionMatch;

static bool regexp_get_substitution(
    MalVm *vm, const RegexpSubstitutionMatch *match, MalString *str, i64 position,
    MalValue named, MalString *replacement, RegexpBuilder *out
) {
    usize rlen = mal_string_length(replacement);
    usize match_len = match->matched_length;
    usize str_len = mal_string_length(str);
    i64 capture_count = match->capture_count;

    // Units outside recognized `$` forms, including unrecognized `$`, copy as runs.
    usize literal_start = 0;
    usize i = 0;
    while (i < rlen) {
        if (mal_string_code_unit_at(replacement, i) != '$' || i + 1 >= rlen) {
            i++;
            continue;
        }
        c16 next = mal_string_code_unit_at(replacement, i + 1);
        usize consumed = 0;
        MalString *inserted = nullptr;
        usize inserted_offset = 0;
        usize inserted_length = 0;
        i64 capture = -1;
        if (next == '$') {
            // Keep the first `$` as the end of the literal run; skip the second.
            if (!regexp_builder_append_range(vm, out, replacement, literal_start, i + 1 - literal_start)) {
                return false;
            }
            i += 2;
            literal_start = i;
            continue;
        } else if (next == '&') {
            inserted = match->matched;
            inserted_offset = match->matched_offset;
            inserted_length = match_len;
            consumed = 2;
        } else if (next == '`') {
            inserted = str;
            inserted_length = (usize) position;
            consumed = 2;
        } else if (next == '\'') {
            usize tail = (usize) position + match_len;
            inserted = str;
            inserted_offset = tail;
            inserted_length = tail < str_len ? str_len - tail : 0;
            consumed = 2;
        } else if (next >= '0' && next <= '9') {
            // $n or $nn (1..99); prefer two digits when in range.
            i64 one = next - '0';
            i64 two = -1;
            if (i + 2 < rlen) {
                c16 second = mal_string_code_unit_at(replacement, i + 2);
                if (second >= '0' && second <= '9') two = one * 10 + (second - '0');
            }
            if (two >= 1 && two <= capture_count) {
                capture = two;
                consumed = 3;
            } else if (one >= 1 && one <= capture_count) {
                capture = one;
                consumed = 2;
            } else {
                i++;
                continue;
            }
        } else if (next == '<' && (match->regexp != nullptr || !mal_value_is_undefined(named))) {
            const MalRegExpGroupLayout *layout = nullptr;
            if (match->regexp != nullptr) {
                layout = regexp_group_layout(vm, match->regexp);
                if (layout == nullptr) return false;
                if (layout->count == 0) {
                    i++;
                    continue;
                }
            }
            usize close = i + 2;
            while (close < rlen && mal_string_code_unit_at(replacement, close) != '>') close++;
            if (close == rlen) {
                i++;
                continue;
            }
            MalString *name = mal_string_new_slice(&vm->heap, replacement, i + 2, close - (i + 2));
            consumed = close + 1 - i;
            if (layout != nullptr) {
                u32 index = regexp_participating_named_capture(layout, match->offsets, name);
                if (index != UINT32_MAX) capture = index;
            } else {
                if (!regexp_builder_append_range(vm, out, replacement, literal_start, i - literal_start)) {
                    return false;
                }
                MalKey key = {
                    .kind = MAL_KEY_STRING,
                    .value = mal_value_from_string(mal_property_atomize_string(vm, name)),
                };
                MalValue value;
                if (!mal_vm_get_property(vm, named, key, &value)) return false;
                if (!mal_value_is_undefined(value)) {
                    MalString *value_str;
                    if (!mal_vm_to_string(vm, value, &value_str) ||
                        !regexp_builder_append_string(vm, out, value_str)) return false;
                }
                i = close + 1;
                literal_start = i;
                continue;
            }
        } else {
            i++;
            continue;
        }
        if (capture >= 0) {
            if (match->offsets != nullptr) {
                int32_t start = match->offsets[2 * capture];
                if (start >= 0) {
                    inserted = str;
                    inserted_offset = (usize) start;
                    inserted_length = (usize) (match->offsets[2 * capture + 1] - start);
                }
            } else if (!mal_value_is_undefined(match->captures[capture - 1])) {
                inserted = mal_value_to_string(match->captures[capture - 1]);
                inserted_length = mal_string_length(inserted);
            }
        }
        if (!regexp_builder_append_range(vm, out, replacement, literal_start, i - literal_start) ||
            (inserted != nullptr &&
             !regexp_builder_append_range(vm, out, inserted, inserted_offset, inserted_length))) {
            return false;
        }
        i += consumed;
        literal_start = i;
    }
    return regexp_builder_append_range(vm, out, replacement, literal_start, rlen - literal_start);
}

static usize regexp_template_first_dollar(MalString *replacement) {
    if (replacement->storage < MAL_STRING_STORAGE_DEPENDENT && replacement->latin1) {
        MalStringSegment segment = mal_string_flat_segment(replacement);
        if (segment.length == 0) return 0;
        const u8 *dollar = memchr(segment.latin1_units, '$', segment.length);
        return dollar == nullptr ? segment.length : (usize) (dollar - segment.latin1_units);
    }
    usize length = mal_string_length(replacement);
    for (usize i = 0; i < length; i++) {
        if (mal_string_code_unit_at(replacement, i) == '$') return i;
    }
    return length;
}

// Canonical match starts are ordered and never overlap. A trailing `$&` leaves
// the matched units in the same source run as the following unmatched units.
static bool regexp_replace_small_latin1(
    MalVm *vm, MalString *s, MalString *replacement, const RegexpMatches *matches,
    usize literal_length, bool keep_match, MalValue *out
) {
    if (s->storage >= MAL_STRING_STORAGE_DEPENDENT ||
        replacement->storage >= MAL_STRING_STORAGE_DEPENDENT || !s->latin1 || !replacement->latin1) {
        return false;
    }
    MalStringSegment subject = mal_string_flat_segment(s);
    const u8 *literal = mal_string_flat_segment(replacement).latin1_units;
    u8 units[256];
    usize length = 0;
    usize next_source_position = 0;
    for (usize at = 0; at < matches->count; at += 2 * (usize) matches->groups) {
        usize position = (usize) matches->pairs[at];
        usize kept = position - next_source_position;
        if (kept + literal_length > sizeof(units) - length) return false;
        if (kept != 0) memcpy(units + length, subject.latin1_units + next_source_position, kept);
        if (literal_length != 0) memcpy(units + length + kept, literal, literal_length);
        length += kept + literal_length;
        next_source_position = keep_match ? position : (usize) matches->pairs[at + 1];
    }
    usize tail = subject.length - next_source_position;
    if (tail > sizeof(units) - length) return false;
    if (tail != 0) memcpy(units + length, subject.latin1_units + next_source_position, tail);
    *out = mal_value_from_string(mal_string_new_latin1_copy(&vm->heap, units, length + tail));
    return true;
}

// With a string template, a canonical instance observes only lastIndex and the
// legacy statics, so the collected matches stay offset pairs instead of the
// result Arrays the generic algorithm materializes and reads back.
static __attribute__((noinline)) MalValue regexp_replace_matches(
    MalVm *vm, MalRegExpObject *re, MalString *s, MalString *replacement, const RegexpMatches *matches
) {
    usize dollar = regexp_template_first_dollar(replacement);
    usize replacement_length = mal_string_length(replacement);
    bool literal = dollar == replacement_length;
    bool keep_match = replacement_length - dollar == 2 &&
        mal_string_code_unit_at(replacement, dollar + 1) == '&';
    if (keep_match && dollar == 0) return mal_value_from_string(s);
    MalValue ret = mal_value_new_undefined();
    if ((literal || keep_match) &&
        regexp_replace_small_latin1(vm, s, replacement, matches, dollar, keep_match, &ret)) return ret;
    MalTextScratch scratch;
    RegexpBuilder accumulated = mal_text_buffer_in(&vm->heap, &scratch);
    mal_text_buffer_hint_capacity(&accumulated, mal_string_length(s));
    usize stride = 2 * (usize) matches->groups;
    usize next_source_position = 0;
    for (usize at = 0; at < matches->count; at += stride) {
        const int32_t *pairs = matches->pairs + at;
        usize position = (usize) pairs[0];
        if (position < next_source_position) continue;
        RegexpSubstitutionMatch match = {
            .matched = s,
            .matched_offset = position,
            .matched_length = (usize) (pairs[1] - pairs[0]),
            .regexp = re,
            .offsets = pairs,
            .capture_count = matches->groups - 1,
        };
        if (!regexp_builder_append_range(
                vm, &accumulated, s, next_source_position, position - next_source_position) ||
            !(literal
                ? regexp_builder_append_string(vm, &accumulated, replacement)
                : regexp_get_substitution(
                    vm, &match, s, (i64) position, mal_value_new_undefined(), replacement,
                    &accumulated))) {
            goto done;
        }
        next_source_position = position + match.matched_length;
    }
    usize length = mal_string_length(s);
    if (next_source_position < length && !regexp_builder_append_range(
            vm, &accumulated, s, next_source_position, length - next_source_position)) {
        goto done;
    }
    ret = regexp_builder_finish(vm, &accumulated);

done:
    mal_text_buffer_dispose(&accumulated);
    return ret;
}

// The result of no matches would hold exactly the subject's code units.
static inline MalValue regexp_replace_collected(
    MalVm *vm, MalRegExpObject *re, MalString *s, MalString *replacement, RegexpMatchOffsets *offsets
) {
    MalValue ret = regexp_threw(vm) ? mal_value_new_undefined()
        : offsets->count == 0 ? mal_value_from_string(s)
        : regexp_replace_matches(vm, re, s, replacement,
            &(RegexpMatches) {.pairs = offsets->pairs, .count = offsets->count, .groups = offsets->groups});
    regexp_match_offsets_dispose(offsets);
    return ret;
}

static __attribute__((noinline)) MalValue regexp_plain_replace_from(
    MalVm *vm, MalRegExpObject *re, MalString *s, MalString *replacement, const u8 *units, usize start
) {
    const i32 *caps;
    i32 groups = regexp_plain_run(vm, re, s, units, start, &caps, regexp_moves_last_index(re));
    if (groups <= 0) return groups < 0 ? mal_value_new_undefined() : mal_value_from_string(s);
    if (groups <= MAL_REGEXP_FAST_CAPTURE_SLOTS / 2) {
        // No other match can run before these pairs have been used.
        return regexp_replace_matches(vm, re, s, replacement,
            &(RegexpMatches) {.pairs = caps, .count = 2 * (usize) groups, .groups = groups});
    }
    // The match already advanced lastIndex. Take the remaining captures from the engine.
    RegexpMatchOffsets offsets;
    regexp_match_offsets_init(&offsets);
    regexp_builtin_exec_result(vm, re, s, REGEXP_BUILTIN_EXEC_OFFSETS, caps, groups, &offsets);
    return regexp_replace_collected(vm, re, s, replacement, &offsets);
}

// For a RegExp that isn't global, of which `lastIndex` is plain.
static inline MalValue regexp_plain_replace(
    MalVm *vm, MalRegExpObject *re, MalString *s, MalString *replacement
) {
    const u8 *units = mal_string_contiguous_latin1(s);
    usize start = regexp_plain_start(re);
    if (regexp_lacks_start(re, s, units, &start)) {
        regexp_plain_miss(re);
        return mal_value_from_string(s);
    }
    return regexp_plain_replace_from(vm, re, s, replacement, units, start);
}

static __attribute__((noinline)) MalValue regexp_canonical_replace(
    MalVm *vm, MalRegExpObject *re, MalString *s, MalString *replacement
) {
    if ((re->flag_bits & MAL_REGEXP_JS_GLOBAL) == 0 && regexp_last_index_is_plain(re))
        return regexp_plain_replace(vm, re, s, replacement);
    RegexpMatchOffsets offsets;
    regexp_match_offsets_init(&offsets);
    if (!regexp_canonical_collect(vm, re, s, &offsets)) {
        regexp_match_offsets_dispose(&offsets);
        return mal_value_new_undefined();
    }
    return regexp_replace_collected(vm, re, s, replacement, &offsets);
}

// A canonical instance's result arrays are never observable, so the replacer receives
// substrings of the collected ranges. Every match is still collected before the first
// call, as the specification orders it. Named groups stay on the general path.
static MalValue regexp_canonical_replace_function(
    MalVm *vm, MalRegExpObject *re, MalString *s, MalValue replacer
) {
    RegexpMatchOffsets offsets;
    regexp_match_offsets_init(&offsets);
    if (!regexp_canonical_collect(vm, re, s, &offsets)) {
        regexp_match_offsets_dispose(&offsets);
        return mal_value_new_undefined();
    }
    if (offsets.count == 0) return mal_value_from_string(s);

    usize groups = (usize) offsets.groups;
    MalValue inline_args[16];
    MalValue *call_args = groups + 2 <= countof(inline_args)
        ? inline_args : malloc(sizeof(MalValue) * (groups + 2));
    if (call_args == nullptr) {
        regexp_match_offsets_dispose(&offsets);
        regexp_throw_string_length(vm);
        return mal_value_new_undefined();
    }
    MalTextScratch scratch;
    RegexpBuilder accumulated = mal_text_buffer_in(&vm->heap, &scratch);
    mal_text_buffer_hint_capacity(&accumulated, mal_string_length(s));
    MalValue ret = mal_value_new_undefined();
    MalValue roots[3] = {mal_value_from_string(s), replacer, mal_value_new_undefined()};
    MalRootSpan roots_span;
    MalRootSpan args_span;
    mal_gc_root(&roots_span, roots, countof(roots));
    mal_gc_root(&args_span, call_args, 0);
    MalPreparedCallback prepared;
    prepared.arg_count = 0;
    if (groups <= MAL_PREPARED_ARGUMENTS - 2 && offsets.count > 2 * groups) {
        mal_vm_prepare_callback(vm, replacer, MAL_VALUE_UNDEFINED, (i32) groups + 2, &prepared);
        if (prepared.arg_count >= 0) mal_vm_release_callback(&prepared);
    }
    MalExactScriptCall runtime_callback;
    bool nominated =
        prepared.arg_count >= 0 &&
        (vm->exact_script_call == nullptr || vm->exact_script_call->callee != replacer) &&
        mal_vm_prepare_builtin_callback(vm, replacer, &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
    }
    mal_gc_native_rooted_begin(vm);

    usize next_source_position = 0;
    for (usize at = 0; at < offsets.count; at += 2 * groups) {
        const int32_t *pairs = offsets.pairs + at;
        i32 argc = 0;
        for (usize group = 0; group < groups; group++) {
            call_args[argc] = pairs[2 * group] < 0
                ? mal_value_new_undefined()
                : regexp_substring(vm, s, pairs[2 * group], pairs[2 * group + 1]);
            args_span.count = ++argc;
        }
        call_args[argc++] = mal_value_from_i32(pairs[0]);
        call_args[argc++] = mal_value_from_string(s);
        args_span.count = argc;
        if (prepared.arg_count < 0) {
            MalValue fourth = argc == 4 ? call_args[3] : MAL_VALUE_UNDEFINED;
            if (!mal_vm_call_prepared_callback(
                    vm, &prepared, call_args[0], call_args[1], call_args[2], fourth, &roots[2]))
                goto done;
        } else {
            MalCompletion completion = mal_vm_call_builtin_callback(
                vm, replacer, mal_value_new_undefined(), call_args, argc);
            if (completion.kind == MAL_COMPLETION_THROW) goto done;
            roots[2] = completion.value;
        }
        MalString *replacement;
        if (mal_value_is_string(roots[2])) replacement = mal_value_to_string(roots[2]);
        else if (!mal_vm_to_string(vm, roots[2], &replacement)) goto done;
        roots[2] = mal_value_from_string(replacement);
        usize position = (usize) pairs[0];
        if (position >= next_source_position) {
            if (!regexp_builder_append_range(
                    vm, &accumulated, s, next_source_position, position - next_source_position) ||
                !regexp_builder_append_string(vm, &accumulated, replacement)) {
                goto done;
            }
            next_source_position = (usize) pairs[1];
        }
    }
    usize length = mal_string_length(s);
    if (next_source_position < length && !regexp_builder_append_range(
            vm, &accumulated, s, next_source_position, length - next_source_position)) {
        goto done;
    }
    ret = regexp_builder_finish(vm, &accumulated);

done:
    mal_gc_native_rooted_end(vm);
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_gc_unroot(&args_span);
    mal_gc_unroot(&roots_span);
    if (call_args != inline_args) free(call_args);
    regexp_match_offsets_dispose(&offsets);
    mal_text_buffer_dispose(&accumulated);
    return ret;
}

// The same when a method of a string was called, or `MAL_VALUE_EMPTY` for named groups.
static __attribute__((noinline)) MalValue regexp_string_replace_function(
    MalVm *vm, MalRegExpObject *re, MalString *s, MalValue replacer
) {
    const MalRegExpGroupLayout *layout =
        regexp_matcher(vm, re) == nullptr ? nullptr : regexp_group_layout(vm, re);
    if (layout == nullptr) return mal_value_new_undefined();
    if (layout->count != 0) return MAL_VALUE_EMPTY;
    vm->gc_native_frames++;
    MalValue result = regexp_canonical_replace_function(vm, re, s, replacer);
    vm->gc_native_frames--;
    return result;
}

static MalValue regexp_proto_replace(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype[Symbol.replace] called on non-object");
        return mal_value_new_undefined();
    }
    MalString *s;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &s)) {
        return mal_value_new_undefined();
    }
    usize length_s = mal_string_length(s);
    MalValue replace_value = arg_count >= 2 ? args[1] : mal_value_new_undefined();

    bool functional = mal_value_is_callable(replace_value);
    MalString *replace_string = nullptr;
    if (!functional) {
        if (!mal_vm_to_string(vm, replace_value, &replace_string)) {
            return mal_value_new_undefined();
        }
    }

    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, this_value, &canonical)) {
        if (!functional) {
            return regexp_canonical_replace(vm, canonical, s, replace_string);
        }
        const MalRegExpGroupLayout *layout =
            regexp_matcher(vm, canonical) == nullptr ? nullptr : regexp_group_layout(vm, canonical);
        if (layout == nullptr) return mal_value_new_undefined();
        if (layout->count == 0) {
            return regexp_canonical_replace_function(vm, canonical, s, replace_value);
        }
    }

    MalString *flags;
    if (!regexp_flags_string(vm, this_value, &flags)) {
        return mal_value_new_undefined();
    }
    bool global = regexp_flags_has(flags, 'g');
    bool full_unicode = false;
    if (global) {
        full_unicode = regexp_flags_has(flags, 'u') || regexp_flags_has(flags, 'v');
        if (!regexp_set_last_index(vm, this_value, 0)) {
            return mal_value_new_undefined();
        }
    }

    // Collect all match results, then build the replacement string. Both phases
    // re-enter JS (exec, capture ToString, the replacer callback, ToString of its
    // result) and so can collect; lift GC suppression and root every heap value
    // held across a re-entry. Function-level spans (LIFO): the subject + literal
    // replacement template; the growing result array (pointer refreshed on
    // realloc, count tracked); the per-result scratch (matched / named groups /
    // replacement); and the per-result capture buffer (count grows as filled).
    // The replacer arguments get their own span across that one call.
    MalValue *results = nullptr;
    usize results_len = 0;
    usize results_cap = 0;
    MalTextScratch scratch;
    RegexpBuilder accumulated = mal_text_buffer_in(&vm->heap, &scratch);
    MalValue *captures = nullptr;
    MalValue ret = mal_value_new_undefined();
    MalExactScriptCall runtime_callback;
    bool nominated = false;

    MalValue s_roots[2] = {mal_value_from_string(s), functional ? mal_value_new_undefined() : mal_value_from_string(replace_string)};
    MalValue pr_roots[3] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan s_span, results_span, pr_span, caps_span;
    mal_gc_root(&s_span, s_roots, 2);
    mal_gc_root(&results_span, results, 0);
    mal_gc_root(&pr_span, pr_roots, 3);
    mal_gc_root(&caps_span, captures, 0);
    mal_gc_native_rooted_begin(vm);

    while (true) {
        bool ok;
        MalValue result = regexp_exec_abstract(vm, this_value, s, false, &ok);
        if (!ok) {
            goto done;
        }
        if (mal_value_is_null(result)) {
            break;
        }
        if (results_len == results_cap) {
            usize required;
            usize new_cap;
            usize bytes;
            if (!mal_checked_size_add(results_len, 1, MAL_STRING_MAX_CODE_UNITS, &required) ||
                !mal_checked_size_growth(results_cap, required, 8, MAL_STRING_MAX_CODE_UNITS, &new_cap) ||
                !mal_checked_size_multiply(sizeof(MalValue), new_cap, SIZE_MAX, &bytes)) {
                regexp_throw_string_length(vm);
                goto done;
            }
            MalValue *grown = realloc(results, bytes);
            if (grown == nullptr) {
                regexp_throw_string_length(vm);
                goto done;
            }
            results = grown;
            results_cap = new_cap;
            results_span.slots = results;
        }
        results[results_len++] = result;
        results_span.count = (i32) results_len;
        if (!global) {
            break;
        }
        MalString *match_str;
        if (!regexp_get_index_string(vm, result, 0, &match_str)) {
            goto done;
        }
        if (mal_string_length(match_str) == 0) {
            i64 this_index;
            if (!regexp_get_last_index(vm, this_value, &this_index)) {
                goto done;
            }
            i64 next_index = regexp_advance_string_index(s, this_index, full_unicode);
            if (!regexp_set_last_index(vm, this_value, next_index)) {
                goto done;
            }
        }
    }

    nominated = functional && results_len > 0 &&
        (vm->exact_script_call == nullptr || vm->exact_script_call->callee != replace_value) &&
        mal_vm_prepare_builtin_callback(vm, replace_value, &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
    }

    i64 next_source_position = 0;
    for (usize ri = 0; ri < results_len; ri++) {
        MalValue result = results[ri];
        i64 result_length;
        if (!regexp_get_length_prop(vm, result, (const byte *) "length", &result_length)) {
            goto done;
        }
        i64 n_captures = result_length - 1;
        if (n_captures < 0) {
            n_captures = 0;
        }
        if ((u64) n_captures > MAL_STRING_MAX_CODE_UNITS) {
            regexp_throw_string_length(vm);
            goto done;
        }
        MalString *matched;
        if (!regexp_get_index_string(vm, result, 0, &matched)) {
            goto done;
        }
        pr_roots[0] = mal_value_from_string(matched);
        usize matched_len = mal_string_length(matched);

        MalValue index_value;
        if (!mal_vm_get_property(vm, result, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_INDEX), &index_value)) {
            goto done;
        }
        f64 index_num;
        if (!mal_vm_to_number(vm, index_value, &index_num)) {
            goto done;
        }
        f64 integer_position = mal_ops_number_to_length(index_num);
        i64 position = integer_position > (f64) length_s
            ? (i64) length_s
            : (i64) integer_position;

        // Captures 1..n_captures, each ToString'd or undefined.
        usize capture_bytes;
        if (!mal_checked_size_multiply(sizeof(MalValue), (usize) n_captures, SIZE_MAX, &capture_bytes)) {
            regexp_throw_string_length(vm);
            goto done;
        }
        captures = n_captures > 0 ? malloc(capture_bytes) : nullptr;
        if (n_captures > 0 && captures == nullptr) {
            regexp_throw_string_length(vm);
            goto done;
        }
        if (captures != nullptr) {
            mal_profile_native_allocation(
                &vm->heap, capture_bytes, MAL_PROFILE_ALLOCATION_FAMILY_REGEXP);
        }
        caps_span.slots = captures;
        caps_span.count = 0;
        bool capture_error = false;
        for (i64 ci = 1; ci <= n_captures; ci++) {
            MalValue cap_value;
            MalKey cap_key = mal_key_index(ci);
            if (!mal_vm_get_property(vm, result, cap_key, &cap_value)) {
                capture_error = true;
                break;
            }
            if (mal_value_is_undefined(cap_value)) {
                captures[ci - 1] = mal_value_new_undefined();
            } else {
                MalString *cap_str;
                if (!mal_vm_to_string(vm, cap_value, &cap_str)) {
                    capture_error = true;
                    break;
                }
                captures[ci - 1] = mal_value_from_string(cap_str);
            }
            caps_span.count = (i32) ci;
        }
        if (capture_error) {
            goto done;
        }

        MalValue named_captures;
        if (!mal_vm_get_property(vm, result, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_GROUPS), &named_captures)) {
            goto done;
        }
        pr_roots[1] = named_captures;

        MalString *replacement_str = nullptr;
        if (functional) {
            // Args: matched, captures..., position, S, [named].
            usize argc;
            usize call_bytes;
            if (!mal_checked_size_add((usize) n_captures, 3, MAL_STRING_MAX_CODE_UNITS, &argc) ||
                (!mal_value_is_undefined(named_captures) &&
                    !mal_checked_size_add(argc, 1, MAL_STRING_MAX_CODE_UNITS, &argc)) ||
                !mal_checked_size_multiply(sizeof(MalValue), argc, SIZE_MAX, &call_bytes)) {
                regexp_throw_string_length(vm);
                goto done;
            }
            MalValue *call_args = malloc(call_bytes);
            if (call_args == nullptr) {
                regexp_throw_string_length(vm);
                goto done;
            }
            usize ai = 0;
            call_args[ai++] = mal_value_from_string(matched);
            for (i64 ci = 0; ci < n_captures; ci++) {
                call_args[ai++] = captures[ci];
            }
            call_args[ai++] = mal_value_from_f64((f64) position);
            call_args[ai++] = mal_value_from_string(s);
            if (!mal_value_is_undefined(named_captures)) {
                call_args[ai++] = named_captures;
            }
            MalRootSpan call_span;
            mal_gc_root(&call_span, call_args, (i32) argc);
            MalCompletion completion = mal_vm_call_builtin_callback(vm, replace_value, mal_value_new_undefined(), call_args, (i32) argc);
            mal_gc_unroot(&call_span);
            free(call_args);
            if (completion.kind == MAL_COMPLETION_THROW) {
                goto done;
            }
            pr_roots[2] = completion.value;
            if (!mal_vm_to_string(vm, pr_roots[2], &replacement_str)) {
                goto done;
            }
            pr_roots[2] = mal_value_from_string(replacement_str);
        } else if (!mal_value_is_undefined(named_captures)) {
            // A substitution reads named captures through ToObject, whatever the
            // match position and replacement template.
            if (mal_value_is_null(named_captures)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Cannot convert undefined or null to object");
                goto done;
            }
            if (!mal_value_is_object(named_captures)) {
                named_captures = mal_builtin_object_box_primitive(vm, named_captures);
                pr_roots[1] = named_captures;
            }
        }

        if (position >= next_source_position) {
            if (!regexp_builder_append_range(
                    vm, &accumulated, s, (usize) next_source_position,
                    (usize) (position - next_source_position))) {
                goto done;
            }
            if (functional) {
                if (!regexp_builder_append_string(vm, &accumulated, replacement_str)) {
                    goto done;
                }
            } else {
                RegexpSubstitutionMatch match = {
                    .matched = matched,
                    .matched_length = matched_len,
                    .captures = captures,
                    .capture_count = n_captures,
                };
                if (!regexp_get_substitution(vm, &match, s, position, named_captures, replace_string, &accumulated)) {
                    goto done;
                }
            }
            next_source_position = position + (i64) matched_len;
        }
        free(captures);
        captures = nullptr;
        caps_span.slots = nullptr;
        caps_span.count = 0;
        pr_roots[0] = pr_roots[1] = pr_roots[2] = mal_value_new_undefined();
    }

    if (next_source_position < (i64) length_s) {
        if (!regexp_builder_append_range(
                vm, &accumulated, s, (usize) next_source_position,
                length_s - (usize) next_source_position)) {
            goto done;
        }
    }
    ret = regexp_builder_finish(vm, &accumulated);

done:
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&caps_span);
    mal_gc_unroot(&pr_span);
    mal_gc_unroot(&results_span);
    mal_gc_unroot(&s_span);
    free(captures);
    free(results);
    mal_text_buffer_dispose(&accumulated);
    return ret;
}

// Stage results that fit directly in the Array cell. The canonical matcher cannot
// call JavaScript or reach a collection safepoint while these pieces are on the stack.
static inline void regexp_split_append(
    MalVm *vm, MalValue *pieces, MalArrayObject **array, u32 index, MalValue value
) {
    if (index < MAL_ARRAY_INLINE_CAPACITY_MAX) {
        pieces[index] = value;
        return;
    }
    if (index == MAL_ARRAY_INLINE_CAPACITY_MAX) {
        *array = mal_array_object_new_from_values(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), pieces, index);
    }
    regexp_dense_append(*array, index, value);
}

// With RegExp.prototype and %RegExp% untouched, the sticky splitter SpeciesConstructor
// builds is unobservable. Non-sticky matchers can find the next separator in one
// search; sticky matchers must advance past failed positions. The receiver's
// lastIndex is never involved. False leaves the specification path to run;
// true stores the result or a pending throw.
static bool regexp_canonical_split(
    MalVm *vm, MalRegExpObject *re, MalString *s, u32 limit, MalValue *out
) {
    MalValue pieces[MAL_ARRAY_INLINE_CAPACITY_MAX];
    MalArrayObject *array = nullptr;
    u32 count = 0;
    if (limit == 0) goto finish;
    usize size = mal_string_length(s);
    bool full_unicode = (re->flag_bits & (MAL_REGEXP_JS_UNICODE | MAL_REGEXP_JS_UNICODE_SETS)) != 0;
    RegexpLegacyState *state = regexp_legacy_state(vm);
    usize p = 0;
    usize q = 0;
    // A sticky matcher only tells about one place at a time.
    if (size > 0 && (re->flag_bits & MAL_REGEXP_JS_STICKY) == 0 &&
        regexp_lacks_start(re, s, mal_string_contiguous_latin1(s), &q)) goto rest;
    do {
        i32 *caps = regexp_match_scratch(state);
        int32_t ngroups = regexp_matcher_exec(vm, re, s, q, caps, MAL_REGEXP_FAST_CAPTURE_SLOTS);
        if (ngroups < 0) {
            *out = mal_value_new_undefined();
            return true;
        }
        if (ngroups > MAL_REGEXP_FAST_CAPTURE_SLOTS / 2) return false;
        if (ngroups == 0) {
            if ((re->flag_bits & MAL_REGEXP_JS_STICKY) == 0 || q >= size) break;
            q = (usize) regexp_advance_string_index(s, (i64) q, full_unicode);
            continue;
        }
        if (size > 0 && (usize) caps[0] >= size) break;
        regexp_legacy_publish(state, s, ngroups);
        if (size == 0) goto finish;
        q = (usize) caps[0];
        usize e = (usize) caps[1];
        if (e == p) {
            q = (usize) regexp_advance_string_index(s, (i64) q, full_unicode);
            continue;
        }
        for (int32_t group = 0; group < ngroups; group++) {
            int32_t start = group == 0 ? (int32_t) p : caps[2 * group];
            int32_t end = group == 0 ? (int32_t) q : caps[2 * group + 1];
            MalValue piece = start < 0 ? mal_value_new_undefined() : regexp_substring(vm, s, start, end);
            regexp_split_append(vm, pieces, &array, count++, piece);
            if (count == limit) goto finish;
        }
        p = e;
        q = p;
    } while (q < size);
rest:
    regexp_split_append(vm, pieces, &array, count++, regexp_substring(vm, s, (i32) p, (i32) size));
finish:
    if (array == nullptr) {
        array = mal_array_object_new_from_values(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), pieces, count);
    }
    *out = mal_value_from_array_object(array);
    return true;
}

static MalValue regexp_proto_split(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype[Symbol.split] called on non-object");
        return mal_value_new_undefined();
    }
    MalString *s;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &s)) {
        return mal_value_new_undefined();
    }
    MalValue limit_value = arg_count >= 2 ? args[1] : mal_value_new_undefined();

    // A limit that is not already a Number could run user code mid-algorithm. The forward
    // search of a Unicode pattern steps over whole surrogate pairs from a code point
    // boundary, as the sticky splitter's AdvanceStringIndex does.
    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, this_value, &canonical) &&
        (mal_value_is_undefined(limit_value) || mal_ops_is_number(limit_value))) {
        u32 canonical_limit = mal_value_is_undefined(limit_value)
            ? 0xFFFFFFFFu
            : mal_ops_number_to_uint32(mal_ops_number_as_f64(limit_value));
        MalValue result;
        if (regexp_canonical_split(vm, canonical, s, canonical_limit, &result)) return result;
    }

    // Build the sticky splitter via SpeciesConstructor.
    bool ok;
    MalValue constructor = regexp_species_constructor(vm, this_value, &ok);
    if (!ok) {
        return mal_value_new_undefined();
    }
    MalString *flags;
    if (!regexp_flags_string(vm, this_value, &flags)) {
        return mal_value_new_undefined();
    }
    bool unicode = regexp_flags_has(flags, 'u') || regexp_flags_has(flags, 'v');
    // newFlags = flags + "y" (if not already sticky).
    MalString *new_flags = flags;
    if (!regexp_flags_has(flags, 'y')) {
        usize fl = mal_string_length(flags);
        usize new_length;
        usize bytes;
        if (!mal_checked_size_add(fl, 1, MAL_STRING_MAX_CODE_UNITS, &new_length) ||
            !mal_checked_size_multiply(sizeof(c16), new_length, SIZE_MAX, &bytes)) {
            regexp_throw_string_length(vm);
            return mal_value_new_undefined();
        }
        c16 *buf = malloc(bytes);
        if (buf == nullptr) {
            regexp_throw_string_length(vm);
            return mal_value_new_undefined();
        }
        mal_string_copy_range_to(flags, 0, fl, buf);
        buf[fl] = 'y';
        new_flags = mal_string_new_copy(&vm->heap, buf, new_length);
        free(buf);
    }
    MalValue ctor_args[2] = {this_value, mal_value_from_string(new_flags)};
    MalCompletion splitter_completion = mal_vm_construct_value(vm, constructor, ctor_args, 2);
    if (splitter_completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalValue splitter = splitter_completion.value;

    // limit: ToUint32; 0 -> empty array.
    u32 limit = 0xFFFFFFFFu;
    if (!mal_value_is_undefined(limit_value)) {
        f64 lim;
        if (!mal_vm_to_number(vm, limit_value, &lim)) {
            return mal_value_new_undefined();
        }
        limit = mal_ops_number_to_uint32(lim);
    }

    MalArrayObject *array = mal_intrinsic_new_array(vm, 0);
    u32 array_len = 0;
    if (limit == 0) {
        return mal_value_from_object((MalObject *) array);
    }

    usize size = mal_string_length(s);
    if (size == 0) {
        // If the regexp matches the empty string, no split; else [S].
        bool exec_ok;
        MalValue z = regexp_exec_abstract(vm, splitter, s, false, &exec_ok);
        if (!exec_ok) {
            return mal_value_new_undefined();
        }
        if (!mal_value_is_null(z)) {
            return mal_value_from_object((MalObject *) array);
        }
        mal_array_object_store(array, mal_key_index(0), mal_value_from_string(s));
        return mal_value_from_object((MalObject *) array);
    }

    usize p = 0;
    usize q = p;
    while (q < size) {
        if (!regexp_set_last_index(vm, splitter, (i64) q)) {
            return mal_value_new_undefined();
        }
        bool exec_ok;
        MalValue z = regexp_exec_abstract(vm, splitter, s, false, &exec_ok);
        if (!exec_ok) {
            return mal_value_new_undefined();
        }
        if (mal_value_is_null(z)) {
            q = (usize) regexp_advance_string_index(s, (i64) q, unicode);
            continue;
        }
        i64 e_raw;
        if (!regexp_get_length_prop(vm, splitter, (const byte *) "lastIndex", &e_raw)) {
            return mal_value_new_undefined();
        }
        usize e = (usize) e_raw;
        if (e > size) {
            e = size;
        }
        if (e == p) {
            q = (usize) regexp_advance_string_index(s, (i64) q, unicode);
            continue;
        }
        // Substring S[p, q].
        mal_array_object_store(
            array, mal_key_index(array_len++),
            regexp_substring(vm, s, (i32) p, (i32) q)
        );
        if (array_len == limit) {
            return mal_value_from_object((MalObject *) array);
        }
        // Append captures 1..numberOfCaptures.
        i64 number_of_captures;
        if (!regexp_get_length_prop(vm, z, (const byte *) "length", &number_of_captures)) {
            return mal_value_new_undefined();
        }
        number_of_captures = number_of_captures > 0 ? number_of_captures - 1 : 0;
        for (i64 i = 1; i <= number_of_captures; i++) {
            MalValue capture;
            MalKey capture_key = mal_key_index(i);
            if (!mal_vm_get_property(vm, z, capture_key, &capture)) {
                return mal_value_new_undefined();
            }
            mal_array_object_store(array, mal_key_index(array_len++), capture);
            if (array_len == limit) {
                return mal_value_from_object((MalObject *) array);
            }
        }
        p = e;
        q = p;
    }
    // Final substring S[p, size].
    mal_array_object_store(
        array, mal_key_index(array_len),
        regexp_substring(vm, s, (i32) p, (i32) size)
    );
    return mal_value_from_object((MalObject *) array);
}

// ---------------------------------------------------------------------------
// RegExp.prototype[@@matchAll] + the RegExp String Iterator
// ---------------------------------------------------------------------------

static MalValue regexp_proto_match_all(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.prototype[Symbol.matchAll] called on non-object");
        return mal_value_new_undefined();
    }
    MalString *s;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &s)) {
        return mal_value_new_undefined();
    }

    MalValue matcher;
    bool global;
    bool unicode;
    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, this_value, &canonical)) {
        // The clone's flags may be another string, which names no template.
        if (regexp_matcher(vm, canonical) == nullptr) return mal_value_new_undefined();
        MalString *flags = regexp_canonical_flags_string(vm, canonical);
        MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]);
        MalRegExpObject *clone = mal_regexp_object_new(&vm->heap, prototype);
        regexp_initialize_state(
            vm, clone,
            canonical->matcher_borrowed ? canonical->matcher : mal_regexp_require_engine()->retain(canonical->matcher),
            canonical->matcher_borrowed, canonical->source, flags, canonical->flag_bits);
        clone->group_layout = canonical->group_layout;
        if (clone->group_layout != nullptr && clone->group_layout->count != 0) {
            clone->group_layout->refs++;
            mal_heap_cell_needs_finalizer(&clone->object.header);
        }
        matcher = mal_value_from_regexp_object(clone);
        if (regexp_threw(vm)) {
            return mal_value_new_undefined();
        }
        global = (canonical->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0;
        unicode = (canonical->flag_bits &
            (MAL_REGEXP_JS_UNICODE | MAL_REGEXP_JS_UNICODE_SETS)) != 0;
    } else {
        bool ok;
        MalValue constructor = regexp_species_constructor(vm, this_value, &ok);
        if (!ok) {
            return mal_value_new_undefined();
        }
        MalString *flags;
        if (!regexp_flags_string(vm, this_value, &flags)) {
            return mal_value_new_undefined();
        }
        MalValue ctor_args[2] = {this_value, mal_value_from_string(flags)};
        MalCompletion matcher_completion = mal_vm_construct_value(vm, constructor, ctor_args, 2);
        if (matcher_completion.kind == MAL_COMPLETION_THROW) {
            return mal_value_new_undefined();
        }
        matcher = matcher_completion.value;
        global = regexp_flags_has(flags, 'g');
        unicode = regexp_flags_has(flags, 'u') || regexp_flags_has(flags, 'v');
    }

    i64 last_index;
    if (!regexp_get_last_index(vm, this_value, &last_index)) {
        return mal_value_new_undefined();
    }
    if (!regexp_set_last_index(vm, matcher, last_index)) {
        return mal_value_new_undefined();
    }

    MalObject *iterator_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_STRING_ITERATOR_PROTOTYPE]);
    MalRegExpStringIteratorObject *iterator =
        mal_regexp_string_iterator_object_new(&vm->heap, iterator_prototype, matcher, s, global, unicode);
    return mal_value_from_regexp_string_iterator_object(iterator);
}

static bool regexp_string_iterator_advance(
    MalVm *vm, MalRegExpStringIteratorObject *iterator,
    MalValue *value_out, bool *done_out
) {
    *value_out = mal_value_new_undefined();
    *done_out = false;
    if (iterator->done) {
        *done_out = true;
        return true;
    }

    MalRegExpObject *canonical = nullptr;
    MalValue match;
    if (regexp_canonical_instance(vm, iterator->regexp, &canonical)) {
        match = regexp_builtin_exec(vm, canonical, iterator->regexp, iterator->string,
            REGEXP_BUILTIN_EXEC_RESULT, false, nullptr);
        if (regexp_threw(vm)) return false;
    } else {
        bool ok;
        match = regexp_exec_abstract(vm, iterator->regexp, iterator->string, false, &ok);
        if (!ok) {
            return false;
        }
    }
    if (mal_value_is_null(match)) {
        iterator->done = true;
        *done_out = true;
        return true;
    }
    if (!iterator->global) {
        iterator->done = true;
        *value_out = match;
        return true;
    }

    MalString *match_str;
    if (canonical != nullptr) {
        // The built-in exec has just made this array, with the whole match first.
        match_str = mal_value_to_string(mal_value_to_array_object(match)->elements[0]);
    } else if (!regexp_get_index_string(vm, match, 0, &match_str)) {
        return false;
    }
    if (mal_string_length(match_str) == 0) {
        i64 this_index;
        if (!regexp_get_last_index(vm, iterator->regexp, &this_index)) {
            return false;
        }
        i64 next_index = regexp_advance_string_index(iterator->string, this_index, iterator->unicode);
        if (!regexp_set_last_index(vm, iterator->regexp, next_index)) {
            return false;
        }
    }
    *value_out = match;
    return true;
}

static MalValue regexp_string_iterator_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    if (!mal_value_is_regexp_string_iterator_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "not a RegExp String Iterator");
        return mal_value_new_undefined();
    }
    MalValue value;
    bool done;
    if (!regexp_string_iterator_advance(
            vm, mal_value_to_regexp_string_iterator_object(this_value), &value, &done)) {
        return mal_value_new_undefined();
    }
    return mal_vm_create_iter_result(vm, value, done);
}

int mal_regexp_try_exact_iterator_step(
    MalVm *vm, MalValue iterator, MalValue next_method,
    MalValue *value_out, bool *done_out
) {
    if (!mal_value_is_regexp_string_iterator_object(iterator) ||
        !mal_value_is_native_function_object(next_method)) {
        return 0;
    }
    MalNativeFunctionCallback callback =
        mal_native_function_object_callback(mal_value_to_native_function_object(next_method));
    if (callback != regexp_string_iterator_next) {
        return 0;
    }
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, next_method) != vm->current_realm) {
        return 0;
    }
#endif

    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm,
        &roots, iterator, mal_value_new_undefined(), next_method, nullptr, 0);
    vm->gc_native_frames++;
    bool ok = regexp_string_iterator_advance(
        vm, mal_value_to_regexp_string_iterator_object(iterator), value_out, done_out);
    vm->gc_native_frames--;
    mal_gc_callee_roots_end(vm, &roots);
    return ok ? 1 : -1;
}

static i32 regexp_exact_string_protocol(i32 symbol_slot) {
    switch (symbol_slot) {
        case MAL_INTRINSIC_SYMBOL_MATCH:
            return 0;
        case MAL_INTRINSIC_SYMBOL_MATCH_ALL:
            return 1;
        case MAL_INTRINSIC_SYMBOL_SEARCH:
            return 2;
        case MAL_INTRINSIC_SYMBOL_REPLACE:
            return 3;
        case MAL_INTRINSIC_SYMBOL_SPLIT:
            return 4;
        default:
            return -1;
    }
}

static const MalNativeFunctionCallback regexp_exact_string_protocol_callbacks[] = {
    regexp_proto_match, regexp_proto_match_all, regexp_proto_search, regexp_proto_replace,
    regexp_proto_split,
};

// What a leaf that can't answer returns. Without a method there is somebody else who asks it.
static __attribute__((noinline)) MalValue regexp_leaf_declined(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count
) {
    return method == nullptr ? MAL_VALUE_EMPTY : mal_vm_call_known_native(vm, method, receiver, args, count);
}

#if !MAL_REALMS
static __attribute__((noinline)) MalValue regexp_string_split(
    MalVm *vm, MalRegExpObject *re, MalString *s, MalValue limit
) {
    MalValue pieces;
    return regexp_canonical_split(vm, re, s, mal_value_is_undefined(limit) ? UINT32_MAX
        : mal_ops_number_to_uint32(mal_ops_number_as_f64(limit)), &pieces) ? pieces : MAL_VALUE_EMPTY;
}

/** The most units of which a loop here tells sooner than a call that a global search finds nothing. */
enum { REGEXP_NEAR_UNITS = 8 };

// Whether a short text of a global search has none of the units that a match can begin with.
static inline __attribute__((always_inline)) bool regexp_global_misses_near(MalRegExpObject *re, MalString *s) {
    usize start = 0;
    if (mal_string_length(s) > REGEXP_NEAR_UNITS ||
        !regexp_lacks_start(re, s, mal_string_contiguous_latin1(s), &start)) return false;
    regexp_reset_last_index(re);
    return true;
}

// The same for a longer one. The limit bounds the extra scan on a hit, and a miss then needs no
// room for matches.
static inline bool regexp_global_misses(MalRegExpObject *re, MalString *s) {
    const u8 *units = mal_string_contiguous_latin1(s);
    if (re->matcher == nullptr || units == nullptr || s->length <= REGEXP_NEAR_UNITS || s->length > 64 ||
        !mal_regexp_require_engine()->lacks_prefix_byte(re->matcher, units, s->length)) return false;
    MAL_PERF_COUNT(regexp_exec_calls);
    MAL_PERF_COUNT(regexp_fast_exec_calls);
    MAL_PERF_COUNT(regexp_latin1_exec_calls);
    regexp_reset_last_index(re);
    return true;
}

// `match`, or `replace` and `replaceAll` with an operand. The search of a global RegExp starts
// by setting its lastIndex, whatever that holds.
static __attribute__((noinline)) MalValue regexp_string_global(
    MalVm *vm, MalRegExpObject *re, MalString *s, MalValue operand, bool replaces
) {
    if (regexp_global_misses(re, s)) return replaces ? mal_value_from_string(s) : mal_value_new_null();
    if (!replaces) return regexp_canonical_match_global(vm, re, s);
    return mal_value_is_string(operand) ? regexp_canonical_replace(vm, re, s, mal_value_to_string(operand))
        : regexp_string_replace_function(vm, re, s, operand);
}

static MalValue regexp_leaf_match(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count
) {
    MalRegExpObject *re = mal_value_to_regexp_object(args[0]);
    MalString *s = mal_value_to_string(receiver);
    if (regexp_is_canonical(vm, re)) {
        if ((re->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0)
            return regexp_global_misses_near(re, s) ? mal_value_new_null()
                : regexp_string_global(vm, re, s, mal_value_new_undefined(), false);
        if (regexp_last_index_is_plain(re)) return regexp_plain_exec(vm, re, s);
    }
    MAL_TAIL_RETURN regexp_leaf_declined(vm, method, receiver, args, count);
}

// Keeping what the leaf got over a search takes a frame, which this does for the function that
// finds out after one that it can't answer.
static __attribute__((noinline)) MalValue regexp_leaf_replace_function(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count
) {
    MalRegExpObject *re = mal_value_to_regexp_object(args[0]);
    MalString *s = mal_value_to_string(receiver);
    if ((re->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0 && regexp_global_misses(re, s)) return receiver;
    MalValue result = regexp_string_replace_function(vm, re, s, args[1]);
    return result != MAL_VALUE_EMPTY ? result : regexp_leaf_declined(vm, method, receiver, args, count);
}

static inline __attribute__((always_inline)) MalValue regexp_leaf_replacing(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count, bool all
) {
    MalRegExpObject *re = mal_value_to_regexp_object(args[0]);
    MalString *s = mal_value_to_string(receiver);
    if (count < 2 || !regexp_is_canonical(vm, re)) goto whole;
    bool text = mal_value_is_string(args[1]);
    if (!text && !mal_value_is_callable(args[1])) goto whole;
    if ((re->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0) {
        if (regexp_global_misses_near(re, s)) return receiver;
        if (text) return regexp_string_global(vm, re, s, args[1], true);
    } else {
        if (all || !regexp_last_index_is_plain(re)) goto whole;
        const u8 *units = mal_string_contiguous_latin1(s);
        usize start = regexp_plain_start(re);
        if (regexp_lacks_start(re, s, units, &start)) {
            regexp_plain_miss(re);
            return receiver;
        }
        if (text) return regexp_plain_replace_from(vm, re, s, mal_value_to_string(args[1]), units, start);
    }
    return regexp_leaf_replace_function(vm, method, receiver, args, count);
whole:
    return regexp_leaf_declined(vm, method, receiver, args, count);
}

static MalValue regexp_leaf_replace(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count
) {
    return regexp_leaf_replacing(vm, method, receiver, args, count, false);
}

static MalValue regexp_leaf_replace_all(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count
) {
    return regexp_leaf_replacing(vm, method, receiver, args, count, true);
}

static MalValue regexp_leaf_search(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count
) {
    MalRegExpObject *re = mal_value_to_regexp_object(args[0]);
    MalString *s = mal_value_to_string(receiver);
    if (!regexp_is_canonical(vm, re) || !mal_ops_is_number(*regexp_last_index_slot(re)))
        MAL_TAIL_RETURN regexp_leaf_declined(vm, method, receiver, args, count);
    usize start = 0;
    return regexp_lacks_start(re, s, mal_string_contiguous_latin1(s), &start) ? mal_value_from_i32(-1)
        : regexp_canonical_search(vm, re, s);
}

static MalValue regexp_leaf_split(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count
) {
    MalRegExpObject *re = mal_value_to_regexp_object(args[0]);
    MalValue limit = count > 1 ? args[1] : mal_value_new_undefined();
    if (regexp_is_canonical(vm, re) && (mal_value_is_undefined(limit) || mal_ops_is_number(limit))) {
        MalValue result = regexp_string_split(vm, re, mal_value_to_string(receiver), limit);
        if (result != MAL_VALUE_EMPTY) return result;
    }
    return regexp_leaf_declined(vm, method, receiver, args, count);
}
#else
// The method's function can be of another realm than the current one.
#define regexp_leaf_match regexp_leaf_declined
#define regexp_leaf_replace regexp_leaf_declined
#define regexp_leaf_replace_all regexp_leaf_declined
#define regexp_leaf_search regexp_leaf_declined
#define regexp_leaf_split regexp_leaf_declined
#endif

const MalRegExpStringLeaf mal_regexp_string_leaves[MAL_REGEXP_STRING_METHODS] = {
    [MAL_REGEXP_STRING_MATCH] = regexp_leaf_match,
    [MAL_REGEXP_STRING_REPLACE] = regexp_leaf_replace,
    [MAL_REGEXP_STRING_REPLACE_ALL] = regexp_leaf_replace_all,
    [MAL_REGEXP_STRING_SEARCH] = regexp_leaf_search,
    [MAL_REGEXP_STRING_SPLIT] = regexp_leaf_split,
};

bool mal_regexp_try_exact_string_dispatch(
    MalVm *vm, MalValue regexp, i32 symbol_slot, MalValue string,
    const MalValue *extra, i32 extra_count, MalValue *out
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW ||
        !mal_value_is_regexp_object(regexp) || extra_count < 0 || extra_count > 2) {
        return false;
    }

    i32 protocol = regexp_exact_string_protocol(symbol_slot);
    if (protocol < 0) return false;
    MalNativeFunctionCallback callback = regexp_exact_string_protocol_callbacks[protocol];
    MalObject *object = (MalObject *) mal_value_to_regexp_object(regexp);
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]);
    // A canonical instance owns no symbol-keyed method, and while the watched
    // prototype is untouched the method read from it last time is still its own.
    MalValue method = vm->regexp_protocol_methods[protocol].method;
#if MAL_REALMS
    // A collected realm's prototype could share an address with a live one.
    bool cached = false;
#else
    MalRegExpObject *canonical;
    bool cached = vm->regexp_protocol_methods[protocol].prototype == prototype &&
        regexp_canonical_instance(vm, regexp, &canonical);
    if (cached && mal_value_is_string(string) && symbol_slot != MAL_INTRINSIC_SYMBOL_MATCH_ALL &&
        (symbol_slot != MAL_INTRINSIC_SYMBOL_REPLACE ||
            (extra_count != 0 && (mal_value_is_string(extra[0]) || mal_value_is_callable(extra[0]))))) {
        MalRegExpStringMethod answered = symbol_slot == MAL_INTRINSIC_SYMBOL_MATCH ? MAL_REGEXP_STRING_MATCH
            : symbol_slot == MAL_INTRINSIC_SYMBOL_SEARCH ? MAL_REGEXP_STRING_SEARCH
            : symbol_slot == MAL_INTRINSIC_SYMBOL_REPLACE ? MAL_REGEXP_STRING_REPLACE : MAL_REGEXP_STRING_SPLIT;
        const MalValue given[] = {regexp, extra_count > 0 ? extra[0] : mal_value_new_undefined()};
        MalValue answer = mal_regexp_string_leaves[answered](vm, nullptr, string, given, 1 + (extra_count > 0));
        if (answer != MAL_VALUE_EMPTY) {
            *out = answer;
            return true;
        }
    }
#endif
    if (!cached) {
        if (mal_object_get_prototype(object) != prototype) {
            return false;
        }
        MalKey key = mal_intrinsic_symbol_key(vm, (MalIntrinsic) symbol_slot);
        if (mal_object_get_own(object, key).present) {
            return false;
        }
        MalPropertyLookup lookup = mal_object_get_own(prototype, key);
        if (!lookup.present || (lookup.desc.flags & MAL_PROPERTY_ACCESSOR) != 0 ||
            !mal_value_is_native_function_object(lookup.desc.value) ||
            mal_native_function_object_callback(
                mal_value_to_native_function_object(lookup.desc.value)) != callback) {
            return false;
        }
#if MAL_REALMS
        if (mal_vm_callee_realm(vm, lookup.desc.value) != vm->current_realm) {
            return false;
        }
#endif
        method = lookup.desc.value;
        if (!MAL_REALMS && mal_vm_watched_methods_intact(vm)) {
            vm->regexp_protocol_methods[protocol].prototype = prototype;
            vm->regexp_protocol_methods[protocol].method = method;
        }
    }

    MalValue args[3];
    args[0] = string;
    for (i32 i = 0; i < extra_count; i++) {
        args[i + 1] = extra[i];
    }
    i32 arg_count = extra_count + 1;

    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm,
        &roots, regexp, mal_value_new_undefined(), method, args, arg_count);
    vm->gc_native_frames++;
    MalValue result = callback(
        vm, regexp, args, arg_count, mal_value_new_undefined(), method);
    vm->gc_native_frames--;
    mal_gc_callee_roots_end(vm, &roots);
    *out = vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_value_new_undefined()
        : result;
    return true;
}

// The number of a capture that is no more than digits and fits an int32, or -1.
static inline i32 regexp_captured_digits(const u8 *units, usize length) {
    if (length - 1 >= 9) return -1;
    i32 number = 0;
    for (usize i = 0; i < length; i++) {
        u32 digit = (u32) units[i] - '0';
        if (digit > 9) return -1;
        number = number * 10 + (i32) digit;
    }
    return number;
}

static __attribute__((noinline)) MalValue regexp_project_from(
    MalVm *vm, MalRegExpObject *re, MalString *string, const u8 *units, usize start,
    const MalString *table, MalValue *fields, u64 *gives_array
) {
    const i32 *caps;
    i32 groups = regexp_plain_run(vm, re, string, units, start, &caps, regexp_moves_last_index(re));
    if (groups <= 0) return groups < 0 ? MAL_VALUE_UNDEFINED : MAL_VALUE_NULL;
    const u8 *recipe = mal_string_flat_segment(table).latin1_units;
    usize count = mal_string_length(table);
    bool truth_only = recipe[1] == '-';
    if (groups > MAL_REGEXP_FAST_CAPTURE_SLOTS / 2) {
        MalValue result = regexp_builtin_exec_result(vm, re, string,
            truth_only ? REGEXP_BUILTIN_EXEC_MATCH_ONLY : REGEXP_BUILTIN_EXEC_RESULT, caps, groups, nullptr);
        if (mal_value_is_array_object(result)) *gives_array = 1;
        return result;
    }
    if (truth_only) return MAL_VALUE_TRUE;
    if (recipe[0] != 'm' || recipe[1] - '@' > groups) {
        // The match already settled lastIndex and the legacy statics. An inherited
        // indexed read must see the ordinary result, built from these same pairs, and so do
        // the reads of a call that only turned out to be one of `match`.
        *gives_array = 1;
        return regexp_new_result(vm, re, string, caps, groups);
    }
    MalStringSegment text = mal_string_flat_segment(string);
    for (usize i = 2; i < count; i++) {
        u8 field = recipe[i];
        if (field < 'A') {
            fields[i - 2] = field == '!' ? mal_value_from_i32(caps[0])
                : field == '?' ? mal_value_from_i32(groups) : mal_value_from_string(string);
            continue;
        }
        const i32 *pair = caps + 2 * ((field - 'A') & 31);
        if (pair[0] < 0) {
            fields[i - 2] = MAL_VALUE_UNDEFINED;
            continue;
        }
        // Only the number of these counts, and any other text converts to it later.
        i32 number = field >= 'A' + 32 && text.latin1
            ? regexp_captured_digits(text.latin1_units + pair[0], (usize) (pair[1] - pair[0])) : -1;
        fields[i - 2] = number >= 0 ? mal_value_from_i32(number)
            : regexp_substring(vm, string, pair[0], pair[1]);
    }
    return MAL_VALUE_EMPTY;
}

__attribute__((always_inline)) MalValue mal_regexp_project_string_match(
    MalVm *vm, const MalValue *args, MalValue *fields, void *site, u64 *gives_array, MalRegExpProjectedCall other
) {
    MalRegExpObject *re;
    if (!mal_value_is_string(args[1]) || !regexp_canonical_instance(vm, args[2], &re) ||
        (re->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0 || !regexp_last_index_is_plain(re) ||
        !regexp_is_own_builtin(vm, args[0], mal_builtin_string_match_callback))
        return other(vm, args, fields, site);
    MalString *string = mal_value_to_string(args[1]);
    const u8 *units = mal_string_contiguous_latin1(string);
    usize start = regexp_plain_start(re);
    if (regexp_lacks_start(re, string, units, &start)) {
        regexp_plain_miss(re);
        return MAL_VALUE_NULL;
    }
    return regexp_project_from(vm, re, string, units, start, mal_value_to_string(args[3]), fields, gives_array);
}

bool mal_regexp_try_canonical_match_all(
    MalVm *vm, MalValue regexp, MalValue string, MalValue *out
) {
    MalRegExpObject *canonical;
    if (vm->completion.kind == MAL_COMPLETION_THROW ||
        !regexp_canonical_instance(vm, regexp, &canonical)) {
        return false;
    }
    if ((canonical->flag_bits & MAL_REGEXP_JS_GLOBAL) == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "matchAll must be called with a global RegExp");
        *out = mal_value_new_undefined();
        return true;
    }
    return mal_regexp_try_exact_string_dispatch(
        vm, regexp, MAL_INTRINSIC_SYMBOL_MATCH_ALL, string, nullptr, 0, out);
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

static void regexp_define_getter(MalVm *vm, MalObject *prototype, const byte *name, const byte *display_name, MalNativeFunctionCallback callback) {
    mal_intrinsic_define_getter(
        vm, prototype, name, display_name, callback, MAL_PROPERTY_CONFIGURABLE);
}

// Define a symbol-keyed method with an explicit arity (its `length`), unlike
// mal_intrinsic_define_symbol_method which always uses arity 0.
static void regexp_define_symbol_method_n(MalVm *vm, MalObject *object, MalIntrinsic symbol_slot, const byte *display_name, i32 arity, MalNativeFunctionCallback callback) {
    MalNativeFunctionObject *function = mal_native_function_object_new_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, display_name), arity, callback
    );
    MalPropertyDesc desc = mal_intrinsic_data_desc(
        mal_value_from_native_function_object(function), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(object, mal_intrinsic_symbol_key(vm, symbol_slot), &desc);
}

// ---------------------------------------------------------------------------
// RegExp.escape (EncodeForRegExpEscape)
// ---------------------------------------------------------------------------

static bool regexp_escape_hex(MalVm *vm, RegexpBuilder *b, u32 c) {
    static const char *hex = "0123456789abcdef";
    if (c <= 0xFF) {
        c16 units[4] = {'\\', 'x', (c16) hex[(c >> 4) & 0xF], (c16) hex[c & 0xF]};
        return regexp_builder_append_units(vm, b, units, 4);
    } else {
        c16 units[6] = {'\\', 'u', (c16) hex[(c >> 12) & 0xF], (c16) hex[(c >> 8) & 0xF], (c16) hex[(c >> 4) & 0xF], (c16) hex[c & 0xF]};
        return regexp_builder_append_units(vm, b, units, 6);
    }
}

static bool regexp_is_syntax_char(c16 c) {
    switch (c) {
        case '^': case '$': case '\\': case '.': case '*': case '+':
        case '?': case '(': case ')': case '[': case ']': case '{':
        case '}': case '|':
            return true;
        default:
            return false;
    }
}

static bool regexp_is_punctuator_or_space(c16 c) {
    switch (c) {
        // otherPunctuators: ,-=<>#&!%:;@~'`"
        case ',': case '-': case '=': case '<': case '>': case '#': case '&':
        case '!': case '%': case ':': case ';': case '@': case '~': case '\'':
        case '`': case '"':
            return true;
        default:
            // 0x09-0x0D are handled by their short control escapes first.
            return mal_ecma_is_string_whitespace(c);
    }
}

static MalValue regexp_escape(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalValue s_value = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(s_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp.escape requires a string argument");
        return mal_value_new_undefined();
    }
    MalString *s = mal_value_to_string(s_value);
    usize n = mal_string_length(s);
    RegexpBuilder builder = {0};
    mal_text_buffer_hint_capacity(&builder, n);
    usize plain_start = 0;
    for (usize i = 0; i < n; i++) {
        c16 c = mal_string_code_unit_at(s, i);
        // The first code point, if an ASCII alphanumeric, is hex-escaped so the
        // result can't combine with a preceding character into an identifier.
        if (i == 0 && mal_ascii_is_alphanumeric(c)) {
            if (!regexp_escape_hex(vm, &builder, c)) {
                mal_text_buffer_dispose(&builder);
                return mal_value_new_undefined();
            }
            plain_start = 1;
            continue;
        }
        // EncodeForRegExpEscape works on code points: a surrogate pair passes
        // through whole, while an unpaired surrogate is written as \uXXXX.
        if (mal_utf16_is_lead_surrogate(c) && i + 1 < n &&
            mal_utf16_is_trail_surrogate(mal_string_code_unit_at(s, i + 1))) {
            i++;
            continue;
        }
        bool escaped = mal_utf16_is_surrogate(c) || regexp_is_syntax_char(c) || c == '/' ||
            (c >= 0x09 && c <= 0x0D) || regexp_is_punctuator_or_space(c);
        if (!escaped) continue;
        if (!regexp_builder_append_range(vm, &builder, s, plain_start, i - plain_start)) goto fail;
        plain_start = i + 1;
        if (regexp_is_syntax_char(c) || c == '/') {
            c16 units[2] = {'\\', c};
            if (!regexp_builder_append_units(vm, &builder, units, 2)) goto fail;
        } else if (c == 0x09 || c == 0x0A || c == 0x0B || c == 0x0C || c == 0x0D) {
            char letter = c == 0x09 ? 't' : c == 0x0A ? 'n' : c == 0x0B ? 'v' : c == 0x0C ? 'f' : 'r';
            c16 units[2] = {'\\', (c16) letter};
            if (!regexp_builder_append_units(vm, &builder, units, 2)) goto fail;
        } else {
            if (!regexp_escape_hex(vm, &builder, c)) goto fail;
        }
    }
    if (!regexp_builder_append_range(vm, &builder, s, plain_start, n - plain_start)) goto fail;
    return regexp_builder_finish(vm, &builder);

fail:
    mal_text_buffer_dispose(&builder);
    return mal_value_new_undefined();
}

static bool regexp_legacy_require_constructor(MalVm *vm, MalValue receiver) {
    if (receiver == vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR]) {
        return true;
    }
    mal_vm_throw_error(
        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Legacy RegExp accessor called on incompatible receiver");
    return false;
}

static RegexpLegacyField regexp_legacy_accessor_field(MalValue callee) {
    MalValue slot = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    return (RegexpLegacyField) mal_value_to_i32(slot);
}

static MalValue regexp_legacy_getter(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    if (!regexp_legacy_require_constructor(vm, this_value)) {
        return mal_value_new_undefined();
    }
    return regexp_legacy_read(vm, regexp_legacy_accessor_field(callee));
}

static MalValue regexp_legacy_input_setter(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) new_target;
    (void) callee;
    if (!regexp_legacy_require_constructor(vm, this_value)) {
        return mal_value_new_undefined();
    }
    MalString *input;
    if (!mal_vm_to_string(
            vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &input)) {
        return mal_value_new_undefined();
    }
    regexp_legacy_replace(
        regexp_legacy_state(vm), REGEXP_LEGACY_SLOT_INPUT, mal_value_from_string(input));
    return mal_value_new_undefined();
}

static void regexp_define_legacy_accessor(
    MalVm *vm, MalObject *constructor, const byte *name,
    const byte *getter_name, const byte *setter_name,
    RegexpLegacyField field, bool writable
) {
    MalValue slot = mal_value_from_i32((i32) field);
    MalValue accessors[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, accessors, countof(accessors));
    MalObject *function_prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    accessors[0] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap, function_prototype, mal_intrinsic_ascii(vm, getter_name),
            0, regexp_legacy_getter, &slot, 1));
    if (writable) {
        accessors[1] = mal_value_from_native_function_object(
            mal_native_function_object_new_arity(
                &vm->heap, function_prototype, mal_intrinsic_ascii(vm, setter_name),
                1, regexp_legacy_input_setter));
    }
    MalPropertyDesc desc = mal_intrinsic_accessor_desc(
        accessors[0], accessors[1],
        MAL_PROPERTY_CONFIGURABLE |
            (writable ? MAL_PROPERTY_LOCKED_SETTER : MAL_PROPERTY_NONE));
    mal_object_define_own(
        constructor, mal_intrinsic_string_key(vm, name), &desc);
    mal_gc_unroot(&root);
}

#define MAL_REGEXP_MEMBERS_1(X) \
    X(regexp_members_1_escape, "escape", 1, regexp_escape)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(regexp_members_1, MAL_REGEXP_MEMBERS_1)
#undef MAL_REGEXP_MEMBERS_1

#define MAL_REGEXP_MEMBERS_2(X) \
    X(regexp_members_2_compile, "compile", 2, regexp_proto_compile) \
    X(regexp_members_2_exec, "exec", 1, regexp_proto_exec) \
    X(regexp_members_2_test, "test", 1, regexp_proto_test, regexp_direct_test) \
    X(regexp_members_2_toString, "toString", 0, regexp_proto_to_string)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(regexp_members_2, MAL_REGEXP_MEMBERS_2)
#undef MAL_REGEXP_MEMBERS_2

#define MAL_REGEXP_MEMBERS_3(X) \
    X(regexp_members_3_next, "next", 0, regexp_string_iterator_next)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(regexp_members_3, MAL_REGEXP_MEMBERS_3)
#undef MAL_REGEXP_MEMBERS_3

void mal_builtin_regexp_install(MalVm *vm) {
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);

    // RegExp.prototype is an ordinary object (NOT a RegExp), so its methods/
    // accessors throw (or special-case) on the bare prototype receiver.
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) "RegExp"), 2, regexp_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE] = mal_value_from_object(prototype);

    RegexpLegacyState *legacy_state = mal_heap_alloc(
        &vm->heap, sizeof(*legacy_state), MAL_HEAP_ARRAY_OBJECT);
    mal_array_object_init(&vm->heap, &legacy_state->array,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]));
    legacy_state->array.inline_capacity = REGEXP_LEGACY_REFERENCES;
    if (!mal_array_object_fresh_dense_reserve_exact(&legacy_state->array, REGEXP_LEGACY_REFERENCES)) {
        abort();
    }
    mal_array_object_fresh_dense_append_reserved(&legacy_state->array, mal_value_new_undefined());
    mal_array_object_fresh_dense_append_reserved(
        &legacy_state->array, mal_value_from_string(mal_intrinsic_ascii(vm, "")));
    legacy_state->groups = 1;
    legacy_state->cached_collections = 0;
    legacy_state->next_collection = 0;
    vm->intrinsics[MAL_INTRINSIC_REGEXP_LEGACY_STATE] = mal_value_from_array_object(&legacy_state->array);
    mal_intrinsic_define_data(vm, constructor_object, (const byte *) "prototype", vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor", vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    mal_intrinsic_define_species(vm, constructor_object);
    mal_builtin_members_define(vm, constructor_object, MAL_BUILTIN_MEMBER_regexp_members_1);

    regexp_define_legacy_accessor(vm, constructor_object, "input", "get input", "set input", REGEXP_LEGACY_INPUT, true);
    regexp_define_legacy_accessor(vm, constructor_object, "$_", "get $_", "set $_", REGEXP_LEGACY_INPUT, true);
    regexp_define_legacy_accessor(vm, constructor_object, "lastMatch", "get lastMatch", nullptr, REGEXP_LEGACY_LAST_MATCH, false);
    regexp_define_legacy_accessor(vm, constructor_object, "$&", "get $&", nullptr, REGEXP_LEGACY_LAST_MATCH, false);
    regexp_define_legacy_accessor(vm, constructor_object, "lastParen", "get lastParen", nullptr, REGEXP_LEGACY_LAST_PAREN, false);
    regexp_define_legacy_accessor(vm, constructor_object, "$+", "get $+", nullptr, REGEXP_LEGACY_LAST_PAREN, false);
    regexp_define_legacy_accessor(vm, constructor_object, "leftContext", "get leftContext", nullptr, REGEXP_LEGACY_LEFT_CONTEXT, false);
    regexp_define_legacy_accessor(vm, constructor_object, "$`", "get $`", nullptr, REGEXP_LEGACY_LEFT_CONTEXT, false);
    regexp_define_legacy_accessor(vm, constructor_object, "rightContext", "get rightContext", nullptr, REGEXP_LEGACY_RIGHT_CONTEXT, false);
    regexp_define_legacy_accessor(vm, constructor_object, "$'", "get $'", nullptr, REGEXP_LEGACY_RIGHT_CONTEXT, false);
    static const byte *paren_names[] = {"$1", "$2", "$3", "$4", "$5", "$6", "$7", "$8", "$9"};
    static const byte *paren_getter_names[] = {"get $1", "get $2", "get $3", "get $4", "get $5", "get $6", "get $7", "get $8", "get $9"};
    for (i32 index = 0; index < REGEXP_LEGACY_PAREN_COUNT; index++) {
        regexp_define_legacy_accessor(
            vm, constructor_object, paren_names[index], paren_getter_names[index],
            nullptr, (RegexpLegacyField) (REGEXP_LEGACY_PAREN_1 + index),
            false);
    }

    mal_builtin_members_define(vm, prototype, MAL_BUILTIN_MEMBER_regexp_members_2);

    regexp_define_symbol_method_n(vm, prototype, MAL_INTRINSIC_SYMBOL_MATCH, (const byte *) "[Symbol.match]", 1, regexp_proto_match);
    regexp_define_symbol_method_n(vm, prototype, MAL_INTRINSIC_SYMBOL_MATCH_ALL, (const byte *) "[Symbol.matchAll]", 1, regexp_proto_match_all);
    regexp_define_symbol_method_n(vm, prototype, MAL_INTRINSIC_SYMBOL_SEARCH, (const byte *) "[Symbol.search]", 1, regexp_proto_search);
    regexp_define_symbol_method_n(vm, prototype, MAL_INTRINSIC_SYMBOL_REPLACE, (const byte *) "[Symbol.replace]", 2, regexp_proto_replace);
    regexp_define_symbol_method_n(vm, prototype, MAL_INTRINSIC_SYMBOL_SPLIT, (const byte *) "[Symbol.split]", 2, regexp_proto_split);

    // %RegExpStringIteratorPrototype% inherits from %IteratorPrototype%.
    MalObject *iterator_prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_REGEXP_STRING_ITERATOR_PROTOTYPE] = mal_value_from_object(iterator_prototype);
    mal_builtin_members_define(vm, iterator_prototype, MAL_BUILTIN_MEMBER_regexp_members_3);
    MalPropertyDesc tag_desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "RegExp String Iterator")), MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(iterator_prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag_desc);

    regexp_define_getter(vm, prototype, (const byte *) "source", (const byte *) "get source", regexp_proto_get_source);
    regexp_define_getter(vm, prototype, (const byte *) "flags", (const byte *) "get flags", regexp_proto_get_flags);
    regexp_define_getter(vm, prototype, (const byte *) "global", (const byte *) "get global", regexp_proto_get_global);
    regexp_define_getter(vm, prototype, (const byte *) "ignoreCase", (const byte *) "get ignoreCase", regexp_proto_get_ignore_case);
    regexp_define_getter(vm, prototype, (const byte *) "multiline", (const byte *) "get multiline", regexp_proto_get_multiline);
    regexp_define_getter(vm, prototype, (const byte *) "dotAll", (const byte *) "get dotAll", regexp_proto_get_dot_all);
    regexp_define_getter(vm, prototype, (const byte *) "unicode", (const byte *) "get unicode", regexp_proto_get_unicode);
    regexp_define_getter(vm, prototype, (const byte *) "unicodeSets", (const byte *) "get unicodeSets", regexp_proto_get_unicode_sets);
    regexp_define_getter(vm, prototype, (const byte *) "sticky", (const byte *) "get sticky", regexp_proto_get_sticky);
    regexp_define_getter(vm, prototype, (const byte *) "hasIndices", (const byte *) "get hasIndices", regexp_proto_get_has_indices);
}
