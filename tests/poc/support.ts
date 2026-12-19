import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { writeGraph } from "../../bench/poc/scaling/graph.ts";
import type { GeneratedGraph, GraphOptions } from "../../bench/poc/scaling/graph.ts";
import {
	cliBuild,
	matchesOracle,
	oracle,
	resolvePack,
} from "../../bench/poc/scaling/harness.ts";
import type { CliBuild } from "../../bench/poc/scaling/harness.ts";
import { sha256 } from "../../src/store/store.ts";

export const canLink = process.platform === "darwin" && process.arch === "arm64";

/** Preparing the pack compiles the runtime once per checkout; builds only link against it. */
export function preparedPack(): string {
	return resolvePack(undefined);
}

export interface Project {
	readonly root: string;
	readonly graph: GeneratedGraph;
	readonly options: GraphOptions;
	readonly store: string;
	readonly output: string;
}

const roots: Array<string> = [];

export function removeProjects(): void {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/** A generated program small enough that a build takes a fraction of a second. */
export function project(overrides: Partial<GraphOptions> = {}): Project {
	const root = mkdtempSync(path.join(tmpdir(), "mal-poc-test-"));
	roots.push(root);
	const options: GraphOptions = {
		leaves: 64,
		modules: 8,
		variant: "wide",
		terms: 3,
		...overrides,
	};
	mkdirSync(path.join(root, "out"));
	return {
		root,
		graph: writeGraph(path.join(root, "graph"), options),
		options,
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
	};
}

export function build(
	target: Project,
	pack: string,
	args: ReadonlyArray<string> = [],
): CliBuild {
	return cliBuild({
		entry: target.graph.entry,
		output: target.output,
		store: target.store,
		pack,
		traceFile: path.join(
			target.root,
			`trace-${Math.random().toString(36).slice(2)}.json`,
		),
		args,
	});
}

/** Another store and output directory for the same sources; the file name stays, since the signature embeds it. */
export function cleanCopy(target: Project): Project {
	const root = path.join(target.root, `clean-${Math.random().toString(36).slice(2)}`);
	mkdirSync(path.join(root, "out"), { recursive: true });
	return {
		...target,
		root,
		store: path.join(root, "store"),
		output: path.join(root, "out", "app"),
	};
}

export function matchesNode(target: Project): boolean {
	return matchesOracle(target.output, oracle(target.graph.entry, [["7"], ["-3"]])).ok;
}

export function executableDigest(target: Project): string | undefined {
	return existsSync(target.output) ? sha256(readFileSync(target.output)) : undefined;
}
