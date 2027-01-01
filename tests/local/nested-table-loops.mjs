// Loops that go over typed arrays of a module from functions with a loop of their own, and
// then over everything else that can come to those places.
const print = (value) => (Object.is(value, -0) ? "-0" : String(value));
const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return error.constructor.name;
	}
};

class Graph {
	starts;
	edges;
	weights;
	constructor(size) {
		this.starts = new Uint32Array(size + 1);
		this.edges = new Uint32Array(size * 3);
		this.weights = new Float64Array(size * 3);
		for (let node = 0; node < size; node++) {
			this.starts[node + 1] = node * 3 + 3;
			for (let edge = 0; edge < 3; edge++) {
				this.edges[node * 3 + edge] = (node * 7 + edge * 5) % size;
				this.weights[node * 3 + edge] = edge === 1 ? -0 : node / 2 - edge;
			}
		}
	}
}
function around(graph, node) {
	let sum = 0;
	for (let at = graph.starts[node]; at < graph.starts[node + 1]; at++)
		sum += graph.edges[at];
	return sum;
}
function heaviest(graph, node) {
	let most = -Infinity;
	for (let at = graph.starts[node]; at < graph.starts[node + 1]; at++)
		if ((graph.weights[at] ?? 1) > most) most = graph.weights[at];
	return most;
}
function walk(graph, size) {
	let sum = 0;
	let last;
	for (let node = 0; node < size; node++) {
		sum += around(graph, node);
		last = heaviest(graph, node);
		sum += last;
	}
	return `${print(sum)} ${print(last)}`;
}

const sizes = new Int32Array(8);
const names = ["a", "b", "c", "d"];
const kinds = new Map(names.map((name, index) => [name, index]));
/** An element that may be missing, with a default for it. */
function widths(table, order) {
	let total = 0;
	for (let at = 0; at < order.length; at++) {
		const size = table[kinds.get(order[at]) ?? 20] ?? 0.5;
		total += size;
	}
	return print(total);
}
/** What a loop takes for a number comes from a copied function or from the call. */
const pick = (table, other, at) => (at % 2 === 0 ? table : other)[at];
function joined(table, other, to) {
	let all = "";
	let sum = 0;
	for (let at = 0; at < to; at++) {
		const value = pick(table, other, at);
		sum += value;
		all += `${print(value)},`;
	}
	return `${all} ${print(sum)}`;
}

const graph = new Graph(40);
for (let round = 0; round < 4; round++) {
	sizes[round] = round * 3 - 1;
	console.log(
		walk(graph, 40),
		widths(sizes, names),
		widths(sizes, ["a", "none", "b"]),
		joined(sizes, graph.weights, 8),
	);
}

const ints = () => Int32Array.of(5, 6, 9, 2, 1, 0, 3, 7);
const detached = () => {
	const view = ints();
	structuredClone(view.buffer, { transfer: [view.buffer] });
	return view;
};
const resized = () => {
	const buffer = new ArrayBuffer(32, { maxByteLength: 64 });
	const view = new Int32Array(buffer);
	view.set(ints());
	buffer.resize(12);
	return view;
};
const strangers = {
	int32: ints,
	float32: () => Float32Array.of(0.1, 1.5, 3, 4, 5, 6, 7, 8),
	bigint: () => BigInt64Array.of(0n, 2n, 3n, 4n),
	short: () => Uint32Array.of(0, 2),
	detached,
	resized,
	numbers: () => [0, 2, 4, 5, 6, 7, 8, 9],
	texts: () => ["0", "2", "x", null, true, undefined, {}, "8"],
	holes: () => [0, , 3, , 5],
	text: () => "01234567",
	object: () => ({
		0: 0,
		get 1() {
			return 3;
		},
		2: { valueOf: () => 5 },
	}),
	proxy: () =>
		new Proxy(ints(), { get: (target, key) => (key === "1" ? 11 : target[key]) }),
	number: () => 5,
	undefined: () => undefined,
	null: () => null,
};
for (const [name, make] of Object.entries(strangers))
	for (const field of ["starts", "edges", "weights"]) {
		const other = new Graph(6);
		other[field] = make();
		console.log(
			name,
			field,
			attempt(() => walk(other, 6)),
			attempt(() => widths(make(), names)),
			attempt(() => joined(sizes, make(), 8)),
			attempt(() => joined(make(), sizes, 8)),
			walk(graph, 6),
		);
	}

/** A field that gets another array while a loop is at it. */
function swapping(target, at, next) {
	let sum = 0;
	for (let node = 0; node < 6; node++) {
		if (node === at) target.edges = next;
		sum += around(target, node);
	}
	return print(sum);
}
for (const [name, make] of Object.entries(strangers))
	console.log(
		name,
		attempt(() => swapping(new Graph(6), 3, make())),
	);
