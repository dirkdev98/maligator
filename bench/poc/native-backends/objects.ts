import { spawn } from "node:child_process";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { treeIdentity } from "../selfhost/matrix.ts";
import type { CompileResult } from "./compiler-adapter.ts";
import {
	compare,
	digest,
	optionName,
	optionSets,
	readRecording,
	writeJson,
} from "./records.ts";
import type { Allocation, Options, SetRecord } from "./records.ts";
import {
	adapter,
	freeze,
	prepareNodeWorker,
	repositoryOption,
	resultsDirectory,
	scratch,
} from "./setup.ts";

const usage = `Usage:
  node bench/poc/native-backends/objects.ts record <checkout> [--repository <git repository>]
    [--out <recording.json>] [--jobs 1|2|3] [--quick] [--x64-allocation <mode> ...]
  node bench/poc/native-backends/objects.ts compare <before.json> <after.json> [--allow <family> ...]`;

function run(worker: string, input: string, options: Options): Promise<CompileResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"nice",
			["-n", "15", process.execPath, worker, input, JSON.stringify(options)],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		const output: Array<string> = [];
		child.stdout.setEncoding("utf8").on("data", (text: string) => output.push(text));
		child.on("error", reject);
		child.on("close", (status, signal) => {
			if (status !== 0)
				reject(new Error(`${optionName(options)} exited ${status ?? signal}`));
			else {
				try {
					resolve(JSON.parse(output.join("")) as CompileResult);
				} catch (error) {
					reject(error);
				}
			}
		});
	});
}

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		help: { type: "boolean", short: "h" },
		repository: { type: "string" },
		out: { type: "string" },
		jobs: { type: "string" },
		quick: { type: "boolean" },
		allow: { type: "string", multiple: true },
		"x64-allocation": { type: "string", multiple: true },
	},
});
const [command, left, right] = positionals;
if (values.help) console.log(usage);
else if (command === "compare" && left && right && positionals.length === 3) {
	const { errors, changed, compared } = compare(
		readRecording(left),
		readRecording(right),
		values.allow ?? [],
	);
	for (const change of changed.filter(
		(name) => !errors.includes(`${name}: object changed`),
	))
		console.log(`allowed ${change}`);
	for (const error of errors) console.error(error);
	console.log(
		`${compared} family objects compared, ${changed.length} changed, ${errors.length} failures`,
	);
	if (errors.length > 0) process.exitCode = 1;
} else if (command === "record" && left && positionals.length === 2) {
	const jobs = Number(values.jobs ?? "3");
	if (!Number.isInteger(jobs) || jobs < 1 || jobs > 3)
		throw new Error("--jobs must be 1, 2, or 3");
	const x64 = values["x64-allocation"]?.map((mode): Allocation => {
		if (mode !== "linear-scan" && mode !== "spill-only")
			throw new Error(`unknown allocation ${mode}`);
		return mode;
	});
	const options = optionSets(
		values.quick,
		x64 === undefined ? undefined : [...new Set(x64)],
	);
	const file = path.resolve(
		values.out ??
			path.join(resultsDirectory, values.quick ? "objects-quick.json" : "objects.json"),
	);
	const started = performance.now();
	const checkout = treeIdentity(path.resolve(left));
	await scratch(async (directory) => {
		const { input, identity } = freeze(
			directory,
			repositoryOption(values.repository),
			values.quick ? "quick" : "full",
		);
		const worker = prepareNodeWorker(
			adapter(path.join(directory, "checkout"), checkout.directory),
		);
		const sets: Record<string, SetRecord> = {};
		for (let index = 0; index < options.length; index += jobs) {
			const batch = options.slice(index, index + jobs);
			const results = await Promise.allSettled(
				batch.map((option) => run(worker, input, option)),
			);
			for (const [index, result] of results.entries()) {
				if (result.status === "rejected") throw result.reason;
				const option = batch[index]!;
				const name = optionName(option);
				const { families, emitted, codeBytes, objects } = result.value;
				sets[name] = { options: option, families: objects };
				console.log(
					`${name}: ${families} families, ${emitted} machine instructions, ${codeBytes} code bytes`,
				);
			}
		}
		writeJson(file, {
			schema: 1,
			compiler: checkout.sha256,
			sources: identity,
			optionsDigest: digest(JSON.stringify(options)),
			sets,
		});
	});
	console.log(
		`${options.length} option sets recorded in ${((performance.now() - started) / 1000).toFixed(2)} s to ${file}`,
	);
} else throw new Error(usage);
