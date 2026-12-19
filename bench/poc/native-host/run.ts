/**
 * PoC section 6 host costs: what a Node-hosted compiler pays before any work, and
 * what moving the same compiler code to the pinned external native host (the legacy
 * compiler at 2fcc73ad9) changes. Requirements B1 (tiny row), B4 (native overhead,
 * worker startup) and B6 (typed-array access, encoding and hashing, verification).
 *
 * - startup: an empty Node process, Node with the PoC driver and compiler loaded up
 *   to its first compile, one PoC helper thread from spawn to its first reply, and a
 *   hello-world built by the legacy compiler, each from process start to exit.
 * - encode: the PoC encoder and object writer over the frozen graph's instruction
 *   counts, hashed with SHA-256, on Node and as a legacy-built executable.
 * - typed-array: packed column reads through locals, fields and parameters on both.
 * - verifier: `verifySsa` and `verifyObject` over 20,000 synthetic families on Node.
 *
 * Each comparison first runs identical Node pairs for noise, then alternates Node and
 * native, flipping which goes first, and reports paired medians with a bootstrap 95%
 * interval. Legacy binaries are built once under `.cache/poc/native-host/legacy` and
 * reused while their sources, flags and the legacy revision stay the same.
 *
 *   nice -n 15 node bench/poc/native-host/run.ts [--only=startup,encode,typed-array,verifier]
 *     [--pairs=7] [--noise=3] [--rounds=15] [--launches=3] [--verifier-runs=5] [--tree=<legacy export>]
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
	integerFlag,
	median,
	runCommand,
	selectionFlag,
	type CommandRecord,
} from "../controls/command.ts";
import { legacyRevision, legacyTreeFlag } from "../controls/legacy-tree.ts";
import { readLegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	writeResult,
} from "../manifest.ts";
import { legacyBinary, nativeHostRoot, type LegacyBinary } from "./legacy.ts";

const only = selectionFlag("only", [
	"startup",
	"encode",
	"typed-array",
	"verifier",
] as const);
const pairs = integerFlag("pairs", 7);
const noisePairs = integerFlag("noise", 3);
const rounds = integerFlag("rounds", 15);
const launches = integerFlag("launches", 3);
const verifierRuns = integerFlag("verifier-runs", 5);
const tree = legacyTreeFlag();

const here = path.join(repositoryRoot, "bench", "poc", "native-host");
const node = process.execPath;
const compileCache = path.join(nativeHostRoot, "compile-cache");
const store = path.join(nativeHostRoot, "store");
mkdirSync(store, { recursive: true });
const sha256 = (bytes: Uint8Array | string) =>
	createHash("sha256").update(bytes).digest("hex");

const graphFile = path.join(
	repositoryRoot,
	"bench",
	"poc",
	"fixtures",
	"legacy-graph",
	"graph.json",
);
const graph = readLegacyGraph(graphFile);
const sizesFile = path.join(nativeHostRoot, "input", "instructions.json");
mkdirSync(path.dirname(sizesFile), { recursive: true });
writeFileSync(sizesFile, JSON.stringify(graph.functions.instructions));
const inputs = {
	graph: {
		path: path.relative(repositoryRoot, graphFile),
		sha256: sha256(readFileSync(graphFile)),
	},
	sizes: {
		path: path.relative(repositoryRoot, sizesFile),
		sha256: sha256(readFileSync(sizesFile)),
		column: "instructions",
		functions: graph.functions.instructions.length,
		words: graph.functions.instructions.reduce((sum, value) => sum + value, 0),
	},
};

const entries = {
	hello: "bench/poc/native-host/hello.ts",
	encode: "bench/poc/native-host/encode.ts",
	"typed-array": "bench/poc/native-host/typed-array.ts",
} as const;
const needed: Array<keyof typeof entries> = [
	...(only.includes("startup") ? (["hello"] as const) : []),
	...(only.includes("encode") ? (["encode"] as const) : []),
	...(only.includes("typed-array") ? (["typed-array"] as const) : []),
];
const binaries: Partial<Record<keyof typeof entries, LegacyBinary>> = {};
for (const name of needed) {
	process.stdout.write(`legacy binary ${name}: `);
	const binary = legacyBinary(name, entries[name], tree);
	binaries[name] = binary;
	process.stdout.write(
		binary.executable
			? `${binary.reused ? "reused" : `built in ${(binary.build.wallMs / 1000).toFixed(1)} s`}, ${binary.executable.bytes} bytes\n`
			: `build failed with exit ${String(binary.build.status)}\n`,
	);
}

interface Launch {
	readonly wallMs: number;
	readonly status: number | null;
	readonly stdout: string;
}

function launch(record: CommandRecord): Launch {
	if (record.status !== 0)
		throw new Error(
			`${record.label} exited ${String(record.status)}: ${record.stderr.slice(-2000)}`,
		);
	return { wallMs: record.wallMs, status: record.status, stdout: record.stdout };
}

const lastJson = <T>(output: string): T =>
	JSON.parse(output.trim().split("\n").at(-1)!) as T;
const ratio = (numerator: number, denominator: number) => numerator / denominator;

/** Paired summary plus the median of per-pair candidate/baseline ratios. */
function compare(baseline: ReadonlyArray<number>, candidate: ReadonlyArray<number>) {
	return {
		baselineMedian: median(baseline),
		candidateMedian: median(candidate),
		...pairedSummary(baseline, candidate),
		medianRatio: median(candidate.map((value, index) => ratio(value, baseline[index]!))),
	};
}

function startup() {
	const native = binaries.hello?.executable?.path;
	const variants: Record<string, { argv: Array<string>; env: Record<string, string> }> = {
		"node-empty": { argv: [node, "-e", ""], env: {} },
		"node-empty-repeat": { argv: [node, "-e", ""], env: {} },
		"node-hello": { argv: [node, path.join(here, "hello.ts")], env: {} },
		// A warm bytecode cache also holds the type-stripped source, so Node skips
		// loading its TypeScript stripper.
		"node-hello-cached": {
			argv: [node, path.join(here, "hello.ts")],
			env: { NODE_COMPILE_CACHE: compileCache },
		},
		"node-ready": {
			argv: [node, path.join(here, "ready.ts")],
			env: { NODE_COMPILE_CACHE: compileCache },
		},
		"node-ready-uncached": {
			argv: [node, path.join(here, "ready.ts")],
			env: { NODE_DISABLE_COMPILE_CACHE: "1" },
		},
		"node-worker": {
			argv: [node, path.join(here, "worker-ready.ts"), store],
			env: { NODE_COMPILE_CACHE: compileCache },
		},
		...(native ? { "native-hello": { argv: [native], env: {} } } : {}),
	};
	const names = Object.keys(variants);
	const run = (name: string) =>
		launch(
			runCommand(name, variants[name]!.argv, {
				env: variants[name]!.env,
				keepOutput: 4096,
			}),
		);
	// Primes the bytecode cache and the page cache; not recorded.
	for (const name of names) run(name);
	const wall: Record<string, Array<number>> = {};
	const internal: Record<string, Array<number>> = {
		"node-ready": [],
		"node-ready-uncached": [],
		"node-worker": [],
	};
	for (const name of names) wall[name] = [];
	for (let round = 0; round < rounds; round++) {
		for (let step = 0; step < names.length; step++) {
			const name = names[(round + step) % names.length]!;
			const samples: Array<number> = [];
			const inner: Array<number> = [];
			for (let index = 0; index < launches; index++) {
				const result = run(name);
				samples.push(result.wallMs);
				if (name === "node-worker")
					inner.push(lastJson<{ spawnToReplyMs: number }>(result.stdout).spawnToReplyMs);
				else if (name.startsWith("node-ready"))
					inner.push(lastJson<{ readyMs: number }>(result.stdout).readyMs);
			}
			wall[name]!.push(median(samples));
			if (internal[name]) internal[name].push(median(inner));
		}
	}
	const empty = wall["node-empty"]!;
	return {
		variants: Object.fromEntries(
			names.map((name) => [
				name,
				{ argv: variants[name]!.argv, env: variants[name]!.env },
			]),
		),
		protocol: `${rounds} rounds in rotating order; each value is the median of ${launches} consecutive launches, process start to exit`,
		wallMs: wall,
		internalMs: {
			description:
				"node-ready*: time since process start when every module had evaluated; node-worker: spawn to the helper's ready reply",
			...internal,
		},
		medians: Object.fromEntries(names.map((name) => [name, median(wall[name]!)])),
		internalMedians: Object.fromEntries(
			Object.entries(internal).map(([name, values]) => [name, median(values)]),
		),
		noise: compare(empty, wall["node-empty-repeat"]!),
		...(native
			? {
					nativeHelloVsNodeEmpty: compare(empty, wall["native-hello"]!),
					nativeHelloVsNodeHello: compare(wall["node-hello"]!, wall["native-hello"]!),
					nativeHelloVsNodeHelloCached: compare(
						wall["node-hello-cached"]!,
						wall["native-hello"]!,
					),
					nativeHelloVsNodeReady: compare(wall["node-ready"]!, wall["native-hello"]!),
				}
			: {}),
	};
}

interface EncodeOutput {
	readonly checksum: string;
	readonly functions: number;
	readonly requestedWords: number;
	readonly objectBytes: number;
	readonly readyMs: number;
	readonly runs: ReadonlyArray<{ readonly encodeMs: number; readonly hashMs: number }>;
}

function encode() {
	const native = binaries.encode?.executable?.path;
	const iterations = "3";
	const argv = {
		node: [node, path.join(here, "encode.ts"), sizesFile, iterations],
		native: native ? [native, sizesFile, iterations] : undefined,
	};
	const run = (host: "node" | "native") => {
		const result = launch(
			runCommand(`encode ${host}`, argv[host]!, { keepOutput: 4096 }),
		);
		const output = lastJson<EncodeOutput>(result.stdout);
		const [cold, ...warm] = output.runs;
		return {
			host,
			checksum: output.checksum,
			processWallMs: result.wallMs,
			readyMs: output.readyMs,
			coldEncodeMs: cold!.encodeMs,
			coldHashMs: cold!.hashMs,
			coldTotalMs: cold!.encodeMs + cold!.hashMs,
			warmEncodeMs: median(warm.map((entry) => entry.encodeMs)),
			warmHashMs: median(warm.map((entry) => entry.hashMs)),
			warmTotalMs: median(warm.map((entry) => entry.encodeMs + entry.hashMs)),
			output,
		};
	};
	run("node");
	if (native) run("native");
	const noise = Array.from(
		{ length: noisePairs },
		() => [run("node"), run("node")] as const,
	);
	const paired = native
		? Array.from({ length: pairs }, (_, index) => {
				const first = run(index % 2 === 0 ? "node" : "native");
				const second = run(index % 2 === 0 ? "native" : "node");
				return first.host === "node"
					? ([first, second] as const)
					: ([second, first] as const);
			})
		: [];
	const all = [...noise.flat(), ...paired.flat()];
	const checksums = [...new Set(all.map((entry) => entry.checksum))];
	const metric = (
		series: ReadonlyArray<readonly [ReturnType<typeof run>, ReturnType<typeof run>]>,
		key:
			| "processWallMs"
			| "coldEncodeMs"
			| "coldHashMs"
			| "coldTotalMs"
			| "warmEncodeMs"
			| "warmHashMs"
			| "warmTotalMs",
	) =>
		compare(
			series.map(([left]) => left[key]),
			series.map(([, right]) => right[key]),
		);
	const keys = [
		"processWallMs",
		"coldEncodeMs",
		"coldHashMs",
		"coldTotalMs",
		"warmEncodeMs",
		"warmHashMs",
		"warmTotalMs",
	] as const;
	const strip = ({ output, ...rest }: ReturnType<typeof run>) => ({
		...rest,
		runs: output.runs,
	});
	return {
		argv,
		workload: {
			functions: all[0]!.output.functions,
			requestedWords: all[0]!.output.requestedWords,
			objectBytes: all[0]!.output.objectBytes,
			iterationsPerProcess: Number(iterations),
		},
		checksums,
		checksumsMatch: checksums.length === 1,
		noise: Object.fromEntries(keys.map((key) => [key, metric(noise, key)])),
		nativeVsNode: native
			? Object.fromEntries(keys.map((key) => [key, metric(paired, key)]))
			: undefined,
		raw: {
			noise: noise.map((pair) => pair.map(strip)),
			pairs: paired.map((pair) => pair.map(strip)),
		},
	};
}

interface TypedArrayOutput {
	readonly checksum: number;
	readonly elements: number;
	readonly passes: number;
	readonly rounds: number;
	readonly times: Readonly<Record<string, ReadonlyArray<number>>>;
}

const KERNELS = ["local", "field", "hoisted", "parameter"] as const;

function typedArray() {
	const native = binaries["typed-array"]?.executable?.path;
	const shape = ["1200000", "10", "9"];
	const argv = {
		node: [node, path.join(here, "typed-array.ts"), ...shape],
		native: native ? [native, ...shape] : undefined,
	};
	const run = (host: "node" | "native") => {
		const result = launch(
			runCommand(`typed-array ${host}`, argv[host]!, { keepOutput: 8192 }),
		);
		const output = lastJson<TypedArrayOutput>(result.stdout);
		const medians = Object.fromEntries(
			KERNELS.map((kernel) => [kernel, median(output.times[kernel]!)]),
		) as Record<(typeof KERNELS)[number], number>;
		return { host, checksum: output.checksum, medians, times: output.times };
	};
	run("node");
	if (native) run("native");
	const noise = Array.from(
		{ length: noisePairs },
		() => [run("node"), run("node")] as const,
	);
	const paired = native
		? Array.from({ length: pairs }, (_, index) => {
				const first = run(index % 2 === 0 ? "node" : "native");
				const second = run(index % 2 === 0 ? "native" : "node");
				return first.host === "node"
					? ([first, second] as const)
					: ([second, first] as const);
			})
		: [];
	const all = [...noise.flat(), ...paired.flat()];
	const checksums = [...new Set(all.map((entry) => entry.checksum))];
	// B6 compares access paths within one host: every round of every process is a pair
	// of kernels measured back to back on the same data.
	const withinHost = (host: "node" | "native") => {
		const processes = all.filter((entry) => entry.host === host);
		const series = (kernel: (typeof KERNELS)[number]) =>
			processes.flatMap((entry) => entry.times[kernel]!);
		const local = series("local");
		return {
			processes: processes.length,
			kernelMediansMs: Object.fromEntries(
				KERNELS.map((kernel) => [kernel, median(series(kernel))]),
			),
			fieldVsLocal: compare(local, series("field")),
			parameterVsLocal: compare(local, series("parameter")),
			hoistedVsLocal: compare(local, series("hoisted")),
		};
	};
	return {
		argv,
		workload: {
			elements: Number(shape[0]),
			passes: Number(shape[1]),
			rounds: Number(shape[2]),
		},
		checksums,
		checksumsMatch: checksums.length === 1,
		node: withinHost("node"),
		native: native ? withinHost("native") : undefined,
		noise: Object.fromEntries(
			KERNELS.map((kernel) => [
				kernel,
				compare(
					noise.map(([left]) => left.medians[kernel]),
					noise.map(([, right]) => right.medians[kernel]),
				),
			]),
		),
		nativeVsNode: native
			? Object.fromEntries(
					KERNELS.map((kernel) => [
						kernel,
						compare(
							paired.map(([left]) => left.medians[kernel]),
							paired.map(([, right]) => right.medians[kernel]),
						),
					]),
				)
			: undefined,
		raw: { noise, pairs: paired },
	};
}

interface VerifierRun {
	readonly wallMs: number;
	readonly cpuMs: number;
	readonly mainThreadCpuMs: number;
}

interface VerifierOutput {
	readonly functions: number;
	readonly operations: number;
	readonly blocks: number;
	readonly operandEntries: number;
	readonly objectBytes: number;
	readonly largestFunction: number;
	readonly setupMs: number;
	readonly runs: ReadonlyArray<{
		readonly ssa: VerifierRun;
		readonly object: VerifierRun;
	}>;
}

function verifier() {
	const argv = [node, path.join(here, "verifier.ts"), "20000", "1200000", "4"];
	const outputs = Array.from({ length: verifierRuns }, () =>
		lastJson<VerifierOutput>(
			launch(runCommand("verifier", argv, { keepOutput: 8192 })).stdout,
		),
	);
	const pick = (
		pass: "cold" | "warm",
		stage: "ssa" | "object" | "total",
		key: keyof VerifierRun,
	) =>
		outputs.map((output) => {
			const runs = pass === "cold" ? output.runs.slice(0, 1) : output.runs.slice(1);
			return median(
				runs.map((run) =>
					stage === "total" ? run.ssa[key] + run.object[key] : run[stage][key],
				),
			);
		});
	const summary = (pass: "cold" | "warm") =>
		Object.fromEntries(
			(["ssa", "object", "total"] as const).map((stage) => [
				stage,
				Object.fromEntries(
					(["wallMs", "cpuMs", "mainThreadCpuMs"] as const).map((key) => {
						const values = pick(pass, stage, key);
						return [
							key,
							{
								median: median(values),
								min: Math.min(...values),
								max: Math.max(...values),
							},
						];
					}),
				),
			]),
		);
	const { runs: _runs, setupMs: _setup, ...workload } = outputs[0]!;
	return {
		argv,
		workload,
		budgetMs: 200,
		cold: summary("cold"),
		warm: summary("warm"),
		raw: outputs,
	};
}

const manifest = captureRunManifest("native-host", {
	legacyRevision,
	legacyTree: path.relative(repositoryRoot, tree),
	inputs,
	binaries: Object.fromEntries(
		Object.entries(binaries).map(([name, binary]) => [
			name,
			{
				...binary,
				build: {
					...binary.build,
					// The tail only matters for a failed build.
					stderrTail: binary.executable ? undefined : binary.build.stderrTail,
				},
			},
		]),
	),
	protocol: { pairs, noisePairs, rounds, launches, verifierRuns },
	indicative: true,
});
const data: Record<string, unknown> = {};
if (only.includes("startup")) {
	process.stdout.write("startup\n");
	data.startup = startup();
}
if (only.includes("encode")) {
	process.stdout.write("encode\n");
	data.encode = encode();
}
if (only.includes("typed-array")) {
	process.stdout.write("typed-array\n");
	data.typedArray = typedArray();
}
if (only.includes("verifier")) {
	process.stdout.write("verifier\n");
	data.verifier = verifier();
}
writeResult(manifest, data);
