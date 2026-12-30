import { runGrammar } from "./frontend-grammar.ts";
import type { FrontendProfile } from "./frontend-profile.ts";

const JSON_SPACE = /[\t\n\r ]*/y;
const JSON_TOKEN =
	/([{}[\],:])|("[ !#-[\]-\uFFFF]*(?:\\(?:["\\/bfnrt]|u[\dA-Fa-f]{4})[ !#-[\]-\uFFFF]*)*")|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[Ee][+-]?\d+)?|true|false|null/y;

type ParsedJson =
	| { readonly ok: true; readonly value: unknown }
	| { readonly ok: false; readonly error: number };

/** Parse with the host's JSON grammar and normalize syntax-error locations across hosts. */
export function parseModuleJson(text: string, profile?: FrontendProfile): ParsedJson {
	try {
		const value: unknown = runGrammar(
			profile,
			"json-validation",
			"json",
			text,
			JSON.parse,
			undefined,
		);
		return { ok: true, value };
	} catch {
		const error = runGrammar(
			profile,
			"json-diagnostic",
			"json",
			text,
			invalidJsonOffset,
			undefined,
		);
		return { ok: false, error };
	}
}

export function jsonErrorOffset(
	text: string,
	profile?: FrontendProfile,
): number | undefined {
	const result = parseModuleJson(text, profile);
	return result.ok ? undefined : result.error;
}

/** Locates the first invalid token after JSON.parse has rejected the input. */
function invalidJsonOffset(text: string): number {
	const closers: Array<string> = [];
	let expected: "value" | "element" | "key" | "member" | "colon" | "separator" = "value";
	for (let offset = 0; ;) {
		JSON_SPACE.lastIndex = offset;
		JSON_SPACE.test(text);
		offset = JSON_TOKEN.lastIndex = JSON_SPACE.lastIndex;
		const [token, mark, string] = JSON_TOKEN.exec(text) ?? [];
		if (token === undefined) return offset;
		const closes =
			mark !== undefined &&
			mark === closers.at(-1) &&
			(expected === "separator" || expected === "element" || expected === "member");
		if (closes) {
			closers.pop();
			expected = "separator";
		} else if (expected === "value" || expected === "element") {
			if (mark === "{" || mark === "[") {
				closers.push(mark === "{" ? "}" : "]");
				expected = mark === "{" ? "member" : "element";
			} else if (mark === undefined) expected = "separator";
			else return offset;
		} else if (expected === "key" || expected === "member") {
			if (string === undefined) return offset;
			expected = "colon";
		} else if (expected === "colon") {
			if (mark !== ":") return offset;
			expected = "value";
		} else {
			if (mark !== "," || closers.length === 0) return offset;
			expected = closers.at(-1) === "}" ? "key" : "value";
		}
		offset += token.length;
	}
}
