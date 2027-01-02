#include "builtin_intl.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "ascii.h"
#include "array_object.h"
#include "builtin_date.h"
#include "builtin_iterator.h"
#include "builtin_object.h"
#include "checked_size.h"
#include "ecma_whitespace.h"
#include "builtin_bigint.h"
#include "heap_bigint.h"
#include "mal_number_format.h"
#include "number_text.h"
#include "gc.h"
#include "heap_string.h"
#include "intl_object.h"
#include "intrinsics.h"
#include "mal_i18n.h"
#include "builtin_temporal.h"
#include "language_components.h"
#include "temporal_object.h"
#include "shape.h"
#include "value_ops.h"
#include "utf8.h"
#include "utf16.h"
#include "vm.h"
#include "vm_ops.h"

/*
 * Intl (ECMA-402). The JS-spec glue — option-bag parsing, coercions, locale
 * negotiation, the result-shaping abstract operations — lives here in C; the
 * mal_i18n shim exposes only flat ICU4X primitives. Each service instance is a
 * MalIntlObject carrying an (optional) Rust-owned ICU4X handle + per-kind data.
 */

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Copy a (must-be-ASCII) MalString into a NUL-terminated byte buffer. */
static bool intl_tag_utf8(const MalString *s, byte *buf, usize cap, usize *out_len) {
    usize n = mal_string_length(s);
    if (n + 1 > cap) {
        return false;
    }
    const c16 *units = mal_string_code_units(s);
    for (usize i = 0; i < n; i++) {
        if (units[i] > 0x7F) {
            return false;
        }
        buf[i] = (byte) units[i];
    }
    buf[n] = '\0';
    *out_len = n;
    return true;
}

static bool intl_string_eq_ascii(const MalString *s, const char *ascii) {
    return mal_string_equals_ascii(s, ascii);
}

/** Decode a UTF-8 byte buffer (ICU4X formatter output) into a JS UTF-16 string. */
static MalValue intl_string_from_utf8(MalVm *vm, const byte *raw, usize len) {
    // `byte` is signed char: read each octet unsigned so the lead-byte
    // classification (b < 0x80 / b & 0xE0 / ...) is correct for >= 0x80 bytes.
    // A malformed octet can expand to a surrogate pair, so the buffer is sized
    // for the 2-units-per-byte worst case.
    const unsigned char *bytes = (const unsigned char *) raw;
    usize ascii_len = 0;
    while (ascii_len < len && bytes[ascii_len] < 0x80) {
        ascii_len++;
    }
    if (ascii_len == len) {
        return mal_value_from_string(mal_string_new_ascii(&vm->heap, raw, len));
    }
    c16 stack_units[256];
    usize capacity = 2 * len + 1;
    bool heap_allocated = capacity > countof(stack_units);
    c16 *units = heap_allocated
        ? malloc(sizeof(c16) * capacity)
        : stack_units;
    if (units == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    usize n = 0;
    usize i = 0;
    while (i < len) {
        unsigned char b = bytes[i];
        u32 cp;
        if (b < 0x80) {
            cp = b;
            i += 1;
        } else if ((b & 0xE0) == 0xC0 && i + 1 < len) {
            cp = ((u32) (b & 0x1F) << 6) | (u32) (bytes[i + 1] & 0x3F);
            i += 2;
        } else if ((b & 0xF0) == 0xE0 && i + 2 < len) {
            cp = ((u32) (b & 0x0F) << 12) | ((u32) (bytes[i + 1] & 0x3F) << 6) | (u32) (bytes[i + 2] & 0x3F);
            i += 3;
        } else if ((b & 0xF8) == 0xF0 && i + 3 < len) {
            cp = ((u32) (b & 0x07) << 18) | ((u32) (bytes[i + 1] & 0x3F) << 12) | ((u32) (bytes[i + 2] & 0x3F) << 6) | (u32) (bytes[i + 3] & 0x3F);
            i += 4;
        } else {
            cp = 0xFFFD;
            i += 1;
        }
        if (cp <= 0xFFFF) {
            units[n++] = (c16) cp;
        } else {
            mal_utf16_emit_pair(cp, units + n);
            n += 2;
        }
    }
    MalValue result = mal_value_from_string(mal_string_new_copy(&vm->heap, units, n));
    if (heap_allocated) {
        free(units);
    }
    return result;
}

typedef i32 (*IntlLocaleFn)(const uint8_t *, size_t, uint8_t *, int32_t);

/**
 * Call a (tag -> string) shim function with probe-then-fill. Returns the result
 * MalString, or null with *invalid set when the shim reports -1 (invalid tag).
 */
static MalString *intl_call_locale_fn(MalVm *vm, IntlLocaleFn fn, const MalString *tag, bool *invalid) {
    byte in[320];
    usize in_len;
    *invalid = false;
    if (!intl_tag_utf8(tag, in, sizeof(in), &in_len)) {
        *invalid = true;
        return nullptr;
    }
    byte out[320];
    i32 n = fn(in, in_len, out, (i32) sizeof(out));
    if (n < 0) {
        *invalid = true;
        return nullptr;
    }
    if (n <= (i32) sizeof(out)) {
        return mal_string_new_ascii(&vm->heap, out, (usize) n);
    }
    byte *big = malloc((usize) n);
    fn(in, in_len, big, n);
    MalString *result = mal_string_new_ascii(&vm->heap, big, (usize) n);
    free(big);
    return result;
}

/** Keyword getters distinguish an absent keyword from an explicitly empty value. */
static MalString *intl_locale_field_string(MalVm *vm, const MalString *tag, i32 field) {
    byte in[320];
    usize in_len;
    if (!intl_tag_utf8(tag, in, sizeof(in), &in_len)) {
        return mal_string_new_ascii(&vm->heap, (const byte *) "", 0);
    }
    byte out[sizeof(in)];
    i32 n = mal_i18n_locale_field(in, in_len, field, out, (i32) sizeof(out));
    if (n == MAL_LOCALE_FIELD_ABSENT) return nullptr;
    if (n < 0) {
        return mal_string_new_ascii(&vm->heap, (const byte *) "", 0);
    }
    return mal_string_new_ascii(&vm->heap, out, (usize) (n <= (i32) sizeof(out) ? n : (i32) sizeof(out)));
}

/** Define an enumerable index element on a result array and bump its length. */
static void intl_array_push(MalVm *vm, MalArrayObject *array, u32 index, MalValue value) {
    (void) vm;
    if (mal_array_object_dense_store(array, index, value) ==
        MAL_ARRAY_DENSE_APPLIED) {
        if (index >= mal_array_object_length(array)) {
            array->length = index + 1;
        }
        return;
    }
    (void) mal_array_object_store(array, mal_key_index(index), value);
}

/** Set a configurable, non-writable @@toStringTag on an object. */
static void intl_set_to_string_tag(MalVm *vm, MalObject *object, const char *tag) {
    MalPropertyDesc desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) tag)), MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(object, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &desc);
}

/** Define a configurable accessor `get <name>` on a prototype. */
static void intl_define_getter(MalVm *vm, MalObject *prototype, const char *name, MalNativeFunctionCallback callback) {
    byte display[64];
    snprintf((char *) display, sizeof(display), "get %s", name);
    mal_intrinsic_define_getter(
        vm, prototype, (const byte *) name, display, callback,
        MAL_PROPERTY_CONFIGURABLE);
}

static bool intl_this(MalVm *vm, MalValue this_value, MalIntlKind kind, MalIntlObject **out, const char *what) {
    if (!mal_value_is_intl_object(this_value) || mal_value_to_intl_object(this_value)->kind != kind) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, what);
        return false;
    }
    *out = mal_value_to_intl_object(this_value);
    return true;
}

/** Resolve a prototype from new_target (OrdinaryCreateFromConstructor flavored). */
static MalObject *intl_resolve_prototype(MalVm *vm, MalValue new_target, MalIntrinsic fallback) {
    // Called as a function (or internally, e.g. from localeCompare): use the
    // service's own prototype rather than reading new_target.prototype.
    if (mal_value_is_undefined(new_target)) {
        return mal_value_to_object(vm->intrinsics[fallback]);
    }
    MalObject *prototype;
    return mal_vm_get_prototype_from_constructor(vm, new_target, fallback, &prototype) ? prototype : nullptr;
}

// ---------------------------------------------------------------------------
// CanonicalizeLocaleList + Intl.getCanonicalLocales
// ---------------------------------------------------------------------------

/** Canonicalize one tag (a MalString); returns null + throws RangeError if invalid. */
static MalString *intl_canonicalize(MalVm *vm, const MalString *tag) {
    bool invalid;
    MalString *result = intl_call_locale_fn(vm, mal_i18n_canonicalize_locale, tag, &invalid);
    if (invalid) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Incorrect locale information provided");
        return nullptr;
    }
    return result;
}

static bool intl_array_contains(MalVm *vm, MalArrayObject *array, u32 count, const MalString *needle) {
    (void) vm;
    for (u32 i = 0; i < count; i++) {
        MalValue existing;
        if (mal_array_object_dense_get(array, i, &existing) &&
            mal_value_is_string(existing) &&
            mal_string_equals(mal_value_to_string(existing), needle)) {
            return true;
        }
    }
    return false;
}

/** The locale of the application that fits a canonical tag, with the tag's extensions, or null. */
static MalString *intl_available_locale(MalVm *vm, const MalString *tag) {
    bool unavailable;
    return intl_call_locale_fn(vm, mal_i18n_available_locale, tag, &unavailable);
}

static MalString *intl_default_locale(MalVm *vm) {
    char locale[64] = {0};
    [[maybe_unused]] i32 length = mal_i18n_default_locale((uint8_t *) locale, (i32) sizeof(locale) - 1);
    assert(length > 0 && length < (i32) sizeof(locale));
    return mal_intrinsic_ascii(vm, locale);
}

static MalArrayObject *intl_canonicalize_locale_list(MalVm *vm, MalValue locales, bool available_only) {
    if (mal_value_is_null(locales)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "locale list cannot be null");
        return nullptr;
    }
    MalValue roots[4] = {locales, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));
    roots[1] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    u32 count = 0;
    if (mal_value_is_undefined(roots[0])) goto done;
    if (mal_value_is_string(roots[0]) ||
        (mal_value_is_intl_object(roots[0]) && mal_value_to_intl_object(roots[0])->kind == MAL_INTL_LOCALE)) {
        MalString *tag = mal_value_is_string(roots[0]) ? mal_value_to_string(roots[0]) : mal_value_to_string(mal_value_to_intl_object(roots[0])->data);
        MalString *canonical = intl_canonicalize(vm, tag);
        if (canonical == nullptr) goto failed;
        roots[2] = mal_value_from_string(canonical);
        if (!available_only || intl_available_locale(vm, canonical) != nullptr)
            intl_array_push(vm, mal_value_to_array_object(roots[1]), 0, roots[2]);
        goto done;
    }
    // ToObject: a primitive list reads its length and elements through its wrapper.
    if (!mal_value_is_object(roots[0])) roots[0] = mal_builtin_object_box_primitive(vm, roots[0]);
    MalValue length_value;
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, "length"), &length_value)) goto failed;
    f64 length_number;
    if (!mal_vm_to_number(vm, length_value, &length_number)) goto failed;
    u64 length = (u64) mal_ops_number_to_length(length_number);
    for (u64 i = 0; i < length; i++) {
        MalKey property_key = i < UINT32_MAX ? mal_key_index(i) : mal_key_from_value(mal_value_from_string(mal_ops_to_string(&vm->heap, mal_ops_number_value((f64) i))));
        roots[3] = property_key.value;
        bool present = mal_vm_has_property(vm, roots[0], property_key);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
        if (!present) continue;
        property_key.value = roots[3];
        if (!mal_vm_get_property(vm, roots[0], property_key, &roots[2])) goto failed;
        MalValue element = roots[2];
        if (!mal_value_is_string(element) && !mal_value_is_object(element)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "locale list element must be a String or Object");
            goto failed;
        }
        MalString *tag;
        if (mal_value_is_intl_object(element) && mal_value_to_intl_object(element)->kind == MAL_INTL_LOCALE)
            tag = mal_value_to_string(mal_value_to_intl_object(element)->data);
        else if (!mal_vm_to_string(vm, element, &tag)) goto failed;
        roots[2] = mal_value_from_string(tag);
        MalString *canonical = intl_canonicalize(vm, mal_value_to_string(roots[2]));
        if (canonical == nullptr) goto failed;
        roots[2] = mal_value_from_string(canonical);
        if ((!available_only || intl_available_locale(vm, canonical) != nullptr) &&
            !intl_array_contains(vm, mal_value_to_array_object(roots[1]), count, mal_value_to_string(roots[2])))
            intl_array_push(vm, mal_value_to_array_object(roots[1]), count++, roots[2]);
    }
 done:
    MalArrayObject *result = mal_value_to_array_object(roots[1]);
    mal_gc_unroot(&root_span);
    return result;
 failed:
    mal_gc_unroot(&root_span);
    return nullptr;
}

static MalValue intl_get_canonical_locales(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    MalArrayObject *result = intl_canonicalize_locale_list(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), false);
    if (result == nullptr) {
        return mal_value_new_undefined();
    }
    return mal_value_from_array_object(result);
}

// ---------------------------------------------------------------------------
// Intl.supportedValuesOf
// ---------------------------------------------------------------------------

#include "generated/intl_supported_values.h"

static MalValue intl_supported_values_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    static const struct {
        const char *key;
        const char *values;
    } LISTS[] = {
        {"calendar", INTL_SUPPORTED_CALENDAR},
        {"collation", INTL_SUPPORTED_COLLATION},
        {"currency", INTL_SUPPORTED_CURRENCY},
        {"numberingSystem", INTL_SUPPORTED_NUMBERING_SYSTEM},
        {"timeZone", INTL_SUPPORTED_TIME_ZONE},
        {"unit", INTL_SUPPORTED_UNIT},
    };
    MalString *key;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &key)) {
        return mal_value_new_undefined();
    }
    const char *values = nullptr;
    for (usize i = 0; i < countof(LISTS); i++) {
        if (intl_string_eq_ascii(key, LISTS[i].key)) values = LISTS[i].values;
    }
    if (values == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid key for supportedValuesOf");
        return mal_value_new_undefined();
    }

    MalValue result = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    for (u32 count = 0; *values != '\0'; count++) {
        usize length = strcspn(values, " ");
        MalValue value = mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) values, length));
        intl_array_push(vm, mal_value_to_array_object(result), count, value);
        values += length + (values[length] == ' ');
    }
    mal_gc_unroot(&root);
    return result;
}

void mal_intl_install_supported_values(MalVm *vm) {
    MalObject *intl = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    mal_intrinsic_define_method_n(vm, intl, "supportedValuesOf", 1, intl_supported_values_of);
}

// ---------------------------------------------------------------------------
// Intl.Locale
// ---------------------------------------------------------------------------

static bool intl_option_string(MalVm *vm, MalValue options, const char *name, MalString **out, bool *present);
static bool intl_option_bool(MalVm *vm, MalValue options, const char *name, bool *out, bool *present);
static void intl_resolved_set(MalVm *vm, MalObject *object, const char *name, MalValue value);

static bool intl_ascii_alpha(byte c) { return (c | 0x20) >= 'a' && (c | 0x20) <= 'z'; }
static bool intl_ascii_digit(byte c) { return c >= '0' && c <= '9'; }
static bool intl_ascii_alnum(byte c) { return intl_ascii_alpha(c) || intl_ascii_digit(c); }

/** A string option as ASCII; false (no throw) for a unit no locale subtag can hold. */
static bool intl_option_ascii(MalString *value, char *out, usize cap, usize *len) {
    usize n = mal_string_length(value);
    if (n >= cap) return false;
    for (usize i = 0; i < n; i++) {
        c16 unit = mal_string_code_unit_at(value, i);
        if (unit == 0 || unit > 0x7F) return false;
        out[i] = (char) unit;
    }
    out[n] = '\0';
    *len = n;
    return true;
}

static bool intl_all(const char *s, usize from, usize to, bool (*pred)(byte)) {
    for (usize i = from; i < to; i++) {
        if (!pred((byte) s[i])) return false;
    }
    return true;
}

// unicode_language_subtag, unicode_script_subtag and unicode_region_subtag.
static bool intl_language_subtag(const char *s, usize n) {
    return ((n >= 2 && n <= 3) || (n >= 5 && n <= 8)) && intl_all(s, 0, n, intl_ascii_alpha);
}
static bool intl_script_subtag(const char *s, usize n) {
    return n == 4 && intl_all(s, 0, n, intl_ascii_alpha);
}
static bool intl_region_subtag(const char *s, usize n) {
    return (n == 2 && intl_all(s, 0, n, intl_ascii_alpha)) || (n == 3 && intl_all(s, 0, n, intl_ascii_digit));
}

/** unicode_variant_subtag (- unicode_variant_subtag)*, without duplicates. */
static bool intl_variants_subtags(const char *s, usize n) {
    usize start = 0;
    while (start <= n) {
        usize end = start;
        while (end < n && s[end] != '-') end++;
        usize len = end - start;
        bool ok = ((len >= 5 && len <= 8) && intl_all(s, start, end, intl_ascii_alnum)) ||
            (len == 4 && intl_ascii_digit((byte) s[start]) && intl_all(s, start + 1, end, intl_ascii_alnum));
        if (!ok) return false;
        for (usize prev = 0; prev < start;) {
            usize prev_end = prev;
            while (s[prev_end] != '-') prev_end++;
            if (prev_end - prev == len && strncasecmp(s + prev, s + start, len) == 0) return false;
            prev = prev_end + 1;
        }
        start = end + 1;
    }
    return true;
}

/** The `type` nonterminal: alphanum{3,8} (- alphanum{3,8})*. */
static bool intl_type_subtags(const char *s, usize n) {
    usize start = 0;
    while (start <= n) {
        usize end = start;
        while (end < n && s[end] != '-') end++;
        usize len = end - start;
        if (len < 3 || len > 8 || !intl_all(s, start, end, intl_ascii_alnum)) return false;
        start = end + 1;
    }
    return true;
}

/** Reads a string option for the Locale constructor; `*present` is false when undefined. */
static bool intl_locale_option(MalVm *vm, MalValue options, const char *name, char *out, usize cap, usize *len, bool *present, bool *ascii) {
    MalString *value;
    if (!intl_option_string(vm, options, name, &value, present)) return false;
    *ascii = !*present || intl_option_ascii(value, out, cap, len);
    return true;
}

static MalValue intl_locale_range_error(MalVm *vm) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Incorrect locale information provided");
    return mal_value_new_undefined();
}

// The Unicode-extension keyword options in the order the constructor reads them.
typedef enum { LOCALE_TYPE, LOCALE_FIRST_DAY, LOCALE_HOUR_CYCLE, LOCALE_CASE_FIRST, LOCALE_BOOLEAN } IntlLocaleOptionKind;
static const struct {
    const char *option;
    const char *key;
    IntlLocaleOptionKind kind;
} LOCALE_KEYWORDS[] = {
    {"calendar", "ca", LOCALE_TYPE},
    {"collation", "co", LOCALE_TYPE},
    {"firstDayOfWeek", "fw", LOCALE_FIRST_DAY},
    {"hourCycle", "hc", LOCALE_HOUR_CYCLE},
    {"caseFirst", "kf", LOCALE_CASE_FIRST},
    {"numeric", "kn", LOCALE_BOOLEAN},
    {"numberingSystem", "nu", LOCALE_TYPE},
};

static bool intl_one_of(const char *value, const char *const *values) {
    for (; *values != nullptr; values++) {
        if (strcmp(value, *values) == 0) return true;
    }
    return false;
}

/** Append `text` (of `n` bytes) to the tag buffer; false when it would not fit. */
static bool intl_tag_append(char *buf, usize cap, usize *len, const char *text, usize n) {
    if (*len + n >= cap) return false;
    memcpy(buf + *len, text, n);
    *len += n;
    buf[*len] = '\0';
    return true;
}

static MalValue intl_locale_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.Locale must be called with new");
        return mal_value_new_undefined();
    }

    MalValue tag_arg = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(tag_arg) && !mal_value_is_object(tag_arg)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "locale tag must be a String or Object");
        return mal_value_new_undefined();
    }
    MalString *base_tag;
    if (mal_value_is_intl_object(tag_arg) && mal_value_to_intl_object(tag_arg)->kind == MAL_INTL_LOCALE) {
        base_tag = mal_value_to_string(mal_value_to_intl_object(tag_arg)->data);
    } else if (!mal_vm_to_string(vm, tag_arg, &base_tag)) {
        return mal_value_new_undefined();
    }
    MalValue options = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    if (mal_value_is_null(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.Locale options must be an object");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {mal_value_from_string(base_tag), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();

    // The tag is canonicalized before the options apply, then once more after.
    bool invalid;
    MalString *canonical = intl_call_locale_fn(vm, mal_i18n_canonicalize_locale, base_tag, &invalid);
    if (invalid) {
        intl_locale_range_error(vm);
        goto done;
    }
    roots[1] = mal_value_from_string(canonical);

    // UpdateLanguageId.
    char parts[4][96];
    usize part_len[4];
    static const i32 part_fields[4] = {
        MAL_LOCALE_FIELD_LANGUAGE, MAL_LOCALE_FIELD_SCRIPT, MAL_LOCALE_FIELD_REGION, MAL_LOCALE_FIELD_VARIANTS,
    };
    static const char *const part_options[4] = {"language", "script", "region", "variants"};
    static bool (*const part_valid[4])(const char *, usize) = {
        intl_language_subtag, intl_script_subtag, intl_region_subtag, intl_variants_subtags,
    };
    for (usize i = 0; i < 4; i++) {
        bool present;
        bool ascii;
        if (!intl_locale_option(vm, options, part_options[i], parts[i], sizeof(parts[i]), &part_len[i], &present, &ascii)) {
            goto done;
        }
        if (present) {
            if (!ascii || !part_valid[i](parts[i], part_len[i])) {
                intl_locale_range_error(vm);
                goto done;
            }
            continue;
        }
        MalString *field = intl_locale_field_string(vm, canonical, part_fields[i]);
        if (!intl_option_ascii(field, parts[i], sizeof(parts[i]), &part_len[i])) {
            intl_locale_range_error(vm);
            goto done;
        }
    }
    char tag[400];
    usize tag_len = 0;
    tag[0] = '\0';
    for (usize i = 0; i < 4; i++) {
        if (part_len[i] == 0) continue;
        if ((tag_len > 0 && !intl_tag_append(tag, sizeof(tag), &tag_len, "-", 1)) ||
            !intl_tag_append(tag, sizeof(tag), &tag_len, parts[i], part_len[i])) {
            intl_locale_range_error(vm);
            goto done;
        }
    }

    // The extensions follow the base name in the canonical tag.
    char canonical_ascii[400];
    usize canonical_len;
    MalString *base_name = intl_locale_field_string(vm, canonical, MAL_LOCALE_FIELD_BASE_NAME);
    if (!intl_option_ascii(canonical, canonical_ascii, sizeof(canonical_ascii), &canonical_len)) {
        intl_locale_range_error(vm);
        goto done;
    }
    const char *extensions = canonical_ascii + mal_string_length(base_name);

    // MakeLocaleRecord: each keyword option replaces or adds its -u- keyword.
    char values[countof(LOCALE_KEYWORDS)][96];
    bool set[countof(LOCALE_KEYWORDS)] = {false};
    for (usize k = 0; k < countof(LOCALE_KEYWORDS); k++) {
        usize len = 0;
        if (LOCALE_KEYWORDS[k].kind == LOCALE_BOOLEAN) {
            bool value;
            bool present;
            if (!intl_option_bool(vm, options, LOCALE_KEYWORDS[k].option, &value, &present)) goto done;
            if (present) {
                snprintf(values[k], sizeof(values[k]), "%s", value ? "true" : "false");
                set[k] = true;
            }
            continue;
        }
        bool present;
        bool ascii;
        if (!intl_locale_option(vm, options, LOCALE_KEYWORDS[k].option, values[k], sizeof(values[k]), &len, &present, &ascii)) {
            goto done;
        }
        if (!present) continue;
        static const char *const hour_cycles[] = {"h11", "h12", "h23", "h24", nullptr};
        static const char *const case_firsts[] = {"upper", "lower", "false", nullptr};
        static const char *const weekdays[] = {"sun", "mon", "tue", "wed", "thu", "fri", "sat", "sun"};
        bool valid = ascii;
        switch (LOCALE_KEYWORDS[k].kind) {
            case LOCALE_HOUR_CYCLE: valid = valid && intl_one_of(values[k], hour_cycles); break;
            case LOCALE_CASE_FIRST: valid = valid && intl_one_of(values[k], case_firsts); break;
            case LOCALE_FIRST_DAY:
                // WeekdayToString maps "0" through "7" to weekday names.
                if (valid && len == 1 && values[k][0] >= '0' && values[k][0] <= '7') {
                    snprintf(values[k], sizeof(values[k]), "%s", weekdays[values[k][0] - '0']);
                    len = 3;
                }
                valid = valid && intl_type_subtags(values[k], len);
                break;
            default: valid = valid && intl_type_subtags(values[k], len); break;
        }
        if (!valid) {
            intl_locale_range_error(vm);
            goto done;
        }
        for (usize i = 0; i < len; i++) values[k][i] = (char) ((byte) values[k][i] | (intl_ascii_alpha((byte) values[k][i]) ? 0x20 : 0));
        set[k] = true;
    }

    // Copy the extensions, rewriting the -u- extension (inserted before -x-).
    const char *u_start = nullptr;
    const char *u_end = nullptr;
    const char *x_start = nullptr;
    for (const char *p = extensions; *p != '\0';) {
        const char *token = p + 1;
        const char *token_end = token;
        while (*token_end != '\0' && *token_end != '-') token_end++;
        if (token_end - token == 1) {
            if (u_start != nullptr && u_end == nullptr) u_end = p;
            if (*token == 'x') {
                x_start = p;
                break;
            }
            if (*token == 'u') u_start = p;
        }
        p = token_end;
    }
    if (u_start != nullptr && u_end == nullptr) u_end = x_start != nullptr ? x_start : extensions + strlen(extensions);
    const char *insert_at = u_start != nullptr ? u_start : (x_start != nullptr ? x_start : extensions + strlen(extensions));
    if (!intl_tag_append(tag, sizeof(tag), &tag_len, extensions, (usize) (insert_at - extensions))) {
        intl_locale_range_error(vm);
        goto done;
    }
    bool any_keyword = false;
    for (usize k = 0; k < countof(LOCALE_KEYWORDS); k++) any_keyword |= set[k];
    if (u_start != nullptr || any_keyword) {
        bool ok = intl_tag_append(tag, sizeof(tag), &tag_len, "-u", 2);
        if (u_start != nullptr) {
            // Keep attributes and the keywords the options leave alone.
            const char *p = u_start + 2;
            bool skipping = false;
            while (ok && p < u_end) {
                const char *token = p + 1;
                const char *token_end = token;
                while (token_end < u_end && *token_end != '-') token_end++;
                if (token_end - token == 2) {
                    skipping = false;
                    for (usize k = 0; k < countof(LOCALE_KEYWORDS); k++) {
                        if (set[k] && strncmp(token, LOCALE_KEYWORDS[k].key, 2) == 0) skipping = true;
                    }
                }
                if (!skipping) ok = intl_tag_append(tag, sizeof(tag), &tag_len, p, (usize) (token_end - p));
                p = token_end;
            }
        }
        for (usize k = 0; ok && k < countof(LOCALE_KEYWORDS); k++) {
            if (!set[k]) continue;
            ok = intl_tag_append(tag, sizeof(tag), &tag_len, "-", 1) &&
                intl_tag_append(tag, sizeof(tag), &tag_len, LOCALE_KEYWORDS[k].key, 2) &&
                intl_tag_append(tag, sizeof(tag), &tag_len, "-", 1) &&
                intl_tag_append(tag, sizeof(tag), &tag_len, values[k], strlen(values[k]));
        }
        if (!ok) {
            intl_locale_range_error(vm);
            goto done;
        }
    }
    const char *rest = u_end != nullptr ? u_end : insert_at;
    if (!intl_tag_append(tag, sizeof(tag), &tag_len, rest, strlen(rest))) {
        intl_locale_range_error(vm);
        goto done;
    }

    MalString *assembled = mal_string_new_ascii(&vm->heap, (const byte *) tag, tag_len);
    roots[1] = mal_value_from_string(assembled);
    MalString *final_tag = intl_call_locale_fn(vm, mal_i18n_canonicalize_locale, assembled, &invalid);
    if (invalid) {
        intl_locale_range_error(vm);
        goto done;
    }
    roots[1] = mal_value_from_string(final_tag);
    MalObject *prototype = intl_resolve_prototype(vm, new_target, MAL_INTRINSIC_INTL_LOCALE_PROTOTYPE);
    if (prototype == nullptr) goto done;
    result = mal_value_from_intl_object(
        mal_intl_object_new(&vm->heap, prototype, MAL_INTL_LOCALE, nullptr, mal_value_from_string(final_tag)));
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_locale_field_getter(MalVm *vm, MalValue this_value, i32 field, bool as_bool, bool undef_if_empty) {
    MalIntlObject *locale;
    if (!intl_this(vm, this_value, MAL_INTL_LOCALE, &locale, "Intl.Locale.prototype getter called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalString *value = intl_locale_field_string(vm, mal_value_to_string(locale->data), field);
    if (value == nullptr) return mal_value_new_undefined();
    usize len = mal_string_length(value);
    if (as_bool) {
        return mal_value_new_boolean(len > 0 && !intl_string_eq_ascii(value, "false"));
    }
    if (undef_if_empty && len == 0) {
        return mal_value_new_undefined();
    }
    return mal_value_from_string(value);
}

#define LOCALE_GETTER(fn_name, field_id, as_bool, undef_empty)                                                    \
    static MalValue fn_name(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) { \
        (void) args;                                                                                              \
        (void) arg_count;                                                                                         \
        (void) nt;                                                                                                \
        (void) cl;                                                                                                \
        return intl_locale_field_getter(vm, this_value, field_id, as_bool, undef_empty);                          \
    }

LOCALE_GETTER(intl_locale_get_base_name, MAL_LOCALE_FIELD_BASE_NAME, false, false)
LOCALE_GETTER(intl_locale_get_language, MAL_LOCALE_FIELD_LANGUAGE, false, false)
LOCALE_GETTER(intl_locale_get_script, MAL_LOCALE_FIELD_SCRIPT, false, true)
LOCALE_GETTER(intl_locale_get_region, MAL_LOCALE_FIELD_REGION, false, true)
LOCALE_GETTER(intl_locale_get_variants, MAL_LOCALE_FIELD_VARIANTS, false, true)
LOCALE_GETTER(intl_locale_get_calendar, MAL_LOCALE_FIELD_CALENDAR, false, false)
LOCALE_GETTER(intl_locale_get_collation, MAL_LOCALE_FIELD_COLLATION, false, false)
LOCALE_GETTER(intl_locale_get_hour_cycle, MAL_LOCALE_FIELD_HOUR_CYCLE, false, false)
LOCALE_GETTER(intl_locale_get_case_first, MAL_LOCALE_FIELD_CASE_FIRST, false, false)
LOCALE_GETTER(intl_locale_get_numeric, MAL_LOCALE_FIELD_NUMERIC, true, false)
LOCALE_GETTER(intl_locale_get_numbering_system, MAL_LOCALE_FIELD_NUMBERING_SYSTEM, false, false)
LOCALE_GETTER(intl_locale_get_first_day_of_week, MAL_LOCALE_FIELD_FIRST_DAY_OF_WEEK, false, false)

static MalValue intl_locale_to_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *locale;
    if (!intl_this(vm, this_value, MAL_INTL_LOCALE, &locale, "Intl.Locale.prototype.toString called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    return locale->data;
}

static MalValue intl_locale_transform(MalVm *vm, MalValue this_value, IntlLocaleFn fn) {
    MalIntlObject *locale;
    if (!intl_this(vm, this_value, MAL_INTL_LOCALE, &locale, "Intl.Locale.prototype method called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    bool invalid;
    MalString *result = intl_call_locale_fn(vm, fn, mal_value_to_string(locale->data), &invalid);
    if (invalid) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Incorrect locale information provided");
        return mal_value_new_undefined();
    }
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL_LOCALE_PROTOTYPE]);
    MalIntlObject *out = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_LOCALE, nullptr, mal_value_from_string(result));
    return mal_value_from_intl_object(out);
}

static MalValue intl_locale_maximize(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    return intl_locale_transform(vm, this_value, mal_i18n_locale_maximize);
}

static MalValue intl_locale_minimize(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    return intl_locale_transform(vm, this_value, mal_i18n_locale_minimize);
}

static MalValue intl_locale_preferences(MalVm *vm, MalValue self, i32 restriction, i32 preference) {
    MalIntlObject *locale;
    if (!intl_this(vm, self, MAL_INTL_LOCALE, &locale,
            "Intl.Locale.prototype method called on incompatible receiver")) return mal_value_new_undefined();
    MalString *tag = mal_value_to_string(locale->data);
    MalArrayObject *result = mal_intrinsic_new_array(vm, 0);
    MalValue roots[] = {self, mal_value_from_array_object(result), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalString *restricted = intl_locale_field_string(vm, tag, restriction);
    if (restricted != nullptr) {
        roots[2] = mal_value_from_string(restricted);
        intl_array_push(vm, result, 0, roots[2]);
    } else {
        MalString *list = intl_locale_field_string(vm, tag, preference);
        roots[2] = mal_value_from_string(list);
        usize length = mal_string_length(list);
        u32 count = 0;
        for (usize start = 0, end; start < length; start = end + 1) {
            end = start;
            while (end < length && mal_string_code_unit_at(list, end) != ' ') end++;
            MalString *name = mal_string_new_slice(&vm->heap, list, start, end - start);
            roots[3] = mal_value_from_string(name);
            intl_array_push(vm, result, count++, roots[3]);
        }
        if (preference == MAL_LOCALE_FIELD_PREFERRED_CALENDARS && count == 0) intl_array_push(vm, result, 0, mal_value_from_string(mal_intrinsic_ascii(vm, "gregory")));
    }
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue intl_locale_get_calendars(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return intl_locale_preferences(vm, self, MAL_LOCALE_FIELD_CALENDAR, MAL_LOCALE_FIELD_PREFERRED_CALENDARS);
}

static MalValue intl_locale_get_collations(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return intl_locale_preferences(vm, self, MAL_LOCALE_FIELD_COLLATION, MAL_LOCALE_FIELD_PREFERRED_COLLATIONS);
}

static MalValue intl_locale_get_numbering_systems(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return intl_locale_preferences(vm, self, MAL_LOCALE_FIELD_NUMBERING_SYSTEM, MAL_LOCALE_FIELD_PREFERRED_NUMBERING);
}

static MalValue intl_locale_get_hour_cycles(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalIntlObject *locale;
    if (!intl_this(vm, self, MAL_INTL_LOCALE, &locale,
            "Intl.Locale.prototype.getHourCycles called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalValue cycle = mal_value_from_string(intl_locale_field_string(
        vm, mal_value_to_string(locale->data), MAL_LOCALE_FIELD_PREFERRED_HOUR_CYCLE));
    MalRootSpan root;
    mal_gc_root(&root, &cycle, 1);
    MalArrayObject *result = mal_intrinsic_new_array(vm, 0);
    intl_array_push(vm, result, 0, cycle);
    mal_gc_unroot(&root);
    return mal_value_from_array_object(result);
}

#include "generated/intl_region_time_zones.h"

static MalValue intl_locale_get_time_zones(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalIntlObject *locale;
    if (!intl_this(vm, self, MAL_INTL_LOCALE, &locale,
            "Intl.Locale.prototype.getTimeZones called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalString *region = intl_locale_field_string(vm, mal_value_to_string(locale->data), MAL_LOCALE_FIELD_REGION);
    if (mal_string_length(region) == 0) return mal_value_new_undefined();

    // ICU returns a canonical region: two uppercase ASCII letters or three digits.
    const char *zones = nullptr;
    if (mal_string_length(region) == 2) {
        const c16 *units = mal_string_code_units(region);
        zones = intl_region_time_zones[units[0] - 'A'][units[1] - 'A'];
    }
    MalArrayObject *result = mal_intrinsic_new_array(vm, 0);
    MalValue roots[] = {mal_value_from_array_object(result), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (u32 i = 0; zones != nullptr && *zones != '\0'; i++) {
        usize len = strlen(zones);
        roots[1] = mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) zones, len));
        intl_array_push(vm, result, i, roots[1]);
        zones += len + 1;
    }
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue intl_locale_get_week_info(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue cl) {
    (void) args; (void) argc; (void) nt; (void) cl;
    MalIntlObject *locale;
    if (!intl_this(vm, self, MAL_INTL_LOCALE, &locale,
            "Intl.Locale.prototype.getWeekInfo called on incompatible receiver")) return mal_value_new_undefined();
    byte tag[320];
    usize len;
    MalI18nWeekInfo week = {0};
    if (intl_tag_utf8(mal_value_to_string(locale->data), tag, sizeof(tag), &len))
        week = mal_i18n_locale_week_info(tag, len);
    if (week.first_day == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not resolve locale week data");
        return mal_value_new_undefined();
    }
    MalArrayObject *weekend = mal_intrinsic_new_array(vm, 0);
    MalValue roots[] = {mal_value_from_array_object(weekend), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (i32 day = 1; day <= 7; day++)
        if (week.weekend & (1u << (day - 1))) intl_array_push(vm, weekend, mal_array_object_length(weekend), mal_value_from_i32(day));
    MalObject *result = mal_intrinsic_new_object(vm);
    roots[1] = mal_value_from_object(result);
    intl_resolved_set(vm, result, "firstDay", mal_value_from_i32(week.first_day));
    intl_resolved_set(vm, result, "weekend", roots[0]);
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue intl_locale_get_text_info(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *locale;
    if (!intl_this(vm, this_value, MAL_INTL_LOCALE, &locale, "Intl.Locale.prototype.getTextInfo called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    byte tag[320];
    usize tag_len;
    i32 direction = intl_tag_utf8(mal_value_to_string(locale->data), tag, sizeof(tag), &tag_len)
        ? mal_i18n_locale_direction((const uint8_t *) tag, tag_len) : -1;
    MalObject *info = mal_intrinsic_new_object(vm);
    MalValue rooted = mal_value_from_object(info);
    MalRootSpan root;
    mal_gc_root(&root, &rooted, 1);
    intl_resolved_set(vm, info, "direction", direction < 0 ? mal_value_new_undefined() :
        mal_value_from_string(mal_intrinsic_ascii(vm, direction == 1 ? "rtl" : "ltr")));
    mal_gc_unroot(&root);
    return rooted;
}

static void intl_install_locale(MalVm *vm, MalObject *intl_object) {
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "Locale"), 1, intl_locale_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_LOCALE_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_LOCALE_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_LOCALE_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_LOCALE_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.Locale");

    mal_intrinsic_define_method_n(vm, prototype, "toString", 0, intl_locale_to_string);
    mal_intrinsic_define_method_n(vm, prototype, "maximize", 0, intl_locale_maximize);
    mal_intrinsic_define_method_n(vm, prototype, "minimize", 0, intl_locale_minimize);
    mal_intrinsic_define_method_n(vm, prototype, "getCalendars", 0, intl_locale_get_calendars);
    mal_intrinsic_define_method_n(vm, prototype, "getCollations", 0, intl_locale_get_collations);
    mal_intrinsic_define_method_n(vm, prototype, "getNumberingSystems", 0, intl_locale_get_numbering_systems);
    mal_intrinsic_define_method_n(vm, prototype, "getHourCycles", 0, intl_locale_get_hour_cycles);
    mal_intrinsic_define_method_n(vm, prototype, "getTimeZones", 0, intl_locale_get_time_zones);
    mal_intrinsic_define_method_n(vm, prototype, "getWeekInfo", 0, intl_locale_get_week_info);
    mal_intrinsic_define_method_n(vm, prototype, "getTextInfo", 0, intl_locale_get_text_info);

    intl_define_getter(vm, prototype, "baseName", intl_locale_get_base_name);
    intl_define_getter(vm, prototype, "language", intl_locale_get_language);
    intl_define_getter(vm, prototype, "script", intl_locale_get_script);
    intl_define_getter(vm, prototype, "region", intl_locale_get_region);
    intl_define_getter(vm, prototype, "variants", intl_locale_get_variants);
    intl_define_getter(vm, prototype, "calendar", intl_locale_get_calendar);
    intl_define_getter(vm, prototype, "collation", intl_locale_get_collation);
    intl_define_getter(vm, prototype, "hourCycle", intl_locale_get_hour_cycle);
    intl_define_getter(vm, prototype, "caseFirst", intl_locale_get_case_first);
    intl_define_getter(vm, prototype, "numeric", intl_locale_get_numeric);
    intl_define_getter(vm, prototype, "numberingSystem", intl_locale_get_numbering_system);
    intl_define_getter(vm, prototype, "firstDayOfWeek", intl_locale_get_first_day_of_week);

    mal_intrinsic_define_data(vm, intl_object, "Locale", vm->intrinsics[MAL_INTRINSIC_INTL_LOCALE_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

// ---------------------------------------------------------------------------
// Shared option + locale-resolution helpers (used by the formatter services)
// ---------------------------------------------------------------------------

/** GetOption(options, name, "string"): false on a pending throw. Reads through a
 * primitive's prototype chain too (CoerceOptionsToObject semantics); only a
 * null/undefined options bag is treated as "no options present". */
static bool intl_option_string(MalVm *vm, MalValue options, const char *name, MalString **out, bool *present) {
    *present = false;
    if (mal_value_is_undefined(options) || mal_value_is_null(options)) {
        return true;
    }
    MalValue value;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, name), &value)) {
        return false;
    }
    if (mal_value_is_undefined(value)) {
        return true;
    }
    if (!mal_vm_to_string(vm, value, out)) {
        return false;
    }
    *present = true;
    return true;
}

/** GetOption(options, name, "boolean"). Reads through a primitive's prototype
 * chain too; only a null/undefined options bag is "no options present". */
static bool intl_option_bool(MalVm *vm, MalValue options, const char *name, bool *out, bool *present) {
    *present = false;
    *out = false;
    if (mal_value_is_undefined(options) || mal_value_is_null(options)) {
        return true;
    }
    MalValue value;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, name), &value)) {
        return false;
    }
    if (mal_value_is_undefined(value)) {
        return true;
    }
    *out = mal_value_is_truthy(value);
    *present = true;
    return true;
}

static i32 intl_option_enum_index(
    MalVm *vm, MalValue options, const char *name, const char *const *values, usize value_count, i32 fallback, bool *ok
) {
    *ok = true;
    bool present;
    MalString *value = nullptr;
    if (!intl_option_string(vm, options, name, &value, &present)) {
        *ok = false;
        return -1;
    }
    if (!present || value == nullptr) {
        return fallback;
    }
    for (usize i = 0; i < value_count; i++) {
        if (intl_string_eq_ascii(value, values[i])) {
            return (i32) i;
        }
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid option value");
    *ok = false;
    return -1;
}

static MalString *intl_option_enum(
    MalVm *vm, MalValue options, const char *name, const char *const *values, usize value_count, const char *fallback, bool *ok
) {
    i32 index = intl_option_enum_index(vm, options, name, values, value_count, -1, ok);
    if (!*ok) return nullptr;
    const char *value = index < 0 ? fallback : values[index];
    return value == nullptr ? nullptr : mal_intrinsic_ascii(vm, (const byte *) value);
}

/**
 * IsWellFormedUnicodeBcp47TypeNonterminal: one or more "-"-separated segments of
 * 3..8 alphanumerics (the `type` production used for numberingSystem/calendar/
 * collation options).
 */
static bool intl_is_valid_unicode_type(const MalString *s) {
    usize n = mal_string_length(s);
    const c16 *u = mal_string_code_units(s);
    usize seg = 0;
    usize i = 0;
    while (i <= n) {
        if (i == n || u[i] == '-') {
            if (seg < 3 || seg > 8) {
                return false;
            }
            seg = 0;
            i++;
            continue;
        }
        c16 c = u[i];
        bool alnum = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');
        if (!alnum) {
            return false;
        }
        seg++;
        i++;
    }
    return n > 0;
}

/**
 * GetOptionsObject(options): undefined -> a fresh options object; an Object ->
 * itself; any other value -> TypeError. Returns false with a pending throw.
 */
static bool intl_get_options_object(MalVm *vm, MalValue options, MalValue *out) {
    if (mal_value_is_undefined(options)) {
        // OrdinaryObjectCreate(null): a null-prototype bag so option reads do not
        // observe getters installed on Object.prototype.
        *out = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        return true;
    }
    if (mal_value_is_object(options)) {
        *out = options;
        return true;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "options must be an object");
    return false;
}

/** GetOption(options, "localeMatcher", «"lookup","best fit"», "best fit"); value ignored. */
static bool intl_check_locale_matcher(MalVm *vm, MalValue options) {
    static const char *const values[] = {"lookup", "best fit"};
    bool ok;
    (void) intl_option_enum_index(vm, options, "localeMatcher", values, countof(values), 1, &ok);
    return ok;
}

/**
 * Shared `<Service>.supportedLocalesOf(locales, options)`: CanonicalizeLocaleList
 * then validate the options bag (null -> TypeError; localeMatcher validated).
 * Keep canonical request order among the locales of the application.
 */
static MalValue intl_supported_locales_of_impl(MalVm *vm, const MalValue *args, i32 arg_count) {
    MalArrayObject *result = intl_canonicalize_locale_list(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), true);
    if (result == nullptr) {
        return mal_value_new_undefined();
    }
    MalValue options = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    if (mal_value_is_null(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "options must be an object");
        return mal_value_new_undefined();
    }
    if (!intl_check_locale_matcher(vm, options)) {
        return mal_value_new_undefined();
    }
    return mal_value_from_array_object(result);
}

/** ResolveLocale (simplified): the first requested locale the application has, else its default. */
static MalString *intl_resolve_locale(MalVm *vm, MalValue locales) {
    if (mal_value_is_undefined(locales)) return intl_default_locale(vm);
    MalString *requested;
    if (mal_value_is_string(locales)) {
        requested = intl_canonicalize(vm, mal_value_to_string(locales));
        if (requested == nullptr) return nullptr;
    } else if (mal_value_is_intl_object(locales) &&
        mal_value_to_intl_object(locales)->kind == MAL_INTL_LOCALE) {
        requested = mal_value_to_string(mal_value_to_intl_object(locales)->data);
    } else {
        MalArrayObject *list = intl_canonicalize_locale_list(vm, locales, true);
        if (list == nullptr) return nullptr;
        MalValue first;
        if (!mal_array_object_dense_get(list, 0, &first) || !mal_value_is_string(first)) return intl_default_locale(vm);
        requested = mal_value_to_string(first);
    }
    MalString *available = intl_available_locale(vm, requested);
    return available == nullptr ? intl_default_locale(vm) : available;
}

/** ResolveLocale for a service without relevant extension keys, whose locale has no extensions. */
static MalString *intl_resolve_base_locale(MalVm *vm, MalValue locales) {
    MalString *locale = intl_resolve_locale(vm, locales);
    if (locale == nullptr) return nullptr;
    const c16 *units = mal_string_code_units(locale);
    usize length = mal_string_length(locale);
    for (usize i = 2; i + 2 < length; i++) {
        if (units[i] == '-' && units[i + 2] == '-') return mal_string_new_slice(&vm->heap, locale, 0, i);
    }
    return locale;
}

/** Case mapping needs no locale data, so it follows the first requested locale even when the application lacks it. */
static bool intl_case_locale(MalVm *vm, MalValue locales, MalUnicodeLocale *locale) {
    MalArrayObject *list = intl_canonicalize_locale_list(vm, locales, false);
    if (list == nullptr) return false;
    MalValue first;
    MalString *tag = mal_array_object_dense_get(list, 0, &first) && mal_value_is_string(first)
        ? mal_value_to_string(first) : intl_default_locale(vm);
    const c16 *units = mal_string_code_units(tag);
    usize length = mal_string_length(tag);
    *locale = MAL_UNICODE_LOCALE_ROOT;
    if (length >= 2 && (length == 2 || units[2] == '-')) {
        if ((units[0] == 't' && units[1] == 'r') || (units[0] == 'a' && units[1] == 'z')) *locale = MAL_UNICODE_LOCALE_TURKIC;
        else if (units[0] == 'l' && units[1] == 't') *locale = MAL_UNICODE_LOCALE_LITHUANIAN;
    }
    return true;
}

static void intl_resolved_set(MalVm *vm, MalObject *object, const char *name, MalValue value) {
    MalPropertyDesc desc = mal_intrinsic_data_desc(value, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(object, mal_intrinsic_static_string_key(vm, name), &desc);
}

/** Read an engine-owned Intl metadata object's exact own data slot. */
static bool intl_data_get_key(MalValue data, MalKey key, MalValue *out) {
    if (!mal_value_is_object(data)) {
        return false;
    }
    MalPropertyLookup lookup = mal_object_get_own(
        mal_value_to_object(data), key);
    if (!lookup.present || (lookup.desc.flags & MAL_PROPERTY_ACCESSOR)) {
        return false;
    }
    *out = lookup.desc.value;
    return true;
}

static bool intl_data_get(
    MalVm *vm, MalValue data, const char *name, MalValue *out) {
    return intl_data_get_key(
        data, mal_intrinsic_string_key(vm, name), out);
}

/** A fresh object copying the named keys out of an instance's stored template. */
static MalValue intl_resolved_copy(MalVm *vm, MalValue template_value, const char *const *keys, usize key_count) {
    assert(key_count <= MAL_SHAPE_MAX_INLINE_SLOTS);
    MalString *shape_keys[MAL_SHAPE_MAX_INLINE_SLOTS];
    MalValue values[MAL_SHAPE_MAX_INLINE_SLOTS];
    u32 count = 0;
    for (usize i = 0; i < key_count; i++) {
        MalKey key = mal_intrinsic_string_key(vm, keys[i]);
        MalValue value = mal_value_new_undefined();
        (void) intl_data_get_key(template_value, key, &value);
        // Omit keys the instance never set (e.g. an unspecified dateStyle).
        if (!mal_value_is_undefined(value)) {
            shape_keys[count] = mal_value_to_string(key.value);
            values[count++] = value;
        }
    }
    if (count == 0) {
        return mal_value_from_object(mal_intrinsic_new_object(vm));
    }
    MalShape *shape = mal_shape_from_string_keys(
        &vm->heap, shape_keys, count);
    return mal_vm_create_object_shaped(vm, shape, values, count);
}

/** CoerceOptionsToObject: undefined creates a null-prototype bag; all other
 * non-null values pass through ToObject. */
static bool intl_coerce_options_to_object(MalVm *vm, MalValue options, MalValue *out) {
    if (mal_value_is_undefined(options)) {
        *out = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        return true;
    }
    if (mal_value_is_null(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "options must not be null");
        return false;
    }
    *out = mal_value_is_object(options) ? options : mal_builtin_object_box_primitive(vm, options);
    return true;
}

/** DefaultNumberOption for the integer digit options supported by the backend. */
static bool intl_number_option(MalVm *vm, MalValue value, i32 minimum, i32 maximum, i32 *out, bool *present) {
    if (mal_value_is_undefined(value)) {
        *present = false;
        return true;
    }
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) {
        return false;
    }
    if (!isfinite(number) || number < minimum || number > maximum) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "number option out of range");
        return false;
    }
    *present = true;
    *out = (i32) floor(number);
    return true;
}

static const char *const NOTATIONS[] = {"standard", "scientific", "engineering", "compact"};
static const char *const COMPACT_DISPLAYS[] = {"short", "long"};
static const char *const CURRENCY_DISPLAYS[] = {"code", "symbol", "narrowSymbol", "name"};
static const char *const CURRENCY_SIGNS[] = {"standard", "accounting"};
static const char *const INTL_ROUNDING_MODES[] = {"halfExpand", "ceil", "floor", "expand", "trunc", "halfCeil", "halfFloor", "halfTrunc", "halfEven"};
static const char *const INTL_ROUNDING_PRIORITIES[] = {"auto", "morePrecision", "lessPrecision"};

// Raw digit values stay rooted until the later option getters and coercions finish.
static bool intl_number_format_digits(
    MalVm *vm, MalValue options, i32 minimum_default, i32 maximum_default, bool compact, i32 *minimum_integer, i32 *minimum_fraction, i32 *maximum_fraction,
    i32 *minimum_significant, i32 *maximum_significant,
    i32 *rounding_code, i32 *increment, i32 *priority_code, bool *strip_zero
) {
    MalValue roots[7] = {options, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool result = false, present;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, "minimumIntegerDigits"), &roots[1]) || !intl_number_option(vm, roots[1], 1, 21, minimum_integer, &present)) goto done;
    if (!present) *minimum_integer = 1;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, "minimumFractionDigits"), &roots[2]) ||
        !mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, "maximumFractionDigits"), &roots[3]) ||
        !mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, "minimumSignificantDigits"), &roots[4]) ||
        !mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, "maximumSignificantDigits"), &roots[5]) ||
        !mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, "roundingIncrement"), &roots[6])) goto done;
    if (!intl_number_option(vm, roots[6], 1, 5000, increment, &present)) goto done;
    if (!present) *increment = 1;
    static const i32 INCREMENTS[] = {1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 2500, 5000};
    bool valid_increment = false;
    for (usize i = 0; i < countof(INCREMENTS); i++) valid_increment |= *increment == INCREMENTS[i];
    if (!valid_increment) { mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid roundingIncrement"); goto done; }
    bool ok;
    *rounding_code = intl_option_enum_index(vm, options, "roundingMode", INTL_ROUNDING_MODES, countof(INTL_ROUNDING_MODES), 0, &ok);
    if (!ok) goto done;
    *priority_code = intl_option_enum_index(vm, options, "roundingPriority", INTL_ROUNDING_PRIORITIES, countof(INTL_ROUNDING_PRIORITIES), 0, &ok);
    if (!ok) goto done;
    static const char *const ZEROS[] = {"auto", "stripIfInteger"};
    i32 trailing = intl_option_enum_index(vm, options, "trailingZeroDisplay", ZEROS, countof(ZEROS), 0, &ok);
    if (!ok) goto done;
    *strip_zero = trailing == 1;
    bool significant = !mal_value_is_undefined(roots[4]) || !mal_value_is_undefined(roots[5]) || *priority_code != 0;
    bool fraction = !significant || *priority_code != 0;
    bool compact_default = compact && !significant && mal_value_is_undefined(roots[2]) && mal_value_is_undefined(roots[3]);
    if (compact_default) {
        *minimum_significant = 1;
        *maximum_significant = 2;
        *minimum_fraction = *maximum_fraction = 0;
        *priority_code = 1;
    } else if (significant) {
        bool minimum_present, maximum_present;
        if (!intl_number_option(vm, roots[4], 1, 21, minimum_significant, &minimum_present)) goto done;
        if (!minimum_present) *minimum_significant = 1;
        if (!intl_number_option(vm, roots[5], *minimum_significant, 21, maximum_significant, &maximum_present)) goto done;
        if (!maximum_present) *maximum_significant = 21;
    }
    if (fraction && !compact_default) {
        bool minimum_present, maximum_present;
        if (!intl_number_option(vm, roots[2], 0, 100, minimum_fraction, &minimum_present) || !intl_number_option(vm, roots[3], 0, 100, maximum_fraction, &maximum_present)) goto done;
        if (*increment != 1) maximum_default = minimum_default;
        if (!minimum_present) *minimum_fraction = maximum_present && *maximum_fraction < minimum_default ? *maximum_fraction : minimum_default;
        if (!maximum_present) *maximum_fraction = *minimum_fraction > maximum_default ? *minimum_fraction : maximum_default;
        if (*minimum_fraction > *maximum_fraction) { mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "minimumFractionDigits exceeds maximumFractionDigits"); goto done; }
    }
    if (*increment != 1) {
        if (significant || compact_default) { mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "roundingIncrement requires fraction precision"); goto done; }
        if (*minimum_fraction != *maximum_fraction) { mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "roundingIncrement requires equal fraction digits"); goto done; }
    }
    result = true;
 done:
    mal_gc_unroot(&root);
    return result;
}


static MalValue intl_collator_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    MalValue roots[6] = {
        arg_count > 0 ? args[0] : mal_value_new_undefined(),
        arg_count > 1 ? args[1] : mal_value_new_undefined(), new_target,
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalString *locale = intl_resolve_locale(vm, roots[0]);
    if (locale == nullptr) {
        goto done;
    }

    roots[3] = mal_value_from_string(locale);
    if (!intl_coerce_options_to_object(vm, roots[1], &roots[1])) goto done;
    static const char *const USAGES[] = {"sort", "search"};
    static const char *const CASE_FIRST_VALUES[] = {"false", "upper", "lower"};
    static const char *const SENSITIVITIES[] = {"base", "accent", "case", "variant"};
    bool ok;
    bool present;
    i32 usage = intl_option_enum_index(vm, roots[1], "usage", USAGES, countof(USAGES), 0, &ok);
    if (!ok || !intl_check_locale_matcher(vm, roots[1])) goto done;
    MalString *collation = nullptr;
    if (!intl_option_string(vm, roots[1], "collation", &collation, &present)) goto done;
    if (collation != nullptr && !intl_is_valid_unicode_type(collation)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid collation");
        goto done;
    }
    if (collation != nullptr) roots[4] = mal_value_from_string(collation);
    bool numeric;
    bool numeric_present;
    if (!intl_option_bool(vm, roots[1], "numeric", &numeric, &numeric_present)) goto done;
    i32 case_first = intl_option_enum_index(vm, roots[1], "caseFirst", CASE_FIRST_VALUES, countof(CASE_FIRST_VALUES), -1, &ok);
    if (!ok) goto done;
    i32 sensitivity = intl_option_enum_index(vm, roots[1], "sensitivity", SENSITIVITIES, countof(SENSITIVITIES), 3, &ok);
    if (!ok) goto done;
    bool ignore_punctuation;
    bool ignore_present;
    if (!intl_option_bool(vm, roots[1], "ignorePunctuation", &ignore_punctuation, &ignore_present)) goto done;

    byte locale_buf[160];
    byte collation_buf[64];
    usize locale_len;
    // A longer collation is none that ICU knows.
    usize collation_len = 0;
    if (!intl_tag_utf8(mal_value_to_string(roots[3]), locale_buf, sizeof(locale_buf), &locale_len)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid locale");
        goto done;
    }
    if (collation != nullptr && !intl_tag_utf8(mal_value_to_string(roots[4]), collation_buf, sizeof(collation_buf), &collation_len)) collation_len = 0;
    static const i32 STRENGTHS[] = {0, 1, 0, 2};
    static const i32 CASE_FIRST_CODES[] = {3, 1, 2};
    MalI18nCollatorResolved resolved;
    void *handle = mal_i18n_collator_new(
        locale_buf, locale_len, collation_buf, collation_len, usage, STRENGTHS[sensitivity], sensitivity == 2,
        numeric_present ? (numeric ? 1 : 2) : 0, case_first < 0 ? 0 : CASE_FIRST_CODES[case_first],
        ignore_present ? (ignore_punctuation ? 1 : 2) : 0, &resolved);
    if (handle == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not create collator for locale");
        goto done;
    }

    roots[5] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *data = mal_value_to_object(roots[5]);
    intl_resolved_set(vm, data, "locale", mal_value_from_string(mal_string_new_ascii(&vm->heap, resolved.locale, resolved.locale_len)));
    intl_resolved_set(vm, data, "usage", mal_value_from_string(mal_intrinsic_static_ascii(vm, USAGES[usage])));
    intl_resolved_set(vm, data, "sensitivity", mal_value_from_string(mal_intrinsic_static_ascii(vm, SENSITIVITIES[sensitivity])));
    intl_resolved_set(vm, data, "ignorePunctuation", mal_value_new_boolean(resolved.ignore_punctuation != 0));
    intl_resolved_set(vm, data, "collation", mal_value_from_string(mal_string_new_ascii(&vm->heap, resolved.collation, resolved.collation_len)));
    intl_resolved_set(vm, data, "numeric", mal_value_new_boolean(resolved.numeric != 0));
    intl_resolved_set(vm, data, "caseFirst", mal_value_from_string(mal_intrinsic_static_ascii(vm, CASE_FIRST_VALUES[resolved.case_first])));

    MalObject *prototype = intl_resolve_prototype(vm, roots[2], MAL_INTRINSIC_INTL_COLLATOR_PROTOTYPE);
    if (prototype == nullptr) {
        mal_i18n_collator_free(handle);
        goto done;
    }
    MalIntlObject *collator = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_COLLATOR, handle, roots[5]);
    result = mal_value_from_intl_object(collator);
 done:
    mal_gc_unroot(&root_span);
    return result;
}

static MalValue intl_collator_compare_callback(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue callee) {
    (void) this_value;
    (void) nt;
    MalValue roots[3] = {
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));
    MalString *x;
    MalString *y;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &x)) {
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }
    roots[1] = mal_value_from_string(x);
    if (!mal_vm_to_string(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), &y)) {
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }
    roots[2] = mal_value_from_string(y);
    // Flatten both while rooted, then reacquire every moving-heap pointer before
    // taking the contiguous views handed to Rust.
    x = mal_value_to_string(roots[1]);
    (void) mal_string_code_units(x);
    y = mal_value_to_string(roots[2]);
    (void) mal_string_code_units(y);
    MalIntlObject *collator = mal_value_to_intl_object(roots[0]);
    x = mal_value_to_string(roots[1]);
    y = mal_value_to_string(roots[2]);
    i32 result = mal_i18n_collator_compare_utf16(
        collator->handle,
        (const uint16_t *) mal_string_code_units(x), mal_string_length(x),
        (const uint16_t *) mal_string_code_units(y), mal_string_length(y)
    );
    mal_gc_unroot(&root_span);
    return mal_value_from_i32(result);
}

static MalValue intl_collator_get_compare(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *collator;
    if (!intl_this(vm, this_value, MAL_INTL_COLLATOR, &collator, "get Intl.Collator.prototype.compare called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(collator->bound)) {
        MalValue slots[1] = {this_value};
        MalNativeFunctionObject *fn = mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, ""), 2, intl_collator_compare_callback, slots, 1
        );
        collator->bound = mal_value_from_native_function_object(fn);
        // Lazily cached bound compare fn on a possibly-old Intl object -> young fn.
        mal_gc_card(&collator->object.header, collator->bound);
    }
    return collator->bound;
}

static MalValue intl_collator_resolved_options(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *collator;
    if (!intl_this(vm, this_value, MAL_INTL_COLLATOR, &collator, "Intl.Collator.prototype.resolvedOptions called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    static const char *const keys[] = {"locale", "usage", "sensitivity", "ignorePunctuation", "collation", "numeric", "caseFirst"};
    return intl_resolved_copy(vm, collator->data, keys, countof(keys));
}

static MalValue intl_collator_supported_locales_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    return intl_supported_locales_of_impl(vm, args, arg_count);
}

/**
 * Whether `locale` is a tag without extensions, which `buffer` then holds. Making a collator
 * for one asks nothing of the program and gives the same every time.
 */
static bool intl_plain_tag(MalValue locale, byte *buffer, usize capacity, usize *length) {
    if (!mal_value_is_string(locale) ||
        !intl_tag_utf8(mal_value_to_string(locale), buffer, capacity, length) ||
        *length == 0) return false;
    for (usize i = 1; i + 1 < *length; i++)
        if (buffer[i - 1] == '-' && buffer[i + 1] == '-') return false;
    return true;
}

typedef struct IntlCompareWith {
    /** The collator, or null for the one of `tag`. */
    void *handle;
    const byte *tag;
    /** 0 for the default locale. */
    usize tag_length;
} IntlCompareWith;

/** -1, 0 or 1, or 2 without a collator for the tag. Runs no code of the program. */
static i32 intl_compare_range(
    const MalValue *source, usize start, usize length, const MalValue *that_value, IntlCompareWith with
) {
    // Finish all flattening that may allocate before borrowing the bounded source view.
    (void) mal_string_code_units(mal_value_to_string(*that_value));
    c16 stack[MAL_STRING_UTF16_SCRATCH_UNITS];
    c16 *scratch;
    const uint16_t *left = (const uint16_t *) mal_string_range_utf16(
        mal_value_to_string(*source), start, length, stack, &scratch);
    MalString *that = mal_value_to_string(*that_value);
    const uint16_t *right = (const uint16_t *) mal_string_code_units(that);
    usize right_length = mal_string_length(that);
    i32 result;
    if (with.handle != nullptr) {
        result = mal_i18n_collator_compare_utf16(with.handle, left, length, right, right_length);
    } else if (with.tag_length == 0) {
        result = mal_i18n_default_collator_compare_utf16(left, length, right, right_length);
    } else {
        // Compares as the constructor does without options: 2 is the strength of "variant".
        result = mal_i18n_prepared_collator_compare_utf16(
            with.tag, with.tag_length, 2, left, length, right, right_length, nullptr);
    }
    free(scratch);
    return result;
}

static MalValue intl_collator_locale_compare_range(MalVm *vm, MalValue this_string, usize start, usize length, MalValue that_value, MalValue locales, MalValue options) {
    MalValue roots[5] = {
        this_string, that_value,
        mal_value_new_undefined(), locales, options,
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));
    // builtin_string.c already performed the receiver's observable ToString.
    MalString *that;
    if (!mal_vm_to_string(vm, roots[1], &that)) {
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }
    roots[1] = mal_value_from_string(that);

    byte tag[64];
    IntlCompareWith with = {.tag = tag};
    i32 result = 2;
    bool use_default = mal_value_is_undefined(roots[3]) && mal_value_is_undefined(roots[4]);
    if (use_default || (mal_value_is_undefined(roots[4]) &&
            intl_plain_tag(roots[3], tag, sizeof(tag), &with.tag_length))) {
        result = intl_compare_range(&roots[0], start, length, &roots[1], with);
    }
    if (result == 2 && !use_default) {
        MalValue ctor_args[2] = {roots[3], roots[4]};
        // Preserve the constructor's native-frame contract while retaining all observable inputs.
        vm->gc_native_frames++;
        roots[2] = intl_collator_constructor(
            vm, mal_value_new_undefined(), ctor_args, 2,
            mal_value_new_undefined(), mal_value_new_undefined());
        vm->gc_native_frames--;
        if (!mal_value_is_intl_object(roots[2])) {
            mal_gc_unroot(&root_span);
            return mal_value_new_undefined(); // a pending throw from the constructor
        }
        with.handle = mal_value_to_intl_object(roots[2])->handle;
        result = intl_compare_range(&roots[0], start, length, &roots[1], with);
    }
    mal_gc_unroot(&root_span);
    if (result < -1 || result > 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not create collator for locale");
        return mal_value_new_undefined();
    }
    return mal_value_from_i32(result);
}

void mal_intl_install_collator(MalVm *vm) {
    MalObject *intl_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "Collator"), 0, intl_collator_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_COLLATOR_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_COLLATOR_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_COLLATOR_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_COLLATOR_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.Collator");

    mal_intrinsic_define_method_n(vm, constructor_object, "supportedLocalesOf", 1, intl_collator_supported_locales_of);
    intl_define_getter(vm, prototype, "compare", intl_collator_get_compare);
    mal_intrinsic_define_method_n(vm, prototype, "resolvedOptions", 0, intl_collator_resolved_options);

    mal_intrinsic_define_data(vm, intl_object, "Collator", vm->intrinsics[MAL_INTRINSIC_INTL_COLLATOR_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}


// ---------------------------------------------------------------------------
// Intl.PluralRules
// ---------------------------------------------------------------------------

static const char *const PLURAL_CATEGORIES[6] = {"zero", "one", "two", "few", "many", "other"};

static MalValue intl_plural_rules_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.PluralRules requires new");
        return mal_value_new_undefined();
    }
    MalValue locales = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue options = arg_count >= 2 ? args[1] : mal_value_new_undefined();

    MalValue roots[7] = {locales, options, new_target, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalObject *prototype = intl_resolve_prototype(vm, new_target, MAL_INTRINSIC_INTL_PLURAL_RULES_PROTOTYPE);
    if (prototype == nullptr) {
        goto done;
    }
    roots[3] = mal_value_from_object(prototype);
    MalString *locale = intl_resolve_base_locale(vm, locales);
    if (locale == nullptr) {
        goto done;
    }
    roots[4] = mal_value_from_string(locale);
    if (!intl_coerce_options_to_object(vm, options, &roots[1])) goto done;
    options = roots[1];
    if (!intl_check_locale_matcher(vm, options)) {
        goto done;
    }
    static const char *const TYPES[] = {"cardinal", "ordinal"};
    bool ok;
    MalString *type = intl_option_enum(vm, options, "type", TYPES, countof(TYPES), "cardinal", &ok);
    if (!ok) {
        goto done;
    }
    roots[5] = mal_value_from_string(type);
    bool ordinal = intl_string_eq_ascii(type, "ordinal");

    i32 notation = intl_option_enum_index(vm, options, "notation", NOTATIONS, countof(NOTATIONS), 0, &ok);
    if (!ok) goto done;
    i32 compact_display = intl_option_enum_index(vm, options, "compactDisplay", COMPACT_DISPLAYS, countof(COMPACT_DISPLAYS), 0, &ok);
    if (!ok) goto done;

    i32 min_integer, min_fraction = 0, max_fraction = 3, min_significant = 0, max_significant = 0;
    i32 rounding, increment, priority;
    bool strip_zero;
    if (!intl_number_format_digits(vm, options, 0, 3, notation == 3, &min_integer, &min_fraction, &max_fraction,
            &min_significant, &max_significant, &rounding, &increment, &priority, &strip_zero)) goto done;

    byte locale_buf[160];
    usize locale_len;
    if (!intl_tag_utf8(locale, locale_buf, sizeof(locale_buf), &locale_len)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid locale");
        goto done;
    }
    void *handle = mal_i18n_plural_rules_new(locale_buf, locale_len, ordinal, notation, compact_display, min_integer,
        min_fraction, max_fraction, min_significant, max_significant, rounding, increment, priority, strip_zero);
    if (handle == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not create plural rules for locale");
        goto done;
    }

    MalObject *resolved = mal_intrinsic_new_object(vm);
    roots[6] = mal_value_from_object(resolved);
    intl_resolved_set(vm, resolved, "locale", mal_value_from_string(locale));
    intl_resolved_set(vm, resolved, "type", mal_value_from_string(type));
    intl_resolved_set(vm, resolved, "notation", mal_value_from_string(mal_intrinsic_ascii(vm, NOTATIONS[notation])));
    if (notation == 3) intl_resolved_set(vm, resolved, "compactDisplay", mal_value_from_string(mal_intrinsic_ascii(vm, COMPACT_DISPLAYS[compact_display])));
    intl_resolved_set(vm, resolved, "minimumIntegerDigits", mal_value_from_i32(min_integer));
    if (max_significant == 0 || priority != 0) {
        intl_resolved_set(vm, resolved, "minimumFractionDigits", mal_value_from_i32(min_fraction));
        intl_resolved_set(vm, resolved, "maximumFractionDigits", mal_value_from_i32(max_fraction));
    }
    if (max_significant != 0) {
        intl_resolved_set(vm, resolved, "minimumSignificantDigits", mal_value_from_i32(min_significant));
        intl_resolved_set(vm, resolved, "maximumSignificantDigits", mal_value_from_i32(max_significant));
    }
    intl_resolved_set(vm, resolved, "pluralCategories", mal_value_from_i32((i32) mal_i18n_plural_categories(handle)));
    intl_resolved_set(vm, resolved, "roundingIncrement", mal_value_from_i32(increment));
    intl_resolved_set(vm, resolved, "roundingMode", mal_value_from_string(mal_intrinsic_ascii(vm, INTL_ROUNDING_MODES[rounding])));
    intl_resolved_set(vm, resolved, "roundingPriority", mal_value_from_string(mal_intrinsic_ascii(vm, INTL_ROUNDING_PRIORITIES[priority])));
    intl_resolved_set(vm, resolved, "trailingZeroDisplay", mal_value_from_string(mal_intrinsic_ascii(vm, strip_zero ? "stripIfInteger" : "auto")));

    MalIntlObject *rules = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_PLURAL_RULES, handle, mal_value_from_object(resolved));
    result = mal_value_from_intl_object(rules);
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_plural_select_value(MalVm *vm, MalValue self, const MalValue *args, i32 argc, bool range);

static MalValue intl_plural_rules_select(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue cl) {
    (void) nt; (void) cl;
    return intl_plural_select_value(vm, self, args, argc, false);
}

static MalValue intl_plural_rules_select_range(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue cl) {
    (void) nt; (void) cl;
    return intl_plural_select_value(vm, self, args, argc, true);
}

static MalValue intl_plural_rules_resolved_options(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *rules;
    if (!intl_this(vm, this_value, MAL_INTL_PLURAL_RULES, &rules, "Intl.PluralRules.prototype.resolvedOptions called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    static const char *const keys[] = {"locale", "type", "notation", "compactDisplay", "minimumIntegerDigits", "minimumFractionDigits",
        "maximumFractionDigits", "minimumSignificantDigits", "maximumSignificantDigits", "pluralCategories",
        "roundingIncrement", "roundingMode", "roundingPriority", "trailingZeroDisplay"};
    MalValue roots[] = {this_value, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = intl_resolved_copy(vm, rules->data, keys, countof(keys));
    MalArrayObject *categories = mal_intrinsic_new_array(vm, 0);
    roots[2] = mal_value_from_array_object(categories);
    MalValue categories_mask;
    (void) intl_data_get_key(rules->data, mal_intrinsic_string_key(vm, "pluralCategories"), &categories_mask);
    u32 mask = (u32) mal_value_to_i32(categories_mask);
    u32 count = 0;
    for (u32 i = 0; i < countof(PLURAL_CATEGORIES); i++) {
        if (mask & (1u << i))
            intl_array_push(vm, categories, count++, mal_value_from_string(mal_intrinsic_ascii(vm, PLURAL_CATEGORIES[i])));
    }
    intl_resolved_set(vm, mal_value_to_object(roots[1]), "pluralCategories", roots[2]);
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue intl_plural_rules_supported_locales_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    return intl_supported_locales_of_impl(vm, args, arg_count);
}

void mal_intl_install_plural_rules(MalVm *vm) {
    MalObject *intl_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "PluralRules"), 0, intl_plural_rules_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_PLURAL_RULES_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_PLURAL_RULES_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_PLURAL_RULES_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_PLURAL_RULES_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.PluralRules");

    mal_intrinsic_define_method_n(vm, constructor_object, "supportedLocalesOf", 1, intl_plural_rules_supported_locales_of);
    mal_intrinsic_define_method_n(vm, prototype, "select", 1, intl_plural_rules_select);
    mal_intrinsic_define_method_n(vm, prototype, "selectRange", 2, intl_plural_rules_select_range);
    mal_intrinsic_define_method_n(vm, prototype, "resolvedOptions", 0, intl_plural_rules_resolved_options);

    mal_intrinsic_define_data(vm, intl_object, "PluralRules", vm->intrinsics[MAL_INTRINSIC_INTL_PLURAL_RULES_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}


// Exact decimal inputs share rounding and UTF-16 numeric parts across output paths.

static MalString *intl_data_string(MalVm *vm, MalValue data, const char *key) {
    MalValue value;
    if (intl_data_get(vm, data, key, &value) && mal_value_is_string(value)) {
        return mal_value_to_string(value);
    }
    return nullptr;
}

/** What a part has besides its type and value, whose index is the `unit` of its span. */
typedef enum IntlPartDetail {
    INTL_PART_PLAIN,
    INTL_PART_UNIT,
    INTL_PART_SOURCE,
} IntlPartDetail;
static MalValue intl_formatted_result(MalVm *vm, const c16 *units, usize length, const MalI18nFormattedPart *spans, usize span_count, bool to_parts, IntlPartDetail detail);

/** signDisplay values in FFI-code order (mirrors mal_i18n.h / SignDisplay in lib.rs). */
static const char *const INTL_SIGN_DISPLAYS[] = {"auto", "never", "always", "exceptZero", "negative"};

typedef struct IntlNumericInput {
    MalI18nNumericOperand operand;
    byte *allocation;
} IntlNumericInput;

static bool intl_numeric_input(MalVm *vm, MalValue *value, byte *stack, usize capacity, IntlNumericInput *input) {
    MalValue primitive = *value;
    if (mal_value_is_object(primitive) && !mal_vm_to_primitive(vm, primitive, MAL_TO_PRIMITIVE_NUMBER, &primitive)) return false;
    *value = primitive;
    bool is_bigint = mal_value_is_bigint(primitive);
    if (is_bigint) {
        MalString *text = mal_bigint_operations()->to_string(&vm->heap, mal_value_to_bigint(primitive), 10);
        if (text == nullptr) return false;
        *value = mal_value_from_string(text);
    }
    if (mal_value_is_string(*value)) {
        MalString *string = mal_value_to_string(*value);
        const c16 *units = mal_string_code_units(string);
        usize start = 0, end = mal_string_length(string);
        while (start < end && mal_ecma_is_string_whitespace(units[start])) start++;
        while (start < end && mal_ecma_is_string_whitespace(units[end - 1])) end--;
        usize length = end - start;
        if (length == 0) { input->operand.text = (const byte *) "0"; input->operand.length = 1; return true; }
        for (usize i = start; i < end; i++) if (units[i] > 0x7f) { input->operand.kind = 3; return true; }
        byte *text = length <= capacity ? stack : malloc(length);
        if (text == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
        if (text != stack) input->allocation = text;
        for (usize i = 0; i < length; i++) text[i] = (byte) units[start + i];
        input->operand.text = text;
        input->operand.length = length;
        if (is_bigint) { input->operand.kind = 6; return true; }
        if ((length == 8 && memcmp(text, "Infinity", 8) == 0) || (length == 9 && memcmp(text, "+Infinity", 9) == 0)) { input->operand.kind = 4; return true; }
        if (length == 9 && memcmp(text, "-Infinity", 9) == 0) { input->operand.kind = 5; return true; }
        if (length >= 2 && text[0] == '0') {
            u32 radix = text[1] == 'x' || text[1] == 'X' ? 16 : text[1] == 'o' || text[1] == 'O' ? 8 : text[1] == 'b' || text[1] == 'B' ? 2 : 0;
            if (radix != 0) {
                bool valid = length > 2;
                for (usize i = 2; i < length; i++) {
                    u32 ch = text[i];
                    u32 digit = ch >= '0' && ch <= '9' ? ch - '0' : ch >= 'a' && ch <= 'f' ? ch - 'a' + 10 : ch >= 'A' && ch <= 'F' ? ch - 'A' + 10 : 16;
                    if (digit >= radix) valid = false;
                }
                input->operand.kind = valid ? 1 : 3;
                input->operand.radix = radix;
                return true;
            }
        }
        if (mal_number_decimal_prefix_length(text, length) != length) { input->operand.kind = 3; return true; }
        return true;
    }
    f64 number;
    if (mal_ops_is_number(*value)) number = mal_ops_number_as_f64(*value);
    else if (!mal_vm_to_number(vm, *value, &number)) return false;
    if (!isfinite(number)) { input->operand.kind = isnan(number) ? 3 : number < 0 ? 5 : 4; return true; }
    if (number == 0 && signbit(number)) { input->operand.kind = 2; return true; }
    usize length = mal_number_format_shortest_plain(number, stack);
    if (length == 0) {
        i32 written = mal_number_format_shortest(number, stack, (i32) capacity);
        if (written < 0 || (usize) written > capacity) { mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not convert number"); return false; }
        length = (usize) written;
    }
    input->operand.text = stack;
    input->operand.length = length;
    return true;
}

static MalValue intl_plural_select_value(MalVm *vm, MalValue self, const MalValue *args, i32 argc, bool range) {
    MalIntlObject *rules;
    if (!intl_this(vm, self, MAL_INTL_PLURAL_RULES, &rules, "incompatible PluralRules receiver"))
        return mal_value_new_undefined();
    if (range && (argc < 2 || mal_value_is_undefined(args[0]) || mal_value_is_undefined(args[1]))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "selectRange requires two endpoints");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {self, argc > 0 ? args[0] : mal_value_new_undefined(), range ? args[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    byte buffers[2][128];
    IntlNumericInput x = {0}, y = {0};
    MalValue result = mal_value_new_undefined();
    if (intl_numeric_input(vm, &roots[1], buffers[0], sizeof(buffers[0]), &x)
        && (!range || intl_numeric_input(vm, &roots[2], buffers[1], sizeof(buffers[1]), &y))) {
        i32 category = mal_i18n_plural_category(rules->handle, &x.operand, range ? &y.operand : nullptr);
        if (category < 0) mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid plural range endpoint");
        else result = mal_value_from_string(mal_intrinsic_ascii(vm, PLURAL_CATEGORIES[category]));
    }
    free(x.allocation);
    free(y.allocation);
    mal_gc_unroot(&root);
    return result;
}

/** Formats `start`, or with `end` a range, which is null for a single number. */
static MalValue intl_number_format_render(MalVm *vm, MalValue owner, MalValue start, const MalValue *end, bool to_parts) {
    MalValue roots[] = {owner, start, end == nullptr ? mal_value_new_undefined() : *end};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalIntlObject *nf = mal_value_to_intl_object(owner);
    byte stack_text[2][128];
    IntlNumericInput first = {0}, last = {0};
    c16 stack[256];
    MalI18nFormattedPart stack_spans[24];
    c16 *units = stack;
    MalI18nFormattedPart *spans = stack_spans;
    if (!intl_numeric_input(vm, &roots[1], stack_text[0], sizeof(stack_text[0]), &first)) goto done;
    if (end != nullptr && !intl_numeric_input(vm, &roots[2], stack_text[1], sizeof(stack_text[1]), &last)) goto done;
    const MalI18nNumericOperand *last_operand = end == nullptr ? nullptr : &last.operand;
    usize spans_needed = 0;
    i32 needed = mal_i18n_number_formatter_format(nf->handle, &first.operand, last_operand, (uint16_t *) units, countof(stack), to_parts ? spans : nullptr, to_parts ? countof(stack_spans) : 0, to_parts ? &spans_needed : nullptr);
    if (needed == -2) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid number range endpoint");
        goto done;
    }
    if (needed < 0) goto format_error;
    if ((usize) needed > countof(stack) || spans_needed > countof(stack_spans)) {
        usize bytes;
        if ((usize) needed > countof(stack)) {
            if (!mal_checked_size_multiply((usize) needed, sizeof(*units), SIZE_MAX, &bytes)) goto allocation_error;
            units = malloc(bytes);
            if (units == nullptr) goto allocation_error;
        }
        if (spans_needed > countof(stack_spans)) {
            if (!mal_checked_size_multiply(spans_needed, sizeof(*spans), SIZE_MAX, &bytes)) goto allocation_error;
            spans = malloc(bytes);
            if (spans == nullptr) goto allocation_error;
        }
        usize expected_parts = spans_needed;
        if (mal_i18n_number_formatter_format(nf->handle, &first.operand, last_operand, (uint16_t *) units, units == stack ? countof(stack) : (usize) needed, to_parts ? spans : nullptr, to_parts ? (spans == stack_spans ? countof(stack_spans) : spans_needed) : 0, to_parts ? &spans_needed : nullptr) != needed || spans_needed != expected_parts) goto format_error;
    }
    result = intl_formatted_result(vm, units, (usize) needed, spans, spans_needed, to_parts, end == nullptr ? INTL_PART_PLAIN : INTL_PART_SOURCE);
    goto done;
 allocation_error:
    mal_vm_throw_allocation_error(vm);
    goto done;
 format_error:
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not format number");
 done:
    free(first.allocation);
    free(last.allocation);
    if (units != stack) free(units);
    if (spans != stack_spans) free(spans);
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_number_format_default(MalVm *vm, f64 number) {
    byte text[128];
    usize length;
    if (number == 0 && signbit(number)) {
        memcpy(text, "-0", 2);
        length = 2;
    } else {
        length = mal_number_format_shortest_plain(number, text);
        if (length == 0) {
            i32 written = mal_number_format_shortest(number, text, (i32) sizeof(text));
            if (written <= 0 || (usize) written > sizeof(text)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not convert number");
                return mal_value_new_undefined();
            }
            length = (usize) written;
            for (usize i = 1; i < length; i++) {
                if (text[i] == '+' && text[i - 1] == 'e') {
                    memmove(text + i, text + i + 1, length - i - 1);
                    length--;
                    break;
                }
            }
        }
    }
    // The largest finite number with its groups, and room for wide separators and signs.
    c16 out[1024];
    i32 written = mal_i18n_number_format_default(text, length, (uint16_t *) out, countof(out));
    if (written < 0 || (usize) written > countof(out)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not format number");
        return mal_value_new_undefined();
    }
    return mal_value_from_string(mal_string_new_copy(&vm->heap, out, (usize) written));
}

static MalValue intl_number_format_value(MalVm *vm, MalIntlObject *nf, f64 number) {
    return intl_number_format_render(vm, mal_value_from_intl_object(nf), mal_ops_number_value(number), nullptr, false);
}

static MalValue intl_number_format_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value; (void) callee;
    MalValue roots[7] = {arg_count >= 1 ? args[0] : mal_value_new_undefined(), arg_count >= 2 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalObject *prototype = intl_resolve_prototype(vm, new_target, MAL_INTRINSIC_INTL_NUMBER_FORMAT_PROTOTYPE);
    if (prototype == nullptr) goto done;
    roots[2] = mal_value_from_object(prototype);
    MalString *locale = intl_resolve_locale(vm, roots[0]);
    if (locale == nullptr) goto done;
    roots[3] = mal_value_from_string(locale);
    if (!intl_coerce_options_to_object(vm, roots[1], &roots[1])) goto done;
    MalValue options = roots[1];
    if (!intl_check_locale_matcher(vm, options)) goto done;
    bool present;
    MalString *numbering = nullptr;
    if (!intl_option_string(vm, options, "numberingSystem", &numbering, &present)) goto done;
    if (present) {
        roots[4] = mal_value_from_string(numbering);
        if (!intl_is_valid_unicode_type(numbering)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid numberingSystem");
            goto done;
        }
    }
    static const char *const STYLES[] = {"decimal", "percent", "currency", "unit"};
    bool ok;
    i32 style_code = intl_option_enum_index(vm, options, "style", STYLES, countof(STYLES), 0, &ok);
    if (!ok) goto done;
    byte currency_code[3] = {0};
    MalString *currency = nullptr;
    if (!intl_option_string(vm, options, "currency", &currency, &present)) goto done;
    if (currency == nullptr && style_code == 2) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "currency is required");
        goto done;
    }
    if (currency != nullptr) {
        bool valid = mal_string_length(currency) == 3;
        for (usize i = 0; valid && i < 3; i++) {
            c16 code = mal_string_code_unit_at(currency, i);
            valid = (code >= 'A' && code <= 'Z') || (code >= 'a' && code <= 'z');
            currency_code[i] = (byte) (code >= 'a' ? code - ('a' - 'A') : code);
        }
        if (!valid) { mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid currency"); goto done; }
    }
    i32 currency_display = intl_option_enum_index(vm, options, "currencyDisplay", CURRENCY_DISPLAYS, countof(CURRENCY_DISPLAYS), 1, &ok);
    if (!ok) goto done;
    i32 currency_sign = intl_option_enum_index(vm, options, "currencySign", CURRENCY_SIGNS, countof(CURRENCY_SIGNS), 0, &ok);
    if (!ok) goto done;
    MalString *unit = nullptr;
    if (!intl_option_string(vm, options, "unit", &unit, &present)) goto done;
    byte unit_bytes[64];
    usize unit_len = 0;
    if (unit != nullptr) {
        roots[5] = mal_value_from_string(unit);
        if (!intl_tag_utf8(unit, unit_bytes, sizeof(unit_bytes), &unit_len) || !mal_i18n_unit_is_valid(unit_bytes, unit_len)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid unit");
            goto done;
        }
    } else if (style_code == 3) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "unit is required");
        goto done;
    }
    static const char *const UNIT_DISPLAYS[] = {"long", "short", "narrow"};
    i32 unit_width = intl_option_enum_index(vm, options, "unitDisplay", UNIT_DISPLAYS, countof(UNIT_DISPLAYS), 1, &ok);
    if (!ok) goto done;
    i32 min_integer, min_fraction = 0, max_fraction = 3;
    i32 min_significant = 0, max_significant = 0;
    i32 rounding_code = 0, increment = 1, priority = 0;
    bool strip_zero = false;
    i32 notation = intl_option_enum_index(vm, options, "notation", NOTATIONS, countof(NOTATIONS), 0, &ok);
    if (!ok) goto done;
    bool currency_precision = style_code == 2 && notation == 0;
    i32 minimum_default = currency_precision ? mal_i18n_currency_digits(currency_code) : 0;
    i32 maximum_default = currency_precision ? minimum_default : style_code == 1 ? 0 : 3;
    if (!intl_number_format_digits(vm, options, minimum_default, maximum_default, notation == 3, &min_integer, &min_fraction, &max_fraction, &min_significant, &max_significant, &rounding_code, &increment, &priority, &strip_zero)) goto done;
    i32 compact_display = intl_option_enum_index(vm, options, "compactDisplay", COMPACT_DISPLAYS, countof(COMPACT_DISPLAYS), 0, &ok);
    if (!ok) goto done;
    i32 grouping = notation == 3 ? 3 : 1;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, "useGrouping"), &roots[5])) goto done;
    if (mal_value_is_undefined(roots[5])) {
        grouping = notation == 3 ? 3 : 1;
    } else if (mal_value_is_boolean(roots[5]) && mal_value_is_truthy(roots[5])) {
        grouping = 2;
    } else if (!mal_value_is_truthy(roots[5])) {
        grouping = 0;
    } else {
        MalString *text;
        if (!mal_vm_to_string(vm, roots[5], &text)) goto done;
        roots[5] = mal_value_from_string(text);
        if (intl_string_eq_ascii(text, "always")) { grouping = 2; }
        else if (intl_string_eq_ascii(text, "min2")) { grouping = 3; }
        else if (intl_string_eq_ascii(text, "auto")) { grouping = 1; }
        else if (!intl_string_eq_ascii(text, "true") && !intl_string_eq_ascii(text, "false")) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid useGrouping");
            goto done;
        }
    }
    i32 sign_code = intl_option_enum_index(vm, options, "signDisplay", INTL_SIGN_DISPLAYS, countof(INTL_SIGN_DISPLAYS), 0, &ok);
    if (!ok) goto done;
    MalIntlObject *nf = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_NUMBER_FORMAT, nullptr, mal_value_new_undefined());
    roots[6] = mal_value_from_intl_object(nf);
    usize locale_len = mal_string_length(locale);
    usize numbering_len = numbering == nullptr ? 0 : mal_string_length(numbering);
    usize bytes_needed;
    if (!mal_checked_size_add(locale_len, numbering_len, SIZE_MAX - 2, &bytes_needed)) { mal_vm_throw_allocation_error(vm); goto done; }
    bytes_needed += 2;
    byte stack[256];
    byte *bytes = bytes_needed <= sizeof(stack) ? stack : malloc(bytes_needed);
    if (bytes == nullptr) { mal_vm_throw_allocation_error(vm); goto done; }
    byte *numbering_bytes = bytes + locale_len + 1;
    bool ascii = intl_tag_utf8(locale, bytes, locale_len + 1, &locale_len);
    if (numbering != nullptr) ascii = ascii && intl_tag_utf8(numbering, numbering_bytes, numbering_len + 1, &numbering_len);
    MalI18nNumberResolved native = {0};
    if (ascii) nf->handle = mal_i18n_number_formatter_new(bytes, locale_len, numbering_bytes, numbering_len, style_code, notation, compact_display, currency_code, currency_display, currency_sign, unit_bytes, unit_len, unit_width, min_integer, min_fraction, max_fraction, min_significant, max_significant, grouping, sign_code, rounding_code, increment, priority, strip_zero, &native);
    if (nf->handle != nullptr) mal_heap_charge_external(&vm->heap, native.heap_bytes);
    if (bytes != stack) free(bytes);
    if (nf->handle == nullptr) { mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not create number formatter"); goto done; }
    result = roots[6];
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_number_format_callback(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue callee) {
    (void) this_value;
    (void) nt;
    MalValue owner = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    return intl_number_format_render(vm, owner, arg_count >= 1 ? args[0] : mal_value_new_undefined(), nullptr, false);
}

static MalValue intl_number_format_format_to_parts(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt; (void) cl;
    MalIntlObject *nf;
    if (!intl_this(vm, this_value, MAL_INTL_NUMBER_FORMAT, &nf, "Intl.NumberFormat.prototype.formatToParts called on incompatible receiver")) return mal_value_new_undefined();
    return intl_number_format_render(vm, this_value, arg_count >= 1 ? args[0] : mal_value_new_undefined(), nullptr, true);
}

static MalValue intl_number_format_range(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool to_parts) {
    MalIntlObject *nf;
    if (!intl_this(vm, this_value, MAL_INTL_NUMBER_FORMAT, &nf, "Intl.NumberFormat range method called on incompatible receiver")) return mal_value_new_undefined();
    if (arg_count < 2 || mal_value_is_undefined(args[0]) || mal_value_is_undefined(args[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "a number range requires two endpoints");
        return mal_value_new_undefined();
    }
    return intl_number_format_render(vm, this_value, args[0], &args[1], to_parts);
}

static MalValue intl_number_format_format_range(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt; (void) cl;
    return intl_number_format_range(vm, this_value, args, arg_count, false);
}

static MalValue intl_number_format_format_range_to_parts(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt; (void) cl;
    return intl_number_format_range(vm, this_value, args, arg_count, true);
}

static MalValue intl_number_format_get_format(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *nf;
    if (!intl_this(vm, this_value, MAL_INTL_NUMBER_FORMAT, &nf, "get Intl.NumberFormat.prototype.format called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(nf->bound)) {
        MalValue slots[1] = {this_value};
        MalNativeFunctionObject *fn = mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, ""), 1, intl_number_format_callback, slots, 1
        );
        nf->bound = mal_value_from_native_function_object(fn);
        // Lazily cached bound format fn on a possibly-old Intl object -> young fn.
        mal_gc_card(&nf->object.header, nf->bound);
    }
    return nf->bound;
}

static MalValue intl_number_format_resolved_options(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *nf;
    if (!intl_this(vm, this_value, MAL_INTL_NUMBER_FORMAT, &nf, "Intl.NumberFormat.prototype.resolvedOptions called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalValue roots[22];
    roots[0] = this_value;
    for (usize i = 1; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalI18nNumberResolved native;
    mal_i18n_number_formatter_resolved(nf->handle, &native);
    static const char *const STYLES[] = {"decimal", "percent", "currency", "unit"};
    static const char *const GROUPINGS[] = {"", "auto", "always", "min2"};
    static const char *const KEYS[] = {
        "locale", "numberingSystem", "style", "currency", "currencyDisplay", "currencySign", "unit", "unitDisplay", "minimumIntegerDigits", "minimumFractionDigits", "maximumFractionDigits",
        "minimumSignificantDigits", "maximumSignificantDigits", "useGrouping", "notation", "compactDisplay", "signDisplay", "roundingIncrement",
        "roundingMode", "roundingPriority", "trailingZeroDisplay",
    };
    roots[1] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.locale, native.locale_len));
    roots[2] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.numbering, native.numbering_len));
    roots[3] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) STYLES[native.style]));
    if (native.style == 2) {
        roots[4] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.currency, 3));
        roots[5] = mal_value_from_string(mal_intrinsic_ascii(vm, CURRENCY_DISPLAYS[native.currency_display]));
        roots[6] = mal_value_from_string(mal_intrinsic_ascii(vm, CURRENCY_SIGNS[native.currency_sign]));
    }
    if (native.style == 3) {
        roots[7] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.unit, native.unit_len));
        static const char *const UNIT_DISPLAYS[] = {"long", "short", "narrow"};
        roots[8] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) UNIT_DISPLAYS[native.unit_display]));
    }
    roots[9] = mal_value_from_i32(native.min_integer);
    if (native.max_significant == 0 || native.priority != 0) {
        roots[10] = mal_value_from_i32(native.min_fraction);
        roots[11] = mal_value_from_i32(native.max_fraction);
    }
    if (native.max_significant > 0) {
        roots[12] = mal_value_from_i32(native.min_significant);
        roots[13] = mal_value_from_i32(native.max_significant);
    }
    roots[14] = native.grouping == 0 ? mal_value_new_boolean(false) : mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) GROUPINGS[native.grouping]));
    roots[15] = mal_value_from_string(mal_intrinsic_ascii(vm, NOTATIONS[native.notation]));
    if (native.notation == 3) roots[16] = mal_value_from_string(mal_intrinsic_ascii(vm, COMPACT_DISPLAYS[native.compact_display]));
    roots[17] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) INTL_SIGN_DISPLAYS[native.sign_display]));
    roots[18] = mal_value_from_i32(native.increment);
    roots[19] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) INTL_ROUNDING_MODES[native.rounding_mode]));
    roots[20] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) INTL_ROUNDING_PRIORITIES[native.priority]));
    roots[21] = mal_value_from_string(mal_intrinsic_ascii(vm, native.strip_zero ? "stripIfInteger" : "auto"));
    MalString *keys[countof(KEYS)];
    MalValue values[countof(KEYS)];
    u32 count = 0;
    for (usize i = 0; i < countof(KEYS); i++) {
        if (mal_value_is_undefined(roots[i + 1])) continue;
        keys[count] = mal_value_to_string(mal_intrinsic_string_key(vm, KEYS[i]).value);
        values[count++] = roots[i + 1];
    }
    MalShape *shape = mal_shape_from_string_keys(&vm->heap, keys, count);
    MalValue result = mal_vm_create_object_shaped(vm, shape, values, count);
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_number_format_supported_locales_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    return intl_supported_locales_of_impl(vm, args, arg_count);
}


static MalValue intl_number_format_to_locale_string(MalVm *vm, MalValue number, MalValue locales, MalValue options) {
    bool is_bigint = mal_value_is_bigint(number);
    if (!is_bigint && mal_value_is_undefined(locales) && mal_value_is_undefined(options)) {
        f64 value = mal_ops_number_as_f64(number);
        if (isfinite(value)) return intl_number_format_default(vm, value);
    }
    MalValue ctor_args[3] = {locales, options, number};
    MalRootSpan root;
    mal_gc_root(&root, ctor_args, countof(ctor_args));
    MalValue result = mal_value_new_undefined();
    MalValue nf = intl_number_format_constructor(vm, mal_value_new_undefined(), ctor_args, 2, mal_value_new_undefined(), mal_value_new_undefined());
    if (mal_value_is_intl_object(nf)) {
        result = is_bigint
            ? intl_number_format_render(vm, nf, ctor_args[2], nullptr, false)
            : intl_number_format_value(vm, mal_value_to_intl_object(nf), mal_ops_number_as_f64(number));
    }
    mal_gc_unroot(&root);
    return result;
}

void mal_intl_install_number_format(MalVm *vm) {
    MalObject *intl_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "NumberFormat"), 0, intl_number_format_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_NUMBER_FORMAT_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_NUMBER_FORMAT_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_NUMBER_FORMAT_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_NUMBER_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.NumberFormat");

    mal_intrinsic_define_method_n(vm, constructor_object, "supportedLocalesOf", 1, intl_number_format_supported_locales_of);
    intl_define_getter(vm, prototype, "format", intl_number_format_get_format);
    mal_intrinsic_define_method_n(vm, prototype, "formatToParts", 1, intl_number_format_format_to_parts);
    mal_intrinsic_define_method_n(vm, prototype, "formatRange", 2, intl_number_format_format_range);
    mal_intrinsic_define_method_n(vm, prototype, "formatRangeToParts", 2, intl_number_format_format_range_to_parts);
    mal_intrinsic_define_method_n(vm, prototype, "resolvedOptions", 0, intl_number_format_resolved_options);

    mal_intrinsic_define_data(vm, intl_object, "NumberFormat", vm->intrinsics[MAL_INTRINSIC_INTL_NUMBER_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}


static const char *const DATE_FIELD_VALUES[] = {"numeric", "2-digit", "short", "long", "narrow"};
static const char *const DATE_HOUR_CYCLES[] = {"h11", "h12", "h23", "h24"};
static const char *const DATE_ZONE_NAMES[] = {"short", "long", "shortOffset", "longOffset", "shortGeneric", "longGeneric"};
static const char *const DATE_STYLES[] = {"full", "long", "medium", "short"};

/** An option of DateTimeFormat whose value `values[i]` crosses to Rust as `i + 1`. */
typedef struct IntlDateOption {
    const char *name;
    u8 index;
    const char *const *values;
    /** The values it accepts, as a range of `values`. */
    u8 first;
    u8 end;
} IntlDateOption;

static const IntlDateOption DATE_COMPONENTS[] = {
    {"weekday", MAL_DATE_WEEKDAY, DATE_FIELD_VALUES, 2, 5},
    {"era", MAL_DATE_ERA, DATE_FIELD_VALUES, 2, 5},
    {"year", MAL_DATE_YEAR, DATE_FIELD_VALUES, 0, 2},
    {"month", MAL_DATE_MONTH, DATE_FIELD_VALUES, 0, 5},
    {"day", MAL_DATE_DAY, DATE_FIELD_VALUES, 0, 2},
    {"dayPeriod", MAL_DATE_DAY_PERIOD, DATE_FIELD_VALUES, 2, 5},
    {"hour", MAL_DATE_HOUR, DATE_FIELD_VALUES, 0, 2},
    {"minute", MAL_DATE_MINUTE, DATE_FIELD_VALUES, 0, 2},
    {"second", MAL_DATE_SECOND, DATE_FIELD_VALUES, 0, 2},
    {"fractionalSecondDigits", MAL_DATE_FRACTIONAL_SECOND_DIGITS, nullptr, 0, 3},
    {"timeZoneName", MAL_DATE_TIME_ZONE_NAME, DATE_ZONE_NAMES, 0, countof(DATE_ZONE_NAMES)},
};
static const IntlDateOption DATE_STYLE_OPTIONS[] = {
    {"dateStyle", MAL_DATE_DATE_STYLE, DATE_STYLES, 0, countof(DATE_STYLES)},
    {"timeStyle", MAL_DATE_TIME_STYLE, DATE_STYLES, 0, countof(DATE_STYLES)},
};

static bool intl_datetime_read_option(MalVm *vm, MalValue options, const IntlDateOption *option, u8 *codes) {
    if (option->values == nullptr) {
        MalValue value;
        if (!mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, option->name), &value)) return false;
        bool present;
        i32 digits;
        if (!intl_number_option(vm, value, 1, option->end, &digits, &present)) return false;
        if (present) codes[option->index] = (u8) digits;
        return true;
    }
    bool ok;
    i32 index = intl_option_enum_index(vm, options, option->name, option->values + option->first, option->end - option->first, -1, &ok);
    if (index >= 0) codes[option->index] = (u8) (option->first + index + 1);
    return ok;
}

/** The own slots a formatter is read into, which stay rooted while later getters can collect. */
typedef enum IntlDateRoot {
    DATE_ROOT_LOCALES,
    DATE_ROOT_OPTIONS,
    DATE_ROOT_LOCALE,
    DATE_ROOT_CALENDAR,
    DATE_ROOT_NUMBERING,
    DATE_ROOT_ZONE,
    DATE_ROOT_COUNT,
} IntlDateRoot;

/** The `calendar` or `numberingSystem` option as UTF-8, or empty for one too long to be supported. */
static usize intl_datetime_keyword(MalValue value, byte *out, usize capacity) {
    usize length;
    return mal_value_is_string(value) && intl_tag_utf8(mal_value_to_string(value), out, capacity, &length) ? length : 0;
}

/**
 * ECMA-402's CreateDateTimeFormat, with a native formatter as its result, or null with a
 * pending throw. `roots` starts with the locales and options and receives the identifier
 * of the zone. A Temporal.ZonedDateTime brings its own `zone_name`.
 */
static void *intl_datetime_create(MalVm *vm, MalValue *roots, u8 required, u8 defaults, const byte *zone_name, usize zone_name_length) {
    MalString *locale = intl_resolve_locale(vm, roots[DATE_ROOT_LOCALES]);
    if (locale == nullptr) return nullptr;
    roots[DATE_ROOT_LOCALE] = mal_value_from_string(locale);
    MalI18nDateTimeRequest request = {0};
    request.options[MAL_DATE_REQUIRED] = required;
    request.options[MAL_DATE_DEFAULTS] = defaults;
    MalString *zone_option = nullptr;
    // Undefined options have no property to read.
    if (!mal_value_is_undefined(roots[DATE_ROOT_OPTIONS])) {
        MalValue *options = &roots[DATE_ROOT_OPTIONS];
        if (!intl_coerce_options_to_object(vm, *options, options) || !intl_check_locale_matcher(vm, *options)) return nullptr;
        static const char *const names[] = {"calendar", "numberingSystem"};
        for (usize i = 0; i < countof(names); i++) {
            bool present;
            MalString *value = nullptr;
            if (!intl_option_string(vm, *options, names[i], &value, &present)) return nullptr;
            if (!present) continue;
            roots[DATE_ROOT_CALENDAR + i] = mal_value_from_string(value);
            if (!intl_is_valid_unicode_type(value)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid calendar or numberingSystem");
                return nullptr;
            }
        }
        bool hour12, present;
        if (!intl_option_bool(vm, *options, "hour12", &hour12, &present)) return nullptr;
        if (present) request.options[MAL_DATE_HOUR12] = hour12 ? 2 : 1;
        static const IntlDateOption hour_cycle = {"hourCycle", MAL_DATE_HOUR_CYCLE, DATE_HOUR_CYCLES, 0, countof(DATE_HOUR_CYCLES)};
        if (!intl_datetime_read_option(vm, *options, &hour_cycle, request.options) ||
            !intl_option_string(vm, *options, "timeZone", &zone_option, &present)) return nullptr;
        if (present) {
            roots[DATE_ROOT_ZONE] = mal_value_from_string(zone_option);
            if (zone_name != nullptr) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "a Temporal.ZonedDateTime has a time zone of its own");
                return nullptr;
            }
        }
        bool has_component = false;
        for (usize i = 0; i < countof(DATE_COMPONENTS); i++) {
            if (!intl_datetime_read_option(vm, *options, &DATE_COMPONENTS[i], request.options)) return nullptr;
            has_component |= request.options[DATE_COMPONENTS[i].index] != 0;
        }
        static const char *const matchers[] = {"basic", "best fit"};
        bool ok;
        (void) intl_option_enum_index(vm, *options, "formatMatcher", matchers, countof(matchers), 1, &ok);
        if (!ok) return nullptr;
        for (usize i = 0; i < countof(DATE_STYLE_OPTIONS); i++) {
            if (!intl_datetime_read_option(vm, *options, &DATE_STYLE_OPTIONS[i], request.options)) return nullptr;
        }
        bool date_style = request.options[MAL_DATE_DATE_STYLE] != 0;
        bool time_style = request.options[MAL_DATE_TIME_STYLE] != 0;
        const char *conflict = nullptr;
        if (has_component && (date_style || time_style)) conflict = "dateStyle and timeStyle can't be combined with other date and time options";
        else if (required == MAL_DATE_FIELDS_DATE && time_style) conflict = "a date has no timeStyle";
        else if (required == MAL_DATE_FIELDS_TIME && date_style) conflict = "a time has no dateStyle";
        if (conflict != nullptr) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, conflict);
            return nullptr;
        }
    }

    MalI18nDateZone *zone = nullptr;
    byte zone_input[128];
    if (zone_option != nullptr) {
        zone_name = zone_input;
        if (!intl_tag_utf8(mal_value_to_string(roots[DATE_ROOT_ZONE]), zone_input, sizeof(zone_input), &zone_name_length)) zone_name_length = 0;
    }
    byte identifier[128];
    usize identifier_length;
    if (zone_name != nullptr) {
        zone = mal_i18n_datetime_zone_new(zone_name, zone_name_length, identifier, sizeof(identifier), &identifier_length);
        if (zone == nullptr) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid time zone");
            return nullptr;
        }
        roots[DATE_ROOT_ZONE] = mal_value_from_string(mal_string_new_ascii(&vm->heap, identifier, identifier_length));
    }

    byte calendar[64], numbering[64];
    request.calendar = calendar;
    request.calendar_len = intl_datetime_keyword(roots[DATE_ROOT_CALENDAR], calendar, sizeof(calendar));
    request.numbering = numbering;
    request.numbering_len = intl_datetime_keyword(roots[DATE_ROOT_NUMBERING], numbering, sizeof(numbering));
    byte *tag = mal_string_to_utf8(mal_value_to_string(roots[DATE_ROOT_LOCALE]), &request.locale_len);
    if (tag == nullptr) {
        mal_i18n_datetime_zone_free(zone);
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    request.locale = tag;
    void *handle = mal_i18n_datetime_formatter_new(&request, zone);
    free(tag);
    if (handle == nullptr) mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not build date formatter");
    return handle;
}

/** Formats a date, or a range when `end` is not null. */
static MalValue intl_datetime_format_values(MalVm *vm, const void *handle, const MalI18nDateTimeValue *start, const MalI18nDateTimeValue *end, bool to_parts) {
    c16 stack[256];
    MalI18nFormattedPart stack_spans[48];
    c16 *out = stack;
    MalI18nFormattedPart *spans = stack_spans;
    MalValue result = mal_value_new_undefined();
    usize spans_needed = 0;
    i32 n = mal_i18n_datetime_formatter_format(handle, start, end, (uint16_t *) out, countof(stack),
        to_parts ? spans : nullptr, to_parts ? countof(stack_spans) : 0, to_parts ? &spans_needed : nullptr);
    if (n < 0) goto format_error;
    if ((usize) n > countof(stack) || spans_needed > countof(stack_spans)) {
        usize bytes;
        if ((usize) n > countof(stack)) {
            if (!mal_checked_size_multiply((usize) n, sizeof(*out), SIZE_MAX, &bytes)) goto allocation_error;
            out = malloc(bytes);
            if (out == nullptr) goto allocation_error;
        }
        if (spans_needed > countof(stack_spans)) {
            if (!mal_checked_size_multiply(spans_needed, sizeof(*spans), SIZE_MAX, &bytes)) goto allocation_error;
            spans = malloc(bytes);
            if (spans == nullptr) goto allocation_error;
        }
        usize expected_parts = spans_needed;
        n = mal_i18n_datetime_formatter_format(handle, start, end, (uint16_t *) out, out == stack ? countof(stack) : (usize) n,
            to_parts ? spans : nullptr, to_parts ? (spans == stack_spans ? countof(stack_spans) : spans_needed) : 0,
            to_parts ? &spans_needed : nullptr);
        if (n < 0) goto format_error;
        assert(spans_needed == expected_parts);
    }
    result = intl_formatted_result(vm, out, (usize) n, spans, spans_needed, to_parts, end == nullptr ? INTL_PART_PLAIN : INTL_PART_SOURCE);
    goto done;
 allocation_error:
    mal_vm_throw_allocation_error(vm);
    goto done;
 format_error:
    switch ((MalI18nDateTimeFailure) n) {
        case MAL_DATE_FAILURE_NO_OVERLAP:
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "the value has none of the fields that the options ask for");
            break;
        case MAL_DATE_FAILURE_CALENDAR:
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "the value has another calendar than the formatter");
            break;
        case MAL_DATE_FAILURE_INTERNAL:
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not format date");
            break;
    }
 done:
    if (out != stack) free(out);
    if (spans != stack_spans) free(spans);
    return result;
}

/** Fills `out` from a Temporal object other than a Duration. Its calendar is static. */
static void intl_datetime_temporal_value(const MalTemporalMoment *moment, MalI18nDateTimeValue *out) {
    static const u8 KINDS[] = {
        [MAL_TEMPORAL_INSTANT] = MAL_DATE_KIND_INSTANT,
        [MAL_TEMPORAL_PLAIN_DATE] = MAL_DATE_KIND_PLAIN_DATE,
        [MAL_TEMPORAL_PLAIN_DATE_TIME] = MAL_DATE_KIND_PLAIN_DATE_TIME,
        [MAL_TEMPORAL_PLAIN_MONTH_DAY] = MAL_DATE_KIND_PLAIN_MONTH_DAY,
        [MAL_TEMPORAL_PLAIN_TIME] = MAL_DATE_KIND_PLAIN_TIME,
        [MAL_TEMPORAL_PLAIN_YEAR_MONTH] = MAL_DATE_KIND_PLAIN_YEAR_MONTH,
        // Only its own toLocaleString formats it, as a time value in its zone.
        [MAL_TEMPORAL_ZONED_DATE_TIME] = MAL_DATE_KIND_NUMBER,
    };
    *out = (MalI18nDateTimeValue) {KINDS[moment->kind], moment->epoch_ms, moment->calendar, moment->calendar_length};
}

/** ToDateTimeFormattable: a Temporal object as it is, and the time value of anything else. */
static bool intl_datetime_to_formattable(MalVm *vm, MalValue input, MalI18nDateTimeValue *out, bool *is_zoned) {
    *is_zoned = false;
    if (mal_value_is_temporal_object(input)) {
        // Temporal objects exist only once the Temporal component is linked.
        const MalTemporalOperations *temporal = mal_language_component_operations(MAL_LANGUAGE_COMPONENT_TEMPORAL);
        MalTemporalMoment moment;
        if (temporal->moment(mal_value_to_temporal_object(input), &moment)) {
            *is_zoned = moment.kind == MAL_TEMPORAL_ZONED_DATE_TIME;
            intl_datetime_temporal_value(&moment, out);
            return true;
        }
    }
    *out = (MalI18nDateTimeValue) {.kind = MAL_DATE_KIND_NUMBER};
    return mal_vm_to_number(vm, input, &out->epoch_ms);
}

/** False, with a pending throw, for an invalid time value. Temporal has limits of its own, a day wider. */
static bool intl_datetime_check_range(MalVm *vm, MalI18nDateTimeValue *value) {
    if (value->kind != MAL_DATE_KIND_NUMBER) return true;
    value->epoch_ms = mal_date_time_clip(value->epoch_ms);
    if (isfinite(value->epoch_ms)) return true;
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid time value");
    return false;
}

static bool intl_datetime_check_value(MalVm *vm, MalI18nDateTimeValue *value, bool is_zoned) {
    if (is_zoned) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "use toLocaleString to format a Temporal.ZonedDateTime");
        return false;
    }
    return intl_datetime_check_range(vm, value);
}

static MalValue intl_datetime_format_result(MalVm *vm, MalValue owner, MalValue input, bool to_parts) {
    MalValue roots[] = {owner, input};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalI18nDateTimeValue value = {.kind = MAL_DATE_KIND_NUMBER};
    bool is_zoned = false;
    if (mal_value_is_undefined(roots[1])) value.epoch_ms = mal_date_now_ms();
    else if (!intl_datetime_to_formattable(vm, roots[1], &value, &is_zoned)) goto done;
    if (!intl_datetime_check_value(vm, &value, is_zoned)) goto done;
    result = intl_datetime_format_values(vm, mal_value_to_intl_object(roots[0])->handle, &value, nullptr, to_parts);
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_date_time_format_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    enum { PROTOTYPE = DATE_ROOT_COUNT, INSTANCE, COUNT };
    MalValue roots[COUNT + 1];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    if (arg_count >= 1) roots[DATE_ROOT_LOCALES] = args[0];
    if (arg_count >= 2) roots[DATE_ROOT_OPTIONS] = args[1];
    roots[COUNT] = new_target;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalObject *prototype = intl_resolve_prototype(vm, new_target, MAL_INTRINSIC_INTL_DATE_TIME_FORMAT_PROTOTYPE);
    if (prototype == nullptr) goto done;
    roots[PROTOTYPE] = mal_value_from_object(prototype);
    MalIntlObject *dtf = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_DATE_TIME_FORMAT, nullptr, mal_value_new_undefined());
    roots[INSTANCE] = mal_value_from_intl_object(dtf);
    void *handle = intl_datetime_create(vm, roots, MAL_DATE_FIELDS_ALL, MAL_DATE_FIELDS_DATE, nullptr, 0);
    if (handle == nullptr) goto done;
    MalI18nDateTimeResolved native;
    if (!mal_i18n_datetime_formatter_resolved(handle, &native)) {
        (void) mal_i18n_datetime_formatter_free(handle);
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not build date formatter");
        goto done;
    }
    dtf->handle = handle;
    mal_heap_charge_external(&vm->heap, native.heap_bytes);
    if (mal_value_is_undefined(roots[DATE_ROOT_ZONE])) {
        byte name[128];
        i32 length = mal_i18n_local_tz_name(name, (i32) sizeof(name));
        if (length > (i32) sizeof(name)) length = (i32) sizeof(name);
        roots[DATE_ROOT_ZONE] = mal_value_from_string(mal_string_new_ascii(&vm->heap, name, (usize) length));
    }

    MalObject *resolved = mal_intrinsic_new_object(vm);
    dtf->data = mal_value_from_object(resolved);
    mal_gc_card(&dtf->object.header, dtf->data);
    intl_resolved_set(vm, resolved, "timeZone", roots[DATE_ROOT_ZONE]);
    // The other texts replace the values that were read, whose slots are free by now.
    roots[DATE_ROOT_LOCALE] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.locale, native.locale_len));
    intl_resolved_set(vm, resolved, "locale", roots[DATE_ROOT_LOCALE]);
    roots[DATE_ROOT_CALENDAR] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.calendar, native.calendar_len));
    intl_resolved_set(vm, resolved, "calendar", roots[DATE_ROOT_CALENDAR]);
    roots[DATE_ROOT_NUMBERING] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.numbering, native.numbering_len));
    intl_resolved_set(vm, resolved, "numberingSystem", roots[DATE_ROOT_NUMBERING]);
    if (native.options[MAL_DATE_HOUR_CYCLE] != 0) {
        intl_resolved_set(vm, resolved, "hourCycle", mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) DATE_HOUR_CYCLES[native.options[MAL_DATE_HOUR_CYCLE] - 1])));
        intl_resolved_set(vm, resolved, "hour12", mal_value_new_boolean(native.options[MAL_DATE_HOUR12] == 2));
    }
    bool styled = native.options[MAL_DATE_DATE_STYLE] != 0 || native.options[MAL_DATE_TIME_STYLE] != 0;
    const IntlDateOption *options = styled ? DATE_STYLE_OPTIONS : DATE_COMPONENTS;
    usize option_count = styled ? countof(DATE_STYLE_OPTIONS) : countof(DATE_COMPONENTS);
    for (usize i = 0; i < option_count; i++) {
        u8 code = native.options[options[i].index];
        if (code == 0) continue;
        intl_resolved_set(vm, resolved, options[i].name, options[i].values == nullptr
            ? mal_value_from_i32(code)
            : mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) options[i].values[code - 1])));
    }
    result = roots[INSTANCE];
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_date_time_format_callback(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue callee) {
    (void) this_value;
    (void) nt;
    MalValue owner = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    return intl_datetime_format_result(vm, owner, arg_count >= 1 ? args[0] : mal_value_new_undefined(), false);
}

static MalValue intl_date_time_format_to_parts(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt; (void) cl;
    MalIntlObject *dtf;
    if (!intl_this(vm, this_value, MAL_INTL_DATE_TIME_FORMAT, &dtf, "Intl.DateTimeFormat.prototype.formatToParts called on incompatible receiver")) return mal_value_new_undefined();
    return intl_datetime_format_result(vm, this_value, arg_count >= 1 ? args[0] : mal_value_new_undefined(), true);
}

static MalValue intl_date_time_format_get_format(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *dtf;
    if (!intl_this(vm, this_value, MAL_INTL_DATE_TIME_FORMAT, &dtf, "get Intl.DateTimeFormat.prototype.format called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(dtf->bound)) {
        MalValue slots[1] = {this_value};
        MalNativeFunctionObject *fn = mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, ""), 1, intl_date_time_format_callback, slots, 1
        );
        dtf->bound = mal_value_from_native_function_object(fn);
        // Lazily cached bound format fn on a possibly-old Intl object -> young fn.
        mal_gc_card(&dtf->object.header, dtf->bound);
    }
    return dtf->bound;
}

static MalValue intl_date_time_format_resolved_options(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *dtf;
    if (!intl_this(vm, this_value, MAL_INTL_DATE_TIME_FORMAT, &dtf, "Intl.DateTimeFormat.prototype.resolvedOptions called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    static const char *const keys[] = {
        "locale", "calendar", "numberingSystem", "timeZone", "hourCycle", "hour12",
        "weekday", "era", "year", "month", "day", "dayPeriod", "hour", "minute", "second",
        "fractionalSecondDigits", "timeZoneName", "dateStyle", "timeStyle",
    };
    return intl_resolved_copy(vm, dtf->data, keys, countof(keys));
}

static MalValue intl_datetime_range_result(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool to_parts) {
    MalIntlObject *dtf;
    if (!intl_this(vm, this_value, MAL_INTL_DATE_TIME_FORMAT, &dtf, "Intl.DateTimeFormat range method called on incompatible receiver")) return mal_value_new_undefined();
    if (arg_count < 2 || mal_value_is_undefined(args[0]) || mal_value_is_undefined(args[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "a date range needs a start and an end");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {this_value, args[0], args[1]};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalI18nDateTimeValue start, end;
    bool start_zoned, end_zoned;
    if (!intl_datetime_to_formattable(vm, roots[1], &start, &start_zoned) ||
        !intl_datetime_to_formattable(vm, roots[2], &end, &end_zoned)) goto done;
    if (start.kind != end.kind || start_zoned != end_zoned) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "the ends of a date range must have the same type");
        goto done;
    }
    if (!intl_datetime_check_value(vm, &start, start_zoned) || !intl_datetime_check_value(vm, &end, end_zoned)) goto done;
    result = intl_datetime_format_values(vm, dtf->handle, &start, &end, to_parts);
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_date_time_format_range(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    return intl_datetime_range_result(vm, this_value, args, arg_count, false);
}

static MalValue intl_date_time_format_range_to_parts(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    return intl_datetime_range_result(vm, this_value, args, arg_count, true);
}

static MalValue intl_date_time_format_supported_locales_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    return intl_supported_locales_of_impl(vm, args, arg_count);
}

/** Formats one value with a formatter that nothing else uses. */
static MalValue intl_datetime_format_once(MalVm *vm, MalValue locales, MalValue options, u8 required, u8 defaults,
        MalI18nDateTimeValue *value, const byte *zone, usize zone_length) {
    MalValue roots[DATE_ROOT_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    roots[DATE_ROOT_LOCALES] = locales;
    roots[DATE_ROOT_OPTIONS] = options;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    void *handle = intl_datetime_create(vm, roots, required, defaults, zone, zone_length);
    if (handle != nullptr) {
        if (intl_datetime_check_range(vm, value)) result = intl_datetime_format_values(vm, handle, value, nullptr, false);
        (void) mal_i18n_datetime_formatter_free(handle);
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_date_time_format_to_locale_string(MalVm *vm, f64 time_value, MalValue locales, MalValue options, i32 which) {
    if (!isfinite(time_value)) {
        return mal_value_from_string(mal_intrinsic_ascii(vm, "Invalid Date"));
    }
    MalI18nDateTimeValue value = {.kind = MAL_DATE_KIND_NUMBER, .epoch_ms = time_value};
    static const u8 FIELDS[] = {MAL_DATE_FIELDS_ALL, MAL_DATE_FIELDS_DATE, MAL_DATE_FIELDS_TIME};
    return intl_datetime_format_once(vm, locales, options, FIELDS[which], FIELDS[which], &value, nullptr, 0);
}

static MalValue intl_date_time_format_temporal_to_locale_string(MalVm *vm, MalValue object, MalValue locales, MalValue options) {
    const MalTemporalOperations *temporal = mal_language_component_operations(MAL_LANGUAGE_COMPONENT_TEMPORAL);
    MalTemporalMoment moment;
    bool read = temporal->moment(mal_value_to_temporal_object(object), &moment);
    assert(read);
    (void) read;
    MalI18nDateTimeValue value;
    intl_datetime_temporal_value(&moment, &value);
    u8 required = MAL_DATE_FIELDS_ALL, defaults = MAL_DATE_FIELDS_ALL;
    switch (moment.kind) {
        case MAL_TEMPORAL_PLAIN_DATE:
        case MAL_TEMPORAL_PLAIN_MONTH_DAY:
        case MAL_TEMPORAL_PLAIN_YEAR_MONTH:
            required = defaults = MAL_DATE_FIELDS_DATE;
            break;
        case MAL_TEMPORAL_PLAIN_TIME:
            required = defaults = MAL_DATE_FIELDS_TIME;
            break;
        case MAL_TEMPORAL_ZONED_DATE_TIME:
            defaults = MAL_DATE_FIELDS_ZONED;
            break;
        case MAL_TEMPORAL_DURATION:
        case MAL_TEMPORAL_INSTANT:
        case MAL_TEMPORAL_PLAIN_DATE_TIME:
            break;
    }
    bool is_zoned = moment.kind == MAL_TEMPORAL_ZONED_DATE_TIME;
    return intl_datetime_format_once(vm, locales, options, required, defaults, &value, is_zoned ? moment.zone : nullptr, moment.zone_length);
}

void mal_intl_install_date_time_format(MalVm *vm) {
    MalObject *intl_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "DateTimeFormat"), 0, intl_date_time_format_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_DATE_TIME_FORMAT_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_DATE_TIME_FORMAT_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_DATE_TIME_FORMAT_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_DATE_TIME_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.DateTimeFormat");

    mal_intrinsic_define_method_n(vm, constructor_object, "supportedLocalesOf", 1, intl_date_time_format_supported_locales_of);
    intl_define_getter(vm, prototype, "format", intl_date_time_format_get_format);
    mal_intrinsic_define_method_n(vm, prototype, "formatToParts", 1, intl_date_time_format_to_parts);
    mal_intrinsic_define_method_n(vm, prototype, "formatRange", 2, intl_date_time_format_range);
    mal_intrinsic_define_method_n(vm, prototype, "formatRangeToParts", 2, intl_date_time_format_range_to_parts);
    mal_intrinsic_define_method_n(vm, prototype, "resolvedOptions", 0, intl_date_time_format_resolved_options);

    mal_intrinsic_define_data(vm, intl_object, "DateTimeFormat", vm->intrinsics[MAL_INTRINSIC_INTL_DATE_TIME_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}


// ---------------------------------------------------------------------------
// Intl.ListFormat — icu::list (conjunction/disjunction/unit; long/short/narrow).
// ---------------------------------------------------------------------------

static i32 intl_length_code(const MalString *style) {
    if (style != nullptr && intl_string_eq_ascii(style, "short")) {
        return 1;
    }
    if (style != nullptr && intl_string_eq_ascii(style, "narrow")) {
        return 2;
    }
    return 0;
}

static MalObject *intl_parts_push(MalVm *vm, MalArrayObject *parts, u32 *index, const char *type, MalValue value) {
    MalValue roots[] = {mal_value_from_array_object(parts), value, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *part = mal_intrinsic_new_object(vm);
    roots[2] = mal_value_from_object(part);
    intl_resolved_set(vm, part, "type", mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) type)));
    intl_resolved_set(vm, part, "value", roots[1]);
    intl_array_push(vm, parts, (*index)++, roots[2]);
    mal_gc_unroot(&root);
    return part;
}

static MalValue intl_formatted_result(MalVm *vm, const c16 *units, usize length, const MalI18nFormattedPart *spans, usize span_count, bool to_parts, IntlPartDetail detail) {
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalString *pool = mal_string_new_copy(&vm->heap, units, length);
    roots[0] = mal_value_from_string(pool);
    if (!to_parts) { mal_gc_unroot(&root); return roots[0]; }
    MalArrayObject *parts = mal_intrinsic_new_array(vm, 0);
    roots[1] = mal_value_from_array_object(parts);
    (void) mal_array_object_fresh_dense_reserve_exact(parts, (u32) span_count);
    static const char *const TYPES[] = {"literal", "integer", "group", "decimal", "fraction", "minusSign", "plusSign", "nan", "infinity", "percentSign", "unit", "era", "year", "relatedYear", "yearName", "month", "day", "weekday", "dayPeriod", "hour", "minute", "second", "timeZoneName", "unknown", "currency", "compact", "exponentSeparator", "exponentMinusSign", "exponentInteger", "fractionalSecond", "approximatelySign"};
    static const char *const UNITS[] = {"year", "month", "week", "day", "hour", "minute", "second", "millisecond", "microsecond", "nanosecond"};
    static const char *const SOURCES[] = {"shared", "startRange", "endRange"};
    u32 index = 0;
    for (usize i = 0; i < span_count; i++) {
        assert(spans[i].kind >= 0 && spans[i].kind < (i32) countof(TYPES));
        MalValue text = mal_value_from_string(mal_string_new_slice(&vm->heap, pool, spans[i].start, spans[i].len));
        MalObject *part = intl_parts_push(vm, parts, &index, TYPES[spans[i].kind], text);
        if (detail == INTL_PART_UNIT && spans[i].unit >= 0) {
            assert(spans[i].unit < (i32) countof(UNITS));
            intl_resolved_set(vm, part, "unit", mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) UNITS[spans[i].unit])));
        } else if (detail == INTL_PART_SOURCE) {
            assert(spans[i].unit >= 0 && spans[i].unit < (i32) countof(SOURCES));
            intl_resolved_set(vm, part, "source", mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) SOURCES[spans[i].unit])));
        }
    }
    MalValue result = roots[1];
    mal_gc_unroot(&root);
    return result;
}


static i32 intl_list_type_code(const MalString *type) {
    if (type != nullptr && intl_string_eq_ascii(type, "disjunction")) {
        return 1;
    }
    if (type != nullptr && intl_string_eq_ascii(type, "unit")) {
        return 2;
    }
    return 0; // conjunction
}

static MalValue intl_list_format_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.ListFormat must be called with new");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {
        arg_count >= 2 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalObject *prototype = intl_resolve_prototype(vm, new_target, MAL_INTRINSIC_INTL_LIST_FORMAT_PROTOTYPE);
    if (prototype == nullptr) goto done;
    roots[1] = mal_value_from_object(prototype);
    MalString *locale = intl_resolve_base_locale(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined());
    if (locale == nullptr) goto done;
    roots[2] = mal_value_from_string(locale);
    if (!intl_get_options_object(vm, roots[0], &roots[0]) || !intl_check_locale_matcher(vm, roots[0])) goto done;
    static const char *const TYPES[] = {"conjunction", "disjunction", "unit"};
    static const char *const STYLES[] = {"long", "short", "narrow"};
    bool ok;
    MalString *type = intl_option_enum(vm, roots[0], "type", TYPES, countof(TYPES), "conjunction", &ok);
    if (!ok) goto done;
    roots[3] = mal_value_from_string(type);
    MalString *style = intl_option_enum(vm, roots[0], "style", STYLES, countof(STYLES), "long", &ok);
    if (!ok) goto done;
    roots[4] = mal_value_from_string(style);

    MalObject *resolved = mal_intrinsic_new_object(vm);
    roots[5] = mal_value_from_object(resolved);
    intl_resolved_set(vm, resolved, "locale", roots[2]);
    intl_resolved_set(vm, resolved, "type", roots[3]);
    intl_resolved_set(vm, resolved, "style", roots[4]);
    MalIntlObject *lf = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_LIST_FORMAT, nullptr, roots[5]);
    roots[6] = mal_value_from_intl_object(lf);
    byte stack_locale[160];
    usize locale_len = mal_string_length(locale);
    byte *locale_buf = locale_len < sizeof(stack_locale) ? stack_locale : malloc(locale_len + 1);
    if (locale_buf == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    if (!intl_tag_utf8(locale, locale_buf, locale_len + 1, &locale_len)) {
        if (locale_buf != stack_locale) free(locale_buf);
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid list formatter locale");
        goto done;
    }
    lf->handle = mal_i18n_list_formatter_new(locale_buf, locale_len, intl_list_type_code(type), intl_length_code(style));
    if (locale_buf != stack_locale) free(locale_buf);
    if (lf->handle == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not create list formatter");
        goto done;
    }
    result = roots[6];
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalArrayObject *intl_string_list_from_iterable(MalVm *vm, MalValue iterable, u32 *count_out) {
    MalValue roots[] = {
        iterable, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalArrayObject *list = mal_intrinsic_new_array(vm, 0);
    roots[1] = mal_value_from_array_object(list);
    MalArrayObject *result = nullptr;
    *count_out = 0;
    if (mal_value_is_undefined(iterable)) {
        result = list;
        goto done;
    }
    MalIteratorRecord record;
    if (!mal_vm_get_iterator(vm, iterable, &record)) goto done;
    roots[2] = record.iterator;
    roots[3] = record.next_method;
    u32 count = 0;
    while (true) {
        bool finished;
        if (!mal_vm_iterator_step(vm, &record, &roots[4], &finished)) goto done;
        if (finished) break;
        if (!mal_value_is_string(roots[4])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.ListFormat list element must be a String");
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
        if (count == INT32_MAX) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "list is too long");
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
        if (mal_array_object_dense_store(list, count, roots[4]) != MAL_ARRAY_DENSE_APPLIED) {
            mal_vm_throw_allocation_error(vm);
            goto done;
        }
        list->length = ++count;
    }
    *count_out = count;
    result = list;
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_list_format_result(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool to_parts) {
    MalIntlObject *lf;
    if (!intl_this(vm, this_value, MAL_INTL_LIST_FORMAT, &lf, "Intl.ListFormat method called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalValue roots[] = {this_value, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalU16Str stack_items[16];
    MalI18nListLiteral stack_spans[17];
    c16 stack_literals[256];
    MalU16Str *items = stack_items;
    MalI18nListLiteral *spans = stack_spans;
    c16 *literals = stack_literals;
    u32 count;
    MalArrayObject *list = intl_string_list_from_iterable(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &count);
    if (list == nullptr) goto done;
    roots[1] = mal_value_from_array_object(list);
    MalArrayObject *parts = nullptr;
    u32 part_index = 0;
    if (to_parts) {
        if (count > (UINT32_MAX - 1) / 2) goto too_long;
        parts = mal_intrinsic_new_array(vm, 0);
        roots[2] = mal_value_from_array_object(parts);
    }
    if (count <= 1) {
        MalValue value = count == 0 ? mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "")) : list->elements[0];
        if (to_parts && count == 1) intl_parts_push(vm, parts, &part_index, "element", value);
        result = to_parts ? roots[2] : value;
        goto done;
    }
    usize spans_count = (usize) count + 1;
    if (count > countof(stack_items)) {
        usize items_bytes, spans_bytes;
        if (!mal_checked_size_multiply(count, sizeof(*items), SIZE_MAX, &items_bytes) ||
            !mal_checked_size_multiply(spans_count, sizeof(*spans), SIZE_MAX, &spans_bytes)) goto too_long;
        items = malloc(items_bytes);
        spans = malloc(spans_bytes);
        if (items == nullptr || spans == nullptr) goto allocation_error;
    }
    // This private array is built only by sequential dense appends. Borrowing
    // its strings invokes no accessors, and Rust retains none of their pointers.
    assert(list->elements != nullptr && list->dense_count == count);
    for (u32 i = 0; i < count; i++) {
        MalString *element = mal_value_to_string(list->elements[i]);
        items[i].ptr = (const uint16_t *) mal_string_code_units(element);
        items[i].len = mal_string_length(element);
    }
    i32 literal_length = mal_i18n_list_formatter_literals(lf->handle, items, count, (uint16_t *) literals, countof(stack_literals), spans, spans_count);
    if (literal_length < 0) goto format_error;
    if ((usize) literal_length > countof(stack_literals)) {
        usize bytes;
        if (!mal_checked_size_multiply((usize) literal_length, sizeof(*literals), SIZE_MAX, &bytes)) goto too_long;
        literals = malloc(bytes);
        if (literals == nullptr) goto allocation_error;
        if (mal_i18n_list_formatter_literals(lf->handle, items, count, (uint16_t *) literals, (usize) literal_length, spans, spans_count) != literal_length) goto format_error;
    }
    if (to_parts) {
        MalString *pool = mal_string_new_copy(&vm->heap, literals, (usize) literal_length);
        roots[3] = mal_value_from_string(pool);
        for (usize i = 0; i < spans_count; i++) {
            if (spans[i].len != 0) {
                MalValue value = mal_value_from_string(mal_string_new_slice(&vm->heap, pool, spans[i].start, spans[i].len));
                intl_parts_push(vm, parts, &part_index, "literal", value);
            }
            if (i < count) intl_parts_push(vm, parts, &part_index, "element", list->elements[i]);
        }
        result = roots[2];
    } else {
        usize length = (usize) literal_length;
        for (u32 i = 0; i < count; i++) {
            if (!mal_checked_size_add(length, items[i].len, MAL_STRING_MAX_CODE_UNITS, &length)) goto too_long;
        }
        c16 stack_output[128];
        c16 *output = length <= countof(stack_output) ? stack_output : mal_heap_alloc_raw_profiled(&vm->heap, length * sizeof(c16), MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        usize cursor = 0;
        for (usize i = 0; i < spans_count; i++) {
            memcpy(output + cursor, literals + spans[i].start, spans[i].len * sizeof(c16));
            cursor += spans[i].len;
            if (i < count) {
                memcpy(output + cursor, items[i].ptr, items[i].len * sizeof(c16));
                cursor += items[i].len;
            }
        }
        MalString *formatted = output == stack_output ? mal_string_new_copy(&vm->heap, output, length) : mal_string_new_owned(&vm->heap, output, length);
        result = mal_value_from_string(formatted);
    }
    goto done;
 too_long:
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "list is too long");
    goto done;
 allocation_error:
    mal_vm_throw_allocation_error(vm);
    goto done;
 format_error:
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not format list");
 done:
    if (items != stack_items) free(items);
    if (spans != stack_spans) free(spans);
    if (literals != stack_literals) free(literals);
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_list_format_format(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    return intl_list_format_result(vm, this_value, args, arg_count, false);
}

static MalValue intl_list_format_format_to_parts(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    return intl_list_format_result(vm, this_value, args, arg_count, true);
}

static MalValue intl_list_format_resolved_options(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *lf;
    if (!intl_this(vm, this_value, MAL_INTL_LIST_FORMAT, &lf, "Intl.ListFormat.prototype.resolvedOptions called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    static const char *const keys[] = {"locale", "type", "style"};
    return intl_resolved_copy(vm, lf->data, keys, countof(keys));
}

static MalValue intl_list_format_supported_locales_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    return intl_supported_locales_of_impl(vm, args, arg_count);
}

void mal_intl_install_list_format(MalVm *vm) {
    MalObject *intl_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "ListFormat"), 0, intl_list_format_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_LIST_FORMAT_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_LIST_FORMAT_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_LIST_FORMAT_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_LIST_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.ListFormat");

    mal_intrinsic_define_method_n(vm, constructor_object, "supportedLocalesOf", 1, intl_list_format_supported_locales_of);
    mal_intrinsic_define_method_n(vm, prototype, "format", 1, intl_list_format_format);
    mal_intrinsic_define_method_n(vm, prototype, "formatToParts", 1, intl_list_format_format_to_parts);
    mal_intrinsic_define_method_n(vm, prototype, "resolvedOptions", 0, intl_list_format_resolved_options);

    mal_intrinsic_define_data(vm, intl_object, "ListFormat", vm->intrinsics[MAL_INTRINSIC_INTL_LIST_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

// ---------------------------------------------------------------------------
// Intl.DisplayNames
// ---------------------------------------------------------------------------

static MalValue intl_display_names_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.DisplayNames must be called with new");
        return mal_value_new_undefined();
    }
    enum { OPTIONS, PROTOTYPE, LOCALE, STYLE, TYPE, FALLBACK, LANGUAGE_DISPLAY, RESOLVED, RESULT, ROOTS };
    MalValue roots[ROOTS];
    for (usize i = 0; i < ROOTS; i++) roots[i] = mal_value_new_undefined();
    if (arg_count >= 2) roots[OPTIONS] = args[1];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalObject *prototype = intl_resolve_prototype(vm, new_target, MAL_INTRINSIC_INTL_DISPLAY_NAMES_PROTOTYPE);
    if (prototype == nullptr) goto done;
    roots[PROTOTYPE] = mal_value_from_object(prototype);
    MalString *locale = intl_resolve_base_locale(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined());
    if (locale == nullptr) goto done;
    roots[LOCALE] = mal_value_from_string(locale);
    if (!mal_value_is_object(roots[OPTIONS])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.DisplayNames options must be an object");
        goto done;
    }
    if (!intl_check_locale_matcher(vm, roots[OPTIONS])) goto done;

    static const char *const STYLES[] = {"long", "short", "narrow"};
    static const char *const TYPES[] = {"language", "region", "script", "currency", "calendar", "dateTimeField"};
    static const char *const FALLBACKS[] = {"code", "none"};
    static const char *const LANGUAGE_DISPLAYS[] = {"dialect", "standard"};
    bool ok;
    MalString *style = intl_option_enum(vm, roots[OPTIONS], "style", STYLES, countof(STYLES), "long", &ok);
    if (!ok) goto done;
    roots[STYLE] = mal_value_from_string(style);
    MalString *type = intl_option_enum(vm, roots[OPTIONS], "type", TYPES, countof(TYPES), nullptr, &ok);
    if (!ok) goto done;
    if (type == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.DisplayNames type option is required");
        goto done;
    }
    roots[TYPE] = mal_value_from_string(type);
    MalString *fallback = intl_option_enum(vm, roots[OPTIONS], "fallback", FALLBACKS, countof(FALLBACKS), "code", &ok);
    if (!ok) goto done;
    roots[FALLBACK] = mal_value_from_string(fallback);
    MalString *language_display = intl_option_enum(vm, roots[OPTIONS], "languageDisplay", LANGUAGE_DISPLAYS, countof(LANGUAGE_DISPLAYS), "dialect", &ok);
    if (!ok) goto done;
    roots[LANGUAGE_DISPLAY] = mal_value_from_string(language_display);

    MalObject *resolved = mal_intrinsic_new_object(vm);
    roots[RESOLVED] = mal_value_from_object(resolved);
    intl_resolved_set(vm, resolved, "locale", roots[LOCALE]);
    intl_resolved_set(vm, resolved, "style", roots[STYLE]);
    intl_resolved_set(vm, resolved, "type", roots[TYPE]);
    intl_resolved_set(vm, resolved, "fallback", roots[FALLBACK]);
    i32 kind = 0;
    while (!intl_string_eq_ascii(type, TYPES[kind])) kind++;
    if (kind == 0) intl_resolved_set(vm, resolved, "languageDisplay", roots[LANGUAGE_DISPLAY]);
    MalIntlObject *names = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_DISPLAY_NAMES, nullptr, roots[RESOLVED]);
    roots[RESULT] = mal_value_from_intl_object(names);
    byte tag[160];
    usize tag_length;
    if (intl_tag_utf8(locale, tag, sizeof(tag), &tag_length)) {
        names->handle = mal_i18n_display_names_new(
            tag, tag_length, kind, intl_length_code(style), intl_string_eq_ascii(language_display, "dialect"), intl_string_eq_ascii(fallback, "code")
        );
    }
    if (names->handle == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not create display names");
        goto done;
    }
    result = roots[RESULT];
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_display_names_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    MalIntlObject *names;
    if (!intl_this(vm, this_value, MAL_INTL_DISPLAY_NAMES, &names, "Intl.DisplayNames.prototype.of called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalString *code;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &code)) {
        return mal_value_new_undefined();
    }
    byte code_bytes[320];
    usize code_length;
    byte stack_name[256];
    byte *name = stack_name;
    i32 length = intl_tag_utf8(code, code_bytes, sizeof(code_bytes), &code_length)
        ? mal_i18n_display_names_of(names->handle, code_bytes, code_length, name, (i32) sizeof(stack_name))
        : -2;
    if (length == -1) return mal_value_new_undefined();
    if (length < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid code for Intl.DisplayNames");
        return mal_value_new_undefined();
    }
    if ((usize) length > sizeof(stack_name)) {
        name = malloc((usize) length);
        if (name == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        (void) mal_i18n_display_names_of(names->handle, code_bytes, code_length, name, length);
    }
    MalValue result = intl_string_from_utf8(vm, name, (usize) length);
    if (name != stack_name) free(name);
    return result;
}

static MalValue intl_display_names_resolved_options(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *dn;
    if (!intl_this(vm, this_value, MAL_INTL_DISPLAY_NAMES, &dn, "Intl.DisplayNames.prototype.resolvedOptions called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    static const char *const keys[] = {"locale", "style", "type", "fallback", "languageDisplay"};
    return intl_resolved_copy(vm, dn->data, keys, countof(keys));
}

static MalValue intl_display_names_supported_locales_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    return intl_supported_locales_of_impl(vm, args, arg_count);
}

void mal_intl_install_display_names(MalVm *vm) {
    MalObject *intl_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "DisplayNames"), 2, intl_display_names_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_DISPLAY_NAMES_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_DISPLAY_NAMES_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_DISPLAY_NAMES_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_DISPLAY_NAMES_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.DisplayNames");

    mal_intrinsic_define_method_n(vm, constructor_object, "supportedLocalesOf", 1, intl_display_names_supported_locales_of);
    mal_intrinsic_define_method_n(vm, prototype, "of", 1, intl_display_names_of);
    mal_intrinsic_define_method_n(vm, prototype, "resolvedOptions", 0, intl_display_names_resolved_options);

    mal_intrinsic_define_data(vm, intl_object, "DisplayNames", vm->intrinsics[MAL_INTRINSIC_INTL_DISPLAY_NAMES_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}


// ---------------------------------------------------------------------------
// Intl.RelativeTimeFormat — icu::experimental::relativetime.
// ---------------------------------------------------------------------------

static const char *const INTL_RELATIVE_UNITS[] = {"second", "minute", "hour", "day", "week", "month", "quarter", "year"};

/** SingularRelativeTimeUnit: map a unit string (singular or plural) to 0..7, or -1. */
static i32 intl_relative_unit_code(const MalString *unit) {
    static const char *const PLURAL[8] = {"seconds", "minutes", "hours", "days", "weeks", "months", "quarters", "years"};
    for (i32 i = 0; i < 8; i++) {
        if (intl_string_eq_ascii(unit, INTL_RELATIVE_UNITS[i]) || intl_string_eq_ascii(unit, PLURAL[i])) {
            return i;
        }
    }
    return -1;
}

static MalValue intl_relative_time_format_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.RelativeTimeFormat must be called with new");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        arg_count >= 2 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalObject *prototype = intl_resolve_prototype(vm, new_target, MAL_INTRINSIC_INTL_RELATIVE_TIME_FORMAT_PROTOTYPE);
    if (prototype == nullptr) goto done;
    roots[2] = mal_value_from_object(prototype);
    MalString *locale = intl_resolve_locale(vm, roots[0]);
    if (locale == nullptr) goto done;
    roots[3] = mal_value_from_string(locale);
    // The private null-prototype default bag has no observable reads or identity.
    // The option readers treat undefined as that bag without allocating it.
    if (!mal_value_is_undefined(roots[1]) && !intl_coerce_options_to_object(vm, roots[1], &roots[1])) goto done;
    if (!intl_check_locale_matcher(vm, roots[1])) goto done;
    bool ns_present;
    MalString *numbering = nullptr;
    if (!intl_option_string(vm, roots[1], "numberingSystem", &numbering, &ns_present)) goto done;
    if (ns_present) {
        roots[4] = mal_value_from_string(numbering);
        if (!intl_is_valid_unicode_type(numbering)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid numberingSystem");
            goto done;
        }
    }
    static const char *const STYLES[] = {"long", "short", "narrow"};
    static const char *const NUMERICS[] = {"always", "auto"};
    bool ok;
    MalString *style = intl_option_enum(vm, roots[1], "style", STYLES, countof(STYLES), "long", &ok);
    if (!ok) goto done;
    roots[5] = mal_value_from_string(style);
    MalString *numeric = intl_option_enum(vm, roots[1], "numeric", NUMERICS, countof(NUMERICS), "always", &ok);
    if (!ok) goto done;
    roots[6] = mal_value_from_string(numeric);
    MalObject *resolved = mal_intrinsic_new_object(vm);
    roots[7] = mal_value_from_object(resolved);
    MalIntlObject *rtf = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_RELATIVE_TIME_FORMAT, nullptr, roots[7]);
    roots[8] = mal_value_from_intl_object(rtf);
    usize locale_len = mal_string_length(locale);
    usize numbering_len = ns_present ? mal_string_length(numbering) : 0;
    usize bytes_needed;
    if (!mal_checked_size_add(locale_len, numbering_len, SIZE_MAX - 2, &bytes_needed)) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    bytes_needed += 2;
    byte stack[256];
    byte *bytes = bytes_needed <= sizeof(stack) ? stack : malloc(bytes_needed);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    byte *numbering_bytes = bytes + locale_len + 1;
    bool ascii = intl_tag_utf8(locale, bytes, locale_len + 1, &locale_len);
    if (ns_present) ascii = ascii && intl_tag_utf8(numbering, numbering_bytes, numbering_len + 1, &numbering_len);
    MalI18nRelativeResolved native = {0};
    if (ascii) rtf->handle = mal_i18n_relative_time_new(bytes, locale_len, numbering_bytes, numbering_len, intl_length_code(style), intl_string_eq_ascii(numeric, "auto"), &native);
    if (rtf->handle != nullptr) mal_heap_charge_external(&vm->heap, native.heap_bytes);
    if (bytes != stack) free(bytes);
    if (rtf->handle == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not create relative time formatter");
        goto done;
    }
    roots[9] = native.locale_matches_input ? roots[3] : mal_value_from_string(mal_string_new_ascii(&vm->heap, native.locale, native.locale_len));
    intl_resolved_set(vm, resolved, "locale", roots[9]);
    roots[9] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.numbering_system, native.numbering_len));
    intl_resolved_set(vm, resolved, "style", roots[5]);
    intl_resolved_set(vm, resolved, "numeric", roots[6]);
    intl_resolved_set(vm, resolved, "numberingSystem", roots[9]);
    result = roots[8];
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_relative_time_result(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool to_parts) {
    MalIntlObject *rtf;
    if (!intl_this(vm, this_value, MAL_INTL_RELATIVE_TIME_FORMAT, &rtf, "Intl.RelativeTimeFormat method called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalValue roots[] = {
        this_value,
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        arg_count >= 2 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    c16 stack[256];
    MalI18nRelativePart stack_spans[24];
    c16 *units = stack;
    MalI18nRelativePart *spans = stack_spans;
    f64 value;
    if (!mal_vm_to_number(vm, roots[1], &value)) goto done;
    MalString *unit;
    if (!mal_vm_to_string(vm, roots[2], &unit)) goto done;
    roots[2] = mal_value_from_string(unit);
    if (!isfinite(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Intl.RelativeTimeFormat value must be finite");
        goto done;
    }
    i32 unit_code = intl_relative_unit_code(unit);
    if (unit_code < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid unit for Intl.RelativeTimeFormat");
        goto done;
    }
    usize spans_needed = 0;
    i32 needed = mal_i18n_relative_time_format(rtf->handle, value, unit_code, (uint16_t *) units, countof(stack), to_parts ? spans : nullptr, to_parts ? countof(stack_spans) : 0, to_parts ? &spans_needed : nullptr);
    if (needed < 0) goto format_error;
    if ((usize) needed > countof(stack) || spans_needed > countof(stack_spans)) {
        usize bytes;
        if ((usize) needed > countof(stack)) {
            if (!mal_checked_size_multiply((usize) needed, sizeof(*units), SIZE_MAX, &bytes)) goto allocation_error;
            units = malloc(bytes);
            if (units == nullptr) goto allocation_error;
        }
        if (spans_needed > countof(stack_spans)) {
            if (!mal_checked_size_multiply(spans_needed, sizeof(*spans), SIZE_MAX, &bytes)) goto allocation_error;
            spans = malloc(bytes);
            if (spans == nullptr) goto allocation_error;
        }
        usize expected_parts = spans_needed;
        if (mal_i18n_relative_time_format(rtf->handle, value, unit_code, (uint16_t *) units, units == stack ? countof(stack) : (usize) needed, to_parts ? spans : nullptr, to_parts ? (spans == stack_spans ? countof(stack_spans) : spans_needed) : 0, to_parts ? &spans_needed : nullptr) != needed || spans_needed != expected_parts) goto format_error;
    }
    MalString *pool = mal_string_new_copy(&vm->heap, units, (usize) needed);
    roots[3] = mal_value_from_string(pool);
    if (!to_parts) {
        result = roots[3];
        goto done;
    }
    MalArrayObject *parts = mal_intrinsic_new_array(vm, 0);
    roots[4] = mal_value_from_array_object(parts);
    roots[5] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) INTL_RELATIVE_UNITS[unit_code]));
    static const char *const TYPES[] = {"literal", "integer", "group", "decimal", "fraction"};
    u32 index = 0;
    for (usize i = 0; i < spans_needed; i++) {
        assert(spans[i].kind >= 0 && spans[i].kind < (i32) countof(TYPES));
        MalValue text = mal_value_from_string(mal_string_new_slice(&vm->heap, pool, spans[i].start, spans[i].len));
        MalObject *part = intl_parts_push(vm, parts, &index, TYPES[spans[i].kind], text);
        if (spans[i].kind != MAL_RELATIVE_LITERAL) intl_resolved_set(vm, part, "unit", roots[5]);
    }
    result = roots[4];
    goto done;
 allocation_error:
    mal_vm_throw_allocation_error(vm);
    goto done;
 format_error:
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not format relative time");
 done:
    if (units != stack) free(units);
    if (spans != stack_spans) free(spans);
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_relative_time_format_format(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    return intl_relative_time_result(vm, this_value, args, arg_count, false);
}

static MalValue intl_relative_time_format_format_to_parts(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    return intl_relative_time_result(vm, this_value, args, arg_count, true);
}

static MalValue intl_relative_time_format_resolved_options(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *rtf;
    if (!intl_this(vm, this_value, MAL_INTL_RELATIVE_TIME_FORMAT, &rtf, "Intl.RelativeTimeFormat.prototype.resolvedOptions called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    static const char *const keys[] = {"locale", "style", "numeric", "numberingSystem"};
    return intl_resolved_copy(vm, rtf->data, keys, countof(keys));
}

static MalValue intl_relative_time_format_supported_locales_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    return intl_supported_locales_of_impl(vm, args, arg_count);
}

void mal_intl_install_relative_time_format(MalVm *vm) {
    MalObject *intl_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "RelativeTimeFormat"), 0, intl_relative_time_format_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_RELATIVE_TIME_FORMAT_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_RELATIVE_TIME_FORMAT_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_RELATIVE_TIME_FORMAT_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_RELATIVE_TIME_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.RelativeTimeFormat");

    mal_intrinsic_define_method_n(vm, constructor_object, "supportedLocalesOf", 1, intl_relative_time_format_supported_locales_of);
    mal_intrinsic_define_method_n(vm, prototype, "format", 2, intl_relative_time_format_format);
    mal_intrinsic_define_method_n(vm, prototype, "formatToParts", 2, intl_relative_time_format_format_to_parts);
    mal_intrinsic_define_method_n(vm, prototype, "resolvedOptions", 0, intl_relative_time_format_resolved_options);

    mal_intrinsic_define_data(vm, intl_object, "RelativeTimeFormat", vm->intrinsics[MAL_INTRINSIC_INTL_RELATIVE_TIME_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}


// ---------------------------------------------------------------------------
// Intl.Segmenter — icu::segmenter (grapheme / word / sentence). The segment()
// result is a Segments object (kind MAL_INTL_SEGMENTS) that is iterable and has
// containing(); iteration yields Segment Iterators (kind MAL_INTL_SEGMENT_ITERATOR).
// Both have the text as their `data`. `bound` is the granularity of a Segmenter and of
// its Segments, and the Array below of an iterator, which no program sees.
// ---------------------------------------------------------------------------

typedef enum IntlGranularity {
    INTL_GRAPHEMES,
    INTL_WORDS,
    INTL_SENTENCES,
} IntlGranularity;

/** What an iterator keeps in its Array: these, and then the end of each segment. */
enum {
    INTL_SEGMENTS_NEXT,
    INTL_SEGMENTS_OF_WORDS,
    INTL_SEGMENTS_ENDS,
};

/** Where segments end, as `mal_i18n_segment` tells. */
typedef struct IntlSegmentEnds {
    usize count;
    i32 *ends;
    i32 few[256];
} IntlSegmentEnds;

static void intl_segment_ends_free(IntlSegmentEnds *found) {
    if (found->ends != found->few) free(found->ends);
}

/** False with a pending exception. Otherwise the caller frees what was found. */
static bool intl_segment_ends(MalVm *vm, MalString *input, IntlGranularity granularity, IntlSegmentEnds *found) {
    usize length = mal_string_length(input);
    found->count = 0;
    found->ends = found->few;
    if (length > countof(found->few)) {
        usize bytes;
        found->ends = mal_checked_size_multiply(sizeof(i32), length, SIZE_MAX, &bytes) ? malloc(bytes) : nullptr;
        if (found->ends == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
    }
    MalStringSegment text = mal_string_flat_segment(input);
    if (text.latin1 && granularity == INTL_GRAPHEMES) {
        // No Latin-1 character extends another one; only CR and LF stay together.
        for (usize at = 0; at < length; at++) {
            if (at != 0 && text.latin1_units[at] == '\n' && text.latin1_units[at - 1] == '\r') found->count--;
            found->ends[found->count++] = (i32) at + 1;
        }
        return true;
    }
    found->count = mal_i18n_segment(
        granularity, (const uint16_t *) mal_string_code_units(input), length, found->ends);
    if (found->count <= length) return true;
    intl_segment_ends_free(found);
    mal_vm_throw_allocation_error(vm);
    return false;
}

static i32 intl_segment_end(i32 end) {
    return end < 0 ? ~end : end;
}

static __attribute__((cold, noinline)) MalShape *intl_segment_data_shape_create(MalVm *vm, bool of_words) {
    MalString *keys[] = {
        mal_intrinsic_ascii(vm, "segment"),
        mal_intrinsic_ascii(vm, "index"),
        mal_intrinsic_ascii(vm, "input"),
        mal_intrinsic_ascii(vm, "isWordLike"),
    };
    MalShape *shape = mal_shape_from_string_keys(&vm->heap, keys, of_words ? 4 : 3);
    vm->segment_data_shapes[of_words] = shape;
    return shape;
}

/** The object for a segment: { segment, index, input, [isWordLike] }. */
static MalValue intl_make_segment_data(MalVm *vm, MalString *input, i32 start, i32 end, bool of_words) {
    usize length = (usize) (intl_segment_end(end) - start);
    MalShape *shape = vm->segment_data_shapes[of_words];
    if (shape == nullptr) shape = intl_segment_data_shape_create(vm, of_words);
    MalValue fields[] = {
        length == 1 ? mal_vm_string_index_value(vm, input, (usize) start)
            : mal_value_from_string(mal_string_new_slice(&vm->heap, input, (usize) start, length)),
        mal_value_from_i32(start),
        mal_value_from_string(input),
        mal_value_new_boolean(end < 0),
    };
    return mal_value_from_ordinary_object(mal_object_new_shaped(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]), shape, fields, of_words ? 4 : 3));
}

static MalValue intl_segmenter_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.Segmenter must be called with new");
        return mal_value_new_undefined();
    }
    MalValue locales = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue options = arg_count >= 2 ? args[1] : mal_value_new_undefined();

    MalString *locale = intl_resolve_base_locale(vm, locales);
    if (locale == nullptr) {
        return mal_value_new_undefined();
    }
    if (!intl_get_options_object(vm, options, &options)) {
        return mal_value_new_undefined();
    }
    if (!intl_check_locale_matcher(vm, options)) {
        return mal_value_new_undefined();
    }
    static const char *const GRANULARITIES[] = {"grapheme", "word", "sentence"};
    bool ok;
    MalString *granularity = intl_option_enum(vm, options, "granularity", GRANULARITIES, countof(GRANULARITIES), "grapheme", &ok);
    if (!ok) {
        return mal_value_new_undefined();
    }

    MalObject *resolved = mal_intrinsic_new_object(vm);
    intl_resolved_set(vm, resolved, "locale", mal_value_from_string(locale));
    intl_resolved_set(vm, resolved, "granularity", mal_value_from_string(granularity));

    MalObject *prototype = intl_resolve_prototype(vm, new_target, MAL_INTRINSIC_INTL_SEGMENTER_PROTOTYPE);
    if (prototype == nullptr) {
        return mal_value_new_undefined();
    }
    MalIntlObject *seg = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_SEGMENTER, nullptr, mal_value_from_object(resolved));
    seg->bound = mal_value_from_i32(intl_string_eq_ascii(granularity, "word") ? INTL_WORDS
        : intl_string_eq_ascii(granularity, "sentence") ? INTL_SENTENCES : INTL_GRAPHEMES);
    return mal_value_from_intl_object(seg);
}

static MalValue intl_segmenter_segment(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    MalIntlObject *seg;
    if (!intl_this(vm, this_value, MAL_INTL_SEGMENTER, &seg, "Intl.Segmenter.prototype.segment called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalString *input;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &input)) {
        return mal_value_new_undefined();
    }
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL_SEGMENTS_PROTOTYPE]);
    MalIntlObject *segments = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_SEGMENTS, nullptr, mal_value_from_string(input));
    segments->bound = seg->bound;
    return mal_value_from_intl_object(segments);
}

static MalValue intl_segmenter_resolved_options(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *seg;
    if (!intl_this(vm, this_value, MAL_INTL_SEGMENTER, &seg, "Intl.Segmenter.prototype.resolvedOptions called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    static const char *const keys[] = {"locale", "granularity"};
    return intl_resolved_copy(vm, seg->data, keys, countof(keys));
}

static MalValue intl_segmenter_supported_locales_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    return intl_supported_locales_of_impl(vm, args, arg_count);
}

// ---- %Segments.prototype% ----

static MalValue intl_segments_containing(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    MalIntlObject *segments;
    if (!intl_this(vm, this_value, MAL_INTL_SEGMENTS, &segments, "Intl.Segments.prototype.containing called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalString *input = mal_value_to_string(segments->data);
    IntlGranularity granularity = (IntlGranularity) mal_value_to_i32(segments->bound);
    f64 index_f;
    if (!mal_vm_to_number(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &index_f)) {
        return mal_value_new_undefined();
    }
    index_f = isnan(index_f) ? 0.0 : trunc(index_f);
    i32 len = (i32) mal_string_length(input);
    if (index_f < 0.0 || index_f >= (f64) len) {
        return mal_value_new_undefined();
    }
    i32 index = (i32) index_f;
    IntlSegmentEnds found;
    if (!intl_segment_ends(vm, input, granularity, &found)) return mal_value_new_undefined();
    usize at = 0;
    while (intl_segment_end(found.ends[at]) <= index) at++;
    i32 start = at == 0 ? 0 : intl_segment_end(found.ends[at - 1]), end = found.ends[at];
    intl_segment_ends_free(&found);
    return intl_make_segment_data(vm, input, start, end, granularity == INTL_WORDS);
}

static MalValue intl_segments_iterator(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *segments;
    if (!intl_this(vm, this_value, MAL_INTL_SEGMENTS, &segments, "Intl.Segments.prototype[@@iterator] called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalString *input = mal_value_to_string(segments->data);
    IntlGranularity granularity = (IntlGranularity) mal_value_to_i32(segments->bound);
    IntlSegmentEnds found;
    if (!intl_segment_ends(vm, input, granularity, &found)) return mal_value_new_undefined();
    usize size = INTL_SEGMENTS_ENDS + found.count;
    MalArrayObject *state = mal_intrinsic_new_array(vm, 0);
    if (size > UINT32_MAX || !mal_array_object_try_fresh_dense_reserve_exact(state, (u32) size)) {
        intl_segment_ends_free(&found);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    mal_array_object_fresh_dense_append_reserved(state, mal_value_from_i32(INTL_SEGMENTS_ENDS));
    mal_array_object_fresh_dense_append_reserved(state, mal_value_new_boolean(granularity == INTL_WORDS));
    for (usize i = 0; i < found.count; i++) {
        mal_array_object_fresh_dense_append_reserved(state, mal_value_from_i32(found.ends[i]));
    }
    intl_segment_ends_free(&found);

    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL_SEGMENT_ITERATOR_PROTOTYPE]);
    MalIntlObject *iter = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_SEGMENT_ITERATOR, nullptr, mal_value_from_string(input));
    iter->bound = mal_value_from_array_object(state);
    return mal_value_from_intl_object(iter);
}

/** Goes on to the next segment and tells about it, unless `data` is null. False after the last one. */
static bool intl_segment_iterator_advance(MalVm *vm, MalIntlObject *iter, MalValue *data) {
    MalArrayObject *state = mal_value_to_array_object(iter->bound);
    MalValue *slots = state->elements;
    u32 at = (u32) mal_value_to_i32(slots[INTL_SEGMENTS_NEXT]);
    if (at == state->dense_count) return false;
    // One number takes the place of another, which is nothing to the collector.
    slots[INTL_SEGMENTS_NEXT] = mal_value_from_i32((i32) at + 1);
    if (data != nullptr) {
        i32 start = at == INTL_SEGMENTS_ENDS ? 0 : intl_segment_end(mal_value_to_i32(slots[at - 1]));
        *data = intl_make_segment_data(vm, mal_value_to_string(iter->data), start, mal_value_to_i32(slots[at]),
            mal_value_is_truthy(slots[INTL_SEGMENTS_OF_WORDS]));
    }
    return true;
}

static MalValue intl_segment_iterator_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *iter;
    if (!intl_this(vm, this_value, MAL_INTL_SEGMENT_ITERATOR, &iter, "Segment Iterator.prototype.next called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    MalValue data = mal_value_new_undefined();
    bool done = !intl_segment_iterator_advance(vm, iter, &data);
    return mal_vm_create_iter_result(vm, data, done);
}

static int intl_segment_iterator_step(
    MalVm *vm, const MalIteratorRecord *record, MalValue *value_out, bool *done_out, bool skip
) {
    MalIntlObject *iter = mal_value_to_intl_object(record->iterator);
    if (iter->kind != MAL_INTL_SEGMENT_ITERATOR || !mal_value_is_native_function_object(record->next_method) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(record->next_method)) !=
            intl_segment_iterator_next) {
        return 0;
    }
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, record->next_method) != vm->current_realm) return 0;
#endif
    *done_out = !intl_segment_iterator_advance(vm, iter, skip ? nullptr : value_out);
    return 1;
}

void mal_intl_install_segmenter(MalVm *vm) {
    MalObject *intl_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "Segmenter"), 0, intl_segmenter_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_SEGMENTER_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_SEGMENTER_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_SEGMENTER_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_SEGMENTER_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.Segmenter");

    mal_intrinsic_define_method_n(vm, constructor_object, "supportedLocalesOf", 1, intl_segmenter_supported_locales_of);
    mal_intrinsic_define_method_n(vm, prototype, "segment", 1, intl_segmenter_segment);
    mal_intrinsic_define_method_n(vm, prototype, "resolvedOptions", 0, intl_segmenter_resolved_options);

    // %Segments.prototype%: ordinary object (no constructor, no @@toStringTag).
    MalObject *segments_proto = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_INTL_SEGMENTS_PROTOTYPE] = mal_value_from_object(segments_proto);
    mal_intrinsic_define_method_n(vm, segments_proto, "containing", 1, intl_segments_containing);
    {
        MalNativeFunctionObject *iter_fn = mal_native_function_object_new_arity(
            &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "[Symbol.iterator]"), 0, intl_segments_iterator
        );
        MalPropertyDesc desc = mal_intrinsic_data_desc(
            mal_value_from_native_function_object(iter_fn), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE
        );
        mal_object_define_own(segments_proto, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &desc);
    }

    // %SegmentIterator.prototype% inherits %IteratorPrototype%.
    MalObject *iter_proto = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_INTL_SEGMENT_ITERATOR_PROTOTYPE] = mal_value_from_object(iter_proto);
    mal_intrinsic_define_method_n(vm, iter_proto, "next", 0, intl_segment_iterator_next);
    intl_set_to_string_tag(vm, iter_proto, "Segmenter String Iterator");

    mal_intrinsic_define_data(vm, intl_object, "Segmenter", vm->intrinsics[MAL_INTRINSIC_INTL_SEGMENTER_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}


static const struct {
    const char *unit;
    const char *display;
    i32 group;
    const char *digital_default;
} DURATION_UNITS[10] = {
    {"years", "yearsDisplay", 0, "short"},
    {"months", "monthsDisplay", 0, "short"},
    {"weeks", "weeksDisplay", 0, "short"},
    {"days", "daysDisplay", 0, "short"},
    {"hours", "hoursDisplay", 1, "numeric"},
    {"minutes", "minutesDisplay", 1, "numeric"},
    {"seconds", "secondsDisplay", 1, "numeric"},
    {"milliseconds", "millisecondsDisplay", 2, "numeric"},
    {"microseconds", "microsecondsDisplay", 2, "numeric"},
    {"nanoseconds", "nanosecondsDisplay", 2, "numeric"},
};

static const char *const DUR_STYLES_DATE[] = {"long", "short", "narrow"};
static const char *const DUR_STYLES_TIME[] = {"long", "short", "narrow", "numeric", "2-digit"};
static const char *const DUR_STYLES_SUBSEC[] = {"long", "short", "narrow", "numeric"};

/** GetOption(options, name, "string", allowed): the matched static string, or
 * null when absent; *ok=false (throw) on an out-of-list value. */
static const char *dur_get_style(MalVm *vm, MalValue options, const char *name, const char *const *allowed, usize count, bool *ok) {
    *ok = true;
    bool present;
    MalString *s = nullptr;
    if (!intl_option_string(vm, options, name, &s, &present)) {
        *ok = false;
        return nullptr;
    }
    if (!present || s == nullptr) {
        return nullptr;
    }
    for (usize i = 0; i < count; i++) {
        if (intl_string_eq_ascii(s, allowed[i])) {
            return allowed[i];
        }
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid duration unit style");
    *ok = false;
    return nullptr;
}

static bool dur_str_eq(const char *a, const char *b) {
    return a != nullptr && strcmp(a, b) == 0;
}

static MalValue intl_duration_format_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Intl.DurationFormat must be called with new");
        return mal_value_new_undefined();
    }
    MalValue locales = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue options = arg_count >= 2 ? args[1] : mal_value_new_undefined();

    MalValue roots[] = {locales, options, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    u8 styles[10], displays[10];
    MalObject *prototype = intl_resolve_prototype(vm, new_target, MAL_INTRINSIC_INTL_DURATION_FORMAT_PROTOTYPE);
    if (prototype == nullptr) goto done;
    roots[2] = mal_value_from_object(prototype);
    MalString *locale = intl_resolve_locale(vm, locales);
    if (locale == nullptr) {
        goto done;
    }
    roots[3] = mal_value_from_string(locale);
    if (!intl_get_options_object(vm, options, &options)) {
        goto done;
    }
    roots[1] = options;
    if (!intl_check_locale_matcher(vm, options)) {
        goto done;
    }

    bool present;
    MalString *numbering_system = nullptr;
    if (!intl_option_string(vm, options, "numberingSystem", &numbering_system, &present)) {
        goto done;
    }
    if (present) roots[4] = mal_value_from_string(numbering_system);
    if (present && !intl_is_valid_unicode_type(numbering_system)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid numberingSystem");
        goto done;
    }

    static const char *const BASE_STYLES[] = {"long", "short", "narrow", "digital"};
    bool ok;
    MalString *base = intl_option_enum(vm, options, "style", BASE_STYLES, countof(BASE_STYLES), "short", &ok);
    if (!ok) {
        goto done;
    }
    roots[5] = mal_value_from_string(base);
    bool digital = intl_string_eq_ascii(base, "digital");
    const char *base_cstr = digital ? "digital" : (intl_string_eq_ascii(base, "long") ? "long" : (intl_string_eq_ascii(base, "narrow") ? "narrow" : "short"));

    MalObject *resolved = mal_intrinsic_new_object(vm);
    roots[6] = mal_value_from_object(resolved);
    intl_resolved_set(vm, resolved, "locale", mal_value_from_string(locale));
    intl_resolved_set(vm, resolved, "numberingSystem", mal_value_from_string(numbering_system != nullptr ? numbering_system : mal_intrinsic_ascii(vm, "latn")));
    intl_resolved_set(vm, resolved, "style", mal_value_from_string(base));

    const char *prev_style = nullptr;
    for (i32 i = 0; i < 10; i++) {
        const char *const *allowed = DURATION_UNITS[i].group == 0 ? DUR_STYLES_DATE : (DURATION_UNITS[i].group == 1 ? DUR_STYLES_TIME : DUR_STYLES_SUBSEC);
        usize allowed_n = DURATION_UNITS[i].group == 0 ? countof(DUR_STYLES_DATE) : (DURATION_UNITS[i].group == 1 ? countof(DUR_STYLES_TIME) : countof(DUR_STYLES_SUBSEC));
        const char *style = dur_get_style(vm, options, DURATION_UNITS[i].unit, allowed, allowed_n, &ok);
        if (!ok) {
            goto done;
        }
        const char *display_default = "always";
        if (style == nullptr) {
            if (digital) {
                bool is_hms = DURATION_UNITS[i].group == 1;
                if (!is_hms) {
                    display_default = "auto";
                }
                style = DURATION_UNITS[i].digital_default;
            } else {
                if (dur_str_eq(prev_style, "fractional") || dur_str_eq(prev_style, "numeric") || dur_str_eq(prev_style, "2-digit")) {
                    display_default = (i == 5 || i == 6) ? "always" : "auto";
                    style = "numeric";
                } else {
                    display_default = "auto";
                    style = base_cstr;
                }
            }
        }
        if (dur_str_eq(style, "numeric") && DURATION_UNITS[i].group == 2) {
            style = "fractional";
            display_default = "auto";
        }
        static const char *const DISPLAYS[] = {"auto", "always"};
        const char *display = dur_get_style(vm, options, DURATION_UNITS[i].display, DISPLAYS, countof(DISPLAYS), &ok);
        if (!ok) {
            goto done;
        }
        if (display == nullptr) {
            display = display_default;
        }
        if (dur_str_eq(display, "always") && dur_str_eq(style, "fractional")) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "fractional unit cannot be displayed always");
            goto done;
        }
        if (dur_str_eq(prev_style, "fractional") && !dur_str_eq(style, "fractional")) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "a unit after a fractional unit must be fractional");
            goto done;
        }
        if (dur_str_eq(prev_style, "numeric") || dur_str_eq(prev_style, "2-digit")) {
            if (!dur_str_eq(style, "fractional") && !dur_str_eq(style, "numeric") && !dur_str_eq(style, "2-digit")) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid unit style after numeric");
                goto done;
            }
            if (i == 5 || i == 6) {
                style = "2-digit";
            }
        }
        styles[i] = dur_str_eq(style, "long") ? 0 : dur_str_eq(style, "short") ? 1 : dur_str_eq(style, "narrow") ? 2 : dur_str_eq(style, "numeric") ? 3 : dur_str_eq(style, "2-digit") ? 4 : 5;
        displays[i] = dur_str_eq(display, "always");
        intl_resolved_set(vm, resolved, DURATION_UNITS[i].unit, mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) (dur_str_eq(style, "fractional") ? "numeric" : style))));
        intl_resolved_set(vm, resolved, DURATION_UNITS[i].display, mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) display)));
        prev_style = style;
    }

    i32 fractional_digits = -1;
    MalValue fd_value;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, "fractionalDigits"), &fd_value)) goto done;
    if (!mal_value_is_undefined(fd_value)) {
        roots[8] = fd_value;
        f64 fd;
        if (!mal_vm_to_number(vm, fd_value, &fd)) {
            goto done;
        }
        if (isnan(fd) || fd < 0.0 || fd > 9.0) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "fractionalDigits out of range");
            goto done;
        }
        fractional_digits = (i32) floor(fd);
        intl_resolved_set(vm, resolved, "fractionalDigits", mal_value_from_i32(fractional_digits));
    }

    MalIntlObject *df = mal_intl_object_new(&vm->heap, prototype, MAL_INTL_DURATION_FORMAT, nullptr, roots[6]);
    roots[7] = mal_value_from_intl_object(df);
    usize locale_len = mal_string_length(locale);
    usize numbering_len = numbering_system == nullptr ? 0 : mal_string_length(numbering_system);
    usize needed;
    if (!mal_checked_size_add(locale_len, numbering_len, SIZE_MAX - 2, &needed)) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    needed += 2;
    byte stack[256];
    byte *bytes = needed <= sizeof(stack) ? stack : malloc(needed);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    byte *numbering = bytes + locale_len + 1;
    bool ascii = intl_tag_utf8(locale, bytes, locale_len + 1, &locale_len);
    if (numbering_system != nullptr) ascii = ascii && intl_tag_utf8(numbering_system, numbering, numbering_len + 1, &numbering_len);
    MalI18nDurationResolved native = {0};
    if (ascii) df->handle = mal_i18n_duration_new(bytes, locale_len, numbering, numbering_len, digital ? 3 : intl_string_eq_ascii(base, "long") ? 0 : intl_string_eq_ascii(base, "narrow") ? 2 : 1, fractional_digits, styles, displays, &native);
    if (df->handle != nullptr) mal_heap_charge_external(&vm->heap, native.heap_bytes);
    if (bytes != stack) free(bytes);
    if (df->handle == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not create duration formatter");
        goto done;
    }
    roots[8] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.locale, native.locale_len));
    intl_resolved_set(vm, resolved, "locale", roots[8]);
    roots[8] = mal_value_from_string(mal_string_new_ascii(&vm->heap, native.numbering, native.numbering_len));
    intl_resolved_set(vm, resolved, "numberingSystem", roots[8]);
    if (native.two_digit_hours && styles[4] == 3) intl_resolved_set(vm, resolved, "hours", mal_value_from_string(mal_intrinsic_ascii(vm, "2-digit")));
    result = roots[7];
 done:
    mal_gc_unroot(&root);
    return result;
}

// ToIntegerIfIntegral is immediate; mixed-sign and aggregate bounds follow all reads.
static bool intl_to_duration_record(MalVm *vm, MalValue input, f64 *units) {
    if (mal_value_is_string(input)) {
        MalString *text = mal_value_to_string(input);
        if (mal_i18n_duration_parse(mal_string_code_units(text), mal_string_length(text), units) == 0) return true;
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid duration string");
        return false;
    }
    if (mal_value_is_temporal_object(input)) {
        // Temporal objects exist only once the Temporal component is linked.
        const MalTemporalOperations *temporal = mal_language_component_operations(MAL_LANGUAGE_COMPONENT_TEMPORAL);
        if (temporal->duration_units(mal_value_to_temporal_object(input), units)) return true;
    }
    if (!mal_value_is_object(input)) {
        mal_vm_throw_error(vm, mal_value_is_string(input) ? MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE : MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "duration must be an object");
        return false;
    }
    MalValue roots[] = {input, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool result = false;
    bool any = false;
    static const u8 order[] = {3, 4, 8, 7, 5, 1, 9, 6, 2, 0};
    memset(units, 0, 10 * sizeof(f64));
    for (usize property = 0; property < countof(order); property++) {
        u8 unit = order[property];
        if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, DURATION_UNITS[unit].unit), &roots[1])) goto done;
        if (mal_value_is_undefined(roots[1])) continue;
        any = true;
        f64 value;
        if (!mal_vm_to_number(vm, roots[1], &value)) goto done;
        if (!isfinite(value) || floor(value) != value) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "duration field must be an integer");
            goto done;
        }
        units[unit] = value;
    }
    if (!any) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "duration must have at least one field");
        goto done;
    }
    result = true;
 done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_duration_format_result(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool to_parts) {
    MalIntlObject *df;
    if (!intl_this(vm, this_value, MAL_INTL_DURATION_FORMAT, &df, "Intl.DurationFormat method called on incompatible receiver")) return mal_value_new_undefined();
    MalValue roots[] = {this_value, arg_count >= 1 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    c16 stack[256];
    MalI18nFormattedPart stack_spans[24];
    c16 *out = stack;
    MalI18nFormattedPart *spans = stack_spans;
    f64 units[10];
    if (!intl_to_duration_record(vm, roots[1], units)) goto done;
    usize spans_needed = 0;
    i32 n = mal_i18n_duration_format(df->handle, units, (uint16_t *) out, countof(stack), to_parts ? spans : nullptr, to_parts ? countof(stack_spans) : 0, to_parts ? &spans_needed : nullptr);
    if (n < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, n == -2 ? "duration is out of range or has inconsistent signs" : "could not format duration");
        goto done;
    }
    if ((usize) n > countof(stack) || spans_needed > countof(stack_spans)) {
        usize bytes;
        if ((usize) n > countof(stack)) {
            if (!mal_checked_size_multiply((usize) n, sizeof(*out), SIZE_MAX, &bytes)) goto allocation_error;
            out = malloc(bytes);
            if (out == nullptr) goto allocation_error;
        }
        if (spans_needed > countof(stack_spans)) {
            if (!mal_checked_size_multiply(spans_needed, sizeof(*spans), SIZE_MAX, &bytes)) goto allocation_error;
            spans = malloc(bytes);
            if (spans == nullptr) goto allocation_error;
        }
        usize expected_parts = spans_needed;
        if (mal_i18n_duration_format(df->handle, units, (uint16_t *) out, out == stack ? countof(stack) : (usize) n, to_parts ? spans : nullptr, to_parts ? (spans == stack_spans ? countof(stack_spans) : spans_needed) : 0, to_parts ? &spans_needed : nullptr) != n || spans_needed != expected_parts) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not format duration");
            goto done;
        }
    }
    result = intl_formatted_result(vm, out, (usize) n, spans, spans_needed, to_parts, INTL_PART_UNIT);
    goto done;
 allocation_error:
    mal_vm_throw_allocation_error(vm);
 done:
    if (out != stack) free(out);
    if (spans != stack_spans) free(spans);
    mal_gc_unroot(&root);
    return result;
}

static MalValue intl_duration_format_format(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    return intl_duration_format_result(vm, this_value, args, arg_count, false);
}

static MalValue intl_duration_format_format_to_parts(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) nt;
    (void) cl;
    return intl_duration_format_result(vm, this_value, args, arg_count, true);
}

static MalValue intl_duration_format_resolved_options(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) args;
    (void) arg_count;
    (void) nt;
    (void) cl;
    MalIntlObject *df;
    if (!intl_this(vm, this_value, MAL_INTL_DURATION_FORMAT, &df, "Intl.DurationFormat.prototype.resolvedOptions called on incompatible receiver")) {
        return mal_value_new_undefined();
    }
    static const char *const keys[] = {
        "locale", "numberingSystem", "style",
        "years", "yearsDisplay", "months", "monthsDisplay", "weeks", "weeksDisplay",
        "days", "daysDisplay", "hours", "hoursDisplay", "minutes", "minutesDisplay",
        "seconds", "secondsDisplay", "milliseconds", "millisecondsDisplay",
        "microseconds", "microsecondsDisplay", "nanoseconds", "nanosecondsDisplay",
        "fractionalDigits",
    };
    return intl_resolved_copy(vm, df->data, keys, countof(keys));
}

static MalValue intl_duration_format_supported_locales_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue cl) {
    (void) this_value;
    (void) nt;
    (void) cl;
    return intl_supported_locales_of_impl(vm, args, arg_count);
}

static MalValue intl_duration_format_to_locale_string(MalVm *vm, MalValue duration, MalValue locales, MalValue options) {
    MalValue roots[] = {duration, locales, options, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue constructor = vm->intrinsics[MAL_INTRINSIC_INTL_DURATION_FORMAT_CONSTRUCTOR];
    roots[3] = intl_duration_format_constructor(vm, mal_value_new_undefined(), &roots[1], 2, constructor, constructor);
    MalValue result = mal_value_is_undefined(roots[3])
        ? mal_value_new_undefined()
        : intl_duration_format_result(vm, roots[3], &roots[0], 1, false);
    mal_gc_unroot(&root);
    return result;
}

void mal_intl_install_duration_format(MalVm *vm) {
    MalObject *intl_object = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_INTL]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "DurationFormat"), 0, intl_duration_format_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_INTL_DURATION_FORMAT_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_INTL_DURATION_FORMAT_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_INTL_DURATION_FORMAT_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_INTL_DURATION_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    intl_set_to_string_tag(vm, prototype, "Intl.DurationFormat");

    mal_intrinsic_define_method_n(vm, constructor_object, "supportedLocalesOf", 1, intl_duration_format_supported_locales_of);
    mal_intrinsic_define_method_n(vm, prototype, "format", 1, intl_duration_format_format);
    mal_intrinsic_define_method_n(vm, prototype, "formatToParts", 1, intl_duration_format_format_to_parts);
    mal_intrinsic_define_method_n(vm, prototype, "resolvedOptions", 0, intl_duration_format_resolved_options);

    mal_intrinsic_define_data(vm, intl_object, "DurationFormat", vm->intrinsics[MAL_INTRINSIC_INTL_DURATION_FORMAT_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------

void mal_intl_install_namespace(MalVm *vm) {
    MalObject *intl = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_INTL] = mal_value_from_object(intl);
    intl_set_to_string_tag(vm, intl, "Intl");

    mal_intrinsic_define_method_n(vm, intl, "getCanonicalLocales", 1, intl_get_canonical_locales);
    intl_install_locale(vm, intl);
}

static usize intl_collator_release(void *handle) {
    mal_i18n_collator_free(handle);
    return 0;
}

static usize intl_plural_rules_release(void *handle) {
    mal_i18n_plural_rules_free(handle);
    return 0;
}

static usize intl_list_format_release(void *handle) {
    mal_i18n_list_formatter_free(handle);
    return 0;
}

static usize intl_display_names_release(void *handle) {
    mal_i18n_display_names_free(handle);
    return 0;
}

const MalIntlServiceOperations mal_intl_namespace_operations = {
    .case_locale = intl_case_locale,
};

const MalIntlServiceOperations mal_intl_collator_operations = {
    .release = intl_collator_release,
    .locale_compare_range = intl_collator_locale_compare_range,
};

const MalIntlServiceOperations mal_intl_plural_rules_operations = {
    .release = intl_plural_rules_release,
};

const MalIntlServiceOperations mal_intl_number_format_operations = {
    .release = mal_i18n_number_formatter_free,
    .number_to_locale_string = intl_number_format_to_locale_string,
};

const MalIntlServiceOperations mal_intl_date_time_format_operations = {
    .release = mal_i18n_datetime_formatter_free,
    .date_to_locale_string = intl_date_time_format_to_locale_string,
    .temporal_to_locale_string = intl_date_time_format_temporal_to_locale_string,
};

const MalIntlServiceOperations mal_intl_list_format_operations = {
    .release = intl_list_format_release,
};

const MalIntlServiceOperations mal_intl_display_names_operations = {
    .release = intl_display_names_release,
};

const MalIntlServiceOperations mal_intl_relative_time_format_operations = {
    .release = mal_i18n_relative_time_free,
};

const MalIntlServiceOperations mal_intl_duration_format_operations = {
    .release = mal_i18n_duration_free,
    .temporal_to_locale_string = intl_duration_format_to_locale_string,
};

const MalIntlServiceOperations mal_intl_segmenter_operations = {
    .step_iterator = intl_segment_iterator_step,
};
