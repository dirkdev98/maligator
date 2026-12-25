#include "web_globals.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "ascii.h"
#include "array_buffer_object.h"
#include "array_object.h"
#include "base64.h"
#include "builtin_data_view.h"
#include "builtin_math.h"
#include "checked_size.h"
#include "date_object.h"
#include "entropy.h"
#include "web_events_object.h"
#include "web_text_encodings.h"
#include "function_object.h"
#include "gc.h"
#include "gc_cpu_linux.h"
#include "heap.h"
#include "heap_string.h"
#include "text_buffer.h"
#include "heap_symbol.h"
#include "hex.h"
#include "intrinsics.h"
#include "map_object.h"
#include "set_object.h"
#include "rooted_collection.h"
#include "secure_scrub.h"
#include "serialize.h"
#include "workers.h"
#include "microtask.h"
#include "monotonic_clock.h"
#include "node_byte_array.h"
#include "node_module.h"
#include "object.h"
#include "object_ops.h"
#include "property_iter.h"
#include "property_store.h"
#include "table.h"
#include "utf16.h"
#include "utf8.h"
#include "typed_array_object.h"
#include "value.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"
#include "web_surface.h"

/* Per-isolate baselines captured at install: each worker has its own timeOrigin. */
static MAL_ISOLATE_LOCAL f64 mal_web_time_origin_ms = 0;   // wall-clock ms (performance.timeOrigin)
static MAL_ISOLATE_LOCAL u64 mal_web_mono_base_ns = 0;     // CLOCK_MONOTONIC ns

/* ---------------------------------------------------------------------------
 * TextEncoder / TextDecoder.
 * --------------------------------------------------------------------------- */

/* Extract the byte range of a BufferSource (TypedArray, ArrayBuffer, or
 * DataView). Returns true with *out set (possibly empty) on success. On
 * failure it throws and returns false: a TypeError for a non-BufferSource value,
 * or for an out-of-bounds DataView or one backed by a resizable buffer. A
 * detached backing store reads as empty rather than an error. */
static bool mal_web_buffer_source(MalVm *vm, MalValue v, MalBufferSourceSpan *out) {
    MalBufferSourceSpanStatus status = mal_buffer_source_span(v, out);
    if (status == MAL_BUFFER_SOURCE_SPAN_OK) {
        if (mal_value_is_data_view_object(v) && out->resizable) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "DataView has a resizable or out-of-bounds ArrayBuffer");
            return false;
        }
        return true;
    }
    if (status == MAL_BUFFER_SOURCE_SPAN_DETACHED
        || (status == MAL_BUFFER_SOURCE_SPAN_OUT_OF_BOUNDS
            && mal_value_is_typed_array_object(v))) {
        *out = (MalBufferSourceSpan) {0};
        return true;
    }
    if (status == MAL_BUFFER_SOURCE_SPAN_OUT_OF_BOUNDS) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "DataView has a resizable or out-of-bounds ArrayBuffer");
        return false;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "decode input must be an ArrayBuffer, TypedArray, or DataView");
    return false;
}

/* OrdinaryCreateFromConstructor: allocate a plain object whose [[Prototype]] is
 * new_target.prototype (falling back to %Object.prototype%). Native constructors
 * receive `this` = undefined, so they must build their own instance. */
static MalObject *mal_web_ordinary_instance(MalVm *vm, MalValue new_target) {
    MalObject *proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    if (mal_value_is_object(new_target)) {
        MalValue proto_value = mal_vm_function_prototype(vm, new_target);
        if (mal_value_is_object(proto_value)) {
            proto = mal_value_to_object(proto_value);
        }
    }
    return mal_object_new(&vm->heap, proto);
}

static MalValue mal_web_text_encoder_ctor(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) this_value;
    (void) args;
    (void) argc;
    (void) callee;
    // `new TextEncoder()`: an ordinary object over the prototype (UTF-8, stateless).
    return mal_value_from_object(mal_web_ordinary_instance(vm, nt));
}

static MalValue mal_web_text_encoder_encode(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalString *str;
    MalValue input = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]);
    if (mal_value_is_undefined(input)) {
        return mal_byte_array_allocate(vm, prototype, 0, false, false);
    }
    if (!mal_vm_to_string(vm, input, &str)) {
        return mal_value_new_undefined();
    }
    return mal_byte_array_from_utf8(vm, prototype, str, false);
}

/* encodeInto(source, destination): write source's UTF-8 into destination's bytes,
 * never splitting a code point; returns { read, written }. */
static MalValue mal_web_text_encoder_encode_into(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalString *str;
    if (argc < 1 || !mal_vm_to_string(vm, args[0], &str)) {
        if (argc < 1) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "encodeInto requires a source");
        }
        return mal_value_new_undefined();
    }
    if (argc < 2 || !mal_value_is_typed_array_object(args[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "encodeInto destination must be a Uint8Array");
        return mal_value_new_undefined();
    }
    MalTypedArrayObject *ta = mal_value_to_typed_array_object(args[1]);
    byte *dst = nullptr;
    if (ta->buffer != nullptr && ta->buffer->data != nullptr) {
        dst = (byte *) ta->buffer->data + ta->byte_offset;
    }
    usize cap = mal_typed_array_object_byte_length(ta);

    usize read = 0;
    usize written = 0;
    if (dst != nullptr && ta->buffer->shared_memory != nullptr && cap > 0) {
        byte *staged = malloc(cap);
        if (staged == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        mal_string_utf8_encode_into(str, staged, cap, &read, &written);
        mal_shared_bytes_write(dst, staged, written);
        free(staged);
    } else {
        mal_string_utf8_encode_into(str, dst, cap, &read, &written);
    }

    MalObject *result = mal_intrinsic_new_object(vm);
    mal_object_set(result, mal_intrinsic_string_key(vm, (const byte *) "read"),
        mal_value_from_f64((f64) read));
    mal_object_set(result, mal_intrinsic_string_key(vm, (const byte *) "written"),
        mal_value_from_f64((f64) written));
    return mal_value_from_object(result);
}

typedef enum {
    MAL_TEXT_ENCODING_UTF8,
    MAL_TEXT_ENCODING_UTF16LE,
    MAL_TEXT_ENCODING_UTF16BE,
    MAL_TEXT_ENCODING_SINGLE_BYTE,
} MalTextEncoding;

/* Per-instance TextDecoder options and streaming state, packed as an int32 stored
 * on the instance under a private "brand" symbol carried in each function's slot
 * 0 (the StringDecoder pattern). At most three bytes can be pending for each of
 * the UTF encodings. The brand doubles as a receiver check. */
#define MAL_TEXT_DECODER_FATAL 1
#define MAL_TEXT_DECODER_IGNORE_BOM 2
#define MAL_TEXT_DECODER_ENCODING_SHIFT 2
#define MAL_TEXT_DECODER_ENCODING_MASK (3 << MAL_TEXT_DECODER_ENCODING_SHIFT)
#define MAL_TEXT_DECODER_ACTIVE (1 << 4)
#define MAL_TEXT_DECODER_BOM_SEEN (1 << 5)
#define MAL_TEXT_DECODER_PENDING_COUNT_SHIFT 6
#define MAL_TEXT_DECODER_PENDING_COUNT_MASK (3 << MAL_TEXT_DECODER_PENDING_COUNT_SHIFT)
#define MAL_TEXT_DECODER_PENDING_BYTES_SHIFT 8
#define MAL_TEXT_DECODER_BASE_MASK 0x0f
// A single-byte encoding never has pending bytes, so its index takes their place.
#define MAL_TEXT_DECODER_SINGLE_BYTE_SHIFT MAL_TEXT_DECODER_PENDING_BYTES_SHIFT

static bool mal_web_is_encoding_label_whitespace(c16 unit) {
    return unit == ' ' || unit == '\t' || unit == '\n' || unit == '\r' || unit == '\f';
}

static bool mal_web_encoding_label_matches(
    const c16 *label, usize length, const char *const *aliases, usize alias_count) {
    for (usize a = 0; a < alias_count; a++) {
        if (mal_ascii_units_equal_ci(label, length, aliases[a])) return true;
    }
    return false;
}

/* The encoding bits of the state for an Encoding Standard label. False for a label that
 * names none of the supported encodings. */
static bool mal_web_text_encoding(const MalString *label, u32 *out) {
    static const char *const utf8_aliases[] = {"utf-8", "utf8", "unicode-1-1-utf-8",
        "unicode11utf8", "unicode20utf8", "x-unicode20utf8"};
    static const char *const utf16le_aliases[] = {
        "csunicode", "iso-10646-ucs-2", "ucs-2", "unicode", "unicodefeff", "utf-16", "utf-16le"};
    static const char *const utf16be_aliases[] = {"unicodefffe", "utf-16be"};
    const c16 *units = mal_string_code_units(label);
    usize length = mal_string_length(label);
    while (length > 0 && mal_web_is_encoding_label_whitespace(units[length - 1])) length--;
    while (length > 0 && mal_web_is_encoding_label_whitespace(units[0])) units++, length--;
    MalTextEncoding encoding;
    if (mal_web_encoding_label_matches(units, length, utf8_aliases, countof(utf8_aliases))) {
        encoding = MAL_TEXT_ENCODING_UTF8;
    } else if (mal_web_encoding_label_matches(units, length, utf16le_aliases, countof(utf16le_aliases))) {
        encoding = MAL_TEXT_ENCODING_UTF16LE;
    } else if (mal_web_encoding_label_matches(units, length, utf16be_aliases, countof(utf16be_aliases))) {
        encoding = MAL_TEXT_ENCODING_UTF16BE;
    } else {
        int single_byte = mal_single_byte_encoding_find(units, length);
        if (single_byte < 0) return false;
        *out = (u32) MAL_TEXT_ENCODING_SINGLE_BYTE << MAL_TEXT_DECODER_ENCODING_SHIFT
            | (u32) single_byte << MAL_TEXT_DECODER_SINGLE_BYTE_SHIFT;
        return true;
    }
    *out = (u32) encoding << MAL_TEXT_DECODER_ENCODING_SHIFT;
    return true;
}

static MalKey mal_web_text_decoder_brand_key(MalValue callee) {
    MalValue brand = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    return (MalKey) {.kind = MAL_KEY_SYMBOL, .value = brand};
}

/* Read the option flags off `self`, or throw a TypeError for a receiver that was
 * not produced by this TextDecoder constructor. */
static bool mal_web_text_decoder_flags(MalVm *vm, MalValue self, MalValue callee, i32 *out) {
    if (mal_value_is_object(self) && mal_value_is_native_function_object(callee)) {
        MalPropertyLookup lookup =
            mal_object_get_own(mal_value_to_object(self), mal_web_text_decoder_brand_key(callee));
        if (lookup.present && mal_value_is_int32(lookup.desc.value)) {
            *out = mal_value_to_i32(lookup.desc.value);
            return true;
        }
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "TextDecoder method called on an incompatible receiver");
    return false;
}

static void mal_web_text_decoder_set_flags(
    MalValue self, MalValue callee, i32 flags) {
    mal_object_set(mal_value_to_object(self), mal_web_text_decoder_brand_key(callee),
        mal_value_from_i32(flags));
}

static usize mal_web_utf8_stream_prefix(const byte *bytes, usize len) {
    // A valid incomplete sequence is at most three bytes long. Its lead
    // cannot continue a preceding sequence, even after decoder reconsumption.
    for (usize count = 1; count <= 3 && count <= len; count++) {
        usize start = len - count;
        u8 lead = (u8) bytes[start];
        if ((lead & 0xc0) == 0x80) continue;
        if (lead < 0xc2 || lead > 0xf4) return len;
        usize width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
        if (count >= width) return len;
        if (count > 1) {
            u8 second = (u8) bytes[start + 1];
            if ((lead == 0xe0 && second < 0xa0) || (lead == 0xed && second > 0x9f) ||
                (lead == 0xf0 && second < 0x90) || (lead == 0xf4 && second > 0x8f)) return len;
        }
        return start;
    }
    return len;
}

static usize mal_web_utf16_stream_prefix(
    const byte *bytes, usize len, bool big_endian) {
    usize pending = len % 2;
    usize complete = len - pending;
    if (complete >= 2) {
        u8 first = (u8) bytes[complete - 2];
        u8 second = (u8) bytes[complete - 1];
        c16 unit = big_endian
            ? (c16) ((first << 8) | second)
            : (c16) ((second << 8) | first);
        if (mal_utf16_is_lead_surrogate(unit)) {
            pending += 2;
        }
    }
    return len - pending;
}

/* A null result is a failed allocation, which the throwers of a coded error report. */
static MalString *mal_web_encoding_message(MalVm *vm, const char *before, MalString *encoding, const char *after) {
    MalValue rooted = mal_value_from_string(encoding);
    MalRootSpan root;
    mal_gc_root(&root, &rooted, 1);
    MalTextBuffer text = {.heap = &vm->heap};
    MalString *message = nullptr;
    if (mal_text_buffer_append_ascii(&text, (const byte *) before) == MAL_TEXT_BUFFER_OK
        && mal_text_buffer_append_string(&text, encoding) == MAL_TEXT_BUFFER_OK
        && mal_text_buffer_append_ascii(&text, (const byte *) after) == MAL_TEXT_BUFFER_OK) {
        message = mal_text_buffer_finish(&vm->heap, &text);
    } else {
        mal_text_buffer_dispose(&text);
    }
    mal_gc_unroot(&root);
    return message;
}

/* Node decodes a single-byte encoding in script and the others natively, so only the error of
 * the first is one of its own error classes. */
static void mal_web_throw_invalid_encoded_data(MalVm *vm, MalTextDecoderState state) {
    MalString *message = mal_web_encoding_message(vm, "The encoded data was not valid for encoding ",
        mal_value_to_string(mal_text_decoder_state_encoding(vm, state)), "");
    bool single_byte = (state & MAL_TEXT_DECODER_ENCODING_MASK) >> MAL_TEXT_DECODER_ENCODING_SHIFT
        == MAL_TEXT_ENCODING_SINGLE_BYTE;
    (single_byte ? mal_node_throw_code_string : mal_node_throw_plain_code_string)(
        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_ENCODING_INVALID_ENCODED_DATA");
}

bool mal_text_decoder_state_init(
    MalVm *vm, MalValue label, MalValue options, MalTextDecoderState *out) {
    u32 state = (u32) MAL_TEXT_ENCODING_UTF8 << MAL_TEXT_DECODER_ENCODING_SHIFT;
    if (!mal_value_is_undefined(label)) {
        MalString *label_string;
        if (!mal_vm_to_string(vm, label, &label_string)) {
            return false;
        }
        if (!mal_web_text_encoding(label_string, &state)) {
            mal_node_throw_code_string(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                mal_web_encoding_message(vm, "The \"", label_string, "\" encoding is not supported"),
                "ERR_ENCODING_NOT_SUPPORTED");
            return false;
        }
    }
    if (mal_value_is_object(options)) {
        MalValue value;
        if (!mal_vm_get_property(vm, options,
                mal_intrinsic_string_key(vm, (const byte *) "fatal"), &value)) {
            return false;
        }
        if (mal_value_is_truthy(value)) {
            state |= MAL_TEXT_DECODER_FATAL;
        }
        if (!mal_vm_get_property(vm, options,
                mal_intrinsic_string_key(vm, (const byte *) "ignoreBOM"), &value)) {
            return false;
        }
        if (mal_value_is_truthy(value)) {
            state |= MAL_TEXT_DECODER_IGNORE_BOM;
        }
    }
    *out = state;
    return true;
}

static MalValue mal_web_text_decoder_ctor(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) this_value;
    // Read fatal/ignoreBOM from the options dictionary before allocating so a
    // throwing getter aborts construction cleanly.
    MalTextDecoderState state;
    if (!mal_text_decoder_state_init(vm, argc >= 1 ? args[0] : mal_value_new_undefined(),
            argc >= 2 ? args[1] : mal_value_new_undefined(), &state)) {
        return mal_value_new_undefined();
    }
    MalValue instance = mal_value_from_object(mal_web_ordinary_instance(vm, nt));
    MalRootSpan rs;
    mal_gc_root(&rs, &instance, 1);
    MalPropertyDesc desc =
        mal_intrinsic_data_desc(mal_value_from_i32((i32) state), MAL_PROPERTY_WRITABLE);
    mal_object_define_own(
        mal_value_to_object(instance), mal_web_text_decoder_brand_key(callee), &desc);
    mal_gc_unroot(&rs);
    return instance;
}

MalValue mal_text_decoder_state_encoding(MalVm *vm, MalTextDecoderState state) {
    MalTextEncoding encoding =
        (MalTextEncoding) ((state & MAL_TEXT_DECODER_ENCODING_MASK) >> MAL_TEXT_DECODER_ENCODING_SHIFT);
    if (encoding == MAL_TEXT_ENCODING_SINGLE_BYTE) {
        return mal_value_from_string(
            mal_single_byte_encoding_name(vm, (u8) (state >> MAL_TEXT_DECODER_SINGLE_BYTE_SHIFT)));
    }
    const byte *name = encoding == MAL_TEXT_ENCODING_UTF16LE ? (const byte *) "utf-16le"
        : encoding == MAL_TEXT_ENCODING_UTF16BE                  ? (const byte *) "utf-16be"
                                                                 : (const byte *) "utf-8";
    return mal_value_from_string(mal_intrinsic_ascii(vm, name));
}

bool mal_text_decoder_state_fatal(MalTextDecoderState state) {
    return (state & MAL_TEXT_DECODER_FATAL) != 0;
}

bool mal_text_decoder_state_ignore_bom(MalTextDecoderState state) {
    return (state & MAL_TEXT_DECODER_IGNORE_BOM) != 0;
}

static MalValue mal_web_text_decoder_get_encoding(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    i32 flags;
    if (!mal_web_text_decoder_flags(vm, self, callee, &flags)) {
        return mal_value_new_undefined();
    }
    return mal_text_decoder_state_encoding(vm, (MalTextDecoderState) flags);
}

static MalValue mal_web_text_decoder_get_fatal(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    i32 flags;
    if (!mal_web_text_decoder_flags(vm, self, callee, &flags)) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(mal_text_decoder_state_fatal((MalTextDecoderState) flags));
}

static MalValue mal_web_text_decoder_get_ignore_bom(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    i32 flags;
    if (!mal_web_text_decoder_flags(vm, self, callee, &flags)) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(mal_text_decoder_state_ignore_bom((MalTextDecoderState) flags));
}

MalValue mal_text_decoder_state_decode(
    MalVm *vm, MalTextDecoderState *decoder, MalValue input, bool stream) {
    MalBufferSourceSpan span = {0};
    if (!mal_value_is_undefined(input) && !mal_web_buffer_source(vm, input, &span)) {
        return mal_value_new_undefined();
    }
    u32 flags = *decoder;
    const byte *bytes = span.data;
    usize len = span.length;

    u32 state = flags;
    if ((state & MAL_TEXT_DECODER_ACTIVE) == 0) {
        state &= MAL_TEXT_DECODER_BASE_MASK;
    }
    MalTextEncoding encoding =
        (MalTextEncoding) ((flags & MAL_TEXT_DECODER_ENCODING_MASK) >> MAL_TEXT_DECODER_ENCODING_SHIFT);

    if (encoding == MAL_TEXT_ENCODING_SINGLE_BYTE) {
        bool had_error;
        MalString *string = mal_single_byte_decode(
            vm, (u8) (flags >> MAL_TEXT_DECODER_SINGLE_BYTE_SHIFT), &span, &had_error);
        if (string == nullptr) return mal_value_new_undefined();
        if (had_error && (flags & MAL_TEXT_DECODER_FATAL) != 0) {
            mal_web_throw_invalid_encoded_data(vm, flags);
            return mal_value_new_undefined();
        }
        return mal_value_from_string(string);
    }

    usize old_pending =
        (state & MAL_TEXT_DECODER_PENDING_COUNT_MASK) >> MAL_TEXT_DECODER_PENDING_COUNT_SHIFT;
    if (len > SIZE_MAX - old_pending) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "TextDecoder.decode input is too large");
        return mal_value_new_undefined();
    }
    // At least three new bytes make the incomplete suffix independent of the
    // previous chunk. Only the leading scalar can consume bytes from both.
    bool separate_pending = encoding == MAL_TEXT_ENCODING_UTF8 && old_pending != 0 &&
        len >= 3 && !span.shared;
    usize total = separate_pending ? len : old_pending + len;
    byte small[64];
    byte *combined_storage = nullptr;
    const byte *combined = bytes;
    const byte *carry = nullptr;
    if (old_pending != 0 || (span.shared && len > 0)) {
        byte *staged = small;
        if (!separate_pending && total > sizeof(small)) {
            combined_storage = malloc(total);
            if (combined_storage == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return mal_value_new_undefined();
            }
            staged = combined_storage;
        }
        u32 packed = state >> MAL_TEXT_DECODER_PENDING_BYTES_SHIFT;
        for (usize i = 0; i < old_pending; i++) {
            staged[i] = (byte) (packed >> (i * 8));
        }
        if (separate_pending) {
            carry = staged;
        } else {
            // The decoders can reread bytes, so shared input needs an atomic snapshot.
            mal_buffer_source_span_read(&span, 0, staged + old_pending, len);
            combined = staged;
        }
    }

    usize decode_len = total;
    if (stream) {
        decode_len = encoding == MAL_TEXT_ENCODING_UTF8
            ? mal_web_utf8_stream_prefix(combined, total)
            : mal_web_utf16_stream_prefix(
                  combined, total, encoding == MAL_TEXT_ENCODING_UTF16BE);
    }
    usize pending = total - decode_len;
    state &= MAL_TEXT_DECODER_BASE_MASK | MAL_TEXT_DECODER_BOM_SEEN;
    if (stream) state |= MAL_TEXT_DECODER_ACTIVE;
    state |= (u32) pending << MAL_TEXT_DECODER_PENDING_COUNT_SHIFT;
    for (usize i = 0; i < pending; i++) {
        state |= (u32) (u8) combined[decode_len + i]
            << (MAL_TEXT_DECODER_PENDING_BYTES_SHIFT + i * 8);
    }

    if (encoding == MAL_TEXT_ENCODING_UTF8) {
        usize start = 0;
        bool strip_bom = (state & (MAL_TEXT_DECODER_BOM_SEEN | MAL_TEXT_DECODER_IGNORE_BOM)) == 0;
        if (decode_len > 0 || separate_pending) {
            state |= MAL_TEXT_DECODER_BOM_SEEN;
            if (!separate_pending && strip_bom && decode_len >= 3 &&
                (u8) combined[0] == 0xef && (u8) combined[1] == 0xbb &&
                (u8) combined[2] == 0xbf) start = 3;
        }
        bool had_error;
        MalUtf8DecodeStatus status;
        MalString *string = separate_pending
            ? mal_string_from_utf8_with_pending(&vm->heap, carry, old_pending,
                combined, decode_len, strip_bom, &had_error, &status)
            : mal_string_from_utf8_report(&vm->heap, start == 0 ? combined : combined + start,
                decode_len - start, &had_error, &status);
        free(combined_storage);
        if (string == nullptr) {
            if (status == MAL_UTF8_DECODE_LENGTH_OVERFLOW) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                    "Invalid string length");
            } else {
                mal_vm_throw_allocation_error(vm);
            }
            return mal_value_new_undefined();
        }
        *decoder = state;
        if ((flags & MAL_TEXT_DECODER_FATAL) != 0 && had_error) {
            mal_web_throw_invalid_encoded_data(vm, flags);
            return mal_value_new_undefined();
        }
        return mal_value_from_string(string);
    }

    usize count;
    bool had_error;
    c16 *units = mal_utf16_decode_report(
        combined, decode_len, encoding == MAL_TEXT_ENCODING_UTF16BE, &count, &had_error);
    free(combined_storage);
    if (units == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }

    usize start = 0;
    if ((state & MAL_TEXT_DECODER_BOM_SEEN) == 0 && count > 0) {
        state |= MAL_TEXT_DECODER_BOM_SEEN;
        if ((state & MAL_TEXT_DECODER_IGNORE_BOM) == 0 && units[0] == 0xfeff) {
            start = 1;
        }
    }
    *decoder = state;
    if ((flags & MAL_TEXT_DECODER_FATAL) != 0 && had_error) {
        free(units);
        mal_web_throw_invalid_encoded_data(vm, flags);
        return mal_value_new_undefined();
    }
    MalValue s =
        mal_value_from_string(mal_string_new_copy(&vm->heap, units + start, count - start));
    free(units);
    return s;
}

static MalValue mal_web_text_decoder_decode(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    i32 flags;
    if (!mal_web_text_decoder_flags(vm, self, callee, &flags)) {
        return mal_value_new_undefined();
    }
    MalValue input = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalBufferSourceSpan span = {0};
    if (!mal_value_is_undefined(input) && !mal_web_buffer_source(vm, input, &span)) {
        return mal_value_new_undefined();
    }

    bool stream = false;
    MalValue options = argc >= 2 ? args[1] : mal_value_new_undefined();
    if (!mal_value_is_undefined(options) && !mal_value_is_null(options)) {
        if (!mal_value_is_object(options)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "TextDecoder.decode options must be an object");
            return mal_value_new_undefined();
        }
        MalValue value;
        if (!mal_vm_get_property(vm, options,
                mal_intrinsic_string_key(vm, (const byte *) "stream"), &value)) {
            return mal_value_new_undefined();
        }
        stream = mal_value_is_truthy(value);
    }

    // Dictionary conversion can detach or resize the input backing store, so the
    // decode steps convert the input again.
    MalTextDecoderState state = (MalTextDecoderState) flags;
    MalValue result = mal_text_decoder_state_decode(vm, &state, input, stream);
    if (state != (MalTextDecoderState) flags) {
        mal_web_text_decoder_set_flags(self, callee, (i32) state);
    }
    return result;
}

/* Install a class: constructor (writable+configurable on global), prototype with
 * a "constructor" backref and an `encoding` data property. Returns the prototype. */
static MalObject *mal_web_install_class(
    MalVm *vm, MalObject *global_this, const byte *name, i32 length,
    MalNativeFunctionCallback ctor_fn, const char *encoding) {
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *obj_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);

    MalObject *proto = mal_object_new(&vm->heap, obj_proto);
    MalNativeFunctionObject *ctor = mal_native_function_object_new_arity(
        &vm->heap, fn_proto, mal_intrinsic_ascii(vm, name), length, ctor_fn);
    mal_native_function_object_set_constructor(ctor);

    mal_intrinsic_define_data(vm, (MalObject *) ctor, (const byte *) "prototype",
        mal_value_from_object(proto), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, proto, (const byte *) "constructor",
        mal_value_from_native_function_object(ctor),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, proto, (const byte *) "encoding",
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) encoding)),
        MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, global_this, name, mal_value_from_native_function_object(ctor),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    return proto;
}

/* A native function carrying `brand` in slot 0, so its callback can recover the
 * per-instance state key from `callee` (the TextDecoder brand pattern). */
static MalNativeFunctionObject *mal_web_branded_function(
    MalVm *vm, const byte *name, i32 length, MalNativeFunctionCallback fn, MalValue brand) {
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    return mal_native_function_object_new_with_slots_arity(
        &vm->heap, fn_proto, mal_intrinsic_ascii(vm, name), length, fn, &brand, 1);
}

/* Define a readonly accessor whose getter carries `brand` in slot 0. */
static void mal_web_define_branded_getter(MalVm *vm, MalObject *proto, const byte *name,
    MalNativeFunctionCallback getter, MalValue brand) {
    MalPropertyDesc desc = {
        .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
        .value = mal_value_new_undefined(),
        .getter = mal_value_from_native_function_object(
            mal_web_branded_function(vm, name, 0, getter, brand)),
        .setter = mal_value_new_undefined(),
    };
    mal_object_define_own(proto, mal_intrinsic_string_key(vm, name), &desc);
}

/* Define a prototype method whose callback carries `brand` in slot 0. */
static void mal_web_define_branded_method(MalVm *vm, MalObject *proto, const byte *name,
    i32 length, MalNativeFunctionCallback fn, MalValue brand) {
    mal_intrinsic_define_data(vm, proto, name,
        mal_value_from_native_function_object(mal_web_branded_function(vm, name, length, fn, brand)),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

/* ---------------------------------------------------------------------------
 * btoa / atob (base64 over a Latin-1 "binary string").
 * --------------------------------------------------------------------------- */

static MalValue mal_web_btoa(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalString *str;
    if (argc < 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "btoa requires an argument");
        return mal_value_new_undefined();
    }
    if (!mal_vm_to_string(vm, args[0], &str)) {
        return mal_value_new_undefined();
    }
    MalValue rooted = mal_value_from_string(str);
    MalRootSpan root;
    mal_gc_root(&root, &rooted, 1);
    MalStringIterator iterator;
    MalStringSegment segment;
    usize n = mal_string_length(str);
    if (!str->latin1) {
        mal_string_iterator_init(&iterator, str, 0, n);
        bool valid = true;
        while (valid && mal_string_iterator_next(&iterator, &segment)) {
            if (segment.latin1) continue;
            for (usize i = 0; i < segment.length; i++) {
                if (segment.utf16_units[i] <= 0xff) continue;
                valid = false;
                break;
            }
        }
        mal_string_iterator_dispose(&iterator);
        if (!valid) {
            mal_dom_exception_throw(vm,
                "btoa: string contains a character outside the Latin1 range",
                "InvalidCharacterError");
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
    }
    usize out_len;
    if (!mal_base64_encoded_length(n, true, MAL_STRING_MAX_CODE_UNITS, &out_len)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    MalTextBuffer output = {.heap = &vm->heap};
    mal_text_buffer_hint_capacity(&output, out_len);
    byte input[3];
    usize input_length = 0;
    mal_string_iterator_init(&iterator, str, 0, n);
    while (output.status == MAL_TEXT_BUFFER_OK && mal_string_iterator_next(&iterator, &segment)) {
        for (usize i = 0; i < segment.length; i++) {
            input[input_length++] = (byte) mal_string_segment_code_unit_at(&segment, i);
            if (input_length < countof(input)) continue;
            byte encoded[4];
            usize length = mal_base64_encode_block(input, input_length, MAL_BASE64_ALPHABET_STANDARD, true, encoded);
            mal_text_buffer_append_latin1(&output, (const u8 *) encoded, length);
            input_length = 0;
            if (output.status != MAL_TEXT_BUFFER_OK) break;
        }
    }
    mal_string_iterator_dispose(&iterator);
    if (input_length > 0 && output.status == MAL_TEXT_BUFFER_OK) {
        byte encoded[4];
        usize length = mal_base64_encode_block(input, input_length, MAL_BASE64_ALPHABET_STANDARD, true, encoded);
        mal_text_buffer_append_latin1(&output, (const u8 *) encoded, length);
    }
    MalString *finished = mal_text_buffer_finish(&vm->heap, &output);
    if (finished == nullptr) mal_vm_throw_allocation_error(vm);
    mal_gc_unroot(&root);
    return finished == nullptr ? mal_value_new_undefined() : mal_value_from_string(finished);
}

static MalValue mal_web_atob(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalString *str;
    if (argc < 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "atob requires an argument");
        return mal_value_new_undefined();
    }
    if (!mal_vm_to_string(vm, args[0], &str)) {
        return mal_value_new_undefined();
    }
    const c16 *in = mal_string_code_units(str);
    usize in_len = mal_string_length(str);

    // Strip ASCII whitespace (spec: remove \t \n \f \r space) into a compact buffer.
    c16 *cleaned = malloc(sizeof(c16) * (in_len == 0 ? 1 : in_len));
    if (cleaned == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return mal_value_new_undefined();
    }
    usize m = 0;
    for (usize i = 0; i < in_len; i++) {
        c16 c = in[i];
        if (mal_base64_is_ascii_whitespace(c)) {
            continue;
        }
        cleaned[m++] = c;
    }
    // Padding may only complete an otherwise four-unit block. Unpadded input is
    // accepted, but a partial padding sequence such as "Zg=" remains invalid.
    if (m % 4 == 0) {
        if (m > 0 && cleaned[m - 1] == '=') {
            m--;
        }
        if (m > 0 && cleaned[m - 1] == '=') {
            m--;
        }
    }
    if (m % 4 == 1) {
        free(cleaned);
        mal_dom_exception_throw(
            vm, "atob: invalid base64 length", "InvalidCharacterError");
        return mal_value_new_undefined();
    }

    c16 *out = malloc(sizeof(c16) * (m == 0 ? 1 : m)); // decoded bytes <= input length
    if (out == nullptr) {
        free(cleaned);
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return mal_value_new_undefined();
    }
    usize o = 0;
    u32 acc = 0;
    i32 bits = 0;
    for (usize i = 0; i < m; i++) {
        i32 v = mal_base64_decode_digit(
            cleaned[i], MAL_BASE64_ALPHABET_STANDARD);
        if (v < 0) {
            free(cleaned);
            free(out);
            mal_dom_exception_throw(vm, "atob: string contains an invalid character",
                "InvalidCharacterError");
            return mal_value_new_undefined();
        }
        acc = (acc << 6) | (u32) v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            out[o++] = (c16) ((acc >> bits) & 0xFF);
        }
    }
    free(cleaned);
    MalValue result = mal_value_from_string(mal_string_new_copy(&vm->heap, out, o));
    free(out);
    return result;
}

/* ---------------------------------------------------------------------------
 * queueMicrotask.
 * --------------------------------------------------------------------------- */

MalValue mal_web_queue_microtask(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    if (argc < 1 || !mal_value_is_callable(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "queueMicrotask requires a callable");
        return mal_value_new_undefined();
    }
    mal_vm_enqueue_reaction_job(vm, args[0], false, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined());
    return mal_value_new_undefined();
}

/* ---------------------------------------------------------------------------
 * performance.
 * --------------------------------------------------------------------------- */

static MalValue mal_web_performance_now(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm;
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    f64 ms = (f64) (mal_monotonic_now_ns() - mal_web_mono_base_ns) / 1.0e6;
    return mal_value_from_f64(ms);
}

/* ---------------------------------------------------------------------------
 * crypto.
 * --------------------------------------------------------------------------- */

static MalValue mal_web_crypto_random_uuid(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    u8 b[16];
    if (mal_host_entropy(b, sizeof(b)) != 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "crypto.randomUUID: host entropy unavailable");
        return mal_value_new_undefined();
    }
    b[6] = (u8) ((b[6] & 0x0F) | 0x40); // version 4
    b[8] = (u8) ((b[8] & 0x3F) | 0x80); // variant 10xx
    char out[36];
    usize o = 0;
    for (usize i = 0; i < 16; i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10) {
            out[o++] = '-';
        }
        mal_hex_encode_byte_lower((byte) b[i], out + o);
        o += 2;
    }
    return mal_value_from_string(mal_string_new_ascii(&vm->heap, out, o));
}

static MalValue mal_web_crypto_get_random_values(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    if (argc < 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "getRandomValues requires an integer TypedArray");
        return mal_value_new_undefined();
    }
    if (!mal_value_is_typed_array_object(args[0])) {
        mal_dom_exception_throw(vm, "getRandomValues requires an integer TypedArray",
            "TypeMismatchError");
        return mal_value_new_undefined();
    }
    MalTypedArrayObject *ta = mal_value_to_typed_array_object(args[0]);
    if (mal_typed_array_is_float(ta->kind)) {
        mal_dom_exception_throw(vm,
            "getRandomValues: floating-point TypedArrays are not supported",
            "TypeMismatchError");
        return mal_value_new_undefined();
    }
    // The shared validated path, as every other entropy sink uses: a detached
    // buffer and a view left out of bounds by a resizable buffer both compute a
    // zero byte length, so testing the length alone would silently "succeed"
    // having written nothing and hand back an array the caller believes is
    // random. Refuse instead.
    MalBufferSourceSpan span;
    if (mal_buffer_source_span(args[0], &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "crypto.getRandomValues: detached or out-of-bounds TypedArray");
        return mal_value_new_undefined();
    }
    if (span.length > 65536) {
        mal_dom_exception_throw(vm, "getRandomValues: byteLength exceeds 65536",
            "QuotaExceededError");
        return mal_value_new_undefined();
    }
    if (span.length > 0) {
        // The host fills private bytes; a shared view is then published bytewise.
        byte *staged = span.shared ? malloc(span.length) : nullptr;
        if (span.shared && staged == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        if (mal_host_entropy(span.shared ? staged : span.data, span.length) != 0) {
            free(staged);
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "crypto.getRandomValues: host entropy unavailable");
            return mal_value_new_undefined();
        }
        if (span.shared) {
            mal_buffer_source_span_write(&span, 0, staged, span.length);
            mal_secure_scrub(staged, span.length);
            free(staged);
        }
    }
    return args[0];
}

/* ---------------------------------------------------------------------------
 * structuredClone: a deep clone honoring circular + shared references.
 * --------------------------------------------------------------------------- */

static bool mal_sc_stage_transfer_list(
    MalVm *vm, MalValue options, MalValue *staged_out) {
    *staged_out = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    if (mal_value_is_undefined(options) || mal_value_is_null(options)) {
        return true;
    }
    if (!mal_value_is_object(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "structuredClone options must be an object");
        return false;
    }

    MalValue transfer = mal_value_new_undefined();
    MalRootSpan transfer_span;
    mal_gc_root(&transfer_span, &transfer, 1);
    if (!mal_vm_get_property(vm, options,
            mal_intrinsic_string_key(vm, (const byte *) "transfer"), &transfer)) {
        mal_gc_unroot(&transfer_span);
        return false;
    }
    if (mal_value_is_undefined(transfer)) {
        mal_gc_unroot(&transfer_span);
        return true;
    }
    if (!mal_value_is_object(transfer)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "structuredClone transfer must be iterable");
        mal_gc_unroot(&transfer_span);
        return false;
    }

    MalValue method;
    if (!mal_vm_get_property(vm, transfer,
            mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &method)) {
        mal_gc_unroot(&transfer_span);
        return false;
    }
    MalIteratorRecord record;
    if (!mal_vm_get_iterator_from_method(vm, transfer, method, &record)) {
        mal_gc_unroot(&transfer_span);
        return false;
    }
    MalValue element = mal_value_new_undefined();
    MalRootSpan record_span, element_span;
    mal_gc_root(&record_span, &record.iterator, 2);
    mal_gc_root(&element_span, &element, 1);
    bool ok = false;
    u32 index = 0;
    while (true) {
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &element, &done)) {
            break;
        }
        if (done) {
            ok = true;
            break;
        }
        mal_array_object_store(mal_value_to_array_object(*staged_out),
            mal_key_index(index++), element);
    }
    mal_gc_unroot(&element_span);
    mal_gc_unroot(&record_span);
    mal_gc_unroot(&transfer_span);
    return ok;
}

MalValue mal_web_structured_clone(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    if (argc < 1) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "structuredClone requires an argument");
        return mal_value_new_undefined();
    }
    MalValue roots[3] = {
        args[0], mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, 3);
    if (!mal_sc_stage_transfer_list(vm,
            argc >= 2 ? args[1] : mal_value_new_undefined(), &roots[1])) {
        mal_gc_unroot(&roots_span);
        return mal_value_new_undefined();
    }
    // Same transaction as a cross-isolate post: validate and encode the whole
    // graph first, so a failure never detaches a transferred buffer.
    const char *error = nullptr;
    const MalSerializeHooks *hooks = mal_workers_get_serialize_hooks(vm);
    MalSerializedValue *snapshot = mal_serialize(vm, roots[0], roots[1], nullptr, hooks, &error);
    if (snapshot != nullptr && !mal_serialize_commit(vm, snapshot)) {
        if (error == nullptr) mal_serialized_value_validate(vm, snapshot, &error);
        mal_serialized_value_release(snapshot);
        snapshot = nullptr;
    }
    if (snapshot == nullptr) {
        if (error != nullptr) {
            char message[160];
            snprintf(message, sizeof message, "structuredClone: %s", error);
            mal_dom_exception_throw(vm, (const byte *) message, (const byte *) "DataCloneError");
        }
        mal_gc_unroot(&roots_span);
        return mal_value_new_undefined();
    }
    if (!mal_deserialize_take(vm, snapshot, hooks, &roots[2])) {
        roots[2] = mal_value_new_undefined();
    } else if (hooks != nullptr) {
        mal_workers_adopt_transferred(vm, snapshot);
    }
    mal_serialized_value_release(snapshot);
    MalValue result = roots[2];
    mal_gc_unroot(&roots_span);
    return result;
}

/* ---------------------------------------------------------------------------
 * Installation.
 * --------------------------------------------------------------------------- */

void mal_structured_clone_global_install(MalVm *vm, MalObject *global_this) {
    mal_intrinsic_define_method_n(vm, global_this, (const byte *) "structuredClone", 1,
        mal_web_structured_clone);
}

void mal_text_encoding_globals_install(MalVm *vm, MalObject *global_this) {
    MalObject *enc_proto =
        mal_web_install_class(vm, global_this, (const byte *) "TextEncoder", 0,
            mal_web_text_encoder_ctor, "utf-8");
    mal_intrinsic_define_method_n(vm, enc_proto, (const byte *) "encode", 1,
        mal_web_text_encoder_encode);
    mal_intrinsic_define_method_n(vm, enc_proto, (const byte *) "encodeInto", 2,
        mal_web_text_encoder_encode_into);

    // TextDecoder carries its per-instance fatal/ignoreBOM options through a
    // private brand symbol placed in every function's slot 0; the constructor
    // stamps the packed flags onto the instance under that key and the decode
    // method plus the fatal/ignoreBOM getters read them back. This is why it is
    // wired by hand rather than via mal_web_install_class.
    MalObject *obj_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalValue dec_brand = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    MalObject *dec_proto = mal_object_new(&vm->heap, obj_proto);
    MalNativeFunctionObject *dec_ctor = mal_web_branded_function(
        vm, (const byte *) "TextDecoder", 0, mal_web_text_decoder_ctor, dec_brand);
    mal_native_function_object_set_constructor(dec_ctor);
    mal_intrinsic_define_data(vm, (MalObject *) dec_ctor, (const byte *) "prototype",
        mal_value_from_object(dec_proto), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, dec_proto, (const byte *) "constructor",
        mal_value_from_native_function_object(dec_ctor),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_web_define_branded_method(vm, dec_proto, (const byte *) "decode", 1,
        mal_web_text_decoder_decode, dec_brand);
    mal_web_define_branded_getter(vm, dec_proto, (const byte *) "encoding",
        mal_web_text_decoder_get_encoding, dec_brand);
    mal_web_define_branded_getter(vm, dec_proto, (const byte *) "fatal",
        mal_web_text_decoder_get_fatal, dec_brand);
    mal_web_define_branded_getter(vm, dec_proto, (const byte *) "ignoreBOM",
        mal_web_text_decoder_get_ignore_bom, dec_brand);
    mal_intrinsic_define_data(vm, global_this, (const byte *) "TextDecoder",
        mal_value_from_native_function_object(dec_ctor),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

void mal_base64_globals_install(MalVm *vm, MalObject *global_this) {
    mal_intrinsic_define_method_n(vm, global_this, (const byte *) "btoa", 1, mal_web_btoa);
    mal_intrinsic_define_method_n(vm, global_this, (const byte *) "atob", 1, mal_web_atob);
}

void mal_microtask_global_install(MalVm *vm, MalObject *global_this) {
    mal_intrinsic_define_method_n(vm, global_this, (const byte *) "queueMicrotask", 1,
        mal_web_queue_microtask);
}

void mal_navigator_global_install(MalVm *vm, MalObject *global_this) {
    MalValue value = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    mal_intrinsic_define_data(vm, mal_value_to_object(value), (const byte *) "hardwareConcurrency",
        mal_value_from_i32((i32) mal_gc_available_cpus().cpus), MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, global_this, (const byte *) "navigator", value,
        MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
}

void mal_web_performance_install(MalVm *vm, MalObject *global_this) {
    // Host installs run before the entry, so the first install is the program's start.
    if (mal_web_mono_base_ns == 0) {
        mal_web_mono_base_ns = mal_monotonic_now_ns();
        struct timespec rt;
        clock_gettime(CLOCK_REALTIME, &rt);
        mal_web_time_origin_ms = (f64) rt.tv_sec * 1000.0 + (f64) rt.tv_nsec / 1.0e6;
    }
    MalObject *event_target_proto =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_EVENT_TARGET_PROTOTYPE]);
    MalEventTargetObject *performance_target =
        mal_event_target_object_new(&vm->heap, event_target_proto);
    MalValue performance_value = mal_value_from_event_target_object(performance_target);
    MalRootSpan performance_root;
    mal_gc_root(&performance_root, &performance_value, 1);
    MalObject *performance = &performance_target->object;
    mal_intrinsic_define_method_n(vm, performance, (const byte *) "now", 0, mal_web_performance_now);
    mal_intrinsic_define_data(vm, performance, (const byte *) "timeOrigin",
        mal_value_from_f64(mal_web_time_origin_ms), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, global_this, (const byte *) "performance",
        performance_value,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&performance_root);
}

void mal_web_crypto_install(MalVm *vm, MalObject *global_this) {
    // crypto (randomUUID / getRandomValues). This program already links the
    // entropy boundary, so Math.random's generator can be seeded from it rather
    // than from process divergence. Math.random remains non-cryptographic; see
    // builtin_math.h.
    mal_builtin_math_set_seed_source(mal_host_entropy);
    MalObject *crypto = mal_intrinsic_new_object(vm);
    mal_intrinsic_define_method_n(vm, crypto, (const byte *) "randomUUID", 0,
        mal_web_crypto_random_uuid);
    mal_intrinsic_define_method_n(vm, crypto, (const byte *) "getRandomValues", 1,
        mal_web_crypto_get_random_values);
    mal_intrinsic_define_data(vm, global_this, (const byte *) "crypto",
        mal_value_from_object(crypto), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

static bool web_encoding_build(MalVm *vm, MalObject *exports) {
    mal_text_encoding_globals_install(vm, exports);
    return true;
}

static bool web_basics_build(MalVm *vm, MalObject *exports) {
    if (mal_web_events_ensure(vm) == nullptr) return false;
    mal_navigator_global_install(vm, exports);
    mal_base64_globals_install(vm, exports);
    mal_microtask_global_install(vm, exports);
    mal_structured_clone_global_install(vm, exports);
    return true;
}

static bool web_performance_build(MalVm *vm, MalObject *exports) {
    if (mal_web_events_ensure(vm) == nullptr) return false;
    mal_web_performance_install(vm, exports);
    return true;
}

static bool web_crypto_build(MalVm *vm, MalObject *exports) {
    mal_web_crypto_install(vm, exports);
    return true;
}

MAL_WEB_GROUP_DEFINE(encoding, MAL_WEB_GROUP_ENCODING, web_encoding_build)
MAL_WEB_GROUP_DEFINE(basics, MAL_WEB_GROUP_BASICS, web_basics_build)
MAL_WEB_GROUP_DEFINE(performance, MAL_WEB_GROUP_PERFORMANCE, web_performance_build)
MAL_WEB_GROUP_DEFINE(crypto, MAL_WEB_GROUP_CRYPTO, web_crypto_build)
