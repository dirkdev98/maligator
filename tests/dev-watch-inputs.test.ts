import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ApplicationExit, ApplicationInstance } from "../src/application-images.ts";
import { devCommand, productCompilerInstallation } from "../src/cli-commands.ts";
import type { DevelopmentWatchHost } from "../src/cli-commands.ts";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import { FrontendCompilationSession } from "../src/frontend-cache.ts";
import type { FrontendDependencyIdentity } from "../src/frontend-cache.ts";
import { nodeDevelopmentWatchHost } from "../src/node-development-watch.ts";

const initialEntry = "export const entryRevision = 0;";
const initialLeaf = "export const leafRevision = 0;";

function openDev(
	watcher: DevelopmentWatchHost | undefined,
	{ external = false, leafMtime }: { external?: boolean; leafMtime?: Date } = {},
) {
	const directory = mkdtempSync(join(tmpdir(), "mal-dev-inputs-"));
	const entry = join(directory, "entry.mts");
	const dependencies = [
		entry,
		join(directory, external ? "node_modules" : "src", "leaf.mts"),
	];
	const leaf = dependencies[1]!;
	mkdirSync(dirname(leaf));
	writeFileSync(entry, initialEntry);
	writeFileSync(leaf, initialLeaf);
	if (leafMtime !== undefined) utimesSync(leaf, leafMtime, leafMtime);
	const launch = vi.fn<(...revision: Array<string>) => void>();
	const activate = vi.fn<(...revision: Array<string>) => void>();
	let revision: Array<string> = [];
	let finishEvaluation: (() => void) | undefined;
	let letEvaluate = true;
	let activeGeneration: number | undefined;
	let applicationId = 0;
	const compiled = new Map<string, FrontendDependencyIdentity>();
	const sources = new Map<string, string>();
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation((message) => {
		const line = String(message);
		if (line.startsWith("Session ")) {
			const status = JSON.parse(line.slice(8)) as {
				phase: string;
				activeGeneration?: number;
			};
			if (status.phase === "active" && status.activeGeneration !== activeGeneration) {
				activeGeneration = status.activeGeneration;
				activate(...revision);
			}
		}
		return true;
	});
	const running = devCommand(
		{
			kind: "dev",
			entry,
			configPath: join(directory, "maligator.build.ts"),
			profile: false,
			programArgs: [],
			verbose: false,
			status: true,
		},
		{
			stripTypes: stripCompactTypes,
			installation: productCompilerInstallation(directory, "compiler.malw", "runner"),
			...(watcher === undefined ? {} : { developmentWatcher: watcher }),
			compiler: {
				prepare(_command, { invalidateAll, invalidatedPaths } = {}) {
					// A retained compiler can still have the old image for an unreported edit.
					if (invalidateAll) compiled.clear();
					for (const file of invalidatedPaths ?? []) compiled.delete(file);
					const session = new FrontendCompilationSession();
					const identities = dependencies.map((file) => {
						const retained = compiled.get(file);
						if (retained !== undefined) return retained;
						const source = readFileSync(file, "utf8");
						const identity = session.snapshot(file, source);
						compiled.set(file, identity);
						sources.set(identity.digest, source);
						return identity;
					});
					return Promise.resolve({
						dependencies,
						dependencyIdentities: identities,
						applicationImage: {
							schema: 2,
							wires: identities.map((identity) => ({
								path: identity.path,
								sha256: identity.digest,
							})),
							entryPath: entry,
							engine: {
								primordials: "locked",
								eval: true,
								realms: true,
								regexp: true,
								temporal: false,
								intl: false,
							},
						},
					});
				},
				async close() {},
			},
			applications: {
				load(image) {
					return {
						launch() {
							revision = image.wires.map(({ sha256 }) => sources.get(sha256)!);
							const id = ++applicationId;
							const exit = Promise.withResolvers<ApplicationExit>();
							const evaluation = Promise.withResolvers<void>();
							finishEvaluation = evaluation.resolve;
							if (letEvaluate) evaluation.resolve();
							launch(...revision);
							return {
								id,
								ready: evaluation.promise,
								applicationReady: evaluation.promise,
								closed: exit.promise,
								port: {} as ApplicationInstance["port"],
								ref() {},
								unref() {},
								terminate() {
									const result: ApplicationExit = {
										id,
										code: 0,
										reason: "terminated",
										hasResult: false,
									};
									exit.resolve(result);
									return exit.promise;
								},
							};
						},
						close() {},
					};
				},
			},
		},
	);
	return {
		entry,
		leaf,
		launch,
		activate,
		async waitForActivation(entrySource = initialEntry, leafSource = initialLeaf) {
			await vi.waitFor(() =>
				expect(activate).toHaveBeenLastCalledWith(entrySource, leafSource),
			);
		},
		pauseEvaluation() {
			letEvaluate = false;
		},
		resumeEvaluation() {
			letEvaluate = true;
			finishEvaluation?.();
		},
		async close() {
			process.emit("SIGINT");
			finishEvaluation?.();
			try {
				await running;
			} finally {
				stderr.mockRestore();
				rmSync(directory, { recursive: true, force: true });
			}
		},
	};
}

it("restarts with a dependency replaced atomically at the same mtime", async () => {
	const stamp = new Date("2024-01-02T03:04:05.000Z");
	const dev = openDev(nodeDevelopmentWatchHost, { leafMtime: stamp });
	try {
		await dev.waitForActivation();
		const editedLeaf = "export const leafRevision = 1;";
		const temporary = `${dev.leaf}.tmp`;
		writeFileSync(temporary, editedLeaf);
		utimesSync(temporary, stamp, stamp);
		renameSync(temporary, dev.leaf);
		await dev.waitForActivation(initialEntry, editedLeaf);
	} finally {
		await dev.close();
	}
});

function manualPathWatcher() {
	let pending = Promise.withResolvers<Array<string>>();
	return {
		host: {
			reportsPathHints: true,
			create() {
				return {};
			},
			update() {},
			wait() {
				return pending.promise;
			},
			close() {},
		} satisfies DevelopmentWatchHost,
		async notify(paths: Array<string>) {
			const waiting = pending;
			pending = Promise.withResolvers<Array<string>>();
			waiting.resolve(paths);
			// Let the coordinator consume the wakeup before the fixture edits again.
			await waiting.promise;
		},
	};
}

it("includes an unreported edit in the restart triggered by another file", async () => {
	const watcher = manualPathWatcher();
	const dev = openDev(watcher.host);
	try {
		await dev.waitForActivation();
		await watcher.notify([]);
		const editedEntry = "export const entryRevision = 2;";
		const editedLeaf = "export const leafRevision = 3;";
		writeFileSync(dev.entry, editedEntry);
		writeFileSync(dev.leaf, editedLeaf);
		await watcher.notify([dev.entry]);
		await dev.waitForActivation(editedEntry, editedLeaf);
		expect(dev.launch).not.toHaveBeenCalledWith(editedEntry, initialLeaf);
	} finally {
		const closing = dev.close();
		await watcher.notify([]);
		await closing;
	}
});

function silentWatcher(reportsPathHints: boolean): DevelopmentWatchHost {
	return {
		reportsPathHints,
		create() {
			return {};
		},
		update() {},
		async wait(_handle, timeoutMs) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, timeoutMs);
			});
			return reportsPathHints ? [] : undefined;
		},
		close() {},
	};
}

it("rejects a generation that becomes stale during application evaluation", async () => {
	const watcher = manualPathWatcher();
	const dev = openDev(watcher.host);
	try {
		await dev.waitForActivation();
		await watcher.notify([]);
		dev.pauseEvaluation();
		const editedEntry = "export const entryRevision = 2;";
		const editedLeaf = "export const leafRevision = 3;";
		writeFileSync(dev.entry, editedEntry);
		await watcher.notify([dev.entry]);
		await vi.waitFor(() =>
			expect(dev.launch).toHaveBeenLastCalledWith(editedEntry, initialLeaf),
		);
		writeFileSync(dev.leaf, editedLeaf);
		dev.resumeEvaluation();
		await dev.waitForActivation(editedEntry, editedLeaf);
		expect(dev.activate).not.toHaveBeenCalledWith(editedEntry, initialLeaf);
	} finally {
		const closing = dev.close();
		await watcher.notify([]);
		await closing;
	}
});

it.each([
	{ name: "an unreported project edit", watcher: silentWatcher(true), external: false },
	{ name: "a package edit without a watcher", watcher: undefined, external: true },
	{
		name: "a package edit with a wake-only watcher",
		watcher: silentWatcher(false),
		external: true,
	},
])("finds $name in a periodic scan", async ({ watcher, external }) => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	const dev = openDev(watcher, { external });
	try {
		// Advance past the startup scan before editing, so only a later scan can find it.
		await vi.advanceTimersByTimeAsync(150);
		expect(dev.activate).toHaveBeenLastCalledWith(initialEntry, initialLeaf);
		const editedLeaf = "export const leafRevision = 4;";
		writeFileSync(dev.leaf, editedLeaf);
		await vi.advanceTimersByTimeAsync(3000);
		expect(dev.activate).toHaveBeenLastCalledWith(initialEntry, editedLeaf);
	} finally {
		try {
			const closing = dev.close();
			await vi.runOnlyPendingTimersAsync();
			await closing;
		} finally {
			vi.useRealTimers();
		}
	}
});
