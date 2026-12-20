import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { format } from "oxfmt";
import type { FormatConfig } from "oxfmt";

/**
 * One output of a generator, relative to the working directory. `null` contents
 * mark a file the generator owns that must not exist, such as a table for a runtime
 * source that no longer defines entries.
 */
export interface GeneratedFile {
	readonly path: string;
	readonly contents: string | null;
}

let formatOptions: FormatConfig | undefined;

/**
 * Formats a TypeScript or JSON output with the repository's settings, so a
 * regenerated file is byte-identical to the checked-in one and `oxfmt --check`
 * agrees with the drift check.
 */
export async function formattedFile(
	file: string,
	contents: string,
): Promise<GeneratedFile> {
	formatOptions ??= JSON.parse(readFileSync(".oxfmtrc.json", "utf8")) as FormatConfig;
	const result = await format(file, contents, formatOptions);
	if (result.errors.length > 0) throw new Error(`Cannot format generated ${file}`);
	return { path: file, contents: result.code };
}

/** The outputs whose tracked contents differ from `files`. */
export function staleGeneratedFiles(files: ReadonlyArray<GeneratedFile>): Array<string> {
	return files.flatMap((file) => {
		const current = existsSync(file.path) ? readFileSync(file.path, "utf8") : null;
		return current === file.contents ? [] : [file.path];
	});
}

/**
 * Writes the stale outputs and returns their paths. An unchanged file keeps its
 * timestamp, so native builds that track it stay warm.
 */
export function writeGeneratedFiles(files: ReadonlyArray<GeneratedFile>): Array<string> {
	const stale = staleGeneratedFiles(files);
	for (const file of files) {
		if (!stale.includes(file.path)) continue;
		if (file.contents === null) {
			rmSync(file.path);
			continue;
		}
		mkdirSync(path.dirname(file.path), { recursive: true });
		writeFileSync(file.path, file.contents);
	}
	return stale;
}
