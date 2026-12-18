import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";
import {
	leastSquares,
	measureRecordTransport,
	readCapturedRecords,
	runRecordTransportMeasure,
	summarizeRecordTransport,
} from "../scripts/core-record-transport-measure.ts";
import { lowerSemanticProgramToCore } from "../src/compiler/core/core-frontend.ts";
import { encodeCoreFunctionRecord } from "../src/compiler/core/core-function-record-codec.ts";
import { analyzeSourceAndRunSemanticAnalysis } from "../src/compiler/frontend/semantic-analysis.ts";

function capture(source: string): Uint8Array {
	const { program } = lowerSemanticProgramToCore(
		analyzeSourceAndRunSemanticAnalysis(source, "/entry.js"),
		{ sourceOrigins: {} },
	);
	program.finalizeConstructionGeneration();
	const entries = [...program.functionIds()].map((id, ordinal) => {
		const bytes = encodeCoreFunctionRecord(program.function(id).functionRecord());
		const entry = new Uint8Array(12 + bytes.length);
		const view = new DataView(entry.buffer);
		view.setUint32(0, ordinal, true);
		view.setUint32(4, id, true);
		view.setUint32(8, bytes.length, true);
		entry.set(bytes, 12);
		return entry;
	});
	return new Uint8Array(entries.flatMap((entry) => [...entry]));
}

it("prices every transport path for an attempt with proof reads and facts", async () => {
	const records = readCapturedRecords(
		capture(`
			let cell = 1;
			function write(value) { cell = value; }
			function read() { return cell + 1; }
			globalThis.run = () => { write(2); return read(); };
		`),
	);
	const reads = records.slice(1, 3).map((record) => record.function);
	const samples = await measureRecordTransport(records, [
		{ ordinal: records[0]!.ordinal, facts: 5, reads },
	]);

	expect(samples).toHaveLength(1);
	expect(samples[0]).toMatchObject({ reads: reads.length, facts: 5 });
	for (const path of ["clone", "packed", "retained"] as const)
		expect(samples[0]!.paths[path].roundTripNs).toBeGreaterThan(0);
	expect(summarizeRecordTransport(samples).readBytes).toBe(
		records.slice(1, 3).reduce((sum, record) => sum + record.bytes.length, 0),
	);
});

it("writes replay transfer costs for every attempt in a capture folder", async () => {
	const directory = mkdtempSync(path.join(os.tmpdir(), "mal-record-transport-"));
	try {
		const bytes = capture("globalThis.run = (value) => value + 1;");
		const attempts = readCapturedRecords(bytes).map((record) => ({
			ordinal: record.ordinal,
			facts: 2,
			reads: [],
		}));
		writeFileSync(path.join(directory, "records.bin"), bytes);
		writeFileSync(path.join(directory, "attempts.json"), JSON.stringify(attempts));
		const output = path.join(directory, "measured");
		await runRecordTransportMeasure([directory, "--output", output]);

		for (const name of ["clone", "packed", "retained"]) {
			const costs: unknown = JSON.parse(
				readFileSync(path.join(output, `transfer-costs-${name}.json`), "utf8"),
			);
			expect(costs).toMatchObject({
				sessions: attempts.map((attempt) => ({ ordinal: attempt.ordinal })),
			});
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it("rejects a capture whose last entry is cut short", () => {
	const bytes = capture("globalThis.value = 42");
	expect(() => readCapturedRecords(bytes.subarray(0, bytes.length - 1))).toThrow(
		"Truncated record capture entry",
	);
});

it("recovers a linear cost and leaves a column without variation at zero", () => {
	const rows = [
		[1, 10, 0],
		[1, 20, 0],
		[1, 40, 0],
	];
	const [intercept, perInstruction, perFact] = leastSquares(
		rows,
		rows.map(([, instructions]) => 3_000 + 25 * instructions!),
	);
	expect(intercept).toBeCloseTo(3_000);
	expect(perInstruction).toBeCloseTo(25);
	expect(perFact).toBe(0);
});
