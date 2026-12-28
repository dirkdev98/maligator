import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	HOST_MAIN,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const FIXTURE = "tests/local/instanceof-receivers/main.mjs";
const directory = mkdtempSync(join(tmpdir(), "mal-instanceof-receivers-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "instanceof-receivers",
		outDir: directory,
		mainFile: HOST_MAIN,
		// Only locked primordials let the build leave out the globals nothing is seen to use.
		config: resolveBuildConfig({
			engine: { primordials: "locked", intl: { enabled: true } },
		}),
	});
});

describe.each(["compiled", "interpreted"] as const)(
	"a `Symbol.hasInstance` method that uses its constructor, with the %s engine",
	(backend) => {
		test.each([
			["closureCalled", "calls a local function"],
			["declarationCalled", "calls a function of the module"],
			["importCalled", "calls a function of another module"],
			["globalObjectRead", "reads a global of the global object"],
			["constantChanged", "changes a constant object"],
			["classChanged", "changes a class and its prototype"],
			["fieldOfLocalClassChanged", "changes an object in a static field"],
			["localObjectChangedByInheritedHook", "changes a local object that inherits it"],
		])("%s: %s", (name) => {
			const env = { ...process.env, MAL_INSTANCEOF_CASE: name };
			expect(runToStdout(pair[backend], { env })).toBe(
				nodeReferenceOutput([FIXTURE], { env }),
			);
		});
	},
);
