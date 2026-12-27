import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { vi } from "vitest";
import type {
	LoweredDeclaration,
	OptimizeDeclarationInputs,
} from "../../src/compiler/lowered-declaration.ts";
import type { ModuleTarget } from "../../src/compiler/module-names.ts";
import * as source from "../../src/compiler/source.ts";
import type { AnalyzeOptions } from "../../src/compiler/source.ts";
import { build } from "../../src/driver/build.ts";
import type { ProductKind } from "../../src/driver/protocol.ts";
import { prepareRunner, runnerForImage } from "../../src/runtime-pack/runner.ts";
import { run } from "./program.ts";

type Files = Readonly<Record<string, string>>;

interface ReplacementModule {
	readonly text: string;
	readonly options: AnalyzeOptions;
	readonly inputs: OptimizeDeclarationInputs;
	readonly moduleTarget: (name: string) => ModuleTarget;
}

/** A replacement uses the existing module bindings and the declaration's source coordinates. */
export type ReplaceDeclaration = (
	declaration: LoweredDeclaration,
	module: ReplacementModule,
) => LoweredDeclaration;

/** Builds from the first file. Run builds serially within one Vitest worker. */
export function declarationRunner(
	product: ProductKind,
	pack: string,
	script?: "sloppy" | "strict",
) {
	const runners = product === "portable" ? prepareRunner(pack) : undefined;

	async function runProgram(files: Files, replace?: ReplaceDeclaration) {
		const [entryName] = Object.keys(files);
		if (entryName === undefined) throw new Error("the program needs an entry file");
		const root = mkdtempSync(path.join(tmpdir(), "mal-declaration-run-"));
		try {
			const input = path.join(root, "source");
			mkdirSync(input);
			writeFileSync(path.join(input, "package.json"), '{"type":"module"}');
			for (const [name, text] of Object.entries(files)) {
				const file = path.join(input, name);
				mkdirSync(path.dirname(file), { recursive: true });
				writeFileSync(file, text);
			}
			const entry = realpathSync(path.join(input, entryName));
			const output = path.join(root, "program");
			let replaced = 0;
			const analysis =
				replace &&
				vi
					.spyOn(source, "analyzeModule")
					.mockImplementation((id, role, text, options, frontend) => {
						const lowered = source.lowerModuleDeclarations(
							id,
							role,
							text,
							options,
							frontend,
						);
						const { inputs, moduleTarget } = lowered;
						const module = { text, options, inputs, moduleTarget };
						const declarations = lowered.declarations.map((declaration) => {
							const replacement = replace(declaration, module);
							if (replacement !== declaration) replaced++;
							return replacement;
						});
						return source.analyzeLoweredModule({ ...lowered, declarations });
					});
			try {
				await build({
					entry,
					output,
					product,
					pack,
					store: path.join(root, "store"),
					// Workers cannot see the test's spy. A fresh store ensures each build lowers.
					schedule: { helpers: 0, coordinatorCompiles: true, spawn: "eager" },
					persistence: "off",
					...(script === undefined ? {} : { scriptGoals: { [entry]: script } }),
					...(runners === undefined
						? {}
						: {
								primordials: runners.mutablePrimordials ? "mutable" : "locked",
								realms: runners.realms,
							}),
				});
			} finally {
				analysis?.mockRestore();
			}
			const result =
				runners === undefined
					? run(output)
					: run(runnerForImage(runners, readFileSync(output)), [output]);
			return { ...result, replaced };
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	return {
		runOrdinary: (files: Files) => runProgram(files),
		runReplacing: (files: Files, replace: ReplaceDeclaration) =>
			runProgram(files, replace),
	};
}
