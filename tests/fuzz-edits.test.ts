import { expect, test } from "vitest";
import { editProject } from "../scripts/fuzz/edit-project.ts";
import { runEditSequence } from "../scripts/fuzz/edit-sequence.ts";

const smokeEdits = new Set([
	"unchanged-save",
	"damage-cache-record",
	"independent-body",
	"duplicate-declaration",
	"remove-duplicate-declaration",
	"retarget-symlink",
	"change-resolution-conditions",
	"restore-resolution-conditions",
	"use-custom-type-stripper",
	"change-custom-type-stripper",
	"restore-compact-type-stripper",
]);

test.each([42, 419, 0x7d80ec38])(
	"retained builds agree with empty-cache builds after seeded edits (%i)",
	(seed) => {
		const steps = editProject(seed).edits.flatMap((edit, index) =>
			smokeEdits.has(edit.name) ? [index + 1] : [],
		);
		const result = runEditSequence(seed, { steps });
		expect(result.findings).toEqual([]);
		expect(result.counts.edits).toBe(smokeEdits.size);
		expect(result.counts.fragmentHits).toBeGreaterThan(0);
		expect(result.counts.damagedRecords).toBeGreaterThan(0);
		expect(result.counts.duplicateDiagnostics).toBeGreaterThan(0);
		expect(result.counts.warningBuilds).toBeGreaterThan(0);
		expect(result.counts.cUnits).toBeGreaterThan(0);
	},
);
