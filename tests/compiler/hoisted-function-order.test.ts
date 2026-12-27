import { expect, test } from "vitest";
import { lowerCandidateModule as lowerModuleDeclarations } from "../../src/compiler/frontend/module.ts";

test("an unrelated statement read preserves the declaration order of a hoisted function group", () => {
	const group = (unrelated: string) => {
		const source = `
			export function run() {
				const before = second, [value] = [first, spare${unrelated}];
				function first() { return second }
				function second() { return first }
				return [before, value];
			}
		`;
		const { declarations } = lowerModuleDeclarations(
			"functions.mjs",
			"dependency",
			source,
			{},
		);
		const { families } = declarations.find(({ name }) => name === "run")!;
		return [...families.values()].flatMap(({ owner, ir }) =>
			owner === "run" ? [ir.functionName] : [],
		);
	};
	expect([group(""), group(", extra")]).toEqual([
		["first", "second"],
		["first", "second"],
	]);
});
