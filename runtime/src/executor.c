#include "executor.h"

#if !defined(__wasi__)

#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdlib.h>

#include "gc_process.h"
#include "monotonic_clock.h"
#include "spin_mutex.h"

#define MAL_EXECUTOR_MAX_THREADS 1024
#define MAL_EXECUTOR_MAX_QUEUED 1024
#define MAL_EXECUTOR_QUEUE_BYTES ((usize) 64 * 1024 * 1024)
#define MAL_EXECUTOR_WORKING_BYTES ((usize) 512 * 1024 * 1024)
#define MAL_EXECUTOR_SPARE_JOBS 64
#define MAL_EXECUTOR_IO_WAKE_LIMIT 2
#define MAL_EXECUTOR_IO_SPIN_NS 6000
#define MAL_EXECUTOR_IO_SPIN_MIN_NS 750
#define MAL_EXECUTOR_IO_SPIN_PROBE_INTERVAL 64

typedef struct MalExecutorJob {
    struct MalExecutorJob *next;
    MalExecutorRun run;
    MalExecutorDiscard discard;
    void *data;
    usize queued_bytes;
    usize working_bytes;
    bool must_run;
} MalExecutorJob;

typedef struct MalExecutorPool MalExecutorPool;
typedef struct MalExecutorClientState {
    MalExecutorPool *pool;
    struct MalExecutorClientState *ready_next;
    MalExecutorJob *head;
    MalExecutorJob *tail;
    usize concurrency;
    usize queue_capacity;
    usize queued;
    usize running;
    bool ready;
    bool accepting;
} MalExecutorClientState;

struct MalExecutorPool {
    pthread_mutex_t mutex;
    pthread_cond_t work;
    pthread_cond_t settled;
    usize thread_count;
    usize clients;
    usize queued;
    usize queued_bytes;
    usize working_bytes;
    MalExecutorClientState *ready_head;
    MalExecutorClientState *ready_tail;
    // Workers blocked on `work` and client shutdowns blocked on `settled`, so submits and
    // finished jobs signal only when someone waits.
    usize idle;
    bool io;
    bool io_can_spin;
    usize waking;
    bool spinning;
    _Atomic bool spin_work;
    usize settle_waiters;
    // Finished job records kept for reuse, so a submit does not allocate on its owner's
    // thread for a worker to free on another.
    MalExecutorJob *spare;
    usize spare_count;
    bool stopping;
    pthread_t threads[];
};

static pthread_mutex_t mal_executor_registry_mutex = PTHREAD_MUTEX_INITIALIZER;
static MalExecutorPool *mal_executor_pools[MAL_EXECUTOR_CLASS_COUNT];

// Takes a record from the spares, or allocates one; the caller holds the pool mutex.
static MalExecutorJob *mal_executor_job_new(MalExecutorPool *pool) {
    MalExecutorJob *job = pool->spare;
    if (job == nullptr) return malloc(sizeof(*job));
    pool->spare = job->next;
    pool->spare_count--;
    return job;
}

static void mal_executor_job_recycle(MalExecutorPool *pool, MalExecutorJob *job) {
    if (pool->spare_count >= MAL_EXECUTOR_SPARE_JOBS) {
        free(job);
        return;
    }
    job->next = pool->spare;
    pool->spare = job;
    pool->spare_count++;
}

static void mal_executor_ready_remove(MalExecutorPool *pool, MalExecutorClientState *client) {
    MalExecutorClientState *previous = nullptr;
    for (MalExecutorClientState *item = pool->ready_head; item != nullptr;
            previous = item, item = item->ready_next) {
        if (item != client) continue;
        if (previous == nullptr) pool->ready_head = item->ready_next;
        else previous->ready_next = item->ready_next;
        if (pool->ready_tail == item) pool->ready_tail = previous;
        item->ready_next = nullptr;
        item->ready = false;
        return;
    }
}

static void mal_executor_ready_add(MalExecutorPool *pool, MalExecutorClientState *client) {
    if (client->ready || client->head == nullptr
        || (!client->accepting && !client->head->must_run)) return;
    client->ready = true;
    client->ready_next = nullptr;
    if (pool->ready_tail == nullptr) pool->ready_head = client;
    else pool->ready_tail->ready_next = client;
    pool->ready_tail = client;
}

static MalExecutorClientState *mal_executor_runnable(MalExecutorPool *pool) {
    MalExecutorClientState *client = pool->ready_head;
    while (client != nullptr && (client->running >= client->concurrency ||
            client->head->working_bytes > MAL_EXECUTOR_WORKING_BYTES - pool->working_bytes)) {
        client = client->ready_next;
    }
    return client;
}

// A spinner and signalled waiters already account for part of the runnable queue.
// Reserve any additional wake under the lock before signalling.
static bool mal_executor_request_io_wake(MalExecutorPool *pool) {
    bool can_signal = pool->waking < pool->idle && pool->waking < MAL_EXECUTOR_IO_WAKE_LIMIT &&
        pool->queued > pool->waking + pool->spinning;
    if ((!can_signal && !pool->spinning) || mal_executor_runnable(pool) == nullptr) return false;
    if (pool->spinning) atomic_store_explicit(&pool->spin_work, true, memory_order_relaxed);
    if (can_signal) pool->waking++;
    return can_signal;
}

// One IO worker can look for another job between short bursts. It checks the queue with
// the mutex again after the spin, so a submit need only set the hint while it is awake.
static bool mal_executor_io_spin(MalExecutorPool *pool, i64 budget) {
    pool->spinning = true;
    atomic_store_explicit(&pool->spin_work, false, memory_order_relaxed);
    pthread_mutex_unlock(&pool->mutex);
    u64 until = mal_monotonic_now_ns() + (u64) budget;
    do {
        for (u32 i = 0; i < 32; i++) {
            if (atomic_load_explicit(&pool->spin_work, memory_order_relaxed)) goto finished;
#if defined(__aarch64__)
            __asm__ __volatile__("isb" ::: "memory");
#elif defined(__x86_64__) || defined(__i386__)
            __builtin_ia32_pause();
#endif
        }
    } while (mal_monotonic_now_ns() < until);
finished:
    mal_mutex_lock_spinning(&pool->mutex);
    pool->spinning = false;
    return atomic_load_explicit(&pool->spin_work, memory_order_relaxed);
}

static void *mal_executor_worker(void *data) {
    MalExecutorPool *pool = data;
    i64 spin_budget = MAL_EXECUTOR_IO_SPIN_NS;
    u32 parked_count = 0;
    bool spun = false;
    mal_mutex_lock_spinning(&pool->mutex);
    for (;;) {
        MalExecutorClientState *client = mal_executor_runnable(pool);
        if (client == nullptr) {
            if (pool->stopping) break;
            if (pool->io_can_spin && !spun && !pool->spinning &&
                    (spin_budget != 0 || parked_count >= MAL_EXECUTOR_IO_SPIN_PROBE_INTERVAL)) {
                bool probing = spin_budget == 0;
                i64 budget = probing ? MAL_EXECUTOR_IO_SPIN_NS : spin_budget;
                if (probing) parked_count = 0;
                bool hit = mal_executor_io_spin(pool, budget);
                if (hit) spin_budget = MAL_EXECUTOR_IO_SPIN_NS;
                else spin_budget = probing ? 0 : budget / 2;
                if (spin_budget < MAL_EXECUTOR_IO_SPIN_MIN_NS) spin_budget = 0;
                spun = true;
                continue;
            }
            pool->idle++;
            pthread_cond_wait(&pool->work, &pool->mutex);
            pool->idle--;
            if (pool->waking != 0) pool->waking--;
            parked_count++;
            spun = true;
            continue;
        }
        spun = false;
        mal_executor_ready_remove(pool, client);
        MalExecutorJob *job = client->head;
        client->head = job->next;
        if (client->head == nullptr) client->tail = nullptr;
        client->queued--;
        client->running++;
        pool->queued--;
        pool->queued_bytes -= job->queued_bytes;
        pool->working_bytes += job->working_bytes;
        mal_executor_ready_add(pool, client);
        bool wake = pool->io && mal_executor_request_io_wake(pool);
        pthread_mutex_unlock(&pool->mutex);
        if (wake) pthread_cond_signal(&pool->work);
        job->run(job->data);
        mal_mutex_lock_spinning(&pool->mutex);
        pool->working_bytes -= job->working_bytes;
        client->running--;
        mal_executor_job_recycle(pool, job);
        if (!pool->io && pool->queued > 1 && pool->idle > 0) pthread_cond_signal(&pool->work);
        if (pool->settle_waiters > 0) pthread_cond_broadcast(&pool->settled);
    }
    pthread_mutex_unlock(&pool->mutex);
    return nullptr;
}

static usize mal_executor_io_capacity(usize cpus) {
    const char *configured = getenv("UV_THREADPOOL_SIZE");
    usize count = configured == nullptr ? cpus : (usize) strtol(configured, nullptr, 10);
    if (count == 0) return 1;
    return count < MAL_EXECUTOR_MAX_THREADS ? count : MAL_EXECUTOR_MAX_THREADS;
}

static MalExecutorPool *mal_executor_pool_new(MalExecutorClass kind) {
    bool io = kind == MAL_EXECUTOR_IO;
    usize cpus = io ? mal_gc_process_cpu_capacity() : 1;
    usize capacity = io ? mal_executor_io_capacity(cpus) : 2;
    MalExecutorPool *pool = calloc(1, sizeof(*pool) + capacity * sizeof(pool->threads[0]));
    if (pool == nullptr) return nullptr;
    pool->io = io;
    pool->io_can_spin = io && cpus > 1;
    atomic_init(&pool->spin_work, false);
    if (pthread_mutex_init(&pool->mutex, nullptr) != 0) {
        free(pool);
        return nullptr;
    }
    if (pthread_cond_init(&pool->work, nullptr) != 0) {
        pthread_mutex_destroy(&pool->mutex);
        free(pool);
        return nullptr;
    }
    if (pthread_cond_init(&pool->settled, nullptr) != 0) {
        pthread_cond_destroy(&pool->work);
        pthread_mutex_destroy(&pool->mutex);
        free(pool);
        return nullptr;
    }
    // Native helpers must not inherit a mutator's sampling signal delivery.
    sigset_t blocked, previous;
    sigfillset(&blocked);
    if (pthread_sigmask(SIG_BLOCK, &blocked, &previous) != 0) {
        pthread_cond_destroy(&pool->settled);
        pthread_cond_destroy(&pool->work);
        pthread_mutex_destroy(&pool->mutex);
        free(pool);
        return nullptr;
    }
    for (; pool->thread_count < capacity; pool->thread_count++) {
        if (pthread_create(&pool->threads[pool->thread_count], nullptr,
                mal_executor_worker, pool) != 0) break;
    }
    (void) pthread_sigmask(SIG_SETMASK, &previous, nullptr);
    if (pool->thread_count == 0) {
        pthread_cond_destroy(&pool->settled);
        pthread_cond_destroy(&pool->work);
        pthread_mutex_destroy(&pool->mutex);
        free(pool);
        return nullptr;
    }
    return pool;
}

bool mal_executor_client_init(MalExecutorClient *client, MalExecutorClass kind,
        usize concurrency, usize queue_capacity) {
    if (client == nullptr || client->state != nullptr ||
            (usize) kind >= MAL_EXECUTOR_CLASS_COUNT || concurrency == 0 || queue_capacity == 0) {
        return false;
    }
    MalExecutorClientState *state = calloc(1, sizeof(*state));
    if (state == nullptr) return false;
    pthread_mutex_lock(&mal_executor_registry_mutex);
    MalExecutorPool *pool = mal_executor_pools[kind];
    if (pool == nullptr) {
        pool = mal_executor_pool_new(kind);
        mal_executor_pools[kind] = pool;
    }
    if (pool != nullptr) pool->clients++;
    pthread_mutex_unlock(&mal_executor_registry_mutex);
    if (pool == nullptr) {
        free(state);
        return false;
    }
    *state = (MalExecutorClientState) {
        .pool = pool, .concurrency = concurrency,
        .queue_capacity = queue_capacity, .accepting = true,
    };
    client->state = state;
    return true;
}

bool mal_executor_submit(MalExecutorClient *client, MalExecutorRun run,
        MalExecutorDiscard discard, void *data, usize queued_bytes, usize working_bytes, bool must_run) {
    if (client == nullptr || client->state == nullptr || run == nullptr || discard == nullptr ||
            working_bytes > MAL_EXECUTOR_WORKING_BYTES) return false;
    MalExecutorClientState *state = client->state;
    MalExecutorPool *pool = state->pool;
    mal_mutex_lock_spinning(&pool->mutex);
    MalExecutorJob *job = nullptr;
    if (!state->accepting || state->queued >= state->queue_capacity ||
            pool->queued >= MAL_EXECUTOR_MAX_QUEUED ||
            queued_bytes > MAL_EXECUTOR_QUEUE_BYTES - pool->queued_bytes ||
            (job = mal_executor_job_new(pool)) == nullptr) {
        pthread_mutex_unlock(&pool->mutex);
        return false;
    }
    *job = (MalExecutorJob) {
        .run = run, .discard = discard, .data = data,
        .queued_bytes = queued_bytes, .working_bytes = working_bytes,
        .must_run = must_run,
    };
    if (state->tail == nullptr) state->head = job;
    else state->tail->next = job;
    state->tail = job;
    state->queued++;
    pool->queued++;
    pool->queued_bytes += queued_bytes;
    mal_executor_ready_add(pool, state);
    // Signalled after unlocking, so the woken worker does not block on the mutex at once.
    // A worker that is not idle checks the queue under the mutex before it waits.
    bool wake = pool->io ? mal_executor_request_io_wake(pool) : pool->idle > 0;
    pthread_mutex_unlock(&pool->mutex);
    if (wake) pthread_cond_signal(&pool->work);
    return true;
}

bool mal_executor_cancel(MalExecutorClient *client, void *data) {
    if (client == nullptr || client->state == nullptr) return false;
    MalExecutorClientState *state = client->state;
    MalExecutorPool *pool = state->pool;
    pthread_mutex_lock(&pool->mutex);
    MalExecutorJob *previous = nullptr;
    for (MalExecutorJob *job = state->head; job != nullptr; previous = job, job = job->next) {
        if (job->data != data) continue;
        if (previous == nullptr) state->head = job->next;
        else previous->next = job->next;
        if (state->tail == job) state->tail = previous;
        state->queued--;
        pool->queued--;
        pool->queued_bytes -= job->queued_bytes;
        if (state->head == nullptr) mal_executor_ready_remove(pool, state);
        mal_executor_job_recycle(pool, job);
        // Removing the head can reveal a smaller job that fits the working-set budget.
        bool wake = pool->io && previous == nullptr && mal_executor_request_io_wake(pool);
        if (pool->settle_waiters > 0) pthread_cond_broadcast(&pool->settled);
        pthread_mutex_unlock(&pool->mutex);
        if (wake) pthread_cond_signal(&pool->work);
        return true;
    }
    pthread_mutex_unlock(&pool->mutex);
    return false;
}

void mal_executor_client_shutdown(MalExecutorClient *client) {
    if (client == nullptr || client->state == nullptr) return;
    MalExecutorClientState *state = client->state;
    MalExecutorPool *pool = state->pool;
    pthread_mutex_lock(&pool->mutex);
    state->accepting = false;
    mal_executor_ready_remove(pool, state);
    MalExecutorJob *pending = state->head;
    MalExecutorJob *queued = nullptr;
    MalExecutorJob **discarded_tail = &queued;
    state->head = state->tail = nullptr;
    state->queued = 0;
    while (pending != nullptr) {
        MalExecutorJob *job = pending;
        pending = pending->next;
        job->next = nullptr;
        if (job->must_run) {
            if (state->tail == nullptr) state->head = job;
            else state->tail->next = job;
            state->tail = job;
            state->queued++;
        } else {
            *discarded_tail = job;
            discarded_tail = &job->next;
            pool->queued--;
            pool->queued_bytes -= job->queued_bytes;
        }
    }
    mal_executor_ready_add(pool, state);
    pthread_cond_broadcast(&pool->work);
    pthread_mutex_unlock(&pool->mutex);
    while (queued != nullptr) {
        MalExecutorJob *next = queued->next;
        queued->discard(queued->data);
        free(queued);
        queued = next;
    }
    pthread_mutex_lock(&pool->mutex);
    pool->settle_waiters++;
    while (state->running != 0 || state->queued != 0)
        pthread_cond_wait(&pool->settled, &pool->mutex);
    pool->settle_waiters--;
    pthread_mutex_unlock(&pool->mutex);
}

void mal_executor_client_free(MalExecutorClient *client) {
    if (client == nullptr || client->state == nullptr) return;
    mal_executor_client_shutdown(client);
    MalExecutorPool *pool = client->state->pool;
    free(client->state);
    client->state = nullptr;
    pthread_mutex_lock(&mal_executor_registry_mutex);
    if (--pool->clients == 0) {
        for (usize i = 0; i < MAL_EXECUTOR_CLASS_COUNT; i++) {
            if (mal_executor_pools[i] == pool) mal_executor_pools[i] = nullptr;
        }
        pthread_mutex_lock(&pool->mutex);
        pool->stopping = true;
        pthread_cond_broadcast(&pool->work);
        pthread_mutex_unlock(&pool->mutex);
        for (usize i = 0; i < pool->thread_count; i++) pthread_join(pool->threads[i], nullptr);
        while (pool->spare != nullptr) {
            MalExecutorJob *next = pool->spare->next;
            free(pool->spare);
            pool->spare = next;
        }
        pthread_cond_destroy(&pool->settled);
        pthread_cond_destroy(&pool->work);
        pthread_mutex_destroy(&pool->mutex);
        free(pool);
    }
    pthread_mutex_unlock(&mal_executor_registry_mutex);
}

usize mal_executor_client_workers(MalExecutorClient *client) {
    if (client == nullptr || client->state == nullptr) return 0;
    MalExecutorClientState *state = client->state;
    return state->concurrency < state->pool->thread_count
        ? state->concurrency : state->pool->thread_count;
}

usize mal_executor_client_queued(MalExecutorClient *client) {
    if (client == nullptr || client->state == nullptr) return 0;
    MalExecutorPool *pool = client->state->pool;
    pthread_mutex_lock(&pool->mutex);
    usize queued = client->state->queued;
    pthread_mutex_unlock(&pool->mutex);
    return queued;
}

#else
bool mal_executor_client_init(MalExecutorClient *client, MalExecutorClass kind,
    usize concurrency, usize queue_capacity) {
    (void) kind; (void) concurrency; (void) queue_capacity;
    client->state = nullptr;
    return false;
}
bool mal_executor_submit(MalExecutorClient *client, MalExecutorRun run,
    MalExecutorDiscard discard, void *data, usize queued_bytes, usize working_bytes, bool must_run) {
    (void) client; (void) run; (void) discard; (void) data;
    (void) queued_bytes; (void) working_bytes;
    (void) must_run;
    return false;
}
bool mal_executor_cancel(MalExecutorClient *client, void *data) {
    (void) client; (void) data;
    return false;
}
void mal_executor_client_shutdown(MalExecutorClient *client) { (void) client; }
void mal_executor_client_free(MalExecutorClient *client) { client->state = nullptr; }
usize mal_executor_client_workers(MalExecutorClient *client) { (void) client; return 0; }
usize mal_executor_client_queued(MalExecutorClient *client) { (void) client; return 0; }
#endif
