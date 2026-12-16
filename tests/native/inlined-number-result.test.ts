import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/inlined-number-result.mjs";

it.each(["mutable", "locked"] as const)(
	"preserves store-to-call effects with %s primordials",
	(primordials) => {
		const outDir = mkdtempSync(join(tmpdir(), "mal-inlined-number-result-"));
		try {
			const pair = buildBackendPairFromOneProgramImage({
				fixture,
				name: "inlined-number-result",
				outDir,
				config: resolveBuildConfig({ engine: { primordials } }),
			});
			const { runtime, native } = pair.programImage;
			const sumCosts = native.functions.find(
				({ body }) =>
					String.fromCharCode(
						...(runtime.stringConstants[body.nameStringIndex] ?? []),
					) === "sumCosts",
			);
			expect(
				sumCosts?.storage?.numericLoopRegions.some(
					({ kind }) => kind === "number-record",
				),
			).toBe(true);
			expect(
				sumCosts?.storage?.numberRecordRegions.some(({ claimedIps }) => {
					const additions = claimedIps.flatMap((ip) => {
						const op = sumCosts.body.instructions[ip];
						return op?.opcode === "BINARY" && op.operator === "+" ? [op] : [];
					});
					return additions.some((result) =>
						additions.some(
							(consumer) => consumer.left === result.dst || consumer.right === result.dst,
						),
					);
				}),
			).toBe(true);
			const expected = nodeReferenceOutput([fixture]);
			expect(runToStdout(pair.compiled)).toBe(expected);
			expect(runToStdout(pair.compiled, { env: STRESS_ENV })).toBe(expected);
			expect(runToStdout(pair.interpreted, { env: STRESS_ENV })).toBe(expected);
		} finally {
			rmSync(outDir, { recursive: true, force: true });
		}
	},
);
