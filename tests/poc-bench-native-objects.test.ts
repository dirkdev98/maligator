import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { expect, test } from "vitest";
import type {
	FamilyRecord,
	Options,
	Recording,
} from "../bench/poc/native-backends/records.ts";

const options: Options = {
	target: "arm64-macho",
	minimumOs: "15.0",
	sdk: "15.0",
	allocation: "linear-scan",
	preciseRoots: false,
	realms: false,
};
const option = "arm64-macho/linear-scan/conservative/no-realms";
const family = "branch:branch.mjs#f";
const record = (byte: number): FamilyRecord => ({
	digest: createHash("sha256").update(Uint8Array.of(byte)).digest("hex"),
	objectBytes: 1,
	codeBytes: 4,
	instructions: 1,
});
const original = { [family]: record(0) };

function compare(
	before: Record<string, FamilyRecord>,
	after: Record<string, FamilyRecord>,
	allow: ReadonlyArray<string> = [],
	candidateSource = "source",
	candidateOptions = "options",
) {
	const directory = mkdtempSync(path.join(tmpdir(), "maligator-compare-"));
	try {
		const save = (
			name: string,
			families: Record<string, FamilyRecord>,
			sourceDigest: string,
			optionDigest: string,
		) => {
			const file = path.join(directory, name);
			const recording: Recording = {
				schema: 1,
				compiler: "checkout",
				sources: { digest: sourceDigest, revision: "revision", workloads: {} },
				optionsDigest: optionDigest,
				sets: { [option]: { options, families } },
			};
			writeFileSync(file, JSON.stringify(recording));
			return file;
		};
		return spawnSync(
			process.execPath,
			[
				path.resolve(import.meta.dirname, "../bench/poc/native-backends/objects.ts"),
				"compare",
				save("before.json", before, "source", "options"),
				save("after.json", after, candidateSource, candidateOptions),
				...allow.flatMap((name) => ["--allow", name]),
			],
			{ encoding: "utf8" },
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

test("a changed byte reports its option set and family", () => {
	const result = compare(original, { [family]: record(1) });
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/arm64-macho.*branch\.mjs#f: object changed/);
});

test("a missing family reports its option set even when allowed to change", () => {
	const result = compare(original, {}, [family]);
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/arm64-macho.*branch\.mjs#f: missing family/);
});

test("an extra family reports its option set", () => {
	const result = compare({}, original);
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/arm64-macho.*branch\.mjs#f: extra family/);
});

test("an unchanged family makes its allow entry stale", () => {
	const result = compare(original, original, [family]);
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/stale allow entry: branch:branch\.mjs#f/);
});

test("an explicitly allowed byte change passes", () => {
	const result = compare(original, { [family]: record(1) }, [family]);
	expect(result.status, result.stderr).toBe(0);
});

test("different frozen sources fail before comparing families", () => {
	const result = compare(original, original, [], "other source");
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/source digests differ/);
});

test("different option sets fail before comparing families", () => {
	const result = compare(original, original, [], "source", "other options");
	expect(result.status).toBe(1);
	expect(result.stderr).toMatch(/option digests differ/);
});
