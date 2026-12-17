import { describe, expect, it } from "vitest";
import type { CoreFunctionId } from "../src/compiler/core/core-ir.ts";
import { CorePrimaryTrace } from "../src/compiler/core/core-primary-trace.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";
import { compileSemanticProgramToProgramImage } from "../src/compiler/pipeline/compile-core.ts";
import { serializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";

const SHARED_SETTINGS = `
const settings = { limit: 3, label: "x" };
function readLimit(extra) { return settings.limit + extra; }
function readLabel() { return settings.label; }
globalThis.readLimit = readLimit;
globalThis.readLabel = readLabel;
`;

interface TraceRecord {
	readonly kind: string;
	readonly [field: string]: unknown;
}

function compileTraced(
	source: string,
	probe = false,
): {
	readonly records: ReadonlyArray<TraceRecord>;
	readonly functionIds: ReadonlyArray<CoreFunctionId>;
	readonly image: Uint8Array;
} {
	let clock = 0;
	const trace = new CorePrimaryTrace({
		host: "node",
		clock: "test",
		now: () => clock++,
		probe,
	});
	let functionIds: ReadonlyArray<CoreFunctionId> = [];
	const image = compileSemanticProgramToProgramImage(
		analyzeSourceAndRunSemanticAnalysis(source, "/entry.js"),
		{
			corePrimaryTrace: trace,
			afterCoreOptimization(program) {
				functionIds = [...program.functionIds()];
			},
		},
	);
	return {
		records: trace.lines().map((line) => JSON.parse(line) as TraceRecord),
		functionIds,
		image: serializeRuntimeImage(image.runtime, { debugInfo: false }),
	};
}

function recordsOfKind(records: ReadonlyArray<TraceRecord>, kind: string) {
	return records.filter((record) => record.kind === kind);
}

describe("Core primary-loop trace", () => {
	it("records every primary session in function order with all five phases", () => {
		const { records, functionIds } = compileTraced(SHARED_SETTINGS);
		const [header] = recordsOfKind(records, "header");
		const sessions = recordsOfKind(records, "session");
		expect(sessions.map((session) => session.function)).toEqual(
			functionIds.slice(0, header!.functions as number),
		);
		expect(sessions.map((session) => session.ordinal)).toEqual(
			sessions.map((_, ordinal) => ordinal),
		);
		for (const session of sessions)
			expect(session.phaseNs).toHaveLength((header!.phases as Array<string>).length);
	});

	it("reports a cross-function static-cell read as a shared query naming its writer", () => {
		const { records } = compileTraced(SHARED_SETTINGS);
		const reader = recordsOfKind(records, "session").find(
			(session) => session.name === "readLimit",
		)!;
		const writers = recordsOfKind(records, "query")
			.filter((query) => query.session === reader.ordinal)
			.flatMap((query) => query.writerOrdinals as Array<number>);
		expect(writers).not.toHaveLength(0);
		for (const writer of writers) expect(writer).toBeLessThan(reader.ordinal as number);
		expect(reader.firstSerial).toMatchObject({ reason: "shared-static-cell-query" });
	});

	it("reports budgets that never bind as null", () => {
		const { records } = compileTraced(SHARED_SETTINGS);
		const [summary] = recordsOfKind(records, "summary");
		expect(summary!.budgets).toMatchObject({
			proof: { firstBind: null, firstDenial: null },
			precheck: { firstBind: null, firstDenial: null },
		});
	});

	it.each([false, true])(
		"compiles the same program image with the trace on (probe %s)",
		(probe) => {
			const untraced = serializeRuntimeImage(
				compileSemanticProgramToProgramImage(
					analyzeSourceAndRunSemanticAnalysis(SHARED_SETTINGS, "/entry.js"),
				).runtime,
				{ debugInfo: false },
			);
			expect(compileTraced(SHARED_SETTINGS, probe).image).toEqual(untraced);
		},
	);

	it("names every function whose loads a cell query's precheck scans", () => {
		const { records } = compileTraced(SHARED_SETTINGS);
		const sessions = recordsOfKind(records, "session");
		const idOf = (name: string) =>
			sessions.find((session) => session.name === name)!.function;
		const reader = sessions.find((session) => session.name === "readLimit")!;
		const query = recordsOfKind(records, "query").find(
			(record) => record.session === reader.ordinal,
		)!;
		expect(query.readerIds).toEqual(
			expect.arrayContaining([idOf("readLimit"), idOf("readLabel")]),
		);
	});

	it("declares the writer of a cell before the session that reads it runs", () => {
		const { records } = compileTraced(SHARED_SETTINGS, true);
		const reader = recordsOfKind(records, "session").find(
			(session) => session.name === "readLimit",
		)!;
		const writers = recordsOfKind(records, "query")
			.filter((query) => query.session === reader.ordinal)
			.flatMap((query) => query.writers as Array<number>);
		expect(writers).not.toHaveLength(0);
		expect((reader.probe as { declared: Array<number> }).declared).toEqual(
			expect.arrayContaining(writers),
		);
	});
});
