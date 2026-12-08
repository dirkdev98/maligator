"use strict";

const count = 2000 + process.argv.length;

// The parent reads and writes bindings of the function that declares both classes.
function defaulted(n) {
	let work = 0;
	const offset = n & 1;
	class Base {
		constructor(index) {
			this.weight = (index & 3) + 1 + offset;
			work = (work + this.weight) | 0;
		}
	}
	class Defaulted extends Base {
		unit = 1;
	}
	function run(n) {
		let total = 0;
		for (let i = 0; i < n; i++) total = (total + new Defaulted(i).weight) | 0;
		return total;
	}
	let total = 0;
	for (let round = 0; round < 2; round++) total = run(n);
	return total + " " + work;
}

function explicit(n) {
	let work = 0;
	class Base {
		constructor(index) {
			this.weight = (index & 3) + 1;
			work = (work + 1) | 0;
		}
	}
	class Explicit extends Base {
		constructor(index) {
			super(index);
			this.value = this.weight * 2;
		}
	}
	function run(n) {
		let total = 0;
		for (let i = 0; i < n; i++) total = (total + new Explicit(i).value) | 0;
		return total;
	}
	let total = 0;
	for (let round = 0; round < 2; round++) total = run(n);
	return total + " " + work;
}

// Halfway through, the derived class takes the parent of another call, a closure of the
// same constructor over that call's bindings.
function swappedParent(n, other) {
	let work = 0;
	class Base {
		constructor(index) {
			this.weight = (index & 3) + 1;
			work = (work + 1) | 0;
		}
	}
	class Defaulted extends Base {
		unit = 1;
	}
	function run(n) {
		let total = 0;
		for (let i = 0; i < n; i++) {
			if (i === count >> 2 && other !== undefined)
				Object.setPrototypeOf(Defaulted, other.Base);
			total = (total + new Defaulted(i).weight) | 0;
		}
		return total;
	}
	let total = 0;
	for (let round = 0; round < 2; round++) total = run(n >> round);
	return { total, Base, work: () => work };
}

// The outer call's subclass extends the parent that the inner call declared: the same
// constructor, closed over the inner call's bindings.
function inheritedParent(n, offset, depth, results) {
	let work = 0;
	class Base {
		constructor(index) {
			this.weight = (index & 3) + offset;
			work = (work + offset) | 0;
		}
	}
	const Parent = depth > 0 ? inheritedParent(n, offset * 10, depth - 1, results) : Base;
	class Defaulted extends Parent {
		unit = 1;
	}
	function run(n) {
		let total = 0;
		for (let i = 0; i < n; i++) total = (total + new Defaulted(i).weight) | 0;
		return total;
	}
	let total = 0;
	for (let round = 0; round < 2; round++) total = run(n);
	results.push(offset + ":" + total + ":" + work);
	return Base;
}

const allocationCases = { defaulted, explicit };
const selected = process.env.SCOPED_PARENT_CASE;
if (allocationCases[selected] !== undefined) {
	console.log(selected, allocationCases[selected](count), count);
} else {
	console.log("defaulted", defaulted(count));
	console.log("explicit", explicit(count));
	const first = swappedParent(count);
	const second = swappedParent(count, first);
	console.log("swapped-parent", first.total, second.total, first.work(), second.work());
	const inherited = [];
	inheritedParent(count, 1, 1, inherited);
	console.log("inherited-parent", inherited.join(" "));
}
