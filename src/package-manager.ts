import {
	closeSync,
	existsSync,
	openSync,
	readFileSync,
	readSync,
	statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

export type PackageManager =
	| { name: "npm" | "pnpm" | "bun" }
	| { name: "yarn"; generation: "classic" | "modern" };

export type PackageManagerDetection = { evidence: Array<string> } & (
	| {
			kind: "found";
			manager: PackageManager;
			atWorkspaceRoot: boolean;
			reason: "package-manager-field" | "lockfile" | "workspace-file" | "default";
	  }
	| { kind: "none"; reason: "missing-package-json" | "invalid-package-json" }
	| { kind: "ambiguous" }
	| {
			kind: "unsupported";
			name: string;
			reason:
				| "unknown-package-manager"
				| "plug-n-play"
				| "unknown-yarn-version"
				| "yarn-2-scripts";
	  }
);

const lockfiles = [
	["package-lock.json", "npm"],
	["npm-shrinkwrap.json", "npm"],
	["pnpm-lock.yaml", "pnpm"],
	["yarn.lock", "yarn"],
	["bun.lock", "bun"],
	["bun.lockb", "bun"],
] as const;

function readOptional(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function packageManifest(file: string): Record<string, unknown> | null | undefined {
	const contents = readOptional(file);
	if (contents === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(contents.replace(/^\uFEFF/, ""));
		if (value !== null && typeof value === "object" && !Array.isArray(value)) {
			return value as Record<string, unknown>;
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}
	return null;
}

function hasWorkspaces(value: unknown): boolean {
	return (
		Array.isArray(value) ||
		(value !== null &&
			typeof value === "object" &&
			"packages" in value &&
			Array.isArray(value.packages))
	);
}

function yarnLockGeneration(dir: string): "classic" | "modern" | undefined {
	const file = join(dir, "yarn.lock");
	if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.alloc(4096);
		const bytes = readSync(fd, buffer);
		const header = buffer.toString("utf8", 0, bytes);
		if (/^# yarn lockfile v1\s*$/m.test(header)) return "classic";
		if (/^__metadata:\s*$/m.test(header)) return "modern";
		return undefined;
	} finally {
		closeSync(fd);
	}
}

function detectYarn(
	directories: Array<string>,
	evidenceDirectory: string,
	major: number | undefined,
	environment: NodeJS.ProcessEnv,
):
	| Extract<PackageManagerDetection, { kind: "unsupported" }>
	| {
			manager: Extract<PackageManager, { name: "yarn" }>;
	  } {
	const configName = environment.YARN_RC_FILENAME || ".yarnrc.yml";
	const generation =
		major === undefined
			? (yarnLockGeneration(evidenceDirectory) ??
				(directories.some((dir) => existsSync(join(dir, configName)))
					? "modern"
					: undefined))
			: major === 1
				? "classic"
				: "modern";
	if (generation === "classic") return { manager: { name: "yarn", generation } };
	if (generation === undefined) {
		return {
			kind: "unsupported",
			name: "yarn",
			reason: "unknown-yarn-version",
			evidence: [],
		};
	}

	let linker = environment.YARN_NODE_LINKER;
	let linkerFile: string | undefined;
	if (linker === undefined) {
		for (const dir of directories) {
			const file = join(dir, configName);
			const match =
				/^nodeLinker:[ \t]+(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s#]+))[ \t]*(?:#[^\r\n]*)?\r?$/m.exec(
					readOptional(file) ?? "",
				);
			if (match === null) continue;
			linker = match[1] ?? match[2] ?? match[3];
			linkerFile = file;
			break;
		}
	}
	if (linker !== "node-modules" && linker !== "pnpm") {
		return {
			kind: "unsupported",
			name: "yarn",
			reason: "plug-n-play",
			evidence: linkerFile === undefined ? [] : [linkerFile],
		};
	}
	// Yarn 2 only lets install skip the build step. Its script setting still permits opt-ins.
	if (major === 2) {
		return { kind: "unsupported", name: "yarn", reason: "yarn-2-scripts", evidence: [] };
	}
	return { manager: { name: "yarn", generation } };
}

/** Find the manager for the manifest that an install from projectRoot would edit. */
export function detectPackageManager(
	projectRoot: string,
	environment: NodeJS.ProcessEnv,
): PackageManagerDetection {
	const root = resolve(projectRoot);
	const manifestFile = join(root, "package.json");
	const manifest = packageManifest(manifestFile);
	if (manifest === null || manifest === undefined) {
		return {
			kind: "none",
			reason: manifest === undefined ? "missing-package-json" : "invalid-package-json",
			evidence: [manifestFile],
		};
	}

	const directories: Array<string> = [];
	const manifestWorkspace = hasWorkspaces(manifest.workspaces);
	const pnpmWorkspace = existsSync(join(root, "pnpm-workspace.yaml"));
	let classicConfig = manifest.installConfig;
	let classicConfigFile = manifestFile;
	let selection:
		| {
				name: string;
				major?: number;
				directory: string;
				reason: "package-manager-field" | "lockfile" | "workspace-file";
				evidence: Array<string>;
		  }
		| undefined;
	for (let dir = root; ; dir = dirname(dir)) {
		directories.push(dir);
		const file = join(dir, "package.json");
		const current = dir === root ? manifest : packageManifest(file);
		const workspaces =
			dir === root ? manifestWorkspace : hasWorkspaces(current?.workspaces);
		const pnpmWorkspaceFile = join(dir, "pnpm-workspace.yaml");
		const hasPnpmWorkspace = dir === root ? pnpmWorkspace : existsSync(pnpmWorkspaceFile);
		const workspace = workspaces || hasPnpmWorkspace;
		if (workspaces) {
			classicConfig = current?.installConfig;
			classicConfigFile = file;
		}
		if (selection === undefined) {
			const field = current?.packageManager;
			const declared =
				typeof field === "string"
					? /^([\w-]+)@(\d+)\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(field)
					: null;
			if (declared !== null) {
				selection = {
					name: declared[1]!,
					major: Number(declared[2]),
					directory: dir,
					reason: "package-manager-field",
					evidence: [file],
				};
			} else {
				const found = lockfiles.filter(([name]) =>
					statSync(join(dir, name), { throwIfNoEntry: false })?.isFile(),
				);
				const names = new Set(found.map(([, name]) => name));
				const evidence = found.map(([name]) => join(dir, name));
				if (hasPnpmWorkspace) {
					names.add("pnpm");
					evidence.push(pnpmWorkspaceFile);
				}
				if (names.size > 1) return { kind: "ambiguous", evidence };
				const [name] = names;
				if (name !== undefined) {
					selection = {
						name,
						directory: dir,
						reason: found.length === 0 ? "workspace-file" : "lockfile",
						evidence,
					};
				}
			}
		}
		if (workspace || existsSync(join(dir, ".git")) || dirname(dir) === dir) break;
	}

	if (selection === undefined || selection.name === "yarn") {
		const loader = directories
			.flatMap((dir) => [join(dir, ".pnp.cjs"), join(dir, ".pnp.js")])
			.find(existsSync);
		if (loader !== undefined) {
			return {
				kind: "unsupported",
				name: "yarn",
				reason: "plug-n-play",
				evidence: [...(selection?.evidence ?? []), loader],
			};
		}
	}
	if (selection === undefined) {
		return {
			kind: "found",
			manager: { name: "npm" },
			reason: "default",
			evidence: [manifestFile],
			atWorkspaceRoot: manifestWorkspace,
		};
	}
	const { name, major, directory, reason, evidence } = selection;
	if (name === "npm" || name === "pnpm" || name === "bun") {
		return {
			kind: "found",
			manager: { name },
			reason,
			evidence,
			atWorkspaceRoot: name === "pnpm" ? pnpmWorkspace : manifestWorkspace,
		};
	}
	if (name === "yarn") {
		const yarn = detectYarn(directories, directory, major, environment);
		if ("kind" in yarn) return { ...yarn, evidence: [...evidence, ...yarn.evidence] };
		if (yarn.manager.generation === "classic") {
			const override = environment.YARN_PLUGNPLAY_OVERRIDE;
			const pnp =
				override === undefined
					? classicConfig !== null &&
						typeof classicConfig === "object" &&
						"pnp" in classicConfig &&
						classicConfig.pnp === true
					: override !== "false" && override !== "0";
			if (pnp) {
				return {
					kind: "unsupported",
					name,
					reason: "plug-n-play",
					evidence: evidence.includes(classicConfigFile)
						? evidence
						: [...evidence, classicConfigFile],
				};
			}
		}
		return {
			kind: "found",
			manager: yarn.manager,
			reason,
			evidence,
			atWorkspaceRoot: manifestWorkspace,
		};
	}
	return { kind: "unsupported", name, reason: "unknown-package-manager", evidence };
}

type InstallCommand = { command: string; args: ReadonlyArray<string> };

export function addDevDependencyCommand(
	manager: PackageManager,
	spec: string,
	{ atWorkspaceRoot }: { atWorkspaceRoot: boolean },
): InstallCommand {
	const command = manager.name;
	const args = [command === "npm" ? "install" : "add"];
	if (command === "npm" || command === "pnpm") args.push("--save-dev", "--save-exact");
	else args.push("--dev", "--exact");
	args.push(
		command === "yarn" && manager.generation === "modern"
			? "--mode=skip-build"
			: "--ignore-scripts",
	);
	if (command === "npm") args.push("--include=dev");
	if (atWorkspaceRoot && command === "pnpm") args.push("-w");
	if (atWorkspaceRoot && command === "yarn" && manager.generation === "classic")
		args.push("-W");
	return { command, args: [...args, spec] };
}

/** Display an invocation that can be pasted into a POSIX shell. */
export function formatCommand({ command, args }: InstallCommand): string {
	return [command, ...args]
		.map((word) =>
			/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`,
		)
		.join(" ");
}
