import type { GeneratedFile } from "../contracts/drift.ts";
import { staleGeneratedFiles, writeGeneratedFiles } from "../contracts/drift.ts";

/**
 * The command-line behaviour every generator shares: write the stale outputs, or with
 * `--check` leave them untouched and fail when any is stale.
 */
export function emitGeneratedFiles(
	files: ReadonlyArray<GeneratedFile>,
	check = process.argv.slice(2).includes("--check"),
): void {
	if (!check) {
		const written = writeGeneratedFiles(files);
		console.log(`Generated ${files.length} files; ${written.length} changed.`);
		for (const file of written) console.log(`  ${file}`);
		return;
	}
	const stale = staleGeneratedFiles(files);
	if (stale.length === 0) {
		console.log(`${files.length} generated files are current.`);
		return;
	}
	console.error(
		`Generated files are stale; run \`npm run generate:all\`:\n${stale.map((file) => `  ${file}`).join("\n")}`,
	);
	process.exitCode = 1;
}
