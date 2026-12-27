import { parseModule, parseScript } from "meriyah";
import type { ParserGoal } from "./parser-conformance.ts";

/** Meriyah's internal phase bits: `import defer` and `import source`, as the compiler sets them. */
const IMPORT_PHASE_FEATURES = 2 | 4;

/**
 * The control adapter: today's parser with the options `analyzeModule` in
 * `src/compiler/source.ts` passes per goal. Keep the two in step until the rewrite lands.
 */
export function parse(text: string, goal: ParserGoal): void {
	const options = {
		loc: true,
		ranges: true,
		lexical: true,
		features: IMPORT_PHASE_FEATURES,
	};
	try {
		if (goal === "module") parseModule(text, options);
		else if (goal === "commonjs")
			parseScript(text, { ...options, globalReturn: true, webcompat: true });
		else
			parseScript(text, {
				...options,
				webcompat: true,
				impliedStrict: goal === "strict",
			});
	} catch (error) {
		if (error instanceof Error && "start" in error && typeof error.start === "number")
			throw Object.assign(
				new Error((error as { description?: string }).description ?? error.message),
				{
					offset: error.start,
				},
			);
		throw error;
	}
}
