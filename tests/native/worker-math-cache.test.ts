import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

for (const compiled of [true, false]) {
	it(`guards indirect Math calls per isolate (${compiled ? "native" : "interpreted"})`, () => {
		const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-worker-math-cache-"));
		try {
			const binary = buildNativeBinary({
				fixture: "tests/local/worker-math-cache/main.mjs",
				name: `worker-math-cache-${compiled ? "native" : "interpreted"}`,
				outDir,
				compiled,
			});
			expect(runToStdout(binary, { timeoutMs: 30_000 })).toBe("worker-math-cache PASS\n");
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	}, 300_000);
}
