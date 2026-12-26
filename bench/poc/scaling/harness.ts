import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { pinnedLinker } from "#driver/linker";
import { readHead } from "../../../src/driver/build.ts";
import type { StoredHead } from "../../../src/driver/build.ts";
import type {
	FamilyTrace,
	JobSpan,
	StageSpan,
	ToolLaunch,
	WorkerLaunch,
} from "../../../src/driver/trace.ts";
import { LINKER_EXECUTABLE } from "../../../src/linker-release.ts";
import { Store } from "../../../src/store/store.ts";
import { repositoryRoot } from "../manifest.ts";

/** Helpers the scaling and restart experiments share: fresh CLI builds and the Node oracle. */

export const cli = path.join(repositoryRoot, "src/driver/cli.ts");

export interface CpuSample {
	readonly userUs: number;
	readonly systemUs: number;
}

/** The parts of a `--trace` document the experiments read. */
export interface TraceDocument {
	readonly ok: boolean;
	readonly argv?: ReadonlyArray<string>;
	readonly mode?: string;
	readonly product?: {
		readonly path: string;
		readonly digest: string;
		readonly size: number;
	};
	readonly diagnostics?: ReadonlyArray<unknown>;
	readonly error?: string;
	readonly timings: Record<string, number | undefined>;
	readonly cpu: Record<string, CpuSample>;
	readonly coordinatorCpu: Record<string, CpuSample>;
	readonly resources: {
		readonly userCPUTime: number;
		readonly systemCPUTime: number;
		readonly maxRSS: number;
	};
	readonly stages: ReadonlyArray<StageSpan>;
	readonly counters: Record<string, number>;
	readonly launches: ReadonlyArray<ToolLaunch>;
	readonly workerThreads: ReadonlyArray<WorkerLaunch>;
	readonly jobs: ReadonlyArray<JobSpan>;
	readonly families: ReadonlyArray<FamilyTrace>;
	readonly details: Record<string, unknown>;
}

export interface BuildRequest {
	readonly entry: string;
	readonly output: string;
	readonly store: string;
	readonly pack: string;
	readonly traceFile: string;
	readonly args?: ReadonlyArray<string>;
	/** A compiled driver executable to run instead of `src/driver/cli.ts` on Node. */
	readonly driver?: string;
}

/**
 * Where to put a compiled driver named `name` under `root`, laid out as an installation,
 * since it runs the linker that ships beside it.
 */
export function driverPath(root: string, name: string): string {
	const linker = path.join(root, "libexec", LINKER_EXECUTABLE);
	for (const directory of ["bin", "libexec"])
		mkdirSync(path.join(root, directory), { recursive: true });
	const target = pinnedLinker().path;
	try {
		symlinkSync(target, linker);
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code !== "EEXIST" || readlinkSync(linker) !== target) throw error;
	}
	return path.join(root, "bin", name);
}

/** The command and leading arguments that start the driver of `request`. */
export function driverCommand(
	request: Pick<BuildRequest, "driver">,
): [string, Array<string>] {
	return request.driver === undefined ? [process.execPath, [cli]] : [request.driver, []];
}

export interface CliBuild {
	readonly status: number | null;
	readonly stderr: string;
	/** Wall time of the whole CLI process, as a caller sees it. */
	readonly wallMs: number;
	readonly trace: TraceDocument | undefined;
}

/** Runs one build in a new CLI process, so nothing survives from an earlier build but the store. */
export function cliBuild(request: BuildRequest): CliBuild {
	rmSync(request.traceFile, { force: true });
	const started = performance.now();
	const [command, prefix] = driverCommand(request);
	const result = spawnSync(
		command,
		[
			...prefix,
			"build",
			request.entry,
			"-o",
			request.output,
			"--pack",
			request.pack,
			"--store",
			request.store,
			"--trace",
			request.traceFile,
			...(request.args ?? []),
		],
		{ encoding: "utf8" },
	);
	const wallMs = performance.now() - started;
	const trace = existsSync(request.traceFile)
		? (JSON.parse(readFileSync(request.traceFile, "utf8")) as TraceDocument)
		: undefined;
	return { status: result.status, stderr: result.stderr, wallMs, trace };
}

/** Fails loudly: an experiment that measures a failed build measures nothing. */
export function requireBuild(label: string, build: CliBuild): TraceDocument {
	if (build.status !== 0 || !build.trace?.ok) {
		throw new Error(`${label}: build failed (${build.status}):\n${build.stderr}`);
	}
	// Jobs and the coordinator find the inputs of a family with the same function, so
	// every output that a build has to refuse is a defect in what they give it.
	if (build.trace.counters.rejectedOutputs !== 0)
		throw new Error(
			`${label}: ${build.trace.counters.rejectedOutputs} families were emitted from other inputs than the build keys`,
		);
	return build.trace;
}

/** What the next build loads for the one product that the store at `root` holds. */
export function storedHead(root: string): StoredHead {
	const directory = path.join(root, "records", "product");
	const [file, ...others] = readdirSync(directory);
	if (file === undefined || others.length > 0)
		throw new Error(`${root}: expected one product record`);
	const stored = readHead(new Store(root), path.basename(file, ".json"));
	if (stored === undefined)
		throw new Error(`${root}: ${file} and its graph make no product head`);
	return stored;
}

/** The prepared runtime pack: `--pack`, then `$MALIGATOR_DRIVER_PACK`, else prepared now. */
export function resolvePack(value: string | undefined): string {
	const pack =
		value ??
		process.env.MALIGATOR_DRIVER_PACK ??
		spawnSync(
			process.execPath,
			[path.join(repositoryRoot, "src/runtime-pack/prepare.ts")],
			{
				encoding: "utf8",
				stdio: ["ignore", "pipe", "inherit"],
			},
		)
			.stdout.trim()
			.split("\n")
			.at(-1);
	if (!pack) throw new Error("runtime pack preparation printed no pack.json");
	return pack;
}

export interface Expected {
	readonly args: ReadonlyArray<string>;
	readonly stdout: string;
	readonly status: number | null;
}

export function oracle(
	entry: string,
	inputs: ReadonlyArray<ReadonlyArray<string>>,
): Array<Expected> {
	return inputs.map((args) => {
		const result = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8" });
		return { args, stdout: result.stdout, status: result.status };
	});
}

export function matchesOracle(
	executable: string,
	expected: ReadonlyArray<Expected>,
): {
	ok: boolean;
	mismatches: Array<Expected & { actual: string; actualStatus: number | null }>;
} {
	const mismatches = expected.flatMap((entry) => {
		const result = spawnSync(executable, [...entry.args], { encoding: "utf8" });
		return result.stdout === entry.stdout && result.status === entry.status
			? []
			: [{ ...entry, actual: result.stdout, actualStatus: result.status }];
	});
	return { ok: mismatches.length === 0, mismatches };
}

/**
 * A scratch directory in the OS temporary directory; callers remove it in `finally`.
 * Its path is the real one, which the driver reports: macOS links its temporary directory.
 */
export function scratchDirectory(prefix: string): string {
	return mkdtempSync(path.join(realpathSync(tmpdir()), `mal-poc-${prefix}-`));
}

export function median(values: ReadonlyArray<number>): number {
	if (values.length === 0) return Number.NaN;
	const sorted = [...values].sort((left, right) => left - right);
	const middle = sorted.length >> 1;
	return sorted.length % 2 === 1
		? sorted[middle]!
		: (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function percentile(values: ReadonlyArray<number>, fraction: number): number {
	if (values.length === 0) return Number.NaN;
	const sorted = [...values].sort((left, right) => left - right);
	return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)]!;
}

export function cpuMs(sample: CpuSample | undefined): number {
	return sample === undefined ? Number.NaN : (sample.userUs + sample.systemUs) / 1000;
}

export function round(value: number, digits = 1): number {
	const scale = 10 ** digits;
	return Math.round(value * scale) / scale;
}

export function numberList(value: string): Array<number> {
	return value.split(",").map((item) => {
		const parsed = Number(item);
		if (!Number.isFinite(parsed))
			throw new Error(`not a number: ${JSON.stringify(item)}`);
		return parsed;
	});
}

/** One JSON line a `watch` process prints. */
export interface WatchMessage {
	readonly type: string;
	readonly generation?: number;
	readonly ok?: boolean;
	readonly mode?: string;
	readonly publishedAt?: number;
	readonly trigger?: {
		readonly reason: string;
		readonly firstEventAt: number;
		readonly events: ReadonlyArray<string>;
	};
	readonly counters?: Record<string, number>;
	readonly rejectedReplies?: ReadonlyArray<{ readonly reason: string }>;
	readonly diagnostics?: ReadonlyArray<unknown>;
	readonly command?: string;
	readonly [key: string]: unknown;
}

/** Drives a resident `watch` process through its JSON lines and stdin commands. */
export class WatchProcess {
	readonly #child: ReturnType<typeof spawn>;
	readonly #measured: boolean;
	readonly #messages: Array<WatchMessage> = [];
	readonly #waiters: Array<() => void> = [];
	#stderr = "";
	#exited: Promise<number | null>;

	constructor(
		request: Omit<BuildRequest, "traceFile"> & {
			nodeCli?: string;
			measureResources?: boolean;
		},
	) {
		const [command, prefix] =
			request.nodeCli === undefined
				? driverCommand(request)
				: [process.execPath, [request.nodeCli]];
		const measured = (this.#measured = request.measureResources === true);
		this.#child = spawn(
			measured ? "/usr/bin/time" : command,
			[
				...(measured ? ["-lp", command] : []),
				...prefix,
				"watch",
				request.entry,
				"-o",
				request.output,
				"--pack",
				request.pack,
				"--store",
				request.store,
				...(request.args ?? []),
			],
			{ stdio: ["pipe", "pipe", "pipe"], detached: measured },
		);
		createInterface({ input: this.#child.stdout! }).on("line", (line) => {
			this.#messages.push(JSON.parse(line) as WatchMessage);
			for (const wake of this.#waiters.splice(0)) wake();
		});
		this.#child.stderr!.on("data", (chunk: Buffer) => {
			this.#stderr += chunk.toString();
		});
		this.#exited = new Promise((resolve) => {
			this.#child.on("close", (code) => {
				resolve(code);
				for (const wake of this.#waiters.splice(0)) wake();
			});
		});
	}

	get stderr(): string {
		return this.#stderr;
	}

	get exitCode(): number | null {
		return this.#child.exitCode;
	}

	/** The process to measure; `/usr/bin/time` when the request measures resources. */
	get pid(): number {
		return this.#child.pid!;
	}

	get messages(): ReadonlyArray<WatchMessage> {
		return this.#messages;
	}

	/**
	 * Makes an edit of several files while the watcher stands still, so that it finds all of
	 * them at once however long the writes take.
	 */
	hold<T>(edit: () => T): T {
		this.#child.kill("SIGSTOP");
		try {
			return edit();
		} finally {
			this.#child.kill("SIGCONT");
		}
	}

	/** Resolves with the first message after `after` (an index into `messages`) that matches. */
	async next(
		match: (message: WatchMessage) => boolean,
		after: number,
		timeoutMs: number,
	): Promise<WatchMessage | undefined> {
		const deadline = performance.now() + timeoutMs;
		for (;;) {
			const found = this.#messages.slice(after).find(match);
			if (found) return found;
			const remaining = deadline - performance.now();
			if (remaining <= 0 || this.#child.exitCode !== null) return undefined;
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, remaining);
				this.#waiters.push(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		}
	}

	/** The next build report, failing with the process's stderr if none arrives in time. */
	async build(after: number, timeoutMs = 30_000): Promise<WatchMessage> {
		const report = await this.next(
			(message) => message.type === "build",
			after,
			timeoutMs,
		);
		if (!report)
			throw new Error(`no build report within ${timeoutMs} ms:\n${this.#stderr}`);
		return report;
	}

	async command(command: string): Promise<void> {
		const after = this.#messages.length;
		this.#child.stdin!.write(`${command}\n`);
		const ack = await this.next(
			(message) => message.type === "ack" && message.command === command,
			after,
			10_000,
		);
		if (!ack) throw new Error(`watch did not acknowledge ${command}:\n${this.#stderr}`);
	}

	async quit(timeoutMs?: number): Promise<number | null> {
		if (
			this.#child.exitCode === null &&
			this.#child.signalCode === null &&
			!this.#child.stdin!.destroyed
		)
			this.#child.stdin!.end("quit\n");
		const timer =
			timeoutMs === undefined
				? undefined
				: setTimeout(() => {
						if (this.#child.exitCode !== null || this.#child.signalCode !== null) return;
						if (this.#measured && this.#child.pid !== undefined)
							process.kill(-this.#child.pid, "SIGKILL");
						else this.#child.kill("SIGKILL");
					}, timeoutMs);
		try {
			return await this.#exited;
		} finally {
			clearTimeout(timer);
		}
	}
}

export const epochNow = (): number => performance.timeOrigin + performance.now();
