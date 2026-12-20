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
import { gzipSync } from "node:zlib";
import type { MaligatorBuildConfig } from "../src/build-config.ts";
import {
	CLANG_PROFILE_NAMES,
	CLANG_PROFILE_PINS_FILE,
	clangProfileAssetName,
	pinnedClangProfile,
} from "../src/clang-profile-pins.ts";
import { RUNTIME_PROFILE_FILE } from "../src/native-profile.ts";
import { prepareProductCliBuild } from "../src/product-builder.ts";
import { requireToolchain } from "../src/toolchain.ts";
import type { ToolExecutable } from "../src/toolchain.ts";
import { waitForHttpPort } from "./bench-http-ordinary.ts";
import { planExpressHttpWorkload } from "./bench-http.ts";
import { requireHeapLimit } from "./heap-limit.ts";
import { cleanTestEnvironment } from "./test-environment.ts";

const HELP = `Usage: node scripts/clang-profiles.ts train runtime [--output FILE]
       node scripts/clang-profiles.ts train self-compile|cli --output FILE
       node scripts/clang-profiles.ts merge OUTPUT INPUT...
       node scripts/clang-profiles.ts release INPUT_DIR OUTPUT_DIR
       node scripts/clang-profiles.ts check-pins

train       Builds the profile's training subject instrumented, runs its workloads,
            and writes the merged counts as LLVM text. The runtime profile defaults to
            the committed runtime/${RUNTIME_PROFILE_FILE}; releases attach the others.
              runtime       The runtime of every benchmark program, run once each.
              self-compile  The self-compile benchmark program, compiling other
                            programs.
              cli           The product CLI, building the benchmark programs from a
                            cold cache.
merge       Sums text profiles, such as one per platform, into OUTPUT.
release     Sums each profile's <platform>-<name>.proftext files in INPUT_DIR and
            writes them to OUTPUT_DIR as the gzipped assets a release attaches.
check-pins  Downloads the profiles ${CLANG_PROFILE_PINS_FILE} pins and checks that
            llvm-profdata reads them.

All of them use the llvm-profdata of the selected clang.`;

// Building the self-compiler and the product CLI outgrows Node's default heap.
requireHeapLimit(8192);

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

/** The benchmark families' programs, with a run of each that stands for its benchmark. */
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

/**
 * Builds a program for production with `maligator`, which is the source checkout's
 * CLI unless another executable is given, and returns its executable.
 */
function build(
	program: Program,
	work: string,
	environment: NodeJS.ProcessEnv,
	options: { readonly cli?: string; readonly args?: ReadonlyArray<string> } = {},
): string {
	const artifact = path.join(work, "artifacts", program.name);
	rmSync(artifact, { recursive: true, force: true });
	const args = [
		"build",
		program.entry(work),
		"--production",
		"--artifact",
		artifact,
		...(options.args ?? []),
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
	const result =
		options.cli === undefined
			? spawnSync(
					process.execPath,
					["--max-old-space-size=8192", path.join(root, "src/index.ts"), ...args],
					{ cwd: root, env: environment, stdio: ["ignore", "inherit", "inherit"] },
				)
			: spawnSync(options.cli, args, {
					cwd: root,
					env: environment,
					stdio: ["ignore", "ignore", "pipe"],
					maxBuffer: 64 * 1024 * 1024,
				});
	if (result.status !== 0)
		fail(`building ${program.name} failed:\n${result.stderr?.toString() ?? ""}`);
	const manifest = JSON.parse(
		readFileSync(path.join(artifact, "artifact.json"), "utf8"),
	) as { name: string; production: boolean };
	if (manifest.production !== true) fail(`${program.name} did not build for production`);
	return path.join(artifact, "bin", manifest.name);
}

function program(name: string): Program {
	return PROGRAMS.find((candidate) => candidate.name === name)!;
}

/** One run of an instrumented binary whose counts form one weighted input. */
interface Workload {
	name: string;
	run: (environment: NodeJS.ProcessEnv) => void | Promise<void>;
}

const PROFILE_KINDS = ["runtime", "self-compile", "cli"] as const;
type ProfileKind = (typeof PROFILE_KINDS)[number];

function isProfileKind(value: string | undefined): value is ProfileKind {
	return PROFILE_KINDS.some((kind) => kind === value);
}

/**
 * Builds each subject as its workload comes up, so a failing build stops training
 * before the slower subjects build.
 */
function* workloads(kind: ProfileKind, work: string): Generator<Workload> {
	if (kind === "runtime") {
		const environment = cleanTestEnvironment({ MAL_RUNTIME_PROFILE: "generate" });
		for (const subject of PROGRAMS) {
			const binary = build(subject, work, environment);
			yield { name: subject.name, run: (env) => subject.run(binary, work, env) };
		}
		return;
	}
	if (kind === "self-compile") {
		const subject = program("self-compile");
		const binary = build(subject, work, cleanTestEnvironment(), {
			args: ["--pgo-generate"],
		});
		yield { name: subject.name, run: (env) => subject.run(binary, work, env) };
		return;
	}
	console.log("building the product CLI");
	const cli = prepareProductCliBuild(root).build({
		outDir: path.join(work, "cli"),
		pgo: { kind: "generate" },
		onProgress: (message) => console.log(`  ${message}`),
	});
	// The frontend cache keys on the compiler's sources, which the instrumented CLI
	// shares with every other build of them, so only a fresh cache makes it compile.
	const cache = path.join(work, "cli-cache");
	for (const name of [
		"self-compile",
		"express-in-process",
		"javascript-v2",
		"app-batch",
	]) {
		const subject = program(name);
		yield {
			name: `build ${name}`,
			run: (env) => {
				build(subject, work, { ...env, MALIGATOR_CACHE_DIR: cache }, { cli });
			},
		};
	}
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

/**
 * Every workload contributes equally to the merged profile, so a long run, such as
 * self-compile's, does not make the other workloads' paths look cold.
 */
async function train(kind: ProfileKind, output: string): Promise<void> {
	const profdata = profileTool();
	const work = mkdtempSync(path.join(os.tmpdir(), "mal-clang-profile-"));
	try {
		const weighted: Array<{ name: string; file: string; total: number }> = [];
		for (const workload of workloads(kind, work)) {
			const slug = workload.name.replaceAll(" ", "-");
			const raw = path.join(work, "raw", slug);
			mkdirSync(raw, { recursive: true });
			console.log(`running ${workload.name}`);
			const started = performance.now();
			await workload.run(
				cleanTestEnvironment({ LLVM_PROFILE_FILE: path.join(raw, "%p.profraw") }),
			);
			const profiles = readdirSync(raw).map((name) => path.join(raw, name));
			if (profiles.length === 0) fail(`${workload.name} wrote no profile`);
			const merged = path.join(work, `${slug}.profdata`);
			runTool(profdata, ["merge", "--sparse", "-o", merged, ...profiles]);
			const total = totalCount(profdata, merged, work);
			if (!(total > 0)) fail(`${workload.name} recorded no counts`);
			weighted.push({ name: workload.name, file: merged, total });
			console.log(
				`${workload.name}: ${profiles.length} profiles, ${total} counts, ${((performance.now() - started) / 1000).toFixed(1)} s`,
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

function writeReleaseProfiles(input: string, output: string): void {
	const { version } = JSON.parse(
		readFileSync(path.join(root, "package.json"), "utf8"),
	) as {
		version: string;
	};
	const profdata = profileTool();
	mkdirSync(output, { recursive: true });
	const work = mkdtempSync(path.join(os.tmpdir(), "mal-release-profiles-"));
	try {
		for (const name of CLANG_PROFILE_NAMES) {
			const platforms = readdirSync(input)
				.filter((file) => file.endsWith(`-${name}.proftext`))
				.map((file) => path.join(input, file));
			if (platforms.length === 0) fail(`${input} holds no ${name} profiles`);
			const merged = path.join(work, `${name}.proftext`);
			runTool(profdata, ["merge", "--sparse", "--text", "-o", merged, ...platforms]);
			const asset = path.join(output, clangProfileAssetName(version, name));
			writeFileSync(asset, gzipSync(readFileSync(merged), { level: 9 }));
			console.log(`wrote ${asset} from ${platforms.length} platforms`);
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

/** Fails when a pinned profile cannot be downloaded or read, ahead of a release. */
function checkPins(): void {
	const profdata = profileTool();
	const work = mkdtempSync(path.join(os.tmpdir(), "mal-clang-profile-pins-"));
	try {
		for (const name of CLANG_PROFILE_NAMES) {
			const profile = pinnedClangProfile(root, name);
			if (profile === undefined) {
				console.log(`${name}: not pinned`);
				continue;
			}
			runTool(profdata, [
				"merge",
				"--sparse",
				"-o",
				path.join(work, `${name}.profdata`),
				profile,
			]);
			console.log(`${name}: ${profile} reads with ${profdata.version}`);
		}
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

const [command, ...rest] = process.argv.slice(2);
if (command === "train") {
	const [kind, ...options] = rest;
	if (!isProfileKind(kind)) fail(HELP);
	const output =
		options.length === 2 && options[0] === "--output"
			? options[1]!
			: options.length === 0 && kind === "runtime"
				? path.join(root, "runtime", RUNTIME_PROFILE_FILE)
				: fail(HELP);
	await train(kind, path.resolve(output));
} else if (command === "release" && rest.length === 2) {
	writeReleaseProfiles(path.resolve(rest[0]!), path.resolve(rest[1]!));
} else if (command === "check-pins" && rest.length === 0) {
	checkPins();
} else if (command === "merge" && rest.length >= 2) {
	const [output, ...inputs] = rest.map((file) => path.resolve(file));
	runTool(profileTool(), ["merge", "--sparse", "--text", "-o", output!, ...inputs]);
	console.log(`wrote ${output} (${statSync(output!).size} bytes)`);
} else {
	fail(HELP);
}
