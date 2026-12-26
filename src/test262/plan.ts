import { createHash } from "node:crypto";
import durationWeights from "./duration-weights.json" with { type: "json" };
import { test262Key } from "./inventory.ts";
import type { Test262Dimensions, Test262Goal } from "./inventory.ts";
import { test262SkipReason } from "./policy.ts";
import type { Test262Variant } from "./policy.ts";
import type { Test262Input } from "./types.ts";
import { test262Expectation } from "./verdict.ts";
import type { Test262Expectation } from "./verdict.ts";

/** What the corpus metadata and the policy alone say about one execution key. */
export interface Test262PlannedKey {
	readonly key: string;
	readonly path: string;
	readonly strictness: Test262Variant;
	readonly goal: Test262Goal;
	readonly expected: Test262Expectation;
	/** Why policy omits the key. A key without a reason has to execute. */
	readonly skip?: string;
	/** The shard that reports the key, counted from 1. */
	readonly shard: number;
}

/** The plan a report was dispatched from, as the report records it. */
export interface Test262PlanIdentity {
	readonly files: number;
	readonly keys: number;
	readonly digest: string;
}

export interface Test262Plan {
	readonly dimensions: Test262Dimensions;
	readonly shards: number;
	readonly keys: ReadonlyArray<Test262PlannedKey>;
	readonly identity: Test262PlanIdentity;
}

/**
 * Freezes what a run of `files` must report before any case starts. Everything in it
 * follows from the pinned corpus, the selection and the policy, so an audit can build
 * the same plan without trusting a report: a corrupted report can recompute its own
 * counts and digests, but not the corpus.
 */
export function planTest262(
	files: ReadonlyArray<Pick<Test262Input, "path" | "frontmatter">>,
	options: {
		readonly dimensions: Test262Dimensions;
		readonly shards?: number;
		/** Plans the other variant as skipped, for diagnostics. */
		readonly onlyVariant?: Test262Variant;
	},
): Test262Plan {
	const { dimensions, shards = 1, onlyVariant } = options;
	const keys = files.flatMap((file, position) => {
		const goal = file.frontmatter.flags?.includes("module") ? "module" : "script";
		const expected = test262Expectation(file);
		return (["strict", "sloppy"] as const).map((strictness): Test262PlannedKey => {
			const skip =
				onlyVariant !== undefined && strictness !== onlyVariant
					? `variant: --variant ${onlyVariant}`
					: test262SkipReason(file, strictness);
			return {
				key: test262Key(dimensions, file.path, strictness, goal),
				path: file.path,
				strictness,
				goal,
				expected,
				...(skip === undefined ? {} : { skip }),
				shard: (position % shards) + 1,
			};
		});
	});
	if (shards > 1 && dimensions.backend === "compiled" && dimensions.mode === "normal") {
		const groupMs: Record<string, number> = durationWeights.groupMs;
		const outlierMs: Record<string, number> = durationWeights.outlierMs;
		const work = files.map(({ path }, position) => {
			const eligible =
				Number(keys[position * 2]!.skip === undefined) +
				Number(keys[position * 2 + 1]!.skip === undefined);
			const group = path.split("/").slice(0, -1).slice(0, 4).join("/");
			return {
				position,
				milliseconds:
					eligible === 0
						? 1
						: (outlierMs[path] ??
							eligible * (groupMs[group] ?? durationWeights.fallbackMs)),
			};
		});
		const loads = Array<number>(Math.min(shards, files.length)).fill(0);
		// Variants stay together so the per-file verdict and its baseline comparison
		// are identical whether computed by one process or merged across shards.
		for (const item of work.sort(
			(a, b) => b.milliseconds - a.milliseconds || a.position - b.position,
		)) {
			const shard = loads.indexOf(Math.min(...loads));
			loads[shard]! += item.milliseconds;
			for (const offset of [0, 1]) {
				const index = item.position * 2 + offset;
				keys[index] = { ...keys[index]!, shard: shard + 1 };
			}
		}
	}
	const hash = createHash("sha256");
	for (const { key, expected, skip, shard } of keys)
		hash.update(
			`${JSON.stringify([key, expected.phase, expected.error ?? null, expected.async ?? false, expected.missingHostFeature ?? null, skip ?? null, shard])}\n`,
		);
	return {
		dimensions,
		shards,
		keys,
		identity: { files: files.length, keys: keys.length, digest: hash.digest("hex") },
	};
}
