import { spawnSync } from "node:child_process";
import { constants } from "node:fs";
import {
	accessSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { writeResult } from "../manifest.ts";
import {
	cliBuild,
	epochNow,
	median,
	percentile,
	requireBuild,
	round,
	WatchProcess,
} from "../scaling/harness.ts";
import type { WatchMessage } from "../scaling/harness.ts";
import {
	captureModule,
	captureSource,
	checkProduct,
	compilerFingerprint,
	editModule,
	fixture,
	growthExpression,
	setup,
	watchParitySample,
} from "./fixture.ts";

const warmups = 4;
const sampleEvery = 20;
const targetP95Ms = 100;
const retentionEdits = 100;
/** Edits before the memory of the session counts as its plateau. */
const plateauEdits = 20;
const retentionBudget = 1.1;
const eventTimeoutMs = 30_000;
/**
 * Time between a result and the next edit, as someone who types leaves. The session
 * uses it to store the edit and prepare the next one, on the thread that hears of files.
 */
const pauseMs = 250;

type Program = ReturnType<typeof fixture>;
interface Edit {
	readonly file: string;
	readonly text?: string;
}
interface EditClass {
	readonly name: string;
	/** Without one, the class rebuilds the callers that hold a copy of the edited function. */
	readonly medianBudgetMs?: number;
	/** Writes the next edit as soon as a result is out. */
	readonly backToBack?: boolean;
	readonly edit: (program: Program, index: number) => Edit;
}
/** B3's allowance per part of the clock, in milliseconds. */
const ALLOWANCES = {
	delivery: 5,
	discovery: 5,
	facts: 10,
	code: 5,
	layout: 5,
	writing: 20,
} as const;
type Part = keyof typeof ALLOWANCES | "other";

interface WatchSample {
	readonly generation: number | undefined;
	readonly mode: string | undefined;
	/** `patch`, `link` or `kept` for a build; `settled` when no build ran. */
	readonly publication: string;
	readonly latencyMs: number;
	readonly deliveryMs: number;
	readonly buildMs: number;
	readonly parts: Record<Part, number>;
	readonly linkJobs: number;
	readonly fallback: boolean;
	readonly fallbackReason: string | undefined;
	readonly lowerings: number | undefined;
	readonly emissions: number | undefined;
	readonly moduleVisits: number | undefined;
	parity?: ReturnType<typeof checkProduct>;
}
const classes: ReadonlyArray<EditClass> = [
	{
		name: "equal-size private edit",
		medianBudgetMs: 50,
		edit: (program, index) => ({
			file: program.module,
			text: program.moduleSource(`return n + ${1001 + index};`),
		}),
	},
	{
		name: "private edits back to back",
		backToBack: true,
		edit: (program, index) => ({
			file: program.module,
			text: program.moduleSource(`return n + ${3001 + index};`),
		}),
	},
	{
		name: "growth",
		medianBudgetMs: 50,
		edit: (program, index) => ({
			file: program.module,
			text: program.moduleSource(growthExpression(index + 1)),
		}),
	},
	{
		name: "capture move",
		medianBudgetMs: 50,
		edit: (program, index) => ({
			file: program.pair,
			text: captureSource(index % 2 === 0, index + 1),
		}),
	},
	{
		name: "inlined callee",
		edit: (program, index) => ({
			file: program.module,
			text: program.moduleSource(undefined, false, 4 + index),
		}),
	},
	{
		name: "no-change notification",
		medianBudgetMs: 5,
		edit: (program) => ({ file: program.module }),
	},
];

const {
	manifest,
	scratch,
	pack,
	driver,
	samples: edits,
	compilerSha256,
} = setup("watch", { option: "edits", standard: 200 });
const output = path.join(scratch, "watch", "app");
const store = path.join(scratch, "watch", "store");
let fixtureEvidence: Program["fixtureEvidence"] | undefined;
let initial:
	| { generation: number | undefined; parity: ReturnType<typeof checkProduct> }
	| undefined;
let failure: string | undefined;
let retention: Awaited<ReturnType<typeof retained>> | undefined;
let activeCase = "initial watch build";
const results: Array<{
	scenario: EditClass;
	warmup: Array<WatchSample>;
	samples: Array<WatchSample>;
	diagnostics: {
		before?: ReturnType<typeof diagnostic>;
		first?: ReturnType<typeof diagnostic>;
		after?: ReturnType<typeof diagnostic>;
	};
}> = [];

function apply({ file, text }: Edit) {
	if (text === undefined) {
		const stat = statSync(file);
		utimesSync(file, stat.atime, new Date(stat.mtimeMs + 1000));
	} else {
		// The same-directory staging file is invisible to the CLI's source-event filter.
		const staged = `${file}.tmp`;
		writeFileSync(staged, text);
		renameSync(staged, file);
	}
}

async function editAndWait(watcher: WatchProcess, edit: Edit): Promise<WatchSample> {
	const cursor = watcher.messages.length;
	const beforeWrite = epochNow();
	apply(edit);
	const writtenAt = epochNow();
	const changed = edit.text !== undefined;
	// A build or settle can also answer a late duplicate of the previous edit's event,
	// which makes its trigger start before this write; it answers this edit when it
	// started after the write began.
	const startedAfterWrite = (message: WatchMessage) =>
		message.type === "settled"
			? (message.settledAt as number) >= beforeWrite
			: (message.timings as { timeOrigin: number; buildStart: number }).buildStart +
					(message.timings as { timeOrigin: number }).timeOrigin >=
				beforeWrite;
	const report = await watcher.next(
		(message) => {
			const trigger = message.trigger;
			if (
				(message.type !== "build" && message.type !== "settled") ||
				// An idle rescan can notice the write before its event arrives.
				(trigger?.reason !== "event" && trigger?.reason !== "rescan") ||
				!trigger.events.includes(edit.file) ||
				!startedAfterWrite(message)
			)
				return false;
			if (message.type === "settled") return !changed;
			if (!message.ok) return true;
			return changed
				? (message.changedInputs as ReadonlyArray<string> | undefined)?.includes(
						edit.file,
					) === true
				: message.mode === "unchanged";
		},
		cursor,
		eventTimeoutMs,
	);
	if (report?.type === "settled") {
		const settledAt = report.settledAt as number;
		const deliveryMs = Math.max(0, report.trigger!.firstEventAt - writtenAt);
		return {
			generation: report.generation,
			mode: undefined,
			publication: "settled",
			latencyMs: settledAt - writtenAt,
			deliveryMs,
			buildMs: settledAt - report.trigger!.firstEventAt,
			parts: {
				...zeroParts(),
				delivery: deliveryMs,
				other: settledAt - report.trigger!.firstEventAt,
			},
			linkJobs: 0,
			fallback: false,
			fallbackReason: undefined,
			lowerings: undefined,
			emissions: undefined,
			moduleVisits: undefined,
		};
	}
	if (!report?.ok || !report.trigger || report.publishedAt === undefined) {
		const recent = watcher.messages.slice(cursor).slice(-2);
		throw new Error(
			`watch event did not produce the expected generation: ${JSON.stringify(recent)}`,
		);
	}
	const linkJobs = report.counters?.linkJobs;
	if (linkJobs === undefined) throw new Error("watch omitted the linkJobs counter");
	accessSync(output, constants.X_OK);
	const publication = report.publication as { path: string } | undefined;
	return {
		generation: report.generation,
		mode: report.mode,
		publication: publication?.path ?? "unchanged",
		latencyMs: report.publishedAt - writtenAt,
		deliveryMs: Math.max(0, report.trigger.firstEventAt - writtenAt),
		buildMs: report.publishedAt - Math.max(report.trigger.firstEventAt, writtenAt),
		parts: partsOf(report, writtenAt),
		linkJobs,
		fallback: linkJobs > 0,
		fallbackReason: (report.publication as { because?: string } | undefined)?.because,
		lowerings: report.counters?.lowerings,
		emissions: report.counters?.emissions,
		moduleVisits: report.counters?.moduleVisits,
	};
}

function zeroParts(): Record<Part, number> {
	return {
		delivery: 0,
		discovery: 0,
		facts: 0,
		code: 0,
		layout: 0,
		writing: 0,
		other: 0,
	};
}

/**
 * Splits the clock into B3's parts by build stage. Writing ends at the published
 * mark, so the records persisted after it stay off the clock; whatever no stage
 * covers, such as waiting for the event loop, counts as other. A trigger that began
 * with a late event from before the write counts no delivery time.
 */
function partsOf(report: WatchMessage, writtenAt: number): Record<Part, number> {
	const timings = report.timings as { timeOrigin: number; published: number };
	const stages = (report.stages ?? []) as ReadonlyArray<{
		name: string;
		startMs: number;
		endMs: number;
	}>;
	const parts = zeroParts();
	const partOf: Record<string, Part> = {
		identity: "discovery",
		pack: "discovery",
		head: "discovery",
		"validate-inputs": "discovery",
		"validate-resolutions": "discovery",
		"verify-product": "discovery",
		discover: "discovery",
		"refresh-constants": "facts",
		emit: "code",
		buckets: "layout",
		"verify-archives": "layout",
		release: "layout",
		"model-image": "layout",
		"patch-plan": "layout",
		"reclaim-staging": "writing",
		link: "writing",
		patch: "writing",
	};
	for (const stage of stages) {
		const part = partOf[stage.name];
		if (part) parts[part] += stage.endMs - stage.startMs;
		else if (stage.name === "publish")
			parts.writing += Math.max(
				0,
				Math.min(stage.endMs, timings.published) - stage.startMs,
			);
	}
	parts.delivery = Math.max(0, report.trigger!.firstEventAt - writtenAt);
	const total = report.publishedAt! - writtenAt;
	const covered = Object.values(parts).reduce((sum, value) => sum + value, 0);
	parts.other = Math.max(0, total - covered);
	return parts;
}

function diagnostic(program: Program) {
	const result = cliBuild({
		entry: program.entry,
		output: path.join(scratch, "diagnostic", "app"),
		store: path.join(scratch, "diagnostic", "store"),
		pack,
		traceFile: path.join(scratch, "diagnostic", "trace.json"),
	});
	const trace = requireBuild("watch edit shape", result);
	const privateStep = trace.families.find(({ id }) => id === `${editModule}#privateStep`);
	const sibling = trace.families.find(({ id }) => id === `${captureModule}#pair/g`);
	return {
		privateTextBytes: privateStep?.textSize,
		privateTextDigest: privateStep?.text,
		siblingTextDigest: sibling?.text,
		moduleSourceBytes: statSync(program.module).size,
	};
}

/** Memory the process holds, with what macOS compressed or swapped out. */
function footprintBytes(pid: number): number {
	const { stdout } = spawnSync("footprint", ["-f", "bytes", "-p", String(pid)], {
		encoding: "utf8",
	});
	const bytes = Number(/Footprint: (\d+) B/.exec(stdout)?.[1]);
	if (!Number.isFinite(bytes)) throw new Error(`footprint measured nothing for ${pid}`);
	return bytes;
}

/**
 * Alternates one private function between two bodies. Both versions stay in the store,
 * so memory that keeps growing belongs to the session and not to new records.
 */
async function retained(watcher: WatchProcess, program: Program) {
	const samples: Array<number> = [];
	for (let index = 0; index < plateauEdits + retentionEdits; index++) {
		await editAndWait(watcher, {
			file: program.module,
			text: program.moduleSource(index % 2 === 0 ? "return n + 7;" : "return n + 8;"),
		});
		samples.push(footprintBytes(watcher.pid));
	}
	// The host collects garbage and returns pages once the session is idle.
	await pause(3_000);
	const settledBytes = footprintBytes(watcher.pid);
	const plateauBytes = median(samples.slice(plateauEdits / 2, plateauEdits));
	const parity = checkProduct(program.entry, output);
	return {
		edits: retentionEdits,
		plateauBytes,
		settledBytes,
		ratio: round(settledBytes / plateauBytes, 3),
		withinBudget: settledBytes <= retentionBudget * plateauBytes,
		parity,
		samples,
	};
}

try {
	const program = fixture(scratch);
	fixtureEvidence = program.fixtureEvidence;
	writeFileSync(program.module, program.moduleSource());
	writeFileSync(program.pair, captureSource());
	const watcher = new WatchProcess({
		entry: program.entry,
		output,
		store,
		pack,
		driver,
	});
	try {
		const built = await watcher.build(0, 120_000);
		if (!built.ok) throw new Error(JSON.stringify(built));
		initial = {
			generation: built.generation,
			parity: checkProduct(program.entry, output),
		};
		if (!initial.parity.ok) throw new Error("watch initial executable differs from Node");
		for (const scenario of classes) {
			activeCase = scenario.name;
			console.log(`watch ${scenario.name}: ${warmups} warmups, ${edits} edits`);
			const row: (typeof results)[number] = {
				scenario,
				warmup: [],
				samples: [],
				diagnostics: {},
			};
			results.push(row);
			const seen = new Set<string>();
			for (let index = 0; index < warmups + edits; index++) {
				activeCase = `${scenario.name} ${index < warmups ? "warmup" : "edit"} ${index < warmups ? index + 1 : index - warmups + 1}`;
				const edit = scenario.edit(program, index);
				if (edit.text !== undefined) {
					if (seen.has(edit.text) || readFileSync(edit.file, "utf8") === edit.text)
						throw new Error("changed edit repeated a source version");
					seen.add(edit.text);
				}
				if (!scenario.backToBack) await pause(pauseMs);
				const sample = await editAndWait(watcher, edit);
				if (index < warmups) {
					row.warmup.push(sample);
					if (index === warmups - 1) row.diagnostics.before = diagnostic(program);
					continue;
				}
				const measured = index - warmups + 1;
				if (measured === 1) row.diagnostics.first = diagnostic(program);
				const parity = watchParitySample(measured, edits, sampleEvery);
				if (parity !== undefined)
					sample.parity = checkProduct(program.entry, output, parity === "full");
				row.samples.push(sample);
				if (measured % 50 === 0)
					console.log(`watch ${scenario.name}: ${measured}/${edits}`);
			}
			row.diagnostics.after = diagnostic(program);
		}
		activeCase = "retention";
		console.log(`watch retention: ${retentionEdits} alternating edits`);
		retention = await retained(watcher, program);
	} finally {
		await watcher.quit();
	}
} catch (error) {
	failure = `${activeCase}: ${String(error)}`;
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

const summary = results.map(({ scenario, warmup, samples, diagnostics }) => {
	const latencies = samples.map(({ latencyMs }) => latencyMs);
	const checks = samples.flatMap(({ parity }) => (parity ? [parity] : []));
	const medianMs = median(latencies);
	const p95Ms = percentile(latencies, 0.95);
	const fullRelinks = samples.filter(({ fallback }) => fallback).length;
	const mismatches = checks.filter(({ ok }) => !ok).length;
	const count = (values: ReadonlyArray<string | undefined>) => {
		const counts: Record<string, number> = {};
		for (const value of values)
			if (value !== undefined) counts[value] = (counts[value] ?? 0) + 1;
		return counts;
	};
	const parts = Object.fromEntries(
		(Object.keys(zeroParts()) as Array<Part>).map((part) => {
			const values = samples.map((sample) => sample.parts[part]);
			return [
				part,
				{
					medianMs: round(median(values)),
					p95Ms: round(percentile(values, 0.95)),
					allowanceMs: part === "other" ? null : ALLOWANCES[part],
				},
			];
		}),
	);
	return {
		class: scenario.name,
		edits: samples.length,
		medianMs: round(medianMs),
		p95Ms: round(p95Ms),
		maxMs: latencies.length ? round(Math.max(...latencies)) : null,
		medianBudgetMs: scenario.medianBudgetMs ?? null,
		p95BudgetMs: scenario.medianBudgetMs === undefined ? null : targetP95Ms,
		withinBudget:
			scenario.medianBudgetMs === undefined
				? null
				: samples.length === edits &&
					medianMs <= scenario.medianBudgetMs &&
					p95Ms <= targetP95Ms,
		fallbackRate: samples.length ? fullRelinks / samples.length : null,
		fullRelinks,
		fallbackReasons: count(samples.map(({ fallbackReason }) => fallbackReason)),
		publications: count(samples.map(({ publication }) => publication)),
		parts,
		oracleChecks: checks.length,
		mismatches,
		diagnostics,
		warmup,
		samples,
	};
});
const endingSha256 = compilerFingerprint();
writeResult(manifest, {
	fixture: fixtureEvidence,
	sourceStable: compilerSha256 === endingSha256,
	endingSha256,
	clock:
		"Return from atomic rename or utimes to the CLI's publishedAt mark, or to its settledAt mark for a notification that needed no build. Executability and oracle checks are outside the clock.",
	fallback:
		"The CLI linked with ld instead of patching the previous executable; fallbackReasons counts the reasons it gave.",
	allowances: ALLOWANCES,
	initial,
	classes: summary,
	retention,
	firstFailingCase:
		failure ??
		summary.find((row) => row.withinBudget === false || row.mismatches > 0)?.class,
	failure,
});
for (const row of summary)
	console.log(
		`${row.class}: median ${row.medianMs} ms, p95 ${row.p95Ms} ms, max ${row.maxMs} ms, fallback ${row.fallbackRate}, ${JSON.stringify(row.publications)}`,
	);
if (retention)
	console.log(
		`retention: ${retention.ratio} of the plateau of ${retention.plateauBytes} bytes after ${retention.edits} edits`,
	);
if (failure) console.error(failure);
if (failure || !retention?.parity.ok || summary.some(({ mismatches }) => mismatches > 0))
	process.exitCode = 1;
