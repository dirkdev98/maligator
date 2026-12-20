import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildNativeBinary,
	HOST_MAIN,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";

const directory = mkdtempSync(path.join(tmpdir(), "mal-shared-worker-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture: "tests/local/shared-worker-image.mjs",
		name: "shared-worker-image",
		outDir: directory,
		mainFile: HOST_MAIN,
		config: resolveBuildConfig({
			engine: { eval: false, intl: { enabled: false } },
		}),
	});
}, 600_000);

afterAll(() => rmSync(directory, { recursive: true, force: true }));

for (const stress of [false, true]) {
	it(`isolates globals and modules while preserving raw workers, pools, transfers and cancellation (${stress ? "GC stress" : "normal"})`, () => {
		expect(
			runToStdout(binary, { env: stress ? STRESS_ENV : {}, timeoutMs: 30_000 }),
		).toBe("workers PASS\n");
	});
}
