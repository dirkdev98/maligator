import { existsSync } from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { EDIT_CLASSES, editClass } from "../../bench/poc/edit-fuzz/classes.ts";
import { runLane } from "../../bench/poc/edit-fuzz/lane.ts";
import type { LaneReport } from "../../bench/poc/edit-fuzz/lane.ts";
import {
	preparedPack,
	removeProjects,
	scratchRoot,
	watchesWithDefaults,
} from "./support.ts";

afterAll(removeProjects);

function firstDivergence(report: LaneReport): string {
	return JSON.stringify(report.summary?.firstDivergence ?? null, null, 2);
}

describe.skipIf(!watchesWithDefaults)("edit lane", () => {
	let pack = "";
	beforeAll(() => {
		pack = preparedPack();
	}, 30 * 60_000);

	test("after every edit class the watch session, a restart and a clean build behave like Node and the restart equals the clean build", async () => {
		const report = await runLane({
			seed: 42,
			steps: 0,
			untilCovered: true,
			classes: EDIT_CLASSES,
			pack,
			directory: scratchRoot(),
			log: () => {},
		});
		expect(report.summary?.verdict, firstDivergence(report)).toBe("ok");
		expect(report.summary?.uncovered).toEqual([]);
	}, 120_000);

	test("a restart that keeps its previous executable stops the lane at that step with a reproducer", async () => {
		const report = await runLane({
			seed: 42,
			steps: 3,
			classes: [editClass("export-constant")],
			pack,
			directory: scratchRoot(),
			staleControl: 2,
			log: () => {},
		});
		const failed = report.summary?.firstDivergence;
		expect(failed?.step, firstDivergence(report)).toBe(2);
		expect(failed?.divergences.map((divergence) => divergence.arm)).toContain("restart");
		expect(existsSync(path.join(failed!.reproducer!, "before", "main.js"))).toBe(true);
		expect(existsSync(path.join(failed!.reproducer!, "after", "main.js"))).toBe(true);
	}, 60_000);
});
