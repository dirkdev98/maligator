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
	it("runs every native remainder shard on pushes and independent scheduled runs", () => {
		type Shard = {
			os: string;
			lane: string;
			shard: number;
			shards: number;
			weights?: string;
		};
		type ShardJob = { if: string; uses: string; needs?: string; with: Shard };
		const shardWorkflowPath = ".github/workflows/native-remainder-shard.yml";
		const workflow = parse(
			readFileSync(path.join(githubRoot, "workflows/native-remainder.yml"), "utf8"),
		) as {
			on: { schedule: Array<{ cron: string }>; workflow_dispatch: unknown };
			permissions: Record<string, string>;
			jobs: {
				"native-remainder": {
					uses: string;
					strategy: {
						matrix: {
							include: Array<Shard>;
						};
					};
				};
				"macos-sanitizer-remainder": ShardJob;
				"macos-smoke-slot": { if: string; "runs-on": string };
			};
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
		const job = workflow.jobs["native-remainder"];
		const sanitizer = workflow.jobs["macos-sanitizer-remainder"];
		for (const caller of [job, sanitizer])
			expect(caller.uses).toBe(`./${shardWorkflowPath}`);
		expect(sanitizer.needs).toBe("macos-smoke-slot");
		expect(sanitizer.if).toBe("!cancelled()");
		const slot = workflow.jobs["macos-smoke-slot"];
		expect(slot.if).toBe("github.event_name == 'push'");
		expect(slot["runs-on"]).toMatch(/^ubuntu-/);
		const dimensions = new Map<string, Array<number>>();
		const initial = job.strategy.matrix.include;
		expect(initial.filter(({ os }) => os === "macos-15").length + 1).toBeLessThanOrEqual(
			5,
		);
		for (const { os, lane, shard, shards, weights } of [...initial, sanitizer.with]) {
			const key = `${os}/${lane}/${shards}/${weights ?? ""}`;
			dimensions.set(key, [...(dimensions.get(key) ?? []), shard]);
		}
		expect(
			[...dimensions.keys()].map((key) => key.split("/").slice(0, 2).join("/")).sort(),
		).toEqual([
			"macos-15/native",
			"macos-15/sanitizer",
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
		for (const job of ["linux-quality", "linux-lanes", "linux-check"])
			expect(workflow.jobs[job]?.strategy?.matrix.arch, job).toEqual(["x64", "arm64"]);
		expect(aggregate.needs).toEqual(["linux-quality", "linux-lanes"]);
		expect(aggregate.if).toBe("!cancelled()");
		expect(aggregate.steps[0]?.env?.QUALITY_RESULT).toBe(
			"${{ needs.linux-quality.result }}",
		);
		expect(aggregate.steps[0]?.env?.LANE_RESULT).toBe("${{ needs.linux-lanes.result }}");
		expect(aggregate.steps[0]?.run).toBe(
			'test "$QUALITY_RESULT" = success && test "$LANE_RESULT" = success',
		);
		expect(
			aggregate.steps.some(
				(step) => step.run === "node scripts/test-suite-ci.ts .cache/ci-lane-reports",
			),
		).toBe(true);
		expect(workflow.jobs["linux-lanes"]?.needs).toBe("linux-quality");
		expect(workflow.jobs["linux-lanes"]?.strategy?.["fail-fast"]).toBe(false);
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
