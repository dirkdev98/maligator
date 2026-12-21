import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { embeddedCompilerIdentity } from "#driver/embedded";
import { TYPE_STRIPPER_IDENTITY } from "../compiler/compact-type-strip.ts";
import { sha256 } from "../store/store.ts";

const require = createRequire(import.meta.url);
const repositoryRoot = path.resolve(import.meta.dirname, "../..");
let identity: string | undefined;

/**
 * The producer identity in every record key: the bytes of every first-party module
 * the compiler, driver and store load, the parsers' bytes and the TypeScript erasure
 * version. Keys change when any of those inputs change, so the build discards older
 * producer records.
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
 * The identity a compiled driver built from this checkout embeds: that of the sources
 * on disk now, which it is compiled from. Only the checkout this compiler hashes can
 * be identified, so `importer`, the module that embeds it, must belong to it.
 */
export function checkoutCompilerIdentity(importer: string): string {
	const relative = path.relative(repositoryRoot, importer);
	if (
		relative === ".." ||
		relative.startsWith(`..${path.sep}`) ||
		path.isAbsolute(relative)
	)
		throw new Error(
			`only the Maligator sources at ${repositoryRoot} can embed this compiler's identity`,
		);
	return hashCompilerSources();
}

/**
 * Matches the specifier after `from`, after a side-effect `import` and in an
 * `import(...)` of a literal. It also matches type-only imports and such text in
 * comments and strings: an extra file only widens the identity, while a missed
 * import would let an edit reuse records the old code produced.
 */
const MODULE_SPECIFIER = /\b(?:from|import)\s*\(?\s*(["'`])([.#][^"'`\n]*)\1/g;

/**
 * The compiler identity of the sources on disk now, for a long-running tool that
 * notices edits. The hashed modules are the compiler, driver and store directories
 * and everything they import, so a shared contract they load outside those
 * directories cannot fall out of the key. Compiler code names its modules with
 * literal specifiers; a computed one would escape this walk.
 */
export function hashCompilerSources(): string {
	const sources = new Set(
		["compiler", "driver", "store"].flatMap((directory) => {
			const absolute = path.join(repositoryRoot, "src", directory);
			return readdirSync(absolute, { recursive: true, encoding: "utf8" })
				.filter((file) => file.endsWith(".ts"))
				.map((file) => path.join(absolute, file));
		}),
	);
	const digests = new Map<string, string>();
	// Set iteration visits the files added during the loop, so this walks the closure.
	for (const file of sources) {
		const bytes = readFileSync(file);
		digests.set(path.relative(repositoryRoot, file), sha256(bytes));
		for (const [, , specifier] of bytes.toString("utf8").matchAll(MODULE_SPECIFIER)) {
			const target = specifierPath(file, specifier!);
			if (
				target !== undefined &&
				!sources.has(target) &&
				statSync(target, { throwIfNoEntry: false })?.isFile()
			)
				sources.add(target);
		}
	}
	const parts = [...digests.keys()].sort().flatMap((file) => [file, digests.get(file)!]);
	parts.push(
		"cjs-module-lexer",
		sha256(readFileSync(require.resolve("cjs-module-lexer"))),
		"meriyah",
		sha256(readFileSync(fileURLToPath(import.meta.resolve("meriyah")))),
		TYPE_STRIPPER_IDENTITY,
	);
	return sha256(parts.join("\n"));
}

/**
 * The path a specifier names, or undefined for a package import that does not resolve.
 * A matched mention that is no import may still name a missing file or a directory.
 */
function specifierPath(importer: string, specifier: string): string | undefined {
	if (!specifier.startsWith("#")) return path.resolve(path.dirname(importer), specifier);
	// Package imports resolve the same from every module of this package.
	try {
		return fileURLToPath(import.meta.resolve(specifier));
	} catch {
		return undefined;
	}
}
