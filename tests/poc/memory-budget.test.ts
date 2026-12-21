import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { canonicalRecords } from "../../bench/poc/scaling/determinism.ts";
import {
	build,
	buildsNative,
	DRIVER_HOSTS,
	driverFor,
	executableDigest,
	matchesNode,
	preparedPack,
	project,
	removeProjects,
} from "./support.ts";
import type { Project } from "./support.ts";

afterAll(removeProjects);

/** Small enough that V8's default heap limit of a helper alone would exceed it. */
const BUDGET_MIB = 768;

function lostToMemory(trace: { details: Record<string, unknown> }): Array<unknown> {
	return ((trace.details.lostWorkers ?? []) as Array<{ cause: string }>).filter((lost) =>
		/memory limit/.test(lost.cause),
	);
}

describe.skipIf(!buildsNative).each(DRIVER_HOSTS)(
	"memory pressure on the %s host",
	(host) => {
		let pack = "";
		let driver: string | undefined;
		beforeAll(() => {
			pack = preparedPack();
			driver = driverFor(host, pack);
		}, 30 * 60_000);

		test("a helper that outgrows its share of the budget is lost and its jobs run again, within the budget", () => {
			const target = project();
			const reference = build(target, pack, ["--workers", "0"], driver);
			expect(reference.status, reference.stderr).toBe(0);
			const expected = {
				records: canonicalRecords(target.store),
				executable: executableDigest(target),
			};

			const copy: Project = {
				...target,
				store: path.join(target.root, "store-pressure"),
			};
			const result = build(
				copy,
				pack,
				[
					"--workers",
					"2",
					"--memory",
					String(BUDGET_MIB),
					"--fault",
					"exhaust-worker-memory",
				],
				driver,
			);
			expect(result.status, result.stderr).toBe(0);
			expect(lostToMemory(result.trace!)).toHaveLength(1);
			expect(result.trace!.counters.jobsRetried).toBeGreaterThan(0);
			expect(result.trace!.resources.maxRSS * 1024).toBeLessThan(BUDGET_MIB * 2 ** 20);
			expect({
				records: canonicalRecords(copy.store),
				executable: executableDigest(copy),
			}).toEqual(expected);
			expect(matchesNode(copy)).toBe(true);
		});
	},
);
