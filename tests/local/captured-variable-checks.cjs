// Prints what each use of a variable gives that a function shares with the code around it.
function observe(name, run) {
	let result;
	try {
		result = run();
	} catch (error) {
		result = `${error.name}: ${error.message}`;
	}
	console.log(name, JSON.stringify(result));
}

function outcomeOf(run) {
	try {
		return run();
	} catch (error) {
		return error.name;
	}
}

observe("a hoisted function ahead of the declaration and after it", () => {
	const seen = [outcomeOf(read), outcomeOf(write)];
	let count = 1;
	function read() {
		return count;
	}
	function write() {
		return ++count;
	}
	seen.push(read(), write(), count);
	return seen;
});

observe("a function in the initializer of its own variable", () => {
	const seen = [];
	let own = [() => own, () => (own = 2)].map((use) => (seen.push(outcomeOf(use)), use));
	seen.push(own[1](), typeof own);
	return seen;
});

function clauses(kind) {
	const seen = [];
	switch (kind) {
		case 0:
			let first = "set";
			var read = () => first;
			seen.push(read());
		case 1:
			var later = () => first;
			seen.push(
				outcomeOf(later),
				outcomeOf(() => (first = "again")),
			);
			seen.push(outcomeOf(later));
			break;
		default:
			seen.push(outcomeOf(() => first));
	}
	return seen;
}
for (const kind of [0, 1, 2]) observe(`clause ${kind} of a switch`, () => clauses(kind));

observe("a block that runs again", () => {
	const seen = [];
	let earlier;
	for (let turn = 0; turn < 3; turn++) {
		const early = () => value;
		seen.push(outcomeOf(early));
		if (earlier) seen.push(earlier());
		let value = turn;
		earlier = () => value++;
		seen.push(early());
	}
	return seen;
});

observe("a block that is left ahead of its declaration", () => {
	const kept = [];
	for (const leave of [true, false]) {
		kept.push(() => value);
		if (leave) continue;
		let value = "reached";
		kept.push(() => value);
	}
	return kept.map(outcomeOf);
});

observe("the block of a finally", () => {
	const seen = [];
	for (const fails of [false, true])
		try {
			try {
				if (fails) throw new Error("no");
			} finally {
				seen.push(outcomeOf(() => value));
				let value = fails;
				seen.push((() => value)());
			}
		} catch {}
	return seen;
});

observe("defaults of parameters", () => {
	const read = (first = () => second, value = outcomeOf(first), second = 3) => [
		value,
		first(),
		second,
	];
	const pattern = ({ a = () => b, c = outcomeOf(a), b = 4 }) => [c, a()];
	return [read(), read(undefined, undefined, 5), pattern({}), pattern({ b: 6 })];
});

observe("the head of a for-of loop", () => {
	const reads = [];
	const items = () => {
		for (const item of [() => item]) reads.push(item, () => typeof item);
	};
	items();
	return reads.map(outcomeOf);
});

observe("the head of a for loop", () => {
	const reads = [];
	for (
		let at = (reads.push(() => at), 0), end = 2;
		reads.push(() => at * 10 + end), at < end;
		at++
	)
		reads.push(() => at);
	return reads.map(outcomeOf);
});

observe("the name of a class in its own body", () => {
	const seen = [];
	class Outer {
		static early = outcomeOf(() => typeof Outer);
		static [(seen.push(outcomeOf(() => Outer)), "key")] = 1;
		static read() {
			return Outer.key;
		}
	}
	return [...seen, Outer.early, Outer.read()];
});

observe("a class that a hoisted function makes", () => {
	const seen = [outcomeOf(make)];
	class Shape {
		sides = 4;
	}
	function make() {
		return new Shape().sides;
	}
	seen.push(make());
	return seen;
});

observe("a constant that is assigned", () => {
	const seen = [outcomeOf(assign)];
	const fixed = [1];
	function assign() {
		fixed = [2];
	}
	seen.push(
		outcomeOf(assign),
		outcomeOf(() => {
			fixed = 3;
		}),
		fixed[0],
	);
	return seen;
});

observe("a generator that is resumed around the declaration", () => {
	function* steps() {
		const read = () => value;
		yield read;
		let value = "ready";
		yield () => value;
		value = "changed";
		yield read;
	}
	const seen = [];
	for (const read of steps()) seen.push(outcomeOf(read));
	return seen;
});

observe("direct eval", () => {
	const seen = [];
	const look = (code) => outcomeOf(() => eval(code));
	seen.push(look("value"), look("value = 1"), look("(() => value)()"));
	let value = 7;
	seen.push(look("value"), look("value = 8"), look("(() => value)()"));
	return seen;
});

observe("a hoisted variable", () => {
	const seen = [read(), typeof later];
	var value = 1;
	function read() {
		return value;
	}
	seen.push(read(), later());
	return seen;
	function later() {
		return (value += 1);
	}
});

(async () => {
	const seen = [];
	const read = () => value;
	const early = Promise.resolve().then(read);
	await early.catch((error) => seen.push(error.name));
	let value = await "awaited";
	const late = () => value;
	value += "!";
	seen.push(await Promise.resolve().then(read), late());
	observe("an async function", () => seen);
})();
