/**
 * Installs the packed files of a release the way a user does, from a registry on this
 * machine and without install scripts, and works with them outside the checkout. What is
 * tested here is what gets published: `pack` made it, and nothing is built again.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
	accessSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs, promisify } from "node:util";
import { SOURCE_ROOT_OVERRIDE } from "../src/application-build.ts";
import { PACK_TARGETS } from "../src/driver/pack.ts";
import type { PackTarget } from "../src/driver/pack.ts";
import { LINKER_EXECUTABLE } from "../src/linker-release.ts";
import { cliPackageName, runtimePackageName } from "../src/runtime-package.ts";
import { nativeRustTarget } from "../src/toolchain.ts";
import { MALIGATOR_VERSION } from "../src/version.ts";
import { LAUNCHER_PACKAGE } from "./release-packages.ts";
import { serveTarballs } from "./release-registry.ts";
import type { LocalRegistry } from "./release-registry.ts";
import { RELEASE_SOURCE_ROOT, releaseArchiveName } from "./release.ts";
import type { ReleaseManifest } from "./release.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({
	options: {
		packs: { type: "string", default: path.join(repositoryRoot, "dist/release/packs") },
		/** The oldest Node.js that the launcher allows, to run its checks on as well. */
		"oldest-node": { type: "string" },
		/** Runs only the checks whose name contains one of these. */
		only: { type: "string", multiple: true, default: [""] },
	},
});

const packs = path.resolve(values.packs);
const manifest = JSON.parse(
	readFileSync(path.join(packs, "packages.json"), "utf8"),
) as ReleaseManifest;
const host = nativeRustTarget(process.platform, process.arch) as PackTarget;
// The space catches a path that some command passes on unquoted.
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maligator smoke-")));
const run = promisify(execFile);
/** A PATH that has Node.js, and no package manager beside it. */
const nodeOnly = path.join(root, "node only");
mkdirSync(nodeOnly);
symlinkSync(process.execPath, path.join(nodeOnly, "node"));

/** A machine of its own for each check: no cache, no settings and no Maligator variables. */
function environment(name: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
	const home = path.join(root, "homes", name);
	const temporary = path.join(home, "tmp");
	mkdirSync(temporary, { recursive: true });
	return {
		...Object.fromEntries(
			Object.entries(process.env).filter(
				([key]) => !/^(?:MALIGATOR_|npm_|NPM_|CI$|CC$|CXX$|ZIG)/.test(key),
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
function registrySettings(registry: LocalRegistry): Readonly<Record<string, string>> {
	const { host: address } = new URL(registry.url);
	return {
		".npmrc": `registry=${registry.url}\n`,
		".yarnrc.yml": `nodeLinker: node-modules
npmRegistryServer: "${registry.url}"
unsafeHttpWhitelist: ["${address.split(":")[0]!}"]
enableTelemetry: false
`,
	};
}

function project(name: string, files: Readonly<Record<string, string>>): string {
	const directory = path.join(root, name);
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
		writeFileSync(path.join(directory, file), text);
	}
	return directory;
}

/** Runs `file` to its end, and gives what it printed when it fails. */
async function command(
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
async function openRegistry(): Promise<LocalRegistry> {
	const others = path.join(root, "others");
	mkdirSync(others);
	const tarballs = ["@types/node", "undici-types"].map((name) => {
		const file = execFileSync(
			"npm",
			["pack", "--silent", "--ignore-scripts", "--pack-destination", others],
			{ cwd: path.join(repositoryRoot, "node_modules", name), encoding: "utf8" },
		).trim();
		return path.join(others, file);
	});
	return await serveTarballs([
		...manifest.packages.map(({ file }) => path.join(packs, file)),
		...tarballs,
	]);
}

const version = `${LAUNCHER_PACKAGE}@${MALIGATOR_VERSION}`;

interface PackageManager {
	readonly name: string;
	readonly lockfile: string;
	readonly add: ReadonlyArray<string>;
	/** What tells a package manager which of its versions a project uses. */
	readonly packageManager?: string;
}

const PACKAGE_MANAGERS: ReadonlyArray<PackageManager> = [
	{
		name: "npm",
		lockfile: "package-lock.json",
		add: ["install", "--save-dev", "--ignore-scripts"],
	},
	{
		name: "pnpm",
		lockfile: "pnpm-lock.yaml",
		add: ["add", "--save-dev", "--ignore-scripts"],
	},
	{ name: "yarn", lockfile: "yarn.lock", add: ["add", "--dev"] },
	{ name: "bun", lockfile: "bun.lock", add: ["add", "--dev", "--ignore-scripts"] },
];

const registry = await openRegistry();
const installations = new Map<string, Promise<string>>();

/** A project that installed the released CLI with `manager`, once per manager. */
function installed(manager = PACKAGE_MANAGERS[0]!): Promise<string> {
	const existing = installations.get(manager.name);
	if (existing !== undefined) return existing;
	const directory = project(`${manager.name} project`, {
		...registrySettings(registry),
		"package.json": `${JSON.stringify({ name: "smoke", version: "1.0.0", private: true, type: "module" }, null, 2)}\n`,
	});
	const installation = command(manager.name, [...manager.add, version], {
		cwd: directory,
		env: environment(manager.name, { YARN_ENABLE_SCRIPTS: "0" }),
	}).then(() => directory);
	installations.set(manager.name, installation);
	return installation;
}

const launcherOf = (directory: string) =>
	path.join(directory, "node_modules/.bin/maligator");

/** The native CLI behind the launcher of `directory`, found as the launcher does. */
function executableOf(directory: string): string {
	const launcher = realpathSync(launcherOf(directory));
	return realpathSync(
		path.join(
			nodeModulesAbove(launcher, cliPackageName(host)),
			cliPackageName(host),
			"bin/maligator",
		),
	);
}

function nodeModulesAbove(file: string, name: string): string {
	for (let directory = path.dirname(file); ; directory = path.dirname(directory)) {
		const candidate = path.join(directory, "node_modules");
		if (existsSync(path.join(candidate, name))) return candidate;
		if (path.dirname(directory) === directory)
			throw new Error(`${name} is not installed`);
	}
}

async function checkInstallation(manager: PackageManager): Promise<void> {
	const directory = await installed(manager);
	const native = path.resolve(executableOf(directory), "../..");
	for (const file of ["bin/maligator", `libexec/${LINKER_EXECUTABLE}`])
		accessSync(path.join(native, file), constants.X_OK);
	const env = environment(manager.name);
	const { stdout } = await command(launcherOf(directory), ["--version"], {
		cwd: directory,
		env,
	});
	assert.equal(stdout.trim(), MALIGATOR_VERSION);
	const starter = path.join(directory, "starter");
	mkdirSync(starter);
	const maligator = async (...args: ReadonlyArray<string>) =>
		(await command(launcherOf(directory), args, { cwd: starter, env })).stdout;
	await maligator("init");
	assert.equal(await maligator("run"), "Hello, Maligator\n");
	assert.match(await maligator("test"), /^1 passed, 0 failed in /m);
	const executable = (await maligator("build")).trim();
	assert.equal(
		(await command(executable, [], { cwd: root, env: {} })).stdout,
		"Hello, Maligator\n",
	);
}

const files = (directory: string) =>
	Object.fromEntries(
		readdirSync(directory, { withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map(({ name }) => [name, readFileSync(path.join(directory, name), "utf8")]),
	);

/** Building for another machine adds its runtime once, and then needs no package manager. */
async function checkOtherTargets(manager: PackageManager): Promise<void> {
	const directory = await installed(manager);
	const target = PACK_TARGETS.find((candidate) => candidate !== host);
	assert.ok(target);
	const name = runtimePackageName(target);
	writeFileSync(
		path.join(directory, "maligator.build.ts"),
		`import { writeFileSync } from "node:fs";
writeFileSync("config-ran", "");
export default { entry: "main.mts" };
`,
	);
	writeFileSync(path.join(directory, "main.mts"), 'console.log("built");\n');
	const build = async (overrides: NodeJS.ProcessEnv = {}) =>
		await command(launcherOf(directory), ["build", "--target", target], {
			cwd: directory,
			env: environment(manager.name, overrides),
		});
	const before = files(directory);
	await assert.rejects(build({ CI: "true" }), ({ message }: Error) => {
		assert.ok(message.includes(`${name}@${MALIGATOR_VERSION}`), message);
		return true;
	});
	assert.deepEqual(files(directory), before);
	const [first, second] = await Promise.all([build(), build()]);
	assert.equal(first.stdout, second.stdout);
	assert.equal(
		[first, second].filter(({ stderr }) => stderr.includes(`Installing ${name}@`)).length,
		1,
	);
	const after = files(directory);
	assert.ok(after["package.json"]?.includes(name), "package.json misses the runtime");
	assert.ok(after[manager.lockfile]?.includes(name), "the lockfile misses the runtime");
	const asked = registry.requests.length;
	await build({ PATH: nodeOnly });
	assert.equal(registry.requests.length, asked);
	assert.deepEqual(files(directory), after);
}

/** The archive holds a whole installation, which needs nothing from the machine. */
async function checkArchive(): Promise<void> {
	const name = releaseArchiveName(MALIGATOR_VERSION, host);
	const directory = path.join(root, "archive");
	mkdirSync(directory);
	execFileSync("tar", ["-xzf", path.join(packs, `${name}.tar.gz`), "-C", directory]);
	const cli = path.join(directory, name, "bin/maligator");
	assert.deepEqual(
		readFileSync(cli),
		readFileSync(executableOf(await installed())),
		"the archive and the npm package hold different executables",
	);
	const starter = project("archive starter", { "package.json": "{}\n" });
	const env = environment("archive", {
		PATH: "",
		DEVELOPER_DIR: path.join(root, "none"),
	});
	const maligator = async (...args: ReadonlyArray<string>) =>
		(await command(cli, args, { cwd: starter, env })).stdout;
	await maligator("init");
	assert.equal(await maligator("run"), "Hello, Maligator\n");
	assert.match(await maligator("test"), /^1 passed, 0 failed in /m);
	await maligator("build", "--artifact", path.join(root, "artifact"));
	rmSync(path.join(directory, name), { recursive: true });
	const [executable] = readdirSync(path.join(root, "artifact/bin"));
	assert.equal(
		(
			await command(path.join(root, "artifact/bin", executable!), [], {
				cwd: root,
				env: {},
			})
		).stdout,
		"Hello, Maligator\n",
	);
}

/** The released CLI compiles its own sources into the file that was released. */
async function checkSelfBuild(jobs: ReadonlyArray<string>): Promise<void> {
	const cli = executableOf(await installed());
	const name = `self-build${jobs.join("")}`;
	const { stdout } = await command(
		cli,
		[
			"build",
			path.join(repositoryRoot, "src/index.ts"),
			"--production",
			"--name",
			"maligator",
			...jobs,
		],
		{
			cwd: project(name, { "package.json": "{}\n" }),
			env: environment(name, { [SOURCE_ROOT_OVERRIDE]: RELEASE_SOURCE_ROOT, PATH: "" }),
		},
	);
	assert.ok(
		readFileSync(stdout.trim()).equals(readFileSync(cli)),
		"the released CLI builds another CLI from the same sources",
	);
}

/** The checks of an installed CLI, each on the packed files instead of a staged build. */
async function checkCommands(args: ReadonlyArray<string>): Promise<void> {
	const { stdout } = await command(
		process.execPath,
		[path.join(repositoryRoot, "scripts/selfhost-cli-check.ts"), ...args],
		{ cwd: repositoryRoot, env: { ...process.env } },
	);
	console.log(stdout.replace(/^(?=ok )/gm, "     "));
}

const oldest = values["oldest-node"];
const checks: ReadonlyArray<readonly [string, () => Promise<void>]> = [
	...PACKAGE_MANAGERS.flatMap(
		(manager) =>
			[
				[
					`works from a new project on with ${manager.name}`,
					() => checkInstallation(manager),
				],
				[
					`adds the runtime of another machine with ${manager.name}`,
					() => checkOtherTargets(manager),
				],
			] as const,
	),
	["runs from the archive without a PATH", checkArchive],
	["rebuilds itself alone", () => checkSelfBuild(["--jobs", "1"])],
	["rebuilds itself with helpers", () => checkSelfBuild([])],
	[
		"passes the checks of an installed CLI without Node.js",
		async () => await checkCommands(["--cli", executableOf(await installed())]),
	],
	[
		"passes the checks of an installed CLI through the launcher",
		async () =>
			await checkCommands([
				"--cli",
				launcherOf(await installed()),
				"--node",
				process.execPath,
			]),
	],
	...(oldest === undefined
		? []
		: [
				[
					"starts, stops and restarts programs on the oldest Node.js",
					async () =>
						await checkCommands([
							...["--cli", launcherOf(await installed()), "--node", oldest],
							...["runs without", "becomes", "ends an interrupted", "in dev", "in watch"]
								.map((part) => ["--only", part])
								.flat(),
						]),
				] as const,
			]),
];

try {
	assert.equal(manifest.version, MALIGATOR_VERSION);
	const selected = checks.filter(([name]) =>
		values.only.some((part) => name.includes(part)),
	);
	assert.notEqual(
		selected.length,
		0,
		`no check is named '${values.only.join("' or '")}'`,
	);
	for (const [name, check] of selected) {
		const startedAt = performance.now();
		await check();
		console.log(
			`ok   ${name} (${((performance.now() - startedAt) / 1000).toFixed(1)} s)`,
		);
	}
} finally {
	await registry.close();
	rmSync(root, { recursive: true, force: true });
}
