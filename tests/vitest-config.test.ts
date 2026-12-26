import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createVitest } from "vitest/node";
import config from "../vitest.config.ts";

it("starts long full-only unit files first and shuffles the remaining files", async ({
	onTestFinished,
}) => {
	const [longest, long, short, unrecorded] = readFileSync(
		new URL("./test-suite-unit-full-only.txt", import.meta.url),
		"utf8",
	)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0 && !line.startsWith("#"));
	assert(longest && long && short && unrecorded);
	const regular = "tests/regular-unit.test.ts";
	const root = mkdtempSync(join(tmpdir(), "maligator-vitest-order-"));
	onTestFinished(() => rmSync(root, { force: true, recursive: true }));
	mkdirSync(join(root, "tests"));
	writeFileSync(
		join(root, "tests/test-suite-durations.json"),
		JSON.stringify({
			schema: 5,
			platforms: {
				linux: {
					files: {
						[longest]: [90, 90],
						[long]: [60, 60],
						[short]: [59, 150],
						[regular]: [120, 120],
					},
				},
			},
		}),
	);
	const ctx = await createVitest(
		{ config: false, root, watch: false },
		{ test: { name: "unit", sequence: config.test?.sequence } },
	);
	onTestFinished(() => ctx.close());
	const project = ctx.getRootProject();
	const sequencer = new ctx.config.sequence.sequencer(ctx);
	const files = [regular, short, long, unrecorded, longest].map((file) =>
		project.createSpecification(join(root, file)),
	);

	const shuffledHeads = new Set<string>();
	for (const seed of [1, 2, 3, 4]) {
		ctx.config.sequence.seed = seed;
		const sorted = await sequencer.sort(files);
		const [first, second, ...shuffled] = sorted.map((file) => file.moduleId);
		expect([first, second]).toEqual([join(root, longest), join(root, long)]);
		expect([...shuffled].sort()).toEqual(
			[regular, short, unrecorded].map((file) => join(root, file)).sort(),
		);
		shuffledHeads.add(shuffled[0]!);
	}
	expect(shuffledHeads.size).toBeGreaterThan(1);
});
