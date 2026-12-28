import { FRONTEND_GRAMMAR_GOALS } from "../compiler/frontend-profile.ts";
import type {
	FrontendProfile,
	FrontendSourceStats,
	GrammarEntry,
	GrammarGoal,
	ScreenWork,
} from "../compiler/frontend-profile.ts";
import { FAMILY_MISSES, newReuseWork } from "../compiler/frontend/family-store.ts";
import type { FamilyReuseWork } from "../compiler/frontend/family-store.ts";
import { addWork, newWork } from "../compiler/frontend/family.ts";
import type { FamilyWork } from "../compiler/frontend/family.ts";
import { addParseWork, noParseWork } from "../compiler/frontend/parse-work.ts";
import type { ParseWork } from "../compiler/frontend/parse-work.ts";
import type { SavedVersion } from "./protocol.ts";

type SourceStats = FrontendSourceStats & { familyReuse?: FamilyReuseWork };

export class SourceProfile implements FrontendProfile {
	data: SourceStats;
	#deferred = false;

	constructor(source: string) {
		this.data = this.#empty(source);
	}

	#empty(source: string): SourceStats {
		return {
			source,
			grammar: [],
			screens: {},
			analyzeStageMs: {},
			deferredLoweringStageMs: {},
			retainedSourceCodeUnits: 0,
		};
	}

	/** Later work on a resident module starts a fresh reply from the same collector. */
	take(): SourceStats {
		const stats = this.data;
		this.data = this.#empty(stats.source);
		return stats;
	}

	screen(cause: string, input: string | number): void {
		const work = (this.data.screens[cause] ??= { entries: 0, offeredBytes: 0 });
		work.entries++;
		work.offeredBytes += typeof input === "number" ? input : Buffer.byteLength(input);
	}

	grammar(cause: string, goal: GrammarGoal, input: string): GrammarEntry {
		const bytes = Buffer.byteLength(input);
		const entry = { cause, goal, bytes, at: performance.timeOrigin + this.now(), ms: 0 };
		this.data.grammar.push(entry);
		return entry;
	}

	endGrammar(entry: GrammarEntry): void {
		entry.ms = performance.timeOrigin + this.now() - entry.at;
	}

	now(): number {
		return performance.now();
	}

	add(stage: string, elapsedMs: number): void {
		const times = this.#deferred
			? this.data.deferredLoweringStageMs
			: this.data.analyzeStageMs;
		times[stage] = (times[stage] ?? 0) + elapsedMs;
	}

	finishAnalysis(): void {
		this.#deferred = true;
	}

	retainSource(input: string, lowered: string): void {
		this.data.retainedSourceCodeUnits =
			input.length + (input === lowered ? 0 : lowered.length);
	}

	bodies(): ParseWork {
		return (this.data.bodies ??= noParseWork());
	}

	families(): FamilyWork {
		return (this.data.families ??= newWork());
	}

	reuse(): FamilyReuseWork {
		return (this.data.familyReuse ??= newReuseWork());
	}
}

interface CompileFrontendStats {
	readonly participant: number;
	readonly module: string;
	readonly stats: FrontendSourceStats;
}

interface GrammarWork {
	entries: number;
	bytes: number;
	/** UTF-8 bytes offered to each grammar entry after the first at its logical source path. */
	rescannedBytes: number;
}

function goalTable<T>(value: () => T): Record<GrammarGoal, T> {
	return Object.fromEntries(
		FRONTEND_GRAMMAR_GOALS.map((goal) => [goal, value()]),
	) as Record<GrammarGoal, T>;
}

function emptyGrammar(): GrammarWork {
	return { entries: 0, bytes: 0, rescannedBytes: 0 };
}

function addGrammar(work: GrammarWork, bytes: number, rescannedBytes: number): void {
	work.entries++;
	work.bytes += bytes;
	work.rescannedBytes += rescannedBytes;
}

/** Discovery and compilation can each enter a grammar on the same logical source. */
function sourceWork(profiles: ReadonlyArray<FrontendSourceStats>) {
	const bySource = new Map<string, Array<GrammarEntry>>();
	const screens: Record<string, ScreenWork> = {};
	for (const { source, grammar, screens: sourceScreens } of profiles) {
		let entries = bySource.get(source);
		if (entries === undefined) bySource.set(source, (entries = []));
		for (const entry of grammar) entries.push(entry);
		for (const [cause, { entries, offeredBytes }] of Object.entries(sourceScreens)) {
			const work = (screens[cause] ??= { entries: 0, offeredBytes: 0 });
			work.entries += entries;
			work.offeredBytes += offeredBytes;
		}
	}
	const grammarEntries = goalTable(emptyGrammar);
	const sources: Record<string, GrammarWork> = Object.create(null) as Record<
		string,
		GrammarWork
	>;
	for (const [source, entries] of bySource) {
		entries.sort((a, b) => a.at - b.at);
		const total = (sources[source] = emptyGrammar());
		for (const { goal, bytes } of entries) {
			const rescanned = total.entries === 0 ? 0 : bytes;
			addGrammar(total, bytes, rescanned);
			addGrammar(grammarEntries[goal], bytes, rescanned);
		}
	}
	return { grammarEntries, sources, screens };
}

function bodyWork(
	profiles: ReadonlyArray<FrontendSourceStats>,
	saved: ParseWork,
): ParseWork | undefined {
	const total = { ...saved };
	let hasWork = saved.savedVersions !== 0 || saved.unsavedVersions !== 0;
	for (const { bodies } of profiles) {
		if (bodies === undefined) continue;
		hasWork = true;
		addParseWork(total, bodies);
	}
	return hasWork ? total : undefined;
}

function familyWork(
	profiles: ReadonlyArray<FrontendSourceStats>,
): FamilyWork | undefined {
	const total = newWork();
	for (const { families } of profiles)
		if (families !== undefined) addWork(total, families);
	return total.families > 0 ? total : undefined;
}

function reuseWork(profiles: ReadonlyArray<SourceStats>): FamilyReuseWork | undefined {
	const total = newReuseWork();
	let present = false;
	for (const { familyReuse } of profiles) {
		if (familyReuse === undefined) continue;
		present = true;
		const { misses, ...counts } = familyReuse;
		for (const key of Object.keys(counts) as Array<keyof typeof counts>)
			total[key] += counts[key];
		for (const reason of FAMILY_MISSES) total.misses[reason] += misses[reason];
	}
	return present ? total : undefined;
}

function phaseWork(profiles: ReadonlyArray<FrontendSourceStats>) {
	const grammarTimeMs = goalTable(() => 0);
	const analyzeStageMs: Record<string, number> = {};
	const deferredLoweringStageMs: Record<string, number> = {};
	for (const stats of profiles) {
		for (const { goal, ms } of stats.grammar) grammarTimeMs[goal] += ms;
		addTimes(analyzeStageMs, stats.analyzeStageMs);
		addTimes(deferredLoweringStageMs, stats.deferredLoweringStageMs);
	}
	return {
		grammarTimeMs,
		analyzeStageMs,
		deferredLoweringStageMs,
	};
}

function addTimes(
	total: Record<string, number>,
	times: Readonly<Record<string, number>>,
): void {
	for (const [phase, ms] of Object.entries(times))
		total[phase] = (total[phase] ?? 0) + ms;
}

export class FrontendTrace {
	readonly #discovery = new Map<string, SourceProfile>();
	readonly #jobs: Array<CompileFrontendStats> = [];
	/** No job reports this, as a version is stored after the reply of the job that made it. */
	readonly #saved = noParseWork();
	#peakResidentSourceCodeUnits = 0;

	source(file: string): SourceProfile {
		let profile = this.#discovery.get(file);
		if (profile === undefined) {
			profile = new SourceProfile(file);
			this.#discovery.set(file, profile);
		}
		return profile;
	}

	job(participant: number, module: string, stats: FrontendSourceStats): void {
		this.#jobs.push({ participant, module, stats });
	}

	saved({ bytes }: SavedVersion): void {
		if (bytes === undefined) this.#saved.unsavedVersions++;
		else {
			this.#saved.savedVersions++;
			this.#saved.savedBytes += bytes;
		}
	}

	noteResidency(codeUnits: number): void {
		this.#peakResidentSourceCodeUnits = Math.max(
			this.#peakResidentSourceCodeUnits,
			codeUnits,
		);
	}

	/**
	 * The residency peak is the maximum sum of UTF-16 source code units across
	 * profiled modules concurrently owned by the scheduler during this build.
	 */
	report() {
		const discovery = [...this.#discovery.values()].map(({ data }) => data);
		const jobs = this.#jobs.map(({ stats }) => stats);
		const phases = {
			discovery: phaseWork(discovery),
			inline: phaseWork(
				this.#jobs.flatMap(({ participant, stats }) =>
					participant === 0 ? [stats] : [],
				),
			),
			helper: phaseWork(
				this.#jobs.flatMap(({ participant, stats }) =>
					participant === 0 ? [] : [stats],
				),
			),
		};
		return {
			...sourceWork([...discovery, ...jobs]),
			bodies: bodyWork(jobs, this.#saved),
			families: familyWork(jobs),
			familyReuse: reuseWork(jobs),
			grammarTimeMs: {
				discovery: phases.discovery.grammarTimeMs,
				inline: phases.inline.grammarTimeMs,
				helper: phases.helper.grammarTimeMs,
			},
			analyzeStageMs: {
				inline: phases.inline.analyzeStageMs,
				helper: phases.helper.analyzeStageMs,
			},
			deferredLoweringStageMs: {
				inline: phases.inline.deferredLoweringStageMs,
				helper: phases.helper.deferredLoweringStageMs,
			},
			peakResidentSourceCodeUnits: this.#peakResidentSourceCodeUnits,
			discovery,
			jobs: this.#jobs,
		};
	}
}
