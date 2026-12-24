import * as path from "node:path";
import { maligatorCacheDirectory } from "../src/cache-root.ts";
import { writeIntlData } from "../src/runtime-pack/intl-data.ts";
import { requireToolchain } from "../src/toolchain.ts";

/**
 * Writes the locale data of a runtime pack into a directory of its own, to look at it or
 * to compare it with that of another revision. Preparing a pack writes the same files.
 */
const [output] = process.argv.slice(2);
if (output === undefined)
	throw new Error("usage: node scripts/generate-intl-data.ts <new directory>");
const runtimeDirectory = path.resolve(import.meta.dirname, "../runtime");
const cacheDirectory = maligatorCacheDirectory();
const { cargo, rustc } = requireToolchain({
	rustDir: path.join(runtimeDirectory, "rust"),
	cacheDirectory,
}).tools;
if (cargo === undefined || rustc === undefined)
	throw new Error("generating the locale data requires Cargo and rustc");
const { path: index } = writeIntlData(
	{ runtimeDirectory, cacheDirectory, environment: process.env, cargo, rustc },
	path.resolve(output),
);
process.stdout.write(`${path.resolve(output, index)}\n`);
