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
	const series = (runs: ReadonlyArray<AllocationSample>) => {
		const values = runs.map(({ status, gc }) =>
			status === 0 ? (gc.allocated_bytes ?? Number.NaN) : Number.NaN,
		);
		return values.length > 0 &&
			values.every((value) => Number.isFinite(value) && value >= 0)
			? values
			: undefined;
	};
	const left = series(legacy);
	const right = series(poc);
	const legacyMedianBytes = left === undefined ? null : median(left);
	const pocMedianBytes = right === undefined ? null : median(right);
	if (legacyMedianBytes === null || pocMedianBytes === null || !left || !right) {
		return {
			legacyMedianBytes,
			pocMedianBytes,
			deltaBytes: null,
			noiseBytes: null,
			verdict: "unavailable",
		};
	}
	const spread = (values: ReadonlyArray<number>) =>
		Math.max(...values) - Math.min(...values);
	const noiseBytes = Math.max(spread(left), spread(right));
	const deltaBytes = pocMedianBytes - legacyMedianBytes;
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
