const out = [];
const show = (label, value) =>
	out.push(
		label +
			": " +
			(Array.isArray(value)
				? "[" + value.map(String).join() + "]" + value.length
				: String(value)),
	);
const tryCall = (label, run) => {
	try {
		show(label, run());
	} catch (error) {
		show(label, error.name + " " + error.message);
	}
};
const list = (...all) => all;
const wrap =
	(fn) =>
	(...args) =>
		fn(...args);
const lead = (fn, ...args) => fn("lead", ...args);
const lead3 = (fn, a, ...args) => fn(a, 1, 2, ...args);
const own = {
	list(...all) {
		return [this === own, ...all];
	},
};
const method = (...args) => own.list(...args);
const count = (...args) => args.length;
const count2 = (a, b, ...args) => args.length;
const both = (fn, ...args) => (args.length > 2 ? fn(...args) : fn(...args, args.length));
const twice = (fn, ...args) => [...fn(...args), ...fn(...args)];
const reads = (fn, ...args) => (args[0] === 1 ? fn(...args) : args.length);
for (const n of [0, 1, 2, 3, 7, 8, 9, 12, 300]) {
	const values = Array.from({ length: n }, (_, i) => i + 1);
	show("wrap " + n, wrap(list)(...values));
	show("lead " + n, lead(list, ...values));
	show("lead3 " + n, lead3(list, ...values));
	show("method " + n, method(...values));
	show("count " + n, [
		count(...values),
		count2(...values),
		both(list, ...values).length,
		reads(list, ...values).length ?? "n",
	]);
	show("twice " + n, twice(list, ...values));
	show("max " + n, Math.max(...values));
}
// The callee empties the array that its arguments come from.
const shared = [{ a: 1 }, { a: 2 }];
const drops = (first, ...rest) => {
	shared.length = 0;
	for (let i = 0; i < 300; i++) list({ i }, {}, []);
	return [first.a, rest[0].a, shared.length];
};
show("drops", drops(...shared));
show("holes", list(...[1, , 3]));
show("strings", list(0, ..."añ😀"));
show("map", list(...new Map([[1, 2]])).length);
show("set", list(9, ...new Set([1, 2])));
show("typed", list(...new Uint8Array([1, 2])));
show(
	"arguments",
	(function () {
		return list(...arguments);
	})(1, 2),
);
show(
	"generator",
	list(
		1,
		...(function* () {
			yield 2;
			yield 3;
		})(),
	),
);
class Extra extends Array {
	*[Symbol.iterator]() {
		yield "own";
	}
}
show("subclass", list(...Extra.of(1, 2)));
const patched = [1, 2];
patched[Symbol.iterator] = function* () {
	yield "patched";
};
show("own iterator", list(0, ...patched));
const f = () => 1;
const missing = undefined;
const o = { a: 1, x: { y: null } };
tryCall("undefined", () => f(1, ...undefined));
tryCall("null", () => f(...null));
tryCall("name", () => f(...missing));
tryCall("member", () => f(2, ...o.a));
tryCall("object", () => f(...{}));
tryCall("function", () => f(...f));
tryCall("deep", () => f(...o.x.y));
tryCall("number", () => f(...5));
tryCall("callee", () => missing(...[1]));
tryCall("callee last", () => missing(...f));
tryCall("method", () => o.m(...[1, 2]));
tryCall("method2", () => o.x.y(...[1, 2]));
tryCall("class", () => {
	class K {}
	return K(...[1]);
});
tryCall("throwing", () =>
	f(
		...{
			[Symbol.iterator]() {
				throw new Error("iter");
			},
		},
	),
);
tryCall("in callee", () =>
	wrap(() => {
		throw new Error("callee");
	})(1, 2),
);
tryCall("rest callee", () => wrap(undefined)(1));
tryCall("rest class", () => wrap(class A {})(1));
tryCall("bound", () => wrap(list.bind(null, "b"))(1, 2));
tryCall("proxy", () => wrap(new Proxy(list, {}))(1, 2));
tryCall("native", () => wrap(String)(5));
const order = [];
const note = (x, v) => (order.push(x), v);
tryCall("order", () =>
	note("callee", {
		get m() {
			order.push("get");
			return list;
		},
	}).m(note(1, 1), note(2, 2), ...note(3, [note(4, 4)])),
);
show("order", order);
tryCall("optional", () => o.none?.(...note("never", [1])));
show("order", order.length);
function deep(n, ...rest) {
	return n === 0 ? rest.length : deep(n - 1, ...rest);
}
show("deep", deep(2000, 1, 2, 3));
let depth = 0;
const endless = (...args) => {
	depth++;
	return endless(...args);
};
tryCall("endless", () => endless(1, 2));
show("depth", depth > 1000);
async function later(...args) {
	await null;
	return list(...args);
}
function* gen(...args) {
	yield args.length;
	yield list(...args);
}
show("generator rest", [...gen(1, 2)].flat());
const sum = (a, b, c) => a + b + c;
let total = 0;
for (let i = 0; i < 20000; i++)
	total += wrap(sum)(i, 1.5, -i) + lead3((a, b, c, d) => a + b + c + d, i, 4);
show("total", total);
later(1, 2).then((value) => {
	show("async", value);
	console.log(out.map((line) => JSON.stringify(line)).join("\n"));
});
