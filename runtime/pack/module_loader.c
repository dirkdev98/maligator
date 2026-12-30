#include "module_graph.h"
#include "pack_installers.h"
#include "portable_ops.h"
#include "runtime_compiler.h"

#include "array_object.h"
#include "ascii.h"
#include "builtin_json.h"
#include "function_object.h"
#include "gc.h"
#include "host/posix_fs.h"
#include "intrinsics.h"
#include "module_loader.h"
#include "module_namespace_object.h"
#include "object_ops.h"
#include "runtime/node_module.h"
#include "runtime/node_module_api.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm_ops.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif

/*
 * Loads modules from the disk into a running program. The component's module-loader.ts
 * resolves, reads, links and compiles; this creates what it describes in the program's
 * realm, runs CommonJS files and keeps `require.cache`.
 *
 * Everything below runs with one native frame counted, as in a native function, and lifts
 * it around calls that run JavaScript, when all it holds is rooted.
 */

static const MalPropertyFlags visible =
    MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;

static bool failed(MalVm *vm) {
    return vm->completion.kind == MAL_COMPLETION_THROW;
}

static MalValue ascii(MalVm *vm, const char *text) {
    return mal_value_from_string(mal_intrinsic_ascii(vm, text));
}

static MalValue utf8(MalVm *vm, const char *text, usize length) {
    MalString *string = mal_string_from_utf8(&vm->heap, (const byte *) text, length);
    if (string != nullptr) return mal_value_from_string(string);
    mal_vm_throw_allocation_error(vm);
    return MAL_VALUE_UNDEFINED;
}

/* A path or a message; null for one with a NUL character, which names no file. */
static char *c_string(MalValue value) {
    char *text = nullptr;
    usize length;
    if (!mal_value_is_string(value) ||
        mal_string_to_utf8_c_string(mal_value_to_string(value), &text, &length) != MAL_UTF8_C_STRING_OK)
        return nullptr;
    return text;
}

static MalValue element(MalValue array, u32 index) {
    MalValue value = MAL_VALUE_UNDEFINED;
    if (mal_value_is_array_object(array))
        (void) mal_array_object_dense_get(mal_value_to_array_object(array), index, &value);
    return value;
}

/* A number of compiled code may be held as a double. */
static i32 integer(MalValue number) {
    return (i32) mal_ops_number_as_f64(number);
}

static u32 length_of(MalValue array) {
    return mal_value_is_array_object(array) ? mal_value_to_array_object(array)->length : 0;
}

static MalValue new_array(MalVm *vm) {
    return mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
}

static void append(MalValue array, MalValue value) {
    MalArrayObject *target = mal_value_to_array_object(array);
    mal_array_object_store(target, mal_key_index(target->length), value);
}

/* An array of the current realm with the elements of one of another realm. */
static MalValue copy_array(MalVm *vm, MalValue source) {
    MalValue copy = new_array(vm);
    for (u32 index = 0; index < length_of(source); index++) append(copy, element(source, index));
    return copy;
}

static MalValue own(MalVm *vm, MalValue object, const char *name) {
    if (!mal_value_is_object(object)) return MAL_VALUE_UNDEFINED;
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(object), mal_intrinsic_string_key(vm, name));
    return found.present ? found.desc.value : MAL_VALUE_UNDEFINED;
}

/* The entry of a table without a prototype, by a string. */
static MalValue table_get(MalVm *vm, MalModuleLoaderSlot slot, MalValue name) {
    MalKey key;
    if (!mal_vm_value_to_property_key(vm, name, &key)) return MAL_VALUE_UNDEFINED;
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(mal_module_loader_value(vm, slot)), key);
    return found.present ? found.desc.value : MAL_VALUE_UNDEFINED;
}

static void table_set(MalVm *vm, MalModuleLoaderSlot slot, MalValue name, MalValue value) {
    MalKey key;
    if (mal_vm_value_to_property_key(vm, name, &key) &&
        !mal_object_set(mal_value_to_object(mal_module_loader_value(vm, slot)), key, value))
        mal_vm_throw_allocation_error(vm);
}

static void table_delete(MalVm *vm, MalModuleLoaderSlot slot, MalValue name) {
    MalCompletion pending = vm->completion;
    MalKey key;
    if (mal_vm_value_to_property_key(vm, name, &key))
        (void) mal_object_delete_own(mal_value_to_object(mal_module_loader_value(vm, slot)), key);
    vm->completion = pending;
}

/*
 * The host's functions run in the compiler's realm, where their results belong, while the
 * program's globals are those of the initial one.
 */
#define HOST_FUNCTION(name) static MalValue name(MalVm *vm, MalValue receiver, const MalValue *args, \
    i32 argc, MalValue new_target, MalValue callee)
#define HOST_UNUSED (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee

HOST_FUNCTION(host_probe) {
    HOST_UNUSED;
    MalValue result = new_array(vm);
    char *path = argc > 0 ? c_string(args[0]) : nullptr;
    struct stat status;
    char real[PATH_MAX];
    const char *kind = "missing";
    if (path != nullptr && stat(path, &status) == 0 && realpath(path, real) != nullptr)
        kind = S_ISREG(status.st_mode) ? "file" : S_ISDIR(status.st_mode) ? "directory" : "other";
    free(path);
    append(result, ascii(vm, kind));
    if (kind[0] == 'f' || kind[0] == 'd') append(result, utf8(vm, real, strlen(real)));
    return result;
}

/* The text of a file without a byte order mark, or undefined. */
static MalValue read_text(MalVm *vm, MalValue path, int *error) {
    char *name = nullptr;
    usize name_length;
    MalUtf8CStringResult encoded = mal_value_is_string(path)
        ? mal_string_to_utf8_c_string(mal_value_to_string(path), &name, &name_length)
        : MAL_UTF8_C_STRING_EMBEDDED_NUL;
    if (encoded != MAL_UTF8_C_STRING_OK) {
        *error = encoded == MAL_UTF8_C_STRING_ALLOCATION_FAILED ? ENOMEM : ENOENT;
        return MAL_VALUE_UNDEFINED;
    }
    int fd;
    *error = mal_posix_fs_open(name, O_RDONLY | O_NONBLOCK, true, 0, &fd);
    free(name);
    if (*error != 0) return MAL_VALUE_UNDEFINED;
    struct stat status;
    byte *bytes = nullptr;
    usize length = 0;
    if (fstat(fd, &status) != 0) *error = errno;
    else if (!S_ISREG(status.st_mode)) *error = EISDIR;
    else *error = mal_posix_fs_read_all_fd(fd, &bytes, &length);
    close(fd);
    usize mark = length >= 3 && memcmp(bytes, "\xef\xbb\xbf", 3) == 0 ? 3 : 0;
    MalValue text = *error != 0 ? MAL_VALUE_UNDEFINED
        : utf8(vm, bytes == nullptr ? "" : (const char *) bytes + mark, length - mark);
    free(bytes);
    return text;
}

HOST_FUNCTION(host_read) {
    HOST_UNUSED;
    int error;
    return read_text(vm, argc > 0 ? args[0] : MAL_VALUE_UNDEFINED, &error);
}

HOST_FUNCTION(host_read_manifest) {
    HOST_UNUSED;
    int error;
    MalValue roots[] = {
        read_text(vm, argc > 0 ? args[0] : MAL_VALUE_UNDEFINED, &error), MAL_VALUE_UNDEFINED,
    };
    if (failed(vm)) return MAL_VALUE_UNDEFINED;
    if (error == ENOMEM) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = new_array(vm);
    append(roots[1], roots[0]);
    if (error != 0 && error != ENOENT && error != ENOTDIR && error != EISDIR)
        append(roots[1], ascii(vm, mal_posix_errno_description(error)));
    mal_gc_unroot(&root);
    return roots[1];
}

HOST_FUNCTION(host_directory) {
    HOST_UNUSED;
    char path[PATH_MAX + 1];
    if (getcwd(path, PATH_MAX) == nullptr) strcpy(path, "/");
    if (path[strlen(path) - 1] != '/') strcat(path, "/");
    return utf8(vm, path, strlen(path));
}

HOST_FUNCTION(host_global_paths) {
    HOST_UNUSED;
    return mal_node_module_global_paths(vm);
}

static char *executable_path(void) {
#if defined(__APPLE__)
    char path[PATH_MAX];
    uint32_t size = sizeof path;
    return _NSGetExecutablePath(path, &size) == 0 ? realpath(path, nullptr) : nullptr;
#else
    return realpath("/proc/self/exe", nullptr);
#endif
}

HOST_FUNCTION(host_program) {
    HOST_UNUSED;
    enum { RESULT, FILES, NAMES, PACKAGES, CONDITIONS, ENTRY, EXECUTABLE, ROOTS };
    MalValue roots[ROOTS];
    for (i32 index = 0; index < ROOTS; index++) roots[index] = MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, roots, ROOTS);
    MalObject *result = mal_intrinsic_new_object(vm);
    roots[RESULT] = mal_value_from_object(result);
    roots[FILES] = new_array(vm);
    roots[PACKAGES] = new_array(vm);

    MalRealm *compiler = vm->current_realm;
    mal_realm_switch(vm, vm->initial_realm);
    MalObject *files = mal_poc_graph_files(vm);
    if (mal_vm_own_property_keys(vm, mal_value_from_object(files), &roots[NAMES])) {
        for (u32 index = 0; index < length_of(roots[NAMES]); index++) {
            MalValue name = element(roots[NAMES], index);
            MalPropertyLookup found = mal_object_get_own(files, mal_key_from_value(name));
            if (found.present && mal_value_is_module_namespace_object(found.desc.value))
                append(roots[FILES], name);
        }
    }
    MalValue packages = mal_module_loader_value(vm, MAL_MODULE_LOADER_PACKAGES);
    for (u32 index = 0; index < length_of(packages); index++) {
        MalValue field = element(packages, index);
        append(roots[PACKAGES], index % 3 == 1 || !mal_value_is_string(field)
            ? field : mal_poc_graph_path(vm, field));
    }
    MalValue conditions = mal_poc_graph_conditions(vm);
    char *entry = mal_poc_graph_entry_path(vm);
    mal_realm_switch(vm, compiler);

    roots[CONDITIONS] = copy_array(vm, conditions);
    char *executable = executable_path();
    roots[ENTRY] = utf8(vm, entry, strlen(entry));
    roots[EXECUTABLE] = executable == nullptr ? ascii(vm, "/") : utf8(vm, executable, strlen(executable));
    free(entry);
    free(executable);
    mal_intrinsic_define_data(vm, result, "mutablePrimordials",
        mal_value_new_boolean(MAL_RUNNER_MUTABLE_PRIMORDIALS), visible);
    mal_intrinsic_define_data(vm, result, "realms", mal_value_new_boolean(MAL_RUNNER_REALMS), visible);
    mal_intrinsic_define_data(vm, result, "preciseRoots",
        mal_value_new_boolean(!vm->runtime_image->conservative_stack_roots), visible);
    mal_intrinsic_define_data(vm, result, "conditions", roots[CONDITIONS], visible);
    mal_intrinsic_define_data(vm, result, "files", roots[FILES], visible);
    mal_intrinsic_define_data(vm, result, "packages", roots[PACKAGES], visible);
    mal_intrinsic_define_data(vm, result, "entry", roots[ENTRY], visible);
    mal_intrinsic_define_data(vm, result, "executable", roots[EXECUTABLE], visible);
    mal_gc_unroot(&span);
    return roots[RESULT];
}

HOST_FUNCTION(host_embedded) {
    HOST_UNUSED;
    MalKey key;
    if (argc < 1 || !mal_vm_value_to_property_key(vm, args[0], &key)) return MAL_VALUE_UNDEFINED;
    MalRealm *compiler = vm->current_realm;
    mal_realm_switch(vm, vm->initial_realm);
    MalPropertyLookup found = mal_object_get_own(mal_poc_graph_files(vm), key);
    i32 module = found.present && mal_value_is_module_namespace_object(found.desc.value)
        ? mal_poc_graph_index(vm, found.desc.value) : -1;
    mal_realm_switch(vm, compiler);
    return module < 0 ? MAL_VALUE_UNDEFINED : mal_value_from_i32(module);
}

/* The namespace of a module as the loader identifies it: by its index, or a built-in's name. */
static MalValue known_namespace(MalVm *vm, MalValue known, bool deferred) {
    if (mal_ops_is_number(known)) return mal_poc_graph_namespace(vm, integer(known), deferred);
    i32 module;
    return mal_poc_graph_builtin(vm, mal_value_to_string(known), &module);
}

HOST_FUNCTION(host_builtin) {
    HOST_UNUSED;
    if (argc < 1 || !mal_value_is_string(args[0])) return MAL_VALUE_UNDEFINED;
    MalRealm *compiler = vm->current_realm;
    mal_realm_switch(vm, vm->initial_realm);
    i32 module;
    MalValue ns = mal_poc_graph_builtin(vm, mal_value_to_string(args[0]), &module);
    mal_realm_switch(vm, compiler);
    if (failed(vm) || mal_value_is_undefined(ns)) return MAL_VALUE_UNDEFINED;
    return module >= 0 ? mal_value_from_i32(module) : args[0];
}

HOST_FUNCTION(host_exports) {
    HOST_UNUSED;
    if (argc < 1) return MAL_VALUE_UNDEFINED;
    MalValue known = mal_ops_is_number(args[0]) ? mal_value_from_i32(integer(args[0])) : args[0];
    MalRealm *compiler = vm->current_realm;
    mal_realm_switch(vm, vm->initial_realm);
    MalValue ns = known_namespace(vm, known, false);
    mal_realm_switch(vm, compiler);
    MalValue result = new_array(vm);
    if (failed(vm) || !mal_value_is_module_namespace_object(ns)) return result;
    const MalModuleNamespaceObject *object = mal_value_to_module_namespace_object(ns);
    for (i32 index = 0; index < object->export_count; index++) {
        const MalModuleNamespaceExport *entry = &object->exports[index];
        // Equal constants of two bindings are not one binding, but one object is.
        char identity[40];
        if (entry->cell != nullptr) snprintf(identity, sizeof identity, "%p", (const void *) entry->cell);
        else if (entry->slot >= 0) snprintf(identity, sizeof identity, "slot %d", entry->slot);
        else if (mal_value_is_object(entry->value))
            snprintf(identity, sizeof identity, "%p", (const void *) mal_value_to_heap_const(entry->value));
        else snprintf(identity, sizeof identity, "%p", (const void *) entry);
        append(result, mal_value_from_string(entry->name));
        append(result, ascii(vm, identity));
    }
    return result;
}

MalValue mal_poc_module_host(MalVm *vm) {
    static const struct {
        const char *name;
        i32 length;
        MalNativeFunctionCallback callback;
    } functions[] = {
        {"program", 0, host_program}, {"directory", 0, host_directory},
        {"probe", 1, host_probe}, {"read", 1, host_read}, {"readManifest", 1, host_read_manifest},
        {"embedded", 1, host_embedded}, {"builtin", 1, host_builtin},
        {"exports", 1, host_exports}, {"globalPaths", 0, host_global_paths},
    };
    MalObject *host = mal_intrinsic_new_object(vm);
    for (usize index = 0; index < countof(functions); index++)
        mal_intrinsic_define_method_n(vm, host, (const byte *) functions[index].name,
            functions[index].length, functions[index].callback);
    return mal_value_from_object(host);
}

bool mal_poc_throw_load_failure(MalVm *vm, MalValue result) {
    if (length_of(result) != 4) return false;
    MalValue tag = element(result, 0);
    if (!mal_value_is_string(tag) || !mal_string_equals_ascii(mal_value_to_string(tag), "error")) return false;
    MalValue message = element(result, 3);
    char *constructor = c_string(element(result, 1));
    char *code = c_string(element(result, 2));
    if (constructor == nullptr || code == nullptr) abort();
    MalIntrinsic prototype = strcmp(constructor, "SyntaxError") == 0 ? MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE
        : strcmp(constructor, "TypeError") == 0 ? MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE
        : strcmp(constructor, "RangeError") == 0 ? MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE
        : MAL_INTRINSIC_ERROR_PROTOTYPE;
    if (code[0] == '\0') {
        mal_vm_throw_error_value(vm, prototype, message);
    } else {
        mal_node_module_throw(vm, prototype, mal_value_to_string(message), code);
    }
    free(constructor);
    free(code);
    return true;
}

/* Performs an operation of the component's module loader. Its `args` hold `count` rooted operands. */
static bool perform(MalVm *vm, const char *operation, const MalValue *operands, i32 count, MalValue *result) {
    MalValue args[5] = {ascii(vm, operation)};
    if (count >= countof(args)) abort();
    memcpy(args + 1, operands, (usize) count * sizeof *args);
    MalRootSpan span;
    mal_gc_root(&span, args, count + 1);
    mal_gc_native_rooted_begin(vm);
    bool called = mal_poc_call_compiler(vm, MAL_POC_MODULE_LOADER_BINDING, args, count + 1, result);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    return called && !mal_poc_throw_load_failure(vm, *result);
}

/* Node lists the modules that led to a `require` that found nothing. */
static void add_require_stack(MalVm *vm, MalValue parent) {
    MalValue code = own(vm, vm->completion.value, "code");
    if (!mal_value_is_string(code) || !mal_string_equals_ascii(mal_value_to_string(code), "MODULE_NOT_FOUND"))
        return;
    MalValue roots[] = {vm->completion.value, new_array(vm), MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    // A program can make a parent of its own children.
    for (i32 depth = 0; depth < 1000 && mal_value_is_object(parent); depth++, parent = own(vm, parent, "parent")) {
        MalValue name = own(vm, parent, "filename");
        if (!mal_value_is_string(name)) name = own(vm, parent, "id");
        if (mal_value_is_string(name)) append(roots[1], name);
    }
    MalString *parts[2];
    roots[2] = own(vm, roots[0], "message");
    for (u32 index = 0; index < length_of(roots[1]) && mal_value_is_string(roots[2]); index++) {
        parts[0] = mal_value_to_string(roots[2]);
        parts[1] = mal_intrinsic_ascii(vm, index == 0 ? "\nRequire stack:\n- " : "\n- ");
        MalString *joined;
        if (!mal_string_new_parts_checked(&vm->heap, parts, 2, &joined)) break;
        roots[2] = mal_value_from_string(joined);
        parts[0] = joined;
        parts[1] = mal_value_to_string(element(roots[1], index));
        if (!mal_string_new_parts_checked(&vm->heap, parts, 2, &joined)) break;
        roots[2] = mal_value_from_string(joined);
    }
    MalObject *error = mal_value_to_object(roots[0]);
    mal_intrinsic_define_data(vm, error, "message", roots[2], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, error, "requireStack", roots[1], visible);
    mal_gc_unroot(&span);
}

static MalValue directory_of(MalVm *vm, MalValue path) {
    MalString *text = mal_value_to_string(path);
    usize end = mal_string_length(text);
    while (end > 0 && mal_string_code_unit_at(text, end - 1) != '/') end--;
    if (end == 0) return ascii(vm, ".");
    return mal_value_from_string(mal_string_new_slice(&vm->heap, text, 0, end == 1 ? 1 : end - 1));
}

static MalValue loader_require(MalVm *vm, MalValue request, MalValue from, MalValue parent);

/* Checks the operand of a `require` and gives a built-in the program links. */
static bool require_builtin(MalVm *vm, MalValue id, MalValue *exports) {
    *exports = MAL_VALUE_UNDEFINED;
    if (!mal_value_is_string(id)) {
        mal_node_throw_invalid_arg_type(vm, "id", "of type string", id);
        return true;
    }
    if (mal_string_length(mal_value_to_string(id)) == 0) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The argument 'id' must be a non-empty string. Received ''", "ERR_INVALID_ARG_VALUE");
        return true;
    }
    *exports = mal_node_module_get_linked(vm, mal_value_to_string(id));
    return failed(vm) || !mal_value_is_undefined(*exports);
}

/* The `require` of a loaded file: its module object and the URL that identifies its code. */
HOST_FUNCTION(loaded_require) {
    HOST_UNUSED;
    MalValue id = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    MalValue exports;
    if (require_builtin(vm, id, &exports)) return exports;
    MalNativeFunctionObject *require = mal_value_to_native_function_object(callee);
    return loader_require(vm, id, mal_native_function_object_get_slot(require, 1),
        mal_native_function_object_get_slot(require, 0));
}

static MalValue new_require(MalVm *vm, MalValue module, MalValue url, MalValue directory) {
    MalValue slots[] = {module, url};
    MalValue require = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "require"), 1, loaded_require, slots, countof(slots)));
    MalRootSpan span;
    mal_gc_root(&span, &require, 1);
    mal_intrinsic_define_data(vm, mal_value_to_object(require), "main",
        vm->intrinsics[MAL_INTRINSIC_CJS_MAIN_MODULE], visible);
    mal_node_module_add_require_resolve(vm, require, directory, MAL_VALUE_UNDEFINED, module, url);
    mal_gc_unroot(&span);
    return require;
}

/*
 * Module.prototype._compile: runs `text` as the CommonJS file `path`. Its plan may leave the
 * cache at once, since the functions it creates hold the registration that runs them.
 */
static MalValue compile_module(MalVm *vm, MalValue module, MalValue text, MalValue path) {
    enum { EXPORTS, REQUIRE, MODULE, PATH, DIRECTORY, ARGUMENTS,
        TEXT = ARGUMENTS, URL, REGISTRATION, WRAPPER, ROOTS };
    MalValue roots[ROOTS];
    for (i32 index = 0; index < ROOTS; index++) roots[index] = MAL_VALUE_UNDEFINED;
    roots[MODULE] = module;
    roots[PATH] = path;
    roots[TEXT] = text;
    MalRootSpan span;
    mal_gc_root(&span, roots, ROOTS);
    MalValue result = MAL_VALUE_UNDEFINED;
    if (!perform(vm, "fileUrl", &roots[PATH], 1, &roots[URL])) goto done;
    MalRuntimeRequest request = {
        .goal = MAL_RUNTIME_GOAL_COMMONJS, .text = text, .parameters = path, .layout = MAL_VALUE_UNDEFINED,
    };
    mal_gc_native_rooted_begin(vm);
    MalPortablePlan *plan = mal_poc_compile(vm, &request, nullptr);
    mal_gc_native_rooted_end(vm);
    if (plan == nullptr) goto done;
    MalPortableBinding *binding;
    const char *error = mal_portable_register(vm, plan, &binding, &roots[REGISTRATION]);
    mal_portable_plan_release(plan);
    if (error != nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) error);
        goto done;
    }
    mal_poc_set_portable_importer(roots[REGISTRATION], roots[URL]);
    roots[WRAPPER] = mal_portable_run(vm, binding);
    if (failed(vm)) goto done;
    roots[DIRECTORY] = directory_of(vm, path);
    roots[REQUIRE] = new_require(vm, module, roots[URL], roots[DIRECTORY]);
    if (!mal_vm_get_property(vm, module, mal_intrinsic_string_key(vm, "exports"), &roots[EXPORTS])) goto done;
    mal_gc_native_rooted_begin(vm);
    MalCompletion completion = mal_vm_call_value(vm, roots[WRAPPER], roots[EXPORTS], roots, ARGUMENTS);
    mal_gc_native_rooted_end(vm);
    if (completion.kind != MAL_COMPLETION_THROW) result = completion.value;
done:
    mal_gc_unroot(&span);
    return result;
}

/* Node names the file in the error of JSON it cannot parse. */
static void name_json_error(MalVm *vm, MalValue path) {
    MalValue message = own(vm, vm->completion.value, "message");
    if (!mal_value_is_string(message)) return;
    MalString *parts[] = {mal_value_to_string(path), mal_intrinsic_ascii(vm, ": "), mal_value_to_string(message)};
    MalString *joined;
    if (mal_string_new_parts_checked(&vm->heap, parts, countof(parts), &joined))
        mal_intrinsic_define_data(vm, mal_value_to_object(vm->completion.value), "message",
            mal_value_from_string(joined), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

static MalValue load_graph(MalVm *vm, MalValue request, MalValue from, const char *type);

/* The value of a JSON module. */
static MalValue parse_json(MalVm *vm, MalValue text, MalValue path) {
    MalValue value = mal_builtin_json_parse_intrinsic(vm, text);
    if (!failed(vm)) return value;
    name_json_error(vm, path);
    return MAL_VALUE_UNDEFINED;
}

/* Runs a file that `require.cache` lacks as the module object `module`. */
static void run_file(MalVm *vm, MalValue path, const char *kind, MalValue module, MalValue parent) {
    MalKey exports = mal_intrinsic_string_key(vm, "exports");
    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    if (strcmp(kind, "module") == 0) {
        if (perform(vm, "fileUrl", &path, 1, &roots[0]))
            roots[1] = load_graph(vm, roots[0], MAL_VALUE_UNDEFINED, "");
        if (!failed(vm)) roots[0] = mal_poc_graph_require(vm, roots[1], path, parent);
        if (!failed(vm)) mal_vm_set_property(vm, module, exports, roots[0], module);
    } else {
        int error;
        roots[0] = read_text(vm, path, &error);
        if (!failed(vm) && !mal_value_is_string(roots[0])) {
            char *name = c_string(path);
            mal_node_throw_errno(vm, error, "open", name, nullptr);
            free(name);
        } else if (!failed(vm) && strcmp(kind, "json") == 0) {
            roots[0] = parse_json(vm, roots[0], path);
            if (!failed(vm)) mal_vm_set_property(vm, module, exports, roots[0], module);
        } else if (!failed(vm)) {
            (void) compile_module(vm, module, roots[0], path);
        }
    }
    mal_gc_unroot(&span);
}

/* Module._load for a file on the disk that is no module of the program. */
static MalValue load_file(MalVm *vm, MalValue path, const char *kind, MalValue parent, bool main) {
    MalKey exports = mal_intrinsic_string_key(vm, "exports");
    MalValue roots[] = {path, parent, table_get(vm, MAL_MODULE_LOADER_CACHE, path), MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED};
    enum { MODULE = 2, RESULT, SCRATCH };
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    if (mal_value_is_object(roots[MODULE])) {
        if (mal_vm_cjs_add_child(vm, parent, roots[MODULE], true))
            mal_vm_get_property(vm, roots[MODULE], exports, &roots[RESULT]);
        goto done;
    }
    if (strcmp(kind, "addon") == 0) {
        mal_node_module_throw_addon(vm, path);
        goto done;
    }
    roots[SCRATCH] = directory_of(vm, path);
    roots[MODULE] = mal_vm_cjs_new_module(vm, path, roots[SCRATCH], parent, main, 0);
    if (main) vm->intrinsics[MAL_INTRINSIC_CJS_MAIN_MODULE] = roots[MODULE];
    roots[SCRATCH] = mal_node_module_paths(vm, roots[SCRATCH]);
    if (failed(vm)) goto done;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[MODULE]), "paths", roots[SCRATCH], visible);
    if (!mal_vm_cjs_add_child(vm, parent, roots[MODULE], false)) goto done;
    // A cycle finds the exports so far, but Node refuses one through an ES module.
    bool module = strcmp(kind, "module") == 0;
    if (!module) table_set(vm, MAL_MODULE_LOADER_CACHE, path, roots[MODULE]);
    if (!failed(vm)) run_file(vm, path, kind, roots[MODULE], parent);
    if (failed(vm)) {
        table_delete(vm, MAL_MODULE_LOADER_CACHE, path);
        mal_vm_cjs_remove_child(vm, parent, roots[MODULE]);
        goto done;
    }
    if (module) table_set(vm, MAL_MODULE_LOADER_CACHE, path, roots[MODULE]);
    mal_vm_set_property(vm, roots[MODULE], mal_intrinsic_string_key(vm, "loaded"), MAL_VALUE_TRUE, roots[MODULE]);
    mal_vm_get_property(vm, roots[MODULE], exports, &roots[RESULT]);
done:
    mal_gc_unroot(&span);
    return failed(vm) ? MAL_VALUE_UNDEFINED : roots[RESULT];
}

static MalRealm *enter_program(MalVm *vm) {
    MalRealm *caller = vm->current_realm;
    mal_realm_switch(vm, vm->initial_realm);
    return caller;
}

/* Names what `request` resolves to for every importer in the directory of `from`. */
static MalValue resolution_key(MalVm *vm, MalValue request, MalValue from) {
    if (!mal_value_is_string(from)) return MAL_VALUE_UNDEFINED;
    MalString *importer = mal_value_to_string(from);
    usize end = mal_string_length(importer);
    while (end > 0 && mal_string_code_unit_at(importer, end - 1) != '/') end--;
    MalValue directory = mal_value_from_string(mal_string_new_slice(&vm->heap, importer, 0, end));
    MalRootSpan span;
    mal_gc_root(&span, &directory, 1);
    static const c16 separator = 0;
    MalString *parts[] = {mal_value_to_string(directory), mal_string_new_copy(&vm->heap, &separator, 1),
        mal_value_to_string(request)};
    MalString *key;
    bool made = mal_string_new_parts_checked(&vm->heap, parts, countof(parts), &key);
    mal_gc_unroot(&span);
    return made ? mal_value_from_string(key) : MAL_VALUE_UNDEFINED;
}

/*
 * The exports `require.cache` has for what a request resolved to before, without a look at
 * the disk. False leaves it to the resolver, also when a module the program holds has
 * different entries under its two paths.
 */
static bool require_resolved(MalVm *vm, MalValue found, MalValue parent, MalValue *exports) {
    MalValue held = element(found, 2);
    MalValue module = table_get(vm, MAL_MODULE_LOADER_CACHE, element(found, 0));
    if (!mal_value_is_object(module) || (mal_value_is_string(held) &&
            table_get(vm, MAL_MODULE_LOADER_CACHE, held) != module)) return false;
    MalRootSpan span;
    mal_gc_root(&span, &module, 1);
    if (mal_vm_cjs_add_child(vm, parent, module, true))
        mal_vm_get_property(vm, module, mal_intrinsic_string_key(vm, "exports"), exports);
    mal_gc_unroot(&span);
    return true;
}

static MalValue loader_require(MalVm *vm, MalValue request, MalValue from, MalValue parent) {
    enum { REQUEST, FROM, PARENT, FOUND, RESULT, KEY, ROOTS };
    MalValue roots[ROOTS] = {request, from, parent, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, ROOTS);
    MalRealm *caller = enter_program(vm);
    roots[KEY] = resolution_key(vm, request, from);
    if (failed(vm)) goto done;
    if (mal_value_is_string(roots[KEY])) roots[FOUND] = table_get(vm, MAL_MODULE_LOADER_RESOLVED, roots[KEY]);
    if (mal_value_is_array_object(roots[FOUND])) {
        if (require_resolved(vm, roots[FOUND], parent, &roots[RESULT])) goto done;
        // Without its entry the same file runs again, as in Node, whatever the request would find now.
        roots[REQUEST] = element(roots[FOUND], 0);
    }
    if (!perform(vm, "resolveRequire", roots, 2, &roots[FOUND])) {
        if (failed(vm)) add_require_stack(vm, parent);
        goto done;
    }
    MalValue path = element(roots[FOUND], 0);
    MalValue held = element(roots[FOUND], 2);
    if (length_of(roots[FOUND]) == 1) {
        i32 module;
        MalValue ns = mal_poc_graph_builtin(vm, mal_value_to_string(path), &module);
        if (!failed(vm)) mal_vm_get_property(vm, ns, mal_intrinsic_string_key(vm, "default"), &roots[RESULT]);
        goto done;
    }
    if (mal_value_is_string(roots[KEY])) table_set(vm, MAL_MODULE_LOADER_RESOLVED, roots[KEY], roots[FOUND]);
    if (failed(vm)) goto done;
    if (mal_value_is_string(held)) {
        if (!mal_string_equals(mal_value_to_string(path), mal_value_to_string(held)) &&
            mal_value_is_undefined(table_get(vm, MAL_MODULE_LOADER_FOUND, held))) {
            table_set(vm, MAL_MODULE_LOADER_FOUND, held, path);
            MalValue cached = table_get(vm, MAL_MODULE_LOADER_CACHE, held);
            if (!mal_value_is_undefined(cached)) table_set(vm, MAL_MODULE_LOADER_CACHE, path, cached);
        }
        if (!failed(vm) && !mal_poc_graph_require_file(vm, held, parent, &roots[RESULT])) abort();
        goto done;
    }
    char *kind = c_string(element(roots[FOUND], 1));
    if (kind == nullptr) abort();
    roots[RESULT] = load_file(vm, path, kind, parent, false);
    free(kind);
done:
    mal_realm_switch(vm, caller);
    mal_gc_unroot(&span);
    return failed(vm) ? MAL_VALUE_UNDEFINED : roots[RESULT];
}

static MalValue loader_resolve(MalVm *vm, MalValue request, MalValue from, MalValue paths) {
    MalValue roots[] = {request, from, paths, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    if (!perform(vm, "resolveRequire", roots, 3, &roots[3]) && failed(vm)) add_require_stack(vm, MAL_VALUE_UNDEFINED);
    mal_gc_unroot(&span);
    return failed(vm) ? MAL_VALUE_UNDEFINED : element(roots[3], 0);
}

static MalValue loader_resolve_url(MalVm *vm, MalValue specifier, MalValue from) {
    MalValue roots[] = {specifier, from, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    (void) perform(vm, "resolveUrl", roots, 2, &roots[2]);
    mal_gc_unroot(&span);
    return failed(vm) ? MAL_VALUE_UNDEFINED : roots[2];
}

/*
 * The body of a CommonJS file that an ES module imports: runs it and copies its exports to
 * the bindings Node's lexer found, as Node does. Its slots hold the path, the bindings,
 * their names, of which the first two are `default` and `module.exports`, and whether a
 * worker starts with it.
 */
HOST_FUNCTION(evaluate_commonjs) {
    HOST_UNUSED;
    MalNativeFunctionObject *body = mal_value_to_native_function_object(callee);
    MalEnv *bindings = (MalEnv *) mal_value_to_heap(mal_native_function_object_get_slot(body, 1));
    MalValue names = mal_native_function_object_get_slot(body, 2);
    MalValue exports = load_file(vm, mal_native_function_object_get_slot(body, 0), "commonjs", MAL_VALUE_UNDEFINED,
        mal_native_function_object_get_slot(body, 3) == MAL_VALUE_TRUE);
    if (failed(vm)) return MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, &exports, 1);
    for (u32 index = 0; index < length_of(names); index++) {
        MalValue value = index < 2 ? exports : MAL_VALUE_UNDEFINED;
        MalKey key;
        if (index >= 2 && mal_value_is_object(exports) &&
            mal_vm_value_to_property_key(vm, element(names, index), &key)) {
            bool present;
            MalPropertyDesc property;
            if (mal_vm_get_own_property(vm, exports, key, &present, &property) && present)
                (void) mal_vm_get_property(vm, exports, key, &value);
            // Node leaves the binding of an export whose getter throws undefined.
            if (failed(vm)) {
                if (mal_gc_poll_termination(vm)) break;
                vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
                value = MAL_VALUE_UNDEFINED;
            }
        }
        mal_env_slot_store(bindings, (i32) index, value);
        mal_gc_card(&bindings->header, value);
    }
    mal_gc_unroot(&span);
    return MAL_VALUE_UNDEFINED;
}

/* The fields of a `LoadedModule`; see module-loader.ts. */
enum { MODULE_URL, MODULE_PATH, MODULE_KIND, MODULE_IMAGE, MODULE_REQUESTS, MODULE_CELLS, MODULE_EXPORTS,
    MODULE_TEXT };

/*
 * What an added module's exports read, in `launched` by its place in the load: of an ES
 * module what its launcher returned, of a CommonJS file its bindings, of JSON its value.
 */
static MalValue launch_module(MalVm *vm, MalValue module) {
    MalValue kind = element(module, MODULE_KIND);
    MalValue image = element(module, MODULE_IMAGE);
    MalValue exports = element(module, MODULE_EXPORTS);
    if (mal_value_is_string(element(module, MODULE_TEXT)))
        return parse_json(vm, element(module, MODULE_TEXT), element(module, MODULE_PATH));
    if (mal_string_equals_ascii(mal_value_to_string(kind), "json"))
        return load_file(vm, element(module, MODULE_PATH), "json", MAL_VALUE_UNDEFINED, false);
    if (mal_value_is_undefined(image))
        return mal_value_from_heap(&mal_env_new_detached(
            vm, (i32) (length_of(exports) / 4), MAL_VALUE_EMPTY)->header);
    MalTypedArraySpan bytes;
    if (!mal_value_is_typed_array_object(image) ||
        !mal_typed_array_object_fixed_span(mal_value_to_typed_array_object(image), &bytes)) abort();
    MalPortablePlan *plan;
    const char *error = mal_portable_plan_load(bytes.data, bytes.length, vm, &plan);
    MalPortableBinding *binding;
    MalValue registration = MAL_VALUE_UNDEFINED;
    if (error == nullptr) {
        error = mal_portable_register_module(vm, plan, &binding, &registration);
        mal_portable_plan_release(plan);
    }
    if (error != nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) error);
        return MAL_VALUE_UNDEFINED;
    }
    append(mal_module_loader_value(vm, MAL_MODULE_LOADER_REGISTRATIONS), registration);
    mal_poc_set_portable_importer(registration, element(module, MODULE_URL));
    return mal_portable_run(vm, binding);
}

static MalValue module_body(MalVm *vm, MalValue module, MalValue launched, i32 index) {
    if (mal_value_is_array_object(launched) && !mal_value_is_undefined(element(module, MODULE_IMAGE)))
        return element(launched, 0);
    if (!mal_string_equals_ascii(mal_value_to_string(element(module, MODULE_KIND)), "commonjs"))
        return MAL_VALUE_UNDEFINED;
    MalValue exports = element(module, MODULE_EXPORTS);
    MalValue names = new_array(vm);
    MalString *url = mal_value_to_string(element(module, MODULE_URL));
    bool main = vm->worker_module_url != nullptr && mal_string_equals_ascii(url, vm->worker_module_url);
    MalValue slots[] = {element(module, MODULE_PATH), launched, names, mal_value_new_boolean(main)};
    MalRootSpan span;
    mal_gc_root(&span, slots, countof(slots));
    for (u32 place = 0; place < length_of(exports) / 4; place++) append(names, MAL_VALUE_UNDEFINED);
    for (u32 at = 0; at < length_of(exports); at += 4) {
        if (integer(element(exports, at + 2)) != index) abort();
        mal_array_object_store(mal_value_to_array_object(names),
            mal_key_index((u32) integer(element(exports, at + 3))), element(exports, at));
    }
    MalValue body = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, ""), evaluate_commonjs, slots, countof(slots)));
    mal_gc_unroot(&span);
    return body;
}

/* An export of a module of this load, read from what it launched. */
static void own_export(MalVm *vm, MalModuleNamespaceExport *entry, MalValue module, MalValue launched, i32 place) {
    if (!mal_value_is_undefined(element(module, MODULE_IMAGE))) {
        MalValue owner = element(launched, 2 + 2 * (u32) place);
        MalValue slot = element(launched, 3 + 2 * (u32) place);
        if (mal_value_is_undefined(slot)) {
            entry->value = owner;
            return;
        }
        i32 encoded = integer(slot);
        entry->hoisted = encoded < 0;
        entry->cell = mal_poc_graph_cell(vm, owner, encoded < 0 ? ~encoded : encoded);
        if (entry->cell == nullptr) abort();
    } else if (mal_string_equals_ascii(mal_value_to_string(element(module, MODULE_KIND)), "json")) {
        entry->value = launched;
    } else {
        entry->cell = (const MalValue *) &((MalEnv *) mal_value_to_heap(launched))->slots[place];
    }
}

static void link_exports(MalVm *vm, MalValue ns, MalValue module, MalValue modules, MalValue launched, i32 first) {
    MalValue fields = element(module, MODULE_EXPORTS);
    i32 count = (i32) (length_of(fields) / 4);
    MalModuleNamespaceExport *exports = calloc((usize) count + 1, sizeof *exports);
    if (exports == nullptr) abort();
    for (i32 index = 0; index < count; index++) {
        u32 at = 4 * (u32) index;
        MalModuleNamespaceExport *entry = &exports[index];
        MalValue kind = element(fields, at + 1);
        MalValue known = element(fields, at + 2);
        MalValue last = element(fields, at + 3);
        entry->slot = -1;
        entry->value = MAL_VALUE_UNDEFINED;
        if (mal_string_equals_ascii(mal_value_to_string(kind), "own")) {
            u32 place = (u32) (integer(known) - first);
            own_export(vm, entry, element(modules, place + 1), element(launched, place), integer(last));
        } else if (mal_string_equals_ascii(mal_value_to_string(kind), "namespace")) {
            entry->value = known_namespace(vm, known, last == MAL_VALUE_TRUE);
        } else {
            MalValue source = known_namespace(vm, known, false);
            if (!mal_value_is_module_namespace_object(source)) abort();
            const MalModuleNamespaceObject *object = mal_value_to_module_namespace_object(source);
            i32 found = 0;
            while (found < object->export_count &&
                !mal_string_equals(object->exports[found].name, mal_value_to_string(last))) found++;
            if (found == object->export_count) abort();
            *entry = object->exports[found];
        }
        entry->name = mal_value_to_string(element(fields, at));
        mal_gc_card(&mal_value_to_module_namespace_object(ns)->object.header, element(fields, at));
        mal_gc_card(&mal_value_to_module_namespace_object(ns)->object.header, entry->value);
    }
    MalModuleNamespaceObject *object = mal_value_to_module_namespace_object(ns);
    object->exports = exports;
    object->export_count = count;
}

/* Adds what a load returned to the graph, and returns the namespace of what it was for. */
static MalValue commit_load(MalVm *vm, MalValue modules) {
    i32 first = mal_poc_graph_count(vm);
    u32 count = length_of(modules) - 1;
    MalValue roots[] = {modules, new_array(vm), new_array(vm), MAL_VALUE_UNDEFINED};
    enum { LAUNCHED = 1, NAMESPACES, SCRATCH };
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    // What can fail comes before the first change of the graph.
    for (u32 index = 0; index < count; index++) {
        roots[SCRATCH] = launch_module(vm, element(modules, index + 1));
        if (failed(vm)) goto done;
        append(roots[LAUNCHED], roots[SCRATCH]);
    }
    for (u32 index = 0; index < count; index++) {
        MalValue module = element(modules, index + 1);
        roots[SCRATCH] = module_body(vm, module, element(roots[LAUNCHED], index), first + (i32) index);
        MalValue requests = new_array(vm);
        for (u32 at = 0; at < length_of(element(module, MODULE_REQUESTS)); at++)
            append(requests, mal_value_from_i32(integer(element(element(module, MODULE_REQUESTS), at))));
        MalValue ns = mal_poc_graph_add(vm, (MalPocAddedModule) {.body = roots[SCRATCH], .requests = requests});
        append(roots[NAMESPACES], ns);
    }
    for (u32 index = 0; index < count; index++)
        link_exports(vm, element(roots[NAMESPACES], index), element(modules, index + 1), modules,
            roots[LAUNCHED], first);
    for (u32 index = 0; index < count; index++) {
        MalValue module = element(modules, index + 1);
        MalValue cells = element(module, MODULE_CELLS);
        for (u32 at = 0; at < length_of(cells); at += 3)
            mal_poc_graph_set_cell(vm, element(element(roots[LAUNCHED], index), 0),
                integer(element(cells, at)),
                known_namespace(vm, element(cells, at + 1), element(cells, at + 2) == MAL_VALUE_TRUE));
    }
    for (u32 index = 0; index < count && !failed(vm); index++) {
        if (mal_value_is_undefined(element(element(modules, index + 1), MODULE_IMAGE))) continue;
        MalValue instantiate = element(element(roots[LAUNCHED], index), 1);
        if (!mal_value_is_undefined(instantiate))
            mal_vm_call_value(vm, instantiate, MAL_VALUE_UNDEFINED, nullptr, 0);
    }
done:
    mal_gc_unroot(&span);
    return failed(vm) ? MAL_VALUE_UNDEFINED : known_namespace(vm, element(modules, 0), false);
}

static MalValue load_graph(MalVm *vm, MalValue request, MalValue from, const char *type) {
    MalValue roots[] = {request, mal_value_is_string(from) ? from : MAL_VALUE_UNDEFINED,
        ascii(vm, type), mal_value_from_i32(mal_poc_graph_count(vm)), MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalValue ns = perform(vm, "load", roots, 4, &roots[4]) ? commit_load(vm, roots[4]) : MAL_VALUE_UNDEFINED;
    mal_gc_unroot(&span);
    return ns;
}

/* The caller is a job or the program's launcher instead of a native function. */
static MalValue loader_import(MalVm *vm, MalValue request, MalValue from, const char *type) {
    vm->gc_native_frames++;
    MalRealm *caller = enter_program(vm);
    MalValue ns = load_graph(vm, request, from, type);
    mal_realm_switch(vm, caller);
    vm->gc_native_frames--;
    return ns;
}

static MalValue loader_cached(MalVm *vm, MalValue path, MalValue current) {
    MalValue entry = table_get(vm, MAL_MODULE_LOADER_CACHE, path);
    MalValue found = table_get(vm, MAL_MODULE_LOADER_FOUND, path);
    if (mal_value_is_undefined(entry) || !mal_value_is_string(found) || entry != current) return entry;
    return table_get(vm, MAL_MODULE_LOADER_CACHE, found);
}

static void loader_enter(MalVm *vm, MalValue path, MalValue module) {
    table_set(vm, MAL_MODULE_LOADER_CACHE, path, module);
    MalValue found = table_get(vm, MAL_MODULE_LOADER_FOUND, path);
    if (mal_value_is_string(found)) table_set(vm, MAL_MODULE_LOADER_CACHE, found, module);
}

static void loader_drop(MalVm *vm, MalValue path) {
    MalCompletion pending = vm->completion;
    MalValue found = table_get(vm, MAL_MODULE_LOADER_FOUND, path);
    vm->completion = pending;
    table_delete(vm, MAL_MODULE_LOADER_CACHE, path);
    if (mal_value_is_string(found)) table_delete(vm, MAL_MODULE_LOADER_CACHE, found);
}

static const MalModuleLoader loader = {
    .require = loader_require,
    .import = loader_import,
    .resolve = loader_resolve,
    .resolve_url = loader_resolve_url,
    .cached = loader_cached,
    .enter = loader_enter,
    .drop = loader_drop,
};

/* What names a module object to the resolver: its file, or nothing for one without. */
static MalValue module_file(MalVm *vm, MalValue module) {
    MalValue filename = own(vm, module, "filename");
    return mal_value_is_string(filename) ? filename : MAL_VALUE_UNDEFINED;
}

HOST_FUNCTION(module_require) {
    HOST_UNUSED;
    MalValue id = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    MalValue exports;
    if (require_builtin(vm, id, &exports)) return exports;
    return loader_require(vm, id, module_file(vm, receiver), receiver);
}

HOST_FUNCTION(module_compile) {
    HOST_UNUSED;
    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalValue result = MAL_VALUE_UNDEFINED;
    for (i32 index = 0; index < 2; index++) {
        MalString *text;
        if (!mal_vm_to_string(vm, index < argc ? args[index] : MAL_VALUE_UNDEFINED, &text)) goto done;
        roots[index] = mal_value_from_string(text);
    }
    if (!mal_value_is_object(receiver))
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "_compile needs a module object");
    else result = compile_module(vm, receiver, roots[0], roots[1]);
done:
    mal_gc_unroot(&span);
    return result;
}

/* Module._load(request, parent) */
HOST_FUNCTION(module_load) {
    HOST_UNUSED;
    MalValue id = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    MalValue parent = argc > 1 && mal_value_is_object(args[1]) ? args[1] : MAL_VALUE_UNDEFINED;
    MalValue exports;
    if (require_builtin(vm, id, &exports)) return exports;
    return loader_require(vm, id, module_file(vm, parent), parent);
}

/* Module._resolveFilename(request, parent, isMain, options) */
HOST_FUNCTION(module_resolve_filename) {
    HOST_UNUSED;
    MalValue id = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    MalValue parent = argc > 1 ? args[1] : MAL_VALUE_UNDEFINED;
    MalValue paths = MAL_VALUE_UNDEFINED;
    if (!mal_value_is_string(id)) {
        mal_node_throw_invalid_arg_type(vm, "request", "of type string", id);
        return MAL_VALUE_UNDEFINED;
    }
    if (argc > 3 && mal_value_is_object(args[3]) &&
        !mal_vm_get_property(vm, args[3], mal_intrinsic_string_key(vm, "paths"), &paths)) return MAL_VALUE_UNDEFINED;
    return loader_resolve(vm, id, module_file(vm, parent),
        mal_value_is_array_object(paths) ? paths : MAL_VALUE_UNDEFINED);
}

void mal_poc_install_module_loader(MalVm *vm) {
    MalValue state[MAL_MODULE_LOADER_SLOTS];
    for (i32 slot = 0; slot < MAL_MODULE_LOADER_SLOTS; slot++) state[slot] = MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, state, countof(state));
    MalValue constructor = vm->intrinsics[MAL_INTRINSIC_NODE_MODULE_API_MODULE];
    state[MAL_MODULE_LOADER_CACHE] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    state[MAL_MODULE_LOADER_FOUND] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    state[MAL_MODULE_LOADER_RESOLVED] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    state[MAL_MODULE_LOADER_PROTOTYPE] = mal_value_is_object(constructor)
        ? mal_vm_function_prototype(vm, constructor) : mal_value_from_object(mal_intrinsic_new_object(vm));
    state[MAL_MODULE_LOADER_RECORDS] = new_array(vm);
    state[MAL_MODULE_LOADER_REGISTRATIONS] = new_array(vm);
    MalObject *prototype = mal_value_to_object(state[MAL_MODULE_LOADER_PROTOTYPE]);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "require", 1, module_require);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "_compile", 2, module_compile);
    if (mal_value_is_object(constructor)) {
        MalObject *module = mal_value_to_object(constructor);
        mal_intrinsic_define_method_n(vm, module, (const byte *) "_load", 3, module_load);
        mal_intrinsic_define_method_n(vm, module, (const byte *) "_resolveFilename", 4, module_resolve_filename);
        mal_intrinsic_define_data(vm, module, "_cache", state[MAL_MODULE_LOADER_CACHE], visible);
    }
    if (!mal_value_is_native_function_object(vm->intrinsics[MAL_INTRINSIC_CREATE_IMPORT_META_RESOLVE]))
        mal_host_install_import_meta(vm, nullptr, 0, &vm->launch);
    vm->module_loader_state = mal_value_from_array_object(mal_array_object_new_from_values(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), state, countof(state)));
    vm->module_loader = &loader;
    mal_gc_unroot(&span);
}
