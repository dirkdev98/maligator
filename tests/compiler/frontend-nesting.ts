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

const WRAPPERS = [
	["while (item) {", "}"],
	["item(() => {", "});"],
	["class Parcel { static {", "} }"],
	["item(({ [item]: () => {", "} }));"],
] as const;

export function mixedNesting(depth: number): string {
	const layers = Array.from(
		{ length: depth },
		(_, index) => WRAPPERS[index % WRAPPERS.length]!,
	);
	const open = layers.map(([start]) => start).join("\n");
	const close = layers
		.reverse()
		.map(([, end]) => end)
		.join("\n");
	return `function entry(item) {\n${open}\nitem;\n${close}\n}`;
}

const TYPE_WRAPPERS = {
	"object types": ["{ field: ", " }"],
	"type arguments": ["Box<", ">"],
	"parenthesized types": ["(", ")"],
	"conditional types": ["Item extends Cargo ? ", " : never"],
} as const;

export const DEEP_TYPE_CASES = Object.entries(TYPE_WRAPPERS).map(
	([name, [open, close]]) => ({
		name,
		source: `type Deep = ${open.repeat(5_001)}number${close.repeat(5_001)};\nexport function entry() { return 7; }`,
		functions: 1,
	}),
);

export function nestedTypedDefaults(depth: number, classes = false): string {
	const open = "(value: number = ";
	const close = ") => value";
	const expression = classes
		? `${`${open}class Parcel { read() { return `.repeat(depth)}7${`; } }${close}`.repeat(depth)}`
		: `${open.repeat(depth)}7${close.repeat(depth)}`;
	return `export function entry() { return ${expression}; }`;
}
