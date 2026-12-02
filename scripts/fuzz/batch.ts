import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PerformanceProcessInterruptedError } from "../performance-process.ts";
import { familyNames, generate } from "./generator.ts";
import type { Program } from "./generator.ts";
import { marker } from "./issues.ts";
import type { Issue, Report } from "./issues.ts";
import { confirmation, perfSignature, phaseRatio, phases, screens } from "./perf.ts";
import type { Phase } from "./perf.ts";
import { programText } from "./program.ts";
import { regenerate, revision } from "./replay.ts";
import { compare, digest } from "./runner.ts";
import type { CaseResult } from "./runner.ts";
import { shrink } from "./shrink.ts";

export function discoveryCase(
	base: string,
	index: number,
): { seed: number; program: Program } {
	const hash = digest(JSON.stringify([base, index]));
	const seed = Number.parseInt(hash.slice(0, 8), 16);
	const program = generate(seed);
	// Use independent digest bits for the redraw so both primordial policies survive.
	if (program.engine?.eval && Number.parseInt(hash[8]!, 16) >= 8) {
		const replacement = Number.parseInt(hash.slice(9, 17), 16);
		return { seed: replacement, program: generate(replacement) };
	}
	return { seed, program };
}

export interface BatchReport extends Report {
	part: string;
	selected: number;
	exercised: number;
	familyCounts: Record<string, number>;
	problems: Array<string>;
	worst: Array<{
		seed: number;
		workload: string;
		transitionKind?: string;
		phase: Phase;
		screenRatio: number;
		confirmation: string;
	}>;
}

export async function batch(options: {
	directory: string;
	base: string;
	count: number;
	shard: number;
	shards: number;
	issues?: string;
	minutes: number;
}): Promise<BatchReport> {
	const { directory, base, count, shard, shards } = options;
	const tested = revision();
	const deadline = Date.now() + options.minutes * 60_000;
	const part = options.issues ? "replays" : `batch-${shard}`;
	const run = process.env.GITHUB_RUN_ID ?? "local";
	const report: BatchReport = {
		part,
		run,
		link:
			process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
				? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${run}`
				: "",
		tested,
		node: `Node ${process.version} (${process.platform} ${process.arch})`,
		selected: 0,
		exercised: 0,
		familyCounts: Object.fromEntries(familyNames.map((family) => [family, 0])),
		complete: false,
		findings: [],
		replays: [],
		problems: [],
		worst: [],
	};
	mkdirSync(directory, { recursive: true });
	const log = join(directory, `${part}.jsonl`);
	writeFileSync(log, "");
	const record = (
		program: Program,
		seed: number,
		result: CaseResult,
		context: { number: number } | { index: number; base: string },
	) => {
		const { family, operation, transitionKind } = program;
		const row = {
			...context,
			seed,
			family,
			operation,
			transitionKind,
			digest: digest(programText(program)),
			result,
		};
		appendFileSync(log, `${JSON.stringify(row)}\n`);
		const workload = `${family} / ${operation}`;
		const m = result.measurement;
		if (result.verdict === "agreement" && m) {
			for (const phase of phases) {
				const ratio = phaseRatio(m.screen, phase);
				if (ratio !== undefined)
					report.worst.push({
						seed,
						workload,
						transitionKind,
						phase,
						screenRatio: ratio,
						confirmation: m.pairs.length ? confirmation(m, phase) : "screen only",
					});
			}
		}
		return workload;
	};
	const exercised = (family: string) => {
		report.familyCounts[family] = (report.familyCounts[family] ?? 0) + 1;
		report.exercised++;
	};
	const seen = new Set<string>();
	try {
		if (options.issues) {
			const open = (
				JSON.parse(readFileSync(options.issues, "utf8")) as Array<Issue>
			).filter((i) => i.state === "open" && i.body?.includes("<!-- maligator-fuzz-v1 "));
			report.selected = open.length;
			for (const issue of open) {
				if (Date.now() >= deadline) break;
				const repro = marker(issue);
				if (!repro) {
					report.problems.push(`#${issue.number}: invalid replay marker`);
					continue;
				}
				try {
					const p = await regenerate(
						repro.seed,
						repro.recipe,
						repro.generator,
						repro.digest,
					);
					if (repro.phase && perfSignature(p, repro.phase) !== repro.signature)
						throw new Error("Replay performance signature mismatch");
					const result = await compare(p, !repro.phase, deadline, {
						iterations: repro.iterations,
						confirm: repro.phase ? "always" : "never",
					});
					report.replays.push({
						number: issue.number,
						repro,
						result,
						transitionKind: p.transitionKind,
					});
					record(p, repro.seed, result, { number: issue.number });
					if (
						repro.phase &&
						result.verdict === "divergence" &&
						result.signature &&
						!seen.has(result.signature)
					) {
						seen.add(result.signature);
						report.findings.push({
							repro: {
								seed: repro.seed,
								generator: repro.generator,
								recipe: repro.recipe,
								digest: repro.digest,
								iterations: repro.iterations,
								signature: result.signature,
							},
							source: p.source,
							files: p.files,
							caseParts: p.caseParts,
							workload: `${p.family} / ${p.operation}`,
							transition: p.transition,
							result,
						});
					}
					exercised(p.family);
					if (result.verdict === "inconclusive")
						report.problems.push(`#${issue.number}: inconclusive replay`);
				} catch (error) {
					if (error instanceof PerformanceProcessInterruptedError) throw error;
					report.problems.push(`#${issue.number}: ${String(error)}`);
				}
			}
		} else {
			const indices = Array.from({ length: count }, (_, i) => i).filter(
				(i) => i % shards === shard,
			);
			report.selected = indices.length;
			for (const index of indices) {
				if (Date.now() >= deadline) break;
				const { seed, program } = discoveryCase(base, index);
				const result = await compare(program, false, deadline);
				const workload = record(program, seed, result, { base, index });
				exercised(program.family);
				if (result.verdict === "inconclusive") {
					report.problems.push(`Seed ${seed}: inconclusive comparison`);
					continue;
				}
				if (result.verdict === "agreement" && result.measurement) {
					const m = result.measurement;
					for (const phase of phases) {
						if (!screens(m.screen, phase) || confirmation(m, phase) !== "cliff") continue;
						const signature = perfSignature(program, phase);
						if (seen.has(signature)) continue;
						seen.add(signature);
						report.findings.push({
							workload,
							transitionKind: program.transitionKind,
							transition: program.transition,
							repro: {
								seed,
								generator: tested,
								recipe: program.choices,
								digest: digest(programText(program)),
								signature,
								phase,
								iterations: m.iterations,
							},
							result,
							source: program.source,
							files: program.files,
							caseParts: program.caseParts,
						});
					}
				}
				if (!result.signature || seen.has(result.signature)) continue;
				seen.add(result.signature);
				const reduceBy = Math.min(deadline, Date.now() + 90_000);
				const { program: reduced, result: reducedResult } = await shrink(
					seed,
					program,
					result,
					async (candidate) => {
						if (Date.now() >= reduceBy) return;
						return compare(candidate, false, reduceBy, {
							iterations: result.iterations,
							confirm: "never",
						});
					},
				);
				report.findings.push({
					repro: {
						seed,
						generator: tested,
						recipe: reduced.choices,
						iterations: reducedResult.iterations,
						digest: digest(programText(reduced)),
						signature: result.signature,
					},
					result: reducedResult,
					source: reduced.source,
					files: reduced.files,
					caseParts: reduced.caseParts,
					transition: reduced.transition,
					workload: `${reduced.family} / ${reduced.operation}`,
				});
			}
		}
		report.complete =
			report.exercised === report.selected && report.problems.length === 0;
		return report;
	} finally {
		report.worst = report.worst
			.sort((a, b) => b.screenRatio - a.screenRatio)
			.slice(0, 10);
		const file = join(directory, `${part}.json`);
		writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
		console.log(
			`${part}: ${report.exercised}/${report.selected} cases, ${report.findings.length} findings, complete=${report.complete}. ${file}`,
		);
	}
}
