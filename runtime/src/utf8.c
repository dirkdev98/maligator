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
#include <cpuid.h>
#include <stdatomic.h>
#include <tmmintrin.h>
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

[[gnu::noinline]] static u64 mal_utf8_measure_utf16(const c16 *units, usize len) {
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

#if MAL_UTF8_NEON || MAL_UTF8_SSE2
#define X 0xff
/** Which bytes of four pairs stay, by which of the pairs need their second byte. */
static const u8 mal_utf8_bytes_of_pairs[16][8] = {
    {0, 2, 4, 6, X, X, X, X}, {0, 1, 2, 4, 6, X, X, X},
    {0, 2, 3, 4, 6, X, X, X}, {0, 1, 2, 3, 4, 6, X, X},
    {0, 2, 4, 5, 6, X, X, X}, {0, 1, 2, 4, 5, 6, X, X},
    {0, 2, 3, 4, 5, 6, X, X}, {0, 1, 2, 3, 4, 5, 6, X},
    {0, 2, 4, 6, 7, X, X, X}, {0, 1, 2, 4, 6, 7, X, X},
    {0, 2, 3, 4, 6, 7, X, X}, {0, 1, 2, 3, 4, 6, 7, X},
    {0, 2, 4, 5, 6, 7, X, X}, {0, 1, 2, 4, 5, 6, 7, X},
    {0, 2, 3, 4, 5, 6, 7, X}, {0, 1, 2, 3, 4, 5, 6, 7},
};

/**
 * Which bytes stay of two units with four bytes each, by which of them need the second byte,
 * and two bits further the third.
 */
static const u8 mal_utf8_bytes_of_units[16][8] = {
    {0, 4, X, X, X, X, X, X}, {0, 1, 4, X, X, X, X, X},
    {0, 4, 5, X, X, X, X, X}, {0, 1, 4, 5, X, X, X, X},
    {0, 1, 4, X, X, X, X, X}, {0, 1, 2, 4, X, X, X, X},
    {0, 1, 4, 5, X, X, X, X}, {0, 1, 2, 4, 5, X, X, X},
    {0, 4, 5, X, X, X, X, X}, {0, 1, 4, 5, X, X, X, X},
    {0, 4, 5, 6, X, X, X, X}, {0, 1, 4, 5, 6, X, X, X},
    {0, 1, 4, 5, X, X, X, X}, {0, 1, 2, 4, 5, X, X, X},
    {0, 1, 4, 5, 6, X, X, X}, {0, 1, 2, 4, 5, 6, X, X},
};

/** Which of four bytes stay, by which of them only lead the next one. */
static const u8 mal_utf8_bytes_without_leads[16][4] = {
    {0, 1, 2, 3}, {1, 2, 3, X}, {0, 2, 3, X}, {2, 3, X, X},
    {0, 1, 3, X}, {1, 3, X, X}, {0, 3, X, X}, {3, X, X, X},
    {0, 1, 2, X}, {1, 2, X, X}, {0, 2, X, X}, {2, X, X, X},
    {0, 1, X, X}, {1, X, X, X}, {0, X, X, X}, {X, X, X, X},
};
#undef X

static inline usize mal_utf8_count_of_four(u32 lanes) {
    return (usize) (UINT64_C(0x4332322132212110) >> (4 * lanes)) & 7;
}
#endif

#if MAL_UTF8_NEON
#define MAL_UTF8_SHUFFLES

static inline bool mal_utf8_has_shuffles(void) {
    return true;
}

static inline uint8x16_t mal_utf8_neon_is_continuation(uint8x16_t input) {
    return vceqq_u8(vandq_u8(input, vdupq_n_u8(0xc0)), vdupq_n_u8(0x80));
}

/** A bit for each lane, where each byte of the result has those of four lanes. */
static inline u32 mal_utf8_neon_lanes(uint8x16_t lanes) {
    uint8x16_t bits = vandq_u8(lanes, vreinterpretq_u8_u32(vdupq_n_u32(0x08040201)));
    bits = vpaddq_u8(bits, bits);
    return vgetq_lane_u32(vreinterpretq_u32_u8(vpaddq_u8(bits, bits)), 0);
}
#elif MAL_UTF8_SSE2
#define MAL_UTF8_SHUFFLES __attribute__((target("ssse3")))

static bool mal_utf8_has_shuffles(void) {
    // Every thread finds the same answer, so it doesn't matter which of them stores it.
    static _Atomic(u8) known;
    enum { UNKNOWN, NO, YES };
    u8 answer = atomic_load_explicit(&known, memory_order_relaxed);
    if (answer == UNKNOWN) {
        u32 a, b, c = 0, d;
        answer = __get_cpuid(1, &a, &b, &c, &d) != 0 && (c & bit_SSSE3) != 0 ? YES : NO;
        atomic_store_explicit(&known, answer, memory_order_relaxed);
    }
    return answer == YES;
}
#endif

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

#endif

#if MAL_UTF8_NEON
static inline bool mal_utf8_encode_ascii_eight(const c16 *units, u8 *to) {
    uint16x8_t input = vld1q_u16((const u16 *) units);
    if (vmaxvq_u16(input) >= 0x80) return false;
    vst1_u8(to, vmovn_u16(input));
    return true;
}

static inline u8 *mal_utf8_store_kept(u8 *to, uint8x8_t bytes, const u8 *stay, usize kept) {
    vst1_u8(to, vtbl1_u8(bytes, vld1_u8(stay)));
    return to + kept;
}

/**
 * Encodes eight units and gives the end of their bytes, or nothing if one of them is a
 * surrogate. It can write up to six bytes past that end.
 */
static inline u8 *mal_utf8_encode_eight(const c16 *units, u8 *to) {
    uint16x8_t input = vld1q_u16((const u16 *) units);
    const uint16x8_t low_bits = vdupq_n_u16(0x3f);
    uint16x8_t second = vcgeq_u16(input, vdupq_n_u16(0x80));
    if (vmaxvq_u16(input) < 0x800) {
        uint16x8_t encoded = vorrq_u16(vshrq_n_u16(input, 6), vshlq_n_u16(vandq_u16(input, low_bits), 8));
        uint8x16_t pairs = vreinterpretq_u8_u16(
            vbslq_u16(second, vorrq_u16(encoded, vdupq_n_u16(0x80c0)), input));
        u32 lanes = mal_utf8_neon_lanes(vuzp1q_u8(vreinterpretq_u8_u16(second), vdupq_n_u8(0)));
        u32 first_four = lanes & 15, last_four = lanes >> 8;
        to = mal_utf8_store_kept(to, vget_low_u8(pairs),
            mal_utf8_bytes_of_pairs[first_four], 4 + mal_utf8_count_of_four(first_four));
        return mal_utf8_store_kept(to, vget_high_u8(pairs),
            mal_utf8_bytes_of_pairs[last_four], 4 + mal_utf8_count_of_four(last_four));
    }
    if (vmaxvq_u16(vceqq_u16(vandq_u16(input, vdupq_n_u16(0xf800)), vdupq_n_u16(0xd800))) != 0)
        return nullptr;
    if (vminvq_u16(input) >= 0x800) {
        uint8x8x3_t encoded = {{
            vorr_u8(vmovn_u16(vshrq_n_u16(input, 12)), vdup_n_u8(0xe0)),
            mal_utf8_neon_continuation(vshrq_n_u16(input, 6)),
            mal_utf8_neon_continuation(input),
        }};
        vst3_u8(to, encoded);
        return to + 24;
    }
    // Each unit gets 32 bits: its first and second byte, then its last one.
    uint16x8_t third = vcgeq_u16(input, vdupq_n_u16(0x800));
    uint16x8_t middle = vshrq_n_u16(input, 6);
    uint16x8_t last = vorrq_u16(vandq_u16(input, low_bits), vdupq_n_u16(0x80));
    uint16x8_t firsts = vbslq_u16(third, vorrq_u16(vshrq_n_u16(input, 12), vdupq_n_u16(0xe0)),
        vbslq_u16(second, vorrq_u16(middle, vdupq_n_u16(0xc0)), input));
    uint16x8_t seconds = vbslq_u16(third,
        vorrq_u16(vandq_u16(middle, low_bits), vdupq_n_u16(0x80)), last);
    uint16x8x2_t parts = vzipq_u16(vsliq_n_u16(firsts, seconds, 8), last);
    // The flags of two units are next to each other, and those for the third byte after them.
    uint16x8_t flags = vorrq_u16(
        vandq_u16(second, vreinterpretq_u16_u32(vdupq_n_u32(0x00020001))),
        vandq_u16(third, vreinterpretq_u16_u32(vdupq_n_u32(0x00080004))));
    u64 needs = vget_lane_u64(vreinterpret_u64_u16(vpadd_u16(vget_low_u16(flags), vget_high_u16(flags))), 0);
    for (usize two = 0; two < 4; two++, needs >>= 16) {
        uint8x16_t half = vreinterpretq_u8_u16(parts.val[two / 2]);
        to = mal_utf8_store_kept(to, two % 2 == 0 ? vget_low_u8(half) : vget_high_u8(half),
            mal_utf8_bytes_of_units[needs & 15], 2 + mal_utf8_count_of_four(needs & 15));
    }
    return to;
}
#elif MAL_UTF8_SSE2
static inline bool mal_utf8_encode_ascii_eight(const c16 *units, u8 *to) {
    __m128i input = _mm_loadu_si128((const __m128i *) units);
    __m128i ascii = _mm_cmpeq_epi16(_mm_srli_epi16(input, 7), _mm_setzero_si128());
    if (_mm_movemask_epi8(ascii) != 0xffff) return false;
    _mm_storel_epi64((__m128i *) to, _mm_packus_epi16(input, input));
    return true;
}

static inline __m128i mal_utf8_sse2_select(__m128i lanes, __m128i then, __m128i otherwise) {
    return _mm_or_si128(_mm_and_si128(lanes, then), _mm_andnot_si128(lanes, otherwise));
}

MAL_UTF8_SHUFFLES static inline u8 *mal_utf8_store_kept(u8 *to, __m128i bytes, const u8 *stay, usize kept) {
    _mm_storel_epi64((__m128i *) to, _mm_shuffle_epi8(bytes, _mm_loadl_epi64((const __m128i *) stay)));
    return to + kept;
}

/**
 * Encodes eight units and gives the end of their bytes, or nothing if one of them is a
 * surrogate. It can write up to six bytes past that end.
 */
MAL_UTF8_SHUFFLES static inline u8 *mal_utf8_encode_eight(const c16 *units, u8 *to) {
    const __m128i none = _mm_setzero_si128();
    const __m128i low_bits = _mm_set1_epi16(0x3f);
    __m128i input = _mm_loadu_si128((const __m128i *) units);
    __m128i upper = _mm_srli_epi16(input, 11);
    __m128i middle = _mm_srli_epi16(input, 6);
    __m128i one = _mm_cmpeq_epi16(_mm_srli_epi16(input, 7), none);
    __m128i up_to_two = _mm_cmpeq_epi16(upper, none);
    // A bit for each unit that needs a second byte, and eight further for a third.
    u32 lanes = (u32) _mm_movemask_epi8(_mm_packs_epi16(one, up_to_two)) ^ 0xffff;
    if (lanes <= 0xff) {
        __m128i encoded = _mm_or_si128(_mm_or_si128(middle, _mm_set1_epi16((i16) 0x80c0)),
            _mm_slli_epi16(_mm_and_si128(input, low_bits), 8));
        __m128i pairs = mal_utf8_sse2_select(one, input, encoded);
        u32 first_four = lanes & 15, last_four = lanes >> 4;
        to = mal_utf8_store_kept(to, pairs,
            mal_utf8_bytes_of_pairs[first_four], 4 + mal_utf8_count_of_four(first_four));
        return mal_utf8_store_kept(to, _mm_srli_si128(pairs, 8),
            mal_utf8_bytes_of_pairs[last_four], 4 + mal_utf8_count_of_four(last_four));
    }
    if (_mm_movemask_epi8(_mm_cmpeq_epi16(upper, _mm_set1_epi16(0xd800 >> 11))) != 0) return nullptr;
    if (lanes == 0xffff) {
        mal_utf8_store_three_byte_units((byte *) to, _mm_unpacklo_epi16(input, none));
        mal_utf8_store_three_byte_units((byte *) to + 12, _mm_unpackhi_epi16(input, none));
        return to + 24;
    }
    // Each unit gets 32 bits: its first and second byte, then its last one.
    __m128i last = _mm_or_si128(_mm_and_si128(input, low_bits), _mm_set1_epi16(0x80));
    __m128i firsts = mal_utf8_sse2_select(up_to_two,
        mal_utf8_sse2_select(one, input, _mm_or_si128(middle, _mm_set1_epi16(0xc0))),
        _mm_or_si128(_mm_srli_epi16(input, 12), _mm_set1_epi16(0xe0)));
    __m128i seconds = mal_utf8_sse2_select(up_to_two,
        last, _mm_or_si128(_mm_and_si128(middle, low_bits), _mm_set1_epi16(0x80)));
    firsts = _mm_or_si128(firsts, _mm_slli_epi16(seconds, 8));
    __m128i parts[2] = {_mm_unpacklo_epi16(firsts, last), _mm_unpackhi_epi16(firsts, last)};
    for (usize two = 0; two < 4; two++, lanes >>= 2) {
        u32 needs = (lanes & 3) | (lanes >> 6 & 12);
        __m128i half = parts[two / 2];
        to = mal_utf8_store_kept(to, two % 2 == 0 ? half : _mm_srli_si128(half, 8),
            mal_utf8_bytes_of_units[needs], 2 + mal_utf8_count_of_four(needs));
    }
    return to;
}
#endif

#if MAL_UTF8_NEON || MAL_UTF8_SSE2
/**
 * Encodes a block where the units behind it can't replace what it writes past its own bytes,
 * or where one of its units is a surrogate. Gives the units read, or 0 if the block doesn't fit.
 */
MAL_UTF8_SHUFFLES [[gnu::noinline]] static usize mal_utf8_encode_block_apart(
    const c16 *units, usize len, u8 *to, usize room, usize *written
) {
    u8 apart[32];
    u8 *stop = mal_utf8_encode_eight(units, apart);
    usize taken = 8;
    if (stop == nullptr) {
        // Up to and with the first character that isn't ASCII.
        stop = apart;
        usize at = 0;
        while (units[at] < 0x80) *stop++ = (u8) units[at++];
        u32 scalar = units[at];
        usize width = 1;
        if (mal_utf16_is_surrogate((c16) scalar) &&
            !mal_utf16_read_scalar(units, len, at, &scalar, &width)) scalar = 0xfffd;
        usize encoded_width = mal_utf8_scalar_width(scalar);
        mal_utf8_write_scalar((byte *) stop, scalar, encoded_width);
        stop += encoded_width;
        taken = at + width;
    }
    usize size = (usize) (stop - apart);
    if (size > room) return 0;
    mal_text_buffer_copy_bytes(to, apart, size);
    *written = size;
    return taken;
}

/** Encodes blocks of eight units until fewer are left or the room ends. Gives the units read. */
MAL_UTF8_SHUFFLES static usize mal_utf8_encode_utf16_blocks(
    const c16 *units, usize len, byte *output, usize capacity, usize *written
) {
    u8 *to = (u8 *) output;
    const u8 *end = to + capacity;
    usize read = 0;
    while (len - read >= 8 && end - to >= 8) {
        if (mal_utf8_encode_ascii_eight(units + read, to)) {
            read += 8;
            to += 8;
            continue;
        }
        if (len - read >= 14 && end - to >= 44) {
            u8 *stop = mal_utf8_encode_eight(units + read, to);
            if (stop != nullptr) {
                read += 8;
                to = stop;
                continue;
            }
        }
        if (len - read >= 16 && end - to >= 32 && mal_utf8_encode_pairs(units + read, (byte *) to)) {
            read += 16;
            to += 32;
            continue;
        }
        usize size = 0;
        usize taken = mal_utf8_encode_block_apart(units + read, len - read, to, (usize) (end - to), &size);
        if (taken == 0) break;
        read += taken;
        to += size;
    }
    *written = (usize) (to - (u8 *) output);
    return read;
}
#endif

void mal_utf8_encode_into(
    const c16 *units, usize len, byte *output, usize capacity,
    usize *read_out, usize *written_out
) {
    usize read = 0;
    usize written = 0;
#if MAL_UTF8_NEON || MAL_UTF8_SSE2
    if (output != nullptr && len >= 8 && capacity >= 8 && mal_utf8_has_shuffles())
        read = mal_utf8_encode_utf16_blocks(units, len, output, capacity, &written);
#endif
    bool all_fits = len - read <= (capacity - written) / 3;
    while (read < len) {
        u32 scalar = units[read];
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

#if MAL_UTF8_NEON
/**
 * Encodes sixteen Latin-1 units and gives the end of their bytes. It can write up to four
 * bytes past that end.
 */
static inline u8 *mal_utf8_encode_sixteen(const u8 *units, u8 *to) {
    uint8x16_t input = vld1q_u8(units);
    uint8x16_t wide = vcgeq_u8(input, vdupq_n_u8(0x80));
    uint8x16x2_t pairs = vzipq_u8(
        vbslq_u8(wide, vorrq_u8(vshrq_n_u8(input, 6), vdupq_n_u8(0xc0)), input),
        vandq_u8(input, vdupq_n_u8(0xbf)));
    u32 lanes = mal_utf8_neon_lanes(wide);
    for (usize four = 0; four < 4; four++, lanes >>= 8) {
        uint8x16_t half = pairs.val[four / 2];
        to = mal_utf8_store_kept(to, four % 2 == 0 ? vget_low_u8(half) : vget_high_u8(half),
            mal_utf8_bytes_of_pairs[lanes & 15], 4 + mal_utf8_count_of_four(lanes & 15));
    }
    return to;
}
#elif MAL_UTF8_SSE2
/**
 * Encodes sixteen Latin-1 units and gives the end of their bytes. It can write up to four
 * bytes past that end.
 */
MAL_UTF8_SHUFFLES static inline u8 *mal_utf8_encode_sixteen(const u8 *units, u8 *to) {
    __m128i input = _mm_loadu_si128((const __m128i *) units);
    u32 lanes = (u32) _mm_movemask_epi8(input);
    __m128i leads = _mm_or_si128(_mm_set1_epi8((i8) 0xc0),
        _mm_and_si128(_mm_srli_epi16(input, 6), _mm_set1_epi8(3)));
    __m128i firsts = mal_utf8_sse2_select(_mm_cmpgt_epi8(_mm_setzero_si128(), input), leads, input);
    __m128i seconds = _mm_and_si128(input, _mm_set1_epi8((i8) 0xbf));
    __m128i pairs[2] = {_mm_unpacklo_epi8(firsts, seconds), _mm_unpackhi_epi8(firsts, seconds)};
    for (usize four = 0; four < 4; four++, lanes >>= 4) {
        __m128i half = pairs[four / 2];
        to = mal_utf8_store_kept(to, four % 2 == 0 ? half : _mm_srli_si128(half, 8),
            mal_utf8_bytes_of_pairs[lanes & 15], 4 + mal_utf8_count_of_four(lanes & 15));
    }
    return to;
}
#endif

#if MAL_UTF8_NEON || MAL_UTF8_SSE2
/** Encodes blocks of sixteen units until fewer are left or the room ends. Gives the units read. */
MAL_UTF8_SHUFFLES static usize mal_utf8_encode_latin1_blocks(
    const u8 *units, usize length, usize read, byte *output, usize capacity, usize *written
) {
    u8 *to = (u8 *) output + *written;
    const u8 *end = (u8 *) output + capacity;
    for (; length - read >= 16 && end - to >= 16; read += 16) {
        if (mal_utf8_short_text_is_ascii(units + read, 16)) {
            memcpy(to, units + read, 16);
            to += 16;
            continue;
        }
        // A block may write past its own bytes only where the units behind it replace that.
        u8 apart[40];
        bool in_place = length - read >= 20 && end - to >= 40;
        u8 *start = in_place ? to : apart;
        usize size = (usize) (mal_utf8_encode_sixteen(units + read, start) - start);
        if (!in_place) {
            if (size > (usize) (end - to)) break;
            mal_text_buffer_copy_bytes(to, apart, size);
        }
        to += size;
    }
    *written = (usize) (to - (u8 *) output);
    return read;
}

/**
 * Decodes blocks of sixteen bytes, each from the start of a unit, until one has something
 * else than units up to U+00FF. Gives the bytes read.
 */
MAL_UTF8_SHUFFLES static usize mal_utf8_decode_latin1_blocks(
    const u8 *bytes, usize len, usize read, u8 *units, usize capacity, usize *written
) {
    usize o = *written;
    while (len - read >= 16 && capacity - o >= 16) {
#if MAL_UTF8_NEON
        uint8x16_t input = vld1q_u8(bytes + read);
        if (vmaxvq_u8(input) < 0x80) {
            vst1q_u8(units + o, input);
            read += 16;
            o += 16;
            continue;
        }
        uint8x16_t none = vdupq_n_u8(0);
        uint8x16_t leads = vceqq_u8(vandq_u8(input, vdupq_n_u8(0xfe)), vdupq_n_u8(0xc2));
        uint8x16_t others = vbicq_u8(vcgeq_u8(input, vdupq_n_u8(0xc0)), leads);
        uint8x16_t misplaced = veorq_u8(mal_utf8_neon_is_continuation(input), vextq_u8(none, leads, 15));
        if (vmaxvq_u8(vorrq_u8(others, misplaced)) != 0) break;
        // What 0xc2 leads is the unit itself, and 0xc3 adds 0x40 to it.
        uint8x16_t upper = vextq_u8(none, vceqq_u8(input, vdupq_n_u8(0xc3)), 15);
        uint32x4_t decoded = vreinterpretq_u32_u8(vorrq_u8(input, vandq_u8(upper, vdupq_n_u8(0x40))));
        u32 fours[4];
        vst1q_u32(fours, decoded);
        u32 lanes = mal_utf8_neon_lanes(leads);
        for (usize four = 0; four < 4; four++, lanes >>= 8) {
            u32 stay;
            memcpy(&stay, mal_utf8_bytes_without_leads[lanes & 15], sizeof(stay));
            uint8x8_t kept = vtbl1_u8(vcreate_u8(fours[four]), vcreate_u8(stay));
            u32 kept_units = vget_lane_u32(vreinterpret_u32_u8(kept), 0);
            memcpy(units + o, &kept_units, sizeof(kept_units));
            o += 4 - mal_utf8_count_of_four(lanes & 15);
        }
#else
        __m128i input = _mm_loadu_si128((const __m128i *) (bytes + read));
        u32 high = (u32) _mm_movemask_epi8(input);
        if (high == 0) {
            _mm_storeu_si128((__m128i *) (units + o), input);
            read += 16;
            o += 16;
            continue;
        }
        u32 lanes = (u32) _mm_movemask_epi8(_mm_cmpeq_epi8(
            _mm_and_si128(input, _mm_set1_epi8((i8) 0xfe)), _mm_set1_epi8((i8) 0xc2)));
        u32 trails = (u32) _mm_movemask_epi8(_mm_cmplt_epi8(input, _mm_set1_epi8((i8) 0xc0)));
        if (trails != (high ^ lanes) || trails != (lanes << 1 & 0xffff)) break;
        // What 0xc2 leads is the unit itself, and 0xc3 adds 0x40 to it.
        __m128i upper = _mm_slli_si128(_mm_cmpeq_epi8(input, _mm_set1_epi8((i8) 0xc3)), 1);
        __m128i decoded = _mm_or_si128(input, _mm_and_si128(upper, _mm_set1_epi8(0x40)));
        for (usize four = 0; four < 4; four++, lanes >>= 4) {
            i32 stay;
            memcpy(&stay, mal_utf8_bytes_without_leads[lanes & 15], sizeof(stay));
            i32 kept = _mm_cvtsi128_si32(_mm_shuffle_epi8(decoded, _mm_cvtsi32_si128(stay)));
            memcpy(units + o, &kept, sizeof(kept));
            o += 4 - mal_utf8_count_of_four(lanes & 15);
            decoded = _mm_srli_si128(decoded, 4);
        }
#endif
        // The next block starts with a lead that is the last byte of this one.
        read += 16 - (bytes[read + 15] >= 0xc0);
    }
    *written = o;
    return read;
}
#endif

static usize mal_utf8_encode_latin1(
    const u8 *units, usize length, byte *output, usize capacity, usize *read_out
) {
    usize available = length < capacity ? length : capacity;
    usize read = mal_utf8_ascii_run_end(units, 0, available);
    usize written = read;
    if (output != nullptr && read > 0) mal_text_buffer_copy_bytes(output, units, read);
#if MAL_UTF8_NEON || MAL_UTF8_SSE2
    if (output != nullptr && length - read >= 16 && mal_utf8_has_shuffles())
        read = mal_utf8_encode_latin1_blocks(units, length, read, output, capacity, &written);
#endif
    while (read < length && written < capacity) {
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

// Never inlined: its loops are large and every caller has several uses of them.
[[gnu::noinline]] static u64 mal_utf8_measure_segment(MalStringSegment segment) {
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
#if MAL_UTF8_NEON || MAL_UTF8_SSE2
    if (len - i >= 16 && mal_utf8_has_shuffles())
        i = mal_utf8_decode_latin1_blocks(bytes, len, i, units, capacity, written);
#endif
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
            units[o++] = (u8) ((lead << 6) | (bytes[i + 1] & 0x3f));
            i += 2;
        } else {
            break;
        }
    }
    *written = o;
    return i;
}

#if MAL_UTF8_NEON || MAL_UTF8_SSE2
/**
 * Decodes blocks of sixteen bytes, each from the start of a sequence, until one has a
 * malformed sequence or one of four bytes among others. Gives the bytes read.
 */
MAL_UTF8_SHUFFLES static usize mal_utf8_decode_utf16_blocks(
    const u8 *bytes, usize len, usize read, c16 *units, usize capacity, usize *written
) {
    usize o = *written;
    while (len - read >= 16 && capacity - o >= 16) {
#if MAL_UTF8_NEON
        if ((bytes[read] & 0xf0) == 0xe0 && len - read >= 48 &&
            mal_utf8_decode_bmp_block(bytes + read, units + o)) {
            read += 48;
            o += 16;
            continue;
        }
        const uint8x16_t none = vdupq_n_u8(0);
        uint8x16_t input = vld1q_u8(bytes + read);
        if (vmaxvq_u8(input) < 0x80) {
            vst1q_u8((u8 *) (units + o), vzip1q_u8(input, none));
            vst1q_u8((u8 *) (units + o + 8), vzip2q_u8(input, none));
            read += 16;
            o += 16;
            continue;
        }
        uint8x16_t before = vextq_u8(none, input, 15);
        uint8x16_t before_that = vextq_u8(none, input, 14);
        uint8x16_t trails = mal_utf8_neon_is_continuation(input);
        uint8x16_t ends_three = vcgeq_u8(before_that, vdupq_n_u8(0xe0));
        uint8x16_t in_three = vcgeq_u8(before, vdupq_n_u8(0xe0));
        uint8x16_t wrong = veorq_u8(trails, vorrq_u8(ends_three, vcgeq_u8(before, vdupq_n_u8(0xc0))));
        wrong = vorrq_u8(wrong, vcgeq_u8(input, vdupq_n_u8(0xf0)));
        wrong = vorrq_u8(wrong, vceqq_u8(vandq_u8(input, vdupq_n_u8(0xfe)), vdupq_n_u8(0xc0)));
        // Overlong sequences and surrogates: what follows 0xe0 starts at 0xa0, after 0xed it ends there.
        uint8x16_t from_a0 = vcgeq_u8(input, vdupq_n_u8(0xa0));
        wrong = vorrq_u8(wrong, vbicq_u8(vceqq_u8(before, vdupq_n_u8(0xe0)), from_a0));
        wrong = vorrq_u8(wrong, vandq_u8(vceqq_u8(before, vdupq_n_u8(0xed)), from_a0));
        if (vmaxvq_u8(wrong) != 0) {
            if ((bytes[read] & 0xf8) != 0xf0 || len - read < 64 || capacity - o < 32 ||
                !mal_utf8_decode_pair_block(bytes + read, units + o)) break;
            read += 64;
            o += 32;
            continue;
        }
        // The unit of a sequence takes the place of its last byte.
        uint8x16_t low = vbslq_u8(trails, vsliq_n_u8(input, before, 6), input);
        uint8x16_t high = vandq_u8(vshrq_n_u8(before, 2), vbslq_u8(ends_three, vdupq_n_u8(0xf), vdupq_n_u8(7)));
        high = vandq_u8(trails, vorrq_u8(high, vandq_u8(ends_three, vshlq_n_u8(before_that, 4))));
        u32 lanes = mal_utf8_neon_lanes(vorrq_u8(in_three, vcgeq_u8(input, vdupq_n_u8(0xc0))));
        uint8x16x2_t decoded = vzipq_u8(low, high);
#else
        if ((bytes[read] & 0xf0) == 0xe0 && (bytes[read + 3] & 0xf0) == 0xe0 &&
            mal_utf8_sse2_decode_three(bytes + read, units + o)) {
            read += 12;
            o += 4;
            continue;
        }
        const __m128i none = _mm_setzero_si128();
        __m128i input = _mm_loadu_si128((const __m128i *) (bytes + read));
        if (_mm_movemask_epi8(input) == 0) {
            _mm_storeu_si128((__m128i *) (units + o), _mm_unpacklo_epi8(input, none));
            _mm_storeu_si128((__m128i *) (units + o + 8), _mm_unpackhi_epi8(input, none));
            read += 16;
            o += 16;
            continue;
        }
#define BYTES(value) _mm_set1_epi8((i8) (value))
#define FROM(lanes, value) _mm_cmpeq_epi8(_mm_max_epu8(lanes, BYTES(value)), lanes)
        __m128i before = _mm_slli_si128(input, 1);
        __m128i before_that = _mm_slli_si128(input, 2);
        __m128i trails = _mm_cmplt_epi8(input, BYTES(0xc0));
        __m128i ends_three = FROM(before_that, 0xe0);
        __m128i in_three = FROM(before, 0xe0);
        __m128i wrong = _mm_xor_si128(trails, _mm_or_si128(ends_three, FROM(before, 0xc0)));
        wrong = _mm_or_si128(wrong, FROM(input, 0xf0));
        wrong = _mm_or_si128(wrong, _mm_cmpeq_epi8(_mm_and_si128(input, BYTES(0xfe)), BYTES(0xc0)));
        // Overlong sequences and surrogates: what follows 0xe0 starts at 0xa0, after 0xed it ends there.
        __m128i from_a0 = FROM(input, 0xa0);
        wrong = _mm_or_si128(wrong, _mm_andnot_si128(from_a0, _mm_cmpeq_epi8(before, BYTES(0xe0))));
        wrong = _mm_or_si128(wrong, _mm_and_si128(from_a0, _mm_cmpeq_epi8(before, BYTES(0xed))));
        if (_mm_movemask_epi8(wrong) != 0) {
            if (!mal_utf8_sse2_decode_four(bytes + read, units + o)) break;
            read += 16;
            o += 8;
            continue;
        }
        // The unit of a sequence takes the place of its last byte.
        __m128i low = _mm_or_si128(_mm_and_si128(input, BYTES(0x3f)),
            _mm_and_si128(_mm_slli_epi16(before, 6), BYTES(0xc0)));
        low = _mm_or_si128(_mm_and_si128(trails, low), _mm_andnot_si128(trails, input));
        __m128i high = _mm_and_si128(_mm_srli_epi16(before, 2),
            _mm_or_si128(BYTES(7), _mm_and_si128(ends_three, BYTES(0xf))));
        high = _mm_or_si128(high,
            _mm_and_si128(ends_three, _mm_and_si128(_mm_slli_epi16(before_that, 4), BYTES(0xf0))));
        high = _mm_and_si128(trails, high);
        u32 lanes = (u32) _mm_movemask_epi8(_mm_or_si128(in_three, FROM(input, 0xc0)));
#undef FROM
#undef BYTES
        __m128i decoded[2] = {_mm_unpacklo_epi8(low, high), _mm_unpackhi_epi8(low, high)};
#endif
        for (usize four = 0; four < 4; four++) {
            u32 stay;
            memcpy(&stay, mal_utf8_bytes_without_leads[lanes & 15], sizeof(stay));
#if MAL_UTF8_NEON
            uint8x8_t places = vshl_n_u8(vcreate_u8(stay), 1);
            places = vzip1_u8(places, vorr_u8(places, vdup_n_u8(1)));
            uint8x16_t half = decoded.val[four / 2];
            uint8x8_t quarter = four % 2 == 0 ? vget_low_u8(half) : vget_high_u8(half);
            vst1_u8((u8 *) (units + o), vtbl1_u8(quarter, places));
            o += 4 - mal_utf8_count_of_four(lanes & 15);
            lanes >>= 8;
#else
            __m128i places = _mm_cvtsi32_si128((i32) stay);
            places = _mm_add_epi8(places, places);
            places = _mm_unpacklo_epi8(places, _mm_or_si128(places, _mm_set1_epi8(1)));
            __m128i half = decoded[four / 2];
            __m128i quarter = four % 2 == 0 ? half : _mm_srli_si128(half, 8);
            _mm_storel_epi64((__m128i *) (units + o), _mm_shuffle_epi8(quarter, places));
            o += 4 - mal_utf8_count_of_four(lanes & 15);
            lanes >>= 4;
#endif
        }
        // The next block starts with the sequence that this one has only the start of.
        read += bytes[read + 15] >= 0xc0 ? 15 : bytes[read + 14] >= 0xe0 ? 14 : 16;
    }
    *written = o;
    return read;
}
#endif

/**
 * Decodes well-formed sequences that end at or before `stop`, and if that isn't the end of
 * the text, at most one of four bytes. Gives the bytes read.
 */
static usize mal_utf8_decode_utf16_sequences(
    const u8 *bytes, usize len, usize i, usize stop, c16 *units, usize capacity, usize *written
) {
    usize o = *written;
    bool partly = stop < len;
    if (stop - i > capacity - o) stop = i + (capacity - o);
    while (i < stop) {
        u8 lead = bytes[i];
        if (lead < 0x80) {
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
        } else if (lead >= 0xc2 && lead <= 0xdf) {
            if (stop - i < 2 || !mal_utf8_is_continuation(bytes[i + 1])) break;
            units[o++] = (c16) (((lead & 0x1fu) << 6) | (bytes[i + 1] & 0x3fu));
            i += 2;
        } else if (lead >= 0xe0 && lead <= 0xef) {
            if (stop - i < 3 || !mal_utf8_is_continuation(bytes[i + 1]) ||
                !mal_utf8_is_continuation(bytes[i + 2])) break;
            u32 cp = ((lead & 0x0fu) << 12) | ((bytes[i + 1] & 0x3fu) << 6) | (bytes[i + 2] & 0x3fu);
            if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) break;
            units[o++] = (c16) cp;
            i += 3;
        } else if (lead >= 0xf0 && lead <= 0xf4) {
            if (stop - i < 4 || !mal_utf8_is_continuation(bytes[i + 1]) ||
                !mal_utf8_is_continuation(bytes[i + 2]) || !mal_utf8_is_continuation(bytes[i + 3])) break;
            u32 cp = ((lead & 0x07u) << 18) | ((bytes[i + 1] & 0x3fu) << 12) |
                ((bytes[i + 2] & 0x3fu) << 6) | (bytes[i + 3] & 0x3fu);
            if (cp < 0x10000 || cp > 0x10ffff) break;
            mal_utf16_emit_pair(cp, units + o);
            o += 2;
            i += 4;
            if (partly) break;
        } else {
            break;
        }
    }
    *written = o;
    return i;
}

// Keep the wide decoder's block state out of the short-string admission path.
__attribute__((noinline))
static usize mal_utf8_decode_utf16_run(
    const u8 *bytes, usize len, usize i, c16 *units, usize capacity, usize *written,
    bool *had_error
) {
    usize o = *written;
    while (i < len && o < capacity) {
        usize stop = len;
#if MAL_UTF8_NEON || MAL_UTF8_SSE2
        if (len - i >= 16 && capacity - o >= 16 && mal_utf8_has_shuffles()) {
            i = mal_utf8_decode_utf16_blocks(bytes, len, i, units, capacity, &o);
            // What stopped the blocks is within sixteen bytes, and they go on after it.
            if (len - i > 16) stop = i + 16;
        }
#endif
        i = mal_utf8_decode_utf16_sequences(bytes, len, i, stop, units, capacity, &o);
        if (i >= stop || o == capacity) continue;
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
