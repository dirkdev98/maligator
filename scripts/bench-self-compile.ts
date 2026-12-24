import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { driverPath } from "../bench/poc/scaling/harness.ts";
import { RUNTIME_PACK_OVERRIDE, SOURCE_ROOT_OVERRIDE } from "../src/application-build.ts";
import { RELEASED_SOURCE_ROOT } from "../src/driver/identity.ts";
import { nativeRustTarget } from "../src/toolchain.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const entry = path.join(repositoryRoot, "src/index.ts");

interface SelfCompileSample {
	readonly wallMs: number;
	/** Of the compiler and the threads in its process; only macOS reports it. */
	readonly peakRssBytes?: number;
}

export interface SelfCompileMetrics {
	readonly world: "closed";
	readonly runs: number;
	/** Median wall time of the compiled CLI building itself. */
	readonly maligatorMs: number;
	/** Median wall time of the same build by the CLI on Node.js. */
	readonly nodeMs: number;
	readonly ratio: number;
	readonly maligatorPeakRssBytes?: number;
	readonly nodePeakRssBytes?: number;
	readonly binaryBytes: number;
	/** The SHA-256 of the executable that every build of the run produced. */
	readonly digest: string;
	readonly samples: Readonly<Record<"maligator" | "node", Array<SelfCompileSample>>>;
	readonly platform: string;
	readonly arch: string;
	readonly nodeVersion: string;
}

function median(values: ReadonlyArray<number>): number {
	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 === 0
		? (sorted[middle - 1]! + sorted[middle]!) / 2
		: sorted[middle]!;
}

/** The runtime pack that builds of this host link, which the CLI on Node.js finds itself. */
function runtimePack(environment: NodeJS.ProcessEnv): string {
	const target = nativeRustTarget(process.platform, process.arch);
	if (target === undefined)
		throw new Error(`no native builds on ${process.platform} ${process.arch}`);
	const script = path.join(repositoryRoot, "src/runtime-pack/prepare.ts");
	const output = execFileSync(process.execPath, [script, "--target", target], {
		encoding: "utf8",
		env: environment,
		stdio: ["ignore", "pipe", "inherit"],
	});
	return output.trim().split("\n").at(-1)!;
}

/**
 * Measures the CLI building itself from its sources, as a release does: on Node.js, and
 * as the executable that build produces. Every build starts without a compiler store,
 * and has to produce the same bytes.
 */
export function benchSelfCompile(
	runs: number,
	cacheDirectory: string | undefined,
	onDetail: (detail: string) => void,
): SelfCompileMetrics {
	const root = mkdtempSync(path.join(os.tmpdir(), "mal-self-compile-"));
	try {
		const project = path.join(root, "project");
		mkdirSync(project);
		writeFileSync(path.join(project, "package.json"), "{}\n");
		const inherited = {
			...process.env,
			...(cacheDirectory === undefined ? {} : { MALIGATOR_CACHE_DIR: cacheDirectory }),
		};
		onDetail("preparing the runtime pack");
		const environment = {
			...inherited,
			[RUNTIME_PACK_OVERRIDE]: runtimePack(inherited),
			[SOURCE_ROOT_OVERRIDE]: RELEASED_SOURCE_ROOT,
		};
		const compiled = driverPath(path.join(root, "installation"), "maligator");
		const commands = {
			maligator: [compiled],
			node: [process.execPath, entry],
		} as const;
		const build = (subject: keyof typeof commands) => {
			const command = [
				...(process.platform === "darwin" ? ["/usr/bin/time", "-l"] : []),
				...commands[subject],
				"build",
				entry,
				"--production",
				"--name",
				"maligator",
				"--no-cache",
			];
			const startedAt = performance.now();
			const result = spawnSync(command[0]!, command.slice(1), {
				cwd: project,
				encoding: "utf8",
				env: environment,
			});
			const wallMs = performance.now() - startedAt;
			if (result.status !== 0)
				throw new Error(
					`the ${subject} build of the CLI failed (${result.signal ?? result.status}):\n${result.stderr}`,
				);
			const output = result.stdout.trim();
			const peak = /([0-9]+)\s+maximum resident set size/.exec(result.stderr)?.[1];
			const sample: SelfCompileSample = {
				wallMs,
				...(peak === undefined ? {} : { peakRssBytes: Number(peak) }),
			};
			return {
				output,
				digest: createHash("sha256").update(readFileSync(output)).digest("hex"),
				sample,
			};
		};
		onDetail("building the CLI");
		const { output, digest } = build("node");
		const binaryBytes = statSync(output).size;
		copyFileSync(output, compiled);
		const measure = (subject: keyof typeof commands) => {
			const built = build(subject);
			if (built.digest !== digest)
				throw new Error(`the ${subject} build of the CLI produced another executable`);
			return built.sample;
		};
		onDetail("warmup");
		measure("maligator");
		const samples: SelfCompileMetrics["samples"] = { maligator: [], node: [] };
		for (let run = 0; run < runs; run++) {
			onDetail(`sample ${run + 1}/${runs}`);
			const order = ["maligator", "node"] as const;
			for (const subject of run % 2 === 0 ? order : order.toReversed())
				samples[subject].push(measure(subject));
		}
		const wall = (subject: keyof typeof commands) =>
			median(samples[subject].map(({ wallMs }) => wallMs));
		const peakRss = (subject: keyof typeof commands) => {
			const values = samples[subject].flatMap(({ peakRssBytes }) => peakRssBytes ?? []);
			return values.length === 0 ? undefined : median(values);
		};
		const maligatorMs = wall("maligator");
		const nodeMs = wall("node");
		const maligatorPeakRssBytes = peakRss("maligator");
		const nodePeakRssBytes = peakRss("node");
		return {
			world: "closed",
			runs,
			maligatorMs,
			nodeMs,
			ratio: maligatorMs / nodeMs,
			...(maligatorPeakRssBytes === undefined ? {} : { maligatorPeakRssBytes }),
			...(nodePeakRssBytes === undefined ? {} : { nodePeakRssBytes }),
			binaryBytes,
			digest,
			samples,
			platform: process.platform,
			arch: process.arch,
			nodeVersion: process.version,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
