function traverse() {
	const values = Array.from({ length: 4 }, (_, index) => index + 1);
	delete values[1];
	Object.setPrototypeOf(values, { 1: 10 });
	Object.defineProperty(values, "2", {
		get() {
			return this[0] + 20;
		},
	});
	let total = 0;
	for (let index = 0; index < values.length; index++) total += values[index];
	return total;
}

function capture() {
	const reads = [];
	const withShadow = (index) => () => index;
	for (let index = 0; index < 3; index++) {
		reads.push(withShadow(index + 10), () => index);
	}
	return reads.map((read) => read()).join(",");
}

function readThroughDefault() {
	let index = 8;
	const read = (value = index) => {
		let index = 10;
		return value + index;
	};
	index = 9;
	return read();
}

class Counter {
	constructor(offset) {
		this.offset = offset;
	}
	add(value) {
		return this.offset + value;
	}
}

function callMethods() {
	const counters = Array.from({ length: 3 }, (_, index) => new Counter(index));
	const output = [];
	for (let index = 0; index < counters.length; index++) {
		if (index === 1)
			Counter.prototype.add = function (value) {
				return this.offset - value;
			};
		if (index === 2)
			counters[index].add = function (value) {
				return this.offset * value;
			};
		output.push(counters[index].add(10));
	}
	return output.join(",");
}

console.log(traverse());
console.log(capture());
console.log(readThroughDefault());
console.log(callMethods());
