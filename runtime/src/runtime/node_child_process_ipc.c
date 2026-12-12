#include "node_child_process_ipc.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

#include "array_object.h"
#include "ascii.h"
#include "builtin_json.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "host.h"
#include "microtask.h"
#include "node_events.h"
#include "node_module.h"
#include "object_ops.h"
#include "reactor.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm_ops.h"
#include "web_host_timer.h"

#define IPC_INLINE_WRITE_BYTES 384

typedef struct IpcWrite {
    byte *bytes;
    usize length;
    usize offset;
    MalValue callback;
    struct IpcWrite *next;
} IpcWrite;

typedef struct IpcMessage {
    MalValue value;
    struct IpcMessage *next;
} IpcMessage;

typedef struct IpcChannel {
    MalVm *vm;
    MalValue target;
    MalValue control;
    int fd;
    bool referenced;
    bool explicit_ref;
    bool *parent_disconnect;
    bool closing;
    bool readable;
    bool writable;
    MalOp read_op;
    MalOp write_op;
    byte *partial;
    usize length;
    usize capacity;
    IpcWrite *writes;
    IpcWrite *writes_tail;
    IpcWrite inline_write;
    byte inline_bytes[IPC_INLINE_WRITE_BYTES];
    usize queued_bytes;
    IpcMessage *messages;
    IpcMessage *messages_tail;
    struct IpcChannel *next;
    struct IpcChannel *ready_next;
} IpcChannel;

static MAL_ISOLATE_LOCAL IpcChannel *channels;
static MAL_ISOLATE_LOCAL IpcChannel *ready_head;
static MAL_ISOLATE_LOCAL IpcChannel *ready_tail;
static MAL_ISOLATE_LOCAL bool (*child_drain)(MalVm *vm);
static MAL_ISOLATE_LOCAL bool prefer_child;

static IpcChannel *ipc_find(MalVm *vm, MalValue object) {
    for (IpcChannel *c = channels; c; c = c->next)
        if (c->vm == vm && (c->target == object || c->control == object)) return c;
    return nullptr;
}

static void ipc_scan(MalVm *vm, void *data) {
    (void) data;
    for (IpcChannel *c = channels; c; c = c->next) {
        if (c->vm != vm) continue;
        mal_gc_mark_value(c->target);
        mal_gc_mark_value(c->control);
        for (IpcWrite *w = c->writes; w; w = w->next) mal_gc_mark_value(w->callback);
        for (IpcMessage *m = c->messages; m; m = m->next) mal_gc_mark_value(m->value);
    }
}

static void ipc_set(MalVm *vm, MalValue target, const char *name, MalValue value) {
    mal_intrinsic_define_data(vm, mal_value_to_object(target), (const byte *) name, value,
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_WRITABLE);
}


static void ipc_emit_message(MalVm *vm, MalValue target, const char *event, MalValue message) {
    MalValue args[] = {mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) event)), message, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, args, 3);
    MalValue emit;
    if (mal_vm_get_property(vm, target, mal_intrinsic_string_key(vm, "emit"), &emit))
        mal_vm_call_value(vm, emit, target, args, 3);
    mal_gc_unroot(&root);
}

static void ipc_tick(MalVm *vm, void *event, MalValue pair, bool rejected) {
    (void) rejected;
    MalValue target, value;
    MalArrayObject *args = mal_value_to_array_object(pair);
    mal_array_object_dense_get(args, 0, &target);
    mal_array_object_dense_get(args, 1, &value);
    if (!event) {
        mal_vm_call_value(vm, target, MAL_VALUE_UNDEFINED, &value, 1);
    } else if (strcmp(event, "disconnect") == 0 || strcmp(event, "error") == 0) {
        mal_node_events_emit_named(vm, target, event, mal_value_is_undefined(value) ? nullptr : &value);
    } else if (strcmp(event, "message") == 0 && !mal_node_events_listener_count(vm, target, "message")) {
        IpcChannel *c = ipc_find(vm, target);
        if (!c) return;
        IpcMessage *m = malloc(sizeof(*m));
        if (!m) { mal_vm_throw_allocation_error(vm); return; }
        *m = (IpcMessage) {.value = value};
        if (c->messages_tail) c->messages_tail->next = m;
        else c->messages = m;
        c->messages_tail = m;
    } else {
        ipc_emit_message(vm, target, event, value);
    }
}

// Only the JS pair crosses the checkpoint. Teardown can free the channel first.
static void ipc_queue_tick(MalVm *vm, MalValue target, const char *event, MalValue value) {
    MalValue args[] = {target, value};
    MalRootSpan root;
    mal_gc_root(&root, args, 2);
    MalValue pair = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), args, 2));
    mal_vm_enqueue_next_tick_job(vm, ipc_tick, (void *) event, pair);
    mal_gc_unroot(&root);
}

static void ipc_replay(MalVm *vm, void *data, MalValue target, bool rejected) {
    (void) data; (void) rejected;
    IpcChannel *c;
    while ((c = ipc_find(vm, target)) && c->messages && mal_node_events_listener_count(vm, target, "message")) {
        IpcMessage *m = c->messages;
        MalRootSpan root;
        mal_gc_root(&root, &m->value, 1);
        c->messages = m->next;
        if (!c->messages) c->messages_tail = nullptr;
        ipc_emit_message(vm, target, "message", m->value);
        mal_gc_unroot(&root);
        free(m);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    }
}

static MalValue ipc_new_listener(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    IpcChannel *c = ipc_find(vm, self);
    if (c && c->messages && argc && mal_value_is_string(args[0])
        && mal_string_equals_ascii(mal_value_to_string(args[0]), "message"))
        mal_vm_enqueue_next_tick_job(vm, ipc_replay, nullptr, self);
    return MAL_VALUE_UNDEFINED;
}

static void ipc_reference(IpcChannel *c, bool referenced) {
    if (referenced == c->referenced) return;
    if (c->read_op.active) mal_host(c->vm)->reactor.unreferenced_ops += referenced ? -1 : 1;
    if (c->write_op.active) mal_host(c->vm)->reactor.unreferenced_ops += referenced ? -1 : 1;
    c->referenced = referenced;
}

void mal_ipc_process_listeners_changed(MalVm *vm, MalValue process) {
    IpcChannel *c = ipc_find(vm, process);
    if (c && !c->explicit_ref)
        ipc_reference(c, c->writes || mal_node_events_listener_count(vm, process, "message")
            || mal_node_events_listener_count(vm, process, "disconnect"));
}

static MalValue ipc_ref(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    IpcChannel *c = ipc_find(vm, self);
    if (c) {
        c->explicit_ref = true;
        ipc_reference(c, mal_value_is_truthy(mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0)));
    }
    return MAL_VALUE_UNDEFINED;
}

static void ipc_queue_ready(IpcChannel *c) {
    if (ready_tail) ready_tail->ready_next = c;
    else ready_head = c;
    ready_tail = c;
}

static void ipc_unqueue(IpcChannel *c) {
    IpcChannel **link = &ready_head;
    IpcChannel *previous = nullptr;
    while (*link && *link != c) { previous = *link; link = &(*link)->ready_next; }
    if (!*link) return;
    *link = c->ready_next;
    if (ready_tail == c) ready_tail = previous;
    c->ready_next = nullptr;
}

static void ipc_read_ready(void *data) {
    IpcChannel *c = data;
    if (!c->referenced) mal_host(c->vm)->reactor.unreferenced_ops--;
    if (!c->writable) ipc_queue_ready(c);
    c->readable = true;
}

static void ipc_write_ready(void *data) {
    IpcChannel *c = data;
    if (!c->referenced) mal_host(c->vm)->reactor.unreferenced_ops--;
    if (!c->readable) ipc_queue_ready(c);
    c->writable = true;
}

static bool ipc_arm(IpcChannel *c, bool write) {
    MalOp *op = write ? &c->write_op : &c->read_op;
    if (op->active || (write ? c->writable : c->readable)) return true;
    *op = (MalOp) {.fd = c->fd, .interest = write ? MAL_IO_WRITE : MAL_IO_READ,
        .waker = {.fn = write ? ipc_write_ready : ipc_read_ready, .data = c}};
    if (!mal_reactor_add_op(&mal_host(c->vm)->reactor, op)) return false;
    if (!c->referenced) mal_host(c->vm)->reactor.unreferenced_ops++;
    return true;
}

static void ipc_free(IpcChannel *c) {
    MalReactor *r = &mal_host(c->vm)->reactor;
    if (!c->referenced) r->unreferenced_ops -= c->read_op.active + c->write_op.active;
    mal_reactor_cancel_op(r, &c->read_op);
    mal_reactor_cancel_op(r, &c->write_op);
    if (c->readable || c->writable) ipc_unqueue(c);
    close(c->fd);
    IpcChannel **link = &channels;
    while (*link != c) link = &(*link)->next;
    *link = c->next;
    while (c->writes) {
        IpcWrite *w = c->writes;
        c->writes = w->next;
        if (w != &c->inline_write) free(w);
    }
    while (c->messages) {
        IpcMessage *m = c->messages;
        c->messages = m->next;
        free(m);
    }
    free(c->partial);
    free(c);
}

void mal_ipc_dispose(MalVm *vm, MalValue target) {
    IpcChannel *c = ipc_find(vm, target);
    if (c) ipc_free(c);
}

static void ipc_cleanup(MalVm *vm) {
    IpcChannel *next;
    for (IpcChannel *c = channels; c; c = next) {
        next = c->next;
        if (c->vm == vm) ipc_free(c);
    }
}

static void ipc_disconnect_state(IpcChannel *c) {
    c->closing = true;
    ipc_set(c->vm, c->target, "connected", mal_value_new_boolean(false));
    ipc_set(c->vm, c->target, "channel", mal_value_new_null());
}

static void ipc_finish(IpcChannel *c) {
    if (!c->closing) ipc_disconnect_state(c);
    ipc_queue_tick(c->vm, c->target, "disconnect", MAL_VALUE_UNDEFINED);
    ipc_free(c);
}

static MalValue ipc_disconnect(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    IpcChannel *c = ipc_find(vm, self);
    if (!c || c->closing) {
        MalValue error = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "IPC channel is already disconnected", "ERR_IPC_DISCONNECTED");
        mal_node_events_emit_named(vm, self, "error", &error);
    } else {
        if (c->parent_disconnect) *c->parent_disconnect = true;
        ipc_disconnect_state(c);
        if (!c->writes && !c->length) ipc_finish(c);
    }
    return MAL_VALUE_UNDEFINED;
}

static void ipc_write_done(IpcChannel *c, IpcWrite *w, int error) {
    MalValue result = mal_value_new_null();
    if (error) {
        const char *code = error == ECONNRESET ? "ECONNRESET" : "EPIPE";
        result = mal_node_plain_code_error(c->vm, MAL_INTRINSIC_ERROR_PROTOTYPE, error == ECONNRESET ? "write ECONNRESET" : "write EPIPE", code);
    }
    if (mal_value_is_callable(w->callback)) ipc_queue_tick(c->vm, w->callback, nullptr, result);
    else if (error) ipc_queue_tick(c->vm, c->target, "error", result);
    c->queued_bytes -= w->length - w->offset;
    c->writes = w->next;
    if (!c->writes) c->writes_tail = nullptr;
    if (w != &c->inline_write) free(w);
}

static void ipc_flush(IpcChannel *c, bool deferred) {
    while (c->writes) {
        IpcWrite *w = c->writes;
#ifdef MSG_NOSIGNAL
        const int flags = MSG_NOSIGNAL;
#else
        const int flags = 0;
#endif
        ssize_t n = send(c->fd, w->bytes + w->offset, w->length - w->offset, flags);
        if (n > 0) {
            w->offset += (usize) n;
            c->queued_bytes -= (usize) n;
            if (w->offset == w->length) {
                bool callback = mal_value_is_callable(w->callback);
                ipc_write_done(c, w, 0);
                // Each asynchronous write completion gives its callback a tick checkpoint.
                if (deferred && callback && c->writes && ipc_arm(c, true)) return;
            }
        } else if (n < 0 && errno == EINTR) {
            continue;
        } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) && ipc_arm(c, true)) {
            if (!c->explicit_ref) ipc_reference(c, true);
            return;
        } else {
            ipc_write_done(c, w, n == 0 ? EPIPE : errno);
        }
    }
    if (!c->parent_disconnect) mal_ipc_process_listeners_changed(c->vm, c->target);
}

static MalValue ipc_send(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue handle = argc > 1 ? args[1] : MAL_VALUE_UNDEFINED;
    MalValue callback = argc > 3 ? args[3] : MAL_VALUE_UNDEFINED;
    if (mal_value_is_callable(handle)) { callback = handle; handle = MAL_VALUE_UNDEFINED; }
    else if (argc > 2 && mal_value_is_callable(args[2])) callback = args[2];
    else if (argc > 2 && !mal_value_is_undefined(args[2])
        && (!mal_value_is_object(args[2]) || mal_value_is_array_object(args[2]))) {
        mal_node_throw_invalid_arg_type(vm, "options", "of type object", args[2]);
        return MAL_VALUE_UNDEFINED;
    }
    IpcChannel *c = ipc_find(vm, self);
    if (!c || c->closing) goto closed;
    MalValue message = argc ? args[0] : MAL_VALUE_UNDEFINED;
    if (mal_value_is_undefined(message)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The \"message\" argument must be specified", "ERR_MISSING_ARGS");
        return MAL_VALUE_UNDEFINED;
    }
    if (mal_value_is_callable(message) || !(mal_value_is_object(message) || mal_value_is_null(message)
        || mal_value_is_string(message) || mal_ops_is_number(message) || mal_value_is_boolean(message))) {
        mal_node_throw_invalid_arg_type(vm, "message", "one of type string, object, number, or boolean", message);
        return MAL_VALUE_UNDEFINED;
    }
    if (mal_value_is_truthy(handle)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "This handle type cannot be sent", "ERR_INVALID_HANDLE_TYPE");
        return MAL_VALUE_UNDEFINED;
    }
    MalValue json = mal_builtin_json_stringify_intrinsic(vm, message);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    // toJSON can send again or disconnect this endpoint.
    c = ipc_find(vm, self);
    if (!c || c->closing) goto closed;
    MalString *string;
    if (!mal_vm_to_string(vm, json, &string)) return MAL_VALUE_UNDEFINED;
    IpcWrite *w;
    if (!c->writes && mal_string_length(string) <= (sizeof c->inline_bytes - 1) / 3) {
        // The channel owns the bytes if the first send is partial or would block.
        w = &c->inline_write;
        *w = (IpcWrite) {.bytes = c->inline_bytes};
        mal_string_utf8_encode_into(string, w->bytes, sizeof c->inline_bytes - 1, nullptr, &w->length);
    } else {
        usize length = mal_string_utf8_length(string);
        if (length >= SIZE_MAX - c->queued_bytes || length >= SIZE_MAX - sizeof *w ||
            (w = malloc(sizeof *w + length + 1)) == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return MAL_VALUE_UNDEFINED;
        }
        *w = (IpcWrite) {.bytes = (byte *) (w + 1), .length = length};
        mal_string_utf8_encode_into(string, w->bytes, length, nullptr, nullptr);
    }
    w->bytes[w->length++] = '\n';
    w->callback = callback;
    c->queued_bytes += w->length;
    if (c->writes_tail) c->writes_tail->next = w;
    else c->writes = w;
    c->writes_tail = w;
    if (c->writes == w) ipc_flush(c, false);
    return mal_value_new_boolean(c->queued_bytes < 128 * 1024);

closed:;
    MalValue error = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Channel closed", "ERR_IPC_CHANNEL_CLOSED");
    if (mal_value_is_callable(callback)) ipc_queue_tick(vm, callback, nullptr, error);
    else ipc_queue_tick(vm, self, "error", error);
    return mal_value_new_boolean(false);
}

static bool ipc_append(IpcChannel *c, const byte *data, usize length) {
    if (length > SIZE_MAX - c->length) goto failed;
    usize required = c->length + length;
    if (required > c->capacity) {
        usize cap = c->capacity <= SIZE_MAX / 2 ? c->capacity * 2 : required;
        if (cap < required) cap = required;
        byte *grown = realloc(c->partial, cap);
        if (!grown) goto failed;
        c->partial = grown;
        c->capacity = cap;
    }
    if (length) memcpy(c->partial + c->length, data, length);
    c->length = required;
    return true;
failed:
    mal_vm_throw_allocation_error(c->vm);
    return false;
}

static bool ipc_parse(IpcChannel *c, const byte *data, usize length) {
    MalVm *vm = c->vm;
    while (length) {
        const byte *end = memchr(data, '\n', length);
        if (!end) return ipc_append(c, data, length);
        usize n = (usize) (end - data);
        if (c->length && !ipc_append(c, data, n)) return false;
        MalString *s = mal_string_from_utf8(&vm->heap, c->length ? c->partial : data, c->length ? c->length : n);
        if (!s) { mal_vm_throw_allocation_error(vm); return false; }
        c->length = 0;
        MalValue value = mal_builtin_json_parse_intrinsic(vm, mal_value_from_string(s));
        if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
        MalRootSpan root;
        mal_gc_root(&root, &value, 1);
        const char *event = "message";
        if (mal_value_is_object(value)) {
            MalPropertyLookup cmd = mal_object_get_own_static(vm, mal_value_to_object(value), "cmd");
            if (cmd.present && mal_value_is_string(cmd.desc.value)) {
                MalString *name = mal_value_to_string(cmd.desc.value);
                if (mal_string_length(name) > 5 && mal_string_code_unit_at(name, 0) == 'N'
                    && mal_string_code_unit_at(name, 1) == 'O' && mal_string_code_unit_at(name, 2) == 'D'
                    && mal_string_code_unit_at(name, 3) == 'E' && mal_string_code_unit_at(name, 4) == '_')
                    event = "internalMessage";
            }
        }
        ipc_queue_tick(vm, c->target, event, value);
        mal_gc_unroot(&root);
        data = end + 1;
        length -= n + 1;
    }
    return true;
}

static void ipc_read(IpcChannel *c, bool reaped) {
    byte buffer[65536];
    ssize_t n;
    do { n = read(c->fd, buffer, sizeof(buffer)); } while (n < 0 && errno == EINTR);
    if (n > 0) {
        if (!ipc_parse(c, buffer, (usize) n)) return;
        if (c->closing && !c->length && !c->writes) { ipc_finish(c); return; }
        if (ipc_arm(c, false)) return;
    } else if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) && !reaped && ipc_arm(c, false)) {
        return;
    }
    while (c->writes) ipc_write_done(c, c->writes, EPIPE);
    ipc_finish(c);
}

static bool ipc_drain(MalVm *vm) {
    if (prefer_child && child_drain && child_drain(vm)) {
        prefer_child = false;
        return true;
    }
    IpcChannel *c = ready_head;
    while (c && c->vm != vm) c = c->ready_next;
    if (!c) return !prefer_child && child_drain && child_drain(vm);
    ipc_unqueue(c);
    prefer_child = true;
    if (c->writable) {
        c->writable = false;
        if (c->readable) ipc_queue_ready(c);
        ipc_flush(c, true);
        if (c->closing && !c->writes && !c->length) ipc_finish(c);
    } else {
        c->readable = false;
        ipc_read(c, false);
    }
    return true;
}

void mal_ipc_register_child_drain(bool (*drain)(MalVm *vm)) {
    child_drain = drain;
    mal_host_register_macrotask_drain(ipc_drain, nullptr, MAL_HOST_DRAIN_PRIVATE);
}

bool mal_ipc_peer_exited(MalVm *vm, MalValue target) {
    IpcChannel *c = ipc_find(vm, target);
    if (!c) return false;
    ipc_read(c, true);
    return true;
}

bool mal_ipc_open(MalVm *vm, MalValue target, int fd, bool *parent_disconnect) {
    IpcChannel *c = calloc(1, sizeof(*c));
    if (!c || !mal_vm_register_runtime_cleanup(vm, ipc_cleanup)) {
        free(c);
        close(fd);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    *c = (IpcChannel) {.vm = vm, .target = target, .fd = fd, .parent_disconnect = parent_disconnect,
        .referenced = parent_disconnect != nullptr,
        .control = MAL_VALUE_UNDEFINED, .next = channels};
    channels = c;
    mal_gc_register_root_source(ipc_scan, nullptr);
    c->control = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *control = mal_value_to_object(c->control);
    for (int i = 0; i < 2; i++) {
        const char *name = i ? "ref" : "unref";
        MalValue flag = mal_value_new_boolean(i != 0);
        MalValue method = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) name), 0, ipc_ref, &flag, 1));
        mal_intrinsic_define_data(vm, control, (const byte *) name, method, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    ipc_set(vm, c->control, "fd", mal_value_from_i32(fd));
    ipc_set(vm, target, "connected", mal_value_new_boolean(true));
    ipc_set(vm, target, "channel", c->control);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(target), "send", 4, ipc_send);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(target), "disconnect", 0, ipc_disconnect);
    MalValue args[2] = {mal_value_from_string(mal_intrinsic_ascii(vm, "newListener")), MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, args, 2);
    args[1] = mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "onNewListener"), 1, ipc_new_listener));
    MalValue on;
    if (mal_vm_get_property(vm, target, mal_intrinsic_string_key(vm, "on"), &on))
        mal_vm_call_value(vm, on, target, args, 2);
    mal_gc_unroot(&root);
    c = ipc_find(vm, target);
    if (!c) return vm->completion.kind != MAL_COMPLETION_THROW;
    if (vm->completion.kind != MAL_COMPLETION_THROW && ipc_arm(c, false)) return true;
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Could not watch subprocess IPC");
    ipc_free(c);
    return false;
}

void mal_ipc_inherit(MalVm *vm, MalValue process) {
    const char *setting = getenv("NODE_CHANNEL_FD");
    if (!setting || !mal_host(vm)) return;
    char *end;
    errno = 0;
    long number = strtol(setting, &end, 10);
    bool valid = end != setting && !*end && !errno && number >= 0 && number <= INT_MAX;
    const char *mode = getenv("NODE_CHANNEL_SERIALIZATION_MODE");
    bool json = !mode || strcmp(mode, "json") == 0;
    unsetenv("NODE_CHANNEL_FD");
    unsetenv("NODE_CHANNEL_SERIALIZATION_MODE");
    if (!json) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "Advanced subprocess serialization is not implemented", "ERR_NOT_IMPLEMENTED");
        return;
    }
    int fd = valid ? (int) number : -1;
    int flags = fcntl(fd, F_GETFL);
    if (flags < 0 || fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Invalid inherited subprocess IPC descriptor");
        return;
    }
#ifdef SO_NOSIGPIPE
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
    if (mal_ipc_open(vm, process, fd, nullptr))
        mal_host_register_macrotask_drain(ipc_drain, nullptr, MAL_HOST_DRAIN_PRIVATE);
}
