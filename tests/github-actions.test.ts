import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

	it("admits standalone Linux remainder on the schedule and manual dispatch", () => {
		const workflow = parse(
			readFileSync(path.join(githubRoot, "workflows/native-remainder.yml"), "utf8"),
		) as {
			on: {
				schedule: Array<{ cron: string }>;
				workflow_dispatch: { inputs: { cold: { type: string; default: boolean } } };
			};
			jobs: Record<string, { with: { cold: string } }>;
		};
		expect(Object.keys(workflow.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
		expect(workflow.on.schedule).toHaveLength(1);
		expect(workflow.on.workflow_dispatch.inputs.cold).toMatchObject({
			type: "boolean",
			default: false,
		});
		for (const job of Object.values(workflow.jobs))
			expect(job.with.cold).toBe("${{ github.event_name == 'schedule' || inputs.cold }}");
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
			"linux-sanitizer-lanes",
			"linux-arm64-sanitizer-lanes",
			"linux-standards",
			"linux-arm64-standards",
		];
		for (const job of ["linux-check", "linux-quality"])
			expect(workflow.jobs[job]?.strategy?.matrix.arch, job).toEqual(["x64", "arm64"]);
		for (const job of checkLanes.slice(1))
			expect(workflow.jobs[job]?.strategy?.matrix.arch, job).toEqual([
				job.includes("arm64") ? "arm64" : "x64",
			]);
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
		expect(workflow.jobs["linux-lanes"]?.strategy?.["fail-fast"]).toBe(false);
	});

	it("reports missing Check lane reports with only Node.js installed", () => {
		const reports = mkdtempSync(path.join(tmpdir(), "mal-ci-bare-"));
		try {
			const hook = encodeURIComponent(`
				import assert from "node:assert/strict";
				import { registerHooks } from "node:module";
				registerHooks({
					resolve(specifier, context, next) {
						const resolution = next(specifier, context);
						assert(!resolution.url.includes("/node_modules/"), resolution.url);
						return resolution;
					},
				});
			`);
			const result = spawnSync(
				process.execPath,
				[`--import=data:text/javascript,${hook}`, "scripts/test-suite-ci.ts", reports],
				{ cwd: path.join(githubRoot, ".."), encoding: "utf8" },
			);
			expect(result.status, result.stderr).toBe(1);
			expect(result.stderr).toContain("missing execution-lane environment");
		} finally {
			rmSync(reports, { recursive: true, force: true });
		}
	});

	it("shares the Linux pack lane across push consumers of its architecture", () => {
		type Step = {
			id?: string;
			uses?: string;
			run?: string;
			with?: Record<string, string>;
		};
		type Job = {
			if?: string;
			uses?: string;
			needs?: string | Array<string>;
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
		const standalone = jobs("native-remainder.yml");
		const producer = "./.github/workflows/linux-fixture-packs.yml";
		const remainder = "./.github/workflows/linux-native-remainder.yml";
		const remainderNeeds = [];
		for (const [prefix, os] of [
			["linux", "ubuntu-26.04"],
			["linux-arm64", "ubuntu-26.04-arm"],
		] as const) {
			for (const lane of ["native", "sanitizer"]) {
				const normal = lane === "native";
				const base = `${prefix}-${lane}-base`;
				const prepare = prefix + (normal ? "-fixture-packs" : "-sanitizer-packs");
				const driverPacks = `${prefix}-driver-fixture-packs`;
				const selected = prefix + (normal ? "-lanes" : "-sanitizer-lanes");
				const complement = `${prefix}-${lane}-remainder`;
				const needs = [base, prepare, ...(normal ? [driverPacks] : [])];
				const variants = {
					os,
					lane,
					tier: "${{ github.event_name == 'push' && 'union' || 'check' }}",
					"pack-set": "variants",
				};
				expect(ci[prepare]).toMatchObject({
					uses: producer,
					with: variants,
				});
				expect(ci[base]).toMatchObject({
					uses: producer,
					with: { os, lane, "pack-set": "base" },
				});
				expect(new Set(ci[selected]?.needs)).toEqual(new Set(needs));
				expect(new Set(ci[complement]?.needs)).toEqual(new Set(needs));
				expect(ci[complement]).toMatchObject({
					if: "github.event_name == 'push'",
					uses: remainder,
					with: { os, lane },
				});
				remainderNeeds.push(complement);
				expect(standalone[prepare]).toMatchObject({
					uses: producer,
					with: { os, lane, tier: "full" },
				});
				expect(standalone[complement]).toMatchObject({
					uses: remainder,
					needs: prepare,
					with: { os, lane },
				});
				if (normal) {
					expect(ci[`${prefix}-standards`]?.needs).toBe(base);
					expect(new Set(ci[`${prefix}-driver`]?.needs)).toEqual(
						new Set([base, driverPacks]),
					);
					expect(ci[driverPacks]).toMatchObject({
						uses: producer,
						with: { ...variants, parts: "[1]", "part-count": "4" },
					});
					expect(ci[prepare]?.with).toMatchObject({
						parts: "[2,3,4]",
						"part-count": "4",
					});
				}
			}
		}
		expect(ci["linux-remainder-check"]?.needs).toEqual(
			expect.arrayContaining(remainderNeeds),
		);
		expect(ci.extended).toMatchObject({
			uses: "./.github/workflows/extended-ci.yml",
			needs: "linux-native-base",
			if: "github.event_name == 'push' && !cancelled()",
		});
		const extended = jobs("extended-ci.yml");
		expect(extended.coverage?.needs).toEqual(
			expect.arrayContaining(Object.keys(extended).filter((job) => job !== "coverage")),
		);

		const prepare = jobs(path.basename(producer)).prepare;
		const upload = prepare?.steps?.find(({ uses }) =>
			uses?.startsWith("actions/upload-artifact@"),
		);
		expect(upload?.with?.name).toBe("${{ steps.artifact.outputs.name }}");
		expect(upload?.with?.path).toBe("${{ runner.temp }}/maligator-fixture-export");
		expect(prepare?.steps?.find(({ id }) => id === "artifact")?.run).toContain(
			"$RUNNER_TEMP/maligator-fixture-export/$ARTIFACT",
		);
		const shard = jobs(path.basename(remainder)).remainder;
		expect(shard).toMatchObject({
			uses: "./.github/workflows/native-remainder-shard.yml",
			with: {
				"fixture-artifacts": "linux-fixture-packs-${{ inputs.os }}-${{ inputs.lane }}-*",
			},
		});
		const actionInput = (job: Job | undefined) =>
			job?.steps?.find(({ uses }) => uses === "./.github/actions/runtime-pack")?.with?.[
				"fixture-artifacts"
			];
		const executable = jobs("native-remainder-shard.yml").shard;
		expect(actionInput(executable)).toBe("${{ inputs.fixture-artifacts }}");
		expect(
			executable?.steps?.some(({ run }) =>
				run?.includes("npm run test:native:remainder -- "),
			),
		).toBe(true);
		expect(actionInput(ci["linux-lanes"])).toContain("linux-fixture-packs-{0}-{1}-{2}");
	});

	it("downloads fixture pack artifacts into one root with their archived directories", () => {
		type DownloadStep = {
			uses?: string;
			with?: {
				name?: string;
				pattern?: string;
				path?: string;
				"merge-multiple"?: boolean;
			};
		};
		let downloads = 0;
		for (const file of yamlFiles(githubRoot)) {
			const document = parse(readFileSync(file, "utf8")) as {
				runs?: { steps?: Array<DownloadStep> };
				jobs?: Record<string, { steps?: Array<DownloadStep> }>;
			};
			const steps = [
				...(document.runs?.steps ?? []),
				...Object.values(document.jobs ?? {}).flatMap(({ steps }) => steps ?? []),
			];
			for (const step of steps) {
				if (!step.uses?.startsWith("actions/download-artifact@") || !step.with) continue;
				const location = [step.with.name, step.with.pattern, step.with.path].join(" ");
				if (!/fixture-(?:artifacts|packs)/.test(location)) continue;
				downloads++;
				expect(step.with, path.relative(githubRoot, file)).toMatchObject({
					path: "${{ env.TMPDIR }}/maligator-fixture-packs",
					"merge-multiple": true,
				});
			}
		}
		expect(downloads).toBeGreaterThan(0);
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
