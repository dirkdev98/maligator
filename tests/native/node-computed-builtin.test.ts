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
function verify(
	name: keyof typeof fixtures,
	args: Array<string>,
	expected: string | ((output: string) => void),
) {
	const pair = binaries.get(name)!;
	const sanitized = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
		(key) => process.env[key] === "1",
	);
	for (const binary of [pair.compiled, pair.interpreted])
		for (const env of sanitized ? [{}] : [{}, STRESS_ENV]) {
			const output = run(binary, args, env);
			if (typeof expected === "string") expect(output).toBe(expected);
			else expected(output);
		}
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
	it.each([
		["selective", [], /import.*literal name/i],
		["eval", ["node:os"], /import.*node:os/i],
	] as const)(
		"reports an unlinked builtin through the %s require",
		(fixture, args, hint) =>
			verify(fixture, [...args], (output) => {
				const error = JSON.parse(output) as { code: string; message: string };
				expect(error.code).toBe("MODULE_NOT_FOUND");
				expect(error.message).toMatch(/cannot find module.*node:os/i);
				expect(error.message).toMatch(/program does not contain/i);
				expect(error.message).toMatch(hint);
				expect(error.message).toContain(resolve(fixtures[fixture]));
			}),
	);
	it("loads literal getBuiltinModule names without the builtin loader", () =>
		compare("literal", []));
	it.each(["node:os", "node:test"])("does not load an unlinked %s", (id) =>
		verify("unlinked", ["getBuiltinModule", id], "undefined\n"),
	);
	it("loads a linked builtin from an overridden listener method's receiver", () =>
		compare("receiverOverride", ["getBuiltinModule", "node:os"]));
});
