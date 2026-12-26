import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import { runCorpusProgram } from "../scripts/corpus.ts";

it.each([
	{ outcome: "OK", failure: "" },
	{ outcome: "NODE_FAILS", failure: 'throw new Error("baseline assertion failed");' },
])(
	"reports $outcome for a known native difference with an independent Node baseline",
	async ({ outcome, failure }) => {
		const root = mkdtempSync(path.join(tmpdir(), "mal-corpus-reference-"));
		try {
			mkdirSync(path.join(root, "work"));
			writeFileSync(
				path.join(root, "work", "fixture.mjs"),
				`console.log("fixture output");\n${failure}\n`,
			);
			const native = path.join(root, "app");
			writeFileSync(
				native,
				'#!/bin/sh\necho "WebAssembly is not defined" >&2\nexit 1\n',
				{
					mode: 0o755,
				},
			);
			const cli = path.join(root, "driver.mjs");
			writeFileSync(cli, `console.log(${JSON.stringify(native)});\n`);

			const result = await runCorpusProgram(
				"webpack",
				"fixture.mjs",
				[process.execPath, cli],
				root,
			);
			expect(result.verdict).toBe(outcome);
			if (failure) {
				expect(result.detail).toContain("baseline assertion failed");
				expect(result.native).toBeUndefined();
			}
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	},
);
