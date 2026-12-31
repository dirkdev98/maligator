const events = [];

const source = {
	*inner(number, object) {
		const scaled = number * 1.5;
		try {
			const sent = yield object;
			return [scaled, sent];
		} finally {
			events.push(object.id, scaled);
		}
	},
	*middle(object) {
		return yield* this.inner(1.25, object);
	},
	*one(value) {
		yield value;
	},
	*empty() {
		return 41;
	},
};

function* outer(object) {
	return yield* source.middle(object);
}

const iterator = outer({ id: "kept" });
events.push(iterator.next().value.id, iterator.next("sent").value);

const earlyExit = outer({ id: "closed" });
events.push(earlyExit.next().value.id, earlyExit.return("return").value);

for (const value of source.one("loop")) events.push(value);
const [item] = source.one("pattern");
events.push(item, ...source.one("spread"), ...Array.from(source.one("from")));

function combine(prefix, value) {
	return prefix + value;
}
class Box {
	constructor(prefix, value) {
		this.value = combine(prefix, value);
	}
}
class Derived extends Box {
	constructor() {
		super("super:", ...source.one("yield"));
	}
}
events.push(
	combine("call:", ...source.one("yield")),
	new Box("new:", ...source.one("yield")).value,
	new Derived().value,
	[...source.one("literal")],
);

const [, onlySecond] = source.one("elided");
events.push(onlySecond, [...source.empty()].length);

function chooseProtocol() {
	Object.defineProperty(replaced.prototype, Symbol.iterator, {
		configurable: true,
		value() {
			events.push(this instanceof replaced);
			return { next: () => ({ done: true, value: "after arguments" }) };
		},
	});
}

function* replaced(value = chooseProtocol()) {
	throw new Error("this body is not reached");
}

function* relay() {
	return yield* replaced();
}

events.push(relay().next().value);

if (process.env.PATCH_PRIMORDIALS === "1") {
	const original = Array.from;
	Array.from = function (iterable) {
		events.push(
			"patched Array.from",
			Object.getPrototypeOf(iterable) === source.one.prototype,
		);
		return original.call(this, iterable);
	};
	events.push(Array.from(source.one("native fallback")));
}

const missing = process.env.GENERATOR_USE_CALLABLE === "1" ? source.one : undefined;
function* missingDelegate() {
	yield* missing();
}
try {
	missingDelegate().next();
} catch (error) {
	// Node uses the delegation expression for this error. Maligator reports the call.
	events.push(
		error instanceof TypeError &&
			(error.message === "missing is not a function" ||
				error.message === "yield* (intermediate value) is not iterable"),
	);
}

function* bare() {
	yield "unreachable";
}
bare.prototype = Object.create(null);
try {
	const [value] = bare();
	events.push(value);
} catch (error) {
	events.push(error instanceof TypeError, error.message);
}

console.log(JSON.stringify(events));
