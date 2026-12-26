// Calls through `call` and `apply`, of functions that have those from their prototype, have
// their own, have none, or are no function at all.

function show(name, run) {
	try {
		console.log(`${name}: ${run()}`);
	} catch (error) {
		console.log(`${name}: ${error.name}`);
	}
}

function seen(...given) {
	return `${typeof this} ${String(this)} ${given.length} ${given.join("|")}`;
}
const own = () => 1;
own.call = (...given) => `own call ${given}`;
own.apply = (receiver, list) =>
	`own apply ${receiver} ${Array.isArray(list)} ${list?.length}`;
let kept;
const inherited = Object.setPrototypeOf(
	() => 7,
	Object.setPrototypeOf(
		{
			call: (...given) => `inherited call ${given.length}`,
			apply(receiver, list) {
				kept = list;
				return `inherited apply ${list?.length}`;
			},
		},
		Function.prototype,
	),
);
const targets = {
	plain: seen,
	own,
	inherited,
	without: Object.setPrototypeOf(() => 9, null),
	class: class {},
	proxy: new Proxy(seen, {}),
	trapped: new Proxy(seen, {
		apply: (target, receiver, list) => `trap ${receiver} ${list}`,
	}),
	bound: seen.bind("bound", 1),
	object: { call: (...given) => `method ${given}`, apply: (_, list) => `method ${list}` },
	number: 5,
	undefined,
	slice: [].slice,
	at: "".at,
	call: Function.prototype.call,
	apply: Function.prototype.apply,
};

const callAlone = (f) => f.call();
const callOne = (f, receiver) => f.call(receiver);
const callThree = (f, receiver, a, b) => f.call(receiver, a, b);
const applyRest = (f, receiver, ...rest) => f.apply(receiver, rest);
const applyTwice = (f, receiver, ...rest) => {
	const first = f.apply(receiver, rest);
	return `${first} / ${rest[0]} / ${String(first) === String(f.apply(receiver, rest))}`;
};
const lists = {
	missing: undefined,
	null: null,
	empty: [],
	packed: [1, 2],
	holey: [1, , 3],
	long: Array.from({ length: 20 }, (_, index) => index),
	arrayLike: { length: 2, 0: "x", 1: "y" },
	negative: { length: -1 },
	typed: new Uint8Array(3),
	text: "no list",
};
for (const [name, f] of Object.entries(targets)) {
	show(`${name}.call()`, () => callAlone(f));
	show(`${name}.call(text)`, () => callOne(f, "abc"));
	show(`${name}.call(undefined)`, () => callOne(f, undefined));
	show(`${name}.call(array, 1, 2)`, () => callThree(f, [1, 2, 3], 1, 2));
	show(`${name}.apply(text, no rest)`, () => applyRest(f, "abc"));
	show(`${name}.apply(array, rest)`, () => applyRest(f, [4, 5, 6], 1, 2, 3));
	show(`${name}.apply twice`, () => applyTwice(f, "abc", 1, 2));
	show(`${name}.apply twice, no rest`, () => applyTwice(f, "abc"));
	for (const [kind, list] of Object.entries(lists))
		show(`${name}.apply(text, ${kind})`, () => f.apply("text", list));
	show(`${name}.apply()`, () => f.apply());
	show(`${name}.apply(text, list, more)`, () => f.apply("text", [1], 2));
}
console.log("another apply gets a real array", Array.isArray(kept), kept.length);

const changed = [1, 2, 3];
show("a callee that changes the array it was applied to", () =>
	function (a, b, c) {
		changed.length = 0;
		changed.push(9, 9, 9);
		return [a, b, c, arguments[1], arguments.length];
	}.apply(null, changed),
);
const keepArguments = function () {
	kept = arguments;
	return kept.length;
};
const forward = (...rest) => keepArguments.apply(null, rest);
forward(1, 2, 3);
kept[0] = 5;
console.log("kept arguments", [...kept].join(), forward(1), kept.length);

show("call through call", () => seen.call.call(seen, "text", 1, 2));
show("apply through call", () => seen.apply.call(seen, "text", [1, 2]));
show("call through apply", () =>
	((f, ...rest) => f.call.apply(f, rest))(seen, "text", 1, 2),
);
show("deep calls", () =>
	(function count(n) {
		return n === 0 ? 0 : 1 + count.call(null, n - 1);
	})(500),
);
show("an exception of the callee", () => {
	const raise = () => {
		throw new RangeError("raised");
	};
	return ((f, ...rest) => {
		try {
			return f.apply(null, rest);
		} catch (error) {
			return `${error.name} ${rest[0]}`;
		}
	})(raise, 3);
});
const order = [];
const holder = {
	get f() {
		order.push("read");
		return seen;
	},
};
show("order", () =>
	holder.f.call((order.push("receiver"), 1), (order.push("argument"), 2)),
);
console.log(order.join());
let total = 0;
const allocate = (a, b) => ({ a, b });
for (let i = 0; i < 300; i++)
	total += ((f, ...rest) => f.apply({}, rest))(allocate, { value: i }, [i]).a.value;
console.log("values stay alive", total);

const list = [];
list.call = Function.prototype.call;
try {
	callOne(list, 1);
	console.log("non-callable receiver returned");
} catch (error) {
	console.log("non-callable receiver threw", error instanceof TypeError);
}
