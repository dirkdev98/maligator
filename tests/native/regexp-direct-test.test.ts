import { mkdtempSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import {
	createNodeReferenceCache,
	nodeReferenceOutput,
} from "../helpers/node-reference.ts";

const nodeReference = createNodeReferenceCache();

const outDir = mkdtempSync(path.join(os.tmpdir(), "mal-regexp-direct-test-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const primordialModes = {
	locked: {},
	mutable: { engine: { primordials: "mutable" } },
} as const;

function describeFixture(name: string, mode: keyof typeof primordialModes): void {
	const fixture = `tests/local/${name}.mjs`;
	describe(`${name} with ${mode} primordials`, () => {
		let compiled: string;
		let interpreted: string;
		let expected: string;
		beforeAll(() => {
			({ compiled, interpreted } = buildBackendPairFromOneProgramImage({
				fixture,
				name: `${name}-${mode}`,
				outDir,
				config: resolveBuildConfig(primordialModes[mode]),
			}));
			expected = nodeReference(fixture, () => nodeReferenceOutput([fixture]));
		});

		for (const backend of ["compiled", "interpreted"] as const) {
			it(`matches Node in ${backend} mode`, () => {
				const binary = backend === "compiled" ? compiled : interpreted;
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
			});
		}
	});
}

describeFixture("regexp-direct-test", "locked");
describeFixture("regexp-direct-test", "mutable");
describeFixture("regexp-direct-test-mutable", "mutable");
