// Portions derived from Node.js lib/internal/mime.js (MIT); see THIRD_PARTY_NOTICES.md.
#include "http_mime.h"

#include "ascii.h"
#include "gc.h"
#include "intrinsics.h"
#include "vm_ops.h"

bool mal_http_mime_token(c16 unit) {
    if ((unit >= 'a' && unit <= 'z') || (unit >= 'A' && unit <= 'Z') || (unit >= '0' && unit <= '9')) {
        return true;
    }
    return unit != 0 && unit < 0x80 && strchr("!#$%&'*+-.^_`|~", (int) unit) != nullptr;
}

bool mal_http_mime_quoted(c16 unit) {
    return unit == '\t' || (unit >= 0x20 && unit <= 0x7e) || (unit >= 0x80 && unit <= 0xff);
}

static bool mime_space(c16 unit) {
    return unit == '\r' || unit == '\n' || unit == '\t' || unit == ' ';
}

// Offset of the first unit in [start, end) failing `valid`, relative to start, or -1.
i64 mal_http_mime_invalid(const c16 *units, usize start, usize end, bool (*valid)(c16)) {
    for (usize i = start; i < end; i++) {
        if (!valid(units[i])) return (i64) (i - start);
    }
    return -1;
}

static usize mime_trailing_space(const c16 *units, usize start, usize end) {
    while (end > start && mime_space(units[end - 1])) end--;
    return end;
}

static usize mime_find(const c16 *units, usize start, usize end, c16 unit) {
    while (start < end && units[start] != unit) start++;
    return start;
}

MalValue mal_http_mime_lower(MalVm *vm, const c16 *units, usize start, usize end) {
    MalTextBuffer buffer = {0};
    for (usize i = start; i < end; i++) {
        c16 unit = units[i];
        mal_text_buffer_push(&buffer, mal_ascii_to_lower(unit));
    }
    return mal_value_from_string(mal_text_buffer_finish(&vm->heap, &buffer));
}

// Keep the first occurrence of each valid parameter in serialization order.
static void mime_parse_params(MalVm *vm, MalMapObject *map, const c16 *units, usize start, usize end) {
    MalValue roots[] = {mal_value_from_object((MalObject *) map), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    usize position = start;
    MalTextBuffer value = {0};
    while (position < end) {
        while (position < end && mime_space(units[position])) position++;
        usize name_end = position;
        while (name_end < end && units[name_end] != ';' && units[name_end] != '=') name_end++;
        usize name_start = position;
        position = name_end;
        if (position < end) {
            c16 unit = units[position++];
            if (unit == ';') continue;
        }
        if (position >= end) break;
        mal_text_buffer_truncate(&value, 0);
        bool value_valid = true;
        if (units[position] == '"') {
            position++;
            while (position < end && units[position] != '"') {
                c16 unit = units[position++];
                if (unit == '\\' && position < end) unit = units[position++];
                value_valid = value_valid && mal_http_mime_quoted(unit);
                mal_text_buffer_push(&value, unit);
            }
            position = mime_find(units, position, end, ';');
        } else {
            usize value_end = mime_find(units, position, end, ';');
            usize trimmed = mime_trailing_space(units, position, value_end);
            usize value_start = position;
            position = value_end;
            if (trimmed == value_start) continue;
            value_valid = mal_http_mime_invalid(units, value_start, trimmed, mal_http_mime_quoted) == -1;
            mal_text_buffer_append_units(&value, units + value_start, trimmed - value_start);
        }
        if (value.status != MAL_TEXT_BUFFER_OK) {
            mal_vm_throw_allocation_error(vm);
            break;
        }
        if (name_end > name_start && value_valid && mal_http_mime_invalid(units, name_start, name_end, mal_http_mime_token) == -1) {
            roots[1] = mal_http_mime_lower(vm, units, name_start, name_end);
            if (!mal_map_object_has(map, roots[1])) {
                roots[2] = mal_value_from_string(mal_text_buffer_copy(&vm->heap, &value));
                mal_map_object_set(map, roots[1], roots[2]);
            }
        }
        position++;
    }
    mal_text_buffer_dispose(&value);
    mal_gc_unroot(&root);
}

static void mime_append_value(MalTextBuffer *out, MalString *value) {
    const c16 *units = mal_string_code_units(value);
    usize length = mal_string_length(value);
    if (length == 0) {
        mal_text_buffer_append_ascii(out, (const byte *) "\"\"");
        return;
    }
    if (mal_http_mime_invalid(units, 0, length, mal_http_mime_token) == -1) {
        mal_text_buffer_append_units(out, units, length);
        return;
    }
    mal_text_buffer_push(out, '"');
    for (usize i = 0; i < length; i++) {
        if (units[i] == '"' || units[i] == '\\') mal_text_buffer_push(out, '\\');
        mal_text_buffer_push(out, units[i]);
    }
    mal_text_buffer_push(out, '"');
}

void mal_http_mime_append_params(MalTextBuffer *out, MalMapObject *map) {
    MalMapIter iter;
    mal_map_iter_init(&iter, map->entries);
    MalValue key;
    MalValue value;
    bool first = true;
    while (mal_map_iter_next(&iter, &key, &value)) {
        if (!first) mal_text_buffer_push(out, ';');
        first = false;
        MalString *name = mal_value_to_string(key);
        mal_text_buffer_append_units(out, mal_string_code_units(name), mal_string_length(name));
        mal_text_buffer_push(out, '=');
        mime_append_value(out, mal_value_to_string(value));
    }
}

MalValue mal_http_mime_finish(MalVm *vm, MalTextBuffer *buffer) {
    if (buffer->status != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(buffer);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(mal_text_buffer_finish(&vm->heap, buffer));
}

bool mal_http_mime_parse(MalVm *vm, const c16 *units, usize length,
    MalValue *fields, MalObject *parameters_proto, const char **invalid_part, i64 *invalid_index) {
    usize start = 0;
    while (start < length && mime_space(units[start])) start++;
    length = mime_trailing_space(units, start, length);
    usize type_end = mime_find(units, start, length, '/');
    *invalid_index = mal_http_mime_invalid(units, start, type_end, mal_http_mime_token);
    if (type_end == start || *invalid_index != -1 || type_end == length) {
        *invalid_part = "type";
        return false;
    }
    usize subtype_start = type_end + 1;
    usize params_start = mime_find(units, subtype_start, length, ';');
    usize subtype_end = mime_trailing_space(units, subtype_start, params_start);
    *invalid_index = mal_http_mime_invalid(units, subtype_start, subtype_end, mal_http_mime_token);
    if (subtype_end == subtype_start || *invalid_index != -1) {
        *invalid_part = "subtype";
        return false;
    }
    fields[MAL_HTTP_MIME_TYPE] = mal_http_mime_lower(vm, units, start, type_end);
    fields[MAL_HTTP_MIME_SUBTYPE] = mal_http_mime_lower(vm, units, subtype_start, subtype_end);
    MalMapObject *map = mal_map_object_new(&vm->heap, parameters_proto);
    fields[MAL_HTTP_MIME_PARAMETERS] = mal_value_from_object((MalObject *) map);
    if (params_start < length) mime_parse_params(vm, map, units, params_start + 1, length);
    return vm->completion.kind == MAL_COMPLETION_NORMAL;
}

MalValue mal_http_mime_serialize(MalVm *vm, const MalValue *fields) {
    MalTextBuffer output = {0};
    mal_text_buffer_append_string(&output, mal_value_to_string(fields[MAL_HTTP_MIME_TYPE]));
    mal_text_buffer_push(&output, '/');
    mal_text_buffer_append_string(&output, mal_value_to_string(fields[MAL_HTTP_MIME_SUBTYPE]));
    MalMapObject *map = (MalMapObject *) mal_value_to_object(fields[MAL_HTTP_MIME_PARAMETERS]);
    if (mal_map_object_size(map) > 0) {
        mal_text_buffer_push(&output, ';');
        mal_http_mime_append_params(&output, map);
    }
    return mal_http_mime_finish(vm, &output);
}
