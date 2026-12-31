import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/namespace-members/main.mjs";
const outDir = mkdtempSync(join(tmpdir(), "mal-namespace-members-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
beforeAll(() => {
	pair = buildBackendPairFromOneProgramImage({
		fixture,
		outDir,
		name: "namespace-members",
		config: resolveBuildConfig({}),
	});
}, 120_000);

describe.each(["compiled", "interpreted"] as const)(
	"a namespace import, in %s code,",
	(backend) => {
		test.each([
			["members", "gives what its module exports, and nothing for other names"],
			["variables", "follows the variables of its module"],
			["calls", "is the receiver of a method, which is read before the arguments"],
			["errors", "fails for writes, missing methods and names before their time"],
			["object", "is an object with the exports as its properties"],
			["reexported", "is the same through other modules"],
			["passed", "gives what the binding holds then to code that gets it as a value"],
			["others", "names a built-in, JSON or CommonJS module"],
			["elsewhere", "leaves the object whole for a module that loads it"],
		] as const)("%s: %s", (scenario, _) => {
			const env = { NAMESPACE_CASE: scenario };
			expect(runToStdout(pair[backend], { env })).toBe(
				nodeReferenceOutput([fixture], { env: { ...process.env, ...env } }),
			);
		});
	},
);
