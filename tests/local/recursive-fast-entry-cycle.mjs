// `locStart` of Prettier's parsers, which a compiler can go round in circles on: whether
// an entry of its own is worth its code depends on whether its own call may use that entry.
function locStart(node) {
	const start = node.range?.[0] ?? node.start;
	const decorator = (node.declaration?.decorators ?? node.decorators)?.[0];
	return decorator ? Math.min(locStart(decorator), start) : start;
}
// The same on Numbers alone, where the entry stands.
function nearest(node, start) {
	const own = start * 2 - node.start;
	const inner = node.decorators ? nearest(node.decorators[0], own - 1) : own;
	return inner < own ? inner : own;
}
const offsetFrom = (offset) => (node) => (node.label ? 0 : locStart(node) + offset);
const nodes = [
	{ start: 3 },
	{ start: 4, range: [5, 9], decorators: [{ start: 1 }] },
	{ start: 7, label: "x" },
];
const at = offsetFrom(2);
const total = [];
for (const node of nodes)
	total.push(at(node), locStart(node), nearest(node, +nodes.length));
console.log(total.join());
