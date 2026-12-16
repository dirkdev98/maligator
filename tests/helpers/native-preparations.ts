import * as path from "node:path";

const optionalPreparations = [
	"realms-disabled",
	"locked-realms",
	"locked-perf-stats",
	"product-eval-defaults",
	"ffi-resource-arrays",
	"development-runner",
] as const;

type OptionalNativePreparation = (typeof optionalPreparations)[number];
type NativePreparation = "default-eval" | "perf-stats" | OptionalNativePreparation;

const argumentPerfConsumers = [
	"arguments-alias",
	"arguments-element-reads",
	"arguments-forwarding",
	"arguments-slice-copy",
];

const consumers: Readonly<Record<OptionalNativePreparation, ReadonlySet<string>>> = {
	"realms-disabled": new Set([
		"bigint-arbitrary",
		"bounded-inline",
		"eval-local-references",
		"eval-ordered-records",
		"node-stream-construct-options",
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

function relativeTestFile(root: string, file: string): string {
	return path.relative(root, path.resolve(root, file)).split(path.sep).join("/");
}

function nativeTestName(file: string): string | undefined {
	return file.match(/^tests\/native\/(.+)\.test\.ts$/)?.[1];
}

/** Preparations with a recorded shard cost for one selected native test file. */
export function nativeShardPreparations(root: string, file: string): Array<string> {
	return selectedNativePreparations(root, [file]).filter(
		(preparation) => preparation !== "default-eval",
	);
}

export function selectedNativePreparations(
	root: string,
	files: ReadonlyArray<string>,
): Array<NativePreparation> {
	const names = files
		.map((file) => nativeTestName(relativeTestFile(root, file)))
		.filter((name) => name !== undefined);
	return [
		"default-eval",
		// Stats can be enabled by any default-profile build, including through helpers.
		"perf-stats",
		...optionalPreparations.filter((preparation) =>
			names.some((name) => consumers[preparation].has(name)),
		),
	];
}
