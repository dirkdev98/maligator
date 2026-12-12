#include "utf8.h"

#include <stdlib.h>
#include <string.h>

#if defined(__aarch64__) && defined(__ARM_NEON)
#include <arm_neon.h>
#define MAL_UTF8_NEON 1
#else
#define MAL_UTF8_NEON 0
#endif

#include "heap_string.h"
#include "text_buffer.h"
#include "utf16.h"

static u64 mal_utf8_measure_utf16(const c16 *units, usize len) {
    u64 length = len;
    usize i = 0;
    // Counting both halves at BMP width overestimates each valid pair by two.
#if MAL_UTF8_NEON
    uint16x8_t previous_kind = vdupq_n_u16(0);
    for (; len - i >= 8; i += 8) {
        uint16x8_t input = vld1q_u16((const u16 *) units + i);
        uint16x8_t kind = vshrq_n_u16(input, 10);
        uint16x8_t prior = vextq_u16(previous_kind, kind, 7);
        uint16x8_t pair = vandq_u16(vceqq_u16(prior, vdupq_n_u16(0xd800 >> 10)),
            vceqq_u16(kind, vdupq_n_u16(0xdc00 >> 10)));
        uint16x8_t wide = vaddq_u16(vcgeq_u16(input, vdupq_n_u16(0x80)),
            vcgeq_u16(input, vdupq_n_u16(0x800)));
        length += vaddlvq_u16(vsubq_u16(vshlq_n_u16(pair, 1), wide));
        previous_kind = kind;
    }
#endif
    if (i == 0 && len != 0) {
        length += (units[0] >= 0x80) + (units[0] >= 0x800);
        i = 1;
    }
    for (; i < len; i++) {
        c16 unit = units[i];
        length += (unit >= 0x80) + (unit >= 0x800)
            - 2 * mal_utf16_is_pair(units[i - 1], unit);
    }
    return length;
}

usize mal_utf8_encoded_length(const c16 *units, usize len) {
    u64 length = mal_utf8_measure_utf16(units, len);
    return length > SIZE_MAX ? SIZE_MAX : (usize) length;
}

static usize mal_utf8_scalar_width(u32 scalar) {
    return scalar < 0x80 ? 1 : scalar < 0x800 ? 2 : scalar < 0x10000 ? 3 : 4;
}

static void mal_utf8_write_scalar(byte *output, u32 scalar, usize width) {
    if (width == 1) {
        output[0] = (byte) scalar;
    } else if (width == 2) {
        output[0] = (byte) (0xC0 | (scalar >> 6));
        output[1] = (byte) (0x80 | (scalar & 0x3F));
    } else if (width == 3) {
        output[0] = (byte) (0xE0 | (scalar >> 12));
        output[1] = (byte) (0x80 | ((scalar >> 6) & 0x3F));
        output[2] = (byte) (0x80 | (scalar & 0x3F));
    } else {
        output[0] = (byte) (0xF0 | (scalar >> 18));
        output[1] = (byte) (0x80 | ((scalar >> 12) & 0x3F));
        output[2] = (byte) (0x80 | ((scalar >> 6) & 0x3F));
        output[3] = (byte) (0x80 | (scalar & 0x3F));
    }
}

byte *mal_utf8_encode(const c16 *units, usize len, usize *out_len) {
    *out_len = 0;
    if (len > (SIZE_MAX - 1) / 3) return nullptr;
    byte *out = malloc(len * 3 + 1); // <= 3 bytes/BMP unit; a surrogate pair is 2 units -> 4 bytes
    if (out == nullptr) return nullptr;
    mal_utf8_encode_into(units, len, out, len * 3 + 1, nullptr, out_len);
    return out;
}

#if MAL_UTF8_NEON
static inline uint8x8_t mal_utf8_neon_continuation(uint16x8_t units) {
    return vorr_u8(vand_u8(vmovn_u16(units), vdup_n_u8(0x3f)), vdup_n_u8(0x80));
}

static inline bool mal_utf8_encode_pairs(const c16 *units, byte *output) {
    uint16x8x2_t pairs = vld2q_u16((const u16 *) units);
    uint16x8_t mask = vdupq_n_u16(0xfc00);
    uint16x8_t leads = vandq_u16(pairs.val[0], mask);
    uint16x8_t trails = vandq_u16(pairs.val[1], mask);
    if (vminvq_u16(vandq_u16(vceqq_u16(leads, vdupq_n_u16(0xd800)),
            vceqq_u16(trails, vdupq_n_u16(0xdc00)))) == 0) return false;
    // Adding 64 to the leading ten bits is the scalar's U+10000 bias.
    uint16x8_t high = vaddq_u16(vandq_u16(pairs.val[0], vdupq_n_u16(0x3ff)), vdupq_n_u16(64));
    uint16x8_t low = vorrq_u16(vshlq_n_u16(high, 4),
        vshrq_n_u16(vandq_u16(pairs.val[1], vdupq_n_u16(0x3ff)), 6));
    uint8x8x4_t encoded = {{
        vorr_u8(vshrn_n_u16(high, 8), vdup_n_u8(0xf0)),
        mal_utf8_neon_continuation(vshrq_n_u16(high, 2)),
        mal_utf8_neon_continuation(low),
        mal_utf8_neon_continuation(pairs.val[1]),
    }};
    vst4_u8((u8 *) output, encoded);
    return true;
}

static inline usize mal_utf8_encode_bmp_block(
    const c16 *units, byte *output, usize capacity, u32 first
) {
    uint16x8_t input = vld1q_u16((const u16 *) units);
    if (first < 0x80) {
        if (vmaxvq_u16(input) >= 0x80) return 0;
        vst1_u8((u8 *) output, vmovn_u16(input));
        return 8;
    }
    if (first < 0x800) {
        if (capacity < 16 || vmaxvq_u16(input) >= 0x800 || vminvq_u16(input) < 0x80) return 0;
        uint8x8x2_t encoded = {{
            vorr_u8(vshrn_n_u16(input, 6), vdup_n_u8(0xc0)),
            mal_utf8_neon_continuation(input),
        }};
        vst2_u8((u8 *) output, encoded);
        return 16;
    }
    if (capacity < 24 || vminvq_u16(input) < 0x800 ||
        vmaxvq_u16(vceqq_u16(vandq_u16(input, vdupq_n_u16(0xf800)), vdupq_n_u16(0xd800))) != 0)
        return 0;
    uint8x8x3_t encoded = {{
        vorr_u8(vmovn_u16(vshrq_n_u16(input, 12)), vdup_n_u8(0xe0)),
        mal_utf8_neon_continuation(vshrq_n_u16(input, 6)),
        mal_utf8_neon_continuation(input),
    }};
    vst3_u8((u8 *) output, encoded);
    return 24;
}
#endif

void mal_utf8_encode_into(
    const c16 *units, usize len, byte *output, usize capacity,
    usize *read_out, usize *written_out
) {
    usize read = 0;
    usize written = 0;
#if MAL_UTF8_NEON
    // Stop trying uniform blocks when a mixed run needs the scalar loop.
    while (output != nullptr && len - read >= 8 && capacity - written >= 8) {
        u32 first = units[read];
        usize available = capacity - written;
        if (mal_utf16_is_lead_surrogate((c16) first)) {
            if (len - read < 16 || available < 32 ||
                !mal_utf8_encode_pairs(units + read, output + written)) break;
            read += 16;
            written += 32;
        } else {
            usize count = mal_utf8_encode_bmp_block(units + read, output + written, available, first);
            if (count == 0) break;
            read += 8;
            written += count;
        }
    }
#endif
    bool all_fits = len - read <= (capacity - written) / 3;
    while (read < len) {
        u32 scalar = units[read];
#if MAL_UTF8_NEON
        if (scalar < 0x80 && len - read >= 8 && units[read + 4] < 0x80 &&
            units[read + 7] < 0x80 && output != nullptr && capacity - written >= 8) {
            uint16x8_t input = vld1q_u16((const u16 *) units + read);
            if (vmaxvq_u16(input) < 0x80) {
                vst1_u8((u8 *) output + written, vmovn_u16(input));
                read += 8;
                written += 8;
                continue;
            }
        }
#endif
        usize width = 1;
        if (mal_utf16_is_surrogate((c16) scalar) &&
            !mal_utf16_read_scalar(units, len, read, &scalar, &width)) {
            scalar = 0xfffd;
        }
        usize encoded_width = mal_utf8_scalar_width(scalar);
        if (!all_fits && encoded_width > capacity - written) break;
        if (output != nullptr) mal_utf8_write_scalar(output + written, scalar, encoded_width);
        read += width;
        written += encoded_width;
    }
    if (read_out != nullptr) *read_out = read;
    if (written_out != nullptr) *written_out = written;
}

c16 *mal_utf8_decode(const byte *bytes, usize len, usize *out_count) {
    bool had_error;
    return mal_utf8_decode_report(bytes, len, out_count, &had_error);
}

static u32 mal_utf8_read_scalar(
    const byte *bytes, usize len, usize *offset, bool *had_error
) {
    usize i = *offset;
    u8 b = (u8) bytes[i];
    u32 cp;
    usize n = 1;
    u8 second_min = 0x80;
    u8 second_max = 0xBF;
    if (b < 0x80) {
        cp = b;
    } else if (b >= 0xC2 && b <= 0xDF) {
        cp = b & 0x1Fu;
        n = 2;
    } else if (b >= 0xE0 && b <= 0xEF) {
        cp = b & 0x0Fu;
        n = 3;
        if (b == 0xE0) second_min = 0xA0;
        if (b == 0xED) second_max = 0x9F;
    } else if (b >= 0xF0 && b <= 0xF4) {
        cp = b & 0x07u;
        n = 4;
        if (b == 0xF0) second_min = 0x90;
        if (b == 0xF4) second_max = 0x8F;
    } else {
        cp = 0xFFFD;
        *had_error = true;
    }
    if (n > 1) {
        usize consumed = 1;
        for (usize k = 1; k < n; k++) {
            if (k >= len - i) {
                cp = 0xFFFD;
                n = consumed;
                *had_error = true;
                break;
            }
            u8 cont = (u8) bytes[i + k];
            u8 minimum = k == 1 ? second_min : 0x80;
            u8 maximum = k == 1 ? second_max : 0xBF;
            if (cont < minimum || cont > maximum) {
                cp = 0xFFFD;
                n = consumed;
                *had_error = true;
                break;
            }
            cp = (cp << 6) | (cont & 0x3Fu);
            consumed++;
        }
    }
    *offset = i + n;
    return cp;
}

bool mal_utf8_is_valid(const byte *bytes, usize len) {
    usize offset = 0;
    bool had_error = false;
    while (offset < len && !had_error) {
        mal_utf8_read_scalar(bytes, len, &offset, &had_error);
    }
    return !had_error;
}

c16 *mal_utf8_decode_report(const byte *bytes, usize len, usize *out_count, bool *had_error) {
    *out_count = 0;
    *had_error = false;
    if (len > SIZE_MAX / sizeof(c16) - 1) return nullptr;
    c16 *out = malloc(sizeof(c16) * (len + 1));
    if (out == nullptr) return nullptr;
    usize o = 0;
    usize i = 0;
    while (i < len) {
        u32 cp = mal_utf8_read_scalar(bytes, len, &i, had_error);
        if (cp <= 0xFFFF) {
            out[o++] = (c16) cp;
        } else {
            mal_utf16_emit_pair(cp, out + o);
            o += 2;
        }
    }
    *out_count = o;
    return out;
}

typedef struct MalUtf8StringCursor {
    MalStringIterator iterator;
    MalStringSegment segment;
    usize offset;
} MalUtf8StringCursor;

/** First index in [start, end) whose byte is not ASCII, or `end`. Word tests only
 * pay off for long runs, so callers keep byte loops for the short runs between
 * multi-byte sequences. */
static usize mal_utf8_ascii_run_end(const u8 *bytes, usize start, usize end) {
    const u64 high_bits = UINT64_C(0x8080808080808080);
    usize i = start;
#if MAL_UTF8_NEON
    for (; end - i >= 64; i += 64) {
        uint8x16_t first = vorrq_u8(vld1q_u8(bytes + i), vld1q_u8(bytes + i + 16));
        uint8x16_t second = vorrq_u8(vld1q_u8(bytes + i + 32), vld1q_u8(bytes + i + 48));
        if (vmaxvq_u8(vorrq_u8(first, second)) >= 0x80) break;
    }
#else
    for (; end - i >= 32; i += 32) {
        u64 words[4];
        memcpy(words, bytes + i, sizeof(words));
        if (((words[0] | words[1] | words[2] | words[3]) & high_bits) != 0) break;
    }
#endif
    for (; end - i >= 8; i += 8) {
        u64 word;
        memcpy(&word, bytes + i, sizeof(word));
        if ((word & high_bits) != 0) break;
    }
    while (i < end && bytes[i] < 0x80) i++;
    return i;
}

static usize mal_utf8_encode_latin1(
    const u8 *units, usize length, byte *output, usize capacity, usize *read_out
) {
    usize available = length < capacity ? length : capacity;
    usize read = mal_utf8_ascii_run_end(units, 0, available);
    usize written = read;
    if (output != nullptr && read > 0) mal_text_buffer_copy_bytes(output, units, read);
    while (read < length && written < capacity) {
#if MAL_UTF8_NEON
        if (output != nullptr && length - read >= 16 && capacity - written >= 16) {
            uint8x16_t input = vld1q_u8(units + read);
            if (vmaxvq_u8(input) < 0x80) {
                vst1q_u8((u8 *) output + written, input);
                read += 16;
                written += 16;
                continue;
            }
            if (capacity - written >= 32 && vminvq_u8(input) >= 0x80) {
                uint8x16x2_t pair = {{
                    vorrq_u8(vshrq_n_u8(input, 6), vdupq_n_u8(0xc0)),
                    vorrq_u8(vandq_u8(input, vdupq_n_u8(0x3f)), vdupq_n_u8(0x80)),
                }};
                vst2q_u8((u8 *) output + written, pair);
                read += 16;
                written += 32;
                continue;
            }
        }
#endif
        // A mixed block with enough space needs just one bounds check.
        usize end = length - read >= 16 && capacity - written >= 32 ? read + 16 : read + 1;
        do {
            u8 unit = units[read];
            usize width = 1 + (unit >> 7);
            if (width > capacity - written) goto finished;
            if (output != nullptr) mal_utf8_write_scalar(output + written, unit, width);
            written += width;
            read++;
        } while (read < end);
    }
finished:
    *read_out = read;
    return written;
}

static usize mal_utf8_measure_latin1(const u8 *units, usize length) {
    usize bytes = length;
    usize i = 0;
#if MAL_UTF8_NEON
    for (; length - i >= 64; i += 64) {
        uint8x16_t first = vaddq_u8(vshrq_n_u8(vld1q_u8(units + i), 7),
            vshrq_n_u8(vld1q_u8(units + i + 16), 7));
        uint8x16_t second = vaddq_u8(vshrq_n_u8(vld1q_u8(units + i + 32), 7),
            vshrq_n_u8(vld1q_u8(units + i + 48), 7));
        bytes += vaddlvq_u8(vaddq_u8(first, second));
    }
#endif
    for (; i < length; i++) {
        bytes += units[i] >> 7;
    }
    return bytes;
}

static inline u64 mal_utf8_measure_segment(MalStringSegment segment) {
    return segment.latin1 ? mal_utf8_measure_latin1(segment.latin1_units, segment.length)
        : mal_utf8_measure_utf16(segment.utf16_units, segment.length);
}

static void mal_utf8_encode_segment(
    MalStringSegment segment, byte *output, usize capacity, usize *read_out, usize *written_out
) {
    if (segment.latin1) {
        usize read;
        usize written = mal_utf8_encode_latin1(
            segment.latin1_units, segment.length, output, capacity, &read);
        if (read_out != nullptr) *read_out = read;
        if (written_out != nullptr) *written_out = written;
    } else {
        mal_utf8_encode_into(segment.utf16_units, segment.length, output, capacity, read_out, written_out);
    }
}

static bool mal_utf8_repeated_segment(const MalString *string, MalStringSegment *segment) {
    if (string->storage != MAL_STRING_STORAGE_CONS || string->left != string->right) return false;
    do {
        string = string->left;
    } while (string->storage == MAL_STRING_STORAGE_CONS && string->left == string->right);
    if (string->storage >= MAL_STRING_STORAGE_DEPENDENT || string->length == 0) return false;
    *segment = mal_string_flat_segment((MalString *) string);
    // Independent copies produce the same bytes only when a pair cannot span
    // adjacent copies of the leaf.
    return segment->latin1 ||
        !mal_utf16_is_pair(segment->utf16_units[segment->length - 1], segment->utf16_units[0]);
}

static void mal_utf8_encode_repeated_segment(
    MalStringSegment segment, usize units, byte *output, usize capacity,
    usize *read_out, usize *written_out
) {
    u64 leaf_bytes = mal_utf8_measure_segment(segment);
    usize repeats = units / segment.length;
    usize full = capacity / leaf_bytes;
    if (full > repeats) full = repeats;
    usize written = full * leaf_bytes;
    usize read = full * segment.length;
    if (output != nullptr && full != 0) {
        mal_utf8_encode_segment(segment, output, (usize) leaf_bytes, nullptr, nullptr);
        for (usize filled = (usize) leaf_bytes; filled < written;) {
            usize copy = written - filled;
            if (copy > filled) copy = filled;
            memcpy(output + filled, output, copy);
            filled += copy;
        }
    }
    if (read < units && written < capacity) {
        usize tail_read, tail_written;
        mal_utf8_encode_segment(segment, output == nullptr ? nullptr : output + written,
            capacity - written, &tail_read, &tail_written);
        read += tail_read;
        written += tail_written;
    }
    if (read_out != nullptr) *read_out = read;
    if (written_out != nullptr) *written_out = written;
}

static bool mal_utf8_string_cursor_ready(MalUtf8StringCursor *cursor) {
    if (cursor->offset < cursor->segment.length) return true;
    cursor->offset = 0;
    if (mal_string_iterator_next(&cursor->iterator, &cursor->segment)) return true;
    cursor->segment.length = 0;
    return false;
}

static void mal_string_utf8_process(
    const MalString *string, byte *output, usize capacity,
    usize *read_out, usize *written_out
) {
    MalUtf8StringCursor cursor = {0};
    mal_string_iterator_init(&cursor.iterator, string, 0, mal_string_length(string));
    usize read = 0;
    usize written = 0;
    while (written < capacity && mal_utf8_string_cursor_ready(&cursor)) {
        usize length = cursor.segment.length - cursor.offset;
        byte *destination = output == nullptr ? nullptr : output + written;
        usize units_read;
        usize bytes_written;
        if (cursor.segment.latin1) {
            bytes_written = mal_utf8_encode_latin1(
                cursor.segment.latin1_units + cursor.offset, length, destination,
                capacity - written, &units_read);
        } else {
            const c16 *units = cursor.segment.utf16_units + cursor.offset;
            if (mal_utf16_is_lead_surrogate(units[length - 1])) length--;
            mal_utf8_encode_into(units, length, destination, capacity - written,
                &units_read, &bytes_written);
        }
        read += units_read;
        written += bytes_written;
        cursor.offset += units_read;
        if (units_read < length) break;
        if (cursor.offset == cursor.segment.length) continue;

        // The last lead of a leaf can pair with the first unit of the next leaf.
        c16 first = cursor.segment.utf16_units[cursor.offset++];
        u32 scalar = 0xfffd;
        usize width = 1;
        if (mal_utf8_string_cursor_ready(&cursor)) {
            c16 second = mal_string_segment_code_unit_at(&cursor.segment, cursor.offset);
            if (mal_utf16_is_trail_surrogate(second)) {
                cursor.offset++;
                scalar = mal_utf16_compose_pair(first, second);
                width = 2;
            }
        }
        usize encoded_width = width == 2 ? 4 : 3;
        if (encoded_width > capacity - written) break;
        if (output != nullptr) mal_utf8_write_scalar(output + written, scalar, encoded_width);
        read += width;
        written += encoded_width;
    }
    mal_string_iterator_dispose(&cursor.iterator);
    if (read_out != nullptr) *read_out = read;
    if (written_out != nullptr) *written_out = written;
}

void mal_string_utf8_encode_into(
    const MalString *string, byte *output, usize capacity,
    usize *read_out, usize *written_out
) {
    if (string->storage < MAL_STRING_STORAGE_DEPENDENT) {
        mal_utf8_encode_segment(mal_string_flat_segment((MalString *) string),
            output, capacity, read_out, written_out);
        return;
    }
    MalStringSegment repeated;
    if (mal_utf8_repeated_segment(string, &repeated)) {
        mal_utf8_encode_repeated_segment(repeated, string->length, output, capacity, read_out, written_out);
        return;
    }
    mal_string_utf8_process(string, output, capacity, read_out, written_out);
}

byte *mal_string_to_utf8(const MalString *string, usize *out_len) {
    *out_len = 0;
    usize length = mal_string_length(string);
    if (length > (SIZE_MAX - 1) / 3) return nullptr;
    byte *bytes = malloc(length * 3 + 1);
    if (bytes == nullptr) return nullptr;
    mal_string_utf8_encode_into(string, bytes, length * 3 + 1, nullptr, out_len);
    return bytes;
}

usize mal_string_utf8_length(const MalString *string) {
    u64 length;
    MalStringSegment segment;
    if (string->storage < MAL_STRING_STORAGE_DEPENDENT) {
        length = mal_utf8_measure_segment(mal_string_flat_segment((MalString *) string));
    } else if (mal_utf8_repeated_segment(string, &segment)) {
        length = mal_utf8_measure_segment(segment) * (string->length / segment.length);
    } else {
        MalStringIterator iterator;
        mal_string_iterator_init(&iterator, string, 0, mal_string_length(string));
        length = 0;
        bool pending_lead = false;
        while (mal_string_iterator_next(&iterator, &segment)) {
            if (segment.length == 0) continue;
            length += mal_utf8_measure_segment(segment);
            if (!segment.latin1) {
                if (pending_lead && mal_utf16_is_trail_surrogate(segment.utf16_units[0])) length -= 2;
                pending_lead = mal_utf16_is_lead_surrogate(segment.utf16_units[segment.length - 1]);
            } else {
                pending_lead = false;
            }
        }
        mal_string_iterator_dispose(&iterator);
    }
    return length > SIZE_MAX ? SIZE_MAX : (usize) length;
}

static inline usize mal_utf8_ascii_count(const byte *bytes, usize start, usize stop) {
    usize end = start;
    while (end < stop && (u8) bytes[end] < 0x80) end++;
    return end - start;
}

// Decodes well-formed sequences that fit the buffer's encoding without growth;
// everything else stops the run so the scalar path classifies it. Kept out of
// line so the scalar decoder stays within its inlining budget.
__attribute__((noinline))
static usize mal_utf8_decode_run(MalTextBuffer *buffer, const byte *bytes, usize len, usize i) {
    usize output = buffer->length;
    // A sequence never yields more units than bytes, so this byte budget fits the capacity.
    usize stop = len - i > buffer->capacity - output ? i + (buffer->capacity - output) : len;
    if (buffer->utf16) {
        c16 *units = buffer->data;
        while (i < stop) {
            u8 lead = (u8) bytes[i];
            if (lead < 0x80) {
                usize run = mal_utf8_ascii_count(bytes, i, stop);
                for (usize k = 0; k < run; k++) units[output + k] = (u8) bytes[i + k];
                output += run;
                i += run;
            } else if (lead >= 0xc2 && lead <= 0xdf) {
                if (stop - i < 2 || ((u8) bytes[i + 1] & 0xc0) != 0x80) break;
                units[output++] = (c16) (((lead & 0x1fu) << 6) | ((u8) bytes[i + 1] & 0x3fu));
                i += 2;
            } else if (lead >= 0xe0 && lead <= 0xef) {
                if (stop - i < 3 || ((u8) bytes[i + 1] & 0xc0) != 0x80 ||
                    ((u8) bytes[i + 2] & 0xc0) != 0x80) break;
                u32 cp = ((lead & 0x0fu) << 12) | (((u8) bytes[i + 1] & 0x3fu) << 6) |
                    ((u8) bytes[i + 2] & 0x3fu);
                if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) break;
                units[output++] = (c16) cp;
                i += 3;
            } else if (lead >= 0xf0 && lead <= 0xf4) {
                if (stop - i < 4 || ((u8) bytes[i + 1] & 0xc0) != 0x80 ||
                    ((u8) bytes[i + 2] & 0xc0) != 0x80 || ((u8) bytes[i + 3] & 0xc0) != 0x80) break;
                u32 cp = ((lead & 0x07u) << 18) | (((u8) bytes[i + 1] & 0x3fu) << 12) |
                    (((u8) bytes[i + 2] & 0x3fu) << 6) | ((u8) bytes[i + 3] & 0x3fu);
                if (cp < 0x10000 || cp > 0x10ffff) break;
                mal_utf16_emit_pair(cp, units + output);
                output += 2;
                i += 4;
            } else {
                break;
            }
        }
    } else {
        u8 *units = buffer->data;
        while (i < stop) {
            u8 lead = (u8) bytes[i];
            if (lead < 0x80) {
                usize run = mal_utf8_ascii_count(bytes, i, stop);
                memcpy(units + output, bytes + i, run);
                output += run;
                i += run;
            } else if ((lead & 0xfe) == 0xc2) {
                // Validate the whole pair run first so the decode loop stays branch-free.
                usize run_end = i;
                while (stop - run_end >= 2 && ((u8) bytes[run_end] & 0xfe) == 0xc2 &&
                    ((u8) bytes[run_end + 1] & 0xc0) == 0x80) run_end += 2;
                if (run_end == i) break;
                usize count = (run_end - i) / 2;
                for (usize k = 0; k < count; k++) {
                    units[output + k] = (u8)
                        ((((u8) bytes[i + 2 * k] & 3u) << 6) | ((u8) bytes[i + 2 * k + 1] & 0x3fu));
                }
                output += count;
                i = run_end;
            } else {
                break;
            }
        }
    }
    buffer->length = output;
    return i;
}

MalString *mal_string_from_utf8_report(
    MalHeap *heap, const byte *bytes, usize len,
    bool *had_error_out, MalUtf8DecodeStatus *status_out
) {
    bool had_error = false;
    MalUtf8DecodeStatus status = MAL_UTF8_DECODE_OK;
    MalString *string = nullptr;
    usize prefix = mal_utf8_ascii_run_end((const u8 *) bytes, 0, len);
    if (prefix == len) {
        if (len > MAL_STRING_MAX_CODE_UNITS) status = MAL_UTF8_DECODE_LENGTH_OVERFLOW;
        else string = mal_string_new_ascii(heap, bytes, len);
        goto done;
    }

    MalTextBuffer buffer = {.heap = heap};
    // The ASCII prefix is exact; the rest is a growth hint, not a decoded-length bound.
    usize hint = prefix + (len - prefix) / 2;
    if (hint > MAL_STRING_MAX_CODE_UNITS) hint = MAL_STRING_MAX_CODE_UNITS;
    mal_text_buffer_hint_capacity(&buffer, hint);
    mal_text_buffer_append_latin1(&buffer, (const u8 *) bytes, prefix);
    usize i = prefix;
    while (i < len && buffer.status == MAL_TEXT_BUFFER_OK) {
        if (buffer.data != nullptr) {
            i = mal_utf8_decode_run(&buffer, bytes, len, i);
            if (i == len) break;
        }
        usize start = i;
        while (i < len && (u8) bytes[i] < 0x80) i++;
        if (i != start) {
            mal_text_buffer_append_latin1(&buffer, (const u8 *) bytes + start, i - start);
            continue;
        }
        u32 cp = mal_utf8_read_scalar(bytes, len, &i, &had_error);
        usize width = cp > 0xFFFF ? 2 : 1;
        if (cp > UINT8_MAX && !buffer.utf16) {
            mal_text_buffer_reserve_utf16(&buffer, width);
        } else if (buffer.data == nullptr || width > buffer.capacity - buffer.length) {
            mal_text_buffer_reserve(&buffer, width);
        }
        if (buffer.status != MAL_TEXT_BUFFER_OK) break;
        if (!buffer.utf16) {
            ((u8 *) buffer.data)[buffer.length] = (u8) cp;
        } else if (width == 1) {
            ((c16 *) buffer.data)[buffer.length] = (c16) cp;
        } else {
            mal_utf16_emit_pair(cp, (c16 *) buffer.data + buffer.length);
        }
        buffer.length += width;
    }
    if (buffer.status == MAL_TEXT_BUFFER_OK) {
        // This decoder never truncates, so promotion proves a wide unit remains.
        string = buffer.utf16
            ? mal_string_new_utf16_owned(heap, buffer.data, buffer.length)
            : mal_text_buffer_finish(heap, &buffer);
    } else {
        status = buffer.status == MAL_TEXT_BUFFER_LENGTH_OVERFLOW
            ? MAL_UTF8_DECODE_LENGTH_OVERFLOW : MAL_UTF8_DECODE_ALLOCATION_FAILURE;
        mal_text_buffer_dispose(&buffer);
    }
done:
    if (had_error_out != nullptr) *had_error_out = had_error;
    if (status_out != nullptr) *status_out = status;
    return string;
}

MalString *mal_string_from_utf8(MalHeap *heap, const byte *bytes, usize len) {
    return mal_string_from_utf8_report(heap, bytes, len, nullptr, nullptr);
}

MalUtf8CStringResult mal_string_to_utf8_c_string(
    const MalString *string, char **out, usize *out_len
) {
    *out = nullptr;
    *out_len = 0;
    MalStringIterator iterator;
    MalStringSegment segment;
    mal_string_iterator_init(&iterator, string, 0, mal_string_length(string));
    bool embedded_nul = false;
    while (!embedded_nul && mal_string_iterator_next(&iterator, &segment)) {
        if (segment.latin1) {
            embedded_nul = memchr(segment.latin1_units, 0, segment.length) != nullptr;
        } else {
            for (usize i = 0; i < segment.length; i++) {
                if (segment.utf16_units[i] == 0) {
                    embedded_nul = true;
                    break;
                }
            }
        }
    }
    mal_string_iterator_dispose(&iterator);
    if (embedded_nul) return MAL_UTF8_C_STRING_EMBEDDED_NUL;
    byte *bytes = mal_string_to_utf8(string, out_len);
    if (bytes == nullptr) return MAL_UTF8_C_STRING_ALLOCATION_FAILED;
    bytes[*out_len] = '\0';
    *out = (char *) bytes;
    return MAL_UTF8_C_STRING_OK;
}
