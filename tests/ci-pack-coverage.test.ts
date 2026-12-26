import { expect, test } from "vitest";
import { ciPackCoverage } from "../scripts/ci-pack-coverage.ts";

test("supplies each workflow test stage with its requested runtime pack profiles", async () => {
	const { problems } = await ciPackCoverage();
	expect(problems).toEqual([]);
});
