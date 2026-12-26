import { execFile } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { hashCompilerSources } from "../../../src/driver/identity.ts";
import { sha256 } from "../../../src/store/store.ts";
import { repositoryRoot } from "../manifest.ts";
import { cliBuild, epochNow, median, round, WatchProcess } from "../scaling/harness.ts";
import type { CliBuild, WatchMessage } from "../scaling/harness.ts";
import { Generator } from "./classes.ts";
import type {
	EditClass,
	NodeRejection,
	Operation,
	StepPlan,
	StoreArm,
} from "./classes.ts";
import { Choices, generate, render, sameTree } from "./program.ts";
import type { Entry, FileMap } from "./program.ts";

/**
 * The edit lane: a black-box check of incremental builds. Each step applies one
 * edit to a generated program and builds it three ways: (a) a watch session that
 * lives for the whole run, (b) a new CLI process on the store the earlier steps
 * filled, and (c) a new CLI process on an empty store. Every executable must print
 * what Node prints for the same source and exit with the same status, all three
 * must report the same diagnostics, and (b) must be byte-identical to (c): a
 * production build's output does not depend on its cache. Watch placement may
 * differ from a clean link, so (a) is held to behaviour only. The lane stops at the
 * first divergence and writes a reproducer.
 */

export const INPUTS: ReadonlyArray<ReadonlyArray<string>> = [["7"], ["-3"], ["0"]];
const INITIAL_MODULES = 5;
const REPRODUCER_SCHEMA = 1;
/** The programs finish in milliseconds; a miscompiled loop fails instead of hanging. */
const RUN_TIMEOUT_MS = 10_000;
const WATCH_BUILD_TIMEOUT_MS = 60_000;
const SETTLE_TIMEOUT_MS = 10_000;
/** File events arrive within tens of milliseconds; a quiet stretch this long ends a step's builds. */
const QUIET_MS = 300;
const QUIET_LIMIT_MS = 20_000;
/** Past the watch's one-second rescan, which builds an edit whose file events were lost. */
const LATE_BUILD_MS = 2_500;

export type Arm = "watch" | "restart" | "fresh";
const ARMS: ReadonlyArray<Arm> = ["watch", "restart", "fresh"];

interface ArmPaths {
	readonly output: string;
	readonly store: string;
}

interface Workspace {
	readonly root: string;
	readonly work: string;
	readonly program: string;
	readonly entry: string;
	/** `file://` URL of the program directory, the prefix of the stack frames the lane compares. */
	readonly frameBase: string;
	readonly traces: string;
	readonly arms: Readonly<Record<Arm, ArmPaths>>;
}

export interface LaneOptions {
	readonly seed: number;
	/** Steps after the initial build; a repair a step left pending still runs. */
	readonly steps: number;
	readonly classes: ReadonlyArray<EditClass>;
	readonly pack: string;
	/** Run directory for the work tree, `report.json` and reproducers. */
	readonly directory: string;
	readonly minutes?: number;
	/** What the generated program holds next to its ES modules. */
	readonly commonJS?: boolean;
	readonly worker?: boolean;
	/** Run past `steps` until every enabled class ran once. */
	readonly untilCovered?: boolean;
	/** Replays recorded steps on a recorded program instead of generating them. */
	readonly replay?: {
		readonly initial: FileMap;
		readonly plans: ReadonlyArray<StepPlan>;
	};
	readonly manifest?: unknown;
	readonly log?: (line: string) => void;
	/** Keeps the work tree after a run without divergence; one with a divergence always keeps it. */
	readonly keepWork?: boolean;
	/**
	 * A deliberately stale control: at this step the restart arm's executable gets its
	 * bytes from before the step back, as a build that wrongly kept its previous
	 * product would leave it. The lane must report the step.
	 */
	readonly staleControl?: number;
}

/** A program run, with stack traces reduced as `normalizeOutput` describes. */
interface Run {
	readonly status: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly error?: string;
}

function matchesNodeRejection(
	stderr: string,
	rejection: NodeRejection,
	program: string,
): boolean {
	const diagnostic = stderr
		.split("\n")
		.find((line) => /^(?:[A-Za-z]*Error)(?: \[\w+\])?: /.test(line));
	if (rejection.kind === "syntax")
		return diagnostic?.startsWith("SyntaxError: ") === true;
	return (
		diagnostic?.startsWith(
			`Error [ERR_MODULE_NOT_FOUND]: Cannot find module '${path.join(program, rejection.file)}' imported from `,
		) === true
	);
}

function nodeOracleOutcome(
	runs: ReadonlyArray<Run>,
	rejection: NodeRejection | undefined,
	program: string,
): "accepted" | "rejected" | "unavailable" | "unexpected-failure" {
	if (
		runs.length === 0 ||
		runs.some(({ status, signal }) => signal !== null || (status !== 0 && status !== 1))
	)
		return "unavailable";
	if (runs.every(({ status }) => status === 0)) return "accepted";
	if (
		rejection !== undefined &&
		runs.every(
			({ status, stderr }) =>
				status === 1 && matchesNodeRejection(stderr, rejection, program),
		)
	)
		return "rejected";
	return "unexpected-failure";
}

type Outcome = "built" | "rejected" | "crashed" | "none";
const OUTCOME_PHRASES: Readonly<Record<Outcome, string>> = {
	built: "built",
	rejected: "rejected",
	crashed: "crashed on",
	none: "did not rebuild",
};

interface ArmResult {
	readonly outcome: Outcome;
	readonly diagnostics: ReadonlyArray<unknown>;
	readonly error?: string;
	readonly mode?: string;
	readonly emissions?: number;
	readonly emittedFamilies?: number;
	readonly linkJobs?: number;
	readonly bodyOpens?: number;
	readonly wallMs?: number;
	readonly buildMs?: number;
	/** Watch only. */
	readonly builds?: number;
	readonly settled?: number;
	readonly publication?: string;
	readonly moved?: number;
	/** Why the build linked instead of keeping or patching the executable. */
	readonly linkedBecause?: string;
	readonly latencyMs?: number;
}

export interface Divergence {
	readonly arm: Arm | "bytes" | "diagnostics" | "node";
	readonly reason: string;
	readonly input?: ReadonlyArray<string>;
	readonly expected?: unknown;
	readonly actual?: unknown;
}

export type Verdict = "ok" | "divergence" | "generator-bug";

interface Checked {
	/** The program left what the generator promises, which makes the step no evidence. */
	readonly generatorBug?: true;
	readonly divergences: ReadonlyArray<Divergence>;
	readonly notes: ReadonlyArray<string>;
	/** The watch result after waiting for a late build. */
	readonly watch?: ArmResult;
	readonly bytesEqual?: boolean;
}

export interface StepRecord {
	readonly step: number;
	readonly className: string;
	readonly variant: string;
	readonly description: string;
	readonly files: ReadonlyArray<string>;
	readonly verdict: Verdict;
	readonly divergences: ReadonlyArray<Divergence>;
	/** Expected reuse that did not happen; recorded, not a divergence. */
	readonly notes: ReadonlyArray<string>;
	readonly nodeRejects: boolean;
	readonly arms: Readonly<Record<Arm, ArmResult>>;
	readonly bytesEqual?: boolean;
	readonly damaged?: ReadonlyArray<string>;
	readonly reproducer?: string;
}

interface ClassSummary {
	steps: number;
	ok: number;
	divergences: number;
	variants: Record<string, number>;
	watchPublications: Record<string, number>;
	restartModes: Record<string, number>;
	medians: {
		watchLatencyMs?: number;
		restartWallMs?: number;
		freshWallMs?: number;
		restartEmittedFamilies?: number;
		restartLinkJobs?: number;
	};
}

export interface LaneReport {
	readonly schema: 1;
	readonly manifest?: unknown;
	readonly options: {
		readonly seed: number;
		readonly steps: number;
		readonly classes: ReadonlyArray<string>;
		readonly minutes?: number;
		readonly untilCovered: boolean;
		readonly replay: boolean;
		readonly inputs: ReadonlyArray<ReadonlyArray<string>>;
	};
	readonly directory: string;
	readonly steps: Array<StepRecord>;
	summary?: {
		readonly steps: number;
		readonly verdict: Verdict;
		/**
		 * `compiler-changed`: the compiler, driver or store sources changed during the run,
		 * so the watch session runs other code than new CLI processes and later steps,
		 * including a divergence found while it happened, prove nothing.
		 */
		readonly stoppedBy:
			| "steps"
			| "minutes"
			| "divergence"
			| "generator-bug"
			| "compiler-changed";
		readonly wallMs: number;
		readonly perClass: Record<string, ClassSummary>;
		readonly uncovered: ReadonlyArray<string>;
		readonly firstDivergence?: {
			readonly step: number;
			readonly className: string;
			readonly variant: string;
			readonly reproducer?: string;
			readonly divergences: ReadonlyArray<Divergence>;
		};
		readonly notes: number;
	};
}

/** Whole-second modification times, which `utimes` sets exactly, so a later edit can restore one. */
class Stamps {
	#next = Math.floor(Date.now() / 1000) - 86_400;

	next(): number {
		return this.#next++;
	}
}

function workspace(directory: string): Workspace {
	mkdirSync(directory, { recursive: true });
	const root = realpathSync(directory);
	const work = path.join(root, "work");
	rmSync(work, { recursive: true, force: true });
	const program = path.join(work, "program");
	mkdirSync(program, { recursive: true });
	const traces = path.join(work, "traces");
	mkdirSync(traces);
	const arm = (name: Arm): ArmPaths => {
		mkdirSync(path.join(work, name));
		// One file name for every arm: the code signature embeds it.
		return {
			output: path.join(work, name, "app"),
			store: path.join(work, name, "store"),
		};
	};
	return {
		root,
		work,
		program,
		entry: path.join(program, "main.js"),
		frameBase: `${pathToFileURL(program).href}/`,
		traces,
		arms: { watch: arm("watch"), restart: arm("restart"), fresh: arm("fresh") },
	};
}

/** Writes `files` under `root`; `stamps` gives each file a whole-second modification time. */
export function writeTree(root: string, files: FileMap, stamps?: Stamps): void {
	for (const [name, entry] of [...files].sort(([left], [right]) =>
		left < right ? -1 : 1,
	)) {
		const file = path.join(root, name);
		mkdirSync(path.dirname(file), { recursive: true });
		if (entry.kind === "link") symlinkSync(entry.target, file);
		else {
			writeFileSync(file, entry.text);
			if (stamps) {
				const stamp = stamps.next();
				utimesSync(file, stamp, stamp);
			}
		}
	}
}

export function readTree(root: string): FileMap {
	const files = new Map<string, Entry>();
	for (const name of readdirSync(root, { recursive: true, encoding: "utf8" }).sort()) {
		const file = path.join(root, name);
		const stat = lstatSync(file);
		if (stat.isSymbolicLink())
			files.set(name, { kind: "link", target: readlinkSync(file) });
		else if (stat.isFile())
			files.set(name, { kind: "file", text: readFileSync(file, "utf8") });
	}
	return files;
}

function applyToMap(files: FileMap, operations: ReadonlyArray<Operation>): FileMap {
	const next = new Map(files);
	for (const operation of operations) {
		if (operation.op === "write" || operation.op === "write-keep-times")
			next.set(operation.file, { kind: "file", text: operation.text });
		else if (operation.op === "remove") next.delete(operation.file);
		else if (operation.op === "link")
			next.set(operation.file, { kind: "link", target: operation.target });
	}
	return next;
}

/** Every file of a store except in-flight temporaries, in a stable order. */
function storeFiles(store: string): Array<string> {
	if (!existsSync(store)) return [];
	return readdirSync(store, { recursive: true, encoding: "utf8" })
		.filter((name) => !name.startsWith(`tmp${path.sep}`) && name !== "tmp")
		.filter((name) => lstatSync(path.join(store, name)).isFile())
		.sort();
}

/** Applies one operation; returns what a store damage hit, relative to its store. */
function apply(
	space: Workspace,
	operation: Exclude<Operation, { op: "pause" }>,
	stamps: Stamps,
): string | undefined {
	if (operation.op === "damage") {
		const { store } = space.arms[operation.arm];
		const files = storeFiles(store);
		if (files.length === 0) return `${operation.arm}: empty store`;
		const name = files[operation.pick % files.length]!;
		const file = path.join(store, name);
		const bytes = readFileSync(file);
		if (operation.how === "remove") rmSync(file);
		else if (operation.how === "truncate") truncateSync(file, bytes.length >> 1);
		else if (bytes.length > 0) {
			bytes[bytes.length >> 1] = bytes[bytes.length >> 1]! ^ 0xff;
			writeFileSync(file, bytes);
		}
		return `${operation.arm}: ${operation.how} ${name} (${bytes.length} bytes)`;
	}
	if (operation.op === "remove-output") {
		rmSync(space.arms[operation.arm].output, { force: true });
		return undefined;
	}
	const file = path.join(space.program, operation.file);
	// The staging name ends in neither `.js` nor `.json`, so the watch ignores its events.
	const staged = `${file}.edit-fuzz`;
	if (operation.op === "write") {
		if (operation.via === "rename") {
			writeFileSync(staged, operation.text);
			renameSync(staged, file);
		} else writeFileSync(file, operation.text);
		const stamp = stamps.next();
		utimesSync(file, stamp, stamp);
	} else if (operation.op === "write-keep-times") {
		const before = statSync(file, { bigint: true });
		writeFileSync(file, operation.text);
		utimesSync(file, Number(before.atimeNs) / 1e9, Number(before.mtimeNs) / 1e9);
		const after = statSync(file, { bigint: true });
		if (after.mtimeNs !== before.mtimeNs || after.size !== before.size)
			throw new Error(`could not restore the modification time of ${file}`);
	} else if (operation.op === "remove") rmSync(file);
	else if (operation.op === "link") {
		rmSync(staged, { force: true });
		symlinkSync(operation.target, staged);
		renameSync(staged, file);
	} else {
		const stamp = stamps.next();
		utimesSync(file, stamp, stamp);
	}
	return undefined;
}

/**
 * Stdout as the lane compares it. Stack frames outside the program are dropped,
 * since Node adds its loader's; Node's nameless top-level frame and the runtime's
 * `<anonymous>` read alike; and an error header keeps only the constructor name,
 * since the runtime words a read of `undefined` differently from V8. Function names
 * and every line and column stay.
 */
export function normalizeOutput(stdout: string, frameBase: string): string {
	return stdout
		.split("\n")
		.flatMap((line) => {
			const frame = /^\s+at (?:(.+?) \()?([^()]+?)\)?$/.exec(line);
			if (frame) {
				// Node names a CommonJS module by its path instead of its URL.
				const location = frame[2]!.startsWith("/") ? `file://${frame[2]}` : frame[2]!;
				if (!location.startsWith(frameBase)) return [];
				const name = frame[1] === "<anonymous>" ? undefined : frame[1];
				return [`    at ${name ? `${name} ` : ""}${location.slice(frameBase.length)}`];
			}
			const header = /^([A-Za-z]*Error): /.exec(line);
			return [header ? header[1]! : line];
		})
		.join("\n");
}

function run(
	command: string,
	args: ReadonlyArray<string>,
	frameBase: string,
): Promise<Run> {
	if (!existsSync(command))
		return Promise.resolve({
			status: null,
			signal: null,
			stdout: "",
			stderr: "",
			error: "executable missing",
		});
	return new Promise((resolve) => {
		execFile(
			command,
			[...args],
			{ encoding: "utf8", timeout: RUN_TIMEOUT_MS, maxBuffer: 64 << 20 },
			(error, stdout, stderr) => {
				const code = error?.code;
				resolve({
					status: error ? (typeof code === "number" ? code : null) : 0,
					signal: error?.signal ?? null,
					stdout: normalizeOutput(stdout, frameBase),
					stderr,
					...(error !== null && typeof code !== "number" ? { error: error.message } : {}),
				});
			},
		);
	});
}

function digest(file: string): string | undefined {
	return existsSync(file) ? sha256(readFileSync(file)) : undefined;
}

function cliResult(build: CliBuild): ArmResult {
	const { trace } = build;
	const wallMs = round(build.wallMs);
	if (build.status === 0 && trace?.ok)
		return {
			outcome: "built",
			diagnostics: [],
			...(trace.mode === undefined ? {} : { mode: trace.mode }),
			emissions: trace.counters.emissions ?? 0,
			emittedFamilies: trace.families.filter((family) => family.action === "emitted")
				.length,
			linkJobs: trace.counters.linkJobs ?? 0,
			bodyOpens: trace.counters.bodyOpens ?? 0,
			wallMs,
			...(trace.timings.buildThroughPublicationMs === undefined
				? {}
				: { buildMs: round(trace.timings.buildThroughPublicationMs) }),
		};
	if (build.status === 1 && trace?.diagnostics)
		return { outcome: "rejected", diagnostics: trace.diagnostics, wallMs };
	return {
		outcome: "crashed",
		diagnostics: [],
		error: `exit ${build.status}: ${(trace?.error ?? build.stderr).slice(-4000)}`,
		wallMs,
	};
}

type WatchExpectation = "start" | "build" | "rebuild" | "settle" | "none";

function watchExpectation(operations: ReadonlyArray<Operation>): WatchExpectation {
	const kinds = new Set(operations.map((operation) => operation.op));
	if (
		kinds.has("write") ||
		kinds.has("write-keep-times") ||
		kinds.has("remove") ||
		kinds.has("link")
	)
		return "build";
	if (
		operations.some(
			(operation) => operation.op === "remove-output" && operation.arm === "watch",
		)
	)
		return "rebuild";
	return kinds.has("touch") ? "settle" : "none";
}

function watchResult(
	messages: ReadonlyArray<WatchMessage>,
	editAt: number,
	failure: string | undefined,
): ArmResult {
	const builds = messages.filter((message) => message.type === "build");
	const settled = messages.filter((message) => message.type === "settled").length;
	const last = builds.at(-1);
	const common = { builds: builds.length, settled };
	if (failure) return { outcome: "crashed", diagnostics: [], error: failure, ...common };
	if (!last) return { outcome: "none", diagnostics: [], ...common };
	if (last.ok !== true) {
		const diagnostics = (last.diagnostics ?? []) as ReadonlyArray<unknown>;
		return typeof last.error === "string" || diagnostics.length === 0
			? {
					outcome: "crashed",
					diagnostics,
					error: String(last.error ?? "no diagnostics"),
					...common,
				}
			: { outcome: "rejected", diagnostics, ...common };
	}
	const publication = last.publication as
		| { path?: string; moved?: ReadonlyArray<string>; because?: string }
		| undefined;
	const counters = last.counters ?? {};
	return {
		outcome: "built",
		diagnostics: [],
		...(typeof last.mode === "string" ? { mode: last.mode } : {}),
		emissions: counters.emissions ?? 0,
		linkJobs: counters.linkJobs ?? 0,
		bodyOpens: counters.bodyOpens ?? 0,
		...(publication?.path === undefined ? {} : { publication: publication.path }),
		...(publication?.moved === undefined ? {} : { moved: publication.moved.length }),
		...(publication?.because === undefined ? {} : { linkedBecause: publication.because }),
		...(last.publishedAt === undefined
			? {}
			: { latencyMs: round(last.publishedAt - editAt) }),
		...common,
	};
}

/** What the watch wrote to stderr so far, which `WatchProcess` only puts into a failed wait's error. */
async function watchStderr(watcher: WatchProcess): Promise<string> {
	try {
		await watcher.build(watcher.messages.length, 0);
		return "";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

/** Waits until the watch has printed nothing for `QUIET_MS`. */
async function quiet(watcher: WatchProcess): Promise<void> {
	const deadline = performance.now() + QUIET_LIMIT_MS;
	while (performance.now() < deadline) {
		const seen = watcher.messages.length;
		if (!(await watcher.next(() => true, seen, QUIET_MS))) return;
	}
}

function firstMismatch(
	expected: ReadonlyArray<Run>,
	actual: ReadonlyArray<Run>,
): { input: ReadonlyArray<string>; expected: Run; actual: Run } | undefined {
	for (let index = 0; index < INPUTS.length; index++) {
		const want = expected[index]!;
		const got = actual[index]!;
		if (want.status !== got.status || want.stdout !== got.stdout || got.signal !== null)
			return { input: INPUTS[index]!, expected: want, actual: got };
	}
	return undefined;
}

function describeDivergence(divergence: Divergence): string {
	const input = divergence.input ? ` on input ${JSON.stringify(divergence.input)}` : "";
	return `${divergence.arm}: ${divergence.reason}${input}`;
}

function countInto(record: Record<string, number>, key: string | undefined): void {
	if (key !== undefined) record[key] = (record[key] ?? 0) + 1;
}

function medianOf(values: ReadonlyArray<number | undefined>): number | undefined {
	const present = values.filter((value): value is number => value !== undefined);
	return present.length === 0 ? undefined : round(median(present));
}

function summarizeClasses(
	steps: ReadonlyArray<StepRecord>,
): Record<string, ClassSummary> {
	const byClass = new Map<string, Array<StepRecord>>();
	for (const record of steps) {
		const list = byClass.get(record.className) ?? [];
		list.push(record);
		byClass.set(record.className, list);
	}
	const summary: Record<string, ClassSummary> = {};
	for (const [name, records] of [...byClass].sort(([left], [right]) =>
		left < right ? -1 : 1,
	)) {
		const entry: ClassSummary = {
			steps: records.length,
			ok: records.filter((record) => record.verdict === "ok").length,
			divergences: records.filter((record) => record.verdict !== "ok").length,
			variants: {},
			watchPublications: {},
			restartModes: {},
			medians: {},
		};
		for (const record of records) {
			countInto(entry.variants, record.variant);
			countInto(
				entry.watchPublications,
				record.arms.watch.publication ??
					(record.arms.watch.outcome === "built" ? "built" : record.arms.watch.outcome),
			);
			countInto(
				entry.restartModes,
				record.arms.restart.mode ?? record.arms.restart.outcome,
			);
		}
		const medians = {
			watchLatencyMs: medianOf(records.map((record) => record.arms.watch.latencyMs)),
			restartWallMs: medianOf(records.map((record) => record.arms.restart.wallMs)),
			freshWallMs: medianOf(records.map((record) => record.arms.fresh.wallMs)),
			restartEmittedFamilies: medianOf(
				records.map((record) => record.arms.restart.emittedFamilies),
			),
			restartLinkJobs: medianOf(records.map((record) => record.arms.restart.linkJobs)),
		};
		for (const [key, value] of Object.entries(medians))
			if (value !== undefined)
				entry.medians[key as keyof ClassSummary["medians"]] = value;
		summary[name] = entry;
	}
	return summary;
}

/** Reuse the class leads one to expect; a miss is a note for the report, not a divergence. */
function reuseNotes(
	plan: StepPlan,
	arms: Readonly<Record<Arm, ArmResult>>,
): Array<string> {
	const notes: Array<string> = [];
	const { watch, restart } = arms;
	if (plan.className === "touch") {
		if ((watch.builds ?? 0) > 0)
			notes.push("watch built after a touch that changed no bytes");
		if (restart.mode !== undefined && restart.mode !== "unchanged")
			notes.push(`restart mode ${restart.mode} after a touch`);
		if ((restart.linkJobs ?? 0) > 0 || (restart.emissions ?? 0) > 0)
			notes.push(
				`restart after a touch emitted ${restart.emissions} and linked ${restart.linkJobs}`,
			);
	}
	if (plan.className === "remove-executable" && (restart.emissions ?? 0) > 0)
		notes.push(
			`restart emitted ${restart.emissions} families to restore an executable its records cover`,
		);
	return notes;
}

class Lane {
	readonly #options: LaneOptions;
	readonly #space: Workspace;
	readonly #stamps = new Stamps();
	readonly #log: (line: string) => void;
	readonly #generator: Generator | undefined;
	readonly #report: LaneReport;
	#files: FileMap;
	#watcher: WatchProcess | undefined;

	constructor(options: LaneOptions) {
		this.#options = options;
		this.#space = workspace(options.directory);
		this.#log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
		if (options.replay) this.#files = options.replay.initial;
		else {
			const program = generate(new Choices(options.seed), {
				modules: INITIAL_MODULES,
				alias: options.classes.some((entry) => entry.name === "symlink-retarget"),
				commonJS: options.commonJS === true,
				worker: options.worker === true,
			});
			// Edits draw from their own stream, so the initial program does not shift them.
			this.#generator = new Generator(
				program,
				new Choices(options.seed ^ 0x5bd1e995),
				options.classes,
			);
			this.#files = render(program);
		}
		this.#report = {
			schema: 1,
			...(options.manifest === undefined ? {} : { manifest: options.manifest }),
			options: {
				seed: options.seed,
				steps: options.steps,
				classes: options.classes.map((entry) => entry.name),
				...(options.minutes === undefined ? {} : { minutes: options.minutes }),
				untilCovered: options.untilCovered ?? false,
				replay: options.replay !== undefined,
				inputs: INPUTS,
			},
			directory: this.#space.root,
			steps: [],
		};
	}

	get reportFile(): string {
		return path.join(this.#space.root, "report.json");
	}

	async run(): Promise<LaneReport> {
		const started = performance.now();
		const deadline =
			this.#options.minutes === undefined
				? Number.POSITIVE_INFINITY
				: started + this.#options.minutes * 60_000;
		let stoppedBy: NonNullable<LaneReport["summary"]>["stoppedBy"] = "steps";
		const replayed = [...(this.#options.replay?.plans ?? [])];
		// Before the watch session loads the compiler, so any later edit to it shows.
		const compiler = hashCompilerSources();
		try {
			writeTree(this.#space.program, this.#files, this.#stamps);
			const { watch } = this.#space.arms;
			this.#watcher = new WatchProcess({
				entry: this.#space.entry,
				output: watch.output,
				store: watch.store,
				pack: this.#options.pack,
			});
			const initial: StepPlan = {
				className: "initial",
				variant: "cold",
				description: "builds the generated program",
				operations: [],
			};
			let record = await this.#step(0, initial, "start");
			for (let index = 1; ; index++) {
				if (hashCompilerSources() !== compiler) {
					stoppedBy = "compiler-changed";
					this.#log(`compiler sources changed by step ${index - 1}; stopping`);
					break;
				}
				if (record.verdict !== "ok") {
					stoppedBy = record.verdict === "divergence" ? "divergence" : "generator-bug";
					break;
				}
				const generator = this.#generator;
				const more = generator
					? generator.pending ||
						index <= this.#options.steps ||
						(this.#options.untilCovered === true &&
							!generator.allCovered &&
							index <= this.#options.classes.length * 4)
					: replayed.length > 0;
				if (!more) break;
				if (performance.now() > deadline && !generator?.pending) {
					stoppedBy = "minutes";
					break;
				}
				const plan = generator ? generator.next() : replayed.shift()!;
				record = await this.#step(index, plan, watchExpectation(plan.operations));
			}
		} finally {
			if (this.#watcher) await this.#watcher.quit();
		}
		const failed = this.#report.steps.find((step) => step.verdict !== "ok");
		this.#report.summary = {
			steps: this.#report.steps.length - 1,
			verdict: failed?.verdict ?? "ok",
			stoppedBy,
			wallMs: round(performance.now() - started),
			perClass: summarizeClasses(this.#report.steps.slice(1)),
			uncovered: this.#options.classes
				.map((entry) => entry.name)
				.filter((name) => !this.#report.steps.some((step) => step.className === name)),
			...(failed
				? {
						firstDivergence: {
							step: failed.step,
							className: failed.className,
							variant: failed.variant,
							...(failed.reproducer ? { reproducer: failed.reproducer } : {}),
							divergences: failed.divergences,
						},
					}
				: {}),
			notes: this.#report.steps.reduce((total, step) => total + step.notes.length, 0),
		};
		this.#writeReport();
		if (!failed && !this.#options.keepWork)
			rmSync(this.#space.work, { recursive: true, force: true });
		return this.#report;
	}

	#writeReport(): void {
		writeFileSync(this.reportFile, `${JSON.stringify(this.#report, null, "\t")}\n`);
	}

	async #step(
		index: number,
		plan: StepPlan,
		expectation: WatchExpectation,
	): Promise<StepRecord> {
		const space = this.#space;
		const watcher = this.#watcher!;
		const before = this.#files;
		const after = applyToMap(before, plan.operations);
		// A break and its repair are planned together, so the model is ahead until the repair runs.
		if (
			this.#generator &&
			!this.#generator.pending &&
			!sameTree(after, render(this.#generator.program))
		)
			throw new Error(
				`step ${index}: operations disagree with the model of ${plan.className}`,
			);
		const previous = {
			watch: digest(space.arms.watch.output),
			restart: digest(space.arms.restart.output),
		};
		const stale =
			this.#options.staleControl === index && existsSync(space.arms.restart.output)
				? readFileSync(space.arms.restart.output)
				: undefined;
		const watchFrom = watcher.messages.length;
		const editAt = epochNow();
		const damaged: Array<string> = [];
		for (const operation of plan.operations) {
			if (operation.op === "pause") await sleep(operation.ms);
			else {
				const note = apply(space, operation, this.#stamps);
				if (note !== undefined) damaged.push(note);
			}
		}
		this.#files = after;

		const watchFailure = await this.#awaitWatch(plan, expectation, watchFrom);
		const restart = this.#cliBuild("restart");
		if (stale) writeFileSync(space.arms.restart.output, stale);
		rmSync(path.dirname(space.arms.fresh.output), { recursive: true, force: true });
		mkdirSync(path.dirname(space.arms.fresh.output));
		const fresh = this.#cliBuild("fresh");
		const [node, watchRuns, restartRuns, freshRuns] = await Promise.all([
			this.#runs(process.execPath, [space.entry]),
			this.#runs(space.arms.watch.output),
			this.#runs(space.arms.restart.output),
			this.#runs(space.arms.fresh.output),
		]);
		const nodeOutcome = nodeOracleOutcome(node, plan.nodeRejection, space.program);
		const nodeRejects = nodeOutcome === "rejected";
		const results = {
			watch: watchResult(watcher.messages.slice(watchFrom), editAt, watchFailure),
			restart,
			fresh,
		};

		let checked: Checked;
		if (nodeOutcome === "unavailable") {
			checked = {
				divergences: [
					{ arm: "node", reason: "Node oracle could not complete", actual: node },
				],
				notes: [],
			};
		} else if (nodeOutcome === "rejected") {
			checked = { divergences: this.#checkRejected(results, previous), notes: [] };
		} else if (nodeOutcome === "unexpected-failure" || plan.nodeRejection !== undefined) {
			checked = {
				generatorBug: true,
				divergences: [
					{
						arm: "node",
						reason:
							nodeOutcome === "accepted"
								? "Node accepted a program the generator meant to be rejected"
								: "Node failed without the planned diagnostic",
						expected: plan.nodeRejection,
						actual: node,
					},
				],
				notes: [],
			};
		} else
			checked = await this.#checkAccepted(
				results,
				{ node, watch: watchRuns, restart: restartRuns, fresh: freshRuns },
				expectation,
				watchFrom,
				editAt,
			);
		const verdict: Verdict = checked.generatorBug
			? "generator-bug"
			: checked.divergences.length > 0
				? "divergence"
				: "ok";
		const arms = { ...results, ...(checked.watch ? { watch: checked.watch } : {}) };

		const record: StepRecord = {
			step: index,
			className: plan.className,
			variant: plan.variant,
			description: plan.description,
			files: [
				...new Set(
					plan.operations.flatMap((operation) =>
						"file" in operation ? [operation.file] : [],
					),
				),
			],
			verdict,
			divergences: checked.divergences,
			notes: [...checked.notes, ...reuseNotes(plan, arms)],
			nodeRejects,
			arms,
			...(checked.bytesEqual === undefined ? {} : { bytesEqual: checked.bytesEqual }),
			...(damaged.length > 0 ? { damaged } : {}),
			...(verdict === "ok"
				? {}
				: {
						reproducer: this.#reproducer(index, plan, before, after, checked.divergences),
					}),
		};
		this.#report.steps.push(record);
		this.#writeReport();
		this.#log(this.#describe(record));
		return record;
	}

	/** Waits for the watch session's answer to an edit; returns why it gave none. */
	async #awaitWatch(
		plan: StepPlan,
		expectation: WatchExpectation,
		watchFrom: number,
	): Promise<string | undefined> {
		const watcher = this.#watcher!;
		const edited = new Set(
			plan.operations.flatMap((operation) =>
				"file" in operation ? [path.join(this.#space.program, operation.file)] : [],
			),
		);
		// An edit that restores what the committed product was built from, such as the
		// repair after a rejected build, settles: the published executable is still right.
		const answers = (message: WatchMessage) =>
			message.type === "build" ||
			(message.type === "settled" &&
				(message.trigger?.events ?? []).some((event) => edited.has(event)));
		try {
			let failure: string | undefined;
			if (expectation === "rebuild") await watcher.command("rebuild");
			if (expectation === "start" || expectation === "rebuild")
				await watcher.build(watchFrom, WATCH_BUILD_TIMEOUT_MS);
			else if (
				expectation === "build" &&
				!(await watcher.next(answers, watchFrom, WATCH_BUILD_TIMEOUT_MS))
			)
				failure = `neither a build nor a settled report within ${WATCH_BUILD_TIMEOUT_MS} ms: ${await watchStderr(watcher)}`;
			else if (expectation === "settle")
				await watcher.next(answers, watchFrom, SETTLE_TIMEOUT_MS);
			await quiet(watcher);
			return failure;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	}

	#cliBuild(arm: "restart" | "fresh"): ArmResult {
		const space = this.#space;
		return cliResult(
			cliBuild({
				entry: space.entry,
				output: space.arms[arm].output,
				store: space.arms[arm].store,
				pack: this.#options.pack,
				traceFile: path.join(space.traces, `${arm}.json`),
			}),
		);
	}

	async #runs(command: string, prefix: ReadonlyArray<string> = []): Promise<Array<Run>> {
		return await Promise.all(
			INPUTS.map((args) => run(command, [...prefix, ...args], this.#space.frameBase)),
		);
	}

	/** Node rejects the program: every arm must reject it alike and keep its last executable. */
	#checkRejected(
		results: Readonly<Record<Arm, ArmResult>>,
		previous: {
			readonly watch: string | undefined;
			readonly restart: string | undefined;
		},
	): Array<Divergence> {
		const { arms } = this.#space;
		const divergences: Array<Divergence> = [];
		for (const arm of ARMS)
			if (results[arm].outcome !== "rejected")
				divergences.push({
					arm,
					reason: `${OUTCOME_PHRASES[results[arm].outcome]} a program Node rejects`,
					actual: results[arm].error ?? results[arm].mode,
				});
		const reference = JSON.stringify(results.restart.diagnostics);
		for (const arm of ["watch", "fresh"] as const)
			if (
				results[arm].outcome === "rejected" &&
				JSON.stringify(results[arm].diagnostics) !== reference
			)
				divergences.push({
					arm: "diagnostics",
					reason: `${arm} reported other diagnostics than restart`,
					expected: results.restart.diagnostics,
					actual: results[arm].diagnostics,
				});
		for (const arm of ["watch", "restart"] as const)
			if (digest(arms[arm].output) !== previous[arm])
				divergences.push({ arm, reason: "a rejected build replaced the executable" });
		if (existsSync(arms.fresh.output))
			divergences.push({
				arm: "fresh",
				reason: "a rejected build published an executable",
			});
		return divergences;
	}

	/**
	 * Node runs the program: every executable must behave like Node, and the restart's
	 * bytes must equal the clean build's.
	 */
	async #checkAccepted(
		results: Readonly<Record<Arm, ArmResult>>,
		runs: Readonly<Record<Arm | "node", ReadonlyArray<Run>>>,
		expectation: WatchExpectation,
		watchFrom: number,
		editAt: number,
	): Promise<Checked> {
		const { restart, fresh } = results;
		if (
			restart.outcome === "rejected" &&
			fresh.outcome === "rejected" &&
			JSON.stringify(restart.diagnostics) === JSON.stringify(fresh.diagnostics) &&
			JSON.stringify(restart.diagnostics).includes("unsupported")
		)
			return {
				generatorBug: true,
				divergences: [
					{
						arm: "restart",
						reason: "the generated program left the supported subset",
						actual: restart.diagnostics,
					},
				],
				notes: [],
			};
		const { arms } = this.#space;
		const watcher = this.#watcher!;
		const divergences: Array<Divergence> = [];
		const notes: Array<string> = [];
		let { watch } = results;
		if (watch.outcome === "rejected" || watch.outcome === "crashed")
			divergences.push({
				arm: "watch",
				reason: `${OUTCOME_PHRASES[watch.outcome]} a program Node runs`,
				actual: watch.error ?? watch.diagnostics,
			});
		else {
			let mismatch = firstMismatch(runs.node, runs.watch);
			// A build for an edit whose file events were lost lands after the rescan.
			if (
				mismatch &&
				expectation !== "none" &&
				(await watcher.next(
					(message) => message.type === "build",
					watcher.messages.length,
					LATE_BUILD_MS,
				))
			) {
				await quiet(watcher);
				watch = watchResult(watcher.messages.slice(watchFrom), editAt, undefined);
				mismatch = firstMismatch(runs.node, await this.#runs(arms.watch.output));
				if (!mismatch) notes.push("watch built the edit only after its rescan");
			}
			if (mismatch)
				divergences.push({
					arm: "watch",
					reason: "executable differs from Node",
					...mismatch,
				});
		}
		for (const arm of ["restart", "fresh"] as const) {
			const result = results[arm];
			const mismatch =
				result.outcome === "built" ? firstMismatch(runs.node, runs[arm]) : undefined;
			if (result.outcome !== "built")
				divergences.push({
					arm,
					reason: `${OUTCOME_PHRASES[result.outcome]} a program Node runs`,
					actual: result.error ?? result.diagnostics,
				});
			else if (mismatch)
				divergences.push({ arm, reason: "executable differs from Node", ...mismatch });
		}
		let bytesEqual: boolean | undefined;
		if (restart.outcome === "built" && fresh.outcome === "built") {
			const restartDigest = digest(arms.restart.output);
			const freshDigest = digest(arms.fresh.output);
			bytesEqual = restartDigest === freshDigest;
			if (!bytesEqual)
				divergences.push({
					arm: "bytes",
					reason: "restart executable differs from a clean build's bytes",
					expected: freshDigest,
					actual: restartDigest,
				});
		}
		return {
			divergences,
			notes,
			watch,
			...(bytesEqual === undefined ? {} : { bytesEqual }),
		};
	}

	#describe(record: StepRecord): string {
		const { watch, restart, fresh } = record.arms;
		const timing = [
			`watch ${watch.publication ?? watch.outcome}${watch.latencyMs === undefined ? "" : ` ${Math.round(watch.latencyMs)} ms`}`,
			`restart ${restart.mode ?? restart.outcome} ${Math.round(restart.wallMs ?? 0)} ms`,
			`fresh ${Math.round(fresh.wallMs ?? 0)} ms`,
		].join(", ");
		const head = `step ${record.step} ${record.className}/${record.variant} ${record.verdict}: ${record.description} (${timing})`;
		if (record.verdict === "ok") return head;
		return [
			head,
			...record.divergences.map((divergence) => `  ${describeDivergence(divergence)}`),
			...(record.reproducer ? [`  reproducer: ${record.reproducer}`] : []),
		].join("\n");
	}

	/** Writes the program before and after the step, the step itself and the commands that replay it. */
	#reproducer(
		index: number,
		plan: StepPlan,
		before: FileMap,
		after: FileMap,
		divergences: ReadonlyArray<Divergence>,
	): string {
		const directory = path.join(this.#space.root, `repro-step-${index}`);
		rmSync(directory, { recursive: true, force: true });
		writeTree(path.join(directory, "before"), before);
		writeTree(path.join(directory, "after"), after);
		cpSync(this.#space.traces, path.join(directory, "traces"), { recursive: true });
		const runner = path.relative(
			repositoryRoot,
			path.join(import.meta.dirname, "run.ts"),
		);
		const classes = this.#options.classes.map((entry) => entry.name).join(",");
		const reproducer = {
			schema: REPRODUCER_SCHEMA,
			seed: this.#options.seed,
			step: index,
			plan,
			divergences,
			commands: {
				replay: `node ${runner} --replay ${directory} --pack ${this.#options.pack}`,
				history: this.#options.replay
					? undefined
					: `node ${runner} --seed ${this.#options.seed}${this.#options.commonJS ? " --commonjs" : ""}${this.#options.worker ? " --worker" : ""} --steps ${index} --classes ${classes} --pack ${this.#options.pack}`,
			},
		};
		writeFileSync(
			path.join(directory, "reproducer.json"),
			`${JSON.stringify(reproducer, null, "\t")}\n`,
		);
		return directory;
	}
}

/** Runs the lane; the report is also written to `report.json` in the run directory after every step. */
export async function runLane(options: LaneOptions): Promise<LaneReport> {
	return await new Lane(options).run();
}

/**
 * Replays a reproducer: builds its `before` program in each arm with empty stores,
 * applies the recorded step, and compares again. History the original run had is
 * gone, so a divergence that needs it does not reproduce this way; the reproducer's
 * `history` command replays the whole sequence instead.
 */
export async function replayReproducer(
	directory: string,
	pack: string,
	classes: ReadonlyArray<EditClass>,
	log?: (line: string) => void,
): Promise<LaneReport> {
	const recorded = JSON.parse(
		readFileSync(path.join(directory, "reproducer.json"), "utf8"),
	) as { schema?: unknown; seed: number; plan: StepPlan };
	if (recorded.schema !== REPRODUCER_SCHEMA)
		throw new Error(
			"recreate this edit-fuzz reproducer to record its Node diagnostic expectations",
		);
	return await runLane({
		seed: recorded.seed,
		steps: 1,
		classes,
		pack,
		directory: path.join(directory, "replay"),
		replay: { initial: readTree(path.join(directory, "before")), plans: [recorded.plan] },
		...(log ? { log } : {}),
	});
}
