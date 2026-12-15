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

// Each derived class follows its own base, so its heritage is that base's binding.
class IfElseBase {
	constructor(index) {
		this.weight = (index & 3) + 1;
	}
}
class DerivedIfElse extends IfElseBase {
	constructor(index) {
		super(index);
		if (index & 1) this.value = this.weight;
		else this.value = 4;
		this.extra = 1;
	}
}

class BranchMethodBase {
	constructor(index) {
		this.weight = index;
	}
}
class DerivedBranchMethod extends BranchMethodBase {
	first = this.weight;
	second = this.first + 1;
	constructor(index) {
		super(index);
		if (index < 0) throw this.second;
		if (index & 1) this.value = index * 2;
		else this.value = 1;
	}
	branchTotal() {
		return this.weight + this.value + this.second;
	}
}

class ThrowReceiverBase {
	constructor(index) {
		this.weight = index;
	}
}
class DerivedThrowReceiver extends ThrowReceiverBase {
	constructor(index) {
		super(index);
		if (index & 1) {
			this.value = 4;
			throw this;
		}
		this.value = 2;
	}
	throwReceiverTotal() {
		return this.weight + this.value;
	}
}

function ownMeasure() {
	return this.weight * this.value;
}

class ShadowedMethodBase {
	constructor(index) {
		this.weight = index;
	}
}
class DerivedShadowedMethod extends ShadowedMethodBase {
	measure = ownMeasure;
	constructor(index) {
		super(index);
		if (index & 1) this.value = 4;
		else this.value = 2;
	}
	measure() {
		return this.weight + this.value;
	}
}

class SwitchBase {
	constructor(index) {
		this.weight = (index & 3) + 1;
	}
}
class DerivedSwitch extends SwitchBase {
	constructor(index) {
		super(index);
		switch (index & 3) {
			case 0:
				this.value = 4;
				break;
			case 1:
				this.value = 6;
				break;
			default:
				this.value = 8;
		}
	}
}

class OneArmBase {
	constructor(index) {
		this.weight = (index & 3) + 1;
	}
}
class DerivedOneArmOnly extends OneArmBase {
	constructor(index) {
		super(index);
		if (index & 2) this.extra = index;
		this.value = 2;
	}
}

class SwapBase {
	constructor(index) {
		this.weight = index & 3;
	}
}
class OtherSwapBase {
	constructor(index) {
		this.weight = -(index & 3);
		this.label = "other";
	}
}
class DerivedSwapped extends SwapBase {
	constructor(index) {
		super(index);
		if (index & 1) this.value = 1;
		else this.value = 2;
	}
}

class SetterBase {
	constructor(index) {
		this.weight = (index & 3) + 1;
	}
}
class DerivedSetterMidLoop extends SetterBase {
	constructor(index) {
		super(index);
		if (index & 1) this.value = 3;
		else this.value = 5;
	}
}

// The parent's store converts its argument first, which may install a setter for the
// derived body's key between the layout guard and the derived stores.
class ConvertingBase {
	constructor(index) {
		this.weight = index & 3;
	}
}
class DerivedSetterFromValueOf extends ConvertingBase {
	constructor(index) {
		super(index);
		if (this.weight & 1) this.value = 3;
		else this.value = 5;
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
// A parent whose constructor branches before its stores, under derived bodies that
// branch after super().
class BranchingParent {
	constructor(index) {
		if (index & 1) this.weight = 3;
		else this.weight = (index & 3) + 1;
	}
}
class DerivedBranchingParent extends BranchingParent {
	constructor(index) {
		super(index);
		switch (index & 3) {
			case 0:
				this.value = 4;
				break;
			case 1:
				this.value = 6;
				break;
			default:
				this.value = this.weight;
		}
	}
}

class OneArmParent {
	constructor(index) {
		if (index & 2) this.extra = index;
		this.weight = 1;
	}
}
class DerivedOneArmParent extends OneArmParent {
	constructor(index) {
		super(index);
		if (index & 1) this.value = 1;
		else this.value = 2;
	}
}

class OrderByArmParent {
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
class DerivedOrderByArmParent extends OrderByArmParent {
	constructor(index) {
		super(index);
		if (index & 2) this.value = 1;
		else this.value = 2;
	}
}

class SetterParent {
	constructor(index) {
		if (index & 1) this.weight = 3;
		else this.weight = (index & 3) + 1;
	}
}
class DerivedSetterParent extends SetterParent {
	constructor(index) {
		super(index);
		if (index & 2) this.value = this.weight;
		else this.value = 5;
	}
}

class ConvertingParent {
	constructor(index) {
		if (index & 1) this.weight = 3;
		else this.weight = (index & 3) + 1;
	}
}
class DerivedConvertingParent extends ConvertingParent {
	constructor(index) {
		super(index);
		if (index & 2) this.value = this.weight;
		else this.value = 5;
	}
}

class FieldsAfterParent {
	constructor(index) {
		if (index & 1) this.weight = 3;
		else this.weight = 1;
	}
}
class DerivedFieldsAfterParent extends FieldsAfterParent {
	label = "field";
	size = this.weight * 2;
	constructor(index) {
		super(index);
		if (index & 2) this.value = this.size;
		else this.value = this.label.length;
	}
}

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

function derivedIfElse(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new DerivedIfElse(i).value) | 0;
	return total;
}

function derivedBranchMethod(n, start = 0) {
	let total = 0;
	for (let i = start; i < n; i++) total += new DerivedBranchMethod(i).branchTotal();
	return total;
}

function derivedMethodFallbacks() {
	try {
		derivedBranchMethod(1, -1);
	} catch (value) {
		console.log("derived-method-throw", value);
	}
	let escaped;
	Object.defineProperty(BranchMethodBase.prototype, "value", {
		get() {
			return this.second * 2;
		},
		set() {
			escaped = this;
		},
	});
	const total = derivedBranchMethod(4);
	console.log(
		"derived-method-setter",
		total,
		Object.keys(escaped).join(","),
		escaped.second,
	);
}

function derivedThrowReceiver(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total += new DerivedThrowReceiver(i).throwReceiverTotal();
	return total;
}

function derivedShadowedMethod(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total += new DerivedShadowedMethod(i).measure();
	return total;
}

function derivedSwitch(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new DerivedSwitch(i).value) | 0;
	return total;
}

function derivedKeys(n) {
	let total = 0;
	let keys = "";
	for (let i = 0; i < n; i++) {
		const instance = new DerivedIfElse(i);
		const partial = new DerivedOneArmOnly(i);
		total = (total + instance.value + partial.value) | 0;
		if (i < 4)
			keys +=
				Object.keys(instance).join(",") + "/" + Object.keys(partial).join(",") + ";";
	}
	return total + " " + keys;
}

function derivedParentSwapped(n) {
	let total = 0;
	let labels = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) Object.setPrototypeOf(DerivedSwapped, OtherSwapBase);
		const instance = new DerivedSwapped(i);
		total = (total + instance.weight + instance.value) | 0;
		if (instance.label === "other") labels++;
	}
	return total + " " + labels;
}

let valueWrites = 0;
function installValueSetter(target) {
	Object.defineProperty(target.prototype, "value", {
		configurable: true,
		get() {
			return -1;
		},
		set(value) {
			valueWrites = (valueWrites + value) | 0;
		},
	});
}

function derivedSetterMidLoop(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) installValueSetter(DerivedSetterMidLoop);
		const instance = new DerivedSetterMidLoop(i);
		total = (total + instance.weight + instance.value) | 0;
	}
	return (
		total + " " + valueWrites + " " + Object.keys(new DerivedSetterMidLoop(1)).join(",")
	);
}

function derivedSetterFromValueOf(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const index =
			i === n >> 1
				? {
						valueOf() {
							installValueSetter(DerivedSetterFromValueOf);
							return 1;
						},
					}
				: i;
		const instance = new DerivedSetterFromValueOf(index);
		total = (total + instance.weight + instance.value) | 0;
	}
	return (
		total +
		" " +
		valueWrites +
		" " +
		Object.keys(new DerivedSetterFromValueOf(1)).join(",")
	);
}

function derivedBranchingParent(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const instance = new DerivedBranchingParent(i);
		total = (total + instance.weight + instance.value) | 0;
	}
	return total;
}

function derivedBranchingParentKeys(n) {
	let total = 0;
	let keys = "";
	for (let i = 0; i < n; i++) {
		const partial = new DerivedOneArmParent(i);
		const ordered = new DerivedOrderByArmParent(i);
		total = (total + partial.weight + partial.value + ordered.value) | 0;
		if (i < 4)
			keys += Object.keys(partial).join(",") + "/" + Object.keys(ordered).join(",") + ";";
	}
	return total + " " + keys;
}

function derivedBranchingParentSetterMidLoop(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) installWeightSetter(SetterParent);
		const instance = new DerivedSetterParent(i);
		total = (total + instance.weight + instance.value) | 0;
	}
	return (
		total + " " + setterWrites + " " + Object.keys(new DerivedSetterParent(1)).join(",")
	);
}

// The parent's branch condition converts its operand, which installs the setter between
// the layout guard and the parent's first store.
function derivedBranchingParentSetterFromValueOf(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const index =
			i === n >> 1
				? {
						valueOf() {
							installWeightSetter(ConvertingParent);
							return 2;
						},
					}
				: i;
		const instance = new DerivedConvertingParent(index);
		total = (total + instance.weight + instance.value) | 0;
	}
	return (
		total +
		" " +
		setterWrites +
		" " +
		Object.keys(new DerivedConvertingParent(1)).join(",")
	);
}

class LinearAfterParent {
	constructor(index) {
		if (index & 1) this.weight = 1;
		else this.weight = 2;
		this.id = index;
	}
}
class DerivedLinearAfterParent extends LinearAfterParent {
	constructor(index) {
		super(index);
		this.value = index & 7;
	}
}
class LinearSetterParent {
	constructor(index) {
		if (index & 1) this.weight = 3;
		else this.weight = (index & 3) + 1;
		this.id = index;
	}
}
class DerivedLinearSetterParent extends LinearSetterParent {
	constructor(index) {
		super(index);
		this.value = this.weight + 1;
	}
}

function derivedLinearAfterBranchingParent(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const instance = new DerivedLinearAfterParent(i);
		total = (total + instance.weight + instance.value) | 0;
	}
	return total;
}

function derivedLinearAfterBranchingParentSetterMidLoop(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) installWeightSetter(LinearSetterParent);
		const instance = new DerivedLinearSetterParent(i);
		total = (total + instance.weight + instance.value + instance.id) | 0;
	}
	return (
		total +
		" " +
		setterWrites +
		" " +
		Object.keys(new DerivedLinearSetterParent(1)).join(",")
	);
}

function derivedFieldsAfterBranchingParent(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const instance = new DerivedFieldsAfterParent(i);
		total = (total + instance.size + instance.value) | 0;
	}
	return total + " " + Object.keys(new DerivedFieldsAfterParent(3)).join(",");
}

class SharedShape {
	constructor(index) {
		this.id = index & 15;
	}
}

class OtherSharedShape {
	constructor(index) {
		this.id = -(index & 15);
		this.label = "other";
	}
}

class SharedCircle extends SharedShape {
	constructor(index) {
		super(index);
		if (index & 1) this.radius = 2;
		else this.radius = (index & 7) + 1;
	}
}

class SharedSquare extends SharedShape {
	constructor(index) {
		super(index);
		this.side = (index & 3) + 2;
	}
}

function sharedParent(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const circle = new SharedCircle(i);
		total = (total + circle.id + circle.radius) | 0;
		const square = new SharedSquare(i);
		total = (total + square.id + square.side) | 0;
	}
	return total;
}

class SwapShape {
	constructor(index) {
		this.id = index & 15;
	}
}

class SwapCircle extends SwapShape {
	constructor(index) {
		super(index);
		this.radius = (index & 7) + 1;
	}
}

class SwapSquare extends SwapShape {
	constructor(index) {
		super(index);
		this.side = (index & 3) + 2;
	}
}

function sharedParentOneSwapped(n) {
	let total = 0;
	let labels = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) Object.setPrototypeOf(SwapSquare, OtherSharedShape);
		const circle = new SwapCircle(i);
		const square = new SwapSquare(i);
		total = (total + circle.id + circle.radius + square.id + square.side) | 0;
		if (circle.label === "other") labels += 1000;
		if (square.label === "other") labels++;
	}
	return total + " " + labels + " " + Object.keys(new SwapSquare(3)).join(",");
}

class SharedSetterShape {
	constructor(index) {
		this.id = index & 15;
	}
}

class SharedSetterCircle extends SharedSetterShape {
	constructor(index) {
		super(index);
		this.radius = (index & 7) + 1;
	}
}

class SharedSetterSquare extends SharedSetterShape {
	constructor(index) {
		super(index);
		this.side = (index & 3) + 2;
	}
}

let sharedIdWrites = 0;
function sharedParentSetterMidLoop(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1)
			Object.defineProperty(SharedSetterShape.prototype, "id", {
				configurable: true,
				get() {
					return 100;
				},
				set(value) {
					sharedIdWrites = (sharedIdWrites + value) | 0;
				},
			});
		const circle = new SharedSetterCircle(i);
		const square = new SharedSetterSquare(i);
		total = (total + circle.id + circle.radius + square.id + square.side) | 0;
	}
	return (
		total +
		" " +
		sharedIdWrites +
		" " +
		Object.keys(new SharedSetterCircle(1)).join(",") +
		" " +
		Object.keys(new SharedSetterSquare(1)).join(",")
	);
}

const allocationCases = {
	"if-else": ifElse,
	conditional,
	switch: switching,
	"with-field": withField,
	"derived-if-else": derivedIfElse,
	"derived-branch-method": derivedBranchMethod,
	"derived-branching-parent": derivedBranchingParent,
	"derived-linear-after-branching-parent": derivedLinearAfterBranchingParent,
	"shared-parent": sharedParent,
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
	console.log("derived-if-else", derivedIfElse(count));
	console.log("derived-branch-method", derivedBranchMethod(count));
	derivedMethodFallbacks();
	try {
		derivedThrowReceiver(2);
	} catch (receiver) {
		console.log(
			"derived-throw-receiver",
			Object.keys(receiver).join(","),
			receiver.value,
		);
	}
	console.log("derived-shadowed-method", derivedShadowedMethod(count));
	console.log("derived-switch", derivedSwitch(count));
	console.log("derived-keys", derivedKeys(count));
	console.log("derived-parent-swapped", derivedParentSwapped(count));
	console.log("derived-setter-mid-loop", derivedSetterMidLoop(count));
	console.log("derived-setter-from-value-of", derivedSetterFromValueOf(count));
	console.log("derived-branching-parent", derivedBranchingParent(count));
	console.log("derived-branching-parent-keys", derivedBranchingParentKeys(count));
	console.log(
		"derived-branching-parent-setter-mid-loop",
		derivedBranchingParentSetterMidLoop(count),
	);
	console.log(
		"derived-branching-parent-setter-from-value-of",
		derivedBranchingParentSetterFromValueOf(count),
	);
	console.log(
		"derived-fields-after-branching-parent",
		derivedFieldsAfterBranchingParent(count),
	);
	console.log(
		"derived-linear-after-branching-parent",
		derivedLinearAfterBranchingParent(count),
		Object.keys(new DerivedLinearAfterParent(1)).join(","),
	);
	console.log(
		"derived-linear-after-branching-parent-setter-mid-loop",
		derivedLinearAfterBranchingParentSetterMidLoop(count),
	);
	console.log("shared-parent", sharedParent(count));
	console.log("shared-parent-one-swapped", sharedParentOneSwapped(count));
	console.log("shared-parent-setter-mid-loop", sharedParentSetterMidLoop(count));
}
