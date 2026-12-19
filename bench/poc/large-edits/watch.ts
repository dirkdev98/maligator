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
import {
	captureModule,
	captureSource,
	checkProduct,
	compilerFingerprint,
	editModule,
	fixture,
	growthExpression,
	setup,
} from "./fixture.ts";

const edits = 200;
const warmups = 4;
const sampleEvery = 20;
const targetP95Ms = 100;
const eventTimeoutMs = 30_000;

type Program = ReturnType<typeof fixture>;
interface Edit {
	readonly file: string;
	readonly text?: string;
}
interface EditClass {
	readonly name: string;
	readonly medianBudgetMs: number;
	readonly edit: (program: Program, index: number) => Edit;
}
interface WatchSample {
	readonly generation: number | undefined;
	readonly mode: string | undefined;
	readonly latencyMs: number;
	readonly deliveryMs: number;
	readonly buildMs: number;
	readonly linkJobs: number;
	readonly fallback: boolean;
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
		name: "no-change notification",
		medianBudgetMs: 5,
		edit: (program) => ({ file: program.module }),
	},
];

const { manifest, scratch, pack, compilerSha256 } = setup("watch");
const output = path.join(scratch, "watch", "app");
const store = path.join(scratch, "watch", "store");
let fixtureEvidence: Program["fixtureEvidence"] | undefined;
let initial:
	| { generation: number | undefined; parity: ReturnType<typeof checkProduct> }
	| undefined;
let failure: string | undefined;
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
	const report = await watcher.next(
		(message) => {
			const trigger = message.trigger;
			if (
				message.type !== "build" ||
				trigger?.reason !== "event" ||
				trigger.firstEventAt < beforeWrite ||
				!trigger.events.includes(edit.file)
			)
				return false;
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
	if (!report?.ok || !report.trigger || report.publishedAt === undefined) {
		const recent = watcher.messages.slice(cursor).slice(-2);
		throw new Error(
			`watch event did not produce the expected generation: ${JSON.stringify(recent)}`,
		);
	}
	const linkJobs = report.counters?.linkJobs;
	if (linkJobs === undefined) throw new Error("watch omitted the linkJobs counter");
	accessSync(output, constants.X_OK);
	return {
		generation: report.generation,
		mode: report.mode,
		latencyMs: report.publishedAt - writtenAt,
		deliveryMs: report.trigger.firstEventAt - writtenAt,
		buildMs: report.publishedAt - report.trigger.firstEventAt,
		linkJobs,
		fallback: linkJobs > 0,
		lowerings: report.counters?.lowerings,
		emissions: report.counters?.emissions,
		moduleVisits: report.counters?.moduleVisits,
	};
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
				const sample = await editAndWait(watcher, edit);
				if (index < warmups) {
					row.warmup.push(sample);
					if (index === warmups - 1) row.diagnostics.before = diagnostic(program);
					continue;
				}
				const measured = index - warmups + 1;
				if (measured === 1) row.diagnostics.first = diagnostic(program);
				if (measured === 1 || measured % sampleEvery === 0)
					sample.parity = checkProduct(
						program.entry,
						output,
						measured === 1 || measured === edits,
					);
				row.samples.push(sample);
				if (measured % 50 === 0)
					console.log(`watch ${scenario.name}: ${measured}/${edits}`);
			}
			row.diagnostics.after = diagnostic(program);
		}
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
	return {
		class: scenario.name,
		edits: samples.length,
		medianMs: round(medianMs),
		p95Ms: round(p95Ms),
		maxMs: latencies.length ? round(Math.max(...latencies)) : null,
		medianBudgetMs: scenario.medianBudgetMs,
		p95BudgetMs: targetP95Ms,
		withinBudget:
			samples.length === edits &&
			medianMs <= scenario.medianBudgetMs &&
			p95Ms <= targetP95Ms,
		fallbackRate: samples.length ? fullRelinks / samples.length : null,
		fullRelinks,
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
		"Return from atomic rename or utimes to the CLI's publishedAt mark. Executability and oracle checks are outside the clock.",
	fallback:
		"The CLI recorded a full link. Every full rebuild also uses this linker path.",
	initial,
	classes: summary,
	firstFailingCase:
		failure ?? summary.find((row) => !row.withinBudget || row.mismatches > 0)?.class,
	failure,
});
if (failure) console.error(failure);
if (failure || summary.some(({ mismatches }) => mismatches > 0)) process.exitCode = 1;
