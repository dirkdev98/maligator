import { readFileSync } from "node:fs";
import * as path from "node:path";
import { prepareRunner } from "../bench/poc/runner/prepare.ts";
import { locatePack, rejectUnsupportedConfiguration } from "./application-build.ts";
import type { ResolvedBuildConfig } from "./build-config.ts";
import { compilerStoreDirectory } from "./cache-root.ts";
import { developmentInstallation } from "./cli-commands.ts";
import { CompilerUnavailableError } from "./compiler-unavailable.ts";
import { formatDiagnostic, isCompileError } from "./compiler/diagnostics.ts";
import { build } from "./driver/build.ts";
import { PACK_TARGETS } from "./driver/pack.ts";
import { nativeRustTarget } from "./toolchain.ts";

interface FixtureBuild {
	fixture: string;
	config: ResolvedBuildConfig;
	product: "native" | "portable";
	output: string;
}

function report(line: string): void {
	process.stderr.write(`${line}\n`);
}

// The native tests expose a synchronous harness. Isolate the asynchronous driver so
// the parent never has to synchronize with its own compiler or linker callbacks.
try {
	const { fixture, config, product, output } = JSON.parse(
		readFileSync(0, "utf8"),
	) as FixtureBuild;
	rejectUnsupportedConfiguration(config);
	const host = nativeRustTarget(process.platform, process.arch);
	const target = PACK_TARGETS.find((supported) => supported === host);
	if (target === undefined)
		throw new CompilerUnavailableError(
			`native fixtures on ${process.platform} ${process.arch}`,
		);
	const projectRoot = process.cwd();
	const pack = await locatePack(
		{
			projectRoot,
			environment: process.env,
			runtimePack: developmentInstallation(import.meta.dirname).runtimePack,
			report,
		},
		target,
	);
	await build({
		entry: path.resolve(projectRoot, fixture),
		conditions: config.modules.conditions,
		output,
		...(product === "native" ? { pack, target } : {}),
		product,
		store: compilerStoreDirectory(),
		schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
		persistence: "full",
	});
	if (product === "portable") process.stdout.write(`${prepareRunner(pack).runner}\n`);
} catch (error) {
	if (isCompileError(error)) {
		for (const diagnostic of error.diagnostics) report(formatDiagnostic(diagnostic));
	} else {
		report(error instanceof Error ? error.message : String(error));
	}
	process.exitCode = 1;
}
