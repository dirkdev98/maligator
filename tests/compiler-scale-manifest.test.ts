import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

interface ManifestTier {
	readonly id: string;
	readonly entries?: ReadonlyArray<string>;
}

interface CompilerScaleManifest {
	readonly tiers: ReadonlyArray<ManifestTier>;
}

const manifest = JSON.parse(
	readFileSync(path.resolve("bench/compiler-scale-manifest.json"), "utf8"),
) as CompilerScaleManifest;

describe("compiler scale manifest", () => {
	it("keeps every real fixture entry resolvable", () => {
		for (const tier of manifest.tiers) {
			for (const entry of tier.entries ?? []) {
				expect(
					readFileSync(path.resolve(entry)).length,
					`${tier.id} entry ${entry} is empty`,
				).toBeGreaterThan(0);
			}
		}
	});
});
