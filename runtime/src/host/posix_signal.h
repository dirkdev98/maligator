#pragma once

#include "./defaults.h"
#include "reactor.h"

/*
 * POSIX signal bridge (host layer). Turns an asynchronously delivered signal
 * into an ordinary reactor wake-up so the runtime can dispatch it on the main VM
 * thread.
 *
 * The POSIX handler installed here does the only three things that are
 * async-signal-safe in this codebase: set a lock-free atomic flag, write one
 * byte to the reactor's self-pipe (mal_reactor_wake), and restore errno. It
 * never touches the VM, the GC heap, malloc, or stdio — a handler can interrupt
 * the collector mid-mark or the allocator mid-splice, so anything else is a
 * latent crash rather than a rare one.
 *
 * Dispositions have one process owner. Worker isolates do not consume signals
 * or change that owner's dispositions; teardown clears only its own reactor.
 */

/** The signals this host has a name for, by index; null and 0 past the last one. Two
 * names can share a number (SIGABRT and SIGIOT). */
const char *mal_host_signal_constant_name(i32 index);
int mal_host_signal_constant_number(i32 index);

/** The number of a Node signal name, or 0 for a name this host doesn't have. */
int mal_host_signal_number_named(const char *name);

/** The canonical signal name for a number, or null for an unknown number. */
const char *mal_host_signal_name(int number);

/**
 * Install the bridging handler for signal `number`, waking `reactor` on delivery.
 * A different reactor cannot replace the process owner. Returns 0, or the errno of a
 * disposition that could not be installed, leaving the previous one in place; the
 * system refuses SIGKILL and SIGSTOP with EINVAL.
 */
int mal_host_signal_listen(MalReactor *reactor, int number);

/**
 * Restore the disposition that was in effect before mal_host_signal_listen —
 * normally SIG_DFL, so the signal's default action (terminating the process)
 * resumes once the last listener is gone. SIGCHLD, whose default is to do nothing,
 * keeps the handler, since the reactor may rely on it by then. Idempotent.
 */
void mal_host_signal_unlisten(MalReactor *reactor, int number);

/** The bridging handler, for the reactor's own use of SIGCHLD. */
void mal_host_signal_handler(int signo);

/** Consume one pending delivery and return its number, or 0 when there is none.
 * Main-thread only; coalesces repeats. */
int mal_host_signal_take(MalReactor *reactor);

/** Restore every bridged disposition and drop the reactor reference (teardown). */
void mal_host_signal_reset(MalReactor *reactor);

/**
 * Run `hook` before SIGINT or SIGTERM ends the process with its default action and
 * then take that action, as Node's SignalExit restores the terminal first. Where a
 * listener holds the signal, the hook takes effect once the last listener goes; an
 * ignored or otherwise handled signal keeps its disposition. The first hook stays;
 * `hook` must be async-signal-safe. Main thread only.
 */
void mal_host_signal_before_default_exit(void (*hook)(void));
