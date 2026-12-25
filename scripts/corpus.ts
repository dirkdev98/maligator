import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	globSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { EXPLAIN_LINKING, EXPLAIN_LINKING_PREFIX } from "../src/application-build.ts";
import { withArtifactFileLock } from "../src/artifact-store.ts";
import type { MaligatorBuildConfig } from "../src/public-api.d.ts";
import { sha256 } from "../src/store/store.ts";
import knownFailures from "../tests/corpus/known-failures.json" with { type: "json" };
import {
	PerformanceProcessInterruptedError,
	PerformanceProcessTimeoutError,
	runBoundedProcess,
} from "./performance-process.ts";
import { cleanTestEnvironment } from "./test-environment.ts";

interface ProgramOptions {
	readonly engine?: MaligatorBuildConfig["engine"];
	// What stderr has to contain; null reserves the case until Maligator has its own diagnostic.
	readonly expectedError?: string | null;
}

const NO_NODE_API =
	"a compiled program has no Node-API. Call native code through maligator:ffi instead.";
const evalProgram = { engine: { eval: true } } as const;
const programOptions: Readonly<Record<string, ProgramOptions>> = {
	ajv: evalProgram,
	"better-sqlite3": { expectedError: NO_NODE_API },
	bluebird: { engine: { eval: true, primordials: "mutable" } },
	ejs: evalProgram,
	eslint: evalProgram,
	fastify: evalProgram,
	handlebars: evalProgram,
	jsdom: evalProgram,
	koa: evalProgram,
	library: evalProgram,
	"lint-plugins": evalProgram,
	// Locale subsetting is unavailable until engine.intl.languages can add Dutch.
	luxon: { engine: { intl: { enabled: true } } },
	mysql2: evalProgram,
	"order-mail": evalProgram,
	protobufjs: evalProgram,
	"release-cli": evalProgram,
	sharp: { expectedError: NO_NODE_API },
	"thumbnail-queue": evalProgram,
	undici: { expectedError: null },
	warehouse: evalProgram,
};
const failures: Readonly<Record<string, string>> = knownFailures;

const root = path.resolve(import.meta.dirname, "..");
const corpus = path.join(root, "tests", "corpus");
// Each directory has its own packages and lockfile, and `programs` beside them.
const sets = [corpus, path.join(corpus, "larger")];

interface Program {
	readonly set: string;
	/** The entry file, from the set's `programs`. */
	readonly file: string;
}

const cache = path.join(root, ".cache", "corpus");

const usage = `Usage: npm run corpus -- [cli-path|checkout] [options]

The target defaults to this checkout. A path can name either the npm launcher or
the installed native CLI. A bare executable name such as maligator uses PATH.

  --only <name,name>  Run only the named programs
  --jobs <n>          Run n programs in parallel (default: half the available cores)
  --json-out <file>   Write the report to file (default: .cache/corpus/results.json)
  --explain-linking   Print the uses that select all installers when reported by the CLI
  --help              Show this help
`;

function programs(): Map<string, Program> {
	const found = new Map<string, Program>();
	for (const set of sets) {
		const directory = path.join(set, "programs");
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const name = entry.isDirectory()
				? entry.name
				: path.basename(entry.name, ".mjs").replace(/^_([^_]+)_/, "@$1/");
			const file = entry.isDirectory()
				? globSync(`${entry.name}/main.*`, { cwd: directory })[0]
				: entry.name;
			if (file === undefined) throw new Error(`${name} has no main file`);
			if (found.has(name)) throw new Error(`two corpus programs are named ${name}`);
			found.set(name, { set, file });
		}
	}
	return found;
}

function installedPackages(set: string): string {
	const digest = sha256(readFileSync(path.join(set, "package-lock.json")));
	const dependencies = path.join(cache, `deps-${digest}`);
	if (existsSync(dependencies)) return dependencies;

	return withArtifactFileLock(path.join(cache, `deps-${digest}.lock`), () => {
		if (existsSync(dependencies)) return dependencies;
		const staging = mkdtempSync(path.join(cache, "install-"));
		try {
			for (const file of ["package.json", "package-lock.json"])
				cpSync(path.join(set, file), path.join(staging, file));
			const install = spawnSync(
				"npm",
				["ci", "--ignore-scripts", "--no-audit", "--no-fund"],
				{
					cwd: staging,
					stdio: ["ignore", 2, 2],
					timeout: 5 * 60_000,
				},
			);
			if (install.error !== undefined) throw install.error;
			if (install.status !== 0)
				throw new Error(
					`corpus npm ci failed (${install.signal ?? install.status ?? "unknown"})`,
				);
			renameSync(staging, dependencies);
			return dependencies;
		} finally {
			rmSync(staging, { recursive: true, force: true });
		}
	});
}

interface Outcome {
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly problem?: string;
	readonly timedOut?: boolean;
}

interface Result {
	readonly verdict: "OK" | "NODE_FAILS" | "BUILD" | "RUN" | "OUTPUT" | "HANG";
	readonly eval: boolean;
	readonly node: Outcome;
	readonly native?: Outcome;
	readonly buildMs?: number;
	readonly bytes?: number;
	/** What makes the program link every component; none when it links what it uses. */
	readonly linkingUses?: ReadonlyArray<string>;
	readonly detail?: string;
}

async function invoke(
	command: string,
	args: ReadonlyArray<string>,
	cwd: string,
	environment: NodeJS.ProcessEnv,
	timeoutMs: number,
): Promise<Outcome> {
	let stdout = "";
	let stderr = "";
	try {
		return await runBoundedProcess(command, args, {
			cwd,
			environment,
			timeoutMs,
			onStdout: (chunk) => {
				stdout += chunk;
			},
			onStderr: (chunk) => {
				stderr += chunk;
			},
		});
	} catch (error) {
		if (error instanceof PerformanceProcessInterruptedError) throw error;
		return {
			exitCode: null,
			stdout,
			stderr,
			problem: error instanceof Error ? error.message : String(error),
			timedOut: error instanceof PerformanceProcessTimeoutError,
		};
	}
}

async function runProgram(
	name: string,
	file: string,
	cli: Readonly<[string, ...Array<string>]>,
	cwd: string,
): Promise<Result> {
	const { engine, expectedError } = programOptions[name] ?? {};
	const environment = cleanTestEnvironment({ NO_COLOR: "1" });
	const entry = path.join(cwd, "work", file);
	const config = `${entry}.build.mjs`;
	writeFileSync(config, `export default ${JSON.stringify({ engine })};\n`);
	const node = await invoke(process.execPath, [entry], cwd, environment, 30_000);
	const result = { eval: engine?.eval === true, node };
	if (node.exitCode !== 0 && expectedError === undefined)
		return {
			...result,
			verdict: "NODE_FAILS",
			detail: node.stderr.trim() || node.problem,
		};

	const start = performance.now();
	const build = await invoke(
		cli[0],
		[
			...cli.slice(1),
			"build",
			entry,
			"--config",
			config,
			"--name",
			`corpus-${name.replace("/", "_")}`,
			"--jobs",
			"1",
		],
		cwd,
		{ ...environment, [EXPLAIN_LINKING]: "1" },
		5 * 60_000,
	);
	const buildMs = Math.round(performance.now() - start);
	if (build.exitCode !== 0)
		return {
			...result,
			verdict: "BUILD",
			buildMs,
			detail: build.stderr.trim() || build.problem,
		};
	const binary = build.stdout.trim().split("\n").at(-1) ?? "";
	const bytes = statSync(binary).size;
	const linkingUses = build.stderr
		.split("\n")
		.filter((line) => line.startsWith(EXPLAIN_LINKING_PREFIX))
		.map((line) => line.slice(EXPLAIN_LINKING_PREFIX.length));
	const native = await invoke(binary, [], cwd, environment, 20_000);
	let verdict: Result["verdict"];
	if (expectedError !== undefined) {
		verdict =
			expectedError !== null &&
			native.exitCode === 1 &&
			native.stderr.includes(expectedError)
				? "OK"
				: "RUN";
	} else if (native.exitCode === 0) {
		verdict = native.stdout === node.stdout ? "OK" : "OUTPUT";
	} else {
		verdict = native.timedOut === true ? "HANG" : "RUN";
	}
	return {
		...result,
		verdict,
		buildMs,
		bytes,
		linkingUses,
		native,
		...(verdict === "OK" ? {} : { detail: native.stderr.trim() || native.problem }),
	};
}

async function main(): Promise<void> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			only: { type: "string" },
			jobs: { type: "string" },
			"json-out": { type: "string" },
			"explain-linking": { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help === true) {
		process.stdout.write(usage);
		return;
	}
	if (positionals.length > 1) throw new Error("expected at most one CLI or checkout");
	const jobs =
		values.jobs === undefined
			? Math.max(1, Math.floor(availableParallelism() / 2))
			: Number(values.jobs);
	if (!Number.isSafeInteger(jobs) || jobs < 1)
		throw new Error("--jobs requires a positive integer");

	const target = positionals[0] ?? root;
	const targetPath = path.resolve(target);
	let cli: [string, ...Array<string>];
	if (statSync(targetPath, { throwIfNoEntry: false })?.isDirectory() === true) {
		const index = path.join(targetPath, "src", "index.ts");
		cli = [process.execPath, index];
		if (!existsSync(index))
			throw new Error(`no Maligator checkout found at ${targetPath}`);
	} else {
		cli = [existsSync(targetPath) || target.includes(path.sep) ? targetPath : target];
	}
	const available = programs();
	for (const name of [...Object.keys(failures), ...Object.keys(programOptions)])
		if (!available.has(name))
			throw new Error(`unknown corpus program in manifest: ${name}`);
	const names =
		values.only === undefined
			? [...available.keys()]
			: [...new Set(values.only.split(","))];
	for (const name of names)
		if (!available.has(name)) throw new Error(`unknown corpus program: ${name}`);

	mkdirSync(cache, { recursive: true });
	const workspaces = new Map<string, string>();
	const results: Record<string, Result> = {};
	const totals = new Map<string, number>();
	let unexpected = 0;
	try {
		for (const set of new Set(names.map((name) => available.get(name)!.set))) {
			const workspace = mkdtempSync(path.join(installedPackages(set), "run-"));
			workspaces.set(set, workspace);
			cpSync(path.join(set, "programs"), path.join(workspace, "work"), {
				recursive: true,
			});
			cpSync(path.join(set, "package.json"), path.join(workspace, "package.json"));
			if (existsSync(path.join(set, "data")))
				cpSync(path.join(set, "data"), path.join(workspace, "data"), { recursive: true });
		}
		const queue = names.values();
		const workers = Array.from({ length: Math.min(jobs, names.length) }, async () => {
			for (const name of queue) {
				const { set, file } = available.get(name)!;
				const result = await runProgram(name, file, cli, workspaces.get(set)!);
				results[name] = result;
				totals.set(result.verdict, (totals.get(result.verdict) ?? 0) + 1);
				const known = Object.hasOwn(failures, name);
				const changed = known === (result.verdict === "OK");
				if (changed) unexpected++;
				const detail =
					result.detail ??
					(result.verdict === "OUTPUT"
						? `expected ${JSON.stringify(result.node.stdout)}, got ${JSON.stringify(result.native?.stdout)}`
						: "");
				const status = changed ? " (unexpected)" : known ? " (known)" : "";
				const reason =
					values["explain-linking"] && result.linkingUses?.length
						? ` | ${result.linkingUses.join("; ")}`
						: "";
				console.log(
					`${result.verdict.padEnd(10)} ${name}${status}${detail ? ` | ${detail.split("\n")[0]}` : ""}${reason}`,
				);
			}
		});
		const settled = await Promise.allSettled(workers);
		for (const worker of settled) if (worker.status === "rejected") throw worker.reason;
	} finally {
		for (const workspace of workspaces.values())
			rmSync(workspace, { force: true, recursive: true });
	}
	console.log(
		`${names.length} programs | ${[...totals]
			.sort()
			.map(([verdict, count]) => `${verdict} ${count}`)
			.join(", ")} | unexpected ${unexpected}`,
	);
	const eligible = Object.values(results).filter(
		(result) => !result.eval && result.bytes !== undefined,
	);
	console.log(
		`All installers linked: ${eligible.filter((result) => result.linkingUses?.length).length} of ${eligible.length} builds without eval`,
	);
	const report = path.resolve(values["json-out"] ?? path.join(cache, "results.json"));
	mkdirSync(path.dirname(report), { recursive: true });
	writeFileSync(
		report,
		`${JSON.stringify(Object.fromEntries(names.map((name) => [name, results[name]])), null, "\t")}\n`,
	);
	console.log(report);
	process.exitCode = unexpected === 0 ? 0 : 1;
}

await main().catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
