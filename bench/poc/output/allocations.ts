import { median } from "../controls/command.ts";

interface AllocationSample {
	readonly status: number | null;
	readonly gc: Readonly<Record<string, number>>;
}

/** A difference within the larger run-to-run spread cannot establish a change. */
export function compareAllocations(
	legacy: ReadonlyArray<AllocationSample>,
	poc: ReadonlyArray<AllocationSample>,
) {
	const summarize = (runs: ReadonlyArray<AllocationSample>) => {
		const values = runs.map(({ status, gc }) =>
			status === 0 ? (gc.allocated_bytes ?? Number.NaN) : Number.NaN,
		);
		return values.length > 0 &&
			values.every((value) => Number.isFinite(value) && value >= 0)
			? { median: median(values), spread: Math.max(...values) - Math.min(...values) }
			: undefined;
	};
	const left = summarize(legacy);
	const right = summarize(poc);
	const legacyMedianBytes = left?.median ?? null;
	const pocMedianBytes = right?.median ?? null;
	if (left === undefined || right === undefined) {
		return {
			legacyMedianBytes,
			pocMedianBytes,
			deltaBytes: null,
			noiseBytes: null,
			verdict: "unavailable",
		};
	}
	const noiseBytes = Math.max(left.spread, right.spread);
	const deltaBytes = right.median - left.median;
	return {
		legacyMedianBytes,
		pocMedianBytes,
		deltaBytes,
		noiseBytes,
		verdict:
			Math.abs(deltaBytes) <= noiseBytes
				? "within noise"
				: deltaBytes > 0
					? "poc allocates more"
					: "poc allocates less",
	};
}
