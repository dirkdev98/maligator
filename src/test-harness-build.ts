import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { compilePackEntry } from "../bench/poc/pack/prepare.ts";
import { prepareRunner, runnerForImage } from "../bench/poc/runner/prepare.ts";
import { locatePack, rejectUnsupportedConfiguration } from "./application-build.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { compilerStoreDirectory } from "./cache-root.ts";
import { developmentInstallation } from "./cli-commands.ts";
import { parseCliArgs } from "./cli.ts";
import { CompilerUnavailableError } from "./compiler-unavailable.ts";
import { formatDiagnostic, isCompileError } from "./compiler/diagnostics.ts";
import { stripDefinitionTypes } from "./definition-module.ts";
import { build } from "./driver/build.ts";
import { PACK_TARGETS } from "./driver/pack.ts";
import { FFI_NATIVE_LINK_REQUIRED } from "./ffi/module-contract.ts";
import { prepareNativeFfi } from "./ffi/native.ts";
import { executionTarget, resolveExecution } from "./platform/execution.ts";
import { nativeRustTarget } from "./toolchain.ts";

interface FixtureBuild {
	fixture: string;
	config: ResolvedBuildConfig;
	product: "native" | "portable";
	output: string;
	mainFile?: string;
	scriptGoal?: "sloppy" | "strict";
	preciseRoots?: boolean;
	profileEnabled?: boolean;
}

function report(line: string): void {
	process.stderr.write(`${line}\n`);
}

// The native tests expose a synchronous harness. Isolate the asynchronous driver so
// the parent never has to synchronize with its own compiler or linker callbacks.
try {
	const {
		fixture,
		config,
		product,
		output,
		mainFile,
		scriptGoal,
		preciseRoots,
		profileEnabled,
	} = JSON.parse(readFileSync(0, "utf8")) as FixtureBuild;
	rejectUnsupportedConfiguration(config);
	if (product === "portable" && Object.keys(config.ffi).length !== 0)
		throw new Error(FFI_NATIVE_LINK_REQUIRED);
	const host = nativeRustTarget(process.platform, process.arch);
	const target = PACK_TARGETS.find((supported) => supported === host);
	if (target === undefined)
		throw new CompilerUnavailableError(
			`native fixtures on ${process.platform} ${process.arch}`,
		);
	const projectRoot = process.cwd();
	const installation = developmentInstallation(import.meta.dirname);
	const pack = await locatePack(
		{
			projectRoot,
			environment: process.env,
			runtimePack: installation.runtimePack,
			report,
		},
		target,
		config.engine,
		{ prepareFixtureVariant: true, profileEnabled },
	);
	function compileEntry(source: string, fixtureSource?: string): Uint8Array {
		const scratch = mkdtempSync(
			path.join(
				process.env.MAL_TEST_ARTIFACT_DIRECTORY ?? tmpdir(),
				"mal-fixture-entry-",
			),
		);
		try {
			const object = path.join(scratch, "main.o");
			compilePackEntry(
				pack,
				source,
				object,
				fixtureSource === undefined
					? []
					: [`-DMAL_POC_FIXTURE_SOURCE="${fixtureSource}"`],
			);
			return readFileSync(object);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	}
	const source = mainFile === undefined ? undefined : path.resolve(projectRoot, mainFile);
	const entryObject =
		product === "native" && source !== undefined ? compileEntry(source) : undefined;
	const ffi = await prepareNativeFfi(
		config,
		projectRoot,
		installation.runtimeDirectory,
		pack,
		stripDefinitionTypes,
		process.env,
	);
	const testCommand = parseCliArgs(["test"]);
	if (testCommand.kind !== "test") throw new Error("expected fixture test defaults");
	testCommand.profile = profileEnabled === true;
	const entry = path.resolve(projectRoot, fixture);
	await build({
		execution: resolveExecution(testCommand, config, {
			compiled: product === "native",
			optimization: "development",
			target: executionTarget(target),
		}),
		...(ffi === undefined ? {} : { ffi }),
		entry,
		...(scriptGoal === undefined ? {} : { scriptGoals: { [entry]: scriptGoal } }),
		conditions: config.modules.conditions,
		output,
		...(product === "native" ? { pack, target, entryObject } : {}),
		product,
		...(preciseRoots ? { preciseRoots: true } : {}),
		primordials: config.engine.primordials,
		realms: config.engine.realms,
		engine: config.engine,
		store: compilerStoreDirectory(),
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		persistence: "full",
	});
	if (product === "portable") {
		const fixtureEntry =
			source === undefined
				? undefined
				: compileEntry(
						path.resolve(import.meta.dirname, "../bench/poc/runner/fixture_entry.c"),
						source,
					);
		const runner = runnerForImage(
			prepareRunner(pack, fixtureEntry),
			readFileSync(output),
		);
		process.stdout.write(`${runner}\n`);
	}
} catch (error) {
	if (isCompileError(error)) {
		for (const diagnostic of error.diagnostics) report(formatDiagnostic(diagnostic));
	} else {
		report(error instanceof Error ? error.message : String(error));
	}
	process.exitCode = 1;
}
