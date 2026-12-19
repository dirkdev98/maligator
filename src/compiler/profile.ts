/** Collects time per compile stage; the stage benchmark passes one, builds do not. */
export interface StageProfile {
	now(): number;
	add(stage: string, elapsedMs: number): void;
}

/** Times consecutive stages into `profile`; a no-op without one. */
export function stageTimer(profile: StageProfile | undefined): (stage: string) => void {
	if (!profile) return () => {};
	let last = profile.now();
	return (stage) => {
		const now = profile.now();
		profile.add(stage, now - last);
		last = now;
	};
}
