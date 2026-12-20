import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import {
	canLink,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
} from "./support.ts";

afterAll(removeProjects);

describe.skipIf(!canLink)("watch without file events", () => {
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
			const leaf = target.graph.leaves.find((entry) => entry.file === "lib/m02.js")!;
			const values = leafConstants(target.options, leaf);
			values[0] = 71;
			editLeaf(target.graph, leaf, values);
			const file = path.join(target.graph.root, leaf.file);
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
});
