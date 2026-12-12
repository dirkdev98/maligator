import { readFileSync } from "node:fs";
import * as path from "node:path";

export interface ShardRequest {
	index: number;
	count: number;
	weights?: ReadonlyArray<number>;
}

export interface ShardItem {
	id: string;
	seconds: number;
	/** Optional native preparations this item requires; each costs once per shard. */
	preparations: ReadonlyArray<string>;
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
 * Deterministic longest-first partition. Items move as one unit while their own time
 * fits a shard's fair share, so an expensive prepared runtime is built once: first every
 * item linked to another through a shared preparation, then each set of items needing
 * the same preparations. The preparation does not count against the fit, because
 * splitting a unit pays it again in every shard the parts reach. Larger sets split.
 */
export function partitionShards(
	items: ReadonlyArray<ShardItem>,
	count: number,
	preparationSeconds: (preparation: string) => number,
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
	const cost = (preparations: Iterable<string>) =>
		[...preparations].reduce((total, name) => total + preparationSeconds(name), 0);
	const total =
		items.reduce((sum, item) => sum + item.seconds, 0) +
		cost(new Set(items.flatMap((item) => item.preparations)));
	interface Unit {
		ids: Array<string>;
		seconds: number;
		preparations: Array<string>;
	}
	const totalWeight = shares.reduce((sum, weight) => sum + weight, 0);
	const largestShare =
		(total * shares.reduce((max, weight) => Math.max(max, weight), 1)) / totalWeight;
	const toUnit = (members: ReadonlyArray<ShardItem>): Unit => ({
		ids: members.map((member) => member.id).sort(),
		seconds: members.reduce((sum, member) => sum + member.seconds, 0),
		preparations: [...new Set(members.flatMap((member) => member.preparations))].sort(),
	});
	const fits = (candidate: Unit) =>
		candidate.preparations.length > 0 && candidate.seconds <= largestShare;
	const linked = new Map<string, string>();
	const root = (preparation: string): string => {
		const parent = linked.get(preparation) ?? preparation;
		return parent === preparation ? parent : root(parent);
	};
	for (const item of items) {
		for (const preparation of item.preparations.slice(1)) {
			linked.set(root(preparation), root(item.preparations[0]!));
		}
	}
	const clusters = new Map<string, Map<string, Array<ShardItem>>>();
	const units: Array<Unit> = [];
	for (const item of items) {
		if (item.preparations.length === 0) {
			units.push(toUnit([item]));
			continue;
		}
		const clusterKey = root(item.preparations[0]!);
		const cluster = clusters.get(clusterKey) ?? new Map<string, Array<ShardItem>>();
		clusters.set(clusterKey, cluster);
		const key = [...new Set(item.preparations)].sort().join("\0");
		cluster.set(key, [...(cluster.get(key) ?? []), item]);
	}
	for (const groups of clusters.values()) {
		const whole = toUnit([...groups.values()].flat());
		if (fits(whole)) {
			units.push(whole);
			continue;
		}
		for (const members of groups.values()) {
			const group = toUnit(members);
			if (fits(group)) units.push(group);
			else units.push(...members.map((member) => toUnit([member])));
		}
	}
	const shards = Array.from({ length: count }, () => ({
		seconds: 0,
		preparations: new Set<string>(),
		items: [] as Array<string>,
	}));
	const standalone = (unit: Unit) => unit.seconds + cost(new Set(unit.preparations));
	units.sort(
		(left, right) =>
			standalone(right) - standalone(left) ||
			(left.ids[0]! < right.ids[0]! ? -1 : left.ids[0]! > right.ids[0]! ? 1 : 0),
	);
	for (const unit of units) {
		let best = 0;
		let bestFinish = Number.POSITIVE_INFINITY;
		let bestCost = Number.POSITIVE_INFINITY;
		for (const [index, shard] of shards.entries()) {
			const finish =
				shard.seconds +
				cost(unit.preparations.filter((name) => !shard.preparations.has(name))) +
				unit.seconds;
			const costByCapacity = finish / shares[index]!;
			if (costByCapacity < bestCost) {
				best = index;
				bestFinish = finish;
				bestCost = costByCapacity;
			}
		}
		const shard = shards[best]!;
		shard.seconds = bestFinish;
		for (const name of unit.preparations) shard.preparations.add(name);
		shard.items.push(...unit.ids);
	}
	return shards.map((shard) => shard.items);
}

export interface ShardDurations {
	/** Recorded wall seconds per test file. */
	files: Map<string, number>;
	/** Recorded wall seconds per stage without test files, such as the leak audit. */
	stages: Map<string, number>;
	/** Recorded wall seconds per native runtime preparation, built before any test runs. */
	preparations: Map<string, number>;
}

function durationMap(label: string, value: unknown): Map<string, number> {
	if (value === undefined) return new Map();
	if (value === null || typeof value !== "object") {
		throw new Error(`tests/test-suite-durations.json has invalid ${label}`);
	}
	return new Map(
		Object.entries(value).map(([name, seconds]) => {
			if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
				throw new Error(`invalid recorded duration for ${name}`);
			}
			return [name, seconds];
		}),
	);
}

/**
 * Recorded durations for one host platform and lane, used only to balance shards.
 * Sanitizers slow files unevenly, so their lane keeps its own table. Hosts differ in
 * relative cost, so a platform without its own table borrows Linux's.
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
		platforms?: Record<
			string,
			{ files?: unknown; stages?: unknown; preparations?: unknown }
		>;
	};
	if (document.schema !== 4 || document.platforms === undefined) {
		throw new Error("tests/test-suite-durations.json must use schema 4");
	}
	const tables = [
		"linux",
		platform,
		...(lane === "sanitizer" ? ["linux-sanitizer", `${platform}-sanitizer`] : []),
	].filter((name, index, names) => names.indexOf(name) === index);
	const durations: ShardDurations = {
		files: new Map(),
		stages: new Map(),
		preparations: new Map(),
	};
	for (const name of tables) {
		const table = document.platforms[name];
		if (table === undefined) continue;
		for (const entry of durationMap(`${name} files`, table.files))
			durations.files.set(...entry);
		for (const entry of durationMap(`${name} stages`, table.stages))
			durations.stages.set(...entry);
		for (const entry of durationMap(`${name} preparations`, table.preparations))
			durations.preparations.set(...entry);
	}
	return durations;
}
