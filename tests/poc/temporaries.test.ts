import { existsSync, readdirSync, utimesSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	build,
	buildsNative,
	exited,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
	startBuild,
	stopped,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** Files a writer left in the store's temporary area. */
function temporaries(target: Project): Array<string> {
	const directory = path.join(target.store, "tmp");
	return existsSync(directory)
		? readdirSync(directory).map((name) => path.join(directory, name))
		: [];
}

/** Backdates files past any grace period, so only their writer's liveness protects them. */
function makeOld(files: ReadonlyArray<string>): void {
	const hourAgo = new Date(Date.now() - 60 * 60_000);
	for (const file of files) utimesSync(file, hourAgo, hourAgo);
}

describe.skipIf(!buildsNative)("R11 temporaries of killed writers", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a writer killed mid-write leaves a temporary that a later build removes once it is old", async () => {
		const target = project();
		const killed = startBuild(target, pack, ["--fault", "stop-in-record-write"]);
		await stopped(killed.child);
		killed.child.kill("SIGKILL");
		await exited(killed.child);
		const left = temporaries(target);
		expect(left.length).toBeGreaterThan(0);

		const fresh = build(target, pack);
		expect(fresh.status, fresh.stderr).toBe(0);
		expect(temporaries(target).sort()).toEqual(left.sort());

		makeOld(left);
		const later = build(target, pack);
		expect(later.status, later.stderr).toBe(0);
		expect(later.trace!.counters.temporariesReclaimed).toBe(left.length);
		expect(temporaries(target)).toEqual([]);
	});

	test("a stopped writer keeps its temporary while another build uses the store, then finishes its write", async () => {
		const target = project();
		const paused = startBuild(target, pack, ["--fault", "stop-in-record-write"]);
		await stopped(paused.child);
		const held = temporaries(target);
		expect(held.length).toBeGreaterThan(0);
		makeOld(held);

		const other: Project = { ...target, output: path.join(target.root, "out", "other") };
		const concurrent = build(other, pack);
		expect(concurrent.status, concurrent.stderr).toBe(0);
		expect(concurrent.trace!.counters.temporariesReclaimed).toBe(0);
		expect(temporaries(target).sort()).toEqual(held.sort());

		paused.child.kill("SIGCONT");
		expect((await exited(paused.child)).code).toBe(0);
		expect(temporaries(target)).toEqual([]);
		expect(matchesNode(target)).toBe(true);
	});
});
