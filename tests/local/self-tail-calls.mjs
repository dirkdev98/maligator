// Prints one line per case. No line depends on the depth, which the environment sets.
const DEPTH = Number(process.env.DEPTH);
const print = (name, value) => console.log(name, JSON.stringify(value) ?? "undefined");

const sum = (n, total = 0) => (n === 0 ? total : sum(n - 1, total + n));
print("module constant", sum(DEPTH) === (DEPTH * (DEPTH + 1)) / 2);

print(
	"function expression",
	(function count(n, rounds) {
		if (n > 0) return count(n - 1, rounds + 1);
		return rounds === DEPTH;
	})(DEPTH, 0),
);

{
	const and = (n) => n >= 0 && (n === 0 || and(n - 1));
	print("right side of && and ||", and(DEPTH));
	const coalesce = (n) => (n === 0 ? "end" : (null ?? coalesce(n - 1)));
	print("right side of ??", coalesce(DEPTH));
	let evaluated = 0;
	const comma = (n) => {
		if (n === 0) return evaluated === DEPTH;
		return (evaluated++, comma(n - 1));
	};
	print("last of a sequence", comma(DEPTH));
	const afterTry = (n) => {
		if (n === 0) return "end";
		try {
			throw n;
		} catch (thrown) {
			return afterTry(thrown - 1);
		}
	};
	print("catch clause", afterTry(DEPTH));
	const inSwitch = (n) => {
		for (;;)
			switch (n) {
				case 0:
					return "end";
				default:
					return inSwitch(n - 1);
			}
	};
	print("loop and switch", inSwitch(DEPTH));
}

{
	const swap = (n, a, b) => (n === 0 ? [a, b] : swap(n - 1, b, a));
	print("arguments that read replaced parameters", swap(3, "a", "b"));
	const missing = (n, value) => (n === 0 ? value : missing(n - 1));
	print("a missing argument", missing(2, "first"));
	let defaults = 0;
	const fallback = (n, value = ++defaults) => (n === 0 ? value : fallback(n - 1));
	print("a default per round", fallback(3));
	const seen = [];
	const extra = (n) => (n === 0 ? seen : extra(n - 1, seen.push(n)));
	print("an extra argument", extra(3));
	const pattern = ([n, ...rest]) => (n === 0 ? rest : pattern([n - 1, ...rest, `r${n}`]));
	print("a destructured parameter", pattern([3]));
}

{
	const closures = [];
	const capture = (n) => {
		var untouched;
		let local = n * 10;
		closures.push(() => [n, local++, untouched]);
		if (n === 0) return closures.map((read) => (read(), read()));
		untouched = n;
		return capture(n - 1);
	};
	print("closures keep their round", capture(2));
}

{
	const log = [];
	const finish = (n) => {
		try {
			if (n === 0) return "end";
			return finish(n - 1);
		} finally {
			log.push(n);
		}
	};
	print("finally runs after the call", [finish(3), log]);
	const closed = [];
	const steps = (n) => ({
		[Symbol.iterator]: () => ({
			next: () => ({ done: false, value: n - 1 }),
			return: () => (closed.push(n), {}),
		}),
	});
	const iterate = (n) => {
		if (n === 0) return closed.push("end");
		for (const next of steps(n)) return iterate(next);
	};
	print("an iterator closes after the call", [iterate(2), closed]);
}

print(
	"the receiver of the first call",
	function receiver(n) {
		return n === 0 ? this === undefined : receiver(n - 1);
	}.call({}, 2),
);
print(
	"arguments",
	(function count(n) {
		return n === 0 ? arguments.length : count(n - 1, "second", "third");
	})(2),
);
print(
	"new.target",
	Reflect.construct(
		function target(n) {
			return n === 0 ? [new.target === undefined] : target(n - 1);
		},
		[2],
	),
);
print(
	"a shadowed name",
	(function shadowed(n) {
		if (n > 0) {
			const shadowed = (value) => `inner ${value}`;
			return shadowed(n);
		}
		return "outer";
	})(2),
);
