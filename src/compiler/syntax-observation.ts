import type { FrontendProfile } from "./frontend-profile.ts";

export let syntaxProfile: FrontendProfile | undefined;

/** A synchronous analysis or lowering may walk subtrees through several unrelated helpers. */
export function observeSyntax<T, Args extends Array<unknown>>(
	profile: FrontendProfile | undefined,
	run: (...args: Args) => T,
	...args: Args
): T {
	const previous = syntaxProfile;
	syntaxProfile = profile;
	try {
		return run(...args);
	} finally {
		syntaxProfile = previous;
	}
}
