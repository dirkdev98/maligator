import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, expect, test } from "vitest";
import { resolveBuildConfig } from "../src/build-config.ts";
import {
	BuildCompilationSession,
	compileBuildFrontend,
} from "../src/build-frontend-cache.ts";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";

const temporaryDirectories: Array<string> = [];
const buildJobs = process.env.MAL_BUILD_JOBS;

afterEach(() => {
	for (const directory of temporaryDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
	if (buildJobs === undefined) delete process.env.MAL_BUILD_JOBS;
	else process.env.MAL_BUILD_JOBS = buildJobs;
});

function write(file: string, source: string): void {
	mkdirSync(path.dirname(file), { recursive: true });
	writeFileSync(file, source);
}

const packages = ["alpha", "beta", "gamma"];

/**
 * A project importing three independent packages, so its dependencies compile as
 * three images, and a worker command that logs each start before running the CLI.
 * `beforeWorker` runs in the worker's shell first.
 */
function project(beforeWorker = "") {
	const root = mkdtempSync(path.join(tmpdir(), "maligator-dependency-workers-"));
	temporaryDirectories.push(root);
	write(path.join(root, "package.json"), `{"type":"module"}\n`);
	for (const name of packages) {
		const directory = path.join(root, "node_modules", name);
		write(
			path.join(directory, "package.json"),
			`{"type":"module","exports":"./index.mjs"}\n`,
		);
		write(path.join(directory, "index.mjs"), `export const ${name} = "${name}";\n`);
	}
	const entrypoint = path.join(root, "entry.mjs");
	write(
		entrypoint,
		`${packages.map((name) => `import { ${name} } from "${name}";\n`).join("")}console.log(${packages.join(", ")});\n`,
	);
	const starts = path.join(root, "worker-starts.log");
	const workerScript = path.join(root, "worker.sh");
	write(
		workerScript,
		`#!/bin/sh\necho started >> '${starts}'\n${beforeWorker}\nexec '${process.execPath}' '${path.resolve("src/index.ts")}' "$@"\n`,
	);
	chmodSync(workerScript, 0o755);
	const compile = () =>
		compileBuildFrontend({
			entrypoint,
			config: resolveBuildConfig({}),
			stripTypes: stripCompactTypes,
			stripperIdentity: "dependency-fragment-workers-test",
			cacheDirectory: path.join(root, "cache"),
			session: new BuildCompilationSession(),
			optimization: "development",
			relocatable: true,
			dependencyWorker: { tool: workerScript, args: [] },
		});
	const workerStarts = () => readFileSync(starts, "utf-8").split("\n").length - 1;
	return { compile, workerStarts };
}

test("one worker process compiles every missing dependency image of its lane", () => {
	process.env.MAL_BUILD_JOBS = "1";
	const { compile, workerStarts } = project();

	const compiled = compile();

	expect(compiled.fragmentArtifacts).toEqual({ hits: 0, misses: packages.length + 1 });
	expect(workerStarts()).toBe(1);
}, 120_000);

test("a dependency image that fails in a shared worker fails the build with its diagnostics", () => {
	process.env.MAL_BUILD_JOBS = "2";
	// The source changes after the coordinator planned the images, as an edit
	// racing the build would, so only the worker that claims `beta` fails.
	const { compile } = project(
		`printf 'export const beta = ;\\n' > "$(dirname "$0")/node_modules/beta/index.mjs"`,
	);

	expect(compile).toThrow(/node_modules\/beta\/index\.mjs:1:\d+: Unexpected token/);
}, 120_000);
