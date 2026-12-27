import { NameTable } from "../src/compiler/frontend/names.ts";
import { parseProgram } from "../src/compiler/frontend/parser.ts";
import { Rejection } from "../src/compiler/frontend/rejection.ts";
import type { ParserGoal } from "./parser-conformance.ts";

/**
 * The candidate adapter: the frontend that writes HIR directly. A `limit` is no verdict on the
 * text, so it leaves here as the crash that it would be for whoever compiles that text.
 */
export function parse(text: string, goal: ParserGoal): void {
	const result = parseProgram(text, {
		goal: goal === "module" ? "module" : "script",
		strict: goal === "strict",
		names: new NameTable(0),
	});
	if (!(result instanceof Rejection)) return;
	if (result.kind === "limit") throw result;
	throw Object.assign(new Error(result.message), {
		offset: result.start,
		unsupported: result.kind === "unsupported",
	});
}
