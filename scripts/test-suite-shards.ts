import { readFileSync } from "node:fs";
import * as path from "node:path";

export interface ShardRequest {
	index: number;
	count: number;
	weights?: ReadonlyArray<number>;
}

/**
 * Wall seconds in the two cache states a push meets. Most pushes find the native
 * compile cache and the runtime pack warm; a compiler or runtime change rebuilds
 * them, which slows files unevenly.
 */
export interface ShardSeconds {
	typical: number;
	rebuild: number;
}

export interface ShardItem {
	id: string;
	seconds: ShardSeconds;
}

export function parseShard(value: string | undefined): ShardRequest {
	const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(value ?? "");
	const index = Number(match?.[1]);
	const count = Number(match?.[2]);
	if (match === null || index > count) {
		throw new Error("--shard requires INDEX/COUNT with 1 <= INDEX <= COUNT");
	}
	return { index, count };
}

/**
 * Deterministic largest-first partition that balances both cache states at once. A plan
 * cannot tell which state the push it serves will meet, and one tuned for either
 * leaves the other uneven, so the next item goes to the shard where its larger finish,
 * measured against that state's fair share, stays smallest.
 */
export function partitionShards(
	items: ReadonlyArray<ShardItem>,
	count: number,
	weights?: ReadonlyArray<number>,
): Array<Array<string>> {
	if (!Number.isSafeInteger(count) || count < 1) {
		throw new RangeError("shard count must be a positive integer");
	}
	const shares = weights ?? Array<number>(count).fill(1);
	if (
		shares.length !== count ||
		shares.some((weight) => !Number.isSafeInteger(weight) || weight < 1)
	) {
		throw new RangeError("shard weights must contain one positive integer per shard");
	}
	const ids = new Set(items.map((item) => item.id));
	if (ids.size !== items.length) throw new Error("shard items must have unique ids");
	const add = (left: ShardSeconds, right: ShardSeconds): ShardSeconds => ({
		typical: left.typical + right.typical,
		rebuild: left.rebuild + right.rebuild,
	});
	const none: ShardSeconds = { typical: 0, rebuild: 0 };
	const total = items.reduce((sum, item) => add(sum, item.seconds), none);
	const totalWeight = shares.reduce((sum, weight) => sum + weight, 0);
	// The larger of a load's fractions of each state's total, per unit of weight.
	const size = (seconds: ShardSeconds, weight: number) =>
		(Math.max(
			total.typical > 0 ? seconds.typical / total.typical : 0,
			total.rebuild > 0 ? seconds.rebuild / total.rebuild : 0,
		) *
			totalWeight) /
		weight;
	const shards = shares.map((weight) => ({
		weight,
		seconds: none,
		items: [] as Array<string>,
	}));
	const largestFirst = [...items].sort(
		(left, right) =>
			size(right.seconds, 1) - size(left.seconds, 1) ||
			(left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
	);
	for (const item of largestFirst) {
		const finishSize = (shard: (typeof shards)[number]) =>
			size(add(shard.seconds, item.seconds), shard.weight);
		const best = shards.reduce((left, right) =>
			finishSize(right) < finishSize(left) ? right : left,
		);
		best.seconds = add(best.seconds, item.seconds);
		best.items.push(item.id);
	}
	return shards.map((shard) => shard.items);
}

export interface ShardDurations {
	/** Recorded wall seconds per test file. */
	files: Map<string, ShardSeconds>;
	/** Recorded wall seconds per stage without test files, such as the leak audit. */
	stages: Map<string, ShardSeconds>;
}

const durationPair = (value: unknown): value is [number, number] =>
	Array.isArray(value) &&
	value.length === 2 &&
	value.every(
		(seconds) => typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0,
	);

function durationMap(label: string, value: unknown): Map<string, ShardSeconds> {
	if (value === undefined) return new Map();
	if (value === null || typeof value !== "object") {
		throw new Error(`tests/test-suite-durations.json has invalid ${label}`);
	}
	return new Map(
		Object.entries(value).map(([name, seconds]) => {
			if (!durationPair(seconds))
				throw new Error(`invalid recorded duration for ${name}`);
			return [name, { typical: seconds[0], rebuild: seconds[1] }];
		}),
	);
}

/**
 * Recorded durations for one host platform and lane, used only to balance shards. Each
 * entry holds a typical and a rebuild duration. Sanitizers slow files unevenly, so their
 * lane keeps its own table. Hosts differ in relative cost, so a platform without its own
 * table borrows Linux's.
 */
export function readShardDurations(
	root: string,
	platform: NodeJS.Platform = process.platform,
	lane?: string,
): ShardDurations {
	const document = JSON.parse(
		readFileSync(path.join(root, "tests/test-suite-durations.json"), "utf8"),
	) as {
		schema?: unknown;
		platforms?: Record<string, { files?: unknown; stages?: unknown }>;
	};
	if (document.schema !== 5 || document.platforms === undefined) {
		throw new Error("tests/test-suite-durations.json must use schema 5");
	}
	const host = platform === "linux" ? `linux-${process.arch}` : platform;
	const tables = [
		"linux",
		platform,
		host,
		...(lane === "sanitizer"
			? ["linux-sanitizer", `${platform}-sanitizer`, `${host}-sanitizer`]
			: []),
	].filter((name, index, names) => names.indexOf(name) === index);
	const durations: ShardDurations = {
		files: new Map(),
		stages: new Map(),
	};
	for (const name of tables) {
		const table = document.platforms[name];
		if (table === undefined) continue;
		for (const entry of durationMap(`${name} files`, table.files))
			durations.files.set(...entry);
		for (const entry of durationMap(`${name} stages`, table.stages))
			durations.stages.set(...entry);
	}
	return durations;
}
