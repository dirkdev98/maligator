import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import * as path from "node:path";
import { ProductionFeedback } from "../src/feedback/production.ts";

/**
 * Records the feedback file release builds of the native CLI read through
 * `build --production --feedback`: one development run of
 * `cli-feedback-workload.mts` compiling these real programs, so the frontend, Core
 * optimization and native lowering all run on representative input.
 */
const TRAINING_INPUTS = [
	"bench/http/express-in-process.cjs",
	"bench/javascript-v2.mjs",
	"src/build-config.ts",
];
const WORKLOAD = "scripts/cli-feedback-workload.mts";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

function outputPath(args: Array<string>): string {
	if (args.length === 0)
		return path.join(repositoryRoot, ".cache/cli-feedback/cli.feedback.json");
	if (args.length === 2 && args[0] === "--out") return path.resolve(args[1]!);
	throw new Error("usage: npm run release:train-feedback -- [--out <file>]");
}

const output = outputPath(process.argv.slice(2));
mkdirSync(path.dirname(output), { recursive: true });
// A recording replaces only its own unit, so a fresh file keeps units of older
// workloads from outliving this training set.
rmSync(output, { force: true });

const startedAt = performance.now();
const run = spawnSync(
	process.execPath,
	[
		// The development build of the workload compiles the whole compiler graph.
		"--max-old-space-size=8192",
		path.join(repositoryRoot, "src/index.ts"),
		"run",
		WORKLOAD,
		"--feedback",
		output,
		"--",
		...TRAINING_INPUTS,
	],
	{ cwd: repositoryRoot, stdio: "inherit" },
);
if (run.status !== 0)
	throw new Error(
		`the training run failed with ${run.signal ?? `exit code ${run.status}`}`,
	);
// The CLI reports a failed recording as a warning and leaves the file absent.
if (!existsSync(output))
	throw new Error(`the training run recorded no feedback in ${output}`);
// The recording must load as release builds read it.
ProductionFeedback.read(output, repositoryRoot);
console.log(
	`CLI feedback ready: ${output} in ${Math.round((performance.now() - startedAt) / 1000)}s`,
);
