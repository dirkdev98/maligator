import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { runBenchmarkComparison } from "../scripts/bench-compare.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

function comparisonFixture() {
	const root = mkdtempSync(path.join(os.tmpdir(), "mal-comparison-test-"));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const repository = path.join(root, "repository");
	mkdirSync(path.join(repository, "scripts"), { recursive: true });
	const runner = readFileSync("tests/fixtures/bench-comparison/runner.mts", "utf8");
	writeFileSync(
		path.join(repository, "scripts/bench.ts"),
		runner.replace(
			'const base = label.endsWith("base");',
			`const base = label.endsWith("base");
writeFileSync(path.join(controlDirectory, base ? "base-cwd" : "head-cwd"), process.cwd());`,
		),
	);
	writeFileSync(path.join(repository, "package-lock.json"), "{}");
	writeFileSync(path.join(repository, ".gitignore"), ".cache/\nnode_modules/\n");
	writeFileSync(path.join(repository, "candidate-value.json"), "90");
	writeFileSync(path.join(repository, "control-path.json"), JSON.stringify(root));
	const control = (value: Record<string, unknown>) =>
		writeFileSync(path.join(root, "control.json"), JSON.stringify(value));
	control({});
	const git = (...args: Array<string>) =>
		execFileSync("git", args, { cwd: repository, stdio: "pipe" });
	git("init", "--quiet");
	git("add", ".");
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.invalid",
		"commit",
		"--no-gpg-sign",
		"-qm",
		"fixture",
	);
	return {
		root,
		repository,
		control,
		options: {
			repository,
			baseRef: "HEAD",
			lanes: ["javascript"],
			pairs: 2,
			maxPairs: 2,
		},
	};
}

test("failed comparisons preserve complete snapshots and resume without replaying them", async () => {
	const fixture = comparisonFixture();
	fixture.control({ fail: "pair-1-head" });
	const failed = await runBenchmarkComparison(fixture.options);
	expect(failed.exitCode).toBe(2);
	const directory = path.dirname(failed.reportPath);
	expect(JSON.parse(readFileSync(failed.reportPath, "utf8"))).toMatchObject({
		status: "failed",
		complete: false,
		completedPairs: 1,
	});
	expect(
		JSON.parse(readFileSync(path.join(directory, "pair-0-head.json"), "utf8")),
	).toMatchObject({
		source: {
			commit: execFileSync("git", ["rev-parse", "HEAD"], {
				cwd: fixture.repository,
				encoding: "utf8",
			}).trim(),
		},
		nativePlan: { compiler: "fixture" },
		javascript: { phaseChecksums: { main: 42 } },
	});
	expect(readFileSync(path.join(directory, "pair-1-head.log"), "utf8")).toContain(
		"controlled benchmark failure",
	);
	fixture.control({});
	const completed = await runBenchmarkComparison({
		...fixture.options,
		resumeDirectory: directory,
	});
	expect(completed.exitCode).toBe(0);
	expect(JSON.parse(readFileSync(completed.reportPath, "utf8"))).toMatchObject({
		status: "complete",
		completedPairs: 2,
		unpairedMetrics: ["nativeBuild.peakRssBytes"],
	});
	const calls = readFileSync(path.join(fixture.root, "calls.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as string);
	expect(calls.filter((label) => label === "pair-0-head")).toHaveLength(1);
	expect(calls.filter((label) => label === "pair-1-head")).toHaveLength(2);
	expect(existsSync(readFileSync(path.join(fixture.root, "base-cwd"), "utf8"))).toBe(
		false,
	);
});

test("a budget stops the benchmark process group and leaves its snapshots resumable", async () => {
	const fixture = comparisonFixture();
	fixture.control({ hang: "warm-head" });
	const options = {
		...fixture.options,
		pairs: 1,
		maxPairs: 1,
	};
	const pidFile = path.join(fixture.root, "descendant.pid");
	const realSetTimeout = setTimeout;
	let result: Awaited<ReturnType<typeof runBenchmarkComparison>>;
	vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
	try {
		const deadline = performance.now() + 3_000;
		const pending = runBenchmarkComparison({ ...options, budgetSeconds: 3 });
		try {
			// Expire the clock after the real process group is ready, without an idle wait.
			const readyDeadline = Date.now() + 5_000;
			while (!existsSync(pidFile) && Date.now() < readyDeadline) {
				await new Promise<void>((resolve) => {
					realSetTimeout(resolve, 10);
				});
			}
			expect(existsSync(pidFile)).toBe(true);
			vi.advanceTimersByTime(2_999);
			expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).not.toThrow();
		} finally {
			vi.advanceTimersByTime(deadline - performance.now());
			result = await pending;
		}
	} finally {
		vi.useRealTimers();
	}
	expect(result.exitCode).toBe(2);
	const directory = path.dirname(result.reportPath);
	expect(JSON.parse(readFileSync(result.reportPath, "utf8"))).toMatchObject({
		status: "incomplete",
		complete: false,
		completedPairs: 0,
	});
	expect(existsSync(path.join(directory, "warm-base.json"))).toBe(true);
	const pid = Number(readFileSync(pidFile, "utf8"));
	await expect
		.poll(() => {
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		})
		.toBe(false);
	fixture.control({});
	const resumed = await runBenchmarkComparison({
		...options,
		resumeDirectory: directory,
	});
	expect(resumed.exitCode).toBe(0);
});

test("resuming uses captured source after the original checkout changes", async () => {
	const fixture = comparisonFixture();
	fixture.control({ fail: "warm-head" });
	const result = await runBenchmarkComparison(fixture.options);
	writeFileSync(
		path.join(fixture.repository, "new-source.ts"),
		"export const changed = true;\n",
	);
	writeFileSync(path.join(fixture.repository, "candidate-value.json"), "999");
	fixture.control({});
	const resumed = await runBenchmarkComparison({
		...fixture.options,
		resumeDirectory: path.dirname(result.reportPath),
	});
	expect(resumed.exitCode).toBe(0);
	expect(
		resumed.metrics.find((metric) => metric.path === "javascript.wallMs")?.samples,
	).toEqual([
		{ base: 100, head: 90 },
		{ base: 100, head: 90 },
	]);
});

test("candidate capture includes dirty files, symlinks, executable modes, and dependencies", async () => {
	const fixture = comparisonFixture();
	const repository = fixture.repository;
	writeFileSync(path.join(repository, "untracked-value.json"), "81");
	symlinkSync("untracked-value.json", path.join(repository, "candidate-link.json"));
	const executable = path.join(repository, "candidate-helper.sh");
	writeExecutableFixture(executable, "#!/bin/sh\nexit 0\n");
	mkdirSync(path.join(repository, "node_modules/fixture-value"), { recursive: true });
	writeFileSync(path.join(repository, "node_modules/fixture-value/value.json"), "81");
	const runner = path.join(repository, "scripts/bench.ts");
	writeFileSync(
		runner,
		readFileSync(runner, "utf8").replace(
			'const base = label.endsWith("base");',
			`const base = label.endsWith("base");
if (!base) {
  const { execFileSync } = await import("node:child_process");
  execFileSync("./candidate-helper.sh");
  const sourceValue = JSON.parse(readFileSync("candidate-link.json", "utf8"));
  const dependencyValue = JSON.parse(readFileSync("node_modules/fixture-value/value.json", "utf8"));
  if (sourceValue !== dependencyValue) throw new Error("captured source/dependency mismatch");
  if (sourceValue !== JSON.parse(readFileSync("candidate-value.json", "utf8"))) throw new Error("captured input mismatch");
}`,
		),
	);
	writeFileSync(path.join(repository, "candidate-value.json"), "81");
	fixture.control({ mutateCheckout: "warm-base" });
	const result = await runBenchmarkComparison(fixture.options);
	expect(result.exitCode).toBe(0);
	expect(
		result.metrics.find((metric) => metric.path === "javascript.wallMs")?.samples,
	).toEqual([
		{ base: 100, head: 81 },
		{ base: 100, head: 81 },
	]);
	expect(JSON.parse(readFileSync(result.reportPath, "utf8"))).toMatchObject({
		schema: 3,
		identity: { headDirty: true },
		resumeAllowed: false,
	});
	expect(readFileSync(path.join(repository, "candidate-value.json"), "utf8")).toBe("999");
	expect(existsSync(readFileSync(path.join(fixture.root, "head-cwd"), "utf8"))).toBe(
		false,
	);
});

test.each(["javascript", "javascript-v2"])(
	"a %s workload mismatch is retained as failed evidence rather than a speedup",
	async (lane) => {
		const fixture = comparisonFixture();
		fixture.control({ checksumMismatch: true });
		const result = await runBenchmarkComparison({
			...fixture.options,
			lanes: [lane],
			pairs: 1,
			maxPairs: 1,
		});
		expect(result.exitCode).toBe(2);
		const report = JSON.parse(readFileSync(result.reportPath, "utf8")) as {
			error: string;
		};
		expect(report).toMatchObject({ status: "failed", completedPairs: 0 });
		expect(report.error).toMatch(/\b(?:workload|checksums?)\b/i);
		expect(result.metrics).toEqual([]);
	},
);

test("historical comparisons install each revision's locked dependencies", async () => {
	const fixture = comparisonFixture();
	const repository = fixture.repository;
	const vendor = path.join(repository, "vendor");
	mkdirSync(vendor);
	writeFileSync(
		path.join(repository, "package.json"),
		JSON.stringify({ dependencies: { "fixture-dependency": "file:vendor" } }),
	);
	const runner = path.join(repository, "scripts/bench.ts");
	writeFileSync(
		runner,
		readFileSync(runner, "utf8").replace(
			'const base = label.endsWith("base");',
			`const base = label.endsWith("base");
const dependency = JSON.parse(readFileSync("node_modules/fixture-dependency/package.json", "utf8"));
if (dependency.version !== (base ? "1.0.0" : "2.0.0")) throw new Error("wrong revision dependency");`,
		),
	);
	const install = (version: string) => {
		writeFileSync(
			path.join(vendor, "package.json"),
			JSON.stringify({ name: "fixture-dependency", version }),
		);
		writeFileSync(
			path.join(repository, "package-lock.json"),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"": { dependencies: { "fixture-dependency": "file:vendor" } },
					"node_modules/fixture-dependency": { resolved: "vendor", link: true },
					vendor: { name: "fixture-dependency", version },
				},
			}),
		);
	};
	install("1.0.0");
	execFileSync("git", ["add", "."], { cwd: repository });
	execFileSync(
		"git",
		[
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit",
			"--no-gpg-sign",
			"-qm",
			"locked baseline",
		],
		{ cwd: repository },
	);
	install("2.0.0");
	writeFileSync(path.join(repository, ".gitignore"), ".cache/\nnode_modules/\n");
	execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: repository });
	const result = await runBenchmarkComparison(fixture.options);
	expect(result.exitCode).toBe(0);
	const report = JSON.parse(readFileSync(result.reportPath, "utf8")) as {
		completedPairs: number;
		identity: { dependencyLocks: { base: string; head: string } };
	};
	expect(report.completedPairs).toBe(2);
	expect(report.identity.dependencyLocks.base).not.toBe(
		report.identity.dependencyLocks.head,
	);
});

test("captured source changes invalidate resumption even after source restoration", async () => {
	const fixture = comparisonFixture();
	fixture.control({ mutate: "warm-head" });
	const result = await runBenchmarkComparison(fixture.options);
	expect(JSON.parse(readFileSync(result.reportPath, "utf8"))).toMatchObject({
		status: "failed",
		resumeAllowed: false,
	});
	copyFileSync(
		path.join(fixture.repository, "scripts/bench.ts"),
		path.join(path.dirname(result.reportPath), "head/scripts/bench.ts"),
	);
	await expect(
		runBenchmarkComparison({
			...fixture.options,
			resumeDirectory: path.dirname(result.reportPath),
		}),
	).rejects.toThrow("source, options, or host changed");
});

test("resuming rejects changed comparison options and old report schemas", async () => {
	const fixture = comparisonFixture();
	fixture.control({ fail: "warm-head" });
	const result = await runBenchmarkComparison(fixture.options);
	const resumeDirectory = path.dirname(result.reportPath);
	await expect(
		runBenchmarkComparison({ ...fixture.options, pairs: 1, resumeDirectory }),
	).rejects.toThrow("source, options, or host changed");
	const report = JSON.parse(readFileSync(result.reportPath, "utf8")) as Record<
		string,
		unknown
	>;
	writeFileSync(result.reportPath, JSON.stringify({ ...report, schema: 2 }));
	await expect(
		runBenchmarkComparison({ ...fixture.options, resumeDirectory }),
	).rejects.toThrow("captured inputs are unavailable");
});
