import { createHash } from "node:crypto";
import type { JobSpan } from "../../src/driver/trace.ts";
import type { TraceDocument } from "./scaling/harness.ts";

const BUILD_RECORD_SCHEMA = 1;

/**
 * What one CLI build did, reduced from its `--trace` document to the fields a result
 * keeps: per-stage clocks with CPU and memory, the job graph with IDs, bytes moved,
 * why the cache missed and digests of what it produced. Times are milliseconds since
 * the CLI's process time origin unless named otherwise.
 */
export interface BuildRecord {
	readonly schema: typeof BUILD_RECORD_SCHEMA;
	/** Absent when the record sits under a name of its own. */
	readonly label?: string;
	readonly ok: boolean;
	/** `unchanged`, `relinked` or `built`, as the driver classified the build. */
	readonly mode?: string;
	readonly argv: ReadonlyArray<string>;
	readonly clocks: {
		readonly buildStartMs: number;
		readonly recordsMs?: number;
		readonly publishedMs?: number;
		readonly exitMs?: number;
		/** Spawn to exit as the caller saw it, Node startup included. */
		readonly wallMs?: number;
	};
	readonly cpu: {
		/** User and system CPU of the whole process, every thread, at exit. */
		readonly totalMs: number;
		readonly throughRecordsMs?: number;
		readonly buildToRecordsMs?: number;
		/** The coordinator thread alone, build start to records. */
		readonly coordinatorBuildToRecordsMs?: number;
	};
	readonly memory: {
		readonly peakRssBytes: number;
		/** Largest coordinator heap and external bytes sampled at a stage end. */
		readonly peakHeapUsedBytes?: number;
		readonly peakExternalBytes?: number;
	};
	readonly stages: ReadonlyArray<StageRecord>;
	readonly jobs: ReadonlyArray<JobRecord>;
	readonly criticalPath: CriticalPath;
	readonly bytes: {
		readonly sourceRead: number;
		readonly recordsRead: number;
		readonly cachedObjectsRead: number;
		readonly linkInputs: number;
		readonly output: number;
		readonly hashed: number;
		readonly patchWritten: number;
		/** Structured-clone sizes, present only with transport tracing. */
		readonly jobRequests?: number;
		readonly jobReplies?: number;
	};
	/** Every driver counter, so a later reader is not limited to the fields above. */
	readonly counters: Readonly<Record<string, number>>;
	readonly cache: {
		readonly changedInputs?: ReadonlyArray<string>;
		readonly dirtyModules?: ReadonlyArray<string>;
		readonly rediscoverBecause?: string;
		readonly publication?: unknown;
		readonly damagedRecords: number;
		readonly staleLocalRecords: number;
		/** Per action, present when the build listed its families (not `--trace-brief`). */
		readonly families?: Readonly<Record<string, number>>;
	};
	readonly output: {
		readonly product?: { readonly digest: string; readonly bytes: number };
		/** Digest of every family's object and text digests, when families were listed. */
		readonly familiesDigest?: string;
	};
}

export interface StageRecord {
	readonly name: string;
	readonly startMs: number;
	readonly wallMs: number;
	readonly cpuMs?: number;
	readonly coordinatorCpuMs?: number;
	readonly rssBytes?: number;
	readonly maxRssBytes?: number;
	readonly heapUsedBytes?: number;
	readonly externalBytes?: number;
}

export interface JobRecord {
	readonly id: number;
	readonly type: string;
	readonly module: string;
	readonly generation: number;
	readonly parent?: number;
	readonly participant?: number;
	readonly readyMs: number;
	readonly startedMs?: number;
	readonly finishedMs?: number;
	readonly cpuMs?: number;
	readonly requestBytes?: number;
	readonly replyBytes?: number;
}

export interface CriticalPath {
	/** From the first job to the last, each waiting on the one before. */
	readonly jobIds: ReadonlyArray<number>;
	readonly busyMs: number;
}

export interface BuildRecordInputs {
	readonly label?: string;
	readonly wallMs?: number;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const ms = (us: number | undefined) => (us === undefined ? undefined : us / 1000);
const cpuMs = (sample: { userUs: number; systemUs: number } | undefined) =>
	sample === undefined ? undefined : (sample.userUs + sample.systemUs) / 1000;
const defined = <T extends Record<string, unknown>>(record: T) =>
	Object.fromEntries(
		Object.entries(record).filter(([, value]) => value !== undefined),
	) as T;

/**
 * The dependency chain with the most job work. A job's `parent` is a declared
 * dependency, but an emit job also waits for the compile jobs of the modules it
 * imports. Readiness only changes when the coordinator handles a reply, so the reply
 * received last before a job became ready is what released it; the chain takes the
 * longer of the two. When the coordinator's own discovery released a job, that reply
 * is only earlier in time, so the result is an upper bound.
 */
function criticalPath(jobs: ReadonlyArray<JobSpan>): CriticalPath {
	const finished = jobs.filter(
		(job) => job.startedMs !== undefined && job.finishedMs !== undefined,
	);
	const byJob = new Map(finished.map((job) => [job.job, job]));
	const received = finished
		.filter((job) => job.receivedMs !== undefined)
		.sort((left, right) => left.receivedMs! - right.receivedMs!);
	// Readiness and receipt are stamped at different points of the same handler.
	const toleranceMs = 0.5;
	const releasedBy = (job: JobSpan): JobSpan | undefined => {
		let found: JobSpan | undefined;
		for (const candidate of received) {
			if (candidate.receivedMs! > job.readyMs + toleranceMs) break;
			if (candidate.job !== job.job) found = candidate;
		}
		return found;
	};
	const memo = new Map<number, { ids: Array<number>; busyMs: number }>();
	const chainOf = (job: JobSpan): { ids: Array<number>; busyMs: number } => {
		const known = memo.get(job.job);
		if (known) return known;
		// Guards a malformed trace whose dependencies loop.
		memo.set(job.job, { ids: [job.job], busyMs: 0 });
		let above = { ids: [] as Array<number>, busyMs: 0 };
		for (const dependency of [
			job.parent === undefined ? undefined : byJob.get(job.parent),
			releasedBy(job),
		]) {
			if (dependency === undefined) continue;
			const chain = chainOf(dependency);
			if (chain.busyMs > above.busyMs) above = chain;
		}
		const chain = {
			ids: [...above.ids, job.job],
			busyMs: above.busyMs + job.finishedMs! - job.startedMs!,
		};
		memo.set(job.job, chain);
		return chain;
	};
	let longest = { ids: [] as Array<number>, busyMs: 0 };
	for (const job of [...finished].sort((left, right) => left.readyMs - right.readyMs)) {
		const chain = chainOf(job);
		if (chain.busyMs > longest.busyMs) longest = chain;
	}
	return { jobIds: longest.ids, busyMs: longest.busyMs };
}

export function buildRecord(
	trace: TraceDocument,
	inputs: BuildRecordInputs,
): BuildRecord {
	const { timings, counters, details } = trace;
	const stages: Array<StageRecord> = trace.stages.map((stage) =>
		defined({
			name: stage.name,
			startMs: stage.startMs,
			wallMs: stage.endMs - stage.startMs,
			cpuMs: ms(stage.cpuUs),
			coordinatorCpuMs: ms(stage.threadCpuUs),
			rssBytes: stage.rssBytes,
			maxRssBytes: stage.maxRssBytes,
			heapUsedBytes: stage.heapUsedBytes,
			externalBytes: stage.externalBytes,
		}),
	);
	const largest = (pick: (stage: StageRecord) => number | undefined) => {
		const values = stages.flatMap((stage) => pick(stage) ?? []);
		return values.length === 0 ? undefined : Math.max(...values);
	};
	const jobs: Array<JobRecord> = trace.jobs.map((job) =>
		defined({
			id: job.job,
			type: job.type,
			module: job.module,
			generation: job.generation,
			parent: job.parent,
			participant: job.participant,
			readyMs: job.readyMs,
			startedMs: job.startedMs,
			finishedMs: job.finishedMs,
			cpuMs: ms(job.cpuUs),
			requestBytes: job.requestBytes,
			replyBytes: job.replyBytes,
		}),
	);
	const transport = trace.jobs.some((job) => job.requestBytes !== undefined);
	const sumOf = (pick: (job: JobSpan) => number | undefined) =>
		trace.jobs.reduce((total, job) => total + (pick(job) ?? 0), 0);
	const families =
		trace.families.length === 0
			? undefined
			: trace.families.reduce<Record<string, number>>((counts, family) => {
					counts[family.action] = (counts[family.action] ?? 0) + 1;
					return counts;
				}, {});
	const familiesDigest =
		trace.families.length === 0
			? undefined
			: sha256(
					trace.families
						.map((family) => `${family.id} ${family.object} ${family.text ?? ""}`)
						.sort()
						.join("\n"),
				);
	const between = (
		from: { userUs: number; systemUs: number } | undefined,
		to: { userUs: number; systemUs: number } | undefined,
	) => (from === undefined || to === undefined ? undefined : cpuMs(to)! - cpuMs(from)!);
	return {
		schema: BUILD_RECORD_SCHEMA,
		...(inputs.label === undefined ? {} : { label: inputs.label }),
		ok: trace.ok,
		...(trace.mode === undefined ? {} : { mode: trace.mode }),
		argv: trace.argv ?? [],
		clocks: defined({
			buildStartMs: timings.buildStart ?? 0,
			recordsMs: timings.records,
			publishedMs: timings.published,
			exitMs: timings.exit,
			wallMs: inputs.wallMs,
		}),
		cpu: defined({
			totalMs: (trace.resources.userCPUTime + trace.resources.systemCPUTime) / 1000,
			throughRecordsMs: cpuMs(trace.cpu.records),
			buildToRecordsMs: between(trace.cpu.buildStart, trace.cpu.records),
			coordinatorBuildToRecordsMs: between(
				trace.coordinatorCpu.buildStart,
				trace.coordinatorCpu.records,
			),
		}),
		memory: defined({
			// `maxRSS` is in kilobytes on every platform.
			peakRssBytes: trace.resources.maxRSS * 1024,
			peakHeapUsedBytes: largest((stage) => stage.heapUsedBytes),
			peakExternalBytes: largest((stage) => stage.externalBytes),
		}),
		stages,
		jobs,
		criticalPath: criticalPath(trace.jobs),
		bytes: defined({
			sourceRead: counters.sourceBytesRead ?? 0,
			recordsRead: counters.recordBytesRead ?? 0,
			cachedObjectsRead: counters.cachedObjectBytesRead ?? 0,
			linkInputs: counters.linkInputBytes ?? 0,
			output: counters.outputBytes ?? 0,
			hashed: counters.bytesHashed ?? 0,
			patchWritten: counters.patchBytesWritten ?? 0,
			jobRequests: transport ? sumOf((job) => job.requestBytes) : undefined,
			jobReplies: transport ? sumOf((job) => job.replyBytes) : undefined,
		}),
		counters,
		cache: defined({
			changedInputs: details.changedInputs as ReadonlyArray<string> | undefined,
			dirtyModules: details.dirtyModules as ReadonlyArray<string> | undefined,
			rediscoverBecause: details.rediscoverBecause as string | undefined,
			publication: details.publication,
			damagedRecords: counters.damagedRecords ?? 0,
			staleLocalRecords: counters.staleLocalRecords ?? 0,
			families,
		}),
		output: defined({
			product:
				trace.product === undefined
					? undefined
					: { digest: trace.product.digest, bytes: trace.product.size },
			familiesDigest,
		}),
	};
}
