// Exceptions through every kind of call, with the handler in the caller, further out or in a loop.
const lines = [];
const say = (...parts) => lines.push(parts.map(String).join(" "));
const kinds = ["type", "range", "value", "undefined", "fine"];

function fails(kind) {
	if (kind === "type") return null.missing;
	if (kind === "range") throw new RangeError("out of range");
	if (kind === "value") throw kind;
	if (kind === "undefined") throw undefined;
	return kind;
}
function deep(kind, depth) {
	if (depth > 0) {
		const below = deep(kind, depth - 1);
		return below + depth;
	}
	return fails(kind);
}
const show = (error) =>
	error instanceof Error ? `${error.name}: ${error.message}` : `raw ${error}`;
/** The value itself, which the compiler can't see. */
const hidden = (value) => [value, kinds].at(0);

class Thrower {
	#kind;
	constructor(kind, early) {
		this.#kind = kind;
		if (early) deep(kind, 1);
	}
	get value() {
		return deep(this.#kind, 1);
	}
	set value(kind) {
		this.last = deep(kind, 1);
	}
	method(depth) {
		return deep(this.#kind, depth);
	}
	*items() {
		yield 1;
		yield deep(this.#kind, 2);
	}
	async later() {
		await null;
		return deep(this.#kind, 2);
	}
	async *stream() {
		yield 1;
		await null;
		yield deep(this.#kind, 1);
	}
}
class Derived extends Thrower {
	constructor(kind) {
		super(kind, true);
	}
}
const five = (kind, b, c, d, e) => deep(kind, 1) + b + c + d + e;
const compiled = new Function("deep", "kind", "return deep(kind, 1)");
const throws = new Function(
	"kind",
	"if (kind !== 'fine') throw new TypeError(kind); return kind",
);
const ways = {
	direct: (kind) => deep(kind, 2),
	unknown: (kind) => hidden(deep)(kind, 1),
	"in a vector": (kind) => hidden(five)(kind, 1, 2, 3, 4),
	method: (kind) => new Thrower(kind).method(2),
	constructor: (kind) => typeof new Thrower(kind, true),
	"derived constructor": (kind) => typeof new Derived(kind),
	getter: (kind) => new Thrower(kind).value,
	setter: (kind) => (new Thrower("fine").value = kind),
	bound: (kind) => hidden(deep.bind(null, kind))(2),
	"bound with a vector": (kind) => hidden(five.bind(null, kind, 1))(2, 3, 4),
	call: (kind) => deep.call(null, kind, 1),
	apply: (kind) => Reflect.apply(deep, null, [kind, 1]),
	spread: (kind) => deep(...[kind, 1]),
	proxy: (kind) => new Proxy(deep, {})(kind, 1),
	callback: (kind) => [1, 2].map((depth) => deep(kind, depth)).join(),
	conversion: (kind) => `${{ toString: () => deep(kind, 0) }}`,
	generator: (kind) => [...new Thrower(kind).items()].join(),
	"built-in": (kind) => (kind === "type" ? hidden(BigInt)(1.5) : hidden(String)(kind)),
	"code made here": (kind) => compiled(deep, kind),
	"a throw in code made here": (kind) => throws(kind),
	"not a function": (kind) => (kind === "type" ? hidden(kinds)() : kind),
};
for (const [name, way] of Object.entries(ways))
	for (const kind of kinds) {
		let state = 1.5;
		try {
			state *= 2;
			const result = way(kind);
			state *= 2;
			say(name, kind, "gave", result, state);
		} catch (error) {
			// Without the message, which for some of them differs from Node's.
			say(name, kind, "threw", show(error).split(":")[0], state);
		}
	}

function nested(kind, turns) {
	const seen = [];
	outer: for (let i = 0; i < turns; i++) {
		try {
			for (let j = 0; j < 3; j++) {
				try {
					seen.push(j === i ? deep(kind, j) : j);
				} catch (error) {
					seen.push(`inner ${show(error)}`);
					if (j === 1) throw new Error("again");
					continue;
				} finally {
					seen.push(`f${i}${j}`);
					if (i === 2) break outer;
				}
			}
		} catch (error) {
			seen.push(`outer ${show(error)}`);
			try {
				deep(kind, 0);
			} catch {
				seen.push("quiet");
			}
		}
	}
	return seen.join(" ");
}
// Every handler starts right behind the call whose exception it answers.
function behind(kind) {
	try {
		deep(kind, 0);
	} catch {}
	try {
		deep(kind, 1);
	} catch {}
	try {
		deep(kind, 2);
	} catch {
		return "third";
	}
	return "none";
}
function area(width, height, fail) {
	if (fail) throw new Error(`area ${width * height}`);
	return width * height + 0.5;
}
function areas(count, failing) {
	let sum = 0;
	for (let i = 0; i < count; i++) {
		try {
			sum += area(i, 1.5, i === failing);
		} catch (error) {
			sum += error.message.length;
		}
	}
	return sum;
}
for (const kind of kinds) say(nested(kind, 4), behind(kind));
say(areas(10, 4), areas(5, 9));

/** The loops have a second copy, for a box that `passes` keeps, and share the handler. */
function kept(from, to) {
	const passes = hidden(fails);
	const box = { kind: from, turns: 0 };
	let sum = 0;
	try {
		for (let i = 0; i < 2; i++) {
			for (let j = 0; j < 2; j++) {
				if (from !== "fine") passes(box);
				if (to > 2) {
					sum += Number(box.turns) | 0;
					sum = to;
				}
				for (let k = 0; k < 2; k++) if (to & 1) box.turns = to;
			}
		}
		passes(from);
	} catch (error) {
		sum = `${sum} ${show(error)}`;
	}
	return sum;
}
for (const kind of kinds) say(kept(kind, 1), kept(kind, 3));

function* guarded(kind) {
	try {
		yield deep(kind, 1);
	} catch (error) {
		yield `caught ${show(error)}`;
		return deep(kind, 1);
	} finally {
		yield "last";
	}
}
for (const kind of kinds) {
	const steps = guarded(kind);
	const seen = [];
	try {
		for (let step = steps.next(); !step.done; step = steps.next()) seen.push(step.value);
	} catch (error) {
		seen.push(`left with ${show(error)}`);
	}
	say(seen.join(" "), steps.next().done);
}

for (const kind of kinds) {
	const settled = await Promise.allSettled([
		new Thrower(kind).later(),
		(async () => deep(kind, 1))(),
		(async () => {
			for await (const item of new Thrower(kind).stream()) say("streamed", item);
		})(),
	]);
	say(settled.map(({ value, reason }) => value ?? show(reason)).join(" | "));
}
/** What a program calls to find out what a value is: each takes only an object of its own kind. */
const brands = {
	map: Object.getOwnPropertyDescriptor(Map.prototype, "size").get,
	set: Object.getOwnPropertyDescriptor(Set.prototype, "size").get,
	weakMap: WeakMap.prototype.has,
	weakSet: WeakSet.prototype.has,
	weakRef: WeakRef.prototype.deref,
	date: Date.prototype.getTime,
};
const branded = [
	new Map([[1, 1]]),
	new (class extends Set {})([1, 2]),
	new WeakMap(),
	new WeakSet(),
	new WeakRef(brands),
	new Date(0),
	new Proxy(new Map(), {}),
	Object.create(Map.prototype),
	7,
	undefined,
];
function isOf(brand, value) {
	try {
		brand.call(value, value);
		return "y";
	} catch {
		return "n";
	}
}
function reasonOf(brand, value) {
	try {
		brand.call(value, value);
		return "none";
	} catch (error) {
		return error.constructor.name;
	}
}
function lastReason(brand) {
	let last;
	for (const value of branded) {
		try {
			brand.call(value, value);
		} catch (error) {
			last = error;
		}
	}
	return last.constructor.name;
}
function rethrown(brand, value) {
	let way = "";
	try {
		try {
			brand.call(value, value);
			way += "fine ";
		} finally {
			way += "finally ";
		}
	} catch {
		way += "caught";
	}
	return way;
}
function thenFails(brand, value) {
	try {
		brand.call(value, value);
	} catch {}
	try {
		fails("value");
	} catch (error) {
		return show(error);
	}
}
for (const brand of Object.values(brands).map(hidden)) {
	say(branded.map((value) => isOf(brand, value)).join(""), lastReason(brand));
	for (const value of branded)
		say(reasonOf(brand, value), rethrown(brand, value), thenFails(brand, value));
}

console.log(lines.join("\n"));
