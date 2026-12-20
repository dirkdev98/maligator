import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
	resolveHarnessExecutionInvocation,
} from "../../src/test-harness.ts";
import { preparedNativeEvalConfig } from "../helpers/native-eval-config.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";
const fixture = "tests/local/node-source-builtin.mjs",
	outDir = mkdtempSync(join(tmpdir(), "mal-source-builtin-")),
	env = { MAL_BUILTIN_ID: "node:test" };
afterAll(() => rmSync(outDir, { recursive: true, force: true }));
describe("computed source builtin loading", () => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-source-builtin",
			outDir,
			config: resolveBuildConfig({
				engine: {
					primordials: "mutable",
					eval: false,
					realms: false,
					intl: { enabled: false },
					temporal: false,
				},
			}),
		});
	});
	it.each(["builtin", "require", "import"])(
		"shares exports after loading first through %s",
		(order) => {
			const environment = { ...env, MAL_BUILTIN_ORDER: order };
			const expected = nodeReferenceOutput([fixture], {
				env: { ...process.env, ...environment },
			});
			const sanitized = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
				(key) => process.env[key] === "1",
			);
			for (const binary of [pair.compiled, pair.interpreted])
				for (const stress of sanitized ? [{}] : [{}, STRESS_ENV])
					expect(runToStdout(binary, { env: { ...environment, ...stress } })).toBe(
						expected,
					);
		},
	);
});

it("reuses the namespace of an argv-selected finite import", () => {
	const entry = join(outDir, "finite-source-builtin.mjs");
	writeFileSync(
		entry,
		`const load = () => import(process.argv[2] === "test" ? "node:test" : "node:missing-example");
		try {
			const selected = await load();
			console.log(selected === await load(), typeof selected.default);
		} catch {
			console.log("rejected");
		}`,
	);
	const pair = buildBackendPairFromOneProgramImage({
		fixture: entry,
		name: "finite-source-builtin",
		outDir,
		config: resolveBuildConfig({ engine: { eval: false } }),
	});
	for (const binary of [pair.compiled, pair.interpreted]) {
		const { executable, args } = resolveHarnessExecutionInvocation(binary);
		for (const selection of ["test", "missing"]) {
			const expected = nodeReferenceOutput([entry, selection]);
			expect(
				execFileSync(executable, [...args, selection], {
					encoding: "utf8",
					timeout: 20_000,
				}),
			).toBe(expected);
		}
	}
});

it("loads a source builtin named only by a Function body", () => {
	const fixture = join(outDir, "function-source-builtin.mjs");
	writeFileSync(
		fixture,
		`import { createRequire } from "node:module";
		const require = createRequire("file:///example/main.cjs");
		const result = Function("require", \`
			const test = require("node:test");
			return [typeof test, test === process.getBuiltinModule("node:test")].join(" ");
		\`)(require);
		console.log(result);`,
	);
	const pair = buildBackendPairFromOneProgramImage({
		fixture,
		name: "function-source-builtin",
		outDir,
		config: preparedNativeEvalConfig(),
	});
	for (const binary of [pair.compiled, pair.interpreted])
		expect(runToStdout(binary)).toBe("function true\n");
});

describe("source builtin loader realm", () => {
	it("keeps a borrowed getBuiltinModule in its callee realm", () => {
		const fixture = "tests/local/node-source-builtin-realm.mjs";
		const expected = nodeReferenceOutput([fixture], { env: { ...process.env, ...env } });
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-source-builtin-realm",
			outDir,
			config: resolveBuildConfig({
				engine: {
					primordials: "mutable",
					eval: true,
					realms: true,
				},
			}),
		});
		const sanitized = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
			(key) => process.env[key] === "1",
		);
		for (const binary of [pair.compiled, pair.interpreted])
			for (const stress of sanitized ? [{}] : [{}, STRESS_ENV])
				expect(runToStdout(binary, { env: { ...env, ...stress } })).toBe(expected);
	});
});

describe("CommonJS source builtin loading", () => {
	it("shares a literal wrapper require with the builtin registry", () => {
		const fixture = "tests/local/node-source-builtin.cjs";
		const expected = nodeReferenceOutput([fixture]);
		const pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: "node-source-builtin-cjs",
			outDir,
			config: resolveBuildConfig({
				engine: {
					primordials: "mutable",
					eval: false,
					realms: false,
					intl: { enabled: false },
					temporal: false,
				},
			}),
		});
		const sanitized = ["MAL_ASAN", "MAL_UBSAN", "MAL_TSAN"].some(
			(key) => process.env[key] === "1",
		);
		for (const binary of [pair.compiled, pair.interpreted])
			for (const stress of sanitized ? [{}] : [{}, STRESS_ENV])
				expect(runToStdout(binary, { env: stress })).toBe(expected);
	});
});
