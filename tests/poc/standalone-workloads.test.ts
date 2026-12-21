import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readPack } from "../../src/driver/pack.ts";
import {
	prepareStandaloneTemplate,
	standaloneTemplateRoot,
} from "../../src/driver/standalone/template.ts";
import { SPAWN_LOG } from "../fixtures/standalone-cold/spawn-trace.ts";
import type { SpawnLogEntry } from "../fixtures/standalone-cold/spawn-trace.ts";
import {
	buildsNative,
	preparedPack,
	removeProjects,
	scratchRoot,
	withSharedZigCache,
} from "./support.ts";

const repository = path.resolve(import.meta.dirname, "../..");
const cli = path.join(repository, "src/driver/cli.ts");
const prepare = path.join(repository, "src/driver/standalone/prepare.ts");
const preload = pathToFileURL(
	path.join(repository, "tests/fixtures/standalone-cold/spawn-trace.ts"),
).href;
const express = path.join(repository, "bench/http/express-server.cjs");

interface Trace {
	readonly launches: ReadonlyArray<unknown>;
	readonly details: { readonly installers: ReadonlyArray<string> };
}

function run(executable: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) {
	const result = spawnSync(executable, args, { encoding: "utf8", env, timeout: 30_000 });
	if (result.status !== 0) throw new Error(result.error?.message ?? result.stderr);
	return result.stdout;
}

async function expressResponse(executable: string, args: ReadonlyArray<string>) {
	const server = spawn(executable, args, {
		env: { ...process.env, PORT: "0", MAL_BENCH_CONTROL: "1" },
	});
	const exit = once(server, "exit");
	const lines = createInterface({ input: server.stdout });
	const timeout = setTimeout(() => server.kill(), 15_000);
	try {
		for await (const line of lines) {
			const port = /^PORT (\d+)$/.exec(line)?.[1];
			if (port === undefined) continue;
			const origin = `http://127.0.0.1:${port}`;
			const response = await fetch(`${origin}/middleware`, {
				signal: AbortSignal.timeout(5_000),
			});
			const body = await response.text();
			await fetch(`${origin}/__maligator_bench_exit`, {
				method: "POST",
				signal: AbortSignal.timeout(5_000),
			});
			expect(await exit).toEqual([0, null]);
			return { status: response.status, body };
		}
		throw new Error(`Express did not announce a listening port: ${executable}`);
	} finally {
		clearTimeout(timeout);
		server.kill();
		await exit;
	}
}

afterAll(removeProjects);

describe.skipIf(!buildsNative)(
	"standalone applications with prepared native imports",
	() => {
		let pack: string;
		let root: string;
		let isolated: NodeJS.ProcessEnv;
		let preparation: NodeJS.ProcessEnv;

		beforeAll(() => {
			pack = preparedPack();
			root = scratchRoot();
			for (const directory of ["bin", "home", "tmp"])
				mkdirSync(path.join(root, directory));
			symlinkSync(process.execPath, path.join(root, "bin", "node"));
			isolated = {
				PATH: path.join(root, "bin"),
				HOME: path.join(root, "home"),
				TMPDIR: path.join(root, "tmp"),
				SDKROOT: path.join(root, "missing"),
				DEVELOPER_DIR: path.join(root, "missing"),
				MALIGATOR_CACHE_DIR: path.join(root, "cache"),
				MALIGATOR_CACHE_MAINTENANCE: "off",
				NODE_OPTIONS: `--import=${preload}`,
			};
			preparation = withSharedZigCache({
				...process.env,
				MALIGATOR_CACHE_DIR: isolated.MALIGATOR_CACHE_DIR,
			});
		}, 20 * 60_000);

		const build = (
			entry: string,
			output: string,
			link: "linker" | "standalone",
			env: NodeJS.ProcessEnv,
			extra: ReadonlyArray<string> = [],
		): Trace => {
			run(
				process.execPath,
				[
					cli,
					"build",
					entry,
					"-o",
					output,
					"--pack",
					pack,
					"--store",
					`${output}.store`,
					"--persist",
					"off",
					"--link",
					link,
					"--workers",
					"2",
					"--coordinator-compiles",
					"--trace-brief",
					"--trace",
					`${output}.json`,
					...extra,
				],
				env,
			);
			return JSON.parse(readFileSync(`${output}.json`, "utf8")) as Trace;
		};

		const prepareFromControl = (entry: string, name: string) => {
			const control = build(
				entry,
				path.join(root, `${name}-control`),
				"linker",
				preparation,
			);
			prepareStandaloneTemplate(readPack(pack), {
				installers: control.details.installers,
				root: standaloneTemplateRoot(isolated),
			});
		};

		const standalone = (entry: string, name: string, extra?: ReadonlyArray<string>) => {
			const output = path.join(root, name);
			const log = `${output}.spawns`;
			const trace = build(
				entry,
				output,
				"standalone",
				{ ...isolated, [SPAWN_LOG]: log },
				extra,
			);
			const events = readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line) as SpawnLogEntry);
			expect(trace.launches).toEqual([]);
			expect(events.filter((event) => event.event === "start")).toEqual([]);
			return output;
		};

		it("serves the Express middleware response with no build-time subprocess", async () => {
			prepareFromControl(express, "express");
			const output = standalone(express, "express");
			expect(await expressResponse(output, [])).toEqual(
				await expressResponse(process.execPath, [express]),
			);
		}, 60_000);

		it("runs a Worker entry with no build-time subprocess", () => {
			const entry = path.join(root, "worker-main.mjs");
			writeFileSync(
				entry,
				`
import { Worker } from "node:worker_threads";
const worker = new Worker(new URL("./child.mjs", import.meta.url), { workerData: 21 });
worker.once("message", (value) => console.log(value));
`,
			);
			writeFileSync(
				path.join(root, "child.mjs"),
				`
import { parentPort, workerData } from "node:worker_threads";
parentPort.postMessage(workerData * 2);
`,
			);
			prepareFromControl(entry, "worker");
			expect(run(standalone(entry, "worker"), [])).toBe(run(process.execPath, [entry]));
		});

		it("calls a prepared C binding with no build-time subprocess", () => {
			const entry = path.join(root, "ffi-main.mjs");
			const config = path.join(root, "maligator.build.ts");
			writeFileSync(
				entry,
				'import { reading } from "maligator:ffi/readings"; console.log(reading());\n',
			);
			writeFileSync(
				config,
				`export default {
  ffi: { readings: { contract: "readings.ffi.ts", find: { includeDirs: ["."], sources: ["reading.c"] } } },
};\n`,
			);
			writeFileSync(
				path.join(root, "readings.ffi.ts"),
				'export default { headers: ["reading.h"] };\n',
			);
			writeFileSync(path.join(root, "reading.h"), "int reading(void);\n");
			writeFileSync(
				path.join(root, "reading.c"),
				'#include "reading.h"\nint reading(void) { return 42; }\n',
			);
			const nodeOracle = path.join(root, "node-oracle.mjs");
			writeFileSync(
				nodeOracle,
				`
import { registerHooks } from "node:module";
registerHooks({
	resolve(specifier, context, next) {
		if (specifier === "maligator:ffi/readings")
			return { shortCircuit: true, url: "data:text/javascript,export function reading() { return 42; }" };
		return next(specifier, context);
	}
});
`,
			);
			const id = path.basename(
				run(
					process.execPath,
					[prepare, "--pack", pack, "--installers", "console", "--ffi-config", config],
					preparation,
				).trim(),
			);
			const output = standalone(entry, "ffi", ["--ffi-template", id]);
			expect(run(output, [])).toBe(
				run(process.execPath, ["--import", nodeOracle, entry]),
			);
		});
	},
);
