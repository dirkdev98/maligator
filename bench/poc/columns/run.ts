import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { runCommand, type CommandRecord } from "../controls/command.ts";
import { readLegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import {
	captureRunManifest,
	pairedSummary,
	repositoryRoot,
	writeResult,
} from "../manifest.ts";
import { accesses, columnSource, columnTypes, operations } from "./kernel.ts";

const node = process.execPath;
const timeoutMs = 30_000;
const warmups = 12;
const timePrefix = ["/usr/bin/time", "-l"];
const digest = (data: Uint8Array | string) =>
	createHash("sha256").update(data).digest("hex");
const buildFlags = [
	"--target",
	"aarch64-apple-darwin",
	"--allocation",
	"linear-scan",
	"--workers",
	"0",
	"--persist",
	"off",
];
const hostOrders = [
	["maligator", "node", "bun"],
	["node", "bun", "maligator"],
	["bun", "maligator", "node"],
	["bun", "node", "maligator"],
	["maligator", "bun", "node"],
	["node", "maligator", "bun"],
] as const;
type Host = (typeof hostOrders)[number][number];

interface Output {
	readonly value?: number | string;
	readonly warmChecksum?: number;
	readonly checksum?: string;
	readonly functions?: number;
	readonly objectBytes?: number;
	readonly cpuUs?: number;
	readonly wallMs?: number;
	readonly encodeCpuUs?: number;
	readonly hashCpuUs?: number;
	readonly encodeMs?: number;
	readonly hashMs?: number;
}

function firstDiagnostic(record: CommandRecord): string {
	const lines = record.stderr.split("\n");
	return (
		lines.find((line) => /:\d+:\d+: /.test(line)) ??
		lines.find((line) => /^\w*Error: /.test(line)) ??
		(lines[0] || record.error || "no diagnostic")
	);
}

/** Each product must be built by the producer named in the run manifest. */
export function buildColumnProgram(
	id: string,
	entry: string,
	options: {
		readonly work: string;
		readonly cli: string;
		readonly pack: string;
		readonly compiler: string;
	},
) {
	const { work, cli, pack, compiler } = options;
	const executable = path.join(work, id);
	const traceFile = path.join(work, `${id}.json`);
	const record = runCommand(
		`build ${id}`,
		[
			node,
			cli,
			"build",
			entry,
			"-o",
			executable,
			"--pack",
			pack,
			"--store",
			path.join(work, "store"),
			"--trace",
			traceFile,
			"--trace-brief",
			...buildFlags,
		],
		{ timeoutMs, nice: true, keepOutput: 8192 },
	);
	const { stdout, stderr, ...command } = record;
	let evidence;
	if (record.status === 0) {
		const trace = JSON.parse(readFileSync(traceFile, "utf8")) as {
			details?: { producer?: unknown };
		};
		if (trace.details?.producer !== compiler || compiler === "unknown")
			throw new Error(
				`${id}: compiler producer differs from the run manifest (expected ${compiler}, got ${String(trace.details?.producer)})`,
			);
		evidence = {
			producer: compiler,
			executableSha256: digest(readFileSync(executable)),
			firstDiagnostic: undefined,
		};
	} else {
		evidence = { firstDiagnostic: firstDiagnostic(record), stdout, stderr };
	}
	return {
		id,
		entry,
		executable,
		build: { ...command, sourceSha256: digest(readFileSync(entry)), ...evidence },
	};
}

type Program = ReturnType<typeof buildColumnProgram>;
function run(
	host: Host,
	program: Program,
	args: ReadonlyArray<string>,
	bunPath: string | undefined,
) {
	const command =
		host === "maligator"
			? [program.executable]
			: [host === "node" ? node : bunPath!, program.entry];
	const record = runCommand(
		`${host} ${program.id}`,
		[...timePrefix, ...command, ...args],
		{ timeoutMs, nice: true },
	);
	const { status, signal, wallMs, stdout, stderr, error } = record;
	let output: Output | undefined;
	if (status === 0) {
		try {
			output = JSON.parse(stdout.trim()) as Output;
		} catch {
			// A process that does not return the oracle is ineligible for timing.
		}
	}
	const times = /([\d.]+) real\s+([\d.]+) user\s+([\d.]+) sys/.exec(stderr);
	const instructions = /(\d+)\s+instructions retired/.exec(stderr);
	return {
		host,
		status,
		signal,
		wallMs,
		output,
		...(times ? { processCpuMs: (Number(times[2]) + Number(times[3])) * 1000 } : {}),
		...(instructions ? { retiredInstructions: Number(instructions[1]) } : {}),
		...(output ? {} : { stdout, stderr, error }),
	};
}

type Sample = ReturnType<typeof run>;
type Oracle = (output: Output) => unknown;
const checked = (samples: ReadonlyArray<Sample>, oracle: Oracle): boolean =>
	samples.length > 0 &&
	samples.every(
		({ output }) =>
			output !== undefined &&
			JSON.stringify(oracle(output)) === JSON.stringify(oracle(samples[0]!.output ?? {})),
	);

function collectSamples(
	program: Program,
	args: ReadonlyArray<string>,
	index: number,
	bunPath: string | undefined,
) {
	return hostOrders[index % hostOrders.length]!.filter(
		(host) =>
			(host !== "bun" || bunPath !== undefined) &&
			(host !== "maligator" || program.build.status === 0),
	).map((host) => run(host, program, args, bunPath));
}

function summary(values: ReadonlyArray<number>) {
	const { pairs, medianDelta, low, high } = pairedSummary(
		values.map(() => 0),
		values,
	);
	return { pairs, median: medianDelta, low, high };
}

function ratio(numerator: ReadonlyArray<number>, denominator: ReadonlyArray<number>) {
	return summary(numerator.map((value, index) => value / denominator[index]!));
}

function metrics(
	rounds: ReadonlyArray<ReadonlyArray<Sample>>,
	field: keyof Output,
	units: number,
) {
	const series = (host: Host) =>
		rounds.map((round) => {
			const value = round.find((sample) => sample.host === host)?.output?.[field];
			return typeof value === "number" && value > 0 ? (value * 1000) / units : undefined;
		});
	const rows = hostOrders[0].flatMap((host) => {
		const values = series(host);
		return values.length > 0 && values.every((value) => value !== undefined)
			? [[host, values] as const]
			: [];
	});
	const raw = Object.fromEntries(rows);
	return {
		cpuNsPerUnit: Object.fromEntries(
			rows.map(([host, samples]) => [host, summary(samples)]),
		),
		maligatorToNode:
			raw.maligator && raw.node ? ratio(raw.maligator, raw.node) : undefined,
		maligatorToBun: raw.maligator && raw.bun ? ratio(raw.maligator, raw.bun) : undefined,
		raw,
	};
}

const valueOf: Oracle = ({ value, warmChecksum }) => ({ value, warmChecksum });
const batchOf: Oracle = ({ checksum, functions, objectBytes }) => ({
	checksum,
	functions,
	objectBytes,
});

function argsFor(size: { length: number; passes: number }, screen: boolean) {
	return [
		String(size.length),
		String(screen ? 1 : size.passes),
		String(screen ? 0 : warmups),
	];
}

function collectStats(program: Program, args: ReadonlyArray<string>, elements: number) {
	const env = { MAL_GC_STATS: "1", MAL_GC_AT_EXIT: "1", MAL_PERF_STATS: "1" };
	const sample = (passes: string) => {
		const record = runCommand(
			`stats ${program.id}`,
			[program.executable, args[0]!, passes, args[2]!],
			{ env, timeoutMs, nice: true },
		);
		const allocatedBytes = /\[gc-stats\][^\n]*\ballocated_bytes=(\d+)/.exec(
			record.stderr,
		)?.[1];
		const stats = record.stderr.split("\n").filter((line) => /^\[perf[-\]]/.test(line));
		return {
			argv: record.argv,
			status: record.status,
			output: record.stdout.trim(),
			...(allocatedBytes ? { allocatedBytes: Number(allocatedBytes) } : {}),
			stats,
			...(record.status === 0 ? {} : { stderr: record.stderr }),
		};
	};
	const zero = sample("0");
	const measured = sample(args[1]!);
	const bytesPerIteration =
		zero.allocatedBytes !== undefined &&
		measured.allocatedBytes !== undefined &&
		zero.status === 0 &&
		measured.status === 0
			? (measured.allocatedBytes - zero.allocatedBytes) / elements
			: undefined;
	return { env, zero, measured, bytesPerIteration };
}

function main() {
	const { values } = parseArgs({
		options: {
			pack: { type: "string" },
			pairs: { type: "string", default: "6" },
			plan: { type: "string" },
			screen: { type: "boolean" },
		},
	});
	const pairs = Number(values.pairs);
	if (!Number.isSafeInteger(pairs) || pairs < 2 || pairs > 12)
		throw new Error("--pairs must be an integer from 2 to 12");

	const encoder = path.join(repositoryRoot, "bench/poc/selfhost/encode.ts");
	const graphFile = path.join(
		repositoryRoot,
		"bench/poc/fixtures/legacy-graph/graph.json",
	);
	const cli = path.join(repositoryRoot, "src/driver/cli.ts");
	const sizes = readLegacyGraph(graphFile).functions.instructions;
	const sizeJson = JSON.stringify(sizes);
	const columnCases = columnTypes.flatMap((type) =>
		operations.flatMap((operation) =>
			accesses.map((access) => ({
				id: `${type.name}-${operation}-${access}`,
				type: type.name,
				operation,
				access,
				source: columnSource(type, operation, access),
				sizes: [
					{ length: 4096, bytes: 4096 * type.bytes, passes: 1024 },
					{ length: (24 * 1024 ** 2) / type.bytes, bytes: 24 * 1024 ** 2, passes: 1 },
				],
			})),
		),
	);
	const packFlag = values.pack ?? process.env.MALIGATOR_DRIVER_PACK;
	const lifecycleCases = ["detach", "resize"];
	if (values.plan !== undefined) {
		if (values.plan !== "json") throw new Error("use --plan=json");
		console.log(
			JSON.stringify(
				{
					pack: packFlag,
					buildFlags,
					pairs: values.screen ? 0 : pairs,
					warmups: values.screen ? 0 : warmups,
					timeoutMs,
					screen:
						"One pass per length and host, no warmup. Encoder and buffer cases run once.",
					columnCases: columnCases.map(({ id, sizes }) => ({ id, sizes })),
					lifecycleCases,
					encoder: { entry: encoder, graphFile, records: sizes.length },
				},
				null,
				2,
			),
		);
		process.exit(0);
	}
	if (!packFlag)
		throw new Error("--pack <pack.json> or MALIGATOR_DRIVER_PACK is required");
	if (process.platform !== "darwin" || process.arch !== "arm64")
		throw new Error("this comparison needs Apple arm64 and Darwin's /usr/bin/time -l");

	const pack = path.resolve(packFlag);
	const bun = runCommand("Bun version", ["bun", "--version"], { timeoutMs });
	const bunFound = bun.status === 0;
	if (!bunFound && !bun.error?.includes("ENOENT"))
		throw new Error(bun.stderr || bun.error);
	const bunPath = bunFound
		? runCommand("Bun executable", ["/usr/bin/which", "bun"], { timeoutMs }).stdout.trim()
		: "";
	const l2 = runCommand(
		"host L2 sizes",
		["/usr/sbin/sysctl", "hw.perflevel0.l2cachesize", "hw.perflevel1.l2cachesize"],
		{ timeoutMs },
	);
	const manifest = captureRunManifest(
		"selfhost",
		{
			comparison: "typed-array columns and self-hosted encoder",
			indicative: true,
			screen: values.screen ?? false,
			pairs: values.screen ? 0 : pairs,
			warmups,
			metric:
				"process CPU sampled around the work; whole-process retired instructions and wall time are retained separately",
		},
		{ pack },
	);
	const workRoot = path.join(repositoryRoot, ".cache/poc/columns");
	mkdirSync(workRoot, { recursive: true });
	const work = mkdtempSync(path.join(workRoot, "run-"));

	const program = (id: string, entry: string) =>
		buildColumnProgram(id, entry, { work, cli, pack, compiler: manifest.compiler });

	const collect = (target: Program, args: ReadonlyArray<string>, index: number) =>
		collectSamples(target, args, index, bunFound ? bunPath || "bun" : undefined);

	try {
		const sizesFile = path.join(work, "instructions.json");
		writeFileSync(sizesFile, sizeJson);
		const programs = new Map(
			columnCases.map(({ id, source }) => {
				const entry = path.join(work, `${id}.mjs`);
				writeFileSync(entry, source);
				return [id, program(id, entry)] as const;
			}),
		);
		const encoderProgram = program("encode", encoder);
		const lifecyclePrograms = lifecycleCases.map((id) =>
			program(id, path.join(import.meta.dirname, `${id}.js`)),
		);
		const revision = runCommand("compiler revision", ["git", "rev-parse", "HEAD"]);
		if (revision.status !== 0 || revision.stdout.trim() !== manifest.revision)
			throw new Error("compiler revision differs from the run manifest");
		const lifecycle = lifecyclePrograms.map((target) => {
			const { id } = target;
			const samples = collect(target, [], 0);
			const parity = checked(samples, (output) => output);
			console.log(
				`${id}: ${target.build.status === 0 ? (parity ? "parity" : "mismatch") : target.build.firstDiagnostic}`,
			);
			return { id, build: target.build, samples, parity };
		});

		const columns = [];
		for (const type of columnTypes) {
			for (const operation of operations) {
				const group = columnCases.filter(
					(item) => item.type === type.name && item.operation === operation,
				);
				for (const size of group[0]!.sizes) {
					const entries = group.map((item) => {
						const target = programs.get(item.id)!;
						const screen = collect(target, argsFor(size, true), 0);
						const parity =
							checked(screen, valueOf) &&
							screen.every((sample) => sample.output?.value !== undefined);
						const measurable = parity && target.build.status === 0 && !values.screen;
						return { item, target, parity, measurable, screen, rounds: [] as Sample[][] };
					});
					const screenParity = checked(
						entries.flatMap(({ screen }) => screen),
						valueOf,
					);
					for (let index = 0; index < pairs; index++) {
						for (let offset = 0; offset < entries.length; offset++) {
							const entry = entries[(index + offset) % entries.length]!;
							if (screenParity && entry.measurable)
								entry.rounds.push(collect(entry.target, argsFor(size, false), index));
						}
					}
					const elements = size.length * size.passes;
					const kernels = entries.map(({ item, target, screen, parity, rounds }) => {
						const sampleParity =
							rounds.every((round) => checked(round, valueOf)) &&
							checked(rounds.flat(), valueOf);
						const valid =
							sampleParity &&
							rounds
								.flat()
								.every(
									({ output }) =>
										typeof output?.value !== "undefined" &&
										typeof output.cpuUs === "number" &&
										Number.isFinite(output.cpuUs) &&
										output.cpuUs > 0,
								);
						const stats = valid
							? collectStats(target, argsFor(size, false), elements)
							: undefined;
						return {
							id: item.id,
							access: item.access,
							screen,
							parity,
							rounds,
							sampleParity,
							valid,
							screenArgs: argsFor(size, true),
							measuredArgs: argsFor(size, false),
							...(valid ? { metrics: metrics(rounds, "cpuUs", elements), stats } : {}),
						};
					});
					const groupRounds = kernels.flatMap(({ rounds }) => rounds.flat());
					const sameOutput =
						screenParity && (values.screen || checked(groupRounds, valueOf));
					const local = sameOutput ? kernels[0]?.metrics?.raw.maligator : undefined;
					const comparedToLocal = local
						? Object.fromEntries(
								kernels.slice(1).flatMap((kernel) => {
									const series = kernel.metrics?.raw.maligator;
									return series ? [[kernel.access, ratio(series, local)]] : [];
								}),
							)
						: undefined;
					columns.push({
						type: type.name,
						operation,
						size,
						sameOutput,
						kernels,
						comparedToLocal,
					});
					console.log(
						`${type.name} ${operation} ${size.length}: ${kernels
							.map(
								(kernel) =>
									`${kernel.access} ${kernel.metrics?.raw.maligator ? "measured" : kernel.parity ? "screened" : "mismatch"}`,
							)
							.join(", ")}`,
					);
				}
			}
		}

		const encoderScreen = collect(encoderProgram, [sizesFile], 0);
		const encoderParity =
			checked(encoderScreen, batchOf) &&
			encoderScreen.every(
				({ output }) =>
					typeof output?.checksum === "string" && output.functions === sizes.length,
			);
		const encoderRounds =
			encoderParity && encoderProgram.build.status === 0 && !values.screen
				? Array.from({ length: pairs }, (_, index) =>
						collect(encoderProgram, [sizesFile], index),
					)
				: [];
		const encoderSampleParity = checked(
			[...encoderScreen, ...encoderRounds.flat()],
			batchOf,
		);
		writeResult(manifest, {
			bun: { version: bun, executable: bunPath },
			l2,
			protocol: {
				buildFlags,
				timePrefix,
				node,
				nice: 15,
				timeoutMs,
				hostOrders,
				warmups,
				interval: "95% bootstrap interval for the median, resampling aligned rounds",
				counters:
					"Managed bytes are estimated by subtracting a zero-pass process with the same setup. Allocation events, generic element helpers and boxing are only measurable if the pack exports those counters.",
			},
			builds: [...programs.values()].map(({ build }) => build),
			lifecycle,
			columns,
			encoder: {
				build: encoderProgram.build,
				args: [sizesFile],
				input: { graphFile, sha256: digest(sizeJson), records: sizes.length },
				screen: encoderScreen,
				parity: encoderParity,
				sampleParity: encoderSampleParity,
				rounds: encoderRounds,
				...(encoderSampleParity && encoderRounds.length > 0
					? {
							encode: metrics(encoderRounds, "encodeCpuUs", sizes.length),
							hash: metrics(encoderRounds, "hashCpuUs", sizes.length),
						}
					: {}),
			},
		});
		const blocked = [...programs.values(), encoderProgram].filter(
			({ build }) => build.status !== 0,
		);
		for (const { id, build } of blocked) console.error(`${id}: ${build.firstDiagnostic}`);
		if (
			blocked.length > 0 ||
			!encoderParity ||
			!encoderSampleParity ||
			lifecycle.some(({ parity, build }) => !parity || build.status !== 0) ||
			columns.some(
				({ sameOutput, kernels }) =>
					!sameOutput ||
					kernels.some(({ parity, valid }) => !parity || (!values.screen && !valid)),
			)
		)
			process.exitCode = 1;
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (import.meta.main) main();
