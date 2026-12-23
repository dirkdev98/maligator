import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { repositoryRoot } from "../manifest.ts";
import { digest, writeJson } from "./records.ts";
import type { FrozenWorkload, Recording } from "./records.ts";

export const resultsDirectory = path.join(repositoryRoot, ".cache/poc/native-backends");
const frozenRevision = "72e21fd588e0d1434a7673f385a6e3b365c0afc0";
const branchTest = "tests/compiler/analysis.test.ts";
const compiler = { name: "compiler", entry: "src/driver/cli.ts" };
const express = { name: "express", entry: "tests/fixtures/express-5/app.js" };

export async function scratch<T>(run: (directory: string) => Promise<T>): Promise<T> {
	const directory = realpathSync(
		mkdtempSync(path.join(tmpdir(), "maligator-native-backends-")),
	);
	try {
		return await run(directory);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export function freeze(
	directory: string,
	repository: string,
	selection: "quick" | "full" | "compiler",
): { input: string; identity: Recording["sources"] } {
	const root = path.join(directory, "frozen");
	const input = path.join(directory, "input.json");
	const frozen: Array<FrozenWorkload> = [];
	if (selection !== "quick") {
		mkdirSync(root);
		const archive = path.join(directory, "frozen.tar");
		execFileSync("git", [
			"-C",
			repository,
			"archive",
			"--output",
			archive,
			frozenRevision,
		]);
		execFileSync("tar", ["-xf", archive, "-C", root]);
		rmSync(archive);
		// Package contents come from the frozen lockfile even when a checkout uses a different lock.
		execFileSync("npm", ["ci", "--prefer-offline", "--no-audit", "--no-fund"], {
			cwd: root,
			stdio: ["ignore", "ignore", "inherit"],
		});
		const request = path.join(directory, "discovery.json");
		writeJson(request, selection === "full" ? [compiler, express] : [compiler]);
		execFileSync(
			process.execPath,
			[path.join(import.meta.dirname, "discover.ts"), root, directory, request, input],
			{
				cwd: root,
				env: { ...process.env, MALIGATOR_CACHE_DIR: path.join(directory, "cache") },
				stdio: "inherit",
			},
		);
		frozen.push(...(JSON.parse(readFileSync(input, "utf8")) as Array<FrozenWorkload>));
	}
	if (selection !== "compiler") {
		const test = execFileSync(
			"git",
			["-C", repository, "show", `${frozenRevision}:${branchTest}`],
			{ encoding: "utf8" },
		);
		const repeat = /const FAR = "(g\.a; )"\.repeat\(([\d_]+)\)/u.exec(test);
		const body = /\["one version", `([^`]+\$\{FAR\}[^`]+)`/u.exec(test)?.[1];
		if (repeat === null || body === undefined)
			throw new Error(`${branchTest}: missing far-branch case`);
		const text = body.replace(
			"${FAR}",
			repeat[1]!.repeat(Number(repeat[2]!.replaceAll("_", ""))),
		);
		frozen.push({
			name: "branch",
			entry: "branch.mjs",
			modules: [{ id: "branch.mjs", text, role: "entry", imports: [] }],
		});
	}
	const workloads = Object.fromEntries(
		frozen.map((workload) => [workload.name, digest(JSON.stringify(workload))]),
	);
	writeJson(input, frozen);
	return {
		input,
		identity: {
			revision: frozenRevision,
			workloads,
			digest: digest(JSON.stringify(workloads)),
		},
	};
}

/** A synthetic checkout gives the adapter static imports without modifying the compiler checkout. */
export function adapter(directory: string, checkout: string): string {
	mkdirSync(directory);
	const home = path.join(directory, "bench/poc/native-backends");
	mkdirSync(home, { recursive: true });
	for (const name of ["src", "node_modules"])
		symlinkSync(path.join(checkout, name), path.join(directory, name), "dir");
	copyFileSync(path.join(checkout, "package.json"), path.join(directory, "package.json"));
	const revisionAdapter = path.join(
		checkout,
		"bench/poc/native-backends/compiler-adapter.ts",
	);
	copyFileSync(
		existsSync(revisionAdapter)
			? revisionAdapter
			: path.join(import.meta.dirname, "compiler-adapter.ts"),
		path.join(home, "compiler-adapter.ts"),
	);
	return home;
}

export function buildCounter(directory: string): string {
	if (process.platform !== "darwin" || process.arch !== "arm64")
		throw new Error("retired-instruction measurement requires macOS arm64");
	const addon = path.join(directory, "instructions.node");
	const headers = path.resolve(process.execPath, "../../include/node");
	execFileSync(
		"cc",
		[
			"-O2",
			"-bundle",
			"-undefined",
			"dynamic_lookup",
			"-I",
			headers,
			path.resolve(import.meta.dirname, "../compiler/instructions.c"),
			"-o",
			addon,
		],
		{ stdio: "inherit" },
	);
	return addon;
}

export function runChecked(
	command: string,
	args: ReadonlyArray<string>,
	cwd?: string,
): string {
	const result = spawnSync(command, args, {
		cwd,
		encoding: "utf8",
		maxBuffer: 128 * 1024 * 1024,
	});
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0)
		throw new Error(
			`${command} exited ${result.status ?? result.signal}\n${result.stderr}\n${result.stdout}`,
		);
	return result.stdout;
}

export function prepareNodeWorker(home: string): string {
	const entry = path.join(home, "worker.ts");
	writeFileSync(
		entry,
		`
import { createRequire } from "node:module";
import { compile } from "./compiler-adapter.ts";
const [, , input, options, addon] = process.argv;
const read = addon ? createRequire(import.meta.url)(addon) : undefined;
console.log(JSON.stringify(compile(input, JSON.parse(options), read)));
`,
	);
	return entry;
}

export function repositoryOption(repository?: string): string {
	return path.resolve(
		repository ?? process.env.NATIVE_BACKENDS_REPOSITORY ?? repositoryRoot,
	);
}
