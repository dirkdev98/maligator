import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * The pinned context of one PoC measurement. Every result file embeds it, so a
 * number can be traced to the exact revision, host and toolchain that produced it.
 */
export interface RunManifest {
	readonly experiment: string;
	readonly command: ReadonlyArray<string>;
	readonly startedAt: string;
	readonly revision: string;
	/** Uncommitted paths at capture time; a dirty tree weakens the revision pin. */
	readonly dirty: ReadonlyArray<string>;
	readonly host: {
		readonly platform: NodeJS.Platform;
		readonly arch: string;
		readonly os: string;
		readonly cpu: string;
		readonly cores: number;
		readonly performanceCores?: number;
		readonly memoryBytes: number;
		readonly power?: string;
		readonly load: ReadonlyArray<number>;
	};
	readonly node: string;
	readonly sdk?: { readonly version: string; readonly path: string };
	readonly linker?: { readonly path: string; readonly version: string };
	readonly cacheRoot?: string;
	readonly extra: Readonly<Record<string, unknown>>;
}

export const repositoryRoot = path.resolve(import.meta.dirname, "../..");

function run(tool: string, args: ReadonlyArray<string>): string | undefined {
	try {
		return execFileSync(tool, args, {
			cwd: repositoryRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch {
		return undefined;
	}
}

function darwinToolchain(): Pick<RunManifest, "sdk" | "linker"> {
	if (process.platform !== "darwin") return {};
	const sdkPath = run("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-path"]);
	const sdkVersion = run("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-version"]);
	const ld = run("/usr/bin/xcrun", ["--sdk", "macosx", "--find", "ld"]);
	const ldVersion =
		ld === undefined
			? undefined
			: execFileSync(ld, ["-v"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
					.split("\n")[0]
					?.trim();
	return {
		...(sdkPath && sdkVersion ? { sdk: { version: sdkVersion, path: sdkPath } } : {}),
		...(ld ? { linker: { path: ld, version: ldVersion ?? "unknown" } } : {}),
	};
}

export function captureRunManifest(
	experiment: string,
	extra: Record<string, unknown> = {},
): RunManifest {
	const performanceCores =
		process.platform === "darwin"
			? Number(run("/usr/sbin/sysctl", ["-n", "hw.perflevel0.physicalcpu"]))
			: undefined;
	const power =
		process.platform === "darwin"
			? run("/usr/bin/pmset", ["-g", "batt"])?.split("\n")[0]
			: undefined;
	return {
		experiment,
		command: [process.execPath, ...process.execArgv, ...process.argv.slice(1)],
		startedAt: new Date().toISOString(),
		revision: run("git", ["rev-parse", "HEAD"]) ?? "unknown",
		dirty: (run("git", ["status", "--porcelain"]) ?? "")
			.split("\n")
			.filter((line) => line.length > 0),
		host: {
			platform: process.platform,
			arch: process.arch,
			os: `${os.type()} ${os.release()}`,
			cpu: os.cpus()[0]?.model ?? "unknown",
			cores: os.availableParallelism(),
			...(performanceCores !== undefined && Number.isFinite(performanceCores)
				? { performanceCores }
				: {}),
			memoryBytes: os.totalmem(),
			...(power === undefined ? {} : { power }),
			load: os.loadavg(),
		},
		node: process.version,
		...darwinToolchain(),
		...(process.env.MALIGATOR_CACHE_DIR === undefined
			? {}
			: { cacheRoot: process.env.MALIGATOR_CACHE_DIR }),
		extra,
	};
}

/**
 * Writes one raw result under `bench/poc/results/<experiment>/` and prints its path.
 * Results are committed evidence, so the file name orders runs by start time.
 */
export function writeResult(manifest: RunManifest, data: unknown): string {
	const directory = path.join(
		repositoryRoot,
		"bench",
		"poc",
		"results",
		manifest.experiment,
	);
	mkdirSync(directory, { recursive: true });
	const stamp = manifest.startedAt.replaceAll(":", "-").replace(/\.\d+Z$/, "Z");
	const file = path.join(
		directory,
		`${stamp}-${manifest.host.platform}-${manifest.host.arch}.json`,
	);
	writeFileSync(file, `${JSON.stringify({ manifest, data }, null, "\t")}\n`, {
		flag: "wx",
	});
	process.stdout.write(`result: ${path.relative(repositoryRoot, file)}\n`);
	return file;
}

/** Paired summary of alternating A/B timings: median difference and a bootstrap 95% interval. */
export function pairedSummary(
	baseline: ReadonlyArray<number>,
	candidate: ReadonlyArray<number>,
	resamples = 10_000,
): { pairs: number; medianDelta: number; low: number; high: number } {
	if (baseline.length !== candidate.length || baseline.length === 0) {
		throw new Error("paired summary needs equal, non-empty series");
	}
	const deltas = candidate.map((value, index) => value - baseline[index]!);
	const median = (values: ReadonlyArray<number>) => {
		const sorted = [...values].sort((left, right) => left - right);
		const middle = sorted.length >> 1;
		return sorted.length % 2 === 1
			? sorted[middle]!
			: (sorted[middle - 1]! + sorted[middle]!) / 2;
	};
	// A fixed seed keeps the interval reproducible from the committed raw series.
	let state = 0x9e3779b9;
	const random = () => {
		state = (Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x297a2d39) >>> 0;
		return state / 4294967296;
	};
	const medians: Array<number> = [];
	for (let round = 0; round < resamples; round++) {
		const sample = deltas.map(() => deltas[Math.floor(random() * deltas.length)]!);
		medians.push(median(sample));
	}
	medians.sort((left, right) => left - right);
	return {
		pairs: deltas.length,
		medianDelta: median(deltas),
		low: medians[Math.floor(resamples * 0.025)]!,
		high: medians[Math.floor(resamples * 0.975)]!,
	};
}
