#pragma once

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct { const char *data; size_t len; } MalUrlPatternString;
enum MalUrlPatternField {
    MAL_PATTERN_BASE_URL, MAL_PATTERN_HASH, MAL_PATTERN_HOSTNAME, MAL_PATTERN_PASSWORD,
    MAL_PATTERN_PATHNAME, MAL_PATTERN_PORT, MAL_PATTERN_PROTOCOL, MAL_PATTERN_SEARCH,
    MAL_PATTERN_USERNAME, MAL_PATTERN_FIELDS
};

/* Null data marks an absent dictionary member. Strings are UTF-8 USVStrings. */
typedef struct {
    MalUrlPatternString string;
    MalUrlPatternString fields[MAL_PATTERN_FIELDS];
    MalUrlPatternString base;
} MalUrlPatternInput;

void *mal_url_pattern_compile(const MalUrlPatternInput *input, bool ignore_case);
void mal_url_pattern_free(void *pattern);
MalUrlPatternString mal_url_pattern_component(void *pattern, int field);
bool mal_url_pattern_has_groups(void *pattern);
/* -1 means TypeError, 0 mismatch, 1 match. When requested, the result owns its
 * component strings until freed. The caller retains the pattern while reading. */
int mal_url_pattern_match(void *pattern, const MalUrlPatternInput *input, void **result);
void mal_url_pattern_result_free(void *result);
MalUrlPatternString mal_url_pattern_result_component(void *result, int field);
size_t mal_url_pattern_group_count(void *pattern, int field);
MalUrlPatternString mal_url_pattern_group(void *pattern, void *result, int field,
    size_t index, MalUrlPatternString *value);

#ifdef __cplusplus
}
#endif
