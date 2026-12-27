import { stripTypeScriptTypes } from "node:module";
import * as vm from "node:vm";
import type { ProgramGoal } from "./syntax.ts";

/** As long as `await`, and no word of the language. */
const ORDINARY_NAME = "a_ait";
const WRAPPER = ["exports", "require", "module", "__filename", "__dirname"];

/** A program as Node reads it, with blanks for its types, or nothing where Node can't tell. */
export function withoutTypes(
	goal: ProgramGoal,
	text: string,
): { readonly text?: string } | undefined {
	const erased = erase(goal, text);
	// Node takes types out as in a module, where `await` is no name as it can be in a script.
	const mayBeName =
		goal !== "module" && /\bawait\b/.test(text) && !text.includes(ORDINARY_NAME);
	if (erased === undefined || erased.text !== undefined || !mayBeName) return erased;
	const renamed = erase(goal, text.replaceAll(/\bawait\b/g, ORDINARY_NAME))?.text;
	if (renamed !== undefined) return { text: renamed.replaceAll(ORDINARY_NAME, "await") };
	// A program can have both, one inside its async functions and the other outside.
	return /\basync\b/.test(text) ? undefined : {};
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
