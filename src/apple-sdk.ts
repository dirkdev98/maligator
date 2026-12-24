import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { readStub, writeStub } from "./apple-stubs.ts";
import type { StubLibrary } from "./apple-stubs.ts";

export interface MacosSdk {
	readonly path: string;
	readonly version: string;
}

/**
 * The directory of Apple's developer tools, or undefined on a Mac without them. Ask
 * this before starting `xcrun` or a tool in `/usr/bin`: those open an install dialog
 * when the tools are missing. `xcode-select` also succeeds for a `DEVELOPER_DIR` that
 * holds no tools, so the compiler has to be there too.
 */
export function appleDeveloperDirectory(
	environment: NodeJS.ProcessEnv,
): string | undefined {
	const selected = spawnSync("/usr/bin/xcode-select", ["-p"], {
		env: environment,
		encoding: "utf8",
	});
	if (selected.status !== 0) return undefined;
	const directory = selected.stdout.trim();
	return ["usr/bin/clang", "Toolchains/XcodeDefault.xctoolchain/usr/bin/clang"].some(
		(compiler) => existsSync(path.join(directory, compiler)),
	)
		? directory
		: undefined;
}

export const APPLE_TOOLS_MISSING =
	"compiling C needs Apple's command-line tools; install them with xcode-select --install";

/** The macOS SDK that this machine compiles C against. */
export function macosSdk(environment: NodeJS.ProcessEnv): MacosSdk {
	if (appleDeveloperDirectory(environment) === undefined)
		throw new Error(APPLE_TOOLS_MISSING);
	const query = (what: string) =>
		execFileSync("/usr/bin/xcrun", ["--sdk", "macosx", what], {
			env: environment,
			encoding: "utf8",
		}).trim();
	return { path: query("--show-sdk-path"), version: query("--show-sdk-version") };
}

/** What a link's own flags name with `-l` and `-framework`. */
export interface SystemImports {
	readonly libraries?: ReadonlyArray<string>;
	readonly frameworks?: ReadonlyArray<string>;
}

/**
 * Link arguments for objects this machine's C compiler made, which may import anything its
 * SDK has, on top of the names a runtime pack lists for its own code. The linker reads
 * copies of the SDK's stubs, written under `directory`, that describe arm64 only: an SDK
 * may name architectures the linker doesn't know, and it rejects a stub that does.
 */
export function sdkLinkArguments(
	sdk: string,
	directory: string,
	{ libraries = [], frameworks = [] }: SystemImports = {},
): Array<string> {
	const written = new Set<string>();
	const add = (stub: string): boolean => {
		if (written.has(stub)) return true;
		const source = path.join(sdk, stub);
		if (!existsSync(source)) return false;
		written.add(stub);
		const described = readStub(readFileSync(source, "utf8"), source);
		const file = path.join(directory, stub);
		mkdirSync(path.dirname(file), { recursive: true });
		writeFileSync(file, writeStub(described));
		addReexports(described);
		return true;
	};
	/** A library may pass on another one that has a stub file of its own. */
	const addReexports = (described: ReadonlyArray<StubLibrary>) => {
		const own = new Set(described.map(({ installName }) => installName));
		for (const { reexports } of described)
			for (const name of reexports)
				if (!own.has(name)) add(`${name.replace(/\.dylib$/, "")}.tbd`);
	};
	// A name the SDK lacks may be in a directory that the caller's own flags search.
	for (const name of ["System", "c++", ...libraries]) add(`usr/lib/lib${name}.tbd`);
	for (const name of frameworks)
		add(`System/Library/Frameworks/${name}.framework/${name}.tbd`);
	return [
		"-syslibroot",
		directory,
		"-L/usr/lib",
		"-F/System/Library/Frameworks",
		"-lSystem",
		"-lc++",
	];
}
