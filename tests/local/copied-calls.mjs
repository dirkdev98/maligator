// Small functions that call other small functions. Where such a call is, the function that it
// reaches can change at any moment, also between two calls of one turn.
const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return `${error?.constructor?.name}: ${error?.message}`;
	}
};
const report = (name, run) => console.log(name, JSON.stringify(attempt(run)));

class Reader {
	constructor(text) {
		this.text = text;
		this.at = 0;
	}
	more() {
		return this.at < this.text.length;
	}
	peek() {
		return this.text[this.at];
	}
	next() {
		const found = this.peek();
		this.at++;
		return found;
	}
	eat(expected) {
		if (this.peek() !== expected) return false;
		this.next();
		return true;
	}
	word() {
		let text = "";
		while (this.more() && !this.eat(" ")) text += this.next();
		return text;
	}
}
const words = (reader) => {
	const found = [];
	while (reader.more()) found.push(reader.word());
	return found;
};
report("methods that call methods", () => words(new Reader("one two  three")));

report("a method that an instance has itself", () => {
	const reader = new Reader("one two");
	const found = [];
	while (reader.more()) {
		found.push(reader.word());
		reader.peek = function () {
			return this.text[this.at]?.toUpperCase();
		};
	}
	return found;
});
report("a method that a class gets in the middle of a loop", () => {
	const { next } = Reader.prototype;
	const found = [];
	try {
		const reader = new Reader("abcdef");
		while (reader.more()) {
			found.push(reader.next());
			if (found.length === 3)
				Reader.prototype.next = function () {
					return next.call(this) + "!";
				};
		}
	} finally {
		Reader.prototype.next = next;
	}
	return [found, words(new Reader("a b"))];
});
report("a method that changes while its arguments are read", () => {
	const { eat } = Reader.prototype;
	const reader = new Reader("aaaa");
	const found = [];
	try {
		for (let turn = 0; turn < 4; turn++)
			found.push(
				reader.eat(turn === 2 ? ((Reader.prototype.eat = () => "replaced"), "a") : "a"),
			);
	} finally {
		Reader.prototype.eat = eat;
	}
	return [found, reader.at];
});
report("a prototype that is replaced", () => {
	const reader = new Reader("abcd");
	const found = [];
	for (let turn = 0; turn < 4; turn++) {
		found.push(reader.next());
		if (turn === 1)
			Object.setPrototypeOf(reader, {
				__proto__: Reader.prototype,
				peek() {
					return this.at;
				},
			});
	}
	return found;
});
report("a method that is deleted", () => {
	const { peek } = Reader.prototype;
	const reader = new Reader("abcd");
	const found = [];
	try {
		for (let turn = 0; turn < 4; turn++) {
			found.push(reader.next());
			if (turn === 1) delete Reader.prototype.peek;
		}
	} catch (error) {
		found.push(error.constructor.name, reader.at);
	} finally {
		Reader.prototype.peek = peek;
	}
	return found;
});

class Upper extends Reader {
	peek() {
		return super.peek()?.toUpperCase();
	}
}
report("classes that take turns", () => {
	const readers = [
		new Reader("ab cd"),
		new Upper("ab cd"),
		new Reader("x"),
		new Upper("y"),
	];
	return readers.flatMap((reader) => words(reader));
});
report("a frozen object", () => {
	const reader = Object.freeze(new Reader("ab"));
	return [reader.peek(), attempt(() => reader.next()), reader.at];
});
report("a proxy", () => {
	const seen = [];
	const reader = new Proxy(new Reader("a b"), {
		get(target, name, receiver) {
			seen.push(String(name));
			return Reflect.get(target, name, receiver);
		},
	});
	return [words(reader), seen.join(" ")];
});
report("getters that throw", () => {
	const reader = new Reader("abc");
	let reads = 0;
	Object.defineProperty(reader, "text", {
		get() {
			if (++reads === 4) throw new RangeError("read");
			return "abc";
		},
	});
	const found = [];
	try {
		while (reader.more()) found.push(reader.next());
	} catch (error) {
		found.push(error.message, reader.at);
	}
	return found;
});
report("a receiver that is no object", () => [
	attempt(() => Reader.prototype.next.call(undefined) ?? "none"),
	attempt(() => Reader.prototype.peek.call(7) ?? "none"),
]);

const isEven = (value) => value === 0 || isOdd(value - 1);
const isOdd = (value) => value !== 0 && isEven(value - 1);
report("functions that call each other", () => [isEven(10), isOdd(7), isEven(7)]);

class Point {
	constructor(x, y) {
		this.x = x;
		this.y = y;
	}
}
class Range {
	constructor(from, to) {
		this.from = pointAt(from);
		this.to = pointAt(to);
	}
}
function pointAt(value) {
	return new Point(value, twice(value));
}
function twice(value) {
	return value + value;
}
const rangeOf = (from) => new Range(from, twice(from));
report("constructors in small functions", () => {
	const ranges = [];
	for (let at = 0; at < 3; at++) ranges.push(rangeOf(at), rangeOf("a"));
	return [ranges, ranges[0] instanceof Range, ranges[1].from instanceof Point];
});

let calls = 0;
const counted = (value) => {
	calls++;
	return value;
};
const both = (one, other) => counted(one) && counted(other);
const either = (one, other) => both(one, other) || both(other, one);
report("each call runs once", () => {
	const found = [];
	for (const [one, other] of [
		[1, 2],
		[0, 1],
		[1, 0],
	])
		found.push(either(one, other), calls);
	return found;
});

function inner(value) {
	return value.missing.field;
}
function middle(value) {
	return inner(value);
}
function outer(value) {
	return middle(value);
}
report("the functions and lines of a trace", () => {
	try {
		return outer({});
	} catch (error) {
		return error.stack
			.split("\n")
			.slice(1, 4)
			.map((line) => /at (\w+).*?(\d+):\d+\)?$/.exec(line)?.slice(1).join(":"));
	}
});

function* reading(reader) {
	while (reader.more()) yield reader.next();
}
report("in a generator", () => [...reading(new Reader("abc"))]);
const waiting = async (reader) => {
	const found = [];
	while (reader.more()) found.push(await reader.next());
	return found;
};
console.log("in an async function", JSON.stringify(await waiting(new Reader("abc"))));
