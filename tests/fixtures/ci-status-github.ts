import { existsSync, writeFileSync } from "node:fs";
import { isMainModule } from "../../scripts/main-module.ts";

export interface FixtureRun {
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

export function githubResponse(
	endpoint: string,
	evidence: ReadonlyArray<FixtureRun>,
	descendants: ReadonlyArray<string>,
): string {
	const { pathname, searchParams } = new URL(endpoint, "https://example.invalid");
	let body;
	if (pathname.endsWith("/jobs")) {
		const id = Number(pathname.split("/").at(-2));
		const jobs = evidence.find((run) => run.id === id)?.jobs ?? [];
		body = { jobs, total_count: jobs.length };
	} else if (pathname.includes("/compare/")) {
		const tested = pathname.split("...").at(-1)!;
		body = { status: descendants.includes(tested) ? "ahead" : "behind" };
	} else if (pathname.endsWith("/runs")) {
		const workflow = pathname.match(/\/workflows\/([^/]+)\/runs$/)?.[1];
		const runs = evidence.filter(({ path, event, head_branch, head_sha, actor }) => {
			const fields: Record<string, string> = {
				event,
				branch: head_branch,
				head_sha,
				actor: actor.login,
			};
			return (
				(workflow === undefined || path === `.github/workflows/${workflow}`) &&
				Object.entries(fields).every(
					([key, value]) => !searchParams.has(key) || searchParams.get(key) === value,
				)
			);
		});
		const perPage = Number(searchParams.get("per_page") ?? 30);
		const offset = (Number(searchParams.get("page") ?? 1) - 1) * perPage;
		body = {
			workflow_runs: runs.slice(offset, offset + perPage),
			total_count: runs.length,
		};
	} else {
		throw new Error(`Unexpected endpoint ${pathname}`);
	}
	return `HTTP/2 200 OK\nContent-Type: application/json\n\n${JSON.stringify(body)}`;
}

if (isMainModule(import.meta.url)) {
	const endpoint = process.argv[3]!;
	const nextPoll = process.env.CI_STATUS_NEXT_POLL;
	const evidence = JSON.parse(
		(nextPoll !== undefined && existsSync(nextPoll)
			? process.env.CI_STATUS_NEXT_RUNS
			: process.env.CI_STATUS_RUNS)!,
	) as Array<FixtureRun>;
	if (
		nextPoll !== undefined &&
		new URL(endpoint, "https://example.invalid").pathname.endsWith("/actions/runs")
	)
		writeFileSync(nextPoll, "polled");
	process.stdout.write(`${githubResponse(endpoint, evidence, [])}\n`);
}
