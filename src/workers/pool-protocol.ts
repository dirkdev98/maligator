/** Advance a signed Int32 task sequence, reserving zero for the untouched cancellation cell. */
export function nextTaskSequence(sequence: number): number {
	const next = (sequence + 1) | 0;
	return next === 0 ? 1 : next;
}
