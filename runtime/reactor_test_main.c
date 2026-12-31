#include "vm.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <time.h>
#include <unistd.h>

#include "host.h"
#include "dns.h"
#include "host_task.h"
#include "reactor.h"
#include "scheduler.h"

/*
 * Reactor-core acceptance test. Drives the I/O reactor through the
 * scheduler and asserts:
 *
 *   1. Timers wake sleeping fibers, in deadline order, and the fibers sleep
 *      *concurrently* (the run loop blocks in the reactor while all are asleep).
 *   2. fd readiness wakes a fiber blocked on a pipe read — i.e. one fiber can be
 *      parked on I/O while another makes progress and eventually satisfies it.
 *   3. The turn loop idle-exits once nothing is runnable and nothing is pending
 *      (if it didn't, mal_sched_run would hang and the runner would time out).
 *
 * Uses a real isolate (mal_runtime_image) only to stand up heap + intrinsics.
 */

extern const MalRuntimeImage mal_runtime_image;

#define SLEEPER_COUNT 4
#define SLEEP_STEP_MS 3

static int g_wake_order[SLEEPER_COUNT];
static int g_wake_len = 0;
static int g_sleepers_done = 0;

/* Pipe test state. */
static int g_pipe[2] = {-1, -1};
static unsigned char g_byte_written = 0xA7;
static int g_byte_read = -1;
static bool g_reader_done = false;
static bool g_writer_done = false;

static int g_payload_releases = 0;
static int g_payload_sum = 0;
static MalHost *g_cross_thread_host = nullptr;

static void count_wake(void *data) {
    int *count = data;
    (*count)++;
}

static bool reactor_concurrent_interests(void) {
    MalReactor reactor;
    int sockets[2] = {-1, -1};
    int read_wakes = 0;
    int write_wakes = 0;
    mal_reactor_init(&reactor);
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) < 0) {
        mal_reactor_free(&reactor);
        return false;
    }

    MalOp read_op = {
        .fd = sockets[0],
        .interest = MAL_IO_READ,
        .waker = {.fn = count_wake, .data = &read_wakes},
    };
    MalOp write_op = {
        .fd = sockets[0],
        .interest = MAL_IO_WRITE,
        .waker = {.fn = count_wake, .data = &write_wakes},
    };
    unsigned char byte = 1;
    bool ok = mal_reactor_add_op(&reactor, &read_op) &&
        mal_reactor_add_op(&reactor, &write_op) && write(sockets[1], &byte, 1) == 1;
    if (ok) {
        mal_reactor_wait(&reactor);
        ok = read_wakes == 1 && write_wakes == 1 && !mal_reactor_has_pending(&reactor);
    }

    (void) mal_reactor_cancel_op(&reactor, &read_op);
    (void) mal_reactor_cancel_op(&reactor, &write_op);
    mal_reactor_free(&reactor);
    close(sockets[0]);
    close(sockets[1]);
    return ok;
}

/* A waker that finds the reactor thread running leaves its wake for the next wait
 * instead of the backend; that wait must run it rather than block. */
static bool reactor_wake_before_wait(void) {
    MalReactor reactor;
    int wakes = 0;
    mal_reactor_init(&reactor);
    mal_reactor_set_waker(&reactor, (MalWaker) {.fn = count_wake, .data = &wakes});
    bool ok = mal_reactor_wake(&reactor) && mal_reactor_has_pending(&reactor);
    mal_reactor_wait(&reactor);
    ok = ok && wakes == 1 && !mal_reactor_has_pending(&reactor);
    mal_reactor_free(&reactor);
    return ok;
}

static bool reactor_posted_work_releases_final_retain(void) {
    MalReactor reactor;
    int wakes = 0;
    mal_reactor_init(&reactor);
    mal_reactor_set_waker(&reactor, (MalWaker) {.fn = count_wake, .data = &wakes});
    bool ok = mal_reactor_retain_work(&reactor) && mal_reactor_retain_work(&reactor) &&
        mal_reactor_wake(&reactor);
    if (ok) {
        mal_reactor_poll(&reactor);
        ok = wakes == 1;
        bool first = mal_reactor_release_posted_work(&reactor);
        mal_reactor_poll(&reactor);
        ok = ok && first && wakes == 1 && mal_reactor_has_pending(&reactor);
        bool last = mal_reactor_release_posted_work(&reactor);
        mal_reactor_wait(&reactor);
        ok = ok && last && wakes == 2 && !mal_reactor_has_pending(&reactor);
    }
    mal_reactor_free(&reactor);
    return ok;
}

static bool reactor_cancellation(void) {
    MalReactor reactor;
    int fds[2] = {-1, -1};
    int wakes = 0;
    mal_reactor_init(&reactor);
    if (pipe(fds) < 0) {
        mal_reactor_free(&reactor);
        return false;
    }

    MalOp op = {
        .fd = fds[0],
        .interest = MAL_IO_READ,
        .waker = {.fn = count_wake, .data = &wakes},
    };
    unsigned char byte = 1;
    bool ok = mal_reactor_add_op(&reactor, &op) &&
        mal_reactor_cancel_op(&reactor, &op) &&
        mal_reactor_cancel_op(&reactor, &op) && write(fds[1], &byte, 1) == 1;
    mal_reactor_wait(&reactor);
    ok = ok && wakes == 0 && !op.active && !mal_reactor_has_pending(&reactor);

    mal_reactor_free(&reactor);
    close(fds[0]);
    close(fds[1]);
    return ok;
}

static bool reactor_deferred_op(void) {
    MalReactor reactor;
    int first_wakes = 0;
    int cancelled_wakes = 0;
    mal_reactor_init(&reactor);
    MalOp first = {
        .fd = 0,
        .interest = MAL_IO_WRITE,
        .waker = {.fn = count_wake, .data = &first_wakes},
    };
    MalOp cancelled = {
        .fd = 0,
        .interest = MAL_IO_WRITE,
        .waker = {.fn = count_wake, .data = &cancelled_wakes},
    };
    bool ok = mal_reactor_defer_op(&reactor, &first) &&
        mal_reactor_defer_op(&reactor, &cancelled) && first_wakes == 0 &&
        mal_reactor_cancel_op(&reactor, &cancelled);
    mal_reactor_wait(&reactor);
    ok = ok && first_wakes == 1 && cancelled_wakes == 0 && !first.active &&
        !cancelled.active && !mal_reactor_has_pending(&reactor);
    mal_reactor_free(&reactor);
    return ok;
}

typedef struct RearmContext {
    MalReactor *reactor;
    MalOp op;
    int wakes;
    bool ok;
} RearmContext;

static void rearm_wake(void *data) {
    RearmContext *context = data;
    unsigned char byte;
    context->ok = context->ok && read(context->op.fd, &byte, 1) == 1;
    context->wakes++;
    if (context->wakes == 1) {
        context->ok = context->ok && mal_reactor_add_op(context->reactor, &context->op);
    }
}

static bool reactor_rearm_is_one_shot(void) {
    MalReactor reactor;
    int fds[2] = {-1, -1};
    mal_reactor_init(&reactor);
    if (pipe(fds) < 0) {
        mal_reactor_free(&reactor);
        return false;
    }

    RearmContext context = {
        .reactor = &reactor,
        .op = {
            .fd = fds[0],
            .interest = MAL_IO_READ,
            .waker = {.fn = rearm_wake},
        },
        .ok = true,
    };
    context.op.waker.data = &context;
    unsigned char bytes[2] = {1, 2};
    bool ok = write(fds[1], bytes, sizeof(bytes)) == (ssize_t) sizeof(bytes) &&
        mal_reactor_add_op(&reactor, &context.op);
    if (ok) {
        mal_reactor_wait(&reactor);
        ok = context.ok && context.wakes == 1 && context.op.active;
    }
    if (ok) {
        mal_reactor_wait(&reactor);
        ok = context.ok && context.wakes == 2 && !context.op.active &&
            !mal_reactor_has_pending(&reactor);
    }
    mal_reactor_wait(&reactor);
    ok = ok && context.wakes == 2;

    (void) mal_reactor_cancel_op(&reactor, &context.op);
    mal_reactor_free(&reactor);
    close(fds[0]);
    close(fds[1]);
    return ok;
}

static bool reactor_registration_failure(void) {
    MalReactor reactor;
    int fds[2] = {-1, -1};
    int wakes = 0;
    mal_reactor_init(&reactor);
    if (pipe(fds) < 0) {
        mal_reactor_free(&reactor);
        return false;
    }
    close(fds[0]);

    MalOp op = {
        .fd = fds[0],
        .interest = MAL_IO_READ,
        .waker = {.fn = count_wake, .data = &wakes},
    };
#if defined(__APPLE__) || defined(__FreeBSD__)
    // kqueue submits registrations with the next wait, so the rejection wakes the op
    // once and its own I/O call reports the error.
    bool ok = mal_reactor_add_op(&reactor, &op);
    mal_reactor_wait(&reactor);
    ok = ok && wakes == 1 && !op.active && !mal_reactor_has_pending(&reactor);
#else
    bool ok = !mal_reactor_add_op(&reactor, &op) && !op.active &&
        !mal_reactor_has_pending(&reactor) && wakes == 0;
#endif

    mal_reactor_free(&reactor);
    close(fds[1]);
    return ok;
}

typedef struct FreeingContext {
    MalReactor *reactor;
    MalOp read_op;
    MalOp write_op;
    int *wakes;
    bool *cancelled;
} FreeingContext;

static void cancel_and_free_wake(void *data) {
    FreeingContext *context = data;
    (*context->wakes)++;
    bool read_cancelled = mal_reactor_cancel_op(context->reactor, &context->read_op);
    bool write_cancelled = mal_reactor_cancel_op(context->reactor, &context->write_op);
    *context->cancelled = read_cancelled && write_cancelled;
    free(context);
}

static bool reactor_callback_can_free_owner(void) {
    MalReactor reactor;
    int sockets[2] = {-1, -1};
    int wakes = 0;
    bool cancelled = false;
    mal_reactor_init(&reactor);
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sockets) < 0) {
        mal_reactor_free(&reactor);
        return false;
    }

    FreeingContext *context = calloc(1, sizeof(FreeingContext));
    if (context == nullptr) {
        mal_reactor_free(&reactor);
        close(sockets[0]);
        close(sockets[1]);
        return false;
    }
    context->reactor = &reactor;
    context->wakes = &wakes;
    context->cancelled = &cancelled;
    context->read_op = (MalOp) {
        .fd = sockets[0],
        .interest = MAL_IO_READ,
        .waker = {.fn = cancel_and_free_wake, .data = context},
    };
    context->write_op = (MalOp) {
        .fd = sockets[0],
        .interest = MAL_IO_WRITE,
        .waker = {.fn = cancel_and_free_wake, .data = context},
    };
    unsigned char byte = 1;
    bool ok = mal_reactor_add_op(&reactor, &context->read_op) &&
        mal_reactor_add_op(&reactor, &context->write_op) &&
        write(sockets[1], &byte, 1) == 1;
    if (ok) {
        mal_reactor_wait(&reactor);
        mal_reactor_wait(&reactor);
        ok = cancelled && wakes == 1 && !mal_reactor_has_pending(&reactor);
    } else {
        (void) mal_reactor_cancel_op(&reactor, &context->read_op);
        (void) mal_reactor_cancel_op(&reactor, &context->write_op);
        free(context);
    }

    mal_reactor_free(&reactor);
    close(sockets[0]);
    close(sockets[1]);
    return ok;
}

static int *task_payload(int value) {
    int *payload = malloc(sizeof(int));
    if (payload != nullptr) {
        *payload = value;
    }
    return payload;
}

static void task_payload_release(void *data) {
    int *payload = data;
    g_payload_releases++;
    g_payload_sum += *payload;
    free(payload);
}

static bool host_tasks_fifo(void) {
    MalHostTasks tasks;
    MalHostHandle operation = 0;
    MalHostTask task = {0};
    mal_host_tasks_init(&tasks);
    g_payload_releases = 0;
    g_payload_sum = 0;

    bool ok = mal_host_operation_start(&tasks, &operation) &&
        mal_host_operation_state(&tasks, operation) == MAL_HOST_OPERATION_STARTING &&
        mal_host_operation_activate(&tasks, operation) &&
        mal_host_operation_state(&tasks, operation) == MAL_HOST_OPERATION_ACTIVE;
    for (int i = 1; ok && i <= 3; i++) {
        int *payload = task_payload(i);
        ok = payload != nullptr && mal_host_operation_progress(
            &tasks, operation, payload, task_payload_release);
        if (!ok && payload != nullptr) {
            free(payload);
        }
    }
    for (int expected = 1; ok && expected <= 3; expected++) {
        ok = mal_host_next_task(&tasks, &task) &&
            task.kind == MAL_HOST_TASK_PROGRESS && task.operation == operation &&
            task.result == MAL_HOST_TERMINAL_NONE && *(int *) task.data == expected;
        if (ok) {
            mal_host_task_release(&tasks, &task);
            ok = task._node == nullptr &&
                mal_host_operation_state(&tasks, operation) == MAL_HOST_OPERATION_ACTIVE;
        }
    }
    int *terminal_payload = task_payload(4);
    ok = ok && terminal_payload != nullptr && mal_host_operation_complete(
        &tasks,
        operation,
        MAL_HOST_TERMINAL_OK,
        terminal_payload,
        task_payload_release);
    if (!ok && terminal_payload != nullptr &&
        mal_host_operation_state(&tasks, operation) == MAL_HOST_OPERATION_ACTIVE) {
        free(terminal_payload);
    }
    ok = ok &&
        mal_host_operation_state(&tasks, operation) == MAL_HOST_OPERATION_TERMINAL_QUEUED &&
        mal_host_next_task(&tasks, &task) && task.kind == MAL_HOST_TASK_TERMINAL &&
        task.result == MAL_HOST_TERMINAL_OK && *(int *) task.data == 4;
    if (ok) {
        mal_host_task_release(&tasks, &task);
        ok = mal_host_operation_state(&tasks, operation) == MAL_HOST_OPERATION_INVALID &&
            g_payload_releases == 4 && g_payload_sum == 10 &&
            !mal_host_next_task(&tasks, &task);
    }
    mal_host_tasks_free(&tasks);
    return ok;
}

static bool host_tasks_stale_handles(void) {
    MalHostTasks first;
    MalHostTasks second;
    MalHostHandle stale = 0;
    MalHostHandle reused = 0;
    MalHostTask task;
    mal_host_tasks_init(&first);
    mal_host_tasks_init(&second);

    bool ok = mal_host_operation_start(&first, &stale) &&
        mal_host_operation_state(&second, stale) == MAL_HOST_OPERATION_INVALID &&
        !mal_host_operation_cancel(&second, stale) &&
        mal_host_operation_activate(&first, stale) &&
        mal_host_operation_complete(
            &first, stale, MAL_HOST_TERMINAL_OK, nullptr, nullptr) &&
        mal_host_next_task(&first, &task);
    if (ok) {
        mal_host_task_release(&first, &task);
    }
    ok = ok && mal_host_operation_start(&first, &reused) && reused != stale &&
        mal_host_operation_state(&first, stale) == MAL_HOST_OPERATION_INVALID &&
        !mal_host_operation_activate(&first, stale) &&
        !mal_host_operation_cancel(&first, stale) &&
        mal_host_operation_cancel(&first, reused) &&
        mal_host_next_task(&first, &task) && task.result == MAL_HOST_TERMINAL_CANCELLED;
    if (ok) {
        mal_host_task_release(&first, &task);
    }
    mal_host_tasks_free(&second);
    mal_host_tasks_free(&first);
    return ok;
}

static bool host_tasks_completion_wins(void) {
    MalHostTasks tasks;
    MalHostHandle operation = 0;
    MalHostTask task;
    mal_host_tasks_init(&tasks);

    bool ok = mal_host_operation_start(&tasks, &operation) &&
        mal_host_operation_activate(&tasks, operation) &&
        mal_host_operation_progress(&tasks, operation, nullptr, nullptr) &&
        mal_host_operation_complete(
            &tasks, operation, MAL_HOST_TERMINAL_ERROR, nullptr, nullptr) &&
        mal_host_operation_cancel(&tasks, operation) &&
        mal_host_operation_cancel(&tasks, operation) &&
        !mal_host_operation_complete(
            &tasks, operation, MAL_HOST_TERMINAL_OK, nullptr, nullptr);
    int count = 0;
    while (ok && mal_host_next_task(&tasks, &task)) {
        count++;
        ok = (count == 1 && task.kind == MAL_HOST_TASK_PROGRESS) ||
            (count == 2 && task.kind == MAL_HOST_TASK_TERMINAL &&
                task.result == MAL_HOST_TERMINAL_ERROR);
        mal_host_task_release(&tasks, &task);
    }
    ok = ok && count == 2 &&
        mal_host_operation_state(&tasks, operation) == MAL_HOST_OPERATION_INVALID;
    mal_host_tasks_free(&tasks);
    return ok;
}

static bool host_tasks_cancellation_wins(void) {
    MalHostTasks tasks;
    MalHostHandle operation = 0;
    MalHostHandle starting = 0;
    MalHostTask task;
    mal_host_tasks_init(&tasks);
    g_payload_releases = 0;
    g_payload_sum = 0;

    bool ok = mal_host_operation_start(&tasks, &operation) &&
        mal_host_operation_activate(&tasks, operation);
    for (int value = 5; ok && value <= 6; value++) {
        int *payload = task_payload(value);
        ok = payload != nullptr && mal_host_operation_progress(
            &tasks, operation, payload, task_payload_release);
        if (!ok && payload != nullptr) {
            free(payload);
        }
    }
    ok = ok && mal_host_operation_cancel(&tasks, operation) &&
        g_payload_releases == 2 && g_payload_sum == 11 &&
        mal_host_operation_cancel(&tasks, operation) &&
        !mal_host_operation_complete(
            &tasks, operation, MAL_HOST_TERMINAL_OK, nullptr, nullptr) &&
        mal_host_next_task(&tasks, &task) && task.kind == MAL_HOST_TASK_TERMINAL &&
        task.result == MAL_HOST_TERMINAL_CANCELLED;
    if (ok) {
        mal_host_task_release(&tasks, &task);
    }
    ok = ok && !mal_host_next_task(&tasks, &task) &&
        !mal_host_operation_cancel(&tasks, operation) &&
        mal_host_operation_start(&tasks, &starting) &&
        mal_host_operation_cancel(&tasks, starting) &&
        mal_host_next_task(&tasks, &task) && task.result == MAL_HOST_TERMINAL_CANCELLED;
    if (ok) {
        mal_host_task_release(&tasks, &task);
    }
    ok = ok && !mal_host_next_task(&tasks, &task);
    mal_host_tasks_free(&tasks);
    return ok;
}

static bool host_tasks_cancellation_keeps_other_progress(void) {
    MalHostTasks tasks;
    MalHostHandle cancelled = 0;
    MalHostHandle kept = 0;
    MalHostTask task;
    mal_host_tasks_init(&tasks);
    g_payload_releases = 0;
    g_payload_sum = 0;

    bool ok = mal_host_operation_start(&tasks, &cancelled) &&
        mal_host_operation_activate(&tasks, cancelled) &&
        mal_host_operation_start(&tasks, &kept) &&
        mal_host_operation_activate(&tasks, kept);
    for (int value = 1; ok && value <= 6; value++) {
        int *payload = task_payload(value);
        ok = payload != nullptr && mal_host_operation_progress(
            &tasks, value % 2 == 1 ? cancelled : kept, payload, task_payload_release);
        if (!ok && payload != nullptr) {
            free(payload);
        }
    }
    // The first progress task of `cancelled` is already delivered when it is cancelled.
    if (ok && mal_host_next_task(&tasks, &task)) {
        ok = task.kind == MAL_HOST_TASK_PROGRESS && task.operation == cancelled &&
            task.data != nullptr && *(int *) task.data == 1;
        mal_host_task_release(&tasks, &task);
    } else {
        ok = false;
    }
    ok = ok && mal_host_operation_cancel(&tasks, cancelled) &&
        g_payload_releases == 3 && g_payload_sum == 1 + 3 + 5;
    for (int expected = 2; ok && expected <= 6; expected += 2) {
        if (!mal_host_next_task(&tasks, &task)) {
            ok = false;
            break;
        }
        ok = task.kind == MAL_HOST_TASK_PROGRESS && task.operation == kept &&
            task.data != nullptr && *(int *) task.data == expected;
        mal_host_task_release(&tasks, &task);
    }
    if (ok && mal_host_next_task(&tasks, &task)) {
        ok = task.kind == MAL_HOST_TASK_TERMINAL && task.operation == cancelled &&
            task.result == MAL_HOST_TERMINAL_CANCELLED;
        mal_host_task_release(&tasks, &task);
    } else {
        ok = false;
    }
    if (mal_host_next_task(&tasks, &task)) {
        ok = false;
        mal_host_task_release(&tasks, &task);
    }
    mal_host_tasks_free(&tasks);
    return ok;
}

#define POST_PRODUCERS 2
#define POSTS_PER_PRODUCER 32

typedef struct PostProducer {
    MalHost *host;
    MalHostHandle operation;
    int id;
    int count;
    bool ok;
} PostProducer;

static void *post_producer(void *data) {
    PostProducer *producer = data;
    struct timespec delay = {.tv_nsec = 5 * 1000000};
    while (nanosleep(&delay, &delay) < 0 && errno == EINTR) {
    }
    for (int sequence = 0; producer->ok && sequence < producer->count; sequence++) {
        int *payload = task_payload(producer->id * 1000 + sequence);
        producer->ok = payload != nullptr && mal_host_post_progress(
            producer->host,
            producer->operation,
            payload,
            task_payload_release);
        if (!producer->ok && payload != nullptr) {
            free(payload);
        }
    }
    int *terminal = task_payload(producer->id * 1000 + producer->count);
    bool completed = producer->ok && terminal != nullptr && mal_host_post_complete(
        producer->host,
        producer->operation,
        MAL_HOST_TERMINAL_OK,
        terminal,
        task_payload_release);
    if (!completed && terminal != nullptr) {
        free(terminal);
    }
    bool released = mal_reactor_release_work(&producer->host->reactor);
    producer->ok = completed && released;
    return nullptr;
}

static bool host_cross_thread_posts(void) {
    MalHost *host = g_cross_thread_host;
    PostProducer producers[POST_PRODUCERS] = {0};
    pthread_t threads[POST_PRODUCERS];
    bool started[POST_PRODUCERS] = {false};
    bool ok = host != nullptr && !mal_reactor_has_pending(&host->reactor);
    g_payload_releases = 0;
    g_payload_sum = 0;

    for (int id = 0; ok && id < POST_PRODUCERS; id++) {
        producers[id] = (PostProducer) {
            .host = host,
            .id = id + 1,
            .count = POSTS_PER_PRODUCER,
            .ok = true,
        };
        ok = mal_host_operation_start(&host->tasks, &producers[id].operation) &&
            mal_host_operation_activate(&host->tasks, producers[id].operation) &&
            mal_reactor_retain_work(&host->reactor);
        if (ok) {
            started[id] = pthread_create(
                &threads[id], nullptr, post_producer, &producers[id]) == 0;
            ok = started[id];
            if (!started[id]) {
                (void) mal_reactor_release_work(&host->reactor);
            }
        }
    }

    while (mal_reactor_has_pending(&host->reactor)) {
        mal_reactor_wait(&host->reactor);
    }
    for (int id = 0; id < POST_PRODUCERS; id++) {
        if (started[id]) {
            ok = pthread_join(threads[id], nullptr) == 0 && producers[id].ok && ok;
        }
    }

    int next_sequence[POST_PRODUCERS] = {0};
    int terminals = 0;
    MalHostTask task;
    while (mal_host_next_task(&host->tasks, &task)) {
        int value = *(int *) task.data;
        int id = value / 1000 - 1;
        int sequence = value % 1000;
        bool known = id >= 0 && id < POST_PRODUCERS &&
            task.operation == producers[id].operation;
        if (task.kind == MAL_HOST_TASK_PROGRESS) {
            ok = known && sequence == next_sequence[id] && ok;
            if (known) {
                next_sequence[id]++;
            }
        } else {
            ok = known && task.kind == MAL_HOST_TASK_TERMINAL &&
                task.result == MAL_HOST_TERMINAL_OK &&
                sequence == POSTS_PER_PRODUCER &&
                next_sequence[id] == POSTS_PER_PRODUCER && ok;
            terminals++;
        }
        mal_host_task_release(&host->tasks, &task);
    }
    for (int id = 0; id < POST_PRODUCERS; id++) {
        if (mal_host_operation_state(&host->tasks, producers[id].operation) !=
            MAL_HOST_OPERATION_INVALID) {
            (void) mal_host_operation_cancel(&host->tasks, producers[id].operation);
            if (mal_host_next_task(&host->tasks, &task)) {
                mal_host_task_release(&host->tasks, &task);
            }
            ok = false;
        }
    }
    int expected_releases = POST_PRODUCERS * (POSTS_PER_PRODUCER + 1);
    return ok && terminals == POST_PRODUCERS &&
        g_payload_releases == expected_releases &&
        mal_host_posted_pending(&host->posted_tasks) == 0 &&
        !mal_host_has_pending_work(host);
}

static bool host_post_cancellation(void) {
    MalHost *host = g_cross_thread_host;
    PostProducer producer = {
        .host = host,
        .id = 3,
        .count = 2,
        .ok = true,
    };
    pthread_t thread;
    g_payload_releases = 0;
    g_payload_sum = 0;
    bool ok = host != nullptr &&
        mal_host_operation_start(&host->tasks, &producer.operation) &&
        mal_host_operation_activate(&host->tasks, producer.operation) &&
        mal_reactor_retain_work(&host->reactor);
    bool started = ok && pthread_create(&thread, nullptr, post_producer, &producer) == 0;
    if (ok && !started) {
        (void) mal_reactor_release_work(&host->reactor);
        ok = false;
    }
    if (started) {
        ok = pthread_join(thread, nullptr) == 0 && producer.ok && ok;
    }

    /* The worker owns the posted batch, but it has not reached neutral tasks yet.
     * Main-thread cancellation wins before the reactor drains that batch. */
    ok = mal_host_operation_cancel(&host->tasks, producer.operation) && ok;
    mal_reactor_wait(&host->reactor);
    MalHostTask task = {0};
    ok = mal_host_next_task(&host->tasks, &task) &&
        task.kind == MAL_HOST_TASK_TERMINAL &&
        task.result == MAL_HOST_TERMINAL_CANCELLED && ok;
    if (task._node != nullptr) {
        mal_host_task_release(&host->tasks, &task);
    }
    return ok && !mal_host_next_task(&host->tasks, &task) &&
        g_payload_releases == producer.count + 1 &&
        !mal_host_has_pending_work(host);
}

static bool host_post_shutdown_and_idle(void) {
    MalHost *host = g_cross_thread_host;
    MalHostHandle operation = 0;
    g_payload_releases = 0;
    g_payload_sum = 0;
    bool ok = host != nullptr &&
        mal_host_operation_start(&host->tasks, &operation) &&
        mal_host_operation_activate(&host->tasks, operation);
    int *accepted = task_payload(41);
    ok = ok && accepted != nullptr && mal_host_post_progress(
        host, operation, accepted, task_payload_release);
    if (!ok && accepted != nullptr) {
        free(accepted);
    }

    mal_host_shutdown(host);
    mal_host_shutdown(host);
    int *rejected = task_payload(99);
    bool rejected_owned = rejected != nullptr &&
        !mal_host_post_progress(host, operation, rejected, task_payload_release) &&
        *rejected == 99 && g_payload_releases == 0;
    free(rejected);

    MalHostTask task = {0};
    ok = ok && rejected_owned && !mal_host_posted_accepting(&host->posted_tasks) &&
        mal_host_tasks_pending(&host->tasks) == 1 &&
        mal_host_next_task(&host->tasks, &task) &&
        task.kind == MAL_HOST_TASK_PROGRESS && *(int *) task.data == 41;
    if (task._node != nullptr) {
        mal_host_task_release(&host->tasks, &task);
    }
    ok = mal_host_operation_cancel(&host->tasks, operation) && ok;
    task = (MalHostTask) {0};
    ok = mal_host_next_task(&host->tasks, &task) &&
        task.result == MAL_HOST_TERMINAL_CANCELLED && ok;
    if (task._node != nullptr) {
        mal_host_task_release(&host->tasks, &task);
    }

    /* Consume the coalesced signal for the batch already drained by shutdown,
     * then prove an entirely idle wait returns without polling forever. */
    mal_reactor_wait(&host->reactor);
    i64 before = mal_reactor_now_ns();
    mal_reactor_wait(&host->reactor);
    i64 idle_ns = mal_reactor_now_ns() - before;
    return ok && g_payload_releases == 1 && g_payload_sum == 41 &&
        !mal_host_has_pending_work(host) && idle_ns < 100000000;
}

static bool dns_next_terminal(
    MalHost *host, MalHostHandle operation, MalHostTask *task) {
    while (mal_host_tasks_pending(&host->tasks) == 0 &&
        mal_reactor_has_pending(&host->reactor)) {
        mal_reactor_wait(&host->reactor);
    }
    return mal_host_next_task(&host->tasks, task) &&
        task->kind == MAL_HOST_TASK_TERMINAL && task->operation == operation;
}

static bool host_drain_reactor_and_is_idle(MalHost *host) {
    while (mal_reactor_has_pending(&host->reactor)) {
        mal_reactor_wait(&host->reactor);
    }
    return !mal_host_has_pending_work(host);
}

static bool dns_numeric_literals_bypass_workers(void) {
    MalHost *host = g_cross_thread_host;
    MalHostHandle ipv4 = 0;
    MalHostHandle ipv6 = 0;
    MalHostTask task = {0};
    bool ok = host != nullptr && mal_dns_workers(&host->dns) == 0 &&
        mal_dns_start(host, "127.0.0.1", "443", &ipv4) == MAL_DNS_START_OK &&
        mal_dns_start(host, "::1", "80", &ipv6) == MAL_DNS_START_OK &&
        mal_dns_workers(&host->dns) == 0;
    int families[2] = {0};
    MalHostHandle operations[2] = {ipv4, ipv6};
    for (int i = 0; ok && i < 2; i++) {
        ok = dns_next_terminal(host, operations[i], &task) &&
            task.result == MAL_HOST_TERMINAL_OK;
        MalDnsResult *result = task.data;
        socklen_t length = 0;
        const struct sockaddr *address = mal_dns_result_address(result, 0, &length);
        families[i] = address == nullptr ? 0 : address->sa_family;
        ok = ok && mal_dns_result_address_count(result) == 1 && length > 0 &&
            mal_dns_result_error(result).kind == MAL_DNS_ERROR_NONE;
        mal_host_task_release(&host->tasks, &task);
    }
    return ok && families[0] == AF_INET && families[1] == AF_INET6 &&
        !mal_reactor_has_pending(&host->reactor);
}

static bool dns_localhost_owned_addresses(void) {
    MalHost *host = g_cross_thread_host;
    MalHostHandle operation = 0;
    MalHostTask task = {0};
    bool ok = mal_dns_start(host, "localhost", "80", &operation) == MAL_DNS_START_OK &&
        operation != 0 && dns_next_terminal(host, operation, &task) &&
        task.result == MAL_HOST_TERMINAL_OK;
    bool ipv4 = false;
    bool ipv6 = false;
    if (ok) {
        MalDnsResult *result = task.data;
        ok = strcmp(mal_dns_result_hostname(result), "localhost") == 0 &&
            strcmp(mal_dns_result_service(result), "80") == 0 &&
            mal_dns_result_error(result).kind == MAL_DNS_ERROR_NONE &&
            mal_dns_result_address_count(result) > 0;
        for (usize i = 0; i < mal_dns_result_address_count(result); i++) {
            const struct sockaddr *address = mal_dns_result_address(result, i, nullptr);
            ipv4 = ipv4 || (address != nullptr && address->sa_family == AF_INET);
            ipv6 = ipv6 || (address != nullptr && address->sa_family == AF_INET6);
        }
    }
    if (task._node != nullptr) {
        mal_host_task_release(&host->tasks, &task);
    }
    return ok && (ipv4 || ipv6) && host_drain_reactor_and_is_idle(host);
}

typedef struct DnsResolverGate {
    pthread_mutex_t mutex;
    pthread_cond_t ready;
    bool block;
    bool entered;
    bool valid_hints;
    int calls;
    int releases;
} DnsResolverGate;

static void dns_gate_init(DnsResolverGate *gate, bool block) {
    memset(gate, 0, sizeof(*gate));
    pthread_mutex_init(&gate->mutex, nullptr);
    pthread_cond_init(&gate->ready, nullptr);
    gate->block = block;
    gate->valid_hints = true;
}

static void dns_gate_free(DnsResolverGate *gate) {
    pthread_cond_destroy(&gate->ready);
    pthread_mutex_destroy(&gate->mutex);
}

static void dns_gate_wait_entered(DnsResolverGate *gate) {
    pthread_mutex_lock(&gate->mutex);
    while (!gate->entered) {
        pthread_cond_wait(&gate->ready, &gate->mutex);
    }
    pthread_mutex_unlock(&gate->mutex);
}

static void dns_gate_release(DnsResolverGate *gate) {
    pthread_mutex_lock(&gate->mutex);
    gate->block = false;
    pthread_cond_broadcast(&gate->ready);
    pthread_mutex_unlock(&gate->mutex);
}

static int dns_test_resolver(
    const char *hostname,
    const char *service,
    const struct addrinfo *hints,
    struct addrinfo **addresses,
    void *data) {
    (void) hostname;
    (void) service;
    DnsResolverGate *gate = data;
    pthread_mutex_lock(&gate->mutex);
    gate->calls++;
    gate->entered = true;
    gate->valid_hints = gate->valid_hints && hints != nullptr &&
        hints->ai_family == AF_UNSPEC && hints->ai_socktype == SOCK_STREAM;
    pthread_cond_broadcast(&gate->ready);
    while (gate->block) {
        pthread_cond_wait(&gate->ready, &gate->mutex);
    }
    pthread_mutex_unlock(&gate->mutex);
    if (strcmp(hostname, "system.test") == 0) {
        errno = EIO;
        return EAI_SYSTEM;
    }
    if (strcmp(hostname, "nxdomain.test") == 0) {
        return EAI_NONAME;
    }

    struct addrinfo *ipv6 = calloc(1, sizeof(struct addrinfo));
    struct addrinfo *ipv4 = calloc(1, sizeof(struct addrinfo));
    struct sockaddr_in6 *address6 = calloc(1, sizeof(struct sockaddr_in6));
    struct sockaddr_in *address4 = calloc(1, sizeof(struct sockaddr_in));
    if (ipv6 == nullptr || ipv4 == nullptr || address6 == nullptr || address4 == nullptr) {
        free(ipv6);
        free(ipv4);
        free(address6);
        free(address4);
        return EAI_MEMORY;
    }
    address6->sin6_family = AF_INET6;
    address4->sin_family = AF_INET;
    ipv6->ai_family = AF_INET6;
    ipv6->ai_socktype = SOCK_STREAM;
    ipv6->ai_addr = (struct sockaddr *) address6;
    ipv6->ai_addrlen = sizeof(*address6);
    ipv6->ai_next = ipv4;
    ipv4->ai_family = AF_INET;
    ipv4->ai_socktype = SOCK_STREAM;
    ipv4->ai_addr = (struct sockaddr *) address4;
    ipv4->ai_addrlen = sizeof(*address4);
    *addresses = ipv6;
    return 0;
}

static void dns_test_resolver_release(struct addrinfo *addresses, void *data) {
    DnsResolverGate *gate = data;
    while (addresses != nullptr) {
        struct addrinfo *next = addresses->ai_next;
        free(addresses->ai_addr);
        free(addresses);
        addresses = next;
    }
    pthread_mutex_lock(&gate->mutex);
    gate->releases++;
    pthread_mutex_unlock(&gate->mutex);
}

typedef struct DnsTestHost {
    MalHost storage;
    MalHost *host;
} DnsTestHost;

static bool dns_test_host_init(DnsTestHost *context, DnsResolverGate *gate) {
    context->host = mal_host_init(&context->storage) ? &context->storage : nullptr;
    MalDnsConfig config = {
        .worker_count = 1,
        .queue_capacity = 1,
        .resolver = dns_test_resolver,
        .resolver_release = dns_test_resolver_release,
        .resolver_data = gate,
    };
    return context->host != nullptr && mal_dns_configure(&context->host->dns, &config);
}

static void dns_test_host_free(DnsTestHost *context) {
    mal_host_free(context->host);
}

static bool dns_test_host_stop_and_is_idle(DnsTestHost *context) {
    mal_dns_shutdown(&context->host->dns);
    return host_drain_reactor_and_is_idle(context->host);
}

typedef struct DnsPostGate {
    pthread_mutex_t mutex;
    pthread_cond_t ready;
    bool entered;
    bool released;
} DnsPostGate;

static void dns_post_gate_init(DnsPostGate *gate) {
    memset(gate, 0, sizeof(*gate));
    pthread_mutex_init(&gate->mutex, nullptr);
    pthread_cond_init(&gate->ready, nullptr);
}

static void dns_post_gate_free(DnsPostGate *gate) {
    pthread_cond_destroy(&gate->ready);
    pthread_mutex_destroy(&gate->mutex);
}

static bool dns_post_gate_reject(void *data) {
    DnsPostGate *gate = data;
    pthread_mutex_lock(&gate->mutex);
    gate->entered = true;
    pthread_cond_broadcast(&gate->ready);
    while (!gate->released) {
        pthread_cond_wait(&gate->ready, &gate->mutex);
    }
    pthread_mutex_unlock(&gate->mutex);
    return false;
}

static void dns_post_gate_wait_entered(DnsPostGate *gate) {
    pthread_mutex_lock(&gate->mutex);
    while (!gate->entered) {
        pthread_cond_wait(&gate->ready, &gate->mutex);
    }
    pthread_mutex_unlock(&gate->mutex);
}

static void dns_post_gate_release(DnsPostGate *gate) {
    pthread_mutex_lock(&gate->mutex);
    gate->released = true;
    pthread_cond_broadcast(&gate->ready);
    pthread_mutex_unlock(&gate->mutex);
}

static bool dns_nxdomain_is_structured(void) {
    DnsResolverGate gate;
    DnsTestHost context = {0};
    dns_gate_init(&gate, false);
    bool ok = dns_test_host_init(&context, &gate);
    MalHostHandle operation = 0;
    MalHostTask task = {0};
    ok = ok && mal_dns_start(context.host, "nxdomain.test", "443", &operation) ==
        MAL_DNS_START_OK && dns_next_terminal(context.host, operation, &task) &&
        task.result == MAL_HOST_TERMINAL_ERROR;
    if (ok) {
        MalDnsResult *result = task.data;
        MalDnsError error = mal_dns_result_error(result);
        ok = error.kind == MAL_DNS_ERROR_RESOLVER && error.resolver_code == EAI_NONAME &&
            error.system_errno == 0 &&
            strcmp(mal_dns_result_hostname(result), "nxdomain.test") == 0 &&
            strcmp(mal_dns_result_service(result), "443") == 0 &&
            mal_dns_result_address_count(result) == 0;
    }
    if (task._node != nullptr) {
        mal_host_task_release(&context.host->tasks, &task);
    }
    ok = ok && gate.calls == 1 && gate.releases == 0 && gate.valid_hints &&
        dns_test_host_stop_and_is_idle(&context);
    dns_test_host_free(&context);
    dns_gate_free(&gate);
    return ok;
}

static bool dns_saturation_cancellation_and_wake(void) {
    DnsResolverGate gate;
    DnsTestHost context = {0};
    dns_gate_init(&gate, true);
    bool ok = dns_test_host_init(&context, &gate);
    MalHostHandle first = 0;
    MalHostHandle second = 0;
    MalHostHandle rejected = 99;
    ok = ok && mal_dns_workers(&context.host->dns) == 0 &&
        mal_dns_start(context.host, "first.test", "80", &first) == MAL_DNS_START_OK;
    if (ok) {
        dns_gate_wait_entered(&gate);
    }
    ok = ok && mal_dns_workers(&context.host->dns) == 1 &&
        mal_dns_start(context.host, "second.test", "80", &second) == MAL_DNS_START_OK &&
        mal_dns_queued(&context.host->dns) == 1 &&
        mal_dns_start(context.host, "third.test", "80", &rejected) ==
            MAL_DNS_START_SATURATED && rejected == 0;

    /* The worker may post before cancellation returns, but the reactor has not
     * drained it, so logical cancellation still owns the sole terminal task. */
    dns_gate_release(&gate);
    while (mal_host_posted_pending(&context.host->posted_tasks) == 0) {
        struct timespec delay = {.tv_nsec = 1000000};
        while (nanosleep(&delay, &delay) < 0 && errno == EINTR) {
        }
    }
    ok = mal_dns_cancel(context.host, first) && ok;
    while (mal_reactor_has_pending(&context.host->reactor)) {
        mal_reactor_wait(&context.host->reactor);
    }

    int terminals = 0;
    bool cancelled = false;
    bool ordered = false;
    MalHostTask task = {0};
    while (mal_host_next_task(&context.host->tasks, &task)) {
        terminals++;
        if (task.operation == first) {
            cancelled = task.result == MAL_HOST_TERMINAL_CANCELLED && task.data == nullptr;
        } else if (task.operation == second) {
            MalDnsResult *result = mal_host_task_take_data(&context.host->tasks, &task);
            const struct sockaddr *zero = mal_dns_result_address(result, 0, nullptr);
            const struct sockaddr *one = mal_dns_result_address(result, 1, nullptr);
            ordered = task.result == MAL_HOST_TERMINAL_OK && zero != nullptr && one != nullptr &&
                zero->sa_family == AF_INET6 && one->sa_family == AF_INET;
            mal_dns_result_release(result);
        } else {
            ok = false;
        }
        mal_host_task_release(&context.host->tasks, &task);
    }
    ok = ok && terminals == 2 && cancelled && ordered && gate.calls == 2 &&
        gate.releases == 2 && gate.valid_hints &&
        !mal_host_has_pending_work(context.host);
    dns_test_host_free(&context);
    dns_gate_free(&gate);
    return ok;
}

static bool dns_queued_cancel_releases_capacity(void) {
    DnsResolverGate gate;
    DnsTestHost context = {0};
    dns_gate_init(&gate, true);
    bool ok = dns_test_host_init(&context, &gate);
    MalHostHandle first = 0;
    MalHostHandle cancelled = 0;
    MalHostHandle replacement = 0;
    ok = ok && mal_dns_start(context.host, "first.test", "80", &first) ==
        MAL_DNS_START_OK;
    if (ok) dns_gate_wait_entered(&gate);
    ok = ok && mal_dns_start(context.host, "cancelled.test", "80", &cancelled) ==
        MAL_DNS_START_OK && mal_dns_queued(&context.host->dns) == 1;
    ok = ok && mal_dns_cancel(context.host, cancelled) &&
        mal_dns_queued(&context.host->dns) == 0;
    ok = ok && mal_dns_start(context.host, "replacement.test", "80", &replacement) ==
        MAL_DNS_START_OK && mal_dns_queued(&context.host->dns) == 1;

    MalHostHandle unrelated = 0;
    ok = ok && mal_host_operation_start(&context.host->tasks, &unrelated) &&
        mal_host_operation_activate(&context.host->tasks, unrelated) &&
        !mal_dns_cancel(context.host, unrelated) &&
        mal_host_operation_cancel(&context.host->tasks, unrelated);
    MalHostHandle invalid = 99;
    ok = ok && mal_dns_start(nullptr, "invalid.test", "80", &invalid) ==
        MAL_DNS_START_INVALID_ARGUMENT && invalid == 0;

    dns_gate_release(&gate);
    while (mal_reactor_has_pending(&context.host->reactor)) {
        mal_reactor_wait(&context.host->reactor);
    }
    int terminals = 0;
    MalHostTask task = {0};
    while (mal_host_next_task(&context.host->tasks, &task)) {
        terminals++;
        if (task.operation == cancelled || task.operation == unrelated) {
            ok = task.result == MAL_HOST_TERMINAL_CANCELLED && ok;
        } else if (task.operation == first || task.operation == replacement) {
            ok = task.result == MAL_HOST_TERMINAL_OK && ok;
        } else {
            ok = false;
        }
        mal_host_task_release(&context.host->tasks, &task);
    }
    ok = ok && terminals == 4 && gate.calls == 2 && gate.releases == 2 &&
        !mal_host_has_pending_work(context.host);
    dns_test_host_free(&context);
    dns_gate_free(&gate);
    return ok;
}

static bool dns_system_error_is_structured(void) {
    DnsResolverGate gate;
    DnsTestHost context = {0};
    dns_gate_init(&gate, false);
    bool ok = dns_test_host_init(&context, &gate);
    MalHostHandle operation = 0;
    MalHostTask task = {0};
    ok = ok && mal_dns_start(context.host, "system.test", "53", &operation) ==
        MAL_DNS_START_OK && dns_next_terminal(context.host, operation, &task) &&
        task.result == MAL_HOST_TERMINAL_ERROR;
    if (ok) {
        MalDnsResult *result = task.data;
        MalDnsError error = mal_dns_result_error(result);
        ok = error.kind == MAL_DNS_ERROR_SYSTEM && error.resolver_code == EAI_SYSTEM &&
            error.system_errno == EIO && strcmp(mal_dns_result_hostname(result), "system.test") ==
                0 &&
            strcmp(mal_dns_result_service(result), "53") == 0;
    }
    if (task._node != nullptr) {
        mal_host_task_release(&context.host->tasks, &task);
    }
    ok = ok && gate.calls == 1 && gate.releases == 0 &&
        dns_test_host_stop_and_is_idle(&context);
    dns_test_host_free(&context);
    dns_gate_free(&gate);
    return ok;
}

static bool dns_post_failure_preserves_request_ownership(void) {
    DnsResolverGate resolver_gate;
    DnsPostGate post_gate;
    DnsTestHost context = {0};
    dns_gate_init(&resolver_gate, false);
    dns_post_gate_init(&post_gate);
    bool ok = dns_test_host_init(&context, &resolver_gate);
    if (ok) {
        mal_host_posted_tasks_free(&context.host->posted_tasks);
        ok = mal_host_posted_tasks_init(
            &context.host->posted_tasks, dns_post_gate_reject, &post_gate);
    }

    MalHostHandle operation = 0;
    ok = ok && mal_dns_start(context.host, "nxdomain.test", "443", &operation) ==
        MAL_DNS_START_OK;
    if (ok) {
        dns_post_gate_wait_entered(&post_gate);
    }
    ok = ok && mal_dns_cancel(context.host, operation);
    MalHostTask task = {0};
    ok = ok && mal_host_next_task(&context.host->tasks, &task) &&
        task.kind == MAL_HOST_TASK_TERMINAL &&
        task.result == MAL_HOST_TERMINAL_CANCELLED && task.operation == operation;
    if (task._node != nullptr) {
        mal_host_task_release(&context.host->tasks, &task);
    }
    mal_dns_reap_completed(&context.host->dns);
    dns_post_gate_release(&post_gate);

    ok = dns_test_host_stop_and_is_idle(&context) && ok;
    ok = ok && mal_host_posted_pending(&context.host->posted_tasks) == 0 &&
        resolver_gate.calls == 1 && resolver_gate.releases == 0;
    dns_test_host_free(&context);
    dns_post_gate_free(&post_gate);
    dns_gate_free(&resolver_gate);
    return ok;
}

static void *dns_delayed_gate_release(void *data) {
    struct timespec delay = {.tv_nsec = 10 * 1000000};
    while (nanosleep(&delay, &delay) < 0 && errno == EINTR) {
    }
    dns_gate_release(data);
    return nullptr;
}

static bool dns_shutdown_joins_queued_and_inflight(void) {
    DnsResolverGate gate;
    DnsTestHost context = {0};
    dns_gate_init(&gate, true);
    bool ok = dns_test_host_init(&context, &gate);
    MalHostHandle first = 0;
    MalHostHandle second = 0;
    ok = ok && mal_dns_start(context.host, "inflight.test", "80", &first) ==
        MAL_DNS_START_OK;
    if (ok) {
        dns_gate_wait_entered(&gate);
    }
    ok = ok && mal_dns_start(context.host, "queued.test", "80", &second) ==
        MAL_DNS_START_OK && mal_dns_queued(&context.host->dns) == 1;
    pthread_t releaser;
    bool releaser_started = ok &&
        pthread_create(&releaser, nullptr, dns_delayed_gate_release, &gate) == 0;
    ok = ok && releaser_started;
    if (releaser_started) {
        mal_host_shutdown(context.host);
        ok = pthread_join(releaser, nullptr) == 0 && ok;
    } else {
        dns_gate_release(&gate);
        mal_host_shutdown(context.host);
    }

    MalHostHandle rejected = 7;
    ok = ok && !mal_dns_accepting(&context.host->dns) &&
        mal_dns_workers(&context.host->dns) == 0 && mal_dns_queued(&context.host->dns) == 0 &&
        mal_dns_start(context.host, "127.0.0.1", "80", &rejected) ==
            MAL_DNS_START_SHUTDOWN && rejected == 0;
    int terminals = 0;
    MalHostTask task = {0};
    while (mal_host_next_task(&context.host->tasks, &task)) {
        terminals++;
        ok = task.kind == MAL_HOST_TASK_TERMINAL &&
            task.result == MAL_HOST_TERMINAL_CANCELLED && ok;
        mal_host_task_release(&context.host->tasks, &task);
    }
    /* Shutdown may leave only a coalesced wake byte, never retained worker work. */
    mal_reactor_wait(&context.host->reactor);
    ok = ok && terminals == 2 && gate.calls == 1 && gate.releases == 1 &&
        !mal_reactor_has_pending(&context.host->reactor) &&
        mal_host_operations_pending(&context.host->tasks) == 0;
    dns_test_host_free(&context);
    dns_gate_free(&gate);
    return ok;
}

/* Sleeper i sleeps (SLEEPER_COUNT - i) steps, so completion order is i =
 * N-1, N-2, ..., 0 (shortest sleep finishes first). */
static void sleeper(void *arg) {
    intptr_t id = (intptr_t) arg;
    MalScheduler *s = mal_current_scheduler;
    i64 ms = (i64) (SLEEPER_COUNT - id) * SLEEP_STEP_MS;
    mal_sched_sleep_ns(s, ms * 1000000);
    if (g_wake_len < SLEEPER_COUNT) {
        g_wake_order[g_wake_len++] = (int) id;
    }
    g_sleepers_done++;
}

static void pipe_reader(void *arg) {
    (void) arg;
    MalScheduler *s = mal_current_scheduler;
    mal_sched_wait_fd(s, g_pipe[0], MAL_IO_READ);
    unsigned char b = 0;
    ssize_t n = read(g_pipe[0], &b, 1);
    if (n == 1) {
        g_byte_read = (int) b;
    }
    g_reader_done = true;
}

static void pipe_writer(void *arg) {
    (void) arg;
    MalScheduler *s = mal_current_scheduler;
    /* Sleep first, so the reader is definitely parked on the reactor before the
     * byte is written — proving the wake comes from fd readiness, not ordering. */
    mal_sched_sleep_ns(s, 5 * 1000000);
    ssize_t n = write(g_pipe[1], &g_byte_written, 1);
    (void) n;
    g_writer_done = true;
}

typedef struct BlockingGate {
    pthread_mutex_t mutex;
    pthread_cond_t ready;
    bool release;
    int entered;
    int destroyed;
} BlockingGate;

typedef struct BlockingPayload {
    BlockingGate *gate;
    int value;
} BlockingPayload;

static void blocking_test_run(void *data) {
    BlockingPayload *payload = data;
    BlockingGate *gate = payload->gate;
    pthread_mutex_lock(&gate->mutex);
    gate->entered++;
    pthread_cond_broadcast(&gate->ready);
    while (!gate->release) pthread_cond_wait(&gate->ready, &gate->mutex);
    pthread_mutex_unlock(&gate->mutex);
    payload->value *= 3;
}

static void blocking_test_destroy(void *data) {
    BlockingPayload *payload = data;
    pthread_mutex_lock(&payload->gate->mutex);
    payload->gate->destroyed++;
    pthread_cond_broadcast(&payload->gate->ready);
    pthread_mutex_unlock(&payload->gate->mutex);
    free(payload);
}

static bool blocking_work_process_payload_capacity(void) {
    MalHost first;
    MalHost second;
    if (!mal_host_init(&first)) return false;
    if (!mal_host_init(&second)) {
        mal_host_free(&first);
        return false;
    }
    usize baseline = mal_blocking_work_retained_bytes();
    usize jobs_baseline = mal_blocking_work_retained_jobs();
    MalBlockingWorkReservation large = {0};
    MalBlockingWorkReservation small = {0};
    MalBlockingWorkReservation zero = {0};
    bool ok = baseline == 0 && jobs_baseline == 0 && mal_blocking_work_reserve(
        &first, (usize) 512 * 1024 * 1024, &large);
    ok = ok && large.active && mal_blocking_work_retained_bytes() == (usize) 512 * 1024 * 1024 &&
        mal_blocking_work_retained_jobs() == jobs_baseline + 1;
    ok = ok && mal_blocking_work_reserve(&second, 0, &zero) && zero.active &&
        mal_blocking_work_retained_bytes() == (usize) 512 * 1024 * 1024 &&
        mal_blocking_work_retained_jobs() == jobs_baseline + 2;
    mal_blocking_work_reservation_release(&zero);
    ok = ok && mal_blocking_work_retained_jobs() == jobs_baseline + 1;
    ok = ok && !mal_blocking_work_reserve(&second, 1, &small) && !small.active &&
        mal_blocking_work_retained_bytes() == (usize) 512 * 1024 * 1024 &&
        mal_blocking_work_retained_jobs() == jobs_baseline + 1;
    ok = ok && !mal_blocking_work_reserve(&second, 1, &large) && large.active &&
        large.bytes == (usize) 512 * 1024 * 1024 &&
        mal_blocking_work_retained_jobs() == jobs_baseline + 1;
    mal_blocking_work_reservation_release(&large);
    mal_blocking_work_reservation_release(&large);
    ok = ok && mal_blocking_work_retained_bytes() == baseline &&
        mal_blocking_work_retained_jobs() == jobs_baseline;
    ok = ok && mal_blocking_work_reserve(&second, 1, &small);
    ok = ok && small.active && mal_blocking_work_retained_bytes() == baseline + 1 &&
        mal_blocking_work_retained_jobs() == jobs_baseline + 1;
    mal_host_shutdown(&second);
    MalHostHandle operation;
    ok = ok && !mal_blocking_work_start(&second, blocking_test_run, nullptr,
        blocking_test_destroy, &small, &operation, false) && small.active &&
        mal_blocking_work_retained_bytes() == baseline + 1 &&
        mal_blocking_work_retained_jobs() == jobs_baseline + 1;
    mal_blocking_work_reservation_release(&small);
    mal_blocking_work_reservation_release(&zero);
    mal_host_free(&second);
    mal_host_free(&first);
    return ok && mal_blocking_work_retained_bytes() == baseline &&
        mal_blocking_work_retained_jobs() == jobs_baseline;
}

static bool blocking_work_process_job_capacity(void) {
    MalHost first;
    MalHost second;
    if (!mal_host_init(&first)) return false;
    if (!mal_host_init(&second)) {
        mal_host_free(&first);
        return false;
    }
    enum { JOB_LIMIT = 1024 };
    MalBlockingWorkReservation reservations[JOB_LIMIT] = {0};
    usize bytes_baseline = mal_blocking_work_retained_bytes();
    usize jobs_baseline = mal_blocking_work_retained_jobs();
    int admitted = 0;
    for (; admitted < JOB_LIMIT; admitted++) {
        MalHost *host = admitted < JOB_LIMIT / 2 ? &first : &second;
        if (!mal_blocking_work_reserve(host, 0, &reservations[admitted])) break;
    }
    bool ok = bytes_baseline == 0 && jobs_baseline == 0 && admitted == JOB_LIMIT &&
        mal_blocking_work_retained_bytes() == bytes_baseline &&
        mal_blocking_work_retained_jobs() == jobs_baseline + JOB_LIMIT;
    MalBlockingWorkReservation denied = {0};
    ok = ok && !mal_blocking_work_reserve(&second, 0, &denied) && !denied.active &&
        mal_blocking_work_retained_jobs() == jobs_baseline + JOB_LIMIT;
    if (admitted > 0) {
        mal_blocking_work_reservation_release(&reservations[0]);
        mal_blocking_work_reservation_release(&reservations[0]);
        ok = ok && mal_blocking_work_retained_jobs() == jobs_baseline + (usize) admitted - 1 &&
            mal_blocking_work_reserve(&second, 0, &reservations[0]) &&
            mal_blocking_work_retained_jobs() == jobs_baseline + (usize) admitted;
    }
    for (int i = 0; i < admitted; i++) mal_blocking_work_reservation_release(&reservations[i]);
    mal_blocking_work_reservation_release(&denied);
    mal_host_free(&second);
    mal_host_free(&first);
    return ok && mal_blocking_work_retained_bytes() == bytes_baseline &&
        mal_blocking_work_retained_jobs() == jobs_baseline;
}

static bool blocking_work_concurrency_and_ownership(void) {
    MalHost host;
    if (!mal_host_init(&host)) return false;
    usize baseline = mal_blocking_work_retained_bytes();
    usize jobs_baseline = mal_blocking_work_retained_jobs();
    BlockingGate gate = {0};
    pthread_mutex_init(&gate.mutex, nullptr);
    pthread_cond_init(&gate.ready, nullptr);
    bool ok = true;
    int started = 0;
    for (int i = 1; i <= 12; i++) {
        BlockingPayload *payload = malloc(sizeof(*payload));
        if (payload == nullptr) { ok = false; break; }
        *payload = (BlockingPayload) {.gate = &gate, .value = i};
        MalHostHandle operation;
        MalBlockingWorkReservation reservation = {0};
        if (!mal_blocking_work_reserve(&host, sizeof(*payload), &reservation) ||
            !mal_blocking_work_start(&host, blocking_test_run, payload,
                blocking_test_destroy, &reservation, &operation, false)) {
            mal_blocking_work_reservation_release(&reservation);
            free(payload);
            ok = false;
            break;
        }
        if (reservation.active || reservation.bytes != 0) ok = false;
        started++;
    }
    struct timespec deadline;
    clock_gettime(CLOCK_REALTIME, &deadline);
    deadline.tv_sec += 2;
    pthread_mutex_lock(&gate.mutex);
    while (ok && gate.entered < 2) {
        if (pthread_cond_timedwait(&gate.ready, &gate.mutex, &deadline) != 0) ok = false;
    }
    ok = ok && mal_host_has_pending_work(&host) && gate.destroyed == 0 &&
        mal_blocking_work_retained_bytes() == baseline + (usize) started * sizeof(BlockingPayload) &&
        mal_blocking_work_retained_jobs() == jobs_baseline + (usize) started;
    gate.release = true;
    pthread_cond_broadcast(&gate.ready);
    pthread_mutex_unlock(&gate.mutex);
    while (ok && mal_host_posted_pending(&host.posted_tasks) == 0 &&
        mal_host_tasks_pending(&host.tasks) == 0) {
        mal_reactor_wait(&host.reactor);
    }
    ok = ok && mal_blocking_work_retained_bytes() ==
        baseline + (usize) started * sizeof(BlockingPayload) &&
        mal_blocking_work_retained_jobs() == jobs_baseline + (usize) started;
    int count = 0;
    int sum = 0;
    while (count < started) {
        mal_host_drain_posted(&host);
        MalHostTask task;
        while (mal_host_next_task(&host.tasks, &task)) {
            BlockingPayload *payload = mal_blocking_work_result_data(task.data);
            ok = ok && task.result == MAL_HOST_TERMINAL_OK;
            sum += payload->value;
            count++;
            mal_host_task_release(&host.tasks, &task);
            ok = ok && mal_blocking_work_retained_bytes() ==
                baseline + (usize) (started - count) * sizeof(BlockingPayload) &&
                mal_blocking_work_retained_jobs() == jobs_baseline + (usize) (started - count);
        }
        if (count < started) mal_reactor_wait(&host.reactor);
    }
    ok = ok && count == 12 && sum == 234 && gate.destroyed == 12 &&
        mal_blocking_work_retained_bytes() == baseline &&
        mal_blocking_work_retained_jobs() == jobs_baseline &&
        host_drain_reactor_and_is_idle(&host);
    mal_host_shutdown(&host);
    MalHostHandle rejected;
    MalBlockingWorkReservation reservation = {0};
    ok = ok && !mal_blocking_work_reserve(&host, 0, &reservation) &&
        !mal_blocking_work_start(&host, blocking_test_run, nullptr,
            blocking_test_destroy, &reservation, &rejected, false);
    mal_host_free(&host);
    pthread_cond_destroy(&gate.ready);
    pthread_mutex_destroy(&gate.mutex);
    return ok && mal_blocking_work_retained_jobs() == jobs_baseline;
}

static void *blocking_shutdown_release(void *data) {
    BlockingGate *gate = data;
    struct timespec deadline;
    clock_gettime(CLOCK_REALTIME, &deadline);
    deadline.tv_sec += 2;
    pthread_mutex_lock(&gate->mutex);
    while (gate->destroyed == 0) {
        if (pthread_cond_timedwait(&gate->ready, &gate->mutex, &deadline) != 0) break;
    }
    gate->release = true;
    pthread_cond_broadcast(&gate->ready);
    pthread_mutex_unlock(&gate->mutex);
    return nullptr;
}

static bool blocking_work_failed_post_wakes_reaper(void) {
    MalHost host;
    if (!mal_host_init(&host)) return false;
    BlockingGate gate = {.mutex = PTHREAD_MUTEX_INITIALIZER, .ready = PTHREAD_COND_INITIALIZER};
    BlockingPayload *payload = malloc(sizeof(*payload));
    MalBlockingWorkReservation reservation = {0};
    MalHostHandle operation = 0;
    bool started = false;
    if (payload != nullptr) {
        *payload = (BlockingPayload) {.gate = &gate, .value = 1};
        started = mal_blocking_work_reserve(&host, sizeof(*payload), &reservation) &&
            mal_blocking_work_start(&host, blocking_test_run, payload,
                blocking_test_destroy, &reservation, &operation, false);
        if (!started) {
            mal_blocking_work_reservation_release(&reservation);
            free(payload);
        }
    }

    bool ok = started && mal_reactor_retain_work(&host.reactor);
    (void) mal_host_posted_shutdown(&host.posted_tasks, &host.tasks);
    int expired = 0;
    MalTimer deadline = {
        .deadline_ns = mal_reactor_now_ns() + 1000000000,
        .heap_index = -1,
        .waker = {.fn = count_wake, .data = &expired},
    };
    mal_reactor_add_timer(&host.reactor, &deadline);
    pthread_mutex_lock(&gate.mutex);
    gate.release = true;
    pthread_cond_broadcast(&gate.ready);
    pthread_mutex_unlock(&gate.mutex);
    if (ok) {
        while (!expired && mal_host_tasks_pending(&host.tasks) == 0) mal_reactor_wait(&host.reactor);
        MalHostTask task;
        ok = !expired && mal_host_next_task(&host.tasks, &task);
        if (ok) {
            ok = task.operation == operation && task.result == MAL_HOST_TERMINAL_CANCELLED;
            mal_host_task_release(&host.tasks, &task);
        }
        (void) mal_reactor_release_work(&host.reactor);
    }
    mal_reactor_cancel_timer(&host.reactor, &deadline);
    mal_host_free(&host);
    pthread_cond_destroy(&gate.ready);
    pthread_mutex_destroy(&gate.mutex);
    return ok && gate.destroyed == 1;
}

static bool blocking_work_shutdown_ownership(bool reject_posts) {
    MalHost host;
    if (!mal_host_init(&host)) return false;
    usize baseline = mal_blocking_work_retained_bytes();
    usize jobs_baseline = mal_blocking_work_retained_jobs();
    BlockingGate gate = {0};
    pthread_mutex_init(&gate.mutex, nullptr);
    pthread_cond_init(&gate.ready, nullptr);
    int started = 0;
    bool moved = true;
    for (int i = 0; i < 12; i++) {
        BlockingPayload *payload = malloc(sizeof(*payload));
        if (payload == nullptr) break;
        *payload = (BlockingPayload) {.gate = &gate, .value = i};
        MalHostHandle operation;
        MalBlockingWorkReservation reservation = {0};
        if (!mal_blocking_work_reserve(&host, sizeof(*payload), &reservation) ||
            !mal_blocking_work_start(&host, blocking_test_run, payload,
                blocking_test_destroy, &reservation, &operation, false)) {
            mal_blocking_work_reservation_release(&reservation);
            free(payload);
            break;
        }
        if (reservation.active || reservation.bytes != 0) moved = false;
        started++;
    }
    bool ok = moved && mal_blocking_work_retained_bytes() ==
        baseline + (usize) started * sizeof(BlockingPayload) &&
        mal_blocking_work_retained_jobs() == jobs_baseline + (usize) started;
    pthread_t releaser;
    bool thread_started = pthread_create(&releaser, nullptr, blocking_shutdown_release, &gate) == 0;
    ok = ok && thread_started;
    if (!thread_started) {
        pthread_mutex_lock(&gate.mutex);
        gate.release = true;
        pthread_cond_broadcast(&gate.ready);
        pthread_mutex_unlock(&gate.mutex);
    }
    if (reject_posts) {
        (void) mal_host_posted_shutdown(&host.posted_tasks, &host.tasks);
    }
    mal_host_shutdown(&host);
    if (thread_started) pthread_join(releaser, nullptr);
    if (reject_posts) ok = ok && mal_blocking_work_retained_bytes() == baseline &&
        mal_blocking_work_retained_jobs() == jobs_baseline;
    int completed = 0;
    int cancelled = 0;
    MalHostTask task;
    while (mal_host_next_task(&host.tasks, &task)) {
        if (task.result == MAL_HOST_TERMINAL_CANCELLED) cancelled++;
        else if (task.result != MAL_HOST_TERMINAL_OK) ok = false;
        completed++;
        mal_host_task_release(&host.tasks, &task);
    }
    ok = ok && started == 12 && completed == 12 && cancelled > 0 &&
        gate.destroyed == 12 && mal_blocking_work_retained_bytes() == baseline &&
        mal_blocking_work_retained_jobs() == jobs_baseline &&
        host_drain_reactor_and_is_idle(&host);
    mal_host_free(&host);
    pthread_cond_destroy(&gate.ready);
    pthread_mutex_destroy(&gate.mutex);
    return ok;
}

int main(void) {
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    g_cross_thread_host = mal_host_attach(vm);

    MalScheduler sched;
    mal_sched_init(&sched, vm);

    if (pipe(g_pipe) == 0) {
        fcntl(g_pipe[0], F_SETFL, O_NONBLOCK);
        fcntl(g_pipe[1], F_SETFL, O_NONBLOCK);
    }

    for (intptr_t i = 0; i < SLEEPER_COUNT; i++) {
        mal_sched_spawn(&sched, sleeper, (void *) i);
    }
    mal_sched_spawn(&sched, pipe_reader, nullptr);
    mal_sched_spawn(&sched, pipe_writer, nullptr);

    mal_sched_run(&sched);
    mal_sched_shutdown();

    // Check 2a: sleepers all finished.
    bool all_slept = g_sleepers_done == SLEEPER_COUNT && g_wake_len == SLEEPER_COUNT;

    // Check 2b: they woke in deadline order (id N-1, N-2, ..., 0).
    bool order_ok = all_slept;
    for (int i = 0; i < g_wake_len; i++) {
        if (g_wake_order[i] != SLEEPER_COUNT - 1 - i) {
            order_ok = false;
        }
    }

    // Check: pipe reader was woken by fd readiness and read the exact byte.
    bool pipe_ok = g_reader_done && g_writer_done && g_byte_read == (int) g_byte_written;

    if (g_pipe[0] >= 0) {
        close(g_pipe[0]);
    }
    if (g_pipe[1] >= 0) {
        close(g_pipe[1]);
    }

    struct {
        const char *name;
        bool ok;
    } checks[] = {
        {"all sleepers woke", all_slept},
        {"sleepers woke in deadline order", order_ok},
        {"pipe reader woken by fd readiness, got byte", pipe_ok},
        {"same fd supports independent read and write ops", reactor_concurrent_interests()},
        {"a wake before the wait runs without blocking", reactor_wake_before_wait()},
        {"posted work still wakes the reactor to release its last retain", reactor_posted_work_releases_final_retain()},
        {"cancelled readiness does not wake", reactor_cancellation()},
        {"deferred ops preserve cancellation and callback boundaries", reactor_deferred_op()},
        {"one-shot readiness rearms without duplicate wake", reactor_rearm_is_one_shot()},
        {"backend registration failure leaves op inactive", reactor_registration_failure()},
        {"callback cancellation permits owner free", reactor_callback_can_free_owner()},
        {"host tasks preserve FIFO ownership", host_tasks_fifo()},
        {"host operation handles reject stale and cross-host reuse", host_tasks_stale_handles()},
        {"first terminal completion wins exactly once", host_tasks_completion_wins()},
        {"cancellation suppresses progress and wins exactly once", host_tasks_cancellation_wins()},
        {"cancellation keeps other operations' progress", host_tasks_cancellation_keeps_other_progress()},
        {"pthread producers wake and preserve per-producer FIFO", host_cross_thread_posts()},
        {"main cancellation rejects an owned posted completion", host_post_cancellation()},
        {"numeric IPv4/IPv6 DNS bypasses the worker pool", dns_numeric_literals_bypass_workers()},
        {"localhost resolves to owned IP addresses", dns_localhost_owned_addresses()},
        {"NXDOMAIN carries resolver and request metadata", dns_nxdomain_is_structured()},
        {"DNS bounds its queue, wakes, preserves order, and cancels stale completion", dns_saturation_cancellation_and_wake()},
        {"DNS queued cancellation releases capacity and rejects foreign handles", dns_queued_cancel_releases_capacity()},
        {"DNS preserves resolver system errors and request metadata", dns_system_error_is_structured()},
        {"DNS rejected posting preserves in-flight request ownership", dns_post_failure_preserves_request_ownership()},
        {"DNS shutdown joins queued/in-flight work and releases retains", dns_shutdown_joins_queued_and_inflight()},
        {"shutdown drains accepted posts, rejects new ownership, and idles", host_post_shutdown_and_idle()},
        {"blocking payload reservations share a process cap across hosts", blocking_work_process_payload_capacity()},
        {"zero-byte blocking reservations share a process job cap across hosts", blocking_work_process_job_capacity()},
        {"blocking jobs run concurrently and transfer payload ownership exactly once", blocking_work_concurrency_and_ownership()},
        {"blocking shutdown releases queued and running payloads exactly once", blocking_work_shutdown_ownership(false)},
        {"failed blocking posts retire operations and release payloads", blocking_work_shutdown_ownership(true)},
        {"failed blocking posts wake the reaper while other work is pending", blocking_work_failed_post_wakes_reaper()},
    };
    int total = (int) (sizeof(checks) / sizeof(checks[0]));
    int passed = 0;
    for (int i = 0; i < total; i++) {
        if (checks[i].ok) {
            passed++;
        } else {
            printf("reactortest CHECK FAIL: %s\n", checks[i].name);
        }
    }
    printf(
        "reactortest: sleepers=%d/%d order=[%d %d %d %d] byte r=%d w=%d\n",
        g_sleepers_done,
        SLEEPER_COUNT,
        g_wake_len > 0 ? g_wake_order[0] : -1,
        g_wake_len > 1 ? g_wake_order[1] : -1,
        g_wake_len > 2 ? g_wake_order[2] : -1,
        g_wake_len > 3 ? g_wake_order[3] : -1,
        g_byte_read,
        (int) g_byte_written);
    printf("reactortest PASS %d/%d\n", passed, total);

    mal_gc_collect(vm);
    mal_host_detach(vm);
    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
    return passed == total ? 0 : 1;
}
