import { describe, expect, it } from "vitest";
import { inspectStaticValueFunction } from "./helpers/static-values.ts";

const lowHigh = "{ low: index & 15, high: index >>> 4 }";
const highLow = "{ high: index >>> 4, low: index & 15 }";
const wide = "{ low: index & 15, high: index >>> 4, wide: true }";

function literalAllocations(literals: ReadonlyArray<string>, body: string): number {
	const [first, second, third] = literals;
	const out = inspectStaticValueFunction(
		`function read(index, value) {
			const shape = index & 3;
			const record = shape === 0 ? ${first} : shape === 1 ? ${second} : ${third};
			${body}
		}
		globalThis.read = read;`,
		"read",
		{ coreVerification: "per-pass" },
	);
	return out.core.filter((op) => op.opcode === "createObjectShaped").length;
}

describe("reads of merged object literals", () => {
	it("reads each literal's own fields without allocating any of them", () => {
		expect(
			literalAllocations([lowHigh, highLow, wide], "return record.low - record.high;"),
		).toBe(0);
	});

	it("passes merged integer fields to a call without allocating the literals", () => {
		expect(
			literalAllocations([lowHigh, highLow, wide], "return value.indexOf(record.low);"),
		).toBe(0);
	});

	it("passes merged fields of mixed types to a call without allocating the literals", () => {
		expect(
			literalAllocations(
				[lowHigh, highLow, '{ low: "key", high: 0 }'],
				"return value.get(record.low);",
			),
		).toBe(0);
	});

	it("merges a read field with another value without allocating the literals", () => {
		expect(
			literalAllocations(
				[lowHigh, highLow, wide],
				'let low = record.low; if (value) low = "none"; return low;',
			),
		).toBe(0);
	});

	it("keeps the literals when one lacks a read key, which its prototype could supply", () => {
		expect(
			literalAllocations(
				[lowHigh, highLow, "{ low: index & 15 }"],
				"return record.low - record.high;",
			),
		).toBe(3);
	});

	it("keeps the literals when the merged record escapes", () => {
		expect(
			literalAllocations(
				[lowHigh, highLow, wide],
				"return (globalThis.last = record).low;",
			),
		).toBe(3);
	});

	it("keeps the literals when a read field could be the target of a WeakRef", () => {
		expect(
			literalAllocations(
				[lowHigh, highLow, "{ low: value, high: 0 }"],
				"return record.low;",
			),
		).toBe(3);
	});
});
