import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
	admissionRetryJobs,
	hasNewerMainRun,
} from "../scripts/retry-runner-admission.ts";

const repository = "owner/project";
const run = {
	id: 100,
	workflow_id: 7,
	status: "completed",
	conclusion: "failure",
	run_attempt: 1,
	path: ".github/workflows/ci.yml",
	event: "push",
	head_branch: "main",
	head_repository: { full_name: repository },
};
const admitted = {
	id: 101,
	name: "Linux quality",
	status: "completed",
	conclusion: "success",
	runner_id: 1,
	steps: [],
};
const denied = {
	id: 102,
	name: "Linux ARM64 sanitizer 1/4",
	status: "completed",
	conclusion: "cancelled",
	runner_id: 0,
	steps: [],
};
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
const gateFailure = [
	{ annotation_level: "failure", message: "Process completed with exit code 1." },
];
const checkVerdicts = ["Linux check", "Linux ARM64 check"].map((name, index) => ({
	...admitted,
	id: 110 + index,
	name,
	conclusion: "failure",
	steps: [
		{ name: "Require every lane to succeed", conclusion: "failure" },
		{ name: "Verify complete canonical coverage", conclusion: "skipped" },
	],
}));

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

	it("retries a denied Linux lane whose only other failures are its Check verdict jobs", () => {
		expect(
			admissionRetryJobs(
				run,
				repository,
				() => [admitted, ...checkVerdicts, denied],
				(id) => (id === denied.id ? admissionAnnotations : gateFailure),
			),
		).toEqual([denied.id]);
	});

	it("leaves a failed Check gate red when its only denial is macOS", () => {
		expect(
			admissionRetryJobs(
				run,
				repository,
				() => [{ ...denied, name: "macOS ARM smoke" }, ...checkVerdicts],
				(id) => (id === denied.id ? admissionAnnotations : gateFailure),
			),
		).toEqual([]);
	});

	it("leaves Check red when an admitted lane fails during setup alongside a denial", () => {
		const failedSetup = {
			...denied,
			id: 103,
			runner_id: 2,
			conclusion: "failure",
			steps: [{ name: "Set up job", conclusion: "failure" }],
		};
		expect(
			admissionRetryJobs(
				run,
				repository,
				() => [{ ...denied, name: "macOS ARM smoke" }, ...checkVerdicts, failedSetup],
				(id) => {
					if (id === denied.id) return admissionAnnotations;
					if (id === failedSetup.id)
						return [
							{
								annotation_level: "failure",
								message: "Failed to resolve action download info.",
							},
						];
					return gateFailure;
				},
			),
		).toEqual([]);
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

	it("counts only a later run of the repository's own main branch as newer", () => {
		const waiting = { ...run, id: 200, status: "pending", conclusion: null };
		const fork = { ...waiting, head_repository: { full_name: "someone/project" } };
		const pullRequest = { ...waiting, event: "pull_request" };
		const older = { ...run, id: 99 };

		expect(hasNewerMainRun(run, repository, [waiting, run, older])).toBe(true);
		expect(hasNewerMainRun(run, repository, [fork, pullRequest, run, older])).toBe(false);
	});
});
