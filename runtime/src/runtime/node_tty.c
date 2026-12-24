#include <errno.h>
#include <limits.h>
#include <math.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <termios.h>
#include <unistd.h>

/* Capture the ioctl request before defaults.h wraps sizeof; Darwin defines
 * TIOCGWINSZ in terms of sizeof and expands it at its use site. */
enum { MAL_TIOCGWINSZ = TIOCGWINSZ };

#include "node_tty.h"
#include "node_module.h"
#include "node_buffer.h"
#include "node_readline.h"

#include "array_object.h"
#include "array_buffer_object.h"
#include "builtin_data_view.h"
#include "microtask.h"
#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "object.h"
#include "posix_signal.h"
#include "property_store.h"
#include "value.h"
#include "value_ops.h"
#include "vm_ops.h"
#include "workers.h"

#define TTY_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

typedef struct MalNodeTtySize {
    i32 columns;
    i32 rows;
    bool available;
} MalNodeTtySize;

static bool tty_fd_value(MalValue value, int *fd) {
    if (!mal_ops_is_number(value)) {
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || trunc(number) != number || number < 0 || number > INT_MAX) {
        return false;
    }
    *fd = (int) number;
    return true;
}

static MalNodeTtySize tty_size(int fd) {
    struct winsize size;
    if (ioctl(fd, MAL_TIOCGWINSZ, &size) != 0) {
        return (MalNodeTtySize) {0};
    }
    return (MalNodeTtySize) {
        .columns = (i32) size.ws_col,
        .rows = (i32) size.ws_row,
        .available = true,
    };
}

static MalValue tty_isatty(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm;
    (void) receiver;
    (void) new_target;
    (void) callee;
    int fd;
    return mal_value_new_boolean(
        argc > 0 && tty_fd_value(args[0], &fd) && isatty(fd) == 1);
}

static bool tty_receiver_fd(MalVm *vm, MalValue receiver, int *fd) {
    if (!mal_value_is_object(receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "TTY stream method called on incompatible receiver");
        return false;
    }
    MalValue value;
    if (!mal_vm_get_property(
            vm, receiver, mal_intrinsic_string_key(vm, (const byte *) "fd"), &value)) {
        return false;
    }
    if (!tty_fd_value(value, fd)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "TTY stream has an invalid file descriptor");
        return false;
    }
    return true;
}

static i32 tty_color_depth(void) {
    const char *no_color = getenv("NO_COLOR");
    const char *term = getenv("TERM");
    const char *color_term = getenv("COLORTERM");
    if (no_color != nullptr || (term != nullptr && strcmp(term, "dumb") == 0)) {
        return 1;
    }
    if (color_term != nullptr
        && (strcmp(color_term, "truecolor") == 0 || strcmp(color_term, "24bit") == 0)) {
        return 24;
    }
    if (term != nullptr && strstr(term, "256color") != nullptr) {
        return 8;
    }
    return term != nullptr && *term != '\0' ? 4 : 1;
}

static MalValue tty_get_color_depth(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm;
    (void) receiver;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    return mal_value_from_i32(tty_color_depth());
}

static MalValue tty_has_colors(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    (void) receiver;
    i32 count = 16;
    if (argc > 0 && !mal_value_is_undefined(args[0])) {
        if (!mal_ops_is_number(args[0])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The color count must be a number");
            return mal_value_new_undefined();
        }
        f64 number = mal_ops_number_as_f64(args[0]);
        if (!isfinite(number) || trunc(number) != number || number < 2
            || number > 16777216) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "The color count must be an integer between 2 and 16777216");
            return mal_value_new_undefined();
        }
        count = (i32) number;
    }
    return mal_value_new_boolean(count <= (1 << tty_color_depth()));
}

static MalValue tty_get_window_size(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    int fd;
    if (!tty_receiver_fd(vm, receiver, &fd)) {
        return mal_value_new_undefined();
    }
    MalNodeTtySize size = tty_size(fd);
    MalValue result =
        mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 2));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    MalArrayObject *array = mal_value_to_array_object(result);
    mal_array_object_store(array,
        mal_key_index(0),
        size.available ? mal_value_from_i32(size.columns) : mal_value_new_undefined());
    mal_array_object_store(array,
        mal_key_index(1),
        size.available ? mal_value_from_i32(size.rows) : mal_value_new_undefined());
    mal_gc_unroot(&root);
    return result;
}

/*
 * The mode a terminal had before setRawMode left it, which setRawMode(false) puts back,
 * as libuv's uv_tty_set_mode does. Termios state belongs to the device, so the table is
 * process-wide. A terminal still raw at exit, or when SIGINT or SIGTERM ends the
 * process, gets its mode back as Node's ResetStdio gives it, so the shell is usable.
 */
typedef struct MalTtyMode {
    int fd;
    // Set once `original` holds the mode to restore; the restore reads only those.
    _Atomic(bool) raw;
    struct termios original;
} MalTtyMode;

static MalTtyMode tty_modes[8];
static _Atomic(i32) tty_mode_count;
static pthread_mutex_t tty_mode_lock = PTHREAD_MUTEX_INITIALIZER;
static bool tty_exit_restore_registered;
static bool tty_signal_restore_registered;

static int tty_set_attributes(int fd, int when, const struct termios *mode) {
    int result;
    do {
        result = tcsetattr(fd, when, mode);
    } while (result != 0 && errno == EINTR);
    return result;
}

/* Async-signal-safe: it runs from atexit and from the SIGINT and SIGTERM handler. */
static void tty_restore_modes(void) {
    int saved_errno = errno;
    // A background job changing its terminal's mode would stop on SIGTTOU.
    sigset_t blocked;
    sigset_t previous;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGTTOU);
    pthread_sigmask(SIG_BLOCK, &blocked, &previous);
    i32 count = atomic_load_explicit(&tty_mode_count, memory_order_acquire);
    for (i32 i = 0; i < count; i++) {
        if (atomic_exchange_explicit(&tty_modes[i].raw, false, memory_order_acq_rel)) {
            (void) tty_set_attributes(tty_modes[i].fd, TCSANOW, &tty_modes[i].original);
        }
    }
    pthread_sigmask(SIG_SETMASK, &previous, nullptr);
    errno = saved_errno;
}

/* The entry of `fd`, else a free one; the caller holds the lock. */
static MalTtyMode *tty_mode_entry(int fd) {
    i32 count = atomic_load_explicit(&tty_mode_count, memory_order_relaxed);
    MalTtyMode *unused = nullptr;
    for (i32 i = 0; i < count; i++) {
        if (tty_modes[i].fd == fd) return &tty_modes[i];
        if (unused == nullptr && !atomic_load_explicit(&tty_modes[i].raw, memory_order_relaxed)) {
            unused = &tty_modes[i];
        }
    }
    if (unused == nullptr && count < (i32) countof(tty_modes)) {
        unused = &tty_modes[count];
        atomic_store_explicit(&tty_mode_count, count + 1, memory_order_release);
    }
    if (unused != nullptr) unused->fd = fd;
    return unused;
}

/* libuv's UV_TTY_MODE_RAW, applied to the mode the terminal had before. */
static bool tty_enter_raw(MalTtyMode *entry) {
    struct termios raw;
    if (tcgetattr(entry->fd, &entry->original) != 0) return false;
    raw = entry->original;
    raw.c_iflag &= (tcflag_t) ~(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
    raw.c_oflag |= ONLCR;
    raw.c_cflag |= CS8;
    raw.c_lflag &= (tcflag_t) ~(ECHO | ICANON | IEXTEN | ISIG);
    raw.c_cc[VMIN] = 1;
    raw.c_cc[VTIME] = 0;
    // Marked first, so a signal that ends the process mid-change still restores.
    atomic_store_explicit(&entry->raw, true, memory_order_release);
    if (tty_set_attributes(entry->fd, TCSADRAIN, &raw) == 0) return true;
    atomic_store_explicit(&entry->raw, false, memory_order_release);
    return false;
}

static bool tty_set_mode(int fd, bool raw) {
    pthread_mutex_lock(&tty_mode_lock);
    MalTtyMode *entry = tty_mode_entry(fd);
    bool ok = entry != nullptr;
    if (ok && raw != atomic_load_explicit(&entry->raw, memory_order_acquire)) {
        if (raw) {
            ok = tty_enter_raw(entry);
        } else {
            ok = tty_set_attributes(fd, TCSADRAIN, &entry->original) == 0;
            if (ok) atomic_store_explicit(&entry->raw, false, memory_order_release);
        }
    }
    if (ok && raw && !tty_exit_restore_registered) {
        tty_exit_restore_registered = atexit(tty_restore_modes) == 0;
    }
    pthread_mutex_unlock(&tty_mode_lock);
    // Signal dispositions belong to the main thread.
    if (ok && raw && !tty_signal_restore_registered && !mal_workers_is_worker()) {
        mal_host_signal_before_default_exit(tty_restore_modes);
        tty_signal_restore_registered = true;
    }
    return ok;
}

static MalValue tty_set_raw_mode(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    int fd;
    if (!tty_receiver_fd(vm, receiver, &fd)) {
        return mal_value_new_undefined();
    }
    bool enabled = argc > 0 && mal_value_to_boolean(args[0]);
    if (!tty_set_mode(fd, enabled)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "Failed to update TTY mode");
        return mal_value_new_undefined();
    }
    mal_object_set(mal_value_to_object(receiver),
        mal_intrinsic_string_key(vm, (const byte *) "isRaw"),
        mal_value_new_boolean(enabled));
    return receiver;
}

static MAL_ISOLATE_LOCAL const MalNodeTtyReading *tty_reading;

void mal_node_tty_set_reading(const MalNodeTtyReading *reading) {
    tty_reading = reading;
}

static MalValue tty_ref(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    tty_reading->set_referenced(vm, receiver, true);
    return receiver;
}

static MalValue tty_unref(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    tty_reading->set_referenced(vm, receiver, false);
    return receiver;
}

static MalValue tty_stream_construct(
    MalVm *vm, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee, bool readable) {
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            readable ? "Class constructor ReadStream cannot be invoked without 'new'"
                     : "Class constructor WriteStream cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    int fd;
    if (argc < 1 || !tty_fd_value(args[0], &fd)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "The file descriptor must be a non-negative integer");
        return mal_value_new_undefined();
    }
    if (isatty(fd) != 1) {
        struct stat descriptor;
        if (fstat(fd, &descriptor) != 0) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "TTY initialization failed: uv_tty_init returned EBADF (bad file descriptor)",
                "ERR_TTY_INIT_FAILED");
            return MAL_VALUE_UNDEFINED;
        }
        if (!S_ISFIFO(descriptor.st_mode) && !S_ISSOCK(descriptor.st_mode)) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "TTY initialization failed: uv_tty_init returned EINVAL (invalid argument)",
                "ERR_TTY_INIT_FAILED");
            return MAL_VALUE_UNDEFINED;
        }
    }

    MalValue instance;
    if (readable && tty_reading != nullptr) {
        instance = tty_reading->open(vm, fd, new_target);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return mal_value_new_undefined();
        }
    } else {
        MalObject *prototype =
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
        MalValue prototype_value = mal_vm_function_prototype(vm, new_target);
        if (!mal_value_is_object(prototype_value)) {
            prototype_value = mal_vm_function_prototype(vm, callee);
        }
        if (mal_value_is_object(prototype_value)) {
            prototype = mal_value_to_object(prototype_value);
        }
        instance = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    }
    MalRootSpan root;
    mal_gc_root(&root, &instance, 1);
    MalObject *object = mal_value_to_object(instance);
    mal_intrinsic_define_data(
        vm, object, (const byte *) "fd", mal_value_from_i32(fd), TTY_VISIBLE);
    mal_intrinsic_define_data(vm, object, (const byte *) "isTTY",
        mal_value_new_boolean(true), TTY_VISIBLE);
    if (readable) {
        mal_intrinsic_define_data(vm, object, (const byte *) "isRaw",
            mal_value_new_boolean(false), TTY_VISIBLE);
    } else {
        MalNodeTtySize size = tty_size(fd);
        mal_intrinsic_define_data(vm, object, (const byte *) "columns",
            size.available ? mal_value_from_i32(size.columns)
                           : mal_value_new_undefined(),
            TTY_VISIBLE);
        mal_intrinsic_define_data(vm, object, (const byte *) "rows",
            size.available ? mal_value_from_i32(size.rows)
                           : mal_value_new_undefined(),
            TTY_VISIBLE);
    }
    mal_gc_unroot(&root);
    return instance;
}

static MalValue tty_write_complete(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    MalValue callback = mal_native_function_object_get_slot(task, 1);
    MalValue error = mal_native_function_object_get_slot(task, 2);
    if (mal_value_is_callable(callback)) {
        mal_vm_call_value(vm, callback, mal_value_new_undefined(),
            mal_value_is_undefined(error) ? nullptr : &error,
            mal_value_is_undefined(error) ? 0 : 1);
    }
    if (!mal_value_is_undefined(error) && vm->completion.kind != MAL_COMPLETION_THROW) {
        MalValue stream = mal_native_function_object_get_slot(task, 0);
        MalValue emit;
        MalValue arguments[] = {
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "error")), error,
        };
        MalRootSpan root;
        mal_gc_root(&root, arguments, countof(arguments));
        if (mal_vm_get_property(vm, stream,
                mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_EMIT), &emit)) {
            mal_vm_call_value(vm, emit, stream, arguments, 2);
        }
        mal_gc_unroot(&root);
    }
    return mal_value_new_undefined();
}

MalValue mal_node_fd_stream_write(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    if (argc < 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The \"chunk\" argument is required");
        return mal_value_new_undefined();
    }

    int fd;
    if (!tty_receiver_fd(vm, self, &fd)) return mal_value_new_undefined();

    MalValue callback = argc > 1 && mal_value_is_callable(args[1]) ? args[1]
        : argc > 2 ? args[2] : mal_value_new_undefined();
    if (!mal_value_is_undefined(callback) && !mal_value_is_callable(callback)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Write callback must be a function");
        return mal_value_new_undefined();
    }
    byte *owned = nullptr;
    const byte *bytes;
    usize length = 0;
    if (mal_value_is_string(args[0])) {
        if (argc > 1 && mal_value_is_string(args[1])
            && !mal_node_buffer_encoding_is_known(args[1])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Unknown write encoding");
            return mal_value_new_undefined();
        }
        owned = mal_node_buffer_decode_string(vm, args[0],
            argc > 1 && mal_value_is_string(args[1]) ? args[1] : mal_value_new_undefined(), &length);
        if (owned == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        bytes = owned;
    } else if (mal_value_is_typed_array_object(args[0])) {
        MalBufferSourceSpan span;
        if (mal_buffer_source_span(args[0], &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid write buffer");
            return mal_value_new_undefined();
        }
        bytes = mal_buffer_source_span_private(&span, &owned);
        length = span.length;
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Write chunk must be a string or Uint8Array");
        return mal_value_new_undefined();
    }
    if (bytes == nullptr && length > 0) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    /* `console` writes through the stream's buffer; flushing it first keeps the
     * program's output in the order it wrote it. */
    if (fd == STDOUT_FILENO || fd == STDERR_FILENO)
        fflush(fd == STDOUT_FILENO ? stdout : stderr);
    int write_error = 0;
    usize offset = 0;
    while (offset < length) {
        ssize_t written = write(fd, bytes + offset, length - offset);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) {
            write_error = errno;
            break;
        }
        offset += (usize) written;
    }
    free(owned);
    MalValue roots[] = {self, callback, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (write_error != 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, strerror(write_error));
        roots[2] = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL,
            .value = mal_value_new_undefined()};
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "code",
            mal_value_from_string(mal_intrinsic_ascii(vm, write_error == EPIPE ? "EPIPE" : "EIO")),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    if (write_error != 0 || mal_value_is_callable(callback)) {
        roots[3] = mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) "writeComplete"),
                tty_write_complete, roots, 3));
        mal_vm_enqueue_next_tick(vm, roots[3]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_boolean(write_error == 0);
}

static MalValue tty_cursor_call(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalNativeFunctionCallback operation) {
    MalValue parameters[] = {receiver, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    if (argc > 3) argc = 3;
    for (i32 i = 0; i < argc; i++) parameters[i + 1] = args[i];
    return operation(vm, MAL_VALUE_UNDEFINED, parameters, argc + 1, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED);
}

#define TTY_CURSOR_METHOD(name) \
    static MalValue tty_##name(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, \
        MalValue new_target, MalValue callee) { \
        (void) new_target; (void) callee; \
        return tty_cursor_call(vm, receiver, args, argc, mal_node_readline_##name); \
    }
TTY_CURSOR_METHOD(cursor_to)
TTY_CURSOR_METHOD(move_cursor)
TTY_CURSOR_METHOD(clear_line)
TTY_CURSOR_METHOD(clear_screen_down)
#undef TTY_CURSOR_METHOD

void mal_node_tty_define_cursor_methods(MalVm *vm, MalObject *stream) {
    mal_intrinsic_define_method_n(vm, stream, "cursorTo", 3, tty_cursor_to);
    mal_intrinsic_define_method_n(vm, stream, "moveCursor", 3, tty_move_cursor);
    mal_intrinsic_define_method_n(vm, stream, "clearLine", 2, tty_clear_line);
    mal_intrinsic_define_method_n(vm, stream, "clearScreenDown", 1, tty_clear_screen_down);
}

static MalValue tty_read_stream(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    return tty_stream_construct(vm, args, argc, new_target, callee, true);
}

static MalValue tty_write_stream(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    return tty_stream_construct(vm, args, argc, new_target, callee, false);
}

static MalValue tty_new_function(
    MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback) {
    return mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback));
}

static void tty_initialize_constructor(
    MalVm *vm, MalValue constructor_value, MalValue prototype_value) {
    MalNativeFunctionObject *constructor =
        mal_value_to_native_function_object(constructor_value);
    mal_native_function_object_set_constructor(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor,
        (const byte *) "prototype", prototype_value, MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(prototype_value),
        (const byte *) "constructor", constructor_value,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

void mal_host_install_node_tty(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:tty", slots, count)) return;
    enum {
        TTY_ISATTY,
        TTY_READ_STREAM,
        TTY_WRITE_STREAM,
        TTY_DEFAULT,
        TTY_READ_PROTOTYPE,
        TTY_WRITE_PROTOTYPE,
        TTY_VALUE_COUNT,
    };
    MalValue values[TTY_VALUE_COUNT];
    for (usize i = 0; i < countof(values); i++) {
        values[i] = mal_value_new_undefined();
    }
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));

    MalObject *object_prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalObject *read_parent = object_prototype;
    if (tty_reading != nullptr) {
        MalValue parent = tty_reading->prototype_parent(vm);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&root);
            return;
        }
        read_parent = mal_value_to_object(parent);
    }
    values[TTY_READ_PROTOTYPE] =
        mal_value_from_object(mal_object_new(&vm->heap, read_parent));
    values[TTY_WRITE_PROTOTYPE] =
        mal_value_from_object(mal_object_new(&vm->heap, object_prototype));
    values[TTY_ISATTY] = tty_new_function(vm, "isatty", 1, tty_isatty);
    values[TTY_READ_STREAM] =
        tty_new_function(vm, "ReadStream", 1, tty_read_stream);
    values[TTY_WRITE_STREAM] =
        tty_new_function(vm, "WriteStream", 1, tty_write_stream);
    tty_initialize_constructor(
        vm, values[TTY_READ_STREAM], values[TTY_READ_PROTOTYPE]);
    tty_initialize_constructor(
        vm, values[TTY_WRITE_STREAM], values[TTY_WRITE_PROTOTYPE]);

    mal_intrinsic_define_method_n(vm,
        mal_value_to_object(values[TTY_READ_PROTOTYPE]),
        (const byte *) "setRawMode", 1, tty_set_raw_mode);
    if (tty_reading != nullptr) {
        // net.Socket's, which Node's ReadStream extends.
        mal_intrinsic_define_method_n(vm,
            mal_value_to_object(values[TTY_READ_PROTOTYPE]),
            (const byte *) "ref", 0, tty_ref);
        mal_intrinsic_define_method_n(vm,
            mal_value_to_object(values[TTY_READ_PROTOTYPE]),
            (const byte *) "unref", 0, tty_unref);
    }
    mal_intrinsic_define_method_n(vm,
        mal_value_to_object(values[TTY_WRITE_PROTOTYPE]),
        (const byte *) "getColorDepth", 1, tty_get_color_depth);
    mal_intrinsic_define_method_n(vm,
        mal_value_to_object(values[TTY_WRITE_PROTOTYPE]),
        (const byte *) "hasColors", 1, tty_has_colors);
    mal_intrinsic_define_method_n(vm,
        mal_value_to_object(values[TTY_WRITE_PROTOTYPE]),
        (const byte *) "getWindowSize", 0, tty_get_window_size);

    MalObject *write = mal_value_to_object(values[TTY_WRITE_PROTOTYPE]);
    mal_intrinsic_define_method_n(vm, write, "write", 1, mal_node_fd_stream_write);
    mal_node_tty_define_cursor_methods(vm, write);
    mal_intrinsic_define_data(vm, write, "isTTY", mal_value_new_boolean(true), TTY_VISIBLE);

    values[TTY_DEFAULT] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *namespace = mal_value_to_object(values[TTY_DEFAULT]);
    mal_intrinsic_define_data(vm, namespace, (const byte *) "isatty",
        values[TTY_ISATTY], TTY_VISIBLE);
    mal_intrinsic_define_data(vm, namespace, (const byte *) "ReadStream",
        values[TTY_READ_STREAM], TTY_VISIBLE);
    mal_intrinsic_define_data(vm, namespace, (const byte *) "WriteStream",
        values[TTY_WRITE_STREAM], TTY_VISIBLE);

    mal_node_module_publish(vm, "node:tty", slots, count, values[TTY_DEFAULT]);
    mal_gc_unroot(&root);
}

MalValue mal_node_tty_read_stream(MalVm *vm, int fd) {
    mal_host_install_node_tty(vm, nullptr, 0, nullptr);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalValue roots[] = {mal_node_module_get_cached(vm, "node:tty"), mal_value_new_undefined(),
        mal_value_from_i32(fd)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (mal_vm_get_property(vm, roots[0],
            mal_intrinsic_string_key(vm, (const byte *) "ReadStream"), &roots[1])) {
        MalCompletion stream = mal_vm_construct_value(vm, roots[1], roots + 2, 1);
        if (stream.kind == MAL_COMPLETION_THROW) vm->completion = stream;
        else result = stream.value;
    }
    mal_gc_unroot(&root);
    return result;
}
