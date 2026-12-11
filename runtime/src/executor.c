#include "executor.h"

#if !defined(__wasi__)

#include <pthread.h>
#include <signal.h>
#include <stdlib.h>

#include "spin_mutex.h"

#define MAL_EXECUTOR_MAX_THREADS 4
#define MAL_EXECUTOR_MAX_QUEUED 1024
#define MAL_EXECUTOR_QUEUE_BYTES ((usize) 64 * 1024 * 1024)
#define MAL_EXECUTOR_WORKING_BYTES ((usize) 512 * 1024 * 1024)
#define MAL_EXECUTOR_SPARE_JOBS 64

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
    /** Workers wait here; a submission wakes one, since any worker can take any job. */
    pthread_cond_t work;
    /** Client shutdown waits here for its running and queued jobs to settle. */
    pthread_cond_t settled;
    pthread_t threads[MAL_EXECUTOR_MAX_THREADS];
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
    usize settle_waiters;
    // Finished job records kept for reuse, so a submit does not allocate on its owner's
    // thread for a worker to free on another.
    MalExecutorJob *spare;
    usize spare_count;
    bool stopping;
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

static void *mal_executor_worker(void *data) {
    MalExecutorPool *pool = data;
    mal_mutex_lock_spinning(&pool->mutex);
    for (;;) {
        MalExecutorClientState *client = pool->ready_head;
        while (client != nullptr && (client->running >= client->concurrency ||
                client->head->working_bytes > MAL_EXECUTOR_WORKING_BYTES - pool->working_bytes)) {
            client = client->ready_next;
        }
        if (client == nullptr) {
            if (pool->stopping) break;
            pool->idle++;
            pthread_cond_wait(&pool->work, &pool->mutex);
            pool->idle--;
            continue;
        }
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
        pthread_mutex_unlock(&pool->mutex);
        job->run(job->data);
        mal_mutex_lock_spinning(&pool->mutex);
        pool->working_bytes -= job->working_bytes;
        client->running--;
        mal_executor_job_recycle(pool, job);
        // This worker takes the next eligible job itself; another one is woken only for
        // further queued work, which a freed concurrency or memory limit may release.
        if (pool->queued > 1 && pool->idle > 0) pthread_cond_signal(&pool->work);
        if (pool->settle_waiters > 0) pthread_cond_broadcast(&pool->settled);
    }
    pthread_mutex_unlock(&pool->mutex);
    return nullptr;
}

static MalExecutorPool *mal_executor_pool_new(MalExecutorClass kind) {
    MalExecutorPool *pool = calloc(1, sizeof(*pool));
    if (pool == nullptr) return nullptr;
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
    usize capacity = kind == MAL_EXECUTOR_IO ? 4 : 2;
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
    bool wake = pool->idle > 0;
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
        if (pool->settle_waiters > 0) pthread_cond_broadcast(&pool->settled);
        pthread_mutex_unlock(&pool->mutex);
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
