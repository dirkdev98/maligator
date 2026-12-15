import { expect, it } from "vitest";
import { inspectStaticValueFunctions } from "./helpers/static-values.ts";

it("emits the same fast-entry ABI when a function expression's name is unused", () => {
	const functions = inspectStaticValueFunctions(
		`globalThis.named = function named(value) { return value + 1; };
		const anonymous = function (value) { return value + 1; };
		globalThis.anonymous = anonymous;`,
		["named", "anonymous"],
		{ locked: true },
	);
	const named = functions.get("named")!.c;
	const anonymous = functions.get("anonymous")!.c;
	expect(named.trySymbol).toBeDefined();
	expect(anonymous.trySymbol).toBeDefined();
	expect(named.tryAbi).toEqual(anonymous.tryAbi);
});
