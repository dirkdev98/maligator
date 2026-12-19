/**
 * The capture-slot sequence against the legacy compiler's own caches. Editing `f` can
 * shrink its owner's capture vector and move the slot that the unchanged `g` reads, so a
 * cache that reuses `g` with an embedded slot prints a wrong second value. Each step
 * builds in a new process against one shared cache and project, with Node as the oracle.
 * Expected: `9 70`, `7 70`, `9 70`.
 *
 * This is a correctness control, not a timing control: the cold first build uses the
 * default native job count. It says nothing about whether the legacy compiler actually
 * compacted the slot; that needs the new compiler's own instrumentation.
 *
 *   node bench/poc/controls/capture-slot.ts [--modes=development,production] [--tree=<legacy export>]
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { captureRunManifest, repositoryRoot, writeResult } from "../manifest.ts";
import { runCommand, selectionFlag, withOutputTails } from "./command.ts";
import { legacyRevision, legacyTreeFlag } from "./legacy-tree.ts";

const modes = selectionFlag("modes", ["development", "production"] as const);
const tree = legacyTreeFlag();
const scratch = path.join(repositoryRoot, ".cache", "poc", "legacy", "capture-slot");

const pair = (body: string) => `export function pair(a, c) {
  const f = () => ${body}
  const g = () => c * 10
  return [f, g]
}
`;
// `pair` lives in its own module so both closures escape through a module boundary.
const main = `import { pair } from "./pair.js"
const [f, g] = pair(2, 7)
console.log(f(), g())
`;
const steps = [
	{ label: "seed", body: "a + c", expected: "9 70\n" },
	{ label: "edit f", body: "(false ? a : 0) + c", expected: "7 70\n" },
	{ label: "restore f", body: "a + c", expected: "9 70\n" },
];

// Development fragments and the frontend cache are where a stale slot could survive.
const reuseLine =
	/^(\s+(Frontend cache|Development fragments|Module parses|Runtime cache|Binary cache).*|\[\+[^\]]+\] .*cache.*)$/;

const results = [];
for (const mode of modes) {
	const root = path.join(scratch, mode);
	rmSync(root, { recursive: true, force: true });
	const project = path.join(root, "project");
	mkdirSync(project, { recursive: true });
	writeFileSync(path.join(project, "package.json"), '{ "type": "module" }\n');
	writeFileSync(path.join(project, "main.js"), main);
	const env = {
		MALIGATOR_CACHE_DIR: path.join(root, "cache"),
		MALIGATOR_CACHE_MAINTENANCE: "off",
	};
	try {
		const runs = steps.map((step) => {
			writeFileSync(path.join(project, "pair.js"), pair(step.body));
			const oracle = runCommand(`node ${step.label}`, [process.execPath, "main.js"], {
				cwd: project,
			});
			const build = runCommand(
				`legacy build ${mode} ${step.label}`,
				[
					"/usr/bin/nice",
					"-n",
					"15",
					process.execPath,
					path.join(tree, "src", "index.ts"),
					"build",
					"main.js",
					"--verbose",
					...(mode === "production" ? ["--production"] : []),
				],
				{ cwd: project, env, keepOutput: 256 * 1024 * 1024 },
			);
			const executable = build.stdout.trim().split("\n").at(-1);
			const run =
				build.status === 0 && executable !== undefined
					? runCommand(`executable ${step.label}`, [executable], { cwd: project })
					: undefined;
			return {
				step: step.label,
				source: pair(step.body),
				expected: step.expected,
				node: { status: oracle.status, stdout: oracle.stdout },
				build: withOutputTails(build, 8 * 1024),
				reuse: build.stderr.split("\n").filter((line) => reuseLine.test(line)),
				executable: run && {
					status: run.status,
					stdout: run.stdout,
					stderr: run.stderr.slice(0, 2000),
				},
				matches:
					oracle.stdout === step.expected &&
					run?.status === 0 &&
					run.stdout === step.expected,
			};
		});
		results.push({ mode, runs, passed: runs.every((run) => run.matches) });
		process.stdout.write(
			`${mode}: ${runs.map((run) => `${run.step} -> ${JSON.stringify(run.executable?.stdout ?? `build exit ${String(run.build.status)}`)}`).join(", ")}\n`,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}
const jobEnvironment = Object.fromEntries(
	["MALIGATOR_WORKERS", "MAL_BUILD_JOBS", "CARGO_BUILD_JOBS"].flatMap((name) =>
		process.env[name] === undefined ? [] : [[name, process.env[name]]],
	),
);
const manifest = captureRunManifest("legacy-capture-slot", {
	legacyRevision,
	modes,
	jobEnvironment,
});
writeResult(manifest, { results });
process.exitCode = results.every((result) => result.passed) ? 0 : 1;
