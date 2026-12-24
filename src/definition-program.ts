import { spawn } from "node:child_process";
import { hash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { locatePack, withApplicationBuildErrors } from "./application-build.ts";
import type { RuntimePackLocator } from "./application-build.ts";
import { BuildConfigError } from "./build-config-error.ts";
import { resolveBuildConfig } from "./build-config-values.ts";
import { compilerStoreDirectory, maligatorBuildDirectory } from "./cache-root.ts";
import { CompilerUnavailableError } from "./compiler-unavailable.ts";
import type { DefinitionPath, DefinitionResult } from "./definition-program/deliver.ts";
import { executionTarget, resolveExecution } from "./platform/execution.ts";
import { nativeRustTarget } from "./toolchain.ts";

/** What compiling and running a definition program takes from the command that loads it. */
export interface DefinitionHost {
	/** The definition runs here, and its program is built under its build directory. */
	readonly projectRoot: string;
	readonly runtimePack: RuntimePackLocator;
	/** The environment the definition sees, which also selects the runtime pack variant. */
	readonly environment: NodeJS.ProcessEnv;
	/** Receives progress, such as a runtime pack being prepared, on stderr. */
	readonly report: (line: string) => void;
}

/** A definition module's default export and the files it was computed from. */
export interface LoadedDefinition {
	readonly value: unknown;
	/**
	 * Every file the value was compiled from, and each checked absence that would change
	 * what an import resolves to. A watch loads the definition again when one changes.
	 * Files the definition opens while it runs are not among them.
	 */
	readonly files: ReadonlyArray<string>;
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
		throw new CompilerUnavailableError(
			"a build config that runs code on this host",
			`it compiles programs for ${PACK_TARGETS.join(", ")}`,
		);
	return target;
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
): Promise<LoadedDefinition> {
	const target = await hostTarget();
	const defaults = resolveBuildConfig({});
	const pack = await locatePack(host, target, defaults.engine, {
		prepareFixtureVariant: true,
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
	const { build, BuildSession } = await import("./driver/build.ts");
	const session = new BuildSession();
	const outcome = await withApplicationBuildErrors(() =>
		build(
			{
				entry,
				output: path.join(directory, id),
				conditions: defaults.modules.conditions,
				primordials: defaults.engine.primordials,
				realms: defaults.engine.realms,
				engine: defaults.engine,
				execution: resolveExecution({ kind: "run", profile: false }, defaults, {
					compiled: true,
					optimization: "development",
					target: executionTarget(target),
				}),
				pack,
				target,
				store: compilerStoreDirectory(),
				schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
				persistence: "full",
			},
			undefined,
			session,
		),
	);
	const files = [
		...new Set(
			(session.stored?.head.observations ?? [])
				.map((observation) => observation.path)
				.filter(
					(observed) => observed !== entry && !observed.startsWith(PROGRAM_SOURCES),
				),
		),
	].sort();

	const scratch = mkdtempSync(path.join(tmpdir(), "mal-definition-"));
	try {
		const resultFile = path.join(scratch, "result.json");
		const exit = await new Promise<{
			code: number | null;
			signal: NodeJS.Signals | null;
		}>((resolve, reject) => {
			const child = spawn(outcome.product.path, [resultFile], {
				cwd: host.projectRoot,
				env: host.environment,
				stdio: ["ignore", 2, 2],
			});
			child.once("error", reject);
			child.once("exit", (code, signal) => resolve({ code, signal }));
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
			const place = placeIn(result.thrown.stack, new Set(files), host.projectRoot);
			throw new BuildConfigError(
				`${label}: ${result.thrown.message}${place === undefined ? "" : `\n    at ${place}`}`,
			);
		}
		// Work the definition left behind, such as a rejected promise, fails the load too.
		if (exit.code !== 0) throw new BuildConfigError(`${label}: stopped with ${status}`);
		let value = result.value;
		for (const at of result.undefinedAt) value = restoreUndefined(value, at);
		return { value, files };
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
