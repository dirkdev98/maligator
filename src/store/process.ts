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

/**
 * The boot session in the name of a file that a process owns, where it tells the owner
 * from a process that got the same id after a restart; see `isCurrentBoot`.
 */
export function bootTag(): string {
	if (tag === undefined) {
		const session = bootSession();
		tag =
			session === undefined
				? "unknown"
				: session.startsWith("darwin:")
					? session.replace(":", "")
					: hash("sha256", session, "hex");
	}
	return tag;
}

const DARWIN_TAG = /^darwin(\d+)$/;
/** More than a clock is ever corrected by, and less than a restart takes. */
const CLOCK_STEP_SECONDS = 30;

/**
 * Whether `other`, a `bootTag`, is of this boot. Darwin moves its boot time along when the
 * clock is set, and what a live process owns must not look abandoned after that.
 */
export function isCurrentBoot(other: string): boolean {
	const current = bootTag();
	if (other === current) return true;
	const [here, there] = [current, other].map((value) => DARWIN_TAG.exec(value)?.[1]);
	return (
		here !== undefined &&
		there !== undefined &&
		Math.abs(Number(here) - Number(there)) <= CLOCK_STEP_SECONDS
	);
}
