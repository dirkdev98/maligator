/**
 * Exercises an installed CLI the way a user's machine runs it: a native executable with
 * the runtime packs beside it, no checkout, no `MALIGATOR_*` overrides, and no Node.js or
 * compiler on PATH. `tests/poc/installed-cli.test.ts` covers what such a CLI builds; this
 * covers its other commands, its resident sessions, large inputs, and what it leaves behind.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
import { tmpdir } from "node:os";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { CommandProgress } from "../src/command-progress.ts";
import { MALIGATOR_VERSION } from "../src/version.ts";
import { largeDevelopmentSource } from "../tests/fixtures/selfhost-large-development/source.ts";
import { installCli } from "../tests/helpers/cli-installation.ts";
import { runtimeCompilerSymbols } from "../tests/helpers/native-symbols.ts";
import { startDevelopmentDriver } from "./development-driver.ts";

const COMMAND_TIMEOUT_MS = 180_000;
const LARGE_TIMEOUT_MS = 300_000;

const { values } = parseArgs({ options: { cli: { type: "string" } } });
const repositoryRoot = path.resolve(import.meta.dirname, "..");
// The space catches a path that some command passes on unquoted.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mal selfhost-")));
const reports = path.join(repositoryRoot, ".cache", "selfhost-cli", String(process.pid));
const noTools = path.join(root, "no tools");
for (const directory of ["tmp", "no tools"]) mkdirSync(path.join(root, directory));
mkdirSync(reports, { recursive: true });

const environment: NodeJS.ProcessEnv = {
	...Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !/^(?:MALIGATOR_|CC$|CXX$)/.test(name),
		),
	),
	PATH: noTools,
	TMPDIR: path.join(root, "tmp"),
	MALIGATOR_CACHE_DIR: path.join(root, "cache"),
};

const progress = new CommandProgress("selfhost-cli");
let cli = "";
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
		const { code, forced, stdout, stderr } = await session.stop();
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
	for (const tool of ["node", "cc", "clang"])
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
	assert.deepEqual(await runtimeCompilerSymbols(cli), []);
	assert.equal(maligator(root, ["--version"]).stdout.trim(), MALIGATOR_VERSION);
}

function checkStarterProject(): void {
	const directory = path.join(root, "starter app");
	mkdirSync(directory);
	const created = maligator(directory, ["init"]).stdout;
	assert.match(created, /^Created maligator\.build\.ts$/m);
	assert.match(created, /^ {2}maligator run src\/index\.ts$/m);
	assert.equal(maligator(directory, ["run"]).stdout, "Hello, Maligator\n");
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

/** An application started by `run` ends with the command. */
async function checkInterruptedRun(): Promise<void> {
	const directory = project("server", {
		"main.mts": `import { createServer } from "node:http";
createServer().listen(0, "127.0.0.1", () => console.log("SERVING " + process.pid));
`,
	});
	const child = spawn(cli, ["run", "main.mts"], {
		cwd: directory,
		env: environment,
		stdio: ["ignore", "pipe", "inherit"],
	});
	let output = "";
	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		output += chunk;
	});
	const closed = once(child, "close");
	try {
		await until(
			"the application",
			() => output,
			(text) => text.includes("\n"),
		);
		const application = Number(/^SERVING (\d+)$/m.exec(output)?.[1]);
		assert.ok(alive(application), output);
		child.kill("SIGTERM");
		assert.deepEqual(await closed, [null, "SIGTERM"]);
		assert.equal(alive(application), false, "the application outlived `maligator run`");
	} finally {
		child.kill("SIGKILL");
	}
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
import { revision } from "./revision.mts";
const server = createServer((_request, response) => response.end(String(revision)));
server.listen(0, "127.0.0.1", () => {
	console.log("DX_HTTP_PORT " + server.address().port);
	console.log("APPLICATION " + process.pid);
	ready();
});
`,
		"revision.mts": "export const revision: number = 1;\n",
	});
	const edit = (source: string) =>
		writeFileSync(path.join(directory, "revision.mts"), source);
	let application = 0;
	await resident(directory, ["dev", "main.mts"], async (session) => {
		await session.waitForRevision(1);
		edit("export const revision: number = ;\n");
		await until(
			"the syntax error",
			() => session.stderr,
			(text) => /^revision\.mts:1:33: syntax error/m.test(text),
		);
		await session.waitForRevision(1);
		edit("export const revision: number = 2;\n");
		await session.waitForRevision(2);
		application = Number(
			[...session.stdout.matchAll(/^APPLICATION (\d+)$/gm)].at(-1)?.[1],
		);
		assert.ok(alive(application), session.output);
	});
	assert.equal(alive(application), false, "the application outlived `maligator dev`");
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
	const directory = project("large", {
		"dependency.mts": `/*${comment}*/\n${largeDevelopmentSource()}`,
		"records.json": JSON.stringify({ text: `${"x".repeat(dataLength)}é😀` }),
		"main.mts": `import { readFileSync } from "node:fs";
import { calculate, operationCount } from "./dependency.mts";
const { text } = JSON.parse(readFileSync("records.json", "utf8"));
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
	const builds = ["1", "3"].map((concurrency) => {
		const { stdout, stderr } = maligator(
			directory,
			[
				"build",
				"main.mts",
				"--production",
				"--verbose",
				"--compile-concurrency",
				concurrency,
			],
			0,
			LARGE_TIMEOUT_MS,
		);
		assert.match(stderr, new RegExp(`\\(${Number(concurrency) - 1} compiler helpers`));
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
	["ends the application with an interrupted run", checkInterruptedRun],
	["tests and builds an Express application that needs no sources", checkExpress],
	["serves the last good revision through an error in dev", checkDevelopment],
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
	console.log(`step reports ${reports}`);
	for (const [name, check] of checks) {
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
