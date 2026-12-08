"use strict";

const count = 2000 + process.argv.length;

class IfElse {
	constructor(index) {
		if (index & 1) this.weight = 3;
		else this.weight = (index & 3) + 1;
		this.value = 4;
	}
}

class Conditional {
	constructor(index) {
		this.weight = index & 1 ? index & 7 : 2;
		this.value = this.weight * 2;
	}
}

class Switching {
	constructor(index) {
		switch (index & 3) {
			case 0:
				this.value = 4;
				break;
			case 1:
				this.value = 6;
				break;
			default:
				this.value = index & 15;
		}
		this.weight = this.value + 1;
	}
}

class WithField {
	label = "field";
	constructor(index) {
		if (index & 1) this.weight = index & 7;
		else this.weight = 2;
		this.value = this.label.length;
	}
}

class OrderByArm {
	constructor(index) {
		if (index & 1) {
			this.first = index;
			this.second = 1;
		} else {
			this.second = 2;
			this.first = index;
		}
	}
}

class OneArmOnly {
	constructor(index) {
		if (index & 1) this.extra = index;
		this.value = 1;
	}
}

class Throwing {
	constructor(index) {
		if (index % 7 === 3) throw new RangeError("bad index " + index);
		this.weight = index & 3;
		this.value = 2;
	}
}

// The throwing arm stores before it throws, and comes after the returning block.
class ThrowingAfterStore {
	constructor(index) {
		if (index % 5 === 4) {
			this.weight = index & 1;
			throw new RangeError("late " + this.weight);
		}
		this.weight = index & 7;
		this.value = 1;
	}
}

class SetterMidLoop {
	constructor(index) {
		if (index & 1) this.weight = 3;
		else this.weight = index & 7;
		this.value = 1;
	}
}

class SetterFromValueOf {
	constructor(index) {
		if (index & 1) this.weight = 3;
		else this.weight = 5;
		this.value = 1;
	}
}

function ifElse(n) {
	let total = 0;
	for (let i = 0; i < n; i++)
		total = (total + new IfElse(i).weight + new IfElse(i).value) | 0;
	return total;
}

function conditional(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new Conditional(i).value) | 0;
	return total;
}

function switching(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new Switching(i).weight) | 0;
	return total;
}

function withField(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new WithField(i).weight) | 0;
	return total;
}

function keysAfterRead(n) {
	let total = 0;
	let keys = "";
	for (let i = 0; i < n; i++) {
		const instance = new IfElse(i);
		const fielded = new WithField(i);
		total = (total + instance.weight + fielded.value) | 0;
		if (i < 4)
			keys +=
				Object.keys(instance).join(",") + "/" + Object.keys(fielded).join(",") + ";";
	}
	return total + " " + keys;
}

function orderByArm(n) {
	let total = 0;
	let keys = "";
	for (let i = 0; i < n; i++) {
		const instance = new OrderByArm(i);
		total = (total + instance.second) | 0;
		if (i < 4) keys += Object.keys(instance).join(",") + ";";
	}
	return total + " " + keys;
}

function oneArmOnly(n) {
	let total = 0;
	let present = 0;
	for (let i = 0; i < n; i++) {
		const instance = new OneArmOnly(i);
		total = (total + instance.value) | 0;
		if ("extra" in instance) present++;
	}
	return total + " " + present;
}

function throwing(n) {
	let total = 0;
	let thrown = 0;
	for (let i = 0; i < n; i++) {
		try {
			total = (total + new Throwing(i).weight) | 0;
		} catch (error) {
			if (error instanceof RangeError) thrown++;
		}
	}
	return total + " " + thrown;
}

function throwingAfterStore(n) {
	let total = 0;
	let thrown = "";
	for (let i = 0; i < n; i++) {
		try {
			total = (total + new ThrowingAfterStore(i).weight) | 0;
		} catch (error) {
			if (i < 10) thrown += error.message + ";";
		}
	}
	return total + " " + thrown;
}

let setterWrites = 0;
function installWeightSetter(target) {
	Object.defineProperty(target.prototype, "weight", {
		configurable: true,
		get() {
			return -1;
		},
		set(value) {
			setterWrites = (setterWrites + value) | 0;
		},
	});
}

function setterMidLoop(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) installWeightSetter(SetterMidLoop);
		const instance = new SetterMidLoop(i);
		total = (total + instance.weight + instance.value) | 0;
	}
	return total + " " + setterWrites + " " + Object.keys(new SetterMidLoop(1)).join(",");
}

// The branch condition converts its operand, which installs the setter between the
// layout guard and the first store.
function setterFromValueOf(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const index =
			i === n >> 1
				? {
						valueOf() {
							installWeightSetter(SetterFromValueOf);
							return 1;
						},
					}
				: i;
		const instance = new SetterFromValueOf(index);
		total = (total + instance.weight + instance.value) | 0;
	}
	return (
		total + " " + setterWrites + " " + Object.keys(new SetterFromValueOf(1)).join(",")
	);
}

const allocationCases = {
	"if-else": ifElse,
	conditional,
	switch: switching,
	"with-field": withField,
};
const selected = process.env.BRANCHING_CONSTRUCTOR_CASE;
if (allocationCases[selected] !== undefined) {
	console.log(selected, allocationCases[selected](count), count);
} else {
	console.log("if-else", ifElse(count));
	console.log("conditional", conditional(count));
	console.log("switch", switching(count));
	console.log("with-field", withField(count));
	console.log("keys-after-read", keysAfterRead(count));
	console.log("order-by-arm", orderByArm(count));
	console.log("one-arm-only", oneArmOnly(count));
	console.log("throwing", throwing(count));
	console.log("throwing-after-store", throwingAfterStore(count));
	console.log("setter-mid-loop", setterMidLoop(count));
	console.log("setter-from-value-of", setterFromValueOf(count));
}
