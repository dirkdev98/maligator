import type { Diagnostic, EarlyError } from "../compiler/diagnostics.ts";
import { test262MissingHostFeature } from "./policy.ts";
import type { Test262File, Test262Result } from "./types.ts";

/**
 * The pipeline stage where a case first diverged from what its test requires. `skip`
 * marks an explicit variant rule and `unknown` an execution that never produced
 * evidence.
 */
export type Test262Layer =
	| "parse"
	| "early-error"
	| "resolution"
	| "emit"
	| "verifier"
	| "link"
	| "runtime"
	| "timeout"
	| "crash"
	| "harness"
	| "skip"
	| "unknown";

/** The phase that must reject a negative test with `error`, or normal completion. */
export interface Test262Expectation {
	readonly phase: "parse" | "resolution" | "runtime" | "completion";
	readonly error?: string;
	readonly async?: true;
	/**
	 * A host feature the test needs and this host lacks. The missing hook reads as
	 * `undefined`, which often satisfies the test too, so its execution can't pass.
	 */
	readonly missingHostFeature?: string;
}

/** Where the case stopped: a rejecting phase and its error, or normal completion. */
export interface Test262Actual {
	readonly phase:
		| "parse"
		| "resolution"
		| "compile"
		| "compiled"
		| "harness"
		| "runtime"
		| "completion";
	readonly error?: string;
	/** What an async test printed through `$DONE`, which completing normally doesn't show. */
	readonly async?: "complete" | "failed" | "missing";
}

/** The evidence one execution produced, before the runner adds its key and timings. */
export interface Test262Observation {
	readonly verdict: Test262Result;
	readonly layer?: Test262Layer;
	readonly actual?: Test262Actual;
	readonly reason?: string;
	readonly diagnostic?: string;
	readonly stderr?: string;
	readonly exitCode?: number;
}

/** How a build failed, as the worker caught it. */
export type Test262BuildFailure =
	| {
			readonly kind: "diagnostics";
			readonly diagnostics: ReadonlyArray<Diagnostic>;
			readonly message: string;
	  }
	| { readonly kind: "verifier"; readonly message: string }
	| { readonly kind: "linker-unavailable"; readonly message: string }
	| { readonly kind: "exception"; readonly message: string; readonly stage?: string };

/** What one execution of a built case reported. */
export interface Test262Execution {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number | null;
	readonly signal?: string;
	/** The runner's own deadline stopped the process. */
	readonly timedOut?: boolean;
	readonly outputLimitExceeded?: boolean;
}

const PHASE_ORDER: Record<"parse" | "resolution", number> = { parse: 0, resolution: 1 };

/** Driver stages that assemble or link a product after its families exist. */
const LINK_STAGES = new Set([
	"assemble-image",
	"link",
	"link-archives",
	"model-image",
	"pack",
	"patch-plan",
	"symbol-check",
	"verify-archives",
	"verify-product",
]);

export function test262Expectation(
	file: Pick<Test262File, "frontmatter">,
): Test262Expectation {
	const negative = file.frontmatter.negative;
	if (negative !== undefined && negative.phase !== "runtime")
		return { phase: negative.phase, error: negative.type };
	const missingHostFeature = test262MissingHostFeature(file);
	return {
		...(negative !== undefined
			? { phase: negative.phase, error: negative.type }
			: file.frontmatter.flags?.includes("async")
				? { phase: "completion", async: true }
				: { phase: "completion" }),
		...(missingHostFeature === undefined ? {} : { missingHostFeature }),
	};
}

/**
 * The compiler's early error, when every diagnostic agrees on its phase and name. A
 * module the test imports parses while the test's own requests load, so its syntax
 * error rejects the test at resolution.
 */
function unanimousEarlyError(
	diagnostics: ReadonlyArray<Diagnostic>,
	test: string | undefined,
): EarlyError | undefined {
	const errors = diagnostics.map(({ file, earlyError }) =>
		earlyError && test !== undefined && file !== test
			? { ...earlyError, phase: "resolution" as const }
			: earlyError,
	);
	const [first] = errors;
	return errors.every(
		(error) => error?.phase === first?.phase && error?.name === first?.name,
	)
		? first
		: undefined;
}

/**
 * Judges a rejected build. Only a unanimous early error of the expected phase and
 * constructor credits a negative test: an unrelated compiler error must never pass as
 * the rejection the test expects. `stagedFiles` are the build's ids of the runner's
 * own inputs, whose diagnostics belong to the harness rather than the language, and
 * `test` is its id of the test, whose diagnostics alone can be the test's own parse.
 */
export function test262BuildFailureObservation(
	file: Pick<Test262File, "frontmatter">,
	failure: Test262BuildFailure,
	stagedFiles: ReadonlySet<string> = new Set(),
	test?: string,
): Test262Observation {
	if (failure.kind === "verifier")
		return {
			verdict: "COMPILER_CRASHED",
			layer: "verifier",
			actual: { phase: "compile" },
			reason: "compiler verification failed",
			diagnostic: failure.message,
		};
	// The host lacks a tool, so the build says nothing about the compiler or the test.
	if (failure.kind === "linker-unavailable")
		return {
			verdict: "HARNESS_ERROR",
			layer: "link",
			actual: { phase: "compile" },
			reason: `linker unavailable: ${failure.message.split("\n")[0]}`,
			diagnostic: failure.message,
		};
	if (failure.kind === "exception")
		return {
			verdict: "COMPILER_CRASHED",
			layer:
				failure.stage !== undefined && LINK_STAGES.has(failure.stage) ? "link" : "emit",
			actual: { phase: "compile" },
			reason: `compiler exception${failure.stage === undefined ? "" : ` in ${failure.stage}`}: ${failure.message.split("\n")[0]}`,
			diagnostic: failure.message,
		};
	const { diagnostics, message } = failure;
	const first = diagnostics[0];
	const summary = first?.message ?? message.split("\n")[0]!;
	if (diagnostics.some((diagnostic) => stagedFiles.has(diagnostic.file)))
		return {
			verdict: "HARNESS_ERROR",
			layer: "harness",
			actual: { phase: "compile" },
			reason: `staged harness input rejected: ${summary}`,
			diagnostic: message,
		};
	const earlyError = unanimousEarlyError(diagnostics, test);
	const expected = test262Expectation(file);
	if (earlyError !== undefined) {
		const actual = { phase: earlyError.phase, error: earlyError.name };
		const actualLayer: Test262Layer =
			earlyError.phase === "resolution"
				? "resolution"
				: summary.startsWith("syntax error")
					? "parse"
					: "early-error";
		if (expected.phase === "parse" || expected.phase === "resolution") {
			if (expected.phase === earlyError.phase && expected.error === earlyError.name)
				return { verdict: "PASSED", actual };
			// The earlier of the two phases is where the case first diverged: it either
			// rejected too soon or failed to reject.
			const layer =
				PHASE_ORDER[expected.phase] < PHASE_ORDER[earlyError.phase]
					? expected.phase
					: actualLayer;
			return {
				verdict: "FAILED",
				layer,
				actual,
				reason: `negative(${expected.phase}): expected ${expected.error}, got ${earlyError.phase} ${earlyError.name}: ${summary}`,
				diagnostic: message,
			};
		}
		return {
			verdict: "COMPILE_FAILED",
			layer: actualLayer,
			actual,
			reason: `valid source rejected at ${earlyError.phase}: ${summary}`,
			diagnostic: message,
		};
	}
	const unsupported = /^unsupported\b/.test(summary);
	return {
		verdict: unsupported ? "UNSUPPORTED" : "COMPILE_FAILED",
		// The frontend reports static semantics it checks itself without an early-error
		// classification; an `unsupported` diagnostic is a construct the compiler cannot
		// translate, wherever it was found.
		layer: unsupported ? "emit" : "early-error",
		actual: { phase: "compile" },
		reason:
			expected.phase === "parse" || expected.phase === "resolution"
				? `negative(${expected.phase}): expected ${expected.error}, got compiler failure: ${summary}`
				: `compile: ${summary}`,
		diagnostic: message,
	};
}

/** Judges a build that succeeded: a parse or resolution negative must have failed it. */
export function test262BuiltObservation(
	file: Pick<Test262File, "frontmatter">,
): Test262Observation | undefined {
	const expected = test262Expectation(file);
	if (expected.phase !== "parse" && expected.phase !== "resolution") return undefined;
	return {
		verdict: "FAILED",
		layer: expected.phase,
		actual: { phase: "compiled" },
		reason: `negative(${expected.phase}): expected ${expected.error} but compiled`,
	};
}

const COMPLETION_RECORD =
	/^##COMPLETION (harness|runtime) (NORMAL|THROW)(?: ([0-9a-f]+|-))?((?: print=[0-9a-f]+)*)$/;

/**
 * What the async protocol's `print` arguments report. Only an argument that is exactly
 * the completion string counts, and a failure outranks it.
 */
function test262AsyncReport(prints: ReadonlyArray<string>): {
	readonly async: NonNullable<Test262Actual["async"]>;
	readonly failure?: string;
} {
	const failure = prints.find((print) => print.startsWith("Test262:AsyncTestFailure:"));
	if (failure !== undefined) return { async: "failed", failure };
	return {
		async: prints.includes("Test262:AsyncTestComplete") ? "complete" : "missing",
	};
}

/**
 * Judges an execution from the completion record the Test262 host prints after
 * test-controlled output: the phase (harness or the test itself), whether it threw,
 * the thrown constructor's name in hex, and the async protocol's `print` arguments in
 * hex. The output before it is never evidence, since any text can appear there.
 */
export function test262ExecutionObservation(
	file: Pick<Test262File, "frontmatter">,
	execution: Test262Execution,
): Test262Observation {
	const detail = execution.stderr.trim().split("\n")[0];
	const withDetail = (reason: string) => (detail ? `${reason}: ${detail}` : reason);
	if (execution.timedOut)
		return {
			verdict: "TIMEOUT",
			layer: "timeout",
			actual: { phase: "runtime" },
			reason: "runtime deadline exceeded",
		};
	if (execution.signal !== undefined)
		return {
			verdict: "CRASHED",
			layer: "crash",
			actual: { phase: "runtime", error: execution.signal },
			reason: withDetail(`runtime terminated by ${execution.signal}`),
		};
	if (execution.outputLimitExceeded)
		return {
			verdict: "FAILED",
			layer: "runtime",
			actual: { phase: "runtime" },
			reason: "runtime output exceeded the limit",
		};
	const completion = execution.stdout
		.split(/\r?\n/)
		.findLast((line) => line.startsWith("##COMPLETION "))
		?.match(COMPLETION_RECORD);
	if (completion === undefined || completion === null)
		return {
			verdict: "CRASHED",
			layer: "crash",
			actual: { phase: "runtime" },
			reason: withDetail(`missing completion record (exit ${execution.exitCode})`),
		};
	const didThrow = completion[2] === "THROW";
	const error =
		completion[3] === undefined || completion[3] === "-"
			? undefined
			: Buffer.from(completion[3], "hex").toString("utf8");
	const expected = test262Expectation(file);
	if (completion[1] === "harness")
		return {
			verdict: "FAILED",
			layer: "harness",
			actual: { phase: "harness", ...(error === undefined ? {} : { error }) },
			reason: withDetail(
				`harness failed before test execution${error === undefined ? "" : ` with ${error}`}`,
			),
		};
	if ((execution.exitCode !== 0) !== didThrow)
		return {
			verdict: "FAILED",
			layer: "runtime",
			actual: { phase: "runtime", ...(error === undefined ? {} : { error }) },
			reason: `exit ${execution.exitCode} disagrees with the completion record`,
		};
	const report = expected.async
		? test262AsyncReport(
				completion[4]!
					.split(" print=")
					.slice(1)
					.map((hex) => Buffer.from(hex, "hex").toString("utf8")),
			)
		: undefined;
	const actual: Test262Actual = didThrow
		? { phase: "runtime", ...(error === undefined ? {} : { error }) }
		: {
				phase: "completion",
				...(report === undefined ? {} : { async: report.async }),
			};
	if (expected.phase !== "completion") {
		if (expected.phase === "runtime" && didThrow && error === expected.error)
			return creditedExecution(expected, actual);
		return {
			verdict: "FAILED",
			layer: "runtime",
			actual,
			reason: withDetail(
				`negative(${expected.phase}): expected ${expected.error}, got ${didThrow ? `runtime ${error ?? "unknown constructor"}` : "normal completion"}`,
			),
		};
	}
	if (didThrow)
		return {
			verdict: "FAILED",
			layer: "runtime",
			actual,
			reason: withDetail(`uncaught runtime ${error ?? "exception"}`),
		};
	if (report?.failure !== undefined)
		return {
			verdict: "FAILED",
			layer: "runtime",
			actual,
			reason: report.failure.split("\n")[0]!.trim(),
		};
	if (report?.async === "missing")
		return {
			verdict: "FAILED",
			layer: "runtime",
			actual,
			reason: "async test did not complete",
		};
	return creditedExecution(expected, actual);
}

/** An execution that did what its test expects passes only if the host could run it. */
function creditedExecution(
	expected: Test262Expectation,
	actual: Test262Actual,
): Test262Observation {
	if (expected.missingHostFeature === undefined) return { verdict: "PASSED", actual };
	return {
		verdict: "FAILED",
		layer: "harness",
		actual,
		reason: `the host provides no $262.${expected.missingHostFeature}, which the test requires`,
	};
}

/**
 * Whether a recorded PASSED verdict is backed by its own evidence: a negative test
 * rejected in the stipulated phase with the stipulated constructor, any other test
 * completed normally, and an async one also reported its success. A test that needs a
 * host feature this host lacks has no evidence. The audit applies this to every row, so
 * a classification defect cannot credit a wrong diagnostic as the expected one.
 */
export function test262PassEvidence(
	expected: Test262Expectation,
	actual: Test262Actual | undefined,
	exitCode?: number,
): boolean {
	if (actual === undefined || expected.missingHostFeature !== undefined) return false;
	if (expected.phase === "completion")
		return (
			actual.phase === "completion" &&
			actual.error === undefined &&
			actual.async === (expected.async ? "complete" : undefined) &&
			(exitCode === undefined || exitCode === 0)
		);
	return (
		actual.phase === expected.phase &&
		actual.error === expected.error &&
		(expected.phase !== "runtime" || exitCode !== 0)
	);
}
