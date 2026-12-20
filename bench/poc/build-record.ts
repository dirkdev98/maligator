import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { JobSpan } from "../../src/driver/trace.ts";
import { ShapeCheck } from "./manifest.ts";
import { cli, matchesOracle } from "./scaling/harness.ts";
import type { BuildRequest, Expected, TraceDocument } from "./scaling/harness.ts";

/** Version of `BuildRecord`; a reader rejects any other. */
export const BUILD_RECORD_SCHEMA = 1;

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
		/** Retired instructions of the CLI process alone, when the caller measured them. */
		readonly instructionsRetired?: number;
		/** User and system CPU of the CLI and every tool it ran, when measured. */
		readonly withToolsMs?: number;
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
		readonly patchDeclined?: unknown;
		readonly damagedRecords: number;
		readonly staleLocalRecords: number;
		/** Per action, present when the build listed its families (not `--trace-brief`). */
		readonly families?: Readonly<Record<string, number>>;
	};
	readonly output: {
		readonly product?: { readonly digest: string; readonly bytes: number };
		/** Digest of every family's object and text digests, when families were listed. */
		readonly familiesDigest?: string;
		/** Executable runs the caller checked against Node. */
		readonly runs?: ReadonlyArray<{
			readonly args: ReadonlyArray<string>;
			readonly stdoutSha256: string;
			readonly status: number | null;
		}>;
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
	readonly instructionsRetired?: number;
	readonly withToolsMs?: number;
	readonly runs?: ReadonlyArray<{
		readonly args: ReadonlyArray<string>;
		readonly stdout: string;
		readonly status: number | null;
	}>;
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
export function criticalPath(jobs: ReadonlyArray<JobSpan>): CriticalPath {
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
			instructionsRetired: inputs.instructionsRetired,
			withToolsMs: inputs.withToolsMs,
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
			patchDeclined: details.patchDeclined,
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
			runs: inputs.runs?.map((run) => ({
				args: run.args,
				stdoutSha256: sha256(run.stdout),
				status: run.status,
			})),
		}),
	};
}

export function validateBuildRecord(value: unknown, at = "build record"): BuildRecord {
	const check = new ShapeCheck();
	const optionalNumbers = (
		record: Record<string, unknown>,
		keys: ReadonlyArray<string>,
		where: string,
	) => {
		for (const key of keys)
			check.optional(record, key, where, (entry, path) => check.number(entry, path));
	};
	if (check.object(value, at)) {
		const r = value;
		check.oneOf(r.schema, `${at}.schema`, [BUILD_RECORD_SCHEMA]);
		check.optional(r, "label", at, (entry, path) => check.string(entry, path));
		check.boolean(r.ok, `${at}.ok`);
		check.optional(r, "mode", at, (entry, path) => check.string(entry, path));
		check.array(r.argv, `${at}.argv`, (entry, path) => check.string(entry, path));
		if (check.object(r.clocks, `${at}.clocks`)) {
			check.number(r.clocks.buildStartMs, `${at}.clocks.buildStartMs`);
			optionalNumbers(
				r.clocks,
				["recordsMs", "publishedMs", "exitMs", "wallMs"],
				`${at}.clocks`,
			);
		}
		if (check.object(r.cpu, `${at}.cpu`)) {
			check.number(r.cpu.totalMs, `${at}.cpu.totalMs`);
			optionalNumbers(
				r.cpu,
				[
					"throughRecordsMs",
					"buildToRecordsMs",
					"coordinatorBuildToRecordsMs",
					"instructionsRetired",
					"withToolsMs",
				],
				`${at}.cpu`,
			);
		}
		if (check.object(r.memory, `${at}.memory`)) {
			check.number(r.memory.peakRssBytes, `${at}.memory.peakRssBytes`);
			optionalNumbers(
				r.memory,
				["peakHeapUsedBytes", "peakExternalBytes"],
				`${at}.memory`,
			);
		}
		check.array(r.stages, `${at}.stages`, (entry, path) => {
			if (!check.object(entry, path)) return;
			check.string(entry.name, `${path}.name`);
			check.number(entry.startMs, `${path}.startMs`);
			check.number(entry.wallMs, `${path}.wallMs`);
			optionalNumbers(
				entry,
				[
					"cpuMs",
					"coordinatorCpuMs",
					"rssBytes",
					"maxRssBytes",
					"heapUsedBytes",
					"externalBytes",
				],
				path,
			);
		});
		check.array(r.jobs, `${at}.jobs`, (entry, path) => {
			if (!check.object(entry, path)) return;
			check.number(entry.id, `${path}.id`);
			check.string(entry.type, `${path}.type`);
			check.string(entry.module, `${path}.module`);
			check.number(entry.generation, `${path}.generation`);
			check.number(entry.readyMs, `${path}.readyMs`);
			optionalNumbers(
				entry,
				[
					"parent",
					"participant",
					"startedMs",
					"finishedMs",
					"cpuMs",
					"requestBytes",
					"replyBytes",
				],
				path,
			);
		});
		if (check.object(r.criticalPath, `${at}.criticalPath`)) {
			check.array(r.criticalPath.jobIds, `${at}.criticalPath.jobIds`, (entry, path) =>
				check.number(entry, path),
			);
			check.number(r.criticalPath.busyMs, `${at}.criticalPath.busyMs`);
		}
		if (check.object(r.bytes, `${at}.bytes`)) {
			for (const key of [
				"sourceRead",
				"recordsRead",
				"cachedObjectsRead",
				"linkInputs",
				"output",
				"hashed",
				"patchWritten",
			])
				check.number(r.bytes[key], `${at}.bytes.${key}`);
			optionalNumbers(r.bytes, ["jobRequests", "jobReplies"], `${at}.bytes`);
		}
		if (check.object(r.counters, `${at}.counters`))
			for (const [key, entry] of Object.entries(r.counters))
				check.number(entry, `${at}.counters.${key}`);
		if (check.object(r.cache, `${at}.cache`)) {
			check.number(r.cache.damagedRecords, `${at}.cache.damagedRecords`);
			check.number(r.cache.staleLocalRecords, `${at}.cache.staleLocalRecords`);
			for (const key of ["changedInputs", "dirtyModules"])
				check.optional(r.cache, key, `${at}.cache`, (entry, path) =>
					check.array(entry, path, (item, itemPath) => check.string(item, itemPath)),
				);
			check.optional(r.cache, "rediscoverBecause", `${at}.cache`, (entry, path) =>
				check.string(entry, path),
			);
		}
		if (check.object(r.output, `${at}.output`)) {
			check.optional(r.output, "product", `${at}.output`, (entry, path) => {
				if (!check.object(entry, path)) return;
				check.string(entry.digest, `${path}.digest`);
				check.number(entry.bytes, `${path}.bytes`);
			});
			check.optional(r.output, "familiesDigest", `${at}.output`, (entry, path) =>
				check.string(entry, path),
			);
			check.optional(r.output, "runs", `${at}.output`, (entry, path) =>
				check.array(entry, path, (run, runPath) => {
					if (!check.object(run, runPath)) return;
					check.string(run.stdoutSha256, `${runPath}.stdoutSha256`);
				}),
			);
		}
	}
	check.throwIfInvalid(at);
	return value as BuildRecord;
}

export interface RecordedBuild {
	readonly trace: TraceDocument;
	readonly record: BuildRecord;
}

/**
 * Runs one build in a new CLI process with `--trace` and returns its record. On
 * macOS it runs under `time -l`, which adds the CLI's retired instructions and the
 * CPU of the tools it ran; contention on a shared machine distorts both less than
 * time. With `expected`, the executable must print what Node printed.
 */
export function recordedBuild(
	request: BuildRequest & {
		readonly label: string;
		readonly expected?: ReadonlyArray<Expected>;
		/** List every family in the trace; reading reused modules' records costs time. */
		readonly families?: boolean;
	},
): RecordedBuild {
	rmSync(request.traceFile, { force: true });
	const argv = [
		cli,
		"build",
		request.entry,
		"-o",
		request.output,
		"--pack",
		request.pack,
		"--store",
		request.store,
		"--trace",
		request.traceFile,
		...(request.families ? [] : ["--trace-brief"]),
		...(request.args ?? []),
	];
	const timed = process.platform === "darwin";
	const started = performance.now();
	const result = timed
		? spawnSync("/usr/bin/time", ["-l", process.execPath, ...argv], { encoding: "utf8" })
		: spawnSync(process.execPath, argv, { encoding: "utf8" });
	const wallMs = performance.now() - started;
	if (result.status !== 0 || !existsSync(request.traceFile))
		throw new Error(
			`${request.label}: build failed (${result.status}):\n${result.stderr}`,
		);
	const trace = JSON.parse(readFileSync(request.traceFile, "utf8")) as TraceDocument;
	if (request.expected) {
		const check = matchesOracle(request.output, request.expected);
		if (!check.ok)
			throw new Error(
				`${request.label}: executable differs from Node: ${JSON.stringify(check.mismatches)}`,
			);
	}
	const instructions = /(\d+)\s+instructions retired/.exec(result.stderr)?.[1];
	const times = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/.exec(result.stderr);
	const record = validateBuildRecord(
		buildRecord(trace, {
			label: request.label,
			wallMs,
			...(instructions === undefined
				? {}
				: { instructionsRetired: Number(instructions) }),
			...(times === null
				? {}
				: { withToolsMs: (Number(times[2]) + Number(times[3])) * 1000 }),
			...(request.expected ? { runs: request.expected } : {}),
		}),
	);
	return { trace, record };
}
