/*
 * Runs two isolates of one compiled program in one process, each on a thread of its
 * own, and hands them turns so they interleave on the same compiled code: each runs
 * its main module, they call the global `step` alternately, then the first is torn
 * down while the second collects and steps on. The program prints what it observes;
 * the harness prints only a failing isolate's diagnostic, on stderr.
 *
 * Usage: harness <own|shared>
 *
 * `shared` is the control for the layout before isolate-local state, where every VM
 * reached the image's own rows: the second VM reaches the first one's compiled state.
 * A failure exits at once, without tearing anything down, since shared state then
 * holds references into both heaps.
 */
#include "mal_poc.h"

#include <pthread.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "gc.h"
#include "isolate.h"
#include "object.h"
#include "vm.h"

typedef enum Command { NONE, CREATE, RUN, STEP, COLLECT, FREE } Command;

typedef struct Worker {
    int index;
    char *argv[3];
    pthread_t thread;
    pthread_mutex_t lock;
    pthread_cond_t changed;
    Command command;
    int value;
    bool failed;
    MalPocIsolate *isolate;
    MalVm *vm;
    /* The harness's own read of `step`, which lives as long as the isolate. */
    MalPocSite step_site;
} Worker;

typedef struct StepName {
    MalPocName name;
    char bytes[4];
} StepName;

static const StepName step_name = {
    .name = {.offset = offsetof(StepName, bytes), .length = 4},
    .bytes = {'s', 't', 'e', 'p'},
};

static bool exception_pending(MalVm *vm) {
    return vm->completion.kind == MAL_COMPLETION_THROW;
}

static bool fail(Worker *worker, const char *message) {
    fprintf(stderr, "isolate %d: %s\n", worker->index, message);
    return false;
}

static bool perform(Worker *worker, Command command, int value) {
    switch (command) {
    case CREATE:
        worker->isolate = mal_poc_isolate_new(2, worker->argv);
        worker->vm = mal_poc_isolate_vm(worker->isolate);
        return true;
    case RUN:
        return mal_poc_isolate_run(worker->isolate) == 0 || fail(worker, "the main module failed");
    case STEP: {
        MalValue step = mal_poc_global(worker->vm, &step_name.name, &worker->step_site);
        if (exception_pending(worker->vm)) return fail(worker, "the program defines no step");
        MalValue argument = mal_poc_int32(value);
        mal_poc_call(worker->vm, step, &argument, 1);
        return !exception_pending(worker->vm) || fail(worker, "step threw");
    }
    case COLLECT:
        mal_gc_collect(worker->vm);
        return true;
    case FREE:
        mal_object_unregister_prototype_cache(worker->step_site.cache);
        mal_poc_isolate_free(worker->isolate);
        return true;
    case NONE:
        break;
    }
    abort();
}

static void *work(void *argument) {
    Worker *worker = argument;
    mal_isolate_thread_entered();
    for (;;) {
        pthread_mutex_lock(&worker->lock);
        while (worker->command == NONE) pthread_cond_wait(&worker->changed, &worker->lock);
        Command command = worker->command;
        int value = worker->value;
        pthread_mutex_unlock(&worker->lock);

        bool done = perform(worker, command, value);

        pthread_mutex_lock(&worker->lock);
        worker->failed = !done;
        worker->command = NONE;
        pthread_cond_broadcast(&worker->changed);
        pthread_mutex_unlock(&worker->lock);
        if (command == FREE) return nullptr;
    }
}

/* Runs one command on the worker's thread and waits for it; a failure ends the process. */
static void order(Worker *worker, Command command, int value) {
    pthread_mutex_lock(&worker->lock);
    worker->command = command;
    worker->value = value;
    pthread_cond_broadcast(&worker->changed);
    while (worker->command != NONE) pthread_cond_wait(&worker->changed, &worker->lock);
    bool failed = worker->failed;
    pthread_mutex_unlock(&worker->lock);
    if (failed) {
        fflush(nullptr);
        _Exit(1);
    }
}

int main(int argc, char **argv) {
    if (argc != 2 || (strcmp(argv[1], "own") != 0 && strcmp(argv[1], "shared") != 0)) {
        fputs("usage: harness <own|shared>\n", stderr);
        return 2;
    }
    bool shared = strcmp(argv[1], "shared") == 0;
    MalPocLaunch launch = {.argc = argc, .argv = argv, .source_root = mal_poc_source_root};
    mal_poc_launch(&launch);
    mal_poc_prepare(&launch);

    static char *indexes[] = {"0", "1"};
    Worker workers[2];
    for (int index = 0; index < 2; index++) {
        Worker *worker = &workers[index];
        *worker = (Worker) {.index = index, .argv = {argv[0], indexes[index], nullptr}};
        pthread_mutex_init(&worker->lock, nullptr);
        pthread_cond_init(&worker->changed, nullptr);
        mal_isolate_thread_starting();
        if (pthread_create(&worker->thread, nullptr, work, worker) != 0) abort();
    }
    Worker *first = &workers[0];
    Worker *second = &workers[1];

    order(first, CREATE, 0);
    order(second, CREATE, 0);
    // The thread that owns the second VM waits for its next command, so its VM is idle.
    if (shared) second->vm->compiled_state = first->vm->compiled_state;
    order(first, RUN, 0);
    order(second, RUN, 0);
    for (int step = 1; step <= 2; step++) {
        order(first, STEP, step);
        order(second, STEP, step);
    }
    order(first, FREE, 0);
    for (int step = 3; step <= 4; step++) {
        order(second, COLLECT, 0);
        order(second, STEP, step);
    }
    order(second, FREE, 0);

    for (int index = 0; index < 2; index++) {
        if (pthread_join(workers[index].thread, nullptr) != 0) abort();
        mal_isolate_thread_joined();
    }
    return 0;
}
