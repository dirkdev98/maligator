import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { getHeapStatistics } from "node:v8";
import { resolveBuildConfig } from "../src/build-config.ts";
import {
	decodeCoreFunctionRecord,
	encodeCoreFunctionRecord,
} from "../src/compiler/core/core-function-record-codec.ts";
import type { CoreFunctionRecord } from "../src/compiler/core/core-function-record.ts";
import type { CoreFunctionId } from "../src/compiler/core/core-ir.ts";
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
	CoreOptimizationPhase,
	CoreOptimizationReport,
} from "../src/compiler/core/core-optimization-report.ts";
import { corePrimaryAttemptCodec } from "../src/compiler/core/core-primary-attempt-record-codec.ts";
import type {
	CorePrimaryExecutionOptions,
	CorePrimarySessionMeasurement,
} from "../src/compiler/core/core-primary-execution.ts";
import type { CorePrimarySessionProbe } from "../src/compiler/core/core-primary-trace.ts";
import {
	CORE_PRIMARY_PHASES,
	CorePrimaryTrace,
} from "../src/compiler/core/core-primary-trace.ts";
import { projectCoreSpecializationRecipes } from "../src/compiler/core/core-specialization-recipes.ts";
import type { CoreProgram } from "../src/compiler/core/core-store.ts";
import type { SourceRecordReferences } from "../src/compiler/frontend/source-function-origins.ts";
import { compileEntrypoint } from "../src/compiler/pipeline/compile-program.ts";
import { emitProgramTranslationUnits } from "../src/compiler/target/emit-program-image.ts";
import { nativeFunctionKeyOrigins } from "../src/compiler/target/native-function-key-origins.ts";
import type {
	NativeRenderRecord,
	NativeRenderStore,
	NativeRenderStoreCounts,
} from "../src/compiler/target/native-render-store.ts";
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

class SelfCompilePrimaryTrace extends CorePrimaryTrace {
	functionCount = 0;
	readonly phaseVisits: Array<number> = [];
	#visits = 0;

	override beginLoop(
		program: CoreProgram,
		functions: ReadonlyArray<CoreFunctionId>,
		probe?: CorePrimarySessionProbe,
	): void {
		// Construction can leave work that creates more functions before the primary loop.
		this.functionCount = program.functionCapacity;
		super.beginLoop(program, functions, probe);
	}

	override beginSession(functionId: CoreFunctionId): void {
		this.#visits = 0;
		super.beginSession(functionId);
	}

	override phase<Result>(phase: CoreOptimizationPhase, run: () => Result): Result {
		// Native clock ticks can span a whole phase, so elapsed time cannot prove it ran.
		if (CORE_PRIMARY_PHASES[this.#visits] !== phase)
			throw new Error(`unexpected primary phase ${phase}`);
		this.#visits++;
		return super.phase(phase, run);
	}

	override endSession(): void {
		super.endSession();
		this.phaseVisits.push(this.#visits);
	}
}

const host = typeof process.versions.v8 === "string" ? "node" : "maligator";
const primaryTracePath = process.env.MAL_CORE_PRIMARY_TRACE;
const recordEvidence = process.env.MAL_SELF_COMPILE_EVIDENCE === "1";
const primaryIsolation = process.env.MAL_CORE_PRIMARY_ISOLATION ?? "serial";
const lookahead = primaryIsolation.startsWith("ahead:")
	? Number(primaryIsolation.slice("ahead:".length))
	: undefined;
const primaryMode = lookahead === undefined ? primaryIsolation : "ahead";
if (
	(primaryMode !== "serial" && primaryMode !== "inline" && primaryMode !== "ahead") ||
	(primaryMode === "ahead" &&
		(lookahead === undefined || !Number.isSafeInteger(lookahead) || lookahead <= 0))
)
	throw new Error(`unknown Core primary isolation mode ${primaryIsolation}`);
const discardEveryValue = process.env.MAL_CORE_PRIMARY_DISCARD_EVERY;
const discardEvery =
	discardEveryValue === undefined ? undefined : Number(discardEveryValue);
const verifyRecords = process.env.MAL_CORE_PRIMARY_VERIFY_RECORDS === "1";
const diagnose = process.env.MAL_CORE_PRIMARY_DIAGNOSE === "1";
const roundTripAttempts = process.env.MAL_CORE_PRIMARY_ROUND_TRIP_ATTEMPTS === "1";
const measurePrimary = process.env.MAL_CORE_PRIMARY_COSTS === "1";
// The experimental one-helper route; bench/primary-helper/preload.mts installs the executor.
const primaryHelper =
	process.env.MAL_CORE_PRIMARY_HELPER === "1"
		? (globalThis as Record<symbol, CorePrimaryExecutionOptions["helper"]>)[
				Symbol.for("maligator.corePrimaryHelperExecutor")
			]
		: undefined;
if (process.env.MAL_CORE_PRIMARY_HELPER === "1" && primaryHelper === undefined)
	throw new Error(
		"MAL_CORE_PRIMARY_HELPER needs node --import bench/primary-helper/preload.mts",
	);
const primaryMeasurements: Array<CorePrimarySessionMeasurement> = [];
let primaryNs: number | undefined;
let primaryRecordsVerified = 0;
const recordCodecSamples: Array<{
	readonly function: CoreFunctionId;
	readonly bytes: number;
	readonly encodeNs: number;
	readonly decodeNs: number;
	readonly cloneNs: number | undefined;
}> = [];

function roundTripRecord(input: CoreFunctionRecord): CoreFunctionRecord {
	let clone: CoreFunctionRecord | undefined;
	let cloneNs: number | undefined;
	const cloneRecord = () => {
		const started = process.hrtime.bigint();
		clone = structuredClone(input);
		cloneNs = Number(process.hrtime.bigint() - started);
	};
	const cloneFirst = host === "node" && (recordCodecSamples.length & 1) === 0;
	if (cloneFirst) cloneRecord();
	const started = process.hrtime.bigint();
	const bytes = encodeCoreFunctionRecord(input);
	const encoded = process.hrtime.bigint();
	const decoded = decodeCoreFunctionRecord(bytes);
	const finished = process.hrtime.bigint();
	if (host === "node" && !cloneFirst) cloneRecord();
	if (clone !== undefined && !isDeepStrictEqual(input, clone))
		throw new Error("Structured clone changed the record");
	recordCodecSamples.push({
		function: input.function,
		bytes: bytes.length,
		encodeNs: Number(encoded - started),
		decodeNs: Number(finished - encoded),
		cloneNs,
	});
	return decoded;
}
const primaryClockOrigin =
	primaryMode !== "serial" || measurePrimary ? process.hrtime.bigint() : 0n;
const primaryExecution: CorePrimaryExecutionOptions | undefined =
	primaryMode === "serial" && !measurePrimary
		? undefined
		: {
				mode: primaryMode,
				lookahead,
				discardEvery,
				diagnose,
				now: () => Number(process.hrtime.bigint() - primaryClockOrigin),
				onSession: measurePrimary
					? (sample: CorePrimarySessionMeasurement) => primaryMeasurements.push(sample)
					: undefined,
				onLoop: measurePrimary
					? (totalNs: number) => {
							primaryNs = totalNs;
						}
					: undefined,
				roundTripRecord: verifyRecords ? roundTripRecord : undefined,
				roundTripAttempts: roundTripAttempts ? corePrimaryAttemptCodec : undefined,
				helper: primaryHelper,
				verifyRoundTrip: verifyRecords
					? (input: unknown, rebuilt: unknown) => {
							if (!isDeepStrictEqual(input, rebuilt))
								throw new Error("Core function record changed after rebuilding");
							primaryRecordsVerified++;
						}
					: undefined,
			};
if (
	primaryMode === "serial" &&
	(verifyRecords || discardEvery !== undefined || diagnose || roundTripAttempts)
)
	throw new Error(
		"Core primary discard, blocker diagnosis and record or attempt round trips require primary isolation",
	);

function heapAllocatedBytes(): number | undefined {
	if (host === "maligator") return readCoreOptimizationRuntimeCounters()?.allocatedBytes;
	const statistics = getHeapStatistics() as ReturnType<typeof getHeapStatistics> & {
		readonly total_allocated_bytes?: number;
	};
	return statistics.total_allocated_bytes;
}

const primaryTrace =
	primaryTracePath === undefined || primaryTracePath === ""
		? undefined
		: (() => {
				const origin = process.hrtime.bigint();
				return new SelfCompilePrimaryTrace({
					host,
					clock: "process.hrtime.bigint",
					now: () => Number(process.hrtime.bigint() - origin),
					// MAL_CORE_PRIMARY_PROBE=1 adds the stale-answer probe; its compile is slower.
					probe: process.env.MAL_CORE_PRIMARY_PROBE === "1",
				});
			})();

const config = resolveBuildConfig({});

// Experiment: keeps rendered C across runs in this directory, by native function key.
const renderStoreDirectory = process.env.MAL_SELF_COMPILE_RENDER_STORE;
let renderStoreReferences: SourceRecordReferences | undefined;
let renderStoreKeys: ReadonlyArray<string | undefined> | undefined;
const renderStoreKeyRequest = {
	references(references: SourceRecordReferences) {
		renderStoreReferences = references;
	},
	origins(program: CoreProgram) {
		return renderStoreReferences === undefined
			? undefined
			: nativeFunctionKeyOrigins(program, renderStoreReferences);
	},
	receive(keys: ReadonlyArray<string | undefined>) {
		renderStoreKeys = keys;
	},
};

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
let optimizerAllocatedBytes: number | undefined;
const measure = <T,>(phase: Phase, run: () => T): T => {
	const runtimeBefore = readCoreOptimizationRuntimeCounters();
	const allocated =
		measurePrimary && phase === "optimizeCoreMs" ? heapAllocatedBytes() : undefined;
	const startedAt = Date.now();
	try {
		return run();
	} finally {
		phases[phase] += Date.now() - startedAt;
		if (allocated !== undefined)
			optimizerAllocatedBytes = heapAllocatedBytes()! - allocated;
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
let decisions: string | undefined;
const allocatedBefore = measurePrimary ? heapAllocatedBytes() : undefined;
const image = compileEntrypoint(path.resolve(inputPath), {
	stripTypes: (source) => source,
	buildConfig: config,
	coreInstrumentation: instrumentation,
	coreOptimizationBenchmarkAblation,
	corePrimaryTrace: primaryTrace,
	corePrimaryExecution: primaryExecution,
	afterCoreOptimization(_program, _context, report, plan) {
		optimizationReport = report;
		if (recordEvidence) {
			// The serial plan exists even with Core instrumentation off.
			decisions = hash(
				"sha256",
				JSON.stringify(
					{ ...plan, recipes: projectCoreSpecializationRecipes(plan.recipes) },
					(key, value: unknown) =>
						/(?:Ms|Ns)$/.test(key) && typeof value === "number" ? undefined : value,
				),
				"hex",
			);
		}
	},
	runPhase: (phase, run) => measure(compilePhases[phase], run),
	...(renderStoreDirectory === undefined
		? {}
		: { nativeFunctionKeys: renderStoreKeyRequest }),
});
if (optimizationReport === undefined) throw new Error("missing Core optimization report");

const renderStoreFile =
	renderStoreDirectory === undefined
		? undefined
		: path.join(renderStoreDirectory, "native-render-store.json");
// JSON with tagged Maps and Sets, because the native driver's `node:v8` has no
// serializer.
const encodeRenderStore = (records: ReadonlyMap<string, NativeRenderRecord>): string =>
	JSON.stringify([...records], (_key, value: unknown) =>
		value instanceof Set
			? { $set: [...(value as Set<unknown>)] }
			: value instanceof Map
				? { $map: [...(value as Map<unknown, unknown>)] }
				: value,
	);
const decodeRenderStore = (text: string): Map<string, NativeRenderRecord> =>
	new Map(
		JSON.parse(text, (_key, value: unknown) => {
			if (value === null || typeof value !== "object" || Array.isArray(value))
				return value;
			if ("$set" in value) return new Set(value.$set as Array<unknown>);
			if ("$map" in value) return new Map(value.$map as Array<[unknown, unknown]>);
			return value;
		}) as Array<[string, NativeRenderRecord]>,
	);
let renderStoreLoadMs = 0;
let renderStoreCounts: NativeRenderStoreCounts | undefined;
const renderStoreRecords = new Map<string, NativeRenderRecord>();
let renderStore: NativeRenderStore | undefined;
if (renderStoreFile !== undefined) {
	const keys = renderStoreKeys;
	if (keys?.length !== image.native.functions.length)
		throw new Error("the render store needs one native function key per function");
	const started = performance.now();
	const stored = existsSync(renderStoreFile)
		? decodeRenderStore(readFileSync(renderStoreFile, "utf8"))
		: new Map<string, NativeRenderRecord>();
	renderStoreLoadMs = performance.now() - started;
	renderStore = {
		keys,
		globals: renderStoreReferences?.globals ?? new Map(),
		get(key) {
			const record = stored.get(key);
			// A record this build looked up stays until a new render replaces it.
			if (record !== undefined && !renderStoreRecords.has(key))
				renderStoreRecords.set(key, record);
			return record;
		},
		set(key, record) {
			renderStoreRecords.set(key, record);
		},
		report(counts) {
			renderStoreCounts = counts;
		},
	};
}

const units = measure("emitMs", () =>
	emitProgramTranslationUnits(image, {
		toolchainBridge: true,
		...(renderStore === undefined ? {} : { nativeRenderStore: renderStore }),
	}),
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
let renderStoreSaveMs = 0;
let renderStoreCodeUnits = 0;
if (renderStoreFile !== undefined) {
	const started = performance.now();
	const text = encodeRenderStore(renderStoreRecords);
	mkdirSync(path.dirname(renderStoreFile), { recursive: true });
	writeFileSync(renderStoreFile, text);
	renderStoreSaveMs = performance.now() - started;
	renderStoreCodeUnits = text.length;
}
// Written after the outputs and outside the measured phases, so they stay comparable.
if (primaryTrace !== undefined) {
	writeSourceChunks(
		path.resolve(primaryTracePath!),
		primaryTrace.lines().map((line) => `${line}\n`),
	);
}

const allocatedAfter = measurePrimary ? heapAllocatedBytes() : undefined;
console.log(
	JSON.stringify({
		units: units.length,
		...(recordEvidence
			? {
					unitOrder: units.map((unit) => `self-compile-${unit.id}.c`),
					decisions,
					primary: {
						host,
						mode: "serial",
						isolation: primaryIsolation,
						recordsVerified: verifyRecords ? primaryRecordsVerified : undefined,
						reuse: "forced-miss",
						functions: primaryTrace?.functionCount,
						phaseVisits: primaryTrace?.phaseVisits,
					},
				}
			: {}),
		recordCodecSamples: verifyRecords ? recordCodecSamples : undefined,
		primaryCosts: measurePrimary
			? {
					primaryNs,
					allocatedBytes:
						allocatedBefore === undefined || allocatedAfter === undefined
							? undefined
							: allocatedAfter - allocatedBefore,
					optimizerAllocatedBytes,
					sessions: primaryMeasurements,
				}
			: undefined,
		renderStore:
			renderStoreFile === undefined
				? undefined
				: {
						loadMs: renderStoreLoadMs,
						saveMs: renderStoreSaveMs,
						codeUnits: renderStoreCodeUnits,
						records: renderStoreRecords.size,
						restored: renderStoreCounts?.restored,
						missing: renderStoreCounts?.missing,
						written: renderStoreCounts?.written,
						rejected: Object.fromEntries(renderStoreCounts?.rejected ?? []),
						unstorable: Object.fromEntries(renderStoreCounts?.unstorable ?? []),
					},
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
