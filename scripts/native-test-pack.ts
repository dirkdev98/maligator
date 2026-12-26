import { parseArgs } from "node:util";
import { sanitizerMode, sanitizerTestEnvironment } from "../src/build-flags.ts";
import { CommandProgress } from "../src/command-progress.ts";
import { isLinuxPackTarget, supportsPackSanitizer } from "../src/driver/pack.ts";
import { NATIVE_FIXTURE_PACKS } from "../src/test-harness-defaults.ts";
import { nativeRustTarget } from "../src/toolchain.ts";
import { nativeTestWorkload } from "../src/worker-budget.ts";
import { isMainModule } from "./main-module.ts";
import type { NativeTestPackVariant } from "./native-test-pack-selection.ts";
import { cleanTestEnvironment } from "./test-environment.ts";
import { DRIVER_PACK, WPT_PACK } from "./test-stage-packs.ts";
import { parseShard } from "./test-suite-shards.ts";
import type { ShardRequest } from "./test-suite-shards.ts";

function nativeTestPackTarget(
	environment: NodeJS.ProcessEnv,
	platform = process.platform,
	arch = process.arch,
) {
	if (environment.MAL_NATIVE_PREWARM === "0") return undefined;
	const target = nativeRustTarget(platform, arch);
	const sanitizer = sanitizerMode(environment);
	if (sanitizer === "tsan" || !supportsPackSanitizer(target, sanitizer)) return undefined;
	return target === "aarch64-apple-darwin" || isLinuxPackTarget(target)
		? target
		: undefined;
}

export function plannedNativeTestWorkload(
	environment: NodeJS.ProcessEnv,
	platform = process.platform,
) {
	const sanitizer = sanitizerMode(environment);
	if (sanitizer === "tsan") return "cold-native";
	if (environment[NATIVE_FIXTURE_PACKS] && environment.MALIGATOR_RUNTIME_PACK)
		return "prepared-native";
	return nativeTestWorkload(
		environment,
		sanitizer !== "none",
		nativeTestPackTarget(environment, platform) !== undefined,
	);
}

type PackSource = "cache" | "built" | "supplied";

export interface NativeTestPackPreparation {
	planned: boolean;
	packJson: string | undefined;
	packs: Array<string>;
	prepared: Array<{ pack: string; source: PackSource }>;
}

type PackSet = "all" | "base" | "variants";
type FixturePackLane = "native" | "sanitizer";

function isPlainPack(variant: NativeTestPackVariant): boolean {
	return (
		!variant.realmsEnabled &&
		!variant.runtimeCompiler &&
		!variant.profileEnabled &&
		!variant.perfStats
	);
}

export async function planNativeTestPackVariants(
	args: ReadonlyArray<string>,
	shard?: ShardRequest,
	packSet: PackSet = "all",
	lane: FixturePackLane = "native",
	select?: (files: ReadonlyArray<string>) => Promise<Array<NativeTestPackVariant>>,
): Promise<Array<NativeTestPackVariant>> {
	if (packSet === "base")
		return lane === "native" ? [DRIVER_PACK, WPT_PACK] : [DRIVER_PACK];
	const selectVariants =
		select ?? (await import("./native-test-pack-selection.ts")).nativeTestPackVariants;
	const selected = await selectVariants(args);
	const variants =
		packSet === "variants"
			? selected.filter(
					(variant) =>
						!isPlainPack(variant) ||
						(lane === "sanitizer" && variant.primordials === "mutable"),
				)
			: selected;
	if (shard === undefined) return variants;
	// Embedding the runtime compiler adds a self-build to preparation. Spread those
	// variants across the shards before distributing the rest of the packs.
	return variants
		.toSorted(
			(left, right) => Number(!!right.runtimeCompiler) - Number(!!left.runtimeCompiler),
		)
		.filter((_, index) => index % shard.count === shard.index - 1);
}

/** Prepare fixture packs before Vitest starts its file workers. */
async function prepareNativeTestPacks(
	environment: NodeJS.ProcessEnv,
	testArguments: ReadonlyArray<string>,
	shard?: ShardRequest,
	packSet: PackSet = "all",
	cacheIdentities = false,
): Promise<NativeTestPackPreparation> {
	const sanitizer = sanitizerMode(environment);
	const supplied =
		environment.MALIGATOR_RUNTIME_PACK ||
		(sanitizer === "none" ? environment.MALIGATOR_DRIVER_PACK : undefined);
	const target = nativeTestPackTarget(environment);
	if (
		target === undefined ||
		testArguments[0] === "list" ||
		testArguments.some((argument) =>
			["--help", "-h", "--version", "-v", "--clearCache", "--listTags"].includes(
				argument,
			),
		)
	) {
		const override = environment.MALIGATOR_RUNTIME_PACK;
		return {
			planned: false,
			packJson: override,
			packs: override ? [override] : [],
			prepared: override ? [{ pack: override, source: "supplied" }] : [],
		};
	}
	const variants = await planNativeTestPackVariants(
		testArguments,
		shard,
		packSet,
		sanitizer === "none" ? "native" : "sanitizer",
	);
	const { preparePack, prepareLinuxPack } =
		await import("../src/runtime-pack/prepare.ts");
	const cache =
		cacheIdentities && isLinuxPackTarget(target)
			? (await import("./ci-fixture-pack-cache.ts")).fixturePackCache(target, sanitizer)
			: undefined;
	const jobs = environment.MAL_PREPARATION_BUILD_JOBS;
	const { ACTIONS_RUNTIME_TOKEN: _cacheToken, ...buildEnvironment } = environment;
	const fullBudget = {
		...buildEnvironment,
		MAL_BUILD_JOBS: jobs,
		CARGO_BUILD_JOBS: jobs,
		MAL_SHARED_BUILD_JOBS: undefined,
		MAL_SHARED_BUILD_SLOTS: undefined,
	};
	const progress = new CommandProgress("native-prepare", { cacheLease: false });
	const label = `${target} runtime packs (${sanitizer})`;
	progress.stage(1, 1, label);
	let rebuilt = 0;
	let packJson = supplied;
	const packs = new Map<string, PackSource>();
	try {
		for (const selection of variants) {
			const { perfStats, ...variant } = selection;
			const base = isPlainPack(selection) && selection.primordials === "locked";
			if (base && supplied) {
				packs.set(supplied, "supplied");
				continue;
			}
			const options = {
				...variant,
				sanitizer,
				environment: perfStats ? { ...fullBudget, MAL_PERF_STATS: "1" } : fullBudget,
			};
			const restored = await cache?.restore(selection);
			const usedSince = Date.now();
			const prepared =
				target === "aarch64-apple-darwin"
					? preparePack(options)
					: prepareLinuxPack({ ...options, target });
			await cache?.save(selection, prepared.packJson, restored, usedSince);
			if (!prepared.hit) rebuilt++;
			if (base) packJson = prepared.packJson;
			if (packs.get(prepared.packJson) !== "built")
				packs.set(prepared.packJson, prepared.hit ? "cache" : "built");
		}
		progress.stagePassed(1, 1, label, rebuilt ? `${rebuilt} prepared` : "cache hit");
		progress.complete();
		return {
			planned: true,
			packJson,
			packs: [...packs.keys()],
			prepared: [...packs].map(([pack, source]) => ({ pack, source })),
		};
	} catch (error) {
		progress.stageFailed(1, 1, label);
		throw error;
	}
}

export async function nativeTestPackEnvironment(
	environment: NodeJS.ProcessEnv,
	args: ReadonlyArray<string>,
): Promise<NodeJS.ProcessEnv> {
	const supplied = environment[NATIVE_FIXTURE_PACKS];
	if (supplied !== undefined) {
		const packJson = environment.MALIGATOR_RUNTIME_PACK;
		if (!packJson)
			throw new Error("a prepared fixture inventory requires its base runtime pack");
		return { MALIGATOR_RUNTIME_PACK: packJson, [NATIVE_FIXTURE_PACKS]: supplied };
	}
	const { planned, packJson, packs } = await prepareNativeTestPacks(environment, args);
	return {
		MALIGATOR_RUNTIME_PACK: packJson,
		[NATIVE_FIXTURE_PACKS]: planned ? JSON.stringify(packs) : undefined,
	};
}

if (isMainModule(import.meta.url)) {
	const { values, positionals } = parseArgs({
		options: {
			lane: { type: "string" },
			list: { type: "boolean" },
			"cache-identities": { type: "boolean" },
			shard: { type: "string" },
			"pack-set": { type: "string", default: "all" },
		},
		allowPositionals: true,
	});
	if (values.lane !== "native" && values.lane !== "sanitizer") {
		throw new Error(
			"usage: node scripts/native-test-pack.ts --lane native|sanitizer [--list] [--pack-set all|base|variants] [--shard INDEX/COUNT] -- FILE...",
		);
	}
	const testArguments = ["run", ...positionals];
	const shard = values.shard === undefined ? undefined : parseShard(values.shard);
	const packSet = values["pack-set"];
	if (packSet !== "all" && packSet !== "base" && packSet !== "variants")
		throw new Error("--pack-set must be all, base or variants");
	if (packSet === "base" && shard !== undefined)
		throw new Error("the base pack cannot be sharded");
	if (values.list) {
		console.log(
			JSON.stringify(
				await planNativeTestPackVariants(testArguments, shard, packSet, values.lane),
			),
		);
	} else {
		const base = cleanTestEnvironment({
			MAL_PREPARATION_BUILD_JOBS: process.env.MAL_PREPARATION_BUILD_JOBS,
		});
		const environment =
			values.lane === "sanitizer"
				? sanitizerTestEnvironment(process.platform, base)
				: base;
		const { planned, packJson, packs, prepared } = await prepareNativeTestPacks(
			environment,
			testArguments,
			shard,
			packSet,
			values["cache-identities"],
		);
		if (!planned || (packSet !== "variants" && shard === undefined && !packJson))
			throw new Error("no native test pack available for this host");
		console.log(JSON.stringify({ packJson, packs, prepared }));
	}
}
