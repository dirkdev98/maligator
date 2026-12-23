import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { parseArgs } from "node:util";
import { maligatorCacheDirectory } from "../../../src/cache-root.ts";
import { pinnedZigDownload } from "../../../src/toolchain-fetch.ts";
import type { Allocation } from "./records.ts";
import { writeJson } from "./records.ts";
import { resultsDirectory, runChecked, scratch } from "./setup.ts";
import { names } from "./workloads.mjs";

const usage = `Usage: node bench/poc/native-backends/count.ts <checkout> <arm64 pack.json> <x64 pack.json>
  [--x64-modes linear-scan,spill-only] [--out <report.json>]`;
const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: {
		help: { type: "boolean", short: "h" },
		"x64-modes": { type: "string" },
		out: { type: "string" },
	},
});
if (values.help) {
	console.log(usage);
	process.exit(0);
}
const [checkout, armPack, x64Pack] = positionals;
if (
	checkout === undefined ||
	armPack === undefined ||
	x64Pack === undefined ||
	positionals.length !== 3
)
	throw new Error(usage);
const modes = values["x64-modes"]?.split(",").map((mode): Allocation => {
	if (mode !== "linear-scan" && mode !== "spill-only")
		throw new Error(`unknown allocation ${mode}`);
	return mode;
});
const x64: ReadonlyArray<{ product: string; mode?: Allocation }> =
	modes === undefined
		? [{ product: "x64" }]
		: [...new Set(modes)].map((mode) => ({ product: `x64-${mode}`, mode }));
const arm = ["arm64", "arm64-spill"];
const source = path.join(import.meta.dirname, "workloads.mjs");
const file = path.resolve(values.out ?? path.join(resultsDirectory, "score.json"));
const zig = pinnedZigDownload(process.platform, process.arch, maligatorCacheDirectory());
if (zig === undefined || !existsSync(zig.executable))
	throw new Error(
		`the pinned Zig is required for ld.lld${zig ? ` at ${zig.executable}` : ""}`,
	);
const iterations: Readonly<Record<string, number>> = { calls: 242785 }; // Every other loop runs 1e6 times.
const counts: Record<string, Record<string, Array<number>>> = {};

await scratch(async (directory) => {
	const expected = new Map(
		names.map((name) => [name, runChecked(process.execPath, [source, name])]),
	);
	const record = (product: string, name: string, output: string, count: number) => {
		if (output !== expected.get(name))
			throw new Error(
				`${product} ${name}: ${JSON.stringify(output)}, Node ${JSON.stringify(expected.get(name))}`,
			);
		if (!Number.isSafeInteger(count) || count <= 0)
			throw new Error(`${product} ${name}: no instruction count`);
		((counts[product] ??= {})[name] ??= []).push(count);
	};
	writeFileSync(
		path.join(directory, "ld.lld"),
		'#!/bin/sh\nexec "$MALIGATOR_SCORE_ZIG" ld.lld "$@"\n',
		{ mode: 0o755 },
	);
	const build = (product: string, pack: string, mode?: Allocation) => {
		execFileSync(
			"nice",
			[
				"-n",
				"15",
				process.execPath,
				"src/driver/cli.ts",
				"build",
				source,
				"-o",
				path.join(directory, product),
				"--store",
				path.join(directory, `${product}.store`),
				"--workers",
				"0",
				"--persist",
				"off",
				"--pack",
				path.resolve(pack),
				...(mode === undefined ? [] : ["--allocation", mode]),
			],
			{
				cwd: checkout,
				env: {
					...process.env,
					PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
					MALIGATOR_SCORE_ZIG: zig.executable,
					MALIGATOR_CACHE_DIR: path.join(directory, "cache"),
				},
				stdio: ["ignore", "ignore", "inherit"],
			},
		);
	};
	build(arm[0]!, armPack);
	build(arm[1]!, armPack, "spill-only");
	for (const { product, mode } of x64) build(product, x64Pack, mode);
	for (const product of arm) {
		for (const name of names) {
			for (let run = 0; run < 3; run++) {
				const ran = spawnSync(
					"/usr/bin/time",
					["-l", path.join(directory, product), name],
					{ encoding: "utf8" },
				);
				if (ran.status !== 0)
					throw new Error(`${product} ${name} failed: ${ran.error ?? ran.stderr}`);
				record(
					product,
					name,
					ran.stdout,
					Number(/(\d+)\s+instructions retired/.exec(ran.stderr)?.[1]),
				);
			}
		}
	}
	writeFileSync(
		path.join(directory, "run.sh"),
		`set -e
(apt-get update -qq && apt-get install -y -qq valgrind) >/dev/null
one() { valgrind --tool=callgrind --callgrind-out-file=/dev/null "/w/$1" "$2" >"/tmp/$1.$2.out" 2>"/tmp/$1.$2.err"; echo $? >"/tmp/$1.$2.status"; }
for p in ${x64.map(({ product }) => product).join(" ")}; do
	n=0; for w in ${names.join(" ")}; do one $p $w & n=$((n + 1)); [ $((n % 3)) -ne 0 ] || wait; done; wait
	for w in ${names.join(" ")}; do echo "@@ $p $w $(cat /tmp/$p.$w.status) $(sed -n 's/.*Collected : //p' /tmp/$p.$w.err) $(base64 -w0 /tmp/$p.$w.out)"; done
done
`,
	);
	const docker = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
		encoding: "utf8",
	});
	const startOrbStack =
		docker.status !== 0 &&
		process.platform === "darwin" &&
		spawnSync("orbctl", ["status"], { encoding: "utf8" }).stdout?.trim() === "Stopped";
	let output: string;
	try {
		if (startOrbStack) runChecked("orbctl", ["start"]);
		output = runChecked("docker", [
			"run",
			"--rm",
			"--platform",
			"linux/amd64",
			"--cpus",
			"3",
			"-v",
			`${directory}:/w:ro`,
			"ubuntu:24.04",
			"sh",
			"/w/run.sh",
		]);
	} finally {
		if (startOrbStack) runChecked("orbctl", ["stop"]);
	}
	for (const line of output.split("\n").filter((text) => text.startsWith("@@ "))) {
		const [, product, name, status, count, value] = line.split(" ");
		if (status !== "0") throw new Error(`${product} ${name} exited with ${status}`);
		record(product!, name!, Buffer.from(value ?? "", "base64").toString(), Number(count));
	}
	const products = [...arm, ...x64.map(({ product }) => product)];
	const table: Record<string, Record<string, number>> = {};
	for (const name of names.filter((other) => other !== "empty")) {
		const per = (product: string) => {
			const count = counts[product]?.[name];
			const empty = counts[product]?.empty;
			if (count === undefined || empty === undefined)
				throw new Error(`${product} ${name} never ran`);
			const net = Math.min(...count) - Math.min(...empty);
			if (!(net > 0))
				throw new Error(`${product} ${name}: ${net} instructions more than an empty run`);
			return net / (iterations[name] ?? 1e6);
		};
		table[name] = Object.fromEntries(
			products.map((product) => [product, Number(per(product).toFixed(1))]),
		);
		for (const { product } of x64)
			table[name]![`${product} / arm64`] = Number(
				(per(product) / per("arm64")).toFixed(3),
			);
	}
	writeJson(file, {
		checkout: path.resolve(checkout),
		packs: { arm64: path.resolve(armPack), x64: path.resolve(x64Pack) },
		counts,
		score: table,
	});
	console.table(table);
	console.log(file);
});
