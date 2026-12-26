import { writeExecutableFixture } from "./executable-fixture.ts";

/**
 * A launcher that runs `binary` on a small stack. Under GC stress every call collects
 * and scans the whole stack, so the time an overflow takes grows with the square of the
 * stack's size.
 */
export function onSmallStack(binary: string): string {
	const script = `${binary}-small-stack`;
	writeExecutableFixture(script, `#!/bin/sh\nulimit -s 1024 && exec "${binary}"\n`);
	return script;
}
