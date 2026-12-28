import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
	differenceAfterEdits,
	writeEdits,
} from "../../scripts/frontend-edit-differential.ts";
import type { EditTotals } from "../../scripts/frontend-edit-differential.ts";
import { Store } from "../../src/store/store.ts";

// `scripts/frontend-edit-differential.ts` goes on from here with more modules.
const BATCHES = [1, 101, 201, 301];
const BATCH = 60;

describe("a module after a row of random edits", () => {
	let root = "";
	beforeAll(() => {
		root = mkdtempSync(path.join(tmpdir(), "mal-edits-"));
		new Store(root);
	});
	afterAll(() => rmSync(root, { recursive: true, force: true }));

	test.each(BATCHES)(
		"is what a clean job makes of it, in a session and after a restart, from seed %i",
		(first) => {
			const totals: EditTotals = {
				edits: 0,
				accepted: 0,
				taken: 0,
				parsed: 0,
				lowered: 0,
				loweredCleanly: 0,
			};
			for (let seed = first; seed < first + BATCH; seed++)
				expect(
					{ seed, difference: differenceAfterEdits(writeEdits(seed), root, totals) },
					"node scripts/frontend-edit-differential.ts --count 1 --seed has the edit",
				).toEqual({ seed, difference: undefined });
			// Without this the comparison would hold for jobs that all start over.
			expect(totals.taken).toBeGreaterThan(0);
			expect(totals.lowered).toBeLessThan(totals.loweredCleanly);
		},
	);
});
