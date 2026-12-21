#pragma once

#include "vm.h"

/*
 * Native installer for the free global `process` (node compatibility surface).
 *
 * Matches the engine-neutral MalHostInstaller ABI (vm.h): the compiler emits a
 * direct reference to this symbol in a program's host-install manifest only when
 * `process` is actually reached (DCE), so an ordinary program never pulls this
 * translation unit in at link. The installer defines a writable/configurable
 * `globalThis.process`; the manifest normally carries zero export slots. It
 * exposes:
 *   - argv: [OS argv0, "<compiled>", OS argv1..] (the entry-module slot is a
 *     compile-time artifact the driver cannot see, so a stable placeholder stands
 *     in — see MalHostLaunchContext).
 *   - env: an enumerable snapshot of the process environment (reads / Object.keys
 *     / spread), taken once at install.
 *   - cwd(): the current working directory.
 *   - exit(code), plus pid/kill for child-signal propagation.
 *   - platform/arch metadata used by native toolchain diagnostics.
 *   - stdout/stderr stream-like objects with fd, isTTY, and write().
 *   - stdin, built on first read; see mal_process_set_stdin_factory.
 *   - the whole EventEmitter surface, inherited from %EventEmitter.prototype%
 *     (`process instanceof EventEmitter`), carrying `beforeExit` and the
 *     SIGINT / SIGTERM signal events.
 *
 * The same cached object is also the default `node:process` / bare `process`
 * module export. `launch` carries the OS command line (argc/argv) the driver's
 * `main` received; the driver threads its own argc/argv through
 * mal_vm_run_host_installs.
 */
void mal_host_install_process(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);

/*
 * Builds process.stdin, or returns undefined to keep the plain EventEmitter with `fd`
 * and `isTTY` that `process` has without one. node:process links no stream code: the
 * installer of a program that can read `stdin` registers the factory, before
 * node:process installs, since node:process bindings read stdin when they install.
 */
typedef MalValue (*MalProcessStdinFactory)(MalVm *vm);
void mal_process_set_stdin_factory(MalProcessStdinFactory factory);

/*
 * Runs the `process` listeners of one pending OS signal now, exactly as the event
 * loop's next turn would, and reports whether a signal was pending. A signal with
 * listeners otherwise waits for the event loop, so an isolate that runs long
 * synchronous work calls this at its own safe points to stay interruptible. A
 * no-op on worker isolates, which never own signals.
 */
bool mal_process_deliver_pending_signal(MalVm *vm);
