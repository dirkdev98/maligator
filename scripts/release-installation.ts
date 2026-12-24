import { execFile, execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { serveTarballs } from "./release-registry.ts";
import type { LocalRegistry } from "./release-registry.ts";
import type { ReleaseManifest } from "./release.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const run = promisify(execFile);

/**
 * What a command sees on a machine of its own, with `home` as its home directory: no
 * cache, no settings and no Maligator variables.
 */
export function machine(
	home: string,
	overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
	const temporary = path.join(home, "tmp");
	mkdirSync(temporary, { recursive: true });
	return {
		...Object.fromEntries(
			Object.entries(process.env).filter(
				([key]) => !/^(?:MALIGATOR_|npm_|NPM_|NODE_ENV$|CI$|CC$|CXX$|ZIG)/.test(key),
			),
		),
		HOME: home,
		XDG_CACHE_HOME: path.join(home, "cache"),
		XDG_CONFIG_HOME: path.join(home, "config"),
		XDG_DATA_HOME: path.join(home, "data"),
		TMPDIR: temporary,
		...overrides,
	};
}

/** What a package manager needs to know to use `registry`, and nothing else. */
export function registrySettings(
	registry: LocalRegistry,
): Readonly<Record<string, string>> {
	const { host: address } = new URL(registry.url);
	return {
		".npmrc": `registry=${registry.url}\n`,
		".yarnrc.yml": `nodeLinker: node-modules
npmRegistryServer: "${registry.url}"
unsafeHttpWhitelist: ["${address.split(":")[0]!}"]
enableTelemetry: false
enableImmutableInstalls: false
`,
	};
}

/** Runs `file` to its end, and gives what it printed when it fails. */
export async function command(
	file: string,
	args: ReadonlyArray<string>,
	options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
	try {
		return await run(file, [...args], { ...options, maxBuffer: 64 * 1024 * 1024 });
	} catch (error) {
		const { stdout, stderr } = error as { stdout?: string; stderr?: string };
		throw new Error(
			`${path.basename(file)} ${args.join(" ")} failed\n${stdout ?? ""}\n${stderr ?? ""}`,
			{ cause: error },
		);
	}
}

/** Everything a release publishes, and the two packages of others that it depends on. */
export async function serveRelease(
	packs: string,
	{ packages }: ReleaseManifest,
	scratch: string,
): Promise<LocalRegistry> {
	const others = path.join(scratch, "others");
	mkdirSync(others, { recursive: true });
	const tarballs = ["@types/node", "undici-types"].map((name) => {
		const file = execFileSync(
			"npm",
			["pack", "--silent", "--ignore-scripts", "--pack-destination", others],
			{ cwd: path.join(repositoryRoot, "node_modules", name), encoding: "utf8" },
		).trim();
		return path.join(others, file);
	});
	return await serveTarballs([
		...packages.map(({ file }) => path.join(packs, file)),
		...tarballs,
	]);
}

export interface PackageManager {
	readonly name: string;
	readonly lockfile: string;
	/** Adds a development dependency, and `install` brings the ones a project names. */
	readonly add: ReadonlyArray<string>;
	readonly install: ReadonlyArray<string>;
	/** What tells a package manager which of its versions a project uses. */
	readonly packageManager?: string;
}

export const PACKAGE_MANAGERS: ReadonlyArray<PackageManager> = [
	{
		name: "npm",
		lockfile: "package-lock.json",
		add: ["install", "--save-dev", "--ignore-scripts"],
		install: ["install", "--ignore-scripts"],
	},
	{
		name: "pnpm",
		lockfile: "pnpm-lock.yaml",
		add: ["add", "--save-dev", "--ignore-scripts"],
		install: ["install", "--ignore-scripts"],
	},
	{ name: "yarn", lockfile: "yarn.lock", add: ["add", "--dev"], install: ["install"] },
	{
		name: "bun",
		lockfile: "bun.lock",
		add: ["add", "--dev", "--ignore-scripts"],
		install: ["install", "--ignore-scripts"],
	},
];
