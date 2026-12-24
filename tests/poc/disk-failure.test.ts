import { chmodSync, readdirSync, readFileSync, statSync, truncateSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { editLeaf, leafConstants } from "../../bench/poc/scaling/graph.ts";
import { matchesOracle, oracle } from "../../bench/poc/scaling/harness.ts";
import { isWholeImage } from "../../src/driver/image/extent.ts";
import { decodeRecord } from "../../src/store/store.ts";
import {
	build,
	buildsNative,
	executableDigest,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

const INPUTS = [["7"], ["-3"]];

function editFirstLeaf(target: Project, file: string): void {
	const leaf = target.graph.leaves.find((entry) => entry.file === file)!;
	const values = leafConstants(target.options, leaf);
	values[0] = values[0]! + 1;
	editLeaf(target.graph, leaf, values);
}

/** Every file under `root`, depth first. */
function filesUnder(root: string): Array<string> {
	return readdirSync(root, { recursive: true, encoding: "utf8" })
		.map((entry) => path.join(root, entry))
		.filter((file) => statSync(file).isFile());
}

/** Takes write permission away from a directory tree, or gives it back. */
function setWritable(root: string, writable: boolean): void {
	const entries = [root, ...readdirSync(root, { recursive: true, encoding: "utf8" })];
	for (const entry of entries) {
		const file = entry === root ? root : path.join(root, entry);
		const directory = statSync(file).isDirectory();
		chmodSync(file, writable ? (directory ? 0o755 : 0o644) : directory ? 0o555 : 0o444);
	}
}

/** Builds after an edit while `fail` holds, and requires the previous executable to survive it. */
function failedEditKeepsProduct(
	target: Project,
	pack: string,
	fail: { readonly args?: ReadonlyArray<string>; readonly during?: () => () => void },
): string {
	expect(build(target, pack).status).toBe(0);
	const before = executableDigest(target);
	const previous = oracle(target.graph.entry, INPUTS);
	editFirstLeaf(target, "lib/m03.js");
	const restore = fail.during?.() ?? (() => {});
	let error: string;
	try {
		const result = build(target, pack, fail.args);
		expect(result.status).not.toBe(0);
		error = String(result.trace?.error ?? result.stderr);
	} finally {
		restore();
	}
	expect(executableDigest(target)).toBe(before);
	expect(matchesOracle(target.output, previous).ok).toBe(true);
	return error;
}

function recoversOnHealthyDisk(target: Project, pack: string): void {
	const healthy = build(target, pack);
	expect(healthy.status, healthy.stderr).toBe(0);
	expect(matchesNode(target)).toBe(true);
	expect(build(target, pack).trace!.mode).toBe("unchanged");
}

describe.skipIf(!buildsNative)("R11 disk failure", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("a store that cannot be written fails the build, keeps the previous executable and recovers once writable", () => {
		const target = project();
		const error = failedEditKeepsProduct(target, pack, {
			during: () => {
				setWritable(target.store, false);
				return () => setWritable(target.store, true);
			},
		});
		expect(error).toContain("EACCES");
		recoversOnHealthyDisk(target, pack);
	});

	test("a destination directory that cannot be written fails the build and keeps the previous executable", () => {
		const target = project();
		const directory = path.dirname(target.output);
		const error = failedEditKeepsProduct(target, pack, {
			during: () => {
				chmodSync(directory, 0o555);
				return () => chmodSync(directory, 0o755);
			},
		});
		expect(error).toContain(`${directory} can't be written`);
		expect(readdirSync(directory).filter((entry) => entry.startsWith("."))).toEqual([]);
		recoversOnHealthyDisk(target, pack);
	});

	test("a record write that fails midway publishes nothing and leaves no record a later build trusts", () => {
		const target = project();
		const error = failedEditKeepsProduct(target, pack, {
			args: ["--fault", "fail-record-write"],
		});
		expect(error).toContain(`the disk that holds ${target.store} is full`);
		const temporaries = path.join(target.store, "tmp");
		expect(readdirSync(temporaries)).toEqual([]);
		const damaged = ["records", "local"]
			.flatMap((area) => filesUnder(path.join(target.store, area)))
			.filter((file) => file.endsWith(".json"))
			.filter((file) => decodeRecord(readFileSync(file)) === undefined);
		expect(damaged).toEqual([]);
		recoversOnHealthyDisk(target, pack);
	});

	test("an executable that the linker wrote only a part of is told from a whole one", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		expect(isWholeImage(target.output)).toBe(true);
		const { size } = statSync(target.output);
		for (const length of [size - 1, size >> 1, 100, 0]) {
			truncateSync(target.output, length);
			expect(isWholeImage(target.output)).toBe(false);
		}
	});

	test("a store that fills after publication still reports the published build as a success", () => {
		const target = project();
		expect(build(target, pack).status).toBe(0);
		editFirstLeaf(target, "lib/m03.js");
		const filled = build(target, pack, ["--fault", "fail-local-write"]);
		expect(filled.status, filled.stderr).toBe(0);
		expect(String(filled.trace!.details.identitiesNotRecorded)).toContain("is full");
		expect(matchesNode(target)).toBe(true);
		expect(build(target, pack).trace!.mode).toBe("unchanged");
	});
});
