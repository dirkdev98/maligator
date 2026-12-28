import { stripTypeScriptTypes } from "node:module";
import * as vm from "node:vm";
import type { ProgramGoal } from "./syntax.ts";

/** Names in the place of words of the language, each as long as its word. */
const ORDINARY = {
	arguments: "a_guments",
	async: "a_ync",
	await: "a_ait",
	let: "l_t",
	yield: "y_eld",
} as const;
/** An `await` or `yield` that has nothing to work on, so that it can only be a name. */
const NAMED_WORD =
	/\bawait\b(?=\s*\(\s*\))|(?<=\b(?:function|class|let|const|var)\s+)(?:await|yield)\b|\b(?:await|yield)\b(?=\s*(?:[;,)\]}:?.=*%&|^<>/]|(?:\+\+|--|!)(?!\s*[\w$([{])|(?:of|in|instanceof|as|satisfies)\b|$))/g;
const NAMED_LET =
	/\blet\b(?=\s*[)\],;.=:?&|+*/%^<>!-]|\s+(?:(?:as|satisfies)\b(?!\s*(?:(?:of|in)\b|[=;,]))|in\b|instanceof\b))/g;
const RESOURCES = /\b(?:await[ \t]+)?using(?=[ \t]+[\w$]+\s*=(?!=))/g;
const KEY_PATTERN =
	/(?<=\bfor\s*\((?:\s*(?:var|let|const)\b)?\s*)[[{][^;]*?[\]}](?=\s*in\b)/g;
/** An `in` of a typed parameter's default, and the `=` that gives a call something in sloppy code. */
const REFUSED_OPERATORS = /(?<!\bfor\s*\([^;()]*)\bin\b|(?<=\))\s=(?![=>])/g;
const BODY_FUNCTION = /(\)|\belse)\s(?=\s*function\b)/g;
const WRAPPER = ["exports", "require", "module", "__filename", "__dirname"];

/** A program as Node reads it, with blanks for its types, or nothing where Node can't tell. */
export function withoutTypes(
	goal: ProgramGoal,
	text: string,
): { readonly text?: string } | undefined {
	// Node takes `async as const` for the head of an arrow, can miss the name in `let of of` and
	// `var of in`, and has no pattern in the head of a `for-in` loop, nor an `in` in a `using`.
	const plainHeads = text.replaceAll(KEY_PATTERN, (pattern) =>
		(erase(goal, `(${pattern} = 0)`)?.text ?? `(${pattern}`).slice(1, 1 + pattern.length),
	);
	const readable = plainHeads
		.replaceAll(KEY_PATTERN, (pattern) => "_".repeat(pattern.length))
		.replaceAll(RESOURCES, (words) => "const".padEnd(words.length))
		.replaceAll(/\basync(?=\s+(?:as|satisfies)\b)/g, ORDINARY.async)
		.replaceAll(/(?<=\b(?:let|const|var)\s+)of(?=\s+(?:of|in)\b)/g, "o_");
	const erased = erase(goal, readable);
	if (erased === undefined) return undefined;
	if (erased.text !== undefined)
		return { text: blanksOf(readable, erased.text, plainHeads) };
	if (goal === "module") return erased;
	// Node takes types out as in a module, where `await`, `let` and `yield` are no names, there is
	// no `with`, and an `if` has no function for its body.
	const plain = withBodyExpressions(readable)
		.replaceAll(/\bwith(?=\s*\()/g, "if  ")
		.replaceAll(NAMED_LET, ORDINARY.let);
	const ordinary = (word: string) => ORDINARY[word as keyof typeof ORDINARY];
	const words = goal === "strict" ? /\bawait\b/g : /\b(?:await|yield)\b/g;
	const reads = [
		plain,
		plain.replaceAll(words, ordinary),
		plain.replaceAll(NAMED_WORD, (word) => (word.match(words) ? ordinary(word) : word)),
	];
	for (const read of new Set([
		...reads,
		...reads.map((read) => read.replaceAll(REFUSED_OPERATORS, "==")),
	])) {
		const found = erase(goal, read)?.text;
		if (found?.length === text.length) return { text: blanksOf(read, found, plainHeads) };
	}
	return {};
}

/** The text with an expression for each function that is the whole body of a statement. */
function withBodyExpressions(text: string): string {
	const letters = text.split("");
	for (const { index, 0: ahead } of text.matchAll(BODY_FUNCTION)) {
		letters[index + ahead.length - 1] = "~";
		// The function ends with the second pair, after that of its parameters.
		let depth = 0;
		let pairs = 0;
		for (let at = text.indexOf("(", index + ahead.length); at < text.length; at++) {
			if ("([{".includes(text[at]!)) depth++;
			if (!")]}".includes(text[at]!) || --depth > 0 || ++pairs < 2) continue;
			if (/\s/.test(text[at + 1] ?? "")) letters[at + 1] = ";";
			break;
		}
	}
	return letters.join("");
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
		const { code, message } = error as Error & { code?: string };
		// Enums and the like are valid TypeScript that only blanks can't erase.
		if (code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX") return undefined;
		// Node rejects it in a constructor of a class in a field too. The engine still judges it.
		if (!message.includes("'arguments' is only allowed")) return {};
		const read = text.replaceAll(/\barguments\b/g, ORDINARY.arguments);
		const found = read === text ? undefined : erase(goal, read)?.text;
		return found === undefined ? {} : { text: blanksOf(read, found, text) };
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
	const isPlain = parses(goal, text);
	if (!isTyped || isPlain !== false) return isPlain;
	const erased = withoutTypes(goal, text);
	if (erased === undefined) return undefined;
	return erased.text !== undefined && parses(goal, erased.text);
}

/** An `await` in the value of a static field, which V8 rejects as it does in a static block. */
const STATIC_AWAIT = /(?<=\bstatic\s+(?![-*/%+&|^<>?])[^\s={}();]+\s*=[^;{}]*)\bawait\b/g;

function parses(goal: ProgramGoal, text: string): boolean | undefined {
	const source = goal === "module" ? text : text.replaceAll(STATIC_AWAIT, ORDINARY.await);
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
