import { isParseError, parseScript } from "meriyah";
import type { AnalyzedModule } from "./analyzed-module.ts";
import { stripCompactTypes } from "./compact-type-strip.ts";
import { CompileError } from "./diagnostics.ts";
import type { Diagnostic } from "./diagnostics.ts";
import type { EvalScopeLayout } from "./eval-scope.ts";
import { familyInputs } from "./facts.ts";
import type { InputScope } from "./facts.ts";
import { isTypeScript } from "./graph.ts";
import { loadsCommonJS } from "./packages.ts";
import { assembleImage, emitPortableFamily } from "./portable.ts";
import { analyzeModule, detectsModuleSyntax, nodeSyntaxMessage } from "./source.ts";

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
		hasFamily: () => false,
		startup: { order: () => [] },
	},
};

/**
 * Compiles dynamic source in memory with the frontend every build uses. Each call
 * owns its analysis and records, so reentrant calls share nothing mutable.
 */
export function compileDynamicSource(request: DynamicSourceRequest): DynamicSourceResult {
	const { policy } = request;
	let module;
	try {
		let text;
		if (request.goal === "function") {
			const { prefix, parameters, body } = request;
			const head = `${prefix} anonymous(`;
			checkFunctionFragment(request.origin, head, parameters, "");
			checkFunctionFragment(request.origin, head, "", body);
			text = `(${head}${parameters}\n) {\n${body}\n})`;
		} else text = request.text;
		const layout =
			request.goal === "script" && request.context === "direct-eval"
				? request.layout
				: undefined;
		module = analyzeModule(request.origin, "entry", text, {
			script: layout?.strict ? "strict" : "sloppy",
			...(request.goal === "script" && request.context === "global-script"
				? { runtimeScript: true }
				: { evalCode: layout ?? true }),
			...(request.goal === "function" ? { dynamicFunction: true } : {}),
			...(policy.mutablePrimordials || request.shadowedPrimordials
				? { mutablePrimordials: true }
				: {}),
		});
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

/** Analyzes a module read while the program runs. `id` names it after the source root of its image. */
export function analyzeLoaded(
	id: string,
	text: string,
	policy: DynamicSourcePolicy,
	commonJS: boolean,
): AnalyzedModule {
	return analyzeModule(id, "entry", text, {
		loaded: true,
		...(commonJS ? { commonJS: [] } : {}),
		...(policy.mutablePrimordials ? { mutablePrimordials: true } : {}),
	});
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

export const sourceFiles: SourceFiles = {
	loadsCommonJS: (path, type, read) =>
		loadsCommonJS(path, type, () => {
			const text = read();
			return detectsModuleSyntax(
				text,
				isTypeScript(path) ? () => stripCompactTypes(text, path) : undefined,
			);
		}),
	javaScript: (path, text) => (isTypeScript(path) ? stripCompactTypes(text, path) : text),
	analyze: (id, _path, text, policy, commonJS) =>
		analyzeLoaded(id, text, policy, commonJS),
};

function checkFunctionFragment(
	origin: string,
	head: string,
	parameters: string,
	body: string,
) {
	const beforeBody = `(${head}${parameters}\n) `;
	const text = `${beforeBody}{\n${body}\n})`;
	let line = 1;
	let column = 1;
	let message = "a dynamic function fragment crossed its grammar boundary";
	try {
		const { body: statements } = parseScript(text, {
			ranges: true,
			webcompat: true,
			lexical: true,
		});
		const [statement] = statements;
		const expression = statement?.type === "ExpressionStatement" && statement.expression;
		// Completing the other fragment with empty grammar is sufficient only if
		// the parser uses the generated delimiters.
		if (
			statements.length === 1 &&
			expression &&
			expression.type === "FunctionExpression" &&
			expression.start === 1 &&
			expression.body?.start === beforeBody.length &&
			expression.body.end === text.length - 1
		)
			return;
	} catch (error) {
		if (!isParseError(error)) throw error;
		line = error.loc.start.line;
		column = error.loc.start.column + 1;
		message = nodeSyntaxMessage(error, text);
	}
	throw new CompileError([
		{
			file: origin,
			line,
			column,
			earlyError: { phase: "parse", name: "SyntaxError" },
			message,
		},
	]);
}
