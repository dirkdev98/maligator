#pragma once

#include "./defaults.h"

#include <string.h>

/*
 * The fields, chunks and trailers HTTP/1 itself adds around an application's bytes. Every
 * writer of a message frames it here: the server, the client, and a ServerResponse that
 * writes to a stream. What runs for every chunk is inline.
 */

/* Holds the longest set of fields: Date, Connection, Keep-Alive and a 20-digit length. */
#define MAL_HTTP_FRAME_FIELDS_MAX 192
/* A chunk size in hexadecimal and its CRLF. */
#define MAL_HTTP_CHUNK_PREFIX_MAX 18
/* The end of a chunk and the last chunk, without trailers. */
#define MAL_HTTP_CHUNK_SUFFIX_MAX 7

static inline void mal_http_frame_append(byte *out, usize *length, const void *bytes, usize count) {
    memcpy(out + *length, bytes, count);
    *length += count;
}

static inline void mal_http_frame_text(byte *out, usize *length, const char *text) {
    mal_http_frame_append(out, length, text, strlen(text));
}

/* The status line up to its reason, for a status of three digits: MAL_HTTP_FRAME_STATUS bytes. */
#define MAL_HTTP_FRAME_STATUS 13
static inline void mal_http_frame_status(byte *out, usize *length, int status) {
    mal_http_frame_append(out, length, "HTTP/1.1 000 ", MAL_HTTP_FRAME_STATUS);
    out[*length - 4] = (byte) ('0' + status / 100);
    out[*length - 3] = (byte) ('0' + status / 10 % 10);
    out[*length - 2] = (byte) ('0' + status % 10);
}

/* A zero `keep_alive_timeout_ms` leaves out the Keep-Alive field. */
void mal_http_frame_connection(byte *out, usize *length, bool keep_alive, u32 keep_alive_timeout_ms);
void mal_http_frame_content_length(byte *out, usize *length, u64 content_length);

static inline void mal_http_frame_chunked(byte *out, usize *length) {
    mal_http_frame_text(out, length, "Transfer-Encoding: chunked\r\n");
}

/* Opens a chunk of `chunk` bytes, which is not empty: an empty one would end the body.
 * Returns the bytes written, at most MAL_HTTP_CHUNK_PREFIX_MAX. */
static inline usize mal_http_frame_chunk_prefix(byte *out, usize chunk) {
    int shift = 60;
    while (shift > 0 && ((u64) chunk >> shift) == 0) shift -= 4;
    usize length = 0;
    for (; shift >= 0; shift -= 4) out[length++] = (byte) "0123456789abcdef"[(u64) chunk >> shift & 15];
    out[length++] = '\r';
    out[length++] = '\n';
    return length;
}

/* Closes a chunk with `chunk_end` and a body without trailers with `body_end`. Returns the
 * bytes written, at most MAL_HTTP_CHUNK_SUFFIX_MAX. */
static inline usize mal_http_frame_chunk_suffix(byte *out, bool chunk_end, bool body_end) {
    usize length = 0;
    if (chunk_end) mal_http_frame_append(out, &length, "\r\n", 2);
    if (body_end) mal_http_frame_append(out, &length, "0\r\n\r\n", 5);
    return length;
}

/* The last bytes of a chunked body with trailers, in one allocation: `bytes`, framed as
 * mal_http_frame_chunk_prefix and mal_http_frame_chunk_suffix would, and the last chunk with
 * the lines of `trailers`, each ended by CRLF. Null when memory runs out. */
byte *mal_http_frame_trailers(const byte *bytes, usize length, usize chunk, bool chunk_end,
    const byte *trailers, usize trailers_length, usize *out_length);

/* The current time as Node's Date header prints it, formatted at most once a second. */
typedef struct MalHttpDate {
    i64 second;
    usize length;
    char text[32];
} MalHttpDate;

void mal_http_frame_date(byte *out, usize *length, MalHttpDate *cache);
