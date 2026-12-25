import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	resolveHarnessExecutionInvocation,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixtures = {
	commonjs: "tests/local/node-computed-builtin.cjs",
	created: "tests/local/node-computed-create-require.mjs",
	selective: "tests/local/node-link-cjs-computed.cjs",
	eval: "tests/local/node-computed-builtin-eval.cjs",
	literal: "tests/local/node-literal-builtin.mjs",
	unlinked: "tests/local/node-link-builtin-computed.mjs",
	receiverOverride: "tests/local/node-builtin-receiver-override.cjs",
};
const outDir = mkdtempSync(join(tmpdir(), "mal-node-computed-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
const binaries = new Map<string, { compiled: string; interpreted: string }>();
function run(binary: string, args: Array<string>, env: NodeJS.ProcessEnv): string {
	const invocation = resolveHarnessExecutionInvocation(binary);
	return execFileSync(invocation.executable, [...invocation.args, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...env },
		timeout: 30000,
	});
}
function verify(name: keyof typeof fixtures, args: Array<string>, expected: string) {
	const pair = binaries.get(name)!;
	const sanitized = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
		(key) => process.env[key] === "1",
	);
	for (const binary of [pair.compiled, pair.interpreted])
		for (const env of sanitized ? [{}] : [{}, STRESS_ENV])
			expect(run(binary, args, env)).toBe(expected);
}
function compare(name: keyof typeof fixtures, args: Array<string>) {
	const expected = nodeReferenceOutput(["--no-warnings", fixtures[name], ...args]);
	verify(name, args, expected);
}
describe("native builtin loading", () => {
	beforeAll(() => {
		for (const [name, fixture] of Object.entries(fixtures))
			binaries.set(
				name,
				buildBackendPairFromOneProgramImage({
					fixture,
					name: `computed-${name}`,
					outDir,
					config: resolveBuildConfig({
						engine: {
							primordials: "mutable",
							eval: name === "eval",
							intl: { enabled: false },
						},
					}),
				}),
			);
	});
	it("returns a linked builtin from a computed wrapper require", () =>
		compare("commonjs", ["node:os"]));
	it.each(["os", "node:os", "node:assert/strict", "node:sqlite"])(
		"loads a fresh %s through createRequire and shares the builtin cache",
		(id) => compare("created", [id]),
	);
	it("finds no unlinked builtin through a computed wrapper require", () =>
		verify(
			"selective",
			[],
			"Error: Cannot find module 'node:os': the program does not contain it. Import it by its literal name.\n" +
				`Require stack:\n- ${resolve(fixtures.selective)}\n`,
		));
	it("finds no unlinked builtin through a wrapper require obtained from eval", () =>
		verify(
			"eval",
			["node:os"],
			"Error: Cannot find module 'node:os': the program does not contain it. Import node:os in the program so that modules it loads at run time can use it.\n" +
				`Require stack:\n- ${resolve(fixtures.eval)}\n`,
		));
	it("loads literal getBuiltinModule names without the builtin loader", () =>
		compare("literal", []));
	it.each(["node:os", "node:test"])("does not load an unlinked %s", (id) =>
		verify("unlinked", ["getBuiltinModule", id], "undefined\n"),
	);
	it("loads a linked builtin from an overridden listener method's receiver", () =>
		compare("receiverOverride", ["getBuiltinModule", "node:os"]));
});
