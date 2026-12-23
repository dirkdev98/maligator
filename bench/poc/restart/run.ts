import {
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { decodeRecord, sha256 } from "../../../src/store/store.ts";
import { buildRecord } from "../build-record.ts";
import { captureRunManifest, writeResult } from "../manifest.ts";
import { DEFAULT_GRAPH, editLeaf, leafConstants, writeGraph } from "../scaling/graph.ts";
import type { GeneratedGraph, GraphOptions, LeafLocation } from "../scaling/graph.ts";
import {
	cliBuild,
	epochNow,
	matchesOracle,
	median,
	numberList,
	oracle,
	percentile,
	resolvePack,
	round,
	scratchDirectory,
	WatchProcess,
} from "../scaling/harness.ts";
import type { CliBuild, TraceDocument, WatchMessage } from "../scaling/harness.ts";
import { semanticChecks } from "./semantic.ts";

/**
 * PoC section 4: does reuse survive a restart? Every build is a new CLI process
 * on a persistent store, checked against Node and against an independent clean
 * build in a separate store.
 *
 *   node bench/poc/restart/run.ts [--sizes 256,1024,4096] [--sequence-size 4096]
 *     [--repeats 3] [--edits 5] [--watch-edits 20] [--terms 4]
 *     [--sections restart,recovery,semantic,watch,sequences] [--pack <pack.json>]
 *
 * - restart: unchanged, missing executable and a private leaf edit at every size.
 * - semantic: a capture moved to another closure slot and an imported constant
 *   redirected to another definition, with a slot-blind test double (semantic.ts).
 * - recovery: a same-size edit with its timestamp restored, a newly added nearer
 *   package.json, corrupt head, module record and bucket, interrupted publication.
 * - watch: edit-to-publish latency of a resident `watch` per edit class, a lost
 *   event, and a duplicated reply from the previous generation.
 * - sequences: cold build, unchanged, missing executable and `--edits` leaf edits,
 *   each in a new process, for persistence off, keys and full with the automatic
 *   policy, and for 1 and 4 slots with persistence off and full.
 *
 * Times are taken on a shared laptop and are indicative.
 */

const { values } = parseArgs({
	options: {
		pack: { type: "string" },
		sizes: { type: "string", default: "256,1024,4096" },
		"sequence-size": { type: "string", default: "4096" },
		terms: { type: "string", default: String(DEFAULT_GRAPH.terms) },
		modules: { type: "string", default: String(DEFAULT_GRAPH.modules) },
		repeats: { type: "string", default: "3" },
		edits: { type: "string", default: "5" },
		"watch-edits": { type: "string", default: "20" },
		sections: { type: "string", default: "restart,recovery,semantic,watch,sequences" },
	},
});

const INPUTS = [["7"], ["-3"]];
const BUDGETS = {
	unchangedMs: 100,
	missingProductMs: 400,
	privateEditMs: 500,
	coldPlusFiveEditsMs: 7000,
	watchMedianMs: 50,
	watchP95Ms: 100,
	coldPersistenceExtra: 0.03,
	replayShare: 0.25,
};
const COUNTERS = [
	"sourceChecks",
	"sourceBytesRead",
	"changedFiles",
	"bodyOpens",
	"parses",
	"bodyLoads",
	"lowerings",
	"moduleVisits",
	"modulesReopened",
	"familyVisits",
	"nodesCreated",
	"importEdgesCopied",
	"linkOrderEntries",
	"indexRebuilds",
	"indexUpdates",
	"programSolves",
	"solverVisits",
	"emissions",
	"objectsChanged",
	"workerLaunches",
	"linkJobs",
	"linkInputs",
	"linkInputBytes",
	"outputBytes",
	"recordReads",
	"recordBytesRead",
	"damagedRecords",
	"recordWrites",
	"segmentReads",
	"segmentBytesRead",
	"cachedObjectReads",
	"cachedObjectBytesRead",
	"bucketsAssembled",
	"bucketsReused",
	"linkInputsVerified",
	"linkInputBytesVerified",
	"linkInputsTrusted",
	"linkInputBytesTrusted",
	"productBytesHashed",
	"productBytesTrusted",
	"bytesHashed",
] as const;

const pack = resolvePack(values.pack);
const sections = new Set(values.sections.split(","));
const terms = Number(values.terms);
const modules = Number(values.modules);
const repeats = Number(values.repeats);
const editCount = Number(values.edits);
const watchEdits = Number(values["watch-edits"]);
const manifest = captureRunManifest(
	"restart",
	{
		sizes: values.sizes,
		sequenceSize: values["sequence-size"],
		terms,
		modules,
		repeats,
		edits: editCount,
		watchEdits,
		sections: [...sections],
		budgets: BUDGETS,
	},
	{ pack },
);

interface Workspace {
	readonly root: string;
	readonly graph: GeneratedGraph;
	readonly options: GraphOptions;
	readonly store: string;
	readonly output: string;
	readonly edits: LeafEditor;
}

function workspace(name: string, leaves: number): Workspace {
	const root = path.join(scratch, name);
	const options: GraphOptions = { leaves, modules, variant: "wide", terms };
	const graph = writeGraph(path.join(root, "graph"), options);
	return {
		root,
		graph,
		options,
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
		edits: new LeafEditor(graph, options),
	};
}

/**
 * Unique private-leaf edits: every edit rewrites a leaf no earlier edit touched,
 * stepping through modules, so no edit can be satisfied by an earlier record.
 */
class LeafEditor {
	readonly #graph: GeneratedGraph;
	readonly #options: GraphOptions;
	#next = 0;

	constructor(graph: GeneratedGraph, options: GraphOptions) {
		this.#graph = graph;
		this.#options = options;
	}

	#leaf(): LeafLocation {
		const count = this.#graph.leaves.length;
		// An odd stride visits every leaf of a power-of-two graph once, spread over modules.
		const stride = (Math.floor(count * 0.618) | 1) % count || 1;
		return this.#graph.leaves[(this.#next++ * stride) % count]!;
	}

	/** Changes one constant without changing the file size. */
	sameSize(): LeafLocation {
		const leaf = this.#leaf();
		const values = leafConstants(this.#options, leaf);
		const offset = values[0]!;
		values[0] =
			offset < 10
				? (offset + 1 + (this.#next % 9)) % 10
				: 10 + ((offset - 9 + (this.#next % 89)) % 90);
		editLeaf(this.#graph, leaf, values);
		return leaf;
	}

	/** Adds a term, so the leaf's body and the file grow. */
	grow(): LeafLocation {
		const leaf = this.#leaf();
		editLeaf(this.#graph, leaf, [
			...leafConstants(this.#options, leaf),
			1 + (this.#next % 9),
		]);
		return leaf;
	}

	/** Changes the entry's first weight: the entry's own families change, no leaf does. */
	entry(unique: number): string {
		const file = this.#graph.entry;
		const text = readFileSync(file, "utf8").replace(
			/s0\(n\) \* \d+/,
			`s0(n) * ${unique + 2}`,
		);
		writeFileSync(file, text);
		return file;
	}
}

function run(ws: Workspace, label: string, args: ReadonlyArray<string> = []): CliBuild {
	return cliBuild({
		entry: ws.graph.entry,
		output: ws.output,
		store: ws.store,
		pack,
		traceFile: path.join(ws.root, "trace.json"),
		args: ["--trace-brief", ...args],
	});
}

function ok(label: string, build: CliBuild): TraceDocument {
	if (build.status !== 0 || !build.trace?.ok)
		throw new Error(`${label}: build failed (${build.status}):\n${build.stderr}`);
	return build.trace;
}

function matchesNode(ws: Workspace): boolean {
	return matchesOracle(ws.output, oracle(ws.graph.entry, INPUTS)).ok;
}

/** The step's counters, plus its whole build record unless `withRecord` is false. */
function step(build: CliBuild, withRecord = true) {
	const trace = build.trace;
	const stage = (name: string) =>
		trace?.stages
			.filter((entry) => entry.name === name)
			.reduce((sum, entry) => sum + entry.endMs - entry.startMs, 0);
	return {
		status: build.status,
		mode: trace?.mode,
		wallMs: round(build.wallMs),
		/** From build start to the end of the CLI, without Node startup and module loading. */
		buildMs:
			trace?.timings.exit === undefined
				? undefined
				: round(trace.timings.exit - trace.timings.buildStart!),
		recordsMs:
			trace?.timings.records === undefined ? undefined : round(trace.timings.records),
		validateInputsMs: round(
			(stage("validate-inputs") ?? 0) + (stage("validate-resolutions") ?? 0),
			2,
		),
		counters: Object.fromEntries(
			COUNTERS.map((name) => [name, trace?.counters[name] ?? 0]),
		),
		changedInputs: trace?.details.changedInputs,
		rediscoverBecause: trace?.details.rediscoverBecause,
		...(withRecord && trace !== undefined
			? { record: buildRecord(trace, { wallMs: build.wallMs }) }
			: {}),
	};
}

const outputBytes = (ws: Workspace) =>
	existsSync(ws.output) ? sha256(readFileSync(ws.output)) : undefined;

/** A clean build of the same sources in its own store; the same file name keeps signatures comparable. */
function independentClean(ws: Workspace) {
	const clean: Workspace = {
		...ws,
		root: path.join(ws.root, "clean"),
		store: path.join(ws.root, "clean", "store"),
		output: path.join(ws.root, "clean", "out", path.basename(ws.output)),
	};
	const build = run(clean, "clean");
	ok("independent clean build", build);
	const result = { ...step(build), identical: outputBytes(clean) === outputBytes(ws) };
	rmSync(clean.root, { recursive: true, force: true });
	return result;
}

function restartSection(leaves: number) {
	const ws = workspace(`restart-${leaves}`, leaves);
	try {
		const cold = run(ws, "cold");
		ok("cold", cold);
		const coldBytes = outputBytes(ws);
		const unchanged = run(ws, "unchanged");
		ok("unchanged", unchanged);
		rmSync(ws.output);
		const missing = run(ws, "missing");
		ok("missing executable", missing);
		const relinkedBytes = outputBytes(ws);
		const leaf = ws.edits.sameSize();
		const edit = run(ws, "private edit");
		ok("private edit", edit);
		const families = ws.graph.leaves.filter((entry) => entry.file === leaf.file).length;
		const result = {
			leaves,
			cold: step(cold),
			unchanged: {
				...step(unchanged),
				checks: {
					zeroWork:
						unchanged.trace!.mode === "unchanged" &&
						["bodyOpens", "workerLaunches", "emissions", "linkJobs"].every(
							(name) => unchanged.trace!.counters[name] === 0,
						),
				},
			},
			missingExecutable: {
				...step(missing),
				checks: {
					zeroEmissions: missing.trace!.counters.emissions === 0,
					sameBytes: relinkedBytes === coldBytes,
				},
			},
			privateEdit: {
				leaf,
				leavesInModule: families,
				...step(edit),
				checks: {
					matchesNode: matchesNode(ws),
					oneFamilyEmitted: edit.trace!.counters.emissions === 1,
					oneFamilyLowered: edit.trace!.counters.lowerings === 1,
					noUnrelatedBodyLoads: edit.trace!.counters.bodyLoads === 1,
					oneObjectChanged: edit.trace!.counters.objectsChanged === 1,
					noFullGraphWalk: (edit.trace!.counters.moduleVisits ?? 0) === 0,
					noGraphReconstruction:
						edit.trace!.counters.nodesCreated === 1 &&
						edit.trace!.counters.importEdgesCopied === 0 &&
						edit.trace!.counters.linkOrderEntries === 0 &&
						edit.trace!.counters.indexRebuilds === 0,
				},
			},
			independentClean: independentClean(ws),
		};
		process.stdout.write(
			`restart ${leaves}: unchanged ${result.unchanged.wallMs} ms ${JSON.stringify(result.unchanged.checks)}, missing ${result.missingExecutable.wallMs} ms ${JSON.stringify(result.missingExecutable.checks)}, edit ${result.privateEdit.wallMs} ms emitted ${result.privateEdit.counters.emissions}/${families + 2} lowered ${result.privateEdit.counters.lowerings} bodyLoads ${result.privateEdit.counters.bodyLoads} validate ${result.privateEdit.validateInputsMs} ms ${JSON.stringify(result.privateEdit.checks)}, clean identical ${result.independentClean.identical}\n`,
		);
		return result;
	} finally {
		rmSync(ws.root, { recursive: true, force: true });
	}
}

function recordFiles(ws: Workspace, kind: string): Array<string> {
	const directory = path.join(ws.store, "records", kind);
	return existsSync(directory)
		? readdirSync(directory).map((file) => path.join(directory, file))
		: [];
}

function stagingLeftovers(ws: Workspace): Array<string> {
	const name = path.basename(ws.output);
	return readdirSync(path.dirname(ws.output)).filter((entry) =>
		entry.startsWith(`.${name}.`),
	);
}

function recoverySection(leaves: number) {
	const ws = workspace(`recovery-${leaves}`, leaves);
	const results: Record<string, unknown> = {};
	try {
		ok("cold", run(ws, "cold"));

		// A same-size edit whose timestamps are put back: only the bytes tell.
		{
			const files = ws.graph.files.map((file) => path.join(ws.graph.root, file));
			const before = new Map(
				files.map((file) => [file, { stat: statSync(file), bytes: readFileSync(file) }]),
			);
			const leaf = ws.edits.sameSize();
			const file = path.join(ws.graph.root, leaf.file);
			const original = before.get(file)!;
			utimesSync(file, original.stat.atimeMs / 1000, original.stat.mtimeMs / 1000);
			const after = statSync(file);
			const edited = readFileSync(file);
			const build = run(ws, "timestamp restored");
			ok("timestamp restored", build);
			results.sameSizeEditTimestampRestored = {
				...step(build),
				checks: {
					// Timestamps survive a round trip through `utimes` to the millisecond, not below.
					sizeAndMtimeUnchanged:
						after.size === original.stat.size &&
						Math.trunc(after.mtimeMs) === Math.trunc(original.stat.mtimeMs),
					bytesChanged: !edited.equals(original.bytes),
					rebuilt: (build.trace!.counters.emissions ?? 0) > 0,
					matchesNode: matchesNode(ws),
				},
			};
		}

		// A nearer package.json with the same module type: new input, same program.
		const nearer = path.join(ws.graph.root, "lib", "package.json");
		{
			const before = outputBytes(ws);
			writeFileSync(nearer, '{ "type": "module" }\n');
			const build = run(ws, "nearer package.json");
			ok("nearer package.json", build);
			results.newNearerPackageJson = {
				...step(build),
				checks: {
					noticed:
						(
							build.trace!.details.rediscoverBecause as Array<string> | undefined
						)?.includes(nearer) === true,
					sameExecutable: outputBytes(ws) === before,
					matchesNode: matchesNode(ws),
				},
			};
		}

		// Changing it to CommonJS makes `export` invalid, for Node and for the build.
		{
			const before = outputBytes(ws);
			writeFileSync(nearer, '{ "type": "commonjs" }\n');
			const node = oracle(ws.graph.entry, [["7"]])[0]!;
			const build = run(ws, "commonjs package.json");
			results.commonJsPackageJson = {
				...step(build),
				diagnostics: build.trace?.diagnostics?.slice(0, 3),
				checks: {
					nodeFails: node.status !== 0,
					buildFails: build.status === 1,
					previousExecutableKept: outputBytes(ws) === before,
				},
			};
			rmSync(nearer);
			const restored = run(ws, "package.json removed");
			ok("package.json removed", restored);
			results.packageJsonRemoved = {
				...step(restored),
				checks: { matchesNode: matchesNode(ws) },
			};
		}

		// A corrupt head: the next build rediscovers and reuses module records by key.
		{
			const before = outputBytes(ws);
			for (const file of recordFiles(ws, "product")) writeFileSync(file, "{ corrupt");
			const build = run(ws, "corrupt head");
			ok("corrupt head", build);
			results.corruptHead = {
				...step(build),
				checks: {
					zeroEmissions: build.trace!.counters.emissions === 0,
					sameExecutable: outputBytes(ws) === before,
				},
			};
		}

		// A corrupt record of the module being edited: it is recompiled from source.
		{
			const leaf = ws.edits.sameSize();
			for (const file of recordFiles(ws, "module")) {
				const record = decodeRecord<{ outline?: { id?: string } }>(readFileSync(file));
				if (record?.value.outline?.id === leaf.file)
					writeFileSync(file, readFileSync(file, "utf8").slice(0, 40));
			}
			const build = run(ws, "corrupt module record");
			ok("corrupt module record", build);
			results.corruptModuleRecord = {
				leaf,
				...step(build),
				checks: { matchesNode: matchesNode(ws), clean: independentClean(ws).identical },
			};
		}

		// A damaged bucket archive is verified before linking. Members it alone held are
		// re-emitted from that module; members stored elsewhere rebuild it without emitting.
		{
			const before = outputBytes(ws);
			const head = decodeRecord<{
				modules: Array<{ id: string; bucket: { archive: string } }>;
			}>(readFileSync(recordFiles(ws, "product")[0]!));
			if (head === undefined)
				throw new Error("damaged bucket: the product head is unreadable");
			const victim = head.value.modules[1]!;
			const archive = path.join(
				ws.store,
				"segments",
				victim.bucket.archive.slice(0, 2),
				victim.bucket.archive.slice(2),
			);
			const bytes = readFileSync(archive);
			bytes[bytes.length - 9] = bytes[bytes.length - 9]! ^ 0xff;
			writeFileSync(archive, bytes);
			rmSync(ws.output);
			const build = run(ws, "damaged bucket");
			ok("damaged bucket", build);
			results.damagedBucket = {
				module: victim.id,
				...step(build),
				checks: {
					noOtherModuleOpened: (build.trace!.counters.bodyOpens ?? 0) <= 1,
					sameExecutable: outputBytes(ws) === before,
				},
			};
		}

		// Killed right before the rename: the previous executable stays and runs.
		{
			const before = outputBytes(ws);
			ws.edits.sameSize();
			const killed = run(ws, "kill before publish", ["--fault", "kill-before-publish"]);
			const leftovers = stagingLeftovers(ws);
			const keptBytes = outputBytes(ws) === before;
			const next = run(ws, "after kill before publish");
			ok("after kill before publish", next);
			results.killedBeforePublish = {
				killed: { status: killed.status, mode: killed.trace?.mode },
				next: step(next),
				checks: {
					killed: killed.status === null,
					previousExecutableKept: keptBytes,
					stagingLeftBehind: leftovers.length > 0,
					stagingReclaimed: stagingLeftovers(ws).length === 0,
					matchesNode: matchesNode(ws),
				},
			};
		}

		// Killed right after the rename, before records are written: the next build repairs them.
		{
			ws.edits.sameSize();
			const killed = run(ws, "kill after publish", ["--fault", "kill-after-publish"]);
			const publishedMatches = matchesNode(ws);
			const published = outputBytes(ws);
			const next = run(ws, "after kill after publish");
			ok("after kill after publish", next);
			const settled = run(ws, "settled");
			ok("settled", settled);
			results.killedAfterPublish = {
				killed: { status: killed.status },
				next: step(next),
				settled: step(settled),
				checks: {
					killed: killed.status === null,
					publishedNewProgram: publishedMatches,
					nextKeepsExecutable: outputBytes(ws) === published,
					thenUnchanged: settled.trace!.mode === "unchanged",
				},
			};
		}
	} finally {
		rmSync(ws.root, { recursive: true, force: true });
	}
	process.stdout.write(
		`recovery ${leaves}: ${Object.entries(results)
			.map(
				([name, value]) =>
					`${name} ${JSON.stringify((value as { checks: unknown }).checks)}`,
			)
			.join("; ")}\n`,
	);
	return results;
}

async function watchSection(leaves: number) {
	const ws = workspace(`watch-${leaves}`, leaves);
	const results: Record<string, unknown> = {};
	try {
		const watcher = new WatchProcess({
			entry: ws.graph.entry,
			output: ws.output,
			store: ws.store,
			pack,
		});
		try {
			const first = await watcher.build(0, 60_000);
			if (!first.ok)
				throw new Error(`initial watch build failed: ${JSON.stringify(first)}`);
			const classes = {
				"same-size leaf": () => path.join(ws.graph.root, ws.edits.sameSize().file),
				"growing leaf": () => path.join(ws.graph.root, ws.edits.grow().file),
				entry: (index: number) => ws.edits.entry(index),
			};
			for (const [name, edit] of Object.entries(classes)) {
				const latencies: Array<number> = [];
				const eventDelays: Array<number> = [];
				const builds: Array<number> = [];
				const publications: Record<string, number> = {};
				const fallbackReasons: Record<string, number> = {};
				let mismatches = 0;
				for (let index = 0; index < watchEdits; index++) {
					const after = watcher.messages.length;
					const writtenAt = epochNow();
					const file = edit(index);
					const report = await waitForChange(watcher, after, file);
					const publication = (report.publication as { path: string } | undefined)?.path;
					if (publication)
						publications[publication] = (publications[publication] ?? 0) + 1;
					const declined = report.patchDeclined as string | undefined;
					if (declined) fallbackReasons[declined] = (fallbackReasons[declined] ?? 0) + 1;
					latencies.push(report.publishedAt! - writtenAt);
					eventDelays.push(report.trigger!.firstEventAt - writtenAt);
					builds.push(report.publishedAt! - report.trigger!.firstEventAt);
					if ((index % 5 === 4 || index === watchEdits - 1) && !matchesNode(ws))
						mismatches++;
				}
				results[name] = {
					edits: watchEdits,
					medianMs: round(median(latencies)),
					p95Ms: round(percentile(latencies, 0.95)),
					maxMs: round(Math.max(...latencies)),
					eventDelayMedianMs: round(median(eventDelays)),
					buildMedianMs: round(median(builds)),
					publications,
					fallbackReasons,
					mismatches,
					withinBudget:
						median(latencies) <= BUDGETS.watchMedianMs &&
						percentile(latencies, 0.95) <= BUDGETS.watchP95Ms,
					samples: latencies.map((value) => round(value)),
				};
			}

			// A dropped event delays the rebuild; the next event's build still sees both edits.
			{
				await watcher.command("drop-next-event");
				const after = watcher.messages.length;
				const lost = path.join(ws.graph.root, ws.edits.sameSize().file);
				const dropped = await watcher.next(
					(message) => message.type === "dropped",
					after,
					2_000,
				);
				const early = await watcher.next(
					(message) => message.type === "build" && changed(message).includes(lost),
					after,
					300,
				);
				const second = watcher.messages.length;
				const other = path.join(ws.graph.root, ws.edits.sameSize().file);
				const report = await waitForChange(watcher, second, other);
				results.lostEvent = {
					dropped: dropped !== undefined,
					rebuiltByALaterEventOfTheSameWrite: early !== undefined,
					changedInputs: changed(report),
					checks: {
						bothEditsInOneBuild: early !== undefined || changed(report).includes(lost),
						matchesNode: matchesNode(ws),
					},
				};
			}
		} finally {
			await watcher.quit();
		}

		// A helper re-posts its previous reply after each new one; across a rebuild that
		// reply belongs to the previous generation and must not replace the new result.
		{
			const store = path.join(ws.root, "duplicate-store");
			const output = path.join(ws.root, "duplicate", "app");
			const duplicate = new WatchProcess({
				entry: ws.graph.entry,
				output,
				store,
				pack,
				args: ["--workers", "2", "--fault", "duplicate-late-reply"],
			});
			try {
				await duplicate.build(0, 60_000);
				const after = duplicate.messages.length;
				const file = path.join(ws.graph.root, ws.edits.sameSize().file);
				const report = await waitForChange(duplicate, after, file);
				const reasons = (report.rejectedReplies ?? []).map((entry) => entry.reason);
				results.lateReplyFromPreviousGeneration = {
					rejected: reasons,
					checks: {
						staleGenerationRejected: reasons.includes("stale generation"),
						matchesNode: matchesOracle(output, oracle(ws.graph.entry, INPUTS)).ok,
					},
				};
			} finally {
				await duplicate.quit();
			}
		}
	} finally {
		rmSync(ws.root, { recursive: true, force: true });
	}
	process.stdout.write(
		`watch ${leaves}: ${Object.entries(results)
			.map(([name, value]) => `${name} ${JSON.stringify(value).slice(0, 220)}`)
			.join("\n  ")}\n`,
	);
	return results;
}

function changed(message: WatchMessage): Array<string> {
	return (message.changedInputs as Array<string> | undefined) ?? [];
}

/** The build that saw `file` change; builds started by a later event of an earlier write are skipped. */
async function waitForChange(
	watcher: WatchProcess,
	after: number,
	file: string,
): Promise<WatchMessage> {
	const report = await watcher.next(
		(message) => message.type === "build" && changed(message).includes(file),
		after,
		30_000,
	);
	if (!report?.ok)
		throw new Error(`no successful build for ${file}: ${JSON.stringify(report)}`);
	return report;
}

interface SequenceConfig {
	readonly label: string;
	readonly args: ReadonlyArray<string>;
}

const SEQUENCES: ReadonlyArray<SequenceConfig> = [
	{ label: "auto/full", args: ["--workers", "auto", "--persist", "full"] },
	{ label: "auto/keys", args: ["--workers", "auto", "--persist", "keys"] },
	{ label: "auto/off", args: ["--workers", "auto", "--persist", "off"] },
	{ label: "1/full", args: ["--workers", "0", "--persist", "full"] },
	{ label: "1/off", args: ["--workers", "0", "--persist", "off"] },
	{
		label: "4/full",
		args: ["--workers", "3", "--coordinator-compiles", "--persist", "full"],
	},
	{
		label: "4/off",
		args: ["--workers", "3", "--coordinator-compiles", "--persist", "off"],
	},
];

function sequence(config: SequenceConfig, leaves: number, roundIndex: number) {
	const ws = workspace(
		`sequence-${config.label.replace("/", "-")}-${roundIndex}`,
		leaves,
	);
	try {
		const steps: Array<ReturnType<typeof step> & { name: string }> = [];
		const record = (name: string, build: CliBuild) => {
			ok(`${config.label} ${name}`, build);
			// Every round repeats the same builds; the first keeps the whole records.
			steps.push({ name, ...step(build, roundIndex === 0) });
		};
		record("cold", run(ws, "cold", config.args));
		record("unchanged", run(ws, "unchanged", config.args));
		rmSync(ws.output);
		record("missing", run(ws, "missing", config.args));
		for (let index = 0; index < editCount; index++) {
			ws.edits.sameSize();
			record(`edit ${index + 1}`, run(ws, "edit", config.args));
		}
		if (!matchesNode(ws))
			throw new Error(`${config.label}: final executable differs from Node`);
		return steps;
	} finally {
		rmSync(ws.root, { recursive: true, force: true });
	}
}

function sequencesSection(leaves: number) {
	const runs = new Map<string, Array<Array<ReturnType<typeof sequence>[number]>>>();
	for (let roundIndex = 0; roundIndex < repeats; roundIndex++) {
		for (let offset = 0; offset < SEQUENCES.length; offset++) {
			const config = SEQUENCES[(roundIndex + offset) % SEQUENCES.length]!;
			const list = runs.get(config.label) ?? [];
			list.push(sequence(config, leaves, roundIndex));
			runs.set(config.label, list);
		}
	}
	const wall = (label: string, name: string) =>
		median(
			runs.get(label)!.map((steps) => steps.find((entry) => entry.name === name)!.wallMs),
		);
	const buildTime = (label: string, name: string) =>
		median(
			runs
				.get(label)!
				.flatMap((steps) =>
					steps
						.filter((entry) => entry.name.startsWith(name))
						.map((entry) => entry.buildMs ?? Number.NaN),
				),
		);
	const edits = (label: string) =>
		median(
			runs
				.get(label)!
				.flatMap((steps) =>
					steps
						.filter((entry) => entry.name.startsWith("edit"))
						.map((entry) => entry.wallMs),
				),
		);
	const coldPlusEdits = (label: string) =>
		median(
			runs
				.get(label)!
				.map((steps) =>
					steps
						.filter((entry) => entry.name === "cold" || entry.name.startsWith("edit"))
						.reduce((sum, entry) => sum + entry.wallMs, 0),
				),
		);
	const table = Object.fromEntries(
		SEQUENCES.map((config) => [
			config.label,
			{
				coldMs: round(wall(config.label, "cold")),
				unchangedMs: round(wall(config.label, "unchanged")),
				missingMs: round(wall(config.label, "missing")),
				editMedianMs: round(edits(config.label)),
				coldPlusEditsMs: round(coldPlusEdits(config.label)),
			},
		]),
	);
	const off = table["auto/off"]!;
	const full = table["auto/full"]!;
	const keys = table["auto/keys"]!;
	const savedPerEdit = off.editMedianMs - full.editMedianMs;
	const coldCost = full.coldMs - off.coldMs;
	const verdicts = {
		coldExtraFull: {
			value: round(full.coldMs / off.coldMs - 1, 3),
			pass: full.coldMs / off.coldMs - 1 <= BUDGETS.coldPersistenceExtra,
		},
		coldExtraKeys: {
			value: round(keys.coldMs / off.coldMs - 1, 3),
			pass: keys.coldMs / off.coldMs - 1 <= BUDGETS.coldPersistenceExtra,
		},
		// Replay against recompute, both as the CLI's wall time and from build start, since
		// Node startup and module loading cost the same either way.
		replayShare: Object.fromEntries(
			(["unchanged", "missing", "edit"] as const).map((name) => {
				const wallShare =
					name === "edit"
						? full.editMedianMs / off.editMedianMs
						: wall("auto/full", name) / wall("auto/off", name);
				const buildShare = buildTime("auto/full", name) / buildTime("auto/off", name);
				return [
					name,
					{
						wall: round(wallShare, 3),
						build: round(buildShare, 3),
						flagged: buildShare > BUDGETS.replayShare,
					},
				];
			}),
		),
		firstEditRepayingColdCost:
			coldCost <= 0
				? 0
				: savedPerEdit > 0
					? Math.ceil(coldCost / savedPerEdit)
					: undefined,
		budgets: {
			unchanged: {
				value: full.unchangedMs,
				pass: full.unchangedMs <= BUDGETS.unchangedMs,
			},
			missingProduct: {
				value: full.missingMs,
				pass: full.missingMs <= BUDGETS.missingProductMs,
			},
			privateEdit: {
				value: full.editMedianMs,
				pass: full.editMedianMs <= BUDGETS.privateEditMs,
			},
			coldPlusEdits: {
				value: full.coldPlusEditsMs,
				reuseDisabled: off.coldPlusEditsMs,
				pass: editCount === 5 && full.coldPlusEditsMs <= BUDGETS.coldPlusFiveEditsMs,
			},
		},
	};
	process.stdout.write(
		`sequences ${leaves} (medians, ms):\n${Object.entries(table)
			.map(([label, row]) => `  ${label.padEnd(10)} ${JSON.stringify(row)}`)
			.join("\n")}\n  verdicts ${JSON.stringify(verdicts)}\n`,
	);
	return { leaves, table, verdicts, runs: Object.fromEntries(runs) };
}

const scratch = scratchDirectory("restart");
const results: Record<string, unknown> = {};
try {
	const sizes = numberList(values.sizes);
	const largest = Math.max(...sizes);
	if (sections.has("restart")) results.restart = sizes.map(restartSection);
	if (sections.has("recovery")) results.recovery = recoverySection(largest);
	if (sections.has("semantic")) {
		results.semantic = semanticChecks(pack, path.join(scratch, "semantic"));
		process.stdout.write(
			`semantic: ${JSON.stringify(results.semantic, null, 1).slice(0, 3000)}\n`,
		);
	}
	if (sections.has("watch")) results.watch = await watchSection(largest);
	if (sections.has("sequences"))
		results.sequences = sequencesSection(Number(values["sequence-size"]));
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
writeResult(manifest, { budgets: BUDGETS, ...results });
