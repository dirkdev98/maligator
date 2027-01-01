import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import type { SystemDirectories } from "./compiler.ts";
import type { LibraryContract, ResolvedFind } from "./contract.ts";
import { FfiError } from "./ffi-error.ts";
import type { FfiInputs } from "./inputs.ts";
import { recordedAnswer } from "./recorded.ts";

interface Framework {
	readonly name: string;
	/** The program starts without it, and then finds its names missing. */
	readonly weak?: boolean;
}

/** One linker input of a resolved library, kept structured for cache identity. */
export type LinkInput =
	| { readonly kind: "archive"; readonly path: string }
	| {
			readonly kind: "shared";
			readonly path: string;
			readonly name: string;
			/**
			 * Where the program looks for it when it starts, unless the system's loader
			 * finds it by itself.
			 */
			readonly directory?: string;
	  }
	/** A library of the target's SDK, or on Linux one of glibc, which every program links. */
	| { readonly kind: "system"; readonly name: string }
	| ({ readonly kind: "framework" } & Framework)
	/** A pkg-config linker flag passed through, such as `-pthread`. */
	| { readonly kind: "flag"; readonly value: string };

export interface ResolvedLibrary {
	readonly name: string;
	readonly method: "pkg-config" | "paths" | "sources";
	readonly package?: string;
	readonly version?: string;
	/** Arguments that let the headers and sources compile: include paths, defines, flags. */
	readonly compileArguments: ReadonlyArray<string>;
	readonly link: "static" | "shared";
	readonly linkInputs: ReadonlyArray<LinkInput>;
	/** C sources compiled into the program. */
	readonly sources: ReadonlyArray<string>;
}

export interface DiscoveryOptions {
	readonly environment: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	/** Whether the target is another machine, which has none of this one's libraries. */
	readonly cross: boolean;
	/** Searched last on Linux, and refused in a cross build. */
	readonly system?: SystemDirectories | undefined;
	/** Receives the files that decide pkg-config's answers and where libraries were found. */
	readonly inputs: FfiInputs;
}

/** Split pkg-config output the way a POSIX shell would, honouring quotes and escapes. */
export function splitFlags(text: string): Array<string> {
	const tokens: Array<string> = [];
	let current = "";
	let inToken = false;
	let quote: string | undefined;
	for (let index = 0; index < text.length; index++) {
		const char = text[index]!;
		if (quote !== undefined) {
			if (char === quote) quote = undefined;
			else if (char === "\\" && quote === '"' && index + 1 < text.length)
				current += text[++index];
			else current += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			inToken = true;
		} else if (char === "\\" && index + 1 < text.length) {
			current += text[++index];
			inToken = true;
		} else if (/\s/.test(char)) {
			if (inToken) tokens.push(current);
			current = "";
			inToken = false;
		} else {
			current += char;
			inToken = true;
		}
	}
	if (inToken) tokens.push(current);
	return tokens;
}

class Unresolved extends Error {}

/** What pkg-config prints about a package, or why it can't. */
type PackageAnswer =
	| {
			readonly version: string;
			readonly cflags: string;
			readonly libs: string;
			readonly staticLibs: string;
	  }
	| { readonly failure: string };

/** Search paths that pkg-config leaves out of the flags it prints. */
const COMPILER_PATHS = [
	"CPATH",
	"C_INCLUDE_PATH",
	"CPLUS_INCLUDE_PATH",
	"OBJC_INCLUDE_PATH",
	"LIBRARY_PATH",
];

function describePackage(
	name: string,
	{ environment, inputs }: DiscoveryOptions,
): Exclude<PackageAnswer, { failure: string }> {
	const requested = environment.PKG_CONFIG?.trim() || "pkg-config";
	const programs = requested.includes(path.sep)
		? [path.resolve(requested)]
		: (environment.PATH ?? "")
				.split(path.delimiter)
				.map((directory) => path.resolve(directory || ".", requested));
	const ask = (args: ReadonlyArray<string>): string => {
		const result = spawnSync(requested, args, {
			env: environment,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.error !== undefined)
			throw new Unresolved(
				`cannot run ${requested}, which finds the package ${name}: ${result.error.message}`,
			);
		if (result.status !== 0)
			throw new Unresolved(
				`${requested} ${args.join(" ")} failed: ${result.stderr.trim() || `exit ${result.status}`}`,
			);
		return result.stdout.trim();
	};
	const answer = recordedAnswer<PackageAnswer>(
		{
			stage: "ffi-discovery",
			protocol: 1,
			request: {
				name,
				programs,
				directory: process.cwd(),
				environment: Object.entries(environment)
					.filter(
						([variable]) =>
							variable.startsWith("PKG_CONFIG") || COMPILER_PATHS.includes(variable),
					)
					.sort(([left], [right]) => (left < right ? -1 : 1)),
			},
			encode: (value) => [JSON.stringify(value)],
			decode: (data) => JSON.parse(data.toString("utf8")) as PackageAnswer,
			ask(observe) {
				observe(programs);
				let value: PackageAnswer;
				try {
					value = {
						version: ask(["--modversion", name]),
						cflags: ask(["--cflags", name]),
						libs: ask(["--libs", name]),
						staticLibs: ask(["--static", "--libs", name]),
					};
				} catch (error) {
					if (!(error instanceof Unresolved)) throw error;
					value = { failure: error.message };
				}
				let directories: Array<string>;
				try {
					directories = packageDirectories(environment, ask);
				} catch (error) {
					if (!(error instanceof Unresolved)) throw error;
					return { value, complete: false };
				}
				const { files, found, complete } = packageFiles(name, directories);
				observe(files);
				return { value, complete: complete && found === !("failure" in value) };
			},
		},
		inputs,
	);
	if ("failure" in answer) throw new Unresolved(answer.failure);
	return answer;
}

function packageDirectories(
	environment: NodeJS.ProcessEnv,
	ask: (args: ReadonlyArray<string>) => string,
): Array<string> {
	const builtIn =
		environment.PKG_CONFIG_LIBDIR ?? ask(["--variable=pc_path", "pkg-config"]);
	return [environment.PKG_CONFIG_PATH ?? "", builtIn]
		.flatMap((list) => list.split(path.delimiter))
		.filter((directory) => directory !== "")
		.map((directory) => path.resolve(directory));
}

/**
 * Where pkg-config looks for the description of `name` and of everything it requires,
 * up to the file it finds. Not `complete` when a requirement is computed, or is met by
 * something other than a file of its name.
 */
function packageFiles(
	name: string,
	directories: ReadonlyArray<string>,
): { files: Array<string>; found: boolean; complete: boolean } {
	const files: Array<string> = [];
	const locate = (required: string): string | undefined => {
		const candidates = required.endsWith(".pc")
			? [path.resolve(required)]
			: directories.flatMap((directory) => [
					path.join(directory, `${required}-uninstalled.pc`),
					path.join(directory, `${required}.pc`),
				]);
		const index = candidates.findIndex((candidate) => existsSync(candidate));
		files.push(...candidates.slice(0, index < 0 ? undefined : index + 1));
		return candidates[index];
	};
	const root = locate(name);
	if (root === undefined) return { files, found: false, complete: true };
	const pending = [root];
	const visited = new Set([name]);
	let complete = true;
	for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
		const text = readFileSync(file, "utf8").replaceAll(/\\\r?\n/g, " ");
		for (const [, list] of text.matchAll(/^Requires(?:\.\w+)?[ \t]*:([^#\r\n]*)/gm)) {
			if (list!.includes("$")) complete = false;
			const names = list!
				.replaceAll(/[<>=!]+\s*[^\s,]+/g, " ")
				.split(/[\s,]+/)
				.filter(Boolean);
			for (const required of names) {
				if (visited.has(required)) continue;
				visited.add(required);
				const located = locate(required);
				if (located === undefined) complete = false;
				else pending.push(located);
			}
		}
	}
	return { files, found: true, complete };
}

interface LinkFlags {
	readonly libraryDirs: Array<string>;
	readonly libraries: Array<string>;
	readonly frameworks: Array<Framework>;
	readonly flags: Array<string>;
	readonly files: Array<string>;
}

/** Packages also hand frameworks straight to the linker, which needs the SDK's stubs for them. */
const LINKER_FRAMEWORKS = /^-Wl(?:,-(?:weak_)?framework,[^,]+)+$/;

function parseLinkFlags(flags: ReadonlyArray<string>): LinkFlags {
	const tokens = flags.flatMap((flag) =>
		LINKER_FRAMEWORKS.test(flag) ? flag.split(",").slice(1) : [flag],
	);
	const parsed: LinkFlags = {
		libraryDirs: [],
		libraries: [],
		frameworks: [],
		flags: [],
		files: [],
	};
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (/^-(?:L|l|(?:weak_)?framework)$/.test(token)) {
			const value = tokens[++index];
			if (value === undefined) throw new Unresolved(`'${token}' without a value`);
			if (token === "-L") parsed.libraryDirs.push(value);
			else if (token === "-l") parsed.libraries.push(value);
			else if (token === "-framework") parsed.frameworks.push({ name: value });
			else parsed.frameworks.push({ name: value, weak: true });
		} else if (token.startsWith("-L")) parsed.libraryDirs.push(token.slice(2));
		else if (token.startsWith("-l")) parsed.libraries.push(token.slice(2));
		else if (token.startsWith("-")) parsed.flags.push(token);
		else parsed.files.push(token);
	}
	return parsed;
}

/**
 * The arguments for pkg-config's flags and the contract's own, which search the system's
 * directories when they name one or `linked` says that the library may be installed there.
 * Those come after the compiler's own directories: the distribution's glibc headers
 * declare what the target's glibc may lack.
 */
function compileArguments(
	flags: ReadonlyArray<string>,
	system: SystemDirectories | undefined,
	linked: boolean,
): Array<string> {
	const args = compileArgumentsFromFlags(flags);
	if (system === undefined) return args;
	const isSystem = (directory: string) =>
		system.include.includes(path.resolve(directory));
	const own: Array<string> = [];
	let searched = linked;
	for (let index = 0; index < args.length; index++) {
		const argument = args[index]!;
		const paired = argument === "-isystem";
		const directory = paired
			? args[index + 1]
			: /^-(?:I|isystem)(.+)$/.exec(argument)?.[1];
		if (directory !== undefined && isSystem(directory)) {
			searched = true;
			if (paired) index++;
		} else own.push(argument);
	}
	return searched
		? [...own, ...system.include.flatMap((directory) => ["-idirafter", directory])]
		: own;
}

function compileArgumentsFromFlags(tokens: ReadonlyArray<string>): Array<string> {
	const result: Array<string> = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		const value = tokens[index + 1];
		if ((token === "-I" || token === "-D") && value !== undefined) {
			result.push(`${token}${value}`);
			index++;
		} else if (token === "-isystem" && value !== undefined) {
			result.push(token, value);
			index++;
		} else if (!token.startsWith("-std=")) {
			// Binding units compile as C23, so a package's own language standard cannot apply.
			result.push(token);
		}
	}
	return result;
}

function sharedExtensions(platform: NodeJS.Platform): ReadonlyArray<string> {
	return platform === "darwin" ? [".dylib", ".tbd"] : [".so"];
}

/** glibc's libraries, which a runtime pack brings for the oldest glibc programs run on. */
const GLIBC_LIBRARIES = new Set(["c", "dl", "m", "pthread", "resolv", "rt", "util"]);

/**
 * What a linker script names that stands in for a shared library, such as
 * `INPUT(libncurses.so.6 -ltinfo)`, or undefined for a library.
 */
function linkerScriptNames(file: string): Array<string> | undefined {
	const text = readFileSync(file, "latin1");
	if (!/^\s*(?:\/\*|INPUT|GROUP|OUTPUT_FORMAT)/.test(text)) return undefined;
	return text
		.replaceAll(/\/\*[^]*?\*\/|OUTPUT_FORMAT\s*\([^)]*\)/g, " ")
		.split(/[\s,()]+/)
		.filter((word) => word !== "" && !["INPUT", "GROUP", "AS_NEEDED"].includes(word));
}

interface LinkRequest {
	/** Libraries that the headers belong to. */
	readonly primary: ReadonlyArray<string>;
	/** What their archives need, which their shared libraries name themselves. */
	readonly dependencies?: ReadonlyArray<string>;
	readonly libraryDirs: ReadonlyArray<string>;
	readonly frameworks: ReadonlyArray<Framework>;
	readonly flags?: ReadonlyArray<string>;
	readonly files?: ReadonlyArray<string>;
	readonly link: "static" | "shared" | undefined;
}

/** One input per framework, weak only when nothing asks for it without that. */
function frameworkInputs(frameworks: ReadonlyArray<Framework>): Array<LinkInput> {
	const needed = new Set(
		frameworks.flatMap(({ name, weak }) => (weak === true ? [] : [name])),
	);
	return [...new Set(frameworks.map(({ name }) => name))].map((name) => ({
		kind: "framework",
		name,
		...(needed.has(name) ? {} : { weak: true }),
	}));
}

function linkInputs(
	{
		primary,
		dependencies = [],
		libraryDirs,
		frameworks,
		flags = [],
		files = [],
		link: requested,
	}: LinkRequest,
	{ platform, system, inputs: observed }: DiscoveryOptions,
): { link: "static" | "shared"; inputs: Array<LinkInput> } {
	const systemDirs = system?.library ?? [];
	const directories = [...new Set([...libraryDirs, ...systemDirs])];
	const lookup = (extensions: ReadonlyArray<string>) => (name: string) => {
		for (const directory of directories)
			for (const extension of extensions) {
				const candidate = path.join(directory, `lib${name}${extension}`);
				observed.observe([candidate]);
				if (existsSync(candidate)) return candidate;
			}
		return undefined;
	};
	const findArchive = lookup([".a"]);
	const findShared = lookup(sharedExtensions(platform));
	const inGlibc = (name: string) => platform === "linux" && GLIBC_LIBRARIES.has(name);
	const own = primary.filter((name) => !inGlibc(name));
	const withoutArchive = own.filter((name) => findArchive(name) === undefined);
	// A Mac's linker searches the SDK for what isn't found here; the Linux link has no such place.
	const unavailable = (names: ReadonlyArray<string>) =>
		platform === "linux"
			? names.filter(
					(name) =>
						!inGlibc(name) &&
						findShared(name) === undefined &&
						(requested === "shared" || findArchive(name) === undefined),
				)
			: [];
	const located = own.filter(
		(name) => !withoutArchive.includes(name) || findShared(name) !== undefined,
	);
	const link =
		requested ??
		(located.length > 0 &&
		located.every((name) => !withoutArchive.includes(name)) &&
		unavailable(dependencies).length === 0
			? "static"
			: "shared");
	const searched = directories.join(", ") || "no directory; name one in 'libraryDirs'";
	if (link === "static" && withoutArchive.length > 0)
		throw new Unresolved(
			`no static archive for ${withoutArchive.map((name) => `lib${name}.a`).join(", ")} in ${searched}`,
		);
	// Shared libraries carry their own dependencies; archives need them on the link line.
	const linksArchives =
		link === "static" ||
		(requested === undefined &&
			own.some(
				(name) => !withoutArchive.includes(name) && findShared(name) === undefined,
			));
	const missing = unavailable([...own, ...(linksArchives ? dependencies : [])]);
	if (missing.length > 0)
		throw new Unresolved(
			`no ${requested === "shared" ? "shared library" : "library"} for ${missing.map((name) => `-l${name}`).join(", ")} in ${searched}`,
		);
	const inputs: Array<LinkInput> = [];
	const seen = new Set<string>();
	const addFile = (file: string, name = path.basename(file)): void => {
		if (file.endsWith(".a")) {
			inputs.push({ kind: "archive", path: file });
			return;
		}
		const directory = path.dirname(file);
		const names = platform === "linux" ? linkerScriptNames(file) : undefined;
		if (names === undefined) {
			inputs.push({
				kind: "shared",
				path: file,
				name,
				...(systemDirs.includes(directory) ? {} : { directory }),
			});
			return;
		}
		observed.observe([file]);
		for (const entry of names)
			if (entry.startsWith("-l")) add(entry.slice(2), false);
			else addFile(path.resolve(directory, entry));
	};
	const add = (name: string, preferStatic: boolean): void => {
		if (seen.has(name)) return;
		seen.add(name);
		const file = inGlibc(name)
			? undefined
			: ((preferStatic ? findArchive(name) : undefined) ??
				findShared(name) ??
				(requested === "shared" ? undefined : findArchive(name)));
		if (file === undefined) inputs.push({ kind: "system", name });
		else addFile(file, name);
	};
	for (const name of primary) add(name, link === "static");
	if (linksArchives) for (const name of dependencies) add(name, link === "static");
	for (const file of files) addFile(file);
	inputs.push(...frameworkInputs(frameworks));
	for (const value of flags) inputs.push({ kind: "flag", value });
	return { link, inputs };
}

const TARGET_LIBRARIES =
	"copy the target's headers and libraries into the project and name them in 'includeDirs', 'libraryDirs' and 'libraries'";

/** A cross build can't use what this machine installed for itself. */
function refuseSystemDirectories(
	files: ReadonlyArray<string>,
	system: SystemDirectories,
): void {
	const own = [...system.include, ...system.library];
	const found = files.find((file) =>
		own.some(
			(directory) => file === directory || file.startsWith(`${directory}${path.sep}`),
		),
	);
	if (found !== undefined)
		throw new Unresolved(
			`${found} belongs to this machine, not to the target; ${TARGET_LIBRARIES}`,
		);
}

function resolveAlternative(
	library: LibraryContract,
	find: ResolvedFind,
	options: DiscoveryOptions,
): ResolvedLibrary {
	for (const source of find.sources) {
		if (!existsSync(source)) throw new Unresolved(`source not found: ${source}`);
	}
	for (const directory of find.includeDirs) {
		if (!existsSync(directory))
			throw new Unresolved(`include directory not found: ${directory}`);
	}
	const explicitCompile = [
		...find.includeDirs.map((directory) => `-I${directory}`),
		...Object.entries(find.defines).map(([name, value]) =>
			value === "" ? `-D${name}` : `-D${name}=${value}`,
		),
	];
	const frameworks = find.frameworks.map((name) => ({ name }));
	if (frameworks.length > 0 && options.platform !== "darwin") {
		throw new Unresolved("frameworks are only available on macOS");
	}

	if (find.pkgConfig !== undefined) {
		if (options.cross) {
			throw new Unresolved(
				`pkg-config describes this machine's libraries, not the target's; ${TARGET_LIBRARIES}`,
			);
		}
		const name = find.pkgConfig;
		const described = describePackage(name, options);
		const { version } = described;
		const cflags = splitFlags(described.cflags);
		const libs = parseLinkFlags(splitFlags(described.libs));
		const staticLibs = parseLinkFlags(splitFlags(described.staticLibs));
		const libraryDirs = [
			...new Set([...find.libraryDirs, ...libs.libraryDirs, ...staticLibs.libraryDirs]),
		];
		const primary = [...new Set([...libs.libraries, ...find.libraries])];
		const resolved = linkInputs(
			{
				primary,
				dependencies: [...new Set(staticLibs.libraries)].filter(
					(entry) => !primary.includes(entry),
				),
				libraryDirs,
				frameworks: [...frameworks, ...libs.frameworks, ...staticLibs.frameworks],
				flags: [...new Set([...libs.flags, ...staticLibs.flags])],
				files: libs.files,
				link: library.link,
			},
			options,
		);
		if (find.sources.length > 0 && resolved.link === "shared") {
			throw new Unresolved("sources always link statically");
		}
		return {
			name: library.name,
			method: "pkg-config",
			package: name,
			version,
			compileArguments: compileArguments(
				[...cflags, ...explicitCompile],
				options.system,
				true,
			),
			link: resolved.link,
			linkInputs: resolved.inputs,
			sources: find.sources,
		};
	}

	if (find.libraries.length > 0) {
		const resolved = linkInputs(
			{
				primary: find.libraries,
				libraryDirs: find.libraryDirs,
				frameworks,
				link: library.link,
			},
			options,
		);
		if (find.sources.length > 0 && resolved.link === "shared") {
			throw new Unresolved("sources always link statically");
		}
		return {
			name: library.name,
			method: "paths",
			compileArguments: compileArguments(explicitCompile, options.system, true),
			link: resolved.link,
			linkInputs: resolved.inputs,
			sources: find.sources,
		};
	}

	if (library.link === "shared") throw new Unresolved("sources always link statically");
	return {
		name: library.name,
		method: "sources",
		compileArguments: compileArguments(explicitCompile, options.system, false),
		link: "static",
		linkInputs: frameworkInputs(frameworks),
		sources: find.sources,
	};
}

/** Resolve the first discovery alternative that works on this machine. */
export function resolveLibrary(
	library: LibraryContract,
	options: DiscoveryOptions,
): ResolvedLibrary {
	const failures: Array<string> = [];
	for (const find of library.find) {
		try {
			if (options.cross && options.system !== undefined)
				refuseSystemDirectories(
					[
						...library.headers.filter((header) => path.isAbsolute(header)),
						...find.includeDirs,
						...find.libraryDirs,
					],
					options.system,
				);
			const system = options.cross ? undefined : options.system;
			return resolveAlternative(library, find, { ...options, system });
		} catch (error) {
			if (!(error instanceof Unresolved)) throw error;
			failures.push(error.message);
		}
	}
	throw new FfiError(
		`cannot find the C library '${library.name}'; install it or correct 'find' in its contract:\n${failures.map((failure) => `  - ${failure}`).join("\n")}`,
	);
}
