import { execFileSync, spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { isMainModule } from "./main-module.ts";

const HELP = `Usage: npm run ci:status -- <commit> [--wait [--poll-interval-ms N]]

Reports the push runs of one commit pushed to main, Test262 included, with the jobs that
did not pass and the Test262 regression count. CI includes the Linux native remainder
and Extended CI.
The website deploy runs only for pushes that change its paths. Pass the commit a push
ended on: only the tip of a push gets runs.

A CI dispatch by the catalog refresh bot is reported as CI-only coverage.
The hourly Darwin remainder line reports the latest applicable main run separately.

--wait checks every 15 seconds by default, subject to GitHub's rate limits, until no run is
pending or one has failed, then reports. Use it in the background. The wait ends
when CI has no run for the commit after ten minutes.
--poll-interval-ms sets the initial interval. GitHub may require a longer one.

Job details are available for completed workflows.

Exit code for push coverage: 0 passed, 1 failed, 2 pending, 3 incomplete.`;

const WAIT_INTERVAL_MS = 15 * 1000;
const API_RETRY_INTERVAL_MS = 60 * 1000;
// GitHub starts a push's runs within a minute, so a commit without a CI run by then was
// not the tip of a push and never gets one.
const NO_RUN_LIMIT_MS = 10 * 60 * 1000;

type Verdict = "passed" | "failed" | "pending" | "incomplete";

interface WorkflowRun {
	readonly id: number;
	readonly path: string;
	readonly status: string;
	readonly conclusion: string | null;
	readonly display_title: string;
	readonly html_url: string;
	readonly run_attempt: number;
}

interface WorkflowJob {
	readonly id: number;
	readonly name: string;
	readonly status: string;
	readonly conclusion: string | null;
	readonly html_url: string;
}

interface Annotation {
	readonly title: string | null;
	readonly message: string;
}

// CI comes first: a path-filtered workflow is judged by whether CI's run exists.
const PUSH_WORKFLOWS: ReadonlyArray<{
	readonly file: string;
	readonly name: string;
	readonly pathFiltered?: boolean;
}> = [
	{ file: "ci.yml", name: "CI" },
	{ file: "website-build.yml", name: "Deploy website", pathFiltered: true },
];

const INCOMPLETE_CONCLUSIONS = new Set(["skipped", "neutral", "cancelled"]);

class GitHubRequestError extends Error {
	readonly retryAt: number;

	constructor(message: string, retryAt: number) {
		super(message);
		this.retryAt = retryAt;
	}
}

class GitHub {
	readonly #responses = new Map<string, { etag: string; body: unknown }>();
	pollIntervalMs: number;

	constructor(pollIntervalMs: number) {
		this.pollIntervalMs = pollIntervalMs;
	}

	get<T>(endpoint: string, conditional = false): T {
		const cached = conditional ? this.#responses.get(endpoint) : undefined;
		const result = spawnSync(
			"gh",
			[
				"api",
				endpoint,
				"--include",
				...(cached === undefined ? [] : ["-H", `If-None-Match: ${cached.etag}`]),
			],
			{
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		if (result.error !== undefined) throw result.error;
		const response = /^(HTTP\/\S+ (\d{3})[^\r\n]*\r?\n)([\s\S]*?)\r?\n\r?\n/.exec(
			result.stdout,
		);
		const status = Number(response?.[2]);
		const headers = new Headers();
		for (const line of response?.[3]?.split(/\r?\n/) ?? []) {
			const separator = line.indexOf(":");
			if (separator > 0)
				headers.append(line.slice(0, separator), line.slice(separator + 1).trim());
		}
		const pollDelay = Number(headers.get("x-poll-interval")) * 1000;
		if (conditional && Number.isFinite(pollDelay))
			this.pollIntervalMs = Math.max(this.pollIntervalMs, pollDelay);
		if (status === 304 && cached !== undefined) return cached.body as T;
		if (result.status !== 0 || response === null) {
			const retryAfter = headers.get("retry-after");
			const retryAt =
				retryAfter === null
					? 0
					: /^\d+$/.test(retryAfter)
						? Date.now() + Number(retryAfter) * 1000
						: Date.parse(retryAfter);
			const resetAt =
				headers.get("x-ratelimit-remaining") === "0"
					? Number(headers.get("x-ratelimit-reset")) * 1000
					: 0;
			throw new GitHubRequestError(
				result.stderr.trim() ||
					`gh api ${endpoint} exited with status ${result.status ?? result.signal}`,
				Math.max(retryAt || 0, resetAt || 0),
			);
		}
		const body = JSON.parse(result.stdout.slice(response[0].length)) as T;
		const etag = headers.get("etag");
		if (conditional && etag !== null) this.#responses.set(endpoint, { etag, body });
		else this.#responses.delete(endpoint);
		return body;
	}
}

const REPO = "repos/{owner}/{repo}";
const PAGE_SIZE = 100;

function pushRuns(github: GitHub, sha: string): Array<WorkflowRun> {
	const runs: Array<WorkflowRun> = [];
	for (let page = 1; ; page++) {
		const { workflow_runs: pageRuns, total_count: totalCount } = github.get<{
			workflow_runs: Array<WorkflowRun>;
			total_count: number;
		}>(
			`${REPO}/actions/runs?head_sha=${sha}&event=push&branch=main&per_page=${PAGE_SIZE}&page=${page}`,
			true,
		);
		runs.push(...pageRuns);
		if (runs.length >= totalCount || pageRuns.length < PAGE_SIZE) return runs;
	}
}

function runJobs(github: GitHub, run: WorkflowRun): Array<WorkflowJob> {
	const jobs: Array<WorkflowJob> = [];
	for (let page = 1; ; page++) {
		const { jobs: pageJobs, total_count: totalCount } = github.get<{
			jobs: Array<WorkflowJob>;
			total_count: number;
		}>(`${REPO}/actions/runs/${run.id}/jobs?per_page=${PAGE_SIZE}&page=${page}`);
		jobs.push(...pageJobs);
		if (jobs.length >= totalCount || pageJobs.length < PAGE_SIZE) return jobs;
	}
}

function runVerdict(run: WorkflowRun | undefined): Verdict {
	if (run === undefined || run.status !== "completed") return "pending";
	if (run.conclusion === "success") return "passed";
	return INCOMPLETE_CONCLUSIONS.has(run.conclusion ?? "") ? "incomplete" : "failed";
}

function test262Regressions(
	github: GitHub,
	jobs: ReadonlyArray<WorkflowJob>,
): string | undefined {
	const report = jobs.find(({ name }) => name === "Test262 report");
	if (report?.status !== "completed") return undefined;
	const annotations = github.get<Array<Annotation>>(
		`${REPO}/check-runs/${report.id}/annotations`,
	);
	return annotations.find(({ title }) => title === "Test262")?.message;
}

function describeRun(
	github: GitHub,
	name: string,
	run: WorkflowRun | undefined,
	missing: string,
): Array<string> {
	const label = name.padEnd(17);
	if (run === undefined) return [`${label} ${missing}`];
	const attempt = run.run_attempt > 1 ? `, attempt ${run.run_attempt}` : "";
	if (run.status !== "completed")
		return [`${label} ${run.status}${attempt} ${run.html_url}`];
	const jobs = runJobs(github, run);
	const lines = [
		`${label} ${run.conclusion ?? "unknown"} (${jobs.length} jobs${attempt}) ${run.html_url}`,
	];
	for (const job of jobs) {
		if (
			job.status === "completed" &&
			job.conclusion !== "success" &&
			!INCOMPLETE_CONCLUSIONS.has(job.conclusion ?? "")
		) {
			lines.push(`  ${job.conclusion}: ${job.name} ${job.html_url}`);
		}
	}
	if (name === "Test262") {
		const regressions = test262Regressions(github, jobs);
		if (regressions !== undefined) lines.push(`  ${regressions}`);
	}
	return lines;
}

interface CommitStatus {
	readonly verdict: Verdict;
	readonly ciStarted: boolean;
	readonly workflows: Array<{
		readonly name: string;
		readonly run: WorkflowRun | undefined;
		readonly missing: string;
	}>;
}

function matchesWorkflow(run: WorkflowRun, file: string): boolean {
	return run.path.split("@", 1)[0] === `.github/workflows/${file}`;
}

function legacyTest262Run(github: GitHub, sha: string): WorkflowRun | undefined {
	// Older Test262 runs started from CI's completion and recorded whatever main
	// was then as head_sha. Their titles carry the commits they checked out.
	const { workflow_runs: runs } = github.get<{ workflow_runs: Array<WorkflowRun> }>(
		`${REPO}/actions/workflows/test262.yml/runs?event=workflow_run&per_page=${PAGE_SIZE}`,
		true,
	);
	return runs.find(({ display_title }) => display_title === `Test262 ${sha}`);
}

function catalogRefreshCiRun(github: GitHub, sha: string): WorkflowRun | undefined {
	// The catalog refresh pushes with the workflow token, so it has to dispatch CI itself.
	const bot = encodeURIComponent("github-actions[bot]");
	const { workflow_runs: runs } = github.get<{ workflow_runs: Array<WorkflowRun> }>(
		`${REPO}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=workflow_dispatch&branch=main&actor=${bot}&per_page=1`,
		true,
	);
	return runs[0];
}

function commitStatus(github: GitHub, sha: string): CommitStatus {
	const runs = pushRuns(github, sha);
	if (runs.length === 0) {
		const dispatch = catalogRefreshCiRun(github, sha);
		if (dispatch !== undefined) {
			const verdict = runVerdict(dispatch);
			return {
				verdict: verdict === "passed" ? "incomplete" : verdict,
				ciStarted: true,
				workflows: [{ name: "CI-only coverage", run: dispatch, missing: "" }],
			};
		}
	}
	const workflows = PUSH_WORKFLOWS.map(({ name, file, pathFiltered }) => {
		const run = runs.find((run) => matchesWorkflow(run, file));
		return { name, run, pathFiltered, missing: "not started" };
	});
	const ciRun = workflows[0]?.run;
	const verdicts: Array<Verdict> = [];
	for (const workflow of workflows) {
		// GitHub creates every run of a push together, so once CI has one, a missing
		// path-filtered run means the push changed none of its paths.
		if (
			workflow.run === undefined &&
			workflow.pathFiltered === true &&
			ciRun !== undefined
		) {
			workflow.missing = "not run, the push changed none of its paths";
		} else verdicts.push(runVerdict(workflow.run));
	}

	const test262Run =
		runs.find((run) => matchesWorkflow(run, "test262.yml")) ??
		legacyTest262Run(github, sha);
	const ciVerdict = runVerdict(ciRun);
	let ciJobs: ReadonlyArray<WorkflowJob> | undefined;
	for (const { file, name, coverage } of [
		{
			file: "native-remainder.yml",
			name: "Native remainder",
			coverage: "Linux remainder coverage",
		},
		{
			file: "extended-ci.yml",
			name: "Extended CI",
			coverage: "Extended CI / Extended CI coverage",
		},
	]) {
		const standalone = runs.find((run) => matchesWorkflow(run, file));
		if (standalone !== undefined) {
			workflows.push({ name, run: standalone, pathFiltered: undefined, missing: "" });
			verdicts.push(runVerdict(standalone));
		} else if (ciRun && ciVerdict === "passed") {
			ciJobs ??= runJobs(github, ciRun);
			if (!ciJobs.some((job) => job.name === coverage && job.conclusion === "success")) {
				verdicts.push("incomplete");
				workflows.push({
					name,
					run: undefined,
					pathFiltered: undefined,
					missing: "no successful coverage job in CI",
				});
			}
		}
	}
	workflows.push({
		name: "Test262",
		run: test262Run,
		pathFiltered: undefined,
		missing: "no run matches this commit yet",
	});
	if (test262Run !== undefined || ciVerdict !== "failed")
		verdicts.push(runVerdict(test262Run));

	// A run that a later push cancelled leaves coverage incomplete, but runs still
	// pending can fail, so they outrank it and keep `--wait` going.
	const verdict: Verdict = verdicts.includes("failed")
		? "failed"
		: verdicts.includes("pending")
			? "pending"
			: verdicts.includes("incomplete")
				? "incomplete"
				: "passed";
	return { verdict, workflows, ciStarted: ciRun !== undefined };
}

function coversRevision(github: GitHub, sha: string, tested: string): boolean {
	if (sha === tested) return true;
	const ancestry = spawnSync("git", ["merge-base", "--is-ancestor", sha, tested], {
		stdio: "ignore",
	});
	if (ancestry.status === 0) return true;
	if (ancestry.status === 1) {
		const history = spawnSync("git", ["rev-parse", "--is-shallow-repository"], {
			encoding: "utf8",
		});
		if (history.stdout?.trim() === "false") return false;
	}
	const { status } = github.get<{ status: string }>(
		`${REPO}/compare/${sha}...${tested}?per_page=1`,
	);
	return status === "ahead" || status === "identical";
}

function describeDarwinRemainder(github: GitHub, sha: string): string {
	const label = "Darwin remainder".padEnd(17);
	try {
		const { workflow_runs: runs } = github.get<{ workflow_runs: Array<WorkflowRun> }>(
			`${REPO}/actions/workflows/darwin-remainder.yml/runs?event=workflow_dispatch&branch=main&per_page=${PAGE_SIZE}`,
		);
		for (const run of runs) {
			// A dispatch runs the workflow from main and can test another commit on it.
			const tested = /^Darwin remainder ([0-9a-f]{40})$/.exec(run.display_title)?.[1];
			if (tested === undefined || !coversRevision(github, sha, tested)) continue;
			const revision = tested.slice(0, 12);
			if (run.status !== "completed")
				return `${label} pending at ${revision} ${run.html_url}`;
			if (run.conclusion === "success")
				return `${label} covered by ${revision} ${run.html_url}`;
			const verified = runJobs(github, run).some(
				({ name, conclusion }) =>
					name === "Verify the requested main revision" && conclusion === "success",
			);
			if (verified)
				return `${label} failed at ${revision} (${run.conclusion ?? "unknown"}) ${run.html_url}`;
		}
		return `${label} pending`;
	} catch {
		// The hourly query is independent of the per-push verdict and its exit code.
		return `${label} pending (coverage lookup unavailable)`;
	}
}

function clock(): string {
	return new Date().toTimeString().slice(0, 5);
}

export async function main(args: ReadonlyArray<string>): Promise<number> {
	const { positionals: commits, values } = parseArgs({
		args: [...args],
		options: {
			help: { type: "boolean", short: "h" },
			wait: { type: "boolean" },
			"poll-interval-ms": { type: "string" },
		},
		allowPositionals: true,
	});
	if (values.help || commits.length !== 1) {
		console.log(HELP);
		return values.help ? 0 : 1;
	}
	const wait = values.wait;
	const pollIntervalMs = Number(values["poll-interval-ms"] ?? WAIT_INTERVAL_MS);
	if (
		!Number.isInteger(pollIntervalMs) ||
		pollIntervalMs < 1 ||
		pollIntervalMs > 2_147_483_647
	)
		throw new Error("--poll-interval-ms must be a positive interval in milliseconds");
	const sha = execFileSync("git", ["rev-parse", "--verify", `${commits[0]}^{commit}`], {
		encoding: "utf8",
	}).trim();
	console.log(
		execFileSync("git", ["log", "-1", "--format=%h %s", sha], {
			encoding: "utf8",
		}).trim(),
	);

	const started = Date.now();
	const github = new GitHub(pollIntervalMs);
	let retryIntervalMs = API_RETRY_INTERVAL_MS;
	for (;;) {
		try {
			const status = commitStatus(github, sha);
			const noRuns = !status.ciStarted && Date.now() - started > NO_RUN_LIMIT_MS;
			if (!wait || status.verdict !== "pending" || noRuns) {
				console.log(
					status.workflows
						.flatMap(({ name, run, missing }) => describeRun(github, name, run, missing))
						.join("\n"),
				);
				console.log(describeDarwinRemainder(github, sha));
				if (noRuns)
					console.log("No CI run after ten minutes: pass the commit a push ended on.");
				console.log(`Verdict: ${status.verdict}`);
				return { passed: 0, failed: 1, pending: 2, incomplete: 3 }[status.verdict];
			}
		} catch (error) {
			// A waiting run outlives a network or API hiccup instead of ending the wait.
			if (!wait) throw error;
			console.log(
				`${clock()} gh failed, retrying: ${(error as Error).message.split("\n")[0]}`,
			);
			const retryDelay =
				error instanceof GitHubRequestError ? error.retryAt - Date.now() : 0;
			await sleep(Math.max(retryIntervalMs, github.pollIntervalMs, retryDelay));
			retryIntervalMs = Math.min(retryIntervalMs * 2, NO_RUN_LIMIT_MS);
			continue;
		}
		retryIntervalMs = API_RETRY_INTERVAL_MS;
		console.log(`${clock()} pending`);
		await sleep(github.pollIntervalMs);
	}
}

if (isMainModule(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
