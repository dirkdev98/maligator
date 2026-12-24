import { execFileSync, spawnSync } from "node:child_process";
import { pinnedLinker } from "#driver/linker";
import type { PreparedPack, RuntimePack } from "../../../src/runtime-pack/prepare.ts";

export interface PackLink {
	readonly command: ReadonlyArray<string>;
	readonly durationMs: number;
	/** Linker diagnostics; a clean link against a consistent pack prints none. */
	readonly stderr: string;
}

/** Links application objects before the pack's, as an application build does. */
export function linkWithPack(
	pack: RuntimePack,
	objects: ReadonlyArray<string>,
	output: string,
	systemArguments: ReadonlyArray<string> = [],
): PackLink {
	const args = [
		"-flavor",
		"darwin",
		"-o",
		output,
		...objects,
		...pack.linkInputs,
		...pack.linkArgs,
		...systemArguments,
	];
	const linker = pinnedLinker().path;
	const started = performance.now();
	const result = spawnSync(linker, args, { encoding: "utf8" });
	const durationMs = performance.now() - started;
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0) {
		throw new Error(`the linker exited with ${String(result.status)}:\n${result.stderr}`);
	}
	return { command: [linker, ...args], durationMs, stderr: result.stderr };
}

/**
 * Compiles a C stand-in for emitted code against nothing but the pack's `mal_poc.h`,
 * which shows the header is all an application needs. Only tests and measurements
 * compile C; the contract's application build never does.
 */
export function compileCApplication(
	prepared: PreparedPack,
	source: string,
	object: string,
): void {
	execFileSync(
		"cc",
		[
			"-std=c2x",
			"-O2",
			"-arch",
			"arm64",
			`-mmacosx-version-min=${prepared.pack.minimumOs}`,
			"-I",
			prepared.includeDirectory,
			"-c",
			source,
			"-o",
			object,
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
}

/**
 * Compiles a C test fixture that reaches runtime internals, with the flags of the
 * pack's own objects so its structure layouts match the archives.
 */
export function compileCFixture(
	prepared: PreparedPack,
	source: string,
	object: string,
	extraArguments: ReadonlyArray<string> = [],
): void {
	execFileSync(
		"cc",
		[...prepared.fixtureCompileArguments, ...extraArguments, "-c", source, "-o", object],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
}
