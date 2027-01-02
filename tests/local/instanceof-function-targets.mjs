// `instanceof` against function targets: the default OrdinaryHasInstance and every way a
// target can leave it. Each check repeats so it runs warm, and mutations happen between
// repeats so a remembered answer would show.
import { runInNewContext } from "node:vm";

function count(value, target, times = 1000) {
	let hits = 0;
	for (let i = 0; i < times; i++) if (value instanceof target) hits++;
	return hits;
}

// Targets read from pairs reach the operator without a target known at compile time.
function countEach(pairs) {
	return pairs.map(([value, target]) => count(value, target));
}

function attempt(label, check) {
	try {
		console.log(label, JSON.stringify(check()));
	} catch (error) {
		console.log(label, error.constructor.name);
	}
}

function Pair(car, cdr) {
	this.car = car;
	this.cdr = cdr;
}
function Other() {}
const pair = new Pair(1, 2);

attempt("own instance", () => count(pair, Pair));
attempt("unrelated", () => count(pair, Other));
attempt("inherited prototype", () => count(Object.create(pair), Pair));
attempt("null prototype value", () => count(Object.create(null), Pair));
attempt("primitives", () => [1, "s", true, null, undefined].map((v) => count(v, Pair)));

class Base {}
class Derived extends Base {}
attempt("class instances", () => [
	count(new Derived(), Base),
	count(new Base(), Derived),
]);
attempt("native constructors", () => [
	count([], Array),
	count([], Object),
	count(new Date(0), Date),
	count(pair, Array),
]);

attempt("reassigned prototype", () => {
	const before = count(pair, Pair);
	const saved = Pair.prototype;
	Pair.prototype = {};
	const during = count(pair, Pair);
	Pair.prototype = saved;
	return [before, during, count(pair, Pair)];
});

function Primitive() {}
Primitive.prototype = 1;
attempt("non-object prototype", () => count(pair, Primitive));
attempt("non-object prototype, primitive value", () => count(1, Primitive));

attempt("lazy prototype", () => {
	function Fresh() {}
	return [count(pair, Fresh), typeof Fresh.prototype];
});
attempt("arrow target", () => count(pair, () => {}));
attempt("arrow target, primitive value", () => count(1, () => {}));
attempt("non-callable target", () => count(pair, {}));
attempt("primitive target", () => count(pair, 1));

attempt("own override added later", () => {
	function Late() {}
	const before = count(new Late(), Late);
	let calls = 0;
	Object.defineProperty(Late, Symbol.hasInstance, {
		value(value) {
			calls++;
			return value === pair;
		},
	});
	return [before, count(pair, Late), count(new Late(), Late), calls];
});

function Custom() {}
function Moving() {}
const moved = new Moving();
attempt("targets the site has already answered", () => {
	const pairs = () => [
		[pair, Custom],
		[moved, Moving],
		[1, Moving],
		[pair, Pair.bind(null)],
		[pair, new Proxy(Pair, {})],
	];
	const before = countEach(pairs());
	Object.defineProperty(Custom, Symbol.hasInstance, { value: (value) => value === pair });
	Moving.prototype = {};
	return [before, countEach(pairs())];
});
Moving.prototype = 1;
attempt("non-object prototype at an answered site", () => countEach([[1, Moving]]));
attempt("non-object prototype at an answered site, object value", () =>
	countEach([[moved, Moving]]),
);

attempt("own accessor override", () => {
	function Watched() {}
	let reads = 0;
	Object.defineProperty(Watched, Symbol.hasInstance, {
		get() {
			reads++;
			return () => true;
		},
	});
	return [count(1, Watched), reads];
});

attempt("own undefined override", () => {
	function Cleared() {}
	Object.defineProperty(Cleared, Symbol.hasInstance, { value: undefined });
	return [count(new Cleared(), Cleared), count(1, Cleared)];
});

attempt("own non-callable override", () => {
	function Broken() {}
	Object.defineProperty(Broken, Symbol.hasInstance, { value: 1 });
	return count(new Broken(), Broken);
});

attempt("static method override", () => {
	class Even {
		static [Symbol.hasInstance](value) {
			return value % 2 === 0;
		}
	}
	return [count(2, Even), count(3, Even)];
});

attempt("inherited static override", () => {
	class Always {
		static [Symbol.hasInstance]() {
			return true;
		}
	}
	class Child extends Always {}
	return [count(1, Child), count({}, Child)];
});

attempt("changed function prototype chain", () => {
	function Moved() {}
	const before = count(new Moved(), Moved);
	Object.setPrototypeOf(
		Moved,
		Object.create(Function.prototype, {
			[Symbol.hasInstance]: { value: () => false },
		}),
	);
	return [before, count(new Moved(), Moved)];
});

attempt("intrinsic is fixed", () => {
	try {
		Object.defineProperty(Function.prototype, Symbol.hasInstance, { value: () => true });
	} catch (error) {
		return [error.constructor.name, count(1, Pair)];
	}
	return "redefined";
});

attempt("bound target", () => {
	const Bound = Pair.bind(null, 0);
	return [count(pair, Bound), count(new Bound(5), Pair), count(1, Bound)];
});

attempt("bound class target", () => {
	class Shape {}
	const BoundShape = Shape.bind(null);
	return [
		Object.getPrototypeOf(BoundShape) === Function.prototype,
		count(new Shape(), BoundShape),
		count(new BoundShape(), Shape),
		count({}, BoundShape),
		count(1, BoundShape),
	];
});

attempt("bound override target", () => {
	class Odd {
		static [Symbol.hasInstance](value) {
			return value % 2 === 1;
		}
	}
	return count(3, Odd.bind(null));
});

attempt("proxy target", () => {
	let traps = 0;
	const proxied = new Proxy(Pair, {
		get(target, key, receiver) {
			if (key === Symbol.hasInstance || key === "prototype") traps++;
			return Reflect.get(target, key, receiver);
		},
	});
	return [count(pair, proxied, 10), traps];
});

attempt("proxy in the value chain", () => {
	let traps = 0;
	const value = Object.create(
		new Proxy(Object.create(Pair.prototype), {
			getPrototypeOf(target) {
				traps++;
				return Reflect.getPrototypeOf(target);
			},
		}),
	);
	return [count(value, Pair, 10), count(value, Other, 10), traps];
});

attempt("revoked proxy in the value chain", () => {
	const { proxy, revoke } = Proxy.revocable({}, {});
	revoke();
	return count(Object.create(proxy), Pair, 1);
});

attempt("other realm", () => {
	const foreign = runInNewContext(
		"function Foreign() {} ({ Foreign, instance: new Foreign(), array: [], ForeignArray: Array })",
	);
	return [
		count(foreign.instance, foreign.Foreign),
		count(Object.create(foreign.instance), foreign.Foreign),
		count(foreign.instance, Pair),
		count(foreign.instance, Object),
		count(foreign.array, Array),
		count(foreign.array, foreign.ForeignArray),
		count([], foreign.ForeignArray),
		count(pair, foreign.Foreign),
	];
});

// One site that sees more constructors than it can remember itself.
attempt("many targets at one site", () => {
	const classes = Array.from({ length: 60 }, (_, index) => {
		class Base {}
		return index % 2 === 0 ? Base : class extends Base {};
	});
	const values = classes.map((each) => new each());
	const ask = (value, target) => value instanceof target;
	const round = () =>
		classes
			.map((target, index) =>
				[values[index], values[(index + 1) % 60], null, 1]
					.map((value) => (ask(value, target) ? "y" : "n"))
					.join(""),
			)
			.join(" ");
	const rounds = () =>
		Array.from({ length: 8 }, round).filter(
			(each, index, all) => each !== all[index - 1],
		);
	const before = rounds();
	Object.setPrototypeOf(values[5], values[6]);
	Object.setPrototypeOf(classes[9].prototype, classes[10].prototype);
	Object.defineProperty(classes[12], Symbol.hasInstance, {
		value: (value) => value === 1,
	});
	Object.defineProperty(Object.getPrototypeOf(classes[13]), Symbol.hasInstance, {
		value: (value) => value === null,
	});
	const after = rounds();
	const parents = classes.map((each) => ask(values[9], each)).indexOf(true);
	const plain = Array.from({ length: 60 }, () => function () {});
	const made = plain.map((each) => new each());
	// Nothing else has these values while the function gets its prototype.
	const lazy = Array.from({ length: 40 }, () => ask({ made: [1] }, function () {}));
	const all = () =>
		plain.map((each, index) => ask(made[index], each)).filter(Boolean).length;
	const counts = [all(), all(), all()];
	for (const each of plain) each.prototype = {};
	return [before, after, parents, counts, all(), lazy.includes(true)];
});
