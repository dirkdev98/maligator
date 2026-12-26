import { expect, test } from "vitest";
import { compareAllocations } from "../bench/poc/output/allocations.ts";

const successful = (bytes: number) => ({ status: 0, gc: { allocated_bytes: bytes } });

test.each([
	["unmeasured", []],
	["missing", [{ status: 0, gc: {} }]],
	["nonfinite", [successful(Infinity)]],
	["negative", [successful(-1)]],
	["failed", [{ ...successful(50), status: 1 }]],
] as const)(
	"allocation comparison stays unavailable for %s samples",
	(_label, samples) => {
		expect(compareAllocations([successful(100)], samples)).toEqual({
			legacyMedianBytes: 100,
			pocMedianBytes: null,
			deltaBytes: null,
			noiseBytes: null,
			verdict: "unavailable",
		});
	},
);

test.each([
	[110, "within noise"],
	[130, "poc allocates more"],
	[70, "poc allocates less"],
] as const)(
	"compares %d allocated bytes against the observed spread",
	(bytes, verdict) => {
		expect(
			compareAllocations([successful(90), successful(110)], [successful(bytes)]),
		).toMatchObject({
			deltaBytes: bytes - 100,
			noiseBytes: 20,
			verdict,
		});
	},
);
