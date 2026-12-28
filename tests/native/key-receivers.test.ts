import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import { buildBackendPairs, HOST_MAIN, runToStdout } from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

// One program per form: a hook that is seen in one form reaches every service of the program.
const FORMS = [
	["read", "the name of a read"],
	["optional-read", "the name of an optional read"],
	["write", "the name of a write"],
	["remove", "the name of a `delete`"],
	["membership", "the name of an `in` test"],
	["method-call", "the name of a method that is called"],
	["global-object-read", "the global object as a name"],
] as const;
const fixtureOf = (form: string) => `tests/local/key-receivers/${form}.mjs`;
const directory = mkdtempSync(join(tmpdir(), "mal-key-receivers-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

let pairs: ReturnType<typeof buildBackendPairs>;
beforeAll(() => {
	pairs = buildBackendPairs(
		FORMS.map(([form]) => ({ fixture: fixtureOf(form), name: `key-receivers-${form}` })),
		{
			outDir: directory,
			mainFile: HOST_MAIN,
			// Only locked primordials let the build leave out the globals nothing is seen to use.
			config: resolveBuildConfig({
				engine: { primordials: "locked", intl: { enabled: true } },
			}),
		},
	);
}, 120_000);

describe.each(["compiled", "interpreted"] as const)(
	"a conversion hook of a computed name that uses the value it converts, with the %s engine",
	(backend) => {
		test.each(FORMS.map(([form, what], at) => [form, what, at] as const))(
			"%s: %s",
			(form, _, at) => {
				expect(runToStdout(pairs[at]![backend])).toBe(
					nodeReferenceOutput([fixtureOf(form)]),
				);
			},
		);
	},
);
