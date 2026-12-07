class Index {
	static #value = 0;
	static set(value) {
		this.#value = value;
	}
	static get() {
		return this.#value;
	}
	static has(value) {
		return this.#value === value;
	}
}

const cursor = {
	set(value) {
		this.value = value + 1;
	},
	get() {
		return this.value;
	},
	has(value) {
		return this.value === value;
	},
};

function Bucket() {}
Bucket.prototype.get = function () {
	return this.value;
};
Bucket.prototype.has = function (value) {
	return this.get() === value;
};
const bucket = new Bucket();
const map = new Map();
const seen = new Set();
function sample() {
	let score = 0;
	for (let i = 0; i < 32; i++) {
		Index.set(i);
		cursor.set(i);
		bucket.value = i;
		map.set(i, i + 2);
		seen.add(i);
		if (Index.has(i) && cursor.has(i + 1) && bucket.has(i) && seen.has(i) && map.has(i))
			score += Index.get() + cursor.get() + map.get(i);
	}
	return score;
}
console.log(sample());
Index.has = (value) => value % 2 === 0;
cursor.get = () => -1;
console.log(sample());

const bytes = new Uint8Array(4);
const weak = new WeakMap();
const weakKey = {};
function store(target, first, second) {
	return target.set(first, second);
}
for (let i = 0; i < 4; i++) {
	store(map, i, i * 3);
	store(weak, weakKey, i);
	store(bytes, [i, i + 1], i & 2);
}
console.log(map.get(3), weak.get(weakKey), bytes.join());

const input = new Uint8Array([9, 7, 5]);
function copied(result) {
	console.log("copy", result, bytes.join());
}
copied(store(bytes, input, 0));
copied(store(bytes, input.subarray(0, 0), bytes.length));
const overlap = bytes.subarray(0, 3);
function offset() {
	Object.defineProperty(bytes, "set", { value: () => "replaced", configurable: true });
	return 1;
}
copied(bytes.set(overlap, offset()));
console.log(store(bytes, input, 0));
const wrongReceiver = { set: Uint8Array.prototype.set };
try {
	store(wrongReceiver, input, {
		valueOf() {
			throw new Error("offset ran");
		},
	});
} catch (error) {
	console.log(error.name);
}
