// Temporary: the driver with a choice of frontend, removed with the old one.
import * as path from "node:path";
import { parseArgs } from "node:util";
import { formatDiagnostic, isCompileError } from "../../../src/compiler/diagnostics.ts";
import { build, buildWithCandidate } from "../../../src/driver/build.ts";
import type { BuildOptions } from "../../../src/driver/build.ts";
import { automaticPolicy } from "../../../src/driver/pool.ts";
import { Trace } from "../../../src/driver/trace.ts";

const FRONTENDS = ["control", "candidate"] as const;
type Frontend = (typeof FRONTENDS)[number];
const PRODUCTS = ["native", "portable"] as const;
const PRIMORDIALS = ["locked", "mutable"] as const;

/** Builds with `frontend`, and fails if the trace shows that another one was at work. */
async function buildUsing(
	frontend: Frontend,
	options: Omit<BuildOptions, "persistence" | "schedule"> &
		Partial<Pick<BuildOptions, "persistence" | "schedule">>,
): Promise<Trace> {
	const trace = new Trace(true);
	await (frontend === "candidate" ? buildWithCandidate : build)(
		{ schedule: automaticPolicy(), persistence: "off", ...options },
		trace,
	);
	const report = trace.frontend!.report();
	const grammar = [...report.discovery, ...report.jobs.map(({ stats }) => stats)].flatMap(
		({ grammar }) => grammar,
	);
	// A build that takes everything from its store parses nothing.
	const parsedByCandidate = grammar.some(({ cause }) => cause === "candidate-module");
	if (grammar.length > 0 && parsedByCandidate !== (frontend === "candidate"))
		throw new Error(`the ${frontend} frontend didn't build ${options.entry}`);
	return trace;
}

/**
 * `src/driver/cli.ts build` as far as the self-hosted checks need it, with the candidate unless
 * `--frontend control` says otherwise. Compiled, it is a native compiler with either frontend.
 */
async function main(): Promise<number> {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			frontend: { type: "string", default: "candidate" },
			output: { type: "string", short: "o" },
			pack: { type: "string" },
			"precise-roots": { type: "boolean", default: false },
			primordials: { type: "string" },
			product: { type: "string", default: "native" },
			realms: { type: "boolean" },
			"source-root": { type: "string" },
			store: { type: "string" },
			workers: { type: "string", default: "auto" },
		},
	});
	const frontend = FRONTENDS.find((name) => name === values.frontend);
	const product = PRODUCTS.find((name) => name === values.product);
	const primordials = PRIMORDIALS.find((name) => name === values.primordials);
	const [command, entry, ...others] = positionals;
	const { output, pack, realms, store, workers } = values;
	if (
		command !== "build" ||
		entry === undefined ||
		others.length > 0 ||
		output === undefined ||
		frontend === undefined ||
		product === undefined ||
		(product === "native" && pack === undefined) ||
		primordials !== values.primordials
	)
		throw new Error(
			"usage: frontend-driver build <entry> -o <output> [--frontend control|candidate] [the arguments of src/driver/cli.ts build]",
		);
	try {
		const { counters } = await buildUsing(frontend, {
			entry: path.resolve(entry),
			output: path.resolve(output),
			product,
			store: path.resolve(store ?? `${output}.store`),
			...(pack === undefined ? {} : { pack }),
			...(primordials === undefined ? {} : { primordials }),
			...(realms === undefined ? {} : { realms }),
			...(values["precise-roots"] ? { preciseRoots: true } : {}),
			...(values["source-root"] === undefined
				? {}
				: { sourceRoot: path.resolve(values["source-root"]) }),
			...(workers === "auto"
				? {}
				: {
						schedule: {
							helpers: Number(workers),
							coordinatorCompiles: true,
							spawn: "eager" as const,
						},
					}),
		});
		process.stderr.write(
			`${frontend}: ${output} (${counters.emissions + counters.portableEmissions} families) in ${Math.round(performance.now())} ms\n`,
		);
		return 0;
	} catch (error) {
		if (!isCompileError(error)) throw error;
		for (const diagnostic of error.diagnostics)
			process.stderr.write(`${formatDiagnostic(diagnostic)}\n`);
		return 1;
	}
}

process.exitCode = await main();
