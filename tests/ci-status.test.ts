import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

const sha = "0123456789abcdef0123456789abcdef01234567";

interface FixtureRun {
	id: number;
	path: string;
	event: string;
	head_branch: string;
	head_sha: string;
	actor: { login: string };
	status: string;
	conclusion: string | null;
	display_title: string;
	html_url: string;
	run_attempt: number;
	jobs?: Array<{ name: string; conclusion: string }>;
}

function run(
	id: number,
	workflow: string,
	overrides: Partial<FixtureRun> = {},
): FixtureRun {
	return {
		id,
		path: `.github/workflows/${workflow}.yml`,
		event: "push",
		head_branch: "main",
		head_sha: sha,
		actor: { login: "fixture-user" },
		status: "completed",
		conclusion: "success",
		display_title: workflow,
		html_url: `https://example.invalid/runs/${id}`,
		run_attempt: 1,
		...overrides,
	};
}

const ghFixture = String.raw`#!/usr/bin/env node
const { existsSync, writeFileSync } = require("node:fs");
const endpoint = new URL(process.argv[3], "https://example.invalid");
const { pathname, searchParams } = endpoint;
let body;
const nextPoll = process.env.CI_STATUS_NEXT_POLL;
const evidence = JSON.parse(nextPoll && existsSync(nextPoll)
	? process.env.CI_STATUS_NEXT_RUNS : process.env.CI_STATUS_RUNS);
if (nextPoll && pathname.endsWith("/actions/runs")) writeFileSync(nextPoll, "polled");
if (pathname.endsWith("/jobs")) {
	const id = Number(pathname.split("/").at(-2));
	const jobs = evidence.find(run => run.id === id)?.jobs ?? [];
	body = { jobs, total_count: jobs.length };
} else if (pathname.includes("/compare/")) {
	const tested = pathname.split("...").at(-1);
	body = { status: JSON.parse(process.env.CI_STATUS_DESCENDANTS).includes(tested) ? "ahead" : "behind" };
} else if (pathname.endsWith("/runs")) {
	const workflow = pathname.match(/\/workflows\/([^/]+)\/runs$/)?.[1];
	const runs = evidence.filter((run) =>
		(workflow === undefined || run.path === ".github/workflows/" + workflow) &&
		[
			["event", run.event],
			["branch", run.head_branch],
			["head_sha", run.head_sha],
			["actor", run.actor.login],
		].every(([key, value]) => !searchParams.has(key) || searchParams.get(key) === value),
	);
	const perPage = Number(searchParams.get("per_page") ?? 30);
	const offset = (Number(searchParams.get("page") ?? 1) - 1) * perPage;
	body = { workflow_runs: runs.slice(offset, offset + perPage), total_count: runs.length };
} else {
	throw new Error("Unexpected endpoint " + pathname);
}
console.log("HTTP/2 200 OK\nContent-Type: application/json\n");
console.log(JSON.stringify(body));
`;

function statusFor(
	runs: ReadonlyArray<FixtureRun>,
	descendants: ReadonlyArray<string> = [],
	nextRuns?: ReadonlyArray<FixtureRun>,
) {
	const directory = mkdtempSync(path.join(tmpdir(), "maligator-ci-status-"));
	try {
		writeExecutableFixture(
			path.join(directory, "git"),
			`#!/bin/sh
case "$1" in
	rev-parse) echo '${sha}' ;;
	log) echo '${sha.slice(0, 7)} fixture commit' ;;
	*) exit 2 ;;
esac
`,
		);
		writeExecutableFixture(path.join(directory, "gh"), ghFixture);
		const result = spawnSync(
			process.execPath,
			[
				"scripts/ci-status.ts",
				sha,
				...(nextRuns === undefined ? [] : ["--wait", "--poll-interval-ms", "5"]),
			],
			{
				cwd: path.resolve(import.meta.dirname, ".."),
				encoding: "utf8",
				timeout: 22_000,
				env: {
					...process.env,
					PATH: directory + path.delimiter + (process.env.PATH ?? ""),
					CI_STATUS_RUNS: JSON.stringify(runs),
					CI_STATUS_DESCENDANTS: JSON.stringify(descendants),
					...(nextRuns === undefined
						? {}
						: {
								CI_STATUS_NEXT_POLL: path.join(directory, "polled"),
								CI_STATUS_NEXT_RUNS: JSON.stringify(nextRuns),
							}),
				},
			},
		);
		if (result.error !== undefined) throw result.error;
		return { code: result.status, output: result.stdout };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

const combinedCoverage = [
	{ name: "Linux remainder coverage", conclusion: "success" },
	{ name: "Extended CI / Extended CI coverage", conclusion: "success" },
];
const passingPush = [run(1, "ci", { jobs: combinedCoverage }), run(4, "test262")];
const websiteDispatch = run(5, "website-build", { event: "workflow_dispatch" });
const failedDeploy = run(6, "website-build", { conclusion: "failure", run_attempt: 2 });
const botDispatch = run(7, "ci", {
	event: "workflow_dispatch",
	actor: { login: "github-actions[bot]" },
});

describe("ci:status push coverage", () => {
	it("uses the queued second attempt of a CI run as the pending verdict", () => {
		const queued = run(1, "ci", { status: "queued", conclusion: null, run_attempt: 2 });
		const status = statusFor([queued, ...passingPush.slice(1)]);
		expect(status.code).toBe(2);
		expect(status.output).toMatch(/^CI +queued, attempt 2 .*\/runs\/1/m);
	});

	it("waits through the queued second attempt until it passes", () => {
		const queued = run(1, "ci", { status: "queued", conclusion: null, run_attempt: 2 });
		const recovered = run(1, "ci", { run_attempt: 2, jobs: combinedCoverage });
		const status = statusFor(
			[queued, ...passingPush.slice(1)],
			[],
			[recovered, ...passingPush.slice(1)],
		);
		expect(status.code).toBe(0);
		expect(status.output).toMatch(/^\d{2}:\d{2} pending$/m);
		expect(status.output).toMatch(/^CI +success .*attempt 2.*\/runs\/1/m);
	});

	it.each([
		{ order: "dispatch first", runs: [websiteDispatch, failedDeploy] },
		{ order: "push first", runs: [failedDeploy, websiteDispatch] },
	])("reports the failed push deployment with $order", ({ runs }) => {
		const status = statusFor([...passingPush, ...runs]);
		expect(status.code).toBe(1);
		expect(status.output).toMatch(/Deploy website +failure .*attempt 2.*\/runs\/6/);
	});

	it("keeps legacy push coverage pending beside a schedule and a push on another branch", () => {
		const scheduled = run(8, "native-remainder", { event: "schedule" });
		const otherBranch = run(9, "native-remainder", { head_branch: "fixture-branch" });
		const pending = run(10, "native-remainder", { status: "queued", conclusion: null });
		const status = statusFor([scheduled, otherBranch, pending, ...passingPush]);
		expect(status.code).toBe(2);
		expect(status.output).toMatch(/Native remainder +queued .*\/runs\/10/);
	});

	it("requires both coverage jobs for a combined push", () => {
		const status = statusFor([run(1, "ci"), ...passingPush.slice(1)]);
		expect(status.code).toBe(3);
		expect(status.output).toMatch(/^Native remainder +no successful coverage job in CI/m);
		expect(status.output).toMatch(/^Extended CI +no successful coverage job in CI/m);
	});

	it("reports an omitted website deployment when only a website dispatch exists", () => {
		const status = statusFor([...passingPush, websiteDispatch]);
		expect(status.code).toBe(0);
		expect(status.output).toMatch(/^Test262 +success .*\/runs\/4/m);
		expect(status.output).toMatch(
			/Deploy website +not run, the push changed none of its paths/,
		);
	});

	it("reports a successful catalog refresh dispatch as CI-only coverage", () => {
		const status = statusFor([botDispatch]);
		expect(status.code).toBe(3);
		expect(status.output).toMatch(/CI-only coverage +success .*\/runs\/7/);
		expect(status.output).not.toContain("the push changed none of its paths");
	});

	it("leaves push coverage pending after a manually dispatched CI run", () => {
		const status = statusFor([run(11, "ci", { event: "workflow_dispatch" })]);
		expect(status.code).toBe(2);
		expect(status.output).toMatch(/^CI +not started/m);
	});

	it("matches a legacy Test262 run by title when GitHub recorded a different head SHA", () => {
		const legacy = run(12, "test262", {
			event: "workflow_run",
			head_sha: "fedcba9876543210fedcba9876543210fedcba98",
			display_title: `Test262 ${sha}`,
		});
		const status = statusFor([...passingPush.filter(({ id }) => id !== 4), legacy]);
		expect(status.code).toBe(0);
		expect(status.output).toMatch(/Test262 +success .*\/runs\/12/);
	});
});

const newer = "fedcba9876543210fedcba9876543210fedcba98";
function darwin(revision: string, overrides: Partial<FixtureRun> = {}): FixtureRun {
	return run(20, "darwin-remainder", {
		event: "workflow_dispatch",
		head_sha: newer,
		display_title: `Darwin remainder ${revision}`,
		...overrides,
	});
}

describe("ci:status Darwin remainder coverage", () => {
	it.each([sha, newer])("uses a green run at tested revision %s", (tested) => {
		const status = statusFor([...passingPush, darwin(tested)], [newer]);
		expect(status.code).toBe(0);
		expect(status.output).toMatch(
			new RegExp(`^Darwin remainder +covered by ${tested.slice(0, 12)} .*/runs/20`, "m"),
		);
	});

	it("leaves coverage pending without an applicable run", () => {
		const status = statusFor([...passingPush, darwin(newer)]);
		expect(status.code).toBe(0);
		expect(status.output).toMatch(/^Darwin remainder +pending$/m);
	});

	it("keeps a running hourly check outside the push verdict", () => {
		const status = statusFor([
			...passingPush,
			darwin(sha, { status: "in_progress", conclusion: null }),
		]);
		expect(status.code).toBe(0);
		expect(status.output).toMatch(/^Darwin remainder +pending at .*\/runs\/20/m);
	});

	it("reports an hourly failure without changing the push verdict", () => {
		const status = statusFor([
			...passingPush,
			darwin(sha, {
				conclusion: "failure",
				jobs: [{ name: "Verify the requested main revision", conclusion: "success" }],
			}),
		]);
		expect(status.code).toBe(0);
		expect(status.output).toMatch(/^Darwin remainder +failed at .*\/runs\/20/m);
	});

	it("ignores an hourly run that rejected the requested revision", () => {
		const status = statusFor([
			...passingPush,
			darwin(sha, {
				conclusion: "failure",
				jobs: [{ name: "Verify the requested main revision", conclusion: "failure" }],
			}),
		]);
		expect(status.code).toBe(0);
		expect(status.output).toMatch(/^Darwin remainder +pending$/m);
	});
});
