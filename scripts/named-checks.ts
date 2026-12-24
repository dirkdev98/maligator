import assert from "node:assert/strict";

export type NamedCheck = readonly [name: string, check: () => void | Promise<void>];

/**
 * Runs the checks whose name contains one of `only`, one after the other. A failure
 * doesn't stop the rest, because the build behind a round of checks takes far longer than
 * the checks do.
 */
export async function runNamedChecks(
	checks: ReadonlyArray<NamedCheck>,
	only: ReadonlyArray<string>,
): Promise<void> {
	const selected = checks.filter(([name]) => only.some((part) => name.includes(part)));
	assert.notEqual(selected.length, 0, `no check is named '${only.join("' or '")}'`);
	const failed: Array<string> = [];
	for (const [name, check] of selected) {
		const startedAt = performance.now();
		const took = () => `(${((performance.now() - startedAt) / 1000).toFixed(1)} s)`;
		try {
			await check();
			console.log(`ok   ${name} ${took()}`);
		} catch (error) {
			failed.push(name);
			console.log(`FAIL ${name} ${took()}`);
			console.error(error);
		}
	}
	if (failed.length > 0)
		throw new Error(
			`${failed.length} of ${selected.length} checks failed:\n${failed.join("\n")}`,
		);
}
