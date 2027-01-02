#include "utf8.h"
#include "mal_simdutf.h"

#include <stdlib.h>
#include <string.h>

#if defined(__aarch64__) && defined(__ARM_NEON)
#include <arm_neon.h>
#define MAL_UTF8_NEON 1
#else
#define MAL_UTF8_NEON 0
#endif

#if defined(__x86_64__) && defined(__SSE2__)
#include <emmintrin.h>
#define MAL_UTF8_SSE2 1
#else
#define MAL_UTF8_SSE2 0
#endif

#include "heap_string.h"
#include "text_buffer.h"
#include "utf16.h"

#if MAL_UTF8_SSE2
static inline u64 mal_utf8_sse2_sum_halves(__m128i sum) {
    return (u64) _mm_cvtsi128_si64(sum) + (u64) _mm_cvtsi128_si64(_mm_srli_si128(sum, 8));
}
#endif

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
#elif MAL_UTF8_SSE2
    if (len >= 32) {
        __m128i zero = _mm_setzero_si128();
        __m128i total = zero, previous_kind = zero;
        for (; len - i >= 8; i += 8) {
            __m128i input = _mm_loadu_si128((const __m128i *) (units + i));
            __m128i kind = _mm_srli_epi16(input, 10);
            __m128i prior = _mm_or_si128(_mm_slli_si128(kind, 2), _mm_srli_si128(previous_kind, 14));
            __m128i pair = _mm_and_si128(_mm_cmpeq_epi16(prior, _mm_set1_epi16(0xd800 >> 10)),
                _mm_cmpeq_epi16(kind, _mm_set1_epi16(0xdc00 >> 10)));
            __m128i narrow = _mm_add_epi16(_mm_cmpeq_epi16(_mm_srli_epi16(input, 7), zero),
                _mm_cmpeq_epi16(_mm_srli_epi16(input, 11), zero));
            __m128i extra = _mm_add_epi16(_mm_add_epi16(_mm_set1_epi16(2), narrow), _mm_slli_epi16(pair, 1));
            total = _mm_add_epi64(total, _mm_sad_epu8(extra, zero));
            previous_kind = kind;
        }
        length += mal_utf8_sse2_sum_halves(total);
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
#elif MAL_UTF8_SSE2
static inline bool mal_utf8_encode_pair_block(__m128i units, __m128i *encoded) {
    __m128i kind = _mm_and_si128(units, _mm_set1_epi16((i16) 0xfc00));
    __m128i expected = _mm_set1_epi32((i32) UINT32_C(0xdc00d800));
    if (_mm_movemask_epi8(_mm_cmpeq_epi16(kind, expected)) != 0xffff) return false;

    // Adding 64 to the leading ten bits incorporates the U+10000 bias.
    __m128i high = _mm_add_epi32(_mm_and_si128(units, _mm_set1_epi32(0x3ff)),
        _mm_set1_epi32(64));
    __m128i tail = _mm_srli_epi32(units, 16);
    __m128i first = _mm_srli_epi32(high, 8);
    __m128i second = _mm_slli_epi32(_mm_and_si128(high, _mm_set1_epi32(0xfc)), 6);
    __m128i middle = _mm_or_si128(_mm_slli_epi32(high, 4),
        _mm_and_si128(_mm_srli_epi32(tail, 6), _mm_set1_epi32(0x0f)));
    __m128i third = _mm_slli_epi32(_mm_and_si128(middle, _mm_set1_epi32(0x3f)), 16);
    __m128i fourth = _mm_slli_epi32(_mm_and_si128(tail, _mm_set1_epi32(0x3f)), 24);
    *encoded = _mm_or_si128(_mm_set1_epi32((i32) UINT32_C(0x808080f0)),
        _mm_or_si128(_mm_or_si128(first, second), _mm_or_si128(third, fourth)));
    return true;
}

static inline bool mal_utf8_encode_pairs(const c16 *units, byte *output) {
    __m128i first, second;
    if (!mal_utf8_encode_pair_block(_mm_loadu_si128((const __m128i *) units), &first) ||
        !mal_utf8_encode_pair_block(_mm_loadu_si128((const __m128i *) (units + 8)), &second))
        return false;
    _mm_storeu_si128((__m128i *) output, first);
    _mm_storeu_si128((__m128i *) (output + 16), second);
    return true;
}

static inline void mal_utf8_store_three_byte_units(byte *output, __m128i units) {
    __m128i first = _mm_srli_epi32(units, 12);
    __m128i second = _mm_slli_epi32(_mm_and_si128(units, _mm_set1_epi32(0xfc0)), 2);
    __m128i third = _mm_slli_epi32(_mm_and_si128(units, _mm_set1_epi32(0x3f)), 16);
    __m128i padded = _mm_or_si128(_mm_set1_epi32(0x8080e0),
        _mm_or_si128(first, _mm_or_si128(second, third)));
    // Pack away the high byte of each 32-bit lane and store exactly 12 bytes.
    u64 low = (u64) _mm_cvtsi128_si64(padded);
    u64 high = (u64) _mm_cvtsi128_si64(_mm_srli_si128(padded, 8));
    const u64 low_mask = UINT64_C(0xffffff), high_mask = UINT64_C(0xffffff000000);
    low = (low & low_mask) | ((low >> 8) & high_mask);
    high = (high & low_mask) | ((high >> 8) & high_mask);
    u64 first_bytes = low | (high << 48);
    u32 last_bytes = (u32) (high >> 16);
    memcpy(output, &first_bytes, sizeof(first_bytes));
    memcpy(output + 8, &last_bytes, sizeof(last_bytes));
}

static inline bool mal_utf8_sse2_encode_ascii_block(const c16 *units, byte *output) {
    __m128i input = _mm_loadu_si128((const __m128i *) units);
    __m128i zero = _mm_setzero_si128();
    if (_mm_movemask_epi8(_mm_cmpeq_epi16(_mm_srli_epi16(input, 7), zero)) != 0xffff)
        return false;
    _mm_storel_epi64((__m128i *) output, _mm_packus_epi16(input, zero));
    return true;
}

static inline usize mal_utf8_encode_bmp_block(
    const c16 *units, byte *output, usize capacity, u32 first
) {
    if (first < 0x80) return mal_utf8_sse2_encode_ascii_block(units, output) ? 8 : 0;
    __m128i input = _mm_loadu_si128((const __m128i *) units);
    __m128i zero = _mm_setzero_si128();
    __m128i ascii = _mm_cmpeq_epi16(_mm_srli_epi16(input, 7), zero);
    __m128i short_units = _mm_cmpeq_epi16(_mm_srli_epi16(input, 11), zero);
    if (first < 0x800) {
        if (capacity < 16 || _mm_movemask_epi8(ascii) != 0 ||
            _mm_movemask_epi8(short_units) != 0xffff) return 0;
        __m128i high = _mm_srli_epi16(input, 6);
        __m128i low = _mm_slli_epi16(_mm_and_si128(input, _mm_set1_epi16(0x3f)), 8);
        _mm_storeu_si128((__m128i *) output,
            _mm_or_si128(_mm_or_si128(high, low), _mm_set1_epi16((i16) 0x80c0)));
        return 16;
    }
    __m128i surrogate = _mm_cmpeq_epi16(_mm_srli_epi16(input, 11),
        _mm_set1_epi16(0xd800 >> 11));
    if (capacity < 24 || _mm_movemask_epi8(_mm_or_si128(short_units, surrogate)) != 0)
        return 0;
    mal_utf8_store_three_byte_units(output, _mm_unpacklo_epi16(input, zero));
    mal_utf8_store_three_byte_units(output + 12, _mm_unpackhi_epi16(input, zero));
    return 24;
}
#endif

#if MAL_UTF8_NEON || MAL_UTF8_SSE2
static inline usize mal_utf8_encode_ascii_prefix(const c16 *units, byte *output) {
#if MAL_UTF8_NEON
    uint16x8_t input = vld1q_u16((const u16 *) units);
    uint8x8_t non_ascii = vmovn_u16(vcgeq_u16(input, vdupq_n_u16(0x80)));
    u64 mask = vget_lane_u64(vreinterpret_u64_u8(non_ascii), 0);
    vst1_u8((u8 *) output, vmovn_u16(input));
    return mask == 0 ? 8 : (usize) __builtin_ctzll(mask) / 8;
#else
    __m128i input = _mm_loadu_si128((const __m128i *) units);
    __m128i zero = _mm_setzero_si128();
    u32 mask = (u32) _mm_movemask_epi8(_mm_cmpeq_epi16(_mm_srli_epi16(input, 7), zero));
    _mm_storel_epi64((__m128i *) output, _mm_packus_epi16(input, zero));
    return mask == 0xffff ? 8 : (usize) __builtin_ctz(mask ^ 0xffff) / 2;
#endif
}
#endif

void mal_utf8_encode_into(
    const c16 *units, usize len, byte *output, usize capacity,
    usize *read_out, usize *written_out
) {
    usize read = 0;
    usize written = 0;
#if MAL_UTF8_NEON || MAL_UTF8_SSE2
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
#if MAL_UTF8_SSE2
    if (output != nullptr && len - read >= 16 && capacity - written >= 24) {
        __m128i zero = _mm_setzero_si128();
        __m128i first = _mm_loadu_si128((const __m128i *) (units + read));
        __m128i second = _mm_loadu_si128((const __m128i *) (units + read + 8));
        u32 ascii = (u32) _mm_movemask_epi8(_mm_cmpeq_epi16(_mm_srli_epi16(first, 7), zero));
        ascii |= (u32) _mm_movemask_epi8(_mm_cmpeq_epi16(_mm_srli_epi16(second, 7), zero)) << 16;
        // If the mixed prefix has no four-unit ASCII run, stay in the scalar loop.
        if ((ascii & (ascii >> 2) & (ascii >> 4) & (ascii >> 6)) != 0) {
            while (len - read >= 8 && capacity - written >= 24) {
                u32 scalar = units[read];
                if (scalar < 0x80) {
                    usize count = mal_utf8_encode_ascii_prefix(units + read, output + written);
                    read += count;
                    written += count;
                    continue;
                }
                usize width = 1;
                if (mal_utf16_is_surrogate((c16) scalar) &&
                    !mal_utf16_read_scalar(units, len, read, &scalar, &width)) scalar = 0xfffd;
                usize encoded_width = mal_utf8_scalar_width(scalar);
                mal_utf8_write_scalar(output + written, scalar, encoded_width);
                read += width;
                written += encoded_width;
            }
        }
    }
#endif
    bool all_fits = len - read <= (capacity - written) / 3;
    while (read < len) {
        u32 scalar = units[read];
#if MAL_UTF8_NEON
        if (scalar < 0x80) {
            // Eight UTF-16 units fit in 24 bytes even at their largest width. The
            // writes after the ASCII prefix are overwritten before this call stops.
            if (len - read >= 8 && capacity - written >= 24 && output != nullptr &&
                (units[read + 1] | units[read + 2] | units[read + 3]) < 0x80) {
                usize count = mal_utf8_encode_ascii_prefix(units + read, output + written);
                read += count;
                written += count;
                continue;
            }
            if (!all_fits && written == capacity) break;
            if (output != nullptr) output[written] = (byte) scalar;
            read++;
            written++;
            continue;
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
    if (len >= MAL_SIMDUTF_MIN_LENGTH) return mal_simdutf_validate(bytes, len);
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
#elif MAL_UTF8_SSE2
    for (; end - i >= 64; i += 64) {
        __m128i a = _mm_or_si128(_mm_loadu_si128((const __m128i *) (bytes + i)),
            _mm_loadu_si128((const __m128i *) (bytes + i + 16)));
        __m128i b = _mm_or_si128(_mm_loadu_si128((const __m128i *) (bytes + i + 32)),
            _mm_loadu_si128((const __m128i *) (bytes + i + 48)));
        if (_mm_movemask_epi8(_mm_or_si128(a, b)) != 0) break;
    }
    for (; end - i >= 16; i += 16) {
        u32 mask = (u32) _mm_movemask_epi8(_mm_loadu_si128((const __m128i *) (bytes + i)));
        if (mask != 0) return i + (usize) __builtin_ctz(mask);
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
#elif MAL_UTF8_SSE2
        if (output != nullptr && length - read >= 16 && capacity - written >= 16) {
            __m128i input = _mm_loadu_si128((const __m128i *) (units + read));
            int high = _mm_movemask_epi8(input);
            if (high == 0) {
                _mm_storeu_si128((__m128i *) (output + written), input);
                read += 16;
                written += 16;
                continue;
            }
            if (high == 0xffff && capacity - written >= 32) {
                __m128i lead = _mm_or_si128(_mm_and_si128(_mm_srli_epi16(input, 6),
                    _mm_set1_epi8(3)), _mm_set1_epi8(0xc0));
                __m128i trail = _mm_or_si128(_mm_and_si128(input, _mm_set1_epi8(0x3f)),
                    _mm_set1_epi8(0x80));
                _mm_storeu_si128((__m128i *) (output + written), _mm_unpacklo_epi8(lead, trail));
                _mm_storeu_si128((__m128i *) (output + written + 16), _mm_unpackhi_epi8(lead, trail));
                read += 16;
                written += 32;
                continue;
            }
        }
#endif
        // Every unit writes two bytes, of which one that is ASCII keeps the first. More units
        // with room for them come after the block, so no byte stays behind that isn't theirs.
        if (output != nullptr && length - read > 16 && capacity - written >= 34) {
            for (usize end = read + 16; read < end; read++) {
                u8 unit = units[read];
                usize wide = unit >> 7;
                output[written] = (byte) (wide != 0 ? 0xc0 | (unit >> 6) : unit);
                output[written + 1] = (byte) (0x80 | (unit & 0x3f));
                written += 1 + wide;
            }
            continue;
        }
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
#elif MAL_UTF8_SSE2
    if (length >= 64) {
        __m128i zero = _mm_setzero_si128(), total = zero;
        for (; length - i >= 16; i += 16) {
            __m128i input = _mm_loadu_si128((const __m128i *) (units + i));
            __m128i wide = _mm_and_si128(_mm_srli_epi16(input, 7), _mm_set1_epi8(1));
            total = _mm_add_epi64(total, _mm_sad_epu8(wide, zero));
        }
        bytes += (usize) mal_utf8_sse2_sum_halves(total);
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
    bytes[*out_len] = '\0';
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

static inline bool mal_utf8_is_continuation(u8 unit) {
    return (unit & 0xc0) == 0x80;
}

#if MAL_UTF8_NEON
static inline uint8x16_t mal_utf8_neon_is_continuation(uint8x16_t input) {
    return vceqq_u8(vandq_u8(input, vdupq_n_u8(0xc0)), vdupq_n_u8(0x80));
}

static inline bool mal_utf8_decode_latin1_block(const u8 *bytes, u8 *units) {
    uint8x16x2_t input = vld2q_u8(bytes);
    uint8x16_t leads = vceqq_u8(vandq_u8(input.val[0], vdupq_n_u8(0xfe)), vdupq_n_u8(0xc2));
    if (vminvq_u8(vandq_u8(leads, mal_utf8_neon_is_continuation(input.val[1]))) == 0) return false;
    vst1q_u8(units, vorrq_u8(vshlq_n_u8(input.val[0], 6), vandq_u8(input.val[1], vdupq_n_u8(0x3f))));
    return true;
}

static inline uint16x8_t mal_utf8_decode_bmp_lanes(uint8x8_t a, uint8x8_t b, uint8x8_t c) {
    return vorrq_u16(vshlq_n_u16(vmovl_u8(vand_u8(a, vdup_n_u8(0xf))), 12),
        vorrq_u16(vshll_n_u8(vand_u8(b, vdup_n_u8(0x3f)), 6),
            vmovl_u8(vand_u8(c, vdup_n_u8(0x3f)))));
}

static inline bool mal_utf8_decode_bmp_block(const u8 *bytes, c16 *units) {
    uint8x16x3_t input = vld3q_u8(bytes);
    uint8x16_t a = input.val[0], b = input.val[1], c = input.val[2];
    uint8x16_t leads = vceqq_u8(vandq_u8(a, vdupq_n_u8(0xf0)), vdupq_n_u8(0xe0));
    uint8x16_t tails = vandq_u8(mal_utf8_neon_is_continuation(b), mal_utf8_neon_is_continuation(c));
    uint8x16_t overlong = vandq_u8(vceqq_u8(a, vdupq_n_u8(0xe0)), vcltq_u8(b, vdupq_n_u8(0xa0)));
    uint8x16_t surrogate = vandq_u8(vceqq_u8(a, vdupq_n_u8(0xed)), vcgeq_u8(b, vdupq_n_u8(0xa0)));
    if (vminvq_u8(vbicq_u8(vandq_u8(leads, tails), vorrq_u8(overlong, surrogate))) == 0) return false;
    vst1q_u16((u16 *) units, mal_utf8_decode_bmp_lanes(vget_low_u8(a), vget_low_u8(b), vget_low_u8(c)));
    vst1q_u16((u16 *) units + 8, mal_utf8_decode_bmp_lanes(vget_high_u8(a), vget_high_u8(b), vget_high_u8(c)));
    return true;
}

static inline uint16x8x2_t mal_utf8_decode_pair_lanes(
    uint8x8_t a, uint8x8_t b, uint8x8_t c, uint8x8_t d
) {
    uint16x8_t high = vorrq_u16(vshlq_n_u16(vmovl_u8(vand_u8(a, vdup_n_u8(7))), 8),
        vorrq_u16(vshll_n_u8(vand_u8(b, vdup_n_u8(0x3f)), 2),
            vmovl_u8(vand_u8(vshr_n_u8(c, 4), vdup_n_u8(3)))));
    uint16x8_t low = vorrq_u16(vshll_n_u8(vand_u8(c, vdup_n_u8(0xf)), 6),
        vmovl_u8(vand_u8(d, vdup_n_u8(0x3f))));
    return (uint16x8x2_t) {{
        vaddq_u16(high, vdupq_n_u16(0xd800 - 64)),
        vorrq_u16(low, vdupq_n_u16(0xdc00)),
    }};
}

static inline bool mal_utf8_decode_pair_block(const u8 *bytes, c16 *units) {
    uint8x16x4_t input = vld4q_u8(bytes);
    uint8x16_t a = input.val[0], b = input.val[1], c = input.val[2], d = input.val[3];
    uint8x16_t leads = vcleq_u8(vsubq_u8(a, vdupq_n_u8(0xf0)), vdupq_n_u8(4));
    uint8x16_t tails = vandq_u8(mal_utf8_neon_is_continuation(b),
        vandq_u8(mal_utf8_neon_is_continuation(c), mal_utf8_neon_is_continuation(d)));
    uint8x16_t overlong = vandq_u8(vceqq_u8(a, vdupq_n_u8(0xf0)), vcltq_u8(b, vdupq_n_u8(0x90)));
    uint8x16_t too_large = vandq_u8(vceqq_u8(a, vdupq_n_u8(0xf4)), vcgeq_u8(b, vdupq_n_u8(0x90)));
    if (vminvq_u8(vbicq_u8(vandq_u8(leads, tails), vorrq_u8(overlong, too_large))) == 0) return false;
    vst2q_u16((u16 *) units, mal_utf8_decode_pair_lanes(
        vget_low_u8(a), vget_low_u8(b), vget_low_u8(c), vget_low_u8(d)));
    vst2q_u16((u16 *) units + 16, mal_utf8_decode_pair_lanes(
        vget_high_u8(a), vget_high_u8(b), vget_high_u8(c), vget_high_u8(d)));
    return true;
}
#elif MAL_UTF8_SSE2
static inline bool mal_utf8_sse2_decode_two(const u8 *bytes, bool latin1, __m128i *decoded) {
    __m128i input = _mm_loadu_si128((const __m128i *) bytes);
    __m128i lead = _mm_and_si128(input, _mm_set1_epi16(0xff));
    __m128i trail = _mm_srli_epi16(input, 8);
    __m128i leads = latin1
        ? _mm_cmpeq_epi16(_mm_and_si128(lead, _mm_set1_epi16(0xfe)), _mm_set1_epi16(0xc2))
        : _mm_and_si128(_mm_cmpgt_epi16(lead, _mm_set1_epi16(0xc1)),
            _mm_cmpgt_epi16(_mm_set1_epi16(0xe0), lead));
    __m128i trails = _mm_cmpeq_epi16(_mm_and_si128(trail, _mm_set1_epi16(0xc0)), _mm_set1_epi16(0x80));
    if (_mm_movemask_epi8(_mm_and_si128(leads, trails)) != 0xffff) return false;
    *decoded = _mm_or_si128(_mm_slli_epi16(_mm_and_si128(lead, _mm_set1_epi16(0x1f)), 6),
        _mm_and_si128(trail, _mm_set1_epi16(0x3f)));
    return true;
}

static inline bool mal_utf8_decode_latin1_block(const u8 *bytes, u8 *units) {
    __m128i first, second;
    if (!mal_utf8_sse2_decode_two(bytes, true, &first) || !mal_utf8_sse2_decode_two(bytes + 16, true, &second)) return false;
    _mm_storeu_si128((__m128i *) units, _mm_packus_epi16(first, second));
    return true;
}

static inline bool mal_utf8_sse2_decode_three(const u8 *bytes, c16 *units) {
    // Shift each three-byte group into one little-endian 32-bit lane.
    __m128i input = _mm_loadu_si128((const __m128i *) bytes);
    __m128i a = _mm_and_si128(input, _mm_set_epi32(0, 0, 0, 0xffffff));
    __m128i b = _mm_and_si128(_mm_slli_si128(input, 1), _mm_set_epi32(0, 0, 0xffffff, 0));
    __m128i c = _mm_and_si128(_mm_slli_si128(input, 2), _mm_set_epi32(0, 0xffffff, 0, 0));
    __m128i d = _mm_and_si128(_mm_slli_si128(input, 3), _mm_set_epi32(0xffffff, 0, 0, 0));
    __m128i lanes = _mm_or_si128(_mm_or_si128(a, b), _mm_or_si128(c, d));
    __m128i valid = _mm_cmpeq_epi32(_mm_and_si128(lanes, _mm_set1_epi32(0xc0c0f0)), _mm_set1_epi32(0x8080e0));
    __m128i units32 = _mm_or_si128(
        _mm_slli_epi32(_mm_and_si128(lanes, _mm_set1_epi32(0xf)), 12),
        _mm_or_si128(_mm_srli_epi32(_mm_and_si128(lanes, _mm_set1_epi32(0x3f00)), 2),
            _mm_srli_epi32(_mm_and_si128(lanes, _mm_set1_epi32(0x3f0000)), 16)));
    __m128i surrogate = _mm_cmpeq_epi32(_mm_and_si128(units32, _mm_set1_epi32(0xf800)), _mm_set1_epi32(0xd800));
    valid = _mm_andnot_si128(surrogate, _mm_and_si128(valid, _mm_cmpgt_epi32(units32, _mm_set1_epi32(0x7ff))));
    if (_mm_movemask_epi8(valid) != 0xffff) return false;
    __m128i packed = _mm_packs_epi32(_mm_sub_epi32(units32, _mm_set1_epi32(0x8000)), _mm_setzero_si128());
    _mm_storel_epi64((__m128i *) units, _mm_xor_si128(packed, _mm_set1_epi16((short) 0x8000)));
    return true;
}

static inline bool mal_utf8_sse2_decode_four(const u8 *bytes, c16 *units) {
    __m128i lanes = _mm_loadu_si128((const __m128i *) bytes);
    __m128i valid = _mm_cmpeq_epi32(
        _mm_and_si128(lanes, _mm_set1_epi32((int) 0xc0c0c0f8u)),
        _mm_set1_epi32((int) 0x808080f0u));
    __m128i scalars = _mm_or_si128(
        _mm_slli_epi32(_mm_and_si128(lanes, _mm_set1_epi32(7)), 18),
        _mm_or_si128(_mm_slli_epi32(_mm_and_si128(lanes, _mm_set1_epi32(0x3f00)), 4),
            _mm_or_si128(_mm_srli_epi32(_mm_and_si128(lanes, _mm_set1_epi32(0x3f0000)), 10),
                _mm_srli_epi32(_mm_and_si128(lanes, _mm_set1_epi32(0x3f000000)), 24))));
    valid = _mm_and_si128(valid, _mm_and_si128(_mm_cmpgt_epi32(scalars, _mm_set1_epi32(0xffff)),
        _mm_cmpgt_epi32(_mm_set1_epi32(0x110000), scalars)));
    if (_mm_movemask_epi8(valid) != 0xffff) return false;
    __m128i delta = _mm_sub_epi32(scalars, _mm_set1_epi32(0x10000));
    __m128i lead = _mm_or_si128(_mm_srli_epi32(delta, 10), _mm_set1_epi32(0xd800));
    __m128i trail = _mm_or_si128(_mm_and_si128(delta, _mm_set1_epi32(0x3ff)), _mm_set1_epi32(0xdc00));
    _mm_storeu_si128((__m128i *) units, _mm_or_si128(lead, _mm_slli_epi32(trail, 16)));
    return true;
}
#endif

static usize mal_utf8_decode_latin1_run(
    const u8 *bytes, usize len, usize i, u8 *units, usize capacity, usize *written
) {
    usize o = *written;
    while (i < len && o < capacity) {
        u8 lead = bytes[i];
        if (lead < 0x80) {
            if (len - i >= 8 && capacity - o >= 8 && bytes[i + 3] < 0x80) {
                usize end = capacity - o < len - i ? i + capacity - o : len;
                usize run = mal_utf8_ascii_run_end(bytes, i, end) - i;
                mal_text_buffer_copy_bytes(units + o, bytes + i, run);
                o += run;
                i += run;
            } else {
                units[o++] = lead;
                i++;
            }
        } else if ((lead & 0xfe) == 0xc2 && len - i >= 2 && mal_utf8_is_continuation(bytes[i + 1])) {
#if MAL_UTF8_NEON || MAL_UTF8_SSE2
            if (len - i >= 32 && capacity - o >= 16 && (bytes[i + 2] & 0xfe) == 0xc2 &&
                mal_utf8_decode_latin1_block(bytes + i, units + o)) {
                i += 32;
                o += 16;
                continue;
            }
#endif
            units[o++] = (u8) ((lead << 6) | (bytes[i + 1] & 0x3f));
            i += 2;
        } else {
            break;
        }
    }
    *written = o;
    return i;
}

static inline __attribute__((always_inline)) usize mal_utf8_decode_utf16_valid_kernel(
    const u8 *bytes, usize len, usize i, c16 *units, usize capacity, usize *written, bool short_ascii_runs
) {
    usize o = *written;
    usize stop = len - i > capacity - o ? i + (capacity - o) : len;
    while (i < stop) {
        u8 lead = (u8) bytes[i];
        if (lead < 0x80) {
            if (short_ascii_runs) {
                if (stop - i >= 4 && bytes[i + 3] < 0x80) {
                    u32 word;
                    memcpy(&word, bytes + i, sizeof(word));
                    if ((word & UINT32_C(0x80808080)) == 0) {
                        for (usize lane = 0; lane < 4; lane++) units[o + lane] = bytes[i + lane];
                        i += 4;
                        o += 4;
                        continue;
                    }
                }
                units[o++] = lead;
                i++;
            } else {
                usize end = i;
                while (end < stop && (u8) bytes[end] < 0x80) end++;
                usize run = end - i;
                for (usize k = 0; k < run; k++) units[o + k] = (u8) bytes[i + k];
                o += run;
                i += run;
            }
        } else if (lead >= 0xc2 && lead <= 0xdf) {
            if (stop - i < 2 || ((u8) bytes[i + 1] & 0xc0) != 0x80) break;
            units[o++] = (c16) (((lead & 0x1fu) << 6) | ((u8) bytes[i + 1] & 0x3fu));
            i += 2;
        } else if (lead >= 0xe0 && lead <= 0xef) {
            if (stop - i < 3 || ((u8) bytes[i + 1] & 0xc0) != 0x80 ||
                ((u8) bytes[i + 2] & 0xc0) != 0x80) break;
            u32 cp = ((lead & 0x0fu) << 12) | (((u8) bytes[i + 1] & 0x3fu) << 6) |
                ((u8) bytes[i + 2] & 0x3fu);
            if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) break;
            units[o++] = (c16) cp;
            i += 3;
        } else if (lead >= 0xf0 && lead <= 0xf4) {
            if (stop - i < 4 || ((u8) bytes[i + 1] & 0xc0) != 0x80 ||
                ((u8) bytes[i + 2] & 0xc0) != 0x80 || ((u8) bytes[i + 3] & 0xc0) != 0x80) break;
            u32 cp = ((lead & 0x07u) << 18) | (((u8) bytes[i + 1] & 0x3fu) << 12) |
                (((u8) bytes[i + 2] & 0x3fu) << 6) | ((u8) bytes[i + 3] & 0x3fu);
            if (cp < 0x10000 || cp > 0x10ffff) break;
            mal_utf16_emit_pair(cp, units + o);
            o += 2;
            i += 4;
        } else {
            break;
        }
    }
    *written = o;
    return i;
}

// Keep the two loop layouts separate so handling short ASCII runs stays out
// of the dense multibyte loop.
__attribute__((noinline))
static usize mal_utf8_decode_utf16_ascii_runs(
    const u8 *bytes, usize len, usize i, c16 *units, usize capacity, usize *written
) {
    return mal_utf8_decode_utf16_valid_kernel(bytes, len, i, units, capacity, written, true);
}

__attribute__((noinline))
static usize mal_utf8_decode_utf16_multibyte_runs(
    const u8 *bytes, usize len, usize i, c16 *units, usize capacity, usize *written
) {
    return mal_utf8_decode_utf16_valid_kernel(bytes, len, i, units, capacity, written, false);
}

static bool mal_utf8_prefer_ascii_runs(const u8 *bytes, usize len) {
    if (len < 16) return true;
#if MAL_UTF8_NEON
    return vaddvq_u8(vshrq_n_u8(vld1q_u8(bytes), 7)) <= 12;
#else
    u32 ascii = 0;
    for (usize i = 0; i < 16; i++) ascii += bytes[i] < 0x80;
    return ascii >= 4;
#endif
}

// Keep the wide decoder's block state out of the short-string admission path.
__attribute__((noinline))
static usize mal_utf8_decode_utf16_run(
    const u8 *bytes, usize len, usize i, c16 *units, usize capacity, usize *written,
    bool *had_error
) {
    usize o = *written;
#if MAL_UTF8_NEON
    // A dense prefix can be converted in blocks. Once a block fails, mixed
    // input moves through the scalar loop without retrying its SIMD loads.
    if (len - i >= 48 && (bytes[i] & 0xf0) == 0xe0) {
        while (len - i >= 48 && capacity - o >= 16 &&
            mal_utf8_decode_bmp_block(bytes + i, units + o)) {
            i += 48;
            o += 16;
        }
    } else if (len - i >= 64 && (bytes[i] & 0xf8) == 0xf0) {
        while (len - i >= 64 && capacity - o >= 32 &&
            mal_utf8_decode_pair_block(bytes + i, units + o)) {
            i += 64;
            o += 32;
        }
    }
#elif MAL_UTF8_SSE2
    if (len - i >= 16 && (bytes[i] & 0xe0) == 0xc0 && (bytes[i + 2] & 0xe0) == 0xc0) {
        __m128i decoded;
        while (len - i >= 16 && capacity - o >= 8 && mal_utf8_sse2_decode_two(bytes + i, false, &decoded)) {
            _mm_storeu_si128((__m128i *) (units + o), decoded);
            i += 16;
            o += 8;
        }
    } else if (len - i >= 16 && (bytes[i] & 0xf0) == 0xe0 && (bytes[i + 3] & 0xf0) == 0xe0) {
        while (len - i >= 16 && capacity - o >= 4 && mal_utf8_sse2_decode_three(bytes + i, units + o)) {
            i += 12;
            o += 4;
        }
    } else if (len - i >= 16 && (bytes[i] & 0xf8) == 0xf0 && (bytes[i + 4] & 0xf8) == 0xf0) {
        while (len - i >= 16 && capacity - o >= 8 && mal_utf8_sse2_decode_four(bytes + i, units + o)) {
            i += 16;
            o += 8;
        }
    }
#endif
    bool short_ascii_runs = mal_utf8_prefer_ascii_runs(bytes + i, len - i);
    while (i < len && o < capacity) {
        i = short_ascii_runs
            ? mal_utf8_decode_utf16_ascii_runs(bytes, len, i, units, capacity, &o)
            : mal_utf8_decode_utf16_multibyte_runs(bytes, len, i, units, capacity, &o);
        if (i == len || o == capacity) break;
        usize next = i;
        u32 scalar = mal_utf8_read_scalar((const byte *) bytes, len, &next, had_error);
        if (scalar > 0xffff) {
            if (capacity - o < 2) break;
            mal_utf16_emit_pair(scalar, units + o);
            o += 2;
        } else {
            units[o++] = (c16) scalar;
        }
        i = next;
    }
    *written = o;
    return i;
}

[[gnu::noinline]] static MalString *mal_string_decode_utf8(
    MalHeap *heap, const byte *bytes, usize len, u32 head, bool had_error,
    bool *had_error_out, MalUtf8DecodeStatus *status_out
) {
    MalUtf8DecodeStatus status = MAL_UTF8_DECODE_OK;
    MalString *string = nullptr;
    usize prefix = mal_utf8_ascii_run_end((const u8 *) bytes, 0, len);
    bool has_head = head != UINT32_MAX;
    if (prefix == len && !has_head) {
        if (len > MAL_STRING_MAX_CODE_UNITS) status = MAL_UTF8_DECODE_LENGTH_OVERFLOW;
        else string = mal_string_new_ascii(heap, bytes, len);
        goto done;
    }

    usize head_width = has_head ? 1 + (head > 0xffff) : 0;
    MalTextBuffer buffer = {.heap = heap, .utf16 = has_head && head > UINT8_MAX};
    c16 scratch[64];
    if (len <= countof(scratch) - head_width) {
        buffer.data = scratch;
        buffer.capacity = countof(scratch);
        buffer.borrowed = true;
    }
    // The ASCII prefix is exact; the rest is a growth hint, not a decoded-length bound.
    usize hint = prefix + (len - prefix) / 2 + head_width;
    if (hint > MAL_STRING_MAX_CODE_UNITS) hint = MAL_STRING_MAX_CODE_UNITS;
    if (!buffer.borrowed) mal_text_buffer_hint_capacity(&buffer, hint);
    if (has_head && mal_text_buffer_reserve(&buffer, head_width) == MAL_TEXT_BUFFER_OK) {
        if (!buffer.utf16) ((u8 *) buffer.data)[0] = (u8) head;
        else if (head_width == 1) ((c16 *) buffer.data)[0] = (c16) head;
        else mal_utf16_emit_pair(head, buffer.data);
        buffer.length = head_width;
    }
    mal_text_buffer_append_latin1(&buffer, (const u8 *) bytes, prefix);
    usize i = prefix;
    while (i < len && buffer.status == MAL_TEXT_BUFFER_OK) {
        if (buffer.data != nullptr) {
            i = buffer.utf16
                ? mal_utf8_decode_utf16_run((const u8 *) bytes, len, i, buffer.data,
                    buffer.capacity, &buffer.length, &had_error)
                : mal_utf8_decode_latin1_run((const u8 *) bytes, len, i, buffer.data,
                    buffer.capacity, &buffer.length);
            if (i == len) break;
        }
        usize start = i;
        if (i < len && (u8) bytes[i] < 0x80) i = mal_utf8_ascii_run_end((const u8 *) bytes, i, len);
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
        string = buffer.utf16 && !buffer.borrowed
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

/** Whether up to 64 bytes are all ASCII. The reads overlap instead of finishing byte by byte. */
static inline bool mal_utf8_short_text_is_ascii(const u8 *bytes, usize length) {
    if (length >= 8) {
        u64 seen = 0, word;
        for (usize i = 0; i + 8 < length; i += 8) {
            memcpy(&word, bytes + i, sizeof(word));
            seen |= word;
        }
        memcpy(&word, bytes + length - sizeof(word), sizeof(word));
        return ((seen | word) & UINT64_C(0x8080808080808080)) == 0;
    }
    if (length >= 4) {
        u32 head, tail;
        memcpy(&head, bytes, sizeof(head));
        memcpy(&tail, bytes + length - sizeof(tail), sizeof(tail));
        return ((head | tail) & 0x80808080u) == 0;
    }
    return length == 0 || ((bytes[0] | bytes[length / 2] | bytes[length - 1]) & 0x80) == 0;
}

MalString *mal_string_from_utf8_report(
    MalHeap *heap, const byte *bytes, usize len,
    bool *had_error, MalUtf8DecodeStatus *status
) {
    // Most decoded text is a short ASCII field or name.
    if (len <= 64 && mal_utf8_short_text_is_ascii((const u8 *) bytes, len)) {
        if (had_error != nullptr) *had_error = false;
        if (status != nullptr) *status = MAL_UTF8_DECODE_OK;
        return mal_string_new_ascii(heap, bytes, len);
    }
    return mal_string_decode_utf8(heap, bytes, len, UINT32_MAX, false, had_error, status);
}

MalString *mal_string_from_utf8_with_pending(
    MalHeap *heap, const byte *pending, usize pending_len, const byte *bytes, usize len,
    bool strip_bom, bool *had_error, MalUtf8DecodeStatus *status
) {
    byte head[4];
    memcpy(head, pending, pending_len);
    usize take = sizeof(head) - pending_len;
    if (take > len) take = len;
    if (take != 0) memcpy(head + pending_len, bytes, take);
    usize consumed = 0;
    bool malformed = false;
    u32 scalar = mal_utf8_read_scalar(head, pending_len + take, &consumed, &malformed);
    // The pending bytes form a valid incomplete scalar, so reconsumption can
    // only return bytes from the new chunk.
    usize skip = consumed - pending_len;
    if (scalar == 0xfeff && strip_bom) scalar = UINT32_MAX;
    return mal_string_decode_utf8(heap, skip == 0 ? bytes : bytes + skip, len - skip,
        scalar, malformed, had_error, status);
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
