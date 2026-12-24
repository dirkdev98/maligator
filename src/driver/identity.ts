import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import { embeddedCompilerIdentity } from "#driver/embedded";
import { SOURCE_NODE_SURFACE_FILES } from "../../contracts/runtime/host-modules.ts";
import { sha256 } from "../store/store.ts";
import { Packages, PackageResolutionError, RealPaths } from "./resolve.ts";

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
let identity: string | undefined;

/**
 * What a released compiler takes for the root of its checkout, so that a release is the
 * same from every checkout and names no path of the machine that built it.
 */
export const RELEASED_SOURCE_ROOT = "/maligator";

/**
 * The producer identity in every record key: the bytes of every first-party module
 * the compiler, driver and store load, and the parsers' bytes. Keys change when any
 * of those inputs change, so the build discards older producer records.
 * A compiled driver returns the identity its build embedded, that of the sources it
 * was compiled from, since an installed copy has none to hash. On Node it is computed
 * once per process: a resident watch session keeps running the code it loaded, so
 * hashing the files again after an edit would label its records with an identity
 * whose code it does not run.
 */
export function compilerIdentity(): string {
	identity ??= embeddedCompilerIdentity ?? hashCompilerSources();
	return identity;
}

/**
 * The root of the Maligator checkout `file` belongs to: the directory of the nearest
 * package.json that names a package, when that package is `maligator`. Unnamed
 * package.json files only set a module type, so the search passes them.
 */
export function compilerCheckout(file: string): string | undefined {
	for (let directory = path.dirname(file); ;) {
		const name = packageName(directory);
		if (name !== undefined) return name === "maligator" ? directory : undefined;
		const parent = path.dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

function packageName(directory: string): string | undefined {
	const file = path.join(directory, "package.json");
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
		throw error;
	}
	let manifest: unknown;
	try {
		manifest = JSON.parse(text);
	} catch {
		throw new Error(`invalid package.json ${file}`);
	}
	const name =
		typeof manifest === "object" && manifest !== null
			? (manifest as { name?: unknown }).name
			: undefined;
	return typeof name === "string" ? name : undefined;
}

/**
 * Matches the specifier after `from`, after a side-effect `import` and in an
 * `import(...)` of a literal. It also matches type-only imports and such text in
 * comments and strings: an extra file only widens the identity, while a missed
 * import would let an edit reuse records the old code produced.
 */
const MODULE_SPECIFIER = /\b(?:from|import)\s*\(?\s*(["'`])([.#][^"'`\n]*)\1/g;

/**
 * Names the linker. The keys of what it makes hold its digest, so another linker alone
 * leaves compiled code valid.
 */
const LINKER_PINS = path.join("src", "linker-release.ts");

/**
 * The compiler identity of `checkout` as its sources on disk define it
 * now, the value that checkout's `compilerIdentity()` computes on Node. A compiled
 * driver embeds the one of the checkout it was compiled from, and a long-running tool
 * uses it to notice edits. The hashed modules are the compiler, driver and store
 * directories and everything they import, so a shared contract they load outside
 * those directories cannot fall out of the key. Compiler code names its modules with
 * literal specifiers; a computed one would escape this walk.
 * Package imports and the parsers resolve from the checkout with Node's conditions, never
 * from the running compiler, so any compiler hashes a checkout alike.
 */
export function hashCompilerSources(checkout = repositoryRoot): string {
	// Resolutions return real paths, so the walk must start from one too.
	const root = realpathSync(checkout);
	const linkerPins = path.join(root, LINKER_PINS);
	const inputs = diskInputs();
	const imports = new Packages(["node"], "import");
	const sources = new Set([
		...SOURCE_NODE_SURFACE_FILES.map((file) => path.join(root, file)),
		...["compiler", "driver", "store"].flatMap((directory) => {
			const absolute = path.join(root, "src", directory);
			return readdirSync(absolute, { recursive: true, encoding: "utf8" })
				.filter((file) => file.endsWith(".ts"))
				.map((file) => path.join(absolute, file));
		}),
	]);
	const digests = new Map<string, string>();
	// Set iteration visits the files added during the loop, so this walks the closure.
	for (const file of sources) {
		const bytes = readFileSync(file);
		digests.set(path.relative(root, file), sha256(bytes));
		for (const [, , specifier] of bytes.toString("utf8").matchAll(MODULE_SPECIFIER)) {
			const target = specifierPath(file, specifier!, imports, inputs);
			if (
				target !== undefined &&
				target !== linkerPins &&
				!sources.has(target) &&
				statSync(target, { throwIfNoEntry: false })?.isFile()
			)
				sources.add(target);
		}
	}
	const parts = [...digests.keys()].sort().flatMap((file) => [file, digests.get(file)!]);
	// The compiler requires cjs-module-lexer's CommonJS entry and imports meriyah.
	const manifest = path.join(root, "package.json");
	for (const [name, packages] of [
		["cjs-module-lexer", new Packages(["node"], "require")],
		["meriyah", imports],
	] as const) {
		const entry = packages.resolve(manifest, name, inputs);
		if (entry === undefined) throw new Error(`cannot find ${name} from ${root}`);
		parts.push(name, sha256(readFileSync(entry)));
	}
	return sha256(parts.join("\n"));
}

/** The file system as the package resolver reads it, for one consistent pass. */
function diskInputs() {
	const paths = new RealPaths();
	return {
		resolve: (file: string) => paths.resolve(file),
		read(file: string): { bytes: Uint8Array | null } {
			try {
				return { bytes: readFileSync(file) };
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR")
					return { bytes: null };
				throw error;
			}
		},
	};
}

/**
 * The path a specifier names, or undefined for a package import that does not resolve.
 * A matched mention that is no import may still name a missing file or a directory.
 */
function specifierPath(
	importer: string,
	specifier: string,
	packages: Packages,
	inputs: ReturnType<typeof diskInputs>,
): string | undefined {
	if (!specifier.startsWith("#")) return path.resolve(path.dirname(importer), specifier);
	try {
		return packages.resolve(importer, specifier, inputs);
	} catch (error) {
		if (error instanceof PackageResolutionError) return undefined;
		throw error;
	}
}
