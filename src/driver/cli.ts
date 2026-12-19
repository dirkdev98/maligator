import { mkdirSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";

// Taken before the driver loads, so the trace separates Node startup from module loading.
const cliStartMs = performance.now();

const usage = `usage: node src/driver/cli.ts build <entry.js> -o <exe> [--pack <pack.json>] [--store <dir>] [--workers <n>] [--trace <file.json>]

  --pack      prepared runtime pack manifest (default: $MALIGATOR_POC_PACK);
              \`node bench/poc/pack/prepare.ts\` prints one
  --store     content-addressed record store (default: .cache/poc/two-function/store)
  --workers   compiler worker threads; 0 compiles on the coordinator thread (default: 2)
  --trace     write the build trace as JSON`;

const repositoryRoot = path.resolve(import.meta.dirname, "../..");

async function main(): Promise<number> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			output: { type: "string", short: "o" },
			pack: { type: "string" },
			store: { type: "string" },
			workers: { type: "string", default: "2" },
			trace: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.help) {
		process.stdout.write(`${usage}\n`);
		return 0;
	}
	const [command, entry, ...extra] = positionals;
	const pack = values.pack ?? process.env.MALIGATOR_POC_PACK;
	const workers = Number(values.workers);
	if (
		command !== "build" ||
		!entry ||
		extra.length > 0 ||
		!values.output ||
		!Number.isInteger(workers) ||
		workers < 0
	) {
		process.stderr.write(`${usage}\n`);
		return 2;
	}
	if (!pack) {
		process.stderr.write(
			"no runtime pack: pass --pack <pack.json> or set MALIGATOR_POC_PACK\n",
		);
		return 2;
	}

	const loadStartMs = performance.now();
	const [{ build }, { Trace }, { formatDiagnostic, isCompileError }] = await Promise.all([
		import("./build.ts"),
		import("./trace.ts"),
		import("../compiler/diagnostics.ts"),
	]);
	const trace = new Trace();
	trace.marks.cliStart = cliStartMs;
	trace.marks.loadStart = loadStartMs;
	const writeTrace = (extra: Record<string, unknown>) => {
		if (!values.trace) return;
		trace.mark("exit");
		const file = path.resolve(values.trace);
		mkdirSync(path.dirname(file), { recursive: true });
		const timings = {
			timeOrigin: performance.timeOrigin,
			...trace.marks,
			throughRecordsMs: trace.marks.records,
			throughPublicationMs: trace.marks.published,
			buildThroughRecordsMs:
				trace.marks.records === undefined
					? undefined
					: trace.marks.records - trace.marks.buildStart!,
			buildThroughPublicationMs:
				trace.marks.published === undefined
					? undefined
					: trace.marks.published - trace.marks.buildStart!,
		};
		writeFileSync(
			file,
			`${JSON.stringify(
				{
					schema: 1,
					argv: process.argv.slice(1),
					workers,
					...extra,
					timings,
					stages: trace.stages,
					counters: trace.counters,
					launches: trace.launches,
					workerThreads: trace.workers,
					jobs: trace.jobs,
					families: trace.families,
					details: trace.details,
				},
				null,
				"\t",
			)}\n`,
		);
	};

	try {
		const outcome = await build(
			{
				entry,
				output: values.output,
				pack,
				store: values.store ?? path.join(repositoryRoot, ".cache/poc/two-function/store"),
				workers,
			},
			trace,
		);
		writeTrace({ ok: true, mode: outcome.mode, product: outcome.product });
		const { counters } = trace;
		process.stderr.write(
			`${outcome.mode}: ${outcome.product.path} (${counters.emissions} emitted, ${counters.linkJobs} linked) in ${Math.round(performance.now())} ms\n`,
		);
		return 0;
	} catch (error) {
		if (isCompileError(error)) {
			writeTrace({ ok: false, diagnostics: error.diagnostics });
			for (const diagnostic of error.diagnostics) {
				process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
			}
			return 1;
		}
		writeTrace({
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		});
		throw error;
	}
}

process.exitCode = await main();
