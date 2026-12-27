import type { ParseWork } from "./frontend/parse-work.ts";
import type { StageProfile } from "./profile.ts";

export const FRONTEND_GRAMMAR_GOALS = [
	"module",
	"script",
	"commonjs",
	"commonjs-discovery",
	"type-erasure",
	"json",
] as const;
export type GrammarGoal = (typeof FRONTEND_GRAMMAR_GOALS)[number];

export type SyntaxWalkRole = "syntax-analysis" | "parent-aware-inspection";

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

export interface WalkWork {
	walks: number;
	nodes: number;
}

interface ErasurePhase {
	entries: number;
	inputBytes: number;
	outputBytes: number;
	ms: number;
}

export interface FrontendSourceStats {
	readonly source: string;
	readonly grammar: Array<GrammarEntry>;
	readonly screens: Record<string, ScreenWork>;
	readonly syntaxWalks: Partial<Record<SyntaxWalkRole, WalkWork>>;
	readonly analyzeStageMs: Record<string, number>;
	readonly deferredLoweringStageMs: Record<string, number>;
	readonly erasureRecognition: ErasurePhase;
	readonly erasureRendering: ErasurePhase;
	/** UTF-16 code units in the original text and any distinct text used for lowering. */
	retainedSourceCodeUnits: number;
	/** Function by function, if the direct frontend parsed the source. */
	bodies?: ParseWork;
}

/** Host-supplied observation of synchronous frontend work. */
export interface FrontendProfile extends StageProfile {
	screen(cause: string, input: string | number): void;
	grammar(cause: string, goal: GrammarGoal, input: string): GrammarEntry;
	endGrammar(entry: GrammarEntry): void;
	readonly erasureMs: number;
	recognized(bytes: number, ms: number): void;
	rendered(bytes: number, result: string, ms: number): void;
	retainSource(input: string, lowered: string): void;
	/** What each parse of the source adds its work on functions to. */
	bodies(): ParseWork;
	visit<T extends Array<unknown>, R>(
		role: SyntaxWalkRole,
		visit: (...args: T) => R,
	): (...args: T) => R;
}
