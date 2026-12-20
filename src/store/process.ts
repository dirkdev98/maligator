import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { uptime } from "node:os";

let boot: string | null | undefined;

/**
 * The boot session this process runs in, or undefined where it cannot be read.
 * Linux reports a boot ID. Darwin derives its boot time from the wall clock and
 * uptime, so its value can move when the wall clock steps.
 */
export function bootSession(): string | undefined {
	if (boot === undefined) {
		if (process.platform === "linux") {
			try {
				boot = `linux:${readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()}`;
			} catch {
				boot = null;
			}
		} else if (process.platform === "darwin") {
			// libuv computes the uptime as `time(NULL)` less `kern.boottime` in whole
			// seconds. Reading it between two clock reads in the same second tells which
			// second it subtracted from; a read across a boundary is repeated.
			for (;;) {
				const before = Math.floor(Date.now() / 1000);
				const seconds = Math.floor(uptime());
				if (Math.floor(Date.now() / 1000) === before) {
					boot = `darwin:${before - seconds}`;
					break;
				}
			}
		} else boot = null;
	}
	return boot ?? undefined;
}

let tag: string | undefined;

/** A path-safe identity used by the store's process-owned markers. */
export function bootTag(): string {
	const session = bootSession();
	return (tag ??= session === undefined ? "unknown" : hash("sha256", session, "hex"));
}
