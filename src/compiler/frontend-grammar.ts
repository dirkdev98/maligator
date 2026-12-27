import type { FrontendProfile, GrammarGoal } from "./frontend-profile.ts";

/** Records the time inside a grammar even if it rejects its input. */
export function runGrammar<T, O>(
	profile: FrontendProfile | undefined,
	cause: string,
	goal: GrammarGoal,
	source: string,
	parse: (source: string, options: O) => T,
	options: O,
): T {
	if (profile === undefined) return parse(source, options);
	const entry = profile.grammar(cause, goal, source);
	try {
		return parse(source, options);
	} finally {
		profile.endGrammar(entry);
	}
}
