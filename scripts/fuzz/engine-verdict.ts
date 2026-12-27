import { stripTypeScriptTypes } from "node:module";
import * as vm from "node:vm";
import type { ProgramGoal } from "./syntax.ts";

/** Names in the place of words of the language, each as long as its word. */
const ORDINARY = { async: "a_ync", await: "a_ait", yield: "y_eld" } as const;
/** An `await` or `yield` that has nothing to work on, so that it can only be a name. */
const NAMED_WORD =
	/(?<=\b(?:function|class|let|const|var)\s+)(?:await|yield)\b|\b(?:await|yield)\b(?=\s*(?:[;,)\]}:?.=*%&|^<>/]|!(?!\s*[\w$([{])|(?:of|in|instanceof|as|satisfies)\b|$))/g;
const BODY_FUNCTION = /(\)|\belse)\s(?=\s*function\b)/g;
const WRAPPER = ["exports", "require", "module", "__filename", "__dirname"];

/** A program as Node reads it, with blanks for its types, or nothing where Node can't tell. */
export function withoutTypes(
	goal: ProgramGoal,
	text: string,
): { readonly text?: string } | undefined {
	// Node takes `async satisfies` for the head of an arrow.
	const readable = text.replaceAll(/\basync(?=\s+satisfies\b)/g, ORDINARY.async);
	const erased = erase(goal, readable);
	if (erased === undefined) return undefined;
	if (erased.text !== undefined) return { text: blanksOf(readable, erased.text, text) };
	if (goal === "module") return erased;
	// Node takes types out as in a module, where `await` and `yield` are no names, there is no
	// `with`, and an `if` has no function for its body.
	const plain = readable
		.replaceAll(/\bwith(?=\s*\()/g, "if  ")
		.replaceAll(BODY_FUNCTION, "$1;");
	const ordinary = (word: string) => ORDINARY[word as keyof typeof ORDINARY];
	const words = goal === "strict" ? /\bawait\b/g : /\b(?:await|yield)\b/g;
	for (const read of new Set([
		plain,
		plain.replaceAll(words, ordinary),
		plain.replaceAll(NAMED_WORD, (word) => (word.match(words) ? ordinary(word) : word)),
	])) {
		const found = erase(goal, read)?.text;
		if (found?.length !== text.length) continue;
		// The semicolon also ends what is only the signature of a function, where nothing can.
		const endsSignature = [...readable.matchAll(BODY_FUNCTION)].some(
			({ index }) =>
				found[index] !== readable[index] ||
				!found.startsWith("function", readable.indexOf("function", index)),
		);
		return endsSignature ? {} : { text: blanksOf(read, found, text) };
	}
	return {};
}

/** The text with blanks where `erased` has them in `read`, which has the same length. */
function blanksOf(read: string, erased: string, text: string): string {
	if (read === text) return erased;
	return Array.from({ length: text.length }, (_, at) =>
		erased[at] === read[at] ? text[at] : erased[at],
	).join("");
}

function erase(goal: ProgramGoal, text: string): { readonly text?: string } | undefined {
	// A module has no `return` or `new.target` of its own.
	const [head, tail] = goal === "commonjs" ? ["(function(){", "\n})"] : ["", ""];
	try {
		const erased = stripTypeScriptTypes(head + text + tail, { mode: "strip" });
		return { text: erased.slice(head.length, erased.length - tail.length) };
	} catch (error) {
		// Enums and the like are valid TypeScript that only blanks can't erase.
		return (error as { code?: string }).code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX"
			? undefined
			: {};
	}
}

/**
 * Whether the engine that runs this takes a program, which it only parses. Nothing where that
 * can't be told, as for a module without `--experimental-vm-modules`.
 */
export function engineAccepts(
	goal: ProgramGoal,
	text: string,
	isTyped = false,
): boolean | undefined {
	const erased = isTyped ? withoutTypes(goal, text) : { text };
	if (erased === undefined) return undefined;
	const source = erased.text;
	if (source === undefined) return false;
	try {
		if (goal === "module") {
			if (typeof vm.SourceTextModule !== "function") return undefined;
			void new vm.SourceTextModule(source);
		} else if (goal === "commonjs") vm.compileFunction(source, WRAPPER);
		else void new vm.Script(goal === "strict" ? `"use strict"; ${source}` : source);
		return true;
	} catch (error) {
		// It is the class of the current realm for a script and that of another for a module.
		if ((error as Error).name === "SyntaxError") return false;
		throw error;
	}
}
