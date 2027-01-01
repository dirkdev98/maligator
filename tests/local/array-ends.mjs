// `push` and `pop` on whatever comes to a place that mostly has plain Arrays, also when the
// argument changes the Array after the method was read.
const show = (run) => {
	try {
		return JSON.stringify(run(), (_, value) =>
			value === undefined ? "undefined" : typeof value === "bigint" ? `${value}n` : value,
		);
	} catch (error) {
		return `${error.name}: ${error instanceof TypeError}`;
	}
};

const add = (list, value) => {
	const before = list.length;
	return [before, list.push(value), list.length, list];
};
const addQuietly = (list, value) => {
	list.push(value);
	return list;
};
const addText = (list) => {
	list.push("text");
	return list;
};
const addNumber = (list, value) => {
	list.push(value * 2 + 1);
	return list;
};
const addSeveral = (list, value) => [list.push(value, value, 3), list.push(), list];
const take = (list) => [list.pop(), list.length, list];
const takeQuietly = (list) => {
	list.pop();
	return list;
};
const takeSum = (list) => {
	let sum = 0;
	while (list.length > 0) sum += list.pop();
	return sum;
};
const addWhile = (list, change) => [list.push(change(list)), list];
const addTwice = (list, some) => {
	const { push } = list;
	return [push.call(list, some), list.push(some), list];
};
const either = (list, some) => (some ? list.push(some) : list.push("none", "none"));

class Sub extends Array {}
class Loud extends Array {
	push(...values) {
		return `loud ${super.push(...values)}`;
	}
	pop() {
		return `loud ${super.pop()}`;
	}
}
class Stack {
	items = [];
	push(value) {
		this.items.push(value);
		return this;
	}
	pop() {
		return this.items.pop();
	}
	get length() {
		return this.items.length;
	}
}
const kinds = {
	empty: () => [],
	numbers: () => [1, 2, 3],
	doubles: () => [0.5, 1.5],
	objects: () => [{ a: 1 }, null],
	holes: () => [1, , 3, ,],
	long: () => new Array(5),
	sparse: () => {
		const list = [1];
		list[5000] = 2;
		return list.slice(4990);
	},
	shifted: () => {
		const list = [1, 2, 3, 4];
		list.shift();
		return list;
	},
	frozen: () => Object.freeze([1, 2]),
	sealed: () => Object.seal([1, 2]),
	closed: () => Object.preventExtensions([1, 2]),
	fixedLength: () => Object.defineProperty([1, 2], "length", { writable: false }),
	keptLast: () => Object.defineProperty([1, 2], 1, { configurable: false }),
	getterLast: () =>
		Object.defineProperty([1, 2], 1, { get: () => "got", configurable: true }),
	named: () => Object.assign([1, 2], { name: "named" }),
	ownMethods: () => Object.assign([1, 2], { push: () => "own", pop: () => "own" }),
	noMethods: () => Object.assign([1, 2], { push: 0, pop: undefined }),
	sub: () => Sub.from([1, 2]),
	loud: () => Loud.from([1, 2]),
	noPrototype: () => Object.setPrototypeOf([1, 2], null),
	otherPrototype: () =>
		Object.setPrototypeOf([1], { push: () => "other", pop: () => "other" }),
	prototype: () => {
		const list = [1, 2];
		Object.create(list);
		return list;
	},
	proxy: () => new Proxy([1, 2], {}),
	stack: () => new Stack().push(1),
	object: () => ({ length: 2, push: Array.prototype.push, pop: Array.prototype.pop }),
	fullObject: () => ({
		length: 2 ** 53 - 1,
		push: Array.prototype.push,
		pop: Array.prototype.pop,
	}),
	bytes: () => new Uint8Array(3),
	text: () => "text",
	number: () => 5,
	nothing: () => undefined,
	null: () => null,
};
const values = [7, 0.25, "text", null, undefined, 5n, [1]];
for (let round = 0; round < 3; round++)
	for (const [name, make] of Object.entries(kinds)) {
		for (const value of values)
			console.log(
				name,
				show(() => add(make(), value)),
				show(() => either(make(), value)),
			);
		for (const use of [
			addQuietly,
			addText,
			addNumber,
			addSeveral,
			addTwice,
			take,
			takeQuietly,
		])
			console.log(
				name,
				use.name,
				show(() => use(make(), 6)),
			);
	}

const changes = {
	nothing: () => 1,
	freeze: (list) => Object.freeze(list),
	close: (list) => (Object.preventExtensions(list), "closed"),
	fixLength: (list) => (Object.defineProperty(list, "length", { writable: false }), 1),
	otherPrototype: (list) => (Object.setPrototypeOf(list, { push: () => "late" }), 1),
	ownMethod: (list) => ((list.push = () => "late"), 1),
	setter: (list) => {
		const prototype = Object.create(Array.prototype);
		Object.defineProperty(prototype, 2, { set: () => console.log("set by prototype") });
		Object.setPrototypeOf(list, prototype);
		return 1;
	},
	more: (list) => list.push(8, 9),
	clear: (list) => (list.length = 0),
	longer: (list) => (list.length = 9),
	fails: () => {
		throw new RangeError("argument");
	},
};
for (const [name, change] of Object.entries(changes))
	for (let turn = 0; turn < 2; turn++)
		console.log(
			name,
			show(() => addWhile([1, 2], change)),
		);

// A literal whose first use is with something else than a plain Array is made right between
// the method that the read found and the call.
const firstTexts = {
	loud: (list) => [list.push("to loud"), list],
	object: (list) => [list.push("to an object"), list],
	stack: (list) => [list.push("to a stack").length, list],
	ownMethods: (list) => [list.push("to its own method"), list],
	bytes: (list) => [list.push("to bytes"), list],
};
for (const [name, use] of Object.entries(firstTexts))
	console.log(
		name,
		show(() => use(kinds[name]())),
	);

const grown = [];
for (let i = 0; i < 5000; i++) grown.push(i % 3 === 0 ? { i } : i);
let objects = 0;
for (const entry of grown) if (typeof entry === "object") objects += entry.i;
console.log(grown.length, objects, takeSum([1, 2, 3.5]), takeSum(["a", 1]));
const references = [1, 2, 3];
for (let i = 0; i < 100; i++) {
	references.push(i);
	references.push([i]);
	if (i % 2) references.pop();
}
console.log(references.length, JSON.stringify(references.slice(-3)));

const later = async (list, value) => {
	list.push(await value);
	list.push(await value, 2);
	return [list.pop(), list.push(await Promise.resolve(3)), list];
};
function* given(list) {
	const count = list.push(yield 1);
	return [count, list.push(yield list.pop()), list];
}
for (const name of ["empty", "numbers", "sub", "ownMethods", "frozen", "object"]) {
	const list = kinds[name]();
	console.log(
		name,
		await later(list, name).then(
			(all) => show(() => all),
			(error) => error.name,
		),
	);
	const steps = given(kinds[name]());
	console.log(
		name,
		show(() => [steps.next(), steps.next("a"), steps.next("b")]),
	);
}
