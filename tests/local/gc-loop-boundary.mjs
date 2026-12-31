import assert from "node:assert/strict";

const [turns, nodes] = process.argv.slice(2).map(Number);

function tree(size) {
	let root;
	for (let index = 0; index < size; index++)
		root = { index, left: root, right: { index }, name: undefined };
	return root;
}

function sum(node) {
	let total = 0;
	for (; node !== undefined; node = node.left) total += node.right.index;
	return total;
}

let total = 0;
for (let turn = 0; turn < turns; turn++) total += sum(tree(nodes));
assert.equal(total, (turns * nodes * (nodes - 1)) / 2);
