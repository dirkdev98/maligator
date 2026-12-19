/**
 * Reruns the deterministic design checks and records each against the numbers first
 * reported on Linux x86-64 with Node 24.24.0: the address-movement layout model, the
 * exhaustive cycle-reset comparison and the equal-answer dependency check.
 *
 *   node bench/poc/controls/design-checks.ts [--repeat=N] [--checks=layout,cycle,dependencies]
 */
import { mkdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { captureRunManifest, writeResult } from "../manifest.ts";
import {
	integerFlag,
	runCommand,
	scratchRoot,
	selectionFlag,
	type CommandRecord,
} from "./command.ts";

const checks = selectionFlag("checks", ["layout", "cycle", "dependencies"] as const);
const repeat = integerFlag("repeat", 1);
const scratch = path.join(scratchRoot, "design-checks");

interface LayoutRow {
	readonly layout: string;
	readonly growth: number;
	readonly meanPadding: number;
	readonly p50: number;
	readonly p95: number;
	readonly max: number;
}

function parseLayout(record: CommandRecord): Array<LayoutRow> {
	return record.stdout
		.split("\n")
		.map((line) =>
			/^(\S+) growth (\d+) mean padding, p50, p95, max (\S+) (\d+) (\d+) (\d+)$/.exec(
				line,
			),
		)
		.filter((match) => match !== null)
		.map((match) => ({
			layout: match[1]!,
			growth: Number(match[2]),
			meanPadding: Number(match[3]),
			p50: Number(match[4]),
			p95: Number(match[5]),
			max: Number(match[6]),
		}));
}

// Rows the earlier report published; the script prints more layouts than it tabulated.
const layoutReference: ReadonlyArray<Omit<LayoutRow, "max">> = [
	{ layout: "12163/4", growth: 32, meanPadding: 0, p50: 6110, p95: 11526 },
	{ layout: "12163/4", growth: 256, meanPadding: 0, p50: 6110, p95: 11526 },
	{ layout: "64/4096", growth: 32, meanPadding: 389792, p50: 33, p95: 61 },
	{ layout: "64/4096", growth: 256, meanPadding: 389792, p50: 34, p95: 2527 },
	{ layout: "256/4096", growth: 32, meanPadding: 103072, p50: 126, p95: 244 },
	{ layout: "256/4096", growth: 256, meanPadding: 103072, p50: 131, p95: 254 },
	{ layout: "256/4096", growth: 4096, meanPadding: 103072, p50: 6110, p95: 11526 },
	{ layout: "64/1024+1024/8192", growth: 32, meanPadding: 141984, p50: 33, p95: 62 },
	{ layout: "64/1024+1024/8192", growth: 256, meanPadding: 141984, p50: 42, p95: 953 },
];

function compareLayout(rows: ReadonlyArray<LayoutRow>) {
	return layoutReference.map((reference) => {
		const row = rows.find(
			(candidate) =>
				candidate.layout === reference.layout && candidate.growth === reference.growth,
		);
		const measured = row && { meanPadding: row.meanPadding, p50: row.p50, p95: row.p95 };
		const expected = {
			meanPadding: reference.meanPadding,
			p50: reference.p50,
			p95: reference.p95,
		};
		return {
			layout: reference.layout,
			growth: reference.growth,
			expected,
			measured,
			matches: isDeepStrictEqual(measured, expected),
		};
	});
}

function parseCycle(record: CommandRecord) {
	const match = /cases: (\d+), schedules: (\d+), wrong: (\d+), stale: (\d+)/.exec(
		record.stdout,
	);
	return match
		? {
				cases: Number(match[1]),
				schedules: Number(match[2]),
				wrong: Number(match[3]),
				stale: Number(match[4]),
			}
		: undefined;
}

const cycleReference = { cases: 262144, schedules: 1572864, wrong: 0, stale: 22320 };

function parseDependencies(record: CommandRecord) {
	const series = (variant: string) =>
		new RegExp(`^${variant} ([\\d ]+)$`, "m")
			.exec(record.stdout)?.[1]
			?.split(" ")
			.map(Number);
	return { correct: series("correct"), stale: series("stale") };
}

const dependenciesReference = {
	correct: [70, 70, 70, 90, 90],
	stale: [70, 70, 70, 70, 90],
};

const script = (name: string) => path.join(import.meta.dirname, name);
const definitions = {
	layout: { experiment: "controls-address-movement", file: "address-movement.mjs" },
	cycle: { experiment: "controls-cycle-reset", file: "cycle-reset.mjs" },
	dependencies: { experiment: "controls-dependencies", file: "poc-dependencies.mjs" },
} as const;

mkdirSync(scratch, { recursive: true });
let mismatches = 0;
try {
	for (const check of checks) {
		const { experiment, file } = definitions[check];
		const manifest = captureRunManifest(experiment, {
			repeat,
			script: `bench/poc/controls/${file}`,
		});
		const runs = Array.from({ length: repeat }, (_, round) => {
			const record = runCommand(
				`${check} round ${round}`,
				[process.execPath, script(file)],
				{ cwd: scratch },
			);
			if (check === "layout") {
				const rows = parseLayout(record);
				const comparison = compareLayout(rows);
				return {
					command: record,
					rows,
					comparison,
					matches: comparison.every((row) => row.matches),
				};
			}
			if (check === "cycle") {
				const measured = parseCycle(record);
				return {
					command: record,
					measured,
					expected: cycleReference,
					matches: isDeepStrictEqual(measured, cycleReference),
				};
			}
			const measured = parseDependencies(record);
			return {
				command: record,
				measured,
				expected: dependenciesReference,
				matches: isDeepStrictEqual(measured, dependenciesReference),
			};
		});
		const reference = "Linux x86-64, Node 24.24.0, as first reported";
		writeResult(manifest, { reference, runs });
		for (const run of runs) {
			if (run.command.status !== 0 || !run.matches) mismatches++;
			process.stdout.write(
				`${check}: exit ${String(run.command.status)}, matches reference: ${String(run.matches)}, ${run.command.wallMs.toFixed(0)} ms\n`,
			);
		}
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
process.exitCode = mismatches === 0 ? 0 : 1;
