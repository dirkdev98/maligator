import * as path from "node:path";
import { LICENSE_FILES } from "./build-artifact.ts";
import type { CliInstallation } from "./cli-commands.ts";

/** The CLI on Node runs from its checkout. */
export function cliInstallation(): CliInstallation {
	return developmentInstallation(import.meta.dirname);
}

/**
 * A checkout prepares the pack from its own runtime sources with the driver's pack
 * preparation, which reuses the pack its recipe and inputs already produced from the
 * user cache, so only the first build after a runtime change compiles anything.
 */
export function developmentInstallation(
	moduleDirectory: string,
): CliInstallation & { readonly runtimeDirectory: string } {
	const sourceDirectory = path.resolve(moduleDirectory);
	return {
		runtimeDirectory: path.resolve(sourceDirectory, "../runtime"),
		repositoryRoot: path.resolve(sourceDirectory, ".."),
		licensePaths: () =>
			LICENSE_FILES.map((file) => path.resolve(sourceDirectory, "..", file)),
		async runtimePack(
			target,
			onPrepare,
			sanitizer,
			environment,
			primordials,
			realmsEnabled,
			profileEnabled,
			runtimeCompiler,
		) {
			const { prepareLinuxPack, preparePack } = await import("./runtime-pack/prepare.ts");
			let compiling = false;
			const options = {
				sanitizer,
				environment,
				primordials,
				realmsEnabled,
				profileEnabled,
				runtimeCompiler,
				onCommand() {
					if (compiling) return;
					compiling = true;
					onPrepare();
				},
			};
			return (
				target === "aarch64-apple-darwin"
					? preparePack(options)
					: prepareLinuxPack({ ...options, target })
			).packJson;
		},
	};
}
