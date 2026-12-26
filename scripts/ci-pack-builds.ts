import { existsSync, readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";

const directory = process.argv[2];
if (!directory) throw new Error("expected a pack build log directory");

const records = (existsSync(directory) ? readdirSync(directory) : [])
	.filter((file) => file.endsWith(".jsonl"))
	.flatMap((file) =>
		readFileSync(path.join(directory, file), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { startedAtMs: number; durationMs: number }),
	)
	.sort((left, right) => left.startedAtMs - right.startedAtMs);
const buildSeconds = records.reduce((sum, record) => sum + record.durationMs, 0) / 1000;
console.log(
	`Runtime packs built during tests: ${records.length} (${buildSeconds.toFixed(3)} build seconds)`,
);
for (const record of records) console.log(`[test-pack-build] ${JSON.stringify(record)}`);
