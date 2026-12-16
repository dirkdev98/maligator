import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildDerivationFromConfig, resolveBuildConfig } from "../../src/build-config.ts";
import { compileBuildFrontend } from "../../src/build-frontend-cache.ts";
import { stripCompactTypes } from "../../src/compiler/frontend/compact-type-strip.ts";
import { deserializeRuntimeImage } from "../../src/compiler/target/program-image-codec.ts";
import { buildDevelopmentRunner } from "../../src/local-build.ts";
import { resolveNativeBuildContext } from "../../src/native-build-context.ts";
import { compileIsolatedTestImage } from "../../src/testing/cache.ts";
import { compileLinkedTestImage } from "../../src/testing/test-images.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const root = mkdtempSync(path.join(os.tmpdir(), "mal-test-runner-regression-"));
const cacheDirectory = path.join(root, "cache");
const config = resolveBuildConfig({});
let runner: string;

function write(file: string, source: string | Uint8Array): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, source);
}

function compileSupportWire(file: string): Array<Uint8Array> {
	const frontend = compileBuildFrontend({
		entrypoint: file,
		config,
		stripTypes: stripCompactTypes,
		stripperIdentity: "test-runner-regression-stripper",
		cacheDirectory,
		optimization: "development",
		relocatable: true,
	});
	return frontend.wires ?? [frontend.wire];
}

function prepareTestFile(testFile: string): Array<string> {
	const testImage = compileLinkedTestImage({
		files: [testFile],
		config,
		stripTypes: stripCompactTypes,
		stripperIdentity: "test-runner-regression-stripper",
		testModuleSource: readFileSyncForFixture("src/testing/runtime.mjs"),
		cacheDirectory,
	});
	const setup = path.join(root, "setup.mjs");
	write(
		setup,
		`globalThis.__maligatorTestOptions = ${JSON.stringify({
			files: [testFile],
			repeat: 1,
			bail: false,
			timeoutMs: 5000,
		})};\n`,
	);
	const report = path.join(root, "report.mjs");
	write(
		report,
		`const result = globalThis.__maligatorTestResult;
if (result === undefined) throw new Error("test runner did not publish a result");
console.log(\`RUNNER_RESULT \${result.passed}/\${result.failed}\`);
if (result.passed !== 1 || result.failed !== 0) throw new Error("unexpected test result");
`,
	);
	const runnerWire = testImage.wires.at(-1);
	if (runnerWire?.kind !== "runner") throw new Error("test image is missing its runner");
	const wires = [
		...testImage.wires.slice(0, -1).map((wire) => wire.wire),
		...compileSupportWire(setup),
		runnerWire.wire,
		...compileSupportWire(report),
	];
	return wires.map((wire, index) => {
		const wirePath = path.join(root, `wire-${index}.malw`);
		write(wirePath, wire);
		return wirePath;
	});
}

function runTestFile(testFile: string, wirePaths: Array<string>, stress: boolean) {
	return spawnSync(
		runner,
		["--maligator-internal-run-wires", String(wirePaths.length), testFile, ...wirePaths],
		{
			encoding: "utf-8",
			env: {
				...process.env,
				MAL_GC_AT_EXIT: "1",
				...(stress ? { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" } : {}),
			},
		},
	);
}

function readFileSyncForFixture(file: string): string {
	return readFileSync(path.join(repositoryRoot, file), "utf-8");
}

beforeAll(() => {
	const derivation = buildDerivationFromConfig(config);
	runner = buildDevelopmentRunner(
		resolveNativeBuildContext({ features: derivation.features }),
		false,
		derivation.cacheSuffix,
	).binaryPath;
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("maligator:test runner startup regressions", () => {
	it("runs a whole test image with Intl and Temporal disabled", () => {
		const mutableConfig = resolveBuildConfig({
			engine: { primordials: "mutable", intl: { enabled: false }, temporal: false },
		});
		const derivation = buildDerivationFromConfig(mutableConfig);
		const executable = buildDevelopmentRunner(
			resolveNativeBuildContext({
				features: { ...derivation.features, developmentApiEnabled: true },
			}),
			false,
			derivation.cacheSuffix,
		).binaryPath;
		const testFile = path.join(root, "language-components.test.mjs");
		write(
			testFile,
			`import { expect, test } from "maligator:test";
test("language components are disabled", () => {
	expect([typeof Intl, typeof Temporal]).toEqual(["undefined", "undefined"]);
});
`,
		);
		const resultPrefix = "RUNNER_RESULT ";
		const image = compileIsolatedTestImage(
			{
				files: [testFile],
				config: mutableConfig,
				stripTypes: stripCompactTypes,
				stripperIdentity: "test-runner-regression-stripper",
				testModuleSource: readFileSyncForFixture("src/testing/runtime.mjs"),
				cacheDirectory,
			},
			{ repeat: 1, bail: false, timeoutMs: 5000 },
			resultPrefix,
		);
		const wirePath = path.join(root, "language-components.malw");
		write(wirePath, image.wire);
		const result = spawnSync(
			executable,
			["--maligator-internal-run-wires", "1", testFile, wirePath],
			{ encoding: "utf8", timeout: 30_000 },
		);
		expect(result.status, result.stderr || result.stdout).toBe(0);
		const report = result.stdout
			.split("\n")
			.find((line) => line.startsWith(resultPrefix));
		expect(report, result.stdout).toBeDefined();
		expect(JSON.parse(report!.slice(resultPrefix.length))).toMatchObject({
			passed: 1,
			failed: 0,
		});
	});

	it("observes an application module's reassigned exports through test imports", () => {
		const directory = path.join(root, "live-bindings");
		write(path.join(directory, "package.json"), `{"type":"module"}\n`);
		write(
			path.join(directory, "counter.ts"),
			`export let count = 0;
export function increment(): void {
	count++;
}
`,
		);
		write(path.join(directory, "barrel.ts"), `export * from "./counter.ts";\n`);
		const testFile = path.join(directory, "counter.test.ts");
		write(
			testFile,
			`import { expect, test } from "maligator:test";
import { count, increment } from "./counter.ts";
import * as counter from "./barrel.ts";
test("sees the live count", () => {
	increment();
	expect(count).toBe(1);
	expect(counter.count).toBe(1);
});
`,
		);
		const wirePaths = prepareTestFile(testFile);
		const result = runTestFile(testFile, wirePaths, false);
		expect(result.status, result.stderr || result.stdout).toBe(0);
		expect(result.stdout).toContain("RUNNER_RESULT 1/0");
	});

	it.each(["import", "lookup"])(
		"shares a source builtin reached by %s and data modules across consumer images",
		(mode) => {
			const directory = path.join(root, `shared-providers-${mode}`);
			write(path.join(directory, "data.json"), '{"value":42}');
			write(path.join(directory, "node_modules/data/data.bin"), "hello");
			const builtin =
				mode === "import"
					? 'import test from "node:test"; export const getBuiltin = () => test;'
					: 'export const getBuiltin = () => process.getBuiltinModule("node:test");';
			for (const consumer of ["left", "right"]) {
				write(
					path.join(directory, `${consumer}.mjs`),
					`${builtin}
export { default as object } from "./data.json" with { type: "json" };
export { default as bytes } from "./node_modules/data/data.bin" with { type: "bytes" };`,
				);
			}
			const testFile = path.join(directory, "shared.test.mjs");
			write(
				testFile,
				`import { expect, test } from "maligator:test";
import * as left from "./left.mjs";
import * as right from "./right.mjs";
test("shares the owning image's evaluated module exports", () => {
	expect(left.getBuiltin() === right.getBuiltin()).toBe(true);
	expect(left.getBuiltin() === process.getBuiltinModule("node:test")).toBe(true);
	expect(typeof left.getBuiltin()).toBe("function");
	expect(left.object === right.object).toBe(true);
	expect(left.object.value).toBe(42);
	expect(left.bytes === right.bytes).toBe(true);
	expect(left.bytes[0]).toBe(104);
});`,
			);
			const wirePaths = prepareTestFile(testFile);
			const images = wirePaths.map((file) => deserializeRuntimeImage(readFileSync(file)));
			expect(
				images.flatMap((image) => image.sourceBuiltinProviders.map(({ id }) => id)),
			).toEqual(["node:test"]);
			const json = path.join(directory, "data.json");
			expect(
				images.filter((image) =>
					image.moduleLinks?.exports.some(({ module }) => module === json),
				),
			).toHaveLength(1);
			const result = runTestFile(testFile, wirePaths, true);
			expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
			expect(result.stdout).toContain("RUNNER_RESULT 1/0");
		},
	);

	for (const [issue, relativeFixture] of [
		[31, "tests/fixtures/maligator-test-runner/minimal.test.ts"],
		[38, "tests/fixtures/maligator-test-runner/esm/runner-repro.test.ts"],
	] as const) {
		it(`completes the minimal issue #${issue} test without a signal`, () => {
			const testFile = path.join(repositoryRoot, relativeFixture);
			const wirePaths = prepareTestFile(testFile);
			for (const stress of [false, true]) {
				const result = runTestFile(testFile, wirePaths, stress);
				expect(result.signal, result.stderr).toBeNull();
				expect(result.status, result.stderr || result.stdout).toBe(0);
				expect(result.stdout).toContain("RUNNER_RESULT 1/0");
			}
		});
	}
});
