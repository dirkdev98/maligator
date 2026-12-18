import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import * as path from "node:path";
import type { DevelopmentWatchHost } from "./cli-commands.ts";

interface NodeDevelopmentWatcher {
	watchers: Map<string, FSWatcher>;
	directoryCount: number;
	pending: Set<string>;
	rescan: boolean;
	wake: (() => void) | undefined;
}

function notify(handle: NodeDevelopmentWatcher, file?: string): void {
	if (file === undefined) handle.rescan = true;
	else handle.pending.add(file);
	handle.wake?.();
}

function updateDirectories(
	handle: NodeDevelopmentWatcher,
	files: Array<string>,
	observedDirectories: Array<string>,
): void {
	const directories = new Set([
		...files.map((file) => path.dirname(path.resolve(file))),
		...observedDirectories.map((directory) => path.resolve(directory)),
	]);
	handle.directoryCount = directories.size;
	for (const [directory, watcher] of handle.watchers) {
		if (directories.has(directory)) continue;
		watcher.close();
		handle.watchers.delete(directory);
	}
	for (const directory of directories) {
		if (handle.watchers.has(directory)) continue;
		try {
			const watcher = watch(directory, { persistent: false }, (_event, file) =>
				notify(handle, file ? path.resolve(directory, file) : undefined),
			);
			watcher.on("error", () => {
				watcher.close();
				if (handle.watchers.get(directory) === watcher) handle.watchers.delete(directory);
				notify(handle);
			});
			handle.watchers.set(directory, watcher);
		} catch {
			// The coordinator's identity scan remains the polling fallback for paths
			// whose filesystem does not provide watch events.
		}
	}
}

export const nodeDevelopmentWatchHost: DevelopmentWatchHost = {
	reportsPathHints: true,
	create(files, directories) {
		const handle: NodeDevelopmentWatcher = {
			watchers: new Map(),
			directoryCount: 0,
			pending: new Set(),
			rescan: false,
			wake: undefined,
		};
		updateDirectories(handle, files, directories);
		return handle;
	},
	update(handle, files, directories) {
		updateDirectories(handle as NodeDevelopmentWatcher, files, directories);
	},
	async wait(opaqueHandle, timeoutMs) {
		const handle = opaqueHandle as NodeDevelopmentWatcher;
		if (!handle.rescan && handle.pending.size === 0) {
			await new Promise<void>((resolve) => {
				const finish = () => {
					clearTimeout(timer);
					handle.wake = undefined;
					resolve();
				};
				const timer = setTimeout(finish, timeoutMs);
				handle.wake = finish;
			});
		}
		const paths =
			handle.rescan || handle.watchers.size !== handle.directoryCount
				? "rescan"
				: [...handle.pending];
		handle.rescan = false;
		handle.pending.clear();
		return paths;
	},
	close(opaqueHandle) {
		const handle = opaqueHandle as NodeDevelopmentWatcher;
		for (const watcher of handle.watchers.values()) watcher.close();
		handle.watchers.clear();
		handle.wake?.();
	},
};
