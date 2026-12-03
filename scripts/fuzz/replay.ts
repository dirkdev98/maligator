import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { generate } from "./generator.ts";
import type { Program } from "./generator.ts";
import type { Phase, PhaseValues } from "./perf.ts";
import { programText } from "./program.ts";
import { digest, root } from "./runner.ts";

export interface Repro {
	signature: string;
	phase?: Phase;
	iterations?: PhaseValues;
	seed: number;
	recipe: Array<number>;
	generator: string;
	digest: string;
}

export function revision(): string {
	return execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: root,
		encoding: "utf8",
	}).trim();
}

export async function regenerate(
	seed: number,
	recipe: Array<number> | undefined,
	generator: string,
	expected?: string,
): Promise<Program> {
	if (!/^[a-f0-9]{40}$/.test(generator)) throw new Error("Invalid generator SHA");
	// The issue can select an accepted main revision, never supply executable source or a path.
	const git = (args: Array<string>) =>
		execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		});
	if (!git(["rev-list", "--first-parent", "HEAD"]).split("\n").includes(generator))
		throw new Error("Generator is outside trusted first-parent history");
	const cwd = mkdtempSync(join(tmpdir(), "maligator-generator-"));
	try {
		const dependencies = git([
			"ls-tree",
			"-r",
			"-z",
			"--name-only",
			generator,
			"--",
			"scripts/fuzz/builtins/",
		]);
		for (const source of dependencies
			.split("\0")
			.filter((path) => path.endsWith(".ts"))) {
			const destination = join(cwd, source.slice("scripts/fuzz/".length));
			mkdirSync(dirname(destination), { recursive: true });
			writeFileSync(destination, git(["show", `${generator}:${source}`]));
		}
		const file = join(cwd, "generator.mts");
		writeFileSync(file, git(["show", `${generator}:scripts/fuzz/generator.ts`]));
		const historical = (await import(pathToFileURL(file).href)) as {
			generate: typeof generate;
		};
		const program = historical.generate(seed, recipe);
		if (expected !== undefined && digest(programText(program)) !== expected)
			throw new Error("Source digest mismatch");
		return program;
	} finally {
		rmSync(cwd, { force: true, recursive: true });
	}
}
