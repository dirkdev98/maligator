import { spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import * as path from "node:path";
import { pinnedLinker } from "#driver/linker";
import { stageRuntimePackage } from "../../scripts/release-runtime.ts";
import { LICENSE_FILES } from "../../src/build-artifact.ts";
import { LINKER_EXECUTABLE } from "../../src/linker-release.ts";
import {
	findRuntimePackage,
	packOf,
	runtimePackageName,
} from "../../src/runtime-package.ts";
import { MALIGATOR_VERSION } from "../../src/version.ts";
import { hostTarget, prepareHostPack } from "../poc/support.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

/** The CLI and what a release ships beside it, under a directory of its own. */
export interface CliInstallation {
	readonly executable: string;
	/** The directory of the host's runtime package. */
	readonly runtime: string;
	/** The pack of a program with locked primordials and neither realms nor eval. */
	readonly pack: string;
}

/**
 * The CLI that `MALIGATOR_TEST_CLI` names, a native executable where a package manager
 * installed it, or one that `installCli` puts into `root`.
 */
export function testedCli(root: string): CliInstallation {
	const supplied = process.env.MALIGATOR_TEST_CLI;
	if (supplied === undefined) return installCli(root);
	if (hostTarget === undefined) throw new Error("no CLI is built for this host");
	const executable = realpathSync(supplied);
	const { found } = findRuntimePackage(hostTarget, MALIGATOR_VERSION, [
		path.dirname(executable),
	]);
	if (found === undefined)
		throw new Error(`${executable} has no runtime package of ${MALIGATOR_VERSION}`);
	const pack = packOf(found, {
		primordials: "locked",
		realms: false,
		runtimeCompiler: false,
	});
	return { executable, runtime: found.directory, pack };
}

/**
 * Builds the CLI from a copy of the checkout into `root`, which must be a real path,
 * and deletes the copy, so a read of the sources the CLI was built from fails as it
 * would on a user's machine. Compiles the runtime when the artifact cache lacks it, and
 * uses the checkout's linker.
 */
export function installCli(root: string): CliInstallation {
	if (hostTarget === undefined) throw new Error("no CLI is built for this host");
	const pack = prepareHostPack({}).packJson;
	const checkout = path.join(root, "checkout");
	for (const entry of ["package.json", "src", "contracts", "runtime/pack"])
		cpSync(path.join(repositoryRoot, entry), path.join(checkout, entry), {
			recursive: true,
		});
	symlinkSync(
		path.join(repositoryRoot, "node_modules"),
		path.join(checkout, "node_modules"),
	);
	// A checkout downloads the linker when it has none.
	const linker = pinnedLinker().path;
	mkdirSync(path.join(checkout, ".cache"));
	symlinkSync(path.resolve(linker, "../.."), path.join(checkout, ".cache/linker"));
	const cliEntry = path.join(checkout, "src/index.ts");
	const project = path.join(root, "cli");
	mkdirSync(project);
	const built = spawnSync(
		process.execPath,
		[cliEntry, "build", cliEntry, "--production", "--name", "maligator"],
		{
			cwd: project,
			env: {
				...process.env,
				MALIGATOR_CACHE_DIR: path.join(root, "cache"),
				MALIGATOR_RUNTIME_PACK: pack,
			},
			encoding: "utf8",
		},
	);
	if (built.status !== 0)
		throw new Error(`building the CLI failed (${built.status}):\n${built.stderr}`);
	const installation = path.join(root, "installation");
	const executable = path.join(installation, "bin/maligator");
	mkdirSync(path.dirname(executable), { recursive: true });
	// A rename opens no descriptor. A copy written from this process could leak its
	// write descriptor into a child another thread forks meanwhile, and running the
	// binary would then fail with ETXTBSY on Linux.
	renameSync(built.stdout.trim(), executable);
	const runtime = path.join(installation, "node_modules", runtimePackageName(hostTarget));
	stageRuntimePackage({
		target: hostTarget,
		version: MALIGATOR_VERSION,
		directory: runtime,
		variants: [
			{ primordials: "locked", realms: false, runtimeCompiler: false },
			{ primordials: "locked", realms: true, runtimeCompiler: true },
		],
	});
	cpSync(linker, path.join(installation, "libexec", LINKER_EXECUTABLE), {
		dereference: true,
	});
	for (const file of LICENSE_FILES)
		cpSync(path.join(repositoryRoot, file), path.join(installation, file));
	rmSync(checkout, { recursive: true });
	return { executable, runtime, pack };
}
