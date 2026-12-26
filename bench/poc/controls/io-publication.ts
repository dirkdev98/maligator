import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export type IoMethod = "write" | "copy" | "clone" | "spawn";

export function digest(data: Uint8Array): string {
	return createHash("sha256").update(data).digest("hex");
}

/** The spawn baseline measures process startup and has no output file. */
export function verifyIoPublication(
	method: IoMethod,
	live: string,
	expected: string,
): void {
	if (method !== "spawn" && digest(readFileSync(live)) !== expected) {
		throw new Error(`${method} published wrong bytes`);
	}
}
