/**
 * Installs the packed files of a release the way a user does, from a registry on this
 * machine and without install scripts, and works with them outside the checkout. What is
 * tested here is what gets published: `pack` made it, and nothing is built again.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
import { parseArgs } from "node:util";
import { SOURCE_ROOT_OVERRIDE } from "../src/application-build.ts";
import { RELEASED_SOURCE_ROOT } from "../src/driver/identity.ts";
import { isLinuxPackTarget, PACK_TARGETS } from "../src/driver/pack.ts";
import type { PackTarget } from "../src/driver/pack.ts";
import { LINKER_EXECUTABLE } from "../src/linker-release.ts";
import { cliPackageName, runtimePackageName } from "../src/runtime-package.ts";
import { nativeRustTarget } from "../src/toolchain.ts";
import { MALIGATOR_VERSION } from "../src/version.ts";
import { runNamedChecks } from "./named-checks.ts";
import type { NamedCheck } from "./named-checks.ts";
import {
	command,
	machine,
	PACKAGE_MANAGERS,
	registrySettings,
	serveRelease,
} from "./release-installation.ts";
import type { PackageManager } from "./release-installation.ts";
import { LAUNCHER_PACKAGE } from "./release-packages.ts";
import { releaseArchiveName } from "./release.ts";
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
/** A PATH that has Node.js, and no package manager beside it. */
const nodeOnly = path.join(root, "node only");
mkdirSync(nodeOnly);
symlinkSync(process.execPath, path.join(nodeOnly, "node"));

function project(name: string, files: Readonly<Record<string, string>>): string {
	const directory = path.join(root, name);
	for (const [file, text] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
		writeFileSync(path.join(directory, file), text);
	}
	return directory;
}

const version = `${LAUNCHER_PACKAGE}@${MALIGATOR_VERSION}`;

const environment = (name: string, overrides?: NodeJS.ProcessEnv) =>
	machine(path.join(root, "homes", name), overrides);
const registry = await serveRelease(packs, manifest, root);
const installations = new Map<string, Promise<string>>();

/** A project that installed the released CLI with `manager`, once per manager. */
function installed(manager = PACKAGE_MANAGERS[0]!): Promise<string> {
	const existing = installations.get(manager.name);
	if (existing !== undefined) return existing;
	const directory = project(`${manager.name} project`, registrySettings(registry));
	const env = environment(manager.name, { YARN_ENABLE_SCRIPTS: "0" });
	const installation = (async () => {
		// npm makes a CommonJS package of a new project, and the others leave that open.
		if (manager.name === "npm")
			await command("npm", ["init", "-y"], { cwd: directory, env });
		else writeFileSync(path.join(directory, "package.json"), '{ "name": "smoke" }\n');
		await command(manager.name, [...manager.add, version], { cwd: directory, env });
		return directory;
	})();
	installations.set(manager.name, installation);
	return installation;
}

const launcherOf = (directory: string) =>
	path.join(directory, "node_modules/.bin/maligator");

/** The native CLI behind the launcher of `directory`, found as the launcher does. */
function executableOf(directory: string): string {
	// Not through `.bin`, where some package managers write a shell script.
	const launcher = realpathSync(path.join(directory, "node_modules", LAUNCHER_PACKAGE));
	return realpathSync(
		path.join(
			nodeModulesAbove(launcher, cliPackageName(host)),
			cliPackageName(host),
			"bin/maligator",
		),
	);
}

function nodeModulesAbove(start: string, name: string): string {
	for (let directory = start; ; directory = path.dirname(directory)) {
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
	const maligator = async (...args: ReadonlyArray<string>) =>
		(await command(launcherOf(directory), args, { cwd: directory, env })).stdout;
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

/**
 * Building for another machine adds its runtime once, and then needs no package manager.
 * `member` is the directory of the project below the root of its workspace, if it has one.
 */
async function checkOtherTargets(manager: PackageManager, member = ""): Promise<void> {
	const manifest = (settings: object) =>
		`${JSON.stringify({ name: "other", version: "1.0.0", private: true, ...settings }, null, 2)}\n`;
	const workspace = project(`${manager.name} targets ${member}`, {
		...registrySettings(registry),
		"package.json": manifest({
			devDependencies: { [LAUNCHER_PACKAGE]: MALIGATOR_VERSION },
			...(member === "" ? {} : { workspaces: [member] }),
		}),
		...(member === ""
			? {}
			: {
					...(manager.name === "pnpm"
						? { "pnpm-workspace.yaml": `packages: [${member}]\n` }
						: {}),
					[`${member}/package.json`]: manifest({ name: "member" }),
				}),
		[path.join(member, "maligator.build.ts")]: `import { writeFileSync } from "node:fs";
writeFileSync("config-ran", "");
export default { entry: "main.mts" };
`,
		[path.join(member, "main.mts")]: 'console.log("built");\n',
	});
	const directory = path.join(workspace, member);
	await command(manager.name, manager.install, {
		cwd: workspace,
		env: environment(manager.name, { YARN_ENABLE_SCRIPTS: "0" }),
	});
	const target = PACK_TARGETS.find((candidate) => candidate !== host);
	assert.ok(target);
	const name = runtimePackageName(target);
	const build = async (
		named: string,
		overrides: NodeJS.ProcessEnv = {},
		...options: ReadonlyArray<string>
	) =>
		await command(
			launcherOf(workspace),
			["build", "--target", target, "--name", named, ...options],
			{
				cwd: directory,
				env: environment(manager.name, { NODE_ENV: "production", ...overrides }),
			},
		);
	const state = () => ({ root: files(workspace), project: files(directory) });
	const before = state();
	await assert.rejects(build("ci", { CI: "true" }), ({ message }: Error) => {
		assert.ok(message.includes(`${name}@${MALIGATOR_VERSION}`), message);
		return true;
	});
	await assert.rejects(build("profiled", {}, "--profile"), /source checkout/);
	assert.deepEqual(state(), before);
	const builds = await Promise.all([build("first"), build("second")]);
	assert.equal(
		builds.filter(({ stderr }) => stderr.includes(`Installing ${name}@`)).length,
		1,
	);
	const after = state();
	const { devDependencies } = JSON.parse(after.project["package.json"]!) as {
		readonly devDependencies: Readonly<Record<string, string>>;
	};
	assert.equal(devDependencies[name], MALIGATOR_VERSION);
	assert.ok(
		after.root[manager.lockfile]?.includes(name),
		"the lockfile misses the runtime",
	);
	if (member !== "")
		assert.equal(after.root["package.json"], before.root["package.json"]);
	const asked = registry.requests.length;
	// pnpm's own launcher script needs the system's shell tools.
	await build("alone", { PATH: `${nodeOnly}:/usr/bin:/bin` });
	assert.equal(registry.requests.length, asked);
	assert.deepEqual(state(), after);
}

/** Yarn's Plug'n'Play keeps packages where the compiler can't read them, which is said at once. */
async function checkPlugAndPlay(): Promise<void> {
	const settings = registrySettings(registry);
	const directory = project("plug and play", {
		...settings,
		".yarnrc.yml": settings[".yarnrc.yml"]!.replace("node-modules", "pnp"),
		"package.json": '{ "name": "smoke", "version": "1.0.0", "private": true }\n',
		"yarn.lock": "",
		"main.mts": 'console.log("never");\n',
	});
	const yarn = async (...args: ReadonlyArray<string>) =>
		await command("yarn", args, { cwd: directory, env: environment("plug and play") });
	await yarn("add", "--dev", version);
	await assert.rejects(yarn("maligator", "run", "main.mts"), ({ message }: Error) => {
		assert.match(message, /^error: .*Plug'n'Play, so set "nodeLinker: node-modules" /m);
		return true;
	});
}

/** A machine without a compiler builds C code for Linux with the one that `ffi setup` gets. */
async function checkLibrarySetup(): Promise<void> {
	const cli = launcherOf(await installed());
	const directory = project("c library", {
		...registrySettings(registry),
		"package.json":
			'{ "name": "smoke", "type": "module", "packageManager": "npm@11.0.0" }\n',
		"maligator.build.ts":
			'export default { entry: "main.mts", ffi: { gauge: { contract: "gauge.ffi.ts" } } };\n',
		"gauge.ffi.ts":
			'export default { headers: ["gauge.h"], find: [{ includeDirs: ["."], sources: ["gauge.c"] }] };\n',
		"gauge.h": "int gauge_read(void);\n",
		"gauge.c": '#include "gauge.h"\nint gauge_read(void) { return 42; }\n',
		"main.mts":
			'import { gauge_read } from "maligator:ffi/gauge";\nconsole.log(gauge_read());\n',
	});
	const target = isLinuxPackTarget(host) ? host : "aarch64-unknown-linux-gnu";
	const maligator = async (...args: ReadonlyArray<string>) =>
		(
			await command(cli, args, {
				cwd: directory,
				env: environment("c library", target === host ? { PATH: nodeOnly } : {}),
			})
		).stdout;
	const build = async () => (await maligator("build", "--target", target)).trim();
	await assert.rejects(build(), ({ message }: Error) => {
		assert.match(message, /^error: .*run 'maligator ffi setup' to download it$/m);
		return true;
	});
	assert.match(await maligator("ffi", "setup"), /^Installed: /m);
	const executable = await build();
	if (target === host)
		assert.equal((await command(executable, [], { cwd: root, env: {} })).stdout, "42\n");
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
	await maligator("build", "--production", "--artifact", path.join(root, "artifact"));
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

/**
 * One project and one cache serve the release that npm has now, this one, and the
 * published one again, as when somebody upgrades and goes back.
 */
async function checkPublishedRelease(): Promise<void> {
	const directory = project("back and forth", {
		"package.json": '{ "name": "smoke", "private": true, "type": "module" }\n',
		"src/main.ts":
			'import { greet } from "./greet.ts";\nconsole.log(greet("Maligator"));\n',
		"src/greet.ts": "export const greet = (name: string) => `Hello, ${name}`;\n",
		"src/greet.test.ts": `import { expect, test } from "maligator:test";
import { greet } from "./greet.ts";
test("greets", () => expect(greet("you")).toBe("Hello, you"));
`,
	});
	const env = environment("back and forth");
	const published = [`${LAUNCHER_PACKAGE}@alpha`, "https://registry.npmjs.org/"] as const;
	for (const [name, source] of [published, [version, registry.url], published] as const) {
		// Both releases can have one version number, which npm would take for installed.
		rmSync(path.join(directory, "node_modules"), { recursive: true, force: true });
		await command(
			"npm",
			["install", "--no-save", "--no-package-lock", "--registry", source, name],
			{ cwd: directory, env },
		);
		const maligator = async (...args: ReadonlyArray<string>) =>
			(await command(launcherOf(directory), args, { cwd: directory, env })).stdout;
		assert.equal(await maligator("run", "src/main.ts"), "Hello, Maligator\n");
		assert.match(await maligator("test"), /^1 passed, 0 failed/m);
		await maligator("build", "src/main.ts", "--production");
		await maligator("cache", "prune");
		assert.equal(await maligator("run", "src/main.ts"), "Hello, Maligator\n");
	}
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
			env: environment(name, { [SOURCE_ROOT_OVERRIDE]: RELEASED_SOURCE_ROOT, PATH: "" }),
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

/** The tests of an installed CLI, which build with the packed files instead of a staged build. */
async function checkBuilds(): Promise<void> {
	await command(
		"npm",
		["run", "test:unit:full-only", "--", "tests/poc/installed-cli.test.ts"],
		{
			cwd: repositoryRoot,
			env: { ...process.env, MALIGATOR_TEST_CLI: executableOf(await installed()) },
		},
	);
}

const oldest = values["oldest-node"];
const checks: ReadonlyArray<NamedCheck> = [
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
				[
					`adds the runtime of another machine in a workspace of ${manager.name}`,
					() => checkOtherTargets(manager, "packages/app"),
				],
			] as const,
	),
	["says what to do under Yarn's Plug'n'Play", checkPlugAndPlay],
	["compiles a C library with the compiler that it downloads", checkLibrarySetup],
	["runs from the archive without a PATH", checkArchive],
	["shares a project and a cache with the published release", checkPublishedRelease],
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
	["passes the tests of an installed CLI", checkBuilds],
	...(oldest === undefined
		? []
		: [
				[
					"starts, stops and restarts programs on the oldest Node.js",
					async () =>
						await checkCommands([
							...["--cli", launcherOf(await installed()), "--node", oldest],
							...[
								"runs without",
								"becomes",
								"interrupt",
								"terminal",
								"in dev",
								"in watch",
								"leaves no",
							]
								.map((part) => ["--only", part])
								.flat(),
						]),
				] as const,
			]),
];

try {
	assert.equal(manifest.version, MALIGATOR_VERSION);
	await runNamedChecks(checks, values.only);
} finally {
	await registry.close();
	// The CLI trims its cache in a process that outlives the command.
	rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
