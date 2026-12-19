// The fast entry of `locStart` fits its size limit only while the recursive call
// cannot use that same entry, so its admission flips with its own availability.
function locStart(node) {
	const start = node.range?.[0] ?? node.start;
	const decorator = (node.declaration?.decorators ?? node.decorators)?.[0];
	return decorator ? Math.min(locStart(decorator), start) : start;
}
const offsetFrom = (offset) => (node) => (node.label ? 0 : locStart(node) + offset);
const nodes = [
	{ start: 3 },
	{ range: [5, 9], decorators: [{ start: 1 }] },
	{ label: "x" },
];
const at = offsetFrom(2);
let total = 0;
for (const node of nodes) total += at(node) + locStart(node);
console.log(total);
