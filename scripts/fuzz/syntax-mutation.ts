import type { FunctionHir } from "../../src/compiler/frontend/hir.ts";
import { NameTable } from "../../src/compiler/frontend/names.ts";
import { parseProgram } from "../../src/compiler/frontend/parser.ts";
import type { ParsedFunction } from "../../src/compiler/frontend/parser.ts";
import { Rejection } from "../../src/compiler/frontend/rejection.ts";
import type { RunningGoal } from "./syntax-running.ts";

interface Span {
	readonly start: number;
	readonly end: number;
}

export function statementSpans(goal: RunningGoal, text: string): ReadonlyArray<Span> {
	const parsed = parseProgram(text, {
		goal: goal === "module" ? "module" : "script",
		commonJS: goal === "commonjs",
		names: new NameTable(0),
		statementBoundaries: true,
	});
	if (parsed instanceof Rejection) return [];
	const spans: Array<Span> = [];
	const bodies: Array<readonly [written: FunctionHir, origin: number]> = [
		[parsed.program, 0],
	];
	for (const [{ body, functions }, origin] of bodies) {
		for (const [, start, end] of parsed.statementBoundaries?.get(body) ?? [])
			spans.push({ start: origin + start, end: origin + end });
		for (const child of functions) {
			// The parser records each nested function's origin in source coordinates.
			const { start, end } = child as ParsedFunction;
			spans.push({ start, end });
			bodies.push([child, start]);
		}
	}
	return spans;
}

function replaced(
	text: string,
	{ start, end }: { start: number; end: number },
	by: string,
) {
	return text.slice(0, start) + by + text.slice(end);
}

/**
 * The smallest program found for which `isKept` still holds, by taking statements and then tokens
 * out until nothing more can go. `most` bounds how many programs it tries.
 */
export function reduceProgram(
	source: string,
	read: (text: string) => ReadonlyArray<Span>,
	isKept: (text: string) => boolean,
	most = 3000,
): string {
	let text = source;
	let tries = 0;
	const tried = new Set([source]);
	const attempt = (next: string) => {
		if (next.length > text.length || tried.has(next) || tries >= most) return false;
		tried.add(next);
		tries++;
		if (!isKept(next)) return false;
		text = next;
		return true;
	};
	const reduceStatements = () => {
		const spans = [...read(text)].sort(
			(a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start,
		);
		for (const span of spans) {
			if (tries >= most) break;
			if (attempt(replaced(text, span, "")) || attempt(replaced(text, span, ";")))
				return true;
		}
		return false;
	};
	const reduceTokens = () => {
		let hasChanged = false;
		for (const width of [8, 4, 2, 1])
			for (let index = 0; ; index++) {
				const tokens = [...text.matchAll(TOKENS)];
				if (index >= tokens.length || tries >= most) break;
				const first = tokens[index]!;
				const last = tokens[Math.min(index + width, tokens.length) - 1]!;
				const next = text.slice(0, first.index) + text.slice(last.index + last[0].length);
				if (attempt(next)) {
					hasChanged = true;
					index--;
				}
			}
		return hasChanged;
	};
	while (reduceStatements() || reduceTokens());
	const tidy = text.replace(/\s+/g, " ").trim();
	return attempt(tidy) ? tidy : text;
}

const TOKENS = /[\w$#]+|"[^"]*"|'[^']*'|`[^`$]*`|=>|\.\.\.|\?\.|[^\s\w]/g;
