#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define MAL_SIMDUTF_MIN_LENGTH 128

#ifdef __cplusplus
extern "C" {
#endif

bool mal_simdutf_validate(const char *input, size_t length);
size_t mal_simdutf_base64_encode(const char *input, size_t length, bool url, bool padding, char *output);

/* On success capacity is replaced with the bytes written. A short destination
 * or an unsupported tail falls back to the Buffer decoder. */
bool mal_simdutf_base64_decode(const uint8_t *input, size_t length, char *output, size_t *capacity);
bool mal_simdutf_base64_decode16(const uint16_t *input, size_t length, char *output, size_t *capacity);

#ifdef __cplusplus
}
#endif
