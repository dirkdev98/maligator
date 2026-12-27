/** What opens and closes a level around `x`, by the kind of expression, for those without a limit. */
export const NESTED_EXPRESSIONS = {
	parentheses: ["(", ")"],
	"negated parentheses": ["!(", ")"],
	"operands of every precedence": ["x = x | x ^ x & x == x < x << x + x * x ** (", ")"],
	keys: ["x[", "]"],
	arguments: ["x(", ")"],
	"arguments of methods": ["x.y(", ")"],
	"arguments of a constructor": ["new x(", ")"],
	constructors: ["new ", ""],
	arrays: ["[", "]"],
	objects: ["({ x: ", " })"],
	"template substitutions": ["`${", "}`"],
	"values of conditionals": ["x ? ", " : x"],
	"optional chains": ["x?.[", "]"],
} as const satisfies Readonly<Record<string, readonly [open: string, close: string]>>;

export function nestedExpression(
	kind: keyof typeof NESTED_EXPRESSIONS,
	depth: number,
): string {
	const [open, close] = NESTED_EXPRESSIONS[kind];
	return `function f(x) { ${open.repeat(depth)}x${close.repeat(depth)} }`;
}
