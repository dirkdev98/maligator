import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import * as path from "node:path";

const owned = new Set<string>();

function removeOwned(): void {
	for (const directory of owned) rmSync(directory, { recursive: true, force: true });
	owned.clear();
}

// Test pools stop their workers with SIGTERM, which skips exit listeners. When no other
// listener owns the shutdown, remove the scratch and re-raise the signal, so the process
// still ends the way the signal asked; otherwise the exit listener removes it. This
// listener runs first, before an owner's `once` listener has removed itself, so the
// count it sees still includes that owner. Node passes the signal name only when it
// delivers a signal; a `process.emit(signal)` from program code has no default action,
// so it must not end the process here either.
function removeOwnedOnSignal(signal: NodeJS.Signals | undefined): void {
	if (signal === undefined || process.listenerCount(signal) > 1) return;
	process.removeListener(signal, removeOwnedOnSignal);
	removeOwned();
	process.kill(process.pid, signal);
}

/**
 * Removes `directory` when this process exits or a termination signal ends it. Only
 * SIGKILL and crashes skip the removal, so the directory's name must let cache
 * maintenance tell that its process is gone.
 */
export function removeAtProcessEnd(directory: string): void {
	if (owned.size === 0) {
		process.once("exit", removeOwned);
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
			process.prependListener(signal, removeOwnedOnSignal);
	}
	owned.add(directory);
}

/** Removes a path registered with `removeAtProcessEnd` now, and stops tracking it. */
export function removeBeforeProcessEnd(directory: string): void {
	rmSync(directory, { recursive: true, force: true });
	owned.delete(directory);
}

/**
 * Creates a new directory under `parent` named `<pid>-…`, which cache maintenance
 * attributes to this process, so it removes what a killed process leaves behind.
 */
export function createProcessScratch(parent: string): string {
	mkdirSync(parent, { recursive: true });
	return mkdtempSync(path.join(parent, `${process.pid}-`));
}
