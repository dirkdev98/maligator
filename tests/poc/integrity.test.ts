import {
	accessSync,
	chmodSync,
	constants,
	cpSync,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import type { LeafLocation } from "../../bench/poc/scaling/graph.ts";
import { matchesOracle, oracle } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import {
	bucketFile,
	build,
	buildsNative,
	damagedLinkInputs,
	executableDigest,
	exited,
	expectControlBytes,
	flipByte,
	linkCommand,
	matchesNode,
	outputs,
	preparedPack,
	project,
	removeProjects,
	sourceProject,
	startBuild,
	stopped,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const INPUTS = [["7"], ["-3"]];

function editSameSize(target: Project, file: string): void {
	const leaf = leafIn(target, file);
	const values = leafConstants(target.options, leaf);
	values[0] = values[0]! < 10 ? (values[0]! + 1) % 10 : 10 + ((values[0]! - 9) % 90);
	editLeaf(target.graph, leaf, values);
}

function leafIn(target: Project, file: string): LeafLocation {
	return target.graph.leaves.find((leaf) => leaf.file === file)!;
}

/** Damages the last object of the archive the product head lists for `moduleId`. */
function damageBucket(target: Project, moduleId: string): string {
	const file = bucketFile(target.store, moduleId);
	flipByte(file);
	return file;
}

/** Leftovers of earlier builds next to the executable: staging directories, the publication lock and request. */
function destinationLitter(target: Project): Array<string> {
	return readdirSync(path.dirname(target.output)).filter((entry) =>
		entry.startsWith("."),
	);
}

/** What a build started with `startBuild` wrote to its trace before it exited. */
function traceOf(started: { readonly traceFile: string }): TraceDocument & {
	readonly superseded?: boolean;
} {
	return JSON.parse(readFileSync(started.traceFile, "utf8")) as TraceDocument;
}

/** A second program, with other code than `project()`'s, published to `target`'s output. */
function otherEntry(target: Project): Project {
	return { ...project({ leaves: 32, modules: 4 }), output: target.output };
}

function isExecutable(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

describe.skipIf(!buildsNative)("cache integrity", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a damaged segment of a module edited without changing its code is emitted again before linking", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		damageBucket(target, "lib/m01.js");
		// A trailing comment changes the module's bytes but neither its code nor any
		// source position, which stack traces and definition rows record.
		const file = path.join(target.graph.root, "lib/m01.js");
		writeFileSync(file, `${readFileSync(file, "utf8")}// edited\n`);
		// Without it the unchanged link inputs would keep the executable and nothing links.
		rmSync(target.output);
		const result = build(target, pack);
		expect(result.status, result.stderr).toBe(0);
		expect(damagedLinkInputs(linkCommand(result, target.store)!)).toEqual([]);
		expect(executableDigest(target)).toBe(before);
		expect(matchesNode(target)).toBe(true);
	});

	test("a damaged segment that a build without records emits byte for byte is replaced before linking", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		damageBucket(target, "lib/m01.js");
		rmSync(path.join(target.store, "records"), { recursive: true });
		const result = build(target, pack);
		expect(result.status, result.stderr).toBe(0);
		expect(damagedLinkInputs(linkCommand(result, target.store)!)).toEqual([]);
		expect(executableDigest(target)).toBe(before);
	});

	test("a damaged order file is rewritten before a relink hands it to the linker", () => {
		const target = project();
		const first = build(target, pack);
		expect(first.status).toBe(0);
		const before = executableDigest(target);
		const { orderFile } = linkCommand(first, target.store)!;
		flipByte(orderFile, 4);
		rmSync(target.output);
		const result = build(target, pack);
		expect(result.status, result.stderr).toBe(0);
		expect(result.trace!.mode).toBe("relinked");
		expect(damagedLinkInputs(linkCommand(result, target.store)!)).toEqual([]);
		expect(executableDigest(target)).toBe(before);
	});
});

describe.skipIf(!buildsNative)("publication", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("an executable that lost its execute permission is published again", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		chmodSync(target.output, 0o644);
		const result = build(target, pack);
		expect(result.status, result.stderr).toBe(0);
		expect(result.trace!.mode).not.toBe("unchanged");
		expect(isExecutable(target.output)).toBe(true);
		expect(matchesNode(target)).toBe(true);
	});

	test("a build whose inputs changed before it published leaves the previous product in place", async () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		const expected = oracle(target.graph.entry, INPUTS);
		editSameSize(target, "lib/m03.js");
		const stale = startBuild(target, pack, ["--fault", "stop-before-publish"]);
		await stopped(stale.child);
		editSameSize(target, "lib/m05.js");
		stale.child.kill("SIGCONT");
		expect((await exited(stale.child)).code).toBe(1);
		expect(traceOf(stale).error).toContain(path.join(target.graph.root, "lib/m05.js"));
		expect(executableDigest(target)).toBe(before);
		expect(matchesOracle(target.output, expected).ok).toBe(true);
		expect(build(target, pack).status).toBe(0);
		expect(matchesNode(target)).toBe(true);
	});

	/** A build of an unchanged program, paused before it takes the lock to confirm the product. */
	async function pausedUnchanged(target: Project) {
		expect(build(target, pack).status).toBe(0);
		const paused = startBuild(target, pack, ["--fault", "stop-before-publish"]);
		await stopped(paused.child);
		return paused;
	}

	test("an unchanged build whose source changed before it confirmed fails and leaves the product to the next build", async () => {
		const target = project();
		const expected = oracle(target.graph.entry, INPUTS);
		const stale = await pausedUnchanged(target);
		editSameSize(target, "lib/m03.js");
		stale.child.kill("SIGCONT");
		expect((await exited(stale.child)).code).toBe(1);
		expect(traceOf(stale).error).toContain(path.join(target.graph.root, "lib/m03.js"));
		expect(matchesOracle(target.output, expected).ok).toBe(true);
		expect(build(target, pack).status).toBe(0);
		expect(matchesNode(target)).toBe(true);
	});

	test("an unchanged build whose link moved before it confirmed builds what the link names now", async () => {
		const target = sourceProject({
			"value.js": "export const value = 1\n",
			"other.js": "export const value = 2\n",
			"main.js": 'import { value } from "./link.js"\nconsole.log(value)\n',
		});
		const link = path.join(target.graph.root, "link.js");
		symlinkSync("value.js", link);
		const rebuilt = await pausedUnchanged(target);
		rmSync(link);
		symlinkSync("other.js", link);
		rebuilt.child.kill("SIGCONT");
		// It pauses again before it publishes the program it now builds.
		await stopped(rebuilt.child);
		rebuilt.child.kill("SIGCONT");
		expect((await exited(rebuilt.child)).code).toBe(0);
		expect(outputs(target).product).toBe("2\n");
	});

	test("an unchanged build that a newer build of another program overtook does not confirm", async () => {
		const older = project();
		const newer = otherEntry(older);
		const stale = await pausedUnchanged(older);
		const published = build(newer, pack);
		expect(published.status, published.stderr).toBe(0);
		const digest = executableDigest(newer);
		stale.child.kill("SIGCONT");
		expect((await exited(stale.child)).code).toBe(1);
		expect(traceOf(stale).superseded).toBe(true);
		expect(executableDigest(newer)).toBe(digest);
		expect(matchesNode(newer)).toBe(true);
	});

	test("a failed newer build cancels an unchanged confirmation and leaves the previous product runnable", async () => {
		const older = project();
		const newer = otherEntry(older);
		const expected = oracle(older.graph.entry, INPUTS);
		const stale = await pausedUnchanged(older);
		const digest = executableDigest(older);
		try {
			writeFileSync(newer.graph.entry, "export const =");
			expect(build(newer, pack).status).toBe(1);
		} finally {
			stale.child.kill("SIGCONT");
		}
		expect((await exited(stale.child)).code).toBe(1);
		expect(traceOf(stale).superseded).toBe(true);
		expect(executableDigest(older)).toBe(digest);
		expect(matchesOracle(older.output, expected).ok).toBe(true);
	});

	test.each(["older", "newer"] as const)(
		"of two builds of successive edits, the newer one's product stays when the %s one resumes first",
		async (first) => {
			const target = project();
			expect(build(target, pack).status).toBe(0);
			const builds = {} as Record<"older" | "newer", ReturnType<typeof startBuild>>;
			for (const [age, file] of [
				["older", "lib/m03.js"],
				["newer", "lib/m05.js"],
			] as const) {
				editSameSize(target, file);
				builds[age] = startBuild(target, pack, ["--fault", "stop-before-publish"]);
				await stopped(builds[age].child);
			}
			const codes = { older: 1, newer: 0 };
			for (const age of [first, first === "older" ? "newer" : "older"] as const) {
				builds[age].child.kill("SIGCONT");
				expect((await exited(builds[age].child)).code, age).toBe(codes[age]);
			}
			expect(traceOf(builds.older).superseded).toBe(true);
			expectControlBytes(target, pack);
			expect(build(target, pack).trace!.mode).toBe("unchanged");
		},
	);

	test("an older build of another program never replaces what a newer build published", async () => {
		const older = project();
		const newer = otherEntry(older);
		const stale = startBuild(older, pack, ["--fault", "stop-before-publish"]);
		await stopped(stale.child);
		const published = build(newer, pack);
		expect(published.status, published.stderr).toBe(0);
		const digest = executableDigest(newer);
		stale.child.kill("SIGCONT");
		expect((await exited(stale.child)).code).toBe(1);
		expect(traceOf(stale).superseded).toBe(true);
		expect(executableDigest(newer)).toBe(digest);
		expect(matchesNode(newer)).toBe(true);
	});

	test("an older build that a newer one overtook while it compiled stops without linking", async () => {
		const older = project();
		const newer = otherEntry(older);
		const stale = startBuild(older, pack, [
			"--workers",
			"2",
			"--fault",
			"stop-in-dispatch",
		]);
		await stopped(stale.child);
		const published = build(newer, pack);
		expect(published.status, published.stderr).toBe(0);
		stale.child.kill("SIGCONT");
		expect((await exited(stale.child)).code).toBe(1);
		expect(traceOf(stale).superseded).toBe(true);
		expect(traceOf(stale).counters.linkJobs).toBe(0);
		expect(matchesNode(newer)).toBe(true);
	});

	test("an older build of another program never replaces a product a newer build found unchanged", async () => {
		const older = project();
		const newer = otherEntry(older);
		expect(build(newer, pack).status).toBe(0);
		const digest = executableDigest(newer);
		const stale = startBuild(older, pack, ["--fault", "stop-before-publish"]);
		await stopped(stale.child);
		expect(build(newer, pack).trace!.mode).toBe("unchanged");
		stale.child.kill("SIGCONT");
		expect((await exited(stale.child)).code).toBe(1);
		expect(traceOf(stale).superseded).toBe(true);
		expect(executableDigest(newer)).toBe(digest);
		expect(matchesNode(newer)).toBe(true);
	});

	test("a build cancelled after linking keeps the previous executable runnable", async () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		const expected = oracle(target.graph.entry, INPUTS);
		editSameSize(target, "lib/m02.js");
		const cancelled = startBuild(target, pack, ["--fault", "stop-before-publish"]);
		await stopped(cancelled.child);
		cancelled.child.kill("SIGTERM");
		cancelled.child.kill("SIGCONT");
		expect((await exited(cancelled.child)).signal).toBe("SIGTERM");
		expect(executableDigest(target)).toBe(before);
		expect(matchesOracle(target.output, expected).ok).toBe(true);
		expect(build(target, pack).status).toBe(0);
		expect(destinationLitter(target)).toEqual([]);
		expect(matchesNode(target)).toBe(true);
	});

	test("a failed link keeps the previous executable runnable and leaves nothing behind", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		const expected = oracle(target.graph.entry, INPUTS);
		const copy = path.join(target.root, "pack");
		cpSync(path.dirname(pack), copy, { recursive: true });
		const failing = path.join(copy, "pack.json");
		const manifest = JSON.parse(readFileSync(pack, "utf8")) as {
			linkArgs: Array<string>;
		};
		writeFileSync(
			failing,
			JSON.stringify({
				...manifest,
				linkArgs: [...manifest.linkArgs, "-no_such_ld_option"],
			}),
		);
		editSameSize(target, "lib/m04.js");
		const result = build(target, failing);
		expect(result.status).not.toBe(0);
		expect(result.trace!.error).toContain("the linker exited");
		expect(executableDigest(target)).toBe(before);
		expect(matchesOracle(target.output, expected).ok).toBe(true);
		expect(destinationLitter(target)).toEqual([]);
		expect(build(target, pack).status).toBe(0);
		expect(existsSync(target.output) && matchesNode(target)).toBe(true);
	});
});
