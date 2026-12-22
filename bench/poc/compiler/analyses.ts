import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { observeAnalyses } from "../../../src/compiler/analysis.ts";
import type {
	AnalysisConsumer,
	Question,
	QuestionCounts,
} from "../../../src/compiler/analysis.ts";
import { build } from "../../../src/driver/build.ts";

/**
 * Counts what every compiler pass asks about the families of one application and how
 * much of it is computed: `analyses.ts <entry> [--pack <pack.json>]`. Without a pack
 * it builds the portable image. The counts are exact, so one run compares revisions.
 */
const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: { pack: { type: "string" } },
});
const [entry] = positionals;
if (entry === undefined) throw new Error("usage: analyses.ts <entry> [--pack <file>]");

type Row = QuestionCounts & { revisions: number };
const rows = new Map<`${AnalysisConsumer}.${Question}`, Row>();
const rebuilds: Record<string, number> = {};
observeAnalyses(({ consumer, questions, rebuilt }) => {
	if (rebuilt !== undefined) {
		const reason = `${consumer}.${rebuilt.question} because ${rebuilt.because}`;
		rebuilds[reason] = (rebuilds[reason] ?? 0) + 1;
	}
	for (const question of Object.keys(questions) as Array<Question>) {
		const counts = questions[question];
		const name = `${consumer}.${question}` as const;
		const row = rows.get(name) ?? {
			revisions: 0,
			requests: 0,
			computations: 0,
			visits: 0,
			bytes: 0,
		};
		rows.set(name, row);
		row.revisions++;
		row.requests += counts.requests;
		row.computations += counts.computations;
		row.visits += counts.visits;
		row.bytes += counts.bytes;
	}
});

const directory = mkdtempSync(path.join(tmpdir(), "mal-analyses-"));
try {
	await build({
		entry,
		output: path.join(directory, "app"),
		store: path.join(directory, "store"),
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		persistence: "off",
		...(values.pack === undefined
			? { product: "portable" as const }
			: { pack: path.resolve(values.pack) }),
	});
} finally {
	rmSync(directory, { recursive: true, force: true });
}
console.table(Object.fromEntries(rows));
console.table(rebuilds);
