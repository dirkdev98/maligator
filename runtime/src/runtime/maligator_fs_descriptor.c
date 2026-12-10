#include "maligator_fs.h"

#include <errno.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "array_object.h"
#include "blocking_job.h"
#include "builtin_data_view.h"
#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "node_fs_object.h"
#include "posix_fs.h"
#include "promise_object.h"
#include "utf8.h"
#include "vm_ops.h"

typedef enum FsDescriptorOperation : u32 {
    FS_DESCRIPTOR_OPEN,
    FS_DESCRIPTOR_READ,
    FS_DESCRIPTOR_WRITE,
    FS_DESCRIPTOR_FLUSH,
    FS_DESCRIPTOR_CLOSE,
} FsDescriptorOperation;

/* One read fills at most this many chunks, which stays within one preadv(2) call. */
#define FS_DESCRIPTOR_READ_CHUNKS 16

typedef struct FsDescriptorJob {
    FsDescriptorOperation operation;
    char *path;
    char *parent;
    byte *bytes;
    usize length;
    // A read fills `count` chunk buffers, and a write gathers `count` chunks into `bytes`;
    // `lengths` holds each chunk's length.
    byte **chunks;
    usize *lengths;
    u32 count;
    i64 offset;
    int fd;
    int error;
    u32 flags;
    u32 mode;
    const char *syscall;
    const char *error_path;
    bool create_directories;
} FsDescriptorJob;

static const char *fs_descriptor_syscall(FsDescriptorOperation operation) {
    switch (operation) {
        case FS_DESCRIPTOR_OPEN: return "open";
        case FS_DESCRIPTOR_READ: return "read";
        case FS_DESCRIPTOR_WRITE: return "write";
        case FS_DESCRIPTOR_FLUSH: return "fsync";
        case FS_DESCRIPTOR_CLOSE: return "close";
    }
    return "open";
}

static void fs_descriptor_job_free(void *data) {
    FsDescriptorJob *job = data;
    if (job->fd >= 0 && (job->operation == FS_DESCRIPTOR_OPEN || job->operation == FS_DESCRIPTOR_CLOSE))
        (void) mal_posix_fs_close_fd(job->fd);
    free(job->path);
    free(job->parent);
    free(job->bytes);
    if (job->chunks != nullptr) {
        for (u32 i = 0; i < job->count; i++) free(job->chunks[i]);
        free(job->chunks);
    }
    free(job->lengths);
    free(job);
}

static void fs_descriptor_job_run(void *data) {
    FsDescriptorJob *job = data;
    switch (job->operation) {
        case FS_DESCRIPTOR_OPEN:
            if (job->create_directories) {
                job->error = mal_fs_create_parents(job->path, &job->parent);
                if (job->error != 0) {
                    job->syscall = "mkdir";
                    if (job->parent != nullptr) job->error_path = job->parent;
                    return;
                }
            }
            job->error = mal_posix_fs_open(job->path, job->flags, false, job->mode, &job->fd);
            break;
        case FS_DESCRIPTOR_READ: {
            // Each chunk gets its own buffer, so every chunk JavaScript sees owns its
            // ArrayBuffer, as with one read per chunk.
            MalPosixIoVec vectors[FS_DESCRIPTOR_READ_CHUNKS];
            for (u32 i = 0; i < job->count; i++) {
                job->chunks[i] = malloc(job->lengths[i]);
                if (job->chunks[i] == nullptr) {
                    job->error = ENOMEM;
                    return;
                }
                vectors[i] = (MalPosixIoVec) {.data = job->chunks[i], .length = job->lengths[i]};
            }
            usize read = 0;
            job->error = mal_posix_fs_readv_fd(job->fd, vectors, job->count, true, job->offset, &read);
            if (job->error != 0) return;
            for (u32 i = 0; i < job->count; i++) {
                usize filled = read < job->lengths[i] ? read : job->lengths[i];
                read -= filled;
                if (filled == job->lengths[i]) continue;
                job->lengths[i] = filled;
                if (filled == 0) {
                    free(job->chunks[i]);
                    job->chunks[i] = nullptr;
                    continue;
                }
                // Charge the buffer for the allocation it keeps after a short read.
                byte *trimmed = realloc(job->chunks[i], filled);
                if (trimmed == nullptr) {
                    job->error = ENOMEM;
                    return;
                }
                job->chunks[i] = trimmed;
            }
            break;
        }
        case FS_DESCRIPTOR_WRITE:
            job->error = mal_posix_fs_write_fd(job->fd, job->bytes, job->length, &job->length);
            break;
        case FS_DESCRIPTOR_FLUSH:
            job->error = mal_posix_fs_sync_fd(job->fd);
            break;
        case FS_DESCRIPTOR_CLOSE: {
            int fd = job->fd;
            job->fd = -1;
            if (fd >= 0) job->error = mal_posix_fs_close_fd(fd);
            break;
        }
    }
}

/* The opaque descriptor uses the same heap layout and close-on-sweep contract as
 * Node's FileHandle. Its prototype and operations belong to maligator:fs. */
static void fs_descriptor_finalize(MalHeapHeader *cell) {
    MalNodeFsFileHandleObject *handle = (MalNodeFsFileHandleObject *) cell;
    if (handle->fd >= 0) {
        (void) mal_posix_fs_close_fd(handle->fd);
        handle->fd = -1;
    }
}

static MalValue fs_descriptor_result(MalVm *vm, FsDescriptorJob *job) {
    switch (job->operation) {
        case FS_DESCRIPTOR_OPEN: {
            MalNodeFsFileHandleObject *handle = mal_heap_try_alloc(
                &vm->heap, sizeof(*handle), MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT);
            if (handle == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return mal_value_new_undefined();
            }
            mal_object_init(&vm->heap, &handle->object, MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT, nullptr);
            handle->fd = job->fd;
            job->fd = -1;
            return mal_value_from_heap((MalHeapHeader *) handle);
        }
        case FS_DESCRIPTOR_READ: {
            MalValue roots[] = {mal_value_from_array_object(mal_intrinsic_new_array(vm, 0)),
                mal_value_new_undefined()};
            MalRootSpan root;
            mal_gc_root(&root, roots, countof(roots));
            MalArrayObject *array = mal_value_to_array_object(roots[0]);
            u32 index = 0;
            for (u32 i = 0; i < job->count && job->lengths[i] > 0; i++) {
                byte *bytes = job->chunks[i];
                job->chunks[i] = nullptr;
                roots[1] = mal_fs_take_bytes(vm, bytes, job->lengths[i]);
                if (vm->completion.kind == MAL_COMPLETION_THROW) break;
                mal_array_object_store(array, mal_key_index(index++), roots[1]);
            }
            mal_gc_unroot(&root);
            return roots[0];
        }
        case FS_DESCRIPTOR_WRITE: {
            MalValue lengths = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
            MalRootSpan root;
            mal_gc_root(&root, &lengths, 1);
            MalArrayObject *array = mal_value_to_array_object(lengths);
            for (u32 i = 0; i < job->count; i++)
                mal_array_object_store(array, mal_key_index(i), mal_value_from_f64((f64) job->lengths[i]));
            mal_gc_unroot(&root);
            return lengths;
        }
        case FS_DESCRIPTOR_FLUSH:
        case FS_DESCRIPTOR_CLOSE:
            return mal_value_new_undefined();
    }
    return mal_value_new_undefined();
}

static void fs_descriptor_settle(
    MalVm *vm, void *data, bool cancelled, u32 tag, MalValue values[MAL_BLOCKING_JOB_VALUES]) {
    FsDescriptorJob *job = data;
    bool failed = cancelled || job == nullptr || job->error != 0;
    MalValue result;
    if (cancelled || job == nullptr) {
        result = mal_fs_failure(vm, ECANCELED, fs_descriptor_syscall((FsDescriptorOperation) tag),
            job == nullptr ? nullptr : job->path, nullptr);
    } else if (failed) {
        result = mal_fs_failure(vm, job->error, job->syscall, job->error_path, nullptr);
    } else {
        result = fs_descriptor_result(vm, job);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        result = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        failed = true;
    }
    MalPromiseObject *promise = mal_value_to_promise_object(values[0]);
    if (failed) mal_promise_reject(vm, promise, result);
    else mal_promise_fulfill(vm, promise, result);
}

static MalValue fs_descriptor_start(MalVm *vm, FsDescriptorJob *job, MalValue descriptor) {
    MalValue roots[] = {mal_value_new_undefined(), descriptor};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
    MalBlockingJob blocking = {
        .run = fs_descriptor_job_run,
        .destroy = fs_descriptor_job_free,
        .settle = fs_descriptor_settle,
        .data = job,
        .footprint = sizeof(*job) + job->length
            + job->count * (sizeof(*job->lengths) + sizeof(*job->chunks)) + strlen(job->path) + 1,
        .tag = job->operation,
        // Keep the descriptor alive until the worker has stopped using its fd.
        .values = {roots[0], roots[1]},
    };
    MalBlockingWorkReservation reservation = {0};
    MalBlockingJobStart started = mal_blocking_job_start(vm, &blocking, &reservation);
    if (started != MAL_BLOCKING_JOB_STARTED) {
        mal_blocking_work_reservation_release(&reservation);
        if (started == MAL_BLOCKING_JOB_NO_MEMORY) mal_vm_throw_allocation_error(vm);
        else {
            MalValue failure = mal_fs_failure(vm, EAGAIN, job->syscall, job->path, nullptr);
            if (vm->completion.kind != MAL_COMPLETION_THROW)
                mal_promise_reject(vm, mal_value_to_promise_object(roots[0]), failure);
        }
        fs_descriptor_job_free(job);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[0];
}

enum { FS_OPEN_READ, FS_OPEN_WRITE, FS_OPEN_APPEND };

/* Splits a read of `total` bytes into chunks of `chunk` bytes, the last one shorter. */
static bool fs_descriptor_read_plan(MalVm *vm, f64 offset, f64 chunk, f64 total, FsDescriptorJob *job) {
    if (!(offset >= 0 && offset <= 9007199254740991.0 && chunk >= 1 && chunk <= UINT32_MAX
            && total >= 1 && total <= chunk * FS_DESCRIPTOR_READ_CHUNKS
            && floor(offset) == offset && floor(chunk) == chunk && floor(total) == total)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, (const byte *) "Invalid file range");
        return false;
    }
    u32 count = (u32) ceil(total / chunk);
    job->chunks = calloc(count, sizeof(*job->chunks));
    job->lengths = calloc(count, sizeof(*job->lengths));
    if (job->chunks == nullptr || job->lengths == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    job->count = count;
    job->offset = (i64) offset;
    usize left = (usize) total;
    for (u32 i = 0; i < count; i++) {
        job->lengths[i] = left < (usize) chunk ? left : (usize) chunk;
        left -= job->lengths[i];
        job->length += job->lengths[i];
    }
    return true;
}

/* Copies a writer's batch of chunks into one buffer for a single worker write, and keeps
 * each chunk's length for its own write's result. Nothing here runs user code, so the
 * lengths of the first pass hold for the copy. */
static bool fs_descriptor_gather(MalVm *vm, MalValue chunks, FsDescriptorJob *job) {
    if (!mal_value_is_array_object(chunks)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "write chunks must be an array");
        return false;
    }
    MalArrayObject *array = mal_value_to_array_object(chunks);
    u32 count = mal_array_object_length(array);
    if (count == 0) return true;
    job->lengths = calloc(count, sizeof(*job->lengths));
    if (job->lengths == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    job->count = count;
    usize total = 0;
    for (u32 i = 0; i < count; i++) {
        MalValue chunk = mal_value_new_undefined();
        mal_array_object_dense_get(array, i, &chunk);
        if (mal_value_is_string(chunk)) {
            job->lengths[i] = mal_string_utf8_length(mal_value_to_string(chunk));
        } else {
            MalBufferSourceSpan span;
            MalBufferSourceSpanStatus status = mal_buffer_source_span(chunk, &span);
            if (status != MAL_BUFFER_SOURCE_SPAN_OK) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    status == MAL_BUFFER_SOURCE_SPAN_NOT_BUFFER_SOURCE
                        ? (const byte *) "write data must be a string, an ArrayBuffer or an ArrayBufferView"
                        : (const byte *) "write data is detached or out of bounds");
                return false;
            }
            job->lengths[i] = span.length;
        }
        if (job->lengths[i] > SIZE_MAX - total) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        total += job->lengths[i];
    }
    if (total == 0) return true;
    job->bytes = malloc(total);
    if (job->bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    for (u32 i = 0; i < count; i++) {
        MalValue chunk = mal_value_new_undefined();
        mal_array_object_dense_get(array, i, &chunk);
        byte *target = job->bytes + job->length;
        if (mal_value_is_string(chunk)) {
            usize written = 0;
            mal_string_utf8_encode_into(mal_value_to_string(chunk), target, job->lengths[i], nullptr, &written);
        } else {
            MalBufferSourceSpan span;
            (void) mal_buffer_source_span(chunk, &span);
            mal_buffer_source_span_read(&span, 0, target, span.length);
        }
        job->length += job->lengths[i];
    }
    return true;
}

static MalValue fs_descriptor_operation(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    FsDescriptorOperation operation = (FsDescriptorOperation) mal_value_to_i32(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    MalValue descriptor = argc > 1 && operation != FS_DESCRIPTOR_OPEN ? args[1] : mal_value_new_undefined();
    MalNodeFsFileHandleObject *handle = nullptr;
    if (operation != FS_DESCRIPTOR_OPEN) {
        if (!mal_value_is_heap_type(descriptor, MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "Invalid file descriptor");
            return mal_value_new_undefined();
        }
        handle = (MalNodeFsFileHandleObject *) mal_value_to_heap(descriptor);
        if (handle->fd < 0) {
            if (operation == FS_DESCRIPTOR_CLOSE) return mal_value_new_undefined();
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "File descriptor is closed");
            return mal_value_new_undefined();
        }
    }
    FsDescriptorJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    job->operation = operation;
    job->syscall = fs_descriptor_syscall(operation);
    job->fd = -1;
    job->path = mal_fs_path(vm, argc > 0 ? args[0] : mal_value_new_undefined());
    if (job->path == nullptr) goto failed;
    job->error_path = job->path;
    switch (operation) {
        case FS_DESCRIPTOR_OPEN: {
            int access = argc > 1 && mal_ops_is_number(args[1]) ? (int) mal_ops_number_as_f64(args[1]) : FS_OPEN_READ;
            job->mode = argc > 3 && mal_ops_is_number(args[3]) ? (u32) mal_ops_number_as_f64(args[3]) & 07777 : 0666;
            job->create_directories = argc > 2 && mal_value_is_truthy(args[2]);
            job->flags = access == FS_OPEN_READ ? MAL_POSIX_OPEN_READ
                : MAL_POSIX_OPEN_WRITE | MAL_POSIX_OPEN_CREATE
                    | (access == FS_OPEN_APPEND ? MAL_POSIX_OPEN_APPEND : MAL_POSIX_OPEN_TRUNCATE);
            break;
        }
        case FS_DESCRIPTOR_READ: {
            f64 numbers[3];
            for (i32 i = 0; i < 3; i++)
                numbers[i] = argc > 2 + i && mal_ops_is_number(args[2 + i]) ? mal_ops_number_as_f64(args[2 + i]) : -1;
            if (!fs_descriptor_read_plan(vm, numbers[0], numbers[1], numbers[2], job)) goto failed;
            break;
        }
        case FS_DESCRIPTOR_WRITE:
            if (!fs_descriptor_gather(vm, argc > 2 ? args[2] : mal_value_new_undefined(), job)) goto failed;
            break;
        case FS_DESCRIPTOR_FLUSH:
        case FS_DESCRIPTOR_CLOSE:
            break;
    }
    if (handle != nullptr) {
        job->fd = handle->fd;
        // A queued close owns the fd even if shutdown cancels the worker call.
        if (operation == FS_DESCRIPTOR_CLOSE) handle->fd = -1;
    }
    return fs_descriptor_start(vm, job, descriptor);
failed:
    fs_descriptor_job_free(job);
    return mal_value_new_undefined();
}

void mal_host_install_maligator_internal_fs_descriptor(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) launch;
    if (!mal_blocking_jobs_install(vm)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            (const byte *) "Could not register file descriptor cleanup");
        return;
    }
    mal_gc_register_finalizer(MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT, fs_descriptor_finalize);
    static const struct {
        const char *name;
        FsDescriptorOperation operation;
        i32 length;
    } functions[] = {
        {"openDescriptor", FS_DESCRIPTOR_OPEN, 4},
        {"readChunks", FS_DESCRIPTOR_READ, 5},
        {"writeChunks", FS_DESCRIPTOR_WRITE, 3},
        {"flushDescriptor", FS_DESCRIPTOR_FLUSH, 2},
        {"closeDescriptor", FS_DESCRIPTOR_CLOSE, 2},
    };
    for (i32 i = 0; i < count; i++) {
        for (usize j = 0; j < countof(functions); j++) {
            if (strcmp(slots[i].name, functions[j].name) != 0) continue;
            MalValue operation = mal_value_from_i32((i32) functions[j].operation);
            vm->globals[slots[i].slot] = mal_value_from_native_function_object(
                mal_native_function_object_new_with_slots_arity(&vm->heap,
                    mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                    mal_intrinsic_ascii(vm, (const byte *) slots[i].name), functions[j].length,
                    fs_descriptor_operation, &operation, 1));
            break;
        }
    }
}
