import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/guarded-rest-materialization.js";
const directory = mkdtempSync(path.join(tmpdir(), "mal-rest-materialization-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("guarded captured rest arguments", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput(["--expose-gc", fixture]);
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "rest-materialization",
			outDir: directory,
			config: resolveBuildConfig({
				engine: { eval: false, realms: false, intl: { enabled: false }, temporal: false },
			}),
		});
	}, 600_000);
	for (const backend of ["compiled", "interpreted"] as const) {
		for (const stress of [false, true]) {
			it(`${backend} preserves argument snapshots, reentry, observers and throws${stress ? " under GC stress" : ""}`, () => {
				expect(
					runToStdout(pair[backend], {
						env: { MAL_HOST_GC: "1", ...(stress ? STRESS_ENV : {}) },
						timeoutMs: 60_000,
					}),
				).toBe(expected);
			});
		}
	}
});
