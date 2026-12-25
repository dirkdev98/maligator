import { resolveBuildConfig } from "../src/build-config.ts";
import type { RuntimeGapFeature } from "./runtime-gap-catalog.ts";

export function runtimeGapBuildConfig(
	features: ReadonlyArray<RuntimeGapFeature> = [],
	resolveConfig: typeof resolveBuildConfig = resolveBuildConfig,
) {
	return resolveConfig({
		engine: {
			eval: false,
			realms: false,
			regexp: features.includes("regexp"),
			intl: { languages: "all" },
		},
	});
}
