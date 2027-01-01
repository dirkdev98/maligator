import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/literal-learned-room.cjs";

describe("object literals that other code adds names to", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			name: "literal-learned-room",
			outDir: mkdtempSync(path.join(os.tmpdir(), "mal-literal-learned-room-")),
			evalEnabled: true,
		});
	}, 300_000);

	it.each([
		["with a heap that is checked at each collection", { MAL_GC_VERIFY: "1" }],
		["with frequent major collections", { MAL_GC_VERIFY: "1", MAL_GC_MAJOR_EVERY: "1" }],
	])("have the same properties as in Node %s", (_, env) => {
		expect(runToStdout(binary, { env })).toBe(nodeReferenceOutput([fixture]));
	});
});
