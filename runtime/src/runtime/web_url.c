#include "builtin_members.h"
#include "web_url_object.h"

#include <stdlib.h>
#include <string.h>

#include "array_object.h"
#include "builtin_iterator.h"
#include "entropy.h"
#include "function_object.h"
#include "gc.h"
#include "heap.h"
#include "heap_string.h"
#include "hex.h"
#include "intrinsics.h"
#include "map_object.h"
#include "mal_url.h" // Rust FFI: ada-url handle + component accessors
#include "node_inspect.h"
#include "node_module.h"
#include "object.h"
#include "object_ops.h"
#include "property_store.h"
#include "text_buffer.h"
#include "utf16.h"
#include "utf8.h"
#include "value.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"
#include "web_surface.h"

// The URL surface parses with the ada C++ parser (mal_url_* FFI). Only the URL
// installer and the Node modules that parse URLs reach this file, so a program
// that never parses a URL links neither ada nor the C++ runtime.

/* ---------------------------------------------------------------------------
 * Shared helpers.
 * --------------------------------------------------------------------------- */

/* Turn an FFI probe-fill (UTF-8) getter into a MalString value. */
typedef int32_t (*MalUrlGetterFn)(void *handle, uint8_t *out, int32_t cap);

static MalValue url_component(MalVm *vm, void *handle, MalUrlGetterFn getter) {
    int32_t len = getter(handle, nullptr, 0);
    if (len <= 0) {
        return mal_value_from_string(mal_string_new_ascii(&vm->heap, "", 0));
    }
    byte *buf = malloc((usize) len);
    if (buf == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    getter(handle, (uint8_t *) buf, len);
    MalString *string = mal_string_from_utf8(&vm->heap, buf, (usize) len);
    free(buf);
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

/* OrdinaryCreateFromConstructor: a plain object over new_target.prototype (native
 * ctors receive this=undefined). */
static MalObject *url_instance_proto(MalVm *vm, MalValue new_target, MalIntrinsic fallback) {
    MalObject *proto = mal_value_to_object(vm->intrinsics[fallback]);
    if (mal_value_is_object(new_target)) {
        MalValue p = mal_vm_function_prototype(vm, new_target);
        if (mal_value_is_object(p)) {
            proto = mal_value_to_object(p);
        }
    }
    return proto;
}

/* ---------------------------------------------------------------------------
 * URL object.
 * --------------------------------------------------------------------------- */

static MalValue url_create(MalVm *vm, MalObject *prototype, void *handle) {
    MalUrlObject *u = mal_heap_alloc(&vm->heap, sizeof(MalUrlObject), MAL_HEAP_URL_OBJECT);
    mal_object_init(&vm->heap, &u->object, MAL_HEAP_URL_OBJECT, prototype);
    u->handle = handle;
    u->search_params = nullptr;
    return mal_value_from_url_object(u);
}

static void url_trace(MalHeapHeader *cell) {
    MalUrlObject *u = (MalUrlObject *) cell;
    if (u->search_params != nullptr) {
        mal_gc_mark_value(mal_value_from_url_search_params_object(u->search_params));
    }
}

static void url_finalize(MalHeapHeader *cell) {
    MalUrlObject *u = (MalUrlObject *) cell;
    if (u->handle != nullptr) {
        mal_url_free(u->handle);
        u->handle = nullptr;
    }
}

static bool url_input_string(MalVm *vm, const MalValue *args, i32 argc, MalString **input) {
    if (argc >= 1) return mal_vm_to_string(vm, args[0], input);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "The \"url\" argument must be specified", "ERR_MISSING_ARGS");
    return false;
}

/* Convert (input, base?) in Web IDL order. The bridge completes USVString
 * conversion for UTF-16 inputs. Null means a pending throw or a parse failure, for which
 * the rooted `strings` have the converted input and base. */
static void *url_parse_args(MalVm *vm, const MalValue *args, i32 argc, MalValue strings[2]) {
    MalString *input;
    if (!url_input_string(vm, args, argc, &input)) return nullptr;
    strings[0] = mal_value_from_string(input);
    bool has_base = argc >= 2 && !mal_value_is_undefined(args[1]);
    if (!has_base && input->latin1 && input->storage < MAL_STRING_STORAGE_DEPENDENT) {
        MalStringSegment segment = mal_string_flat_segment(input);
        return mal_url_parse_latin1(segment.latin1_units, segment.length);
    }
    const c16 *base_units = nullptr;
    usize base_len = 0;
    if (has_base) {
        MalString *base;
        if (!mal_vm_to_string(vm, args[1], &base)) {
            return nullptr;
        }
        strings[1] = mal_value_from_string(base);
        base_units = mal_string_code_units(base);
        base_len = mal_string_length(base);
    }
    return mal_url_parse(mal_string_code_units(input), mal_string_length(input),
        base_units, base_len, has_base);
}

static MalValue url_constructor(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) this_value;
    (void) callee;
    MalValue strings[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, strings, countof(strings));
    void *handle = url_parse_args(vm, args, argc, strings);
    if (handle == nullptr && vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_node_throw_invalid_url(vm, strings[0], strings[1]);
    }
    mal_gc_unroot(&root);
    if (handle == nullptr) return mal_value_new_undefined();
    MalObject *proto = url_instance_proto(vm, nt, MAL_INTRINSIC_URL_PROTOTYPE);
    return url_create(vm, proto, handle);
}

static MalValue url_parse(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalValue strings[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, strings, countof(strings));
    void *handle = url_parse_args(vm, args, argc, strings);
    mal_gc_unroot(&root);
    if (handle == nullptr) {
        return vm->completion.kind == MAL_COMPLETION_THROW
            ? mal_value_new_undefined()
            : mal_value_new_null();
    }
    return url_create(vm,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_URL_PROTOTYPE]), handle);
}

static MalValue url_can_parse(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalString *input;
    if (!url_input_string(vm, args, argc, &input)) return mal_value_new_undefined();
    bool has_base = argc >= 2 && !mal_value_is_undefined(args[1]);
    const c16 *base_units = nullptr;
    usize base_len = 0;
    if (has_base) {
        MalString *base;
        MalValue input_value = mal_value_from_string(input);
        MalRootSpan root;
        mal_gc_root(&root, &input_value, 1);
        bool converted = mal_vm_to_string(vm, args[1], &base);
        mal_gc_unroot(&root);
        if (!converted) return mal_value_new_boolean(false);
        base_units = mal_string_code_units(base);
        base_len = mal_string_length(base);
    }
    return mal_value_new_boolean(mal_url_can_parse(mal_string_code_units(input),
        mal_string_length(input), base_units, base_len, has_base));
}

#define BLOB_URL_PREFIX "blob:nodedata:"
#define BLOB_URL_LENGTH (sizeof(BLOB_URL_PREFIX) - 1 + 36)

static MalValue blob_url_lookup(MalVm *vm, MalString *input, bool pathname_only) {
    if (mal_value_is_undefined(vm->blob_url_store)) return mal_value_new_undefined();
    MalMapObject *store = mal_value_to_map_object(vm->blob_url_store);
    if (mal_map_object_size(store) == 0) return mal_value_new_undefined();
    void *url = mal_url_parse(mal_string_code_units(input), mal_string_length(input), nullptr, 0, false);
    if (url == nullptr) return mal_value_new_undefined();
    u8 key[BLOB_URL_LENGTH];
    bool fits;
    if (pathname_only) {
        memcpy(key, "blob:", 5);
        fits = mal_url_pathname(url, key + 5, sizeof(key) - 5) == (i32) sizeof(key) - 5;
    } else {
        mal_url_set_hash(url, nullptr, 0, true);
        fits = mal_url_href(url, key, sizeof(key)) == (i32) sizeof(key);
    }
    mal_url_free(url);
    if (!fits || memcmp(key, BLOB_URL_PREFIX, sizeof(BLOB_URL_PREFIX) - 1) != 0)
        return mal_value_new_undefined();
    MalString *id = mal_string_new_ascii(&vm->heap, (const byte *) key, sizeof(key));
    return mal_map_object_get(store, mal_value_from_string(id));
}

MalValue mal_blob_url_resolve(MalVm *vm, MalString *input) {
    return blob_url_lookup(vm, input, false);
}

MalValue mal_blob_url_resolve_node(MalVm *vm, MalString *input) {
    return blob_url_lookup(vm, input, true);
}

static MalValue url_create_object_url(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    if (argc < 1 || !mal_value_is_heap_type(args[0], MAL_HEAP_BLOB_OBJECT)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "createObjectURL requires a Blob");
        return mal_value_new_undefined();
    }
    u8 bytes[16];
    if (mal_host_entropy_uuid(bytes, false) != 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Object URL entropy unavailable");
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(vm->blob_url_store)) {
        vm->blob_url_store = mal_value_from_map_object(mal_map_object_new(&vm->heap, nullptr));
    }
    char text[BLOB_URL_LENGTH + 1] = BLOB_URL_PREFIX;
    usize pos = sizeof(BLOB_URL_PREFIX) - 1;
    for (usize i = 0; i < sizeof(bytes); i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10) text[pos++] = '-';
        mal_hex_encode_byte_lower((byte) bytes[i], text + pos);
        pos += 2;
    }
    MalValue key = mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) text, pos));
    MalRootSpan root;
    mal_gc_root(&root, &key, 1);
    mal_map_object_set(mal_value_to_map_object(vm->blob_url_store), key, args[0]);
    mal_gc_unroot(&root);
    return key;
}

static MalValue url_revoke_object_url(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalString *input;
    if (argc < 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "revokeObjectURL requires a URL");
    } else if (mal_vm_to_string(vm, args[0], &input) && !mal_value_is_undefined(vm->blob_url_store)) {
        mal_map_object_delete(mal_value_to_map_object(vm->blob_url_store), mal_value_from_string(input));
    }
    return mal_value_new_undefined();
}

/* Getter: `get <name>()` returning a URL component. */
#define URL_GETTER(fn, ffi)                                                                      \
    static MalValue fn(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,    \
        MalValue callee) {                                                                       \
        (void) args;                                                                             \
        (void) argc;                                                                             \
        (void) nt;                                                                               \
        (void) callee;                                                                           \
        if (!mal_value_is_url_object(self)) {                                                    \
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "not a URL");             \
            return mal_value_new_undefined();                                                    \
        }                                                                                        \
        return url_component(vm, mal_value_to_url_object(self)->handle, ffi);                    \
    }

URL_GETTER(url_get_href, mal_url_href)
URL_GETTER(url_get_protocol, mal_url_protocol)
URL_GETTER(url_get_username, mal_url_username)
URL_GETTER(url_get_password, mal_url_password)
URL_GETTER(url_get_host, mal_url_host)
URL_GETTER(url_get_hostname, mal_url_hostname)
URL_GETTER(url_get_port, mal_url_port)
URL_GETTER(url_get_pathname, mal_url_pathname)
URL_GETTER(url_get_search, mal_url_search)
URL_GETTER(url_get_hash, mal_url_hash)
URL_GETTER(url_get_origin, mal_url_origin)

/* Setter taking a plain string (href/protocol). */
#define URL_SETTER_STR(fn, ffi)                                                                  \
    static MalValue fn(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,    \
        MalValue callee) {                                                                       \
        (void) nt;                                                                               \
        (void) callee;                                                                           \
        if (!mal_value_is_url_object(self)) {                                                    \
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "not a URL");             \
            return mal_value_new_undefined();                                                    \
        }                                                                                        \
        MalString *v;                                                                            \
        if (argc < 1 || !mal_vm_to_string(vm, args[0], &v)) {                                    \
            return mal_value_new_undefined();                                                    \
        }                                                                                        \
        ffi(mal_value_to_url_object(self)->handle, mal_string_code_units(v),                     \
            mal_string_length(v));                                                               \
        return mal_value_new_undefined();                                                        \
    }

URL_SETTER_STR(url_set_protocol, mal_url_set_protocol)

/* Setter taking an optional string; the JS IDL setters are non-nullable, so
 * is_null is always false (an empty string clears via ada's own rules). */
#define URL_SETTER_OPT(fn, ffi)                                                                  \
    static MalValue fn(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,    \
        MalValue callee) {                                                                       \
        (void) nt;                                                                               \
        (void) callee;                                                                           \
        if (!mal_value_is_url_object(self)) {                                                    \
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "not a URL");             \
            return mal_value_new_undefined();                                                    \
        }                                                                                        \
        MalString *v;                                                                            \
        if (argc < 1 || !mal_vm_to_string(vm, args[0], &v)) {                                    \
            return mal_value_new_undefined();                                                    \
        }                                                                                        \
        ffi(mal_value_to_url_object(self)->handle, mal_string_code_units(v),                     \
            mal_string_length(v), false);                                                        \
        return mal_value_new_undefined();                                                        \
    }

URL_SETTER_OPT(url_set_username, mal_url_set_username)
URL_SETTER_OPT(url_set_password, mal_url_set_password)
URL_SETTER_OPT(url_set_host, mal_url_set_host)
URL_SETTER_OPT(url_set_hostname, mal_url_set_hostname)
URL_SETTER_OPT(url_set_port, mal_url_set_port)
URL_SETTER_OPT(url_set_pathname, mal_url_set_pathname)
URL_SETTER_OPT(url_set_hash, mal_url_set_hash)

static bool url_read_search_params(MalVm *vm, MalUrlObject *url, MalUrlSearchParamsObject *params);

static MalValue url_set_href(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    if (!mal_value_is_url_object(self)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "not a URL");
        return mal_value_new_undefined();
    }
    MalString *value;
    if (argc < 1 || !mal_vm_to_string(vm, args[0], &value)) {
        return mal_value_new_undefined();
    }
    MalUrlObject *url = mal_value_to_url_object(self);
    if (!mal_url_set_href(
            url->handle, mal_string_code_units(value), mal_string_length(value))) {
        mal_node_throw_invalid_url(vm, mal_value_from_string(value), mal_value_new_undefined());
        return mal_value_new_undefined();
    }
    if (url->search_params != nullptr) url_read_search_params(vm, url, url->search_params);
    return mal_value_new_undefined();
}

static MalValue url_set_search(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    if (!mal_value_is_url_object(self)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "not a URL");
        return mal_value_new_undefined();
    }
    MalString *value;
    if (argc < 1 || !mal_vm_to_string(vm, args[0], &value)) {
        return mal_value_new_undefined();
    }
    MalUrlObject *url = mal_value_to_url_object(self);
    mal_url_set_search(
        url->handle, mal_string_code_units(value), mal_string_length(value), false);
    if (url->search_params != nullptr) url_read_search_params(vm, url, url->search_params);
    return mal_value_new_undefined();
}

/* toString() / toJSON() == href. */
static MalValue url_to_string(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    return url_get_href(vm, self, args, argc, nt, callee);
}

/* ---------------------------------------------------------------------------
 * URLSearchParams: form-urlencoded model over a MalString pair list.
 * --------------------------------------------------------------------------- */

static MalUrlSearchParamsObject *usp_new(MalHeap *heap, MalObject *prototype) {
    MalUrlSearchParamsObject *p =
        mal_heap_alloc(heap, sizeof(MalUrlSearchParamsObject), MAL_HEAP_URL_SEARCH_PARAMS_OBJECT);
    mal_object_init(heap, &p->object, MAL_HEAP_URL_SEARCH_PARAMS_OBJECT, prototype);
    p->pairs = nullptr;
    p->count = 0;
    p->cap = 0;
    p->url = nullptr;
    p->serialized = nullptr;
    return p;
}

static void usp_finalize(MalHeapHeader *cell) {
    MalUrlSearchParamsObject *p = (MalUrlSearchParamsObject *) cell;
    free(p->pairs);
    p->pairs = nullptr;
    p->count = 0;
    p->cap = 0;
}

static void usp_trace(MalHeapHeader *cell) {
    MalUrlSearchParamsObject *p = (MalUrlSearchParamsObject *) cell;
    for (i32 i = 0; i < p->count; i++) {
        mal_gc_mark_value(mal_value_from_string(p->pairs[i].name));
        mal_gc_mark_value(mal_value_from_string(p->pairs[i].value));
    }
    if (p->url != nullptr) {
        mal_gc_mark_value(mal_value_from_url_object(p->url));
    }
    if (p->serialized != nullptr) {
        mal_gc_mark_value(mal_value_from_string(p->serialized));
    }
}

/* Every change to the pair list drops the serialization before anything reads it. */
static void usp_forget_serialization(MalUrlSearchParamsObject *p) {
    if (p->serialized == nullptr) return;
    mal_gc_write_barrier(mal_value_from_string(p->serialized));
    p->serialized = nullptr;
}

static void usp_clear(MalUrlSearchParamsObject *p) {
    usp_forget_serialization(p);
    for (i32 i = 0; i < p->count; i++) {
        mal_gc_write_barrier(mal_value_from_string(p->pairs[i].name));
        mal_gc_write_barrier(mal_value_from_string(p->pairs[i].value));
    }
    p->count = 0;
}

static void usp_append(MalUrlSearchParamsObject *p, MalString *name, MalString *value) {
    usp_forget_serialization(p);
    if (p->count == p->cap) {
        p->cap = p->cap == 0 ? 8 : p->cap * 2;
        p->pairs = realloc(p->pairs, sizeof(MalUspPair) * (usize) p->cap);
    }
    p->pairs[p->count].name = name;
    p->pairs[p->count].value = value;
    p->count++;
    mal_gc_card(&p->object.header, mal_value_from_string(name));
    mal_gc_card(&p->object.header, mal_value_from_string(value));
}

/* Form decoding can only shorten a token, so the caller's private query buffer
 * can hold the decoded bytes without changing later pair boundaries. */
static MalString *usp_decode_token(MalVm *vm, byte *bytes, usize length) {
    usize written = 0;
    for (usize i = 0; i < length; i++) {
        byte c = bytes[i];
        if (c == '+') {
            c = ' ';
        } else if (c == '%' && i + 2 < length) {
            i32 hi = mal_hex_decode_digit((u8) bytes[i + 1]);
            i32 lo = mal_hex_decode_digit((u8) bytes[i + 2]);
            if (hi >= 0 && lo >= 0) {
                c = (byte) (hi * 16 + lo);
                i += 2;
            }
        }
        bytes[written++] = c;
    }
    return mal_string_from_utf8(&vm->heap, bytes, written);
}

static bool usp_parse_bytes(MalVm *vm, MalUrlSearchParamsObject *p, byte *bytes, usize len) {
    usize start = 0;
    while (start < len) {
        usize end = start;
        while (end < len && bytes[end] != '&') end++;
        if (end > start) {
            usize eq = start;
            while (eq < end && bytes[eq] != '=') eq++;
            usize value_start = eq < end ? eq + 1 : end;
            MalString *name = usp_decode_token(vm, bytes + start, eq - start);
            if (name == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return false;
            }
            MalValue name_root = mal_value_from_string(name);
            MalRootSpan rs;
            mal_gc_root(&rs, &name_root, 1);
            MalString *value = usp_decode_token(vm, bytes + value_start, end - value_start);
            if (value != nullptr) usp_append(p, mal_value_to_string(name_root), value);
            mal_gc_unroot(&rs);
            if (value == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return false;
            }
        }
        start = end + 1;
    }
    return true;
}

/* Parse a query String (UTF-16), stripping one leading '?'. */
static bool usp_parse_string(MalVm *vm, MalUrlSearchParamsObject *p, MalString *query) {
    const c16 *u = mal_string_code_units(query);
    usize len = mal_string_length(query);
    usize off = (len > 0 && u[0] == '?') ? 1 : 0;
    usize blen;
    byte *bytes = mal_utf8_encode(u + off, len - off, &blen);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    bool result = usp_parse_bytes(vm, p, bytes, blen);
    free(bytes);
    return result;
}

static bool url_read_search_params(MalVm *vm, MalUrlObject *url, MalUrlSearchParamsObject *params) {
    u8 local[256];
    u8 *query = local;
    i32 length = mal_url_search(url->handle, local, sizeof local);
    if (length > (i32) sizeof local) {
        query = malloc((usize) length);
        if (query == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        mal_url_search(url->handle, query, length);
    }
    usp_clear(params);
    usize offset = length > 0 && query[0] == '?' ? 1 : 0;
    bool ok = length <= 0 || usp_parse_bytes(vm, params, (byte *) query + offset, (usize) length - offset);
    if (query != local) free(query);
    return ok;
}

static bool usp_to_usv_string(MalVm *vm, MalValue input, MalValue *out) {
    MalString *string;
    if (!mal_vm_to_string(vm, input, &string)) {
        return false;
    }

    usize length = mal_string_length(string);
    const c16 *source = mal_string_code_units(string);
    bool well_formed = true;
    for (usize i = 0; i < length;) {
        usize width;
        if (!mal_utf16_read_scalar(source, length, i, nullptr, &width)) {
            well_formed = false;
        }
        i += width;
    }
    if (well_formed) {
        *out = mal_value_from_string(string);
        return true;
    }

    MalValue source_root = mal_value_from_string(string);
    MalRootSpan source_span;
    mal_gc_root(&source_span, &source_root, 1);
    c16 *units = malloc(sizeof(c16) * (length == 0 ? 1 : length));
    for (usize i = 0; i < length;) {
        usize width;
        if (mal_utf16_read_scalar(source, length, i, nullptr, &width)) {
            for (usize j = 0; j < width; j++) units[i + j] = source[i + j];
        } else {
            units[i] = 0xFFFD;
        }
        i += width;
    }
    *out = mal_value_from_string(mal_string_new_copy(&vm->heap, units, length));
    free(units);
    mal_gc_unroot(&source_span);
    return true;
}

static bool usp_throw_invalid_pair(MalVm *vm) {
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Each query pair must be an iterable [name, value] tuple", "ERR_INVALID_TUPLE");
    return false;
}

/* Current Web IDL sequence conversion propagates abrupt completions without
 * IteratorClose. Inner sequences are fully converted and staged before the URL
 * constructor enforces its exactly-two-items requirement. */
static bool usp_convert_inner_sequence(MalVm *vm, MalValue input, MalValue *sequence_out) {
    if (!mal_value_is_object(input)) return usp_throw_invalid_pair(vm);

    MalValue method;
    if (!mal_vm_get_property(vm, input,
            mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &method)) {
        return false;
    }
    if (!mal_value_is_callable(method)) return usp_throw_invalid_pair(vm);
    MalIteratorRecord record;
    if (!mal_vm_get_iterator_from_method(vm, input, method, &record)) {
        return false;
    }

    *sequence_out = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalValue element = mal_value_new_undefined();
    MalRootSpan record_span, element_span;
    mal_gc_root(&record_span, &record.iterator, 2);
    mal_gc_root(&element_span, &element, 1);

    bool ok = false;
    u32 index = 0;
    while (true) {
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &element, &done)) {
            break;
        }
        if (done) {
            ok = true;
            break;
        }
        MalValue converted;
        if (!usp_to_usv_string(vm, element, &converted)) {
            break;
        }
        mal_array_object_store(mal_value_to_array_object(*sequence_out),
            mal_key_index(index++), converted);
    }

    mal_gc_unroot(&element_span);
    mal_gc_unroot(&record_span);
    return ok;
}

static bool usp_convert_sequence(
    MalVm *vm, MalValue input, MalValue method, MalValue *sequence_out) {
    MalIteratorRecord record;
    if (!mal_vm_get_iterator_from_method(vm, input, method, &record)) {
        return false;
    }

    *sequence_out = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalValue roots[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan record_span, roots_span;
    mal_gc_root(&record_span, &record.iterator, 2);
    mal_gc_root(&roots_span, roots, 2);

    bool ok = false;
    u32 index = 0;
    while (true) {
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &roots[0], &done)) {
            break;
        }
        if (done) {
            ok = true;
            break;
        }
        roots[1] = mal_value_new_undefined();
        if (!usp_convert_inner_sequence(vm, roots[0], &roots[1])) {
            break;
        }
        mal_array_object_store(mal_value_to_array_object(*sequence_out),
            mal_key_index(index++), roots[1]);
    }

    mal_gc_unroot(&roots_span);
    mal_gc_unroot(&record_span);
    return ok;
}

static bool usp_fill_from_sequence(
    MalVm *vm, MalUrlSearchParamsObject *p, MalValue sequence) {
    MalArrayObject *outer = mal_value_to_array_object(sequence);
    for (u32 i = 0; i < mal_array_object_length(outer); i++) {
        MalValue pair_value;
        mal_array_object_dense_get(outer, i, &pair_value);
        MalArrayObject *pair = mal_value_to_array_object(pair_value);
        if (mal_array_object_length(pair) != 2) return usp_throw_invalid_pair(vm);
        MalValue name;
        MalValue value;
        mal_array_object_dense_get(pair, 0, &name);
        mal_array_object_dense_get(pair, 1, &value);
        usp_append(p, mal_value_to_string(name), mal_value_to_string(value));
    }
    return true;
}

static bool usp_convert_record(MalVm *vm, MalValue input, MalValue *record_out) {
    *record_out = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalValue roots[5] = {
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, 5);
    if (!mal_vm_own_property_keys(vm, input, &roots[0])) {
        mal_gc_unroot(&roots_span);
        return false;
    }

    MalArrayObject *keys = mal_value_to_array_object(roots[0]);
    u32 key_count = mal_array_object_length(keys);
    bool ok = true;
    for (u32 i = 0; i < key_count; i++) {
        mal_array_object_dense_get(keys, i, &roots[1]);
        MalKey key;
        if (!mal_vm_value_to_property_key(vm, roots[1], &key)) {
            ok = false;
            break;
        }
        bool present;
        MalPropertyDesc desc;
        if (!mal_vm_get_own_property(vm, input, key, &present, &desc)) {
            ok = false;
            break;
        }
        if (!present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) {
            continue;
        }

        // Web IDL converts the record key before Get(O, key).
        if (!usp_to_usv_string(vm, roots[1], &roots[2]) ||
            !mal_vm_get_property(vm, input, key, &roots[3]) ||
            !usp_to_usv_string(vm, roots[3], &roots[3])) {
            ok = false;
            break;
        }

        MalArrayObject *record = mal_value_to_array_object(*record_out);
        bool replaced = false;
        for (u32 j = 0; j < mal_array_object_length(record); j++) {
            MalValue pair_value;
            MalValue prior_key;
            mal_array_object_dense_get(record, j, &pair_value);
            MalArrayObject *pair = mal_value_to_array_object(pair_value);
            mal_array_object_dense_get(pair, 0, &prior_key);
            if (mal_string_equals(
                    mal_value_to_string(prior_key), mal_value_to_string(roots[2]))) {
                mal_array_object_store(pair, mal_key_index(1), roots[3]);
                replaced = true;
                break;
            }
        }
        if (replaced) {
            continue;
        }

        roots[4] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 2));
        MalArrayObject *pair = mal_value_to_array_object(roots[4]);
        mal_array_object_store(pair, mal_key_index(0), roots[2]);
        mal_array_object_store(pair, mal_key_index(1), roots[3]);
        mal_array_object_store(record,
            mal_key_index(mal_array_object_length(record)), roots[4]);
    }

    mal_gc_unroot(&roots_span);
    return ok;
}

/* Convert the URLSearchParams constructor union. Object discrimination observes
 * @@iterator once; an absent method selects the existing record arm. */
static bool usp_fill_from_init(MalVm *vm, MalUrlSearchParamsObject *p, MalValue init) {
    if (!mal_value_is_object(init)) {
        MalValue string = mal_value_new_undefined();
        MalRootSpan string_span;
        mal_gc_root(&string_span, &string, 1);
        bool ok = usp_to_usv_string(vm, init, &string);
        if (ok) {
            ok = usp_parse_string(vm, p, mal_value_to_string(string));
        }
        mal_gc_unroot(&string_span);
        return ok;
    }

    MalValue method;
    if (!mal_vm_get_property(vm, init,
            mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &method)) {
        return false;
    }
    if (!mal_value_is_nil(method)) {
        if (!mal_value_is_callable(method)) {
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Query pairs must be iterable", "ERR_ARG_NOT_ITERABLE");
            return false;
        }
        MalValue sequence = mal_value_new_undefined();
        MalRootSpan sequence_span;
        mal_gc_root(&sequence_span, &sequence, 1);
        bool ok = usp_convert_sequence(vm, init, method, &sequence)
            && usp_fill_from_sequence(vm, p, sequence);
        mal_gc_unroot(&sequence_span);
        return ok;
    }
    MalValue record = mal_value_new_undefined();
    MalRootSpan record_span;
    mal_gc_root(&record_span, &record, 1);
    bool ok = usp_convert_record(vm, init, &record)
        && usp_fill_from_sequence(vm, p, record);
    mal_gc_unroot(&record_span);
    return ok;
}

typedef MalTextBuffer UspOut;

static bool usp_out_push(UspOut *o, c16 unit) {
    return mal_text_buffer_push(o, unit) == MAL_TEXT_BUFFER_OK;
}

static bool usp_form_unreserved(u8 c) {
    return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')
        || c == '*' || c == '-' || c == '.' || c == '_';
}

/* Append one UTF-8 byte, form-urlencoded (space -> '+', unreserved literal, else %XX). */
static bool usp_encode_byte(UspOut *o, u8 c) {
    static const char hex[] = "0123456789ABCDEF";
    if (c == ' ') return usp_out_push(o, '+');
    if (usp_form_unreserved(c)) return usp_out_push(o, (c16) c);
    return usp_out_push(o, '%') && usp_out_push(o, (c16) (u8) hex[c >> 4])
        && usp_out_push(o, (c16) (u8) hex[c & 0x0F]);
}

/* Append a String, form-urlencoded. ASCII is its own UTF-8, so the common
 * all-ASCII Latin-1 string encodes from its units without a UTF-8 copy. */
static bool usp_encode_append(UspOut *o, MalString *s) {
    MalStringSegment segment = mal_string_flat_segment(s);
    if (segment.latin1) {
        usize ascii = 0;
        while (ascii < segment.length && segment.latin1_units[ascii] < 0x80) ascii++;
        if (ascii == segment.length) {
            for (usize i = 0; i < segment.length; i++) {
                if (!usp_encode_byte(o, segment.latin1_units[i])) return false;
            }
            return true;
        }
    }
    usize blen;
    byte *bytes = mal_string_to_utf8(s, &blen);
    if (bytes == nullptr) return false;
    bool ok = true;
    for (usize i = 0; i < blen && ok; i++) ok = usp_encode_byte(o, (u8) bytes[i]);
    free(bytes);
    return ok;
}

/* The form-urlencoded length of an all-ASCII Latin-1 string; false when it needs UTF-8. */
static bool usp_ascii_encoded_length(MalString *s, usize *length) {
    MalStringSegment segment = mal_string_flat_segment(s);
    if (!segment.latin1) return false;
    usize encoded = 0;
    for (usize i = 0; i < segment.length; i++) {
        u8 c = segment.latin1_units[i];
        if (c >= 0x80) return false;
        encoded += c == ' ' || usp_form_unreserved(c) ? 1 : 3;
    }
    *length = encoded;
    return true;
}

static u8 *usp_write_ascii(u8 *out, MalString *s) {
    static const char hex[] = "0123456789ABCDEF";
    MalStringSegment segment = mal_string_flat_segment(s);
    for (usize i = 0; i < segment.length; i++) {
        u8 c = segment.latin1_units[i];
        if (c == ' ') {
            *out++ = '+';
        } else if (usp_form_unreserved(c)) {
            *out++ = c;
        } else {
            *out++ = '%';
            *out++ = (u8) hex[c >> 4];
            *out++ = (u8) hex[c & 0x0F];
        }
    }
    return out;
}

/* Serialize the pair list to an application/x-www-form-urlencoded String. A short
 * all-ASCII result is written straight into its string cell. */
static MalValue usp_serialize(MalVm *vm, MalUrlSearchParamsObject *p) {
    usize exact = p->count > 0 ? (usize) p->count - 1 : 0;
    bool ascii = p->count > 0;
    for (i32 i = 0; i < p->count && ascii; i++) {
        usize name = 0;
        usize value = 0;
        ascii = usp_ascii_encoded_length(p->pairs[i].name, &name)
            && usp_ascii_encoded_length(p->pairs[i].value, &value);
        exact += name + value + 1;
    }
    if (ascii && exact <= MAL_STRING_LONG_CELL_LATIN1_CODE_UNITS) {
        MalString *out = mal_string_new_latin1_cell(&vm->heap, exact);
        // The allocation can collect, so the segments are read again after it.
        u8 *cursor = (u8 *) mal_string_inline_latin1(out);
        for (i32 i = 0; i < p->count; i++) {
            if (i > 0) *cursor++ = '&';
            cursor = usp_write_ascii(cursor, p->pairs[i].name);
            *cursor++ = '=';
            cursor = usp_write_ascii(cursor, p->pairs[i].value);
        }
        return mal_value_from_string(out);
    }
    UspOut o = {0};
    usize estimate = 0;
    for (i32 i = 0; i < p->count; i++) {
        estimate += mal_string_length(p->pairs[i].name) + mal_string_length(p->pairs[i].value) + 2;
    }
    if (estimate > 0 && mal_text_buffer_reserve(&o, estimate) != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(&o);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    for (i32 i = 0; i < p->count; i++) {
        bool ok = (i == 0 || usp_out_push(&o, '&'))
            && usp_encode_append(&o, p->pairs[i].name)
            && usp_out_push(&o, '=')
            && usp_encode_append(&o, p->pairs[i].value);
        if (!ok) {
            mal_text_buffer_dispose(&o);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
    }
    return mal_value_from_string(mal_text_buffer_finish(&vm->heap, &o));
}

/* The serialized list, built once per list version; anything else is a thrown error. */
MalValue mal_url_search_params_serialized(MalVm *vm, MalUrlSearchParamsObject *p) {
    if (p->serialized != nullptr) return mal_value_from_string(p->serialized);
    MalValue query = usp_serialize(vm, p);
    if (!mal_value_is_string(query)) return query;
    p->serialized = mal_value_to_string(query);
    mal_gc_card(&p->object.header, query);
    return query;
}

/* After any change to the list: a URL's params write the new query back. */
static void usp_list_changed(MalVm *vm, MalUrlSearchParamsObject *p) {
    usp_forget_serialization(p);
    if (p->url == nullptr) {
        return;
    }
    MalValue query = mal_url_search_params_serialized(vm, p);
    if (!mal_value_is_string(query)) return;
    MalString *string = mal_value_to_string(query);
    mal_url_set_search(p->url->handle, mal_string_code_units(string),
        mal_string_length(string), p->count == 0);
}

static MalUrlSearchParamsObject *usp_this(MalValue self) {
    return mal_value_is_url_search_params_object(self) ? mal_value_to_url_search_params_object(self)
                                                       : nullptr;
}

static MalUrlSearchParamsObject *usp_this_or_throw(MalVm *vm, MalValue self) {
    MalUrlSearchParamsObject *p = usp_this(self);
    if (p == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "URLSearchParams method called on incompatible receiver");
    }
    return p;
}

static bool usp_require_args(MalVm *vm, i32 argc, i32 required) {
    if (argc >= required) {
        return true;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Not enough arguments for URLSearchParams method");
    return false;
}

static MalValue usp_ctor(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) this_value;
    (void) callee;
    MalObject *proto = url_instance_proto(vm, nt, MAL_INTRINSIC_URL_SEARCH_PARAMS_PROTOTYPE);
    MalUrlSearchParamsObject *p = usp_new(&vm->heap, proto);
    MalValue result = mal_value_from_url_search_params_object(p);
    if (argc >= 1 && !mal_value_is_undefined(args[0])) {
        MalRootSpan rs;
        mal_gc_root(&rs, &result, 1);
        mal_gc_native_rooted_begin(vm);
        usp_fill_from_init(vm, p, args[0]);
        mal_gc_native_rooted_end(vm);
        mal_gc_unroot(&rs);
    }
    return result;
}

static MalValue usp_get(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    if (p == nullptr || !usp_require_args(vm, argc, 1)) {
        return mal_value_new_undefined();
    }
    MalValue name_value = mal_value_new_undefined();
    MalRootSpan rs;
    mal_gc_root(&rs, &name_value, 1);
    mal_gc_native_rooted_begin(vm);
    bool converted = usp_to_usv_string(vm, args[0], &name_value);
    mal_gc_native_rooted_end(vm);
    if (!converted) {
        mal_gc_unroot(&rs);
        return mal_value_new_undefined();
    }
    MalString *name = mal_value_to_string(name_value);
    for (i32 i = 0; i < p->count; i++) {
        if (mal_string_equals(p->pairs[i].name, name)) {
            MalValue result = mal_value_from_string(p->pairs[i].value);
            mal_gc_unroot(&rs);
            return result;
        }
    }
    mal_gc_unroot(&rs);
    return mal_value_new_null();
}

static MalValue usp_get_all(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    if (p == nullptr || !usp_require_args(vm, argc, 1)) {
        return mal_value_new_undefined();
    }
    MalValue roots[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan rs;
    mal_gc_root(&rs, roots, 2);
    mal_gc_native_rooted_begin(vm);
    bool converted = usp_to_usv_string(vm, args[0], &roots[0]);
    mal_gc_native_rooted_end(vm);
    if (!converted) {
        mal_gc_unroot(&rs);
        return mal_value_new_undefined();
    }
    MalString *name = mal_value_to_string(roots[0]);
    // Pre-size the array (an index-set does not grow array length), then fill.
    u32 matches = 0;
    for (i32 i = 0; i < p->count; i++) {
        if (mal_string_equals(p->pairs[i].name, name)) {
            matches++;
        }
    }
    roots[1] = mal_value_from_array_object(mal_intrinsic_new_array(vm, matches));
    MalObject *out = (MalObject *) mal_value_to_array_object(roots[1]);
    u32 n = 0;
    for (i32 i = 0; i < p->count; i++) {
        if (mal_string_equals(p->pairs[i].name, name)) {
            mal_object_set(out, mal_key_index(n++), mal_value_from_string(p->pairs[i].value));
        }
    }
    MalValue result = roots[1];
    mal_gc_unroot(&rs);
    return result;
}

static MalValue usp_has(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    if (p == nullptr || !usp_require_args(vm, argc, 1)) {
        return mal_value_new_undefined();
    }
    MalValue roots[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan rs;
    mal_gc_root(&rs, roots, 2);
    mal_gc_native_rooted_begin(vm);
    bool converted = usp_to_usv_string(vm, args[0], &roots[0]);
    bool has_value = argc >= 2 && !mal_value_is_undefined(args[1]);
    if (converted && has_value) {
        converted = usp_to_usv_string(vm, args[1], &roots[1]);
    }
    mal_gc_native_rooted_end(vm);
    if (!converted) {
        mal_gc_unroot(&rs);
        return mal_value_new_undefined();
    }
    MalString *name = mal_value_to_string(roots[0]);
    MalString *value = has_value ? mal_value_to_string(roots[1]) : nullptr;
    bool found = false;
    for (i32 i = 0; i < p->count; i++) {
        if (mal_string_equals(p->pairs[i].name, name)
            && (value == nullptr || mal_string_equals(p->pairs[i].value, value))) {
            found = true;
            break;
        }
    }
    mal_gc_unroot(&rs);
    return mal_value_new_boolean(found);
}

static MalValue usp_append_method(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    if (p == nullptr || !usp_require_args(vm, argc, 2)) {
        return mal_value_new_undefined();
    }
    MalValue roots[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan rs;
    mal_gc_root(&rs, roots, 2);
    mal_gc_native_rooted_begin(vm);
    bool converted = usp_to_usv_string(vm, args[0], &roots[0])
        && usp_to_usv_string(vm, args[1], &roots[1]);
    if (converted) {
        usp_append(p, mal_value_to_string(roots[0]), mal_value_to_string(roots[1]));
        usp_list_changed(vm, p);
    }
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&rs);
    if (!converted) {
        return mal_value_new_undefined();
    }
    return mal_value_new_undefined();
}

/* set: replace the first match's value + drop the rest; else append. */
static MalValue usp_set(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    if (p == nullptr || !usp_require_args(vm, argc, 2)) {
        return mal_value_new_undefined();
    }
    MalValue roots[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan rs;
    mal_gc_root(&rs, roots, 2);
    mal_gc_native_rooted_begin(vm);
    bool converted = usp_to_usv_string(vm, args[0], &roots[0])
        && usp_to_usv_string(vm, args[1], &roots[1]);
    if (!converted) {
        mal_gc_native_rooted_end(vm);
        mal_gc_unroot(&rs);
        return mal_value_new_undefined();
    }
    MalString *name = mal_value_to_string(roots[0]);
    MalString *value = mal_value_to_string(roots[1]);
    i32 first = -1;
    i32 w = 0;
    for (i32 i = 0; i < p->count; i++) {
        if (mal_string_equals(p->pairs[i].name, name)) {
            mal_gc_write_barrier(mal_value_from_string(p->pairs[i].name));
            mal_gc_write_barrier(mal_value_from_string(p->pairs[i].value));
            if (first < 0) {
                first = w;
                if (w != i) {
                    mal_gc_write_barrier(mal_value_from_string(p->pairs[w].name));
                    mal_gc_write_barrier(mal_value_from_string(p->pairs[w].value));
                }
                p->pairs[w].name = name;
                p->pairs[w].value = value;
                mal_gc_card(&p->object.header, mal_value_from_string(name));
                mal_gc_card(&p->object.header, mal_value_from_string(value));
                w++;
            }
            // drop subsequent matches
        } else {
            if (w != i) {
                mal_gc_write_barrier(mal_value_from_string(p->pairs[w].name));
                mal_gc_write_barrier(mal_value_from_string(p->pairs[w].value));
            }
            p->pairs[w++] = p->pairs[i];
            mal_gc_card(&p->object.header, mal_value_from_string(p->pairs[w - 1].name));
            mal_gc_card(&p->object.header, mal_value_from_string(p->pairs[w - 1].value));
        }
    }
    if (first < 0) {
        usp_append(p, name, value);
    } else {
        p->count = w;
    }
    usp_list_changed(vm, p);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&rs);
    return mal_value_new_undefined();
}

static MalValue usp_delete(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    if (p == nullptr || !usp_require_args(vm, argc, 1)) {
        return mal_value_new_undefined();
    }
    MalValue roots[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan rs;
    mal_gc_root(&rs, roots, 2);
    mal_gc_native_rooted_begin(vm);
    bool converted = usp_to_usv_string(vm, args[0], &roots[0]);
    bool has_value = argc >= 2 && !mal_value_is_undefined(args[1]);
    if (converted && has_value) {
        converted = usp_to_usv_string(vm, args[1], &roots[1]);
    }
    if (!converted) {
        mal_gc_native_rooted_end(vm);
        mal_gc_unroot(&rs);
        return mal_value_new_undefined();
    }
    MalString *name = mal_value_to_string(roots[0]);
    MalString *value = has_value ? mal_value_to_string(roots[1]) : nullptr;
    i32 w = 0;
    for (i32 i = 0; i < p->count; i++) {
        bool remove = mal_string_equals(p->pairs[i].name, name)
            && (value == nullptr || mal_string_equals(p->pairs[i].value, value));
        if (!remove) {
            if (w != i) {
                mal_gc_write_barrier(mal_value_from_string(p->pairs[w].name));
                mal_gc_write_barrier(mal_value_from_string(p->pairs[w].value));
            }
            p->pairs[w++] = p->pairs[i];
            mal_gc_card(&p->object.header, mal_value_from_string(p->pairs[w - 1].name));
            mal_gc_card(&p->object.header, mal_value_from_string(p->pairs[w - 1].value));
        } else {
            mal_gc_write_barrier(mal_value_from_string(p->pairs[i].name));
            mal_gc_write_barrier(mal_value_from_string(p->pairs[i].value));
        }
    }
    p->count = w;
    usp_list_changed(vm, p);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&rs);
    return mal_value_new_undefined();
}

/* Stable sort by name (UTF-16 code-unit order); insertion sort keeps same-name
 * pairs in insertion order. */
static MalValue usp_sort(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    if (p == nullptr) {
        return mal_value_new_undefined();
    }
    for (i32 i = 1; i < p->count; i++) {
        MalUspPair key = p->pairs[i];
        i32 j = i - 1;
        while (j >= 0 && mal_string_compare(p->pairs[j].name, key.name) > 0) {
            p->pairs[j + 1] = p->pairs[j];
            j--;
        }
        p->pairs[j + 1] = key;
    }
    usp_list_changed(vm, p);
    return mal_value_new_undefined();
}

static MalValue usp_to_string(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    if (p == nullptr) {
        return mal_value_new_undefined();
    }
    return mal_url_search_params_serialized(vm, p);
}

static MalValue usp_for_each(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    if (p == nullptr || !usp_require_args(vm, argc, 1)) {
        return mal_value_new_undefined();
    }
    if (!mal_value_is_callable(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "URLSearchParams forEach callback is not callable");
        return mal_value_new_undefined();
    }
    MalValue cb = args[0];
    MalValue this_arg = argc >= 2 ? args[1] : mal_value_new_undefined();
    // Re-read p->pairs each step (the callback may mutate the list).
    for (i32 i = 0; i < p->count; i++) {
        MalValue call_args[3] = {
            mal_value_from_string(p->pairs[i].value),
            mal_value_from_string(p->pairs[i].name),
            self,
        };
        mal_vm_call_value(vm, cb, this_arg, call_args, 3);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return mal_value_new_undefined();
        }
    }
    return mal_value_new_undefined();
}

static void usp_iterator_trace(MalHeapHeader *cell) {
    MalUrlSearchParamsIteratorObject *iterator =
        (MalUrlSearchParamsIteratorObject *) cell;
    mal_gc_mark_value(mal_value_from_url_search_params_object(iterator->params));
}

static MalValue usp_make_iterator(MalVm *vm, MalUrlSearchParamsObject *p,
    MalUrlSearchParamsIteratorKind kind) {
    MalUrlSearchParamsIteratorObject *iterator = mal_heap_alloc(&vm->heap,
        sizeof(MalUrlSearchParamsIteratorObject),
        MAL_HEAP_URL_SEARCH_PARAMS_ITERATOR_OBJECT);
    mal_object_init(&vm->heap, &iterator->object,
        MAL_HEAP_URL_SEARCH_PARAMS_ITERATOR_OBJECT,
        mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_ITERATOR_PROTOTYPE]));
    iterator->params = p;
    iterator->index = 0;
    iterator->kind = kind;
    mal_gc_card(&iterator->object.header,
        mal_value_from_url_search_params_object(p));
    return mal_value_from_heap((MalHeapHeader *) iterator);
}

static MalValue usp_iterator_value(
    MalVm *vm, const MalUspPair *pair, MalUrlSearchParamsIteratorKind kind
) {
    if (kind == MAL_URL_SEARCH_PARAMS_ITERATOR_KEYS) return mal_value_from_string(pair->name);
    if (kind == MAL_URL_SEARCH_PARAMS_ITERATOR_VALUES) return mal_value_from_string(pair->value);
    return mal_value_from_array_object(mal_intrinsic_new_dense_pair(
        vm, mal_value_from_string(pair->name), mal_value_from_string(pair->value)));
}

static MalValue usp_iterator_next(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    if (!mal_value_is_heap_type(
            self, MAL_HEAP_URL_SEARCH_PARAMS_ITERATOR_OBJECT)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Receiver is not a URLSearchParams iterator");
        return mal_value_new_undefined();
    }

    MalUrlSearchParamsIteratorObject *iterator =
        (MalUrlSearchParamsIteratorObject *) mal_value_to_heap(self);
    MalUrlSearchParamsObject *p = iterator->params;
    if (iterator->index >= (u64) p->count) {
        return mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
    }

    MalValue value = usp_iterator_value(vm, &p->pairs[iterator->index++], iterator->kind);
    MalRootSpan value_span;
    mal_gc_root(&value_span, &value, 1);
    MalValue result = mal_vm_create_iter_result(vm, value, false);
    mal_gc_unroot(&value_span);
    return result;
}

#define USP_ITER(fn, kind)                                                                       \
    static MalValue fn(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt,    \
        MalValue callee) {                                                                       \
        (void) args;                                                                             \
        (void) argc;                                                                             \
        (void) nt;                                                                               \
        (void) callee;                                                                           \
        MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);                               \
        if (p == nullptr) {                                                                       \
            return mal_value_new_undefined();                                                    \
        }                                                                                        \
        return usp_make_iterator(vm, p, kind);                                                   \
    }

USP_ITER(usp_entries, MAL_URL_SEARCH_PARAMS_ITERATOR_ENTRIES)
USP_ITER(usp_keys, MAL_URL_SEARCH_PARAMS_ITERATOR_KEYS)
USP_ITER(usp_values, MAL_URL_SEARCH_PARAMS_ITERATOR_VALUES)

static MalNativeFunctionCallback usp_realm_callback(MalVm *vm, MalValue method) {
    if (!mal_value_is_native_function_object(method)) return nullptr;
    MalNativeFunctionObject *fn = mal_value_to_native_function_object(method);
#if MAL_REALMS
    // The factory's realm supplies the iterator prototype. The next method's realm supplies entry Arrays.
    if (fn->realm != vm->current_realm) return nullptr;
#else
    (void) vm;
#endif
    return mal_native_function_object_callback(fn);
}

static bool usp_copy_to_array(MalVm *vm, MalUrlSearchParamsObject *params,
    MalValue method, MalArrayObject *fresh) {
    MalNativeFunctionCallback callback = usp_realm_callback(vm, method);
    MalUrlSearchParamsIteratorKind kind;
    if (callback == usp_entries) kind = MAL_URL_SEARCH_PARAMS_ITERATOR_ENTRIES;
    else if (callback == usp_keys) kind = MAL_URL_SEARCH_PARAMS_ITERATOR_KEYS;
    else if (callback == usp_values) kind = MAL_URL_SEARCH_PARAMS_ITERATOR_VALUES;
    else return false;

    MalObject *prototype = mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_ITERATOR_PROTOTYPE]);
    MalPropertyLookup next = mal_object_get_own(
        prototype, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NEXT));
    if (!next.present || (next.desc.flags & MAL_PROPERTY_ACCESSOR) ||
        usp_realm_callback(vm, next.desc.value) != usp_iterator_next) return false;

    // After the observable @@iterator lookup, only an overridden next could mutate the list.
    if (!mal_array_object_fresh_dense_reserve_exact(fresh, (u32) params->count)) return false;
    for (i32 i = 0; i < params->count; i++) {
        mal_array_object_fresh_dense_append_reserved(
            fresh, usp_iterator_value(vm, &params->pairs[i], kind));
    }
    return true;
}

static MalValue usp_get_size(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalUrlSearchParamsObject *p = usp_this_or_throw(vm, self);
    return p != nullptr ? mal_value_from_f64((f64) p->count) : mal_value_new_undefined();
}

static MalValue url_get_search_params(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    if (!mal_value_is_url_object(self)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "not a URL");
        return mal_value_new_undefined();
    }
    MalUrlObject *url = mal_value_to_url_object(self);
    if (url->search_params != nullptr) {
        return mal_value_from_url_search_params_object(url->search_params);
    }

    MalValue roots[] = {self, mal_value_new_undefined()};
    MalRootSpan rs;
    mal_gc_root(&rs, roots, countof(roots));
    MalUrlSearchParamsObject *params = usp_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_PROTOTYPE]));
    roots[1] = mal_value_from_url_search_params_object(params);
    bool ok = url_read_search_params(vm, url, params);
    if (ok) {
        url->search_params = params;
        params->url = url;
        mal_gc_card(&url->object.header, roots[1]);
        mal_gc_card(&params->object.header, self);
    }
    mal_gc_unroot(&rs);
    return ok ? roots[1] : mal_value_new_undefined();
}

/* ---------------------------------------------------------------------------
 * Installation (host entry only).
 * --------------------------------------------------------------------------- */

static void url_define_accessor(MalVm *vm, MalObject *proto, const byte *name,
    MalNativeFunctionCallback getter, MalNativeFunctionCallback setter) {
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalPropertyDesc desc = {
        .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_CONFIGURABLE,
        .value = mal_value_new_undefined(),
        .getter = mal_value_from_native_function_object(
            mal_native_function_object_new(&vm->heap, fn_proto, mal_intrinsic_ascii(vm, name), getter)),
        .setter = setter != nullptr
            ? mal_value_from_native_function_object(mal_native_function_object_new(
                  &vm->heap, fn_proto, mal_intrinsic_ascii(vm, name), setter))
            : mal_value_new_undefined(),
    };
    mal_object_define_own(proto, mal_intrinsic_string_key(vm, name), &desc);
}

#define MAL_URL_MEMBERS_1(X) \
    X(url_members_1_toString, "toString", 0, url_to_string) \
    X(url_members_1_toJSON, "toJSON", 0, url_to_string)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(url_members_1, MAL_URL_MEMBERS_1)
#undef MAL_URL_MEMBERS_1

static void url_define_static_method(MalVm *vm, MalObject *object, const byte *name,
    i32 arity, MalNativeFunctionCallback callback) {
    MalNativeFunctionObject *method = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, name), arity, callback);
    mal_intrinsic_define_data(vm, object, name, mal_value_from_native_function_object(method),
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

#define MAL_URL_MEMBERS_2(X) \
    X(url_members_2_createObjectURL, "createObjectURL", url_define_static_method, 1, url_create_object_url) \
    X(url_members_2_revokeObjectURL, "revokeObjectURL", url_define_static_method, 1, url_revoke_object_url) \
    X(url_members_2_canParse, "canParse", url_define_static_method, 1, url_can_parse) \
    X(url_members_2_parse, "parse", url_define_static_method, 1, url_parse)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(url_members_2, MAL_URL_MEMBERS_2)
#undef MAL_URL_MEMBERS_2

#define MAL_URL_MEMBERS_3(X) \
    X(url_members_3_get, "get", 1, usp_get) \
    X(url_members_3_getAll, "getAll", 1, usp_get_all) \
    X(url_members_3_has, "has", 1, usp_has) \
    X(url_members_3_set, "set", 2, usp_set) \
    X(url_members_3_append, "append", 2, usp_append_method) \
    X(url_members_3_delete, "delete", 1, usp_delete) \
    X(url_members_3_sort, "sort", 0, usp_sort) \
    X(url_members_3_toString, "toString", 0, usp_to_string) \
    X(url_members_3_forEach, "forEach", 1, usp_for_each) \
    X(url_members_3_entries, "entries", 0, usp_entries) \
    X(url_members_3_keys, "keys", 0, usp_keys)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(url_members_3, MAL_URL_MEMBERS_3)
#undef MAL_URL_MEMBERS_3

#define MAL_URL_ACCESSORS_1(X) \
    X(url_accessors_1_href, "href", url_define_accessor, url_get_href, url_set_href) \
    X(url_accessors_1_protocol, "protocol", url_define_accessor, url_get_protocol, url_set_protocol) \
    X(url_accessors_1_username, "username", url_define_accessor, url_get_username, url_set_username) \
    X(url_accessors_1_password, "password", url_define_accessor, url_get_password, url_set_password) \
    X(url_accessors_1_host, "host", url_define_accessor, url_get_host, url_set_host) \
    X(url_accessors_1_hostname, "hostname", url_define_accessor, url_get_hostname, url_set_hostname) \
    X(url_accessors_1_port, "port", url_define_accessor, url_get_port, url_set_port) \
    X(url_accessors_1_pathname, "pathname", url_define_accessor, url_get_pathname, url_set_pathname) \
    X(url_accessors_1_search, "search", url_define_accessor, url_get_search, url_set_search) \
    X(url_accessors_1_hash, "hash", url_define_accessor, url_get_hash, url_set_hash) \
    X(url_accessors_1_origin, "origin", url_define_accessor, url_get_origin, nullptr) \
    X(url_accessors_1_searchParams, "searchParams", url_define_accessor, url_get_search_params, nullptr)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(url_accessors_1, MAL_URL_ACCESSORS_1)
#undef MAL_URL_ACCESSORS_1

#define MAL_URL_ACCESSORS_2(X) \
    X(url_accessors_2_size, "size", url_define_accessor, usp_get_size, nullptr)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(url_accessors_2, MAL_URL_ACCESSORS_2)
#undef MAL_URL_ACCESSORS_2

MAL_RARELY_RUN void mal_url_install(MalVm *vm, MalObject *global_this) {
    vm->url_search_params_copy = usp_copy_to_array;
    mal_node_inspect_register_web_objects();
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *obj_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);

    // URL constructor + prototype.
    MalObject *url_proto = mal_object_new(&vm->heap, obj_proto);
    MalNativeFunctionObject *url_ctor = mal_native_function_object_new_arity(
        &vm->heap, fn_proto, mal_intrinsic_ascii(vm, (const byte *) "URL"), 1, url_constructor);
    mal_native_function_object_set_constructor(url_ctor);
    vm->intrinsics[MAL_INTRINSIC_URL_CONSTRUCTOR] = mal_value_from_native_function_object(url_ctor);
    vm->intrinsics[MAL_INTRINSIC_URL_PROTOTYPE] = mal_value_from_object(url_proto);
    mal_intrinsic_define_data(vm, (MalObject *) url_ctor, (const byte *) "prototype",
        vm->intrinsics[MAL_INTRINSIC_URL_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, url_proto, (const byte *) "constructor",
        vm->intrinsics[MAL_INTRINSIC_URL_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    mal_builtin_members_define(vm, url_proto, MAL_BUILTIN_MEMBER_url_accessors_1);
    mal_builtin_members_define(vm, url_proto, MAL_BUILTIN_MEMBER_url_members_1);
    mal_builtin_members_define(vm, (MalObject *) url_ctor, MAL_BUILTIN_MEMBER_url_members_2);
    mal_intrinsic_define_data(vm, global_this, (const byte *) "URL",
        vm->intrinsics[MAL_INTRINSIC_URL_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    // Web IDL iterator prototype shared by entries(), keys(), and values().
    MalObject *usp_iterator_proto = mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_ITERATOR_PROTOTYPE] =
        mal_value_from_object(usp_iterator_proto);
    MalValue usp_iterator_next_fn = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(&vm->heap, fn_proto,
            mal_intrinsic_ascii(vm, (const byte *) "next"), 0,
            usp_iterator_next));
    MalPropertyDesc usp_iterator_next_desc = mal_intrinsic_data_desc(
        usp_iterator_next_fn, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
            MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(usp_iterator_proto,
        mal_intrinsic_string_key(vm, (const byte *) "next"),
        &usp_iterator_next_desc);
    MalPropertyDesc usp_iterator_tag_desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(
            vm, (const byte *) "URLSearchParams Iterator")),
        MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(usp_iterator_proto,
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG),
        &usp_iterator_tag_desc);

    // URLSearchParams constructor + prototype.
    MalObject *usp_proto = mal_object_new(&vm->heap, obj_proto);
    MalNativeFunctionObject *usp_ctor_obj = mal_native_function_object_new_arity(
        &vm->heap, fn_proto, mal_intrinsic_ascii(vm, (const byte *) "URLSearchParams"), 0, usp_ctor);
    mal_native_function_object_set_constructor(usp_ctor_obj);
    vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_CONSTRUCTOR] =
        mal_value_from_native_function_object(usp_ctor_obj);
    vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_PROTOTYPE] = mal_value_from_object(usp_proto);
    mal_intrinsic_define_data(vm, (MalObject *) usp_ctor_obj, (const byte *) "prototype",
        vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, usp_proto, (const byte *) "constructor",
        vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalPropertyDesc usp_tag_desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "URLSearchParams")),
        MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(usp_proto,
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG),
        &usp_tag_desc);

    mal_builtin_members_define(vm, usp_proto, MAL_BUILTIN_MEMBER_url_members_3);
    MalValue values_fn =
        mal_intrinsic_define_method_n(vm, usp_proto, (const byte *) "values", 0, usp_values);
    mal_builtin_members_define(vm, usp_proto, MAL_BUILTIN_MEMBER_url_accessors_2);

    // [Symbol.iterator] === entries.
    MalValue entries_fn;
    if (mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_PROTOTYPE],
            mal_intrinsic_string_key(vm, (const byte *) "entries"), &entries_fn)) {
        MalPropertyDesc desc =
            mal_intrinsic_data_desc(entries_fn, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(
            usp_proto, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &desc);
    }
    (void) values_fn;

    mal_intrinsic_define_data(vm, global_this, (const byte *) "URLSearchParams",
        vm->intrinsics[MAL_INTRINSIC_URL_SEARCH_PARAMS_CONSTRUCTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    // GC hooks.
    mal_gc_register_finalizer(MAL_HEAP_URL_OBJECT, url_finalize);
    mal_gc_register_tracer(MAL_HEAP_URL_OBJECT, url_trace);
    mal_gc_register_finalizer(MAL_HEAP_URL_SEARCH_PARAMS_OBJECT, usp_finalize);
    mal_gc_register_tracer(MAL_HEAP_URL_SEARCH_PARAMS_OBJECT, usp_trace);
    mal_gc_register_tracer(
        MAL_HEAP_URL_SEARCH_PARAMS_ITERATOR_OBJECT, usp_iterator_trace);
}


static bool web_url_build(MalVm *vm, MalObject *exports) {
    mal_url_install(vm, exports);
    return true;
}

MAL_WEB_GROUP_DEFINE(url, MAL_WEB_GROUP_URL, web_url_build)
