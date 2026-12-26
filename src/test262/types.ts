export interface Test262Frontmatter {
	description?: string;
	info?: string;
	features?: Array<string>;
	flags?: Array<string>;
	includes?: Array<string>;
	negative?: {
		phase: "parse" | "resolution" | "runtime";
		type: string;
	};
	esid?: string;
	author?: string;
}

/**
 * The raw verdict of one execution key. `NOT_RUN` marks a key a fail-fast run never
 * started and `UNKNOWN` one whose execution was interrupted twice; a completed run
 * contains neither. Everything else folds to the committed PASSED/SKIPPED/FAILED.
 */
export const TEST262_RESULTS = [
	"PASSED",
	"FAILED",
	"COMPILE_FAILED",
	"UNSUPPORTED",
	"COMPILER_CRASHED",
	"TIMEOUT",
	"CRASHED",
	"HARNESS_ERROR",
	"SKIPPED",
	"NOT_RUN",
	"UNKNOWN",
] as const;

export type Test262Result = (typeof TEST262_RESULTS)[number];

export interface Test262File {
	path: string;
	frontmatter: Test262Frontmatter;
	content: string;
	result: Test262Result;
}

export interface Test262Input {
	path: string;
	frontmatter: Test262Frontmatter;
	sourceDigest: string;
}

/**
 * The committed results file. Result categories are folded to keep diffs
 * readable: everything that is not PASSED or SKIPPED counts as FAILED.
 */
export interface Test262Output {
	sha: string;
	summary: Record<string, number>;
	skips?: Record<string, string>;

	/**
	 * Code-size totals over all compiled tests, tracked across commits so the
	 * impact of optimizations (and added syntax coverage) is visible in the diff.
	 */
	code?: {
		compiledFiles: number;
		functionCount: number;
		instructionCount: number;
	};

	results: Record<string, "PASSED" | "SKIPPED" | "FAILED">;
}
