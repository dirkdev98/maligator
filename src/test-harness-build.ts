import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { macosSdk, sdkLinkArguments } from "./apple-sdk.ts";
import { locatePack } from "./application-build.ts";
import { projectAliases } from "./build-config-values.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { compilerStoreDirectory } from "./cache-root.ts";
import { parseCliArgs } from "./cli.ts";
import { formatDiagnostic, isCompileError } from "./compiler/diagnostics.ts";
import { build } from "./driver/build.ts";
import { PACK_TARGETS } from "./driver/pack.ts";
import { FFI_NATIVE_LINK_REQUIRED } from "./ffi/module-contract.ts";
import { prepareNativeFfi } from "./ffi/native.ts";
import { developmentInstallation } from "./installation-node.ts";
import { executionTarget, resolveExecution } from "./platform/execution.ts";
import { compilePackEntry } from "./runtime-pack/prepare.ts";
import { prepareRunner, runnerForImage } from "./runtime-pack/runner.ts";
import { NATIVE_FIXTURE_PACKS } from "./test-harness-defaults.ts";
import type { FixtureBuildResponse } from "./test-harness-measurement.ts";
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
	production?: boolean;
	linkMap?: string;
	stripped?: boolean;
	measure?: boolean;
}

function report(line: string): void {
	process.stderr.write(`${line}\n`);
}

async function buildFixture(
	request: FixtureBuild,
	scratch: string,
): Promise<FixtureBuildResponse> {
	const {
		fixture,
		config,
		product,
		output,
		mainFile,
		scriptGoal,
		preciseRoots,
		profileEnabled,
		production,
		linkMap,
		stripped,
		measure,
	} = request;
	if (product === "portable" && Object.keys(config.ffi).length !== 0)
		throw new Error(FFI_NATIVE_LINK_REQUIRED);
	const host = nativeRustTarget(process.platform, process.arch);
	const target = PACK_TARGETS.find((supported) => supported === host);
	if (target === undefined)
		throw new Error(
			`native fixtures need one of ${PACK_TARGETS.join(", ")} as their host, not ${process.platform} ${process.arch}`,
		);
	const projectRoot = process.cwd();
	const installation = developmentInstallation(import.meta.dirname);
	const definitions = {
		projectRoot,
		environment: process.env,
		runtimePack: installation.runtimePack,
		report,
	};
	const prepared = process.env[NATIVE_FIXTURE_PACKS];
	const pack = await locatePack(definitions, target, config.engine, {
		prepareFixtureVariant: true,
		profileEnabled,
		preparedFixturePacks:
			prepared === undefined ? undefined : (JSON.parse(prepared) as Array<string>),
	});
	function compileEntry(source: string, fixtureSource?: string): Uint8Array {
		const object = path.join(scratch, "main.o");
		compilePackEntry(
			pack,
			source,
			object,
			fixtureSource === undefined ? [] : [`-DMAL_POC_FIXTURE_SOURCE="${fixtureSource}"`],
		);
		return readFileSync(object);
	}
	const source = mainFile === undefined ? undefined : path.resolve(projectRoot, mainFile);
	const fixtureEntry =
		product === "native" && source !== undefined
			? {
					object: compileEntry(source),
					linkArgs:
						process.platform === "darwin"
							? sdkLinkArguments(macosSdk(process.env).path, path.join(scratch, "sdk"))
							: [],
				}
			: undefined;
	const ffi = await prepareNativeFfi(config, definitions, pack);
	const testCommand = parseCliArgs(["test"]);
	if (testCommand.kind !== "test") throw new Error("expected fixture test defaults");
	const entry = path.resolve(projectRoot, fixture);
	const optimization = production ? "full" : "development";
	const { mode, trace } = await build({
		execution: resolveExecution(testCommand, config, {
			compiled: product === "native",
			optimization,
			target: executionTarget(target),
		}),
		...(ffi === undefined ? {} : { ffi }),
		entry,
		...(scriptGoal === undefined ? {} : { scriptGoals: { [entry]: scriptGoal } }),
		conditions: config.modules.conditions,
		aliases: projectAliases(config, projectRoot),
		output,
		...(product === "native"
			? { pack, target, fixtureEntry }
			: config.engine.eval === true
				? { pack }
				: {}),
		product,
		...(preciseRoots ? { preciseRoots: true } : {}),
		...(linkMap === undefined ? {} : { linkMap }),
		...(stripped ? { stripped } : {}),
		primordials: config.engine.primordials,
		realms: config.engine.realms,
		engine: config.engine,
		store: compilerStoreDirectory(),
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		persistence: production ? "off" : "full",
	});
	let runner: string | undefined;
	if (product === "portable") {
		const runnerEntry =
			source === undefined
				? undefined
				: compileEntry(
						path.resolve(import.meta.dirname, "../runtime/pack/fixture_entry.c"),
						source,
					);
		runner = runnerForImage(prepareRunner(pack, runnerEntry), readFileSync(output));
	}
	let measurement: FixtureBuildResponse["measurement"];
	if (measure) {
		const { user, system } = process.cpuUsage();
		measurement = {
			product,
			target,
			mode,
			optimization,
			cpuMs: (user + system) / 1000,
			peakRssBytes: process.resourceUsage().maxRSS * 1024,
			stages: trace.stages,
		};
	}
	return { runner, pack, measurement };
}

// The synchronous test harness keeps driver and linker callbacks in a child process.
const scratch = mkdtempSync(
	path.join(process.env.MAL_TEST_ARTIFACT_DIRECTORY ?? tmpdir(), "mal-fixture-entry-"),
);
try {
	const request = JSON.parse(readFileSync(0, "utf8")) as
		| FixtureBuild
		| Array<FixtureBuild>;
	if (Array.isArray(request)) {
		const products: Array<FixtureBuildResponse> = [];
		for (const fixture of request) {
			try {
				products.push(await buildFixture(fixture, scratch));
			} catch (error) {
				report(`building ${fixture.product} fixture ${fixture.fixture}`);
				throw error;
			}
		}
		process.stdout.write(`${JSON.stringify(products)}\n`);
	} else {
		process.stdout.write(`${JSON.stringify(await buildFixture(request, scratch))}\n`);
	}
} catch (error) {
	if (isCompileError(error)) {
		for (const diagnostic of error.diagnostics) report(formatDiagnostic(diagnostic));
	} else {
		report(error instanceof Error ? error.message : String(error));
	}
	process.exitCode = 1;
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
