import { Buffer } from "node:buffer";

function copyPairs(input, table, output) {
	for (let i = 0; i < input.length; i++) {
		const from = input[i] * 2;
		const to = i * 2;
		output[to] = table[from];
		output[to + 1] = table[from + 1];
	}
	return Array.from(output);
}

function swapPairs(bytes) {
	for (let i = 0; i < bytes.length; i += 2) {
		const first = bytes[i];
		bytes[i] = bytes[i + 1];
		bytes[i + 1] = first;
	}
	return Array.from(bytes);
}

const table = Buffer.from([8, 3, 5, 6, 9, 2]);
for (let i = 0; i < 10; i++) {
	copyPairs(Buffer.from([0, 2, 1]), table, Buffer.alloc(6));
	swapPairs(Buffer.from([7, 1, 4, 2]));
}

const cases = {
	buffers() {
		return [
			copyPairs(Buffer.from([2, 0, 1]), table, Buffer.alloc(6)),
			swapPairs(Buffer.from([7, 1, 4, 2])),
		];
	},
	lengthOverride() {
		const input = Buffer.from([0, 1, 2]);
		let reads = 0;
		Object.defineProperty(input, "length", { get: () => (++reads, 1) });
		const output = copyPairs(input, table, Buffer.alloc(6));
		return [output, reads];
	},
	otherKinds() {
		const input = new Uint16Array([0, 1]);
		const wide = new Uint16Array([300, 400, 500, 600]);
		return [copyPairs(input, wide, []), swapPairs(new Uint16Array([300, 400]))];
	},
	overlap() {
		const bytes = Buffer.from([8, 3, 5, 6, 9, 2]);
		return copyPairs(Buffer.from([0, 1]), bytes.subarray(0, 5), bytes.subarray(1, 5));
	},
	shortView() {
		return [
			copyPairs(Buffer.from([0, 2]), table.subarray(0, 5), Buffer.alloc(3)),
			swapPairs(new Uint8Array([5, 2, 7])),
		];
	},
	resizedView() {
		const backing = new ArrayBuffer(2, { maxByteLength: 4 });
		const input = new Uint8Array(backing);
		input.set([1, 2]);
		backing.resize(4);
		return copyPairs(input, table, new Uint8Array(8));
	},
	proxy() {
		const reads = [];
		const input = new Proxy([1, 0], {
			get(target, name, receiver) {
				reads.push(name);
				return Reflect.get(target, name, receiver);
			},
		});
		const output = copyPairs(input, table, []);
		return [output, reads];
	},
};
console.log(JSON.stringify(cases[process.env.BYTE_VIEW_PAIR_CASE]()));
