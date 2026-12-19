import { readdirSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../store/store.ts";

/**
 * The producer identity in every record key: the bytes of the compiler, driver and
 * store sources plus the parser's own bytes. Any change to code that can affect output
 * starts a disjoint key space instead of trusting records an older producer wrote.
 */
export function compilerIdentity(): string {
	const sourceRoot = path.resolve(import.meta.dirname, "..");
	const parts: Array<string> = [];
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
		"meriyah",
		sha256(readFileSync(fileURLToPath(import.meta.resolve("meriyah")))),
	);
	return sha256(parts.join("\n"));
}
