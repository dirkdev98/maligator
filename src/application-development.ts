import { spawn } from "node:child_process";
import * as path from "node:path";
import * as tty from "node:tty";
import {
	ApplicationBuildError,
	prepareApplicationBuild,
	printApplicationBuildSummary,
	WatchedFfi,
	withApplicationBuildErrors,
} from "./application-build.ts";
import type { ApplicationBuildContext } from "./application-build.ts";
import { CommandProducers } from "./asset-producers.ts";
import type { DefinitionHost, ResolvedBuildConfig } from "./build-config.ts";
import {
	createCacheArtifactScope,
	discardPrograms,
	releaseCacheArtifactScope,
	withCacheArtifactScope,
} from "./cache-management.ts";
import type { CacheArtifactScope } from "./cache-management.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import type { DevCommand } from "./cli.ts";
import { CompilerUnavailableError } from "./compiler-unavailable.ts";
import type { BuildOptions } from "./driver/build.ts";
import { FfiInputs } from "./ffi/inputs.ts";
import { atProcessEnd } from "./process-scratch.ts";

export interface DevelopmentRequest extends Omit<ApplicationBuildContext, "config"> {
	readonly command: DevCommand;
	/** Loads the project's config, which runs one that computes its value. */
	readonly loadConfig: (
		watched: Pick<DefinitionHost, "observe" | "signal">,
	) => Promise<ResolvedBuildConfig>;
}

/**
 * The project's config, loaded once and again only when a file it is computed from
 * changes, whether loading it worked or not. A config may have effects, so an edit of
 * the application, or a build tried again, never runs it.
 */
class WatchedConfig {
	readonly #load: DevelopmentRequest["loadConfig"];
	readonly #signal: AbortSignal;
	#config: Promise<ResolvedBuildConfig> | undefined;
	#inputs = new FfiInputs();
	#files: ReadonlyArray<string> = [];
	/** Edited while the config was loading, so what it was computed from is gone. */
	#stale: string | undefined;

	constructor(load: DevelopmentRequest["loadConfig"], signal: AbortSignal) {
		this.#load = load;
		this.#signal = signal;
	}

	get files(): ReadonlyArray<string> {
		return this.#files;
	}

	changedInputs(): Array<string> {
		const changed = this.#stale ?? this.#inputs.changed();
		return changed === undefined ? [] : [changed];
	}

	/** The same promise until an input changes. */
	current(): Promise<ResolvedBuildConfig> {
		if (this.#config !== undefined && this.changedInputs().length === 0)
			return this.#config;
		const inputs = (this.#inputs = new FfiInputs());
		this.#files = [];
		this.#stale = undefined;
		const config = this.#load({
			signal: this.#signal,
			observe: (observed) => {
				this.#files = observed.map((file) => file.path);
				inputs.observe(this.#files);
				this.#stale = observed.find(
					({ path: file, digest }) => inputs.digest(file) !== digest,
				)?.path;
			},
		});
		this.#config = config;
		config.catch(() => {
			// Nothing would load it again after a failure from before it read a file.
			if (this.#config === config && this.#files.length === 0) this.#config = undefined;
		});
		return config;
	}
}

/** A generation of the application, whose program the cache keeps through `scope`. */
interface Application {
	readonly program: string;
	readonly scope: CacheArtifactScope;
	readonly running: () => boolean;
	readonly stop: (signal: NodeJS.Signals) => Promise<void>;
}

const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export async function superviseDevelopment(request: DevelopmentRequest): Promise<void> {
	const { command, projectRoot, report } = request;
	const cache = maligatorCacheDirectory();
	const controller = new AbortController();
	const { signal } = controller;
	const producers = new CommandProducers("dev", report);
	const settings = new WatchedConfig(request.loadConfig, signal);
	let application: Application | undefined;
	let closing = Promise.resolve();
	let failed = false;

	const status = (number: number, state: string) => {
		if (command.status) report(`Generation ${number}: ${state}`);
	};
	const start = (
		program: string,
		scope: CacheArtifactScope,
		number: number,
	): Application => {
		const child = spawn(program, command.programArgs, {
			stdio: "inherit",
			env: { ...request.environment, MALIGATOR_DEV_SUPERVISOR_PID: String(process.pid) },
		});
		const ended = atProcessEnd(() => child.kill("SIGKILL"));
		const running = () =>
			child.pid !== undefined && child.exitCode === null && child.signalCode === null;
		const exited = new Promise<void>((resolve) => {
			child.once("spawn", () => {
				report(`Application started (generation ${number}, process ${child.pid})`);
				status(number, "running (process)");
			});
			child.once("error", (error) => {
				ended();
				report(`error: ${error.message}`);
				status(number, "failed to start");
				resolve();
			});
			child.once("exit", (code, terminatingSignal) => {
				ended();
				status(number, `exited (${terminatingSignal ?? `code ${code}`})`);
				if (terminatingSignal === null && code !== 0)
					report(`Application exited with code ${code}`);
				resolve();
			});
		});
		let stopping: Promise<void> | undefined;
		const stop = async (name: NodeJS.Signals) => {
			if (!running()) return;
			status(number, "stopping");
			// The terminal sends Ctrl-C to the application too, which must not get it twice. A
			// SIGINT that only this process got looks the same, so it follows as SIGTERM.
			const interrupted = name === "SIGINT" && tty.isatty(0);
			if (!interrupted) child.kill(name);
			const insist = setTimeout(() => {
				if (interrupted) child.kill("SIGTERM");
			}, 2000);
			const force = setTimeout(() => child.kill("SIGKILL"), 5000);
			try {
				await exited;
			} finally {
				clearTimeout(insist);
				clearTimeout(force);
			}
		};
		return { program, scope, running, stop: (name) => (stopping ??= stop(name)) };
	};

	const prepare = async (config: ResolvedBuildConfig) => {
		const context = { ...request, config, assetProducers: producers };
		const options = await prepareApplicationBuild(context);
		const { BuildSession } = await import("./driver/build.ts");
		return {
			config,
			options,
			libraries: new WatchedFfi(context, options.pack!),
			// Patches the program of its last build, which another config lays out differently.
			session: new BuildSession(),
		};
	};
	// Without a config that loads and a program to compile there is nothing to watch yet.
	let prepared = await prepare(await settings.current());
	const compile = async (scope: CacheArtifactScope) => {
		const config = await settings.current();
		if (prepared.config !== config) {
			const next = await prepare(config);
			await prepared.session.close();
			prepared = next;
		}
		const { options, libraries, session } = prepared;
		const ffi = await libraries.current();
		const { build } = await import("./driver/build.ts");
		const complete: BuildOptions = ffi === undefined ? options : { ...options, ffi };
		return await withCacheArtifactScope(scope, () =>
			withApplicationBuildErrors(() => build(complete, undefined, session)),
		);
	};

	const stop = (name: NodeJS.Signals) => {
		if (signal.aborted) return;
		controller.abort();
		prepared.session.cancel();
		closing = Promise.all([producers.close(), application?.stop(name)]).then(() => {});
	};
	// From here on: a signal before this ends the process, and with it a config that runs.
	// Once, so that a second Ctrl-C ends a shutdown that takes too long.
	for (const name of STOP_SIGNALS) process.once(name, stop);
	try {
		const { watchBuilds } = await import("./driver/watch.ts");
		const watch = watchBuilds(
			{
				options: prepared.options,
				session: () => prepared.session,
				observedOnly: true,
				extraInputs: () => settings.files,
				extraChangedInputs: () => [
					...settings.changedInputs(),
					...prepared.libraries.changedInputs(),
				],
				onWatch(root) {
					if (command.verbose) report(`Watching ${root}`);
				},
				async rebuild(trigger, number) {
					status(number, "building");
					const startTime = performance.now();
					const scope = createCacheArtifactScope(cache);
					let outcome;
					try {
						outcome = await compile(scope);
					} catch (error) {
						releaseCacheArtifactScope(scope);
						if (signal.aborted) return false;
						// Only another config could make the request supported.
						if (error instanceof CompilerUnavailableError && application === undefined)
							throw error;
						failed = true;
						status(number, "build failed");
						if (error instanceof ApplicationBuildError && error.diagnostics.length > 0) {
							for (const diagnostic of error.diagnostics) report(diagnostic);
						} else
							report(`error: ${error instanceof Error ? error.message : String(error)}`);
						return false;
					}
					if (signal.aborted) {
						releaseCacheArtifactScope(scope);
						return true;
					}
					printApplicationBuildSummary(command, outcome, report);
					const program = outcome.product.path;
					const previous = application;
					// Either alone would miss a restart: assets are read from disk here, so an edit of
					// one leaves the program as it was, and a config that is back to what it was
					// finds its earlier program unchanged.
					if (
						outcome.mode === "unchanged" &&
						previous?.program === program &&
						(!failed || previous.running())
					) {
						failed = false;
						releaseCacheArtifactScope(scope);
						status(number, "unchanged");
						return true;
					}
					failed = false;
					if (trigger.reason !== "start") {
						const changed = outcome.trace.details.changedInputs as
							| Array<string>
							| undefined;
						const files = new Set(changed ?? trigger.events);
						if (files.size > 0)
							report(
								`Changed ${[...files].map((file) => path.relative(projectRoot, file)).join(", ")}`,
							);
						report(`Rebuilt in ${Math.round(performance.now() - startTime)} ms`);
					}
					await previous?.stop("SIGTERM");
					if (signal.aborted) {
						releaseCacheArtifactScope(scope);
						return true;
					}
					application = start(program, scope, number);
					if (previous !== undefined) {
						releaseCacheArtifactScope(previous.scope);
						if (previous.program !== program) discardPrograms(cache, [previous.program]);
					}
					return true;
				},
			},
			signal,
		);
		await watch.done;
	} finally {
		stop("SIGTERM");
		try {
			await closing;
			await prepared.session.close();
		} finally {
			if (application !== undefined) releaseCacheArtifactScope(application.scope);
			for (const name of STOP_SIGNALS) process.off(name, stop);
		}
	}
}
