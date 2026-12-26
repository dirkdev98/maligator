import { readFileSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";
import type { LinuxPackTarget } from "../src/driver/pack.ts";
import {
	createNativeTestPackSelector,
	nativeTestPackKey,
} from "./native-test-pack-selection.ts";
import type { NativeTestPackVariant } from "./native-test-pack-selection.ts";
import { planNativeTestPackVariants } from "./native-test-pack.ts";
import {
	DRIVER_PACK,
	driverPackDeclarations,
	testStagePacks,
} from "./test-stage-packs.ts";
import {
	describeTestStage,
	selectTestSuiteCommands,
	testSuiteCatalog,
} from "./test-suite-plan.ts";
import type { Lane } from "./test-suite-plan.ts";
import { parseShard } from "./test-suite-shards.ts";
import type { ShardRequest } from "./test-suite-shards.ts";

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

function producerShards(
	provider: Job,
	pattern: string,
	lane: FixtureLane,
): Array<ShardRequest | undefined> {
	if (provider.with?.lane !== lane) return [];
	const stem = `linux-fixture-packs-${provider.with.os}-${lane}`;
	const set = provider.with["pack-set"] ?? "all";
	if (set === "base") return path.matchesGlob(`${stem}-base`, pattern) ? [undefined] : [];
	const fallback = set === "variants" ? (lane === "sanitizer" ? 5 : 4) : 2;
	const parts: Array<number> = provider.with.parts
		? (JSON.parse(provider.with.parts) as Array<number>)
		: Array.from({ length: fallback }, (_, index) => index + 1);
	const count = provider.with["part-count"] || parts.length;
	return parts
		.filter((part) => path.matchesGlob(`${stem}-${part}`, pattern))
		.map((part) => parseShard(`${part}/${count}`));
}

export async function ciPackCoverage() {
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
	const isolatedDriverBuilds = new Map<
		string,
		{ file: string; profile: NativeTestPackVariant; reason: string }
	>();

	function plan(
		selection: "check" | "smoke" | "remainder" | "slow-units" | "driver",
		lane?: Lane,
	): Array<Stage> {
		let stages = consumerPlans.get(selection);
		if (stages === undefined) {
			const { laneSmokeCommands, laneLaterCommands } = selectTestSuiteCommands(catalog, {
				tier: selection === "check" || selection === "smoke" ? selection : "full",
				lane:
					selection === "slow-units" || selection === "driver" ? selection : undefined,
				nativeRemainder: selection === "remainder",
			});
			stages = [...laneSmokeCommands, ...laneLaterCommands].map(describeTestStage);
			consumerPlans.set(selection, stages);
		}
		return lane === undefined ? stages : stages.filter((stage) => stage.lane === lane);
	}

	function produced(
		producer: Job,
		lane: FixtureLane,
		push: boolean,
		shard?: ShardRequest,
	) {
		const files = producer.with?.tier;
		const set = producer.with?.["pack-set"] ?? "all";
		if (set !== "base" && set !== "variants" && set !== "all")
			throw new Error(`Unknown fixture producer pack set ${set}`);
		const tier = files?.includes("github.event_name")
			? push
				? "union"
				: "check"
			: files;
		const key = JSON.stringify([tier, lane, set, shard]);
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
				shard,
				set,
				lane,
				selectFixturePacks.variants,
			);
			producerPlans.set(key, result);
		}
		return result;
	}

	async function verify(
		jobName: string,
		stages: Array<Stage>,
		providers: Array<Job>,
		pattern: string,
		lane: FixtureLane,
		push: boolean,
		hostTarget?: LinuxPackTarget,
	) {
		const supplied = new Set(
			(
				await Promise.all(
					providers.flatMap((provider) =>
						producerShards(provider, pattern, lane).map((shard) =>
							produced(provider, lane, push, shard),
						),
					),
				)
			)
				.flat()
				.map(nativeTestPackKey),
		);
		for (const stage of stages) {
			const required: Array<{ profile: NativeTestPackVariant; file?: string }> = [];
			if (stage.packs.kind === "fixed") required.push({ profile: stage.packs.profile });
			else if (stage.packs.kind === "driver") {
				if (!hostTarget) throw new Error(`No Linux target for ${jobName}`);
				required.push({ profile: stage.packs.base });
				for (const { file, variants, isolated } of await selectFixturePacks.driverFiles(
					stage.files,
					hostTarget,
				)) {
					const declaration = driverPackDeclarations[file];
					const profiles = new Map(
						[...variants, ...(declaration?.prepared ?? [])].map((profile) => [
							nativeTestPackKey(profile),
							profile,
						]),
					);
					for (const profile of profiles.values()) required.push({ file, profile });
					for (const build of [
						...isolated.map((profile) => ({
							profile,
							reason: "prepares the pack in a private store",
						})),
						...(declaration?.isolated ?? []),
					]) {
						const entry = { file, ...build };
						isolatedDriverBuilds.set(JSON.stringify(entry), entry);
					}
				}
			} else if (stage.packs.kind === "fixture") {
				const key = stage.files.join("\n");
				let variants = fixturePlans.get(key);
				if (variants === undefined) {
					variants = selectFixturePacks.variants(stage.files);
					fixturePlans.set(key, variants);
				}
				for (const profile of await variants) required.push({ profile });
			}
			for (const { file, profile } of required) {
				if (
					(stage.packs.kind === "fixture" && stage.packs.lane !== lane) ||
					!supplied.has(nativeTestPackKey(profile))
				)
					problems.push(
						`${jobName}, ${stage.name}${file ? ` (${file})` : ""} is missing ${stage.packs.kind === "fixture" ? stage.packs.lane : lane} ${JSON.stringify(profile)}`,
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
					await verify(label, plan("remainder", lane), producers, pattern, lane, true);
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
							stages.push(...plan("driver"));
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
						for (const push of [false, true])
							await verify(
								`${label} (${push ? "push" : "pull request"}, ${part ?? "driver"})`,
								stages,
								producers,
								pattern,
								lane,
								push,
								os.endsWith("-arm")
									? "aarch64-unknown-linux-gnu"
									: "x86_64-unknown-linux-gnu",
							);
					} else if (
						stages.some(
							(stage) =>
								(stage.packs.kind === "driver" && arch !== undefined) ||
								(producers.length > 0 &&
									(stage.packs.kind === "fixed" || stage.packs.kind === "fixture")),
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
	return { problems, isolatedDriverBuilds: [...isolatedDriverBuilds.values()] };
}
