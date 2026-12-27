import { describe, expect, it } from "vitest";
import { analyzeModule } from "../src/compiler/analyzed-module.ts";
import { CompileError } from "../src/compiler/diagnostics.ts";
import type { Diagnostic } from "../src/compiler/diagnostics.ts";
import { sha256 } from "../src/store/store.ts";
import type { Test262Frontmatter } from "../src/test262/types.ts";
import {
	test262BuildFailureObservation,
	test262BuiltObservation,
	test262ExecutionObservation,
	test262Expectation,
	test262PassEvidence,
} from "../src/test262/verdict.ts";

function file(frontmatter: Test262Frontmatter = {}) {
	return { frontmatter };
}

const parseNegative = file({ negative: { phase: "parse", type: "SyntaxError" } });
const resolutionNegative = file({
	negative: { phase: "resolution", type: "SyntaxError" },
});
const runtimeNegative = file({ negative: { phase: "runtime", type: "TypeError" } });

function rejected(...diagnostics: Array<Partial<Diagnostic>>) {
	const complete = diagnostics.map((diagnostic) => ({
		file: "/corpus/test/case.js",
		line: 1,
		column: 1,
		message: "syntax error: unexpected token",
		...diagnostic,
	}));
	return {
		kind: "diagnostics" as const,
		diagnostics: complete,
		message: new CompileError(complete).message,
	};
}

function completed(stdout: Array<string>, exitCode = 0) {
	return { stdout: stdout.join("\n"), stderr: "", exitCode };
}

const hex = (name: string) => Buffer.from(name).toString("hex");

/** The record of a normal completion after `prints`, whose arguments the host reports. */
const normalAfter = (...prints: Array<string>) =>
	["##COMPLETION runtime NORMAL", ...prints.map(hex)].join(" print=");

describe("Test262 build verdicts", () => {
	it("credits a negative test only with a unanimous early error of its phase and type", () => {
		const parseSyntax = { earlyError: { phase: "parse", name: "SyntaxError" } } as const;
		expect(test262BuildFailureObservation(parseNegative, rejected(parseSyntax))).toEqual({
			verdict: "PASSED",
			actual: { phase: "parse", error: "SyntaxError" },
		});
		expect(
			test262BuildFailureObservation(
				parseNegative,
				rejected(parseSyntax, { earlyError: { phase: "parse", name: "ReferenceError" } }),
			),
		).toMatchObject({ verdict: "COMPILE_FAILED", actual: { phase: "compile" } });
		expect(
			test262BuildFailureObservation(
				parseNegative,
				rejected({ earlyError: { phase: "parse", name: "ReferenceError" } }),
			),
		).toMatchObject({ verdict: "FAILED", layer: "parse" });
	});

	it("blames the earlier phase when a negative test is rejected in the wrong one", () => {
		expect(
			test262BuildFailureObservation(
				parseNegative,
				rejected({
					message: "missing export",
					earlyError: { phase: "resolution", name: "SyntaxError" },
				}),
			),
		).toMatchObject({ verdict: "FAILED", layer: "parse" });
		expect(
			test262BuildFailureObservation(
				resolutionNegative,
				rejected({ earlyError: { phase: "parse", name: "SyntaxError" } }),
			),
		).toMatchObject({ verdict: "FAILED", layer: "parse" });
	});

	it("counts a syntax error of a module the test imports as a resolution rejection", () => {
		const verdict = (test: string, ...files: Array<string>) =>
			test262BuildFailureObservation(
				resolutionNegative,
				rejected(
					...files.map((file) => ({
						file,
						earlyError: { phase: "parse", name: "SyntaxError" } as const,
					})),
				),
				new Set(),
				test,
			).verdict;
		expect(verdict("test/case.js", "test/dep_FIXTURE.js")).toBe("PASSED");
		expect(verdict("test/case.js", "test/case.js")).toBe("FAILED");
		expect(verdict("test/case.js", "test/case.js", "test/dep_FIXTURE.js")).not.toBe(
			"PASSED",
		);
	});

	it("separates parser, static-semantics and resolution rejections of valid code", () => {
		expect(
			test262BuildFailureObservation(
				file(),
				rejected({ earlyError: { phase: "parse", name: "SyntaxError" } }),
			),
		).toMatchObject({ verdict: "COMPILE_FAILED", layer: "parse" });
		expect(
			test262BuildFailureObservation(
				file(),
				rejected({
					message: "Identifier 'x' has already been declared",
					earlyError: { phase: "parse", name: "SyntaxError" },
				}),
			),
		).toMatchObject({ verdict: "COMPILE_FAILED", layer: "early-error" });
		expect(
			test262BuildFailureObservation(
				file(),
				rejected({ earlyError: { phase: "resolution", name: "SyntaxError" } }),
			),
		).toMatchObject({ verdict: "COMPILE_FAILED", layer: "resolution" });
	});

	it("keeps an unsupported construct apart from an expected rejection", () => {
		expect(
			test262BuildFailureObservation(
				parseNegative,
				rejected({ message: "unsupported statement WithStatement" }),
			),
		).toMatchObject({
			verdict: "UNSUPPORTED",
			layer: "emit",
			actual: { phase: "compile" },
		});
	});

	it.each([
		[
			"a compiler crash",
			{ kind: "exception", message: "SyntaxError: x", stage: "parse" },
		],
		["an unsupported option", { kind: "exception", message: "SyntaxError: option" }],
		["a verifier rejection", { kind: "verifier", message: "SyntaxError: x" }],
		["a missing linker", { kind: "linker-unavailable", message: "SyntaxError: x" }],
		["an unclassified diagnostic", rejected({ message: "SyntaxError: x" })],
		[
			"a rejected runner input",
			rejected({
				file: "cases/a/entry.mjs",
				earlyError: { phase: "parse", name: "SyntaxError" },
			}),
		],
	] as const)("never credits a parse negative with %s", (_cause, failure) => {
		const { verdict, actual } = test262BuildFailureObservation(
			parseNegative,
			failure,
			new Set(["cases/a/entry.mjs"]),
		);
		expect(verdict).not.toBe("PASSED");
		expect(test262PassEvidence(test262Expectation(parseNegative), actual)).toBe(false);
	});

	it("reports compiler crashes by the stage they left", () => {
		expect(
			test262BuildFailureObservation(file(), { kind: "verifier", message: "bad IR" }),
		).toMatchObject({ verdict: "COMPILER_CRASHED", layer: "verifier" });
		expect(
			test262BuildFailureObservation(file(), {
				kind: "exception",
				message: "ld failed",
				stage: "link",
			}),
		).toMatchObject({ verdict: "COMPILER_CRASHED", layer: "link" });
		expect(
			test262BuildFailureObservation(file(), {
				kind: "exception",
				message: "undefined is not a function",
				stage: "emit",
			}),
		).toMatchObject({ verdict: "COMPILER_CRASHED", layer: "emit" });
	});

	it("blames a missing linker on the infrastructure, not the compiler", () => {
		const observation = test262BuildFailureObservation(file(), {
			kind: "linker-unavailable",
			message: "the linker is missing",
		});
		expect(observation).toMatchObject({ verdict: "HARNESS_ERROR", layer: "link" });
		expect(observation.reason).toContain("the linker is missing");
	});

	it("attributes a rejected runner input to the harness, not the language", () => {
		expect(
			test262BuildFailureObservation(
				file(),
				rejected({
					file: "cases/a/entry.mjs",
					earlyError: { phase: "resolution", name: "SyntaxError" },
				}),
				new Set(["cases/a/entry.mjs"]),
			),
		).toMatchObject({ verdict: "HARNESS_ERROR", layer: "harness" });
	});

	it("fails a parse or resolution negative that compiled", () => {
		expect(test262BuiltObservation(resolutionNegative)).toMatchObject({
			verdict: "FAILED",
			layer: "resolution",
			actual: { phase: "compiled" },
		});
		expect(test262BuiltObservation(runtimeNegative)).toBeUndefined();
		expect(test262BuiltObservation(file())).toBeUndefined();
	});

	it("classifies a strict Script parse rejection from the frontend as a SyntaxError", () => {
		let failure: unknown;
		try {
			analyzeModule("strict.js", "entry", "var static = 1;", {
				digest: sha256,
				script: "strict",
			});
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(CompileError);
		const { diagnostics, message } = failure as CompileError;
		expect(
			test262BuildFailureObservation(parseNegative, {
				kind: "diagnostics",
				diagnostics,
				message,
			}).verdict,
		).toBe("PASSED");
	});
});

describe("Test262 execution verdicts", () => {
	it("uses the completion record's constructor for runtime-negative tests", () => {
		expect(
			test262ExecutionObservation(
				runtimeNegative,
				completed(
					[
						"Uncaught RangeError: misleading text",
						`##COMPLETION runtime THROW ${hex("TypeError")}`,
					],
					1,
				),
			),
		).toEqual({ verdict: "PASSED", actual: { phase: "runtime", error: "TypeError" } });
		expect(
			test262ExecutionObservation(
				runtimeNegative,
				completed(["Uncaught TypeError: spoofed", "##COMPLETION runtime THROW -"], 1),
			),
		).toMatchObject({ verdict: "FAILED", layer: "runtime" });
		expect(
			test262ExecutionObservation(
				runtimeNegative,
				completed(["##COMPLETION runtime NORMAL"]),
			),
		).toMatchObject({
			verdict: "FAILED",
			layer: "runtime",
			actual: { phase: "completion" },
		});
	});

	it("fails a case whose harness threw before the test ran", () => {
		expect(
			test262ExecutionObservation(
				runtimeNegative,
				completed([`##COMPLETION harness THROW ${hex("TypeError")}`], 1),
			),
		).toMatchObject({
			verdict: "FAILED",
			layer: "harness",
			actual: { phase: "harness", error: "TypeError" },
		});
	});

	it("separates a deadline, a crash and a missing completion record", () => {
		expect(
			test262ExecutionObservation(file(), {
				stdout: "",
				stderr: "",
				exitCode: null,
				timedOut: true,
			}),
		).toMatchObject({ verdict: "TIMEOUT", layer: "timeout" });
		expect(
			test262ExecutionObservation(file(), {
				stdout: "",
				stderr: "fatal",
				exitCode: null,
				signal: "SIGSEGV",
			}),
		).toMatchObject({
			verdict: "CRASHED",
			layer: "crash",
			actual: { phase: "runtime", error: "SIGSEGV" },
		});
		expect(
			test262ExecutionObservation(file(), { stdout: "", stderr: "", exitCode: 3 }),
		).toMatchObject({ verdict: "CRASHED", layer: "crash" });
	});

	it("requires normal completion as well as async success", () => {
		const asyncFile = file({ flags: ["async"] });
		const passed = test262ExecutionObservation(
			asyncFile,
			completed([normalAfter("Test262:AsyncTestComplete")]),
		);
		expect(passed.verdict).toBe("PASSED");
		expect(test262PassEvidence(test262Expectation(asyncFile), passed.actual)).toBe(true);
		for (const record of [
			`##COMPLETION runtime THROW ${hex("Error")} print=${hex("Test262:AsyncTestComplete")}`,
			normalAfter("Test262:AsyncTestComplete"),
		])
			expect(test262ExecutionObservation(asyncFile, completed([record], 1)).verdict).toBe(
				"FAILED",
			);
	});

	it.each<[string, Array<string>, "failed" | "missing"]>([
		["no print", [normalAfter()], "missing"],
		["a longer print", [normalAfter("Test262:AsyncTestComplete ")], "missing"],
		[
			"a completion only on standard output",
			["Test262:AsyncTestComplete", normalAfter()],
			"missing",
		],
		[
			"a failure beside a completion",
			[normalAfter("Test262:AsyncTestComplete", "Test262:AsyncTestFailure:Error: no")],
			"failed",
		],
		[
			"a failure that quotes the completion on its own line",
			[normalAfter("Test262:AsyncTestFailure:Error: no\nTest262:AsyncTestComplete")],
			"failed",
		],
	])("fails an async test that leaves %s", (_evidence, stdout, async) => {
		const asyncFile = file({ flags: ["async"] });
		const observation = test262ExecutionObservation(asyncFile, completed(stdout));
		expect(observation).toMatchObject({
			verdict: "FAILED",
			layer: "runtime",
			actual: { phase: "completion", async },
		});
		if (async === "failed")
			expect(observation.reason).toBe("Test262:AsyncTestFailure:Error: no");
		expect(test262PassEvidence(test262Expectation(asyncFile), observation.actual)).toBe(
			false,
		);
	});
});

describe("Test262 host features", () => {
	const features = ["IsHTMLDDA"];

	it.each<[string, Test262Frontmatter, Array<string>, number]>([
		["a completion", {}, ["##COMPLETION runtime NORMAL"], 0],
		[
			"an async completion",
			{ flags: ["async"] },
			[normalAfter("Test262:AsyncTestComplete")],
			0,
		],
		[
			"an expected exception",
			{ negative: { phase: "runtime", type: "TypeError" } },
			[`##COMPLETION runtime THROW ${hex("TypeError")}`],
			1,
		],
	])(
		"does not credit %s of a test whose host feature is missing",
		(_outcome, frontmatter, stdout, exitCode) => {
			const execution = completed(stdout, exitCode);
			expect(test262ExecutionObservation(file(frontmatter), execution).verdict).toBe(
				"PASSED",
			);
			const needsHost = file({ ...frontmatter, features });
			const observation = test262ExecutionObservation(needsHost, execution);
			expect(observation).toMatchObject({ verdict: "FAILED", layer: "harness" });
			expect(test262PassEvidence(test262Expectation(needsHost), observation.actual)).toBe(
				false,
			);
		},
	);

	it("credits an early error without running the host", () => {
		const test = file({ ...parseNegative.frontmatter, features });
		expect(
			test262BuildFailureObservation(
				test,
				rejected({ earlyError: { phase: "parse", name: "SyntaxError" } }),
			).verdict,
		).toBe("PASSED");
	});
});

describe("Test262 pass evidence", () => {
	it("accepts only the stipulated phase and error, or normal completion", () => {
		const expected = test262Expectation(parseNegative);
		expect(test262PassEvidence(expected, { phase: "parse", error: "SyntaxError" })).toBe(
			true,
		);
		expect(test262PassEvidence(expected, { phase: "parse", error: "TypeError" })).toBe(
			false,
		);
		expect(
			test262PassEvidence(expected, { phase: "resolution", error: "SyntaxError" }),
		).toBe(false);
		expect(test262PassEvidence(test262Expectation(file()), { phase: "completion" })).toBe(
			true,
		);
		expect(test262PassEvidence(test262Expectation(file()), undefined)).toBe(false);
	});
});
