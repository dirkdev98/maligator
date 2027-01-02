#pragma once

#include <string.h>

#include "./defaults.h"

typedef struct MalHeap MalHeap;
typedef struct MalString MalString;

/* UTF-8 conversion uses WHATWG replacement semantics for malformed input and
 * unpaired UTF-16 surrogates. Returned buffers are malloc'd and caller-owned. */

/** UTF-16 code units -> UTF-8 bytes. Sets *out_len; returns a malloc'd buffer. */
byte *mal_utf8_encode(const c16 *units, usize len, usize *out_len);

/** Exact output byte count for the same replacement-mode UTF-8 encoding. */
usize mal_utf8_encoded_length(const c16 *units, usize len);

/** Encode complete scalars into a bounded destination without splitting one. */
void mal_utf8_encode_into(
    const c16 *units, usize len, byte *output, usize capacity,
    usize *read_out, usize *written_out);

/** UTF-8 bytes -> UTF-16 code units. Sets *out_count; returns a malloc'd buffer. */
c16 *mal_utf8_decode(const byte *bytes, usize len, usize *out_count);

/** Decode with replacement while reporting whether malformed input was seen. */
c16 *mal_utf8_decode_report(
    const byte *bytes, usize len, usize *out_count, bool *had_error);

/** Validate UTF-8 scalar sequences without allocating decoded output. */
bool mal_utf8_is_valid(const byte *bytes, usize len);

/**
 * Encode a complete engine string. A terminator that `out_len` doesn't count follows
 * the bytes. A string that holds U+0000 has one earlier too, so C string functions
 * read it only up to there.
 */
byte *mal_string_to_utf8(const MalString *string, usize *out_len);

/** Encode engine-string segments without flattening, preserving scalar boundaries. */
void mal_string_utf8_encode_into(
    const MalString *string, byte *output, usize capacity,
    usize *read_out, usize *written_out);

/** Exact UTF-8 byte count for a complete engine string without flattening. */
usize mal_string_utf8_length(const MalString *string);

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

typedef enum MalUtf8DecodeStatus : u8 {
    MAL_UTF8_DECODE_OK,
    MAL_UTF8_DECODE_LENGTH_OVERFLOW,
    MAL_UTF8_DECODE_ALLOCATION_FAILURE,
} MalUtf8DecodeStatus;

/** Decode directly into compact storage. The limit counts decoded UTF-16 units,
 * including replacements; status and had_error may be null. */
MalString *mal_string_from_utf8_report(
    MalHeap *heap, const byte *bytes, usize len,
    bool *had_error, MalUtf8DecodeStatus *status);

/** Decode a saved incomplete scalar followed by a borrowed chunk. Caller
 * splits off any incomplete suffix before passing the bytes to emit. */
MalString *mal_string_from_utf8_with_pending(
    MalHeap *heap, const byte *pending, usize pending_len, const byte *bytes, usize len,
    bool strip_bom, bool *had_error, MalUtf8DecodeStatus *status);

/** Decode UTF-8 with replacement directly into a new engine string. */
MalString *mal_string_from_utf8(MalHeap *heap, const byte *bytes, usize len);

typedef enum MalUtf8CStringResult : u8 {
    MAL_UTF8_C_STRING_OK,
    MAL_UTF8_C_STRING_EMBEDDED_NUL,
    MAL_UTF8_C_STRING_ALLOCATION_FAILED,
} MalUtf8CStringResult;

/* Encode to a malloc'd, NUL-terminated C string. Embedded U+0000 is rejected,
 * never truncated. On failure *out is nullptr and *out_len is zero. */
MalUtf8CStringResult mal_string_to_utf8_c_string(
    const MalString *string, char **out, usize *out_len);
