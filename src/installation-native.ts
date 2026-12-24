import * as path from "node:path";
import { ApplicationBuildError } from "./application-build.ts";
import { LICENSE_FILES } from "./build-artifact.ts";
import { sanitizerMode } from "./build-flags.ts";
import type { SanitizerMode } from "./build-flags.ts";
import { setCacheMaintenanceCommand } from "./cache-management.ts";
import type { CliInstallation } from "./cli-commands.ts";
import type { PackTarget } from "./driver/pack.ts";
import { ensureRuntimePackage, hostRuntimeRemedy } from "./runtime-install.ts";
import { findRuntimePackage, packOf, runtimePackageName } from "./runtime-package.ts";
import { nativeRustTarget } from "./toolchain.ts";
import { MALIGATOR_VERSION } from "./version.ts";

function refuseRuntimeBuild(sanitizer: SanitizerMode, profileEnabled: boolean): void {
	if (sanitizer !== "none" || profileEnabled)
		throw new ApplicationBuildError(
			`${profileEnabled ? "profiled builds" : "sanitizers"} compile the runtime, so build with the CLI of a Maligator source checkout`,
		);
}

/**
 * A compiled CLI runs from an installation and links the runtime packages of its own
 * version: the host's, which is installed with it, and those the project adds for other
 * targets. It reads no checkout and needs no toolchain.
 */
export function cliInstallation(): CliInstallation {
	setCacheMaintenanceCommand([process.execPath]);
	const directory = path.resolve(process.execPath, "../..");
	const host = nativeRustTarget(process.platform, process.arch);
	const find = (target: PackTarget, projectRoot: string) =>
		findRuntimePackage(target, MALIGATOR_VERSION, [directory, projectRoot]);
	return {
		licensePaths: () => LICENSE_FILES.map((file) => path.join(directory, file)),
		provideRuntime(target, { projectRoot, environment, report }, profileEnabled) {
			// Before anything is added to the project for a build that can't succeed.
			refuseRuntimeBuild(sanitizerMode(environment), profileEnabled);
			if (target !== host)
				ensureRuntimePackage(
					{ target, version: MALIGATOR_VERSION, projectRoot, environment, report },
					() => find(target, projectRoot),
				);
		},
		runtimePack({
			target,
			projectRoot,
			environment,
			sanitizer,
			profileEnabled,
			primordials,
			realms,
			runtimeCompiler,
		}) {
			refuseRuntimeBuild(sanitizer, profileEnabled);
			const { found, other } = find(target, projectRoot);
			if (found === undefined) {
				const needed = `${runtimePackageName(target)}@${MALIGATOR_VERSION}`;
				const missing = `${needed} is not installed${other === undefined ? "" : `, only version ${other} is`}`;
				throw new ApplicationBuildError(
					target === host
						? `${missing}; ${hostRuntimeRemedy(projectRoot, environment)}`
						: `${missing}; 'maligator build --target ${target}' adds it to a project`,
				);
			}
			return packOf(found, { primordials, realms, runtimeCompiler });
		},
	};
}
