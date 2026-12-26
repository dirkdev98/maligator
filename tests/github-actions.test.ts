import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { SITE_INPUTS } from "../scripts/site-deployment.ts";

const githubRoot = path.resolve(import.meta.dirname, "../.github");

function yamlFiles(directory: string): Array<string> {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const file = path.join(directory, entry.name);
		if (entry.isDirectory()) return yamlFiles(file);
		return /\.ya?ml$/.test(entry.name) ? [file] : [];
	});
}

function usedActions(value: unknown): Array<string> {
	if (Array.isArray(value)) return value.flatMap(usedActions);
	if (value === null || typeof value !== "object") return [];
	return Object.entries(value).flatMap(([key, child]) => [
		...(key === "uses" && typeof child === "string" ? [child] : []),
		...usedActions(child),
	]);
}

describe("GitHub Actions", () => {
	it("restricts hosted runner admission retries to trusted main workflows", () => {
		const workflow = parse(
			readFileSync(path.join(githubRoot, "workflows/retry-runner-admission.yml"), "utf8"),
		) as {
			on: Record<string, unknown>;
			permissions: Record<string, string>;
			jobs: Record<
				string,
				{
					if: string;
					permissions: Record<string, string>;
					steps: Array<{
						uses?: string;
						with?: Record<string, string | boolean>;
						run?: string;
					}>;
				}
			>;
		};
		expect(workflow.on).toEqual({
			workflow_run: {
				workflows: ["CI", "Darwin remainder", "Primordial catalog"],
				types: ["completed"],
				branches: ["main"],
			},
		});
		expect(workflow.permissions).toEqual({ contents: "read" });
		expect(Object.keys(workflow.jobs)).toEqual(["retry"]);
		const job = workflow.jobs.retry!;
		expect(job.permissions).toEqual({
			actions: "write",
			contents: "read",
			checks: "read",
		});
		expect(job.if).toContain(
			"workflow_run.head_repository.full_name == github.repository",
		);
		expect(job.if).toContain("workflow_run.conclusion == 'failure'");
		expect(job.if).toContain("workflow_run.run_attempt == 1");
		expect(
			job.steps.find(({ uses }) => uses?.startsWith("actions/checkout@"))?.with,
		).toEqual({ ref: "${{ github.sha }}", "persist-credentials": false });
		expect(
			job.steps.some(
				({ run }) => run === 'node scripts/retry-runner-admission.ts "$RUN_ID" --apply',
			),
		).toBe(true);
	});

	it("partitions the Linux remainder on pushes and cold scheduled runs", () => {
		type Shard = {
			lane: string;
			shard: number;
			shards: number;
		};
		const workflow = parse(
			readFileSync(path.join(githubRoot, "workflows/native-remainder.yml"), "utf8"),
		) as {
			on: {
				push: { branches: Array<string> };
				schedule: Array<{ cron: string }>;
				workflow_dispatch: unknown;
			};
			permissions: Record<string, string>;
			jobs: Record<
				string,
				{
					uses: string;
					with: { os: string; cold: string };
					strategy: { matrix: { part: Array<Shard> } };
				}
			>;
		};
		const reusable = parse(
			readFileSync(path.join(githubRoot, "workflows/native-remainder-shard.yml"), "utf8"),
		) as { jobs: { shard: { steps: Array<{ run?: string }> } } };
		expect(workflow.on).toHaveProperty("push.branches", expect.arrayContaining(["main"]));
		expect(workflow).toHaveProperty(
			"concurrency.group",
			expect.stringMatching(/\bgithub\.event_name\b/),
		);
		expect(workflow.on.schedule).toHaveLength(1);
		expect(workflow.on).toHaveProperty("workflow_dispatch");
		expect(workflow.permissions).toEqual({ contents: "read" });

		const dimensions = new Map<string, Array<number>>();
		for (const job of Object.values(workflow.jobs).filter(({ uses }) =>
			uses.endsWith("/native-remainder-shard.yml"),
		)) {
			expect(job.with.cold).toBe("${{ github.event_name == 'schedule' }}");
			for (const { lane, shard, shards: count } of job.strategy.matrix.part) {
				const key = `${job.with.os}/${lane}/${count}`;
				dimensions.set(key, [...(dimensions.get(key) ?? []), shard]);
			}
		}
		expect(
			[...dimensions.keys()].map((key) => key.split("/").slice(0, 2).join("/")).sort(),
		).toEqual([
			"ubuntu-26.04-arm/native",
			"ubuntu-26.04-arm/sanitizer",
			"ubuntu-26.04/native",
			"ubuntu-26.04/sanitizer",
		]);
		for (const [key, shards] of dimensions) {
			const count = Number(key.split("/")[2]);
			expect(shards.sort(), key).toEqual(
				Array.from({ length: count }, (_, index) => index + 1),
			);
		}
		const steps = reusable.jobs.shard.steps;
		expect(
			steps.some((step) => step.run?.includes("npm run test:native:remainder -- ")),
		).toBe(true);
		expect(steps.some((step) => /test262|test:full/.test(step.run ?? ""))).toBe(false);
	});

	it("admits the Darwin remainder only through hourly scheduling or a named dispatch", () => {
		const scheduler = parse(
			readFileSync(
				path.join(githubRoot, "workflows/darwin-remainder-schedule.yml"),
				"utf8",
			),
		) as { on: { schedule: Array<{ cron: string }> } };
		const worker = parse(
			readFileSync(path.join(githubRoot, "workflows/darwin-remainder.yml"), "utf8"),
		) as {
			on: { workflow_dispatch: { inputs: { revision: { required: boolean } } } };
			concurrency: { group: string; "cancel-in-progress": boolean };
			jobs: {
				remainder: {
					uses: string;
					strategy: { matrix: { shard: Array<number> } };
					with: { lane: string; shards: number };
				};
			};
		};
		expect(Object.keys(scheduler.on)).toEqual(["schedule"]);
		expect(scheduler.on.schedule).toHaveLength(1);
		expect(scheduler.on.schedule[0]?.cron).toMatch(/^\d+ \* \* \* \*$/);
		expect(Object.keys(worker.on)).toEqual(["workflow_dispatch"]);
		expect(worker.on.workflow_dispatch.inputs.revision.required).toBe(true);
		expect(worker.concurrency.group).not.toContain("github.ref");
		expect(worker.concurrency["cancel-in-progress"]).toBe(false);
		const remainder = worker.jobs.remainder;
		expect(remainder.uses).toBe("./.github/workflows/native-remainder-shard.yml");
		expect(remainder.with.lane).toBe("remainder");
		expect(remainder.strategy.matrix.shard).toEqual(
			Array.from({ length: remainder.with.shards }, (_, index) => index + 1),
		);
	});

	it("admits smoke and the complete Darwin driver matrix in one hosted wave", () => {
		const { jobs } = parse(
			readFileSync(path.join(githubRoot, "workflows/ci.yml"), "utf8"),
		) as {
			jobs: Record<
				string,
				{
					"runs-on"?: string;
					strategy?: { matrix: { shard?: Array<number> } };
					steps: Array<{ uses?: string; with?: Record<string, string> }>;
				}
			>;
		};
		const driver = jobs["macos-arm-driver"]!;
		const smoke = jobs["macos-arm-smoke"]!;
		const shards = driver.strategy?.matrix.shard ?? [];
		const selection = driver.steps.find(
			(step) => step.uses === "./.github/actions/driver-tests",
		);
		const count = Number(selection?.with?.shard?.split("/").at(-1));
		expect(shards.length).toBeGreaterThan(1);
		expect(shards).toEqual(Array.from({ length: count }, (_, index) => index + 1));
		expect(smoke.strategy?.matrix).toBeUndefined();
		const darwinSlots = Object.values(jobs)
			.filter((job) => job["runs-on"]?.includes("macos-"))
			.reduce((slots, job) => slots + (job.strategy?.matrix.shard?.length ?? 1), 0);
		expect(darwinSlots).toBe(1 + shards.length);
		expect(darwinSlots).toBeLessThan(5);
		expect(driver["runs-on"]).toBe(smoke["runs-on"]);
	});

	it("requires every lane of an architecture for its Linux check", () => {
		const workflow = parse(
			readFileSync(path.join(githubRoot, "workflows/ci.yml"), "utf8"),
		) as {
			jobs: Record<
				string,
				{
					name: string;
					needs?: string | Array<string>;
					if?: string;
					strategy?: { "fail-fast": boolean; matrix: { arch: Array<string> } };
					steps: Array<{ run?: string; env?: Record<string, string> }>;
				}
			>;
		};
		const aggregate = workflow.jobs["linux-check"]!;
		const checkLanes = [
			"linux-quality",
			"linux-lanes",
			"linux-arm64-lanes",
			"linux-standards",
		];
		for (const job of ["linux-check", "linux-quality", "linux-standards"])
			expect(workflow.jobs[job]?.strategy?.matrix.arch, job).toEqual(["x64", "arm64"]);
		expect(workflow.jobs["linux-lanes"]?.strategy?.matrix.arch).toEqual(["x64"]);
		expect(workflow.jobs["linux-arm64-lanes"]?.strategy?.matrix.arch).toEqual(["arm64"]);
		expect(aggregate.needs).toEqual(expect.arrayContaining(checkLanes));
		expect(aggregate.if).toBe("!cancelled()");
		const verdict = aggregate.steps.find(({ env }) => env?.QUALITY_RESULT !== undefined);
		for (const lane of checkLanes) {
			const binding = Object.entries(verdict?.env ?? {}).find(
				([, value]) => value === `\${{ needs.${lane}.result }}`,
			);
			expect(binding, lane).toBeDefined();
			expect(verdict?.run).toContain(`"$${binding![0]}" = success`);
		}
		expect(
			aggregate.steps.some(
				(step) => step.run === "node scripts/test-suite-ci.ts .cache/ci-lane-reports",
			),
		).toBe(true);
		expect(workflow.jobs["linux-standards"]?.needs).toBeUndefined();
		expect(workflow.jobs["linux-lanes"]?.strategy?.["fail-fast"]).toBe(false);
	});

	it("makes Linux shards consume the fixture packs prepared by their own workflow", () => {
		type Step = { uses?: string; with?: Record<string, string> };
		type Job = {
			uses?: string;
			needs?: string;
			steps?: Array<Step>;
			with?: Step["with"];
		};
		const jobs = (file: string) =>
			(
				parse(readFileSync(path.join(githubRoot, "workflows", file), "utf8")) as {
					jobs: Record<string, Job>;
				}
			).jobs;
		const ci = jobs("ci.yml");
		const remainder = jobs("native-remainder.yml");
		const producer = "./.github/workflows/linux-fixture-packs.yml";
		for (const [workflow, consumer, tier, os] of [
			[ci, "linux-lanes", "check", "ubuntu-26.04"],
			[ci, "linux-arm64-lanes", "check", "ubuntu-26.04-arm"],
			[remainder, "native-remainder", "full", "ubuntu-26.04"],
			[remainder, "native-arm64-remainder", "full", "ubuntu-26.04-arm"],
		] as const) {
			const prerequisite = workflow[consumer]?.needs;
			expect(prerequisite).toBeDefined();
			expect(workflow[prerequisite!]).toMatchObject({
				uses: producer,
				with: { tier, os },
			});
			if (tier === "full")
				expect(workflow[consumer]?.with?.["fixture-artifacts"]).toBe(
					`linux-fixture-packs-${os}-\${{ matrix.part.lane }}-*`,
				);
		}
		const prepare = jobs(path.basename(producer)).prepare;
		const upload = prepare?.steps?.find(({ uses }) =>
			uses?.startsWith("actions/upload-artifact@"),
		);
		expect(upload?.with?.name).toBe(
			"linux-fixture-packs-${{ inputs.os }}-${{ matrix.lane }}-${{ matrix.part }}",
		);
		expect(upload?.with?.path?.trim().split("\n")).toEqual([
			"${{ runner.temp }}/maligator-pack-export/packs",
			"${{ runner.temp }}/maligator-pack-export/pack-identities",
		]);
		const runtimePackAction = "./.github/actions/runtime-pack";
		const shard = jobs("native-remainder-shard.yml").shard;
		const actionInput = (job: Job | undefined) =>
			job?.steps?.find(({ uses }) => uses === runtimePackAction)?.with?.[
				"fixture-artifacts"
			];
		expect(actionInput(shard)).toBe("${{ inputs.fixture-artifacts }}");
		expect(actionInput(ci["linux-lanes"])).toContain("linux-fixture-packs-{0}-{1}-*");
	});

	it("does not use runner-local contexts in job-level environment expressions", () => {
		const violations: Array<string> = [];
		for (const file of yamlFiles(path.join(githubRoot, "workflows"))) {
			const workflow = parse(readFileSync(file, "utf8")) as {
				jobs?: Record<string, { env?: Record<string, unknown> }>;
			};
			for (const [job, configuration] of Object.entries(workflow.jobs ?? {})) {
				for (const [name, value] of Object.entries(configuration.env ?? {})) {
					if (
						typeof value === "string" &&
						/\$\{\{[^}]*\b(?:runner|steps|job|jobs|env)\./.test(value)
					)
						violations.push(
							`${path.relative(githubRoot, file)}: jobs.${job}.env.${name}`,
						);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("matches the Actions cache versions of native archives across readers and writers", () => {
		type CacheStep = { uses?: string; with?: { path?: string } };
		const steps = (action: string): Array<CacheStep> =>
			(
				parse(
					readFileSync(path.join(githubRoot, "actions", action, "action.yml"), "utf8"),
				) as {
					runs: { steps: Array<CacheStep> };
				}
			).runs.steps;
		const pathsFor = (action: string, mode: "restore" | "save") =>
			steps(action)
				.filter((step) => step.uses?.startsWith(`actions/cache/${mode}@`))
				.map((step) => step.with?.path)
				.sort();
		const published = pathsFor("save-native-cache", "save");
		expect(published.length).toBeGreaterThan(0);
		for (const platform of ["setup-linux", "setup-macos"]) {
			expect(pathsFor(platform, "restore"), platform).toEqual(published);
		}
	});

	it("keeps every external action dependency immutable", () => {
		const violations: Array<string> = [];
		for (const file of yamlFiles(githubRoot)) {
			const document = parse(readFileSync(file, "utf8")) as unknown;
			for (const action of usedActions(document)) {
				if (!action.startsWith("./") && !/^[^@]+@[0-9a-f]{40}$/.test(action)) {
					violations.push(`${path.relative(githubRoot, file)}: ${action}`);
				}
			}
		}
		expect(violations).toEqual([]);
	});

	it("does not execute pull request code in a privileged target workflow", () => {
		for (const file of yamlFiles(path.join(githubRoot, "workflows"))) {
			const workflow = parse(readFileSync(file, "utf8")) as Record<string, unknown>;
			expect(workflow.on).not.toHaveProperty("pull_request_target");
		}
	});

	it("starts a website deployment for every input its fingerprint covers", () => {
		const { on } = parse(
			readFileSync(path.join(githubRoot, "workflows/website-build.yml"), "utf8"),
		) as { on: { push: { paths: Array<string> } } };
		expect(on.push.paths.map((input) => input.replace(/\/\*\*$/, "")).sort()).toEqual(
			SITE_INPUTS.toSorted(),
		);
	});
});
