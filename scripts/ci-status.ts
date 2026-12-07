import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const HELP = `Usage: npm run ci:status -- <commit> [--wait]

Reports the push runs of one commit pushed to main, Test262 included, with the jobs that
did not pass and the Test262 regression count. The website deploy runs only for pushes
that change its paths. Pass the commit a push ended on: only the tip of a push gets runs.

--wait checks every three minutes until no run is pending or one has failed, then
reports. Run it in the background instead of writing a watcher. It gives up when CI has
no run for the commit after ten minutes, since only the tip of a push gets runs.

Exit code: 0 when every run passed, 1 on failure, 2 while pending, 3 for incomplete coverage.`;

const WAIT_INTERVAL_MS = 3 * 60 * 1000;
// GitHub starts a push's runs within a minute, so a commit without a CI run by then was
// not the tip of a push and never gets one.
const NO_RUN_LIMIT_MS = 10 * 60 * 1000;

type Verdict = "passed" | "failed" | "pending" | "incomplete";

interface WorkflowRun {
	readonly id: number;
	readonly event: string;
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
	{ file: "native-remainder.yml", name: "Native remainder" },
	{ file: "extended-ci.yml", name: "Extended CI" },
	{ file: "website-build.yml", name: "Deploy website", pathFiltered: true },
];

const INCOMPLETE_CONCLUSIONS = new Set(["skipped", "neutral", "cancelled"]);

function gh<T>(endpoint: string): T {
	return JSON.parse(
		execFileSync("gh", ["api", endpoint], {
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		}),
	) as T;
}

function runJobs(run: WorkflowRun): Array<WorkflowJob> {
	const jobs: Array<WorkflowJob> = [];
	for (let page = 1; ; page++) {
		const { jobs: pageJobs } = gh<{ jobs: Array<WorkflowJob> }>(
			`repos/{owner}/{repo}/actions/runs/${run.id}/jobs?per_page=100&page=${page}`,
		);
		jobs.push(...pageJobs);
		if (pageJobs.length < 100) return jobs;
	}
}

function runVerdict(run: WorkflowRun | undefined): Verdict {
	if (run === undefined || run.status !== "completed") return "pending";
	if (run.conclusion === "success") return "passed";
	return INCOMPLETE_CONCLUSIONS.has(run.conclusion ?? "") ? "incomplete" : "failed";
}

function test262Regressions(jobs: ReadonlyArray<WorkflowJob>): string | undefined {
	const report = jobs.find(({ name }) => name === "Test262 report");
	if (report?.status !== "completed") return undefined;
	const annotations = gh<Array<Annotation>>(
		`repos/{owner}/{repo}/check-runs/${report.id}/annotations`,
	);
	return annotations.find(({ title }) => title === "Test262")?.message;
}

function describeRun(
	name: string,
	run: WorkflowRun | undefined,
	missing: string,
): { verdict: Verdict; lines: Array<string> } {
	const verdict = runVerdict(run);
	if (run === undefined) {
		return { verdict, lines: [`${name.padEnd(17)} ${missing}`] };
	}
	const jobs = runJobs(run);
	const done = jobs.filter(({ status }) => status === "completed");
	const state = run.status === "completed" ? (run.conclusion ?? "unknown") : run.status;
	const attempt = run.run_attempt > 1 ? `, attempt ${run.run_attempt}` : "";
	const progress =
		run.status === "completed"
			? `${jobs.length} jobs${attempt}`
			: `${done.length}/${jobs.length} jobs done${attempt}`;
	const lines = [`${name.padEnd(17)} ${state} (${progress}) ${run.html_url}`];
	for (const job of done) {
		if (
			job.conclusion !== "success" &&
			!INCOMPLETE_CONCLUSIONS.has(job.conclusion ?? "")
		) {
			lines.push(`  ${job.conclusion}: ${job.name} ${job.html_url}`);
		}
	}
	if (name === "Test262") {
		const regressions = test262Regressions(jobs);
		if (regressions !== undefined) lines.push(`  ${regressions}`);
	}
	return { verdict, lines };
}

interface CommitStatus {
	readonly verdict: Verdict;
	readonly lines: Array<string>;
	readonly ciStarted: boolean;
}

function commitStatus(sha: string): CommitStatus {
	const verdicts: Array<Verdict> = [];
	const output: Array<string> = [];
	let ciRun: WorkflowRun | undefined;
	for (const workflow of PUSH_WORKFLOWS) {
		const { workflow_runs: runs } = gh<{ workflow_runs: Array<WorkflowRun> }>(
			`repos/{owner}/{repo}/actions/workflows/${workflow.file}/runs?head_sha=${sha}&per_page=20`,
		);
		const run = runs.find(({ event }) => event !== "pull_request");
		if (workflow.file === "ci.yml") ciRun = run;
		// GitHub creates every run of a push together, so once CI has one, a missing
		// path-filtered run means the push changed none of its paths.
		if (run === undefined && workflow.pathFiltered === true && ciRun !== undefined) {
			output.push(
				`${workflow.name.padEnd(17)} not run, the push changed none of its paths`,
			);
			continue;
		}
		const { verdict, lines } = describeRun(workflow.name, run, "not started");
		verdicts.push(verdict);
		output.push(...lines);
	}

	// Test262 starts from CI's completion on whatever main is then, so its head_sha can
	// name a later commit. Its run name carries the commit it checked out.
	const { workflow_runs: test262Runs } = gh<{ workflow_runs: Array<WorkflowRun> }>(
		"repos/{owner}/{repo}/actions/workflows/test262.yml/runs?event=workflow_run&per_page=100",
	);
	const test262Run = test262Runs.find(
		({ display_title }) => display_title === `Test262 ${sha}`,
	);
	const ciVerdict = runVerdict(ciRun);
	const test262 = describeRun(
		"Test262",
		test262Run,
		{
			failed: "not run, CI failed",
			pending: "waits for CI",
			passed: "no run names this commit yet",
			incomplete: "no completed CI gate",
		}[ciVerdict],
	);
	if (test262Run !== undefined || ciVerdict !== "failed") verdicts.push(test262.verdict);
	output.push(...test262.lines);

	// A run that a later push cancelled leaves coverage incomplete, but runs still
	// pending can fail, so they outrank it and keep `--wait` going.
	const verdict: Verdict = verdicts.includes("failed")
		? "failed"
		: verdicts.includes("pending")
			? "pending"
			: verdicts.includes("incomplete")
				? "incomplete"
				: "passed";
	return { verdict, lines: output, ciStarted: ciRun !== undefined };
}

function clock(): string {
	return new Date().toTimeString().slice(0, 5);
}

async function main(args: ReadonlyArray<string>): Promise<number> {
	const wait = args.includes("--wait");
	const commits = args.filter((argument) => argument !== "--wait");
	if (commits.length !== 1 || commits[0] === "--help" || commits[0] === "-h") {
		console.log(HELP);
		return commits.length === 1 ? 0 : 1;
	}
	const sha = execFileSync("git", ["rev-parse", "--verify", `${commits[0]}^{commit}`], {
		encoding: "utf8",
	}).trim();
	console.log(
		execFileSync("git", ["log", "-1", "--format=%h %s", sha], {
			encoding: "utf8",
		}).trim(),
	);

	const started = Date.now();
	for (;;) {
		let status: CommitStatus;
		try {
			status = commitStatus(sha);
		} catch (error) {
			// A waiting run outlives a network or API hiccup instead of ending the wait.
			if (!wait) throw error;
			console.log(
				`${clock()} gh failed, retrying: ${(error as Error).message.split("\n")[0]}`,
			);
			await sleep(WAIT_INTERVAL_MS);
			continue;
		}
		const noRuns = !status.ciStarted && Date.now() - started > NO_RUN_LIMIT_MS;
		if (!wait || status.verdict !== "pending" || noRuns) {
			console.log(status.lines.join("\n"));
			if (noRuns)
				console.log("No CI run after ten minutes: pass the commit a push ended on.");
			console.log(`Verdict: ${status.verdict}`);
			return { passed: 0, failed: 1, pending: 2, incomplete: 3 }[status.verdict];
		}
		console.log(`${clock()} pending`);
		await sleep(WAIT_INTERVAL_MS);
	}
}

process.exitCode = await main(process.argv.slice(2));
