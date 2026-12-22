import { mkdtempSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
	assertResultPass,
	buildNativeBinary,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-node-assert-"));

const fixture = "tests/local/node-assert.cjs";

describe("node:assert", () => {
	let bin: string;
	beforeAll(() => {
		bin = buildNativeBinary({
			fixture,
			name: "node-assert",
			outDir,
		});
	});

	it("supports callable and named strict assertions", () => {
		const output = runToStdout(bin);
		assertResultPass(output);
		expect(output).toBe(nodeReferenceOutput([fixture]));
	});
});
