import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import { verifyIoPublication } from "../bench/poc/controls/io-publication.ts";

test("the spawn sample can precede the first publication without requiring a live file", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-io-publication-"));
	try {
		verifyIoPublication("spawn", path.join(directory, "live"), "expected-digest");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("an actual publication still fails verification when it wrote the wrong bytes", () => {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-io-publication-"));
	try {
		const file = path.join(directory, "live");
		writeFileSync(file, "wrong generation");
		expect(() => verifyIoPublication("copy", file, "expected-digest")).toThrow(
			/published wrong bytes/,
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
