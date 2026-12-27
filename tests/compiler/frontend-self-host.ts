// Temporary: builds with either frontend for the self-hosted checks, removed with the old one.
import * as path from "node:path";
import { parseArgs } from "node:util";
import { build, buildWithCandidate } from "../../src/driver/build.ts";
import type { BuildOptions } from "../../src/driver/build.ts";
import { automaticPolicy } from "../../src/driver/pool.ts";
import { Trace } from "../../src/driver/trace.ts";

export const FRONTENDS = ["control", "candidate"] as const;
export type Frontend = (typeof FRONTENDS)[number];
export const PRODUCTS = ["native", "portable"] as const;

/** Builds with `frontend`, and fails if the trace doesn't show that it was the one at work. */
export async function buildUsing(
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

if (import.meta.main) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			frontend: { type: "string" },
			product: { type: "string", default: "native" },
			pack: { type: "string" },
			store: { type: "string" },
			output: { type: "string", short: "o" },
			persist: { type: "boolean", default: false },
		},
	});
	const frontend = FRONTENDS.find((name) => name === values.frontend);
	const product = PRODUCTS.find((name) => name === values.product);
	const [entry] = positionals;
	const { output, pack } = values;
	if (!frontend || !product || !entry || !output || (product === "native" && !pack))
		throw new Error(
			"usage: node tests/compiler/frontend-self-host.ts <entry> -o <output> --frontend control|candidate [--product native|portable] [--pack pack.json] [--store dir --persist]",
		);
	const start = performance.now();
	const { counters } = await buildUsing(frontend, {
		entry: path.resolve(entry),
		output: path.resolve(output),
		product,
		store: path.resolve(values.store ?? `${output}.store`),
		...(pack === undefined ? {} : { pack }),
		...(values.persist ? { persistence: "full" as const } : {}),
	});
	console.log(
		`${frontend} ${product} ${output}: ${counters.emissions + counters.portableEmissions} families in ${Math.round(performance.now() - start)} ms`,
	);
}
