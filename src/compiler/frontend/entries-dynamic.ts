import { CompileError } from "../diagnostics.ts";
import { emitImage } from "../dynamic-source.ts";
import type { compileDynamicSource, DynamicSourceResult } from "../dynamic-source.ts";
import { analyzeLoweredModule } from "../source.ts";
import type { AnalyzeOptions } from "../source.ts";
import {
	rejectionDiagnostic,
	rejectionError,
	rejectionMessage,
} from "./entries-diagnostics.ts";
import { BodyReader, Header, HirOp } from "./hir.ts";
import { lowerCandidateModule } from "./module.ts";
import { NameTable } from "./names.ts";
import { parseProgram } from "./parser.ts";
import type { ParsedProgram } from "./parser.ts";
import { Rejection } from "./rejection.ts";

type DynamicSourceRequest = Parameters<typeof compileDynamicSource>[0];

/** `compileDynamicSource` with this frontend. */
export function compileCandidateDynamicSource(
	request: DynamicSourceRequest,
): DynamicSourceResult {
	const { origin, policy } = request;
	let text = "";
	let module;
	try {
		text = request.goal === "function" ? functionText(request) : request.text;
		module = analyzeLoweredModule(
			lowerCandidateModule(origin, "entry", text, analyzeOptions(request)),
		);
	} catch (thrown) {
		const error =
			thrown instanceof Rejection
				? rejectionError(thrown, { file: origin, text })
				: thrown;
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
export function analyzeOptions(request: DynamicSourceRequest): AnalyzeOptions {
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
