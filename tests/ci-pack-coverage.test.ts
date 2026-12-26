import { expect, test } from "vitest";
import { ciPackCoverageProblems } from "../scripts/ci-pack-coverage.ts";

test("supplies each workflow test stage with its requested runtime pack profiles", async () => {
	await expect(ciPackCoverageProblems()).resolves.toEqual([]);
});
