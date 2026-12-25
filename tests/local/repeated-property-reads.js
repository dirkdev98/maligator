// Loops whose reads all find the same thing on a prototype chain, by name of the loop.
const rounds = 20_000;

class Path {
	constructor(...nodes) {
		this.nodes = nodes;
	}
	get node() {
		return this.nodes[this.nodes.length - 1];
	}
	get depth() {
		return this.nodes.length;
	}
}

const readers = [
	(path) => path.node + path.depth,
	(path) => path.depth - path.node,
	(path) => (path.depth === 2 ? path.node : 0),
];

const loops = {
	getters() {
		const paths = [new Path(3, 4), new Path(5, 6)];
		let sum = 0;
		for (let round = 0; round < rounds; round++)
			for (const read of readers) sum += read(paths[round & 1]);
		return sum;
	},
	missing() {
		const values = ["text", 4, true, ["element"], { type: "object" }];
		let found = 0;
		for (let round = 0; round < rounds; round++)
			if (values[round % values.length].type !== undefined) found++;
		return found;
	},
};

const loop = process.argv[2];
console.log(`${loop} ${rounds} ${loops[loop]()}`);
