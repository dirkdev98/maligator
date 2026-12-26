import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cumulativeGcDelta, processCpuDeltaMs } from "../scripts/bench-http-ordinary.ts";
import {
	formatOhaDuration,
	parseCheckedOhaOutput,
	parseOhaOutput,
	sampleSnapshotHttp,
} from "../scripts/bench-http.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

describe("HTTP benchmark support", () => {
	it("parses oha throughput and converts p99 seconds to milliseconds", () => {
		expect(
			parseOhaOutput(
				JSON.stringify({
					summary: { requestsPerSec: 1234.5 },
					latencyPercentiles: { p99: 0.0125 },
				}),
			),
		).toEqual({ rps: 1234.5, p99Ms: 12.5 });
	});

	it("formats fractional workload durations without floating-point artifacts", () => {
		expect(formatOhaDuration(3 * 0.6)).toBe("1800ms");
		expect(formatOhaDuration(0.2)).toBe("200ms");
		expect(() => formatOhaDuration(0)).toThrow(/must be positive/);
	});

	it("rejects incomplete oha metrics instead of recording zeros", () => {
		expect(() => parseOhaOutput('{"summary":{"requestsPerSec":10}}')).toThrow(
			/requestsPerSec and p99/,
		);
	});

	it("rejects transport failures and unexpected status codes while allowing fixture errors", () => {
		const output = (
			statusCodeDistribution: Record<string, number>,
			errorDistribution: Record<string, number> = {},
		) =>
			JSON.stringify({
				summary: { requestsPerSec: 78, total: 2 },
				latencyPercentiles: { p99: 0.01 },
				statusCodeDistribution,
				errorDistribution,
			});
		expect(
			parseCheckedOhaOutput(
				output({ 200: 100, 302: 3, 404: 2, 500: 1 }, { "aborted due to deadline": 50 }),
				[200, 302, 404, 500],
			),
		).toEqual({
			rps: 78,
			p99Ms: 10,
			completedRequests: 106,
			completedRps: 53,
			abortedRequests: 50,
		});
		expect(() => parseCheckedOhaOutput(output({ 200: 10, 503: 1 }), [200])).toThrow(
			/unexpected statuses/,
		);
		expect(() => parseCheckedOhaOutput(output({ 200: 10 }), [200, 302])).toThrow(
			/unexpected statuses/,
		);
		expect(() => parseCheckedOhaOutput(output({ 200: NaN }), [200])).toThrow(
			/unexpected statuses/,
		);
		expect(() =>
			parseCheckedOhaOutput(output({ 200: 10 }, { "connection refused": 1 }), [200]),
		).toThrow(/transport errors/);
		expect(() =>
			parseCheckedOhaOutput(
				JSON.stringify({
					summary: { requestsPerSec: 10 },
					latencyPercentiles: { p99: 0.01 },
					statusCodeDistribution: { 200: 10 },
					errorDistribution: {},
				}),
				[200],
			),
		).toThrow(/elapsed duration/);
	});

	it("validates the full snapshot sample against its selected workload", () => {
		const directory = mkdtempSync(path.join(tmpdir(), "mal-http-sample-"));
		try {
			const oha = path.join(directory, "oha");
			writeExecutableFixture(oha, '#!/bin/sh\nprintf "%s\\n" "$OHA_REPORT"\n');
			vi.stubEnv("PATH", directory);
			const report = (statuses: Record<string, number>, errors = {}) => {
				vi.stubEnv(
					"OHA_REPORT",
					JSON.stringify({
						summary: { requestsPerSec: 110, total: 1 },
						latencyPercentiles: { p99: 0.01 },
						statusCodeDistribution: statuses,
						errorDistribution: errors,
					}),
				);
			};
			report({ 200: 60, 302: 10, 404: 10, 500: 10 }, { "aborted due to deadline": 20 });
			expect(sampleSnapshotHttp("routes", "paths.txt", "1s", 50)).toEqual({
				rps: 110,
				p99Ms: 10,
			});
			report({ 201: 100 }, { "connection refused": 10 });
			expect(() => sampleSnapshotHttp("json", "paths.txt", "1s", 50)).toThrow(
				/transport errors/,
			);
			report({ 200: 100, 503: 10 });
			expect(() => sampleSnapshotHttp("bare", "http://127.0.0.1/", "1s", 50)).toThrow(
				/unexpected statuses/,
			);
		} finally {
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("rejects a CPU delta from a replaced or regressed server process", () => {
		const before = { pid: 42, startTimeTicks: 100, cpuTicks: 500 };
		expect(processCpuDeltaMs(before, { ...before, cpuTicks: 550 }, 100)).toBe(500);
		expect(
			processCpuDeltaMs(before, { ...before, startTimeTicks: 101 }, 100),
		).toBeUndefined();
		expect(processCpuDeltaMs(before, { ...before, cpuTicks: 499 }, 100)).toBeUndefined();
	});

	it("subtracts cumulative GC work without treating last-cycle gauges as counters", () => {
		expect(
			cumulativeGcDelta(
				{ collections: 2, allocated_bytes: 100, total_ms: 3, max_pause_ms: 2 },
				{ collections: 4, allocated_bytes: 140, total_ms: 4, max_pause_ms: 1 },
			),
		).toEqual({ collections: 2, allocated_bytes: 40, total_ms: 1 });
		expect(() =>
			cumulativeGcDelta(
				{ collections: 2, allocated_bytes: 100, total_ms: 3 },
				{ collections: 1, allocated_bytes: 140, total_ms: 4 },
			),
		).toThrow(/moved backward/);
		expect(() =>
			cumulativeGcDelta(
				{ collections: 2, allocated_bytes: 100, total_ms: 3.001 },
				{ collections: 2, allocated_bytes: 100, total_ms: 3 },
			),
		).toThrow(/total_ms moved backward/);
	});
});
