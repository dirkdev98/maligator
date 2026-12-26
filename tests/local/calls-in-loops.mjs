// What a call does in a loop: with arguments that a copy or a private entry took to be
// Numbers, with `arguments` that the caller answers itself, and with a method that several
// classes have. Each function gets the values it is made for, and then the ones it isn't.
const log = [];
const shown = (value) =>
	typeof value === "bigint"
		? `${value}n`
		: Object.is(value, -0)
			? "-0"
			: Array.isArray(value)
				? `[${value.map(shown).join(", ")}]`
				: String(value);
const out = (name, ...values) => log.push(`${name}: ${values.map(shown).join(" ")}`);
const attempt = (name, run) => {
	try {
		out(name, run());
	} catch (error) {
		out(name, error.constructor.name);
	}
};

function collatz(start) {
	let value = start;
	let steps = 0;
	while (value !== 1 && steps < 200) {
		value = value % 2 === 0 ? value / 2 : value * 3 + 1;
		steps++;
	}
	return steps;
}
function total() {
	let sum = 0;
	for (let i = 1; i < 60; i++) sum += collatz(i);
	return sum;
}
out("numbers", total());
out("leaves int32", collatz(113383), collatz(2 ** 31 - 1), collatz(2 ** 40 + 1));
out("fractions", collatz(0.5), collatz(NaN), collatz(-0), collatz(Infinity));
out("a string", collatz("12"), collatz("x"), collatz(""));
out("nothing", collatz(), collatz(null), collatz(true), collatz(7, 8));
attempt("a BigInt", () => collatz(6n));
attempt("a symbol", () => collatz(Symbol()));
const conversions = [];
const counted = {
	valueOf() {
		conversions.push("v");
		return 6;
	},
};
out("an object", collatz(counted), conversions.length);
const kept = { collatz };
out("stored", kept.collatz("6"), [3, "6", 9].map(collatz));
export { collatz };

/** Adds up from a parameter, so that a string or a BigInt changes what `+` does. */
function climb(from, times) {
	let at = from;
	let last = -1;
	for (let i = 0; i < times; i++) {
		last = at;
		at = at + at;
	}
	return [last, at, 1 / at];
}
function climbs() {
	let sum = 0;
	for (let i = 0; i < 20; i++) sum += climb(i, 5)[1];
	return sum;
}
out("climb", climbs(), climb(2 ** 30, 3), climb(-0, 2), climb("a", 2));
attempt("climb a BigInt", () => climb(3n, 2));
out("climb not at all", climb(-0, 0)[1], climb(5)[1]);

function* countdown(from) {
	let at = from;
	while (at > 0) {
		at = at - 1;
		const given = yield at;
		if (given !== undefined) at = given;
	}
	return at;
}
const running = countdown("4");
out("a generator", running.next().value, running.next("3").value, running.next(0).value);
out("a generator again", [...countdown(3)], [...countdown()]);

function edges(value = 11) {
	const first = arguments.length > 0 ? arguments[0] : value;
	const second = arguments.length > 1 ? arguments[1] : 13;
	const fourth = arguments.length > 3 ? arguments[3] : 19;
	return first * 3 + second * 5 + fourth * 7 + arguments.length;
}
function everyEdge() {
	let sum = 0;
	for (let i = 0; i < 10; i++)
		sum +=
			edges() + edges(i) + edges(i, i + 1) + edges(i, 1, 2, i) + edges(i, 1, 2, 3, i);
	return sum;
}
out(
	"arguments",
	everyEdge(),
	edges(undefined),
	edges(undefined, "2"),
	edges(...[1, 2, 3, 4]),
);

/** An argument that isn't passed is a property of nobody. */
const third = function () {
	return arguments[2];
};
function thirds() {
	const seen = [];
	for (let i = 0; i < 2; i++) seen.push(third(i, i), third(i, i, i));
	return seen;
}
out("a missing argument", thirds());

function kept2() {
	return arguments;
}
function escapes() {
	const seen = [];
	for (let i = 0; i < 2; i++) seen.push(kept2(i, i));
	return seen[0] !== seen[1] && seen[0].length === 2 && seen[1][0] === 1;
}
out("handed out", escapes());

function firstOf() {
	return arguments[0].x + arguments[0].y;
}
function changing() {
	let sum = 0;
	for (let i = 0; i < 5; i++) {
		const point = { x: i, y: 1 };
		point.x = firstOf(point);
		sum += firstOf(point);
	}
	return sum;
}
out("a record in arguments", changing());

class Standard {
	quote(order) {
		return order.net + 7;
	}
}
class Volume {
	quote(order) {
		return order.net - Math.floor(order.net / 12);
	}
}
class Priority {
	quote(order) {
		return order.net + Math.max(15, order.quantity * 3);
	}
}
const kept3 = [];
const strangers = {
	keeps: {
		quote(order) {
			order.net++;
			kept3.push(order);
			return order.net;
		},
	},
	counts: {
		quote() {
			return arguments.length;
		},
	},
	throws: {
		quote(order) {
			throw new RangeError(String(order.net));
		},
	},
	own: Object.assign(new Standard(), { quote: (order) => order.quantity }),
	getter: {
		get quote() {
			kept3.push("read");
			return Volume.prototype.quote;
		},
	},
};
function quotes(rules, rounds) {
	let sum = 0;
	for (let i = 0; i < rounds; i++) {
		const order = { net: (i * 47) % 800, quantity: (i % 9) + 1 };
		sum = (sum + rules[i % rules.length].quote(order) + order.net) % 1_000_007;
	}
	return sum;
}
const rules = [new Standard(), new Volume(), new Priority()];
out("several classes", quotes(rules, 90), quotes(rules.slice(1), 90));
out("a stranger", quotes([...rules, strangers.keeps], 9), kept3.length);
out(
	"the objects it got",
	kept3.map(({ net, quantity }) => net * 10 + quantity),
);
out("others", quotes([strangers.counts, strangers.own, ...rules], 20));
out(
	"a getter",
	quotes([strangers.getter, rules[1]], 6),
	kept3.filter((x) => x === "read").length,
);
attempt("one that throws", () => quotes([rules[0], strangers.throws], 5));
attempt("none", () => quotes([rules[0], {}], 5));
Volume.prototype.quote = Standard.prototype.quote;
out("replaced", quotes(rules, 30));
Priority.prototype.quote = (order) => order.net * 2;
out("replaced by another", quotes(rules, 30));
delete Standard.prototype.quote;
attempt("deleted", () => quotes(rules, 30));

console.log(log.join("\n"));
