/* oxlint-disable typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return -- Untyped JavaScript fixture that keeps the reported program's shape. */

export function pickEnd(ranges, limit) {
	return ranges.filter((r) => r.high - r.low <= limit);
}
