#pragma once

#include "host_task.h"

typedef struct MalHost MalHost;
typedef struct MalBlockingWork {
    struct MalBlockingWorkState *state;
} MalBlockingWork;

typedef struct MalBlockingWorkReservation {
    usize bytes;
    bool active;
} MalBlockingWorkReservation;

typedef void (*MalBlockingWorkRun)(void *data);

// Single-owner token: zero-initialize, reserve before copying, and release on pre-start failure.
bool mal_blocking_work_reserve(
    MalHost *host, usize bytes, MalBlockingWorkReservation *reservation);
void mal_blocking_work_reservation_release(MalBlockingWorkReservation *reservation);
usize mal_blocking_work_retained_bytes(void);
usize mal_blocking_work_retained_jobs(void);
// Success moves the reservation and payload; must_run cleanup drains on workers during teardown.
bool mal_blocking_work_start(
    MalHost *host, MalBlockingWorkRun run, void *data,
    MalHostTaskDestroy destroy, MalBlockingWorkReservation *reservation,
    MalHostHandle *operation, bool must_run);
// Cancel the host operation and release its queued work if a worker has not taken it.
bool mal_blocking_work_cancel(MalHost *host, MalHostHandle operation);
// Borrow the payload until task release; taking the host-owned wrapper would strand its reservation.
void *mal_blocking_work_result_data(void *result);
void mal_blocking_work_reap(MalBlockingWork *work);
void mal_blocking_work_shutdown(MalBlockingWork *work);
void mal_blocking_work_free(MalBlockingWork *work);
