import { createHash } from "node:crypto";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import { sampleIoPublication } from "../bench/poc/controls/io-cost.ts";

test("the spawn sample runs before any live image exists", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-io-spawn-"));
	try {
		const files = {
			live: path.join(directory, "live"),
			staged: path.join(directory, "stage"),
		};
		const rows: Array<string> = [];
		const failure = sampleIoPublication(
			"spawn",
			files,
			"unused",
			() => rows.push("launched"),
			(row, work) => {
				rows.push(row);
				work();
			},
		);
		expect(failure).toBeUndefined();
		expect(rows).toEqual(["spawn baseline", "launched"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test.each([true, false])(
	"a publication sample checks the bytes written by the measured operation: %s",
	(matches) => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-io-publish-"));
		try {
			const files = {
				live: path.join(directory, "live"),
				staged: path.join(directory, "stage"),
			};
			const expected = createHash("sha256").update("next").digest("hex");
			const publish = () => {
				writeFileSync(files.staged, matches ? "next" : "corrupt");
				renameSync(files.staged, files.live);
			};
			const run = () =>
				sampleIoPublication("write", files, expected, publish, (_row, work) => work());
			if (matches) expect(run()).toBeUndefined();
			else expect(run).toThrow(/published wrong bytes/);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	},
);
