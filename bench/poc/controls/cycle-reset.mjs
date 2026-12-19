const nodes = [1, 2, 4];
function close(mask, edges) {
	let prev;
	do {
		prev = mask;
		for (const x of nodes) if (mask & x) mask |= edges[x];
	} while (prev !== mask);
	return mask;
}
function state(i) {
	const edges = {};
	let bit = 8;
	for (const x of nodes) {
		edges[x] = 0;
		for (const y of nodes)
			if (x !== y) {
				if (i & bit) edges[x] |= y;
				bit *= 2;
			}
	}
	const reach = {},
		group = {},
		seed = i & 7;
	for (const x of nodes) reach[x] = close(x, edges);
	let truth = 0;
	for (const x of nodes) {
		if (reach[x] & seed) truth |= x;
		group[x] = 0;
		for (const y of nodes) if (reach[x] & y && reach[y] & x) group[x] |= y;
	}
	return { edges, group, seed, truth };
}
function refresh(a, b, reset, order) {
	let dirty = a.seed ^ b.seed;
	for (const x of nodes) if (a.edges[x] !== b.edges[x]) dirty |= x;
	for (const x of nodes) if (dirty & x) dirty |= a.group[x];
	const seen = new Set();
	let out = a.truth,
		changed = 0;
	function visit(x) {
		const g = b.group[x];
		if (seen.has(g)) return;
		seen.add(g);
		let deps = 0;
		for (const y of nodes) if (g & y) deps |= b.edges[y] & ~g;
		for (const y of order) if (deps & y) visit(y);
		if (!(dirty & g) && !(deps & changed)) return;
		const active = b.seed & g || deps & out || (!reset && g & (g - 1) && a.truth & g);
		out = (out & ~g) | (active ? g : 0);
		changed |= (out ^ a.truth) & g;
	}
	for (const x of order) visit(x);
	return out;
}
const states = Array.from({ length: 512 }, (_, i) => state(i));
const orders = [
	[1, 2, 4],
	[1, 4, 2],
	[2, 1, 4],
	[2, 4, 1],
	[4, 1, 2],
	[4, 2, 1],
];
let cases = 0,
	wrong = 0,
	stale = 0;
for (const a of states)
	for (const b of states) {
		cases++;
		for (const order of orders) if (refresh(a, b, true, order) !== b.truth) wrong++;
		if (refresh(a, b, false, nodes) !== b.truth) stale++;
	}
console.log({ cases, schedules: cases * orders.length, wrong, stale });
