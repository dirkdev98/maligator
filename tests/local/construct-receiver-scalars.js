"use strict";
// Class instances that only their own fields observe, next to ones that escape or read
// a field before its definition. Counts come from argv so Core cannot fold the loops.
const count = 2000 + process.argv.length;
let work = 0;

class Pair {
	first = count & 7;
	second = String(work);
	constructor(index) {
		work = (work + (index & 3)) | 0;
	}
}

class Shadowed {
	value = 3;
	get value() {
		return -1;
	}
}

class Chained {
	a = count;
	b = this.a + 1;
}

class Early {
	a = this.b;
	b = 2;
}

class Twice {
	x = 1;
	x = 2;
}

let riskyCalls = 0;
function riskyValue() {
	riskyCalls++;
	if (riskyCalls % 7 === 0) throw new RangeError("risky");
	return riskyCalls & 3;
}
class Risky {
	v = riskyValue();
}

function moduleLevelPairs(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const pair = new Pair(i);
		total += pair.first + pair.second.length;
	}
	return total;
}

function nestedScenario(n) {
	let local = 0;
	class Box {
		value = n & 15;
		constructor(index) {
			local = (local + (index & 3)) | 0;
		}
	}
	function nestedBoxes(m) {
		let total = 0;
		for (let i = 0; i < m; i++) {
			try {
				total += new Box(i).value;
			} catch {
				total = -1;
			}
		}
		return total;
	}
	return [nestedBoxes(n), local];
}

function shadowedField(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total += new Shadowed().value;
	return total;
}

function chainedFields(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total += new Chained().b;
	return total;
}

function earlyRead(n) {
	let text = "";
	for (let i = 0; i < n; i++) text = String(new Early().a);
	return text;
}

function duplicateField(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total += new Twice().x;
	return total;
}

function escapingInstance(n) {
	let last;
	for (let i = 0; i < n; i++) {
		const pair = new Pair(i);
		if (i === n - 1) last = pair;
	}
	return [last instanceof Pair, Object.keys(last).join(), last.first];
}

function throwingInitializer(n) {
	let total = 0;
	let caught = "";
	for (let i = 0; i < n; i++) {
		try {
			total += new Risky().v;
		} catch (error) {
			caught = error.name;
			total -= 100;
		}
	}
	return [total, caught];
}

console.log("pairs", moduleLevelPairs(count), work);
console.log("nested", nestedScenario(count).join());
console.log("shadowed", shadowedField(count));
console.log("chained", chainedFields(count));
console.log("early", earlyRead(count));
console.log("duplicate", duplicateField(count));
console.log("escaping", escapingInstance(count).join(), work);
console.log("throwing", throwingInitializer(count).join(), riskyCalls);
