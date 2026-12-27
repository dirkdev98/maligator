import { FRONTEND_GRAMMAR_GOALS } from "../compiler/frontend-profile.ts";
import type {
	FrontendProfile,
	FrontendSourceStats,
	GrammarEntry,
	GrammarGoal,
	ScreenWork,
	SyntaxWalkRole,
	WalkWork,
} from "../compiler/frontend-profile.ts";
import { addParseWork, noParseWork } from "../compiler/frontend/parse-work.ts";
import type { ParseWork } from "../compiler/frontend/parse-work.ts";
import type { SavedVersion } from "./protocol.ts";

export class SourceProfile implements FrontendProfile {
	data: FrontendSourceStats;
	#deferred = false;

	constructor(source: string) {
		this.data = this.#empty(source);
	}

	#empty(source: string): FrontendSourceStats {
		return {
			source,
			grammar: [],
			screens: {},
			syntaxWalks: {},
			analyzeStageMs: {},
			deferredLoweringStageMs: {},
			erasureRecognition: { entries: 0, inputBytes: 0, outputBytes: 0, ms: 0 },
			erasureRendering: { entries: 0, inputBytes: 0, outputBytes: 0, ms: 0 },
			retainedSourceCodeUnits: 0,
		};
	}

	/** Later work on a resident module starts a fresh reply from the same collector. */
	take(): FrontendSourceStats {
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

	visit<T extends Array<unknown>, R>(
		role: SyntaxWalkRole,
		visit: (...args: T) => R,
	): (...args: T) => R {
		const work = (this.data.syntaxWalks[role] ??= { walks: 0, nodes: 0 });
		work.walks++;
		return (...args) => {
			work.nodes++;
			return visit(...args);
		};
	}

	retainSource(input: string, lowered: string): void {
		this.data.retainedSourceCodeUnits =
			input.length + (input === lowered ? 0 : lowered.length);
	}

	bodies(): ParseWork {
		return (this.data.bodies ??= noParseWork());
	}

	get erasureMs(): number {
		return this.data.erasureRecognition.ms + this.data.erasureRendering.ms;
	}

	recognized(bytes: number, ms: number): void {
		const phase = this.data.erasureRecognition;
		phase.entries++;
		phase.inputBytes += bytes;
		phase.ms += ms;
	}

	rendered(bytes: number, result: string, ms: number): void {
		const phase = this.data.erasureRendering;
		phase.entries++;
		phase.inputBytes += bytes;
		phase.outputBytes += Buffer.byteLength(result);
		phase.ms += ms;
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
	const syntaxWalks: Record<SyntaxWalkRole, WalkWork> = {
		"syntax-analysis": { walks: 0, nodes: 0 },
		"parent-aware-inspection": { walks: 0, nodes: 0 },
	};
	for (const {
		source,
		grammar,
		screens: sourceScreens,
		syntaxWalks: walks,
	} of profiles) {
		let entries = bySource.get(source);
		if (entries === undefined) bySource.set(source, (entries = []));
		for (const entry of grammar) entries.push(entry);
		for (const [cause, { entries, offeredBytes }] of Object.entries(sourceScreens)) {
			const work = (screens[cause] ??= { entries: 0, offeredBytes: 0 });
			work.entries += entries;
			work.offeredBytes += offeredBytes;
		}
		for (const role of ["syntax-analysis", "parent-aware-inspection"] as const) {
			const work = walks[role];
			if (work === undefined) continue;
			syntaxWalks[role].walks += work.walks;
			syntaxWalks[role].nodes += work.nodes;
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
	return { grammarEntries, sources, screens, syntaxWalks };
}

function bodyWork(
	profiles: ReadonlyArray<FrontendSourceStats>,
	saved: ParseWork,
): ParseWork | undefined {
	const total = { ...saved };
	let isParsed = false;
	for (const { bodies } of profiles) {
		if (bodies === undefined) continue;
		isParsed = true;
		addParseWork(total, bodies);
	}
	return isParsed ? total : undefined;
}

function phaseWork(profiles: ReadonlyArray<FrontendSourceStats>) {
	const grammarTimeMs = goalTable(() => 0);
	const analyzeStageMs: Record<string, number> = {};
	const deferredLoweringStageMs: Record<string, number> = {};
	const recognition = { entries: 0, inputBytes: 0, ms: 0 };
	const rendering = { entries: 0, inputBytes: 0, outputBytes: 0, ms: 0 };
	for (const stats of profiles) {
		for (const { goal, ms } of stats.grammar) grammarTimeMs[goal] += ms;
		addTimes(analyzeStageMs, stats.analyzeStageMs);
		addTimes(deferredLoweringStageMs, stats.deferredLoweringStageMs);
		recognition.entries += stats.erasureRecognition.entries;
		recognition.inputBytes += stats.erasureRecognition.inputBytes;
		recognition.ms += stats.erasureRecognition.ms;
		rendering.entries += stats.erasureRendering.entries;
		rendering.inputBytes += stats.erasureRendering.inputBytes;
		rendering.outputBytes += stats.erasureRendering.outputBytes;
		rendering.ms += stats.erasureRendering.ms;
	}
	return {
		grammarTimeMs,
		analyzeStageMs,
		deferredLoweringStageMs,
		erasure: { recognition, rendering },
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
			erasure: {
				discovery: phases.discovery.erasure,
				inline: phases.inline.erasure,
				helper: phases.helper.erasure,
			},
			peakResidentSourceCodeUnits: this.#peakResidentSourceCodeUnits,
			discovery,
			jobs: this.#jobs,
		};
	}
}
