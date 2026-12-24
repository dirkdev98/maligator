import { mkdirSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { loadBuildConfig, resolveBuildConfig } from "../src/build-config.ts";
import { developmentInstallation } from "../src/installation-node.ts";
import { requireWasmToolchain } from "../src/toolchain.ts";
import { buildWasmEngine, probeWasmToolchain } from "../src/wasm-build.ts";

const { values } = parseArgs({
	options: {
		doctor: { type: "boolean" },
		entry: { type: "string" },
		config: { type: "string" },
		output: { type: "string" },
		help: { type: "boolean" },
	},
});
if (values.help === true) {
	console.log(
		"Build an engine-only wasm32-wasip1 reactor.\nUsage: npm run wasm:build -- [--entry file] [--config file] [--output file.wasm]\nDoctor: npm run wasm:doctor",
	);
} else if (values.doctor === true) {
	const toolchain = requireWasmToolchain(process.cwd());
	mkdirSync(".cache", { recursive: true });
	probeWasmToolchain(process.cwd(), toolchain);
	console.log(JSON.stringify({ ...toolchain, reactorProbe: "passed" }, null, 2));
} else {
	const config =
		values.config === undefined
			? resolveBuildConfig({
					engine: {
						eval: false,
						realms: false,
						regexp: true,
						temporal: false,
						intl: { enabled: false },
					},
				})
			: (
					await loadBuildConfig(values.config, {
						projectRoot: process.cwd(),
						runtimePack: developmentInstallation(path.join(import.meta.dirname, "../src"))
							.runtimePack,
						environment: process.env,
						report: (line) => process.stderr.write(`${line}\n`),
					})
				).config;
	const entry = values.entry ?? config.entry;
	if (entry === undefined) {
		throw new Error("wasm:build needs --entry or an entry in the build config");
	}
	buildWasmEngine({
		root: process.cwd(),
		entry,
		config,
		output: path.resolve(values.output ?? ".cache/wasm/engine.wasm"),
	});
}
