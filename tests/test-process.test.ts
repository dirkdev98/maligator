import { spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, onTestFinished, test } from "vitest";

interface ScratchReport {
	root: string;
	nested: string;
	descendant?: number;
	tmp: string;
	temp: string;
}

function testWorkspace() {
	const parent = mkdtempSync(join(tmpdir(), "mal-test-process-check-"));
	onTestFinished(() => rmSync(parent, { recursive: true, force: true }));
	const scratch = join(parent, "test-tmp");
	mkdirSync(scratch);
	const sibling = join(parent, "unrelated.txt");
	writeFileSync(sibling, "preserve");
	return {
		parent,
		scratch,
		assertClean: () => {
			expect(readdirSync(scratch)).toEqual([]);
			expect(readdirSync(parent).sort()).toEqual(["test-tmp", "unrelated.txt"]);
			expect(readFileSync(sibling, "utf8")).toBe("preserve");
		},
	};
}

function start(mode: string, keep = false, workspace = testWorkspace()) {
	const { parent } = workspace;
	const child = spawn(
		process.execPath,
		[
			resolve("tests/fixtures/test-process/runner.mts"),
			mode,
			...(keep ? ["--keep-artifacts"] : []),
		],
		{
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				CI: undefined,
				MALIGATOR_CACHE_DIR: parent,
				TMPDIR: parent,
				TMP: parent,
				TEMP: parent,
				MAL_TEST_SCRATCH_REPORT: join(parent, "scratch-report.json"),
			},
		},
	);
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
	child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
	const done = new Promise<number | null>((resolve, reject) => {
		child.once("error", reject);
		child.once("close", resolve);
	});
	onTestFinished(async () => {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		await done;
	});
	return {
		...workspace,
		child,
		done,
		output: () => ({ stdout, stderr }),
		report: () => JSON.parse(stdout.split("\n")[0]!) as ScratchReport,
	};
}

test.each([
	["success", 0],
	["failure", 7],
] as const)(
	"cleans nested test scratch after %s without changing the exit code",
	async (mode, code) => {
		const run = start(mode);
		expect(await run.done).toBe(code);
		const report = run.report();
		expect(report.root).toBe(report.tmp);
		expect(report.root).toBe(report.temp);
		expect(existsSync(report.nested)).toBe(false);
		run.assertClean();
	},
);

test("removes scratch when the executable cannot start", async () => {
	const run = start("spawn-error");
	expect(await run.done).not.toBe(0);
	expect(run.output().stderr).toContain("ENOENT");
	run.assertClean();
});

test("retains scratch only when explicitly requested and reports its path", async () => {
	const run = start("failure", true);
	expect(await run.done).toBe(7);
	const report = run.report();
	expect(readFileSync(join(report.nested, "generated.c"), "utf8")).toContain("int main");
	expect(run.output().stdout).toContain(`[test-artifacts] retained ${report.root}`);
});

test("reaps scratch left by a dead wrapper", async () => {
	const workspace = testWorkspace();
	const finished = start("success", false, workspace);
	expect(await finished.done).toBe(0);
	const abandoned = finished.report().root;
	expect(dirname(abandoned)).toBe(workspace.scratch);
	mkdirSync(abandoned);
	writeFileSync(join(abandoned, "artifact"), "left behind");

	expect(await start("success", false, workspace).done).toBe(0);
	expect(existsSync(abandoned)).toBe(false);
});

test.skipIf(process.platform === "win32")(
	"preserves scratch from a live wrapper",
	async () => {
		const workspace = testWorkspace();
		const live = start("wait", false, workspace);
		await expect.poll(() => live.output().stdout).toContain("fixture-");
		const { nested } = live.report();

		expect(await start("success", false, workspace).done).toBe(0);
		expect(existsSync(join(nested, "generated.c"))).toBe(true);
	},
);

test("preserves retained scratch across later runs", async () => {
	const workspace = testWorkspace();
	const kept = start("success", true, workspace);
	expect(await kept.done).toBe(0);
	const { nested } = kept.report();

	expect(await start("success", false, workspace).done).toBe(0);
	expect(existsSync(join(nested, "generated.c"))).toBe(true);
});

test.each([
	["reaps scratch without an owner tag after a day", 25, false],
	["preserves fresh scratch without an owner tag", 0, true],
] as const)("%s", async (_, hours, survives) => {
	const workspace = testWorkspace();
	const untagged = mkdtempSync(join(workspace.scratch, "maligator-tests-"));
	const modified = new Date(Date.now() - hours * 60 * 60 * 1000);
	utimesSync(untagged, modified, modified);

	expect(await start("success", false, workspace).done).toBe(0);
	expect(existsSync(untagged)).toBe(survives);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"runs tests when abandoned scratch cannot be removed",
	async () => {
		const workspace = testWorkspace();
		const locked = mkdtempSync(join(workspace.scratch, "maligator-tests-"));
		const artifact = join(locked, "artifact");
		writeFileSync(artifact, "left behind");
		const modified = new Date(Date.now() - 25 * 60 * 60 * 1000);
		utimesSync(locked, modified, modified);
		chmodSync(locked, 0o500);
		try {
			expect(await start("success", false, workspace).done).toBe(0);
			expect(existsSync(artifact)).toBe(true);
		} finally {
			chmodSync(locked, 0o700);
		}
	},
);

test.each([false, true])(
	"bounds scratch to each native test file with keep-artifacts=%s",
	async (keep) => {
		const run = start("file-scratch", keep);
		expect(await run.done, run.output().stderr || run.output().stdout).toBe(0);
		const report = join(run.parent, "scratch-report.json");
		const directories = JSON.parse(readFileSync(report, "utf8")) as Array<string>;
		expect(directories).toHaveLength(
			readdirSync(resolve("tests/fixtures/test-process")).filter((file) =>
				/^scratch-.*\.test\.ts$/.test(file),
			).length,
		);
		for (const directory of directories) expect(existsSync(directory)).toBe(keep);
		if (!keep) {
			rmSync(report);
			run.assertClean();
		}
	},
);

test.skipIf(process.platform === "win32").each([
	["wait", "SIGTERM", 143],
	["wait", "SIGINT", 130],
	["ignore-termination", "SIGTERM", 143],
] as const)(
	"cleans scratch for %s after %s reaches the wrapper",
	async (mode, signal, code) => {
		const run = start(mode);
		await expect.poll(() => run.output().stdout).toContain("fixture-");
		run.child.kill(signal);
		expect(await run.done).toBe(code);
		run.assertClean();
	},
);

test.skipIf(process.platform === "win32")(
	"stops leftover descendants before removing scratch",
	async () => {
		const run = start("descendant");
		expect(await run.done).toBe(0);
		const pid = run.report().descendant!;
		await expect
			.poll(() => {
				try {
					process.kill(pid, 0);
					return true;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
					return false;
				}
			})
			.toBe(false);
		run.assertClean();
	},
);
