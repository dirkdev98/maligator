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
typedef struct RegexpLegacyState {
    MalArrayObject array;
    MalValue references[REGEXP_LEGACY_REFERENCES];
    i32 groups;
    i32 last_paren[2];
    u32 active;
    i32 pairs[2][MAL_REGEXP_FAST_CAPTURE_SLOTS];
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

static inline __attribute__((always_inline)) void regexp_legacy_record(
    MalVm *vm, MalString *subject, const int32_t *captures, int32_t group_count
) {
    RegexpLegacyState *state = regexp_legacy_state(vm);
    if (__builtin_expect(state->references[REGEXP_LEGACY_SLOT_INPUT] != mal_value_new_undefined(), 0)) {
        regexp_legacy_replace(state, REGEXP_LEGACY_SLOT_INPUT, mal_value_new_undefined());
    }
    MalValue subject_value = mal_value_from_string(subject);
    if (state->references[REGEXP_LEGACY_SLOT_SUBJECT] != subject_value) {
        regexp_legacy_replace(state, REGEXP_LEGACY_SLOT_SUBJECT, subject_value);
    }
    i32 *next = regexp_match_scratch(state);
    if (captures != next) {
        i32 count = group_count < REGEXP_LEGACY_PAREN_COUNT + 1
            ? group_count : REGEXP_LEGACY_PAREN_COUNT + 1;
        memcpy(next, captures, 2 * (usize) count * sizeof(*next));
    }
    if (group_count > REGEXP_LEGACY_PAREN_COUNT + 1) {
        memcpy(state->last_paren,
               captures + 2 * (usize) (group_count - 1), 2 * sizeof(*next));
    }
    state->groups = group_count;
    state->active ^= 1u;
}

static __attribute__((noinline)) void regexp_legacy_update(
    MalVm *vm, MalString *subject, const int32_t *captures, int32_t group_count
) {
    regexp_legacy_record(vm, subject, captures, group_count);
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
        const i32 *range = group > REGEXP_LEGACY_PAREN_COUNT ? state->last_paren : pairs + 2 * group;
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

// Exact type + layout reject subclasses, proxies, own overrides, descriptor
// changes, and deleted/re-added symbol/index properties. The monotonic protector
// proves the current realm's RegExp prototype and constructor are still built-ins.
// Every RegExp starts with the instance shape, so the VM holds it whenever a receiver
// can; reading the field keeps the check free of calls and frames.
static bool regexp_canonical_instance(
    MalVm *vm, MalValue value, MalRegExpObject **out
) {
    if (!mal_vm_watched_methods_intact(vm) || !mal_value_is_regexp_object(value)) {
        return false;
    }
    MalRegExpObject *re = mal_value_to_regexp_object(value);
    MalObject *object = (MalObject *) re;
    if (mal_object_get_prototype(object) !=
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]) ||
        object->shape != vm->regexp_instance_shape || mal_object_overflow(object) != nullptr ||
        !mal_object_is_extensible(object)) {
        return false;
    }
    *out = re;
    return true;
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
// unescaped "/" outside a character class and the four line terminators.
static MalValue regexp_escape_pattern(MalVm *vm, MalString *src, bool unicode_sets) {
    usize n = mal_string_length(src);
    if (n == 0) {
        return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "(?:)"));
    }
    usize capacity = 0;
    usize bytes;
    bool prev_backslash = false;
    usize class_depth = 0;
    for (usize i = 0; i < n; i++) {
        c16 c = mal_string_code_unit_at(src, i);
        if (!prev_backslash) {
            if (c == '[' && (class_depth == 0 || unicode_sets)) class_depth++;
            else if (c == ']' && class_depth > 0) class_depth--;
        }
        usize extra = (c == 0x2028 || c == 0x2029) ? 6 :
            (c == '\n' || c == '\r' || (c == '/' && !prev_backslash && class_depth == 0)) ? 2 : 1;
        if (!mal_checked_size_add(capacity, extra, MAL_STRING_MAX_CODE_UNITS, &capacity)) {
            regexp_throw_string_length(vm);
            return mal_value_new_undefined();
        }
        prev_backslash = (c == '\\') && !prev_backslash;
    }
    // The overwhelmingly common source contains no literal delimiter or line
    // terminator that EscapeRegExpPattern must rewrite. Primitive strings are
    // immutable, so the retained [[OriginalSource]] is already the exact result.
    if (capacity == n) {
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
        if (c == '\n') {
            buf[out++] = '\\';
            buf[out++] = 'n';
        } else if (c == '\r') {
            buf[out++] = '\\';
            buf[out++] = 'r';
        } else if (c == 0x2028 || c == 0x2029) {
            const char *hex = "0123456789abcdef";
            buf[out++] = '\\';
            buf[out++] = 'u';
            buf[out++] = '2';
            buf[out++] = '0';
            buf[out++] = (c16) hex[(c >> 4) & 0xF];
            buf[out++] = (c16) hex[c & 0xF];
        } else if (c == '/' && !prev_backslash && class_depth == 0) {
            buf[out++] = '\\';
            buf[out++] = '/';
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
    re->flags = flags_str;
    re->flag_bits = bits;
    // lastIndex is a { writable, !enumerable, !configurable } own data property,
    // stored in the object's own cell so a RegExp needs no separate field array.
    MalObject *object = (MalObject *) re;
    assert(object->shape->inline_count == 0 && mal_object_fields(object) == nullptr);
    re->last_index_field = mal_value_from_i32(0);
    mal_object_set_fields_pointer(object, &re->last_index_field);
    object->slot_capacity = 1;
    object->shape = regexp_instance_shape(vm);
}

#define REGEXP_TEMPLATE_LIMIT 4096
enum {
    REGEXP_COMPUTED_TEMPLATE_LIMIT = 32,
    REGEXP_COMPUTED_TEMPLATE_MISS_INDEX_BITS = 6,
    REGEXP_COMPUTED_TEMPLATE_MAX_PATTERN = 256,
    REGEXP_COMPUTED_TEMPLATE_MAX_FLAGS = 7,
};

/**
 * The Latin-1 code units that can begin a match of a pattern anchored by `^` without
 * the m flag, as one bit per unit. Such a match starts only at index 0, so a subject
 * whose first unit is absent here cannot match.
 */
typedef struct MalRegExpFirstUnits {
    u64 bits[4];
} MalRegExpFirstUnits;

typedef struct RegexpTemplate {
    const MalString *pattern;
    const MalString *flags;
    void *matcher;
    MalRegExpFirstUnits *first_units;
    u32 bits;
} RegexpTemplate;

typedef struct RegexpComputedTemplate {
    c16 *units;
    void *matcher;
    u64 hash;
    u32 pattern_length;
    u32 flags_length;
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
        free(templates->entries[i].first_units);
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

static u64 regexp_computed_template_hash(const MalString *pattern, const MalString *flags) {
    return (mal_string_hash(pattern) ^ (mal_string_hash(flags) << 1)) * UINT64_C(0x9e3779b97f4a7c15);
}

static bool regexp_computed_template_units_equal(MalString *string, const c16 *units) {
    for (usize i = 0; i < mal_string_length(string); i++) {
        if (mal_string_code_unit_at(string, i) != units[i]) return false;
    }
    return true;
}

static RegexpComputedTemplate *regexp_computed_template_slot(
    MalVm *vm, MalString *pattern, MalString *flags
) {
    usize pattern_length = mal_string_length(pattern);
    usize flags_length = mal_string_length(flags);
    if (pattern_length > REGEXP_COMPUTED_TEMPLATE_MAX_PATTERN ||
        flags_length > REGEXP_COMPUTED_TEMPLATE_MAX_FLAGS) return nullptr;
    struct MalRegExpTemplates *templates = regexp_templates_get(vm);
    if (templates == nullptr) return nullptr;
    if (templates->computed == nullptr) {
        templates->computed = calloc(1, sizeof(*templates->computed));
        if (templates->computed == nullptr) return nullptr;
    }
    RegexpComputedTemplates *computed = templates->computed;
    u64 hash = regexp_computed_template_hash(pattern, flags);
    usize mask = countof(computed->entries) - 1;
    usize index = (hash >> 32) & mask;
    for (;;) {
        RegexpComputedTemplate *entry = &computed->entries[index];
        if (entry->units == nullptr) {
            if (computed->count >= REGEXP_COMPUTED_TEMPLATE_LIMIT) return nullptr;
            // Require recent reuse before reserving a slot for the VM's lifetime.
            usize miss_index = hash >> (64 - REGEXP_COMPUTED_TEMPLATE_MISS_INDEX_BITS);
            u64 miss_bit = UINT64_C(1) << miss_index;
            if (computed->recent_miss_hashes[miss_index] == hash &&
                (computed->recent_miss_bits & miss_bit) != 0) return entry;
            computed->recent_miss_hashes[miss_index] = hash;
            computed->recent_miss_bits |= miss_bit;
            return nullptr;
        }
        if (entry->hash == hash &&
            entry->pattern_length == pattern_length && entry->flags_length == flags_length &&
            regexp_computed_template_units_equal(pattern, entry->units) &&
            regexp_computed_template_units_equal(flags, entry->units + pattern_length)) {
            return entry;
        }
        index = (index + 1) & mask;
    }
}

static bool regexp_computed_template_fill(
    MalVm *vm, RegexpComputedTemplate *entry, MalString *pattern, MalString *flags,
    void *matcher, u32 bits
) {
    usize pattern_length = mal_string_length(pattern);
    usize flags_length = mal_string_length(flags);
    // Own only the key units. The original strings may be collected while other
    // RegExps still borrow the matcher, so entries stay until VM teardown.
    c16 *units = malloc(sizeof(*units) * (pattern_length + flags_length + 1));
    if (units == nullptr) return false;
    mal_string_copy_range_to(pattern, 0, pattern_length, units);
    mal_string_copy_range_to(flags, 0, flags_length, units + pattern_length);
    *entry = (RegexpComputedTemplate) {
        .units = units,
        .matcher = matcher,
        .hash = regexp_computed_template_hash(pattern, flags),
        .pattern_length = (u32) pattern_length,
        .flags_length = (u32) flags_length,
        .bits = bits,
    };
    vm->regexp_templates->computed->count++;
    return true;
}

// Compiles a pattern under parsed flags; null for a pattern the engine rejects.
static void *regexp_compile_pattern(MalString *pattern, u32 bits) {
    // Copy instead of bridging: widening would permanently double the storage
    // of a compact pattern string that the engine only reads during compilation.
    usize pattern_length = mal_string_length(pattern);
    c16 stack_units[256];
    c16 *pattern_units = pattern_length <= countof(stack_units)
        ? stack_units : malloc(sizeof(c16) * pattern_length);
    if (pattern_units == nullptr) abort();
    mal_string_copy_range_to(pattern, 0, pattern_length, pattern_units);
    void *matcher = mal_regexp_require_engine()->compile(
        (const uint16_t *) pattern_units, pattern_length, regexp_regress_flags(bits)
    );
    if (pattern_units != stack_units) free(pattern_units);
    return matcher;
}

static bool regexp_ascii_alnum(c16 unit) {
    return (unit >= '0' && unit <= '9') || (unit >= 'a' && unit <= 'z') ||
        (unit >= 'A' && unit <= 'Z');
}

static void regexp_first_units_add(u64 bits[4], c16 low, c16 high) {
    for (u32 unit = low; unit <= high; unit++) bits[unit >> 6] |= UINT64_C(1) << (unit & 63);
}

// The units \d and \w accept, and an identity escape of punctuation; false otherwise.
static bool regexp_first_units_escape(u64 bits[4], c16 escape) {
    if (escape == 'd') {
        regexp_first_units_add(bits, '0', '9');
    } else if (escape == 'w') {
        regexp_first_units_add(bits, 'a', 'z');
        regexp_first_units_add(bits, 'A', 'Z');
        regexp_first_units_add(bits, '0', '9');
        regexp_first_units_add(bits, '_', '_');
    } else if (escape < 0x80 && !regexp_ascii_alnum(escape)) {
        regexp_first_units_add(bits, escape, escape);
    } else {
        return false;
    }
    return true;
}

/**
 * The first units of a pattern `^` followed by a required literal, escape or
 * non-negated class of Latin-1 members, which the engine has already accepted.
 * Null for anything else: case folding, multiline anchors, a top-level alternative,
 * an optional first atom, or a group, which may match away from index 0 or start
 * with any unit.
 */
static MalRegExpFirstUnits *regexp_first_units(MalString *pattern, u32 bits) {
    if ((bits & (MAL_REGEXP_JS_IGNORE_CASE | MAL_REGEXP_JS_MULTILINE |
                 MAL_REGEXP_JS_UNICODE_SETS)) != 0) {
        return nullptr;
    }
    usize length = mal_string_length(pattern);
    c16 units[256];
    if (length < 2 || length > countof(units)) return nullptr;
    mal_string_copy_range_to(pattern, 0, length, units);
    if (units[0] != '^') return nullptr;
    i32 depth = 0;
    bool in_class = false;
    for (usize i = 0; i < length; i++) {
        c16 unit = units[i];
        if (unit == '\\') {
            i++;
        } else if (in_class) {
            in_class = unit != ']';
        } else if (unit == '[') {
            in_class = true;
        } else if (unit == '(') {
            depth++;
        } else if (unit == ')') {
            depth--;
        } else if (unit == '|' && depth == 0) {
            return nullptr;
        }
    }
    u64 set[4] = {0};
    usize i = 1;
    c16 first = units[i];
    if (first == '[') {
        i++;
        if (i < length && units[i] == '^') return nullptr;
        while (i < length && units[i] != ']') {
            c16 low;
            if (units[i] == '\\') {
                if (i + 1 >= length) return nullptr;
                c16 escape = units[i + 1];
                i += 2;
                if (escape == 'd' || escape == 'w') {
                    regexp_first_units_escape(set, escape);
                    continue;
                }
                if (escape >= 0x80 || regexp_ascii_alnum(escape)) return nullptr;
                low = escape;
            } else {
                low = units[i++];
            }
            c16 high = low;
            if (i + 1 < length && units[i] == '-' && units[i + 1] != ']') {
                if (units[i + 1] == '\\') {
                    if (i + 2 >= length || units[i + 2] >= 0x80 || regexp_ascii_alnum(units[i + 2])) {
                        return nullptr;
                    }
                    high = units[i + 2];
                    i += 3;
                } else {
                    high = units[i + 1];
                    i += 2;
                }
            }
            if (high < low || high > UINT8_MAX) return nullptr;
            regexp_first_units_add(set, low, high);
        }
        if (i >= length) return nullptr;
        i++;
    } else if (first == '\\') {
        if (i + 1 >= length || !regexp_first_units_escape(set, units[i + 1])) return nullptr;
        i += 2;
    } else {
        if (first > UINT8_MAX || strchr("$^.()[]{}*+?|", (int) first) != nullptr) return nullptr;
        regexp_first_units_add(set, first, first);
        i++;
    }
    if (i < length && (units[i] == '*' || units[i] == '?' || units[i] == '{')) return nullptr;
    MalRegExpFirstUnits *first_units = malloc(sizeof(*first_units));
    if (first_units == nullptr) return nullptr;
    memcpy(first_units->bits, set, sizeof(set));
    return first_units;
}

static inline bool regexp_first_units_admit(const MalRegExpFirstUnits *first_units, MalString *s) {
    if (mal_string_length(s) == 0) return false;
    c16 unit = mal_string_code_unit_at(s, 0);
    return unit <= UINT8_MAX && ((first_units->bits[unit >> 6] >> (unit & 63)) & 1) != 0;
}

static void regexp_template_fill(
    MalVm *vm, RegexpTemplate *template, MalString *pattern, MalString *flags, void *matcher,
    u32 bits
) {
    *template = (RegexpTemplate) {
        .pattern = pattern,
        .flags = flags,
        .matcher = matcher,
        .first_units = regexp_first_units(pattern, bits),
        .bits = bits,
    };
    vm->regexp_templates->count++;
}

typedef struct RegexpMatcherBinding {
    void *matcher;
    u32 bits;
    // A VM template owns the matcher; otherwise the caller owns one reference.
    bool borrowed;
} RegexpMatcherBinding;

// RegExpInitialize's flag validation and pattern parse, answered from the VM's
// templates when the pair has one. Throws the SyntaxError without touching any
// object, so a failed RegExp.prototype.compile leaves its receiver unchanged.
static bool regexp_bind_matcher(
    MalVm *vm, MalString *pattern, MalString *flags_str, RegexpMatcherBinding *out
) {
    RegexpTemplate *template = nullptr;
    RegexpComputedTemplate *computed = nullptr;
    if (regexp_template_has_identity(pattern, flags_str)) {
        template = regexp_template_slot(vm, pattern, flags_str);
        if (template != nullptr && template->matcher != nullptr) {
            *out = (RegexpMatcherBinding) { template->matcher, template->bits, true };
            return true;
        }
    } else {
        computed = regexp_computed_template_slot(vm, pattern, flags_str);
        if (computed != nullptr && computed->matcher != nullptr) {
            *out = (RegexpMatcherBinding) { computed->matcher, computed->bits, true };
            return true;
        }
    }
    u32 bits;
    if (!regexp_parse_flags(flags_str, &bits)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "invalid regular expression flags");
        return false;
    }
    void *matcher = regexp_compile_pattern(pattern, bits);
    if (matcher == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "invalid regular expression");
        return false;
    }
    if (template != nullptr) {
        regexp_template_fill(vm, template, pattern, flags_str, matcher, bits);
    }
    bool borrowed = template != nullptr || (computed != nullptr &&
        regexp_computed_template_fill(vm, computed, pattern, flags_str, matcher, bits));
    *out = (RegexpMatcherBinding) { matcher, bits, borrowed };
    return true;
}

static bool regexp_initialize(MalVm *vm, MalRegExpObject *re, MalString *pattern, MalString *flags_str) {
    RegexpMatcherBinding binding;
    if (!regexp_bind_matcher(vm, pattern, flags_str, &binding)) return false;
    regexp_initialize_state(
        vm, re, binding.matcher, binding.borrowed, pattern, flags_str, binding.bits);
    return true;
}

// The pair's VM-lifetime template, compiling it into a free entry. Null when the pair
// cannot have one or does not compile; RegExpCreate then reports the error.
static const RegexpTemplate *regexp_template_bind(
    MalVm *vm, MalString *pattern, MalString *flags
) {
    if (!regexp_template_has_identity(pattern, flags)) return nullptr;
    RegexpTemplate *template = regexp_template_slot(vm, pattern, flags);
    if (template == nullptr) return nullptr;
    if (template->matcher != nullptr) return template;
    u32 bits;
    if (!regexp_parse_flags(flags, &bits)) return nullptr;
    void *matcher = regexp_compile_pattern(pattern, bits);
    if (matcher == nullptr) return nullptr;
    regexp_template_fill(vm, template, pattern, flags, matcher, bits);
    return template;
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
    if (!regexp_initialize(vm, re, pattern, flags)) {
        return mal_value_new_undefined();
    }
    return mal_value_from_regexp_object(re);
}

// ---------------------------------------------------------------------------
// lastIndex helpers
// ---------------------------------------------------------------------------

static MalObject *regexp_exact_last_index_object(
    MalVm *vm, MalValue value
) {
    if (!mal_value_is_regexp_object(value)) return nullptr;
    MalObject *object = (MalObject *) mal_value_to_regexp_object(value);
    if (object->shape != regexp_instance_shape(vm) || mal_object_fields(object) == nullptr) {
        return nullptr;
    }
    return object;
}

static bool regexp_get_last_index_slow(MalVm *vm, MalValue r, i64 *out) {
    MalValue v;
    MalObject *exact = regexp_exact_last_index_object(vm, r);
    if (exact != nullptr) {
        v = mal_object_field_load(exact, exact->shape->props[0].slot);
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
    if (object->shape != vm->regexp_instance_shape) return false;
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
        mal_object_field_store(exact, exact->shape->props[0].slot, index_value);
        return true;
    }
    bool ok = mal_vm_set_property(
        vm, r, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LAST_INDEX), index_value, r
    );
    if (regexp_threw(vm)) {
        return false;
    }
    if (!ok) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "cannot set lastIndex");
        return false;
    }
    return true;
}

static inline __attribute__((always_inline)) bool regexp_set_last_index(
    MalVm *vm, MalValue r, i64 value
) {
    if (value <= INT32_MAX && mal_value_is_regexp_object(r)) {
        MalObject *object = (MalObject *) mal_value_to_regexp_object(r);
        if (object->shape == vm->regexp_instance_shape) {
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
    REGEXP_BUILTIN_EXEC_CAPTURE_PROJECTION,
    REGEXP_BUILTIN_EXEC_OFFSETS,
} RegexpBuiltinExecResult;

// Holds a pointer into itself while the inline pairs suffice, so it never moves.
typedef struct RegexpMatchOffsets {
    int32_t *pairs;
    usize count;
    usize capacity;
    int32_t groups;
    int32_t inline_pairs[32];
} RegexpMatchOffsets;

typedef struct RegexpCaptureProjection {
    const u32 *indices;
    const MalRegExpProjectionRequest *requests;
    MalValue *values;
    u32 count;
    u8 span_mask;
    i32 *starts;
    i32 *ends;
    i32 *match_start;
    i32 *match_end;
    RegexpMatchOffsets *offsets;
} RegexpCaptureProjection;

static bool regexp_match_offsets_reserve(RegexpMatchOffsets *offsets, usize entries) {
    if (offsets->capacity == 0) {
        offsets->pairs = offsets->inline_pairs;
        offsets->capacity = countof(offsets->inline_pairs);
    }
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

// The backtracking engine, with its subject caches and retained scratch, for a
// pattern without an allocation-free plan.
static __attribute__((noinline)) int32_t regexp_matcher_exec_general(
    MalVm *vm, void *matcher, MalString *s, MalStringSegment subject, usize start,
    int32_t *caps, int32_t caps_cap
) {
    u32 execution_flags = 0;
    usize length = mal_string_length(s);
    const MalRegExpEngine *engine = mal_regexp_require_engine();
    int32_t ngroups;
    if (subject.latin1) {
        bool dependent = s->storage == MAL_STRING_STORAGE_DEPENDENT;
        ngroups = engine->exec_latin1(
            matcher, subject.latin1_units, length, start, s,
            dependent ? s->parent : s, dependent ? s->slice_offset : 0,
            vm->heap.identity, vm->heap.epoch, caps, caps_cap, &execution_flags);
    } else {
        ngroups = engine->exec_utf16(
            matcher, (const uint16_t *) subject.utf16_units, length, start, s,
            vm->heap.identity, vm->heap.epoch, caps, caps_cap, &execution_flags);
    }
    if ((execution_flags & MAL_REGEXP_EXEC_FAST) == 0) {
        i64 scratch_delta = engine->scratch_delta(matcher);
        if (scratch_delta > 0) mal_heap_charge_external(&vm->heap, (usize) scratch_delta);
        else if (scratch_delta < 0) mal_gc_process_release((usize) -scratch_delta);
    }
    MAL_PERF_COUNT(regexp_exec_calls);
    if ((execution_flags & MAL_REGEXP_EXEC_LATIN1) != 0) MAL_PERF_COUNT(regexp_latin1_exec_calls);
    if ((execution_flags & MAL_REGEXP_EXEC_FAST) != 0) {
        MAL_PERF_COUNT(regexp_fast_exec_calls);
    } else if ((execution_flags & MAL_REGEXP_EXEC_ASCII) != 0) {
        MAL_PERF_COUNT(regexp_ascii_exec_calls);
        if ((execution_flags & MAL_REGEXP_EXEC_CACHE_HIT) != 0) {
            MAL_PERF_COUNT(regexp_ascii_cache_hits);
        } else if ((execution_flags & MAL_REGEXP_EXEC_CACHE_FILL) != 0) {
            MAL_PERF_COUNT(regexp_ascii_cache_fills);
        }
    } else {
        MAL_PERF_COUNT(regexp_utf16_exec_calls);
        if ((execution_flags & MAL_REGEXP_EXEC_CACHE_HIT) != 0) {
            MAL_PERF_COUNT(regexp_utf16_cache_hits);
        } else if ((execution_flags & MAL_REGEXP_EXEC_CACHE_FILL) != 0) {
            MAL_PERF_COUNT(regexp_utf16_cache_fills);
        }
    }
    if (ngroups < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "regular expression execution failed");
    }
    return ngroups;
}

// Runs the matcher from `start`, at most the subject's length: the group count with
// the captures in `caps`, 0 without a match, or -1 with a pending throw. Inlined
// because a fast plan's whole match can cost less than another call frame. A fast
// plan takes neither the subject's identity nor scratch accounting, so its entry
// gets only the units and its hit enters the plan walk with one call.
static inline __attribute__((always_inline)) int32_t regexp_matcher_exec(
    MalVm *vm, void *matcher, MalString *s, usize start, int32_t *caps, int32_t caps_cap
) {
    assert(caps_cap >= MAL_REGEXP_FAST_CAPTURE_SLOTS);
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
    return regexp_matcher_exec_general(vm, matcher, s, subject, start, caps, caps_cap);
}

// RegExpBuiltinExec's match decision from a lastIndex its caller has already applied,
// for a result nobody reads: 1 on a match, which records the legacy statics, 0
// without one, -1 with a pending throw.
static int regexp_match_only(MalVm *vm, void *matcher, MalString *s, usize start) {
    int32_t *match_caps = regexp_match_scratch(regexp_legacy_state(vm));
    int32_t ngroups = regexp_matcher_exec(vm, matcher, s, start, match_caps, MAL_REGEXP_FAST_CAPTURE_SLOTS);
    if (ngroups <= 0) return ngroups < 0 ? -1 : 0;
    if (ngroups <= 32) {
        regexp_legacy_record(vm, s, match_caps, ngroups);
        return 1;
    }
    // The statics read the last group, which only the matcher's retained copy holds.
    usize capture_count = 2 * (usize) ngroups;
    int32_t *caps = malloc(sizeof(int32_t) * capture_count);
    if (caps == nullptr) {
        regexp_throw_string_length(vm);
        return -1;
    }
    mal_regexp_require_engine()->copy_captures(matcher, caps, (int32_t) capture_count);
    regexp_legacy_update(vm, s, caps, ngroups);
    free(caps);
    return 1;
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

static __attribute__((noinline)) MalValue regexp_new_result(
    MalVm *vm, MalRegExpObject *re, MalString *s, const i32 *caps, i32 ngroups
) {
    MalRegExpGroupLayout *layout = regexp_group_layout(vm, re);
    if (layout == nullptr) return mal_value_new_undefined();
    bool has_indices = (re->flag_bits & MAL_REGEXP_JS_HAS_INDICES) != 0;
    MalShape **shape_slot = has_indices
        ? &vm->regexp_result_indices_shape
        : &vm->regexp_result_shape;
    if (*shape_slot == nullptr) {
        MalString *keys[4] = {
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_INDEX),
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_INPUT),
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_GROUPS),
            mal_intrinsic_ascii(vm, (const byte *) "indices"),
        };
        *shape_slot = mal_shape_from_string_keys(&vm->heap, keys, has_indices ? 4 : 3);
    }

#if !MAL_PERF_STATS
    if (!has_indices && layout->count == 0 && ngroups <= (i32) MAL_ARRAY_INLINE_CAPACITY_MAX) {
        MalValue input = mal_value_from_string(s);
        MalArrayObject *array = mal_array_object_new_shaped_cell(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
            *shape_slot, 3, (u32) ngroups);
        MalValue *fields = (MalValue *) array->object_storage.external->fields;
        fields[0] = mal_value_from_i32(caps[0]);
        fields[1] = input;
        fields[2] = mal_value_new_undefined();
        // Allocation cannot collect or enter JS. A concurrent marker may observe
        // spare slots, and the whole match makes this vector pointer-bearing.
        if (mal_heap_concurrent_objects_possible() && vm->heap.concurrent_objects) {
            for (i32 i = 0; i < ngroups; ++i) array->elements[i] = mal_value_new_undefined();
        }
        regexp_capture_values(vm, s, caps, ngroups, array->elements);
        array->dense_count = (u32) ngroups;
        array->length = (u32) ngroups;
        if (mal_heap_mark_is_old(array->object.header.mark)) {
            mal_gc_card(&array->object.header, input);
            for (i32 i = 0; i < ngroups; ++i) mal_gc_card(&array->object.header, array->elements[i]);
        }
        return mal_value_from_array_object(array);
    }
#endif
    return regexp_new_result_from_values(vm, s, caps, ngroups, *shape_slot, layout, has_indices);
}

// Shapes RegExpBuiltinExec's result for a match whose lastIndex effects are done.
// `match_caps` holds the first 32 capture pairs; a wider match reads all of them
// from the matcher's retained copy.
static inline __attribute__((always_inline)) MalValue regexp_builtin_exec_result(
    MalVm *vm, MalRegExpObject *re, MalString *s, RegexpBuiltinExecResult result_kind,
    const int32_t *match_caps, int32_t ngroups, RegexpCaptureProjection *projection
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
    int32_t match_end = caps[1];

    regexp_legacy_record(vm, s, caps, ngroups);

    if (result_kind == REGEXP_BUILTIN_EXEC_MATCH_ONLY) {
        if (heap_caps != nullptr) free(heap_caps);
        return mal_value_new_boolean(true);
    }

    if (result_kind == REGEXP_BUILTIN_EXEC_INDEX_ONLY) {
        if (heap_caps != nullptr) free(heap_caps);
        return mal_value_from_f64((f64) match_start);
    }

    if (result_kind == REGEXP_BUILTIN_EXEC_OFFSETS) {
        bool stored = regexp_match_offsets_append(projection->offsets, caps, ngroups);
        if (heap_caps != nullptr) free(heap_caps);
        if (!stored) {
            regexp_throw_string_length(vm);
            return mal_value_new_undefined();
        }
        return mal_value_new_boolean(true);
    }

    if (result_kind == REGEXP_BUILTIN_EXEC_CAPTURE_PROJECTION) {
        assert(projection != nullptr && projection->count > 0);
        if (projection->match_start != nullptr) {
            *projection->match_start = match_start;
        }
        if (projection->match_end != nullptr) {
            *projection->match_end = match_end;
        }
        MalRegExpGroupLayout *layout = nullptr;
        bool indices_are_own = true;
        for (u32 i = 0; i < projection->count; i++) {
            const MalRegExpProjectionRequest *request = projection->requests == nullptr
                ? nullptr : &projection->requests[i];
            if (request != nullptr && request->kind != MAL_REGEXP_PROJECT_CAPTURE) {
                if ((request->kind == MAL_REGEXP_PROJECT_GROUPS ||
                     request->kind == MAL_REGEXP_PROJECT_NAMED_CAPTURE) && layout == nullptr) {
                    // Coercions may replace the matcher and invalidate its old layout.
                    layout = regexp_group_layout(vm, re);
                    if (layout == nullptr) {
                        if (heap_caps != nullptr) free(heap_caps);
                        return mal_value_new_undefined();
                    }
                }
                continue;
            }
            u32 index = request == nullptr ? projection->indices[i] : request->capture_index;
            if (index >= (u32) ngroups) {
                indices_are_own = false;
                break;
            }
        }
        if (indices_are_own) {
            for (u32 i = 0; i < projection->count; i++) {
                const MalRegExpProjectionRequest *request = projection->requests == nullptr
                    ? nullptr : &projection->requests[i];
                if (request != nullptr && request->kind == MAL_REGEXP_PROJECT_INDEX) {
                    projection->values[i] = mal_value_from_i32(match_start);
                    continue;
                }
                if (request != nullptr && request->kind == MAL_REGEXP_PROJECT_GROUPS) {
                    projection->values[i] = layout->count == 0
                        ? mal_value_new_undefined() : mal_value_new_boolean(true);
                    continue;
                }
                u32 capture_index = request == nullptr ? projection->indices[i] : request->capture_index;
                if (request != nullptr && request->kind == MAL_REGEXP_PROJECT_NAMED_CAPTURE) {
                    capture_index = regexp_participating_named_capture(layout, caps, request->name);
                }
                MalValue value = mal_value_new_undefined();
                int32_t capture_start = capture_index == UINT32_MAX ? -1 : caps[2 * capture_index];
                int32_t capture_end = capture_index == UINT32_MAX ? -1 : caps[2 * capture_index + 1];
                if ((projection->span_mask & (u8) (1u << i)) != 0) {
                    projection->starts[i] = capture_start;
                    projection->ends[i] = capture_end;
                } else if (capture_start >= 0) {
                    value = regexp_substring(vm, s, capture_start, capture_end);
                }
                projection->values[i] = value;
            }
            if (heap_caps != nullptr) free(heap_caps);
            return mal_value_new_boolean(true);
        }
        // The ordinary result Array does not own an out-of-range index, so a
        // prototype value/getter could be observed by the later indexed load.
        // Build the complete result from the already computed match instead of
        // repeating RegExpBuiltinExec and its lastIndex effects.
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
    RegexpBuiltinExecResult result_kind, i64 last_index, RegexpCaptureProjection *projection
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
        vm, re->matcher, s, (usize) last_index, caps, MAL_REGEXP_FAST_CAPTURE_SLOTS);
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
    return regexp_builtin_exec_result(vm, re, s, result_kind, caps, ngroups, projection);
}

// RegExpBuiltinExec(R, S), reading lastIndex first unless the caller knows it is 0.
static MalValue regexp_builtin_exec(
    MalVm *vm, MalRegExpObject *re, MalValue r_value, MalString *s,
    RegexpBuiltinExecResult result_kind, bool last_index_known_zero,
    RegexpCaptureProjection *projection
) {
    i64 last_index = 0;
    if (!last_index_known_zero &&
        !regexp_get_last_index(vm, r_value, &last_index)) {
        return mal_value_new_undefined();
    }
    return regexp_builtin_exec_at(vm, re, r_value, s, result_kind, last_index, projection);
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

    MalString *p_str;
    MalString *f_str;
    if (mal_value_is_regexp_object(pattern)) {
        MalRegExpObject *source = mal_value_to_regexp_object(pattern);
        p_str = source->source;
        if (mal_value_is_undefined(flags)) {
            f_str = source->flags;
        } else if (!mal_vm_to_string(vm, flags, &f_str)) {
            return mal_value_new_undefined();
        }
    } else if (pattern_is_regexp) {
        MalValue source_value;
        if (!mal_vm_get_property(vm, pattern, mal_intrinsic_string_key(vm, (const byte *) "source"), &source_value)) {
            return mal_value_new_undefined();
        }
        if (!mal_vm_to_string(vm, source_value, &p_str)) {
            return mal_value_new_undefined();
        }
        if (mal_value_is_undefined(flags)) {
            MalValue flags_value;
            if (!mal_vm_get_property(vm, pattern, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_FLAGS), &flags_value)) {
                return mal_value_new_undefined();
            }
            if (!mal_vm_to_string(vm, flags_value, &f_str)) {
                return mal_value_new_undefined();
            }
        } else if (!mal_vm_to_string(vm, flags, &f_str)) {
            return mal_value_new_undefined();
        }
    } else {
        if (mal_value_is_undefined(pattern)) {
            p_str = mal_intrinsic_ascii(vm, (const byte *) "");
        } else if (!mal_vm_to_string(vm, pattern, &p_str)) {
            return mal_value_new_undefined();
        }
        if (mal_value_is_undefined(flags)) {
            f_str = mal_intrinsic_ascii(vm, (const byte *) "");
        } else if (!mal_vm_to_string(vm, flags, &f_str)) {
            return mal_value_new_undefined();
        }
    }

    MalObject *prototype;
    // %RegExp%.prototype is non-writable and non-configurable, so the intrinsic
    // constructor (every regex literal) needs no observable property read.
    if (used_new_target == vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR]) {
        prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]);
    } else if (!mal_vm_get_prototype_from_constructor(
            vm, used_new_target, MAL_INTRINSIC_REGEXP_PROTOTYPE, &prototype)) {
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
    if (!regexp_bind_matcher(vm, p_str, f_str, &binding)) {
        return mal_value_new_undefined();
    }
    // No exec keeps the old matcher across user code, so it can go right away.
    mal_regexp_object_clear_group_layout(re);
    if (!re->matcher_borrowed) mal_gc_process_release(mal_regexp_release_matcher(re->matcher));
    re->matcher = binding.matcher;
    re->matcher_borrowed = binding.borrowed;
    re->source = p_str;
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

// A canonical receiver whose lastIndex holds a Number: RegExpBuiltinExec's read of it
// cannot run code.
static inline bool regexp_canonical_last_index_is_number(const MalRegExpObject *re) {
    return mal_ops_is_number(mal_object_field_load(&re->object, re->object.shape->props[0].slot));
}

// Without g or y the builtin exec only reads lastIndex and matches from the start.
static __attribute__((noinline)) MalValue regexp_canonical_test_from_start(
    MalVm *vm, MalRegExpObject *re, MalString *s
) {
    int matched = regexp_match_only(vm, re->matcher, s, 0);
    return matched < 0 ? mal_value_new_undefined() : mal_value_new_boolean(matched > 0);
}

static __attribute__((noinline)) MalValue regexp_canonical_test_exec(
    MalVm *vm, MalRegExpObject *re, MalValue receiver, MalString *s
) {
    MalValue match = regexp_builtin_exec(
        vm, re, receiver, s, REGEXP_BUILTIN_EXEC_MATCH_ONLY, false, nullptr);
    return regexp_threw(vm) ? mal_value_new_undefined()
        : mal_value_new_boolean(!mal_value_is_null(match));
}

// test() on a canonical receiver with a string subject and a Number lastIndex. Both
// paths leave through tail calls, so the callers' checks need no frame.
static inline MalValue regexp_canonical_test(
    MalVm *vm, MalRegExpObject *re, MalValue receiver, MalString *s
) {
    if ((re->flag_bits & (MAL_REGEXP_JS_GLOBAL | MAL_REGEXP_JS_STICKY)) == 0) {
        return regexp_canonical_test_from_start(vm, re, s);
    }
    return regexp_canonical_test_exec(vm, re, receiver, s);
}

// The current realm's own built-in `callback`, which the canonical checks presume.
static bool regexp_is_own_builtin(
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

// RegExp.prototype.exec's own algorithm when its ToString or lastIndex conversion
// can run code: the receiver and subject stay rooted and the frame counts as
// native, as for any builtin call.
static __attribute__((noinline)) MalValue regexp_exec_call_rooted(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument
) {
    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm, &roots, receiver, mal_value_new_undefined(), callee, &argument, 1);
    vm->gc_native_frames++;
    MalValue result = mal_value_new_undefined();
    MalString *subject;
    if (mal_vm_to_string(vm, argument, &subject)) {
        argument = mal_value_from_string(subject);
        result = regexp_builtin_exec(
            vm, mal_value_to_regexp_object(receiver), receiver, subject,
            REGEXP_BUILTIN_EXEC_RESULT, false, nullptr);
    }
    vm->gc_native_frames--;
    mal_gc_callee_roots_end(vm, &roots);
    return result;
}

MalValue mal_regexp_exec_call(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, i32 arg_count
) {
    if (!regexp_is_own_builtin(vm, callee, regexp_proto_exec) ||
        !mal_value_is_regexp_object(receiver)) {
        MAL_PROFILE_SITE_EVENT(vm, vm->profile_current_site_id, MAL_PROFILE_SITE_FALLBACK, 1);
        return mal_vm_call_cached_value(vm, callee, receiver, args, arg_count);
    }
    // From here on this is RegExp.prototype.exec's own algorithm: ToString of the
    // argument, then RegExpBuiltinExec with its lastIndex reads and writes.
    MalValue argument = arg_count > 0 ? args[0] : mal_value_new_undefined();
    // A string needs no conversion and a plain lastIndex none either, so this exec
    // runs no JavaScript. Allocation never collects, only a safepoint does, so
    // without one neither the receiver nor the subject needs a root.
    i64 last_index;
    if (mal_value_is_string(argument) && regexp_plain_last_index(vm, receiver, &last_index)) {
        return regexp_builtin_exec_at(
            vm, mal_value_to_regexp_object(receiver), receiver, mal_value_to_string(argument),
            REGEXP_BUILTIN_EXEC_RESULT, last_index, nullptr);
    }
    return regexp_exec_call_rooted(vm, callee, receiver, argument);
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
    if (regexp_canonical_instance(vm, this_value, &canonical) &&
        regexp_canonical_last_index_is_number(canonical)) {
        return regexp_canonical_test(vm, canonical, this_value, s);
    }
    bool ok;
    MalValue match = regexp_exec_abstract(vm, this_value, s, true, &ok);
    if (!ok) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(!mal_value_is_null(match));
}

// The calls that pass `argument` by address stay out of line, so the canonical checks
// in mal_regexp_test_call need no frame and its hit leaves through a tail call.
static __attribute__((noinline)) MalValue regexp_test_call_generic(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument
) {
    return mal_vm_call_cached_value(vm, callee, receiver, &argument, 1);
}

static __attribute__((noinline)) MalValue regexp_test_call_exact(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument
) {
    MalCompletion completion =
        mal_vm_call_exact_native(vm, regexp_proto_test, callee, receiver, &argument, 1);
    if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
    return completion.value;
}

MalValue mal_regexp_test_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument) {
    if (!regexp_is_own_builtin(vm, callee, regexp_proto_test)) {
        return regexp_test_call_generic(vm, callee, receiver, argument);
    }
    // A string subject needs no ToString, so the exec lookup that the canonical check
    // stands for happens exactly where test() performs it.
    MalRegExpObject *canonical;
    if (mal_value_is_string(argument) && regexp_canonical_instance(vm, receiver, &canonical) &&
        regexp_canonical_last_index_is_number(canonical)) {
        MAL_PERF_COUNT(regexp_direct_test_calls);
        return regexp_canonical_test(vm, canonical, receiver, mal_value_to_string(argument));
    }
    return regexp_test_call_exact(vm, callee, receiver, argument);
}

bool mal_regexp_literal_bind(
    MalVm *vm, MalRegExpLiteralSite *site, MalValue constructor, MalValue pattern, MalValue flags
) {
    site->matcher = nullptr;
    // With string operands and %RegExp% as its own new.target, construction is
    // RegExpCreate: no IsRegExp or prototype lookup, nor any conversion, can run code.
    // An unbound site constructs normally, which the engine policy refuses.
    if ((vm->engine_policy & MAL_ENGINE_POLICY_NO_REGEXP) != 0 ||
        constructor != vm->intrinsics[MAL_INTRINSIC_REGEXP_CONSTRUCTOR] ||
        !mal_value_is_string(pattern) || !mal_value_is_string(flags)) {
        return false;
    }
    MalString *pattern_string = mal_value_to_string(pattern);
    MalString *flags_string = mal_value_to_string(flags);
    if (site->template_matcher == nullptr || site->pattern != pattern_string ||
        site->flags != flags_string) {
        const RegexpTemplate *template = regexp_template_bind(vm, pattern_string, flags_string);
        if (template == nullptr) return false;
        site->template_matcher = template->matcher;
        site->first_units = template->first_units;
        site->pattern = pattern_string;
        site->flags = flags_string;
    }
    site->matcher = site->template_matcher;
    MAL_PERF_COUNT(regexp_literal_bindings);
    return true;
}

static bool regexp_literal_subject(MalVm *vm, MalValue subject, MalString **out) {
    if (mal_value_is_string(subject)) {
        *out = mal_value_to_string(subject);
        return true;
    }
    return mal_vm_to_string(vm, subject, out);
}

// The literal's object stays unobservable until a replaced exec receives it, so it is
// created only then, holding the lastIndex of 0 that a fresh object starts with.
static MalValue regexp_literal_test_generic(
    MalVm *vm, const MalRegExpLiteralSite *site, MalString *s
) {
    MalValue values[2] = {
        mal_regexp_create(vm, site->pattern, site->flags),
        mal_value_from_string(s),
    };
    MalRootSpan root;
    mal_gc_root(&root, values, 2);
    bool ok;
    MalValue match = regexp_exec_abstract(vm, values[0], s, true, &ok);
    mal_gc_unroot(&root);
    return ok ? mal_value_new_boolean(!mal_value_is_null(match)) : mal_value_new_undefined();
}

MalValue mal_regexp_literal_test(MalVm *vm, const MalRegExpLiteralSite *site, MalValue subject) {
    MalString *s;
    if (!regexp_literal_subject(vm, subject, &s)) return mal_value_new_undefined();
    // ToString can run code, and test() looks up `exec` only after it. A fresh object
    // owns no `exec`, so the lookup finds the realm's own while the protector holds.
    if (!mal_vm_watched_methods_intact(vm)) return regexp_literal_test_generic(vm, site, s);
    MAL_PERF_COUNT(regexp_literal_direct_calls);
    // A fresh object's lastIndex is 0, and its g or y update is never read.
    if (site->first_units != nullptr && !regexp_first_units_admit(site->first_units, s)) {
        return mal_value_new_boolean(false);
    }
    int matched = regexp_match_only(vm, site->matcher, s, 0);
    return matched < 0 ? mal_value_new_undefined() : mal_value_new_boolean(matched > 0);
}

MalValue mal_regexp_literal_exec(MalVm *vm, const MalRegExpLiteralSite *site, MalValue subject) {
    MalString *s;
    if (!regexp_literal_subject(vm, subject, &s)) return mal_value_new_undefined();
    MAL_PERF_COUNT(regexp_literal_direct_calls);
    if (site->first_units != nullptr && !regexp_first_units_admit(site->first_units, s)) {
        return mal_value_new_null();
    }
    int matched = regexp_match_only(vm, site->matcher, s, 0);
    return matched < 0 ? mal_value_new_undefined()
        : matched > 0 ? mal_value_new_boolean(true) : mal_value_new_null();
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
    return regexp_escape_pattern(vm, re->source, (re->flag_bits & MAL_REGEXP_JS_UNICODE_SETS) != 0);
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

static bool regexp_builder_append_string(MalVm *vm, RegexpBuilder *b, const MalString *s) {
    return mal_text_buffer_append_string(b, s) == MAL_TEXT_BUFFER_OK ||
        regexp_throw_string_length(vm);
}

static bool regexp_builder_append_range(
    MalVm *vm, RegexpBuilder *b, const MalString *s, usize offset, usize length
) {
    return mal_text_buffer_append_range(b, s, offset, length) == MAL_TEXT_BUFFER_OK ||
        regexp_throw_string_length(vm);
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

static bool regexp_same_value(MalValue a, MalValue b) {
    if (mal_ops_is_number(a) && mal_ops_is_number(b)) {
        f64 x = mal_ops_number_as_f64(a);
        f64 y = mal_ops_number_as_f64(b);
        if (isnan(x) && isnan(y)) {
            return true;
        }
        if (x == 0.0 && y == 0.0) {
            return signbit(x) == signbit(y);
        }
        return x == y;
    }
    return a == b;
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

// Generic Get(obj, "name") -> ToString.
static bool regexp_get_string_prop(MalVm *vm, MalValue obj, const byte *name, MalString **out) {
    MalValue value;
    if (!mal_vm_get_property(vm, obj, mal_intrinsic_string_key(vm, name), &value)) {
        return false;
    }
    return mal_vm_to_string(vm, value, out);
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

    // A canonical instance keeps a writable lastIndex in its one data slot, so a
    // Number there is saved, zeroed, and restored without property operations.
    MalRegExpObject *canonical;
    if (regexp_canonical_instance(vm, this_value, &canonical)) {
        MalObject *object = (MalObject *) canonical;
        u32 slot = object->shape->props[0].slot;
        MalValue previous = mal_object_field_load(object, slot);
        if (mal_ops_is_number(previous)) {
            mal_object_field_store(object, slot, mal_value_from_i32(0));
            MalValue found = regexp_builtin_exec(
                vm, canonical, this_value, s, REGEXP_BUILTIN_EXEC_INDEX_ONLY, true, nullptr);
            if (regexp_threw(vm)) return mal_value_new_undefined();
            mal_object_field_store(object, slot, previous);
            return mal_value_is_null(found) ? mal_value_from_i32(-1) : mal_ops_number_value(mal_ops_to_number(found));
        }
    }

    MalValue previous_last_index;
    if (!mal_vm_get_property(vm, this_value, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LAST_INDEX), &previous_last_index)) {
        return mal_value_new_undefined();
    }
    if (!regexp_same_value(previous_last_index, mal_value_from_i32(0))) {
        if (!regexp_set_last_index(vm, this_value, 0)) {
            return mal_value_new_undefined();
        }
    }

    bool ok;
    bool index_only = false;
    MalValue result;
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
    if (!ok) {
        return mal_value_new_undefined();
    }

    MalValue current_last_index;
    if (!mal_vm_get_property(vm, this_value, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LAST_INDEX), &current_last_index)) {
        return mal_value_new_undefined();
    }
    if (!regexp_same_value(current_last_index, previous_last_index)) {
        bool restore = mal_vm_set_property(
            vm, this_value, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LAST_INDEX), previous_last_index, this_value
        );
        if (regexp_threw(vm) || !restore) {
            if (!regexp_threw(vm)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "cannot restore lastIndex");
            }
            return mal_value_new_undefined();
        }
    }

    if (mal_value_is_null(result)) {
        return mal_value_from_i32(-1);
    }
    if (index_only) {
        return result;
    }
    MalValue index;
    if (!mal_vm_get_property(vm, result, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_INDEX), &index)) {
        return mal_value_new_undefined();
    }
    return index;
}

// ---------------------------------------------------------------------------
// RegExp.prototype[@@match]
// ---------------------------------------------------------------------------

// No user code observes intermediate matches in canonical collection. Keep the
// subject borrowed across a batch and copy captures straight into their final rows.
static int regexp_collect_fast(
    MalVm *vm, MalRegExpObject *re, MalString *s, RegexpMatchOffsets *offsets
) {
    if (!regexp_match_offsets_reserve(offsets, 0)) return -1;
    MalStringSegment subject = mal_string_flat_segment(s);
    usize position = 0;
    const MalRegExpEngine *engine = mal_regexp_require_engine();
    for (;;) {
        usize slots, next, attempts;
        int32_t groups = engine->collect_fast(
            re->matcher, subject.latin1 ? (const void *) subject.latin1_units
                : (const void *) subject.utf16_units,
            subject.length, subject.latin1, position,
            offsets->pairs + offsets->count, offsets->capacity - offsets->count,
            &slots, &next, &attempts);
        if (groups == 0) return 0;
        MAL_PERF_COUNT(regexp_collect_batches);
        MAL_PERF_ADD(regexp_collect_matches, slots / (2 * (usize) groups));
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

// The canonical loop never returns to JavaScript, so only its final state is
// observable: lastIndex is zero and the legacy statics describe the last match.
static bool regexp_canonical_collect_global(
    MalVm *vm, MalRegExpObject *re, MalValue rx, MalString *s, RegexpMatchOffsets *offsets
) {
    if (!regexp_set_last_index(vm, rx, 0)) return false;
    int collected = regexp_collect_fast(vm, re, s, offsets);
    if (collected != 0) return collected > 0;
    bool sticky = (re->flag_bits & MAL_REGEXP_JS_STICKY) != 0;
    bool full_unicode = (re->flag_bits & (MAL_REGEXP_JS_UNICODE | MAL_REGEXP_JS_UNICODE_SETS)) != 0;
    usize length = mal_string_length(s);
    int32_t stack_caps[64];
    int32_t *wide_caps = nullptr;
    bool ok = true;
    usize position = 0;
    while (position <= length) {
        int32_t ngroups = regexp_matcher_exec(vm, re->matcher, s, position, stack_caps, 64);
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
    MalVm *vm, MalRegExpObject *re, MalValue rx, MalString *s, RegexpMatchOffsets *offsets
) {
    if ((re->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0) {
        return regexp_canonical_collect_global(vm, re, rx, s, offsets);
    }
    RegexpCaptureProjection projection = {.offsets = offsets};
    regexp_builtin_exec(vm, re, rx, s, REGEXP_BUILTIN_EXEC_OFFSETS, false, &projection);
    return !regexp_threw(vm);
}

// The global loop of @@match for a canonical instance: its flags getter and exec are
// the built-ins, so match ranges replace the result arrays the loop would only index.
static MalValue regexp_canonical_match_global(
    MalVm *vm, MalRegExpObject *re, MalValue rx, MalString *s
) {
    RegexpMatchOffsets offsets = {0};
    MalValue ret = mal_value_new_undefined();
    if (!regexp_canonical_collect_global(vm, re, rx, s, &offsets)) goto done;
    if (offsets.count == 0) {
        ret = mal_value_new_null();
        goto done;
    }
    usize stride = 2 * (usize) offsets.groups;
    MalArrayObject *array = mal_intrinsic_new_array(vm, 0);
    u32 n = 0;
    for (usize at = 0; at < offsets.count; at += stride) {
        mal_array_object_store(
            array, mal_key_index(n++),
            regexp_substring(vm, s, offsets.pairs[at], offsets.pairs[at + 1]));
    }
    ret = mal_value_from_object((MalObject *) array);

done:
    regexp_match_offsets_dispose(&offsets);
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
            return regexp_canonical_match_global(vm, canonical, this_value, s);
        }
        return regexp_builtin_exec(
            vm, canonical, this_value, s, REGEXP_BUILTIN_EXEC_RESULT, false, nullptr);
    }
    MalString *flags;
    if (!regexp_flags_string(vm, this_value, &flags)) {
        return mal_value_new_undefined();
    }
    bool global = regexp_flags_has(flags, 'g');

    if (!global) {
        bool ok;
        MalValue result = regexp_exec_abstract(vm, this_value, s, false, &ok);
        return ok ? result : mal_value_new_undefined();
    }

    bool full_unicode = regexp_flags_has(flags, 'u') || regexp_flags_has(flags, 'v');
    if (!regexp_set_last_index(vm, this_value, 0)) {
        return mal_value_new_undefined();
    }

    MalArrayObject *array = mal_intrinsic_new_array(vm, 0);
    u32 n = 0;
    while (true) {
        bool ok;
        MalValue result = regexp_exec_abstract(vm, this_value, s, false, &ok);
        if (!ok) {
            return mal_value_new_undefined();
        }
        if (mal_value_is_null(result)) {
            return n == 0 ? mal_value_new_null() : mal_value_from_object((MalObject *) array);
        }
        MalString *match_str;
        if (!regexp_get_index_string(vm, result, 0, &match_str)) {
            return mal_value_new_undefined();
        }
        mal_array_object_store(array, mal_key_index(n), mal_value_from_string(match_str));
        if (mal_string_length(match_str) == 0) {
            i64 this_index;
            if (!regexp_get_last_index(vm, this_value, &this_index)) {
                return mal_value_new_undefined();
            }
            i64 next_index = regexp_advance_string_index(s, this_index, full_unicode);
            if (!regexp_set_last_index(vm, this_value, next_index)) {
                return mal_value_new_undefined();
            }
        }
        n++;
    }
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

static bool regexp_template_has_dollar(MalString *replacement) {
    if (replacement->storage < MAL_STRING_STORAGE_DEPENDENT && replacement->latin1) {
        MalStringSegment segment = mal_string_flat_segment(replacement);
        return segment.length != 0 && memchr(segment.latin1_units, '$', segment.length) != nullptr;
    }
    usize length = mal_string_length(replacement);
    for (usize i = 0; i < length; i++) {
        if (mal_string_code_unit_at(replacement, i) == '$') return true;
    }
    return false;
}

// Over-approximates named groups from the source; escaped or class-contained
// `(?<name` text only costs the generic path.
static bool regexp_source_may_name_groups(const MalString *source) {
    usize length = mal_string_length(source);
    for (usize i = 0; i + 3 < length; i++) {
        if (mal_string_code_unit_at(source, i) != '(' ||
            mal_string_code_unit_at(source, i + 1) != '?' ||
            mal_string_code_unit_at(source, i + 2) != '<') continue;
        c16 next = mal_string_code_unit_at(source, i + 3);
        if (next != '=' && next != '!') return true;
    }
    return false;
}

// With a string template, a canonical instance observes only lastIndex and the
// legacy statics, so the collected matches stay offset pairs instead of the
// result Arrays the generic algorithm materializes and reads back.
// A short Latin-1 result is assembled on the stack and copied once, instead of growing
// a raw-allocated buffer that the finished string then adopts or copies.
static bool regexp_replace_literal_small(
    MalVm *vm, MalString *s, MalString *replacement, const RegexpMatchOffsets *offsets,
    MalValue *out
) {
    if (s->storage >= MAL_STRING_STORAGE_DEPENDENT ||
        replacement->storage >= MAL_STRING_STORAGE_DEPENDENT || !s->latin1 || !replacement->latin1) {
        return false;
    }
    MalStringSegment subject = mal_string_flat_segment(s);
    MalStringSegment piece = mal_string_flat_segment(replacement);
    u8 units[256];
    usize length = 0;
    usize next_source_position = 0;
    for (usize at = 0; at < offsets->count; at += 2 * (usize) offsets->groups) {
        usize position = (usize) offsets->pairs[at];
        if (position < next_source_position) continue;
        usize kept = position - next_source_position;
        if (kept + piece.length > sizeof(units) - length) return false;
        if (kept != 0) memcpy(units + length, subject.latin1_units + next_source_position, kept);
        if (piece.length != 0) memcpy(units + length + kept, piece.latin1_units, piece.length);
        length += kept + piece.length;
        next_source_position = (usize) offsets->pairs[at + 1];
    }
    usize tail = subject.length - next_source_position;
    if (tail > sizeof(units) - length) return false;
    if (tail != 0) memcpy(units + length, subject.latin1_units + next_source_position, tail);
    *out = mal_value_from_string(mal_string_new_latin1_copy(&vm->heap, units, length + tail));
    return true;
}

static MalValue regexp_canonical_replace(
    MalVm *vm, MalRegExpObject *re, MalValue rx, MalString *s, MalString *replacement,
    bool literal
) {
    RegexpMatchOffsets offsets = {0};
    RegexpBuilder accumulated = {0};
    MalValue ret = mal_value_new_undefined();
    if (!regexp_canonical_collect(vm, re, rx, s, &offsets)) goto done;

    if (offsets.count == 0) {
        // The result would hold exactly the subject's code units.
        ret = mal_value_from_string(s);
        goto done;
    }
    if (literal && regexp_replace_literal_small(vm, s, replacement, &offsets, &ret)) goto done;
    mal_text_buffer_hint_capacity(&accumulated, mal_string_length(s));
    usize stride = 2 * (usize) offsets.groups;
    usize next_source_position = 0;
    for (usize at = 0; at < offsets.count; at += stride) {
        const int32_t *pairs = offsets.pairs + at;
        usize position = (usize) pairs[0];
        if (position < next_source_position) continue;
        RegexpSubstitutionMatch match = {
            .matched = s,
            .matched_offset = position,
            .matched_length = (usize) (pairs[1] - pairs[0]),
            .regexp = re,
            .offsets = pairs,
            .capture_count = offsets.groups - 1,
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
    regexp_match_offsets_dispose(&offsets);
    mal_text_buffer_dispose(&accumulated);
    return ret;
}

// A canonical instance's result arrays are never observable, so the replacer receives
// substrings of the collected ranges. Every match is still collected before the first
// call, as the specification orders it. Named groups stay on the general path.
static MalValue regexp_canonical_replace_function(
    MalVm *vm, MalRegExpObject *re, MalValue rx, MalString *s, MalValue replacer
) {
    RegexpMatchOffsets offsets = {0};
    if (!regexp_canonical_collect(vm, re, rx, s, &offsets)) {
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
    RegexpBuilder accumulated = {0};
    mal_text_buffer_hint_capacity(&accumulated, mal_string_length(s));
    MalValue ret = mal_value_new_undefined();
    MalValue roots[3] = {mal_value_from_string(s), replacer, mal_value_new_undefined()};
    MalRootSpan roots_span;
    MalRootSpan args_span;
    mal_gc_root(&roots_span, roots, countof(roots));
    mal_gc_root(&args_span, call_args, 0);
    MalExactScriptCall runtime_callback;
    bool nominated =
        (vm->exact_script_call == nullptr || vm->exact_script_call->callee != replacer) &&
        mal_vm_prepare_builtin_callback(vm, replacer, &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
        MAL_PERF_COUNT(regexp_replace_runtime_callback_nominations);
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
        MalCompletion completion = mal_vm_call_builtin_callback(
            vm, replacer, mal_value_new_undefined(), call_args, argc);
        if (completion.kind == MAL_COMPLETION_THROW) goto done;
        roots[2] = completion.value;
        MalString *replacement;
        if (!mal_vm_to_string(vm, roots[2], &replacement)) goto done;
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
        if (functional && !regexp_source_may_name_groups(canonical->source)) {
            return regexp_canonical_replace_function(vm, canonical, this_value, s, replace_value);
        }
        if (!functional) {
            return regexp_canonical_replace(vm, canonical, this_value, s, replace_string,
                !regexp_template_has_dollar(replace_string));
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
    RegexpBuilder accumulated = {0};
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
        MAL_PERF_COUNT(regexp_replace_runtime_callback_nominations);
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
    int32_t caps[64];
    usize p = 0;
    usize q = 0;
    do {
        int32_t ngroups = regexp_matcher_exec(vm, re->matcher, s, q, caps, 64);
        if (ngroups < 0) {
            *out = mal_value_new_undefined();
            return true;
        }
        if (ngroups > 32) return false;
        if (ngroups == 0) {
            if ((re->flag_bits & MAL_REGEXP_JS_STICKY) == 0 || q >= size) break;
            q = (usize) regexp_advance_string_index(s, (i64) q, full_unicode);
            continue;
        }
        if (size > 0 && (usize) caps[0] >= size) break;
        regexp_legacy_update(vm, s, caps, ngroups);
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

    // A limit that is not already a Number could run user code mid-algorithm. Unicode
    // patterns take no code-unit fast plan, so their forward search steps over whole
    // surrogate pairs from a code point boundary, as the sticky splitter's
    // AdvanceStringIndex does.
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

    bool ok;
    MalValue match = regexp_exec_abstract(vm, iterator->regexp, iterator->string, false, &ok);
    if (!ok) {
        return false;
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
    if (!regexp_get_index_string(vm, match, 0, &match_str)) {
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
    // A non-global built-in @@match is one exec. With a String and a plain
    // integer lastIndex, neither conversion can enter JavaScript.
    if (cached && symbol_slot == MAL_INTRINSIC_SYMBOL_MATCH &&
        (canonical->flag_bits & MAL_REGEXP_JS_GLOBAL) == 0 && mal_value_is_string(string)) {
        i64 last_index;
        if (regexp_plain_last_index(vm, regexp, &last_index)) {
            MAL_PROFILE_NATIVE_CALL(vm, mal_value_to_native_function_object(method));
            *out = regexp_builtin_exec_at(vm, canonical, regexp, mal_value_to_string(string),
                REGEXP_BUILTIN_EXEC_RESULT, last_index, nullptr);
            return true;
        }
    }
    // A global replace resets the canonical writable lastIndex before searching.
    // Short flat Latin-1 subjects bound the extra scan on a hit; a miss runs no JS.
    if (cached && symbol_slot == MAL_INTRINSIC_SYMBOL_REPLACE && extra_count == 1 &&
        (canonical->flag_bits & MAL_REGEXP_JS_GLOBAL) != 0 &&
        mal_value_is_string(string) && mal_value_is_string(extra[0])) {
        MalString *s = mal_value_to_string(string);
        if (s->storage < MAL_STRING_STORAGE_DEPENDENT && s->latin1 && s->length <= 64 &&
            mal_regexp_require_engine()->lacks_prefix_byte(
                canonical->matcher, mal_string_flat_segment(s).latin1_units, s->length)) {
            MAL_PROFILE_NATIVE_CALL(vm, mal_value_to_native_function_object(method));
            MAL_PERF_COUNT(regexp_exec_calls);
            MAL_PERF_COUNT(regexp_fast_exec_calls);
            MAL_PERF_COUNT(regexp_latin1_exec_calls);
            mal_object_field_store_shaped(object, 0, mal_value_from_i32(0));
            *out = string;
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
    MAL_PROFILE_NATIVE_CALL(vm, mal_value_to_native_function_object(method));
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
    X(regexp_members_2_test, "test", 1, regexp_proto_test) \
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

// The capture projection when ToString or the lastIndex conversion can run code.
// This is a compiled-frame helper rather than a native callback: the caller
// already publishes a complete GC frame. The receiver, callee and subject stay
// rooted, and the native frame count suppresses collection while the exec
// builder holds an in-progress result only in C locals; the explicit span
// additionally documents the emitter-only capture roots. Only a locked identity
// reaches here with a subject that still needs ToString.
static __attribute__((noinline)) MalValue regexp_exec_capture_projection_rooted(
    MalVm *vm, MalValue callee, MalValue regexp, MalRegExpObject *canonical,
    MalValue *subject, RegexpCaptureProjection *projection
) {
    MalCalleeRoots call_roots;
    mal_gc_callee_roots_begin(vm, &call_roots, regexp, mal_value_new_undefined(), callee, subject, 1);
    MalValue result = mal_value_new_undefined();
    MalString *subject_string;
    if (mal_vm_to_string(vm, *subject, &subject_string)) {
        *subject = mal_value_from_string(subject_string);
        MalRootSpan root_span;
        mal_gc_root(&root_span, projection->values, projection->count);
        vm->gc_native_frames++;
        result = regexp_builtin_exec(
            vm, canonical, regexp, subject_string,
            REGEXP_BUILTIN_EXEC_CAPTURE_PROJECTION, false, projection);
        vm->gc_native_frames--;
        mal_gc_unroot(&root_span);
    }
    mal_gc_callee_roots_end(vm, &call_roots);
    return result;
}

static bool regexp_exec_capture_projection_impl(
    MalVm *vm,
    bool locked_identity,
    MalValue callee,
    MalValue regexp,
    MalValue string,
    const MalRegExpProjectionRequest *requests,
    MalValue **capture_outputs,
    u32 capture_count,
    u8 capture_span_mask,
    i32 *capture_starts,
    i32 *capture_ends,
    MalValue *subject_output,
    MalValue *result_out
) {
    if (capture_count == 0 || capture_count > 8 || requests == nullptr ||
        capture_outputs == nullptr || subject_output == nullptr || result_out == nullptr) {
        return false;
    }
    u32 valid_span_mask = (1u << capture_count) - 1u;
    if (((u32) capture_span_mask & ~valid_span_mask) != 0 ||
        (capture_span_mask != 0 &&
         (capture_starts == nullptr || capture_ends == nullptr))) {
        return false;
    }
    for (u32 i = 0; i < capture_count; i++) {
        if (capture_outputs[i] == nullptr || requests[i].kind > MAL_REGEXP_PROJECT_NAMED_CAPTURE ||
            (requests[i].kind == MAL_REGEXP_PROJECT_NAMED_CAPTURE && requests[i].name == nullptr)) {
            return false;
        }
    }
    if ((!locked_identity && !mal_value_is_string(string)) ||
        (!locked_identity &&
         (!mal_value_is_native_function_object(callee) ||
          mal_native_function_object_callback(
              mal_value_to_native_function_object(callee)) != regexp_proto_exec))) {
        goto guard_miss;
    }
#if MAL_REALMS
    if (!locked_identity && mal_vm_callee_realm(vm, callee) != vm->current_realm) {
        goto guard_miss;
    }
#endif
    // The resolved callee is the intrinsic exec. Its result has own numeric
    // captures even on a subclass or an instance with unrelated properties.
    if (!mal_value_is_regexp_object(regexp)) goto guard_miss;
    MalRegExpObject *receiver = mal_value_to_regexp_object(regexp);

    MalValue values[8];
    for (u32 i = 0; i < capture_count; i++) {
        values[i] = mal_value_new_undefined();
    }
    RegexpCaptureProjection projection = {
        .requests = requests,
        .values = values,
        .count = capture_count,
        .span_mask = capture_span_mask,
        .starts = capture_starts,
        .ends = capture_ends,
        .match_start = nullptr,
        .match_end = nullptr,
    };
    MalValue subject = string;
    MalValue result;
    i64 last_index;
    // As in the exec call form, a string subject and a plain lastIndex run no
    // JavaScript, so nothing collects while the projected values sit in C locals.
    if (mal_value_is_string(string) && regexp_plain_last_index(vm, regexp, &last_index)) {
        result = regexp_builtin_exec_at(
            vm, receiver, regexp, mal_value_to_string(string),
            REGEXP_BUILTIN_EXEC_CAPTURE_PROJECTION, last_index, &projection);
    } else {
        result = regexp_exec_capture_projection_rooted(
            vm, callee, regexp, receiver, &subject, &projection);
    }
    bool threw = regexp_threw(vm);
    for (u32 i = 0; i < capture_count; i++) {
        *capture_outputs[i] = threw ? mal_value_new_undefined() : values[i];
    }
    *result_out = threw ? mal_value_new_undefined() : result;
    *subject_output = !threw && mal_value_is_boolean(result)
        ? subject
        : mal_value_new_undefined();
    return true;

guard_miss:
    // A previous loop iteration may have populated these permanent compiled-
    // frame roots. Release them before generic fallback can allocate or collect.
    for (u32 i = 0; i < capture_count; i++) {
        *capture_outputs[i] = mal_value_new_undefined();
    }
    *subject_output = mal_value_new_undefined();
    return false;
}

bool mal_regexp_exec_capture_projection(
    MalVm *vm,
    MalValue callee,
    MalValue regexp,
    MalValue string,
    const MalRegExpProjectionRequest *requests,
    MalValue **capture_outputs,
    u32 capture_count,
    u8 capture_span_mask,
    i32 *capture_starts,
    i32 *capture_ends,
    MalValue *subject_output,
    MalValue *result_out
) {
    return regexp_exec_capture_projection_impl(
        vm, false, callee, regexp, string, requests, capture_outputs,
        capture_count, capture_span_mask, capture_starts, capture_ends,
        subject_output, result_out);
}

void mal_regexp_exec_capture_projection_locked(
    MalVm *vm,
    MalValue regexp,
    MalValue string,
    const MalRegExpProjectionRequest *requests,
    MalValue **capture_outputs,
    u32 capture_count,
    u8 capture_span_mask,
    i32 *capture_starts,
    i32 *capture_ends,
    MalValue *subject_output,
    MalValue *result_out
) {
    bool handled = regexp_exec_capture_projection_impl(
        vm, true, mal_value_new_undefined(), regexp, string, requests,
        capture_outputs, capture_count, capture_span_mask, capture_starts,
        capture_ends, subject_output, result_out);
    assert(handled);
    (void) handled;
}

MalValue mal_regexp_materialize_capture_span(
    MalVm *vm, MalValue string, i32 start, i32 end
) {
    assert(mal_value_is_string(string));
    assert(start >= 0 && end >= start &&
           (usize) end <= mal_string_length(mal_value_to_string(string)));
    return regexp_substring(vm, mal_value_to_string(string), start, end);
}

int mal_regexp_try_exact_iterator_capture_projection(
    MalVm *vm, MalValue iterator_value, MalValue next_method,
    const u32 *capture_indices, MalValue **capture_outputs, u32 capture_count,
    i32 *capture_starts, i32 *capture_ends, MalValue *subject_output,
    MalValue *value_out, bool *done_out
) {
    if (capture_count == 0 || capture_count > 8 || capture_indices == nullptr ||
        capture_outputs == nullptr || capture_starts == nullptr ||
        capture_ends == nullptr || subject_output == nullptr ||
        value_out == nullptr || done_out == nullptr) {
        return 0;
    }
    for (u32 i = 0; i < capture_count; i++) {
        if (capture_outputs[i] == nullptr || capture_indices[i] == 0 ||
            (i > 0 && capture_indices[i - 1] >= capture_indices[i])) {
            return 0;
        }
        *capture_outputs[i] = mal_value_new_undefined();
        capture_starts[i] = -1;
        capture_ends[i] = -1;
    }
    *subject_output = mal_value_new_undefined();
    *value_out = mal_value_new_undefined();
    *done_out = false;

    if (!mal_value_is_regexp_string_iterator_object(iterator_value) ||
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

    MalRegExpStringIteratorObject *iterator =
        mal_value_to_regexp_string_iterator_object(iterator_value);
    if (!iterator->global) {
        return 0;
    }
    MalRegExpObject *canonical;
    if (!regexp_canonical_instance(vm, iterator->regexp, &canonical)) {
        return 0;
    }
    if (iterator->done) {
        *done_out = true;
        return 1;
    }

    MalCalleeRoots call_roots;
    mal_gc_callee_roots_begin(vm,
        &call_roots, iterator_value, mal_value_new_undefined(),
        next_method, nullptr, 0);
    MalValue roots[8];
    for (u32 i = 0; i < capture_count; i++) {
        roots[i] = mal_value_new_undefined();
    }
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, capture_count);

    i32 match_start = -1;
    i32 match_end = -1;
    RegexpCaptureProjection projection = {
        .indices = capture_indices,
        .values = roots,
        .count = capture_count,
        .span_mask = (u8) ((1u << capture_count) - 1u),
        .starts = capture_starts,
        .ends = capture_ends,
        .match_start = &match_start,
        .match_end = &match_end,
    };

    vm->gc_native_frames++;
    MalValue result = regexp_builtin_exec(
        vm, canonical, iterator->regexp, iterator->string,
        REGEXP_BUILTIN_EXEC_CAPTURE_PROJECTION, false, &projection);
    bool ok = !regexp_threw(vm);
    if (ok && mal_value_is_null(result)) {
        iterator->done = true;
        *done_out = true;
    } else if (ok) {
        if (match_start == match_end) {
            i64 this_index;
            ok = regexp_get_last_index(vm, iterator->regexp, &this_index);
            if (ok) {
                i64 next_index = regexp_advance_string_index(
                    iterator->string, this_index, iterator->unicode);
                ok = regexp_set_last_index(vm, iterator->regexp, next_index);
            }
        }
        if (ok) {
            for (u32 i = 0; i < capture_count; i++) {
                *capture_outputs[i] = roots[i];
            }
            *value_out = result;
            if (mal_value_is_boolean(result)) {
                *subject_output = mal_value_from_string(iterator->string);
            }
        }
    }
    vm->gc_native_frames--;

    mal_gc_unroot(&root_span);
    mal_gc_callee_roots_end(vm, &call_roots);
    return ok ? 1 : -1;
}


MalValue mal_string_match_result_projection(
    MalVm *vm, MalValue callee, MalValue string, MalValue regexp
) {
    MalRegExpObject *canonical;
    i64 last_index;
    if (mal_value_is_native_function_object(callee) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) ==
            mal_builtin_string_match_callback &&
        mal_value_is_string(string) &&
        regexp_canonical_instance(vm, regexp, &canonical) &&
        (canonical->flag_bits & (MAL_REGEXP_JS_GLOBAL | MAL_REGEXP_JS_STICKY)) == 0 &&
        regexp_plain_last_index(vm, regexp, &last_index)) {
        MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]);
        MalPropertyLookup lookup = mal_object_get_own(
            prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_MATCH));
        if (lookup.present && (lookup.desc.flags & MAL_PROPERTY_ACCESSOR) == 0 &&
            mal_value_is_native_function_object(lookup.desc.value) &&
            mal_native_function_object_callback(
                mal_value_to_native_function_object(lookup.desc.value)) == regexp_proto_match
#if MAL_REALMS
            && mal_vm_callee_realm(vm, callee) == vm->current_realm
            && mal_vm_callee_realm(vm, lookup.desc.value) == vm->current_realm
#endif
        ) {
            MalValue result = regexp_builtin_exec_at(
                vm, canonical, regexp, mal_value_to_string(string),
                REGEXP_BUILTIN_EXEC_MATCH_ONLY, last_index, nullptr);
            if (!regexp_threw(vm) && mal_value_is_boolean(result)) {
                MAL_PERF_COUNT(regexp_exec_result_elisions);
            }
            return result;
        }
    }
    MalValue args[] = {regexp};
    return mal_vm_call_cached_value(vm, callee, string, args, 1);
}

MalValue mal_regexp_exec_result_projection(
    MalVm *vm, MalValue callee, MalValue regexp, MalValue string
) {
    MalValue args[1] = {string};
    // The captured exec only observes the RegExp brand and lastIndex; unrelated
    // prototype mutations do not change its authority or matching algorithm.
    if (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != regexp_proto_exec ||
        !mal_value_is_regexp_object(regexp)
#if MAL_REALMS
        || mal_vm_callee_realm(vm, callee) != vm->current_realm
#endif
    ) {
        return mal_vm_call_cached_value(vm, callee, regexp, args, 1);
    }
    MalValue result = mal_value_new_undefined();
    i64 last_index;
    // As in the exec call form, a string subject and a plain lastIndex run no
    // JavaScript, so nothing needs a root.
    if (mal_value_is_string(string) && regexp_plain_last_index(vm, regexp, &last_index)) {
        result = regexp_builtin_exec_at(
            vm, mal_value_to_regexp_object(regexp), regexp, mal_value_to_string(string),
            REGEXP_BUILTIN_EXEC_MATCH_ONLY, last_index, nullptr);
    } else {
        MalCalleeRoots roots;
        mal_gc_callee_roots_begin(vm,
            &roots, regexp, mal_value_new_undefined(), callee, args, 1);
        vm->gc_native_frames++;
        MalString *subject;
        if (mal_vm_to_string(vm, args[0], &subject)) {
            args[0] = mal_value_from_string(subject);
            result = regexp_builtin_exec(
                vm, mal_value_to_regexp_object(regexp), regexp, subject,
                REGEXP_BUILTIN_EXEC_MATCH_ONLY, false, nullptr);
        }
        vm->gc_native_frames--;
        mal_gc_callee_roots_end(vm, &roots);
    }
    if (!regexp_threw(vm) && mal_value_is_boolean(result)) {
        MAL_PERF_COUNT(regexp_exec_result_elisions);
    }
    return result;
}

#include "generated/known_native_builtin_regexp_c.inc"
