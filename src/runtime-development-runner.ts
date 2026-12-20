import { statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { copyPrivately } from "./artifact-store.ts";
import { ccExtraFlags, normalizeNativeFeatures } from "./build-flags.ts";
import type { NativeBuildContext } from "./native-build-context.ts";
import { runNativeCommand } from "./native-command.ts";
import {
	prebuiltDevelopmentRunnerKey,
	readDevelopmentRunnerSourceDigests,
} from "./prebuilt-runtime.ts";
import { ensureNativeArtifacts } from "./runtime-build.ts";
import { toolArguments } from "./toolchain.ts";

export function sharedDevelopmentRunnerFeatures(
	features: NativeBuildContext["features"],
): NativeBuildContext["features"] {
	return normalizeNativeFeatures({
		...features,
		evalEnabled: false,
		developmentApiEnabled: true,
		usesHost: true,
		usesUrlParser: true,
		temporalEnabled: true,
		intlEnabled: true,
		intlFeatures: [],
	});
}

// Wire images refer to installers by name, so the linker needs explicit references.
const runnerInstallers = [
	"intrinsic_bigint",
	"intrinsic_map",
	"intrinsic_set",
	"intrinsic_weak_ref",
	"intrinsic_finalization_registry",
	"intrinsic_disposable_stack",
	"intrinsic_math",
	"intrinsic_json",
	"intrinsic_atomics",
	"intrinsic_proxy",
	"intrinsic_date",
	"temporal",
	"intl",
	"intl_collator",
	"intl_plural_rules",
	"intl_number_format",
	"intl_date_time_format",
	"intl_list_format",
	"intl_display_names",
	"intl_relative_time_format",
	"intl_segmenter",
	"intl_duration_format",
];
const anchorSource = `#include "language_components.h"\n\nconst MalHostInstaller mal_wire_language_components[] = {${runnerInstallers.map((name) => `mal_host_install_${name}`).join(", ")}};\n`;

export function seedDevelopmentRunnerKey(
	context: Pick<
		NativeBuildContext,
		"runtimeDirectory" | "cacheDirectory" | "features" | "environment"
	>,
	target: string,
): string {
	return prebuiltDevelopmentRunnerKey({
		target,
		features: sharedDevelopmentRunnerFeatures(context.features),
		environment: context.environment,
		sources: readDevelopmentRunnerSourceDigests(
			context.runtimeDirectory,
			context.cacheDirectory,
		),
		anchorSource,
	});
}

/** Link the wire reader with its host installers from source. */
export function linkSeedDevelopmentRunner(
	inputs: NativeBuildContext,
	file: string,
): void {
	const context = {
		...inputs,
		features: sharedDevelopmentRunnerFeatures(inputs.features),
	};
	const artifacts = ensureNativeArtifacts(context);
	const { runtimeDirectory, toolchain } = context;
	const platform = toolchain.platform ?? process.platform;
	const cc = toolchain.tools.cc;
	const sourceRoot = path.join(runtimeDirectory, "src");
	const anchor = path.join(path.dirname(file), "runner-installers.c");
	writeFileSync(anchor, anchorSource);
	const linkArgs = artifacts.linkArgs.map((argument, index) => {
		if (!path.isAbsolute(argument)) return argument;
		// Zig dispatches by extension, and the linker must own its inputs until it exits.
		const archive = path.join(path.dirname(file), `runner-input-${index}.a`);
		copyPrivately(argument, archive, statSync(argument).size);
		return archive;
	});
	runNativeCommand(
		context,
		cc.path,
		toolArguments(cc, [
			"-std=c2x",
			...ccExtraFlags(context.plan, context.environment, platform),
			...context.features.cDefines,
			"-DMAL_FFI_SHIMS=1",
			...["", "host", "runtime"].flatMap((subdir) => [
				"-I",
				path.join(sourceRoot, subdir),
			]),
			"-I",
			path.join(runtimeDirectory, "rust/include"),
			path.join(runtimeDirectory, "dev_main.c"),
			path.join(sourceRoot, "ffi/mal_ffi_shim_loader.c"),
			anchor,
			`-Wl,-u,${platform === "darwin" ? "_" : ""}mal_wire_language_components`,
			...linkArgs,
			...(platform === "linux" ? ["-ldl"] : []),
			"-o",
			file,
		]),
		{ verbose: false },
	);
}
