import { analyzeModule } from "./analyzed-module.ts";
import type { AnalyzeOptions, AnalyzedModule } from "./analyzed-module.ts";
import { CompileError } from "./diagnostics.ts";
import type { Diagnostic } from "./diagnostics.ts";
import type { EvalScopeLayout } from "./eval-scope.ts";
import { familyInputs } from "./facts.ts";
import type { InputScope } from "./facts.ts";
import { BodyReader, Header, HirOp } from "./frontend/hir.ts";
import { NameTable } from "./frontend/names.ts";
import { parseProgram } from "./frontend/parser.ts";
import type { ParsedProgram } from "./frontend/parser.ts";
import {
	rejectionDiagnostic,
	rejectionMessage,
} from "./frontend/rejection-diagnostics.ts";
import { Rejection } from "./frontend/rejection.ts";
import { assembleImage, emitPortableFamily } from "./portable.ts";

/** How the requesting VM runs code, which the emitted records must match exactly. */
export interface DynamicSourcePolicy {
	readonly mutablePrimordials: boolean;
	readonly realms: boolean;
	/** Records carry precise root maps, which every VM accepts. */
	readonly preciseRoots: boolean;
}

/**
 * Source text that arrived while a program runs. It is never a file: it skips
 * TypeScript erasure and entry resolution, and `origin` only names it in
 * diagnostics and stack frames.
 */
export type DynamicFunctionPrefix =
	| "function"
	| "function*"
	| "async function"
	| "async function*";

export type DynamicSourceRequest = {
	readonly origin: string;
	readonly policy: DynamicSourcePolicy;
	/** The code may run in a `node:vm` context, whose sandbox can define any global. */
	readonly shadowedPrimordials?: boolean;
} & (
	| {
			readonly goal: "script";
			readonly text: string;
			readonly context: "indirect-eval" | "global-script";
	  }
	| {
			readonly goal: "script";
			readonly text: string;
			readonly context: "direct-eval";
			readonly layout: EvalScopeLayout;
	  }
	| {
			readonly goal: "function";
			readonly prefix: DynamicFunctionPrefix;
			readonly parameters: string;
			readonly body: string;
	  }
);

export type DynamicSourceResult =
	| {
			readonly kind: "image";
			/** A portable image of verified family records whose entry returns the completion value. */
			readonly image: Uint8Array;
			/** Global names the code reads or writes, which the runtime resolves at execution. */
			readonly globals: ReadonlyArray<string>;
	  }
	| { readonly kind: "rejected"; readonly diagnostics: ReadonlyArray<Diagnostic> };

/** Source compiled at run time loads no module with it, so its launcher starts just itself. */
const OWN_PROGRAM: InputScope = {
	exportsOf: () => undefined,
	resolve: () => undefined,
	solved: {
		reachedEarly: new Set(),
		outlineOf: () => undefined,
		moduleOf: () => undefined,
		factOf: () => undefined,
		isChanged: () => true,
		storing: () => [],
		hasFamily: () => false,
		startup: { order: () => [] },
	},
};

export function compileDynamicSource(request: DynamicSourceRequest): DynamicSourceResult {
	const { origin, policy } = request;
	let module;
	try {
		const text = request.goal === "function" ? functionText(request) : request.text;
		module = analyzeModule(origin, "entry", text, analyzeOptions(request));
	} catch (error) {
		if (error instanceof CompileError)
			return { kind: "rejected", diagnostics: error.diagnostics };
		throw error;
	}
	const globals = new Set<string>();
	for (const family of module.outline.families)
		for (const { name } of family.globals) globals.add(name);
	return {
		kind: "image",
		image: emitImage(module, policy, ""),
		globals: [...globals].sort(),
	};
}

/** What the text of `request` is compiled as. */
function analyzeOptions(request: DynamicSourceRequest): AnalyzeOptions {
	const isScript = request.goal === "script";
	const layout =
		isScript && request.context === "direct-eval" ? request.layout : undefined;
	return {
		script: layout?.strict ? "strict" : "sloppy",
		...(isScript && request.context === "global-script"
			? { runtimeScript: true }
			: { evalCode: layout ?? true }),
		...(isScript ? {} : { dynamicFunction: true }),
		...(request.policy.mutablePrimordials || request.shadowedPrimordials
			? { mutablePrimordials: true }
			: {}),
	};
}

/**
 * The text of the function that `Function` makes. Its parameters and its body each have to be
 * complete by themselves, which the text with both of them can't tell: a comment can start in
 * one and end in the other.
 */
function functionText({
	origin,
	prefix,
	parameters,
	body,
}: Extract<DynamicSourceRequest, { goal: "function" }>): string {
	const written = (parameters: string, body: string) =>
		`(${prefix} anonymous(${parameters}\n) {\n${body}\n})`;
	checkFragment(origin, written(parameters, ""));
	checkFragment(origin, written("", body));
	return written(parameters, body);
}

function checkFragment(origin: string, text: string): void {
	const parsed = parseProgram(text, {
		goal: "script",
		names: new NameTable(0),
		eval: {},
		isDynamicFunction: true,
	});
	if (parsed instanceof Rejection) {
		const diagnostic = rejectionDiagnostic(parsed, { file: origin, text });
		throw new CompileError([
			parsed.kind === "syntax"
				? { ...diagnostic, message: rejectionMessage(parsed, text) }
				: diagnostic,
		]);
	}
	if (!isOneFunction(parsed, text))
		throw new CompileError([
			{
				file: origin,
				line: 1,
				column: 1,
				earlyError: { phase: "parse", name: "SyntaxError" },
				message: "a dynamic function fragment crossed its grammar boundary",
			},
		]);
}

/** Whether `text` is only the function that starts after its first parenthesis. */
function isOneFunction({ program, names }: ParsedProgram, text: string): boolean {
	const [statement, another] = program.statements;
	if (statement === undefined || another !== undefined) return false;
	const reader = new BodyReader(program.body, names);
	// The last operation drops the value.
	reader.seek(statement.to - 2);
	if (reader.op !== HirOp.Function || reader.position !== 1) return false;
	const { body } = program.functions[reader.operand]!;
	return 1 + body[Header.length]! === text.length - 1;
}

/**
 * An image of the module's own families. Every global stays a binding the requesting
 * realm resolves when the code reads it, so the image claims no installers of its own.
 */
export function emitImage(
	module: AnalyzedModule,
	policy: DynamicSourcePolicy,
	sourceRoot: string,
): Uint8Array {
	const { outline } = module;
	const records = outline.families.map((family) => {
		const answer = familyInputs(outline, family, true, OWN_PROGRAM);
		if (answer === undefined)
			throw new Error(`${outline.id}#${family.name} needs facts of a build`);
		return emitPortableFamily(
			module,
			family.name,
			answer.inputs,
			undefined,
			policy.preciseRoots,
		).record;
	});
	return assembleImage(records, sourceRoot, [], policy.mutablePrimordials, policy.realms);
}

/** What the run-time loader needs a parser for. */
export interface SourceFiles {
	/** Whether Node loads the file at `path`, whose package has this `type`, as CommonJS. */
	loadsCommonJS(path: string, type: unknown, read: () => string): boolean;
	/** The JavaScript of a CommonJS file, for the search for the names that it exports. */
	javaScript(path: string, text: string): string;
	/** Analyzes the file at `path`. `id` names it after the source root of its image. */
	analyze(
		id: string,
		path: string,
		text: string,
		policy: DynamicSourcePolicy,
		commonJS: boolean,
	): AnalyzedModule;
}
