// The program `train-cli-feedback.ts` records: the compiler work the native CLI does
// for `build --print` and for `run`, over each input on the command line. It calls the
// compiler in-process instead of running the CLI entry, whose compile workers and
// native services exist only in the product binary. Feedback keys sites by source
// function, so the compiler functions recorded here match the CLI build.
import * as path from "node:path";
import { resolveBuildConfig } from "../src/build-config.ts";
import { stripCompactTypes } from "../src/compiler/frontend/compact-type-strip.ts";
import { compileEntrypoint } from "../src/compiler/pipeline/compile-program.ts";
import { emitProgramTranslationUnits } from "../src/compiler/target/emit-program-image.ts";
import { serializeRuntimeImage } from "../src/compiler/target/program-image-codec.ts";

const inputs = process.argv.slice(2);
if (inputs.length === 0) throw new Error("usage: cli-feedback-workload <input>...");

const buildConfig = resolveBuildConfig({});
for (const input of inputs) {
	const entrypoint = path.resolve(input);
	const startedAt = Date.now();
	const production = compileEntrypoint(entrypoint, {
		stripTypes: stripCompactTypes,
		buildConfig,
		optimization: "full",
	});
	const units = emitProgramTranslationUnits(production, { toolchainBridge: true });
	const codeUnits = units.reduce((total, unit) => total + unit.sourceCodeUnits, 0);
	const development = compileEntrypoint(entrypoint, {
		stripTypes: stripCompactTypes,
		buildConfig,
		optimization: "development",
	});
	const wireBytes = serializeRuntimeImage(development.runtime).length;
	console.log(
		JSON.stringify({ input, codeUnits, wireBytes, ms: Date.now() - startedAt }),
	);
}
