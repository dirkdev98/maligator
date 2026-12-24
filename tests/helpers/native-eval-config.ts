import { resolveBuildConfig } from "../../src/build-config.ts";
import type { ResolvedBuildConfig } from "../../src/build-config.ts";

/**
 * The native harness's eval profile, with the realm and primordial settings that
 * affect how the compiler links. Register optional profiles in native preparation
 * so the archives are ready before fixture hooks.
 */
export function preparedNativeEvalConfig({
	realms = true,
	primordials = "mutable",
}: {
	realms?: boolean;
	primordials?: "mutable" | "locked";
} = {}): ResolvedBuildConfig {
	return resolveBuildConfig({
		engine: {
			primordials,
			eval: true,
			regexp: true,
			realms,
			temporal: true,
			intl: { enabled: true, features: [], languages: "all" },
		},
	});
}

/** The ordinary product runtime's native profile with eval enabled. */
export function defaultProductEvalConfig(): ResolvedBuildConfig {
	return resolveBuildConfig({ engine: { eval: true } });
}

export function owningArgumentForwardingEvalConfig(
	primordials: "mutable" | "locked",
): ResolvedBuildConfig {
	return resolveBuildConfig({
		engine: { primordials, eval: true, realms: false, intl: { enabled: false } },
	});
}
