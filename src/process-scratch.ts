import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";

const ends = new Set<() => void>();
const removals = new Map<string, () => void>();
let listening = false;

function endAll(): void {
	const pending = [...ends];
	ends.clear();
	for (const end of pending) {
		try {
			end();
		} catch {
			// The rest still has to go, and a process that is ending can't act on it.
		}
	}
}

// Test pools stop their workers with SIGTERM, which skips exit listeners. When no other
// listener owns the shutdown, end what this process owns and re-raise the signal, so the
// process still ends the way the signal asked; otherwise the exit listener ends it. This
// listener runs first, before an owner's `once` listener has removed itself, so the
// count it sees still includes that owner. Node passes the signal name only when it
// delivers a signal; a `process.emit(signal)` from program code has no default action,
// so it must not end the process here either.
function endOnSignal(signal: NodeJS.Signals | undefined): void {
	if (signal === undefined || process.listenerCount(signal) > 1) return;
	process.removeListener(signal, endOnSignal);
	endAll();
	process.kill(process.pid, signal);
}

/**
 * Runs `end` when this process exits or a termination signal ends it, unless the function
 * this returns is called first. Only SIGKILL and crashes skip it.
 */
export function atProcessEnd(end: () => void): () => void {
	if (!listening) {
		listening = true;
		process.once("exit", endAll);
		for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
			process.prependListener(signal, endOnSignal);
	}
	ends.add(end);
	return () => ends.delete(end);
}

/**
 * Resolves once a signal that already reached this process has ended it, when nothing
 * else listens for it. Synchronous work holds a signal's listener back, so a step that
 * can't be undone waits for this first.
 */
export async function pendingSignalsHandled(): Promise<void> {
	// The event loop reads signals in its poll phase, which comes before the second of two
	// immediates wherever in the loop this starts.
	await setImmediate();
	await setImmediate();
}

/**
 * Other threads and programs of this process may still write into it, which can keep a
 * directory from ever being empty. Under another name they no longer reach it.
 */
function removeWhileInUse(directory: string): void {
	const aside = `${directory}.removed`;
	try {
		renameSync(directory, aside);
	} catch {
		// Already gone, or in a directory that can't be written.
		return;
	}
	rmSync(aside, { recursive: true, force: true });
}

/**
 * Removes `directory` when this process ends. After SIGKILL or a crash it stays, so its
 * name must let cache maintenance tell that its process is gone.
 */
export function removeAtProcessEnd(directory: string): void {
	if (removals.has(directory)) return;
	removals.set(
		directory,
		atProcessEnd(() => removeWhileInUse(directory)),
	);
}

/** Removes a path registered with `removeAtProcessEnd` now, and stops tracking it. */
export function removeBeforeProcessEnd(directory: string): void {
	rmSync(directory, { recursive: true, force: true });
	removals.get(directory)?.();
	removals.delete(directory);
}

/**
 * Creates a new directory under `parent` named `<pid>-…`, which cache maintenance
 * attributes to this process, so it removes what a killed process leaves behind.
 */
export function createProcessScratch(parent: string): string {
	mkdirSync(parent, { recursive: true });
	return mkdtempSync(path.join(parent, `${process.pid}-`));
}
