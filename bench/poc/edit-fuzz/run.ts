import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { captureRunManifest, repositoryRoot } from "../manifest.ts";
import { resolvePack } from "../scaling/harness.ts";
import { EDIT_CLASSES, editClass } from "./classes.ts";
import { INPUTS, replayReproducer, runLane } from "./lane.ts";
import type { LaneReport } from "./lane.ts";

const usage = `usage: node bench/poc/edit-fuzz/run.ts [options]
       node bench/poc/edit-fuzz/run.ts --replay <reproducer directory> [--pack <pack.json>]

Applies seeded edits to a generated program and checks after each one that a watch
session, a restarted CLI and a clean build all behave like Node, report the same
diagnostics, and that the restarted build is byte-identical to the clean one. Stops
at the first divergence and writes a reproducer next to report.json.

  --seed <n>          seed of the program and the edits (default 42)
  --steps <n>         edits after the initial build (default 200)
  --classes <a,b>     edit classes to draw from (default all):
                      ${EDIT_CLASSES.map((entry) => entry.name).join(", ")}
  --no-resolution     leave out the classes that need real-path resolution
  --until-covered     continue past --steps until every class ran once
  --commonjs          make every third module a CommonJS module
  --worker            start a worker that shares a module with the program
  --minutes <n>       stop starting new edits after this long
  --pack <pack.json>  prepared runtime pack (default: $MALIGATOR_DRIVER_PACK, else prepared now)
  --out <dir>         run directory (default .cache/edit-fuzz/<time>-seed<n>)
  --keep-work         keep the program, stores and executables after a clean run
  --replay <dir>      replay a reproducer's single step on its before/ program
  --stale-control <n> put the restart executable from before step n back after its
                      build; the run must then stop at step n (checks the lane)`;

const { values } = parseArgs({
	options: {
		seed: { type: "string", default: "42" },
		steps: { type: "string", default: "200" },
		classes: { type: "string" },
		"no-resolution": { type: "boolean", default: false },
		"until-covered": { type: "boolean", default: false },
		commonjs: { type: "boolean", default: false },
		worker: { type: "boolean", default: false },
		minutes: { type: "string" },
		pack: { type: "string" },
		out: { type: "string" },
		"keep-work": { type: "boolean", default: false },
		replay: { type: "string" },
		"stale-control": { type: "string" },
		help: { type: "boolean", short: "h" },
	},
});

function integer(name: string, value: string): number {
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0)
		throw new Error(
			`--${name} needs a non-negative integer, got ${JSON.stringify(value)}`,
		);
	return parsed;
}

function summarize(report: LaneReport, file: string): void {
	const summary = report.summary!;
	process.stderr.write(
		`${summary.verdict}: ${summary.steps} steps in ${Math.round(summary.wallMs / 1000)} s, stopped by ${summary.stoppedBy}, ${summary.notes} reuse notes\n`,
	);
	for (const [name, entry] of Object.entries(summary.perClass))
		process.stderr.write(
			`  ${name.padEnd(18)} ${String(entry.steps).padStart(4)} steps, watch ${entry.medians.watchLatencyMs ?? "-"} ms, restart ${entry.medians.restartWallMs ?? "-"} ms, fresh ${entry.medians.freshWallMs ?? "-"} ms\n`,
		);
	if (summary.uncovered.length > 0)
		process.stderr.write(`  not covered: ${summary.uncovered.join(", ")}\n`);
	process.stderr.write(`report: ${file}\n`);
}

async function main(): Promise<number> {
	if (values.help) {
		process.stdout.write(`${usage}\n`);
		return 0;
	}
	const pack = resolvePack(values.pack);
	const classes = (
		values.classes === undefined
			? EDIT_CLASSES
			: values.classes.split(",").map((name) => editClass(name.trim()))
	).filter((entry) => !(values["no-resolution"] && entry.resolution));

	if (values.replay !== undefined) {
		const directory = path.resolve(values.replay);
		const report = await replayReproducer(directory, pack, classes);
		const reproduced = report.summary!.verdict !== "ok";
		summarize(report, path.join(directory, "replay", "report.json"));
		process.stderr.write(
			reproduced
				? "reproduced from the before/ program alone\n"
				: "did not reproduce from the before/ program alone; run its history command\n",
		);
		return reproduced ? 1 : 0;
	}

	const seed = integer("seed", values.seed);
	const steps = integer("steps", values.steps);
	const minutes = values.minutes === undefined ? undefined : Number(values.minutes);
	const directory = path.resolve(
		values.out ??
			path.join(
				repositoryRoot,
				".cache/edit-fuzz",
				`${new Date()
					.toISOString()
					.replaceAll(":", "-")
					.replace(/\.\d+Z$/, "Z")}-seed${seed}`,
			),
	);
	mkdirSync(directory, { recursive: true });
	const manifest = captureRunManifest(
		"edit-fuzz",
		{
			seed,
			steps,
			classes: classes.map((entry) => entry.name),
			commonJS: values.commonjs,
			worker: values.worker,
			minutes,
			inputs: INPUTS,
			evidence: "indicative, compiler on Node.js",
		},
		{ pack },
	);
	const report = await runLane({
		seed,
		steps,
		classes,
		pack,
		directory,
		manifest,
		untilCovered: values["until-covered"],
		commonJS: values.commonjs,
		worker: values.worker,
		keepWork: values["keep-work"],
		...(minutes === undefined ? {} : { minutes }),
		...(values["stale-control"] === undefined
			? {}
			: { staleControl: integer("stale-control", values["stale-control"]) }),
	});
	const reportFile = path.join(directory, "report.json");
	const failed = report.summary!.firstDivergence;
	if (failed?.reproducer) {
		// Whether the two builds of the reproducer suffice, or the run's history matters.
		const replay = await replayReproducer(failed.reproducer, pack, classes, () => {});
		const reproduced = replay.summary!.verdict !== "ok";
		const file = path.join(failed.reproducer, "reproducer.json");
		const recorded = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
		writeFileSync(
			file,
			`${JSON.stringify({ ...recorded, reproducedByReplay: reproduced, replayDivergences: replay.summary!.firstDivergence?.divergences ?? [] }, null, "\t")}\n`,
		);
		process.stderr.write(
			`reproducer ${failed.reproducer} ${reproduced ? "reproduces" : "does not reproduce"} from its before/ program alone\n`,
		);
	}
	summarize(report, reportFile);
	return report.summary!.verdict === "ok" ? 0 : 1;
}

process.exitCode = await main();
