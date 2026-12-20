import type { Test262File, Test262Output, Test262Result } from "./types.ts";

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

export function test262ScriptStrictness(
	file: Pick<Test262File, "frontmatter">,
	variant: Test262Variant,
): boolean {
	return !file.frontmatter.flags?.includes("raw") && variant === "strict";
}

export interface Test262Verdict {
	passed: boolean;
	reason: string;
}

/**
 * An early error as the compiler classifies it: the specification phase that rejected
 * the source and the error constructor name a negative test names as its `type`.
 */
export interface Test262EarlyError {
	readonly phase: "parse" | "resolution";
	readonly name: string;
}

/**
 * Judges a compile failure against a negative parse or resolution test. A failure
 * without a classified early error never passes one: an unrelated compiler error
 * must not be credited as the rejection the test expects.
 */
export function test262CompileNegativeVerdict(
	file: Pick<Test262File, "frontmatter">,
	earlyError: Test262EarlyError | undefined,
): Test262Verdict | undefined {
	const negative = file.frontmatter.negative;
	if (negative === undefined || negative.phase === "runtime") return undefined;
	const passed =
		earlyError !== undefined &&
		earlyError.phase === negative.phase &&
		earlyError.name === negative.type;
	return {
		passed,
		reason: passed
			? ""
			: `negative(${negative.phase}): expected ${negative.type}, got ${
					earlyError === undefined
						? "compiler failure"
						: `${earlyError.phase} ${earlyError.name}`
				}`,
	};
}

/** The native driver emits the final completion after test-controlled output. */
export function test262RuntimeVerdict(
	file: Pick<Test262File, "frontmatter">,
	output: ReadonlyArray<string>,
	exitCode: number,
): Test262Verdict {
	const completion = output
		.findLast((line) => line.startsWith("##COMPLETION "))
		?.match(/^##COMPLETION (harness|runtime) (NORMAL|THROW)(?: ([0-9a-f]+|-))?$/);
	if (completion === undefined || completion === null) {
		return { passed: false, reason: "missing native completion record" };
	}
	const phase = completion[1];
	const didThrow = completion[2] === "THROW";
	if (phase !== "runtime")
		return { passed: false, reason: "harness failed before test execution" };
	if ((exitCode !== 0) !== didThrow) {
		return {
			passed: false,
			reason: "native exit disagrees with completion record",
		};
	}
	const negative = file.frontmatter.negative;
	if (negative !== undefined) {
		const actual =
			completion[3] === undefined || completion[3] === "-"
				? undefined
				: Buffer.from(completion[3], "hex").toString("utf8");
		const passed = negative.phase === "runtime" && didThrow && actual === negative.type;
		return {
			passed,
			reason: passed
				? ""
				: `negative(${negative.phase}): expected ${negative.type}, got ${didThrow ? `runtime ${actual ?? "unknown constructor"}` : "normal completion"}`,
		};
	}
	if (didThrow) return { passed: false, reason: "uncaught runtime exception" };
	if (file.frontmatter.flags?.includes("async")) {
		const failure = output.find((line) =>
			line.trim().startsWith("Test262:AsyncTestFailure:"),
		);
		if (failure !== undefined) return { passed: false, reason: failure.trim() };
		if (!output.some((line) => line.trim() === "Test262:AsyncTestComplete")) {
			return { passed: false, reason: "async test did not complete" };
		}
	}
	return { passed: true, reason: "" };
}

export function test262BatchRegressions(
	results: ReadonlyArray<{ path: string; result: Test262Result }>,
	filesByPath: ReadonlyMap<string, Pick<Test262File, "frontmatter">>,
	previous: Readonly<Test262Output["results"]>,
	variant: Test262Variant,
): Array<string> {
	const regressions: Array<string> = [];
	for (const { path, result } of results) {
		const file = filesByPath.get(path);
		if (
			file &&
			test262RunsInVariant(file, variant) &&
			previous[path] === "PASSED" &&
			result !== "PASSED"
		) {
			regressions.push(path);
		}
	}
	return regressions;
}

export function test262FoldedRegressions(
	current: ReadonlyMap<string, Test262Output["results"][string]>,
	previous: Readonly<Test262Output["results"]>,
): Array<string> {
	return [...current]
		.filter(([path, result]) => previous[path] === "PASSED" && result !== "PASSED")
		.map(([path]) => path);
}
