import type { FamilyWork } from "./frontend/family-work.ts";
import type { ParseWork } from "./frontend/parse-work.ts";
import type { StageProfile } from "./profile.ts";

export const FRONTEND_GRAMMAR_GOALS = [
	"module",
	"script",
	"commonjs",
	"commonjs-discovery",
	"json",
] as const;
export type GrammarGoal = (typeof FRONTEND_GRAMMAR_GOALS)[number];

export interface GrammarEntry {
	readonly at: number;
	readonly cause: string;
	readonly goal: GrammarGoal;
	readonly bytes: number;
	ms: number;
}

export interface ScreenWork {
	entries: number;
	/** UTF-8 bytes offered across searches for this cause, including unexamined suffixes. */
	offeredBytes: number;
}

export interface FrontendSourceStats {
	readonly source: string;
	readonly grammar: Array<GrammarEntry>;
	readonly screens: Record<string, ScreenWork>;
	readonly analyzeStageMs: Record<string, number>;
	readonly deferredLoweringStageMs: Record<string, number>;
	/** UTF-16 code units in the original text and any distinct text used for lowering. */
	retainedSourceCodeUnits: number;
	/** Work on function bodies during parsing and reuse. */
	bodies?: ParseWork;
	/** Work on the families that the function bodies were lowered to. */
	families?: FamilyWork;
}

/** Host-supplied observation of synchronous frontend work. */
export interface FrontendProfile extends StageProfile {
	screen(cause: string, input: string | number): void;
	grammar(cause: string, goal: GrammarGoal, input: string): GrammarEntry;
	endGrammar(entry: GrammarEntry): void;
	retainSource(input: string, lowered: string): void;
	/** What each parse of the source adds its work on functions to. */
	bodies(): ParseWork;
	/** What each declaration of the source adds the work on its families to, if that is of use. */
	families?(): FamilyWork;
}
