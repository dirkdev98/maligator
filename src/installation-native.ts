import { existsSync } from "node:fs";
import * as path from "node:path";
import { LICENSE_FILES } from "./build-artifact.ts";
import { setCacheMaintenanceCommand } from "./cache-management.ts";
import type { CliInstallation } from "./cli-commands.ts";
import { packagedRuntimeDirectory } from "./prebuilt-runtime.ts";

const PACK_MANIFEST = "pack.json";
/** Where the platform package ships the realms pack with the runtime compiler component. */
const EVAL_PACK_DIRECTORY = "eval";

/**
 * The compiled CLI runs from its platform package, whose runtime directory ships the
 * runtime pack for its own target, and for eval-enabled builds the pack that carries
 * the runtime compiler. It reads no checkout and needs no Rust toolchain.
 */
export function cliInstallation(): CliInstallation {
	setCacheMaintenanceCommand([process.execPath]);
	return {
		licensePaths(environment) {
			const runtime = packagedRuntimeDirectory(environment, PACK_MANIFEST);
			if (runtime === undefined)
				throw new Error("the installation ships no license files beside its executable");
			return LICENSE_FILES.map((file) => path.join(path.dirname(runtime), file));
		},
		runtimePack(
			_target,
			_onPrepare,
			_sanitizer,
			environment,
			_primordials,
			_realmsEnabled,
			_profileEnabled,
			runtimeCompiler,
		) {
			const runtime = packagedRuntimeDirectory(environment, PACK_MANIFEST);
			const directory =
				runtime && (runtimeCompiler ? path.join(runtime, EVAL_PACK_DIRECTORY) : runtime);
			const manifest = directory && path.join(directory, PACK_MANIFEST);
			return manifest !== undefined && existsSync(manifest)
				? Promise.resolve(manifest)
				: Promise.reject(
						new Error(
							`the installation ships none ${directory === undefined ? "beside its executable" : `in ${directory}`}; set MALIGATOR_RUNTIME_PACK to a prepared one`,
						),
					);
		},
	};
}
