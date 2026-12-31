import { spawn } from "node:child_process";
import { hash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { locatePack, withApplicationBuildErrors } from "./application-build.ts";
import type { RuntimePackLocator } from "./application-build.ts";
import { BuildConfigError } from "./build-config-error.ts";
import { resolveBuildConfig } from "./build-config-values.ts";
import {
	createCacheArtifactScope,
	releaseCacheArtifactScope,
	withCacheArtifactScope,
} from "./cache-management.ts";
import {
	compilerStoreDirectory,
	maligatorBuildDirectory,
	maligatorCacheDirectory,
} from "./cache-root.ts";
import type { CompileOptions } from "./cli.ts";
import type { DefinitionPath, DefinitionResult } from "./definition-program/deliver.ts";
import type { BuildSession } from "./driver/build.ts";
import { executionTarget, resolveExecution } from "./platform/execution.ts";
import {
	atProcessEnd,
	removeAtProcessEnd,
	removeBeforeProcessEnd,
} from "./process-scratch.ts";
import { preparedFixturePacks } from "./test-harness-defaults.ts";
import { nativeRustTarget } from "./toolchain.ts";

/** A path a definition was computed from, with its file's digest, or null for nothing there. */
export interface ObservedFile {
	readonly path: string;
	readonly digest: string | null;
}

/** What compiling and running a definition program takes from the command that loads it. */
export interface DefinitionHost {
	/** The definition runs here, and its program is built under its build directory. */
	readonly projectRoot: string;
	readonly runtimePack: RuntimePackLocator;
	/** The environment the definition sees, which also selects the runtime pack variant. */
	readonly environment: NodeJS.ProcessEnv;
	/** Receives progress, such as a runtime pack being prepared, on stderr. */
	readonly report: (line: string) => void;
	/** How the command compiles, which includes a definition's program. */
	readonly compile?: CompileOptions;
	/**
	 * Receives every file a definition is computed from, and each checked absence that
	 * would change what an import resolves to, also when loading it fails. Files that the
	 * definition opens while it runs are not among them.
	 */
	readonly observe?: (files: ReadonlyArray<ObservedFile>) => void;
	/** Ends a definition's program early. */
	readonly signal?: AbortSignal;
}

/** The sources every definition program compiles besides the project's own. */
const PROGRAM_SOURCES = fileURLToPath(new URL("./definition-program/", import.meta.url));
const DELIVER = path.join(PROGRAM_SOURCES, "deliver.ts");

function importSpecifier(from: string, file: string): string {
	const relative = path.relative(from, file).split(path.sep).join("/");
	return relative.startsWith("../") ? relative : `./${relative}`;
}

/**
 * The entry of the program for `file`. The definition loads through a dynamic import so
 * that `deliver` can report a throw while it evaluates, with the place it came from.
 */
function entrySource(directory: string, file: string): string {
	return (
		`import { deliver } from ${JSON.stringify(importSpecifier(directory, DELIVER))};\n` +
		`await deliver(() => import(${JSON.stringify(importSpecifier(directory, file))}));\n`
	);
}

function formatPath(at: DefinitionPath): string {
	if (at.length === 0) return "the default export";
	let text = "";
	for (const key of at)
		text += typeof key === "number" ? `[${key}]` : text === "" ? key : `.${key}`;
	return `'${text}'`;
}

function restoreUndefined(value: unknown, at: DefinitionPath): unknown {
	if (at.length === 0) return undefined;
	let parent = value as Record<string | number, unknown>;
	for (const key of at.slice(0, -1))
		parent = parent[key] as Record<string | number, unknown>;
	parent[at.at(-1)!] = undefined;
	return value;
}

/** The first frame of `stack` in one of `files`, as `file:line:column` from `root`. */
function placeIn(
	stack: string | undefined,
	files: ReadonlySet<string>,
	root: string,
): string | undefined {
	for (const match of stack?.matchAll(/(file:\/\/[^\s()]+):(\d+):(\d+)/gu) ?? []) {
		let file: string;
		try {
			file = fileURLToPath(match[1]!);
		} catch {
			continue;
		}
		if (files.has(file)) return `${path.relative(root, file)}:${match[2]}:${match[3]}`;
	}
	return undefined;
}

async function hostTarget() {
	const { PACK_TARGETS } = await import("./driver/pack.ts");
	const host = nativeRustTarget(process.platform, process.arch);
	const target = PACK_TARGETS.find((candidate) => candidate === host);
	if (target === undefined)
		throw new BuildConfigError(
			`a config that runs code needs one of ${PACK_TARGETS.join(", ")} as its host, not ${process.platform} ${process.arch}; write the config as one literal object`,
		);
	return target;
}

/** What decided which modules the program of `session` has, and what they hold. */
function programInputs(session: BuildSession): Array<ObservedFile> {
	// A program that does not compile has no head, only what its session found so far.
	const head = session.stored?.head;
	const read =
		head?.observations ??
		[...session.inputs].map(([file, { digest }]) => ({ path: file, digest }));
	const digests = new Map(read.map((observed) => [observed.path, observed.digest]));
	// An install can fill a path that led nowhere, or point a link at another version.
	const followed = (head?.resolutions ?? [...session.resolutions.values()]).flatMap(
		({ path: file, links, real }): Array<ObservedFile> => {
			if (real === null) return [{ path: file, digest: null }];
			const digest = links.length > 0 ? digests.get(real) : undefined;
			return digest === undefined ? [] : [{ path: file, digest }];
		},
	);
	return [...read, ...followed];
}

/**
 * Compiles the definition module `file` as the entry of a program for the host and
 * runs it once, returning its default export. The program's settings are fixed, so a
 * definition can't change how it is compiled itself. Its records persist like any
 * build's, so an unchanged definition and its imports compile nothing again; its value
 * may read the environment, so the program runs on every load. What it prints goes to
 * standard error, which keeps the command's standard output for the application.
 */
export async function runDefinitionProgram(
	file: string,
	label: string,
	host: DefinitionHost,
): Promise<unknown> {
	host.signal?.throwIfAborted();
	const target = await hostTarget();
	const defaults = resolveBuildConfig({});
	const pack = await locatePack(host, target, defaults.engine, {
		prepareFixtureVariant: true,
		// By variant, as fixtures take them: the identity of a pack covers the host's tools,
		// so a runner with another image than the one that prepared the packs would build one.
		preparedFixturePacks: preparedFixturePacks(host.environment),
		fixturePacksMayMiss: true,
	});
	const directory = path.join(maligatorBuildDirectory(host.projectRoot), "definitions");
	const source = entrySource(directory, file);
	const id = hash("sha256", source, "hex").slice(0, 16);
	const entry = path.join(directory, `${id}.mjs`);
	if (!existsSync(entry)) {
		mkdirSync(directory, { recursive: true });
		const temporary = `${entry}.${process.pid}.tmp`;
		writeFileSync(temporary, source);
		renameSync(temporary, entry);
	}
	const [{ build, BuildSession }, { automaticPolicy }, { embeddedLibrarySource }] =
		await Promise.all([
			import("./driver/build.ts"),
			import("./driver/pool.ts"),
			import("#driver/embedded"),
		]);
	const cache = maligatorCacheDirectory();
	const scope = createCacheArtifactScope(cache);
	const session = new BuildSession();
	const compile = () =>
		build(
			{
				entry,
				projectRoot: host.projectRoot,
				output: { cache, program: "definition" },
				conditions: defaults.modules.conditions,
				primordials: defaults.engine.primordials,
				realms: defaults.engine.realms,
				engine: defaults.engine,
				execution: resolveExecution({ kind: "run" }, defaults, {
					compiled: true,
					optimization: "development",
					target: executionTarget(target),
				}),
				pack,
				target,
				store: compilerStoreDirectory(),
				schedule: automaticPolicy(host.compile?.jobs),
				persistence: host.compile?.noCache ? "off" : "full",
			},
			undefined,
			session,
		);
	const scratch = mkdtempSync(path.join(tmpdir(), "mal-definition-"));
	removeAtProcessEnd(scratch);
	try {
		let files: Array<ObservedFile> = [];
		let program: string;
		try {
			const outcome = await withApplicationBuildErrors(() =>
				withCacheArtifactScope(scope, compile),
			);
			program = outcome.product.path;
		} finally {
			// Only the project's: what the compiler adds is not the user's to change, and an
			// installed one has no such files.
			files = programInputs(session).filter(
				(observed) =>
					observed.path !== entry &&
					!observed.path.startsWith(PROGRAM_SOURCES) &&
					embeddedLibrarySource(observed.path) === undefined,
			);
			host.observe?.(files);
			await session.close();
		}
		const resultFile = path.join(scratch, "result.json");
		const exit = await new Promise<{
			code: number | null;
			signal: NodeJS.Signals | null;
		}>((resolve, reject) => {
			host.signal?.throwIfAborted();
			const child = spawn(program, [resultFile], {
				cwd: host.projectRoot,
				env: host.environment,
				stdio: ["ignore", 2, 2],
			});
			const stop = () => child.kill();
			const ended = atProcessEnd(stop);
			host.signal?.addEventListener("abort", stop, { once: true });
			child.once("error", reject);
			child.once("exit", (code, signal) => resolve({ code, signal }));
			child.once("close", () => {
				ended();
				host.signal?.removeEventListener("abort", stop);
			});
			if (host.signal?.aborted) stop();
		});
		let text: string | undefined;
		try {
			text = readFileSync(resultFile, "utf8");
		} catch {
			text = undefined;
		}
		const status = exit.signal ?? `exit code ${exit.code}`;
		if (text === undefined)
			throw new BuildConfigError(
				`${label}: stopped with ${status} before it produced a value`,
			);
		const result = JSON.parse(text) as DefinitionResult;
		if ("missingDefault" in result)
			throw new BuildConfigError(`${label}: missing default export`);
		if ("rejected" in result)
			throw new BuildConfigError(
				`${label}: ${formatPath(result.rejected.at)} is ${result.rejected.kind}, which a definition can't hold; use JSON data`,
			);
		if ("thrown" in result) {
			const place = placeIn(
				result.thrown.stack,
				new Set(files.map((file) => file.path)),
				host.projectRoot,
			);
			throw new BuildConfigError(
				`${label}: ${result.thrown.message}${place === undefined ? "" : `\n    at ${place}`}`,
			);
		}
		// Work the definition left behind, such as a rejected promise, fails the load too.
		if (exit.code !== 0) throw new BuildConfigError(`${label}: stopped with ${status}`);
		let value = result.value;
		for (const at of result.undefinedAt) value = restoreUndefined(value, at);
		return value;
	} finally {
		releaseCacheArtifactScope(scope);
		removeBeforeProcessEnd(scratch);
	}
}
