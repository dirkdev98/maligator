import { readFileSync } from "node:fs";
import * as path from "node:path";

export interface ShardRequest {
	index: number;
	count: number;
	weights?: ReadonlyArray<number>;
}

/**
 * Wall seconds in the two cache states a push meets. Most pushes find the native
 * compile cache and the prepared runtimes warm; a compiler or runtime change rebuilds
 * them, which slows files unevenly and turns preparations from seconds into minutes.
 */
export interface ShardSeconds {
	typical: number;
	rebuild: number;
}

export interface ShardItem {
	id: string;
	seconds: ShardSeconds;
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
 * Deterministic largest-first partition that balances both cache states at once. A plan
 * cannot tell which state the push it serves will meet, and one tuned for either
 * leaves the other uneven, so each shard takes the next unit where its larger finish,
 * measured against that state's fair share, stays smallest.
 *
 * Items move as one unit while their own time fits a shard's fair share in both states,
 * so an expensive prepared runtime is built once: first every item linked to another
 * through a shared preparation, then each set of items needing the same preparations.
 * The preparation does not count against the fit, because splitting a unit pays it
 * again in every shard the parts reach. Larger sets split.
 */
export function partitionShards(
	items: ReadonlyArray<ShardItem>,
	count: number,
	preparationSeconds: (preparation: string) => ShardSeconds,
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
	const cost = (preparations: Iterable<string>) =>
		[...preparations].reduce((total, name) => add(total, preparationSeconds(name)), none);
	const total = add(
		items.reduce((sum, item) => add(sum, item.seconds), none),
		cost(new Set(items.flatMap((item) => item.preparations))),
	);
	const totalWeight = shares.reduce((sum, weight) => sum + weight, 0);
	// The larger of a load's fractions of each state's total, per unit of weight.
	const size = (seconds: ShardSeconds, weight: number) =>
		(Math.max(
			total.typical > 0 ? seconds.typical / total.typical : 0,
			total.rebuild > 0 ? seconds.rebuild / total.rebuild : 0,
		) *
			totalWeight) /
		weight;
	const largestWeight = shares.reduce((max, weight) => Math.max(max, weight), 1);
	interface Unit {
		ids: Array<string>;
		seconds: ShardSeconds;
		preparations: Array<string>;
	}
	const toUnit = (members: ReadonlyArray<ShardItem>): Unit => ({
		ids: members.map((member) => member.id).sort(),
		seconds: members.reduce((sum, member) => add(sum, member.seconds), none),
		preparations: [...new Set(members.flatMap((member) => member.preparations))].sort(),
	});
	const fits = (candidate: Unit) =>
		candidate.preparations.length > 0 && size(candidate.seconds, largestWeight) <= 1;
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
		seconds: none,
		preparations: new Set<string>(),
		items: [] as Array<string>,
	}));
	const standalone = (unit: Unit) => size(add(unit.seconds, cost(unit.preparations)), 1);
	units.sort(
		(left, right) =>
			standalone(right) - standalone(left) ||
			(left.ids[0]! < right.ids[0]! ? -1 : left.ids[0]! > right.ids[0]! ? 1 : 0),
	);
	for (const unit of units) {
		let best = 0;
		let bestFinish = none;
		let bestSize = Number.POSITIVE_INFINITY;
		for (const [index, shard] of shards.entries()) {
			const finish = add(
				add(shard.seconds, unit.seconds),
				cost(unit.preparations.filter((name) => !shard.preparations.has(name))),
			);
			const finishSize = size(finish, shares[index]!);
			if (finishSize < bestSize) {
				best = index;
				bestFinish = finish;
				bestSize = finishSize;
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
	files: Map<string, ShardSeconds>;
	/** Recorded wall seconds per stage without test files, such as the leak audit. */
	stages: Map<string, ShardSeconds>;
	/** Recorded wall seconds per native runtime preparation, built before any test runs. */
	preparations: Map<string, ShardSeconds>;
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
		platforms?: Record<
			string,
			{ files?: unknown; stages?: unknown; preparations?: unknown }
		>;
	};
	if (document.schema !== 5 || document.platforms === undefined) {
		throw new Error("tests/test-suite-durations.json must use schema 5");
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
