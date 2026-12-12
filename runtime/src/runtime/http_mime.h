#pragma once

#include "map_object.h"
#include "text_buffer.h"

typedef struct MalVm MalVm;

enum {
    MAL_HTTP_MIME_TYPE,
    MAL_HTTP_MIME_SUBTYPE,
    MAL_HTTP_MIME_PARAMETERS,
    MAL_HTTP_MIME_FIELD_COUNT,
};

/* The caller roots the input code units and the output fields during parsing. */
bool mal_http_mime_parse(MalVm *vm, const c16 *units, usize length,
    MalValue *fields, MalObject *parameters_proto, const char **invalid_part, i64 *invalid_index);
MalValue mal_http_mime_serialize(MalVm *vm, const MalValue *fields);

bool mal_http_mime_token(c16 unit);
bool mal_http_mime_quoted(c16 unit);
i64 mal_http_mime_invalid(const c16 *units, usize start, usize end, bool (*valid)(c16));
MalValue mal_http_mime_lower(MalVm *vm, const c16 *units, usize start, usize end);
void mal_http_mime_append_params(MalTextBuffer *out, MalMapObject *map);
MalValue mal_http_mime_finish(MalVm *vm, MalTextBuffer *buffer);
