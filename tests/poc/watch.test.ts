import {
	cpSync,
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import type { WatchMessage } from "../../bench/poc/scaling/harness.ts";
import { CommandProducers } from "../../src/asset-producers.ts";
import { build as driverBuild, BuildSession } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { isLinuxPackTarget } from "../../src/driver/pack.ts";
import { Trace } from "../../src/driver/trace.ts";
import { watchBuilds } from "../../src/driver/watch.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	hostTarget,
	matchesNode,
	preparedPack,
	processNaming,
	project,
	removeProjects,
	sourceProject,
	stopped,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** Edits the first leaf of `file` and returns the edited file's absolute path. */
function editFirstLeafOf(target: Project, file: string, offset: number): string {
	const leaf = target.graph.leaves.find((entry) => entry.file === file)!;
	const values = leafConstants(target.options, leaf);
	values[0] = offset;
	editLeaf(target.graph, leaf, values);
	return path.join(target.graph.root, file);
}

/**
 * Saves `text` in one step, as most editors do. A watcher on Linux also reports a file that
 * was emptied to be written, and a build that reads it then refuses to publish.
 */
function save(file: string, text: string): void {
	const staged = `${file}.saving`;
	writeFileSync(staged, text);
	renameSync(staged, file);
}

function sawChange(file: string) {
	return (message: WatchMessage) =>
		message.type === "build" &&
		((message.changedInputs as Array<string> | undefined) ?? []).includes(file);
}

async function withWatch(
	target: Project,
	pack: string,
	args: ReadonlyArray<string>,
	use: (watcher: WatchProcess) => Promise<void>,
): Promise<void> {
	const watcher = new WatchProcess({
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		pack,
		args,
	});
	try {
		expect((await watcher.build(0, 60_000)).ok).toBe(true);
		await use(watcher);
	} finally {
		await watcher.quit();
	}
}

test("a build whose source is edited while an asset is produced writes no image", async () => {
	const program = (prefix: string) => `import { embedFile } from "maligator:assets";
console.log("${prefix}", embedFile("./label.txt").text());
`;
	const target = sourceProject({ "main.js": program("first"), "label.txt": "label" });
	const seen = Promise.withResolvers<void>();
	let edited = false;
	const assetProducers = new (class extends CommandProducers {
		override async prepare(): Promise<void> {
			if (edited) return;
			edited = true;
			save(target.graph.entry, program("second"));
			await seen.promise;
		}
	})("build", () => {});
	const session = new BuildSession();
	const options: BuildOptions = {
		entry: target.graph.entry,
		output: target.output,
		product: "portable",
		store: target.store,
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		persistence: "full",
		assetProducers,
	};
	const controller = new AbortController();
	const builds: Array<{ trace: Trace; published: boolean; error?: unknown }> = [];
	const watching = watchBuilds(
		{
			options,
			session: () => session,
			acceptEvent: (file) => {
				// Events of the files' creation can still arrive, also after the edit.
				if (edited && path.basename(file) === "main.js") seen.resolve();
				return true;
			},
			async rebuild() {
				const trace = new Trace();
				try {
					await driverBuild(options, trace, session);
					builds.push({ trace, published: existsSync(target.output) });
					controller.abort();
					return true;
				} catch (error) {
					builds.push({ trace, published: existsSync(target.output), error });
					return false;
				}
			},
		},
		controller.signal,
	);
	await watching.done;
	expect(builds.map(({ published }) => published)).toEqual([false, true]);
	expect(String(builds[0]!.error)).toContain("main.js changed during the build");
	// The second build compiles the edited entry and keeps the module of the asset.
	expect(builds[1]!.trace.counters.portableEmissions).toBeLessThan(
		builds[0]!.trace.counters.portableEmissions,
	);
});

/** Rebuilds `graph.entry` on every change until `drive` is done, and gives each build's success. */
async function watched(
	target: ReturnType<typeof sourceProject>,
	drive: (
		builds: (count: number) => Promise<void>,
		outcomes: ReadonlyArray<boolean>,
	) => Promise<void>,
): Promise<Array<boolean>> {
	const session = new BuildSession();
	const options: BuildOptions = {
		entry: target.graph.entry,
		output: target.output,
		product: "portable",
		store: target.store,
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		persistence: "full",
	};
	const controller = new AbortController();
	const outcomes: Array<boolean> = [];
	const waiting: Array<{ count: number; resolve: () => void }> = [];
	const builds = async (count: number) => {
		if (outcomes.length >= count) return;
		await new Promise<void>((resolve) => {
			waiting.push({ count, resolve });
		});
	};
	const watching = watchBuilds(
		{
			options,
			session: () => session,
			async rebuild() {
				const ok = await driverBuild(options, new Trace(), session).then(
					() => true,
					() => false,
				);
				outcomes.push(ok);
				for (const { count, resolve } of waiting) if (outcomes.length >= count) resolve();
				return ok;
			},
		},
		controller.signal,
	);
	try {
		await builds(1);
		await drive(builds, outcomes);
	} finally {
		controller.abort();
		await watching.done;
	}
	return outcomes;
}

/** Each input has two watchers, of which the slower one has reported a change after this. */
const bothWatchers = async () => await setTimeout(500);

test("one save gives one failed build, and saving the same text again another", async () => {
	const target = sourceProject({ "main.js": "console.log(1);\n" });
	const outcomes = await watched(target, async (builds, soFar) => {
		save(target.graph.entry, "console.log(;\n");
		await builds(2);
		await bothWatchers();
		expect(soFar).toEqual([true, false]);
		save(target.graph.entry, "console.log(;\n");
		await builds(3);
		await bothWatchers();
	});
	expect(outcomes).toEqual([true, false, false]);
});

test("removing an import gives one failed build, and putting it back a good one", async () => {
	const text = "export const value = 1;\n";
	const target = sourceProject({
		"main.js": 'import { value } from "./value.js";\nconsole.log(value);\n',
		"value.js": text,
	});
	const imported = path.join(path.dirname(target.graph.entry), "value.js");
	const outcomes = await watched(target, async (builds, soFar) => {
		rmSync(imported);
		await builds(2);
		await bothWatchers();
		expect(soFar).toEqual([true, false]);
		writeFileSync(imported, text);
		await builds(3);
	});
	expect(outcomes).toEqual([true, false, true]);
});

/** Link arguments that change the executable's bytes but not what it does. */
const RELAYOUT = isLinuxPackTarget(hostTarget)
	? ["--build-id=sha1"]
	: ["-headerpad", "0x8000"];

describe.skipIf(!buildsNative)("watch", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("an edit is rebuilt and published with what Node prints", async () => {
		const target = project();
		await withWatch(target, pack, [], async (watcher) => {
			const after = watcher.messages.length;
			const file = editFirstLeafOf(target, "lib/m01.js", 77);
			const report = await watcher.next(sawChange(file), after, 30_000);
			expect(report?.ok).toBe(true);
			expect(matchesNode(target)).toBe(true);
		});
	});

	test("the sign of a zero that a copied body receives follows an edit and its undoing", async () => {
		const use = (zero: string) => `import { inverse } from "./inverse.js"
console.log([1, 2].map(() => inverse(${zero})).join())
`;
		const target = sourceProject({
			"main.js": use("0"),
			"inverse.js":
				"export function inverse(value) { if (value) return value; return 1 / value }\n",
		});
		await withWatch(target, pack, [], async (watcher) => {
			for (const zero of ["-0", "0"]) {
				const after = watcher.messages.length;
				save(target.graph.entry, use(zero));
				const report = await watcher.next(sawChange(target.graph.entry), after, 30_000);
				expect(report?.ok).toBe(true);
				expect(matchesNode(target)).toBe(true);
			}
		});
	});

	test("a build overtaken by an edit stops before it links, and the next build keeps what it compiled", async () => {
		const target = project();
		const watcher = new WatchProcess({
			entry: target.graph.entry,
			output: target.output,
			store: target.store,
			pack,
			args: ["--workers", "2", "--fault", "stop-in-dispatch"],
		});
		try {
			// Stopped with every module read and the first ones being compiled.
			const pid = processNaming(target.output);
			await stopped({ pid }, 30_000);
			save(
				target.graph.entry,
				`${readFileSync(target.graph.entry, "utf8")}console.log("edited");\n`,
			);
			// In its input before it continues, so it hears of the edit before any reply.
			const told = watcher.command("rebuild");
			process.kill(pid, "SIGCONT");
			await told;

			const stale = await watcher.build(0, 60_000);
			expect(stale.ok).toBe(false);
			expect(stale.error).toContain(`${target.graph.entry} changed during the build`);
			expect(stale.counters!.linkJobs).toBe(0);
			expect(stale.counters!.emissions).toBeGreaterThan(0);

			const next = await watcher.build(watcher.messages.indexOf(stale) + 1, 60_000);
			expect(next.ok).toBe(true);
			expect(matchesNode(target)).toBe(true);
			const clean = build(cleanCopy(target), pack);
			expect(clean.status, clean.stderr).toBe(0);
			expect(next.counters!.emissions ?? 0).toBeLessThan(
				clean.trace!.counters.emissions!,
			);
		} finally {
			await watcher.quit();
		}
	});

	test("an edit whose file event is dropped is built with the next event", async () => {
		const target = project();
		await withWatch(target, pack, [], async (watcher) => {
			await watcher.command("drop-next-event");
			const after = watcher.messages.length;
			editFirstLeafOf(target, "lib/m02.js", 61);
			expect(
				await watcher.next((message) => message.type === "dropped", after, 5_000),
			).toBeDefined();
			const next = editFirstLeafOf(target, "lib/m03.js", 62);
			expect((await watcher.next(sawChange(next), after, 30_000))?.ok).toBe(true);
			expect(matchesNode(target)).toBe(true);
		});
	});

	test("a rebuild after the pack manifest is replaced at the same path links what a clean build with it links", async () => {
		const target = project();
		const copy = path.join(target.root, "pack");
		cpSync(path.dirname(pack), copy, { recursive: true });
		const manifest = path.join(copy, "pack.json");
		const original = readFileSync(manifest, "utf8");
		await withWatch(target, manifest, ["--placement", "production"], async (watcher) => {
			const before = executableDigest(target);
			// Same identity, other link arguments: only the manifest's content changed.
			const parsed = JSON.parse(original) as { linkArgs: Array<string> };
			writeFileSync(
				manifest,
				JSON.stringify({
					...parsed,
					linkArgs: [...parsed.linkArgs, ...RELAYOUT],
				}),
			);
			const after = watcher.messages.length;
			await watcher.command("rebuild");
			expect((await watcher.build(after)).ok).toBe(true);

			const clean = cleanCopy(target);
			expect(build(clean, manifest).status).toBe(0);
			expect(executableDigest(clean)).not.toBe(before);
			expect(executableDigest(target)).toBe(executableDigest(clean));
		});
	});

	test("a reply from the previous generation is rejected during a rebuild", async () => {
		const target = project();
		await withWatch(
			target,
			pack,
			["--workers", "2", "--fault", "duplicate-late-reply"],
			async (watcher) => {
				const after = watcher.messages.length;
				const file = editFirstLeafOf(target, "lib/m04.js", 63);
				const report = await watcher.next(sawChange(file), after, 30_000);
				expect(report?.ok).toBe(true);
				expect((report!.rejectedReplies ?? []).map((entry) => entry.reason)).toContain(
					"stale generation",
				);
				expect(matchesNode(target)).toBe(true);
			},
		);
	});
});
