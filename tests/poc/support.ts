import { execFileSync, spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	closeSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { expect, vi } from "vitest";
import { pinnedLinker } from "#driver/linker";
import { writeGraph } from "../../bench/poc/scaling/graph.ts";
import type { GeneratedGraph, GraphOptions } from "../../bench/poc/scaling/graph.ts";
import {
	cli,
	cliBuild,
	driverPath,
	matchesOracle,
	oracle,
	requireBuild,
	resolvePack,
	storedHead,
	WatchProcess,
} from "../../bench/poc/scaling/harness.ts";
import type { CliBuild, TraceDocument } from "../../bench/poc/scaling/harness.ts";
import { artifactFileDigest, withArtifactFileLock } from "../../src/artifact-store.ts";
import { sanitizerMode } from "../../src/build-flags.ts";
import { compilerStoreDirectory, maligatorCacheDirectory } from "../../src/cache-root.ts";
import { hashCompilerSources } from "../../src/driver/identity.ts";
import {
	isLinuxPackTarget,
	PACK_TARGETS,
	readPackManifest,
	readVerifiedPack,
	supportsRuntimeCompiler,
} from "../../src/driver/pack.ts";
import type { LinuxPackTarget, PrimordialPolicy } from "../../src/driver/pack.ts";
import { bindingCompiler } from "../../src/ffi/compiler.ts";
import { prepareLinuxPack, preparePack } from "../../src/runtime-pack/prepare.ts";
import type { PreparePackOptions } from "../../src/runtime-pack/prepare.ts";
import { decodeRecord, sha256, Store } from "../../src/store/store.ts";
import { NATIVE_FIXTURE_PACKS } from "../../src/test-harness-defaults.ts";
import { pinnedZigDownload } from "../../src/toolchain-fetch.ts";
import { nativeRustTarget } from "../../src/toolchain.ts";

const nativeTarget = nativeRustTarget(process.platform, process.arch);
export const hostTarget = PACK_TARGETS.find((target) => target === nativeTarget);

export const buildsNative = hostTarget !== undefined;
/** Whether a pack of the host can hold the compiler that `eval` needs. */
export const evaluatesSource =
	hostTarget !== undefined && supportsRuntimeCompiler(hostTarget, sanitizerMode());
/** Whether the host runs arm64 code, which can take the few registers of x86-64. */
export const buildsNarrow = buildsNative && hostTarget !== "x86_64-unknown-linux-gnu";

/** Whether the toolchain for cross-preparing a Linux pack and linking with it is installed. */
export function canLinkLinuxPack(target: LinuxPackTarget): boolean {
	const zig = pinnedZigDownload(
		process.platform,
		process.arch,
		maligatorCacheDirectory(),
	)?.executable;
	return (
		(process.env.ZIG !== undefined || (zig !== undefined && existsSync(zig))) &&
		spawnSync("rustup", ["target", "list", "--installed"], {
			cwd: path.join(import.meta.dirname, "../../runtime/rust"),
			encoding: "utf8",
		})
			.stdout?.split(/\r?\n/)
			.includes(target) === true
	);
}

/**
 * Mach-O by design: development placement reserves text in an arm64 Mach-O
 * executable and patches edited code into it, re-signing it. An ELF build links
 * every change.
 */
export const patchesMachO = hostTarget === "aarch64-apple-darwin";

export const linksMachO = hostTarget === "aarch64-apple-darwin";

/**
 * The host target's pack: `$MALIGATOR_DRIVER_PACK`, else prepared now. Preparing
 * compiles the runtime once per checkout; builds only link against it.
 */
export function preparedPack(): string {
	if (isLinuxPackTarget(hostTarget))
		return (
			process.env.MALIGATOR_DRIVER_PACK ??
			prepareLinuxPack({ target: hostTarget }).packJson
		);
	return resolvePack(undefined);
}

/**
 * `environment` for a Linux C compile into a fresh `MALIGATOR_CACHE_DIR`, sharing
 * the pack's pinned Zig and the default cache's Zig global cache. Without them, Zig
 * rebuilds the target's libc for every such compile, about 30 s each.
 */
export function withSharedZigCache(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	if (!isLinuxPackTarget(hostTarget)) return environment;
	return {
		...environment,
		ZIG: bindingCompiler(hostTarget, process.env).tool.path,
		ZIG_GLOBAL_CACHE_DIR:
			process.env.ZIG_GLOBAL_CACHE_DIR ??
			path.join(maligatorCacheDirectory(undefined, process.env), "zig", "global"),
	};
}

/** Prepares the host target's pack from the current checkout, or reuses it. */
export function prepareHostPack(options: PreparePackOptions) {
	return isLinuxPackTarget(hostTarget)
		? prepareLinuxPack({ ...options, target: hostTarget })
		: preparePack(options);
}

/**
 * The manifest of the host's pack for a test's own sanitizer. A pack that the runner of the
 * native tests prepared is taken by its variant instead of its identity: the identity covers
 * the tools of the host, so on a CI runner with a newer image than the one that prepared the
 * packs a test would build the runtime within its own time limit. The runner may also have
 * put another compiler in them.
 */
export function hostPack({
	primordials = "locked",
	realmsEnabled = false,
	runtimeCompiler = false,
}: Pick<
	PreparePackOptions,
	"primordials" | "realmsEnabled" | "runtimeCompiler"
> = {}): string {
	const sanitizer = sanitizerMode();
	const prepared = JSON.parse(process.env[NATIVE_FIXTURE_PACKS] ?? "[]") as Array<string>;
	const found = prepared.find((file) => {
		const pack = readPackManifest(file);
		return (
			pack.target === hostTarget &&
			(pack.runtimeCompiler !== undefined) === runtimeCompiler &&
			(pack.realmsEnabled ?? false) === realmsEnabled &&
			(pack.primordials ?? "locked") === primordials &&
			(pack.sanitizer ?? "none") === sanitizer &&
			!pack.profileEnabled &&
			!pack.perfStats
		);
	});
	return (
		found ??
		prepareHostPack({ sanitizer, primordials, realmsEnabled, runtimeCompiler }).packJson
	);
}

export function prepareHostEvalPack(primordials: PrimordialPolicy = "locked"): string {
	const sanitizer = sanitizerMode();
	if (!supportsRuntimeCompiler(hostTarget, sanitizer))
		throw new Error(
			`the ${hostTarget} pack has no ${sanitizer} runtime compiler component`,
		);
	return hostPack({ primordials, realmsEnabled: true, runtimeCompiler: true });
}

/**
 * For programs that measure their own `rss`. AddressSanitizer keeps freed memory resident
 * to catch late uses, by default more of it than such a program may grow.
 */
export function residentMemoryEnvironment(): NodeJS.ProcessEnv {
	const options = process.env.ASAN_OPTIONS;
	return options === undefined
		? {}
		: {
				ASAN_OPTIONS: `${options}:quarantine_size_mb=1:thread_local_quarantine_size_kb=16`,
			};
}

/** Builds `source` as an eval-enabled executable against a pack with the runtime compiler. */
export function evalProgram(
	pack: string,
	primordials: PrimordialPolicy,
	source: string,
	preciseRoots = false,
	file = "main.js",
): Project {
	const project = sourceProject({ [file]: source });
	const target = {
		...project,
		graph: { ...project.graph, entry: path.join(project.graph.root, file) },
	};
	return buildEvalProject(target, pack, primordials, preciseRoots);
}

/** Builds an eval-enabled source project through the internal driver. */
export function buildEvalProject(
	target: Project,
	pack: string,
	primordials: PrimordialPolicy,
	preciseRoots = false,
	driver?: string,
): Project {
	const config = path.join(target.root, "eval.config.mjs");
	writeFileSync(config, "export default { engine: { eval: true } };\n");
	const result = build(
		target,
		pack,
		[
			"--config",
			config,
			"--realms",
			...(preciseRoots ? ["--precise-roots"] : []),
			...(primordials === "mutable" ? ["--primordials", "mutable"] : []),
			"--workers",
			"0",
		],
		driver,
	);
	if (result.status !== 0)
		throw new Error(`building eval program failed (${result.status}):\n${result.stderr}`);
	return target;
}

export interface Project {
	readonly root: string;
	readonly graph: GeneratedGraph;
	readonly options: GraphOptions;
	readonly store: string;
	readonly output: string;
}

const roots: Array<string> = [];

export function removeProjects(): void {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	compiledDrivers.clear();
}

/**
 * The hosts a driver test runs through: the TypeScript driver on Node, whose helpers
 * are `node:worker_threads`, and the driver compiled to an executable, whose helpers
 * are `maligator:workers`.
 */
export const DRIVER_HOSTS = ["node", "native"] as const;
export type DriverHost = (typeof DRIVER_HOSTS)[number];

const compiledDrivers = new Map<
	string,
	{ executable: string; changedFile: () => string | undefined }
>();

/** Builds the Node-hosted reference for a test that compares fresh driver builds. */
export function buildTestDriver(pack: string): string {
	return compileTestDriver(pack, scratchRoot(), "off");
}

/** The executable that runs the driver on `host`, or undefined for Node. Each
 * invocation shares a build store so the driver can verify and reuse its product.
 */
export function driverFor(host: DriverHost, pack: string): string | undefined {
	if (host === "node") return undefined;
	const manifest = path.resolve(pack);
	const identity = sha256(
		JSON.stringify([
			hashCompilerSources(),
			manifest,
			artifactFileDigest(manifest),
			pinnedLinker().digest,
		]),
	);
	const compiled = compiledDrivers.get(identity);
	if (compiled !== undefined && compiled.changedFile() === undefined)
		return compiled.executable;
	const { changedFile } = readVerifiedPack(manifest, {
		store: new Store(compilerStoreDirectory()),
	});
	const temporary = process.env.MAL_TEST_CACHE_ROOT;
	const driver =
		temporary === undefined
			? buildTestDriver(pack)
			: withArtifactFileLock(path.join(temporary, "drivers", `${identity}.lock`), () =>
					compileTestDriver(pack, path.join(temporary, "drivers", identity), "full"),
				);
	const changed = changedFile();
	if (changed !== undefined)
		throw new Error(`the driver pack changed during compilation: ${changed}`);
	compiledDrivers.set(identity, { executable: driver, changedFile });
	return driver;
}

function compileTestDriver(
	pack: string,
	root: string,
	persistence: "off" | "full",
): string {
	const output = driverPath(root, "maligator-driver");
	const result = spawnSync(
		process.execPath,
		[
			cli,
			"build",
			cli,
			"-o",
			output,
			"--pack",
			pack,
			"--store",
			path.join(root, "store"),
			"--persist",
			persistence,
		],
		{ encoding: "utf8" },
	);
	if (result.status !== 0)
		throw new Error(`compiling the driver failed (${result.status}):\n${result.stderr}`);
	return output;
}

/** A temporary directory that `removeProjects` deletes, for fixtures that write their own sources. */
export function scratchRoot(): string {
	const root = mkdtempSync(path.join(tmpdir(), "mal-poc-test-"));
	roots.push(root);
	return root;
}

/** A generated program small enough that a build takes a fraction of a second. */
export function project(overrides: Partial<GraphOptions> = {}): Project {
	const root = mkdtempSync(path.join(tmpdir(), "mal-poc-test-"));
	roots.push(root);
	const options: GraphOptions = {
		leaves: 64,
		modules: 8,
		variant: "wide",
		terms: 3,
		...overrides,
	};
	mkdirSync(path.join(root, "out"));
	return {
		root,
		graph: writeGraph(path.join(root, "graph"), options),
		options,
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
	};
}

export function build(
	target: Project,
	pack: string,
	args: ReadonlyArray<string> = [],
	driver?: string,
): CliBuild {
	return cliBuild({
		...(driver === undefined ? {} : { driver }),
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		pack,
		traceFile: path.join(
			target.root,
			`trace-${Math.random().toString(36).slice(2)}.json`,
		),
		args,
	});
}

/** A fresh ESM package of `files` (path to text) whose entry is `main.js`. */
export function sourceProject(files: Readonly<Record<string, string>>): Project {
	const root = scratchRoot();
	const source = path.join(root, "graph");
	mkdirSync(path.join(root, "out"));
	const all = { "package.json": '{ "type": "module" }\n', ...files };
	for (const [file, text] of Object.entries(all)) {
		mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
		writeFileSync(path.join(source, file), text);
	}
	return {
		root,
		graph: {
			root: source,
			entry: path.join(source, "main.js"),
			files: Object.keys(all),
			leaves: [],
			sourceBytes: 0,
		},
		options: { leaves: 0, modules: Object.keys(files).length, variant: "wide", terms: 0 },
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
	};
}

/** Successful stdout for the same arguments. Run Node only when requested. */
export function outputs(
	target: Project,
	args: ReadonlyArray<string> = [],
): { product: string; node: string } {
	let reference: string | undefined;
	return {
		product: execFileSync(target.output, args, { encoding: "utf8" }),
		get node() {
			return (reference ??= execFileSync(
				process.execPath,
				[target.graph.entry, ...args],
				{
					encoding: "utf8",
				},
			));
		},
	};
}

/** The record files of one kind in a store, with their text. */
export function recordFiles(
	store: string,
	kind: string,
): Array<{ file: string; text: string }> {
	const directory = path.join(store, "records", kind);
	if (!existsSync(directory)) return [];
	return readdirSync(directory).map((name) => {
		const file = path.join(directory, name);
		return { file, text: readFileSync(file, "utf8") };
	});
}

/** The value of a record file, which must be intact. */
export function recordValue<T>(file: string): T {
	const envelope = decodeRecord<T>(readFileSync(file));
	if (!envelope) throw new Error(`${file} is not an intact record`);
	return envelope.value;
}

/** Flips one byte of `file` in place, by default near its end, keeping its inode and size. */
export function flipByte(file: string, at = -9): void {
	const bytes = readFileSync(file);
	const index = at < 0 ? bytes.length + at : at;
	bytes[index] = bytes[index]! ^ 0xff;
	writeFileSync(file, bytes);
}

/** The file with the stored graph that the store's one head builds on. */
export function graphFile(store: string): string {
	return new Store(store).blobPath(storedHead(store).graph.digest);
}

/** The archive with the families of `moduleId` that the store's one head links. */
export function bucketFile(store: string, moduleId: string): string {
	const { archive } = storedHead(store).head.modules.find(
		(module) => module.id === moduleId,
	)!.bucket;
	return path.join(store, "segments", archive.slice(0, 2), archive.slice(2));
}

/** Another store and output directory for the same sources; the file name stays, since the signature embeds it. */
export function cleanCopy(target: Project): Project {
	const root = path.join(target.root, `clean-${Math.random().toString(36).slice(2)}`);
	mkdirSync(path.join(root, "out"), { recursive: true });
	return {
		...target,
		root,
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
	};
}

/**
 * What any other build of the same sources has to equal: compiled by one participant
 * that reads and leaves no records, so a fault in sharing or keeping work can't be in
 * both. A cold build with records, which `cleanCopy` is for, goes through that code.
 */
export function controlBuild(
	target: Project,
	pack: string,
	args: ReadonlyArray<string> = [],
): {
	readonly trace: TraceDocument;
	readonly output: string;
	readonly executable: Buffer;
} {
	const control = cleanCopy(target);
	const trace = requireBuild(
		"control",
		build(control, pack, [...args, "--workers", "0", "--persist", "off"]),
	);
	const { output } = control;
	return { trace, output, executable: readFileSync(output) };
}

/** Fails unless the product of `target` is, byte for byte, the one a `controlBuild` makes. */
export function expectControlBytes(target: Project, pack: string, step?: string): void {
	const { executable } = controlBuild(target, pack);
	expect(readFileSync(target.output).equals(executable), step).toBe(true);
}

/**
 * Saves `edits` (path to text) in the sources of `target`, each in one step, and returns
 * the last file's absolute path. A write in place is several events on Linux. A late one
 * for a file outside the graph starts another build, whose trace replaces the one a test
 * is about to read.
 */
export function save(target: Project, edits: Readonly<Record<string, string>>): string {
	let last = "";
	for (const [file, text] of Object.entries(edits)) {
		last = path.join(target.graph.root, file);
		writeFileSync(`${last}.saved`, text);
		renameSync(`${last}.saved`, last);
	}
	return last;
}

/**
 * The source of `lib.js` for a program with the entry `LEAF_MAIN`. The private `step`
 * throws at 0 and calls the private `check`, which throws at -3; a call in each keeps it
 * from being copied. `step` comes last, so that its extra `statements` move only its own
 * lines.
 */
export function leafModule(statements = 0): string {
	const work = Array.from(
		{ length: statements },
		(_, index) => `\tsum = (sum * 3 + ${index + 2}) % 1000003;\n`,
	).join("");
	return `function mark() {}
function check(n) {
	mark();
	if (n === -3) throw new RangeError("check " + n);
	return n * 2;
}
export function probe(n) {
	mark();
	return step(n) + step(n + 1);
}
function step(n) {
	let sum = n;
${work}	if (n === 0) throw new TypeError("step " + n);
	return check(n) + sum;
}
`;
}

/** Prints what `probe` of `leafModule` returns, or the stack of what it throws. */
export const LEAF_MAIN = `import { probe } from "./lib.js";
try {
	console.log(probe(Number(process.argv[2])));
} catch (error) {
	console.log(error.stack);
}
`;

/** Arguments of `LEAF_MAIN` for a result, an error of `check` and one of `step`. */
export const LEAF_INPUTS = ["7", "-3", "0"];

/** Runs `edit`, which returns a path that the build after it reports as changed, and rebuilds. */
export type Rebuild = (edit: () => string) => TraceDocument | Promise<TraceDocument>;

type SessionTrace = TraceDocument & { readonly generation: number };

/**
 * Collects the trace of every build of a watch session in `file`. The session writes
 * each trace over the last one, and a late file event can start another build before a
 * test has read the trace it asked for. A FIFO hands over all of them.
 */
function sessionTraces(file: string) {
	const made = spawnSync("mkfifo", [file], { encoding: "utf8" });
	if (made.status !== 0) throw new Error(`mkfifo failed: ${made.stderr}`);
	const traces = new Map<number, SessionTrace>();
	// Open for writing as well, or a read between two traces would report the end.
	const fd = openSync(file, constants.O_RDWR | constants.O_NONBLOCK);
	const chunk = Buffer.alloc(1 << 16);
	const decoder = new TextDecoder();
	let text = "";
	const drain = () => {
		try {
			for (;;) {
				const size = readSync(fd, chunk);
				text += decoder.decode(chunk.subarray(0, size), { stream: true });
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
		}
		// Only the brace that closes a document starts a line.
		const documents = text.split(/(?<=\n\}\n)/);
		text = documents.at(-1)!.endsWith("\n}\n") ? "" : documents.pop()!;
		for (const document of documents) {
			const trace = JSON.parse(document) as SessionTrace;
			traces.set(trace.generation, trace);
		}
	};
	// The session waits while the FIFO is full, so it is emptied without being asked.
	const timer = setInterval(drain, 5);
	const close = () => {
		clearInterval(timer);
		closeSync(fd);
	};
	return { traces, close };
}

/** Whether a watch session reports a build that stopped because a newer edit replaced one of its inputs. */
const overtaken = (message: { readonly ok?: unknown; readonly error?: unknown }) =>
	message.ok === false && / changed during the build[;,]/.test(String(message.error));

/**
 * Builds `target` cold, then gives `use` a way to edit and rebuild it: with a new process
 * for every build, or in one watch session. A session may also build for a late event of
 * an edit, as long as that build finds nothing to do or a next edit overtakes it.
 */
export async function withRebuilds(
	mode: "restart" | "watch",
	target: Project,
	pack: string,
	use: (rebuild: Rebuild) => Promise<void>,
	args: ReadonlyArray<string> = mode === "watch" ? ["--placement", "production"] : [],
): Promise<void> {
	if (mode === "restart") {
		requireBuild("cold build", build(target, pack, args));
		await use((edit) => {
			const changed = edit();
			return requireBuild(changed, build(target, pack, args));
		});
		return;
	}
	const traceFile = path.join(target.root, "watch.json");
	const session = sessionTraces(traceFile);
	const watcher = new WatchProcess({
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		pack,
		args: [...args, "--trace", traceFile],
	});
	try {
		const cold = await watcher.build(0, 60_000);
		expect(cold.ok).toBe(true);
		const requested = new Set([cold]);
		await use(async (edit) => {
			const after = watcher.messages.length;
			const changed = watcher.hold(edit);
			// A worker's entry is an input by its real path, other modules as they were imported.
			const paths = [changed, realpathSync(changed)];
			// One save can give several events, and a later one overtakes the build of the first.
			const report = await watcher.next(
				(message) =>
					message.type === "build" &&
					!overtaken(message) &&
					((message.changedInputs as Array<string> | undefined) ?? []).some((input) =>
						paths.includes(input),
					),
				after,
				30_000,
			);
			expect(
				report?.ok,
				`the watch session rebuilds for ${changed}: ${String(report?.error)}`,
			).toBe(true);
			requested.add(report!);
			// The report is printed before its trace is written.
			return await vi.waitFor(() => {
				const trace = session.traces.get(report!.generation!);
				if (trace === undefined)
					throw new Error(`no trace of generation ${report!.generation}`);
				return trace;
			}, 10_000);
		});
		const unexpected = watcher.messages.filter(
			(message) =>
				message.type === "build" &&
				!requested.has(message) &&
				(message.ok
					? message.mode !== "unchanged" ||
						(message.changedInputs as Array<string>).length > 0
					: !overtaken(message)),
		);
		expect(unexpected, "builds that no edit asked for").toEqual([]);
	} finally {
		await watcher.quit();
		session.close();
	}
}

export function matchesNode(target: Project): boolean {
	return matchesOracle(target.output, oracle(target.graph.entry, [["7"], ["-3"]])).ok;
}

/**
 * Pin journals of processes that are still running. A build closes its journal when it
 * ends; a killed build's journal stays behind but pins nothing once its process is gone.
 */
export function livePinJournals(store: string): Array<string> {
	const directory = path.join(store, ".artifact-readers-v1");
	if (!existsSync(directory)) return [];
	return readdirSync(directory).filter((name) => {
		try {
			process.kill(Number(name.split("-", 1)[0]), 0);
			return true;
		} catch {
			return false;
		}
	});
}

export function executableDigest(target: Project): string | undefined {
	return existsSync(target.output) ? sha256(readFileSync(target.output)) : undefined;
}

/** What a build handed to the linker: the symbol order file and the archives, in command-line order. */
export interface LinkCommand {
	readonly orderFile: string;
	readonly archives: ReadonlyArray<string>;
}

export function linkCommand(result: CliBuild, store: string): LinkCommand | undefined {
	const argv = result.trace?.launches.find((launch) => launch.purpose === "link")?.argv;
	if (!argv) return undefined;
	const segments = path.join(path.resolve(store), "segments") + path.sep;
	// The Mach-O and ELF drivers name the same input differently.
	const order = argv.findIndex(
		(argument) => argument === "-order_file" || argument === "--symbol-ordering-file",
	);
	return {
		orderFile: argv[order + 1]!,
		archives: argv.filter((argument) => argument.startsWith(segments)),
	};
}

/** The digest that names a content-addressed store file: its directory plus its file name. */
export function storeName(file: string): string {
	return path.basename(path.dirname(file)) + path.basename(file);
}

/** Store files of a link command whose bytes no longer hash to their name. */
export function damagedLinkInputs(command: LinkCommand): Array<string> {
	return [command.orderFile, ...command.archives].filter(
		(file) => !existsSync(file) || sha256(readFileSync(file)) !== storeName(file),
	);
}

/** Starts a CLI build without waiting for it, so a test can stop, resume or cancel it. */
export function startBuild(
	target: Project,
	pack: string,
	args: ReadonlyArray<string>,
	driver?: string,
): { child: ChildProcess; traceFile: string } {
	const traceFile = path.join(
		target.root,
		`trace-${Math.random().toString(36).slice(2)}.json`,
	);
	const child = spawn(
		driver ?? process.execPath,
		[
			...(driver === undefined ? [cli] : []),
			"build",
			target.graph.entry,
			"-o",
			target.output,
			"--pack",
			pack,
			"--store",
			target.store,
			"--trace",
			traceFile,
			...args,
		],
		{ stdio: "ignore" },
	);
	return { child, traceFile };
}

/**
 * Waits until a build stopped itself with SIGSTOP; fails if it exited instead, or if
 * it has not stopped within `timeoutMs`.
 */
export async function stopped(
	stopping: { readonly pid?: number | undefined },
	timeoutMs = Number.POSITIVE_INFINITY,
): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		const state = spawnSync("ps", ["-o", "stat=", "-p", String(stopping.pid)], {
			encoding: "utf8",
		}).stdout.trim();
		if (state.startsWith("T")) return;
		if (state === "" || state.startsWith("Z"))
			throw new Error(`build ${stopping.pid} exited instead of stopping`);
		if (performance.now() > deadline)
			throw new Error(`build ${stopping.pid} did not stop within ${timeoutMs} ms`);
		await sleep(20);
	}
}

/** The pid of the one process whose command line names `argument`, such as its output path. */
export function processNaming(argument: string): number {
	const pids = spawnSync("ps", ["-ax", "-ww", "-o", "pid=,command="], {
		encoding: "utf8",
	})
		.stdout.split("\n")
		.filter((line) => line.includes(argument))
		.map((line) => Number(line.trim().split(" ", 1)[0]));
	if (pids.length !== 1)
		throw new Error(`expected one process naming ${argument}, found ${pids.length}`);
	return pids[0]!;
}

export async function exited(
	child: ChildProcess,
): Promise<{ code: number | null; signal: string | null }> {
	if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
	return { code: child.exitCode, signal: child.signalCode };
}
