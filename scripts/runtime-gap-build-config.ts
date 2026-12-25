import { resolveBuildConfig } from "../src/build-config.ts";
import type { RuntimeGapFeature } from "./runtime-gap-catalog.ts";

function engineSettings(features: ReadonlyArray<RuntimeGapFeature>) {
	return { eval: false, realms: false, regexp: features.includes("regexp") };
}

export function runtimeGapBuildConfig(
	features: ReadonlyArray<RuntimeGapFeature> = [],
	resolveConfig: typeof resolveBuildConfig = resolveBuildConfig,
) {
	return resolveConfig({
		engine: { ...engineSettings(features), intl: { languages: "all" } },
	});
}

/** The same engine settings in the form every published release accepts. */
export function previousReleaseConfig(features: ReadonlyArray<RuntimeGapFeature> = []) {
	return { engine: { ...engineSettings(features), intl: { enabled: true } } };
}
