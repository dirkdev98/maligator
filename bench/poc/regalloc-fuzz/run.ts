import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { prepareRunner } from "../../../src/runtime-pack/runner.ts";
import { captureRunManifest, repositoryRoot } from "../manifest.ts";
import { resolvePack } from "../scaling/harness.ts";
import { Differential, MODES, modesOf } from "./differential.ts";
import type { Verdict } from "./differential.ts";
import { generate, render, SIZES } from "./program.ts";
import type { Program, Size } from "./program.ts";
import { reduce } from "./reduce.ts";

const usage = `usage: node bench/poc/regalloc-fuzz/run.ts [options]

Generates seeded random programs and checks that executables with allocated registers,
spill-only and narrow executables and portable images print what Node prints and exit
alike. A mismatch is reduced while it persists; the run directory keeps its
seed, the original and reduced programs and their verdicts.

  --seed <n>             first seed (default 1)
  --count <n>            programs, one per seed from --seed (default 100)
  --size <size>          ${SIZES.join(", ")}, or mixed to cycle them by seed (default mixed)
  --modes <a,b>          modes to build, of ${MODES.join(",")}
                         (default every mode the pack builds; narrow needs an arm64 pack)
  --gc-stress <n>        MAL_GC_STRESS of an extra compiled run of the first input;
                         0 skips it (default 1)
  --reduce-minutes <n>   time to reduce each mismatch; 0 keeps it unreduced (default 10)
  --print                print the program of --seed and --size, then exit
  --pack <pack.json>     prepared runtime pack (default: $MALIGATOR_DRIVER_PACK, else prepared now)
  --out <dir>            run directory (default .cache/regalloc-fuzz/<time>)`;

const { values } = parseArgs({
	options: {
		seed: { type: "string", default: "1" },
		count: { type: "string", default: "100" },
		size: { type: "string", default: "mixed" },
		modes: { type: "string" },
		"gc-stress": { type: "string", default: "1" },
		"reduce-minutes": { type: "string", default: "10" },
		print: { type: "boolean", default: false },
		pack: { type: "string" },
		out: { type: "string" },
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

function sizeOf(seed: number): Size {
	if (values.size === "mixed") return SIZES[seed % SIZES.length]!;
	const size = SIZES.find((entry) => entry === values.size);
	if (size === undefined) throw new Error(`--size takes ${SIZES.join(", ")} or mixed`);
	return size;
}

function describe(verdict: Verdict): string {
	return verdict.invalid ? "node-failed" : verdict.signature.join(",") || "ok";
}

function writeJson(file: string, value: unknown): void {
	writeFileSync(file, `${JSON.stringify(value, null, "\t")}\n`);
}

async function main(): Promise<number> {
	if (values.help) {
		process.stdout.write(`${usage}\n`);
		return 0;
	}
	const first = integer("seed", values.seed);
	if (values.print) {
		process.stdout.write(render(generate(first, sizeOf(first))));
		return 0;
	}
	const count = integer("count", values.count);
	const gcStress = integer("gc-stress", values["gc-stress"]);
	const reduceMinutes = Number(values["reduce-minutes"]);
	const chosen = values.modes?.split(",").map((name) => {
		const mode = MODES.find((entry) => entry === name.trim());
		if (mode === undefined) throw new Error(`--modes takes ${MODES.join(", ")}`);
		return mode;
	});
	const pack = resolvePack(values.pack);
	const modes = chosen ?? modesOf(pack);
	const runner = prepareRunner(pack);
	const directory = path.resolve(
		values.out ??
			path.join(
				repositoryRoot,
				".cache/regalloc-fuzz",
				`${new Date()
					.toISOString()
					.replaceAll(":", "-")
					.replace(/\.\d+Z$/, "Z")}-seed${first}`,
			),
	);
	mkdirSync(directory, { recursive: true });
	writeJson(
		path.join(directory, "manifest.json"),
		captureRunManifest(
			"regalloc-fuzz",
			{
				first,
				count,
				size: values.size,
				modes,
				gcStress,
				evidence: "indicative, compiler on Node.js",
			},
			{ pack },
		),
	);
	const scratch = path.join(directory, "work");
	const differential = new Differential({
		pack,
		runner,
		directory: scratch,
		modes,
		gcStress,
	});
	const results: Array<Record<string, unknown>> = [];
	let failures = 0;
	try {
		for (let seed = first; seed < first + count; seed++) {
			const size = sizeOf(seed);
			const program = generate(seed, size);
			const source = render(program);
			const started = performance.now();
			const verdict = await differential.check(source, program.inputs);
			const ms = Math.round(performance.now() - started);
			const outcome = describe(verdict);
			results.push({ seed, size, outcome, ms, bytes: source.length });
			process.stderr.write(`seed ${seed} ${size} ${outcome} ${ms} ms\n`);
			if (outcome === "ok") continue;
			failures++;
			const kept = path.join(directory, `seed-${seed}-${size}`);
			mkdirSync(kept, { recursive: true });
			writeFileSync(path.join(kept, "original.js"), source);
			writeJson(path.join(kept, "verdict.json"), {
				seed,
				size,
				inputs: program.inputs,
				...verdict,
			});
			if (verdict.invalid || reduceMinutes <= 0) continue;
			const reduced = await reduceMismatch(
				differential,
				program,
				verdict,
				reduceMinutes,
				kept,
			);
			results.at(-1)!.reducedBytes = reduced.length;
		}
	} finally {
		await differential.close();
		rmSync(scratch, { recursive: true, force: true });
	}

	const bySize = Object.fromEntries(
		SIZES.map((size) => [size, results.filter((result) => result.size === size).length]),
	);
	writeJson(path.join(directory, "summary.json"), {
		modes,
		gcStress,
		bySize,
		failures,
		results,
	});
	process.stderr.write(
		`${results.length} programs (${SIZES.map((size) => `${bySize[size]} ${size}`).join(", ")}), ${failures} failed\nreport: ${path.join(directory, "summary.json")}\n`,
	);
	return failures === 0 ? 0 : 1;
}

/** Reduces `program` while its verdict keeps `verdict`'s signature; returns the reduced source. */
async function reduceMismatch(
	differential: Differential,
	program: Program,
	verdict: Verdict,
	minutes: number,
	kept: string,
): Promise<string> {
	const wanted = verdict.signature.join(",");
	const reduction = await reduce(
		program,
		async (candidate) => {
			const judged = await differential.check(render(candidate), candidate.inputs);
			return !judged.invalid && judged.signature.join(",") === wanted;
		},
		Date.now() + minutes * 60_000,
		(message) => process.stderr.write(`  ${message}\n`),
	);
	const source = render(reduction.program);
	writeFileSync(path.join(kept, "reduced.js"), source);
	const confirmed = await differential.check(source, reduction.program.inputs);
	writeJson(path.join(kept, "reduced-verdict.json"), {
		checks: reduction.checks,
		timedOut: reduction.timedOut,
		inputs: reduction.program.inputs,
		...confirmed,
	});
	process.stderr.write(
		`  reduced to ${source.length} bytes in ${reduction.checks} checks${reduction.timedOut ? " (time budget reached)" : ""}: ${path.join(kept, "reduced.js")}\n`,
	);
	return source;
}

process.exitCode = await main();
