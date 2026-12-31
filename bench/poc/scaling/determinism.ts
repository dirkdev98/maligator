import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { decodeBranch26 } from "../../../src/compiler/arm64/assembler.ts";
import {
	findSection,
	readMachO,
	relocationsOf,
	symbolAddress,
	wordAt,
} from "../../../src/compiler/macho.ts";
import { decodeRecord, segmentPayload, sha256, Store } from "../../../src/store/store.ts";
import { writeGraph } from "./graph.ts";
import type { GeneratedGraph, GraphVariant } from "./graph.ts";
import { cliBuild } from "./harness.ts";
import type { TraceDocument } from "./harness.ts";

/** AArch64 `BL`/`B` relocation: the call edges whose targets the linker resolves. */
const ARM64_RELOC_BRANCH26 = 2;

export interface DeterminismOptions {
	readonly pack: string;
	readonly scratch: string;
	readonly terms: number;
	readonly modules: number;
	readonly seeds?: ReadonlyArray<number>;
	readonly workers?: ReadonlyArray<number>;
	readonly graphs?: ReadonlyArray<{
		readonly variant: GraphVariant;
		readonly leaves: number;
	}>;
}

/**
 * What a build must reproduce whatever the job order, timing and worker count:
 * diagnostics, records with storage placement removed, every call's resolved
 * target in the executable, and the executable bytes. The reference is a build on
 * the coordinator alone; every other build perturbs order and completion timing
 * with a seed, or re-posts each helper's previous reply after its next one.
 */
export function checkDeterminism(options: DeterminismOptions) {
	const seeds = options.seeds ?? [1, 2, 3];
	const workers = options.workers ?? [0, 1, 3, 7];
	const graphs = options.graphs ?? [
		{ variant: "wide" as const, leaves: 1024 },
		{ variant: "dominant" as const, leaves: 256 },
		{ variant: "cycle" as const, leaves: 256 },
	];
	const output = path.join(options.scratch, "out", "app");
	const results: Array<Record<string, unknown>> = [];
	for (const { variant, leaves } of graphs) {
		const graph = writeGraph(path.join(options.scratch, `${variant}-${leaves}`), {
			leaves,
			modules: options.modules,
			variant,
			terms: options.terms,
		});
		const runs = perturbations(seeds, workers);
		const facets = runs.map((run, index) => {
			const store = path.join(options.scratch, `store-${index}`);
			try {
				return {
					run: run.label,
					...observe(graph, store, output, options.pack, run.args),
				};
			} finally {
				rmSync(store, { recursive: true, force: true });
			}
		});
		const result = compare(facets);
		results.push({
			variant,
			leaves,
			...result,
			identical:
				result.identical && result.status === 0 && result.executable !== undefined,
		});
		rmSync(graph.root, { recursive: true, force: true });
	}
	results.push(diagnosticsUnderPerturbation(options, seeds, workers, output));
	return {
		pass: results.every((result) => result.identical === true),
		graphs: results,
	};
}

function perturbations(seeds: ReadonlyArray<number>, workers: ReadonlyArray<number>) {
	const runs: Array<{ label: string; args: Array<string> }> = [
		{ label: "reference", args: ["--workers", "0"] },
	];
	for (const seed of seeds) {
		for (const count of workers) {
			const shared = count > 0 && seed % 2 === 1;
			runs.push({
				label: `seed ${seed}, ${count} helpers${shared ? ", coordinator compiles" : ""}`,
				args: [
					"--perturb",
					String(seed),
					"--workers",
					String(count),
					...(shared ? ["--coordinator-compiles"] : []),
				],
			});
		}
	}
	runs.push({
		label: "duplicate late replies, 3 helpers",
		args: ["--workers", "3", "--fault", "duplicate-late-reply"],
	});
	return runs;
}

interface Facets {
	readonly run: string;
	readonly status: number | null;
	readonly diagnostics: string;
	readonly records: string;
	readonly callTargets: {
		readonly digest: string;
		readonly calls: number;
		readonly wrong: number;
	};
	readonly executable: string | undefined;
	readonly rejectedReplies: ReadonlyArray<unknown>;
}

function observe(
	graph: GeneratedGraph,
	store: string,
	output: string,
	pack: string,
	args: ReadonlyArray<string>,
): Omit<Facets, "run"> {
	rmSync(output, { force: true });
	const build = cliBuild({
		entry: graph.entry,
		output,
		store,
		pack,
		traceFile: path.join(store, "..", "trace.json"),
		args,
	});
	const trace = build.trace;
	if (!trace) throw new Error(`no trace: ${build.stderr}`);
	return {
		status: build.status,
		diagnostics: JSON.stringify(trace.diagnostics ?? []),
		records: canonicalRecords(store),
		callTargets: trace.ok
			? callTargets(store, trace, output)
			: { digest: "", calls: 0, wrong: 0 },
		executable: existsSync(output) ? sha256(readFileSync(output)) : undefined,
		rejectedReplies: (trace.details.rejectedReplies ?? []) as ReadonlyArray<unknown>,
	};
}

function compare(facets: ReadonlyArray<Facets>) {
	const [reference, ...others] = facets;
	const differences = others.flatMap((facet) => {
		const differing = (
			["status", "diagnostics", "records", "executable"] as const
		).filter((key) => facet[key] !== reference![key]);
		if (facet.callTargets.digest !== reference!.callTargets.digest)
			differing.push("callTargets" as never);
		return differing.length === 0 ? [] : [{ run: facet.run, differing }];
	});
	const rejected = facets.flatMap((facet) => facet.rejectedReplies);
	return {
		identical: differences.length === 0 && reference!.callTargets.wrong === 0,
		builds: facets.length,
		status: reference!.status,
		executable: reference!.executable,
		calls: reference!.callTargets.calls,
		wrongCallTargets: reference!.callTargets.wrong,
		differences,
		rejectedReplies: {
			count: rejected.length,
			reasons: [
				...new Set(rejected.map((entry) => (entry as { reason: string }).reason)),
			],
		},
	};
}

/**
 * Every record in the store as one string, with segment handles and offsets
 * removed: where an object happens to be stored depends on which job emitted it,
 * what it is does not. Records of an `unkeyed` kind are named by their value alone,
 * for builds that differ by design only in what such a key hashes, such as the
 * destination a product record is keyed by.
 *
 * Parsed bodies that a build saves for a later one don't count. That happens while a thread
 * has nothing to do, and a build ends without the ones that no thread had come to.
 */
export function canonicalRecords(
	storeRoot: string,
	options: { readonly unkeyed?: ReadonlyArray<string> } = {},
): string {
	const root = path.join(storeRoot, "records");
	if (!existsSync(root)) return "";
	const entries: Array<string> = [];
	for (const kind of readdirSync(root).sort()) {
		if (kind === "bodies") continue;
		const unkeyed = options.unkeyed?.includes(kind) === true;
		for (const file of readdirSync(path.join(root, kind)).sort()) {
			const record = decodeRecord(readFileSync(path.join(root, kind, file)));
			const { key: _key, ...value } = record as { key?: unknown };
			entries.push(
				unkeyed
					? `${kind}/* ${JSON.stringify(withoutPlacement(value))}`
					: `${kind}/${file} ${JSON.stringify(withoutPlacement(record))}`,
			);
		}
	}
	return sha256(entries.sort().join("\n"));
}

function withoutPlacement(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutPlacement);
	if (value === null || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => key !== "segment" && key !== "offset")
			.map(([key, entry]) => [key, withoutPlacement(entry)]),
	);
}

/**
 * Decodes every branch relocation of every family object at its place in the
 * executable and checks that it lands on the entry of its callee that it names. A family
 * missing from the executable fails, unless `deadStripped` allows it: a real program
 * linked with `-dead_strip` loses the families nothing reaches, which are then
 * counted and named in the digest.
 */
export function callTargets(
	storeRoot: string,
	trace: TraceDocument,
	executable: string,
	options: { readonly deadStripped?: boolean } = {},
) {
	const store = new Store(storeRoot);
	const image = readMachO(readFileSync(executable));
	const addresses = new Map<string, number | undefined>();
	const addressOf = (symbol: string) => {
		if (!addresses.has(symbol)) addresses.set(symbol, symbolAddress(image, symbol));
		return addresses.get(symbol);
	};
	const segments = new Map<string, Uint8Array>();
	const edges: Array<string> = [];
	let wrong = 0;
	let stripped = 0;
	for (const family of trace.families) {
		let segment = segments.get(family.segment);
		if (!segment) {
			segment = store.readSegment(family.segment);
			if (!segment) throw new Error(`segment of ${family.id} is missing`);
			segments.set(family.segment, segment);
		}
		const bytes = segmentPayload(segment, {
			offset: family.offset,
			length: family.objectSize,
			digest: family.object,
		});
		if (!bytes) throw new Error(`object of ${family.id} does not verify`);
		const object = readMachO(bytes);
		const base = addressOf(family.symbol);
		if (base === undefined) {
			if (!options.deadStripped)
				throw new Error(`${family.symbol} is not in the executable`);
			stripped++;
			edges.push(`${family.symbol} stripped`);
			continue;
		}
		for (const relocation of relocationsOf(
			object,
			findSection(object, "__TEXT", "__text"),
		)) {
			if (relocation.type !== ARM64_RELOC_BRANCH26 || relocation.symbol === undefined)
				continue;
			const pc = base + relocation.address;
			const target = decodeBranch26(wordAt(image, pc), pc);
			const callee = addressOf(relocation.symbol);
			const entry = relocation.addend ?? 0;
			// Calls into the runtime may go through a stub; only calls between compiled families must land exactly.
			if (callee !== undefined && target !== callee + entry) wrong++;
			edges.push(
				`${family.symbol}+${relocation.address}->${relocation.symbol}@${target}`,
			);
		}
	}
	edges.sort();
	return {
		digest: sha256(edges.join("\n")),
		calls: edges.length - stripped,
		wrong,
		stripped,
	};
}

/**
 * Two modules fail to compile. Whatever the order in which their jobs finish, the
 * build reports the same diagnostics and publishes nothing.
 */
function diagnosticsUnderPerturbation(
	options: DeterminismOptions,
	seeds: ReadonlyArray<number>,
	workers: ReadonlyArray<number>,
	output: string,
) {
	const graph = writeGraph(path.join(options.scratch, "failing"), {
		leaves: 256,
		modules: options.modules,
		variant: "wide",
		terms: options.terms,
	});
	for (const module of [3, Math.min(17, options.modules - 1)]) {
		const file = path.join(graph.root, `lib/m${String(module).padStart(2, "0")}.js`);
		const text = readFileSync(file, "utf8");
		// A syntax error stays rejected with a location whatever the compiler learns to lower.
		writeFileSync(file, text.replace(/\n\treturn (t\d+);\n/, "\n\treturn $1 +;\n"));
	}
	const facets = perturbations(seeds, workers).map((run, index) => {
		const store = path.join(options.scratch, `failing-store-${index}`);
		try {
			return { run: run.label, ...observe(graph, store, output, options.pack, run.args) };
		} finally {
			rmSync(store, { recursive: true, force: true });
		}
	});
	rmSync(graph.root, { recursive: true, force: true });
	const result = compare(facets);
	const reference = facets[0]!;
	return {
		variant: "wide, two modules rejected",
		leaves: 256,
		...result,
		identical:
			result.identical && reference.status === 1 && reference.executable === undefined,
		diagnostics: JSON.parse(reference.diagnostics) as unknown,
	};
}
