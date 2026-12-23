import { execFileSync, spawnSync } from "node:child_process";
import type { PreparedPack, RuntimePack } from "../../../src/runtime-pack/prepare.ts";

/** The `ld` argument vector contract v1 prescribes: application objects, then the pack. */
export function packLinkArguments(
	pack: RuntimePack,
	objects: ReadonlyArray<string>,
	output: string,
): Array<string> {
	return ["-o", output, ...objects, ...pack.linkInputs, ...pack.linkArgs];
}

export interface PackLink {
	readonly command: ReadonlyArray<string>;
	readonly durationMs: number;
	/** Linker diagnostics; a clean link against a consistent pack prints none. */
	readonly stderr: string;
}

/** Links with Apple `ld` invoked by name, as an application build does. */
export function linkWithPack(
	pack: RuntimePack,
	objects: ReadonlyArray<string>,
	output: string,
): PackLink {
	const args = packLinkArguments(pack, objects, output);
	const started = performance.now();
	const result = spawnSync("ld", args, { encoding: "utf8" });
	const durationMs = performance.now() - started;
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0) {
		throw new Error(`ld exited with ${String(result.status)}:\n${result.stderr}`);
	}
	return { command: ["ld", ...args], durationMs, stderr: result.stderr };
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
