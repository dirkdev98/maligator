import { spawnSync } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { ToolExecutable } from "../toolchain.ts";
import { toolArguments } from "../toolchain.ts";

/**
 * What a compiler driver adds to a glibc executable's link besides the startup object,
 * which the pack compiles itself: the C++ runtime, libunwind and compiler-rt archives,
 * the glibc link stubs, and the flags that select the loader and the executable's form.
 */
export interface GlibcLink {
	/**
	 * In link order, since the first definition wins: compiler-rt comes after glibc and
	 * has its own `exp` and `memcpy`, which are less exact and slower.
	 */
	readonly libraries: ReadonlyArray<GlibcLibrary>;
	readonly flags: ReadonlyArray<string>;
}

export interface GlibcLibrary {
	readonly file: string;
	/** A glibc link stub, for `--as-needed`: only one a definition comes from is loaded. */
	readonly shared: boolean;
}

const probeName = "mal_pack_probe";
// Flags that take the next token as their value and stay part of the link.
const valueFlags = new Set(["--entry", "-z", "-m", "--dynamic-linker"]);
const flags =
	/^(?:-pie|-znow|--eh-frame-hdr|--gc-sections|--build-id=\w+|--image-base=\d+)$/;
// Stripping, which the probe asks for the sake of its libraries, diagnostics, LTO code
// generation, which no pack input uses since bitcode is rejected, and the search path Zig
// adds for libraries it names by absolute path.
const ignoredValueFlags = new Set(["-mllvm"]);
const ignoredFlags = /^(?:--error-limit=\d+|-O\d|-L\/|-s|--strip-all)$/;
const startupObject = "Scrt1.o";

/**
 * Links a probe executable with Zig's driver for `cc`'s target and reads the final
 * `ld.lld` command it reports. `libraries` are the `-l` flags the runtime links
 * with. A token the reader does not know stops preparation, since guessing its
 * meaning could link a subtly different executable than the C driver would.
 */
export function glibcLink(
	cc: ToolExecutable,
	libraries: ReadonlyArray<string>,
	environment: NodeJS.ProcessEnv,
	scratch: string,
): GlibcLink {
	const source = path.join(scratch, `${probeName}.c`);
	const output = path.join(scratch, probeName);
	writeFileSync(source, "int main(void) { return 0; }\n");
	const result = spawnSync(
		cc.path,
		// Zig strips the libraries that it builds along with the probe, whose debug
		// information names directories of this machine.
		toolArguments(cc, ["-O2", "-pie", "-s", "-v", source, "-o", output, ...libraries]),
		{ cwd: scratch, env: environment, encoding: "utf8" },
	);
	if (result.error !== undefined) throw result.error;
	if (result.status !== 0)
		throw new Error(`the glibc link probe failed:\n${result.stderr}`);
	// Zig reports the commands it runs on stderr.
	return parseLinkCommand(result.stderr, output);
}

/** Reads Zig's final `ld.lld` command, the one that wrote `output`. */
function parseLinkCommand(report: string, output: string): GlibcLink {
	const command = report
		.split("\n")
		.map((line) => line.trim().split(/\s+/))
		.findLast(
			(tokens) =>
				tokens[0] === "ld.lld" &&
				tokens.some((token, i) => token === "-o" && tokens[i + 1] === output),
		);
	if (command === undefined) throw new Error("Zig reported no final ld.lld command");
	const libraries: Array<GlibcLibrary> = [];
	const kept: Array<string> = [];
	let asNeeded = false;
	for (let index = 1; index < command.length; index++) {
		const token = command[index]!;
		if (valueFlags.has(token)) {
			const value = command[++index];
			if (value === undefined) throw new Error(`ld.lld ${token} has no value`);
			kept.push(token, value);
		} else if (ignoredValueFlags.has(token) || token === "-o") {
			index++;
		} else if (flags.test(token)) {
			kept.push(token);
		} else if (token === "--as-needed") {
			asNeeded = true;
		} else if (ignoredFlags.test(token)) {
			continue;
		} else if (path.isAbsolute(token)) {
			if (!statSync(token, { throwIfNoEntry: false })?.isFile())
				throw new Error(`Zig's link input ${token} is not a file`);
			const name = path.basename(token);
			if (name === `${probeName}.o` || name === startupObject) continue;
			if (/\.so(?:\.\d+)*$/.test(name)) {
				// Without --as-needed every stub would become a dependency of the executable.
				if (!asNeeded) throw new Error(`Zig links ${name} without --as-needed`);
				libraries.push({ file: token, shared: true });
			} else if (name.endsWith(".a")) libraries.push({ file: token, shared: false });
			else throw new Error(`Zig's link input ${token} is not a library`);
		} else {
			throw new Error(`Zig's link command has an unknown argument: ${token}`);
		}
	}
	return { libraries, flags: kept };
}
