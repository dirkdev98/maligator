import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { defaultLegacyTree, legacyRevision } from "../controls/legacy-tree.ts";
import { readLegacyGraph, summarize } from "../fixtures/legacy-graph/graph.ts";
import type { LegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import { repositoryRoot } from "../manifest.ts";

/**
 * Checks that the frozen legacy graph is what it says it is: recorded against the
 * pinned legacy revision, from an export whose bytes match that revision, with a
 * summary that recomputes from the committed columns. Every mismatch is listed;
 * nothing here repairs the fixture.
 *
 *   node bench/poc/forecast/provenance.ts [--tree=<legacy export>]
 */

export const graphFile = path.join(
	repositoryRoot,
	"bench/poc/fixtures/legacy-graph/graph.json",
);
const summaryFile = path.join(
	repositoryRoot,
	"bench/poc/fixtures/legacy-graph/summary.json",
);
const generationResults = path.join(repositoryRoot, "bench/poc/results/legacy-graph");

function git(args: ReadonlyArray<string>): string {
	return execFileSync("git", args, {
		cwd: repositoryRoot,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
}

function blobId(bytes: Uint8Array): string {
	return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}

/** Every tracked file of the revision against the export, by Git blob id, plus untracked extras. */
function compareExport(tree: string) {
	const tracked = new Map<string, { mode: string; blob: string }>();
	for (const line of git(["ls-tree", "-r", "--full-tree", legacyRevision]).split("\n")) {
		const match = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/.exec(line);
		if (match && match[2] === "blob")
			tracked.set(match[4]!, { mode: match[1]!, blob: match[3]! });
	}
	const missing: Array<string> = [];
	const differing: Array<string> = [];
	for (const [file, entry] of tracked) {
		const absolute = path.join(tree, file);
		if (!existsSync(absolute) && !isSymlink(absolute)) {
			missing.push(file);
			continue;
		}
		const bytes =
			entry.mode === "120000"
				? Buffer.from(readlinkSync(absolute))
				: readFileSync(absolute);
		if (blobId(bytes) !== entry.blob) differing.push(file);
	}
	const extra: Array<string> = [];
	const walk = (relative: string) => {
		for (const entry of readdirSync(path.join(tree, relative), { withFileTypes: true })) {
			const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
			// The shared dependency link is part of the export recipe, not the revision.
			if (child === "node_modules") continue;
			if (entry.isDirectory()) walk(child);
			else if (!tracked.has(child)) extra.push(child);
		}
	};
	walk("");
	return {
		trackedFiles: tracked.size,
		missing,
		differing,
		extra,
		matches: missing.length === 0 && differing.length === 0 && extra.length === 0,
	};
}

function isSymlink(file: string): boolean {
	try {
		return lstatSync(file).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Paths where two JSON values differ, depth first, capped so a broken file stays readable. */
function jsonDifferences(
	expected: unknown,
	actual: unknown,
	at = "",
	out: Array<{ path: string; expected: unknown; actual: unknown }> = [],
) {
	if (out.length >= 50) return out;
	if (
		typeof expected === "object" &&
		expected !== null &&
		typeof actual === "object" &&
		actual !== null &&
		!Array.isArray(expected)
	) {
		const keys = new Set([...Object.keys(expected), ...Object.keys(actual)]);
		for (const key of keys) {
			jsonDifferences(
				(expected as Record<string, unknown>)[key],
				(actual as Record<string, unknown>)[key],
				at === "" ? key : `${at}.${key}`,
				out,
			);
		}
		return out;
	}
	if (!isDeepStrictEqual(expected, actual)) out.push({ path: at, expected, actual });
	return out;
}

/** Column lengths, edge endpoints and the -1 convention hold for every row. */
function checkColumns(graph: LegacyGraph) {
	const problems: Array<string> = [];
	const count = graph.functions.name.length;
	for (const [column, values] of Object.entries(graph.functions)) {
		if (values.length !== count)
			problems.push(`${column} has ${values.length} rows, expected ${count}`);
	}
	const { from, to, sites } = graph.edges;
	if (from.length !== to.length || from.length !== sites.length)
		problems.push("edge columns differ in length");
	for (let edge = 0; edge < from.length; edge++) {
		if (!(from[edge]! >= 0 && from[edge]! < count && to[edge]! >= 0 && to[edge]! < count))
			problems.push(`edge ${edge} leaves the function range`);
		if (!(sites[edge]! >= 1)) problems.push(`edge ${edge} has ${sites[edge]} sites`);
	}
	for (let index = 0; index < count; index++) {
		if (!(graph.functions.module[index]! < graph.modules.length))
			problems.push(`function ${index} names module ${graph.functions.module[index]}`);
		if (graph.functions.instructions[index]! < 0 || graph.functions.blocks[index]! < 1)
			problems.push(`function ${index} has no constructed body`);
	}
	return problems.slice(0, 50);
}

/**
 * Where each graph module lives. Dependencies resolve through the export's shared
 * `node_modules` link, so their path depends on where the checkout's dependencies
 * are installed; their versions are compared with the legacy lockfile.
 */
function checkModules(graph: LegacyGraph, tree: string) {
	const lock = JSON.parse(git(["show", `${legacyRevision}:package-lock.json`])) as {
		packages: Record<string, { version?: string }>;
	};
	const virtual: Array<string> = [];
	const absent: Array<string> = [];
	const outsideTree: Array<string> = [];
	const dependencies: Array<{
		module: string;
		package: string;
		installed: string | undefined;
		locked: string | undefined;
	}> = [];
	for (const module of graph.modules) {
		if (module.includes("maligator:") || module.includes("node:")) {
			virtual.push(module);
			continue;
		}
		const absolute = path.resolve(tree, module);
		if (!existsSync(absolute)) absent.push(module);
		if (path.relative(tree, absolute).startsWith("..")) outsideTree.push(module);
		const match =
			/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)\//.exec(
				module,
			);
		if (match) {
			const name = match[1]!;
			const manifest = path.join(
				absolute.slice(0, absolute.lastIndexOf(`/node_modules/${name}/`)),
				"node_modules",
				name,
				"package.json",
			);
			const installed = existsSync(manifest)
				? (JSON.parse(readFileSync(manifest, "utf8")) as { version?: string }).version
				: undefined;
			dependencies.push({
				module,
				package: name,
				installed,
				locked: lock.packages[`node_modules/${name}`]?.version,
			});
		}
	}
	return {
		virtual,
		absent,
		outsideTree,
		dependencies,
		dependencyVersionsMatchLock: dependencies.every(
			(dependency) => dependency.installed === dependency.locked,
		),
	};
}

/** The generation run that wrote the committed fixture, matched by the graph's serialized size. */
function generationRun(graph: LegacyGraph) {
	if (!existsSync(generationResults)) return undefined;
	const serializedBytes = Buffer.byteLength(`${JSON.stringify(graph)}\n`);
	for (const file of readdirSync(generationResults).sort().reverse()) {
		const result = JSON.parse(
			readFileSync(path.join(generationResults, file), "utf8"),
		) as {
			manifest: { revision: string; extra: { legacyRevision?: string } };
			data: { graphBytes: number; summary: Record<string, unknown> };
		};
		if (result.data.graphBytes !== serializedBytes) continue;
		return {
			file: path.relative(repositoryRoot, path.join(generationResults, file)),
			generatorRevision: result.manifest.revision,
			legacyRevision: result.manifest.extra.legacyRevision,
			summary: result.data.summary,
			serializedBytes,
		};
	}
	return { file: undefined, serializedBytes };
}

export function checkProvenance(tree = defaultLegacyTree) {
	const text = readFileSync(graphFile);
	const graph = readLegacyGraph(graphFile);
	const committed = JSON.parse(readFileSync(summaryFile, "utf8")) as Record<
		string,
		unknown
	>;
	const recomputed = summarize(graph);
	const { emission, native, ...derivable } = committed;
	const summaryDifferences = jsonDifferences(derivable, recomputed);
	const run = generationRun(graph);
	const runDifferences =
		run?.summary === undefined
			? undefined
			: jsonDifferences(
					{ emission, native },
					{
						emission: run.summary.emission,
						native: run.summary.native,
					},
				);
	const exported = existsSync(tree)
		? compareExport(tree)
		: { error: `${tree} is absent; run bench/poc/controls/legacy-tree.ts first` };
	const recordedRevision = graph.source.revision;
	return {
		graph: {
			file: path.relative(repositoryRoot, graphFile),
			sha256: createHash("sha256").update(text).digest("hex"),
			bytes: text.length,
			format: graph.format,
			source: graph.source,
		},
		revision: {
			recorded: recordedRevision,
			pinned: legacyRevision,
			matches: recordedRevision === legacyRevision,
			generationRun: run,
			generationRunMatches:
				run?.file !== undefined && run.legacyRevision === legacyRevision,
		},
		export: { tree: path.relative(repositoryRoot, tree), ...exported },
		columns: checkColumns(graph),
		modules: existsSync(tree) ? checkModules(graph, tree) : undefined,
		summary: {
			file: path.relative(repositoryRoot, summaryFile),
			recomputedFields: Object.keys(derivable).length,
			differences: summaryDifferences,
			matches: summaryDifferences.length === 0,
			// Emission and native sizes come from the generation run, not from graph.json.
			generationRunDifferences: runDifferences,
		},
	};
}

if (import.meta.main) {
	const raw = process.argv.find((argument) => argument.startsWith("--tree="));
	const report = checkProvenance(
		raw === undefined ? defaultLegacyTree : path.resolve(raw.slice("--tree=".length)),
	);
	process.stdout.write(`${JSON.stringify(report, null, "\t")}\n`);
}
