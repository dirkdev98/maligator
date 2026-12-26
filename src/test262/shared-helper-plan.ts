import type { Test262Frontmatter } from "./types.ts";

/** Each harness file is a separate global script, regardless of the test's parse goal. */
export function test262HarnessNames({
	flags,
	includes,
}: Test262Frontmatter): Array<string> {
	if (flags?.includes("raw")) return [];
	return [
		"assert.js",
		"sta.js",
		...(flags?.includes("async") ? ["doneprintHandle.js"] : []),
		...(includes ?? []),
	];
}
