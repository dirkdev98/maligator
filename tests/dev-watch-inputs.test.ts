import {
	mkdirSync,
	mkdtempSync,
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
import { nodeDevelopmentWatchHost } from "../src/node-development-watch.ts";

function openDev(watcher: DevelopmentWatchHost | undefined, external = false) {
	const directory = mkdtempSync(join(tmpdir(), "mal-dev-inputs-"));
	const entry = join(directory, "entry.mts");
	const dependencies = [
		entry,
		join(directory, external ? "node_modules" : "src", "leaf.mts"),
	];
	const leaf = dependencies[1]!;
	mkdirSync(dirname(leaf));
	writeFileSync(entry, "export const entryRevision = 0;");
	writeFileSync(leaf, "export const leafRevision = 0;");
	const launch = vi.fn<(revision: string) => void>();
	const activate = vi.fn<(revision: string) => void>();
	let revision = "";
	let finishEvaluation: (() => void) | undefined;
	let letEvaluate = true;
	let activeGeneration: number | undefined;
	const stderr = vi.spyOn(process.stderr, "write").mockImplementation((message) => {
		const line = String(message);
		if (line.startsWith("Session ")) {
			const status = JSON.parse(line.slice(8)) as {
				phase: string;
				activeGeneration?: number;
			};
			if (status.phase === "active" && status.activeGeneration !== activeGeneration) {
				activeGeneration = status.activeGeneration;
				activate(revision);
			}
		}
		return true;
	});
	const running = devCommand(
		{ kind: "dev", entry, profile: false, programArgs: [], verbose: false, status: true },
		{
			stripTypes: stripCompactTypes,
			installation: productCompilerInstallation(directory, "compiler.malw", "runner"),
			...(watcher === undefined ? {} : { developmentWatcher: watcher }),
			compiler: {
				prepare() {
					const session = new FrontendCompilationSession();
					const identities = dependencies.map((file) => session.snapshot(file));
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
							const loaded = image.wires.map((wire) => wire.sha256).join(",");
							revision = loaded;
							const exit = Promise.withResolvers<ApplicationExit>();
							const evaluation = Promise.withResolvers<void>();
							finishEvaluation = evaluation.resolve;
							if (letEvaluate) evaluation.resolve();
							launch(loaded);
							return {
								id: launch.mock.calls.length,
								ready: evaluation.promise,
								applicationReady: evaluation.promise,
								closed: exit.promise,
								port: {} as ApplicationInstance["port"],
								ref() {},
								unref() {},
								terminate() {
									const result: ApplicationExit = {
										id: launch.mock.calls.length,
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
		currentRevision() {
			const session = new FrontendCompilationSession();
			return dependencies.map((file) => session.snapshot(file).digest).join(",");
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
	const dev = openDev(nodeDevelopmentWatchHost);
	try {
		const stamp = new Date("2024-01-02T03:04:05.000Z");
		utimesSync(dev.leaf, stamp, stamp);
		const initial = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(initial));
		const temporary = `${dev.leaf}.tmp`;
		writeFileSync(temporary, "export const leafRevision = 1;");
		utimesSync(temporary, stamp, stamp);
		renameSync(temporary, dev.leaf);
		const revision = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(revision));
	} finally {
		await dev.close();
	}
});

it("restarts with all edits after a single watcher wakeup", async () => {
	let wake: (paths: Array<string>) => void = () => {};
	const watcher: DevelopmentWatchHost = {
		reportsPathHints: true,
		create() {
			return {};
		},
		update() {},
		wait() {
			return new Promise<Array<string>>((resolve) => {
				wake = resolve;
			});
		},
		close() {},
	};
	const dev = openDev(watcher);
	try {
		const initial = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(initial));
		writeFileSync(dev.entry, "export const entryRevision = 2;");
		writeFileSync(dev.leaf, "export const leafRevision = 3;");
		wake([dev.entry]);
		const revision = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(revision));
	} finally {
		const closing = dev.close();
		wake([]);
		await closing;
	}
});

it("finds an edit in the periodic scan after its notification is dropped", async () => {
	const watcher: DevelopmentWatchHost = {
		reportsPathHints: true,
		create() {
			return {};
		},
		update() {},
		async wait(_handle, timeoutMs) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, timeoutMs);
			});
			return [];
		},
		close() {},
	};
	const dev = openDev(watcher);
	try {
		const initial = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(initial));
		writeFileSync(dev.leaf, "export const leafRevision = 4;");
		const revision = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(revision), {
			timeout: 3000,
		});
	} finally {
		await dev.close();
	}
});

it("catches an edit during application evaluation without a watcher notification", async () => {
	let wake = () => {};
	const watcher: DevelopmentWatchHost = {
		create() {
			return {};
		},
		update() {},
		wait() {
			return new Promise<void>((resolve) => {
				wake = resolve;
			});
		},
		close() {},
	};
	const dev = openDev(watcher);
	try {
		const initial = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(initial));
		dev.pauseEvaluation();
		writeFileSync(dev.entry, "export const entryRevision = 2;");
		const stale = dev.currentRevision();
		wake();
		await vi.waitFor(() => expect(dev.launch).toHaveBeenLastCalledWith(stale));
		writeFileSync(dev.leaf, "export const leafRevision = 3;");
		dev.resumeEvaluation();
		const revision = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(revision));
		expect(dev.activate).not.toHaveBeenCalledWith(stale);
	} finally {
		const closing = dev.close();
		wake();
		await closing;
	}
});

const wakeOnlyWatcher: DevelopmentWatchHost = {
	create() {
		return {};
	},
	update() {},
	async wait(_handle, timeoutMs) {
		await new Promise<void>((resolve) => {
			setTimeout(resolve, timeoutMs);
		});
	},
	close() {},
};

it.each([
	{ name: "no watcher", watcher: undefined },
	{ name: "a wake-only watcher", watcher: wakeOnlyWatcher },
])("polls package files with $name", async ({ watcher }) => {
	const dev = openDev(watcher, true);
	try {
		const initial = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(initial));
		writeFileSync(dev.leaf, "export const leafRevision = 4;");
		const revision = dev.currentRevision();
		await vi.waitFor(() => expect(dev.activate).toHaveBeenLastCalledWith(revision), {
			timeout: 3000,
		});
	} finally {
		await dev.close();
	}
});
