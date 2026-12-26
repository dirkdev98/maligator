import { spawnSync } from "node:child_process";
import {
	closeSync,
	cpSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";

const repository = path.resolve(import.meta.dirname, "../..");

it("locates each failure in the test file and names its error", () => {
	const project = mkdtempSync(path.join(os.tmpdir(), "mal-test-position-"));
	try {
		writeFileSync(
			path.join(project, "failing.test.ts"),
			`import { beforeAll, describe, expect, test } from "maligator:test";
test("compares", () => {
	expect({ status: 200 }).toEqual({ status: 400 });
});
describe("store", () => {
	beforeAll(() => {
		throw new TypeError("no store");
	});
	test("opens", () => {});
});
`,
		);
		const result = spawnSync(
			process.execPath,
			[path.join(repository, "src/index.ts"), "test", "failing.test.ts"],
			{ cwd: project, encoding: "utf8", timeout: 240_000, killSignal: "SIGKILL" },
		);
		expect(result.status, result.stderr).toBe(1);
		expect(result.stdout).toMatch(
			/> compares\n {2}AssertionError: [^✗]*failing\.test\.ts:3:\d+\)/,
		);
		expect(result.stdout).toMatch(
			/\(beforeAll\)\n {2}TypeError: no store\n[^✗]*failing\.test\.ts:7:\d+\)/,
		);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}, 300_000);

function runTests(files: Readonly<Record<string, string>>, ...options: Array<string>) {
	const project = mkdtempSync(path.join(os.tmpdir(), "mal-test-run-"));
	try {
		for (const [name, text] of Object.entries(files))
			writeFileSync(
				path.join(project, name),
				`import { expect, test } from "maligator:test";\n${text}`,
			);
		return spawnSync(
			process.execPath,
			[path.join(repository, "src/index.ts"), "test", ...options],
			{ cwd: project, encoding: "utf8", timeout: 240_000, killSignal: "SIGKILL" },
		);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}

it.each([
	["exits", "process.exit(0)", "code 0"],
	["is killed", 'process.kill(process.pid, "SIGKILL")', "signal SIGKILL"],
])(
	"names the file whose test %s and fails the run",
	(_, statement, ended) => {
		const files = {
			"first.test.ts": 'test("counts", () => {});\n',
			"second.test.ts": `test("ends", () => { ${statement}; });\ntest("follows", () => {});\n`,
		};
		const isolated = runTests(files, "--isolate");
		expect(isolated.status, isolated.stderr).toBe(1);
		expect(isolated.stdout).toContain("1 passed, 1 failed");
		expect(isolated.stdout).toMatch(new RegExp(`second\\.test\\.ts[^✗]*${ended}`));
	},
	300_000,
);

it("keeps the results from before a test that ends the program", () => {
	const { status, stdout, stderr } = runTests({
		"first.test.ts": 'test("counts", () => {});\n',
		"second.test.ts":
			'test("ends", () => { process.exit(0); });\ntest("follows", () => {});\n',
	});
	expect(status, stderr).toBe(1);
	expect(stdout).toContain("1 passed, 1 failed");
	expect(stdout).toMatch(
		/second\.test\.ts[^✗]*exit code 0 during "second\.test\.ts > ends"/,
	);
}, 300_000);

it("reports a containment failure for a different object with equal properties", () => {
	const { status, stdout, stderr } = runTests({
		"store.test.ts":
			'test("contains the stored item", () => expect([{ id: 1 }]).toContain({ id: 1 }));\n',
	});
	expect(status, stderr).toBe(1);
	expect(stdout).toMatch(/contains the stored item\n {2}AssertionError:/);
}, 300_000);

it("fails when no test has the name that was asked for", () => {
	const files = { "one.test.ts": 'test("counts", () => { expect(1).toBe(1); });\n' };
	const { status, stderr } = runTests(files, "--run", "cuonts");
	expect(status).toBe(1);
	expect(stderr).toContain('no test matches --run "cuonts"');
}, 300_000);

it("reports a large failed-test diagnostic", () => {
	const project = mkdtempSync(path.join(os.tmpdir(), "mal-test-output-"));
	try {
		cpSync(path.join(repository, "tests/fixtures/ffi-test-watch"), project, {
			recursive: true,
		});
		writeFileSync(
			path.join(project, "maligator.build.ts"),
			`export default { engine: { eval: false, regexp: false, intl: { enabled: false } }, ffi: { watch: { contract: "watch.ffi.ts" } } };\n`,
		);
		const messageLength = 17 * 1024 * 1024;
		writeFileSync(
			path.join(project, "tests/native.test.ts"),
			`import { watch_value } from "maligator:ffi/watch";
import { expect, test } from "maligator:test";
test("large diagnostic", () => {
	expect(watch_value()).toBe(1);
	throw new Error("DIAGNOSTIC_BEGIN" + "x".repeat(${messageLength}) + "DIAGNOSTIC_END");
});\n`,
		);
		const stdoutPath = path.join(project, "stdout.log");
		const stderrPath = path.join(project, "stderr.log");
		const stdout = openSync(stdoutPath, "w");
		const stderr = openSync(stderrPath, "w");
		let result;
		try {
			result = spawnSync(
				process.execPath,
				[path.join(repository, "src/index.ts"), "test", "tests"],
				{
					cwd: project,
					env: { ...process.env, MAL_GC_VERIFY: "1" },
					stdio: ["ignore", stdout, stderr],
					timeout: 240_000,
					killSignal: "SIGKILL",
				},
			);
		} finally {
			closeSync(stdout);
			closeSync(stderr);
		}
		expect(result.error, readFileSync(stderrPath, "utf8")).toBeUndefined();
		expect(result.signal).toBeNull();
		expect(result.status).toBe(1);
		const output = readFileSync(stdoutPath, "utf8");
		const begin = output.indexOf("DIAGNOSTIC_BEGIN");
		expect(begin).toBeGreaterThanOrEqual(0);
		const start = begin + "DIAGNOSTIC_BEGIN".length;
		expect(output.indexOf("DIAGNOSTIC_END", start) - start).toBe(messageLength);
		expect(output).toContain("0 passed, 1 failed");
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}, 300_000);
