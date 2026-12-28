import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { captureRunManifest, writeResult } from "../bench/poc/manifest.ts";
import { DEFAULT_GRAPH, writeGraph } from "../bench/poc/scaling/graph.ts";
import type { GraphOptions } from "../bench/poc/scaling/graph.ts";
import type { SourceIdentity } from "../bench/poc/source-identity.ts";
import { hashCompilerSources } from "../src/driver/identity.ts";

const FILE_WORKLOADS = {
	tiny: "bench/size/hello.mjs",
	compiler: "src/driver/cli.ts",
	express: "bench/http/express-server.cjs",
} as const;
const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		help: { type: "boolean" },
		plan: { type: "string" },
		output: { type: "string" },
		workers: { type: "string", default: "1" },
		pack: { type: "string" },
		revision: { type: "string" },
		"source-identity": { type: "string" },
		"prettier-input": { type: "string" },
		"compiler-input": { type: "string" },
	},
});
if (values.help) {
	console.log(`Usage: node scripts/bench-frontend.ts <tiny|compiler|express|prettier|wide|dominant|edit>
  [--plan=json] [--output FILE] [--workers N] [--pack FILE] [--revision SHA]
  [--prettier-input DIR] [--compiler-input DIR] [--source-identity FILE]

Runs one cold build with persistence off and writes an indicative diagnostic trace.
The edit workload traces a cold build and two edits in one resident session.
The default builds a portable image with one helper. Use --workers 0 for inline compilation.
A native build needs --pack. A Git-free mirror needs --source-identity from the source checkout.
Use --compiler-input to freeze the compiler workload to a separate checkout.
Prettier uses the self-host benchmark's input directory with prettier-cli.mjs and its dependencies.`);
	process.exit(0);
}
const [workload] = positionals;
if (
	positionals.length !== 1 ||
	(workload !== "tiny" &&
		workload !== "compiler" &&
		workload !== "express" &&
		workload !== "prettier" &&
		workload !== "edit" &&
		workload !== "wide" &&
		workload !== "dominant")
)
	throw new Error(
		"Specify one workload: tiny, compiler, express, prettier, wide, dominant or edit",
	);
const root = path.resolve(import.meta.dirname, "..");
const compilerRoot = realpathSync(values["compiler-input"] ?? root);
const graph: GraphOptions | undefined =
	workload === "wide" || workload === "dominant"
		? { ...DEFAULT_GRAPH, variant: workload }
		: undefined;
const prettier = workload === "prettier" ? values["prettier-input"] : undefined;
if (workload === "prettier" && prettier === undefined)
	throw new Error("The prettier workload requires --prettier-input");
const entryName =
	workload === "wide" || workload === "dominant" || workload === "edit"
		? undefined
		: workload === "prettier"
			? path.join(realpathSync(prettier!), "prettier-cli.mjs")
			: path.join(
					workload === "compiler" ? compilerRoot : root,
					FILE_WORKLOADS[workload],
				);
const pack = values.pack === undefined ? undefined : realpathSync(values.pack);
const workers = Number(values.workers);
if (!Number.isSafeInteger(workers) || workers < 0)
	throw new Error("--workers must be a nonnegative integer");
const product = pack === undefined ? "portable" : "native";
const output = values.output === undefined ? undefined : path.resolve(values.output);
const plan = {
	workload,
	timing:
		workload === "edit"
			? "indicative: one instrumented session"
			: "indicative: one instrumented build",
	entry: entryName,
	graph,
	product,
	pack,
	workers,
	persistence: workload === "edit" ? "full" : "off",
	compilePlacement: workers === 0 ? "inline" : "helpers",
	output,
};
if (values.plan === "json") {
	console.log(JSON.stringify(plan, null, 2));
	process.exit(0);
}
if (values.plan !== undefined) throw new Error("--plan requires json");
if (output !== undefined && existsSync(output))
	throw new Error(`Result already exists: ${output}`);

const source =
	values["source-identity"] === undefined
		? undefined
		: (JSON.parse(readFileSync(values["source-identity"], "utf8")) as SourceIdentity);
const manifest = captureRunManifest("frontend", plan, {
	...(source === undefined ? {} : { source }),
	...(pack === undefined ? {} : { pack }),
});
if (
	!/^[\da-f]{40}$/u.test(manifest.revision) ||
	(manifest.dirty.length > 0 && !manifest.dirtyDigest)
)
	throw new Error("Run from a Git checkout or supply its captured --source-identity");
if (
	values.revision !== undefined &&
	(!/^[\da-f]{7,40}$/u.test(values.revision) ||
		!manifest.revision.startsWith(values.revision))
)
	throw new Error(
		`--revision ${values.revision} does not match the source revision ${manifest.revision}`,
	);

async function editWorkload(scratch: string): Promise<void> {
	const { build, BuildSession } = await import("../src/driver/build.ts");
	const { Trace } = await import("../src/driver/trace.ts");
	const entry = path.join(scratch, "quay.mjs");
	const productPath = path.join(scratch, "product");
	const modules = Array.from(
		{ length: 256 },
		(_, index) => `berth${index}(ship) { return () => ship.moor(${index}); }`,
	).join("\n");
	const source = (diagnostic: string) => `class Quay {
		fail() { throw new Error(${JSON.stringify(diagnostic)}); }
		${modules}
	}
	console.log(new Quay().berth0({ moor(x) { return x; } })());
	`;
	const session = new BuildSession();
	try {
		const traces = [];
		for (const [phase, diagnostic] of [
			["cold", "bow"],
			["same length", "Bow"],
			["longer", "Bow is occupied"],
		] as const) {
			const text = source(diagnostic);
			writeFileSync(entry, text);
			const trace = new Trace(true);
			const { mode } = await build(
				{
					entry,
					output: productPath,
					store: path.join(scratch, "store"),
					product,
					pack,
					persistence: "full",
					schedule: {
						helpers: workers,
						coordinatorCompiles: workers === 0,
						spawn: "eager",
					},
				},
				trace,
				session,
			);
			session.settle(true);
			trace.mark("exit");
			if (mode !== "built" || trace.recordsWork === undefined)
				throw new Error(`The ${phase} frontend build did not reach the records boundary`);
			traces.push({
				phase,
				sha256: createHash("sha256").update(text).digest("hex"),
				frontend: trace.frontend!.report(),
				recordsWork: trace.recordsWork,
				marks: trace.marks,
				cpu: trace.cpu,
				stages: trace.stages,
				jobs: trace.jobs,
			});
		}
		writeResult(
			manifest,
			{ traces },
			{ variant: workload, ...(output === undefined ? {} : { output }) },
		);
	} finally {
		await session.close();
	}
}

const scratch = mkdtempSync(path.join(tmpdir(), "maligator-frontend-"));
try {
	if (workload === "edit") await editWorkload(scratch);
	else coldWorkload(scratch);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}

function coldWorkload(scratch: string): void {
	const generated = graph && writeGraph(path.join(scratch, "graph"), graph);
	const entry = entryName ?? generated!.entry;
	const traceFile = path.join(scratch, "trace.json");
	const args = [
		"src/driver/cli.ts",
		"build",
		entry,
		"-o",
		path.join(scratch, "product"),
		"--product",
		product,
		"--persist",
		"off",
		"--store",
		path.join(scratch, "store"),
		"--workers",
		String(workers),
		"--trace",
		traceFile,
		"--trace-brief",
		"--trace-frontend",
		...(pack === undefined ? [] : ["--pack", pack]),
	];
	const result = spawnSync(process.execPath, args, { cwd: root, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) {
		console.error(
			`Frontend build failed (${result.status ?? result.signal}); no result written`,
		);
		process.exitCode = result.status ?? 1;
	} else {
		const trace = JSON.parse(readFileSync(traceFile, "utf8")) as {
			ok?: boolean;
			frontend?: unknown;
			recordsWork?: unknown;
		};
		if (trace.ok !== true || !trace.frontend || !trace.recordsWork)
			throw new Error("Build did not reach the verified records boundary");
		const hashFile = (file: string) =>
			createHash("sha256").update(readFileSync(file)).digest("hex");
		writeResult(
			manifest,
			{
				entrySha256: hashFile(entry),
				lockSha256: hashFile(path.join(root, "package-lock.json")),
				compilerInputIdentity:
					workload === "compiler" ? hashCompilerSources(compilerRoot) : undefined,
				prettierVersion:
					prettier === undefined
						? undefined
						: (
								JSON.parse(
									readFileSync(
										path.join(prettier, "node_modules/prettier/package.json"),
										"utf8",
									),
								) as { version: string }
							).version,
				command: [process.execPath, ...args],
				trace,
			},
			{ variant: workload, ...(output === undefined ? {} : { output }) },
		);
	}
}
