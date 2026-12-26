import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { hash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { EmbeddedAsset } from "./assets.ts";
import { BuildConfigError } from "./build-config-error.ts";
import { atProcessEnd } from "./process-scratch.ts";

/** A command that produces the declared files, run from `cwd`. */
export interface EmbedProducer {
	readonly command: ReadonlyArray<string>;
	readonly cwd?: string;
}

/** A long-running producer; `url` names the server it answers on once ready. */
export interface EmbedWatchProducer extends EmbedProducer {
	readonly url?: string;
}

/** The commands that run a producer, and which one: `existing` runs none. */
export interface EmbedProducerUse {
	readonly build?: "build" | "existing";
	readonly run?: "build" | "watch" | "existing";
	readonly test?: "build" | "watch" | "existing";
	readonly dev?: "build" | "watch" | "existing";
}

export interface EmbedProducers {
	readonly build?: EmbedProducer;
	readonly watch?: EmbedWatchProducer;
	readonly use?: EmbedProducerUse;
}

/**
 * A resolved `maligator:assets` declaration with its producers. Producer `cwd` paths
 * are absolute.
 */
export interface EmbedDeclaration extends EmbeddedAsset, EmbedProducers {
	/** Set when the program passes the handle to `serveAsset`. */
	readonly served?: true;
	/** The watcher URL `serveAsset` forwards to in this command. */
	readonly proxy?: string;
}

/** An `embed()` call as the program writes it, before its paths are resolved. */
export interface EmbedRequest extends EmbedProducers {
	readonly kind: "file" | "directory";
	readonly specifier: string;
	readonly include?: ReadonlyArray<string>;
	readonly exclude?: ReadonlyArray<string>;
	readonly dot?: true;
}

/**
 * Resolves a request into its declaration. The name is a digest of the asset's
 * canonical JSON at `logicalPath`, so the same files declared from any checkout
 * share one identity in images and on the runtime's `maligator:assets` handles.
 */
export function canonicalEmbedDeclaration(
	request: EmbedRequest,
	resolvedPath: string,
	resolveCwd: (cwd: string | undefined) => string,
	logicalPath = resolvedPath,
): EmbedDeclaration {
	const asset = {
		kind: request.kind,
		path: resolvedPath,
		...(request.include === undefined ? {} : { include: [...request.include] }),
		...(request.exclude === undefined ? {} : { exclude: [...request.exclude] }),
		...(request.dot === true ? { dot: true as const } : {}),
	};
	const producer = <Producer extends EmbedProducer>(entry: Producer) => ({
		...entry,
		command: [...entry.command],
		cwd: resolveCwd(entry.cwd),
	});
	return {
		...asset,
		name: hash("sha256", JSON.stringify({ ...asset, path: logicalPath }), "hex").slice(
			0,
			32,
		),
		...(request.build === undefined ? {} : { build: producer(request.build) }),
		...(request.watch === undefined ? {} : { watch: producer(request.watch) }),
		...(request.use === undefined ? {} : { use: { ...request.use } }),
	};
}

/** The Maligator commands an embed declaration's `use` option distinguishes. */
export type ProducerCommand = "build" | "run" | "test" | "dev";

/**
 * The producer `command` runs for a declaration. Tests use existing files unless told
 * otherwise, `dev` prefers a watcher, and every other command builds.
 */
export function producerMode(
	declaration: EmbedProducers,
	command: ProducerCommand,
): "build" | "watch" | undefined {
	if (declaration.build === undefined && declaration.watch === undefined)
		return undefined;
	const fallback =
		command === "test"
			? "existing"
			: command === "dev" && declaration.watch !== undefined
				? "watch"
				: "build";
	const mode = declaration.use?.[command] ?? fallback;
	return mode === "existing" || declaration[mode] === undefined ? undefined : mode;
}

export interface ProducerTask {
	readonly mode: "build" | "watch";
	readonly producer: EmbedWatchProducer;
	/** The declared paths the producer writes, for messages. */
	readonly outputs: ReadonlyArray<string>;
}

/**
 * The producer each declaration selects for `command` (see `producerMode`).
 * Declarations naming the same command and directory share one task.
 */
export function producerTasks(
	declarations: ReadonlyArray<EmbedDeclaration>,
	command: ProducerCommand,
): Array<ProducerTask> {
	const tasks = new Map<string, ProducerTask & { outputs: Array<string> }>();
	for (const declaration of declarations) {
		const mode = producerMode(declaration, command);
		if (mode === undefined) continue;
		const producer = declaration[mode]!;
		const key = JSON.stringify([mode, producer]);
		const task = tasks.get(key);
		if (task === undefined)
			tasks.set(key, { mode, producer, outputs: [declaration.path] });
		else if (!task.outputs.includes(declaration.path))
			task.outputs.push(declaration.path);
	}
	return [...tasks.values()];
}

function describe(producer: EmbedProducer): string {
	return `${producer.command.join(" ")} (in ${producer.cwd})`;
}

/** Run each build producer to completion, in declaration order. */
export function runBuildProducers(
	tasks: ReadonlyArray<ProducerTask>,
	log: (message: string) => void,
): void {
	for (const task of tasks) {
		if (task.mode !== "build") continue;
		const [executable, ...args] = task.producer.command;
		log(`Producing ${task.outputs.join(", ")}: ${describe(task.producer)}`);
		const result = spawnSync(executable!, args, {
			cwd: task.producer.cwd,
			stdio: ["ignore", "inherit", "inherit"],
		});
		if (result.error !== undefined)
			throw new BuildConfigError(
				`cannot run ${describe(task.producer)}: ${result.error.message}`,
			);
		if (result.status !== 0)
			throw new BuildConfigError(
				`${describe(task.producer)} failed with ${result.signal ?? `exit code ${result.status}`}`,
			);
	}
}

interface RunningWatcher {
	readonly child: ChildProcess;
	readonly exited: Promise<string>;
	readonly ready: Promise<void>;
}

function signalGroup(child: ChildProcess, name: NodeJS.Signals): void {
	try {
		// The negative pid reaches the whole process group.
		if (child.pid !== undefined)
			process.kill(process.platform === "win32" ? child.pid : -child.pid, name);
	} catch {
		// Already gone.
	}
}

/** How long a watcher's `url` may take to answer before the command gives up. */
const WATCH_READY_TIMEOUT_MS = 120_000;

/**
 * Long-running producers a command keeps for its whole lifetime: `dev` across
 * application generations, `test --watch` across reruns. Each runs in its own
 * process group so stopping it also stops the servers it starts.
 */
export class WatchProducers {
	readonly #running = new Map<string, RunningWatcher>();
	readonly #log: (message: string) => void;

	constructor(log: (message: string) => void) {
		this.#log = log;
	}

	get running(): boolean {
		return this.#running.size > 0;
	}

	/** Wait for each watcher to spawn and any configured `url` to answer. */
	async ensure(tasks: ReadonlyArray<ProducerTask>): Promise<void> {
		const pending: Array<Promise<void>> = [];
		for (const task of tasks) {
			if (task.mode !== "watch") continue;
			const key = JSON.stringify(task.producer);
			let watcher = this.#running.get(key);
			if (watcher === undefined) {
				const started = this.#start(task);
				this.#running.set(key, started);
				// One that stopped, before or after its server answered, starts again for
				// the next generation instead of handing it the same failure or outputs
				// nothing updates anymore.
				void started.exited.then(() => {
					if (this.#running.get(key) === started) this.#running.delete(key);
				});
				watcher = started;
			}
			pending.push(watcher.ready);
		}
		await Promise.all(pending);
	}

	#start(task: ProducerTask): RunningWatcher {
		const [executable, ...args] = task.producer.command;
		this.#log(`Watching ${task.outputs.join(", ")}: ${describe(task.producer)}`);
		const child = spawn(executable!, args, {
			cwd: task.producer.cwd,
			detached: process.platform !== "win32",
			stdio: ["ignore", "inherit", "inherit"],
		});
		const exited = new Promise<string>((resolve) => {
			child.once("error", (error) => resolve(error.message));
			child.once("exit", (code, signal) =>
				resolve(signal === null ? `exit code ${code}` : signal),
			);
		});
		void exited.then(atProcessEnd(() => signalGroup(child, "SIGTERM")));
		const spawned = new Promise<void>((resolve, reject) => {
			child.once("spawn", resolve);
			child.once("error", (error) =>
				reject(
					new BuildConfigError(`cannot run ${describe(task.producer)}: ${error.message}`),
				),
			);
		});
		const url = task.producer.url;
		return {
			child,
			exited,
			ready:
				url === undefined
					? spawned
					: spawned.then(() => this.#awaitUrl(task.producer, url, exited)),
		};
	}

	async #awaitUrl(producer: EmbedProducer, url: string, exited: Promise<string>) {
		let stopped: string | undefined;
		void exited.then((reason) => {
			stopped = reason;
		});
		const deadline = Date.now() + WATCH_READY_TIMEOUT_MS;
		for (;;) {
			if (stopped !== undefined)
				throw new BuildConfigError(
					`${describe(producer)} stopped with ${stopped} before ${url} answered`,
				);
			try {
				await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(2000) });
				return;
			} catch {
				// Not listening yet.
			}
			if (Date.now() > deadline)
				throw new BuildConfigError(
					`${url} did not answer within ${WATCH_READY_TIMEOUT_MS / 1000}s of starting ${describe(producer)}`,
				);
			await delay(250);
		}
	}

	/** Stop every watcher and wait for it to exit. */
	async close(): Promise<void> {
		const watchers = [...this.#running.values()];
		this.#running.clear();
		await Promise.all(
			watchers.map(async ({ child, exited }) => {
				if (child.exitCode !== null || child.signalCode !== null) return;
				signalGroup(child, "SIGTERM");
				const forced = setTimeout(() => signalGroup(child, "SIGKILL"), 5000);
				await exited;
				clearTimeout(forced);
			}),
		);
	}
}

/**
 * The producers of one command invocation: build producers run once, watchers stay up
 * until `close`. Later declarations, such as a new generation's, add their producers.
 */
export class CommandProducers {
	readonly #command: ProducerCommand;
	readonly #log: (message: string) => void;
	readonly #built = new Set<string>();
	readonly #watchers: WatchProducers;
	#closed = false;

	constructor(command: ProducerCommand, log: (message: string) => void) {
		this.#command = command;
		this.#log = log;
		this.#watchers = new WatchProducers(log);
	}

	/** Whether a producer runs beside the command, which then has to stay to stop it. */
	get watching(): boolean {
		return this.#watchers.running;
	}

	async prepare(declarations: ReadonlyArray<EmbedDeclaration>): Promise<void> {
		if (this.#closed) return;
		const tasks = producerTasks(declarations, this.#command);
		const builds = new Map<string, ProducerTask>();
		for (const task of tasks) {
			const key = JSON.stringify(task.producer);
			if (task.mode === "build" && !this.#built.has(key)) builds.set(key, task);
		}
		// A producer counts as built only once it succeeded: one that failed, or never
		// ran after an earlier failure, runs again for the next generation instead of
		// letting it launch on a stale payload.
		for (const [key, task] of builds) {
			runBuildProducers([task], this.#log);
			this.#built.add(key);
		}
		await this.#watchers.ensure(tasks);
	}

	close(): Promise<void> {
		this.#closed = true;
		return this.#watchers.close();
	}
}
