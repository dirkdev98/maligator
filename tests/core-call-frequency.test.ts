import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import { CoreAnalysisManager } from "../src/compiler/core/core-analysis-manager.ts";
import {
	coreBlockFrequencies,
	CoreCallFrequencies,
} from "../src/compiler/core/core-call-frequency.ts";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import { coreInstanceMethodHints } from "../src/compiler/core/core-instance-method-hints.ts";
import { buildCoreControlFlow } from "../src/compiler/core/core-ir-control-flow.ts";
import { CoreOptimizationReportBuilder } from "../src/compiler/core/core-optimization-report.ts";
import { CORE_PROGRAM_FLOW_ANALYSIS } from "../src/compiler/core/core-program-flow-analysis.ts";
import type { CoreFunctionStore, CoreProgram } from "../src/compiler/core/core-store.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { optimizeSemanticProgramToCore } from "../src/compiler/pipeline/compile-core-common.ts";
import { analyzeEntrypoint } from "../src/compiler/pipeline/compile-program-common.ts";
import { coreFunctionNamed, coreOperations } from "./helpers/core-inspection.ts";

/** Block frequency of each `mark(n)` call in `subject`, by `n`. */
function markFrequencies(source: string): ReadonlyMap<number, number> {
	const { program } = lowerSemanticProgramToCore(
		analyzeSourceAndRunSemanticAnalysis(
			`function mark(n) { return n; }\n${source}`,
			"call-frequency.js",
		),
	);
	const fn = coreFunctionNamed(program, "subject")!;
	const frequencies = coreBlockFrequencies(
		fn,
		buildCoreControlFlow(program, fn.id, { exceptions: false }),
	);
	const operations = coreOperations(fn);
	const marks = new Map<number, number>();
	for (const operation of operations) {
		if (operation.opcode !== "call") continue;
		const argument = operations.find(
			(candidate) =>
				candidate.opcode === "createNumber" &&
				candidate.outputs[0] === operation.inputs[2],
		);
		if (typeof argument?.attributes.value === "number")
			marks.set(argument.attributes.value, frequencies[operation.block]!);
	}
	return marks;
}

function compileModule<Result>(
	source: string,
	inspect: (program: CoreProgram, analyses: CoreAnalysisManager) => Result,
): Result {
	const directory = mkdtempSync(join(tmpdir(), "mal-call-frequency-"));
	try {
		const entry = join(directory, "main.mjs");
		writeFileSync(entry, source);
		// Core optimization is all these tests inspect; emitting the image would only add time.
		const runPhase = <T>(_phase: string, run: () => T): T => run();
		const { semantic, facts } = analyzeEntrypoint(
			entry,
			{ buildConfig: resolveBuildConfig({}) },
			runPhase,
		);
		const { program, context } = optimizeSemanticProgramToCore(
			semantic,
			facts === undefined ? {} : { facts },
			runPhase,
		);
		return inspect(
			program,
			new CoreAnalysisManager(
				program,
				context,
				new CoreOptimizationReportBuilder(program),
			),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function callsIn(fn: CoreFunctionStore) {
	return coreOperations(fn).filter(({ opcode }) => opcode === "call");
}

describe("static block frequencies", () => {
	it("splits a branch evenly and rejoins it", () => {
		const marks = markFrequencies(
			"function subject(flag) { if (flag) mark(1); else mark(2); mark(3); }",
		);
		expect(marks.get(1)).toBeCloseTo(marks.get(3)! / 2);
		expect(marks.get(2)).toBeCloseTo(marks.get(3)! / 2);
		expect(marks.get(3)).toBeCloseTo(1);
	});

	it("runs a loop body more than once per entry", () => {
		const marks = markFrequencies(
			"function subject(count) { for (let i = 0; i < count; i++) mark(1); }",
		);
		expect(marks.get(1)).toBeGreaterThan(1);
	});

	it("passes on what entered a loop after it, whichever exit it leaves by", () => {
		const marks = markFrequencies(
			"function subject(items) { for (const item of items) { if (item) break; mark(1); } mark(2); }",
		);
		expect(marks.get(2)).toBeCloseTo(1);
	});

	it("treats a branch that throws as an error path", () => {
		const marks = markFrequencies(
			"function subject(flag) { if (flag) { mark(1); throw new Error('bad'); } mark(2); }",
		);
		expect(marks.get(1)).toBeLessThan(marks.get(2)! / 8);
	});
});

describe("static call frequencies", () => {
	it("bounds what mutually recursive callers in loops pass on to each other", () => {
		const frequencies = compileModule(
			`function even(n, items) { let total = 0; for (const item of items) total += n > 0 ? odd(n - 1, items) : item; return total; }
			function odd(n, items) { let total = 0; for (const item of items) total += n > 0 ? even(n - 1, items) : -item; return total; }
			console.log(even(Number(process.argv.length), [1, 2, 3]));`,
			(program, analyses) => {
				const estimate = new CoreCallFrequencies(
					program,
					analyses,
					analyses.get(CORE_PROGRAM_FLOW_ANALYSIS, { scope: "program" }),
					coreInstanceMethodHints(program, analyses.compilationContext),
				);
				return ["even", "odd"].map((name) =>
					estimate.function(coreFunctionNamed(program, name)!.id),
				);
			},
		);
		for (const frequency of frequencies) expect(frequency).toBeLessThan(2 ** 10);
	});
});

describe("cross-call ranking by estimated frequency", () => {
	it("spends a short budget on a hot caller's straight-line call before loops in callers that run once", () => {
		// A larger callee lets fewer cold callers exhaust the cross-call budget.
		const cold = Array.from({ length: 80 }, (_, index) => `cold${index}`);
		const mixed = Array.from(
			{ length: 4 },
			(_, index) => `((value * ${index + 3} + 1) ^ (value >> ${(index % 5) + 1}))`,
		).join(" + ");
		// `hot` stays too large to inline, so its own call to `mix` remains a candidate.
		const filler = Array.from(
			{ length: 30 },
			(_, index) => `total = (total * ${index + 3}) ^ (total >> ${(index % 5) + 1});`,
		).join(" ");
		const callsLeft = compileModule(
			`function mix(value) { return ${mixed}; }
			function hot(value) { let total = value; ${filler} return mix(total); }
			${cold.map((name, index) => `function ${name}(values) { let total = ${index}; for (const value of values) total += mix(value); return total; }`).join("\n")}
			let sum = 0;
			for (let i = 0; i < 64; i++) for (let j = 0; j < 64; j++) for (let k = 0; k < 64; k++) sum += hot(i ^ j ^ k);
			${cold.map((name) => `sum += ${name}([sum, 1, 2]);`).join("\n")}
			console.log(sum);`,
			(program) => ({
				hot: callsIn(coreFunctionNamed(program, "hot")!).length,
				cold: cold.filter((name) => callsIn(coreFunctionNamed(program, name)!).length > 0)
					.length,
			}),
		);
		expect(callsLeft.hot).toBe(0);
		// Without a short budget the test couldn't tell the rankings apart.
		expect(callsLeft.cold).toBeGreaterThan(0);
	});
});
