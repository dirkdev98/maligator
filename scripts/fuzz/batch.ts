import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PerformanceProcessInterruptedError } from "../performance-process.ts";
import { familyNames, generate } from "./generator.ts";
import type { Program } from "./generator.ts";
import { marker } from "./issues.ts";
import type { Issue, Report } from "./issues.ts";
import { confirmation, perfSignature, phaseRatio, phases, screens } from "./perf.ts";
import type { Phase } from "./perf.ts";
import { buildConfig, programText } from "./program.ts";
import { regenerate, revision } from "./replay.ts";
import type { Repro } from "./replay.ts";
import { compare, digest, FuzzDeadlineError, prepareEvalRuntimes } from "./runner.ts";
import type { CaseResult } from "./runner.ts";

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

type DiscoveryEntry = ReturnType<typeof discoveryCase> & { index: number };

/** Keep each cold eval runtime on one discovery worker; ordinary cases balance the loads. */
export function discoveryShards(entries: ReadonlyArray<DiscoveryEntry>, shards: number) {
	const groups = new Map<string, Array<DiscoveryEntry>>();
	const ordinary: Array<DiscoveryEntry> = [];
	for (const entry of entries) {
		if (!entry.program.engine?.eval) {
			ordinary.push(entry);
			continue;
		}
		const identity = JSON.stringify(buildConfig(entry.program).engine);
		const group = groups.get(identity);
		if (group === undefined) groups.set(identity, [entry]);
		else group.push(entry);
	}
	const assignments = Array.from({ length: shards }, (): Array<DiscoveryEntry> => []);
	const leastLoaded = () => assignments.reduce((a, b) => (a.length <= b.length ? a : b));
	for (const group of [...groups.values()].sort((a, b) => b.length - a.length))
		leastLoaded().push(...group);
	for (const entry of ordinary) leastLoaded().push(entry);
	for (const assignment of assignments) assignment.sort((a, b) => a.index - b.index);
	return assignments;
}

export interface BatchReport extends Report {
	part: string;
	selected: number;
	exercised: number;
	familyCounts: Record<string, number>;
	problems: Array<string>;
	skipped: Array<string>;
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
		skipped: [],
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
		const { family, operation, transitionKind, shape } = program;
		const row = {
			...context,
			seed,
			family,
			operation,
			transitionKind,
			shape,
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
	};
	// A multi-operation case counts toward "combined" and toward each of its families.
	const exercised = (program: Program) => {
		const parts = program.caseParts?.map((part) => part.family) ?? [];
		for (const family of new Set([program.family, ...parts]))
			report.familyCounts[family] = (report.familyCounts[family] ?? 0) + 1;
		report.exercised++;
	};
	type Selection = { program: Program; seed: number } & (
		| { number: number; repro: Repro }
		| { index: number }
	);
	const cases: Array<Selection> = [];
	const seen = new Set<string>();
	try {
		if (options.issues) {
			const open = (
				JSON.parse(readFileSync(options.issues, "utf8")) as Array<Issue>
			).filter((i) => i.state === "open" && i.body?.includes("<!-- maligator-fuzz-v1 "));
			report.selected = open.length;
			for (const issue of open) {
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
					cases.push({ program: p, seed: repro.seed, number: issue.number, repro });
				} catch (error) {
					report.problems.push(`#${issue.number}: ${String(error)}`);
				}
			}
		} else {
			const draw = Array.from({ length: count }, (_, index) => ({
				...discoveryCase(base, index),
				index,
			}));
			cases.push(...discoveryShards(draw, shards)[shard]!);
			report.selected = cases.length;
		}
		await prepareEvalRuntimes(
			cases.map((entry) => ({
				program: entry.program,
				all: "repro" in entry && !entry.repro.phase,
			})),
		);
		const deadline = Date.now() + options.minutes * 60_000;
		for (const entry of cases) {
			const { program, seed } = entry;
			try {
				if (Date.now() >= deadline) throw new FuzzDeadlineError("Batch deadline reached");
				if ("repro" in entry) {
					const { number, repro } = entry;
					const result = await compare(program, !repro.phase, deadline, {
						iterations: repro.iterations,
						confirm: repro.phase ? "always" : "never",
					});
					report.replays.push({
						number,
						repro,
						result,
						transitionKind: program.transitionKind,
					});
					record(program, repro.seed, result, { number });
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
							source: program.source,
							files: program.files,
							caseParts: program.caseParts,
							workload: `${program.family} / ${program.operation}`,
							transition: program.transition,
							shape: program.shape,
							result,
						});
					}
					exercised(program);
					if (result.verdict === "inconclusive")
						report.problems.push(`#${number}: inconclusive replay`);
					continue;
				}
				const { index } = entry;
				const result = await compare(program, false, deadline);
				record(program, seed, result, { base, index });
				exercised(program);
				if (result.verdict === "inconclusive") {
					report.problems.push(`Seed ${seed}: inconclusive comparison`);
					continue;
				}
				if (result.verdict === "agreement" && result.measurement) {
					const m = result.measurement;
					for (const phase of phases) {
						if (!screens(m.screen, phase) || confirmation(m, phase) !== "cliff") continue;
						const reduceBy = Math.min(deadline, Date.now() + 90_000);
						const { shrinkSlowdown } = await import("./shrink.ts");
						const { program: filed, result: filedResult } = await shrinkSlowdown(
							seed,
							program,
							result,
							phase,
							async (candidate) => {
								if (Date.now() >= reduceBy) return;
								try {
									return await compare(candidate, false, reduceBy, {
										iterations: m.iterations,
										confirm: "always",
									});
								} catch (error) {
									if (!(error instanceof FuzzDeadlineError)) throw error;
								}
							},
						);
						const signature = perfSignature(filed, phase);
						if (seen.has(signature)) continue;
						seen.add(signature);
						report.findings.push({
							workload: `${filed.family} / ${filed.operation}`,
							transitionKind: filed.transitionKind,
							transition: filed.transition,
							shape: filed.shape,
							repro: {
								seed,
								generator: tested,
								recipe: filed.choices,
								digest: digest(programText(filed)),
								signature,
								phase,
								iterations: m.iterations,
							},
							result: filedResult,
							source: filed.source,
							files: filed.files,
							caseParts: filed.caseParts,
						});
					}
				}
				if (!result.signature || seen.has(result.signature)) continue;
				seen.add(result.signature);
				const reduceBy = Math.min(deadline, Date.now() + 90_000);
				const { shrink } = await import("./shrink.ts");
				const { program: reduced, result: reducedResult } = await shrink(
					seed,
					program,
					result,
					async (candidate) => {
						if (Date.now() >= reduceBy) return;
						try {
							return await compare(candidate, false, reduceBy, {
								iterations: result.iterations,
								confirm: "never",
							});
						} catch (error) {
							if (!(error instanceof FuzzDeadlineError)) throw error;
						}
					},
				);
				// A reduction that dropped the shape files under the plain shape's signature.
				const signature = reducedResult.signature!;
				seen.add(signature);
				report.findings.push({
					repro: {
						seed,
						generator: tested,
						recipe: reduced.choices,
						iterations: reducedResult.iterations,
						digest: digest(programText(reduced)),
						signature,
					},
					result: reducedResult,
					source: reduced.source,
					files: reduced.files,
					caseParts: reduced.caseParts,
					transition: reduced.transition,
					shape: reduced.shape,
					workload: `${reduced.family} / ${reduced.operation}`,
				});
			} catch (error) {
				const label = "number" in entry ? `#${entry.number}` : `Seed ${seed}`;
				if (error instanceof FuzzDeadlineError) report.skipped.push(label);
				else if (
					"number" in entry &&
					!(error instanceof PerformanceProcessInterruptedError)
				)
					report.problems.push(`${label}: ${String(error)}`);
				else throw error;
			}
		}
		report.complete =
			report.exercised === report.selected && report.problems.length === 0;
		return report;
	} catch (error) {
		report.problems.push(String(error));
		throw error;
	} finally {
		report.worst = report.worst
			.sort((a, b) => b.screenRatio - a.screenRatio)
			.slice(0, 10);
		const file = join(directory, `${part}.json`);
		writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
		console.log(
			`${part}: ${report.exercised}/${report.selected} cases, ${report.findings.length} findings, skipped=${report.skipped.length}, complete=${report.complete}. ${file}`,
		);
	}
}

export function batchSucceeded(report: BatchReport): boolean {
	return (
		report.problems.length === 0 &&
		((report.complete && report.exercised === report.selected) ||
			(report.skipped.length > 0 &&
				report.exercised + report.skipped.length === report.selected))
	);
}
