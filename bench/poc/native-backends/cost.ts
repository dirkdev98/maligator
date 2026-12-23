import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { median } from "../controls/command.ts";
import { treeIdentity } from "../selfhost/matrix.ts";
import type { CompileResult } from "./compiler-adapter.ts";
import { digest, optionSets, writeJson } from "./records.ts";
import type { Options } from "./records.ts";
import {
	adapter,
	buildCounter,
	freeze,
	prepareNodeWorker,
	repositoryOption,
	resultsDirectory,
	runChecked,
	scratch,
} from "./setup.ts";

const usage = `Usage: node bench/poc/native-backends/cost.ts <baseline checkout> <candidate checkout>
  [--repository <git repository>] [--pairs <count>] [--out <report.json>]
  [--host node|native|both] [--baseline-pack <pack.json>] [--candidate-pack <pack.json>]`;
const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		help: { type: "boolean", short: "h" },
		repository: { type: "string" },
		pairs: { type: "string", default: "3" },
		out: { type: "string" },
		host: { type: "string", default: "both" },
		"baseline-pack": { type: "string" },
		"candidate-pack": { type: "string" },
	},
});
if (values.help) {
	console.log(usage);
	process.exit(0);
}
const [baseline, candidate] = positionals;
if (baseline === undefined || candidate === undefined || positionals.length !== 2)
	throw new Error(usage);
const pairCount = Number(values.pairs);
if (!Number.isSafeInteger(pairCount) || pairCount < 1)
	throw new Error("--pairs must be a positive integer");
const hosts = values.host === "both" ? ["node", "native"] : [values.host];
if (hosts.some((host) => host !== "node" && host !== "native"))
	throw new Error("--host must be node, native, or both");
const packPaths = [
	values["baseline-pack"],
	values["candidate-pack"] ?? values["baseline-pack"],
]
	.map((pack) => pack ?? process.env.MALIGATOR_DRIVER_PACK)
	.map((pack) => (pack === undefined ? undefined : path.resolve(pack)));
if (hosts.includes("native") && packPaths.some((pack) => pack === undefined))
	throw new Error("native measurement needs an arm64 macOS pack for each checkout");
const file = path.resolve(values.out ?? path.join(resultsDirectory, "compile-cost.json"));
const checkouts = [treeIdentity(baseline), treeIdentity(candidate)];
const started = performance.now();
const options = optionSets(true).filter(
	({ target }) => target === "arm64-elf" || target === "x64-elf",
);

function nativeWorker(
	checkout: string,
	root: string,
	home: string,
	pack: string,
): string {
	const entry = path.join(home, "native-worker.ts");
	const counter = path.join(import.meta.dirname, "native-counter.c");
	copyFileSync(counter, path.join(root, "native-counter.c"));
	writeFileSync(
		path.join(root, "native-counter.h"),
		"double maligator_retired_instructions(void);\n",
	);
	writeFileSync(
		path.join(root, "counter.ffi.ts"),
		'export default { headers: ["native-counter.h"] };\n',
	);
	writeFileSync(
		path.join(root, "maligator.build.ts"),
		`export default ${JSON.stringify({
			entry: path.relative(root, entry),
			engine: { eval: false, realms: false },
			ffi: {
				counter: {
					contract: "counter.ffi.ts",
					find: { includeDirs: ["."], sources: ["native-counter.c"] },
				},
			},
		})};\n`,
	);
	writeFileSync(
		entry,
		`
import { maligator_retired_instructions } from "maligator:ffi/counter";
import { compile } from "./compiler-adapter.ts";
function read() {
	const value = maligator_retired_instructions();
	if (!(value > 0)) throw new Error("Current-thread retired instructions are unavailable");
	return value;
}
const [, , input, options] = process.argv;
console.log(JSON.stringify(compile(input, JSON.parse(options), read)));
`,
	);
	const built = execFileSync(
		"nice",
		[
			"-n",
			"15",
			process.execPath,
			path.join(checkout, "src/index.ts"),
			"build",
			"--production",
			"--name",
			"native-cost-worker",
		],
		{
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				MALIGATOR_RUNTIME_PACK: pack,
				MALIGATOR_DRIVER_PACK: pack,
				MALIGATOR_CACHE_DIR: path.join(root, "cache"),
			},
			stdio: ["ignore", "pipe", "inherit"],
		},
	).trim();
	return path.resolve(root, built);
}

function verify(a: CompileResult, b: CompileResult, context: string): void {
	if (
		a.checksum !== b.checksum ||
		a.families !== b.families ||
		a.emitted !== b.emitted ||
		a.codeBytes !== b.codeBytes
	)
		throw new Error(`${context}: the same compiler produced different objects`);
}

await scratch(async (directory) => {
	const { input, identity } = freeze(
		directory,
		repositoryOption(values.repository),
		"compiler",
	);
	const addon = hosts.includes("node") ? buildCounter(directory) : undefined;
	const workers = checkouts.map((checkout, index) => {
		if (
			index === 1 &&
			checkout.directory === checkouts[0]!.directory &&
			packPaths[0] === packPaths[1]
		)
			return undefined;
		const root = path.join(directory, `participant-${index}`);
		const home = adapter(root, checkout.directory);
		return {
			node: addon === undefined ? undefined : prepareNodeWorker(home),
			native: hosts.includes("native")
				? nativeWorker(checkout.directory, root, home, packPaths[index]!)
				: undefined,
		};
	});
	const parity = new Map<string, CompileResult>();
	const run = (
		host: "node" | "native",
		index: number,
		target: Options,
	): CompileResult => {
		const worker = (workers[index] ?? workers[0])![host]!;
		const workload = [input, JSON.stringify(target)];
		const args =
			host === "node"
				? [process.execPath, worker, ...workload, addon!]
				: [worker, ...workload];
		const result = JSON.parse(runChecked("nice", ["-n", "15", ...args])) as CompileResult;
		const key = `${index}/${target.target}`;
		const previous = parity.get(key);
		if (previous) verify(previous, result, `${host} checkout ${index} ${target.target}`);
		else parity.set(key, result);
		return result;
	};
	const rows = [];
	for (const host of hosts as Array<"node" | "native">) {
		for (const target of options) {
			const identical = [run(host, 0, target), run(host, 0, target)];
			const pairs = Array.from({ length: pairCount }, (_, pair) => {
				if (pair % 2 === 0) {
					const a = run(host, 0, target);
					return [a, run(host, 1, target)] as const;
				}
				const b = run(host, 1, target);
				return [run(host, 0, target), b] as const;
			});
			const control = identical.map(({ retired }) => retired);
			const summaries = [0, 1].map((column) => {
				const samples = pairs.map((pair) => pair[column]!);
				const { families, emitted, codeBytes, checksum } = samples[0]!;
				return {
					families,
					emitted,
					codeBytes,
					checksum,
					medianRetired: median(samples.map(({ retired }) => retired)),
					medianWallMs: median(samples.map(({ wallMs }) => wallMs)),
				};
			});
			const [a, b] = summaries;
			const medianRatio = median(
				pairs.map(([first, second]) => second.retired / first.retired),
			);
			const spread = Math.max(...control) / Math.min(...control) - 1;
			rows.push({
				host,
				target,
				baseline: a,
				candidate: b,
				medianRatio,
				identicalSpread: spread,
				identical,
				pairs,
			});
			console.log(
				`${host} ${target.target}: ${a!.medianRetired} -> ${b!.medianRetired} retired (${medianRatio.toFixed(4)}x; identical spread ${(spread * 100).toFixed(3)}%), ${a!.emitted} -> ${b!.emitted} emitted, ${a!.codeBytes} -> ${b!.codeBytes} code bytes, ${(a!.medianWallMs / 1000).toFixed(3)} -> ${(b!.medianWallMs / 1000).toFixed(3)} s`,
			);
		}
	}
	writeJson(file, {
		sources: identity,
		checkouts,
		node: process.version,
		packs: hosts.includes("native")
			? packPaths.map((pack) => ({ path: pack, digest: digest(readFileSync(pack!)) }))
			: [],
		rows,
	});
});
console.log(`${((performance.now() - started) / 1000).toFixed(2)} s to ${file}`);
