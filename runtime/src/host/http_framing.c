#include "http_framing.h"

#include <stdio.h>
#include <stdlib.h>
#include <time.h>

/* An IMF-fixdate (RFC 9110 section 5.6.7), as Date.prototype.toUTCString prints it. */
static void http_date_refresh(MalHttpDate *cache) {
    struct timespec now;
    clock_gettime(CLOCK_REALTIME, &now);
    if (cache->length != 0 && (i64) now.tv_sec == cache->second) return;
    static const char days[7][4] = {"Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"};
    static const char months[12][4] = {
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"};
    time_t seconds = now.tv_sec;
    struct tm parts;
    gmtime_r(&seconds, &parts);
    int length = snprintf(cache->text, sizeof cache->text, "%s, %02d %s %04d %02d:%02d:%02d GMT",
        days[parts.tm_wday], parts.tm_mday, months[parts.tm_mon], parts.tm_year + 1900,
        parts.tm_hour, parts.tm_min, parts.tm_sec);
    cache->length = length < 0 ? 0 : (usize) length < sizeof cache->text ? (usize) length : sizeof cache->text - 1;
    cache->second = (i64) now.tv_sec;
}

void mal_http_frame_date(byte *out, usize *length, MalHttpDate *cache) {
    http_date_refresh(cache);
    mal_http_frame_text(out, length, "Date: ");
    mal_http_frame_append(out, length, cache->text, cache->length);
    mal_http_frame_text(out, length, "\r\n");
}

static void frame_decimal(byte *out, usize *length, u64 value) {
    byte digits[20];
    usize start = sizeof digits;
    do {
        digits[--start] = (byte) ('0' + value % 10);
        value /= 10;
    } while (value != 0);
    mal_http_frame_append(out, length, digits + start, sizeof digits - start);
}

void mal_http_frame_connection(byte *out, usize *length, bool keep_alive, u32 keep_alive_timeout_ms) {
    if (!keep_alive) {
        mal_http_frame_text(out, length, "Connection: close\r\n");
        return;
    }
    mal_http_frame_text(out, length, "Connection: keep-alive\r\n");
    if (keep_alive_timeout_ms != 0) {
        mal_http_frame_text(out, length, "Keep-Alive: timeout=");
        frame_decimal(out, length, keep_alive_timeout_ms / 1000);
        mal_http_frame_text(out, length, "\r\n");
    }
}

void mal_http_frame_content_length(byte *out, usize *length, u64 content_length) {
    mal_http_frame_text(out, length, "Content-Length: ");
    frame_decimal(out, length, content_length);
    mal_http_frame_text(out, length, "\r\n");
}

__attribute__((cold)) byte *mal_http_frame_trailers(const byte *bytes, usize length, usize chunk, bool chunk_end,
    const byte *trailers, usize trailers_length, usize *out_length) {
    usize frame = MAL_HTTP_CHUNK_PREFIX_MAX + MAL_HTTP_CHUNK_SUFFIX_MAX;
    if (length > SIZE_MAX - frame || trailers_length > SIZE_MAX - frame - length) return nullptr;
    byte *out = malloc(frame + length + trailers_length);
    if (out == nullptr) return nullptr;
    usize offset = chunk > 0 ? mal_http_frame_chunk_prefix(out, chunk) : 0;
    if (length > 0) mal_http_frame_append(out, &offset, bytes, length);
    if (chunk_end) mal_http_frame_text(out, &offset, "\r\n");
    mal_http_frame_text(out, &offset, "0\r\n");
    if (trailers_length > 0) mal_http_frame_append(out, &offset, trailers, trailers_length);
    mal_http_frame_text(out, &offset, "\r\n");
    *out_length = offset;
    return out;
}
