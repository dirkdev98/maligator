import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { writeGraph } from "../../bench/poc/scaling/graph.ts";
import type { GeneratedGraph, GraphOptions } from "../../bench/poc/scaling/graph.ts";
import {
	cli,
	cliBuild,
	matchesOracle,
	oracle,
	resolvePack,
} from "../../bench/poc/scaling/harness.ts";
import type { CliBuild } from "../../bench/poc/scaling/harness.ts";
import { decodeRecord, sha256 } from "../../src/store/store.ts";

export const canLink = process.platform === "darwin" && process.arch === "arm64";

/** Preparing the pack compiles the runtime once per checkout; builds only link against it. */
export function preparedPack(): string {
	return resolvePack(undefined);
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
): CliBuild {
	return cliBuild({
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

/** Stdout of the product and of Node for the same arguments. */
export function outputs(
	target: Project,
	args: ReadonlyArray<string> = [],
): { product: string; node: string } {
	return {
		product: spawnSync(target.output, args, { encoding: "utf8" }).stdout,
		node: spawnSync(process.execPath, [target.graph.entry, ...args], { encoding: "utf8" })
			.stdout,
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

export function matchesNode(target: Project): boolean {
	return matchesOracle(target.output, oracle(target.graph.entry, [["7"], ["-3"]])).ok;
}

export function executableDigest(target: Project): string | undefined {
	return existsSync(target.output) ? sha256(readFileSync(target.output)) : undefined;
}

/** What a build handed to `ld`: the order file and the archives, in command-line order. */
export interface LinkCommand {
	readonly orderFile: string;
	readonly archives: ReadonlyArray<string>;
}

export function linkCommand(result: CliBuild, store: string): LinkCommand | undefined {
	const launches = (
		result.trace as { launches?: ReadonlyArray<{ purpose: string; argv: Array<string> }> }
	).launches;
	const argv = launches?.find((launch) => launch.purpose === "link")?.argv;
	if (!argv) return undefined;
	const segments = path.join(path.resolve(store), "segments") + path.sep;
	return {
		orderFile: argv[argv.indexOf("-order_file") + 1]!,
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
): { child: ChildProcess; traceFile: string } {
	const traceFile = path.join(
		target.root,
		`trace-${Math.random().toString(36).slice(2)}.json`,
	);
	const child = spawn(
		process.execPath,
		[
			cli,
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
