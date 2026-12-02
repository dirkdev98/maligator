import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Program } from "./generator.ts";

type Sources = Pick<Program, "source" | "files">;

export function sources(program: Sources) {
	return { ...program.files, "case.mjs": program.source };
}

// Single-file repros retain their original byte-for-byte digest.
export function programText(program: Sources): string {
	if (!program.files) return program.source;
	const files = sources(program);
	return `${JSON.stringify(files, Object.keys(files).sort(), 2)}\n`;
}

export function writeProgram(program: Sources, directory: string) {
	for (const [path, source] of Object.entries(sources(program)))
		writeFileSync(join(directory, path), source, { flag: "wx" });
}
