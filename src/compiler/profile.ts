/** Collects time per compile stage when the caller requests instrumentation. */
export interface StageProfile {
	now(): number;
	add(stage: string, elapsedMs: number): void;
}

let observed: StageProfile | undefined;

/**
 * Diagnostic mode: from now on, the work of this worker that was given no profile of its
 * own reports its stages to this one.
 */
export function observeStages(profile: StageProfile | undefined): void {
	observed = profile;
}

/** Times consecutive stages into `profile`, or into the observed one; a no-op without either. */
export function stageTimer(
	profile: StageProfile | undefined = observed,
): (stage: string) => void {
	if (!profile) return () => {};
	let last = profile.now();
	return (stage) => {
		const now = profile.now();
		profile.add(stage, now - last);
		last = now;
	};
}
