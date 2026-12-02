import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import {
	buildFingerprint,
	pruneArtifactDirectoryToSize,
} from "../src/test262/artifact-cache.ts";

describe("Test262 native build inputs", () => {
	it("keys build artifacts by exact flags, toolchain and fixture corpus", () => {
		const initial = buildFingerprint(["-O0", "-DMAL_REALMS=1"], "cc-a", "corpus-a");
		expect(buildFingerprint(["-O0", "-DMAL_REALMS=1"], "cc-a", "corpus-a")).toBe(initial);
		expect(buildFingerprint(["-O1", "-DMAL_REALMS=1"], "cc-a", "corpus-a")).not.toBe(
			initial,
		);
		expect(buildFingerprint(["-O0", "-DMAL_REALMS=1"], "cc-b", "corpus-a")).not.toBe(
			initial,
		);
		expect(buildFingerprint(["-O0", "-DMAL_REALMS=1"], "cc-a", "corpus-b")).not.toBe(
			initial,
		);
	});

	it("bounds stale batch objects as atomic object/manifest entries", () => {
		const directory = mkdtempSync(path.join(os.tmpdir(), "mal-test262-artifacts-"));
		try {
			for (const [index, key] of ["oldest", "middle", "newest"].entries()) {
				const used = new Date(1_000 + index * 1_000);
				for (const [extension, contents] of [
					["o", "12345678"],
					["json", "{}"],
				] as const) {
					const target = path.join(directory, `${key}.${extension}`);
					writeFileSync(target, contents);
					utimesSync(target, used, used);
				}
			}

			const result = pruneArtifactDirectoryToSize(directory, 12);

			expect(result).toEqual({
				beforeBytes: 30,
				afterBytes: 10,
				removedBytes: 20,
				removedEntries: 2,
			});
			expect(existsSync(path.join(directory, "oldest.o"))).toBe(false);
			expect(existsSync(path.join(directory, "middle.json"))).toBe(false);
			expect(existsSync(path.join(directory, "newest.o"))).toBe(true);
			expect(existsSync(path.join(directory, "newest.json"))).toBe(true);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
