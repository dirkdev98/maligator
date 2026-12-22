#include "workers.h"

#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>

#include "array_buffer_object.h"
#include "array_object.h"
#include "map_object.h"
#include "ascii.h"
#include "builtin_atomics.h"
#include "builtin_console.h"
#include "builtin_error.h"
#include "builtin_promise.h"
#include "builtin_weak_ref.h"
#include "function_object.h"
#include "mal_bridge.h"
#include "host_registry.h"
#include "personality.h"
#include "hex.h"
#include "heap_string.h"
#include "sha256.h"
#include "worker_manifest.h"
#include "node_module.h"
#include "node_rejection.h"
#include "gc.h"
#include "gc_process.h"
#include "host.h"
#include "intrinsics.h"
#include "listener_pool.h"
#include "node_immediate.h"
#include "object.h"
#include "eval_component.h"
#include "heap_symbol.h"
#include "object_ops.h"
#include "promise_object.h"
#include "serialize.h"
#include "shared_memory.h"
#include "table.h"
#include "text_buffer.h"
#include "utf8.h"
#include "vm_load.h"
#include "vm_ops.h"
#include "atomics_async.h"
#include "web_events_message.h"
#include "web_events_object.h"
#include "web_surface.h"
#include "web_globals.h"
#include "web_host_timer.h"
#include "web_stream_transfer.h"
#include "web_url_object.h"

#define WORKERS_DEFAULT_MAX_MESSAGES 4096u
#define WORKERS_DEFAULT_MAX_BYTES (64ull << 20)
#define WORKERS_DEFAULT_MAX_MESSAGE_BYTES (16ull << 20)
#define WORKERS_PROCESS_MAX_MESSAGES 65536u
#define WORKERS_PROCESS_MAX_BYTES (512ull << 20)
// Node, Deno, Bun and browsers queue postMessage without bound. Their posters get no
// backpressure signal to act on, so a bound would only turn a consumer's pause into a
// RangeError. Node-policy endpoints therefore take these limits and stay outside the
// process quota; bounded cross-thread flow is a transferred stream's job.
#define WORKERS_NODE_MAX_MESSAGES UINT32_MAX
#define WORKERS_NODE_MAX_BYTES UINT64_MAX
// Sample in batches so an active receiver and its poster don't exchange two
// additional cache lines for each message.
#define WORKERS_POST_SAMPLE 64u
#define WORKERS_POST_WATERMARK 2048u
#define WORKERS_POST_PAUSE_NS (50 * 1000)
#define WORKERS_STACK_BYTES (16u << 20)
// Inbox deliveries between two looks at the owner mailbox, so worker events and newly
// ready ports wait for at most this many messages of a long batch.
#define WORKERS_INBOX_TURNS 64u

enum {
    DESCRIPTOR_PORT_PENDING = 0x50505254u,
    DESCRIPTOR_PORT = 0x504f5254u,
    DESCRIPTOR_PORT_STALE = 0x5053544cu,
    DESCRIPTOR_URL = 0x55524c44u,
    DESCRIPTOR_STREAM_PENDING = 0x53545250u,
    DESCRIPTOR_STREAM = 0x5354524du,
};

// Channel and owner locks guard a few pointer updates, and a poster and its receiver
// both take them for every handoff while the receiver keeps up. Darwin's pthread mutex
// sleeps in the kernel at the first contention, which costs more than the section, so
// a short trylock spin comes first. The spin stays short on purpose: a poster that
// waits for the receiver's lock is what keeps it from outrunning the receiver of an
// unbounded port, and a lock that spins until its holder leaves lets the backlog of
// cheap messages grow with the run.
static void short_lock(pthread_mutex_t *mutex) {
    for (int i = 0; i < 100; i++) {
        if (pthread_mutex_trylock(mutex) == 0) return;
#if defined(__aarch64__)
        __asm__ __volatile__("yield");
#elif defined(__x86_64__)
        __asm__ __volatile__("pause");
#endif
    }
    pthread_mutex_lock(mutex);
}

typedef enum WorkerReason { REASON_COMPLETED, REASON_TERMINATED, REASON_ERROR } WorkerReason;
typedef enum PostingPolicy { POST_TRANSACTIONAL, POST_NODE } PostingPolicy;

typedef struct Owner Owner;
typedef struct Channel Channel;

// One BroadcastChannel post fanned out to several receivers; each decodes a copy.
typedef struct SharedPayload {
    _Atomic(u32) refcount;
    MalSerializedValue *value;
} SharedPayload;

typedef enum CompactMessageKind : u8 {
    COMPACT_NONE,
    COMPACT_IMMEDIATE,
    COMPACT_STRING,
    COMPACT_BUFFER,
} CompactMessageKind;

typedef struct Message {
    struct Message *next;
    // Borrowed from `shared` when set; otherwise owned and consumed by the receiver.
    MalSerializedValue *value;
    SharedPayload *shared;
    u64 bytes;
    // Process-unique; only `sender` may discard the message while it is queued.
    u64 ticket;
    const struct Endpoint *sender;
    // A transferred stream's protocol message, or 0 for a user message.
    u8 stream_kind;
    // Holds a process quota slot and `bytes` until message_free.
    bool charged;
    // Lives in `value`'s user data, so releasing the snapshot frees it.
    bool embedded;
    // Accounted in the posting side's outstanding-message estimate.
    bool paced;
    CompactMessageKind compact;
} Message;

typedef struct BroadcastDelivery {
    Message message;
    Channel *target;
} BroadcastDelivery;

static_assert(sizeof(Message) <= MAL_SERIALIZE_USER_DATA_BYTES, "a port message fits in its snapshot");

#define COMPACT_BLOCK_BYTES 1024u

typedef struct CompactBlock {
    alignas(16) _Atomic(u32) references;
} CompactBlock;

// Compact payloads never hold sender heap references.
typedef struct CompactMessage {
    Message message;
    CompactBlock *block;
    union {
        MalValue immediate;
        u32 length;
    };
    c16 units[];
} CompactMessage;

// The producer reserves every possible slot plus its own reference. Its
// cursor is isolate-local, so allocation doesn't touch the consumer's count.
#define COMPACT_BLOCK_REFERENCES (COMPACT_BLOCK_BYTES / sizeof(CompactMessage) + 1u)

static void compact_block_release(CompactBlock *block, u32 count) {
    u32 previous = atomic_fetch_sub_explicit(&block->references, count, memory_order_acq_rel);
    if (previous < count) abort();
    if (previous != count) return;
    mal_gc_process_release(sizeof *block + COMPACT_BLOCK_BYTES);
    free(block);
}

typedef struct Endpoint {
    Channel *channel;
    PostingPolicy posting_policy;
    // Producers to an unbounded endpoint push here without the channel lock, newest
    // first; endpoint_collect_locked moves the stack behind `head` in post order.
    _Atomic(Message *) incoming;
    // The shared queue, under the channel lock.
    Message *head;
    Message *tail;
    u32 count;
    u32 reserved_count;
    u64 bytes;
    u32 max_count;
    u64 max_bytes;
    u64 max_message_bytes;
    // Receiving isolate; null while unbound (in transit inside a snapshot).
    Owner *owner;
    // Already linked on owner's ready chain (guarded by owner->mutex).
    bool ready_queued;
    bool worker_batch;
    bool close_pending;
    u64 ready_sequence;
    u32 batch_remaining;
    struct Endpoint *ready_next;
    // The port's mutator owns these counters, including when polling an unstarted
    // port. Transfer carries them to the new mutator with the endpoint.
    u64 posted;
    u64 retired;
    u64 last_peer_progress;
    _Atomic(u64) progress;
} Endpoint;

// Both endpoints share one mutex; a port pair is one ownership unit.
struct Channel {
    _Atomic(u32) refcount;
    pthread_mutex_t mutex;
    // Set under the mutex; lock-free publishes read it to drop posts to a closed channel.
    _Atomic(bool) closed;
    Endpoint side[2];
};

typedef struct WorkerThread WorkerThread;

typedef struct ReadyEndpoints {
    Endpoint *head;
    Endpoint *tail;
} ReadyEndpoints;

// Per-isolate mailbox reachable from producers. Producers hold a reference and
// post under `mutex`; teardown clears `reactor` first, after which posts only
// release their references.
struct Owner {
    _Atomic(u32) refcount;
    pthread_mutex_t mutex;
    MalReactor *reactor;
    ReadyEndpoints ready;
    ReadyEndpoints worker_ready;
    u64 worker_sequence;
    _Atomic(bool) worker_has_work;
    Message *broadcast_head;
    Message *broadcast_tail;
    bool broadcast_turn;
    WorkerThread *events_head;
    // Set under `mutex` while the mailbox has queued work. The drain reads it without the lock, so a
    // receiver that keeps up with its posters does not take their lock between messages.
    // Every setter wakes the reactor afterwards, and the event loop drains again after
    // a wake, so a set that the drain missed is seen on the next turn.
    _Atomic(bool) has_work;
};

static Endpoint *endpoint_peer(Endpoint *endpoint) {
    Channel *channel = endpoint->channel;
    return endpoint == &channel->side[0] ? &channel->side[1] : &channel->side[0];
}

static void owner_retain(Owner *owner) {
    atomic_fetch_add_explicit(&owner->refcount, 1, memory_order_relaxed);
}

static void owner_release(Owner *owner) {
    if (owner == nullptr) return;
    if (atomic_fetch_sub_explicit(&owner->refcount, 1, memory_order_acq_rel) != 1) return;
    pthread_mutex_destroy(&owner->mutex);
    free(owner);
}

static Owner *owner_new(MalReactor *reactor) {
    Owner *owner = calloc(1, sizeof(Owner));
    if (owner == nullptr) return nullptr;
    atomic_init(&owner->refcount, 1);
    atomic_init(&owner->has_work, false);
    atomic_init(&owner->worker_has_work, false);
    pthread_mutex_init(&owner->mutex, nullptr);
    owner->reactor = reactor;
    return owner;
}

static void channel_retain(Channel *channel) {
    atomic_fetch_add_explicit(&channel->refcount, 1, memory_order_relaxed);
}

// Process-wide bound on transactional messages and workerData across every channel and
// isolate, on top of each endpoint's own limits. A post reserves its slot before
// serialization runs getters and admits its bytes before commit; the Message then holds
// both until message_free, including while the receiver deserializes and dispatches it. Lock-free so producer,
// receiver and teardown threads release without a lock order; never holds JS values.
// Worker lifecycle events and error snapshots use the owner mailbox, not this quota.
static _Atomic(u32) g_process_messages;
static _Atomic(u64) g_process_bytes;

static bool process_reserve_message(void) {
    u32 current = atomic_load_explicit(&g_process_messages, memory_order_relaxed);
    do {
        if (current >= WORKERS_PROCESS_MAX_MESSAGES) return false;
    } while (!atomic_compare_exchange_weak_explicit(
        &g_process_messages, &current, current + 1, memory_order_relaxed, memory_order_relaxed));
    return true;
}

static void process_release_message(void) {
    u32 previous = atomic_fetch_sub_explicit(&g_process_messages, 1, memory_order_relaxed);
    if (previous == 0) abort();
}

// The total never exceeds the cap, so `cap - current` cannot wrap.
static bool process_admit_bytes(u64 bytes) {
    u64 current = atomic_load_explicit(&g_process_bytes, memory_order_relaxed);
    do {
        if (bytes > WORKERS_PROCESS_MAX_BYTES - current) return false;
    } while (!atomic_compare_exchange_weak_explicit(
        &g_process_bytes, &current, current + bytes, memory_order_relaxed, memory_order_relaxed));
    return true;
}

static void process_release_bytes(u64 bytes) {
    u64 previous = atomic_fetch_sub_explicit(&g_process_bytes, bytes, memory_order_relaxed);
    if (previous < bytes) abort();
}

static void shared_payload_release(SharedPayload *payload) {
    if (atomic_fetch_sub_explicit(&payload->refcount, 1, memory_order_acq_rel) != 1) return;
    mal_serialized_value_release(payload->value);
    free(payload);
}

static void message_free(Message *message) {
    u64 bytes = message->bytes;
    bool charged = message->charged;
    bool embedded = message->embedded;
    if (message->compact != COMPACT_NONE) {
        compact_block_release(((CompactMessage *) message)->block, 1);
    } else {
        if (message->shared != nullptr) shared_payload_release(message->shared);
        else mal_serialized_value_release(message->value);
        if (!embedded) free(message);
    }
    if (!charged) return;
    process_release_bytes(bytes);
    process_release_message();
}

// Caller holds the channel lock, or the last channel reference. Every reader of the
// shared queue calls this first, so it holds every message published before the lock
// was taken, oldest first.
static void endpoint_collect_locked(Endpoint *endpoint) {
    if (atomic_load_explicit(&endpoint->incoming, memory_order_relaxed) == nullptr) return;
    Message *stack = atomic_exchange_explicit(&endpoint->incoming, nullptr, memory_order_acquire);
    Message *head = nullptr;
    Message *tail = stack;
    u32 count = 0;
    u64 bytes = 0;
    while (stack != nullptr) {
        Message *next = stack->next;
        stack->next = head;
        head = stack;
        stack = next;
        count++;
        bytes += head->bytes;
    }
    if (head == nullptr) return;
    if (endpoint->tail != nullptr) endpoint->tail->next = head;
    else endpoint->head = head;
    endpoint->tail = tail;
    endpoint->count += count;
    endpoint->bytes += bytes;
}

static void endpoint_drop_queue(Endpoint *endpoint) {
    endpoint_collect_locked(endpoint);
    Message *message = endpoint->head;
    endpoint->head = endpoint->tail = nullptr;
    endpoint->count = 0;
    endpoint->bytes = 0;
    while (message != nullptr) {
        Message *next = message->next;
        message_free(message);
        message = next;
    }
}

static void channel_release(Channel *channel) {
    if (channel == nullptr) return;
    if (atomic_fetch_sub_explicit(&channel->refcount, 1, memory_order_acq_rel) != 1) return;
    for (int i = 0; i < 2; i++) {
        endpoint_drop_queue(&channel->side[i]);
        owner_release(channel->side[i].owner);
    }
    pthread_mutex_destroy(&channel->mutex);
    free(channel);
}

static Channel *channel_new(u32 max_count, u64 max_bytes, u64 max_message_bytes,
    PostingPolicy posting_policy) {
    Channel *channel = calloc(1, sizeof(Channel));
    if (channel == nullptr) return nullptr;
    // One reference per endpoint handle; the endpoint wrappers or snapshot
    // descriptors own them.
    atomic_init(&channel->refcount, 2);
    pthread_mutex_init(&channel->mutex, nullptr);
    atomic_init(&channel->closed, false);
    for (int i = 0; i < 2; i++) {
        Endpoint *endpoint = &channel->side[i];
        atomic_init(&endpoint->incoming, nullptr);
        atomic_init(&endpoint->progress, 0);
        endpoint->channel = channel;
        endpoint->posting_policy = posting_policy;
        endpoint->max_count = max_count;
        endpoint->max_bytes = max_bytes;
        endpoint->max_message_bytes = max_message_bytes;
    }
    return channel;
}

static ReadyEndpoints *endpoint_ready_queue(Endpoint *endpoint, Owner *owner) {
    return endpoint->worker_batch ? &owner->worker_ready : &owner->ready;
}

// Caller holds channel->mutex (lock order: channel, then owner).
static void endpoint_notify_locked(Endpoint *endpoint) {
    Owner *owner = endpoint->owner;
    if (owner == nullptr) return;
    short_lock(&owner->mutex);
    if (owner->reactor != nullptr && !endpoint->ready_queued) {
        endpoint->ready_queued = true;
        endpoint->ready_next = nullptr;
        // The ready chain holds a channel reference until the drain pops it.
        channel_retain(endpoint->channel);
        ReadyEndpoints *ready = endpoint_ready_queue(endpoint, owner);
        if (ready->tail != nullptr) ready->tail->ready_next = endpoint;
        else ready->head = endpoint;
        ready->tail = endpoint;
        if (endpoint->worker_batch) {
            endpoint->ready_sequence = ++owner->worker_sequence;
            atomic_store_explicit(&owner->worker_has_work, true, memory_order_release);
        } else {
            atomic_store_explicit(&owner->has_work, true, memory_order_seq_cst);
        }
        mal_reactor_wake(owner->reactor);
    }
    pthread_mutex_unlock(&owner->mutex);
}

// Bind `endpoint` to an isolate mailbox (or unbind with null) under the channel lock.
static void endpoint_bind(Endpoint *endpoint, Owner *owner) {
    Channel *channel = endpoint->channel;
    short_lock(&channel->mutex);
    Owner *previous = endpoint->owner;
    bool removed_ready = false;
    if (previous != nullptr && previous != owner) {
        short_lock(&previous->mutex);
        if (endpoint->ready_queued) {
            ReadyEndpoints *ready = endpoint_ready_queue(endpoint, previous);
            Endpoint *before = nullptr;
            Endpoint *queued = ready->head;
            while (queued != nullptr && queued != endpoint) {
                before = queued;
                queued = queued->ready_next;
            }
            if (queued == nullptr) abort();
            if (before != nullptr) before->ready_next = endpoint->ready_next;
            else ready->head = endpoint->ready_next;
            if (ready->tail == endpoint) ready->tail = before;
            endpoint->ready_next = nullptr;
            endpoint->ready_queued = false;
            endpoint->batch_remaining = 0;
            if (endpoint->worker_batch && ready->head == nullptr) {
                atomic_store_explicit(&previous->worker_has_work, false, memory_order_release);
            }
            removed_ready = true;
        }
        pthread_mutex_unlock(&previous->mutex);
    }
    if (owner != nullptr) owner_retain(owner);
    endpoint->owner = owner;
    endpoint_collect_locked(endpoint);
    if (owner != nullptr && (endpoint->count > 0 || endpoint->close_pending)) {
        endpoint_notify_locked(endpoint);
    }
    pthread_mutex_unlock(&channel->mutex);
    if (removed_ready) channel_release(channel);
    owner_release(previous);
}

static void channel_close(Channel *channel) {
    short_lock(&channel->mutex);
    if (!channel->closed) {
        channel->closed = true;
        for (int i = 0; i < 2; i++) {
            channel->side[i].close_pending = true;
            endpoint_notify_locked(&channel->side[i]);
        }
    }
    pthread_mutex_unlock(&channel->mutex);
}

typedef enum AdmitResult {
    ADMIT_OK, ADMIT_CLOSED, ADMIT_FULL, ADMIT_TOO_LARGE, ADMIT_PROCESS_FULL, ADMIT_PROCESS_BYTES,
} AdmitResult;

// Transactional endpoints enforce their limits and the process quota. Node-policy
// endpoints admit every message, so posting to one skips the reservation and admission
// round trips on the channel lock and endpoint_publish alone accounts the message.
static bool endpoint_bounded(const Endpoint *receiver) {
    return receiver->posting_policy == POST_TRANSACTIONAL;
}

// Reserve one endpoint slot and one process queue slot before serialization runs
// getters. count + reserved_count <= max_count, so the sum cannot wrap.
static AdmitResult endpoint_reserve(Endpoint *receiver) {
    if (!endpoint_bounded(receiver)) return ADMIT_OK;
    Channel *channel = receiver->channel;
    short_lock(&channel->mutex);
    AdmitResult result = ADMIT_OK;
    if (channel->closed) result = ADMIT_CLOSED;
    else if (receiver->count + receiver->reserved_count >= receiver->max_count) result = ADMIT_FULL;
    else if (!process_reserve_message()) result = ADMIT_PROCESS_FULL;
    else receiver->reserved_count++;
    pthread_mutex_unlock(&channel->mutex);
    return result;
}

static void endpoint_unreserve(Endpoint *receiver) {
    if (!endpoint_bounded(receiver)) return;
    Channel *channel = receiver->channel;
    short_lock(&channel->mutex);
    receiver->reserved_count--;
    pthread_mutex_unlock(&channel->mutex);
    process_release_message();
}

// Byte admission for a reserved slot, after getters and before commit detaches
// anything. A close during the getters is seen here, so the transfer list stays
// attached. On ADMIT_OK the bytes are accounted on both levels; otherwise both slot
// reservations are returned. receiver->bytes <= max_bytes, so the subtraction cannot wrap.
static AdmitResult endpoint_admit_bytes(Endpoint *receiver, u64 bytes) {
    if (!endpoint_bounded(receiver)) return ADMIT_OK;
    Channel *channel = receiver->channel;
    short_lock(&channel->mutex);
    AdmitResult result = ADMIT_OK;
    if (channel->closed) result = ADMIT_CLOSED;
    else if (bytes > receiver->max_message_bytes) result = ADMIT_TOO_LARGE;
    else if (bytes > receiver->max_bytes - receiver->bytes) result = ADMIT_FULL;
    else if (!process_admit_bytes(bytes)) result = ADMIT_PROCESS_BYTES;
    if (result == ADMIT_OK) receiver->bytes += bytes;
    else receiver->reserved_count--;
    pthread_mutex_unlock(&channel->mutex);
    if (result != ADMIT_OK) process_release_message();
    return result;
}

// Undo a successful admission whose message was never built or committed.
static void endpoint_cancel_admitted(Endpoint *receiver, u64 bytes) {
    if (!endpoint_bounded(receiver)) return;
    Channel *channel = receiver->channel;
    short_lock(&channel->mutex);
    receiver->reserved_count--;
    receiver->bytes -= bytes;
    pthread_mutex_unlock(&channel->mutex);
    process_release_bytes(bytes);
    process_release_message();
}

// An unbounded endpoint takes posts without the channel lock: a stream of posts
// contends with the receiver only when it announces the first message since the
// receiver last collected. Announcing takes the lock, because `owner` changes under it.
// A later push skips it: the stack it joins is on the owner's ready chain, or the
// drain that took it off collects under the lock, or a port that left it uncollected
// (not started, transferred) collects and announces when it binds. A post racing a
// close may land after the receiver's last collection; channel teardown frees it.
static void endpoint_publish_unbounded(Endpoint *receiver, Message *message) {
    Channel *channel = receiver->channel;
    message->charged = false;
    if (atomic_load_explicit(&channel->closed, memory_order_acquire)) {
        message_free(message);
        return;
    }
    Message *top = atomic_load_explicit(&receiver->incoming, memory_order_relaxed);
    do {
        message->next = top;
    } while (!atomic_compare_exchange_weak_explicit(
        &receiver->incoming, &top, message, memory_order_release, memory_order_relaxed));
    if (top != nullptr) return;
    short_lock(&channel->mutex);
    endpoint_notify_locked(receiver);
    pthread_mutex_unlock(&channel->mutex);
}

static void endpoint_retire_post(Endpoint *endpoint, Message *message) {
    if (!message->paced) return;
    message->paced = false;
    if (++endpoint->retired % WORKERS_POST_SAMPLE == 0) {
        atomic_store_explicit(&endpoint->progress, endpoint->retired, memory_order_relaxed);
    }
}

static void endpoint_pace_posts(Endpoint *sender, Endpoint *receiver, Owner *local_owner) {
    u64 posted = ++sender->posted;
    if (posted % WORKERS_POST_SAMPLE != 0) return;
    u64 progress = atomic_load_explicit(&receiver->progress, memory_order_relaxed);
    u64 previous = sender->last_peer_progress;
    sender->last_peer_progress = progress;
    if (progress == previous || posted - progress < WORKERS_POST_WATERMARK) return;
    Channel *channel = receiver->channel;
    short_lock(&channel->mutex);
    bool different_isolate = receiver->owner != nullptr && receiver->owner != local_owner;
    pthread_mutex_unlock(&channel->mutex);
    if (!different_isolate) return;
    // A briefly runnable receiver can catch up. Waiting until it drains could
    // deadlock if both sides post in a loop or if a peer waits on the sender.
    nanosleep(&(const struct timespec) {.tv_nsec = WORKERS_POST_PAUSE_NS}, nullptr);
}

// Publish an admitted, committed message, which takes over the admission's
// reservations. A channel closed since admission drops it; its transfers are already
// committed, so the payload is lost with the channel.
static void endpoint_publish(Endpoint *receiver, Message *message) {
    if (!endpoint_bounded(receiver)) {
        endpoint_publish_unbounded(receiver, message);
        return;
    }
    Channel *channel = receiver->channel;
    message->charged = true;
    short_lock(&channel->mutex);
    receiver->reserved_count--;
    if (channel->closed) {
        receiver->bytes -= message->bytes;
        pthread_mutex_unlock(&channel->mutex);
        message_free(message);
        return;
    }
    message->next = nullptr;
    if (receiver->tail != nullptr) receiver->tail->next = message;
    else receiver->head = message;
    receiver->tail = message;
    receiver->count++;
    endpoint_notify_locked(receiver);
    pthread_mutex_unlock(&channel->mutex);
}

static _Atomic(u64) g_next_ticket = 1;

// Remove a still-queued message `sender` posted to `receiver`. A popped (delivered
// or received) message is no longer discardable.
static bool endpoint_discard(Endpoint *receiver, Endpoint *sender, u64 ticket) {
    Channel *channel = receiver->channel;
    Message *found = nullptr;
    short_lock(&channel->mutex);
    endpoint_collect_locked(receiver);
    Message *previous = nullptr;
    for (Message *message = receiver->head; message != nullptr; previous = message, message = message->next) {
        if (message->ticket != ticket || message->sender != sender) continue;
        if (previous != nullptr) previous->next = message->next;
        else receiver->head = message->next;
        if (receiver->tail == message) receiver->tail = previous;
        receiver->count--;
        receiver->bytes -= message->bytes;
        if (message->paced) sender->posted--;
        found = message;
        break;
    }
    pthread_mutex_unlock(&channel->mutex);
    // Released outside the channel lock: releasing an owned port descriptor closes its channel.
    if (found != nullptr) message_free(found);
    return found != nullptr;
}

// The popped message keeps its process charge until the receiver frees it.
static Message *endpoint_pop_locked(Endpoint *endpoint) {
    endpoint_collect_locked(endpoint);
    Message *message = endpoint->head;
    if (message != nullptr) {
        endpoint->head = message->next;
        if (endpoint->head == nullptr) endpoint->tail = nullptr;
        endpoint->count--;
        endpoint->bytes -= message->bytes;
        endpoint_retire_post(endpoint, message);
    }
    return message;
}

static Message *endpoint_pop(Endpoint *endpoint) {
    Channel *channel = endpoint->channel;
    short_lock(&channel->mutex);
    Message *message = endpoint_pop_locked(endpoint);
    pthread_mutex_unlock(&channel->mutex);
    return message;
}

// No other path holds two channel locks, so address order keeps forwards deadlock-free.
static void channel_lock_pair(Channel *a, Channel *b) {
    if (a == b) {
        short_lock(&a->mutex);
        return;
    }
    if ((uintptr_t) a > (uintptr_t) b) {
        Channel *swap = a;
        a = b;
        b = swap;
    }
    short_lock(&a->mutex);
    short_lock(&b->mutex);
}

static void channel_unlock_pair(Channel *a, Channel *b) {
    pthread_mutex_unlock(&a->mutex);
    if (a != b) pthread_mutex_unlock(&b->mutex);
}

// Move the oldest message queued for `source` to `receiver` without decoding it, as
// if `sender` had posted it. Its snapshot, ticket and process charge move with it,
// so only the receiver's own limits apply. Sets *ticket to the moved message's
// ticket, or 0 when nothing is queued. A message the receiver cannot admit is still
// popped and returned in *rejected for the caller to free outside the locks, so one
// undeliverable snapshot never blocks the messages behind it.
static AdmitResult endpoint_forward(Endpoint *source, Endpoint *receiver, const Endpoint *sender,
    u64 *ticket, Message **rejected) {
    Channel *from = source->channel;
    Channel *to = receiver->channel;
    channel_lock_pair(from, to);
    Message *message = endpoint_pop_locked(source);
    AdmitResult result = ADMIT_OK;
    *ticket = 0;
    *rejected = nullptr;
    if (message != nullptr) {
        u64 bytes = message->bytes;
        *ticket = message->ticket;
        if (to->closed) result = ADMIT_CLOSED;
        else if (receiver->count + receiver->reserved_count >= receiver->max_count) result = ADMIT_FULL;
        else if (bytes > receiver->max_message_bytes) result = ADMIT_TOO_LARGE;
        else if (bytes > receiver->max_bytes - receiver->bytes) result = ADMIT_FULL;
        if (result == ADMIT_OK) {
            message->sender = sender;
            message->next = nullptr;
            endpoint_collect_locked(receiver);
            if (receiver->tail != nullptr) receiver->tail->next = message;
            else receiver->head = message;
            receiver->tail = message;
            receiver->count++;
            receiver->bytes += bytes;
            endpoint_notify_locked(receiver);
        } else {
            *rejected = message;
        }
    }
    channel_unlock_pair(from, to);
    return result;
}

struct MalWorkerDomain {
    _Atomic(u32) refcount;
    MalWorkerEntry *entries;
    usize count;
    char *pool_entry;
    u64 wire_bytes;
    bool counted;
    // Dynamic domains retain their host initializer without retaining it in static workers.
    MalHostInstaller initialize_host;
};

static pthread_mutex_t g_startup_domain_mutex = PTHREAD_MUTEX_INITIALIZER;
static MalWorkerDomain *g_startup_domain;
static bool g_startup_domain_sealed;
static _Atomic(u32) g_live_domains;
static _Atomic(u64) g_domain_wire_bytes;
static _Atomic(u32) g_live_workers;
static _Atomic(u32) g_next_thread_id = 1;

void mal_worker_domain_retain(MalWorkerDomain *domain) {
    if (domain != nullptr) atomic_fetch_add_explicit(&domain->refcount, 1, memory_order_relaxed);
}

void mal_worker_domain_release(MalWorkerDomain *domain) {
    if (domain == nullptr || atomic_fetch_sub_explicit(&domain->refcount, 1, memory_order_acq_rel) != 1) return;
    for (usize index = 0; index < domain->count; index++) {
        free((void *) domain->entries[index].href);
        free((void *) domain->entries[index].wire);
    }
    free(domain->entries);
    free(domain->pool_entry);
    if (domain->counted) {
        atomic_fetch_sub_explicit(&g_domain_wire_bytes, domain->wire_bytes, memory_order_relaxed);
        atomic_fetch_sub_explicit(&g_live_domains, 1, memory_order_relaxed);
    }
    free(domain);
}

MalWorkerDomainUsage mal_worker_domain_usage(void) {
    return (MalWorkerDomainUsage) {
        .live_domains = atomic_load_explicit(&g_live_domains, memory_order_relaxed),
        .wire_bytes = atomic_load_explicit(&g_domain_wire_bytes, memory_order_relaxed),
    };
}

static const MalWorkerEntry *domain_lookup(const MalWorkerDomain *domain, const char *href) {
    if (domain == nullptr || href == nullptr) return nullptr;
    usize lower = 0, upper = domain->count;
    while (lower < upper) {
        usize middle = lower + (upper - lower) / 2;
        int order = strcmp(href, domain->entries[middle].href);
        if (order == 0) return &domain->entries[middle];
        if (order < 0) upper = middle;
        else lower = middle + 1;
    }
    return nullptr;
}

static int domain_entry_order(const void *left, const void *right) {
    return strcmp(((const MalWorkerEntry *) left)->href, ((const MalWorkerEntry *) right)->href);
}

MalWorkerDomain *mal_worker_domain_adopt(
    MalWorkerEntry *entries, usize count, char *pool_entry) {
    if (entries == nullptr && count != 0) {
        free(pool_entry);
        return nullptr;
    }
    MalWorkerDomain *domain = calloc(1, sizeof(MalWorkerDomain));
    if (domain == nullptr) {
        for (usize index = 0; index < count; index++) {
            free((void *) entries[index].href);
            free((void *) entries[index].wire);
        }
        free(entries);
        free(pool_entry);
        return nullptr;
    }
    atomic_init(&domain->refcount, 1);
    domain->entries = entries;
    domain->count = count;
    domain->pool_entry = pool_entry;
    for (usize index = 0; index < count; index++) {
        const MalWorkerEntry *entry = &entries[index];
        if (entry->href == nullptr
            || (entry->image == nullptr
                && (entry->wire == nullptr || entry->wire_size == 0 || entry->load_wire == nullptr))
            || (entry->image != nullptr && entry->wire != nullptr)) goto failed;
        if (entry->wire != nullptr) {
            if (entry->wire_size > UINT64_MAX - domain->wire_bytes) goto failed;
            domain->wire_bytes += entry->wire_size;
        }
    }
    if (count > 1) qsort(entries, count, sizeof(MalWorkerEntry), domain_entry_order);
    for (usize index = 1; index < count; index++)
        if (strcmp(entries[index - 1].href, entries[index].href) == 0) goto failed;
    if (pool_entry != nullptr && domain_lookup(domain, pool_entry) == nullptr) goto failed;
    domain->counted = true;
    atomic_fetch_add_explicit(&g_domain_wire_bytes, domain->wire_bytes, memory_order_relaxed);
    atomic_fetch_add_explicit(&g_live_domains, 1, memory_order_relaxed);
    return domain;
failed:
    mal_worker_domain_release(domain);
    return nullptr;
}

MalWorkerDomain *mal_worker_domain_new(
    const MalWorkerEntry *entries, usize count, const char *pool_entry) {
    if ((count != 0 && entries == nullptr) || count > SIZE_MAX / sizeof(MalWorkerEntry)) return nullptr;
    MalWorkerEntry *copies = calloc(count == 0 ? 1 : count, sizeof(MalWorkerEntry));
    if (copies == nullptr) return nullptr;
    for (usize index = 0; index < count; index++) {
        const MalWorkerEntry *source = &entries[index];
        if (source->href == nullptr) goto failed;
        copies[index] = *source;
        copies[index].wire = nullptr;
        copies[index].href = strdup(source->href);
        if (copies[index].href == nullptr) goto failed;
        if (source->wire != nullptr) {
            byte *wire = malloc(source->wire_size);
            if (wire == nullptr) goto failed;
            memcpy(wire, source->wire, source->wire_size);
            copies[index].wire = wire;
        }
    }
    char *pool = pool_entry == nullptr ? nullptr : strdup(pool_entry);
    if (pool_entry != nullptr && pool == nullptr) goto failed;
    return mal_worker_domain_adopt(copies, count, pool);
failed:
    for (usize index = 0; index < count; index++) {
        free((void *) copies[index].href);
        free((void *) copies[index].wire);
    }
    free(copies);
    return nullptr;
}

void mal_workers_register_entries(const MalWorkerEntry *entries, usize count) {
    MalWorkerDomain *domain = mal_worker_domain_new(entries, count, nullptr);
    pthread_mutex_lock(&g_startup_domain_mutex);
    if (domain == nullptr || g_startup_domain_sealed) abort();
    MalWorkerDomain *previous = g_startup_domain;
    g_startup_domain = domain;
    pthread_mutex_unlock(&g_startup_domain_mutex);
    mal_worker_domain_release(previous);
}

u32 mal_workers_live_count(void) {
    return atomic_load_explicit(&g_live_workers, memory_order_acquire);
}

void mal_workers_set_pool_entry(const char *href) {
    pthread_mutex_lock(&g_startup_domain_mutex);
    MalWorkerDomain *previous = g_startup_domain;
    MalWorkerDomain *domain = mal_worker_domain_new(
        previous != nullptr ? previous->entries : nullptr, previous != nullptr ? previous->count : 0, href);
    if (domain == nullptr || g_startup_domain_sealed) abort();
    g_startup_domain = domain;
    pthread_mutex_unlock(&g_startup_domain_mutex);
    mal_worker_domain_release(previous);
}

static MalWorkerDomain *startup_domain_acquire(void) {
    pthread_mutex_lock(&g_startup_domain_mutex);
    g_startup_domain_sealed = true;
    MalWorkerDomain *domain = g_startup_domain;
    mal_worker_domain_retain(domain);
    pthread_mutex_unlock(&g_startup_domain_mutex);
    return domain;
}

// CPUs this process may use (affinity and cgroup quota), clamped so 4x cannot wrap.
static u32 workers_parallelism(void) {
    usize cpus = mal_gc_process_cpu_capacity();
    return cpus == 0 ? 1 : cpus > 4096 ? 4096 : (u32) cpus;
}

// Process cap on JavaScript threads; each has its own heap and stack.
static u32 workers_max(void) {
    u32 cap = workers_parallelism() * 4;
    return cap < 16 ? 16 : cap > 256 ? 256 : cap;
}

typedef struct ApplicationWire {
    _Atomic(u32) refs;
    bool node_personality;
    bool node_error_hooks;
    _Atomic(MalLoadedRuntimeImage *) first_load;
    MalHostInstaller personality;
    u32 engine_policy;
    struct stat stamp;
    byte digest[64];
    byte bytes[];
} ApplicationWire;

typedef struct ApplicationWires {
    _Atomic(u32) refs;
    u32 count;
    bool node_error_hooks;
    usize lookup_capacity;
    ApplicationWire **lookup;
    ApplicationWire **ordered;
} ApplicationWires;

typedef struct ApplicationImage {
    _Atomic(u32) refs;
    MalWorkerEntry entry;
    ApplicationWires *wires;
    char *entry_path;
    MalWorkerDomain *domain;
} ApplicationImage;

typedef struct ApplicationLaunch {
    _Atomic(u32) refs;
    ApplicationImage *image;
    char **argv;
    i32 argc;
    bool exit_on_result;
    bool retain_listeners;
} ApplicationLaunch;

static void application_wires_release(ApplicationWires *wires) {
    if (wires == nullptr || atomic_fetch_sub_explicit(&wires->refs, 1, memory_order_acq_rel) != 1) return;
    for (usize index = 0; index < wires->lookup_capacity; index++) {
        ApplicationWire *wire = wires->lookup[index];
        if (wire != nullptr && atomic_fetch_sub_explicit(&wire->refs, 1, memory_order_acq_rel) == 1) {
            mal_loaded_runtime_image_free(atomic_load_explicit(&wire->first_load, memory_order_relaxed));
            free(wire);
        }
    }
    free(wires->lookup);
    free(wires->ordered);
    free(wires);
}

static MalLoadedRuntimeImage *application_wire_decode(
    ApplicationWire *wire, const char **error, const MalWorkerEntry *entry) {
    // The initial decode validates the wire. Splicing needs exclusive ownership
    // of that arena, so only one launch can use it.
    MalLoadedRuntimeImage *loaded = atomic_exchange_explicit(&wire->first_load, nullptr, memory_order_acq_rel);
    if (loaded != nullptr) return loaded;
    return entry->load_wire(
        (const u8 *) wire->bytes, (usize) wire->stamp.st_size, error, entry->resolve_installer);
}

#if MAL_DEVELOPMENT_API
static pthread_mutex_t g_application_wires_mutex = PTHREAD_MUTEX_INITIALIZER;
static ApplicationWires *g_application_wires;
static MalVm *g_application_wires_owner;

// Keep the last successful generation between launches. Open handles and running
// isolates retain their own snapshots independently of this cache.
static void application_wires_publish(MalVm *owner, ApplicationWires *wires) {
    ApplicationWires *previous = nullptr;
    pthread_mutex_lock(&g_application_wires_mutex);
    if (wires != nullptr || owner == g_application_wires_owner) {
        previous = g_application_wires;
        g_application_wires = wires;
        g_application_wires_owner = wires != nullptr ? owner : nullptr;
        if (wires != nullptr) atomic_fetch_add_explicit(&wires->refs, 1, memory_order_relaxed);
    }
    pthread_mutex_unlock(&g_application_wires_mutex);
    application_wires_release(previous);
}
#endif

static void application_image_release(ApplicationImage *image) {
    if (image == nullptr || atomic_fetch_sub_explicit(&image->refs, 1, memory_order_acq_rel) != 1) return;
    application_wires_release(image->wires);
    free(image->entry_path);
    mal_worker_domain_release(image->domain);
    free(image);
}

static void application_launch_release(ApplicationLaunch *launch) {
    if (launch == nullptr || atomic_fetch_sub_explicit(&launch->refs, 1, memory_order_acq_rel) != 1) return;
    for (i32 index = 0; index < launch->argc; index++) free(launch->argv[index]);
    free(launch->argv);
    application_image_release(launch->image);
    free(launch);
}

struct WorkerThread {
    _Atomic(u32) refcount;
    u32 id;
    const MalWorkerEntry *entry;
    MalWorkerDomain *domain;
    ApplicationLaunch *application;
    MalSerializedValue *result;
    // Inherited by the whole application tree, so a worker's server survives too.
    bool retain_listeners;
    bool application_ready;
    bool application_ready_pending;
    char *name;
    // The parent used node:worker_threads rather than maligator:workers.
    bool node;
    // Child-side endpoint handle (the worker's parentPort); moved into the thread.
    Endpoint *child_endpoint;
    MalSerializedValue *data;
    // Process quota bytes `data` holds; zero when the startup message is uncharged.
    u64 data_bytes;
    // `data` is [workerData, environmentData] for a Node worker with inherited environment data.
    bool data_has_environment;
    usize max_heap_bytes;
    MalSharedWaitInterrupt *interrupt;
    pthread_t thread;
    pthread_mutex_t mutex;
    pthread_cond_t start_cond;
    bool start_released;
    bool start_cancelled;
    _Atomic(bool) terminate_requested;
    // The worker isolate's thread-local termination/poll flags while its thread runs
    // (guarded by mutex); terminate() sets them so loops stop at their next poll.
    MalGcTerminationTarget *termination;
    MalGcPollTarget *poll;
    // Worker reactor while its loop can be woken; cleared before it is freed.
    MalReactor *reactor;
    // Parent mailbox; the thread holds one reference until its final post.
    Owner *parent;
    // Event bits posted to the parent (guarded by parent->mutex).
    bool online_pending;
    bool ready_pending;
    bool exit_pending;
    bool event_queued;
    WorkerThread *event_next;
    // Written by the worker thread before its exit post.
    int exit_code;
    WorkerReason reason;
    bool heap_limit_exceeded;
    // `error` is [the error, its other own properties].
    bool error_has_properties;
    MalSerializedValue *error;
};

static void worker_data_release(WorkerThread *thread) {
    if (thread->data != nullptr) mal_serialized_value_release(thread->data);
    thread->data = nullptr;
    if (thread->data_bytes != 0) {
        process_release_bytes(thread->data_bytes);
        process_release_message();
        thread->data_bytes = 0;
    }
}

static void worker_thread_release(WorkerThread *thread) {
    if (atomic_fetch_sub_explicit(&thread->refcount, 1, memory_order_acq_rel) != 1) return;
    worker_data_release(thread);
    if (thread->error != nullptr) mal_serialized_value_release(thread->error);
    if (thread->interrupt != nullptr) mal_shared_wait_interrupt_free(thread->interrupt);
    pthread_mutex_destroy(&thread->mutex);
    pthread_cond_destroy(&thread->start_cond);
    free(thread->name);
    mal_worker_domain_release(thread->domain);
    application_launch_release(thread->application);
    if (thread->result != nullptr) mal_serialized_value_release(thread->result);
    free(thread);
}

// Producer side: worker thread -> parent mailbox.
typedef enum ThreadEvent { THREAD_ONLINE, THREAD_READY, THREAD_APPLICATION_READY, THREAD_EXIT } ThreadEvent;

static void worker_post_event(WorkerThread *thread, ThreadEvent event) {
    Owner *owner = thread->parent;
    short_lock(&owner->mutex);
    if (owner->reactor != nullptr) {
        if (event == THREAD_EXIT) thread->exit_pending = true;
        else if (event == THREAD_READY) thread->ready_pending = true;
        else if (event == THREAD_APPLICATION_READY) thread->application_ready_pending = true;
        else thread->online_pending = true;
        if (!thread->event_queued) {
            thread->event_queued = true;
            atomic_fetch_add_explicit(&thread->refcount, 1, memory_order_relaxed);
            thread->event_next = owner->events_head;
            owner->events_head = thread;
        }
        atomic_store_explicit(&owner->has_work, true, memory_order_seq_cst);
        mal_reactor_wake(owner->reactor);
    }
    pthread_mutex_unlock(&owner->mutex);
}

static void worker_request_terminate(WorkerThread *thread) {
    atomic_store_explicit(&thread->terminate_requested, true, memory_order_release);
    mal_shared_wait_interrupt_signal(thread->interrupt);
    pthread_mutex_lock(&thread->mutex);
    mal_gc_request_termination(thread->termination, thread->poll);
    if (thread->reactor != nullptr) mal_reactor_wake(thread->reactor);
    if (!thread->start_released) {
        thread->start_cancelled = true;
        thread->start_released = true;
        pthread_cond_signal(&thread->start_cond);
    }
    pthread_mutex_unlock(&thread->mutex);
}

// Per-isolate JavaScript state, touched only on this isolate's mutator. Worker and
// fixed values are roots; a port record's values are traced through its wrapper.

typedef enum EventKind { EVENT_MESSAGE, EVENT_MESSAGEERROR, EVENT_CLOSE, EVENT_ONLINE, EVENT_ERROR, EVENT_EXIT, EVENT_OTHER } EventKind;

typedef struct Listener {
    MalValue type;
    MalValue callback;
    bool once;
} Listener;

typedef struct Listeners {
    Listener *items;
    u32 count;
    u32 cap;
} Listeners;

typedef struct BroadcastMember BroadcastMember;

typedef struct PortRecord {
    struct PortRecord *next;
    MalValue wrapper;
    MalValue onmessage;
    MalValue onmessageerror;
    // Node Worker whose emitter receives this port's events (internal port).
    MalValue forward;
    // BroadcastChannel name; undefined for MessagePorts.
    MalValue name;
    c16 *broadcast_name;
    usize broadcast_name_length;
    u64 broadcast_name_hash;
    BroadcastMember *broadcast_member;
    Endpoint *endpoint; // null once closed or transferred away
    PostingPolicy posting_policy;
    Listeners listeners;
    // The isolate's port list plus each pending transfer descriptor (mutator-local).
    u32 refs;
    bool closing;
    bool started;
    bool referenced;
    bool holds_work;
    bool closed_emitted;
    // A BroadcastChannel receiver: never transferable and never dispatches 'close'.
    bool broadcast;
    // Internal port of a transferred stream: messages go to the stream transfer ops,
    // never to JS, and the wrapper is never exposed.
    bool stream;
    // The piping side stays a GC root while entangled: only the peer isolate still
    // reaches the pipe, and collecting it would stall the peer's stream.
    bool stream_pipe;
    // A Node-policy channel closed and its last messages went to the inbox: the drain
    // emits 'close' once the inbox is empty.
    bool close_observed;
    // On the isolate's delivery list, which holds one `refs` reference.
    bool inbox_listed;
    struct PortRecord *inbox_next;
    // Node-policy messages taken from the endpoint's shared queue in one lock round
    // trip and not yet delivered, all older than the shared queue. Only this isolate's
    // mutator touches them; port_return_inbox gives them back before the endpoint leaves.
    Message *inbox_head;
    Message *inbox_tail;
    u32 inbox_count;
    u64 inbox_bytes;
    MalValue stream_slots[MAL_STREAM_PORT_SLOT_COUNT];
} PortRecord;

typedef struct WorkerRecord WorkerRecord;

// Worker EventEmitter state, owned by the wrapper so listeners outlive the join (Node).
typedef struct WorkerEmitter {
    Listeners listeners;
    WorkerRecord *record; // null once joined or torn down
} WorkerEmitter;

struct WorkerRecord {
    struct WorkerRecord *next;
    MalValue wrapper;
    MalValue port;
    MalValue ready;
    MalValue closed;
    MalValue application_ready;
    bool application_ready_settled;
    MalValue terminations;
    WorkerThread *thread;
    WorkerEmitter *emitter;
    bool node;
    bool referenced;
    bool holds_work;
    bool joined;
    bool online;
    bool ready_settled;
};

typedef struct UrlRecord {
    struct UrlRecord *next;
    MalValue weak_descriptor;
    const MalWorkerEntry *entry;
    MalWorkerDomain *domain;
} UrlRecord;

typedef struct ApplicationHandle {
    struct ApplicationHandle *next;
    MalValue weak;
    ApplicationImage *image;
} ApplicationHandle;

typedef struct StreamTransfer StreamTransfer;

typedef struct Isolate {
    MalVm *vm;
    Owner *owner;
    MalWorkerDomain *domain;
    PortRecord *ports;
    WorkerRecord *workers;
    UrlRecord *urls;
    ApplicationHandle *applications;
    MalValue port_prototype;
    MalValue node_port_prototype;
    MalValue worker_prototype;
    MalValue node_worker_prototype;
    MalValue port_constructor;
    MalValue channel_constructor;
    MalValue node_port_constructor;
    MalValue node_channel_constructor;
    MalValue broadcast_prototype;
    MalValue broadcast_constructor;
    MalValue worker_constructor;
    MalValue node_worker_constructor;
    MalValue receive_function;
    MalValue capabilities_function;
    MalValue create_url_function;
    MalValue parent_port;
    MalValue worker_data;
    // Private marks set by Node markAsUncloneable / markAsUntransferable; created on first use.
    MalValue uncloneable;
    MalValue untransferable;
    // Node setEnvironmentData Map; undefined until first use or inherited from the parent.
    MalValue environment_data;
    bool worker_data_ready;
    // Set on a worker isolate.
    WorkerThread *self;
    Endpoint *sending; // endpoint whose postMessage is serializing
    // Streams encoded for transfer by a serialization that has not committed yet.
    StreamTransfer *stream_pending;
    // Ports whose inbox holds messages (or a 'close' after them), served round-robin.
    PortRecord *inbox_head;
    PortRecord *inbox_tail;
    // Inbox deliveries since the drain last looked at the owner mailbox.
    u32 inbox_turns;
    CompactBlock *compact_block;
    u32 compact_block_offset;
    u32 compact_block_posts;
} Isolate;

static MAL_ISOLATE_LOCAL Isolate *g_isolate;

static void listeners_mark(const Listeners *listeners) {
    for (u32 i = 0; i < listeners->count; i++) {
        mal_gc_mark_value(listeners->items[i].type);
        mal_gc_mark_value(listeners->items[i].callback);
    }
}

// The loop owns a started port while it is referenced (Node handle semantics) or
// still has a delivery or 'close' to dispatch. An unreferenced idle port lives only
// while JS reaches it; collecting it closes the channel.
static bool port_pinned(const PortRecord *port) {
    if (port->endpoint == nullptr || !port->started) return false;
    if (port->referenced || port->closing || port->stream_pipe || port->inbox_head != nullptr) return true;
    Channel *channel = port->endpoint->channel;
    short_lock(&channel->mutex);
    endpoint_collect_locked(port->endpoint);
    bool pending = port->endpoint->count > 0 || port->endpoint->close_pending;
    pthread_mutex_unlock(&channel->mutex);
    return pending;
}

static void workers_mark_stream_pending(const Isolate *iso);

static void workers_scan_roots(MalVm *vm, void *data) {
    (void) vm;
    (void) data;
    Isolate *iso = g_isolate;
    if (iso == nullptr) return;
    MalValue fixed[] = {
        iso->port_prototype, iso->node_port_prototype, iso->worker_prototype, iso->node_worker_prototype,
        iso->port_constructor, iso->channel_constructor, iso->worker_constructor,
        iso->node_port_constructor, iso->node_channel_constructor,
        iso->broadcast_prototype, iso->broadcast_constructor, iso->node_worker_constructor, iso->receive_function, iso->capabilities_function,
        iso->create_url_function, iso->parent_port, iso->worker_data, iso->uncloneable,
        iso->untransferable, iso->environment_data,
    };
    for (usize i = 0; i < countof(fixed); i++) mal_gc_mark_value(fixed[i]);
    for (PortRecord *port = iso->ports; port != nullptr; port = port->next) {
        if (port_pinned(port)) mal_gc_mark_value(port->wrapper);
    }
    workers_mark_stream_pending(iso);
    for (WorkerRecord *worker = iso->workers; worker != nullptr; worker = worker->next) {
        mal_gc_mark_value(worker->wrapper);
        mal_gc_mark_value(worker->port);
        mal_gc_mark_value(worker->ready);
        mal_gc_mark_value(worker->closed);
        mal_gc_mark_value(worker->application_ready);
        mal_gc_mark_value(worker->terminations);
    }
    for (UrlRecord *url = iso->urls; url != nullptr; url = url->next) {
        mal_gc_mark_value(url->weak_descriptor);
    }
    for (ApplicationHandle *handle = iso->applications; handle != nullptr; handle = handle->next) {
        mal_gc_mark_value(handle->weak);
    }
}

static MalValue str_value(MalVm *vm, const char *text) {
    return mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) text, strlen(text)));
}

static MalKey name_key(MalVm *vm, const char *name) {
    return mal_intrinsic_string_key(vm, (const byte *) name);
}

static bool get_named(MalVm *vm, MalValue object, const char *name, MalValue *out) {
    *out = mal_value_new_undefined();
    if (!mal_value_is_object(object)) return true;
    return mal_vm_get_property(vm, object, name_key(vm, name), out);
}

static char *value_to_cstring(MalValue value) {
    if (!mal_value_is_string(value)) return nullptr;
    usize length = 0;
    byte *bytes = mal_string_to_utf8(mal_value_to_string(value), &length);
    if (bytes == nullptr) return nullptr;
    char *text = malloc(length + 1);
    if (text != nullptr) {
        memcpy(text, bytes, length);
        text[length] = '\0';
    }
    free(bytes);
    return text;
}

static void throw_type(MalVm *vm, const char *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
}

static bool thrown(MalVm *vm) {
    return vm->completion.kind == MAL_COMPLETION_THROW;
}

static void port_trace(void *native) {
    PortRecord *port = native;
    mal_gc_mark_value(port->onmessage);
    mal_gc_mark_value(port->onmessageerror);
    mal_gc_mark_value(port->forward);
    mal_gc_mark_value(port->name);
    for (u32 i = 0; i < MAL_STREAM_PORT_SLOT_COUNT; i++) mal_gc_mark_value(port->stream_slots[i]);
    listeners_mark(&port->listeners);
}

static void port_record_release(PortRecord *port);
static void broadcast_leave(BroadcastMember *member);

// Give the undelivered inbox back to the front of the shared queue before the endpoint
// leaves this isolate, so a transferred port carries its messages in order and the
// channel's teardown frees them exactly once. A listed record stays on the delivery list
// until the drain reaches it and drops the list's reference.
static void port_return_inbox(PortRecord *port) {
    Message *head = port->inbox_head;
    if (head == nullptr) return;
    Endpoint *endpoint = port->endpoint;
    Channel *channel = endpoint->channel;
    short_lock(&channel->mutex);
    endpoint_collect_locked(endpoint);
    port->inbox_tail->next = endpoint->head;
    if (endpoint->head == nullptr) endpoint->tail = port->inbox_tail;
    endpoint->head = head;
    endpoint->count += port->inbox_count;
    endpoint->bytes += port->inbox_bytes;
    pthread_mutex_unlock(&channel->mutex);
    port->inbox_head = port->inbox_tail = nullptr;
    port->inbox_count = 0;
    port->inbox_bytes = 0;
}

static Message *port_inbox_pop(PortRecord *port) {
    Message *message = port->inbox_head;
    if (message == nullptr) return nullptr;
    port->inbox_head = message->next;
    if (port->inbox_head == nullptr) port->inbox_tail = nullptr;
    port->inbox_count--;
    port->inbox_bytes -= message->bytes;
    endpoint_retire_post(port->endpoint, message);
    return message;
}

// Owner sweep or teardown, never JS. An unreachable port is unpinned, so it holds no
// loop work; dropping it closes the channel and the peer observes 'close'.
static void port_finalize(void *native) {
    PortRecord *port = native;
    port->wrapper = mal_value_new_undefined();
    if (port->endpoint != nullptr) {
        port_return_inbox(port);
        Endpoint *endpoint = port->endpoint;
        port->endpoint = nullptr;
        if (port->broadcast) broadcast_leave(port->broadcast_member);
        endpoint_bind(endpoint, nullptr);
        channel_close(endpoint->channel);
        channel_release(endpoint->channel);
    }
    Isolate *iso = g_isolate;
    if (iso != nullptr) {
        for (PortRecord **link = &iso->ports; *link != nullptr; link = &(*link)->next) {
            if (*link == port) {
                *link = port->next;
                port_record_release(port);
                break;
            }
        }
    }
}

static const MalEventTargetNativeOps g_port_ops = {.trace = port_trace, .finalize = port_finalize, .message_port = true};
static const MalEventTargetNativeOps g_broadcast_ops = {.trace = port_trace, .finalize = port_finalize};

static PortRecord *receiver_record(MalValue value) {
    if (!mal_value_is_heap_type(value, MAL_HEAP_EVENT_TARGET_OBJECT)) return nullptr;
    MalEventTargetObject *object = (MalEventTargetObject *) mal_value_to_object(value);
    return object->native_ops == &g_port_ops || object->native_ops == &g_broadcast_ops ? object->native : nullptr;
}

static PortRecord *port_record(MalValue value) {
    PortRecord *port = receiver_record(value);
    return port != nullptr && !port->broadcast ? port : nullptr;
}

static PortRecord *broadcast_record(MalValue value) {
    PortRecord *port = receiver_record(value);
    return port != nullptr && port->broadcast ? port : nullptr;
}

// Detach a record from its live wrapper at isolate teardown; the wrapper stays an
// inert object whose methods reject it as a MessagePort.
static void port_detach_wrapper(PortRecord *port) {
    if (!mal_value_is_object(port->wrapper)) return;
    MalEventTargetObject *object = (MalEventTargetObject *) mal_value_to_object(port->wrapper);
    object->native = nullptr;
    object->native_ops = nullptr;
    port->wrapper = mal_value_new_undefined();
}

// Store a traced edge of a port wrapper (SATB for the old value, card for the new).
static void port_edge_store(PortRecord *port, MalValue *slot, MalValue value) {
    mal_gc_write_barrier(*slot);
    *slot = value;
    if (mal_value_is_object(port->wrapper)) mal_gc_card(&mal_value_to_object(port->wrapper)->header, value);
}

static void worker_emitter_trace(void *native) {
    WorkerEmitter *emitter = native;
    listeners_mark(&emitter->listeners);
}

static void worker_emitter_finalize(void *native) {
    WorkerEmitter *emitter = native;
    free(emitter->listeners.items);
    free(emitter);
}

static const MalEventTargetNativeOps g_worker_ops = {
    .trace = worker_emitter_trace, .finalize = worker_emitter_finalize};

static WorkerEmitter *worker_emitter(MalValue value) {
    if (!mal_value_is_heap_type(value, MAL_HEAP_EVENT_TARGET_OBJECT)) return nullptr;
    MalEventTargetObject *object = (MalEventTargetObject *) mal_value_to_object(value);
    return object->native_ops == &g_worker_ops ? object->native : nullptr;
}

static WorkerRecord *worker_record(MalValue value) {
    WorkerEmitter *emitter = worker_emitter(value);
    return emitter != nullptr ? emitter->record : nullptr;
}

// The wrapper keeps the emitter; only the live-worker state goes.
static void worker_record_free(WorkerRecord *worker) {
    if (worker->emitter != nullptr) worker->emitter->record = nullptr;
    free(worker);
}

static UrlRecord *url_record(MalValue value) {
    if (g_isolate == nullptr || !mal_value_is_object(value)) return nullptr;
    for (UrlRecord *url = g_isolate->urls; url != nullptr; url = url->next) {
        if (mal_value_to_weak_ref_object(url->weak_descriptor)->target == value) return url;
    }
    return nullptr;
}

static void urls_prune(Isolate *iso) {
    for (ApplicationHandle **link = &iso->applications; *link != nullptr;) {
        ApplicationHandle *handle = *link;
        if (!mal_value_is_undefined(mal_value_to_weak_ref_object(handle->weak)->target)) {
            link = &handle->next;
            continue;
        }
        *link = handle->next;
        application_image_release(handle->image);
        free(handle);
    }
    for (UrlRecord **link = &iso->urls; *link != nullptr;) {
        UrlRecord *url = *link;
        if (!mal_value_is_undefined(mal_value_to_weak_ref_object(url->weak_descriptor)->target)) {
            link = &url->next;
            continue;
        }
        *link = url->next;
        mal_worker_domain_release(url->domain);
        free(url);
    }
}

static MalReactor *isolate_reactor(MalVm *vm) {
    return &mal_host(vm)->reactor;
}

// A started, referenced, open port keeps the owning loop alive (Node semantics).
static void port_update_work(MalVm *vm, PortRecord *port) {
    bool want = port->endpoint != nullptr && port->started && port->referenced;
    if (want == port->holds_work) return;
    port->holds_work = want;
    if (want) mal_reactor_retain_work(isolate_reactor(vm));
    else mal_reactor_release_work(isolate_reactor(vm));
}

static void worker_update_work(MalVm *vm, WorkerRecord *worker) {
    bool want = !worker->joined && worker->referenced;
    if (want == worker->holds_work) return;
    worker->holds_work = want;
    if (want) mal_reactor_retain_work(isolate_reactor(vm));
    else mal_reactor_release_work(isolate_reactor(vm));
}

typedef struct UrlDescriptor {
    const MalWorkerEntry *entry;
    MalWorkerDomain *domain;
} UrlDescriptor;

// A transferred MessagePort. While PENDING it retains the sender record and a
// channel reference of its own, so a getter that closes or transfers the port
// cannot free the endpoint; commit moves the endpoint out of the record. PORT owns
// the endpoint until a receiver adopts it. STALE lost its endpoint to a commit
// that skipped validation and is never delivered.
typedef struct PortTransfer {
    Endpoint *endpoint;
    PortRecord *record;
    // Receiver record created by decode, until transferred_ports collects it.
    PortRecord *adopted;
} PortTransfer;

static MalValue url_descriptor_for(MalVm *vm, MalWorkerDomain *domain, const MalWorkerEntry *entry);
static MalValue port_wrapper_new(MalVm *vm, Endpoint *endpoint);
static void port_record_release(PortRecord *port);
static MalValue stream_port_new(MalVm *vm, Endpoint *endpoint, bool pipe);

static const MalStreamTransferOps *_Atomic g_stream_transfer;

void mal_workers_register_stream_transfer(const MalStreamTransferOps *ops) {
    atomic_store_explicit(&g_stream_transfer, ops, memory_order_release);
}

static const MalStreamTransferOps *stream_transfer_ops(void) {
    return atomic_load_explicit(&g_stream_transfer, memory_order_acquire);
}

// A transferred ReadableStream, WritableStream or TransformStream: one fresh channel
// per side. While PENDING the sender stream sits in the isolate's pending list and
// the descriptor owns both endpoints of every channel. Commit hands side[0] to the
// sender's piping port; STREAM then owns side[1] until the receiver adopts it.
struct StreamTransfer {
    StreamTransfer *next;
    MalValue stream;
    MalStreamTransferKind kind;
    Channel *channels[2];
};

static u32 stream_transfer_sides(const StreamTransfer *moving) {
    return moving->kind == MAL_STREAM_TRANSFER_TRANSFORM ? 2 : 1;
}

static void workers_mark_stream_pending(const Isolate *iso) {
    for (const StreamTransfer *moving = iso->stream_pending; moving != nullptr; moving = moving->next) {
        mal_gc_mark_value(moving->stream);
    }
}

static void stream_pending_unlink(StreamTransfer *moving) {
    for (StreamTransfer **link = &g_isolate->stream_pending; *link != nullptr; link = &(*link)->next) {
        if (*link == moving) {
            *link = moving->next;
            break;
        }
    }
    moving->next = nullptr;
    moving->stream = mal_value_new_undefined();
}

static void throw_data_clone_error(MalVm *vm, const char *message) {
    mal_dom_exception_throw(vm, (const byte *) message, (const byte *) "DataCloneError");
}

// Streams move only by transfer; the transfer steps refuse a locked stream.
static bool stream_encode(MalVm *vm, const MalStreamTransferOps *streams, MalStreamTransferKind kind,
    MalValue value, bool transfer, MalSerializeHostDescriptor *out) {
    if (!transfer) {
        throw_data_clone_error(vm, "Object that needs transfer was found in message but not listed in transferList");
        return false;
    }
    const char *refusal = streams->refusal(value);
    if (refusal != nullptr) {
        throw_data_clone_error(vm, refusal);
        return false;
    }
    // structuredClone may transfer a stream before anything installed workers.
    if (g_isolate == nullptr && !mal_workers_install(vm)) return false;
    // The transfer steps of a TransformStream lock its own readable and writable, so
    // the later of the two fails as Node's transfer list check does, before anything
    // commits. The scan also sees an enclosing serialization that a getter
    // interrupted; the spec would fail that outer one instead.
    for (const StreamTransfer *other = g_isolate->stream_pending; other != nullptr; other = other->next) {
        if (streams->shares(other->stream, value)) {
            throw_data_clone_error(vm, "Cannot transfer a TransformStream together with its readable or writable");
            return false;
        }
    }
    StreamTransfer *moving = calloc(1, sizeof(StreamTransfer));
    if (moving == nullptr) return false;
    moving->kind = kind;
    for (u32 i = 0; i < stream_transfer_sides(moving); i++) {
        moving->channels[i] = channel_new(WORKERS_NODE_MAX_MESSAGES, WORKERS_NODE_MAX_BYTES,
            WORKERS_NODE_MAX_BYTES, POST_NODE);
        if (moving->channels[i] == nullptr) {
            for (u32 j = 0; j < i; j++) {
                channel_release(moving->channels[j]);
                channel_release(moving->channels[j]);
            }
            free(moving);
            return false;
        }
    }
    moving->stream = value;
    moving->next = g_isolate->stream_pending;
    g_isolate->stream_pending = moving;
    out->kind = DESCRIPTOR_STREAM_PENDING;
    out->resource = moving;
    return true;
}

// Sender mutator, inside mal_serialize_commit. The ports and pipe are built from
// native and stream-internal algorithms only, so no user code runs between
// validation and the end of the commit.
static void stream_commit(MalVm *vm, MalSerializeHostDescriptor *descriptor) {
    StreamTransfer *moving = descriptor->resource;
    MalValue roots[3] = {moving->stream, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    stream_pending_unlink(moving);
    descriptor->kind = DESCRIPTOR_STREAM;
    bool ok = true;
    for (u32 i = 0; i < stream_transfer_sides(moving); i++) {
        roots[1 + i] = stream_port_new(vm, &moving->channels[i]->side[0], true);
        ok = ok && !thrown(vm);
    }
    if (ok) stream_transfer_ops()->commit(vm, moving->kind, roots[0], &roots[1]);
    if (thrown(vm)) {
        // Allocation failure: commit cannot fail, so the receiver gets a stream whose
        // peer is gone.
        vm->completion.kind = MAL_COMPLETION_NORMAL;
        for (u32 i = 0; i < stream_transfer_sides(moving); i++) channel_close(moving->channels[i]);
    }
    mal_gc_unroot(&root);
}

static bool stream_decode(MalVm *vm, MalSerializeHostDescriptor *descriptor, MalValue *out) {
    StreamTransfer *moving = descriptor->resource;
    if (moving->channels[0] == nullptr) {
        throw_type(vm, "transferred stream was already received");
        return false;
    }
    if (g_isolate == nullptr && !mal_workers_install(vm)) {
        throw_type(vm, "transferred stream requires a host");
        return false;
    }
    MalValue ports[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, ports, countof(ports));
    bool ok = true;
    for (u32 i = 0; ok && i < stream_transfer_sides(moving); i++) {
        ports[i] = stream_port_new(vm, &moving->channels[i]->side[1], false);
        ok = !thrown(vm);
        // The port wrapper adopted the descriptor's channel reference.
        if (ok) moving->channels[i] = nullptr;
    }
    ok = ok && stream_transfer_ops()->receive(vm, moving->kind, ports, out);
    mal_gc_unroot(&root);
    return ok;
}

// PENDING runs on the sender mutator and frees channels nobody else saw; STREAM may
// run on any thread and closes the receiver ends it still owns.
static void stream_release(MalSerializeHostDescriptor *descriptor) {
    StreamTransfer *moving = descriptor->resource;
    bool pending = descriptor->kind == DESCRIPTOR_STREAM_PENDING;
    if (pending) stream_pending_unlink(moving);
    for (u32 i = 0; i < stream_transfer_sides(moving); i++) {
        Channel *channel = moving->channels[i];
        if (channel == nullptr) continue;
        if (pending) {
            channel_release(channel);
        } else {
            channel_close(channel);
        }
        channel_release(channel);
    }
    free(moving);
}

// close() and a committed transfer both end a port's transferability.
static bool port_transferable(const PortRecord *port) {
    return port->endpoint != nullptr && !port->closing;
}

static bool hooks_encode(void *data, MalVm *vm, MalValue value, bool transfer,
    MalSerializeHostDescriptor *out) {
    (void) data;
    const MalStreamTransferOps *streams = stream_transfer_ops();
    MalStreamTransferKind kind = streams != nullptr ? streams->kind(value) : MAL_STREAM_TRANSFER_NONE;
    if (kind != MAL_STREAM_TRANSFER_NONE) return stream_encode(vm, streams, kind, value, transfer, out);
    PortRecord *port = port_record(value);
    if (port != nullptr) {
        // Ports clone only by transfer, and never into their own channel.
        if (!transfer || !port_transferable(port)) return false;
        Isolate *iso = g_isolate;
        if (iso->sending != nullptr && port->endpoint->channel == iso->sending->channel) return false;
        PortTransfer *moving = malloc(sizeof(PortTransfer));
        if (moving == nullptr) return false;
        moving->endpoint = port->endpoint;
        moving->record = port;
        moving->adopted = nullptr;
        channel_retain(port->endpoint->channel);
        port->refs++;
        out->kind = DESCRIPTOR_PORT_PENDING;
        out->resource = moving;
        return true;
    }
    UrlRecord *url = url_record(value);
    if (url != nullptr && !transfer) {
        UrlDescriptor *descriptor = malloc(sizeof(UrlDescriptor));
        if (descriptor == nullptr) return false;
        descriptor->entry = url->entry;
        descriptor->domain = url->domain;
        mal_worker_domain_retain(descriptor->domain);
        out->kind = DESCRIPTOR_URL;
        out->resource = descriptor;
        return true;
    }
    return false;
}

// A getter may have closed or transferred a listed port after encode.
static bool hooks_validate(void *data, MalVm *vm, const MalSerializeHostDescriptor *descriptor) {
    (void) data;
    (void) vm;
    if (descriptor->kind == DESCRIPTOR_STREAM_PENDING) {
        const StreamTransfer *moving = descriptor->resource;
        return stream_transfer_ops()->refusal(moving->stream) == nullptr;
    }
    if (descriptor->kind != DESCRIPTOR_PORT_PENDING) return true;
    const PortTransfer *moving = descriptor->resource;
    return moving->record->endpoint == moving->endpoint && port_transferable(moving->record);
}

static bool hooks_reject(void *data, MalVm *vm, MalValue object) {
    (void) data;
    Isolate *iso = g_isolate;
    (void) vm;
    if (iso == nullptr || mal_value_is_undefined(iso->uncloneable) || !mal_value_is_object(object)) return false;
    MalValue mark;
    return mal_object_get_private(
        mal_value_to_object(object), mal_value_to_symbol(iso->uncloneable), &mark);
}

void mal_workers_mark_uncloneable(MalVm *vm, MalValue object) {
    Isolate *iso = g_isolate;
    if (iso == nullptr || !mal_value_is_object(object) || hooks_reject(nullptr, vm, object)) return;
    if (mal_value_is_undefined(iso->uncloneable)) {
        iso->uncloneable = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    }
    MalKey key = {.kind = MAL_KEY_SYMBOL, .value = iso->uncloneable};
    mal_object_add_private(mal_value_to_object(object), key, mal_value_new_boolean(true));
}

static bool hooks_untransferable(void *data, MalVm *vm, MalValue object) {
    (void) data;
    (void) vm;
    Isolate *iso = g_isolate;
    if (iso == nullptr || mal_value_is_undefined(iso->untransferable) || !mal_value_is_object(object)) return false;
    MalValue mark;
    return mal_object_get_private(mal_value_to_object(object), mal_value_to_symbol(iso->untransferable), &mark);
}

void mal_workers_mark_untransferable(MalVm *vm, MalValue object) {
    Isolate *iso = g_isolate;
    if (iso == nullptr || !mal_value_is_object(object) || hooks_untransferable(nullptr, vm, object)) return;
    if (mal_value_is_undefined(iso->untransferable)) {
        iso->untransferable = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    }
    MalKey key = {.kind = MAL_KEY_SYMBOL, .value = iso->untransferable};
    mal_object_add_private(mal_value_to_object(object), key, mal_value_new_boolean(true));
}

bool mal_workers_is_marked_untransferable(MalVm *vm, MalValue object) {
    return hooks_untransferable(nullptr, vm, object);
}

bool mal_workers_prepare_commit(MalVm *vm, MalSerializedValue *snapshot, const char **error) {
    return mal_serialized_value_validate(vm, snapshot, error);
}

// Infallible; the serializer passes no value, so the descriptor names the record.
static void hooks_commit(void *data, MalVm *vm, MalValue value, MalSerializeHostDescriptor *descriptor) {
    (void) data;
    (void) value;
    if (descriptor->kind == DESCRIPTOR_STREAM_PENDING) {
        stream_commit(vm, descriptor);
        return;
    }
    if (descriptor->kind != DESCRIPTOR_PORT_PENDING) return;
    PortTransfer *moving = descriptor->resource;
    PortRecord *port = moving->record;
    moving->record = nullptr;
    if (port->endpoint == moving->endpoint) {
        port_return_inbox(port);
        Endpoint *endpoint = port->endpoint;
        endpoint_bind(endpoint, nullptr);
        port->endpoint = nullptr;
        port_update_work(vm, port);
        channel_release(endpoint->channel); // the sender record's handle
        descriptor->kind = DESCRIPTOR_PORT;
    } else {
        descriptor->kind = DESCRIPTOR_PORT_STALE;
    }
    port_record_release(port);
}

static bool hooks_decode(void *data, MalVm *vm, MalSerializeHostDescriptor *descriptor, MalValue *out) {
    (void) data;
    if (descriptor->kind == DESCRIPTOR_PORT) {
        PortTransfer *moving = descriptor->resource;
        if (moving->endpoint == nullptr) {
            throw_type(vm, "transferred MessagePort was already received");
            return false;
        }
        MalValue wrapper = port_wrapper_new(vm, moving->endpoint);
        if (thrown(vm)) return false;
        // The wrapper adopted the descriptor's channel reference.
        moving->endpoint = nullptr;
        moving->adopted = port_record(wrapper);
        *out = wrapper;
        return true;
    }
    if (descriptor->kind == DESCRIPTOR_URL) {
        UrlDescriptor *url = descriptor->resource;
        *out = url_descriptor_for(vm, url->domain, url->entry);
        return !thrown(vm);
    }
    if (descriptor->kind == DESCRIPTOR_STREAM) return stream_decode(vm, descriptor, out);
    throw_type(vm, "MessagePort in message is no longer transferable");
    return false;
}

// PENDING descriptors exist only in uncommitted snapshots, which the sender
// mutator releases, so their record release stays mutator-local.
static void hooks_release(MalSerializeHostDescriptor *descriptor) {
    if (descriptor->resource == nullptr) return;
    if (descriptor->kind == DESCRIPTOR_STREAM_PENDING || descriptor->kind == DESCRIPTOR_STREAM) {
        stream_release(descriptor);
    } else if (descriptor->kind == DESCRIPTOR_URL) {
        UrlDescriptor *url = descriptor->resource;
        mal_worker_domain_release(url->domain);
        free(url);
    } else {
        PortTransfer *moving = descriptor->resource;
        if (moving->record != nullptr) port_record_release(moving->record);
        if (moving->endpoint != nullptr) {
            Channel *channel = moving->endpoint->channel;
            // A committed endpoint nobody adopted closes its channel.
            if (descriptor->kind == DESCRIPTOR_PORT) channel_close(channel);
            channel_release(channel);
        }
        free(moving);
    }
    descriptor->resource = nullptr;
}

static const MalSerializeHooks g_hooks = {
    .data = nullptr,
    .encode = hooks_encode,
    .commit = hooks_commit,
    .decode = hooks_decode,
    .release = hooks_release,
    .validate = hooks_validate,
    .reject = hooks_reject,
    .untransferable = hooks_untransferable,
};

// Without an installed isolate no port or worker URL exists yet, but a transferable
// stream may, and encoding one installs the isolate.
const MalSerializeHooks *mal_workers_get_serialize_hooks(MalVm *vm) {
    return g_isolate == nullptr || g_isolate->vm == vm ? &g_hooks : nullptr;
}

// event.ports: every transferred port in transfer-list order, right after
// mal_deserialize and before any JS. Ports the payload did not reference (a Node
// reply port) are adopted here instead of closing when the snapshot is released.
static bool transferred_port_descriptor(const MalSerializeHostDescriptor *descriptor) {
    return descriptor != nullptr && descriptor->kind == DESCRIPTOR_PORT && descriptor->resource != nullptr;
}

// Adopts the ports a message transferred and returns them as an array, or undefined
// when it moved none. Most messages move none, and only a delivery that builds a
// MessageEvent needs the empty array, which message_event_new then creates.
static MalValue transferred_ports(MalVm *vm, MalSerializedValue *snapshot) {
    u32 count = mal_serialized_value_transfer_count(snapshot);
    u32 port_count = 0;
    for (u32 i = 0; i < count; i++) {
        if (transferred_port_descriptor(mal_serialized_value_transferred_host(snapshot, i))) port_count++;
    }
    if (port_count == 0) return mal_value_new_undefined();
    MalValue inline_ports[4];
    MalValue *ports = port_count <= countof(inline_ports) ? inline_ports : malloc(port_count * sizeof(MalValue));
    if (ports == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    for (u32 i = 0; i < port_count; i++) ports[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, ports, (i32) port_count);
    u32 n = 0;
    bool ok = true;
    for (u32 i = 0; i < count && ok; i++) {
        // Decode mutates only the PortTransfer resource, never the descriptor.
        MalSerializeHostDescriptor *descriptor =
            (MalSerializeHostDescriptor *) mal_serialized_value_transferred_host(snapshot, i);
        if (!transferred_port_descriptor(descriptor)) continue;
        PortTransfer *moving = descriptor->resource;
        if (moving->endpoint != nullptr) {
            ok = hooks_decode(nullptr, vm, descriptor, &ports[n]);
            if (ok) n++;
        } else if (moving->adopted != nullptr) {
            ports[n++] = moving->adopted->wrapper;
        }
        moving->adopted = nullptr;
    }
    MalValue result = mal_value_new_undefined();
    if (ok) {
        result = mal_value_from_array_object(mal_array_object_new_from_values(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), ports, n));
    }
    mal_gc_unroot(&root);
    if (ports != inline_ports) free(ports);
    return result;
}

bool mal_workers_adopt_transferred(MalVm *vm, MalSerializedValue *snapshot) {
    if (mal_serialized_value_transfer_count(snapshot) == 0) return true;
    transferred_ports(vm, snapshot);
    return !thrown(vm);
}

static bool listener_type_is(MalValue type, const char *name) {
    return mal_value_is_string(type) && mal_string_equals_ascii(mal_value_to_string(type), name);
}

// `owner` is the wrapper whose tracer reports these listeners.
static bool listeners_add(Listeners *listeners, MalValue owner, MalValue type, MalValue callback, bool once,
    bool prepend) {
    if (listeners->count == listeners->cap) {
        u32 cap = listeners->cap == 0 ? 4 : listeners->cap * 2;
        Listener *items = realloc(listeners->items, cap * sizeof(Listener));
        if (items == nullptr) return false;
        listeners->items = items;
        listeners->cap = cap;
    }
    if (prepend) {
        memmove(&listeners->items[1], &listeners->items[0], listeners->count * sizeof(Listener));
        listeners->items[0] = (Listener) {type, callback, once};
    } else {
        listeners->items[listeners->count] = (Listener) {type, callback, once};
    }
    listeners->count++;
    if (mal_value_is_object(owner)) {
        mal_gc_card(&mal_value_to_object(owner)->header, type);
        mal_gc_card(&mal_value_to_object(owner)->header, callback);
    }
    return true;
}

static void listeners_remove_at(Listeners *listeners, u32 index) {
    mal_gc_write_barrier(listeners->items[index].type);
    mal_gc_write_barrier(listeners->items[index].callback);
    memmove(&listeners->items[index], &listeners->items[index + 1],
        (listeners->count - index - 1) * sizeof(Listener));
    listeners->count--;
}

static u32 listeners_count(const Listeners *listeners, const char *name) {
    u32 count = 0;
    for (u32 i = 0; i < listeners->count; i++) {
        if (listener_type_is(listeners->items[i].type, name)) count++;
    }
    return count;
}

// Emit to a snapshot of matching listeners so listener edits during emit do not
// skip or repeat entries. Returns false if a listener threw.
static bool listeners_emit(MalVm *vm, Listeners *listeners, MalValue receiver, const char *name,
    const MalValue *args, i32 argc) {
    u32 count = listeners_count(listeners, name);
    if (count == 0) return true;
    MalValue inline_callbacks[4];
    MalValue *callbacks = count <= countof(inline_callbacks) ? inline_callbacks : malloc(count * sizeof(MalValue));
    if (callbacks == nullptr) return true;
    u32 n = 0;
    u32 kept = 0;
    // Keep survivor order for later emissions and barrier each removed edge before reusing its slot.
    for (u32 i = 0; i < listeners->count; i++) {
        Listener *listener = &listeners->items[i];
        if (listener_type_is(listener->type, name)) {
            callbacks[n++] = listener->callback;
            if (listener->once) {
                mal_gc_write_barrier(listener->type);
                mal_gc_write_barrier(listener->callback);
                continue;
            }
        }
        if (kept != i) listeners->items[kept] = *listener;
        kept++;
    }
    listeners->count = kept;
    MalRootSpan root;
    mal_gc_root(&root, callbacks, n);
    bool ok = true;
    for (u32 i = 0; i < n && ok; i++) {
        mal_vm_call_value(vm, callbacks[i], receiver, args, argc);
        ok = !thrown(vm);
    }
    mal_gc_unroot(&root);
    if (callbacks != inline_callbacks) free(callbacks);
    return ok;
}

// EventTarget listeners registered through addEventListener on the wrapper.
static bool event_target_emit(MalVm *vm, MalValue target, const char *name, MalValue event) {
    if (!mal_value_is_object(target)) return true;
    MalObject *object = mal_value_to_object(target);
    if (object->header.type != MAL_HEAP_EVENT_TARGET_OBJECT) return true;
    MalEventTargetObject *et = (MalEventTargetObject *) object;
    i32 count = et->count;
    if (count == 0) return true;
    // Slots 0 and 1 keep target and event alive: a handleEvent getter runs JS between calls.
    MalValue inline_callbacks[2 + 4];
    usize slots = (usize) count + 2;
    MalValue *callbacks = slots <= countof(inline_callbacks) ? inline_callbacks : malloc(slots * sizeof(MalValue));
    if (callbacks == nullptr) return true;
    callbacks[0] = target;
    callbacks[1] = event;
    i32 n = 2;
    for (i32 i = 0; i < count; i++) {
        MalEventListener *listener = &et->listeners[i];
        if (listener->removed || !mal_string_equals_ascii(listener->type, name)) continue;
        callbacks[n++] = listener->callback;
        if (listener->once) listener->removed = true;
    }
    MalRootSpan root;
    mal_gc_root(&root, callbacks, n);
    bool ok = true;
    for (i32 i = 2; i < n && ok; i++) {
        MalValue callback = callbacks[i];
        MalValue receiver = callbacks[0];
        if (!mal_value_is_callable(callback)) {
            MalValue handle;
            if (!get_named(vm, callback, "handleEvent", &handle)) {
                ok = false;
                break;
            }
            receiver = callback;
            callback = handle;
            if (!mal_value_is_callable(callback)) continue;
        }
        mal_vm_call_value(vm, callback, receiver, &callbacks[1], 1);
        ok = !thrown(vm);
    }
    mal_gc_unroot(&root);
    if (callbacks != inline_callbacks) free(callbacks);
    return ok;
}

static bool event_target_has_listener(MalValue target, const char *name) {
    if (!mal_value_is_event_target_object(target)) return false;
    MalEventTargetObject *et = mal_value_to_event_target_object(target);
    for (i32 i = 0; i < et->count; i++) {
        MalEventListener *listener = &et->listeners[i];
        if (!listener->removed && mal_string_equals_ascii(listener->type, name)) return true;
    }
    return false;
}

static MalValue message_event_new(MalVm *vm, const char *type, MalValue data, MalValue target, MalValue ports) {
    MalValue roots[] = {data, target, mal_value_new_undefined(), ports};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // Node delivers port messages as MessageEvent instances whose fields are prototype getters.
    if (vm->host_node && strcmp(type, "close") != 0) {
        if (!mal_value_is_object(roots[3])) {
            roots[3] = mal_value_from_array_object(mal_array_object_new_from_values(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), &roots[3], 0));
        }
        mal_object_set_integrity_level(mal_value_to_object(roots[3]), true);
        roots[2] = mal_web_message_event_new(vm, type, roots[0], roots[3], mal_value_new_null());
        if (mal_value_is_object(roots[2])) {
            mal_event_begin_delivery(vm, roots[2], roots[1]);
            MalValue made = roots[2];
            mal_gc_unroot(&root);
            return made;
        }
    }
    roots[2] = mal_event_new(vm, type, true);
    MalObject *event = mal_value_to_object(roots[2]);
    mal_intrinsic_define_data(vm, event, (const byte *) "data", roots[0], MAL_PROPERTY_ENUMERABLE);
    mal_event_begin_delivery(vm, roots[2], roots[1]);
    if (strcmp(type, "close") != 0) {
        mal_intrinsic_define_data(vm, event, (const byte *) "origin", str_value(vm, ""), MAL_PROPERTY_ENUMERABLE);
        mal_intrinsic_define_data(vm, event, (const byte *) "lastEventId", str_value(vm, ""), MAL_PROPERTY_ENUMERABLE);
        if (!mal_value_is_object(roots[3])) {
            roots[3] = mal_value_from_array_object(mal_array_object_new_from_values(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), &roots[3], 0));
        }
        // MessageEvent.ports is a frozen array.
        mal_object_set_integrity_level(mal_value_to_object(roots[3]), true);
        mal_intrinsic_define_data(vm, event, (const byte *) "ports", roots[3], MAL_PROPERTY_ENUMERABLE);
    }
    MalValue result = roots[2];
    mal_gc_unroot(&root);
    return result;
}

// ErrorEvent shape for a worker's uncaught error: `error` is the thrown value as
// received (undefined included) and `message` its own string message, without JS.
static MalValue error_event_new(MalVm *vm, MalValue error, MalValue target) {
    MalValue roots[] = {error, target, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = mal_event_new(vm, "error", true);
    MalObject *event = mal_value_to_object(roots[2]);
    roots[3] = str_value(vm, "");
    if (mal_value_is_string(roots[0])) {
        roots[3] = roots[0];
    } else if (mal_value_is_object(roots[0])) {
        MalPropertyLookup own = mal_object_get_own(mal_value_to_object(roots[0]), name_key(vm, "message"));
        if (own.present && (own.desc.flags & MAL_PROPERTY_ACCESSOR) == 0 && mal_value_is_string(own.desc.value)) {
            roots[3] = own.desc.value;
        }
    }
    mal_event_begin_delivery(vm, roots[2], roots[1]);
    mal_intrinsic_define_data(vm, event, (const byte *) "error", roots[0], MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, event, (const byte *) "message", roots[3], MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, event, (const byte *) "filename", str_value(vm, ""), MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, event, (const byte *) "lineno", mal_value_from_i32(0), MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, event, (const byte *) "colno", mal_value_from_i32(0), MAL_PROPERTY_ENUMERABLE);
    MalValue result = roots[2];
    mal_gc_unroot(&root);
    return result;
}

static bool port_dispatch(MalVm *vm, PortRecord *port, const char *name, MalValue data, MalValue ports) {
    MalValue roots[] = {port->wrapper, data, port->forward, mal_value_new_undefined(), ports};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    bool is_close = strcmp(name, "close") == 0;
    if (!mal_value_is_undefined(roots[2])) {
        WorkerRecord *worker = worker_record(roots[2]);
        if (worker != nullptr && !is_close) {
            ok = listeners_emit(vm, &worker->emitter->listeners, roots[2], name, &roots[1], 1);
        }
        mal_gc_unroot(&root);
        return ok;
    }
    ok = listeners_emit(vm, &port->listeners, roots[0], name, &roots[1], is_close ? 0 : 1);
    if (ok) {
        PortRecord *live = receiver_record(roots[0]);
        MalValue handler = live == nullptr ? mal_value_new_undefined()
            : strcmp(name, "message") == 0 ? live->onmessage
            : strcmp(name, "messageerror") == 0 ? live->onmessageerror
            : mal_value_new_undefined();
        if (event_target_has_listener(roots[0], name) || mal_value_is_callable(handler)) {
            roots[3] = message_event_new(vm, name, roots[1], roots[0], roots[4]);
            ok = event_target_emit(vm, roots[0], name, roots[3]);
            // EventTarget listeners may replace the handler before its turn.
            live = receiver_record(roots[0]);
            handler = live == nullptr ? mal_value_new_undefined()
                : strcmp(name, "message") == 0 ? live->onmessage
                : strcmp(name, "messageerror") == 0 ? live->onmessageerror
                : mal_value_new_undefined();
            if (ok && mal_value_is_callable(handler)) {
                mal_vm_call_value(vm, handler, roots[0], &roots[3], 1);
                ok = !thrown(vm);
            }
            mal_event_end_delivery(vm, roots[3]);
        }
    }
    mal_gc_unroot(&root);
    return ok;
}

static void port_record_release(PortRecord *port) {
    if (--port->refs != 0) return;
    free(port->listeners.items);
    free(port->broadcast_name);
    free(port);
}

static void port_start(MalVm *vm, PortRecord *port) {
    if (port->started || port->endpoint == nullptr) return;
    port->started = true;
    port_update_work(vm, port);
    // Messages that arrived before start are delivered now.
    endpoint_bind(port->endpoint, g_isolate->owner);
}

static MalValue port_wrapper_new(MalVm *vm, Endpoint *endpoint) {
    Isolate *iso = g_isolate;
    PortRecord *port = calloc(1, sizeof(PortRecord));
    if (port == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "MessagePort: out of memory");
        return mal_value_new_undefined();
    }
    MalValue prototype = endpoint->posting_policy == POST_NODE
        ? iso->node_port_prototype : iso->port_prototype;
    MalEventTargetObject *object = mal_event_target_object_new(
        &vm->heap, mal_value_to_object(prototype));
    object->native = port;
    object->native_ops = &g_port_ops;
    port->wrapper = mal_value_from_object(&object->object);
    port->onmessage = mal_value_new_null();
    port->onmessageerror = mal_value_new_null();
    port->forward = mal_value_new_undefined();
    port->name = mal_value_new_undefined();
    for (u32 i = 0; i < MAL_STREAM_PORT_SLOT_COUNT; i++) port->stream_slots[i] = mal_value_new_undefined();
    port->endpoint = endpoint;
    // The wrapper retains its policy after close or transfer removes the endpoint.
    port->posting_policy = endpoint->posting_policy;
    port->refs = 1;
    port->referenced = true;
    port->next = iso->ports;
    iso->ports = port;
    // Unstarted ports stay unbound until start(); arrivals still queue natively.
    return port->wrapper;
}

static PortRecord *this_port(MalVm *vm, MalValue receiver) {
    PortRecord *port = port_record(receiver);
    if (port == nullptr) throw_type(vm, "receiver is not a MessagePort");
    return port;
}

static void port_close_record(MalVm *vm, PortRecord *port) {
    (void) vm;
    if (port->endpoint == nullptr) return;
    port->closing = true;
    channel_close(port->endpoint->channel);
    // Still bound, so this isolate's drain observes close_pending and emits 'close'.
    if (!port->started) {
        port->started = true;
        endpoint_bind(port->endpoint, g_isolate->owner);
    }
}

static void throw_clone_error(MalVm *vm, const char *error, const char *fallback) {
    mal_dom_exception_throw(vm, (const byte *) (error != nullptr ? error : fallback), (const byte *) "DataCloneError");
}

static void throw_admission_error(MalVm *vm, AdmitResult admit) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
        admit == ADMIT_CLOSED ? "MessagePort is closed"
        : admit == ADMIT_FULL ? "MessagePort queue limit reached"
        : admit == ADMIT_TOO_LARGE ? "message exceeds maxMessageBytes"
        : admit == ADMIT_PROCESS_FULL ? "process-wide queued message limit reached"
        : admit == ADMIT_PROCESS_BYTES ? "process-wide queued message byte limit reached"
        : "postMessage: out of memory");
}

// Bound and started at once; the wrapper owns `endpoint`'s channel handle.
static MalValue stream_port_new(MalVm *vm, Endpoint *endpoint, bool pipe) {
    MalValue wrapper = port_wrapper_new(vm, endpoint);
    if (thrown(vm)) return mal_value_new_undefined();
    PortRecord *port = port_record(wrapper);
    port->stream = true;
    port->stream_pipe = pipe;
    port->referenced = false;
    port_start(vm, port);
    return wrapper;
}

static PortRecord *stream_port(MalValue wrapper) {
    PortRecord *port = port_record(wrapper);
    if (port == nullptr || !port->stream) abort();
    return port;
}

bool mal_workers_stream_port_post(MalVm *vm, MalValue wrapper, MalStreamMessage kind, MalValue value) {
    MalSerializedValue *snapshot = nullptr;
    u64 bytes = 0;
    if (kind == MAL_STREAM_MESSAGE_CHUNK || kind == MAL_STREAM_MESSAGE_ERROR) {
        MalRootSpan root;
        mal_gc_root(&root, &wrapper, 1);
        const char *error = nullptr;
        snapshot = mal_serialize(vm, value, mal_value_new_undefined(), nullptr, &g_hooks, &error);
        mal_gc_unroot(&root);
        if (snapshot == nullptr) {
            if (!thrown(vm)) throw_clone_error(vm, error, "could not clone message");
            return false;
        }
        bytes = mal_serialized_value_size(snapshot);
    }
    // A getter may have disentangled the port; the clone still ran, as when posting
    // to a port without a peer.
    PortRecord *port = stream_port(wrapper);
    Endpoint *receiver = port->endpoint != nullptr && !port->closing ? endpoint_peer(port->endpoint) : nullptr;
    AdmitResult admit = receiver != nullptr ? endpoint_reserve(receiver) : ADMIT_CLOSED;
    if (admit == ADMIT_OK) admit = endpoint_admit_bytes(receiver, bytes);
    Message *message = admit == ADMIT_OK ? malloc(sizeof(Message)) : nullptr;
    if (message == nullptr) {
        if (admit == ADMIT_OK) endpoint_cancel_admitted(receiver, bytes);
        mal_serialized_value_release(snapshot);
        if (admit == ADMIT_CLOSED) return true;
        throw_admission_error(vm, admit);
        return false;
    }
    *message = (Message) {
        .value = snapshot, .bytes = bytes, .sender = port->endpoint, .stream_kind = kind,
    };
    endpoint_publish(receiver, message);
    return true;
}

void mal_workers_stream_port_disentangle(MalVm *vm, MalValue wrapper) {
    PortRecord *port = stream_port(wrapper);
    port->referenced = false;
    port_update_work(vm, port);
    port_close_record(vm, port);
}

void mal_workers_stream_port_wait(MalVm *vm, MalValue wrapper, bool waiting) {
    PortRecord *port = stream_port(wrapper);
    if (port->stream_pipe || port->closing) return;
    port->referenced = waiting;
    port_update_work(vm, port);
}

MalValue mal_workers_stream_port_slot(MalValue wrapper, u32 slot) {
    return stream_port(wrapper)->stream_slots[slot];
}

void mal_workers_stream_port_set_slot(MalValue wrapper, u32 slot, MalValue value) {
    PortRecord *port = stream_port(wrapper);
    port_edge_store(port, &port->stream_slots[slot], value);
}

// After disentangling, the protocol ignores what the peer had already sent.
static void stream_port_deliver(MalVm *vm, PortRecord *port, Message *message) {
    if (port->closing) return;
    MalValue roots[] = {port->wrapper, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    const MalStreamTransferOps *streams = stream_transfer_ops();
    if (message->value == nullptr || mal_deserialize_take(vm, message->value, &g_hooks, &roots[1])) {
        streams->message(vm, roots[0], message->stream_kind, roots[1]);
    } else {
        vm->completion.kind = MAL_COMPLETION_NORMAL;
        streams->message_error(vm, roots[0]);
    }
    mal_gc_unroot(&root);
}

static void commit_dropped_snapshot(MalVm *vm, MalSerializedValue *snapshot) {
    if (mal_serialize_commit(vm, snapshot)) return;
    const char *error = nullptr;
    mal_serialized_value_validate(vm, snapshot, &error);
    throw_clone_error(vm, error, "could not clone message");
}

static MalArrayBufferObject *compact_transfer_source(MalVm *vm, MalValue value, MalValue transfer) {
    if (!mal_value_is_array_buffer_object(value) || !mal_value_is_array_object(transfer)) return nullptr;
    MalArrayObject *list = mal_value_to_array_object(transfer);
    MalValue item;
    if (mal_array_object_length(list) != 1 || !mal_array_object_dense_get(list, 0, &item) || item != value) {
        return nullptr;
    }
    MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(value);
    // An ordinary inline store can be copied and detached without allocating or
    // invoking user code. The serializer handles all other transfer-list cases.
    if (buffer->detached || buffer->immutable || mal_array_buffer_object_is_pinned(buffer) ||
        !mal_array_buffer_object_store_is_inline(buffer) ||
        hooks_reject(nullptr, vm, value) || hooks_untransferable(nullptr, vm, value)) {
        return nullptr;
    }
    return buffer;
}

static CompactMessage *compact_message_alloc(Isolate *iso, usize allocation_bytes) {
    usize alignment = alignof(CompactMessage);
    usize slot_bytes = (allocation_bytes + alignment - 1) & ~(alignment - 1);
    CompactBlock *block = iso->compact_block;
    if (block == nullptr || slot_bytes > COMPACT_BLOCK_BYTES - iso->compact_block_offset) {
        CompactBlock *fresh = malloc(sizeof(CompactBlock) + COMPACT_BLOCK_BYTES);
        if (fresh == nullptr) return nullptr;
        atomic_init(&fresh->references, COMPACT_BLOCK_REFERENCES);
        mal_gc_process_charge(sizeof *fresh + COMPACT_BLOCK_BYTES);
        if (block != nullptr) {
            compact_block_release(block, COMPACT_BLOCK_REFERENCES - iso->compact_block_posts);
        }
        block = iso->compact_block = fresh;
        iso->compact_block_offset = 0;
        iso->compact_block_posts = 0;
    }
    byte *data = (byte *) (block + 1);
    CompactMessage *compact = (CompactMessage *) (data + iso->compact_block_offset);
    iso->compact_block_offset += (u32) slot_bytes;
    iso->compact_block_posts++;
    compact->block = block;
    return compact;
}

static CompactMessage *compact_message_new(MalVm *vm, Isolate *iso, MalValue value, MalValue transfer) {
    CompactMessageKind kind = COMPACT_IMMEDIATE;
    MalArrayBufferObject *buffer = nullptr;
    MalString *string = nullptr;
    usize payload_bytes = 0;
    if (!mal_value_is_undefined(transfer)) {
        buffer = compact_transfer_source(vm, value, transfer);
        if (buffer == nullptr) return nullptr;
        kind = COMPACT_BUFFER;
        payload_bytes = buffer->byte_length;
    } else if (mal_value_is_string(value)) {
        string = mal_value_to_string(value);
        usize length = mal_string_length(string);
        if (length > 32) return nullptr;
        kind = COMPACT_STRING;
        payload_bytes = length * sizeof(c16);
    } else if (value >= MAL_VALUE_STATIC && !mal_value_is_nil(value) && !mal_value_is_boolean(value)) {
        return nullptr;
    }
    usize allocation_bytes = sizeof(CompactMessage) + payload_bytes;
    CompactMessage *compact = compact_message_alloc(iso, allocation_bytes);
    if (compact == nullptr) return nullptr;
    compact->message = (Message) {
        .bytes = allocation_bytes,
        .paced = true,
        .compact = kind,
    };
    if (kind == COMPACT_IMMEDIATE) {
        compact->immediate = value;
    } else if (kind == COMPACT_STRING) {
        compact->length = (u32) (payload_bytes / sizeof(c16));
        mal_string_copy_range_to(string, 0, compact->length, compact->units);
    } else {
        compact->length = (u32) payload_bytes;
        if (payload_bytes > 0) memcpy(compact->units, buffer->data, payload_bytes);
        mal_array_buffer_object_detach(&vm->heap, buffer);
    }
    return compact;
}

static MalValue compact_message_decode(MalVm *vm, const Message *message) {
    const CompactMessage *compact = (const CompactMessage *) message;
    if (message->compact == COMPACT_IMMEDIATE) return compact->immediate;
    if (message->compact == COMPACT_STRING) {
        return mal_value_from_string(mal_string_new_copy(&vm->heap, compact->units, compact->length));
    }
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]);
    u32 length = compact->length;
    MalArrayBufferObject *buffer = mal_array_buffer_object_new_uninitialized(
        &vm->heap, prototype, length, length, false, false, false);
    if (length > 0) memcpy(buffer->data, compact->units, length);
    return mal_value_from_array_buffer_object(buffer);
}

// A port without a live peer (closed, peer closed or transferred away) still
// serializes, as HTML's post message steps and Node require: clone errors throw and
// transferred objects detach (transferred ports close), then the message is dropped.
// Nothing is queued, so no slot or byte reservation is taken.
static void post_unentangled(MalVm *vm, Endpoint *sender, MalValue value, MalValue transfer) {
    const char *error = nullptr;
    Isolate *iso = g_isolate;
    Endpoint *previous = iso->sending;
    // A getter may transfer the sending port away; `sending` must not dangle.
    if (sender != nullptr) channel_retain(sender->channel);
    iso->sending = sender;
    MalSerializedValue *snapshot = mal_serialize(vm, value, transfer, nullptr, &g_hooks, &error);
    iso->sending = previous;
    if (sender != nullptr) channel_release(sender->channel);
    if (snapshot == nullptr) {
        if (!thrown(vm)) throw_clone_error(vm, error, "could not clone message");
        return;
    }
    commit_dropped_snapshot(vm, snapshot);
    mal_serialized_value_release(snapshot);
}

// Serialize, admit and publish one message from `from`'s endpoint to its peer.
// Getters run inside mal_serialize; everything after it is native, so validation,
// admission and commit see one consistent state. Every exit returns the slot and
// byte reservations exactly once: before admission via endpoint_admit_bytes or
// endpoint_unreserve, after it via endpoint_cancel_admitted or the Message. Returns
// the message ticket, or 0 when nothing was queued (closed channel, sender moved
// away, or a pending throw).
static u64 endpoint_post(MalVm *vm, PortRecord *from, MalValue value, MalValue transfer) {
    Endpoint *sender = from->endpoint;
    Endpoint *receiver = endpoint_peer(sender);
    Channel *channel = sender->channel;
    Isolate *iso = g_isolate;
    if (!endpoint_bounded(receiver)) {
        CompactMessage *compact = compact_message_new(vm, iso, value, transfer);
        if (compact != nullptr) {
            // This path runs no user code, so the wrapper's endpoint reference
            // keeps the channel alive through publication.
            u64 ticket = atomic_fetch_add_explicit(&g_next_ticket, 1, memory_order_relaxed);
            compact->message.ticket = ticket;
            compact->message.sender = sender;
            endpoint_publish_unbounded(receiver, &compact->message);
            endpoint_pace_posts(sender, receiver, iso->owner);
            return ticket;
        }
    }
    AdmitResult admit = endpoint_reserve(receiver);
    if (admit == ADMIT_CLOSED) {
        post_unentangled(vm, sender, value, transfer);
        return 0;
    }
    if (admit != ADMIT_OK) {
        throw_admission_error(vm, admit);
        return 0;
    }
    // A getter may close or transfer the sending port; keep both endpoints alive.
    channel_retain(channel);
    from->refs++;
    MalSerializeLimits limits = {.max_bytes = receiver->max_message_bytes, .max_objects = 0};
    const char *error = nullptr;
    Endpoint *previous = iso->sending;
    iso->sending = sender;
    MalSerializedValue *snapshot = mal_serialize(vm, value, transfer, &limits, &g_hooks, &error);
    iso->sending = previous;
    u64 ticket = 0;
    if (snapshot == nullptr) {
        endpoint_unreserve(receiver);
        if (!thrown(vm)) throw_clone_error(vm, error, "could not clone message");
    } else if (from->endpoint != sender) {
        endpoint_unreserve(receiver);
        // Node commits serialization even when a getter moves the caller away.
        if (from->posting_policy == POST_NODE) commit_dropped_snapshot(vm, snapshot);
        mal_serialized_value_release(snapshot);
    } else {
        u64 bytes = mal_serialized_value_size(snapshot);
        admit = endpoint_admit_bytes(receiver, bytes);
        // No JS ran since mal_serialize validated, so commit fails only if that
        // contract breaks; it then detaches nothing and the message is not published.
        bool committed = admit == ADMIT_OK && mal_serialize_commit(vm, snapshot);
        if (!committed) {
            if (admit == ADMIT_OK) {
                endpoint_cancel_admitted(receiver, bytes);
                error = nullptr;
                mal_serialized_value_validate(vm, snapshot, &error);
                throw_clone_error(vm, error, "could not clone message");
            } else if (admit == ADMIT_CLOSED) {
                if (from->posting_policy == POST_NODE) commit_dropped_snapshot(vm, snapshot);
            } else {
                throw_admission_error(vm, admit);
            }
            mal_serialized_value_release(snapshot);
        } else {
            Message *message = mal_serialized_value_user_data(snapshot);
            *message = (Message) {
                .value = snapshot,
                .bytes = bytes,
                .ticket = atomic_fetch_add_explicit(&g_next_ticket, 1, memory_order_relaxed),
                .sender = sender,
                .embedded = true,
                .paced = !endpoint_bounded(receiver),
            };
            ticket = message->ticket;
            endpoint_publish(receiver, message);
            if (!endpoint_bounded(receiver)) endpoint_pace_posts(sender, receiver, iso->owner);
        }
    }
    port_record_release(from);
    channel_release(channel);
    return ticket;
}

// postMessage(value, transfer | {transfer}) for both web and Node call shapes.
static MalValue transfer_argument(MalVm *vm, const MalValue *args, i32 argc) {
    if (argc < 2 || mal_value_is_undefined(args[1]) || mal_value_is_null(args[1])) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_array_object(args[1])) return args[1];
    MalValue transfer;
    if (!get_named(vm, args[1], "transfer", &transfer)) return mal_value_new_undefined();
    if (mal_value_is_undefined(transfer)) return mal_value_new_undefined();
    if (!mal_value_is_array_object(transfer)) {
        throw_type(vm, "transfer must be an array");
        return mal_value_new_undefined();
    }
    return transfer;
}

static MalValue port_post_message(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    PortRecord *port = this_port(vm, receiver);
    if (port == nullptr) return mal_value_new_undefined();
    MalValue transfer = transfer_argument(vm, args, argc);
    if (thrown(vm)) return mal_value_new_undefined();
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (port->endpoint == nullptr) {
        post_unentangled(vm, nullptr, value, transfer);
        return mal_value_new_undefined();
    }
    u64 ticket = endpoint_post(vm, port, value, transfer);
    // Only the transactional pool mailbox exposes an internal _discard ticket.
    if (ticket == 0 || port->posting_policy == POST_NODE) return mal_value_new_undefined();
    return ticket <= INT32_MAX ? mal_value_from_i32((i32) ticket) : mal_value_from_f64((f64) ticket);
}

// Private: drop a message this port posted if the peer has not received it yet,
// returning its slot, bytes and snapshot (transferred ports close).
static MalValue port_discard_method(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    PortRecord *port = this_port(vm, receiver);
    if (port == nullptr || port->endpoint == nullptr || argc < 1) return mal_value_new_boolean(false);
    f64 number = mal_value_is_int32(args[0]) ? (f64) mal_value_to_i32(args[0])
        : mal_value_is_f64(args[0]) ? mal_value_to_f64(args[0]) : 0;
    if (!(number >= 1) || number > 9.0e15 || number != (f64) (u64) number) return mal_value_new_boolean(false);
    return mal_value_new_boolean(endpoint_discard(endpoint_peer(port->endpoint), port->endpoint, (u64) number));
}

// Private: hand the oldest message queued for this port to `target`'s peer
// undecoded, returning its ticket, or undefined when nothing is queued. A message
// the target cannot admit is dropped and the admission error thrown.
static MalValue port_forward_method(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    PortRecord *port = this_port(vm, receiver);
    if (port == nullptr) return mal_value_new_undefined();
    PortRecord *target = argc > 0 ? port_record(args[0]) : nullptr;
    if (target == nullptr || target->broadcast) {
        throw_type(vm, "target must be a MessagePort");
        return mal_value_new_undefined();
    }
    if (port->endpoint == nullptr) return mal_value_new_undefined();
    u64 ticket = 0;
    Message *rejected = nullptr;
    AdmitResult admit = ADMIT_CLOSED;
    if (target->endpoint == nullptr) {
        rejected = endpoint_pop(port->endpoint);
    } else {
        admit = endpoint_forward(port->endpoint, endpoint_peer(target->endpoint), target->endpoint,
            &ticket, &rejected);
    }
    if (rejected != nullptr) {
        message_free(rejected);
        throw_admission_error(vm, admit);
        return mal_value_new_undefined();
    }
    if (ticket == 0) return mal_value_new_undefined();
    return ticket <= INT32_MAX ? mal_value_from_i32((i32) ticket) : mal_value_from_f64((f64) ticket);
}

static MalValue port_start_method(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    PortRecord *port = this_port(vm, receiver);
    if (port != nullptr) port_start(vm, port);
    return mal_value_new_undefined();
}

static MalValue port_close_method(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    PortRecord *port = this_port(vm, receiver);
    if (port != nullptr) port_close_record(vm, port);
    return mal_value_new_undefined();
}

static MalValue port_set_referenced(MalVm *vm, MalValue receiver, bool referenced) {
    PortRecord *port = this_port(vm, receiver);
    if (port == nullptr) return mal_value_new_undefined();
    port->referenced = referenced;
    port_update_work(vm, port);
    return port->posting_policy == POST_NODE ? mal_value_new_undefined() : receiver;
}

static MalValue port_ref_method(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return port_set_referenced(vm, receiver, true);
}

static MalValue port_unref_method(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return port_set_referenced(vm, receiver, false);
}

static MalValue port_has_ref_method(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    PortRecord *port = this_port(vm, receiver);
    return mal_value_new_boolean(port != nullptr && port->holds_work);
}

static Listeners *emitter_listeners(MalVm *vm, MalValue receiver, bool *is_port) {
    PortRecord *port = port_record(receiver);
    if (port != nullptr) {
        *is_port = true;
        return &port->listeners;
    }
    WorkerEmitter *emitter = worker_emitter(receiver);
    if (emitter != nullptr) {
        *is_port = false;
        return &emitter->listeners;
    }
    throw_type(vm, "receiver is not a MessagePort or Worker");
    return nullptr;
}

static MalValue emitter_add(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, bool once, bool prepend) {
    bool is_port = false;
    Listeners *listeners = emitter_listeners(vm, receiver, &is_port);
    if (listeners == nullptr) return mal_value_new_undefined();
    if (argc < 2 || !mal_value_is_string(args[0]) || !mal_value_is_callable(args[1])) {
        throw_type(vm, "listener must be a function");
        return mal_value_new_undefined();
    }
    if (!listeners_add(listeners, receiver, args[0], args[1], once, prepend)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "out of memory");
        return mal_value_new_undefined();
    }
    // Node starts a port when its first 'message' listener is attached.
    if (is_port && listener_type_is(args[0], "message")) port_start(vm, port_record(receiver));
    return receiver;
}

#define EMITTER_ADD(NAME, ONCE, PREPEND) \
    static MalValue NAME(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, \
        MalValue new_target, MalValue callee) { \
        (void) new_target; (void) callee; \
        return emitter_add(vm, receiver, args, argc, ONCE, PREPEND); \
    }
EMITTER_ADD(emitter_on, false, false)
EMITTER_ADD(emitter_once, true, false)
EMITTER_ADD(emitter_prepend, false, true)
EMITTER_ADD(emitter_prepend_once, true, true)
#undef EMITTER_ADD

static MalValue emitter_remove(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    bool is_port = false;
    Listeners *listeners = emitter_listeners(vm, receiver, &is_port);
    if (listeners == nullptr || argc < 2) return receiver;
    for (u32 i = listeners->count; i > 0; i--) {
        Listener *listener = &listeners->items[i - 1];
        if (listener->callback == args[1] && mal_value_is_string(args[0]) &&
            mal_string_equals(mal_value_to_string(listener->type), mal_value_to_string(args[0]))) {
            listeners_remove_at(listeners, i - 1);
            break;
        }
    }
    return receiver;
}

static MalValue emitter_remove_all(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    bool is_port = false;
    Listeners *listeners = emitter_listeners(vm, receiver, &is_port);
    if (listeners == nullptr) return receiver;
    for (u32 i = listeners->count; i > 0; i--) {
        if (argc == 0 || mal_value_is_undefined(args[0]) ||
            (mal_value_is_string(args[0]) &&
                mal_string_equals(mal_value_to_string(listeners->items[i - 1].type), mal_value_to_string(args[0])))) {
            listeners_remove_at(listeners, i - 1);
        }
    }
    return receiver;
}

static MalValue emitter_emit(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    bool is_port = false;
    Listeners *listeners = emitter_listeners(vm, receiver, &is_port);
    if (listeners == nullptr || argc < 1 || !mal_value_is_string(args[0])) return mal_value_new_boolean(false);
    char *name = value_to_cstring(args[0]);
    if (name == nullptr) return mal_value_new_boolean(false);
    bool any = listeners_count(listeners, name) > 0;
    listeners_emit(vm, listeners, receiver, name, args + 1, argc - 1);
    free(name);
    return mal_value_new_boolean(any);
}

static MalValue emitter_listener_count(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    bool is_port = false;
    Listeners *listeners = emitter_listeners(vm, receiver, &is_port);
    if (listeners == nullptr || argc < 1) return mal_value_from_i32(0);
    char *name = value_to_cstring(args[0]);
    u32 count = name != nullptr ? listeners_count(listeners, name) : 0;
    free(name);
    return mal_value_from_i32((i32) count);
}

static MalValue port_handler_get(MalVm *vm, MalValue receiver, bool error) {
    PortRecord *port = this_port(vm, receiver);
    if (port == nullptr) return mal_value_new_undefined();
    return error ? port->onmessageerror : port->onmessage;
}

static MalValue port_onmessage_get(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return port_handler_get(vm, receiver, false);
}

static MalValue port_onmessageerror_get(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return port_handler_get(vm, receiver, true);
}

static MalValue port_handler_set(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, bool error) {
    PortRecord *port = this_port(vm, receiver);
    if (port == nullptr) return mal_value_new_undefined();
    MalValue value = argc > 0 && mal_value_is_callable(args[0]) ? args[0] : mal_value_new_null();
    if (!error) {
        port_edge_store(port, &port->onmessage, value);
        // Setting onmessage implicitly starts the port (HTML).
        if (mal_value_is_callable(value)) port_start(vm, port);
    } else {
        port_edge_store(port, &port->onmessageerror, value);
    }
    return mal_value_new_undefined();
}

static MalValue port_onmessage_set(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return port_handler_set(vm, receiver, args, argc, false);
}

static MalValue port_onmessageerror_set(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return port_handler_set(vm, receiver, args, argc, true);
}

static MalValue new_message_port_illegal(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    throw_type(vm, "Illegal constructor");
    return mal_value_new_undefined();
}

static bool queue_limits(MalVm *vm, MalValue options, PostingPolicy posting_policy,
    u32 *max_count, u64 *max_bytes, u64 *max_message);

static MalValue channel_construct_with_policy(MalVm *vm, const MalValue *args, i32 argc,
    MalValue new_target, PostingPolicy posting_policy) {
    if (mal_value_is_undefined(new_target)) {
        throw_type(vm, "Class constructor MessageChannel cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    // Bounds apply to each direction of this channel, independent of any worker's options.
    u32 max_count;
    u64 max_bytes, max_message;
    MalValue options = posting_policy == POST_TRANSACTIONAL && argc > 0
        ? args[0] : mal_value_new_undefined();
    if (!queue_limits(vm, options, posting_policy, &max_count, &max_bytes, &max_message)) {
        return mal_value_new_undefined();
    }
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(vm, new_target,
            MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) return mal_value_new_undefined();
    Channel *channel = channel_new(max_count, max_bytes, max_message, posting_policy);
    if (channel == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "MessageChannel: out of memory");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = port_wrapper_new(vm, &channel->side[0]);
    roots[1] = port_wrapper_new(vm, &channel->side[1]);
    roots[2] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "port1", roots[0],
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "port2", roots[1],
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    MalValue result = roots[2];
    mal_gc_unroot(&root);
    return result;
}

static MalValue channel_construct(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) callee;
    return channel_construct_with_policy(vm, args, argc, new_target, POST_TRANSACTIONAL);
}

static MalValue node_channel_construct(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) callee;
    return channel_construct_with_policy(vm, args, argc, new_target, POST_NODE);
}

// receiveMessageOnPort(port) -> {message} | undefined, synchronous, unstarted ok.
static MalValue receive_message_on_port(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    PortRecord *port = argc > 0 ? port_record(args[0]) : nullptr;
    if (port == nullptr) {
        throw_type(vm, "The \"port\" argument must be a MessagePort instance");
        return mal_value_new_undefined();
    }
    if (port->endpoint == nullptr) return mal_value_new_undefined();
    // The inbox holds the oldest messages; a record it empties leaves the delivery list
    // when the drain next reaches it.
    Message *message = port_inbox_pop(port);
    if (message == nullptr) message = endpoint_pop(port->endpoint);
    if (message == nullptr) return mal_value_new_undefined();
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // Node exposes no event.ports here; unreferenced transferred ports are adopted so
    // their channels close when the receiver wrappers are collected, not now.
    bool ok = true;
    if (message->compact != COMPACT_NONE) {
        roots[0] = compact_message_decode(vm, message);
    } else {
        ok = mal_deserialize_take(vm, message->value, &g_hooks, &roots[0]) &&
            mal_workers_adopt_transferred(vm, message->value);
    }
    message_free(message);
    MalValue result = mal_value_new_undefined();
    if (ok) {
        roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) "message", roots[0],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        result = roots[1];
    }
    mal_gc_unroot(&root);
    return result;
}

// Each bucket keeps destinations in registration order. Membership owns side[1];
// a post retains each selected channel before releasing the registry lock.
typedef struct BroadcastBucket BroadcastBucket;

struct BroadcastMember {
    BroadcastMember *next;
    BroadcastMember *previous;
    BroadcastBucket *bucket;
    Channel *channel;
    const c16 *name;
};

struct BroadcastBucket {
    BroadcastBucket *next;
    BroadcastMember *head;
    BroadcastMember *tail;
    u64 hash;
    usize name_length;
};

static pthread_mutex_t g_broadcast_mutex = PTHREAD_MUTEX_INITIALIZER;
static BroadcastBucket **g_broadcast_buckets;
static usize g_broadcast_capacity;
static usize g_broadcast_count;

static BroadcastBucket **broadcast_bucket_link(u64 hash, const c16 *name, usize length) {
    BroadcastBucket **link = &g_broadcast_buckets[hash & (g_broadcast_capacity - 1)];
    while (*link != nullptr) {
        BroadcastBucket *bucket = *link;
        if (bucket->hash == hash && bucket->name_length == length &&
            memcmp(bucket->head->name, name, length * sizeof(c16)) == 0) break;
        link = &bucket->next;
    }
    return link;
}

static bool broadcast_grow(void) {
    usize capacity = g_broadcast_capacity == 0 ? 16 : g_broadcast_capacity * 2;
    if (capacity > SIZE_MAX / sizeof(BroadcastBucket *)) return false;
    BroadcastBucket **buckets = calloc(capacity, sizeof(BroadcastBucket *));
    if (buckets == nullptr) return false;
    for (usize i = 0; i < g_broadcast_capacity; i++) {
        BroadcastBucket *bucket = g_broadcast_buckets[i];
        while (bucket != nullptr) {
            BroadcastBucket *next = bucket->next;
            usize slot = bucket->hash & (capacity - 1);
            bucket->next = buckets[slot];
            buckets[slot] = bucket;
            bucket = next;
        }
    }
    free(g_broadcast_buckets);
    g_broadcast_buckets = buckets;
    g_broadcast_capacity = capacity;
    return true;
}

static BroadcastMember *broadcast_join(Channel *channel, const c16 *name, usize length, u64 hash) {
    BroadcastMember *member = malloc(sizeof(BroadcastMember));
    if (member == nullptr) return nullptr;

    pthread_mutex_lock(&g_broadcast_mutex);
    if (g_broadcast_capacity == 0 && !broadcast_grow()) goto fail;
    BroadcastBucket **link = broadcast_bucket_link(hash, name, length);
    BroadcastBucket *bucket = *link;
    if (bucket == nullptr) {
        if (g_broadcast_count >= g_broadcast_capacity) {
            if (!broadcast_grow()) goto fail;
            link = broadcast_bucket_link(hash, name, length);
        }
        bucket = calloc(1, sizeof(BroadcastBucket));
        if (bucket == nullptr) goto fail;
        bucket->hash = hash;
        bucket->name_length = length;
        *link = bucket;
        g_broadcast_count++;
    }
    *member = (BroadcastMember) {
        .previous = bucket->tail, .bucket = bucket, .channel = channel, .name = name,
    };
    if (bucket->tail != nullptr) bucket->tail->next = member;
    else bucket->head = member;
    bucket->tail = member;
    pthread_mutex_unlock(&g_broadcast_mutex);
    return member;

fail:
    pthread_mutex_unlock(&g_broadcast_mutex);
    free(member);
    return nullptr;
}

static void broadcast_leave(BroadcastMember *member) {
    if (member == nullptr) return;
    pthread_mutex_lock(&g_broadcast_mutex);
    BroadcastBucket *bucket = member->bucket;
    if (bucket->head == member && bucket->tail == member) {
        BroadcastBucket **link = broadcast_bucket_link(bucket->hash, member->name, bucket->name_length);
        *link = bucket->next;
        free(bucket);
        if (--g_broadcast_count == 0) {
            free(g_broadcast_buckets);
            g_broadcast_buckets = nullptr;
            g_broadcast_capacity = 0;
        }
    } else {
        if (member->previous != nullptr) member->previous->next = member->next;
        else bucket->head = member->next;
        if (member->next != nullptr) member->next->previous = member->previous;
        else bucket->tail = member->previous;
    }
    pthread_mutex_unlock(&g_broadcast_mutex);
    channel_release(member->channel);
    free(member);
}

static PortRecord *this_broadcast(MalVm *vm, MalValue receiver) {
    PortRecord *port = broadcast_record(receiver);
    if (port == nullptr) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Value of \"this\" must be of type BroadcastChannel", "ERR_INVALID_THIS");
    }
    return port;
}

static bool broadcast_open(const PortRecord *port) {
    return port->endpoint != nullptr && !port->closing;
}

static MalValue broadcast_construct(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) callee;
    if (argc == 0) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"name\" argument must be specified", "ERR_MISSING_ARGS");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {new_target, mal_value_new_undefined(), g_isolate->broadcast_prototype, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalString *name = nullptr;
    if (!mal_vm_to_string(vm, args[0], &name)) goto done;
    roots[1] = mal_value_from_string(name);
    if (mal_value_is_object(roots[0]) && roots[0] != g_isolate->broadcast_constructor) {
        if (!get_named(vm, roots[0], "prototype", &roots[3])) goto done;
        if (mal_value_is_object(roots[3])) roots[2] = roots[3];
    }
    name = mal_value_to_string(roots[1]);
    usize length = mal_string_length(name);
    // DOMString preserves lone surrogates, which UTF-8 conversion would collapse.
    c16 *encoded = calloc(length == 0 ? 1 : length, sizeof(c16));
    if (encoded == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    mal_string_copy_range_to(name, 0, length, encoded);
    u64 hash = mal_string_hash(name);
    Channel *channel = channel_new(WORKERS_NODE_MAX_MESSAGES, WORKERS_NODE_MAX_BYTES,
        WORKERS_NODE_MAX_BYTES, POST_NODE);
    if (channel == nullptr) {
        free(encoded);
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    roots[3] = port_wrapper_new(vm, &channel->side[0]);
    if (thrown(vm)) {
        channel_release(channel);
        channel_release(channel);
        free(encoded);
        goto done;
    }
    mal_object_set_prototype_pointer(mal_value_to_object(roots[3]), mal_value_to_object(roots[2]));
    PortRecord *port = receiver_record(roots[3]);
    port->broadcast = true;
    port->broadcast_name = encoded;
    port->broadcast_name_length = length;
    port->broadcast_name_hash = hash;
    mal_value_to_event_target_object(roots[3])->native_ops = &g_broadcast_ops;
    port_edge_store(port, &port->name, roots[1]);
    // Node starts and refs the handle at construction by listening for 'message'.
    port_start(vm, port);
    // A visible recipient already has an owner to queue its tasks on.
    port->broadcast_member = broadcast_join(channel, encoded, length, hash);
    if (port->broadcast_member == nullptr) {
        channel_release(channel);
        port_close_record(vm, port);
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    result = roots[3];
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue broadcast_name_get(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    PortRecord *port = this_broadcast(vm, receiver);
    return port == nullptr ? mal_value_new_undefined() : port->name;
}

static MalValue broadcast_close(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    PortRecord *port = this_broadcast(vm, receiver);
    if (port == nullptr || !broadcast_open(port)) return mal_value_new_undefined();
    broadcast_leave(port->broadcast_member);
    port->broadcast_member = nullptr;
    port_close_record(vm, port);
    return mal_value_new_undefined();
}

static bool broadcast_queue(Channel *channel, SharedPayload *payload) {
    Endpoint *endpoint = &channel->side[0];
    short_lock(&channel->mutex);
    Owner *owner = endpoint->owner;
    if (channel->closed || owner == nullptr) {
        pthread_mutex_unlock(&channel->mutex);
        return true;
    }
    short_lock(&owner->mutex);
    bool ok = true;
    if (owner->reactor != nullptr) {
        BroadcastDelivery *delivery = calloc(1, sizeof(BroadcastDelivery));
        if (delivery != nullptr) {
            channel_retain(channel);
            atomic_fetch_add_explicit(&payload->refcount, 1, memory_order_relaxed);
            delivery->target = channel;
            Message *message = &delivery->message;
            message->value = payload->value;
            message->shared = payload;
            endpoint->count++;
            // One task per destination in the owner's FIFO, regardless of earlier
            // posts that queued different sets of recipients.
            if (owner->broadcast_tail != nullptr) owner->broadcast_tail->next = message;
            else owner->broadcast_head = message;
            owner->broadcast_tail = message;
            atomic_store_explicit(&owner->has_work, true, memory_order_seq_cst);
            mal_reactor_wake(owner->reactor);
        } else {
            ok = false;
        }
    }
    pthread_mutex_unlock(&owner->mutex);
    pthread_mutex_unlock(&channel->mutex);
    return ok;
}

static MalValue broadcast_post_message(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    PortRecord *port = this_broadcast(vm, receiver);
    if (port == nullptr) return mal_value_new_undefined();
    if (argc == 0) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"message\" argument must be specified", "ERR_MISSING_ARGS");
        return mal_value_new_undefined();
    }
    if (!broadcast_open(port)) {
        mal_dom_exception_throw(vm, (const byte *) "BroadcastChannel is closed.", (const byte *) "InvalidStateError");
        return mal_value_new_undefined();
    }
    MalSerializeLimits limits = {.max_bytes = WORKERS_DEFAULT_MAX_MESSAGE_BYTES, .max_objects = 0};
    const char *error = nullptr;
    MalSerializedValue *snapshot = mal_serialize(vm, args[0], mal_value_new_undefined(), &limits, &g_hooks, &error);
    if (snapshot == nullptr) {
        if (!thrown(vm)) throw_clone_error(vm, error, "could not clone message");
        return mal_value_new_undefined();
    }
    if (!mal_serialize_commit(vm, snapshot)) {
        error = nullptr;
        mal_serialized_value_validate(vm, snapshot, &error);
        mal_serialized_value_release(snapshot);
        throw_clone_error(vm, error, "could not clone message");
        return mal_value_new_undefined();
    }
    SharedPayload *payload = malloc(sizeof(SharedPayload));
    if (payload == nullptr) {
        mal_serialized_value_release(snapshot);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    atomic_init(&payload->refcount, 1);
    payload->value = snapshot;
    // A getter may have closed this channel; the post still reaches the others.
    Channel *self = port->endpoint != nullptr ? port->endpoint->channel : nullptr;
    Channel **targets = nullptr;
    usize count = 0;
    pthread_mutex_lock(&g_broadcast_mutex);
    BroadcastBucket *bucket = nullptr;
    if (port->broadcast_member != nullptr) {
        bucket = port->broadcast_member->bucket;
    } else if (g_broadcast_count != 0) {
        bucket = *broadcast_bucket_link(port->broadcast_name_hash,
            port->broadcast_name, port->broadcast_name_length);
    }
    usize cap = 0;
    for (BroadcastMember *member = bucket == nullptr ? nullptr : bucket->head; member != nullptr; member = member->next) {
        if (member->channel == self) continue;
        if (count == cap) {
            cap = cap == 0 ? 4 : cap * 2;
            Channel **grown = realloc(targets, cap * sizeof(Channel *));
            if (grown == nullptr) break;
            targets = grown;
        }
        channel_retain(member->channel);
        targets[count++] = member->channel;
    }
    pthread_mutex_unlock(&g_broadcast_mutex);
    bool failed = false;
    for (usize i = 0; i < count; i++) {
        if (!broadcast_queue(targets[i], payload)) failed = true;
        channel_release(targets[i]);
    }
    free(targets);
    shared_payload_release(payload);
    if (failed) mal_vm_throw_allocation_error(vm);
    return mal_value_new_undefined();
}

static MalValue broadcast_set_referenced(MalVm *vm, MalValue receiver, bool referenced) {
    PortRecord *port = this_broadcast(vm, receiver);
    if (port == nullptr) return mal_value_new_undefined();
    if (broadcast_open(port)) {
        port->referenced = referenced;
        port_update_work(vm, port);
    }
    return receiver;
}

static MalValue broadcast_ref(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return broadcast_set_referenced(vm, receiver, true);
}

static MalValue broadcast_unref(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return broadcast_set_referenced(vm, receiver, false);
}

static MalValue broadcast_handler_get(MalVm *vm, MalValue receiver, bool error) {
    PortRecord *port = this_broadcast(vm, receiver);
    if (port == nullptr) return mal_value_new_undefined();
    return error ? port->onmessageerror : port->onmessage;
}

static MalValue broadcast_handler_set(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, bool error) {
    PortRecord *port = this_broadcast(vm, receiver);
    if (port == nullptr) return mal_value_new_undefined();
    MalValue value = argc > 0 && mal_value_is_callable(args[0]) ? args[0] : mal_value_new_null();
    port_edge_store(port, error ? &port->onmessageerror : &port->onmessage, value);
    return mal_value_new_undefined();
}

static MalValue broadcast_onmessage_get(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return broadcast_handler_get(vm, receiver, false);
}

static MalValue broadcast_onmessageerror_get(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return broadcast_handler_get(vm, receiver, true);
}

static MalValue broadcast_onmessage_set(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return broadcast_handler_set(vm, receiver, args, argc, false);
}

static MalValue broadcast_onmessageerror_set(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return broadcast_handler_set(vm, receiver, args, argc, true);
}

static MalValue define_constructor(MalVm *vm, const char *name, i32 arity, MalNativeFunctionCallback callback,
    MalValue prototype);
static void define_method(MalVm *vm, MalObject *object, const char *name, i32 arity,
    MalNativeFunctionCallback callback);
static MalValue prototype_new(MalVm *vm);

static void broadcast_install(MalVm *vm) {
    Isolate *iso = g_isolate;
    iso->broadcast_prototype = prototype_new(vm);
    MalObject *prototype = mal_value_to_object(iso->broadcast_prototype);
    MalPropertyFlags enumerable = MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    mal_intrinsic_define_accessor_n(vm, prototype, name_key(vm, "name"),
        (const byte *) "get name", 0, broadcast_name_get, nullptr, 0, nullptr, enumerable);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalValue close = mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) "close"), 0, broadcast_close));
    mal_intrinsic_define_data(vm, prototype, (const byte *) "close", close, MAL_PROPERTY_WRITABLE | enumerable);
    MalValue post = mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) "postMessage"), 1,
        broadcast_post_message));
    mal_intrinsic_define_data(vm, prototype, (const byte *) "postMessage", post, MAL_PROPERTY_WRITABLE | enumerable);
    define_method(vm, prototype, "ref", 0, broadcast_ref);
    define_method(vm, prototype, "unref", 0, broadcast_unref);
    mal_intrinsic_define_accessor_n(vm, prototype, name_key(vm, "onmessage"),
        (const byte *) "get onmessage", 0, broadcast_onmessage_get,
        (const byte *) "set onmessage", 1, broadcast_onmessage_set, enumerable);
    mal_intrinsic_define_accessor_n(vm, prototype, name_key(vm, "onmessageerror"),
        (const byte *) "get onmessageerror", 0, broadcast_onmessageerror_get,
        (const byte *) "set onmessageerror", 1, broadcast_onmessageerror_set, enumerable);
    iso->broadcast_constructor = define_constructor(vm, "BroadcastChannel", 1, broadcast_construct,
        iso->broadcast_prototype);
}

static MAL_ISOLATE_LOCAL WorkerThread *g_self_thread;
static MAL_ISOLATE_LOCAL bool g_exit_requested;
static MAL_ISOLATE_LOCAL int g_exit_code;
// The async entry (top-level await) rejected; the loop stops without terminating.
static MAL_ISOLATE_LOCAL bool g_startup_rejected;

bool mal_workers_is_worker(void) {
    return g_self_thread != nullptr;
}

u32 mal_workers_thread_id(void) {
    return g_self_thread != nullptr ? g_self_thread->id : 0;
}

static bool worker_termination_check(MalVm *vm) {
    if (!mal_gc_terminating() && mal_heap_over_limit(&vm->heap)) mal_gc_safepoint(vm);
    return mal_gc_terminating() || g_startup_rejected;
}

bool mal_workers_exit_current(MalVm *vm, int code) {
    if (g_self_thread == nullptr) return false;
    // The first exit wins; a later exit or terminate() cannot change the code.
    if (!g_exit_requested && !mal_gc_terminating()) {
        g_exit_requested = true;
        g_exit_code = code;
    }
    mal_gc_request_termination(mal_gc_current_termination_target(), mal_gc_current_poll_target());
    mal_shared_wait_interrupt_signal(g_self_thread->interrupt);
    // Uncatchable: catch entries refuse a terminating throw, so JS unwinds to the run boundary.
    mal_gc_poll_termination(vm);
    return true;
}

static MalValue startup_fulfilled(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    if (!worker_termination_check(vm)) worker_post_event(g_self_thread, THREAD_READY);
    return mal_value_new_undefined();
}

/* Node offers a failed evaluation to the worker's own listeners, as a rejection, before
 * the parent sees it. A listener that takes it leaves the worker running. */
static bool worker_entry_recovered(MalVm *vm, MalValue reason) {
    if (!vm->host_node || !mal_vm_offer_uncaught(vm, reason, true)) return false;
    vm->entry_async_promise = mal_value_new_undefined();
    return true;
}

// The reason stays in the rooted entry promise; worker_thread_main reads it after the loop.
static MalValue startup_rejected(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) argc; (void) new_target; (void) callee;
    if (!worker_entry_recovered(vm, args[0])) {
        vm->completion.kind = MAL_COMPLETION_NORMAL;
        g_startup_rejected = true;
    }
    return mal_value_new_undefined();
}

// Posts READY once module evaluation completed, including top-level await. While
// evaluation is pending, native observers settle it from the ordinary loop.
static void worker_observe_startup(MalVm *vm) {
    if (!mal_value_is_promise_object(vm->entry_async_promise)) {
        worker_post_event(g_self_thread, THREAD_READY);
        return;
    }
    MalPromiseObject *entry = mal_value_to_promise_object(vm->entry_async_promise);
    // The worker reports a rejection to its parent; it is never an unhandled rejection.
    mal_promise_mark_handled(vm, entry);
    if (entry->state == MAL_PROMISE_FULFILLED) {
        worker_post_event(g_self_thread, THREAD_READY);
        return;
    }
    if (entry->state == MAL_PROMISE_REJECTED) {
        g_startup_rejected = true;
        return;
    }
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) ""), 1, startup_fulfilled));
    roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) ""), 1, startup_rejected));
    mal_promise_perform_then(vm, vm->entry_async_promise, roots[0], roots[1],
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&root);
}

// The isolate never ran module code, so the child endpoint is still owned by the thread.
static void worker_drop_child_endpoint(WorkerThread *thread) {
    if (thread->child_endpoint == nullptr) return;
    Channel *child = thread->child_endpoint->channel;
    thread->child_endpoint = nullptr;
    channel_close(child);
    channel_release(child);
}

/* A structured clone keeps an error's message, stack and cause. Node's parent also reads
 * the rest, such as `code` and an own `name`, where a clone can carry it. */
static MalSerializedValue *worker_serialize_node_error(MalVm *vm, MalValue error) {
    const char *message = nullptr;
    MalSerializedValue *snapshot = nullptr;
    MalValue roots[] = {error, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    if (mal_vm_own_property_keys(vm, error, &roots[2])) {
        MalArrayObject *keys = mal_value_to_array_object(roots[2]);
        for (u32 i = 0; i < mal_array_object_length(keys); i++) {
            MalValue name;
            if (!mal_array_object_dense_get(keys, i, &name) || !mal_value_is_string(name)) continue;
            MalString *text = mal_value_to_string(name);
            if (mal_string_equals_ascii(text, "message") || mal_string_equals_ascii(text, "stack") ||
                mal_string_equals_ascii(text, "cause")) continue;
            MalPropertyLookup own = mal_object_get_own(mal_value_to_object(error), mal_key_from_value(name));
            if (!own.present || (own.desc.flags & MAL_PROPERTY_ACCESSOR)) continue;
            // Read-only and hidden properties also reach the clone, which copies enumerable ones.
            own.desc.flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
            roots[3] = own.desc.value;
            MalSerializedValue *cloneable =
                mal_serialize(vm, roots[3], mal_value_new_undefined(), nullptr, nullptr, &message);
            vm->completion.kind = MAL_COMPLETION_NORMAL;
            if (cloneable == nullptr) continue;
            mal_serialized_value_release(cloneable);
            mal_object_define_own(mal_value_to_object(roots[1]), mal_key_from_value(name), &own.desc);
        }
        roots[2] = mal_value_from_array_object(mal_array_object_new_from_values(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), roots, 2));
        snapshot = mal_serialize(vm, roots[2], mal_value_new_undefined(), nullptr, nullptr, &message);
    }
    mal_gc_unroot(&root);
    return snapshot;
}

static MalSerializedValue *worker_serialize_error(WorkerThread *thread, MalVm *vm, MalValue error) {
    const char *message = nullptr;
    MalSerializedValue *snapshot;
    if (thread->node && mal_value_is_object(error) && mal_value_to_object(error)->has_error_data) {
        snapshot = worker_serialize_node_error(vm, error);
        thread->error_has_properties = snapshot != nullptr;
    } else {
        snapshot = mal_serialize(vm, error, mal_value_new_undefined(), nullptr, nullptr, &message);
    }
    if (snapshot != nullptr) return snapshot;
    // Unclonable error (or a throwing getter): fall back to its string form.
    vm->completion.kind = MAL_COMPLETION_NORMAL;
    MalValue text = mal_value_new_undefined();
    if (thread->node && vm->console_node_hooks != nullptr) {
        MalTextBuffer inspected = {0};
        if (vm->console_node_hooks->format_into(vm, &inspected, mal_value_new_undefined(), false, &error, 1))
            text = mal_value_from_string(mal_text_buffer_finish(&vm->heap, &inspected));
        else mal_text_buffer_dispose(&inspected);
        vm->completion.kind = MAL_COMPLETION_NORMAL;
    }
    if (!mal_value_is_string(text)) text = str_value(vm, "Uncaught exception in worker (not cloneable)");
    return mal_serialize(vm, text, mal_value_new_undefined(), nullptr, nullptr, &message);
}

// Thread-local flags die with this thread, so terminate() must stop reaching them
// before the exit post lets the parent join.
static void worker_thread_finish(WorkerThread *thread) {
    pthread_mutex_lock(&thread->mutex);
    thread->termination = nullptr;
    thread->poll = nullptr;
    pthread_mutex_unlock(&thread->mutex);
    worker_post_event(thread, THREAD_EXIT);
    Owner *parent = thread->parent;
    thread->parent = nullptr;
    owner_release(parent);
    worker_thread_release(thread);
}

static bool application_entry_settled(MalVm *vm, void *data) {
    (void) data;
    if (!mal_value_is_promise_object(vm->entry_async_promise)) return true;
    MalPromiseObject *promise = mal_value_to_promise_object(vm->entry_async_promise);
    mal_promise_mark_handled(vm, promise);
    return promise->state != MAL_PROMISE_PENDING;
}

static bool application_entry_fulfilled(MalVm *vm) {
    return !mal_value_is_promise_object(vm->entry_async_promise)
        || mal_value_to_promise_object(vm->entry_async_promise)->state == MAL_PROMISE_FULFILLED;
}

static bool application_result_exit(MalVm *vm, void *data) {
    (void) data;
    return g_self_thread->application->exit_on_result && g_self_thread->result != nullptr
        && application_entry_fulfilled(vm);
}

bool mal_workers_is_application(void) {
    return g_self_thread != nullptr && g_self_thread->application != nullptr;
}

bool mal_workers_application_ready(MalVm *vm) {
    (void) vm;
    if (!mal_workers_is_application()) return false;
    if (!g_self_thread->application_ready) {
        g_self_thread->application_ready = true;
        worker_post_event(g_self_thread, THREAD_APPLICATION_READY);
    }
    return true;
}

static void *worker_thread_main(void *arg) {
    mal_isolate_thread_entered();
    WorkerThread *thread = arg;
    sigset_t all;
    sigfillset(&all);
    pthread_sigmask(SIG_BLOCK, &all, nullptr);

    pthread_mutex_lock(&thread->mutex);
    while (!thread->start_released) pthread_cond_wait(&thread->start_cond, &thread->mutex);
    bool cancelled = thread->start_cancelled;
    thread->termination = mal_gc_current_termination_target();
    thread->poll = mal_gc_current_poll_target();
    if (atomic_load_explicit(&thread->terminate_requested, memory_order_acquire)) {
        mal_gc_request_termination(thread->termination, thread->poll);
    }
    pthread_mutex_unlock(&thread->mutex);

    thread->reason = REASON_COMPLETED;
    thread->exit_code = 0;
    MalLoadedRuntimeImage *loaded = nullptr;
    const MalRuntimeImage *image = thread->entry->image;
    if (!cancelled && image == nullptr) {
        const char *error = "ok";
        if (thread->application != nullptr) {
            loaded = application_wire_decode(
                thread->application->image->wires->ordered[0], &error, thread->entry);
        } else if (thread->entry->wire != nullptr) {
            loaded = thread->entry->load_wire(
                (const u8 *) thread->entry->wire, thread->entry->wire_size, &error, thread->entry->resolve_installer);
        }
        image = loaded != nullptr ? mal_loaded_runtime_image_get(loaded) : nullptr;
    }
#if MAL_DEVELOPMENT_API
    MalRuntimeImage root_program;
    MalHostInstall *root_installs = nullptr;
    if (image != nullptr && thread->application != nullptr &&
        thread->application->image->wires->node_error_hooks) {
        root_program = *image;
        image = mal_runtime_image_include_node_error_hooks(&root_program, &root_installs)
            ? &root_program : nullptr;
    }
#endif
    MalVm *vm = cancelled || image == nullptr ? nullptr : calloc(1, sizeof(MalVm));
    g_self_thread = thread;
    if (vm != nullptr) {
        mal_vm_init(vm, image);
        vm->worker_module_function = thread->entry->module_function;
        vm->errors_forwarded = true;
        vm->worker_rejections_fatal = thread->application == nullptr;
        // Each API's parent sees one form of a rejection, whatever the worker's program links.
        vm->rejection_reasons_forwarded = !thread->node;
        if (thread->node) vm->rejection_error = mal_node_rejection_error;
        if (mal_host_attach(vm) == nullptr) {
            mal_vm_free(vm);
            free(vm);
            vm = nullptr;
        } else {
            mal_host(vm)->retain_listeners = thread->retain_listeners;
        }
    }
    if (vm == nullptr) {
        g_self_thread = nullptr;
        worker_drop_child_endpoint(thread);
#if MAL_DEVELOPMENT_API
        free(root_installs);
#endif
        if (loaded != nullptr) mal_loaded_runtime_image_free(loaded);
        thread->reason = cancelled ? REASON_TERMINATED : REASON_ERROR;
        thread->exit_code = 1;
        worker_thread_finish(thread);
        return nullptr;
    }
    vm->heap.max_heap_bytes = thread->max_heap_bytes;
    // The worker image's install table applies its host personality.
    mal_atomics_async_install(vm, false);
    mal_atomics_set_agent(true, thread->interrupt);
    bool installed = mal_workers_install(vm);
    mal_host_set_termination_check(worker_termination_check);
    pthread_mutex_lock(&thread->mutex);
    thread->reactor = &mal_host(vm)->reactor;
    pthread_mutex_unlock(&thread->mutex);

    char *argv0 = "maligator-worker";
    MalHostLaunchContext launch = thread->application != nullptr
        ? (MalHostLaunchContext) {.argc = thread->application->argc, .argv = thread->application->argv, .script_path = thread->application->image->entry_path}
        : (MalHostLaunchContext) {.argc = 1, .argv = &argv0, .script_path = thread->entry->href};
    if (installed) {
        if (thread->application != nullptr) {
            ApplicationWires *wires = thread->application->image->wires;
            MalHostInstaller personality = nullptr;
            for (u32 index = 0; index < wires->count; index++) {
                const ApplicationWire *wire = wires->ordered[index];
                if (wire->personality != nullptr) personality = wire->personality;
                if (wire->node_personality) break;
            }
            if (personality != nullptr) personality(vm, nullptr, 0, &launch);
        }
        if (thread->domain != nullptr && thread->domain->initialize_host != nullptr
            && thread->application != nullptr) {
            thread->domain->initialize_host(vm, nullptr, 0, &launch);
        }
        mal_vm_run_host_installs(vm, &launch);
    } else {
        worker_drop_child_endpoint(thread);
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "worker isolate: out of memory");
    }
    MalCallable *callable = nullptr;
    if (!thrown(vm) && !worker_termination_check(vm)) {
        // Node's 'online' precedes module evaluation; raw `ready` follows all of it.
        worker_post_event(thread, THREAD_ONLINE);
        callable = mal_vm_create_callable(vm, 0);
        mal_vm_run(vm, callable);
        if (thrown(vm) && !vm->uncaught_reported) worker_entry_recovered(vm, vm->completion.value);
        if (thread->application != nullptr) {
            ApplicationWires *wires = thread->application->image->wires;
            for (u32 index = 0; !thrown(vm) && !worker_termination_check(vm); index++) {
                mal_host_run_event_loop_until(vm, application_entry_settled, nullptr);
                if (!application_entry_fulfilled(vm) || index + 1 == wires->count) break;
                const char *error = "invalid application fragment";
                MalLoadedRuntimeImage *next = application_wire_decode(
                    wires->ordered[index + 1], &error, thread->entry);
                if (next == nullptr) { mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, error); break; }
                const MalRuntimeImage *program = mal_loaded_runtime_image_get(next);
                i32 entry_index = mal_vm_splice_runtime_image(vm, program);
                if (entry_index < 0) { mal_loaded_runtime_image_free(next); break; }
                mal_vm_retain_loaded_runtime_image(vm, next);
                mal_vm_run_program_host_installs(vm, program, &launch);
                if (thrown(vm)) break;
                mal_vm_free_callable(callable);
                callable = mal_vm_create_callable(vm, entry_index);
                vm->entry_async_promise = mal_value_new_undefined();
                mal_vm_run_image_entry(vm, callable, program->module_entry);
            }
            if (!thrown(vm) && application_entry_fulfilled(vm) && !worker_termination_check(vm)) {
                worker_post_event(thread, THREAD_READY);
                if (!thread->application->exit_on_result) mal_host_run_event_loop(vm);
                else if (!application_result_exit(vm, nullptr)) mal_host_run_event_loop_until(vm, application_result_exit, nullptr);
            }
        } else if (!thrown(vm) && !worker_termination_check(vm)) {
            worker_observe_startup(vm);
            mal_host_run_event_loop(vm);
        }
    }
    worker_termination_check(vm);
    MalPromiseObject *entry = mal_value_is_promise_object(vm->entry_async_promise)
        ? mal_value_to_promise_object(vm->entry_async_promise) : nullptr;
    if (vm->heap.heap_limit_exceeded) {
        thread->heap_limit_exceeded = true;
        thread->exit_code = 1;
        thread->reason = REASON_ERROR;
    } else if (g_exit_requested) {
        thread->exit_code = g_exit_code;
        thread->reason = REASON_COMPLETED;
    } else if (atomic_load_explicit(&thread->terminate_requested, memory_order_acquire)) {
        thread->exit_code = 1;
        thread->reason = REASON_TERMINATED;
    } else if (thrown(vm) || (entry != nullptr && entry->state != MAL_PROMISE_FULFILLED)) {
        // A rejected entry reports its reason as thrown, undefined included. An entry
        // still pending when the loop ran out of work never finished evaluating.
        MalValue error = vm->completion.value;
        if (!thrown(vm) && entry->state == MAL_PROMISE_REJECTED) {
            error = entry->result;
        } else if (!thrown(vm)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "worker module evaluation did not settle (unresolved top-level await)");
            error = vm->completion.value;
        }
        vm->completion.kind = MAL_COMPLETION_NORMAL;
        MalRootSpan root;
        mal_gc_root(&root, &error, 1);
        thread->error = worker_serialize_error(thread, vm, error);
        mal_gc_unroot(&root);
        thread->exit_code = 1;
        thread->reason = REASON_ERROR;
    } else {
        thread->exit_code = mal_host_finish_process(vm, 0);
    }
    vm->completion.kind = MAL_COMPLETION_NORMAL;
    g_startup_rejected = false;

    // Close producers into this isolate before its reactor goes away.
    pthread_mutex_lock(&thread->mutex);
    thread->reactor = nullptr;
    pthread_mutex_unlock(&thread->mutex);
    // Teardown closes every listener, but a socket the program never closed itself
    // stays open for the next generation.
    if (thread->retain_listeners) mal_listener_pool_retire(mal_host(vm));
    mal_workers_shutdown(vm);
    if (callable != nullptr) mal_vm_free_callable(callable);
    mal_host_timers_free(vm);
    mal_host_detach(vm);
    mal_vm_free(vm);
    free(vm);
#if MAL_DEVELOPMENT_API
    free(root_installs);
#endif
    if (loaded != nullptr) mal_loaded_runtime_image_free(loaded);
    mal_atomics_set_agent(false, nullptr);
    g_self_thread = nullptr;
    worker_thread_finish(thread);
    return nullptr;
}

static MalValue promise_new(MalVm *vm) {
    return mal_value_from_promise_object(mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
}

static MalValue worker_exit_value(MalVm *vm, WorkerRecord *worker, MalValue error, bool has_error) {
    WorkerThread *thread = worker->thread;
    if (worker->node) return mal_value_from_i32(thread->exit_code);
    MalValue roots[] = {error, mal_value_from_object(mal_intrinsic_new_object(vm))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *exit = mal_value_to_object(roots[1]);
    const char *reason = thread->reason == REASON_COMPLETED ? "completed"
        : thread->reason == REASON_TERMINATED ? "terminated" : "error";
    mal_intrinsic_define_data(vm, exit, (const byte *) "id", mal_value_from_i32((i32) thread->id), MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, exit, (const byte *) "code", mal_value_from_i32(thread->exit_code), MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, exit, (const byte *) "reason", str_value(vm, reason), MAL_PROPERTY_ENUMERABLE);
    if (has_error) {
        mal_intrinsic_define_data(vm, exit, (const byte *) "error", roots[0], MAL_PROPERTY_ENUMERABLE);
    }
    if (thread->application != nullptr) {
        MalValue value = mal_value_new_undefined();
        MalRootSpan result_root;
        mal_gc_root(&result_root, &value, 1);
        bool has_result = thread->result != nullptr;
        if (has_result && !mal_deserialize_take(vm, thread->result, &g_hooks, &value)) {
            mal_gc_unroot(&result_root);
            mal_gc_unroot(&root);
            return mal_value_new_undefined();
        }
        mal_intrinsic_define_data(vm, exit, "hasResult", mal_value_new_boolean(has_result), MAL_PROPERTY_ENUMERABLE);
        if (has_result) mal_intrinsic_define_data(vm, exit, "result", value, MAL_PROPERTY_ENUMERABLE);
        mal_gc_unroot(&result_root);
    }
    mal_object_set_integrity_level(exit, true);
    MalValue result = roots[1];
    mal_gc_unroot(&root);
    return result;
}

static void worker_unlink(Isolate *iso, WorkerRecord *worker) {
    for (WorkerRecord **link = &iso->workers; *link != nullptr; link = &(*link)->next) {
        if (*link == worker) {
            *link = worker->next;
            return;
        }
    }
}

/* Rejoins what worker_serialize_node_error took apart. */
static MalValue worker_error_with_properties(MalVm *vm, MalValue pair) {
    MalValue roots[] = {pair, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_array_object_dense_get(mal_value_to_array_object(pair), 0, &roots[1]);
    mal_array_object_dense_get(mal_value_to_array_object(pair), 1, &roots[2]);
    MalObject *properties = mal_value_to_object(roots[2]);
    if (mal_vm_own_property_keys(vm, roots[2], &roots[3])) {
        MalArrayObject *keys = mal_value_to_array_object(roots[3]);
        for (u32 i = 0; i < mal_array_object_length(keys); i++) {
            MalValue name;
            mal_array_object_dense_get(keys, i, &name);
            MalKey key = mal_key_from_value(name);
            // An own `name` overrides the read-only one of a locked Error.prototype.
            MalPropertyDesc desc = mal_object_get_own(properties, key).desc;
            mal_object_define_own(mal_value_to_object(roots[1]), key, &desc);
        }
    }
    vm->completion.kind = MAL_COMPLETION_NORMAL;
    mal_gc_unroot(&root);
    return roots[1];
}

// Joins the finished thread, releases its process slot, then settles promises
// and emits Node events. The record stays for `threadId`/terminate() callers
// until the wrapper itself is unreachable from our lists (dropped here).
static bool worker_finish(MalVm *vm, WorkerRecord *worker) {
    WorkerThread *thread = worker->thread;
    pthread_join(thread->thread, nullptr);
    mal_isolate_thread_joined();
    atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
    worker->joined = true;
    worker_update_work(vm, worker);
    MalValue roots[] = {worker->wrapper, mal_value_new_undefined(), mal_value_new_undefined(),
        worker->closed, worker->terminations, worker->port, worker->ready, worker->application_ready};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // Close the parent side so the internal port does not keep the loop alive.
    PortRecord *port = port_record(roots[5]);
    if (port != nullptr && port->endpoint != nullptr) port_close_record(vm, port);
    // A thrown undefined is still an error; only a missing snapshot means none.
    bool has_error = thread->heap_limit_exceeded || thread->error != nullptr;
    if (thread->heap_limit_exceeded) {
        // A heap-limit exit has no worker stack to capture. Build the error in
        // the parent so the exhausted isolate can go straight to teardown.
        MalObject *error = mal_object_new(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_PROTOTYPE]));
        error->has_error_data = true;
        roots[1] = mal_value_from_object(error);
        mal_intrinsic_define_data(vm, error, "message",
            str_value(vm, "Worker terminated after reaching its heap memory limit"),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_intrinsic_define_data(vm, error, "code", str_value(vm, "ERR_WORKER_OUT_OF_MEMORY"),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    } else if (has_error && !mal_deserialize_take(vm, thread->error, nullptr, &roots[1])) {
        roots[1] = vm->completion.value;
        vm->completion.kind = MAL_COMPLETION_NORMAL;
    } else if (thread->error_has_properties) {
        roots[1] = worker_error_with_properties(vm, roots[1]);
    }
    roots[2] = worker_exit_value(vm, worker, roots[1], has_error);
    if (!worker->ready_settled) {
        // Startup failed or was terminated; the same failure is also reported through closed.
        worker->ready_settled = true;
        MalValue reason = roots[1];
        if (!has_error) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "worker exited before it was ready");
            reason = vm->completion.value;
            vm->completion.kind = MAL_COMPLETION_NORMAL;
        }
        MalPromiseObject *ready = mal_value_to_promise_object(roots[6]);
        mal_promise_mark_handled(vm, ready);
        mal_promise_reject(vm, ready, reason);
    }
    if (thread->application != nullptr && !worker->application_ready_settled) {
        worker->application_ready_settled = true;
        MalPromiseObject *pending = mal_value_to_promise_object(roots[7]);
        mal_promise_mark_handled(vm, pending);
        mal_promise_reject(vm, pending, has_error ? roots[1] : str_value(vm, "application exited before signaling readiness"));
    }
    bool ok = true;
    if (worker->node) {
        if (thread->reason == REASON_ERROR) {
            ok = listeners_emit(vm, &worker->emitter->listeners, roots[0], "error", &roots[1], 1);
        }
        if (ok) ok = listeners_emit(vm, &worker->emitter->listeners, roots[0], "exit", &roots[2], 1);
    } else {
        if (thread->reason == REASON_ERROR) {
            MalValue event = error_event_new(vm, roots[1], roots[0]);
            MalRootSpan root;
            mal_gc_root(&root, &event, 1);
            ok = event_target_emit(vm, roots[0], "error", event);
            mal_event_end_delivery(vm, event);
            mal_gc_unroot(&root);
        }
    }
    mal_promise_fulfill(vm, mal_value_to_promise_object(roots[3]), roots[2]);
    if (mal_value_is_object(roots[4])) {
        MalValue length_value;
        if (get_named(vm, roots[4], "length", &length_value) && mal_value_is_int32(length_value)) {
            for (i32 i = 0; i < mal_value_to_i32(length_value); i++) {
                MalValue pending;
                if (!mal_vm_get_property(vm, roots[4], mal_key_index((u32) i), &pending)) break;
                mal_promise_fulfill(vm, mal_value_to_promise_object(pending), roots[2]);
            }
        }
    }
    worker_unlink(g_isolate, worker);
    worker_thread_release(thread);
    worker_record_free(worker);
    mal_gc_unroot(&root);
    return ok;
}

static void worker_requeue_exit(Owner *owner, WorkerThread *thread) {
    short_lock(&owner->mutex);
    thread->exit_pending = true;
    if (!thread->event_queued) {
        thread->event_queued = true;
        atomic_fetch_add_explicit(&thread->refcount, 1, memory_order_relaxed);
        thread->event_next = owner->events_head;
        owner->events_head = thread;
    }
    atomic_store_explicit(&owner->has_work, true, memory_order_seq_cst);
    if (owner->reactor != nullptr) mal_reactor_wake(owner->reactor);
    pthread_mutex_unlock(&owner->mutex);
}

static bool worker_has_pending_messages(WorkerRecord *worker) {
    PortRecord *port = port_record(worker->port);
    if (port == nullptr || port->endpoint == nullptr) return false;
    if (port->inbox_head != nullptr) return true;
    Channel *channel = port->endpoint->channel;
    short_lock(&channel->mutex);
    endpoint_collect_locked(port->endpoint);
    bool pending = port->endpoint->count != 0;
    pthread_mutex_unlock(&channel->mutex);
    return pending;
}

// One received message to its port's listeners, or to the stream transfer ops.
static void port_deliver(MalVm *vm, PortRecord *port, Message *message) {
    // Closing a BroadcastChannel cancels its pending message deliveries.
    if (port->broadcast && port->closing) {
        message_free(message);
        return;
    }
    if (port->stream) {
        stream_port_deliver(vm, port, message);
        message_free(message);
        return;
    }
    // The wrapper is rooted before decoding allocates: an unreferenced port whose last
    // message this is no longer pins itself.
    MalValue values[] = {port->wrapper, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    bool decoded = true;
    if (message->compact != COMPACT_NONE) {
        values[1] = compact_message_decode(vm, message);
    } else {
        decoded = message->shared != nullptr
            ? mal_deserialize(vm, message->value, &g_hooks, &values[1])
            : mal_deserialize_take(vm, message->value, &g_hooks, &values[1]);
        if (decoded) {
            values[2] = transferred_ports(vm, message->value);
            decoded = !thrown(vm);
        }
    }
    if (decoded) {
        port_dispatch(vm, port, "message", values[1], values[2]);
    } else {
        values[1] = vm->completion.value;
        vm->completion.kind = MAL_COMPLETION_NORMAL;
        port_dispatch(vm, port, "messageerror", values[1], mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
    message_free(message);
}

// The channel closed and every message before the close was delivered.
static void port_emit_close(MalVm *vm, PortRecord *port) {
    // Rooted first: without its endpoint the port is no longer pinned.
    MalValue wrapper = port->wrapper;
    MalRootSpan root;
    mal_gc_root(&root, &wrapper, 1);
    Endpoint *endpoint = port->endpoint;
    port->closed_emitted = true;
    endpoint_bind(endpoint, nullptr);
    port->endpoint = nullptr;
    port_update_work(vm, port);
    // The record stays linked and branded like a transferred-away port, so later
    // close/ref/start/listener calls are no-ops rather than brand failures;
    // port_finalize frees it with the wrapper.
    if (!port->broadcast && !port->stream) {
        port_dispatch(vm, port, "close", mal_value_new_undefined(), mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
    channel_release(endpoint->channel); // the wrapper's endpoint handle
}

static void inbox_append(Isolate *iso, PortRecord *port) {
    port->inbox_next = nullptr;
    if (iso->inbox_tail != nullptr) iso->inbox_tail->inbox_next = port;
    else iso->inbox_head = port;
    iso->inbox_tail = port;
}

// Move the endpoint's whole shared queue behind the port's inbox under one lock, and
// list the port for delivery. True when the close can be emitted now.
static bool port_take_queue(Isolate *iso, PortRecord *port) {
    Endpoint *endpoint = port->endpoint;
    Channel *channel = endpoint->channel;
    short_lock(&channel->mutex);
    endpoint_collect_locked(endpoint);
    Message *head = endpoint->head;
    Message *tail = endpoint->tail;
    u32 count = endpoint->count;
    u64 bytes = endpoint->bytes;
    endpoint->head = endpoint->tail = nullptr;
    endpoint->count = 0;
    endpoint->bytes = 0;
    // A closed channel admits nothing more, so the queue taken here is its last.
    bool close_pending = endpoint->close_pending;
    pthread_mutex_unlock(&channel->mutex);
    if (head != nullptr) {
        if (port->inbox_tail != nullptr) port->inbox_tail->next = head;
        else port->inbox_head = head;
        port->inbox_tail = tail;
        port->inbox_count += count;
        port->inbox_bytes += bytes;
    }
    if (port->inbox_head == nullptr) return close_pending && !port->closed_emitted;
    port->close_observed |= close_pending;
    if (!port->inbox_listed) {
        port->inbox_listed = true;
        port->refs++;
        inbox_append(iso, port);
    }
    return false;
}

// Deliver the next message of the first listed port, which goes to the back while it
// holds more, so ports interleave one message per macrotask. A record whose endpoint
// left, or whose inbox receiveMessageOnPort emptied, drops off here. False when no
// listed port had anything to deliver.
static bool inbox_deliver(MalVm *vm, Isolate *iso) {
    while (iso->inbox_head != nullptr) {
        PortRecord *port = iso->inbox_head;
        iso->inbox_head = port->inbox_next;
        if (iso->inbox_head == nullptr) iso->inbox_tail = nullptr;
        Message *message = port_inbox_pop(port);
        bool closing = port->endpoint != nullptr && port->close_observed && !port->closed_emitted;
        if (message != nullptr && (port->inbox_head != nullptr || closing)) {
            inbox_append(iso, port);
        } else {
            port->inbox_next = nullptr;
            port->inbox_listed = false;
            // The port list or a rooted wrapper keeps a record with work to do alive.
            port_record_release(port);
        }
        if (message != nullptr) {
            port_deliver(vm, port, message);
            return true;
        }
        if (closing) {
            port_emit_close(vm, port);
            return true;
        }
    }
    return false;
}

// Each nominated port takes the messages pending when its batch begins. Keep
// bounded messages shared until each delivery so admission, discard and forward
// still see the queued messages. A later notification belongs to the next turn.
static bool workers_poll_drain(MalVm *vm, u64 *cutoff) {
    Isolate *iso = g_isolate;
    if (iso == nullptr) return false;
    Owner *owner = iso->owner;
    if (!atomic_load_explicit(&owner->worker_has_work, memory_order_acquire)) return false;
    short_lock(&owner->mutex);
    Endpoint *endpoint = owner->worker_ready.head;
    if (*cutoff == 0 && endpoint != nullptr) *cutoff = owner->worker_sequence;
    bool eligible = endpoint != nullptr && endpoint->ready_sequence <= *cutoff;
    pthread_mutex_unlock(&owner->mutex);
    if (!eligible) return false;

    // Only this mutator can take a ready port off its owner's chain.
    Channel *channel = endpoint->channel;
    PortRecord *port = iso->ports;
    while (port != nullptr && port->endpoint != endpoint) port = port->next;
    if (port == nullptr || !port->started) abort();
    short_lock(&channel->mutex);
    if (endpoint->batch_remaining == 0) endpoint->batch_remaining = endpoint->count;
    Message *message = endpoint_pop_locked(endpoint);
    bool closing = message == nullptr && endpoint->close_pending && !port->closed_emitted;
    if (message == nullptr || --endpoint->batch_remaining == 0 || endpoint->count == 0) {
        short_lock(&owner->mutex);
        ReadyEndpoints *ready = &owner->worker_ready;
        ready->head = endpoint->ready_next;
        if (ready->head == nullptr) {
            ready->tail = nullptr;
            atomic_store_explicit(&owner->worker_has_work, false, memory_order_release);
        }
        endpoint->ready_queued = false;
        endpoint->batch_remaining = 0;
        pthread_mutex_unlock(&owner->mutex);
        if (endpoint->count > 0 || (message != nullptr && endpoint->close_pending)) {
            endpoint_notify_locked(endpoint);
        }
        channel_release(channel); // the live port still owns its reference
    }
    pthread_mutex_unlock(&channel->mutex);
    if (message != nullptr) port_deliver(vm, port, message);
    else if (closing) port_emit_close(vm, port);
    return true;
}

static bool workers_drain(MalVm *vm) {
    Isolate *iso = g_isolate;
    if (iso == nullptr) return false;
    if (iso->inbox_head != nullptr && iso->inbox_turns < WORKERS_INBOX_TURNS) {
        iso->inbox_turns++;
        if (inbox_deliver(vm, iso)) return true;
    }
    iso->inbox_turns = 0;
    urls_prune(iso);
    Owner *owner = iso->owner;
    if (!atomic_load_explicit(&owner->has_work, memory_order_seq_cst)) return inbox_deliver(vm, iso);
    short_lock(&owner->mutex);
    WorkerThread *thread = owner->events_head;
    if (thread != nullptr) {
        owner->events_head = thread->event_next;
        thread->event_queued = false;
        bool online = thread->online_pending;
        bool ready = thread->ready_pending;
        bool application_ready = thread->application_ready_pending;
        bool exited = thread->exit_pending;
        thread->online_pending = false;
        thread->ready_pending = false;
        thread->application_ready_pending = false;
        thread->exit_pending = false;
        pthread_mutex_unlock(&owner->mutex);
        WorkerRecord *worker = iso->workers;
        while (worker != nullptr && worker->thread != thread) worker = worker->next;
        bool ok = true;
        if (worker != nullptr && online && !worker->online) {
            worker->online = true;
            if (worker->node) ok = listeners_emit(vm, &worker->emitter->listeners, worker->wrapper, "online", nullptr, 0);
        }
        if (worker != nullptr && ready && !worker->ready_settled) {
            worker->ready_settled = true;
            mal_promise_fulfill(vm, mal_value_to_promise_object(worker->ready), mal_value_new_undefined());
        }
        if (worker != nullptr && application_ready && !worker->application_ready_settled) {
            worker->application_ready_settled = true;
            mal_promise_fulfill(vm, mal_value_to_promise_object(worker->application_ready), mal_value_new_undefined());
        }
        bool deferred_exit = false;
        if (worker != nullptr && exited) {
            // A throwing 'online' listener must not lose the exit: finish on the next drain.
            if (!ok || worker_has_pending_messages(worker)) {
                worker_requeue_exit(owner, thread);
                deferred_exit = ok;
            } else {
                worker_finish(vm, worker);
            }
        }
        worker_thread_release(thread);
        if (!deferred_exit) return true;
        // Exit follows queued messages; falling through also prevents a requeued exit starving them.
        short_lock(&owner->mutex);
    }
    Endpoint *endpoint = owner->ready.head;
    Message *broadcast = nullptr;
    if (owner->broadcast_head != nullptr && (endpoint == nullptr || owner->broadcast_turn)) {
        broadcast = owner->broadcast_head;
        owner->broadcast_head = broadcast->next;
        if (owner->broadcast_head == nullptr) owner->broadcast_tail = nullptr;
        owner->broadcast_turn = false;
        endpoint = nullptr;
    } else if (endpoint != nullptr) {
        owner->ready.head = endpoint->ready_next;
        if (owner->ready.head == nullptr) owner->ready.tail = nullptr;
        endpoint->ready_queued = false;
        owner->broadcast_turn = true;
    }
    if (owner->ready.head == nullptr && owner->events_head == nullptr && owner->broadcast_head == nullptr) {
        atomic_store_explicit(&owner->has_work, false, memory_order_seq_cst);
    }
    pthread_mutex_unlock(&owner->mutex);
    if (broadcast != nullptr) {
        Channel *target = ((BroadcastDelivery *) broadcast)->target;
        Endpoint *destination = &target->side[0];
        short_lock(&target->mutex);
        destination->count--;
        bool closed = target->closed;
        pthread_mutex_unlock(&target->mutex);
        if (!closed) {
            PortRecord *port = iso->ports;
            while (port != nullptr && port->endpoint != destination) port = port->next;
            if (port != nullptr) {
                port_deliver(vm, port, broadcast);
                broadcast = nullptr;
            }
        }
        if (broadcast != nullptr) message_free(broadcast);
        channel_release(target);
        return true;
    }
    if (endpoint == nullptr) return inbox_deliver(vm, iso);
    Channel *channel = endpoint->channel;
    PortRecord *port = iso->ports;
    while (port != nullptr && port->endpoint != endpoint) port = port->next;
    if (port == nullptr || !port->started) {
        // Transferred away or not started: leave the queue for its next owner.
        channel_release(channel);
        return true;
    }
    if (!endpoint_bounded(endpoint) && !port->broadcast) {
        bool closing = port_take_queue(iso, port);
        if (closing) port_emit_close(vm, port);
        else inbox_deliver(vm, iso);
        channel_release(channel); // the ready-chain reference
        return true;
    }
    // A bounded endpoint's queue stays shared until delivery: its messages hold
    // admission capacity, and _discard and _forward take them from the shared queue.
    short_lock(&channel->mutex);
    Message *message = endpoint_pop_locked(endpoint);
    if (message != nullptr && (endpoint->count > 0 || endpoint->close_pending)) {
        // One message per macrotask; requeue so other sources interleave fairly.
        endpoint_notify_locked(endpoint);
    }
    bool closing = message == nullptr && endpoint->close_pending && !port->closed_emitted;
    pthread_mutex_unlock(&channel->mutex);
    if (message != nullptr) port_deliver(vm, port, message);
    else if (closing) port_emit_close(vm, port);
    channel_release(channel); // the ready-chain reference
    return true;
}

static bool option_u64(MalVm *vm, MalValue options, const char *name, u64 fallback, u64 *out) {
    MalValue value;
    *out = fallback;
    if (!get_named(vm, options, name, &value)) return false;
    if (mal_value_is_undefined(value)) return true;
    f64 number = mal_value_is_int32(value) ? (f64) mal_value_to_i32(value)
        : mal_value_is_f64(value) ? mal_value_to_f64(value) : -1;
    if (!(number >= 1) || number > 9.0e15) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "worker queue limit must be a positive integer");
        return false;
    }
    *out = (u64) number;
    return true;
}

static bool queue_limits(MalVm *vm, MalValue options, PostingPolicy posting_policy,
    u32 *max_count, u64 *max_bytes, u64 *max_message) {
    if (posting_policy == POST_NODE) {
        *max_count = WORKERS_NODE_MAX_MESSAGES;
        *max_bytes = WORKERS_NODE_MAX_BYTES;
        *max_message = WORKERS_NODE_MAX_BYTES;
        return true;
    }
    u64 count;
    if (!option_u64(vm, options, "maxQueuedMessages", WORKERS_DEFAULT_MAX_MESSAGES, &count) ||
        !option_u64(vm, options, "maxQueuedBytes", WORKERS_DEFAULT_MAX_BYTES, max_bytes) ||
        !option_u64(vm, options, "maxMessageBytes", WORKERS_DEFAULT_MAX_MESSAGE_BYTES, max_message)) {
        return false;
    }
    if (count > UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "maxQueuedMessages is too large");
        return false;
    }
    *max_count = (u32) count;
    return true;
}

// file://<path> with the WHATWG path percent-encode set (plus the characters Node's
// pathToFileURL escapes), matching the compiler's registry hrefs. Existing escapes in
// a URL input and its query/fragment delimiters are kept; a raw path also escapes
// '%', '#' and '?'. Uppercase hex, as URL emits.
typedef enum UrlSet { URL_SET_PATH, URL_SET_QUERY, URL_SET_FRAGMENT, URL_SET_FILE_PATH } UrlSet;

// WHATWG percent-encode sets for a special (file:) URL; URL_SET_FILE_PATH adds what
// Node's pathToFileURL escapes in a raw filesystem path.
static bool url_escapes(unsigned char c, UrlSet set) {
    if (c <= 0x20 || c >= 0x7f || c == '"' || c == '<' || c == '>') return true;
    switch (set) {
    case URL_SET_FRAGMENT: return c == '`';
    case URL_SET_QUERY: return c == '#' || c == '\'';
    case URL_SET_PATH: return c == '#' || c == '?' || c == '`' || c == '{' || c == '}';
    case URL_SET_FILE_PATH:
        return c == '#' || c == '?' || c == '`' || c == '{' || c == '}' || c == '%' || c == '\\';
    }
    return false;
}

static char *url_append(char *out, const char *text, usize length, UrlSet set) {
    static const char hex[] = "0123456789ABCDEF";
    for (usize i = 0; i < length; i++) {
        unsigned char c = (unsigned char) text[i];
        if (url_escapes(c, set)) {
            *out++ = '%';
            *out++ = hex[c >> 4];
            *out++ = hex[c & 15];
        } else {
            *out++ = (char) c;
        }
    }
    return out;
}

static bool ascii_iequal(const char *text, usize length, const char *expected) {
    if (strlen(expected) != length) return false;
    for (usize i = 0; i < length; i++) {
        if (mal_ascii_to_lower((u8) text[i]) != (u8) expected[i]) return false;
    }
    return true;
}

// 1 for a "." segment, 2 for "..", else 0. URL paths also accept %2e spellings.
static int segment_dots(const char *segment, usize length, bool url) {
    if (length == 1 && segment[0] == '.') return 1;
    if (length == 2 && segment[0] == '.' && segment[1] == '.') return 2;
    if (!url) return 0;
    if (ascii_iequal(segment, length, "%2e")) return 1;
    if (ascii_iequal(segment, length, ".%2e") || ascii_iequal(segment, length, "%2e.") ||
        ascii_iequal(segment, length, "%2e%2e")) return 2;
    return 0;
}

// Remove dot segments from an absolute path in place. URL paths keep empty
// segments and end in '/' after a final dot segment; filesystem paths follow
// path.resolve plus pathToFileURL's trailing-separator rule.
static void path_remove_dots(char *path, bool url) {
    usize total = strlen(path);
    bool trailing_separator = total > 0 && path[total - 1] == '/';
    usize length = 0;
    const char *in = path;
    while (*in == '/') {
        const char *segment = in + 1;
        const char *end = strchr(segment, '/');
        if (end == nullptr) end = segment + strlen(segment);
        usize size = (usize) (end - segment);
        bool last = *end == '\0';
        int dots = segment_dots(segment, size, url);
        if (dots == 2) {
            while (length > 0 && path[--length] != '/') {}
        }
        if (dots != 0 || (!url && size == 0)) {
            if (url && last) path[length++] = '/';
        } else {
            memmove(path + length, in, size + 1);
            length += size + 1;
        }
        in = end;
    }
    if (!url && trailing_separator && (length == 0 || path[length - 1] != '/')) path[length++] = '/';
    if (length == 0) path[length++] = '/';
    path[length] = '\0';
}

// pathToFileURL for an absolute POSIX path.
static char *file_url_from_path(const char *path) {
    char *normalized = strdup(path);
    if (normalized == nullptr) return nullptr;
    path_remove_dots(normalized, false);
    usize length = strlen(normalized);
    char *url = malloc(7 + length * 3 + 1);
    if (url != nullptr) {
        memcpy(url, "file://", 7);
        *url_append(url + 7, normalized, length, URL_SET_FILE_PATH) = '\0';
    }
    free(normalized);
    return url;
}

static usize url_scheme_length(const char *text) {
    if (!mal_ascii_is_alpha((u8) text[0])) return 0;
    usize i = 1;
    while (mal_ascii_is_alphanumeric((u8) text[i]) || text[i] == '+' || text[i] == '-' || text[i] == '.') i++;
    return text[i] == ':' ? i : 0;
}

// `new URL(reference, base).href` restricted to file: results, as the compiler
// computes worker entry hrefs. `base` is null or a canonical file: href. Query and
// fragment stay part of the href, so lookup never silently matches another
// entry's pathname. Null for non-file results, a non-local host, or no base.
static char *file_url_resolve(const char *reference, const char *base) {
    usize start = 0;
    usize end = strlen(reference);
    while (start < end && (u8) reference[start] <= 0x20) start++;
    while (end > start && (u8) reference[end - 1] <= 0x20) end--;
    usize base_length = base != nullptr ? strlen(base) : 0;
    // Room for base + '/' + reference before escaping.
    char *work = malloc(base_length + (end - start) + 2);
    if (work == nullptr) return nullptr;
    usize ref_length = 0;
    char *ref = work + base_length + 1;
    for (usize i = start; i < end; i++) {
        if (reference[i] != '\t' && reference[i] != '\n' && reference[i] != '\r') ref[ref_length++] = reference[i];
    }
    ref[ref_length] = '\0';
    // Special URLs treat '\' as a path separator before any query or fragment.
    for (char *p = ref; *p != '\0' && *p != '?' && *p != '#'; p++) {
        if (*p == '\\') *p = '/';
    }
    usize scheme = url_scheme_length(ref);
    const char *rest = ref;
    if (scheme != 0) {
        if (!ascii_iequal(ref, scheme, "file")) {
            free(work);
            return nullptr;
        }
        rest = ref + scheme + 1;
        // "file:x" is relative to a file base; without one it is "file:///x".
        if (base == nullptr && rest[0] != '/') {
            ref[scheme] = '/';
            rest = ref + scheme;
        }
    } else if (base == nullptr) {
        free(work);
        return nullptr;
    }
    const char *base_path = base != nullptr ? base + 7 : "/";
    if (rest[0] == '/' && rest[1] == '/') {
        const char *host = rest + 2;
        usize host_length = strcspn(host, "/?#");
        if (host_length != 0 && !ascii_iequal(host, host_length, "localhost")) {
            free(work);
            return nullptr;
        }
        rest = host + host_length;
        base_path = "/";
    }
    // Assemble the unescaped path + query + fragment into `work`.
    usize length = 0;
    usize base_path_length = strcspn(base_path, "?#");
    if (rest[0] == '/') {
        memmove(work, rest, strlen(rest) + 1);
    } else if (rest[0] == '\0' || rest[0] == '?' || rest[0] == '#') {
        // A query replaces the base query; an empty reference or a fragment keeps it.
        usize keep = rest[0] == '?' ? base_path_length
            : base_path_length + strcspn(base_path + base_path_length, "#");
        memmove(work + keep, rest, strlen(rest) + 1);
        memcpy(work, base_path, keep);
    } else {
        const char *slash = base_path;
        for (const char *p = base_path; p < base_path + base_path_length; p++) {
            if (*p == '/') slash = p;
        }
        length = (usize) (slash - base_path) + 1;
        memmove(work + length, rest, strlen(rest) + 1);
        memcpy(work, base_path, length);
    }
    if (work[0] != '/') {
        memmove(work + 1, work, strlen(work) + 1);
        work[0] = '/';
    }
    usize path_length = strcspn(work, "?#");
    char *suffix = strdup(work + path_length);
    work[path_length] = '\0';
    char *url = nullptr;
    if (suffix != nullptr) {
        path_remove_dots(work, true);
        url = malloc(7 + (strlen(work) + strlen(suffix)) * 3 + 1);
    }
    if (url != nullptr) {
        memcpy(url, "file://", 7);
        char *out = url_append(url + 7, work, strlen(work), URL_SET_PATH);
        usize query_length = strcspn(suffix, "#");
        if (query_length > 0) {
            *out++ = '?';
            out = url_append(out, suffix + 1, query_length - 1, URL_SET_QUERY);
        }
        if (suffix[query_length] == '#') {
            *out++ = '#';
            out = url_append(out, suffix + query_length + 1, strlen(suffix + query_length + 1),
                URL_SET_FRAGMENT);
        }
        *out = '\0';
    }
    free(suffix);
    free(work);
    return url;
}

static char *canonical_href(MalVm *vm, MalValue specifier) {
    MalValue href = specifier;
    if (mal_value_is_object(specifier)) {
        UrlRecord *url = url_record(specifier);
        if (url != nullptr) return strdup(url->entry->href);
        if (!get_named(vm, specifier, "href", &href)) return nullptr;
    }
    char *text = value_to_cstring(href);
    if (text == nullptr) {
        if (!thrown(vm)) throw_type(vm, "worker entry must be a registered URL or absolute path");
        return nullptr;
    }
    // Node accepts an absolute filesystem path for a file entry (pathToFileURL).
    char *url = text[0] == '/' ? file_url_from_path(text)
        : url_scheme_length(text) != 0 ? file_url_resolve(text, nullptr)
        : nullptr;
    if (url == nullptr) return text;
    free(text);
    return url;
}

static MalValue url_descriptor_for(MalVm *vm, MalWorkerDomain *domain, const MalWorkerEntry *entry) {
    Isolate *iso = g_isolate;
    urls_prune(iso);
    for (UrlRecord *url = iso->urls; url != nullptr; url = url->next) {
        if (url->entry == entry) return mal_value_to_weak_ref_object(url->weak_descriptor)->target;
    }
    UrlRecord *record = calloc(1, sizeof(UrlRecord));
    if (record == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "out of memory");
        return mal_value_new_undefined();
    }
    MalValue descriptor = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    MalRootSpan root;
    mal_gc_root(&root, &descriptor, 1);
    mal_intrinsic_define_data(vm, mal_value_to_object(descriptor), (const byte *) "href",
        str_value(vm, entry->href), MAL_PROPERTY_ENUMERABLE);
    mal_object_set_integrity_level(mal_value_to_object(descriptor), true);
    // The registry must not pin every old generation in a long-lived isolate.
    MalWeakRefObject *weak = mal_heap_alloc(&vm->heap, sizeof(MalWeakRefObject), MAL_HEAP_WEAK_REF_OBJECT);
    mal_object_init(&vm->heap, &weak->object, MAL_HEAP_WEAK_REF_OBJECT, nullptr);
    weak->target = descriptor;
    record->weak_descriptor = mal_value_from_weak_ref_object(weak);
    record->entry = entry;
    record->domain = domain;
    mal_worker_domain_retain(domain);
    record->next = iso->urls;
    iso->urls = record;
    mal_gc_unroot(&root);
    return descriptor;
}

// Resolve `specifier` against `base` (file URLs only) and return the registered
// entry's frozen descriptor. Unregistered entries throw: workers are static.
static MalValue create_worker_url(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    char *specifier = argc > 0 ? value_to_cstring(args[0]) : nullptr;
    char *base = argc > 1 ? canonical_href(vm, args[1]) : nullptr;
    if (thrown(vm) || specifier == nullptr) {
        free(specifier);
        free(base);
        if (!thrown(vm)) throw_type(vm, "createWorkerUrl: specifier must be a string");
        return mal_value_new_undefined();
    }
    // A non-file base resolves nothing the compiler could have registered.
    bool file_base = base != nullptr && strncmp(base, "file://", 7) == 0;
    char *resolved = base == nullptr || file_base ? file_url_resolve(specifier, base) : nullptr;
    free(specifier);
    free(base);
    const MalWorkerEntry *entry = domain_lookup(g_isolate->domain, resolved);
    free(resolved);
    if (entry == nullptr) {
        throw_type(vm, "createWorkerUrl: entry is not a statically registered worker module");
        return mal_value_new_undefined();
    }
    return url_descriptor_for(vm, g_isolate->domain, entry);
}

i32 mal_workers_module_function(MalVm *vm, MalValue descriptor) {
    UrlRecord *url = url_record(descriptor);
    if (g_isolate == nullptr || g_isolate->vm != vm || url == nullptr ||
        url->domain != g_isolate->domain) return 0;
    return url->entry->module_function;
}

i32 mal_workers_resolve_module(MalVm *vm, const MalRuntimeImage *image, const char *specifier) {
    if (g_isolate == nullptr || g_isolate->vm != vm || g_isolate->domain == nullptr) return 0;
    char *href = specifier[0] == '/' ? file_url_from_path(specifier) : file_url_resolve(specifier, nullptr);
    const MalWorkerEntry *entry = domain_lookup(g_isolate->domain, href);
    free(href);
    return entry != nullptr && entry->image == image ? entry->module_function : 0;
}

static MalValue capabilities_function(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    MalValue result = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    MalObject *object = mal_value_to_object(result);
    mal_intrinsic_define_data(vm, object, (const byte *) "threads", mal_value_new_boolean(true), MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, object, (const byte *) "sharedMemory", mal_value_new_boolean(true), MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, object, (const byte *) "parallelism",
        mal_value_from_i32((i32) workers_parallelism()), MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, object, (const byte *) "maxWorkers",
        mal_value_from_i32((i32) workers_max()), MAL_PROPERTY_ENUMERABLE);
    mal_object_set_integrity_level(object, true);
    mal_gc_unroot(&root);
    return result;
}

static bool option_named(MalVm *vm, MalValue options, const char *first, const char *second, MalValue *out) {
    if (!get_named(vm, options, first, out)) return false;
    if (mal_value_is_undefined(*out) && second != nullptr) return get_named(vm, options, second, out);
    return true;
}

// new Worker(url, options), raw or Node-flavoured.
static bool option_is_empty_list(MalVm *vm, MalValue value, bool *empty) {
    *empty = mal_value_is_undefined(value);
    if (*empty || !mal_value_is_array_object(value)) return true;
    MalValue length;
    if (!get_named(vm, value, "length", &length)) return false;
    *empty = mal_value_is_int32(length) && mal_value_to_i32(length) == 0;
    return true;
}

// Node options whose effect this runtime cannot provide are rejected, not ignored.
// Neutral defaults (undefined, [], false, a resourceLimits object without limits)
// pass so pools that forward their own defaults keep working.
static bool node_options_supported(MalVm *vm, MalValue options) {
    static const char *const lists[] = {"execArgv", "argv"};
    for (usize i = 0; i < countof(lists); i++) {
        MalValue value;
        bool empty;
        if (!get_named(vm, options, lists[i], &value) || !option_is_empty_list(vm, value, &empty)) return false;
        if (!empty) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                i == 0 ? "Worker execArgv is not supported" : "Worker argv is not supported");
            return false;
        }
    }
    static const char *const flags[] = {"stdin", "stdout", "stderr", "eval"};
    for (usize i = 0; i < countof(flags); i++) {
        MalValue value;
        if (!get_named(vm, options, flags[i], &value)) return false;
        if (mal_value_is_truthy(value)) {
            char message[64];
            snprintf(message, sizeof(message), "Worker option %s is not supported", flags[i]);
            throw_type(vm, message);
            return false;
        }
    }
    MalValue limits;
    if (!get_named(vm, options, "resourceLimits", &limits)) return false;
    static const char *const limit_names[] = {
        "maxOldGenerationSizeMb", "maxYoungGenerationSizeMb", "codeRangeSizeMb", "stackSizeMb"};
    for (usize i = 0; i < countof(limit_names); i++) {
        MalValue value;
        if (!get_named(vm, limits, limit_names[i], &value)) return false;
        if (!mal_value_is_undefined(value)) {
            throw_type(vm, "Worker resourceLimits are not supported");
            return false;
        }
    }
    return true;
}

static bool worker_heap_limit(MalVm *vm, MalValue options, usize *out) {
    MalValue value;
    if (!get_named(vm, options, "maxHeapBytes", &value)) return false;
    if (mal_value_is_undefined(value)) return true;
    f64 bytes = mal_value_is_int32(value) ? (f64) mal_value_to_i32(value)
        : mal_value_is_f64(value) ? mal_value_to_f64(value) : -1;
    if (!(bytes >= 1 && bytes <= 9007199254740991.0 && bytes < (f64) SIZE_MAX) ||
        (f64) (usize) bytes != bytes) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "maxHeapBytes must be a positive safe integer within the address space");
        return false;
    }
    *out = (usize) bytes;
    return true;
}

static MalValue worker_construct_entry(MalVm *vm, const MalValue *args, i32 argc, bool node,
    MalWorkerDomain *domain, const MalWorkerEntry *entry, ApplicationLaunch *application) {
    Isolate *iso = g_isolate;
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue data = mal_value_new_undefined();
    MalValue transfer = mal_value_new_undefined();
    MalValue name = mal_value_new_undefined();
    MalValue env = mal_value_new_undefined();
    u32 max_count;
    u64 max_bytes, max_message;
    usize max_heap_bytes = 0;
    if (!option_named(vm, options, node ? "workerData" : "data", nullptr, &data) ||
        !option_named(vm, options, node ? "transferList" : "transfer", nullptr, &transfer) ||
        !get_named(vm, options, "name", &name) || !get_named(vm, options, "env", &env) ||
        !queue_limits(vm, options, node ? POST_NODE : POST_TRANSACTIONAL,
            &max_count, &max_bytes, &max_message) ||
        !(node ? node_options_supported(vm, options) : worker_heap_limit(vm, options, &max_heap_bytes))) {
        return mal_value_new_undefined();
    }
    if (application != nullptr && !mal_value_is_undefined(name) && !mal_value_is_string(name)) {
        throw_type(vm, "application name must be a string");
        return mal_value_new_undefined();
    }
    if (node && !mal_value_is_undefined(env)) {
        // Each isolate has its own process.env, so neither a copied map nor SHARE_ENV's
        // live sharing can be honored.
        MalValue module = vm->intrinsics[MAL_INTRINSIC_NODE_WORKER_THREADS_MODULE];
        MalValue share = mal_value_new_undefined();
        if (mal_value_is_object(module) && !get_named(vm, module, "SHARE_ENV", &share)) return mal_value_new_undefined();
        throw_type(vm, mal_value_is_symbol(env) && env == share ? "Worker env SHARE_ENV is not supported"
            : "Worker env is not supported");
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(transfer) && !mal_value_is_array_object(transfer)) {
        throw_type(vm, "transfer list must be an array");
        return mal_value_new_undefined();
    }
    u32 live = atomic_fetch_add_explicit(&g_live_workers, 1, memory_order_acq_rel);
    if (live >= workers_max()) {
        atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "worker thread limit reached");
        return mal_value_new_undefined();
    }
    // The startup message takes the process quota exactly when the worker's posts do.
    bool charged = !node;
    if (charged && !process_reserve_message()) {
        atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
        throw_admission_error(vm, ADMIT_PROCESS_FULL);
        return mal_value_new_undefined();
    }
    MalSerializeLimits limits = {.max_bytes = max_message, .max_objects = 0};
    const char *error = nullptr;
    // Node clones workerData and environmentData in one startup message, in that order.
    bool with_environment = node && mal_value_is_map_object(iso->environment_data) &&
        mal_map_object_size(mal_value_to_map_object(iso->environment_data)) > 0;
    MalValue payload[] = {data, iso->environment_data, data};
    MalRootSpan payload_root;
    mal_gc_root(&payload_root, payload, countof(payload));
    if (with_environment) {
        payload[2] = mal_value_from_array_object(mal_array_object_new_from_values(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), payload, 2));
    }
    MalSerializedValue *snapshot = mal_serialize(vm, payload[2], transfer, &limits, &g_hooks, &error);
    mal_gc_unroot(&payload_root);
    if (snapshot == nullptr) {
        if (charged) process_release_message();
        atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
        if (!thrown(vm)) throw_clone_error(vm, error, "could not clone workerData");
        return mal_value_new_undefined();
    }
    u64 data_bytes = mal_serialized_value_size(snapshot);
    AdmitResult admission = data_bytes > max_message ? ADMIT_TOO_LARGE
        : !charged || process_admit_bytes(data_bytes) ? ADMIT_OK : ADMIT_PROCESS_BYTES;
    if (admission != ADMIT_OK) {
        mal_serialized_value_release(snapshot);
        if (charged) process_release_message();
        atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
        throw_admission_error(vm, admission);
        return mal_value_new_undefined();
    }
    WorkerThread *thread = calloc(1, sizeof(WorkerThread));
    Channel *channel = thread != nullptr ? channel_new(max_count, max_bytes, max_message,
        node ? POST_NODE : POST_TRANSACTIONAL) : nullptr;
    MalSharedWaitInterrupt *interrupt = channel != nullptr ? mal_shared_wait_interrupt_new() : nullptr;
    WorkerRecord *worker = interrupt != nullptr ? calloc(1, sizeof(WorkerRecord)) : nullptr;
    WorkerEmitter *emitter = worker != nullptr ? calloc(1, sizeof(WorkerEmitter)) : nullptr;
    if (emitter == nullptr) {
        free(worker);
        worker = nullptr;
    }
    if (worker == nullptr) {
        atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
        if (interrupt != nullptr) mal_shared_wait_interrupt_free(interrupt);
        if (channel != nullptr) {
            channel_release(channel);
            channel_release(channel);
        }
        free(thread);
        mal_serialized_value_release(snapshot);
        if (charged) {
            process_release_bytes(data_bytes);
            process_release_message();
        }
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Worker: out of memory");
        return mal_value_new_undefined();
    }
    atomic_init(&thread->refcount, 2); // parent record + thread body
    thread->id = atomic_fetch_add_explicit(&g_next_thread_id, 1, memory_order_relaxed);
    thread->entry = entry;
    thread->domain = domain;
    mal_worker_domain_retain(domain);
    thread->application = application;
    thread->node = node;
    if (application != nullptr) atomic_fetch_add_explicit(&application->refs, 1, memory_order_relaxed);
    thread->retain_listeners = application != nullptr ? application->retain_listeners
                                                      : mal_host(vm) != nullptr && mal_host(vm)->retain_listeners;
    thread->name = value_to_cstring(name);
    channel->side[0].worker_batch = !node;
    channel->side[1].worker_batch = !node;
    thread->child_endpoint = &channel->side[1];
    thread->data = snapshot;
    thread->data_bytes = charged ? data_bytes : 0;
    thread->data_has_environment = with_environment;
    thread->max_heap_bytes = max_heap_bytes;
    thread->interrupt = interrupt;
    thread->parent = iso->owner;
    owner_retain(iso->owner);
    pthread_mutex_init(&thread->mutex, nullptr);
    pthread_cond_init(&thread->start_cond, nullptr);

    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue proto = node ? iso->node_worker_prototype : iso->worker_prototype;
    MalEventTargetObject *wrapper = mal_event_target_object_new(&vm->heap, mal_value_to_object(proto));
    wrapper->native = emitter;
    wrapper->native_ops = &g_worker_ops;
    emitter->record = worker;
    worker->emitter = emitter;
    roots[0] = mal_value_from_object(&wrapper->object);
    roots[1] = port_wrapper_new(vm, &channel->side[0]);
    roots[2] = promise_new(vm);
    roots[3] = promise_new(vm);
    worker->wrapper = roots[0];
    worker->port = roots[1];
    worker->ready = roots[2];
    worker->closed = roots[3];
    roots[4] = application != nullptr ? promise_new(vm) : mal_value_new_undefined();
    worker->application_ready = roots[4];
    worker->terminations = mal_value_new_undefined();
    worker->thread = thread;
    worker->node = node;
    worker->referenced = true;
    worker->next = iso->workers;
    iso->workers = worker;
    PortRecord *port = port_record(roots[1]);
    if (port == nullptr) {
        // port_wrapper_new threw; nothing was spawned or committed.
        worker_unlink(iso, worker);
        channel_close(channel);
        channel_release(channel);
        channel_release(channel);
        owner_release(thread->parent);
        thread->parent = nullptr;
        atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
        worker_thread_release(thread);
        worker_thread_release(thread);
        free(worker);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (node) port_edge_store(port, &port->forward, roots[0]);
    // The parent port starts immediately; Worker events need no explicit start.
    port_start(vm, port);

    pthread_attr_t attributes;
    pthread_attr_init(&attributes);
    pthread_attr_setstacksize(&attributes, WORKERS_STACK_BYTES);
    mal_isolate_thread_starting();
    int spawn = pthread_create(&thread->thread, &attributes, worker_thread_main, thread);
    pthread_attr_destroy(&attributes);
    if (spawn != 0) {
        mal_isolate_thread_joined();
        // Nothing was committed: the transfer list stays attached to the sender.
        worker_unlink(iso, worker);
        port_close_record(vm, port);
        channel_release(channel); // child handle
        owner_release(thread->parent);
        thread->parent = nullptr;
        atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
        worker_thread_release(thread);
        worker_thread_release(thread);
        worker_record_free(worker);
        mal_gc_unroot(&root);
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "could not start worker thread");
        return mal_value_new_undefined();
    }
    // Commit transfers before the worker may deserialize, then release the gate.
    bool committed = mal_serialize_commit(vm, snapshot);
    pthread_mutex_lock(&thread->mutex);
    if (!committed) {
        // Uncommitted descriptors hold sender records, so release them here, not on the thread.
        thread->data = nullptr;
        thread->start_cancelled = true;
    }
    thread->start_released = true;
    pthread_cond_signal(&thread->start_cond);
    pthread_mutex_unlock(&thread->mutex);
    if (!committed) {
        // The cancelled thread closes the child side and posts an exit nobody claims.
        pthread_join(thread->thread, nullptr);
        mal_isolate_thread_joined();
        worker_unlink(iso, worker);
        port_close_record(vm, port);
        atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
        worker_thread_release(thread);
        worker_record_free(worker);
        error = nullptr;
        mal_serialized_value_validate(vm, snapshot, &error);
        mal_serialized_value_release(snapshot);
        mal_gc_unroot(&root);
        throw_clone_error(vm, error, "could not clone workerData");
        return mal_value_new_undefined();
    }
    worker_update_work(vm, worker);

    MalObject *object = mal_value_to_object(roots[0]);
    if (node) {
        mal_intrinsic_define_data(vm, object, (const byte *) "threadId",
            mal_value_from_i32((i32) thread->id), MAL_PROPERTY_ENUMERABLE);
    } else {
        mal_intrinsic_define_data(vm, object, (const byte *) "id", mal_value_from_i32((i32) thread->id), MAL_PROPERTY_ENUMERABLE);
        mal_intrinsic_define_data(vm, object, (const byte *) "ready", roots[2], MAL_PROPERTY_ENUMERABLE);
        mal_intrinsic_define_data(vm, object, (const byte *) "closed", roots[3], MAL_PROPERTY_ENUMERABLE);
        if (application != nullptr) mal_intrinsic_define_data(vm, object, (const byte *) "applicationReady", roots[4], MAL_PROPERTY_ENUMERABLE);
        mal_intrinsic_define_data(vm, object, (const byte *) "port", roots[1], MAL_PROPERTY_ENUMERABLE);
    }
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

static MalValue worker_construct(MalVm *vm, const MalValue *args, i32 argc, MalValue new_target, bool node) {
    if (mal_value_is_undefined(new_target)) {
        throw_type(vm, "Class constructor Worker cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    char *href = canonical_href(vm, argc > 0 ? args[0] : mal_value_new_undefined());
    if (href == nullptr) return mal_value_new_undefined();
    UrlRecord *url = argc > 0 ? url_record(args[0]) : nullptr;
    MalWorkerDomain *domain = url != nullptr ? url->domain : g_isolate->domain;
    const MalWorkerEntry *entry = url != nullptr ? url->entry : domain_lookup(domain, href);
    free(href);
    if (entry == nullptr) {
        throw_type(vm, "Worker entry is not a statically registered worker module");
        return mal_value_new_undefined();
    }
    // Option getters may install another domain before admission commits.
    mal_worker_domain_retain(domain);
    MalValue result = worker_construct_entry(vm, args, argc, node, domain, entry, nullptr);
    mal_worker_domain_release(domain);
    return result;
}

static MalValue worker_construct_raw(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) callee;
    return worker_construct(vm, args, argc, new_target, false);
}

static MalValue worker_construct_node(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) callee;
    return worker_construct(vm, args, argc, new_target, true);
}

static WorkerRecord *this_worker(MalVm *vm, MalValue receiver) {
    WorkerRecord *worker = worker_record(receiver);
    if (worker == nullptr) throw_type(vm, "receiver is not a live Worker");
    return worker;
}

static MalValue worker_terminate(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    WorkerRecord *worker = worker_record(receiver);
    if (worker != nullptr) {
        worker->referenced = true;
        worker_update_work(vm, worker);
    }
    if (worker != nullptr && !worker->node) {
        // Raw terminate() is idempotent: every call observes the one exit record.
        worker_request_terminate(worker->thread);
        return worker->closed;
    }
    if (worker == nullptr) {
        // Joined: the record is gone but the raw wrapper's immutable `closed` keeps the
        // exit record. A joined Node worker resolves undefined, as Node does after 'exit'.
        MalValue closed;
        if (!get_named(vm, receiver, "closed", &closed)) return mal_value_new_undefined();
        if (mal_value_is_promise_object(closed)) return closed;
        MalValue settled = promise_new(vm);
        mal_promise_fulfill(vm, mal_value_to_promise_object(settled), mal_value_new_undefined());
        return settled;
    }
    MalValue promise = promise_new(vm);
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    if (!mal_value_is_object(worker->terminations)) {
        worker->terminations = mal_value_from_object(&mal_array_object_new(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]))->object);
    }
    MalValue length_value;
    i32 length = 0;
    if (get_named(vm, worker->terminations, "length", &length_value) && mal_value_is_int32(length_value)) {
        length = mal_value_to_i32(length_value);
    }
    mal_vm_set_property(vm, worker->terminations, mal_key_index((u32) length), promise, worker->terminations);
    worker_request_terminate(worker->thread);
    mal_gc_unroot(&root);
    return promise;
}

static MalValue worker_post_message(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    WorkerRecord *worker = this_worker(vm, receiver);
    if (worker == nullptr) return mal_value_new_undefined();
    PortRecord *port = port_record(worker->port);
    if (port == nullptr || port->endpoint == nullptr) return mal_value_new_undefined();
    MalValue transfer = transfer_argument(vm, args, argc);
    if (thrown(vm)) return mal_value_new_undefined();
    endpoint_post(vm, port, argc > 0 ? args[0] : mal_value_new_undefined(), transfer);
    return mal_value_new_undefined();
}

static MalValue worker_set_referenced(MalVm *vm, MalValue receiver, bool referenced) {
    WorkerRecord *worker = worker_record(receiver);
    if (worker == nullptr) return receiver;
    worker->referenced = referenced;
    PortRecord *port = port_record(worker->port);
    if (port != nullptr) {
        port->referenced = referenced;
        port_update_work(vm, port);
    }
    worker_update_work(vm, worker);
    return receiver;
}

static MalValue worker_ref(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return worker_set_referenced(vm, receiver, true);
}

static MalValue worker_unref(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    return worker_set_referenced(vm, receiver, false);
}

static MalValue worker_has_ref(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) new_target; (void) callee;
    WorkerRecord *worker = worker_record(receiver);
    return mal_value_new_boolean(worker != nullptr && worker->holds_work);
}

static MalValue define_constructor(MalVm *vm, const char *name, i32 arity, MalNativeFunctionCallback callback,
    MalValue prototype) {
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) name), arity, callback);
    mal_native_function_object_set_constructor(constructor);
    MalValue value = mal_value_from_native_function_object(constructor);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    mal_intrinsic_define_data(vm, mal_value_to_object(value), (const byte *) "prototype", prototype, MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(prototype), (const byte *) "constructor", value,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return value;
}

static void define_method(MalVm *vm, MalObject *object, const char *name, i32 arity,
    MalNativeFunctionCallback callback) {
    mal_intrinsic_define_method_n(vm, object, (const byte *) name, arity, callback);
}

static void define_emitter_methods(MalVm *vm, MalObject *prototype) {
    define_method(vm, prototype, "on", 2, emitter_on);
    define_method(vm, prototype, "addListener", 2, emitter_on);
    define_method(vm, prototype, "once", 2, emitter_once);
    define_method(vm, prototype, "prependListener", 2, emitter_prepend);
    define_method(vm, prototype, "prependOnceListener", 2, emitter_prepend_once);
    define_method(vm, prototype, "off", 2, emitter_remove);
    define_method(vm, prototype, "removeListener", 2, emitter_remove);
    define_method(vm, prototype, "removeAllListeners", 1, emitter_remove_all);
    define_method(vm, prototype, "emit", 1, emitter_emit);
    define_method(vm, prototype, "listenerCount", 1, emitter_listener_count);
}

static MalValue prototype_new(MalVm *vm) {
    MalValue event_target = vm->intrinsics[MAL_INTRINSIC_EVENT_TARGET_PROTOTYPE];
    MalObject *parent = mal_value_is_object(event_target) ? mal_value_to_object(event_target)
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    return mal_value_from_object(mal_object_new(&vm->heap, parent));
}

static void workers_cleanup(MalVm *vm) {
    mal_workers_shutdown(vm);
}

static void define_port_methods(MalVm *vm, MalObject *prototype, PostingPolicy posting_policy) {
    define_method(vm, prototype, "postMessage", 1, port_post_message);
    if (posting_policy == POST_TRANSACTIONAL) {
        define_method(vm, prototype, "_discard", 1, port_discard_method);
        define_method(vm, prototype, "_forward", 1, port_forward_method);
    }
    define_method(vm, prototype, "start", 0, port_start_method);
    define_method(vm, prototype, "close", 0, port_close_method);
    define_method(vm, prototype, "ref", 0, port_ref_method);
    define_method(vm, prototype, "unref", 0, port_unref_method);
    define_method(vm, prototype, "hasRef", 0, port_has_ref_method);
    define_emitter_methods(vm, prototype);
    mal_intrinsic_define_accessor_n(vm, prototype, name_key(vm, "onmessage"),
        (const byte *) "get onmessage", 0, port_onmessage_get,
        (const byte *) "set onmessage", 1, port_onmessage_set,
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_accessor_n(vm, prototype, name_key(vm, "onmessageerror"),
        (const byte *) "get onmessageerror", 0, port_onmessageerror_get,
        (const byte *) "set onmessageerror", 1, port_onmessageerror_set,
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
}

bool mal_workers_install(MalVm *vm) {
    if (g_isolate != nullptr) return g_isolate->vm == vm;
    MalHost *host = mal_host(vm);
    if (host == nullptr) return false;
    // Ports and workers are EventTargets even when the program names no event class.
    if (mal_web_events_ensure(vm) == nullptr) return false;
    Isolate *iso = calloc(1, sizeof(Isolate));
    Owner *owner = owner_new(&host->reactor);
    if (iso == nullptr || owner == nullptr || !mal_vm_register_runtime_cleanup(vm, workers_cleanup)) {
        free(iso);
        owner_release(owner);
        return false;
    }
    iso->vm = vm;
    iso->owner = owner;
    iso->domain = g_self_thread != nullptr ? g_self_thread->domain : startup_domain_acquire();
    if (g_self_thread != nullptr) mal_worker_domain_retain(iso->domain);
    MalValue undefined = mal_value_new_undefined();
    iso->port_prototype = iso->worker_prototype = iso->node_worker_prototype = undefined;
    iso->node_port_prototype = iso->node_port_constructor = iso->node_channel_constructor = undefined;
    iso->broadcast_prototype = iso->broadcast_constructor = undefined;
    iso->port_constructor = iso->channel_constructor = iso->worker_constructor = undefined;
    iso->node_worker_constructor = iso->receive_function = iso->capabilities_function = undefined;
    iso->create_url_function = undefined;
    iso->parent_port = mal_value_new_null();
    iso->worker_data = undefined;
    iso->uncloneable = iso->untransferable = iso->environment_data = undefined;
    iso->self = g_self_thread;
    g_isolate = iso;
    mal_gc_register_root_source(workers_scan_roots, nullptr);
    mal_host_register_macrotask_drain(workers_drain, nullptr, MAL_HOST_DRAIN_PRIVATE);
    mal_host_set_poll_drain(workers_poll_drain);

    iso->port_prototype = prototype_new(vm);
    define_port_methods(vm, mal_value_to_object(iso->port_prototype), POST_TRANSACTIONAL);
    iso->node_port_prototype = prototype_new(vm);
    define_port_methods(vm, mal_value_to_object(iso->node_port_prototype), POST_NODE);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    iso->port_constructor = define_constructor(vm, "MessagePort", 0, new_message_port_illegal, iso->port_prototype);
    iso->node_port_constructor = define_constructor(vm, "MessagePort", 0, new_message_port_illegal, iso->node_port_prototype);
    MalValue channel_prototype = mal_value_from_object(mal_intrinsic_new_object(vm));
    iso->worker_prototype = channel_prototype; // rooted until replaced below
    iso->channel_constructor = define_constructor(vm, "MessageChannel", 0, channel_construct, channel_prototype);
    channel_prototype = mal_value_from_object(mal_intrinsic_new_object(vm));
    iso->worker_prototype = channel_prototype;
    iso->node_channel_constructor = define_constructor(vm, "MessageChannel", 0, node_channel_construct, channel_prototype);

    iso->worker_prototype = prototype_new(vm);
    MalObject *worker_proto = mal_value_to_object(iso->worker_prototype);
    mal_intrinsic_define_method_n(vm, worker_proto, (const byte *) "terminate", 0, worker_terminate);
    define_method(vm, worker_proto, "ref", 0, worker_ref);
    define_method(vm, worker_proto, "unref", 0, worker_unref);
    mal_intrinsic_define_method_n(vm, worker_proto, (const byte *) "hasRef", 0, worker_has_ref);
    iso->worker_constructor = define_constructor(vm, "Worker", 1, worker_construct_raw, iso->worker_prototype);

    iso->node_worker_prototype = prototype_new(vm);
    MalObject *node_proto = mal_value_to_object(iso->node_worker_prototype);
    mal_intrinsic_define_method_n(vm, node_proto, (const byte *) "terminate", 0, worker_terminate);
    mal_intrinsic_define_method_n(vm, node_proto, (const byte *) "postMessage", 1, worker_post_message);
    define_method(vm, node_proto, "ref", 0, worker_ref);
    define_method(vm, node_proto, "unref", 0, worker_unref);
    mal_intrinsic_define_method_n(vm, node_proto, (const byte *) "hasRef", 0, worker_has_ref);
    define_emitter_methods(vm, node_proto);
    iso->node_worker_constructor = define_constructor(vm, "Worker", 1, worker_construct_node, iso->node_worker_prototype);

    iso->receive_function = mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) "receiveMessageOnPort"), 1,
        receive_message_on_port));
    iso->capabilities_function = mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) "capabilities"), 0,
        capabilities_function));
    iso->create_url_function = mal_value_from_native_function_object(mal_native_function_object_new_arity(
        &vm->heap, function_prototype, mal_intrinsic_ascii(vm, (const byte *) "createWorkerUrl"), 2,
        create_worker_url));

    if (iso->self != nullptr) {
        Endpoint *endpoint = iso->self->child_endpoint;
        iso->self->child_endpoint = nullptr;
        iso->parent_port = port_wrapper_new(vm, endpoint);
    }
    return true;
}

bool mal_workers_bind_domain(MalVm *vm, MalWorkerDomain *domain) {
    if (!mal_workers_install(vm)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "Worker domain requires an attached host and its own isolate mutator");
        return false;
    }
    if (thrown(vm)) return false;
    urls_prune(g_isolate);
    mal_worker_domain_retain(domain);
    MalWorkerDomain *previous = g_isolate->domain;
    g_isolate->domain = domain;
    mal_worker_domain_release(previous);
    return true;
}

MalValue mal_workers_worker_data(MalVm *vm) {
    Isolate *iso = g_isolate;
    if (iso == nullptr || iso->worker_data_ready) return iso != nullptr ? iso->worker_data : mal_value_new_undefined();
    iso->worker_data_ready = true;
    if (iso->self == nullptr || iso->self->data == nullptr) {
        iso->worker_data = mal_value_new_null();
        return iso->worker_data;
    }
    MalValue value = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    if (!mal_deserialize_take(vm, iso->self->data, &g_hooks, &value)) value = mal_value_new_undefined();
    else mal_workers_adopt_transferred(vm, iso->self->data);
    if (iso->self->data_has_environment && mal_value_is_array_object(value)) {
        MalValue environment = mal_value_new_undefined();
        if (mal_vm_get_property(vm, value, mal_key_index(1), &environment) &&
            mal_value_is_map_object(environment)) {
            iso->environment_data = environment;
        }
        if (!mal_vm_get_property(vm, value, mal_key_index(0), &value)) value = mal_value_new_undefined();
    }
    worker_data_release(iso->self);
    iso->worker_data = value;
    mal_gc_unroot(&root);
    return value;
}

MalValue mal_workers_environment_data(MalVm *vm) {
    if (!mal_workers_install(vm)) return mal_value_new_undefined();
    // An inherited copy arrives with workerData, so decode that first.
    if (!mal_workers_is_application()) mal_workers_worker_data(vm);
    Isolate *iso = g_isolate;
    if (!mal_value_is_map_object(iso->environment_data)) {
        iso->environment_data = mal_value_from_map_object(mal_map_object_new(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE])));
    }
    return iso->environment_data;
}

MalValue mal_workers_parent_port(MalVm *vm) {
    (void) vm;
    return g_isolate != nullptr ? g_isolate->parent_port : mal_value_new_null();
}

MalValue mal_workers_node_worker_constructor(MalVm *vm) {
    (void) vm;
    return g_isolate != nullptr ? g_isolate->node_worker_constructor : mal_value_new_undefined();
}

MalValue mal_workers_node_message_channel_constructor(MalVm *vm) {
    (void) vm;
    return g_isolate != nullptr ? g_isolate->node_channel_constructor : mal_value_new_undefined();
}

MalValue mal_workers_node_message_port_constructor(MalVm *vm) {
    (void) vm;
    return g_isolate != nullptr ? g_isolate->node_port_constructor : mal_value_new_undefined();
}

MalValue mal_workers_node_broadcast_channel_constructor(MalVm *vm) {
    if (g_isolate == nullptr) return mal_value_new_undefined();
    // Defined on first request, so only programs that name BroadcastChannel link it.
    if (mal_value_is_undefined(g_isolate->broadcast_constructor)) broadcast_install(vm);
    return g_isolate->broadcast_constructor;
}

MalValue mal_workers_receive_message_function(MalVm *vm) {
    (void) vm;
    return g_isolate != nullptr ? g_isolate->receive_function : mal_value_new_undefined();
}

void mal_workers_shutdown(MalVm *vm) {
    // A worker can be waiting for a native callback to finish on this isolate.
    if (vm->ffi_callbacks_shutdown != nullptr) vm->ffi_callbacks_shutdown(vm);
    Isolate *iso = g_isolate;
    if (iso == nullptr || iso->vm != vm) return;
    // Children first: terminate, then join each (their final posts may race the
    // mailbox teardown below and only drop references).
    for (WorkerRecord *worker = iso->workers; worker != nullptr; worker = worker->next) {
        worker_request_terminate(worker->thread);
    }
    while (iso->workers != nullptr) {
        WorkerRecord *worker = iso->workers;
        iso->workers = worker->next;
        pthread_join(worker->thread->thread, nullptr);
        mal_isolate_thread_joined();
        atomic_fetch_sub_explicit(&g_live_workers, 1, memory_order_acq_rel);
        if (worker->holds_work) mal_reactor_release_work(isolate_reactor(vm));
        worker_thread_release(worker->thread);
        worker_record_free(worker);
    }
    Owner *owner = iso->owner;
    short_lock(&owner->mutex);
    owner->reactor = nullptr;
    Endpoint *ready = owner->ready.head;
    if (owner->ready.tail != nullptr) owner->ready.tail->ready_next = owner->worker_ready.head;
    else ready = owner->worker_ready.head;
    WorkerThread *events = owner->events_head;
    Message *broadcast = owner->broadcast_head;
    owner->broadcast_head = owner->broadcast_tail = nullptr;
    owner->ready = (ReadyEndpoints) {0};
    owner->worker_ready = (ReadyEndpoints) {0};
    owner->events_head = nullptr;
    pthread_mutex_unlock(&owner->mutex);
    while (ready != nullptr) {
        Endpoint *next = ready->ready_next;
        ready->ready_queued = false;
        channel_release(ready->channel);
        ready = next;
    }
    while (broadcast != nullptr) {
        Message *next = broadcast->next;
        Channel *target = ((BroadcastDelivery *) broadcast)->target;
        message_free(broadcast);
        channel_release(target);
        broadcast = next;
    }
    while (events != nullptr) {
        WorkerThread *next = events->event_next;
        worker_thread_release(events);
        events = next;
    }
    while (iso->inbox_head != nullptr) {
        PortRecord *port = iso->inbox_head;
        iso->inbox_head = port->inbox_next;
        port->inbox_next = nullptr;
        port->inbox_listed = false;
        port_record_release(port);
    }
    iso->inbox_tail = nullptr;
    while (iso->ports != nullptr) {
        PortRecord *port = iso->ports;
        iso->ports = port->next;
        if (port->endpoint != nullptr) {
            port_return_inbox(port);
            Channel *channel = port->endpoint->channel;
            if (port->broadcast) broadcast_leave(port->broadcast_member);
            channel_close(channel);
            endpoint_bind(port->endpoint, nullptr);
            channel_release(channel);
        }
        if (port->holds_work) mal_reactor_release_work(isolate_reactor(vm));
        // The heap outlives this state; its teardown finalizers must not reach the record.
        port_detach_wrapper(port);
        port_record_release(port);
    }
    while (iso->urls != nullptr) {
        UrlRecord *url = iso->urls;
        iso->urls = url->next;
        mal_worker_domain_release(url->domain);
        free(url);
    }
    while (iso->applications != nullptr) {
        ApplicationHandle *handle = iso->applications;
        iso->applications = handle->next;
        application_image_release(handle->image);
        free(handle);
    }
#if MAL_DEVELOPMENT_API
    application_wires_publish(vm, nullptr);
#endif
    mal_worker_domain_release(iso->domain);
    owner_release(owner);
    if (iso->compact_block != nullptr) {
        compact_block_release(iso->compact_block, COMPACT_BLOCK_REFERENCES - iso->compact_block_posts);
    }
    g_isolate = nullptr;
    free(iso);
}

static MalValue worker_fail_current(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    if (!mal_workers_exit_current(vm, 1)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "No current worker to fail");
    }
    return mal_value_new_undefined();
}

void mal_host_install_maligator_internal_workers(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) launch;
    // The public pool cancels tasks with AbortController even on a minimal host, which
    // installs no web globals by use.
    if (vm->host_personality == MAL_HOST_PERSONALITY_NONE) mal_host_install_web_events(vm, nullptr, 0, launch);
    if (thrown(vm)) return;
    if (!mal_workers_install(vm)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "maligator:workers requires a host event loop");
        return;
    }
    Isolate *iso = g_isolate;
    for (i32 i = 0; i < count; i++) {
        const char *name = slots[i].name;
        MalValue value = mal_value_new_undefined();
        if (strcmp(name, "Worker") == 0) value = iso->worker_constructor;
        else if (strcmp(name, "MessageChannel") == 0) value = iso->channel_constructor;
        else if (strcmp(name, "MessagePort") == 0) value = iso->port_constructor;
        else if (strcmp(name, "receiveMessageOnPort") == 0) value = iso->receive_function;
        else if (strcmp(name, "capabilities") == 0) value = iso->capabilities_function;
        else if (strcmp(name, "createWorkerUrl") == 0) value = iso->create_url_function;
        else if (strcmp(name, "parentPort") == 0) value = iso->parent_port;
        else if (strcmp(name, "workerData") == 0) value = mal_workers_worker_data(vm);
        else if (strcmp(name, "failCurrent") == 0) {
            value = mal_value_from_native_function_object(mal_native_function_object_new_arity(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) "failCurrent"), 0, worker_fail_current));
        }
        else if (strcmp(name, "poolEntry") == 0) {
            MalWorkerDomain *domain = g_isolate->domain;
            const MalWorkerEntry *entry = domain != nullptr ? domain_lookup(domain, domain->pool_entry) : nullptr;
            value = entry != nullptr ? url_descriptor_for(vm, domain, entry) : mal_value_new_null();
        }
        if (thrown(vm)) return;
        vm->globals[slots[i].slot] = value;
    }
}

#if MAL_DEVELOPMENT_API
static char *application_string(MalValue value) {
    char *text = nullptr;
    usize length;
    if (!mal_value_is_string(value)
        || mal_string_to_utf8_c_string(mal_value_to_string(value), &text, &length) != MAL_UTF8_C_STRING_OK) return nullptr;
    return text;
}

static bool application_property(MalVm *vm, MalValue object, const char *name, MalValue *out) {
    return get_named(vm, object, name, out);
}

static bool application_boolean(MalVm *vm, MalValue object, const char *name, bool *out) {
    MalValue value;
    if (!application_property(vm, object, name, &value)) return false;
    if (!mal_value_is_boolean(value)) { throw_type(vm, "application descriptor requires boolean capabilities"); return false; }
    *out = mal_value_to_boolean(value);
    return true;
}

static ApplicationWires *application_wires_new(u32 count) {
    ApplicationWires *wires = calloc(1, sizeof(ApplicationWires));
    if (wires == nullptr) return nullptr;
    atomic_init(&wires->refs, 1);
    wires->ordered = calloc(count, sizeof(*wires->ordered));
    wires->lookup = calloc(count, 2 * sizeof(*wires->lookup));
    if (wires->ordered == nullptr || wires->lookup == nullptr) {
        application_wires_release(wires);
        return nullptr;
    }
    wires->count = count;
    wires->lookup_capacity = (usize) count * 2;
    return wires;
}

static bool application_wire_same_file(const struct stat *a, const struct stat *b) {
#if defined(__APPLE__)
    struct timespec a_modified = a->st_mtimespec, b_modified = b->st_mtimespec;
    struct timespec a_changed = a->st_ctimespec, b_changed = b->st_ctimespec;
#else
    struct timespec a_modified = a->st_mtim, b_modified = b->st_mtim;
    struct timespec a_changed = a->st_ctim, b_changed = b->st_ctim;
#endif
    // The change time catches writes followed by restoring the modification time.
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_size == b->st_size
        && a_modified.tv_sec == b_modified.tv_sec && a_modified.tv_nsec == b_modified.tv_nsec
        && a_changed.tv_sec == b_changed.tv_sec && a_changed.tv_nsec == b_changed.tv_nsec;
}

static ApplicationWire **application_wire_slot(
    ApplicationWires *wires, const struct stat *stamp, const char *digest) {
    usize index = (u64) stamp->st_ino % wires->lookup_capacity;
    ApplicationWire *wire = wires->lookup[index];
    while (wire != nullptr && (!application_wire_same_file(&wire->stamp, stamp)
        || memcmp(wire->digest, digest, sizeof(wire->digest)) != 0)) {
        index = (index + 1) % wires->lookup_capacity;
        wire = wires->lookup[index];
    }
    return &wires->lookup[index];
}

static ApplicationWire *application_wire_read(
    const char *path, const struct stat *stamp, const char *digest) {
    FILE *file = fopen(path, "rb");
    if (file == nullptr) return nullptr;
    struct stat opened;
    usize length = (usize) stamp->st_size;
    ApplicationWire *wire = nullptr;
    if (fstat(fileno(file), &opened) == 0 && application_wire_same_file(stamp, &opened)) {
        wire = malloc(sizeof(ApplicationWire) + length);
    }
    bool read = wire != nullptr && fread(wire->bytes, 1, length, file) == length
        && fstat(fileno(file), &opened) == 0 && application_wire_same_file(stamp, &opened);
    fclose(file);
    if (!read) goto failed;

    MalSha256 hash;
    u8 actual[32];
    byte hex[64];
    mal_sha256_init(&hash);
    mal_sha256_update(&hash, (const u8 *) wire->bytes, length);
    mal_sha256_final(&hash, actual);
    mal_hex_encode_lower((const byte *) actual, sizeof(actual), hex);
    if (memcmp(hex, digest, sizeof(hex)) != 0) goto failed;
    MalLoadedRuntimeImage *loaded = mal_runtime_image_load_with_host_resolver(
        (const u8 *) wire->bytes, length, nullptr, mal_host_resolve_installer);
    if (loaded == nullptr) goto failed;
    atomic_init(&wire->refs, 1);
    atomic_init(&wire->first_load, loaded);
    const MalRuntimeImage *program = mal_loaded_runtime_image_get(loaded);
    wire->personality = mal_runtime_image_personality(program, nullptr);
    wire->node_personality = wire->personality == mal_host_install_node_web_personality;
    wire->node_error_hooks = mal_runtime_image_selects_node_error_hooks(program);
    wire->engine_policy = program->engine_policy;
    wire->stamp = *stamp;
    memcpy(wire->digest, hex, sizeof(wire->digest));
    return wire;
failed:
    free(wire);
    return nullptr;
}

static ApplicationWire *application_wire_get(
    ApplicationWires *current, ApplicationWires *previous, const char *path, const char *digest) {
    struct stat stamp;
    if (stat(path, &stamp) != 0 || !S_ISREG(stamp.st_mode)
        || stamp.st_size <= 0 || (u64) stamp.st_size > SIZE_MAX - sizeof(ApplicationWire)) return nullptr;
    ApplicationWire **slot = application_wire_slot(current, &stamp, digest);
    if (*slot != nullptr) return *slot;
    ApplicationWire *wire = previous != nullptr ? *application_wire_slot(previous, &stamp, digest) : nullptr;
    if (wire != nullptr) atomic_fetch_add_explicit(&wire->refs, 1, memory_order_relaxed);
    else wire = application_wire_read(path, &stamp, digest);
    *slot = wire;
    return wire;
}

static ApplicationHandle *application_handle(MalValue value) {
    if (g_isolate == nullptr || !mal_value_is_object(value)) return nullptr;
    for (ApplicationHandle *handle = g_isolate->applications; handle != nullptr; handle = handle->next) {
        if (mal_value_to_weak_ref_object(handle->weak)->target == value) return handle;
    }
    return nullptr;
}

static MalValue application_load(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    if (argc < 1 || !mal_value_is_object(args[0])) { throw_type(vm, "application descriptor must be an object"); return mal_value_new_undefined(); }
    MalValue roots[] = {args[0], mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    ApplicationImage *image = nullptr;
    ApplicationWires *previous = nullptr;
    if (!get_named(vm, roots[0], "schema", &roots[1]) || !mal_value_is_int32(roots[1]) || mal_value_to_i32(roots[1]) != 2
        || !get_named(vm, roots[0], "engine", &roots[1]) || !mal_value_is_object(roots[1])) goto failed;
    if (!get_named(vm, roots[1], "primordials", &roots[2]) || !mal_value_is_string(roots[2])) goto failed;
    // Primordial policy and Realm support depend on the runtime flavour.
    char *policy = application_string(roots[2]);
    bool compatible = policy != nullptr && strcmp(policy, MAL_PRIMORDIALS_LOCKED ? "locked" : "mutable") == 0;
    free(policy);
    bool realms;
    if (!application_boolean(vm, roots[1], "realms", &realms)) goto failed;
    if (!compatible || (realms && !MAL_REALMS)) {
        throw_type(vm, "application image requires incompatible runtime capabilities or primordial policy"); goto failed;
    }
    image = calloc(1, sizeof(ApplicationImage));
    if (image == nullptr) { mal_vm_throw_allocation_error(vm); goto failed; }
    atomic_init(&image->refs, 1);
    if (!get_named(vm, roots[0], "entryPath", &roots[1]) || !mal_value_is_string(roots[1])) goto failed;
    image->entry_path = application_string(roots[1]);
    if (image->entry_path == nullptr || image->entry_path[0] == 0) goto failed;
    if (!get_named(vm, roots[0], "workerManifestPath", &roots[1])) goto failed;
    if (!mal_value_is_undefined(roots[1])) {
        if (!mal_value_is_string(roots[1])) goto failed;
        char *path = application_string(roots[1]);
        if (path == nullptr) goto failed;
        image->domain = mal_worker_manifest_load(vm, path);
        free(path);
    } else image->domain = mal_worker_domain_new(nullptr, 0, nullptr);
    if (image->domain == nullptr) goto failed;
    image->domain->initialize_host = mal_host_install_maligator;
    if (!get_named(vm, roots[0], "wires", &roots[1]) || !mal_value_is_array_object(roots[1])) goto failed;
    u32 count = mal_array_object_length(mal_value_to_array_object(roots[1]));
    if (count == 0) goto failed;
    image->entry.href = image->entry_path;
    image->entry.resolve_installer = mal_host_resolve_installer;
    image->entry.load_wire = mal_runtime_image_load_with_host_resolver;
    image->wires = application_wires_new(count);
    if (image->wires == nullptr) { mal_vm_throw_allocation_error(vm); goto failed; }
    pthread_mutex_lock(&g_application_wires_mutex);
    previous = g_application_wires;
    if (previous != nullptr) atomic_fetch_add_explicit(&previous->refs, 1, memory_order_relaxed);
    pthread_mutex_unlock(&g_application_wires_mutex);
    for (u32 index = 0; index < count; index++) {
        if (!mal_vm_get_property(vm, roots[1], mal_key_index(index), &roots[2]) || !mal_value_is_object(roots[2])) goto failed;
        if (!get_named(vm, roots[2], "path", &roots[3]) || !mal_value_is_string(roots[3])) goto failed;
        char *path = application_string(roots[3]);
        if (path == nullptr) goto failed;
        char *digest = get_named(vm, roots[2], "sha256", &roots[3]) ? application_string(roots[3]) : nullptr;
        ApplicationWire *wire = digest != nullptr && strlen(digest) == 64
            ? application_wire_get(image->wires, previous, path, digest) : nullptr;
        free(path);
        free(digest);
        if (wire == nullptr) goto failed;
        // Eval has no installer entry, so its link is checked against the wire header.
        if ((wire->engine_policy & MAL_ENGINE_POLICY_NO_EVAL) == 0 && mal_eval_compiler == nullptr) {
            throw_type(vm, "application image requires the eval compiler");
            goto failed;
        }
        image->wires->ordered[index] = wire;
        image->wires->node_error_hooks = image->wires->node_error_hooks || wire->node_error_hooks;
    }
    if (!mal_workers_install(vm) || thrown(vm)) goto failed;
    urls_prune(g_isolate);
    ApplicationHandle *handle = calloc(1, sizeof(ApplicationHandle));
    if (handle == nullptr) { mal_vm_throw_allocation_error(vm); goto failed; }
    roots[3] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_object_set_integrity_level(mal_value_to_object(roots[3]), true);
    MalWeakRefObject *weak = mal_heap_alloc(&vm->heap, sizeof(MalWeakRefObject), MAL_HEAP_WEAK_REF_OBJECT);
    mal_object_init(&vm->heap, &weak->object, MAL_HEAP_WEAK_REF_OBJECT, nullptr);
    weak->target = roots[3];
    handle->weak = mal_value_from_weak_ref_object(weak);
    handle->image = image;
    handle->next = g_isolate->applications;
    g_isolate->applications = handle;
    application_wires_publish(vm, image->wires);
    application_wires_release(previous);
    MalValue result = roots[3];
    mal_gc_unroot(&root);
    return result;
failed:
    application_wires_release(previous);
    application_image_release(image);
    if (!thrown(vm)) mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "Invalid application image descriptor, artifact or digest");
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue application_release(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    ApplicationHandle *handle = argc > 0 ? application_handle(args[0]) : nullptr;
    if (handle == nullptr) { throw_type(vm, "invalid application image handle for this isolate"); return mal_value_new_undefined(); }
    ApplicationImage *image = handle->image;
    handle->image = nullptr;
    application_image_release(image);
    return mal_value_new_undefined();
}

static MalValue application_launch(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    ApplicationHandle *handle = argc > 0 ? application_handle(args[0]) : nullptr;
    if (handle == nullptr || handle->image == nullptr) { throw_type(vm, "application image is closed or belongs to another isolate"); return mal_value_new_undefined(); }
    ApplicationLaunch *launch = calloc(1, sizeof(ApplicationLaunch));
    if (launch == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    atomic_init(&launch->refs, 1);
    launch->image = handle->image;
    atomic_fetch_add_explicit(&launch->image->refs, 1, memory_order_relaxed);
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue argv = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &argv, 1);
    if (!get_named(vm, options, "argv", &argv) || !mal_value_is_array_object(argv)) goto failed;
    u32 count = mal_array_object_length(mal_value_to_array_object(argv));
    if (count > INT32_MAX) goto failed;
    launch->argv = calloc((usize) count + 1, sizeof(char *));
    if (launch->argv == nullptr) { mal_vm_throw_allocation_error(vm); goto failed; }
    launch->argc = (i32) count;
    for (u32 index = 0; index < count; index++) {
        MalValue value;
        if (!mal_vm_get_property(vm, argv, mal_key_index(index), &value) || !mal_value_is_string(value)) goto failed;
        launch->argv[index] = application_string(value);
        if (launch->argv[index] == nullptr) goto failed;
    }
    // The Node installer inserts script_path itself; omit conventional argv[1].
    if (launch->argc >= 2) {
        free(launch->argv[1]);
        for (i32 index = 1; index + 1 < launch->argc; index++) launch->argv[index] = launch->argv[index + 1];
        launch->argc--;
        launch->argv[launch->argc] = nullptr;
    }
    MalValue value;
    if (!get_named(vm, options, "exitOnResult", &value)) goto failed;
    if (!mal_value_is_undefined(value)) {
        if (!mal_value_is_boolean(value)) goto failed;
        launch->exit_on_result = mal_value_to_boolean(value);
    }
    if (!get_named(vm, options, "retainListeners", &value)) goto failed;
    if (!mal_value_is_undefined(value)) {
        if (!mal_value_is_boolean(value)) goto failed;
        launch->retain_listeners = mal_value_to_boolean(value);
    }
    MalValue worker_args[] = {mal_value_new_undefined(), options};
    MalValue result = worker_construct_entry(vm, worker_args, 2, false, launch->image->domain, &launch->image->entry, launch);
    application_launch_release(launch);
    mal_gc_unroot(&root);
    return result;
failed:
    application_launch_release(launch);
    if (!thrown(vm)) throw_type(vm, "application launch requires string argv and boolean exitOnResult and retainListeners");
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue application_data(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    return mal_workers_is_application() ? mal_workers_worker_data(vm) : mal_value_new_undefined();
}

static MalValue application_result(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    if (!mal_workers_is_application()) { throw_type(vm, "application result requires a supervised application"); return mal_value_new_undefined(); }
    if (g_self_thread->result != nullptr) { throw_type(vm, "application result already reported"); return mal_value_new_undefined(); }
    const char *error = nullptr;
    // A single supervised result has no message queue to bound; diagnostics can
    // legitimately exceed the default channel budget.
    MalSerializedValue *snapshot = mal_serialize(vm, argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined(), nullptr, &g_hooks, &error);
    if (snapshot == nullptr) { if (!thrown(vm)) throw_clone_error(vm, error, "could not clone application result"); return mal_value_new_undefined(); }
    if (!mal_serialize_commit(vm, snapshot)) { mal_serialized_value_release(snapshot); return mal_value_new_undefined(); }
    g_self_thread->result = snapshot;
    return mal_value_new_undefined();
}

static MalValue application_ready(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_boolean(mal_workers_application_ready(vm));
}

static MalValue application_release_listeners(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_from_f64((f64) mal_listener_pool_release_unclaimed());
}

static MalValue application_resources(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    if (!mal_workers_install(vm)) {
        throw_type(vm, "application resources require this isolate's attached host");
        return mal_value_new_undefined();
    }
    if (thrown(vm)) return mal_value_new_undefined();
    Isolate *iso = g_isolate;
    urls_prune(iso);
    u32 loaded = 0, applications = 0, workers = 0;
    for (ApplicationHandle *handle = iso->applications; handle != nullptr; handle = handle->next) {
        if (handle->image != nullptr) loaded++;
    }
    for (WorkerRecord *worker = iso->workers; worker != nullptr; worker = worker->next) {
        if (worker->joined) continue;
        if (worker->thread->application != nullptr) applications++;
        else workers++;
    }
    // Process fields are independent atomic samples; bytes exclude root wires and assets.
    MalWorkerDomainUsage process = mal_worker_domain_usage();
    const char *names[] = {"loadedImages", "runningApplications", "ownedWorkers",
        "processWorkers", "processImageDomains", "processWorkerWireBytes", "retainedListeners"};
    f64 values[] = {loaded, applications, workers, mal_workers_live_count(),
        process.live_domains, (f64) process.wire_bytes, (f64) mal_listener_pool_size()};
    MalValue result = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    MalObject *object = mal_value_to_object(result);
    for (usize index = 0; index < countof(names); index++) {
        mal_intrinsic_define_data(vm, object, names[index],
            mal_value_from_f64(values[index]), MAL_PROPERTY_ENUMERABLE);
    }
    mal_object_set_integrity_level(object, true);
    mal_gc_unroot(&root);
    return result;
}

void mal_workers_install_application_api(MalVm *vm, MalObject *mal) {
    mal_intrinsic_define_method_n(vm, mal, "_loadApplicationImage", 1, application_load);
    mal_intrinsic_define_method_n(vm, mal, "_launchApplicationImage", 2, application_launch);
    mal_intrinsic_define_method_n(vm, mal, "_releaseApplicationImage", 1, application_release);
    mal_intrinsic_define_method_n(vm, mal, "_applicationData", 0, application_data);
    mal_intrinsic_define_method_n(vm, mal, "_applicationResult", 1, application_result);
    mal_intrinsic_define_method_n(vm, mal, "_applicationReady", 0, application_ready);
    mal_intrinsic_define_method_n(vm, mal, "_applicationResources", 0, application_resources);
    mal_intrinsic_define_method_n(vm, mal, "_releaseUnclaimedListeners", 0, application_release_listeners);
}
#endif
