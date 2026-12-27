import { runGrammar } from "../frontend-grammar.ts";
import type { FrontendProfile } from "../frontend-profile.ts";
import { isProjectModule, isTypeScript } from "../graph.ts";
import { mayWriteLocked } from "../locked-write-policy.ts";
import { loadsCommonJS } from "../packages.ts";
import type { RequestAliases } from "../request-names.ts";
import { mayWriteLockedTyped } from "./module-locked-writes.ts";
import type { NameTable } from "./names.ts";
import { parseProgram } from "./parser.ts";
import type { ParsedProgram, ParseOptions } from "./parser.ts";
import { Rejection } from "./rejection.ts";
import { ResidentBodies } from "./resident.ts";
import type { ResidentModule } from "./resident.ts";

export type FileGoal = "commonjs" | "module" | "detect";

export interface SelectedModule {
	readonly format: Exclude<FileGoal, "detect">;
	readonly parsed: ParsedProgram | Rejection;
	/** What the source was parsed with, for the next version to be compared to. */
	readonly options: ParseOptions;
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

/** Whether a file can write to a locked name, with its types if it has any. */
export function mayWriteLockedIn(file: string, text: string): boolean {
	return isTypeScript(file) ? mayWriteLockedTyped(text) : mayWriteLocked(text);
}

export function needsModuleStatementBoundaries(
	file: string,
	text: string,
	enums: boolean,
	writesLocked: () => boolean,
): boolean {
	return (
		(enums && text.includes("||") && /\bvar\b/.test(text)) ||
		(isProjectModule(file) && /\bif\b/.test(text) && writesLocked())
	);
}

/** An undecided file first uses the CommonJS wrapper, then has one syntax-driven Module attempt. */
export function parseModuleGoal(
	file: string,
	text: string,
	goal: FileGoal,
	names: NameTable,
	options: {
		readonly runtimeImports?: boolean;
		/** Whether a call of `eval` can run code, so that it needs what is around it. */
		readonly directEval?: boolean;
		readonly mutablePrimordials?: boolean;
		readonly aliases?: RequestAliases;
		readonly frontend?: FrontendProfile;
		/** An accepted version of the file, whose names are in `names`. */
		readonly before?: ResidentModule;
	} = {},
): SelectedModule {
	const dialect = isTypeScript(file) ? "typescript" : "javascript";
	let mayWrite: boolean | undefined;
	const writesLocked = () => (mayWrite ??= mayWriteLockedIn(file, text));
	if (goal === "module") return { format: "module", ...read("module") };
	const commonJS = read("commonjs");
	if (
		goal === "commonjs" ||
		!(commonJS.parsed instanceof Rejection) ||
		commonJS.parsed.kind !== "syntax"
	)
		return { format: "commonjs", ...commonJS };
	const module = read("module");
	if (
		!(module.parsed instanceof Rejection) ||
		module.parsed.kind !== "syntax" ||
		commonJS.parsed.message.endsWith("outside a module") ||
		commonJS.parsed.message === "Unexpected token 'export'"
	)
		return { format: "module", ...module };
	return { format: "commonjs", ...commonJS };

	function read(format: "module" | "commonjs"): Omit<SelectedModule, "format"> {
		const parseOptions: ParseOptions = {
			goal: format === "module" ? "module" : "script",
			commonJS: format === "commonjs",
			names,
			dialect,
			runtimeImports: options.runtimeImports,
			directEval: options.directEval,
			statementBoundaries:
				!options.runtimeImports &&
				!options.mutablePrimordials &&
				needsModuleStatementBoundaries(
					file,
					text,
					format === "module" && !options.directEval,
					writesLocked,
				),
			lockedWriteSites:
				!options.runtimeImports &&
				!options.mutablePrimordials &&
				isProjectModule(file) &&
				writesLocked(),
			aliases: options.aliases,
		};
		const resident =
			options.before && new ResidentBodies(options.before, text, parseOptions);
		const work = options.frontend?.bodies();
		const parsed = runGrammar(
			options.frontend,
			"candidate-module",
			format,
			text,
			parseProgram,
			resident === undefined && work === undefined
				? parseOptions
				: { ...parseOptions, resident, work },
		);
		if (work !== undefined && resident !== undefined) {
			work.reusedBodies += resident.counts.functions;
			work.skippedUnits += resident.counts.codeUnits;
		}
		return { parsed, options: parseOptions };
	}
}
