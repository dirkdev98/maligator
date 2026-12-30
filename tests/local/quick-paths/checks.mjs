function fail(message) {
	throw new RangeError(`checks: ${message}`);
}

export function register(value) {
	if ((value & 31) !== value) fail(`register ${String(value)}`);
	return value;
}

export function unsigned(value, bits) {
	if (value >>> 0 !== value || value >>> bits !== 0)
		fail(`${String(value)} takes more than ${bits} bits`);
	return value;
}

export function below(value, limit) {
	if (value < limit) return value;
	throw new RangeError(`${String(value)} is not below ${String(limit)}`);
}

const made = new Map();
let lastKey = {};
let last;
function make(key) {
	const value = made.get(key) ?? { key, uses: 0 };
	made.set(key, value);
	lastKey = key;
	last = value;
	return value;
}

export function cached(key) {
	if (key === lastKey) return last;
	return make(key);
}

function describe(record, size) {
	return `${typeof size} of ${Object.keys(record).length}`;
}

export function sizeOf(record) {
	const { size } = record;
	if (size === 0) return "empty";
	return describe(record, size);
}

export class Words {
	#words = new Uint32Array(2);
	#size = 0;

	#grow() {
		const words = new Uint32Array(this.#words.length * 2);
		words.set(this.#words);
		this.#words = words;
	}

	add(word) {
		if (this.#size === this.#words.length) this.#grow();
		this.#words[this.#size++] = word;
		return this;
	}

	list() {
		return [...this.#words.subarray(0, this.#size)];
	}
}

export class Span {
	constructor(start, end) {
		if (start > end) fail(`${start} is behind ${end}`);
		this.start = start;
		this.end = end;
	}
}

export class Named {
	constructor(name) {
		this.name = name;
	}

	label(prefix) {
		if (prefix === undefined) return this.name;
		return this.join(prefix);
	}

	join(prefix) {
		return [prefix, this.name].join(" ");
	}
}

export function counter(limit) {
	let count = 0;
	let refused = 0;
	function next(step) {
		if (step === 0) return count;
		if (count + step > limit) return `${++refused} refused at ${count}`;
		count = [count, step].reduce((sum, each) => sum + each);
		return count;
	}
	let current = next;
	return {
		twice: (step) => [next(step), next(step)],
		run: (step) => current(step),
		replace: (other) => (current = other(current)),
	};
}

export function depthOf(node) {
	if (node === null) return 0;
	return 1 + Math.max(depthOf(node.left), depthOf(node.right));
}
