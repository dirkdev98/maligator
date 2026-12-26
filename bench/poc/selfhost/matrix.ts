import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { median, percentile } from "../scaling/harness.ts";

export function treeIdentity(
	directory: string,
	revision?: string,
	typescriptOnly = false,
) {
	const root = realpathSync(directory);
	const marker = path.join(root, ".maligator-revision");
	if (revision === undefined && existsSync(marker))
		revision = readFileSync(marker, "utf8").trim();
	if (revision === undefined && existsSync(path.join(root, ".git")))
		revision = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
			encoding: "utf8",
		}).trim();

	const files: Array<string> = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(file);
			else if (entry.isFile() && (!typescriptOnly || /\.[cm]?tsx?$/.test(entry.name)))
				files.push(file);
		}
	};
	walk(path.join(root, "src"));
	if (!typescriptOnly) {
		for (const name of ["package.json", "package-lock.json"])
			files.push(path.join(root, name));
	}
	const hash = createHash("sha256");
	for (const file of files.sort()) {
		hash.update(JSON.stringify([path.relative(root, file), shaFile(file)]));
	}
	return {
		directory: root,
		revision: revision ?? "unknown",
		files: files.length,
		sha256: hash.digest("hex"),
	};
}

export function shaFile(file: string) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function generationSource(directory: string) {
	const list: Array<string> = [];
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
			a.name < b.name ? -1 : a.name === b.name ? 0 : 1,
		)) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(file);
			else list.push(file);
		}
	};
	walk(path.join(directory, "src"));
	list.push(path.join(directory, "package.json"));
	const hash = createHash("sha256");
	for (const file of list)
		hash.update(`${path.relative(directory, file)}\0${shaFile(file)}\n`);
	return { files: list.length, sha256: hash.digest("hex") };
}

export const GENERATION_ARMS = ["one-participant", "native-helpers"] as const;
export const GENERATIONS = ["A", "B", "C"] as const;
export const CHAIN_VERDICTS = [
	"allBuilt",
	"producersArePreviousOutputs",
	"executablesIdentical",
	"recordsIdentical",
	"callTargetsResolved",
	"nativeStagesReachNoNodeOrCompiler",
	"nativeStagesRunOnlyTheLinker",
	"declaredInputsIdentical",
	"traceModulesIdentical",
] as const;
export const DRIVER_VERDICTS = [
	"linkedObjectsAttributed",
	"nativeHelpersSuppliedGeneratedObjects",
] as const;

interface ChainBehaviour {
	readonly help: { readonly identical: boolean };
	readonly invalidInput: {
		readonly rejectedByEveryProducer: boolean;
		readonly diagnosticsIdentical: boolean;
	};
	readonly application: {
		readonly executablesIdentical: boolean;
		readonly everyBuildMatchesNode: boolean;
	};
}

export function generationBehaviourChecks(observed: ChainBehaviour) {
	return {
		helpIdentical: observed.help.identical,
		invalidInputRejected: observed.invalidInput.rejectedByEveryProducer,
		diagnosticsIdentical: observed.invalidInput.diagnosticsIdentical,
		applicationExecutablesIdentical: observed.application.executablesIdentical,
		applicationMatchesNode: observed.application.everyBuildMatchesNode,
	};
}

interface ChainFile {
	readonly data: {
		readonly pack: { readonly sha256: string };
		readonly source: { readonly sha256: string };
		readonly controls: Readonly<
			Record<string, { readonly status: number | null; readonly stderr: string }>
		>;
		readonly entries: ReadonlyArray<{
			readonly entry: string;
			readonly configurationsAgree: boolean;
			readonly behaviour: ChainBehaviour;
			readonly chains: ReadonlyArray<{
				readonly configuration: { readonly name: string };
				readonly stages: ReadonlyArray<{
					readonly generation: string;
					readonly status: number | null;
					readonly executable?: { readonly sha256: string };
				}>;
				readonly verdicts: Readonly<Record<string, boolean>>;
			}>;
		}>;
	};
}

export function generationIdentity(file?: string, explicit?: string) {
	let generation:
		| {
				file: string;
				fileSha256: string;
				packSha256: string;
				sourceSha256: string;
				sha256: string;
		  }
		| undefined;
	if (file !== undefined) {
		const bytes = readFileSync(file);
		const chain = JSON.parse(bytes.toString()) as ChainFile;
		const driver = chain.data.entries.find(({ entry }) => entry === "driver");
		const helpers = driver?.chains.find(
			({ configuration }) => configuration.name === "native-helpers",
		);
		const last = helpers?.stages.at(-1);
		const sha256 = last?.executable?.sha256;
		const excluded = ["node", "nodeThroughPath", "clang"].every((key) => {
			const control = chain.data.controls[key];
			return control?.status === 71 && control.stderr.includes("Operation not permitted");
		});
		assert(
			driver?.configurationsAgree === true &&
				helpers &&
				last?.status === 0 &&
				typeof sha256 === "string" &&
				/^[a-f0-9]{64}$/.test(sha256) &&
				driver.chains.length === GENERATION_ARMS.length &&
				GENERATION_ARMS.every((name) =>
					driver.chains.some(
						({ configuration, stages, verdicts }) =>
							configuration.name === name &&
							stages.length === GENERATIONS.length &&
							GENERATIONS.every(
								(generation, index) =>
									stages[index]?.generation === generation &&
									stages[index]?.status === 0 &&
									stages[index]?.executable?.sha256 === sha256,
							) &&
							[...CHAIN_VERDICTS, ...DRIVER_VERDICTS].every(
								(key) => verdicts?.[key] === true,
							),
					),
				) &&
				Object.values(generationBehaviourChecks(driver.behaviour)).every(
					(passed) => passed === true,
				) &&
				excluded,
			"Generation file lacks a verified driver C from the native-helpers chain",
		);
		generation = {
			file: path.resolve(file),
			fileSha256: createHash("sha256").update(bytes).digest("hex"),
			packSha256: chain.data.pack.sha256,
			sourceSha256: chain.data.source.sha256,
			sha256,
		};
	}
	const expected = explicit?.toLowerCase() ?? generation?.sha256;
	assert(
		expected === undefined || /^[a-f0-9]{64}$/.test(expected),
		"Expected a SHA-256 digest",
	);
	assert(
		generation === undefined || generation.sha256 === expected,
		"Explicit digest differs from generation C",
	);
	return { expected, generation };
}

// Resample whole pairs to preserve the within-pair comparison.
export function interval(ratios: ReadonlyArray<number>) {
	if (!ratios.length || !ratios.every((value) => Number.isFinite(value) && value > 0))
		return null;
	let state = 0x45a143c1;
	const boot = Array.from({ length: 10_000 }, () =>
		median(
			ratios.map(() => {
				state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
				return ratios[Math.floor((state / 2 ** 32) * ratios.length)]!;
			}),
		),
	);
	return {
		pairs: ratios.length,
		median: median(ratios),
		low: percentile(boot, 0.025),
		high: percentile(boot, 0.975),
	};
}

export function ratioSummary(
	numerator: ReadonlyArray<number>,
	denominator: ReadonlyArray<number>,
	noise: ReadonlyArray<ReturnType<typeof interval>> = [],
) {
	assert.equal(numerator.length, denominator.length);
	const ratio = interval(numerator.map((value, i) => value / denominator[i]!));
	const noiseLimit =
		noise.length && noise.every((value) => value !== null)
			? Math.max(1, ...noise.flatMap((value) => [value.high, 1 / value.low]))
			: Infinity;
	return {
		ratio,
		slower: ratio !== null && ratio.low > 1,
		outsideNoise: ratio !== null && ratio.low > noiseLimit,
	};
}

/** Seconds of one cold build and of one watched edit. */
const workloadSeconds: Record<string, { cold: number; watch: number }> = {
	startup: { cold: 0.3, watch: 0.15 },
	wide: { cold: 0.4, watch: 0.15 },
	compiler: { cold: 6, watch: 0.65 },
	large: { cold: 14, watch: 1 },
	express: { cold: 1.2, watch: 0.3 },
	prettier: { cold: 7, watch: 0.6 },
	markdown: { cold: 1.4, watch: 0.35 },
};

/** Whether the public CLI on Node can run this many participants. */
export function publicSlot(slot: number | "auto"): boolean {
	return slot !== "auto" && slot <= 4;
}

export function estimateMatrix(plan: {
	workloads: ReadonlyArray<string>;
	cases: ReadonlyArray<string>;
	slots: ReadonlyArray<number | "auto">;
	arms: ReadonlyArray<string>;
	controlPairs: number;
	minPairs: number;
	maxPairs: number;
	watchEdits: number;
}) {
	const cells = plan.workloads.flatMap((workload) =>
		plan.cases.flatMap((kind) =>
			(kind === "public" ? plan.slots.filter(publicSlot) : plan.slots).map((slot) => {
				const { cold, watch } = workloadSeconds[workload]!;
				const arms = plan.arms.length;
				const restart = kind === "unchanged" || kind === "edit" || kind === "recovery";
				const pairSeconds =
					kind === "public"
						? 2 * cold
						: kind === "watch"
							? arms * (cold + (plan.watchEdits + 1) * watch)
							: arms * 2 * cold * (restart ? 1.5 : 1);
				const setupSeconds =
					kind === "public"
						? 0
						: kind === "watch"
							? 2 * plan.controlPairs * pairSeconds
							: cold * (arms + 2) + 2 * plan.controlPairs * pairSeconds;
				return {
					workload,
					arms: kind === "public" ? ["node"] : plan.arms,
					case: kind,
					slot,
					minSeconds: setupSeconds + pairSeconds * plan.minPairs,
					maxSeconds:
						setupSeconds +
						pairSeconds *
							(kind === "public" || kind === "watch" ? plan.minPairs : plan.maxPairs),
				};
			}),
		),
	);
	const sum = (pick: (cell: (typeof cells)[number]) => number) =>
		Math.round(cells.reduce((total, cell) => total + pick(cell), 0));
	return {
		method:
			"Indicative planning model. Round historical one-slot cold exit times into one cost per workload and use it at every slot. Count timed and traced builds, restart seeds, identical-run controls and watch sessions. Watch uses assumed per-edit costs. The range varies the adaptive pair count. Pack preparation and the generation chain are separate.",
		minSeconds: sum((cell) => cell.minSeconds),
		maxSeconds: sum((cell) => cell.maxSeconds),
		cells,
	};
}
