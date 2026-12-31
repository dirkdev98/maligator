// A stack trace names each frame from where its call returns, so code that is equal,
// that ends in a call or that several functions share still has to show its own function.
function frames(error) {
	return error.stack
		.split("\n")
		.filter((line) => line.includes("return-address-frames"))
		.map((line) => {
			const [, name = "", position] = /^ {4}at (?:(.+) \()?.*?:(\d+:\d+)\)?$/.exec(line);
			// Node leaves a module's own frame unnamed.
			return `${name === "<anonymous>" ? "" : name} ${position}`;
		});
}

function report(label, action) {
	try {
		action();
		console.log(label, "nothing thrown");
	} catch (error) {
		console.log(label, JSON.stringify(frames(error)));
	}
}

function fail(value) {
	throw new RangeError(`failed ${value}`);
}

// The same code twice, once more behind it, and nothing after the call that throws.
function east(callback) {
	callback(1);
	return 0;
}
function west(callback) {
	callback(1);
	return 0;
}
function never(callback) {
	throw callback(2);
}
report("equal code", () => east(fail));
report("equal code again", () => west(fail));
report("a last call", () => never(fail));

// Numbers go into an entry of their own, which has a small callee copied into it.
function limit(value, most) {
	if (value > most) fail(value);
	return value;
}
function sum(from, to, most) {
	let total = 0;
	for (let value = from; value < to; value++) total += limit(value, most) * 0.5;
	return total;
}
function twice(from, to, most) {
	return sum(from, to, most) + sum(from, to, most - 1);
}
console.log(twice(0, 100, 1000));
report("numbers", () => twice(0, 100, 99));

// A known caller enters behind the look at how many arguments there are. Any other caller comes
// in before it, and one with too few or a vector through code behind the function.
function pick(first, second, third) {
	if (third !== undefined) return fail(first);
	return second === undefined ? fail("second") : first + second;
}
const known = (value) => pick(value, 1, 2) + 1;
const short = (value) => pick(value) + 1;
const unknown = [pick, known][Number(process.argv.length > 99)];
report("a direct entry", () => known(1));
report("a direct entry with too few", () => short(1));
report("an ordinary entry", () => unknown(1, 2, 3));
report("an adapter for too few", () => unknown(1));
report("an adapter for a vector", () => unknown(1, 2, 3, 4, 5));
report("an adapter from a built-in", () => Reflect.apply(unknown, undefined, [1, 2, 3]));

// Many reads and calls of one function that go through one body for all of them.
function reads(object, which) {
	if (which === 0) return object.a.x;
	if (which === 1) return object.b.x;
	if (which === 2) return object.c.x;
	if (which === 3) return object.d.x;
	return object.e.x;
}
for (let which = 0; which < 5; which++) report(`read ${which}`, () => reads({}, which));

class Base {
	constructor(value) {
		this.value = value < 0 ? fail(value) : value;
	}
}
class Derived extends Base {
	constructor(value) {
		super(value - 1);
		this.other = new Base(value - 2);
	}
}
report("a super call", () => new Derived(0));
report("a nested construction", () => new Derived(1));
report("a callback", () => [2, 1].map((value) => new Derived(value)));
