import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import type { CoreInstrumentationMode } from "../src/compiler/core/core-optimization-report.ts";
import type {
	CorePrimaryExecutionOptions,
	CorePrimarySessionMeasurement,
} from "../src/compiler/core/core-primary-execution.ts";
import { CorePrimaryTrace } from "../src/compiler/core/core-primary-trace.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { compileEntrypoint } from "../src/compiler/pipeline/compile-program.ts";
import { serializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";

const SOURCE = `
	const settings = { limit: 3, label: "field" };
	function read(extra) { return settings.limit + extra; }
	async function* inspect(next) {
		try {
			yield await next(settings.label);
			return read(4);
		} catch (error) {
			yield error;
		}
	}
	function first(value) { return value; }
	function second(value) { return value; }
	function third(value) { return value; }
	globalThis.entries = [read, inspect, first, second, third];
`;

function compile(
	execution?: CorePrimaryExecutionOptions,
	instrumentation?: CoreInstrumentationMode,
): Uint8Array {
	const { runtime } = compileSemanticProgramToProgramImage(
		analyzeSourceAndRunSemanticAnalysis(SOURCE, "/entry.js"),
		{ corePrimaryExecution: execution, coreInstrumentation: instrumentation },
	);
	return serializeRuntimeImage(runtime, { debugInfo: false });
}

it("keeps the emitted image when primary sessions run on private stores", () => {
	const samples: Array<CorePrimarySessionMeasurement> = [];
	const inline = compile(
		{ mode: "inline", onSession: (sample) => samples.push(sample) },
		"phases",
	);
	expect(inline).toEqual(compile(undefined, "phases"));
	expect(samples.every((sample) => sample.outcome === "committed")).toBe(true);
	expect(samples.length).toBeGreaterThan(0);
});

it("reruns a discarded primary session at its serial turn", () => {
	const samples: Array<CorePrimarySessionMeasurement> = [];
	const inline = compile({
		mode: "inline",
		discardEvery: 1,
		onSession: (sample) => samples.push(sample),
	});
	expect(samples.some(({ outcome }) => outcome === "discarded")).toBe(true);
	expect(
		samples.some(
			({ outcome, ownerOperations }) =>
				outcome === "committed" && Object.keys(ownerOperations).length > 0,
		),
	).toBe(true);
	expect(inline).toEqual(compile());
});

it("keeps stale-answer probe analyses current after committing a rebuilt store", () => {
	const entry = fileURLToPath(
		new URL("../bench/core-primary-workloads/closure-heavy.mjs", import.meta.url),
	);
	const buildConfig = resolveBuildConfig({});
	let clock = 0;
	const trace = new CorePrimaryTrace({
		host: "node",
		clock: "test",
		now: () => clock++,
		probe: true,
	});
	const inline = compileEntrypoint(entry, {
		buildConfig,
		corePrimaryExecution: { mode: "inline" },
		corePrimaryTrace: trace,
	});
	const serial = compileEntrypoint(entry, { buildConfig });
	expect(serializeRuntimeImage(inline.runtime, { debugInfo: false })).toEqual(
		serializeRuntimeImage(serial.runtime, { debugInfo: false }),
	);
});
