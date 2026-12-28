import { NameTable } from "../src/compiler/frontend/names.ts";
import { parseProgram } from "../src/compiler/frontend/parser.ts";
import { Rejection } from "../src/compiler/frontend/rejection.ts";
import type { ParserGoal } from "./parser-conformance.ts";

/**
 * A budget rejection gives no syntax verdict and is reported as a crash.
 */
export function parse(text: string, goal: ParserGoal): void {
	const result = parseProgram(text, {
		goal: goal === "module" ? "module" : "script",
		strict: goal === "strict",
		commonJS: goal === "commonjs",
		names: new NameTable(0),
	});
	if (!(result instanceof Rejection)) return;
	if (result.kind === "limit") throw result;
	throw Object.assign(new Error(result.message), {
		offset: result.start,
		unsupported: result.kind === "unsupported",
	});
}
