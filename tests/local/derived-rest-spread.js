"use strict";

const count = 2000 + process.argv.length;

// Each derived class follows its own base, so its heritage is that base's binding.
class Base {
	constructor(weight, label) {
		this.weight = weight;
		this.label = label;
	}
}
class Spreading extends Base {
	constructor(...rest) {
		super(...rest);
		this.total = this.weight + this.label.length;
	}
}

class AfterFirstBase {
	constructor(weight, label) {
		this.weight = weight;
		this.label = label;
	}
}
class SpreadingAfterFirst extends AfterFirstBase {
	constructor(first, ...rest) {
		super(...rest);
		this.total = first * this.weight;
	}
}

let constructions = 0;
function replaceIteratorAt(construction) {
	if (++constructions === construction)
		Array.prototype[Symbol.iterator] = replacementIterator;
}
class ReplacingBase {
	constructor(weight, label) {
		this.weight = weight;
		this.label = label;
	}
}
class ReplacingBeforeSuper extends ReplacingBase {
	constructor(...rest) {
		replaceIteratorAt(count >> 1);
		super(...rest);
		this.total = this.weight + this.label.length;
	}
}

class SwapBase {
	constructor(weight, label) {
		this.weight = weight;
		this.label = label;
	}
}
class SpreadingSwapped extends SwapBase {
	constructor(...rest) {
		super(...rest);
		this.total = this.weight + this.label.length;
	}
}
class OtherSwapBase {
	constructor(weight, label) {
		this.weight = -weight;
		this.label = label + "!";
	}
}

function replacementIterator() {
	const values = [40, "replaced"];
	let index = 0;
	return {
		next() {
			return index < values.length
				? { done: false, value: values[index++] }
				: { done: true, value: undefined };
		},
	};
}

function spreadFields(n) {
	let total = 0;
	for (let i = 0; i < n; i++)
		total = (total + new Spreading((i & 3) + 1, "ab").total) | 0;
	return total;
}

function spreadAfterFirst(n) {
	let total = 0;
	for (let i = 0; i < n; i++)
		total = (total + new SpreadingAfterFirst(i & 7, (i & 3) + 1, "abc").total) | 0;
	return total;
}

function spreadAfterFirstWithoutRest(n) {
	let missing = 0;
	for (let i = 0; i < n; i++)
		if (Number.isNaN(new SpreadingAfterFirst(i).total)) missing = (missing + 1) | 0;
	return missing;
}

// super(...rest) iterates the rest through Array.prototype[Symbol.iterator].
function iteratorReplacedMidLoop(n) {
	const original = Array.prototype[Symbol.iterator];
	let total = 0;
	try {
		for (let i = 0; i < n; i++) {
			if (i === n >> 1) Array.prototype[Symbol.iterator] = replacementIterator;
			total = (total + new Spreading((i & 3) + 1, "abc").total) | 0;
		}
	} finally {
		Array.prototype[Symbol.iterator] = original;
	}
	return total;
}

function iteratorReplacedBeforeSuper(n) {
	const original = Array.prototype[Symbol.iterator];
	let total = 0;
	try {
		for (let i = 0; i < n; i++)
			total = (total + new ReplacingBeforeSuper((i & 3) + 1, "abc").total) | 0;
	} finally {
		Array.prototype[Symbol.iterator] = original;
	}
	return total;
}

function parentSwappedMidLoop(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) Object.setPrototypeOf(SpreadingSwapped, OtherSwapBase);
		total = (total + new SpreadingSwapped((i & 3) + 1, "ab").total) | 0;
	}
	return total;
}

const allocationCases = {
	spread: spreadFields,
	"spread-after-first": spreadAfterFirst,
};
// A replaced array iterator stays observable to the rest of the process, so each of
// these runs alone.
const iteratorCases = {
	"iterator-replaced": iteratorReplacedMidLoop,
	"iterator-replaced-before-super": iteratorReplacedBeforeSuper,
};
const selected = process.env.DERIVED_REST_SPREAD_CASE;
if (allocationCases[selected] !== undefined) {
	console.log(selected, allocationCases[selected](count), count);
} else if (iteratorCases[selected] !== undefined) {
	console.log(selected, iteratorCases[selected](count));
} else {
	console.log("spread", spreadFields(count));
	console.log("after-first", spreadAfterFirst(count), spreadAfterFirstWithoutRest(count));
	console.log("parent-swapped", parentSwappedMidLoop(count));
}
