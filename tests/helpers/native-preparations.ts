import { readFileSync } from "node:fs";
import * as path from "node:path";

const optionalPreparations = [
	"realms-disabled",
	"locked-realms",
	"perf-stats",
	"locked-perf-stats",
	"product-eval-defaults",
	"ffi-resource-arrays",
	"development-runner",
] as const;

type OptionalNativePreparation = (typeof optionalPreparations)[number];
type NativePreparation = "default-eval" | OptionalNativePreparation;

const argumentPerfConsumers = [
	"arguments-alias",
	"arguments-element-reads",
	"arguments-forwarding",
	"arguments-slice-copy",
];

const consumers: Readonly<
	Record<Exclude<OptionalNativePreparation, "perf-stats">, ReadonlySet<string>>
> = {
	"realms-disabled": new Set([
		"bigint-arbitrary",
		"bounded-inline",
		"eval-local-references",
		"eval-ordered-records",
		"owning-argument-forwarding",
		"primitive-numeric",
		"primordial-binding-guards",
		"realms-disabled",
		"shadow-realm",
	]),
	"locked-realms": new Set([
		"authority-region-decisions",
		"core-pipeline-parity",
		"primordials-locked",
		"static-values-baseline",
	]),
	"locked-perf-stats": new Set([
		...argumentPerfConsumers,
		"exact-callback-lifetime",
		"forwarded-from-mapper",
		"forwarded-sort-callback",
		"functional-replacer-callback",
		"owned-realm-callback",
	]),
	"product-eval-defaults": new Set([
		"development-fragments",
		"eval-binding-delete",
		"eval-import-bindings",
		"eval-live-bindings",
		"eval-persistent-records",
		"eval-private-bootstrap",
		"express-valibot-build",
		"global-dynamic-code",
		"owning-argument-forwarding",
		"regexp-normalize-retention",
		"string-split-escape",
	]),
	"ffi-resource-arrays": new Set(["ffi-resource-arrays"]),
	// CLI subprocesses on the shared cache. cold-external-project starts cold on purpose.
	"development-runner": new Set([
		"cli-async-local-storage",
		"cli-driver",
		"cli-drizzle-node-sqlite",
		"cli-error-stack",
		"development-module-images",
		"development-runner",
		"eval-private-bootstrap",
		"ffi-bindings",
		"http-watch-proxy",
	]),
};

const instrumentedEvalConsumers = new Set([
	"exact-callback-lifetime",
	"forwarded-from-mapper",
	"forwarded-group-by",
	"forwarded-iterator-terminal",
	"forwarded-json-callback",
	"forwarded-sort-callback",
	"functional-replacer-callback",
	"owned-realm-callback",
	"retained-iterator-callback",
]);

const shardGroups = new Map([
	["ffi-resource-arrays", "ffi-resource-arrays"],
	["realms-disabled", "realms-disabled"],
	...argumentPerfConsumers.map((file) => [file, "locked-perf-stats"] as const),
	["exact-collection-capture", "locked-perf-stats"],
	["eval-private-bootstrap", "product-eval-defaults"],
	["express-valibot-build", "product-eval-defaults"],
	["owning-argument-forwarding", "owning-argument-forwarding"],
]);

const perfManifests = new Map<string, ReadonlySet<string>>();

function perfTests(root: string): ReadonlySet<string> {
	let tests = perfManifests.get(root);
	if (tests === undefined) {
		tests = new Set(
			readFileSync(path.join(root, "tests/test-suite-native-perf.txt"), "utf8")
				.split("\n")
				.map((line) => line.trim())
				.filter((line) => line.length > 0 && !line.startsWith("#")),
		);
		perfManifests.set(root, tests);
	}
	return tests;
}

function relativeTestFile(root: string, file: string): string {
	return path.relative(root, path.resolve(root, file)).split(path.sep).join("/");
}

function nativeTestName(file: string): string | undefined {
	return file.match(/^tests\/native\/(.+)\.test\.ts$/)?.[1];
}

/**
 * Keep established affinity groups stable when a fixture gains a preparation.
 * Moving files discards the locality of their per-shard fixture cache.
 */
export function nativeShardPreparations(root: string, file: string): Array<string> {
	const relative = relativeTestFile(root, file);
	const name = nativeTestName(relative);
	const group = name === undefined ? undefined : shardGroups.get(name);
	return [
		...(perfTests(root).has(relative) ? ["perf-stats"] : []),
		...(group === undefined ? [] : [group]),
	];
}

export function selectedNativePreparations(
	root: string,
	files: ReadonlyArray<string>,
): Array<NativePreparation> {
	const relative = files.map((file) => relativeTestFile(root, file));
	const names = relative.map(nativeTestName).filter((name) => name !== undefined);
	return [
		"default-eval",
		...optionalPreparations.filter((preparation) =>
			preparation === "perf-stats"
				? relative.some((file) => perfTests(root).has(file)) ||
					names.some((name) => instrumentedEvalConsumers.has(name))
				: names.some((name) => consumers[preparation].has(name)),
		),
	];
}
