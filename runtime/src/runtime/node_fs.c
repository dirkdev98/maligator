// Portions derived from Node.js lib/internal/fs/cp/cp.js, lib/internal/fs/cp/cp-sync.js, src/node_file.cc (MIT); see THIRD_PARTY_NOTICES.md.
#include "node_fs.h"

#include <errno.h>
#include <limits.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>

#include "ascii.h"
#include "async_context.h"
#include "array_buffer_object.h"
#include "array_object.h"
#include "blocking_job.h"
#include "bound_function_object.h"
#include "builtin_async_iterator.h"
#include "builtin_iterator.h"
#include "builtin_data_view.h"
#include "builtin_date.h"
#include "builtin_promise.h"
#include "date_object.h"
#include "error_text.h"
#include "fs_watch.h"
#include "function_object.h"
#include "gc.h"
#include "host.h"
#include "heap.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "microtask.h"
#include "node_buffer.h"
#include "node_events.h"
#include "node_inspect.h"
#include "node_warning.h"
#include "node_module.h"
#include "node_path.h"
#include "node_readline.h"
#include "node_fs_object.h"
#include "node_stream.h"
#include "node_url.h"
#include "object.h"
#include "object_ops.h"
#include "posix_fs.h" // host layer: the POSIX syscalls + errno results
#include "property_store.h"
#include "promise_object.h"
#include "table.h"
#include "utf8.h"
#include "typed_array_object.h"
#include "value.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"
#include "web_host_timer.h"
#include "web_readable_stream_object.h"
#include "web_surface.h"

// The MalPosixFileType is stashed here (non-enumerable) so the shared isFile /
// isDirectory predicates can classify `this` without the runtime layer touching
// any POSIX `S_IF*` bits. Non-enumerable → invisible to Object.keys / JSON / for-in.
#define NODE_FS_TYPE_KEY "__nodeFsType"
/* On Stats.prototype: the BigIntStats prototype that `{ bigint: true }` results use. */
#define NODE_FS_BIGINT_STATS_KEY "__nodeFsBigIntStats"

static const MalPropertyFlags NODE_FS_VISIBLE =
    MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;

/* ---------------------------------------------------------------------------
 * Value helpers.
 * --------------------------------------------------------------------------- */

static MalValue node_fs_string_from_utf8(MalVm *vm, const byte *bytes, usize len) {
    return mal_node_buffer_encode_bytes(vm, bytes, len,
        mal_value_from_string(mal_intrinsic_ascii(vm, "utf8")), true);
}

static MalValue node_fs_string_from_cstr(MalVm *vm, const char *cstr) {
    return node_fs_string_from_utf8(vm, (const byte *) cstr, strlen(cstr));
}

typedef enum NodeFsPathResult {
    NODE_FS_PATH_OK,
    NODE_FS_PATH_INVALID_TYPE,
    NODE_FS_PATH_EMBEDDED_NUL,
    NODE_FS_PATH_ALLOCATION_FAILED,
} NodeFsPathResult;

/* Convert Node's string / Uint8Array / WHATWG URL PathLike subset to a
 * malloc-owned C path. Uint8Array bytes cross unchanged so non-UTF-8 POSIX
 * paths remain representable. */
static NodeFsPathResult node_fs_path_bytes(
    MalVm *vm, MalValue value, bool silent, char **out) {
    if (mal_value_is_string(value)) {
        usize length;
        MalUtf8CStringResult result = mal_string_to_utf8_c_string(
            mal_value_to_string(value), out, &length);
        if (result == MAL_UTF8_C_STRING_EMBEDDED_NUL) {
            return NODE_FS_PATH_EMBEDDED_NUL;
        }
        if (result == MAL_UTF8_C_STRING_ALLOCATION_FAILED) {
            return NODE_FS_PATH_ALLOCATION_FAILED;
        }
        return NODE_FS_PATH_OK;
    }
    if (mal_value_is_url_object(value)) {
        usize length;
        if (!mal_node_file_url_to_path_bytes(vm, value, silent, out, &length)) {
            return NODE_FS_PATH_INVALID_TYPE;
        }
        if (length > 0 && memchr(*out, 0, length) != nullptr) {
            free(*out);
            *out = nullptr;
            return NODE_FS_PATH_EMBEDDED_NUL;
        }
        return NODE_FS_PATH_OK;
    }
    if (!mal_value_is_typed_array_object(value)
        || mal_value_to_typed_array_object(value)->kind != MAL_TA_UINT8) {
        return NODE_FS_PATH_INVALID_TYPE;
    }
    MalBufferSourceSpan span;
    if (mal_buffer_source_span(value, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        return NODE_FS_PATH_INVALID_TYPE;
    }
    char *path = malloc(span.length + 1);
    if (path == nullptr) return NODE_FS_PATH_ALLOCATION_FAILED;
    // Validate the private copy so a shared source cannot change after the NUL check.
    mal_buffer_source_span_read(&span, 0, (byte *) path, span.length);
    if (span.length > 0 && memchr(path, 0, span.length) != nullptr) {
        free(path);
        return NODE_FS_PATH_EMBEDDED_NUL;
    }
    path[span.length] = '\0';
    *out = path;
    return NODE_FS_PATH_OK;
}

/* Validate a PathLike and return its malloc-owned C path. */
static char *node_fs_path_cstr(MalVm *vm, MalValue value) {
    char *path;
    NodeFsPathResult result = node_fs_path_bytes(vm, value, false, &path);
    if (result == NODE_FS_PATH_INVALID_TYPE) {
        if (vm->completion.kind == MAL_COMPLETION_THROW) return nullptr;
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "filesystem path must be a string, Uint8Array, or file URL",
            "ERR_INVALID_ARG_TYPE");
        return nullptr;
    }
    if (result == NODE_FS_PATH_EMBEDDED_NUL) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "filesystem path must not contain null bytes", "ERR_INVALID_ARG_VALUE");
        return nullptr;
    }
    if (result == NODE_FS_PATH_ALLOCATION_FAILED) {
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    return path;
}

/* Build a string value, root it across the define, and set it as an enumerable own
 * property. `object` must already be rooted by the caller. */
static void node_fs_define_str(MalVm *vm, MalObject *object, const char *key, const char *value) {
    MalValue v = node_fs_string_from_cstr(vm, value);
    MalRootSpan rs;
    mal_gc_root(&rs, &v, 1);
    mal_intrinsic_define_data(vm, object, (const byte *) key, v, NODE_FS_VISIBLE);
    mal_gc_unroot(&rs);
}

/* Throw a Node-shaped Error for `err` ("CODE: description, syscall 'path'") and
 * attach the `errno` / `code` / `syscall` / `path` diagnostics Node callers read. */
static void node_fs_throw_errno_with_dest(
    MalVm *vm, int err, const char *syscall, const char *path, const char *dest) {
    mal_node_throw_errno(vm, err, syscall, path, dest);
}

static void node_fs_throw_errno(MalVm *vm, int err, const char *syscall, const char *path) {
    node_fs_throw_errno_with_dest(vm, err, syscall, path, nullptr);
}

/* The prototype (Stats / Dirent) carried in the active function's slot 0. Falls
 * back to %Object.prototype% defensively. */
static MalObject *node_fs_slot_proto(MalVm *vm, MalValue callee) {
    if (mal_value_is_native_function_object(callee)) {
        MalValue proto = mal_native_function_object_get_slot(
            mal_value_to_native_function_object(callee), 0);
        if (mal_value_is_object(proto)) {
            return mal_value_to_object(proto);
        }
    }
    return mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
}

/* ---------------------------------------------------------------------------
 * Stats / Dirent shared predicates (installed on both prototypes).
 * --------------------------------------------------------------------------- */

static u32 node_fs_this_type(MalVm *vm, MalValue self) {
    if (!mal_value_is_object(self)) {
        return MAL_POSIX_FT_OTHER;
    }
    MalValue v;
    if (!mal_vm_get_property(
            vm, self, mal_intrinsic_string_key(vm, (const byte *) NODE_FS_TYPE_KEY), &v)) {
        return MAL_POSIX_FT_OTHER;
    }
    if (mal_value_is_int32(v)) {
        return (u32) mal_value_to_i32(v);
    }
    if (mal_value_is_f64(v)) {
        f64 number = mal_value_to_f64(v);
        if (number >= 0 && number <= UINT32_MAX) return (u32) number;
    }
    return MAL_POSIX_FT_OTHER;
}

static MalValue node_fs_is_file(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_boolean(node_fs_this_type(vm, self) == MAL_POSIX_FT_FILE);
}

static MalValue node_fs_is_directory(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_boolean(node_fs_this_type(vm, self) == MAL_POSIX_FT_DIR);
}

static MalValue node_fs_is_symbolic_link(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_boolean(
        node_fs_this_type(vm, self) == MAL_POSIX_FT_SYMLINK);
}

static MalValue node_fs_is_block_device(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_boolean(node_fs_this_type(vm, self) == MAL_POSIX_FT_BLOCK);
}

static MalValue node_fs_is_character_device(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_boolean(node_fs_this_type(vm, self) == MAL_POSIX_FT_CHARACTER);
}

static MalValue node_fs_is_fifo(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_boolean(node_fs_this_type(vm, self) == MAL_POSIX_FT_FIFO);
}

static MalValue node_fs_is_socket(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_boolean(node_fs_this_type(vm, self) == MAL_POSIX_FT_SOCKET);
}

static MalValue node_fs_date_getter(MalVm *vm, MalValue self, const char *name) {
    if (!mal_value_is_object(self)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Stats date getter requires an object receiver");
        return mal_value_new_undefined();
    }
    char milliseconds_name[16];
    snprintf(milliseconds_name, sizeof(milliseconds_name), "%sMs", name);
    MalValue milliseconds;
    if (!mal_vm_get_property(vm, self,
            mal_intrinsic_string_key(vm, (const byte *) milliseconds_name),
            &milliseconds)) {
        return mal_value_new_undefined();
    }
    f64 value = mal_ops_is_number(milliseconds) ? mal_ops_number_as_f64(milliseconds)
        : mal_value_is_bigint(milliseconds)
        ? mal_bigint_to_number(mal_value_to_bigint(milliseconds))
        : NAN;
    MalValue date = mal_value_from_date_object(mal_date_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_DATE_PROTOTYPE]),
        round(value)));
    MalRootSpan root;
    mal_gc_root(&root, &date, 1);
    mal_intrinsic_define_data(vm, mal_value_to_object(self),
        (const byte *) name, date, NODE_FS_VISIBLE);
    mal_gc_unroot(&root);
    return date;
}

static MalValue node_fs_date_setter(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, const char *name) {
    if (!mal_value_is_object(self)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Stats date setter requires an object receiver");
        return mal_value_new_undefined();
    }
    mal_intrinsic_define_data(vm, mal_value_to_object(self), (const byte *) name,
        argc > 0 ? args[0] : mal_value_new_undefined(), NODE_FS_VISIBLE);
    return mal_value_new_undefined();
}

#define NODE_FS_DATE_ACCESSORS(field) \
    static MalValue node_fs_get_##field( \
        MalVm *vm, MalValue self, const MalValue *args, i32 argc, \
        MalValue nt, MalValue callee) { \
        (void) args; \
        (void) argc; \
        (void) nt; \
        (void) callee; \
        return node_fs_date_getter(vm, self, #field); \
    } \
    static MalValue node_fs_set_##field( \
        MalVm *vm, MalValue self, const MalValue *args, i32 argc, \
        MalValue nt, MalValue callee) { \
        (void) nt; \
        (void) callee; \
        return node_fs_date_setter(vm, self, args, argc, #field); \
    }

NODE_FS_DATE_ACCESSORS(atime)
NODE_FS_DATE_ACCESSORS(mtime)
NODE_FS_DATE_ACCESSORS(ctime)
NODE_FS_DATE_ACCESSORS(birthtime)

#undef NODE_FS_DATE_ACCESSORS

/* Milliseconds from nanoseconds, rounded toward negative infinity as Node's are. */
static i64 node_fs_floor_ms(i64 nanoseconds) {
    i64 milliseconds = nanoseconds / 1000000;
    return nanoseconds % 1000000 < 0 ? milliseconds - 1 : milliseconds;
}

/* A BigIntStats object: every field a BigInt, plus nanosecond times. Its prototype
 * derives from Stats.prototype, which holds it under NODE_FS_BIGINT_STATS_KEY. */
static MalValue node_fs_make_bigint_stats(
    MalVm *vm, MalObject *stats_proto, const MalPosixStat *st) {
    MalValue proto = mal_value_new_undefined();
    if (!mal_vm_get_property(vm, mal_value_from_object(stats_proto),
            mal_intrinsic_string_key(vm, (const byte *) NODE_FS_BIGINT_STATS_KEY), &proto)) {
        return mal_value_new_undefined();
    }
    MalValue roots[] = {
        mal_value_from_object(mal_object_new(&vm->heap,
            mal_value_is_object(proto) ? mal_value_to_object(proto) : stats_proto)),
        mal_value_new_undefined(),
    };
    MalRootSpan rs;
    mal_gc_root(&rs, roots, countof(roots));
    MalObject *stats = mal_value_to_object(roots[0]);
    const struct {
        const char *name;
        u64 bits;
        bool is_signed;
    } fields[] = {
        {"dev", (u64) (i64) st->dev, true},
        {"mode", st->mode, false},
        {"nlink", (u64) st->nlink, false},
        {"uid", (u64) st->uid, false},
        {"gid", (u64) st->gid, false},
        {"rdev", (u64) (i64) st->rdev, true},
        {"blksize", (u64) st->blksize, false},
        {"ino", st->ino_bits, false},
        {"size", (u64) (i64) st->size, true},
        {"blocks", (u64) st->blocks, false},
        {"atimeMs", (u64) node_fs_floor_ms(st->atime_ns), true},
        {"mtimeMs", (u64) node_fs_floor_ms(st->mtime_ns), true},
        {"ctimeMs", (u64) node_fs_floor_ms(st->ctime_ns), true},
        {"birthtimeMs", (u64) node_fs_floor_ms(st->birthtime_ns), true},
        {"atimeNs", (u64) st->atime_ns, true},
        {"mtimeNs", (u64) st->mtime_ns, true},
        {"ctimeNs", (u64) st->ctime_ns, true},
        {"birthtimeNs", (u64) st->birthtime_ns, true},
    };
    for (usize i = 0; i < countof(fields); i++) {
        roots[1] = mal_value_from_bigint(
            mal_bigint_from_wrapped(&vm->heap, fields[i].bits, 64, fields[i].is_signed));
        mal_intrinsic_define_data(
            vm, stats, (const byte *) fields[i].name, roots[1], NODE_FS_VISIBLE);
    }
    mal_intrinsic_define_data(vm, stats, (const byte *) NODE_FS_TYPE_KEY,
        mal_value_from_i32((i32) st->type), MAL_PROPERTY_NONE);
    mal_gc_unroot(&rs);
    return roots[0];
}

/* A Stats object over `proto` carrying Node's numeric metadata, or a BigIntStats one
 * when `bigint` is set. Date properties are lazily materialized by the prototype
 * accessors from their *Ms fields. */
static const char *const NODE_FS_STATS_FIELDS[] = {
    "dev", "mode", "nlink", "uid", "gid", "rdev", "blksize", "ino", "size", "blocks",
    "atimeMs", "mtimeMs", "ctimeMs", "birthtimeMs", NODE_FS_TYPE_KEY,
};

static MalShape *node_fs_stats_shape(MalVm *vm) {
    if (vm->node_fs_stats_shape == nullptr) {
        MalShape *shape = mal_shape_root(&vm->heap);
        for (usize i = 0; i < countof(NODE_FS_STATS_FIELDS); i++) {
            shape = mal_shape_add_property(shape,
                mal_intrinsic_string_key(vm, (const byte *) NODE_FS_STATS_FIELDS[i]),
                i + 1 < countof(NODE_FS_STATS_FIELDS) ? NODE_FS_VISIBLE : MAL_PROPERTY_NONE);
        }
        vm->node_fs_stats_shape = shape;
    }
    return vm->node_fs_stats_shape;
}

static MalValue node_fs_make_stats(
    MalVm *vm, MalObject *proto, const MalPosixStat *st, bool bigint) {
    if (bigint) return node_fs_make_bigint_stats(vm, proto, st);
    const MalValue fields[] = {
        mal_value_from_f64(st->dev), mal_value_from_f64((f64) st->mode),
        mal_value_from_f64(st->nlink), mal_value_from_f64(st->uid),
        mal_value_from_f64(st->gid), mal_value_from_f64(st->rdev),
        mal_value_from_f64(st->blksize), mal_value_from_f64(st->ino),
        mal_value_from_f64(st->size), mal_value_from_f64(st->blocks),
        mal_value_from_f64(st->atime_ms), mal_value_from_f64(st->mtime_ms),
        mal_value_from_f64(st->ctime_ms), mal_value_from_f64(st->birthtime_ms),
        mal_value_from_i32((i32) st->type),
    };
    static_assert(countof(fields) == countof(NODE_FS_STATS_FIELDS));
    return mal_value_from_object(mal_object_new_shaped(
        &vm->heap, proto, node_fs_stats_shape(vm), fields, countof(fields)));
}

/* ---------------------------------------------------------------------------
 * The *Sync methods.
 * --------------------------------------------------------------------------- */

static MalValue node_fs_exists_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *path;
    NodeFsPathResult result = node_fs_path_bytes(
        vm, argc >= 1 ? args[0] : mal_value_new_undefined(), true, &path);
    if (result == NODE_FS_PATH_INVALID_TYPE || result == NODE_FS_PATH_EMBEDDED_NUL) {
        return mal_value_new_boolean(false);
    }
    if (result == NODE_FS_PATH_ALLOCATION_FAILED) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    bool exists = mal_posix_fs_exists(path);
    free(path);
    return mal_value_new_boolean(exists);
}

static bool node_fs_access_mode(MalVm *vm, MalValue value, u32 *mode) {
    *mode = 0;
    if (mal_value_is_nil(value)) return true;
    if (!mal_ops_is_number(value)) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "access mode must be a number or null", "ERR_INVALID_ARG_TYPE");
        return false;
    }
    f64 number = trunc(mal_ops_number_as_f64(value));
    if (!isfinite(number) || number < 0 || number > 7) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "access mode must truncate to an integer from 0 through 7", "ERR_OUT_OF_RANGE");
        return false;
    }
    *mode = (u32) number;
    return true;
}

static MalValue node_fs_access_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *path = node_fs_path_cstr(vm, argc > 0 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    u32 mode;
    if (!node_fs_access_mode(vm, argc > 1 ? args[1] : mal_value_new_undefined(), &mode)) {
        free(path);
        return mal_value_new_undefined();
    }
    int err = mal_posix_fs_access(path, mode);
    if (err != 0) node_fs_throw_errno(vm, err, "access", path);
    free(path);
    return mal_value_new_undefined();
}

static bool node_fs_fd(MalVm *vm, MalValue value, int *fd);
static bool node_fs_open_flags(
    MalVm *vm, MalValue value, u32 *flags, bool *native_flags);
static bool node_fs_open_mode(MalVm *vm, MalValue value, u32 *mode);
static bool node_fs_write_bytes(
    MalVm *vm, MalValue data, MalValue encoding,
    const byte **bytes, usize *length, byte **owned);

static bool node_fs_encoding_option(
    MalVm *vm, MalValue value, const char *operation, MalValue *encoding) {
    if (mal_value_is_undefined(value) || mal_value_is_null(value)) {
        *encoding = mal_value_new_undefined();
        return true;
    }
    if (!mal_node_buffer_encoding_is_known(value)) {
        char message[96];
        snprintf(message, sizeof(message), "%s encoding must name a supported Buffer encoding",
            operation);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        return false;
    }
    *encoding = value;
    return true;
}

/* Node's validateAbortSignal for `options.signal`: any object with an `aborted`. */
static bool node_fs_signal_option(MalVm *vm, MalValue options, MalValue *signal) {
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "signal"), signal)) return false;
    if (mal_value_is_undefined(*signal)) return true;
    if (mal_value_is_object(*signal) && !mal_value_is_callable(*signal)) {
        bool present = mal_vm_has_property(vm, *signal, mal_intrinsic_string_key(vm, "aborted"));
        if (present || vm->completion.kind == MAL_COMPLETION_THROW) return present;
    }
    mal_node_throw_invalid_arg_type(vm, "options.signal", "an instance of AbortSignal", *signal);
    return false;
}

/* Throws Node's AbortError when the rooted `signal`, which may be undefined, has aborted. */
static bool node_fs_check_aborted(MalVm *vm, const MalValue *signal) {
    if (mal_value_is_undefined(*signal)) return true;
    MalValue value;
    if (!mal_vm_get_property(vm, *signal, mal_intrinsic_string_key(vm, "aborted"), &value)) return false;
    if (!mal_value_is_truthy(value)) return true;
    if (!mal_vm_get_property(vm, *signal, mal_intrinsic_string_key(vm, "reason"), &value)) return false;
    MalValue error = mal_node_abort_error(vm, value);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = error};
    return false;
}

/* `encoding` and `signal` are rooted. */
static bool node_fs_read_file_options(
    MalVm *vm, MalValue options, bool descriptor, MalValue *encoding,
    u32 *flags, bool *native_flags, MalValue *signal) {
    *encoding = mal_value_new_undefined();
    *signal = mal_value_new_undefined();
    *flags = MAL_POSIX_OPEN_READ;
    *native_flags = false;
    if (mal_value_is_undefined(options) || mal_value_is_null(options)) return true;
    if (mal_value_is_string(options)) {
        return node_fs_encoding_option(vm, options, "readFile", encoding);
    }
    if (!mal_value_is_object(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "readFile options must be a string or object");
        return false;
    }
    MalValue option;
    if (!mal_vm_get_property(
            vm, options, mal_intrinsic_string_key(vm, (const byte *) "encoding"), &option)
        || !node_fs_encoding_option(vm, option, "readFile", encoding)) {
        return false;
    }
    if (!node_fs_signal_option(vm, options, signal)) return false;
    if (descriptor) return true;
    if (!mal_vm_get_property(
            vm, options, mal_intrinsic_string_key(vm, (const byte *) "flag"), &option)) {
        return false;
    }
    return mal_value_is_undefined(option)
        || node_fs_open_flags(vm, option, flags, native_flags);
}

static MalValue node_fs_read_file_result(
    MalVm *vm, byte *data, usize length, MalValue encoding) {
    if (mal_value_is_undefined(encoding)) {
        return mal_node_buffer_from_owned_bytes(vm, data, length);
    }
    MalValue result = mal_node_buffer_encode_bytes(
        vm, data, length, encoding, true);
    free(data);
    return result;
}

static int node_fs_read_file_bytes(const char *path, int fd, u32 flags, bool native_flags,
    byte **bytes, usize *length, const char **syscall) {
    if (path != nullptr) {
        *syscall = "open";
        int err = mal_posix_fs_open(path, flags, native_flags, 0666, &fd);
        if (err != 0) return err;
    }
    *syscall = "read";
    int err = mal_posix_fs_read_all_fd(fd, bytes, length);
    int close_err = path == nullptr ? 0 : mal_posix_fs_close_fd(fd);
    if (err == 0 && close_err != 0) {
        *syscall = "close";
        free(*bytes);
        *bytes = nullptr;
        return close_err;
    }
    return err;
}

static MalValue node_fs_read_file_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalValue file = argc >= 1 ? args[0] : mal_value_new_undefined();
    bool descriptor = mal_ops_is_number(file);
    int fd = -1;
    char *path = nullptr;
    if (descriptor) {
        if (!node_fs_fd(vm, file, &fd)) return mal_value_new_undefined();
    } else {
        path = node_fs_path_cstr(vm, file);
        if (path == nullptr) return mal_value_new_undefined();
    }
    enum { ENCODING, SIGNAL };
    MalValue values[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan values_root;
    mal_gc_root(&values_root, values, countof(values));
    u32 flags;
    bool native_flags;
    if (!node_fs_read_file_options(vm,
            argc >= 2 ? args[1] : mal_value_new_undefined(), descriptor,
            &values[ENCODING], &flags, &native_flags, &values[SIGNAL])) {
        mal_gc_unroot(&values_root);
        free(path);
        return mal_value_new_undefined();
    }
    byte *data = nullptr;
    usize length;
    const char *syscall;
    int err = node_fs_read_file_bytes(path, fd, flags, native_flags, &data, &length, &syscall);
    if (err != 0) {
        node_fs_throw_errno(vm, err, syscall, strcmp(syscall, "close") == 0 ? nullptr : path);
        free(path);
        mal_gc_unroot(&values_root);
        return mal_value_new_undefined();
    }
    free(path);
    MalValue result = node_fs_read_file_result(vm, data, length, values[ENCODING]);
    mal_gc_unroot(&values_root);
    return result;
}

/* `encoding` and `signal` are rooted. */
static bool node_fs_write_file_options(
    MalVm *vm, MalValue options, bool descriptor, u32 default_flags,
    u32 *flags, bool *native_flags, u32 *mode, MalValue *encoding, bool *flush, MalValue *signal) {
    *signal = mal_value_new_undefined();
    *flags = default_flags;
    *native_flags = false;
    *mode = 0666;
    *encoding = mal_value_new_undefined();
    *flush = false;
    if (mal_value_is_undefined(options) || mal_value_is_null(options)) return true;
    if (mal_value_is_string(options)) {
        return node_fs_encoding_option(vm, options, "writeFile", encoding);
    }
    if (!mal_value_is_object(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "writeFileSync options must be a string or object");
        return false;
    }
    MalValue option;
    if (!mal_vm_get_property(vm, options,
            mal_intrinsic_string_key(vm, (const byte *) "encoding"), &option)
        || !node_fs_encoding_option(vm, option, "writeFile", encoding)
        || !node_fs_signal_option(vm, options, signal)) {
        return false;
    }
    if (!descriptor && !mal_vm_get_property(
            vm, options, mal_intrinsic_string_key(vm, (const byte *) "flag"), &option)) {
        return false;
    }
    if (!descriptor && !mal_value_is_undefined(option) &&
        !node_fs_open_flags(vm, option, flags, native_flags)) {
        return false;
    }
    if (!mal_vm_get_property(
            vm, options, mal_intrinsic_string_key(vm, (const byte *) "mode"), &option)) {
        return false;
    }
    if (!mal_value_is_undefined(option) && !node_fs_open_mode(vm, option, mode)) {
        return false;
    }
    if (!mal_vm_get_property(
            vm, options, mal_intrinsic_string_key(vm, (const byte *) "flush"), &option)) {
        return false;
    }
    if (!mal_value_is_undefined(option) && !mal_value_is_boolean(option)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "writeFile flush option must be a boolean");
        return false;
    }
    *flush = mal_value_is_boolean(option) && mal_value_to_boolean(option);
    return true;
}

static MalValue node_fs_write_file_impl(
    MalVm *vm, const MalValue *args, i32 argc, u32 default_flags) {
    MalValue file = argc >= 1 ? args[0] : mal_value_new_undefined();
    bool descriptor = mal_ops_is_number(file);
    int fd;
    char *path = nullptr;
    if (descriptor) {
        if (!node_fs_fd(vm, file, &fd)) return mal_value_new_undefined();
    } else {
        path = node_fs_path_cstr(vm, file);
        if (path == nullptr) return mal_value_new_undefined();
    }
    u32 flags;
    bool native_flags;
    u32 mode;
    enum { ENCODING, SIGNAL };
    MalValue values[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan values_root;
    mal_gc_root(&values_root, values, countof(values));
    bool flush;
    if (!node_fs_write_file_options(
            vm, argc >= 3 ? args[2] : mal_value_new_undefined(), descriptor,
            default_flags, &flags, &native_flags, &mode, &values[ENCODING], &flush, &values[SIGNAL])) {
        mal_gc_unroot(&values_root);
        free(path);
        return mal_value_new_undefined();
    }
    const byte *bytes;
    usize length;
    byte *owned;
    if (!node_fs_write_bytes(vm,
            argc >= 2 ? args[1] : mal_value_new_undefined(), values[ENCODING],
            &bytes, &length, &owned)) {
        mal_gc_unroot(&values_root);
        free(path);
        return mal_value_new_undefined();
    }
    bool close_fd = !descriptor;
    if (close_fd) {
        int open_err = mal_posix_fs_open(path, flags, native_flags, mode, &fd);
        if (open_err != 0) {
            free(owned);
            node_fs_throw_errno(vm, open_err, "open", path);
            mal_gc_unroot(&values_root);
            free(path);
            return mal_value_new_undefined();
        }
    }
    usize written;
    const char *syscall = "write";
    int err = mal_posix_fs_write_fd(fd, bytes, length, &written);
    if (err == 0 && flush) {
        syscall = "fsync";
        err = mal_posix_fs_sync_fd(fd);
    }
    int close_err = close_fd ? mal_posix_fs_close_fd(fd) : 0;
    free(owned);
    if (err != 0) {
        node_fs_throw_errno(vm, err, syscall, path);
        mal_gc_unroot(&values_root);
        free(path);
        return mal_value_new_undefined();
    }
    if (close_err != 0) {
        node_fs_throw_errno_with_dest(vm, close_err, "close", nullptr, nullptr);
        mal_gc_unroot(&values_root);
        free(path);
        return mal_value_new_undefined();
    }
    mal_gc_unroot(&values_root);
    free(path);
    return mal_value_new_undefined();
}

static MalValue node_fs_write_file_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    return node_fs_write_file_impl(vm, args, argc,
        MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_TRUNCATE);
}

static MalValue node_fs_append_file_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    return node_fs_write_file_impl(vm, args, argc,
        MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_APPEND);
}

static bool node_fs_fd(MalVm *vm, MalValue value, int *fd) {
    f64 number;
    if (!mal_node_validate_integer(vm, value, "fd", 0, INT_MAX, &number)) return false;
    *fd = (int) number;
    return true;
}

typedef enum NodeFsReadLengthDefault : u8 {
    // Positional fs.read and readSync arguments: a missing length reads nothing.
    NODE_FS_READ_LENGTH_GIVEN,
    // fs.read and readSync options: destructuring defaults only an undefined length.
    NODE_FS_READ_LENGTH_UNDEFINED_DEFAULTS,
    // FileHandle.read: `length ??=` defaults null too.
    NODE_FS_READ_LENGTH_NULLISH_DEFAULTS,
} NodeFsReadLengthDefault;

// Rooted as one span while getters run, so every member is a MalValue.
typedef struct NodeFsReadArguments {
    MalValue buffer;
    MalValue offset;
    MalValue length;
    MalValue position;
    // The options object being read, once nothing else holds it.
    MalValue options;
} NodeFsReadArguments;

#define NODE_FS_READ_ARGUMENT_COUNT (sizeof(NodeFsReadArguments) / sizeof(MalValue))

typedef struct NodeFsReadRange {
    usize offset;
    usize length;
    i64 position;
    bool has_position;
} NodeFsReadRange;

static bool node_fs_read_buffer_type(MalVm *vm, MalValue buffer) {
    if (mal_value_is_typed_array_object(buffer) || mal_value_is_data_view_object(buffer)) return true;
    mal_node_throw_invalid_arg_type(
        vm, "buffer", "an instance of Buffer, TypedArray, or DataView", buffer);
    return false;
}

// A detached or out-of-bounds view reads as empty, as its byteLength does.
static usize node_fs_read_capacity(MalValue buffer) {
    MalBufferSourceSpan span;
    return mal_buffer_source_span(buffer, &span) == MAL_BUFFER_SOURCE_SPAN_OK ? span.length : 0;
}

static bool node_fs_read_range_position(MalVm *vm, MalValue value, i32 length, NodeFsReadRange *range) {
    range->has_position = false;
    range->position = 0;
    if (mal_value_is_nil(value)) return true;
    if (mal_ops_is_number(value)) {
        f64 number;
        if (!mal_node_validate_integer(vm, value, "position", -1, 9007199254740991.0, &number)) {
            return false;
        }
        range->has_position = number >= 0;
        range->position = range->has_position ? (i64) number : 0;
        return true;
    }
    if (!mal_value_is_bigint(value)) {
        mal_node_throw_invalid_arg_type(vm, "position", "of type bigint or integer", value);
        return false;
    }
    // Node leaves room for the whole read below 2^63; a negative length widens it.
    i128 maximum = (i128) INT64_MAX - length;
    i128 number;
    if (!mal_bigint_try_i128(mal_value_to_bigint(value), &number) || number < -1 || number > maximum) {
        char text[64];
        snprintf(text, sizeof text, ">= -1 && <= %llu", (unsigned long long) maximum);
        mal_node_throw_out_of_range(vm, "position", text, value);
        return false;
    }
    range->has_position = number >= 0;
    range->position = range->has_position ? (i64) number : 0;
    return true;
}

/*
 * Node's checks once a read has taken offset, length and position from its overload, in
 * Node's order: offset, `length |= 0`, position, then the range within the buffer. A zero
 * length passes without the range check, and callers settle it without I/O. readSync
 * validates a null offset, which fs.read and FileHandle.read treat as zero.
 */
static bool node_fs_read_range(MalVm *vm, const NodeFsReadArguments *arguments,
    bool null_offset_defaults, NodeFsReadLengthDefault length_default, NodeFsReadRange *range) {
    f64 offset = 0;
    if (!mal_value_is_undefined(arguments->offset)
        && !(null_offset_defaults && mal_value_is_null(arguments->offset))
        && !mal_node_validate_integer(vm, arguments->offset, "offset", 0, 9007199254740991.0, &offset)) {
        return false;
    }
    bool defaults = length_default == NODE_FS_READ_LENGTH_NULLISH_DEFAULTS
        ? mal_value_is_nil(arguments->length)
        : length_default == NODE_FS_READ_LENGTH_UNDEFINED_DEFAULTS
            && mal_value_is_undefined(arguments->length);
    f64 requested;
    if (defaults) requested = (f64) node_fs_read_capacity(arguments->buffer) - offset;
    else if (!mal_vm_to_number(vm, arguments->length, &requested)) return false;
    i32 length = mal_ops_number_to_i32(requested);
    if (!node_fs_read_range_position(vm, arguments->position, length, range)) return false;
    range->offset = (usize) offset;
    range->length = 0;
    if (length == 0) return true;
    // Converting the length may have run JavaScript that detached the buffer.
    MalBufferSourceSpan span;
    usize capacity = mal_buffer_source_span(arguments->buffer, &span) == MAL_BUFFER_SOURCE_SPAN_OK
        ? span.length : 0;
    if (capacity == 0) {
        mal_node_throw_invalid_arg_value(
            vm, "buffer", arguments->buffer, "is empty and cannot be written");
        return false;
    }
    /* Node has no check of its own and writes into an immutable buffer. Rejecting one
     * where Node rejects an empty buffer keeps a read that writes nothing valid. */
    if (span.buffer->immutable) {
        mal_node_throw_invalid_arg_value(
            vm, "buffer", arguments->buffer, "is immutable and cannot be written");
        return false;
    }
    if (length < 0) {
        mal_node_throw_out_of_range(vm, "length", ">= 0", mal_value_from_i32(length));
        return false;
    }
    if (offset + length > (f64) capacity) {
        char text[48];
        snprintf(text, sizeof text, "<= %.17g", (f64) capacity - offset);
        mal_node_throw_out_of_range(vm, "length", text, mal_value_from_i32(length));
        return false;
    }
    range->length = (usize) length;
    return true;
}

// fs.read and FileHandle.read without a buffer read into a fresh zeroed 16 KiB Buffer.
static bool node_fs_read_default_buffer(MalVm *vm, MalValue *buffer) {
    byte *bytes = calloc(1, 16384);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    *buffer = mal_node_buffer_from_owned_bytes(vm, bytes, 16384);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

/* Read offset, length and position from an options object in destructuring order;
 * `arguments` must be rooted. Null reads as an empty object. */
static bool node_fs_read_option_values(MalVm *vm, MalValue options, NodeFsReadArguments *arguments) {
    if (mal_value_is_nil(options)) return true;
    return mal_vm_get_property(vm, options,
            mal_intrinsic_string_key(vm, (const byte *) "offset"), &arguments->offset)
        && mal_vm_get_property(vm, options,
            mal_intrinsic_string_key(vm, (const byte *) "length"), &arguments->length)
        && mal_vm_get_property(vm, options,
            mal_intrinsic_string_key(vm, (const byte *) "position"), &arguments->position);
}

// Node's validateObject with nullable allowed: a plain object or null, not an array or function.
static bool node_fs_read_options_object(MalVm *vm, MalValue options) {
    if (mal_value_is_null(options) || (mal_value_is_object(options)
            && !mal_value_is_array_object(options) && !mal_value_is_callable(options))) return true;
    mal_node_throw_invalid_arg_type(vm, "options", "of type object", options);
    return false;
}

static MalValue node_fs_read_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    NodeFsReadArguments arguments = {
        .buffer = argc > 1 ? args[1] : mal_value_new_undefined(),
        .offset = argc > 2 ? args[2] : mal_value_new_undefined(),
        .length = argc > 3 ? args[3] : mal_value_new_undefined(),
        .position = argc > 4 ? args[4] : mal_value_new_undefined(),
        .options = argc > 2 ? args[2] : mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, &arguments.buffer, NODE_FS_READ_ARGUMENT_COUNT);
    // Like Node, an object or null third argument is the options, whatever follows it.
    bool with_options = argc <= 3 || mal_value_is_null(arguments.options)
        || (mal_value_is_object(arguments.options) && !mal_value_is_callable(arguments.options));
    bool valid = node_fs_read_buffer_type(vm, arguments.buffer);
    if (valid && with_options) {
        arguments.offset = arguments.length = arguments.position = mal_value_new_undefined();
        valid = (mal_value_is_undefined(arguments.options)
                || node_fs_read_options_object(vm, arguments.options))
            && node_fs_read_option_values(vm, arguments.options, &arguments);
    }
    NodeFsReadRange range;
    valid = valid && node_fs_read_range(vm, &arguments, false, with_options
        ? NODE_FS_READ_LENGTH_UNDEFINED_DEFAULTS : NODE_FS_READ_LENGTH_GIVEN, &range);
    MalValue buffer = arguments.buffer;
    mal_gc_unroot(&root);
    if (!valid) return mal_value_new_undefined();
    if (range.length == 0) return mal_value_from_i32(0);
    int fd;
    if (!node_fs_fd(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &fd)) {
        return mal_value_new_undefined();
    }
    // The range check found the buffer attached, and nothing has run since.
    MalBufferSourceSpan span;
    if (mal_buffer_source_span(buffer, &span) != MAL_BUFFER_SOURCE_SPAN_OK) abort();
    usize read_count;
    // The kernel writes plain bytes; a shared destination receives them bytewise.
    byte *staged = span.shared ? malloc(range.length) : nullptr;
    if (span.shared && staged == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    int err = mal_posix_fs_read_fd(fd, staged != nullptr ? staged : span.data + range.offset,
        range.length, range.has_position, range.position, &read_count);
    if (staged != nullptr) {
        if (err == 0) mal_buffer_source_span_write(&span, range.offset, staged, read_count);
        free(staged);
    }
    if (err != 0) {
        node_fs_throw_errno_with_dest(vm, err, "read", nullptr, nullptr);
        return mal_value_new_undefined();
    }
    return mal_value_from_f64((f64) read_count);
}

/* Stage `data` for a write: a view's own bytes, borrowed until JavaScript runs again, or
 * an owned copy for a shared view or an encoded string. */
static bool node_fs_write_bytes(
    MalVm *vm, MalValue data, MalValue encoding,
    const byte **bytes, usize *length, byte **owned) {
    *bytes = (const byte *) "";
    *length = 0;
    *owned = nullptr;
    if (mal_value_is_typed_array_object(data) || mal_value_is_data_view_object(data)) {
        MalBufferSourceSpan span;
        if (mal_buffer_source_span(data, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                (const byte *) "write data view is detached or out of bounds");
            return false;
        }
        *length = span.length;
        const byte *data = mal_buffer_source_span_private(&span, owned);
        if (span.length > 0 && data == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        *bytes = data == nullptr ? (const byte *) "" : data;
        return true;
    }
    if (mal_value_is_string(data)) {
        if (mal_value_is_null(encoding)) encoding = mal_value_new_undefined();
        if (!mal_value_is_undefined(encoding)
            && !mal_node_buffer_encoding_is_known(encoding)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                (const byte *) "write encoding must name a supported Buffer encoding");
            return false;
        }
        MalBufferStringDecodePlan plan = mal_node_buffer_plan_string_decode(data, encoding);
        *owned = mal_node_buffer_decode_planned_string(data, plan, length);
        if (*owned == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        *bytes = *owned;
        return true;
    }
    mal_node_throw_invalid_arg_type(vm, "data",
        "of type string or an instance of Buffer, TypedArray, or DataView", data);
    return false;
}

static MalValue node_fs_link_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *existing = node_fs_path_cstr(
        vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (existing == nullptr) return mal_value_new_undefined();
    char *created = node_fs_path_cstr(
        vm, argc >= 2 ? args[1] : mal_value_new_undefined());
    if (created == nullptr) {
        free(existing);
        return mal_value_new_undefined();
    }
    int err = mal_posix_fs_link(existing, created);
    if (err != 0) node_fs_throw_errno_with_dest(vm, err, "link", existing, created);
    free(existing);
    free(created);
    return mal_value_new_undefined();
}

static bool node_fs_symlink_type(MalVm *vm, MalValue value) {
    if (mal_value_is_undefined(value) || mal_value_is_null(value)) return true;
    if (mal_value_is_string(value)) {
        MalString *type = mal_value_to_string(value);
        if (mal_string_equals_ascii(type, "file")
            || mal_string_equals_ascii(type, "dir")
            || mal_string_equals_ascii(type, "junction")) {
            return true;
        }
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        (const byte *) "symlink type must be file, dir, junction, null, or undefined");
    return false;
}

static MalValue node_fs_symlink_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *target = node_fs_path_cstr(
        vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (target == nullptr) return mal_value_new_undefined();
    char *path = node_fs_path_cstr(
        vm, argc >= 2 ? args[1] : mal_value_new_undefined());
    if (path == nullptr) {
        free(target);
        return mal_value_new_undefined();
    }
    if (!node_fs_symlink_type(
            vm, argc >= 3 ? args[2] : mal_value_new_undefined())) {
        free(target);
        free(path);
        return mal_value_new_undefined();
    }
    int err = mal_posix_fs_symlink(target, path);
    if (err != 0) node_fs_throw_errno_with_dest(vm, err, "symlink", target, path);
    free(target);
    free(path);
    return mal_value_new_undefined();
}

static bool node_fs_readlink_options(
    MalVm *vm, MalValue options, MalValue *encoding, bool *buffer) {
    *encoding = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "utf8"));
    *buffer = false;
    if (mal_value_is_undefined(options) || mal_value_is_null(options)) return true;
    MalValue option = options;
    if (mal_value_is_object(options)) {
        if (!mal_vm_get_property(vm, options,
                mal_intrinsic_string_key(vm, (const byte *) "encoding"), &option)) {
            return false;
        }
        if (mal_value_is_undefined(option) || mal_value_is_null(option)) return true;
    } else if (!mal_value_is_string(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "readlink options must be a string or object");
        return false;
    }
    if (mal_value_is_string(option)
        && mal_string_equals_ascii_ci(mal_value_to_string(option), "buffer")) {
        *encoding = mal_value_new_undefined();
        *buffer = true;
        return true;
    }
    return node_fs_encoding_option(vm, option, "readlink", encoding);
}

static MalValue node_fs_readlink_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *path = node_fs_path_cstr(
        vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    MalValue encoding = mal_value_new_undefined();
    MalRootSpan encoding_root;
    mal_gc_root(&encoding_root, &encoding, 1);
    bool buffer;
    if (!node_fs_readlink_options(vm,
            argc >= 2 ? args[1] : mal_value_new_undefined(), &encoding, &buffer)) {
        mal_gc_unroot(&encoding_root);
        free(path);
        return mal_value_new_undefined();
    }
    byte *data;
    usize length;
    int err = mal_posix_fs_readlink(path, &data, &length);
    if (err != 0) {
        node_fs_throw_errno(vm, err, "readlink", path);
        mal_gc_unroot(&encoding_root);
        free(path);
        return mal_value_new_undefined();
    }
    free(path);
    MalValue result = buffer
        ? mal_node_buffer_from_owned_bytes(vm, data, length)
        : mal_node_buffer_encode_bytes(vm, data, length, encoding, true);
    if (!buffer) free(data);
    mal_gc_unroot(&encoding_root);
    return result;
}

static MalValue node_fs_unlink_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *path = node_fs_path_cstr(vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    int err = mal_posix_fs_unlink(path);
    if (err != 0) node_fs_throw_errno(vm, err, "unlink", path);
    free(path);
    return mal_value_new_undefined();
}

static bool node_fs_mode(MalVm *vm, MalValue value, u32 *mode) {
    f64 number;
    if (mal_value_is_string(value)) {
        MalString *string = mal_value_to_string(value);
        usize length = mal_string_length(string);
        number = 0;
        if (length == 0) goto invalid_type;
        for (usize i = 0; i < length; i++) {
            c16 digit = mal_string_code_unit_at(string, i);
            if (digit < '0' || digit > '7') goto invalid_type;
            number = number * 8 + digit - '0';
        }
    } else if (mal_value_is_int32(value) || mal_value_is_f64(value)) {
        number = mal_ops_number_as_f64(value);
    } else {
invalid_type:
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "chmod mode must be an integer or octal string");
        return false;
    }
    if (!isfinite(number) || number < 0 || number > 4294967295.0 || trunc(number) != number) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "chmod mode must be a non-negative 32-bit integer");
        return false;
    }
    *mode = (u32) number;
    return true;
}

static MalValue node_fs_chmod_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *path = node_fs_path_cstr(vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    u32 mode;
    if (!node_fs_mode(vm, argc >= 2 ? args[1] : mal_value_new_undefined(), &mode)) {
        free(path);
        return mal_value_new_undefined();
    }
    int err = mal_posix_fs_chmod(path, mode);
    if (err != 0) node_fs_throw_errno(vm, err, "chmod", path);
    free(path);
    return mal_value_new_undefined();
}

// The binding uses the descriptor offset unless the position is a non-negative integer.
static void node_fs_write_position(MalValue value, bool *has_position, i64 *position) {
    f64 number = mal_ops_is_number(value) ? mal_ops_number_as_f64(value) : -1;
    *has_position = number >= 0 && number <= 9007199254740991.0 && trunc(number) == number;
    *position = *has_position ? (i64) number : 0;
}

static bool node_fs_write_string_plan(MalVm *vm, MalValue data, MalValue encoding,
    MalBufferStringDecodePlan *plan) {
    *plan = mal_node_buffer_plan_string_decode(data, encoding);
    usize length = mal_string_length(mal_value_to_string(data));
    if (plan->encoding == MAL_BUFFER_HEX && length % 2 != 0) {
        char reason[72];
        snprintf(reason, sizeof reason, "is invalid for data of length %zu", length);
        mal_node_throw_invalid_arg_value(vm, "encoding", encoding, reason);
        return false;
    }
    return true;
}

/* Node's checks on the range of a view to write. Any length that is not a number reaches
 * the end of the view. */
static bool node_fs_write_range(MalVm *vm, MalValue offset_value, MalValue length_value,
    usize capacity, usize *offset, usize *length) {
    f64 start = 0;
    if (!mal_value_is_nil(offset_value)
        && !mal_node_validate_integer(vm, offset_value, "offset", 0, 9007199254740991.0, &start)) {
        return false;
    }
    char limit[48];
    if (start > (f64) capacity) {
        snprintf(limit, sizeof limit, "<= %zu", capacity);
        mal_node_throw_out_of_range(vm, "offset", limit, offset_value);
        return false;
    }
    *offset = (usize) start;
    *length = capacity - *offset;
    if (!mal_ops_is_number(length_value)) return true;
    f64 requested = mal_ops_number_as_f64(length_value);
    if (requested > (f64) *length || requested < 0) {
        if (requested < 0) snprintf(limit, sizeof limit, ">= 0");
        else snprintf(limit, sizeof limit, "<= %zu", *length);
        mal_node_throw_out_of_range(vm, "length", limit, length_value);
        return false;
    }
    if (!mal_node_validate_integer(vm, length_value, "length", 0, INT32_MAX, &requested)) return false;
    *length = (usize) requested;
    return true;
}

/* Stage fs.write's data like node_fs_write_bytes; for a view, `out_offset` is where the
 * written range starts in it. */
static bool node_fs_prepare_fd_write(MalVm *vm, const MalValue *args, i32 argc,
    const byte **out_bytes, usize *out_offset, usize *out_length, byte **out_owned,
    bool *out_has_position, i64 *out_position, MalValue *callback) {
    MalValue data = argc > 1 ? args[1] : mal_value_new_undefined();
    const byte *bytes;
    usize offset = 0;
    usize length;
    byte *owned = nullptr;
    bool has_position;
    i64 position;
    if (mal_value_is_string(data)) {
        MalValue position_value = argc > 2 ? args[2] : mal_value_new_undefined();
        MalValue encoding = argc > 3 ? args[3] : mal_value_new_undefined();
        if (callback != nullptr) {
            *callback = argc > 4 ? args[4] : mal_value_new_undefined();
            if (!mal_value_is_callable(*callback)) {
                if (mal_value_is_callable(position_value)) {
                    *callback = position_value;
                    position_value = mal_value_new_null();
                } else {
                    *callback = encoding;
                }
                encoding = mal_value_new_undefined();
            }
        }
        MalBufferStringDecodePlan plan;
        if (!node_fs_write_string_plan(vm, data, encoding, &plan)) return false;
        if (callback != nullptr && !mal_value_is_callable(*callback)) {
            mal_node_throw_invalid_arg_type(vm, "cb", "of type function", *callback);
            return false;
        }
        node_fs_write_position(position_value, &has_position, &position);
        owned = mal_node_buffer_decode_planned_string(data, plan, &length);
        if (owned == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        bytes = owned;
    } else {
        if (!mal_value_is_typed_array_object(data)
            && !mal_value_is_data_view_object(data)) {
            mal_node_throw_invalid_arg_type(vm, "buffer",
                "of type string or an instance of Buffer, TypedArray, or DataView", data);
            return false;
        }
        NodeFsReadArguments range = {
            .buffer = data,
            .offset = argc > 2 ? args[2] : mal_value_new_undefined(),
            .length = argc > 3 ? args[3] : mal_value_new_undefined(),
            .position = argc > 4 ? args[4] : mal_value_new_undefined(),
            .options = argc > 2 ? args[2] : mal_value_new_undefined(),
        };
        if (callback != nullptr) {
            // The callback may stand in for any trailing argument, the offset included.
            *callback = argc > 5 ? args[5] : mal_value_new_undefined();
            for (i32 i = 4; i >= 2 && !mal_value_is_truthy(*callback); i--) {
                *callback = argc > i ? args[i] : mal_value_new_undefined();
            }
            if (!mal_value_is_callable(*callback)) {
                mal_node_throw_invalid_arg_type(vm, "cb", "of type function", *callback);
                return false;
            }
            if (mal_value_is_callable(range.offset)) range.offset = mal_value_new_undefined();
        }
        if (mal_value_is_null(range.offset)
            || (mal_value_is_object(range.offset) && !mal_value_is_callable(range.offset))) {
            range.offset = range.length = range.position = mal_value_new_undefined();
            MalRootSpan root;
            mal_gc_root(&root, &range.buffer, NODE_FS_READ_ARGUMENT_COUNT);
            bool read = node_fs_read_option_values(vm, range.options, &range);
            mal_gc_unroot(&root);
            if (!read) return false;
        }
        node_fs_write_position(range.position, &has_position, &position);
        MalBufferSourceSpan span;
        if (mal_buffer_source_span(data, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
            span = (MalBufferSourceSpan) {0};
        }
        if (!node_fs_write_range(vm, range.offset, range.length, span.length, &offset, &length)) {
            return false;
        }
        bytes = span.data == nullptr ? (const byte *) "" : span.data + offset;
        if (span.shared && length > 0) {
            owned = malloc(length);
            if (owned == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return false;
            }
            mal_buffer_source_span_read(&span, offset, owned, length);
            bytes = owned;
        }
    }
    *out_bytes = bytes;
    *out_offset = offset;
    *out_length = length;
    *out_owned = owned;
    *out_has_position = has_position;
    *out_position = position;
    return true;
}

static MalValue node_fs_write_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    int fd;
    const byte *bytes;
    usize length;
    byte *owned;
    bool has_position;
    i64 position;
    usize offset;
    if (!node_fs_prepare_fd_write(vm, args, argc, &bytes, &offset, &length, &owned,
            &has_position, &position, nullptr)) return mal_value_new_undefined();
    if (!node_fs_fd(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &fd)) {
        free(owned);
        return mal_value_new_undefined();
    }
    usize written;
    int err = mal_posix_fs_write_at_fd(
        fd, bytes, length, has_position, position, &written);
    free(owned);
    if (err != 0) {
        node_fs_throw_errno_with_dest(vm, err, "write", nullptr, nullptr);
        return mal_value_new_undefined();
    }
    return mal_value_from_f64((f64) written);
}

static MalValue node_fs_close_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    int fd;
    if (!node_fs_fd(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &fd)) {
        return mal_value_new_undefined();
    }
    int err = mal_posix_fs_close_fd(fd);
    if (err != 0) node_fs_throw_errno_with_dest(vm, err, "close", nullptr, nullptr);
    return mal_value_new_undefined();
}

static MalValue node_fs_sync_call(
    MalVm *vm, const MalValue *args, i32 argc, MalValue new_target, bool data_only
) {
    MalValue instance = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &instance, 1);
    if (!mal_value_is_undefined(new_target)) {
        MalObject *prototype;
        if (!mal_vm_get_prototype_from_constructor(vm, new_target,
                MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) goto failed;
        instance = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    }
    int fd;
    if (!node_fs_fd(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &fd)) goto failed;
    int err = data_only ? mal_posix_fs_datasync_fd(fd) : mal_posix_fs_sync_fd(fd);
    if (err != 0) {
        node_fs_throw_errno_with_dest(vm, err, data_only ? "fdatasync" : "fsync", nullptr, nullptr);
        goto failed;
    }
    mal_gc_unroot(&root);
    return instance;
 failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_fsync_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) callee;
    return node_fs_sync_call(vm, args, argc, new_target, false);
}

static MalValue node_fs_fdatasync_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) callee;
    return node_fs_sync_call(vm, args, argc, new_target, true);
}

static bool node_fs_truncate_length(MalVm *vm, MalValue value, i64 *length) {
    if (mal_value_is_undefined(value)) {
        *length = 0;
        return true;
    }
    if (!mal_ops_is_number(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "ftruncate length must be a number");
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || trunc(number) != number || number > 9007199254740991.0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            (const byte *) "ftruncate length must be an integer no greater than 2^53 - 1");
        return false;
    }
    *length = number < 0 ? 0 : (i64) number;
    return true;
}

static MalValue node_fs_ftruncate_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    int fd;
    if (!node_fs_fd(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &fd)) {
        return mal_value_new_undefined();
    }
    i64 length;
    if (!node_fs_truncate_length(
            vm, argc > 1 ? args[1] : mal_value_new_undefined(), &length)) {
        return mal_value_new_undefined();
    }
    int err = mal_posix_fs_truncate_fd(fd, length);
    if (err != 0) node_fs_throw_errno_with_dest(vm, err, "ftruncate", nullptr, nullptr);
    return mal_value_new_undefined();
}

static bool node_fs_string_open_flags(MalString *value, u32 *flags) {
    if (mal_string_equals_ascii(value, "r")) {
        *flags = MAL_POSIX_OPEN_READ;
    } else if (mal_string_equals_ascii(value, "rs") ||
               mal_string_equals_ascii(value, "sr")) {
        *flags = MAL_POSIX_OPEN_READ | MAL_POSIX_OPEN_SYNC;
    } else if (mal_string_equals_ascii(value, "r+")) {
        *flags = MAL_POSIX_OPEN_READ | MAL_POSIX_OPEN_WRITE;
    } else if (mal_string_equals_ascii(value, "rs+") ||
               mal_string_equals_ascii(value, "sr+")) {
        *flags = MAL_POSIX_OPEN_READ | MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_SYNC;
    } else if (mal_string_equals_ascii(value, "w")) {
        *flags = MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_TRUNCATE;
    } else if (mal_string_equals_ascii(value, "wx") ||
               mal_string_equals_ascii(value, "xw")) {
        *flags = MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE |
            MAL_POSIX_OPEN_TRUNCATE | MAL_POSIX_OPEN_EXCLUSIVE;
    } else if (mal_string_equals_ascii(value, "w+")) {
        *flags = MAL_POSIX_OPEN_READ | MAL_POSIX_OPEN_WRITE |
            MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_TRUNCATE;
    } else if (mal_string_equals_ascii(value, "wx+") ||
               mal_string_equals_ascii(value, "xw+")) {
        *flags = MAL_POSIX_OPEN_READ | MAL_POSIX_OPEN_WRITE |
            MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_TRUNCATE |
            MAL_POSIX_OPEN_EXCLUSIVE;
    } else if (mal_string_equals_ascii(value, "a")) {
        *flags = MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_APPEND;
    } else if (mal_string_equals_ascii(value, "ax") ||
               mal_string_equals_ascii(value, "xa")) {
        *flags = MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE |
            MAL_POSIX_OPEN_APPEND | MAL_POSIX_OPEN_EXCLUSIVE;
    } else if (mal_string_equals_ascii(value, "a+")) {
        *flags = MAL_POSIX_OPEN_READ | MAL_POSIX_OPEN_WRITE |
            MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_APPEND;
    } else if (mal_string_equals_ascii(value, "ax+") ||
               mal_string_equals_ascii(value, "xa+")) {
        *flags = MAL_POSIX_OPEN_READ | MAL_POSIX_OPEN_WRITE |
            MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_APPEND |
            MAL_POSIX_OPEN_EXCLUSIVE;
    } else if (mal_string_equals_ascii(value, "as") ||
               mal_string_equals_ascii(value, "sa")) {
        *flags = MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE |
            MAL_POSIX_OPEN_APPEND | MAL_POSIX_OPEN_SYNC;
    } else if (mal_string_equals_ascii(value, "as+") ||
               mal_string_equals_ascii(value, "sa+")) {
        *flags = MAL_POSIX_OPEN_READ | MAL_POSIX_OPEN_WRITE |
            MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_APPEND | MAL_POSIX_OPEN_SYNC;
    } else {
        return false;
    }
    return true;
}

static bool node_fs_open_flags(
    MalVm *vm, MalValue value, u32 *flags, bool *native_flags) {
    if (mal_value_is_string(value)) {
        *native_flags = false;
        if (node_fs_string_open_flags(mal_value_to_string(value), flags)) return true;
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "open flags must be a supported string or integer");
        return false;
    }
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return false;
    if (!isfinite(number) || number < 0 || number > INT_MAX || trunc(number) != number) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            (const byte *) "open flags must be a non-negative integer");
        return false;
    }
    *flags = (u32) number;
    *native_flags = true;
    return true;
}

static bool node_fs_open_mode(MalVm *vm, MalValue value, u32 *mode) {
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return false;
    if (!isfinite(number) || number < 0 || number > 4294967295.0 || trunc(number) != number) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            (const byte *) "open mode must be a non-negative 32-bit integer");
        return false;
    }
    *mode = (u32) number;
    return true;
}

static MalValue node_fs_open_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *path = node_fs_path_cstr(vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    // Like Node, missing or null flags open for reading and a missing mode is 0o666.
    u32 flags = MAL_POSIX_OPEN_READ;
    bool native_flags = false;
    if (argc >= 2 && !mal_value_is_nil(args[1])
        && !node_fs_open_flags(vm, args[1], &flags, &native_flags)) {
        free(path);
        return mal_value_new_undefined();
    }
    u32 mode = 0666;
    if (argc >= 3 && !mal_value_is_nil(args[2]) &&
        !node_fs_open_mode(vm, args[2], &mode)) {
        free(path);
        return mal_value_new_undefined();
    }
    int fd;
    int err = mal_posix_fs_open(path, flags, native_flags, mode, &fd);
    if (err != 0) {
        node_fs_throw_errno(vm, err, "open", path);
        free(path);
        return mal_value_new_undefined();
    }
    free(path);
    return mal_value_from_f64((f64) fd);
}

/* A stat call's `bigint` option; absent or non-object options select number Stats. */
static bool node_fs_bigint_option(MalVm *vm, MalValue options, bool *bigint) {
    *bigint = false;
    if (!mal_value_is_object(options)) return true;
    MalValue option;
    if (!mal_vm_get_property(vm, options,
            mal_intrinsic_string_key(vm, (const byte *) "bigint"), &option)) {
        return false;
    }
    *bigint = mal_value_is_truthy(option);
    return true;
}

static MalValue node_fs_stat_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    bool throw_if_no_entry = true;
    bool bigint = false;
    if (argc > 1 && mal_value_is_object(args[1])) {
        MalValue option;
        if (!mal_vm_get_property(vm, args[1],
                mal_intrinsic_string_key(vm, (const byte *) "throwIfNoEntry"), &option)) {
            return mal_value_new_undefined();
        }
        throw_if_no_entry = !mal_value_is_boolean(option) || mal_value_is_truthy(option);
        if (!node_fs_bigint_option(vm, args[1], &bigint)) return mal_value_new_undefined();
    }
    char *path = node_fs_path_cstr(vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) {
        return mal_value_new_undefined();
    }
    MalPosixStat st;
    int err = mal_posix_fs_stat(path, &st);
    if (err != 0) {
        if (throw_if_no_entry || (err != ENOENT && err != ENOTDIR)) {
            node_fs_throw_errno(vm, err, "stat", path);
        }
        free(path);
        return mal_value_new_undefined();
    }
    free(path);
    return node_fs_make_stats(vm, node_fs_slot_proto(vm, callee), &st, bigint);
}

static MalValue node_fs_make_statfs(MalVm *vm, const MalPosixStatFs *statfs) {
    MalPosixStatFs st = *statfs;
    MalObject *object = mal_intrinsic_new_object(vm);
    MalValue value = mal_value_from_object(object);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    const struct {
        const char *name;
        f64 number;
    } fields[] = {
        {"type", st.type}, {"bsize", st.bsize}, {"blocks", st.blocks}, {"bfree", st.bfree},
        {"bavail", st.bavail}, {"files", st.files}, {"ffree", st.ffree},
    };
    for (usize i = 0; i < countof(fields); i++) {
        mal_intrinsic_define_data(vm, object, (const byte *) fields[i].name,
            mal_value_from_f64(fields[i].number), NODE_FS_VISIBLE);
    }
    mal_gc_unroot(&root);
    return value;
}

static MalValue node_fs_statfs_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *path = node_fs_path_cstr(vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    MalPosixStatFs st;
    int err = mal_posix_fs_statfs(path, &st);
    if (err != 0) {
        node_fs_throw_errno(vm, err, "statfs", path);
        free(path);
        return mal_value_new_undefined();
    }
    free(path);
    return node_fs_make_statfs(vm, &st);
}

static MalValue node_fs_fstat_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    int fd;
    if (!node_fs_fd(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &fd)) {
        return mal_value_new_undefined();
    }
    bool bigint;
    if (!node_fs_bigint_option(vm, argc > 1 ? args[1] : mal_value_new_undefined(), &bigint)) {
        return mal_value_new_undefined();
    }
    MalPosixStat st;
    int err = mal_posix_fs_fstat(fd, &st);
    if (err != 0) {
        node_fs_throw_errno_with_dest(vm, err, "fstat", nullptr, nullptr);
        return mal_value_new_undefined();
    }
    return node_fs_make_stats(vm, node_fs_slot_proto(vm, callee), &st, bigint);
}

static MalValue node_fs_lstat_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    bool throw_if_no_entry = true;
    bool bigint = false;
    if (argc > 1 && mal_value_is_object(args[1])) {
        MalValue option;
        if (!mal_vm_get_property(vm, args[1],
                mal_intrinsic_string_key(vm, (const byte *) "throwIfNoEntry"), &option)) {
            return mal_value_new_undefined();
        }
        throw_if_no_entry = !mal_value_is_boolean(option) || mal_value_is_truthy(option);
        if (!node_fs_bigint_option(vm, args[1], &bigint)) return mal_value_new_undefined();
    }
    char *path = node_fs_path_cstr(
        vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    MalPosixStat st;
    int err = mal_posix_fs_lstat(path, &st);
    if (err != 0) {
        if (throw_if_no_entry || (err != ENOENT && err != ENOTDIR)) {
            node_fs_throw_errno(vm, err, "lstat", path);
        }
        free(path);
        return mal_value_new_undefined();
    }
    free(path);
    return node_fs_make_stats(vm, node_fs_slot_proto(vm, callee), &st, bigint);
}

static bool node_fs_time_value(MalVm *vm, MalValue value, i64 *seconds, i64 *nanoseconds) {
    f64 milliseconds;
    if (mal_value_is_date_object(value)) {
        milliseconds = mal_value_to_date_object(value)->date_value;
    } else {
        f64 seconds_value;
        if (!mal_value_is_string(value) && !mal_value_is_int32(value) && !mal_value_is_f64(value)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "utimes time must be a finite number, string, or Date");
            return false;
        }
        if (!mal_vm_to_number(vm, value, &seconds_value)) return false;
        milliseconds = !mal_value_is_string(value) && seconds_value < 0
            ? mal_date_now_ms() : seconds_value * 1000.0;
    }
    if (!isfinite(milliseconds)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "utimesSync time must be a finite number or Date");
        return false;
    }
    f64 whole_seconds = floor(milliseconds / 1000.0);
    if (whole_seconds < (f64) INT64_MIN || whole_seconds > (f64) INT64_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            (const byte *) "utimesSync time is outside the supported range");
        return false;
    }
    *seconds = (i64) whole_seconds;
    *nanoseconds = (i64) ((milliseconds - whole_seconds * 1000.0) * 1000000.0);
    return true;
}

static MalValue node_fs_utimes_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *path = node_fs_path_cstr(vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    i64 atime_seconds;
    i64 atime_nanoseconds;
    i64 mtime_seconds;
    i64 mtime_nanoseconds;
    if (!node_fs_time_value(vm,
            argc >= 2 ? args[1] : mal_value_new_undefined(),
            &atime_seconds, &atime_nanoseconds)
        || !node_fs_time_value(vm,
            argc >= 3 ? args[2] : mal_value_new_undefined(),
            &mtime_seconds, &mtime_nanoseconds)) {
        free(path);
        return mal_value_new_undefined();
    }
    int err = mal_posix_fs_utimes(path,
        atime_seconds, atime_nanoseconds, mtime_seconds, mtime_nanoseconds);
    if (err != 0) node_fs_throw_errno(vm, err, "utime", path);
    free(path);
    return mal_value_new_undefined();
}

static char *node_fs_cp_join(const char *left, const char *right);
static void node_fs_array_push(MalValue array, MalValue value);

typedef struct NodeFsDirectoryBatch {
    struct NodeFsDirectoryBatch *next;
    char *relative;
    char *path;
    MalPosixDirent *entries;
    usize count;
} NodeFsDirectoryBatch;

static void node_fs_directory_batches_free(NodeFsDirectoryBatch *batch) {
    while (batch != nullptr) {
        NodeFsDirectoryBatch *next = batch->next;
        free(batch->relative);
        free(batch->path);
        mal_posix_fs_free_dirents(batch->entries, batch->count);
        free(batch);
        batch = next;
    }
}

static int node_fs_scan_directories(const char *path, bool recursive,
    NodeFsDirectoryBatch **first, char **failed_path) {
    NodeFsDirectoryBatch *tail = *first = calloc(1, sizeof(**first));
    if (tail == nullptr || (tail->path = strdup(path)) == nullptr) return ENOMEM;
    for (NodeFsDirectoryBatch *dir = *first; dir != nullptr; dir = dir->next) {
        int err = mal_posix_fs_readdir(dir->path, &dir->entries, &dir->count);
        if (err != 0) {
            *failed_path = strdup(dir->path);
            return err;
        }
        if (!recursive) return 0;
        for (usize i = 0; i < dir->count; i++) {
            MalPosixDirent entry = dir->entries[i];
            if (entry.type != MAL_POSIX_FT_DIR && entry.type != MAL_POSIX_FT_SYMLINK
                && entry.type != MAL_POSIX_FT_OTHER) continue;
            char *child = node_fs_cp_join(dir->path, entry.name);
            if (child == nullptr) return ENOMEM;
            MalPosixStat st;
            if (entry.type != MAL_POSIX_FT_DIR
                && (mal_posix_fs_stat(child, &st) != 0 || st.type != MAL_POSIX_FT_DIR)) {
                free(child);
                continue;
            }
            tail->next = calloc(1, sizeof(*tail));
            if (tail->next == nullptr) { free(child); return ENOMEM; }
            tail = tail->next;
            tail->path = child;
            tail->relative = dir->relative == nullptr ? strdup(entry.name)
                : node_fs_cp_join(dir->relative, entry.name);
            if (tail->relative == nullptr) return ENOMEM;
        }
    }
    return 0;
}

static MalValue node_fs_make_dirent(MalVm *vm, MalObject *proto, MalValue parent,
                                     MalValue name, u32 type) {
    MalObject *dirent = mal_object_new(&vm->heap, proto);
    MalValue value = mal_value_from_object(dirent);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    mal_intrinsic_define_data(vm, dirent, (const byte *) "name", name, NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, dirent, (const byte *) "parentPath", parent, NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, dirent, (const byte *) NODE_FS_TYPE_KEY,
        mal_value_from_i32((i32) type), MAL_PROPERTY_NONE);
    mal_gc_unroot(&root);
    return value;
}

static MalValue node_fs_directory_result(MalVm *vm, NodeFsDirectoryBatch *batch,
    bool with_types, MalObject *proto) {
    MalValue roots[] = {mal_value_from_array_object(mal_intrinsic_new_array(vm, 0)),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (; batch != nullptr; batch = batch->next) {
        if (with_types) roots[1] = node_fs_string_from_cstr(vm, batch->path);
        for (usize i = 0; i < batch->count; i++) {
            MalPosixDirent entry = batch->entries[i];
            if (!with_types && batch->relative != nullptr) {
                char *relative = node_fs_cp_join(batch->relative, entry.name);
                if (relative == nullptr) {
                    mal_vm_throw_allocation_error(vm);
                    goto done;
                }
                roots[2] = node_fs_string_from_cstr(vm, relative);
                free(relative);
            } else {
                roots[2] = node_fs_string_from_cstr(vm, entry.name);
                if (with_types) roots[2] = node_fs_make_dirent(vm, proto, roots[1], roots[2], entry.type);
            }
            node_fs_array_push(roots[0], roots[2]);
        }
    }
done:
    mal_gc_unroot(&root);
    return roots[0];
}

/* Node's C++ GetValidFileMode for UV_FS_COPYFILE: null/undefined is 0, fractions
 * truncate (V8's Int32 cast), and non-finite values fail before the range check. */
static bool node_fs_copy_mode(MalVm *vm, MalValue value, u32 *out) {
    *out = 0;
    if (mal_value_is_undefined(value) || mal_value_is_null(value)) return true;
    if (!mal_ops_is_number(value)) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "mode must be int32 or null/undefined", "ERR_INVALID_ARG_TYPE");
        return false;
    }
    f64 mode = mal_ops_number_as_f64(value);
    if (!isfinite(mode)) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "mode is out of range",
            "ERR_OUT_OF_RANGE");
        return false;
    }
    mode = trunc(mode);
    if (mode < 0 || mode > 7) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "mode is out of range: >= 0 && <= 7", "ERR_OUT_OF_RANGE");
        return false;
    }
    *out = (u32) mode;
    return true;
}

static MalValue node_fs_realpath_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *input = node_fs_path_cstr(vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (input == nullptr) return mal_value_new_undefined();
    MalValue encoding = mal_value_new_undefined();
    bool buffer = false;
    MalRootSpan encoding_root;
    mal_gc_root(&encoding_root, &encoding, 1);
    if (!node_fs_readlink_options(vm, argc > 1 ? args[1] : mal_value_new_undefined(), &encoding, &buffer)) {
        free(input);
        mal_gc_unroot(&encoding_root);
        return mal_value_new_undefined();
    }
    char *resolved;
    int err = mal_posix_fs_realpath(input, &resolved);
    if (err != 0) {
        node_fs_throw_errno(vm, err, "realpath", input);
        free(input);
        mal_gc_unroot(&encoding_root);
        return mal_value_new_undefined();
    }
    MalValue result = buffer
        ? mal_node_buffer_from_owned_bytes(vm, (byte *) resolved, strlen(resolved))
        : mal_node_buffer_encode_bytes(vm, (const byte *) resolved, strlen(resolved), encoding, true);
    if (!buffer) free(resolved);
    free(input);
    mal_gc_unroot(&encoding_root);
    return result;
}

static MalValue node_fs_rename_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *source = node_fs_path_cstr(vm, argc >= 1 ? args[0] : mal_value_new_undefined());
    if (source == nullptr) return mal_value_new_undefined();
    char *destination = node_fs_path_cstr(vm, argc >= 2 ? args[1] : mal_value_new_undefined());
    if (destination == nullptr) {
        free(source);
        return mal_value_new_undefined();
    }
    int err = mal_posix_fs_rename(source, destination);
    if (err != 0) node_fs_throw_errno_with_dest(vm, err, "rename", source, destination);
    free(destination);
    free(source);
    return mal_value_new_undefined();
}

static bool node_fs_mkdtemp_options(MalVm *vm, MalValue *options) {
    if (mal_value_is_nil(*options) || mal_value_is_callable(*options)) {
        *options = mal_value_new_undefined();
        return true;
    }
    MalValue temporary = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &temporary, 1);
    bool ok = true;
    if (mal_value_is_string(*options)) {
        temporary = *options;
        if (!mal_string_equals_ascii(mal_value_to_string(temporary), "buffer")
            && mal_value_is_truthy(temporary) && !mal_node_buffer_encoding_is_known(temporary)) goto invalid_encoding;
    } else if (!mal_value_is_object(*options)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The options argument must be a string or object", "ERR_INVALID_ARG_TYPE");
        ok = false;
    } else {
        if (!mal_vm_get_property(vm, *options, mal_intrinsic_string_key(vm, "encoding"), &temporary)) goto failed;
        if (!mal_value_is_string(temporary)
            || !mal_string_equals_ascii(mal_value_to_string(temporary), "buffer")) {
            if (!mal_vm_get_property(vm, *options, mal_intrinsic_string_key(vm, "encoding"), &temporary)) goto failed;
            if (mal_value_is_truthy(temporary) && !mal_node_buffer_encoding_is_known(temporary)) goto invalid_encoding;
        }
        if (!mal_vm_get_property(vm, *options, mal_intrinsic_string_key(vm, "signal"), &temporary)) goto failed;
        if (!mal_value_is_undefined(temporary)) {
            if (!mal_vm_get_property(vm, *options, mal_intrinsic_string_key(vm, "signal"), &temporary)) goto failed;
            if (!mal_value_is_undefined(temporary)) {
                bool present = mal_value_is_object(temporary) && !mal_value_is_callable(temporary)
                    && mal_vm_has_property(vm, temporary, mal_intrinsic_string_key(vm, "aborted"));
                if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
                if (!present) {
                    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                        "The signal option must be an AbortSignal", "ERR_INVALID_ARG_TYPE");
                    goto failed;
                }
            }
        }
    }
    mal_gc_unroot(&root);
    return ok;
 invalid_encoding:
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "The encoding option is invalid", "ERR_INVALID_ARG_VALUE");
 failed:
    mal_gc_unroot(&root);
    return false;
}

static bool node_fs_mkdtemp_encoding(MalVm *vm, MalValue options, MalValue *encoding) {
    MalValue value = options;
    if (mal_value_is_object(options)
        && !mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "encoding"), &value)) return false;
    if (mal_value_is_string(value) && mal_string_equals_ascii_ci(mal_value_to_string(value), "buffer")) {
        *encoding = mal_value_new_undefined();
    } else if (mal_node_buffer_encoding_is_known(value)) {
        *encoding = value;
    } else {
        *encoding = mal_value_from_string(mal_intrinsic_ascii(vm, "utf8"));
    }
    return true;
}

static char *node_fs_mkdtemp_prefix(MalVm *vm, MalValue prefix, MalValue options, MalValue *encoding) {
    char *path = node_fs_path_cstr(vm, prefix);
    if (path == nullptr) return nullptr;
    if (!node_fs_mkdtemp_encoding(vm, options, encoding)) {
        free(path);
        return nullptr;
    }
    // The binding copies byte prefixes after the final encoding getter has run.
    if (mal_value_is_typed_array_object(prefix)) {
        free(path);
        path = node_fs_path_cstr(vm, prefix);
    }
    return path;
}

static MalValue node_fs_mkdtemp_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) self; (void) callee;
    MalValue roots[] = {argc > 1 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_undefined(new_target)) {
        MalObject *prototype;
        if (!mal_vm_get_prototype_from_constructor(vm, new_target,
                MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) goto failed;
        roots[2] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    }
    if (!node_fs_mkdtemp_options(vm, roots)) goto failed;
    char *prefix = node_fs_mkdtemp_prefix(vm, argc > 0 ? args[0] : mal_value_new_undefined(), roots[0], roots + 1);
    if (prefix == nullptr) goto failed;
    char *created;
    int err = mal_posix_fs_mkdtemp(prefix, &created);
    if (err != 0) {
        node_fs_throw_errno(vm, err, "mkdtemp", created != nullptr ? created : prefix);
        free(created);
        free(prefix);
        goto failed;
    }
    roots[3] = mal_node_buffer_encode_bytes(vm, (const byte *) created, strlen(created), roots[1], true);
    free(created);
    free(prefix);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
    MalValue result = !mal_value_is_undefined(new_target) && !mal_value_is_object(roots[3]) ? roots[2] : roots[3];
    mal_gc_unroot(&root);
    return result;
 failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

typedef struct {
    bool recursive;
    bool force;
    i64 max_retries;
    i64 delay;
} NodeFsRmOptions;

static bool node_fs_rm_options(MalVm *vm, MalValue options, NodeFsRmOptions *out) {
    *out = (NodeFsRmOptions) {.delay = 100};
    if (mal_value_is_undefined(options)) return true;
    if (!mal_value_is_object(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "rm options must be an object");
        return false;
    }
    static const char *names[] = {"recursive", "force", "maxRetries", "retryDelay"};
    for (usize i = 0; i < countof(names); i++) {
        MalValue option;
        if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, names[i]), &option)) return false;
        if (mal_value_is_undefined(option)) continue;
        if (i < 2) {
            if (!mal_value_is_boolean(option)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "rm recursive and force options must be booleans");
                return false;
            }
            if (i == 0) out->recursive = mal_value_is_truthy(option);
            else out->force = mal_value_is_truthy(option);
        } else {
            if (!(mal_value_is_int32(option) || mal_value_is_f64(option))) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "rm retry options must be numbers");
                return false;
            }
            f64 number = mal_ops_number_as_f64(option);
            if (!isfinite(number) || number < 0 || number > INT_MAX || floor(number) != number) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "rm retry options must be non-negative integers");
                return false;
            }
            if (i == 2) out->max_retries = (i64) number;
            else out->delay = (i64) number;
        }
    }
    return true;
}

static bool node_fs_rm_retryable(int err) {
    return err == EBUSY || err == EMFILE || err == ENFILE || err == ENOTEMPTY || err == EPERM;
}

static MalValue node_fs_rm_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    NodeFsRmOptions options;
    if (!node_fs_rm_options(vm, argc > 1 ? args[1] : mal_value_new_undefined(), &options)) {
        return mal_value_new_undefined();
    }
    char *path = node_fs_path_cstr(vm, argc > 0 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    int err;
    i64 retry = 0;
    for (;;) {
        err = mal_posix_fs_rm(path, options.recursive, options.force);
        if (!options.recursive || !node_fs_rm_retryable(err) || retry >= options.max_retries) break;
        mal_posix_fs_sleep_milliseconds(options.delay * ++retry);
    }
    if (err != 0) node_fs_throw_errno(vm, err, options.recursive ? "rm" : "unlink", path);
    free(path);
    return mal_value_new_undefined();
}

static MalValue node_fs_rmdir_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    char *path = node_fs_path_cstr(vm, argc > 0 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) return mal_value_new_undefined();
    int err = mal_posix_fs_rmdir(path);
    if (err != 0) node_fs_throw_errno(vm, err, "rmdir", path);
    free(path);
    return mal_value_new_undefined();
}

static MalValue node_fs_make_fn(MalVm *, MalObject *, const char *, i32, MalNativeFunctionCallback);
static MalValue node_fs_make_fn_slot(MalVm *, MalObject *, const char *, i32, MalNativeFunctionCallback, MalValue);

enum {
    NODE_FS_GLOB_CWD,
    NODE_FS_GLOB_PATTERNS,
    NODE_FS_GLOB_EXCLUDE,
    NODE_FS_GLOB_WITH_TYPES,
    NODE_FS_GLOB_STACK,
    NODE_FS_GLOB_SEEN,
    NODE_FS_GLOB_DONE,
    NODE_FS_GLOB_DIRENT_PROTO,
    NODE_FS_GLOB_STATE_COUNT,
};

static MalValue node_fs_array_get(MalValue array, u32 index) {
    MalValue value = mal_value_new_undefined();
    mal_array_object_dense_get(mal_value_to_array_object(array), index, &value);
    return value;
}

static void node_fs_array_push(MalValue array, MalValue value) {
    MalArrayObject *object = mal_value_to_array_object(array);
    mal_array_object_store(object, mal_key_index(mal_array_object_length(object)), value);
}

static MalValue node_fs_glob_dirent(MalVm *vm, MalValue proto,
    const char *absolute, MalPosixFileType type) {
    const char *separator = strrchr(absolute, '/');
    MalValue roots[3] = {proto, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(proto)));
    roots[2] = node_fs_string_from_cstr(vm, separator == nullptr ? absolute : separator + 1);
    MalObject *dirent = mal_value_to_object(roots[1]);
    mal_intrinsic_define_data(vm, dirent, (const byte *) "name", roots[2], NODE_FS_VISIBLE);
    roots[2] = node_fs_string_from_utf8(vm, (const byte *) absolute,
        separator == nullptr ? 0 : separator == absolute ? 1 : (usize) (separator - absolute));
    mal_intrinsic_define_data(vm, dirent, (const byte *) "parentPath", roots[2], NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, dirent, (const byte *) NODE_FS_TYPE_KEY,
        mal_value_from_i32((i32) type), MAL_PROPERTY_NONE);
    MalValue result = roots[1];
    mal_gc_unroot(&root);
    return result;
}

static bool node_fs_glob_matches(MalVm *vm, MalValue patterns, MalValue path, bool partial) {
    u32 length = mal_array_object_length(mal_value_to_array_object(patterns));
    for (u32 i = 0; i < length; i++) {
        MalValue pattern = node_fs_array_get(patterns, i);
        if (mal_node_path_glob_match(vm, mal_value_to_string(path),
                mal_value_to_string(pattern), partial)) return true;
        if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    }
    return false;
}

static bool node_fs_glob_follows_symlink(MalVm *vm, MalValue patterns, MalValue path) {
    MalString *candidate = mal_value_to_string(path);
    usize candidate_depth = 0;
    bool in_segment = false;
    for (usize i = 0; i < mal_string_length(candidate); i++) {
        if (mal_string_code_unit_at(candidate, i) == '/') in_segment = false;
        else if (!in_segment) { candidate_depth++; in_segment = true; }
    }
    u32 count = mal_array_object_length(mal_value_to_array_object(patterns));
    for (u32 i = 0; i < count; i++) {
        MalString *pattern = mal_value_to_string(node_fs_array_get(patterns, i));
        if (!mal_node_path_glob_match(vm, candidate, pattern, true)) continue;
        usize length = mal_string_length(pattern);
        usize segment = 0;
        usize depth = 0;
        bool recursive_before_link = false;
        for (usize n = 0; n <= length; n++) {
            if (n == length || mal_string_code_unit_at(pattern, n) == '/') {
                if (n - segment == 2 && mal_string_code_unit_at(pattern, segment) == '*'
                    && mal_string_code_unit_at(pattern, segment + 1) == '*' && depth < candidate_depth) {
                    recursive_before_link = true;
                    break;
                }
                if (n > segment) depth++;
                segment = n + 1;
            }
        }
        if (!recursive_before_link) return true;
    }
    return false;
}

// The next match, or undefined once the walk is done or has thrown.
static MalValue node_fs_glob_advance(MalVm *vm, MalValue state) {
    MalValue roots[6] = {state, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue stack = node_fs_array_get(state, NODE_FS_GLOB_STACK);
    MalValue patterns = node_fs_array_get(state, NODE_FS_GLOB_PATTERNS);
    MalValue exclude = node_fs_array_get(state, NODE_FS_GLOB_EXCLUDE);
    bool with_types = mal_value_is_truthy(node_fs_array_get(state, NODE_FS_GLOB_WITH_TYPES));
    MalValue value = mal_value_new_undefined();
    bool done = mal_value_is_truthy(node_fs_array_get(state, NODE_FS_GLOB_DONE));
    while (!done && mal_array_object_length(mal_value_to_array_object(stack)) > 0) {
        value = mal_value_new_undefined();
        MalArrayObject *pending = mal_value_to_array_object(stack);
        u32 length = mal_array_object_length(pending);
        roots[1] = node_fs_array_get(stack, length - 1);
        mal_array_object_set_length(pending, length - 1);
        MalKey key = mal_key_from_value(roots[1]);
        MalObject *seen = mal_value_to_object(node_fs_array_get(state, NODE_FS_GLOB_SEEN));
        MalPropertyLookup seen_entry = mal_object_get_own(seen, key);
        if (seen_entry.present) continue;
        mal_object_set(seen, key, mal_value_new_boolean(true));
        char *relative = node_fs_path_cstr(vm, roots[1]);
        char *cwd = node_fs_path_cstr(vm, node_fs_array_get(state, NODE_FS_GLOB_CWD));
        if (relative == nullptr || cwd == nullptr) { free(relative); free(cwd); break; }
        usize capacity = strlen(cwd) + strlen(relative) + 2;
        char *absolute = malloc(capacity);
        if (absolute == nullptr) {
            free(relative); free(cwd); mal_vm_throw_allocation_error(vm); break;
        }
        if (relative[0] == '/') snprintf(absolute, capacity, "%s", relative);
        else if (strcmp(relative, ".") == 0) snprintf(absolute, capacity, "%s", cwd);
        else snprintf(absolute, capacity, "%s/%s", cwd, relative);
        free(cwd);
        MalPosixStat st;
        int err = mal_posix_fs_lstat(absolute, &st);
        if (err != 0) {
            if (err != ENOENT && err != ENOTDIR) node_fs_throw_errno(vm, err, "lstat", absolute);
            free(absolute); free(relative);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            continue;
        }
        roots[2] = mal_value_new_undefined();
        if (with_types && mal_value_is_callable(exclude)) {
            roots[2] = node_fs_glob_dirent(vm,
                node_fs_array_get(state, NODE_FS_GLOB_DIRENT_PROTO), absolute, st.type);
        }
        bool excluded = false;
        if (mal_value_is_array_object(exclude)) {
            excluded = node_fs_glob_matches(vm, exclude, roots[1], false);
            for (usize n = strlen(relative); !excluded && n > 0; n--) {
                if (relative[n - 1] != '/' || n == 1) continue;
                relative[n - 1] = 0;
                roots[3] = node_fs_string_from_cstr(vm, relative);
                relative[n - 1] = '/';
                MalPropertyLookup parent_seen = mal_object_get_own(seen, mal_key_from_value(roots[3]));
                if (parent_seen.present) break;
                excluded = node_fs_glob_matches(vm, exclude, roots[3], false);
                if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            }
        } else if (mal_value_is_callable(exclude)) {
            MalValue argument = with_types ? roots[2] : roots[1];
            MalCompletion completion = mal_vm_call_value(vm, exclude,
                mal_value_new_undefined(), &argument, 1);
            if (completion.kind == MAL_COMPLETION_THROW) {
                free(absolute); free(relative); break;
            }
            excluded = mal_value_is_truthy(completion.value);
        }
        if (excluded || vm->completion.kind == MAL_COMPLETION_THROW) {
            free(absolute); free(relative);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            continue;
        }
        bool is_directory = st.type == MAL_POSIX_FT_DIR;
        if (st.type == MAL_POSIX_FT_SYMLINK && node_fs_glob_follows_symlink(vm, patterns, roots[1])) {
            MalPosixStat followed;
            if (mal_posix_fs_stat(absolute, &followed) == 0) is_directory = followed.type == MAL_POSIX_FT_DIR;
        }
        bool root_directory = strcmp(relative, ".") == 0;
        bool matched = node_fs_glob_matches(vm, patterns, roots[1], false);
        if (root_directory) {
            u32 pattern_count = mal_array_object_length(mal_value_to_array_object(patterns));
            for (u32 i = 0; i < pattern_count; i++) {
                MalString *pattern = mal_value_to_string(node_fs_array_get(patterns, i));
                if (mal_string_equals_ascii(pattern, "**") || mal_string_equals_ascii(pattern, "**/")) matched = true;
            }
        }
        if (is_directory) {
            usize relative_length = strlen(relative);
            char *with_separator = malloc(relative_length + 2);
            if (with_separator == nullptr) { mal_vm_throw_allocation_error(vm); }
            else {
                memcpy(with_separator, relative, relative_length);
                with_separator[relative_length] = '/'; with_separator[relative_length + 1] = 0;
                roots[3] = node_fs_string_from_cstr(vm, with_separator);
                free(with_separator);
                matched = matched || node_fs_glob_matches(vm, patterns, roots[3], false);
            }
        }
        bool descend = is_directory
            && (root_directory || node_fs_glob_matches(vm, patterns, roots[1], true));
        if (descend && vm->completion.kind != MAL_COMPLETION_THROW) {
            MalPosixDirent *entries;
            usize count;
            err = mal_posix_fs_readdir(absolute, &entries, &count);
            if (err != 0 && err != ENOENT && err != ENOTDIR) {
                node_fs_throw_errno(vm, err, "scandir", absolute);
            } else if (err == 0) {
                for (usize i = count; i > 0; i--) {
                    const char *name = entries[i - 1].name;
                    usize child_capacity = strlen(relative) + strlen(name) + 2;
                    char *child = malloc(child_capacity);
                    if (child == nullptr) { mal_vm_throw_allocation_error(vm); break; }
                    if (strcmp(relative, ".") == 0) snprintf(child, child_capacity, "%s", name);
                    else snprintf(child, child_capacity, "%s/%s", relative, name);
                    roots[4] = node_fs_string_from_cstr(vm, child);
                    free(child);
                    node_fs_array_push(stack, roots[4]);
                }
                mal_posix_fs_free_dirents(entries, count);
            }
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) { free(absolute); free(relative); break; }
        if (matched) {
            if (with_types && mal_value_is_undefined(roots[2])) {
                roots[2] = node_fs_glob_dirent(vm,
                    node_fs_array_get(state, NODE_FS_GLOB_DIRENT_PROTO), absolute, st.type);
            }
            free(absolute); free(relative);
            roots[5] = with_types ? roots[2] : roots[1];
            value = roots[5];
            break;
        }
        free(absolute); free(relative);
        value = mal_value_new_undefined();
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(value)) {
        mal_array_object_store(mal_value_to_array_object(state), mal_key_index(NODE_FS_GLOB_DONE), mal_value_new_boolean(true));
        mal_array_object_store(mal_value_to_array_object(state), mal_key_index(NODE_FS_GLOB_SEEN), mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
    return value;
}

static MalValue node_fs_glob_step(MalVm *vm, MalValue state) {
    MalValue roots[] = {state, node_fs_glob_advance(vm, state), mal_value_new_undefined()};
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "value", roots[1], NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "done",
        mal_value_new_boolean(mal_value_is_undefined(roots[1])), NODE_FS_VISIBLE);
    MalValue result = roots[2];
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_glob_next(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue state = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue roots[2] = {state, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalValue result = node_fs_glob_step(vm, state);
    MalPromiseObject *promise = mal_value_to_promise_object(roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        result = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_array_object_set_length(mal_value_to_array_object(node_fs_array_get(state, NODE_FS_GLOB_STACK)), 0);
        mal_promise_reject(vm, promise, result);
    } else mal_promise_fulfill(vm, promise, result);
    MalValue promise_value = roots[1];
    mal_gc_unroot(&root);
    return promise_value;
}

static MalValue node_fs_glob_return(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    MalValue state = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    mal_array_object_store(mal_value_to_array_object(state), mal_key_index(NODE_FS_GLOB_DONE), mal_value_new_boolean(true));
    mal_array_object_set_length(mal_value_to_array_object(node_fs_array_get(state, NODE_FS_GLOB_STACK)), 0);
    return node_fs_glob_next(vm, self, args, argc, nt, callee);
}

static MalValue node_fs_glob_iterator(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) nt; (void) callee;
    return self;
}

static bool node_fs_glob_patterns(MalVm *vm, MalValue input, MalValue *output, const char *name) {
    if (mal_value_is_string(input)) {
        *output = mal_value_from_array_object(mal_intrinsic_new_array(vm, 1));
        mal_array_object_store(mal_value_to_array_object(*output), mal_key_index(0), input);
        return true;
    }
    if (mal_value_is_array_object(input)) {
        u32 length = mal_array_object_length(mal_value_to_array_object(input));
        *output = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
        for (u32 i = 0; i < length; i++) {
            MalValue pattern;
            if (!mal_vm_get_property(vm, input, mal_key_index(i), &pattern)) return false;
            if (!mal_value_is_string(pattern)) {
                char element[64];
                snprintf(element, sizeof element, "%s[%u]", name, i);
                mal_node_throw_invalid_arg_type(vm, element, "of type string", pattern);
                return false;
            }
            node_fs_array_push(*output, pattern);
        }
        return true;
    }
    mal_node_throw_invalid_arg_type(vm, name, "of type string", input);
    return false;
}

// Validates the patterns and options and returns the walk state, or undefined after a throw.
static MalValue node_fs_glob_state(MalVm *vm, const MalValue *args, i32 argc, MalValue dirent_proto) {
    MalValue roots[7];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_array_object(mal_intrinsic_new_array(vm, NODE_FS_GLOB_STATE_COUNT));
    roots[1] = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!node_fs_glob_patterns(vm, roots[1], &roots[2], "patterns")) goto failed;
    mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index(NODE_FS_GLOB_PATTERNS), roots[2]);
    roots[3] = node_fs_string_from_cstr(vm, ".");
    roots[4] = mal_value_new_undefined();
    roots[5] = mal_value_new_boolean(false);
    if (argc > 1 && !mal_value_is_undefined(args[1])) {
        if (!mal_value_is_object(args[1])) {
            mal_node_throw_invalid_arg_type(vm, "options", "of type object", args[1]);
            goto failed;
        }
        if (!mal_vm_get_property(vm, args[1], mal_intrinsic_string_key(vm, "cwd"), &roots[6])) goto failed;
        if (!mal_value_is_undefined(roots[6])) {
            char *cwd = node_fs_path_cstr(vm, roots[6]);
            if (cwd == nullptr) goto failed;
            roots[3] = node_fs_string_from_cstr(vm, cwd);
            free(cwd);
        }
        if (!mal_vm_get_property(vm, args[1], mal_intrinsic_string_key(vm, "exclude"), &roots[4])
            || !mal_vm_get_property(vm, args[1], mal_intrinsic_string_key(vm, "withFileTypes"), &roots[5])) goto failed;
        if (!mal_value_is_undefined(roots[4]) && !mal_value_is_callable(roots[4])) {
            if (!mal_value_is_array_object(roots[4])) {
                mal_node_throw_invalid_arg_type(vm, "options.exclude", "of type function or string[]", roots[4]);
                goto failed;
            }
            roots[6] = roots[4];
            if (!node_fs_glob_patterns(vm, roots[6], &roots[4], "options.exclude")) goto failed;
        }
    }
    roots[3] = mal_node_path_resolve_path(vm, roots[3]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto failed;
    mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index(NODE_FS_GLOB_CWD), roots[3]);
    mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index(NODE_FS_GLOB_EXCLUDE), roots[4]);
    mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index(NODE_FS_GLOB_WITH_TYPES), roots[5]);
    roots[3] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index(NODE_FS_GLOB_STACK), roots[3]);
    u32 length = mal_array_object_length(mal_value_to_array_object(roots[2]));
    for (u32 i = length; i > 0; i--) {
        char *pattern = node_fs_path_cstr(vm, node_fs_array_get(roots[2], i - 1));
        if (pattern == nullptr) goto failed;
        usize literal = 0;
        usize separator = 0;
        for (; pattern[literal] != 0; literal++) {
            char c = pattern[literal];
            if (c == '*' || c == '?' || c == '[' || c == '{' || ((c == '@' || c == '+' || c == '!') && pattern[literal + 1] == '(')) break;
            if (c == '/') separator = literal;
        }
        if (pattern[literal] != 0) {
            if (separator == 0 && pattern[0] == '/') pattern[1] = 0;
            else pattern[separator] = 0;
        }
        usize seed_length = strlen(pattern);
        while (seed_length > 1 && pattern[seed_length - 1] == '/') pattern[--seed_length] = 0;
        roots[4] = node_fs_string_from_cstr(vm, seed_length == 0 ? "." : pattern);
        free(pattern);
        node_fs_array_push(roots[3], roots[4]);
    }
    roots[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
    mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index(NODE_FS_GLOB_SEEN), roots[3]);
    mal_array_object_store(mal_value_to_array_object(roots[0]), mal_key_index(NODE_FS_GLOB_DIRENT_PROTO), dirent_proto);
    MalValue state = roots[0];
    mal_gc_unroot(&root);
    return state;
failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_glob(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[3] = {node_fs_glob_state(vm, args, argc,
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0)),
        mal_value_new_undefined(), mal_value_new_undefined()};
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ASYNC_ITERATOR_PROTOTYPE])));
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    roots[2] = node_fs_make_fn_slot(vm, fn_proto, "next", 0, node_fs_glob_next, roots[0]);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), "next", roots[2], NODE_FS_VISIBLE);
    roots[2] = node_fs_make_fn_slot(vm, fn_proto, "return", 0, node_fs_glob_return, roots[0]);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), "return", roots[2], NODE_FS_VISIBLE);
    roots[2] = node_fs_make_fn(vm, fn_proto, "[Symbol.asyncIterator]", 0, node_fs_glob_iterator);
    MalPropertyDesc descriptor = mal_intrinsic_data_desc(roots[2], NODE_FS_VISIBLE);
    mal_object_define_own(mal_value_to_object(roots[1]), mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &descriptor);
    MalValue result = roots[1];
    mal_gc_unroot(&root);
    return result;
}

// The remaining matches as an array, or undefined after a throw.
static MalValue node_fs_glob_collect(MalVm *vm, MalValue state) {
    MalValue roots[] = {state, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    for (;;) {
        roots[2] = node_fs_glob_advance(vm, roots[0]);
        if (mal_value_is_undefined(roots[2])) break;
        node_fs_array_push(roots[1], roots[2]);
    }
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[1];
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_glob_sync(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = node_fs_glob_state(vm, args, argc,
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    return node_fs_glob_collect(vm, state);
}

// fs.cp walks an explicit work stack so the asynchronous form can suspend on a filter promise.
typedef enum NodeFsCpPhase {
    NODE_FS_CP_CHECK,
    NODE_FS_CP_DIR_FINISH,
} NodeFsCpPhase;

typedef struct NodeFsCpItem {
    char *src;
    char *dest;
    u32 mode;
    u8 phase;
    bool top;
    bool set_mode;
} NodeFsCpItem;

typedef enum NodeFsCpStatus {
    NODE_FS_CP_DONE,
    NODE_FS_CP_FAILED,
    NODE_FS_CP_FILTER,
} NodeFsCpStatus;

typedef struct NodeFsCp {
    NodeFsCpItem *items;
    usize count;
    usize capacity;
    u32 mode;
    bool dereference;
    bool error_on_exist;
    bool force;
    bool preserve_timestamps;
    bool recursive;
    bool verbatim_symlinks;
    // cpSync keeps Node's native path checks and their plain coded errors.
    bool sync;
    bool filter;
    bool filter_answered;
    bool filter_result;
    int error;
    const char *syscall;
    // A coded failure when set; otherwise `error` is a plain errno failure.
    const char *code;
    // The SystemError prefix, or nullptr for a plain Error carrying only `code`.
    const char *prefix;
    const char *info_code;
    char *message;
    char *path;
    char *dest;
} NodeFsCp;

static void node_fs_cp_free(NodeFsCp *cp) {
    if (cp == nullptr) return;
    for (usize i = 0; i < cp->count; i++) {
        free(cp->items[i].src);
        free(cp->items[i].dest);
    }
    free(cp->items);
    free(cp->message);
    free(cp->path);
    free(cp->dest);
    free(cp);
}

static NodeFsCpStatus node_fs_cp_errno(
    NodeFsCp *cp, int err, const char *syscall, const char *path, const char *dest) {
    cp->error = err;
    cp->syscall = syscall;
    cp->path = path == nullptr ? nullptr : strdup(path);
    cp->dest = dest == nullptr ? nullptr : strdup(dest);
    return NODE_FS_CP_FAILED;
}

static NodeFsCpStatus node_fs_cp_fail(NodeFsCp *cp, const char *code, const char *prefix,
    const char *info_code, int err, const char *path, const char *format, ...) {
    va_list args;
    va_start(args, format);
    int length = vsnprintf(nullptr, 0, format, args);
    va_end(args);
    cp->message = length < 0 ? nullptr : malloc((usize) length + 1);
    if (cp->message != nullptr) {
        va_start(args, format);
        vsnprintf(cp->message, (usize) length + 1, format, args);
        va_end(args);
    }
    cp->code = code;
    cp->prefix = prefix;
    cp->info_code = info_code;
    cp->error = err;
    cp->syscall = "cp";
    cp->path = path == nullptr ? nullptr : strdup(path);
    return NODE_FS_CP_FAILED;
}

static bool node_fs_cp_push(NodeFsCp *cp, char *src, char *dest, NodeFsCpPhase phase,
    bool top, u32 mode, bool set_mode) {
    if (src != nullptr && dest != nullptr && cp->count == cp->capacity) {
        usize capacity = cp->capacity == 0 ? 16 : cp->capacity * 2;
        NodeFsCpItem *items = realloc(cp->items, capacity * sizeof(NodeFsCpItem));
        if (items != nullptr) {
            cp->items = items;
            cp->capacity = capacity;
        }
    }
    if (src == nullptr || dest == nullptr || cp->count == cp->capacity) {
        free(src);
        free(dest);
        return false;
    }
    cp->items[cp->count++] = (NodeFsCpItem) {
        .src = src, .dest = dest, .mode = mode, .phase = (u8) phase, .top = top, .set_mode = set_mode};
    return true;
}

// path.posix.normalize; `keep_trailing` preserves a trailing separator as normalize does
// and resolve does not.
static char *node_fs_cp_normalize(const char *path, bool keep_trailing) {
    usize length = strlen(path);
    char *out = malloc(length + 2);
    if (out == nullptr) return nullptr;
    bool absolute = length > 0 && path[0] == '/';
    usize used = 0;
    usize segments = 0;
    for (usize i = 0; i < length;) {
        while (i < length && path[i] == '/') i++;
        usize start = i;
        while (i < length && path[i] != '/') i++;
        usize size = i - start;
        if (size == 0 || (size == 1 && path[start] == '.')) continue;
        if (size == 2 && path[start] == '.' && path[start + 1] == '.') {
            usize last = used;
            while (last > 0 && out[last - 1] != '/') last--;
            bool parent = used - last == 2 && out[last] == '.' && out[last + 1] == '.';
            if (segments > 0 && !parent) {
                used = last > 0 ? last - 1 : 0;
                segments--;
                continue;
            }
            if (absolute) continue;
        }
        if (used > 0) out[used++] = '/';
        memcpy(out + used, path + start, size);
        used += size;
        if (!(size == 2 && path[start] == '.' && path[start + 1] == '.')) segments++;
    }
    if (absolute) {
        memmove(out + 1, out, used);
        out[0] = '/';
        used++;
    } else if (used == 0) {
        out[used++] = '.';
    }
    if (keep_trailing && length > 0 && path[length - 1] == '/' && out[used - 1] != '/') out[used++] = '/';
    out[used] = '\0';
    return out;
}

static char *node_fs_cp_join(const char *left, const char *right) {
    usize capacity = strlen(left) + strlen(right) + 2;
    char *joined = malloc(capacity);
    if (joined == nullptr) return nullptr;
    snprintf(joined, capacity, "%s/%s", left, right);
    char *normalized = node_fs_cp_normalize(joined, true);
    free(joined);
    return normalized;
}

// path.posix.dirname
static char *node_fs_cp_dirname(const char *path) {
    usize length = strlen(path);
    if (length == 0) return strdup(".");
    usize end = length;
    while (end > 1 && path[end - 1] == '/') end--;
    while (end > 0 && path[end - 1] != '/') end--;
    if (end == 0) return strdup(".");
    while (end > 1 && path[end - 1] == '/') end--;
    return strndup(path, end);
}

// path.posix.resolve(base, path) against the current directory.
static char *node_fs_cp_resolve(const char *base, const char *path) {
    if (path[0] == '/') return node_fs_cp_normalize(path, false);
    char cwd[PATH_MAX];
    if (base[0] != '/' && getcwd(cwd, sizeof cwd) == nullptr) cwd[0] = '\0';
    usize capacity = strlen(cwd) + strlen(base) + strlen(path) + 3;
    char *joined = malloc(capacity);
    if (joined == nullptr) return nullptr;
    if (base[0] == '/') snprintf(joined, capacity, "%s/%s", base, path);
    else snprintf(joined, capacity, "%s/%s/%s", cwd, base, path);
    char *resolved = node_fs_cp_normalize(joined, false);
    free(joined);
    return resolved;
}

// Node's isSrcSubdir: every resolved segment of src prefixes dest's.
static bool node_fs_cp_is_subdir(const char *src, const char *dest) {
    char *a = node_fs_cp_resolve(".", src);
    char *b = node_fs_cp_resolve(".", dest);
    bool result = false;
    if (a != nullptr && b != nullptr) {
        usize length = strlen(a);
        result = strcmp(a, "/") == 0
            || (strncmp(a, b, length) == 0 && (b[length] == '/' || b[length] == '\0'));
    }
    free(a);
    free(b);
    return result;
}

static bool node_fs_cp_identical(const MalPosixStat *src, const MalPosixStat *dest) {
    return dest->ino != 0 && dest->dev != 0 && dest->ino == src->ino && dest->dev == src->dev;
}

static int node_fs_cp_stat(const NodeFsCp *cp, const char *path, MalPosixStat *out) {
    return cp->dereference ? mal_posix_fs_stat(path, out) : mal_posix_fs_lstat(path, out);
}

static NodeFsCpStatus node_fs_cp_set_times(NodeFsCp *cp, const char *src, const char *dest) {
    MalPosixStat st;
    int err = mal_posix_fs_stat(src, &st);
    if (err != 0) return node_fs_cp_errno(cp, err, "stat", src, nullptr);
    // Node copies the millisecond Date values, not the native nanosecond timestamps.
    f64 atime = floor(st.atime_ms / 1000.0);
    f64 mtime = floor(st.mtime_ms / 1000.0);
    err = mal_posix_fs_utimes(dest, (i64) atime, (i64) llround((st.atime_ms - atime * 1000.0) * 1e6),
        (i64) mtime, (i64) llround((st.mtime_ms - mtime * 1000.0) * 1e6));
    if (err != 0) return node_fs_cp_errno(cp, err, "utime", dest, nullptr);
    return NODE_FS_CP_DONE;
}

static NodeFsCpStatus node_fs_cp_copy_file(NodeFsCp *cp, const char *src, const char *dest, u32 mode) {
    int err = mal_posix_fs_copy_file_mode(src, dest, cp->mode);
    if (err != 0) return node_fs_cp_errno(cp, err, "copyfile", src, dest);
    if (cp->preserve_timestamps) {
        if ((mode & 0200) == 0 && (err = mal_posix_fs_chmod(dest, (mode | 0200) & 07777)) != 0) {
            return node_fs_cp_errno(cp, err, "chmod", dest, nullptr);
        }
        if (node_fs_cp_set_times(cp, src, dest) != NODE_FS_CP_DONE) return NODE_FS_CP_FAILED;
    }
    err = mal_posix_fs_chmod(dest, mode & 07777);
    return err == 0 ? NODE_FS_CP_DONE : node_fs_cp_errno(cp, err, "chmod", dest, nullptr);
}

static NodeFsCpStatus node_fs_cp_exists_error(NodeFsCp *cp, const char *dest) {
    return node_fs_cp_fail(cp, "ERR_FS_CP_EEXIST", "Target already exists", "EEXIST", EEXIST, dest,
        "%s already exists", dest);
}

static NodeFsCpStatus node_fs_cp_dir(NodeFsCp *cp, const char *src, const char *dest,
    const MalPosixStat *src_stat, bool dest_exists) {
    if (!dest_exists) {
        int err = mal_posix_fs_mkdir_mode(dest, false, 0777, nullptr);
        if (err != 0) return node_fs_cp_errno(cp, err, "mkdir", dest, nullptr);
        if (!node_fs_cp_push(cp, strdup(src), strdup(dest), NODE_FS_CP_DIR_FINISH, false,
                src_stat->mode, true)) return node_fs_cp_errno(cp, ENOMEM, "cp", src, nullptr);
    } else {
        if (cp->error_on_exist && !cp->force) return node_fs_cp_exists_error(cp, dest);
        if (cp->preserve_timestamps && !node_fs_cp_push(cp, strdup(src), strdup(dest),
                NODE_FS_CP_DIR_FINISH, false, 0, false)) return node_fs_cp_errno(cp, ENOMEM, "cp", src, nullptr);
    }
    MalPosixDirent *entries;
    usize count;
    int err = mal_posix_fs_readdir(src, &entries, &count);
    if (err != 0) return node_fs_cp_errno(cp, err, "opendir", src, nullptr);
    bool ok = true;
    for (usize i = count; ok && i > 0; i--) {
        ok = node_fs_cp_push(cp, node_fs_cp_join(src, entries[i - 1].name),
            node_fs_cp_join(dest, entries[i - 1].name), NODE_FS_CP_CHECK, false, 0, false);
    }
    mal_posix_fs_free_dirents(entries, count);
    return ok ? NODE_FS_CP_DONE : node_fs_cp_errno(cp, ENOMEM, "cp", src, nullptr);
}

static NodeFsCpStatus node_fs_cp_link(NodeFsCp *cp, const char *src, const char *dest, bool dest_exists) {
    byte *bytes;
    usize length;
    int err = mal_posix_fs_readlink(src, &bytes, &length);
    if (err != 0) return node_fs_cp_errno(cp, err, "readlink", src, nullptr);
    char *target = strndup((const char *) bytes, length);
    free(bytes);
    char *resolved_dest = nullptr;
    NodeFsCpStatus status = NODE_FS_CP_DONE;
    if (target == nullptr) return node_fs_cp_errno(cp, ENOMEM, "readlink", src, nullptr);
    if (!cp->verbatim_symlinks && target[0] != '/') {
        char *parent = node_fs_cp_dirname(src);
        char *absolute = parent == nullptr ? nullptr : node_fs_cp_resolve(parent, target);
        free(parent);
        free(target);
        target = absolute;
        if (target == nullptr) return node_fs_cp_errno(cp, ENOMEM, "readlink", src, nullptr);
    }
    if (dest_exists) {
        err = mal_posix_fs_readlink(dest, &bytes, &length);
        if (err != 0 && err != EINVAL) {
            status = node_fs_cp_errno(cp, err, "readlink", dest, nullptr);
            goto done;
        }
    }
    if (dest_exists && err == 0) {
        resolved_dest = strndup((const char *) bytes, length);
        free(bytes);
        if (resolved_dest != nullptr && resolved_dest[0] != '/') {
            char *parent = node_fs_cp_dirname(dest);
            char *absolute = parent == nullptr ? nullptr : node_fs_cp_resolve(parent, resolved_dest);
            free(parent);
            free(resolved_dest);
            resolved_dest = absolute;
        }
        if (resolved_dest == nullptr) {
            status = node_fs_cp_errno(cp, ENOMEM, "readlink", dest, nullptr);
            goto done;
        }
        MalPosixStat st;
        bool src_is_dir = mal_posix_fs_stat(src, &st) == 0 && st.type == MAL_POSIX_FT_DIR;
        if (src_is_dir && node_fs_cp_is_subdir(target, resolved_dest)) {
            status = node_fs_cp_fail(cp, "ERR_FS_CP_EINVAL", "Invalid src or dest", "EINVAL", EINVAL,
                dest, "cannot copy %s to a subdirectory of self %s", target, resolved_dest);
            goto done;
        }
        bool overwrites_dir = src_is_dir;
        if (cp->sync) {
            err = mal_posix_fs_stat(dest, &st);
            if (err != 0) {
                status = node_fs_cp_errno(cp, err, "stat", dest, nullptr);
                goto done;
            }
            overwrites_dir = st.type == MAL_POSIX_FT_DIR;
        }
        if (overwrites_dir && node_fs_cp_is_subdir(resolved_dest, target)) {
            status = node_fs_cp_fail(cp, "ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY",
                "Cannot overwrite symlink in subdirectory of self", "EINVAL", EINVAL, dest,
                "cannot overwrite %s with %s", resolved_dest, target);
            goto done;
        }
        err = mal_posix_fs_unlink(dest);
        if (err != 0) {
            status = node_fs_cp_errno(cp, err, "unlink", dest, nullptr);
            goto done;
        }
    }
    err = mal_posix_fs_symlink(target, dest);
    if (err != 0) status = node_fs_cp_errno(cp, err, "symlink", target, dest);
done:
    free(target);
    free(resolved_dest);
    return status;
}

// cpSyncCheckPaths: Node's native checks report plain coded Errors, and a source directory
// is printed with a trailing separator.
static NodeFsCpStatus node_fs_cp_check_sync(NodeFsCp *cp, const char *src, const char *dest,
    const MalPosixStat *src_stat, const MalPosixStat *dest_stat, bool dest_exists) {
    bool src_dir = src_stat->type == MAL_POSIX_FT_DIR;
    if (dest_exists) {
        bool dest_dir = dest_stat->type == MAL_POSIX_FT_DIR;
        if (node_fs_cp_identical(src_stat, dest_stat)) {
            return node_fs_cp_fail(cp, "ERR_FS_CP_EINVAL", nullptr, nullptr, EINVAL, nullptr,
                "src and dest cannot be the same %s", dest);
        }
        if (src_dir && !dest_dir) {
            return node_fs_cp_fail(cp, "ERR_FS_CP_DIR_TO_NON_DIR", nullptr, nullptr, EISDIR, nullptr,
                "Cannot overwrite non-directory %s with directory %s", dest, src);
        }
        if (!src_dir && dest_dir) {
            return node_fs_cp_fail(cp, "ERR_FS_CP_NON_DIR_TO_DIR", nullptr, nullptr, ENOTDIR, nullptr,
                "Cannot overwrite directory %s with non-directory %s", dest, src);
        }
    }
    if (!src_dir) return NODE_FS_CP_DONE;
    usize length = strlen(src);
    bool slash = length > 0 && src[length - 1] == '/';
    const char *separator = slash ? "" : "/";
    if (strncmp(dest, src, length) == 0 && (slash || dest[length] == '/')) {
        return node_fs_cp_fail(cp, "ERR_FS_CP_EINVAL", nullptr, nullptr, EINVAL, nullptr,
            "Cannot copy %s%s to a subdirectory of self %s", src, separator, dest);
    }
    if (!cp->recursive) {
        return node_fs_cp_fail(cp, "ERR_FS_EISDIR", nullptr, nullptr, EISDIR, nullptr,
            "Recursive option not enabled, cannot copy a directory: %s%s", src, separator);
    }
    return NODE_FS_CP_DONE;
}

// checkPaths and, for the top-level call, checkParentPaths of Node's promise-based cp.
static NodeFsCpStatus node_fs_cp_check(NodeFsCp *cp, const char *src, const char *dest,
    const MalPosixStat *src_stat, const MalPosixStat *dest_stat, bool dest_exists, bool top) {
    bool src_dir = src_stat->type == MAL_POSIX_FT_DIR;
    if (dest_exists) {
        bool dest_dir = dest_stat->type == MAL_POSIX_FT_DIR;
        if (node_fs_cp_identical(src_stat, dest_stat)) {
            return node_fs_cp_fail(cp, "ERR_FS_CP_EINVAL", "Invalid src or dest", "EINVAL", EINVAL,
                dest, "src and dest cannot be the same");
        }
        if (src_dir && !dest_dir) {
            return node_fs_cp_fail(cp, "ERR_FS_CP_DIR_TO_NON_DIR",
                "Cannot overwrite non-directory with directory", "EISDIR", EISDIR, dest,
                "cannot overwrite non-directory %s with directory %s", dest, src);
        }
        if (!src_dir && dest_dir) {
            return node_fs_cp_fail(cp, "ERR_FS_CP_NON_DIR_TO_DIR",
                "Cannot overwrite directory with non-directory", "ENOTDIR", ENOTDIR, dest,
                "cannot overwrite directory %s with non-directory %s", dest, src);
        }
    }
    if (src_dir && node_fs_cp_is_subdir(src, dest)) {
        return node_fs_cp_fail(cp, "ERR_FS_CP_EINVAL", "Invalid src or dest", "EINVAL", EINVAL, dest,
            "cannot copy %s to a subdirectory of self %s", src, dest);
    }
    if (!top) return NODE_FS_CP_DONE;
    char *src_dir_name = node_fs_cp_dirname(src);
    char *src_parent = src_dir_name == nullptr ? nullptr : node_fs_cp_resolve(".", src_dir_name);
    free(src_dir_name);
    char *current = strdup(dest);
    NodeFsCpStatus status = NODE_FS_CP_DONE;
    while (src_parent != nullptr && current != nullptr) {
        char *dir_name = node_fs_cp_dirname(current);
        char *parent = dir_name == nullptr ? nullptr : node_fs_cp_resolve(".", dir_name);
        free(dir_name);
        if (parent == nullptr || strcmp(parent, src_parent) == 0 || strcmp(parent, "/") == 0) {
            free(parent);
            break;
        }
        MalPosixStat st;
        int err = mal_posix_fs_stat(parent, &st);
        if (err == 0 && node_fs_cp_identical(src_stat, &st)) {
            status = node_fs_cp_fail(cp, "ERR_FS_CP_EINVAL", "Invalid src or dest", "EINVAL", EINVAL,
                current, "cannot copy %s to a subdirectory of self %s", src, current);
        } else if (err != 0 && err != ENOENT) {
            status = node_fs_cp_errno(cp, err, "stat", parent, nullptr);
        }
        free(current);
        current = parent;
        if (err != 0 || status != NODE_FS_CP_DONE) break;
    }
    free(src_parent);
    free(current);
    return status;
}

static NodeFsCpStatus node_fs_cp_entry(NodeFsCp *cp, const char *src, const char *dest, bool top) {
    const char *stat_syscall = cp->dereference ? "stat" : "lstat";
    MalPosixStat src_stat;
    MalPosixStat dest_stat;
    int err = node_fs_cp_stat(cp, src, &src_stat);
    if (err != 0) return node_fs_cp_errno(cp, err, stat_syscall, src, nullptr);
    err = node_fs_cp_stat(cp, dest, &dest_stat);
    if (err != 0 && err != ENOENT) return node_fs_cp_errno(cp, err, stat_syscall, dest, nullptr);
    bool dest_exists = err == 0;
    NodeFsCpStatus status = NODE_FS_CP_DONE;
    if (cp->sync && top) status = node_fs_cp_check_sync(cp, src, dest, &src_stat, &dest_stat, dest_exists);
    else if (!cp->sync) status = node_fs_cp_check(cp, src, dest, &src_stat, &dest_stat, dest_exists, top);
    if (status != NODE_FS_CP_DONE) return status;
    if (top) {
        char *parent = node_fs_cp_dirname(dest);
        if (parent == nullptr) return node_fs_cp_errno(cp, ENOMEM, "mkdir", dest, nullptr);
        MalPosixStat st;
        err = mal_posix_fs_stat(parent, &st);
        if (err == ENOENT) err = mal_posix_fs_mkdir_mode(parent, true, 0777, nullptr);
        if (err != 0) status = node_fs_cp_errno(cp, err, "mkdir", parent, nullptr);
        free(parent);
        if (status != NODE_FS_CP_DONE) return status;
    }
    switch (src_stat.type) {
        case MAL_POSIX_FT_DIR:
            if (!cp->recursive) {
                return node_fs_cp_fail(cp, "ERR_FS_EISDIR", "Path is a directory", "EISDIR", EISDIR,
                    src, "%s is a directory (not copied)", src);
            }
            return node_fs_cp_dir(cp, src, dest, &src_stat, dest_exists);
        case MAL_POSIX_FT_FILE:
        case MAL_POSIX_FT_BLOCK:
        case MAL_POSIX_FT_CHARACTER:
            if (!dest_exists) return node_fs_cp_copy_file(cp, src, dest, src_stat.mode);
            if (cp->force) {
                err = mal_posix_fs_unlink(dest);
                if (err != 0) return node_fs_cp_errno(cp, err, "unlink", dest, nullptr);
                return node_fs_cp_copy_file(cp, src, dest, src_stat.mode);
            }
            return cp->error_on_exist ? node_fs_cp_exists_error(cp, dest) : NODE_FS_CP_DONE;
        case MAL_POSIX_FT_SYMLINK:
            return node_fs_cp_link(cp, src, dest, dest_exists);
        case MAL_POSIX_FT_SOCKET:
            return node_fs_cp_fail(cp, "ERR_FS_CP_SOCKET", "Cannot copy a socket file", "EINVAL",
                EINVAL, dest, "cannot copy a socket file: %s", dest);
        case MAL_POSIX_FT_FIFO:
            return node_fs_cp_fail(cp, "ERR_FS_CP_FIFO_PIPE", "Cannot copy a FIFO pipe", "EINVAL",
                EINVAL, dest, "cannot copy a FIFO pipe: %s", dest);
        default:
            return node_fs_cp_fail(cp, "ERR_FS_CP_UNKNOWN", "Cannot copy an unknown file type",
                "EINVAL", EINVAL, dest, "cannot copy an unknown file type: %s", dest);
    }
}

// Runs until done or failed, or until the next item needs the filter's answer.
static NodeFsCpStatus node_fs_cp_run(NodeFsCp *cp) {
    while (cp->count > 0) {
        NodeFsCpItem item = cp->items[cp->count - 1];
        bool check = item.phase == NODE_FS_CP_CHECK;
        if (check && cp->filter && !cp->filter_answered) return NODE_FS_CP_FILTER;
        cp->count--;
        NodeFsCpStatus status = NODE_FS_CP_DONE;
        if (!check) {
            if (cp->preserve_timestamps) status = node_fs_cp_set_times(cp, item.src, item.dest);
            int err = status == NODE_FS_CP_DONE && item.set_mode
                ? mal_posix_fs_chmod(item.dest, item.mode & 07777) : 0;
            if (err != 0) status = node_fs_cp_errno(cp, err, "chmod", item.dest, nullptr);
        } else {
            bool copy = !cp->filter || cp->filter_result;
            cp->filter_answered = false;
            if (copy) status = node_fs_cp_entry(cp, item.src, item.dest, item.top);
        }
        free(item.src);
        free(item.dest);
        if (status != NODE_FS_CP_DONE) return status;
    }
    return NODE_FS_CP_DONE;
}

/* ---------------------------------------------------------------------------
 * Callback stat and buffered file Readable.
 * --------------------------------------------------------------------------- */

static void node_fs_clear_completion(MalVm *vm) {
    vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_NORMAL,
        .value = mal_value_new_undefined(),
    };
}

static MalValue node_fs_stream_get(MalVm *vm, MalValue state, const char *name);
static void node_fs_stream_set(MalVm *vm, MalValue state, const char *name, MalValue value);

typedef struct NodeFsDir {
    MalObject object;
    MalObjectStorage storage;
    DIR *stream;
    MalPosixDirent *entries;
    usize count;
    usize index;
    u32 buffer_size;
    bool closed;
    MalValue path;
    MalValue dirent_proto;
    MalValue queue;
} NodeFsDir;

typedef enum NodeFsDirOperation {
    NODE_FS_DIR_READ, NODE_FS_DIR_CLOSE, NODE_FS_DIR_ITER_NEXT, NODE_FS_DIR_ITER_RETURN,
} NodeFsDirOperation;

typedef struct NodeFsDirJob {
    DIR *stream;
    MalPosixDirent *entries;
    usize count;
    u32 buffer_size;
    int err;
} NodeFsDirJob;

static void node_fs_dir_trace(MalHeapHeader *cell) {
    NodeFsDir *dir = (NodeFsDir *) cell;
    mal_gc_mark_value(dir->path);
    mal_gc_mark_value(dir->dirent_proto);
    mal_gc_mark_value(dir->queue);
}

static void node_fs_dir_clear_entries(NodeFsDir *dir) {
    mal_posix_fs_free_dirents(dir->entries, dir->count);
    dir->entries = nullptr;
    dir->count = dir->index = 0;
}

static void node_fs_dir_finalize(MalHeapHeader *cell) {
    NodeFsDir *dir = (NodeFsDir *) cell;
    if (dir->stream != nullptr) closedir(dir->stream);
    dir->stream = nullptr;
    dir->closed = true;
    node_fs_dir_clear_entries(dir);
}

static NodeFsDir *node_fs_dir_handle(MalVm *vm, MalValue self) {
    if (mal_value_is_heap_type(self, MAL_HEAP_NODE_FS_DIR_OBJECT)) return (NodeFsDir *) mal_value_to_heap(self);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value of this must be of type Dir", "ERR_INVALID_THIS");
    return nullptr;
}

static void node_fs_dir_throw_closed(MalVm *vm) {
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Directory handle was closed", "ERR_DIR_CLOSED");
}

static bool node_fs_dir_sync_available(MalVm *vm, NodeFsDir *dir) {
    if (dir == nullptr) return false;
    if (dir->closed) node_fs_dir_throw_closed(vm);
    else if (!mal_value_is_undefined(dir->queue))
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Cannot do synchronous work on directory handle with concurrent asynchronous operations",
            "ERR_DIR_CONCURRENT_OPERATION");
    else return true;
    return false;
}

static MalValue node_fs_dir_take_entry(MalVm *vm, NodeFsDir *dir) {
    if (dir->index == dir->count) return mal_value_new_null();
    MalPosixDirent entry = dir->entries[dir->index++];
    MalValue name = node_fs_string_from_cstr(vm, entry.name);
    MalRootSpan root;
    mal_gc_root(&root, &name, 1);
    MalValue value = node_fs_make_dirent(vm, mal_value_to_object(dir->dirent_proto), dir->path, name, entry.type);
    mal_gc_unroot(&root);
    return value;
}

static MalValue node_fs_dir_callback_task(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(task, 0),
        mal_native_function_object_get_slot(task, 1), mal_native_function_object_get_slot(task, 2)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    i32 count = mal_value_is_null(roots[1]) && !mal_value_is_undefined(roots[2]) ? 2 : 1;
    mal_vm_call_value(vm, roots[0], mal_value_new_undefined(), roots + 1, count);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Node delivers Dir callbacks asynchronously even when the result is already known. */
static void node_fs_dir_defer_callback(MalVm *vm, MalValue callback, MalValue error, MalValue value) {
    MalValue slots[] = {callback, error, value};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    MalValue task = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, ""), node_fs_dir_callback_task, slots, countof(slots)));
    mal_vm_enqueue_next_tick(vm, task);
    mal_gc_unroot(&root);
}

static bool node_fs_dir_callback_argument(MalVm *vm, const MalValue *args, i32 argc,
    MalValue *callback) {
    *callback = argc > 0 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_undefined(*callback) || mal_value_is_callable(*callback)) return true;
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "The \"callback\" argument must be of type function", "ERR_INVALID_ARG_TYPE");
    return false;
}

static void node_fs_dir_complete(MalVm *vm, NodeFsDirOperation op, MalValue completion,
                                 MalValue error, MalValue value, bool next_tick) {
    if (mal_value_is_promise_object(completion)) {
        MalPromiseObject *promise = mal_value_to_promise_object(completion);
        if (!mal_value_is_null(error)) mal_promise_reject(vm, promise, error);
        else {
            if (op == NODE_FS_DIR_ITER_NEXT || op == NODE_FS_DIR_ITER_RETURN) {
                bool done = op == NODE_FS_DIR_ITER_RETURN || mal_value_is_null(value);
                value = mal_vm_create_iter_result(vm, done ? mal_value_new_undefined() : value, done);
            }
            mal_promise_fulfill(vm, promise, value);
        }
    } else if (next_tick) node_fs_dir_defer_callback(vm, completion, error, value);
    else {
        MalValue args[] = {error, value};
        mal_vm_call_value(vm, completion, mal_value_new_undefined(), args,
            mal_value_is_null(error) && op == NODE_FS_DIR_READ ? 2 : 1);
    }
}

static void node_fs_dir_operation(MalVm *vm, NodeFsDir *dir, NodeFsDirOperation op, MalValue completion);

static void node_fs_dir_drain(MalVm *vm, void *data, MalValue self, bool is_reject) {
    NodeFsDir *dir = (NodeFsDir *) mal_value_to_heap(self);
    MalValue queue = dir->queue;
    MalRootSpan root;
    mal_gc_root(&root, &queue, 1);
    mal_gc_write_barrier(dir->queue);
    dir->queue = mal_value_new_undefined();
    MalArrayObject *ops = mal_value_to_array_object(queue);
    for (u32 i = 0; i < mal_array_object_length(ops); i += 2) {
        node_fs_dir_operation(vm, dir, (NodeFsDirOperation) mal_value_to_i32(node_fs_array_get(queue, i)),
            node_fs_array_get(queue, i + 1));
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
    }
    mal_gc_unroot(&root);
}

static void node_fs_dir_job_run(void *data) {
    NodeFsDirJob *job = data;
    if (job->buffer_size != 0) {
        job->err = mal_posix_fs_readdir_batch(job->stream, job->buffer_size, &job->entries, &job->count);
    } else {
        if (closedir(job->stream) != 0) job->err = errno;
        job->stream = nullptr;
    }
}

static void node_fs_dir_job_free(void *data) {
    NodeFsDirJob *job = data;
    if (job->stream != nullptr) closedir(job->stream);
    mal_posix_fs_free_dirents(job->entries, job->count);
    free(job);
}

static MalValue node_fs_errno_value(MalVm *vm, int error, const char *syscall, const char *path);

static void node_fs_dir_job_settle(MalVm *vm, void *data, bool cancelled, u32 tag,
                                   MalValue values[MAL_BLOCKING_JOB_VALUES]) {
    NodeFsDir *dir = (NodeFsDir *) mal_value_to_heap(values[0]);
    NodeFsDirJob *job = data;
    NodeFsDirOperation op = (NodeFsDirOperation) tag;
    bool reading = op == NODE_FS_DIR_READ || op == NODE_FS_DIR_ITER_NEXT;
    int err = cancelled ? ECANCELED : job->err;
    MalValue value = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    if (reading) {
        if (!cancelled) {
            dir->stream = job->stream;
            job->stream = nullptr;
            dir->entries = job->entries;
            dir->count = job->count;
            job->entries = nullptr;
            job->count = 0;
            if (err == 0) value = node_fs_dir_take_entry(vm, dir);
        } else dir->closed = true;
        // A read or close issued by the callback joins the same queue until the next tick.
        mal_vm_enqueue_next_tick_job(vm, node_fs_dir_drain, nullptr, values[0]);
        if (op == NODE_FS_DIR_ITER_NEXT && mal_value_is_null(value)) node_fs_dir_finalize(&dir->object.header);
    }
    MalValue error = err == 0 ? mal_value_new_null()
        : node_fs_errno_value(vm, err, reading ? "readdir" : "closedir", nullptr);
    node_fs_dir_complete(vm, op, values[1], error, value, false);
    mal_gc_unroot(&root);
}

static void node_fs_dir_operation(MalVm *vm, NodeFsDir *dir, NodeFsDirOperation op, MalValue completion) {
    bool reading = op == NODE_FS_DIR_READ || op == NODE_FS_DIR_ITER_NEXT;
    if (dir->closed) {
        MalValue error = mal_value_new_null();
        if (op == NODE_FS_DIR_READ || op == NODE_FS_DIR_CLOSE) {
            node_fs_dir_throw_closed(vm);
            error = vm->completion.value;
            node_fs_clear_completion(vm);
        }
        node_fs_dir_complete(vm, op, completion, error, mal_value_new_null(), true);
        return;
    }
    if (!mal_value_is_undefined(dir->queue)) {
        MalArrayObject *queue = mal_value_to_array_object(dir->queue);
        MalValue pair[] = {mal_value_from_i32((i32) op), completion};
        if (!mal_array_object_dense_append_many(queue, pair, countof(pair))) mal_vm_throw_allocation_error(vm);
        return;
    }
    if (reading && dir->index < dir->count) {
        node_fs_dir_complete(vm, op, completion, mal_value_new_null(), node_fs_dir_take_entry(vm, dir), true);
        return;
    }
    node_fs_dir_clear_entries(dir);
    NodeFsDirJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    // Exclusive ownership passes to the worker, including cleanup if teardown abandons its completion.
    job->stream = dir->stream;
    job->buffer_size = reading ? dir->buffer_size : 0;
    MalBlockingJob work = {
        .run = node_fs_dir_job_run, .destroy = node_fs_dir_job_free, .settle = node_fs_dir_job_settle,
        .data = job, .footprint = sizeof(*job), .tag = (u32) op,
        .values = {mal_value_from_heap(&dir->object.header), completion, mal_value_new_undefined()},
    };
    MalBlockingWorkReservation reservation = {0};
    MalBlockingJobStart started = mal_blocking_job_start(vm, &work, &reservation);
    if (started != MAL_BLOCKING_JOB_STARTED) {
        free(job);
        mal_blocking_work_reservation_release(&reservation);
        MalValue error = node_fs_errno_value(vm, started == MAL_BLOCKING_JOB_BUSY ? EAGAIN : ENOMEM,
            reading ? "readdir" : "closedir", nullptr);
        node_fs_dir_complete(vm, op, completion, error, mal_value_new_undefined(), true);
        return;
    }
    dir->stream = nullptr;
    if (reading) {
        dir->queue = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
        mal_gc_card(&dir->object.header, dir->queue);
    } else dir->closed = true;
}

static MalValue node_fs_dir_async(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
                                  NodeFsDirOperation op) {
    NodeFsDir *dir = node_fs_dir_handle(vm, self);
    if (dir == nullptr) return mal_value_new_undefined();
    if (op == NODE_FS_DIR_READ && argc > 0 && dir->closed) {
        node_fs_dir_throw_closed(vm);
        return mal_value_new_undefined();
    }
    MalValue completion;
    if (!node_fs_dir_callback_argument(vm, args, argc, &completion)) return mal_value_new_undefined();
    bool promise = mal_value_is_undefined(completion);
    if (promise) completion = mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalRootSpan root;
    mal_gc_root(&root, &completion, 1);
    node_fs_dir_operation(vm, dir, op, completion);
    mal_gc_unroot(&root);
    return promise ? completion : mal_value_new_undefined();
}

static MalValue node_fs_dir_read_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    NodeFsDir *dir = node_fs_dir_handle(vm, self);
    if (!node_fs_dir_sync_available(vm, dir)) return mal_value_new_undefined();
    if (dir->index == dir->count) {
        node_fs_dir_clear_entries(dir);
        int err = mal_posix_fs_readdir_batch(dir->stream, dir->buffer_size, &dir->entries, &dir->count);
        if (err != 0) {
            node_fs_throw_errno(vm, err, "readdir", nullptr);
            return mal_value_new_undefined();
        }
    }
    return node_fs_dir_take_entry(vm, dir);
}

static MalValue node_fs_dir_read(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    return node_fs_dir_async(vm, self, args, argc, NODE_FS_DIR_READ);
}

static MalValue node_fs_dir_close_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    NodeFsDir *dir = node_fs_dir_handle(vm, self);
    if (node_fs_dir_sync_available(vm, dir)) {
        int err = closedir(dir->stream) == 0 ? 0 : errno;
        dir->stream = nullptr;
        dir->closed = true;
        node_fs_dir_clear_entries(dir);
        if (err != 0) node_fs_throw_errno(vm, err, "closedir", nullptr);
    }
    return mal_value_new_undefined();
}

static MalValue node_fs_dir_close(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    return node_fs_dir_async(vm, self, args, argc, NODE_FS_DIR_CLOSE);
}

static MalValue node_fs_dir_iterator_next(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalValue dir = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    return node_fs_dir_async(vm, dir, nullptr, 0, NODE_FS_DIR_ITER_NEXT);
}

static MalValue node_fs_dir_iterator_return(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalValue dir = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    return node_fs_dir_async(vm, dir, nullptr, 0, NODE_FS_DIR_ITER_RETURN);
}

static MalValue node_fs_dir_async_iterator(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue roots[] = {self, mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ASYNC_ITERATOR_PROTOTYPE]))),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    roots[2] = node_fs_make_fn_slot(vm, fn_proto, "next", 0, node_fs_dir_iterator_next, roots[0]);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), "next", roots[2],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    roots[2] = node_fs_make_fn_slot(vm, fn_proto, "return", 0, node_fs_dir_iterator_return, roots[0]);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), "return", roots[2],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue node_fs_open_dir_result(MalVm *vm, DIR *stream, const char *path,
    MalValue options, MalValue prototype, MalValue dirent_proto) {
    NodeFsDir *dir = mal_heap_alloc(&vm->heap, sizeof(*dir), MAL_HEAP_NODE_FS_DIR_OBJECT);
    mal_object_init(&vm->heap, &dir->object, MAL_HEAP_NODE_FS_DIR_OBJECT,
        mal_value_to_object(prototype));
    dir->stream = stream;
    dir->count = dir->index = 0;
    dir->entries = nullptr;
    dir->closed = false;
    dir->buffer_size = 32;
    dir->path = dir->queue = mal_value_new_undefined();
    dir->dirent_proto = dirent_proto;
    MalValue value = mal_value_from_heap(&dir->object.header);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    dir->path = node_fs_string_from_cstr(vm, path);
    mal_gc_card(&dir->object.header, dir->path);
    mal_intrinsic_define_data(vm, &dir->object, "path", dir->path, MAL_PROPERTY_NONE);
    if (mal_value_is_object(options)) {
        MalKey key = mal_intrinsic_static_string_key(vm, "bufferSize");
        MalPropertyDesc desc;
        bool present;
        if (mal_vm_get_own_property(vm, options, key, &present, &desc) && present
            && (desc.flags & MAL_PROPERTY_ENUMERABLE)) {
            MalValue value;
            f64 size;
            if (mal_vm_get_property(vm, options, key, &value)
                && mal_node_validate_integer(vm, value, "options.bufferSize", 1, UINT32_MAX, &size))
                dir->buffer_size = (u32) size;
        }
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) node_fs_dir_finalize(&dir->object.header);
    mal_gc_unroot(&root);
    return value;
}

static MalValue node_fs_dir_constructor(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "The \"handle\" argument must be specified", "ERR_MISSING_ARGS");
    return mal_value_new_undefined();
}

typedef enum NodeFsJobKind {
    NODE_FS_JOB_WRITE,
    NODE_FS_JOB_READ_FILE,
    NODE_FS_JOB_STAT,
    NODE_FS_JOB_READDIR,
    NODE_FS_JOB_OPENDIR,
    NODE_FS_JOB_LINK,
    NODE_FS_JOB_READLINK,
    NODE_FS_JOB_SYMLINK,
    NODE_FS_JOB_WRITE_FD,
    NODE_FS_JOB_STREAM_READ,
    NODE_FS_JOB_ACCESS,
    NODE_FS_JOB_UNLINK,
    NODE_FS_JOB_RENAME,
    NODE_FS_JOB_MKDTEMP,
    NODE_FS_JOB_FSYNC,
    NODE_FS_JOB_FDATASYNC,
    NODE_FS_JOB_OPEN,
    NODE_FS_JOB_CLOSE,
    NODE_FS_JOB_READ,
    NODE_FS_JOB_LSTAT,
    NODE_FS_JOB_FSTAT,
    NODE_FS_JOB_REALPATH,
    NODE_FS_JOB_REALPATH_NATIVE,
    NODE_FS_JOB_MKDIR,
    NODE_FS_JOB_COPY_FILE,
    NODE_FS_JOB_RM,
    NODE_FS_JOB_RMDIR,
    NODE_FS_JOB_CHMOD,
#ifdef __APPLE__
    NODE_FS_JOB_LCHMOD,
#endif
    NODE_FS_JOB_FCHMOD,
    NODE_FS_JOB_UTIMES,
    NODE_FS_JOB_FUTIMES,
    NODE_FS_JOB_LUTIMES,
    NODE_FS_JOB_TRUNCATE,
    NODE_FS_JOB_FTRUNCATE,
    NODE_FS_JOB_CHOWN,
    NODE_FS_JOB_FCHOWN,
    NODE_FS_JOB_LCHOWN,
    NODE_FS_JOB_EXISTS,
    NODE_FS_JOB_READV,
    NODE_FS_JOB_WRITEV,
    NODE_FS_JOB_STATFS,
    NODE_FS_JOB_CP,
} NodeFsJobKind;

#define NODE_FS_STREAM_VECTOR_COUNT 64u

typedef struct NodeFsStreamVectors {
    MalPosixIoVec spans[NODE_FS_STREAM_VECTOR_COUNT];
    MalArrayBufferStoreLease *leases[NODE_FS_STREAM_VECTOR_COUNT];
    usize count;
} NodeFsStreamVectors;

typedef struct NodeFsJob {
    NodeFsJobKind kind;
    char *path;
    char *destination;
    char *created;
    byte *bytes;
    // The caller's buffer bytes a read fills or a write sends, kept alive by `lease`;
    // null when the job uses its own `bytes`, which settle copies over for a read.
    byte *borrowed;
    MalArrayBufferStoreLease *lease;
    usize length;
    usize additional_footprint;
    NodeFsStreamVectors *stream_vectors;
    usize offset;
    usize count;
    i64 position;
    i64 times[4];
    i64 retries;
    i64 delay;
    MalPosixStat stat;
    MalPosixStatFs statfs;
    int fd;
    u32 flags;
    u32 mode;
    u32 uid;
    u32 gid;
    bool native_flags;
    bool close_fd;
    bool owns_open_fd;
    bool flush;
    bool has_position;
    bool recursive;
    bool force;
    bool buffer_result;
    bool bigint;
    bool allow_missing;
    bool aborted;
    int error;
    const char *syscall;
    NodeFsCp *cp;
    NodeFsDirectoryBatch *directory;
    DIR *dir_stream;
    bool with_types;
} NodeFsJob;

/*
 * A blocking job's tag: its kind, plus whether it completes a callback, a promise, or
 * a FileHandle method's promise. A FileHandle job's values hold the handle where other
 * jobs keep their extra value, and its options value doubles as that extra value: each
 * kind reads only one of them.
 */
#define NODE_FS_JOB_CALLBACK (1u << 31)
#define NODE_FS_JOB_HANDLE (1u << 30)

enum { NODE_FS_JOB_COMPLETION, NODE_FS_JOB_OPTIONS, NODE_FS_JOB_EXTRA, NODE_FS_JOB_SIGNAL };

// The filtered-copy root registration belongs to this mutator's isolate.
static MAL_ISOLATE_LOCAL bool node_fs_cp_roots_installed;

static void node_fs_job_clear(NodeFsJob *job) {
    if (job->owns_open_fd) mal_posix_fs_close_fd(job->fd);
    node_fs_directory_batches_free(job->directory);
    if (job->dir_stream != nullptr) closedir(job->dir_stream);
    node_fs_cp_free(job->cp);
    free(job->path);
    free(job->destination);
    free(job->created);
    free(job->bytes);
    mal_array_buffer_store_release(job->lease);
    if (job->stream_vectors != nullptr) {
        for (usize index = 0; index < job->stream_vectors->count; index++) {
            mal_array_buffer_store_release(job->stream_vectors->leases[index]);
        }
        free(job->stream_vectors);
    }
}

static void node_fs_job_free(void *data) {
    node_fs_job_clear(data);
    free(data);
}

static const char *node_fs_job_syscall(NodeFsJobKind kind) {
    switch (kind) {
        case NODE_FS_JOB_READ_FILE: return "read";
        case NODE_FS_JOB_STAT: return "stat";
        case NODE_FS_JOB_READDIR: return "scandir";
        case NODE_FS_JOB_OPENDIR: return "opendir";
        case NODE_FS_JOB_LINK: return "link";
        case NODE_FS_JOB_READLINK: return "readlink";
        case NODE_FS_JOB_SYMLINK: return "symlink";
        case NODE_FS_JOB_STREAM_READ: return "read";
        case NODE_FS_JOB_WRITE_FD:
        case NODE_FS_JOB_WRITE: return "write";
        case NODE_FS_JOB_ACCESS: return "access";
        case NODE_FS_JOB_UNLINK: return "unlink";
        case NODE_FS_JOB_RENAME: return "rename";
        case NODE_FS_JOB_MKDTEMP: return "mkdtemp";
        case NODE_FS_JOB_FSYNC: return "fsync";
        case NODE_FS_JOB_FDATASYNC: return "fdatasync";
        case NODE_FS_JOB_OPEN: return "open";
        case NODE_FS_JOB_CLOSE: return "close";
        case NODE_FS_JOB_READ: return "read";
        case NODE_FS_JOB_LSTAT: return "lstat";
        case NODE_FS_JOB_FSTAT: return "fstat";
        case NODE_FS_JOB_REALPATH: return "lstat";
        case NODE_FS_JOB_REALPATH_NATIVE: return "realpath";
        case NODE_FS_JOB_MKDIR: return "mkdir";
        case NODE_FS_JOB_COPY_FILE: return "copyfile";
        case NODE_FS_JOB_RM: return "rm";
        case NODE_FS_JOB_RMDIR: return "rmdir";
        case NODE_FS_JOB_CHMOD: return "chmod";
#ifdef __APPLE__
        case NODE_FS_JOB_LCHMOD: return "lchmod";
#endif
        case NODE_FS_JOB_FCHMOD: return "fchmod";
        case NODE_FS_JOB_UTIMES: return "utime";
        case NODE_FS_JOB_FUTIMES: return "futime";
        case NODE_FS_JOB_LUTIMES: return "lutime";
        case NODE_FS_JOB_TRUNCATE: return "open";
        case NODE_FS_JOB_FTRUNCATE: return "ftruncate";
        case NODE_FS_JOB_CHOWN: return "chown";
        case NODE_FS_JOB_FCHOWN: return "fchown";
        case NODE_FS_JOB_LCHOWN: return "lchown";
        case NODE_FS_JOB_EXISTS: return "access";
        case NODE_FS_JOB_READV: return "read";
        case NODE_FS_JOB_WRITEV: return "write";
        case NODE_FS_JOB_STATFS: return "statfs";
        case NODE_FS_JOB_CP: return "cp";
    }
    return "unknown";
}

// Node's JavaScript realpath walks the path with lstat and reports the first missing prefix.
static void node_fs_realpath_failure(NodeFsJob *job) {
    if (job->error != ENOENT && job->error != ENOTDIR) {
        job->syscall = "realpath";
        return;
    }
    usize length = strlen(job->path);
    for (usize i = 1; i <= length; i++) {
        if (job->path[i] != '/' && job->path[i] != '\0') continue;
        char saved = job->path[i];
        job->path[i] = '\0';
        MalPosixStat st;
        int err = mal_posix_fs_lstat(job->path, &st);
        if (err != 0) {
            job->error = err;
            free(job->created);
            job->created = strdup(job->path);
            job->path[i] = saved;
            return;
        }
        job->path[i] = saved;
    }
}

static void node_fs_job_run(void *data) {
    NodeFsJob *job = data;
    job->syscall = node_fs_job_syscall(job->kind);
    switch (job->kind) {
        case NODE_FS_JOB_READ_FILE:
            job->error = node_fs_read_file_bytes(job->path, job->fd, job->flags, job->native_flags,
                &job->bytes, &job->count, &job->syscall);
            return;
        case NODE_FS_JOB_STAT:
            job->error = mal_posix_fs_stat(job->path, &job->stat);
            return;
        case NODE_FS_JOB_READDIR:
            job->error = node_fs_scan_directories(job->path, job->recursive, &job->directory, &job->created);
            return;
        case NODE_FS_JOB_OPENDIR:
            job->dir_stream = opendir(job->path);
            if (job->dir_stream == nullptr) job->error = errno;
            return;
        case NODE_FS_JOB_LINK:
            job->error = mal_posix_fs_link(job->path, job->destination);
            return;
        case NODE_FS_JOB_SYMLINK:
            job->error = mal_posix_fs_symlink(job->path, job->destination);
            return;
        case NODE_FS_JOB_READLINK:
            job->error = mal_posix_fs_readlink(job->path, &job->bytes, &job->count);
            return;
        case NODE_FS_JOB_OPEN:
            job->error = mal_posix_fs_open(job->path, job->flags, job->native_flags,
                job->mode, &job->fd);
            job->owns_open_fd = job->error == 0;
            return;
        case NODE_FS_JOB_CLOSE:
            // A FileHandle's close job owns its descriptor until the worker closes it.
            job->owns_open_fd = false;
            job->error = mal_posix_fs_close_fd(job->fd);
            return;
        case NODE_FS_JOB_STREAM_READ:
        case NODE_FS_JOB_READ:
            job->error = mal_posix_fs_read_fd(job->fd,
                job->borrowed != nullptr ? job->borrowed : job->bytes, job->length,
                job->has_position, job->position, &job->count);
            return;
        case NODE_FS_JOB_LSTAT:
            job->error = mal_posix_fs_lstat(job->path, &job->stat);
            return;
        case NODE_FS_JOB_FSTAT:
            job->error = mal_posix_fs_fstat(job->fd, &job->stat);
            return;
        case NODE_FS_JOB_REALPATH:
        case NODE_FS_JOB_REALPATH_NATIVE:
            job->error = mal_posix_fs_realpath(job->path, &job->created);
            if (job->error != 0 && job->kind == NODE_FS_JOB_REALPATH) node_fs_realpath_failure(job);
            return;
        case NODE_FS_JOB_MKDIR:
            job->error = mal_posix_fs_mkdir_mode(job->path, job->recursive, job->mode,
                job->recursive ? &job->created : nullptr);
            return;
        case NODE_FS_JOB_CP:
            job->error = node_fs_cp_run(job->cp) == NODE_FS_CP_DONE ? 0
                : job->cp->error != 0 ? job->cp->error : EIO;
            return;
        case NODE_FS_JOB_COPY_FILE:
            job->error = mal_posix_fs_copy_file_mode(job->path, job->destination, job->mode);
            return;
        case NODE_FS_JOB_RM: {
            MalPosixStat st;
            job->syscall = "lstat";
            job->error = mal_posix_fs_lstat(job->path, &st);
            if (job->error != 0) {
                if (job->force && job->error == ENOENT) job->error = 0;
                return;
            }
            job->syscall = "rm";
            if (st.type == MAL_POSIX_FT_DIR && !job->recursive) {
                job->error = EISDIR;
                return;
            }
            if (!job->recursive) job->syscall = "unlink";
            for (i64 retry = 0;;) {
                job->error = mal_posix_fs_rm(job->path, job->recursive, job->force);
                if (!job->recursive || !node_fs_rm_retryable(job->error)
                    || retry >= job->retries) return;
                mal_posix_fs_sleep_milliseconds(job->delay * ++retry);
            }
        }
        case NODE_FS_JOB_RMDIR:
            job->error = mal_posix_fs_rmdir(job->path);
            return;
        case NODE_FS_JOB_CHMOD:
            job->error = mal_posix_fs_chmod(job->path, job->mode);
            return;
#ifdef __APPLE__
        case NODE_FS_JOB_LCHMOD:
            job->error = mal_posix_fs_lchmod(job->path, job->mode);
            return;
#endif
        case NODE_FS_JOB_FCHMOD:
            job->error = mal_posix_fs_fchmod(job->fd, job->mode);
            return;
        case NODE_FS_JOB_UTIMES:
            job->error = mal_posix_fs_utimes(job->path,
                job->times[0], job->times[1], job->times[2], job->times[3]);
            return;
        case NODE_FS_JOB_FUTIMES:
            job->error = mal_posix_fs_futimes(job->fd,
                job->times[0], job->times[1], job->times[2], job->times[3]);
            return;
        case NODE_FS_JOB_LUTIMES:
            job->error = mal_posix_fs_lutimes(job->path,
                job->times[0], job->times[1], job->times[2], job->times[3]);
            return;
        case NODE_FS_JOB_TRUNCATE: {
            int fd;
            job->error = mal_posix_fs_open(job->path,
                MAL_POSIX_OPEN_READ | MAL_POSIX_OPEN_WRITE, false, 0666, &fd);
            if (job->error != 0) return;
            job->syscall = "ftruncate";
            job->error = mal_posix_fs_truncate_fd(fd, job->position);
            int close_error = mal_posix_fs_close_fd(fd);
            if (job->error == 0 && close_error != 0) {
                job->syscall = "close";
                job->error = close_error;
            }
            return;
        }
        case NODE_FS_JOB_FTRUNCATE:
            job->error = mal_posix_fs_truncate_fd(job->fd, job->position);
            return;
        case NODE_FS_JOB_CHOWN:
        case NODE_FS_JOB_LCHOWN:
            job->error = mal_posix_fs_chown(job->path, job->uid, job->gid,
                job->kind == NODE_FS_JOB_CHOWN);
            return;
        case NODE_FS_JOB_FCHOWN:
            job->error = mal_posix_fs_fchown(job->fd, job->uid, job->gid);
            return;
        case NODE_FS_JOB_EXISTS:
            job->error = mal_posix_fs_access(job->path, 0);
            return;
        case NODE_FS_JOB_ACCESS:
            job->syscall = "access";
            job->error = mal_posix_fs_access(job->path, job->mode);
            return;
        case NODE_FS_JOB_UNLINK:
            job->syscall = "unlink";
            job->error = mal_posix_fs_unlink(job->path);
            return;
        case NODE_FS_JOB_RENAME:
            job->syscall = "rename";
            job->error = mal_posix_fs_rename(job->path, job->destination);
            return;
        case NODE_FS_JOB_MKDTEMP:
            job->syscall = "mkdtemp";
            job->error = mal_posix_fs_mkdtemp(job->path, &job->created);
            return;
        case NODE_FS_JOB_FSYNC:
            job->syscall = "fsync";
            job->error = mal_posix_fs_sync_fd(job->fd);
            return;
        case NODE_FS_JOB_FDATASYNC:
            job->syscall = "fdatasync";
            job->error = mal_posix_fs_datasync_fd(job->fd);
            return;
        case NODE_FS_JOB_READV:
            job->error = mal_posix_fs_read_fd(job->fd, job->bytes, job->length,
                job->has_position, job->position, &job->count);
            return;
        case NODE_FS_JOB_WRITEV:
            if (job->stream_vectors != nullptr) {
                job->error = mal_posix_fs_writev_fd(job->fd,
                    job->stream_vectors->spans, job->stream_vectors->count,
                    job->has_position, job->position, &job->count);
                return;
            }
            // FileHandle.writev packs its inputs, as does a stream's fallback.
            [[fallthrough]];
        case NODE_FS_JOB_WRITE_FD:
            job->error = mal_posix_fs_write_at_fd(job->fd,
                job->borrowed != nullptr ? job->borrowed : job->bytes, job->length,
                job->has_position, job->position, &job->count);
            return;
        case NODE_FS_JOB_STATFS:
            job->error = mal_posix_fs_statfs(job->path, &job->statfs);
            return;
        case NODE_FS_JOB_WRITE:
            break;
    }
    job->syscall = "open";
    if (job->close_fd) {
        job->error = mal_posix_fs_open(job->path, job->flags,
            job->native_flags, job->mode, &job->fd);
        if (job->error != 0) return;
    }
    job->syscall = "write";
    usize written;
    job->error = mal_posix_fs_write_fd(job->fd,
        job->borrowed != nullptr ? job->borrowed : job->bytes, job->length, &written);
    if (job->error == 0 && job->flush) {
        job->syscall = "fsync";
        job->error = mal_posix_fs_sync_fd(job->fd);
    }
    int close_error = job->close_fd ? mal_posix_fs_close_fd(job->fd) : 0;
    if (job->error == 0 && close_error != 0) {
        job->syscall = "close";
        job->error = close_error;
    }
}

static void node_fs_cp_throw(MalVm *vm, const NodeFsCp *cp);

static void node_fs_job_throw(MalVm *vm, NodeFsJob *job) {
    if (job->kind == NODE_FS_JOB_CP) {
        node_fs_cp_throw(vm, job->cp);
        return;
    }
    if (job->kind == NODE_FS_JOB_RM && job->error == EISDIR) {
        const char *prefix = "Path is a directory: rm returned EISDIR (is a directory) ";
        usize length = strlen(prefix) + strlen(job->path) + 1;
        char *message = malloc(length);
        if (message == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return;
        }
        snprintf(message, length, "%s%s", prefix, job->path);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) message,
            "ERR_FS_EISDIR");
        free(message);
        MalObject *error = mal_value_to_object(vm->completion.value);
        mal_intrinsic_define_data(vm, error, "errno", mal_value_from_i32(EISDIR), NODE_FS_VISIBLE);
        node_fs_define_str(vm, error, "syscall", "rm");
        node_fs_define_str(vm, error, "path", job->path);
        return;
    }
    node_fs_throw_errno_with_dest(vm, job->error, job->syscall,
        strcmp(job->syscall, "close") == 0 ? nullptr
            : job->created != nullptr ? job->created : job->path, job->destination);
}

static MalValue node_fs_file_handle_new(MalVm *vm, MalValue prototype, int fd);
static void node_fs_file_handle_unref(MalVm *vm, MalValue value);
static MalValue node_fs_file_handle_record(
    MalVm *vm, NodeFsJobKind kind, MalValue count, MalValue buffer);

/* Materialize a successful job's callback values after the error argument; `out` must
 * be rooted. A thrown completion reports a conversion failure. */
static i32 node_fs_job_results(
    MalVm *vm, NodeFsJob *job, MalValue options, MalValue extra, MalValue *out) {
    switch (job->kind) {
        case NODE_FS_JOB_READ_FILE:
        case NODE_FS_JOB_STREAM_READ:
        case NODE_FS_JOB_READLINK:
            out[0] = node_fs_read_file_result(vm, job->bytes, job->count, options);
            job->bytes = nullptr;
            return 1;
        case NODE_FS_JOB_READDIR:
            out[0] = node_fs_directory_result(vm, job->directory, job->with_types,
                mal_value_to_object(extra));
            return 1;
        case NODE_FS_JOB_OPENDIR:
            out[0] = node_fs_open_dir_result(vm, job->dir_stream, job->path, options,
                mal_native_function_object_get_slot(mal_value_to_native_function_object(extra), 1),
                mal_native_function_object_get_slot(mal_value_to_native_function_object(extra), 2));
            job->dir_stream = nullptr;
            return 1;
        case NODE_FS_JOB_MKDTEMP:
        case NODE_FS_JOB_REALPATH:
        case NODE_FS_JOB_REALPATH_NATIVE: {
            usize length = strlen(job->created);
            if (job->buffer_result) {
                out[0] = mal_node_buffer_from_owned_bytes(vm, (byte *) job->created, length);
                job->created = nullptr;
            } else {
                out[0] = mal_node_buffer_encode_bytes(
                    vm, (const byte *) job->created, length, options, true);
            }
            return 1;
        }
        case NODE_FS_JOB_MKDIR:
            if (job->created == nullptr) return 0;
            out[0] = node_fs_string_from_cstr(vm, job->created);
            return 1;
        case NODE_FS_JOB_OPEN:
            // fs.promises.open passes the FileHandle prototype to wrap the descriptor in.
            out[0] = mal_value_is_object(extra) ? node_fs_file_handle_new(vm, extra, job->fd)
                : mal_value_from_f64((f64) job->fd);
            if (vm->completion.kind != MAL_COMPLETION_THROW) job->owns_open_fd = false;
            return 1;
        case NODE_FS_JOB_STAT:
        case NODE_FS_JOB_LSTAT:
        case NODE_FS_JOB_FSTAT:
            out[0] = node_fs_make_stats(vm, mal_value_to_object(extra), &job->stat, job->bigint);
            return 1;
        case NODE_FS_JOB_READ: {
            MalBufferSourceSpan span;
            if (job->count > 0 && job->borrowed == nullptr
                && mal_buffer_source_span(extra, &span) == MAL_BUFFER_SOURCE_SPAN_OK
                && job->offset < span.length) {
                usize available = span.length - job->offset;
                mal_buffer_source_span_write(&span, job->offset, job->bytes,
                    job->count < available ? job->count : available);
            }
            out[0] = mal_value_from_f64((f64) job->count);
            out[1] = extra;
            return 2;
        }
        case NODE_FS_JOB_READV: {
            // `extra` is node_fs_vector_job_bytes's capture: the call's buffers, then each
            // view and its length at call time. A view that shrank since takes what fits.
            usize copied = 0;
            u32 entries = mal_array_object_length(mal_value_to_array_object(extra));
            for (u32 i = 1; i + 1 < entries && copied < job->count; i += 2) {
                usize length = (usize) mal_ops_number_as_f64(node_fs_array_get(extra, i + 1));
                usize part = length < job->count - copied ? length : job->count - copied;
                MalBufferSourceSpan span;
                if (mal_buffer_source_span(node_fs_array_get(extra, i), &span) == MAL_BUFFER_SOURCE_SPAN_OK) {
                    mal_buffer_source_span_write(&span, 0, job->bytes + copied,
                        part < span.length ? part : span.length);
                }
                copied += part;
            }
            out[0] = mal_value_from_f64((f64) job->count);
            out[1] = node_fs_array_get(extra, 0);
            return 2;
        }
        case NODE_FS_JOB_WRITE_FD:
        case NODE_FS_JOB_WRITEV:
            out[0] = mal_value_from_f64((f64) job->count);
            out[1] = extra;
            return 2;
        case NODE_FS_JOB_STATFS:
            out[0] = node_fs_make_statfs(vm, &job->statfs);
            return 1;
        case NODE_FS_JOB_CP:
            // Node callbackifies cp, so a successful callback receives (null, undefined).
            out[0] = mal_value_new_undefined();
            return 1;
        default:
            return 0;
    }
}

static void node_fs_job_settle(
    MalVm *vm, void *data, bool cancelled, u32 tag, MalValue values[MAL_BLOCKING_JOB_VALUES]) {
    enum { SETTLE_ERROR, SETTLE_RESULT };
    MalValue roots[] = {mal_value_new_null(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool callback = (tag & NODE_FS_JOB_CALLBACK) != 0;
    bool handle = (tag & NODE_FS_JOB_HANDLE) != 0;
    NodeFsJobKind kind = (NodeFsJobKind) (tag & ~(NODE_FS_JOB_CALLBACK | NODE_FS_JOB_HANDLE));
    MalValue completion = values[NODE_FS_JOB_COMPLETION];
    NodeFsJob *job = data;
    bool missing = job != nullptr && job->allow_missing
        && (job->error == ENOENT || job->error == ENOTDIR);
    if (cancelled) {
        roots[SETTLE_ERROR] = node_fs_errno_value(vm, ECANCELED, node_fs_job_syscall(kind), nullptr);
    } else if (job->error != 0 && !missing) {
        node_fs_job_throw(vm, job);
        roots[SETTLE_ERROR] = vm->completion.value;
        node_fs_clear_completion(vm);
    } else if (!callback && kind == NODE_FS_JOB_READ_FILE
        && mal_value_is_object(values[NODE_FS_JOB_OPTIONS])
        && !mal_value_is_null(values[NODE_FS_JOB_OPTIONS])) {
        MalValue encoding;
        if (mal_vm_get_property(vm, values[NODE_FS_JOB_OPTIONS],
                mal_intrinsic_string_key(vm, "encoding"), &encoding)) {
            node_fs_encoding_option(vm, encoding, "readFile", &values[NODE_FS_JOB_OPTIONS]);
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            roots[SETTLE_ERROR] = vm->completion.value;
            node_fs_clear_completion(vm);
        }
    }
    // An abort doesn't reach the I/O that is under way, but nobody gets its result.
    if (mal_value_is_null(roots[SETTLE_ERROR]) && !node_fs_check_aborted(vm, &values[NODE_FS_JOB_SIGNAL])) {
        roots[SETTLE_ERROR] = vm->completion.value;
        node_fs_clear_completion(vm);
    }
    i32 result_count = 0;
    if (mal_value_is_null(roots[SETTLE_ERROR]) && job != nullptr && !missing) {
        MalValue options = values[NODE_FS_JOB_OPTIONS];
        result_count = node_fs_job_results(vm, job, options,
            handle ? options : values[NODE_FS_JOB_EXTRA], roots + SETTLE_RESULT);
        if (handle && result_count == 2 && vm->completion.kind != MAL_COMPLETION_THROW) {
            roots[SETTLE_RESULT] = node_fs_file_handle_record(vm, kind,
                roots[SETTLE_RESULT], roots[SETTLE_RESULT + 1]);
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            roots[SETTLE_ERROR] = vm->completion.value;
            node_fs_clear_completion(vm);
            result_count = 0;
        }
    }
    // Like Node's fsCall, the operation's reference goes before its promise settles,
    // and the last one closes the descriptor.
    if (handle) node_fs_file_handle_unref(vm, values[NODE_FS_JOB_EXTRA]);
    if (callback && kind == NODE_FS_JOB_EXISTS) {
        roots[SETTLE_ERROR] = mal_value_new_boolean(!cancelled && job->error == 0);
        mal_vm_call_value(vm, completion, mal_value_new_undefined(), roots + SETTLE_ERROR, 1);
    } else if (callback) {
        // fs.close accepts an omitted callback.
        if (!mal_value_is_undefined(completion)) {
            mal_vm_call_value(vm, completion, mal_value_new_undefined(), roots + SETTLE_ERROR,
                mal_value_is_null(roots[SETTLE_ERROR]) ? 1 + result_count : 1);
        }
    } else {
        MalPromiseObject *promise = mal_value_to_promise_object(completion);
        if (mal_value_is_null(roots[SETTLE_ERROR])) {
            mal_promise_fulfill(vm, promise,
                result_count > 0 ? roots[SETTLE_RESULT] : mal_value_new_undefined());
        } else {
            mal_promise_reject(vm, promise, roots[SETTLE_ERROR]);
        }
    }
    mal_gc_unroot(&root);
}

/* `mode` is NODE_FS_JOB_CALLBACK, NODE_FS_JOB_HANDLE or zero for a promise. An aborted
 * `signal`, undefined without one, replaces the job's result. */
static bool node_fs_start_abortable_job(MalVm *vm, NodeFsJob *job, MalValue completion, u32 mode,
    MalValue encoding, MalValue extra, MalValue signal) {
    // The pool reserves the footprint when it starts the job; one that finds the pool full
    // waits for this VM's running jobs, as libuv queues work and Node holds the buffers.
    MalBlockingWorkReservation reservation = {0};
    const char *syscall = node_fs_job_syscall(job->kind);
    MalBlockingJob blocking = {
        .run = node_fs_job_run,
        .destroy = node_fs_job_free,
        .settle = node_fs_job_settle,
        .data = job,
        .footprint = sizeof(*job) + job->additional_footprint
            + (job->borrowed != nullptr ? 0 : job->length)
            + (job->path == nullptr ? 0 : strlen(job->path) + 1)
            + (job->destination == nullptr ? 0 : strlen(job->destination) + 1),
        .tag = (u32) job->kind | mode,
        .values = {
            [NODE_FS_JOB_COMPLETION] = completion,
            [NODE_FS_JOB_OPTIONS] = encoding,
            [NODE_FS_JOB_EXTRA] = extra,
            [NODE_FS_JOB_SIGNAL] = signal,
        },
    };
    switch (mal_blocking_job_start(vm, &blocking, &reservation)) {
        case MAL_BLOCKING_JOB_STARTED:
            return true;
        case MAL_BLOCKING_JOB_NO_MEMORY:
            mal_vm_throw_allocation_error(vm);
            break;
        case MAL_BLOCKING_JOB_BUSY:
            node_fs_throw_errno_with_dest(vm, EAGAIN, syscall, job->path, job->destination);
            break;
    }
    node_fs_job_free(job);
    return false;
}

static bool node_fs_start_job(
    MalVm *vm, NodeFsJob *job, MalValue completion, u32 mode, MalValue encoding, MalValue extra
) {
    return node_fs_start_abortable_job(
        vm, job, completion, mode, encoding, extra, mal_value_new_undefined());
}

/* Like Node, a callback gets the error of an already aborted signal before the call returns. */
static bool node_fs_call_back_aborted(MalVm *vm, MalValue callback) {
    MalValue error = vm->completion.value;
    node_fs_clear_completion(vm);
    return mal_vm_call_value(vm, callback, mal_value_new_undefined(), &error, 1).kind
        != MAL_COMPLETION_THROW;
}

static bool node_fs_is_file_handle(MalValue value);
static MalNodeFsFileHandleObject *node_fs_file_handle(MalValue value);
static MalValue node_fs_slot_function(MalVm *vm, const char *name, i32 arity,
    MalNativeFunctionCallback callback, const MalValue *slots, usize count);
static bool node_fs_write_source(MalVm *vm, NodeFsJob *job, MalValue view, usize offset);

static bool node_fs_is_custom_iterable(MalVm *vm, MalValue data);
static bool node_fs_write_chunks(MalVm *vm, NodeFsJob *job, MalValue completion, MalValue data,
    MalValue handle, MalValue handle_prototype, MalValue encoding, MalValue signal);

/* Starts writeFile or appendFile. A FileHandle file writes at its descriptor's offset,
 * holding a reference until the write finishes. The arguments' getters can close the
 * handle, so its descriptor is read after them. Only the promise forms take an iterable;
 * for a path they open a handle with `handle_prototype`. */
static bool node_fs_queue_write(MalVm *vm, MalValue completion, bool callback, const MalValue *args, i32 argc,
    u32 flags, MalValue handle_prototype) {
    NodeFsJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    MalValue file = argc > 0 ? args[0] : mal_value_new_undefined();
    bool handle = node_fs_is_file_handle(file);
    job->close_fd = !handle && !mal_ops_is_number(file);
    if (!handle && !job->close_fd && !node_fs_fd(vm, file, &job->fd)) goto failed;
    enum { ENCODING, SIGNAL };
    MalValue options[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan options_root;
    mal_gc_root(&options_root, options, countof(options));
    bool valid = node_fs_write_file_options(vm,
        argc > 2 ? args[2] : mal_value_new_undefined(), !job->close_fd,
        flags, &job->flags, &job->native_flags, &job->mode, &options[ENCODING], &job->flush,
        &options[SIGNAL]);
    const byte *bytes;
    MalValue data = argc > 1 ? args[1] : mal_value_new_undefined();
    bool iterable = valid && !callback && node_fs_is_custom_iterable(vm, data);
    valid = valid && vm->completion.kind != MAL_COMPLETION_THROW;
    // Node reports data of the wrong type before an aborted signal, and that before the path.
    if (valid && (iterable || mal_value_is_string(data) || mal_value_is_typed_array_object(data)
            || mal_value_is_data_view_object(data))
        && !node_fs_check_aborted(vm, &options[SIGNAL])) {
        mal_gc_unroot(&options_root);
        node_fs_job_free(job);
        return callback && node_fs_call_back_aborted(vm, completion);
    }
    if (valid && (job->close_fd || (iterable && !handle))) {
        job->path = node_fs_path_cstr(vm, file);
        valid = job->path != nullptr;
    }
    if (valid && iterable) {
        bool started = node_fs_write_chunks(vm, job, completion, data,
            handle ? file : mal_value_new_undefined(), handle_prototype, options[ENCODING], options[SIGNAL]);
        mal_gc_unroot(&options_root);
        return started;
    }
    if (valid) valid = node_fs_write_bytes(vm, data, options[ENCODING], &bytes, &job->length, &job->bytes);
    valid = valid && (job->bytes != nullptr || node_fs_write_source(vm, job, data, 0));
    // Node validates a closed handle's -1 like any other descriptor.
    if (valid && handle) valid = node_fs_fd(vm, mal_value_from_i32(node_fs_file_handle(file)->fd), &job->fd);
    if (!valid) {
        mal_gc_unroot(&options_root);
        goto failed;
    }
    // Node ignores flush for a FileHandle, which it never closes here.
    if (handle) job->flush = false;
    bool started = node_fs_start_abortable_job(vm, job, completion,
        handle ? NODE_FS_JOB_HANDLE : callback ? NODE_FS_JOB_CALLBACK : 0,
        mal_value_new_undefined(), handle ? file : mal_value_new_undefined(), options[SIGNAL]);
    mal_gc_unroot(&options_root);
    if (started && handle) node_fs_file_handle(file)->refs++;
    return started;
failed:
    node_fs_job_free(job);
    return false;
}

static bool node_fs_queue_job(
    MalVm *vm, NodeFsJobKind kind, char *path, char *destination, u32 mode,
    MalValue completion, bool callback, MalValue encoding, int fd
) {
    NodeFsJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        free(path);
        free(destination);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    job->kind = kind;
    job->fd = fd;
    job->path = path;
    job->destination = destination;
    job->mode = mode;
    return node_fs_start_job(vm, job, completion,
        callback ? NODE_FS_JOB_CALLBACK : 0, encoding, mal_value_new_undefined());
}

static NodeFsJobKind node_fs_job_kind(MalValue callee) {
    return (NodeFsJobKind) mal_value_to_i32(mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0));
}

static MalValue node_fs_path_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver;
    NodeFsJobKind kind = node_fs_job_kind(callee);
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_undefined(new_target)) {
        MalObject *prototype;
        if (!mal_vm_get_prototype_from_constructor(
                vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) goto failed;
        roots[0] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    }
    char *path = node_fs_path_cstr(vm, argc > 0 ? args[0] : mal_value_new_undefined());
    if (path == nullptr) goto failed;
    char *destination = nullptr;
    if (kind == NODE_FS_JOB_RENAME) {
        destination = node_fs_path_cstr(vm, argc > 1 ? args[1] : mal_value_new_undefined());
        if (destination == nullptr) { free(path); goto failed; }
    }
    MalValue mode = argc > 1 ? args[1] : mal_value_new_undefined();
    bool omitted_mode = kind == NODE_FS_JOB_ACCESS && mal_value_is_callable(mode);
    i32 callback_index = kind == NODE_FS_JOB_UNLINK || omitted_mode ? 1 : 2;
    roots[1] = argc > callback_index ? args[callback_index] : mal_value_new_undefined();
    if (!mal_value_is_callable(roots[1])) {
        free(path);
        free(destination);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The callback argument must be a function", "ERR_INVALID_ARG_TYPE");
        goto failed;
    }
    u32 access_mode = 0;
    if (kind == NODE_FS_JOB_ACCESS && !node_fs_access_mode(
            vm, omitted_mode ? mal_value_new_undefined() : mode, &access_mode)) {
        free(path);
        free(destination);
        goto failed;
    }
    if (!node_fs_queue_job(vm, kind, path, destination, access_mode, roots[1], true, mal_value_new_undefined(), -1)) goto failed;
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
 failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_path_promise(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) new_target;
    NodeFsJobKind kind = node_fs_job_kind(callee);
    MalValue promise = mal_value_from_promise_object(mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    char *path = node_fs_path_cstr(vm, argc > 0 ? args[0] : mal_value_new_undefined());
    char *destination = nullptr;
    u32 mode = 0;
    bool started = false;
    if (path != nullptr) {
        bool valid = true;
        if (kind == NODE_FS_JOB_RENAME) {
            destination = node_fs_path_cstr(vm, argc > 1 ? args[1] : mal_value_new_undefined());
            valid = destination != nullptr;
        } else if (kind == NODE_FS_JOB_ACCESS) {
            valid = node_fs_access_mode(vm, argc > 1 ? args[1] : mal_value_new_undefined(), &mode);
        }
        if (valid) {
            started = node_fs_queue_job(vm, kind, path, destination, mode, promise, false, mal_value_new_undefined(), -1);
        } else {
            free(path);
            free(destination);
        }
    }
    if (!started) {
        MalValue error = vm->completion.value;
        node_fs_clear_completion(vm);
        mal_promise_reject(vm, mal_value_to_promise_object(promise), error);
    }
    mal_gc_unroot(&root);
    return promise;
}

static MalValue node_fs_sync_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver;
    MalValue roots[] = {mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_undefined(new_target)) {
        MalObject *prototype;
        if (!mal_vm_get_prototype_from_constructor(vm, new_target,
                MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) goto failed;
        roots[0] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    }
    if (!mal_value_is_callable(roots[1])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The callback argument must be a function", "ERR_INVALID_ARG_TYPE");
        goto failed;
    }
    int fd;
    if (!node_fs_fd(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &fd)) goto failed;
    if (!node_fs_queue_job(vm, node_fs_job_kind(callee), nullptr, nullptr, 0,
            roots[1], true, mal_value_new_undefined(), fd)) goto failed;
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
 failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_mkdtemp_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) callee;
    MalValue roots[] = {mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_undefined(new_target)) {
        MalObject *prototype;
        if (!mal_vm_get_prototype_from_constructor(vm, new_target,
                MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) goto failed;
        roots[0] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    }
    roots[2] = mal_value_is_callable(roots[1]) ? roots[1]
        : argc > 2 ? args[2] : mal_value_new_undefined();
    if (!mal_value_is_callable(roots[2])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The callback argument must be a function", "ERR_INVALID_ARG_TYPE");
        goto failed;
    }
    if (!node_fs_mkdtemp_options(vm, roots + 1)) goto failed;
    char *prefix = node_fs_mkdtemp_prefix(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        roots[1], roots + 3);
    if (prefix == nullptr) goto failed;
    if (!node_fs_queue_job(vm, NODE_FS_JOB_MKDTEMP, prefix, nullptr, 0,
            roots[2], true, roots[3], -1)) goto failed;
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
 failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool node_fs_cp_options(MalVm *vm, MalValue options, NodeFsCp *cp, MalValue *filter) {
    cp->force = true;
    *filter = mal_value_new_undefined();
    if (mal_value_is_undefined(options)) return true;
    if (!mal_value_is_object(options) || mal_value_is_array_object(options) || mal_value_is_callable(options)) {
        mal_node_throw_invalid_arg_type(vm, "options", "of type object", options);
        return false;
    }
    static const char *const names[] = {"options.dereference", "options.errorOnExist", "options.force",
        "options.preserveTimestamps", "options.recursive", "options.verbatimSymlinks"};
    bool *flags[] = {&cp->dereference, &cp->error_on_exist, &cp->force, &cp->preserve_timestamps,
        &cp->recursive, &cp->verbatim_symlinks};
    for (usize i = 0; i < countof(names); i++) {
        MalValue value;
        if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, names[i] + 8), &value)) return false;
        if (mal_value_is_undefined(value)) continue;
        if (!mal_value_is_boolean(value)) {
            mal_node_throw_invalid_arg_type(vm, names[i], "of type boolean", value);
            return false;
        }
        *flags[i] = mal_value_is_truthy(value);
    }
    MalValue mode;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "mode"), &mode)) return false;
    if (!mal_value_is_undefined(mode)) {
        f64 number;
        if (!mal_node_validate_integer(vm, mode, "mode", 0, 7, &number)) return false;
        cp->mode = (u32) number;
    }
    if (cp->dereference && cp->verbatim_symlinks) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Option \"dereference\" cannot be used in combination with option \"verbatimSymlinks\"",
            "ERR_INCOMPATIBLE_OPTION_PAIR");
        return false;
    }
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "filter"), filter)) return false;
    if (!mal_value_is_undefined(*filter) && !mal_value_is_callable(*filter)) {
        mal_node_throw_invalid_arg_type(vm, "options.filter", "of type function", *filter);
        return false;
    }
    return true;
}

static char *node_fs_cp_path(MalVm *vm, MalValue value, const char *name) {
    char *path;
    NodeFsPathResult result = node_fs_path_bytes(vm, value, false, &path);
    if (result == NODE_FS_PATH_OK) return path;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return nullptr;
    if (result == NODE_FS_PATH_INVALID_TYPE) {
        mal_node_throw_invalid_arg_type(vm, name, "of type string or an instance of Buffer or URL", value);
    } else if (result == NODE_FS_PATH_EMBEDDED_NUL) {
        char message[128];
        snprintf(message, sizeof message,
            "The argument '%s' must be a string, Uint8Array, or URL without null bytes", name);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
    } else {
        mal_vm_throw_allocation_error(vm);
    }
    return nullptr;
}

// Validates like Node: options first, then src and dest.
static NodeFsCp *node_fs_cp_new(MalVm *vm, MalValue src, MalValue dest, MalValue options,
    bool sync, MalValue *filter) {
    NodeFsCp *cp = calloc(1, sizeof(*cp));
    if (cp == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    cp->sync = sync;
    char *src_path = nullptr;
    char *dest_path = nullptr;
    if (!node_fs_cp_options(vm, options, cp, filter)
        || (src_path = node_fs_cp_path(vm, src, "src")) == nullptr
        || (dest_path = node_fs_cp_path(vm, dest, "dest")) == nullptr) {
        free(src_path);
        node_fs_cp_free(cp);
        return nullptr;
    }
    cp->filter = mal_value_is_callable(*filter);
    if (!node_fs_cp_push(cp, src_path, dest_path, NODE_FS_CP_CHECK, true, 0, false)) {
        node_fs_cp_free(cp);
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    return cp;
}

static void node_fs_cp_throw(MalVm *vm, const NodeFsCp *cp) {
    if (cp->code == nullptr) {
        node_fs_throw_errno_with_dest(vm, cp->error, cp->syscall, cp->path, cp->dest);
        return;
    }
    const char *message = cp->message == nullptr ? "" : cp->message;
    if (cp->prefix == nullptr) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, cp->code);
        return;
    }
    const char *path = cp->path == nullptr ? "" : cp->path;
    usize length = strlen(cp->prefix) + strlen(cp->info_code) + strlen(message) + strlen(path) + 32;
    char *full = malloc(length);
    if (full == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    snprintf(full, length, "%s: cp returned %s (%s) %s", cp->prefix, cp->info_code, message, path);
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, full, cp->code);
    free(full);
    MalValue roots[] = {vm->completion.value, mal_value_from_object(mal_intrinsic_new_object(vm))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *error = mal_value_to_object(roots[0]);
    MalObject *info = mal_value_to_object(roots[1]);
    node_fs_define_str(vm, info, "message", message);
    node_fs_define_str(vm, info, "path", path);
    node_fs_define_str(vm, info, "syscall", "cp");
    mal_intrinsic_define_data(vm, info, "errno", mal_value_from_i32(cp->error), NODE_FS_VISIBLE);
    node_fs_define_str(vm, info, "code", cp->info_code);
    mal_intrinsic_define_data(vm, error, "info", roots[1], NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, error, "errno", mal_value_from_i32(cp->error), NODE_FS_VISIBLE);
    node_fs_define_str(vm, error, "syscall", "cp");
    node_fs_define_str(vm, error, "path", path);
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, "SystemError"));
    mal_intrinsic_define_data(vm, error, "name", roots[1], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = roots[0]};
    mal_gc_unroot(&root);
}

// Calls the filter for the pending top item; false leaves its throw in the completion.
static bool node_fs_cp_call_filter(MalVm *vm, const NodeFsCp *cp, MalValue filter, MalValue *out) {
    const NodeFsCpItem *item = &cp->items[cp->count - 1];
    MalValue args[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, args, countof(args));
    args[0] = node_fs_string_from_cstr(vm, item->src);
    args[1] = node_fs_string_from_cstr(vm, item->dest);
    MalCompletion completion = mal_vm_call_value(vm, filter, mal_value_new_undefined(), args, 2);
    mal_gc_unroot(&root);
    if (completion.kind == MAL_COMPLETION_THROW) return false;
    *out = completion.value;
    return true;
}

static MalValue node_fs_cp_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue filter = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &filter, 1);
    NodeFsCp *cp = node_fs_cp_new(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), argc > 2 ? args[2] : mal_value_new_undefined(),
        true, &filter);
    while (cp != nullptr) {
        NodeFsCpStatus status = node_fs_cp_run(cp);
        if (status == NODE_FS_CP_FAILED) node_fs_cp_throw(vm, cp);
        if (status != NODE_FS_CP_FILTER) break;
        MalValue result;
        if (!node_fs_cp_call_filter(vm, cp, filter, &result)) break;
        if (mal_value_is_promise_object(result)) {
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Expected boolean to be returned from the \"filter\" function but got an instance of Promise.",
                "ERR_INVALID_RETURN_VALUE");
            break;
        }
        cp->filter_result = mal_value_is_truthy(result);
        cp->filter_answered = true;
    }
    node_fs_cp_free(cp);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

// Slots: [callback, mode]; mode 0 passes the argument alone, 1 passes (null, argument).
static MalValue node_fs_deferred_callback(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue callback = mal_native_function_object_get_slot(function, 0);
    bool with_null = mal_value_to_i32(mal_native_function_object_get_slot(function, 1)) == 1;
    MalValue argument = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue call_args[] = {with_null ? mal_value_new_null() : argument, argument};
    MalCompletion completion = mal_vm_call_value(vm, callback, mal_value_new_undefined(), call_args,
        with_null ? 2 : 1);
    return completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : completion.value;
}

// Calls `callback` from a microtask; a throw rejects an unobserved promise, as Node's
// `.then(callback, callback)` does.
static void node_fs_defer_callback(MalVm *vm, MalValue callback, bool with_null, MalValue argument) {
    MalValue roots[] = {callback, argument, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue slots[] = {callback, mal_value_from_i32(with_null ? 1 : 0)};
    roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "callback"), node_fs_deferred_callback, slots, countof(slots)));
    mal_promise_new_direct_capability(vm, &roots[3], &roots[4], &roots[5]);
    mal_vm_enqueue_reaction_job(vm, roots[2], false, roots[4], roots[5], roots[1]);
    mal_gc_unroot(&root);
}

typedef struct NodeFsCpDriver {
    struct NodeFsCpDriver *next;
    MalVm *vm;
    NodeFsCp *cp;
    MalValue filter;
    MalValue completion;
    bool callback;
    u32 id;
    // Identifies the pending filter result, so a thenable settling twice answers once.
    u32 step;
} NodeFsCpDriver;

// Filtered asynchronous copies run on the mutator between filter results.
static MAL_ISOLATE_LOCAL NodeFsCpDriver *node_fs_cp_drivers;
static MAL_ISOLATE_LOCAL u32 node_fs_cp_next_id;

static void node_fs_cp_scan_drivers(MalVm *vm, void *data) {
    (void) data;
    for (NodeFsCpDriver *driver = node_fs_cp_drivers; driver != nullptr; driver = driver->next) {
        if (driver->vm != vm) continue;
        mal_gc_mark_value(driver->filter);
        mal_gc_mark_value(driver->completion);
    }
}

static void node_fs_cp_free_drivers(MalVm *vm) {
    NodeFsCpDriver **link = &node_fs_cp_drivers;
    while (*link != nullptr) {
        NodeFsCpDriver *driver = *link;
        if (driver->vm != vm) {
            link = &driver->next;
            continue;
        }
        *link = driver->next;
        node_fs_cp_free(driver->cp);
        free(driver);
    }
}

static void node_fs_cp_finish(MalVm *vm, NodeFsCpDriver *driver, MalValue error, bool failed) {
    NodeFsCpDriver **link = &node_fs_cp_drivers;
    while (*link != nullptr && *link != driver) link = &(*link)->next;
    if (*link == driver) *link = driver->next;
    MalValue roots[] = {driver->completion, error};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool callback = driver->callback;
    node_fs_cp_free(driver->cp);
    free(driver);
    if (callback) {
        node_fs_defer_callback(vm, roots[0], !failed, failed ? roots[1] : mal_value_new_undefined());
    } else if (failed) {
        mal_promise_reject(vm, mal_value_to_promise_object(roots[0]), roots[1]);
    } else {
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
}

static void node_fs_cp_fail_driver(MalVm *vm, NodeFsCpDriver *driver) {
    MalValue error = vm->completion.value;
    node_fs_clear_completion(vm);
    node_fs_cp_finish(vm, driver, error, true);
}

static MalValue node_fs_cp_filter_settled(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee);

static void node_fs_cp_drive(MalVm *vm, NodeFsCpDriver *driver) {
    for (;;) {
        NodeFsCpStatus status = node_fs_cp_run(driver->cp);
        if (status == NODE_FS_CP_DONE) {
            node_fs_cp_finish(vm, driver, mal_value_new_undefined(), false);
            return;
        }
        if (status == NODE_FS_CP_FAILED) {
            node_fs_cp_throw(vm, driver->cp);
            node_fs_cp_fail_driver(vm, driver);
            return;
        }
        MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined(),
            mal_value_new_undefined(), mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        if (!node_fs_cp_call_filter(vm, driver->cp, driver->filter, &roots[0])) {
            mal_gc_unroot(&root);
            node_fs_cp_fail_driver(vm, driver);
            return;
        }
        bool thenable = mal_value_is_promise_object(roots[0]);
        if (!thenable && mal_value_is_object(roots[0])) {
            if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, "then"), &roots[1])) {
                mal_gc_unroot(&root);
                node_fs_cp_fail_driver(vm, driver);
                return;
            }
            thenable = mal_value_is_callable(roots[1]);
        }
        if (!thenable) {
            mal_gc_unroot(&root);
            driver->cp->filter_result = mal_value_is_truthy(roots[0]);
            driver->cp->filter_answered = true;
            continue;
        }
        MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
        driver->step++;
        for (i32 rejected = 0; rejected < 2; rejected++) {
            MalValue slots[] = {mal_value_from_f64((f64) driver->id), mal_value_new_boolean(rejected == 1),
                mal_value_from_f64((f64) driver->step)};
            roots[2 + rejected] = mal_value_from_native_function_object(
                mal_native_function_object_new_with_slots_arity(&vm->heap, fn_proto,
                    mal_intrinsic_ascii(vm, ""), 1, node_fs_cp_filter_settled, slots, countof(slots)));
        }
        if (mal_value_is_promise_object(roots[0])) {
            mal_promise_perform_then(vm, roots[0], roots[2], roots[3],
                mal_value_new_undefined(), mal_value_new_undefined());
        } else {
            MalCompletion completion = mal_vm_call_value(vm, roots[1], roots[0], roots + 2, 2);
            if (completion.kind == MAL_COMPLETION_THROW) {
                mal_gc_unroot(&root);
                node_fs_cp_fail_driver(vm, driver);
                return;
            }
        }
        mal_gc_unroot(&root);
        return;
    }
}

static MalValue node_fs_cp_filter_settled(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    u32 id = (u32) mal_ops_number_as_f64(mal_native_function_object_get_slot(function, 0));
    bool rejected = mal_value_is_truthy(mal_native_function_object_get_slot(function, 1));
    u32 step = (u32) mal_ops_number_as_f64(mal_native_function_object_get_slot(function, 2));
    NodeFsCpDriver *driver = node_fs_cp_drivers;
    while (driver != nullptr && (driver->vm != vm || driver->id != id)) driver = driver->next;
    if (driver == nullptr || driver->step != step) return mal_value_new_undefined();
    driver->step++;
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (rejected) {
        node_fs_cp_finish(vm, driver, value, true);
    } else {
        driver->cp->filter_result = mal_value_is_truthy(value);
        driver->cp->filter_answered = true;
        node_fs_cp_drive(vm, driver);
    }
    return mal_value_new_undefined();
}

static bool node_fs_cp_start(MalVm *vm, const MalValue *args, i32 argc, MalValue options,
    MalValue completion, bool callback) {
    MalValue filter = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &filter, 1);
    NodeFsCp *cp = node_fs_cp_new(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), options, false, &filter);
    bool started = cp != nullptr;
    if (started && cp->filter) {
        NodeFsCpDriver *driver = calloc(1, sizeof(*driver));
        if (driver == nullptr) {
            node_fs_cp_free(cp);
            mal_vm_throw_allocation_error(vm);
            started = false;
        } else {
            *driver = (NodeFsCpDriver) {.next = node_fs_cp_drivers, .vm = vm, .cp = cp, .filter = filter,
                .completion = completion, .callback = callback, .id = ++node_fs_cp_next_id};
            node_fs_cp_drivers = driver;
            node_fs_cp_drive(vm, driver);
        }
    } else if (started) {
        // Without a filter the whole copy runs on the blocking-work pool, like Node's CpDirJob.
        NodeFsJob *job = calloc(1, sizeof(*job));
        if (job == nullptr) {
            node_fs_cp_free(cp);
            mal_vm_throw_allocation_error(vm);
            started = false;
        } else {
            job->kind = NODE_FS_JOB_CP;
            job->cp = cp;
            job->path = strdup(cp->items[0].src);
            started = node_fs_start_job(vm, job, completion,
                callback ? NODE_FS_JOB_CALLBACK : 0, mal_value_new_undefined(),
                mal_value_new_undefined());
        }
    }
    mal_gc_unroot(&root);
    return started;
}

static MalValue node_fs_cp_callback(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue options = argc > 2 ? args[2] : mal_value_new_undefined();
    MalValue callback = argc > 3 ? args[3] : mal_value_new_undefined();
    if (mal_value_is_callable(options)) {
        callback = options;
        options = mal_value_new_undefined();
    }
    if (!mal_value_is_callable(callback)) {
        mal_node_throw_invalid_arg_type(vm, "cb", "of type function", callback);
        return mal_value_new_undefined();
    }
    (void) node_fs_cp_start(vm, args, argc, options, callback, true);
    return mal_value_new_undefined();
}

static MalValue node_fs_glob_callback(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), argc > 2 ? args[2] : mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_callable(roots[1])) {
        roots[2] = roots[1];
        roots[1] = mal_value_new_undefined();
    }
    if (!mal_value_is_callable(roots[2])) {
        mal_node_throw_invalid_arg_type(vm, "cb", "of type function", roots[2]);
        goto done;
    }
    // Pattern and option errors throw synchronously, as Node's Glob constructor does.
    roots[3] = node_fs_glob_state(vm, roots, 2,
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[3] = node_fs_glob_collect(vm, roots[3]);
    bool failed = vm->completion.kind == MAL_COMPLETION_THROW;
    if (failed) {
        roots[3] = vm->completion.value;
        node_fs_clear_completion(vm);
    }
    node_fs_defer_callback(vm, roots[2], !failed, roots[3]);
done:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_cp_promise(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue promise = mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    if (!node_fs_cp_start(vm, args, argc, argc > 2 ? args[2] : mal_value_new_undefined(), promise, false)) {
        MalValue error = vm->completion.value;
        node_fs_clear_completion(vm);
        mal_promise_reject(vm, mal_value_to_promise_object(promise), error);
    }
    mal_gc_unroot(&root);
    return promise;
}

// Slots: [absolute path, async]. Removal ignores a directory that is already gone.
static MalValue node_fs_mkdtemp_remove(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    bool async = mal_value_is_truthy(mal_native_function_object_get_slot(function, 1));
    char *path = node_fs_path_cstr(vm, mal_native_function_object_get_slot(function, 0));
    int err = path == nullptr ? 0 : mal_posix_fs_rm(path, true, true);
    if (err != 0) node_fs_throw_errno(vm, err, "rm", path);
    free(path);
    if (!async) return mal_value_new_undefined();
    MalValue promise = mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        MalValue error = vm->completion.value;
        node_fs_clear_completion(vm);
        mal_promise_reject(vm, mal_value_to_promise_object(promise), error);
    } else {
        mal_promise_fulfill(vm, mal_value_to_promise_object(promise), mal_value_new_undefined());
    }
    return promise;
}

// Node 24's disposable temporary directory: { path, remove, [Symbol.dispose] } with the
// path resolved up front so a later chdir cannot redirect removal.
static MalValue node_fs_mkdtemp_disposable(MalVm *vm, const MalValue *args, i32 argc, bool async) {
    MalValue roots[] = {node_fs_mkdtemp_sync(vm, mal_value_new_undefined(), args, argc,
        mal_value_new_undefined(), mal_value_new_undefined()), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    char *created = node_fs_path_cstr(vm, roots[0]);
    char *full = created == nullptr ? nullptr : node_fs_cp_resolve(".", created);
    free(created);
    MalValue result = mal_value_new_undefined();
    if (full == nullptr) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) mal_vm_throw_allocation_error(vm);
        goto done;
    }
    roots[1] = node_fs_string_from_cstr(vm, full);
    free(full);
    roots[2] = mal_value_from_object(async ? mal_object_new(&vm->heap, nullptr) : mal_intrinsic_new_object(vm));
    MalObject *object = mal_value_to_object(roots[2]);
    mal_intrinsic_define_data(vm, object, "path", roots[0], NODE_FS_VISIBLE);
    MalObject *prototype = mal_value_to_object(vm->intrinsics[async
        ? MAL_INTRINSIC_ASYNC_FUNCTION_PROTOTYPE : MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalValue slots[] = {roots[1], mal_value_new_boolean(async)};
    roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, prototype, mal_intrinsic_ascii(vm, "remove"), 0, node_fs_mkdtemp_remove,
        slots, countof(slots)));
    if (async) mal_native_function_object_set_async(mal_value_to_native_function_object(roots[3]));
    mal_intrinsic_define_data(vm, object, "remove", roots[3], NODE_FS_VISIBLE);
    roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, prototype,
        mal_intrinsic_ascii(vm, async ? "[Symbol.asyncDispose]" : "[Symbol.dispose]"), 0,
        node_fs_mkdtemp_remove, slots, countof(slots)));
    if (async) mal_native_function_object_set_async(mal_value_to_native_function_object(roots[3]));
    MalPropertyDesc descriptor = mal_intrinsic_data_desc(roots[3], NODE_FS_VISIBLE);
    mal_object_define_own(object, mal_intrinsic_symbol_key(vm,
        async ? MAL_INTRINSIC_SYMBOL_ASYNC_DISPOSE : MAL_INTRINSIC_SYMBOL_DISPOSE), &descriptor);
    result = roots[2];
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_mkdtemp_disposable_sync(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    return node_fs_mkdtemp_disposable(vm, args, argc, false);
}

static MalValue node_fs_mkdtemp_disposable_promise(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalValue roots[] = {mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]))), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = node_fs_mkdtemp_disposable(vm, args, argc, true);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[1] = vm->completion.value;
        node_fs_clear_completion(vm);
        mal_promise_reject(vm, mal_value_to_promise_object(roots[0]), roots[1]);
    } else {
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), roots[1]);
    }
    MalValue promise = roots[0];
    mal_gc_unroot(&root);
    return promise;
}

static MalValue node_fs_mkdtemp_promise(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue roots[] = {mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]))),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool started = false;
    if (node_fs_mkdtemp_options(vm, roots + 1)) {
        char *prefix = node_fs_mkdtemp_prefix(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
            roots[1], roots + 2);
        if (prefix != nullptr) started = node_fs_queue_job(vm, NODE_FS_JOB_MKDTEMP,
            prefix, nullptr, 0, roots[0], false, roots[2], -1);
    }
    if (!started) {
        MalValue error = vm->completion.value;
        node_fs_clear_completion(vm);
        mal_promise_reject(vm, mal_value_to_promise_object(roots[0]), error);
    }
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

enum {
    NODE_FS_JOB_VALUE_CALLBACK,
    NODE_FS_JOB_VALUE_OPTIONS,
    NODE_FS_JOB_VALUE_EXTRA,
    NODE_FS_JOB_VALUE_SIGNAL,
    NODE_FS_JOB_VALUE_RESULT,
    NODE_FS_JOB_VALUE_COUNT = NODE_FS_JOB_VALUE_RESULT + 2,
};

static bool node_fs_owner_id(MalVm *vm, MalValue value, u32 *id) {
    if (!mal_ops_is_number(value)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "owner id must be an integer", "ERR_INVALID_ARG_TYPE");
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || trunc(number) != number || number < -1 || number > 4294967295.0) {
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "owner id must be an integer from -1 through 4294967295", "ERR_OUT_OF_RANGE");
        return false;
    }
    *id = number < 0 ? UINT32_MAX : (u32) number;
    return true;
}

static bool node_fs_job_path(MalVm *vm, NodeFsJob *job, MalValue value) {
    job->path = node_fs_path_cstr(vm, value);
    return job->path != nullptr;
}

static bool node_fs_job_times(MalVm *vm, NodeFsJob *job, MalValue atime, MalValue mtime) {
    return node_fs_time_value(vm, atime, &job->times[0], &job->times[1])
        && node_fs_time_value(vm, mtime, &job->times[2], &job->times[3]);
}

static bool node_fs_job_mkdir_options(MalVm *vm, NodeFsJob *job, MalValue options) {
    job->mode = 0777;
    if (mal_value_is_undefined(options) || mal_value_is_null(options)) return true;
    if (mal_ops_is_number(options) || mal_value_is_string(options)) {
        return node_fs_mode(vm, options, &job->mode);
    }
    if (!mal_value_is_object(options)) return true;
    MalValue option;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "recursive"), &option)) {
        return false;
    }
    if (!mal_value_is_undefined(option) && !mal_value_is_boolean(option)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"options.recursive\" property must be of type boolean", "ERR_INVALID_ARG_TYPE");
        return false;
    }
    job->recursive = mal_value_is_truthy(option);
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "mode"), &option)) {
        return false;
    }
    return mal_value_is_undefined(option) || node_fs_mode(vm, option, &job->mode);
}

static bool node_fs_job_read_arguments(
    MalVm *vm, NodeFsJob *job, const MalValue *args, i32 argc, MalValue *values) {
    MalValue *buffer = &values[NODE_FS_JOB_VALUE_EXTRA];
    MalValue *callback = &values[NODE_FS_JOB_VALUE_CALLBACK];
    NodeFsReadArguments arguments = {
        .buffer = mal_value_new_undefined(), .offset = mal_value_new_undefined(),
        .length = mal_value_new_undefined(), .position = mal_value_new_undefined(),
        .options = mal_value_new_null(),
    };
    MalRootSpan root;
    mal_gc_root(&root, &arguments.buffer, NODE_FS_READ_ARGUMENT_COUNT);
    bool with_options = argc <= 4;
    bool valid = true;
    if (!with_options) {
        *buffer = args[1];
        arguments.offset = args[2];
        arguments.length = args[3];
        arguments.position = args[4];
        *callback = argc > 5 ? args[5] : mal_value_new_undefined();
    } else if (argc == 4) {
        *buffer = args[1];
        arguments.options = args[2];
        *callback = args[3];
        valid = node_fs_read_options_object(vm, arguments.options);
    } else if (argc == 3) {
        *buffer = args[1];
        *callback = args[2];
        if (!mal_value_is_typed_array_object(*buffer) && !mal_value_is_data_view_object(*buffer)) {
            // fs.read(fd, options, callback) takes the buffer from the options.
            arguments.options = *buffer;
            *buffer = mal_value_new_undefined();
            valid = (!mal_value_is_object(arguments.options) || mal_vm_get_property(vm,
                    arguments.options, mal_intrinsic_string_key(vm, "buffer"), buffer))
                && (!mal_value_is_undefined(*buffer) || node_fs_read_default_buffer(vm, buffer))
                && (mal_value_is_undefined(arguments.options)
                    || node_fs_read_options_object(vm, arguments.options));
        }
    } else {
        *callback = argc > 1 ? args[1] : mal_value_new_undefined();
        valid = node_fs_read_default_buffer(vm, buffer);
    }
    valid = valid && (!with_options || node_fs_read_option_values(vm, arguments.options, &arguments))
        && node_fs_read_buffer_type(vm, *buffer);
    if (valid && !mal_value_is_callable(*callback)) {
        mal_node_throw_invalid_arg_type(vm, "cb", "of type function", *callback);
        valid = false;
    }
    arguments.buffer = *buffer;
    NodeFsReadRange range;
    valid = valid && node_fs_read_range(vm, &arguments, true, with_options
        ? NODE_FS_READ_LENGTH_UNDEFINED_DEFAULTS : NODE_FS_READ_LENGTH_GIVEN, &range);
    mal_gc_unroot(&root);
    if (!valid) return false;
    job->offset = range.offset;
    job->length = range.length;
    job->has_position = range.has_position;
    job->position = range.position;
    return true;
}

/*
 * Borrow `length` bytes at `offset` in `view` for the job's worker, as Node hands its
 * worker the buffer's own memory. The store lease keeps them allocated and in place until
 * the job is freed: detaching the buffer meanwhile, or the GC sweeping it, only drops the
 * wrapper's reference, and a transferred store still holds them, as in Node. False leaves
 * the job alone for stores a worker must not use in place: a shared one changes only
 * through atomics, a resizable one zero-fills what it grows into, and a read must not
 * change an immutable one.
 */
static bool node_fs_job_borrow(
    MalVm *vm, NodeFsJob *job, MalValue view, usize offset, usize length, bool write) {
    MalBufferSourceSpan span;
    if (mal_buffer_source_span(view, &span) != MAL_BUFFER_SOURCE_SPAN_OK || span.shared
        || span.resizable || (!write && span.buffer->immutable)) return false;
    job->lease = mal_array_buffer_object_retain_store(&vm->heap, span.buffer);
    // Retaining moves a store kept inside its cell to the native heap.
    if (job->lease != nullptr && mal_buffer_source_span(view, &span) == MAL_BUFFER_SOURCE_SPAN_OK
        && offset <= span.length && length <= span.length - offset) {
        job->borrowed = span.data + offset;
        return true;
    }
    mal_array_buffer_store_release(job->lease);
    job->lease = nullptr;
    return false;
}

static bool node_fs_read_destination(MalVm *vm, NodeFsJob *job, MalValue buffer) {
    if (job->length == 0 || node_fs_job_borrow(vm, job, buffer, job->offset, job->length, false)) {
        return true;
    }
    job->bytes = malloc(job->length);
    if (job->bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    return true;
}

// A write job's bytes at `offset` in `view`: borrowed where it can, else a private copy.
static bool node_fs_write_source(MalVm *vm, NodeFsJob *job, MalValue view, usize offset) {
    if (job->length == 0 || node_fs_job_borrow(vm, job, view, offset, job->length, true)) return true;
    MalBufferSourceSpan span;
    if (mal_buffer_source_span(view, &span) != MAL_BUFFER_SOURCE_SPAN_OK
        || offset > span.length || job->length > span.length - offset) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "write buffer is detached or out of bounds");
        return false;
    }
    job->bytes = malloc(job->length);
    if (job->bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    mal_buffer_source_span_read(&span, offset, job->bytes, job->length);
    return true;
}

/* Borrow each view of `buffers`; the spans are invalid once JavaScript can run again. A
 * read's `destination` views must be writable. */
static bool node_fs_buffer_vectors(MalVm *vm, MalValue buffers, bool destination,
    MalPosixIoVec **vectors, usize *count, usize *total, bool *shared) {
    *vectors = nullptr;
    *count = 0;
    *total = 0;
    *shared = false;
    u32 length = mal_value_is_array_object(buffers)
        ? mal_array_object_length(mal_value_to_array_object(buffers)) : 0;
    if (length > 0) {
        *vectors = malloc(sizeof(**vectors) * length);
        if (*vectors == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
    }
    bool valid = mal_value_is_array_object(buffers);
    bool immutable = false;
    for (u32 i = 0; valid && i < length; i++) {
        MalValue view = node_fs_array_get(buffers, i);
        MalBufferSourceSpan span;
        valid = (mal_value_is_typed_array_object(view) || mal_value_is_data_view_object(view))
            && mal_buffer_source_span(view, &span) == MAL_BUFFER_SOURCE_SPAN_OK;
        if (!valid) break;
        (*vectors)[i] = (MalPosixIoVec) {.data = span.data, .length = span.length};
        *shared = *shared || span.shared;
        *total += span.length;
        immutable = immutable || (span.length > 0 && span.buffer->immutable);
    }
    if (!valid || (destination && immutable)) {
        free(*vectors);
        *vectors = nullptr;
        if (valid) {
            // As fs.read rejects an immutable buffer; a view that receives nothing may be.
            mal_node_throw_invalid_arg_value(
                vm, "buffers", buffers, "holds an immutable buffer and cannot be written");
            return false;
        }
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"buffers\" argument must be an instance of ArrayBufferView[]",
            "ERR_INVALID_ARG_TYPE");
        return false;
    }
    *count = length;
    return true;
}

/*
 * Give a vector job private contiguous bytes: workers cannot borrow VM buffers. Node reads
 * into the views `buffers` holds at call time, so for a read `*buffers` becomes the call's
 * array followed by each of those views and its byte length then, which settle copies
 * into; the call's array is still what the read hands back.
 */
static bool node_fs_vector_job_bytes(MalVm *vm, NodeFsJob *job, MalValue *buffers) {
    MalPosixIoVec *vectors;
    usize count;
    bool shared;
    if (!node_fs_buffer_vectors(vm, *buffers, job->kind == NODE_FS_JOB_READV, &vectors, &count,
            &job->length, &shared)) {
        return false;
    }
    if (job->length > 0) {
        job->bytes = malloc(job->length);
        if (job->bytes == nullptr) {
            free(vectors);
            mal_vm_throw_allocation_error(vm);
            return false;
        }
    }
    if (job->kind == NODE_FS_JOB_WRITEV) {
        usize offset = 0;
        for (usize i = 0; i < count; i++) {
            MalBufferSourceSpan span;
            if (mal_buffer_source_span(node_fs_array_get(*buffers, (u32) i), &span)
                != MAL_BUFFER_SOURCE_SPAN_OK) continue;
            mal_buffer_source_span_read(&span, 0, job->bytes + offset, span.length);
            offset += span.length;
        }
    } else {
        if (count > (UINT32_MAX - 1) / 2) {
            free(vectors);
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        MalArrayObject *captured = mal_intrinsic_new_dense_array(vm, 1 + 2 * (u32) count);
        (void) mal_array_object_store(captured, mal_key_index(0), *buffers);
        for (u32 i = 0; i < (u32) count; i++) {
            (void) mal_array_object_store(captured, mal_key_index(1 + 2 * i), node_fs_array_get(*buffers, i));
            (void) mal_array_object_store(captured, mal_key_index(2 + 2 * i),
                mal_value_from_f64((f64) vectors[i].length));
        }
        *buffers = mal_value_from_array_object(captured);
    }
    free(vectors);
    return true;
}

static void node_fs_vector_position(MalValue value, NodeFsJob *job) {
    node_fs_write_position(value, &job->has_position, &job->position);
}

static MalValue node_fs_vector_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) new_target;
    NodeFsJob job = {.kind = node_fs_job_kind(callee)};
    MalValue buffers = argc > 1 ? args[1] : mal_value_new_undefined();
    node_fs_vector_position(argc > 2 ? args[2] : mal_value_new_undefined(), &job);
    MalPosixIoVec *vectors;
    usize count;
    usize total;
    bool shared;
    if (!node_fs_buffer_vectors(vm, buffers, job.kind == NODE_FS_JOB_READV, &vectors, &count,
            &total, &shared)) return mal_value_new_undefined();
    if (count == 0) {
        free(vectors);
        return mal_value_from_i32(0);
    }
    if (!node_fs_fd(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &job.fd)) {
        free(vectors);
        return mal_value_new_undefined();
    }
    MalValue result = mal_value_new_undefined();
    if (!shared) {
        job.error = job.kind == NODE_FS_JOB_WRITEV
            ? mal_posix_fs_writev_fd(job.fd, vectors, count, job.has_position, job.position,
                &job.count)
            : mal_posix_fs_readv_fd(job.fd, vectors, count, job.has_position, job.position,
                &job.count);
        job.syscall = node_fs_job_syscall(job.kind);
    } else {
        // Shared views may change concurrently, so they go through private copies.
        MalRootSpan root;
        mal_gc_root(&root, &buffers, 1);
        bool copied = node_fs_vector_job_bytes(vm, &job, &buffers);
        if (copied) {
            node_fs_job_run(&job);
            MalValue out[2];
            if (job.error == 0) node_fs_job_results(vm, &job, mal_value_new_undefined(), buffers, out);
        }
        mal_gc_unroot(&root);
        if (!copied) {
            free(vectors);
            return result;
        }
    }
    free(vectors);
    if (job.error != 0) node_fs_job_throw(vm, &job);
    else if (vm->completion.kind != MAL_COMPLETION_THROW) {
        result = mal_value_from_f64((f64) job.count);
    }
    node_fs_job_clear(&job);
    return result;
}

/* Validate a job's JavaScript arguments into `job` and the rooted `values`. Callback
 * forms also locate the callback by Node's per-operation optional-argument rules; a
 * `promise` form has no callback, so a function is an ordinary argument there. */
static bool node_fs_job_arguments(MalVm *vm, NodeFsJob *job, MalValue callee,
    const MalValue *args, i32 argc, MalValue *values, bool promise) {
    job->kind = node_fs_job_kind(callee);
    values[NODE_FS_JOB_VALUE_EXTRA] = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 1);
    MalValue a[4];
    for (i32 i = 0; i < 4; i++) a[i] = argc > i ? args[i] : mal_value_new_undefined();
    MalValue *callback = &values[NODE_FS_JOB_VALUE_CALLBACK];
    bool optional = !promise && mal_value_is_callable(a[1]);
    switch (job->kind) {
        case NODE_FS_JOB_READ_FILE: {
            bool descriptor = mal_ops_is_number(a[0]);
            *callback = optional ? a[1] : a[2];
            if (!node_fs_read_file_options(vm, optional ? mal_value_new_undefined() : a[1],
                    descriptor, &values[NODE_FS_JOB_VALUE_OPTIONS], &job->flags,
                    &job->native_flags, &values[NODE_FS_JOB_VALUE_SIGNAL])) return false;
            // Node checks the signal before the path. A callback form reports it to the callback.
            if (!node_fs_check_aborted(vm, &values[NODE_FS_JOB_VALUE_SIGNAL])) {
                job->aborted = true;
                return false;
            }
            if (!(descriptor ? node_fs_fd(vm, a[0], &job->fd) : node_fs_job_path(vm, job, a[0]))) return false;
            // The promise form reads options.encoding again once the bytes arrive.
            if (promise && mal_value_is_object(a[1]) && !mal_value_is_null(a[1])) {
                values[NODE_FS_JOB_VALUE_OPTIONS] = a[1];
            }
            return true;
        }
        case NODE_FS_JOB_READDIR: {
            *callback = optional ? a[1] : a[2];
            if (!node_fs_job_path(vm, job, a[0])) return false;
            if (optional || !mal_value_is_object(a[1])) return true;
            MalValue value;
            if (!mal_vm_get_property(vm, a[1], mal_intrinsic_string_key(vm, "withFileTypes"), &value))
                return false;
            job->with_types = mal_value_is_truthy(value);
            if (!mal_vm_get_property(vm, a[1], mal_intrinsic_string_key(vm, "recursive"), &value))
                return false;
            job->recursive = mal_value_is_truthy(value);
            return true;
        }
        case NODE_FS_JOB_OPENDIR:
            *callback = optional ? a[1] : a[2];
            values[NODE_FS_JOB_VALUE_EXTRA] = callee;
            values[NODE_FS_JOB_VALUE_OPTIONS] = optional ? mal_value_new_undefined() : a[1];
            return node_fs_job_path(vm, job, a[0]);
        case NODE_FS_JOB_LINK:
        case NODE_FS_JOB_SYMLINK: {
            bool typed = job->kind == NODE_FS_JOB_SYMLINK
                && (promise || !mal_value_is_callable(a[2]));
            *callback = typed ? a[3] : a[2];
            if (!node_fs_job_path(vm, job, a[0])) return false;
            job->destination = node_fs_path_cstr(vm, a[1]);
            return job->destination != nullptr && (!typed || node_fs_symlink_type(vm, a[2]));
        }
        case NODE_FS_JOB_READLINK:
            *callback = optional ? a[1] : a[2];
            return node_fs_job_path(vm, job, a[0])
                && node_fs_readlink_options(vm, optional ? mal_value_new_undefined() : a[1],
                    &values[NODE_FS_JOB_VALUE_OPTIONS], &job->buffer_result);
        case NODE_FS_JOB_WRITE_FD: {
            values[NODE_FS_JOB_VALUE_EXTRA] = a[1];
            const byte *bytes;
            usize offset;
            return node_fs_fd(vm, a[0], &job->fd)
                && node_fs_prepare_fd_write(vm, args, argc, &bytes, &offset, &job->length,
                    &job->bytes, &job->has_position, &job->position, promise ? nullptr : callback)
                && (job->bytes != nullptr || node_fs_write_source(vm, job, a[1], offset));
        }
        case NODE_FS_JOB_OPEN: {
            MalValue flags = a[1];
            MalValue mode = a[2];
            if (!promise && argc < 3) {
                *callback = a[1];
                flags = mal_value_new_undefined();
                mode = mal_value_new_undefined();
            } else if (!promise && mal_value_is_callable(a[2])) {
                *callback = a[2];
                mode = mal_value_new_undefined();
            } else {
                *callback = a[3];
            }
            if (!node_fs_job_path(vm, job, a[0])) return false;
            job->flags = MAL_POSIX_OPEN_READ;
            job->mode = 0666;
            if (!mal_value_is_undefined(flags) && !mal_value_is_null(flags)
                && !node_fs_open_flags(vm, flags, &job->flags, &job->native_flags)) return false;
            return mal_value_is_undefined(mode) || mal_value_is_null(mode)
                || node_fs_mode(vm, mode, &job->mode);
        }
        case NODE_FS_JOB_CLOSE:
            *callback = a[1];
            return node_fs_fd(vm, a[0], &job->fd);
        case NODE_FS_JOB_READ:
            return node_fs_fd(vm, a[0], &job->fd)
                && node_fs_job_read_arguments(vm, job, args, argc, values)
                && node_fs_read_destination(vm, job, values[NODE_FS_JOB_VALUE_EXTRA]);
        case NODE_FS_JOB_STAT:
        case NODE_FS_JOB_LSTAT:
            *callback = optional ? a[1] : a[2];
            if (!optional && !node_fs_bigint_option(vm, a[1], &job->bigint)) return false;
            // fsPromises.stat honours statSync's throwIfNoEntry; lstat and callbacks don't.
            if (promise && job->kind == NODE_FS_JOB_STAT && mal_value_is_object(a[1])
                && !mal_value_is_null(a[1])) {
                MalValue option;
                if (!mal_vm_get_property(vm, a[1],
                        mal_intrinsic_string_key(vm, "throwIfNoEntry"), &option)) return false;
                job->allow_missing = mal_value_is_boolean(option) && !mal_value_is_truthy(option);
            }
            return node_fs_job_path(vm, job, a[0]);
        case NODE_FS_JOB_FSTAT:
            *callback = optional ? a[1] : a[2];
            return (optional || node_fs_bigint_option(vm, a[1], &job->bigint))
                && node_fs_fd(vm, a[0], &job->fd);
        case NODE_FS_JOB_REALPATH:
        case NODE_FS_JOB_REALPATH_NATIVE:
            *callback = optional ? a[1] : a[2];
            return node_fs_job_path(vm, job, a[0])
                && node_fs_readlink_options(vm, optional ? mal_value_new_undefined() : a[1],
                    &values[NODE_FS_JOB_VALUE_OPTIONS], &job->buffer_result);
        case NODE_FS_JOB_MKDIR:
            *callback = optional ? a[1] : a[2];
            return node_fs_job_mkdir_options(vm, job, optional ? mal_value_new_undefined() : a[1])
                && node_fs_job_path(vm, job, a[0]);
        case NODE_FS_JOB_COPY_FILE: {
            bool omitted = !promise && mal_value_is_callable(a[2]);
            *callback = omitted ? a[2] : a[3];
            if (!node_fs_job_path(vm, job, a[0])) return false;
            job->destination = node_fs_path_cstr(vm, a[1]);
            if (job->destination == nullptr) return false;
            return node_fs_copy_mode(vm, omitted ? mal_value_new_undefined() : a[2], &job->mode);
        }
        case NODE_FS_JOB_RM: {
            *callback = optional ? a[1] : a[2];
            NodeFsRmOptions options;
            if (!node_fs_rm_options(vm, optional ? mal_value_new_undefined() : a[1], &options)
                || !node_fs_job_path(vm, job, a[0])) return false;
            job->recursive = options.recursive;
            job->force = options.force;
            job->retries = options.max_retries;
            job->delay = options.delay;
            return true;
        }
        case NODE_FS_JOB_RMDIR:
            *callback = optional ? a[1] : a[2];
            return node_fs_job_path(vm, job, a[0]);
#ifdef __APPLE__
        case NODE_FS_JOB_LCHMOD:
#endif
        case NODE_FS_JOB_CHMOD:
            *callback = a[2];
            return node_fs_job_path(vm, job, a[0]) && node_fs_mode(vm, a[1], &job->mode);
        case NODE_FS_JOB_FCHMOD:
            *callback = a[2];
            return node_fs_fd(vm, a[0], &job->fd) && node_fs_mode(vm, a[1], &job->mode);
        case NODE_FS_JOB_UTIMES:
        case NODE_FS_JOB_LUTIMES:
            *callback = a[3];
            return node_fs_job_path(vm, job, a[0]) && node_fs_job_times(vm, job, a[1], a[2]);
        case NODE_FS_JOB_FUTIMES:
            *callback = a[3];
            return node_fs_fd(vm, a[0], &job->fd) && node_fs_job_times(vm, job, a[1], a[2]);
        case NODE_FS_JOB_TRUNCATE:
        case NODE_FS_JOB_FTRUNCATE: {
            *callback = optional ? a[1] : a[2];
            if (!node_fs_truncate_length(vm, optional ? mal_value_new_undefined() : a[1],
                    &job->position)) return false;
            // Node forwards a numeric truncate target to ftruncate.
            if (job->kind == NODE_FS_JOB_FTRUNCATE || mal_ops_is_number(a[0])) {
                job->kind = NODE_FS_JOB_FTRUNCATE;
                return node_fs_fd(vm, a[0], &job->fd);
            }
            return node_fs_job_path(vm, job, a[0]);
        }
        case NODE_FS_JOB_CHOWN:
        case NODE_FS_JOB_LCHOWN:
            *callback = a[3];
            return node_fs_job_path(vm, job, a[0]) && node_fs_owner_id(vm, a[1], &job->uid)
                && node_fs_owner_id(vm, a[2], &job->gid);
        case NODE_FS_JOB_FCHOWN:
            *callback = a[3];
            return node_fs_fd(vm, a[0], &job->fd) && node_fs_owner_id(vm, a[1], &job->uid)
                && node_fs_owner_id(vm, a[2], &job->gid);
        case NODE_FS_JOB_READV:
        case NODE_FS_JOB_WRITEV:
            *callback = mal_value_is_truthy(a[3]) ? a[3] : a[2];
            values[NODE_FS_JOB_VALUE_EXTRA] = a[1];
            node_fs_vector_position(!promise && mal_value_is_callable(a[2])
                ? mal_value_new_undefined() : a[2], job);
            return node_fs_fd(vm, a[0], &job->fd)
                && node_fs_vector_job_bytes(vm, job, &values[NODE_FS_JOB_VALUE_EXTRA]);
        case NODE_FS_JOB_STATFS:
            *callback = optional ? a[1] : a[2];
            return node_fs_job_path(vm, job, a[0]);
        case NODE_FS_JOB_EXISTS:
            *callback = a[1];
            // An invalid path reports false through the callback instead of throwing.
            if (!node_fs_job_path(vm, job, a[0])) {
                node_fs_clear_completion(vm);
                job->path = strdup("");
                if (job->path == nullptr) {
                    mal_vm_throw_allocation_error(vm);
                    return false;
                }
            }
            return true;
        default:
            return false;
    }
}

static MalValue node_fs_job_instance(MalVm *vm, MalValue new_target, bool *ok) {
    *ok = true;
    if (mal_value_is_undefined(new_target)) return mal_value_new_undefined();
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
        *ok = false;
        return mal_value_new_undefined();
    }
    return mal_value_from_object(mal_object_new(&vm->heap, prototype));
}

static MalValue node_fs_job_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver;
    MalValue values[NODE_FS_JOB_VALUE_COUNT + 1];
    for (usize i = 0; i < countof(values); i++) values[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    bool ok;
    values[NODE_FS_JOB_VALUE_COUNT] = node_fs_job_instance(vm, new_target, &ok);
    NodeFsJob *job = ok ? calloc(1, sizeof(*job)) : nullptr;
    if (ok && job == nullptr) mal_vm_throw_allocation_error(vm);
    if (job == nullptr) goto failed;
    bool valid = node_fs_job_arguments(vm, job, callee, args, argc, values, false);
    MalValue callback = values[NODE_FS_JOB_VALUE_CALLBACK];
    if (!valid) {
        bool aborted = job->aborted;
        node_fs_job_free(job);
        if (aborted && mal_value_is_callable(callback)) (void) node_fs_call_back_aborted(vm, callback);
        goto failed;
    }
    if (!mal_value_is_callable(callback)
        && !(job->kind == NODE_FS_JOB_CLOSE && mal_value_is_undefined(callback))) {
        node_fs_job_free(job);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"cb\" argument must be of type function", "ERR_INVALID_ARG_TYPE");
        goto failed;
    }
    if ((job->kind == NODE_FS_JOB_READ && job->length == 0)
        || (job->kind == NODE_FS_JOB_WRITEV
            && mal_array_object_length(mal_value_to_array_object(values[NODE_FS_JOB_VALUE_EXTRA])) == 0)) {
        MalValue args[] = {mal_value_new_null(), mal_value_from_i32(0), values[NODE_FS_JOB_VALUE_EXTRA]};
        MalValue bound = mal_value_from_bound_function_object(mal_bound_function_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), callback,
            mal_value_new_undefined(), args, countof(args)));
        mal_vm_enqueue_next_tick(vm, bound);
        node_fs_job_free(job);
    } else {
        if (!node_fs_start_abortable_job(vm, job, callback, NODE_FS_JOB_CALLBACK,
                    values[NODE_FS_JOB_VALUE_OPTIONS], values[NODE_FS_JOB_VALUE_EXTRA],
                    values[NODE_FS_JOB_VALUE_SIGNAL])) goto failed;
    }
    MalValue result = values[NODE_FS_JOB_VALUE_COUNT];
    mal_gc_unroot(&root);
    return result;
 failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_job_promise(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) new_target;
    MalValue values[NODE_FS_JOB_VALUE_COUNT + 1];
    for (usize i = 0; i < countof(values); i++) values[i] = mal_value_new_undefined();
    values[NODE_FS_JOB_VALUE_COUNT] = mal_value_from_promise_object(mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    NodeFsJob *job = calloc(1, sizeof(*job));
    bool started = false;
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
    } else {
        if (!node_fs_job_arguments(vm, job, callee, args, argc, values, true)) {
            node_fs_job_free(job);
        } else {
            started = node_fs_start_abortable_job(vm, job, values[NODE_FS_JOB_VALUE_COUNT],
                0, values[NODE_FS_JOB_VALUE_OPTIONS], values[NODE_FS_JOB_VALUE_EXTRA],
                values[NODE_FS_JOB_VALUE_SIGNAL]);
        }
    }
    if (!started) {
        values[NODE_FS_JOB_VALUE_CALLBACK] = vm->completion.value;
        node_fs_clear_completion(vm);
        mal_promise_reject(vm, mal_value_to_promise_object(values[NODE_FS_JOB_VALUE_COUNT]),
            values[NODE_FS_JOB_VALUE_CALLBACK]);
    }
    MalValue promise = values[NODE_FS_JOB_VALUE_COUNT];
    mal_gc_unroot(&root);
    return promise;
}

static MalValue node_fs_job_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) new_target;
    MalValue values[NODE_FS_JOB_VALUE_COUNT];
    for (usize i = 0; i < countof(values); i++) values[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    NodeFsJob job = {0};
    MalValue result = mal_value_new_undefined();
    if (node_fs_job_arguments(vm, &job, callee, args, argc, values, false)) {
        node_fs_job_run(&job);
        if (job.error != 0) {
            node_fs_job_throw(vm, &job);
        } else if (node_fs_job_results(vm, &job, values[NODE_FS_JOB_VALUE_OPTIONS],
                values[NODE_FS_JOB_VALUE_EXTRA], values + NODE_FS_JOB_VALUE_RESULT) > 0) {
            result = values[NODE_FS_JOB_VALUE_RESULT];
        }
    }
    node_fs_job_clear(&job);
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_write_file_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) new_target;
    u32 flags = (u32) mal_value_to_i32(mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0));
    MalValue values[] = {
        argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(),
        argc > 2 ? args[2] : mal_value_new_undefined(),
        argc > 3 && mal_value_is_truthy(args[3]) ? args[3]
            : argc > 2 ? args[2] : mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    if (!mal_value_is_callable(values[3])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"cb\" argument must be of type function", "ERR_INVALID_ARG_TYPE");
    } else {
        if (mal_value_is_callable(values[2])) values[2] = mal_value_new_undefined();
        node_fs_queue_write(vm, values[3], true, values, 3, flags, mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_errno_value(
    MalVm *vm, int err, const char *syscall, const char *path) {
    node_fs_throw_errno(vm, err, syscall, path);
    MalValue error = vm->completion.value;
    node_fs_clear_completion(vm);
    return error;
}

static MalCompletion node_fs_call_method(
    MalVm *vm, MalValue receiver, const char *name, const MalValue *args, i32 argc) {
    MalValue roots[] = {
        receiver, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (i32 i = 0; i < argc && i < 2; i++) roots[2 + i] = args[i];
    if (!mal_vm_get_property(
            vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) name), &roots[1])) {
        MalCompletion completion = vm->completion;
        mal_gc_unroot(&root);
        return completion;
    }
    MalCompletion completion = mal_vm_call_value(
        vm, roots[1], roots[0], argc > 0 ? roots + 2 : nullptr, argc);
    mal_gc_unroot(&root);
    return completion;
}

/* ---------------------------------------------------------------------------
 * node:fs/promises FileHandle.
 * --------------------------------------------------------------------------- */

static MalNodeFsFileHandleObject *node_fs_file_handle(MalValue value) {
    return (MalNodeFsFileHandleObject *) mal_value_to_heap(value);
}

// fs stream states and maligator:fs descriptors share the heap type without the flag.
static bool node_fs_is_file_handle(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT)
        && node_fs_file_handle(value)->file_handle;
}

static void node_fs_file_handle_finalize(MalHeapHeader *cell) {
    MalNodeFsFileHandleObject *handle = (MalNodeFsFileHandleObject *) cell;
    if (handle->fd >= 0) {
        (void) mal_posix_fs_close_fd(handle->fd);
        handle->fd = -1;
    }
}

static void node_fs_file_handle_trace(MalHeapHeader *cell) {
    mal_gc_mark_value(((MalNodeFsFileHandleObject *) cell)->close_promise);
}

static void node_fs_file_handle_set_close_promise(
    MalNodeFsFileHandleObject *handle, MalValue promise) {
    mal_gc_write_barrier(handle->close_promise);
    handle->close_promise = promise;
    mal_gc_card(&handle->object.header, promise);
}

static MalValue node_fs_new_promise(MalVm *vm) {
    return mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
}

/* Closes the descriptor of a handle whose last reference is gone, settling `promise`
 * when the worker has closed it. The handle reads as closed from here on. */
static void node_fs_file_handle_close_fd(
    MalVm *vm, MalNodeFsFileHandleObject *handle, MalValue promise) {
    int fd = handle->fd;
    handle->fd = -1;
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    NodeFsJob *job = calloc(1, sizeof(*job));
    bool started = false;
    if (job == nullptr) {
        (void) mal_posix_fs_close_fd(fd);
    } else {
        *job = (NodeFsJob) {.kind = NODE_FS_JOB_CLOSE, .fd = fd, .owns_open_fd = true};
        started = node_fs_start_job(vm, job, promise, 0,
            mal_value_new_undefined(), mal_value_new_undefined());
        // An unstarted job closed the descriptor on this thread when it was freed.
        if (!started) node_fs_clear_completion(vm);
    }
    if (!started) {
        mal_promise_fulfill(vm, mal_value_to_promise_object(promise), mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
}

static void node_fs_file_handle_unref(MalVm *vm, MalValue value) {
    MalNodeFsFileHandleObject *handle = node_fs_file_handle(value);
    // A web stream can take its reference on a handle that its options closed.
    if (--handle->refs > 0 || handle->fd < 0) return;
    // The handle's own reference goes first, in close(), which left its promise here.
    MalValue promise = handle->close_promise;
    node_fs_file_handle_set_close_promise(handle, mal_value_new_undefined());
    node_fs_file_handle_close_fd(vm, handle, promise);
}

/* FileHandle's own `close`, a class-field arrow function in Node: it closes once the
 * operations and streams in flight let go of the descriptor. */
static MalValue node_fs_file_handle_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue roots[] = {
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNodeFsFileHandleObject *handle = node_fs_file_handle(roots[0]);
    MalValue result = mal_value_new_undefined();
    if (handle->fd < 0) {
        roots[1] = node_fs_new_promise(vm);
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[1]), mal_value_new_undefined());
    } else if (!mal_value_is_undefined(handle->close_promise)) {
        roots[1] = handle->close_promise;
    } else {
        roots[1] = node_fs_new_promise(vm);
        if (--handle->refs == 0) node_fs_file_handle_close_fd(vm, handle, roots[1]);
        else node_fs_file_handle_set_close_promise(handle, roots[1]);
        // A throwing 'close' listener makes close() throw, as Node's emit does.
        if (mal_node_events_emit_named(vm, roots[0], "close", nullptr).kind
            == MAL_COMPLETION_THROW) goto done;
    }
    result = roots[1];
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_file_handle_new(MalVm *vm, MalValue prototype, int fd) {
    MalNodeFsFileHandleObject *handle = mal_heap_alloc(
        &vm->heap, sizeof(*handle), MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT);
    mal_object_init(&vm->heap, &handle->object, MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT,
        mal_value_to_object(prototype));
    // The opening job keeps the descriptor until the handle is complete.
    handle->fd = -1;
    handle->file_handle = true;
    handle->refs = 1;
    handle->close_promise = mal_value_new_undefined();
    MalValue roots[] = {mal_value_from_heap((MalHeapHeader *) handle), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = node_fs_slot_function(vm, "close", 0, node_fs_file_handle_close, roots, 1);
    mal_intrinsic_define_data(vm, &handle->object, "close", roots[1], NODE_FS_VISIBLE);
    if (vm->completion.kind != MAL_COMPLETION_THROW) handle->fd = fd;
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue node_fs_file_handle_record(
    MalVm *vm, NodeFsJobKind kind, MalValue count, MalValue buffer) {
    bool read = kind == NODE_FS_JOB_READ || kind == NODE_FS_JOB_READV;
    bool vector = kind == NODE_FS_JOB_READV || kind == NODE_FS_JOB_WRITEV;
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap, nullptr)), count, buffer};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *record = mal_value_to_object(roots[0]);
    mal_intrinsic_define_data(vm, record, read ? "bytesRead" : "bytesWritten", roots[1],
        NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, record, vector ? "buffers" : "buffer", roots[2],
        NODE_FS_VISIBLE);
    mal_gc_unroot(&root);
    return roots[0];
}

// Node's fsCall rejects an operation on a closed handle before it reaches the binding.
static void node_fs_file_handle_throw_closed(MalVm *vm, NodeFsJobKind kind) {
    const char *name;
    switch (kind) {
        case NODE_FS_JOB_FCHMOD: name = "fchmod"; break;
        case NODE_FS_JOB_FCHOWN: name = "fchown"; break;
        case NODE_FS_JOB_FDATASYNC: name = "fdatasync"; break;
        case NODE_FS_JOB_FSTAT: name = "fstat"; break;
        case NODE_FS_JOB_FSYNC: name = "fsync"; break;
        case NODE_FS_JOB_FTRUNCATE: name = "ftruncate"; break;
        case NODE_FS_JOB_FUTIMES: name = "futimes"; break;
        case NODE_FS_JOB_READ_FILE: name = "readFile"; break;
        case NODE_FS_JOB_READV: name = "readv"; break;
        case NODE_FS_JOB_WRITE: name = "writeFile"; break;
        case NODE_FS_JOB_WRITEV: name = "writev"; break;
        case NODE_FS_JOB_WRITE_FD: name = "write"; break;
        default: name = "read"; break;
    }
    mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "file closed", "EBADF");
    node_fs_define_str(vm, mal_value_to_object(vm->completion.value), "syscall", name);
}

/* read(buffer, offset, length, position), read(buffer, options) or read(options), as
 * Node's promises API parses them: unlike fs.read, a missing or null length reads to the
 * end of the buffer. */
static bool node_fs_file_handle_read_arguments(
    MalVm *vm, NodeFsJob *job, const MalValue *a, MalValue *values) {
    NodeFsReadArguments arguments = {
        .buffer = a[0], .offset = a[1], .length = a[2], .position = a[3],
        .options = mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, &arguments.buffer, NODE_FS_READ_ARGUMENT_COUNT);
    bool valid = true;
    if (!mal_value_is_typed_array_object(a[0]) && !mal_value_is_data_view_object(a[0])) {
        arguments.buffer = arguments.offset = arguments.length = arguments.position =
            mal_value_new_undefined();
        valid = (mal_value_is_undefined(a[0]) || node_fs_read_options_object(vm, a[0]))
            && (mal_value_is_nil(a[0]) || mal_vm_get_property(vm, a[0],
                mal_intrinsic_string_key(vm, "buffer"), &arguments.buffer))
            && node_fs_read_option_values(vm, a[0], &arguments)
            && (!mal_value_is_undefined(arguments.buffer)
                || node_fs_read_default_buffer(vm, &arguments.buffer))
            && node_fs_read_buffer_type(vm, arguments.buffer);
    }
    // An object in the offset's place is read(buffer, options), whichever form supplied it.
    if (valid && mal_value_is_object(arguments.offset) && !mal_value_is_null(arguments.offset)
        && !mal_value_is_callable(arguments.offset)) {
        arguments.options = arguments.offset;
        arguments.offset = arguments.length = arguments.position = mal_value_new_undefined();
        valid = node_fs_read_option_values(vm, arguments.options, &arguments);
    }
    NodeFsReadRange range;
    valid = valid
        && node_fs_read_range(vm, &arguments, true, NODE_FS_READ_LENGTH_NULLISH_DEFAULTS, &range);
    values[NODE_FS_JOB_VALUE_EXTRA] = arguments.buffer;
    mal_gc_unroot(&root);
    if (!valid) return false;
    job->offset = range.offset;
    job->length = range.length;
    job->has_position = range.has_position;
    job->position = range.position;
    return node_fs_read_destination(vm, job, values[NODE_FS_JOB_VALUE_EXTRA]);
}

enum {
    NODE_FS_HANDLE_PROMISE = NODE_FS_JOB_VALUE_COUNT,
    NODE_FS_HANDLE_RECEIVER,
    NODE_FS_HANDLE_VALUE_COUNT,
};

static bool node_fs_file_handle_settle_early(
    MalVm *vm, MalValue *values, NodeFsJobKind kind, MalValue buffer) {
    values[NODE_FS_JOB_VALUE_RESULT] = node_fs_file_handle_record(
        vm, kind, mal_value_from_i32(0), buffer);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    mal_promise_fulfill(vm, mal_value_to_promise_object(values[NODE_FS_HANDLE_PROMISE]),
        values[NODE_FS_JOB_VALUE_RESULT]);
    return true;
}

/* Validates the method's arguments and runs it on the blocking pool under a handle
 * reference, settling the rooted promise in `values`. Returns false with a pending
 * throw. */
static bool node_fs_file_handle_start(
    MalVm *vm, MalValue *values, MalValue callee, const MalValue *args, i32 argc) {
    MalValue receiver = values[NODE_FS_HANDLE_RECEIVER];
    MalNodeFsFileHandleObject *handle = node_fs_file_handle(receiver);
    NodeFsJobKind kind = node_fs_job_kind(callee);
    MalValue a[4];
    for (i32 i = 0; i < 4; i++) a[i] = argc > i ? args[i] : mal_value_new_undefined();
    if (kind == NODE_FS_JOB_WRITE) {
        MalValue write_args[] = {receiver, a[0], a[1]};
        return node_fs_queue_write(vm, values[NODE_FS_HANDLE_PROMISE], false, write_args, 3,
            (u32) mal_value_to_i32(mal_native_function_object_get_slot(
                mal_value_to_native_function_object(callee), 2)), mal_value_new_undefined());
    }
    if (kind == NODE_FS_JOB_WRITE_FD && mal_value_is_object(a[0])) {
        MalValue length;
        if (!mal_vm_get_property(vm, a[0], mal_intrinsic_string_key(vm, "byteLength"), &length)) {
            return false;
        }
        if (mal_ops_is_number(length) && mal_ops_number_as_f64(length) == 0) {
            return node_fs_file_handle_settle_early(vm, values, kind, a[0]);
        }
    }
    NodeFsJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    bool valid = true;
    if (kind == NODE_FS_JOB_READ) {
        *job = (NodeFsJob) {.kind = kind, .fd = handle->fd};
        valid = node_fs_file_handle_read_arguments(vm, job, a, values);
    } else if (kind == NODE_FS_JOB_FSYNC || kind == NODE_FS_JOB_FDATASYNC) {
        *job = (NodeFsJob) {.kind = kind, .fd = handle->fd};
    } else {
        MalValue forwarded[] = {mal_value_from_i32(handle->fd), a[0], a[1], a[2], a[3]};
        i32 count = 1 + (argc < 4 ? argc : 4);
        valid = node_fs_job_arguments(vm, job, callee, forwarded, count, values, true);
    }
    // An option getter can close the handle that promises.readFile got, which Node then
    // validates as a descriptor. A FileHandle method's own reference keeps it open.
    if (!valid || !node_fs_fd(vm, mal_value_from_i32(handle->fd), &job->fd)) {
        node_fs_job_free(job);
        return false;
    }
    // Empty reads and vector writes settle without I/O, as in Node.
    if ((kind == NODE_FS_JOB_READ && job->length == 0) || (kind == NODE_FS_JOB_WRITEV
            && mal_array_object_length(mal_value_to_array_object(a[0])) == 0)) {
        node_fs_job_free(job);
        return node_fs_file_handle_settle_early(vm, values, kind, values[NODE_FS_JOB_VALUE_EXTRA]);
    }
    if (!node_fs_start_abortable_job(vm, job, values[NODE_FS_HANDLE_PROMISE],
            NODE_FS_JOB_HANDLE, values[kind == NODE_FS_JOB_READ_FILE
                ? NODE_FS_JOB_VALUE_OPTIONS : NODE_FS_JOB_VALUE_EXTRA], receiver,
            values[NODE_FS_JOB_VALUE_SIGNAL])) return false;
    handle->refs++;
    return true;
}

static MalValue node_fs_file_handle_promise(MalVm *vm, MalValue *values, bool started) {
    if (!started) {
        values[NODE_FS_JOB_VALUE_RESULT] = vm->completion.value;
        node_fs_clear_completion(vm);
        mal_promise_reject(vm, mal_value_to_promise_object(values[NODE_FS_HANDLE_PROMISE]),
            values[NODE_FS_JOB_VALUE_RESULT]);
    }
    return values[NODE_FS_HANDLE_PROMISE];
}

static MalValue node_fs_file_handle_method(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) new_target;
    MalValue values[NODE_FS_HANDLE_VALUE_COUNT];
    for (usize i = 0; i < countof(values); i++) values[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    values[NODE_FS_HANDLE_PROMISE] = node_fs_new_promise(vm);
    values[NODE_FS_HANDLE_RECEIVER] = receiver;
    bool started = false;
    if (!node_fs_is_file_handle(receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "FileHandle method called on incompatible receiver");
    } else if (node_fs_file_handle(receiver)->fd < 0) {
        node_fs_file_handle_throw_closed(vm, node_fs_job_kind(callee));
    } else {
        // Like Node's fsCall, a reference taken before the arguments are read keeps the
        // descriptor open when one of their getters closes the handle.
        node_fs_file_handle(receiver)->refs++;
        started = node_fs_file_handle_start(vm, values, callee, args, argc);
        MalValue promise = node_fs_file_handle_promise(vm, values, started);
        node_fs_file_handle_unref(vm, receiver);
        mal_gc_unroot(&root);
        return promise;
    }
    MalValue promise = node_fs_file_handle_promise(vm, values, started);
    mal_gc_unroot(&root);
    return promise;
}

/* fs.promises.readFile reads a FileHandle from its offset like its readFile method,
 * but rejects a closed handle as an invalid descriptor. */
static MalValue node_fs_promises_read_file(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    if (argc == 0 || !node_fs_is_file_handle(args[0])) {
        return node_fs_job_promise(vm, receiver, args, argc, new_target, callee);
    }
    MalValue values[NODE_FS_HANDLE_VALUE_COUNT];
    for (usize i = 0; i < countof(values); i++) values[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    values[NODE_FS_HANDLE_PROMISE] = node_fs_new_promise(vm);
    values[NODE_FS_HANDLE_RECEIVER] = args[0];
    bool started = false;
    if (node_fs_file_handle(args[0])->fd < 0) {
        int fd;
        (void) node_fs_fd(vm, mal_value_from_i32(-1), &fd);
    } else {
        started = node_fs_file_handle_start(vm, values, callee, args + 1, argc - 1);
    }
    MalValue promise = node_fs_file_handle_promise(vm, values, started);
    mal_gc_unroot(&root);
    return promise;
}

/*
 * writeFile and appendFile of an iterable: Node's `for await` over the chunks, which asks
 * for one once the one before is written. The state is the function that takes the result
 * of the step under way; its counterpart for a rejection names it.
 */
typedef enum NodeFsChunksSlot {
    NODE_FS_CHUNKS_PROMISE,
    NODE_FS_CHUNKS_HANDLE,
    // The iterable until the handle is there.
    NODE_FS_CHUNKS_ITERATOR,
    NODE_FS_CHUNKS_NEXT,
    NODE_FS_CHUNKS_ENCODING,
    NODE_FS_CHUNKS_SIGNAL,
    NODE_FS_CHUNKS_ERROR,
    NODE_FS_CHUNKS_STEP,
    NODE_FS_CHUNKS_FLAGS,
    NODE_FS_CHUNKS_REJECTED,
    NODE_FS_CHUNKS_SLOT_COUNT,
} NodeFsChunksSlot;

typedef enum NodeFsChunksStep {
    NODE_FS_CHUNKS_OPEN,
    NODE_FS_CHUNKS_READ,
    NODE_FS_CHUNKS_WRITE,
    NODE_FS_CHUNKS_RETURN,
    NODE_FS_CHUNKS_SYNC,
    NODE_FS_CHUNKS_CLOSE,
} NodeFsChunksStep;

enum {
    // The handle was opened for this write, which closes it.
    NODE_FS_CHUNKS_OWNED = 1 << 0,
    NODE_FS_CHUNKS_FLUSH = 1 << 1,
    NODE_FS_CHUNKS_FAILED = 1 << 2,
};

static bool node_fs_is_custom_iterable(MalVm *vm, MalValue data) {
    if (mal_value_is_nil(data) || mal_value_is_string(data) || mal_value_is_typed_array_object(data)
        || mal_value_is_data_view_object(data)) return false;
    MalValue method;
    static const MalIntrinsic symbols[] = {MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR, MAL_INTRINSIC_SYMBOL_ITERATOR};
    for (usize i = 0; i < countof(symbols); i++) {
        if (!mal_vm_get_property(vm, data, mal_intrinsic_symbol_key(vm, symbols[i]), &method)) return false;
        if (mal_value_is_callable(method)) return true;
    }
    return false;
}

static MalValue node_fs_chunks_get(MalNativeFunctionObject *state, NodeFsChunksSlot slot) {
    return mal_native_function_object_get_slot(state, slot);
}

static bool node_fs_chunks_has(MalNativeFunctionObject *state, i32 flag) {
    return (mal_value_to_i32(node_fs_chunks_get(state, NODE_FS_CHUNKS_FLAGS)) & flag) != 0;
}

/* Takes the pending throw as the write's result, unless it already failed. */
static void node_fs_chunks_fail(MalVm *vm, MalNativeFunctionObject *state) {
    if (!node_fs_chunks_has(state, NODE_FS_CHUNKS_FAILED)) {
        mal_native_function_object_set_slot(state, NODE_FS_CHUNKS_ERROR, vm->completion.value);
        mal_native_function_object_set_slot(state, NODE_FS_CHUNKS_FLAGS, mal_value_from_i32(
            mal_value_to_i32(node_fs_chunks_get(state, NODE_FS_CHUNKS_FLAGS)) | NODE_FS_CHUNKS_FAILED));
    }
    node_fs_clear_completion(vm);
}

/* Continues with `step` once `value` settles. */
static bool node_fs_chunks_await(
    MalVm *vm, MalNativeFunctionObject *state, NodeFsChunksStep step, MalValue value) {
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    mal_native_function_object_set_slot(state, NODE_FS_CHUNKS_STEP, mal_value_from_i32((i32) step));
    bool resolved = mal_promise_resolve_value(vm, value, &value);
    if (resolved) {
        mal_promise_perform_then(vm, value, mal_value_from_native_function_object(state),
            node_fs_chunks_get(state, NODE_FS_CHUNKS_REJECTED), mal_value_new_undefined(),
            mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
    return resolved;
}

/* Runs `job`, which this takes over, on the handle's descriptor and continues with `step`. */
static bool node_fs_chunks_start_job(MalVm *vm, MalNativeFunctionObject *state, NodeFsChunksStep step,
    NodeFsJob *job, MalValue signal) {
    MalValue handle = node_fs_chunks_get(state, NODE_FS_CHUNKS_HANDLE);
    MalValue promise = node_fs_new_promise(vm);
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    job->fd = node_fs_file_handle(handle)->fd;
    bool started = node_fs_start_abortable_job(
        vm, job, promise, NODE_FS_JOB_HANDLE, mal_value_new_undefined(), handle, signal);
    if (started) {
        node_fs_file_handle(handle)->refs++;
        started = node_fs_chunks_await(vm, state, step, promise);
    }
    mal_gc_unroot(&root);
    return started;
}

static bool node_fs_chunks_next(MalVm *vm, MalNativeFunctionObject *state) {
    MalCompletion result = mal_vm_call_value(vm, node_fs_chunks_get(state, NODE_FS_CHUNKS_NEXT),
        node_fs_chunks_get(state, NODE_FS_CHUNKS_ITERATOR), nullptr, 0);
    return result.kind != MAL_COMPLETION_THROW
        && node_fs_chunks_await(vm, state, NODE_FS_CHUNKS_READ, result.value);
}

/* Takes a reference on the handle, which holds its descriptor over all of the chunks. */
static bool node_fs_chunks_begin(MalVm *vm, MalNativeFunctionObject *state, MalValue handle) {
    mal_native_function_object_set_slot(state, NODE_FS_CHUNKS_HANDLE, handle);
    node_fs_file_handle(handle)->refs++;
    MalIteratorRecord record = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, &record.iterator, 2);
    MalValue signal = node_fs_chunks_get(state, NODE_FS_CHUNKS_SIGNAL);
    bool open = node_fs_check_aborted(vm, &signal)
        && mal_vm_get_async_iterator(vm, node_fs_chunks_get(state, NODE_FS_CHUNKS_ITERATOR), &record);
    if (open) {
        mal_native_function_object_set_slot(state, NODE_FS_CHUNKS_ITERATOR, record.iterator);
        mal_native_function_object_set_slot(state, NODE_FS_CHUNKS_NEXT, record.next_method);
    }
    mal_gc_unroot(&root);
    return open && node_fs_chunks_next(vm, state);
}

static bool node_fs_chunks_write(MalVm *vm, MalNativeFunctionObject *state, MalValue chunk) {
    MalValue signal = node_fs_chunks_get(state, NODE_FS_CHUNKS_SIGNAL);
    if (!node_fs_check_aborted(vm, &signal)) return false;
    MalRootSpan root;
    mal_gc_root(&root, &chunk, 1);
    if (!mal_value_is_string(chunk) && !mal_value_is_typed_array_object(chunk)
        && !mal_value_is_data_view_object(chunk)) {
        chunk = mal_node_buffer_from_value(vm, chunk, node_fs_chunks_get(state, NODE_FS_CHUNKS_ENCODING));
    }
    NodeFsJob *job = nullptr;
    bool valid = vm->completion.kind != MAL_COMPLETION_THROW;
    if (valid) {
        job = calloc(1, sizeof(*job));
        valid = job != nullptr;
        if (!valid) mal_vm_throw_allocation_error(vm);
    }
    if (valid) {
        job->kind = NODE_FS_JOB_WRITE;
        const byte *bytes;
        valid = node_fs_write_bytes(vm, chunk, node_fs_chunks_get(state, NODE_FS_CHUNKS_ENCODING),
                &bytes, &job->length, &job->bytes)
            && (job->bytes != nullptr || node_fs_write_source(vm, job, chunk, 0));
    }
    if (valid && job->length > 0) {
        valid = node_fs_chunks_start_job(vm, state, NODE_FS_CHUNKS_WRITE, job, signal);
    } else {
        if (job != nullptr) node_fs_job_free(job);
        valid = valid && node_fs_chunks_await(vm, state, NODE_FS_CHUNKS_WRITE, mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
    return valid;
}

/* The loop's exit by an error other than the iterator's own, which its return() doesn't change. */
static bool node_fs_chunks_return(MalVm *vm, MalNativeFunctionObject *state) {
    node_fs_chunks_fail(vm, state);
    MalValue iterator = node_fs_chunks_get(state, NODE_FS_CHUNKS_ITERATOR);
    MalValue method;
    bool waiting = false;
    if (mal_vm_get_property(vm, iterator, mal_intrinsic_string_key(vm, "return"), &method)
        && !mal_value_is_nil(method)) {
        MalCompletion result = mal_vm_call_value(vm, method, iterator, nullptr, 0);
        waiting = result.kind != MAL_COMPLETION_THROW
            && node_fs_chunks_await(vm, state, NODE_FS_CHUNKS_RETURN, result.value);
    }
    if (!waiting) node_fs_clear_completion(vm);
    return waiting;
}

static void node_fs_chunks_settle(MalVm *vm, MalNativeFunctionObject *state) {
    MalPromiseObject *promise = mal_value_to_promise_object(node_fs_chunks_get(state, NODE_FS_CHUNKS_PROMISE));
    if (node_fs_chunks_has(state, NODE_FS_CHUNKS_FAILED))
        mal_promise_reject(vm, promise, node_fs_chunks_get(state, NODE_FS_CHUNKS_ERROR));
    else mal_promise_fulfill(vm, promise, mal_value_new_undefined());
}

/* Lets go of the handle and closes one that was opened here. */
static void node_fs_chunks_finish(MalVm *vm, MalNativeFunctionObject *state) {
    MalValue handle = node_fs_chunks_get(state, NODE_FS_CHUNKS_HANDLE);
    node_fs_file_handle_unref(vm, handle);
    if (node_fs_chunks_has(state, NODE_FS_CHUNKS_OWNED)) {
        MalCompletion closed = node_fs_call_method(vm, handle, "close", nullptr, 0);
        if (closed.kind != MAL_COMPLETION_THROW
            && node_fs_chunks_await(vm, state, NODE_FS_CHUNKS_CLOSE, closed.value)) return;
        node_fs_chunks_fail(vm, state);
    }
    node_fs_chunks_settle(vm, state);
}

/* `state` and `value` are rooted. */
static void node_fs_chunks_resume(
    MalVm *vm, MalNativeFunctionObject *state, bool rejected, MalValue value) {
    NodeFsChunksStep step = (NodeFsChunksStep) mal_value_to_i32(node_fs_chunks_get(state, NODE_FS_CHUNKS_STEP));
    if (rejected && step != NODE_FS_CHUNKS_RETURN)
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = value};
    switch (step) {
        case NODE_FS_CHUNKS_OPEN:
            if (rejected) {
                node_fs_chunks_fail(vm, state);
                node_fs_chunks_settle(vm, state);
                return;
            }
            if (node_fs_chunks_begin(vm, state, value)) return;
            break;
        case NODE_FS_CHUNKS_READ: {
            if (rejected) break;
            if (!mal_value_is_object(value)) {
                mal_error_throw_type_words(vm, "Iterator result %1 is not an object", value, value);
                break;
            }
            MalValue field;
            if (!mal_vm_get_property(vm, value, mal_intrinsic_string_key(vm, "done"), &field)) break;
            if (mal_value_is_truthy(field)) {
                if (!node_fs_chunks_has(state, NODE_FS_CHUNKS_FLUSH)) break;
                NodeFsJob *job = calloc(1, sizeof(*job));
                if (job == nullptr) {
                    mal_vm_throw_allocation_error(vm);
                    break;
                }
                job->kind = NODE_FS_JOB_FSYNC;
                if (node_fs_chunks_start_job(vm, state, NODE_FS_CHUNKS_SYNC, job, mal_value_new_undefined())) return;
                break;
            }
            if (!mal_vm_get_property(vm, value, mal_intrinsic_string_key(vm, "value"), &field)) break;
            if (node_fs_chunks_write(vm, state, field) || node_fs_chunks_return(vm, state)) return;
            break;
        }
        case NODE_FS_CHUNKS_WRITE:
            if (rejected ? node_fs_chunks_return(vm, state) : node_fs_chunks_next(vm, state)) return;
            break;
        case NODE_FS_CHUNKS_RETURN:
        case NODE_FS_CHUNKS_SYNC:
            break;
        case NODE_FS_CHUNKS_CLOSE:
            if (rejected) node_fs_chunks_fail(vm, state);
            node_fs_chunks_settle(vm, state);
            return;
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) node_fs_chunks_fail(vm, state);
    node_fs_chunks_finish(vm, state);
}

static MalValue node_fs_chunks_settled(MalVm *vm, MalValue state, bool rejected, const MalValue *args, i32 argc) {
    MalValue roots[] = {state, argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    node_fs_chunks_resume(vm, mal_value_to_native_function_object(roots[0]), rejected, roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_chunks_fulfilled(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    return node_fs_chunks_settled(vm, callee, false, args, argc);
}

static MalValue node_fs_chunks_rejected(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    return node_fs_chunks_settled(vm, mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0), true, args, argc);
}

/* Starts the write, which settles `completion`. Takes over `job`, whose fields say how to
 * open a path; `handle` is undefined for one. Returns false with a pending throw. */
static bool node_fs_write_chunks(MalVm *vm, NodeFsJob *job, MalValue completion, MalValue data,
    MalValue handle, MalValue handle_prototype, MalValue encoding, MalValue signal) {
    bool owned = mal_value_is_undefined(handle);
    MalValue slots[NODE_FS_CHUNKS_SLOT_COUNT];
    for (usize i = 0; i < countof(slots); i++) slots[i] = mal_value_new_undefined();
    slots[NODE_FS_CHUNKS_PROMISE] = completion;
    slots[NODE_FS_CHUNKS_ITERATOR] = data;
    slots[NODE_FS_CHUNKS_ENCODING] = encoding;
    slots[NODE_FS_CHUNKS_SIGNAL] = signal;
    slots[NODE_FS_CHUNKS_FLAGS] = mal_value_from_i32(
        owned ? NODE_FS_CHUNKS_OWNED | (job->flush ? NODE_FS_CHUNKS_FLUSH : 0) : 0);
    enum { STATE, OPENED };
    MalValue roots[] = {node_fs_slot_function(vm, "", 1, node_fs_chunks_fulfilled, slots, countof(slots)),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *state = mal_value_to_native_function_object(roots[STATE]);
    mal_native_function_object_set_slot(state, NODE_FS_CHUNKS_REJECTED,
        node_fs_slot_function(vm, "", 1, node_fs_chunks_rejected, roots, 1));
    bool started = true;
    if (owned) {
        job->kind = NODE_FS_JOB_OPEN;
        roots[OPENED] = node_fs_new_promise(vm);
        started = node_fs_start_job(vm, job, roots[OPENED], 0, mal_value_new_undefined(), handle_prototype)
            && node_fs_chunks_await(vm, state, NODE_FS_CHUNKS_OPEN, roots[OPENED]);
    } else {
        node_fs_job_free(job);
        int fd;
        // Node validates a closed handle's -1 like any other descriptor.
        started = node_fs_fd(vm, mal_value_from_i32(node_fs_file_handle(handle)->fd), &fd);
        if (started && !node_fs_chunks_begin(vm, state, handle)) {
            node_fs_chunks_fail(vm, state);
            node_fs_chunks_finish(vm, state);
        }
    }
    mal_gc_unroot(&root);
    return started;
}

static MalValue node_fs_promises_write_file(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) new_target;
    MalValue promise = node_fs_new_promise(vm);
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    u32 flags = (u32) mal_value_to_i32(mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 2));
    MalValue handle_prototype = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1);
    if (!node_fs_queue_write(vm, promise, false, args, argc < 3 ? argc : 3, flags, handle_prototype)) {
        MalValue error = vm->completion.value;
        node_fs_clear_completion(vm);
        mal_promise_reject(vm, mal_value_to_promise_object(promise), error);
    }
    mal_gc_unroot(&root);
    return promise;
}

static MalValue node_fs_file_handle_async_dispose(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    enum { PROMISE, RESULT, CONSTRUCTOR, CLOSED, AWAITED };
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_promise_new_direct_capability(vm, &roots[PROMISE], &roots[RESULT], &roots[CONSTRUCTOR]);
    MalCompletion closed = node_fs_call_method(vm, receiver, "close", nullptr, 0);
    roots[CLOSED] = closed.value;
    if (closed.kind != MAL_COMPLETION_THROW
        && mal_promise_resolve_value(vm, roots[CLOSED], &roots[AWAITED])) {
        mal_promise_perform_async_dispose(vm, roots[AWAITED], roots[RESULT], roots[CONSTRUCTOR]);
    } else {
        roots[CLOSED] = vm->completion.value;
        node_fs_clear_completion(vm);
        mal_promise_settle_direct(vm, roots[PROMISE], roots[CONSTRUCTOR], true, roots[CLOSED]);
    }
    MalValue promise = roots[PROMISE];
    mal_gc_unroot(&root);
    return promise;
}

static MalValue node_fs_file_handle_fd_getter(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    if (!node_fs_is_file_handle(self)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "FileHandle fd getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return mal_value_from_i32(node_fs_file_handle(self)->fd);
}

/*
 * FileHandle.readableWebStream() is a byte stream of 16 KiB chunks, like Node's. Node
 * reads one chunk per pull; here a worker reads a batch of chunks per round trip, from
 * one chunk up to a megabyte, and the next batch reads ahead while the reader drains
 * this one. The `pull` function's slots hold the stream state; a pull stays pending
 * until a batch delivers.
 */
#define NODE_FS_WEB_STREAM_CHUNK 16384
#define NODE_FS_WEB_STREAM_BATCH 64

enum {
    NODE_FS_WEB_STREAM_HANDLE,
    NODE_FS_WEB_STREAM_CONTROLLER,
    NODE_FS_WEB_STREAM_STREAM,
    NODE_FS_WEB_STREAM_FLAGS,
    NODE_FS_WEB_STREAM_NEXT_BATCH,
    NODE_FS_WEB_STREAM_SLOT_COUNT,
};

enum {
    NODE_FS_WEB_STREAM_READING = 1 << 0,
    NODE_FS_WEB_STREAM_PULLING = 1 << 1,
    // The stream's handle reference is gone: it ended, failed or was cancelled.
    NODE_FS_WEB_STREAM_DONE = 1 << 2,
    NODE_FS_WEB_STREAM_AUTO_CLOSE = 1 << 3,
};

typedef struct NodeFsWebStreamRead {
    int fd;
    int error;
    u32 count;
    usize total;
    byte *chunks[NODE_FS_WEB_STREAM_BATCH];
} NodeFsWebStreamRead;

static MalValue node_fs_web_stream_slot(MalValue state, i32 index) {
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(state), index);
}

static u32 node_fs_web_stream_flags(MalValue state) {
    return (u32) mal_value_to_i32(node_fs_web_stream_slot(state, NODE_FS_WEB_STREAM_FLAGS));
}

static void node_fs_web_stream_set_flags(MalValue state, u32 flags) {
    mal_native_function_object_set_slot(mal_value_to_native_function_object(state),
        NODE_FS_WEB_STREAM_FLAGS, mal_value_from_i32((i32) flags));
}

static void node_fs_web_stream_read_run(void *data) {
    NodeFsWebStreamRead *read = data;
    MalPosixIoVec vectors[NODE_FS_WEB_STREAM_BATCH];
    for (u32 i = 0; i < read->count; i++) {
        read->chunks[i] = malloc(NODE_FS_WEB_STREAM_CHUNK);
        if (read->chunks[i] == nullptr) {
            read->error = ENOMEM;
            return;
        }
        vectors[i] = (MalPosixIoVec) {.data = read->chunks[i], .length = NODE_FS_WEB_STREAM_CHUNK};
    }
    read->error = mal_posix_fs_readv_fd(read->fd, vectors, read->count, false, 0, &read->total);
}

static void node_fs_web_stream_read_free(void *data) {
    NodeFsWebStreamRead *read = data;
    for (u32 i = 0; i < read->count; i++) free(read->chunks[i]);
    free(read);
}

/* Node's ondone: drop the stream's handle reference, closing the handle for autoClose.
 * Returns the close promise, if any. */
static MalValue node_fs_web_stream_finish(MalVm *vm, MalValue state) {
    u32 flags = node_fs_web_stream_flags(state);
    if ((flags & NODE_FS_WEB_STREAM_DONE) != 0) return mal_value_new_undefined();
    node_fs_web_stream_set_flags(state, flags | NODE_FS_WEB_STREAM_DONE);
    MalValue handle = node_fs_web_stream_slot(state, NODE_FS_WEB_STREAM_HANDLE);
    MalRootSpan root;
    mal_gc_root(&root, &handle, 1);
    node_fs_file_handle_unref(vm, handle);
    MalValue result = mal_value_new_undefined();
    if ((flags & NODE_FS_WEB_STREAM_AUTO_CLOSE) != 0) {
        MalCompletion closed = node_fs_call_method(vm, handle, "close", nullptr, 0);
        if (closed.kind == MAL_COMPLETION_NORMAL) result = closed.value;
    }
    mal_gc_unroot(&root);
    return result;
}

static void node_fs_web_stream_settle(
    MalVm *vm, void *data, bool cancelled, u32 tag, MalValue values[MAL_BLOCKING_JOB_VALUES]);

/* Reads the next batch under its own handle reference. Returns false with a pending
 * throw. */
static bool node_fs_web_stream_read(MalVm *vm, MalValue state) {
    MalNodeFsFileHandleObject *handle =
        node_fs_file_handle(node_fs_web_stream_slot(state, NODE_FS_WEB_STREAM_HANDLE));
    if (handle->fd < 0) {
        node_fs_file_handle_throw_closed(vm, NODE_FS_JOB_READ);
        return false;
    }
    NodeFsWebStreamRead *read = calloc(1, sizeof(*read));
    if (read == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    read->fd = handle->fd;
    read->count = (u32) mal_value_to_i32(node_fs_web_stream_slot(state, NODE_FS_WEB_STREAM_NEXT_BATCH));
    MalBlockingJob job = {
        .run = node_fs_web_stream_read_run,
        .destroy = node_fs_web_stream_read_free,
        .settle = node_fs_web_stream_settle,
        .data = read,
        .footprint = sizeof(*read) + (usize) read->count * NODE_FS_WEB_STREAM_CHUNK,
        .values = {state},
    };
    MalBlockingWorkReservation reservation = {0};
    MalBlockingJobStart started = mal_blocking_job_start(vm, &job, &reservation);
    if (started != MAL_BLOCKING_JOB_STARTED) {
        free(read);
        mal_blocking_work_reservation_release(&reservation);
        if (started == MAL_BLOCKING_JOB_NO_MEMORY) mal_vm_throw_allocation_error(vm);
        else node_fs_throw_errno(vm, EAGAIN, "read", nullptr);
        return false;
    }
    handle->refs++;
    node_fs_web_stream_set_flags(state, node_fs_web_stream_flags(state) | NODE_FS_WEB_STREAM_READING);
    return true;
}

static MalValue node_fs_web_stream_chunk(MalVm *vm, byte *bytes, usize length) {
    MalArrayBufferObject *buffer = mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        bytes, NODE_FS_WEB_STREAM_CHUNK, false);
    if (buffer == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalValue value = mal_value_from_array_buffer_object(buffer);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    MalTypedArrayObject *view = mal_typed_array_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        buffer, MAL_TA_UINT8, 0, (u32) length, false);
    mal_gc_unroot(&root);
    if (view == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_typed_array_object(view);
}

/* Hands a batch to the controller: its chunks, or the end of the file, or the error.
 * Returns false once the stream has finished. */
static bool node_fs_web_stream_deliver(MalVm *vm, MalValue *roots, NodeFsWebStreamRead *read) {
    enum { STATE, CONTROLLER, VALUE };
    if (read->error != 0) {
        roots[VALUE] = node_fs_errno_value(vm, read->error, "read", nullptr);
        (void) node_fs_call_method(vm, roots[CONTROLLER], "error", &roots[VALUE], 1);
        node_fs_clear_completion(vm);
        // Unlike Node, whose failed pull keeps the reference, a failed stream lets close finish.
        (void) node_fs_web_stream_finish(vm, roots[STATE]);
        node_fs_clear_completion(vm);
        return false;
    }
    if (read->total == 0) {
        (void) node_fs_call_method(vm, roots[CONTROLLER], "close", nullptr, 0);
        node_fs_clear_completion(vm);
        // A BYOB read waiting at the end completes with an empty view.
        if (mal_vm_get_property(vm, roots[CONTROLLER], mal_intrinsic_string_key(vm, "byobRequest"),
                &roots[VALUE]) && mal_value_is_object(roots[VALUE])) {
            MalValue zero = mal_value_from_i32(0);
            (void) node_fs_call_method(vm, roots[VALUE], "respond", &zero, 1);
        }
        node_fs_clear_completion(vm);
        roots[VALUE] = node_fs_web_stream_finish(vm, roots[STATE]);
        if (mal_value_is_promise_object(roots[VALUE])) {
            mal_promise_mark_handled(vm, mal_value_to_promise_object(roots[VALUE]));
        }
        node_fs_clear_completion(vm);
        return false;
    }
    usize remaining = read->total;
    for (u32 i = 0; i < read->count && remaining > 0; i++) {
        usize length = remaining < NODE_FS_WEB_STREAM_CHUNK ? remaining : NODE_FS_WEB_STREAM_CHUNK;
        remaining -= length;
        roots[VALUE] = node_fs_web_stream_chunk(vm, read->chunks[i], length);
        read->chunks[i] = nullptr;
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            (void) node_fs_call_method(vm, roots[CONTROLLER], "enqueue", &roots[VALUE], 1);
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            roots[VALUE] = vm->completion.value;
            node_fs_clear_completion(vm);
            (void) node_fs_call_method(vm, roots[CONTROLLER], "error", &roots[VALUE], 1);
            node_fs_clear_completion(vm);
            (void) node_fs_web_stream_finish(vm, roots[STATE]);
            node_fs_clear_completion(vm);
            return false;
        }
    }
    i32 next = mal_value_to_i32(node_fs_web_stream_slot(roots[STATE], NODE_FS_WEB_STREAM_NEXT_BATCH));
    if (next < NODE_FS_WEB_STREAM_BATCH) {
        mal_native_function_object_set_slot(mal_value_to_native_function_object(roots[STATE]),
            NODE_FS_WEB_STREAM_NEXT_BATCH, mal_value_from_i32(next * 2));
    }
    return true;
}

static void node_fs_web_stream_settle(
    MalVm *vm, void *data, bool cancelled, u32 tag, MalValue values[MAL_BLOCKING_JOB_VALUES]) {
    (void) tag;
    enum { STATE, CONTROLLER, VALUE };
    MalValue roots[] = {values[0], node_fs_web_stream_slot(values[0], NODE_FS_WEB_STREAM_CONTROLLER),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    u32 flags = node_fs_web_stream_flags(roots[STATE]) & ~NODE_FS_WEB_STREAM_READING;
    node_fs_web_stream_set_flags(roots[STATE], flags);
    // As in Node's fsCall, the read's reference goes before the stream sees its result.
    node_fs_file_handle_unref(vm, node_fs_web_stream_slot(roots[STATE], NODE_FS_WEB_STREAM_HANDLE));
    bool open = !cancelled && data != nullptr && (flags & NODE_FS_WEB_STREAM_DONE) == 0
        && node_fs_web_stream_deliver(vm, roots, data);
    if (open) {
        // Read ahead while less than a full batch is queued.
        MalReadableStreamObject *controller = mal_value_to_readable_stream_object(roots[CONTROLLER]);
        if (controller->as.controller.queue_total_size
                < NODE_FS_WEB_STREAM_BATCH * NODE_FS_WEB_STREAM_CHUNK
            && !node_fs_web_stream_read(vm, roots[STATE])) {
            node_fs_clear_completion(vm);
        }
    }
    flags = node_fs_web_stream_flags(roots[STATE]);
    if ((flags & NODE_FS_WEB_STREAM_PULLING) != 0) {
        node_fs_web_stream_set_flags(roots[STATE], flags & ~NODE_FS_WEB_STREAM_PULLING);
        mal_readable_stream_default_controller_pull_completed(vm, roots[CONTROLLER]);
    }
    mal_gc_unroot(&root);
}

static MalValue node_fs_web_stream_pull(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) new_target;
    MalNativeFunctionObject *state = mal_value_to_native_function_object(callee);
    if (mal_value_is_undefined(mal_native_function_object_get_slot(state, NODE_FS_WEB_STREAM_CONTROLLER))) {
        mal_native_function_object_set_slot(state, NODE_FS_WEB_STREAM_CONTROLLER,
            argc > 0 ? args[0] : mal_value_new_undefined());
    }
    u32 flags = node_fs_web_stream_flags(callee);
    node_fs_web_stream_set_flags(callee, flags | NODE_FS_WEB_STREAM_PULLING);
    if ((flags & NODE_FS_WEB_STREAM_READING) == 0 && !node_fs_web_stream_read(vm, callee)) {
        node_fs_web_stream_set_flags(callee, flags);
        // The thrown error rejects the pull, which errors the stream.
        MalCompletion failure = vm->completion;
        MalRootSpan root;
        mal_gc_root(&root, &failure.value, 1);
        node_fs_clear_completion(vm);
        (void) node_fs_web_stream_finish(vm, callee);
        vm->completion = failure;
        mal_gc_unroot(&root);
    }
    return mal_value_new_undefined();
}

static MalValue node_fs_web_stream_cancel(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    return node_fs_web_stream_finish(vm, mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0));
}

/* The handle's 'close' cancels the stream, as Node's readableStreamCancel does. */
static MalValue node_fs_web_stream_on_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue roots[] = {node_fs_web_stream_slot(mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0), NODE_FS_WEB_STREAM_STREAM),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_to_readable_stream_object(roots[0])->as.stream.reader;
    bool borrowed = mal_value_is_undefined(roots[1]);
    if (borrowed) roots[1] = mal_readable_stream_acquire_default_reader(vm, roots[0]);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[2] = mal_readable_stream_default_reader_cancel(vm, roots[1], mal_value_new_undefined());
        if (mal_value_is_promise_object(roots[2])) {
            mal_promise_mark_handled(vm, mal_value_to_promise_object(roots[2]));
        }
        if (borrowed) mal_readable_stream_default_reader_release(vm, roots[1]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static void node_fs_throw_invalid_state(MalVm *vm, const char *message) {
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_INVALID_STATE");
}

static MalValue node_fs_file_handle_readable_web_stream(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) new_target; (void) callee;
    if (!node_fs_is_file_handle(receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "FileHandle method called on incompatible receiver");
        return mal_value_new_undefined();
    }
    MalNodeFsFileHandleObject *handle = node_fs_file_handle(receiver);
    if (handle->fd < 0) {
        node_fs_throw_invalid_state(vm, "Invalid state: The FileHandle is closed");
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(handle->close_promise)) {
        node_fs_throw_invalid_state(vm, "Invalid state: The FileHandle is closing");
        return mal_value_new_undefined();
    }
    if (handle->locked) {
        node_fs_throw_invalid_state(vm, "Invalid state: The FileHandle is locked");
        return mal_value_new_undefined();
    }
    // Node locks the handle before it validates the options.
    handle->locked = true;
    enum { RECEIVER, OPTIONS, TYPE, AUTO_CLOSE, STATE, SOURCE, VALUE, STREAM, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    roots[RECEIVER] = receiver;
    roots[OPTIONS] = argc > 0 ? args[0] : mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (!mal_value_is_undefined(roots[OPTIONS])) {
        if (!mal_value_is_object(roots[OPTIONS]) || mal_value_is_null(roots[OPTIONS])) {
            mal_node_throw_invalid_arg_type(vm, "options", "of type object", roots[OPTIONS]);
            goto done;
        }
        if (!mal_vm_get_property(vm, roots[OPTIONS], mal_intrinsic_string_key(vm, "type"),
                &roots[TYPE])
            || !mal_vm_get_property(vm, roots[OPTIONS], mal_intrinsic_string_key(vm, "autoClose"),
                &roots[AUTO_CLOSE])) goto done;
    }
    if (!mal_value_is_undefined(roots[AUTO_CLOSE]) && !mal_value_is_boolean(roots[AUTO_CLOSE])) {
        mal_node_throw_invalid_arg_type(vm, "options.autoClose", "of type boolean",
            roots[AUTO_CLOSE]);
        goto done;
    }
    if (!mal_value_is_undefined(roots[TYPE]) && !(mal_value_is_string(roots[TYPE])
            && mal_string_equals_ascii(mal_value_to_string(roots[TYPE]), "bytes"))) {
        mal_node_queue_warning(vm, node_fs_string_from_cstr(vm,
            "A non-\"bytes\" options.type has no effect. A byte-oriented steam is always created."),
            node_fs_string_from_cstr(vm, "ExperimentalWarning"));
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    MalObject *streams = mal_web_streams_ensure(vm);
    if (streams == nullptr) goto done;

    MalValue state_slots[NODE_FS_WEB_STREAM_SLOT_COUNT] = {
        [NODE_FS_WEB_STREAM_HANDLE] = roots[RECEIVER],
        [NODE_FS_WEB_STREAM_CONTROLLER] = mal_value_new_undefined(),
        [NODE_FS_WEB_STREAM_STREAM] = mal_value_new_undefined(),
        [NODE_FS_WEB_STREAM_FLAGS] = mal_value_from_i32(mal_value_is_truthy(roots[AUTO_CLOSE])
            ? NODE_FS_WEB_STREAM_AUTO_CLOSE : 0),
        [NODE_FS_WEB_STREAM_NEXT_BATCH] = mal_value_from_i32(1),
    };
    roots[STATE] = node_fs_slot_function(vm, "pull", 1, node_fs_web_stream_pull, state_slots,
        countof(state_slots));
    roots[SOURCE] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *source = mal_value_to_object(roots[SOURCE]);
    node_fs_define_str(vm, source, "type", "bytes");
    mal_intrinsic_define_data(vm, source, "pull", roots[STATE], NODE_FS_VISIBLE);
    roots[VALUE] = node_fs_slot_function(vm, "cancel", 1, node_fs_web_stream_cancel, &roots[STATE], 1);
    mal_intrinsic_define_data(vm, source, "cancel", roots[VALUE], NODE_FS_VISIBLE);
    MalCompletion constructed = mal_vm_construct_value(
        vm, mal_web_group_export(vm, streams, "ReadableStream"), &roots[SOURCE], 1);
    if (constructed.kind == MAL_COMPLETION_THROW) goto done;
    roots[STREAM] = constructed.value;
    mal_native_function_object_set_slot(mal_value_to_native_function_object(roots[STATE]),
        NODE_FS_WEB_STREAM_STREAM, roots[STREAM]);
    // Pulls complete when their batch arrives, not when pull() returns.
    mal_value_to_readable_stream_object(mal_value_to_readable_stream_object(roots[STREAM])
        ->as.stream.controller)->as.controller.source_completes_pulls = true;
    handle->refs++;
    roots[VALUE] = node_fs_slot_function(vm, "", 0, node_fs_web_stream_on_close, &roots[STATE], 1);
    MalValue listener_args[] = {node_fs_string_from_cstr(vm, "close"), roots[VALUE]};
    MalRootSpan listener_root;
    mal_gc_root(&listener_root, listener_args, countof(listener_args));
    MalCompletion listened = node_fs_call_method(vm, roots[RECEIVER], "once", listener_args, 2);
    mal_gc_unroot(&listener_root);
    if (listened.kind != MAL_COMPLETION_THROW) result = roots[STREAM];
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_stats_constructor(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalPosixStat empty = {
        .atime_ms = NAN,
        .mtime_ms = NAN,
        .ctime_ms = NAN,
        .birthtime_ms = NAN,
    };
    MalValue result = node_fs_make_stats(vm, node_fs_slot_proto(vm, callee), &empty, false);
    if (!mal_value_is_object(result)) return result;
    static const char *undefined_fields[] = {
        "dev", "mode", "nlink", "uid", "gid", "rdev", "blksize", "ino", "size", "blocks",
    };
    for (usize i = 0; i < countof(undefined_fields); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(result),
            (const byte *) undefined_fields[i], mal_value_new_undefined(), NODE_FS_VISIBLE);
    }
    return result;
}

static bool node_fs_stream_offset(
    MalVm *vm, MalValue options, const char *name, MalValue *out) {
    *out = mal_value_new_undefined();
    if (!mal_value_is_object(options)) return true;
    MalValue value;
    if (!mal_vm_get_property(
            vm, options, mal_intrinsic_string_key(vm, (const byte *) name), &value)) {
        return false;
    }
    if (mal_value_is_undefined(value)) return true;
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return false;
    if (!isfinite(number) || floor(number) != number || number < 0
        || number > 9007199254740991.0 || number > (f64) SIZE_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            (const byte *) "createReadStream offsets must be non-negative integers");
        return false;
    }
    *out = mal_value_from_f64(number);
    return true;
}

/* These stream state helpers take names with static storage, such as literals. */
static bool node_fs_truthy_property(MalVm *vm, MalValue object, const char *name) {
    MalValue value;
    return mal_vm_get_property(
               vm, object, mal_intrinsic_static_string_key(vm, (const byte *) name), &value)
        && mal_value_is_truthy(value);
}

static MalValue node_fs_stream_get(MalVm *vm, MalValue state, const char *name) {
    MalValue value = mal_value_new_undefined();
    mal_vm_get_property(vm, state, mal_intrinsic_static_string_key(vm, (const byte *) name), &value);
    return value;
}

static void node_fs_stream_set(MalVm *vm, MalValue state, const char *name, MalValue value) {
    mal_object_set(mal_value_to_object(state),
        mal_intrinsic_static_string_key(vm, (const byte *) name), value);
}

static MalValue node_fs_slot_function(MalVm *vm, const char *name, i32 arity,
    MalNativeFunctionCallback callback, const MalValue *slots, usize count) {
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, name), arity, callback, slots, (i32) count));
}

static bool node_fs_start_fd_job(MalVm *vm, NodeFsJobKind kind, int fd, MalValue completion) {
    NodeFsJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    job->kind = kind;
    job->fd = fd;
    return node_fs_start_job(vm, job, completion, NODE_FS_JOB_CALLBACK,
        mal_value_new_undefined(), mal_value_new_undefined());
}

static void node_fs_call_callback(MalVm *vm, MalValue callback, MalValue error) {
    mal_vm_call_value(vm, callback, mal_value_new_undefined(), &error, mal_value_is_nil(error) ? 0 : 1);
}

/* Callback slots: the destroy callback and the error to report when the close succeeds. */
static MalValue node_fs_stream_closed(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(function, 0),
        argc > 0 && !mal_value_is_nil(args[0]) ? args[0]
            : mal_native_function_object_get_slot(function, 1)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    node_fs_call_callback(vm, roots[0], roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static void node_fs_stream_close(
    MalVm *vm, MalValue state, MalValue stream, MalValue callback, MalValue error, bool sync);

/* Callback slots: the stream state, the stream, the destroy callback, and its error. */
static MalValue node_fs_stream_synced(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(function, 0),
        mal_native_function_object_get_slot(function, 1),
        mal_native_function_object_get_slot(function, 2),
        mal_native_function_object_get_slot(function, 3)};
    if (mal_value_is_nil(roots[3]) && argc > 0) roots[3] = args[0];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    node_fs_stream_close(vm, roots[0], roots[1], roots[2], roots[3], false);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Node's FileHandleOperations.close: drop the stream's reference, then close the handle,
 * which waits for its other users. `slots` hold the state, the stream, the callback, its
 * error and the handle. */
static void node_fs_stream_close_handle(MalVm *vm, MalValue *slots) {
    node_fs_file_handle_unref(vm, slots[4]);
    MalCompletion closed = node_fs_call_method(vm, slots[4], "close", nullptr, 0);
    if (closed.kind == MAL_COMPLETION_THROW) {
        slots[3] = closed.value;
        node_fs_clear_completion(vm);
    }
    if (closed.kind == MAL_COMPLETION_THROW || !mal_value_is_promise_object(closed.value)) {
        node_fs_call_callback(vm, slots[2], slots[3]);
        return;
    }
    slots[0] = closed.value;
    slots[1] = node_fs_slot_function(vm, "", 1, node_fs_stream_closed, slots + 2, 2);
    mal_promise_perform_then(vm, slots[0], slots[1], slots[1],
        mal_value_new_undefined(), mal_value_new_undefined());
}

/*
 * Node's fs stream close(), which _destroy runs: fsync first when `flush` is set (`sync`),
 * then close the descriptor whatever autoClose says, since autoClose only decides whether
 * the stream destroys itself. Like Node, an fd of 0 is left open, and `fd` reads null
 * once the close starts. The callback gets the close error, else `error`. A stream over
 * a FileHandle closes the handle instead.
 *
 * Closing a descriptor that holds written data can block while the file system flushes
 * it, so write streams close on a worker. A read stream's close is cheap and runs
 * inline, which also keeps its 'close' ahead of an async iterator that settles on 'end'.
 */
static void node_fs_stream_close(
    MalVm *vm, MalValue state, MalValue stream, MalValue callback, MalValue error, bool sync) {
    MalValue fd = node_fs_stream_get(vm, state, "fd");
    if (!mal_ops_is_number(fd) || mal_ops_number_as_f64(fd) == 0) {
        node_fs_call_callback(vm, callback, error);
        return;
    }
    MalValue slots[] = {state, stream, callback, error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    bool flush = sync && node_fs_truthy_property(vm, state, "flush");
    if (!flush) {
        // Whoever closes owns the descriptor from here; the finalizer must not close it again.
        node_fs_file_handle(state)->fd = -1;
        node_fs_stream_set(vm, state, "fd", mal_value_new_null());
        node_fs_stream_set(vm, stream, "fd", mal_value_new_null());
        slots[4] = node_fs_stream_get(vm, state, "handle");
        if (node_fs_is_file_handle(slots[4])) {
            node_fs_stream_close_handle(vm, slots);
            mal_gc_unroot(&root);
            return;
        }
        if (!node_fs_truthy_property(vm, state, "writable")) {
            int err = mal_posix_fs_close_fd(mal_value_to_i32(fd));
            if (err != 0) slots[3] = node_fs_errno_value(vm, err, "close", nullptr);
            node_fs_call_callback(vm, callback, slots[3]);
            mal_gc_unroot(&root);
            return;
        }
    }
    slots[4] = flush ? node_fs_slot_function(vm, "", 1, node_fs_stream_synced, slots, 4)
        : node_fs_slot_function(vm, "", 1, node_fs_stream_closed, slots + 2, 2);
    if (!node_fs_start_fd_job(vm, flush ? NODE_FS_JOB_FSYNC : NODE_FS_JOB_CLOSE,
            mal_value_to_i32(fd), slots[4])) {
        slots[3] = vm->completion.value;
        node_fs_clear_completion(vm);
        node_fs_call_callback(vm, callback, slots[3]);
    }
    mal_gc_unroot(&root);
}

static MalValue node_fs_stream_on_handle_close(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue stream = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalRootSpan root;
    mal_gc_root(&root, &stream, 1);
    (void) node_fs_call_method(vm, stream, "destroy", nullptr, 0);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Node's importFd for a FileHandle: the stream holds a handle reference until it closes,
 * and the handle's 'close' destroys the stream. */
static bool node_fs_stream_adopt_handle(MalVm *vm, MalValue state, MalValue stream, MalValue handle) {
    // An option getter can have closed the handle after its descriptor was read.
    int fd;
    if (!node_fs_fd(vm, mal_value_from_i32(node_fs_file_handle(handle)->fd), &fd)) return false;
    node_fs_stream_set(vm, state, "handle", handle);
    node_fs_file_handle(handle)->refs++;
    MalValue roots[] = {stream, node_fs_string_from_cstr(vm, "close"), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = node_fs_slot_function(vm, "", 0, node_fs_stream_on_handle_close, roots, 1);
    MalCompletion added = node_fs_call_method(vm, handle, "on", roots + 1, 2);
    mal_gc_unroot(&root);
    return added.kind != MAL_COMPLETION_THROW;
}

/* A FileHandle in `fd` lends its descriptor; `handle` receives it. */
static void node_fs_stream_import_handle(MalValue *fd, MalValue *handle) {
    if (!node_fs_is_file_handle(*fd)) return;
    *handle = *fd;
    *fd = mal_value_from_i32(node_fs_file_handle(*handle)->fd);
}

/* Node's aggregateTwoErrors: destroy(error) during a failed open reports both. */
static MalValue node_fs_aggregate_errors(MalVm *vm, MalValue inner, MalValue outer) {
    if (mal_value_is_nil(inner) || mal_value_is_nil(outer)
        || mal_ops_strict_equal_bool(inner, outer)) {
        return mal_value_is_nil(inner) ? outer : inner;
    }
    MalValue roots[] = {inner, outer, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (!mal_value_is_object(outer)
        || !mal_vm_get_property(vm, outer, mal_intrinsic_static_string_key(vm, (const byte *) "errors"),
            &roots[2])) goto finished;
    if (mal_value_is_array_object(roots[2])) {
        node_fs_array_push(roots[2], inner);
        result = outer;
        goto finished;
    }
    roots[2] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    node_fs_array_push(roots[2], outer);
    node_fs_array_push(roots[2], inner);
    if (!mal_vm_get_property(vm, outer, mal_intrinsic_static_string_key(vm, (const byte *) "message"),
            &roots[3])) goto finished;
    MalValue construct_args[] = {roots[2], roots[3]};
    MalCompletion aggregate = mal_vm_construct_value(vm,
        vm->intrinsics[MAL_INTRINSIC_AGGREGATE_ERROR_CONSTRUCTOR], construct_args, 2);
    if (aggregate.kind == MAL_COMPLETION_THROW) {
        vm->completion = aggregate;
        goto finished;
    }
    roots[2] = aggregate.value;
    if (!mal_vm_get_property(vm, outer, mal_intrinsic_static_string_key(vm, (const byte *) "code"),
            &roots[3])) goto finished;
    node_fs_stream_set(vm, roots[2], "code", roots[3]);
    result = roots[2];
finished:
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        result = vm->completion.value;
        node_fs_clear_completion(vm);
    }
    mal_gc_unroot(&root);
    return result;
}

/* A destroy waits for the open or IO in flight; its callback marks it pending. */
static bool node_fs_stream_destroy_pending(MalVm *vm, MalValue state) {
    return mal_value_is_callable(node_fs_stream_get(vm, state, "destroyCallback"));
}

/* Runs the pending destroy, reporting `error`. */
static void node_fs_stream_finish_destroy(MalVm *vm, MalValue state, MalValue stream, MalValue error) {
    MalValue roots[] = {state, stream, error, node_fs_stream_get(vm, state, "destroyCallback")};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    node_fs_stream_set(vm, state, "destroyCallback", mal_value_new_undefined());
    node_fs_stream_close(vm, state, stream, roots[3], roots[2], true);
    mal_gc_unroot(&root);
}

/* Like Node, a destroy that waited for IO reports its own error before the IO's. */
static MalValue node_fs_stream_destroy_error(MalVm *vm, MalValue state, MalValue io_error) {
    MalValue error = node_fs_stream_get(vm, state, "destroyError");
    return mal_value_is_nil(error) ? io_error : error;
}

/* Emits Node's 'open' and 'ready', which a destroy during the open does not suppress. */
static bool node_fs_stream_emit_open(MalVm *vm, MalValue stream, int fd) {
    MalValue roots[] = {stream, node_fs_string_from_cstr(vm, "open"), mal_value_from_i32(fd)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    node_fs_call_method(vm, stream, "emit", roots + 1, 2);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[1] = node_fs_string_from_cstr(vm, "ready");
        node_fs_call_method(vm, stream, "emit", roots + 1, 1);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static MalValue node_fs_read_stream_destroy(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    MalValue state = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue error = argc > 0 ? args[0] : mal_value_new_null();
    node_fs_stream_set(vm, state, "destroyError", error);
    node_fs_stream_set(vm, state, "destroyCallback", argc > 1 ? args[1] : mal_value_new_undefined());
    // Closing a descriptor while a worker still uses it can redirect that read to a reused
    // fd, and Node lets a pending open finish first, so the job in flight runs the destroy.
    if (!node_fs_truthy_property(vm, state, "pending")) node_fs_stream_finish_destroy(vm, state, self, error);
    return mal_value_new_undefined();
}

static bool node_fs_read_stream_submit(MalVm *vm, MalValue state, MalValue stream, bool open);

static MalValue node_fs_read_stream_completed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue state = mal_native_function_object_get_slot(function, 0);
    MalValue stream = mal_native_function_object_get_slot(function, 1);
    bool opened = mal_value_to_boolean(mal_native_function_object_get_slot(function, 2));
    node_fs_stream_set(vm, state, "pending", mal_value_new_boolean(false));
    bool ok = argc > 1 && mal_value_is_null(args[0]);
    MalValue error = ok ? mal_value_new_null() : argc > 0 ? args[0] : mal_value_new_undefined();
    if (ok && opened) {
        int fd = (int) mal_ops_number_as_f64(args[1]);
        node_fs_stream_set(vm, state, "fd", mal_value_from_i32(fd));
        if (node_fs_truthy_property(vm, state, "autoClose")) node_fs_file_handle(state)->fd = fd;
        node_fs_stream_set(vm, stream, "fd", mal_value_from_i32(fd));
        if (!node_fs_stream_emit_open(vm, stream, fd)) return mal_value_new_undefined();
    }
    if (node_fs_stream_destroy_pending(vm, state)) {
        node_fs_stream_finish_destroy(vm, state, stream, opened
            ? node_fs_aggregate_errors(vm, error, node_fs_stream_get(vm, state, "destroyError"))
            : node_fs_stream_destroy_error(vm, state, error));
    } else if (!ok) {
        node_fs_call_method(vm, stream, "destroy", &error, 1);
    } else if (opened) {
        if (node_fs_truthy_property(vm, state, "readRequested")
            && !node_fs_truthy_property(vm, stream, "destroyed"))
            node_fs_read_stream_submit(vm, state, stream, false);
    } else {
        usize length = mal_typed_array_object_byte_length(mal_value_to_typed_array_object(args[1]));
        if (length == 0) {
            // Node's ReadStream keeps the descriptor through 'end'; with autoClose the
            // stream then destroys itself, which closes it.
            mal_node_stream_push_chunk(vm, stream, mal_value_new_null());
        } else {
            f64 position = mal_ops_number_as_f64(node_fs_stream_get(vm, state, "position"));
            node_fs_stream_set(vm, state, "position", mal_value_from_f64(position + (f64) length));
            MalValue bytes_read = node_fs_stream_get(vm, stream, "bytesRead");
            MalValue total = mal_vm_add(vm, bytes_read, mal_value_from_i32((i32) length));
            if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
            node_fs_stream_set(vm, stream, "bytesRead", total);
            mal_node_stream_push_chunk(vm, stream, args[1]);
        }
    }
    return mal_value_new_undefined();
}

static bool node_fs_read_stream_submit(MalVm *vm, MalValue state, MalValue stream, bool open) {
    NodeFsJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    if (open) {
        job->kind = NODE_FS_JOB_OPEN;
        job->flags = MAL_POSIX_OPEN_READ;
        job->mode = 0666;
        job->path = node_fs_path_cstr(vm, node_fs_stream_get(vm, state, "path"));
        if (job->path == nullptr) goto failed;
    } else {
        job->kind = NODE_FS_JOB_STREAM_READ;
        job->fd = mal_value_to_i32(node_fs_stream_get(vm, state, "fd"));
        job->has_position = node_fs_truthy_property(vm, state, "positioned");
        job->position = (i64) mal_ops_number_as_f64(node_fs_stream_get(vm, state, "position"));
        job->length = (usize) mal_value_to_i32(node_fs_stream_get(vm, state, "highWaterMark"));
        MalValue end = node_fs_stream_get(vm, state, "end");
        if (!mal_value_is_undefined(end)) {
            i64 remaining = (i64) mal_ops_number_as_f64(end) - job->position + 1;
            if (remaining <= 0) job->length = 0;
            else if ((usize) remaining < job->length) job->length = (usize) remaining;
        }
        if (job->length > 0 && (job->bytes = malloc(job->length)) == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto failed;
        }
    }
    MalValue slots[] = {state, stream, mal_value_new_boolean(open)};
    MalValue callback = node_fs_slot_function(vm, "", 2, node_fs_read_stream_completed, slots, countof(slots));
    if (!node_fs_start_job(vm, job, callback, NODE_FS_JOB_CALLBACK,
            mal_value_new_undefined(), mal_value_new_undefined())) return false;
    node_fs_stream_set(vm, state, "pending", mal_value_new_boolean(true));
    return true;
failed:
    node_fs_job_free(job);
    return false;
}

static MalValue node_fs_read_stream_read(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    MalValue state = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (node_fs_truthy_property(vm, state, "pending")) {
        node_fs_stream_set(vm, state, "readRequested", mal_value_new_boolean(true));
    } else {
        node_fs_read_stream_submit(vm, state, self, false);
    }
    return mal_value_new_undefined();
}

/* Slot 0 holds ReadStream.prototype. Like Node, the options, or an encoding string, also
 * configure the Readable, and a descriptor makes the path irrelevant. */
static MalValue node_fs_create_read_stream(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    enum { R_OPTIONS, R_PATH, R_START, R_END, R_STATE, R_READABLE, R_FD, R_VALUE, R_HANDLE,
        R_COUNT };
    MalValue roots[R_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    roots[R_OPTIONS] = argc > 1 ? args[1] : mal_value_new_undefined();
    roots[R_PATH] = argc > 0 ? args[0] : mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalValue hwm = mal_value_new_undefined(), auto_close = mal_value_new_undefined();
    if (mal_value_is_object(roots[R_OPTIONS])) {
        roots[R_FD] = node_fs_stream_get(vm, roots[R_OPTIONS], "fd");
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto finished;
        node_fs_stream_import_handle(&roots[R_FD], &roots[R_HANDLE]);
    }
    if (mal_value_is_nil(roots[R_FD])) {
        char *path = node_fs_path_cstr(vm, roots[R_PATH]);
        if (path == nullptr) goto finished;
        roots[R_PATH] = node_fs_string_from_cstr(vm, path);
        free(path);
    }
    if (!node_fs_stream_offset(vm, roots[R_OPTIONS], "start", &roots[R_START])
        || !node_fs_stream_offset(vm, roots[R_OPTIONS], "end", &roots[R_END])) goto finished;
    if (!mal_value_is_undefined(roots[R_START]) && !mal_value_is_undefined(roots[R_END])
        && mal_ops_number_as_f64(roots[R_END]) < mal_ops_number_as_f64(roots[R_START])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "createReadStream end must be greater than or equal to start");
        goto finished;
    }
    if (mal_value_is_object(roots[R_OPTIONS])) {
        hwm = node_fs_stream_get(vm, roots[R_OPTIONS], "highWaterMark");
        auto_close = node_fs_stream_get(vm, roots[R_OPTIONS], "autoClose");
    }
    if (!mal_value_is_nil(roots[R_FD])) {
        int native_fd;
        if (!node_fs_fd(vm, roots[R_FD], &native_fd)) goto finished;
        roots[R_FD] = mal_value_from_i32(native_fd);
    }
    i32 chunk_size = 65536;
    if (!mal_value_is_undefined(hwm)) {
        f64 number;
        if (!mal_vm_to_number(vm, hwm, &number)) goto finished;
        if (!isfinite(number) || floor(number) != number || number < 1 || number > INT32_MAX) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "createReadStream highWaterMark is out of range");
            goto finished;
        }
        chunk_size = (i32) number;
    }
    bool closes = !mal_value_is_boolean(auto_close) || mal_value_to_boolean(auto_close);
    MalNodeFsFileHandleObject *state = mal_heap_alloc(&vm->heap,
        sizeof(MalNodeFsFileHandleObject), MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT);
    mal_object_init(&vm->heap, &state->object, MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    state->fd = mal_ops_is_number(roots[R_FD]) && closes && mal_value_is_undefined(roots[R_HANDLE])
        ? mal_value_to_i32(roots[R_FD]) : -1;
    mal_gc_register_finalizer(MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT, node_fs_file_handle_finalize);
    roots[R_STATE] = mal_value_from_heap((MalHeapHeader *) state);
    node_fs_stream_set(vm, roots[R_STATE], "path", roots[R_PATH]);
    node_fs_stream_set(vm, roots[R_STATE], "position",
        mal_value_is_undefined(roots[R_START]) ? mal_value_from_i32(0) : roots[R_START]);
    node_fs_stream_set(vm, roots[R_STATE], "positioned",
        mal_value_new_boolean(!mal_value_is_undefined(roots[R_START])));
    node_fs_stream_set(vm, roots[R_STATE], "end", roots[R_END]);
    node_fs_stream_set(vm, roots[R_STATE], "highWaterMark", mal_value_from_i32(chunk_size));
    node_fs_stream_set(vm, roots[R_STATE], "autoClose", mal_value_new_boolean(closes));
    node_fs_stream_set(vm, roots[R_STATE], "fd",
        mal_value_is_nil(roots[R_FD]) ? mal_value_new_undefined() : roots[R_FD]);
    if (mal_value_is_object(roots[R_OPTIONS])) {
        roots[R_READABLE] = mal_vm_op_clone_object(vm, roots[R_OPTIONS], 4);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto finished;
    } else {
        roots[R_READABLE] = mal_value_from_object(mal_intrinsic_new_object(vm));
        if (mal_value_is_string(roots[R_OPTIONS])) {
            node_fs_stream_set(vm, roots[R_READABLE], "encoding", roots[R_OPTIONS]);
        }
    }
    node_fs_stream_set(vm, roots[R_READABLE], "highWaterMark", mal_value_from_i32(chunk_size));
    // Node's ReadStream turns autoClose into Readable's autoDestroy.
    node_fs_stream_set(vm, roots[R_READABLE], "autoDestroy", mal_value_new_boolean(closes));
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    roots[R_VALUE] = node_fs_make_fn_slot(vm, fn_proto, "read", 1, node_fs_read_stream_read,
        roots[R_STATE]);
    node_fs_stream_set(vm, roots[R_READABLE], "read", roots[R_VALUE]);
    roots[R_VALUE] = node_fs_make_fn_slot(vm, fn_proto, "destroy", 2, node_fs_read_stream_destroy,
        roots[R_STATE]);
    node_fs_stream_set(vm, roots[R_READABLE], "destroy", roots[R_VALUE]);
    MalCompletion stream = mal_vm_construct_value(vm,
        vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_CONSTRUCTOR], &roots[R_READABLE], 1);
    if (stream.kind == MAL_COMPLETION_THROW) {
        vm->completion = stream;
        goto finished;
    }
    roots[R_VALUE] = stream.value;
    mal_object_set_prototype(mal_value_to_object(roots[R_VALUE]), mal_value_to_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0)));
    node_fs_stream_set(vm, roots[R_VALUE], "path", roots[R_PATH]);
    node_fs_stream_set(vm, roots[R_VALUE], "bytesRead", mal_value_from_i32(0));
    node_fs_stream_set(vm, roots[R_VALUE], "fd",
        mal_value_is_nil(roots[R_FD]) ? mal_value_new_null() : roots[R_FD]);
    if (mal_value_is_nil(roots[R_FD])
        && !node_fs_read_stream_submit(vm, roots[R_STATE], roots[R_VALUE], true)) goto finished;
    if (!mal_value_is_undefined(roots[R_HANDLE]) && !node_fs_stream_adopt_handle(vm,
            roots[R_STATE], roots[R_VALUE], roots[R_HANDLE])) goto finished;
    result = roots[R_VALUE];
finished:
    if (vm->completion.kind == MAL_COMPLETION_THROW) result = mal_value_new_undefined();
    mal_gc_unroot(&root);
    return result;
}

static void node_fs_write_stream_submit(MalVm *vm, MalValue state, MalValue stream,
    MalValue data, MalValue encoding, bool vector, u32 next, f64 written, MalValue callback);

/* Slots: the Writable's write callback, the stream, the stream state, and for a _writev
 * batch its entries, the first entry not yet written, and the bytes its portions wrote. */
static MalValue node_fs_write_stream_written(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(function, 0),
        mal_native_function_object_get_slot(function, 1),
        mal_native_function_object_get_slot(function, 2),
        argc > 0 ? args[0] : mal_value_new_null(),
        mal_native_function_object_get_slot(function, 3)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    node_fs_stream_set(vm, roots[2], "writing", mal_value_new_boolean(false));
    if (!node_fs_truthy_property(vm, roots[1], "destroyed")) {
        if (mal_value_is_nil(roots[3]) && argc > 1) {
            f64 written = mal_ops_number_as_f64(mal_native_function_object_get_slot(function, 5))
                + mal_ops_number_as_f64(args[1]);
            u32 next = (u32) mal_value_to_i32(mal_native_function_object_get_slot(function, 4));
            if (mal_value_is_array_object(roots[4])
                && next < mal_array_object_length(mal_value_to_array_object(roots[4]))) {
                node_fs_write_stream_submit(vm, roots[2], roots[1], roots[4],
                    mal_value_new_undefined(), true, next, written, roots[0]);
                mal_gc_unroot(&root);
                return mal_value_new_undefined();
            }
            // Like Node's writev, the batch counts once all of it is written.
            f64 total = mal_ops_number_as_f64(node_fs_stream_get(vm, roots[1], "bytesWritten"));
            node_fs_stream_set(vm, roots[1], "bytesWritten", mal_value_from_f64(total + written));
        }
        node_fs_call_callback(vm, roots[0], roots[3]);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    // Like Node, a write that outlives destroy() fails, and its error reaches the destroy
    // callback, which only now closes the descriptor the write was using.
    if (mal_value_is_nil(roots[3])) {
        roots[3] = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "Cannot call write after a stream was destroyed", "ERR_STREAM_DESTROYED");
    }
    node_fs_call_callback(vm, roots[0], roots[3]);
    if (node_fs_stream_destroy_pending(vm, roots[2])) {
        node_fs_stream_finish_destroy(vm, roots[2], roots[1],
            node_fs_stream_destroy_error(vm, roots[2], roots[3]));
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* A _writev batch is written in portions of about this size, or one larger chunk, so a
 * backlog of any size fits the blocking-work budget and is not copied all at once. Each
 * portion costs one worker roundtrip, which this size keeps small next to the write. */
#define NODE_FS_WRITEV_PORTION ((usize) 1024 * 1024)

/* Copies the { chunk, encoding } entries of a _writev batch from `*next` into one private
 * buffer, up to a portion, and advances `*next` past them. */
static bool node_fs_write_stream_gather(MalVm *vm, MalValue entries, u32 *next, NodeFsJob *job) {
    if (!mal_value_is_array_object(entries)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "writev chunks must be an array");
        return false;
    }
    u32 count = mal_array_object_length(mal_value_to_array_object(entries));
    usize capacity = 0;
    for (; *next < count && job->length < NODE_FS_WRITEV_PORTION; (*next)++) {
        MalValue entry = node_fs_array_get(entries, *next);
        // Writable passes ordinary records with an own data property for each chunk.
        MalPropertyLookup own = {0};
        if (mal_value_is_heap_type(entry, MAL_HEAP_OBJECT)) {
            own = mal_object_get_own_static(vm, mal_value_to_object(entry), (const byte *) "chunk");
        }
        MalValue chunk = own.desc.value;
        if ((!own.present || (own.desc.flags & MAL_PROPERTY_ACCESSOR) != 0)
            && !mal_vm_get_property(vm, entry, mal_intrinsic_static_string_key(vm, (const byte *) "chunk"), &chunk)) {
            return false;
        }
        MalValue encoding = mal_value_new_undefined();
        if (mal_value_is_string(chunk)) {
            MalRootSpan root;
            mal_gc_root(&root, &chunk, 1);
            bool ok = mal_vm_get_property(vm, entry,
                mal_intrinsic_static_string_key(vm, (const byte *) "encoding"), &encoding);
            mal_gc_unroot(&root);
            if (!ok) return false;
        }
        const byte *bytes = nullptr;
        usize length;
        byte *owned = nullptr;
        MalBufferSourceSpan span;
        bool view = mal_value_is_typed_array_object(chunk) || mal_value_is_data_view_object(chunk);
        if (view) {
            if (mal_buffer_source_span(chunk, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    (const byte *) "write data view is detached or out of bounds");
                return false;
            }
            length = span.length;
        } else if (!node_fs_write_bytes(vm, chunk, encoding, &bytes, &length, &owned)) {
            return false;
        }
        if (job->length > 0 && length > NODE_FS_WRITEV_PORTION - job->length) {
            free(owned);
            break;
        }
        usize end = job->length + length;
        if (end > capacity) {
            usize remaining = count - *next;
            usize space = NODE_FS_WRITEV_PORTION - job->length;
            usize estimate = length <= space / remaining ? length * remaining : space;
            usize allocation = length > estimate ? end : job->length + estimate;
            byte *grown = realloc(job->bytes, allocation);
            if (grown == nullptr) {
                free(owned);
                mal_vm_throw_allocation_error(vm);
                return false;
            }
            job->bytes = grown;
            capacity = allocation;
        }
        if (length > 0) {
            byte *destination = job->bytes + job->length;
            if (view) mal_buffer_source_span_read(&span, 0, destination, length);
            else memcpy(destination, bytes, length);
        }
        job->length = end;
        free(owned);
    }
    job->additional_footprint = capacity - job->length;
    return true;
}

/* Borrow fixed stores for a bulk write without allocating the packed copy. Smaller
 * chunks stay packed so a job still covers a full portion with one syscall. */
static bool node_fs_write_stream_vectors(MalVm *vm, MalValue entries, u32 *next, NodeFsJob *job) {
    if (!mal_value_is_array_object(entries)) return false;
    u32 count = mal_array_object_length(mal_value_to_array_object(entries));
    NodeFsStreamVectors *vectors = nullptr;
    const usize minimum_length = NODE_FS_WRITEV_PORTION / NODE_FS_STREAM_VECTOR_COUNT;
    for (; *next < count && job->length < NODE_FS_WRITEV_PORTION; (*next)++) {
        MalValue entry = node_fs_array_get(entries, *next);
        if (!mal_value_is_heap_type(entry, MAL_HEAP_OBJECT)) break;
        MalPropertyLookup own = mal_object_get_own_static(vm, mal_value_to_object(entry), (const byte *) "chunk");
        if (!own.present || (own.desc.flags & MAL_PROPERTY_ACCESSOR) != 0) break;
        MalValue chunk = own.desc.value;
        MalBufferSourceSpan span;
        if ((!mal_value_is_typed_array_object(chunk) && !mal_value_is_data_view_object(chunk))
            || mal_buffer_source_span(chunk, &span) != MAL_BUFFER_SOURCE_SPAN_OK
            || span.shared || span.resizable || mal_array_buffer_object_store_is_inline(span.buffer)
            || span.length < minimum_length
            || span.length > NODE_FS_WRITEV_PORTION - job->length) break;
        MalArrayBufferStoreLease *lease = mal_array_buffer_object_retain_store(&vm->heap, span.buffer);
        if (lease == nullptr) break;
        if (vectors == nullptr) {
            vectors = malloc(sizeof(*vectors));
            if (vectors == nullptr) {
                mal_array_buffer_store_release(lease);
                return false;
            }
            vectors->count = 0;
        }
        vectors->spans[vectors->count] = (MalPosixIoVec) {.data = span.data, .length = span.length};
        vectors->leases[vectors->count++] = lease;
        job->length += span.length;
    }
    if (vectors == nullptr) return false;
    job->stream_vectors = vectors;
    job->additional_footprint = sizeof(*vectors);
    return true;
}

/* Starts one write job for `data`: a chunk, or with `vector` the next portion of a _writev
 * batch's entries, from entry `next` with `written` bytes behind it. Failures to start
 * reach `callback` like a failed write. */
static void node_fs_write_stream_submit(MalVm *vm, MalValue state, MalValue stream,
    MalValue data, MalValue encoding, bool vector, u32 next, f64 written, MalValue callback) {
    MalValue slots[] = {callback, stream, state, vector ? data : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), data};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    NodeFsJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto failed;
    }
    job->kind = NODE_FS_JOB_WRITEV;
    job->fd = mal_value_to_i32(node_fs_stream_get(vm, state, "fd"));
    if (vector) {
        if (!node_fs_write_stream_vectors(vm, data, &next, job)
            && !node_fs_write_stream_gather(vm, data, &next, job)) goto failed;
    } else {
        const byte *bytes;
        if (!node_fs_write_bytes(vm, data, mal_value_is_string(data) ? encoding
                : mal_value_new_undefined(), &bytes, &job->length, &job->bytes)
            || (job->bytes == nullptr && !node_fs_write_source(vm, job, data, 0))) goto failed;
    }
    MalValue position = node_fs_stream_get(vm, state, "position");
    job->has_position = mal_ops_is_number(position);
    if (job->has_position) {
        job->position = (i64) mal_ops_number_as_f64(position);
        node_fs_stream_set(vm, state, "position",
            mal_value_from_f64((f64) job->position + (f64) job->length));
    }
    slots[4] = mal_value_from_i32((i32) next);
    slots[5] = mal_value_from_f64(written);
    slots[6] = node_fs_slot_function(vm, "", 2, node_fs_write_stream_written, slots, 6);
    NodeFsJob *started = job;
    job = nullptr;
    if (node_fs_start_job(vm, started, slots[6], NODE_FS_JOB_CALLBACK,
            mal_value_new_undefined(), mal_value_new_undefined())) {
        node_fs_stream_set(vm, state, "writing", mal_value_new_boolean(true));
        mal_gc_unroot(&root);
        return;
    }
failed:
    if (job != nullptr) node_fs_job_free(job);
    slots[6] = vm->completion.value;
    node_fs_clear_completion(vm);
    node_fs_call_callback(vm, callback, slots[6]);
    mal_gc_unroot(&root);
}

/* Writable serializes _write and _writev calls, so at most one waits for the open. */
static void node_fs_write_stream_request(MalVm *vm, MalValue state, MalValue stream,
    MalValue data, MalValue encoding, bool vector, MalValue callback) {
    if (!mal_ops_is_number(node_fs_stream_get(vm, state, "fd"))) {
        node_fs_stream_set(vm, state, "pendingChunk", data);
        node_fs_stream_set(vm, state, "pendingEncoding", encoding);
        node_fs_stream_set(vm, state, "pendingVector", mal_value_new_boolean(vector));
        node_fs_stream_set(vm, state, "pendingCallback", callback);
        return;
    }
    node_fs_write_stream_submit(vm, state, stream, data, encoding, vector, 0, 0, callback);
}

static MalValue node_fs_write_stream_write(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    node_fs_write_stream_request(vm,
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0), self,
        argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), false,
        argc > 2 ? args[2] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

/* Node's WriteStream implements _writev, so Writable hands every chunk queued behind a
 * running write to one batch. */
static MalValue node_fs_write_stream_writev(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    node_fs_write_stream_request(vm,
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0), self,
        argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined(), true,
        argc > 1 ? args[1] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue node_fs_write_stream_final_hook(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    MalValue state = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue callback = argc > 0 ? args[0] : mal_value_new_undefined();
    // Node's WriteStream finishes once constructed; its destroy, not the finish, closes.
    if (node_fs_truthy_property(vm, state, "opening")) {
        node_fs_stream_set(vm, state, "pendingFinal", callback);
        return mal_value_new_undefined();
    }
    node_fs_call_callback(vm, callback, mal_value_new_null());
    return mal_value_new_undefined();
}

/* Callback slots: a Writable write callback and the error it fails with. */
static MalValue node_fs_write_stream_fail(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    node_fs_call_callback(vm, mal_native_function_object_get_slot(function, 0),
        mal_native_function_object_get_slot(function, 1));
    return mal_value_new_undefined();
}

static MalValue node_fs_write_stream_destroy(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    MalValue state = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue roots[] = {state, self, argc > 0 ? args[0] : mal_value_new_null(),
        argc > 1 ? args[1] : mal_value_new_undefined(),
        node_fs_stream_get(vm, state, "pendingCallback")};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    node_fs_stream_set(vm, state, "pendingFinal", mal_value_new_undefined());
    if (!mal_value_is_undefined(roots[4])) {
        // Like Node's errorBuffer, a write still waiting for the open fails on the next tick.
        node_fs_stream_set(vm, state, "pendingCallback", mal_value_new_undefined());
        node_fs_stream_set(vm, state, "pendingChunk", mal_value_new_undefined());
        MalValue slots[] = {roots[4], roots[2]};
        if (mal_value_is_nil(slots[1])) {
            slots[1] = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "Cannot call write after a stream was destroyed", "ERR_STREAM_DESTROYED");
        }
        roots[4] = slots[1];
        mal_vm_enqueue_next_tick(vm, node_fs_slot_function(vm, "", 0, node_fs_write_stream_fail,
            slots, countof(slots)));
    }
    if (node_fs_truthy_property(vm, state, "writing")
        || node_fs_truthy_property(vm, state, "opening")) {
        // Closing a descriptor while a worker still writes to it can redirect the write to
        // a reused fd, and Node lets a pending open finish first, so the job in flight runs
        // the destroy.
        node_fs_stream_set(vm, state, "destroyError", roots[2]);
        node_fs_stream_set(vm, state, "destroyCallback", roots[3]);
    } else {
        node_fs_stream_close(vm, state, self, roots[3], roots[2], true);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_write_stream_opened(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(function, 0),
        mal_native_function_object_get_slot(function, 1),
        argc > 0 ? args[0] : mal_value_new_null(),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    node_fs_stream_set(vm, roots[0], "opening", mal_value_new_boolean(false));
    if (!mal_value_is_nil(roots[2])) {
        if (node_fs_stream_destroy_pending(vm, roots[0])) {
            node_fs_stream_finish_destroy(vm, roots[0], roots[1], node_fs_aggregate_errors(vm,
                roots[2], node_fs_stream_get(vm, roots[0], "destroyError")));
        } else {
            node_fs_call_method(vm, roots[1], "destroy", roots + 2, 1);
        }
        goto finished;
    }
    int fd = (int) mal_ops_number_as_f64(roots[3]);
    node_fs_stream_set(vm, roots[0], "fd", mal_value_from_i32(fd));
    if (node_fs_truthy_property(vm, roots[0], "autoClose")) node_fs_file_handle(roots[0])->fd = fd;
    node_fs_stream_set(vm, roots[1], "fd", mal_value_from_i32(fd));
    if (!node_fs_stream_emit_open(vm, roots[1], fd)) goto finished;
    if (node_fs_stream_destroy_pending(vm, roots[0])) {
        node_fs_stream_finish_destroy(vm, roots[0], roots[1],
            node_fs_stream_get(vm, roots[0], "destroyError"));
        goto finished;
    }
    roots[4] = node_fs_stream_get(vm, roots[0], "pendingCallback");
    if (!mal_value_is_undefined(roots[4])) {
        MalValue chunk = node_fs_stream_get(vm, roots[0], "pendingChunk");
        MalValue encoding = node_fs_stream_get(vm, roots[0], "pendingEncoding");
        bool vector = node_fs_truthy_property(vm, roots[0], "pendingVector");
        MalValue pending[] = {chunk, encoding};
        MalRootSpan pending_root;
        mal_gc_root(&pending_root, pending, countof(pending));
        node_fs_stream_set(vm, roots[0], "pendingCallback", mal_value_new_undefined());
        node_fs_stream_set(vm, roots[0], "pendingChunk", mal_value_new_undefined());
        node_fs_write_stream_submit(vm, roots[0], roots[1], pending[0], pending[1], vector, 0, 0,
            roots[4]);
        mal_gc_unroot(&pending_root);
        goto finished;
    }
    roots[4] = node_fs_stream_get(vm, roots[0], "pendingFinal");
    if (!mal_value_is_undefined(roots[4])) {
        node_fs_stream_set(vm, roots[0], "pendingFinal", mal_value_new_undefined());
        node_fs_call_callback(vm, roots[4], mal_value_new_null());
    }
finished:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool node_fs_write_stream_option(
    MalVm *vm, MalValue options, const char *name, MalValue *out) {
    *out = mal_value_new_undefined();
    return !mal_value_is_object(options)
        || mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, name), out);
}

/* Slot 0 holds WriteStream.prototype. */
static MalValue node_fs_create_write_stream(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    enum { W_OPTIONS, W_PATH, W_STATE, W_WRITABLE, W_STREAM, W_VALUE, W_FD, W_FLAGS, W_MODE,
        W_START, W_HANDLE, W_COUNT };
    MalValue roots[W_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    roots[W_OPTIONS] = argc > 1 ? args[1] : mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    char *path = nullptr;
    NodeFsJob *job = nullptr;
    MalValue encoding = mal_value_new_undefined();
    if (mal_value_is_string(roots[W_OPTIONS])) {
        encoding = roots[W_OPTIONS];
        roots[W_OPTIONS] = mal_value_new_undefined();
    }
    MalValue auto_close, flush;
    if (!node_fs_write_stream_option(vm, roots[W_OPTIONS], "fd", &roots[W_FD])
        || !node_fs_write_stream_option(vm, roots[W_OPTIONS], "flags", &roots[W_FLAGS])
        || !node_fs_write_stream_option(vm, roots[W_OPTIONS], "mode", &roots[W_MODE])
        || !node_fs_stream_offset(vm, roots[W_OPTIONS], "start", &roots[W_START])
        || !node_fs_write_stream_option(vm, roots[W_OPTIONS], "autoClose", &auto_close)
        || !node_fs_write_stream_option(vm, roots[W_OPTIONS], "flush", &flush)) goto finished;
    if (mal_value_is_undefined(encoding)
        && !node_fs_write_stream_option(vm, roots[W_OPTIONS], "encoding", &encoding)) goto finished;
    bool closes = mal_value_is_undefined(auto_close) || mal_value_is_truthy(auto_close);
    u32 flags = MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE | MAL_POSIX_OPEN_TRUNCATE;
    bool native_flags = false;
    u32 mode = 0666;
    int fd = -1;
    node_fs_stream_import_handle(&roots[W_FD], &roots[W_HANDLE]);
    if (!mal_value_is_nil(roots[W_FD])) {
        if (!node_fs_fd(vm, roots[W_FD], &fd)) goto finished;
    } else {
        path = node_fs_path_cstr(vm, argc > 0 ? args[0] : mal_value_new_undefined());
        if (path == nullptr) goto finished;
        roots[W_PATH] = node_fs_string_from_cstr(vm, path);
    }
    if (!mal_value_is_nil(roots[W_FLAGS])
        && !node_fs_open_flags(vm, roots[W_FLAGS], &flags, &native_flags)) goto finished;
    if (!mal_value_is_nil(roots[W_MODE]) && !node_fs_mode(vm, roots[W_MODE], &mode)) goto finished;
    MalNodeFsFileHandleObject *state = mal_heap_alloc(&vm->heap, sizeof(MalNodeFsFileHandleObject),
        MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT);
    mal_object_init(&vm->heap, &state->object, MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    state->fd = closes && mal_value_is_undefined(roots[W_HANDLE]) ? fd : -1;
    mal_gc_register_finalizer(MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT, node_fs_file_handle_finalize);
    roots[W_STATE] = mal_value_from_heap((MalHeapHeader *) state);
    node_fs_stream_set(vm, roots[W_STATE], "fd", fd < 0 ? mal_value_new_null() : mal_value_from_i32(fd));
    node_fs_stream_set(vm, roots[W_STATE], "opening", mal_value_new_boolean(fd < 0));
    node_fs_stream_set(vm, roots[W_STATE], "writable", mal_value_new_boolean(true));
    node_fs_stream_set(vm, roots[W_STATE], "position", roots[W_START]);
    node_fs_stream_set(vm, roots[W_STATE], "autoClose", mal_value_new_boolean(closes));
    node_fs_stream_set(vm, roots[W_STATE], "flush", mal_value_new_boolean(mal_value_is_truthy(flush)));
    // Like Node, the options also configure the Writable, which only receives Buffers and
    // destroys itself after 'finish' when autoClose is set.
    if (mal_value_is_object(roots[W_OPTIONS])) {
        roots[W_WRITABLE] = mal_vm_op_clone_object(vm, roots[W_OPTIONS], 8);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto finished;
    } else {
        roots[W_WRITABLE] = mal_value_from_object(mal_intrinsic_new_object(vm));
    }
    node_fs_stream_set(vm, roots[W_WRITABLE], "decodeStrings", mal_value_new_boolean(true));
    node_fs_stream_set(vm, roots[W_WRITABLE], "autoDestroy", mal_value_new_boolean(closes));
    if (!mal_value_is_nil(encoding)) node_fs_stream_set(vm, roots[W_WRITABLE], "defaultEncoding", encoding);
    static const struct {
        const char *name;
        i32 arity;
        MalNativeFunctionCallback callback;
    } hooks[] = {
        {"write", 3, node_fs_write_stream_write},
        {"writev", 2, node_fs_write_stream_writev},
        {"final", 1, node_fs_write_stream_final_hook},
        {"destroy", 2, node_fs_write_stream_destroy},
    };
    for (usize i = 0; i < countof(hooks); i++) {
        roots[W_VALUE] = node_fs_slot_function(vm, hooks[i].name, hooks[i].arity,
            hooks[i].callback, &roots[W_STATE], 1);
        node_fs_stream_set(vm, roots[W_WRITABLE], hooks[i].name, roots[W_VALUE]);
    }
    MalCompletion stream = mal_vm_construct_value(vm,
        vm->intrinsics[MAL_INTRINSIC_NODE_WRITABLE_CONSTRUCTOR], &roots[W_WRITABLE], 1);
    if (stream.kind == MAL_COMPLETION_THROW) goto finished;
    roots[W_STREAM] = stream.value;
    mal_object_set_prototype(mal_value_to_object(roots[W_STREAM]), mal_value_to_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0)));
    node_fs_stream_set(vm, roots[W_STREAM], "path", roots[W_PATH]);
    node_fs_stream_set(vm, roots[W_STREAM], "fd", fd < 0 ? mal_value_new_null() : mal_value_from_i32(fd));
    node_fs_stream_set(vm, roots[W_STREAM], "flags", mal_value_is_nil(roots[W_FLAGS])
        ? node_fs_string_from_cstr(vm, "w") : roots[W_FLAGS]);
    node_fs_stream_set(vm, roots[W_STREAM], "mode", mal_value_from_i32((i32) mode));
    node_fs_stream_set(vm, roots[W_STREAM], "start", roots[W_START]);
    node_fs_stream_set(vm, roots[W_STREAM], "autoClose", mal_value_new_boolean(closes));
    node_fs_stream_set(vm, roots[W_STREAM], "bytesWritten", mal_value_from_i32(0));
    if (fd < 0) {
        job = calloc(1, sizeof(*job));
        if (job == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto finished;
        }
        job->kind = NODE_FS_JOB_OPEN;
        job->path = path;
        path = nullptr;
        job->flags = flags;
        job->native_flags = native_flags;
        job->mode = mode;
        MalValue opened_slots[] = {roots[W_STATE], roots[W_STREAM]};
        roots[W_VALUE] = node_fs_slot_function(vm, "", 2, node_fs_write_stream_opened,
            opened_slots, countof(opened_slots));
        NodeFsJob *started = job;
        job = nullptr;
        if (!node_fs_start_job(vm, started, roots[W_VALUE], NODE_FS_JOB_CALLBACK,
                mal_value_new_undefined(), mal_value_new_undefined())) goto finished;
    }
    if (!mal_value_is_undefined(roots[W_HANDLE]) && !node_fs_stream_adopt_handle(vm,
            roots[W_STATE], roots[W_STREAM], roots[W_HANDLE])) goto finished;
    result = roots[W_STREAM];
finished:
    free(path);
    if (job != nullptr) node_fs_job_free(job);
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_dirent_constructor(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    // Node passes libuv dirent types; translate them to MalPosixFileType.
    static const i32 types[] = {MAL_POSIX_FT_OTHER, MAL_POSIX_FT_FILE, MAL_POSIX_FT_DIR,
        MAL_POSIX_FT_SYMLINK, MAL_POSIX_FT_FIFO, MAL_POSIX_FT_SOCKET, MAL_POSIX_FT_CHARACTER,
        MAL_POSIX_FT_BLOCK};
    MalValue dirent = mal_value_from_object(mal_object_new(&vm->heap, node_fs_slot_proto(vm, callee)));
    MalRootSpan root;
    mal_gc_root(&root, &dirent, 1);
    MalObject *object = mal_value_to_object(dirent);
    i32 type = argc > 1 && mal_value_is_int32(args[1]) ? mal_value_to_i32(args[1]) : 0;
    mal_intrinsic_define_data(vm, object, "name", argc > 0 ? args[0] : mal_value_new_undefined(),
        NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, object, "parentPath",
        argc > 2 ? args[2] : mal_value_new_undefined(), NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, object, NODE_FS_TYPE_KEY, mal_value_from_i32(
        type >= 0 && (usize) type < countof(types) ? types[type] : MAL_POSIX_FT_OTHER),
        MAL_PROPERTY_NONE);
    mal_gc_unroot(&root);
    return dirent;
}

/* ---------------------------------------------------------------------------
 * Installation.
 * --------------------------------------------------------------------------- */

static MalValue node_fs_make_fn(
    MalVm *vm, MalObject *fn_proto, const char *name, i32 arity, MalNativeFunctionCallback cb) {
    MalNativeFunctionObject *fn = mal_native_function_object_new_arity(
        &vm->heap, fn_proto, mal_intrinsic_ascii(vm, (const byte *) name), arity, cb);
    return mal_value_from_native_function_object(fn);
}

/* Like node_fs_make_fn but with `proto` captured in slot 0 (the Stats / Dirent
 * prototype the method allocates instances over) and the spec `length` restored. */
static MalValue node_fs_make_fn_slot(MalVm *vm, MalObject *fn_proto, const char *name, i32 arity,
    MalNativeFunctionCallback cb, MalValue proto) {
    MalValue slots[1] = {proto};
    MalNativeFunctionObject *fn = mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, mal_intrinsic_ascii(vm, (const byte *) name), cb, slots, 1);
    MalValue value = mal_value_from_native_function_object(fn);
    MalRootSpan rs;
    mal_gc_root(&rs, &value, 1);
    mal_intrinsic_define_data(
        vm, (MalObject *) fn, (const byte *) "length", mal_value_from_i32(arity),
        MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&rs);
    return value;
}

static MalValue node_fs_make_constructor_slot(MalVm *vm, MalObject *fn_proto, const char *name, i32 length,
    MalNativeFunctionCallback cb, MalValue proto) {
    MalValue value = node_fs_make_fn_slot(vm, fn_proto, name, length, cb, proto);
    MalNativeFunctionObject *constructor = mal_value_to_native_function_object(value);
    mal_native_function_object_set_constructor(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", proto,
        MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(proto), (const byte *) "constructor", value,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    return value;
}

static MalValue node_fs_regular_function(MalVm *vm, MalValue value) {
    MalValue roots[] = {value, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *function = mal_value_to_native_function_object(roots[0]);
    mal_native_function_object_set_constructor(function);
    mal_native_function_object_set_handles_new_target_prototype(function);
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    mal_intrinsic_define_data(vm, (MalObject *) function, "prototype", roots[1],
        MAL_PROPERTY_WRITABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), "constructor", roots[0],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_make_regular_fn(
    MalVm *vm, MalObject *prototype, const char *name, i32 arity,
    MalNativeFunctionCallback callback, NodeFsJobKind kind
) {
    MalValue slot = mal_value_from_i32((i32) kind);
    return node_fs_regular_function(vm, mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(&vm->heap, prototype,
            mal_intrinsic_ascii(vm, name), arity, callback, &slot, 1)));
}

static MalValue node_fs_make_job_fn(
    MalVm *vm, MalObject *prototype, const char *name, i32 arity,
    MalNativeFunctionCallback callback, i32 kind, MalValue proto
) {
    MalValue slots[] = {mal_value_from_i32(kind), proto};
    return node_fs_regular_function(vm, mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(&vm->heap, prototype,
            mal_intrinsic_ascii(vm, name), arity, callback, slots, countof(slots))));
}

static const struct {
    const char *name;
    i32 arity;
    NodeFsJobKind kind;
    bool sync;
} node_fs_job_exports[] = {
    {"open", 4, NODE_FS_JOB_OPEN, false},
    {"close", 1, NODE_FS_JOB_CLOSE, false},
    {"read", 6, NODE_FS_JOB_READ, false},
    {"lstat", 1, NODE_FS_JOB_LSTAT, false},
    {"fstat", 1, NODE_FS_JOB_FSTAT, false},
    {"mkdir", 3, NODE_FS_JOB_MKDIR, false},
    {"copyFile", 4, NODE_FS_JOB_COPY_FILE, false},
    {"copyFileSync", 3, NODE_FS_JOB_COPY_FILE, true},
    {"rm", 3, NODE_FS_JOB_RM, false},
    {"rmdir", 3, NODE_FS_JOB_RMDIR, false},
    {"chmod", 3, NODE_FS_JOB_CHMOD, false},
#ifdef __APPLE__
    {"lchmod", 3, NODE_FS_JOB_LCHMOD, false},
    {"lchmodSync", 2, NODE_FS_JOB_LCHMOD, true},
#endif
    {"fchmod", 3, NODE_FS_JOB_FCHMOD, false},
    {"utimes", 4, NODE_FS_JOB_UTIMES, false},
    {"futimes", 4, NODE_FS_JOB_FUTIMES, false},
    {"lutimes", 4, NODE_FS_JOB_LUTIMES, false},
    {"truncate", 3, NODE_FS_JOB_TRUNCATE, false},
    {"ftruncate", 1, NODE_FS_JOB_FTRUNCATE, false},
    {"chown", 4, NODE_FS_JOB_CHOWN, false},
    {"fchown", 4, NODE_FS_JOB_FCHOWN, false},
    {"lchown", 4, NODE_FS_JOB_LCHOWN, false},
    {"exists", 2, NODE_FS_JOB_EXISTS, false},
    {"readv", 4, NODE_FS_JOB_READV, false},
    {"writev", 4, NODE_FS_JOB_WRITEV, false},
    {"statfs", 1, NODE_FS_JOB_STATFS, false},
    {"mkdirSync", 2, NODE_FS_JOB_MKDIR, true},
    {"fchmodSync", 2, NODE_FS_JOB_FCHMOD, true},
    {"futimesSync", 3, NODE_FS_JOB_FUTIMES, true},
    {"lutimesSync", 3, NODE_FS_JOB_LUTIMES, true},
    {"truncateSync", 2, NODE_FS_JOB_TRUNCATE, true},
    {"chownSync", 3, NODE_FS_JOB_CHOWN, true},
    {"fchownSync", 3, NODE_FS_JOB_FCHOWN, true},
    {"lchownSync", 3, NODE_FS_JOB_LCHOWN, true},
};

typedef struct NodeFsWatchEvent {
    MalValue result;
    struct NodeFsWatchEvent *next;
} NodeFsWatchEvent;

typedef struct NodeFsWatcher {
    MalVm *vm;
    MalValue receiver;
    MalFsWatch *watch;
    char *path;
    const char *basename;
    bool buffer_names;
    bool closed;
    bool iterator;
    MalValue pending;
    NodeFsWatchEvent *queue_head;
    NodeFsWatchEvent *queue_tail;
    MalValue failure_reason;
    bool failed;
    struct NodeFsWatcher *next;
} NodeFsWatcher;

typedef struct NodeFsStatWatcher {
    MalVm *vm;
    MalValue receiver;
    MalValue stats_proto;
    char *path;
    MalPosixStat previous;
    i64 timer;
    bool initially_missing;
    // The first watchFile on a path fixes BigIntStats or number Stats, as in Node.
    bool bigint;
    struct NodeFsStatWatcher *next;
} NodeFsStatWatcher;

// Watchers and their drain registration belong to this mutator's isolate; installed on first use.
static MAL_ISOLATE_LOCAL NodeFsWatcher *node_fs_watchers;
static MAL_ISOLATE_LOCAL NodeFsStatWatcher *node_fs_stat_watchers;
static MAL_ISOLATE_LOCAL MalValue node_fs_watcher_proto;
static MAL_ISOLATE_LOCAL MalValue node_fs_stat_watcher_proto;
static MAL_ISOLATE_LOCAL bool node_fs_watch_installed;

static MalValue node_fs_watch_ascii(MalVm *vm, const char *text) {
    return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) text));
}

static void node_fs_watch_call(MalVm *vm, MalValue receiver, const char *name, MalValue *args, i32 argc) {
    MalValue roots[] = {receiver, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    if (mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) name), &roots[1])) {
        mal_vm_call_value(vm, roots[1], roots[0], args, argc);
    }
    mal_gc_unroot(&root);
}

static void node_fs_watch_listen(MalVm *vm, MalValue receiver, const char *event, MalValue callback) {
    if (!mal_value_is_callable(callback)) return;
    MalValue args[] = {node_fs_watch_ascii(vm, event), callback};
    MalRootSpan root;
    mal_gc_root(&root, args, 2);
    node_fs_watch_call(vm, receiver, "on", args, 2);
    mal_gc_unroot(&root);
}

static void node_fs_watch_scan_roots(MalVm *vm, void *data) {
    (void) data;
    if (mal_value_is_object(node_fs_watcher_proto)) mal_gc_mark_value(node_fs_watcher_proto);
    if (mal_value_is_object(node_fs_stat_watcher_proto)) mal_gc_mark_value(node_fs_stat_watcher_proto);
    for (NodeFsWatcher *state = node_fs_watchers; state != nullptr; state = state->next) {
        if (state->vm != vm) continue;
        mal_gc_mark_value(state->receiver);
        mal_gc_mark_value(state->pending);
        mal_gc_mark_value(state->failure_reason);
        for (NodeFsWatchEvent *event = state->queue_head; event != nullptr; event = event->next) {
            mal_gc_mark_value(event->result);
        }
    }
    for (NodeFsStatWatcher *state = node_fs_stat_watchers; state != nullptr; state = state->next) {
        if (state->vm != vm) continue;
        mal_gc_mark_value(state->receiver);
        mal_gc_mark_value(state->stats_proto);
    }
}

static NodeFsWatcher *node_fs_watcher_find(MalValue receiver) {
    for (NodeFsWatcher *state = node_fs_watchers; state != nullptr; state = state->next) {
        if (state->receiver == receiver) return state;
    }
    return nullptr;
}

static void node_fs_watcher_free(NodeFsWatcher *state) {
    NodeFsWatcher **link = &node_fs_watchers;
    while (*link != nullptr && *link != state) link = &(*link)->next;
    if (*link == state) *link = state->next;
    while (state->queue_head != nullptr) {
        NodeFsWatchEvent *event = state->queue_head;
        state->queue_head = event->next;
        free(event);
    }
    free(state->path);
    free(state);
}

static void node_fs_watch_emit(MalVm *vm, NodeFsWatcher *state, const char *type, const char *name) {
    MalValue values[] = {node_fs_watch_ascii(vm, "change"), node_fs_watch_ascii(vm, type),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    if (state->buffer_names) {
        usize length = strlen(name);
        byte *bytes = malloc(length == 0 ? 1 : length);
        if (bytes != nullptr) memcpy(bytes, name, length);
        values[2] = bytes == nullptr ? mal_value_new_null() : mal_node_buffer_from_owned_bytes(vm, bytes, length);
    } else {
        values[2] = node_fs_string_from_cstr(vm, name);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root);
        return;
    }
    if (!state->iterator) {
        node_fs_watch_call(vm, state->receiver, "emit", values, 3);
    } else {
        MalObject *event = mal_intrinsic_new_object(vm);
        values[3] = mal_value_from_object(event);
        mal_intrinsic_define_data(vm, event, (const byte *) "eventType", values[1], NODE_FS_VISIBLE);
        mal_intrinsic_define_data(vm, event, (const byte *) "filename", values[2], NODE_FS_VISIBLE);
        values[3] = mal_vm_create_iter_result(vm, values[3], false);
        if (mal_value_is_object(state->pending)) {
            MalPromiseObject *promise = mal_value_to_promise_object(state->pending);
            state->pending = mal_value_new_undefined();
            mal_promise_fulfill(vm, promise, values[3]);
        } else {
            NodeFsWatchEvent *queued = calloc(1, sizeof(NodeFsWatchEvent));
            if (queued != nullptr) {
                queued->result = values[3];
                if (state->queue_tail != nullptr) state->queue_tail->next = queued;
                else state->queue_head = queued;
                state->queue_tail = queued;
            }
        }
    }
    mal_gc_unroot(&root);
}

static void node_fs_watch_event(MalVm *vm, MalFsWatch *watch, MalFsWatchKind kind,
    const char *relative, void *data) {
    NodeFsWatcher *state = data;
    const char *name = relative;
    if (relative[0] == '\0') {
#if defined(__linux__)
        if (!mal_fs_watch_recursive(watch)) name = state->basename;
#else
        (void) watch;
        name = state->basename;
#endif
    }
    node_fs_watch_emit(vm, state, kind == MAL_FS_WATCH_MODIFY ? "change" : "rename", name);
}

static void node_fs_watch_release(void *data, bool teardown) {
    NodeFsWatcher *state = data;
    state->watch = nullptr;
    // An iterator can still have buffered work after its kernel handle closes.
    if (teardown || !state->iterator || (state->queue_head == nullptr && !state->failed))
        node_fs_watcher_free(state);
}

static void node_fs_watch_cleanup(MalVm *vm) {
    NodeFsWatcher *state = node_fs_watchers;
    while (state != nullptr) {
        NodeFsWatcher *next = state->next;
        // The shared watcher frees its wrapper during teardown.
        if (state->vm == vm && state->watch == nullptr) node_fs_watcher_free(state);
        state = next;
    }
    // The next VM on this thread makes its own prototypes.
    node_fs_watcher_proto = MAL_VALUE_UNDEFINED;
    node_fs_stat_watcher_proto = MAL_VALUE_UNDEFINED;
}

static void node_fs_watch_close_handle(NodeFsWatcher *state) {
    state->closed = true;
    mal_fs_watch_stop(state->watch);
}

/* Stops the watcher of a `watch` that throws, which nobody else can close. */
static void node_fs_watch_abandon(MalValue receiver) {
    NodeFsWatcher *state = node_fs_watcher_find(receiver);
    if (state != nullptr && !state->closed) node_fs_watch_close_handle(state);
}

static MalValue node_fs_watch_tick(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue emit_args[] = {node_fs_watch_ascii(vm, "close")};
    node_fs_watch_call(vm, mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        "emit", emit_args, 1);
    return mal_value_new_undefined();
}

static MalValue node_fs_watcher_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    NodeFsWatcher *state = node_fs_watcher_find(receiver);
    if (state == nullptr || state->closed) return mal_value_new_undefined();
    node_fs_watch_close_handle(state);
    MalRootSpan root;
    mal_gc_root(&root, &receiver, 1);
    MalValue task = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "emitCloseNT"), node_fs_watch_tick, &receiver, 1));
    mal_vm_enqueue_next_tick(vm, task);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_watcher_set_ref(MalValue receiver, bool referenced) {
    NodeFsWatcher *state = node_fs_watcher_find(receiver);
    if (state != nullptr) mal_fs_watch_ref(state->watch, referenced);
    return receiver;
}

static MalValue node_fs_watcher_ref(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) new_target; (void) callee;
    return node_fs_watcher_set_ref(receiver, true);
}

static MalValue node_fs_watcher_unref(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) new_target; (void) callee;
    return node_fs_watcher_set_ref(receiver, false);
}

static MalValue node_fs_watch_new_emitter(MalVm *vm, MalValue *proto_slot, const char *const *methods,
    const MalNativeFunctionCallback *callbacks, usize method_count) {
    MalValue emitter_proto = vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE];
    if (!mal_value_is_object(emitter_proto)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) "node:events is unavailable",
            (const byte *) "ERR_INTERNAL_ASSERTION");
        return mal_value_new_undefined();
    }
    if (!mal_value_is_object(*proto_slot)) {
        *proto_slot = mal_value_from_object(mal_object_new(&vm->heap,
            mal_value_to_object(emitter_proto)));
        for (usize i = 0; i < method_count; i++) {
            mal_intrinsic_define_method_n(vm, mal_value_to_object(*proto_slot), (const byte *) methods[i],
                0, callbacks[i]);
        }
    }
    MalValue object = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(*proto_slot)));
    MalRootSpan root;
    mal_gc_root(&root, &object, 1);
    mal_vm_call_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR], object, nullptr, 0);
    mal_gc_unroot(&root);
    return object;
}

static bool node_fs_watch_install(MalVm *vm) {
    if (!node_fs_watch_installed) {
        mal_gc_register_root_source(node_fs_watch_scan_roots, nullptr);
        node_fs_watch_installed = true;
    }
    if (!mal_vm_register_runtime_cleanup(vm, node_fs_watch_cleanup)) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    return true;
}

/* fs.promises.watch takes no encoding in place of its options, and no "buffer" encoding. */
static bool node_fs_watch_options(MalVm *vm, MalValue options, bool promise, bool *persistent, bool *recursive,
    bool *buffer_names, MalValue *signal) {
    *persistent = true;
    *recursive = false;
    *buffer_names = false;
    *signal = mal_value_new_undefined();
    MalValue encoding = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &encoding, 1);
    bool valid = true;
    if (mal_value_is_string(options) && !promise) {
        encoding = options;
    } else if (mal_value_is_object(options)) {
        MalValue value;
        valid = mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "persistent"), &value);
        if (valid && promise && !mal_value_is_undefined(value) && !mal_value_is_boolean(value)) {
            mal_node_throw_invalid_arg_type(vm, "options.persistent", "of type boolean", value);
            valid = false;
        }
        if (valid && !mal_value_is_undefined(value)) *persistent = mal_value_is_truthy(value);
        valid = valid
            && mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "recursive"), &value);
        if (valid) *recursive = mal_value_is_truthy(value);
        valid = valid
            && mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "encoding"), &encoding);
    } else if (!mal_value_is_undefined(options) && (promise || !mal_value_is_null(options))) {
        mal_node_throw_invalid_arg_type(vm, "options",
            promise ? "of type object" : "one of type string or object", options);
        valid = false;
    }
    *buffer_names = valid && !promise && mal_value_is_string(encoding)
        && mal_string_equals_ascii(mal_value_to_string(encoding), "buffer");
    if (valid && mal_value_is_truthy(encoding) && !*buffer_names && !mal_node_buffer_encoding_is_known(encoding)) {
        mal_node_throw_invalid_arg_value(vm, "encoding", encoding, "is invalid encoding");
        valid = false;
    }
    valid = valid && (!mal_value_is_object(options) || node_fs_signal_option(vm, options, signal));
    mal_gc_unroot(&root);
    return valid;
}

static void node_fs_watch_listen_abort(MalVm *vm, MalValue signal, MalValue handler) {
    MalValue values[] = {signal, handler, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    if (mal_vm_get_property(vm, values[0], mal_intrinsic_string_key(vm, (const byte *) "aborted"), &values[2])
        && mal_value_is_truthy(values[2])) {
        mal_vm_call_value(vm, values[1], mal_value_new_undefined(), nullptr, 0);
    } else if (vm->completion.kind != MAL_COMPLETION_THROW) {
        values[3] = mal_value_from_object(mal_intrinsic_new_object(vm));
        mal_intrinsic_define_data(vm, mal_value_to_object(values[3]), (const byte *) "once",
            mal_value_new_boolean(true), NODE_FS_VISIBLE);
        MalValue args[] = {node_fs_watch_ascii(vm, "abort"), values[1], values[3]};
        MalRootSpan args_root;
        mal_gc_root(&args_root, args, 3);
        node_fs_watch_call(vm, values[0], "addEventListener", args, 3);
        mal_gc_unroot(&args_root);
    }
    mal_gc_unroot(&root);
}

/* Opens the kernel watch; on failure throws Node's `watch` error and returns nullptr. */
static void node_fs_watch_fail(MalVm *vm, MalFsWatch *watch, int error, void *data);

static NodeFsWatcher *node_fs_watch_start(MalVm *vm, MalValue filename, MalValue receiver, bool persistent,
    bool recursive, bool buffer_names) {
    char *path = node_fs_path_cstr(vm, filename);
    if (path == nullptr) return nullptr;
    NodeFsWatcher *state = calloc(1, sizeof(*state));
    if (state == nullptr) {
        free(path);
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    const char *slash = strrchr(path, '/');
    state->path = path;
    state->basename = slash != nullptr && slash[1] != '\0' ? slash + 1 : path;
#if defined(__linux__)
    // Node's recursive watcher reports string names regardless of encoding.
    if (recursive) buffer_names = false;
#endif
    state->buffer_names = buffer_names;
    state->pending = mal_value_new_undefined();
    state->failure_reason = mal_value_new_undefined();
    static const MalFsWatchCallbacks callbacks = {
        .event = node_fs_watch_event,
        .error = node_fs_watch_fail,
        .release = node_fs_watch_release,
    };
    int error = mal_fs_watch_start(vm, path, recursive, persistent, false, mal_value_new_undefined(),
        &callbacks, state, &state->watch);
    if (error != 0) {
        node_fs_throw_errno(vm, error, "watch", path);
        node_fs_watcher_free(state);
        return nullptr;
    }
    state->vm = vm;
    state->receiver = receiver;
    state->next = node_fs_watchers;
    node_fs_watchers = state;
    return state;
}

static MalValue node_fs_watch_aborted(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue watcher = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    return node_fs_watcher_close(vm, watcher, nullptr, 0, mal_value_new_undefined(), mal_value_new_undefined());
}

static MalValue node_fs_watch(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    MalValue roots[] = {argc > 0 ? args[0] : undefined, argc > 1 ? args[1] : undefined,
        argc > 2 ? args[2] : undefined, undefined, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = undefined;
    if (mal_value_is_callable(roots[1])) {
        roots[2] = roots[1];
        roots[1] = undefined;
    }
    bool persistent, recursive, buffer_names;
    if (!node_fs_watch_install(vm)
        || !node_fs_watch_options(vm, roots[1], false, &persistent, &recursive, &buffer_names, &roots[4])) {
        goto done;
    }
    static const char *const methods[] = {"close", "ref", "unref"};
    static const MalNativeFunctionCallback callbacks[] = {
        node_fs_watcher_close, node_fs_watcher_ref, node_fs_watcher_unref};
    roots[3] = node_fs_watch_new_emitter(vm, &node_fs_watcher_proto, methods, callbacks, countof(methods));
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (node_fs_watch_start(vm, roots[0], roots[3], persistent, recursive, buffer_names) == nullptr) goto done;
    node_fs_watch_listen(vm, roots[3], "change", roots[2]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (mal_value_is_object(roots[4])) {
        roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "onAborted"), node_fs_watch_aborted, &roots[3], 1));
        node_fs_watch_listen_abort(vm, roots[4], roots[1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    result = roots[3];
done:
    if (vm->completion.kind == MAL_COMPLETION_THROW) node_fs_watch_abandon(roots[3]);
    mal_gc_unroot(&root);
    return result;
}

static NodeFsWatcher *node_fs_watch_iterator_state(MalValue callee) {
    MalValue iterator = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    return node_fs_watcher_find(iterator);
}

static bool node_fs_watch_iterator_start(MalVm *vm, MalValue iterator, MalValue filename, MalValue options);

/* The slots of an iterator's `next`, until its first call or `return` empties the first. */
enum { NODE_FS_WATCH_FILENAME, NODE_FS_WATCH_OPTIONS, NODE_FS_WATCH_SLOTS };

/* Takes what `next` starts with, or returns false when the iterator started or ended before. */
static bool node_fs_watch_iterator_take(MalValue next, MalValue taken[NODE_FS_WATCH_SLOTS]) {
    MalNativeFunctionObject *function = mal_value_to_native_function_object(next);
    for (i32 slot = 0; slot < NODE_FS_WATCH_SLOTS; slot++) {
        taken[slot] = mal_native_function_object_get_slot(function, slot);
        mal_native_function_object_set_slot(function, slot, MAL_VALUE_EMPTY);
    }
    return taken[NODE_FS_WATCH_FILENAME] != MAL_VALUE_EMPTY;
}

static MalValue node_fs_watch_iterator_next(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target;
    MalValue values[2 + NODE_FS_WATCH_SLOTS] = {mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]))), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    MalValue promise = values[0];
    MalPromiseObject *object = mal_value_to_promise_object(promise);
    MalValue *taken = &values[2];
    if (node_fs_watch_iterator_take(callee, taken) && !node_fs_watch_iterator_start(
            vm, receiver, taken[NODE_FS_WATCH_FILENAME], taken[NODE_FS_WATCH_OPTIONS])) {
        values[1] = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_promise_reject(vm, object, values[1]);
        mal_gc_unroot(&root);
        return promise;
    }
    NodeFsWatcher *state = node_fs_watcher_find(receiver);
    if (state != nullptr && state->failed) {
        values[1] = state->failure_reason;
        if (state->watch == nullptr) node_fs_watcher_free(state);
        else state->failed = false;
        mal_promise_reject(vm, object, values[1]);
    } else if (state != nullptr && state->queue_head != nullptr) {
        NodeFsWatchEvent *event = state->queue_head;
        state->queue_head = event->next;
        if (state->queue_head == nullptr) state->queue_tail = nullptr;
        values[1] = event->result;
        MalValue value = values[1];
        free(event);
        if (state->queue_head == nullptr && state->closed && state->watch == nullptr && !state->failed) {
            node_fs_watcher_free(state);
        }
        mal_promise_fulfill(vm, object, value);
    } else if (state == nullptr || state->closed) {
        mal_promise_fulfill(vm, object, mal_vm_create_iter_result(vm, mal_value_new_undefined(), true));
    } else {
        state->pending = promise;
    }
    mal_gc_unroot(&root);
    return promise;
}

static void node_fs_watch_iterator_finish(MalVm *vm, NodeFsWatcher *state, bool failed, MalValue reason) {
    if (state->closed) return;
    node_fs_watch_close_handle(state);
    while (state->queue_head != nullptr) {
        NodeFsWatchEvent *event = state->queue_head;
        state->queue_head = event->next;
        free(event);
    }
    state->queue_tail = nullptr;
    if (mal_value_is_object(state->pending)) {
        MalPromiseObject *promise = mal_value_to_promise_object(state->pending);
        state->pending = mal_value_new_undefined();
        if (failed) mal_promise_reject(vm, promise, reason);
        else mal_promise_fulfill(vm, promise, mal_vm_create_iter_result(vm, mal_value_new_undefined(), true));
    } else if (failed) {
        state->failed = true;
        state->failure_reason = reason;
    }
}

static void node_fs_watch_fail(MalVm *vm, MalFsWatch *watch, int errno_value, void *data) {
    (void) watch;
    NodeFsWatcher *state = data;
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        node_fs_watch_close_handle(state);
        return;
    }
    node_fs_throw_errno(vm, errno_value, "watch", state->path);
    MalValue error = vm->completion.value;
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    if (state->iterator) node_fs_watch_iterator_finish(vm, state, true, error);
    else {
        node_fs_watcher_close(vm, state->receiver, nullptr, 0, mal_value_new_undefined(), mal_value_new_undefined());
        MalValue args[] = {node_fs_watch_ascii(vm, "error"), error};
        MalRootSpan args_root;
        mal_gc_root(&args_root, args, countof(args));
        node_fs_watch_call(vm, state->receiver, "emit", args, countof(args));
        mal_gc_unroot(&args_root);
    }
    mal_gc_unroot(&root);
}

static MalValue node_fs_watch_iterator_return(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target;
    MalValue unused[NODE_FS_WATCH_SLOTS];
    (void) node_fs_watch_iterator_take(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0), unused);
    NodeFsWatcher *state = node_fs_watcher_find(receiver);
    if (state != nullptr) node_fs_watch_iterator_finish(vm, state, false, mal_value_new_undefined());
    MalValue promise = mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    mal_promise_fulfill(vm, mal_value_to_promise_object(promise),
        mal_vm_create_iter_result(vm, mal_value_new_undefined(), true));
    mal_gc_unroot(&root);
    return promise;
}

static MalValue node_fs_watch_iterator_self(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) new_target; (void) callee;
    return receiver;
}

static MalValue node_fs_watch_iterator_aborted(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    NodeFsWatcher *state = node_fs_watch_iterator_state(callee);
    MalValue signal = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1);
    MalValue reason = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &reason, 1);
    (void) mal_vm_get_property(vm, signal, mal_intrinsic_string_key(vm, (const byte *) "reason"), &reason);
    if (state != nullptr) node_fs_watch_iterator_finish(vm, state, true, mal_node_abort_error(vm, reason));
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool node_fs_watch_iterator_start(MalVm *vm, MalValue iterator, MalValue filename, MalValue options) {
    MalValue roots[] = {iterator, filename, options, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool persistent, recursive, buffer_names;
    if (!node_fs_watch_install(vm)
        || !node_fs_watch_options(vm, roots[2], true, &persistent, &recursive, &buffer_names, &roots[3])) {
        goto done;
    }
    NodeFsWatcher *state = node_fs_watch_start(vm, roots[1], roots[0], persistent, recursive, buffer_names);
    if (state == nullptr) goto done;
    state->iterator = true;
    if (mal_value_is_object(roots[3])) {
        MalValue slots[] = {roots[0], roots[3]};
        roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "onAborted"), node_fs_watch_iterator_aborted, slots, 2));
        node_fs_watch_listen_abort(vm, roots[3], roots[4]);
    }
done:
    mal_gc_unroot(&root);
    if (vm->completion.kind != MAL_COMPLETION_THROW) return true;
    node_fs_watch_abandon(roots[0]);
    return false;
}

/* An async generator in Node, so the watch starts, and refuses its arguments, at the first `next`. */
static MalValue node_fs_watch_promise(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    MalValue roots[] = {argc > 0 ? args[0] : undefined, argc > 1 ? args[1] : undefined, undefined, undefined, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *functions = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    const MalPropertyFlags hidden = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE;
    roots[2] = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ASYNC_ITERATOR_PROTOTYPE])));
    static_assert(NODE_FS_WATCH_FILENAME == 0 && NODE_FS_WATCH_OPTIONS == 1);
    roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, functions, mal_intrinsic_ascii(vm, "next"), 0, node_fs_watch_iterator_next, roots,
        NODE_FS_WATCH_SLOTS));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), "next", roots[3], hidden);
    roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, functions, mal_intrinsic_ascii(vm, "return"), 0, node_fs_watch_iterator_return, &roots[3], 1));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), "return", roots[4], hidden);
    MalPropertyDesc descriptor = {.flags = hidden,
        .value = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap, functions,
            mal_intrinsic_ascii(vm, "[Symbol.asyncIterator]"), 0, node_fs_watch_iterator_self))};
    mal_object_define_own(mal_value_to_object(roots[2]),
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &descriptor);
    mal_gc_unroot(&root);
    return roots[2];
}

static NodeFsStatWatcher *node_fs_stat_watcher_find_path(MalVm *vm, const char *path) {
    for (NodeFsStatWatcher *state = node_fs_stat_watchers; state != nullptr; state = state->next) {
        if (state->vm == vm && strcmp(state->path, path) == 0) return state;
    }
    return nullptr;
}

static void node_fs_stat_watcher_stop(NodeFsStatWatcher *state) {
    NodeFsStatWatcher **link = &node_fs_stat_watchers;
    while (*link != nullptr && *link != state) link = &(*link)->next;
    if (*link == state) *link = state->next;
    mal_host_clear_timeout(state->vm, state->timer);
    free(state->path);
    free(state);
}

static bool node_fs_stat_same(const MalPosixStat *left, const MalPosixStat *right) {
    return left->mtime_ms == right->mtime_ms && left->ctime_ms == right->ctime_ms && left->size == right->size
        && left->ino == right->ino && left->dev == right->dev && left->mode == right->mode
        && left->nlink == right->nlink && left->uid == right->uid && left->gid == right->gid;
}

static MalValue node_fs_stat_watcher_poll(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue watcher = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    NodeFsStatWatcher *state = node_fs_stat_watchers;
    while (state != nullptr && state->receiver != watcher) state = state->next;
    if (state == nullptr) return mal_value_new_undefined();
    MalPosixStat current = {0};
    if (mal_posix_fs_stat(state->path, &current) != 0) current = (MalPosixStat) {0};
    // Node reports a path missing at start once, with both Stats zeroed.
    bool report_missing = state->initially_missing && node_fs_stat_same(&current, &state->previous);
    state->initially_missing = false;
    if (!report_missing && node_fs_stat_same(&current, &state->previous)) return mal_value_new_undefined();
    MalPosixStat previous = state->previous;
    state->previous = current;
    MalValue values[] = {node_fs_watch_ascii(vm, "change"), watcher, mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    MalObject *proto = mal_value_to_object(state->stats_proto);
    values[2] = node_fs_make_stats(vm, proto, &current, state->bigint);
    values[3] = node_fs_make_stats(vm, proto, &previous, state->bigint);
    MalValue emit_args[] = {values[0], values[2], values[3]};
    node_fs_watch_call(vm, values[1], "emit", emit_args, 3);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue node_fs_stat_watcher_set_ref(MalVm *vm, MalValue receiver, bool referenced) {
    for (NodeFsStatWatcher *state = node_fs_stat_watchers; state != nullptr; state = state->next) {
        if (state->receiver == receiver) mal_host_timer_set_referenced(vm, state->timer, referenced);
    }
    return receiver;
}

static MalValue node_fs_stat_watcher_ref(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return node_fs_stat_watcher_set_ref(vm, receiver, true);
}

static MalValue node_fs_stat_watcher_unref(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return node_fs_stat_watcher_set_ref(vm, receiver, false);
}

static MalValue node_fs_watch_file(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalValue undefined = mal_value_new_undefined();
    MalValue roots[] = {argc > 0 ? args[0] : undefined, argc > 1 ? args[1] : undefined,
        argc > 2 ? args[2] : undefined, undefined, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = undefined;
    char *path = nullptr;
    if (mal_value_is_callable(roots[1])) {
        roots[2] = roots[1];
        roots[1] = undefined;
    }
    path = node_fs_path_cstr(vm, roots[0]);
    if (path == nullptr || !node_fs_watch_install(vm)) goto done;
    bool persistent = true;
    bool bigint = false;
    f64 interval = 5007;
    if (mal_value_is_object(roots[1])) {
        MalValue value;
        if (!node_fs_bigint_option(vm, roots[1], &bigint)) goto done;
        if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_string_key(vm, (const byte *) "persistent"), &value)) {
            goto done;
        }
        if (!mal_value_is_undefined(value)) persistent = mal_value_is_truthy(value);
        if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_string_key(vm, (const byte *) "interval"), &value)) {
            goto done;
        }
        if (mal_ops_is_number(value)) interval = mal_ops_to_number(value);
    }
    if (!mal_value_is_callable(roots[2])) {
        mal_node_throw_invalid_arg_type(vm, "listener", "of type function", roots[2]);
        goto done;
    }
    NodeFsStatWatcher *state = node_fs_stat_watcher_find_path(vm, path);
    if (state == nullptr) {
        static const char *const methods[] = {"ref", "unref"};
        static const MalNativeFunctionCallback callbacks[] = {node_fs_stat_watcher_ref, node_fs_stat_watcher_unref};
        roots[3] = node_fs_watch_new_emitter(vm, &node_fs_stat_watcher_proto, methods, callbacks, countof(methods));
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        state = calloc(1, sizeof(NodeFsStatWatcher));
        if (state == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto done;
        }
        state->vm = vm;
        state->receiver = roots[3];
        state->stats_proto = mal_value_from_object(node_fs_slot_proto(vm, callee));
        state->bigint = bigint;
        state->path = path;
        path = nullptr;
        if (mal_posix_fs_stat(state->path, &state->previous) != 0) {
            state->previous = (MalPosixStat) {0};
            state->initially_missing = true;
        }
        state->next = node_fs_stat_watchers;
        node_fs_stat_watchers = state;
        roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "onchange"), node_fs_stat_watcher_poll, &roots[3], 1));
        state->timer = mal_host_set_interval(vm, roots[4], interval < 1 ? 1 : (i64) interval, nullptr, 0);
        if (!persistent) mal_host_timer_set_referenced(vm, state->timer, false);
    }
    roots[3] = state->receiver;
    node_fs_watch_listen(vm, roots[3], "change", roots[2]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    result = roots[3];
done:
    free(path);
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_unwatch_file(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    MalValue roots[] = {argc > 0 ? args[0] : undefined, argc > 1 ? args[1] : undefined, undefined, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    char *path = node_fs_path_cstr(vm, roots[0]);
    NodeFsStatWatcher *state = path == nullptr ? nullptr : node_fs_stat_watcher_find_path(vm, path);
    free(path);
    if (state != nullptr) {
        roots[2] = state->receiver;
        MalValue name = node_fs_watch_ascii(vm, "change");
        MalValue call_args[] = {name, roots[1]};
        MalRootSpan args_root;
        mal_gc_root(&args_root, call_args, 2);
        if (mal_value_is_callable(roots[1])) node_fs_watch_call(vm, roots[2], "removeListener", call_args, 2);
        else node_fs_watch_call(vm, roots[2], "removeAllListeners", call_args, 1);
        MalValue count = undefined;
        if (vm->completion.kind != MAL_COMPLETION_THROW
            && mal_vm_get_property(vm, roots[2], mal_intrinsic_string_key(vm, (const byte *) "listenerCount"),
                &roots[3])) {
            MalCompletion counted = mal_vm_call_value(vm, roots[3], roots[2], call_args, 1);
            if (counted.kind == MAL_COMPLETION_NORMAL) count = counted.value;
        }
        mal_gc_unroot(&args_root);
        if (vm->completion.kind != MAL_COMPLETION_THROW && (!mal_ops_is_number(count)
                || mal_ops_to_number(count) == 0)) {
            node_fs_stat_watcher_stop(state);
        }
    }
    mal_gc_unroot(&root);
    return undefined;
}

static MalValue node_fs_export_realpath(
    MalVm *vm, MalObject *fn_proto, const char *name, bool sync) {
    MalNativeFunctionCallback callback = sync ? node_fs_job_sync : node_fs_job_callback;
    MalValue roots[] = {
        sync ? node_fs_make_fn(vm, fn_proto, name, 2, node_fs_realpath_sync)
            : node_fs_make_job_fn(vm, fn_proto, name, 3, callback, NODE_FS_JOB_REALPATH,
                mal_value_new_undefined()),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = node_fs_make_job_fn(vm, fn_proto, "", sync ? 2 : 3, callback, NODE_FS_JOB_REALPATH_NATIVE, mal_value_new_undefined());
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), "native", roots[1],
        NODE_FS_VISIBLE);
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_export(
    MalVm *vm, MalObject *fn_proto, const char *name, const MalValue *protos) {
    for (usize i = 0; i < countof(node_fs_job_exports); i++) {
        if (strcmp(name, node_fs_job_exports[i].name) != 0) continue;
        NodeFsJobKind kind = node_fs_job_exports[i].kind;
        bool stats = kind == NODE_FS_JOB_LSTAT || kind == NODE_FS_JOB_FSTAT;
        return node_fs_make_job_fn(vm, fn_proto, name, node_fs_job_exports[i].arity,
            node_fs_job_exports[i].sync ? node_fs_job_sync : node_fs_job_callback, (i32) kind,
            stats ? protos[0] : mal_value_new_undefined());
    }
    if (strcmp(name, "readvSync") == 0 || strcmp(name, "writevSync") == 0) {
        return node_fs_make_job_fn(vm, fn_proto, name, 3, node_fs_vector_sync,
            (i32) (name[0] == 'r' ? NODE_FS_JOB_READV : NODE_FS_JOB_WRITEV),
            mal_value_new_undefined());
    }
    if (strcmp(name, "realpath") == 0 || strcmp(name, "realpathSync") == 0) {
        return node_fs_export_realpath(vm, fn_proto, name, strcmp(name, "realpathSync") == 0);
    }
    if (strcmp(name, "watch") == 0) return node_fs_make_fn(vm, fn_proto, name, 3, node_fs_watch);
    if (strcmp(name, "watchFile") == 0) return node_fs_make_fn_slot(vm, fn_proto, name, 3, node_fs_watch_file, protos[0]);
    if (strcmp(name, "unwatchFile") == 0) return node_fs_make_fn(vm, fn_proto, name, 2, node_fs_unwatch_file);
    if (strcmp(name, "writeFile") == 0 || strcmp(name, "appendFile") == 0) {
        bool append = strcmp(name, "appendFile") == 0;
        return node_fs_make_job_fn(vm, fn_proto, name, 4, node_fs_write_file_callback,
            (i32) (MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE
                | (append ? MAL_POSIX_OPEN_APPEND : MAL_POSIX_OPEN_TRUNCATE)),
            mal_value_new_undefined());
    }
    if (strcmp(name, "Stats") == 0) {
        return node_fs_make_constructor_slot(
            vm, fn_proto, "Stats", 18, node_fs_stats_constructor, protos[0]);
    }
    if (strcmp(name, "access") == 0) {
        return node_fs_make_regular_fn(vm, fn_proto, "access", 3,
            node_fs_path_callback, NODE_FS_JOB_ACCESS);
    }
    if (strcmp(name, "unlink") == 0) {
        return node_fs_make_regular_fn(vm, fn_proto, "unlink", 2,
            node_fs_path_callback, NODE_FS_JOB_UNLINK);
    }
    if (strcmp(name, "rename") == 0) {
        return node_fs_make_regular_fn(vm, fn_proto, "rename", 3,
            node_fs_path_callback, NODE_FS_JOB_RENAME);
    }
    if (strcmp(name, "accessSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "accessSync", 2, node_fs_access_sync);
    }
    if (strcmp(name, "Dir") == 0) {
        return node_fs_make_constructor_slot(vm, fn_proto, "Dir", 3, node_fs_dir_constructor, protos[2]);
    }
    if (strcmp(name, "Dirent") == 0) {
        return node_fs_make_constructor_slot(
            vm, fn_proto, "Dirent", 3, node_fs_dirent_constructor, protos[1]);
    }
    if (strcmp(name, "opendirSync") == 0 || strcmp(name, "opendir") == 0) {
        bool sync = strcmp(name, "opendirSync") == 0;
        MalValue slots[] = {mal_value_from_i32(NODE_FS_JOB_OPENDIR), protos[2], protos[1]};
        return node_fs_slot_function(vm, name, sync ? 2 : 3,
            sync ? node_fs_job_sync : node_fs_job_callback, slots, countof(slots));
    }
    if (strcmp(name, "existsSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "existsSync", 1, node_fs_exists_sync);
    }
    if (strcmp(name, "readFileSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "readFileSync", 2, node_fs_read_file_sync);
    }
    if (strcmp(name, "writeFileSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "writeFileSync", 3, node_fs_write_file_sync);
    }
    if (strcmp(name, "appendFileSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "appendFileSync", 3, node_fs_append_file_sync);
    }
    if (strcmp(name, "linkSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "linkSync", 2, node_fs_link_sync);
    }
    if (strcmp(name, "readlinkSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "readlinkSync", 2, node_fs_readlink_sync);
    }
    if (strcmp(name, "symlinkSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "symlinkSync", 3, node_fs_symlink_sync);
    }
    if (strcmp(name, "chmodSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "chmodSync", 2, node_fs_chmod_sync);
    }
    if (strcmp(name, "closeSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "closeSync", 1, node_fs_close_sync);
    }
    if (strcmp(name, "openSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "openSync", 3, node_fs_open_sync);
    }
    if (strcmp(name, "readSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "readSync", 5, node_fs_read_sync);
    }
    if (strcmp(name, "unlinkSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "unlinkSync", 1, node_fs_unlink_sync);
    }
    if (strcmp(name, "utimesSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "utimesSync", 3, node_fs_utimes_sync);
    }
    if (strcmp(name, "writeSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "writeSync", 5, node_fs_write_sync);
    }
    if (strcmp(name, "statSync") == 0) {
        return node_fs_make_fn_slot(
            vm, fn_proto, "statSync", 1, node_fs_stat_sync, protos[0]);
    }
    if (strcmp(name, "statfsSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "statfsSync", 1, node_fs_statfs_sync);
    }
    if (strcmp(name, "fstatSync") == 0) {
        return node_fs_make_fn_slot(
            vm, fn_proto, "fstatSync", 1, node_fs_fstat_sync, protos[0]);
    }
    if (strcmp(name, "fsyncSync") == 0) {
        return node_fs_regular_function(vm,
            node_fs_make_fn(vm, fn_proto, "fsyncSync", 1, node_fs_fsync_sync));
    }
    if (strcmp(name, "fdatasyncSync") == 0) {
        return node_fs_regular_function(vm,
            node_fs_make_fn(vm, fn_proto, "fdatasyncSync", 1, node_fs_fdatasync_sync));
    }
    if (strcmp(name, "fsync") == 0 || strcmp(name, "fdatasync") == 0) {
        return node_fs_make_regular_fn(vm, fn_proto, name, 2, node_fs_sync_callback,
            strcmp(name, "fsync") == 0 ? NODE_FS_JOB_FSYNC : NODE_FS_JOB_FDATASYNC);
    }
    if (strcmp(name, "ftruncateSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "ftruncateSync", 1, node_fs_ftruncate_sync);
    }
    if (strcmp(name, "lstatSync") == 0) {
        return node_fs_make_fn_slot(
            vm, fn_proto, "lstatSync", 1, node_fs_lstat_sync, protos[0]);
    }
    static const struct {
        const char *name;
        i32 arity;
        NodeFsJobKind kind;
    } callbacks[] = {
        {"readFile", 3, NODE_FS_JOB_READ_FILE}, {"write", 6, NODE_FS_JOB_WRITE_FD},
        {"stat", 1, NODE_FS_JOB_STAT}, {"readdir", 3, NODE_FS_JOB_READDIR},
        {"readdirSync", 2, NODE_FS_JOB_READDIR}, {"link", 3, NODE_FS_JOB_LINK},
        {"readlink", 3, NODE_FS_JOB_READLINK}, {"symlink", 4, NODE_FS_JOB_SYMLINK},
    };
    for (usize i = 0; i < countof(callbacks); i++) {
        if (strcmp(name, callbacks[i].name) != 0) continue;
        NodeFsJobKind kind = callbacks[i].kind;
        MalValue slots[] = {mal_value_from_i32(kind), kind == NODE_FS_JOB_STAT ? protos[0]
            : kind == NODE_FS_JOB_READDIR ? protos[1] : mal_value_new_undefined()};
        return node_fs_slot_function(vm, name, callbacks[i].arity,
            strcmp(name, "readdirSync") == 0 ? node_fs_job_sync : node_fs_job_callback, slots, countof(slots));
    }
    if (strcmp(name, "cp") == 0) return node_fs_make_fn(vm, fn_proto, "cp", 4, node_fs_cp_callback);
    if (strcmp(name, "cpSync") == 0) return node_fs_make_fn(vm, fn_proto, "cpSync", 3, node_fs_cp_sync);
    if (strcmp(name, "glob") == 0) {
        return node_fs_make_fn_slot(vm, fn_proto, "glob", 3, node_fs_glob_callback, protos[1]);
    }
    if (strcmp(name, "globSync") == 0) {
        return node_fs_make_fn_slot(vm, fn_proto, "globSync", 2, node_fs_glob_sync, protos[1]);
    }
    if (strcmp(name, "renameSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "renameSync", 2, node_fs_rename_sync);
    }
    if (strcmp(name, "mkdtempSync") == 0) {
        return node_fs_regular_function(vm,
            node_fs_make_fn(vm, fn_proto, "mkdtempSync", 2, node_fs_mkdtemp_sync));
    }
    if (strcmp(name, "mkdtemp") == 0) {
        return node_fs_regular_function(vm,
            node_fs_make_fn(vm, fn_proto, "mkdtemp", 3, node_fs_mkdtemp_callback));
    }
    if (strcmp(name, "mkdtempDisposableSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "mkdtempDisposableSync", 2, node_fs_mkdtemp_disposable_sync);
    }
    if (strcmp(name, "rmSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "rmSync", 2, node_fs_rm_sync);
    }
    if (strcmp(name, "rmdirSync") == 0) {
        return node_fs_make_fn(vm, fn_proto, "rmdirSync", 2, node_fs_rmdir_sync);
    }
    return mal_value_new_undefined();
}

static MalValue node_fs_get_promises(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    return vm->intrinsics[MAL_INTRINSIC_NODE_FS_PROMISES_MODULE];
}

static void node_fs_install_promises_slots(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count
) {
    for (i32 index = 0; index < count; index++) {
        if (strcmp(slots[index].name, "promises") == 0) {
            vm->globals[slots[index].slot] = vm->intrinsics[MAL_INTRINSIC_NODE_FS_PROMISES_MODULE];
        }
    }
}

static bool node_fs_ensure_operations(MalVm *vm) {
    if (!mal_value_is_undefined(vm->intrinsics[MAL_INTRINSIC_NODE_FS_MODULE])) return true;
    if (!node_fs_cp_roots_installed) {
        mal_gc_register_root_source(node_fs_cp_scan_drivers, nullptr);
        node_fs_cp_roots_installed = true;
    }
    if (!mal_blocking_jobs_install(vm) || !mal_vm_register_runtime_cleanup(vm, node_fs_cp_free_drivers)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "Could not register node:fs runtime cleanup");
        return false;
    }
    MalObject *obj_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);

    MalValue protos[3];
    for (usize i = 0; i < countof(protos); i++) protos[i] = mal_value_new_undefined();
    MalRootSpan proto_rs;
    mal_gc_root(&proto_rs, protos, countof(protos));

    MalObject *stats_proto = mal_object_new(&vm->heap, obj_proto);
    protos[0] = mal_value_from_object(stats_proto);
    {
        // Node's BigIntStats shares the Stats methods and date accessors.
        MalValue bigint_proto = mal_value_from_object(mal_object_new(&vm->heap, stats_proto));
        MalRootSpan bigint_rs;
        mal_gc_root(&bigint_rs, &bigint_proto, 1);
        mal_intrinsic_define_data(vm, stats_proto, (const byte *) NODE_FS_BIGINT_STATS_KEY,
            bigint_proto, MAL_PROPERTY_NONE);
        mal_gc_unroot(&bigint_rs);
    }
    mal_intrinsic_define_method_n(vm, stats_proto, (const byte *) "isFile", 0, node_fs_is_file);
    mal_intrinsic_define_method_n(
        vm, stats_proto, (const byte *) "isDirectory", 0, node_fs_is_directory);
    mal_intrinsic_define_method_n(
        vm, stats_proto, (const byte *) "isBlockDevice", 0, node_fs_is_block_device);
    mal_intrinsic_define_method_n(vm, stats_proto,
        (const byte *) "isCharacterDevice", 0, node_fs_is_character_device);
    mal_intrinsic_define_method_n(
        vm, stats_proto, (const byte *) "isFIFO", 0, node_fs_is_fifo);
    mal_intrinsic_define_method_n(
        vm, stats_proto, (const byte *) "isSocket", 0, node_fs_is_socket);
    mal_intrinsic_define_method_n(
        vm, stats_proto, (const byte *) "isSymbolicLink", 0,
        node_fs_is_symbolic_link);
    mal_intrinsic_define_accessor_n(vm, stats_proto,
        mal_intrinsic_string_key(vm, (const byte *) "atime"),
        (const byte *) "get", 0, node_fs_get_atime,
        (const byte *) "set", 1, node_fs_set_atime,
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_accessor_n(vm, stats_proto,
        mal_intrinsic_string_key(vm, (const byte *) "mtime"),
        (const byte *) "get", 0, node_fs_get_mtime,
        (const byte *) "set", 1, node_fs_set_mtime,
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_accessor_n(vm, stats_proto,
        mal_intrinsic_string_key(vm, (const byte *) "ctime"),
        (const byte *) "get", 0, node_fs_get_ctime,
        (const byte *) "set", 1, node_fs_set_ctime,
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_accessor_n(vm, stats_proto,
        mal_intrinsic_string_key(vm, (const byte *) "birthtime"),
        (const byte *) "get", 0, node_fs_get_birthtime,
        (const byte *) "set", 1, node_fs_set_birthtime,
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);

    MalObject *dirent_proto = mal_object_new(&vm->heap, obj_proto);
    protos[1] = mal_value_from_object(dirent_proto);
    mal_intrinsic_define_method_n(vm, dirent_proto, (const byte *) "isFile", 0, node_fs_is_file);
    mal_intrinsic_define_method_n(
        vm, dirent_proto, (const byte *) "isDirectory", 0, node_fs_is_directory);
    mal_intrinsic_define_method_n(
        vm, dirent_proto, (const byte *) "isBlockDevice", 0, node_fs_is_block_device);
    mal_intrinsic_define_method_n(vm, dirent_proto,
        (const byte *) "isCharacterDevice", 0, node_fs_is_character_device);
    mal_intrinsic_define_method_n(
        vm, dirent_proto, (const byte *) "isFIFO", 0, node_fs_is_fifo);
    mal_intrinsic_define_method_n(
        vm, dirent_proto, (const byte *) "isSocket", 0, node_fs_is_socket);
    mal_intrinsic_define_method_n(
        vm, dirent_proto, (const byte *) "isSymbolicLink", 0,
        node_fs_is_symbolic_link);

    mal_gc_register_finalizer(MAL_HEAP_NODE_FS_DIR_OBJECT, node_fs_dir_finalize);
    mal_gc_register_tracer(MAL_HEAP_NODE_FS_DIR_OBJECT, node_fs_dir_trace);
    MalObject *dir_proto = mal_object_new(&vm->heap, obj_proto);
    protos[2] = mal_value_from_object(dir_proto);
    mal_intrinsic_define_method_n(vm, dir_proto, "read", 1, node_fs_dir_read);
    mal_intrinsic_define_method_n(vm, dir_proto, "readSync", 0, node_fs_dir_read_sync);
    mal_intrinsic_define_method_n(vm, dir_proto, "close", 1, node_fs_dir_close);
    mal_intrinsic_define_method_n(vm, dir_proto, "closeSync", 0, node_fs_dir_close_sync);
    {
        MalValue iterator = node_fs_make_fn(vm, fn_proto, "[Symbol.asyncIterator]", 0,
            node_fs_dir_async_iterator);
        MalRootSpan iterator_root;
        mal_gc_root(&iterator_root, &iterator, 1);
        MalPropertyDesc descriptor = mal_intrinsic_data_desc(iterator,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(dir_proto,
            mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &descriptor);
        mal_gc_unroot(&iterator_root);
    }
    // The full installer fills the stream entries in place to preserve export order.
    static const char *names[] = {
        "Dir", "Dirent", "ReadStream", "WriteStream", "createWriteStream", "opendir",
#ifdef __APPLE__
        "lchmod", "lchmodSync",
#endif
        "opendirSync", "readv", "readvSync", "statfs", "writev", "writevSync",
        "Stats", "access", "accessSync", "appendFile", "appendFileSync", "chmod", "chmodSync",
        "chown", "chownSync", "close", "closeSync", "copyFile", "copyFileSync", "cp", "cpSync",
        "createReadStream", "exists", "existsSync", "fchmod", "fchmodSync", "fchown",
        "fchownSync", "fdatasync", "fdatasyncSync", "fstat", "fstatSync", "fsync", "fsyncSync",
        "ftruncate", "ftruncateSync", "futimes", "futimesSync", "glob", "globSync", "lchown", "lchownSync", "link",
        "linkSync", "lstat", "lstatSync", "lutimes", "lutimesSync", "mkdir", "mkdirSync",
        "mkdtemp", "mkdtempDisposableSync", "mkdtempSync", "open", "openSync", "read", "readFile", "readFileSync",
        "readlink", "readlinkSync", "readSync", "readdir", "readdirSync", "realpath",
        "realpathSync", "rename", "renameSync", "rm", "rmSync", "rmdir", "rmdirSync", "statSync",
        "stat", "statfsSync", "symlink", "symlinkSync", "truncate", "truncateSync", "unlink",
        "unlinkSync", "unwatchFile", "utimes", "utimesSync", "watch", "watchFile", "write", "writeFile",
        "writeFileSync", "writeSync",
    };
    MalValue module = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan module_root;
    mal_gc_root(&module_root, &module, 1);
    for (usize i = 0; i < countof(names); i++) {
        MalValue value = node_fs_export(vm, fn_proto, names[i], protos);
        MalRootSpan value_root;
        mal_gc_root(&value_root, &value, 1);
        mal_intrinsic_define_data(vm, mal_value_to_object(module),
            (const byte *) names[i], value, NODE_FS_VISIBLE);
        mal_gc_unroot(&value_root);
    }
    mal_intrinsic_define_data(vm, mal_value_to_object(module),
        "FileReadStream", mal_value_new_undefined(), NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(module),
        "FileWriteStream", mal_value_new_undefined(), NODE_FS_VISIBLE);
    MalValue constants = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    MalRootSpan constants_root;
    mal_gc_root(&constants_root, &constants, 1);
    usize constant_count;
    const MalPosixFsConstant *constant_table = mal_posix_fs_constants(&constant_count);
    for (usize i = 0; i < constant_count; i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(constants),
            (const byte *) constant_table[i].name,
            mal_value_from_f64((f64) constant_table[i].value), MAL_PROPERTY_ENUMERABLE);
    }
    mal_intrinsic_define_data(vm, mal_value_to_object(module),
        (const byte *) "constants", constants, MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_getter(vm, mal_value_to_object(module), "promises", "get",
        node_fs_get_promises, MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&constants_root);
    vm->intrinsics[MAL_INTRINSIC_NODE_FS_MODULE] = module;
    mal_gc_unroot(&module_root);
    mal_gc_unroot(&proto_rs);
    return true;
}

typedef struct NodeFsStreamExport {
    const char *name;
    const char *alias;
    const char *factory;
    MalIntrinsic prototype;
    MalNativeFunctionCallback create;
} NodeFsStreamExport;

static const NodeFsStreamExport node_fs_read_stream = {
    "ReadStream", "FileReadStream", "createReadStream",
    MAL_INTRINSIC_NODE_READABLE_PROTOTYPE, node_fs_create_read_stream,
};

static const NodeFsStreamExport node_fs_write_stream = {
    "WriteStream", "FileWriteStream", "createWriteStream",
    MAL_INTRINSIC_NODE_WRITABLE_PROTOTYPE, node_fs_create_write_stream,
};

static MalValue node_fs_stream_pending_getter(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue fd = mal_value_new_undefined();
    if (!mal_vm_get_property(vm, self, mal_intrinsic_static_string_key(vm, (const byte *) "fd"), &fd)) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(mal_value_is_null(fd));
}

static void node_fs_add_stream_export(MalVm *vm, const NodeFsStreamExport *stream) {
    MalObject *module = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_FS_MODULE]);
    MalPropertyLookup previous = mal_object_get_own(
        module, mal_intrinsic_string_key(vm, (const byte *) stream->name));
    if (previous.present && !mal_value_is_undefined(previous.desc.value)) return;

    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[stream->prototype]))), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_intrinsic_define_getter(vm, mal_value_to_object(roots[0]), (const byte *) "pending",
        (const byte *) "get pending", node_fs_stream_pending_getter, MAL_PROPERTY_CONFIGURABLE);
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    roots[1] = node_fs_make_fn_slot(vm, fn_proto, stream->factory, 2, stream->create, roots[0]);
    mal_intrinsic_define_data(vm, module, (const byte *) stream->factory, roots[1], NODE_FS_VISIBLE);
    roots[1] = node_fs_make_constructor_slot(vm, fn_proto, stream->name, 2, stream->create, roots[0]);
    mal_intrinsic_define_data(vm, module, (const byte *) stream->name, roots[1], NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, module, (const byte *) stream->alias, roots[1], NODE_FS_VISIBLE);
    mal_gc_unroot(&root);
}

/* The stream prototype behind the module's stream exports, read from whichever export
 * still holds this file's function. */
static MalValue node_fs_stream_export_prototype(MalVm *vm, const NodeFsStreamExport *stream) {
    MalObject *module = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_FS_MODULE]);
    const char *names[] = {stream->name, stream->alias, stream->factory};
    for (usize i = 0; i < countof(names); i++) {
        MalPropertyLookup found = mal_object_get_own(module, mal_intrinsic_string_key(vm, names[i]));
        if (found.present && mal_value_is_native_function_object(found.desc.value)
            && mal_native_function_object_callback(mal_value_to_native_function_object(
                found.desc.value)) == stream->create) {
            return mal_native_function_object_get_slot(
                mal_value_to_native_function_object(found.desc.value), 0);
        }
    }
    return mal_value_new_undefined();
}

/* FileHandle.createReadStream and createWriteStream open fs streams over
 * `{...options, fd: this}`. Like Node's internal streams they ignore a patched fs module:
 * slot 0 keeps the stream prototype, slot 1 says which stream. */
static MalValue node_fs_file_handle_create_stream(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) new_target;
    MalNativeFunctionObject *method = mal_value_to_native_function_object(callee);
    const NodeFsStreamExport *stream = mal_value_to_boolean(
        mal_native_function_object_get_slot(method, 1)) ? &node_fs_write_stream : &node_fs_read_stream;
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined(), receiver};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (mal_value_is_undefined(mal_native_function_object_get_slot(method, 0))) {
        mal_host_install_node_stream(vm, nullptr, 0, nullptr);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        node_fs_add_stream_export(vm, stream);
        roots[0] = node_fs_stream_export_prototype(vm, stream);
        if (mal_value_is_undefined(roots[0])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The node:fs stream exports were replaced before FileHandle used them");
            goto done;
        }
        mal_native_function_object_set_slot(method, 0, roots[0]);
    }
    roots[1] = mal_vm_op_clone_object(vm, argc > 0 ? args[0] : mal_value_new_undefined(), 1);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    node_fs_stream_set(vm, roots[1], "fd", roots[2]);
    roots[0] = mal_value_new_undefined();
    result = stream->create(vm, mal_value_new_undefined(), roots, 2, mal_value_new_undefined(), callee);
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_fs_file_handle_read_lines(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee
) {
    (void) new_target; (void) callee;
    enum { INPUT, OPTIONS, INTERFACE, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalCompletion input = node_fs_call_method(vm, receiver, "createReadStream", args,
        argc < 1 ? argc : 1);
    if (input.kind == MAL_COMPLETION_THROW) goto done;
    roots[INPUT] = input.value;
    roots[INTERFACE] = mal_node_readline_interface(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[OPTIONS] = mal_value_from_object(mal_intrinsic_new_object(vm));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[OPTIONS]), "input", roots[INPUT],
        NODE_FS_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[OPTIONS]), "crlfDelay",
        mal_value_from_f64(INFINITY), NODE_FS_VISIBLE);
    MalCompletion lines = mal_vm_construct_value(vm, roots[INTERFACE], &roots[OPTIONS], 1);
    if (lines.kind == MAL_COMPLETION_THROW) vm->completion = lines;
    else result = lines.value;
done:
    mal_gc_unroot(&root);
    return result;
}

MalValue mal_node_fs_descriptor_read_stream(MalVm *vm, int fd) {
    if (!node_fs_ensure_operations(vm)) return mal_value_new_undefined();
    mal_host_install_node_stream(vm, nullptr, 0, nullptr);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    node_fs_add_stream_export(vm, &node_fs_read_stream);
    MalValue roots[] = {node_fs_stream_export_prototype(vm, &node_fs_read_stream),
        mal_value_new_null(), mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (mal_value_is_undefined(roots[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The node:fs stream exports were replaced before a descriptor stream used them");
    } else {
        node_fs_stream_set(vm, roots[2], "fd", mal_value_from_i32(fd));
        node_fs_stream_set(vm, roots[2], "autoClose", mal_value_new_boolean(false));
        roots[3] = node_fs_make_fn_slot(vm,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            node_fs_read_stream.name, 2, node_fs_read_stream.create, roots[0]);
        result = node_fs_read_stream.create(vm, mal_value_new_undefined(), roots + 1, 2,
            mal_value_new_undefined(), roots[3]);
    }
    mal_gc_unroot(&root);
    return result;
}

void mal_host_install_node_fs_read_stream(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    if (!node_fs_ensure_operations(vm)) return;
    mal_host_install_node_stream(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    node_fs_add_stream_export(vm, &node_fs_read_stream);
    mal_node_module_export(vm, slots, count, vm->intrinsics[MAL_INTRINSIC_NODE_FS_MODULE]);
}

void mal_host_install_node_fs_read_file(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) launch;
    MalValue installed = vm->intrinsics[MAL_INTRINSIC_NODE_FS_MODULE];
    if (!mal_value_is_undefined(installed)) {
        mal_node_module_export(vm, slots, count, installed);
        return;
    }
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = node_fs_make_fn(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        "readFileSync", 2, node_fs_read_file_sync);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), "readFileSync",
        roots[1], NODE_FS_VISIBLE);
    mal_node_module_export(vm, slots, count, roots[0]);
    mal_gc_unroot(&root);
}

void mal_host_install_node_fs_named(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) launch;
    if (!node_fs_ensure_operations(vm)) return;
    // Keep the module private until the full installer can publish its stream exports.
    for (i32 index = 0; index < count; index++) {
        MalKey key = mal_intrinsic_string_key(vm, (const byte *) slots[index].name);
        MalObject *module = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_FS_MODULE]);
        MalPropertyLookup property = mal_object_get_own(module, key);
        if (property.present) vm->globals[slots[index].slot] = property.desc.value;
    }
}

void mal_host_install_node_fs(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    if (!mal_node_module_install_cached(vm, "node:fs", slots, count)) {
        if (!node_fs_ensure_operations(vm)) return;
        mal_host_install_node_stream(vm, nullptr, 0, launch);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        node_fs_add_stream_export(vm, &node_fs_read_stream);
        node_fs_add_stream_export(vm, &node_fs_write_stream);
        // Capture the implementations before public export mutation can replace them.
        mal_host_install_node_fs_promises(vm, nullptr, 0, launch);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        MAL_NODE_MODULE_PUBLISH(vm, "node:fs", slots, count,
            vm->intrinsics[MAL_INTRINSIC_NODE_FS_MODULE], node_fs);
    }
    node_fs_install_promises_slots(vm, slots, count);
}

// The stream methods reach node:stream, readline, web streams and through them Fetch,
// so they are the only FileHandle members that need those components linked.
static void node_fs_file_handle_define_streams(
    MalVm *vm, MalObject *file_handle_proto, MalValue *scratch) {
    static const struct {
        const char *name;
        MalNativeFunctionCallback callback;
        bool write;
    } stream_methods[] = {
        {"readLines", node_fs_file_handle_read_lines, false},
        {"readableWebStream", node_fs_file_handle_readable_web_stream, false},
        {"createReadStream", node_fs_file_handle_create_stream, false},
        {"createWriteStream", node_fs_file_handle_create_stream, true},
    };
    for (usize i = 0; i < countof(stream_methods); i++) {
        MalValue method_slots[] = {
            mal_value_new_undefined(), mal_value_new_boolean(stream_methods[i].write)};
        *scratch = node_fs_slot_function(vm, stream_methods[i].name, 0,
            stream_methods[i].callback, method_slots, countof(method_slots));
        mal_intrinsic_define_data(vm, file_handle_proto, stream_methods[i].name, *scratch,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
}

typedef void NodeFsFileHandleStreams(MalVm *vm, MalObject *file_handle_proto, MalValue *scratch);

static void node_fs_promises_install(MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch, NodeFsFileHandleStreams *define_streams) {
    if (mal_node_module_install_cached(vm, "node:fs/promises", slots, count)) return;
    if (!node_fs_ensure_operations(vm)) return;
    mal_host_install_node_events(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    mal_gc_register_finalizer(
        MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT, node_fs_file_handle_finalize);
    mal_gc_register_tracer(MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT, node_fs_file_handle_trace);

    enum { MODULE, VALUE, PROMISES, FILE_HANDLE, STATS, DIR, DIRENT, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    roots[MODULE] = vm->intrinsics[MAL_INTRINSIC_NODE_FS_MODULE];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[PROMISES] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalObject *async_proto =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ASYNC_FUNCTION_PROTOTYPE]);
    // The callback functions carry the shared Stats, Dir and Dirent prototypes.
    if (!mal_vm_get_property(vm, roots[MODULE], mal_intrinsic_string_key(vm, "stat"),
            &roots[VALUE])) goto done;
    roots[STATS] = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(roots[VALUE]), 1);
    if (!mal_vm_get_property(vm, roots[MODULE], mal_intrinsic_string_key(vm, "opendir"),
            &roots[VALUE])) goto done;
    roots[DIR] = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(roots[VALUE]), 1);
    roots[DIRENT] = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(roots[VALUE]), 2);

    roots[FILE_HANDLE] = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE])));
    MalObject *file_handle_proto = mal_value_to_object(roots[FILE_HANDLE]);
    mal_intrinsic_define_getter(vm, file_handle_proto,
        (const byte *) "fd", (const byte *) "get fd",
        node_fs_file_handle_fd_getter, MAL_PROPERTY_CONFIGURABLE);
    static const u32 write_flags = MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE;
    static const struct {
        const char *name;
        i32 arity;
        NodeFsJobKind kind;
        u32 flags;
    } methods[] = {
        {"appendFile", 2, NODE_FS_JOB_WRITE, write_flags | MAL_POSIX_OPEN_APPEND},
        {"chmod", 1, NODE_FS_JOB_FCHMOD, 0},
        {"chown", 2, NODE_FS_JOB_FCHOWN, 0},
        {"datasync", 0, NODE_FS_JOB_FDATASYNC, 0},
        {"sync", 0, NODE_FS_JOB_FSYNC, 0},
        {"read", 4, NODE_FS_JOB_READ, 0},
        {"readv", 2, NODE_FS_JOB_READV, 0},
        {"readFile", 1, NODE_FS_JOB_READ_FILE, 0},
        {"stat", 1, NODE_FS_JOB_FSTAT, 0},
        {"truncate", 0, NODE_FS_JOB_FTRUNCATE, 0},
        {"utimes", 2, NODE_FS_JOB_FUTIMES, 0},
        {"write", 4, NODE_FS_JOB_WRITE_FD, 0},
        {"writev", 2, NODE_FS_JOB_WRITEV, 0},
        {"writeFile", 2, NODE_FS_JOB_WRITE, write_flags | MAL_POSIX_OPEN_TRUNCATE},
    };
    for (usize i = 0; i < countof(methods); i++) {
        MalValue method_slots[] = {
            mal_value_from_i32((i32) methods[i].kind),
            methods[i].kind == NODE_FS_JOB_FSTAT ? roots[STATS] : mal_value_new_undefined(),
            mal_value_from_i32((i32) methods[i].flags),
        };
        roots[VALUE] = mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots_arity(&vm->heap, async_proto,
                mal_intrinsic_ascii(vm, methods[i].name), methods[i].arity,
                node_fs_file_handle_method, method_slots, countof(method_slots)));
        mal_native_function_object_set_async(mal_value_to_native_function_object(roots[VALUE]));
        mal_intrinsic_define_data(vm, file_handle_proto, methods[i].name, roots[VALUE],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    roots[VALUE] = node_fs_make_fn(vm, async_proto, "[Symbol.asyncDispose]", 0,
        node_fs_file_handle_async_dispose);
    mal_native_function_object_set_async(mal_value_to_native_function_object(roots[VALUE]));
    {
        MalPropertyDesc descriptor = mal_intrinsic_data_desc(roots[VALUE],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(file_handle_proto,
            mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_DISPOSE), &descriptor);
    }
    if (define_streams != nullptr) define_streams(vm, file_handle_proto, &roots[VALUE]);

    // Promise functions settle when their blocking job completes, like the callbacks.
    static const struct {
        const char *name;
        i32 arity;
        NodeFsJobKind kind;
        u32 flags;
    } jobs[] = {
        {"appendFile", 3, NODE_FS_JOB_WRITE, write_flags | MAL_POSIX_OPEN_APPEND},
        {"chmod", 2, NODE_FS_JOB_CHMOD, 0},
#ifdef __APPLE__
        {"lchmod", 2, NODE_FS_JOB_LCHMOD, 0},
#endif
        {"link", 2, NODE_FS_JOB_LINK, 0},
        {"lstat", 1, NODE_FS_JOB_LSTAT, 0},
        {"mkdir", 2, NODE_FS_JOB_MKDIR, 0},
        {"opendir", 3, NODE_FS_JOB_OPENDIR, 0},
        {"readFile", 2, NODE_FS_JOB_READ_FILE, 0},
        {"readlink", 2, NODE_FS_JOB_READLINK, 0},
        {"readdir", 2, NODE_FS_JOB_READDIR, 0},
        {"realpath", 2, NODE_FS_JOB_REALPATH_NATIVE, 0},
        {"rm", 2, NODE_FS_JOB_RM, 0},
        {"rmdir", 2, NODE_FS_JOB_RMDIR, 0},
        {"stat", 1, NODE_FS_JOB_STAT, 0},
        {"symlink", 3, NODE_FS_JOB_SYMLINK, 0},
        {"utimes", 3, NODE_FS_JOB_UTIMES, 0},
        {"writeFile", 3, NODE_FS_JOB_WRITE, write_flags | MAL_POSIX_OPEN_TRUNCATE},
        {"open", 3, NODE_FS_JOB_OPEN, 0},
        {"chown", 3, NODE_FS_JOB_CHOWN, 0},
        {"copyFile", 3, NODE_FS_JOB_COPY_FILE, 0},
        {"lchown", 3, NODE_FS_JOB_LCHOWN, 0},
        {"lutimes", 3, NODE_FS_JOB_LUTIMES, 0},
        {"statfs", 1, NODE_FS_JOB_STATFS, 0},
        {"truncate", 1, NODE_FS_JOB_TRUNCATE, 0},
    };
    for (usize index = 0; index < countof(jobs); index++) {
        NodeFsJobKind kind = jobs[index].kind;
        MalValue job_slots[] = {
            mal_value_from_i32((i32) kind),
            kind == NODE_FS_JOB_STAT || kind == NODE_FS_JOB_LSTAT ? roots[STATS]
                : kind == NODE_FS_JOB_READDIR ? roots[DIRENT]
                : kind == NODE_FS_JOB_OPENDIR ? roots[DIR]
                : kind == NODE_FS_JOB_OPEN || kind == NODE_FS_JOB_WRITE ? roots[FILE_HANDLE]
                : mal_value_new_undefined(),
            kind == NODE_FS_JOB_OPENDIR ? roots[DIRENT] : mal_value_from_i32((i32) jobs[index].flags),
        };
        roots[VALUE] = mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots_arity(&vm->heap, async_proto,
                mal_intrinsic_ascii(vm, jobs[index].name), jobs[index].arity,
                kind == NODE_FS_JOB_READ_FILE ? node_fs_promises_read_file
                    : kind == NODE_FS_JOB_WRITE ? node_fs_promises_write_file : node_fs_job_promise,
                job_slots, countof(job_slots)));
        mal_native_function_object_set_async(mal_value_to_native_function_object(roots[VALUE]));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[PROMISES]), jobs[index].name,
            roots[VALUE], NODE_FS_VISIBLE);
    }

    roots[VALUE] = node_fs_make_fn(vm, async_proto, "cp", 3, node_fs_cp_promise);
    mal_native_function_object_set_async(mal_value_to_native_function_object(roots[VALUE]));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[PROMISES]), "cp", roots[VALUE],
        NODE_FS_VISIBLE);
    roots[VALUE] = node_fs_make_fn_slot(vm, fn_proto, "glob", 2, node_fs_glob, roots[DIRENT]);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[PROMISES]), "glob", roots[VALUE],
        NODE_FS_VISIBLE);

    static const struct {
        const char *name;
        i32 arity;
        NodeFsJobKind kind;
    } paths[] = {
        {"access", 1, NODE_FS_JOB_ACCESS},
        {"unlink", 1, NODE_FS_JOB_UNLINK},
        {"rename", 2, NODE_FS_JOB_RENAME},
    };
    for (usize index = 0; index < countof(paths); index++) {
        MalValue kind = mal_value_from_i32((i32) paths[index].kind);
        roots[VALUE] = mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots_arity(&vm->heap, async_proto,
                mal_intrinsic_ascii(vm, paths[index].name), paths[index].arity,
                node_fs_path_promise, &kind, 1));
        mal_native_function_object_set_async(mal_value_to_native_function_object(roots[VALUE]));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[PROMISES]), paths[index].name,
            roots[VALUE], NODE_FS_VISIBLE);
    }

    roots[VALUE] = node_fs_make_fn(vm, async_proto, "mkdtemp", 2, node_fs_mkdtemp_promise);
    mal_native_function_object_set_async(mal_value_to_native_function_object(roots[VALUE]));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[PROMISES]), "mkdtemp", roots[VALUE],
        NODE_FS_VISIBLE);
    roots[VALUE] = node_fs_make_fn(vm, async_proto, "mkdtempDisposable", 2,
        node_fs_mkdtemp_disposable_promise);
    mal_native_function_object_set_async(mal_value_to_native_function_object(roots[VALUE]));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[PROMISES]), "mkdtempDisposable",
        roots[VALUE], NODE_FS_VISIBLE);
    roots[VALUE] = node_fs_make_fn(vm, fn_proto, "watch", 1, node_fs_watch_promise);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[PROMISES]), "watch", roots[VALUE],
        NODE_FS_VISIBLE);
    if (!mal_vm_get_property(vm, roots[MODULE], mal_intrinsic_string_key(vm, "constants"),
            &roots[VALUE])) goto done;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[PROMISES]), "constants", roots[VALUE],
        NODE_FS_VISIBLE);

    vm->intrinsics[MAL_INTRINSIC_NODE_FS_PROMISES_MODULE] = roots[PROMISES];
    MAL_NODE_MODULE_PUBLISH(vm, "node:fs/promises", slots, count, roots[PROMISES], node_fs_promises);
done:
    mal_gc_unroot(&root);
}

void mal_host_install_node_fs_promises(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    node_fs_promises_install(vm, slots, count, launch, node_fs_file_handle_define_streams);
}

// The compiler selects this installer only when no code in the image can name a
// FileHandle stream method. A complete install that later finds the module cached
// therefore cannot be observed missing them.
void mal_host_install_node_fs_promises_core(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    node_fs_promises_install(vm, slots, count, launch, nullptr);
}
