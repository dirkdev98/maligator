import { runGrammar } from "../frontend-grammar.ts";
import type { FrontendProfile } from "../frontend-profile.ts";
import { isTypeScript } from "../graph.ts";
import { loadsCommonJS } from "../packages.ts";
import type { RequestAliases } from "../request-aliases.ts";
import type { NameTable } from "./names.ts";
import { parseProgram } from "./parser.ts";
import type { ParsedProgram, ParseOptions } from "./parser.ts";
import { Rejection } from "./rejection.ts";

export type FileGoal = "commonjs" | "module" | "detect";

export interface SelectedModule {
	readonly format: Exclude<FileGoal, "detect">;
	readonly parsed: ParsedProgram | Rejection;
}

/** A package decision can be sent without decoding or parsing any source on the coordinator. */
export function fileGoal(file: string, packageType: unknown): FileGoal {
	let detect = false;
	const commonJS = loadsCommonJS(file, packageType, () => {
		detect = true;
		return false;
	});
	return detect ? "detect" : commonJS ? "commonjs" : "module";
}

/** An undecided file first uses the CommonJS wrapper, then has one syntax-driven Module attempt. */
export function parseModuleGoal(
	file: string,
	text: string,
	goal: FileGoal,
	names: NameTable,
	options: {
		readonly runtimeImports?: boolean;
		readonly aliases?: RequestAliases;
		readonly frontend?: FrontendProfile;
	} = {},
): SelectedModule {
	const dialect = isTypeScript(file) ? "typescript" : "javascript";
	if (goal === "module")
		return {
			format: "module",
			parsed: read("module"),
		};
	const commonJS = read("commonjs");
	if (
		goal === "commonjs" ||
		!(commonJS instanceof Rejection) ||
		commonJS.kind !== "syntax"
	)
		return { format: "commonjs", parsed: commonJS };
	const module = read("module");
	if (!(module instanceof Rejection) || module.kind !== "syntax")
		return { format: "module", parsed: module };
	return { format: "commonjs", parsed: commonJS };

	function read(format: "module" | "commonjs") {
		const parseOptions: ParseOptions = {
			goal: format === "module" ? "module" : "script",
			commonJS: format === "commonjs",
			names,
			dialect,
			runtimeImports: options.runtimeImports,
			aliases: options.aliases,
		};
		return runGrammar(
			options.frontend,
			"candidate-module",
			format,
			text,
			parseProgram,
			parseOptions,
		);
	}
}
