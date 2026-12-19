import { watch as watchFiles } from "node:fs";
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
	readonly reason: "start" | "event" | "command" | "watch";
	/** Epoch milliseconds of the first event this build answers. */
	readonly firstEventAt: number;
	readonly events: Array<string>;
}

const epoch = () => performance.timeOrigin + performance.now();

/**
 * A resident build session. File events only decide when to rebuild: every build
 * validates all observed inputs from their bytes, so a lost, late or spurious event
 * can delay a rebuild but never make it publish stale output. Events that arrive
 * while a build runs coalesce into the next one, and builds never overlap, so a
 * newer generation is always published after an older one.
 */
export async function watch(context: WatchContext): Promise<number> {
	const { options, session } = context;
	const output = path.resolve(options.output);
	const store = path.resolve(options.store);
	const entryDirectory = path.dirname(path.resolve(options.entry));
	let pending: Trigger | undefined;
	let running: Promise<void> | undefined;
	let dropNext = false;
	let generation = 0;
	let watcher: FSWatcher | undefined;
	let watchedRoot: string | undefined;
	let quit: ((code: number) => void) | undefined;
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
		if (session.stored?.head.observations.some((entry) => entry.path === file))
			return true;
		const name = path.basename(file);
		return name === "package.json" || name.endsWith(".js") || name.endsWith(".mjs");
	};

	const request = (trigger: Trigger) => {
		if (pending) pending.events.push(...trigger.events);
		else pending = trigger;
		if (!running) setImmediate(start);
	};

	/** Watches `root` unless it already is; reports whether a new watcher started. */
	const follow = (root: string): boolean => {
		if (watchedRoot === root) return false;
		watcher?.close();
		watchedRoot = root;
		watcher = watchFiles(root, { recursive: true }, (_event, name) => {
			const at = epoch();
			if (name === null) return;
			const file = path.join(root, name.toString());
			if (!relevant(file)) return;
			if (dropNext) {
				dropNext = false;
				print({ type: "dropped", file });
				return;
			}
			request({ reason: "event", firstEventAt: at, events: [file] });
		});
		print({ type: "watching", root });
		return true;
	};

	const start = () => {
		if (running || !pending) return;
		running = rebuild(pending).finally(() => {
			running = undefined;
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
	commands.close();
	watcher?.close();
	await running;
	await session.close();
	return code;
}
