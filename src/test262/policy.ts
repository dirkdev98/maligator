import type { Test262File, Test262Output } from "./types.ts";

export type Test262Policy = "bail" | "complete";
export type Test262Variant = "strict" | "sloppy";

export function parseTest262Policy(value: string | undefined): Test262Policy {
	if (value === undefined || value === "complete") {
		return "complete";
	}
	if (value === "bail") {
		return "bail";
	}
	throw new Error(`--policy only supports 'bail' or 'complete', got '${value}'`);
}

export function test262RunsInVariant(
	file: Pick<Test262File, "frontmatter">,
	variant: Test262Variant,
): boolean {
	const flags = file.frontmatter.flags ?? [];
	if (variant === "strict") {
		return (
			!flags.includes("noStrict") && !(flags.includes("raw") && !flags.includes("module"))
		);
	}
	return !(flags.includes("onlyStrict") || flags.includes("module"));
}

export function test262SkipReason(
	file: Pick<Test262File, "frontmatter">,
	variant: Test262Variant,
): string | undefined {
	if (!test262RunsInVariant(file, variant)) return `variant: no ${variant} execution`;
	return undefined;
}

/** Agent tests rely on a main agent that can block, like the d8 and SpiderMonkey shells. */
export function test262MainAgentCanBlock(
	file: Pick<Test262File, "frontmatter">,
): boolean {
	return !file.frontmatter.flags?.includes("CanBlockIsFalse");
}

/**
 * Features whose tests read a `$262` hook that Test262 lets a host leave out and this
 * host leaves out: its runtime has no object with an [[IsHTMLDDA]] slot.
 */
const MISSING_HOST_FEATURES = ["IsHTMLDDA"];

export function test262MissingHostFeature(
	file: Pick<Test262File, "frontmatter">,
): string | undefined {
	return MISSING_HOST_FEATURES.find((feature) =>
		file.frontmatter.features?.includes(feature),
	);
}

export function test262ScriptStrictness(
	file: Pick<Test262File, "frontmatter">,
	variant: Test262Variant,
): boolean {
	return !file.frontmatter.flags?.includes("raw") && variant === "strict";
}

export function test262FoldedRegressions(
	current: ReadonlyMap<string, Test262Output["results"][string]>,
	previous: Readonly<Test262Output["results"]>,
): Array<string> {
	return [...current]
		.filter(([path, result]) => previous[path] === "PASSED" && result !== "PASSED")
		.map(([path]) => path);
}
