// Portions derived from Node.js lib/net.js, lib/_tls_wrap.js (MIT); see THIRD_PARTY_NOTICES.md.
#include "node_net.h"

#include <arpa/inet.h>
#include <assert.h>
#include <errno.h>
#include <math.h>
#include <netdb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/un.h>
#include <unistd.h>

#include "ascii.h"
#include "builtin_error.h"
#include "async_context.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "host.h"
#include "mal_tls.h"
#include "intrinsics.h"
#include "net.h"
#include "node_buffer.h"
#include "node_dns.h"
#include "node_dns_address.h"
#include "node_http.h"
#include "node_module.h"
#include "node_net_blocklist.h"
#include "node_stream.h"
#include "node_tls.h"
#include "microtask.h"
#include "object.h"
#include "promise_object.h"
#include "object_ops.h"
#include "property_store.h"
#include "tcp.h"
#include "typed_array_object.h"
#include "utf8.h"
#include "array_object.h"
#include "value_ops.h"
#include "vm_ops.h"
#include "web_host_timer.h"

#define NET_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)
#define NET_METHOD (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE)
#define NET_WRITE_SEGMENT (64 * 1024)

typedef struct MalNodeNetWrite {
    u64 token;
    byte *bytes;
    usize length;
    usize offset;
    /* The whole chunk, which Node keeps in writableLength until the write completes. */
    usize charged;
    MalValue callback;
    MalAsyncContext *async_context;
    struct MalNodeNetWrite *next;
} MalNodeNetWrite;

/* What a socket state is found by: its JS socket, its host operation, and the raw socket a TLS wrap took over. */
enum { NET_BY_RECEIVER, NET_BY_OPERATION, NET_BY_TLS_PARENT, NET_INDEXES };

typedef struct MalNodeNetSocketState {
    MalVm *vm;
    MalValue receiver;
    MalAsyncContext *async_context;
    MalAsyncContext *tls_context;
    MalTlsClientConfig *tls_config;
    MalValue tls_options;
    MalValue tls_hostname;
    MalValue tls_parent;
    /* A client sent `tls_hostname` as SNI and reports it as `servername`. */
    bool tls_sni;
    /* Earlier writes belong to the plaintext protocol, including segments still awaiting completion. */
    u64 tls_first_write;
    bool tls_start_requested;
    bool tls_bare;
    bool tls_reused;
#if MAL_REALMS
    MalRealm *realm;
#endif
    MalHostHandle operation;
    MalValue destroy_error;
    MalNativeFunctionObject *idle_timeout;
    /* The accepting net.Server for server-side sockets, else undefined. */
    MalValue server;
    /* What the protocol that handed this connection over still has to learn. */
    void (*closed)(void *);
    void *closed_owner;
    MalNodeNetWrite *write_head;
    MalNodeNetWrite *write_tail;
    MalNodeNetWrite *tls_batch_cursor;
    MalNodeNetWrite *tls_batch_tail;
    usize tls_batch_written;
    MalHostCheckJob tls_completion;
    u64 tls_completed_token;
    /* Owned UTF-8 Unix socket path for pipe connections, else null. */
    char *path;
    MalNodeNetAddress *addresses;
    MalValue lookup_callback;
    MalValue attempt_errors;
    u32 attempt_timeout_ms;
    usize address_count;
    usize address_index;
    /* Node's writableLength: whole chunks still queued or partly written. */
    usize pending_write_bytes;
    usize write_high_water;
    bool write_high_water_read;
    u16 port;
    usize active_segment;
    u64 next_write_token;
    MalNetKeepAlive keep_alive;
    bool copy_reads;
    u64 bytes_read;
    u64 bytes_written;
    bool connected;
    bool resolving;
    bool write_in_flight;
    bool backpressured;
    /* The transport reads nothing until the stream asks for data through _read. A full
     * readable buffer sets it, and so does a connection that opens under a paused stream.
     * pause() alone does not: the peer's end and close must reach a paused socket. */
    bool read_backpressured;
    bool ending;
    bool shutdown_pending;
    bool finish_scheduled;
    bool destroyed;
    bool tls_server;
    bool secure;
    /* A ClientHello waits for SNICallback to pick its context. */
    bool sni_pending;
    bool linked;
    /* The key this state is filed under in each `net_index` table, 0 when unfiled, and its chain link there. */
    u64 index_key[NET_INDEXES];
    struct MalNodeNetSocketState *index_next[NET_INDEXES];
    struct MalNodeNetSocketState *prev;
    struct MalNodeNetSocketState *next;
} MalNodeNetSocketState;

typedef struct MalNodeNetServerState {
    MalVm *vm;
    MalValue receiver;
    MalAsyncContext *async_context;
#if MAL_REALMS
    MalRealm *realm;
#endif
    MalHostHandle operation;
    /* Owned; present for tls.Server, whose accepts start the server TLS role. */
    MalTlsServerConfig *tls_config;
    /* Owned UTF-8 path of a Unix socket listener, else null. */
    char *path;
    u32 connections;
    bool listening;
    bool handle_open;
    /* Until its terminal task drains: the head-only drain needs this state to consume it. */
    bool listener_live;
    bool tls_without_cert;
    MalNodeSniCache *sni_cache;
    struct MalNodeNetServerState *next;
} MalNodeNetServerState;

typedef struct MalNodeNetTls {
    typeof(mal_tls_client_config_free) *free_client_config;
    typeof(mal_tcp_connect_tls_address_start) *connect;
    typeof(mal_tls_server_config_free) *free_server_config;
    typeof(mal_node_sni_cache_free) *free_sni_cache;
    typeof(mal_node_net_tls_config) *server_config;
    bool (*accept)(MalVm *, MalValue, MalNodeNetSocketState *, MalTlsServerConfig *);
    void (*hello)(MalVm *, MalNodeNetSocketState *, MalTcpProgress *);
    void (*describe)(MalVm *, MalNodeNetSocketState *);
    void (*sessions)(MalVm *, MalNodeNetSocketState *, bool emit);
    typeof(mal_tcp_activate_tls) *activate;
    typeof(mal_tcp_tls_feed_owned) *feed_owned;
    typeof(mal_tcp_adopt_tls) *adopt;
} MalNodeNetTls;

static void net_release_client_config(MalVm *vm, MalTlsClientConfig **config) {
    if (*config != nullptr) mal_host(vm)->node_net_tls->free_client_config(config);
}

static void net_release_server_config(MalNodeNetServerState *server) {
    if (server->tls_config == nullptr) return;
    const MalNodeNetTls *tls = mal_host(server->vm)->node_net_tls;
    tls->free_server_config(&server->tls_config);
    tls->free_sni_cache(&server->sni_cache);
}

// Sockets and their root registration belong to this mutator's isolate.
static MAL_ISOLATE_LOCAL MalNodeNetSocketState *net_sockets;
static MAL_ISOLATE_LOCAL bool net_roots_installed;

static void net_set(MalVm *vm, MalValue object, const char *name, MalValue value) {
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    mal_object_set(mal_value_to_object(object), mal_intrinsic_string_key(vm, (const byte *) name), value);
    mal_gc_unroot(&root);
}

/*
 * [[Set]], for a socket's `destroyed`, `readable` and `writable`, which are stream
 * accessors over its states rather than own fields.
 */
static void net_put(MalVm *vm, MalValue object, const char *name, MalValue value) {
    mal_vm_set_property(vm, object, mal_intrinsic_string_key(vm, (const byte *) name), value, object);
}

static bool net_get(
    MalVm *vm, MalValue object, const char *name, MalValue *out) {
    return mal_vm_get_property(
        vm, object, mal_intrinsic_string_key(vm, (const byte *) name), out);
}

static MalCompletion net_call_method(
    MalVm *vm, MalValue receiver, const char *name, const MalValue *args, i32 argc) {
    MalValue roots[] = {
        receiver, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    assert(argc <= 5);
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (i32 i = 0; i < argc; i++) roots[2 + i] = args[i];
    if (!net_get(vm, roots[0], name, &roots[1])) {
        MalCompletion completion = vm->completion;
        mal_gc_unroot(&root);
        return completion;
    }
    MalCompletion completion = mal_vm_call_value(
        vm, roots[1], roots[0], argc > 0 ? roots + 2 : nullptr, argc);
    mal_gc_unroot(&root);
    return completion;
}

static bool net_emit(
    MalVm *vm, MalValue receiver, const char *event, const MalValue *args, i32 argc) {
    MalValue values[5] = {0};
    assert(argc < (i32) countof(values));
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    for (i32 i = 0; i < argc; i++) values[1 + i] = args[i];
    values[0] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) event));
    MalCompletion completion = net_call_method(vm, receiver, "emit", values, argc + 1);
    bool ok = completion.kind != MAL_COMPLETION_THROW;
    mal_gc_unroot(&root);
    return ok;
}

/*
 * Every host event and socket method looks its state up, so lookups go through hash tables instead of
 * walking `net_sockets`, which holds every open connection. Linked states are filed by object address,
 * which the GC never changes, and by host operation handle, which is never 0.
 */
typedef struct MalNodeNetIndex {
    MalNodeNetSocketState **buckets;
    usize capacity;
    usize count;
} MalNodeNetIndex;

static MAL_ISOLATE_LOCAL MalNodeNetIndex net_index[NET_INDEXES];

#define NET_INDEX_INITIAL_CAPACITY 64

static u64 net_object_key(MalValue value) {
    return mal_value_is_object(value) ? (u64) (uintptr_t) mal_value_to_object(value) : 0;
}

static usize net_index_bucket(u64 key, usize capacity) {
    key ^= key >> 33;
    key *= UINT64_C(0xff51afd7ed558ccd);
    key ^= key >> 33;
    return (usize) key & (capacity - 1);
}

static bool net_index_resize(usize which, usize capacity) {
    MalNodeNetIndex *index = &net_index[which];
    MalNodeNetSocketState **buckets = calloc(capacity, sizeof(*buckets));
    if (buckets == nullptr) return false;
    for (usize i = 0; i < index->capacity; i++) {
        MalNodeNetSocketState *state = index->buckets[i];
        while (state != nullptr) {
            MalNodeNetSocketState *next = state->index_next[which];
            usize bucket = net_index_bucket(state->index_key[which], capacity);
            state->index_next[which] = buckets[bucket];
            buckets[bucket] = state;
            state = next;
        }
    }
    free(index->buckets);
    index->buckets = buckets;
    index->capacity = capacity;
    return true;
}

/* Allocates every table before a state is linked, so filing it later cannot fail. */
static bool net_index_reserve(void) {
    for (usize which = 0; which < NET_INDEXES; which++) {
        if (net_index[which].capacity == 0 && !net_index_resize(which, NET_INDEX_INITIAL_CAPACITY)) return false;
    }
    return true;
}

/* Refiles a linked state under `key`, or unfiles it for 0. */
static void net_index_file(MalNodeNetSocketState *state, usize which, u64 key) {
    MalNodeNetIndex *index = &net_index[which];
    if (state->index_key[which] == key) return;
    if (state->index_key[which] != 0) {
        MalNodeNetSocketState **link = &index->buckets[net_index_bucket(state->index_key[which], index->capacity)];
        while (*link != state) link = &(*link)->index_next[which];
        *link = state->index_next[which];
        state->index_next[which] = nullptr;
        index->count--;
    }
    state->index_key[which] = key;
    if (key == 0) return;
    // A table that cannot grow stays correct with longer chains.
    if (index->count >= index->capacity / 4 * 3 && index->capacity <= SIZE_MAX / 2)
        (void) net_index_resize(which, index->capacity * 2);
    usize bucket = net_index_bucket(key, index->capacity);
    state->index_next[which] = index->buckets[bucket];
    index->buckets[bucket] = state;
    index->count++;
}

static MalNodeNetSocketState *net_index_find(usize which, u64 key) {
    const MalNodeNetIndex *index = &net_index[which];
    if (key == 0 || index->capacity == 0) return nullptr;
    MalNodeNetSocketState *state = index->buckets[net_index_bucket(key, index->capacity)];
    while (state != nullptr && state->index_key[which] != key) state = state->index_next[which];
    return state;
}

/* Links a state whose tables `net_index_reserve` allocated. */
static void net_state_link(MalNodeNetSocketState *state) {
    state->prev = nullptr;
    state->next = net_sockets;
    if (net_sockets != nullptr) net_sockets->prev = state;
    net_sockets = state;
    state->linked = true;
    net_index_file(state, NET_BY_RECEIVER, net_object_key(state->receiver));
    net_index_file(state, NET_BY_OPERATION, state->operation);
    net_index_file(state, NET_BY_TLS_PARENT, net_object_key(state->tls_parent));
}

static void net_state_unlink(MalNodeNetSocketState *state) {
    if (!state->linked) return;
    for (usize which = 0; which < NET_INDEXES; which++) net_index_file(state, which, 0);
    if (state->prev != nullptr) state->prev->next = state->next;
    else net_sockets = state->next;
    if (state->next != nullptr) state->next->prev = state->prev;
    state->prev = nullptr;
    state->next = nullptr;
    state->linked = false;
}

static void net_state_set_operation(MalNodeNetSocketState *state, MalHostHandle operation) {
    state->operation = operation;
    if (state->linked) net_index_file(state, NET_BY_OPERATION, operation);
}

static MalNodeNetSocketState *net_state(MalValue receiver) {
    return net_index_find(NET_BY_RECEIVER, net_object_key(receiver));
}

bool mal_node_net_reads_transport(MalValue socket) {
    return net_state(socket) != nullptr;
}

int mal_node_net_descriptor(MalValue socket) {
    MalNodeNetSocketState *state = net_state(socket);
    return state == nullptr || !state->connected ? -1 : mal_tcp_descriptor(mal_host(state->vm), state->operation);
}

void mal_node_net_copy_reads(MalValue socket) {
    MalNodeNetSocketState *state = net_state(socket);
    if (state == nullptr) return;
    state->copy_reads = true;
    if (!state->resolving) (void) mal_tcp_set_copy_reads(mal_host(state->vm), state->operation, true);
}

enum {
    NET_TIMEOUT_SOCKET,
    NET_TIMEOUT_DELAY,
    NET_TIMEOUT_DEADLINE,
    NET_TIMEOUT_ID,
};

static MalNativeFunctionObject *net_timeout_task_for(MalVm *vm, MalValue socket) {
    if (mal_value_is_undefined(vm->node_net_timeout_marker)
        || !mal_value_is_object(socket)) return nullptr;
    MalPropertyLookup property = mal_object_get_own(mal_value_to_object(socket),
        mal_key_from_value(vm->node_net_timeout_marker));
    return property.present && mal_value_is_native_function_object(property.desc.value)
        ? mal_value_to_native_function_object(property.desc.value) : nullptr;
}

static f64 net_timeout_now_ms(void) {
    return (f64) mal_reactor_now_ns() / 1000000.0;
}

static void net_schedule_idle_timeout(MalVm *vm, MalNativeFunctionObject *task, i64 delay_ms) {
    i64 id = mal_host_set_timeout(vm, mal_value_from_native_function_object(task), delay_ms, nullptr, 0);
    if (id != 0) mal_host_timer_set_referenced(vm, id, false);
    mal_native_function_object_set_slot(task, NET_TIMEOUT_ID, mal_value_from_f64((f64) id));
}

static void net_refresh_idle_timeout(MalVm *vm, MalNativeFunctionObject *task) {
    if (task == nullptr) return;
    f64 delay = mal_ops_number_as_f64(mal_native_function_object_get_slot(task, NET_TIMEOUT_DELAY));
    mal_native_function_object_set_slot(task, NET_TIMEOUT_DEADLINE,
        mal_value_from_f64(net_timeout_now_ms() + delay));
    if (mal_ops_number_as_f64(mal_native_function_object_get_slot(task, NET_TIMEOUT_ID)) == 0)
        net_schedule_idle_timeout(vm, task, (i64) delay);
}

static void net_clear_idle_timeout(
    MalVm *vm, MalValue socket, MalNodeNetSocketState *state) {
    MalNativeFunctionObject *task = state == nullptr
        ? net_timeout_task_for(vm, socket) : state->idle_timeout;
    if (task == nullptr) return;
    if (state != nullptr) state->idle_timeout = nullptr;
    i64 id = (i64) mal_ops_number_as_f64(mal_native_function_object_get_slot(task, NET_TIMEOUT_ID));
    if (id != 0) mal_host_clear_timeout(vm, id);
    mal_object_set(mal_value_to_object(socket), mal_key_from_value(vm->node_net_timeout_marker),
        mal_value_new_undefined());
}

static MalValue net_idle_timeout_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    mal_native_function_object_set_slot(task, NET_TIMEOUT_ID, mal_value_from_i32(0));
    MalValue socket = mal_native_function_object_get_slot(task, NET_TIMEOUT_SOCKET);
    MalValue destroyed;
    if (!net_get(vm, socket, "destroyed", &destroyed)) return mal_value_new_undefined();
    if (mal_value_is_truthy(destroyed) || net_timeout_task_for(vm, socket) != task)
        return mal_value_new_undefined();
    f64 remaining = mal_ops_number_as_f64(
        mal_native_function_object_get_slot(task, NET_TIMEOUT_DEADLINE)) - net_timeout_now_ms();
    if (remaining > 0) {
        // Active sockets move the deadline without replacing a timer on each I/O event.
        net_schedule_idle_timeout(vm, task, (i64) ceil(remaining));
    } else {
        net_emit(vm, socket, "timeout", nullptr, 0);
    }
    return mal_value_new_undefined();
}

static MalValue net_socket_set_timeout(
    MalVm *vm, MalValue socket, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    if (!mal_value_is_object(socket)) {
        mal_node_throw_invalid_arg_type(vm, "this", "a Socket", socket);
        return mal_value_new_undefined();
    }
    MalValue destroyed;
    if (!net_get(vm, socket, "destroyed", &destroyed)) return mal_value_new_undefined();
    if (mal_value_is_truthy(destroyed)) return socket;
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    net_set(vm, socket, "timeout", value);
    if (!mal_node_validate_number(vm, value, "msecs")) return mal_value_new_undefined();
    f64 delay = mal_ops_number_as_f64(value);
    if (!isfinite(delay) || delay < 0) {
        mal_node_throw_out_of_range(vm, "msecs", "a non-negative finite number", value);
        return mal_value_new_undefined();
    }
    MalNodeNetSocketState *state = net_state(socket);
    net_clear_idle_timeout(vm, socket, state);
    if (delay > 0) {
        if (mal_value_is_undefined(vm->node_net_timeout_marker))
            vm->node_net_timeout_marker = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
        // The timer roots the callback and receiver even before a transport exists.
        if (delay < 1) delay = 1;
        if (delay > INT32_MAX) delay = INT32_MAX;
        MalValue slots[] = {socket, mal_value_from_i32((i32) delay),
            mal_value_from_f64(0), mal_value_from_i32(0)};
        MalNativeFunctionObject *task = mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) ""), 0, net_idle_timeout_task, slots, countof(slots));
        MalValue timer = mal_value_from_native_function_object(task);
        MalRootSpan root;
        mal_gc_root(&root, &timer, 1);
        mal_object_set(mal_value_to_object(socket), mal_key_from_value(vm->node_net_timeout_marker), timer);
        if (state != nullptr) state->idle_timeout = task;
        net_refresh_idle_timeout(vm, task);
        mal_gc_unroot(&root);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    }
    if (argc > 1 && !mal_value_is_undefined(args[1])) {
        if (!mal_value_is_callable(args[1])) {
            mal_node_throw_invalid_arg_type(vm, "callback", "of type function", args[1]);
            return mal_value_new_undefined();
        }
        MalValue listener[] = {
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "timeout")), args[1],
        };
        MalCompletion result = net_call_method(vm, socket, delay == 0 ? "removeListener" : "once",
            listener, countof(listener));
        if (result.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    }
    return socket;
}

/* Sockets with read_backpressured set, so _read skips the socket search while there are none. */
static MAL_ISOLATE_LOCAL usize net_read_backpressured;

static void net_read_block(MalVm *vm, MalNodeNetSocketState *state) {
    if (!state->read_backpressured) net_read_backpressured++;
    state->read_backpressured = true;
    if (!state->resolving) (void) mal_tcp_read_pause(mal_host(vm), state->operation);
}

static void net_read_unblock(MalVm *vm, MalNodeNetSocketState *state) {
    if (!state->read_backpressured) return;
    state->read_backpressured = false;
    net_read_backpressured--;
    if (!state->resolving && !state->destroyed)
        (void) mal_tcp_read_resume(mal_host(vm), state->operation);
}

void mal_node_net_stop_reading(MalValue socket) {
    MalNodeNetSocketState *state = net_state(socket);
    if (state != nullptr) net_read_block(state->vm, state);
}

static void net_state_free(MalNodeNetSocketState *state) {
    if (state->tls_completion.waker.fn != nullptr) mal_host_cancel_check(mal_host(state->vm), &state->tls_completion);
    if (state->read_backpressured) net_read_backpressured--;
    MalNodeNetWrite *write = state->write_head;
    while (write != nullptr) {
        MalNodeNetWrite *next = write->next;
        free(write->bytes);
        free(write);
        write = next;
    }
    free(state->addresses);
    net_release_client_config(state->vm, &state->tls_config);
    free(state->path);
    free(state);
}

static const char *net_errno_code(int error) {
    switch (error) {
        case ENOENT: return "ENOENT";
        case EACCES: return "EACCES";
        case ENOTSOCK: return "ENOTSOCK";
        case ECONNREFUSED: return "ECONNREFUSED";
        case ECONNRESET: return "ECONNRESET";
        case ETIMEDOUT: return "ETIMEDOUT";
        case EHOSTUNREACH: return "EHOSTUNREACH";
        case ENETUNREACH: return "ENETUNREACH";
        default: return "EIO";
    }
}

static MalValue net_error(MalVm *vm, int error) {
    const char *code = net_errno_code(error);
    mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) code);
    MalValue value = vm->completion.value;
    vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_NORMAL,
        .value = mal_value_new_undefined(),
    };
    if (mal_value_is_object(value)) {
        MalValue code_value = mal_value_from_string(
            mal_intrinsic_ascii(vm, (const byte *) code));
        MalRootSpan root;
        mal_gc_root(&root, &code_value, 1);
        mal_intrinsic_define_data(vm, mal_value_to_object(value),
            (const byte *) "code", code_value, NET_VISIBLE);
        mal_gc_unroot(&root);
    }
    return value;
}

static MalValue net_utf8_value(MalVm *vm, const char *text) {
    return mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) text, strlen(text)));
}

/* lib/net.js isPipeName: a string that does not convert to a non-negative number. */
static bool net_is_pipe_name(MalVm *vm, MalValue value, bool *is_pipe) {
    *is_pipe = false;
    if (!mal_value_is_string(value)) return true;
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return false;
    *is_pipe = !(number >= 0);
    return true;
}

/* A zero length preserves an overlong path for the asynchronous bind/connect error. */
static bool net_pipe_address(
    MalVm *vm, MalValue value, struct sockaddr_storage *address, socklen_t *length, char **path_out) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return false;
    usize path_length;
    byte *path = mal_string_to_utf8(string, &path_length);
    if (path == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    struct sockaddr_un *unix_address = (struct sockaddr_un *) address;
    if (memchr(path, 0, path_length) != nullptr) {
        free(path);
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Socket path is too long");
        return false;
    }
    char *text = realloc(path, path_length + 1);
    if (text == nullptr) {
        free(path);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    text[path_length] = '\0';
    *path_out = text;
    if (path_length >= sizeof(unix_address->sun_path)) {
        *length = 0;
        return true;
    }
    memset(address, 0, sizeof(*address));
    unix_address->sun_family = AF_UNIX;
    memcpy(unix_address->sun_path, text, path_length + 1);
    *length = (socklen_t) (offsetof(struct sockaddr_un, sun_path) + path_length + 1);
    return true;
}

static bool net_matches_ip(MalVm *vm, MalValue value, int family, bool *matches) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return false;
    *matches = mal_node_dns_ip_literal(mal_value_from_string(string), family, 0, nullptr) != 0;
    return true;
}

static MalValue net_ip_call(
    MalVm *vm, const MalValue *args, i32 argc, MalValue new_target, int family
) {
    MalValue roots[] = {
        argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_undefined(new_target)) {
        MalObject *prototype;
        if (!mal_vm_get_prototype_from_constructor(
                vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) goto failed;
        roots[1] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    }
    bool matches;
    int matched_family = 0;
    if (family != AF_INET6) {
        if (!net_matches_ip(vm, roots[0], AF_INET, &matches)) goto failed;
        if (matches) matched_family = 4;
    }
    if (family != AF_INET && matched_family == 0) {
        if (!net_matches_ip(vm, roots[0], AF_INET6, &matches)) goto failed;
        if (matches) matched_family = 6;
    }
    MalValue result = !mal_value_is_undefined(new_target) ? roots[1]
        : family == AF_UNSPEC ? mal_value_from_i32(matched_family)
        : mal_value_new_boolean(matched_family != 0);
    mal_gc_unroot(&root);
    return result;
 failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

#define NET_IP_PREDICATE(name, family) \
    static MalValue name( \
        MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, \
        MalValue new_target, MalValue callee) { \
        (void) receiver; (void) callee; \
        return net_ip_call(vm, args, argc, new_target, family); \
    }

NET_IP_PREDICATE(net_is_ip, AF_UNSPEC)
NET_IP_PREDICATE(net_is_ipv4, AF_INET)
NET_IP_PREDICATE(net_is_ipv6, AF_INET6)
#undef NET_IP_PREDICATE

// lib/net.js module state behind get/setDefaultAutoSelectFamily(AttemptTimeout).
static MAL_ISOLATE_LOCAL bool net_auto_select_family = true;
static MAL_ISOLATE_LOCAL i32 net_auto_select_family_attempt_timeout = 500;

static MalValue net_get_default_auto_select_family(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm, (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    return mal_value_new_boolean(net_auto_select_family);
}

static MalValue net_set_default_auto_select_family(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_boolean(value)) {
        mal_node_throw_invalid_arg_type(vm, "value", "of type boolean", value);
        return mal_value_new_undefined();
    }
    net_auto_select_family = mal_value_to_boolean(value);
    return mal_value_new_undefined();
}

static MalValue net_get_default_auto_select_family_attempt_timeout(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm, (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    return mal_value_from_i32(net_auto_select_family_attempt_timeout);
}

/* validateInt32(value, 'value', 1), then values below 10 become 10. */
static MalValue net_set_default_auto_select_family_attempt_timeout(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    f64 value;
    if (!mal_node_validate_integer(vm, argc > 0 ? args[0] : mal_value_new_undefined(), "value", 1,
            2147483647.0, &value)) {
        return mal_value_new_undefined();
    }
    net_auto_select_family_attempt_timeout = value < 10 ? 10 : (i32) value;
    return mal_value_new_undefined();
}

static MalValue net_ip_function(
    MalVm *vm, const byte *name, MalNativeFunctionCallback callback
) {
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *function = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, name), 1, callback);
    roots[0] = mal_value_from_native_function_object(function);
    mal_native_function_object_set_constructor(function);
    mal_native_function_object_set_handles_new_target_prototype(function);
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    mal_intrinsic_define_data(vm, (MalObject *) function, "prototype", roots[1],
        MAL_PROPERTY_WRITABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), "constructor", roots[0],
        NET_METHOD);
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

static void net_install_ip_export(
    MalVm *vm, MalObject *module, const byte *name, MalNativeFunctionCallback callback) {
    mal_intrinsic_define_data(vm, module, name, net_ip_function(vm, name, callback), NET_VISIBLE);
}

#define NET_IP_EXPORTS(X) \
    X(net_is_ip, "isIP", net_install_ip_export, net_is_ip) \
    X(net_is_ipv4, "isIPv4", net_install_ip_export, net_is_ipv4) \
    X(net_is_ipv6, "isIPv6", net_install_ip_export, net_is_ipv6)
MAL_DEFINE_NODE_EXPORTS(net, NET_IP_EXPORTS)

static MalValue net_socket_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_undefined(new_target) && mal_value_is_object(receiver)) {
        mal_vm_call_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_CONSTRUCTOR],
            receiver, &options, 1);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
        MalValue half_open = mal_value_new_undefined();
        if (mal_value_is_object(options) && !net_get(vm, options, "allowHalfOpen", &half_open))
            return mal_value_new_undefined();
        // Node's Socket forces autoDestroy whatever the options say.
        mal_node_stream_set_auto_destroy(vm, receiver, true);
        net_set(vm, receiver, "allowHalfOpen", mal_value_new_boolean(mal_value_is_truthy(half_open)));
        net_set(vm, receiver, "connecting", mal_value_new_boolean(false));
        net_set(vm, receiver, "pending", mal_value_new_boolean(true));
        return mal_value_new_undefined();
    }
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalValue prototype_value = mal_vm_function_prototype(vm, target);
    MalObject *prototype = mal_value_is_object(prototype_value)
        ? mal_value_to_object(prototype_value)
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_PROTOTYPE]);
    MalValue instance = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    MalRootSpan root;
    mal_gc_root(&root, &instance, 1);
    net_socket_constructor(vm, instance, &options, 1,
        mal_value_new_undefined(), callee);
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_value_new_undefined() : instance;
}

static bool net_start_address(
    MalNodeNetSocketState *state, const struct sockaddr *address, socklen_t length) {
    MalHost *host = mal_host(state->vm);
    MalHostHandle operation = 0;
    bool started = state->tls_config == nullptr
        ? mal_tcp_connect_address_start(host, address, length, &operation)
        : host->node_net_tls->connect(host, address, length, state->tls_config, &operation);
    if (!started) return false;
    net_state_set_operation(state, operation);
    mal_tcp_report_read_end(host, operation);
    return true;
}

static bool net_emit_attempt(MalNodeNetSocketState *state, const char *event, MalValue error) {
    MalNetAddress *address = &state->addresses[state->address_index - 1];
    MalValue args[] = {mal_value_from_string(mal_string_new_ascii(&state->vm->heap, (const byte *) address->text, strlen(address->text))),
        mal_value_from_i32(state->port), mal_value_from_i32(address->storage.ss_family == AF_INET ? 4 : 6), error};
    return net_emit(state->vm, state->receiver, event, args, mal_value_is_undefined(error) ? 3 : 4);
}

static bool net_pump_writes(MalNodeNetSocketState *state);
static void net_maybe_shutdown_write(MalNodeNetSocketState *state);

static void net_emit_lookup(MalVm *vm, MalValue socket, MalValue error, MalValue address, MalValue family,
    MalValue host) {
    MalValue values[] = {mal_value_new_undefined(),
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "lookup")), error, address, family, host};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    if (net_get(vm, socket, "emit", &values[0])) mal_vm_call_value(vm, values[0], socket, values + 1, 5);
    mal_gc_unroot(&root);
}

/* Slots: [socket, error]; lib/net.js connectErrorNT. */
static MalValue net_destroy_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue error = mal_native_function_object_get_slot(self, 1);
    net_call_method(vm, mal_native_function_object_get_slot(self, 0), "destroy", &error, 1);
    return mal_value_new_undefined();
}

static void net_next_tick(MalVm *vm, MalValue receiver, MalNativeFunctionCallback callback, MalValue *slots, i32 count);

static bool net_still_resolving(MalValue socket) {
    if (mal_value_is_undefined(socket)) return true;
    MalNodeNetSocketState *state = net_state(socket);
    return state != nullptr && !state->destroyed && state->resolving;
}

usize mal_node_net_read_addresses(MalVm *vm, MalValue socket, MalValue host, u16 port, bool single,
    const MalValue *args, i32 argc, MalNetAddress **out, MalValue *error) {
    MalValue undefined = mal_value_new_undefined();
    MalValue records = argc > 1 ? args[1] : undefined;
    *error = argc > 0 ? args[0] : undefined;
    bool emit = !mal_value_is_undefined(socket);
    if (single && emit) net_emit_lookup(vm, socket, *error, records, argc > 2 ? args[2] : undefined, host);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !net_still_resolving(socket)) return 0;
    if (!mal_value_is_nil(*error)) {
        if (!single && emit) net_emit_lookup(vm, socket, *error, undefined, undefined, host);
        return 0;
    }
    usize total = 1;
    MalValue roots[] = {undefined, records, argc > 2 ? args[2] : undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    usize count = 0;
    if (!single) {
        MalValue length;
        if (!mal_value_is_object(records) || !net_get(vm, records, "length", &length)) goto invalid;
        f64 n = mal_ops_is_number(length) ? mal_ops_number_as_f64(length) : 0;
        total = n >= 1 && n <= 4096 ? (usize) n : 0;
    }
    if (total == 0) goto invalid;
    *out = calloc(total, sizeof(**out));
    if (*out == nullptr) goto oom;
    for (usize i = 0; i < total; i++) {
        if (!single) {
            if (!mal_vm_get_property(vm, records, mal_key_index((u32) i), &roots[0])) goto failed;
            if (!mal_value_is_object(roots[0])) continue;
            if (!net_get(vm, roots[0], "address", &roots[1]) || !net_get(vm, roots[0], "family", &roots[2])) goto failed;
            if (emit) net_emit_lookup(vm, socket, *error, roots[1], roots[2], host);
            if (vm->completion.kind == MAL_COMPLETION_THROW || !net_still_resolving(socket)) goto failed;
        }
        int family = mal_node_dns_ip_literal(roots[1], AF_UNSPEC, port, &(*out)[count]);
        if (family && mal_ops_is_number(roots[2]) && mal_ops_number_as_f64(roots[2]) == family) count++;
    }
    if (count == 0) goto invalid;
    if (!mal_net_order_addresses(out, &count)) goto oom;
    mal_gc_unroot(&root);
    return count;
oom:
    mal_vm_throw_allocation_error(vm);
    goto failed;
invalid:
    if (vm->completion.kind != MAL_COMPLETION_THROW) *error = mal_node_code_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Invalid IP address from lookup", "ERR_INVALID_IP_ADDRESS");
failed:
    free(*out);
    *out = nullptr;
    mal_gc_unroot(&root);
    return 0;
}

static void net_start_attempt(MalNodeNetSocketState *state) {
    MalVm *vm = state->vm;
    MalNetAddress *address = &state->addresses[state->address_index++];
    if (!net_emit_attempt(state, "connectionAttempt", mal_value_new_undefined()) || state->destroyed) return;
    if (state->address_count > 1) {
        MalValue attempted;
        if (!net_get(vm, state->receiver, "autoSelectFamilyAttemptedAddresses", &attempted) || state->destroyed) return;
        if (mal_value_is_array_object(attempted)) {
            MalRootSpan root;
            mal_gc_root(&root, &attempted, 1);
            char endpoint[sizeof(address->text) + 7];
            int length = snprintf(endpoint, sizeof endpoint, "%s:%u", address->text, state->port);
            MalArrayObject *array = mal_value_to_array_object(attempted);
            mal_array_object_set(array, mal_key_index(mal_array_object_length(array)),
                mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) endpoint, (usize) length)));
            mal_gc_unroot(&root);
        }
    }
    if (!net_start_address(state, (struct sockaddr *) &address->storage, address->length)) {
        MalValue error = net_error(vm, EIO);
        net_next_tick(vm, state->receiver, net_destroy_task, &error, 1);
        return;
    }
    state->resolving = false;
    if (state->keep_alive.enabled) (void) mal_tcp_set_keep_alive(mal_host(vm), state->operation, state->keep_alive);
    if (state->copy_reads) (void) mal_tcp_set_copy_reads(mal_host(vm), state->operation, true);
    if (state->address_index < state->address_count)
        mal_tcp_set_connect_deadline(mal_host(vm), state->operation, state->attempt_timeout_ms);
    net_pump_writes(state);
    net_maybe_shutdown_write(state);
}

static MalValue net_numeric_connect_task(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm; (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue socket = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (net_still_resolving(socket)) net_start_attempt(net_state(socket));
    return mal_value_new_undefined();
}

static MalValue net_lookup_done(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue socket = mal_native_function_object_get_slot(self, 0), host = mal_native_function_object_get_slot(self, 1);
    bool single = mal_value_is_truthy(mal_native_function_object_get_slot(self, 2));
    MalNodeNetSocketState *state = net_state(socket);
    if (state == nullptr || state->lookup_callback != callee) return mal_value_new_undefined();
    state->lookup_callback = mal_value_new_undefined();
    MalValue error = mal_value_new_undefined();
    MalNetAddress *addresses = nullptr;
    usize count = mal_node_net_read_addresses(vm, socket, host, state->port, single, args, argc, &addresses, &error);
    if (count && !state->destroyed && state->address_index == 0) {
        state->addresses = addresses;
        state->address_count = count;
        if (count > 1) {
            state->attempt_errors = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
            net_set(vm, socket, "autoSelectFamilyAttemptedAddresses", mal_value_from_array_object(mal_intrinsic_new_array(vm, 0)));
        }
        net_start_attempt(state);
    } else {
        free(addresses);
        if (!mal_value_is_nil(error) && net_still_resolving(socket) && vm->completion.kind != MAL_COMPLETION_THROW)
            net_next_tick(vm, socket, net_destroy_task, &error, 1);
    }
    return mal_value_new_undefined();
}

bool mal_node_net_connect_options(MalVm *vm, MalValue options, bool numeric, MalNodeConnectOptions *out) {
    MalValue undefined = mal_value_new_undefined();
    *out = (MalNodeConnectOptions) {.lookup = undefined, .family = undefined, .hints = mal_value_from_i32(AI_ADDRCONFIG),
        .multiple = net_auto_select_family, .timeout_ms = (u32) net_auto_select_family_attempt_timeout};
    if (!mal_value_is_object(options)) return true;
    MalValue value;
    if (!net_get(vm, options, "autoSelectFamily", &value)) return false;
    if (!mal_value_is_nil(value)) {
        if (!mal_value_is_boolean(value)) {
            mal_node_throw_invalid_arg_type(vm, "options.autoSelectFamily", "of type boolean", value);
            return false;
        }
        out->multiple = mal_value_is_truthy(value);
    }
    if (!net_get(vm, options, "autoSelectFamilyAttemptTimeout", &value)) return false;
    if (!mal_value_is_nil(value)) {
        f64 timeout;
        if (!mal_node_validate_integer(vm, value, "options.autoSelectFamilyAttemptTimeout", 1, INT32_MAX, &timeout))
            return false;
        out->timeout_ms = timeout < 10 ? 10 : (u32) timeout;
    }
    if (numeric) return true;
    MalValue roots[] = {undefined, undefined, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    if (!net_get(vm, options, "lookup", &roots[0])) goto done;
    if (!mal_value_is_nil(roots[0]) && !mal_value_is_callable(roots[0])) {
        mal_node_throw_invalid_arg_type(vm, "options.lookup", "of type function", roots[0]);
        goto done;
    }
    if (!net_get(vm, options, "family", &roots[1]) || !net_get(vm, options, "hints", &roots[2])
        || !net_get(vm, options, "localAddress", &value)) goto done;
    if (mal_value_is_string(roots[1])) {
        if (mal_string_equals_ascii(mal_value_to_string(roots[1]), "IPv4")) roots[1] = mal_value_from_i32(4);
        else if (mal_string_equals_ascii(mal_value_to_string(roots[1]), "IPv6")) roots[1] = mal_value_from_i32(6);
    }
    bool fixed = mal_ops_is_number(roots[1])
        && (mal_ops_number_as_f64(roots[1]) == 4 || mal_ops_number_as_f64(roots[1]) == 6);
    if (fixed || mal_value_is_truthy(value)) out->multiple = false;
    out->lookup = roots[0];
    out->family = roots[1];
    out->hints = mal_value_is_truthy(roots[2]) ? roots[2] : mal_value_from_i32(fixed ? 0 : AI_ADDRCONFIG);
    ok = true;
done:
    mal_gc_unroot(&root);
    return ok;
}

void mal_node_net_lookup(MalVm *vm, MalValue host, const MalNodeConnectOptions *options, MalValue callback) {
    MalValue roots[] = {callback, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *obj = mal_value_to_object(roots[1]);
    mal_intrinsic_define_data(vm, obj, "family", options->family, NET_VISIBLE);
    mal_intrinsic_define_data(vm, obj, "hints", options->hints, NET_VISIBLE);
    if (options->multiple) mal_intrinsic_define_data(vm, obj, "all", mal_value_new_boolean(true), NET_VISIBLE);
    mal_node_dns_call_lookup(vm, options->lookup, false, host, roots[1], roots[0]);
    mal_gc_unroot(&root);
}

static MalValue net_socket_connect_config(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalTlsClientConfig *config) {
    if (net_state(receiver) != nullptr || argc < 1) {
        net_release_client_config(vm, &config);
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Socket is already connecting or connected");
        return mal_value_new_undefined();
    }
    MalValue undefined = mal_value_new_undefined();
    // [options, port, host, path, lookup, family, hints]
    MalValue roots[] = {args[0], undefined, undefined, undefined, undefined, undefined, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = undefined;
    char *path = nullptr;
    MalNodeNetAddress numeric;
    bool is_numeric = false;
    MalNodeConnectOptions options = {0};
    // lib/net.js normalizeArgs: an options object, a pipe name, or port[, host].
    if (mal_value_is_object(args[0])) {
        if (!net_get(vm, roots[0], "path", &roots[3]) || !net_get(vm, roots[0], "port", &roots[1])
            || !net_get(vm, roots[0], "host", &roots[2])) goto done;
        if (!mal_value_is_truthy(roots[3])) roots[3] = undefined;
    } else {
        bool is_pipe;
        if (!net_is_pipe_name(vm, args[0], &is_pipe)) goto done;
        if (is_pipe) {
            roots[3] = args[0];
        } else {
            roots[1] = args[0];
            if (argc > 1 && !mal_value_is_callable(args[1])) roots[2] = args[1];
        }
    }
    struct sockaddr_storage pipe_address;
    socklen_t pipe_length = 0;
    f64 port_number = 0;
    if (!mal_value_is_undefined(roots[3])) {
        if (!net_pipe_address(vm, roots[3], &pipe_address, &pipe_length, &path)) goto done;
    } else {
        if (!mal_vm_to_number(vm, roots[1], &port_number)
            || !isfinite(port_number) || floor(port_number) != port_number
            || port_number < 0 || port_number > 65535) {
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                                   "Socket port is out of range");
            }
            goto done;
        }
        if (!mal_value_is_truthy(roots[2])) {
            roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "localhost"));
        }
        if (!mal_value_is_string(roots[2])) {
            mal_node_throw_invalid_arg_type(vm, "options.host", "of type string", roots[2]);
            goto done;
        }
        MalString *hostname = mal_value_to_string(roots[2]);
        const c16 *units = mal_string_code_units(hostname);
        for (usize i = 0; i < mal_string_length(hostname); i++) {
            if (units[i] == 0) {
                mal_node_dns_throw_null_bytes(vm, "The property 'options.host'", roots[2]);
                goto done;
            }
        }
        is_numeric = mal_node_dns_ip_literal(roots[2], AF_UNSPEC, (u16) port_number, &numeric);
        if (!mal_node_net_connect_options(vm, roots[0], is_numeric, &options)) goto done;
        roots[4] = options.lookup;
        roots[5] = options.family;
        roots[6] = options.hints;
    }
    MalNodeNetSocketState *state = net_index_reserve() ? calloc(1, sizeof(MalNodeNetSocketState)) : nullptr;
    if (state == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    state->vm = vm;
    state->receiver = receiver;
    mal_object_delete_own(mal_value_to_object(receiver), mal_intrinsic_static_string_key(vm, "bytesRead"));
    mal_object_delete_own(mal_value_to_object(receiver), mal_intrinsic_static_string_key(vm, "bytesWritten"));
    state->idle_timeout = net_timeout_task_for(vm, receiver);
    if (!is_numeric && path == nullptr) net_set(vm, receiver, "_host", roots[2]);
    state->async_context = mal_async_context_capture(vm);
    state->attempt_timeout_ms = options.timeout_ms;
    state->attempt_errors = undefined;
    state->tls_config = config;
    state->tls_context = config == nullptr ? nullptr : state->async_context;
    config = nullptr;
    state->destroy_error = undefined;
    state->server = undefined;
    state->next_write_token = 1;
#if MAL_REALMS
    state->realm = vm->current_realm;
#endif
    bool started = true;
    bool lookup = false;
    if (path != nullptr) {
        state->path = path;
        path = nullptr;
        state->resolving = pipe_length == 0;
        if (!state->resolving)
            started = net_start_address(state, (const struct sockaddr *) &pipe_address, pipe_length);
    } else {
        state->port = (u16) port_number;
        if (is_numeric) {
            state->addresses = malloc(sizeof numeric);
            if (state->addresses != nullptr) {
                state->addresses[0] = numeric;
                state->address_count = 1;
            }
            started = state->addresses != nullptr;
            state->resolving = true;
        } else {
            state->resolving = true;
            lookup = true;
        }
    }
    if (!started) {
        net_state_free(state);
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Failed to start socket connection");
        goto done;
    }
    net_state_link(state);
    // A TLS handshake reads whatever the stream does.
    if (state->tls_config == nullptr) net_read_block(vm, state);
    net_set(vm, receiver, "connecting", mal_value_new_boolean(true));
    net_set(vm, receiver, "pending", mal_value_new_boolean(true));
    net_put(vm, receiver, "destroyed", mal_value_new_boolean(false));

    if (argc > 1 && mal_value_is_callable(args[argc - 1])) {
        MalValue once_args[] = {
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "connect")),
            args[argc - 1],
        };
        net_call_method(vm, receiver, "once", once_args, 2);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    if (state->path != nullptr && state->resolving) {
        roots[4] = mal_node_socket_error(vm, EINVAL, "connect", state->path, 0);
        const char suffix[] = " - Local (undefined:undefined)";
        usize capacity = strlen(state->path) + sizeof("connect EINVAL ") + sizeof(suffix);
        char *message = malloc(capacity);
        if (message == nullptr) { mal_vm_throw_allocation_error(vm); goto done; }
        snprintf(message, capacity, "connect EINVAL %s%s", state->path, suffix);
        net_set(vm, roots[4], "message", net_utf8_value(vm, message));
        free(message);
        net_call_method(vm, receiver, "destroy", &roots[4], 1);
    }
    if (is_numeric) net_next_tick(vm, receiver, net_numeric_connect_task, nullptr, 0);
    if (lookup) {
        MalValue slots[] = {receiver, roots[2], mal_value_new_boolean(!options.multiple)};
        MalValue callback = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "emitLookup"), net_lookup_done, slots, countof(slots)));
        state->lookup_callback = callback;
        mal_node_net_lookup(vm, roots[2], &options, callback);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            if (net_state(receiver) == state && state->resolving && !state->destroyed) {
                net_state_unlink(state);
                net_state_free(state);
            }
            goto done;
        }
    }
    result = receiver;
done:
    net_release_client_config(vm, &config);
    free(path);
    mal_gc_unroot(&root);
    return result;
}

static MalValue net_socket_connect(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return net_socket_connect_config(vm, receiver, args, argc, nullptr);
}

MalValue mal_node_net_connect_tls(
    MalVm *vm, MalValue socket, MalValue options, MalTlsClientConfig *config) {
    return net_socket_connect_config(vm, socket, &options, 1, config);
}

static bool net_chunk_bytes(
    MalVm *vm, MalValue chunk, byte **out, usize *length) {
    if (mal_value_is_string(chunk)) {
        *out = mal_string_to_utf8(mal_value_to_string(chunk), length);
        if (*out == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        return true;
    }
    if (!mal_value_is_typed_array_object(chunk)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "Socket chunk must be a string or byte view");
        return false;
    }
    MalTypedArrayObject *array = mal_value_to_typed_array_object(chunk);
    if (mal_typed_array_object_is_out_of_bounds(array)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "Socket chunk is out of bounds");
        return false;
    }
    *length = mal_typed_array_object_byte_length(array);
    *out = malloc(*length == 0 ? 1 : *length);
    if (*out == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    if (*length > 0) {
        mal_typed_array_copy_bytes(*out, false, array->buffer->data + array->byte_offset,
                                   array->buffer->shared_memory != nullptr, *length);
    }
    return true;
}

static void net_tls_checked(void *owner);

/* Writable submits everything queued behind the previous TLS write as one writev. Its
 * callbacks observe the whole batch complete even when the transport needs several turns. */
static bool net_submit_tls_batch(MalNodeNetSocketState *state) {
    if (state->tls_batch_cursor == nullptr) {
        MalNodeNetWrite *next = state->write_head;
        while (next != nullptr && next->token <= state->tls_completed_token) next = next->next;
        if (next == nullptr) return true;
        state->tls_batch_cursor = next;
        state->tls_batch_tail = state->write_tail;
    }
    MalNodeNetWrite *first = state->tls_batch_cursor;
    usize selected = 0;
    for (MalNodeNetWrite *part = first; ; part = part->next) {
        usize len = part->length - part->offset;
        if (len >= NET_WRITE_SEGMENT - selected) {
            selected = NET_WRITE_SEGMENT;
            break;
        }
        selected += len;
        if (part == state->tls_batch_tail) break;
    }
    bool whole = selected == first->length && first->offset == 0;
    byte *bytes = first->bytes;
    if (!whole) {
        bytes = malloc(selected);
        if (bytes == nullptr) {
            mal_vm_throw_allocation_error(state->vm);
            return false;
        }
        usize at = 0;
        for (MalNodeNetWrite *part = first; at < selected; part = part->next) {
            usize len = part->length - part->offset;
            if (len > selected - at) len = selected - at;
            if (len != 0) memcpy(bytes + at, part->bytes + part->offset, len);
            at += len;
        }
    }
    bool flushed;
    if (!mal_tcp_write_owned(mal_host(state->vm), state->operation, bytes, selected, first->token, &flushed)) {
        if (!whole) free(bytes);
        mal_vm_throw_error(state->vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "Socket transport rejected an accepted write");
        return false;
    }
    if (whole) first->bytes = nullptr;
    state->active_segment = selected;
    state->write_in_flight = true;
    if (flushed) mal_host_schedule_check(mal_host(state->vm), &state->tls_completion,
        (MalWaker) {.fn = net_tls_checked, .data = state});
    return true;
}

static bool net_pump_writes(MalNodeNetSocketState *state) {
    if (state->tls_first_write != 0
        && (state->write_head == nullptr || state->write_head->token >= state->tls_first_write)) {
        if (!state->tls_start_requested) return true;
        state->tls_first_write = 0;
        MalHost *host = mal_host(state->vm);
        if (!host->node_net_tls->activate(host, state->operation)) return false;
    }
    if (state->resolving || state->destroyed || state->write_in_flight || state->write_head == nullptr) {
        return true;
    }
    // The connection's terminal is on its way and fails what is queued.
    if (!mal_tcp_is_open(mal_host(state->vm), state->operation)) return true;
    if (state->secure && state->tls_first_write == 0) return net_submit_tls_batch(state);
    MalNodeNetWrite *write = state->write_head;
    usize selected = write->length - write->offset;
    if (selected > NET_WRITE_SEGMENT) selected = NET_WRITE_SEGMENT;
    byte *segment = malloc(selected);
    if (segment == nullptr) {
        mal_vm_throw_allocation_error(state->vm);
        return false;
    }
    memcpy(segment, write->bytes + write->offset, selected);
    if (!mal_tcp_write_owned(
            mal_host(state->vm), state->operation, segment, selected, write->token, nullptr)) {
        free(segment);
        mal_vm_throw_error(state->vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Socket transport rejected an accepted write");
        return false;
    }
    state->active_segment = selected;
    state->write_in_flight = true;
    return true;
}

static void net_maybe_shutdown_write(MalNodeNetSocketState *state) {
    if (state->tls_first_write != 0 || !state->ending || !state->connected || state->destroyed || state->finish_scheduled
        || state->shutdown_pending || state->write_in_flight || state->write_head != nullptr) return;
    MalTcpWriteShutdown result = mal_tcp_shutdown_write(mal_host(state->vm), state->operation);
    if (result == MAL_TCP_SHUTDOWN_COMPLETE) {
        state->finish_scheduled = true;
        mal_node_stream_schedule_finish(state->vm, state->receiver);
    } else if (result == MAL_TCP_SHUTDOWN_PENDING) state->shutdown_pending = true;
}

/* Slots: [socket, callback, error]. */
static MalValue net_write_error_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    MalValue error = mal_native_function_object_get_slot(task, 2);
    mal_vm_call_value(vm, mal_native_function_object_get_slot(task, 1), mal_value_new_undefined(), &error, 1);
    return mal_value_new_undefined();
}

static MalValue net_socket_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);

/* Whether the peer ended a socket that may not stay half open, and the socket ended in
 * turn. Node's net.Socket then replaces write() with one that fails with EPIPE. */
static bool net_ended_by_peer(MalVm *vm, MalValue receiver) {
    MalValue value;
    return net_get(vm, receiver, "allowHalfOpen", &value) && !mal_value_is_truthy(value)
        && net_get(vm, receiver, "readableEnded", &value) && mal_value_is_truthy(value)
        && net_get(vm, receiver, "writableEnded", &value) && mal_value_is_truthy(value);
}

/* Node's Writable refuses a write after end or destroy without throwing: the callback
 * gets the error on the next tick, and a socket that is still open is destroyed with it.
 * end() reports a refused final chunk to its callback after the destroy's 'error'. A
 * closed socket has released its state and counts as destroyed. */
static MalValue net_refuse_write(
    MalVm *vm, MalValue receiver, MalNodeNetSocketState *state, MalValue callback, bool from_end) {
    MalValue roots[] = {receiver, callback, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!from_end && net_ended_by_peer(vm, receiver))
        roots[2] = mal_node_code_error(
            vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "This socket has been ended by the other party", "EPIPE");
    else if (vm->completion.kind == MAL_COMPLETION_THROW)
        roots[2] = mal_value_new_undefined();
    else
        roots[2] = state != nullptr && state->ending
            ? mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "write after end", "ERR_STREAM_WRITE_AFTER_END")
            : mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Cannot call write after a stream was destroyed",
                "ERR_STREAM_DESTROYED");
    bool report = vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_callable(callback);
    if (report && !from_end) net_next_tick(vm, receiver, net_write_error_task, roots + 1, 2);
    if (vm->completion.kind != MAL_COMPLETION_THROW && state != nullptr && !state->destroyed)
        net_socket_destroy(vm, receiver, roots + 2, 1, mal_value_new_undefined(), mal_value_new_undefined());
    if (report && from_end && vm->completion.kind != MAL_COMPLETION_THROW)
        net_next_tick(vm, receiver, net_write_error_task, roots + 1, 2);
    mal_gc_unroot(&root);
    return mal_value_new_boolean(false);
}

/* Slots: [socket, callback]. */
static MalValue net_write_done_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue null = mal_value_new_null();
    mal_vm_call_value(vm, mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1),
        mal_value_new_undefined(), &null, 1);
    return mal_value_new_undefined();
}

/* A new write may reach the transport immediately once every preceding write is complete. */
static bool net_writes_idle(const MalNodeNetSocketState *state) {
    return state->connected && !state->resolving && !state->destroyed && !state->ending && !state->write_in_flight
        && state->write_head == nullptr && state->tls_first_write == 0;
}

/* Borrows a byte view's memory for a synchronous write; strings and shared memory need a copy. */
static bool net_chunk_view(MalValue chunk, const byte **view, usize *length) {
    if (!mal_value_is_typed_array_object(chunk)) return false;
    MalTypedArrayObject *array = mal_value_to_typed_array_object(chunk);
    if (mal_typed_array_object_is_out_of_bounds(array) || array->buffer->shared_memory != nullptr) return false;
    *length = mal_typed_array_object_byte_length(array);
    // An empty buffer has no memory to offset into.
    *view = *length == 0 ? nullptr : array->buffer->data + array->byte_offset;
    return true;
}

/*
 * Node keeps a socket's write queue in its Writable state, where writableLength reads
 * it and libraries such as ws read _writableState.length directly. Native writes bypass
 * that state, so the queued bytes and the drain flag are mirrored into it as they change.
 */
static void net_sync_write_state(MalVm *vm, MalNodeNetSocketState *state) {
    if (!mal_value_is_object(state->receiver)) return;
    MalPropertyLookup writable = mal_object_get_own_static(
        vm, mal_value_to_object(state->receiver), (const byte *) "_writableState");
    if (!writable.present || !mal_value_is_object(writable.desc.value)) return;
    usize length = state->pending_write_bytes;
    mal_node_stream_state_set(vm, writable.desc.value, "length",
        length <= INT32_MAX ? mal_value_from_i32((i32) length) : mal_value_from_f64((f64) length));
    mal_node_stream_state_set(vm, writable.desc.value, "needDrain", mal_value_new_boolean(state->backpressured));
}

/* Node's writableEnded reads the Writable state's `ending`, which native ends set here. */
static void net_mark_write_ending(MalVm *vm, MalValue receiver) {
    MalPropertyLookup writable = mal_object_get_own_static(
        vm, mal_value_to_object(receiver), (const byte *) "_writableState");
    if (!writable.present || !mal_value_is_object(writable.desc.value)) return;
    mal_node_stream_state_set(vm, writable.desc.value, "ending", mal_value_new_boolean(true));
}

/* A write that leaves writableLength at this mark returns false; Node fixes it when the socket is built. */
static bool net_write_high_water(MalVm *vm, MalNodeNetSocketState *state, usize *out) {
    if (!state->write_high_water_read) {
        MalValue value;
        f64 number;
        if (!net_get(vm, state->receiver, "writableHighWaterMark", &value) || !mal_vm_to_number(vm, value, &number))
            return false;
        state->write_high_water = number > 0 ? (usize) number : 0;
        state->write_high_water_read = true;
    }
    *out = state->write_high_water;
    return true;
}

static MalValue net_write(MalVm *vm, MalValue receiver, MalNodeNetSocketState *state, const MalValue *args, i32 argc,
    MalValue callback, bool from_end) {
    byte *bytes = nullptr;
    const byte *view = nullptr;
    usize length = 0;
    bool idle = argc > 0 && net_writes_idle(state);
    if (!idle || !net_chunk_view(args[0], &view, &length)) {
        if (argc < 1 || !net_chunk_bytes(vm, args[0], &bytes, &length)) return mal_value_new_boolean(false);
        view = bytes;
    }
    if (state->destroyed || state->ending) {
        free(bytes);
        return net_refuse_write(vm, receiver, state, callback, from_end);
    }
    if (length == 0 && !state->secure) {
        free(bytes);
        if (!mal_value_is_undefined(callback)) {
            mal_vm_call_value(vm, callback, mal_value_new_undefined(), nullptr, 0);
        }
        return mal_value_new_boolean(true);
    }
    // TLS can seal from the borrowed view now, but Writable keeps it charged until the
    // transport reports that its ciphertext drained. Plain TCP can complete in this call.
    usize written = idle && length != 0 ? mal_tcp_try_write(mal_host(vm), state->operation, view, length) : 0;
    usize charged = length;
    state->bytes_written += length;
    if (written == length && !state->secure) {
        free(bytes);
        if (state->idle_timeout != nullptr) {
            net_refresh_idle_timeout(vm, state->idle_timeout);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
        }
        // Node runs a synchronously completed write's callback on the next tick.
        if (!mal_value_is_undefined(callback)) net_next_tick(vm, receiver, net_write_done_task, &callback, 1);
        return mal_value_new_boolean(true);
    }
    if (written == length) {
        free(bytes);
        bytes = nullptr;
        written = 0;
        length = 0;
    } else if (bytes == nullptr) {
        bytes = malloc(length - written);
        if (bytes == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_boolean(false);
        }
        memcpy(bytes, view + written, length - written);
        length -= written;
        written = 0;
    }
    MalNodeNetWrite *write = calloc(1, sizeof(MalNodeNetWrite));
    if (write == nullptr) {
        free(bytes);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_boolean(false);
    }
    write->token = state->next_write_token++;
    write->bytes = bytes;
    write->length = length;
    write->offset = written;
    write->charged = charged;
    write->callback = callback;
    write->async_context = mal_async_context_capture(vm);
    if (state->write_tail == nullptr) state->write_head = write;
    else state->write_tail->next = write;
    state->write_tail = write;
    state->pending_write_bytes += charged;
    usize high_water;
    if (!net_write_high_water(vm, state, &high_water)) return mal_value_new_undefined();
    bool below_high_water = state->pending_write_bytes == 0 || state->pending_write_bytes < high_water;
    if (!below_high_water) state->backpressured = true;
    net_sync_write_state(vm, state);
    if (!net_pump_writes(state)) return mal_value_new_boolean(false);
    if (state->idle_timeout != nullptr) {
        net_refresh_idle_timeout(vm, state->idle_timeout);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    }
    return mal_value_new_boolean(below_high_water);
}

static MalValue net_socket_write(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    MalValue callback = argc > 1 && mal_value_is_callable(args[argc - 1])
        ? args[argc - 1] : mal_value_new_undefined();
    if (state == nullptr) return net_refuse_write(vm, receiver, nullptr, callback, false);
    return net_write(vm, receiver, state, args, argc, callback, false);
}

static MalValue net_socket_end(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    bool chunk = argc > 0 && !mal_value_is_nil(args[0]) && !mal_value_is_callable(args[0]);
    MalValue destroyed = mal_value_new_undefined();
    if (state == nullptr && !net_get(vm, receiver, "destroyed", &destroyed)) return mal_value_new_undefined();
    // Without a transport to end, only the callback is left to answer.
    if (state == nullptr ? !chunk || mal_value_is_truthy(destroyed) : !chunk && (state->destroyed || state->ending))
        return mal_node_stream_end(vm, receiver, args, argc);
    if (state == nullptr) return receiver;
    MalValue callback = mal_value_new_undefined();
    if (argc > 0 && mal_value_is_callable(args[argc - 1])) {
        callback = args[argc - 1];
        argc--;
    }
    if (chunk && (state->destroyed || state->ending)) {
        net_write(vm, receiver, state, args, argc, callback, true);
        return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : receiver;
    }
    if (mal_value_is_callable(callback)) mal_node_stream_append_end_callback(vm, receiver, callback);
    if (chunk) {
        net_write(vm, receiver, state, args, argc, mal_value_new_undefined(), true);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    }
    state->ending = true;
    net_mark_write_ending(vm, receiver);
    net_put(vm, receiver, "writable", mal_value_new_boolean(false));
    net_maybe_shutdown_write(state);
    return receiver;
}

static void net_dispatch_terminal(
    MalVm *vm, MalNodeNetSocketState *state, MalHostTask *task, MalTcpTerminal *terminal);

/* Between transports there is no host terminal to deliver close after destroy. */
static MalValue net_resolving_close_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue socket = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalNodeNetSocketState *state = net_state(socket);
    if (state == nullptr || !state->resolving) return mal_value_new_undefined();
    net_state_unlink(state);
    MalValue values[] = {socket, state->destroy_error};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    MalHostTask cancelled = {.kind = MAL_HOST_TASK_TERMINAL, .result = MAL_HOST_TERMINAL_CANCELLED};
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, state->async_context);
    net_dispatch_terminal(vm, state, &cancelled, nullptr);
    net_state_free(state);
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue net_destroy_error_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    MalValue socket = mal_native_function_object_get_slot(task, 0);
    MalValue error = mal_native_function_object_get_slot(task, 1);
    net_emit(vm, socket, "error", &error, 1);
    return mal_value_new_undefined();
}

/* Slots: [socket, error]. */
static MalValue net_fail_end_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    mal_node_stream_fail_end_callbacks(vm, mal_native_function_object_get_slot(task, 0),
        mal_native_function_object_get_slot(task, 1));
    return mal_value_new_undefined();
}

static MalValue net_end_destroyed_error(MalVm *vm) {
    return mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        "Cannot call end after a stream was destroyed", "ERR_STREAM_DESTROYED");
}

static MalValue net_unconnected_close_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue socket = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    net_emit(vm, socket, "close", nullptr, 0);
    return mal_value_new_undefined();
}

static MalValue net_unconnected_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalValue error = argc > 0 ? args[0] : mal_value_new_undefined();
    if (argc > 1 && mal_value_is_callable(args[1])) {
        mal_vm_call_value(vm, args[1], mal_value_new_undefined(), &error, 1);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        net_next_tick(vm, receiver, net_unconnected_close_task, nullptr, 0);
    }
    return mal_value_new_undefined();
}

static MalValue net_socket_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    if (state == nullptr) {
        MalNodeNetSocketState *wrapped = net_index_find(NET_BY_TLS_PARENT, net_object_key(receiver));
        if (wrapped != nullptr && wrapped->vm == vm) {
            net_socket_destroy(vm, wrapped->receiver, args, argc, new_target, callee);
            return receiver;
        }
    }
    net_clear_idle_timeout(vm, receiver, state);
    if (state == nullptr) {
        // Even without a handle, the default socket hook owns 'close'.
        if (mal_value_is_object(receiver)) {
            mal_node_stream_set_emit_close(vm, receiver, false);
        }
        MalValue method;
        MalValue prototype = vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_PROTOTYPE];
        if (!net_get(vm, prototype, "destroy", &method)) return mal_value_new_undefined();
        MalCompletion completion = mal_vm_call_value(vm, method, receiver, args, argc);
        return completion.kind == MAL_COMPLETION_THROW
            ? mal_value_new_undefined() : completion.value;
    }
    if (state->destroyed) return receiver;
    state->destroyed = true;
    net_put(vm, receiver, "readable", mal_value_new_boolean(false));
    net_put(vm, receiver, "writable", mal_value_new_boolean(false));
    state->destroy_error = argc > 0 ? args[0] : mal_value_new_undefined();
    net_put(vm, receiver, "destroyed", mal_value_new_boolean(true));
    net_set(vm, receiver, "connecting", mal_value_new_boolean(false));
    if (state->write_head == nullptr && mal_node_stream_awaits_finish(vm, receiver)) {
        MalValue error = mal_value_is_nil(state->destroy_error) ? net_end_destroyed_error(vm) : state->destroy_error;
        MalRootSpan root;
        mal_gc_root(&root, &error, 1);
        net_next_tick(vm, receiver, net_fail_end_task, &error, 1);
        mal_gc_unroot(&root);
    }
    // The error follows _destroy's callback. The close still comes from the transport.
    if (!mal_value_is_nil(state->destroy_error)) {
        mal_node_stream_record_error(vm, receiver, state->destroy_error);
        net_next_tick(vm, receiver, net_destroy_error_task, &state->destroy_error, 1);
    }
    if (state->resolving) {
        net_next_tick(vm, receiver, net_resolving_close_task, nullptr, 0);
    } else {
        mal_tcp_cancel(mal_host(vm), state->operation);
    }
    return receiver;
}

static void net_socket_reset(MalVm *vm, MalValue receiver, MalNodeNetSocketState *state) {
    net_clear_idle_timeout(vm, receiver, state);
    state->destroyed = true;
    net_put(vm, receiver, "readable", mal_value_new_boolean(false));
    net_put(vm, receiver, "writable", mal_value_new_boolean(false));
    state->destroy_error = mal_value_new_undefined();
    net_put(vm, receiver, "destroyed", mal_value_new_boolean(true));
    mal_tcp_reset(mal_host(vm), state->operation);
}

/* Slots: [socket]; a reset requested while connecting waits for the connection. */
static MalValue net_reset_on_connect(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue socket = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    MalNodeNetSocketState *state = net_state(socket);
    if (state != nullptr && !state->destroyed) net_socket_reset(vm, socket, state);
    return mal_value_new_undefined();
}

// Node's Socket.prototype.resetAndDestroy: close a TCP connection with an RST.
static MalValue net_socket_reset_and_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    MalValue roots[] = {receiver, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (state == nullptr || state->destroyed) {
        roots[1] = mal_node_code_error(
            vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Socket is closed", "ERR_SOCKET_CLOSED");
        (void) net_call_method(vm, roots[0], "destroy", &roots[1], 1);
    } else if (state->path != nullptr || state->secure || state->tls_server) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                            "This handle type cannot be sent", "ERR_INVALID_HANDLE_TYPE");
    } else if (!state->connected) {
        roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "connect"));
        roots[2] = mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) "reset"), net_reset_on_connect,
                roots, 1));
        (void) net_call_method(vm, roots[0], "once", roots + 1, 2);
    } else {
        net_socket_reset(vm, roots[0], state);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : receiver;
}

static MalValue net_call_readable_method(
    MalVm *vm, MalValue receiver, const char *name) {
    MalValue method;
    MalValue prototype = vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_PROTOTYPE];
    if (!net_get(vm, prototype, name, &method)) return mal_value_new_undefined();
    MalCompletion completion = mal_vm_call_value(
        vm, method, receiver, nullptr, 0);
    return completion.kind == MAL_COMPLETION_THROW
        ? mal_value_new_undefined() : completion.value;
}

static MalValue net_socket_pause(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    return net_call_readable_method(vm, receiver, "pause");
}

static MalValue net_socket_resume(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    return net_call_readable_method(vm, receiver, "resume");
}

// Node's Socket._read: the stream wants data, so restart a transport that waits for that.
static MalValue net_socket_read(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    MalNodeNetSocketState *state = net_read_backpressured == 0 ? nullptr : net_state(receiver);
    if (state != nullptr) net_read_unblock(vm, state);
    return mal_value_new_undefined();
}

static MalValue net_ready_state(MalVm *vm, MalValue socket, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue connecting, readable, writable;
    if (!net_get(vm, socket, "connecting", &connecting) || !net_get(vm, socket, "readable", &readable)
        || !net_get(vm, socket, "writable", &writable)) return mal_value_new_undefined();
    const char *name = mal_value_is_truthy(connecting) ? "opening"
        : mal_value_is_truthy(readable) ? (mal_value_is_truthy(writable) ? "open" : "readOnly")
        : mal_value_is_truthy(writable) ? "writeOnly" : "closed";
    return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) name));
}

static MalValue net_bytes_read(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    return mal_value_from_f64(state == nullptr ? 0 : (f64) state->bytes_read);
}

static MalValue net_bytes_written(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    return mal_value_from_f64(state == nullptr ? 0 : (f64) state->bytes_written);
}

/* Node's deprecated alias of writableLength, defined only while the socket has a handle. */
static MalValue net_buffer_size(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    if (state == nullptr || state->destroyed) return mal_value_new_undefined();
    return mal_value_from_f64((f64) state->pending_write_bytes);
}

static MalValue net_socket_set_ref(MalVm *vm, MalValue receiver, MalValue method, bool referenced) {
    MalNodeNetSocketState *state = net_state(receiver);
    if (state != nullptr && !state->resolving) {
        mal_tcp_set_referenced(mal_host(vm), state->operation, referenced);
    } else {
        MalValue args[] = {mal_value_from_string(mal_intrinsic_ascii(vm, "connect")), method};
        net_call_method(vm, receiver, "once", args, 2);
    }
    return receiver;
}

static MalValue net_socket_ref(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    return net_socket_set_ref(vm, receiver, callee, true);
}

static MalValue net_socket_unref(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    return net_socket_set_ref(vm, receiver, callee, false);
}

bool mal_node_net_keep_alive_options(MalVm *vm, const MalValue *args, i32 argc, MalNetKeepAlive *out) {
    static const char *names[] = {"enable", "initialDelay", "interval", "count"};
    MalValue values[4] = {0};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    bool object = argc > 0 && mal_value_is_object(args[0]);
    bool ok = true;
    i32 settings[3] = {0};
    for (i32 i = 0; ok && i < 4; i++) {
        if (object) ok = net_get(vm, args[0], names[i], &values[i]);
        else values[i] = i < argc ? args[i] : mal_value_new_undefined();
    }
    for (i32 i = 1; ok && i < 4; i++) {
        f64 number;
        if (mal_value_is_undefined(values[i])) continue;
        ok = mal_vm_to_number(vm, values[i], &number);
        if (ok) settings[i - 1] = mal_ops_number_value_to_i32(mal_value_from_f64(i == 3 ? number : number / 1000));
    }
    if (ok) *out = (MalNetKeepAlive) {mal_value_is_truthy(values[0]), settings[0], settings[1], settings[2]};
    mal_gc_unroot(&root);
    return ok;
}

static MalValue net_socket_set_keep_alive(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNetKeepAlive options;
    if (!mal_node_net_keep_alive_options(vm, args, argc, &options)) return mal_value_new_undefined();
    MalNodeNetSocketState *state = net_state(receiver);
    if (state != nullptr) {
        state->keep_alive = options;
        if (!state->resolving) (void) mal_tcp_set_keep_alive(mal_host(vm), state->operation, options);
    }
    return receiver;
}

static MalValue net_socket_set_no_delay(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    bool enabled = argc < 1 || mal_value_is_undefined(args[0])
        || mal_value_is_truthy(args[0]);
    if (state != nullptr && !state->resolving) {
        (void) mal_tcp_set_no_delay(mal_host(vm), state->operation, enabled);
    }
    return receiver;
}

static MalValue net_create_connection(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalCompletion socket = mal_vm_construct_value(
        vm, vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_CONSTRUCTOR], args,
        argc > 0 && mal_value_is_object(args[0]) ? 1 : 0);
    if (socket.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalValue result = socket.value;
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    net_socket_connect(vm, result, args, argc,
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_value_new_undefined() : result;
}

static void net_scan_servers(MalVm *vm);

/* Sockets whose close is being reported. No receiver finds them, but their writes' callbacks
 * are still to be called. */
static MAL_ISOLATE_LOCAL MalNodeNetSocketState *net_closing;

static void net_scan_sockets(MalVm *vm, const MalNodeNetSocketState *state) {
    for (; state != nullptr; state = state->next) {
        if (state->vm != vm) continue;
        mal_gc_mark_value(state->receiver);
        mal_gc_mark_value(state->destroy_error);
        mal_gc_mark_value(state->tls_options);
        mal_gc_mark_value(state->tls_hostname);
        mal_gc_mark_value(state->tls_parent);
        mal_gc_mark_value(state->lookup_callback);
        mal_gc_mark_value(state->attempt_errors);
        mal_gc_mark_value(state->server);
        mal_gc_mark_value(
            mal_async_internal_value((MalHeapHeader *) state->async_context));
        mal_gc_mark_value(
            mal_async_internal_value((MalHeapHeader *) state->tls_context));
        for (MalNodeNetWrite *write = state->write_head;
             write != nullptr; write = write->next) {
            mal_gc_mark_value(write->callback);
            mal_gc_mark_value(
                mal_async_internal_value((MalHeapHeader *) write->async_context));
        }
    }
}

static void net_scan_roots(MalVm *vm, void *data) {
    (void) data;
    net_scan_servers(vm);
    net_scan_sockets(vm, net_sockets);
    net_scan_sockets(vm, net_closing);
}

/* Keep the callback and its context in the scanned queue while updating Writable state. */
static void net_finish_head_write(MalVm *vm, MalNodeNetSocketState *state, MalValue error) {
    MalNodeNetWrite *write = state->write_head;
    if (write->token > state->tls_completed_token) {
        state->pending_write_bytes -= write->charged;
        net_sync_write_state(vm, state);
    }
    state->write_head = write->next;
    if (state->write_head == nullptr) state->write_tail = nullptr;
    MalValue callback = write->callback;
    MalAsyncContext *async_context = write->async_context;
    free(write->bytes);
    free(write);
    if (mal_value_is_undefined(callback)) return;
    MalRootSpan root;
    mal_gc_root(&root, &callback, 1);
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, async_context);
    mal_vm_call_value(vm, callback, mal_value_new_undefined(), &error, 1);
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&root);
}

/* Fails the writes a lost connection leaves as Node's Writable does: the one it had begun
 * with `current`, those behind it and end()'s callbacks with `rest`. Once a callback
 * throws, the others are dropped. */
static void net_fail_writes(MalVm *vm, MalNodeNetSocketState *state, MalValue current, MalValue rest) {
    MalValue roots[] = {current, rest};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    state->destroyed = true;
    state->backpressured = false;
    for (usize i = 0; state->write_head != nullptr && vm->completion.kind != MAL_COMPLETION_THROW; i = 1)
        net_finish_head_write(vm, state, roots[i]);
    if (vm->completion.kind != MAL_COMPLETION_THROW) mal_node_stream_fail_end_callbacks(vm, state->receiver, roots[1]);
    mal_gc_unroot(&root);
}

static void net_tls_batch_complete(MalVm *vm, MalNodeNetSocketState *state, u64 token) {
    MalNodeNetWrite *part = state->tls_batch_cursor;
    if (state->destroyed || !state->write_in_flight || part->token != token) return;
    usize consumed = state->active_segment;
    state->write_in_flight = false;
    state->active_segment = 0;
    for (;;) {
        usize available = part->length - part->offset;
        if (available > consumed) {
            part->offset += consumed;
            break;
        }
        consumed -= available;
        part->offset = part->length;
        state->tls_batch_written += part->charged;
        if (part == state->tls_batch_tail) {
            part = nullptr;
            break;
        }
        part = part->next;
        if (consumed == 0 && part->length > part->offset) break;
    }
    state->tls_batch_cursor = part;
    if (state->idle_timeout != nullptr) {
        net_refresh_idle_timeout(vm, state->idle_timeout);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    }
    if (part != nullptr) {
        net_submit_tls_batch(state);
        return;
    }
    state->tls_completed_token = state->tls_batch_tail->token;
    state->tls_batch_tail = nullptr;
    state->pending_write_bytes -= state->tls_batch_written;
    state->tls_batch_written = 0;
    bool drained = state->backpressured && state->pending_write_bytes == 0;
    if (drained) state->backpressured = false;
    net_sync_write_state(vm, state);
    if (!net_pump_writes(state)) return;
    if (drained && !state->ending && !state->destroyed) net_emit(vm, state->receiver, "drain", nullptr, 0);
    while (state->write_head != nullptr && state->write_head->token <= state->tls_completed_token
        && vm->completion.kind != MAL_COMPLETION_THROW)
        net_finish_head_write(vm, state, mal_value_new_null());
    if (vm->completion.kind != MAL_COMPLETION_THROW) net_maybe_shutdown_write(state);
}

/* A native TLS write still owns its callbacks when destroy closes the descriptor.
 * Writable rejects the later buffered entries with the stream's destroy error. */
static void net_fail_tls_writes(MalVm *vm, MalNodeNetSocketState *state, int error_number) {
    state->destroyed = true;
    state->backpressured = false;
    MalValue error = mal_node_socket_error(vm, error_number, "write", nullptr, 0);
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    u64 submitted = state->tls_batch_tail == nullptr ? 0 : state->tls_batch_tail->token;
    while (state->write_head != nullptr && vm->completion.kind != MAL_COMPLETION_THROW) {
        u64 token = state->write_head->token;
        MalValue reason = token > submitted && !mal_value_is_nil(state->destroy_error) ? state->destroy_error : error;
        net_finish_head_write(vm, state, token <= state->tls_completed_token ? mal_value_new_null() : reason);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        mal_node_stream_fail_end_callbacks(vm, state->receiver,
            mal_value_is_nil(state->destroy_error) ? error : state->destroy_error);
    mal_gc_unroot(&root);
}

static void net_tls_checked(void *owner) {
    MalNodeNetSocketState *state = owner;
    MalVm *vm = state->vm;
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, state->realm);
#endif
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, state->async_context);
    net_tls_batch_complete(vm, state, state->tls_batch_cursor->token);
    mal_async_context_scope_exit(vm, &scope);
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif
}

static void net_write_complete(MalVm *vm, MalNodeNetSocketState *state, u64 token) {
    if (state->tls_batch_cursor != nullptr) {
        net_tls_batch_complete(vm, state, token);
        return;
    }
    MalNodeNetWrite *write = state->write_head;
    if (write == nullptr || write->token != token || !state->write_in_flight) return;
    if (state->secure && state->tls_first_write == 0) {
        // A write submitted while connecting can finish after TLS authorizes the socket.
        state->tls_batch_cursor = write;
        state->tls_batch_tail = write;
        net_tls_batch_complete(vm, state, token);
        return;
    }
    write->offset += state->active_segment;
    state->active_segment = 0;
    state->write_in_flight = false;
    if (state->idle_timeout != nullptr) {
        net_refresh_idle_timeout(vm, state->idle_timeout);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    }
    // The kernel just had room: give it all it takes of the queue now rather than one segment per turn.
    // A callback can write, destroy or start TLS, so each pass rechecks the state.
    while ((write = state->write_head) != nullptr && vm->completion.kind != MAL_COMPLETION_THROW) {
        if (write->offset < write->length) {
            if (state->write_in_flight || state->destroyed || state->secure || state->tls_first_write != 0) break;
            usize written = mal_tcp_try_write(
                mal_host(vm), state->operation, write->bytes + write->offset, write->length - write->offset);
            write->offset += written;
            if (write->offset < write->length) break;
        }
        net_finish_head_write(vm, state, mal_value_new_null());
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    if (state->backpressured && state->write_head == nullptr) {
        state->backpressured = false;
        net_sync_write_state(vm, state);
        net_emit(vm, state->receiver, "drain", nullptr, 0);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        net_pump_writes(state);
        net_maybe_shutdown_write(state);
    }
}

static MalNodeNetServerState *net_server_state(MalValue receiver);

static MalValue net_tls_info_value(MalVm *vm, MalNodeNetSocketState *state, int kind) {
    byte text[256];
    i64 length = state->destroyed ? -1
        : mal_tcp_tls_info(mal_host(vm), state->operation, kind, text, sizeof(text));
    if (length < 0 || (usize) length > sizeof(text)) return mal_value_new_undefined();
    MalString *string = mal_string_from_utf8(&vm->heap, text, (usize) length);
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

static MalValue net_tls_get_protocol(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    MalValue value = state == nullptr ? mal_value_new_undefined()
        : net_tls_info_value(vm, state, MAL_TLS_INFO_PROTOCOL);
    return mal_value_is_undefined(value) ? mal_value_new_null() : value;
}

static MalValue net_tls_get_cipher(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    if (state == nullptr) return mal_value_new_undefined();
    MalValue roots[] = {
        net_tls_info_value(vm, state, MAL_TLS_INFO_CIPHER), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    if (mal_value_is_undefined(roots[0])) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "name", roots[0], NET_VISIBLE);
    roots[1] = net_tls_info_value(vm, state, MAL_TLS_INFO_CIPHER_STANDARD);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "standardName", roots[1], NET_VISIBLE);
    roots[1] = net_tls_info_value(vm, state, MAL_TLS_INFO_PROTOCOL);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "version", roots[1], NET_VISIBLE);
    MalValue result = roots[2];
    mal_gc_unroot(&root);
    return result;
}

static MalValue net_tls_get_session(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    MalValue session;
    return mal_value_is_object(receiver) && net_get(vm, receiver, "_malSession", &session) ? session
        : mal_value_new_undefined();
}

static MalValue net_tls_is_session_reused(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm, (void) args, (void) argc, (void) new_target, (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    return mal_value_new_boolean(state != nullptr && state->tls_reused);
}

// Node reports the client's key exchange group, `null` on a server and `{}` before a handshake.
static MalValue net_tls_get_ephemeral_key_info(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    if (state != nullptr && state->tls_server) return mal_value_new_null();
    byte text[64];
    i64 length = state == nullptr || state->destroyed ? -1
        : mal_tcp_tls_info(mal_host(vm), state->operation, MAL_TLS_INFO_KX_GROUP, text, sizeof(text) - 1);
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    const byte *colon = length > 0 && (usize) length < sizeof(text) ? memchr(text, ':', (usize) length) : nullptr;
    if (colon != nullptr) {
        text[length] = '\0';
        MalObject *info = mal_value_to_object(roots[0]);
        mal_intrinsic_define_data(vm, info, (const byte *) "type",
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "ECDH")), NET_VISIBLE);
        MalString *name = mal_string_from_utf8(&vm->heap, text, (usize) (colon - text));
        if (name == nullptr) {
            mal_vm_throw_allocation_error(vm);
        } else {
            roots[1] = mal_value_from_string(name);
            mal_intrinsic_define_data(vm, info, (const byte *) "name", roots[1], NET_VISIBLE);
            mal_intrinsic_define_data(vm, info, (const byte *) "size",
                mal_value_from_i32(atoi((const char *) colon + 1)), NET_VISIBLE);
        }
    }
    mal_gc_unroot(&root);
    return roots[0];
}

// Rustls keeps no record of the peer's signature_algorithms, so no pair is reported shared.
static MalValue net_tls_get_shared_sigalgs(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    return mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
}

/* Node's 'session' event: one Buffer per ticket the server issued. Rustls cannot serialize a
 * session, so each Buffer is a token that `session` resumes within this process. Node asks
 * OpenSSL for sessions only once a 'session' listener exists, so `emit` is false for tickets
 * that arrived before one did; getSession() still returns them. */
static void net_tls_emit_sessions(MalVm *vm, MalNodeNetSocketState *state, bool emit) {
    if (state->tls_server || state->destroyed) return;
    const MalTlsClient *session = mal_tcp_tls_session(mal_host(vm), state->operation);
    const MalTlsTicket *ticket;
    while (session != nullptr && vm->completion.kind != MAL_COMPLETION_THROW
           && (ticket = mal_tls_client_next_ticket(session)) != nullptr) {
        byte token[32];
        intptr_t length = mal_tls_ticket_export(ticket, token, sizeof(token));
        if (length < 0) continue;
        MalValue buffer = mal_node_buffer_encode_bytes(vm, token, (usize) length, mal_value_new_undefined(), true);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        MalRootSpan root;
        mal_gc_root(&root, &buffer, 1);
        mal_intrinsic_define_data(vm, mal_value_to_object(state->receiver), (const byte *) "_malSession", buffer,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        if (emit) net_emit(vm, state->receiver, "session", &buffer, 1);
        mal_gc_unroot(&root);
        if (state->destroyed) return;
        session = mal_tcp_tls_session(mal_host(vm), state->operation);
    }
}

// Node keeps a repeated name attribute (several OU, say) as an array of its values.
static void net_x509_name_add(MalVm *vm, MalValue name, const char *key, MalValue value) {
    MalKey property = mal_intrinsic_string_key(vm, (const byte *) key);
    MalPropertyLookup existing = mal_object_get_own(mal_value_to_object(name), property);
    if (!existing.present) {
        mal_object_set(mal_value_to_object(name), property, value);
        return;
    }
    MalValue roots[] = {value, existing.desc.value, property.value};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_array_object(roots[1])) {
        MalArrayObject *array = mal_intrinsic_new_array(vm, 0);
        (void) mal_array_object_set(array, mal_key_index(0), roots[1]);
        roots[1] = mal_value_from_array_object(array);
        property.value = roots[2];
        mal_object_set(mal_value_to_object(name), property, roots[1]);
    }
    MalArrayObject *array = mal_value_to_array_object(roots[1]);
    (void) mal_array_object_set(array, mal_key_index(mal_array_object_length(array)), roots[0]);
    mal_gc_unroot(&root);
}

static MalValue net_peer_certificate_at(MalVm *vm, const MalTlsClient *session, usize index,
    usize length) {
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    byte *der = malloc(length);
    if (der == nullptr || mal_tls_session_peer_certificate(session, index, nullptr, der, length) != (intptr_t) length) {
        mal_vm_throw_allocation_error(vm);
        free(der);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    intptr_t records_length = mal_tls_x509_describe(der, (usize) length, nullptr, 0);
    byte *records = records_length > 0 ? malloc((usize) records_length) : nullptr;
    if (records != nullptr && mal_tls_x509_describe(der, (usize) length, records, (usize) records_length) == records_length) {
        roots[1] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        roots[2] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        net_set(vm, roots[0], "subject", roots[1]);
        net_set(vm, roots[0], "issuer", roots[2]);
        MalX509Record record;
        for (usize at = 0; mal_x509_record_next(records, (usize) records_length, &at, &record);) {
            if (record.kind == 'B') {
                byte *copy = malloc(record.value_length);
                if (copy == nullptr) {
                    mal_vm_throw_allocation_error(vm);
                    break;
                }
                memcpy(copy, record.value, record.value_length);
                roots[3] = mal_node_buffer_from_owned_bytes(vm, copy, record.value_length);
                if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            } else {
                roots[3] = mal_value_from_string(mal_string_from_utf8(&vm->heap, record.value, record.value_length));
            }
            if (record.kind == 'S' || record.kind == 'I') {
                net_x509_name_add(vm, record.kind == 'S' ? roots[1] : roots[2], record.key, roots[3]);
            } else {
                net_set(vm, roots[0], record.key, roots[3]);
            }
        }
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            roots[3] = mal_node_buffer_from_owned_bytes(vm, der, (usize) length);
            der = nullptr;
            if (vm->completion.kind != MAL_COMPLETION_THROW) net_set(vm, roots[0], "raw", roots[3]);
        }
    } else if (records_length > 0) {
        mal_vm_throw_allocation_error(vm);
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unable to decode the TLS peer certificate");
    }
    free(records);
    free(der);
    mal_gc_unroot(&root);
    return roots[0];
}

MalValue mal_node_tls_peer_certificate(MalVm *vm, const MalTlsClient *session, bool detailed) {
    if (session == nullptr) return mal_value_new_null();
    MalValue roots[3] = {0};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (usize index = 0;; index++) {
        usize issuer = SIZE_MAX;
        intptr_t length = mal_tls_session_peer_certificate(session, index,
            detailed ? &issuer : nullptr, nullptr, 0);
        if (length <= 0) {
            if (index == 0) roots[0] = mal_value_from_object(mal_intrinsic_new_object(vm));
            break;
        }
        roots[2] = net_peer_certificate_at(vm, session, index, (usize) length);
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        if (index == 0) roots[0] = roots[2];
        else net_set(vm, roots[1], "issuerCertificate", roots[2]);
        if (!detailed || issuer == SIZE_MAX) break;
        if (issuer == index) {
            net_set(vm, roots[2], "issuerCertificate", roots[2]);
            break;
        }
        roots[1] = roots[2];
    }
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

static MalValue net_tls_get_peer_certificate(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    if (state == nullptr || state->destroyed) return mal_value_new_null();
    const MalTlsClient *session = mal_tcp_tls_session(mal_host(vm), state->operation);
    return session == nullptr ? mal_value_from_object(mal_intrinsic_new_object(vm))
        : mal_node_tls_peer_certificate(vm, session, argc > 0 && mal_value_is_truthy(args[0]));
}

static MalValue net_tls_error(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalValue error = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue released;
    if (!net_emit(vm, receiver, "_tlsError", &error, 1)
        || !net_get(vm, receiver, "_controlReleased", &released)) return mal_value_new_undefined();
    return mal_value_is_truthy(released) ? error : mal_value_new_null();
}

static MalValue net_tls_release_control(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalValue released;
    if (!net_get(vm, receiver, "_controlReleased", &released) || mal_value_is_truthy(released))
        return mal_value_new_boolean(false);
    net_put(vm, receiver, "_controlReleased", mal_value_new_boolean(true));
    MalValue listener;
    if (net_get(vm, receiver, "_tlsError", &listener)) {
        MalValue remove[] = {mal_value_from_string(mal_intrinsic_ascii(vm, "error")), listener};
        (void) net_call_method(vm, receiver, "removeListener", remove, 2);
    }
    return mal_value_new_boolean(true);
}

static MalValue net_tls_server_error(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    MalNativeFunctionObject *listener = mal_value_to_native_function_object(callee);
    MalValue released;
    if (mal_value_is_truthy(mal_native_function_object_get_slot(listener, 1))
        || !net_get(vm, receiver, "_controlReleased", &released) || mal_value_is_truthy(released))
        return mal_value_new_undefined();
    // Both events can report the same handshake failure through this listener.
    mal_native_function_object_set_slot(listener, 1, mal_value_new_boolean(true));
    MalValue server = mal_native_function_object_get_slot(listener, 0);
    MalValue error[] = {argc > 0 ? args[0] : mal_value_new_undefined(), receiver};
    net_emit(vm, server, "tlsClientError", error, 2);
    return mal_value_new_undefined();
}

bool mal_node_net_tls_init_socket(MalVm *vm, MalValue socket, MalValue server, bool release_control) {
    MalValue listen[] = {mal_value_from_string(mal_intrinsic_ascii(vm, "error")), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, listen, countof(listen));
    net_put(vm, socket, "_controlReleased", mal_value_new_boolean(false));
    if (net_get(vm, socket, "_tlsError", &listen[1])
        && net_call_method(vm, socket, "on", listen, 2).kind != MAL_COMPLETION_THROW) {
        if (release_control) {
            (void) net_call_method(vm, socket, "_releaseControl", nullptr, 0);
        } else if (mal_value_is_object(server)) {
            MalValue slots[] = {server, mal_value_new_boolean(false)};
            listen[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, "onSocketTLSError"), 1, net_tls_server_error, slots, countof(slots)));
            // The server keeps this listener after releasing the socket to secureConnection.
            if (net_call_method(vm, socket, "on", listen, 2).kind != MAL_COMPLETION_THROW) {
                listen[0] = mal_value_from_string(mal_intrinsic_ascii(vm, "_tlsError"));
                (void) net_call_method(vm, socket, "on", listen, 2);
            }
        }
    }
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static MalValue net_tls_authorize(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    if (state == nullptr || state->destroyed) return mal_value_new_undefined();
    const MalTlsClient *session = mal_tcp_tls_session(mal_host(vm), state->operation);
    if (session == nullptr || mal_tls_client_is_handshaking(session)) return mal_value_new_undefined();
    if (state->tls_server) {
        mal_node_tls_server_verdict(vm, receiver, session);
        if (vm->completion.kind != MAL_COMPLETION_THROW && !state->destroyed) {
            MalCompletion release = net_call_method(vm, receiver, "_releaseControl", nullptr, 0);
            if (release.kind != MAL_COMPLETION_THROW && mal_value_is_truthy(release.value)) {
                state->secure = true;
                net_set(vm, receiver, "secureConnecting", mal_value_new_boolean(false));
                net_emit(vm, state->server, "secureConnection", &receiver, 1);
            }
        }
    } else {
        MalValue error = mal_node_tls_verify_peer(vm, session, receiver, state->tls_options, state->tls_hostname, false);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            MalCompletion exception = vm->completion;
            MalRootSpan root;
            mal_gc_root(&root, &exception.value, 1);
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            net_socket_destroy(vm, receiver, nullptr, 0, mal_value_new_undefined(), mal_value_new_undefined());
            vm->completion = exception;
            mal_gc_unroot(&root);
        } else if (mal_value_is_truthy(error)) {
            net_socket_destroy(vm, receiver, &error, 1, mal_value_new_undefined(), mal_value_new_undefined());
        } else if (!state->destroyed) {
            state->secure = true;
            mal_tcp_tls_verified(mal_host(vm), state->operation);
            net_set(vm, receiver, "secureConnecting", mal_value_new_boolean(false));
            net_emit(vm, receiver, "secureConnect", nullptr, 0);
        }
    }
    return mal_value_new_undefined();
}

static bool net_tls_listen_secure(MalVm *vm, MalValue socket) {
    MalValue args[] = {mal_value_from_string(mal_intrinsic_ascii(vm, "secure")), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, args, countof(args));
    args[1] = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, "onSecure"),
        0, net_tls_authorize));
    MalCompletion result = net_call_method(vm, socket, "once", args, 2);
    mal_gc_unroot(&root);
    return result.kind != MAL_COMPLETION_THROW;
}

void mal_node_net_tls_identity(MalValue socket, MalValue options, MalValue hostname, bool sni) {
    MalNodeNetSocketState *state = net_state(socket);
    state->tls_options = options;
    state->tls_hostname = hostname;
    state->tls_sni = sni;
    if (!state->tls_bare) net_tls_listen_secure(state->vm, socket);
}

static void net_tls_describe(MalVm *vm, MalNodeNetSocketState *state) {
    state->tls_reused = mal_tls_session_reused(mal_tcp_tls_session(mal_host(vm), state->operation)) != 0;
    MalValue value = net_tls_info_value(vm, state, MAL_TLS_INFO_ALPN);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    net_set(vm, state->receiver, "alpnProtocol",
        mal_value_is_undefined(value) ? mal_value_new_boolean(false) : value);
    if (state->tls_server) {
        value = net_tls_info_value(vm, state, MAL_TLS_INFO_SERVER_NAME);
        net_set(vm, state->receiver, "servername", mal_value_is_undefined(value) ? mal_value_new_boolean(false) : value);
    } else {
        net_set(vm, state->receiver, "servername", state->tls_sni ? state->tls_hostname : mal_value_new_boolean(false));
    }
    if (state->tls_bare) {
        state->secure = true;
        if (!state->tls_server) mal_tcp_tls_verified(mal_host(vm), state->operation);
    }
    mal_gc_unroot(&root);
}

static MalValue net_tls_start(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) new_target; (void) callee;
    MalNodeNetSocketState *state = net_state(receiver);
    if (state != nullptr && state->tls_first_write != 0 && !state->destroyed) {
        state->tls_start_requested = true;
        net_pump_writes(state);
        net_maybe_shutdown_write(state);
    }
    return mal_value_new_undefined();
}

void mal_node_net_tls_methods(MalVm *vm, MalObject *prototype) {
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "_tlsError", 1, net_tls_error);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "_releaseControl", 0, net_tls_release_control);
    mal_intrinsic_define_method_n(vm, prototype,
        (const byte *) "getProtocol", 0, net_tls_get_protocol);
    mal_intrinsic_define_method_n(vm, prototype,
        (const byte *) "getCipher", 0, net_tls_get_cipher);
    mal_intrinsic_define_method_n(vm, prototype,
        (const byte *) "getPeerCertificate", 1, net_tls_get_peer_certificate);
    mal_intrinsic_define_method_n(vm, prototype, "getSession", 0, net_tls_get_session);
    mal_intrinsic_define_method_n(vm, prototype, "isSessionReused", 0, net_tls_is_session_reused);
    mal_intrinsic_define_method_n(vm, prototype, "getEphemeralKeyInfo", 0, net_tls_get_ephemeral_key_info);
    mal_intrinsic_define_method_n(vm, prototype, "getSharedSigalgs", 0, net_tls_get_shared_sigalgs);
    mal_intrinsic_define_method_n(vm, prototype, "_start", 0, net_tls_start);
}


bool mal_node_net_server_uses_sni(MalVm *vm, MalValue server) {
    MalValue value;
    if (!net_get(vm, server, "_malSNICallback", &value)) return false;
    if (mal_value_is_callable(value)) return true;
    return net_get(vm, server, "_contexts", &value) && mal_value_is_array_object(value)
        && mal_array_object_length(mal_value_to_array_object(value)) > 0;
}

// lib/_tls_wrap.js addContext: `*` matches `[^.]*`, everything else literally, ignoring ASCII case.
static bool net_sni_matches(const c16 *pattern, usize pattern_length, const byte *name, usize name_length) {
    if (pattern_length == 0) return name_length == 0;
    if (pattern[0] == '*') {
        for (usize skip = 0;; skip++) {
            if (net_sni_matches(pattern + 1, pattern_length - 1, name + skip, name_length - skip)) return true;
            if (skip == name_length || name[skip] == '.') return false;
        }
    }
    if (name_length == 0) return false;
    c16 a = pattern[0], b = name[0];
    if (a >= 'A' && a <= 'Z') a = (c16) (a + 32);
    if (b >= 'A' && b <= 'Z') b = (c16) (b + 32);
    return a == b && net_sni_matches(pattern + 1, pattern_length - 1, name + 1, name_length - 1);
}

static void net_sni_select(MalVm *vm, MalNodeNetSocketState *state, MalValue context) {
    state->sni_pending = false;
    MalNodeNetServerState *server = net_server_state(state->server);
    if (server == nullptr) return;
    MalTlsServerConfig *config = mal_value_is_object(context)
        ? mal_node_net_context_config(vm, server->receiver, context, &server->sni_cache) : server->tls_config;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    (void) mal_tcp_tls_select(mal_host(vm), state->operation, config);
}

static void net_sni_fail(MalVm *vm, MalNodeNetSocketState *state, MalValue error) {
    state->sni_pending = false;
    (void) net_call_method(vm, state->receiver, "destroy", &error, 1);
}

static MalValue net_sni_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target;
    MalValue socket = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalNodeNetSocketState *state = net_state(socket);
    if (state == nullptr || state->destroyed) return mal_value_new_undefined();
    MalValue roots[] = {socket, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!state->sni_pending) {
        roots[1] = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Callback called multiple times",
            "ERR_MULTIPLE_CALLBACK");
        (void) net_call_method(vm, roots[0], "destroy", &roots[1], 1);
    } else if (mal_value_is_truthy(roots[1])) {
        net_sni_fail(vm, state, roots[1]);
    } else {
        net_sni_select(vm, state, roots[2]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

MalValue mal_node_net_sni_match(MalVm *vm, MalValue server, const byte *name, usize length) {
    MalValue contexts_value;
    if (!net_get(vm, server, "_contexts", &contexts_value) || !mal_value_is_array_object(contexts_value)) {
        return mal_value_new_undefined();
    }
    MalArrayObject *contexts = mal_value_to_array_object(contexts_value);
    for (u32 i = mal_array_object_length(contexts); i-- > 0;) {
        MalValue entry;
        if (!mal_array_object_dense_get(contexts, i, &entry) || !mal_value_is_array_object(entry)) continue;
        MalValue pattern, context;
        if (!mal_array_object_dense_get(mal_value_to_array_object(entry), 0, &pattern)
            || !mal_array_object_dense_get(mal_value_to_array_object(entry), 1, &context)
            || !mal_value_is_string(pattern)) {
            continue;
        }
        MalString *text = mal_value_to_string(pattern);
        if (net_sni_matches(mal_string_code_units(text), mal_string_length(text), name, length)) return context;
    }
    return mal_value_new_undefined();
}

static void net_sni_hello(MalVm *vm, MalNodeNetSocketState *state, MalTcpProgress *progress) {
    state->sni_pending = true;
    if (progress->bytes == nullptr) {
        net_sni_select(vm, state, mal_value_new_undefined());
        return;
    }
    MalValue roots[] = {
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), state->receiver,
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!net_get(vm, state->server, "_malSNICallback", &roots[0])) goto done;
    if (mal_value_is_callable(roots[0])) {
        roots[1] = mal_value_from_string(mal_string_from_utf8(&vm->heap, progress->bytes, progress->length));
        roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) ""), 2, net_sni_callback, &roots[3], 1));
        MalValue call_args[] = {roots[1], roots[2]};
        MalCompletion called = mal_vm_call_value(vm, roots[0], state->server, call_args, 2);
        // Node catches an SNICallback that throws and fails the connection with that error;
        // dropping it would leave the handshake waiting forever.
        if (called.kind == MAL_COMPLETION_THROW) {
            roots[1] = called.value;
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            if (!state->destroyed) net_sni_fail(vm, state, roots[1]);
        }
        goto done;
    }
    roots[2] = mal_node_net_sni_match(vm, state->server, progress->bytes, progress->length);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    net_sni_select(vm, state, roots[2]);
done:
    mal_gc_unroot(&root);
}

static void net_set_endpoints(MalVm *vm, MalValue socket, MalHostHandle operation);

static void net_dispatch_progress_in_context(
    MalVm *vm, MalNodeNetSocketState *state, MalTcpProgress *progress) {
    if (state->destroyed && (progress->kind == MAL_TCP_SECURE_CONNECTED || progress->kind == MAL_TCP_DATA)) return;
    if (progress->kind == MAL_TCP_TLS_CLIENT_HELLO) {
        mal_host(vm)->node_net_tls->hello(vm, state, progress);
        return;
    }
    if (progress->kind == MAL_TCP_SECURE_CONNECTED) {
        if (state->idle_timeout != nullptr) {
            net_refresh_idle_timeout(vm, state->idle_timeout);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        }
        net_set(vm, state->receiver, "encrypted", mal_value_new_boolean(true));
        mal_host(vm)->node_net_tls->describe(vm, state);
        if (state->destroyed || vm->completion.kind == MAL_COMPLETION_THROW) return;
        MalValue event = mal_value_from_string(mal_intrinsic_static_ascii(vm, "session"));
        MalCompletion listeners = net_call_method(vm, state->receiver, "listenerCount", &event, 1);
        if (listeners.kind == MAL_COMPLETION_THROW) return;
        bool listening = mal_ops_to_number(listeners.value) > 0;
        net_emit(vm, state->receiver, "secure", nullptr, 0);
        if (!state->destroyed && vm->completion.kind != MAL_COMPLETION_THROW)
            mal_host(vm)->node_net_tls->sessions(vm, state, listening);
        return;
    }
    if (progress->kind == MAL_TCP_CONNECTED) {
        if (state->idle_timeout != nullptr) {
            net_refresh_idle_timeout(vm, state->idle_timeout);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        }
        state->connected = true;
        free(state->addresses);
        state->addresses = nullptr;
        state->attempt_errors = mal_value_new_undefined();
        net_set(vm, state->receiver, "connecting", mal_value_new_boolean(false));
        net_set(vm, state->receiver, "pending", mal_value_new_boolean(false));
        net_set_endpoints(vm, state->receiver, state->operation);
        if (state->read_backpressured) {
            MalCompletion paused = net_call_method(vm, state->receiver, "isPaused", nullptr, 0);
            if (paused.kind != MAL_COMPLETION_THROW && mal_value_is_truthy(paused.value)) net_read_block(vm, state);
            else net_read_unblock(vm, state);
        }
        net_pump_writes(state);
        net_maybe_shutdown_write(state);
        if (net_emit(vm, state->receiver, "connect", nullptr, 0)) net_emit(vm, state->receiver, "ready", nullptr, 0);
        return;
    }
    if (progress->kind == MAL_TCP_READ_END) {
        if (state->destroyed) return;
        MalValue socket = state->receiver;
        MalValue eof = mal_value_new_null();
        if (vm->completion.kind != MAL_COMPLETION_THROW) net_call_method(vm, socket, "push", &eof, 1);
        MalValue zero = mal_value_from_i32(0);
        if (vm->completion.kind != MAL_COMPLETION_THROW) net_call_method(vm, socket, "read", &zero, 1);
        return;
    }
    if (progress->kind == MAL_TCP_WRITE_COMPLETE) {
        net_write_complete(vm, state, progress->write_token);
        return;
    }
    if (progress->kind == MAL_TCP_WRITE_SHUTDOWN) {
        state->shutdown_pending = false;
        if (!state->destroyed) {
            state->finish_scheduled = true;
            mal_node_stream_schedule_finish(vm, state->receiver);
        }
        return;
    }
    if (progress->kind == MAL_TCP_DATA) {
        if (progress->decrypted && !state->secure) return;
        if (progress->decrypted) {
            mal_host(vm)->node_net_tls->sessions(vm, state, true);
            if (state->destroyed || vm->completion.kind == MAL_COMPLETION_THROW) return;
        }
        if (mal_value_is_object(state->tls_parent) && !progress->decrypted) {
            MalHost *host = mal_host(vm);
            host->node_net_tls->feed_owned(host, state->operation, progress->bytes, progress->length);
            progress->bytes = nullptr;
            return;
        }
        state->bytes_read += progress->length;
        if (state->idle_timeout != nullptr) {
            net_refresh_idle_timeout(vm, state->idle_timeout);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        }
        byte *bytes = progress->bytes;
        usize length = progress->length;
        progress->bytes = nullptr;
        MalValue buffer = mal_node_buffer_from_owned_bytes(vm, bytes, length);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return;
        MalCompletion pushed = net_call_method(vm, state->receiver, "push", &buffer, 1);
        // As Node does, stop reading while the buffer is full instead of queueing whatever the peer sends.
        if (pushed.kind != MAL_COMPLETION_THROW && !mal_value_is_truthy(pushed.value) && !state->destroyed)
            net_read_block(vm, state);
    }
}

static void net_dispatch_progress(
    MalVm *vm, MalNodeNetSocketState *state, MalTcpProgress *progress) {
    MalAsyncContext *context =
        state->tls_context != nullptr
            && (progress->kind == MAL_TCP_SECURE_CONNECTED
                || progress->kind == MAL_TCP_DATA)
        ? state->tls_context
        : state->async_context;
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, context);
    net_dispatch_progress_in_context(vm, state, progress);
    mal_async_context_scope_exit(vm, &scope);
}

bool mal_node_net_wrap_tls(MalVm *vm, MalValue raw, MalValue socket, const MalTlsClientConfig *client,
    const MalTlsServerConfig *server, bool bare) {
    MalNodeNetSocketState *state = net_state(raw);
    if (state == nullptr || state->vm != vm || !state->connected || state->destroyed || state->ending
        || !mal_tcp_wrap_tls(mal_host(vm), state->operation, client, server)) return false;
    state->tls_parent = raw;
    state->tls_context = mal_async_context_capture(vm);
    state->receiver = socket;
    state->write_high_water_read = false;
    net_index_file(state, NET_BY_RECEIVER, net_object_key(socket));
    net_index_file(state, NET_BY_TLS_PARENT, net_object_key(raw));
    state->tls_bare = bare;
    state->tls_server = server != nullptr;
    state->tls_first_write = state->next_write_token;
    state->tls_start_requested = !bare || server != nullptr;
    // The raw socket's buffered bytes move into the TLS layer below, so its full buffer no longer applies.
    net_read_unblock(vm, state);
    net_set(vm, socket, "pending", mal_value_new_boolean(false));
    net_set_endpoints(vm, socket, state->operation);
    MalValue pending;
    if (!net_get(vm, raw, "readableLength", &pending)) goto fail;
    if (mal_value_is_truthy(pending)) {
        MalCompletion chunk = net_call_method(vm, raw, "read", nullptr, 0);
        byte *bytes;
        usize length;
        if (chunk.kind == MAL_COMPLETION_THROW) goto fail;
        if (!mal_value_is_nil(chunk.value)) {
            if (!net_chunk_bytes(vm, chunk.value, &bytes, &length)) goto fail;
            mal_tcp_tls_feed_owned(mal_host(vm), state->operation, bytes, length);
        }
    }
    if (net_pump_writes(state) && vm->completion.kind != MAL_COMPLETION_THROW) return true;
fail:
    (void) mal_tcp_cancel(mal_host(vm), state->operation);
    return false;
}

static void net_dispatch_terminal(
    MalVm *vm, MalNodeNetSocketState *state, MalHostTask *task,
    MalTcpTerminal *terminal) {
    MalValue socket = state->receiver;
    state->next = net_closing;
    net_closing = state;
    MalValue owners[] = {socket, state->tls_parent};
    MalRootSpan socket_root;
    mal_gc_root(&socket_root, owners, countof(owners));
    net_clear_idle_timeout(vm, socket, state);
    bool had_error = task->result == MAL_HOST_TERMINAL_ERROR
        || !mal_value_is_nil(state->destroy_error);
    MalValue error = state->destroy_error;
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    // TLS refuses what waits for its handshake, so its failure is a write's.
    bool write_failed = terminal != nullptr && (terminal->write_failed || terminal->error == EPROTO);
    bool tls_client_error = state->tls_server && !state->tls_bare && !state->secure
        && task->result == MAL_HOST_TERMINAL_ERROR && mal_value_is_nil(error);
    bool tls_handshake_timeout = tls_client_error && terminal != nullptr && terminal->deadline_expired;
    char failure_code[64] = "";
    bool tls_failure = terminal != nullptr && terminal->error == EPROTO && terminal->tls_failure[0] != '\0';
    if (tls_failure) {
        usize length = (usize) snprintf(failure_code, sizeof(failure_code), "ERR_SSL_%s", terminal->tls_failure);
        for (usize i = 8; i < length && i < sizeof(failure_code); i++) {
            char c = failure_code[i];
            failure_code[i] = c == ' ' ? '_' : c >= 'a' && c <= 'z' ? (char) (c - 32) : c;
        }
    }
    if (tls_client_error) {
        MalNodeNetServerState *server = net_server_state(state->server);
        int code = terminal == nullptr ? EIO : terminal->error;
        error = tls_handshake_timeout
            ? mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "TLS handshake timeout",
                "ERR_TLS_HANDSHAKE_TIMEOUT")
            : code != EPROTO ? net_error(vm, code)
            : terminal->tls_failure[0] != '\0'
            ? mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, terminal->tls_failure, failure_code)
            : server != nullptr && server->tls_without_cert
            ? mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "no suitable signature algorithm",
                "ERR_SSL_NO_SUITABLE_SIGNATURE_ALGORITHM")
            : mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "TLS handshake failed",
                "ERR_SSL_SSL_HANDSHAKE_FAILURE");
    } else if (task->result == MAL_HOST_TERMINAL_ERROR && mal_value_is_nil(error)) {
        int code = terminal == nullptr ? EIO : terminal->error;
        if (!state->connected && (state->path != nullptr || state->address_index != 0)) {
            const char *address = state->path != nullptr ? state->path : state->addresses[state->address_index - 1].text;
            error = mal_node_socket_error(vm, code, "connect", address, state->port);
        } else if (tls_failure && !state->tls_server) {
            // OpenSSL's reason for a failed client handshake, as Node reports it.
            error = mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, terminal->tls_failure, failure_code);
        } else if (state->connected && terminal != nullptr) {
            error = mal_node_socket_error(vm, code, write_failed ? "write" : "read", nullptr, 0);
        } else {
            error = net_error(vm, code);
        }
    }
    // A write the connection refused fails before the socket does, and one it still held
    // after. One made before there was a connection learns so once the socket is closed.
    bool unsent = state->write_head != nullptr;
    bool refused = mal_value_is_nil(state->destroy_error) && !mal_value_is_nil(error)
        && (!unsent || (state->connected && write_failed));
    if (refused) net_fail_writes(vm, state, error, error);
    net_set(vm, state->receiver, "connecting", mal_value_new_boolean(false));
    net_set(vm, state->receiver, "pending", mal_value_new_boolean(false));
    net_put(vm, state->receiver, "destroyed", mal_value_new_boolean(true));
    net_put(vm, state->receiver, "readable", mal_value_new_boolean(false));
    net_put(vm, state->receiver, "writable", mal_value_new_boolean(false));
    mal_intrinsic_define_data(vm, mal_value_to_object(state->receiver), "bytesRead",
        mal_value_from_f64((f64) state->bytes_read), MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(state->receiver), "bytesWritten",
        mal_value_from_f64((f64) state->bytes_written), MAL_PROPERTY_CONFIGURABLE);
    if (vm->completion.kind != MAL_COMPLETION_THROW
        && mal_value_is_nil(state->destroy_error) && !mal_value_is_nil(error)) {
        mal_node_stream_record_error(vm, state->receiver, error);
        net_emit(vm, state->receiver, tls_handshake_timeout ? "_tlsError" : "error", &error, 1);
    }
    MalValue close_arg = mal_value_new_boolean(had_error);
    if (unsent && !refused && state->connected) {
        MalValue cancelled = mal_node_socket_error(vm, ECANCELED, "write", nullptr, 0);
        net_fail_writes(vm, state, cancelled, mal_value_is_nil(error) ? cancelled : error);
    }
    if (mal_host_recover_uncaught(vm)) {
        net_emit(vm, state->receiver, "close", &close_arg, 1);
    }
    if (unsent && !state->connected && mal_host_recover_uncaught(vm)) {
        MalValue unconnected = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "Socket closed before the connection was established", "ERR_SOCKET_CLOSED_BEFORE_CONNECTION");
        net_fail_writes(vm, state, unconnected, mal_value_is_nil(error) ? unconnected : error);
    }
    if (mal_value_is_object(owners[1])) {
        net_put(vm, owners[1], "destroyed", mal_value_new_boolean(true));
        net_put(vm, owners[1], "readable", mal_value_new_boolean(false));
        net_put(vm, owners[1], "writable", mal_value_new_boolean(false));
        if (vm->completion.kind != MAL_COMPLETION_THROW) net_emit(vm, owners[1], "close", &close_arg, 1);
    }
    net_closing = state->next;
    state->next = nullptr;
    mal_gc_unroot(&root);
    mal_gc_unroot(&socket_root);
}

static MAL_ISOLATE_LOCAL MalNodeNetServerState *net_servers;

/* Accepted connections refused before adoption still post a cancellation terminal;
 * the head-only drain must consume it or it would block every later net task. */
typedef struct MalNodeNetDropped {
    MalVm *vm;
    MalHostHandle operation;
    struct MalNodeNetDropped *next;
} MalNodeNetDropped;

static MAL_ISOLATE_LOCAL MalNodeNetDropped *net_dropped;

static void net_drop_connection(MalVm *vm, MalHostHandle operation) {
    MalNodeNetDropped *dropped = calloc(1, sizeof(MalNodeNetDropped));
    if (dropped != nullptr) {
        dropped->vm = vm;
        dropped->operation = operation;
        dropped->next = net_dropped;
        net_dropped = dropped;
    }
    (void) mal_tcp_cancel(mal_host(vm), operation);
}

static bool net_drain_dropped(MalVm *vm, MalHost *host, const MalHostTask *peek) {
    MalNodeNetDropped **link = &net_dropped;
    while (*link != nullptr && ((*link)->vm != vm || (*link)->operation != peek->operation)) link = &(*link)->next;
    if (*link == nullptr) return false;
    MalHostTask task;
    if (!mal_host_next_task(&host->tasks, &task)) return false;
    void *data = mal_host_task_take_data(&host->tasks, &task);
    if (task.kind == MAL_HOST_TASK_TERMINAL) {
        mal_tcp_terminal_free(data);
        MalNodeNetDropped *dropped = *link;
        *link = dropped->next;
        free(dropped);
    } else {
        mal_tcp_progress_free(data);
    }
    mal_host_task_release(&host->tasks, &task);
    return true;
}

static MAL_ISOLATE_LOCAL MalValue net_server_prototype;

static void net_scan_servers(MalVm *vm) {
    if (mal_value_is_object(net_server_prototype)) mal_gc_mark_value(net_server_prototype);
    for (MalNodeNetServerState *state = net_servers; state != nullptr; state = state->next) {
        if (state->vm != vm) continue;
        mal_gc_mark_value(state->receiver);
        mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) state->async_context));
        mal_node_sni_cache_mark(state->sni_cache);
    }
}

static MalNodeNetServerState *net_server_state(MalValue receiver) {
    if (!mal_value_is_object(receiver)) return nullptr;
    for (MalNodeNetServerState *state = net_servers; state != nullptr; state = state->next) {
        if (state->receiver == receiver) return state;
    }
    return nullptr;
}


static void net_next_tick(MalVm *vm, MalValue receiver, MalNativeFunctionCallback callback, MalValue *slots, i32 count) {
    MalValue values[3] = {receiver, count > 0 ? slots[0] : mal_value_new_undefined(),
        count > 1 ? slots[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, values, 3);
    MalValue task = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "serverTick"), callback, values, 3));
    mal_vm_enqueue_next_tick(vm, task);
    mal_gc_unroot(&root);
}

/* Slots: [server, event, argument]. */
static MalValue net_server_emit_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue server = mal_native_function_object_get_slot(function, 0);
    MalValue event = mal_native_function_object_get_slot(function, 1);
    MalValue argument = mal_native_function_object_get_slot(function, 2);
    if (mal_value_is_string(event) && mal_string_equals_ascii(mal_value_to_string(event), "listening")) {
        MalNodeNetServerState *state = net_server_state(server);
        if (state != nullptr && state->handle_open) state->listening = true;
    }
    MalValue emit_args[] = {event, argument};
    net_call_method(vm, server, "emit", emit_args, mal_value_is_undefined(argument) ? 1 : 2);
    return mal_value_new_undefined();
}

static void net_server_emit_later(MalVm *vm, MalValue server, const char *event, MalValue argument) {
    MalValue slots[] = {mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) event)), argument};
    MalRootSpan root;
    mal_gc_root(&root, slots, 2);
    net_next_tick(vm, server, net_server_emit_task, slots, 2);
    mal_gc_unroot(&root);
}

static void net_server_unlink(MalNodeNetServerState *state) {
    MalNodeNetServerState **link = &net_servers;
    while (*link != nullptr && *link != state) link = &(*link)->next;
    if (*link == state) *link = state->next;
}

/* Node's _emitCloseIfDrained: 'close' once the handle is gone and no socket remains. */
static void net_server_maybe_close(MalVm *vm, MalNodeNetServerState *state) {
    if (state->handle_open || state->listener_live || state->connections > 0) return;
    MalValue server = state->receiver;
    MalRootSpan root;
    mal_gc_root(&root, &server, 1);
    net_server_unlink(state);
    net_release_server_config(state);
    free(state->path);
    free(state);
    net_server_emit_later(vm, server, "close", mal_value_new_undefined());
    mal_gc_unroot(&root);
}

static void net_socket_server_release(MalVm *vm, MalNodeNetSocketState *socket) {
    if (socket->closed != nullptr) socket->closed(socket->closed_owner);
    if (!mal_value_is_object(socket->server)) return;
    MalNodeNetServerState *server = net_server_state(socket->server);
    socket->server = mal_value_new_undefined();
    if (server == nullptr || server->connections == 0) return;
    server->connections--;
    net_set(vm, server->receiver, "_connections", mal_value_from_i32((i32) server->connections));
    net_server_maybe_close(vm, server);
}

static MalValue net_endpoint_family(MalVm *vm, const MalNetEndpoint *endpoint) {
    return mal_value_from_string(mal_intrinsic_ascii(vm,
        (const byte *) (endpoint->family == MAL_NET_ADDRESS_IPV6 ? "IPv6" : "IPv4")));
}

/* Unix sockets have no IP endpoints, so their address properties stay undefined as in Node. */
static void net_set_endpoints(MalVm *vm, MalValue socket, MalHostHandle operation) {
    MalNetEndpoint local, remote;
    if (!mal_tcp_connection_endpoints(mal_host(vm), operation, &local, &remote)) return;
    MalValue roots[] = {socket, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) remote.address));
    net_set(vm, roots[0], "remoteAddress", roots[1]);
    net_set(vm, roots[0], "remotePort", mal_value_from_i32(remote.port));
    roots[1] = net_endpoint_family(vm, &remote);
    net_set(vm, roots[0], "remoteFamily", roots[1]);
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) local.address));
    net_set(vm, roots[0], "localAddress", roots[1]);
    net_set(vm, roots[0], "localPort", mal_value_from_i32(local.port));
    roots[1] = net_endpoint_family(vm, &local);
    net_set(vm, roots[0], "localFamily", roots[1]);
    mal_gc_unroot(&root);
}

static void net_server_accept(MalVm *vm, MalNodeNetServerState *server, MalHostHandle accepted) {
    MalValue roots[] = {server->receiver, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue max_connections;
    if (net_get(vm, roots[0], "maxConnections", &max_connections) && mal_ops_is_number(max_connections)
        && (f64) server->connections >= mal_ops_number_as_f64(max_connections)) {
        // Node closes the surplus connection and reports both endpoints through 'drop'.
        MalNetEndpoint local, remote;
        bool known = mal_tcp_connection_endpoints(mal_host(vm), accepted, &local, &remote);
        net_drop_connection(vm, accepted);
        roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
        if (known) {
            const MalNetEndpoint *sides[] = {&local, &remote};
            static const char *const names[][3] = {
                {"localAddress", "localPort", "localFamily"}, {"remoteAddress", "remotePort", "remoteFamily"}};
            for (usize i = 0; i < 2; i++) {
                roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) sides[i]->address));
                mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) names[i][0], roots[2], NET_VISIBLE);
                mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) names[i][1],
                    mal_value_from_i32(sides[i]->port), NET_VISIBLE);
                roots[2] = net_endpoint_family(vm, sides[i]);
                mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) names[i][2], roots[2], NET_VISIBLE);
            }
        }
        net_emit(vm, roots[0], "drop", &roots[1], 1);
        mal_gc_unroot(&root);
        return;
    }
    MalNodeNetSocketState *state = net_index_reserve() ? calloc(1, sizeof(MalNodeNetSocketState)) : nullptr;
    if (state == nullptr) {
        net_drop_connection(vm, accepted);
        mal_gc_unroot(&root);
        return;
    }
    MalCompletion constructed = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_CONSTRUCTOR],
        nullptr, 0);
    if (constructed.kind == MAL_COMPLETION_THROW) {
        free(state);
        net_drop_connection(vm, accepted);
        mal_gc_unroot(&root);
        return;
    }
    roots[1] = constructed.value;
    state->vm = vm;
    state->receiver = roots[1];
    state->async_context = mal_async_context_capture(vm);
    state->destroy_error = mal_value_new_undefined();
    state->server = roots[0];
    state->next_write_token = 1;
    state->operation = accepted;
    if (!net_get(vm, roots[0], "allowHalfOpen", &roots[3])
        || !net_get(vm, roots[0], "pauseOnConnect", &roots[2])) goto option_failed;
    bool paused = mal_value_is_truthy(roots[2]);
    if (server->path == nullptr) {
        MalHost *host = mal_host(vm);
        if (!net_get(vm, roots[0], "noDelay", &roots[2])) goto option_failed;
        if (mal_value_is_truthy(roots[2]))
            (void) mal_tcp_set_no_delay(host, accepted, true);
        if (!net_get(vm, roots[0], "keepAlive", &roots[2])) goto option_failed;
        if (mal_value_is_truthy(roots[2])) {
            if (!net_get(vm, roots[0], "keepAliveInitialDelay", &roots[2])) goto option_failed;
            state->keep_alive = (MalNetKeepAlive) {
                .enabled = true,
                .delay = mal_ops_is_number(roots[2]) ? mal_ops_number_value_to_i32(roots[2]) : 0,
            };
            (void) mal_tcp_set_keep_alive(host, accepted, state->keep_alive);
        }
    }
    mal_tcp_report_read_end(mal_host(vm), accepted);
    state->connected = true;
#if MAL_REALMS
    state->realm = vm->current_realm;
#endif
    net_state_link(state);
    server->connections++;
    net_set(vm, roots[0], "_connections", mal_value_from_i32((i32) server->connections));
    net_set(vm, roots[1], "connecting", mal_value_new_boolean(false));
    net_set(vm, roots[1], "pending", mal_value_new_boolean(false));
    net_put(vm, roots[1], "destroyed", mal_value_new_boolean(false));
    net_set(vm, roots[1], "allowHalfOpen", roots[3]);
    net_set(vm, roots[1], "server", roots[0]);
    net_set_endpoints(vm, roots[1], accepted);
    if (server->tls_config != nullptr
        && !mal_host(vm)->node_net_tls->accept(vm, roots[0], state, server->tls_config)) {
        mal_gc_unroot(&root);
        return;
    }
    if (paused) {
        net_read_block(vm, state);
        net_call_readable_method(vm, roots[1], "pause");
    } else {
        (void) mal_tcp_read_resume(mal_host(vm), accepted);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) net_emit(vm, roots[0], "connection", &roots[1], 1);
    mal_gc_unroot(&root);
    return;
option_failed:
    free(state);
    net_drop_connection(vm, accepted);
    mal_gc_unroot(&root);
}

bool mal_node_net_adopt(MalVm *vm, MalValue socket, const MalNodeNetAdoption *from) {
    MalHost *host = mal_host(vm);
    bool secure = from->transfer->tls != nullptr;
    MalNodeNetSocketState *state = net_index_reserve() ? calloc(1, sizeof(MalNodeNetSocketState)) : nullptr;
    MalHostHandle operation = 0;
    if (state == nullptr || !(secure ? host->node_net_tls->adopt(host, from->transfer, &operation)
                                     : mal_tcp_adopt(host, from->transfer, &operation))) {
        free(state);
        if (operation != 0) net_drop_connection(vm, operation);
        if (from->closed != nullptr) from->closed(from->closed_owner);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    state->vm = vm;
    state->receiver = socket;
    state->async_context = mal_async_context_capture(vm);
    state->destroy_error = mal_value_new_undefined();
    state->server = from->server;
    state->closed = from->closed;
    state->closed_owner = from->closed_owner;
    state->bytes_read = from->transfer->bytes_read;
    state->bytes_written = from->transfer->bytes_written;
    state->next_write_token = 1;
    state->operation = operation;
    state->connected = true;
#if MAL_REALMS
    state->realm = vm->current_realm;
#endif
    net_state_link(state);
    mal_tcp_report_read_end(host, operation);
    MalRootSpan root;
    mal_gc_root(&root, &socket, 1);
    net_set(vm, socket, "connecting", mal_value_new_boolean(false));
    net_set(vm, socket, "pending", mal_value_new_boolean(false));
    net_put(vm, socket, "destroyed", mal_value_new_boolean(false));
    net_set_endpoints(vm, socket, operation);
    net_sync_write_state(vm, state);
    if (secure) {
        state->tls_server = from->tls_server;
        state->tls_options = from->tls_options;
        state->tls_hostname = from->tls_hostname;
        state->tls_sni = from->tls_sni;
        state->tls_context = state->async_context;
        state->secure = true;
        net_set(vm, socket, "secureConnecting", mal_value_new_boolean(false));
        host->node_net_tls->describe(vm, state);
        // A TLS server keeps listening for errors on the sockets it gave away, so a peer
        // that resets one the program does not watch cannot end the process.
        if (from->tls_server && vm->completion.kind != MAL_COMPLETION_THROW
            && mal_node_net_tls_init_socket(vm, socket, from->server, false))
            (void) net_call_method(vm, socket, "_releaseControl", nullptr, 0);
        else
            net_put(vm, socket, "_controlReleased", mal_value_new_boolean(true));
    }
    (void) mal_tcp_read_resume(host, operation);
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static void net_server_dispatch(MalVm *vm, MalNodeNetServerState *state, MalHostTask *task, void *data) {
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, state->async_context);
    if (task->kind == MAL_HOST_TASK_PROGRESS) {
        MalTcpProgress *progress = data;
        if (progress != nullptr && progress->kind == MAL_TCP_ACCEPTED) net_server_accept(vm, state, progress->accepted);
        mal_tcp_progress_free(progress);
    } else {
        MalTcpTerminal *terminal = data;
        state->handle_open = false;
        state->listener_live = false;
        state->listening = false;
        if (task->result == MAL_HOST_TERMINAL_ERROR) {
            MalValue error = net_error(vm, terminal == nullptr ? EIO : terminal->error);
            MalRootSpan root;
            mal_gc_root(&root, &error, 1);
            net_emit(vm, state->receiver, "error", &error, 1);
            mal_gc_unroot(&root);
        }
        mal_tcp_terminal_free(terminal);
        if (vm->completion.kind != MAL_COMPLETION_THROW) net_server_maybe_close(vm, state);
    }
    mal_async_context_scope_exit(vm, &scope);
}

static bool net_server_drain(MalVm *vm, MalHost *host, const MalHostTask *peek) {
    MalNodeNetServerState *state = net_servers;
    while (state != nullptr && (state->vm != vm || state->operation != peek->operation)) state = state->next;
    if (state == nullptr) return net_drain_dropped(vm, host, peek);
    MalHostTask task;
    if (!mal_host_next_task(&host->tasks, &task)) return false;
    void *data = mal_host_task_take_data(&host->tasks, &task);
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, state->realm);
#endif
    net_server_dispatch(vm, state, &task, data);
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif
    mal_host_task_release(&host->tasks, &task);
    return true;
}

static const char *net_listen_description(int error) {
    switch (error) {
        case EADDRINUSE: return "address already in use";
        case EACCES: return "permission denied";
        case EADDRNOTAVAIL: return "address not available";
        case EINVAL: return "invalid argument";
        default: return "listen failed";
    }
}

static const char *net_listen_code(int error) {
    switch (error) {
        case EADDRINUSE: return "EADDRINUSE";
        case EACCES: return "EACCES";
        case EADDRNOTAVAIL: return "EADDRNOTAVAIL";
        case EINVAL: return "EINVAL";
        default: return "EIO";
    }
}

/* A pipe listener passes port -1, which Node reports as `port: -1` without the `:port` suffix. */
MalValue mal_node_net_listen_error(MalVm *vm, int error, const char *host, i32 port) {
    const char *code = net_listen_code(error);
    const char *description = net_listen_description(error);
    usize capacity = strlen(code) + strlen(description) + strlen(host) + 32;
    char *message = malloc(capacity);
    if (message == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    if (port < 0) snprintf(message, capacity, "listen %s: %s %s", code, description, host);
    else snprintf(message, capacity, "listen %s: %s %s:%d", code, description, host, (int) port);
    MalValue roots[] = {mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, code), mal_value_new_undefined()};
    free(message);
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    net_set(vm, roots[0], "errno", mal_value_from_i32(-error));
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "listen"));
    net_set(vm, roots[0], "syscall", roots[1]);
    roots[1] = net_utf8_value(vm, host);
    net_set(vm, roots[0], "address", roots[1]);
    net_set(vm, roots[0], "port", mal_value_from_i32(port));
    mal_gc_unroot(&root);
    return roots[0];
}

enum { SNI_CONTEXT, SNI_CERT, SNI_KEY, SNI_CA, SNI_POLICY, SNI_ALPN, SNI_REQUEST_CERT, SNI_REJECT, SNI_FIELDS };

typedef struct {
    MalValue fields[SNI_FIELDS];
    MalTlsServerConfig *config;
} MalNodeSniEntry;

struct MalNodeSniCache {
    MalNodeSniEntry entries[4];
    u32 next;
};

void mal_node_sni_cache_mark(const MalNodeSniCache *cache) {
    if (cache == nullptr) return;
    for (usize i = 0; i < countof(cache->entries); i++) {
        if (cache->entries[i].config != nullptr) mal_gc_mark_values(cache->entries[i].fields, SNI_FIELDS);
    }
}

void mal_node_sni_cache_free(MalNodeSniCache **cache) {
    if (*cache == nullptr) return;
    for (usize i = 0; i < countof((*cache)->entries); i++)
        mal_tls_server_config_free(&(*cache)->entries[i].config);
    free(*cache);
    *cache = nullptr;
}

static MalTlsServerConfig *net_server_config(MalVm *vm, MalValue server, MalValue context,
    MalNodeSniCache **slot, bool *without_cert) {
    MalValue fields[SNI_FIELDS] = {[SNI_CONTEXT] = context};
    MalRootSpan root;
    mal_gc_root(&root, fields, countof(fields));
    MalTlsServerConfig *config = nullptr;
    byte *pem[5] = {nullptr};
    usize lengths[5] = {0};
    MalTlsPolicy policy;
    static const char *const names[] = {
        "_malCert", "_malKey", "_malCa", "_malPolicy", "_malAlpn", "requestCert", "rejectUnauthorized"};
    for (usize i = 0; i < countof(names); i++) {
        if (!net_get(vm, i < 4 ? context : server, names[i], &fields[i + 1])) goto done;
        if (i < 5 && !mal_value_is_string(fields[i + 1])) fields[i + 1] = mal_value_new_undefined();
    }
    fields[SNI_REQUEST_CERT] = mal_value_new_boolean(mal_value_is_truthy(fields[SNI_REQUEST_CERT]));
    fields[SNI_REJECT] = mal_value_new_boolean(mal_value_is_truthy(fields[SNI_REJECT]));
    if (slot != nullptr && *slot != nullptr) {
        for (usize i = 0; i < countof((*slot)->entries); i++) {
            MalNodeSniEntry *entry = &(*slot)->entries[i];
            if (entry->config != nullptr && memcmp(entry->fields, fields, sizeof(fields)) == 0) {
                config = entry->config;
                goto done;
            }
        }
    }
    for (usize i = 0; i < countof(pem); i++) {
        if (!mal_value_is_string(fields[i + 1])) continue;
        pem[i] = mal_string_to_utf8(mal_value_to_string(fields[i + 1]), &lengths[i]);
        if (pem[i] == nullptr) { mal_vm_throw_allocation_error(vm); goto done; }
    }
    if (mal_value_is_truthy(fields[SNI_REQUEST_CERT]) && mal_value_is_undefined(fields[SNI_CA])
        && mal_tcp_tls_default_roots(&pem[2], &lengths[2]) != MAL_TLS_STATUS_OK) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unable to load TLS trust roots");
        goto done;
    }
    bool has_policy = pem[3] != nullptr && mal_node_tls_policy_decode(pem[3], lengths[3], &policy);
    if (mal_tls_server_config_create(pem[0], lengths[0], pem[1], lengths[1], pem[2], lengths[2],
        pem[4], lengths[4], mal_value_is_truthy(fields[SNI_REQUEST_CERT]), mal_value_is_truthy(fields[SNI_REJECT]),
        has_policy ? &policy : nullptr, &config) != MAL_TLS_STATUS_OK) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to create TLS server context");
        goto done;
    }
    if (without_cert != nullptr) *without_cert = lengths[0] == 0 || lengths[1] == 0;
    if (slot != nullptr) {
        if (*slot == nullptr && (*slot = calloc(1, sizeof(**slot))) == nullptr) {
            mal_tls_server_config_free(&config);
            mal_vm_throw_allocation_error(vm);
            goto done;
        }
        MalNodeSniEntry *entry = &(*slot)->entries[(*slot)->next++ % countof((*slot)->entries)];
        mal_tls_server_config_free(&entry->config);
        memcpy(entry->fields, fields, sizeof(fields));
        entry->config = config;
    }
done:
    for (usize i = 0; i < countof(pem); i++) free(pem[i]);
    mal_gc_unroot(&root);
    return config;
}

MalTlsServerConfig *mal_node_net_context_config(
    MalVm *vm, MalValue server, MalValue context, MalNodeSniCache **cache) {
    return net_server_config(vm, server, context, cache, nullptr);
}

bool mal_node_net_tls_config(
    MalVm *vm, MalValue server, MalTlsServerConfig **config, bool *without_cert) {
    *config = nullptr;
    *without_cert = false;
    MalValue creds;
    if (!net_get(vm, server, "_sharedCreds", &creds)) return false;
    if (mal_value_is_object(creds)) *config = net_server_config(vm, server, creds, nullptr, without_cert);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

bool mal_node_net_server_refresh_tls(MalVm *vm, MalValue server) {
    MalNodeNetServerState *state = net_server_state(server);
    if (state != nullptr && state->tls_config != nullptr) {
        MalTlsServerConfig *config = nullptr;
        bool without_cert = false;
        if (!mal_node_net_tls_config(vm, server, &config, &without_cert)) return false;
        if (config == nullptr) return true;
        mal_tls_server_config_free(&state->tls_config);
        state->tls_config = config;
        state->tls_without_cert = without_cert;
        return true;
    }
    MalTlsServerConfig *config = nullptr;
    bool without_cert = false;
    if (!mal_node_net_tls_config(vm, server, &config, &without_cert)) return false;
    if (config != nullptr && !mal_node_http_server_replace_tls(server, config)) {
        mal_tls_server_config_free(&config);
    }
    return true;
}

static bool net_accept_tls(
    MalVm *vm, MalValue server, MalNodeNetSocketState *socket, MalTlsServerConfig *config) {
    MalHost *host = mal_host(vm);
    if (!(mal_node_net_server_uses_sni(vm, server)
            ? mal_tcp_start_tls_server_sni(host, socket->operation)
            : mal_tcp_start_tls_server(host, socket->operation, config))) {
        (void) mal_tcp_cancel(host, socket->operation);
        return false;
    }
    socket->tls_server = true;
    socket->tls_context = mal_async_context_capture(vm);
    MalValue timeout;
    if (!net_get(vm, server, "_malHandshakeTimeout", &timeout)) return false;
    if (mal_ops_is_number(timeout) && mal_ops_number_as_f64(timeout) > 0) {
        f64 milliseconds = mal_ops_number_as_f64(timeout);
        mal_tcp_set_handshake_deadline(host, socket->operation,
            milliseconds < 1 ? 1 : milliseconds > (f64) INT32_MAX ? (u32) INT32_MAX : (u32) milliseconds);
    }
    return net_tls_listen_secure(vm, socket->receiver);
}

void mal_node_net_install_tls(MalVm *vm) {
    static const MalNodeNetTls tls = {
        .free_client_config = mal_tls_client_config_free,
        .connect = mal_tcp_connect_tls_address_start,
        .free_server_config = mal_tls_server_config_free,
        .free_sni_cache = mal_node_sni_cache_free,
        .server_config = mal_node_net_tls_config,
        .accept = net_accept_tls,
        .hello = net_sni_hello,
        .describe = net_tls_describe,
        .sessions = net_tls_emit_sessions,
        .activate = mal_tcp_activate_tls,
        .feed_owned = mal_tcp_tls_feed_owned,
        .adopt = mal_tcp_adopt_tls,
    };
    MalHost *host = mal_host(vm);
    if (host != nullptr) host->node_net_tls = &tls;
}

static bool net_server_tls_config(MalVm *vm, MalValue server, MalNodeNetServerState *state) {
    MalHost *host = mal_host(vm);
    const MalNodeNetTls *tls = host == nullptr ? nullptr : host->node_net_tls;
    return tls == nullptr || tls->server_config(vm, server, &state->tls_config, &state->tls_without_cert);
}

static bool net_listen_port(MalVm *vm, MalValue value, u16 *port) {
    if (mal_value_is_nil(value)) {
        *port = 0;
        return true;
    }
    f64 number = NAN;
    if (mal_ops_is_number(value)) {
        number = mal_ops_number_as_f64(value);
    } else if (mal_value_is_string(value) && mal_string_length(mal_value_to_string(value)) > 0) {
        if (!mal_vm_to_number(vm, value, &number)) return false;
    }
    if (!(number >= 0 && number < 65536) || floor(number) != number) {
        char received[96];
        if (mal_ops_is_number(value)) snprintf(received, sizeof(received), "type number (%.17g)", number);
        else snprintf(received, sizeof(received), "type %s", mal_value_is_string(value) ? "string" : "object");
        char message[160];
        snprintf(message, sizeof(message), "options.port should be >= 0 and < 65536. Received %s.", received);
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message, "ERR_SOCKET_BAD_PORT");
        return false;
    }
    *port = (u16) number;
    return true;
}

bool mal_node_net_listen_wildcard(MalNodeNetAddress *address, u16 port, int ipv6_error) {
    if (ipv6_error != 0 && ipv6_error != EAFNOSUPPORT && ipv6_error != EPROTONOSUPPORT
        && ipv6_error != EADDRNOTAVAIL && ipv6_error != EACCES && ipv6_error != EPERM) return false;
    strcpy(address->text, ipv6_error == 0 ? "::" : "0.0.0.0");
    return mal_net_parse_ip(address->text, port, &address->storage, &address->length);
}

static bool net_server_bind(MalVm *vm, MalValue receiver, MalNodeNetAddress *address,
    int backlog, bool ipv6_only, bool default_host, i32 port, char **path) {
    MalHostHandle operation = 0;
    int error = *path != nullptr && address->length == 0 ? EINVAL : mal_tcp_listen_start(mal_host(vm), (const struct sockaddr *) &address->storage,
        address->length, backlog, ipv6_only, &operation);
    if (error != 0 && default_host && mal_node_net_listen_wildcard(address, (u16) port, error)) {
        error = mal_tcp_listen_start(mal_host(vm), (const struct sockaddr *) &address->storage,
            address->length, backlog, false, &operation);
    }
    if (error != 0) {
        MalValue failure = mal_node_net_listen_error(vm, error, *path != nullptr ? *path : address->text, port);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
        MalRootSpan root;
        mal_gc_root(&root, &failure, 1);
        net_server_emit_later(vm, receiver, "error", failure);
        mal_gc_unroot(&root);
        return true;
    }
    MalNodeNetServerState *state = calloc(1, sizeof(MalNodeNetServerState));
    if (state == nullptr) {
        (void) mal_tcp_listen_close(mal_host(vm), operation);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    state->vm = vm;
    state->receiver = receiver;
    state->async_context = mal_async_context_capture(vm);
#if MAL_REALMS
    state->realm = vm->current_realm;
#endif
    state->operation = operation;
    state->path = *path;
    *path = nullptr;
    if (!net_server_tls_config(vm, receiver, state)) {
        (void) mal_tcp_listen_close(mal_host(vm), operation);
        if (state->path != nullptr) (void) unlink(state->path);
        free(state->path);
        free(state);
        return false;
    }
    state->listening = true;
    state->handle_open = true;
    state->listener_live = true;
    state->next = net_servers;
    net_servers = state;
    MalValue unref;
    if (net_get(vm, receiver, "_unref", &unref) && mal_value_is_truthy(unref)) {
        (void) mal_tcp_listen_set_referenced(mal_host(vm), operation, false);
    }
    net_server_emit_later(vm, receiver, "listening", mal_value_new_undefined());
    return true;
}

bool mal_node_net_advance_listening_id(MalVm *vm, MalValue server, MalValue *id) {
    MalValue previous;
    if (!net_get(vm, server, "_listeningId", &previous)) return false;
    f64 number;
    if (!mal_vm_to_number(vm, previous, &number)) return false;
    *id = mal_value_from_f64(number + 1);
    net_set(vm, server, "_listeningId", *id);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

bool mal_node_net_listen_is_current(MalVm *vm, const MalNodeNetListen *listen) {
    MalValue id;
    return net_get(vm, listen->server, "_listeningId", &id) && id == listen->id;
}

void mal_node_net_throw_already_listening(MalVm *vm) {
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        "Listen method has been called more than once without closing.", "ERR_SERVER_ALREADY_LISTEN");
}

void mal_node_net_lookup_and_listen(MalVm *vm, MalValue host, const MalNodeNetListen *listen,
    MalNativeFunctionCallback callback) {
    MalValue slots[] = {listen->server, listen->id, mal_value_from_i32(listen->port),
        mal_value_from_i32(listen->backlog), mal_value_new_boolean(listen->ipv6_only)};
    MalValue roots[] = {host, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "doListen"), callback, slots, countof(slots)));
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    net_set(vm, roots[2], "all", mal_value_new_boolean(true));
    mal_node_dns_call_lookup(vm, mal_value_new_undefined(), true, host, roots[2], roots[1]);
    mal_gc_unroot(&root);
}

bool mal_node_net_read_listen_lookup(MalVm *vm, MalValue callee, const MalValue *args, i32 argc,
    MalNodeNetListen *listen, MalNodeNetAddress *selected) {
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    *listen = (MalNodeNetListen) {
        .server = mal_native_function_object_get_slot(self, 0),
        .id = mal_native_function_object_get_slot(self, 1),
        .port = (u16) mal_ops_number_as_f64(mal_native_function_object_get_slot(self, 2)),
        .backlog = (int) mal_ops_number_as_f64(mal_native_function_object_get_slot(self, 3)),
        .ipv6_only = mal_value_is_truthy(mal_native_function_object_get_slot(self, 4)),
    };
    if (!mal_node_net_listen_is_current(vm, listen)) return false;
    if (argc > 0 && mal_value_is_truthy(args[0])) {
        MalValue error = args[0];
        net_emit(vm, listen->server, "error", &error, 1);
        return false;
    }
    MalValue entry = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &entry, 1);
    bool found = false;
    if (argc > 1 && mal_value_is_array_object(args[1])) {
        u32 count = mal_array_object_length(mal_value_to_array_object(args[1]));
        for (u32 i = 0; i < count; i++) {
            MalValue ip;
            if (!mal_vm_get_property(vm, args[1], mal_key_index(i), &entry)
                || !net_get(vm, entry, "address", &ip)) goto done;
            MalNodeNetAddress candidate;
            if (!mal_node_dns_ip_literal(ip, AF_UNSPEC, listen->port, &candidate)) break;
            bool link_local = candidate.storage.ss_family == AF_INET6
                && IN6_IS_ADDR_LINKLOCAL(&((struct sockaddr_in6 *) &candidate.storage)->sin6_addr);
            if (!found || !link_local) *selected = candidate;
            found = true;
            if (!link_local) break;
        }
    }
    if (!found) mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid IP address from lookup");
done:
    mal_gc_unroot(&root);
    // Reading a resolver-supplied record can itself close or restart the listener.
    return vm->completion.kind != MAL_COMPLETION_THROW && found && mal_node_net_listen_is_current(vm, listen);
}

static MalValue net_server_lookup_done(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalNodeNetListen listen;
    MalNodeNetAddress address;
    if (mal_node_net_read_listen_lookup(vm, callee, args, argc, &listen, &address)
        && net_server_state(listen.server) == nullptr) {
        (void) net_server_bind(vm, listen.server, &address, listen.backlog,
            listen.ipv6_only, false, listen.port, &(char *) {nullptr});
    }
    return mal_value_new_undefined();
}

static MalValue net_server_listen(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    // [server, callback, options, port, host, path]
    MalValue roots[] = {receiver, undefined, undefined, undefined, undefined, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = undefined;
    char *path = nullptr;
    if (net_server_state(receiver) != nullptr) {
        mal_node_net_throw_already_listening(vm);
        goto done;
    }
    i32 count = argc;
    if (count > 0 && mal_value_is_callable(args[count - 1])) {
        roots[1] = args[count - 1];
        count--;
    }
    MalValue port_value = undefined, host_value = undefined, backlog_value = undefined;
    bool ipv6_only = false;
    if (count > 0 && mal_value_is_object(args[0])) {
        roots[2] = args[0];
        if (!net_get(vm, roots[2], "port", &roots[3]) || !net_get(vm, roots[2], "host", &roots[4])
            || !net_get(vm, roots[2], "backlog", &backlog_value)) goto done;
        MalValue only;
        if (!net_get(vm, roots[2], "ipv6Only", &only) || !net_get(vm, roots[2], "path", &roots[5])) goto done;
        ipv6_only = mal_value_is_boolean(only) && mal_value_is_truthy(only);
        if (!mal_value_is_truthy(roots[5])) roots[5] = undefined;
        port_value = roots[3];
        host_value = roots[4];
    } else {
        bool is_pipe = false;
        if (count > 0 && !net_is_pipe_name(vm, args[0], &is_pipe)) goto done;
        if (is_pipe) roots[5] = args[0];
        port_value = count > 0 && !is_pipe ? args[0] : undefined;
        if (count > 1 && mal_ops_is_number(args[1])) {
            backlog_value = args[1];
        } else {
            host_value = count > 1 ? args[1] : undefined;
            backlog_value = count > 2 ? args[2] : undefined;
        }
        roots[3] = port_value;
        roots[4] = host_value;
    }
    u16 port = 0;
    bool default_host = false;
    MalValue id;
    if (!mal_node_net_advance_listening_id(vm, receiver, &id)) goto done;
    MalNodeNetAddress address;
    if (!mal_value_is_undefined(roots[5])) {
        if (!net_pipe_address(vm, roots[5], &address.storage, &address.length, &path)) goto done;
    } else {
        if (!net_listen_port(vm, port_value, &port)) goto done;
        default_host = !mal_value_is_truthy(host_value);
        if (default_host) (void) mal_node_net_listen_wildcard(&address, port, 0);
    }
    int backlog = mal_ops_is_number(backlog_value) ? (int) mal_ops_number_as_f64(backlog_value) : 511;
    if (!mal_value_is_undefined(roots[1])) {
        MalValue once_args[] = {mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "listening")), roots[1]};
        net_call_method(vm, receiver, "once", once_args, 2);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    if (!default_host && path == nullptr) {
        MalNodeNetListen listen = {.server = receiver, .id = id, .port = port, .backlog = backlog, .ipv6_only = ipv6_only};
        mal_node_net_lookup_and_listen(vm, host_value, &listen, net_server_lookup_done);
        if (vm->completion.kind != MAL_COMPLETION_THROW) result = receiver;
        goto done;
    }
    if (net_server_bind(vm, receiver, &address, backlog, ipv6_only, default_host,
            path != nullptr ? -1 : port, &path)) {
        result = receiver;
    }
done:
    free(path);
    mal_gc_unroot(&root);
    return result;
}

static MalValue net_server_address(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalNodeNetServerState *state = net_server_state(receiver);
    if (state != nullptr && state->handle_open && state->path != nullptr) return net_utf8_value(vm, state->path);
    MalNetEndpoint endpoint;
    if (state == nullptr || !state->handle_open || !mal_tcp_listen_endpoint(mal_host(vm), state->operation, &endpoint)) {
        return mal_value_new_null();
    }
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) endpoint.address));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "address", roots[1], NET_VISIBLE);
    roots[1] = net_endpoint_family(vm, &endpoint);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "family", roots[1], NET_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "port",
        mal_value_from_i32(endpoint.port), NET_VISIBLE);
    mal_gc_unroot(&root);
    return roots[0];
}

/* Slots: [server, callback]; reports ERR_SERVER_NOT_RUNNING through close(cb). */
static MalValue net_server_not_running_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue callback = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1);
    MalValue error = mal_node_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Server is not running.",
        "ERR_SERVER_NOT_RUNNING");
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    if (mal_value_is_callable(callback)) mal_vm_call_value(vm, callback, mal_value_new_undefined(), &error, 1);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue net_server_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalValue id;
    if (!mal_node_net_advance_listening_id(vm, receiver, &id)) return mal_value_new_undefined();
    MalValue callback = argc > 0 && mal_value_is_callable(args[0]) ? args[0] : mal_value_new_undefined();
    MalNodeNetServerState *state = net_server_state(receiver);
    if (state == nullptr || !state->handle_open) {
        if (!mal_value_is_undefined(callback)) net_next_tick(vm, receiver, net_server_not_running_task, &callback, 1);
        if (state == nullptr) net_server_emit_later(vm, receiver, "close", mal_value_new_undefined());
        return receiver;
    }
    if (!mal_value_is_undefined(callback)) {
        MalValue once_args[] = {mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "close")), callback};
        net_call_method(vm, receiver, "once", once_args, 2);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    }
    state->listening = false;
    state->handle_open = false;
    (void) mal_tcp_listen_close(mal_host(vm), state->operation);
    // libuv removes a bound pipe's path when its handle closes.
    if (state->path != nullptr) (void) unlink(state->path);
    return receiver;
}

/* Slots: [server, callback]. */
static MalValue net_server_connections_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalNodeNetServerState *state = net_server_state(mal_native_function_object_get_slot(function, 0));
    MalValue callback = mal_native_function_object_get_slot(function, 1);
    MalValue call_args[] = {mal_value_new_null(), mal_value_from_i32(state == nullptr ? 0 : (i32) state->connections)};
    if (mal_value_is_callable(callback)) mal_vm_call_value(vm, callback, mal_value_new_undefined(), call_args, 2);
    return mal_value_new_undefined();
}

static MalValue net_server_get_connections(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalValue callback = argc > 0 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_callable(callback)) net_next_tick(vm, receiver, net_server_connections_task, &callback, 1);
    return receiver;
}

static MalValue net_server_set_ref(MalVm *vm, MalValue receiver, bool referenced) {
    net_set(vm, receiver, "_unref", mal_value_new_boolean(!referenced));
    MalNodeNetServerState *state = net_server_state(receiver);
    if (state != nullptr && state->handle_open) {
        (void) mal_tcp_listen_set_referenced(mal_host(vm), state->operation, referenced);
    }
    return receiver;
}

static MalValue net_server_ref(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return net_server_set_ref(vm, receiver, true);
}

static MalValue net_server_unref(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return net_server_set_ref(vm, receiver, false);
}

static MalValue net_server_listening_getter(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) new_target; (void) callee;
    MalNodeNetServerState *state = net_server_state(receiver);
    return mal_value_new_boolean(state != nullptr && state->listening);
}

/* Slots: [promise]. */
static MalValue net_server_dispose_settle(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalPromiseObject *promise = mal_value_to_promise_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    if (argc > 0 && !mal_value_is_nil(args[0])) mal_promise_reject(vm, promise, args[0]);
    else mal_promise_fulfill(vm, promise, mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue net_server_async_dispose(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalValue roots[] = {mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]))), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNodeNetServerState *state = net_server_state(receiver);
    if (state == nullptr || !state->handle_open) {
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), mal_value_new_undefined());
    } else {
        roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "disposeClosed"), net_server_dispose_settle, roots, 1));
        net_server_close(vm, receiver, &roots[1], 1, mal_value_new_undefined(), mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
    return roots[0];
}

bool mal_node_net_server_init(MalVm *vm, MalValue server, MalValue options, MalValue listener) {
    MalValue roots[] = {server, options, listener};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_vm_call_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR], roots[0], nullptr, 0);
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_object(roots[1])) {
        roots[1] = mal_vm_op_copy_data_properties(vm, roots[1], nullptr, 0, 0, 0);
    }
    bool ok = vm->completion.kind != MAL_COMPLETION_THROW;
    static const char *const flags[] = {"allowHalfOpen", "pauseOnConnect", "noDelay", "keepAlive"};
    for (usize i = 0; ok && i < countof(flags); i++) {
        MalValue value = mal_value_new_boolean(false);
        if (mal_value_is_object(roots[1])) ok = net_get(vm, roots[1], flags[i], &value);
        if (ok) net_set(vm, roots[0], flags[i], mal_value_new_boolean(mal_value_is_truthy(value)));
    }
    if (ok) {
        MalValue delay = mal_value_new_undefined();
        if (mal_value_is_object(roots[1])) ok = net_get(vm, roots[1], "keepAliveInitialDelay", &delay);
        f64 milliseconds = 0;
        if (ok && !mal_value_is_undefined(delay)) {
            ok = mal_node_validate_number(vm, delay, "options.keepAliveInitialDelay");
            if (ok) milliseconds = mal_ops_number_as_f64(delay);
        }
        if (ok) {
            f64 seconds = milliseconds < 0 ? 0 : milliseconds / 1000;
            net_set(vm, roots[0], "keepAliveInitialDelay",
                mal_value_from_i32(mal_ops_number_value_to_i32(mal_value_from_f64(seconds))));
        }
    }
    if (ok) net_set(vm, roots[0], "_listeningId", mal_value_from_i32(1));
    if (ok) net_set(vm, roots[0], "_connections", mal_value_from_i32(0));
    if (ok) net_set(vm, roots[0], "_unref", mal_value_new_boolean(false));
    if (ok && mal_value_is_callable(roots[2])) {
        MalValue on_args[] = {mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "connection")), roots[2]};
        net_call_method(vm, roots[0], "on", on_args, 2);
        ok = vm->completion.kind != MAL_COMPLETION_THROW;
    }
    mal_gc_unroot(&root);
    return ok;
}

static MalValue net_server_new(MalVm *vm, MalObject *prototype, const MalValue *args, i32 argc) {
    MalValue options = argc > 0 && !mal_value_is_callable(args[0]) ? args[0] : mal_value_new_undefined();
    MalValue listener = argc > 0 && mal_value_is_callable(args[0]) ? args[0]
        : argc > 1 && mal_value_is_callable(args[1]) ? args[1] : mal_value_new_undefined();
    MalValue instance = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    MalRootSpan root;
    mal_gc_root(&root, &instance, 1);
    bool ok = mal_node_net_server_init(vm, instance, options, listener);
    mal_gc_unroot(&root);
    return ok ? instance : mal_value_new_undefined();
}

static MalValue net_server_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver;
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalValue prototype_value = mal_vm_function_prototype(vm, target);
    return net_server_new(vm, mal_value_is_object(prototype_value) ? mal_value_to_object(prototype_value)
        : mal_value_to_object(net_server_prototype), args, argc);
}

MalValue mal_node_net_server_prototype(void) {
    return net_server_prototype;
}

static MalValue net_create_server(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return net_server_new(vm, mal_value_to_object(net_server_prototype), args, argc);
}

MalValue mal_node_net_aggregate_error(MalVm *vm, MalValue errors) {
    MalValue roots[] = {errors, mal_builtin_new_aggregate_error(vm, errors), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_object(roots[1]) && mal_vm_get_property(vm, errors, mal_key_index(0), &roots[2])
        && net_get(vm, roots[2], "code", &roots[2])) net_set(vm, roots[1], "code", roots[2]);
    mal_gc_unroot(&root);
    return roots[1];
}

static void net_attempt_failure(MalNodeNetSocketState *state, const MalTcpTerminal *terminal) {
    MalVm *vm = state->vm;
    const MalNetAddress *address = &state->addresses[state->address_index - 1];
    int code = terminal == nullptr ? EIO : terminal->error;
    bool timeout = terminal != nullptr && terminal->deadline_expired;
    MalValue error = mal_node_socket_error(vm, code, "connect", address->text, state->port);
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    // Between attempts a listener can destroy the socket before a new handle exists.
    net_state_set_operation(state, 0);
    state->resolving = true;
    if (state->address_count > 1) {
        MalArrayObject *errors = mal_value_to_array_object(state->attempt_errors);
        mal_array_object_set(errors, mal_key_index(mal_array_object_length(errors)), error);
    }
    if (state->address_count == 1) net_set(vm, state->receiver, "connecting", mal_value_new_boolean(false));
    bool ok = net_emit_attempt(state, timeout ? "connectionAttemptTimeout" : "connectionAttemptFailed",
        timeout ? mal_value_new_undefined() : error);
    if (ok && !state->destroyed) {
        if (code != ECANCELED && state->address_index < state->address_count) {
            state->write_in_flight = false;
            state->active_segment = 0;
            net_start_attempt(state);
        } else {
            if (state->address_count > 1) error = mal_node_net_aggregate_error(vm, state->attempt_errors);
            net_call_method(vm, state->receiver, "destroy", &error, 1);
        }
    }
    mal_gc_unroot(&root);
}

bool mal_node_net_drain(MalVm *vm) {
    MalHost *host = mal_host(vm);
    if (host == nullptr || mal_host_tasks_pending(&host->tasks) == 0) return false;
    MalHostTask peek;
    if (!mal_host_peek_task(&host->tasks, &peek)) return false;
    MalNodeNetSocketState *state = net_index_find(NET_BY_OPERATION, peek.operation);
    if (state == nullptr || state->vm != vm) return net_server_drain(vm, host, &peek);
    MalHostTask task;
    if (!mal_host_next_task(&host->tasks, &task)) return false;
    void *data = mal_host_task_take_data(&host->tasks, &task);
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, state->realm);
#endif
    MalAsyncContextScope async_scope;
    mal_async_context_scope_enter(vm, &async_scope, state->async_context);
    if (task.kind == MAL_HOST_TASK_TERMINAL && task.result == MAL_HOST_TERMINAL_ERROR
        && !state->connected && !state->destroyed && state->address_index != 0) {
        net_attempt_failure(state, data);
    } else if (task.kind == MAL_HOST_TASK_PROGRESS) {
        net_dispatch_progress(vm, state, data);
    } else {
        if (state->secure && state->write_head != nullptr) {
            MalTcpTerminal *terminal = data;
            int code = terminal != nullptr && terminal->error != 0 ? terminal->error
                : task.result == MAL_HOST_TERMINAL_CANCELLED ? EBADF : EPIPE;
            net_fail_tls_writes(vm, state, code);
        }
        net_state_unlink(state);
        MalValue server = state->server;
        MalRootSpan server_root;
        mal_gc_root(&server_root, &server, 1);
        net_dispatch_terminal(vm, state, &task, data);
        net_socket_server_release(vm, state);
        mal_gc_unroot(&server_root);
        net_state_free(state);
    }
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif
    mal_async_context_scope_exit(vm, &async_scope);
    mal_tcp_progress_free(task.kind == MAL_HOST_TASK_PROGRESS ? data : nullptr);
    mal_tcp_terminal_free(task.kind == MAL_HOST_TASK_TERMINAL ? data : nullptr);
    mal_host_task_release(&host->tasks, &task);
    return true;
}

static MalValue net_constructor(
    MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback,
    MalValue prototype) {
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback);
    mal_native_function_object_set_constructor(constructor);
    MalValue value = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor,
        (const byte *) "prototype", prototype, MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(prototype),
        (const byte *) "constructor", value, NET_METHOD);
    return value;
}

void mal_host_install_node_net(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    if (mal_node_module_install_cached(vm, "node:net", slots, count)) return;
    MalValue module = vm->intrinsics[MAL_INTRINSIC_NODE_NET_MODULE];
    if (!mal_value_is_undefined(module)) {
        MAL_NODE_MODULE_PUBLISH(vm, "node:net", slots, count, module, node_net);
        return;
    }
    mal_host_install_node_stream(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    MalValue roots[] = {
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_PROTOTYPE])));
    mal_node_net_blocklist_install(vm, roots[0]);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "connect", 2, net_socket_connect);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "write", 3, net_socket_write);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "end", 3, net_socket_end);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "destroy", 1, net_socket_destroy);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "_destroy", 2, net_unconnected_destroy);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "resetAndDestroy", 0, net_socket_reset_and_destroy);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "pause", 0, net_socket_pause);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "resume", 0, net_socket_resume);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]), (const byte *) "_read", 1, net_socket_read);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "setKeepAlive", 2, net_socket_set_keep_alive);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "setTimeout", 2, net_socket_set_timeout);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]),
        (const byte *) "setNoDelay", 1, net_socket_set_no_delay);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]), (const byte *) "ref", 0, net_socket_ref);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]), (const byte *) "unref", 0, net_socket_unref);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[1]), mal_intrinsic_static_string_key(vm, "bytesRead"),
        "get bytesRead", 0, net_bytes_read, nullptr, 0, nullptr, MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[1]), mal_intrinsic_static_string_key(vm, "bytesWritten"),
        "get bytesWritten", 0, net_bytes_written, nullptr, 0, nullptr, MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[1]), mal_intrinsic_static_string_key(vm, "bufferSize"),
        "get bufferSize", 0, net_buffer_size, nullptr, 0, nullptr, MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[1]), mal_intrinsic_static_string_key(vm, "readyState"),
        "get readyState", 0, net_ready_state, nullptr, 0, nullptr, MAL_PROPERTY_CONFIGURABLE);
    roots[2] = net_constructor(vm, "Socket", 1, net_socket_constructor, roots[1]);
    mal_object_set_prototype(mal_value_to_object(roots[2]), mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_CONSTRUCTOR]));
    roots[3] = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE])));
    net_server_prototype = roots[3];
    {
        MalObject *prototype = mal_value_to_object(roots[3]);
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "listen", 0, net_server_listen);
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "address", 0, net_server_address);
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "getConnections", 1, net_server_get_connections);
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "close", 1, net_server_close);
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "ref", 0, net_server_ref);
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "unref", 0, net_server_unref);
        mal_intrinsic_define_accessor_n(vm, prototype, mal_intrinsic_string_key(vm, (const byte *) "listening"),
            (const byte *) "get listening", 0, net_server_listening_getter, nullptr, 0, nullptr,
            MAL_PROPERTY_CONFIGURABLE);
        MalValue dispose_key = vm->intrinsics[MAL_INTRINSIC_SYMBOL_ASYNC_DISPOSE];
        if (mal_value_is_symbol(dispose_key)) {
            MalValue dispose = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) "[Symbol.asyncDispose]"), 0, net_server_async_dispose));
            MalRootSpan dispose_root;
            mal_gc_root(&dispose_root, &dispose, 1);
            MalPropertyDesc descriptor = {.value = dispose, .flags = NET_METHOD};
            mal_object_define_own(prototype, mal_key_from_value(dispose_key), &descriptor);
            mal_gc_unroot(&dispose_root);
        }
        MalValue constructor = net_constructor(vm, "Server", 2, net_server_constructor, roots[3]);
        MalRootSpan constructor_root;
        mal_gc_root(&constructor_root, &constructor, 1);
        mal_object_set_prototype(mal_value_to_object(constructor), mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR]));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "Server", constructor, NET_VISIBLE);
        MalValue create = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "createServer"), 2, net_create_server));
        MalRootSpan create_root;
        mal_gc_root(&create_root, &create, 1);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "createServer", create, NET_VISIBLE);
        mal_gc_unroot(&create_root);
        mal_gc_unroot(&constructor_root);
    }
    roots[3] = net_ip_function(vm, "isIP", net_is_ip);
    roots[5] = net_ip_function(vm, "isIPv4", net_is_ipv4);
    roots[6] = net_ip_function(vm, "isIPv6", net_is_ipv6);
    roots[4] = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "connect"), 0,
            net_create_connection));
    static const char *names[] = {"Socket", "isIP", "connect", "createConnection", "isIPv4", "isIPv6"};
    MalValue values[] = {roots[2], roots[3], roots[4], roots[4], roots[5], roots[6]};
    for (usize i = 0; i < countof(names); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]),
            (const byte *) names[i], values[i], NET_VISIBLE);
    }
    static const struct {
        const char *name;
        i32 length;
        MalNativeFunctionCallback callback;
    } state_functions[] = {
        {"getDefaultAutoSelectFamily", 0, net_get_default_auto_select_family},
        {"setDefaultAutoSelectFamily", 1, net_set_default_auto_select_family},
        {"getDefaultAutoSelectFamilyAttemptTimeout", 0, net_get_default_auto_select_family_attempt_timeout},
        {"setDefaultAutoSelectFamilyAttemptTimeout", 1, net_set_default_auto_select_family_attempt_timeout},
    };
    for (usize i = 0; i < countof(state_functions); i++) {
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) state_functions[i].name), state_functions[i].length,
            state_functions[i].callback));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) state_functions[i].name,
            roots[3], NET_VISIBLE);
    }
    vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_CONSTRUCTOR] = roots[2];
    vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_PROTOTYPE] = roots[1];
    vm->intrinsics[MAL_INTRINSIC_NODE_NET_MODULE] = roots[0];
    if (!net_roots_installed) {
        mal_gc_register_root_source(net_scan_roots, nullptr);
        mal_host_register_macrotask_drain(mal_node_net_drain, nullptr, MAL_HOST_DRAIN_SHARED);
        net_roots_installed = true;
    }
    MAL_NODE_MODULE_PUBLISH(vm, "node:net", slots, count, roots[0], node_net);
    mal_gc_unroot(&root);
}
