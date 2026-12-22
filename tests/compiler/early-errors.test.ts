import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { CompileError } from "../../src/compiler/diagnostics.ts";
import { analyzeModule } from "../../src/compiler/source.ts";

type Goal = "module" | "strict" | "sloppy";

/** The place of the first early error in `text`, or undefined when it compiles. */
function earlyError(goal: Goal, text: string): string | undefined {
	try {
		analyzeModule("entry.js", "entry", text, {
			digest: (bytes) => createHash("sha256").update(bytes).digest("hex"),
			...(goal === "module" ? {} : { script: goal }),
		});
		return undefined;
	} catch (error) {
		if (!(error instanceof CompileError)) throw error;
		const [diagnostic] = error.diagnostics;
		expect(diagnostic!.earlyError).toEqual({ phase: "parse", name: "SyntaxError" });
		return `${diagnostic!.line}:${diagnostic!.column}`;
	}
}

test.each<[code: string, goal: Goal, position: string, text: string]>([
	["a false branch", "module", "3:6", "if (false) {\n\tlet a;\n\tlet a;\n}"],
	[
		"code after a return",
		"sloppy",
		"3:6",
		"function f() {\n\treturn; let a;\n\tvar a;\n}",
	],
	["a function nothing calls", "strict", "2:13", "function f(a) {\n\tif (a) let a;\n}"],
	["a loop that never runs", "sloppy", "2:2", "while (false)\n\tclass C {}"],
])("rejects an invalid declaration in %s", (_, goal, position, text) => {
	expect(earlyError(goal, text)).toBe(position);
});

test("accepts a declaration that shadows one in dead code", () => {
	expect(earlyError("module", "if (false) { let a; { let a; } }")).toBeUndefined();
});
