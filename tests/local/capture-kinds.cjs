const results = [];
function run(name, body) {
	let text;
	try {
		text = String(body());
	} catch (error) {
		text = `threw ${error.name}`;
	}
	results.push(`${name}: ${text}`);
}

run("copies and a cell of one maker", () => {
	function make(value) {
		const number = value | 0;
		const label = `buoy ${value}`;
		let counter = 0;
		function add(increment) {
			return number + increment;
		}
		return {
			add,
			call(increment) {
				return add(increment) * 2;
			},
			label() {
				return () => label + " ready";
			},
			count() {
				return ++counter;
			},
		};
	}
	const first = make(9.25);
	const second = make(3.75);
	return [
		first.add(1.5),
		second.call(2.5),
		first.label()(),
		first.count(),
		first.count(),
	].join(",");
});

run("copies of every kind", () => {
	function make(value) {
		const ratio = value / 3;
		const whole = value | 0;
		const zero = -0;
		const none = undefined;
		const nothing = null;
		const flag = value > 1;
		const big = 2n ** 70n;
		const mark = Symbol("mark");
		const wide = 2 ** 40 + value;
		const nan = value - "x";
		const text = `t${value}`;
		return () =>
			[
				ratio * 3,
				whole + 0.5,
				1 / zero,
				none ?? "none",
				nothing ?? "nothing",
				flag ? 1 : 2,
				big + 1n,
				mark.description,
				wide + 1,
				nan + 1,
				text + 1,
			].join("|");
	}
	return make(4.5)() + " " + make(-1)();
});

run("copy proven by a branch", () => {
	function make(v) {
		const any = () => typeof v;
		if (typeof v === "number") return [any, () => v + 1];
		return [any, () => v + "!"];
	}
	return [make(1), make("s"), make(null)]
		.map((fs) => fs.map((f) => f()).join("/"))
		.join(" ");
});

run("copy of either value", () => {
	function make(v) {
		let x = 1;
		if (v) x = "other";
		return () => x + 1;
	}
	return make(0)() + "," + make(1)();
});

run("var read before its store", () => {
	function probe() {
		const read = () => typeof x + ":" + (x + 1);
		const first = read();
		var x = 1;
		return first + "," + read();
	}
	return probe();
});

run("let without a value", () => {
	function probe() {
		let x;
		const read = () => typeof x + ":" + (x + 1);
		const first = read();
		x = 2;
		return first + "," + read();
	}
	return probe();
});

run("parameter cell", () => {
	function probe(value) {
		const read = () => value + 1;
		const first = read();
		value = 5;
		return first + "," + read();
	}
	return [probe(), probe("s"), probe(2.5)].join(" ");
});

run("parameter written through arguments", () => {
	function probe(value) {
		const read = () => value + 1;
		arguments[0] = "mapped";
		return read();
	}
	return probe(7);
});

run("default parameter scope", () => {
	function probe(a, read = () => a + 1) {
		var a;
		const before = read();
		a = "body";
		return [before, read(), a].join(",");
	}
	return probe(1);
});

run("cell written two closures down", () => {
	function probe() {
		let v = 1;
		const set = () => () => {
			v = "text";
		};
		const read = () => v + 1;
		const a = read();
		set()();
		return a + "," + read();
	}
	return probe();
});

run("every form of write", () => {
	function probe() {
		let n = 1,
			s = 1,
			d = 1,
			o = 1,
			e = 1,
			u = 1,
			l = 1;
		const read = () => [n + 1, s + 1, d + 1, o + 1, e + 1, u + 1, l + 1].join("|");
		const out = [read()];
		n = "7";
		n++;
		s += "x";
		[d] = ["dd"];
		({ o } = { o: null });
		for (e of [true]) out.push(read());
		u = undefined;
		l ||= "never";
		l &&= { valueOf: () => 40 };
		out.push(read());
		for (e in { key: 1 }) out.push(read());
		return out.join(" ");
	}
	return probe();
});

run("cell written through with", () => {
	function probe(scope) {
		let v = 1;
		const read = () => v + 1;
		with (scope) {
			v = "w";
		}
		return read() + "," + scope.v;
	}
	return probe({}) + " " + probe({ v: 0 });
});

run("catch binding", () => {
	function probe() {
		try {
			throw 1;
		} catch (e) {
			const read = () => e + 1;
			const first = read();
			e = "c";
			return first + "," + read();
		}
	}
	return probe();
});

run("loop cell written in its update", () => {
	function probe() {
		const reads = [];
		for (let value = 0; value !== "end"; value = value === 0 ? 1 : "end")
			reads.push(() => value + 1);
		return reads.map((read) => read()).join(",");
	}
	return probe();
});

run("loop cell written in its body", () => {
	function probe() {
		const reads = [];
		for (let i = 0; i < 3; i++) {
			reads.push(() => typeof i + ":" + (i + 1));
			if (i === 1) i = "x";
		}
		return reads.map((read) => read()).join(",");
	}
	return probe();
});

run("cell of numbers that turns wide", () => {
	function probe() {
		let total = 0;
		const add = (n) => {
			total += n;
			return total;
		};
		const out = [add(1), add(2 ** 31), add(0.5), add(-0)];
		total = -0;
		out.push(1 / add(-0));
		return out.join(",");
	}
	return probe();
});

run("cell written between the steps of a generator", () => {
	function* walk() {
		let step = 0;
		const read = () => step + 1;
		yield read;
		step = "done";
		yield read;
		step = null;
		yield read;
	}
	const out = [];
	for (const read of walk()) out.push(read());
	return out.join(",");
});

const afterAwait = (async function later() {
	let v = 1;
	const read = () => v + 1;
	const a = read();
	await null;
	v = "s";
	return a + "," + read();
})();

run("function in a block", () => {
	function probe() {
		const out = [typeof inner];
		{
			out.push(inner());
			function inner() {
				return helper() + 1;
			}
			function helper() {
				return 1;
			}
		}
		out.push(inner());
		return out.join(",");
	}
	return probe();
});

run("closures that hold each other", () => {
	function probe() {
		const even = (n) => (n === 0 ? "even" : odd(n - 1));
		const odd = (n) => (n === 0 ? 1 : even(n - 1));
		return [even(4), even(3), odd(1)].join(",");
	}
	return probe();
});

run("callee before its const", () => {
	function probe() {
		const call = () => helper(1) + 1;
		let r;
		try {
			r = call();
		} catch (error) {
			r = error.name;
		}
		const helper = (n) => n + 0.5;
		return r + "," + call();
	}
	return probe();
});

run("callee before its var", () => {
	function probe() {
		const call = () => helper(1) + 1;
		let r;
		try {
			r = call();
		} catch (error) {
			r = error.name;
		}
		var helper = (n) => n + 0.5;
		return r + "," + call();
	}
	return probe();
});

run("one of two callees", () => {
	function probe(flag) {
		const h = flag ? (a) => a + 1 : (a) => a + "s";
		const call = () => h(1) + 1;
		return call();
	}
	return probe(true) + "," + probe(false);
});

run("reassigned declaration", () => {
	function probe() {
		function f() {
			return 1;
		}
		const call = () => f() + 1;
		const first = call();
		f = () => "s";
		return first + "," + call();
	}
	return probe();
});

run("class binding reassigned", () => {
	function probe() {
		let C = class {
			static make() {
				return typeof C;
			}
		};
		const made = C.make;
		const first = made();
		C = 5;
		return first + "," + made();
	}
	return probe();
});

run("call and construction of one function", () => {
	function probe() {
		function Make() {
			this.kept = 3;
			return 5;
		}
		function Given() {
			return { given: 9 };
		}
		const use = () =>
			[
				typeof new Make(),
				new Make().kept + 1,
				Make.call({}) + 1,
				new Given().given + 1,
				Given().given + 1,
			].join("|");
		return use();
	}
	return probe();
});

run("generator and async callees", () => {
	function probe() {
		function* count() {
			yield 4;
			return 5;
		}
		async function wait() {
			return 6;
		}
		const use = () => {
			const it = count();
			const promise = wait();
			return [typeof it, it.next().value + 1, typeof promise, promise + 1].join("|");
		};
		return use();
	}
	return probe();
});

run("closures called where they are made", () => {
	const a =
		(function () {
			return arguments.length ? "a" : 1;
		})() + 1;
	const b =
		(function () {
			return arguments.length ? "a" : 1;
		})(0) + 1;
	const it = (function* () {
		return 5;
	})();
	const made = new (function () {
		this.a = 1;
		return 7;
	})();
	return [a, b, typeof it, it.next().value + 1, typeof made, made.a + 1].join("|");
});

run("private members", () => {
	class Gauge {
		#unit;
		#fn = () => 1;
		constructor(unit) {
			this.#unit = unit;
		}
		get #reading() {
			return this.#unit === "n" ? 4 : "four";
		}
		#scaled(by) {
			return this.#unit === "n" ? by * 2 : `${by}${by}`;
		}
		read() {
			return [this.#reading + 1, this.#scaled(3) + 1, this.#fn() + 1].join("/");
		}
		swap() {
			this.#fn = () => "s";
			return this;
		}
		static #count(x) {
			return x.length;
		}
		static count(x) {
			return Gauge.#count(x) + 1;
		}
		static steal(other) {
			try {
				return other.#scaled(1);
			} catch (error) {
				return error.name;
			}
		}
	}
	return [
		new Gauge("n").read(),
		new Gauge("s").swap().read(),
		Gauge.count("abc"),
		Gauge.count([1]),
		Gauge.steal({}),
	].join(" ");
});

run("private and overridden methods of one class", () => {
	class Meter {
		#length() {
			return 4;
		}
		get #label() {
			return "meter";
		}
		length() {
			return 7;
		}
		measure(input) {
			return [this.#length() + input, this.#label + input, this.length() + input];
		}
	}
	class OffsetMeter extends Meter {
		length() {
			return "offset";
		}
	}
	return new OffsetMeter().measure(2).join(",");
});

afterAwait.then((text) => {
	results.push(`cell written after await: ${text}`);
	console.log(results.join("\n"));
});
