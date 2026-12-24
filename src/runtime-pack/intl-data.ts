import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import {
	artifactActionKey,
	artifactOutput,
	artifactProducer,
	publishArtifactAction,
	readArtifactAction,
	withArtifactActionLock,
} from "../artifact-store.ts";
import { cargoCacheDirectory } from "../cache-root.ts";
import {
	INTL_DATA_DIRECTORY,
	INTL_DATA_INDEX,
	intlDataFile,
} from "../driver/intl-data.ts";
import type { IntlDataIndex } from "../driver/intl-data.ts";
import { packFile } from "../driver/pack.ts";
import type { PackFile } from "../driver/pack.ts";
import { hashDirectoryTrees } from "../file-tree.ts";
import { cargoBuildJobs } from "../rust-build.ts";
import { toolArguments } from "../toolchain.ts";
import type { ToolExecutable } from "../toolchain.ts";

/*
 * ICU4X's data crates and the tables in `runtime/intl-data` add up to some 14 MB of
 * files, so neither the repository nor the runtime's archive holds them: pack preparation
 * writes them from crates that Cargo.lock pins, which it downloads like the runtime's own.
 */

const STAGE = "intl-data-generator";
const PRODUCER = artifactProducer(STAGE, 1, "cargo-build");
const GENERATOR = "mal_intl_data";

export interface IntlDataTools {
	readonly runtimeDirectory: string;
	readonly cacheDirectory: string;
	readonly environment: Readonly<NodeJS.ProcessEnv>;
	readonly cargo: ToolExecutable;
	readonly rustc: ToolExecutable;
}

/** Names what the generator writes, which depends on its sources and crates alone. */
export function intlDataIdentity(runtimeDirectory: string): string {
	return hash(
		"sha256",
		JSON.stringify([
			hashDirectoryTrees({
				root: runtimeDirectory,
				directories: [path.join(runtimeDirectory, "intl-data")],
				include: ({ name }) => /\.(?:rs|toml|lock)$/.test(name),
				descend: ({ dirent }) => dirent.name !== "target",
			}),
			hash(
				"sha256",
				readFileSync(path.join(runtimeDirectory, "rust/src/intl_data_markers.rs")),
			),
		]),
	);
}

/** The generator, a program of the machine that prepares the pack, whatever the target. */
function generator(tools: IntlDataTools): string {
	const { runtimeDirectory, cacheDirectory, environment, cargo, rustc } = tools;
	const action = artifactActionKey(PRODUCER, {
		sources: intlDataIdentity(runtimeDirectory),
		rustc: rustc.version,
		platform: `${process.platform}-${process.arch}`,
	});
	const read = () => readArtifactAction(cacheDirectory, STAGE, PRODUCER, action);
	const built =
		read() ??
		withArtifactActionLock(cacheDirectory, STAGE, PRODUCER, action, () => {
			const raced = read();
			if (raced !== undefined) return raced;
			const target = path.join(cacheDirectory, "work", STAGE, "target");
			execFileSync(
				cargo.path,
				toolArguments(cargo, [
					"build",
					"--release",
					"--locked",
					"--manifest-path",
					path.join(runtimeDirectory, "intl-data/Cargo.toml"),
				]),
				{
					env: {
						...environment,
						PATH: `${path.dirname(cargo.path)}${path.delimiter}${environment.PATH ?? ""}`,
						CARGO_HOME: cargoCacheDirectory(environment),
						CARGO_TARGET_DIR: target,
						CARGO_BUILD_JOBS: String(cargoBuildJobs(environment)),
						RUSTC: rustc.path,
					},
					stdio: ["ignore", "pipe", "pipe"],
					maxBuffer: 64 * 1024 * 1024,
				},
			);
			return publishArtifactAction(cacheDirectory, STAGE, PRODUCER, action, [
				{ name: GENERATOR, file: path.join(target, "release", GENERATOR), mode: 0o755 },
			]);
		});
	return artifactOutput(built, GENERATOR).path;
}

/** The index as the generator writes it, which knows its files but not their digests. */
type GeneratedIndex = Omit<IntlDataIndex, "groups"> & {
	readonly groups: Readonly<
		Record<
			string,
			{ readonly services: ReadonlyArray<string>; readonly files: ReadonlyArray<string> }
		>
	>;
};

/**
 * Writes the locale data into the pack at `staging` and returns the entry of its index.
 * The generator fails for a marker of the runtime that it has no data for.
 */
export function writeIntlData(tools: IntlDataTools, staging: string): PackFile {
	const program = generator(tools);
	const directory = path.join(staging, INTL_DATA_DIRECTORY);
	mkdirSync(directory);
	// The store keeps its blobs without their mode.
	const scratch = mkdtempSync(path.join(staging, ".intl-data-"));
	try {
		const executable = path.join(scratch, GENERATOR);
		writeFileSync(executable, readFileSync(program), { mode: 0o755 });
		execFileSync(executable, [directory], { stdio: ["ignore", "pipe", "pipe"] });
	} finally {
		rmSync(scratch, { recursive: true });
	}
	const file = path.join(staging, INTL_DATA_INDEX);
	const { groups, ...generated } = JSON.parse(
		readFileSync(file, "utf8"),
	) as GeneratedIndex;
	const index: IntlDataIndex = {
		...generated,
		groups: Object.fromEntries(
			Object.entries(groups).map(([group, { services, files }]) => [
				group,
				{
					services,
					files: Object.fromEntries(
						files.map((name) => {
							const { size, sha256 } = packFile(staging, intlDataFile(group, name));
							return [name, [size, sha256]];
						}),
					),
				},
			]),
		),
	};
	writeFileSync(file, `${JSON.stringify(index)}\n`);
	return packFile(staging, INTL_DATA_INDEX);
}
