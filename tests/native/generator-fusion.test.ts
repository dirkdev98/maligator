import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../../src/build-config.ts";
import {
	buildBackendPairFromOneProgramImage,
	runToStdout,
	STRESS_ENV,
} from "../../src/test-harness.ts";
import { nodeReferenceOutput } from "../helpers/node-reference.ts";

const fixture = "tests/local/generator-fusion.mjs";
let expected: Record<string, unknown>;
beforeAll(() => {
	expected = JSON.parse(nodeReferenceOutput([fixture])) as Record<string, unknown>;
});
const outDir = mkdtempSync(join(tmpdir(), "mal-generator-fusion-native-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe.each([
	{ primordials: "locked" as const, title: "private generator traversal" },
	{
		primordials: "mutable" as const,
		title: "private generator traversal behind a protocol guard",
	},
])("$title", ({ primordials }) => {
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let normal: Array<Record<string, unknown>>;
	beforeAll(() => {
		pair = buildBackendPairFromOneProgramImage({
			fixture,
			name: `generator-fusion-${primordials}`,
			outDir,
			config: resolveBuildConfig({ engine: { primordials } }),
		});
		normal = [pair.compiled, pair.interpreted].map(
			(binary) => JSON.parse(runToStdout(binary)) as Record<string, unknown>,
		);
	});
	it.each([
		{
			scenario: "traversal",
			behavior: "preserves repeated traversal, continue and break",
		},
		{
			scenario: "dynamicArguments",
			behavior: "preserves coercion and early exit for mixed generator arguments",
		},
		{ scenario: "sentValues", behavior: "resumes ordinary iteration with undefined" },
		{
			scenario: "exceptions",
			behavior: "propagates generator exceptions to the enclosing handler",
		},
		{
			scenario: "consumerExceptions",
			behavior: "preserves consumer exceptions during iteration",
		},
		{
			scenario: "consumerAllocation",
			behavior: "retains suspended state across allocating consumer calls",
		},
		{ scenario: "specialNumbers", behavior: "preserves signed zero, NaN and infinities" },
		{
			scenario: "earlyCompletion",
			behavior: "preserves initialization skipped by early completion",
		},
		{
			scenario: "prototypeObservation",
			behavior: "observes prototype mutation through another invocation",
		},
		{ scenario: "closing", behavior: "runs generator cleanup on early exit" },
		{ scenario: "coercion", behavior: "preserves argument coercion order" },
		{
			scenario: "sharedIterators",
			behavior: "sees what else moves, ends or replaces the generator of a loop",
		},
		{ scenario: "ownNext", behavior: "calls a next that the generator got itself" },
		{ scenario: "reentered", behavior: "refuses to resume a running generator" },
		{ scenario: "delegated", behavior: "reads the results of a delegate in order" },
		{ scenario: "suspendedState", behavior: "keeps what only a suspended body has" },
	])("$behavior", ({ scenario }) => {
		for (const output of normal) expect(output[scenario]).toEqual(expected[scenario]);
	});
	it("preserves traversal and fallback state through collection", () => {
		for (const binary of [pair.compiled, pair.interpreted])
			expect(JSON.parse(runToStdout(binary, { env: STRESS_ENV }))).toEqual(expected);
	});
});

describe("private iteration in CommonJS modules", () => {
	const entry = "tests/local/generator-fusion-cjs/main.cjs";
	let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
	let expected: string;
	beforeAll(() => {
		expected = nodeReferenceOutput([entry]);
		pair = buildBackendPairFromOneProgramImage({
			fixture: entry,
			name: "generator-fusion-cjs",
			outDir,
			config: resolveBuildConfig({}),
		});
	});
	it("matches Node", () => {
		for (const binary of [pair.compiled, pair.interpreted]) {
			expect(runToStdout(binary)).toBe(expected);
			expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
		}
	});
});

/**
 * A program with hundreds of unrelated functions, consumers with several generator
 * loops, a generator in a `const` binding that a call reads in its dead zone, a
 * generator one of the unrelated functions publishes, and one published after the
 * loops ran.
 *
 * The scale lies in the function count. The stress runs collect at every safepoint,
 * so their time grows with the loop rounds instead: 300 rounds already take every
 * `continue` and `break` (the break above 200 needs round 122) and wrap the byte
 * sequences, which only more rounds would repeat.
 */
function scaleFixture(fillers: number): string {
	const escapeAt = fillers >> 1;
	return `"use strict";
function* sequence(seed) {
	for (let index = 0; index < 12; index++) yield (seed + index * 7) & 255;
}
function* leaked(seed) {
	for (let index = 0; index < 6; index++) yield seed * 3 + index;
}
function* published(seed) {
	for (let index = 0; index < 6; index++) yield seed - index;
}
function threeLoops(rounds) {
	let checksum = 0;
	for (let round = 0; round < rounds; round++) {
		for (const value of sequence(round)) checksum += value;
		for (const value of sequence(round + 1)) {
			if (value & 1) continue;
			checksum ^= value;
		}
		for (const value of sequence(round + 2)) {
			checksum += value * 3;
			if (value > 200) break;
		}
	}
	return checksum;
}
function fourLoops(rounds) {
	let checksum = 0;
	for (let round = 0; round < rounds; round++) {
		for (const value of sequence(round)) checksum += value;
		for (const value of sequence(round * 2)) checksum -= value >> 1;
		for (const value of sequence(round + 3)) {
			if (value % 3 === 0) continue;
			checksum += value;
		}
		for (const value of sequence(round + 4)) {
			checksum ^= value << 2;
			if (value < 8) break;
		}
	}
	return checksum;
}
function deadZoneLoops(rounds) {
	let checksum = 0;
	for (let round = 0; round < rounds; round++)
		for (const value of lateSequence(round)) checksum += value;
	return checksum;
}
let deadZone = "none";
try {
	deadZoneLoops(1);
} catch (error) {
	deadZone = error.constructor.name;
}
const lateSequence = function* (seed) {
	for (let index = 0; index < 12; index++) yield seed * 5 - index;
};
function leakedLoops(rounds) {
	let checksum = 0;
	for (let round = 0; round < rounds; round++)
		for (const value of leaked(round)) checksum += value;
	return checksum;
}
function publishedLoops(rounds) {
	let checksum = 0;
	for (let round = 0; round < rounds; round++)
		for (const value of published(round)) checksum += value;
	return checksum;
}
${Array.from(
	{ length: fillers },
	(_, index) => `function filler${index}(value) {
	let state = value ^ ${index};
	for (let step = 0; step < 3; step++) state = (state * 31 + ${index} + step) | 0;
	${index === escapeAt ? "globalThis.leak = leaked;" : ""}
	return state > ${index} ? state - ${index} : state + ${index} * 2;
}`,
).join("\n")}
const fillers = [${Array.from({ length: fillers }, (_, index) => `filler${index}`).join(", ")}];
let mixed = 0;
for (let index = 0; index < fillers.length; index++) mixed = fillers[index](mixed);
const results = {
	threeLoops: threeLoops(300),
	fourLoops: fourLoops(300),
	deadZone,
	deadZoneLoops: deadZoneLoops(300),
	leakedLoops: leakedLoops(400),
	leakedOutside: [...globalThis.leak(2)],
	publishedLoops: publishedLoops(400),
	mixed,
};
Promise.resolve().then(() => {
	globalThis.later = published;
	results.publishedOutside = [...globalThis.later(9)];
	console.log(JSON.stringify(results));
});
`;
}

describe.each(["mjs", "cjs"])(
	"private generator traversal at program scale in .%s",
	(extension) => {
		const entry = join(outDir, `generator-fusion-scale.${extension}`);
		let pair: ReturnType<typeof buildBackendPairFromOneProgramImage>;
		let expected: string;
		beforeAll(() => {
			writeFileSync(entry, scaleFixture(600));
			expected = nodeReferenceOutput([entry]);
			pair = buildBackendPairFromOneProgramImage({
				fixture: entry,
				name: `generator-fusion-scale-${extension}`,
				outDir,
				config: resolveBuildConfig({}),
			});
		});
		it("matches Node", () => {
			for (const binary of [pair.compiled, pair.interpreted]) {
				expect(runToStdout(binary)).toBe(expected);
				expect(runToStdout(binary, { env: STRESS_ENV })).toBe(expected);
			}
		});
	},
);
