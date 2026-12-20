import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	accessSync,
	chmodSync,
	constants,
	existsSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import type { LeafLocation } from "../../bench/poc/scaling/graph.ts";
import { cli, matchesOracle, oracle } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import {
	build,
	canLink,
	damagedLinkInputs,
	executableDigest,
	linkCommand,
	matchesNode,
	preparedPack,
	project,
	recordValue,
	removeProjects,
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

/** Flips one byte inside the last object of the bucket archive the product head lists for `moduleId`. */
function damageBucket(target: Project, moduleId: string): string {
	const directory = path.join(target.store, "records", "product");
	const [head] = readdirSync(directory);
	const record = recordValue<{
		modules: Array<{ id: string; bucket: { archive: string } }>;
	}>(path.join(directory, head!));
	const { archive } = record.modules.find((module) => module.id === moduleId)!.bucket;
	const file = path.join(target.store, "segments", archive.slice(0, 2), archive.slice(2));
	flipByte(file, -9);
	return file;
}

function flipByte(file: string, at: number): void {
	const bytes = readFileSync(file);
	const index = at < 0 ? bytes.length + at : at;
	bytes[index] = bytes[index]! ^ 0xff;
	writeFileSync(file, bytes);
}

/** Leftovers of earlier builds next to the executable: staging directories and the publication lock. */
function destinationLitter(target: Project): Array<string> {
	return readdirSync(path.dirname(target.output)).filter((entry) =>
		entry.startsWith("."),
	);
}

function isExecutable(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Starts a CLI build without waiting for it, so a test can stop, resume or cancel it. */
function startBuild(
	target: Project,
	pack: string,
	args: ReadonlyArray<string>,
): { child: ChildProcess; traceFile: string } {
	const traceFile = path.join(
		target.root,
		`trace-${Math.random().toString(36).slice(2)}.json`,
	);
	const child = spawn(
		process.execPath,
		[
			cli,
			"build",
			target.graph.entry,
			"-o",
			target.output,
			"--pack",
			pack,
			"--store",
			target.store,
			"--trace",
			traceFile,
			...args,
		],
		{ stdio: "ignore" },
	);
	return { child, traceFile };
}

async function stopped(child: ChildProcess): Promise<void> {
	for (;;) {
		if (child.exitCode !== null || child.signalCode !== null)
			throw new Error(
				`build exited (${child.exitCode ?? child.signalCode}) instead of stopping`,
			);
		const state = spawnSync("ps", ["-o", "stat=", "-p", String(child.pid)], {
			encoding: "utf8",
		}).stdout.trim();
		if (state.startsWith("T")) return;
		await sleep(20);
	}
}

async function exited(
	child: ChildProcess,
): Promise<{ code: number | null; signal: string | null }> {
	if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
	return { code: child.exitCode, signal: child.signalCode };
}

describe.skipIf(!canLink)("cache integrity", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a damaged segment of a module edited without changing its code is emitted again before linking", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		damageBucket(target, "lib/m01.js");
		// A blank line shifts every source position in the module but none of its code.
		const file = path.join(target.graph.root, "lib/m01.js");
		writeFileSync(file, `\n${readFileSync(file, "utf8")}`);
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

describe.skipIf(!canLink)("publication", () => {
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

	test("a build whose inputs changed before it published never replaces the newer product", async () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		editSameSize(target, "lib/m03.js");
		const stale = startBuild(target, pack, ["--fault", "stop-before-publish"]);
		await stopped(stale.child);
		editSameSize(target, "lib/m05.js");
		const newer = build(target, pack);
		expect(newer.status, newer.stderr).toBe(0);
		const published = executableDigest(target);
		stale.child.kill("SIGCONT");
		expect((await exited(stale.child)).code).toBe(1);
		const trace = JSON.parse(readFileSync(stale.traceFile, "utf8")) as TraceDocument;
		expect(trace.error).toContain(path.join(target.graph.root, "lib/m05.js"));
		expect(executableDigest(target)).toBe(published);
		expect(matchesNode(target)).toBe(true);
		expect(build(target, pack).trace!.mode).toBe("unchanged");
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

	test("a publisher killed while it holds the destination does not block the next build", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		editSameSize(target, "lib/m06.js");
		expect(build(target, pack, ["--fault", "kill-before-publish"]).status).toBeNull();
		const result = build(target, pack);
		expect(result.status, result.stderr).toBe(0);
		expect(destinationLitter(target)).toEqual([]);
		expect(matchesNode(target)).toBe(true);
	});

	test("a failed link keeps the previous executable runnable and leaves nothing behind", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		const before = executableDigest(target);
		const expected = oracle(target.graph.entry, INPUTS);
		const failing = path.join(target.root, "failing-pack.json");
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
		expect(result.trace!.error).toContain("ld exited");
		expect(executableDigest(target)).toBe(before);
		expect(matchesOracle(target.output, expected).ok).toBe(true);
		expect(destinationLitter(target)).toEqual([]);
		expect(build(target, pack).status).toBe(0);
		expect(existsSync(target.output) && matchesNode(target)).toBe(true);
	});
});
