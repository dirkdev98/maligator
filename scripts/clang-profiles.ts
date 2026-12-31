import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { pinnedLinker } from "#driver/linker";
import { RUNTIME_PACK_OVERRIDE } from "../src/application-build.ts";
import { isLinuxPackTarget, PACK_TARGETS } from "../src/driver/pack.ts";
import { LINKER_EXECUTABLE } from "../src/linker-release.ts";
import {
	formatProfile,
	parseProfile,
	profileFit,
	RUNTIME_PROFILE_FILE,
	withoutUnreachedFunctions,
	withRunsOfEveryShape,
	withUnreachedFunctions,
} from "../src/native-profile.ts";
import { prepareLinuxPack, preparePack } from "../src/runtime-pack/prepare.ts";
import { nativeRustTarget, requireToolchain, toolArguments } from "../src/toolchain.ts";
import type { ToolExecutable } from "../src/toolchain.ts";
import { waitForHttpPort } from "./bench-http-ordinary.ts";
import { planExpressHttpWorkload } from "./bench-http.ts";
import { cleanTestEnvironment } from "./test-environment.ts";

const HELP = `Usage: node scripts/clang-profiles.ts train --output FILE
       node scripts/clang-profiles.ts merge INPUT...

train  Builds this host's default runtime pack instrumented, runs the training programs on
       it, and writes the counts of every function in the pack as LLVM text.
merge  Sums the text profiles of the targets into the committed runtime/${RUNTIME_PROFILE_FILE}.`;

const root = path.resolve(import.meta.dirname, "..");
const APP_BATCH_ROWS = 2560;
const APP_BATCH_ITERATIONS = "200";
const HTTP_REQUESTS = 30_000;
const HTTP_CONCURRENCY = 16;

interface Program {
	readonly name: string;
	readonly entry: (work: string) => string;
	readonly run: (
		executable: string,
		work: string,
		environment: NodeJS.ProcessEnv,
	) => void | Promise<void>;
}

/**
 * The programs whose runtime behaviour the profile stands for: the benchmarks, a server
 * and the CLI itself, which spends its time in the runtime of every command.
 */
const PROGRAMS: ReadonlyArray<Program> = [
	{
		name: "express-in-process",
		entry: () => path.join(root, "bench/http/express-in-process.cjs"),
		run: (executable, _work, environment) => runProgram(executable, [], environment),
	},
	{
		name: "javascript-v1",
		entry: () => path.join(root, "bench/javascript.mjs"),
		run: (executable, _work, environment) => runProgram(executable, [], environment),
	},
	{
		name: "javascript-v2",
		entry: () => path.join(root, "bench/javascript-v2.mjs"),
		run: (executable, _work, environment) => runProgram(executable, [], environment),
	},
	{
		// The others leave most built-ins cold, and Clang compiles a function that no run
		// reached for size. These cases reach nearly all of them, each for a short time.
		name: "runtime-gap",
		entry: (work) => {
			const directory = path.join(root, "bench/runtime-gap");
			const { cases } = JSON.parse(
				readFileSync(path.join(directory, "catalog.json"), "utf8"),
			) as { cases: ReadonlyArray<{ fixture: string }> };
			const entry = path.join(work, "runtime-gap.mjs");
			writeFileSync(
				entry,
				[...new Set(cases.map(({ fixture }) => path.join(directory, fixture)))]
					.map((file) => `import ${JSON.stringify(file)};\n`)
					.join(""),
			);
			return entry;
		},
		run: (executable, _work, environment) => {
			runProgram(executable, ["1", "1"], environment);
		},
	},
	{
		name: "app-batch",
		entry: () => path.join(root, "bench/quick/app-batch.mts"),
		run: (executable, work, environment) => {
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
			runProgram(executable, [input, APP_BATCH_ITERATIONS], environment);
		},
	},
	{
		name: "express-http",
		// The counts reach the profile file only through exit(3), so the server leaves
		// through process.exit when the trainer stops it.
		entry: (work) => {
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
		},
		run: (executable, _work, environment) => runHttpServer(executable, environment),
	},
	{
		name: "maligator",
		entry: () => path.join(root, "src/index.ts"),
		run: (executable, work, environment) => {
			const installation = path.join(work, "installation");
			const cli = path.join(installation, "bin", "maligator");
			mkdirSync(path.dirname(cli), { recursive: true });
			copyFileSync(executable, cli);
			mkdirSync(path.join(installation, "libexec"));
			copyFileSync(
				pinnedLinker().path,
				path.join(installation, "libexec", LINKER_EXECUTABLE),
			);
			const project = path.join(work, "cli-project");
			mkdirSync(project);
			for (const input of [
				"bench/http/express-in-process.cjs",
				"bench/javascript-v2.mjs",
			])
				runProgram(
					cli,
					["build", path.join(root, input), "--name", path.parse(input).name],
					{ ...environment, MALIGATOR_CACHE_DIR: path.join(work, "cli-cache") },
					project,
				);
		},
	},
];

function fail(message: string): never {
	console.error(message);
	process.exit(1);
}

function runProgram(
	executable: string,
	args: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv,
	cwd = root,
): string {
	const result = spawnSync(executable, [...args], {
		cwd,
		env: environment,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0)
		fail(
			`${path.basename(executable)} ${args.join(" ")} exited with ${result.status ?? result.signal}:\n${result.stderr}`,
		);
	return result.stdout;
}

async function runHttpServer(
	executable: string,
	environment: NodeJS.ProcessEnv,
): Promise<void> {
	const server = spawn(executable, [], {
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

function mergeProfiles(
	profdata: ToolExecutable,
	output: string,
	inputs: ReadonlyArray<string>,
): string {
	runProgram(
		profdata.path,
		toolArguments(profdata, ["merge", "--sparse", "--text", "-o", output, ...inputs]),
		process.env,
	);
	return readFileSync(output, "utf8");
}

function trainingPack() {
	const host = nativeRustTarget(process.platform, process.arch);
	const target = PACK_TARGETS.find((candidate) => candidate === host);
	if (target === undefined) fail(`no runtime pack targets ${host}`);
	const options = { clangProfile: { kind: "generate" } } as const;
	const { packJson, training } = isLinuxPackTarget(target)
		? prepareLinuxPack({ ...options, target })
		: preparePack(options);
	const profdata = training?.profdata;
	if (training === undefined || profdata === undefined)
		fail(`the llvm-profdata of the ${target} pack's compiler was not found`);
	return { target, packJson, profdata, functions: training.functions };
}

/**
 * Every program contributes equally to the profile, so that a long run doesn't make the
 * paths of the others look cold.
 */
async function train(output: string): Promise<void> {
	const { target, packJson, profdata, functions } = trainingPack();
	const work = mkdtempSync(path.join(os.tmpdir(), "mal-clang-profile-"));
	try {
		const weighted: Array<{ file: string; total: number }> = [];
		for (const program of PROGRAMS) {
			const started = performance.now();
			const environment = cleanTestEnvironment({ [RUNTIME_PACK_OVERRIDE]: packJson });
			const executable = runProgram(
				process.execPath,
				[
					path.join(root, "src/index.ts"),
					"build",
					program.entry(work),
					"--production",
					"--name",
					program.name,
				],
				environment,
				work,
			).trim();
			const raw = path.join(work, "raw", program.name);
			const built = performance.now();
			await program.run(executable, work, {
				...environment,
				LLVM_PROFILE_FILE: path.join(raw, "%p.profraw"),
			});
			const file = path.join(work, `${program.name}.proftext`);
			const counts = mergeProfiles(
				profdata,
				file,
				readdirSync(raw).map((name) => path.join(raw, name)),
			);
			const total = parseProfile(counts)
				.flatMap(({ counters }) => counters)
				.reduce((sum, count) => sum + Number(count), 0);
			if (total === 0) fail(`${program.name} recorded no counts`);
			weighted.push({ file, total });
			console.log(
				`${program.name}: built in ${((built - started) / 1000).toFixed(1)} s, ran in ${((performance.now() - built) / 1000).toFixed(1)} s, ${total} counts`,
			);
		}
		const largest = Math.max(...weighted.map(({ total }) => total));
		const trained = parseProfile(
			mergeProfiles(
				profdata,
				path.join(work, "trained.proftext"),
				weighted.map(
					({ file, total }) =>
						`--weighted-input=${Math.max(1, Math.round(largest / total))},${file}`,
				),
			),
		);
		const profile = withUnreachedFunctions(trained, functions);
		mkdirSync(path.dirname(output), { recursive: true });
		writeFileSync(output, formatProfile(profile));
		const { trained: reached, unreached } = profileFit(functions, profile);
		console.log(
			`${target}: ${reached} functions have counts and ${unreached} were never reached; wrote ${output}`,
		);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

function merge(inputs: ReadonlyArray<string>): void {
	const { profdata } = requireToolchain({ rootDir: root }).tools;
	if (profdata === undefined) fail("llvm-profdata was not found; see `maligator doctor`");
	const work = mkdtempSync(path.join(os.tmpdir(), "mal-clang-profile-"));
	try {
		const output = path.join(root, "runtime", RUNTIME_PROFILE_FILE);
		const summed = path.join(work, "summed.proftext");
		runProgram(
			profdata.path,
			toolArguments(profdata, ["merge", "--text", "-o", summed, ...inputs]),
			process.env,
		);
		const profile = withRunsOfEveryShape(
			withoutUnreachedFunctions(parseProfile(readFileSync(summed, "utf8"))),
		);
		writeFileSync(output, formatProfile(profile));
		console.log(
			`${profile.length} functions from ${inputs.length} targets; wrote ${output}`,
		);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { output: { type: "string" } },
});
const [command, ...inputs] = positionals;
if (command === "train" && inputs.length === 0 && values.output !== undefined)
	await train(path.resolve(values.output));
else if (command === "merge" && inputs.length > 0 && values.output === undefined)
	merge(inputs.map((file) => path.resolve(file)));
else fail(HELP);
