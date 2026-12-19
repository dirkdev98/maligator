import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { artifactFileDigest } from "../../src/artifact-store.ts";
import { buildDerivationFromConfig } from "../../src/build-config.ts";
import { buildDevelopmentRunner } from "../../src/local-build.ts";
import { resolveNativeBuildContext } from "../../src/native-build-context.ts";
import { editProject } from "./edit-project.ts";
import { editBuildConfig, runEditSequence } from "./edit-sequence.ts";
import type { EditFinding, EditSequenceOptions } from "./edit-sequence.ts";
import { revision } from "./replay.ts";

interface EditBatchOptions {
	directory: string;
	seed: number;
	cases?: number;
	minutes?: number;
	steps?: ReadonlyArray<number>;
	runner?: string;
}

const freshEvery = 8;

function setupRunner(): string {
	const derivation = buildDerivationFromConfig(editBuildConfig());
	return buildDevelopmentRunner(
		resolveNativeBuildContext({ features: derivation.features }),
		false,
		derivation.cacheSuffix,
	).binaryPath;
}

function shrinkFinding(
	seed: number,
	finding: EditFinding,
	steps: Array<number>,
	options: EditSequenceOptions,
	deadline: number,
	hints: Map<string, ReadonlyArray<string>>,
) {
	const project = editProject(seed);
	const names = (trace: ReadonlyArray<number>) =>
		trace.map((step) => project.edits[step - 1]!.name);
	const signature = JSON.stringify([finding.arm, finding.difference, finding.edit]);
	const matches = (trace: ReadonlyArray<number>) =>
		runEditSequence(seed, { ...options, steps: trace }).findings.some(
			(candidate) =>
				candidate.step === finding.step &&
				candidate.arm === finding.arm &&
				candidate.difference === finding.difference,
		);
	const target = steps.pop();
	if (target === undefined) return { steps: [], edits: [], complete: true };
	const last = [target];
	if (performance.now() < deadline && matches(last)) {
		hints.set(signature, []);
		return { steps: last, edits: names(last), complete: true };
	}
	const hint = hints.get(signature);
	const hintedSteps =
		hint === undefined
			? undefined
			: steps.filter((step) => hint.includes(project.edits[step - 1]!.name));
	if (
		hintedSteps !== undefined &&
		hintedSteps.length > 0 &&
		hintedSteps.length === hint?.length &&
		hintedSteps.length < steps.length &&
		performance.now() < deadline &&
		matches([...hintedSteps, target])
	)
		steps = hintedSteps;
	for (let size = Math.ceil(steps.length / 2); size >= 1; size = Math.floor(size / 2)) {
		for (let i = 0; i < steps.length && performance.now() < deadline;) {
			const shorter = [...steps.slice(0, i), ...steps.slice(i + size)];
			if (matches([...shorter, target])) steps = shorter;
			else i += size;
		}
	}
	// Removing a later dependency can make an earlier edit removable again.
	let complete = false;
	while (performance.now() < deadline) {
		const length = steps.length;
		for (let i = 0; i < steps.length && performance.now() < deadline; i++) {
			const shorter = [...steps.slice(0, i), ...steps.slice(i + 1)];
			if (matches([...shorter, target])) steps = shorter;
		}
		if (steps.length === length) {
			complete = performance.now() < deadline;
			break;
		}
	}
	if (complete) hints.set(signature, names(steps));
	return { steps: [...steps, target], edits: names([...steps, target]), complete };
}

export function runEditBatch(options: EditBatchOptions) {
	mkdirSync(options.directory, { recursive: true });
	const directory = mkdtempSync(join(options.directory, "edits-"));
	const casesFile = join(directory, "cases.jsonl");
	const summaryFile = join(directory, "summary.json");
	console.log(`Edit fuzz evidence: ${directory}`);
	const runner = options.runner ?? setupRunner();
	const sequenceOptions = { runner, freshEvery, steps: options.steps };
	const started = performance.now();
	const deadline = started + (options.minutes ?? Infinity) * 60_000;
	const report = {
		revision: revision(),
		node: process.version,
		platform: process.platform,
		architecture: process.arch,
		runner: basename(runner),
		runnerDigest: artifactFileDigest(runner),
		seed: options.seed,
		requestedCases: options.cases,
		requestedMinutes: options.minutes,
		freshEvery,
		sequences: 0,
		findings: 0,
		elapsedMs: 0,
		counts: {
			edits: 0,
			wireRuns: 0,
			freshBuilds: 0,
			freshFrontendHits: 0,
			freshFragmentHits: 0,
			frontendHits: 0,
			fragmentHits: 0,
			duplicateDiagnostics: 0,
			warningBuilds: 0,
			damagedRecords: 0,
			cUnits: 0,
			renderStoreBuilds: 0,
			renderStoreRestored: 0,
			renderStoreFreshBuilds: 0,
			renderStoreDamaged: 0,
			renderStoreDamagedMisses: 0,
		},
		coverage: {} as Record<string, number>,
	};
	const hints = new Map<string, ReadonlyArray<string>>();
	try {
		for (
			let index = 0;
			index < (options.cases ?? Infinity) && performance.now() < deadline;
			index++
		) {
			const seed = (options.seed + index) >>> 0;
			const caseStarted = performance.now();
			const result = runEditSequence(seed, sequenceOptions);
			const findings = result.findings.map((finding) => {
				const steps = (
					options.steps ?? Array.from({ length: finding.step }, (_, i) => i + 1)
				).filter((step) => step <= finding.step);
				const repro = shrinkFinding(
					seed,
					finding,
					steps,
					sequenceOptions,
					deadline,
					hints,
				);
				return {
					...finding,
					repro,
					replay: `npm run fuzz -- edits --seed ${seed} --steps ${repro.steps.join(",") || "0"}`,
				};
			});
			appendFileSync(
				casesFile,
				`${JSON.stringify({
					...result,
					findings,
					elapsedMs: performance.now() - caseStarted,
				})}\n`,
			);
			report.sequences++;
			report.findings += findings.length;
			for (const key of Object.keys(report.counts) as Array<keyof typeof report.counts>)
				report.counts[key] += result.counts[key];
			for (const [name, count] of Object.entries(result.coverage))
				report.coverage[name] = (report.coverage[name] ?? 0) + count;
			for (const finding of findings)
				console.error(
					`Seed ${seed}, step ${finding.step} (${finding.edit}), ${finding.arm}: ${finding.difference}\n${finding.replay}`,
				);
			if (report.sequences % 25 === 0)
				console.log(
					`${report.sequences} edit sequences, ${report.counts.edits} edits, ${report.findings} findings`,
				);
		}
	} finally {
		report.elapsedMs = Math.round(performance.now() - started);
		writeFileSync(summaryFile, `${JSON.stringify(report, null, 2)}\n`);
		console.log(
			`Compared ${report.sequences} sequences and ${report.counts.edits} edits. Report: ${summaryFile}`,
		);
	}
	return report;
}
