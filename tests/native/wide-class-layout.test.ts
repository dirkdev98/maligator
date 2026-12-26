import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildNativeBinary, runToStdout, STRESS_ENV } from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

describe("classes with more fields than the ordinary shape bound", () => {
	const fixture = "tests/local/wide-class-layout.js";
	const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-wide-class-layout-"));
	afterAll(() => rmSync(outDir, { recursive: true, force: true }));

	it.each([true, false])(
		"keep fields, brands and later growth correct (compiled: %s)",
		(compiled) => {
			const expected = nodeReference(fixture, () => nodeReferenceOutput([fixture]));
			const binary = buildNativeBinary({
				fixture,
				name: `wide-class-layout-${compiled ? "c" : "i"}`,
				compiled,
				outDir,
			});
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV, timeoutMs: 120_000 })).toBe(expected);
		},
		600_000,
	);
});
