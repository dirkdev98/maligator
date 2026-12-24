/**
 * Works with the packed files of a release on a machine that has nothing else: the
 * archive with an empty PATH, and the npm package with only Node.js on it. Linux runs in
 * a container with the oldest supported glibc and no network, compiler or linker, where
 * every program that starts and every file that opens has to be one of those below.
 * macOS runs in a sandbox that can't reach the network, start other programs or read
 * Xcode.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import type { PackTarget } from "../src/driver/pack.ts";
import { nativeRustTarget } from "../src/toolchain.ts";
import { MALIGATOR_VERSION } from "../src/version.ts";
import {
	command,
	machine,
	registrySettings,
	serveRelease,
} from "./release-installation.ts";
import { LAUNCHER_PACKAGE } from "./release-packages.ts";
import { releaseArchiveName } from "./release.ts";
import type { ReleaseManifest } from "./release.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");
const { values } = parseArgs({
	options: {
		packs: { type: "string", default: path.join(repositoryRoot, "dist/release/packs") },
		/** Another target than this host's, for a container that Docker can run. */
		target: { type: "string" },
		/** A Node.js for that target. */
		node: { type: "string", default: process.execPath },
	},
});
const packs = path.resolve(values.packs);
const target = (values.target ??
	nativeRustTarget(process.platform, process.arch)) as PackTarget;

/** Debian 11 has glibc 2.31. It gets strace on top, and the library that Node.js needs. */
const IMAGE = `FROM debian:11-slim@sha256:e5b6442dd2e9684cf5e87d8338b5968f3b348636fc0be6d7850a381e3731a2bd
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 strace
`;

/** What a program on Linux reads of the system itself, whoever built it. */
const SYSTEM_FILES = [
	// The loader, and the parts of glibc that a program links.
	/^\/etc\/ld\.so\.cache$/,
	/^(?:\/usr)?\/lib\/[^/]+\/(?:ld|lib(?:c|dl|m|pthread|resolv|rt|util))[-.\d]*\.so/,
	// Its own process, and how much memory and how many processors there are.
	/^\/proc\/(?:self|\d+)\//,
	/^\/proc\/(?:meminfo|stat|cpuinfo|version_signature)$/,
	// Tells a process of before a restart from one that has its id now.
	/^\/proc\/sys\/kernel\/random\/boot_id$/,
	/^\/sys\/(?:fs\/cgroup|devices\/system\/cpu)\//,
	/^\/dev\/(?:null|urandom|tty)$/,
];

interface Installation {
	readonly name: string;
	/** Its directory in the work directory. */
	readonly directory: string;
	readonly cli: string;
	/** Directories on PATH, in the work directory. */
	readonly path: ReadonlyArray<string>;
	/** Programs of the system that start it. */
	readonly starts: ReadonlyArray<string>;
	/** Files of the system that only its launcher opens. */
	readonly opens: ReadonlyArray<RegExp>;
}

/** Room for a project and none for its executable, which takes a few megabytes. */
const SMALL_DISK_KB = 1024;

/** Detaches the maintenance of the cache from a CLI that becomes the application. */
const SHELL = "/bin/sh";

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "maligator-clean-")));

async function installations(): Promise<ReadonlyArray<Installation>> {
	const manifest = JSON.parse(
		readFileSync(path.join(packs, "packages.json"), "utf8"),
	) as ReleaseManifest;
	const name = releaseArchiveName(MALIGATOR_VERSION, target);
	mkdirSync(path.join(root, "archive"));
	execFileSync("tar", [
		"-xzf",
		path.join(packs, `${name}.tar.gz`),
		"-C",
		path.join(root, "archive"),
	]);

	const project = path.join(root, "npm");
	mkdirSync(project);
	const registry = await serveRelease(packs, manifest, root);
	try {
		for (const [file, text] of Object.entries({
			...registrySettings(registry),
			"package.json": '{ "name": "clean", "private": true, "type": "module" }\n',
		}))
			writeFileSync(path.join(project, file), text);
		const [cpu, , system] = target.split("-");
		await command(
			"npm",
			[
				"install",
				"--save-dev",
				"--ignore-scripts",
				`--os=${system === "darwin" ? "darwin" : "linux"}`,
				`--cpu=${cpu === "x86_64" ? "x64" : "arm64"}`,
				...(system === "darwin" ? [] : ["--libc=glibc"]),
				`${LAUNCHER_PACKAGE}@${MALIGATOR_VERSION}`,
			],
			{ cwd: project, env: machine(path.join(root, "setup")) },
		);
	} finally {
		await registry.close();
	}
	mkdirSync(path.join(root, "node"));
	copyFileSync(values.node, path.join(root, "node/node"));
	return [
		{
			name: "archive",
			directory: `archive/${name}`,
			cli: `archive/${name}/bin/maligator`,
			path: [],
			starts: [SHELL],
			opens: [],
		},
		{
			name: "npm",
			directory: "npm/node_modules",
			cli: "npm/node_modules/.bin/maligator",
			path: ["node"],
			starts: [SHELL, "/usr/bin/env"],
			// Node.js.
			opens: [/^(?:\/usr)?\/lib\/[^/]+\/lib(?:atomic|gcc_s|stdc\+\+)\.so/],
		},
	];
}

/** Writes the command that runs a CLI under `watch` with nothing in its environment. */
function writeLauncher(
	installation: Installation,
	base: string,
	watch: ReadonlyArray<string>,
	environment: Readonly<Record<string, string>> = {},
): string {
	const home = `${base}/${installation.name}-home`;
	mkdirSync(path.join(root, `${installation.name}-home/tmp`), { recursive: true });
	const variables = {
		HOME: home,
		TMPDIR: `${home}/tmp`,
		PATH: installation.path.map((entry) => `${base}/${entry}`).join(":"),
		...environment,
	};
	const file = `launch-${installation.name}`;
	writeFileSync(
		path.join(root, file),
		`#!/bin/sh
exec /usr/bin/env -i ${Object.entries(variables)
			.map(([name, value]) => `${name}='${value}'`)
			.join(" ")} ${watch.join(" ")} '${base}/${installation.cli}' "$@"
`,
		{ mode: 0o755 },
	);
	return `${base}/${file}`;
}

function checkOnLinux(installation: Installation): void {
	const image = "maligator-clean-machine";
	const platform = `linux/${target.startsWith("x86_64") ? "amd64" : "arm64"}`;
	execFileSync(
		"docker",
		["build", "--quiet", "--platform", platform, "--tag", image, "-"],
		{
			input: IMAGE,
			stdio: ["pipe", "ignore", "inherit"],
		},
	);
	const traces = path.join(root, `${installation.name}-traces`);
	mkdirSync(traces);
	const launcher = writeLauncher(installation, "/work", [
		"/usr/bin/strace -f -y -qq -s 4096 -e signal=none",
		"-e trace=execve,execveat,open,openat,creat",
		`-o /work/${installation.name}-traces/$$`,
	]);
	execFileSync(
		"docker",
		[
			"run",
			"--rm",
			"--init",
			...["--network", "none", "--platform", platform],
			...["--user", `${process.getuid!()}:${process.getgid!()}`],
			...["--volume", `${root}:/work`],
			...["--tmpfs", `/small:size=${SMALL_DISK_KB}k,mode=1777`],
			image,
			"/bin/sh",
			"/work/session.sh",
			`/work/${installation.name}-project`,
			launcher,
			"/small",
		],
		{ stdio: ["ignore", "inherit", "inherit"] },
	);
	const own = (file: string) => /^\/(?:work|small)(?:\/|$)/.test(file);
	const seen = { started: new Set<string>(), opened: new Set<string>() };
	for (const trace of readdirSync(traces))
		for (const line of readFileSync(path.join(traces, trace), "utf8").split("\n")) {
			const started = /\bexecve(?:at)?\(.*?"([^"]+)"/.exec(line)?.[1];
			if (started !== undefined) seen.started.add(started);
			// The path of the descriptor, which a relative name doesn't give.
			const opened = /= \d+<([^>]+)>$/.exec(line)?.[1];
			if (opened !== undefined) seen.opened.add(opened);
		}
	assert.ok(seen.started.size > 0 && seen.opened.size > 0, "the traces are empty");
	assert.deepEqual(
		[...seen.started].filter((file) => !own(file) && !installation.starts.includes(file)),
		[],
		"programs started that the installation doesn't have",
	);
	assert.deepEqual(
		[...seen.opened].filter(
			(file) =>
				!own(file) &&
				![...SYSTEM_FILES, ...installation.opens].some((pattern) => pattern.test(file)),
		),
		[],
		"files opened that the installation doesn't have",
	);
	console.log(
		`${seen.started.size} programs started and ${seen.opened.size} files opened, all accounted for`,
	);
}

function checkOnMacOs(installation: Installation): void {
	const profile = path.join(root, "clean.sb");
	const quoted = (file: string) => JSON.stringify(file);
	writeFileSync(
		profile,
		`(version 1)
(allow default)
(deny network*)
(deny file-read*
	(regex #"^/Applications/Xcode")
	(subpath "/Library/Developer")
	(subpath ${quoted(repositoryRoot)}))
(deny process-exec*)
(allow process-exec*
	(subpath ${quoted(root)})
	${installation.starts.map((file) => `(literal ${quoted(file)})`).join(" ")})
`,
	);
	mkdirSync(path.join(root, "no-developer"), { recursive: true });
	const launcher = writeLauncher(
		installation,
		root,
		["/usr/bin/sandbox-exec", "-f", `'${profile}'`],
		{ DEVELOPER_DIR: path.join(root, "no-developer") },
	);
	const small = path.join(root, `${installation.name}-small`);
	const image = `${small}.dmg`;
	execFileSync("hdiutil", [
		...["create", "-quiet", "-size", `${SMALL_DISK_KB}k`, "-fs", "HFS+"],
		image,
	]);
	mkdirSync(small);
	execFileSync("hdiutil", [
		...["attach", "-quiet", "-nobrowse", "-mountpoint", small],
		image,
	]);
	try {
		execFileSync(
			"/bin/sh",
			[
				path.join(root, "session.sh"),
				path.join(root, `${installation.name}-project`),
				launcher,
				small,
			],
			{ stdio: ["ignore", "inherit", "inherit"] },
		);
	} finally {
		execFileSync("hdiutil", ["detach", "-quiet", "-force", small]);
	}
}

try {
	copyFileSync(
		path.join(import.meta.dirname, "clean-machine-session.sh"),
		path.join(root, "session.sh"),
	);
	for (const installation of await installations()) {
		const startedAt = performance.now();
		if (target === "aarch64-apple-darwin") checkOnMacOs(installation);
		else checkOnLinux(installation);
		const left = readdirSync(path.join(root, `${installation.name}-home/tmp`));
		assert.deepEqual(left, [], "temporary files are left behind");
		console.log(
			`ok   the ${installation.name === "npm" ? "npm package" : "archive"} works on a clean machine (${((performance.now() - startedAt) / 1000).toFixed(1)} s)`,
		);
	}
} finally {
	// Maintenance of the cache may still be writing.
	rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
