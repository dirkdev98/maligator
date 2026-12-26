import { execFileSync } from "node:child_process";
import { isMainModule } from "./main-module.ts";

const ADMISSION_FAILURE =
	"The job was not acquired by Runner of type hosted even after multiple attempts";
const workflowEvents = new Map([
	[".github/workflows/ci.yml", ["push", "workflow_dispatch"]],
	[".github/workflows/darwin-remainder.yml", ["workflow_dispatch"]],
	[".github/workflows/primordial-catalog.yml", ["push", "workflow_dispatch"]],
]);

interface WorkflowRun {
	readonly id: number;
	readonly status: string;
	readonly conclusion: string | null;
	readonly run_attempt: number;
	readonly path: string;
	readonly event: string;
	readonly head_branch: string;
	readonly head_repository: { readonly full_name: string } | null;
}

interface WorkflowJob {
	readonly id: number;
	readonly runner_id: number | null;
	readonly status: string;
	readonly conclusion: string | null;
}

interface CheckAnnotation {
	readonly annotation_level: string;
	readonly message: string;
}

function trustedFirstFailure(run: WorkflowRun, repository: string): boolean {
	const workflowPath = run.path.split("@", 1)[0] ?? "";
	return (
		run.status === "completed" &&
		run.conclusion === "failure" &&
		run.run_attempt === 1 &&
		run.head_branch === "main" &&
		run.head_repository?.full_name === repository &&
		workflowEvents.get(workflowPath)?.includes(run.event) === true
	);
}

export function admissionRetryJobs(
	run: WorkflowRun,
	repository: string,
	readJobs: (runId: number) => ReadonlyArray<WorkflowJob>,
	readAnnotations: (jobId: number) => ReadonlyArray<CheckAnnotation>,
): Array<number> {
	if (!trustedFirstFailure(run, repository)) return [];
	const retry: Array<number> = [];
	for (const job of readJobs(run.id)) {
		if (job.status !== "completed") return [];
		if (job.conclusion === "success" || job.conclusion === "skipped") continue;
		// GitHub records admission denials as cancelled jobs before any runner is assigned.
		if (
			(job.conclusion !== "cancelled" && job.conclusion !== "failure") ||
			(job.runner_id !== 0 && job.runner_id !== null)
		)
			return [];
		const failures = readAnnotations(job.id).filter(
			({ annotation_level }) => annotation_level === "failure",
		);
		if (
			failures.length === 0 ||
			failures.some(({ message }) => message !== ADMISSION_FAILURE)
		)
			return [];
		retry.push(job.id);
	}
	return retry;
}

function ghJson<T>(endpoint: string, paginate = false): T {
	return JSON.parse(
		execFileSync(
			"gh",
			["api", endpoint, ...(paginate ? ["--paginate", "--slurp"] : [])],
			{
				encoding: "utf8",
				maxBuffer: 16 * 1024 * 1024,
			},
		),
	) as T;
}

function main(): void {
	const [runIdText, mode, ...extra] = process.argv.slice(2);
	const runId = Number(runIdText);
	if (
		!Number.isSafeInteger(runId) ||
		runId <= 0 ||
		extra.length > 0 ||
		(mode !== undefined && mode !== "--apply")
	)
		throw new Error("Usage: node scripts/retry-runner-admission.ts RUN_ID [--apply]");
	const repository = process.env.GITHUB_REPOSITORY ?? "dirkdev98/maligator";
	if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("Invalid repository name");
	const base = `repos/${repository}`;
	const endpoint = `${base}/actions/runs/${runId}`;
	const run = ghJson<WorkflowRun>(endpoint);
	if (run.id !== runId) throw new Error("GitHub returned a different run id");
	const jobs = admissionRetryJobs(
		run,
		repository,
		(id) =>
			ghJson<Array<{ jobs: Array<WorkflowJob> }>>(
				`${base}/actions/runs/${id}/attempts/1/jobs?per_page=100`,
				true,
			).flatMap(({ jobs: page }) => page),
		(id) =>
			ghJson<Array<Array<CheckAnnotation>>>(
				`${base}/check-runs/${id}/annotations?per_page=100`,
				true,
			).flat(),
	);
	if (jobs.length === 0) {
		console.log(`Run ${runId} has no eligible admission retry.`);
		return;
	}
	if (mode !== "--apply") {
		console.log(
			`Dry run would retry admission-denied jobs ${jobs.join(", ")} in run ${runId}.`,
		);
		return;
	}
	if (process.env.GITHUB_EVENT_NAME !== "workflow_run")
		throw new Error("An admission retry requires the trusted workflow_run event");
	// A manual retry may already have started while we read the first attempt's checks.
	if (!trustedFirstFailure(ghJson<WorkflowRun>(endpoint), repository)) return;
	execFileSync("gh", ["api", "--method", "POST", `${endpoint}/rerun-failed-jobs`], {
		stdio: "inherit",
	});
	console.log(`Retried admission-denied jobs ${jobs.join(", ")} in run ${runId}.`);
}

if (isMainModule(import.meta.url)) main();
