import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { resolveBuildConfig } from "../src/build-config.ts";
import {
	CORE_OPTIMIZATION_BENCHMARK_ABLATIONS,
	type CoreOptimizationBenchmarkAblation,
} from "../src/compiler/core/core-optimization-families.ts";
import {
	completeCompilerOptimizationOwners,
	readCoreOptimizationRuntimeCounters,
	subtractCoreOptimizationRuntimeCounters,
} from "../src/compiler/core/core-optimization-owners.ts";
import type {
	CompilerOptimizationOwnerRuntimePhases,
	CoreOptimizationRuntimeCounters,
} from "../src/compiler/core/core-optimization-owners.ts";
import type {
	CoreInstrumentationMode,
	CoreOptimizationReport,
} from "../src/compiler/core/core-optimization-report.ts";
import { CorePrimaryTrace } from "../src/compiler/core/core-primary-trace.ts";
import { compileEntrypoint } from "../src/compiler/pipeline/compile-program.ts";
import { emitProgramTranslationUnits } from "../src/compiler/target/emit-program-image.ts";
import { serializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";
import { writeSourceChunks } from "../src/generated-source.ts";

const inputPath = process.argv[2];
const outputDirectory = process.argv[3];

if (inputPath === undefined || outputDirectory === undefined) {
	throw new Error("usage: self-compile <input> <output-directory>");
}

const instrumentationValue = process.env.MAL_CORE_INSTRUMENTATION ?? "off";
if (
	instrumentationValue !== "off" &&
	instrumentationValue !== "phases" &&
	instrumentationValue !== "counters" &&
	instrumentationValue !== "full"
) {
	throw new Error(`unknown Core instrumentation mode ${instrumentationValue}`);
}
const instrumentation: CoreInstrumentationMode = instrumentationValue;
const ablationValue = process.env.MAL_CORE_BENCHMARK_ABLATION;
if (
	ablationValue !== undefined &&
	!CORE_OPTIMIZATION_BENCHMARK_ABLATIONS.includes(
		ablationValue as CoreOptimizationBenchmarkAblation["family"],
	)
) {
	throw new Error(`unknown Core benchmark ablation ${ablationValue}`);
}
const coreOptimizationBenchmarkAblation =
	ablationValue === undefined
		? undefined
		: { family: ablationValue as CoreOptimizationBenchmarkAblation["family"] };

const primaryTracePath = process.env.MAL_CORE_PRIMARY_TRACE;
const primaryTrace =
	primaryTracePath === undefined || primaryTracePath === ""
		? undefined
		: (() => {
				const origin = process.hrtime.bigint();
				return new CorePrimaryTrace({
					// Native Maligator reports Node compatibility versions but no V8.
					host: typeof process.versions.v8 === "string" ? "node" : "maligator",
					clock: "process.hrtime.bigint",
					now: () => Number(process.hrtime.bigint() - origin),
					// MAL_CORE_PRIMARY_PROBE=1 adds the stale-answer probe; its compile is slower.
					probe: process.env.MAL_CORE_PRIMARY_PROBE === "1",
				});
			})();

const config = resolveBuildConfig({});

const phases = {
	graphMs: 0,
	semanticMs: 0,
	constructCoreMs: 0,
	optimizeCoreMs: 0,
	coreToExecutionMs: 0,
	coreToNativeMs: 0,
	executionToImageMs: 0,
	emitMs: 0,
	writeMs: 0,
};
type Phase = keyof typeof phases;
const runtimePhases: Partial<Record<Phase, CoreOptimizationRuntimeCounters>> = {};
const measure = <T,>(phase: Phase, run: () => T): T => {
	const runtimeBefore = readCoreOptimizationRuntimeCounters();
	const startedAt = Date.now();
	try {
		return run();
	} finally {
		phases[phase] += Date.now() - startedAt;
		const runtime = subtractCoreOptimizationRuntimeCounters(
			runtimeBefore,
			readCoreOptimizationRuntimeCounters(),
		);
		if (runtime !== undefined) {
			const current = runtimePhases[phase];
			runtimePhases[phase] = Object.freeze({
				allocatedBytes: (current?.allocatedBytes ?? 0) + runtime.allocatedBytes,
				collections: (current?.collections ?? 0) + runtime.collections,
			});
		}
	}
};

const compilePhases = {
	graph: "graphMs",
	semantic: "semanticMs",
	"construct core ir": "constructCoreMs",
	"optimize core ir": "optimizeCoreMs",
	"core to execution": "coreToExecutionMs",
	"core to native": "coreToNativeMs",
	"execution to image": "executionToImageMs",
} as const;
let optimizationReport: CoreOptimizationReport | undefined;
const image = compileEntrypoint(path.resolve(inputPath), {
	stripTypes: (source) => source,
	buildConfig: config,
	coreInstrumentation: instrumentation,
	coreOptimizationBenchmarkAblation,
	corePrimaryTrace: primaryTrace,
	afterCoreOptimization(_program, _context, report) {
		optimizationReport = report;
	},
	runPhase: (phase, run) => measure(compilePhases[phase], run),
});
if (optimizationReport === undefined) throw new Error("missing Core optimization report");

const units = measure("emitMs", () =>
	emitProgramTranslationUnits(image, { toolchainBridge: true }),
);

let wireBytes = 0;
measure("writeMs", () => {
	mkdirSync(outputDirectory, { recursive: true });
	const wire = serializeRuntimeImage(image.runtime, { debugInfo: false });
	wireBytes = wire.length;
	writeFileSync(path.join(outputDirectory, "self-compile.malw"), wire);
	for (let index = 0; index < units.length; index++) {
		const unit = units[index]!;
		writeSourceChunks(
			path.join(outputDirectory, `self-compile-${unit.id}.c`),
			unit.sourceChunks,
		);
	}
});
// Written after the outputs and outside the measured phases, so they stay comparable.
if (primaryTrace !== undefined) {
	writeSourceChunks(
		path.resolve(primaryTracePath!),
		primaryTrace.lines().map((line) => `${line}\n`),
	);
}

console.log(
	JSON.stringify({
		units: units.length,
		wireBytes,
		codeUnits: units.reduce((total, unit) => total + unit.sourceCodeUnits, 0),
		phases,
		optimizer: optimizationReport,
		owners: completeCompilerOptimizationOwners(
			optimizationReport.owners,
			phases,
			{
				inputInstructions: optimizationReport.input.instructions,
				outputInstructions: optimizationReport.output.instructions,
				generatedCodeUnits: units.reduce(
					(total, unit) => total + unit.sourceCodeUnits,
					0,
				),
			},
			runtimePhases as CompilerOptimizationOwnerRuntimePhases,
		),
	}),
);
