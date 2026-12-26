import { Script, createContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { test262HarnessNames } from "../src/test262/shared-helper-plan.ts";

function execute(
	content: string,
	harness: Record<string, string>,
	includes: Array<string> = [],
): unknown {
	const context = createContext({});
	for (const name of test262HarnessNames({ includes })) {
		new Script(harness[name]!).runInContext(context);
	}
	return new Script(content).runInContext(context);
}

describe("Test262 harness source plans", () => {
	it("initializes harness globals before instantiating test declarations", () => {
		expect(
			execute(
				"function Array() {} if (originalArray === Array) throw new Error('test hoisted before harness'); originalArray.name;",
				{ "assert.js": "var originalArray = Array;", "sta.js": "" },
			),
		).toBe("Array");
	});

	it("preserves each script's directives and harness evaluation order", () => {
		expect(
			execute(
				"'use strict'; if ((function () { return this; })() !== undefined) throw new Error('lost directive'); order.join(',');",
				{
					"assert.js": "var order = ['assert'];",
					"sta.js": "order.push('sta');",
					"extra.js": "order.push('extra');",
				},
				["extra.js"],
			),
		).toBe("assert,sta,extra");
	});

	it("keeps global lexical bindings visible to subsequent scripts", () => {
		expect(
			execute("if ('value' in globalThis) throw new Error('lexical leaked'); value;", {
				"assert.js": "const value = 42;",
				"sta.js": "",
			}),
		).toBe(42);
	});

	it("omits every harness include for raw tests", () => {
		expect(test262HarnessNames({ flags: ["raw"], includes: ["ignored.js"] })).toEqual([]);
	});

	it("places async completion support before declared includes", () => {
		expect(
			test262HarnessNames({ flags: ["async"], includes: ["asyncHelpers.js"] }),
		).toEqual(["assert.js", "sta.js", "doneprintHandle.js", "asyncHelpers.js"]);
	});
});
