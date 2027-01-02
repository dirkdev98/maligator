// Plain objects with numbers for names, which sit in a table in the order that the object got
// them. Each way to have a number, or to lack it, is read and written by the same two sites.
const read = (on, key) => on[key];
const write = (on, key, value) => {
	on[key] = value;
};
const attempt = (run) => {
	try {
		return run();
	} catch (error) {
		return error.name;
	}
};
const collect = globalThis.gc ?? (() => {});

const queue = (count, from = 0) => {
	const made = { size: count, front: 0 };
	for (let at = from; at < from + count; at++) made[at] = `v${at}`;
	return made;
};
const without = (made, key) => {
	delete made[key];
	return made;
};
const defined = (made, descriptor) => Object.defineProperty(made, 1, descriptor);
const makers = {
	"in order": () => queue(6),
	"from two on": () => queue(6, 2),
	"a literal": () => ({ 0: "a", 1: "b", 2: "c", 3: "d" }),
	"in reverse": () => {
		const made = {};
		for (let at = 5; at >= 0; at--) made[at] = `r${at}`;
		return made;
	},
	"with one gone": () => without(queue(6), 2),
	"with one back at the end": () => Object.assign(without(queue(6), 2), { 2: "again" }),
	frozen: () => Object.freeze(queue(4)),
	sealed: () => Object.seal(queue(4)),
	"with a constant": () => defined(queue(4), { value: "fixed", writable: false }),
	"with a hidden one": () => defined(queue(4), { value: "hidden", enumerable: false }),
	"with an accessor": () => {
		let held = "held";
		return defined(queue(4), {
			get: () => held,
			set(value) {
				held = `set ${String(value)}`;
			},
		});
	},
	"inheriting them": () => Object.create(queue(4)),
	"inheriting an accessor": () =>
		Object.create(
			defined(
				{},
				{
					get: () => "above",
					set() {
						this.seen = true;
					},
				},
			),
		),
	"without a prototype": () => Object.assign(Object.create(null), queue(4)),
	many: () => queue(300),
	"with many names": () =>
		Object.assign(
			queue(4),
			Object.fromEntries(Array.from({ length: 80 }, (_, at) => [`k${at}`, at])),
		),
	"the arguments": () =>
		(function () {
			return arguments;
		})("x", "y", "z"),
	"a string": () => new String("text"),
	"a map": () => Object.assign(new Map(), { 0: "m", 1: "n" }),
};
const keys = [0, 1, 2, 3, 5, 6, -1, 1.5, -0, 299, 2 ** 31, 2 ** 32 - 1, "1", "01"];
const values = ["new", 7, 1.5, undefined];

for (let round = 0; round < 3; round++) {
	for (const [name, make] of Object.entries(makers)) {
		const on = make();
		console.log(name, keys.map((key) => String(attempt(() => read(on, key)))).join());
		for (const value of [...values, { round }]) {
			const stored = [0, 1, 2, 5].map((key) => {
				const said = attempt(() => write(on, key, value));
				return `${said} ${JSON.stringify(read(on, key))}`;
			});
			console.log(name, stored.join());
		}
		console.log(name, Object.keys(on).slice(0, 12).join());
	}

	const parent = queue(4);
	const child = Object.create(parent);
	const inherited = [];
	for (let at = 0; at < 4; at++) {
		write(parent, at, at * round);
		inherited.push(read(child, at));
	}
	console.log("a prototype that changes", inherited.join());

	// The variables of the process are text, whatever they are set to.
	write(process.env, 0, round);
	write(process.env, 0, round + 1);
	console.log("an environment", typeof read(process.env, 0), read(process.env, "0"));
	delete process.env[0];

	const table = { 0: 10, 1: 20, 2: 30 };
	const before = table[1];
	write(table, 1, 21);
	console.log("a literal that changes", before, table[1], read(table, 1));
}

// What an old object gets has to outlive the collections that only look at new ones.
const old = queue(64);
collect();
let garbage = [];
for (let at = 0; at < 40000; at++) {
	write(old, at & 63, { at, more: [at] });
	garbage = [garbage.length, { at }];
}
collect();
let sum = 0;
for (let at = 0; at < 64; at++) sum += read(old, at).at + read(old, at).more[0];
console.log("an old object", sum);
