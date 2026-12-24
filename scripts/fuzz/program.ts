import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Program } from "./generator.ts";

type Sources = Pick<Program, "source" | "files">;

export function buildConfig(program: Program) {
	return {
		entry: "case.mjs",
		outputName: "case",
		engine: {
			primordials: program.engine?.primordials ?? program.primordials ?? "locked",
			eval: program.engine?.eval ?? false,
			realms: program.engine?.realms ?? false,
			regexp: true,
			temporal: program.engine?.temporal ?? false,
			intl: { enabled: program.engine?.intl ?? false, languages: "all" },
		},
	};
}

export function sources(program: Sources) {
	return { ...program.files, "case.mjs": program.source };
}

/**
 * The shape a finding's signature names. The plain shape adds nothing, so plain findings
 * keep the signatures recorded before generators chose a shape and closed ones stay closed.
 */
export function signatureShape(program: Pick<Program, "shape">): Array<string> {
	return program.shape && program.shape !== "plain" ? [program.shape] : [];
}

// Single-file repros retain their original byte-for-byte digest.
export function programText(program: Sources): string {
	if (!program.files) return program.source;
	const files = sources(program);
	return `${JSON.stringify(files, Object.keys(files).sort(), 2)}\n`;
}

export function writeProgram(program: Program, directory: string) {
	for (const [path, source] of Object.entries(sources(program)))
		writeFileSync(join(directory, path), source, { flag: "wx" });
	writeFileSync(
		join(directory, "maligator.build.ts"),
		`export default ${JSON.stringify(buildConfig(program))};\n`,
		{ flag: "wx" },
	);
}
