import { readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseTest262Inventory } from "../src/test262/inventory.ts";

const inputs = process.argv.slice(2);
if (inputs.length === 0)
	throw new Error("usage: node scripts/test262-durations.ts INVENTORY.jsonl...");

const files = new Map<string, Map<string, Array<number>>>();
for (const input of inputs) {
	for (const row of parseTest262Inventory(readFileSync(input, "utf8"), input)) {
		if (row.backend !== "compiled" || row.mode !== "normal") continue;
		const measurement = row.measurements;
		if (measurement === undefined) continue;
		const milliseconds =
			measurement.stageMs + measurement.compileMs + (measurement.runMs ?? 0);
		if (!Number.isFinite(milliseconds) || milliseconds <= 0) continue;
		const variants = files.get(row.path) ?? new Map<string, Array<number>>();
		files.set(row.path, variants);
		const samples = variants.get(row.strictness) ?? [];
		samples.push(milliseconds);
		variants.set(row.strictness, samples);
	}
}
if (files.size === 0) throw new Error("no compiled/normal durations in the inventories");

function average(values: ReadonlyArray<number>): number {
	return Math.max(
		1,
		Math.round(values.reduce((sum, value) => sum + value, 0) / values.length),
	);
}

const groups = new Map<string, Array<number>>();
const outliers = new Map<string, number>();
const all: Array<number> = [];
for (const [file, variants] of files) {
	const group = file.split("/").slice(0, -1).slice(0, 4).join("/");
	const values = [...variants.values()].map(average);
	const groupSamples = groups.get(group) ?? [];
	groupSamples.push(...values);
	groups.set(group, groupSamples);
	all.push(...values);
	const total = values.reduce((sum, value) => sum + value, 0);
	if (total >= 2_000) outliers.set(file, total);
}
const sorted = <T>(entries: Iterable<[string, T]>) =>
	Object.fromEntries(
		[...entries].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
	);
const output = path.resolve(import.meta.dirname, "../src/test262/duration-weights.json");
const weights = {
	fallbackMs: average(all),
	groupMs: sorted([...groups].map(([group, values]) => [group, average(values)])),
	outlierMs: sorted(outliers),
};
writeFileSync(output, `${JSON.stringify(weights, null, "\t")}\n`);
console.log(
	`[test262-durations] ${files.size} files, ${groups.size} groups, ${outliers.size} outliers: ${output}`,
);
