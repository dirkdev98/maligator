import { parseModule, parseScript } from "meriyah";
import type { ESTree } from "meriyah";
import { expect, it } from "vitest";
import { traverseEstree } from "../../src/compiler/estree-traversal.ts";

const options = { next: true, ranges: true } as const;

const module = `
import first, * as all from "a" with { type: "json" };
import { one, "two" as two } from "b";
export * from "c" with { type: "json" };
export * as named from "c";
export { one as three, two as "four" } from "d" with { type: "json" };
export const [element, , { key = 1, ...others }, ...rest] = [1, , ...all];
export default class extends first {
	static { one; }
	#hidden = 1;
	static open = two;
	constructor() { super(); super.open; }
	get value() { return #hidden in this; }
	async *[one]() { yield; yield* two; await one; }
}
import("e", { with: { type: "json" } });
import.meta.url;
outer: for (;;) { if (one) continue outer; else break outer; }
for (let i = 0; i < 1; i++) i = -i;
for await (const item of all) item;
for (one.key in two) ;
do { debugger; } while (one);
while (one) two;
one?.two?.[three](...rest);
one ? two : (one, two);
tag\`a\${one}b\`;
one ||= (two && one) ?? (() => two);
try { throw new Error("x"); } catch ({ message }) { message; } finally { one; }
try { one; } catch { two; }
switch (one) { case 1: two; default: }
function plain(a, { b }, [c] = [], ...d) { return function inner() { new.target; }; }
({ a: 1, one, [two]: /x/u, get b() { return 1n; }, method() {} });
var pattern = ({ one, a: [two] } = {}) => ({ one, two });
`;

/** The nodes in the order in which their parents list them. */
function listed(root: ESTree.Node): Array<string> {
	const visits: Array<string> = [];
	const walk = (value: unknown): void => {
		if (Array.isArray(value)) value.forEach(walk);
		if (value === null || typeof value !== "object" || !("type" in value)) return;
		visits.push(describe(value as ESTree.Node));
		for (const field of Object.values(value)) walk(field);
	};
	walk(root);
	return visits;
}

const describe = (node: ESTree.Node) => `${node.type} ${node.start}-${node.end}`;

it.each<[string, ESTree.Node]>([
	["a module", parseModule(module, options)],
	[
		"a script",
		parseScript("with (a) b; var c = d; if (e) function f() {}", {
			...options,
			webcompat: true,
		}),
	],
])(
	"visits every node of %s, each parent's children in the parser's order",
	(_, program) => {
		const visits: Array<string> = [];
		traverseEstree(program, (node) => {
			visits.push(describe(node));
		});
		expect(visits).toEqual(listed(program));
	},
);
