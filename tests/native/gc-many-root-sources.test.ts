import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

const outDir = mkdtempSync(join(tmpdir(), "mal-gc-many-root-sources-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture: "tests/local/gc-many-root-sources/main.mjs",
		name: "gc-many-root-sources",
		outDir,
		evalEnabled: false,
		nativeStackRoots: "precise",
	});
});
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each(["main", "worker"])(
	"retains a watch callback across collection after registering many host subsystems in the %s isolate",
	(isolate) => {
		const directory = join(outDir, isolate);
		mkdirSync(directory);
		const output = runToStdout(binary, {
			env: {
				MAL_HOST_GC: "1",
				MAL_GC_VERIFY: "1",
				MAL_GC_WATCH_DIRECTORY: directory,
				MAL_GC_WATCH_ISOLATE: isolate,
			},
			timeoutMs: 15_000,
		});
		expect(output).toBe("filesystem callback survived collection\n");
	},
);
