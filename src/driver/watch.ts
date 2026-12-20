import { realpathSync, statSync, watch as watchFiles } from "node:fs";
import type { FSWatcher } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import type { Diagnostic } from "../compiler/diagnostics.ts";
import type { build, BuildOptions, BuildSession } from "./build.ts";
import type { Trace } from "./trace.ts";

export interface WatchContext {
	readonly options: BuildOptions;
	readonly build: typeof build;
	readonly session: BuildSession;
	readonly newTrace: () => Trace;
	readonly report: (trace: Trace, extra: Record<string, unknown>) => void;
	readonly describe: (error: unknown) => Record<string, unknown>;
	readonly formatDiagnostic: (diagnostic: Diagnostic) => string;
}

interface Trigger {
	readonly reason: "start" | "event" | "command" | "watch" | "rescan";
	/** Epoch milliseconds of the first event this build answers. */
	readonly firstEventAt: number;
	readonly events: Array<string>;
}

const epoch = () => performance.timeOrigin + performance.now();

/**
 * `file` through its links, or, while it does not exist, its nearest existing
 * directory's real path joined with the rest. Builds name inputs and the package
 * root by real path, which file events then use too, so the paths a session compares
 * them with must be real as well.
 */
function realLocation(file: string): string {
	try {
		return realpathSync(file);
	} catch {
		const parent = path.dirname(file);
		return parent === file ? file : path.join(realLocation(parent), path.basename(file));
	}
}

/** Inputs watched one by one at most; the recursive watcher still covers the rest. */
const FILE_WATCH_LIMIT = 4096;

/**
 * How long a session stays quiet, with no file event and no build, before it
 * rechecks its inputs itself, and how often it does so while quiet. File events are
 * only hints, and FSEvents and kqueue can both drop one; without the rescan an edit
 * whose events were lost stays unbuilt until some later event. Waiting for quiet
 * leaves edits that are being notified to their events. When nothing changed a
 * rescan costs one `stat` per input.
 */
const RESCAN_MS = 1000;

/**
 * A resident build session. File events only decide when to rebuild: every build
 * validates all observed inputs, so a lost, late or spurious event can delay a
 * rebuild but never make it publish stale output. Events that arrive while a build
 * runs coalesce into the next one, and builds never overlap, so a newer generation is
 * always published after an older one. Events whose files all still hold what the
 * published product was built from settle without a build.
 *
 * A recursive FSEvents watcher sees every file under the package root, new ones
 * included, but delivers tens of milliseconds late and coalesces. Each observed input
 * also gets its own kqueue watcher, which delivers within a millisecond, so most
 * edits are seen twice and the later notification settles. Once quiet for
 * `RESCAN_MS`, the session also rechecks every input it read, so a lost event delays
 * a rebuild by about that long.
 */
export async function watch(context: WatchContext): Promise<number> {
	const { options, session } = context;
	const output = realLocation(path.resolve(options.output));
	const store = realLocation(path.resolve(options.store));
	const entryDirectory = path.dirname(realLocation(path.resolve(options.entry)));
	let pending: Trigger | undefined;
	let running: Promise<void> | undefined;
	let dropNext = false;
	let dropAll = false;
	let generation = 0;
	let watcher: FSWatcher | undefined;
	let watchedRoot: string | undefined;
	/** With the inode each watcher holds, or a newer one. */
	const fileWatchers = new Map<
		string,
		{ readonly watcher: FSWatcher; readonly inode: string }
	>();
	let quit: ((code: number) => void) | undefined;
	// Skipped while a build runs or waits: that build rearms it once done.
	const rescans = setTimeout(function rescan() {
		if (running || pending) return;
		const changed = session.changedInputs();
		if (changed.length > 0)
			request({ reason: "rescan", firstEventAt: epoch(), events: changed });
		else quiet();
	}, RESCAN_MS);
	const quiet = () => rescans.refresh();
	const done = new Promise<number>((resolve) => {
		quit = resolve;
	});
	const print = (message: Record<string, unknown>) =>
		process.stdout.write(`${JSON.stringify(message)}\n`);

	const relevant = (file: string) => {
		if (
			file === output ||
			file.startsWith(`${path.dirname(output)}${path.sep}.${path.basename(output)}.`)
		)
			return false;
		if (file.startsWith(`${store}${path.sep}`)) return false;
		if (session.observes(file)) return true;
		const name = path.basename(file);
		return name === "package.json" || /\.m?[jt]s$/.test(name);
	};

	const request = (trigger: Trigger) => {
		if (pending) pending.events.push(...trigger.events);
		else pending = trigger;
		if (!running) setImmediate(start);
	};

	const notify = (file: string, at: number) => {
		if (!relevant(file)) return;
		quiet();
		if (dropNext || dropAll) {
			dropNext = false;
			print({ type: "dropped", file });
			return;
		}
		request({ reason: "event", firstEventAt: at, events: [file] });
	};

	const unwatchFile = (file: string) => {
		fileWatchers.get(file)?.watcher.close();
		fileWatchers.delete(file);
	};

	const watchFile = (file: string) => {
		let watcher: FSWatcher;
		let inode: string;
		try {
			// Taken before the watcher opens the file: a file replaced in between leaves
			// the recorded inode older than the watched one, which `followInputs` replaces
			// needlessly, but never the other way around, which it would miss.
			inode = String(statSync(file).ino);
			watcher = watchFiles(file, (event) => {
				const at = epoch();
				if (event === "rename") {
					// Saved by renaming another file over it, or removed: the watcher
					// holds the old inode, so watch the path again.
					unwatchFile(file);
					watchFile(file);
				}
				notify(file, at);
			});
		} catch {
			// Gone again, or out of descriptors: the recursive watcher still sees it.
			return;
		}
		watcher.on("error", () => unwatchFile(file));
		fileWatchers.set(file, { watcher, inode });
	};

	/**
	 * Watches each input the committed product read, and only those. kqueue only
	 * registers a watcher on the next turn of the event loop, so a file replaced before
	 * then leaves it on an inode no write reaches again: a watcher whose inode the build
	 * did not read is replaced.
	 */
	const followInputs = () => {
		const head = session.stored?.head;
		const inputs = new Set(
			[
				...(head?.observations ?? [])
					.filter((entry) => entry.digest !== null)
					.map((entry) => entry.path),
				...(head?.resolutions ?? [])
					.filter((entry) => entry.members !== undefined)
					.map((entry) => entry.path),
			].slice(0, FILE_WATCH_LIMIT),
		);
		for (const file of fileWatchers.keys()) if (!inputs.has(file)) unwatchFile(file);
		for (const file of inputs) {
			const watched = fileWatchers.get(file);
			const read = session.inputs.get(file)?.identity?.ino;
			if (watched !== undefined && (read === undefined || watched.inode === read))
				continue;
			unwatchFile(file);
			watchFile(file);
		}
	};

	const settles = (file: string) => {
		try {
			return session.holdsCommitted(file);
		} catch {
			// Unreadable now: the build reports why.
			return false;
		}
	};

	/** Watches `root` unless it already is; reports whether a new watcher started. */
	const follow = (root: string): boolean => {
		if (watchedRoot === root) return false;
		watcher?.close();
		watchedRoot = root;
		watcher = watchFiles(root, { recursive: true }, (_event, name) => {
			const at = epoch();
			if (name !== null) notify(path.join(root, name.toString()), at);
		});
		print({ type: "watching", root });
		return true;
	};

	const start = () => {
		if (running || !pending) return;
		if (pending.reason === "event" && pending.events.every(settles)) {
			print({ type: "settled", generation, trigger: pending, settledAt: epoch() });
			pending = undefined;
			quiet();
			return;
		}
		running = rebuild(pending).finally(() => {
			running = undefined;
			quiet();
			followInputs();
			// The package root a build found can lie above the watched directory. Edits
			// there before its watcher started produced no event, so validate once more.
			if (follow(session.stored?.head.root ?? entryDirectory))
				request({ reason: "watch", firstEventAt: epoch(), events: [] });
			if (pending) setImmediate(start);
		});
	};

	const rebuild = async (trigger: Trigger) => {
		pending = undefined;
		generation++;
		const trace = context.newTrace();
		trace.marks.event = trigger.firstEventAt - performance.timeOrigin;
		try {
			const outcome = await context.build(options, trace, session);
			context.report(trace, {
				type: "build",
				generation,
				ok: true,
				mode: outcome.mode,
				product: outcome.product,
				trigger,
				publishedAt: trace.marks.published! + performance.timeOrigin,
			});
		} catch (error) {
			const described = context.describe(error);
			context.report(trace, { type: "build", generation, trigger, ...described });
			for (const diagnostic of (described.diagnostics ?? []) as Array<Diagnostic>)
				process.stderr.write(`${context.formatDiagnostic(diagnostic)}\n`);
			if (typeof described.error === "string")
				process.stderr.write(`${described.error}\n`);
		}
	};

	const commands = createInterface({ input: process.stdin });
	commands.on("line", (line) => {
		const command = line.trim();
		if (command === "rebuild")
			request({ reason: "command", firstEventAt: epoch(), events: [] });
		else if (command === "drop-next-event") dropNext = true;
		else if (command === "drop-events") dropAll = true;
		else if (command === "quit") quit?.(0);
		else if (command !== "") {
			print({ type: "error", message: `unknown command ${JSON.stringify(command)}` });
			return;
		}
		print({ type: "ack", command });
	});
	commands.on("close", () => quit?.(0));

	// Watch before the first build reads an input, so no edit falls between the two.
	follow(entryDirectory);
	request({ reason: "start", firstEventAt: epoch(), events: [] });
	const code = await done;
	clearTimeout(rescans);
	commands.close();
	watcher?.close();
	for (const file of [...fileWatchers.keys()]) unwatchFile(file);
	await running;
	await session.close();
	return code;
}
