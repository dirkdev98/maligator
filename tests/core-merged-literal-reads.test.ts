import { describe, expect, it } from "vitest";
import { inspectStaticValueFunction } from "./helpers/static-values.ts";

const lowHigh = "{ low: index & 15, high: index >>> 4 }";
const highLow = "{ high: index >>> 4, low: index & 15 }";
const wide = "{ low: index & 15, high: index >>> 4, wide: true }";

function literalAllocations(literals: ReadonlyArray<string>, use: string): number {
	const [first, second, third] = literals;
	const out = inspectStaticValueFunction(
		`function read(index, value) {
			const shape = index & 3;
			const record = shape === 0 ? ${first} : shape === 1 ? ${second} : ${third};
			return ${use};
		}
		globalThis.read = read;`,
		"read",
	);
	return out.core.filter((op) => op.opcode === "createObjectShaped").length;
}

describe("reads of merged object literals", () => {
	it("reads each literal's own fields without allocating any of them", () => {
		expect(literalAllocations([lowHigh, highLow, wide], "record.low - record.high")).toBe(
			0,
		);
	});

	it("keeps the literals when one lacks a read key, which its prototype could supply", () => {
		expect(
			literalAllocations(
				[lowHigh, highLow, "{ low: index & 15 }"],
				"record.low - record.high",
			),
		).toBe(3);
	});

	it("keeps the literals when the merged record escapes", () => {
		expect(
			literalAllocations([lowHigh, highLow, wide], "(globalThis.last = record).low"),
		).toBe(3);
	});

	it("keeps the literals when a read field could be the target of a WeakRef", () => {
		expect(
			literalAllocations([lowHigh, highLow, "{ low: value, high: 0 }"], "record.low"),
		).toBe(3);
	});
});
