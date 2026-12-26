import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-gc-retained-edges-"));
let binary: string;

beforeAll(() => {
	binary = buildNativeBinary({
		fixture: "tests/local/gc-retained-edges.mjs",
		name: "gc-retained-edges",
		outDir,
		compiled: true,
		evalEnabled: false,
	});
}, 300_000);
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

it.each(["0", "2"])(
	"keeps what only a rope, a slice or a shape reaches across minor collections with %s helpers",
	(helpers) => {
		const output = runToStdout(binary, {
			env: {
				MAL_GC_HELPERS: helpers,
				MAL_GC_NURSERY_MAX_BYTES: "4194304",
				MAL_GC_VERIFY: "1",
			},
		});
		expect(output).toBe("retained\n");
	},
);
