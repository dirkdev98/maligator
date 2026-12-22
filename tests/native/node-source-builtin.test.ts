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

describe.each([
	{ policy: "off", config: () => resolveBuildConfig({ engine: { eval: false } }) },
	{ policy: "on", config: () => preparedNativeEvalConfig() },
])(
	"createRequire loaders the compiler cannot follow, with eval $policy",
	({ policy, config }) => {
		const build = (name: string, lines: ReadonlyArray<string>) => {
			const fixture = join(outDir, `${name}-eval-${policy}.mjs`);
			writeFileSync(fixture, `${lines.join("\n")}\n`);
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: `${name}-eval-${policy}`,
				outDir,
				config: config(),
			});
			return { fixture, pair };
		};

		it("a loader passed to other code settles every key as Node does", () => {
			const { fixture, pair } = build("passed-loader", [
				'import { createRequire } from "node:module";',
				'const require = createRequire("file:///example/main.cjs");',
				"function load(r, key) {",
				"\ttry {",
				"\t\treturn typeof r(key);",
				"\t} catch (error) {",
				'\t\treturn [error.name, error.code].join(" ");',
				"\t}",
				"}",
				"console.log(load(require, process.env.MAL_BUILTIN_ID));",
			]);
			for (const key of [
				"node:test",
				"node:http2",
				"node:missing-example",
				"maligator-missing-package",
				"maligator:internal/http2",
				"node:zlib",
			]) {
				const environment = { MAL_BUILTIN_ID: key };
				const expected = nodeReferenceOutput([fixture], {
					env: { ...process.env, ...environment },
				});
				for (const binary of [pair.compiled, pair.interpreted])
					expect(runToStdout(binary, { env: environment }), key).toBe(expected);
			}
		});

		it.each([
			{
				name: "unbound-loader",
				loader: "that no constant holds",
				lines: [
					'import { createRequire } from "node:module";',
					'console.log(typeof createRequire("file:///example/main.cjs")("node:http2").connect);',
				],
			},
			{
				name: "namespace-loader",
				loader: "from the module namespace",
				lines: [
					'import * as module from "node:module";',
					'const load = module.createRequire("file:///example/main.cjs");',
					'console.log(typeof load("node:test"));',
				],
			},
		])("a loader $loader loads source builtins as Node does", ({ name, lines }) => {
			const { fixture, pair } = build(name, lines);
			const expected = nodeReferenceOutput([fixture]);
			for (const binary of [pair.compiled, pair.interpreted])
				expect(runToStdout(binary)).toBe(expected);
		});
	},
);
