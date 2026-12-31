// Functions that a call makes for one that runs them: closures over parameters, changed variables
// and receivers, in loops, with other arguments than parameters, kept, thrown from and replaced.
let kept = [];
let calls = 0;
function each(list, run) {
	let total = 0;
	for (let i = 0; i < list.length; i++) total += run(list[i], i, list) || 0;
	return total;
}
function guard(run) {
	calls++;
	return calls % 2 === 0 ? run() : run(calls);
}
function twice(run, value) {
	return run(run(value));
}
function make(count, run) {
	const all = Array(count);
	for (let i = 0; i < count; i++) all[i] = run(i);
	return all;
}
function keep(run) {
	kept.push(run);
	return run(1);
}
function maybe(run, other) {
	return typeof run === "function" ? run(other) : other;
}
class Store {
	constructor(base) {
		this.base = base;
	}
	visit(run) {
		return run(this) + this.base;
	}
	sum(list) {
		return each(list, (x) => x + this.base);
	}
	nested(list, by) {
		return each(list, (x) => each([x, by], (y) => y * this.base + x));
	}
}
function counts(list) {
	let count = 0;
	let last;
	each(list, (x) => {
		if (x > 1) count++;
		last = x;
	});
	return `${count} ${last}`;
}
function early(list, stop) {
	let seen = "";
	try {
		each(list, (x) => {
			if (x === stop) throw new Error(`stop at ${x}`);
			seen += x;
		});
	} catch (error) {
		return `${seen} ${error.message}`;
	} finally {
		seen += "!";
	}
	return seen;
}
function named(value) {
	return twice(function self(x) {
		return x > 100 ? typeof self : x * value;
	}, 7);
}
function own(value) {
	return guard(function () {
		return `${arguments.length} ${this === undefined || this === globalThis} ${value}`;
	});
}
function defaults(value) {
	return guard((x = value, ...rest) => `${x} ${rest.length}`);
}
function trace(value) {
	return guard(() => {
		if (value > 0) return "none";
		return new Error("trace").stack
			.split("\n")
			.slice(1, 4)
			.map((line) => /at (?:Object\.)?([\w.<>]+) /.exec(line)?.[1] ?? "")
			.filter((name) => name !== "" && name !== "<anonymous>")
			.join(" ");
	});
}
async function later(value) {
	const got = guard(() => value * 2);
	await null;
	return got + guard(() => value * 3);
}
function* steps(value) {
	yield guard(() => value);
	yield guard(async () => value) instanceof Promise;
	yield* guard(function* () {
		yield value + 1;
	});
}
const store = new Store(3);
const out = [];
for (let i = 0; i < 60; i++) {
	out.push(
		store.sum([1, i, 2.5]),
		store.nested([i, 2], 4),
		store.visit((it) => it.base * i),
		counts([i, 2, 0]),
		early([1, 2, i], 2),
		named(i),
		own(i),
		defaults(i),
		trace(i % 7),
		twice((x) => `${x}${i}`, "a"),
		make(3, (at) => at * i).join(),
		keep((x) => x + i),
		maybe((x) => x + i, 1),
		maybe(undefined, i),
		[...steps(i)].join(),
	);
}
console.log(out.join("|"));
console.log(kept.length, kept.map((run) => run(2)).join());
const original = Store.prototype.visit;
Store.prototype.visit = function (run) {
	kept = [run];
	return "other";
};
console.log(
	store.visit((it) => it.base),
	kept[0](store),
);
Store.prototype.visit = original;
for (const wrong of [
	() => each(null, (x) => x),
	() => twice((x) => x.y.z, {}),
	() => each([1], (x) => x()),
])
	try {
		wrong();
	} catch (error) {
		console.log(error.constructor.name);
	}
Promise.all([later(1), later(2)]).then((all) => console.log(all.join(), calls));
