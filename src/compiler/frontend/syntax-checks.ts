import { NameTable } from "./names.ts";
import { parseProgram } from "./parser.ts";
import { rejectionError } from "./rejection-diagnostics.ts";
import { Rejection } from "./rejection.ts";

/** Throws the `CompileError` of a text that isn't a module of JavaScript. */
export function requireModuleSyntax(text: string, file: string): void {
	const parsed = parseProgram(text, { goal: "module", names: new NameTable(0) });
	if (parsed instanceof Rejection) throw rejectionError(parsed, { file, text });
}

/** Whether a module can export a function of its own that is called `name`. */
export function isFunctionExportName(name: string): boolean {
	const names = new NameTable(0);
	const parsed = parseProgram(`export function ${name}() {}`, { goal: "module", names });
	if (parsed instanceof Rejection) return false;
	// Text that ends the declaration early is no name, even where the whole is a module.
	const [declared, ...others] = parsed.functions;
	return (
		others.length === 0 &&
		parsed.program.statements.length === 0 &&
		declared?.exportedAs === names.intern(name)
	);
}
