#pragma once

#include "vm.h"

/** The Node.js release whose API surface the runtime reports, without the leading "v". */
#define MAL_NODE_COMPAT_VERSION "26.13.0"

/** Publish a Node module's default object and requested named exports. */
void mal_node_module_publish(
    MalVm *vm, const char *id, const MalHostInstallSlot *slots, i32 count, MalValue module);

typedef enum MalNodeSurfaceKind {
    MAL_NODE_SURFACE_ALIAS,
    MAL_NODE_SURFACE_FUNCTION,
    MAL_NODE_SURFACE_NUMBER,
    MAL_NODE_SURFACE_BOOLEAN,
    MAL_NODE_SURFACE_STRING,
    MAL_NODE_SURFACE_NULL,
} MalNodeSurfaceKind;

typedef struct MalNodeSurfaceMember {
    const char *owner;
    const char *key;
    MalNodeSurfaceKind kind;
    const char *text;
    i32 arity;
    const char *message;
    f64 number;
    // Zero for the flags of an ordinary export: writable, enumerable and configurable.
    MalPropertyFlags flags;
} MalNodeSurfaceMember;

void mal_node_module_publish_surface(MalVm *vm, const char *id,
    const MalHostInstallSlot *slots, i32 count, MalValue module,
    const MalNodeSurfaceMember *members, usize member_count);

#include "generated/node_builtin_surface.inc"

#define MAL_NODE_MODULE_PUBLISH(vm, id, slots, count, module, installer) do { \
    static const MalNodeSurfaceMember members[] = { MAL_NODE_SURFACE_##installer }; \
    mal_node_module_publish_surface(vm, id, slots, count, module, members, countof(members)); \
} while (false)

bool mal_node_module_install_cached(
    MalVm *vm, const char *id, const MalHostInstallSlot *slots, i32 count);

MalValue mal_node_module_get_cached(MalVm *vm, const char *id);
MalValue mal_node_module_get_complete(MalVm *vm, const char *id);
void mal_node_module_export(MalVm *vm, const MalHostInstallSlot *slots, i32 count, MalValue module);

typedef void (*MalNodeExportInstaller)(MalVm *vm, MalObject *module);

void mal_node_module_install_selected(
    MalVm *vm, const char *id, const MalHostInstallSlot *slots, i32 count,
    const MalNodeExportInstaller *exports, usize export_count);

#define MAL_NODE_EXPORT_INSTALL(symbol, key, define, ...) \
    define(vm, module, key __VA_OPT__(,) __VA_ARGS__);
#define MAL_NODE_EXPORT_DECLARE(symbol, key, define, ...) \
    void mal_node_export_##symbol(MalVm *vm, MalObject *module) { \
        MAL_NODE_EXPORT_INSTALL(symbol, key, define, __VA_ARGS__) \
    }
#define MAL_DEFINE_NODE_EXPORTS(id, exports) exports(MAL_NODE_EXPORT_DECLARE)

/* Formatting and other native consumers can observe a module's public exports. */
#define MAL_NODE_MODULE_EXPORT_KEY(id, key) key

/* Brand checks node:crypto registers in each isolate that installs it, so util.types can
 * recognize its objects without linking it; before that the isolate holds no KeyObject or
 * CryptoKey. */
typedef bool (*MalNodeBrandCheck)(MalValue value);
extern MAL_ISOLATE_LOCAL MalNodeBrandCheck mal_node_key_object_brand;
extern MAL_ISOLATE_LOCAL MalNodeBrandCheck mal_node_crypto_key_brand;

/** NodeError classes format their code in strings and stack traces. */
MalValue mal_node_code_error(MalVm *vm, MalIntrinsic prototype, const char *message, const char *code);
void mal_node_throw_code(MalVm *vm, MalIntrinsic prototype, const char *message, const char *code);

/** mal_node_throw_code with a message the engine already holds as a string. */
void mal_node_throw_code_string(
    MalVm *vm, MalIntrinsic prototype, MalString *message, const char *code);

/** Native binding and system errors carry an enumerable code on a regular Error subclass. */
MalValue mal_node_plain_code_error(MalVm *vm, MalIntrinsic prototype, const char *message, const char *code);
void mal_node_throw_plain_code(MalVm *vm, MalIntrinsic prototype, const char *message, const char *code);
void mal_node_throw_plain_code_string(MalVm *vm, MalIntrinsic prototype, MalString *message, const char *code);

/** Node's ERR_INVALID_URL for `input`, with the `base` it was resolved against unless that is
 * undefined. */
void mal_node_throw_invalid_url(MalVm *vm, MalValue input, MalValue base);

/** Node's "Received ..." clause for `value`, as ERR_INVALID_ARG_TYPE renders it. */
bool mal_node_describe_received(MalVm *vm, MalValue value, char *out, usize capacity);

/** util.inspect() of a string as ERR_INVALID_ARG_VALUE's "Received ..." clause renders it,
 * escaping control characters and cut to 128 characters. */
void mal_node_inspect_string(MalString *string, char *out, usize capacity);

/** ERR_INVALID_ARG_TYPE; `expected` is the phrase after "must be", such as "of type number". */
void mal_node_throw_invalid_arg_type(
    MalVm *vm, const char *name, const char *expected, MalValue actual);

/** ERR_OUT_OF_RANGE; `range` is the phrase after "It must be", such as ">= 0 and <= 3". */
void mal_node_throw_out_of_range(MalVm *vm, const char *name, const char *range, MalValue actual);

/** Symbol.for(key), registering it on first use. */
MalValue mal_node_registered_symbol(MalVm *vm, const char *key);

/** Symbol.for("nodejs.util.inspect.custom"), the key of custom util.inspect hooks. */
MalValue mal_node_inspect_custom_symbol(MalVm *vm);

/** Node's AbortError ("The operation was aborted", code ABORT_ERR), returned unthrown, with
 * `cause` unless that is undefined. */
MalValue mal_node_abort_error(MalVm *vm, MalValue cause);

/* Socket syscall failure as exposed by Node. A missing address omits the endpoint,
 * and port zero omits the port property and message suffix. */
MalValue mal_node_socket_error(MalVm *vm, int err, const char *syscall, const char *address, u16 port);

/** Node's validateNumber: a number primitive, without coercion. */
bool mal_node_validate_number(MalVm *vm, MalValue value, const char *name);

/** Node's validateInteger: an integral number within [min, max]. */
bool mal_node_validate_integer(
    MalVm *vm, MalValue value, const char *name, f64 min, f64 max, f64 *out);

/**
 * Throw Node's system error for `err`: "CODE: description, syscall 'path' -> 'dest'"
 * with errno, code, syscall and the optional path and dest properties.
 */
void mal_node_throw_errno(
    MalVm *vm, int err, const char *syscall, const char *path, const char *dest);
MalValue mal_node_module_get_builtin(MalVm *vm, MalString *name);
MalValue mal_node_module_get_linked(MalVm *vm, MalString *name);
MalValue mal_node_module_get_source_builtin(MalVm *vm, MalString *name);

/**
 * Let runtime-generated code load any builtin by name.
 * Retaining this installer links every `node:*` installer.
 */
void mal_host_install_node_builtin_loader(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
