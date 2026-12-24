import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { withArtifactFileLock } from "./artifact-store.ts";
import { maligatorCacheDirectory } from "./cache-root.ts";
import type { PackTarget } from "./driver/pack.ts";
import {
	addDevDependencyCommand,
	detectPackageManager,
	formatCommand,
} from "./package-manager.ts";
import type { PackageManagerDetection } from "./package-manager.ts";
import { runtimePackageName } from "./runtime-package.ts";
import type { findRuntimePackage } from "./runtime-package.ts";

/** A runtime that is not installed, with one sentence on how to get it. */
export class RuntimeInstallError extends Error {
	override readonly name = "RuntimeInstallError";
}

export interface RuntimeRequest {
	readonly target: PackTarget;
	/** The version of this CLI, which only links its own release's runtimes. */
	readonly version: string;
	readonly projectRoot: string;
	readonly environment: NodeJS.ProcessEnv;
	readonly report: (line: string) => void;
}

/**
 * Adds the runtime package for a target to the project with the project's own package
 * manager, so that building for another platform needs no second command. `find` looks
 * for an installed one, and then nothing runs. A CI job's checkout is never changed, and
 * neither is a project whose package manager is in doubt: the error has the command.
 */
export function ensureRuntimePackage(
	request: RuntimeRequest,
	find: () => ReturnType<typeof findRuntimePackage>,
): void {
	// Two builds can miss the same runtime at once, and package managers don't expect
	// company in a project. A build that only looked would find half of what another one
	// is installing.
	withArtifactFileLock(
		path.join(maligatorCacheDirectory(), ".runtime-install.lock"),
		() => {
			const { found, other } = find();
			if (found === undefined) install(request, other, find);
		},
	);
}

function install(
	{ target, version, projectRoot, environment, report }: RuntimeRequest,
	other: string | undefined,
	find: () => ReturnType<typeof findRuntimePackage>,
): void {
	const spec = `${runtimePackageName(target)}@${version}`;
	const missing =
		other === undefined
			? `building for ${target} needs ${spec}`
			: `building for ${target} needs ${spec}, and this project has ${other}`;
	const detected = detectPackageManager(projectRoot, environment);
	if (detected.kind !== "found")
		throw new RuntimeInstallError(`${missing}; ${obstacle(detected, projectRoot, spec)}`);
	const { manager, atWorkspaceRoot } = detected;
	const add = addDevDependencyCommand(manager, spec, { atWorkspaceRoot });
	const command = formatCommand(add);
	if (environment.CI && environment.CI !== "false" && environment.CI !== "0")
		throw new RuntimeInstallError(
			`${missing}, which CI doesn't install; run '${command}' in the project and commit the change`,
		);
	report(`Installing ${spec} with ${manager.name}, to build for ${target}`);
	// Standard output belongs to the path that the build prints.
	const ran = spawnSync(add.command, add.args, {
		cwd: projectRoot,
		env: environment,
		stdio: ["ignore", 2, 2],
	});
	if (ran.error !== undefined)
		throw new RuntimeInstallError(
			(ran.error as NodeJS.ErrnoException).code === "ENOENT"
				? `${missing}; install ${manager.name}, which this project uses, or add the package yourself`
				: `${missing}, and '${command}' could not start: ${ran.error.message}`,
		);
	if (ran.status !== 0)
		throw new RuntimeInstallError(
			`${missing}, and '${command}' failed; its output is above`,
		);
	if (find().found === undefined)
		throw new RuntimeInstallError(
			`${missing}, and '${command}' did not put it in node_modules`,
		);
}

const PLUG_N_PLAY = `Maligator can't read packages under Yarn's Plug'n'Play, so set "nodeLinker: node-modules" in .yarnrc.yml, run 'yarn install' and build again`;

/** What to do about the host's own runtime, which every installation brings, when it isn't found. */
export function hostRuntimeRemedy(
	projectRoot: string,
	environment: NodeJS.ProcessEnv,
): string {
	const detected = detectPackageManager(projectRoot, environment);
	return detected.kind === "unsupported" && detected.reason === "plug-n-play"
		? PLUG_N_PLAY
		: "install Maligator again, with optional dependencies";
}

/** What keeps a project's package manager from being run, and what to do instead. */
function obstacle(
	detected: Exclude<PackageManagerDetection, { kind: "found" }>,
	projectRoot: string,
	spec: string,
): string {
	const files = detected.evidence.map((file) => path.relative(projectRoot, file) || file);
	switch (detected.kind) {
		case "none":
			if (detected.reason === "no-manager") {
				const add = addDevDependencyCommand({ name: "npm" }, spec, {
					atWorkspaceRoot: false,
				});
				return `no lockfile or "packageManager" says what this project installs packages with, so run '${formatCommand(add)}', or the same with another package manager`;
			}
			return detected.reason === "missing-package-json"
				? `${projectRoot} has no package.json to add it to, so create one (use {"type":"module"} for ES modules) and build again`
				: `${files[0]} is not valid JSON, so fix it and build again`;
		case "ambiguous":
			return `${files.join(" and ")} name different package managers, so set "packageManager" in package.json or add the package yourself`;
		case "unsupported":
			return detected.reason === "plug-n-play"
				? PLUG_N_PLAY
				: detected.reason === "yarn-2-scripts" ||
					  detected.reason === "unknown-yarn-version"
					? `this project's Yarn can't add it without running install scripts, so run 'yarn add --dev --exact ${spec}' yourself`
					: `Maligator doesn't know the package manager ${detected.name}, so add the package to your devDependencies yourself`;
	}
}
