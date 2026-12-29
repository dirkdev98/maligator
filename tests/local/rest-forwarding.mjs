function check(condition, message) {
	if (!condition) throw new Error(message);
}
function sum(a = 0, b = 0, c = 0, d = 0) {
	return a + b + c + d;
}
function forward(...args) {
	return sum(...args);
}
function invoke(fn, ...args) {
	return fn(...args);
}
function nested(...args) {
	return forward(...args);
}
function applyForward(...args) {
	return sum.apply(this, args);
}
function dynamicApply(fn, receiver, ...args) {
	return fn.apply(receiver, args);
}
function repeated(...args) {
	let total = 0;
	for (let i = 0; i < 2; i++) total += sum(...args);
	return total;
}
function prefix(first, ...rest) {
	return sum(first, ...rest);
}
check(
	forward() === 0 && forward(3) === 3 && forward(1, 2, 3, 4) === 10,
	"argument counts",
);
const large = Array.from({ length: 128 }, (_, i) => i);
check(forward(...large) === 6, "large arguments");
check(nested(1, 2, 3, 4) === 10, "nested");
check(prefix(1, 2, 3, 4) === 10, "prefix");
check(applyForward(1, 2) === 3, "apply");
const receiver = { base: 20 };
function method(a, b) {
	return this.base + a + b;
}
check(dynamicApply(method, receiver, 1, 2) === 23, "apply this");
check(invoke(sum.bind(null, 10), 1, 2) === 13, "bound");
const proxy = new Proxy(sum, {
	apply(fn, receiver, args) {
		return Reflect.apply(fn, receiver, args) + 1;
	},
});
check(invoke(proxy, 1, 2) === 4, "proxy");
try {
	invoke(null, 1);
	throw new Error("missed noncallable");
} catch (e) {
	check(e instanceof TypeError, "noncallable");
}
function recurse(n, ...args) {
	return n === 0 ? invoke(sum, ...args) : recurse(n - 1, ...args);
}
check(recurse(8, 1, 2, 3) === 6, "recursion");
function mutate(...args) {
	args[0] = 40;
	return sum(...args);
}
check(mutate(1, 2) === 42, "mutation");
let escaped;
function escape(...args) {
	escaped = args;
	return sum(...args);
}
check(escape(2, 3) === 5 && Array.isArray(escaped) && escaped[0] === 2, "escape");
function identity(...args) {
	return args;
}
check(identity(1) !== identity(1), "array identity");
function captured(...args) {
	return () => sum(...args);
}
check(captured(1, 2)() === 3, "captured");
function churn() {
	for (let i = 0; i < 50; i++) {
		const x = { i, values: [i, i + 1] };
		if (x.values[0] !== i) throw new Error("churn");
	}
}
function reuse(first, ...rest) {
	first = { changed: true };
	churn();
	return invoke(...rest);
}
const object = { value: 19 };
function take(x) {
	churn();
	return x;
}
check(reuse("unused", take, object) === object, "snapshot and GC");
check(reuse(null, take, { value: 71 }).value === 71, "fresh argument GC");
function parameterReassign(fn, ...args) {
	fn = take;
	churn();
	return fn(...args);
}
check(parameterReassign(sum, object) === object, "parameter reassignment");
let trace = "";
const holder = {
	get fn() {
		trace += "get;";
		return method;
	},
};
function lookup(...args) {
	return holder.fn(...args);
}
holder.base = 30;
check(lookup(1, 2) === 33 && trace === "get;", "lookup and this");
const throwing = {
	get fn() {
		throw object;
	},
};
function throwLookup(...args) {
	return throwing.fn(...args);
}
try {
	throwLookup(1);
	throw new Error("missed getter throw");
} catch (e) {
	check(e === object, "getter throw");
}
function override(a, b) {
	return a + b;
}
override.apply = function (receiver, args) {
	check(this === override && Array.isArray(args), "override array");
	return receiver.base + args[0];
};
check(dynamicApply(override, receiver, 4) === 24, "overridden apply");
let applyReads = 0;
Object.defineProperty(override, "apply", {
	configurable: true,
	get() {
		applyReads++;
		return Function.prototype.apply;
	},
});
check(dynamicApply(override, null, 3, 4) === 7 && applyReads === 1, "apply accessor");
Object.defineProperty(override, "apply", {
	configurable: true,
	get() {
		throw object;
	},
});
try {
	dynamicApply(override, null, 3);
	throw new Error("missed apply throw");
} catch (e) {
	check(e === object, "apply getter throw");
}
function sideReceiver() {
	trace += "receiver;";
	return receiver;
}
function ordered(...args) {
	return override.apply(sideReceiver(), args);
}
Object.defineProperty(override, "apply", {
	configurable: true,
	get() {
		trace += "apply;";
		return Function.prototype.apply;
	},
});
trace = "";
check(ordered(3, 4) === 7 && trace === "apply;receiver;", "apply evaluation order");
const iterator = Array.prototype[Symbol.iterator];
const iteratorPrototype = Object.getPrototypeOf([][Symbol.iterator]());
const nextDescriptor = Object.getOwnPropertyDescriptor(iteratorPrototype, "next");
let steps = 0;
try {
	iteratorPrototype.next = function () {
		return steps++ === 0 ? { value: 77, done: false } : { done: true };
	};
	check(forward(1, 2) === 77 && steps === 2, "replaced iterator next");
	steps = 0;
	check(sum(...[1, 2]) === 77 && steps === 2, "ordinary spread next");
	steps = 0;
	check(Array.from([1, 2])[0] === 77 && steps === 2, "Array.from next");
	Object.defineProperty(iteratorPrototype, "next", {
		configurable: true,
		get() {
			steps++;
			return nextDescriptor.value;
		},
	});
	steps = 0;
	check(forward(2, 3) === 5 && steps === 1, "next accessor");
	Object.defineProperty(iteratorPrototype, "next", nextDescriptor);
	Array.prototype[Symbol.iterator] = function () {
		let once = false;
		return {
			next() {
				if (once) return { done: true };
				once = true;
				return { value: 91, done: false };
			},
		};
	};
	check(forward(2, 3) === 91, "replaced iterator");
	let previous;
	Array.prototype[Symbol.iterator] = function () {
		check(previous === undefined || previous === this, "repeated array identity");
		previous = this;
		let once = false;
		return {
			next() {
				if (once) return { done: true };
				once = true;
				return { value: 9, done: false };
			},
		};
	};
	check(repeated(2, 3) === 18, "loop fallback");
	let reads = 0;
	Object.defineProperty(Array.prototype, Symbol.iterator, {
		configurable: true,
		get() {
			reads++;
			return iterator;
		},
	});
	check(forward(2, 3) === 5 && reads === 1, "iterator accessor");
	Object.defineProperty(Array.prototype, Symbol.iterator, {
		configurable: true,
		get() {
			throw object;
		},
	});
	try {
		forward(1);
		throw new Error("missed iterator throw");
	} catch (e) {
		check(e === object, "iterator throw");
	}
} finally {
	Object.defineProperty(iteratorPrototype, "next", nextDescriptor);
	Object.defineProperty(Array.prototype, Symbol.iterator, {
		value: iterator,
		writable: true,
		configurable: true,
	});
}
function repeatedPrefix(fn, first, ...rest) {
	let total = 0;
	for (let i = 0; i < 3; i++) total += fn(first, ...rest);
	return total;
}
let firstArray;
let iteratorCalls = 0;
try {
	Array.prototype[Symbol.iterator] = function () {
		check(firstArray === undefined || firstArray === this, "one rest Array across calls");
		firstArray = this;
		this[0] += 10;
		iteratorCalls++;
		if (iteratorCalls === 2) Array.prototype[Symbol.iterator] = iterator;
		return iterator.call(this);
	};
	check(repeatedPrefix(sum, 1, 2, 3) === 68, "mutation survives restored iterator guard");
	check(firstArray[0] === 22 && iteratorCalls === 2, "iterator identity and mutation");
} finally {
	Array.prototype[Symbol.iterator] = iterator;
}
let applyArray;
function repeatedApply(fn, ...args) {
	let total = 0;
	for (let i = 0; i < 3; i++) total += fn.apply(null, args);
	return total;
}
function applyTarget(a) {
	return a;
}
applyTarget.apply = function (receiver, values) {
	check(
		applyArray === undefined || applyArray === values,
		"one apply Array across calls",
	);
	applyArray = values;
	values[0] += 10;
	applyTarget.apply = Function.prototype.apply;
	return Function.prototype.apply.call(this, receiver, values);
};
check(
	repeatedApply(applyTarget, 2) === 36 && applyArray[0] === 12,
	"apply fallback mutation survives guard recovery",
);
function caughtRepeat(fn, ...args) {
	let total = 0;
	for (let i = 0; i < 2; i++) {
		try {
			total += fn(...args);
		} catch (error) {
			check(error === object, "iterator error identity");
		}
	}
	return total;
}
let throwArray;
try {
	let once = true;
	Array.prototype[Symbol.iterator] = function () {
		check(
			throwArray === undefined || throwArray === this,
			"state survives exceptional edge",
		);
		throwArray = this;
		this[0]++;
		if (once) {
			once = false;
			throw object;
		}
		return iterator.call(this);
	};
	check(
		caughtRepeat(sum, 2) === 4 && throwArray[0] === 4,
		"caught iterator throw reuses materialization",
	);
} finally {
	Array.prototype[Symbol.iterator] = iterator;
}
check(repeatedPrefix(take, object) !== undefined, "empty rest prefix and GC");
function* generator(...args) {
	yield 1;
	return sum(...args);
}
const g = generator(2, 3);
check(g.next().value === 1 && g.next().value === 5, "generator suspension");
function argumentsForward() {
	return sum.apply(null, arguments);
}
check(argumentsForward(2, 3) === 5, "arguments object");
async function asyncForward(...args) {
	await 0;
	return sum(...args);
}
check((await asyncForward(2, 3)) === 5, "async suspension");
async function inlineAsync() {
	await 0;
	return ((...values) => sum(...values))(2, 3);
}
function* inlineGenerator() {
	yield 1;
	return ((...values) => sum.apply(null, values))(2, 3);
}
async function* inlineAsyncGenerator() {
	await 0;
	yield 1;
	return ((...values) => sum(...values))(2, 3);
}
check((await inlineAsync()) === 5, "rest helper in async caller");
const inlineG = inlineGenerator();
check(
	inlineG.next().value === 1 && inlineG.next().value === 5,
	"rest helper in generator caller",
);
const inlineAG = inlineAsyncGenerator();
check(
	(await inlineAG.next()).value === 1 && (await inlineAG.next()).value === 5,
	"rest helper in async generator caller",
);
let constructorOrder = "";
class OrderedForward {
	field = ((constructorOrder += "field;"), 17);
	constructor(first = ((constructorOrder += "default;"), 8), ...values) {
		constructorOrder += "body;";
		this.value = sum(first, ...values);
	}
}
check(
	new OrderedForward(undefined, 2, 3).value === 13 &&
		constructorOrder === "field;default;body;",
	"base fields, defaults and forwarding order",
);
class ConstructorForward {
	constructor(fn, first, ...values) {
		fn = take;
		first = null;
		this.value = fn(...values);
		this.target = new.target;
	}
}
const constructed = new ConstructorForward(sum, 0, object);
check(
	constructed.value === object && constructed.target === ConstructorForward,
	"base incoming span survives reassignment and collection",
);
function Alternate() {}
const alternate = Reflect.construct(ConstructorForward, [sum, 0, object], Alternate);
check(
	alternate.value === object &&
		alternate.target === Alternate &&
		Object.getPrototypeOf(alternate) === Alternate.prototype,
	"forwarding preserves alternate new.target",
);
class DerivedForward extends ConstructorForward {}
const derived = new DerivedForward(sum, 0, object);
check(
	derived.value === object &&
		derived.target === DerivedForward &&
		derived instanceof DerivedForward,
	"derived construction through forwarding base",
);
class ReturningForward {
	constructor(fn, ...values) {
		return fn(...values);
	}
}
check(new ReturningForward(take, object) === object, "constructor object return");
check(
	new ReturningForward(sum, 2, 3) instanceof ReturningForward,
	"constructor primitive return retains the instance",
);
class UnmappedForward {
	constructor(first) {
		first = 99;
		this.value = sum.apply(null, arguments);
	}
}
check(new UnmappedForward(2, 3).value === 5, "strict constructor arguments snapshot");
let constructorList;
function overriddenConstructorTarget() {}
overriddenConstructorTarget.apply = function (receiver, values) {
	check(this === overriddenConstructorTarget, "constructor apply callee");
	check(
		constructorList === undefined || constructorList === values,
		"constructor repeated rest identity",
	);
	constructorList = values;
	return ++values[0];
};
class RepeatedForward {
	constructor(fn, ...values) {
		this.first = fn.apply(this, values);
		this.second = fn.apply(this, values);
	}
}
const repeatedConstructor = new RepeatedForward(overriddenConstructorTarget, 4);
check(
	repeatedConstructor.first === 5 &&
		repeatedConstructor.second === 6 &&
		Array.isArray(constructorList),
	"constructor materialized rest remains live",
);
let constructorArguments;
function overriddenArgumentsTarget() {}
overriddenArgumentsTarget.apply = function (receiver, values) {
	check(
		constructorArguments === undefined || constructorArguments === values,
		"constructor repeated arguments identity",
	);
	constructorArguments = values;
	let poisoned = false;
	try {
		values.callee;
	} catch (error) {
		poisoned = error instanceof TypeError;
	}
	check(poisoned, "strict constructor arguments callee poison");
	return ++values[1];
};
class ArgumentsFallback {
	constructor(fn, value) {
		this.first = fn.apply(this, arguments);
		this.second = fn.apply(this, arguments);
		this.parameter = value;
	}
}
const argumentsConstructor = new ArgumentsFallback(overriddenArgumentsTarget, 7);
check(
	argumentsConstructor.first === 8 &&
		argumentsConstructor.second === 9 &&
		argumentsConstructor.parameter === 7,
	"unmapped constructor arguments fallback",
);
const constructorIterator = Array.prototype[Symbol.iterator];
class FieldIteratorForward {
	field = (Array.prototype[Symbol.iterator] = function* () {
		yield 41;
	});
	constructor(...values) {
		this.value = sum(...values);
	}
}
try {
	check(
		new FieldIteratorForward(2, 3).value === 41,
		"field mutation precedes forwarding protocol guard",
	);
} finally {
	Array.prototype[Symbol.iterator] = constructorIterator;
}
function sumFixed(...values) {
	return values[0] + values[1];
}
function sumAfter(first, ...values) {
	return first + values[0] + values.length;
}
function lengthAfter(first, second, ...values) {
	return values.length;
}
function sixthAfter(first, ...values) {
	return values[5];
}
function truncate(...values) {
	values.length = 0;
	return values[0];
}
function select(index, ...values) {
	return values[index];
}
function checkRestCopies() {
	check(sumFixed(5, 6) === 11, "fixed rest indices");
	check(truncate(4) === undefined, "an array length write changes later reads");
	check(select(1, 4, 8) === 8, "computed rest index");
}
checkRestCopies();
function readSumAfter() {
	return sumAfter(10, 4, 9);
}
check(readSumAfter() === 16, "fixed rest index and length after a named parameter");
function readLengths() {
	return [lengthAfter(1), lengthAfter(1, 2, 3)];
}
const [emptyLength, nonemptyLength] = readLengths();
check(
	emptyLength === 0 && nonemptyLength === 1,
	"rest length with fewer and more arguments than named parameters",
);
function readSixths() {
	return [sixthAfter(0, 1, 2, 3, 4, 5), sixthAfter(0, 1, 2, 3, 4, 5, 6)];
}
try {
	Array.prototype[5] = 37;
	const [missing, own] = readSixths();
	check(missing === 37, "missing rest index reads its prototype");
	check(own === 6, "own rest index shadows its prototype");
} finally {
	delete Array.prototype[5];
}
console.log("rest-forwarding PASS");
