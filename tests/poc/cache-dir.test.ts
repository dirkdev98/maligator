import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { cli } from "../../bench/poc/scaling/harness.ts";
import type { TraceDocument } from "../../bench/poc/scaling/harness.ts";
import {
	buildsNative,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
	scratchRoot,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** A CLI build with `MALIGATOR_CACHE_DIR` set and only the given store flags. */
function buildWithCacheDir(
	target: Project,
	pack: string,
	cacheDirectory: string,
	args: ReadonlyArray<string> = [],
): { status: number | null; stderr: string; trace: TraceDocument } {
	const traceFile = path.join(
		target.root,
		`trace-${Math.random().toString(36).slice(2)}.json`,
	);
	const result = spawnSync(
		process.execPath,
		[
			cli,
			"build",
			target.graph.entry,
			"-o",
			target.output,
			"--pack",
			pack,
			"--trace",
			traceFile,
			...args,
		],
		{ encoding: "utf8", env: { ...process.env, MALIGATOR_CACHE_DIR: cacheDirectory } },
	);
	return {
		status: result.status,
		stderr: result.stderr,
		trace: JSON.parse(readFileSync(traceFile, "utf8")) as TraceDocument,
	};
}

/** Product heads a store holds, wherever under `root` the store sits. */
function productHeads(root: string): Array<string> {
	if (!existsSync(root)) return [];
	return readdirSync(root, { recursive: true, encoding: "utf8" }).filter(
		(entry) =>
			path.basename(path.dirname(entry)) === "product" && entry.endsWith(".json"),
	);
}

describe.skipIf(!buildsNative)("R11 MALIGATOR_CACHE_DIR", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("without --store the records live under MALIGATOR_CACHE_DIR and are reused from there", () => {
		const target = project();
		const cacheDirectory = path.join(scratchRoot(), "cache");
		const cold = buildWithCacheDir(target, pack, cacheDirectory);
		expect(cold.status, cold.stderr).toBe(0);
		expect(productHeads(cacheDirectory)).toHaveLength(1);
		expect(matchesNode(target)).toBe(true);
		expect(buildWithCacheDir(target, pack, cacheDirectory).trace.mode).toBe("unchanged");
	});

	test("--store takes precedence over MALIGATOR_CACHE_DIR", () => {
		const target = project();
		const cacheDirectory = path.join(scratchRoot(), "cache");
		const result = buildWithCacheDir(target, pack, cacheDirectory, [
			"--store",
			target.store,
		]);
		expect(result.status, result.stderr).toBe(0);
		expect(productHeads(target.store)).toHaveLength(1);
		expect(existsSync(cacheDirectory)).toBe(false);
	});
});
