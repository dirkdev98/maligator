/**
 * Exercises an installed CLI the way a user's machine runs it: a native executable with
 * the runtime packs beside it, no checkout, no `MALIGATOR_*` overrides, and no Node.js or
 * compiler on PATH, or the npm launcher in front of it with only Node.js there. `tests/poc/installed-cli.test.ts` covers what such a CLI builds; this
 * covers its other commands, its resident sessions, large inputs, and what it leaves behind.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { writeGraph } from "../bench/poc/scaling/graph.ts";
import { CommandProgress } from "../src/command-progress.ts";
import { cliPackageName } from "../src/runtime-package.ts";
import { MALIGATOR_VERSION } from "../src/version.ts";
import { largeDevelopmentSource } from "../tests/fixtures/selfhost-large-development/source.ts";
import { installCli } from "../tests/helpers/cli-installation.ts";
import { runtimeCompilerSymbols } from "../tests/helpers/native-symbols.ts";
import { hostTarget } from "../tests/poc/support.ts";
import { startDevelopmentDriver } from "./development-driver.ts";

/**
 * How a command is told to end. A terminal sends Ctrl-C to the whole process group, while
 * `kill` and process managers signal the command alone.
 */
const ENDS = [
	{ signal: "SIGINT", alone: false },
	{ signal: "SIGINT", alone: true },
	{ signal: "SIGTERM", alone: true },
] as const;
const COMMAND_TIMEOUT_MS = 180_000;
const LARGE_TIMEOUT_MS = 300_000;

const { values } = parseArgs({
	options: {
		/** An installed CLI to check, instead of one built from this checkout. */
		cli: { type: "string" },
		/** The Node.js that starts `--cli`, which is then the launcher of the npm package. */
		node: { type: "string" },
		/** Runs only the checks whose name contains one of these. */
		only: { type: "string", multiple: true, default: [""] },
	},
});
const repositoryRoot = path.resolve(import.meta.dirname, "..");
// The space catches a path that some command passes on unquoted.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mal selfhost-")));
const reports = path.join(repositoryRoot, ".cache", "selfhost-cli", String(process.pid));
const noTools = path.join(root, "no tools");
for (const directory of ["tmp", "no tools", "home"])
	mkdirSync(path.join(root, directory));
mkdirSync(reports, { recursive: true });

const environment: NodeJS.ProcessEnv = {
	...Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !/^(?:MALIGATOR_|CC$|CXX$)/.test(name),
		),
	),
	PATH: noTools,
	TMPDIR: path.join(root, "tmp"),
	HOME: path.join(root, "home"),
	XDG_CACHE_HOME: path.join(root, "home/cache"),
};

const progress = new CommandProgress("selfhost-cli");
let cli = "";
/** Whether the launcher stays the parent of the CLI, as on a Node.js without `execve`. */
let supervised = false;
let commands = 0;

function project(name: string, files: Readonly<Record<string, string>>): string {
	const directory = path.join(root, name);
	for (const [file, text] of Object.entries({
		"package.json": '{ "type": "module" }\n',
		...files,
	})) {
		const target = path.join(directory, file);
		mkdirSync(path.dirname(target), { recursive: true });
		writeFileSync(target, text);
	}
	return directory;
}

/** Runs a command to its end, with a deadline, and requires `status` of it. */
function maligator(
	cwd: string,
	args: ReadonlyArray<string>,
	status = 0,
	timeout = COMMAND_TIMEOUT_MS,
) {
	const startedAt = performance.now();
	const result = spawnSync(cli, args, {
		cwd,
		env: environment,
		encoding: "utf8",
		timeout,
		killSignal: "SIGKILL",
	});
	writeFileSync(
		path.join(reports, `command-${++commands}.json`),
		`${JSON.stringify({ args, durationMs: performance.now() - startedAt, status: result.status, signal: result.signal, error: result.error?.message, stdout: result.stdout, stderr: result.stderr }, null, 2)}\n`,
	);
	assert.equal(
		result.status,
		status,
		`maligator ${args.join(" ")} ended with ${result.error?.message ?? result.signal ?? result.status}\n${result.stdout}\n${result.stderr}`,
	);
	return result;
}

/** Starts a resident command, and stops it without force once `use` is done with it. */
async function resident(
	cwd: string,
	args: ReadonlyArray<string>,
	use: (session: ReturnType<typeof startDevelopmentDriver>) => Promise<void>,
	end: Parameters<ReturnType<typeof startDevelopmentDriver>["stop"]>[0] = {},
): Promise<void> {
	const session = startDevelopmentDriver(cli, args, {
		cwd,
		env: environment,
		requestTimeoutMs: 1000,
		shutdownGraceMs: 10_000,
		shutdownTimeoutMs: 15_000,
	});
	try {
		await use(session);
	} finally {
		const { code, forced, stdout, stderr } = await session.stop(end);
		writeFileSync(path.join(reports, `${args[0]}-${++commands}.log`), stdout + stderr);
		assert.deepEqual({ code, forced }, { code: 0, forced: false }, stdout + stderr);
	}
}

async function until(
	description: string,
	read: () => string,
	reached: (output: string) => boolean,
): Promise<void> {
	const deadline = performance.now() + COMMAND_TIMEOUT_MS;
	while (!reached(read())) {
		if (performance.now() > deadline)
			throw new Error(`timed out waiting for ${description}:\n${read()}`);
		await sleep(25);
	}
}

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

async function checkExecutable(): Promise<void> {
	for (const tool of [...(values.node === undefined ? ["node"] : []), "cc", "clang"])
		assert.equal(
			(
				spawnSync(tool, ["--version"], { env: environment })
					.error as NodeJS.ErrnoException
			)?.code,
			"ENOENT",
			`${tool} resolves on the isolated PATH`,
		);
	// The CLI compiles ahead of time and evaluates no source, so its own link carries no
	// runtime compiler.
	const executable =
		values.node === undefined
			? cli
			: createRequire(realpathSync(cli)).resolve(
					`${cliPackageName(hostTarget!)}/bin/maligator`,
				);
	assert.deepEqual(await runtimeCompilerSymbols(executable), []);
	assert.equal(maligator(root, ["--version"]).stdout.trim(), MALIGATOR_VERSION);
}

function checkStarterProject(): void {
	const directory = path.join(root, "starter app");
	mkdirSync(directory);
	const created = maligator(directory, ["init"]).stdout;
	assert.match(created, /^Created maligator\.build\.ts$/m);
	assert.match(created, /^ {2}maligator run src\/index\.ts$/m);
	assert.equal(maligator(directory, ["run"]).stdout, "Hello, Maligator\n");
	assert.match(maligator(directory, ["test"]).stdout, /^1 passed, 0 failed in /m);
	writeFileSync(
		path.join(directory, "src/index.ts"),
		`const words: Array<string> = process.argv.slice(2);
console.log(JSON.stringify(words));
process.exitCode = words.length;
`,
	);
	const words = ["alpha", "two words", "--flag"];
	const run = maligator(directory, ["run", "--", ...words], words.length);
	assert.deepEqual(JSON.parse(run.stdout), words);
}

/**
 * A config that imports a file and reads the environment runs as a program of its own,
 * without eval in the CLI or the helper package in `node_modules`, printing to stderr.
 */
function checkComputedConfig(): void {
	const directory = project("computed config", {
		"maligator.build.ts": `import { defineBuild } from "@maligator/cli";
import { entry } from "./config/entry.ts";
console.log("config read " + process.env.APP_GREETING);
export default defineBuild({ entry, outputName: "greeter" });
`,
		"config/entry.ts": 'export const entry: string = ["main", "mts"].join(".");\n',
		"main.mts": 'console.log("greeting");\n',
	});
	const run = spawnSync(cli, ["run"], {
		cwd: directory,
		env: { ...environment, APP_GREETING: "hello" },
		encoding: "utf8",
		timeout: COMMAND_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	assert.equal(run.status, 0, run.stderr);
	assert.equal(run.stdout, "greeting\n");
	assert.match(run.stderr, /^config read hello$/m);
}

/** Starts `maligator run`, and gives `use` its process and what it wrote so far. */
async function running(
	directory: string,
	args: ReadonlyArray<string>,
	use: (command: {
		readonly child: ChildProcess;
		readonly output: () => string;
		readonly closed: Promise<Array<unknown>>;
	}) => Promise<void>,
	detached = false,
): Promise<void> {
	const child = spawn(cli, ["run", ...args], {
		cwd: directory,
		env: { ...environment, APP_GREETING: "hello" },
		stdio: ["pipe", "pipe", "pipe"],
		detached,
	});
	let output = "";
	for (const stream of [child.stdout, child.stderr])
		stream.setEncoding("utf8").on("data", (chunk: string) => {
			output += chunk;
		});
	const closed = once(child, "close");
	try {
		await use({ child, output: () => output, closed });
	} finally {
		child.kill("SIGKILL");
		await closed;
	}
}

interface ObservedProcess {
	readonly pid: number;
	readonly parent: number;
	readonly args: ReadonlyArray<string>;
	readonly cwd: string;
	readonly environment: Readonly<Record<string, string>>;
	readonly descriptors: number;
	readonly children: ReadonlyArray<string>;
}

/** The application takes the command's place: nothing stands between it and the caller. */
async function checkRunProcess(): Promise<void> {
	const directory = project("process", {
		"main.mts": `import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
const descriptors = readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd");
console.log(JSON.stringify({
	pid: process.pid,
	parent: process.ppid,
	args: process.argv.slice(2),
	cwd: process.cwd(),
	environment: process.env,
	descriptors: descriptors.length,
	children: spawnSync("/bin/ps", ["-axo", "ppid=,command="], { encoding: "utf8" })
		.stdout.split("\\n")
		.filter((line) => Number.parseInt(line) === process.pid && !line.includes("/bin/ps")),
}));
process.stdin.on("data", (text) => {
	if (String(text) === "exit") process.exit(7);
	process.kill(process.pid, "SIGKILL");
});
`,
	});
	const words = ["alpha", "two words", "", "--flag"];
	for (const [request, status] of [
		["exit", [7, null]],
		["fatal", [null, "SIGKILL"]],
	] as const) {
		await running(
			directory,
			["main.mts", "--", ...words],
			async ({ child, output, closed }) => {
				await until("the application", output, (text) => text.includes("}\n"));
				const seen = JSON.parse(/^\{.*\}$/m.exec(output())![0]) as ObservedProcess;
				assert.equal(supervised ? seen.parent : seen.pid, child.pid);
				if (!supervised) assert.equal(seen.parent, process.pid);
				assert.deepEqual(seen.args, words);
				assert.equal(seen.cwd, directory);
				assert.deepEqual(seen.children, []);
				// An application of its own, started here, shows what the system and Node add.
				const direct = spawnSync(
					maligator(directory, ["build", "main.mts"]).stdout.trim(),
					[],
					{
						cwd: directory,
						env: { ...environment, APP_GREETING: "hello" },
						encoding: "utf8",
						input: "exit",
					},
				);
				const expected = JSON.parse(direct.stdout) as ObservedProcess;
				// Named instead of compared whole, so that a failure prints no value.
				const names = new Set([
					...Object.keys(seen.environment),
					...Object.keys(expected.environment),
				]);
				assert.deepEqual(
					[...names].filter(
						(name) => seen.environment[name] !== expected.environment[name],
					),
					[],
				);
				assert.equal(seen.descriptors, expected.descriptors);
				child.stdin!.write(request);
				assert.deepEqual(await closed, status);
			},
		);
	}
}

/**
 * Ctrl-C and a signal to the command alone, while it builds and while it runs. The program
 * gets either once.
 */
async function checkInterruptedRun(): Promise<void> {
	const { entry } = writeGraph(path.join(root, "interrupted"), {
		leaves: 4096,
		modules: 512,
		terms: 8,
		variant: "wide",
	});
	const graph = path.dirname(entry);
	const directory = project("server", {
		"main.mts": `import { createServer } from "node:http";
createServer().listen(0, "127.0.0.1", () => console.log("SERVING " + process.pid));
`,
		"counting.mts": `let signals = 0;
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, () => {
		if (++signals === 1) setTimeout(() => {
			console.log(signal + " " + signals);
			process.exit();
		}, 500);
	});
console.log("COUNTING");
setInterval(() => {}, 1000);
`,
	});
	for (const { signal, alone } of ENDS) {
		const send = (child: ChildProcess) =>
			process.kill(alone ? child.pid! : -child.pid!, signal);
		await running(
			directory,
			["counting.mts"],
			async ({ child, output, closed }) => {
				await until("the program", output, (text) => text.includes("COUNTING"));
				send(child);
				assert.deepEqual(await closed, [0, null]);
				assert.match(output(), new RegExp(`^${signal} 1$`, "m"));
			},
			true,
		);
		await running(
			directory,
			["main.mts"],
			async ({ child, output, closed }) => {
				await until("the application", output, (text) => text.includes("SERVING"));
				send(child);
				assert.deepEqual(await closed, [null, signal]);
			},
			true,
		);
		await running(
			graph,
			[path.basename(entry), "--no-cache"],
			async ({ child, output, closed }) => {
				await sleep(250);
				assert.equal(child.exitCode, null, output());
				send(child);
				assert.deepEqual(await closed, [null, signal]);
				assert.equal(output(), "");
			},
			true,
		);
	}
}

/** What does not compile starts nothing, also with an earlier program in the cache. */
function checkFailedRun(): void {
	const directory = project("failed run", { "main.mts": 'console.log("first");\n' });
	assert.equal(maligator(directory, ["run", "main.mts"]).stdout, "first\n");
	writeFileSync(path.join(directory, "main.mts"), 'console.log("second" + );\n');
	const failed = maligator(directory, ["run", "main.mts"], 1);
	assert.equal(failed.stdout, "");
	assert.match(failed.stderr, /^main\.mts:1:24: syntax error/m);
}

/**
 * Two runs of one entry with an edit and a prune between them, each also starting its own
 * program again once the other has replaced it, and a run of another entry beside them.
 */
async function checkConcurrentRuns(): Promise<void> {
	const source = (revision: number) => `import { fork } from "node:child_process";
const revision = ${revision};
if (process.send) process.send(revision, () => process.disconnect());
else {
	console.log("REVISION " + revision);
	process.stdin.once("data", () =>
		fork(process.execPath).once("message", (forked) => {
			console.log("FORKED " + forked);
			process.stdin.destroy();
		}),
	);
}
`;
	const directory = project("concurrent", {
		"main.mts": source(1),
		"other.mts": source(9),
	});
	const reaches = async (output: () => string, line: string) =>
		await until(line, output, (text) => text.includes(`${line}\n`));
	const forks = async (
		command: Parameters<Parameters<typeof running>[2]>[0],
		revision: number,
	) => {
		command.child.stdin!.write("fork");
		await reaches(command.output, `FORKED ${revision}`);
		assert.deepEqual(await command.closed, [0, null], command.output());
	};
	await Promise.all([
		running(directory, ["main.mts"], async (first) => {
			await running(directory, ["main.mts"], async (same) => {
				await reaches(first.output, "REVISION 1");
				await reaches(same.output, "REVISION 1");
				await forks(same, 1);
			});
			writeFileSync(path.join(directory, "main.mts"), source(2));
			await running(directory, ["main.mts"], async (second) => {
				await reaches(second.output, "REVISION 2");
				maligator(directory, [
					"cache",
					"prune",
					"--max-gb",
					"1e-6",
					"--min-age-days",
					"1e-9",
				]);
				await forks(first, 1);
				await forks(second, 2);
			});
		}),
		running(directory, ["other.mts"], async (other) => {
			await reaches(other.output, "REVISION 9");
			await forks(other, 9);
		}),
	]);
}

/** A dependency tree of CommonJS packages from `node_modules`, with embedded assets. */
function checkExpress(): void {
	const fixture = "tests/fixtures/express-5";
	const directory = project("express", {
		"maligator.build.mts": `export default { entry: "${fixture}/assets-smoke.cjs", outputName: "express-app" };\n`,
	});
	cpSync(path.join(repositoryRoot, fixture), path.join(directory, fixture), {
		recursive: true,
	});
	symlinkSync(
		path.join(repositoryRoot, "node_modules"),
		path.join(directory, "node_modules"),
	);
	const config = ["--config", "maligator.build.mts"];
	const tested = maligator(directory, [
		"test",
		`${fixture}/assets-app.test.mjs`,
		...config,
	]);
	assert.match(tested.stdout, /^2 passed, 0 failed in /m);
	const executable = maligator(directory, ["build", ...config]).stdout.trim();
	rmSync(path.join(directory, fixture), { recursive: true });
	const ran = spawnSync(executable, [], {
		cwd: root,
		env: environment,
		encoding: "utf8",
		timeout: 30_000,
		killSignal: "SIGKILL",
	});
	assert.equal(ran.stdout, "EXPRESS_ASSETS_SMOKE static payload\n", ran.stderr);
}

async function checkDevelopment(): Promise<void> {
	const directory = project("development", {
		"main.mts": `import { createServer } from "node:http";
import { ready } from "maligator:application";
import { embedDirectory } from "maligator:assets";
import { revision } from "./revision.mts";
const added = embedDirectory("./added").files();
const served = added.reduce((sum, file) => sum + Number(file.text()), revision);
const server = createServer((_request, response) => response.end(String(served)));
server.listen(0, "127.0.0.1", () => {
	console.log("DX_HTTP_PORT " + server.address().port);
	console.log("APPLICATION " + process.pid);
	ready();
});
`,
		"revision.mts": "export const revision: number = 1;\n",
		"added/ten.txt": "10",
	});
	const edit = (source: string) =>
		writeFileSync(path.join(directory, "revision.mts"), source);
	let application = 0;
	const session = async (session: ReturnType<typeof startDevelopmentDriver>) => {
		await session.waitForRevision(11);
		edit("export const revision: number = ;\n");
		await until(
			"the syntax error",
			() => session.stderr,
			(text) => /^revision\.mts:1:33: syntax error/m.test(text),
		);
		await session.waitForRevision(11);
		edit("export const revision: number = 2;\n");
		await session.waitForRevision(12);
		edit("export const revision: number = 1;\n");
		await session.waitForRevision(11);
		writeFileSync(path.join(directory, "added/twenty.txt"), "20");
		await session.waitForRevision(31);
		rmSync(path.join(directory, "added/twenty.txt"));
		await session.waitForRevision(11);
		application = Number(
			[...session.stdout.matchAll(/^APPLICATION (\d+)$/gm)].at(-1)?.[1],
		);
		assert.ok(alive(application), session.output);
	};
	for (const end of ENDS) {
		await resident(directory, ["dev", "main.mts"], session, end);
		assert.equal(alive(application), false, "the application outlived `maligator dev`");
	}
}

/** A config runs once for every edit of a file that it is computed from, and no other. */
async function checkDevelopmentConfig(): Promise<void> {
	const setting = (name: string) => `export const name: string = "${name}";\n`;
	const config = (file: string) => `import { appendFileSync } from "node:fs";
import { name } from "./settings/${file}.ts";
appendFileSync("config-runs.txt", ".");
export default {
	entry: "main.mts",
	modules: { aliases: { "app:revision": "./revisions/" + name + ".mts" } },
};
`;
	const directory = project("development config", {
		"maligator.build.ts": config("first"),
		"settings/first.ts": setting("one"),
		"settings/second.ts": setting("one"),
		"revisions/one.mts": "export const revision: number = 1;\n",
		"revisions/two.mts": "export const revision: number = 2;\n",
		"main.mts": `import { createServer } from "node:http";
import { revision } from "app:revision";
const server = createServer((_request, response) => response.end(String(revision)));
server.listen(0, "127.0.0.1", () =>
	console.log("DX_HTTP_PORT " + server.address().port),
);
`,
	});
	const write = (file: string, text: string) =>
		writeFileSync(path.join(directory, file), text);
	const runs = () => readFileSync(path.join(directory, "config-runs.txt"), "utf8").length;
	await resident(directory, ["dev", "--status"], async (session) => {
		const failures = () => session.stderr.match(/: build failed$/gm)?.length ?? 0;
		const fails = async (failed: number) =>
			await until(
				`failed build ${failed}`,
				() => session.output,
				() => failures() === failed,
			);
		await session.waitForRevision(1);
		assert.equal(runs(), 1);
		// A build that fails and is tried again keeps the config it had.
		write("revisions/one.mts", "export const revision: number = ;\n");
		await fails(1);
		write("revisions/one.mts", "export const revision: number = 11;\n");
		await session.waitForRevision(11);
		assert.equal(runs(), 1);
		write("settings/first.ts", setting("two"));
		await session.waitForRevision(2);
		write("settings/first.ts", setting("one"));
		await session.waitForRevision(11);
		assert.equal(runs(), 3);

		// The other import gives the same value, and is the only one that counts from here.
		write("maligator.build.ts", config("second"));
		await until(
			"the switched config",
			() => String(runs()),
			(count) => count === "4",
		);
		write("settings/first.ts", setting("nowhere"));
		await sleep(1500);
		assert.equal(runs(), 4);
		write("settings/second.ts", setting("two"));
		await session.waitForRevision(2);
		assert.equal(runs(), 5);

		// Neither a config nor a file that is gone takes the application down.
		write("settings/second.ts", "export const name: string = ;\n");
		await fails(2);
		await session.waitForRevision(2);
		write("settings/second.ts", setting("two"));
		await until(
			"the repaired config",
			() => String(runs()),
			(count) => count === "6",
		);
		rmSync(path.join(directory, "revisions/two.mts"));
		await fails(3);
		await session.waitForRevision(2);
		write("revisions/two.mts", "export const revision: number = 22;\n");
		await session.waitForRevision(22);
		assert.equal(runs(), 6);
	});
}

function checkTestReports(): void {
	const directory = project("reports", {
		...Object.fromEntries(
			["first", "second"].map((name) => [
				`${name}.test.ts`,
				`import { beforeEach, expect, test } from "maligator:test";
beforeEach(() => {
	globalThis.owner = "${name}";
});
test("${name} keeps its own hooks", () => {
	expect(globalThis.owner).toBe("${name}");
});
`,
			]),
		),
		"assertion.test.ts": `import { expect, test } from "maligator:test";
test("compares", () => {
	expect({ status: 200 }).toEqual({ status: 400 });
});
`,
		"module-load.test.ts": 'throw new Error("module load sentinel");\n',
		"syntax.test.ts": "const broken: number = ;\n",
	});
	const passing = maligator(directory, [
		"test",
		"first.test.ts",
		"second.test.ts",
		"--run",
		"keeps its own",
		"--repeat",
		"2",
		"--shuffle",
		"18492",
	]).stdout;
	assert.match(passing, /^Shuffle seed: 18492$/m);
	assert.match(passing, /^4 passed, 0 failed in /m);

	const failing = maligator(
		directory,
		[
			"test",
			"first.test.ts",
			"assertion.test.ts",
			"module-load.test.ts",
			"syntax.test.ts",
		],
		1,
	).stdout;
	assert.match(failing, /AssertionError: [^✗]*assertion\.test\.ts:3:/);
	assert.match(failing, /^✗ module-load\.test\.ts\n.*module load sentinel/m);
	assert.match(failing, /^✗ syntax\.test\.ts\n.*syntax\.test\.ts:1:24: syntax error/m);
	assert.match(failing, /^1 passed, 3 failed in /m);
}

async function checkTestWatch(): Promise<void> {
	const directory = project("watch", {
		"revision.mts": "export const revision = 0;\n",
		...Object.fromEntries(
			["stable", "changing"].map((name) => [
				`${name}.test.mts`,
				`import { expect, test } from "maligator:test";
import { revision } from "./revision.mts";
let calls = 0;
test("${name}", () => {
	console.log("${name} " + revision + " call " + ++calls);
	${name === "changing" ? "expect(revision).toBe(1);" : ""}
});
`,
			]),
		),
	});
	let hanging = 0;
	const args = ["test", "--watch", "--watch-failed", "--status", "--isolate"];
	await resident(directory, args, async (session) => {
		let seen = 0;
		const generation = async (outcome: string) => {
			await until(
				`a ${outcome} generation`,
				() => session.output,
				() => settled().length > seen,
			);
			assert.equal(settled()[seen++], outcome, session.output);
		};
		const settled = () =>
			[...session.stderr.matchAll(/^Test watch generation \d+: (\w+)$/gm)].map(
				(match) => match[1],
			);
		await generation("failed");
		const beforeRerun = session.stdout.length;
		process.kill(session.pid!, "SIGHUP");
		await generation("failed");
		const rerun = session.stdout.slice(beforeRerun);
		// A rerun starts from fresh module state, and only holds the file that failed.
		assert.match(rerun, /changing 0 call 1/);
		assert.doesNotMatch(rerun, /stable/);
		writeFileSync(path.join(directory, "revision.mts"), "export const revision = 1;\n");
		await generation("passed");
		assert.match(session.stdout, /stable 1 call 1/);

		writeFileSync(
			path.join(directory, "changing.test.mts"),
			`import { test } from "maligator:test";
test("hangs", () => {
	console.log("HANGING " + process.pid);
	for (;;) {}
});
`,
		);
		await until(
			"the hanging test",
			() => session.stdout,
			(text) => /^HANGING \d+$/m.test(text),
		);
		hanging = Number(/^HANGING (\d+)$/m.exec(session.stdout)?.[1]);
	});
	assert.equal(alive(hanging), false, "a hanging test outlived `maligator test --watch`");
}

/** Sizes that the native compiler's heap, strings and source tables have to hold. */
function checkLargeInputs(): void {
	const comment = "x".repeat(40 * 1024 * 1024);
	const dataLength = 40 * 1024 * 1024;
	// One module is one job until its functions are known, so helpers need several.
	const parts = Array.from({ length: 6 }, (_, index) => `part-${index}.mts`);
	const directory = project("large", {
		"dependency.mts": `/*${comment}*/\n${largeDevelopmentSource()}`,
		...Object.fromEntries(parts.map((part) => [part, largeDevelopmentSource(300)])),
		"records.json": JSON.stringify({ text: `${"x".repeat(dataLength)}é😀` }),
		"main.mts": `import { readFileSync } from "node:fs";
import { calculate, operationCount } from "./dependency.mts";
${parts.map((part) => `import "./${part}";\n`).join("")}const { text } = JSON.parse(readFileSync("records.json", "utf8"));
console.log(JSON.stringify([calculate(0), calculate(operationCount - 1), text.length, text.slice(-3)]));
`,
		"large.test.mts": `import { expect, test } from "maligator:test";
import { operationCount } from "./dependency.mts";
test("loads the large module", () => expect(operationCount).toBe(3000));
`,
	});
	const reference = spawnSync(process.execPath, ["main.mts"], {
		cwd: directory,
		encoding: "utf8",
	});
	assert.equal(reference.status, 0, reference.stderr);
	// Neither may take the other's records, so both compile everything.
	const builds = [1, 3].map((jobs) => {
		const { stdout, stderr } = maligator(
			directory,
			[
				"build",
				"main.mts",
				"--production",
				"--verbose",
				"--no-cache",
				"--jobs",
				String(jobs),
			],
			0,
			LARGE_TIMEOUT_MS,
		);
		const helpers = Number(/\((\d+) compiler helpers\)/.exec(stderr)?.[1]);
		assert.equal(helpers > 0, jobs > 1, stderr);
		return readFileSync(stdout.trim());
	});
	assert.ok(builds[0]!.equals(builds[1]!), "compiler helpers changed the executable");
	const run = maligator(directory, ["run", "main.mts"], 0, LARGE_TIMEOUT_MS);
	assert.equal(run.stdout, reference.stdout);
	const tested = maligator(directory, ["test", "large.test.mts"], 0, LARGE_TIMEOUT_MS);
	assert.match(tested.stdout, /^1 passed, 0 failed in /m);
}

/** Finished and interrupted commands leave no process, scratch directory or lease. */
function checkLeftovers(): void {
	assert.match(maligator(root, ["cache", "status"]).stdout, /^Active commands: 0$/m);
	const processes = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" })
		.stdout.split("\n")
		.filter((line) => line.includes(root));
	assert.deepEqual(processes, []);
	const sessions = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
		(file) => /[/\\]\.cache[/\\]mal-build[/\\]test[/\\]session-/.test(file),
	);
	assert.deepEqual(sessions, []);
	// The Express application materializes its assets under a digest there, and keeps them.
	const scratch = readdirSync(environment.TMPDIR!).filter((name) =>
		name.startsWith("mal"),
	);
	assert.deepEqual(scratch, []);
}

const checks: ReadonlyArray<readonly [string, () => void | Promise<void>]> = [
	["runs without Node.js, a compiler or a runtime compiler of its own", checkExecutable],
	["creates a starter project and runs it with arguments", checkStarterProject],
	["runs a config that imports a file and reads the environment", checkComputedConfig],
	["becomes the application that it runs", checkRunProcess],
	["starts nothing when the application does not compile", checkFailedRun],
	["ends an interrupted run while it builds and while it runs", checkInterruptedRun],
	["runs programs at the same time, across an edit and a prune", checkConcurrentRuns],
	["tests and builds an Express application that needs no sources", checkExpress],
	["serves the last good revision through an error in dev", checkDevelopment],
	["reloads a config in dev when its own files change", checkDevelopmentConfig],
	["reports passing, failing and unloadable test files", checkTestReports],
	["reruns failed, changed and fresh tests in watch mode", checkTestWatch],
	["builds, runs and tests large inputs with and without helpers", checkLargeInputs],
	["leaves no process, scratch or lease behind", checkLeftovers],
];

progress.start("exercise an installed CLI outside the checkout");
try {
	const supplied = values.cli === undefined ? undefined : path.resolve(values.cli);
	assert.ok(supplied === undefined || existsSync(supplied), `no CLI at ${supplied}`);
	cli = supplied ?? installCli(root).executable;
	if (values.node !== undefined) {
		symlinkSync(realpathSync(values.node), path.join(noTools, "node"));
		const { status } = spawnSync(values.node, ["-e", "process.execve.name"]);
		supervised = status !== 0;
	}
	console.log(`step reports ${reports}`);
	const selected = checks.filter(([name]) =>
		values.only.some((part) => name.includes(part)),
	);
	assert.notEqual(
		selected.length,
		0,
		`no check is named '${values.only.join("' or '")}'`,
	);
	for (const [name, check] of selected) {
		const startedAt = performance.now();
		await check();
		console.log(
			`ok   ${name} (${((performance.now() - startedAt) / 1000).toFixed(1)} s)`,
		);
	}
	progress.complete();
} finally {
	rmSync(root, { recursive: true, force: true });
}
