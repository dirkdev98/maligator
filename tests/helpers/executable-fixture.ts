import { execFileSync } from "node:child_process";
import { chmodSync } from "node:fs";

export function writeExecutableFixture(file: string, contents: string | Buffer): void {
	// Keep the writable descriptor in a short-lived child. A concurrent fork from the
	// Vitest worker could otherwise inherit it and make Linux reject exec with ETXTBSY.
	execFileSync("/usr/bin/tee", [file], {
		input: contents,
		stdio: ["pipe", "ignore", "pipe"],
	});
	chmodSync(file, 0o755);
}
