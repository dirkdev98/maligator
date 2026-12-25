/**
 * Three-generation self-build of the new compiler from its TypeScript sources.
 *
 * For each entry, the driver (`src/driver/cli.ts`) and the public CLI
 * (`src/index.ts`), and for each configuration, one participant without
 * persistence and real helpers with persisted records, Node builds A, A builds B
 * and B builds C. Every build gets its own empty store and cache and reads the same
 * sources at the same paths. Each one runs under `sandbox-exec`, which reports to
 * the system log every exec and every read of the repository, `node_modules` and
 * the runtime pack, and denies reads of the Node installation and of every other
 * build's store. A native stage may exec only its producer, `xcrun` and the `ld`
 * that `xcrun` finds; its PATH holds only stubs named after Node and the C
 * toolchain, so a lookup of either becomes an exec the sandbox denies and reports.
 * The kernel drops reports under load without a loss event, so the reports add
 * observations, and the recorded profiles bound what a stage could run: a dropped
 * report can fail a read comparison, never pass one.
 *
 * A native producer must be the previous generation's output byte for byte.
 * Generations are compared on executable digests, section contents, canonical
 * records, the inputs each build declares with their digests, the driver's module
 * list and call relocation targets (its trace lists families), and behaviour:
 * `--help`, an input that both Node and the compiler reject, and a TypeScript
 * application that each generation builds and whose executable runs against Node.
 *
 *   nice -n 15 node bench/poc/selfhost/generations.ts --pack <pack.json>
 *     [--work <dir>] [--helpers <n>] [--entry driver] [--entry cli]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { pinnedLinker } from "#driver/linker";
import { readMachO, sectionContent } from "../../../src/compiler/macho.ts";
import { captureRunManifest, repositoryRoot, writeResult } from "../manifest.ts";
import { callTargets, canonicalRecords } from "../scaling/determinism.ts";
import { driverPath, resolvePack, storedHead } from "../scaling/harness.ts";
import type { TraceDocument } from "../scaling/harness.ts";
import { linkedObjects } from "./link-provenance.ts";
import { generationSource } from "./matrix.ts";

const ENTRIES = ["driver", "cli"] as const;
type EntryName = (typeof ENTRIES)[number];
const GENERATIONS = ["A", "B", "C"] as const;
type Generation = (typeof GENERATIONS)[number];

const { values } = parseArgs({
	options: {
		help: { type: "boolean" },
		pack: { type: "string" },
		work: { type: "string", default: path.join(".cache", "poc", "selfhost-generations") },
		helpers: { type: "string", default: "2" },
		entry: { type: "string", multiple: true },
	},
});
if (values.help) {
	process.stdout.write(
		"Usage: node bench/poc/selfhost/generations.ts [--pack pack.json] [--work dir] [--helpers 1|2] [--entry driver] [--entry cli]\n",
	);
	process.exit(0);
}
if (process.platform !== "darwin" || process.arch !== "arm64")
	throw new Error(
		"the generations run on Darwin arm64: they rely on sandbox-exec, its kernel log reports and /usr/bin/time -l",
	);
const helpers = Number(values.helpers);
// The public CLI caps a production build at three participants.
if (!Number.isInteger(helpers) || helpers < 1 || helpers > 2)
	throw new Error("--helpers must be 1 or 2");
const entries = (values.entry ?? [...ENTRIES]).map((name) => {
	const entry = ENTRIES.find((known) => known === name);
	if (entry === undefined) throw new Error(`unknown --entry ${name}`);
	return entry;
});
const pack = realpathSync(resolvePack(values.pack));
/**
 * The real directories packages resolve into: `node_modules` itself and, for a
 * checkout whose packages link into another installation, every directory those
 * links reach.
 */
function packageRoots(directory: string): Array<string> {
	const roots = new Set([realpathSync(directory)]);
	for (const name of readdirSync(directory)) {
		const entry = path.join(directory, name);
		try {
			roots.add(path.dirname(realpathSync(entry)));
		} catch {
			// A dangling link reaches nothing a build could read.
		}
	}
	return [...roots].sort();
}

const sha256 = (bytes: Uint8Array | string) =>
	createHash("sha256").update(bytes).digest("hex");
const fileDigest = (file: string) => sha256(readFileSync(file));

const repository = realpathSync(repositoryRoot);
const nodeModules = packageRoots(path.join(repository, "node_modules"));
const node = realpathSync(process.execPath);
// `bin/node` sits in the installation prefix, whose libraries and headers are hidden too.
const nodeInstallation = path.dirname(path.dirname(node));
const linker = realpathSync(pinnedLinker().path);
const work = path.resolve(repository, values.work);
rmSync(work, { recursive: true, force: true });
mkdirSync(work, { recursive: true });

/**
 * Names a lookup through PATH could reach for Node or a C toolchain. The stubs are
 * never allowed to run: the exec is denied and reported.
 */
const STUBS = [
	"node",
	"npm",
	"npx",
	"bun",
	"deno",
	"tsc",
	"cc",
	"c++",
	"clang",
	"clang++",
	"gcc",
	"g++",
	"as",
	"cargo",
	"rustc",
	"zig",
	"make",
];
const stubs = path.join(work, "path-stubs");
mkdirSync(stubs);
for (const name of STUBS) {
	writeFileSync(path.join(stubs, name), "#!/bin/sh\nexit 127\n", { mode: 0o755 });
}

/** The application and the invalid input every generation builds. */
const FIXTURES: Record<string, Record<string, string>> = {
	app: {
		"package.json": '{ "name": "typed-app", "type": "module" }\n',
		"shapes.ts": `export interface Shape {
	readonly kind: "circle" | "square";
	readonly size: number;
}

export type Area<T extends Shape> = (shape: T) => number;

export const area: Area<Shape> = (shape) =>
	shape.kind === "circle" ? Math.PI * shape.size ** 2 : shape.size * shape.size;

export class Inventory<T extends Shape> {
	readonly #items: Array<T> = [];

	add(item: T): this {
		this.#items.push(item);
		return this;
	}

	total(measure: Area<T>): number {
		return this.#items.reduce((sum, item) => sum + measure(item), 0);
	}

	get size(): number {
		return this.#items.length;
	}
}
`,
		"main.ts": `import { area, Inventory } from "./shapes.ts";
import type { Shape } from "./shapes.ts";

const shapes = [
	{ kind: "circle", size: 2 },
	{ kind: "square", size: 3 },
	{ kind: "square", size: 0.5 },
] as const satisfies ReadonlyArray<Shape>;

const inventory = new Inventory<Shape>();
for (const shape of shapes) inventory.add(shape);
const byKind = new Map<Shape["kind"], number>();
for (const shape of shapes) byKind.set(shape.kind, (byKind.get(shape.kind) ?? 0) + 1);

async function describe(label: string): Promise<string> {
	await null;
	return \`\${label}: \${inventory.size} shapes, area \${inventory.total(area).toFixed(4)}\`;
}

console.log(await describe("inventory"));
console.log(JSON.stringify(Object.fromEntries(byKind)));
console.log((shapes[1].size as unknown as number) * 2);
`,
	},
	invalid: {
		"package.json": '{ "name": "invalid-input", "type": "module" }\n',
		"main.ts": `enum Direction {
	Up,
	Down,
}

console.log(Direction.Up);
`,
	},
};
const fixtures = path.join(work, "fixtures");
for (const [name, files] of Object.entries(FIXTURES)) {
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.join(fixtures, name), { recursive: true });
		writeFileSync(path.join(fixtures, name, file), text);
	}
}

interface Rusage {
	readonly realMs: number;
	readonly userMs: number;
	readonly systemMs: number;
	readonly instructions: number;
	readonly cycles: number;
	readonly maxRssBytes: number;
}

/** Splits Darwin's `time -l` report, which follows the command's own stderr. */
function splitRusage(stderr: string): { stderr: string; rusage: Rusage } {
	const start = stderr.search(/^\s+[\d.]+ real\s+[\d.]+ user\s+[\d.]+ sys\s*$/m);
	const report = start === -1 ? "" : stderr.slice(start);
	const times = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/.exec(report);
	const counter = (name: string) => {
		const found = new RegExp(`(\\d+)\\s+${name}`).exec(report);
		return found ? Number(found[1]) : Number.NaN;
	};
	return {
		stderr: start === -1 ? stderr : stderr.slice(0, start),
		rusage: {
			realMs: Number(times?.[1]) * 1000,
			userMs: Number(times?.[2]) * 1000,
			systemMs: Number(times?.[3]) * 1000,
			instructions: counter("instructions retired"),
			cycles: counter("cycles elapsed"),
			maxRssBytes: counter("maximum resident set size"),
		},
	};
}

interface SandboxEvent {
	readonly process: string;
	readonly pid: number;
	readonly decision: "allow" | "deny";
	readonly operation: string;
	readonly path: string;
}

/** What may run and what is visible to one sandboxed process tree. */
interface Confinement {
	/** Literal executables, or `any` for a Node stage. */
	readonly execs: ReadonlyArray<string> | "any";
	/**
	 * Directories whose files may be executed. Also needed to write an executable:
	 * the sandbox checks `access(X_OK)` against the exec rule, and the linker's
	 * output is checked that way before it is published.
	 */
	readonly executableDirectories: ReadonlyArray<string>;
	/** Read without reports: the build's own scratch, store and outputs. */
	readonly quiet: ReadonlyArray<string>;
	/** Neither readable nor writable, each denial reported. */
	readonly hidden: ReadonlyArray<string>;
}

const quote = (file: string) => JSON.stringify(file);

/** Later rules take precedence, so each list narrows the one before it. */
function sandboxProfile(confinement: Confinement): string {
	const subpaths = (files: ReadonlyArray<string>) =>
		files.map((file) => `(subpath ${quote(file)})`).join(" ");
	return [
		"(version 1)",
		"(allow default)",
		...(confinement.execs === "any"
			? ["(allow process-exec (with report))"]
			: [
					"(deny process-exec)",
					`(allow process-exec (with report) ${confinement.execs
						.map((file) => `(literal ${quote(file)})`)
						.join(" ")} ${subpaths(confinement.executableDirectories)})`,
				]),
		`(allow file-read-data (with report) ${subpaths([repository, ...nodeModules, path.dirname(pack)])})`,
		...(confinement.quiet.length > 0
			? [`(allow file-read-data ${subpaths(confinement.quiet)})`]
			: []),
		...(confinement.hidden.length > 0
			? [`(deny file-read* file-write* ${subpaths(confinement.hidden)})`]
			: []),
		"",
	].join("\n");
}

/** `log show` takes local wall-clock times with second precision. */
function logTime(date: Date): string {
	const two = (value: number) => String(value).padStart(2, "0");
	return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}:${two(date.getSeconds())}`;
}

const SANDBOX_MESSAGE =
	/^(?:\d+ duplicate reports? for )?Sandbox: (.+)\((\d+)\) (allow|deny)(?:\(\d+\))? (\S+) (.+)$/;

function sandboxEvents(start: Date, end: Date): Array<SandboxEvent> {
	const shown = spawnSync(
		"/usr/bin/log",
		[
			"show",
			"--start",
			logTime(new Date(start.getTime() - 1000)),
			"--end",
			logTime(new Date(end.getTime() + 1000)),
			"--style",
			"ndjson",
			"--predicate",
			'sender == "Sandbox"',
		],
		{ encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
	);
	if (shown.status !== 0) throw new Error(`log show failed: ${shown.stderr}`);
	const events: Array<SandboxEvent> = [];
	for (const line of shown.stdout.split("\n")) {
		if (!line.startsWith("{")) continue;
		const message = (JSON.parse(line) as { eventMessage?: string }).eventMessage ?? "";
		const match = SANDBOX_MESSAGE.exec(message);
		if (match === null) continue;
		events.push({
			process: match[1]!,
			pid: Number(match[2]),
			decision: match[3] === "allow" ? "allow" : "deny",
			operation: match[4]!,
			path: match[5]!,
		});
	}
	return events;
}

/**
 * The events of one sandboxed tree: the process `sandbox-exec` replaced with the
 * producer, and every process forked by a member, which reports under its parent's
 * name until it executes another program.
 */
function treeEvents(
	events: ReadonlyArray<SandboxEvent>,
	producer: string,
): Array<SandboxEvent> {
	const isExec = (event: SandboxEvent) => event.operation === "process-exec*";
	const root = events.find(
		(event) =>
			isExec(event) && event.process === "sandbox-exec" && event.path === producer,
	);
	if (root === undefined) return [];
	const pids = new Set([root.pid]);
	const names = new Set([path.basename(producer).slice(0, 16)]);
	for (let grew = true; grew;) {
		grew = false;
		for (const event of events) {
			if (pids.has(event.pid)) {
				if (isExec(event) && event.decision === "allow")
					names.add(path.basename(event.path).slice(0, 16));
			} else if (isExec(event) && names.has(event.process)) {
				pids.add(event.pid);
				grew = true;
			}
		}
	}
	return events.filter((event) => pids.has(event.pid));
}

interface Run {
	readonly argv: ReadonlyArray<string>;
	readonly status: number | null;
	readonly signal: string | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly rusage: Rusage;
	readonly profile: string;
	readonly events: ReadonlyArray<SandboxEvent>;
}

/** A sandbox report can reach `log show` a moment after its process exited. */
function settleLog(): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
}

function confinedRun(
	directory: string,
	argv: ReadonlyArray<string>,
	options: {
		readonly cwd: string;
		readonly environment: Readonly<Record<string, string>>;
		readonly confinement: Confinement;
	},
): Run {
	mkdirSync(path.join(directory, "tmp"), { recursive: true });
	const profile = path.join(directory, "profile.sb");
	const rules = sandboxProfile(options.confinement);
	writeFileSync(profile, rules);
	const start = new Date();
	const result = spawnSync(
		"/usr/bin/time",
		["-l", "/usr/bin/sandbox-exec", "-f", profile, ...argv],
		{
			cwd: options.cwd,
			env: {
				HOME: process.env.HOME ?? "/",
				PATH: stubs,
				TMPDIR: path.join(directory, "tmp"),
				...options.environment,
			},
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		},
	);
	const end = new Date();
	settleLog();
	const { stderr, rusage } = splitRusage(String(result.stderr ?? ""));
	writeFileSync(path.join(directory, "stdout"), String(result.stdout ?? ""));
	writeFileSync(path.join(directory, "stderr"), stderr);
	const events = treeEvents(sandboxEvents(start, end), argv[0]!);
	writeFileSync(
		path.join(directory, "sandbox.json"),
		`${JSON.stringify(events, null, "\t")}\n`,
	);
	return {
		argv,
		status: result.status,
		signal: result.signal,
		stdout: String(result.stdout ?? ""),
		stderr,
		rusage,
		profile: rules,
		events,
	};
}

/** What the sandbox saw a build do, with the conditions a native stage must meet. */
function observed(run: Run, producer: Producer) {
	const execs = run.events.filter((event) => event.operation === "process-exec*");
	const unique = (items: ReadonlyArray<string>) => [...new Set(items)].sort();
	const reads = unique(
		run.events
			.filter(
				(event) => event.decision === "allow" && event.operation === "file-read-data",
			)
			.map((event) => event.path),
	);
	// Directory listings are reported as reads of the directory.
	const sources = reads.filter(
		(file) =>
			[repository, ...nodeModules].some((root) => file.startsWith(`${root}/`)) &&
			!file.startsWith(`${work}/`) &&
			statSync(file, { throwIfNoEntry: false })?.isFile() === true,
	);
	const tools = unique(
		execs
			.filter((event) => event.decision === "allow" && event.path !== producer.path)
			.map((event) => event.path),
	);
	const deniedExecs = unique(
		execs.filter((event) => event.decision === "deny").map((event) => event.path),
	);
	const deniedReads = unique(
		run.events
			.filter((event) => event.decision === "deny" && event.operation !== "process-exec*")
			.map((event) => `${event.operation} ${event.path}`),
	);
	const reachesNode = (file: string) =>
		file.startsWith(`${nodeInstallation}/`) || STUBS.includes(path.basename(file));
	return {
		// The enforced rules: the reports below observe what ran, these bound it.
		profile: run.profile,
		events: run.events.length,
		/**
		 * Whether the reports name the linker, which every successful link ran. The
		 * kernel drops sandbox reports without a loss event, so a missing report is
		 * not evidence of absence; the profile's denials are.
		 */
		linkerReported: tools.includes(linker),
		tools,
		deniedExecs,
		deniedReads,
		nodeOrCompilerExecs: execs
			.filter((event) => reachesNode(event.path))
			.map((event) => `${event.decision} ${event.path}`),
		sourceReads: {
			files: sources.length,
			// Contents are hashed too, so equal digests mean the same bytes at the same paths.
			sha256: sha256(sources.map((file) => `${file}\0${fileDigest(file)}`).join("\n")),
			list: sources.map((file) => path.relative(repository, file)),
		},
		packReads: reads.filter((file) => file.startsWith(`${path.dirname(pack)}/`)).length,
	};
}

type Producer =
	| { readonly kind: "node"; readonly path: string }
	| { readonly kind: "native"; readonly path: string; readonly expected: string };

interface Configuration {
	readonly name: string;
	readonly helpers: number;
	readonly persist: "off" | "full";
}

const CONFIGURATIONS: ReadonlyArray<Configuration> = [
	{ name: "one-participant", helpers: 0, persist: "off" },
	{ name: "native-helpers", helpers, persist: "full" },
];

/** How an entry builds a program and where the build leaves its state. */
interface EntryPlan {
	readonly source: string;
	readonly basename: string;
	/** Arguments after the producer, so Node and native producers share them. */
	command(
		producer: Producer,
		build: BuildRequest,
	): {
		argv: Array<string>;
		cwd: string;
		environment: Record<string, string>;
		output: string;
		store: string;
		trace?: string;
	};
}

interface BuildRequest {
	readonly entry: string;
	readonly name: string;
	/** This build's own state: store, cache, project root and scratch. */
	readonly state: string;
	readonly helpers: number;
	readonly persist: "off" | "full";
}

const PLANS: Record<EntryName, EntryPlan> = {
	driver: {
		source: "src/driver/cli.ts",
		basename: "driver",
		command(producer, build) {
			const output = path.join(build.state, "out", build.name);
			const store = path.join(build.state, "store");
			const trace = path.join(build.state, "trace.json");
			return {
				argv: [
					...(producer.kind === "node"
						? [producer.path, path.join(repository, "src/driver/cli.ts")]
						: [producer.path]),
					"build",
					build.entry,
					"-o",
					output,
					"--pack",
					pack,
					"--store",
					store,
					"--persist",
					build.persist,
					"--workers",
					String(build.helpers),
					"--trace",
					trace,
				],
				cwd: repository,
				environment: { MALIGATOR_CACHE_DIR: path.join(build.state, "cache") },
				output,
				store,
				trace,
			};
		},
	},
	cli: {
		source: "src/index.ts",
		basename: "maligator",
		command(producer, build) {
			const project = path.join(build.state, "project");
			mkdirSync(project, { recursive: true });
			return {
				argv: [
					...(producer.kind === "node"
						? [producer.path, path.join(repository, "src/index.ts")]
						: [producer.path]),
					"build",
					build.entry,
					"--production",
					"--name",
					build.name,
					"--verbose",
					"--jobs",
					String(build.helpers + 1),
					...(build.persist === "full" ? [] : ["--no-cache"]),
				],
				// The public CLI builds the project in its working directory.
				cwd: project,
				environment: {
					MALIGATOR_CACHE_DIR: path.join(build.state, "cache"),
					MALIGATOR_RUNTIME_PACK: pack,
				},
				output: path.join(project, ".cache", "mal-build", "production", build.name),
				store: path.join(build.state, "cache", "v1", "compiler-store"),
			};
		},
	},
};

/** Section contents and identity load commands of a Mach-O executable. */
function executableFacts(file: string) {
	const bytes = readFileSync(file);
	const image = readMachO(bytes);
	const sections: Record<string, string> = {};
	for (const section of image.sections) {
		// Zero-fill sections have no file contents.
		if (section.offset === 0) continue;
		sections[`${section.segment},${section.name}`] = sha256(
			sectionContent(image, section),
		);
	}
	return {
		sha256: sha256(bytes),
		bytes: bytes.length,
		uuid: machUuid(bytes),
		sectionsSha256: sha256(JSON.stringify(sections)),
		sections,
	};
}

function machUuid(bytes: Uint8Array): string | undefined {
	const LC_UUID = 0x1b;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let at = 32;
	for (let command = 0; command < view.getUint32(16, true); command++) {
		if (view.getUint32(at, true) === LC_UUID)
			return Buffer.from(bytes.subarray(at + 8, at + 24)).toString("hex");
		at += view.getUint32(at + 4, true);
	}
	return undefined;
}

interface Stage {
	readonly entry: EntryName;
	readonly configuration: string;
	readonly generation: Generation;
	readonly producer: {
		readonly kind: Producer["kind"];
		readonly path: string;
		readonly sha256: string;
	};
	readonly helperHost: Record<string, unknown>;
	readonly argv: ReadonlyArray<string>;
	readonly status: number | null;
	readonly stderrTail: string;
	readonly rusage: Rusage;
	readonly executable?: ReturnType<typeof executableFacts> & { readonly path: string };
	readonly linkedObjects:
		| ReturnType<typeof linkedObjects>
		| { readonly unavailable: string };
	readonly records?: string;
	readonly declaredInputs?: ReturnType<typeof declaredInputs>;
	readonly callTargets?: ReturnType<typeof callTargets>;
	readonly launches?: ReadonlyArray<string>;
	readonly modules?: {
		count: number;
		sha256: string;
		/** Modules without a read report; the kernel drops reports, so this observes only. */
		unread: ReadonlyArray<string>;
	};
	readonly sandbox: ReturnType<typeof observed>;
}

/** Every build's state directory, so each build can hide all the others. */
const stateDirectories: Array<string> = [];

/**
 * A build's directories: `state` holds its store, cache, project and scratch, which
 * every later build is denied; `producer` holds the executable the next generation
 * runs.
 */
function buildDirectories(...parts: Array<string>) {
	const root = path.join(work, ...parts);
	const state = path.join(root, "state");
	stateDirectories.push(state);
	mkdirSync(state, { recursive: true });
	return { state, producer: path.join(root, "producer") };
}

function confinementFor(producer: Producer, state: string, outputDirectory: string) {
	const hidden = stateDirectories.filter((directory) => directory !== state);
	if (producer.kind === "node")
		return { execs: "any", executableDirectories: [], quiet: [work], hidden } as const;
	return {
		execs: [producer.path, "/usr/bin/xcrun", linker],
		executableDirectories: [outputDirectory],
		quiet: [work],
		hidden: [nodeInstallation, ...hidden],
	};
}

function helperHost(entry: EntryName, trace: TraceDocument | undefined, stderr: string) {
	const helperEntry = {
		module: "src/driver/worker.ts",
		sha256: fileDigest(path.join(repository, "src/driver/worker.ts")),
	};
	if (entry === "driver" && trace !== undefined) {
		const byParticipant: Record<string, number> = {};
		for (const job of trace.jobs) {
			const key = String(job.participant ?? "none");
			byParticipant[key] = (byParticipant[key] ?? 0) + 1;
		}
		return {
			host: (trace.details.helperMemory as { host?: string } | undefined)?.host,
			threads: trace.workerThreads.length,
			jobsByParticipant: byParticipant,
			entry: helperEntry,
		};
	}
	const reported = /\((\d+) compiler helpers?, (\w+) scheduling\)/.exec(stderr);
	return {
		threads: reported ? Number(reported[1]) : undefined,
		scheduling: reported?.[2],
		entry: helperEntry,
	};
}

/** Runs one generation's build: `producer` compiles `entry` into the next producer. */
function buildStage(
	entry: EntryName,
	configuration: Configuration,
	generation: Generation,
	producer: Producer,
	directories: { state: string; producer: string },
): { stage: Stage; output: string | undefined } {
	const { state } = directories;
	const plan = PLANS[entry];
	if (producer.kind === "native" && fileDigest(producer.path) !== producer.expected)
		throw new Error(`${entry} ${generation}: the producer is not the previous output`);
	const command = plan.command(producer, {
		entry: path.join(repository, plan.source),
		name: plan.basename,
		state,
		helpers: configuration.helpers,
		persist: configuration.persist,
	});
	mkdirSync(path.dirname(command.output), { recursive: true });
	process.stdout.write(`${entry} ${configuration.name} ${generation}: `);
	const run = confinedRun(path.join(state, "run"), command.argv, {
		cwd: command.cwd,
		environment: command.environment,
		confinement: confinementFor(producer, state, path.dirname(command.output)),
	});
	process.stdout.write(
		`exit ${run.status}, ${Math.round(run.rusage.realMs)} ms, ${(run.rusage.instructions / 1e9).toFixed(1)}B instructions\n`,
	);
	const trace =
		command.trace !== undefined && existsSync(command.trace)
			? (JSON.parse(readFileSync(command.trace, "utf8")) as TraceDocument)
			: undefined;
	const built = run.status === 0 && existsSync(command.output);
	let output: string | undefined;
	if (built) {
		// The next generation runs from outside this build's state, which it may not read.
		output = driverPath(directories.producer, plan.basename);
		copyFileSync(command.output, output);
	}
	const sandbox = observed(run, producer);
	const read = new Set(sandbox.sourceReads.list);
	const modules =
		trace === undefined
			? undefined
			: [...new Set(trace.jobs.map((job) => job.module))]
					// The compiler makes these itself, so no file holds them.
					.filter((module) => !module.startsWith("maligator:"))
					.map((module) =>
						path.relative(repository, realpathSync(path.resolve(repository, module))),
					);
	return {
		output,
		stage: {
			entry,
			configuration: configuration.name,
			generation,
			producer: {
				kind: producer.kind,
				path: producer.path,
				sha256: fileDigest(producer.path),
			},
			helperHost: helperHost(entry, trace, run.stderr),
			argv: run.argv,
			status: run.status,
			stderrTail: run.stderr.slice(-2000),
			rusage: run.rusage,
			...(output === undefined
				? {}
				: { executable: { ...executableFacts(output), path: output } }),
			linkedObjects:
				trace === undefined || !built
					? {
							unavailable:
								entry === "cli"
									? "The public CLI does not expose a build trace"
									: "Build did not produce a trace and executable",
						}
					: linkedObjects(trace, command.store, pack),
			...(configuration.persist === "full"
				? {
						records: canonicalRecords(command.store, { unkeyed: ["product"] }),
						declaredInputs: declaredInputs(command.store),
					}
				: {}),
			...(trace !== undefined && built && configuration.persist === "full"
				? {
						callTargets: callTargets(command.store, trace, command.output, {
							deadStripped: true,
						}),
					}
				: {}),
			...(trace === undefined
				? {}
				: {
						launches: trace.launches.map(
							(launch) => `${launch.purpose} ${String(launch.argv[0])}`,
						),
					}),
			...(modules === undefined
				? {}
				: {
						modules: {
							count: modules.length,
							sha256: sha256(modules.toSorted().join("\n")),
							unread: modules.filter((module) => !read.has(module)),
						},
					}),
			sandbox,
		},
	};
}

/**
 * The inputs a build observed, as its product head lists them: every file it
 * read or looked up, with the digest it saw. Paths are relative to the repository.
 */
function declaredInputs(store: string) {
	if (!existsSync(path.join(store, "records", "product"))) return undefined;
	const entries = storedHead(store)
		.head.observations.map(
			(entry) => `${path.relative(repository, entry.path)}\0${entry.digest ?? "missing"}`,
		)
		.sort();
	return { count: entries.length, sha256: sha256(entries.join("\n")) };
}

/** Pairwise equality of the facets every generation must reproduce. */
function compareGenerations(stages: ReadonlyArray<Stage>) {
	const facets = (stage: Stage) => ({
		executable: stage.executable?.sha256,
		sections: stage.executable?.sectionsSha256,
		records: stage.records,
		callTargets: stage.callTargets?.digest,
		declaredInputs: stage.declaredInputs?.sha256,
		modules: stage.modules?.sha256,
		// Observed only: the kernel drops sandbox reports, so a difference can be a lost report.
		observedReads:
			stage.producer.kind === "native" ? stage.sandbox.sourceReads.sha256 : undefined,
	});
	const pairs: Array<Record<string, unknown>> = [];
	for (let left = 0; left < stages.length; left++) {
		for (let right = left + 1; right < stages.length; right++) {
			const a = stages[left]!;
			const b = stages[right]!;
			const [fa, fb] = [facets(a), facets(b)];
			const equal: Record<string, boolean | "not compared"> = {};
			for (const key of Object.keys(fa) as Array<keyof typeof fa>)
				equal[key] =
					fa[key] === undefined || fb[key] === undefined
						? "not compared"
						: fa[key] === fb[key];
			const differingSections =
				a.executable && b.executable
					? Object.keys({ ...a.executable.sections, ...b.executable.sections }).filter(
							(name) => a.executable!.sections[name] !== b.executable!.sections[name],
						)
					: [];
			pairs.push({
				pair: `${a.generation}-${b.generation}`,
				equal,
				...(differingSections.length > 0 ? { differingSections } : {}),
				...(a.executable && b.executable && a.executable.uuid !== b.executable.uuid
					? { uuids: [a.executable.uuid, b.executable.uuid] }
					: {}),
			});
		}
	}
	return pairs;
}

/** The conditions a chain must meet; each is a named boolean in the result. */
function verdicts(
	stages: ReadonlyArray<Stage>,
	entry: EntryName,
	configuration: Configuration,
) {
	const native = stages.filter((stage) => stage.producer.kind === "native");
	const digests = new Set(stages.map((stage) => stage.executable?.sha256));
	const records = new Set(stages.map((stage) => stage.records));
	const inputs = new Set(stages.map((stage) => stage.declaredInputs?.sha256));
	const modules = new Set(stages.map((stage) => stage.modules?.sha256));
	return {
		allBuilt: stages.every(
			(stage) => stage.status === 0 && stage.executable !== undefined,
		),
		producersArePreviousOutputs: native.every(
			(stage, index) => stage.producer.sha256 === stages[index]!.executable?.sha256,
		),
		executablesIdentical: digests.size === 1,
		recordsIdentical:
			stages.every((stage) => stage.records === undefined) || records.size === 1,
		callTargetsResolved: stages.every((stage) => (stage.callTargets?.wrong ?? 0) === 0),
		nativeStagesReachNoNodeOrCompiler: native.every(
			(stage) =>
				stage.sandbox.nodeOrCompilerExecs.length === 0 &&
				stage.sandbox.deniedReads.length === 0,
		),
		nativeStagesRunOnlyTheLinker: native.every((stage) =>
			stage.sandbox.tools.every((tool) => tool === "/usr/bin/xcrun" || tool === linker),
		),
		declaredInputsIdentical: inputs.size === 1,
		traceModulesIdentical: modules.size === 1,
		...(entry === "driver"
			? {
					linkedObjectsAttributed: stages.every(
						({ linkedObjects }) =>
							"generated" in linkedObjects &&
							linkedObjects.generated.length > 0 &&
							linkedObjects.unlinkedFamilies.length === 0 &&
							linkedObjects.generated.every(
								(object) =>
									object.job !== undefined &&
									(object.objectVerified || configuration.persist === "off"),
							),
					),
					nativeHelpersSuppliedGeneratedObjects:
						configuration.helpers === 0 ||
						native.every(
							(stage) =>
								stage.helperHost.host === "native" &&
								stage.helperHost.threads === configuration.helpers &&
								"generated" in stage.linkedObjects &&
								stage.linkedObjects.generated.length > 0 &&
								stage.linkedObjects.generated.every(
									(object) => object.supplier === "helper",
								),
						),
				}
			: {}),
	};
}

function chain(entry: EntryName, configuration: Configuration) {
	const stages: Array<Stage> = [];
	let producer: Producer = { kind: "node", path: node };
	for (const generation of GENERATIONS) {
		const { stage, output } = buildStage(
			entry,
			configuration,
			generation,
			producer,
			buildDirectories(entry, configuration.name, generation),
		);
		stages.push(stage);
		if (output === undefined) break;
		producer = { kind: "native", path: output, expected: fileDigest(output) };
	}
	return {
		entry,
		configuration,
		stages,
		comparisons: compareGenerations(stages),
		verdicts: verdicts(stages, entry, configuration),
	};
}

interface Behaviour {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

const outcome = (run: { status: number | null; stdout: string; stderr: string }) => ({
	status: run.status,
	stdout: run.stdout,
	stderr: run.stderr,
});

/** `--help` of Node's host and of every generation, which must print the same text. */
function helpCheck(entry: EntryName, producers: ReadonlyArray<[string, Producer]>) {
	const script = path.join(repository, PLANS[entry].source);
	const runs: Record<string, Behaviour> = {};
	for (const [label, producer] of producers) {
		const argv =
			producer.kind === "node"
				? [producer.path, script, "--help"]
				: [producer.path, "--help"];
		const { state } = buildDirectories(entry, "behaviour", label, "help");
		runs[label] = outcome(
			confinedRun(state, argv, {
				cwd: repository,
				environment: { MALIGATOR_CACHE_DIR: path.join(state, "cache") },
				confinement: confinementFor(producer, state, state),
			}),
		);
	}
	return { runs, identical: allEqual(Object.values(runs)) };
}

function allEqual(items: ReadonlyArray<unknown>): boolean {
	const [first, ...rest] = items.map((item) => JSON.stringify(item));
	return rest.every((item) => item === first);
}

/** Builds a fixture with Node's host and every generation; diagnostics and executables must match. */
function fixtureBuilds(
	entry: EntryName,
	fixture: "app" | "invalid",
	producers: ReadonlyArray<[string, Producer]>,
) {
	const plan = PLANS[entry];
	const builds: Record<string, Record<string, unknown>> = {};
	const executables: Record<string, string> = {};
	for (const [label, producer] of producers) {
		const { state } = buildDirectories(entry, "behaviour", label, fixture);
		const command = plan.command(producer, {
			entry: path.join(fixtures, fixture, "main.ts"),
			name: fixture,
			state,
			helpers: 0,
			persist: "off",
		});
		mkdirSync(path.dirname(command.output), { recursive: true });
		const run = confinedRun(path.join(state, "run"), command.argv, {
			cwd: command.cwd,
			environment: command.environment,
			confinement: confinementFor(producer, state, path.dirname(command.output)),
		});
		// Paths that name this build's own state differ by producer; the rest must not.
		const stderr = run.stderr
			.replaceAll(state, "<state>")
			.replace(/ in \d+ ms/g, " in <ms>");
		builds[label] = {
			status: run.status,
			stderr,
			...(existsSync(command.output) ? { executable: fileDigest(command.output) } : {}),
		};
		if (existsSync(command.output)) executables[label] = command.output;
	}
	return { builds, executables };
}

function behaviour(entry: EntryName, producers: ReadonlyArray<[string, Producer]>) {
	process.stdout.write(`${entry} behaviour\n`);
	const help = helpCheck(entry, producers);
	const invalid = fixtureBuilds(entry, "invalid", producers);
	const nodeOnInvalid = spawnSync(node, [path.join(fixtures, "invalid", "main.ts")], {
		encoding: "utf8",
	});
	const app = fixtureBuilds(entry, "app", producers);
	const nodeOnApp = spawnSync(node, [path.join(fixtures, "app", "main.ts")], {
		encoding: "utf8",
	});
	const runs: Record<string, Behaviour> = {};
	for (const [label, executable] of Object.entries(app.executables))
		runs[label] = outcome(spawnSync(executable, [], { encoding: "utf8" }));
	const expected = { status: nodeOnApp.status, stdout: nodeOnApp.stdout, stderr: "" };
	const matchesNode = (label: string) => {
		const run = runs[label];
		return (
			run !== undefined &&
			run.status === expected.status &&
			run.stdout === expected.stdout &&
			run.stderr === ""
		);
	};
	return {
		help,
		invalidInput: {
			fixture: FIXTURES.invalid,
			builds: invalid.builds,
			rejectedByEveryProducer: Object.values(invalid.builds).every(
				(build) => build.status === 1 && build.executable === undefined,
			),
			diagnosticsIdentical: allEqual(Object.values(invalid.builds)),
			node: {
				status: nodeOnInvalid.status,
				code: /\b(ERR_[A-Z_]+)\b/.exec(nodeOnInvalid.stderr)?.[1],
			},
		},
		application: {
			fixture: FIXTURES.app,
			builds: app.builds,
			executablesIdentical: allEqual(
				Object.values(app.builds).map((build) => build.executable),
			),
			node: expected,
			runs,
			builtByCMatchesNode: matchesNode("C"),
			everyBuildMatchesNode: producers.every(([label]) => matchesNode(label)),
		},
	};
}

const frozen = generationSource(repository);
const manifest = captureRunManifest(
	"selfhost",
	{
		purpose:
			"three-generation self-build of the driver and the public CLI from TypeScript, Node then native",
	},
	{ pack },
);
const results: Array<Record<string, unknown>> = [];
const failures: Array<string> = [];
for (const entry of entries) {
	const chains = CONFIGURATIONS.map((configuration) => chain(entry, configuration));
	const producers: Array<[string, Producer]> = [["node", { kind: "node", path: node }]];
	for (const stage of chains[0]!.stages) {
		if (stage.executable === undefined) break;
		const file = path.join(
			work,
			entry,
			chains[0]!.configuration.name,
			stage.generation,
			"producer",
			"bin",
			PLANS[entry].basename,
		);
		producers.push([
			stage.generation,
			{ kind: "native", path: file, expected: stage.executable.sha256 },
		]);
	}
	const configurationsAgree = allEqual(
		chains.map((each) => each.stages.map((stage) => stage.executable?.sha256)),
	);
	const observed = behaviour(entry, producers);
	const checks = {
		configurationsAgree,
		helpIdentical: observed.help.identical,
		invalidInputRejected: observed.invalidInput.rejectedByEveryProducer,
		diagnosticsIdentical: observed.invalidInput.diagnosticsIdentical,
		applicationExecutablesIdentical: observed.application.executablesIdentical,
		applicationMatchesNode: observed.application.everyBuildMatchesNode,
	};
	for (const [scope, conditions] of [
		...chains.map((each) => [each.configuration.name, each.verdicts] as const),
		["behaviour", checks] as const,
	])
		for (const [name, passed] of Object.entries(conditions))
			if (!passed) failures.push(`${entry} ${scope}: ${name}`);
	results.push({
		entry,
		source: PLANS[entry].source,
		chains,
		configurationsAgree,
		behaviour: observed,
	});
}
/**
 * Negative controls: under the profile of a native stage, Node and the C compiler
 * driver cannot start, whatever path reaches them.
 */
function exclusionControls() {
	const state = buildDirectories("controls").state;
	const confinement = confinementFor(
		{ kind: "native", path: path.join(work, "no-producer"), expected: "" },
		state,
		state,
	);
	const attempt = (label: string, argv: ReadonlyArray<string>) => {
		const run = confinedRun(path.join(state, label), argv, {
			cwd: repository,
			environment: {},
			confinement,
		});
		return { argv, status: run.status, stderr: run.stderr.trim().slice(-500) };
	};
	return {
		node: attempt("node", [node, "--version"]),
		nodeThroughPath: attempt("node-path", [path.join(stubs, "node"), "--version"]),
		clang: attempt("clang", ["/usr/bin/clang", "--version"]),
	};
}
const controls = exclusionControls();

const after = generationSource(repository);
if (after.sha256 !== frozen.sha256)
	throw new Error("the source tree changed during the run; its results are not evidence");

writeResult(
	manifest,
	{
		recordedAtUtc: new Date().toISOString(),
		evidence: "indicative timings; digests, records and sandbox reports are exact",
		source: frozen,
		pack: { path: pack, sha256: fileDigest(pack) },
		node: { path: node, version: process.version },
		linker,
		helpers,
		configurations: CONFIGURATIONS,
		controls,
		normalizations: [
			"Records: segment handles and offsets removed (canonicalRecords); where a job stored an object is placement, not content.",
			"Product records: compared by value without their key, which hashes the destination path and, for the public CLI, the project root; every build has its own by construction. The value, which names the stored graph with every observed input by its digest, is compared whole.",
			"Executables: none. Every build names its output with the same basename, because the linker derives the code-signing identifier, and with it the UUID, from the file name.",
			"Diagnostics: the build's own state directory and the elapsed milliseconds are replaced in compared stderr.",
		],
		sandbox: {
			nativeExecs: ["<producer>", "/usr/bin/xcrun", linker, "<output directory>"],
			hidden: [nodeInstallation, "every other build's state"],
			pathStubs: STUBS,
		},
		entries: results,
	},
	{ variant: "generations" },
);
for (const failure of failures) console.error(`FAIL ${failure}`);
if (failures.length > 0) process.exitCode = 1;
