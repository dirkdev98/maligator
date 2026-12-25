import { realpathSync, statSync, watch as watchFiles } from "node:fs";
import type { FSWatcher } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { PROGRAM_DIRECTORY } from "../cache-management.ts";
import type { Diagnostic } from "../compiler/diagnostics.ts";
import type { build, BuildOptions, BuildSession } from "./build.ts";
import type { Trace } from "./trace.ts";

interface ProtocolContext {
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

interface WatchContext {
	readonly options: Pick<BuildOptions, "entry" | "output" | "store">;
	/** The session of the watched program, which `rebuild` may replace. */
	readonly session?: () => BuildSession | undefined;
	readonly additionalSessions?: () => Iterable<BuildSession>;
	readonly rebuild: (trigger: Trigger, generation: number) => Promise<boolean>;
	readonly onWatch?: (root: string) => void;
	readonly onSettled?: (trigger: Trigger, generation: number) => void;
	readonly observedOnly?: boolean;
	readonly watchRoot?: string;
	/** Files besides those the sessions read whose change asks for a rebuild. */
	readonly extraInputs?: () => ReadonlyArray<string>;
	readonly extraChangedInputs?: () => ReadonlyArray<string>;
	readonly acceptEvent?: (file: string) => boolean;
	/** Keep the build result for the harness even when following the root changes no inputs. */
	readonly reportRootValidation?: boolean;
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
 * always published after an older one. The running build hears of them too, and stops
 * at its next checkpoint when it read one of the files before the edit. Events whose
 * files all still hold what the last build read settle without a build.
 *
 * A recursive FSEvents watcher sees every file under the package root, new ones
 * included, but delivers tens of milliseconds late and coalesces. Each observed input
 * also gets its own kqueue watcher, which delivers within a millisecond, so most
 * edits are seen twice and the later notification settles. Once quiet for
 * `RESCAN_MS`, the session also rechecks every input it read, so a lost event delays
 * a rebuild by about that long.
 */
export function watchBuilds(context: WatchContext, signal: AbortSignal) {
	const { options } = context;
	const sessions = () => {
		const session = context.session?.();
		return [
			...(session === undefined ? [] : [session]),
			...(context.additionalSessions?.() ?? []),
		];
	};
	const { output } = options;
	const published =
		typeof output === "string"
			? realLocation(path.resolve(output))
			: realLocation(path.join(path.resolve(output.cache), PROGRAM_DIRECTORY));
	const store = realLocation(path.resolve(options.store));
	const entryDirectory = realLocation(
		path.resolve(context.watchRoot ?? path.dirname(options.entry)),
	);
	let pending: Trigger | undefined;
	let running: Promise<void> | undefined;
	let built = false;
	let generation = 0;
	let watcher: FSWatcher | undefined;
	let watchedRoot: string | undefined;
	/** With the inode each watcher holds, or a newer one. */
	const fileWatchers = new Map<
		string,
		{ readonly watcher: FSWatcher; readonly inode: string }
	>();
	const finished = Promise.withResolvers<void>();
	const stop = () => finished.resolve();
	// Skipped while a build runs or waits: that build rearms it once done.
	const rescans = setTimeout(function rescan() {
		if (running || pending) return;
		const changed = changedInputs();
		if (changed.length > 0)
			request({ reason: "rescan", firstEventAt: epoch(), events: changed });
		else quiet();
	}, RESCAN_MS);
	const quiet = () => {
		if (!signal.aborted) rescans.refresh();
	};

	const changedInputs = () => {
		const changed = sessions().flatMap((active) => active.changedInputs());
		return [
			...(context.observedOnly && built
				? changed.filter((file) => sessions().some((active) => active.observes(file)))
				: changed),
			...(context.extraChangedInputs?.() ?? []),
		];
	};

	const relevant = (file: string) => {
		if (
			file === published ||
			(typeof output === "string"
				? file.startsWith(
						`${path.dirname(published)}${path.sep}.${path.basename(published)}.`,
					)
				: file.startsWith(`${published}${path.sep}`))
		)
			return false;
		if (file.startsWith(`${store}${path.sep}`)) return false;
		if (sessions().some((active) => active.observes(file))) return true;
		if (context.extraInputs?.().includes(file)) return true;
		if (context.observedOnly && built) return false;
		const name = path.basename(file);
		return name === "package.json" || /\.[cm]?[jt]s$/.test(name);
	};

	const request = (trigger: Trigger) => {
		if (signal.aborted) return;
		if (pending) pending.events.push(...trigger.events);
		else pending = trigger;
		if (running) for (const active of sessions()) active.notify(trigger.events);
		else setImmediate(start);
	};

	const notify = (file: string, at: number) => {
		if (!relevant(file)) return;
		quiet();
		if (context.acceptEvent?.(file) === false) return;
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
	 * Watches each input the committed product read and each extra input, and only those. kqueue only
	 * registers a watcher on the next turn of the event loop, so a file replaced before
	 * then leaves it on an inode no write reaches again: a watcher whose inode the build
	 * did not read is replaced.
	 */
	const followInputs = () => {
		const active = sessions();
		const inputs = new Set(
			[
				...(context.extraInputs?.() ?? []),
				...active.flatMap(({ stored }) => [
					...(stored?.head.observations ?? [])
						.filter((entry) => entry.digest !== null)
						.map((entry) => entry.path),
					...(stored?.head.resolutions ?? [])
						.filter((entry) => entry.members !== undefined)
						.map((entry) => entry.path),
				]),
			].slice(0, FILE_WATCH_LIMIT),
		);
		for (const file of fileWatchers.keys()) if (!inputs.has(file)) unwatchFile(file);
		for (const file of inputs) {
			const watched = fileWatchers.get(file);
			const read = active.find((build) => build.inputs.has(file))?.inputs.get(file)
				?.identity?.ino;
			if (watched !== undefined && (read === undefined || watched.inode === read))
				continue;
			unwatchFile(file);
			watchFile(file);
		}
	};

	const settles = (file: string) => {
		try {
			const observing = sessions().filter((active) => active.observes(file));
			return (
				observing.length > 0 && observing.every((active) => active.holdsCommitted(file))
			);
		} catch {
			// Unreadable now: the build reports why.
			return false;
		}
	};

	/**
	 * Whether the build that failed already read `file` as it is now. The two watchers of
	 * a file report one save, and a build can fail between them.
	 */
	const failedWith = (file: string) => {
		const readers = sessions().filter((active) => active.inputs.has(file));
		const extra = context.extraInputs?.().includes(file) === true;
		try {
			return (
				(extra || readers.length > 0) &&
				readers.every((active) => active.holdsLastRead(file)) &&
				!(extra && context.extraChangedInputs?.().includes(file))
			);
		} catch {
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
		context.onWatch?.(root);
		return true;
	};

	/** Left alone while a change waits, whose build would have to wait for it. */
	const prepareForNextEdit = () => {
		if (!pending && !signal.aborted) for (const active of sessions()) active.settle();
	};

	const start = () => {
		if (signal.aborted || running || !pending) return;
		const trigger = pending;
		pending = undefined;
		if (
			trigger.reason === "event" &&
			trigger.events.every(built ? settles : failedWith)
		) {
			context.onSettled?.(trigger, generation);
			quiet();
			prepareForNextEdit();
			return;
		}
		running = context
			.rebuild(trigger, ++generation)
			.then(async (ok) => {
				built = ok;
				if (signal.aborted) return;
				quiet();
				followInputs();
				// The package root may lie above the initial watch. Validate the gap
				// before relying on events there.
				if (
					follow(
						context.watchRoot === undefined
							? (context.session?.()?.stored?.head.root ?? entryDirectory)
							: entryDirectory,
					)
				) {
					const events = context.reportRootValidation ? [] : changedInputs();
					if (context.reportRootValidation || events.length > 0)
						request({ reason: "watch", firstEventAt: epoch(), events });
				}
				// The program runs by now, and this turn reports it before the work for the next edit.
				await new Promise((resolve) => {
					setImmediate(resolve);
				});
				prepareForNextEdit();
			})
			.catch((error: unknown) => finished.reject(error))
			.finally(() => {
				running = undefined;
				if (pending && !signal.aborted) setImmediate(start);
			});
	};

	const done = (async () => {
		signal.addEventListener("abort", stop, { once: true });
		try {
			if (signal.aborted) return;
			// Start watching before the first read so changes during compilation are seen.
			follow(entryDirectory);
			request({ reason: "start", firstEventAt: epoch(), events: [] });
			await finished.promise;
		} finally {
			signal.removeEventListener("abort", stop);
			clearTimeout(rescans);
			watcher?.close();
			for (const file of fileWatchers.keys()) unwatchFile(file);
			await running;
			await context.session?.()?.close();
		}
	})();
	return {
		done,
		rebuild: () => request({ reason: "command", firstEventAt: epoch(), events: [] }),
	};
}

export async function watch(context: ProtocolContext): Promise<number> {
	const controller = new AbortController();
	const print = (message: Record<string, unknown>) =>
		process.stdout.write(`${JSON.stringify(message)}\n`);
	let dropNext = false;
	let dropAll = false;
	const rebuild = async (trigger: Trigger, generation: number) => {
		const trace = context.newTrace();
		trace.marks.event = trigger.firstEventAt - performance.timeOrigin;
		try {
			const outcome = await context.build(context.options, trace, context.session);
			context.report(trace, {
				type: "build",
				generation,
				ok: true,
				mode: outcome.mode,
				product: outcome.product,
				trigger,
				publishedAt: trace.marks.published! + performance.timeOrigin,
			});
			return true;
		} catch (error) {
			const described = context.describe(error);
			context.report(trace, { type: "build", generation, trigger, ...described });
			for (const diagnostic of (described.diagnostics ?? []) as Array<Diagnostic>)
				process.stderr.write(`${context.formatDiagnostic(diagnostic)}\n`);
			if (typeof described.error === "string")
				process.stderr.write(`${described.error}\n`);
			return false;
		}
	};

	const watching = watchBuilds(
		{
			options: context.options,
			session: () => context.session,
			rebuild,
			onWatch: (root) => print({ type: "watching", root }),
			onSettled: (trigger, generation) =>
				print({ type: "settled", generation, trigger, settledAt: epoch() }),
			acceptEvent(file) {
				if (!dropNext && !dropAll) return true;
				dropNext = false;
				print({ type: "dropped", file });
				return false;
			},
			reportRootValidation: true,
		},
		controller.signal,
	);
	const commands = createInterface({ input: process.stdin });
	commands.on("line", (line) => {
		const command = line.trim();
		if (command === "rebuild") watching.rebuild();
		else if (command === "drop-next-event") dropNext = true;
		else if (command === "drop-events") dropAll = true;
		else if (command === "quit") controller.abort();
		else if (command !== "") {
			print({ type: "error", message: `unknown command ${JSON.stringify(command)}` });
			return;
		}
		print({ type: "ack", command });
	});
	commands.on("close", () => controller.abort());

	try {
		await watching.done;
		return 0;
	} finally {
		commands.close();
	}
}
