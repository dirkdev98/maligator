import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/own-descriptor-value.cjs";

it.each(["locked", "mutable"] as const)(
	"preserves descriptor value reads with %s primordials",
	(primordials) => {
		const directory = mkdtempSync(join(tmpdir(), "mal-own-descriptor-value-"));
		const env = { MAL_PRIMORDIALS: primordials };
		try {
			const { compiled, interpreted, programImage } = buildBackendPairFromOneProgramImage(
				{
					fixture,
					entryGoal: "script",
					name: "own-descriptor-value",
					outDir: directory,
					config: resolveBuildConfig({
						engine: { primordials, eval: false, realms: false },
					}),
				},
			);
			const { functions, stringConstants } = programImage.runtime;
			for (const name of ["plain", "optional", "nested", "keepDescriptor"]) {
				const fn = functions.find(
					(fn) =>
						String.fromCharCode(...(stringConstants[fn.nameStringIndex] ?? [])) === name,
				);
				expect(fn, name).toBeDefined();
				expect(
					fn!.instructions.some((op) => op.opcode === "GET_OWN_DESCRIPTOR_VALUE"),
					name,
				).toBe(primordials === "locked" && name !== "keepDescriptor");
			}
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...env },
			});
			for (const binary of [compiled, interpreted]) {
				expect(runToStdout(binary, { env: { ...env, ...STRESS_ENV } })).toBe(expected);
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
