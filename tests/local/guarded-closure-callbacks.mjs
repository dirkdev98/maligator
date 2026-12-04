// Array callbacks held in `let` bindings that other values can replace: a bound
// wrapper, the same closure template from another activation, another function or a
// non-callable value. Every method must keep its exact callback semantics.
function makeCounter(tag) {
	let calls = 0;
	let total = 0;
	let fail = -1;
	let mutate = false;
	let values = [1, 3, 2, 4, 5];
	let callback = function (item, index, array) {
		calls++;
		if (mutate && index === 0) array[1] = array[1] === 8 ? 3 : 8;
		if (index === fail) throw new RangeError(`${tag}:${index}`);
		total += Number(item ?? 0) * (this?.scale ?? 1) + index;
		return item > 2;
	};
	let reducer = function (sum, item, index) {
		calls++;
		return sum + item * (index + 1);
	};
	// One small reader per method, as a caller's inline budget covers a few expansions.
	const readers = [
		() => values.find(callback),
		() => values.findIndex(callback),
		() => values.findLast(callback),
		() => values.findLastIndex(callback),
		() => values.some(callback),
		() => values.every(callback),
		() => values.filter(callback).join(),
		() => values.map(callback).join(),
		() => values.flatMap(callback).join(),
		() => values.forEach(callback),
		() => values.some(callback, { scale: 3 }),
		() => values.reduce(reducer, 0),
		() => values.reduceRight(reducer, 1),
		() => values.reduce(reducer),
	];
	function run() {
		let text = "";
		for (const read of readers) text += `${read()}|`;
		return text;
	}
	return {
		run,
		state: () => `${tag} calls=${calls} total=${total}`,
		own: () => callback,
		ownReducer: () => reducer,
		use(next) {
			callback = next;
		},
		useReducer(next) {
			reducer = next;
		},
		fail(index) {
			fail = index;
		},
		mutate(on) {
			mutate = on;
		},
		values(next) {
			values = next;
		},
	};
}

function attempt(counter) {
	try {
		return counter.run();
	} catch (error) {
		// Engine messages differ; the callback's own errors carry their message.
		return error instanceof RangeError ? `${error.name}(${error.message})` : error.name;
	}
}

const a = makeCounter("a");
const b = makeCounter("b");
let last;
for (let round = 0; round < 300; round++) last = a.run();
console.log("warm", last, a.state());

a.use(a.own().bind({ scale: 2 }));
for (let round = 0; round < 50; round++) last = a.run();
console.log("bound", last, a.state());

a.use(b.own());
a.useReducer(b.ownReducer());
console.log("other activation", a.run(), a.state(), b.state());

const original = makeCounter("c");
const fresh = makeCounter("c2");
const own = original.own();
original.use(fresh.own());
console.log("swapped", attempt(original), original.state(), fresh.state());
original.use(own);
for (let round = 0; round < 50; round++) last = original.run();
console.log("restored", last, original.state(), fresh.state());

a.use((item) => item === 4);
console.log("other function", a.run(), a.state());

a.use(42);
console.log("non-callable", attempt(a), a.state());

b.fail(2);
console.log("throws", attempt(b), b.state());
b.fail(-1);

b.mutate(true);
for (let round = 0; round < 3; round++) console.log("mutates", b.run(), b.state());
b.mutate(false);

b.values([1, , 3, undefined, 4]);
console.log("holes", attempt(b), b.state());
b.values([]);
console.log("empty", attempt(b), b.state());
