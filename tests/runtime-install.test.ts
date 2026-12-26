import { execFile } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { ensureRuntimePackage } from "../src/runtime-install.ts";
import { findRuntimePackage, runtimePackageManifest } from "../src/runtime-package.ts";
import { writeExecutableFixture } from "./helpers/executable-fixture.ts";

const TARGET = "x86_64-unknown-linux-gnu";
const VERSION = "0.1.0-alpha.99";
const PACKAGE = "@maligator/runtime-linux-x64";

let root = "";
let project = "";
beforeEach(() => {
	root = realpathSync(mkdtempSync(path.join(tmpdir(), "mal-runtime-install-")));
	project = path.join(root, "project");
	mkdirSync(project);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(file: string, contents: string): string {
	const target = path.join(root, file);
	mkdirSync(path.dirname(target), { recursive: true });
	writeFileSync(target, contents);
	return target;
}

/** A package manager on PATH that logs its arguments and installs what `script` says. */
function fakeManager(name: string, script: string): NodeJS.ProcessEnv {
	const bin = path.join(root, "bin");
	mkdirSync(bin, { recursive: true });
	writeExecutableFixture(
		path.join(bin, name),
		`#!/bin/sh\necho "$@" >> "${root}/installs"\n${script}\n`,
	);
	return { PATH: `${bin}:/usr/bin:/bin` };
}

/** Shell that installs the runtime package of `version` into the project it runs in. */
function installs(version: string): string {
	const manifest = JSON.stringify(runtimePackageManifest(version, TARGET, []));
	return `mkdir -p node_modules/${PACKAGE}\necho '${manifest}' > node_modules/${PACKAGE}/runtime.json`;
}

const installed = () =>
	existsSync(path.join(root, "installs"))
		? readFileSync(path.join(root, "installs"), "utf8").trimEnd().split("\n")
		: [];

function ensure(environment: NodeJS.ProcessEnv): Array<string> {
	const reported: Array<string> = [];
	ensureRuntimePackage(
		{
			target: TARGET,
			version: VERSION,
			projectRoot: project,
			environment,
			report: (line) => reported.push(line),
		},
		() => findRuntimePackage(TARGET, VERSION, [project]),
	);
	return reported;
}

test("adds the missing runtime once, and a build that comes in between waits for it", async () => {
	write("project/package.json", "{}");
	write("project/pnpm-lock.yaml", "");
	const half = path.join(project, "node_modules", PACKAGE, "runtime.json");
	const release = path.join(root, "install-release");
	const waiting = path.join(root, "build-waiting");
	const environment = fakeManager(
		"pnpm",
		`mkdir -p node_modules/${PACKAGE}\nprintf '{' > node_modules/${PACKAGE}/runtime.json\ntries=0
while [ ! -e "${release}" ]; do
  [ "$tries" -lt 200 ] || exit 1
  tries=$((tries + 1))
  sleep 0.05
done
${installs(VERSION)}`,
	);
	const build = write(
		"build.ts",
		`import { ensureRuntimePackage } from ${JSON.stringify(path.resolve("src/runtime-install.ts"))};
import { findRuntimePackage } from ${JSON.stringify(path.resolve("src/runtime-package.ts"))};
import { writeFileSync } from "node:fs";
const [owner, waiting] = process.argv.slice(2);
if (owner && waiting) {
  const kill = process.kill;
  process.kill = (pid, signal) => {
    const alive = kill(pid, signal);
    if (pid === Number(owner) && signal === 0) writeFileSync(waiting, "");
    return alive;
  };
}
ensureRuntimePackage(
	{ target: "${TARGET}", version: "${VERSION}", projectRoot: process.cwd(), environment: process.env, report() {} },
	() => findRuntimePackage("${TARGET}", "${VERSION}", [process.cwd()]),
);
`,
	);
	const start = (...args: Array<string>) =>
		promisify(execFile)(process.execPath, [build, ...args], {
			cwd: project,
			env: { ...environment, MALIGATOR_CACHE_DIR: path.join(root, "cache") },
			timeout: 15_000,
		});
	const first = start();
	const pending: Array<Promise<unknown>> = [first];
	void first.catch(() => {});
	try {
		await expect.poll(() => existsSync(half), { timeout: 4_000 }).toBe(true);
		const second = start(String(first.child.pid), waiting);
		void second.catch(() => {});
		pending.push(second);
		await expect.poll(() => existsSync(waiting), { timeout: 4_000 }).toBe(true);
	} catch (error) {
		writeFileSync(release, "");
		await Promise.allSettled(pending);
		throw error;
	}
	writeFileSync(release, "");
	await Promise.all(pending);
	expect(installed()).toEqual([
		`add --save-dev --save-exact --ignore-scripts ${PACKAGE}@${VERSION}`,
	]);
});

test("replaces the runtime of another release", () => {
	write("project/package.json", "{}");
	write("project/package-lock.json", "{}");
	write(
		`project/node_modules/${PACKAGE}/runtime.json`,
		JSON.stringify(runtimePackageManifest("0.1.0-alpha.98", TARGET, [])),
	);
	ensure(fakeManager("npm", installs(VERSION)));
	expect(findRuntimePackage(TARGET, VERSION, [project]).found?.manifest.version).toBe(
		VERSION,
	);
});

test("starts no package manager in a project that has the runtime", () => {
	write("package.json", "{}");
	write(
		`node_modules/${PACKAGE}/runtime.json`,
		JSON.stringify(runtimePackageManifest(VERSION, TARGET, [])),
	);
	ensure(fakeManager("npm", ""));
	expect(installed()).toEqual([]);
});

test("prints the command instead of changing the project in CI", () => {
	write("project/package.json", "{}");
	write("project/package-lock.json", "{}");
	const environment = { ...fakeManager("npm", installs(VERSION)), CI: "true" };
	expect(() => ensure(environment)).toThrow(
		`run 'npm install --save-dev --save-exact --ignore-scripts --include=dev ${PACKAGE}@${VERSION}'`,
	);
	expect(installed()).toEqual([]);
});

test.each<{ name: string; files: Record<string, string>; advice: string | RegExp }>([
	{
		name: "without a package.json",
		files: {},
		advice: /\{\s*"type"\s*:\s*"module"\s*\}/,
	},
	{
		name: "that no package manager installed yet",
		files: { "package.json": "{}" },
		advice: `run 'npm install --save-dev --save-exact --ignore-scripts --include=dev ${PACKAGE}@${VERSION}'`,
	},
	{
		name: "with the lockfiles of two package managers",
		files: { "package.json": "{}", "package-lock.json": "{}", "bun.lock": "" },
		advice: /(?=.*\bpackage-lock\.json\b)(?=.*\bbun\.lock\b)(?=.*\bset "packageManager")/,
	},
	{
		name: "under Yarn's Plug'n'Play",
		files: { "package.json": '{ "packageManager": "yarn@4.9.0" }', ".pnp.cjs": "" },
		advice: "nodeLinker",
	},
])("leaves a project $name alone and says what to do", ({ files, advice }) => {
	for (const [file, contents] of Object.entries(files))
		write(`project/${file}`, contents);
	expect(() => ensure(fakeManager("npm", installs(VERSION)))).toThrow(advice);
	expect(installed()).toEqual([]);
});

test("names the command that failed", () => {
	write("project/package.json", "{}");
	write("project/package-lock.json", "{}");
	expect(() => ensure(fakeManager("npm", "exit 1"))).toThrow(
		`'npm install --save-dev --save-exact --ignore-scripts --include=dev ${PACKAGE}@${VERSION}' failed`,
	);
});
