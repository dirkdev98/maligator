#include "builtin_members.h"
#include "web_fetch.h"
#include "web_fetch_body.h"

#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ascii.h"
#include "array_buffer_object.h"
#include "builtin_data_view.h"
#include "base64.h"
#include "entropy.h"
#include "builtin_date.h"
#include "builtin_iterator.h"
#include "builtin_json.h"
#include "builtin_promise.h"
#include "builtin_string.h"
#include "function_object.h"
#include "gc.h"
#include "gc_process.h"
#include "web_headers_object.h"
#include "web_blob_object.h"
#include "web_url_object.h"
#include "web_form_data_object.h"
#include "heap.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "http_mime.h"
#include "intrinsics.h"
#include "microtask.h"
#include "mal_url.h"
#include "maligator_http.h"
#include "object.h"
#include "object_ops.h"
#include "promise_object.h"
#include "property_store.h"
#include "web_readable_stream_object.h"
#include "web_request_object.h"
#include "web_events_object.h"
#include "web_response_object.h"
#include "web_url_object.h"
#include "server.h" // host: mal_http_server_start_stream_handler, mal_http_conn_respond
#include "utf8.h"
#include "typed_array_object.h"
#include "value.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h" // mal_vm_get_property
#include "web_surface.h"

const MalFetchStreamOps *mal_fetch_streams;

typedef struct MalFetchRequest MalFetchRequest;
static void mal_fetch_request_release(MalFetchRequest *req);
static bool mal_fetch_pending_settle(MalVm *vm, MalRequestObject *r);
static bool mal_fetch_pending_consume(
    MalVm *vm, MalValue self, MalFetchBodyConvert convert, MalValue *out);
static void mal_fetch_head_unlink(struct MalFetchHead *head);
static void mal_fetch_continue(MalFetchRequest *req);
static MalValue mal_fetch_served_signal(MalVm *vm, struct MalFetchHead *head);

/*
 * The reason phrase of a final status in the IANA HTTP Status Code Registry, which
 * RFC 9110 section 16.2.1 maintains, under its current names: 413 is Content Too Large
 * and 422 Unprocessable Content. A code without one, (Unused) or unregistered, gets an
 * empty phrase, which RFC 9112 permits; Node's "unknown" and Bun's "HM" would only
 * invent one.
 */
static const char *mal_fetch_reason(int status) {
    switch (status) {
        case 200: return "OK";
        case 201: return "Created";
        case 202: return "Accepted";
        case 203: return "Non-Authoritative Information";
        case 204: return "No Content";
        case 205: return "Reset Content";
        case 206: return "Partial Content";
        case 207: return "Multi-Status";
        case 208: return "Already Reported";
        case 226: return "IM Used";
        case 300: return "Multiple Choices";
        case 301: return "Moved Permanently";
        case 302: return "Found";
        case 303: return "See Other";
        case 304: return "Not Modified";
        case 305: return "Use Proxy";
        case 307: return "Temporary Redirect";
        case 308: return "Permanent Redirect";
        case 400: return "Bad Request";
        case 401: return "Unauthorized";
        case 402: return "Payment Required";
        case 403: return "Forbidden";
        case 404: return "Not Found";
        case 405: return "Method Not Allowed";
        case 406: return "Not Acceptable";
        case 407: return "Proxy Authentication Required";
        case 408: return "Request Timeout";
        case 409: return "Conflict";
        case 410: return "Gone";
        case 411: return "Length Required";
        case 412: return "Precondition Failed";
        case 413: return "Content Too Large";
        case 414: return "URI Too Long";
        case 415: return "Unsupported Media Type";
        case 416: return "Range Not Satisfiable";
        case 417: return "Expectation Failed";
        case 421: return "Misdirected Request";
        case 422: return "Unprocessable Content";
        case 423: return "Locked";
        case 424: return "Failed Dependency";
        case 425: return "Too Early";
        case 426: return "Upgrade Required";
        case 428: return "Precondition Required";
        case 429: return "Too Many Requests";
        case 431: return "Request Header Fields Too Large";
        case 451: return "Unavailable For Legal Reasons";
        case 500: return "Internal Server Error";
        case 501: return "Not Implemented";
        case 502: return "Bad Gateway";
        case 503: return "Service Unavailable";
        case 504: return "Gateway Timeout";
        case 505: return "HTTP Version Not Supported";
        case 506: return "Variant Also Negotiates";
        case 507: return "Insufficient Storage";
        case 508: return "Loop Detected";
        case 510: return "Not Extended";
        case 511: return "Network Authentication Required";
        default: return "";
    }
}

static bool mal_fetch_string_ascii_equal_ci(const MalString *string, const char *ascii) {
    return mal_string_equals_ascii_ci(string, ascii);
}

static byte *mal_fetch_utf8_encode(MalVm *vm, const MalString *string, usize *length) {
    byte *bytes = mal_string_to_utf8(string, length);
    if (bytes == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "UTF-8 allocation failed");
    }
    return bytes;
}

typedef enum MalFetchBufferSourceResult {
    MAL_FETCH_NOT_BUFFER_SOURCE,
    MAL_FETCH_BUFFER_SOURCE_OK,
    MAL_FETCH_BUFFER_SOURCE_ERROR,
} MalFetchBufferSourceResult;

/* Extract a validated BufferSource span. Detached and out-of-bounds views are
 * errors rather than empty bodies. Shared bytes come back as a private snapshot
 * in *owned, which the caller frees. */
static MalFetchBufferSourceResult mal_fetch_buffer_source(
    MalVm *vm, MalValue v, const byte **out, usize *out_len, byte **owned) {
    *owned = nullptr;
    MalBufferSourceSpan span;
    MalBufferSourceSpanStatus status = mal_buffer_source_span(v, &span);
    if (status == MAL_BUFFER_SOURCE_SPAN_NOT_BUFFER_SOURCE) {
        return MAL_FETCH_NOT_BUFFER_SOURCE;
    }
    if (status != MAL_BUFFER_SOURCE_SPAN_OK) {
        if (mal_value_is_array_buffer_object(v)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "BodyInit contains a detached ArrayBuffer");
        } else {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "BodyInit contains a detached or out-of-bounds view");
        }
        return MAL_FETCH_BUFFER_SOURCE_ERROR;
    }
    *out = mal_buffer_source_span_private(&span, owned);
    if (span.length > 0 && *out == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_FETCH_BUFFER_SOURCE_ERROR;
    }
    *out_len = span.length;
    return MAL_FETCH_BUFFER_SOURCE_OK;
}

static bool mal_fetch_name_is(const MalString *name, const char *ascii);

static bool mal_fetch_headers_have(MalHeadersObject *headers, const char *name) {
    for (i32 i = 0; i < headers->count; i++) {
        if (mal_fetch_name_is(headers->entries[i].name, name)) return true;
    }
    return false;
}

static void mal_fetch_default_content_type(
    MalVm *vm, MalHeadersObject *headers, const char *value) {
    if (value != nullptr && !mal_fetch_headers_have(headers, "content-type")) {
        mal_headers_append_bytes(vm, headers, "content-type", 12, value, strlen(value));
    }
}

static bool mal_fetch_to_byte_string(
    MalVm *vm, MalValue value, MalValue *out, const char *description) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return false;
    const c16 *units = mal_string_code_units(string);
    usize length = mal_string_length(string);
    for (usize i = 0; i < length; i++) {
        c16 unit = units[i];
        if (unit > 0xFF) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                description);
            return false;
        }
    }
    *out = mal_value_from_string(string);
    return true;
}

/* Web IDL unsigned short conversion: ToNumber, truncate, then modulo 2^16. */
static bool mal_fetch_to_uint16(MalVm *vm, MalValue value, u16 *out) {
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return false;
    if (!isfinite(number) || number == 0) {
        *out = 0;
        return true;
    }
    f64 wrapped = fmod(trunc(number), 65536.0);
    if (wrapped < 0) wrapped += 65536.0;
    *out = (u16) wrapped;
    return true;
}

/* Fresh ArrayBuffer holding a copy of bytes. */
static MalValue mal_fetch_new_array_buffer(MalVm *vm, const byte *data, usize len) {
    if (len > UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Body is too large for an ArrayBuffer");
        return mal_value_new_undefined();
    }
    MalObject *proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]);
    MalArrayBufferObject *ab =
        mal_array_buffer_object_new(&vm->heap, proto, (u32) len, (u32) len, false, false);
    if (len > 0 && ab->data == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "ArrayBuffer allocation failed");
        return mal_value_new_undefined();
    }
    if (len > 0) {
        memcpy(ab->data, data, len);
    }
    return mal_value_from_array_buffer_object(ab);
}

/* Fresh Uint8Array over a copy of bytes (buffer rooted across the view alloc). */
MalValue mal_fetch_new_uint8array(MalVm *vm, const byte *data, usize len) {
    if (len > UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Body is too large for a Uint8Array");
        return mal_value_new_undefined();
    }
    MalObject *ab_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]);
    MalArrayBufferObject *ab =
        mal_array_buffer_object_new(&vm->heap, ab_proto, (u32) len, (u32) len, false, false);
    if (len > 0 && ab->data == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Uint8Array allocation failed");
        return mal_value_new_undefined();
    }
    if (len > 0) {
        memcpy(ab->data, data, len);
    }
    MalValue buf = mal_value_from_array_buffer_object(ab);
    MalRootSpan rs;
    mal_gc_root(&rs, &buf, 1);
    MalObject *proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]);
    MalValue view = mal_value_from_typed_array_object(
        mal_typed_array_object_new(&vm->heap, proto, ab, MAL_TA_UINT8, 0, (u32) len, false));
    mal_gc_unroot(&rs);
    return view;
}

/* Resolve a value to a native Promise, returning the promise (or undefined on
 * failure). mal_promise_resolve_value roots its argument internally. */
static MalValue mal_fetch_resolve(MalVm *vm, MalValue value) {
    MalValue promise;
    return mal_promise_resolve_value(vm, value, &promise) ? promise : mal_value_new_undefined();
}

static MalValue mal_fetch_reject(MalVm *vm, MalValue reason) {
    MalValue roots[2] = {reason, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    roots[1] = mal_value_from_promise_object(mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    mal_promise_reject(vm, mal_value_to_promise_object(roots[1]), roots[0]);
    MalValue result = roots[1];
    mal_gc_unroot(&span);
    return result;
}

MalValue mal_fetch_reject_type_error(MalVm *vm) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Body is unusable: stream is locked or disturbed");
    MalValue error = vm->completion.value;
    vm->completion =
        (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    return mal_fetch_reject(vm, error);
}

static MalValue mal_fetch_reject_completion(MalVm *vm) {
    MalValue error = vm->completion.value;
    vm->completion =
        (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    return mal_fetch_reject(vm, error);
}

static bool mal_fetch_is_blob(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_BLOB_OBJECT);
}

static MalBlobObject *mal_fetch_to_blob(MalValue value) {
    return (MalBlobObject *) mal_value_to_heap(value);
}

static MalValue mal_fetch_from_blob(MalBlobObject *blob) {
    return mal_value_from_heap((MalHeapHeader *) blob);
}

static MalBlobObject *mal_blob_object_new(MalHeap *heap, MalObject *prototype,
    byte *bytes, usize length, char *type, usize type_length) {
    MalBlobObject *blob =
        mal_heap_alloc(heap, sizeof(MalBlobObject), MAL_HEAP_BLOB_OBJECT);
    mal_object_init(heap, &blob->object, MAL_HEAP_BLOB_OBJECT, prototype);
    blob->bytes = bytes;
    blob->length = length;
    blob->type = type;
    blob->type_length = type_length;
    return blob;
}

/* File keeps its name and lastModified under private symbols held in its functions' slots. */
static MalValue mal_file_private(MalValue self, MalValue symbol) {
    if (!mal_value_is_object(self)) return mal_value_new_undefined();
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(self), mal_key_from_value(symbol));
    return found.present ? found.desc.value : mal_value_new_undefined();
}


static void mal_file_initialize(
    MalVm *vm, MalValue file, MalValue name, f64 modified, MalValue constructor) {
    MalValue roots[] = {file, name, constructor};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *function = mal_value_to_native_function_object(roots[2]);
    MalPropertyDesc name_desc = mal_intrinsic_data_desc(roots[1], MAL_PROPERTY_NONE);
    mal_object_define_own(mal_value_to_object(roots[0]),
        mal_key_from_value(mal_native_function_object_get_slot(function, 0)), &name_desc);
    MalPropertyDesc modified_desc = mal_intrinsic_data_desc(mal_value_from_f64(modified), MAL_PROPERTY_NONE);
    mal_object_define_own(mal_value_to_object(roots[0]),
        mal_key_from_value(mal_native_function_object_get_slot(function, 1)), &modified_desc);
    mal_gc_unroot(&root);
}

static MalValue mal_file_from_owned(MalVm *vm, byte *bytes, usize length,
    char *type, usize type_length, MalString *name, f64 modified) {
    MalValue roots[] = {mal_value_from_string(name), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_fetch_from_blob(mal_blob_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FILE_PROTOTYPE]), bytes, length, type, type_length));
    mal_file_initialize(vm, roots[1], roots[0], modified,
        vm->intrinsics[MAL_INTRINSIC_FILE_CONSTRUCTOR]);
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue mal_file_from_blob(MalVm *vm, MalValue source, MalString *name, f64 modified) {
    MalValue roots[] = {source, mal_value_from_string(name), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalBlobObject *blob = mal_fetch_to_blob(roots[0]);
    byte *bytes = malloc(blob->length == 0 ? 1 : blob->length);
    char *type = malloc(blob->type_length + 1);
    if (bytes == nullptr || type == nullptr) {
        free(bytes);
        free(type);
        mal_vm_throw_allocation_error(vm);
    } else {
        if (blob->length > 0) memcpy(bytes, blob->bytes, blob->length);
        if (blob->type_length > 0) memcpy(type, blob->type, blob->type_length);
        type[blob->type_length] = 0;
        roots[2] = mal_file_from_owned(vm, bytes, blob->length, type, blob->type_length,
            mal_value_to_string(roots[1]), modified);
    }
    mal_gc_unroot(&root);
    return roots[2];
}

static void mal_blob_finalize(MalHeapHeader *cell) {
    MalBlobObject *blob = (MalBlobObject *) cell;
    free(blob->bytes);
    free(blob->type);
    blob->bytes = nullptr;
    blob->type = nullptr;
    blob->length = 0;
    blob->type_length = 0;
}

static bool mal_blob_append_bytes(
    MalVm *vm, byte **buffer, usize *length, usize *capacity,
    const byte *bytes, usize byte_length) {
    if (byte_length > SIZE_MAX - *length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Blob exceeds the supported size");
        return false;
    }
    usize required = *length + byte_length;
    if (required > *capacity) {
        usize next = *capacity == 0 ? 64 : *capacity;
        while (next < required) {
            if (next > SIZE_MAX / 2) {
                next = required;
                break;
            }
            next *= 2;
        }
        byte *grown = realloc(*buffer, next);
        if (grown == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        *buffer = grown;
        *capacity = next;
    }
    if (byte_length > 0) memcpy(*buffer + *length, bytes, byte_length);
    *length = required;
    return true;
}

static bool mal_blob_normalize_type(
    MalVm *vm, MalValue value, char **type_out, usize *length_out) {
    MalString *string = nullptr;
    if (!mal_value_is_undefined(value) && !mal_vm_to_string(vm, value, &string)) return false;
    usize length = string == nullptr ? 0 : mal_string_length(string);
    const c16 *units = string == nullptr ? nullptr : mal_string_code_units(string);
    for (usize i = 0; i < length; i++) {
        if (units[i] < 0x20 || units[i] > 0x7E) {
            length = 0;
            break;
        }
    }
    char *type = malloc(length + 1);
    if (type == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    for (usize i = 0; i < length; i++) {
        c16 unit = units[i];
        type[i] = (char) (unit >= 'A' && unit <= 'Z' ? unit + ('a' - 'A') : unit);
    }
    type[length] = '\0';
    *type_out = type;
    *length_out = length;
    return true;
}

static bool mal_fetch_is_form_data(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_FORM_DATA_OBJECT);
}

static MalFormDataObject *mal_fetch_to_form_data(MalValue value) {
    return (MalFormDataObject *) mal_value_to_heap(value);
}

static MalValue mal_fetch_from_form_data(MalFormDataObject *form_data) {
    return mal_value_from_heap((MalHeapHeader *) form_data);
}

static MalFormDataObject *mal_form_data_new(MalHeap *heap, MalObject *prototype) {
    MalFormDataObject *form_data =
        mal_heap_alloc(heap, sizeof(MalFormDataObject), MAL_HEAP_FORM_DATA_OBJECT);
    mal_object_init(heap, &form_data->object, MAL_HEAP_FORM_DATA_OBJECT, prototype);
    form_data->entries = nullptr;
    form_data->count = 0;
    form_data->capacity = 0;
    return form_data;
}

static void mal_form_data_finalize(MalHeapHeader *cell) {
    MalFormDataObject *form_data = (MalFormDataObject *) cell;
    free(form_data->entries);
    form_data->entries = nullptr;
    form_data->count = 0;
    form_data->capacity = 0;
}

static void mal_form_data_trace(MalHeapHeader *cell) {
    MalFormDataObject *form_data = (MalFormDataObject *) cell;
    for (i32 i = 0; i < form_data->count; i++) {
        MalFormDataEntry *entry = &form_data->entries[i];
        mal_gc_mark_value(mal_value_from_string(entry->name));
        mal_gc_mark_value(entry->value);
        if (entry->filename != nullptr) {
            mal_gc_mark_value(mal_value_from_string(entry->filename));
        }
    }
}

static bool mal_form_data_append_entry(MalVm *vm, MalFormDataObject *form_data,
    MalString *name, MalValue value, MalString *filename) {
    if (form_data->count == form_data->capacity) {
        i32 next = form_data->capacity == 0 ? 8 : form_data->capacity * 2;
        MalFormDataEntry *grown = realloc(
            form_data->entries, sizeof(MalFormDataEntry) * (usize) next);
        if (grown == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        form_data->entries = grown;
        form_data->capacity = next;
    }
    MalFormDataEntry *entry = &form_data->entries[form_data->count++];
    entry->name = name;
    entry->value = value;
    entry->filename = filename;
    mal_gc_card(&form_data->object.header, mal_value_from_string(name));
    mal_gc_card(&form_data->object.header, value);
    if (filename != nullptr) {
        mal_gc_card(&form_data->object.header, mal_value_from_string(filename));
    }
    return true;
}

#define MAL_FORM_DATA_CONTENT_TYPE_CAPACITY 128

static bool mal_form_data_append_string(MalVm *vm, byte **buffer, usize *length,
    usize *capacity, MalString *string) {
    usize encoded_length;
    byte *encoded = mal_fetch_utf8_encode(vm, string, &encoded_length);
    if (encoded == nullptr) return false;
    bool ok = mal_blob_append_bytes(
        vm, buffer, length, capacity, encoded, encoded_length);
    free(encoded);
    return ok;
}

static bool mal_form_data_append_quoted(MalVm *vm, byte **buffer, usize *length,
    usize *capacity, MalString *string) {
    usize encoded_length;
    byte *encoded = mal_fetch_utf8_encode(vm, string, &encoded_length);
    if (encoded == nullptr) return false;
    bool ok = true;
    for (usize i = 0; i < encoded_length; i++) {
        const char *replacement = encoded[i] == '\r' ? "%0D"
            : encoded[i] == '\n' ? "%0A" : encoded[i] == '"' ? "%22" : nullptr;
        if (replacement != nullptr) {
            if (!mal_blob_append_bytes(vm, buffer, length, capacity,
                    (const byte *) replacement, 3)) {
                ok = false;
                break;
            }
            continue;
        }
        if (!mal_blob_append_bytes(
                vm, buffer, length, capacity, &encoded[i], 1)) {
            ok = false;
            break;
        }
    }
    free(encoded);
    return ok;
}

static byte *mal_form_data_serialize(
    MalVm *vm, MalValue value, usize *length_out, char *content_type) {
    MalFormDataObject *form_data = mal_fetch_to_form_data(value);
    byte random[16];
    if (mal_host_entropy(random, sizeof(random)) != 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unable to generate a multipart boundary");
        return nullptr;
    }
    char boundary[64] = "----formdata-";
    usize prefix = strlen(boundary);
    static const char hex[] = "0123456789abcdef";
    for (usize i = 0; i < sizeof(random); i++) {
        boundary[prefix + i * 2] = hex[(u8) random[i] >> 4];
        boundary[prefix + i * 2 + 1] = hex[(u8) random[i] & 15];
    }
    boundary[prefix + sizeof(random) * 2] = 0;
    snprintf(content_type, MAL_FORM_DATA_CONTENT_TYPE_CAPACITY, "multipart/form-data; boundary=%s", boundary);
    byte *buffer = nullptr;
    usize length = 0;
    usize capacity = 0;
    for (i32 i = 0; i < form_data->count; i++) {
        MalFormDataEntry *entry = &form_data->entries[i];
        if (!mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                (const byte *) "--", 2)
            || !mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                (const byte *) boundary, strlen(boundary))
            || !mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                (const byte *) "\r\nContent-Disposition: form-data; name=\"",
                strlen("\r\nContent-Disposition: form-data; name=\""))
            || !mal_form_data_append_quoted(
                vm, &buffer, &length, &capacity, entry->name)
            || !mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                (const byte *) "\"", 1)) {
            goto serialize_error;
        }
        if (mal_fetch_is_blob(entry->value)) {
            MalBlobObject *blob = mal_fetch_to_blob(entry->value);
            if (!mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                    (const byte *) "; filename=\"", strlen("; filename=\""))
                || !mal_form_data_append_quoted(
                    vm, &buffer, &length, &capacity, entry->filename)
                || !mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                    (const byte *) "\"\r\nContent-Type: ",
                    strlen("\"\r\nContent-Type: "))
                || !mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                    (const byte *) (blob->type_length > 0
                        ? blob->type : "application/octet-stream"),
                    blob->type_length > 0 ? blob->type_length : 24)
                || !mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                    (const byte *) "\r\n\r\n", 4)
                || !mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                    blob->bytes, blob->length)) {
                goto serialize_error;
            }
        } else if (!mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                (const byte *) "\r\n\r\n", 4)
            || !mal_form_data_append_string(vm, &buffer, &length, &capacity,
                mal_value_to_string(entry->value))) {
            goto serialize_error;
        }
        if (!mal_blob_append_bytes(vm, &buffer, &length, &capacity,
                (const byte *) "\r\n", 2)) goto serialize_error;
    }
    if (!mal_blob_append_bytes(vm, &buffer, &length, &capacity,
            (const byte *) "--", 2)
        || !mal_blob_append_bytes(vm, &buffer, &length, &capacity,
            (const byte *) boundary, strlen(boundary))
        || !mal_blob_append_bytes(vm, &buffer, &length, &capacity,
            (const byte *) "--\r\n", 4)) {
        goto serialize_error;
    }
    *length_out = length;
    return buffer;

serialize_error:
    free(buffer);
    return nullptr;
}

static void mal_form_data_release_entry(const MalFormDataEntry *entry) {
    mal_gc_write_barrier(mal_value_from_string(entry->name));
    mal_gc_write_barrier(entry->value);
    if (entry->filename != nullptr) {
        mal_gc_write_barrier(mal_value_from_string(entry->filename));
    }
}

static MalFormDataObject *mal_form_data_this(MalVm *vm, MalValue self) {
    if (mal_fetch_is_form_data(self)) return mal_fetch_to_form_data(self);
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "FormData method called on incompatible receiver");
    return nullptr;
}

static bool mal_form_data_convert_entry(MalVm *vm, const MalValue *args, i32 argc,
    MalValue roots[3], MalString **filename_out) {
    if (argc < 2) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "FormData entry requires a name and value");
        return false;
    }
    MalString *name;
    if (!mal_vm_to_string(vm, args[0], &name)) return false;
    roots[0] = mal_value_from_string(name);
    *filename_out = nullptr;
    if (mal_fetch_is_blob(args[1])) {
        roots[1] = args[1];
        MalNativeFunctionObject *file_constructor = mal_value_to_native_function_object(
            vm->intrinsics[MAL_INTRINSIC_FILE_CONSTRUCTOR]);
        MalValue original_name = mal_file_private(roots[1],
            mal_native_function_object_get_slot(file_constructor, 0));
        bool is_file = mal_value_is_string(original_name);
        bool has_filename = argc >= 3 && !mal_value_is_undefined(args[2]);
        MalString *filename;
        if (has_filename) {
            if (!mal_vm_to_string(vm, args[2], &filename)) return false;
        } else if (is_file) {
            filename = mal_value_to_string(original_name);
        } else {
            filename = mal_string_new_ascii(&vm->heap, "blob", 4);
        }
        roots[2] = mal_value_from_string(filename);
        *filename_out = filename;
        if (!is_file || has_filename) {
            MalValue modified = is_file ? mal_file_private(roots[1],
                mal_native_function_object_get_slot(file_constructor, 1)) : mal_value_new_undefined();
            roots[1] = mal_file_from_blob(vm, roots[1], filename,
                mal_ops_is_number(modified) ? mal_ops_number_as_f64(modified) : trunc(mal_date_now_ms()));
        }
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    if (argc >= 3) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "FormData values with a filename must be a Blob");
        return false;
    }
    MalString *value;
    if (!mal_vm_to_string(vm, args[1], &value)) return false;
    roots[1] = mal_value_from_string(value);
    return true;
}

static MalValue mal_form_data_constructor(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) callee;
    if (!mal_value_is_object(nt)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "FormData constructor requires new");
        return mal_value_new_undefined();
    }
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, nt, MAL_INTRINSIC_FORM_DATA_PROTOTYPE, &prototype)) {
        return mal_value_new_undefined();
    }
    return mal_fetch_from_form_data(mal_form_data_new(&vm->heap, prototype));
}

static MalValue mal_form_data_append(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalFormDataObject *form_data = mal_form_data_this(vm, self);
    if (form_data == nullptr) return mal_value_new_undefined();
    MalValue roots[3] = {
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalString *filename;
    bool converted = mal_form_data_convert_entry(vm, args, argc, roots, &filename);
    if (converted) {
        (void) mal_form_data_append_entry(vm, form_data,
            mal_value_to_string(roots[0]), roots[1], filename);
    }
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static bool mal_form_data_name(MalVm *vm, const MalValue *args, i32 argc, MalString **out) {
    if (argc < 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "FormData operation requires a name");
        return false;
    }
    return mal_vm_to_string(vm, args[0], out);
}

static MalValue mal_form_data_delete(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalFormDataObject *form_data = mal_form_data_this(vm, self);
    MalString *name;
    if (form_data == nullptr || !mal_form_data_name(vm, args, argc, &name)) {
        return mal_value_new_undefined();
    }
    i32 write = 0;
    for (i32 read = 0; read < form_data->count; read++) {
        MalFormDataEntry entry = form_data->entries[read];
        if (mal_string_equals(entry.name, name)) {
            mal_form_data_release_entry(&entry);
        } else {
            if (write != read) form_data->entries[write] = entry;
            write++;
        }
    }
    form_data->count = write;
    return mal_value_new_undefined();
}

static MalValue mal_form_data_get(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalFormDataObject *form_data = mal_form_data_this(vm, self);
    MalString *name;
    if (form_data == nullptr || !mal_form_data_name(vm, args, argc, &name)) {
        return mal_value_new_undefined();
    }
    for (i32 i = 0; i < form_data->count; i++) {
        if (mal_string_equals(form_data->entries[i].name, name)) {
            return form_data->entries[i].value;
        }
    }
    return mal_value_new_null();
}

static MalValue mal_form_data_get_all(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalFormDataObject *form_data = mal_form_data_this(vm, self);
    MalString *name;
    if (form_data == nullptr || !mal_form_data_name(vm, args, argc, &name)) {
        return mal_value_new_undefined();
    }
    MalArrayObject *values = mal_intrinsic_new_array(vm, 0);
    u32 index = 0;
    for (i32 i = 0; i < form_data->count; i++) {
        if (mal_string_equals(form_data->entries[i].name, name)) {
            mal_array_object_store(values, mal_key_index(index++), form_data->entries[i].value);
        }
    }
    return mal_value_from_array_object(values);
}

static MalValue mal_form_data_has(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalValue value = mal_form_data_get(vm, self, args, argc, nt, callee);
    return vm->completion.kind == MAL_COMPLETION_NORMAL
        ? mal_value_new_boolean(!mal_value_is_null(value)) : mal_value_new_undefined();
}

static MalValue mal_form_data_set(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalFormDataObject *form_data = mal_form_data_this(vm, self);
    if (form_data == nullptr) return mal_value_new_undefined();
    MalValue roots[3] = {
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalString *filename;
    if (!mal_form_data_convert_entry(vm, args, argc, roots, &filename)) {
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    MalString *name = mal_value_to_string(roots[0]);
    i32 first = -1;
    i32 write = 0;
    for (i32 read = 0; read < form_data->count; read++) {
        MalFormDataEntry entry = form_data->entries[read];
        if (mal_string_equals(entry.name, name)) {
            if (first < 0) {
                first = write++;
                mal_form_data_release_entry(&entry);
            } else {
                mal_form_data_release_entry(&entry);
            }
        } else {
            if (write != read) form_data->entries[write] = entry;
            write++;
        }
    }
    form_data->count = write;
    if (first < 0) {
        (void) mal_form_data_append_entry(vm, form_data, name, roots[1], filename);
    } else {
        form_data->entries[first] = (MalFormDataEntry) {
            .name = name, .value = roots[1], .filename = filename};
        mal_gc_card(&form_data->object.header, roots[0]);
        mal_gc_card(&form_data->object.header, roots[1]);
        if (filename != nullptr) mal_gc_card(&form_data->object.header, roots[2]);
    }
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static bool mal_fetch_body_from_value(MalValue value, MalFetchBody *body) {
    if (mal_value_is_response_object(value)) {
        MalResponseObject *response = mal_value_to_response_object(value);
        *body = (MalFetchBody) {
            .owner = &response->object,
            .bytes = response->body,
            .length = response->body_len,
            .stream = &response->body_stream,
            .used = &response->body_used,
        };
        return true;
    }
    if (mal_value_is_request_object(value)) {
        MalRequestObject *request = mal_value_to_request_object(value);
        *body = (MalFetchBody) {
            .owner = &request->object,
            .bytes = request->body,
            .length = request->body_len,
            .stream = &request->body_stream,
            .used = &request->body_used,
        };
        return true;
    }
    return false;
}

static MalValue mal_fetch_body_stream(MalVm *vm, MalValue owner, MalFetchBody *body) {
    if (!mal_value_is_undefined(*body->stream)) return *body->stream;
    if (body->bytes == nullptr) return mal_value_new_null();
    if (mal_fetch_streams->ensure(vm) == nullptr) return mal_value_new_undefined();
    MalValue roots[] = {owner, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    roots[1] = mal_fetch_streams->from_bytes(vm, body->bytes, body->length);
    if (vm->completion.kind != MAL_COMPLETION_NORMAL ||
        (*body->used && !mal_fetch_streams->consume(vm, roots[1]))) {
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    *body->stream = roots[1];
    mal_gc_card(&body->owner->header, roots[1]);
    mal_gc_unroot(&span);
    return roots[1];
}

/* ---------------------------------------------------------------------------
 * Response object.
 * --------------------------------------------------------------------------- */

MalResponseObject *mal_response_object_new(
    MalHeap *heap, MalObject *prototype, i32 status, byte *body, usize body_len) {
    MalResponseObject *r = mal_heap_alloc(heap, sizeof(MalResponseObject), MAL_HEAP_RESPONSE_OBJECT);
    mal_object_init(heap, &r->object, MAL_HEAP_RESPONSE_OBJECT, prototype);
    r->status = status;
    r->status_text = mal_value_new_undefined();
    r->headers = mal_value_new_undefined();
    r->body = body;
    r->body_len = body_len;
    r->body_charge = body == nullptr ? 0 : body_len == 0 ? 1 : body_len;
    mal_heap_charge_external(heap, r->body_charge);
    r->body_stream = mal_value_new_undefined();
    r->body_used = false;
    r->url = mal_value_new_undefined();
    r->redirected = false;
    return r;
}

static void mal_response_finalize(MalHeapHeader *cell) {
    MalResponseObject *r = (MalResponseObject *) cell;
    if (r->body != nullptr) {
        free(r->body);
        r->body = nullptr;
    }
    mal_gc_process_release(r->body_charge);
    r->body_charge = 0;
}

static void mal_response_trace(MalHeapHeader *cell) {
    MalResponseObject *response = (MalResponseObject *) cell;
    mal_gc_mark_value(response->status_text);
    mal_gc_mark_value(response->headers);
    mal_gc_mark_value(response->body_stream);
    mal_gc_mark_value(response->url);
}

/* Get(dict, name) for a dictionary member name that %Object.prototype% does not define.
 * A plain dictionary object inheriting straight from an unmodified %Object.prototype%
 * answers from its own shaped slots; anything else takes the full [[Get]]. */
static bool mal_fetch_dictionary_member(
    MalVm *vm, MalValue dict, const char *name, MalValue *out) {
    if (mal_value_is_heap_type(dict, MAL_HEAP_OBJECT) && mal_vm_watched_objects_intact(vm)) {
        const MalObject *object = mal_value_to_object(dict);
        if (!object->is_arguments && mal_object_overflow(object) == nullptr &&
            mal_object_prototype(object) ==
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])) {
            MalPropertyLookup own = mal_object_get_own_static(vm, object, (const byte *) name);
            *out = own.present ? own.desc.value : mal_value_new_undefined();
            return true;
        }
    }
    return mal_vm_get_property(
        vm, dict, mal_intrinsic_static_string_key(vm, (const byte *) name), out);
}

static bool mal_response_read_init(MalVm *vm, MalValue value, i32 *status,
    MalHeadersInit *headers, MalValue *status_text) {
    if (mal_value_is_nil(value)) return true;
    if (!mal_value_is_object(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response init must be a dictionary");
        return false;
    }
    MalValue roots[2] = {value, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    bool ok = mal_fetch_dictionary_member(vm, roots[0], "headers", &roots[1])
        && mal_headers_init_convert(vm, roots[1], headers)
        && mal_fetch_dictionary_member(vm, roots[0], "status", &roots[1]);
    if (ok && !mal_value_is_undefined(roots[1])) {
        u16 converted;
        ok = mal_fetch_to_uint16(vm, roots[1], &converted);
        if (ok) *status = converted;
    }
    if (ok) {
        ok = mal_fetch_dictionary_member(vm, roots[0], "statusText", &roots[1]);
        if (ok && !mal_value_is_undefined(roots[1])) {
            ok = mal_fetch_to_byte_string(vm, roots[1], status_text, "Response statusText is not a ByteString");
        }
    }
    mal_gc_unroot(&span);
    return ok;
}

static bool mal_response_validate_init(MalVm *vm, i32 status, MalValue status_text) {
    if (status < 200 || status > 599) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Response status must be between 200 and 599");
        return false;
    }
    MalStringIterator iterator;
    MalStringSegment segment;
    MalString *text = mal_value_to_string(status_text);
    mal_string_iterator_init(&iterator, text, 0, mal_string_length(text));
    bool valid = true;
    while (valid && mal_string_iterator_next(&iterator, &segment)) {
        for (usize i = 0; i < segment.length; i++) {
            c16 unit = segment.latin1 ? segment.latin1_units[i] : segment.utf16_units[i];
            if ((unit < 0x20 && unit != '\t') || unit == 0x7F) {
                valid = false;
                break;
            }
        }
    }
    mal_string_iterator_dispose(&iterator);
    if (!valid) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response statusText is not a valid reason phrase");
    }
    return valid;
}

// For a Node stream, stream.isDisturbed() reads only these public flags. Probing them
// here rather than through node:stream keeps that module out of programs without it.
static bool mal_fetch_node_body_disturbed(MalVm *vm, MalValue body) {
    static const char *flags[] = {"readableDidRead", "readableAborted"};
    for (usize i = 0; i < countof(flags); i++) {
        MalValue flag;
        if (!mal_vm_get_property(vm, body,
                mal_intrinsic_static_string_key(vm, (const byte *) flags[i]), &flag))
            return false;
        if (mal_value_is_truthy(flag)) return true;
    }
    return false;
}

static MalValue mal_fetch_node_iterable(MalVm *vm, MalValue value) {
    MalValue roots[] = {value, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_object(roots[0]) && mal_vm_get_property(vm, roots[0],
            mal_key_from_value(vm->intrinsics[MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR]), &roots[1])
        && mal_value_is_callable(roots[1])) {
        if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_static_string_key(vm, (const byte *) "locked"), &roots[1]))
            goto done;
        bool disturbed = mal_fetch_node_body_disturbed(vm, roots[0]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (mal_value_is_truthy(roots[1]) || disturbed) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "BodyInit is locked or disturbed");
            goto done;
        }
        roots[2] = mal_fetch_streams->from_node_body(vm, roots[0]);
    }
done:
    mal_gc_unroot(&root);
    return roots[2];
}

static bool mal_fetch_convert_body_init(MalVm *vm, MalValue value, MalValue *out) {
    if (mal_value_is_nil(value)) return true;
    if (mal_readable_stream_is_stream(value) || mal_fetch_is_form_data(value)
        || mal_fetch_is_blob(value) || mal_value_is_url_search_params_object(value)) {
        *out = value;
        return true;
    }
    MalArrayBufferObject *buffer = nullptr;
    bool direct_buffer = mal_value_is_array_buffer_object(value);
    if (direct_buffer) buffer = mal_value_to_array_buffer_object(value);
    else if (mal_value_is_typed_array_object(value)) buffer = mal_value_to_typed_array_object(value)->buffer;
    else if (mal_value_is_data_view_object(value)) buffer = mal_value_to_data_view_object(value)->buffer;
    if (buffer != nullptr) {
        if (!buffer->shared) {
            *out = value;
            return true;
        }
        if (!direct_buffer && !vm->host_node) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "BodyInit cannot use a SharedArrayBuffer-backed view");
            return false;
        }
        // BodyInit has no SharedArrayBuffer member. Node also converts shared views as strings.
    } else if (vm->host_node && mal_fetch_streams != nullptr && mal_value_is_object(value)) {
        *out = mal_fetch_node_iterable(vm, value);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
        if (!mal_value_is_undefined(*out)) return true;
    }
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return false;
    *out = mal_value_from_string(string);
    return true;
}

typedef struct {
    byte *bytes;
    usize length;
    const char *type;
    char form_type[MAL_FORM_DATA_CONTENT_TYPE_CAPACITY];
} MalFetchExtractedBody;

static bool mal_fetch_extract_body_init(MalVm *vm, MalValue value, MalFetchExtractedBody *out) {
    if (mal_value_is_undefined(value)) return true;
    if (mal_readable_stream_is_stream(value)) {
        if (!mal_readable_stream_is_locked(value) && !mal_readable_stream_is_disturbed(value)) return true;
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream BodyInit is locked or disturbed");
        return false;
    }
    if (mal_fetch_is_form_data(value)) {
        out->bytes = vm->form_data_serialize(vm, value, &out->length, out->form_type);
        out->type = out->form_type;
        return out->bytes != nullptr;
    }
    if (mal_value_is_url_search_params_object(value)) {
        MalValue serialized = mal_url_search_params_serialized(vm, mal_value_to_url_search_params_object(value));
        if (!mal_value_is_string(serialized)) return false;
        out->type = "application/x-www-form-urlencoded;charset=UTF-8";
        out->bytes = mal_fetch_utf8_encode(vm, mal_value_to_string(serialized), &out->length);
        return out->bytes != nullptr;
    }
    if (mal_value_is_string(value)) {
        out->type = "text/plain;charset=UTF-8";
        out->bytes = mal_fetch_utf8_encode(vm, mal_value_to_string(value), &out->length);
        return out->bytes != nullptr;
    }
    const byte *bytes;
    if (mal_fetch_is_blob(value)) {
        MalBlobObject *blob = mal_fetch_to_blob(value);
        bytes = blob->bytes;
        out->length = blob->length;
        out->type = blob->type_length > 0 ? blob->type : nullptr;
    } else {
        MalFetchBufferSourceResult result = mal_fetch_buffer_source(vm, value, &bytes, &out->length, &out->bytes);
        if (result != MAL_FETCH_BUFFER_SOURCE_OK) return false;
        if (out->bytes != nullptr) return true;
    }
    out->bytes = malloc(out->length == 0 ? 1 : out->length);
    if (out->bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    if (out->length > 0) memcpy(out->bytes, bytes, out->length);
    return true;
}

static MalValue mal_response_constructor(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee) {
    (void) this_value;
    (void) callee;

    i32 status = 200;
    MalValue roots[] = {
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_from_string(mal_string_new_ascii(&vm->heap, "", 0)),
        mal_value_new_undefined(),
    };
    MalRootSpan rs;
    mal_gc_root(&rs, roots, countof(roots));
    MalFetchExtractedBody body = {0};
    MalResponseObject *response = nullptr;
    MalHeadersInit headers;
    mal_headers_init_begin(&headers);
    if ((arg_count >= 1 && !mal_fetch_convert_body_init(vm, args[0], &roots[3]))
        || !mal_response_read_init(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(),
            &status, &headers, &roots[2])
        || !mal_fetch_extract_body_init(vm, roots[3], &body)
        || !mal_response_validate_init(vm, status, roots[2])) {
        goto response_error;
    }
    if (!mal_value_is_undefined(roots[3]) && (status == 204 || status == 205 || status == 304)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Response status cannot have a body");
        goto response_error;
    }

    MalObject *proto;
    if (!mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_RESPONSE_PROTOTYPE, &proto)) {
        goto response_error;
    }
    response = mal_response_object_new(&vm->heap, proto, status, body.bytes, body.length);
    roots[1] = mal_value_from_response_object(response);
    if (mal_readable_stream_is_stream(roots[3])) {
        response->body_stream = roots[3];
        mal_gc_card(&response->object.header, roots[3]);
    }
    response->headers = mal_value_from_headers_object(mal_headers_from_converted_init(vm, &headers));
    if (vm->completion.kind != MAL_COMPLETION_NORMAL) goto response_error;
    response->status_text = roots[2];
    mal_fetch_default_content_type(
        vm, mal_value_to_headers_object(response->headers), body.type);
    if (vm->completion.kind != MAL_COMPLETION_NORMAL) goto response_error;
    MalValue result = roots[1];
    mal_headers_init_end(&headers);
    mal_gc_unroot(&rs);
    return result;

response_error:
    if (response == nullptr) free(body.bytes);
    mal_headers_init_end(&headers);
    mal_gc_unroot(&rs);
    return mal_value_new_undefined();
}

/* --- Response read side (a received/constructed Response is read via these). --- */

static MalResponseObject *mal_response_this(MalValue self) {
    return mal_value_is_response_object(self) ? mal_value_to_response_object(self) : nullptr;
}

static MalValue mal_fetch_body_string_impl(
    MalVm *vm, const MalFetchBody *body, bool strip_bom) {
    if (body->bytes == nullptr || body->length == 0) {
        return mal_value_from_string(mal_string_new_ascii(&vm->heap, "", 0));
    }
    usize offset = strip_bom && body->length >= 3 &&
        (u8) body->bytes[0] == 0xef && (u8) body->bytes[1] == 0xbb &&
        (u8) body->bytes[2] == 0xbf ? 3 : 0;
    MalUtf8DecodeStatus status;
    MalString *string = mal_string_from_utf8_report(
        &vm->heap, body->bytes + offset, body->length - offset, nullptr, &status);
    if (string == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            status == MAL_UTF8_DECODE_LENGTH_OVERFLOW
                ? "Body text exceeds the string length limit" : "Body text allocation failed");
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

static MalValue mal_fetch_body_string(MalVm *vm, const MalFetchBody *body) {
    return mal_fetch_body_string_impl(vm, body, true);
}

static MalValue mal_blob_constructor(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) callee;
    if (!mal_value_is_object(nt)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Blob constructor requires new");
        return mal_value_new_undefined();
    }

    byte *bytes = nullptr;
    usize length = 0;
    usize capacity = 0;
    if (argc >= 1 && !mal_value_is_undefined(args[0])) {
        MalIteratorRecord record;
        if (!mal_vm_get_iterator(vm, args[0], &record)) goto blob_error;
        MalValue part = mal_value_new_undefined();
        MalRootSpan iterator_span, part_span;
        mal_gc_root(&iterator_span, &record.iterator, 2);
        mal_gc_root(&part_span, &part, 1);
        bool ok = false;
        while (true) {
            bool done;
            if (!mal_vm_iterator_step(vm, &record, &part, &done)) break;
            if (done) {
                ok = true;
                break;
            }
            if (mal_fetch_is_blob(part)) {
                MalBlobObject *source = mal_fetch_to_blob(part);
                if (!mal_blob_append_bytes(vm, &bytes, &length, &capacity,
                        source->bytes, source->length)) break;
                continue;
            }
            const byte *source_bytes;
            usize source_length;
            byte *source_owned;
            MalFetchBufferSourceResult source_result =
                mal_fetch_buffer_source(vm, part, &source_bytes, &source_length, &source_owned);
            if (source_result == MAL_FETCH_BUFFER_SOURCE_ERROR) break;
            if (source_result == MAL_FETCH_BUFFER_SOURCE_OK) {
                bool appended = mal_blob_append_bytes(vm, &bytes, &length, &capacity,
                    source_bytes, source_length);
                free(source_owned);
                if (!appended) break;
                continue;
            }
            MalString *string;
            if (!mal_vm_to_string(vm, part, &string)) break;
            usize encoded_length;
            byte *encoded = mal_fetch_utf8_encode(vm, string, &encoded_length);
            if (encoded == nullptr) break;
            bool appended = mal_blob_append_bytes(
                vm, &bytes, &length, &capacity, encoded, encoded_length);
            free(encoded);
            if (!appended) break;
        }
        mal_gc_unroot(&part_span);
        mal_gc_unroot(&iterator_span);
        if (!ok) goto blob_error;
    }

    char *type = nullptr;
    usize type_length = 0;
    MalValue type_value = mal_value_new_undefined();
    if ((argc >= 2 && mal_value_is_object(args[1]) &&
            !mal_vm_get_property(vm, args[1], mal_intrinsic_string_key(vm, "type"), &type_value)) ||
            !mal_blob_normalize_type(vm, type_value, &type, &type_length)) {
        goto blob_error;
    }
    if (bytes == nullptr) {
        bytes = malloc(1);
        if (bytes == nullptr) {
            free(type);
            mal_vm_throw_allocation_error(vm);
            goto blob_error;
        }
    }
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, nt, MAL_INTRINSIC_BLOB_PROTOTYPE, &prototype)) {
        free(type);
        goto blob_error;
    }
    return mal_fetch_from_blob(mal_blob_object_new(
        &vm->heap, prototype, bytes, length, type, type_length));

blob_error:
    free(bytes);
    return mal_value_new_undefined();
}

static MalBlobObject *mal_blob_this(MalVm *vm, MalValue self) {
    if (mal_fetch_is_blob(self)) return mal_fetch_to_blob(self);
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Blob method called on incompatible receiver");
    return nullptr;
}

static MalValue mal_blob_get_size(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalBlobObject *blob = mal_blob_this(vm, self);
    return blob != nullptr
        ? mal_value_from_f64((f64) blob->length) : mal_value_new_undefined();
}

static MalValue mal_blob_get_type(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalBlobObject *blob = mal_blob_this(vm, self);
    return blob != nullptr
        ? mal_value_from_string(mal_string_new_ascii(
            &vm->heap, blob->type, blob->type_length))
        : mal_value_new_undefined();
}

static bool mal_blob_slice_bound(MalVm *vm, MalValue value, usize length, usize *bound) {
    if (mal_value_is_undefined(value)) return true;
    f64 n;
    if (!mal_vm_to_number(vm, value, &n)) return false;
    if (isnan(n)) n = 0;
    // Web IDL [Clamp] rounds halfway values to the even integer before indexing.
    f64 index = floor(n);
    if (n - index > 0.5 || (n - index == 0.5 && fmod(index, 2.0) != 0)) index++;
    if (index < 0) *bound = -index >= (f64) length ? 0 : length - (usize) -index;
    else *bound = index >= (f64) length ? length : (usize) index;
    return true;
}

static MalValue mal_blob_copy_range(MalVm *vm, MalBlobObject *blob, usize start, usize length,
    char *type, usize type_length) {
    byte *bytes = malloc(length == 0 ? 1 : length);
    if (bytes == nullptr) {
        free(type);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    if (length > 0) memcpy(bytes, blob->bytes + start, length);
    return mal_fetch_from_blob(mal_blob_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_BLOB_PROTOTYPE]), bytes, length, type, type_length));
}

MalValue mal_blob_copy(MalVm *vm, MalValue value) {
    MalBlobObject *blob = mal_fetch_to_blob(value);
    char *type = malloc(blob->type_length + 1);
    if (type == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    if (blob->type_length > 0) memcpy(type, blob->type, blob->type_length);
    type[blob->type_length] = 0;
    return mal_blob_copy_range(vm, blob, 0, blob->length, type, blob->type_length);
}

static MalValue mal_blob_slice(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalBlobObject *blob = mal_blob_this(vm, self);
    if (blob == nullptr) return mal_value_new_undefined();
    usize start = 0, end = blob->length;
    if ((argc >= 1 && !mal_blob_slice_bound(vm, args[0], blob->length, &start)) ||
        (argc >= 2 && !mal_blob_slice_bound(vm, args[1], blob->length, &end))) {
        return mal_value_new_undefined();
    }
    char *type;
    usize type_length;
    if (!mal_blob_normalize_type(vm, argc >= 3 ? args[2] : mal_value_new_undefined(),
            &type, &type_length)) return mal_value_new_undefined();
    return mal_blob_copy_range(vm, blob, start, end > start ? end - start : 0, type, type_length);
}

static MalValue mal_blob_text(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalBlobObject *blob = mal_blob_this(vm, self);
    if (blob == nullptr) return mal_fetch_reject_completion(vm);
    MalFetchBody body = {.bytes = blob->bytes, .length = blob->length};
    MalValue text = mal_fetch_body_string(vm, &body);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_fetch_reject_completion(vm) : mal_fetch_resolve(vm, text);
}

static MalValue mal_blob_array_buffer(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalBlobObject *blob = mal_blob_this(vm, self);
    if (blob == nullptr) return mal_fetch_reject_completion(vm);
    MalValue result = mal_fetch_new_array_buffer(vm, blob->bytes, blob->length);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_fetch_reject_completion(vm) : mal_fetch_resolve(vm, result);
}

static MalValue mal_blob_bytes(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalBlobObject *blob = mal_blob_this(vm, self);
    if (blob == nullptr) return mal_fetch_reject_completion(vm);
    MalValue result = mal_fetch_new_uint8array(vm, blob->bytes, blob->length);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_fetch_reject_completion(vm) : mal_fetch_resolve(vm, result);
}

static MalValue mal_blob_stream(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalBlobObject *blob = mal_blob_this(vm, self);
    if (blob == nullptr) return mal_value_new_undefined();
    return mal_fetch_streams->from_bytes(vm, blob->bytes, blob->length);
}

static void mal_form_data_iterator_trace(MalHeapHeader *cell) {
    MalFormDataIteratorObject *iterator = (MalFormDataIteratorObject *) cell;
    mal_gc_mark_value(mal_fetch_from_form_data(iterator->form_data));
}

static MalValue mal_form_data_make_iterator(MalVm *vm, MalFormDataObject *form_data,
    MalFormDataIteratorKind kind) {
    MalFormDataIteratorObject *iterator = mal_heap_alloc(&vm->heap,
        sizeof(MalFormDataIteratorObject), MAL_HEAP_FORM_DATA_ITERATOR_OBJECT);
    mal_object_init(&vm->heap, &iterator->object,
        MAL_HEAP_FORM_DATA_ITERATOR_OBJECT,
        mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_FORM_DATA_ITERATOR_PROTOTYPE]));
    iterator->form_data = form_data;
    iterator->index = 0;
    iterator->kind = kind;
    mal_gc_card(&iterator->object.header, mal_fetch_from_form_data(form_data));
    return mal_value_from_heap((MalHeapHeader *) iterator);
}

static MalValue mal_form_data_iterator_next(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    if (!mal_value_is_heap_type(self, MAL_HEAP_FORM_DATA_ITERATOR_OBJECT)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Receiver is not a FormData iterator");
        return mal_value_new_undefined();
    }
    MalFormDataIteratorObject *iterator =
        (MalFormDataIteratorObject *) mal_value_to_heap(self);
    MalFormDataObject *form_data = iterator->form_data;
    if (iterator->index >= (u64) form_data->count) {
        return mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
    }
    MalFormDataEntry *entry = &form_data->entries[iterator->index++];
    MalValue value;
    if (iterator->kind == MAL_FORM_DATA_ITERATOR_KEYS) {
        value = mal_value_from_string(entry->name);
    } else if (iterator->kind == MAL_FORM_DATA_ITERATOR_VALUES) {
        value = entry->value;
    } else {
        value = mal_value_from_array_object(mal_intrinsic_new_array(vm, 2));
        MalRootSpan span;
        mal_gc_root(&span, &value, 1);
        MalArrayObject *pair = mal_value_to_array_object(value);
        mal_array_object_store(pair, mal_key_index(0), mal_value_from_string(entry->name));
        mal_array_object_store(pair, mal_key_index(1), entry->value);
        mal_gc_unroot(&span);
    }
    MalRootSpan span;
    mal_gc_root(&span, &value, 1);
    MalValue result = mal_vm_create_iter_result(vm, value, false);
    mal_gc_unroot(&span);
    return result;
}

static MalValue mal_form_data_entries(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalFormDataObject *form_data = mal_form_data_this(vm, self);
    return form_data != nullptr
        ? mal_form_data_make_iterator(vm, form_data, MAL_FORM_DATA_ITERATOR_ENTRIES)
        : mal_value_new_undefined();
}

static MalValue mal_form_data_keys(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalFormDataObject *form_data = mal_form_data_this(vm, self);
    return form_data != nullptr
        ? mal_form_data_make_iterator(vm, form_data, MAL_FORM_DATA_ITERATOR_KEYS)
        : mal_value_new_undefined();
}

static MalValue mal_form_data_values(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalFormDataObject *form_data = mal_form_data_this(vm, self);
    return form_data != nullptr
        ? mal_form_data_make_iterator(vm, form_data, MAL_FORM_DATA_ITERATOR_VALUES)
        : mal_value_new_undefined();
}

static MalValue mal_form_data_for_each(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalFormDataObject *form_data = mal_form_data_this(vm, self);
    if (form_data == nullptr) return mal_value_new_undefined();
    if (argc < 1 || !mal_value_is_callable(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "FormData forEach callback is not callable");
        return mal_value_new_undefined();
    }
    MalValue callback = args[0];
    MalValue this_arg = argc >= 2 ? args[1] : mal_value_new_undefined();
    for (i32 i = 0; i < form_data->count; i++) {
        MalValue call_args[3] = {
            form_data->entries[i].value,
            mal_value_from_string(form_data->entries[i].name),
            self,
        };
        MalCompletion completion =
            mal_vm_call_value(vm, callback, this_arg, call_args, 3);
        if (completion.kind != MAL_COMPLETION_NORMAL) return mal_value_new_undefined();
    }
    return mal_value_new_undefined();
}

static MalValue mal_request_method(MalVm *vm, MalRequestObject *r);
static MalValue mal_request_url(MalVm *vm, MalRequestObject *r);
static MalValue mal_request_headers(MalVm *vm, MalRequestObject *r);

static bool mal_fetch_body_mime_type(MalVm *vm, MalValue self, MalValue *fields) {
    enum { HEADER, CHARSET_NAME, CHARSET, CANDIDATE };
    MalValue roots[CANDIDATE + MAL_HTTP_MIME_FIELD_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    bool found = false;
    MalValue headers = mal_value_is_response_object(self)
        ? mal_value_to_response_object(self)->headers
        : mal_request_headers(vm, mal_value_to_request_object(self));
    if (!mal_value_is_headers_object(headers)) goto done;
    roots[HEADER] = mal_headers_join(vm, mal_value_to_headers_object(headers),
        mal_intrinsic_ascii(vm, "content-type"));
    if (!mal_value_is_string(roots[HEADER])) goto done;
    roots[CHARSET_NAME] = mal_value_from_string(mal_intrinsic_ascii(vm, "charset"));
    MalString *header = mal_value_to_string(roots[HEADER]);
    const c16 *units = mal_string_code_units(header);
    usize length = mal_string_length(header);
    usize position = 0;
    while (position < length) {
        usize start = position;
        bool quoted = false;
        while (position < length) {
            c16 unit = units[position];
            if (!quoted && unit == ',') break;
            position++;
            if (quoted && unit == '\\' && position < length) position++;
            if (unit == '"') quoted = !quoted;
        }
        const char *invalid_part;
        i64 invalid_index;
        MalValue *candidate = &roots[CANDIDATE];
        /* Fetch-only images can parse MIME parameters without installing Map. */
        bool parsed = mal_http_mime_parse(vm, units + start, position - start,
            candidate, nullptr, &invalid_part, &invalid_index);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (position < length) position++;
        if (!parsed) continue;
        MalString *type = mal_value_to_string(candidate[MAL_HTTP_MIME_TYPE]);
        MalString *subtype = mal_value_to_string(candidate[MAL_HTTP_MIME_SUBTYPE]);
        if (mal_string_equals_ascii(type, "*") && mal_string_equals_ascii(subtype, "*")) continue;
        MalMapObject *parameters = (MalMapObject *) mal_value_to_object(candidate[MAL_HTTP_MIME_PARAMETERS]);
        MalValue charset = mal_map_object_get(parameters, roots[CHARSET_NAME]);
        if (!found || !mal_string_equals(type, mal_value_to_string(fields[MAL_HTTP_MIME_TYPE]))
            || !mal_string_equals(subtype, mal_value_to_string(fields[MAL_HTTP_MIME_SUBTYPE]))) {
            roots[CHARSET] = charset;
        } else if (mal_value_is_undefined(charset) && !mal_value_is_undefined(roots[CHARSET])) {
            mal_map_object_set(parameters, roots[CHARSET_NAME], roots[CHARSET]);
        }
        memcpy(fields, candidate, sizeof(MalValue) * MAL_HTTP_MIME_FIELD_COUNT);
        found = true;
    }
done:
    mal_gc_unroot(&span);
    return found && vm->completion.kind == MAL_COMPLETION_NORMAL;
}

static MalValue mal_fetch_form_data_value(MalVm *vm, MalFetchBody *body) {
    MalValue roots[3] = {
        mal_fetch_body_string_impl(vm, body, false),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalCompletion parsed = mal_vm_construct_value(vm,
        vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_CONSTRUCTOR], roots, 1);
    if (parsed.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    roots[1] = parsed.value;
    MalUrlSearchParamsObject *params = mal_value_to_url_search_params_object(roots[1]);
    MalFormDataObject *form_data = mal_form_data_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FORM_DATA_PROTOTYPE]));
    roots[2] = mal_fetch_from_form_data(form_data);
    for (i32 i = 0; i < params->count; i++) {
        if (!mal_form_data_append_entry(vm, form_data, params->pairs[i].name,
                mal_value_from_string(params->pairs[i].value), nullptr)) {
            mal_gc_unroot(&span);
            return mal_value_new_undefined();
        }
    }
    MalValue result = roots[2];
    mal_gc_unroot(&span);
    return result;
}

typedef struct {
    const byte *bytes;
    usize length;
} MalMimeSlice;

typedef struct {
    byte *bytes;
    usize length;
    bool quoted;
} MalMimeParameter;

static MalMimeSlice mal_mime_trim(MalMimeSlice value) {
    while (value.length > 0 && (value.bytes[0] == ' ' || value.bytes[0] == '\t')) {
        value.bytes++;
        value.length--;
    }
    while (value.length > 0 && (value.bytes[value.length - 1] == ' '
            || value.bytes[value.length - 1] == '\t')) value.length--;
    return value;
}

static bool mal_mime_equal(MalMimeSlice value, const char *ascii) {
    if (value.length != strlen(ascii)) return false;
    for (usize i = 0; i < value.length; i++) {
        u8 unit = (u8) value.bytes[i];
        if (unit >= 'A' && unit <= 'Z') unit += 'a' - 'A';
        if (unit != (u8) ascii[i]) return false;
    }
    return true;
}

static MalMimeSlice mal_mime_essence(MalMimeSlice value) {
    usize end = 0;
    while (end < value.length && value.bytes[end] != ';') end++;
    return mal_mime_trim((MalMimeSlice) {value.bytes, end});
}

static bool mal_multipart_disposition_parameter(MalVm *vm, MalMimeSlice header,
    const char *name, MalMimeParameter *out) {
    usize position = 0;
    while (position < header.length && header.bytes[position] != ';') position++;
    while (position < header.length) {
        position++;
        while (position < header.length && (header.bytes[position] == ' '
            || header.bytes[position] == '\t')) position++;
        if (position == header.length) break;
        if (header.bytes[position] == ';') continue;
        usize start = position;
        while (position < header.length && mal_http_mime_token((u8) header.bytes[position])) position++;
        MalMimeSlice attribute = {header.bytes + start, position - start};
        while (position < header.length && (header.bytes[position] == ' '
            || header.bytes[position] == '\t')) position++;
        if (attribute.length == 0 || position == header.length || header.bytes[position++] != '=') return false;
        while (position < header.length && (header.bytes[position] == ' '
            || header.bytes[position] == '\t')) position++;
        bool quoted = position < header.length && header.bytes[position] == '"';
        if (quoted) position++;
        start = position;
        while (position < header.length) {
            u8 unit = (u8) header.bytes[position];
            if (unit == '\r' || unit == '\n' || unit == 0) return false;
            if (quoted && unit == '"') break;
            if (!quoted && unit == ';') break;
            position++;
        }
        MalMimeSlice value = {header.bytes + start, position - start};
        if (quoted) {
            if (position == header.length) return false;
            position++;
            while (position < header.length && (header.bytes[position] == ' '
                || header.bytes[position] == '\t')) position++;
            if (position < header.length && header.bytes[position] != ';') return false;
        } else {
            value = mal_mime_trim(value);
            for (usize i = 0; i < value.length; i++)
                if (!mal_http_mime_token((u8) value.bytes[i])) return false;
        }
        if (mal_mime_equal(attribute, name)) {
            byte *copy = malloc(value.length + 1);
            if (copy == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
            memcpy(copy, value.bytes, value.length);
            copy[value.length] = 0;
            free(out->bytes);
            *out = (MalMimeParameter) {copy, value.length, quoted};
        }
    }
    return true;
}

static i32 mal_mime_hex(u8 unit) {
    if (unit >= '0' && unit <= '9') return unit - '0';
    if (unit >= 'a' && unit <= 'f') return unit - 'a' + 10;
    if (unit >= 'A' && unit <= 'F') return unit - 'A' + 10;
    return -1;
}

static bool mal_mime_decode_parameter(MalMimeParameter *value, bool extended) {
    usize start = 0;
    if (extended) {
        if (value->length < 7 || !mal_mime_equal((MalMimeSlice) {value->bytes, 5}, "utf-8")
            || value->bytes[5] != '\'') return false;
        start = 6;
        while (start < value->length && value->bytes[start] != '\'') start++;
        if (start == value->length) return false;
        start++;
    }
    usize output = 0;
    for (usize i = start; i < value->length; i++) {
        if (value->bytes[i] == '%' && i + 2 < value->length) {
            i32 high = mal_mime_hex((u8) value->bytes[i + 1]);
            i32 low = mal_mime_hex((u8) value->bytes[i + 2]);
            i32 decoded = high < 0 || low < 0 ? -1 : high * 16 + low;
            if (decoded >= 0 && (extended || (value->quoted
                && (decoded == 10 || decoded == 13 || decoded == 34)))) {
                value->bytes[output++] = (byte) decoded;
                i += 2;
                continue;
            }
            if (extended) return false;
        } else if (extended && value->bytes[i] == '%') return false;
        value->bytes[output++] = value->bytes[i];
    }
    value->length = output;
    return true;
}

static bool mal_multipart_delimiter(const byte *input, usize length, usize position,
    const MalMimeSlice *boundary, usize *after, bool *closing) {
    if (position > length || length - position < boundary->length + 2
        || input[position] != '-' || input[position + 1] != '-'
        || memcmp(input + position + 2, boundary->bytes, boundary->length) != 0) return false;
    position += boundary->length + 2;
    *closing = length - position >= 2 && input[position] == '-' && input[position + 1] == '-';
    if (*closing) position += 2;
    while (position < length && (input[position] == ' ' || input[position] == '\t')) position++;
    if (*closing && position == length) { *after = position; return true; }
    if (length - position < 2 || input[position] != '\r' || input[position + 1] != '\n') return false;
    *after = position + 2;
    return true;
}

static MalValue mal_multipart_text(MalVm *vm, const byte *bytes, usize length) {
    MalFetchBody body = {.bytes = (byte *) bytes, .length = length};
    return mal_fetch_body_string_impl(vm, &body, false);
}

static byte *mal_multipart_base64(MalVm *vm, const byte *input, usize length, usize *written) {
    byte *output = malloc(length / 4 * 3 + 3);
    if (output == nullptr) { mal_vm_throw_allocation_error(vm); return nullptr; }
    u32 accumulator = 0, bits = 0;
    *written = 0;
    for (usize i = 0; i < length && input[i] != '='; i++) {
        i32 digit = mal_base64_decode_digit((u8) input[i], MAL_BASE64_ALPHABET_EITHER);
        if (digit < 0) continue;
        accumulator = (accumulator << 6) | (u32) digit;
        bits += 6;
        if (bits >= 8) { bits -= 8; output[(*written)++] = (byte) (accumulator >> bits); }
    }
    return output;
}

static MalValue mal_fetch_multipart_value(
    MalVm *vm, MalValue owner, MalFetchBody *body, const MalMimeSlice *boundary) {
    MalValue roots[] = {owner, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_fetch_from_form_data(mal_form_data_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FORM_DATA_PROTOTYPE])));
    const byte *input = body->bytes;
    usize length = body->length, position = 0, after = 0;
    bool closing = false, found = false, ok = false;
    MalMimeParameter name = {0}, filename = {0}, extended_filename = {0};
    byte *decoded = nullptr;
    for (; position < length; position++) {
        if ((position == 0 || (position >= 2 && input[position - 2] == '\r' && input[position - 1] == '\n'))
            && mal_multipart_delimiter(input, length, position, boundary, &after, &closing)) {
            found = true;
            break;
        }
    }
    if (!found) goto done;
    while (!closing) {
        position = after;
        MalMimeSlice disposition = {0}, content_type = {(const byte *) "text/plain", 10}, encoding = {0};
        while (true) {
            usize end = position;
            while (end < length && input[end] != '\r' && input[end] != '\n') end++;
            if (end >= length || length - end < 2 || input[end] != '\r' || input[end + 1] != '\n') goto done;
            if (end == position) { position = end + 2; break; }
            usize colon = position;
            while (colon < end && input[colon] != ':') colon++;
            if (colon == end) goto done;
            MalMimeSlice header_name = mal_mime_trim((MalMimeSlice) {input + position, colon - position});
            if (header_name.length == 0) goto done;
            for (usize i = 0; i < header_name.length; i++)
                if (!mal_http_mime_token((u8) header_name.bytes[i])) goto done;
            MalMimeSlice value = mal_mime_trim((MalMimeSlice) {input + colon + 1, end - colon - 1});
            for (usize i = 0; i < value.length; i++)
                if ((u8) value.bytes[i] < 0x20 && value.bytes[i] != '\t') goto done;
            if (mal_mime_equal(header_name, "content-disposition")) disposition = value;
            else if (mal_mime_equal(header_name, "content-type")) content_type = value;
            else if (mal_mime_equal(header_name, "content-transfer-encoding")) encoding = value;
            position = end + 2;
        }
        if (!mal_mime_equal(mal_mime_essence(disposition), "form-data")
            || !mal_multipart_disposition_parameter(vm, disposition, "name", &name)
            || !mal_multipart_disposition_parameter(vm, disposition, "filename", &filename)
            || !mal_multipart_disposition_parameter(vm, disposition, "filename*", &extended_filename)
            || name.bytes == nullptr || !mal_mime_decode_parameter(&name, false)) goto done;
        if (extended_filename.bytes != nullptr) {
            free(filename.bytes);
            filename = extended_filename;
            extended_filename = (MalMimeParameter) {0};
            if (!mal_mime_decode_parameter(&filename, true)) goto done;
        } else if (filename.bytes != nullptr && !mal_mime_decode_parameter(&filename, false)) goto done;
        usize end = position;
        found = false;
        for (; end < length; end++) {
            if (length - end >= 2 && input[end] == '\r' && input[end + 1] == '\n'
                && mal_multipart_delimiter(input, length, end + 2, boundary, &after, &closing)) {
                found = true;
                break;
            }
        }
        if (!found) goto done;
        const byte *part = input + position;
        usize part_length = end - position;
        if (mal_mime_equal(encoding, "base64")) {
            decoded = mal_multipart_base64(vm, part, part_length, &part_length);
            if (decoded == nullptr) goto done;
            part = decoded;
        }
        roots[2] = mal_multipart_text(vm, name.bytes, name.length);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        roots[3] = mal_value_new_undefined();
        if (filename.bytes != nullptr) {
            roots[3] = mal_multipart_text(vm, filename.bytes, filename.length);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            usize type_length = content_type.length;
            for (usize i = 0; i < type_length; i++) {
                if ((u8) content_type.bytes[i] < 0x20 || (u8) content_type.bytes[i] > 0x7e) { type_length = 0; break; }
            }
            byte *bytes = malloc(part_length == 0 ? 1 : part_length);
            char *type = malloc(type_length + 1);
            if (bytes == nullptr || type == nullptr) {
                free(bytes); free(type);
                mal_vm_throw_allocation_error(vm);
                goto done;
            }
            if (part_length > 0) memcpy(bytes, part, part_length);
            for (usize i = 0; i < type_length; i++) {
                u8 unit = (u8) content_type.bytes[i];
                type[i] = (char) (unit >= 'A' && unit <= 'Z' ? unit + ('a' - 'A') : unit);
            }
            type[type_length] = 0;
            roots[4] = mal_file_from_owned(vm, bytes, part_length, type, type_length,
                mal_value_to_string(roots[3]), trunc(mal_date_now_ms()));
        } else roots[4] = mal_multipart_text(vm, part, part_length);
        if (vm->completion.kind == MAL_COMPLETION_THROW
            || !mal_form_data_append_entry(vm, mal_fetch_to_form_data(roots[1]),
                mal_value_to_string(roots[2]), roots[4],
                filename.bytes == nullptr ? nullptr : mal_value_to_string(roots[3]))) goto done;
        free(decoded); decoded = nullptr;
        free(name.bytes); name = (MalMimeParameter) {0};
        free(filename.bytes); filename = (MalMimeParameter) {0};
    }
    ok = true;
done:
    free(decoded);
    free(name.bytes);
    free(filename.bytes);
    free(extended_filename.bytes);
    if (!ok && vm->completion.kind != MAL_COMPLETION_THROW)
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Malformed multipart form data");
    MalValue result = ok ? roots[1] : mal_value_new_undefined();
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_fetch_body_multipart_value(MalVm *vm, MalValue owner,
    MalFetchBody *body, MalMapObject *parameters) {
    MalValue name = mal_value_from_string(mal_intrinsic_ascii(vm, "boundary"));
    MalValue value = mal_map_object_get(parameters, name);
    if (!mal_value_is_string(value)) return mal_value_new_undefined();
    MalString *string = mal_value_to_string(value);
    usize length = mal_string_length(string);
    /* RFC 2046 bounds boundary length, keeping delimiter scans linear in body size. */
    byte bytes[70];
    if (length == 0 || length > sizeof(bytes)) return mal_value_new_undefined();
    const c16 *units = mal_string_code_units(string);
    if (units[length - 1] == ' ') return mal_value_new_undefined();
    for (usize i = 0; i < length; i++) {
        if (units[i] < 0x20 || units[i] > 0x7e) return mal_value_new_undefined();
        bytes[i] = (byte) units[i];
    }
    MalMimeSlice boundary = {bytes, length};
    return mal_fetch_multipart_value(vm, owner, body, &boundary);
}

static MalValue mal_fetch_body_form_data_value(MalVm *vm, MalValue owner, MalFetchBody *body) {
    MalValue mime[MAL_HTTP_MIME_FIELD_COUNT] = {
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, mime, countof(mime));
    MalValue result = mal_value_new_undefined();
    if (mal_fetch_body_mime_type(vm, owner, mime)) {
        MalString *type = mal_value_to_string(mime[MAL_HTTP_MIME_TYPE]);
        MalString *subtype = mal_value_to_string(mime[MAL_HTTP_MIME_SUBTYPE]);
        if (mal_string_equals_ascii(type, "application") &&
            mal_string_equals_ascii(subtype, "x-www-form-urlencoded")) {
            result = mal_fetch_form_data_value(vm, body);
        } else if (mal_string_equals_ascii(type, "multipart") && mal_string_equals_ascii(subtype, "form-data")) {
            MalMapObject *parameters = (MalMapObject *) mal_value_to_object(mime[MAL_HTTP_MIME_PARAMETERS]);
            result = mal_fetch_body_multipart_value(vm, owner, body, parameters);
        }
    }
    mal_gc_unroot(&span);
    if (mal_value_is_undefined(result) && vm->completion.kind != MAL_COMPLETION_THROW)
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Body MIME type is not supported by formData()");
    return result;
}

static MalValue mal_fetch_blob_value(MalVm *vm, MalValue self, MalFetchBody *body) {
    MalValue roots[MAL_HTTP_MIME_FIELD_COUNT + 1];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    if (mal_fetch_body_mime_type(vm, self, roots)) {
        roots[MAL_HTTP_MIME_FIELD_COUNT] = mal_http_mime_serialize(vm, roots);
    }
    usize type_length;
    char *type;
    bool converted = vm->completion.kind == MAL_COMPLETION_NORMAL
        && mal_blob_normalize_type(vm, roots[MAL_HTTP_MIME_FIELD_COUNT], &type, &type_length);
    if (!converted) {
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    byte *bytes = malloc(body->length == 0 ? 1 : body->length);
    if (bytes == nullptr) {
        free(type);
        mal_gc_unroot(&span);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    if (body->length > 0) memcpy(bytes, body->bytes, body->length);
    MalObject *prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_BLOB_PROTOTYPE]);
    MalValue result = mal_fetch_from_blob(mal_blob_object_new(
        &vm->heap, prototype, bytes, body->length, type, type_length));
    mal_gc_unroot(&span);
    return result;
}

static MalValue mal_fetch_body_text_value(MalVm *vm, MalValue self, MalFetchBody *body) {
    (void) self;
    return mal_fetch_body_string(vm, body);
}

static MalValue mal_fetch_body_json_value(MalVm *vm, MalValue self, MalFetchBody *body) {
    (void) self;
    MalValue text = mal_fetch_body_string(vm, body);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalRootSpan span;
    mal_gc_root(&span, &text, 1);
    MalValue result = mal_builtin_json_parse_intrinsic(vm, text);
    mal_gc_unroot(&span);
    return result;
}

static bool mal_fetch_body_resize_store(MalVm *vm, MalFetchBody *body) {
    if (mal_array_buffer_object_resize_private_store(&vm->heap, body->store, (u32) body->length))
        return true;
    mal_vm_throw_allocation_error(vm);
    return false;
}

static MalValue mal_fetch_body_array_buffer_value(MalVm *vm, MalValue self, MalFetchBody *body) {
    (void) self;
    if (body->store == nullptr) return mal_fetch_new_array_buffer(vm, body->bytes, body->length);
    if (!mal_fetch_body_resize_store(vm, body)) return mal_value_new_undefined();
    return mal_value_from_array_buffer_object(body->store);
}

static MalValue mal_fetch_body_bytes_value(MalVm *vm, MalValue self, MalFetchBody *body) {
    (void) self;
    if (body->store == nullptr) return mal_fetch_new_uint8array(vm, body->bytes, body->length);
    if (!mal_fetch_body_resize_store(vm, body)) return mal_value_new_undefined();
    MalTypedArrayObject *view = mal_typed_array_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        body->store, MAL_TA_UINT8, 0, (u32) body->length, false);
    if (view == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_typed_array_object(view);
}

typedef struct MalFetchBodyConverter {
    MalFetchBodyConvert convert;
    MalNativeFunctionCallback close;
} MalFetchBodyConverter;

static void mal_fetch_body_convert_buffered(MalVm *vm, void *data, MalValue state, bool is_reject) {
    (void) is_reject;
    const MalFetchBodyConverter *converter = data;
    MalNativeFunctionObject *slots = mal_value_to_native_function_object(state);
    MalValue self = mal_native_function_object_get_slot(slots, 0);
    MalValue promise = mal_native_function_object_get_slot(slots, 1);
    MalFetchBody body;
    (void) mal_fetch_body_from_value(self, &body);
    MalValue result = converter->convert(vm, self, &body);
    bool rejected = vm->completion.kind == MAL_COMPLETION_THROW;
    if (rejected) {
        result = vm->completion.value;
        vm->completion = (MalCompletion) {
            .kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined(),
        };
    }
    mal_promise_settle_direct(vm, promise,
        vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], rejected, result);
}

static void mal_fetch_body_read_buffered(MalVm *vm, void *data, MalValue state, bool is_reject) {
    (void) is_reject;
    // Keep conversion after the read, when changes to the body's MIME type are visible.
    mal_vm_enqueue_host_job(vm, mal_fetch_body_convert_buffered, data, false, state);
}

static MalValue mal_fetch_body_consume(
    MalVm *vm, MalValue self, const MalFetchBodyConverter *converter) {
    MalValue pending;
    if (mal_fetch_pending_consume(vm, self, converter->convert, &pending)) return pending;
    MalFetchBody body;
    (void) mal_fetch_body_from_value(self, &body);
    if (*body.used) return mal_fetch_reject_type_error(vm);
    if (!mal_value_is_undefined(*body.stream))
        return mal_fetch_streams->collect(vm, self, &body, converter->close);
    if (body.bytes == nullptr) {
        MalValue result = converter->convert(vm, self, &body);
        return vm->completion.kind == MAL_COMPLETION_THROW
            ? mal_fetch_reject_completion(vm) : mal_fetch_resolve(vm, result);
    }
    // The body getter restores the locked and disturbed state if the stream
    // becomes observable after the buffered read has started.
    *body.used = true;
    MalValue slots[] = {self, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    slots[1] = mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalValue state = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), nullptr,
            nullptr, slots, countof(slots)));
    mal_vm_enqueue_host_job(vm, mal_fetch_body_read_buffered, (void *) converter, false, state);
    mal_gc_unroot(&root);
    return slots[1];
}

static MalValue mal_response_get_status(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalResponseObject *r = mal_response_this(self);
    if (r == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return mal_value_from_f64((f64) r->status);
}

static MalValue mal_response_get_ok(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalResponseObject *r = mal_response_this(self);
    if (r == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(r->status >= 200 && r->status <= 299);
}

static MalValue mal_response_get_status_text(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalResponseObject *r = mal_response_this(self);
    if (r == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return mal_value_is_string(r->status_text)
        ? r->status_text
        : mal_value_from_string(mal_string_new_ascii(&vm->heap, "", 0));
}

static MalValue mal_response_get_type(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalResponseObject *r = mal_response_this(self);
    if (r == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    const char *type = r->status == 0 ? "error" : mal_value_is_string(r->url) ? "basic" : "default";
    return mal_value_from_string(mal_string_new_ascii(&vm->heap, type, strlen(type)));
}

static MalValue mal_response_get_url(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalResponseObject *r = mal_response_this(self);
    if (r == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return mal_value_is_string(r->url) ? r->url
                                       : mal_value_from_string(mal_string_new_ascii(&vm->heap, "", 0));
}

static MalValue mal_response_get_redirected(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalResponseObject *r = mal_response_this(self);
    if (r == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(r->redirected);
}

static MalValue mal_response_get_headers(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalResponseObject *r = mal_response_this(self);
    if (r == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    if (!mal_value_is_headers_object(r->headers)) {
        return mal_value_new_undefined();
    }
    return r->headers;
}

static MalValue mal_response_clone(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalResponseObject *source = mal_response_this(self);
    if (source == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response.prototype.clone called on incompatible receiver");
        return mal_value_new_undefined();
    }
    if (source->body_used || mal_readable_stream_is_locked(source->body_stream) ||
        mal_readable_stream_is_disturbed(source->body_stream)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot clone an unusable body");
        return mal_value_new_undefined();
    }

    // A byte-only image proves no stream can escape. With observable streams,
    // even a lazily materialized body must share the tee's cancellation promise.
    byte *bytes = nullptr;
    if (source->body != nullptr && mal_fetch_streams == nullptr) {
        bytes = malloc(source->body_len == 0 ? 1 : source->body_len);
        if (bytes == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        memcpy(bytes, source->body, source->body_len);
    }
    MalResponseObject *clone = mal_response_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_RESPONSE_PROTOTYPE]),
        source->status, bytes, bytes == nullptr ? 0 : source->body_len);
    MalValue roots[] = {mal_value_from_response_object(clone), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    clone->status_text = source->status_text;
    clone->url = source->url;
    clone->redirected = source->redirected;
    mal_gc_card(&clone->object.header, clone->status_text);
    mal_gc_card(&clone->object.header, clone->url);
    MalHeadersObject *headers = mal_headers_create(vm);
    clone->headers = mal_value_from_headers_object(headers);
    mal_gc_card(&clone->object.header, clone->headers);
    if (mal_value_is_headers_object(source->headers)) {
        MalHeadersObject *original = mal_value_to_headers_object(source->headers);
        headers->guard = original->guard;
        for (i32 i = 0; i < original->count; i++) {
            if (!mal_headers_append_entry(headers, original->entries[i].name, original->entries[i].value)) {
                mal_vm_throw_allocation_error(vm);
                goto failed;
            }
        }
    }
    if (source->body != nullptr && mal_fetch_streams != nullptr && mal_value_is_undefined(source->body_stream)) {
        MalFetchBody body;
        mal_fetch_body_from_value(self, &body);
        mal_fetch_body_stream(vm, self, &body);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
    }
    if (!mal_value_is_undefined(source->body_stream)) {
        if (!mal_fetch_streams->tee(vm, source->body_stream, &roots[1], &roots[2])) goto failed;
        mal_gc_write_barrier(source->body_stream);
        source->body_stream = roots[1];
        mal_gc_card(&source->object.header, roots[1]);
        clone->body_stream = roots[2];
        mal_gc_card(&clone->object.header, roots[2]);
        // Both readers now consume the tee. The materialized source owns its bytes.
        free(source->body);
        source->body = nullptr;
        source->body_len = 0;
        mal_gc_process_release(source->body_charge);
        source->body_charge = 0;
    }
    mal_gc_unroot(&span);
    return roots[0];
failed:
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static MalValue mal_fetch_body_get_body(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalFetchBody body;
    if (!mal_fetch_body_from_value(self, &body)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Body getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    if (mal_value_is_request_object(self)
        && !mal_fetch_pending_settle(vm, mal_value_to_request_object(self)))
        return mal_value_new_undefined();
    return mal_fetch_body_stream(vm, self, &body);
}

static MalValue mal_fetch_body_method_text_stream(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    if (mal_value_is_request_object(self)
        && !mal_fetch_pending_settle(vm, mal_value_to_request_object(self)))
        return mal_value_new_undefined();
    MalFetchBody body;
    (void) mal_fetch_body_from_value(self, &body);
    if (*body.used || mal_readable_stream_is_locked(*body.stream)
        || mal_readable_stream_is_disturbed(*body.stream)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot read an unusable body");
        return mal_value_new_undefined();
    }
    MalValue stream = mal_fetch_body_stream(vm, self, &body);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    if (!mal_value_is_null(stream)) return mal_readable_stream_decode_text(vm, stream);
    return mal_fetch_streams->ensure(vm) == nullptr
        ? mal_value_new_undefined() : mal_readable_stream_empty(vm);
}

static MalValue mal_fetch_body_get_used(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalFetchBody body;
    if (!mal_fetch_body_from_value(self, &body)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Body getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(
        *body.used || mal_readable_stream_is_disturbed(*body.stream));
}

static bool mal_fetch_body_has_brand(MalValue self, bool response) {
    return response ? mal_value_is_response_object(self) : mal_value_is_request_object(self);
}

static MalValue mal_fetch_body_getter_for(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee,
    bool response, MalNativeFunctionCallback callback) {
    if (!mal_fetch_body_has_brand(self, response)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Body getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return callback(vm, self, args, argc, nt, callee);
}

// Read steps keep the method's close callback through GC and preserve linker
// reachability from each method to just its own conversion.
#define MAL_FETCH_BODY_CONVERTER(suffix, conversion) \
    static MalValue mal_fetch_body_close_##suffix( \
        MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) { \
        (void) self; (void) args; (void) argc; (void) nt; \
        return mal_fetch_streams->finish_collect(vm, callee, conversion); \
    } \
    static const MalFetchBodyConverter mal_fetch_body_converter_##suffix = { \
        .convert = conversion, .close = mal_fetch_body_close_##suffix, \
    };

MAL_FETCH_BODY_CONVERTER(text, mal_fetch_body_text_value)
MAL_FETCH_BODY_CONVERTER(json, mal_fetch_body_json_value)
MAL_FETCH_BODY_CONVERTER(array_buffer, mal_fetch_body_array_buffer_value)
MAL_FETCH_BODY_CONVERTER(bytes, mal_fetch_body_bytes_value)
MAL_FETCH_BODY_CONVERTER(blob, mal_fetch_blob_value)
MAL_FETCH_BODY_CONVERTER(form_data, mal_fetch_body_form_data_value)

#undef MAL_FETCH_BODY_CONVERTER

#define MAL_FETCH_BODY_METHOD_WRAPPER(prefix, response_brand, suffix) \
    static MalValue prefix##_##suffix( \
        MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) { \
        (void) args; (void) argc; (void) nt; (void) callee; \
        return mal_fetch_body_has_brand(self, response_brand) \
            ? mal_fetch_body_consume(vm, self, &mal_fetch_body_converter_##suffix) \
            : mal_fetch_reject_type_error(vm); \
    }

#define MAL_FETCH_BODY_GETTER_WRAPPER(prefix, response_brand, suffix, callback) \
    static MalValue prefix##_##suffix( \
        MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) { \
        return mal_fetch_body_getter_for( \
            vm, self, args, argc, nt, callee, response_brand, callback); \
    }

MAL_FETCH_BODY_METHOD_WRAPPER(mal_response_body, true, text)
MAL_FETCH_BODY_GETTER_WRAPPER(mal_response_body, true, text_stream, mal_fetch_body_method_text_stream)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_response_body, true, json)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_response_body, true, array_buffer)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_response_body, true, bytes)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_response_body, true, blob)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_response_body, true, form_data)
MAL_FETCH_BODY_GETTER_WRAPPER(mal_response_body, true, get_body, mal_fetch_body_get_body)
MAL_FETCH_BODY_GETTER_WRAPPER(mal_response_body, true, get_used, mal_fetch_body_get_used)

MAL_FETCH_BODY_METHOD_WRAPPER(mal_request_body, false, text)
MAL_FETCH_BODY_GETTER_WRAPPER(mal_request_body, false, text_stream, mal_fetch_body_method_text_stream)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_request_body, false, json)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_request_body, false, array_buffer)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_request_body, false, bytes)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_request_body, false, blob)
MAL_FETCH_BODY_METHOD_WRAPPER(mal_request_body, false, form_data)
MAL_FETCH_BODY_GETTER_WRAPPER(mal_request_body, false, get_body, mal_fetch_body_get_body)
MAL_FETCH_BODY_GETTER_WRAPPER(mal_request_body, false, get_used, mal_fetch_body_get_used)

#undef MAL_FETCH_BODY_METHOD_WRAPPER
#undef MAL_FETCH_BODY_GETTER_WRAPPER

/* Define a getter-only accessor on a prototype. */
static void mal_fetch_define_getter(
    MalVm *vm, MalObject *proto, const byte *name, MalNativeFunctionCallback getter) {
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalPropertyDesc desc = {
        .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
        .value = mal_value_new_undefined(),
        .getter = mal_value_from_native_function_object(
            mal_native_function_object_new(&vm->heap, fn_proto, mal_intrinsic_ascii(vm, name), getter)),
        .setter = mal_value_new_undefined(),
    };
    mal_object_define_own(proto, mal_intrinsic_string_key(vm, name), &desc);
}

static MalValue mal_fetch_readonly_setter(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm;
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_undefined();
}

/* Maligator currently reports failed [[Set]] operations even for sloppy source.
 * A no-op Web IDL setter preserves readonly attribute behavior without turning a
 * harmless assignment into an exception. */
static void mal_fetch_define_readonly_getter(
    MalVm *vm, MalObject *proto, const byte *name, MalNativeFunctionCallback getter) {
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalPropertyDesc desc = {
        .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
        .value = mal_value_new_undefined(),
        .getter = mal_value_from_native_function_object(
            mal_native_function_object_new(&vm->heap, fn_proto, mal_intrinsic_ascii(vm, name), getter)),
        .setter = mal_value_from_native_function_object(
            mal_native_function_object_new(&vm->heap, fn_proto, mal_intrinsic_ascii(vm, name),
                mal_fetch_readonly_setter)),
    };
    mal_object_define_own(proto, mal_intrinsic_string_key(vm, name), &desc);
}

static MalValue mal_response_static_json(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalValue roots[] = {
        argc >= 1 ? args[0] : mal_value_new_undefined(),
        mal_value_from_string(mal_string_new_ascii(&vm->heap, "", 0)),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalHeadersInit headers;
    mal_headers_init_begin(&headers);
    byte *body = nullptr;
    i32 status = 200;
    if (!mal_response_read_init(vm, argc >= 2 ? args[1] : mal_value_new_undefined(),
            &status, &headers, &roots[1])) {
        goto json_error;
    }
    MalValue json_ns = vm->intrinsics[MAL_INTRINSIC_JSON];
    MalValue stringify;
    if (!mal_vm_get_property(vm, json_ns,
            mal_intrinsic_string_key(vm, MAL_BUILTIN_MEMBER_DEPENDENCY(fetch_members_6_json, "stringify")), &stringify)
        || !mal_value_is_callable(stringify)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "JSON.stringify unavailable");
        goto json_error;
    }
    MalCompletion completion = mal_vm_call_value(vm, stringify, json_ns, &roots[0], 1);
    if (completion.kind == MAL_COMPLETION_THROW) goto json_error;
    if (!mal_value_is_string(completion.value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response.json: data could not be serialized");
        goto json_error;
    }
    roots[0] = completion.value;
    usize body_len;
    body = mal_fetch_utf8_encode(vm, mal_value_to_string(roots[0]), &body_len);
    if (body == nullptr || !mal_response_validate_init(vm, status, roots[1])) goto json_error;
    if (status == 204 || status == 205 || status == 304) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Response status cannot have a body");
        goto json_error;
    }
    MalObject *proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_RESPONSE_PROTOTYPE]);
    MalResponseObject *response = mal_response_object_new(&vm->heap, proto, status, body, body_len);
    body = nullptr;
    roots[0] = mal_value_from_response_object(response);
    response->status_text = roots[1];
    response->headers = mal_value_from_headers_object(mal_headers_from_converted_init(vm, &headers));
    if (vm->completion.kind != MAL_COMPLETION_NORMAL) goto json_error;
    mal_fetch_default_content_type(vm, mal_value_to_headers_object(response->headers), "application/json");
    if (vm->completion.kind != MAL_COMPLETION_NORMAL) goto json_error;
    MalValue result = roots[0];
    mal_headers_init_end(&headers);
    mal_gc_unroot(&span);
    return result;

json_error:
    free(body);
    mal_headers_init_end(&headers);
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

/* Response.redirect(url, status = 302): an empty-body Response with a Location. */
static MalValue mal_response_static_redirect(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalString *url;
    if (argc < 1 || !mal_vm_to_string(vm, args[0], &url)) {
        if (argc < 1) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "redirect requires a url");
        }
        return mal_value_new_undefined();
    }
    void *url_handle = mal_url_parse(
        mal_string_code_units(url), mal_string_length(url), nullptr, 0, false);
    if (url_handle == nullptr) {
        MalValue location;
        if (!mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS],
                mal_intrinsic_string_key(vm, (const byte *) "location"),
                &location)) {
            return mal_value_new_undefined();
        }
        if (mal_value_is_object(location)) {
            MalValue href;
            if (!mal_vm_get_property(vm, location,
                    mal_intrinsic_string_key(vm, (const byte *) "href"),
                    &href)) {
                return mal_value_new_undefined();
            }
            if (!mal_value_is_undefined(href)) {
                MalString *base;
                if (!mal_vm_to_string(vm, href, &base)) {
                    return mal_value_new_undefined();
                }
                url_handle = mal_url_parse(mal_string_code_units(url),
                    mal_string_length(url), mal_string_code_units(base),
                    mal_string_length(base), true);
            }
        }
    }
    if (url_handle == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid URL");
        return mal_value_new_undefined();
    }
    i32 status = 302;
    if (argc >= 2 && !mal_value_is_undefined(args[1])) {
        u16 converted;
        if (!mal_fetch_to_uint16(vm, args[1], &converted)) {
            mal_url_free(url_handle);
            return mal_value_new_undefined();
        }
        status = converted;
    }
    if (status != 301 && status != 302 && status != 303 && status != 307 && status != 308) {
        mal_url_free(url_handle);
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Invalid redirect status");
        return mal_value_new_undefined();
    }
    MalObject *proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_RESPONSE_PROTOTYPE]);
    MalResponseObject *r = mal_response_object_new(&vm->heap, proto, status, nullptr, 0);
    MalValue rval = mal_value_from_response_object(r);
    MalRootSpan rrs;
    mal_gc_root(&rrs, &rval, 1);
    MalHeadersObject *h = mal_headers_create(vm);
    r->headers = mal_value_from_headers_object(h);
    i32 url_len = mal_url_href(url_handle, nullptr, 0);
    byte *url_bytes = url_len > 0 ? malloc((usize) url_len) : nullptr;
    if (url_len > 0 && url_bytes == nullptr) {
        mal_url_free(url_handle);
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Redirect URL allocation failed");
        mal_gc_unroot(&rrs);
        return mal_value_new_undefined();
    }
    if (url_len > 0) mal_url_href(url_handle, url_bytes, url_len);
    mal_headers_append_bytes(
        vm, h, "location", 8, (const char *) url_bytes, (usize) url_len);
    h->guard = MAL_HEADERS_GUARD_IMMUTABLE;
    free(url_bytes);
    mal_url_free(url_handle);
    mal_gc_unroot(&rrs);
    return rval;
}

/* Response.error(): a network-error Response (status 0). */
static MalValue mal_response_static_error(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalObject *proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_RESPONSE_PROTOTYPE]);
    MalResponseObject *r = mal_response_object_new(&vm->heap, proto, 0, nullptr, 0);
    MalValue rval = mal_value_from_response_object(r);
    MalRootSpan rrs;
    mal_gc_root(&rrs, &rval, 1);
    MalHeadersObject *h = mal_headers_create(vm);
    h->guard = MAL_HEADERS_GUARD_IMMUTABLE;
    r->headers = mal_value_from_headers_object(h);
    mal_gc_unroot(&rrs);
    return rval;
}

/* ---------------------------------------------------------------------------
 * Request object (built by the server from a parsed request).
 * --------------------------------------------------------------------------- */

MalRequestObject *mal_request_object_new(MalHeap *heap, MalObject *prototype) {
    MalRequestObject *r = mal_heap_alloc(heap, sizeof(MalRequestObject), MAL_HEAP_REQUEST_OBJECT);
    mal_object_init(heap, &r->object, MAL_HEAP_REQUEST_OBJECT, prototype);
    r->body = nullptr;
    r->body_len = 0;
    r->body_charge = 0;
    r->body_stream = mal_value_new_undefined();
    r->body_used = false;
    r->keepalive = false;
    r->method = mal_value_new_undefined();
    r->url = mal_value_new_undefined();
    r->url_blob = mal_value_new_undefined();
    r->headers = mal_value_new_undefined();
    r->referrer = mal_value_new_undefined();
    r->referrer_policy = mal_value_new_undefined();
    r->mode = mal_value_new_undefined();
    r->credentials = mal_value_new_undefined();
    r->cache = mal_value_new_undefined();
    r->redirect = mal_value_new_undefined();
    r->integrity = mal_value_new_undefined();
    r->signal = mal_value_new_undefined();
    r->source = nullptr;
    r->pending = nullptr;
    return r;
}

static void mal_request_body_release(MalRequestObject *request) {
    free(request->body);
    request->body = nullptr;
    request->body_len = 0;
    mal_gc_process_release(request->body_charge);
    request->body_charge = 0;
}

static void mal_request_body_adopted(MalHeap *heap, MalRequestObject *request, usize capacity) {
    request->body_charge = capacity == 0 ? 1 : capacity;
    mal_heap_charge_external(heap, request->body_charge);
}

static void mal_request_finalize(MalHeapHeader *cell) {
    MalRequestObject *r = (MalRequestObject *) cell;
    mal_request_body_release(r);
    if (r->source != nullptr) {
        mal_fetch_head_unlink(r->source);
        gc_free_raw(mal_gc_current_heap(), r->source);
        r->source = nullptr;
    }
    if (r->pending != nullptr) {
        mal_fetch_request_release(r->pending);
        r->pending = nullptr;
    }
}

static void mal_request_trace(MalHeapHeader *cell) {
    MalRequestObject *request = (MalRequestObject *) cell;
    mal_gc_mark_value(request->body_stream);
    mal_gc_mark_value(request->method);
    mal_gc_mark_value(request->url);
    mal_gc_mark_value(request->url_blob);
    mal_gc_mark_value(request->headers);
    mal_gc_mark_value(request->referrer);
    mal_gc_mark_value(request->referrer_policy);
    mal_gc_mark_value(request->mode);
    mal_gc_mark_value(request->credentials);
    mal_gc_mark_value(request->cache);
    mal_gc_mark_value(request->redirect);
    mal_gc_mark_value(request->integrity);
    mal_gc_mark_value(request->signal);
}

static MalValue mal_request_signal(MalVm *vm, MalRequestObject *request) {
    if (mal_value_is_undefined(request->signal)) {
        MalValue value = mal_value_from_request_object(request);
        MalRootSpan root;
        mal_gc_root(&root, &value, 1);
        request->signal = request->source != nullptr
            ? mal_fetch_served_signal(vm, request->source)
            : mal_abort_signal_create_dependent(vm, mal_value_new_undefined());
        mal_gc_card(&request->object.header, request->signal);
        mal_gc_unroot(&root);
    }
    return request->signal;
}

static bool mal_fetch_method_token_unit(c16 unit) {
    if ((unit >= '0' && unit <= '9') || (unit >= 'A' && unit <= 'Z')
        || (unit >= 'a' && unit <= 'z')) {
        return true;
    }
    switch (unit) {
        case '!':
        case '#':
        case '$':
        case '%':
        case '&':
        case '\'':
        case '*':
        case '+':
        case '-':
        case '.':
        case '^':
        case '_':
        case '`':
        case '|':
        case '~': return true;
        default: return false;
    }
}

static bool mal_fetch_normalize_method(MalVm *vm, MalString *method, MalValue *out) {
    usize length = mal_string_length(method);
    const c16 *units = mal_string_code_units(method);
    if (length == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Request method is not a valid HTTP token");
        return false;
    }
    for (usize i = 0; i < length; i++) {
        if (units[i] > 0xFF) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Request method is not a ByteString");
            return false;
        }
        if (!mal_fetch_method_token_unit(units[i])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Request method is not a valid HTTP token");
            return false;
        }
    }
    if (mal_fetch_string_ascii_equal_ci(method, "CONNECT")
        || mal_fetch_string_ascii_equal_ci(method, "TRACE")
        || mal_fetch_string_ascii_equal_ci(method, "TRACK")) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Request method is forbidden");
        return false;
    }
    static const char *normalized[] = {"DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"};
    for (usize i = 0; i < sizeof(normalized) / sizeof(normalized[0]); i++) {
        if (mal_fetch_string_ascii_equal_ci(method, normalized[i])) {
            *out = mal_value_from_string(mal_string_new_ascii(
                &vm->heap, normalized[i], strlen(normalized[i])));
            return true;
        }
    }
    *out = mal_value_from_string(method);
    return true;
}

static bool mal_fetch_url_has_scheme(const c16 *units, usize length) {
    usize start = 0;
    while (start < length && units[start] <= ' ') start++;
    if (start == length || !mal_ascii_is_alpha(units[start])) return false;
    for (usize i = start + 1; i < length; i++) {
        c16 unit = units[i];
        if (unit == ':') return true;
        if (!mal_ascii_is_alphanumeric(unit) && unit != '+' && unit != '-' && unit != '.'
            && unit != '\t' && unit != '\r' && unit != '\n') return false;
    }
    return false;
}

static bool mal_fetch_request_url(MalVm *vm, MalString *url, MalValue *out) {
    const c16 *units = mal_string_code_units(url);
    usize length = mal_string_length(url);
    // Server handlers can use application-relative targets without a document base.
    if (!mal_fetch_url_has_scheme(units, length)) {
        *out = mal_builtin_string_to_well_formed_known(vm, url);
        return vm->completion.kind == MAL_COMPLETION_NORMAL;
    }
    void *handle = mal_url_parse(units, length, nullptr, 0, false);
    if (handle == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Request input is not a valid URL");
        return false;
    }
    if (mal_url_username(handle, nullptr, 0) > 0 || mal_url_password(handle, nullptr, 0) > 0) {
        mal_url_free(handle);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Request input URL cannot contain credentials");
        return false;
    }
    i32 url_length = mal_url_href(handle, nullptr, 0);
    byte stack[256];
    byte *bytes = url_length <= (i32) sizeof(stack) ? stack : malloc((usize) url_length);
    if (bytes == nullptr) {
        mal_url_free(handle);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    mal_url_href(handle, bytes, url_length);
    mal_url_free(handle);
    *out = mal_value_from_string(mal_string_from_utf8(&vm->heap, bytes, (usize) url_length));
    if (bytes != stack) free(bytes);
    return true;
}

static bool mal_fetch_request_init_enum(MalVm *vm, MalValue init, const char *name,
    const char *const *values, usize value_count, i32 *selected, MalValue *out) {
    MalValue value;
    if (!mal_fetch_dictionary_member(vm, init, name, &value)) return false;
    if (mal_value_is_undefined(value)) return true;
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return false;
    for (usize i = 0; i < value_count; i++) {
        if (mal_string_equals_ascii(string, values[i])) {
            *selected = (i32) i;
            *out = mal_value_from_string(string);
            return true;
        }
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "RequestInit member is not a valid enum value");
    return false;
}

enum {
    REQUEST_INSTANCE,
    REQUEST_METHOD,
    REQUEST_URL,
    REQUEST_SOURCE_HEADERS,
    REQUEST_BODY,
    REQUEST_HEADERS,
    REQUEST_REFERRER,
    REQUEST_REFERRER_POLICY,
    REQUEST_MODE,
    REQUEST_CREDENTIALS,
    REQUEST_CACHE,
    REQUEST_REDIRECT,
    REQUEST_INTEGRITY,
    REQUEST_SIGNAL,
    REQUEST_SLOT_COUNT,
};

typedef struct {
    MalHeadersInit headers;
    i32 mode;
    i32 cache;
    bool duplex;
    bool has_headers;
    bool has_referrer;
    bool keepalive;
    bool invalid_window;
} MalFetchRequestInit;

static bool mal_fetch_read_request_init(
    MalVm *vm, MalValue init, MalValue *slots, MalFetchRequestInit *result) {
    if (mal_value_is_nil(init)) return true;
    if (!mal_value_is_object(init)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Request init must be a dictionary");
        return false;
    }
    static const char *const caches[] = {
        "default", "no-store", "reload", "no-cache", "force-cache", "only-if-cached"};
    static const char *const credentials[] = {"omit", "same-origin", "include"};
    static const char *const duplex[] = {"half"};
    static const char *const modes[] = {"same-origin", "no-cors", "cors", "navigate"};
    static const char *const priorities[] = {"high", "low", "auto"};
    static const char *const redirects[] = {"follow", "error", "manual"};
    static const char *const referrer_policies[] = {"", "no-referrer",
        "no-referrer-when-downgrade", "origin", "origin-when-cross-origin",
        "same-origin", "strict-origin", "strict-origin-when-cross-origin", "unsafe-url"};

    // Web IDL converts each member as it is read, in lexicographical order.
    MalValue value;
    MalValue ignored;
    i32 selected = -1;
    i32 duplex_value = -1;
    if (!mal_fetch_dictionary_member(vm, init, "body", &value)
        || !mal_fetch_convert_body_init(vm, value, &slots[REQUEST_BODY])
        || !mal_fetch_request_init_enum(vm, init, "cache", caches, countof(caches),
            &result->cache, &slots[REQUEST_CACHE])
        || !mal_fetch_request_init_enum(vm, init, "credentials", credentials, countof(credentials),
            &selected, &slots[REQUEST_CREDENTIALS])
        || !mal_fetch_request_init_enum(vm, init, "duplex", duplex, countof(duplex),
            &duplex_value, &ignored)
        || !mal_fetch_dictionary_member(vm, init, "headers", &value)) return false;
    result->duplex = duplex_value == 0;
    result->has_headers = !mal_value_is_undefined(value);
    if (!mal_headers_init_convert(vm, value, &result->headers)
        || !mal_fetch_dictionary_member(vm, init, "integrity", &value)) return false;
    if (!mal_value_is_undefined(value)) {
        MalString *string;
        if (!mal_vm_to_string(vm, value, &string)) return false;
        slots[REQUEST_INTEGRITY] = mal_value_from_string(string);
    }
    if (!mal_fetch_dictionary_member(vm, init, "keepalive", &value)) return false;
    if (!mal_value_is_undefined(value)) result->keepalive = mal_value_is_truthy(value);
    if (!mal_fetch_dictionary_member(vm, init, "method", &value)) return false;
    if (!mal_value_is_undefined(value) && !mal_fetch_to_byte_string(vm, value,
            &slots[REQUEST_METHOD], "Request method is not a ByteString")) return false;
    if (!mal_fetch_request_init_enum(vm, init, "mode", modes, countof(modes),
            &result->mode, &slots[REQUEST_MODE])
        || !mal_fetch_request_init_enum(vm, init, "priority", priorities, countof(priorities),
            &selected, &ignored)
        || !mal_fetch_request_init_enum(vm, init, "redirect", redirects, countof(redirects),
            &selected, &slots[REQUEST_REDIRECT])
        || !mal_fetch_dictionary_member(vm, init, "referrer", &value)) return false;
    if (!mal_value_is_undefined(value)) {
        MalString *string;
        if (!mal_vm_to_string(vm, value, &string)) return false;
        slots[REQUEST_REFERRER] = mal_value_from_string(string);
        result->has_referrer = true;
    }
    if (!mal_fetch_request_init_enum(vm, init, "referrerPolicy", referrer_policies,
            countof(referrer_policies), &selected, &slots[REQUEST_REFERRER_POLICY])
        || !mal_fetch_dictionary_member(vm, init, "signal", &value)) return false;
    if (!mal_value_is_undefined(value)) {
        if (!mal_value_is_null(value) && !mal_abort_signal_is_signal(value)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Request signal must be an AbortSignal or null");
            return false;
        }
        slots[REQUEST_SIGNAL] = value;
    }
    if (!mal_fetch_dictionary_member(vm, init, "window", &value)) return false;
    result->invalid_window = !mal_value_is_nil(value);
    return true;
}

static MalValue mal_request_constructor(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) this_value;
    (void) callee;
    if (!mal_value_is_object(nt)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Request constructor requires new");
        return mal_value_new_undefined();
    }
    if (argc == 0 || mal_value_is_undefined(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Request requires a URL or Request");
        return mal_value_new_undefined();
    }
    MalObject *proto;
    if (!mal_vm_get_prototype_from_constructor(vm, nt, MAL_INTRINSIC_REQUEST_PROTOTYPE, &proto))
        return mal_value_new_undefined();
    MalRequestObject *r = mal_request_object_new(&vm->heap, proto);
    // Root the instance and every transient Request slot across conversion and
    // Headers/body allocation.
    MalValue slots[REQUEST_SLOT_COUNT];
    for (usize i = 0; i < countof(slots); i++) {
        slots[i] = mal_value_new_undefined();
    }
    slots[REQUEST_INSTANCE] = mal_value_from_request_object(r);
    MalRootSpan rs;
    mal_gc_root(&rs, slots, countof(slots));
    slots[REQUEST_METHOD] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "GET", 3));
    slots[REQUEST_REFERRER] = mal_value_from_string(
        mal_string_new_ascii(&vm->heap, "about:client", 12));
    slots[REQUEST_REFERRER_POLICY] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "", 0));
    slots[REQUEST_MODE] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "cors", 4));
    slots[REQUEST_CREDENTIALS] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "same-origin", 11));
    slots[REQUEST_CACHE] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "default", 7));
    slots[REQUEST_REDIRECT] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "follow", 6));
    slots[REQUEST_INTEGRITY] = mal_value_from_string(mal_string_new_ascii(&vm->heap, "", 0));
    MalRequestObject *source_request = nullptr;
    MalFetchRequestInit init = {.mode = 2};
    mal_headers_init_begin(&init.headers);

    if (mal_value_is_request_object(args[0])) {
        MalRequestObject *src = mal_value_to_request_object(args[0]);
        if (!mal_fetch_pending_settle(vm, src)) goto request_error;
        source_request = src;
        slots[REQUEST_METHOD] = mal_request_method(vm, src);
        slots[REQUEST_URL] = mal_request_url(vm, src);
        r->url_blob = src->url_blob;
        mal_gc_card(&r->object.header, r->url_blob);
        slots[REQUEST_SOURCE_HEADERS] = mal_request_headers(vm, src);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto request_error;
        slots[REQUEST_REFERRER] = src->referrer;
        slots[REQUEST_REFERRER_POLICY] = src->referrer_policy;
        slots[REQUEST_MODE] = src->mode;
        slots[REQUEST_CREDENTIALS] = src->credentials;
        slots[REQUEST_CACHE] = src->cache;
        slots[REQUEST_REDIRECT] = src->redirect;
        slots[REQUEST_INTEGRITY] = src->integrity;
        slots[REQUEST_SIGNAL] = mal_request_signal(vm, src);
        init.keepalive = src->keepalive;
        MalString *source_mode = mal_value_to_string(src->mode);
        init.mode = mal_string_equals_ascii(source_mode, "same-origin") ? 0
            : mal_string_equals_ascii(source_mode, "no-cors") ? 1 : 2;
        init.cache = mal_string_equals_ascii(
            mal_value_to_string(src->cache), "only-if-cached") ? 5 : 0;
    } else {
        MalString *url;
        if (!mal_vm_to_string(vm, args[0], &url)) goto request_error;
        slots[REQUEST_URL] = mal_value_from_string(url);
    }
    if (!mal_fetch_read_request_init(vm, argc >= 2 ? args[1] : mal_value_new_undefined(), slots, &init)) {
        goto request_error;
    }
    if (source_request == nullptr) {
        if (!mal_fetch_request_url(vm, mal_value_to_string(slots[REQUEST_URL]), &slots[REQUEST_URL])) goto request_error;
        r->url_blob = mal_blob_url_resolve(vm, mal_value_to_string(slots[REQUEST_URL]));
        mal_gc_card(&r->object.header, r->url_blob);
    }
    if (init.invalid_window) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RequestInit.window must be null");
        goto request_error;
    }
    if (init.has_referrer && !mal_fetch_request_url(vm,
            mal_value_to_string(slots[REQUEST_REFERRER]), &slots[REQUEST_REFERRER])) goto request_error;
    if (init.mode == 3 || (init.cache == 5 && init.mode != 0)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            init.mode == 3 ? "RequestInit.mode cannot be navigate"
                           : "RequestInit.cache only-if-cached requires same-origin mode");
        goto request_error;
    }
    r->keepalive = init.keepalive;

    if (!mal_fetch_normalize_method(vm, mal_value_to_string(slots[REQUEST_METHOD]),
            &slots[REQUEST_METHOD])) goto request_error;
    MalString *method = mal_value_to_string(slots[REQUEST_METHOD]);
    r->signal = mal_abort_signal_create_dependent(vm, slots[REQUEST_SIGNAL]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto request_error;
    mal_gc_card(&r->object.header, r->signal);
    if (init.mode == 1 && !mal_fetch_string_ascii_equal_ci(method, "GET")
        && !mal_fetch_string_ascii_equal_ci(method, "HEAD")
        && !mal_fetch_string_ascii_equal_ci(method, "POST")) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "no-cors Request method is not CORS-safelisted");
        goto request_error;
    }
    MalHeadersObject *headers = init.has_headers
        ? mal_headers_from_converted_init(vm, &init.headers)
        : mal_headers_create(vm);
    if (vm->completion.kind != MAL_COMPLETION_NORMAL) goto request_error;
    slots[REQUEST_HEADERS] = mal_value_from_headers_object(headers);
    if (!init.has_headers && mal_value_is_headers_object(slots[REQUEST_SOURCE_HEADERS])) {
        MalHeadersObject *original = mal_value_to_headers_object(slots[REQUEST_SOURCE_HEADERS]);
        for (i32 i = 0; i < original->count; i++) {
            if (!mal_headers_append_entry(headers, original->entries[i].name, original->entries[i].value)) {
                mal_vm_throw_allocation_error(vm);
                goto request_error;
            }
        }
    }
    bool body_override = !mal_value_is_undefined(slots[REQUEST_BODY]);
    bool input_body = source_request != nullptr
        && (source_request->body != nullptr || !mal_value_is_undefined(source_request->body_stream));
    if ((body_override || input_body) &&
        (mal_fetch_string_ascii_equal_ci(method, "GET") ||
            mal_fetch_string_ascii_equal_ci(method, "HEAD"))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "GET and HEAD requests cannot have a body");
        goto request_error;
    }
    if (mal_readable_stream_is_stream(slots[REQUEST_BODY])) {
        if (r->keepalive || !init.duplex || init.mode == 1) {
            const char *message = r->keepalive ? "ReadableStream request bodies cannot use keepalive"
                : (!init.duplex ? "RequestInit.duplex is required for a ReadableStream body"
                    : "ReadableStream request bodies require same-origin or cors mode");
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
            goto request_error;
        }
        r->body_stream = slots[REQUEST_BODY];
    }
    if (body_override) {
        MalFetchExtractedBody body = {0};
        if (!mal_fetch_extract_body_init(vm, slots[REQUEST_BODY], &body)) goto request_error;
        if (body.bytes != nullptr) {
            r->body = body.bytes;
            r->body_len = body.length;
            mal_request_body_adopted(&vm->heap, r, r->body_len);
        }
        mal_fetch_default_content_type(vm, headers, body.type);
        if (vm->completion.kind != MAL_COMPLETION_NORMAL) goto request_error;
    }

    if (input_body && !body_override) {
        if (source_request->body_used || mal_readable_stream_is_locked(source_request->body_stream)
            || mal_readable_stream_is_disturbed(source_request->body_stream)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Cannot construct a Request from an unusable body");
            goto request_error;
        }
        if (source_request->body == nullptr && init.mode == 1) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "ReadableStream request bodies require same-origin or cors mode");
            goto request_error;
        }
        if (source_request->body != nullptr) {
            r->body = malloc(source_request->body_len == 0 ? 1 : source_request->body_len);
            if (r->body == nullptr) {
                mal_vm_throw_allocation_error(vm);
                goto request_error;
            }
            r->body_len = source_request->body_len;
            if (r->body_len > 0) memcpy(r->body, source_request->body, r->body_len);
            mal_request_body_adopted(&vm->heap, r, r->body_len);
        }
        if (mal_fetch_streams == nullptr) {
            source_request->body_used = true;
        } else {
            MalFetchBody source_body;
            (void) mal_fetch_body_from_value(args[0], &source_body);
            MalValue stream = mal_fetch_body_stream(vm, args[0], &source_body);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto request_error;
            r->body_stream = mal_fetch_streams->proxy(vm, stream);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto request_error;
        }
    }

    r->method = slots[REQUEST_METHOD];
    r->url = slots[REQUEST_URL];
    r->headers = slots[REQUEST_HEADERS];
    r->referrer = slots[REQUEST_REFERRER];
    r->referrer_policy = slots[REQUEST_REFERRER_POLICY];
    r->mode = slots[REQUEST_MODE];
    r->credentials = slots[REQUEST_CREDENTIALS];
    r->cache = slots[REQUEST_CACHE];
    r->redirect = slots[REQUEST_REDIRECT];
    r->integrity = slots[REQUEST_INTEGRITY];
    if (!mal_value_is_undefined(r->body_stream)) {
        mal_gc_card(&r->object.header, r->body_stream);
    }
    for (usize i = 1; i < countof(slots); i++) {
        if (i == REQUEST_SOURCE_HEADERS || i == REQUEST_BODY) continue;
        mal_gc_card(&r->object.header, slots[i]);
    }

    mal_headers_init_end(&init.headers);
    mal_gc_unroot(&rs);
    return slots[REQUEST_INSTANCE];

request_error:
    mal_headers_init_end(&init.headers);
    mal_gc_unroot(&rs);
    return mal_value_new_undefined();
}

static MalRequestObject *mal_request_this_or_throw(MalVm *vm, MalValue self) {
    if (mal_value_is_request_object(self)) return mal_value_to_request_object(self);
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Request getter called on incompatible receiver");
    return nullptr;
}

#define MAL_REQUEST_FIELD_GETTER(name, field) \
    static MalValue name(MalVm *vm, MalValue self, const MalValue *args, i32 argc, \
        MalValue nt, MalValue callee) { \
        (void) args; \
        (void) argc; \
        (void) nt; \
        (void) callee; \
        MalRequestObject *request = mal_request_this_or_throw(vm, self); \
        return request == nullptr ? mal_value_new_undefined() : request->field; \
    }

MAL_REQUEST_FIELD_GETTER(mal_request_get_referrer, referrer)
MAL_REQUEST_FIELD_GETTER(mal_request_get_referrer_policy, referrer_policy)
MAL_REQUEST_FIELD_GETTER(mal_request_get_mode, mode)
MAL_REQUEST_FIELD_GETTER(mal_request_get_credentials, credentials)
MAL_REQUEST_FIELD_GETTER(mal_request_get_cache, cache)
MAL_REQUEST_FIELD_GETTER(mal_request_get_redirect, redirect)
MAL_REQUEST_FIELD_GETTER(mal_request_get_integrity, integrity)

#undef MAL_REQUEST_FIELD_GETTER

#define MAL_REQUEST_LAZY_GETTER(name, accessor) \
    static MalValue name(MalVm *vm, MalValue self, const MalValue *args, i32 argc, \
        MalValue nt, MalValue callee) { \
        (void) args; \
        (void) argc; \
        (void) nt; \
        (void) callee; \
        MalRequestObject *request = mal_request_this_or_throw(vm, self); \
        return request == nullptr ? mal_value_new_undefined() : accessor(vm, request); \
    }

MAL_REQUEST_LAZY_GETTER(mal_request_get_method, mal_request_method)
MAL_REQUEST_LAZY_GETTER(mal_request_get_url, mal_request_url)
MAL_REQUEST_LAZY_GETTER(mal_request_get_headers, mal_request_headers)
MAL_REQUEST_LAZY_GETTER(mal_request_get_signal, mal_request_signal)

#undef MAL_REQUEST_LAZY_GETTER

static MalValue mal_request_constant_getter(
    MalVm *vm, MalValue self, const byte *value) {
    if (mal_request_this_or_throw(vm, self) == nullptr) {
        return mal_value_new_undefined();
    }
    return mal_value_from_string(mal_intrinsic_ascii(vm, value));
}

#define MAL_REQUEST_CONSTANT_GETTER(name, value) \
    static MalValue name(MalVm *vm, MalValue self, const MalValue *args, i32 argc, \
        MalValue nt, MalValue callee) { \
        (void) args; \
        (void) argc; \
        (void) nt; \
        (void) callee; \
        return mal_request_constant_getter(vm, self, (const byte *) value); \
    }

MAL_REQUEST_CONSTANT_GETTER(mal_request_get_destination, "")
MAL_REQUEST_CONSTANT_GETTER(mal_request_get_duplex, "half")

#undef MAL_REQUEST_CONSTANT_GETTER

static MalValue mal_request_false_getter(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_request_this_or_throw(vm, self) == nullptr
        ? mal_value_new_undefined() : mal_value_new_boolean(false);
}

static MalValue mal_request_get_keepalive(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalRequestObject *request = mal_request_this_or_throw(vm, self);
    return request == nullptr ? mal_value_new_undefined() : mal_value_new_boolean(request->keepalive);
}

static MalValue mal_request_clone(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalRequestObject *source = mal_request_this_or_throw(vm, self);
    if (source == nullptr || !mal_fetch_pending_settle(vm, source)) return mal_value_new_undefined();
    if (source->body_used || mal_readable_stream_is_locked(source->body_stream)
        || mal_readable_stream_is_disturbed(source->body_stream)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot clone a Request with a used body");
        return mal_value_new_undefined();
    }

    MalRequestObject *clone = mal_request_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REQUEST_PROTOTYPE]));
    MalValue roots[3] = {
        mal_value_from_request_object(clone),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan rs;
    mal_gc_root(&rs, roots, 3);
    if (source->body != nullptr) {
        clone->body = malloc(source->body_len == 0 ? 1 : source->body_len);
        if (clone->body == nullptr) {
            mal_gc_unroot(&rs);
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "Request body allocation failed");
            return mal_value_new_undefined();
        }
        if (source->body_len > 0) memcpy(clone->body, source->body, source->body_len);
        clone->body_len = source->body_len;
        mal_request_body_adopted(&vm->heap, clone, clone->body_len);
    }
    clone->method = mal_request_method(vm, source);
    clone->url = mal_request_url(vm, source);
    clone->url_blob = source->url_blob;
    mal_gc_card(&clone->object.header, clone->url_blob);
    MalValue source_headers = mal_request_headers(vm, source);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&rs);
        return mal_value_new_undefined();
    }
    clone->headers = mal_value_from_headers_object(mal_headers_from_init(vm, source_headers));
    clone->referrer = source->referrer;
    clone->referrer_policy = source->referrer_policy;
    clone->mode = source->mode;
    clone->credentials = source->credentials;
    clone->cache = source->cache;
    clone->redirect = source->redirect;
    clone->integrity = source->integrity;
    clone->keepalive = source->keepalive;
    roots[1] = mal_request_signal(vm, source);
    clone->signal = mal_abort_signal_create_dependent(vm, roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&rs);
        return mal_value_new_undefined();
    }
    mal_gc_card(&clone->object.header, clone->signal);
    if (source->body != nullptr && mal_fetch_streams != nullptr && mal_value_is_undefined(source->body_stream)) {
        MalFetchBody body;
        (void) mal_fetch_body_from_value(self, &body);
        mal_fetch_body_stream(vm, self, &body);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&rs);
            return mal_value_new_undefined();
        }
    }
    if (!mal_value_is_undefined(source->body_stream)) {
        if (!mal_fetch_streams->tee(
                vm, source->body_stream, &roots[1], &roots[2])) {
            mal_gc_unroot(&rs);
            return mal_value_new_undefined();
        }
        mal_gc_write_barrier(source->body_stream);
        source->body_stream = roots[1];
        mal_gc_card(&source->object.header, roots[1]);
        clone->body_stream = roots[2];
        mal_gc_card(&clone->object.header, roots[2]);
    }
    MalValue result = roots[0];
    mal_gc_unroot(&rs);
    return result;
}

/* ---------------------------------------------------------------------------
 * maligator:http request state.
 *
 * Inbound framing is llhttp's (MalHttpCodec); this layer streams or buffers the
 * decoded body for the WinterTC handler. Two bounds matter: the total body (413
 * past the server's maxRequestBodySize, streamed or not) and the request target
 * (414 past MAL_FETCH_TARGET_MAX); per-turn read bounds stay in the transport.
 * --------------------------------------------------------------------------- */

/* Bun's default maxRequestBodySize. */
#define MAL_FETCH_REQUEST_BODY_DEFAULT ((usize) 128 * 1024 * 1024)
#define MAL_FETCH_TARGET_MAX ((usize) 8 * 1024)
#define MAL_FETCH_URL_MAX ((usize) 16 * 1024)
/* uri-host (253 for a maximal DNS name) plus ":65535". */
#define MAL_FETCH_HOST_MAX ((usize) 259)

typedef struct MalFetchSnapshotHeader {
    const char *name;
    usize name_len;
    const char *value;
    usize value_len;
} MalFetchSnapshotHeader;

/* The parsed request line and fields. The field array comes first in the
 * `data_size` bytes it points into, followed by the NUL-terminated field bytes. */
typedef struct MalFetchHead {
    const char *method;
    usize method_len;
    const char *target;
    usize target_len;
    MalFetchSnapshotHeader *headers;
    usize header_count;
    usize data_size;
    /* In a served Request's copy: its transaction while both exist. The transaction's
     * `served_head` points back, and whichever goes first clears the other's link. */
    struct MalFetchRequest *transaction;
} MalFetchHead;

/*
 * Per-request host state, packed into one allocation (struct, header array, then
 * NUL-terminated field bytes). It deliberately outlives MalHttpConn: a handler's
 * promise can settle after the peer disconnected or the response already flushed.
 * The transport reports each side of the transaction once, and `conn` is cleared
 * when both have finished or the connection failed; `refs` (the transport, the
 * served Request while its body is pending, promise reactions and queued jobs)
 * keeps the struct itself alive. Nothing may dereference `conn` without a null
 * check.
 */
typedef struct MalFetchServer MalFetchServer;

/* How a streamed request body is being consumed. */
typedef enum MalFetchBodyMode : u8 {
    /* Nothing asked for the bytes yet, so the transport holds them back. */
    MAL_FETCH_BODY_IDLE,
    /* A ReadableStream grants read credit for each pull. */
    MAL_FETCH_BODY_STREAM,
    /* A consume method such as text() reads everything into `body`. */
    MAL_FETCH_BODY_COLLECT,
    /* Delivered, failed, cancelled or abandoned: later bytes are dropped. */
    MAL_FETCH_BODY_DONE,
} MalFetchBodyMode;

typedef struct MalFetchRequest {
    MalVm *vm;
    MalHttpConn *conn;
    MalFetchServer *server;
    int refs;
    bool responded;
    bool head_request;
    bool body_overflow;
    bool body_failed;
    bool http10;
    /* The handler ran at the head and the body follows on demand. */
    bool streaming;
    /* Each side of the transaction finished on the transport. */
    bool request_done;
    bool response_done;
    bool transport_released;
    MalFetchBodyMode body_mode;
    /* A reader asked the body stream for data, so it is being consumed. */
    bool body_pulled;
    /* The client expects 100-continue and has not been told to send the body yet. */
    bool continue_pending;
    /* The response reached the socket, so a later disconnect aborts nothing. */
    bool response_sent;
    /* The client went away before the response reached it. */
    bool client_gone;
    bool signal_abort_scheduled;
    /* A streamed body cannot be read anymore; consumers that come later fail. */
    const char *body_error;
    byte *body;
    usize body_len;
    usize body_cap;
    /* Bytes received, counted against the cap. */
    usize body_seen;
    /* The server's cap, copied because the request can outlive the server. */
    usize body_max;
    MalFetchBodyConvert convert_body;
    /* Response streaming: bytes handed to the transport and reported sent, and the
     * chunk still being cut into segments. */
    bool pumping;
    bool pump_reading;
    bool pump_ended;
    bool pump_finished;
    bool pump_scheduled;
    bool disconnect_scheduled;
    u64 pump_written;
    u64 pump_flushed;
    byte *pump_chunk;
    usize pump_chunk_length;
    usize pump_chunk_offset;
    /* Traced by mal_fetch_live_scan while the request is on `fetch_live_requests`. */
    MalValue body_request;
    MalValue body_controller;
    MalValue body_resolve;
    MalValue body_reject;
    MalValue pump_reader;
    MalValue pump_reactions[2];
    /* The served Request's AbortSignal once the handler read it, until it aborts or
     * the response is sent. */
    MalValue signal;
    /* The served Request's head copy, whose `transaction` links back here. */
    MalFetchHead *served_head;
    struct MalFetchRequest *live_previous;
    struct MalFetchRequest *live_next;
    bool live;
    MalFetchHead head;
} MalFetchRequest;

/* Requests whose JavaScript state lives outside any object: a body in flight or a
 * response being streamed. */
static MAL_ISOLATE_LOCAL MalFetchRequest *fetch_live_requests;

static void mal_fetch_live_scan(MalVm *vm, void *data) {
    (void) data;
    for (MalFetchRequest *req = fetch_live_requests; req != nullptr; req = req->live_next) {
        if (req->vm != vm) continue;
        mal_gc_mark_value(req->body_request);
        mal_gc_mark_value(req->body_controller);
        mal_gc_mark_value(req->body_resolve);
        mal_gc_mark_value(req->body_reject);
        mal_gc_mark_value(req->pump_reader);
        mal_gc_mark_value(req->pump_reactions[0]);
        mal_gc_mark_value(req->pump_reactions[1]);
        mal_gc_mark_value(req->signal);
    }
}

static void mal_fetch_live_add(MalFetchRequest *req) {
    if (req->live) return;
    req->live = true;
    req->live_previous = nullptr;
    req->live_next = fetch_live_requests;
    if (fetch_live_requests != nullptr) fetch_live_requests->live_previous = req;
    fetch_live_requests = req;
}

static void mal_fetch_live_remove(MalFetchRequest *req) {
    if (!req->live) return;
    req->live = false;
    if (req->live_previous == nullptr) fetch_live_requests = req->live_next;
    else req->live_previous->live_next = req->live_next;
    if (req->live_next != nullptr) req->live_next->live_previous = req->live_previous;
}

static void mal_fetch_head_unlink(MalFetchHead *head) {
    if (head->transaction != nullptr) head->transaction->served_head = nullptr;
    head->transaction = nullptr;
}

/* A served Request's signal, made on first read: it aborts when the client goes away
 * before the response reaches it. */
static MalValue mal_fetch_served_signal(MalVm *vm, MalFetchHead *head) {
    MalValue signal = mal_abort_signal_create(vm);
    MalFetchRequest *req = head->transaction;
    if (req == nullptr || req->response_sent) return signal;
    if (req->client_gone) {
        MalRootSpan root;
        mal_gc_root(&root, &signal, 1);
        mal_abort_signal_abort(vm, signal, mal_value_new_undefined());
        mal_gc_unroot(&root);
        return signal;
    }
    req->signal = signal;
    mal_fetch_live_add(req);
    return signal;
}

static bool mal_fetch_snapshot_add(usize *total, usize length) {
    if (length == SIZE_MAX || *total > SIZE_MAX - (length + 1)) return false;
    *total += length + 1;
    return true;
}

static const char *mal_fetch_snapshot_copy(
    char **cursor, const char *bytes, usize length) {
    char *copy = *cursor;
    if (length > 0) memcpy(copy, bytes, length);
    copy[length] = '\0';
    *cursor += length + 1;
    return copy;
}

static bool mal_fetch_snapshot_header(
    const MalFetchHead *head, const char *name, const char **value, usize *value_len) {
    usize name_len = strlen(name);
    for (usize i = 0; i < head->header_count; i++) {
        if (head->headers[i].name_len != name_len) continue;
        bool equal = true;
        for (usize j = 0; j < name_len; j++) {
            if (mal_ascii_to_lower((u8) head->headers[i].name[j]) != (u8) name[j]) {
                equal = false;
                break;
            }
        }
        if (equal) {
            *value = head->headers[i].value;
            *value_len = head->headers[i].value_len;
            return true;
        }
    }
    return false;
}

static const char *mal_fetch_head_rebase(
    const MalFetchHead *from, char *to, const char *pointer) {
    return to + (pointer - (const char *) from->headers);
}

/* Copy a head into one raw heap buffer, so the collector paces with it while a
 * served Request keeps it, and the Request finalizer frees it in one call. */
static MalFetchHead *mal_fetch_head_copy(MalVm *vm, const MalFetchHead *from) {
    MalFetchHead *copy = mal_heap_alloc_raw_profiled(&vm->heap,
        sizeof(MalFetchHead) + from->data_size, MAL_PROFILE_ALLOCATION_FAMILY_HOST);
    char *data = (char *) (copy + 1);
    memcpy(data, from->headers, from->data_size);
    *copy = *from;
    copy->headers = (MalFetchSnapshotHeader *) data;
    copy->method = mal_fetch_head_rebase(from, data, from->method);
    copy->target = mal_fetch_head_rebase(from, data, from->target);
    for (usize i = 0; i < from->header_count; i++) {
        copy->headers[i].name = mal_fetch_head_rebase(from, data, from->headers[i].name);
        copy->headers[i].value = mal_fetch_head_rebase(from, data, from->headers[i].value);
    }
    return copy;
}

static MalFetchRequest *mal_fetch_request_new(
    MalVm *vm, MalHttpConn *conn, const MalHttpCodecHead *head) {
    usize total = (usize) sizeof(MalFetchRequest);
    usize header_size = (usize) sizeof(MalFetchSnapshotHeader);
    if (head->field_count > (SIZE_MAX - total) / header_size) return nullptr;
    total += head->field_count * header_size;
    if (!mal_fetch_snapshot_add(&total, head->method_length)
        || !mal_fetch_snapshot_add(&total, head->target_length)) {
        return nullptr;
    }
    for (usize i = 0; i < head->field_count; i++) {
        if (!mal_fetch_snapshot_add(&total, head->fields[i].name_length)
            || !mal_fetch_snapshot_add(&total, head->fields[i].value_length)) {
            return nullptr;
        }
    }
    MalFetchRequest *req = calloc(1, total);
    if (req == nullptr) return nullptr;
    req->vm = vm;
    req->conn = conn;
    req->refs = 1; // the transport's reference
    req->http10 = head->major_version == 1 && head->minor_version == 0;
    req->body_request = mal_value_new_undefined();
    req->body_controller = mal_value_new_undefined();
    req->body_resolve = mal_value_new_undefined();
    req->body_reject = mal_value_new_undefined();
    req->pump_reader = mal_value_new_undefined();
    req->pump_reactions[0] = mal_value_new_undefined();
    req->pump_reactions[1] = mal_value_new_undefined();
    req->signal = mal_value_new_undefined();
    MalFetchHead *snapshot = &req->head;
    snapshot->headers = (MalFetchSnapshotHeader *) (req + 1);
    snapshot->header_count = head->field_count;
    snapshot->data_size = total - sizeof(MalFetchRequest);
    char *cursor = (char *) &snapshot->headers[head->field_count];
    snapshot->method_len = head->method_length;
    snapshot->method = mal_fetch_snapshot_copy(
        &cursor, (const char *) mal_http_codec_head_method(head), head->method_length);
    snapshot->target_len = head->target_length;
    snapshot->target = mal_fetch_snapshot_copy(
        &cursor, (const char *) mal_http_codec_head_target(head), head->target_length);
    for (usize i = 0; i < head->field_count; i++) {
        const MalHttpCodecField *field = &head->fields[i];
        snapshot->headers[i].name_len = field->name_length;
        snapshot->headers[i].name = mal_fetch_snapshot_copy(
            &cursor, (const char *) mal_http_codec_field_name(head, field),
            field->name_length);
        snapshot->headers[i].value_len = field->value_length;
        snapshot->headers[i].value = mal_fetch_snapshot_copy(
            &cursor, (const char *) mal_http_codec_field_value(head, field),
            field->value_length);
    }
    req->head_request =
        snapshot->method_len == 4 && memcmp(snapshot->method, "HEAD", 4) == 0;
    return req;
}

static void mal_fetch_request_retain(MalFetchRequest *req) {
    req->refs++;
}

static void mal_fetch_request_release(MalFetchRequest *req) {
    if (--req->refs > 0) return;
    if (req->served_head != nullptr) req->served_head->transaction = nullptr;
    mal_fetch_live_remove(req);
    free(req->body);
    free(req->pump_chunk);
    free(req);
}

/* The transport is done with this transaction once both sides finished: drop the
 * connection pointer, which may already carry the next request, and the
 * transport's reference. */
static void mal_fetch_transport_side_done(MalFetchRequest *req) {
    if (!req->request_done || !req->response_done || req->transport_released) return;
    req->transport_released = true;
    req->conn = nullptr;
    mal_fetch_request_release(req);
}

static void mal_fetch_disconnected(MalFetchRequest *req);
static void mal_fetch_body_abandon(MalFetchRequest *req, const char *message);

/* The response reached the socket, or the connection failed. This runs on the
 * reactor path and must not enter JavaScript. */
static void mal_fetch_response_complete(void *data, MalHttpResponseEnd end, MalHttpSocketFailure failure) {
    (void) failure;
    bool success = end != MAL_HTTP_RESPONSE_FAILED;
    MalFetchRequest *req = data;
    req->response_done = true;
    req->response_sent = success;
    if (end == MAL_HTTP_RESPONSE_SENT_CLOSED) req->conn = nullptr;
    if (success) req->signal = mal_value_new_undefined();
    if (!success) {
        req->conn = nullptr;
        mal_fetch_disconnected(req);
    } else if (req->streaming && !req->request_done && req->conn != nullptr && !req->body_pulled
        && (req->body_mode == MAL_FETCH_BODY_IDLE || req->body_mode == MAL_FETCH_BODY_STREAM)) {
        // Nothing reads the rest of the body, so drop it and let the connection move
        // on, as Node does with an unconsumed request. A reader that has started keeps
        // the body flowing after the response, also like Node.
        mal_fetch_body_abandon(req, "the response ended before the request body was read");
        mal_http_conn_request_discard(req->conn);
    }
    mal_fetch_transport_side_done(req);
}

/* A served Request builds its method, url and headers slots on first read: most
 * handlers never look at them, and the Headers object was the largest per-request
 * allocation. Each slot is stored once, so `request.headers` keeps its identity. */
static MalValue mal_request_method(MalVm *vm, MalRequestObject *r) {
    if (!mal_value_is_undefined(r->method) || r->source == nullptr) return r->method;
    MalFetchHead *head = r->source;
    r->method = mal_value_from_string(
        mal_string_new_ascii(&vm->heap, head->method, head->method_len));
    mal_gc_card(&r->object.header, r->method);
    return r->method;
}

static MalValue mal_request_url(MalVm *vm, MalRequestObject *r) {
    if (!mal_value_is_undefined(r->url) || r->source == nullptr) return r->url;
    MalFetchHead *head = r->source;
    // url = "http://" + Host + request-target (spec wants an absolute URL string).
    // Sized exactly: snprintf reports the untruncated length, so measuring into a
    // fixed stack buffer would hand the over-long remainder to the JS string.
    // mal_fetch_stream_handler refused duplicates, so this first match is the same
    // field it validated as a URI authority; the fallback covers only HTTP/1.0.
    const char *host_hdr;
    usize host_len;
    if (!mal_fetch_snapshot_header(head, "host", &host_hdr, &host_len)) {
        host_hdr = "localhost";
        host_len = 9;
    }
    static const char scheme[] = "http://";
    usize scheme_len = sizeof(scheme) - 1;
    usize url_len = scheme_len + host_len + head->target_len;
    char *urlbuf = malloc(url_len == 0 ? 1 : url_len);
    if (urlbuf == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Request URL allocation failed");
        return mal_value_new_undefined();
    }
    memcpy(urlbuf, scheme, scheme_len);
    if (host_len > 0) memcpy(urlbuf + scheme_len, host_hdr, host_len);
    if (head->target_len > 0) {
        memcpy(urlbuf + scheme_len + host_len, head->target, head->target_len);
    }
    MalString *url = mal_string_new_ascii(&vm->heap, (const byte *) urlbuf, url_len);
    free(urlbuf);
    r->url = mal_value_from_string(url);
    mal_gc_card(&r->object.header, r->url);
    return r->url;
}

static MalValue mal_request_headers(MalVm *vm, MalRequestObject *r) {
    if (!mal_value_is_undefined(r->headers) || r->source == nullptr) return r->headers;
    MalFetchHead *head = r->source;
    MalValue self = mal_value_from_request_object(r);
    MalRootSpan rs;
    mal_gc_root(&rs, &self, 1);
    MalHeadersObject *headers = mal_headers_create(vm);
    r->headers = mal_value_from_headers_object(headers);
    mal_gc_card(&r->object.header, r->headers);
    for (usize i = 0; i < head->header_count; i++) {
        mal_headers_append_bytes(vm, headers, head->headers[i].name,
            head->headers[i].name_len, head->headers[i].value, head->headers[i].value_len);
    }
    mal_gc_unroot(&rs);
    return r->headers;
}

static MalValue mal_fetch_make_request(MalVm *vm, MalFetchRequest *req) {
    MalObject *proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REQUEST_PROTOTYPE]);
    MalRequestObject *r = mal_request_object_new(&vm->heap, proto);
    // Every served Request starts from the same defaults; interned atoms avoid
    // allocating them per request.
    r->referrer = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "about:client"));
    r->referrer_policy = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) ""));
    r->mode = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "cors"));
    r->credentials = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "same-origin"));
    r->cache = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "default"));
    r->redirect = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "follow"));
    r->integrity = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) ""));
    // Dispatch runs once the body is complete and nothing reads the buffered body
    // afterwards, so the Request takes it over instead of copying it.
    if (req->body_len > 0) {
        r->body = req->body;
        r->body_len = req->body_len;
        mal_request_body_adopted(&vm->heap, r, req->body_cap);
        req->body = nullptr;
        req->body_len = 0;
        req->body_cap = 0;
    }
    r->source = mal_fetch_head_copy(vm, &req->head);
    r->source->transaction = req;
    req->served_head = r->source;
    MalValue request = mal_value_from_request_object(r);
    if (req->streaming) {
        r->pending = req;
        mal_fetch_request_retain(req);
        req->body_request = request;
        mal_fetch_live_add(req);
    }
    return request;
}

/* ---------------------------------------------------------------------------
 * maligator:http servers and their handler hook.
 * --------------------------------------------------------------------------- */

/*
 * One listener. Its JavaScript state lives in the VM's handler registry
 * (MAL_INTRINSIC_FETCH_HANDLER), an array whose entry at `slot` is
 * [handler, resolve close, close promise]; the registry roots them. Closing waits
 * until every accepted connection drained, so no request outlives its server.
 */
struct MalFetchServer {
    MalVm *vm;
    MalHttpServer *native;
    u32 slot;
    /* maxRequestBodySize; SIZE_MAX leaves only memory as the bound. */
    usize max_request_body;
    bool closing;
    /* The isolate is going away: the close completes without settling its promise. */
    bool torn_down;
    /* Set when the handler is a serveAsset handler: requests never reach JavaScript. */
    MalHttpAssetRoute *route;
    MalFetchServer *next;
};

static MAL_ISOLATE_LOCAL MalFetchServer *fetch_servers;

enum {
    MAL_FETCH_SERVER_HANDLER = 0,
    MAL_FETCH_SERVER_RESOLVE = 1,
    MAL_FETCH_SERVER_CLOSED = 2,
    MAL_FETCH_SERVER_ASSET = 3,
    MAL_FETCH_SERVER_FIELDS = 4,
};

static MalValue mal_fetch_server_entry(MalVm *vm, const MalFetchServer *server) {
    MalValue registry = vm->intrinsics[MAL_INTRINSIC_FETCH_HANDLER];
    MalValue entry = mal_value_new_undefined();
    if (server != nullptr && mal_value_is_array_object(registry)) {
        mal_array_object_dense_get(
            mal_value_to_array_object(registry), server->slot, &entry);
    }
    return entry;
}

static MalValue mal_fetch_server_field(MalVm *vm, const MalFetchServer *server, u32 field) {
    MalValue entry = mal_fetch_server_entry(vm, server);
    MalValue value = mal_value_new_undefined();
    if (mal_value_is_array_object(entry)) {
        mal_array_object_dense_get(mal_value_to_array_object(entry), field, &value);
    }
    return value;
}

static MalValue mal_fetch_server_handler(MalVm *vm, const MalFetchServer *server) {
    return mal_fetch_server_field(vm, server, MAL_FETCH_SERVER_HANDLER);
}

/* MalFetchRequest is a host C struct (not a GC cell), so a native reaction carries
 * the pointer in a slot boxed as an f64 (48-bit pointers are exact in a double).
 * The reaction pair holds a reference for as long as it can run, so the pointer is
 * always live when it is unboxed — but `req->conn` may already be null by then. */
static MalValue mal_fetch_box_request(MalFetchRequest *req) {
    return mal_value_from_f64((f64) (uptr) req);
}

static MalFetchRequest *mal_fetch_unbox_request(MalValue value) {
    return (MalFetchRequest *) (uptr) mal_value_to_f64(value);
}

/* Case-insensitive match of a header name (UTF-16) against a lowercase ASCII literal. */
static bool mal_fetch_name_is(const MalString *name, const char *ascii) {
    return mal_string_equals_ascii_ci(name, ascii);
}

typedef enum MalFetchHeaderRole {
    MAL_FETCH_HEADER_COPY,
    MAL_FETCH_HEADER_CONTENT_TYPE,
    // The host writes its own framing headers.
    MAL_FETCH_HEADER_FRAMING,
} MalFetchHeaderRole;

static MalFetchHeaderRole mal_fetch_header_role(const MalString *name) {
    switch (mal_string_length(name)) {
    case 10:
        return mal_fetch_name_is(name, "connection")
            ? MAL_FETCH_HEADER_FRAMING : MAL_FETCH_HEADER_COPY;
    case 12:
        return mal_fetch_name_is(name, "content-type")
            ? MAL_FETCH_HEADER_CONTENT_TYPE : MAL_FETCH_HEADER_COPY;
    case 14:
        return mal_fetch_name_is(name, "content-length")
            ? MAL_FETCH_HEADER_FRAMING : MAL_FETCH_HEADER_COPY;
    case 17:
        return mal_fetch_name_is(name, "transfer-encoding")
            ? MAL_FETCH_HEADER_FRAMING : MAL_FETCH_HEADER_COPY;
    default:
        return MAL_FETCH_HEADER_COPY;
    }
}

/* Serialize a Response's Headers into an HTTP header block ("Name: Value\r\n" per
 * line), skipping host-managed framing headers and ensuring a Content-Type. Returns
 * the block + len, written to `stack` when it fits and otherwise malloc'd (the caller
 * frees a result other than `stack`), or null (=> host default) when there is no
 * Headers object. Clears *ok when the block could not be allocated. */
static char *mal_fetch_serialize_headers(
    MalResponseObject *r, char *stack, usize stack_capacity, usize *out_len, bool *ok) {
    static const char default_ct[] = "Content-Type: text/plain; charset=utf-8\r\n";
    *ok = true;
    if (!mal_value_is_headers_object(r->headers)) {
        *out_len = 0;
        return nullptr;
    }
    MalHeadersObject *headers = mal_value_to_headers_object(r->headers);
    bool has_ct = false;
    usize size = 0;
    for (i32 i = 0; i < headers->count; i++) {
        const MalString *name = headers->entries[i].name;
        MalFetchHeaderRole role = mal_fetch_header_role(name);
        if (role == MAL_FETCH_HEADER_FRAMING) continue;
        if (role == MAL_FETCH_HEADER_CONTENT_TYPE) has_ct = true;
        size += mal_string_length(name) + 2 + mal_string_length(headers->entries[i].value) + 2;
    }
    if (!has_ct) size += strlen(default_ct);

    char *buf = size <= stack_capacity ? stack : malloc(size);
    if (buf == nullptr) {
        *ok = false;
        *out_len = 0;
        return nullptr;
    }
    usize o = 0;
    if (!has_ct) {
        memcpy(buf, default_ct, strlen(default_ct));
        o += strlen(default_ct);
    }
    for (i32 i = 0; i < headers->count; i++) {
        const MalString *name = headers->entries[i].name;
        if (mal_fetch_header_role(name) == MAL_FETCH_HEADER_FRAMING) continue;
        const c16 *name_units = mal_string_code_units(name);
        usize name_length = mal_string_length(name);
        for (usize k = 0; k < name_length; k++) buf[o++] = (char) name_units[k];
        buf[o++] = ':';
        buf[o++] = ' ';
        const MalString *value = headers->entries[i].value;
        const c16 *value_units = mal_string_code_units(value);
        usize value_length = mal_string_length(value);
        for (usize k = 0; k < value_length; k++) buf[o++] = (char) value_units[k];
        buf[o++] = '\r';
        buf[o++] = '\n';
    }
    *out_len = o;
    return buf;
}

/* The handler's Content-Length when it is exactly one non-negative decimal, else -1.
 * A buffered body is measured instead, so only a response that transmits no body
 * advertises it, because HEAD and 304 describe the representation a GET would carry
 * (RFC 9110 §8.6), and a streamed body, which it frames. Duplicates or anything
 * else stay unadvertised. */
static i64 mal_fetch_declared_length(MalResponseObject *r) {
    if (!mal_value_is_headers_object(r->headers)) return -1;
    MalHeadersObject *headers = mal_value_to_headers_object(r->headers);
    i64 declared = -1;
    for (i32 i = 0; i < headers->count; i++) {
        if (!mal_fetch_name_is(headers->entries[i].name, "content-length")) continue;
        if (declared >= 0) return -1;
        const MalString *value = headers->entries[i].value;
        usize length = mal_string_length(value);
        const c16 *units = mal_string_code_units(value);
        if (length == 0 || length > 18) return -1;
        declared = 0;
        for (usize k = 0; k < length; k++) {
            if (units[k] < '0' || units[k] > '9') return -1;
            declared = declared * 10 + (units[k] - '0');
        }
    }
    return declared;
}

/* Send a fixed-text reply, honouring the request method's body rules. */
static void mal_fetch_respond_text(
    MalFetchRequest *req, int status, const char *reason, const char *body, usize body_len) {
    if (req->conn == nullptr || req->responded) return;
    req->responded = true;
    if (req->head_request) {
        mal_http_conn_respond_framed(
            req->conn, status, reason, nullptr, 0, "", 0, (i64) body_len);
        return;
    }
    mal_http_conn_respond(req->conn, status, reason, nullptr, 0, body, body_len);
}

/* Serialize a settled handler result (a Response, or a 500 if it isn't one). */
static void mal_fetch_respond_after_body(MalFetchRequest *req, MalValue response);

/* ---------------------------------------------------------------------------
 * Streamed response bodies. The head goes out when the handler's Response
 * settles and its body stream is pumped to the socket: chunked, or fixed when the
 * handler declared a Content-Length. At most MAL_FETCH_PUMP_WINDOW bytes wait in
 * the transport, so a slow client stops the reads instead of buffering the stream.
 * A client that disconnects cancels the stream.
 * --------------------------------------------------------------------------- */

#define MAL_FETCH_PUMP_SEGMENT ((usize) 64 * 1024)
/* The transport's cap on queued response bytes. Each event-loop turn refills at most
 * one window, so a smaller one costs throughput on fast clients. */
#define MAL_FETCH_PUMP_WINDOW ((u64) 256 * 1024)

static MalValue mal_fetch_error_value(MalVm *vm, const char *message);
static void mal_fetch_invoke(MalVm *vm, MalValue receiver, const char *name, MalValue *args, i32 argc);

/* The pump's own reference goes last: callers hold one of their own. */
static void mal_fetch_pump_finish(MalFetchRequest *req) {
    if (req->pump_finished) return;
    req->pump_finished = true;
    free(req->pump_chunk);
    req->pump_chunk = nullptr;
    req->pump_chunk_length = 0;
    req->pump_chunk_offset = 0;
    req->pump_reader = mal_value_new_undefined();
    req->pump_reactions[0] = mal_value_new_undefined();
    req->pump_reactions[1] = mal_value_new_undefined();
    mal_fetch_request_release(req);
}

/* Cancel a body stream nobody will read, so its source can release what it holds.
 * The cancel promise reports nothing: the server has no one to report it to. */
static void mal_fetch_cancel_reader(MalVm *vm, MalValue reader, const char *message) {
    if (mal_fetch_streams == nullptr || !mal_value_is_object(reader)) return;
    MalValue roots[2] = {reader, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = message == nullptr ? mal_value_new_undefined() : mal_fetch_error_value(vm, message);
    MalValue promise = mal_fetch_streams->cancel(vm, roots[0], roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_NORMAL && mal_value_is_promise_object(promise))
        mal_promise_mark_handled(vm, mal_value_to_promise_object(promise));
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    mal_gc_unroot(&root);
}

static void mal_fetch_cancel_body(MalVm *vm, MalValue response, const char *message) {
    if (mal_fetch_streams == nullptr || !mal_value_is_response_object(response)) return;
    MalValue stream = mal_value_to_response_object(response)->body_stream;
    if (!mal_value_is_object(stream) || mal_readable_stream_is_locked(stream)) return;
    MalValue roots[2] = {response, mal_fetch_streams->reader(vm, stream)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    } else {
        mal_fetch_cancel_reader(vm, roots[1], message);
    }
    mal_gc_unroot(&root);
}

/*
 * A response body that fails after its head went out can no longer change the answer:
 * the client gets a truncated body, and the error goes to the server's log, as a failed
 * handler's does without an `error` option. That option is not called, since the
 * Response it returns has nowhere to go, and the process does not fail for one broken
 * response. A client that leaves cancels the body instead, which is no failure.
 */
static void mal_fetch_report_body_error(MalVm *vm, MalValue error) {
    MalValue roots[2] = {error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS],
            mal_intrinsic_string_key(vm, (const byte *) "console"), &roots[1])
        && mal_value_is_object(roots[1])) {
        mal_fetch_invoke(vm, roots[1], "error", roots, 1);
    }
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    mal_gc_unroot(&root);
}

/* Stop the pump and cut the response short, so the client sees an incomplete body
 * rather than a complete one. */
static void mal_fetch_pump_abort(MalVm *vm, MalFetchRequest *req, const char *message) {
    if (req->pump_finished) return;
    mal_fetch_request_retain(req);
    if (message != nullptr) mal_fetch_cancel_reader(vm, req->pump_reader, message);
    mal_fetch_pump_finish(req);
    if (req->conn != nullptr && !req->response_done) mal_http_conn_abort(req->conn);
    mal_fetch_request_release(req);
}

static void mal_fetch_pump(MalVm *vm, MalFetchRequest *req) {
    if (req->pump_finished) return;
    if (req->conn == nullptr || req->response_done) {
        mal_fetch_pump_abort(vm, req, "the client closed the connection");
        return;
    }
    while (req->pump_chunk != nullptr) {
        usize remaining = req->pump_chunk_length - req->pump_chunk_offset;
        usize length = remaining < MAL_FETCH_PUMP_SEGMENT ? remaining : MAL_FETCH_PUMP_SEGMENT;
        // A segment past the window would be refused; the write callback resumes.
        if (req->pump_written - req->pump_flushed + length > MAL_FETCH_PUMP_WINDOW) return;
        byte *segment;
        if (length == req->pump_chunk_length) {
            segment = req->pump_chunk;
            req->pump_chunk = nullptr;
        } else {
            segment = malloc(length);
            if (segment == nullptr) {
                mal_fetch_pump_abort(vm, req, "the response body could not be allocated");
                return;
            }
            memcpy(segment, req->pump_chunk + req->pump_chunk_offset, length);
            req->pump_chunk_offset += length;
            if (req->pump_chunk_offset == req->pump_chunk_length) {
                free(req->pump_chunk);
                req->pump_chunk = nullptr;
            }
        }
        req->pump_written += length;
        if (!mal_http_conn_response_write_owned(req->conn, segment, length, req->pump_written, false)) {
            // Past a declared Content-Length, or the connection is failing.
            free(segment);
            mal_fetch_pump_abort(vm, req, "the response body could not be sent");
            return;
        }
    }
    if (req->pump_chunk != nullptr || req->pump_reading) return;
    if (req->pump_ended) {
        byte *last = malloc(1);
        // Short of a declared Content-Length, the final write is refused.
        if (last == nullptr
            || !mal_http_conn_response_write_owned(req->conn, last, 0, req->pump_written, true)) {
            free(last);
            mal_fetch_pump_abort(vm, req, nullptr);
            return;
        }
        mal_fetch_pump_finish(req);
        return;
    }
    // The write callback resumes the pump once the window drains.
    if (req->pump_written - req->pump_flushed >= MAL_FETCH_PUMP_WINDOW) return;
    MalValue promise = mal_fetch_streams->read(vm, req->pump_reader);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_fetch_pump_abort(vm, req, nullptr);
        return;
    }
    req->pump_reading = true;
    mal_fetch_request_retain(req); // the reaction's
    mal_promise_perform_then(vm, promise, req->pump_reactions[0], req->pump_reactions[1],
        mal_value_new_undefined(), mal_value_new_undefined());
}

static MalValue mal_fetch_pump_on_read(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue callee) {
    (void) this_value; (void) nt;
    MalFetchRequest *req = mal_fetch_unbox_request(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    req->pump_reading = false;
    MalValue roots[2] = {arg_count > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!req->pump_finished) {
        MalBufferSourceSpan span;
        if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_DONE), &roots[1])) {
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            mal_fetch_pump_abort(vm, req, nullptr);
        } else if (mal_value_is_truthy(roots[1])) {
            req->pump_ended = true;
            mal_fetch_pump(vm, req);
        } else if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_VALUE), &roots[1])) {
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            mal_fetch_pump_abort(vm, req, nullptr);
        } else if (!mal_value_is_typed_array_object(roots[1])
            || mal_value_to_typed_array_object(roots[1])->kind != MAL_TA_UINT8
            || mal_buffer_source_span(roots[1], &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
            static const char message[] = "a response body chunk must be a Uint8Array";
            mal_fetch_report_body_error(vm, mal_fetch_error_value(vm, message));
            mal_fetch_pump_abort(vm, req, message);
        } else if (span.length == 0) {
            mal_fetch_pump(vm, req);
        } else {
            // The bytes are taken as the chunk is read; the stream's producer may
            // reuse its buffer afterwards.
            req->pump_chunk = malloc(span.length);
            if (req->pump_chunk == nullptr) {
                mal_fetch_pump_abort(vm, req, "the response body could not be allocated");
            } else {
                mal_buffer_source_span_read(&span, 0, req->pump_chunk, span.length);
                req->pump_chunk_length = span.length;
                req->pump_chunk_offset = 0;
                mal_fetch_pump(vm, req);
            }
        }
    }
    mal_gc_unroot(&root);
    mal_fetch_request_release(req);
    return mal_value_new_undefined();
}

static MalValue mal_fetch_pump_on_error(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt, MalValue callee) {
    (void) this_value; (void) nt;
    MalFetchRequest *req = mal_fetch_unbox_request(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    req->pump_reading = false;
    if (!req->pump_finished) mal_fetch_report_body_error(vm, arg_count > 0 ? args[0] : mal_value_new_undefined());
    // The stream errored, so there is nothing to cancel.
    mal_fetch_pump_abort(vm, req, nullptr);
    mal_fetch_request_release(req);
    return mal_value_new_undefined();
}

static void mal_fetch_pump_job(MalVm *vm, void *data, MalValue argument, bool is_reject) {
    (void) argument; (void) is_reject;
    MalFetchRequest *req = data;
    req->pump_scheduled = false;
    mal_fetch_pump(vm, req);
    mal_fetch_request_release(req);
}

/* Segments reached the socket. Runs on the transport's write path, so the pump
 * continues from a job instead of entering JavaScript here. */
static void mal_fetch_pump_flushed(void *data, u64 token) {
    MalFetchRequest *req = data;
    req->pump_flushed = token;
    if (req->pump_finished || req->pump_scheduled) return;
    req->pump_scheduled = true;
    mal_fetch_request_retain(req);
    mal_vm_enqueue_host_job(req->vm, mal_fetch_pump_job, req, false, mal_value_new_undefined());
}

static void mal_fetch_disconnect_job(MalVm *vm, void *data, MalValue argument, bool is_reject) {
    (void) argument; (void) is_reject;
    MalFetchRequest *req = data;
    mal_fetch_pump_abort(vm, req, "the client closed the connection");
    mal_fetch_request_release(req);
}

static void mal_fetch_signal_abort_job(MalVm *vm, void *data, MalValue argument, bool is_reject) {
    (void) argument; (void) is_reject;
    MalFetchRequest *req = data;
    MalValue signal = req->signal;
    req->signal = mal_value_new_undefined();
    if (mal_value_is_object(signal)) {
        MalRootSpan root;
        mal_gc_root(&root, &signal, 1);
        mal_abort_signal_abort(vm, signal, mal_value_new_undefined());
        mal_gc_unroot(&root);
    }
    mal_fetch_request_release(req);
}

/* The client closed or ended its side before the response reached it, as Node's
 * server treats an ended request. Runs where JavaScript may not, so a signal the
 * handler holds aborts from a job; one read later starts out aborted. */
static void mal_fetch_client_gone(MalFetchRequest *req) {
    if (req->response_sent || req->client_gone) return;
    req->client_gone = true;
    if (!mal_value_is_object(req->signal) || req->signal_abort_scheduled) return;
    if (req->server != nullptr && req->server->torn_down) return;
    req->signal_abort_scheduled = true;
    mal_fetch_request_retain(req);
    mal_vm_enqueue_host_job(req->vm, mal_fetch_signal_abort_job, req, false, mal_value_new_undefined());
}

/* The transport resets this hook for every request and calls it only while the
 * transaction holds the connection, so `req` is alive. */
static void mal_fetch_peer_end(void *data) {
    mal_fetch_client_gone(data);
}

/* The connection failed. Runs where JavaScript may not, so the body and response
 * streams learn of it from jobs. */
static void mal_fetch_disconnected(MalFetchRequest *req) {
    mal_fetch_client_gone(req);
    mal_fetch_body_abandon(req, "the connection closed before the request body ended");
    if (!req->pumping || req->pump_finished || req->disconnect_scheduled) return;
    if (req->server != nullptr && req->server->torn_down) {
        // The isolate is going away and runs no more jobs.
        mal_fetch_pump_finish(req);
        return;
    }
    req->disconnect_scheduled = true;
    mal_fetch_request_retain(req);
    mal_vm_enqueue_host_job(req->vm, mal_fetch_disconnect_job, req, false, mal_value_new_undefined());
}

/* Commit the head and start pumping the Response's body stream. */
static void mal_fetch_respond_stream(MalVm *vm, MalFetchRequest *req, MalValue response,
    const char *reason, const char *block, usize block_length) {
    MalResponseObject *r = mal_value_to_response_object(response);
    if (mal_readable_stream_is_locked(r->body_stream) || mal_readable_stream_is_disturbed(r->body_stream)) {
        mal_fetch_respond_text(req, 500, "Internal Server Error",
            "handler returned a used body", 28);
        return;
    }
    MalValue roots[3] = {response, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_fetch_streams->reader(vm, r->body_stream);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_gc_unroot(&root);
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
        return;
    }
    i64 declared = mal_fetch_declared_length(r);
    // HTTP/1.0 has no chunked coding, so an unmeasured body ends with the connection.
    bool chunked = declared < 0 && !req->http10;
    if (declared < 0 && req->http10) mal_http_conn_close_after_response(req->conn);
    mal_http_conn_on_response_write(req->conn, mal_fetch_pump_flushed, req);
    if (!mal_http_conn_response_start(req->conn, r->status, reason, block, block_length,
            declared, declared, chunked, nullptr, nullptr)) {
        mal_fetch_cancel_reader(vm, roots[1], nullptr);
        mal_gc_unroot(&root);
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
        return;
    }
    req->responded = true;
    req->pumping = true;
    req->pump_reader = roots[1];
    mal_fetch_live_add(req);
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalString *name = mal_intrinsic_static_ascii(vm, (const byte *) "");
    MalValue slot = mal_fetch_box_request(req);
    req->pump_reactions[0] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, name, mal_fetch_pump_on_read, &slot, 1));
    req->pump_reactions[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, name, mal_fetch_pump_on_error, &slot, 1));
    mal_fetch_request_retain(req); // the pump's
    mal_gc_unroot(&root);
    mal_fetch_pump(vm, req);
}

static void mal_fetch_respond_with(MalFetchRequest *req, MalValue result) {
    MalVm *vm = req->vm;
    if (req->conn == nullptr || req->responded) {
        // Nobody reads this body; its source may hold timers or sockets.
        mal_fetch_cancel_body(vm, result, nullptr);
        return;
    }
    if (!mal_value_is_response_object(result)) {
        mal_fetch_respond_text(req, 500, "Internal Server Error",
            "handler must return a Response", 30);
        return;
    }
    MalResponseObject *r = mal_value_to_response_object(result);
    // Response.error() is a network error, not a message: status 0 has no status
    // line and its statusText/headers are not answers to this request. Anything
    // outside the wire range would emit "HTTP/1.1 0 ..." and desynchronize the peer.
    if (r->status < 100 || r->status > 599) {
        mal_fetch_respond_text(req, 500, "Internal Server Error",
            "handler returned a network error response", 41);
        return;
    }
    bool sends_body = !req->head_request && r->status >= 200 && r->status != 204 && r->status != 304;
    bool streamed = r->body == nullptr && mal_value_is_object(r->body_stream);
    // The request body has a stream, so the response body may read it after the head
    // has gone out, when no 100 can come first anymore.
    if (req->body_mode == MAL_FETCH_BODY_STREAM && streamed) mal_fetch_continue(req);
    if (sends_body && streamed && mal_fetch_streams == nullptr) {
        mal_fetch_respond_after_body(req, result);
        return;
    }
    usize hlen = 0;
    bool serialized = false;
    char stack_block[512];
    char *block = mal_fetch_serialize_headers(
        r, stack_block, sizeof(stack_block), &hlen, &serialized);
    if (!serialized) {
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
        return;
    }
    const char *reason = mal_fetch_reason(r->status);
    char *custom_reason = nullptr;
    if (mal_value_is_string(r->status_text)) {
        MalString *status_text = mal_value_to_string(r->status_text);
        usize length = mal_string_length(status_text);
        if (length > 0) {
            custom_reason = malloc(length + 1);
            if (custom_reason != nullptr) {
                const c16 *units = mal_string_code_units(status_text);
                for (usize i = 0; i < length; i++) custom_reason[i] = (char) units[i];
                custom_reason[length] = '\0';
                reason = custom_reason;
            }
        }
    }

    // A body on HEAD or an entity-forbidden status desynchronizes the response queue
    // of every keep-alive peer, so transmit nothing and only advertise the length
    // where RFC 9110 still expects one: HEAD mirrors GET, and 304 may repeat the
    // length of the 200 it stands for, while 1xx and 204 carry none. A buffered body
    // is measured; a bodiless HEAD or 304 can only state the handler's length.
    bool entity_forbidden =
        (r->status >= 100 && r->status < 200) || r->status == 204 || r->status == 304;
    if (sends_body && streamed) {
        MalValue response = result;
        MalRootSpan root;
        mal_gc_root(&root, &response, 1);
        mal_fetch_respond_stream(vm, req, response, reason, block, hlen);
        mal_gc_unroot(&root);
        free(custom_reason);
        if (block != stack_block) free(block);
        return;
    }
    req->responded = true;
    if (entity_forbidden) {
        i64 declared = r->status == 304 ? mal_fetch_declared_length(r) : -1;
        mal_http_conn_respond_framed(
            req->conn, r->status, reason, block, hlen, "", 0, declared);
    } else if (req->head_request) {
        i64 declared = r->body_len == 0 ? mal_fetch_declared_length(r) : -1;
        mal_http_conn_respond_framed(req->conn, r->status, reason, block, hlen, "", 0,
            declared >= 0 ? declared : (i64) r->body_len);
    } else {
        mal_http_conn_respond(req->conn, r->status, reason, block, hlen,
            r->body != nullptr ? r->body : "", r->body_len);
    }
    free(custom_reason);
    if (block != stack_block) free(block);
    if (streamed) mal_fetch_cancel_body(vm, result, nullptr);
}

static MalValue mal_fetch_on_fulfilled(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt,
    MalValue callee) {
    (void) vm;
    (void) this_value;
    (void) nt;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalFetchRequest *req =
        mal_fetch_unbox_request(mal_native_function_object_get_slot(self, 0));
    mal_fetch_respond_with(req, arg_count >= 1 ? args[0] : mal_value_new_undefined());
    mal_fetch_request_release(req);
    return mal_value_new_undefined();
}

static MalValue mal_fetch_on_rejected(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt,
    MalValue callee) {
    (void) vm;
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) nt;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalFetchRequest *req =
        mal_fetch_unbox_request(mal_native_function_object_get_slot(self, 0));
    mal_fetch_respond_text(req, 500, "Internal Server Error", "handler rejected", 16);
    mal_fetch_request_release(req);
    return mal_value_new_undefined();
}

/* A streamed Response's bytes arrived: answer with them as a buffered body. */
static MalValue mal_fetch_on_body(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue nt,
    MalValue callee) {
    (void) this_value;
    (void) nt;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalFetchRequest *req =
        mal_fetch_unbox_request(mal_native_function_object_get_slot(self, 0));
    MalValue response = mal_native_function_object_get_slot(self, 1);
    MalBufferSourceSpan span;
    MalResponseObject *r = mal_value_to_response_object(response);
    if (arg_count < 1 || mal_buffer_source_span(args[0], &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
    } else {
        byte *body = malloc(span.length == 0 ? 1 : span.length);
        if (body == nullptr) {
            mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
        } else {
            mal_buffer_source_span_read(&span, 0, body, span.length);
            r->body = body;
            r->body_len = span.length;
            r->body_charge = span.length == 0 ? 1 : span.length;
            mal_heap_charge_external(&vm->heap, r->body_charge);
            mal_fetch_respond_with(req, response);
        }
    }
    mal_fetch_request_release(req);
    return mal_value_new_undefined();
}

// Without stream operations linked, a Response with a stream body is read first.
static void mal_fetch_respond_after_body(MalFetchRequest *req, MalValue response) {
    MalVm *vm = req->vm;
    MalValue roots[4] = {response, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan rs;
    mal_gc_root(&rs, roots, countof(roots));
    MalCompletion bytes = {.kind = MAL_COMPLETION_THROW};
    if (mal_vm_get_property(vm, response,
            mal_intrinsic_string_key(vm, (const byte *) "arrayBuffer"), &roots[1])
        && mal_value_is_callable(roots[1])) {
        bytes = mal_vm_call_value(vm, roots[1], response, nullptr, 0);
    }
    if (bytes.kind == MAL_COMPLETION_THROW || vm->completion.kind == MAL_COMPLETION_THROW) {
        vm->completion =
            (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_gc_unroot(&rs);
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
        return;
    }
    roots[1] = bytes.value;
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalString *name = mal_intrinsic_ascii(vm, (const byte *) "");
    MalValue slots[2] = {mal_fetch_box_request(req), response};
    roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, name, mal_fetch_on_body, slots, 2));
    roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, name, mal_fetch_on_rejected, slots, 1));
    // Exactly one reaction runs, so one reference covers the pair.
    mal_fetch_request_retain(req);
    mal_promise_perform_then(vm, roots[1], roots[2], roots[3],
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&rs);
}

/* The single reaction to a Response the handler returned synchronously. */
static void mal_fetch_settle_job(MalVm *vm, void *data, MalValue argument, bool is_reject) {
    (void) vm;
    MalFetchRequest *req = data;
    if (is_reject) {
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler rejected", 16);
    } else {
        mal_fetch_respond_with(req, argument);
    }
    mal_fetch_request_release(req);
}

static const char *mal_fetch_head_header(void *context, const char *name, usize *length) {
    const char *value = nullptr;
    return mal_fetch_snapshot_header(context, name, &value, length) ? value : nullptr;
}

/* Answer from the route's asset handle in C: no Request, Response or promise. */
static void mal_fetch_dispatch_asset(MalVm *vm, MalFetchRequest *req) {
    MalValue handle = mal_fetch_server_field(vm, req->server, MAL_FETCH_SERVER_ASSET);
    MalRootSpan root;
    mal_gc_root(&root, &handle, 1);
    MalHttpAssetRequest request = {
        .method = req->head.method,
        .method_length = req->head.method_len,
        .target = req->head.target,
        .target_length = req->head.target_len,
        .header = mal_fetch_head_header,
        .context = &req->head,
    };
    MalHttpAssetReply reply;
    bool replied = mal_http_asset_reply(vm, req->server->route, handle, &request, &reply);
    mal_gc_unroot(&root);
    if (!replied) {
        vm->completion =
            (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_http_asset_reply_dispose(&reply);
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
        return;
    }
    char block[MAL_HTTP_ASSET_REPLY_HEADERS * 200];
    usize length = 0;
    for (usize i = 0; i < reply.header_count; i++) {
        int written = snprintf(block + length, sizeof block - length, "%s: %s\r\n",
            reply.headers[i].name, reply.headers[i].value);
        if (written > 0 && (usize) written < sizeof block - length) length += (usize) written;
    }
    req->responded = true;
    const char *reason = mal_fetch_reason(reply.status);
    if (reply.status == 304) {
        mal_http_conn_respond_framed(req->conn, reply.status, reason, block, length, "", 0, -1);
    } else if (req->head_request) {
        mal_http_conn_respond_framed(req->conn, reply.status, reason, block, length, "", 0,
            (i64) reply.body_length);
    } else {
        mal_http_conn_respond(req->conn, reply.status, reason, block, length,
            (const char *) reply.body, reply.body_length);
    }
    mal_http_asset_reply_dispose(&reply);
}

/* Run the WinterTC handler, at the head for a streamed body and otherwise once the
 * whole request is buffered. */
static void mal_fetch_dispatch(MalVm *vm, MalFetchRequest *req) {
    if (req->responded || req->conn == nullptr) return;
    if (req->body_overflow) {
        mal_http_conn_close_after_response(req->conn);
        mal_fetch_respond_text(req, 413, "Content Too Large", "request body too large", 22);
        return;
    }
    if (req->body_failed) {
        mal_http_conn_close_after_response(req->conn);
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
        return;
    }
    if (req->server != nullptr && req->server->route != nullptr) {
        mal_fetch_dispatch_asset(vm, req);
        return;
    }
    MalValue handler = mal_fetch_server_handler(vm, req->server);
    if (!mal_value_is_callable(handler)) {
        mal_fetch_respond_text(req, 500, "Internal Server Error", "no handler", 10);
        return;
    }

    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan rs;
    mal_gc_root(&rs, roots, countof(roots));
    roots[0] = mal_fetch_make_request(vm, req);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        vm->completion =
            (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_gc_unroot(&rs);
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
        return;
    }
    MalCompletion c = mal_vm_call_value(vm, handler, mal_value_new_undefined(), &roots[0], 1);
    if (c.kind == MAL_COMPLETION_THROW) {
        // Swallow the handler's synchronous throw so it doesn't leak into the loop.
        vm->completion =
            (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_gc_unroot(&rs);
        mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
        return;
    }

    roots[1] = c.value;
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalString *name = mal_intrinsic_static_ascii(vm, (const byte *) "");
    MalValue request_slot = mal_fetch_box_request(req);
    if (mal_value_is_response_object(roots[1])) {
        // Promise.resolve(response).then(onFulfilled, onRejected) runs exactly one
        // reaction. Perform its single Get(response, "then") here and queue that
        // reaction as a host job where the settled promise would have, so neither the
        // promise nor any callback function is allocated. Only a callable `then` needs
        // a real promise to adopt the thenable.
        MalValue then;
        bool read = mal_vm_get_property(
            vm, roots[1], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_THEN), &then);
        if (!read || !mal_value_is_callable(then)) {
            if (!read) {
                roots[1] = vm->completion.value;
                vm->completion = (MalCompletion) {
                    .kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            }
            mal_fetch_request_retain(req);
            mal_vm_enqueue_host_job(vm, mal_fetch_settle_job, req, !read, roots[1]);
            mal_gc_unroot(&rs);
            return;
        }
        roots[0] = then; // the handler has returned; the Request no longer needs a root
        MalPromiseObject *adopting = mal_promise_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]));
        MalValue thenable = roots[1];
        roots[1] = mal_value_from_promise_object(adopting);
        MalValue resolve;
        MalValue reject;
        mal_promise_create_resolving(vm, roots[1], &resolve, &reject);
        mal_vm_enqueue_thenable_job(vm, roots[0], thenable, resolve, reject);
    } else {
        // Normalize any other result to a promise and respond when it settles.
        MalValue promise;
        if (!mal_promise_resolve_value(vm, roots[1], &promise)) {
            vm->completion = (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            mal_gc_unroot(&rs);
            mal_fetch_respond_text(req, 500, "Internal Server Error", "handler error", 13);
            return;
        }
        roots[1] = promise;
    }

    MalNativeFunctionObject *on_fulfilled = mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, name, mal_fetch_on_fulfilled, &request_slot, 1);
    MalNativeFunctionObject *on_rejected = mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, name, mal_fetch_on_rejected, &request_slot, 1);
    // Exactly one reaction runs, so one reference covers the pair.
    mal_fetch_request_retain(req);
    mal_promise_perform_then(vm, roots[1],
        mal_value_from_native_function_object(on_fulfilled),
        mal_value_from_native_function_object(on_rejected),
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&rs);
}

/* Transport → buffer. The codec owns framing; this only bounds the total body. */
static void mal_fetch_request_data(void *data, byte *owned_bytes, usize length) {
    MalFetchRequest *req = data;
    if (req->body_overflow || req->body_failed) {
        free(owned_bytes);
        return;
    }
    if (length > req->body_max - req->body_len) {
        req->body_overflow = true;
        free(owned_bytes);
        if (req->conn != nullptr) mal_http_conn_request_discard(req->conn);
        return;
    }
    usize required = req->body_len + length;
    if (required > req->body_cap) {
        usize capacity = req->body_cap == 0 ? 1024 : req->body_cap;
        while (capacity < required) {
            if (capacity > req->body_max / 2) {
                capacity = req->body_max;
                break;
            }
            capacity *= 2;
        }
        byte *grown = realloc(req->body, capacity);
        if (grown == nullptr) {
            req->body_failed = true;
            free(owned_bytes);
            if (req->conn != nullptr) mal_http_conn_request_discard(req->conn);
            return;
        }
        req->body = grown;
        req->body_cap = capacity;
    }
    memcpy(req->body + req->body_len, owned_bytes, length);
    req->body_len = required;
    free(owned_bytes);
}

static void mal_fetch_request_end(void *data, bool success) {
    MalFetchRequest *req = data;
    req->request_done = true;
    // conn_close invokes the request-end callback after freeing the transport and
    // invokes the response-complete callback afterwards. On failure the transport
    // is therefore already gone; touching req->conn here would recreate the
    // disconnect use-after-free this state is meant to prevent.
    if (!success) {
        req->conn = nullptr;
        return;
    }
    if (req->conn == nullptr) return;
    mal_http_conn_request_release(req->conn);
    mal_fetch_dispatch(req->vm, req);
}

/* ---------------------------------------------------------------------------
 * Streamed request bodies. When the program links Web Streams, a request with a
 * body reaches its handler as soon as the head arrives and the body stays on the
 * connection until something reads it. A consume method such as text() collects
 * it natively; `request.body` pulls it through a ReadableStream that grants one
 * read credit per pull, so a slow reader stops the socket instead of buffering.
 * --------------------------------------------------------------------------- */

#define MAL_FETCH_BODY_CREDIT ((usize) 64 * 1024)

/* Tell a client that expects 100-continue to send the body now that something reads
 * it. Once the final response has started no 100 can precede it, and the transport
 * closes the connection after the response instead. */
static void mal_fetch_continue(MalFetchRequest *req) {
    if (!req->continue_pending) return;
    req->continue_pending = false;
    if (req->conn == nullptr || req->request_done) return;
    (void) mal_http_conn_write_interim(req->conn, 100, "Continue", nullptr, 0);
}

static MalValue mal_fetch_error_value(MalVm *vm, const char *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) message);
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    return error;
}

/* `receiver[name](...args)`. A throw is dropped: the stream or promise it reaches
 * reports its own failure. */
static void mal_fetch_invoke(MalVm *vm, MalValue receiver, const char *name, MalValue *args, i32 argc) {
    MalValue roots[2] = {receiver, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_vm_get_property(vm, receiver, mal_intrinsic_string_key(vm, (const byte *) name), &roots[1])
        && mal_value_is_callable(roots[1])) {
        (void) mal_vm_call_value(vm, roots[1], receiver, args, argc);
    }
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    mal_gc_unroot(&root);
}

/* Drop the body's JavaScript state; it no longer reaches the transaction. */
static void mal_fetch_body_forget(MalFetchRequest *req) {
    req->body_request = mal_value_new_undefined();
    req->body_controller = mal_value_new_undefined();
    req->body_resolve = mal_value_new_undefined();
    req->body_reject = mal_value_new_undefined();
}

/* The served Request's body now lives in its own bytes or stream. A failed body
 * keeps the link instead, so a consumer that comes later learns why. */
static void mal_fetch_body_detach(MalFetchRequest *req) {
    MalValue request = req->body_request;
    mal_fetch_body_forget(req);
    if (!mal_value_is_request_object(request)) return;
    MalRequestObject *r = mal_value_to_request_object(request);
    if (r->pending != req) return;
    r->pending = nullptr;
    mal_fetch_request_release(req);
}

/* Every path that drops a body also settles or forgets its JavaScript state: the
 * live list traces that state, and it holds the Request that holds the transaction. */
static void mal_fetch_body_drop(MalFetchRequest *req, const char *message) {
    req->body_mode = MAL_FETCH_BODY_DONE;
    req->body_error = message;
    free(req->body);
    req->body = nullptr;
    req->body_len = 0;
    req->body_cap = 0;
}

/* Tell a dropped body's stream or pending consume why it ended, and let go of them. */
static void mal_fetch_body_report(MalVm *vm, MalFetchRequest *req) {
    MalValue roots[3] = {req->body_controller, req->body_reject, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_fetch_body_forget(req);
    if (mal_value_is_object(roots[0]) || mal_value_is_callable(roots[1])) {
        roots[2] = mal_fetch_error_value(vm, req->body_error);
        if (mal_value_is_object(roots[0])) {
            mal_fetch_invoke(vm, roots[0], "error", &roots[2], 1);
        } else {
            (void) mal_vm_call_value(vm, roots[1], mal_value_new_undefined(), &roots[2], 1);
            vm->completion = (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        }
    }
    mal_gc_unroot(&root);
}

/* Fail a streamed body: its stream errors and a pending consume rejects. */
static void mal_fetch_body_fail(MalVm *vm, MalFetchRequest *req, const char *message) {
    if (!req->streaming || req->body_mode == MAL_FETCH_BODY_DONE) return;
    mal_fetch_body_drop(req, message);
    mal_fetch_body_report(vm, req);
}

static void mal_fetch_body_report_job(MalVm *vm, void *data, MalValue argument, bool is_reject) {
    (void) argument; (void) is_reject;
    MalFetchRequest *req = data;
    mal_fetch_body_report(vm, req);
    mal_fetch_request_release(req);
}

/* Fail a streamed body from where JavaScript may not run: a stream or consume that
 * waits on it learns why from a job. */
static void mal_fetch_body_abandon(MalFetchRequest *req, const char *message) {
    if (!req->streaming || req->body_mode == MAL_FETCH_BODY_DONE) return;
    mal_fetch_body_drop(req, message);
    bool waiting = mal_value_is_object(req->body_controller) || mal_value_is_callable(req->body_reject);
    if (!waiting || (req->server != nullptr && req->server->torn_down)) {
        mal_fetch_body_forget(req);
        return;
    }
    mal_fetch_request_retain(req);
    mal_vm_enqueue_host_job(req->vm, mal_fetch_body_report_job, req, false, mal_value_new_undefined());
}

/* Hand a received segment to the body stream without copying it. */
static void mal_fetch_body_enqueue(MalVm *vm, MalFetchRequest *req, byte *owned, usize length) {
    MalArrayBufferObject *buffer = mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        owned, (u32) length, false);
    if (buffer == nullptr) {
        mal_fetch_body_fail(vm, req, "the request body could not be allocated");
        return;
    }
    MalValue roots[2] = {mal_value_from_array_buffer_object(buffer), req->body_controller};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalTypedArrayObject *view = mal_typed_array_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        buffer, MAL_TA_UINT8, 0, (u32) length, false);
    if (view == nullptr) {
        mal_gc_unroot(&root);
        mal_fetch_body_fail(vm, req, "the request body could not be allocated");
        return;
    }
    roots[0] = mal_value_from_typed_array_object(view);
    mal_fetch_invoke(vm, roots[1], "enqueue", &roots[0], 1);
    mal_gc_unroot(&root);
}

static bool mal_fetch_body_buffer(MalFetchRequest *req, const byte *bytes, usize length) {
    usize required = req->body_len + length;
    if (required > req->body_cap) {
        usize capacity = req->body_cap == 0 ? 1024 : req->body_cap;
        while (capacity < required) capacity = capacity > SIZE_MAX / 2 ? required : capacity * 2;
        byte *grown = realloc(req->body, capacity);
        if (grown == nullptr) return false;
        req->body = grown;
        req->body_cap = capacity;
    }
    memcpy(req->body + req->body_len, bytes, length);
    req->body_len = required;
    return true;
}

static void mal_fetch_stream_body_data(void *data, byte *owned_bytes, usize length) {
    MalFetchRequest *req = data;
    MalVm *vm = req->vm;
    if (req->body_mode == MAL_FETCH_BODY_DONE || length == 0) {
        free(owned_bytes);
        return;
    }
    if (length > req->body_max - req->body_seen) {
        free(owned_bytes);
        if (req->conn != nullptr) {
            mal_http_conn_request_discard(req->conn);
            mal_http_conn_close_after_response(req->conn);
        }
        mal_fetch_body_fail(vm, req, "the request body exceeds the server's maxRequestBodySize");
        mal_fetch_respond_text(req, 413, "Content Too Large", "request body too large", 22);
        return;
    }
    req->body_seen += length;
    if (req->body_mode == MAL_FETCH_BODY_STREAM) {
        mal_fetch_body_enqueue(vm, req, owned_bytes, length);
        return;
    }
    bool buffered = mal_fetch_body_buffer(req, owned_bytes, length);
    free(owned_bytes);
    if (!buffered) mal_fetch_body_fail(vm, req, "the request body could not be allocated");
}

/* A collected body is complete: settle its consume promise. */
static void mal_fetch_body_collected(MalVm *vm, MalFetchRequest *req) {
    MalValue roots[4] = {req->body_request, req->body_resolve, req->body_reject,
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalRequestObject *r = mal_value_to_request_object(roots[0]);
    MalFetchBody body = {
        .owner = &r->object,
        .bytes = req->body != nullptr ? req->body : (byte *) "",
        .length = req->body_len,
        .stream = &r->body_stream,
        .used = &r->body_used,
    };
    roots[3] = req->convert_body(vm, roots[0], &body);
    MalValue settler = roots[1];
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[3] = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        settler = roots[2];
    }
    if (mal_value_is_callable(settler)) (void) mal_vm_call_value(vm, settler, mal_value_new_undefined(), &roots[3], 1);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    mal_gc_unroot(&root);
}

static void mal_fetch_stream_body_end(void *data, bool success) {
    MalFetchRequest *req = data;
    req->request_done = true;
    if (!success) {
        // The transport is freed already; its response report follows and releases
        // the transport's reference.
        req->conn = nullptr;
        mal_fetch_disconnected(req);
        return;
    }
    if (req->conn != nullptr) mal_http_conn_request_release(req->conn);
    MalVm *vm = req->vm;
    mal_fetch_request_retain(req);
    MalValue roots[1] = {req->body_request};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalFetchBodyMode mode = req->body_mode;
    if (mode != MAL_FETCH_BODY_DONE) req->body_mode = MAL_FETCH_BODY_DONE;
    if (mode == MAL_FETCH_BODY_STREAM) {
        mal_fetch_invoke(vm, req->body_controller, "close", nullptr, 0);
    } else if (mode == MAL_FETCH_BODY_COLLECT) {
        mal_fetch_body_collected(vm, req);
    } else if (mode == MAL_FETCH_BODY_IDLE && mal_value_is_request_object(roots[0])) {
        // Everything arrived before anyone asked: the Request keeps the bytes.
        MalRequestObject *r = mal_value_to_request_object(roots[0]);
        r->body = req->body != nullptr ? req->body : malloc(1);
        if (r->body != nullptr) {
            r->body_len = req->body_len;
            mal_request_body_adopted(&vm->heap, r, req->body_cap);
            req->body = nullptr;
            req->body_len = 0;
            req->body_cap = 0;
        }
    }
    free(req->body);
    req->body = nullptr;
    req->body_len = 0;
    req->body_cap = 0;
    // A dropped body's JavaScript state belongs to the path that dropped it, which
    // may still have a report pending.
    if (req->body_error == nullptr) mal_fetch_body_detach(req);
    mal_gc_unroot(&root);
    mal_fetch_transport_side_done(req);
    mal_fetch_request_release(req);
}

static MalFetchRequest *mal_fetch_source_request(MalValue callee) {
    MalValue request = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    return mal_value_is_request_object(request) ? mal_value_to_request_object(request)->pending : nullptr;
}

static MalValue mal_fetch_source_start(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) nt;
    MalFetchRequest *req = mal_fetch_source_request(callee);
    if (req != nullptr && argc > 0) req->body_controller = args[0];
    return mal_value_new_undefined();
}

static MalValue mal_fetch_source_pull(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt;
    MalFetchRequest *req = mal_fetch_source_request(callee);
    if (req == nullptr || req->body_mode != MAL_FETCH_BODY_STREAM) return mal_value_new_undefined();
    mal_fetch_continue(req);
    req->body_pulled = true;
    if (req->conn != nullptr && !req->request_done)
        (void) mal_http_conn_request_read_credit(req->conn, MAL_FETCH_BODY_CREDIT);
    return mal_value_new_undefined();
}

static MalValue mal_fetch_source_cancel(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt;
    MalFetchRequest *req = mal_fetch_source_request(callee);
    if (req == nullptr || req->body_mode != MAL_FETCH_BODY_STREAM) return mal_value_new_undefined();
    mal_fetch_body_drop(req, "the request body was cancelled");
    mal_fetch_body_forget(req);
    if (req->conn != nullptr && !req->request_done) mal_http_conn_request_discard(req->conn);
    return mal_value_new_undefined();
}

/* Give a served Request whose body is still on its connection a body stream, as
 * any access other than a consume method needs one. False after throwing. */
static bool mal_fetch_pending_settle(MalVm *vm, MalRequestObject *r) {
    if (r->pending == nullptr || !mal_value_is_undefined(r->body_stream) || mal_fetch_streams == nullptr)
        return true;
    MalFetchRequest *req = r->pending;
    MalValue roots[3] = {mal_value_from_request_object(r), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *source = mal_intrinsic_new_object(vm);
    roots[1] = mal_value_from_object(source);
    static const struct {
        const char *name;
        MalNativeFunctionCallback callback;
    } methods[] = {
        {"start", mal_fetch_source_start},
        {"pull", mal_fetch_source_pull},
        {"cancel", mal_fetch_source_cancel},
    };
    for (usize i = 0; i < countof(methods); i++) {
        roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) methods[i].name), 1, methods[i].callback,
            &roots[0], 1));
        mal_intrinsic_define_data(vm, source, (const byte *) methods[i].name, roots[2],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    bool idle = req->body_mode == MAL_FETCH_BODY_IDLE && !r->body_used;
    if (idle) req->body_mode = MAL_FETCH_BODY_STREAM;
    roots[2] = mal_fetch_streams->create(vm, roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        if (idle) req->body_mode = MAL_FETCH_BODY_IDLE;
        mal_gc_unroot(&root);
        return false;
    }
    r->body_stream = roots[2];
    mal_gc_card(&r->object.header, roots[2]);
    if (idle && req->body_len > 0) {
        // Bytes that arrived before the stream existed come first.
        byte *early = req->body;
        usize length = req->body_len;
        req->body = nullptr;
        req->body_len = 0;
        req->body_cap = 0;
        mal_fetch_body_enqueue(vm, req, early, length);
    } else if (!idle && req->body_mode == MAL_FETCH_BODY_DONE && req->body_error != nullptr) {
        roots[1] = mal_fetch_error_value(vm, req->body_error);
        mal_fetch_invoke(vm, req->body_controller, "error", &roots[1], 1);
        req->body_controller = mal_value_new_undefined();
    } else if (!idle) {
        // A consume method took the body, so its stream is disturbed and locked.
        req->body_controller = mal_value_new_undefined();
        (void) mal_fetch_streams->consume(vm, roots[2]);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

/* A consume method on a served Request whose body is still on its connection.
 * Returns false when the ordinary body path applies. */
static bool mal_fetch_pending_consume(
    MalVm *vm, MalValue self, MalFetchBodyConvert convert, MalValue *out) {
    if (!mal_value_is_request_object(self)) return false;
    MalRequestObject *r = mal_value_to_request_object(self);
    MalFetchRequest *req = r->pending;
    if (req == nullptr || !mal_value_is_undefined(r->body_stream)) return false;
    if (r->body_used || req->body_mode != MAL_FETCH_BODY_IDLE) {
        MalValue error = mal_fetch_error_value(vm, r->body_used || req->body_error == nullptr
            ? "Body has already been used" : req->body_error);
        *out = mal_fetch_reject(vm, error);
        return true;
    }
    MalValue roots[4] = {self, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_promise_new_capability(vm, vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR],
            &roots[1], &roots[2], &roots[3])) {
        mal_gc_unroot(&root);
        *out = mal_fetch_reject_completion(vm);
        return true;
    }
    r->body_used = true;
    req->body_mode = MAL_FETCH_BODY_COLLECT;
    req->convert_body = convert;
    req->body_resolve = roots[2];
    req->body_reject = roots[3];
    mal_fetch_continue(req);
    if (req->conn != nullptr && !req->request_done) mal_http_conn_request_autoread(req->conn);
    *out = roots[1];
    mal_gc_unroot(&root);
    return true;
}

/* Bytes that may appear in a reg-name. Everything a URL parser treats as a
 * component boundary is excluded, so the composed "http://" + Host + target can
 * never resolve to an authority other than the one the peer sent. */
static bool mal_fetch_host_reg_char(byte c) {
    if (c <= 0x20 || c >= 0x7f) return false;
    switch (c) {
        case '"': case '#': case '%': case '\'': case '/': case ':': case '<':
        case '>': case '?': case '@': case '[': case '\\': case ']': case '^':
        case '`': case '{': case '|': case '}':
            return false;
        default: return true;
    }
}

/* Validate a Host field as RFC 9110 `uri-host [ ":" port ]`. Userinfo, embedded
 * path/query/fragment delimiters, whitespace, control bytes, an unbracketed IPv6
 * literal, and an empty or out-of-range port are all rejected rather than
 * normalized, because every one of them makes the origin the application derives
 * from request.url differ from the origin a proxy in front of it derived. */
static bool mal_fetch_host_valid(const char *value, usize length) {
    if (length == 0 || length > MAL_FETCH_HOST_MAX) return false;
    usize host_end;
    if (value[0] == '[') {
        usize close = 0;
        bool colon = false;
        for (usize i = 1; i < length; i++) {
            byte c = (byte) value[i];
            if (c == ']') {
                close = i;
                break;
            }
            if (c == ':') {
                colon = true;
                continue;
            }
            bool hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')
                || (c >= 'A' && c <= 'F');
            if (!hex && c != '.') return false;
        }
        if (close < 2 || !colon) return false;
        host_end = close + 1;
    } else {
        host_end = length;
        for (usize i = 0; i < length; i++) {
            if (value[i] == ':') {
                host_end = i;
                break;
            }
            if (!mal_fetch_host_reg_char((byte) value[i])) return false;
        }
        if (host_end == 0) return false;
    }
    if (host_end == length) return true;
    if (value[host_end] != ':') return false;
    usize digits = length - host_end - 1;
    if (digits == 0 || digits > 5) return false;
    u32 port = 0;
    for (usize i = host_end + 1; i < length; i++) {
        if (value[i] < '0' || value[i] > '9') return false;
        port = port * 10 + (u32) (value[i] - '0');
    }
    return port <= 65535;
}

static void mal_fetch_stream_handler(
    void *data, MalVm *vm, MalHttpConn *conn, const MalHttpCodecHead *head) {
    // Reject over-long targets before composing an absolute URL from them; leaving
    // the stream callbacks unregistered makes the transport discard the body.
    const char *host = nullptr;
    usize host_len = 0;
    usize host_count = 0;
    for (usize i = 0; i < head->field_count; i++) {
        const MalHttpCodecField *field = &head->fields[i];
        if (field->name_length != 4) continue;
        const char *name = (const char *) mal_http_codec_field_name(head, field);
        if (mal_ascii_to_lower((u8) name[0]) != 'h'
            || mal_ascii_to_lower((u8) name[1]) != 'o'
            || mal_ascii_to_lower((u8) name[2]) != 's'
            || mal_ascii_to_lower((u8) name[3]) != 't') {
            continue;
        }
        if (host_count == 0) {
            host = (const char *) mal_http_codec_field_value(head, field);
            host_len = field->value_length;
        }
        host_count++;
    }
    // Origin servers need one unambiguous authority. A duplicate Host is refused for
    // every version so a proxy and the application can never disagree about which
    // copy wins; 1.1 additionally requires the field. Only a missing 1.0 Host falls
    // back to "localhost", and the first (now: only) field is both what is validated
    // here and what mal_request_url composes the URL from. An absolute or
    // authority-form target is refused too: this adapter cannot normalize it.
    bool host_required = head->major_version > 1 || head->minor_version >= 1;
    const byte *target = mal_http_codec_head_target(head);
    if (host_count > 1
        || (host_count == 1 && !mal_fetch_host_valid(host, host_len))
        || (host_count == 0 && host_required)
        || head->target_length == 0 || target[0] != '/') {
        mal_http_conn_close_after_response(conn);
        mal_http_conn_respond(conn, 400, "Bad Request", nullptr, 0, "Bad Request", 11);
        return;
    }
    if (head->target_length > MAL_FETCH_TARGET_MAX
        || head->target_length + host_len + 7 > MAL_FETCH_URL_MAX) {
        mal_http_conn_close_after_response(conn);
        mal_http_conn_respond(conn, 414, "URI Too Long", nullptr, 0, "URI too long", 12);
        return;
    }
    // serve has no checkExpectation hook, so only 100-continue can be met.
    MalHttpExpectation expectation = mal_http_codec_head_expectation(head);
    if (expectation == MAL_HTTP_EXPECT_OTHER) {
        mal_http_conn_respond(conn, 417, "Expectation Failed", nullptr, 0, "", 0);
        return;
    }
    // A declared length past the cap is refused before a single body byte is read,
    // and before a 100 Continue would invite it; an undeclared (chunked) body is
    // bounded while it accumulates instead.
    MalFetchServer *server = data;
    if (head->content_length > 0 && (u64) head->content_length > (u64) server->max_request_body) {
        mal_http_conn_close_after_response(conn);
        mal_http_conn_respond(
            conn, 413, "Content Too Large", nullptr, 0, "request body too large", 22);
        return;
    }

    MalFetchRequest *req = mal_fetch_request_new(vm, conn, head);
    if (req != nullptr) {
        req->server = server;
        req->body_max = server->max_request_body;
    }
    if (req == nullptr) {
        mal_http_conn_close_after_response(conn);
        mal_http_conn_respond(conn, 500, "Internal Server Error", nullptr, 0,
            "request allocation failed", 25);
        return;
    }
    // A program that links Web Streams can watch a body arrive, so its handler runs
    // at the head and reads the body on demand. Otherwise the body is buffered
    // first; asset routes answer from the head alone.
    bool has_body = head->chunked || head->content_length > 0;
    req->streaming = has_body && mal_fetch_streams != nullptr && server->route == nullptr;
    if (req->streaming) {
        mal_http_conn_on_request_stream(
            conn, mal_fetch_stream_body_data, mal_fetch_stream_body_end, req);
    } else {
        mal_http_conn_on_request_stream(
            conn, mal_fetch_request_data, mal_fetch_request_end, req);
    }
    mal_http_conn_on_response_complete(conn, mal_fetch_response_complete, req);
    mal_http_conn_on_peer_end(conn, mal_fetch_peer_end, req);
    // serve has no checkContinue hook. A streamed body is invited when the handler
    // first reads it, so a handler that refuses the upload spares the client from
    // sending it; a buffered body is read right away.
    if (expectation == MAL_HTTP_EXPECT_CONTINUE && has_body && req->streaming) {
        req->continue_pending = true;
    } else if (expectation == MAL_HTTP_EXPECT_CONTINUE && has_body
        && !mal_http_conn_write_interim(conn, 100, "Continue", nullptr, 0)) {
        mal_http_conn_abort(conn);
        return;
    }
    if (req->streaming) {
        mal_fetch_dispatch(vm, req);
        return;
    }
    // Buffered semantics: consume the body as fast as the transport delivers it.
    // The per-turn read budget and the codec's body-event cap still apply; the total
    // is bounded by the server's maxRequestBodySize in mal_fetch_request_data.
    mal_http_conn_request_autoread(conn);
}

/* Read one transport limit from the options bag. Absent leaves the caller's value
 * (0) in place, which the transport reads as "use the secure default" — a limit is
 * never disabled, only retuned. Anything that is not an exact non-negative integer
 * is a configuration mistake and throws rather than silently degrading the bound. */
static bool mal_fetch_server_limit(
    MalVm *vm, MalValue opts, const char *name, u32 *out) {
    MalValue value;
    if (!mal_vm_get_property(
            vm, opts, mal_intrinsic_string_key(vm, (const byte *) name), &value)
        || mal_value_is_undefined(value)) {
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    char message[128];
    snprintf(message, sizeof message,
        "serve option '%s' must be an integer from 0 through 2147483647", name);
    if (!mal_ops_is_number(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) message);
        return false;
    }
    f64 number = mal_ops_to_number(value);
    if (!(number >= 0) || number > 2147483647.0 || floor(number) != number) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, (const byte *) message);
        return false;
    }
    *out = (u32) number;
    return true;
}

/* maxRequestBodySize: a byte count, or Infinity for no cap. Unlike the transport
 * limits, 0 is a real cap that admits only bodiless requests, since Infinity is
 * the explicit way to lift it. */
static bool mal_fetch_server_body_limit(MalVm *vm, MalValue opts, usize *out) {
    MalValue value;
    if (!mal_vm_get_property(vm, opts,
            mal_intrinsic_string_key(vm, (const byte *) "maxRequestBodySize"), &value)
        || mal_value_is_undefined(value)) {
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    static const char message[] =
        "serve option 'maxRequestBodySize' must be a non-negative integer or Infinity";
    if (!mal_ops_is_number(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) message);
        return false;
    }
    f64 number = mal_ops_to_number(value);
    if (number == (f64) INFINITY) {
        *out = SIZE_MAX;
        return true;
    }
    if (!(number >= 0) || number > 9007199254740991.0 || floor(number) != number) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, (const byte *) message);
        return false;
    }
    *out = number >= (f64) SIZE_MAX ? SIZE_MAX : (usize) number;
    return true;
}

/* The close callback runs on the reactor path, so settling waits for a host job. */
static void mal_fetch_server_closed_job(
    MalVm *vm, void *data, MalValue argument, bool is_reject) {
    (void) argument;
    (void) is_reject;
    MalFetchServer *server = data;
    MalValue resolve = mal_fetch_server_field(vm, server, MAL_FETCH_SERVER_RESOLVE);
    MalRootSpan root;
    mal_gc_root(&root, &resolve, 1);
    MalValue registry = vm->intrinsics[MAL_INTRINSIC_FETCH_HANDLER];
    if (mal_value_is_array_object(registry)) {
        mal_array_object_store(mal_value_to_array_object(registry),
            mal_key_index(server->slot), mal_value_new_undefined());
    }
    MalFetchServer **link = &fetch_servers;
    while (*link != nullptr && *link != server) link = &(*link)->next;
    if (*link == server) *link = server->next;
    mal_http_asset_route_free(server->route);
    free(server);
    if (mal_value_is_callable(resolve)) {
        MalCompletion completion =
            mal_vm_call_value(vm, resolve, mal_value_new_undefined(), nullptr, 0);
        (void) completion;
    }
    mal_gc_unroot(&root);
}

static void mal_fetch_server_closed(void *data) {
    MalFetchServer *server = data;
    server->native = nullptr;
    if (server->torn_down) {
        mal_http_asset_route_free(server->route);
        free(server);
        return;
    }
    mal_vm_enqueue_host_job(
        server->vm, mal_fetch_server_closed_job, server, false, mal_value_new_undefined());
}

/* An isolate torn down with servers still open, such as a terminated application,
 * must release their sockets and connections: the process outlives it. */
static void mal_fetch_servers_cleanup(MalVm *vm) {
    MalFetchServer **link = &fetch_servers;
    while (*link != nullptr) {
        MalFetchServer *server = *link;
        if (server->vm != vm) {
            link = &server->next;
            continue;
        }
        *link = server->next;
        server->torn_down = true;
        MalHttpServer *native = server->native;
        if (native == nullptr) {
            // Closed, but the job that settles the close never runs now.
            mal_http_asset_route_free(server->route);
            free(server);
            continue;
        }
        // A close already under way completes, and frees the server, once its last
        // connection goes.
        bool closing = server->closing;
        mal_http_server_close_connections(native, false);
        if (!closing) mal_http_server_close(native, mal_fetch_server_closed, server);
    }
}

/* Stop accepting, let in-flight requests finish, then fulfill. Repeated calls share
 * one promise. */
static MalValue mal_fetch_server_close(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalFetchServer *server = (MalFetchServer *) (uptr) mal_value_to_f64(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    if (server->closing) return mal_fetch_server_field(vm, server, MAL_FETCH_SERVER_CLOSED);
    MalValue roots[3] = {
        mal_fetch_server_entry(vm, server), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalValue reject;
    mal_promise_create_resolving(vm, roots[1], &roots[2], &reject);
    MalArrayObject *entry = mal_value_to_array_object(roots[0]);
    mal_array_object_store(entry, mal_key_index(MAL_FETCH_SERVER_RESOLVE), roots[2]);
    mal_array_object_store(entry, mal_key_index(MAL_FETCH_SERVER_CLOSED), roots[1]);
    server->closing = true;
    mal_http_server_close(server->native, mal_fetch_server_closed, server);
    MalValue promise = roots[1];
    mal_gc_unroot(&root);
    return promise;
}

MalValue mal_fetch_server_start(MalVm *vm, MalValue options) {
    if (!mal_value_is_object(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "serve options must be an object");
        return mal_value_new_undefined();
    }
    MalValue roots[3] = {options, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (!mal_vm_get_property(vm, options,
            mal_intrinsic_string_key(vm, (const byte *) "handler"), &roots[1]))
        goto done;
    if (!mal_value_is_callable(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "serve option 'fetch' must be a function");
        goto done;
    }

    MalValue value;
    u16 port = 0;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "port"), &value))
        goto done;
    if (!mal_value_is_undefined(value)) {
        f64 number = mal_ops_is_number(value) ? mal_ops_to_number(value) : (f64) NAN;
        if (!(number >= 0) || number > 65535 || floor(number) != number) {
            mal_vm_throw_error(vm,
                mal_ops_is_number(value) ? MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE
                                         : MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                (const byte *) "serve option 'port' must be an integer from 0 through 65535");
            goto done;
        }
        port = (u16) number;
    }

    char host[64] = "0.0.0.0";
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "hostname"), &value))
        goto done;
    if (!mal_value_is_undefined(value)) {
        MalString *hs = mal_value_is_string(value) ? mal_value_to_string(value) : nullptr;
        usize hl = hs == nullptr ? 0 : mal_string_length(hs);
        // Narrowing or dropping a hostname could bind a different address, such as
        // "İ.0.0.0" becoming 0.0.0.0, so anything but short NUL-free ASCII is refused.
        bool ascii = hs != nullptr && hl > 0 && hl < sizeof(host);
        const c16 *units = ascii ? mal_string_code_units(hs) : nullptr;
        for (usize i = 0; ascii && i < hl; i++) ascii = units[i] != 0 && units[i] < 0x80;
        if (!ascii) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                (const byte *) "serve option 'hostname' must be an ASCII host name or address");
            goto done;
        }
        for (usize i = 0; i < hl; i++) host[i] = (char) units[i];
        host[hl] = '\0';
    }

    MalHttpAssetRoute *route = nullptr;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "asset"), &roots[2]))
        goto done;
    if (mal_value_is_object(roots[2])) {
        route = mal_http_asset_route_new(vm, roots[2]);
        if (route == nullptr
            || !mal_vm_get_property(vm, roots[2], mal_intrinsic_string_key(vm, (const byte *) "handle"), &roots[2])) {
            mal_http_asset_route_free(route);
            goto done;
        }
    }

    MalHttpServerLimits limits = {0};
    u32 max_connections = 0;
    usize max_request_body = MAL_FETCH_REQUEST_BODY_DEFAULT;
    if (!mal_fetch_server_limit(vm, options, "headersTimeout", &limits.headers_timeout_ms)
        || !mal_fetch_server_limit(vm, options, "requestTimeout", &limits.request_timeout_ms)
        || !mal_fetch_server_limit(vm, options, "keepAliveTimeout", &limits.keep_alive_timeout_ms)
        || !mal_fetch_server_limit(vm, options, "maxConnections", &max_connections)
        || !mal_fetch_server_body_limit(vm, options, &max_request_body)) {
        mal_http_asset_route_free(route);
        goto done;
    }
    limits.max_connections = max_connections;

    MalFetchServer *server = mal_vm_register_runtime_cleanup(vm, mal_fetch_servers_cleanup)
        ? calloc(1, sizeof(MalFetchServer)) : nullptr;
    if (server == nullptr) {
        mal_http_asset_route_free(route);
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    server->vm = vm;
    server->route = route;
    server->max_request_body = max_request_body;
    mal_gc_register_root_source(mal_fetch_live_scan, nullptr);
    server->native = mal_http_server_start_stream_handler(
        vm, host, port, 128, false, mal_fetch_stream_handler, server);
    if (server->native == nullptr) {
        int err = errno;
        mal_http_asset_route_free(route);
        free(server);
        char message[160];
        snprintf(message, sizeof message, "cannot listen on %s:%u: %s", host, (unsigned) port,
            strerror(err != 0 ? err : EINVAL));
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) message);
        goto done;
    }
    // The reactor cannot accept before this turn yields, so the policy is in force
    // for every connection this server will ever see.
    if (!mal_http_server_configure_limits(server->native, &limits)) {
        mal_http_server_stop(server->native);
        mal_http_asset_route_free(route);
        free(server);
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            (const byte *) "cannot configure the server limits");
        goto done;
    }

    if (!mal_value_is_array_object(vm->intrinsics[MAL_INTRINSIC_FETCH_HANDLER])) {
        vm->intrinsics[MAL_INTRINSIC_FETCH_HANDLER] =
            mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    }
    MalArrayObject *registry = mal_value_to_array_object(vm->intrinsics[MAL_INTRINSIC_FETCH_HANDLER]);
    server->slot = mal_array_object_length(registry);
    MalValue asset_handle = roots[2];
    roots[2] = mal_value_from_array_object(
        mal_intrinsic_new_dense_array(vm, MAL_FETCH_SERVER_FIELDS));
    MalArrayObject *entry = mal_value_to_array_object(roots[2]);
    mal_array_object_store(entry, mal_key_index(MAL_FETCH_SERVER_HANDLER), roots[1]);
    mal_array_object_store(entry, mal_key_index(MAL_FETCH_SERVER_ASSET),
        route == nullptr ? mal_value_new_undefined() : asset_handle);
    mal_array_object_store(registry, mal_key_index(server->slot), roots[2]);
    server->next = fetch_servers;
    fetch_servers = server;

    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *handle = mal_value_to_object(roots[2]);
    mal_intrinsic_define_data(vm, handle, (const byte *) "port",
        mal_value_from_f64((f64) mal_http_server_port(server->native)), MAL_PROPERTY_ENUMERABLE);
    MalValue slot = mal_value_from_f64((f64) (uptr) server);
    roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "close"), 0, mal_fetch_server_close, &slot, 1));
    mal_intrinsic_define_data(vm, handle, (const byte *) "close", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    result = roots[2];
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

/* ---------------------------------------------------------------------------
 * Installation (host entry only).
 * --------------------------------------------------------------------------- */


static MalValue mal_file_constructor(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    if (!mal_value_is_object(nt)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Class constructor File cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    if (argc < 2) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "The \"fileBits\" and \"fileName\" arguments must be specified");
        MalValue error = vm->completion.value;
        MalRootSpan error_root;
        mal_gc_root(&error_root, &error, 1);
        if (mal_value_is_object(error)) {
            mal_intrinsic_define_data(vm, mal_value_to_object(error), (const byte *) "code",
                mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "ERR_MISSING_ARGS")),
                MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        }
        mal_gc_unroot(&error_root);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {args[1], argc > 2 ? args[2] : mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalString *name;
    if (!mal_vm_to_string(vm, roots[0], &name)) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    roots[0] = mal_value_from_string(name);
    f64 modified = trunc(mal_date_now_ms());
    if (mal_value_is_object(roots[1])) {
        MalValue value;
        if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_string_key(vm, (const byte *) "lastModified"), &value)) {
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
        if (!mal_value_is_undefined(value)) {
            if (!mal_vm_to_number(vm, value, &modified)) {
                mal_gc_unroot(&root);
                return mal_value_new_undefined();
            }
            modified = isnan(modified) ? 0 : trunc(modified);
        }
    }
    MalValue blob_args[] = {args[0], roots[1]};
    roots[2] = mal_blob_constructor(vm, self, blob_args, 2, nt, callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    mal_file_initialize(vm, roots[2], roots[0], modified, callee);
    mal_gc_unroot(&root);
    return roots[2];
}

static MalValue mal_file_getter(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    MalValue value = mal_file_private(self, mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0));
    if (mal_value_is_undefined(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "Invalid this");
    }
    return value;
}

static void mal_fetch_install_file(MalVm *vm, MalObject *global_this, const byte *name, i32 arity) {
    MalObject *blob_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_BLOB_PROTOTYPE]);
    MalValue roots[] = {
        mal_value_from_symbol(mal_symbol_new_private(&vm->heap)),
        mal_value_from_symbol(mal_symbol_new_private(&vm->heap)),
        mal_value_from_object(mal_object_new(&vm->heap, blob_proto)),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_with_slots_arity(&vm->heap,
        function_prototype, mal_intrinsic_ascii(vm, name), arity, mal_file_constructor, roots, 2);
    mal_native_function_object_set_constructor(constructor);
    roots[3] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_FILE_CONSTRUCTOR] = roots[3];
    vm->intrinsics[MAL_INTRINSIC_FILE_PROTOTYPE] = roots[2];
    mal_object_set_prototype((MalObject *) constructor, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_BLOB_CONSTRUCTOR]));
    MalObject *prototype = mal_value_to_object(roots[2]);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[2], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor", roots[3],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    static const char *const names[] = {"name", "lastModified"};
    for (usize i = 0; i < countof(names); i++) {
        char getter_name[32];
        snprintf(getter_name, sizeof getter_name, "get %s", names[i]);
        roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
            function_prototype, mal_intrinsic_ascii(vm, (const byte *) getter_name), 0, mal_file_getter, &roots[i], 1));
        MalPropertyDesc desc = mal_intrinsic_accessor_desc(roots[4], mal_value_new_undefined(),
            MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(prototype, mal_intrinsic_string_key(vm, (const byte *) names[i]), &desc);
    }
    MalPropertyDesc tag = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "File")), MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag);
    mal_intrinsic_define_data(vm, global_this, name, roots[3],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
}

static void mal_fetch_define_web_method(MalVm *vm, MalObject *object, const byte *key,
    i32 length, MalNativeFunctionCallback callback) {
    MalNativeFunctionObject *function = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, key), length, callback);
    mal_intrinsic_define_data(vm, object, key, mal_value_from_native_function_object(function),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
}

#define MAL_FETCH_MEMBERS_1(X) \
    X(fetch_members_1_slice, "slice", mal_fetch_define_web_method, 0, mal_blob_slice) \
    X(fetch_members_1_text, "text", mal_intrinsic_define_method_n, 0, mal_blob_text) \
    X(fetch_members_1_arrayBuffer, "arrayBuffer", mal_intrinsic_define_method_n, 0, mal_blob_array_buffer) \
    X(fetch_members_1_bytes, "bytes", mal_intrinsic_define_method_n, 0, mal_blob_bytes) \
    X(fetch_members_1_stream, "stream", mal_intrinsic_define_method_n, 0, mal_blob_stream)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(fetch_members_1, MAL_FETCH_MEMBERS_1)
#undef MAL_FETCH_MEMBERS_1

#define MAL_FETCH_MEMBERS_2(X) \
    X(fetch_members_2_next, "next", 0, mal_form_data_iterator_next)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(fetch_members_2, MAL_FETCH_MEMBERS_2)
#undef MAL_FETCH_MEMBERS_2

#define MAL_FETCH_MEMBERS_3(X) \
    X(fetch_members_3_append, "append", 2, mal_form_data_append) \
    X(fetch_members_3_delete, "delete", 1, mal_form_data_delete) \
    X(fetch_members_3_get, "get", 1, mal_form_data_get) \
    X(fetch_members_3_getAll, "getAll", 1, mal_form_data_get_all) \
    X(fetch_members_3_has, "has", 1, mal_form_data_has) \
    X(fetch_members_3_set, "set", 2, mal_form_data_set)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(fetch_members_3, MAL_FETCH_MEMBERS_3)
#undef MAL_FETCH_MEMBERS_3

#define MAL_FETCH_MEMBERS_4(X) \
    X(fetch_members_4_keys, "keys", 0, mal_form_data_keys) \
    X(fetch_members_4_values, "values", 0, mal_form_data_values) \
    X(fetch_members_4_forEach, "forEach", 1, mal_form_data_for_each)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(fetch_members_4, MAL_FETCH_MEMBERS_4)
#undef MAL_FETCH_MEMBERS_4

#define MAL_FETCH_MEMBERS_5(X) \
    X(fetch_members_5_clone, "clone", 0, mal_response_clone) \
    X(fetch_members_5_text, "text", 0, mal_response_body_text) \
    X(fetch_members_5_textStream, "textStream", 0, mal_response_body_text_stream) \
    X(fetch_members_5_json, "json", 0, mal_response_body_json) \
    X(fetch_members_5_arrayBuffer, "arrayBuffer", 0, mal_response_body_array_buffer) \
    X(fetch_members_5_bytes, "bytes", 0, mal_response_body_bytes) \
    X(fetch_members_5_blob, "blob", 0, mal_response_body_blob) \
    X(fetch_members_5_formData, "formData", 0, mal_response_body_form_data)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(fetch_members_5, MAL_FETCH_MEMBERS_5)
#undef MAL_FETCH_MEMBERS_5

#define MAL_FETCH_MEMBERS_6(X) \
    X(fetch_members_6_json, "json", 1, mal_response_static_json) \
    X(fetch_members_6_redirect, "redirect", 1, mal_response_static_redirect) \
    X(fetch_members_6_error, "error", 0, mal_response_static_error)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(fetch_members_6, MAL_FETCH_MEMBERS_6)
#undef MAL_FETCH_MEMBERS_6

#define MAL_FETCH_MEMBERS_7(X) \
    X(fetch_members_7_text, "text", 0, mal_request_body_text) \
    X(fetch_members_7_textStream, "textStream", 0, mal_request_body_text_stream) \
    X(fetch_members_7_json, "json", 0, mal_request_body_json) \
    X(fetch_members_7_clone, "clone", 0, mal_request_clone) \
    X(fetch_members_7_arrayBuffer, "arrayBuffer", 0, mal_request_body_array_buffer) \
    X(fetch_members_7_bytes, "bytes", 0, mal_request_body_bytes) \
    X(fetch_members_7_blob, "blob", 0, mal_request_body_blob) \
    X(fetch_members_7_formData, "formData", 0, mal_request_body_form_data)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(fetch_members_7, MAL_FETCH_MEMBERS_7)
#undef MAL_FETCH_MEMBERS_7

#define MAL_FETCH_ACCESSORS_1(X) \
    X(fetch_accessors_1_size, "size", mal_fetch_define_getter, mal_blob_get_size) \
    X(fetch_accessors_1_type, "type", mal_fetch_define_getter, mal_blob_get_type)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(fetch_accessors_1, MAL_FETCH_ACCESSORS_1)
#undef MAL_FETCH_ACCESSORS_1

#define MAL_FETCH_ACCESSORS_2(X) \
    X(fetch_accessors_2_body, "body", mal_fetch_define_getter, mal_response_body_get_body) \
    X(fetch_accessors_2_bodyUsed, "bodyUsed", mal_fetch_define_getter, mal_response_body_get_used) \
    X(fetch_accessors_2_status, "status", mal_fetch_define_getter, mal_response_get_status) \
    X(fetch_accessors_2_ok, "ok", mal_fetch_define_getter, mal_response_get_ok) \
    X(fetch_accessors_2_statusText, "statusText", mal_fetch_define_getter, mal_response_get_status_text) \
    X(fetch_accessors_2_type, "type", mal_fetch_define_getter, mal_response_get_type) \
    X(fetch_accessors_2_url, "url", mal_fetch_define_getter, mal_response_get_url) \
    X(fetch_accessors_2_redirected, "redirected", mal_fetch_define_getter, mal_response_get_redirected) \
    X(fetch_accessors_2_headers, "headers", mal_fetch_define_getter, mal_response_get_headers)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(fetch_accessors_2, MAL_FETCH_ACCESSORS_2)
#undef MAL_FETCH_ACCESSORS_2

#define MAL_FETCH_ACCESSORS_3(X) \
    X(fetch_accessors_3_body, "body", mal_fetch_define_readonly_getter, mal_request_body_get_body) \
    X(fetch_accessors_3_bodyUsed, "bodyUsed", mal_fetch_define_readonly_getter, mal_request_body_get_used) \
    X(fetch_accessors_3_method, "method", mal_fetch_define_readonly_getter, mal_request_get_method) \
    X(fetch_accessors_3_url, "url", mal_fetch_define_readonly_getter, mal_request_get_url) \
    X(fetch_accessors_3_headers, "headers", mal_fetch_define_readonly_getter, mal_request_get_headers) \
    X(fetch_accessors_3_signal, "signal", mal_fetch_define_readonly_getter, mal_request_get_signal) \
    X(fetch_accessors_3_destination, "destination", mal_fetch_define_readonly_getter, mal_request_get_destination) \
    X(fetch_accessors_3_referrer, "referrer", mal_fetch_define_readonly_getter, mal_request_get_referrer) \
    X(fetch_accessors_3_referrerPolicy, "referrerPolicy", mal_fetch_define_readonly_getter, mal_request_get_referrer_policy) \
    X(fetch_accessors_3_mode, "mode", mal_fetch_define_readonly_getter, mal_request_get_mode) \
    X(fetch_accessors_3_credentials, "credentials", mal_fetch_define_readonly_getter, mal_request_get_credentials) \
    X(fetch_accessors_3_cache, "cache", mal_fetch_define_readonly_getter, mal_request_get_cache) \
    X(fetch_accessors_3_redirect, "redirect", mal_fetch_define_readonly_getter, mal_request_get_redirect) \
    X(fetch_accessors_3_integrity, "integrity", mal_fetch_define_readonly_getter, mal_request_get_integrity) \
    X(fetch_accessors_3_keepalive, "keepalive", mal_fetch_define_readonly_getter, mal_request_get_keepalive) \
    X(fetch_accessors_3_isReloadNavigation, "isReloadNavigation", mal_fetch_define_readonly_getter, mal_request_false_getter) \
    X(fetch_accessors_3_isHistoryNavigation, "isHistoryNavigation", mal_fetch_define_readonly_getter, mal_request_false_getter) \
    X(fetch_accessors_3_duplex, "duplex", mal_fetch_define_readonly_getter, mal_request_get_duplex)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(fetch_accessors_3, MAL_FETCH_ACCESSORS_3)
#undef MAL_FETCH_ACCESSORS_3

static void mal_fetch_install_blob(MalVm *vm, MalObject *global_this, const byte *name, i32 arity) {
    MalObject *blob_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_BLOB_PROTOTYPE]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalNativeFunctionObject *blob_ctor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, name), arity,
        mal_blob_constructor);
    mal_native_function_object_set_constructor(blob_ctor);
    vm->intrinsics[MAL_INTRINSIC_BLOB_CONSTRUCTOR] =
        mal_value_from_native_function_object(blob_ctor);
    mal_intrinsic_define_data(vm, (MalObject *) blob_ctor, (const byte *) "prototype",
        vm->intrinsics[MAL_INTRINSIC_BLOB_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, blob_proto, (const byte *) "constructor",
        vm->intrinsics[MAL_INTRINSIC_BLOB_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, global_this, name,
        vm->intrinsics[MAL_INTRINSIC_BLOB_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

static void mal_fetch_install_form_data(MalVm *vm, MalObject *global_this, const byte *name, i32 arity) {
    MalObject *object_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *form_data_iterator_proto = mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_FORM_DATA_ITERATOR_PROTOTYPE] =
        mal_value_from_object(form_data_iterator_proto);
    mal_builtin_members_define(vm, form_data_iterator_proto, MAL_BUILTIN_MEMBER_fetch_members_2);
    MalPropertyDesc form_data_iterator_tag = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(
            vm, (const byte *) "FormData Iterator")),
        MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(form_data_iterator_proto,
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG),
        &form_data_iterator_tag);

    MalObject *form_data_proto = mal_object_new(&vm->heap, object_prototype);
    MalNativeFunctionObject *form_data_ctor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype,
        mal_intrinsic_ascii(vm, name), arity,
        mal_form_data_constructor);
    mal_native_function_object_set_constructor(form_data_ctor);
    vm->intrinsics[MAL_INTRINSIC_FORM_DATA_CONSTRUCTOR] =
        mal_value_from_native_function_object(form_data_ctor);
    vm->intrinsics[MAL_INTRINSIC_FORM_DATA_PROTOTYPE] =
        mal_value_from_object(form_data_proto);
    mal_intrinsic_define_data(vm, (MalObject *) form_data_ctor,
        (const byte *) "prototype", vm->intrinsics[MAL_INTRINSIC_FORM_DATA_PROTOTYPE],
        MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, form_data_proto, (const byte *) "constructor",
        vm->intrinsics[MAL_INTRINSIC_FORM_DATA_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalPropertyDesc form_data_tag = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "FormData")),
        MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(form_data_proto,
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG),
        &form_data_tag);
    mal_builtin_members_define(vm, form_data_proto, MAL_BUILTIN_MEMBER_fetch_members_3);
    MalValue form_data_entries_fn = mal_intrinsic_define_method_n(
        vm, form_data_proto, (const byte *) "entries", 0, mal_form_data_entries);
    mal_builtin_members_define(vm, form_data_proto, MAL_BUILTIN_MEMBER_fetch_members_4);
    MalPropertyDesc form_data_iterator_desc = mal_intrinsic_data_desc(
        form_data_entries_fn, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(form_data_proto,
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR),
        &form_data_iterator_desc);
    mal_intrinsic_define_data(vm, global_this, name,
        vm->intrinsics[MAL_INTRINSIC_FORM_DATA_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    vm->form_data_serialize = mal_form_data_serialize;
    mal_gc_register_tracer(MAL_HEAP_FORM_DATA_OBJECT, mal_form_data_trace);
    mal_gc_register_finalizer(MAL_HEAP_FORM_DATA_OBJECT, mal_form_data_finalize);
    mal_gc_register_tracer(
        MAL_HEAP_FORM_DATA_ITERATOR_OBJECT, mal_form_data_iterator_trace);
}

static void mal_fetch_install_request(MalVm *vm, MalObject *global_this, const byte *name, i32 arity) {
    MalObject *req_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REQUEST_PROTOTYPE]);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalNativeFunctionObject *req_ctor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, name), arity,
        mal_request_constructor);
    mal_native_function_object_set_constructor(req_ctor);
    // The constructor is rooted via globalThis.Request + req_proto.constructor (no
    // dedicated intrinsic slot), keeping this addition free of engine changes.
    mal_intrinsic_define_data(vm, (MalObject *) req_ctor, (const byte *) "prototype",
        vm->intrinsics[MAL_INTRINSIC_REQUEST_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, req_proto, (const byte *) "constructor",
        mal_value_from_native_function_object(req_ctor),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, global_this, name,
        mal_value_from_native_function_object(req_ctor),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

#define MAL_FETCH_BLOB_CONSTRUCTOR(X) \
    X(fetch_blob_constructor_Blob, "Blob", mal_fetch_install_blob, 0)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(fetch_blob_constructor, MAL_FETCH_BLOB_CONSTRUCTOR)
#undef MAL_FETCH_BLOB_CONSTRUCTOR

#define MAL_FETCH_FILE_CONSTRUCTOR(X) \
    X(fetch_file_constructor_File, "File", mal_fetch_install_file, 2)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(fetch_file_constructor, MAL_FETCH_FILE_CONSTRUCTOR)
#undef MAL_FETCH_FILE_CONSTRUCTOR

#define MAL_FETCH_FORM_DATA(X) \
    X(fetch_form_data_FormData, "FormData", mal_fetch_install_form_data, 0)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(fetch_form_data, MAL_FETCH_FORM_DATA)
#undef MAL_FETCH_FORM_DATA

#define MAL_FETCH_REQUEST_CONSTRUCTOR(X) \
    X(fetch_request_constructor_Request, "Request", mal_fetch_install_request, 1)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(fetch_request_constructor, MAL_FETCH_REQUEST_CONSTRUCTOR)
#undef MAL_FETCH_REQUEST_CONSTRUCTOR

void mal_fetch_types_install(MalVm *vm, MalObject *global_this) {
    MalObject *function_prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *object_prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);

    MalObject *blob_proto = mal_object_new(&vm->heap, object_prototype);
    vm->intrinsics[MAL_INTRINSIC_BLOB_PROTOTYPE] = mal_value_from_object(blob_proto);
    mal_builtin_members_define(vm, global_this, MAL_BUILTIN_MEMBER_fetch_blob_constructor);
    mal_builtin_members_define(vm, blob_proto, MAL_BUILTIN_MEMBER_fetch_accessors_1);
    mal_builtin_members_define(vm, blob_proto, MAL_BUILTIN_MEMBER_fetch_members_1);
    MalPropertyDesc blob_tag_desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "Blob")),
        MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(blob_proto,
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &blob_tag_desc);
    mal_builtin_members_define(vm, global_this, MAL_BUILTIN_MEMBER_fetch_file_constructor);
    mal_builtin_members_define(vm, global_this, MAL_BUILTIN_MEMBER_fetch_form_data);

    // Response constructor + prototype.
    MalObject *resp_proto = mal_object_new(&vm->heap, object_prototype);
    MalNativeFunctionObject *resp_ctor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) "Response"), 2,
        mal_response_constructor);
    mal_native_function_object_set_constructor(resp_ctor);
    vm->intrinsics[MAL_INTRINSIC_RESPONSE_CONSTRUCTOR] =
        mal_value_from_native_function_object(resp_ctor);
    vm->intrinsics[MAL_INTRINSIC_RESPONSE_PROTOTYPE] = mal_value_from_object(resp_proto);
    mal_intrinsic_define_data(vm, (MalObject *) resp_ctor, (const byte *) "prototype",
        vm->intrinsics[MAL_INTRINSIC_RESPONSE_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, resp_proto, (const byte *) "constructor",
        vm->intrinsics[MAL_INTRINSIC_RESPONSE_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, global_this, (const byte *) "Response",
        vm->intrinsics[MAL_INTRINSIC_RESPONSE_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    // Response read side + getters.
    mal_builtin_members_define(vm, resp_proto, MAL_BUILTIN_MEMBER_fetch_members_5);
    mal_builtin_members_define(vm, resp_proto, MAL_BUILTIN_MEMBER_fetch_accessors_2);
    // Static Response.json / redirect / error.
    mal_builtin_members_define(vm, (MalObject *) resp_ctor, MAL_BUILTIN_MEMBER_fetch_members_6);

    MalObject *req_proto = mal_object_new(&vm->heap, object_prototype);
    vm->intrinsics[MAL_INTRINSIC_REQUEST_PROTOTYPE] = mal_value_from_object(req_proto);
    mal_builtin_members_define(vm, global_this, MAL_BUILTIN_MEMBER_fetch_request_constructor);
    mal_builtin_members_define(vm, req_proto, MAL_BUILTIN_MEMBER_fetch_members_7);
    mal_builtin_members_define(vm, req_proto, MAL_BUILTIN_MEMBER_fetch_accessors_3);

    // Headers (constructor + prototype; registers its own GC tracer/finalizer).
    mal_headers_install(vm, global_this);

    // GC hooks for Fetch-owned buffers and the traced Headers/body-stream fields.
    mal_gc_register_tracer(MAL_HEAP_RESPONSE_OBJECT, mal_response_trace);
    mal_gc_register_finalizer(MAL_HEAP_RESPONSE_OBJECT, mal_response_finalize);
    mal_gc_register_tracer(MAL_HEAP_REQUEST_OBJECT, mal_request_trace);
    mal_gc_register_finalizer(MAL_HEAP_REQUEST_OBJECT, mal_request_finalize);
    mal_gc_register_finalizer(MAL_HEAP_BLOB_OBJECT, mal_blob_finalize);
}

MalValue mal_fetch_response_new(MalVm *vm, i32 status, MalValue status_text,
    MalHeadersObject *headers, MalValue body, MalValue url, bool redirected) {
    MalValue roots[4] = {status_text, mal_value_from_headers_object(headers), body, url};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalResponseObject *response = mal_response_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_RESPONSE_PROTOTYPE]), status, nullptr, 0);
    headers->guard = MAL_HEADERS_GUARD_IMMUTABLE;
    response->status_text = roots[0];
    response->headers = roots[1];
    response->body_stream = roots[2];
    response->url = roots[3];
    response->redirected = redirected;
    mal_gc_card(&response->object.header, roots[0]);
    mal_gc_card(&response->object.header, roots[1]);
    mal_gc_card(&response->object.header, roots[2]);
    mal_gc_card(&response->object.header, roots[3]);
    mal_gc_unroot(&root);
    return mal_value_from_response_object(response);
}

static bool web_fetch_build(MalVm *vm, MalObject *exports) {
    if (mal_web_events_ensure(vm) == nullptr
        || (mal_fetch_streams != nullptr && mal_fetch_streams->ensure(vm) == nullptr)
        || mal_web_url_ensure(vm) == nullptr)
        return false;
    mal_fetch_types_install(vm, exports);
    return true;
}

MAL_WEB_GROUP_DEFINE(fetch, MAL_WEB_GROUP_FETCH, web_fetch_build)
