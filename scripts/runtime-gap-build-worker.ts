import { mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { buildMeasuredFixture } from "../src/test-harness.ts";
import { runtimeGapBuildConfig } from "./runtime-gap-build-config.ts";
import { runtimeGapFeatures } from "./runtime-gap-catalog.ts";
import { cleanTestEnvironment } from "./test-environment.ts";

function required(args: ReadonlyArray<string>, option: string): string {
	const index = args.indexOf(option);
	const value = index < 0 ? undefined : args[index + 1];
	if (value === undefined) throw new Error(`missing ${option}`);
	return value;
}

function main(args: ReadonlyArray<string>): void {
	const fixture = path.resolve(required(args, "--fixture"));
	const output = path.resolve(required(args, "--output"));
	const name = required(args, "--name");
	const config = runtimeGapBuildConfig(
		runtimeGapFeatures(JSON.parse(required(args, "--features"))),
	);
	const binaryDirectory = path.join(path.dirname(output), "runtime-gap-binaries");
	mkdirSync(binaryDirectory, { recursive: true });
	const result = buildMeasuredFixture({
		fixture,
		name,
		config,
		production: true,
		outDir: binaryDirectory,
		environment: cleanTestEnvironment(),
	});
	const report = {
		schema: 4,
		config,
		binaryPath: result.binaryPath,
		measurement: result.build,
		executableBytes: statSync(result.binaryPath).size,
	};
	mkdirSync(path.dirname(output), { recursive: true });
	writeFileSync(`${output}.tmp`, `${JSON.stringify(report, undefined, "\t")}\n`);
	renameSync(`${output}.tmp`, output);
}

main(process.argv.slice(2));
