"use strict";
// Class instances that only their own fields observe, next to ones that escape or read
// a field before its definition. Counts come from argv so Core cannot fold the loops.
let unreadSink;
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

class Task {
	constructor(index) {
		this.weight = (index & 3) + 1;
		this.value = riskyFree(index);
		work = (work + this.weight) | 0;
	}
}
function riskyFree(index) {
	return (index & 7) + count;
}

function assignedFields(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new Task(i).value) | 0;
	return total;
}

let armAt = -1;
let trapped = 0;
function armSetter(index) {
	if (index === armAt)
		Object.defineProperty(Trap.prototype, "value", {
			get() {
				return -7;
			},
			set(value) {
				trapped += value;
			},
			configurable: true,
		});
	return index & 3;
}
class Trap {
	constructor(index) {
		this.weight = index & 1;
		this.value = armSetter(index);
	}
}

function setterInstalledMidConstructor(n) {
	armAt = n >> 1;
	let total = 0;
	for (let i = 0; i < n; i++) total += new Trap(i).value + new Trap(i).weight;
	return [total, trapped];
}

let freezeAt = -1;
function freezeLabel(index) {
	if (index === freezeAt)
		Object.defineProperty(Object.prototype, "label", {
			value: "frozen",
			writable: false,
			configurable: true,
		});
	return String(index & 3);
}
class Labeled {
	constructor(index) {
		this.size = index & 1;
		this.label = freezeLabel(index);
	}
}

function readOnlyInstalledMidConstructor(n) {
	freezeAt = n >> 1;
	let text = "";
	let rejected = 0;
	for (let i = 0; i < n; i++) {
		try {
			text = new Labeled(i).label;
		} catch (error) {
			if (error instanceof TypeError) rejected++;
		}
	}
	delete Object.prototype.label;
	return [text, rejected];
}

let watched = 0;
function watch(object) {
	Object.defineProperty(object, "value", {
		set(value) {
			watched += value;
		},
		get() {
			return 1;
		},
	});
	return 0;
}
class Watched {
	constructor(index) {
		this.weight = watch(this);
		this.value = index & 3;
	}
}

function receiverEscapesBeforeStore(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total += new Watched(i).value;
	return [total, watched];
}

function nestedAssignedScenario(n) {
	let local = 0;
	class Job {
		constructor(index) {
			this.index = index;
			this.weight = (index & 3) + 1;
			local = (local + this.weight) | 0;
		}
	}
	function nestedAssigned(m) {
		let total = 0;
		for (let i = 0; i < m; i++) {
			try {
				total = (total + new Job(i).weight) | 0;
			} catch {
				total = -1;
			}
		}
		return total;
	}
	return [nestedAssigned(n), local];
}

class Settler {
	constructor(index) {
		this.index = index;
		this.value = riskyFree(index);
	}
	settle() {
		work = (work + (this.index & 7)) | 0;
		return this.value;
	}
}

function settledMethods(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new Settler(i).settle()) | 0;
	return total;
}

let swapAt = -1;
function swapSettle(index) {
	if (index === swapAt)
		Object.defineProperty(Swapped.prototype, "settle", {
			value() {
				return -this.index;
			},
		});
	return index & 3;
}
class Swapped {
	constructor(index) {
		this.index = index;
		this.value = swapSettle(index);
	}
	settle() {
		return this.value;
	}
}

function methodReplacedMidConstructor(n) {
	swapAt = n >> 1;
	let total = 0;
	for (let i = 0; i < n; i++) total += new Swapped(i).settle();
	return total;
}

let lateAt = -1;
function replaceLate(index) {
	if (index === lateAt)
		Object.defineProperty(Late.prototype, "settle", {
			value() {
				return 1000;
			},
		});
	work = (work + (index & 1)) | 0;
}
class Late {
	constructor(index) {
		this.index = index & 7;
		replaceLate(index);
	}
	settle() {
		return this.index;
	}
}

function methodReplacedAfterLastStore(n) {
	lateAt = n >> 1;
	let total = 0;
	for (let i = 0; i < n; i++) total += new Late(i).settle();
	return total;
}

class Initialized {
	index = 0;
	constructor(index) {
		this.index = index;
		this.weight = (index & 3) + 1;
	}
}

function initializedFields(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new Initialized(i).weight) | 0;
	return total;
}

let armExtraAt = -1;
let extras = 0;
function armExtra(index) {
	if (index === armExtraAt)
		Object.defineProperty(Reset.prototype, "extra", {
			set(value) {
				extras += value;
			},
			get() {
				return -3;
			},
			configurable: true,
		});
	return index & 3;
}
class Reset {
	size = 0;
	constructor(index) {
		this.size = index & 7;
		this.extra = armExtra(index);
	}
}

function fieldAssignedBeforeSetterInstalled(n) {
	armExtraAt = n >> 1;
	let total = 0;
	for (let i = 0; i < n; i++) total += new Reset(i).size;
	return [total, extras];
}

function graftSettle(target, method) {
	Object.defineProperty(target.prototype, "settle", { value: method });
}

function nestedSettledScenario(n, donor) {
	let local = 0;
	class Job {
		constructor(index) {
			this.index = index & 7;
			local = (local + 1) | 0;
		}
		settle() {
			local = (local + this.index) | 0;
			return this.index;
		}
	}
	if (donor !== undefined) graftSettle(Job, donor);
	function settleAll(m) {
		let total = 0;
		for (let i = 0; i < m; i++) {
			try {
				total = (total + new Job(i).settle()) | 0;
			} catch {
				total = -1;
			}
		}
		return total;
	}
	return [settleAll(n), local, Job.prototype.settle];
}

function methodGraftedFromAnotherCall(n) {
	const [, , donor] = nestedSettledScenario(3);
	const [total, local] = nestedSettledScenario(n, donor);
	return [total, local, donor.call({ index: 1 })];
}

// The instance stays in a local while code that never sees it updates captured state,
// which may run user code that replaces the method or throws before the call.
function heldSettledScenario(n, swapAt, throwAt) {
	let local = 0;
	let extra = 0;
	class Job {
		constructor(index) {
			this.index = index & 7;
			local = (local + 1) | 0;
		}
		settle() {
			local = (local + this.index) | 0;
			return this.index;
		}
	}
	const swapper = {
		valueOf() {
			Object.defineProperty(Job.prototype, "settle", {
				value() {
					return 100 + this.index;
				},
			});
			return 0;
		},
	};
	const thrower = {
		valueOf() {
			throw new RangeError("held");
		},
	};
	function hold(index) {
		const job = new Job(index);
		local = (local + extra + (job.index & 1)) | 0;
		return job.settle();
	}
	let total = 0;
	for (let i = 0; i < n; i++) {
		extra = i === swapAt ? swapper : i === throwAt ? thrower : 0;
		try {
			total = (total + hold(i)) | 0;
		} catch (error) {
			total = (total + error.message.length) | 0;
		}
	}
	return [total, local];
}

// The method's result stays live into the `catch` and a `switch` over its type consumes
// it inside the `try`; a method swapped in midway returns a string instead.
function switchedSettledScenario(n, swapAt) {
	let local = 0;
	class Job {
		constructor(index) {
			this.index = index & 7;
			local = (local + 1) | 0;
		}
		settle() {
			local = (local + this.index) | 0;
			return this.index;
		}
	}
	function settleAll(m) {
		let total = 0;
		let result;
		let error = "none";
		for (let i = 0; i < m; i++) {
			if (i === swapAt)
				Object.defineProperty(Job.prototype, "settle", {
					value() {
						return "s" + this.index;
					},
				});
			try {
				result = new Job(i).settle();
				switch (typeof result) {
					case "number":
						total = (total + result) | 0;
						break;
					case "string":
						total = (total + result.length) | 0;
						break;
					default:
						total = (total + 3) | 0;
				}
			} catch (caught) {
				error = caught.name;
			}
		}
		return [total, result, error];
	}
	const [total, result, error] = settleAll(n);
	return [total, local, result, error];
}

// The store to a module binding that nothing reads is dead, and the binding's accesses
// inside the `try` body run under its handler.
function storedUnread(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		try {
			const settler = new Settler(i);
			unreadSink = settler;
			work = (work + (settler.index & 7)) | 0;
			total = (total + settler.value) | 0;
		} catch {
			total = -1;
		}
	}
	return total;
}

class Base {
	constructor(index) {
		this.weight = (index & 3) + 1;
	}
	total() {
		return this.weight + (this.extra ?? 0);
	}
}
class Derived extends Base {
	extra = 2;
	constructor(index) {
		super(index);
		this.value = this.weight * this.extra + (index & 1);
	}
}

function derivedFields(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new Derived(i).value) | 0;
	return total;
}

class OtherBase {
	constructor(index) {
		this.weight = -index;
		this.other = true;
	}
}
class Reparented extends Base {
	constructor(index) {
		super(index);
		this.value = this.weight + (this.other === true ? 100 : 0);
	}
}

function parentSwappedMidLoop(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) Object.setPrototypeOf(Reparented, OtherBase);
		const swapped = new Reparented(i);
		total = (total + swapped.value + (swapped instanceof Base ? 1 : 0)) | 0;
	}
	return total;
}

let parentArmAt = -1;
let parentTrapped = 0;
function armParentSetter(index) {
	if (index === parentArmAt)
		Object.defineProperty(TrapBase.prototype, "value", {
			get() {
				return -3;
			},
			set(value) {
				parentTrapped += value;
			},
			configurable: true,
		});
	return index & 3;
}
class TrapBase {
	constructor(index) {
		this.weight = index & 1;
	}
}
class TrapDerived extends TrapBase {
	constructor(index) {
		super(index);
		this.value = armParentSetter(index);
	}
}

function parentSetterInstalledMidLoop(n) {
	parentArmAt = n >> 1;
	let total = 0;
	for (let i = 0; i < n; i++) {
		const trapped = new TrapDerived(i);
		total = (total + trapped.value + trapped.weight) | 0;
	}
	return [total, parentTrapped];
}

let derivedArmAt = -1;
let derivedTrapped = 0;
function armDerivedSetter(index) {
	if (index === derivedArmAt)
		Object.defineProperty(ArmedDerived.prototype, "late", {
			get() {
				return -5;
			},
			set(value) {
				derivedTrapped += value;
			},
			configurable: true,
		});
	return index & 7;
}
class ArmedBase {
	constructor(index) {
		this.early = armDerivedSetter(index);
		this.late = index & 3;
	}
}
class ArmedDerived extends ArmedBase {
	extra = 1;
	constructor(index) {
		super(index);
		this.value = this.early + this.late + this.extra;
	}
}

function derivedSetterInstalledInParent(n) {
	derivedArmAt = n >> 1;
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new ArmedDerived(i).value) | 0;
	return [total, derivedTrapped];
}

class ReplacingBase {
	constructor(index) {
		if ((index & 7) === 0) return { replaced: index };
		this.weight = index;
	}
}
class OnReplaced extends ReplacingBase {
	constructor(index) {
		super(index);
		this.value = (this.weight ?? 0) + (this.replaced ?? 0);
	}
}
class ReturnsObject extends Base {
	constructor(index) {
		super(index);
		if ((index & 3) === 0) return { value: -index };
		this.value = this.weight;
	}
}
class ReturnsPrimitive extends Base {
	constructor(index) {
		super(index);
		this.value = index;
		if (index % 5 === 0) return 7;
	}
}
class Targets extends Base {
	constructor(index) {
		super(index);
		this.value = new.target === Targets ? this.weight : -1;
	}
}
class Branded extends Base {
	#secret = 3;
	constructor(index) {
		super(index);
		this.value = this.#secret + this.weight;
	}
	static has(object) {
		return #secret in object;
	}
}

function derivedReturns(n) {
	let replaced = 0;
	let returned = 0;
	let thrown = 0;
	let targets = 0;
	let branded = 0;
	for (let i = 0; i < n; i++) {
		const instance = new OnReplaced(i);
		replaced = (replaced + instance.value + (instance instanceof OnReplaced ? 1 : 0)) | 0;
		returned = (returned + new ReturnsObject(i).value) | 0;
		try {
			returned = (returned + new ReturnsPrimitive(i).value) | 0;
		} catch (error) {
			if (error instanceof TypeError) thrown++;
		}
		targets =
			(targets + new Targets(i).value + Reflect.construct(Targets, [i], Base).value) | 0;
		const brand = new Branded(i);
		branded = (branded + brand.value + (Branded.has(brand) ? 1 : 0) + brand.total()) | 0;
	}
	return [replaced, returned, thrown, targets, branded];
}

class DefaultedBase {
	constructor(index) {
		this.weight = (index & 3) + 1;
	}
}
class Defaulted extends DefaultedBase {
	extra = 3;
}

function defaultedFields(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const instance = new Defaulted(i);
		total = (total + instance.weight * instance.extra) | 0;
	}
	return total;
}

class DefaultSwapBase {
	constructor(index) {
		this.weight = (index & 3) + 1;
	}
}
class DefaultReparented extends DefaultSwapBase {
	tag = 5;
}

function defaultParentSwappedMidLoop(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) Object.setPrototypeOf(DefaultReparented, OtherBase);
		const swapped = new DefaultReparented(i);
		total =
			(total +
				swapped.weight +
				swapped.tag +
				(swapped.other === true ? 100 : 0) +
				(swapped instanceof DefaultSwapBase ? 1 : 0)) |
			0;
	}
	return total;
}

class CountingBase {
	constructor(index) {
		this.weight = index & 3;
		this.passed = arguments.length;
	}
}
class CountingDefault extends CountingBase {}

function defaultForwardsEveryArgument(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		const forwarded = new CountingDefault(i, i + 1, "extra");
		total = (total + forwarded.weight + forwarded.passed) | 0;
	}
	return total;
}

let prefixRuns = 0;
function recordPrefix(index) {
	prefixRuns++;
	if (index % 97 === 13) throw new RangeError("rejected " + index);
	return index & 7;
}
class PrefixBase {
	constructor(weight, mark) {
		this.weight = weight;
		this.mark = mark;
	}
}
class Prefixed extends PrefixBase {
	constructor(index) {
		const mark = recordPrefix(index);
		super((index & 3) + 1, mark + "x");
		this.value = this.weight + this.mark.length;
	}
}

class OtherPrefixBase {
	constructor(weight, mark) {
		this.weight = -weight;
		this.mark = mark + "!";
	}
}

function prefixedFields(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		try {
			total = (total + new Prefixed(i).value) | 0;
		} catch (error) {
			if (error instanceof RangeError) total = (total + 1000) | 0;
		}
	}
	return total;
}

function prefixedParentSwappedMidLoop(n) {
	prefixRuns = 0;
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1) Object.setPrototypeOf(Prefixed, OtherPrefixBase);
		try {
			const swapped = new Prefixed(i);
			total = (total + swapped.value + (swapped instanceof PrefixBase ? 1 : 0)) | 0;
		} catch (error) {
			if (error instanceof RangeError) total = (total + 1000) | 0;
		}
	}
	return [total, prefixRuns];
}

function prefixedParentNotConstructor(n) {
	prefixRuns = 0;
	Object.setPrototypeOf(Prefixed, {});
	let thrown = 0;
	for (let i = 0; i < n; i++) {
		try {
			new Prefixed(i);
		} catch (error) {
			thrown += error instanceof TypeError ? 1 : 1000;
		}
	}
	return [thrown, prefixRuns];
}

class InheritedMethodBase {
	constructor(index) {
		this.weight = (index & 3) + 1;
	}
	weighted() {
		return this.weight * 10 + this.value;
	}
}
class InheritedMethod extends InheritedMethodBase {
	constructor(index) {
		super(index);
		this.value = index & 7;
	}
}

function inheritedMethodConsumers(n) {
	let total = 0;
	for (let i = 0; i < n; i++) total = (total + new InheritedMethod(i).weighted()) | 0;
	return total;
}

function inheritedMethodReplacedMidLoop(n) {
	let total = 0;
	for (let i = 0; i < n; i++) {
		if (i === n >> 1)
			Object.defineProperty(InheritedMethodBase.prototype, "weighted", {
				value() {
					return -this.value;
				},
			});
		total = (total + new InheritedMethod(i).weighted()) | 0;
	}
	return total;
}

const allocationCases = {
	assigned: assignedFields,
	"nested-assigned": (n) => nestedAssignedScenario(n)[0],
	settled: settledMethods,
	"nested-settled": (n) => nestedSettledScenario(n)[0],
	initialized: initializedFields,
	"held-settled": (n) => heldSettledScenario(n, -1, -1)[0],
	"switched-settled": (n) => switchedSettledScenario(n, -1)[0],
	"stored-unread": storedUnread,
	derived: derivedFields,
	defaulted: defaultedFields,
	prefixed: prefixedFields,
	"inherited-method": inheritedMethodConsumers,
};
const allocationCase = allocationCases[process.env.CONSTRUCT_RECEIVER_CASE];
if (allocationCase !== undefined) {
	console.log(process.env.CONSTRUCT_RECEIVER_CASE, allocationCase(count), count);
} else {
	console.log("pairs", moduleLevelPairs(count), work);
	console.log("nested", nestedScenario(count).join());
	console.log("shadowed", shadowedField(count));
	console.log("chained", chainedFields(count));
	console.log("early", earlyRead(count));
	console.log("duplicate", duplicateField(count));
	console.log("escaping", escapingInstance(count).join(), work);
	console.log("throwing", throwingInitializer(count).join(), riskyCalls);
	console.log("assigned", assignedFields(count), work);
	console.log("setter", setterInstalledMidConstructor(count).join());
	console.log("read-only", readOnlyInstalledMidConstructor(count).join());
	console.log("escapes-before-store", receiverEscapesBeforeStore(count).join());
	console.log("nested-assigned", nestedAssignedScenario(count).join());
	console.log("settled", settledMethods(count), work);
	console.log("method-replaced", methodReplacedMidConstructor(count));
	console.log("method-replaced-late", methodReplacedAfterLastStore(count), work);
	console.log("nested-settled", nestedSettledScenario(count).slice(0, 2).join());
	console.log("method-grafted", methodGraftedFromAnotherCall(count).join());
	console.log("initialized", initializedFields(count));
	console.log("setter-after-field", fieldAssignedBeforeSetterInstalled(count).join());
	console.log("held-settled", heldSettledScenario(count, -1, -1).join());
	console.log("held-swapped", heldSettledScenario(count, count >> 1, count >> 2).join());
	console.log("switched-settled", switchedSettledScenario(count, -1).join());
	console.log("switched-swapped", switchedSettledScenario(count, count >> 1).join());
	console.log("stored-unread", storedUnread(count), work);
	console.log("derived", derivedFields(count));
	console.log("parent-swapped", parentSwappedMidLoop(count));
	console.log("parent-setter", parentSetterInstalledMidLoop(count).join());
	console.log("setter-in-parent", derivedSetterInstalledInParent(count).join());
	console.log("derived-returns", derivedReturns(count).join());
	console.log("defaulted", defaultedFields(count));
	console.log("default-parent-swapped", defaultParentSwappedMidLoop(count));
	console.log("default-forwards", defaultForwardsEveryArgument(count));
	console.log("prefixed", prefixedFields(count), prefixRuns);
	console.log("prefix-parent-swapped", prefixedParentSwappedMidLoop(count).join());
	console.log(
		"prefix-parent-not-constructor",
		prefixedParentNotConstructor(count).join(),
	);
	console.log("inherited-method", inheritedMethodConsumers(count));
	console.log("inherited-method-replaced", inheritedMethodReplacedMidLoop(count));
}

// The module calls this writer before the binding's declaration runs, so it throws.
function assignBeforeDeclaration(value) {
	lateBinding = value;
}
let lateError = "none";
try {
	assignBeforeDeclaration(1);
} catch (error) {
	lateError = error.name;
}
let lateBinding = 0;
if (allocationCase === undefined) console.log("late", lateError, lateBinding);
