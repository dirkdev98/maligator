import { spawnSync } from "node:child_process";
import {
	cpSync,
	existsSync,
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
import { resolveBuildConfig } from "../src/build-config-values.ts";
import {
	GLOBAL_OBJECT_USE,
	INSTALLERS,
	selectInstallers,
} from "../src/driver/image/installers.ts";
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
	// null reserves a runtime error case until Maligator has its own diagnostic.
	readonly expectedError?: string | null;
}

const evalProgram = { engine: { eval: true } } as const;
const programOptions: Readonly<Record<string, ProgramOptions>> = {
	ajv: evalProgram,
	"better-sqlite3": { expectedError: null },
	bluebird: { engine: { eval: true, primordials: "mutable" } },
	ejs: evalProgram,
	eslint: evalProgram,
	fastify: evalProgram,
	handlebars: evalProgram,
	jsdom: evalProgram,
	koa: evalProgram,
	// Locale subsetting is unavailable until engine.intl.languages can add Dutch.
	luxon: { engine: { intl: { enabled: true } } },
	mysql2: evalProgram,
	protobufjs: evalProgram,
	sharp: { expectedError: null },
	undici: { expectedError: null },
};
const failures: Readonly<Record<string, string>> = knownFailures;

const root = path.resolve(import.meta.dirname, "..");
const corpus = path.join(root, "tests", "corpus");
const cache = path.join(root, ".cache", "corpus");

const usage = `Usage: npm run corpus -- [cli-path|checkout] [options]

The target defaults to this checkout. A path can name either the npm launcher or
the installed native CLI. A bare executable name such as maligator uses PATH.

  --only <name,name>  Run only the named programs (use npm package names)
  --jobs <n>          Run n programs in parallel (default: half the available cores)
  --json-out <file>   Write the report to file (default: .cache/corpus/results.json)
  --explain-linking   Print the uses that select all installers when reported by the CLI
  --help              Show this help
`;

function corpusDependencies(): string {
	const digest = sha256(readFileSync(path.join(corpus, "package-lock.json")));
	const dependencies = path.join(cache, `deps-${digest}`);
	if (existsSync(dependencies)) return dependencies;

	return withArtifactFileLock(path.join(cache, `deps-${digest}.lock`), () => {
		if (existsSync(dependencies)) return dependencies;
		const staging = mkdtempSync(path.join(cache, "install-"));
		try {
			for (const file of ["package.json", "package-lock.json"])
				cpSync(path.join(corpus, file), path.join(staging, file));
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
	readonly linksEverything?: boolean;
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

async function linksEverything(
	binary: string,
	engine: ProgramOptions["engine"],
	cwd: string,
	environment: NodeJS.ProcessEnv,
): Promise<boolean> {
	const symbols = await runBoundedProcess("nm", ["-P", "-g", binary], {
		cwd,
		environment,
		timeoutMs: 20_000,
	});
	if (symbols.exitCode !== 0) throw new Error(symbols.stderr.trim());
	const installers = new Set(
		Array.from(
			symbols.stdout.matchAll(/^_?mal_poc_installer_(\w+) \w/gm),
			([, name]) => name,
		),
	);
	if (!installers.has("count")) throw new Error(`no installer table found in ${binary}`);
	const all = selectInstallers(
		[{ id: "global object", globals: GLOBAL_OBJECT_USE, languageMembers: [] }],
		INSTALLERS.map(({ name }) => name),
		"corpus",
		resolveBuildConfig({ engine }).engine,
	);
	return all.every((installer) => installers.has(installer));
}

async function runProgram(
	name: string,
	file: string,
	cli: Readonly<[string, ...Array<string>]>,
	cwd: string,
	explain: boolean,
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
			`corpus-${path.basename(file, ".mjs")}`,
			"--jobs",
			"1",
		],
		cwd,
		{ ...environment, [EXPLAIN_LINKING]: explain ? "1" : undefined },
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
	const everything = await linksEverything(binary, engine, cwd, environment);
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
			native.stderr.split("\n").includes(expectedError)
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
		linksEverything: everything,
		native,
		...(linkingUses.length === 0 ? {} : { linkingUses }),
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
	const programsDir = path.join(corpus, "programs");
	const files = new Map(
		readdirSync(programsDir).map((file) => [
			path.basename(file, ".mjs").replace(/^_([^_]+)_/, "@$1/"),
			file,
		]),
	);
	for (const name of [...Object.keys(failures), ...Object.keys(programOptions)])
		if (!files.has(name)) throw new Error(`unknown corpus program in manifest: ${name}`);
	const names =
		values.only === undefined ? [...files.keys()] : [...new Set(values.only.split(","))];
	for (const name of names)
		if (!files.has(name)) throw new Error(`unknown corpus program: ${name}`);

	mkdirSync(cache, { recursive: true });
	const cwd = mkdtempSync(path.join(corpusDependencies(), "run-"));
	const results: Record<string, Result> = {};
	const totals = new Map<string, number>();
	let unexpected = 0;
	try {
		cpSync(programsDir, path.join(cwd, "work"), { recursive: true });
		cpSync(path.join(corpus, "data"), path.join(cwd, "data"), { recursive: true });
		cpSync(path.join(corpus, "package.json"), path.join(cwd, "package.json"));
		const queue = names.values();
		const workers = Array.from({ length: Math.min(jobs, names.length) }, async () => {
			for (const name of queue) {
				const result = await runProgram(
					name,
					files.get(name)!,
					cli,
					cwd,
					values["explain-linking"] === true,
				);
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
				const reason = result.linkingUses?.length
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
		rmSync(cwd, { force: true, recursive: true });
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
		`All installers linked: ${eligible.filter((result) => result.linksEverything).length} of ${eligible.length} builds without eval`,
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
