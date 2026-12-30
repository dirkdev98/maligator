#include "node_module_api.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

#include "array_object.h"
#include "ascii.h"
#include "builtin_json.h"
#include "builtin_uri.h"
#include "host/posix_fs.h"
#include "text_buffer.h"
#include "node_url.h"
#include "node_path.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "module_loader.h"
#include "mal_url.h"
#include "node_inspect.h"
#include "node_module.h"
#include "object.h"
#include "object_ops.h"
#include "value.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm_ops.h"

static const char *node_module_builtin_names[] = {
#include "generated/node_builtin_modules.inc"
};

static bool node_module_matches_builtin(MalString *string, const char *name) {
    const c16 *units = mal_string_code_units(string);
    usize length = mal_string_length(string);
    usize offset = length >= 5 && units[0] == 'n' && units[1] == 'o'
            && units[2] == 'd' && units[3] == 'e' && units[4] == ':'
        ? 5
        : 0;
    usize name_length = strlen(name);
    if (strncmp(name, "node:", 5) == 0) {
        offset = 0;
    }
    if (length != offset + name_length) return false;
    for (usize i = 0; i < name_length; i++) {
        if (units[offset + i] != (byte) name[i]) return false;
    }
    return true;
}

static MalValue node_module_is_builtin(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm;
    (void) receiver;
    (void) new_target;
    (void) callee;
    if (argc < 1 || !mal_value_is_string(args[0])) {
        return mal_value_new_boolean(false);
    }
    MalString *string = mal_value_to_string(args[0]);
    for (usize i = 0; i < countof(node_module_builtin_names); i++) {
        if (node_module_matches_builtin(string, node_module_builtin_names[i])) {
            return mal_value_new_boolean(true);
        }
    }
    return mal_value_new_boolean(false);
}

static MalValue node_module_builtin_modules(MalVm *vm) {
    MalArrayObject *array = mal_intrinsic_new_dense_array(
        vm, countof(node_module_builtin_names));
    MalValue result = mal_value_from_array_object(array);
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    for (u32 i = 0; i < countof(node_module_builtin_names); i++) {
        const char *name = node_module_builtin_names[i];
        mal_array_object_store(
            array, mal_key_index(i),
            mal_value_from_string(mal_string_new_ascii(
                &vm->heap, (const byte *) name, strlen(name))));
    }
    mal_object_set_integrity_level((MalObject *) array, true);
    mal_gc_unroot(&root);
    return result;
}

static bool node_module_has_prefix(MalString *string, const char *prefix) {
    const c16 *units = mal_string_code_units(string);
    usize length = strlen(prefix);
    if (mal_string_length(string) < length) return false;
    for (usize i = 0; i < length; i++) {
        if (units[i] != (byte) prefix[i]) return false;
    }
    return true;
}

static bool node_module_has_suffix(MalString *string, const char *suffix) {
    usize length = strlen(suffix);
    if (mal_string_length(string) < length) return false;
    const c16 *units = mal_string_code_units(string) + mal_string_length(string) - length;
    for (usize i = 0; i < length; i++) {
        if (units[i] != (byte) suffix[i]) return false;
    }
    return true;
}

// Spelled as `ALIAS_REQUEST_PREFIX` in the compiler, which marks the request of a built-in
// that an alias replaces. The program wrote only the rest.
#define NODE_MODULE_ALIAS_PREFIX "maligator:alias/"

void mal_node_module_throw(MalVm *vm, MalIntrinsic prototype, MalString *message, const char *code) {
    if (strcmp(code, "MODULE_NOT_FOUND") == 0 || strcmp(code, "ERR_DLOPEN_FAILED") == 0)
        mal_node_throw_plain_code_string(vm, prototype, message, code);
    else
        mal_node_throw_code_string(vm, prototype, message, code);
}

void mal_node_module_throw_not_found(MalVm *vm, MalString *id, const char *code) {
    char *text = nullptr;
    usize length = 0;
    if (mal_string_to_utf8_c_string(id, &text, &length) != MAL_UTF8_C_STRING_OK) text = nullptr;
    const char *request = text == nullptr ? "" : text;
    if (node_module_has_prefix(id, NODE_MODULE_ALIAS_PREFIX) && text != nullptr)
        request += strlen(NODE_MODULE_ALIAS_PREFIX);
    char message[512];
    snprintf(message, sizeof message, "Cannot find module '%s'", request);
    free(text);
    mal_node_module_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        mal_string_from_utf8(&vm->heap, message, strlen(message)), code);
}

void mal_node_module_throw_addon(MalVm *vm, MalValue path) {
    char *text = nullptr;
    usize length = 0;
    if (mal_string_to_utf8_c_string(mal_value_to_string(path), &text, &length) != MAL_UTF8_C_STRING_OK) text = nullptr;
    char message[PATH_MAX + 160];
    snprintf(message, sizeof message, "Cannot load the native addon '%s': a compiled program has no "
        "Node-API. Call native code through maligator:ffi instead.", text == nullptr ? "" : text);
    free(text);
    mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_DLOPEN_FAILED");
}

static MalValue require_field(MalVm *vm, MalValue object, const char *name);
static char *require_path_text(MalVm *vm, MalValue path);
static bool require_is_builtin(MalString *id);

bool mal_node_module_throw_unknown_builtin(MalVm *vm, MalString *id) {
    if (!node_module_has_prefix(id, "node:") || require_is_builtin(id)) return false;
    char *name = require_path_text(vm, mal_value_from_string(id));
    char message[PATH_MAX];
    snprintf(message, sizeof message, "No such built-in module: %s", name == nullptr ? "" : name);
    free(name);
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_UNKNOWN_BUILTIN_MODULE");
    return true;
}

static void module_throw_missing_require(MalVm *vm, MalString *id, MalValue parent, const char *reason) {
    // Aliased requests preserve their written name and the build's existing error contract.
    if (node_module_has_prefix(id, NODE_MODULE_ALIAS_PREFIX)) {
        mal_node_module_throw_not_found(vm, id, "MODULE_NOT_FOUND");
        return;
    }
    MalValue roots[] = {parent, mal_value_new_undefined(), mal_value_from_string(id)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    MalArrayObject *stack = mal_value_to_array_object(roots[1]);
    MalTextBuffer message = {.heap = &vm->heap};
    mal_text_buffer_append_ascii(&message, "Cannot find module '");
    mal_text_buffer_append_string(&message, id);
    mal_text_buffer_append_ascii(&message, "'");
    mal_text_buffer_append_ascii(&message, reason);
    while (mal_value_is_object(roots[0])) {
        MalValue filename = require_field(vm, roots[0], "filename");
        if (!mal_value_is_string(filename)) break;
        bool seen = false;
        for (u32 at = 0; at < stack->length; at++) {
            if (mal_string_equals(mal_value_to_string(stack->elements[at]), mal_value_to_string(filename))) {
                seen = true;
                break;
            }
        }
        if (seen) break;
        if (stack->length == 0) mal_text_buffer_append_ascii(&message, "\nRequire stack:");
        mal_array_object_store(stack, mal_key_index(stack->length), filename);
        mal_text_buffer_append_ascii(&message, "\n- ");
        mal_text_buffer_append_string(&message, mal_value_to_string(filename));
        roots[0] = require_field(vm, roots[0], "parent");
    }
    mal_node_module_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        mal_text_buffer_finish(&vm->heap, &message), "MODULE_NOT_FOUND");
    if (vm->completion.kind == MAL_COMPLETION_THROW && mal_value_is_object(vm->completion.value)) {
        mal_intrinsic_define_data(vm, mal_value_to_object(vm->completion.value), "requireStack", roots[1],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_gc_unroot(&root);
}

// Each created require owns a synthetic parent and the compiler attaches its static edges.
enum { REQUIRE_TABLE, REQUIRE_RESOLVER, REQUIRE_PARENT, REQUIRE_SLOT_COUNT };

static bool node_module_table_lookup(MalValue require, i32 slot, MalValue id, MalValue *out) {
    MalValue table = mal_native_function_object_get_slot(mal_value_to_native_function_object(require), slot);
    if (!mal_value_is_object(table)) return false;
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(table), mal_key_from_value(id));
    if (!found.present) return false;
    *out = found.desc.value;
    return true;
}

// Static edges arrive through the compiler-attached table: CommonJS modules by registry
// id, ES modules as a one-element array holding their evaluation thunk, built-ins as
// their exports, and built-ins that the program has an alias for as their name. Native
// builtins use the shared lazy loader after that table.
static MalValue node_module_require(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue id = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(id)) {
        mal_node_throw_invalid_arg_type(vm, "id", "of type string", id);
        return mal_value_new_undefined();
    }
    MalString *string = mal_value_to_string(id);
    if (mal_string_length(string) == 0) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The argument 'id' must be a non-empty string. Received ''", "ERR_INVALID_ARG_VALUE");
        return mal_value_new_undefined();
    }
    MalValue target;
    if (node_module_table_lookup(callee, REQUIRE_TABLE, id, &target)) {
        if (mal_value_is_string(target)) return mal_node_module_get_builtin(vm, mal_value_to_string(target));
        if (mal_ops_is_number(target)) return mal_vm_cjs_require(vm, (i32) mal_ops_number_as_f64(target));
        if (!mal_value_is_array_object(target)) return target;
        MalValue evaluate = mal_value_new_undefined();
        mal_array_object_dense_get(mal_value_to_array_object(target), 0, &evaluate);
        MalValue parent = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), REQUIRE_PARENT);
        MalCompletion completion = mal_vm_call_value(vm, evaluate, parent, nullptr, 0);
        return completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : completion.value;
    }
    MalValue module = mal_node_module_get_builtin(vm, string);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_undefined(module)) return module;
#if MAL_REALMS
    if (vm->module_loader != nullptr) {
        MalValue parent = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), REQUIRE_PARENT);
        MalPropertyLookup from = mal_object_get_own(
            mal_value_to_object(parent), mal_intrinsic_string_key(vm, "filename"));
        return vm->module_loader->require(vm, id, from.present ? from.desc.value : MAL_VALUE_UNDEFINED, parent);
    }
#endif
    MalValue resolve = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), REQUIRE_RESOLVER);
    mal_node_module_require_miss(vm, id, resolve,
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), REQUIRE_PARENT));
    return mal_value_new_undefined();
}

enum { RESOLVE_DIRECTORY, RESOLVE_FILENAMES, RESOLVE_PARENT, RESOLVE_FROM, RESOLVE_SLOT_COUNT };

static MalValue node_module_require_resolve(
    MalVm *, MalValue, const MalValue *, i32, MalValue, MalValue);
static MalValue node_module_require_resolve_paths(
    MalVm *, MalValue, const MalValue *, i32, MalValue, MalValue);

MalValue mal_node_module_add_require_resolve(
    MalVm *vm, MalValue require, MalValue directory, MalValue filenames, MalValue parent, MalValue from) {
    MalValue roots[] = {require, directory, filenames, parent, from, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    roots[5] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, prototype, mal_intrinsic_ascii(vm, "resolve"), 1,
        node_module_require_resolve, &roots[1], RESOLVE_SLOT_COUNT));
    roots[6] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, prototype, mal_intrinsic_ascii(vm, "paths"), 1,
        node_module_require_resolve_paths, &roots[1], 1));
    MalPropertyFlags visible = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[5]), "paths", roots[6], visible);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), "resolve", roots[5], visible);
#if MAL_REALMS
    if (vm->module_loader != nullptr)
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), "cache",
            mal_module_loader_value(vm, MAL_MODULE_LOADER_CACHE), visible);
#endif
    mal_gc_unroot(&root);
    return roots[5];
}

// The table and the scope name files relative to the module's URL.
enum { META_RESOLVE_URL, META_RESOLVE_FILENAME, META_RESOLVE_TABLE, META_RESOLVE_SCOPE,
    META_RESOLVE_PATTERNS, META_RESOLVE_SLOT_COUNT };

static MalValue node_module_url_href(MalVm *vm, void *url) {
    i32 length = mal_url_href(url, nullptr, 0);
    u8 *bytes = malloc(length > 0 ? (usize) length : 1);
    if (bytes == nullptr) {
        mal_url_free(url);
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "out of memory");
        return mal_value_new_undefined();
    }
    mal_url_href(url, bytes, length);
    mal_url_free(url);
    MalValue href = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) bytes, (usize) length));
    free(bytes);
    return href;
}

/** The URL of a file that the compiler resolved for this module. */
static MalValue node_module_file_url(MalVm *vm, MalValue callee, MalValue file) {
    MalString *reference = mal_value_to_string(file);
    MalString *base = mal_value_to_string(mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), META_RESOLVE_URL));
    void *url = mal_url_parse(mal_string_code_units(reference), mal_string_length(reference),
        mal_string_code_units(base), mal_string_length(base), true);
    if (url == nullptr) abort();
    return node_module_url_href(vm, url);
}

static void node_module_throw_unresolved(MalVm *vm, MalString *specifier, MalValue callee, bool computed) {
    MalNativeFunctionObject *resolve = mal_value_to_native_function_object(callee);
    MalValue filename = mal_native_function_object_get_slot(resolve, META_RESOLVE_FILENAME);
    char *text = nullptr;
    char *from = nullptr;
    usize length = 0;
    if (mal_string_to_utf8_c_string(specifier, &text, &length) != MAL_UTF8_C_STRING_OK) text = nullptr;
    if (!mal_value_is_string(filename)
        || mal_string_to_utf8_c_string(mal_value_to_string(filename), &from, &length) != MAL_UTF8_C_STRING_OK) {
        from = nullptr;
    }
    const char *name = text == nullptr ? "" : text;
    char message[1024];
    if (name[0] == '#') {
        char *scope = nullptr;
        MalValue manifest = mal_native_function_object_get_slot(resolve, META_RESOLVE_SCOPE);
        if (mal_value_is_string(manifest)) {
            mal_node_module_url_to_path_bytes(vm, mal_value_to_string(manifest),
                mal_value_to_string(mal_native_function_object_get_slot(resolve, META_RESOLVE_URL)),
                &scope, &length);
        }
        const char *code = "ERR_PACKAGE_IMPORT_NOT_DEFINED";
        if (strcmp(name, "#") == 0 || name[strlen(name) - 1] == '/') {
            code = "ERR_INVALID_MODULE_SPECIFIER";
            snprintf(message, sizeof message, "Invalid module \"%s\" is not a valid internal imports specifier name imported from %s", name, from == nullptr ? "" : from);
        } else {
            snprintf(message, sizeof message, "Package import specifier \"%s\" is not defined%s%s imported from %s", name,
                scope == nullptr ? "" : " in package ", scope == nullptr ? "" : scope, from == nullptr ? "" : from);
        }
        free(text);
        free(from);
        free(scope);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, code);
        return;
    }
    // Node names the package, not the subpath: `@scope/name` or the first segment.
    const char *slash = strchr(name, '/');
    if (name[0] == '@' && slash != nullptr) slash = strchr(slash + 1, '/');
    i32 package_length = slash == nullptr ? (i32) strlen(name) : (i32) (slash - name);
    snprintf(message, sizeof message, "Cannot find package '%.*s' imported from %s%s", package_length, name,
        from == nullptr ? "" : from, computed ? ": this ahead-of-time image only resolves bare specifiers imported or resolved literally by this module" : "");
    free(text);
    free(from);
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_MODULE_NOT_FOUND");
}

// A wildcard capture stays within the package after URL parsing and percent decoding.
static bool node_module_valid_capture(MalVm *vm, MalString *specifier, usize start, usize length) {
    MalString *capture = mal_string_new_slice(&vm->heap, specifier, start, length);
    MalValue decoded = mal_builtin_uri_decode_known(vm, capture, false);
    if (!mal_value_is_string(decoded)) return false;
    MalString *text = mal_value_to_string(decoded);
    const c16 *units = mal_string_code_units(text);
    usize input_length = mal_string_length(text);
    usize segment = 0;
    for (usize i = 0; i <= input_length; i++) {
        if (i < input_length && units[i] != '/' && units[i] != '\\') continue;
        usize n = i - segment;
        if ((n == 1 && units[segment] == '.') ||
            (n == 2 && units[segment] == '.' && units[segment + 1] == '.') ||
            (n == 12 && mal_ascii_units_equal_ci(units + segment, n, "node_modules"))) return false;
        segment = i + 1;
    }
    return true;
}

static MalValue node_module_import_pattern(MalVm *vm, MalValue callee, MalString *specifier) {
    MalNativeFunctionObject *resolve = mal_value_to_native_function_object(callee);
    MalValue rules = mal_native_function_object_get_slot(resolve, META_RESOLVE_PATTERNS);
    if (!mal_value_is_array_object(rules)) return mal_value_new_undefined();
    MalArrayObject *patterns = mal_value_to_array_object(rules);
    usize input_length = mal_string_length(specifier);
    for (u32 i = 0; i + 1 < mal_array_object_length(patterns); i += 2) {
        MalValue key, replacement;
        if (!mal_array_object_dense_get(patterns, i, &key) || !mal_value_is_string(key)) continue;
        MalString *pattern = mal_value_to_string(key);
        usize length = mal_string_length(pattern);
        if (input_length < length) continue;
        const c16 *units = mal_string_code_units(pattern);
        usize star = 0;
        while (star < length && units[star] != '*') star++;
        if (star == length) continue;
        usize tail = length - star - 1;
        const c16 *input = mal_string_code_units(specifier);
        if (memcmp(input, units, star * sizeof(c16)) != 0 ||
            memcmp(input + input_length - tail, units + star + 1, tail * sizeof(c16)) != 0) continue;
        if (!mal_array_object_dense_get(patterns, i + 1, &replacement) || !mal_value_is_string(replacement)) break;
        usize capture_length = input_length - star - tail;
        if (!node_module_valid_capture(vm, specifier, star, capture_length)) {
            if (vm->completion.kind != MAL_COMPLETION_THROW) mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Invalid package import subpath", "ERR_INVALID_MODULE_SPECIFIER");
            return mal_value_new_undefined();
        }
        MalString *target = mal_value_to_string(replacement);
        MalTextBuffer expanded = {.heap = &vm->heap};
        for (usize j = 0; j < mal_string_length(target); j++) {
            c16 unit = mal_string_code_unit_at(target, j);
            if (unit == '*') mal_text_buffer_append_range(&expanded, specifier, star, capture_length);
            else mal_text_buffer_push(&expanded, unit);
        }
        if (expanded.status != MAL_TEXT_BUFFER_OK) {
            mal_text_buffer_dispose(&expanded);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        return mal_value_from_string(mal_text_buffer_finish(&vm->heap, &expanded));
    }
    return mal_value_new_undefined();
}

static MalValue node_module_resolve_specifier(MalVm *vm, MalValue callee, MalValue *id) {
    MalString *specifier = mal_value_to_string(*id);
    MalNativeFunctionObject *resolve = mal_value_to_native_function_object(callee);
    MalValue base = mal_native_function_object_get_slot(resolve, META_RESOLVE_URL);
    MalValue resolved;
    bool known = node_module_table_lookup(callee, META_RESOLVE_TABLE, mal_value_from_string(specifier), &resolved);
#if MAL_REALMS
    if (vm->module_loader != nullptr)
        return known && mal_value_is_string(resolved) ? node_module_file_url(vm, callee, resolved)
            : vm->module_loader->resolve_url(vm, *id, mal_native_function_object_get_slot(resolve, META_RESOLVE_FILENAME));
#endif
    if (node_module_has_prefix(specifier, "#")) {
        if (known && mal_value_is_string(resolved)) return node_module_file_url(vm, callee, resolved);
        if (known) {
            node_module_throw_unresolved(vm, specifier, callee, false);
            return mal_value_new_undefined();
        }
        usize length = mal_string_length(specifier);
        MalValue target = mal_string_code_unit_at(specifier, length - 1) == '/' ? mal_value_new_undefined() :
            node_module_import_pattern(vm, callee, specifier);
        if (!mal_value_is_string(target) && vm->completion.kind != MAL_COMPLETION_THROW)
            node_module_throw_unresolved(vm, specifier, callee, false);
        if (!mal_value_is_string(target)) return mal_value_new_undefined();
        *id = target;
        specifier = mal_value_to_string(target);
        if (!node_module_has_prefix(specifier, "./") &&
            node_module_table_lookup(callee, META_RESOLVE_TABLE, target, &resolved) && mal_value_is_string(resolved))
            return node_module_file_url(vm, callee, resolved);
        base = node_module_file_url(vm, callee, mal_native_function_object_get_slot(resolve, META_RESOLVE_SCOPE));
        specifier = mal_value_to_string(*id);
    }
    if (node_module_has_prefix(specifier, "node:")) return mal_value_from_string(specifier);
    for (usize i = 0; i < countof(node_module_builtin_names); i++) {
        if (!node_module_matches_builtin(specifier, node_module_builtin_names[i])) continue;
        usize length = mal_string_length(specifier);
        c16 *units = malloc((length + 5) * sizeof(c16));
        if (units == nullptr) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "out of memory");
            return mal_value_new_undefined();
        }
        for (usize j = 0; j < 5; j++) units[j] = (c16) "node:"[j];
        memcpy(units + 5, mal_string_code_units(specifier), length * sizeof(c16));
        MalString *id = mal_string_new_copy(&vm->heap, units, length + 5);
        free(units);
        return mal_value_from_string(id);
    }
    if (known && mal_value_is_string(resolved)) return node_module_file_url(vm, callee, resolved);
    const c16 *units = mal_string_code_units(specifier);
    usize length = mal_string_length(specifier);
    bool relative = node_module_has_prefix(specifier, "/") || node_module_has_prefix(specifier, "./")
        || node_module_has_prefix(specifier, "../") || (length == 1 && units[0] == '.')
        || (length == 2 && units[0] == '.' && units[1] == '.');
    void *url = nullptr;
    if (relative) {
        if (mal_value_is_string(base)) {
            MalString *base_string = mal_value_to_string(base);
            url = mal_url_parse(units, length, mal_string_code_units(base_string), mal_string_length(base_string),
                true);
        }
    } else {
        url = mal_url_parse(units, length, nullptr, 0, false);
    }
    if (url != nullptr) {
        if (mal_node_realpath_file_url(vm, url)) return node_module_url_href(vm, url);
        mal_url_free(url);
        return mal_value_new_undefined();
    }
    node_module_throw_unresolved(vm, specifier, callee, !known);
    return mal_value_new_undefined();
}

static MalValue node_module_import_meta_resolve(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalString *specifier;
    if (!mal_vm_to_string(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &specifier)) return mal_value_new_undefined();
    MalValue id = mal_value_from_string(specifier);
    MalRootSpan root;
    mal_gc_root(&root, &id, 1);
    MalValue result = node_module_resolve_specifier(vm, callee, &id);
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_module_create_import_meta_resolve(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue slots[META_RESOLVE_SLOT_COUNT];
    for (i32 i = 0; i < META_RESOLVE_SLOT_COUNT; i++) slots[i] = i < argc ? args[i] : mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    MalValue resolve = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "resolve"), 2, node_module_import_meta_resolve, slots, countof(slots)));
    mal_gc_unroot(&root);
    return resolve;
}

void mal_host_install_import_meta(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;
    vm->intrinsics[MAL_INTRINSIC_CREATE_IMPORT_META_RESOLVE] = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, ""), META_RESOLVE_SLOT_COUNT, node_module_create_import_meta_resolve));
}

static MalValue node_module_create_require(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue filename = argc > 0 ? args[0] : mal_value_new_undefined();
    char *path = nullptr;
    usize length = 0;
    bool valid = false;
    if (mal_value_is_url_object(filename)) {
        valid = mal_node_file_url_to_path_bytes(vm, filename, true, &path, &length);
    } else if (mal_value_is_string(filename)) {
        MalString *text = mal_value_to_string(filename);
        if (node_module_has_prefix(text, "/"))
            valid = mal_string_to_utf8_c_string(text, &path, &length) == MAL_UTF8_C_STRING_OK;
        else
            valid = mal_node_file_url_string_to_path_bytes(vm, text, &path, &length);
    }
    if (!valid) {
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The argument 'filename' must be a file URL object, file URL string, or absolute path",
                "ERR_INVALID_ARG_VALUE");
        return mal_value_new_undefined();
    }
    usize slash = length;
    while (slash > 0 && path[slash - 1] != '/') slash--;
    if (slash == length) {
        const char noop[] = "noop.js";
        char *expanded = realloc(path, length + sizeof noop);
        if (expanded == nullptr) {
            free(path);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        path = expanded;
        memcpy(path + length, noop, sizeof noop);
        length += sizeof noop - 1;
    }

    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue prototype = mal_vm_function_prototype(vm, vm->intrinsics[MAL_INTRINSIC_NODE_MODULE_API_MODULE]);
    MalObject *parent = mal_object_new(&vm->heap, mal_value_to_object(prototype));
    roots[2] = mal_value_from_object(parent);
    MalPropertyFlags visible = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    MalValue id = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) path, length));
    roots[3] = id;
    mal_intrinsic_define_data(vm, parent, "id", id, visible);
    mal_intrinsic_define_data(vm, parent, "filename", id, visible);
    MalValue directory = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) path,
        slash > 1 ? slash - 1 : slash));
    free(path);
    roots[1] = directory;
    mal_intrinsic_define_data(vm, parent, "path", roots[1], visible);
    mal_intrinsic_define_data(vm, parent, "loaded", MAL_VALUE_FALSE, visible);
    mal_intrinsic_define_data(vm, parent, "exports", mal_value_from_object(mal_intrinsic_new_object(vm)), visible);
    mal_intrinsic_define_data(vm, parent, "children", mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0)), visible);

    MalValue slots[REQUIRE_SLOT_COUNT] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, roots[2]};
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    roots[0] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "require"), 1,
        node_module_require, slots, countof(slots)));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), "main",
        vm->intrinsics[MAL_INTRINSIC_CJS_MAIN_MODULE], visible);
    MalValue resolve = mal_node_module_add_require_resolve(
        vm, roots[0], roots[1], MAL_VALUE_UNDEFINED, roots[2], roots[3]);
    mal_native_function_object_set_slot(mal_value_to_native_function_object(roots[0]), REQUIRE_RESOLVER, resolve);
    MalValue require = roots[0];
    mal_gc_unroot(&root);
    return require;
}

// (require, table, filenames): emitted after `createRequire(import.meta.url)`.
static MalValue node_module_attach_require_table(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm;
    (void) receiver;
    (void) new_target;
    (void) callee;
    if (argc < 3 || !mal_value_is_native_function_object(args[0])) return mal_value_new_undefined();
    MalNativeFunctionObject *require = mal_value_to_native_function_object(args[0]);
    if (require->callback != node_module_require) return mal_value_new_undefined();
    // A method named createRequire can return a loader that was made elsewhere.
    if (!mal_value_is_undefined(mal_native_function_object_get_slot(require, REQUIRE_TABLE))) {
        return mal_value_new_undefined();
    }
    mal_native_function_object_set_slot(require, REQUIRE_TABLE, args[1]);
    MalValue resolve = mal_native_function_object_get_slot(require, REQUIRE_RESOLVER);
    mal_native_function_object_set_slot(mal_value_to_native_function_object(resolve), RESOLVE_FILENAMES, args[2]);
    return mal_value_new_undefined();
}

#define MODULE_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

static MalValue module_utf8(MalVm *vm, const char *text) {
    MalString *string = mal_string_from_utf8(&vm->heap, (const byte *) text, strlen(text));
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

static char *module_c_string(MalVm *vm, MalValue value) {
    usize length = 0;
    byte *utf8 = mal_string_to_utf8(mal_value_to_string(value), &length);
    char *text = utf8 == nullptr ? nullptr : realloc(utf8, length + 1);
    if (text == nullptr) {
        free(utf8);
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    text[length] = '\0';
    return text;
}

static MalValue module_null_record(MalVm *vm, const char *const *names, const MalValue *values, usize count) {
    MalValue record = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    MalRootSpan root;
    mal_gc_root(&root, &record, 1);
    for (usize i = 0; i < count; i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(record), (const byte *) names[i], values[i], MODULE_VISIBLE);
    }
    mal_gc_unroot(&root);
    return record;
}

/* Programs are compiled ahead of time, so there is never a code cache to enable. */
static MalValue module_enable_compile_cache(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    const char *names[] = {"status", "message"};
    MalValue values[] = {mal_value_from_i32(3),
        module_utf8(vm, "Disabled for ahead-of-time compiled programs")};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    MalValue result = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan result_root;
    mal_gc_root(&result_root, &result, 1);
    for (usize i = 0; i < countof(names); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(result), (const byte *) names[i], values[i], MODULE_VISIBLE);
    }
    mal_gc_unroot(&result_root);
    mal_gc_unroot(&root);
    return result;
}

static MalValue module_noop(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm, (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    return mal_value_new_undefined();
}

static MalValue module_deregister(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm, (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    return mal_value_new_undefined();
}

/* The module graph is fixed at compile time, so runtime hooks have nothing left to resolve. */
static MalValue module_register_hooks(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue hooks = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(hooks)) {
        mal_node_throw_invalid_arg_type(vm, "hooks", "of type object", hooks);
        return mal_value_new_undefined();
    }
    MalValue result = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(result), (const byte *) "deregister", 0, module_deregister);
    mal_gc_unroot(&root);
    return result;
}

static MalValue module_get_source_maps_support(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    const char *names[] = {"enabled", "nodeModules", "generatedCode"};
    MalValue values[] = {mal_value_new_boolean(false), mal_value_new_boolean(false), mal_value_new_boolean(false)};
    return module_null_record(vm, names, values, countof(values));
}

static MalValue module_set_source_maps_support(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue enabled = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_boolean(enabled)) mal_node_throw_invalid_arg_type(vm, "enabled", "of type boolean", enabled);
    return mal_value_new_undefined();
}

/* Module._nodeModulePaths: every ancestor's node_modules, skipping node_modules segments. */
static MalValue module_node_module_paths(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue from = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(from)) {
        mal_node_throw_invalid_arg_type(vm, "from", "of type string", from);
        return mal_value_new_undefined();
    }
    MalValue absolute = mal_node_path_resolve_path(vm, from);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    char *path = module_c_string(vm, absolute);
    if (path == nullptr) return MAL_VALUE_UNDEFINED;
    char resolved[PATH_MAX];
    int written = snprintf(resolved, sizeof resolved, "%s", path);
    free(path);
    if (written < 0 || written >= PATH_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Module lookup path is too long");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue result = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    u32 index = 0;
    usize length = strlen(resolved);
    while (length > 1 && resolved[length - 1] == '/') resolved[--length] = '\0';
    for (;;) {
        char *slash = strrchr(resolved, '/');
        const char *segment = slash == nullptr ? resolved : slash + 1;
        if (strcmp(segment, "node_modules") != 0) {
            char entry[PATH_MAX + 16];
            snprintf(entry, sizeof entry, "%s/node_modules", strcmp(resolved, "/") == 0 ? "" : resolved);
            mal_array_object_store(mal_value_to_array_object(result), mal_key_index(index++), module_utf8(vm, entry));
        }
        if (slash == nullptr || slash == resolved) break;
        *slash = '\0';
    }
    if (strcmp(resolved, "/") != 0) {
        mal_array_object_store(mal_value_to_array_object(result), mal_key_index(index), module_utf8(vm, "/node_modules"));
    }
    mal_gc_unroot(&root);
    return result;
}

MalValue mal_node_module_paths(MalVm *vm, MalValue directory) {
    return module_node_module_paths(vm, MAL_VALUE_UNDEFINED, &directory, 1, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
}

static bool module_exists(const char *path) {
    struct stat info;
    return stat(path, &info) == 0;
}

static void module_dirname(char *path) {
    char *slash = strrchr(path, '/');
    if (slash == nullptr) path[0] = '\0';
    else if (slash == path) path[1] = '\0';
    else *slash = '\0';
}

/* Turns a file: URL or path into a path; false for any other URL scheme. */
static bool module_path_from(const char *text, char *out, usize capacity) {
    if (strncmp(text, "file://", 7) == 0) {
        const char *path = text + 7;
        usize written = 0;
        for (const char *c = path; *c != '\0' && written + 1 < capacity; c++) {
            if (*c == '%' && c[1] != '\0' && c[2] != '\0') {
                char hex[3] = {c[1], c[2], '\0'};
                out[written++] = (char) strtol(hex, nullptr, 16);
                c += 2;
            } else {
                out[written++] = *c;
            }
        }
        out[written] = '\0';
        return true;
    }
    if (strstr(text, "://") != nullptr || strncmp(text, "data:", 5) == 0) return false;
    snprintf(out, capacity, "%s", text);
    return true;
}

/* module.findPackageJSON(specifier[, base]) for paths, file: URLs and bare package names. */
static MalValue module_find_package_json(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue specifier = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue base = argc > 1 ? args[1] : mal_value_new_undefined();
    if (mal_value_is_object(specifier)) {
        MalValue href;
        if (!mal_vm_get_property(vm, specifier, mal_intrinsic_string_key(vm, (const byte *) "href"), &href)) {
            return mal_value_new_undefined();
        }
        specifier = href;
    }
    if (!mal_value_is_string(specifier)) {
        // Node coerces the specifier into a URL against a data: base, which fails.
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid URL", "ERR_INVALID_URL");
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(base) && !mal_value_is_string(base)) {
        mal_node_throw_invalid_arg_type(vm, "base", "of type string or an instance of URL", base);
        return mal_value_new_undefined();
    }
    char *text = module_c_string(vm, specifier);
    char *base_text = mal_value_is_string(base) ? module_c_string(vm, base) : nullptr;
    if (text == nullptr || (mal_value_is_string(base) && base_text == nullptr)) {
        free(text);
        free(base_text);
        return mal_value_new_undefined();
    }
    char base_path[PATH_MAX] = "";
    bool have_base = base_text != nullptr && module_path_from(base_text, base_path, sizeof base_path);
    if (have_base && base_path[0] != '\0' && base_path[strlen(base_path) - 1] != '/') module_dirname(base_path);
    char target[PATH_MAX * 2];
    bool relative = text[0] == '.' && (text[1] == '\0' || text[1] == '/' || (text[1] == '.' && (text[2] == '\0' || text[2] == '/')));
    bool bare = !relative && text[0] != '/' && strncmp(text, "file:", 5) != 0;
    MalValue result = mal_value_new_undefined();
    if (bare) {
        char package[PATH_MAX] = "";
        // A scoped name keeps its first two segments; deeper subpaths share the package root.
        const char *end = strchr(text[0] == '@' && strchr(text, '/') != nullptr ? strchr(text, '/') + 1 : text, '/');
        snprintf(package, sizeof package, "%.*s", end == nullptr ? (int) strlen(text) : (int) (end - text), text);
        char directory[PATH_MAX];
        snprintf(directory, sizeof directory, "%s", have_base ? base_path : ".");
        for (;;) {
            snprintf(target, sizeof target, "%s/node_modules/%s/package.json",
                strcmp(directory, "/") == 0 ? "" : directory, package);
            if (module_exists(target)) {
                result = module_utf8(vm, target);
                break;
            }
            if (strcmp(directory, "/") == 0 || directory[0] == '\0' || strcmp(directory, ".") == 0) break;
            module_dirname(directory);
        }
        if (mal_value_is_undefined(result)) {
            char message[PATH_MAX * 2 + 64];
            snprintf(message, sizeof message, "Cannot find package '%s' imported from %s", package,
                base_text != nullptr ? base_text : "undefined");
            mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_MODULE_NOT_FOUND");
        }
    } else {
        char path[PATH_MAX];
        if (!module_path_from(text, path, sizeof path)) path[0] = '\0';
        if (relative) snprintf(target, sizeof target, "%s/%s", base_path, path);
        else snprintf(target, sizeof target, "%s", path);
        char resolved[PATH_MAX];
        if ((relative && !have_base) || realpath(target, resolved) == nullptr) {
            char message[PATH_MAX * 3 + 64];
            snprintf(message, sizeof message, "Cannot find module '%s' imported from %s", target,
                base_text != nullptr ? base_text : "undefined");
            mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_MODULE_NOT_FOUND");
        } else {
            module_dirname(resolved);
            for (;;) {
                snprintf(target, sizeof target, "%s/package.json", strcmp(resolved, "/") == 0 ? "" : resolved);
                if (module_exists(target)) {
                    result = module_utf8(vm, target);
                    break;
                }
                if (strcmp(resolved, "/") == 0 || resolved[0] == '\0') break;
                module_dirname(resolved);
            }
        }
    }
    free(text);
    free(base_text);
    return result;
}

/* Node's globalPaths: $HOME/.node_modules, $HOME/.node_libraries and <prefix>/lib/node. */
MalValue mal_node_module_global_paths(MalVm *vm) {
    MalValue result = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    u32 index = 0;
    const char *node_path = getenv("NODE_PATH");
    while (node_path != nullptr && node_path[0] != '\0') {
        const char *end = strchr(node_path, ':');
        usize length = end == nullptr ? strlen(node_path) : (usize) (end - node_path);
        if (length > 0) {
            MalString *entry = mal_string_from_utf8(&vm->heap, (const byte *) node_path, length);
            if (entry == nullptr) {
                mal_vm_throw_allocation_error(vm);
                break;
            }
            mal_array_object_store(mal_value_to_array_object(result), mal_key_index(index++), mal_value_from_string(entry));
        }
        node_path = end == nullptr ? nullptr : end + 1;
    }
    const char *home = getenv("HOME");
    char entry[PATH_MAX + 32];
    if (home != nullptr && home[0] != '\0') {
        snprintf(entry, sizeof entry, "%s/.node_modules", home);
        mal_array_object_store(mal_value_to_array_object(result), mal_key_index(index++), module_utf8(vm, entry));
        snprintf(entry, sizeof entry, "%s/.node_libraries", home);
        mal_array_object_store(mal_value_to_array_object(result), mal_key_index(index++), module_utf8(vm, entry));
    }
    const char *prefix = getenv("NODE_PREFIX");
    snprintf(entry, sizeof entry, "%s/lib/node", prefix != nullptr ? prefix : "/usr/local");
    mal_array_object_store(mal_value_to_array_object(result), mal_key_index(index), module_utf8(vm, entry));
    mal_gc_unroot(&root);
    return result;
}

static bool require_is_builtin(MalString *id) {
    for (usize i = 0; i < countof(node_module_builtin_names); i++) {
        if (node_module_matches_builtin(id, node_module_builtin_names[i])) return true;
    }
    // Node can resolve these names even though the runtime has no exports for them.
    const char *names[] = {
        "_http_agent", "_http_client", "_http_common", "_http_incoming", "_http_outgoing",
        "_http_server", "_tls_common", "_tls_wrap", "inspector/promises", "repl", "trace_events",
        "wasi", "node:ffi", "node:sea", "node:test/reporters",
    };
    for (usize i = 0; i < countof(names); i++) {
        if (node_module_matches_builtin(id, names[i])) return true;
    }
    return false;
}

static bool require_is_relative(const char *id) {
    return strcmp(id, ".") == 0 || strcmp(id, "..") == 0 ||
        strncmp(id, "./", 2) == 0 || strncmp(id, "../", 3) == 0;
}

static char *require_path_text(MalVm *vm, MalValue value) {
    char *text = nullptr;
    usize length;
    if (mal_string_to_utf8_c_string(mal_value_to_string(value), &text, &length)
        == MAL_UTF8_C_STRING_ALLOCATION_FAILED) mal_vm_throw_allocation_error(vm);
    return text;
}

static MalValue require_lookup_paths(MalVm *vm, MalValue directory, bool relative, bool globals) {
    MalValue roots[] = {directory, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (relative) {
        roots[1] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
        if (mal_value_is_string(directory))
            mal_array_object_store(mal_value_to_array_object(roots[1]), mal_key_index(0), directory);
    } else {
        roots[1] = module_node_module_paths(vm, MAL_VALUE_UNDEFINED, roots, 1,
            MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
        if (globals && vm->completion.kind != MAL_COMPLETION_THROW) {
            roots[2] = mal_node_module_global_paths(vm);
            MalArrayObject *paths = mal_value_to_array_object(roots[1]);
            MalArrayObject *extra = mal_value_to_array_object(roots[2]);
            for (u32 i = 0, at = paths->length; i < extra->length; i++, at++) {
                MalValue entry;
                if (mal_array_object_dense_get(extra, i, &entry))
                    mal_array_object_store(paths, mal_key_index(at), entry);
            }
        }
    }
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue node_module_require_resolve_paths(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue id = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    if (!mal_value_is_string(id)) {
        mal_node_throw_invalid_arg_type(vm, "request", "of type string", id);
        return MAL_VALUE_UNDEFINED;
    }
    if (require_is_builtin(mal_value_to_string(id))) return MAL_VALUE_NULL;
    char *text = require_path_text(vm, id);
    bool relative = text != nullptr && require_is_relative(text);
    free(text);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    MalValue directory = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), RESOLVE_DIRECTORY);
    return require_lookup_paths(vm, directory, relative, true);
}

static bool require_join(char *out, const char *directory, const char *name) {
    int length = snprintf(out, PATH_MAX, "%s%s%s", directory,
        strcmp(directory, "/") == 0 || directory[0] == '\0' ? "" : "/", name);
    return length >= 0 && length < PATH_MAX;
}

static bool require_file(const char *path, char *out) {
    struct stat status;
    return stat(path, &status) == 0 && S_ISREG(status.st_mode) && realpath(path, out) != nullptr;
}

static bool require_extensions(const char *path, char *out) {
    const char *suffixes[] = {".js", ".json", ".node"};
    for (usize i = 0; i < countof(suffixes); i++) {
        char candidate[PATH_MAX];
        int length = snprintf(candidate, sizeof candidate, "%s%s", path, suffixes[i]);
        if (length >= 0 && length < PATH_MAX && require_file(candidate, out)) return true;
    }
    return false;
}

static void require_manifest_error(MalVm *vm, const char *path, const char *reason) {
    char message[PATH_MAX + 256];
    snprintf(message, sizeof message, "Invalid package config %s: %s", path, reason);
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_INVALID_PACKAGE_CONFIG");
}

static MalValue require_manifest(MalVm *vm, const char *directory) {
    char path[PATH_MAX];
    if (!require_join(path, directory, "package.json")) return MAL_VALUE_UNDEFINED;
    byte *bytes = nullptr;
    usize length = 0;
    int fd;
    int err = mal_posix_fs_open(path, O_RDONLY | O_NONBLOCK, true, 0, &fd);
    if (err == 0) {
        struct stat info;
        if (fstat(fd, &info) != 0) {
            err = errno;
        } else if (S_ISREG(info.st_mode)) {
            err = mal_posix_fs_read_all_fd(fd, &bytes, &length);
        } else {
            err = EISDIR;
        }
        close(fd);
    }
    if (err != 0) {
        if (err == ENOMEM) mal_vm_throw_allocation_error(vm);
        else if (err != ENOENT && err != ENOTDIR && err != EISDIR)
            require_manifest_error(vm, path, mal_posix_errno_description(err));
        return MAL_VALUE_UNDEFINED;
    }
    usize bom = length >= 3 && memcmp(bytes, "\xef\xbb\xbf", 3) == 0 ? 3 : 0;
    MalString *json = mal_string_from_utf8(&vm->heap, bytes == nullptr ? (const byte *) "" : bytes + bom, length - bom);
    free(bytes);
    if (json == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MalValue manifest = mal_builtin_json_parse_intrinsic(vm, mal_value_from_string(json));
    if (vm->completion.kind == MAL_COMPLETION_THROW && vm->completion.value != vm->allocation_error)
        require_manifest_error(vm, path, "invalid JSON");
    return manifest;
}

static MalValue require_field(MalVm *vm, MalValue object, const char *name) {
    if (!mal_value_is_object(object)) return MAL_VALUE_UNDEFINED;
    MalValue root_value = object;
    MalRootSpan root;
    mal_gc_root(&root, &root_value, 1);
    MalPropertyLookup field = mal_object_get_own(mal_value_to_object(object), mal_intrinsic_string_key(vm, name));
    mal_gc_unroot(&root);
    return field.present ? field.desc.value : MAL_VALUE_UNDEFINED;
}

static bool require_directory_request(const char *path) {
    const char *last = strrchr(path, '/');
    last = last == nullptr ? path : last + 1;
    return last[0] == '\0' || strcmp(last, ".") == 0 || strcmp(last, "..") == 0;
}

static bool require_legacy(MalVm *vm, const char *path, char *out) {
    if (path[0] == '\0') return false;
    if (!require_directory_request(path) && (require_file(path, out) || require_extensions(path, out))) return true;
    struct stat status;
    if (stat(path, &status) != 0 || !S_ISDIR(status.st_mode)) return false;
    MalValue config = require_manifest(vm, path);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    MalValue main = require_field(vm, config, "main");
    char candidate[PATH_MAX], index[PATH_MAX];
    if (mal_value_is_string(main)) {
        char *entry = require_path_text(vm, main);
        bool has_entry = entry != nullptr && entry[0] != '\0' &&
            require_join(candidate, entry[0] == '/' ? "" : path, entry);
        free(entry);
        if (has_entry && (require_file(candidate, out) || require_extensions(candidate, out) ||
            (require_join(index, candidate, "index") && require_extensions(index, out)))) return true;
    }
    return require_join(index, path, "index") && require_extensions(index, out);
}

static bool require_resolve_path(MalVm *vm, const char *path, char *out) {
    MalValue input = module_utf8(vm, path);
    if (!mal_value_is_string(input)) return false;
    MalValue normalized = mal_node_path_resolve_path(vm, input);
    if (!mal_value_is_string(normalized)) return false;
    char *text = require_path_text(vm, normalized);
    if (text == nullptr) return false;
    char directory[PATH_MAX];
    bool only_directory = require_directory_request(path);
    bool found = only_directory
        ? require_join(directory, text, "") && require_legacy(vm, directory, out)
        : require_legacy(vm, text, out);
    free(text);
    return found;
}

static bool require_key_equal(MalString *key, const char *text) {
    usize length = strlen(text);
    if (mal_string_length(key) != length) return false;
    for (usize i = 0; i < length; i++) {
        if (mal_string_code_unit_at(key, i) != (byte) text[i]) return false;
    }
    return true;
}

static bool module_export_condition(MalString *name, MalValue conditions) {
    if (require_key_equal(name, "default") || require_key_equal(name, "node-addons") ||
        require_key_equal(name, "module-sync")) return true;
    if (mal_value_is_undefined(conditions))
        return require_key_equal(name, "require") || require_key_equal(name, "node");
    if (require_key_equal(name, "import")) return true;
    MalArrayObject *keys = mal_value_to_array_object(conditions);
    for (u32 at = 0; at < keys->length; at++)
        if (mal_string_equals(name, mal_value_to_string(keys->elements[at]))) return true;
    return false;
}

static bool module_valid_local_target(MalVm *vm, MalValue target) {
    if (!mal_value_is_string(target)) return false;
    MalString *name = mal_value_to_string(target);
    return node_module_has_prefix(name, "./")
        && node_module_valid_capture(vm, name, 2, mal_string_length(name) - 2);
}

static MalValue module_package_target(MalVm *vm, MalValue target, MalValue conditions) {
    if (!mal_value_is_object(target)) return target;
    MalValue roots[] = {target, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue found = MAL_VALUE_UNDEFINED;
    if (mal_value_is_array_object(target)) {
        MalArrayObject *array = mal_value_to_array_object(target);
        for (u32 i = 0; i < array->length; i++) {
            MalValue entry;
            if (!mal_array_object_dense_get(array, i, &entry)) continue;
            roots[2] = module_package_target(vm, entry, conditions);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            if (mal_value_is_undefined(roots[2])) continue;
            roots[3] = roots[2];
            if (module_valid_local_target(vm, roots[2])) break;
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        }
        found = roots[3];
    } else if (mal_vm_own_property_keys(vm, target, &roots[1])) {
        MalArrayObject *keys = mal_value_to_array_object(roots[1]);
        for (u32 i = 0; i < keys->length; i++) {
            MalValue key;
            if (!mal_array_object_dense_get(keys, i, &key) || !mal_value_is_string(key)) continue;
            MalString *name = mal_value_to_string(key);
            if (!module_export_condition(name, conditions)) continue;
            MalPropertyLookup field = mal_object_get_own(mal_value_to_object(target), mal_key_from_value(key));
            found = module_package_target(vm, field.desc.value, conditions);
            if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_undefined(found)) break;
        }
    }
    mal_gc_unroot(&root);
    return found;
}

static MalValue require_package_match(MalVm *vm, MalValue map, const char *key,
    bool exports, const char **capture, usize *capture_length) {
    if (!mal_value_is_object(map) || mal_value_is_array_object(map))
        return exports && strcmp(key, ".") == 0 ? map : MAL_VALUE_UNDEFINED;
    MalValue roots[] = {map, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = require_field(vm, map, key);
    if (!mal_value_is_undefined(roots[2]) || !mal_vm_own_property_keys(vm, map, &roots[1])) goto end;
    MalArrayObject *keys = mal_value_to_array_object(roots[1]);
    usize key_length = strlen(key), best_head = 0, best_tail = 0;
    bool subpaths = false;
    for (u32 i = 0; i < keys->length; i++) {
        MalValue name;
        if (!mal_array_object_dense_get(keys, i, &name) || !mal_value_is_string(name)) continue;
        MalString *pattern = mal_value_to_string(name);
        if (!node_module_has_prefix(pattern, exports ? "." : "#")) continue;
        subpaths = true;
        char *pattern_text = require_path_text(vm, name);
        if (pattern_text == nullptr) continue;
        const char *star = strchr(pattern_text, '*');
        if (star != nullptr) {
            usize head = star - pattern_text, tail = strlen(star + 1);
            if (key_length > head + tail && (head > best_head || (head == best_head && tail > best_tail)) &&
                memcmp(key, pattern_text, head) == 0 && strcmp(key + key_length - tail, star + 1) == 0) {
                best_head = head;
                best_tail = tail;
                *capture = key + head;
                *capture_length = key_length - head - tail;
                roots[2] = mal_object_get_own(mal_value_to_object(map), mal_key_from_value(name)).desc.value;
            }
        }
        free(pattern_text);
    }
    if (!subpaths && exports && strcmp(key, ".") == 0) roots[2] = map;
end:
    mal_gc_unroot(&root);
    return roots[2];
}

static void module_throw_import_not_defined(MalVm *vm, const char *key,
    const char *directory, const char *importer) {
    char message[3 * PATH_MAX];
    snprintf(message, sizeof message, "Package import specifier \"%s\" is not defined%s%s%s%s%s",
        key, directory == nullptr ? "" : " in package ", directory == nullptr ? "" : directory,
        directory == nullptr ? "" : "/package.json", importer == nullptr ? "" : " imported from ",
        importer == nullptr ? "" : importer);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_PACKAGE_IMPORT_NOT_DEFINED");
}

static bool require_package_mapping(MalVm *vm, const char *directory, MalValue map,
    const char *key, bool exports, const char *importer, MalValue conditions, char *out) {
    const char *capture = nullptr;
    usize capture_length = 0;
    MalValue matched = require_package_match(vm, map, key, exports, &capture, &capture_length);
    MalValue target = module_package_target(vm, matched, conditions);
    MalRootSpan root;
    mal_gc_root(&root, &target, 1);
    char *name = mal_value_is_string(target) ? require_path_text(vm, target) : nullptr;
    bool found = false;
    bool esm = !mal_value_is_undefined(conditions);
    const char *from = importer != nullptr && (esm || !exports) ? importer : nullptr;
    char message[4 * PATH_MAX];
    bool relative_target = name != nullptr && strncmp(name, "./", 2) == 0;
    if (relative_target && module_valid_local_target(vm, target)) {
        char expanded[PATH_MAX];
        usize at = 0;
        for (const char *c = name + 2; *c != '\0'; c++) {
            if (*c == '*' && capture != nullptr) {
                if (capture_length >= sizeof expanded - at) goto end;
                memcpy(expanded + at, capture, capture_length);
                at += capture_length;
            } else {
                if (at + 1 >= sizeof expanded) goto end;
                expanded[at++] = *c;
            }
        }
        expanded[at] = '\0';
        char path[PATH_MAX];
        if (!require_join(path, directory, expanded)) goto end;
        found = require_file(path, out);
        if (!found) {
            snprintf(message, sizeof message, "Cannot find module '%s'%s%s", path,
                from == nullptr ? "" : " imported from ", from == nullptr ? "" : from);
            mal_node_module_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                mal_string_from_utf8(&vm->heap, message, strlen(message)),
                esm ? "ERR_MODULE_NOT_FOUND" : "MODULE_NOT_FOUND");
        }
    } else if (vm->completion.kind != MAL_COMPLETION_THROW) {
        if (!mal_value_is_nil(target)) {
            const char *mapping = exports ? "exports" : "imports";
            if (name == nullptr) {
                MalString *text = mal_ops_to_string(&vm->heap, target);
                if (text == nullptr) goto end;
                name = require_path_text(vm, mal_value_from_string(text));
            }
            bool main = exports && strcmp(key, ".") == 0;
            snprintf(message, sizeof message,
                "Invalid \"%s\" %starget \"%s\" defined%s%s%s in the package config %s/package.json%s%s%s",
                mapping, main ? "main " : "", name == nullptr ? "" : name,
                main ? "" : " for '", main ? "" : key, main ? "" : "'", directory,
                from == nullptr ? "" : " imported from ", from == nullptr ? "" : from,
                exports && !relative_target ? "; targets must start with \"./\"" : "");
            mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_INVALID_PACKAGE_TARGET");
        } else if (exports) {
            if (strcmp(key, ".") == 0)
                snprintf(message, sizeof message, "No \"exports\" main defined in %s/package.json%s%s",
                    directory, from == nullptr ? "" : " imported from ", from == nullptr ? "" : from);
            else
                snprintf(message, sizeof message,
                    "Package subpath '%s' is not defined by \"exports\" in %s/package.json%s%s",
                    key, directory, from == nullptr ? "" : " imported from ", from == nullptr ? "" : from);
            mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_PACKAGE_PATH_NOT_EXPORTED");
        } else {
            module_throw_import_not_defined(vm, key, directory, from);
        }
    }
end:
    free(name);
    mal_gc_unroot(&root);
    return found;
}

static bool module_package_at(MalVm *vm, const char *directory, const char *id,
    const char *importer, MalValue conditions, char *out) {
    const char *slash = strchr(id, '/');
    if (id[0] == '@' && slash != nullptr) slash = strchr(slash + 1, '/');
    usize length = slash == nullptr ? strlen(id) : (usize) (slash - id);
    if (length >= PATH_MAX) return false;
    char name[PATH_MAX], package[PATH_MAX];
    memcpy(name, id, length);
    name[length] = '\0';
    if (!require_join(package, directory, name)) return false;
    MalValue config = require_manifest(vm, package);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    MalValue exports = require_field(vm, config, "exports");
    if (mal_value_is_undefined(exports) || mal_value_is_null(exports)) {
        char path[PATH_MAX];
        return require_join(path, directory, id) &&
            (!mal_value_is_undefined(conditions) && slash != nullptr
                ? require_file(path, out) : require_legacy(vm, path, out));
    }
    char key[PATH_MAX] = ".";
    if (slash != nullptr && strlen(slash) >= sizeof key - 1) return false;
    if (slash != nullptr) strcpy(key + 1, slash);
    return require_package_mapping(vm, package, exports, key, true, importer, conditions, out);
}

static bool module_from_scope(MalVm *vm, MalValue directory, const char *id,
    const char *importer, MalValue conditions, char *out) {
    if (!mal_value_is_string(directory)) return false;
    char *scope = require_path_text(vm, directory);
    if (scope == nullptr) return false;
    bool found = false;
    for (;;) {
        const char *segment = strrchr(scope, '/');
        if (segment == nullptr || strcmp(segment, "/node_modules") == 0) break;
        MalValue config = require_manifest(vm, scope);
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        if (!mal_value_is_undefined(config)) {
            if (id[0] == '#') {
                MalValue imports = require_field(vm, config, "imports");
                found = require_package_mapping(vm, scope, imports, id, false, importer, conditions, out);
            } else {
                MalRootSpan root;
                mal_gc_root(&root, &config, 1);
                MalValue name = require_field(vm, config, "name");
                char *package = mal_value_is_string(name) ? require_path_text(vm, name) : nullptr;
                if (package != nullptr && package[0] != '\0') {
                    usize length = strlen(package);
                    if (strncmp(id, package, length) == 0 && (id[length] == '/' || id[length] == '\0')) {
                        MalValue exports = require_field(vm, config, "exports");
                        char key[PATH_MAX];
                        int written = snprintf(key, sizeof key, ".%s", id + length);
                        if (!mal_value_is_undefined(exports) && !mal_value_is_null(exports) &&
                            written >= 0 && written < PATH_MAX)
                            found = require_package_mapping(vm, scope, exports, key, true, importer, conditions, out);
                    }
                }
                free(package);
                mal_gc_unroot(&root);
            }
            break;
        }
        if (strcmp(scope, "/") == 0) break;
        module_dirname(scope);
    }
    free(scope);
    return found;
}

char *mal_node_resolve_import_path(MalVm *vm, MalString *specifier, MalString *base, MalValue conditions) {
    char *result = nullptr;
    char *name = nullptr;
    usize length = 0;
    if (mal_string_to_utf8_c_string(specifier, &name, &length) != MAL_UTF8_C_STRING_OK)
        return nullptr;
    char *importer = nullptr;
    char *directory = nullptr;
    if (!mal_node_file_url_string_to_path_bytes(vm, base, &importer, &length)) goto end;
    char message[3 * PATH_MAX];
    if (require_is_relative(name) || name[0] == '/' || strncasecmp(name, "file:", 5) == 0) {
        if (mal_node_module_url_to_path_bytes(vm, specifier, base, &result, &length) &&
            (memchr(result, '\0', length) != nullptr || require_directory_request(result))) {
            free(result);
            result = nullptr;
        }
        goto end;
    }
    if (name[0] == '\0' || strpbrk(name, ":%\\") != nullptr) goto end;
    directory = strdup(importer);
    if (directory == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto end;
    }
    module_dirname(directory);
    char filename[PATH_MAX];
    if (module_from_scope(vm, module_utf8(vm, directory), name, importer, conditions, filename)) {
        result = strdup(filename);
        goto end;
    }
    if (name[0] == '#') {
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            module_throw_import_not_defined(vm, name, nullptr, importer);
        goto end;
    }
    const char *slash = strchr(name, '/');
    if (name[0] == '@') {
        if (slash == nullptr || slash == name + 1 || slash[1] == '\0') goto end;
        slash = strchr(slash + 1, '/');
    }
    usize package_length = slash == nullptr ? strlen(name) : (usize) (slash - name);
    if (name[0] == '.' || package_length >= PATH_MAX) goto end;
    char package[PATH_MAX];
    memcpy(package, name, package_length);
    package[package_length] = '\0';
    for (;;) {
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        const char *segment = strrchr(directory, '/');
        char modules[PATH_MAX], root[PATH_MAX];
        struct stat info;
        if (strcmp(segment + 1, "node_modules") != 0 &&
            require_join(modules, directory, "node_modules") &&
            require_join(root, modules, package) &&
            stat(root, &info) == 0 && S_ISDIR(info.st_mode)) {
            if (module_package_at(vm, modules, name, importer, conditions, filename)) result = strdup(filename);
            break;
        }
        if (strcmp(directory, "/") == 0) break;
        module_dirname(directory);
    }

    if (result == nullptr && vm->completion.kind != MAL_COMPLETION_THROW) {
        snprintf(message, sizeof message, "Cannot find package '%s' imported from %s", package, importer);
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_MODULE_NOT_FOUND");
    }

end:
    free(directory);
    free(importer);
    free(name);
    return result;
}

static bool require_search(MalVm *vm, MalValue paths, const char *id, const char *importer,
    bool relative, char *out) {
    MalRootSpan root;
    mal_gc_root(&root, &paths, 1);
    MalArrayObject *array = mal_value_to_array_object(paths);
    bool found = false;
    for (u32 i = 0; i < array->length; i++) {
        MalValue entry;
        if (!mal_array_object_dense_get(array, i, &entry) || !mal_value_is_string(entry)) continue;
        char *directory = require_path_text(vm, entry);
        if (directory == nullptr) continue;
        if (relative) {
            char path[PATH_MAX];
            struct stat status;
            bool exists = directory[0] == '\0' ||
                (stat(directory, &status) == 0 && S_ISDIR(status.st_mode));
            found = exists && require_join(path, directory, id) && require_resolve_path(vm, path, out);
        } else {
            found = module_package_at(vm, directory, id, importer, MAL_VALUE_UNDEFINED, out);
        }
        free(directory);
        if (found || vm->completion.kind == MAL_COMPLETION_THROW) break;
    }
    mal_gc_unroot(&root);
    return found;
}

/* Finds what `require(name)` loads for a module in `directory`; the exception may be pending after a miss. */
static bool require_find(MalVm *vm, MalValue directory, const char *name, const char *importer, char *out) {
    if (name[0] == '\0' || strncmp(name, "node:", 5) == 0) return false;
    if (name[0] == '/') return require_resolve_path(vm, name, out);
    bool relative = require_is_relative(name);
    if (!relative && module_from_scope(vm, directory, name, importer, MAL_VALUE_UNDEFINED, out)) return true;
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_string(directory)) return false;
    MalValue paths = require_lookup_paths(vm, directory, relative, true);
    return vm->completion.kind != MAL_COMPLETION_THROW &&
        require_search(vm, paths, name, importer, relative, out);
}

/* Only the hidden filename table for a linked wrapper has callable entries. */
static bool node_module_linked_filename(
    MalVm *vm, MalValue callee, MalValue id, MalValue *root
) {
    if (!node_module_table_lookup(callee, RESOLVE_FILENAMES, id, root)) return false;
    if (!mal_value_is_function_object(*root)) return true;

    i32 index = mal_function_object_function_index(mal_value_to_function_object(*root));
    i32 file = mal_vm_function(vm, index)->file_index;
    const char *path = vm->runtime_image->stack_files[file];
    MalString *name = mal_string_from_utf8(&vm->heap, (const byte *) path, strlen(path));
    if (name == nullptr) {
        mal_vm_throw_allocation_error(vm);
        *root = MAL_VALUE_UNDEFINED;
        return true;
    }
    MalValue table = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), RESOLVE_FILENAMES);
    *root = mal_value_from_string(name);
    if (!mal_object_set(mal_value_to_object(table), mal_key_from_value(id), *root))
        mal_vm_throw_allocation_error(vm);
    return true;
}

static MalValue node_module_require_resolve(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue id = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    if (!mal_value_is_string(id)) {
        mal_node_throw_invalid_arg_type(vm, "request", "of type string", id);
        return MAL_VALUE_UNDEFINED;
    }
    MalString *specifier = mal_value_to_string(id);
    if (require_is_builtin(specifier)) return id;
    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = MAL_VALUE_UNDEFINED;
    char *name = nullptr;
    char *importer = nullptr;
    if (argc > 1 && mal_value_is_object(args[1]) &&
        !mal_vm_get_property(vm, args[1], mal_intrinsic_string_key(vm, "paths"), &roots[0])) goto end;
    bool custom = !mal_value_is_undefined(roots[0]);
    if (custom && !mal_value_is_array_object(roots[0])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The argument 'paths' must be an array", "ERR_INVALID_ARG_VALUE");
        goto end;
    }
    if (!custom && node_module_linked_filename(vm, callee, id, &roots[2])) {
        result = roots[2];
        goto end;
    }

    name = require_path_text(vm, id);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto end;
    MalValue directory = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), RESOLVE_DIRECTORY);
    MalValue parent = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), RESOLVE_PARENT);
    MalValue parent_file = require_field(vm, parent, "filename");
    if (mal_value_is_string(parent_file)) importer = require_path_text(vm, parent_file);
    bool relative = name != nullptr && require_is_relative(name);
    char filename[PATH_MAX];
    bool found = false;
    if (custom) {
        MalArrayObject *paths = mal_value_to_array_object(roots[0]);
        u32 count = paths->length;
        roots[1] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
        for (u32 i = 0; i < count; i++) {
            if (!mal_vm_get_property(vm, roots[0], mal_key_index(i), &roots[2])) goto end;
            if (!mal_value_is_string(roots[2])) {
                mal_node_throw_invalid_arg_type(vm, "paths entry", "of type string", roots[2]);
                goto end;
            }
            mal_array_object_store(mal_value_to_array_object(roots[1]), mal_key_index(i), roots[2]);
        }
    }
#if MAL_REALMS
    if (vm->module_loader != nullptr) {
        MalValue from = mal_native_function_object_get_slot(
            mal_value_to_native_function_object(callee), RESOLVE_FROM);
        result = vm->module_loader->resolve(vm, id, from, custom ? roots[1] : MAL_VALUE_UNDEFINED);
        goto end;
    }
#endif
    if (name != nullptr && !custom) {
        found = require_find(vm, directory, name, importer, filename);
    } else if (name != nullptr && name[0] != '\0' && strncmp(name, "node:", 5) != 0) {
        if (!relative && name[0] != '/') {
            found = module_from_scope(vm, directory, name, importer, MAL_VALUE_UNDEFINED, filename);
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto end;
        }
        if (found) {
            result = module_utf8(vm, filename);
            goto end;
        }
        if (name[0] == '/') {
            found = require_resolve_path(vm, name, filename);
        } else if (relative) {
            found = require_search(vm, roots[1], name, importer, true, filename);
        } else {
            MalArrayObject *paths = mal_value_to_array_object(roots[1]);
            for (u32 i = 0; i < paths->length; i++) {
                MalValue base;
                if (!mal_array_object_dense_get(paths, i, &base)) continue;
                roots[2] = require_lookup_paths(vm, base, false, false);
                if (vm->completion.kind == MAL_COMPLETION_THROW) goto end;
                found = require_search(vm, roots[2], name, importer, false, filename);
                if (found || vm->completion.kind == MAL_COMPLETION_THROW) break;
            }
            if (!found && paths->length > 0 && vm->completion.kind != MAL_COMPLETION_THROW) {
                roots[2] = mal_node_module_global_paths(vm);
                found = require_search(vm, roots[2], name, importer, false, filename);
            }
        }
    }
    if (found) result = module_utf8(vm, filename);
    else if (vm->completion.kind != MAL_COMPLETION_THROW)
        module_throw_missing_require(vm, mal_value_to_string(id), parent, "");
end:
    free(importer);
    free(name);
    mal_gc_unroot(&root);
    return result;
}

void mal_node_module_require_miss(MalVm *vm, MalValue id, MalValue resolve, MalValue parent) {
    MalString *specifier = mal_value_to_string(id);
    if (mal_node_module_throw_unknown_builtin(vm, specifier)) return;
    const char *reason = "";
    if (mal_value_is_callable(resolve)) {
        // Its table and the disk may know a file that the program holds no module for.
        MalCompletion completion = mal_vm_call_value(vm, resolve, MAL_VALUE_UNDEFINED, &id, 1);
        if (completion.kind == MAL_COMPLETION_THROW) {
            vm->completion = completion;
            return;
        }
        MalString *found = mal_value_to_string(completion.value);
        if (node_module_has_suffix(found, ".node")) {
            mal_node_module_throw_addon(vm, completion.value);
            return;
        }
        reason = require_is_builtin(found)
            ? ": the program does not contain it. Import it by its literal name."
            : MAL_NODE_MODULE_NOT_IN_PROGRAM;
    }
    module_throw_missing_require(vm, specifier, parent, reason);
}

/* Node's validateOneOf: ERR_INVALID_ARG_VALUE with util.inspect of the value, cut to 128 characters. */
static void module_throw_not_one_of(MalVm *vm, const char *name, const char *allowed, MalValue value) {
    MalTextBuffer text = {0};
    mal_text_buffer_append_ascii(&text, (const byte *) "The property '");
    mal_text_buffer_append_ascii(&text, (const byte *) name);
    mal_text_buffer_append_ascii(&text, (const byte *) "' must be one of: ");
    mal_text_buffer_append_ascii(&text, (const byte *) allowed);
    mal_text_buffer_append_ascii(&text, (const byte *) ". Received ");
    usize start = text.length;
    MalNodeInspectOptions options = {.options = mal_value_new_undefined()};
    if (!mal_node_util_inspect_into(vm, &text, value, &options)) {
        mal_text_buffer_dispose(&text);
        return;
    }
    if (text.length - start > 128) {
        mal_text_buffer_truncate(&text, start + 128);
        mal_text_buffer_append_ascii(&text, (const byte *) "...");
    }
    mal_node_throw_code_string(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        mal_text_buffer_finish(&vm->heap, &text), "ERR_INVALID_ARG_VALUE");
}

/* stripTypeScriptTypes' option checks in Node's order; destructuring reads sourceMap and
 * sourceUrl before mode, which getters can observe. */
static bool module_strip_options_valid(MalVm *vm, MalValue options) {
    if (mal_value_is_undefined(options)) return true;
    if (!mal_value_is_object(options) || mal_value_is_array_object(options) || mal_value_is_callable(options)) {
        mal_node_throw_invalid_arg_type(vm, "options", "of type object", options);
        return false;
    }
    enum { OPTIONS, SOURCE_MAP, SOURCE_URL, MODE, ROOT_COUNT };
    MalValue roots[ROOT_COUNT] = {options, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = mal_vm_get_property(vm, roots[OPTIONS], mal_intrinsic_string_key(vm, (const byte *) "sourceMap"),
                  &roots[SOURCE_MAP])
        && mal_vm_get_property(vm, roots[OPTIONS], mal_intrinsic_string_key(vm, (const byte *) "sourceUrl"),
            &roots[SOURCE_URL])
        && mal_vm_get_property(vm, roots[OPTIONS], mal_intrinsic_string_key(vm, (const byte *) "mode"),
            &roots[MODE]);
    if (ok && !mal_value_is_undefined(roots[MODE])
        && !(mal_value_is_string(roots[MODE]) && mal_string_equals_ascii(mal_value_to_string(roots[MODE]), "strip"))) {
        module_throw_not_one_of(vm, "options.mode", "'strip'", roots[MODE]);
        ok = false;
    }
    if (ok && !mal_value_is_undefined(roots[SOURCE_URL]) && !mal_value_is_string(roots[SOURCE_URL])) {
        mal_node_throw_invalid_arg_type(vm, "options.sourceUrl", "of type string", roots[SOURCE_URL]);
        ok = false;
    }
    if (ok && !mal_value_is_undefined(roots[SOURCE_MAP])
        && !(mal_value_is_boolean(roots[SOURCE_MAP]) && !mal_value_to_boolean(roots[SOURCE_MAP]))) {
        module_throw_not_one_of(vm, "options.sourceMap", "false, undefined", roots[SOURCE_MAP]);
        ok = false;
    }
    mal_gc_unroot(&root);
    return ok;
}

/*
 * The runtime carries no TypeScript parser. Like a Node build without TypeScript support
 * (process.features.typescript is false), it validates the arguments and then throws
 * ERR_NO_TYPESCRIPT.
 */
static MalValue module_strip_typescript_types(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue code = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(code)) {
        mal_node_throw_invalid_arg_type(vm, "code", "of type string", code);
        return mal_value_new_undefined();
    }
    if (!module_strip_options_valid(vm, argc > 1 ? args[1] : mal_value_new_undefined()))
        return mal_value_new_undefined();
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Node.js is not compiled with TypeScript support",
        "ERR_NO_TYPESCRIPT");
    return mal_value_new_undefined();
}

static MalValue node_module_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalValue prototype_value = mal_vm_function_prototype(vm, target);
    MalObject *prototype = mal_value_is_object(prototype_value)
        ? mal_value_to_object(prototype_value)
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
#if MAL_REALMS
    // Its `_compile` runs text as this module.
    if (vm->module_loader != nullptr) {
        MalValue roots[] = {
            argc > 0 && !mal_value_is_undefined(args[0]) ? args[0]
                : mal_value_from_string(mal_intrinsic_ascii(vm, "")),
            argc > 1 ? args[1] : MAL_VALUE_UNDEFINED, prototype_value, MAL_VALUE_UNDEFINED};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        char *path = nullptr;
        usize length;
        if (!mal_value_is_string(roots[0]))
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The \"path\" argument must be of type string", "ERR_INVALID_ARG_TYPE");
        else if (mal_string_to_utf8_c_string(mal_value_to_string(roots[0]), &path, &length) == MAL_UTF8_C_STRING_OK) {
            module_dirname(path);
            roots[3] = module_utf8(vm, *path == '\0' ? "." : path);
            free(path);
            roots[3] = mal_vm_cjs_new_module(vm, roots[0], roots[3], roots[1], false, 0);
            mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]), "filename", MAL_VALUE_NULL,
                MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
            mal_object_set_prototype(mal_value_to_object(roots[3]), prototype);
            mal_vm_cjs_add_child(vm, roots[1], roots[3], false);
        }
        mal_gc_unroot(&root);
        return roots[3];
    }
#else
    (void) args;
    (void) argc;
#endif
    return mal_value_from_object(mal_object_new(&vm->heap, prototype));
}

static void module_install_extras(MalVm *vm, MalObject *module) {
    static const struct {
        const char *name;
        i32 length;
        MalNativeFunctionCallback callback;
    } methods[] = {
        {"enableCompileCache", 1, module_enable_compile_cache},
        {"flushCompileCache", 0, module_noop},
        {"getCompileCacheDir", 0, module_noop},
        {"syncBuiltinESMExports", 0, module_noop},
        {"register", 1, module_noop},
        {"registerHooks", 1, module_register_hooks},
        {"findSourceMap", 1, module_noop},
        {"getSourceMapsSupport", 0, module_get_source_maps_support},
        {"setSourceMapsSupport", 1, module_set_source_maps_support},
        {"stripTypeScriptTypes", 1, module_strip_typescript_types},
        {"findPackageJSON", 1, module_find_package_json},
        {"_nodeModulePaths", 1, module_node_module_paths},
    };
    for (usize i = 0; i < countof(methods); i++) {
        mal_intrinsic_define_visible_method_n(vm, module, (const byte *) methods[i].name, methods[i].length,
            methods[i].callback);
    }
    const char *status_names[] = {"FAILED", "ENABLED", "ALREADY_ENABLED", "DISABLED"};
    MalValue status_values[] = {mal_value_from_i32(0), mal_value_from_i32(1), mal_value_from_i32(2),
        mal_value_from_i32(3)};
    MalValue roots[] = {module_null_record(vm, status_names, status_values, countof(status_values)),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    const char *constant_names[] = {"compileCacheStatus"};
    roots[1] = module_null_record(vm, constant_names, roots, 1);
    mal_intrinsic_define_data(vm, module, (const byte *) "constants", roots[1], MODULE_VISIBLE);
    roots[2] = mal_node_module_global_paths(vm);
    mal_intrinsic_define_data(vm, module, (const byte *) "globalPaths", roots[2], MODULE_VISIBLE);
    mal_gc_unroot(&root);
}

void mal_host_install_node_module(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    if (mal_node_module_install_cached(vm, "node:module", slots, count)) return;
    (void) launch;
    MalValue module = vm->intrinsics[MAL_INTRINSIC_NODE_MODULE_API_MODULE];
    if (mal_value_is_undefined(module)) {
        MalValue roots[] = {
            mal_value_new_undefined(),
            mal_value_from_object(mal_intrinsic_new_object(vm)),
            mal_value_new_undefined(),
        };
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        MalNativeFunctionObject *constructor =
            mal_native_function_object_new_arity(
                &vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, "Module"), 0, node_module_constructor);
        mal_native_function_object_set_constructor(constructor);
        roots[0] = mal_value_from_native_function_object(constructor);
        module = roots[0];
        mal_intrinsic_define_data(
            vm, (MalObject *) constructor, "prototype", roots[1],
            MAL_PROPERTY_WRITABLE);
        mal_intrinsic_define_data(
            vm, mal_value_to_object(roots[1]), "constructor", roots[0],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_intrinsic_define_visible_method_n(vm, mal_value_to_object(roots[0]),
            "createRequire", 1, node_module_create_require);
        mal_intrinsic_define_visible_method_n(vm, mal_value_to_object(roots[0]),
            "isBuiltin", 1, node_module_is_builtin);
        roots[2] = node_module_builtin_modules(vm);
        mal_intrinsic_define_data(
            vm, mal_value_to_object(roots[0]), "builtinModules", roots[2],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE
                | MAL_PROPERTY_CONFIGURABLE);
        module_install_extras(vm, mal_value_to_object(roots[0]));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "Module", roots[0],
            MODULE_VISIBLE);
        vm->intrinsics[MAL_INTRINSIC_NODE_MODULE_API_MODULE] = roots[0];
        vm->intrinsics[MAL_INTRINSIC_ATTACH_REQUIRE_TABLE] = mal_value_from_native_function_object(
            mal_native_function_object_new_arity(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, ""), 3, node_module_attach_require_table));
        mal_host_install_import_meta(vm, nullptr, 0, launch);
        mal_gc_unroot(&root);
    }
    MAL_NODE_MODULE_PUBLISH(vm, "node:module", slots, count, module, node_module);
}
