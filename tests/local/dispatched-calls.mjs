// Calls of values, which a site finds the code of when it runs.
const lines = [];
const attempt = (name, run) => {
	let result;
	try {
		result = JSON.stringify(run());
	} catch (error) {
		result = `${error.name}: ${error.message}`;
	}
	lines.push(`${name}: ${result}`);
};
const object = () => ({ made: Array.from({ length: 4 }, () => ({})) });

const callees = {
	none: () => "none",
	one: (a) => ["one", a],
	three: (a, b, c) => ["three", a, b, c],
	five: (a, b, c, d, e) => ["five", a, b, c, d, e],
	rest: (a, ...others) => ["rest", a, others],
	defaults: (a = "a", b = "b", c = a) => ["defaults", a, b, c],
	incoming() {
		return ["incoming", arguments.length, [...arguments], this === undefined];
	},
	receiver() {
		return ["receiver", this?.name];
	},
	*generator(a, b) {
		yield a;
		yield b;
	},
	bound: function (...all) {
		return ["bound", this.name, all];
	}.bind({ name: "held" }, 0),
	proxy: new Proxy((a, b) => ["proxied", a, b], {}),
	builtin: Math.max,
	builtinWithReceiver: Object.prototype.hasOwnProperty,
	collects(a, b, c) {
		const made = object();
		(globalThis.__mal_collect_garbage ?? globalThis.gc)();
		return [a, b, c, made.made.length];
	},
};
const captured = [1, 2, 3].map((held) => (a) => [held, a]);

function call(callee, ...counts) {
	const a = { a: 1 };
	const b = 2.5;
	const c = "c";
	return counts.map((count) => {
		switch (count) {
			case 0:
				return callee();
			case 1:
				return callee(a);
			case 2:
				return callee(a, b);
			case 3:
				return callee(a, b, c);
			case 4:
				return callee(a, b, c, null);
			default:
				return callee(a, b, c, null, object());
		}
	});
}
function method(name, count) {
	const target = { name: "target", run: callees[name] };
	switch (count) {
		case 0:
			return target.run();
		case 1:
			return target.run("name");
		case 3:
			return target.run("name", 2, 3);
		default:
			return target.run("name", 2, 3, 4);
	}
}
for (const [name, callee] of Object.entries(callees)) {
	const plain = name === "generator" ? (...all) => [...callee(...all)] : callee;
	attempt(name, () => call(plain, 0, 1, 2, 3, 4, 5));
	attempt(`method ${name}`, () =>
		[0, 1, 3, 4].map((count) =>
			name === "generator" ? [...method(name, count)] : method(name, count),
		),
	);
}
attempt("captures", () => captured.map((callee) => call(callee, 1)));
attempt("a class", () => call(class Called {}, 1));
attempt("undefined", () => call(undefined, 1));
attempt("a missing method", () => ({}).missing(1));
attempt("an exception", () =>
	call((a) => {
		throw new RangeError(`thrown ${a.a}`);
	}, 1),
);
attempt("an exception of a caught call", () => {
	let caught = 0;
	for (let i = 0; i < 40; i++)
		try {
			call(i % 2 ? callees.one : null, 1);
		} catch {
			caught++;
		}
	return caught;
});
attempt("a method that changes", () => {
	class Known {
		run(value) {
			return value + 1;
		}
	}
	const known = new Known();
	let sum = 0;
	for (let i = 0; i < 90; i++) {
		if (i === 30) Known.prototype.run = (value) => value + 2;
		if (i === 60) Known.prototype.run = Math.trunc;
		sum += known.run(i);
	}
	return sum;
});
attempt("a depth that overflows", () => {
	const down = [(at) => down[at & 1](at + 1), (at) => down[at & 1](at + 1)];
	try {
		down[0](0);
	} catch (error) {
		return error instanceof RangeError;
	}
});
const seen = [];
const run = async (callee) => seen.push(await callee(1));
await Promise.all([run(async (a) => a), run((a) => a + 1)]);
attempt("later calls", () => seen);
console.log(lines.join("\n"));
