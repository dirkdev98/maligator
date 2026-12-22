#pragma once

#include "vm.h"

/*
 * Event-loop delivery for Atomics.waitAsync. Install once per isolate with a
 * host attached, on its mutator thread. Each pending wait is one list entry:
 * notify from any thread posts it to this isolate's mailbox and wakes the
 * reactor; the timeout is a reactor timer; settlement runs as a macrotask.
 * Isolate teardown (registered runtime cleanup) cancels every pending waiter;
 * in-flight cross-thread posts keep the mailbox alive until they land.
 * Like Node, a pending deadline does not keep the event loop alive unless
 * `deadlines_keep_alive` asks for shell semantics (d8, the Test262 host). A later
 * install can still ask for that.
 */
bool mal_atomics_async_install(MalVm *vm, bool deadlines_keep_alive);
