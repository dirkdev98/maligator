import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/object-assign-prototypes.cjs";

describe("Object.assign onto objects with their own prototypes", () => {
	let binary: string;
	beforeAll(() => {
		binary = buildNativeBinary({
			fixture,
			name: "object-assign-prototypes",
			outDir: mkdtempSync(path.join(os.tmpdir(), "mal-object-assign-prototypes-")),
		});
	}, 300_000);

	it("runs setters, traps and refusals in the order of Node", () => {
		expect(runToStdout(binary)).toBe(nodeReferenceOutput([fixture]));
	});

	it("does the same when every allocation collects", () => {
		expect(runToStdout(binary, { env: { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" } })).toBe(
			nodeReferenceOutput([fixture]),
		);
	});
});
