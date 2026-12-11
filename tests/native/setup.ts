import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { TestProject } from "vitest/node";
import { buildDerivationFromConfig, resolveBuildConfig } from "../../src/build-config.ts";
import type { ResolvedBuildConfig } from "../../src/build-config.ts";
import { perfStatsEnabled } from "../../src/build-flags.ts";
import { CommandProgress } from "../../src/command-progress.ts";
import { stripCompactTypes } from "../../src/compiler/frontend/compact-type-strip.ts";
import {
	compileEntrypointForNativeOverlay,
	compileEntrypointToBuffer,
} from "../../src/compiler/pipeline/compile-program.ts";
import { embeddedCompilerOptions } from "../../src/compiler/pipeline/embedded-compiler-options.ts";
import { resolveNativeBuildContext } from "../../src/native-build-context.ts";
import { ensureNativeArtifacts } from "../../src/runtime-build.ts";
import ffiResourceArrayBuild from "../fixtures/ffi-resource-arrays/maligator.build.ts";
import { ffiResourceArrayCompilerEnvironment } from "../helpers/ffi-resource-array-compiler.ts";
import {
	defaultProductEvalConfig,
	preparedNativeEvalConfig,
} from "../helpers/native-eval-config.ts";
import { selectedNativePreparations } from "../helpers/native-preparations.ts";

const compilerSourceDirectory = path.resolve("src");
const compilerEntrypoint = path.resolve("src/compiler/pipeline/eval-compiler-entry.mts");
const compilerBake = {
	kind: "source" as const,
	sourceDirectory: compilerSourceDirectory,
	entrypoint: compilerEntrypoint,
	bake: () =>
		compileEntrypointToBuffer(compilerEntrypoint, {
			...embeddedCompilerOptions(compilerSourceDirectory),
			stripTypes: stripCompactTypes,
		}),
	bakeProgram: () =>
		compileEntrypointForNativeOverlay(compilerEntrypoint, {
			...embeddedCompilerOptions(compilerSourceDirectory),
			stripTypes: stripCompactTypes,
		}),
};

type Preparation =
	| {
			environment: NodeJS.ProcessEnv;
			label: string;
			config: ResolvedBuildConfig;
			production?: boolean;
	  }
	| { environment: NodeJS.ProcessEnv; label: string; cliRun: true };

/**
 * The shared `maligator run` runner depends on the project's configuration, not its
 * program, so running a one-line project through the CLI reproduces the exact runtime,
 * Rust and binary identities that CLI tests on the shared cache would otherwise build
 * inside their own deadlines.
 */
function prepareSharedDevelopmentRunner(environment: NodeJS.ProcessEnv): void {
	const directory = mkdtempSync(path.join(tmpdir(), "mal-prepare-runner-"));
	try {
		writeFileSync(path.join(directory, "entry.mjs"), 'console.log("ready");\n');
		writeFileSync(path.join(directory, "maligator.build.mjs"), "export default {};\n");
		const result = spawnSync(
			process.execPath,
			[
				path.resolve("src/index.ts"),
				"run",
				"entry.mjs",
				"--config",
				"maligator.build.mjs",
			],
			{ cwd: directory, env: environment, encoding: "utf-8" },
		);
		if (result.status !== 0 || result.stdout.trim() !== "ready") {
			throw new Error(
				`maligator run preparation exited with ${result.status ?? result.signal}:\n${result.stderr}`,
			);
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export function setup(project: TestProject): void {
	if (process.env.MAL_NATIVE_PREWARM === "0") return;
	const preparationJobs = process.env.MAL_PREPARATION_BUILD_JOBS;
	// Preparation runs before any test process starts and already has the whole budget,
	// so it takes no slots from the pool those processes share.
	const {
		MAL_SHARED_BUILD_JOBS: _sharedJobs,
		MAL_SHARED_BUILD_SLOTS: _sharedSlots,
		...inherited
	} = process.env;
	const environment =
		preparationJobs === undefined
			? inherited
			: {
					...inherited,
					MAL_BUILD_JOBS: preparationJobs,
					CARGO_BUILD_JOBS: preparationJobs,
				};
	const internal = (
		variantEnvironment: NodeJS.ProcessEnv,
		profile: {
			realms?: boolean;
			primordials?: "mutable" | "locked";
		},
	): Preparation => ({
		environment: variantEnvironment,
		label: `eval runtime (realms ${profile.realms === false ? "off" : "on"}, primordials ${profile.primordials ?? "mutable"}, stats ${perfStatsEnabled(variantEnvironment) ? "on" : "off"})`,
		config: preparedNativeEvalConfig(profile),
	});
	const statsEnvironment = { ...environment, MAL_PERF_STATS: "1" };
	// Vitest records selected paths before global setup; collected files are still empty.
	const required = selectedNativePreparations(
		process.cwd(),
		project.vitest.state.getPaths(),
	);
	const inheritedStats = perfStatsEnabled(environment);
	const variants = required.flatMap((preparation): Array<Preparation> => {
		switch (preparation) {
			case "default-eval":
				return [internal(environment, {})];
			case "realms-disabled":
				return [internal(environment, { realms: false })];
			case "locked-realms":
				return [internal(environment, { primordials: "locked" })];
			case "perf-stats":
				return inheritedStats ? [] : [internal(statsEnvironment, {})];
			case "locked-perf-stats":
				return inheritedStats && required.includes("locked-realms")
					? []
					: [internal(statsEnvironment, { primordials: "locked" })];
			case "product-eval-defaults":
				return [
					{
						environment,
						label: "eval runtime (product defaults)",
						config: defaultProductEvalConfig(),
					},
				];
			case "ffi-resource-arrays":
				return [
					{
						environment: ffiResourceArrayCompilerEnvironment(environment),
						label: "FFI resource-array runtime",
						config: resolveBuildConfig(ffiResourceArrayBuild),
						production: true,
					},
				];
			case "development-runner":
				return [
					{ environment, label: "maligator run development runtime", cliRun: true },
				];
		}
	});
	const progress = new CommandProgress("native-prepare", { cacheLease: false });
	for (const [index, variant] of variants.entries()) {
		progress.stage(index + 1, variants.length, variant.label);
		try {
			if ("cliRun" in variant) {
				prepareSharedDevelopmentRunner(variant.environment);
			} else {
				ensureNativeArtifacts(
					resolveNativeBuildContext({
						features: buildDerivationFromConfig(variant.config).features,
						production: variant.production,
						compilerBake,
						environment: variant.environment,
					}),
				);
			}
			progress.stagePassed(index + 1, variants.length, variant.label);
		} catch (error) {
			progress.stageFailed(index + 1, variants.length, variant.label);
			throw error;
		}
	}
	progress.complete();
}
