import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";
import {
	createNativeTestPackSelector,
	nativeTestPackKey,
} from "./native-test-pack-selection.ts";
import type { NativeTestPackVariant } from "./native-test-pack-selection.ts";
import { planNativeTestPackVariants } from "./native-test-pack.ts";
import { DRIVER_PACK, testStagePacks } from "./test-stage-packs.ts";
import {
	describeTestStage,
	selectTestSuiteCommands,
	testSuiteCatalog,
} from "./test-suite-plan.ts";
import type { Lane } from "./test-suite-plan.ts";

type Stage = ReturnType<typeof describeTestStage>;

interface Step {
	id?: string;
	name: string;
	run?: string;
	uses?: string;
	with?: Record<string, string>;
}

interface LanePart {
	lane: "quality" | "native" | "sanitizer" | "standards";
}

interface Job {
	needs?: string | Array<string>;
	uses?: string;
	with?: Record<string, string>;
	steps?: Array<Step>;
	strategy?: {
		matrix?: { arch?: Array<string> | string; part?: Array<LanePart> | string };
	};
}

type Jobs = Record<string, Job>;
type FixtureLane = "native" | "sanitizer";
const root = path.resolve(import.meta.dirname, "..");
const workflowDirectory = path.join(root, ".github", "workflows");
const producerWorkflow = "./.github/workflows/linux-fixture-packs.yml";
const remainderWorkflow = "./.github/workflows/linux-native-remainder.yml";
const runtimeAction = "./.github/actions/runtime-pack";

function artifactPattern(template: string, values: Record<string, string>): string {
	function value(expression: string): string {
		const token = expression.trim();
		if (token in values) return values[token]!;
		const conditional = /^([\w.]+) == '([^']+)' && '([^']+)' \|\| '([^']+)'$/.exec(token);
		if (conditional && conditional[1]! in values)
			return values[conditional[1]!] === conditional[2]
				? conditional[3]!
				: conditional[4]!;
		throw new Error(`Unknown fixture artifact expression: ${token}`);
	}
	return template.replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expression: string) => {
		const format = /^format\('([^']+)',([\s\S]+)\)$/.exec(expression.trim());
		if (!format) return value(expression);
		const arguments_ = format[2]!.split(",").map(value);
		return format[1]!.replace(
			/\{(\d+)\}/g,
			(_, index: string) => arguments_[Number(index)]!,
		);
	});
}

function producerMatches(provider: Job, pattern: string, lane: FixtureLane): boolean {
	if (provider.with?.lane !== lane) return false;
	const stem = `linux-fixture-packs-${provider.with.os}-${lane}`;
	return (
		pattern === `${stem}-*` ||
		(pattern === `${stem}-base` && provider.with["pack-set"] === "base")
	);
}

export async function ciPackCoverageProblems(): Promise<Array<string>> {
	const workflows = new Map(
		readdirSync(workflowDirectory)
			.filter((file) => file.endsWith(".yml"))
			.map((file) => [
				file,
				(
					parse(readFileSync(path.join(workflowDirectory, file), "utf8")) as {
						jobs: Jobs;
					}
				).jobs,
			]),
	);
	const producerPlans = new Map<string, Promise<Array<NativeTestPackVariant>>>();
	const consumerPlans = new Map<string, Array<Stage>>();
	const fixturePlans = new Map<string, Promise<Array<NativeTestPackVariant>>>();
	const selectFixturePacks = createNativeTestPackSelector();
	const catalog = testSuiteCatalog({ policy: "complete" });
	const problems: Array<string> = [];

	function plan(
		selection: "check" | "smoke" | "remainder" | "slow-units",
		lane?: Lane,
	): Array<Stage> {
		let stages = consumerPlans.get(selection);
		if (stages === undefined) {
			const { laneSmokeCommands, laneLaterCommands } = selectTestSuiteCommands(catalog, {
				tier: selection === "check" || selection === "smoke" ? selection : "full",
				lane: selection === "slow-units" ? "slow-units" : undefined,
				nativeRemainder: selection === "remainder",
			});
			stages = [...laneSmokeCommands, ...laneLaterCommands].map(describeTestStage);
			consumerPlans.set(selection, stages);
		}
		return lane === undefined ? stages : stages.filter((stage) => stage.lane === lane);
	}

	function produced(producer: Job, lane: FixtureLane, push: boolean) {
		const files = producer.with?.tier;
		const set = producer.with?.["pack-set"] ?? "all";
		if (set !== "base" && set !== "variants" && set !== "all")
			throw new Error(`Unknown fixture producer pack set ${set}`);
		const tier = files?.includes("github.event_name")
			? push
				? "union"
				: "check"
			: files;
		const key = JSON.stringify([tier, lane, set]);
		let result = producerPlans.get(key);
		if (result === undefined) {
			const stages =
				set === "base"
					? []
					: [
							...(tier === "full" ? [] : plan("check", lane)),
							...(tier === "check" ? [] : plan("remainder", lane)),
						];
			result = planNativeTestPackVariants(
				stages.flatMap((stage) => stage.files),
				undefined,
				set,
				lane,
				selectFixturePacks,
			);
			producerPlans.set(key, result);
		}
		return result;
	}

	async function verify(
		jobName: string,
		stages: Array<Stage>,
		providers: Array<Job>,
		lane: FixtureLane,
		push: boolean,
	) {
		const supplied = new Set(
			(await Promise.all(providers.map((provider) => produced(provider, lane, push))))
				.flat()
				.map(nativeTestPackKey),
		);
		for (const stage of stages) {
			let required: Array<NativeTestPackVariant>;
			if (stage.packs.kind === "fixed") required = [stage.packs.profile];
			else if (stage.packs.kind === "fixture") {
				const key = stage.files.join("\n");
				let variants = fixturePlans.get(key);
				if (variants === undefined) {
					variants = selectFixturePacks(stage.files);
					fixturePlans.set(key, variants);
				}
				required = await variants;
			} else continue;
			for (const profile of required) {
				if (
					(stage.packs.kind === "fixture" && stage.packs.lane !== lane) ||
					!supplied.has(nativeTestPackKey(profile))
				)
					problems.push(
						`${jobName}, ${stage.name} is missing ${stage.packs.kind === "fixture" ? stage.packs.lane : lane} ${JSON.stringify(profile)}`,
					);
			}
		}
	}

	for (const [workflowName, jobs] of workflows) {
		for (const [id, job] of Object.entries(jobs)) {
			const matrix = job.strategy?.matrix;
			for (const arch of Array.isArray(matrix?.arch) ? matrix.arch : [undefined]) {
				const label = `${workflowName}/${id}${arch ? ` (${arch})` : ""}`;
				const os =
					job.with?.os ?? (arch === "arm64" ? "ubuntu-26.04-arm" : "ubuntu-26.04");
				const producers = (
					Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : []
				)
					.map((need) => jobs[need])
					.filter(
						(provider): provider is Job =>
							provider?.uses === producerWorkflow && provider.with?.os === os,
					);
				if (job.uses === remainderWorkflow) {
					const lane = job.with?.lane === "sanitizer" ? "sanitizer" : "native";
					const remainderInput = workflows.get("linux-native-remainder.yml")?.remainder
						?.with?.["fixture-artifacts"];
					const shardInput = workflows
						.get("native-remainder-shard.yml")
						?.shard?.steps?.find((step) => step.uses === runtimeAction)?.with?.[
						"fixture-artifacts"
					];
					const pattern = artifactPattern(
						(shardInput === "${{ inputs.fixture-artifacts }}"
							? remainderInput
							: shardInput) ?? "",
						{ "inputs.os": os, "inputs.lane": lane },
					);
					await verify(
						label,
						plan("remainder", lane),
						producers.filter((provider) => producerMatches(provider, pattern, lane)),
						lane,
						true,
					);
				}
				const steps = job.steps ?? [];
				const packAction = steps.find((step) => step.uses === runtimeAction);
				const download = packAction?.with?.["fixture-artifacts"];
				// Every shard of a lane imports the same inventory, so its full plan is their union.
				const parts = new Set(
					Array.isArray(matrix?.part) ? matrix.part.map(({ lane }) => lane) : [undefined],
				);
				for (const part of parts) {
					const lane = part === "sanitizer" ? "sanitizer" : "native";
					const stages: Array<Stage> = [];
					for (const step of steps) {
						if (step.uses === "./.github/actions/driver-tests") {
							if (
								!packAction?.id ||
								steps.indexOf(packAction) >= steps.indexOf(step) ||
								step.with?.["pack-json"] !==
									`\${{ steps.${packAction.id}.outputs.pack-json }}` ||
								(!download &&
									((packAction.with?.kind ?? "driver") !== "driver" ||
										(packAction.with?.sanitizer ?? "none") !== "none"))
							)
								problems.push(
									`${label}, ${step.name} is missing the installed ${JSON.stringify(DRIVER_PACK)} driver pack`,
								);
							stages.push({
								name: step.name,
								lane: "driver",
								files: [],
								packs: { kind: "fixed", profile: DRIVER_PACK },
							});
						}
						for (const match of (step.run ?? "").matchAll(
							/\bnpm run (test:[\w:-]+|corpus)\b|\bnode (scripts\/(?:test262|selfhost-[\w-]+)\.ts)\b/g,
						)) {
							const script = match[1] ?? match[2]!;
							if (script === "test:check")
								stages.push(...plan("check", part ?? "quality"));
							else if (script === "test:smoke") stages.push(...plan("smoke"));
							else if (script === "test:full") stages.push(...plan("slow-units"));
							else if (script !== "test:native:remainder")
								stages.push({
									name: step.name,
									lane: part ?? lane,
									files: step.run?.match(/tests\/[\w/.-]+\.test\.ts/g) ?? [],
									packs: testStagePacks(script),
								});
						}
					}
					if (download && download !== "${{ inputs.fixture-artifacts }}") {
						const pattern = artifactPattern(download, {
							"matrix.arch": arch ?? "x64",
							"matrix.part.lane": part ?? "driver",
						});
						const providers = producers.filter((provider) =>
							producerMatches(provider, pattern, lane),
						);
						for (const push of [false, true])
							await verify(
								`${label} (${push ? "push" : "pull request"}, ${part ?? "driver"})`,
								stages,
								providers,
								lane,
								push,
							);
					} else if (
						producers.length > 0 &&
						stages.some(
							(stage) => stage.packs.kind === "fixed" || stage.packs.kind === "fixture",
						)
					) {
						problems.push(
							`${label} has fixture pack producers but no fixture pack download`,
						);
					} else if (
						packAction?.with?.kind === "test262" &&
						!stages.some(
							(stage) => stage.packs.kind === "stage" && stage.packs.profile?.test262,
						)
					) {
						problems.push(`${label} prepares a Test262 pack without a Test262 stage`);
					}
				}
			}
		}
	}
	return problems;
}
