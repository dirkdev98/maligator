import { spawn } from "node:child_process";
import * as path from "node:path";
import {
	ApplicationBuildError,
	prepareApplicationBuild,
	printApplicationBuildSummary,
	WatchedFfi,
	withApplicationBuildErrors,
} from "./application-build.ts";
import type { ApplicationBuildRequest } from "./application-build.ts";
import { CommandProducers } from "./asset-producers.ts";
import { CompilerUnavailableError } from "./compiler-unavailable.ts";

export async function superviseDevelopment(
	request: ApplicationBuildRequest,
): Promise<void> {
	const { command, projectRoot, report } = request;
	if (command.kind !== "dev") throw new Error("expected a dev command");

	const controller = new AbortController();
	const { signal } = controller;
	const producers = new CommandProducers("dev", report);
	let stopGeneration: ((signal: NodeJS.Signals) => Promise<void>) | undefined;
	let closing = Promise.resolve();
	let failed = false;

	const status = (number: number, state: string) => {
		if (command.status) report(`Generation ${number}: ${state}`);
	};
	const start = (file: string, number: number) => {
		const child = spawn(file, command.programArgs, {
			stdio: "inherit",
			env: { ...request.environment, MALIGATOR_DEV_SUPERVISOR_PID: String(process.pid) },
		});
		const exited = new Promise<void>((resolve) => {
			child.once("spawn", () => {
				report(`Application started (generation ${number}, process ${child.pid})`);
				status(number, "running (process)");
			});
			child.once("error", (error) => {
				report(`error: ${error.message}`);
				status(number, "failed to start");
				resolve();
			});
			child.once("exit", (code, terminatingSignal) => {
				status(number, `exited (${terminatingSignal ?? `code ${code}`})`);
				if (terminatingSignal === null && code !== 0)
					report(`Application exited with code ${code}`);
				resolve();
			});
		});
		let stopping: Promise<void> | undefined;
		return (name: NodeJS.Signals) => {
			return (stopping ??= (async () => {
				if (
					child.pid === undefined ||
					child.exitCode !== null ||
					child.signalCode !== null
				)
					return;
				status(number, "stopping");
				child.kill(name);
				const force = setTimeout(() => child.kill("SIGKILL"), 5000);
				try {
					await exited;
				} finally {
					clearTimeout(force);
				}
			})());
		};
	};
	const stop = (name: NodeJS.Signals) => {
		if (signal.aborted) return;
		controller.abort();
		closing = Promise.all([producers.close(), stopGeneration?.(name)]).then(() => {});
	};
	const interrupt = () => stop("SIGINT");
	const terminate = () => stop("SIGTERM");
	process.on("SIGINT", interrupt);
	process.on("SIGTERM", terminate);
	try {
		const options = await prepareApplicationBuild({
			...request,
			assetProducers: producers,
		});
		if (signal.aborted) return;
		const [{ build, BuildSession }, { watchBuilds }] = await Promise.all([
			import("./driver/build.ts"),
			import("./driver/watch.ts"),
		]);
		const session = new BuildSession();
		const libraries = new WatchedFfi(request, options.pack!);
		let started = false;
		const watch = watchBuilds(
			{
				options,
				session,
				observedOnly: true,
				extraChangedInputs: () => libraries.changedInputs(),
				onWatch(root) {
					if (command.verbose) report(`Watching ${root}`);
				},
				async rebuild(trigger, number) {
					status(number, "building");
					const startTime = performance.now();
					let outcome;
					try {
						const ffi = await libraries.current();
						outcome = await withApplicationBuildErrors(() =>
							build(
								ffi === undefined ? options : { ...options, ffi },
								undefined,
								session,
							),
						);
					} catch (error) {
						if (signal.aborted) return false;
						// No edit makes the request supported, so waiting for one is pointless.
						if (error instanceof CompilerUnavailableError) throw error;
						failed = true;
						status(number, "build failed");
						if (error instanceof ApplicationBuildError && error.diagnostics.length > 0) {
							for (const diagnostic of error.diagnostics) report(diagnostic);
						} else
							report(`error: ${error instanceof Error ? error.message : String(error)}`);
						return false;
					}
					if (signal.aborted) return true;
					printApplicationBuildSummary(command, outcome, report);
					if (started && !failed && outcome.mode === "unchanged") {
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
					await stopGeneration?.("SIGTERM");
					if (!signal.aborted) {
						started = true;
						stopGeneration = start(outcome.product.path, number);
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
		} finally {
			process.off("SIGINT", interrupt);
			process.off("SIGTERM", terminate);
		}
	}
}
