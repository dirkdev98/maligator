import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../store/store.ts";

let identity: string | undefined;

/**
 * The producer identity in every record key: the bytes of the compiler, driver and
 * store sources plus the parsers' own bytes and the version of Node's TypeScript
 * stripper, which turns a `.ts` module into the text the parser reads. Any change to code that can affect output
 * starts a disjoint key space instead of trusting records an older producer wrote.
 * It is computed once per process: a resident watch session keeps running the code
 * it loaded, so hashing the files again after an edit would label its records with
 * an identity whose code it does not run.
 */
export function compilerIdentity(): string {
	identity ??= hashSources();
	return identity;
}

function hashSources(): string {
	const sourceRoot = path.resolve(import.meta.dirname, "..");
	const parts = [
		"contracts/runtime/host-modules.ts",
		"src/assets.ts",
		"src/asset-producers.ts",
		"src/file-tree.ts",
	].flatMap((file) => [file, sha256(readFileSync(path.resolve(sourceRoot, "..", file)))]);
	for (const directory of ["compiler", "driver", "store"]) {
		const absolute = path.join(sourceRoot, directory);
		const files = readdirSync(absolute, { recursive: true, encoding: "utf8" })
			.filter((file) => file.endsWith(".ts"))
			.sort();
		for (const file of files) {
			parts.push(`${directory}/${file}`, sha256(readFileSync(path.join(absolute, file))));
		}
	}
	parts.push(
		"cjs-module-lexer",
		sha256(readFileSync(fileURLToPath(import.meta.resolve("cjs-module-lexer")))),
		"meriyah",
		sha256(readFileSync(fileURLToPath(import.meta.resolve("meriyah")))),
		"amaro",
		process.versions.amaro ?? "",
	);
	return sha256(parts.join("\n"));
}
