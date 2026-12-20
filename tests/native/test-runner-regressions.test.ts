import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const root = mkdtempSync(path.join(os.tmpdir(), "mal-test-runner-regression-"));

function write(file: string, source: string | Uint8Array): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, source);
}

function runTestFile(testFile: string, stress: boolean) {
	return spawnSync(
		process.execPath,
		[path.join(repositoryRoot, "src/index.ts"), "test", path.basename(testFile)],
		{
			cwd: path.dirname(testFile),
			encoding: "utf-8",
			timeout: 240_000,
			env: {
				...process.env,
				MAL_GC_AT_EXIT: "1",
				...(stress ? { MAL_GC_STRESS: "1", MAL_GC_VERIFY: "1" } : {}),
			},
		},
	);
}

function expectOnePassed(result: ReturnType<typeof runTestFile>): void {
	expect(result.signal, result.stderr).toBeNull();
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	expect(result.stdout).toContain("1 passed, 0 failed");
}

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("maligator:test runner startup regressions", () => {
	it("runs a test file with Intl and Temporal disabled", () => {
		const directory = path.join(root, "language-components");
		write(
			path.join(directory, "maligator.build.mjs"),
			`export default { engine: { primordials: "mutable", intl: { enabled: false }, temporal: false } };\n`,
		);
		const testFile = path.join(directory, "language-components.test.mjs");
		write(
			testFile,
			`import { expect, test } from "maligator:test";
test("language components are disabled", () => {
	expect([typeof Intl, typeof Temporal]).toEqual(["undefined", "undefined"]);
});
`,
		);
		expectOnePassed(runTestFile(testFile, false));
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
		expectOnePassed(runTestFile(testFile, false));
	});

	it.each(["import", "lookup"])(
		"shares a source builtin reached by %s and data modules across consumers",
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
test("shares the owning module's evaluated exports", () => {
	expect(left.getBuiltin() === right.getBuiltin()).toBe(true);
	expect(left.getBuiltin() === process.getBuiltinModule("node:test")).toBe(true);
	expect(typeof left.getBuiltin()).toBe("function");
	expect(left.object === right.object).toBe(true);
	expect(left.object.value).toBe(42);
	expect(left.bytes === right.bytes).toBe(true);
	expect(left.bytes[0]).toBe(104);
});`,
			);
			expectOnePassed(runTestFile(testFile, true));
		},
	);

	for (const [issue, relativeFixture] of [
		[31, "tests/fixtures/maligator-test-runner/minimal.test.ts"],
		[38, "tests/fixtures/maligator-test-runner/esm/runner-repro.test.ts"],
	] as const) {
		it(`completes the minimal issue #${issue} test without a signal`, () => {
			const testFile = path.join(repositoryRoot, relativeFixture);
			for (const stress of [false, true]) expectOnePassed(runTestFile(testFile, stress));
		});
	}
});
