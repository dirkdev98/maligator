// Portions derived from Node.js lib/url.js, lib/internal/querystring.js (MIT); see THIRD_PARTY_NOTICES.md.
#include "node_url.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "ascii.h"
#include "builtin_uri.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "mal_url.h"
#include "node_module.h"
#include "node_querystring.h"
#include "object.h"
#include "object_ops.h"
#include "text_buffer.h"
#include "utf8.h"
#include "vm_ops.h"
#include "web_surface.h"

#define URL_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)
#define URL_METHOD (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE)

typedef MalTextBuffer UrlBuffer;

static void url_buffer_append(UrlBuffer *buffer, const c16 *units, usize length) {
    mal_text_buffer_append_units(buffer, units, length);
}

static void url_buffer_char(UrlBuffer *buffer, c16 unit) {
    mal_text_buffer_push(buffer, unit);
}

static MalValue url_slice(MalVm *vm, MalString *source, usize start, usize end) {
    return mal_value_from_string(mal_string_new_slice(
        &vm->heap, source, start, end - start));
}

static void url_set(MalVm *vm, MalValue object, const char *name, MalValue value) {
    mal_intrinsic_define_data(vm, mal_value_to_object(object),
                              (const byte *) name, value, URL_VISIBLE);
}

typedef enum UrlField {
    URL_FIELD_PROTOCOL,
    URL_FIELD_SLASHES,
    URL_FIELD_AUTH,
    URL_FIELD_HOST,
    URL_FIELD_PORT,
    URL_FIELD_HOSTNAME,
    URL_FIELD_HASH,
    URL_FIELD_SEARCH,
    URL_FIELD_QUERY,
    URL_FIELD_PATHNAME,
    URL_FIELD_PATH,
    URL_FIELD_HREF,
} UrlField;

static const char *const url_field_names[] = {
    [URL_FIELD_PROTOCOL] = "protocol",
    [URL_FIELD_SLASHES] = "slashes",
    [URL_FIELD_AUTH] = "auth",
    [URL_FIELD_HOST] = "host",
    [URL_FIELD_PORT] = "port",
    [URL_FIELD_HOSTNAME] = "hostname",
    [URL_FIELD_HASH] = "hash",
    [URL_FIELD_SEARCH] = "search",
    [URL_FIELD_QUERY] = "query",
    [URL_FIELD_PATHNAME] = "pathname",
    [URL_FIELD_PATH] = "path",
    [URL_FIELD_HREF] = "href",
};

static_assert(countof(url_field_names) <= MAL_SHAPE_MAX_INLINE_SLOTS,
              "Legacy URL fields exceed inline shape capacity");

static void url_initialize(MalVm *vm, MalValue object) {
    for (usize i = 0; i < countof(url_field_names); i++) {
        url_set(vm, object, url_field_names[i], mal_value_new_null());
    }
}

static MalShape *url_instance_shape(MalVm *vm) {
    if (vm->node_url_instance_shape == nullptr) {
        MalShape *shape = mal_shape_root(&vm->heap);
        for (usize i = 0; i < countof(url_field_names); i++) {
            shape = mal_shape_add_property(
                shape, mal_intrinsic_string_key(vm, (const byte *) url_field_names[i]),
                URL_VISIBLE);
        }
        vm->node_url_instance_shape = shape;
    }
    return vm->node_url_instance_shape;
}

static MalValue url_new_instance(MalVm *vm, MalValue prototype) {
    MalValue parent = mal_value_is_object(prototype)
        ? prototype : vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE];
    MalRootSpan root;
    mal_gc_root(&root, &parent, 1);
    MalShape *shape = url_instance_shape(vm);
    MalValue values[countof(url_field_names)];
    for (usize i = 0; i < countof(values); i++) values[i] = mal_value_new_null();
    MalValue object = mal_value_from_object(mal_object_new_shaped(
        &vm->heap, mal_value_to_object(parent), shape, values, countof(values)));
    mal_gc_unroot(&root);
    return object;
}

static MalValue url_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    if (mal_value_is_undefined(new_target) && mal_value_is_object(receiver)) {
        url_initialize(vm, receiver);
        return receiver;
    }
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
        return mal_value_new_undefined();
    }
    return url_new_instance(vm, mal_value_from_object(prototype));
}

static bool url_get_string(MalVm *vm, MalValue object, const char *name, MalString **out) {
    MalValue value;
    if (!mal_vm_get_property(vm, object,
            mal_intrinsic_string_key(vm, (const byte *) name), &value)) return false;
    if (mal_value_is_null(value) || mal_value_is_undefined(value)) return true;
    if (!mal_vm_to_string(vm, value, out)) return false;
    return true;
}

static void url_append_property(
    MalVm *vm, MalValue object, const char *name, UrlBuffer *buffer) {
    MalString *string = nullptr;
    if (!url_get_string(vm, object, name, &string) || string == nullptr) return;
    url_buffer_append(buffer, mal_string_code_units(string), mal_string_length(string));
}

static MalValue url_parse(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee);

static void url_buffer_ascii(UrlBuffer *buffer, const char *ascii);

/* lib/url.js noEscapeAuth: alphanumerics and ! - . _ ~ ' ( ) * : stay literal. */
static bool url_auth_literal(c16 unit) {
    return (unit >= 'a' && unit <= 'z') || (unit >= 'A' && unit <= 'Z') || (unit >= '0' && unit <= '9')
        || unit == '!' || unit == '-' || unit == '.' || unit == '_' || unit == '~' || unit == '\''
        || unit == '(' || unit == ')' || unit == '*' || unit == ':';
}

static void url_percent_byte(UrlBuffer *buffer, u32 value) {
    static const char hex[] = "0123456789ABCDEF";
    url_buffer_char(buffer, '%');
    url_buffer_char(buffer, (c16) hex[(value >> 4) & 0xF]);
    url_buffer_char(buffer, (c16) hex[value & 0xF]);
}

/* lib/internal/querystring.js encodeStr with noEscapeAuth; false on a lone surrogate. */
static bool url_append_auth(UrlBuffer *buffer, MalString *auth) {
    const c16 *units = mal_string_code_units(auth);
    usize length = mal_string_length(auth);
    for (usize i = 0; i < length; i++) {
        u32 c = units[i];
        if (c < 0x80) {
            if (url_auth_literal((c16) c)) url_buffer_char(buffer, (c16) c);
            else url_percent_byte(buffer, c);
            continue;
        }
        if (c >= 0xD800 && c <= 0xDFFF) {
            if (c >= 0xDC00 || i + 1 >= length || units[i + 1] < 0xDC00 || units[i + 1] > 0xDFFF) return false;
            c = 0x10000 + ((c - 0xD800) << 10) + (units[++i] - 0xDC00);
        }
        if (c < 0x800) {
            url_percent_byte(buffer, 0xC0 | (c >> 6));
        } else if (c < 0x10000) {
            url_percent_byte(buffer, 0xE0 | (c >> 12));
            url_percent_byte(buffer, 0x80 | ((c >> 6) & 0x3F));
        } else {
            url_percent_byte(buffer, 0xF0 | (c >> 18));
            url_percent_byte(buffer, 0x80 | ((c >> 12) & 0x3F));
            url_percent_byte(buffer, 0x80 | ((c >> 6) & 0x3F));
        }
        url_percent_byte(buffer, 0x80 | (c & 0x3F));
    }
    return true;
}

static MalValue url_get(MalVm *vm, MalValue object, const char *name) {
    MalValue value = mal_value_new_undefined();
    if (mal_value_is_object(object)) {
        mal_vm_get_property(vm, object, mal_intrinsic_string_key(vm, (const byte *) name), &value);
    }
    return value;
}

static bool url_is(MalValue value, const char *ascii) {
    return mal_value_is_string(value) && mal_string_equals_ascii(mal_value_to_string(value), ascii);
}

static const char *const url_slashed_names[] = {"http", "http:", "https", "https:", "ftp", "ftp:", "gopher",
    "gopher:", "file", "file:", "ws", "ws:", "wss:",};

static bool url_slashed_protocol(MalValue protocol) {
    for (usize i = 0; i < countof(url_slashed_names); i++) {
        if (url_is(protocol, url_slashed_names[i])) return true;
    }
    return false;
}

static bool url_format_get_string(MalVm *vm, MalValue object, const char *name, MalValue *out) {
    if (!mal_vm_get_property(vm, object, mal_intrinsic_string_key(vm, (const byte *) name), out)) return false;
    if (!mal_value_is_truthy(*out)) {
        *out = mal_value_new_undefined();
        return true;
    }
    MalString *string;
    if (!mal_vm_to_string(vm, *out, &string)) return false;
    *out = mal_value_from_string(string);
    return true;
}

static bool url_string_starts(MalString *string, c16 first) {
    return mal_string_length(string) > 0 && mal_string_code_unit_at(string, 0) == first;
}

static void url_format_append_escaped(UrlBuffer *buffer, MalString *string, bool pathname) {
    MalStringSegment units = mal_string_flat_segment(string);
    usize start = 0;
    for (usize i = 0; i < units.length; i++) {
        c16 unit = mal_string_segment_code_unit_at(&units, i);
        if (unit == '#' || (pathname && unit == '?')) {
            mal_text_buffer_append_range(buffer, string, start, i - start);
            url_buffer_ascii(buffer, unit == '#' ? "%23" : "%3F");
            start = i + 1;
        }
    }
    mal_text_buffer_append_range(buffer, string, start, units.length - start);
}

/* Object queries are serialized before selecting search so query getters can
 * still run when an explicit search supplies the text. */
static MalValue url_format_legacy(MalVm *vm, MalValue object) {
    enum { INPUT, AUTH, PROTOCOL, PATHNAME, HASH, FIELD, QUERY, SEARCH, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    roots[INPUT] = object;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    UrlBuffer buffer = {0};
    UrlBuffer host = {0};
    MalValue result = mal_value_new_undefined();

    if (!url_format_get_string(vm, object, "auth", &roots[AUTH])) goto done;
    if (mal_value_is_string(roots[AUTH])) {
        if (!url_append_auth(&host, mal_value_to_string(roots[AUTH]))) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_URI_ERROR_PROTOTYPE, "URI malformed");
            goto done;
        }
        url_buffer_char(&host, '@');
    }
    if (!url_format_get_string(vm, object, "protocol", &roots[PROTOCOL])
        || !url_format_get_string(vm, object, "pathname", &roots[PATHNAME])
        || !url_format_get_string(vm, object, "hash", &roots[HASH])
        || !url_format_get_string(vm, object, "host", &roots[FIELD])) goto done;

    bool with_host = mal_value_is_string(roots[FIELD]);
    if (with_host) {
        mal_text_buffer_append_string(&host, mal_value_to_string(roots[FIELD]));
    } else {
        if (!url_format_get_string(vm, object, "hostname", &roots[FIELD])) goto done;
        with_host = mal_value_is_string(roots[FIELD]);
        if (with_host) {
            MalString *hostname = mal_value_to_string(roots[FIELD]);
            const c16 *units = mal_string_code_units(hostname);
            usize length = mal_string_length(hostname);
            bool bracket = false;
            if (length > 0 && !(units[0] == '[' && units[length - 1] == ']')) {
                for (usize i = 0; i < length && !bracket; i++) bracket = units[i] == ':';
            }
            if (bracket) url_buffer_char(&host, '[');
            mal_text_buffer_append_string(&host, hostname);
            if (bracket) url_buffer_char(&host, ']');
            if (!url_format_get_string(vm, object, "port", &roots[FIELD])) goto done;
            if (mal_value_is_string(roots[FIELD])) {
                url_buffer_char(&host, ':');
                mal_text_buffer_append_string(&host, mal_value_to_string(roots[FIELD]));
            }
        }
    }

    roots[FIELD] = url_get(vm, object, "query");
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (!mal_value_is_null(roots[FIELD])) {
        roots[FIELD] = url_get(vm, object, "query");
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (mal_value_is_null(roots[FIELD])
            || (mal_value_is_object(roots[FIELD]) && !mal_value_is_callable(roots[FIELD]))) {
            roots[FIELD] = url_get(vm, object, "query");
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            roots[QUERY] = mal_node_querystring_stringify(vm, roots[FIELD]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        }
    }
    if (!url_format_get_string(vm, object, "search", &roots[SEARCH])) goto done;
    if (mal_value_is_undefined(roots[SEARCH]) && mal_value_is_string(roots[QUERY])
        && mal_string_length(mal_value_to_string(roots[QUERY])) != 0) {
        roots[SEARCH] = roots[QUERY];
    }

    roots[FIELD] = url_get(vm, object, "slashes");
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    bool slashes = mal_value_is_truthy(roots[FIELD]);
    if (mal_value_is_string(roots[PROTOCOL])) {
        MalString *protocol = mal_value_to_string(roots[PROTOCOL]);
        usize length = mal_string_length(protocol);
        mal_text_buffer_append_string(&buffer, protocol);
        if (length == 0 || mal_string_code_unit_at(protocol, length - 1) != ':') {
            url_buffer_char(&buffer, ':');
        }
    }
    bool slashed_protocol = url_slashed_protocol(roots[PROTOCOL]);
    bool prefix_path = slashes || (slashed_protocol && with_host && host.length > 0);
    if (prefix_path || url_is(roots[PROTOCOL], "file") || url_is(roots[PROTOCOL], "file:")) {
        url_buffer_ascii(&buffer, "//");
    }
    if (with_host) mal_text_buffer_append_buffer(&buffer, &host);
    if (mal_value_is_string(roots[PATHNAME])) {
        MalString *pathname = mal_value_to_string(roots[PATHNAME]);
        if (prefix_path && !url_string_starts(pathname, '/')) url_buffer_char(&buffer, '/');
        url_format_append_escaped(&buffer, pathname, true);
    }
    if (mal_value_is_string(roots[SEARCH])) {
        MalString *search = mal_value_to_string(roots[SEARCH]);
        if (!url_string_starts(search, '?')) url_buffer_char(&buffer, '?');
        url_format_append_escaped(&buffer, search, false);
    }
    if (mal_value_is_string(roots[HASH])) {
        MalString *hash = mal_value_to_string(roots[HASH]);
        if (!url_string_starts(hash, '#')) url_buffer_char(&buffer, '#');
        mal_text_buffer_append_string(&buffer, hash);
    }

    if (buffer.status == MAL_TEXT_BUFFER_LENGTH_OVERFLOW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    } else if (buffer.status != MAL_TEXT_BUFFER_OK) {
        mal_vm_throw_allocation_error(vm);
    } else {
        MalString *string = mal_text_buffer_finish(&vm->heap, &buffer);
        if (string == nullptr) mal_vm_throw_allocation_error(vm);
        else result = mal_value_from_string(string);
    }

done:
    mal_text_buffer_dispose(&host);
    mal_text_buffer_dispose(&buffer);
    mal_gc_unroot(&root);
    return result;
}

static MalValue url_format_whatwg(MalVm *vm, MalValue object, MalValue options) {
    bool fragment = true, unicode = false, search = true, auth = true;
    if (mal_value_is_truthy(options)) {
        bool is_array;
        if (!mal_vm_is_array(vm, options, &is_array)) return mal_value_new_undefined();
        if (is_array || !mal_value_is_object(options) || mal_value_is_callable(options)) {
            mal_node_throw_invalid_arg_type(vm, "options", "of type object", options);
            return mal_value_new_undefined();
        }
        const char *names[] = {"fragment", "unicode", "search", "auth"};
        bool *flags[] = {&fragment, &unicode, &search, &auth};
        for (usize i = 0; i < countof(names); i++) {
            MalValue value = url_get(vm, options, names[i]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
            if (!mal_value_is_null(value) && !mal_value_is_undefined(value)) {
                value = url_get(vm, options, names[i]);
                if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
                *flags[i] = mal_value_is_truthy(value);
            }
        }
    }

    MalValue href = url_get(vm, object, "href");
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    if (!mal_value_is_string(href)) {
        mal_node_throw_invalid_arg_type(vm, "url.href", "of type string", href);
        return mal_value_new_undefined();
    }
    MalString *input = mal_value_to_string(href);
    void *handle = mal_url_parse(mal_string_code_units(input), mal_string_length(input), nullptr, 0, false);
    if (handle == nullptr) return href;

    u8 stack[256];
    u8 *output = stack;
    i32 length = mal_url_format(handle, fragment, unicode, search, auth, stack, (i32) sizeof stack);
    if (length > (i32) sizeof stack) {
        output = malloc((usize) length);
        if (output != nullptr) mal_url_format(handle, fragment, unicode, search, auth, output, length);
    }
    mal_url_free(handle);
    if (length < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return mal_value_new_undefined();
    }
    MalString *result = output == nullptr ? nullptr : mal_string_from_utf8(&vm->heap, output, (usize) length);
    if (output != stack) free(output);
    if (result == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(result);
}

static MalValue url_format(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue object = argc > 0 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_string(object)) {
        object = url_parse(vm, mal_value_new_undefined(), args, 1, mal_value_new_undefined(),
            mal_value_new_undefined());
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    } else if (!mal_value_is_object(object) || mal_value_is_callable(object)) {
        mal_node_throw_invalid_arg_type(vm, "urlObject", "of type object or string", object);
        return mal_value_new_undefined();
    } else if (mal_vm_instanceof(vm, object, vm->intrinsics[MAL_INTRINSIC_URL_CONSTRUCTOR])) {
        return url_format_whatwg(vm, object, argc > 1 ? args[1] : mal_value_new_undefined());
    } else if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    return url_format_legacy(vm, object);
}

static void url_buffer_ascii(UrlBuffer *buffer, const char *ascii) {
    mal_text_buffer_append_ascii(buffer, (const byte *) ascii);
}

static void url_append_file_path(UrlBuffer *buffer, const c16 *units, usize length) {
    static const char hex[] = "0123456789ABCDEF";
    for (usize i = 0; i < length; i++) {
        c16 unit = units[i];
        if (unit < 128 && !mal_ascii_is_alphanumeric(unit) &&
            (unit == 0 || strchr("!$&'()*+,-./:;=@_", (int) unit) == nullptr)) {
            url_buffer_char(buffer, '%');
            url_buffer_char(buffer, hex[unit >> 4]);
            url_buffer_char(buffer, hex[unit & 15]);
        } else {
            url_buffer_char(buffer, unit);
        }
    }
}

static MalValue url_path_to_file_url(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    if (argc < 1 || !mal_value_is_string(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The path argument must be a string");
        return mal_value_new_undefined();
    }
    if (!mal_value_is_callable(
            vm->intrinsics[MAL_INTRINSIC_URL_CONSTRUCTOR])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "pathToFileURL requires URL support");
        return mal_value_new_undefined();
    }

    MalString *path = mal_value_to_string(args[0]);
    const c16 *path_units = mal_string_code_units(path);
    usize path_length = mal_string_length(path);
    bool absolute = path_length > 0 && path_units[0] == '/';
    UrlBuffer buffer = {0};
    url_buffer_ascii(&buffer, "file://");
    if (!absolute) {
        char *cwd = getcwd(nullptr, 0);
        if (cwd == nullptr) {
            mal_text_buffer_dispose(&buffer);
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "Could not resolve the current working directory");
            return mal_value_new_undefined();
        }
        MalString *cwd_string = mal_string_from_utf8(
            &vm->heap, (const byte *) cwd, strlen(cwd));
        free(cwd);
        if (cwd_string == nullptr) {
            mal_text_buffer_dispose(&buffer);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        url_append_file_path(&buffer, mal_string_code_units(cwd_string),
            mal_string_length(cwd_string));
        url_buffer_char(&buffer, '/');
    }
    url_append_file_path(&buffer, path_units, path_length);
    if (buffer.status != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(&buffer);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalValue source = mal_value_from_string(
        mal_text_buffer_finish(&vm->heap, &buffer));
    MalRootSpan root;
    mal_gc_root(&root, &source, 1);
    MalCompletion completion = mal_vm_construct_value(
        vm, vm->intrinsics[MAL_INTRINSIC_URL_CONSTRUCTOR], &source, 1);
    mal_gc_unroot(&root);
    return completion.value;
}

static i32 url_hex_value(byte unit) {
    if (unit >= '0' && unit <= '9') return unit - '0';
    if (unit >= 'a' && unit <= 'f') return unit - 'a' + 10;
    if (unit >= 'A' && unit <= 'F') return unit - 'A' + 10;
    return -1;
}

static bool url_file_path_error(
    MalVm *vm, bool silent, MalIntrinsic intrinsic, const char *message, const char *code) {
    if (!silent) {
        if (code != nullptr) mal_node_throw_code(vm, intrinsic, message, code);
        else mal_vm_throw_error(vm, intrinsic, message);
    }
    return false;
}

static bool url_decode_file_path(MalVm *vm, bool silent, byte *encoded, usize encoded_length,
    char **out, usize *out_length) {
    byte *decoded = malloc(encoded_length + 1);
    if (decoded == nullptr) {
        free(encoded);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    usize decoded_length = 0;
    for (usize i = 0; i < encoded_length; i++) {
        if (encoded[i] != '%') {
            decoded[decoded_length++] = encoded[i];
            continue;
        }
        if (i + 2 >= encoded_length) {
            free(decoded);
            free(encoded);
            return url_file_path_error(
                vm, silent, MAL_INTRINSIC_URI_ERROR_PROTOTYPE, "URI malformed", nullptr);
        }
        i32 high = url_hex_value(encoded[i + 1]);
        i32 low = url_hex_value(encoded[i + 2]);
        if (high < 0 || low < 0 || (high * 16 + low) == '/') {
            free(decoded);
            free(encoded);
            return url_file_path_error(vm, silent,
                (high < 0 || low < 0) ? MAL_INTRINSIC_URI_ERROR_PROTOTYPE
                                      : MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                (high < 0 || low < 0) ? "URI malformed"
                                      : "File URL path must not include encoded / characters",
                (high < 0 || low < 0) ? nullptr : "ERR_INVALID_FILE_URL_PATH");
        }
        decoded[decoded_length++] = (byte) (high * 16 + low);
        i += 2;
    }
    free(encoded);

    if (!mal_utf8_is_valid(decoded, decoded_length)) {
        free(decoded);
        return url_file_path_error(
            vm, silent, MAL_INTRINSIC_URI_ERROR_PROTOTYPE, "URI malformed", nullptr);
    }
    decoded[decoded_length] = '\0';
    *out = (char *) decoded;
    *out_length = decoded_length;
    return true;
}

static bool url_file_path_bytes(MalVm *vm, void *url, bool module, char **out, usize *out_length) {
    if (url == nullptr) return false;
    byte protocol[5];
    bool file = mal_url_protocol(url, protocol, sizeof protocol) == sizeof protocol &&
        memcmp(protocol, "file:", sizeof protocol) == 0;
    if (!file || mal_url_hostname(url, nullptr, 0) != 0 ||
        (module && (mal_url_hash(url, nullptr, 0) != 0 || mal_url_search(url, nullptr, 0) != 0))) {
        mal_url_free(url);
        return false;
    }
    i32 length = mal_url_pathname(url, nullptr, 0);
    byte *encoded = malloc((usize) length + 1);
    if (encoded == nullptr) {
        mal_url_free(url);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    mal_url_pathname(url, encoded, length);
    mal_url_free(url);
    return url_decode_file_path(vm, true, encoded, (usize) length, out, out_length);
}

bool mal_node_file_url_string_to_path_bytes(
    MalVm *vm, MalString *input, char **out, usize *out_length) {
    return url_file_path_bytes(vm,
        mal_url_parse(mal_string_code_units(input), mal_string_length(input), nullptr, 0, false),
        false, out, out_length);
}

bool mal_node_module_url_to_path_bytes(
    MalVm *vm, MalString *input, MalString *base, char **out, usize *out_length) {
    return url_file_path_bytes(vm, mal_url_parse(mal_string_code_units(input), mal_string_length(input),
        mal_string_code_units(base), mal_string_length(base), true), true, out, out_length);
}

bool mal_node_realpath_file_url(MalVm *vm, void *url) {
    u8 scheme[5];
    if (mal_url_protocol(url, scheme, 5) != 5 || memcmp(scheme, "file:", 5) != 0 ||
        mal_url_hostname(url, nullptr, 0) != 0) return true;
    i32 length = mal_url_pathname(url, nullptr, 0);
    byte *encoded = malloc((usize) length + 1);
    if (encoded == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
    mal_url_pathname(url, encoded, length);
    char *filename;
    usize size;
    if (!url_decode_file_path(vm, false, encoded, (usize) length, &filename, &size)) return false;
    struct stat status;
    char *actual = memchr(filename, 0, size) == nullptr && stat(filename, &status) == 0 && S_ISREG(status.st_mode)
        ? realpath(filename, nullptr) : nullptr;
    free(filename);
    if (actual == nullptr) return true;
    MalString *path = mal_string_from_utf8(&vm->heap, (const byte *) actual, strlen(actual));
    free(actual);
    if (path == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
    MalValue value = mal_value_from_string(path);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    UrlBuffer escaped = {.heap = &vm->heap};
    url_append_file_path(&escaped, mal_string_code_units(path), mal_string_length(path));
    mal_gc_unroot(&root);
    if (escaped.status != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(&escaped);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    MalString *pathname = mal_text_buffer_finish(&vm->heap, &escaped);
    mal_url_set_pathname(url, mal_string_code_units(pathname), mal_string_length(pathname), false);
    return true;
}

bool mal_node_file_url_to_path_bytes(
    MalVm *vm, MalValue value, bool silent, char **out, usize *out_length) {
    *out = nullptr;
    *out_length = 0;
    if (!mal_value_is_url_object(value)) {
        return url_file_path_error(vm, silent, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The path argument must be a string or URL", "ERR_INVALID_ARG_TYPE");
    }

    MalValue roots[] = {
        value,
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    static const char *names[] = {"protocol", "hostname", "pathname"};
    for (usize i = 0; i < countof(names); i++) {
        if (!mal_vm_get_property(vm, roots[0],
                mal_intrinsic_string_key(vm, (const byte *) names[i]), &roots[i + 1])) {
            mal_gc_unroot(&root);
            return false;
        }
    }
    if (!mal_value_is_string(roots[1]) ||
        !mal_string_equals_ascii_ci(mal_value_to_string(roots[1]), "file:")) {
        mal_gc_unroot(&root);
        return url_file_path_error(vm, silent, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The URL must use the file: scheme", "ERR_INVALID_URL_SCHEME");
    }
    if (!mal_value_is_string(roots[2]) ||
        (mal_string_length(mal_value_to_string(roots[2])) != 0 &&
            !mal_string_equals_ascii_ci(mal_value_to_string(roots[2]), "localhost"))) {
        mal_gc_unroot(&root);
        return url_file_path_error(vm, silent, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "File URL host must be empty or localhost", "ERR_INVALID_FILE_URL_HOST");
    }
    if (!mal_value_is_string(roots[3])) {
        mal_gc_unroot(&root);
        return url_file_path_error(vm, silent, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "File URL pathname must be a string", nullptr);
    }

    usize encoded_length;
    byte *encoded = mal_string_to_utf8(
        mal_value_to_string(roots[3]), &encoded_length);
    if (encoded == nullptr) {
        mal_gc_unroot(&root);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    mal_gc_unroot(&root);
    return url_decode_file_path(vm, silent, encoded, encoded_length, out, out_length);
}

static MalValue url_file_url_to_path(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    if (argc < 1 || (!mal_value_is_string(args[0]) &&
            !mal_value_is_url_object(args[0]))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The path argument must be a string or URL");
        return mal_value_new_undefined();
    }
    MalValue source = args[0];
    MalRootSpan root;
    mal_gc_root(&root, &source, 1);
    if (mal_value_is_string(source)) {
        MalCompletion completion = mal_vm_construct_value(
            vm, vm->intrinsics[MAL_INTRINSIC_URL_CONSTRUCTOR], &source, 1);
        if (completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
        source = completion.value;
    }
    char *decoded;
    usize decoded_length;
    if (!mal_node_file_url_to_path_bytes(
            vm, source, false, &decoded, &decoded_length)) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    MalString *result_string = mal_string_from_utf8(
        &vm->heap, (const byte *) decoded, decoded_length);
    free(decoded);
    mal_gc_unroot(&root);
    if (result_string == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_URI_ERROR_PROTOTYPE,
            "URI malformed");
        return mal_value_new_undefined();
    }
    return mal_value_from_string(result_string);
}

static MalValue url_to_http_options(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) callee;
    if (!mal_value_is_undefined(new_target)) {
        MalObject *prototype;
        if (!mal_vm_get_prototype_from_constructor(
                vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
            return mal_value_new_undefined();
        }
    }
    enum {INPUT, HOSTNAME, PATHNAME, PORT, USERNAME, PASSWORD, SEARCH, OPTIONS, TEMP, LEFT, RIGHT, ROOT_COUNT};
    MalValue roots[ROOT_COUNT];
    for (usize index = 0; index < countof(roots); index++) roots[index] = mal_value_new_undefined();
    roots[INPUT] = argc > 0 ? args[0] : mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_object(roots[INPUT])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The url argument must be of type object", "ERR_INVALID_ARG_TYPE");
        goto failed;
    }
    static const char *captured[] = {"hostname", "pathname", "port", "username", "password", "search"};
    for (usize index = 0; index < countof(captured); index++) {
        if (!mal_vm_get_property(vm, roots[INPUT], mal_intrinsic_string_key(vm, captured[index]), &roots[HOSTNAME + index])) goto failed;
    }
    roots[OPTIONS] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_vm_op_merge_data_properties(vm, roots[OPTIONS], roots[INPUT]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
    if (!mal_vm_get_property(vm, roots[INPUT], mal_intrinsic_string_key(vm, "protocol"), &roots[TEMP])) goto failed;
    url_set(vm, roots[OPTIONS], "protocol", roots[TEMP]);
    if (mal_value_is_truthy(roots[HOSTNAME])) {
        if (!mal_vm_get_property(vm, roots[HOSTNAME], mal_key_index(0), &roots[TEMP])) goto failed;
        if (mal_value_is_string(roots[TEMP]) && mal_string_equals_ascii(mal_value_to_string(roots[TEMP]), "[")) {
            MalString *hostname;
            if (!mal_vm_to_string(vm, roots[HOSTNAME], &hostname)) goto failed;
            roots[TEMP] = mal_value_from_string(hostname);
            usize length = mal_string_length(hostname);
            usize start = length > 0 ? 1 : 0;
            usize end = length > 1 ? length - 1 : start;
            roots[HOSTNAME] = url_slice(vm, hostname, start, end);
        }
    }
    url_set(vm, roots[OPTIONS], "hostname", roots[HOSTNAME]);
    if (!mal_vm_get_property(vm, roots[INPUT], mal_intrinsic_string_key(vm, "hash"), &roots[TEMP])) goto failed;
    url_set(vm, roots[OPTIONS], "hash", roots[TEMP]);
    url_set(vm, roots[OPTIONS], "search", roots[SEARCH]);
    url_set(vm, roots[OPTIONS], "pathname", roots[PATHNAME]);
    MalString *left, *right, *joined;
    if (!mal_vm_to_string(vm, mal_value_is_truthy(roots[PATHNAME]) ? roots[PATHNAME]
            : mal_value_from_string(mal_intrinsic_ascii(vm, "")), &left)) goto failed;
    roots[LEFT] = mal_value_from_string(left);
    if (!mal_vm_to_string(vm, mal_value_is_truthy(roots[SEARCH]) ? roots[SEARCH]
            : mal_value_from_string(mal_intrinsic_ascii(vm, "")), &right)) goto failed;
    roots[RIGHT] = mal_value_from_string(right);
    roots[TEMP] = mal_vm_concat_strings_known(vm, mal_value_to_string(roots[LEFT]), right);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
    url_set(vm, roots[OPTIONS], "path", roots[TEMP]);
    if (!mal_vm_get_property(vm, roots[INPUT], mal_intrinsic_string_key(vm, "href"), &roots[TEMP])) goto failed;
    url_set(vm, roots[OPTIONS], "href", roots[TEMP]);
    if (!mal_value_is_string(roots[PORT]) || mal_string_length(mal_value_to_string(roots[PORT])) != 0) {
        MalCompletion completion = mal_vm_call_value(vm, vm->intrinsics[MAL_INTRINSIC_NUMBER_CONSTRUCTOR],
            mal_value_new_undefined(), roots + PORT, 1);
        if (completion.kind == MAL_COMPLETION_THROW) goto failed;
        roots[TEMP] = completion.value;
        url_set(vm, roots[OPTIONS], "port", roots[TEMP]);
    }
    if (mal_value_is_truthy(roots[USERNAME]) || mal_value_is_truthy(roots[PASSWORD])) {
        if (!mal_vm_to_string(vm, roots[USERNAME], &left)) goto failed;
        roots[LEFT] = mal_value_from_string(left);
        roots[LEFT] = mal_builtin_uri_decode_known(vm, left, false);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
        if (!mal_vm_to_string(vm, roots[PASSWORD], &right)) goto failed;
        roots[RIGHT] = mal_value_from_string(right);
        roots[RIGHT] = mal_builtin_uri_decode_known(vm, right, false);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
        roots[TEMP] = mal_value_from_string(mal_intrinsic_ascii(vm, ":"));
        MalString *parts[] = {mal_value_to_string(roots[LEFT]), mal_value_to_string(roots[TEMP]), mal_value_to_string(roots[RIGHT])};
        if (!mal_string_new_parts_checked(&vm->heap, parts, countof(parts), &joined)) goto overflow;
        roots[TEMP] = mal_value_from_string(joined);
        url_set(vm, roots[OPTIONS], "auth", roots[TEMP]);
    }
    MalValue result = roots[OPTIONS];
    mal_gc_unroot(&root);
    return result;
 overflow:
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
 failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* url.domainToASCII / domainToUnicode: `${domain}` through the URL host parser. */
static MalValue url_domain_convert(MalVm *vm, const MalValue *args, i32 argc, bool unicode) {
    if (argc < 1) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"domain\" argument must be specified", "ERR_MISSING_ARGS");
        return mal_value_new_undefined();
    }
    MalString *domain;
    if (!mal_vm_to_string(vm, args[0], &domain)) return mal_value_new_undefined();
    usize length = mal_string_length(domain);
    c16 *units = malloc(sizeof(c16) * (length == 0 ? 1 : length));
    if (units == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    for (usize i = 0; i < length; i++) units[i] = mal_string_code_unit_at(domain, i);
    u8 stack[256];
    u8 *out = stack;
    i32 written = mal_url_domain_convert(units, length, unicode, stack, (i32) sizeof stack);
    if (written > (i32) sizeof stack) {
        out = malloc((usize) written);
        if (out == nullptr) {
            free(units);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        mal_url_domain_convert(units, length, unicode, out, written);
    }
    free(units);
    MalString *result = mal_string_from_utf8(&vm->heap, out, written < 0 ? 0 : (usize) written);
    if (out != stack) free(out);
    if (result == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(result);
}

static MalValue url_domain_to_ascii(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return url_domain_convert(vm, args, argc, false);
}

static MalValue url_domain_to_unicode(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return url_domain_convert(vm, args, argc, true);
}

/* Url.prototype.resolveObject, translated from Node 26 lib/url.js. Path lists are
 * rooted string arrays with a fixed capacity, so their root span never moves. */
typedef struct UrlPath {
    MalValue *items;
    i32 count;
} UrlPath;

static void url_put(MalVm *vm, MalValue object, const char *name, MalValue value) {
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    mal_vm_set_property(vm, object, mal_intrinsic_string_key(vm, (const byte *) name), value, object);
    mal_gc_unroot(&root);
}

static bool url_truthy(MalValue value) {
    return mal_value_is_truthy(value);
}

static bool url_hostless_protocol(MalValue protocol) {
    return url_is(protocol, "javascript") || url_is(protocol, "javascript:");
}

static bool url_starts_with_slash(MalValue value) {
    return mal_value_is_string(value) && mal_string_length(mal_value_to_string(value)) > 0
        && mal_string_code_units(mal_value_to_string(value))[0] == '/';
}

static void url_path_split(MalVm *vm, UrlPath *path, MalValue value) {
    path->count = 0;
    if (!url_truthy(value) || !mal_value_is_string(value)) return;
    MalString *string = mal_value_to_string(value);
    const c16 *units = mal_string_code_units(string);
    usize length = mal_string_length(string);
    usize start = 0;
    for (usize i = 0; i <= length; i++) {
        if (i == length || units[i] == '/') {
            path->items[path->count++] = url_slice(vm, mal_value_to_string(value), start, i);
            string = mal_value_to_string(value);
            units = mal_string_code_units(string);
            start = i + 1;
        }
    }
}

static usize url_segments(MalValue value) {
    if (!mal_value_is_string(value)) return 0;
    MalString *string = mal_value_to_string(value);
    const c16 *units = mal_string_code_units(string);
    usize count = 1;
    for (usize i = 0; i < mal_string_length(string); i++) count += units[i] == '/';
    return count;
}

static void url_path_unshift(UrlPath *path, MalValue value) {
    memmove(path->items + 1, path->items, (usize) path->count * sizeof(MalValue));
    path->items[0] = value;
    path->count++;
}

static MalValue url_path_shift(UrlPath *path) {
    if (path->count == 0) return mal_value_new_undefined();
    MalValue first = path->items[0];
    memmove(path->items, path->items + 1, (usize) (path->count - 1) * sizeof(MalValue));
    path->items[--path->count] = mal_value_new_undefined();
    return first;
}

static void url_path_remove(UrlPath *path, i32 index) {
    memmove(path->items + index, path->items + index + 1, (usize) (path->count - index - 1) * sizeof(MalValue));
    path->items[--path->count] = mal_value_new_undefined();
}

static MalValue url_path_join(MalVm *vm, const UrlPath *path) {
    UrlBuffer buffer = {0};
    for (i32 i = 0; i < path->count; i++) {
        if (i > 0) url_buffer_char(&buffer, '/');
        MalValue item = path->items[i];
        if (mal_value_is_string(item)) {
            url_buffer_append(&buffer, mal_string_code_units(mal_value_to_string(item)),
                mal_string_length(mal_value_to_string(item)));
        }
    }
    if (buffer.status != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(&buffer);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(mal_text_buffer_finish(&vm->heap, &buffer));
}

static MalValue url_concat(MalVm *vm, MalValue left, MalValue right) {
    UrlBuffer buffer = {0};
    MalValue parts[] = {left, right};
    for (usize i = 0; i < countof(parts); i++) {
        if (mal_value_is_string(parts[i])) {
            url_buffer_append(&buffer, mal_string_code_units(mal_value_to_string(parts[i])),
                mal_string_length(mal_value_to_string(parts[i])));
        }
    }
    if (buffer.status != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(&buffer);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(mal_text_buffer_finish(&vm->heap, &buffer));
}

static bool url_assign(MalVm *vm, MalValue target, MalValue source) {
    MalValue assign = url_get(vm, vm->intrinsics[MAL_INTRINSIC_OBJECT_CONSTRUCTOR], "assign");
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    MalValue args[] = {target, source};
    mal_vm_call_value(vm, assign, vm->intrinsics[MAL_INTRINSIC_OBJECT_CONSTRUCTOR], args, 2);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static MalValue url_finish(MalVm *vm, MalValue result) {
    MalValue href = url_format_legacy(vm, result);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    url_put(vm, result, "href", href);
    return result;
}

/* "a@b" in a hostless host moves the user part into auth (lib/url.js authInHost). */
static void url_auth_in_host(MalVm *vm, MalValue result) {
    MalValue host = url_get(vm, result, "host");
    if (!url_truthy(host) || !mal_value_is_string(host)) return;
    MalString *string = mal_value_to_string(host);
    const c16 *units = mal_string_code_units(string);
    usize length = mal_string_length(string);
    usize at = 0;
    while (at < length && units[at] != '@') at++;
    if (at == 0 || at == length) return;
    usize next = at + 1;
    while (next < length && units[next] != '@') next++;
    MalValue parts[] = {url_slice(vm, string, 0, at), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, parts, countof(parts));
    parts[1] = url_slice(vm, mal_value_to_string(host), at + 1, next);
    url_put(vm, result, "auth", parts[0]);
    url_put(vm, result, "hostname", parts[1]);
    url_put(vm, result, "host", parts[1]);
    mal_gc_unroot(&root);
}

static MalValue url_resolve_object_impl(MalVm *vm, MalValue self, MalValue relative_value) {
    MalValue roots[] = {self, relative_value, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result_value = mal_value_new_undefined();
    if (mal_value_is_string(roots[1])) {
        MalValue parse_args[] = {roots[1], mal_value_new_boolean(false), mal_value_new_boolean(true)};
        roots[1] = url_parse(vm, mal_value_new_undefined(), parse_args, 3, mal_value_new_undefined(),
            mal_value_new_undefined());
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
#define SELF roots[0]
#define REL roots[1]
#define RESULT roots[2]
    RESULT = url_new_instance(vm, vm->intrinsics[MAL_INTRINSIC_NODE_URL_PROTOTYPE]);
    if (!url_assign(vm, RESULT, SELF)) goto done;
    url_put(vm, RESULT, "hash", url_get(vm, REL, "hash"));
    if (url_is(url_get(vm, REL, "href"), "")) {
        result_value = url_finish(vm, RESULT);
        goto done;
    }
    if (url_truthy(url_get(vm, REL, "slashes")) && !url_truthy(url_get(vm, REL, "protocol"))) {
        roots[3] = url_get(vm, RESULT, "protocol");
        if (!url_assign(vm, RESULT, REL)) goto done;
        url_put(vm, RESULT, "protocol", roots[3]);
        if (url_slashed_protocol(url_get(vm, RESULT, "protocol")) && url_truthy(url_get(vm, RESULT, "hostname"))
            && !url_truthy(url_get(vm, RESULT, "pathname"))) {
            roots[3] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "/"));
            url_put(vm, RESULT, "pathname", roots[3]);
            url_put(vm, RESULT, "path", roots[3]);
        }
        result_value = url_finish(vm, RESULT);
        goto done;
    }
    roots[3] = url_get(vm, REL, "protocol");
    if (url_truthy(roots[3]) && !mal_ops_strict_equal_bool(roots[3], url_get(vm, RESULT, "protocol"))) {
        if (!url_slashed_protocol(roots[3])) {
            if (!url_assign(vm, RESULT, REL)) goto done;
            result_value = url_finish(vm, RESULT);
            goto done;
        }
        url_put(vm, RESULT, "protocol", roots[3]);
        if (!url_truthy(url_get(vm, REL, "host")) && !url_is(roots[3], "file") && !url_is(roots[3], "file:")
            && !url_hostless_protocol(roots[3])) {
            MalValue pathname = url_get(vm, REL, "pathname");
            usize capacity = url_segments(pathname) + 4;
            MalValue *items = calloc(capacity, sizeof(MalValue));
            if (items == nullptr) {
                mal_vm_throw_allocation_error(vm);
                goto done;
            }
            for (usize i = 0; i < capacity; i++) items[i] = mal_value_new_undefined();
            MalRootSpan path_root;
            mal_gc_root(&path_root, items, (i32) capacity);
            UrlPath rel_path = {.items = items};
            if (url_truthy(pathname)) url_path_split(vm, &rel_path, pathname);
            else {
                rel_path.items[0] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) ""));
                rel_path.count = 1;
            }
            MalValue host = mal_value_new_undefined();
            while (rel_path.count > 0) {
                host = url_path_shift(&rel_path);
                url_put(vm, REL, "host", host);
                if (url_truthy(host)) break;
            }
            MalValue empty = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) ""));
            if (!url_truthy(url_get(vm, REL, "host"))) url_put(vm, REL, "host", empty);
            if (!url_truthy(url_get(vm, REL, "hostname"))) url_put(vm, REL, "hostname", empty);
            if (rel_path.count == 0 || !url_is(rel_path.items[0], "")) url_path_unshift(&rel_path, empty);
            if (rel_path.count < 2) url_path_unshift(&rel_path, empty);
            url_put(vm, RESULT, "pathname", url_path_join(vm, &rel_path));
            mal_gc_unroot(&path_root);
            free(items);
        } else {
            url_put(vm, RESULT, "pathname", url_get(vm, REL, "pathname"));
        }
        url_put(vm, RESULT, "search", url_get(vm, REL, "search"));
        url_put(vm, RESULT, "query", url_get(vm, REL, "query"));
        roots[4] = url_get(vm, REL, "host");
        url_put(vm, RESULT, "host", url_truthy(roots[4]) ? roots[4]
            : mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "")));
        url_put(vm, RESULT, "auth", url_get(vm, REL, "auth"));
        MalValue hostname = url_get(vm, REL, "hostname");
        url_put(vm, RESULT, "hostname", url_truthy(hostname) ? hostname : url_get(vm, REL, "host"));
        url_put(vm, RESULT, "port", url_get(vm, REL, "port"));
        roots[3] = url_get(vm, RESULT, "pathname");
        roots[4] = url_get(vm, RESULT, "search");
        if (url_truthy(roots[3]) || url_truthy(roots[4])) {
            url_put(vm, RESULT, "path", url_concat(vm, url_truthy(roots[3]) ? roots[3] : mal_value_new_undefined(),
                url_truthy(roots[4]) ? roots[4] : mal_value_new_undefined()));
        }
        if (!url_truthy(url_get(vm, RESULT, "slashes"))) url_put(vm, RESULT, "slashes", url_get(vm, REL, "slashes"));
        result_value = url_finish(vm, RESULT);
        goto done;
    }

    MalValue result_pathname = url_get(vm, RESULT, "pathname");
    MalValue rel_pathname = url_get(vm, REL, "pathname");
    bool is_source_abs = url_truthy(result_pathname) && url_starts_with_slash(result_pathname);
    bool is_rel_abs = url_truthy(url_get(vm, REL, "host"))
        || (url_truthy(rel_pathname) && url_starts_with_slash(rel_pathname));
    bool must_end_abs = is_rel_abs || is_source_abs
        || (url_truthy(url_get(vm, RESULT, "host")) && url_truthy(rel_pathname));
    bool remove_all_dots = must_end_abs;
    usize capacity = 2 * (url_segments(result_pathname) + url_segments(rel_pathname)) + 8;
    MalValue *items = calloc(capacity * 2, sizeof(MalValue));
    if (items == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    for (usize i = 0; i < capacity * 2; i++) items[i] = mal_value_new_undefined();
    MalRootSpan path_root;
    mal_gc_root(&path_root, items, (i32) (capacity * 2));
    UrlPath src_path = {.items = items};
    UrlPath rel_path = {.items = items + capacity};
    url_path_split(vm, &src_path, url_get(vm, RESULT, "pathname"));
    url_path_split(vm, &rel_path, url_get(vm, REL, "pathname"));
    MalValue empty = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) ""));
    roots[3] = url_get(vm, RESULT, "protocol");
    bool no_leading_slashes = url_truthy(roots[3]) && !url_slashed_protocol(roots[3]);
    if (no_leading_slashes) {
        url_put(vm, RESULT, "hostname", empty);
        url_put(vm, RESULT, "port", mal_value_new_null());
        roots[4] = url_get(vm, RESULT, "host");
        if (url_truthy(roots[4])) {
            if (src_path.count > 0 && url_is(src_path.items[0], "")) src_path.items[0] = roots[4];
            else url_path_unshift(&src_path, roots[4]);
        }
        url_put(vm, RESULT, "host", empty);
        if (url_truthy(url_get(vm, REL, "protocol"))) {
            url_put(vm, REL, "hostname", mal_value_new_null());
            url_put(vm, REL, "port", mal_value_new_null());
            url_put(vm, RESULT, "auth", mal_value_new_null());
            roots[4] = url_get(vm, REL, "host");
            if (url_truthy(roots[4])) {
                if (rel_path.count > 0 && url_is(rel_path.items[0], "")) rel_path.items[0] = roots[4];
                else url_path_unshift(&rel_path, roots[4]);
            }
            url_put(vm, REL, "host", mal_value_new_null());
        }
        must_end_abs = must_end_abs && ((rel_path.count > 0 && url_is(rel_path.items[0], ""))
            || (src_path.count > 0 && url_is(src_path.items[0], "")));
    }
    if (is_rel_abs) {
        roots[4] = url_get(vm, REL, "host");
        if (url_truthy(roots[4]) || url_is(roots[4], "")) {
            if (!mal_ops_strict_equal_bool(url_get(vm, RESULT, "host"), roots[4])) {
                url_put(vm, RESULT, "auth", mal_value_new_null());
            }
            url_put(vm, RESULT, "host", roots[4]);
            url_put(vm, RESULT, "port", url_get(vm, REL, "port"));
        }
        roots[4] = url_get(vm, REL, "hostname");
        if (url_truthy(roots[4]) || url_is(roots[4], "")) {
            if (!mal_ops_strict_equal_bool(url_get(vm, RESULT, "hostname"), roots[4])) {
                url_put(vm, RESULT, "auth", mal_value_new_null());
            }
            url_put(vm, RESULT, "hostname", roots[4]);
        }
        url_put(vm, RESULT, "search", url_get(vm, REL, "search"));
        url_put(vm, RESULT, "query", url_get(vm, REL, "query"));
        memcpy(src_path.items, rel_path.items, (usize) rel_path.count * sizeof(MalValue));
        src_path.count = rel_path.count;
    } else if (rel_path.count > 0) {
        if (src_path.count > 0) src_path.items[--src_path.count] = mal_value_new_undefined();
        memcpy(src_path.items + src_path.count, rel_path.items, (usize) rel_path.count * sizeof(MalValue));
        src_path.count += rel_path.count;
        url_put(vm, RESULT, "search", url_get(vm, REL, "search"));
        url_put(vm, RESULT, "query", url_get(vm, REL, "query"));
    } else if (!mal_value_is_nil(url_get(vm, REL, "search"))) {
        if (no_leading_slashes) {
            roots[4] = url_path_shift(&src_path);
            url_put(vm, RESULT, "host", roots[4]);
            url_put(vm, RESULT, "hostname", roots[4]);
            url_auth_in_host(vm, RESULT);
        }
        url_put(vm, RESULT, "search", url_get(vm, REL, "search"));
        url_put(vm, RESULT, "query", url_get(vm, REL, "query"));
        roots[3] = url_get(vm, RESULT, "pathname");
        roots[4] = url_get(vm, RESULT, "search");
        if (!mal_value_is_null(roots[3]) || !mal_value_is_null(roots[4])) {
            url_put(vm, RESULT, "path", url_concat(vm, url_truthy(roots[3]) ? roots[3] : empty,
                url_truthy(roots[4]) ? roots[4] : empty));
        }
        result_value = url_finish(vm, RESULT);
        goto paths_done;
    }
    if (src_path.count == 0) {
        url_put(vm, RESULT, "pathname", mal_value_new_null());
        roots[4] = url_get(vm, RESULT, "search");
        url_put(vm, RESULT, "path", url_truthy(roots[4])
            ? url_concat(vm, mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "/")), roots[4])
            : mal_value_new_null());
        result_value = url_finish(vm, RESULT);
        goto paths_done;
    }
    {
        MalValue last = src_path.items[src_path.count - 1];
        bool has_trailing_slash = ((url_truthy(url_get(vm, RESULT, "host")) || url_truthy(url_get(vm, REL, "host"))
            || src_path.count > 1) && (url_is(last, ".") || url_is(last, ".."))) || url_is(last, "");
        i32 up = 0;
        for (i32 i = src_path.count - 1; i >= 0; i--) {
            last = src_path.items[i];
            if (url_is(last, ".")) {
                url_path_remove(&src_path, i);
            } else if (url_is(last, "..")) {
                url_path_remove(&src_path, i);
                up++;
            } else if (up > 0) {
                url_path_remove(&src_path, i);
                up--;
            }
        }
        if (!must_end_abs && !remove_all_dots) {
            MalValue dots = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) ".."));
            while (up-- > 0) url_path_unshift(&src_path, dots);
        }
        if (must_end_abs && !(src_path.count > 0 && url_is(src_path.items[0], ""))
            && !(src_path.count > 0 && url_truthy(src_path.items[0]) && url_starts_with_slash(src_path.items[0]))) {
            url_path_unshift(&src_path, empty);
        }
        if (has_trailing_slash) {
            roots[4] = url_path_join(vm, &src_path);
            MalString *joined = mal_value_to_string(roots[4]);
            usize length = mal_string_length(joined);
            if (length == 0 || mal_string_code_units(joined)[length - 1] != '/') src_path.items[src_path.count++] = empty;
        }
        bool is_absolute = src_path.count > 0 && (url_is(src_path.items[0], "")
            || (url_truthy(src_path.items[0]) && url_starts_with_slash(src_path.items[0])));
        if (no_leading_slashes) {
            roots[4] = is_absolute ? empty : src_path.count > 0 ? url_path_shift(&src_path) : empty;
            url_put(vm, RESULT, "host", roots[4]);
            url_put(vm, RESULT, "hostname", roots[4]);
            url_auth_in_host(vm, RESULT);
        }
        must_end_abs = must_end_abs || (url_truthy(url_get(vm, RESULT, "host")) && src_path.count > 0);
        if (must_end_abs && !is_absolute) url_path_unshift(&src_path, empty);
        if (src_path.count == 0) {
            url_put(vm, RESULT, "pathname", mal_value_new_null());
            url_put(vm, RESULT, "path", mal_value_new_null());
        } else {
            url_put(vm, RESULT, "pathname", url_path_join(vm, &src_path));
        }
        roots[3] = url_get(vm, RESULT, "pathname");
        roots[4] = url_get(vm, RESULT, "search");
        if (!mal_value_is_null(roots[3]) || !mal_value_is_null(roots[4])) {
            url_put(vm, RESULT, "path", url_concat(vm, url_truthy(roots[3]) ? roots[3] : empty,
                url_truthy(roots[4]) ? roots[4] : empty));
        }
        roots[4] = url_get(vm, REL, "auth");
        url_put(vm, RESULT, "auth", url_truthy(roots[4]) ? roots[4] : url_get(vm, RESULT, "auth"));
        if (!url_truthy(url_get(vm, RESULT, "slashes"))) url_put(vm, RESULT, "slashes", url_get(vm, REL, "slashes"));
        result_value = url_finish(vm, RESULT);
    }
paths_done:
    mal_gc_unroot(&path_root);
    free(items);
#undef SELF
#undef REL
#undef RESULT
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result_value;
}

static MalValue url_parse_source(MalVm *vm, MalValue source) {
    MalValue prototype = vm->intrinsics[MAL_INTRINSIC_NODE_URL_PROTOTYPE];
    if (mal_value_is_object(source) && mal_value_is_object(prototype)) {
        for (MalObject *cursor = mal_object_get_prototype(mal_value_to_object(source)); cursor != nullptr;
             cursor = mal_object_get_prototype(cursor)) {
            if (cursor == mal_value_to_object(prototype)) return source;
        }
    }
    MalValue parse_args[] = {source, mal_value_new_boolean(false), mal_value_new_boolean(true)};
    return url_parse(vm, mal_value_new_undefined(), parse_args, 3, mal_value_new_undefined(),
        mal_value_new_undefined());
}

static MalValue url_module_resolve_object(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue source = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue relative = argc > 1 ? args[1] : mal_value_new_undefined();
    if (!url_truthy(source)) return relative;
    MalValue roots[] = {relative, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = url_parse_source(vm, source);
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined()
        : url_resolve_object_impl(vm, roots[1], roots[0]);
    mal_gc_unroot(&root);
    return result;
}

static MalValue url_resolve_with(MalVm *vm, MalValue self, MalValue relative) {
    MalValue roots[] = {self, url_parse_source(vm, relative)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[1] = url_resolve_object_impl(vm, roots[0], roots[1]);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            result = url_format_legacy(vm, roots[1]);
        }
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue url_module_resolve(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue relative = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue roots[] = {relative, url_parse_source(vm, argc > 0 ? args[0] : mal_value_new_undefined())};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined()
        : url_resolve_with(vm, roots[1], roots[0]);
    mal_gc_unroot(&root);
    return result;
}

static MalValue url_proto_resolve(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    return url_resolve_with(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined());
}

static MalValue url_proto_resolve_object(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    return url_resolve_object_impl(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined());
}

static MalValue url_proto_format(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    return url_format_legacy(vm, receiver);
}

/* Url.prototype.parse, translated from Node 26 lib/url.js. `rest` is a growable UTF-16
 * copy, so the in-place edits (tab removal, prefixing "/") mirror the JS string updates. */
typedef struct UrlUnits {
    c16 *data;
    usize length;
} UrlUnits;

static bool url_js_space(c16 unit) {
    return (unit >= 0x09 && unit <= 0x0D) || unit == 0x20 || unit == 0xA0 || unit == 0x1680
        || (unit >= 0x2000 && unit <= 0x200A) || unit == 0x2028 || unit == 0x2029 || unit == 0x202F
        || unit == 0x205F || unit == 0x3000 || unit == 0xFEFF;
}

static bool url_ascii_alnum(c16 unit) {
    return (unit >= 'a' && unit <= 'z') || (unit >= 'A' && unit <= 'Z') || (unit >= '0' && unit <= '9');
}

static MalValue url_units_value(MalVm *vm, const c16 *units, usize length) {
    if (length <= MAL_STRING_CELL_CODE_UNITS) {
        return mal_value_from_string(mal_string_new_copy(&vm->heap, units, length));
    }
    UrlBuffer buffer = {0};
    url_buffer_append(&buffer, units, length);
    if (buffer.status != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(&buffer);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(mal_text_buffer_finish(&vm->heap, &buffer));
}

static bool url_units_prefix(UrlUnits *units, const c16 *prefix, usize prefix_length) {
    c16 *grown = realloc(units->data, (units->length + prefix_length + 1) * sizeof(c16));
    if (grown == nullptr) return false;
    memmove(grown + prefix_length, grown, units->length * sizeof(c16));
    memcpy(grown, prefix, prefix_length * sizeof(c16));
    units->data = grown;
    units->length += prefix_length;
    return true;
}

static void url_units_drop_front(UrlUnits *units, usize count) {
    memmove(units->data, units->data + count, (units->length - count) * sizeof(c16));
    units->length -= count;
}

static bool url_lower_protocol_is(const c16 *units, usize length, const char *const *names, usize count) {
    for (usize i = 0; i < count; i++) {
        usize name_length = strlen(names[i]);
        if (name_length != length) continue;
        bool equal = true;
        for (usize j = 0; j < length && equal; j++) equal = units[j] == (c16) names[i][j];
        if (equal) return true;
    }
    return false;
}

static const char *const url_hostless_names[] = {"javascript", "javascript:"};

static void url_throw_invalid_url(MalVm *vm, MalValue input) {
    mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid URL", "ERR_INVALID_URL");
    MalValue error = vm->completion.value;
    if (!mal_value_is_object(error)) return;
    MalValue roots[] = {error, input};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    url_set(vm, roots[0], "input", roots[1]);
    vm->completion.value = roots[0];
    mal_gc_unroot(&root);
}

static const char *url_escaped_code(c16 unit) {
    switch (unit) {
    case '\t': return "%09";
    case '\n': return "%0A";
    case '\r': return "%0D";
    case ' ': return "%20";
    case '"': return "%22";
    case '\'': return "%27";
    case '<': return "%3C";
    case '>': return "%3E";
    case '\\': return "%5C";
    case '^': return "%5E";
    case '`': return "%60";
    case '{': return "%7B";
    case '|': return "%7C";
    case '}': return "%7D";
    default: return nullptr;
    }
}

// A module parse owns its new Url until it returns. A prototype call can receive
// an existing object with arbitrary descriptors and a different field layout.
typedef struct UrlParseTarget {
    MalValue object;
    bool fresh;
} UrlParseTarget;

static void url_parse_set(MalVm *vm, UrlParseTarget target, UrlField field, MalValue value) {
    if (target.fresh) mal_object_field_store(mal_value_to_object(target.object), field, value);
    else url_set(vm, target.object, url_field_names[field], value);
}

static MalValue url_parse_get(MalVm *vm, UrlParseTarget target, UrlField field) {
    if (target.fresh) return mal_object_field_load(mal_value_to_object(target.object), field);
    return url_get(vm, target.object, url_field_names[field]);
}

static bool url_set_query(MalVm *vm, UrlParseTarget target, const c16 *units, usize length, bool parse_query) {
    MalValue query = url_units_value(vm, units, length);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    if (parse_query) {
        MalRootSpan root;
        mal_gc_root(&root, &query, 1);
        query = mal_node_querystring_parse(vm, query);
        mal_gc_unroot(&root);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    }
    url_parse_set(vm, target, URL_FIELD_QUERY, query);
    return true;
}

static void url_set_empty_query(MalVm *vm, UrlParseTarget target) {
    url_parse_set(vm, target, URL_FIELD_SEARCH, mal_value_new_null());
    url_parse_set(vm, target, URL_FIELD_QUERY, mal_value_from_object(mal_object_new(&vm->heap, nullptr)));
}

static MalValue url_parse_into(MalVm *vm, UrlParseTarget target, MalValue input, bool parse_query, bool slashes_denote_host) {
    if (!mal_value_is_string(input)) {
        mal_node_throw_invalid_arg_type(vm, "url", "of type string", input);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {target.object, input, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalString *source = mal_value_to_string(roots[1]);
    const c16 *url = mal_string_code_units(source);
    usize url_length = mal_string_length(source);
    UrlUnits rest = {.data = malloc((url_length + 1) * sizeof(c16))};
    MalValue result = mal_value_new_undefined();
    if (rest.data == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    bool has_hash = false, has_at = false, split = false;
    i64 start = -1, end = -1;
    bool in_ws = false;
    for (usize i = 0; i < url_length; i++) {
        c16 code = url[i];
        bool is_ws = code < 33 || code == 0xA0 || code == 0xFEFF;
        if (start == -1) {
            if (is_ws) continue;
            start = (i64) i;
        } else if (in_ws) {
            if (!is_ws) {
                end = -1;
                in_ws = false;
            }
        } else if (is_ws) {
            end = (i64) i;
            in_ws = true;
        }
        if (!split) {
            if (code == '@') has_at = true;
            else if (code == '#') has_hash = split = true;
            else if (code == '?') split = true;
        } else if (!has_hash && code == '#') {
            has_hash = true;
        }
    }
    if (start != -1) {
        usize stop = end == -1 ? url_length : (usize) end;
        bool converting = true;
        for (usize i = (usize) start; i < stop; i++) {
            c16 code = url[i];
            if (code == '#' || code == '?') converting = false;
            rest.data[rest.length++] = converting && code == '\\' ? '/' : code;
        }
    }
    url = nullptr;

    if (!slashes_denote_host && !has_hash && !has_at && rest.length > 0 && rest.data[0] == '/') {
        // simplePathPattern: /^(\/\/?(?!\/)[^?\s]*)(\?[^\s]*)?$/
        usize i = 1;
        if (i < rest.length && rest.data[i] == '/') i++;
        bool simple = !(i < rest.length && rest.data[i] == '/');
        usize question = rest.length;
        for (; simple && i < rest.length; i++) {
            if (rest.data[i] == '?') {
                question = i;
                break;
            }
            if (url_js_space(rest.data[i])) simple = false;
        }
        for (usize j = question; simple && j < rest.length; j++) {
            if (url_js_space(rest.data[j])) simple = false;
        }
        if (simple) {
            roots[2] = url_units_value(vm, rest.data, rest.length);
            url_parse_set(vm, target, URL_FIELD_PATH, roots[2]);
            url_parse_set(vm, target, URL_FIELD_HREF, roots[2]);
            url_parse_set(vm, target, URL_FIELD_PATHNAME, url_units_value(vm, rest.data, question));
            if (question < rest.length) {
                url_parse_set(vm, target, URL_FIELD_SEARCH, url_units_value(vm, rest.data + question, rest.length - question));
                if (!url_set_query(vm, target, rest.data + question + 1, rest.length - question - 1, parse_query)) {
                    goto done;
                }
            } else if (parse_query) {
                url_set_empty_query(vm, target);
            }
            result = roots[0];
            goto done;
        }
    }

    // protocolPattern: /^[a-z0-9.+-]+:/i
    usize proto_length = 0;
    while (proto_length < rest.length && (url_ascii_alnum(rest.data[proto_length]) || rest.data[proto_length] == '.'
        || rest.data[proto_length] == '+' || rest.data[proto_length] == '-')) {
        proto_length++;
    }
    bool proto = proto_length > 0 && proto_length < rest.length && rest.data[proto_length] == ':';
    c16 lower_proto[64];
    c16 original_proto[64];
    usize lower_length = 0;
    if (proto) {
        proto_length++;
        if (proto_length > countof(lower_proto)) proto_length = countof(lower_proto);
        for (usize i = 0; i < proto_length; i++) {
            c16 unit = rest.data[i];
            original_proto[i] = unit;
            lower_proto[i] = unit >= 'A' && unit <= 'Z' ? (c16) (unit + 32) : unit;
        }
        lower_length = proto_length;
        url_parse_set(vm, target, URL_FIELD_PROTOCOL, url_units_value(vm, lower_proto, lower_length));
        url_units_drop_front(&rest, proto_length);
    }
    bool hostless = proto && url_lower_protocol_is(lower_proto, lower_length, url_hostless_names, 2);
    bool slashes = false;
    // hostPattern: /^\/\/[^@/]+@[^@/]+/
    bool host_pattern = false;
    if (rest.length > 2 && rest.data[0] == '/' && rest.data[1] == '/') {
        usize i = 2;
        while (i < rest.length && rest.data[i] != '@' && rest.data[i] != '/') i++;
        host_pattern = i > 2 && i < rest.length && rest.data[i] == '@' && i + 1 < rest.length
            && rest.data[i + 1] != '@' && rest.data[i + 1] != '/';
    }
    if (slashes_denote_host || proto || host_pattern) {
        slashes = rest.length >= 2 && rest.data[0] == '/' && rest.data[1] == '/';
        if (slashes && !(proto && hostless)) {
            url_units_drop_front(&rest, 2);
            url_parse_set(vm, target, URL_FIELD_SLASHES, mal_value_new_boolean(true));
        }
    }
    if (!hostless && (slashes || (proto && !url_lower_protocol_is(original_proto, proto_length, url_slashed_names,
        countof(url_slashed_names))))) {
        i64 host_end = -1, at_sign = -1, non_host = -1;
        for (usize i = 0; i < rest.length; i++) {
            c16 code = rest.data[i];
            switch (code) {
            case '\t':
            case '\n':
            case '\r':
                memmove(rest.data + i, rest.data + i + 1, (rest.length - i - 1) * sizeof(c16));
                rest.length--;
                i--;
                break;
            case ' ': case '"': case '%': case '\'': case ';': case '<': case '>': case '\\': case '^':
            case '`': case '{': case '|': case '}':
                if (non_host == -1) non_host = (i64) i;
                break;
            case '#':
            case '/':
            case '?':
                if (non_host == -1) non_host = (i64) i;
                host_end = (i64) i;
                break;
            case '@':
                at_sign = (i64) i;
                non_host = -1;
                break;
            default:
                break;
            }
            if (host_end != -1) break;
        }
        usize host_start = 0;
        if (at_sign != -1) {
            MalValue auth = url_units_value(vm, rest.data, (usize) at_sign);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            roots[2] = auth;
            roots[2] = mal_builtin_uri_decode_known(vm, mal_value_to_string(roots[2]), false);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            url_parse_set(vm, target, URL_FIELD_AUTH, roots[2]);
            host_start = (usize) at_sign + 1;
        }
        usize host_stop = non_host == -1 ? rest.length : (usize) non_host;
        if (host_stop < host_start) host_stop = host_start;
        // parseHost: portPattern /:[0-9]*$/ splits the port off the host.
        usize hostname_stop = host_stop;
        usize digits = host_stop;
        while (digits > host_start && rest.data[digits - 1] >= '0' && rest.data[digits - 1] <= '9') digits--;
        if (digits > host_start && rest.data[digits - 1] == ':') {
            if (digits < host_stop) {
                url_parse_set(vm, target, URL_FIELD_PORT, url_units_value(vm, rest.data + digits, host_stop - digits));
            }
            hostname_stop = digits - 1;
        }
        c16 *hostname = malloc((hostname_stop - host_start + 1) * sizeof(c16));
        if (hostname == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto done;
        }
        usize hostname_length = hostname_stop - host_start;
        memcpy(hostname, rest.data + host_start, hostname_length * sizeof(c16));
        if (non_host == -1) rest.length = 0;
        else url_units_drop_front(&rest, (usize) non_host);
        bool ipv6 = hostname_length > 0 && hostname[0] == '[' && hostname[hostname_length - 1] == ']';
        if (!ipv6) {
            // getHostname: the first '/', '\\', '#', '?' moves the tail into the path; ':' throws.
            for (usize i = 0; i < hostname_length; i++) {
                c16 code = hostname[i];
                if (code == ':') {
                    free(hostname);
                    usize input_length = 0;
                    byte *text = mal_string_to_utf8(mal_value_to_string(roots[1]), &input_length);
                    char message[512];
                    snprintf(message, sizeof message, "The argument 'url' %.*s. Received 'Invalid port in url'",
                        (int) (input_length > 400 ? 400 : input_length), text != nullptr ? text : "");
                    free(text);
                    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
                    goto done;
                }
                if (code == '/' || code == '\\' || code == '#' || code == '?') {
                    c16 slash = '/';
                    if (!url_units_prefix(&rest, hostname + i, hostname_length - i)
                        || !url_units_prefix(&rest, &slash, 1)) {
                        free(hostname);
                        mal_vm_throw_allocation_error(vm);
                        goto done;
                    }
                    hostname_length = i;
                    break;
                }
            }
        }
        if (hostname_length > 255) hostname_length = 0;
        for (usize i = 0; i < hostname_length; i++) {
            if (hostname[i] >= 'A' && hostname[i] <= 'Z') hostname[i] = (c16) (hostname[i] + 32);
        }
        roots[2] = url_units_value(vm, hostname, hostname_length);
        free(hostname);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (hostname_length > 0) {
            MalString *name = mal_value_to_string(roots[2]);
            const c16 *units = mal_string_code_units(name);
            usize length = mal_string_length(name);
            bool ascii = true;
            for (usize i = 0; i < length; i++) ascii = ascii && units[i] < 0x80;
            if (!ipv6 && !ascii) {
                roots[2] = url_domain_convert(vm, &roots[2], 1, false);
                if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
                name = mal_value_to_string(roots[2]);
                units = mal_string_code_units(name);
                length = mal_string_length(name);
            }
            bool forbidden = !ipv6 && length == 0;
            for (usize i = 0; i < length && !forbidden; i++) {
                c16 c = units[i];
                forbidden = c == 0 || c == '\t' || c == '\n' || c == '\r' || c == ' ' || c == '#' || c == '%'
                    || c == '/' || c == '<' || c == '>' || c == '?' || c == '@' || c == '\\' || c == '^' || c == '|'
                    || (!ipv6 && (c == ':' || c == '[' || c == ']'));
            }
            if (forbidden) {
                url_throw_invalid_url(vm, roots[1]);
                goto done;
            }
        }
        MalValue port = url_parse_get(vm, target, URL_FIELD_PORT);
        roots[3] = mal_value_is_truthy(port)
            ? url_concat(vm, roots[2], url_concat(vm, mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) ":")), port))
            : roots[2];
        url_parse_set(vm, target, URL_FIELD_HOST, roots[3]);
        if (ipv6) {
            MalString *name = mal_value_to_string(roots[2]);
            roots[2] = url_slice(vm, name, 1, mal_string_length(name) - 1);
            if (rest.length == 0 || rest.data[0] != '/') {
                c16 slash = '/';
                if (!url_units_prefix(&rest, &slash, 1)) {
                    mal_vm_throw_allocation_error(vm);
                    goto done;
                }
            }
        }
        url_parse_set(vm, target, URL_FIELD_HOSTNAME, roots[2]);
    }
    if (!hostless) {
        usize escaped = 0;
        for (usize i = 0; i < rest.length; i++) escaped += url_escaped_code(rest.data[i]) != nullptr;
        if (escaped > 0) {
            c16 *grown = malloc((rest.length + escaped * 2 + 1) * sizeof(c16));
            if (grown == nullptr) {
                mal_vm_throw_allocation_error(vm);
                goto done;
            }
            usize used = 0;
            for (usize i = 0; i < rest.length; i++) {
                const char *code = url_escaped_code(rest.data[i]);
                if (code == nullptr) {
                    grown[used++] = rest.data[i];
                } else {
                    for (int j = 0; j < 3; j++) grown[used++] = (c16) code[j];
                }
            }
            free(rest.data);
            rest.data = grown;
            rest.length = used;
        }
    }
    i64 question = -1, hash_index = -1;
    for (usize i = 0; i < rest.length; i++) {
        if (rest.data[i] == '#') {
            url_parse_set(vm, target, URL_FIELD_HASH, url_units_value(vm, rest.data + i, rest.length - i));
            hash_index = (i64) i;
            break;
        }
        if (rest.data[i] == '?' && question == -1) question = (i64) i;
    }
    if (question != -1) {
        usize stop = hash_index == -1 ? rest.length : (usize) hash_index;
        url_parse_set(vm, target, URL_FIELD_SEARCH, url_units_value(vm, rest.data + question, stop - (usize) question));
        if (!url_set_query(vm, target, rest.data + question + 1, stop - (usize) question - 1, parse_query)) goto done;
    } else if (parse_query) {
        url_set_empty_query(vm, target);
    }
    bool use_question = question != -1 && (hash_index == -1 || question < hash_index);
    i64 first = use_question ? question : hash_index;
    if (first == -1) {
        if (rest.length > 0) url_parse_set(vm, target, URL_FIELD_PATHNAME, url_units_value(vm, rest.data, rest.length));
    } else if (first > 0) {
        url_parse_set(vm, target, URL_FIELD_PATHNAME, url_units_value(vm, rest.data, (usize) first));
    }
    MalValue hostname_value = url_parse_get(vm, target, URL_FIELD_HOSTNAME);
    MalValue pathname_value = url_parse_get(vm, target, URL_FIELD_PATHNAME);
    if (proto && url_lower_protocol_is(lower_proto, lower_length, url_slashed_names, countof(url_slashed_names))
        && mal_value_is_truthy(hostname_value) && !mal_value_is_truthy(pathname_value)) {
        url_parse_set(vm, target, URL_FIELD_PATHNAME, mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "/")));
    }
    pathname_value = url_parse_get(vm, target, URL_FIELD_PATHNAME);
    MalValue search_value = url_parse_get(vm, target, URL_FIELD_SEARCH);
    if (mal_value_is_truthy(pathname_value) || mal_value_is_truthy(search_value)) {
        roots[2] = pathname_value;
        roots[3] = search_value;
        url_parse_set(vm, target, URL_FIELD_PATH, url_concat(vm, mal_value_is_truthy(roots[2]) ? roots[2] : mal_value_new_undefined(),
            mal_value_is_truthy(roots[3]) ? roots[3] : mal_value_new_undefined()));
    }
    roots[2] = url_format_legacy(vm, roots[0]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    url_parse_set(vm, target, URL_FIELD_HREF, roots[2]);
    result = roots[0];
done:
    free(rest.data);
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

static MalValue url_parse(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue roots[] = {url_new_instance(vm, vm->intrinsics[MAL_INTRINSIC_NODE_URL_PROTOTYPE])};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = url_parse_into(vm, (UrlParseTarget) {.object = roots[0], .fresh = true},
        argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 && mal_value_is_truthy(args[1]), argc > 2 && mal_value_is_truthy(args[2]));
    mal_gc_unroot(&root);
    return result;
}

static MalValue url_proto_parse(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return url_parse_into(vm, (UrlParseTarget) {.object = receiver},
        argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 && mal_value_is_truthy(args[1]), argc > 2 && mal_value_is_truthy(args[2]));
}

static MalValue url_ensure_legacy_constructor(MalVm *vm) {
    MalValue existing = vm->intrinsics[MAL_INTRINSIC_NODE_URL_CONSTRUCTOR];
    if (!mal_value_is_undefined(existing)) return existing;
    MalValue roots[] = {
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "Url"), 0, url_constructor);
    mal_native_function_object_set_constructor(constructor);
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    MalObject *prototype = mal_value_to_object(roots[0]);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, "prototype", roots[0], MAL_PROPERTY_WRITABLE);
    mal_intrinsic_define_data(vm, prototype, "constructor", roots[1], URL_METHOD);
    mal_intrinsic_define_method_n(vm, prototype, "resolve", 1, url_proto_resolve);
    mal_intrinsic_define_method_n(vm, prototype, "resolveObject", 1, url_proto_resolve_object);
    mal_intrinsic_define_method_n(vm, prototype, "format", 0, url_proto_format);
    mal_intrinsic_define_method_n(vm, prototype, "parse", 3, url_proto_parse);
    vm->intrinsics[MAL_INTRINSIC_NODE_URL_PROTOTYPE] = roots[0];
    vm->intrinsics[MAL_INTRINSIC_NODE_URL_CONSTRUCTOR] = roots[1];
    mal_gc_unroot(&root);
    return roots[1];
}

static void url_install_legacy_constructor(MalVm *vm, MalObject *module, const byte *key) {
    mal_intrinsic_define_data(vm, module, key, url_ensure_legacy_constructor(vm), URL_VISIBLE);
}

static void url_install_visible_method(
    MalVm *vm, MalObject *module, const byte *key, i32 length, MalNativeFunctionCallback callback) {
    MalValue method = mal_intrinsic_define_method_n(vm, module, key, length, callback);
    mal_intrinsic_define_data(vm, module, key, method, URL_VISIBLE);
}

static void url_install_legacy_method(
    MalVm *vm, MalObject *module, const byte *key, i32 length, MalNativeFunctionCallback callback,
    bool visible) {
    url_ensure_legacy_constructor(vm);
    if (visible) url_install_visible_method(vm, module, key, length, callback);
    else mal_intrinsic_define_method_n(vm, module, key, length, callback);
}

static void url_install_format(MalVm *vm, MalObject *module, const byte *key) {
    if (mal_web_url_ensure(vm) == nullptr) return;
    url_install_legacy_method(vm, module, key, 1, url_format, true);
}

static void url_install_web_method(
    MalVm *vm, MalObject *module, const byte *key, i32 length, MalNativeFunctionCallback callback) {
    if (mal_web_url_ensure(vm) == nullptr) return;
    url_install_visible_method(vm, module, key, length, callback);
}

static void url_install_web_constructor(
    MalVm *vm, MalObject *module, const byte *key, MalIntrinsic intrinsic) {
    if (mal_web_url_ensure(vm) == nullptr) return;
    mal_intrinsic_define_data(vm, module, key, vm->intrinsics[intrinsic], URL_VISIBLE);
}

static void url_install_pattern(MalVm *vm, MalObject *module, const byte *key) {
    MalObject *exports = mal_web_url_pattern_ensure(vm);
    if (exports != nullptr)
        mal_intrinsic_define_data(vm, module, key, mal_web_group_export(vm, exports, "URLPattern"), URL_VISIBLE);
}

static void url_install_http_options(MalVm *vm, MalObject *module, const byte *key) {
    MalValue method = mal_intrinsic_define_method_n(vm, module, key, 1, url_to_http_options);
    MalNativeFunctionObject *function = mal_value_to_native_function_object(method);
    mal_native_function_object_set_constructor(function);
    mal_native_function_object_set_handles_new_target_prototype(function);
    MalValue prototype = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &prototype, 1);
    mal_intrinsic_define_data(vm, (MalObject *) function, "prototype", prototype, MAL_PROPERTY_WRITABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(prototype), "constructor", method, URL_METHOD);
    mal_intrinsic_define_data(vm, module, key, method, URL_VISIBLE);
    mal_gc_unroot(&root);
}

#define URL_EXPORTS(X) \
    X(url_legacy_constructor, "Url", url_install_legacy_constructor) \
    X(url_parse, "parse", url_install_legacy_method, 3, url_parse, true) \
    X(url_format, "format", url_install_format) \
    X(url_path_to_file_url, "pathToFileURL", url_install_web_method, 1, url_path_to_file_url) \
    X(url_file_url_to_path, "fileURLToPath", url_install_web_method, 1, url_file_url_to_path) \
    X(url_constructor, "URL", url_install_web_constructor, MAL_INTRINSIC_URL_CONSTRUCTOR) \
    X(url_pattern_constructor, "URLPattern", url_install_pattern) \
    X(url_to_http_options, "urlToHttpOptions", url_install_http_options) \
    X(url_search_params_constructor, "URLSearchParams", url_install_web_constructor, MAL_INTRINSIC_URL_SEARCH_PARAMS_CONSTRUCTOR) \
    X(url_domain_to_ascii, "domainToASCII", mal_intrinsic_define_method_n, 1, url_domain_to_ascii) \
    X(url_resolve, "resolve", url_install_legacy_method, 2, url_module_resolve, false) \
    X(url_resolve_object, "resolveObject", url_install_legacy_method, 2, url_module_resolve_object, false) \
    X(url_domain_to_unicode, "domainToUnicode", mal_intrinsic_define_method_n, 1, url_domain_to_unicode)
MAL_DEFINE_NODE_EXPORTS(url, URL_EXPORTS)

void mal_host_install_node_url(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:url", slots, count)) return;
    if (mal_web_url_ensure(vm) == nullptr) return;
    MalValue value = vm->intrinsics[MAL_INTRINSIC_NODE_URL_MODULE];
    if (mal_value_is_undefined(value)) {
        MalObject *module = mal_intrinsic_new_object(vm);
        value = mal_value_from_object(module);
        MalRootSpan root;
        mal_gc_root(&root, &value, 1);
        URL_EXPORTS(MAL_NODE_EXPORT_INSTALL)
        vm->intrinsics[MAL_INTRINSIC_NODE_URL_MODULE] = value;
        mal_gc_unroot(&root);
    }
    mal_node_module_publish(vm, "node:url", slots, count, value);
}
