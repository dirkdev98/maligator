import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { sha256 } from "../../../src/store/store.ts";
import { readLegacyGraph } from "../fixtures/legacy-graph/graph.ts";
import { drawSample } from "../forecast/sample.ts";
import { synthesize } from "../forecast/synthesize.ts";
import type { Calibration } from "../forecast/synthesize.ts";
import { captureRunManifest, repositoryRoot } from "../manifest.ts";
import { matchesOracle, oracle, resolvePack } from "../scaling/harness.ts";

export const editModule = "lib/m1.js";
export const captureModule = "pair.js";

export function watchParitySample(
	edit: number,
	total: number,
	cadence: number,
): "full" | "single" | undefined {
	if (edit === 1 || edit === total) return "full";
	return edit % cadence === 0 ? "single" : undefined;
}

/** Pinned, so runs from different revisions edit the same program. */
const calibration: Calibration = {
	base: [
		{ operations: 6, blocks: 1 },
		{ operations: 11, blocks: 1 },
		{ operations: 16, blocks: 1 },
		{ operations: 22, blocks: 1 },
	],
	arithmetic: 7,
	branch: { operations: 13, blocks: 3 },
	loop: { operations: 17, blocks: 4 },
	guard: { operations: 5.95, blocks: 3 },
	call: 4.05,
	capture: 2,
};
const programSha256 = "4d5ce7e0bf776bb0776fe0804fb91173095e5ffb2540120c59ca6bb9fd978eae";
const inputs = [["7"], ["-3"], ["123456"]];

export function sourceFingerprint(roots: ReadonlyArray<string>) {
	const hash = createHash("sha256");
	for (const root of roots) {
		const directory = path.join(repositoryRoot, root);
		for (const file of readdirSync(directory, { recursive: true, encoding: "utf8" })
			.filter((name) => name.endsWith(".ts"))
			.sort()) {
			hash.update(`${root}/${file}\0`).update(readFileSync(path.join(directory, file)));
		}
	}
	return hash.digest("hex");
}

export function compilerFingerprint() {
	return sourceFingerprint(["src/compiler", "src/driver", "src/store"]);
}

/**
 * `--driver <exe>` measures a compiled driver instead of the driver on Node, and
 * `count` names the option that sets how many samples the experiment takes.
 */
export function setup(
	experiment: "sequence" | "watch",
	count: { readonly option: string; readonly standard: number },
) {
	const { values } = parseArgs({
		options: {
			pack: { type: "string" },
			driver: { type: "string" },
			[count.option]: { type: "string", default: String(count.standard) },
		},
	}) as { values: Record<string, string | undefined> };
	const samples = Number(values[count.option]);
	if (!Number.isSafeInteger(samples) || samples < 1)
		throw new Error(`--${count.option} takes a positive integer`);
	const pack = resolvePack(values.pack);
	const driver = values.driver === undefined ? undefined : path.resolve(values.driver);
	const compilerSha256 = compilerFingerprint();
	const manifest = captureRunManifest(
		"large-edits",
		{
			experiment,
			calibration,
			seed: 1,
			fraction: 1,
			inputs,
			workers: "auto",
			nice: 15,
			compilerSha256,
			[count.option]: samples,
			host:
				driver === undefined
					? { name: "node" }
					: { name: "native", sha256: sha256(readFileSync(driver)) },
		},
		{ pack },
	);
	const parent = path.join(repositoryRoot, ".cache/poc/large-edits");
	mkdirSync(parent, { recursive: true });
	const scratch = mkdtempSync(path.join(parent, `${experiment}-`));
	return { pack, driver, samples, manifest, scratch, compilerSha256 };
}

export function fixture(scratch: string) {
	const graph = readLegacyGraph(
		path.join(repositoryRoot, "bench/poc/fixtures/legacy-graph/graph.json"),
	);
	const sample = drawSample(graph, 1, 1);
	const program = synthesize(graph, sample, path.join(scratch, "program"), {
		calibration,
		inputs: inputs.length,
	});
	if (program.sourceSha256 !== programSha256)
		throw new Error(
			`synthesized program differs from the pinned one: ${program.sourceSha256}`,
		);
	const module = path.join(program.root, editModule);
	const pair = path.join(program.root, captureModule);
	const originalModule = readFileSync(module, "utf8");
	const firstFunction = originalModule.indexOf("function f3(");
	if (firstFunction < 0)
		throw new Error("forecast module no longer has the insertion anchor");
	const main = readFileSync(program.entry, "utf8");
	writeFileSync(
		program.entry,
		'import { editProbe } from "./lib/m1.js";\nimport { pair } from "./pair.js";\n' +
			main +
			"const [first, sibling] = pair(2, 7);\nconsole.log(editProbe(n), first(), sibling());\n",
	);

	/** Too large for a caller to copy, so an edit of `privateStep` reaches no other function. */
	const privateWork = scrambling(8);
	function moduleSource(expression = "return n + 1000;", inserted = false, callee = 3) {
		const probes = [
			`function privateStep(n) { ${privateWork} ${expression} }`,
			"function positionProbe(n) { return n * 2; }",
			`function callTarget(n) { return n + ${callee}; }`,
			"export function editProbe(n) { return privateStep(n) + positionProbe(n) + callTarget(n); }",
			...(inserted ? ["function inserted(n) {", "\treturn n - 1;", "}"] : []),
		];
		return (
			originalModule.slice(0, firstFunction) +
			probes.join("\n") +
			"\n" +
			originalModule.slice(firstFunction)
		);
	}
	const fixtureEvidence = {
		functions: sample.functions.length,
		modules: sample.modules.length,
		sourceSha256: program.sourceSha256,
		sourceBytes: program.sourceBytes,
		depthGuard: program.depthGuard,
		editModule,
		captureModule,
	};
	return { entry: program.entry, module, pair, moduleSource, fixtureEvidence };
}

export function captureSource(moved = false, value = 0) {
	const body = moved ? `(false ? a : 0) + c + ${value}` : `a + c + ${value}`;
	return `export function pair(a, c) {
	const f = () => ${body};
	const g = () => c * 10;
	return [f, g];
}
`;
}

function scrambling(steps: number) {
	return Array.from(
		{ length: steps },
		(_, index) => `n = (n * 3 + ${index + 2}) % 1000003;`,
	).join(" ");
}

export function growthExpression(steps: number) {
	return `${scrambling(steps)} return n + 3000;`;
}

export function checkProduct(entry: string, output: string, allInputs = true) {
	const expected = oracle(entry, allInputs ? inputs : inputs.slice(0, 1));
	if (expected.some((value) => value.status !== 0))
		throw new Error(`Node oracle failed: ${JSON.stringify(expected)}`);
	const parity = matchesOracle(output, expected);
	const siblingReturns70 = expected.every(({ stdout }) =>
		stdout.trimEnd().endsWith(" 70"),
	);
	return { expected, ...parity, siblingReturns70 };
}
