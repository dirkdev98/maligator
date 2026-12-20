import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import {
	executableDigest,
	matchesNode,
	preparedPack,
	processNaming,
	project,
	removeProjects,
	stopped,
	watchesWithDefaults,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** Sets the first constant of the first leaf of `lib/m02.js`; returns the file's absolute path. */
function editM02(target: Project, value: number): string {
	const leaf = target.graph.leaves.find((entry) => entry.file === "lib/m02.js")!;
	const values = leafConstants(target.options, leaf);
	values[0] = value;
	editLeaf(target.graph, leaf, values);
	return path.join(target.graph.root, leaf.file);
}

function continueIfRunning(pid: number): void {
	try {
		process.kill(pid, "SIGCONT");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

describe.skipIf(!watchesWithDefaults)("watch without file events", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("an edit whose every file event is lost is found and built by the idle rescan", async () => {
		const target = project();
		const watcher = new WatchProcess({
			entry: target.graph.entry,
			output: target.output,
			store: target.store,
			pack,
		});
		try {
			expect((await watcher.build(0, 60_000)).ok).toBe(true);
			await watcher.command("drop-events");
			const after = watcher.messages.length;
			const file = editM02(target, 71);
			const report = await watcher.next(
				(message) =>
					message.type === "build" &&
					((message.changedInputs as Array<string> | undefined) ?? []).includes(file),
				after,
				10_000,
			);
			expect(report?.ok).toBe(true);
			expect(report?.trigger?.reason).toBe("rescan");
			expect(matchesNode(target)).toBe(true);
		} finally {
			await watcher.quit();
		}
	});

	test("an edit made while a build publishes keeps the last product and is published by the idle rescan", async () => {
		const target = project();
		// Every build stops right before it publishes, until the test resumes it.
		const watcher = new WatchProcess({
			entry: target.graph.entry,
			output: target.output,
			store: target.store,
			pack,
			args: ["--fault", "stop-before-publish"],
		});
		let pid: number | undefined;
		const resume = async () => {
			await stopped({ pid }, 10_000);
			process.kill(pid!, "SIGCONT");
		};
		try {
			await watcher.next((message) => message.type === "watching", 0, 10_000);
			pid = processNaming(target.output);
			await resume();
			expect((await watcher.build(0, 60_000)).ok).toBe(true);
			const published = executableDigest(target);
			await watcher.command("drop-events");

			let after = watcher.messages.length;
			editM02(target, 71);
			await stopped({ pid }, 10_000);
			editM02(target, 72);
			process.kill(pid, "SIGCONT");
			const rejected = await watcher.build(after);
			expect(rejected.ok).toBe(false);
			expect(rejected.error).toContain("changed during the build");
			expect(executableDigest(target)).toBe(published);

			after = watcher.messages.length;
			await resume();
			const report = await watcher.build(after);
			expect(report.ok).toBe(true);
			expect(report.trigger?.reason).toBe("rescan");
			expect(matchesNode(target)).toBe(true);
		} finally {
			// A stopped session would never read the quit command.
			if (pid !== undefined) continueIfRunning(pid);
			await watcher.quit();
		}
	});
});
