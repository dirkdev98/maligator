/**
 * Builds an entry of the project in the working directory as a portable image and prints
 * the path of an executable that runs it on the interpreter. The CLI only writes native
 * executables; the image and its runner come from the native test harness.
 *
 * Usage: node scripts/fuzz/portable-build.ts <entry>
 */
import * as path from "node:path";
import { loadBuildConfig } from "../../src/build-config.ts";
import { developmentInstallation } from "../../src/installation-node.ts";
import { buildNativeBinary } from "../../src/test-harness.ts";

const entry = process.argv[2];
if (entry === undefined) {
	process.stderr.write("usage: node scripts/fuzz/portable-build.ts <entry>\n");
	process.exit(2);
}
try {
	const { config } = await loadBuildConfig(undefined, {
		projectRoot: process.cwd(),
		runtimePack: developmentInstallation(path.join(import.meta.dirname, "../../src"))
			.runtimePack,
		environment: process.env,
		report: (line) => process.stderr.write(`${line}\n`),
	});
	const launcher = buildNativeBinary({
		fixture: entry,
		name: path.parse(entry).name,
		compiled: false,
		production: true,
		config,
		outDir: path.resolve(".cache/portable"),
	});
	process.stdout.write(`${launcher}\n`);
} catch (error) {
	process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
