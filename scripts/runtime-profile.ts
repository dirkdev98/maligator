import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { MaligatorBuildConfig } from "../src/build-config.ts";
import { RUNTIME_PROFILE_FILE } from "../src/native-profile.ts";
import { requireToolchain } from "../src/toolchain.ts";
import type { ToolExecutable } from "../src/toolchain.ts";
import { waitForHttpPort } from "./bench-http-ordinary.ts";
import { planExpressHttpWorkload } from "./bench-http.ts";
import { cleanTestEnvironment } from "./test-environment.ts";

const HELP = `Usage: node scripts/runtime-profile.ts train [--output FILE]
       node scripts/runtime-profile.ts merge OUTPUT INPUT...

train  Builds the training programs with an instrumented runtime, runs them, and writes
       the merged counts as LLVM text. Defaults to runtime/${RUNTIME_PROFILE_FILE}.
merge  Sums text profiles, such as one per platform, into OUTPUT.

Both use the llvm-profdata of the selected clang.`;

const root = path.resolve(import.meta.dirname, "..");
const SELF_COMPILE_CONFIG = {
	engine: { eval: false, realms: false, regexp: true, intl: { enabled: false } },
} satisfies MaligatorBuildConfig;
const APP_BATCH_CONFIG = {
	outputName: "app-batch",
	engine: { eval: false, realms: false, intl: { enabled: false } },
} satisfies MaligatorBuildConfig;
const APP_BATCH_ROWS = 2560;
const APP_BATCH_ITERATIONS = "200";
const HTTP_REQUESTS = 30_000;
const HTTP_CONCURRENCY = 16;

interface Program {
	name: string;
	entry: (work: string) => string;
	config?: MaligatorBuildConfig | string;
	run: (
		binary: string,
		work: string,
		environment: NodeJS.ProcessEnv,
	) => void | Promise<void>;
}

/**
 * The benchmark families' programs. Each contributes equally to the merged profile, so
 * the long self-compile run does not make every other program's paths look cold.
 */
const PROGRAMS: Array<Program> = [
	{
		name: "self-compile",
		entry: () => path.join(root, "bench/self-compile.mts"),
		config: SELF_COMPILE_CONFIG,
		run: (binary, work, environment) => {
			for (const input of [
				"bench/http/express-in-process.cjs",
				"bench/javascript-v2.mjs",
			])
				runProgram(
					binary,
					[path.join(root, input), path.join(work, "self-compile-output")],
					environment,
				);
		},
	},
	{
		name: "express-in-process",
		entry: () => path.join(root, "bench/http/express-in-process.cjs"),
		config: path.join(root, "bench/http/express.config.mts"),
		run: (binary, _work, environment) => runProgram(binary, [], environment),
	},
	{
		name: "javascript-v1",
		entry: () => path.join(root, "bench/javascript.mjs"),
		run: (binary, _work, environment) => runProgram(binary, [], environment),
	},
	{
		name: "javascript-v2",
		entry: () => path.join(root, "bench/javascript-v2.mjs"),
		run: (binary, _work, environment) => runProgram(binary, [], environment),
	},
	{
		name: "app-batch",
		entry: () => path.join(root, "bench/quick/app-batch.mts"),
		config: APP_BATCH_CONFIG,
		run: (binary, work, environment) => {
			const input = path.join(work, "app-batch.json");
			writeFileSync(
				input,
				JSON.stringify(
					Array.from({ length: APP_BATCH_ROWS }, (_, id) => ({
						id,
						region: `region-${id % 7}`,
						category: `category-${(id * 13) % 11}`,
						quantity: (id % 9) + 1,
						price: ((id * 97) % 2000) + 1,
						cancelled: id % 17 === 0,
					})),
				),
			);
			runProgram(binary, [input, APP_BATCH_ITERATIONS], environment);
		},
	},
	{
		name: "express-http",
		// The counts reach the profile file only through exit(3), so the server leaves
		// through process.exit when the trainer stops it.
		entry: (work) => writeHttpServer(work),
		run: (binary, _work, environment) => runHttpServer(binary, environment),
	},
];

function writeHttpServer(work: string): string {
	const entry = path.join(work, "express-http-server.cjs");
	writeFileSync(
		entry,
		`"use strict";
const { listen } = require(${JSON.stringify(path.join(root, "tests/fixtures/express-5/app.js"))});
process.on("SIGTERM", () => process.exit(0));
listen(0).then(({ server }) => console.log(\`PORT \${server.address().port}\`));
`,
	);
	return entry;
}

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

function runProgram(
	binary: string,
	args: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv,
): void {
	const result = spawnSync(binary, [...args], {
		cwd: root,
		env: environment,
		stdio: ["ignore", "ignore", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0)
		fail(
			`${path.basename(binary)} ${args.join(" ")} exited with ${result.status ?? result.signal}:\n${result.stderr.toString()}`,
		);
}

async function runHttpServer(
	binary: string,
	environment: NodeJS.ProcessEnv,
): Promise<void> {
	const server = spawn(binary, [], {
		cwd: root,
		env: environment,
		stdio: ["ignore", "pipe", "pipe"],
	});
	let stderr = "";
	server.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const exited = once(server, "exit");
	try {
		const port = await waitForHttpPort(server, performance.now() + 30_000, () => stderr);
		const requests = planExpressHttpWorkload(1).flatMap((workload) =>
			workload.paths.map((route) => ({
				url: `http://127.0.0.1:${port}${route}`,
				init: {
					method: workload.method ?? "GET",
					headers: Object.fromEntries(
						(workload.headers ?? []).map((header) => {
							const separator = header.indexOf(":");
							return [header.slice(0, separator), header.slice(separator + 1).trim()];
						}),
					),
					body: workload.body,
					redirect: "manual" as const,
				},
			})),
		);
		let next = 0;
		await Promise.all(
			Array.from({ length: HTTP_CONCURRENCY }, async () => {
				while (next < HTTP_REQUESTS) {
					const request = requests[next++ % requests.length]!;
					const response = await fetch(request.url, request.init);
					await response.arrayBuffer();
				}
			}),
		);
	} finally {
		server.kill("SIGTERM");
	}
	const [code, signal] = (await exited) as [number | null, NodeJS.Signals | null];
	if (code !== 0)
		fail(`the HTTP training server exited with ${code ?? signal}:\n${stderr}`);
}

function profileTool(): ToolExecutable {
	const profdata = requireToolchain({ rootDir: root }).tools.profdata;
	if (profdata === undefined)
		fail("llvm-profdata for the selected clang was not found; see `maligator doctor`");
	return profdata;
}

function runTool(tool: ToolExecutable, args: ReadonlyArray<string>): string {
	const result = spawnSync(tool.path, [...(tool.args ?? []), ...args], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0)
		fail(`${tool.path} ${args.join(" ")} failed:\n${result.stderr}${result.stdout}`);
	return result.stdout;
}

function build(program: Program, work: string, environment: NodeJS.ProcessEnv): string {
	const artifact = path.join(work, "artifacts", program.name);
	const args = [
		// Building the self-compiler outgrows Node's default heap on smaller hosts.
		"--max-old-space-size=8192",
		path.join(root, "src/index.ts"),
		"build",
		program.entry(work),
		"--production",
		"--artifact",
		artifact,
	];
	if (program.config !== undefined) {
		let config = program.config;
		if (typeof config !== "string") {
			config = path.join(work, `${program.name}.build.mts`);
			writeFileSync(config, `export default ${JSON.stringify(program.config)};\n`);
		}
		args.push("--config", config);
	}
	console.log(`building ${program.name}`);
	const result = spawnSync(process.execPath, args, {
		cwd: root,
		env: environment,
		stdio: ["ignore", "inherit", "inherit"],
	});
	if (result.status !== 0) fail(`building ${program.name} failed`);
	const manifest = JSON.parse(
		readFileSync(path.join(artifact, "artifact.json"), "utf8"),
	) as { name: string; production: boolean };
	if (manifest.production !== true) fail(`${program.name} did not build for production`);
	return path.join(artifact, "bin", manifest.name);
}

/**
 * Sums every counter of a profile through LLVM's text format, which reads the same in
 * every release; the summary `show` prints differs between them.
 */
function totalCount(profdata: ToolExecutable, file: string, work: string): number {
	const text = path.join(work, `${path.basename(file)}.proftext`);
	runTool(profdata, ["merge", "--text", "-o", text, file]);
	const lines = readFileSync(text, "utf8").split("\n");
	let total = 0;
	for (let index = 0; index < lines.length; index++) {
		if (lines[index] !== "# Num Counters:") continue;
		const counters = Number(lines[index + 1]);
		// The values follow the count's own line and the "# Counter Values:" header.
		for (let counter = 0; counter < counters; counter++)
			total += Number(lines[index + 3 + counter]);
	}
	return total;
}

async function train(output: string): Promise<void> {
	const profdata = profileTool();
	const work = mkdtempSync(path.join(os.tmpdir(), "mal-runtime-profile-"));
	try {
		const buildEnvironment = cleanTestEnvironment({ MAL_RUNTIME_PROFILE: "generate" });
		const weighted: Array<{ name: string; file: string; total: number }> = [];
		for (const program of PROGRAMS) {
			const binary = build(program, work, buildEnvironment);
			const raw = path.join(work, "raw", program.name);
			mkdirSync(raw, { recursive: true });
			console.log(`running ${program.name}`);
			const started = performance.now();
			await program.run(
				binary,
				work,
				cleanTestEnvironment({ LLVM_PROFILE_FILE: path.join(raw, "%p.profraw") }),
			);
			const profiles = readdirSync(raw).map((name) => path.join(raw, name));
			if (profiles.length === 0) fail(`${program.name} wrote no profile`);
			const merged = path.join(work, `${program.name}.profdata`);
			runTool(profdata, ["merge", "--sparse", "-o", merged, ...profiles]);
			const total = totalCount(profdata, merged, work);
			if (!(total > 0)) fail(`${program.name} recorded no runtime counts`);
			weighted.push({ name: program.name, file: merged, total });
			console.log(
				`${program.name}: ${profiles.length} profiles, ${total} counts, ${((performance.now() - started) / 1000).toFixed(1)} s`,
			);
		}
		const largest = Math.max(...weighted.map((profile) => profile.total));
		mkdirSync(path.dirname(output), { recursive: true });
		runTool(profdata, [
			"merge",
			"--sparse",
			"--text",
			"-o",
			output,
			...weighted.map(
				(profile) =>
					`--weighted-input=${Math.max(1, Math.round(largest / profile.total))},${profile.file}`,
			),
		]);
		console.log(`wrote ${output} (${statSync(output).size} bytes)`);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

const [command, ...rest] = process.argv.slice(2);
if (command === "train") {
	const outputIndex = rest.indexOf("--output");
	if (rest.length !== 0 && (outputIndex !== 0 || rest.length !== 2)) fail(HELP);
	await train(
		path.resolve(
			outputIndex === 0 ? rest[1]! : path.join(root, "runtime", RUNTIME_PROFILE_FILE),
		),
	);
} else if (command === "merge" && rest.length >= 2) {
	const [output, ...inputs] = rest.map((file) => path.resolve(file));
	runTool(profileTool(), ["merge", "--sparse", "--text", "-o", output!, ...inputs]);
	console.log(`wrote ${output} (${statSync(output!).size} bytes)`);
} else {
	fail(HELP);
}
