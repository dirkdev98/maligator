import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { admissionRetryJobs } from "../scripts/retry-runner-admission.ts";

const repository = "owner/project";
const run = {
	id: 100,
	status: "completed",
	conclusion: "failure",
	run_attempt: 1,
	path: ".github/workflows/ci.yml",
	event: "push",
	head_branch: "main",
	head_repository: { full_name: repository },
};
const admitted = { id: 101, status: "completed", conclusion: "success", runner_id: 1 };
const denied = { id: 102, status: "completed", conclusion: "cancelled", runner_id: 0 };
const admissionAnnotations = [
	{
		annotation_level: "failure",
		message:
			"The job was not acquired by Runner of type hosted even after multiple attempts",
	},
	{
		annotation_level: "notice",
		message:
			"Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.",
	},
];

it("rejects a missing run ID when the Node entry script has no import.meta.main", () => {
	const hook = `
		import { registerHooks } from "node:module";
		registerHooks({
			load(url, context, nextLoad) {
				const result = nextLoad(url, context);
				if (!url.endsWith("/scripts/retry-runner-admission.ts")) return result;
				return { ...result, source: "delete import.meta.main;\\n" + String(result.source) };
			},
		});
	`;
	const result = spawnSync(
		process.execPath,
		[
			"--import",
			`data:text/javascript,${encodeURIComponent(hook)}`,
			"scripts/retry-runner-admission.ts",
		],
		{ encoding: "utf8" },
	);
	expect(result.status, result.stderr).toBe(1);
	expect(result.stderr).toContain("Usage: node scripts/retry-runner-admission.ts RUN_ID");
});

describe("hosted runner admission retry", () => {
	it("selects every denied job on the first attempt of a trusted run", () => {
		const secondDenial = { ...denied, id: 103 };
		const downstream = { ...denied, id: 104, conclusion: "skipped" };
		const retry = admissionRetryJobs(
			run,
			repository,
			() => [admitted, denied, secondDenial, downstream],
			() => admissionAnnotations,
		);
		expect(retry).toEqual([denied.id, secondDenial.id]);
	});

	it("leaves a run with a test failure and an admission failure red", () => {
		const failed = { ...admitted, conclusion: "failure" };
		expect(
			admissionRetryJobs(
				run,
				repository,
				() => [denied, failed],
				() => admissionAnnotations,
			),
		).toEqual([]);
	});

	it("leaves a run with an unrelated cancelled job red", () => {
		const cancelled = { ...denied, id: 103 };
		expect(
			admissionRetryJobs(
				run,
				repository,
				() => [denied, cancelled],
				(id) => (id === denied.id ? admissionAnnotations : []),
			),
		).toEqual([]);
	});

	it("leaves a job with another failure annotation red", () => {
		expect(
			admissionRetryJobs(
				run,
				repository,
				() => [denied],
				() => [
					...admissionAnnotations,
					{ annotation_level: "failure", message: "Internal service error" },
				],
			),
		).toEqual([]);
	});

	it.each([
		["a second attempt", { run_attempt: 2 }],
		["a fork", { head_repository: { full_name: "fork/project" } }],
		["a branch", { head_branch: "feature" }],
		["a pull request", { event: "pull_request" }],
		["release packaging", { path: ".github/workflows/release-packages.yml" }],
		["a run with an active retry", { status: "queued", run_attempt: 2 }],
	] as const)("does not retry %s", (_, overrides) => {
		expect(
			admissionRetryJobs(
				{ ...run, ...overrides },
				repository,
				() => [denied],
				() => admissionAnnotations,
			),
		).toEqual([]);
	});
});
