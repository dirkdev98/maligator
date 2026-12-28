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

const FIXTURE = "tests/local/key-receivers.mjs";
const directory = mkdtempSync(join(tmpdir(), "mal-key-receivers-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture: FIXTURE,
		name: "key-receivers",
		outDir: directory,
		mainFile: HOST_MAIN,
		// Only locked primordials let the build leave out the globals nothing is seen to use.
		config: resolveBuildConfig({
			engine: { primordials: "locked", intl: { enabled: true } },
		}),
	});
});

describe.each(["compiled", "interpreted"] as const)(
	"a conversion hook of a computed name that uses the value it converts, with the %s engine",
	(backend) => {
		test.each([
			["read", "the name of a read"],
			["optionalRead", "the name of an optional read"],
			["write", "the name of a write"],
			["remove", "the name of a `delete`"],
			["membership", "the name of an `in` test"],
			["methodCall", "the name of a method that is called"],
			["globalObjectRead", "the global object as a name"],
		])("%s: %s", (name) => {
			const env = { ...process.env, MAL_KEY_CASE: name };
			expect(runToStdout(pair[backend], { env })).toBe(
				nodeReferenceOutput([FIXTURE], { env }),
			);
		});
	},
);
