import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import { WatchProcess } from "../../bench/poc/scaling/harness.ts";
import type { WatchMessage } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	buildsNative,
	cleanCopy,
	executableDigest,
	hostTarget,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
	watchesWithDefaults,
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

/** Link arguments that change the executable's bytes but not what it does. */
const RELAYOUT =
	hostTarget === "x86_64-unknown-linux-gnu"
		? ["--build-id=sha1"]
		: ["-headerpad", "0x8000"];

describe.skipIf(!buildsNative)("watch", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test.skipIf(!watchesWithDefaults)(
		"an edit is rebuilt and published with what Node prints",
		async () => {
			const target = project();
			await withWatch(target, pack, [], async (watcher) => {
				const after = watcher.messages.length;
				const file = editFirstLeafOf(target, "lib/m01.js", 77);
				const report = await watcher.next(sawChange(file), after, 30_000);
				expect(report?.ok).toBe(true);
				expect(matchesNode(target)).toBe(true);
			});
		},
	);

	test.skipIf(!watchesWithDefaults)(
		"an edit whose file event is dropped is built with the next event",
		async () => {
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
		},
	);

	test("a rebuild after the pack manifest is replaced at the same path links what a clean build with it links", async () => {
		const target = project();
		const manifest = path.join(target.root, "pack.json");
		const original = readFileSync(pack, "utf8");
		writeFileSync(manifest, original);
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

	test.skipIf(!watchesWithDefaults)(
		"a reply from the previous generation is rejected during a rebuild",
		async () => {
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
		},
	);
});
